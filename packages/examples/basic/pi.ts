/**
 * pi-durable on a session object: a teller agent whose pi storage is the key's
 * database, with a `transfer` tool that moves money through another session
 * object, `books`. A retry resumes the turn and runs a cut-off tool call again
 * under the same call id. A cancellation stops the turn. How: packages/ai/src/pi/index.ts.
 *
 *   OPENAI_API_KEY=… node basic/pi.ts
 *   npx @restatedev/restate-server   # Restate, in another terminal
 *   npx @restatedev/restate deployments register http://localhost:9080
 *   curl localhost:8080/pi_teller/alice/chat --json '"Please move 5 from account 1 to account 2"'
 *   curl localhost:8080/pi_teller/alice/history
 */
import * as restate from '@restatedev/sessions';
import { createModels } from '@earendil-works/pi-ai/models';
import { openaiProvider } from '@earendil-works/pi-ai/providers/openai';
import { contentText } from '@earendil-works/pi-ai';
import { defineTool } from '@earendil-works/pi-durable';
import { int, obj } from '@earendil-works/pi-schema';
import { withPi } from '@restatedev/ai/pi';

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
});

/** The teller's tool: moves money through `books`. */
const transfer = (ctx: restate.SessionContext) =>
  defineTool({
    name: 'transfer',
    description: 'Move an amount of money from one account to another.',
    parameters: obj({ from: int(), to: int(), amount: int({ minimum: 1 }) }),
    replay: 'safe',
    execute: async (move, { callId }) => {
      // A retry runs this call again under the same call id, so the key reaches the same `books` invocation.
      const idempotencyKey = `${ctx.request.id}:${callId}`;
      // Only a wait on Restate: `ctx.suspendable` lets the invocation suspend here instead of staying alive.
      const moved = await ctx.suspendable(() => ctx.rpc(books, 'main', { idempotencyKey }).transfer(move));
      return { output: [{ type: 'text', text: moved }] };
    },
  });

const models = createModels();
models.setProvider(openaiProvider());
// `tools` is called once per invocation, with its `ctx`.
const pi = withPi({
  models,
  agent: { model: { provider: 'openai', modelId: 'gpt-6-sol' } },
  tools: (ctx) => [transfer(ctx)],
});

const teller = restate.sessionObject({
  name: 'pi_teller',
  handlers: {
    // The message is submitted under the request id: a retry finds it and waits for its run.
    chat: (ctx, message: string) => pi(ctx, ({ ask }) => ask(message)),
    // A handler, not a view: pi-durable migrates its tables as it opens, which a view's database refuses.
    history: (ctx) =>
      pi(ctx, async ({ messages }) =>
        (await messages()).map((m) => ({ role: m.role, text: contentText(m.content, '') })),
      ),
  },
});

await restate.serve(teller, books);
