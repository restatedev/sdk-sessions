/**
 * OpenCode on a session object: a teller agent whose host boots on a separate
 * database of the key, with a `transfer` tool that calls `books`. A retry waits
 * for the submitted turn, and the boot continues a turn a crash cut off: the
 * model makes a cut-off call again under a new id, with the same input, which
 * the tool's key is made of. How: packages/agents/src/opencode/index.ts.
 *
 *   OPENAI_API_KEY=… node basic/opencode.ts   # OpenCode's OpenAI provider reads its key from this process's environment
 *   # Restate, in another terminal, from its image: docs/getting-started.md, "Run it"
 *   npx @restatedev/restate -y deployments register http://host.docker.internal:9080
 *   curl localhost:8080/opencode_teller/alice/chat --json '"Please move 5 from account 1 to account 2"'
 *   curl -X POST localhost:8080/opencode_teller/alice/history
 *   curl localhost:8080/books/main/moves      # the transfer, recorded once however often the turn was retried
 */
import * as restate from '@restatedev/sessions';
import type { Plugin } from '@opencode/plugin';
import { z } from 'zod';
import { type OpenCodeMessage, withOpenCode } from '@restatedev/agents/opencode';

const books = restate.sessionObject({
  name: 'books',
  schema: ['CREATE TABLE moves (id TEXT PRIMARY KEY, from_account INTEGER, to_account INTEGER, amount INTEGER)'],
  handlers: {
    transfer: async (ctx, move: { from: number; to: number; amount: number }) => {
      // The request id is the same on every attempt, so a retry finds this row.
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
    // Reads only, beside the handlers: the moves recorded, one per invocation of `transfer`.
    moves: (ctx) => ctx.db.query('SELECT id, from_account, to_account, amount FROM moves ORDER BY rowid'),
  },
});

/** The tools, as an OpenCode plugin: `transfer`, and none of OpenCode's built-in tools. */
const tools = (ctx: restate.SessionContext): Plugin.Plugin => ({
  id: 'teller.tools',
  async setup(plugin) {
    const transform = await plugin.tool.transform((editor) => {
      for (const { id } of editor.list()) editor.remove(id);
      editor.add({
        name: 'transfer',
        description: 'Move an amount of money from one account to another.',
        input: z.object({ from: z.number(), to: z.number(), amount: z.number().min(1) }),
        options: { codemode: false },
        // What OpenCode's resume of a cut-off call keeps: not the call's id, but the invocation and the input.
        execute: async (move) => {
          const idempotencyKey = `${ctx.request.id}:${JSON.stringify(move)}`;
          return { content: await ctx.rpc(books, 'main', { idempotencyKey }).transfer(move) };
        },
      });
    });
    return () => transform.dispose();
  },
});

// `plugins` is called once per invocation, with its `ctx`.
const opencode = withOpenCode({
  config: { default_agent: 'build' },
  model: { providerID: 'openai', id: 'gpt-6-sol' },
  agent: 'build',
  plugins: (ctx) => [tools(ctx)],
});

const text = (m: OpenCodeMessage) =>
  (m.content ?? []).flatMap((c) => (c.type === 'text' && c.text ? [c.text] : [])).join('');

const teller = restate.sessionObject({
  name: 'opencode_teller',
  handlers: {
    // The prompt is submitted under a message id made of the request id: a retry finds it and waits for its turn.
    chat: (ctx, message: string) => opencode(ctx, ({ ask }) => ask(message)),
    // A handler, not a view: the boot migrates the database. It resumes no turn, which would ask the model.
    history: (ctx) =>
      opencode(ctx, async ({ messages }) =>
        (await messages()).flatMap((m) =>
          m.type === 'user' || m.type === 'assistant' ? [{ role: m.type, text: m.text ?? text(m) }] : [],
        ),
      ),
  },
});

await restate.serve(teller, books);
