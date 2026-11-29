/**
 * 09 · pi on a session object
 *
 * An assistant for every wallet: a session object of its own, `assistant`,
 * one per user, that answers with pi-durable, an agent harness that keeps
 * its conversation in storage you give it. Here the storage is the key's
 * database, so the assistant remembers what you said in the last message,
 * and its tool deposits into the user's wallet.
 *
 * `withPi` is configured once, with the models, the agent and the tools, and
 * runs each invocation's closure. You use pi through what the closure is
 * handed: `ask` for a message, `messages()` for the conversation. It does the
 * rest for you:
 *
 * - pi's storage is the key's database. Each pi commit is an SQL transaction
 *   there, stored in order with everything else the handler does.
 * - The message is submitted under the request's id. A retried attempt finds
 *   the same submission, finished or still running, instead of asking the
 *   model twice; work a crash cut off runs again, however often (Restate's
 *   retry policy decides when to give up).
 * - Each model request and each tool keeps the attempt alive. Restate shuts
 *   down an attempt that does nothing visible for a minute and runs it again
 *   from the start; a slow model would be asked again. The tool's call to the
 *   wallet is the exception: it is awaited in `ctx.suspendable`, so while it
 *   is pending the tool keeps nothing alive, and Restate may suspend the
 *   invocation on it rather than hold the process.
 * - Each request and each tool gets the attempt's stop signal: cancel the
 *   invocation (in Restate's UI, say) and the assistant stops at once, rather
 *   than finish an answer nobody waits for. pi stores the run as failed, the
 *   message ends unanswered, as cancelled, and a deposit in flight is
 *   cancelled too, unless the invocation has suspended on it. The
 *   conversation keeps the message, with no reply, and the next message is
 *   answered as usual.
 * - A run another message left behind (its invocation was cancelled while
 *   nothing could stop it, say) is aborted before the next message, so that
 *   message does not finish it first. A retry of the same message still
 *   resumes its own.
 *
 * Underneath are pieces you can use yourself when you need what `withPi`
 * does not cover: `openSqlKvStorage`, `keptModels`, `keptTools`, `abortLeft`
 * and `SqlKvDatabase` (see packages/ai/README.md).
 *
 * `tools` is called once per invocation, with its `ctx`, so the tool reaches
 * the wallet through it. The tool is declared `replay: 'safe'`: a crash in
 * the middle of it runs it again with the same call id, and so does the
 * attempt that follows a suspension on the deposit. Its deposit carries an
 * id made of the request and the call (06), and its call an idempotency key
 * of the same (07), so the money arrives once, and the resumed tool gets the
 * same answer.
 *
 * pi is opened when the closure first uses it and closed when the closure
 * ends. The conversation stays in the database, so each message to the same
 * key continues it. `history` reads it back without resuming anything; it is
 * a handler, not a view (03), since pi-durable's storage prepares its tables
 * as it opens, which a view cannot.
 *
 *   OPENAI_API_KEY=… node src/09_pi.ts                                                   # and register it (see 01)
 *   curl localhost:8080/assistant/alice/chat --json '"Please put 20 in my wallet"'
 *   curl localhost:8080/wallet/alice/balance                                            # 20 more than before
 *   curl localhost:8080/assistant/alice/chat --json '"How much did you put in?"'          # the same conversation
 *   curl -X POST localhost:8080/assistant/alice/history
 */
import * as restate from '@restatedev/sessions';
import { contentText } from '@earendil-works/pi-ai';
import { createModels } from '@earendil-works/pi-ai/models';
import { openaiProvider } from '@earendil-works/pi-ai/providers/openai';
import { defineTool } from '@earendil-works/pi-durable';
import { int, obj } from '@earendil-works/pi-schema';
import { withPi } from '@restatedev/ai/pi';

const balanceOf = async (db: restate.DatabaseReader) =>
  (await db.get<{ balance: number }>('SELECT coalesce(sum(amount), 0) AS balance FROM entries'))?.balance ?? 0;

// The wallet of 08, trimmed to its deposits.
const wallet = restate.sessionObject({
  name: 'wallet',
  schema: [
    'CREATE TABLE entries (amount INTEGER NOT NULL)',
    'ALTER TABLE entries ADD COLUMN note TEXT',
    'ALTER TABLE entries ADD COLUMN id TEXT',
    'CREATE UNIQUE INDEX entries_by_id ON entries (id)',
  ],
  handlers: {
    deposit: async (ctx, { id, amount, note }: { id: string; amount: number; note?: string }) => {
      await ctx.db.execute('INSERT OR IGNORE INTO entries (id, amount, note) VALUES (?, ?, ?)', [
        id,
        amount,
        note ?? null,
      ]);
      return balanceOf(ctx.db);
    },
  },
  views: {
    balance: async (ctx) => balanceOf(ctx.db),
  },
});

/** The assistant's tool: deposits into the user's wallet, through `ctx`. */
const deposit = (ctx: restate.SessionContext) =>
  defineTool({
    name: 'deposit',
    description: "Put an amount of money into the user's wallet.",
    parameters: obj({ amount: int({ minimum: 1 }) }),
    replay: 'safe',
    execute: async ({ amount }, { callId }) => {
      const id = `${ctx.request.id}:${callId}`;
      // Only a wait on the wallet: the attempt may be suspended on it, rather than kept alive.
      const balance = await ctx.suspendable(() =>
        ctx.rpc(wallet, ctx.key, { idempotencyKey: id }).deposit({ id, amount, note: 'from the assistant' }),
      );
      return { output: [{ type: 'text', text: `deposited ${amount}; the balance is ${balance}` }] };
    },
  });

// The models pi may ask (OpenAI's, with OPENAI_API_KEY).
const models = createModels();
models.setProvider(openaiProvider());

const pi = withPi({
  models,
  agent: {
    model: { provider: 'openai', modelId: 'gpt-6-sol' },
    instructions: 'You look after a wallet. Answer briefly.',
  },
  tools: (ctx) => [deposit(ctx)],
});

const assistant = restate.sessionObject({
  name: 'assistant',
  handlers: {
    // Once per invocation: a retry finds this message again, by the request's id.
    chat: (ctx, message: string) => pi(ctx, ({ ask }) => ask(message)),
    // Read-only: it resumes no work, and asks no model.
    history: (ctx) =>
      pi(ctx, async ({ messages }) =>
        (await messages()).map((m) => ({ role: m.role, text: contentText(m.content, '') })),
      ),
  },
});

await restate.serve(wallet, assistant);
