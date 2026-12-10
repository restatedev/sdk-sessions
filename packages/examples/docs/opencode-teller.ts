/**
 * OpenCode on a session object: a tool-calling agent whose `transfer` tool
 * moves money through `books`. docs/integrations/opencode.md.
 *
 *   OPENAI_API_KEY=… node docs/opencode-teller.ts
 *   # Restate, in another terminal, from its image: docs/start/first-session.md, "Run it"
 *   npx @restatedev/restate -y deployments register http://host.docker.internal:9080
 *   curl localhost:8080/opencode_teller/alice/chat --json '"Please move 5 from account 1 to account 2"'
 *   curl localhost:8080/opencode_teller/alice/confirm --json '"Please move 3 from account 2 to account 1"'
 *   curl localhost:8080/opencode_teller/alice/chatWithId --json '{"id": "order-7", "message": "Please move 4 from account 1 to account 3"}'
 *   curl localhost:8080/opencode_teller/alice/chatWithId --json '{"id": "order-7", "message": "Please move 4 from account 1 to account 3"}'   # the same answer, no second turn
 *   curl localhost:8080/opencode_teller/alice/history
 *   curl localhost:8080/books/main/moves                      # each transfer, recorded once
 */
import type { Plugin } from '@opencode/plugin';
import * as restate from '@restatedev/sessions';
import { ask, messages, type OpenCodeOptions } from '@restatedev/agents/opencode';
import { z } from 'zod';
import { books } from './tools-books.ts';

// #region tool
const transfer = (ctx: restate.SessionContext): Plugin.Plugin => ({
  id: 'teller.tools',
  async setup(plugin) {
    const reg = await plugin.tool.transform((editor) => {
      // Remove OpenCode's built-in tools; expose only `transfer`.
      for (const { id } of editor.list()) editor.remove(id);
      editor.add({
        name: 'transfer',
        description: 'Move an amount of money from one account to another.',
        input: z.object({ from: z.number(), to: z.number(), amount: z.number().min(1) }),
        options: { codemode: false },
        execute: async (move) => {
          // Key by the invocation, tool name, and explicit effect fields: OpenCode gives a resumed call a new id.
          const idempotencyKey = `${ctx.request.id}:transfer:${move.from}:${move.to}:${move.amount}`;
          const moved = await ctx.rpc(books, 'main', { idempotencyKey }).transfer(move);
          return { content: moved };
        },
      });
    });
    return () => reg.dispose();
  },
});
// #endregion

// #region options
const options: OpenCodeOptions = {
  config: {
    default_agent: 'build',
    provider: { openai: { options: { apiKey: '{env:OPENAI_API_KEY}' } } },
  },
  model: { providerID: 'openai', id: 'gpt-6-sol' },
  agent: 'build',
  plugins: (ctx) => [transfer(ctx)],
};
// #endregion

const teller = restate.sessionObject({
  name: 'opencode_teller',
  handlers: {
    // #region chat
    chat: (ctx, message: string) => ask(ctx, options, message),
    // #endregion
    // #region confirm
    // Two turns in one invocation: the second `ask` has an id of its own, the same on every attempt.
    confirm: async (ctx, message: string) => {
      const answer = await ask(ctx, options, message);
      const check = await ask(ctx, options, 'In one line: which accounts and amounts did you just move?', {
        requestId: `${ctx.request.id}:check`,
      });
      return { answer, check };
    },
    // #endregion
    // #region request-id
    // The caller's own id (an order number): asked again under it, by a retry or by another invocation,
    // the message gets the answer of its first run, and makes no second turn.
    chatWithId: (ctx, { id, message }: { id: string; message: string }) =>
      ask(ctx, options, message, { requestId: id }),
    // #endregion
    // #region history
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
    // #endregion
  },
});

await restate.serve(teller, books);
