# LangGraph

This page shows how to run a LangGraph app on a session object with
`SqlCheckpointSaver`, `ask`, `messages`, `runConfig` and `sessionContext`:
define the tools and compile the graph once at module scope, run turns under a
request id, read history in a view, and write your own `invoke`. It also says
what a crash, a retry and a cancellation do to a LangGraph turn. The code on
this page is one file you can run,
[`packages/examples/docs/langgraph-teller.ts`](../../packages/examples/docs/langgraph-teller.ts);
its top comment has the commands. Once it runs and is registered:

```sh
curl localhost:8080/langgraph_teller/alice/chat --json '"Please move 5 from account 1 to account 2"'
curl localhost:8080/langgraph_teller/alice/confirm --json '"Please move 3 from account 2 to account 1"'
curl localhost:8080/langgraph_teller/alice/chatWithId --json '{"id": "order-7", "message": "Please move 4 from account 1 to account 3"}'
curl localhost:8080/langgraph_teller/alice/history
curl localhost:8080/books/main/moves    # each transfer, recorded once
```

## Install

In your project, install `@restatedev/agents` with `@restatedev/sessions` and
LangGraph's packages:

```sh
npm install @restatedev/agents @restatedev/sessions @langchain/langgraph@^1.7.3 @langchain/langgraph-checkpoint@^1.2.2 @langchain/core@^1.4.0
```

Add the model provider you use (the example uses `@langchain/openai`) and
`zod` for tool schemas: `npm install @langchain/openai zod`. pi's packages
are not needed: each integration's framework is an optional peer of
`@restatedev/agents`.

Restate runs from its image, and the service is registered as in getting started
([run it](../start/first-session.md#run-it)).

## The model's key

LangChain's model classes read their key from the environment of the
process that serves the session object, not from Restate: `ChatOpenAI`
reads `OPENAI_API_KEY`. Set it where you start the service:

```sh
OPENAI_API_KEY=… node docs/langgraph-teller.ts    # from packages/examples
```

A wrong key fails the model request with the provider's refusal (a 401),
which ends the invocation with a `TerminalError` ("request refused (401)");
Restate does not retry it. The provider's message is on the model request's
span in Restate's UI ([when things go wrong](#when-things-go-wrong)).

## Define the tools and the graph

Define your tools and compile your graph once at module scope. A tool reads
the invocation's `SessionContext` from its run config with
`sessionContext(config)`:

<!-- from: packages/examples/docs/langgraph-teller.ts#tool -->

```ts
const transfer = tool(
  async (move, config) => {
    const ctx = sessionContext(config);
    if (!config.toolCall?.id) throw new Error('a tool call without an id');
    // The session's key and the call id: the same in every invocation that runs or resumes this call.
    const idempotencyKey = `${ctx.key}:${config.toolCall.id}`;
    return ctx.suspendable(() => ctx.rpc(books, 'main', { idempotencyKey }).transfer(move));
  },
  {
    name: 'transfer',
    description: 'Move an amount of money from one account to another.',
    schema: z.object({ from: z.number(), to: z.number(), amount: z.number().min(1) }),
  },
);
```

Compile the graph once with `new SqlCheckpointSaver()`:

<!-- from: packages/examples/docs/langgraph-teller.ts#app -->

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
```

One compiled `app` serves every invocation of every key concurrently. At run
time, `ask` (and `runConfig`) carries `ctx` through LangGraph's run config, so
`SqlCheckpointSaver` reads and writes that invocation's `ctx.db` and
`sessionContext(config)` returns that invocation's `ctx` in any tool, node, or
subgraph (throwing if `config.signal` has aborted). Nothing of `ctx` is stored
in a checkpoint or its metadata.

Checkpoints go to `ctx.db`, in tables `langgraph_checkpoints` and
`langgraph_writes`. Tables are created on first write in a handler. Every
checkpoint is kept, with its full state at each step; call
`new SqlCheckpointSaver(ctx.db).deleteThread(threadId)` to drop a thread
([limits](../agents/limits.md#langgraph)).

## A turn

<!-- from: packages/examples/docs/langgraph-teller.ts#chat -->

```ts
chat: (ctx, message: string) => ask(ctx, app, message),
```

`ask(ctx, app, message, options?)` runs inside one `ctx.stoppable` scope with
`runConfig(ctx, { thread, signal })` (`durability: 'sync'`, the invocation's
context, the stop signal, and step spans). It gives the `HumanMessage` the
request id and returns the text of the run's last message. A retried attempt
finds that message in the thread: if its run finished, it returns its answer
without running; if the run was cut off, it resumes it from its last stored
step.

In Restate's UI (the invocation's page, Waterfall tab) each step of a turn is
a span of its own: each node's run is `node <name>` (`node model`,
`node tools`), each model request `model <provider>/<model name>`
(`model openai/gpt-6-sol`), from the names the model gives LangChain, and
each tool call `tool <name>` (`tool transfer`). Each lasts from the step's
start to its end; a step that fails ends its span with the error (up to
1000 characters). The spans are side by side, not nested: LangChain's
callbacks open them, and nothing runs inside one, so what a tool does (a
call to another service, a commit) and LangGraph's commits of each step are
shown beside them. A span left open when the attempt ends (a tool that
suspends, a crash) has no end in that attempt; the next attempt opens a new
one when it runs the step again. The spans only show the turn: LangGraph
makes the same requests and commits with them.

### The request id

`ask(ctx, app, message, { requestId, thread })` gives the message the id
`requestId` (default: `ctx.request.id`) on `thread` (default: `'main'`).
`ctx.request.id` is the same on every attempt, so a retry finds the message of
the earlier attempt instead of putting it in again.

- **In one attempt**, a second `ask` under an id the thread holds, the
  default included, gets the answer of that message's run, and its own message
  is not stored. To ask again in one invocation, pass another `requestId`.
- **Across attempts**, the same id is the retry: a run that ended returns
  its answer without a model request, and the run of the thread's last
  message, cut off, is resumed. `ask` tells a turn by its human message: a
  graph whose node adds a human message during the run is not resumed
  after a crash ([limits](../agents/limits.md#langgraph)).
- **Across invocations**, an id the thread holds returns the answer of that
  message's run, whichever invocation asked it: an id of your own (an order
  number, a client's message id) makes a message idempotent. The run of the
  thread's last message, if another invocation left it cut off, is resumed
  by an `ask` under its id, as LangGraph resumes a thread with pending steps.
  But once another message followed a run that never ended (cancelled, or
  left by an invocation never retried), `ask` under its id returns the last
  message before the next one, which is no answer: the message itself, or
  the error answer to its cut-off tool call ([limits](../agents/limits.md#langgraph)).

A message under an id of the caller's, given with the message:

<!-- from: packages/examples/docs/langgraph-teller.ts#request-id -->

```ts
// The caller's own id (an order number): asked again under it, by a retry or by another invocation, the message
// gets the answer of its first run, and makes no second turn.
chatWithId: (ctx, { id, message }: { id: string; message: string }) => ask(ctx, app, message, { requestId: id }),
```

Sent twice, it is answered twice with the same text, and the second
invocation makes no model request and no transfer:

```sh
curl localhost:8080/langgraph_teller/alice/chatWithId --json '{"id": "order-7", "message": "Please move 4 from account 1 to account 3"}'
curl localhost:8080/langgraph_teller/alice/chatWithId --json '{"id": "order-7", "message": "Please move 4 from account 1 to account 3"}'
curl localhost:8080/books/main/moves    # one move of 4
```

Two turns in one invocation, the second under an id of its own:

<!-- from: packages/examples/docs/langgraph-teller.ts#confirm -->

```ts
// Two turns in one invocation: the second `ask` has an id of its own, the same on every attempt.
confirm: async (ctx, message: string) => {
  const answer = await ask(ctx, app, message);
  const check = await ask(ctx, app, 'In one line: which accounts and amounts did you just move?', {
    requestId: `${ctx.request.id}:check`,
  });
  return { answer, check };
},
```

A crash in the second turn retries the invocation: the first `ask` returns
its stored answer, and the second resumes its run. The id must be the same
on every attempt, as these are: an id made at random in the handler is not
found by the retry, which then puts the message in again, after an error
answer to the cut-off run's open tool calls, so one message makes two turns,
and a tool the model calls runs in each.

Make the asks of a thread one after the other. `ask` does not queue: two
asks made at once (`Promise.all`) are two runs of the thread from the same
checkpoint, as two `invoke`s would be on any host. Each returns its answer,
but the thread keeps only the run that stored last: the other's message and
answer are not in its history.

## History in a view

<!-- from: packages/examples/docs/langgraph-teller.ts#history -->

```ts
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

`messages(ctx.db, thread?)` reads the thread's latest checkpoint directly from
the database, without compiling a graph, and returns its `messages` channel
(`[]` for a thread never written). It works in a handler or a view and writes
nothing. A view does not wait for a running turn: it reads the thread as stored
when it started ([views](../sessions/views.md#what-a-view-sees)).

## Tools

- A tool defined at module scope gets its invocation's `SessionContext` from
  `sessionContext(config)` (the second argument LangGraph hands every tool and
  node).
- `ask` runs the whole graph inside one `ctx.stoppable` scope, keeping the
  attempt alive through model requests and tools.
- The stop signal reaches a tool as `config.signal` (the second argument's
  `signal`).
- The tool's idempotency key is the session's key and the tool call's id,
  never the invocation id. The call id is the one the stored AI message holds,
  so a run resumed by a retry or by another invocation (an `ask` under the same
  request id) runs the call under the same id, and providers give each call of
  a thread an id of its own (A-49). A key with `ctx.request.id` in it would
  differ in the invocation that resumes the run, and the callee would run
  twice.
- `ToolNode` runs no tool call whose id a tool message of the thread already
  answers. Providers give each call an id of its own; a model that repeats
  one, after the error answer of a cut-off call (below), has its call
  skipped.
- `ctx.suspendable` pauses the run's `ctx.stoppable` scope so the invocation
  can suspend on a wait. While one tool waits in `ctx.suspendable`, another
  tool running at the same time is not kept alive by the run's scope: wrap a
  tool's own long work in `ctx.working` if it may run beside a suspending tool.
  [Tools](../agents/tools.md) has the details.

## When things go wrong

- **The attempt dies during a model request.** The retry resumes the run from
  its last stored step and makes the request again, with no limit in this
  package. A model reply that was stored is not requested again.
- **The attempt dies during a tool call.** The retry runs the tool call again
  under the same tool call id, unless its result was stored, so the
  idempotency key reaches the same callee invocation.
- **A model request is refused (4xx) or LangGraph raises a terminal graph
  error.** A model request error that carries an HTTP status of 4xx other than
  408, 409, 425 and 429 (on itself or along its `cause` chain: a bad request, a
  wrong key, a missing model), or LangChain's `ContextOverflowError`, or
  LangGraph's `GraphRecursionError`, `InvalidUpdateError` or `EmptyInputError`,
  ends the invocation with a `TerminalError` naming the error or status only
  (such as "request refused (401)"). Restate does not retry it. A tool's or
  node's own 4xx error is not treated as a model refusal and stays retryable.
  The provider's message is not in the `TerminalError`: it is on the step's
  span in Restate's UI (cut to 1000 characters). The thread holds the message
  with no reply, and the next message's request holds both.
- **A model request fails otherwise.** A 5xx, a 408, 409, 425 or 429, or an
  error with no status (a network error, a timeout) is retryable: the
  attempt fails, Restate retries the invocation as its retry policy says, and
  the retry resumes the run. The provider's message is on the model request's
  span. pi ends a turn on any model error after its own retries
  ([limits](../agents/limits.md)).
- **The invocation is cancelled.** The run rejects at once and the
  invocation ends with `CancelledError`; the spans of the model request or
  the tool call it stopped, and of its node, end as `aborted`. During a
  model request the step is not stored: the thread holds the message with no
  reply. During a tool the thread holds the model's reply with its tool call,
  unanswered (below). A tool that ignores `config.signal` runs on in the
  process after the invocation ended. A tool or node that already got `ctx`
  from `sessionContext(config)` before the cancellation, was busy with work of
  its own, and makes a `ctx.rpc` after it still makes the call and leaves the
  callee running while the turn has ended cancelled (the runtime's rule for a
  call made after a delivered cancellation, S-19): check
  `config.signal?.aborted` before a call that must not happen after a
  cancellation.
- **A turn left with open tool calls** (cancelled in a tool, or never
  retried): the next message goes in after one `ToolMessage` per open call,
  with status `error` and the content "This tool call was cancelled before it
  finished.", since a model provider rejects a request with an unanswered
  call. The answer says nothing of what the tool had done: a call it made
  may have completed.

[Turns](../agents/turns.md) compares these outcomes with pi.

## Exports

| Name                                               | What it is                                                                                                 |
| -------------------------------------------------- | ---------------------------------------------------------------------------------------------------------- |
| `SqlCheckpointSaver(db?, serde?)`                  | LangGraph checkpointer reading `ctx.db` from the run config (or an explicit `db` for direct calls/delete). |
| `ask(ctx, app, message, { requestId?, thread? }?)` | One retry-safe turn on `app`, inside `ctx.stoppable`, with spans and terminal errors.                      |
| `messages(db, thread?)`                            | The thread's stored messages in a handler or a view; `[]` for a thread never written.                      |
| `runConfig(ctx, { thread?, signal? }?)`            | Run config for a compiled graph: thread, session context, `durability: 'sync'`, signal, and step spans.    |
| `sessionContext(config)`                           | The current invocation's `SessionContext`, read from a tool's or node's run config.                        |

## Your own invoke

For a run `ask` does not make, such as one with its own `recursionLimit` or
`stream`, wrap `app.invoke` or `app.stream` in `ctx.stoppable` and pass
`runConfig(ctx, { signal })`:

<!-- from: packages/examples/docs/langgraph-teller.ts#invoke -->

```ts
chatInSixSteps: (ctx, message: string) =>
  ctx.stoppable(async (signal) => {
    const config = { ...runConfig(ctx, { signal }), recursionLimit: 6 };
    const state = await app.getState(config);
    const said: BaseMessage[] = state.values.messages ?? [];
    const found = said.some((m) => m.id === ctx.request.id);
    // A retry of a run that finished: its answer.
    if (found && state.tasks.length === 0) return said.at(-1)!.text;
    // A retry of a run cut off resumes it (null); a new message has the request id as its id.
    const input = found ? null : { messages: [new HumanMessage({ id: ctx.request.id, content: message })] };
    const result = await app.invoke(input, config);
    return result.messages.at(-1)!.text;
  }),
```

`runConfig(ctx, { signal })` sets the thread, passes `ctx` so
`SqlCheckpointSaver` and `sessionContext(config)` reach this invocation, sets
`durability: 'sync'` so each step is stored before the next, forwards `signal`,
and attaches the step spans callback. Give the message the request id, and on a
retry resume with `null`, or a second run of the message starts. This example
does not answer the tool calls a cut-off turn left open; your own `invoke` has
to put a `ToolMessage` for each ahead of the new message, as `ask` does.

## Exactly

- [T-2, T-3, T-6 to T-9](../semantics.md#turns): a turn, `messages()`.
- [T-21 to T-26](../semantics.md#langgraph): `ask`, retries, errors, open tool
  calls, `messages()`.
- [T-40](../semantics.md#langgraph): the spans of a turn.
- [C-2, C-5, C-9, C-10](../semantics.md#4-cancellation-of-a-turn): LangGraph
  cancelled.
- [U-2, U-4, U-5](../semantics.md#5-suspension-in-a-turn): suspension in a
  LangGraph tool.
- [T-21, T-24, T-26](../semantics.md#7-known-limits-and-open-decisions):
  known limits.
