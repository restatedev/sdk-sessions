# Your first agent turn

A chat endpoint is your session handler. It calls the framework adapter's `ask`, which stores and recovers the turn in the key's database. Start with pi and a single text endpoint.

```ts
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
```

Save [assistant.ts](../examples/assistant.ts). Install pi's peers into the ESM project from the [session quickstart](first-session.md), set `OPENAI_API_KEY` and `MODEL_ID` in the Node process's environment, and start it. Use a model ID your account can call.

```sh
npm install @restatedev/sessions@0.14.0 @restatedev/agents@0.14.0 \
  @earendil-works/pi-ai@~1.8.0 @earendil-works/pi-durable@~1.8.0 @earendil-works/chord@~1.8.0
node assistant.ts
```

Start Restate as in the previous chapter and register the endpoint again after changing the served definitions. Then send two messages to the same key:

```sh
curl -sS localhost:8080/assistant/alice/chat --json '"My garden has rosemary."'
curl -sS localhost:8080/assistant/alice/chat --json '"What herb did I mention?"'
```

The second call starts a new invocation and reads the conversation left by the first. A retry of either request instead uses that request's existing turn identity. Sending the second prompt to `assistant/bob` uses Bob's own conversation.

By default, the turn identity is `ctx.request.id`. For a UI that submits its own stable message IDs, pass them as `requestId` and scope them to the intended key. See [turn identity](../agents/turns.md#one-request-id-one-turn) and [clients](../applications/clients.md) for the two layers of deduplication.

[pi setup and configuration](https://github.com/restatedev/sdk-sessions/blob/23ec4485b90f8100ee09d723e0f45176f0aa50bc/docs/agents/pi.md) · [Adapter source](https://github.com/restatedev/sdk-sessions/blob/23ec4485b90f8100ee09d723e0f45176f0aa50bc/packages/agents/src/pi/index.ts).
