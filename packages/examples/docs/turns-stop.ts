/**
 * A turn and its Stop button: `chat` takes a turn, and the view `stop`
 * cancels the invocation the caller names. docs/ai/turns.md.
 *
 *   OPENAI_API_KEY=… node docs/turns-stop.ts
 */
import * as restate from '@restatedev/sessions';
import { createModels } from '@earendil-works/pi-ai/models';
import { openaiProvider } from '@earendil-works/pi-ai/providers/openai';
import { withPi } from '@restatedev/ai/pi';

const models = createModels();
models.setProvider(openaiProvider());
const pi = withPi({ models, agent: { model: { provider: 'openai', modelId: 'gpt-6-sol' } } });

// #region object
const assistant = restate.sessionObject({
  name: 'assistant',
  handlers: {
    chat: (ctx, message: string) => pi(ctx, ({ ask }) => ask(message)),
  },
  views: {
    // A view runs beside the turn, so it can cancel it.
    stop: async (ctx, invocationId: string) => ctx.cancel(invocationId),
  },
});
// #endregion

await restate.serve(assistant);
