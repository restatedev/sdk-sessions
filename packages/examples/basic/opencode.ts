/**
 * OpenCode on a session object: a tool-calling agent whose state lives in the
 * key's `opencode` database, with a `transfer` tool that moves money through
 * another session object, `books`.
 *
 *   OPENAI_API_KEY=… node basic/opencode.ts
 *   # Restate, in another terminal, from its image: docs/start/first-session.md, "Run it"
 *   npx @restatedev/restate -y deployments register http://host.docker.internal:9080
 *   curl localhost:8080/opencode_teller/alice/chat --json '"Please move 5 from account 1 to account 2"'
 *   curl localhost:8080/opencode_teller/alice/history    # reads the session without resuming a cut-off turn
 *   curl localhost:8080/books/main/moves                 # each transfer, recorded once
 */
import type { Plugin } from '@opencode/plugin';
import * as restate from '@restatedev/sessions';
import { ask, messages, type OpenCodeOptions } from '@restatedev/agents/opencode';
import { z } from 'zod';

const books = restate.sessionObject({
  name: 'books',
  schema: ['CREATE TABLE moves (id TEXT PRIMARY KEY, from_account INTEGER, to_account INTEGER, amount INTEGER)'],
  handlers: {
    transfer: async (ctx, move: { from: number; to: number; amount: number }) => {
      await ctx.db.execute('INSERT OR IGNORE INTO moves VALUES (?, ?, ?, ?)', [
        ctx.request.id,
        move.from,
        move.to,
        move.amount,
      ]);
      return `moved ${move.amount} from account ${move.from} to account ${move.to}`;
    },
  },
  views: {
    moves: (ctx) => ctx.db.query('SELECT id, from_account, to_account, amount FROM moves ORDER BY rowid'),
  },
});

const transfer = (ctx: restate.SessionContext): Plugin.Plugin => ({
  id: 'teller.tools',
  async setup(plugin) {
    const reg = await plugin.tool.transform((editor) => {
      for (const { id } of editor.list()) editor.remove(id);
      editor.add({
        name: 'transfer',
        description: 'Move an amount of money from one account to another.',
        input: z.object({ from: z.number(), to: z.number(), amount: z.number().min(1) }),
        options: { codemode: false },
        execute: async (move) => {
          // OpenCode gives a resumed call a new id: key by the invocation, tool name, and explicit effect fields.
          const idempotencyKey = `${ctx.request.id}:transfer:${move.from}:${move.to}:${move.amount}`;
          const moved = await ctx.rpc(books, 'main', { idempotencyKey }).transfer(move);
          return { content: moved };
        },
      });
    });
    return () => reg.dispose();
  },
});

const options: OpenCodeOptions = {
  config: {
    default_agent: 'build',
    provider: { openai: { options: { apiKey: '{env:OPENAI_API_KEY}' } } },
  },
  model: { providerID: 'openai', id: 'gpt-6-sol' },
  agent: 'build',
  plugins: (ctx) => [transfer(ctx)],
};

const teller = restate.sessionObject({
  name: 'opencode_teller',
  handlers: {
    chat: (ctx, message: string) => ask(ctx, options, message),
    history: async (ctx) =>
      (await messages(ctx, options)).flatMap((m) => {
        if (m.type === 'user') return [{ role: 'user', text: m.text }];
        if (m.type !== 'assistant') return [];
        const text = m.content.flatMap((part) => (part.type === 'text' ? [part.text] : [])).join('');
        const rows = m.content.flatMap((part) =>
          part.type === 'tool' ? [{ role: 'tool call', text: part.name }] : [],
        );
        if (text !== '') rows.unshift({ role: 'assistant', text });
        return rows;
      }),
  },
});

await restate.serve(teller, books);
