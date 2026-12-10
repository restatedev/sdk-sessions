# Your first agent turn

An AI agent is just a session object whose handler calls a framework adapter's `ask(...)`. Because the session object owns the per-key SQL database and exclusive queue, the agent automatically gets:

- **Durable conversation history** isolated per key,
- **Crash and restart recovery** across model calls and tool executions,
- **Automatic telemetry spans** for every model request and tool call in Restate's UI, and
- **Clean cancellation** when a user hits Stop.

Let's build a minimal assistant using **`@restatedev/agents/pi`**. (If you prefer LangGraph or OpenCode, see [Choose an integration](../integrations/overview.md) for side-by-side comparisons and full examples.)

## 1. Write the agent service

Create `assistant.ts`:

```ts
import * as restate from '@restatedev/sessions';
import { ask, messages } from '@restatedev/agents/pi';
import { createModels } from '@earendil-works/pi-ai/models';
import { openaiProvider } from '@earendil-works/pi-ai/providers/openai';

const modelId = process.env.MODEL_ID;
if (!modelId) throw new Error('Set MODEL_ID to an OpenAI model you can use.');

const models = createModels();
models.setProvider(openaiProvider());
const options = {
  models,
  agent: { model: { provider: 'openai', modelId } },
};

const assistant = restate.sessionObject({
  name: 'assistant',
  handlers: {
    chat: (ctx, message: string) => ask(ctx, options, message),
    history: (ctx) => messages(ctx, options),
  },
});

await restate.serve(assistant);
```

Download the minimal runnable file: [assistant.ts](../gitbook/examples/assistant.ts).

## 2. Install packages and start the server

Install `@restatedev/agents` and pi's peer dependencies into the ESM project from the [session quickstart](../gitbook/start/first-session.md):

```sh
npm install @restatedev/sessions@0.14.1 @restatedev/agents@0.14.1 \
  @earendil-works/pi-ai@~1.8.0 @earendil-works/pi-durable@~1.8.0 @earendil-works/chord@~1.8.0

OPENAI_API_KEY=sk-... MODEL_ID=gpt-4o-mini node assistant.ts
```

With the Restate server running from the previous chapter, register the updated deployment (use `--force` if replacing the previous deployment at the same URL):

```sh
npx @restatedev/restate -y deployments register --force http://host.docker.internal:9080
```

## 3. Hold a multi-turn conversation

Send two prompts to `assistant/alice`, then inspect Alice's history and compare with `assistant/bob`:

```sh
curl -sS localhost:8080/assistant/alice/chat --json '"My garden has rosemary and thyme."'
curl -sS localhost:8080/assistant/alice/chat --json '"Which two herbs did I mention?"'
curl -sS localhost:8080/assistant/alice/history

curl -sS localhost:8080/assistant/bob/chat --json '"Which herbs did I mention?"'
```

Alice's second request recalls rosemary and thyme because both invocations ran against `assistant/alice`'s SQLite database. Bob's key starts with an empty conversation and has no knowledge of Alice's garden.

## 4. What `ask` does behind the scenes

Even in this 20-line program, `ask(ctx, options, message)` coordinates several layers for you:

```mermaid
sequenceDiagram
    participant C as Client
    participant H as chat handler
    participant P as pi Harness
    participant DB as alice ctx.db (restate_pi_*)
    participant LLM as OpenAI

    C->>H: POST /assistant/alice/chat
    H->>H: Enter ctx.stoppable (heartbeats + AbortSignal)
    H->>P: Open Harness over ctx.db (restartLimit = Infinity)
    P->>DB: Look up submission requestId = ctx.request.id
    alt First attempt
        P->>DB: Store user input submission
        P->>LLM: Send prompt + conversation history (model span)
        LLM-->>P: Assistant reply
        P->>DB: Commit assistant entry + settle submission
    else Retry after crash before response
        DB-->>P: Existing settled submission
        Note over P: Skips duplicate LLM call!
    end
    P-->>H: Answer text
    H-->>C: HTTP 200 JSON string
```

1. **Keep-alive scope:** `ask` wraps the turn in `ctx.stoppable(...)`, sending heartbeats to Restate while the model request is in flight so Restate does not mistake a slow LLM response for a dead process.
2. **Idempotent turn identity:** By default, `ask` uses `ctx.request.id` as the submission's `requestId`. If Node crashes after the model reply commits to `ctx.db` but before the HTTP response reaches the client, Restate retries the invocation; attempt 2 finds the settled submission and returns the stored answer without billing the provider twice.
3. **Observability spans:** `ask` attaches a telemetry bridge (`spans(ctx, signal)`) that reports every `model <provider>/<model>` request and `tool <name>` invocation to Restate's UI waterfall alongside database commits and RPCs.
4. **Infinite restart tolerance:** `ask` overrides pi's internal `restartLimit` to `Infinity` because Restate process restarts, suspensions, and deployment rollovers all look like Harness restarts.

## 5. Passing client-generated message IDs

Using `ctx.request.id` deduplicates **retries of one Restate invocation**. If a browser or mobile client can retry a failed HTTP submission and accidentally create a _second_ Restate invocation for the same user message, combine two mechanisms:

- Send an HTTP `idempotency-key` header to Restate ingress (deduplicates at the Restate layer), and
- Pass a stable application `requestId` into `ask(ctx, options, body.message, { requestId: body.messageId })` (deduplicates inside the framework's conversation store even beyond Restate's ingress retention window).

See [Turns and recovery](../gitbook/agents/turns.md#one-request-id-one-turn) and [Clients and progress views](../applications/clients.md) for the full end-to-end client submission pattern.

[pi setup and configuration](https://github.com/restatedev/sdk-sessions/blob/760574673a7f575e20eb14ac173c7667672c35b5/docs/agents/pi.md) · [Adapter source](https://github.com/restatedev/sdk-sessions/blob/760574673a7f575e20eb14ac173c7667672c35b5/packages/agents/src/pi/index.ts)
