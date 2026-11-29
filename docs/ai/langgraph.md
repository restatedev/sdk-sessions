# LangGraph

This page shows how to run a LangGraph app on a session object with
`withLangGraph`: one turn per invocation, its history in a view, its tools,
and your own `invoke`. It also says what a crash, a retry and a cancellation
do to a LangGraph turn.

## Install

```sh
npm install @restatedev/sessions @restatedev/ai @langchain/langgraph@^1.7.3 @langchain/langgraph-checkpoint@^1.2.2 @langchain/core@^1.4.0
```

Add the model provider you use (the example uses `@langchain/openai`) and
`zod` for tool schemas.

## Configure once

`withLangGraph({ app })` runs once, at module scope. `app` builds the
invocation's app with the checkpointer it is given; compile with exactly that
checkpointer, or the first use is a `TerminalError`. LangGraph binds tools as
the graph is built, so tools that need `ctx` are made here.

<!-- from: packages/examples/docs/langgraph-teller.ts#factory -->

```ts
const langgraph = withLangGraph({
  app: (ctx, checkpointer) => {
    const tools = [transfer(ctx)];
    return new StateGraph(MessagesAnnotation)
      .addNode('model', async ({ messages }) => ({ messages: [await model.bindTools(tools).invoke(messages)] }))
      .addNode('tools', new ToolNode(tools))
      .addEdge('__start__', 'model')
      .addConditionalEdges('model', toolsCondition)
      .addEdge('tools', 'model')
      .compile({ checkpointer });
  },
});
```

The checkpoints go to `ctx.db`, in tables `restate_langgraph_*`.

## A turn

<!-- from: packages/examples/docs/langgraph-teller.ts#chat -->

```ts
chat: (ctx, message: string) => langgraph(ctx, ({ ask }) => ask(message)),
```

`ask(message)` runs the thread with a `HumanMessage` whose id is
`ctx.request.id` and returns the text of the run's last message. A retried
attempt finds that message in the thread: if the run finished it returns its
answer without running, otherwise it resumes the run from its last stored
step. One `ask` per closure: a second rejects with a `TerminalError`.

## History in a view

<!-- from: packages/examples/docs/langgraph-teller.ts#history -->

```ts
history: (ctx) =>
  langgraph(ctx, async ({ messages }) => (await messages()).map((m) => ({ role: m.getType(), text: m.text }))),
```

`withLangGraph` takes a view's context too. In a view the closure gets
`messages()`, `app` and a `config` with the thread only; `messages()` writes
nothing and runs nothing, and `ask` is a `TerminalError`. A view does not wait
for a running turn: it reads the thread as stored when it started
([views](../sessions/views.md#what-a-view-sees)).

## Tools

<!-- from: packages/examples/docs/langgraph-teller.ts#tool -->

```ts
const transfer = (ctx: restate.SessionContext) =>
  tool(
    async (move, { toolCall }) => {
      if (!toolCall?.id) throw new Error('a tool call without an id');
      const idempotencyKey = `${ctx.request.id}:${toolCall.id}`;
      return ctx.suspendable(() => ctx.rpc(books, 'main', { idempotencyKey }).transfer(move));
    },
    {
      name: 'transfer',
      description: 'Move an amount of money from one account to another.',
      schema: z.object({ from: z.number(), to: z.number(), amount: z.number().min(1) }),
    },
  );
```

- The run's callbacks keep the attempt alive while a model request is open
  or a tool runs. That covers a tool run by `ToolNode` or invoked from a node;
  a tool's function called directly, outside LangChain's runnables, is not
  kept alive.
- The stop signal reaches a tool as `config.signal` (the second argument's
  `signal`).
- `ctx.suspendable` lets the invocation suspend on a wait in a tool made with
  LangChain's `tool`. In a tool whose own `_call` runs the function it pauses
  nothing, and the tool is kept alive for its whole length.
  [Tools](tools.md) has the details.

## When things go wrong

- **The attempt dies during a model request.** The retry resumes the run from
  its last stored step and makes the request again, with no limit in this
  package. A model reply that was stored is not requested again.
- **The attempt dies during a tool call.** The retry runs the tool call again
  under the same tool call id, unless its result was stored, so the
  idempotency key reaches the same callee invocation.
- **A model request fails.** LangGraph's error is retryable: the attempt
  fails, Restate retries the invocation, and the retry resumes the run. Only
  `GraphRecursionError`, `InvalidUpdateError` and `EmptyInputError` end the
  invocation with a `TerminalError`. pi and OpenCode end such a turn instead
  ([limits](limits.md)).
- **The invocation is cancelled.** The run rejects at once and the
  invocation ends with `CancelledError`. During a model request the step is
  not stored: the thread holds the message with no reply. During a tool the
  thread holds the model's reply with its tool call, unanswered (below). A
  tool that ignores `config.signal` runs on in the process after the
  invocation ended.
- **A turn left with open tool calls** (cancelled in a tool, or never
  retried): the next message goes in after one `ToolMessage` per open call,
  with status `error` and the content "This tool call was cancelled before it
  finished.", since a model provider rejects a request with an unanswered
  call.

[Turns](turns.md) compares these outcomes with pi and OpenCode.

## Options

| Option   | What it is                                                                                          |
| -------- | --------------------------------------------------------------------------------------------------- |
| `app`    | `(ctx, checkpointer) => app`, called once per invocation on first use. Compile with `checkpointer`. |
| `thread` | The thread id. Default `'main'`.                                                                    |

## What the closure gets

Fresh for each invocation, and ended with the closure:

| Name         | What it is                                                                                         |
| ------------ | -------------------------------------------------------------------------------------------------- |
| `ask`        | One turn of the thread, its message's id the request id. Returns the answer's text. Not in a view. |
| `messages()` | The thread's `messages` channel, `[]` for a new thread.                                            |
| `app`        | The invocation's app, built on first use.                                                          |
| `config`     | The thread, `durability: 'sync'`, the keep-alive `callbacks` and the stop `signal`.                |

A use after the closure ended throws a plain `Error`.

## Your own invoke

`app` and `config` are for a run `ask` does not make, such as one with its own
`recursionLimit`:

<!-- from: packages/examples/docs/langgraph-teller.ts#invoke -->

```ts
chatInSixSteps: (ctx, message: string) =>
  langgraph(ctx, async ({ app, config }) => {
    const state = await app.getState(config);
    const said: BaseMessage[] = state.values.messages ?? [];
    const found = said.some((m) => m.id === ctx.request.id);
    // A retry of a run that finished: its answer.
    if (found && state.tasks.length === 0) return said.at(-1)!.text;
    // A retry of a run cut off resumes it (null); a new message has the request id as its id.
    const input = found ? null : { messages: [new HumanMessage({ id: ctx.request.id, content: message })] };
    const result = await app.invoke(input, { ...config, recursionLimit: 6 });
    return result.messages.at(-1)!.text;
  }),
```

Pass `config` as given: `durability: 'sync'` stores each step before the
next, which is what a retry resumes from. Give the message the request id,
and on a retry resume with `null`, or a second run of the message starts.
This example does not answer the tool calls a cut-off turn left open; your
own `invoke` has to put a `ToolMessage` for each ahead of the new message, as
`ask` does. A `GraphRecursionError` from the limit ends the invocation with a
`TerminalError`.

## Exactly

- [T-1 to T-9](../semantics.md#common-to-the-three-integrations): the
  factory, a turn, `messages()`.
- [T-19 to T-26, T-37](../semantics.md#langgraph): the app, `ask`, retries,
  errors, open tool calls, the view.
- [C-2, C-5, C-9, C-10](../semantics.md#4-cancellation-of-a-turn): LangGraph
  cancelled.
- [U-2, U-4, U-5](../semantics.md#5-suspension-in-a-turn): suspension in a
  LangGraph tool.
- [T-21, T-24, T-26, T-37](../semantics.md#7-known-limits-and-open-decisions):
  known limits.
