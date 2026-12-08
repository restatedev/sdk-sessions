import * as restate from '@restatedev/sessions';
import { ask } from '@restatedev/agents/pi';
import { createModels } from '@earendil-works/pi-ai/models';
import { openaiProvider } from '@earendil-works/pi-ai/providers/openai';

const modelId = process.env.MODEL_ID;
if (!modelId) throw new Error('Set MODEL_ID to an OpenAI model you can use.');

const models = createModels();
models.setProvider(openaiProvider());
const options = { models, agent: { model: { provider: 'openai', modelId } } };

const assistant = restate.sessionObject({
  name: 'assistant',
  handlers: {
    chat: (ctx, message: string) => ask(ctx, options, message),
  },
});

await restate.serve(assistant);
