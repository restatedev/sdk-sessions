# Session objects on Restate

![A session object: calls to a key wait in a queue in front of it while one handler at a time holds the key and reads and writes that key's SQL database](docs/images/session-object.svg)

A _session object_ runs your code on [Restate](https://restate.dev) with a queue in front of it and a database inside
it, one of each for every key (`alice`, `bob`, …).

- **Sequential.** Calls to a key's handlers wait in a queue and run one at a time.
- **Exclusive.** A handler holds its key for the whole call, so nothing else writes to that key while it runs. Views
  can run alongside it at any time and read what is committed.
- **A local database.** `ctx.db` is the key's own SQL database, stored in Restate with the object, so there is no
  database server to run.
- **Stable ids and retries.** Every call has an id (`ctx.request.id`) that stays the same no matter how many times
  Restate retries it, so a handler can record what it has already done.
- **Attempts and suspensions.** Restate runs a call in attempts without replay. After a crash or an error, the next
  attempt runs the handler again from its first line against what the database has committed, so you write handlers to
  be safe to run again. While waiting on another service, a call can suspend without holding a process; its next
  attempt starts when the answer arrives.

This repository has two libraries:

- **[`@restatedev/sessions`](packages/sessions/README.md)**: the Restate TypeScript SDK plus `restate.sessionObject`.
- **[`@restatedev/agents`](packages/agents/README.md)**: agent frameworks on a session object — pi, LangGraph, and
  OpenCode. The framework keeps its storage in the key's database; each turn survives a crash and stops on cancellation.

Session objects run on Restate's explicit recovery protocol, so they need the
`ghcr.io/restatedev/restate:1.8.2-sessions` image. See [Getting started](#getting-started) to run it.

## A session object

This example keeps notes per user ([`basic/notes.ts`](packages/examples/basic/notes.ts)):

```ts
import * as restate from '@restatedev/sessions';

const notes = restate.sessionObject({
  name: 'notes',
  // Creates each key's database. Each statement runs once per key; append new ones later as needed.
  schema: ['CREATE TABLE notes (text TEXT NOT NULL)'],
  handlers: {
    add: async (ctx, note: string) => {
      await ctx.db.execute('INSERT INTO notes (text) VALUES (?)', [note]);
    },
  },
  views: {
    /** A view only reads, so it can run while `add` is writing. */
    list: async (ctx) => {
      const rows = await ctx.db.query<{ text: string }>('SELECT text FROM notes ORDER BY rowid');
      return rows.map(({ text }) => text);
    },
  },
});

await restate.serve(notes);
```

## Getting started

Requires Node 24 and Docker. Copy the template and start it:

```sh
npx degit restatedev/sdk-sessions/packages/template#v0.14.1 wallet
cd wallet
npm install
node src/01_object.ts
```

Start Restate:

```sh
docker run --rm -p 8080:8080 -p 9070:9070 --add-host=host.docker.internal:host-gateway \
  ghcr.io/restatedev/restate:1.8.2-sessions
```

Register the service and call it:

```sh
npx @restatedev/restate -y deployments register http://host.docker.internal:9080
curl localhost:8080/wallet/alice/hello         # "Hello, alice!"
```

The template is [a tutorial](packages/template/README.md): each lesson adds one idea.

## In Restate's UI

Restate's UI at <http://localhost:9070> shows each invocation and its attempts, including the handler's spans
(`ctx.span`), commits, calls, and sends. In this example
([`basic/orders.ts`](packages/examples/basic/orders.ts)), a handler on an `orders` object records an order, reserves
stock by calling another session object, charges a card in `ctx.working`, books a courier by calling a service that
waits on a durable timer, and commits the payment along with a send that ships the order later:

![Waterfall for an invocation of orders/place with one attempt, showing the record, reserve, charge, courier, and confirm spans on a timeline alongside the calls to stock/reserve and courier/book and the commits](docs/images/ui-steps-waterfall.png)

When an attempt fails, Restate runs the handler again from its first line against what the database has committed. In
this invocation of the same handler, the payment provider fails the first attempt after the handler commits the order,
and the process is killed during the charge on the second attempt. Both retries find the order already recorded, and
because the reserve call has an idempotency key, it matches the first call and gets its result. The third attempt
returns. The example's top comment shows how to make its attempts fail this way (`FLAKY`):

![The Attempts tab for an invocation of orders/place: attempt 1 failed with "payment provider unavailable" after committing the order, attempt 2 failed when its process was killed during the charge, and attempt 3 ran every span, committed, sent orders/ship, and returned](docs/images/ui-retries-attempts.png)

The same invocation as a waterfall, showing the backoff between attempts:

![Waterfall for the same invocation: three attempts, the first two failed in red and the last in green, with their spans, calls, commits, and the backoffs between them](docs/images/ui-retries-waterfall.png)

## pi on a session object

Install `@restatedev/agents` with `@restatedev/sessions` and pi's packages ([pi](docs/integrations/pi.md#install)):

```sh
npm install @restatedev/agents @restatedev/sessions @earendil-works/pi-durable@~1.8.0 @earendil-works/pi-ai@~1.8.0 @earendil-works/chord@~1.8.0
```

Pass pi's models, agent, and tools to `ask` and `messages` from `@restatedev/agents/pi` to run a pi turn per invocation
and read its history ([`basic/pi.ts`](packages/examples/basic/pi.ts)):

```ts
const model = { provider: 'openai', modelId: 'gpt-6-sol' };
const pi = (ctx: restate.SessionContext) => ({ models, agent: { model }, tools: [transfer(ctx)] });

chat: (ctx, message: string) => ask(ctx, pi(ctx), message),
```

In Restate's UI, each model request and tool call of a turn is a span of its own, beside pi's commits. Here a turn of
an agent with a scripted model makes a model request, runs a tool that calls another session object, makes a second
request, runs two tools at once, and makes a last request:

![Waterfall for an invocation of planner/alice/chat with one attempt: the spans model scripted/planner, tool check_stock with its call to stock/count, model scripted/planner, tool quote and tool reserve side by side, and model scripted/planner again, among pi's commits](docs/images/ui-pi-turn-waterfall.png)

## LangGraph on a session object

Install `@restatedev/agents` with `@restatedev/sessions` and LangGraph's packages
([LangGraph](docs/integrations/langgraph.md#install)):

```sh
npm install @restatedev/agents @restatedev/sessions @langchain/langgraph@^1.7.3 @langchain/langgraph-checkpoint@^1.2.2 @langchain/core@^1.4.0
```

Compile your graph once with `SqlCheckpointSaver` from `@restatedev/agents/langgraph`, run turns with `ask` (tools read
`ctx` via `sessionContext(config)`), and read the thread in a view with `messages`
([`basic/langgraph.ts`](packages/examples/basic/langgraph.ts)):

```ts
const tools = [transfer];
const modelWithTools = model.bindTools(tools);
const app = new StateGraph(MessagesAnnotation)
  .addNode('model', async ({ messages: thread }) => ({ messages: [await modelWithTools.invoke(thread)] }))
  .addNode('tools', new ToolNode(tools))
  .addEdge('__start__', 'model')
  .addConditionalEdges('model', toolsCondition)
  .addEdge('tools', 'model')
  .compile({ checkpointer: new SqlCheckpointSaver() });

chat: (ctx, message: string) => ask(ctx, app, message),
history: async (ctx) =>
  (await messages(ctx.db)).flatMap((m) => {
    if (HumanMessage.isInstance(m)) return [{ role: 'user', text: m.text }];
    // The tools' results are left out.
    if (!AIMessage.isInstance(m)) return [];
    const rows = (m.tool_calls ?? []).map((call) => ({ role: 'tool call', text: call.name }));
    // One that only calls tools often has no text: its calls are its rows.
    if (m.text !== '') rows.unshift({ role: 'assistant', text: m.text });
    return rows;
  }),
```

In Restate's UI, each node's run, model request, and tool call of a turn is a span of its own, beside LangGraph's
commits of each step. Here the same turn as above, on LangGraph:

![Waterfall for an invocation of planner/alice/chat with one attempt: the spans node model and model scripted/planner, node tools and tool check_stock with its call to stock/count, node model again, node tools with tool quote and tool reserve side by side, and a last node model, with a commit after each step](docs/images/ui-langgraph-turn-waterfall.png)

## OpenCode on a session object

Install `@restatedev/agents` with `@restatedev/sessions` and OpenCode's packages, at exactly these versions
([OpenCode](docs/integrations/opencode.md#install)):

```sh
npm install @restatedev/agents @restatedev/sessions @opencode/core@2.4.5 @opencode/plugin@2.4.5 @opencode/server@2.4.5 effect@4.1.0 zod
```

Configure `OpenCodeOptions` once, run turns with `ask`, and read the session's history with `messages`
([`basic/opencode.ts`](packages/examples/basic/opencode.ts)):

```ts
const options: OpenCodeOptions = {
  config: {
    default_agent: 'build',
    provider: { openai: { options: { apiKey: '{env:OPENAI_API_KEY}' } } },
  },
  model: { providerID: 'openai', id: 'gpt-6-sol' },
  agent: 'build',
  plugins: (ctx) => [transfer(ctx)],
};

chat: (ctx, message: string) => ask(ctx, options, message),
history: async (ctx) =>
  (await messages(ctx, options)).flatMap((m) => {
    if (m.type === 'user') return [{ role: 'user', text: m.text }];
    if (m.type !== 'assistant') return [];
    const text = m.content.flatMap((part) => (part.type === 'text' ? [part.text] : [])).join('');
    const rows = m.content.flatMap((part) =>
      part.type === 'tool' ? [{ role: 'tool call', text: part.name }] : [],
    );
    if (text !== '') rows.unshift({ role: 'assistant', text });
    return rows;
  }),
```

OpenCode keeps each key's session in a separate `opencode` database beside `ctx.db`, with host config and instruction
discovery turned off, and records each model step and tool call as a span in Restate's UI.

## Documentation

- [`docs/README.md`](docs/README.md): a map of the documentation, organized by question.
- [Getting started](docs/start/first-session.md), then [concepts](docs/start/mental-model.md) for the model on one page.
- [The tutorial](packages/template/README.md): builds a wallet one idea per file, from a session object with one
  handler to a pi assistant.
- Session objects: [the database](docs/sessions/database.md), [retries](docs/sessions/retries.md),
  [calls and sends](docs/sessions/calls-and-sends.md), [long work](docs/sessions/long-work.md),
  [cancellation](docs/sessions/cancellation.md), [views](docs/sessions/views.md),
  [operations](docs/applications/operations.md), [testing](docs/applications/testing.md).
- Agents: [overview](docs/agents/README.md), [pi](docs/integrations/pi.md),
  [LangGraph](docs/integrations/langgraph.md), [OpenCode](docs/integrations/opencode.md), [turns](docs/agents/turns.md),
  [tools](docs/agents/tools.md), [limits](docs/agents/limits.md).
- [The specification](docs/semantics.md): every rule for handlers, views, and turns, with the tests that cover them.
- Package references: [`@restatedev/sessions`](packages/sessions/README.md), its
  [storage addon](packages/sessions/native/README.md), and [`@restatedev/agents`](packages/agents/README.md), plus
  [the examples](packages/examples/README.md).

## Repository

This is a pnpm workspace with five packages, each with its own README, plus a per-platform package for the addon in
`packages/sessions/npm`:

- [`packages/sessions`](packages/sessions/README.md): `@restatedev/sessions`, with the Rust addon in
  [`native/`](packages/sessions/native/README.md).
- [`packages/agents`](packages/agents/README.md): `@restatedev/agents`.
- [`packages/template`](packages/template/README.md): the tutorial.
- [`packages/examples`](packages/examples/README.md): examples, each a file you can run with Node.
- [`packages/e2e`](packages/e2e/README.md): tests against a real Restate server, as well as tests of the packages as a
  user installs them.

[`CONTRIBUTING.md`](CONTRIBUTING.md) explains how to build, test, package, and release the repository, including
running tests against a real Restate server (`pnpm test` runs all unit tests without a Restate server).
