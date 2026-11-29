/**
 * pi on a session object: a teller whose `transfer` tool moves money through
 * `books`. docs/ai/pi.md.
 *
 *   OPENAI_API_KEY=… node docs/pi-teller.ts
 */
import * as restate from '@restatedev/sessions';
import { contentText } from '@earendil-works/pi-ai';
import { createModels } from '@earendil-works/pi-ai/models';
import { openaiProvider } from '@earendil-works/pi-ai/providers/openai';
import { defineTool } from '@earendil-works/pi-durable';
import { int, obj } from '@earendil-works/pi-schema';
import { withPi } from '@restatedev/ai/pi';
import { books } from './tools-books.ts';

// #region tool
const transfer = (ctx: restate.SessionContext) =>
  defineTool({
    name: 'transfer',
    description: 'Move an amount of money from one account to another.',
    parameters: obj({ from: int(), to: int(), amount: int({ minimum: 1 }) }),
    // A call a crash cut off runs again under the same call id.
    replay: 'safe',
    execute: async (move, { callId }) => {
      const idempotencyKey = `${ctx.request.id}:${callId}`;
      const moved = await ctx.suspendable(() => ctx.rpc(books, 'main', { idempotencyKey }).transfer(move));
      return { output: [{ type: 'text', text: moved }] };
    },
  });
// #endregion

// #region factory
const models = createModels();
models.setProvider(openaiProvider());

const pi = withPi({
  models,
  agent: { model: { provider: 'openai', modelId: 'gpt-6-sol' } },
  tools: (ctx) => [transfer(ctx)],
});
// #endregion

const teller = restate.sessionObject({
  name: 'pi_teller',
  handlers: {
    // #region chat
    chat: (ctx, message: string) => pi(ctx, ({ ask }) => ask(message)),
    // #endregion
    // #region history
    history: (ctx) =>
      pi(ctx, async ({ messages }) =>
        (await messages()).map((m) => ({ role: m.role, text: contentText(m.content, '') })),
      ),
    // #endregion
  },
});

await restate.serve(teller, books);
