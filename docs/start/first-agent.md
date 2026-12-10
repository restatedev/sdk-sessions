# Your first agent turn

An agent on a session object is a handler that calls an integration's `ask`. The framework keeps the conversation in
the key's database, so each key is a conversation of its own, and a retried attempt resumes the turn from what was
stored. This page runs an assistant on pi, in the project of [your first session object](first-session.md).
[Choose an integration](../integrations/overview.md) compares pi with LangGraph and OpenCode.

## Write the assistant

Save this as `assistant.ts`:

<!-- from: packages/examples/docs/first-agent.ts#program -->

```ts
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
```

- `ask` runs one turn: it stores the message, runs pi until it answers, and returns the answer's text.
- `messages` returns the conversation as pi keeps it.
- `agent` names the model the conversation is created with. Use a model your key can call.

## Run it

Install `@restatedev/agents` and pi's packages, and start the service with your OpenAI key in its environment: pi reads
it from the process, not from Restate.

```sh
npm install @restatedev/agents @earendil-works/pi-ai@~1.8.0 @earendil-works/pi-durable@~1.8.0 @earendil-works/chord@~1.8.0
OPENAI_API_KEY=… node assistant.ts
```

With Restate running as in [your first session object](first-session.md#run-it), register the service, then talk to
two keys:

```sh
npx @restatedev/restate -y deployments register --force http://host.docker.internal:9080
curl localhost:8080/assistant/alice/chat --json '"My garden has rosemary and thyme."'
curl localhost:8080/assistant/alice/chat --json '"Which two herbs did I mention?"'
curl localhost:8080/assistant/alice/history
curl localhost:8080/assistant/bob/chat --json '"Which herbs did I mention?"'
```

The second turn of `alice` remembers the herbs: both ran against alice's database. `bob` starts with an empty
conversation.

## What a turn does

```mermaid
sequenceDiagram
    participant C as caller
    participant H as chat, attempt 1
    participant DB as alice's database
    participant M as the model
    C->>H: assistant/alice/chat
    H->>DB: store the message under ctx.request.id
    H->>M: model request, with the conversation
    M-->>H: reply
    H->>DB: store the reply
    Note over H: the process dies before it answers
    participant H2 as chat, attempt 2
    H2->>DB: the message is there, and answered
    H2-->>C: the stored answer, no second model request
```

- `ask` names the message by the invocation id, the same on every attempt. A retry finds it, and resumes the turn
  from what was stored instead of starting another.
- It keeps the attempt alive while the model answers, and a cancellation stops the request in flight
  ([long work](../sessions/long-work.md)).
- Each model request is a span in Restate's UI, on the invocation's page.

A client that may send the same message twice, as two invocations, gives it an id of its own:
[turns](../agents/turns.md#what-a-turn-is) and [clients](../applications/clients.md) show how.

## Next

- [The agents chapter](../agents/README.md): conversations, turns, tools and limits.
- [pi](../integrations/pi.md): tools, history, the request id, and what goes wrong.
