/**
 * pi-durable on a session object: a teller agent whose pi storage is the key's
 * database, with a `transfer` tool that moves money through another session
 * object, `books`. A retry resumes the turn and runs a cut-off tool call again
 * under the same call id. A cancellation stops the turn. How: packages/agents/src/pi/index.ts.
 *
 *   OPENAI_API_KEY=… node basic/pi.ts       # pi's OpenAI provider reads its key from this process's environment
 *   # Restate, in another terminal, from its image: docs/start/first-session.md, "Run it"
 *   npx @restatedev/restate -y deployments register http://host.docker.internal:9080
 *   curl localhost:8080/pi_teller/alice/chat --json '"Please move 5 from account 1 to account 2"'
 *   curl localhost:8080/pi_teller/alice/history    # waits while a turn of alice runs: a handler, as chat is
 *   curl localhost:8080/books/main/moves           # the transfer, recorded once however often the turn was retried
 */
import * as restate from '@restatedev/sessions';
import { contentText } from '@earendil-works/pi-ai';
import { createModels } from '@earendil-works/pi-ai/models';
import { openaiProvider } from '@earendil-works/pi-ai/providers/openai';
import { defineTool } from '@earendil-works/pi-durable';
import { int, obj } from '@earendil-works/pi-schema';
import { ask, messages } from '@restatedev/agents/pi';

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

/** The teller's tool: moves money through `books`. */
const transfer = (ctx: restate.SessionContext) =>
  defineTool({
    name: 'transfer',
    description: 'Move an amount of money from one account to another.',
    parameters: obj({ from: int(), to: int(), amount: int({ minimum: 1 }) }),
    replay: 'safe',
    execute: async (move, { callId }) => {
      // The session's key and the call id: the same in every invocation that runs or resumes this call.
      const idempotencyKey = `${ctx.key}:${callId}`;
      // Only a wait on Restate: `ctx.suspendable` lets the invocation suspend here instead of staying alive.
      const moved = await ctx.suspendable(() => ctx.rpc(books, 'main', { idempotencyKey }).transfer(move));
      return { output: [{ type: 'text', text: moved }] };
    },
  });

const models = createModels();
models.setProvider(openaiProvider());
const model = { provider: 'openai', modelId: 'gpt-6-sol' };
const pi = (ctx: restate.SessionContext) => ({ models, agent: { model }, tools: [transfer(ctx)] });

const teller = restate.sessionObject({
  name: 'pi_teller',
  handlers: {
    // The message is submitted under the request id: a retry finds it and waits for its run.
    chat: (ctx, message: string) => ask(ctx, pi(ctx), message),
    // A handler, not a view: pi-durable migrates its tables as it opens, which a view's database refuses. The user's
    // and the assistant's messages with their text, and each tool the assistant called; pi's system prompt and the
    // tools' results are left out.
    history: async (ctx) =>
      (await messages(ctx, pi(ctx))).flatMap((m) => {
        if (m.role === 'user') return [{ role: 'user', text: contentText(m.content, '') }];
        if (m.role !== 'assistant') return [];
        return m.content.flatMap((c) => {
          if (c.type === 'text' && c.text !== '') return [{ role: 'assistant', text: c.text }];
          return c.type === 'toolCall' ? [{ role: 'tool call', text: c.name }] : [];
        });
      }),
  },
});

await restate.serve(teller, books);
