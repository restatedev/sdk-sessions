# @restatedev/agents

Agent frameworks on [`@restatedev/sessions`](../sessions/README.md): pi,
LangGraph and OpenCode. An integration here is a framework's own storage moved into a
session object's database (`ctx.db`), plus the little a turn needs to
survive a crash in a handler and to stop when it is cancelled. You write a
plain `restate.sessionObject`, open the framework over `ctx.db` with the
integration, and use the framework as its own docs describe. The framework
keeps its own history.

The guide to these integrations, page by page, starts at [`docs/README.md`](../../docs/README.md).

Each framework is an entry of its own. Every framework package is an
optional peer dependency, so nothing is installed for you: install the
packages of the entry you use beside `@restatedev/sessions`, so that your
code and the integration share them.

| Entry                          | Framework  | Packages to install                                                                                       |
| ------------------------------ | ---------- | --------------------------------------------------------------------------------------------------------- |
| `@restatedev/agents/pi`        | pi-durable | `@earendil-works/pi-durable` `~1.8.0`, `@earendil-works/pi-ai` `~1.8.0`, `@earendil-works/chord` `~1.8.0` |
| `@restatedev/agents/langgraph` | LangGraph  | `@langchain/langgraph` `^1.7.3`, `@langchain/langgraph-checkpoint` `^1.2.2`, `@langchain/core` `^1.4.0`   |
| `@restatedev/agents/opencode`  | OpenCode   | `@opencode/core` `2.4.5`, `@opencode/plugin` `2.4.5`, `@opencode/server` `2.4.5`, `effect` `4.1.0`        |

The model's key is read from the environment of the process that serves the
session object, not from Restate: pi's `openaiProvider()` and LangChain's
`ChatOpenAI` read `OPENAI_API_KEY`, and each other provider its own variable
([the model's key](../../docs/integrations/pi.md#the-models-key)).

A handler is not replayed: a retried attempt runs from its first line,
against what the database holds. What every integration settles is the same:

- **The attempt is kept alive for the whole turn.** `ask` runs the turn inside
  one `ctx.stoppable` scope, keeping the attempt alive through model requests
  and tool calls. A tool that only waits on another service writes
  `await ctx.suspendable(() => ctx.rpc(...).handler(...))`, pausing that scope
  so the invocation may suspend on the call. While one tool waits in
  `ctx.suspendable`, a concurrent tool's own long work is not kept alive unless
  wrapped in `ctx.working`.
- **A retried attempt finds the turn it was in**, by the turn's request id
  (by default `ctx.request.id`), instead of asking for it again. A tool that
  calls another object passes an idempotency key: made of the session's key and
  the tool call's id (`${ctx.key}:${callId}` in pi, `${ctx.key}:${toolCall.id}`
  in LangGraph), or `ctx.request.id`, the tool name and explicit effect fields
  in OpenCode (which asks the model again after a restart and issues a new call id if the model calls the tool again).
- **A cancelled turn stops.** A cancellation (a Stop button: a view that
  calls `ctx.cancel`, see
  [cancelling an invocation](../sessions/README.md#cancelling-an-invocation))
  stops the model request or the tool in flight at once, and the turn ends as
  cancelled (`[409] Cancelled`) promptly. A cancellation during a tool's call
  to another object cancels that call's invocation too. The next message takes
  one model request, which holds the cancelled message.
- **An attempt that ends mid-request stops too:** its request is aborted,
  and the retried attempt asks again. pi counts each such cut-off with the
  model's errors against its retry policy: a request cut off four times ends
  the turn unanswered. LangGraph and OpenCode ask again with no limit.
- **Each step of a turn is a span** in Restate's UI, which only shows it:
  pi's model requests and tool calls; LangGraph's nodes, model requests and
  tool calls; OpenCode's model steps and tool calls.

What a turn does, rule by rule, what the tests show of it and what it
assumes of Restate, the frameworks and you is specified in
[`docs/semantics.md`](../../docs/semantics.md).

## pi

Example: [`basic/pi.ts`](../examples/basic/pi.ts).

`@restatedev/agents/pi` exports five things: `SqlDatabase`, `openStorage`, `ask`, `messages`, and `spans` (plus the `PiOptions` and `AskOptions` types).

```ts
const pi = (ctx: restate.SessionContext) => ({ models, agent: { model }, tools: [transfer(ctx)] });

handlers: {
  chat: (ctx, message: string) => ask(ctx, pi(ctx), message),
  history: (ctx) => messages(ctx, pi(ctx)),
},
```

- `new SqlDatabase(ctx.db)`: pi-durable's `SqliteDatabase` facade over `ctx.db`; each pi transaction is one database transaction and `close()` is a no-op.
- `openStorage(ctx.db, prefix?)`: opens pi-durable's `SqliteStorage` over `SqlDatabase` under its own table prefix (`restate_pi_` by default).
- `ask(ctx, options, message, { requestId? }?)`: runs one retry-safe turn on pi's root conversation inside one `ctx.stoppable` scope, installing `options.tools` as the extension `tools`, passing `restartLimit: Infinity` and `afterFailedRun: 'continue'` unless `options.settings` sets them, and observing spans with `spans(ctx, signal)`. `requestId` defaults to `ctx.request.id`. On a cancellation `ask` calls `Conversation.abort()` so pi stores its abort and the turn ends cancelled; at an attempt's end it closes the Harness without aborting the conversation so the next attempt resumes it. A turn pi ends unanswered rejects with a `TerminalError` naming pi's reason only (`unanswered: <reason>`).
- `messages(ctx, options)`: reads the root conversation's messages (`[]` before its first turn) through a read-only Harness (`readOnly: true`) and closes it. Read in a handler, not a view: pi's `SqliteStorage.open` runs its migrations transaction on open, which a view's read-only database refuses.
- `spans(ctx, signal?)`: a `TelemetryContext` adapter that observes pi's model requests (`model` with the provider and model id) and tool calls (`tool` with the tool name) as `ctx.span`s, ending failed steps with the error or `aborted` on cancellation.

For pi's own Harness beyond one turn (such as `root.configure`), open `Harness.open(await openStorage(ctx.db), ...)` directly ([pi](../../docs/integrations/pi.md#the-agent-of-a-conversation)).

## LangGraph

Example: [`basic/langgraph.ts`](../examples/basic/langgraph.ts).

`@restatedev/agents/langgraph` exports five things: `SqlCheckpointSaver`, `ask`, `messages`, `runConfig`, and `sessionContext` (plus the `AskOptions` type).

```ts
const app = graph.compile({ checkpointer: new SqlCheckpointSaver() });

handlers: { chat: (ctx, message: string) => ask(ctx, app, message) },
views:    { history: (ctx) => messages(ctx.db) },
```

- `new SqlCheckpointSaver(db?, serde?)`: LangGraph checkpointer backed by the run's `ctx.db` (tables `langgraph_checkpoints` and `langgraph_writes`), ported from `@langchain/langgraph-checkpoint-sqlite`. Pass no database when compiling a graph once at module scope — `ask` and `runConfig` supply the invocation's database through LangGraph's run config. Pass an explicit `ctx.db` for calls that carry no run (`messages` or `deleteThread(threadId)`). Tables are created on first write in a handler; a view creates nothing and reads an unwritten thread as empty. Every checkpoint is kept; call `new SqlCheckpointSaver(ctx.db).deleteThread(threadId)` to drop a thread.
- `ask(ctx, app, message, { requestId?, thread? }?)`: runs one retry-safe turn inside one `ctx.stoppable` scope with `runConfig(ctx, { thread, signal })`. `requestId` defaults to `ctx.request.id` and `thread` to `'main'`. On a retry, `ask` finds its message by id, resumes a cut-off last message (`invoke(null, …)`), or returns the stored answer without running. A new message goes in after an error answer to each tool call a cut-off turn left open. LangGraph's `GraphRecursionError`, `InvalidUpdateError`, `EmptyInputError`, LangChain's `ContextOverflowError`, and any model request refusal carrying an HTTP 4xx status other than 408, 409, 425 and 429 (on itself or along its `cause` chain) are rethrown as a `TerminalError` naming the error or status only.
- `messages(ctx.db, thread?)`: reads the thread's latest checkpoint directly from the database in a handler or a view, returning its messages (`[]` for a thread never written) without writing or compiling a graph.
- `runConfig(ctx, { thread?, signal? }?)`: returns the run config for a compiled graph: `thread_id`, the invocation's `SessionContext` (under a private symbol key in `configurable`, never copied into checkpoints or metadata), `durability: 'sync'`, `signal`, and a callback handler that records model requests (`model` with the provider and model name), tool calls (`tool <name>`), and nodes (`node <name>`) as `ctx.span`s.
- `sessionContext(config)`: returns the current invocation's `SessionContext` from the run config handed to a tool or node (throwing an `Error` if the run was not started with `ask` or `runConfig`).

For your own `invoke` or `stream`, wrap it in `ctx.stoppable`:

```ts
await ctx.stoppable((signal) => app.invoke(input, runConfig(ctx, { signal })));
```

A tool that awaits a call in `ctx.suspendable` pauses `ask`'s (or your `ctx.stoppable`'s) scope so the invocation may suspend on the call. While one tool waits in `ctx.suspendable`, a concurrent tool's own work is not kept alive by the paused run scope; wrap such work in `ctx.working`.

## OpenCode

Example: [`basic/opencode.ts`](../examples/basic/opencode.ts). Guide: [`docs/integrations/opencode.md`](../../docs/integrations/opencode.md).

`@restatedev/agents/opencode` exports two functions (`ask`, `messages`) and three types (`OpenCodeOptions`, `AskOptions`, `OpenCodeMessage`).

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

handlers: {
  chat: (ctx, message: string) => ask(ctx, options, message),
  history: (ctx) => messages(ctx, options),
},
```

- `ask(ctx, options, message, { requestId? }?)`: runs one retry-safe OpenCode turn inside one `ctx.stoppable` scope, booting a fresh embedded OpenCode host over the key's `opencode` database (`ses_main`), sweeping interrupted turns with `SessionRestart` (`maxAttempts: Infinity`), recording model steps and tool calls as `ctx.span`s, and tearing down the host before returning. `requestId` defaults to `ctx.request.id` (stored as `msg_${requestId}`). On a cancellation `ask` interrupts the session (or, when the attempt starts cancelled, marks any claimed turn interrupted and releases its claim without asking the model); at an attempt's end it closes the host without interrupting so the next attempt resumes the turn. Failed turns reject with `TerminalError("unanswered: <outcome>")`, with provider details on the step's span.
- `messages(ctx, options)`: returns the session's stored `OpenCodeMessage[]` (`SessionMessage.Info[]`) in ascending order (`[]` before the first turn), without running `SessionRestart.sweep()`. Runs in a handler (not a view) because booting OpenCode runs its SQLite migrations.
- Discovery of host config, instructions, skills and auth files is unconditionally off, and OpenCode's environment prompt block is omitted ([what OpenCode is shown of the machine](../../docs/integrations/opencode.md#what-opencode-is-shown-of-the-machine)).
- After a crash or suspension, OpenCode marks a cut-off tool call interrupted and makes one model request after the resume; whether the model calls the tool again (under a new call id) or answers without knowing the tool's result is the model's choice. Key tool calls by `ctx.request.id`, tool name, and explicit effect fields, and prefer awaiting `ctx.rpc` directly over `ctx.suspendable` unless an answer that may not know the result is acceptable ([tools](../../docs/integrations/opencode.md#tools)).

## Tables

The integrations' tables are in `ctx.db`: `restate_pi_*` (pi's) and `langgraph_checkpoints` and `langgraph_writes` (LangGraph's checkpoints). OpenCode keeps its own tables in a separate named database beside `ctx.db` (`database(ctx.db, 'opencode')`), so your tables in `ctx.db` do not collide with OpenCode's. Give yours other names in `ctx.db`.

## Tests

`pnpm --filter @restatedev/agents test`: for each framework, on scripted models
(`test/fakes/`), turns through retries, crashes, left runs, spans,
cancellation (`test/stop.test.ts`), long tools (`test/tools.test.ts`), and
`ctx.suspendable` (`test/suspendable.test.ts`); pi-durable's and LangGraph's
storage suites, plus OpenCode's turn, span and machine-isolation suites; and a
check that each entry reaches only its own framework. `test/slow.ts` (pi),
`test/slow-langgraph.ts` and `test/slow-opencode.ts` are session objects whose
model takes `SLOW_SECONDS` (default 75) to answer, with a tool whose call takes
`SLOW_TOOL_SECONDS` (in `ctx.suspendable` with `SLOW_TOOL_SUSPENDS=1`) or
that works `SLOW_WORK_SECONDS`, for a real server (give `PORT`;
`NO_KEEPALIVE=1` runs pi outside `ctx.stoppable`).
