/**
 * docs/start/first-agent.md: an assistant on pi, one conversation per key.
 *
 *   OPENAI_API_KEY=… node docs/first-agent.ts       # pi's OpenAI provider reads its key from this process's environment
 */
// #region program
import * as restate from '@restatedev/sessions';
import { createModels } from '@earendil-works/pi-ai/models';
import { openaiProvider } from '@earendil-works/pi-ai/providers/openai';
import { ask, messages } from '@restatedev/agents/pi';

const models = createModels();
models.setProvider(openaiProvider());
const options = { models, agent: { model: { provider: 'openai', modelId: 'gpt-6-sol' } } };

const assistant = restate.sessionObject({
  name: 'assistant',
  handlers: {
    chat: (ctx, message: string) => ask(ctx, options, message),
    history: (ctx) => messages(ctx, options),
  },
});

await restate.serve(assistant);
// #endregion
