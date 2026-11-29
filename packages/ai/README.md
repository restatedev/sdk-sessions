# @restatedev/ai

Agent frameworks on [`@restatedev/sessions`](../sessions/README.md). An
integration here is a framework's own storage moved into a session object's
database (`ctx.db`), plus the little a turn needs to survive a crash in a
handler and to stop when it is cancelled. You write a plain
`restate.sessionObject`, open the framework over `ctx.db` with the
integration, and use the framework as its own docs describe. The framework
keeps its own history.

The guide to these integrations, page by page, starts at [`docs/README.md`](../../docs/README.md).

Each framework is an entry of its own. Every framework package is an
optional peer dependency, so nothing is installed for you: install the
packages of the entry you use, beside `@restatedev/sessions`.

| Entry                      | Framework              | Packages to install                                                                                          |
| -------------------------- | ---------------------- | ------------------------------------------------------------------------------------------------------------ |
| `@restatedev/ai/pi`        | pi-durable             | `@earendil-works/pi-durable` `~1.7.0`, `@earendil-works/pi-ai` `~1.7.0`, `@earendil-works/chord` `~1.7.0`    |
| `@restatedev/ai/langgraph` | LangGraph              | `@langchain/langgraph` `^1.7.3`, `@langchain/langgraph-checkpoint` `^1.2.2`, `@langchain/core` `^1.4.0`      |
| `@restatedev/ai/opencode`  | OpenCode 2.2, embedded | `@opencode/core`, `@opencode/plugin`, `@opencode/sdk` and `@opencode/server`, each `2.2.7`; `effect` `4.1.0` |

A handler is not replayed: a retried attempt runs from its first line,
against what the database holds. What every integration has to settle is
the same:

- **The attempt is kept alive while a model answers or a tool runs.** Each
  model request and each tool call, a call of Restate's (`ctx.rpc`) the tool
  makes included, runs in `ctx.stoppable`, with nothing written in the tool;
  otherwise Restate shuts the attempt down after a minute without activity,
  and the request is made again, or the tool's work done again. A tool is
  kept alive for its whole length unless it awaits in `ctx.suspendable`: a
  tool that only waits on another service writes
  `await ctx.suspendable(() => ctx.rpc(...).handler(...))`, and while that
  call is pending its scope keeps nothing alive, so an invocation with
  nothing else at work may suspend on the call. That works in pi and
  LangGraph; in OpenCode it has no effect (below).
- **A retried attempt finds the turn it was in**, by an id of the request
  (`ctx.request.id`), instead of asking for it again. A tool that calls
  another object passes an idempotency key made of the request's id and the
  tool call's id.
- **A cancelled turn stops.** A cancellation (a Stop button: a view that
  calls `ctx.cancel`, see
  [cancelling an invocation](../sessions/README.md#cancelling-an-invocation))
  aborts the model request or the tool in flight at once, through the
  scope's stop signal, and the framework stops its run. What it stores as it
  stops is stored, and the turn ends as cancelled (`[409] Cancelled`)
  promptly. A cancellation during a tool's call to another object cancels
  that call's invocation and ends the turn the same way; no model request is
  answered after it. The next message takes one model request, which holds
  the cancelled message. A tool that ignores the signal runs to its end: pi
  waits for it, then ends the turn as cancelled; LangGraph and OpenCode end
  the turn at once, and the tool finishes in the background.
- **An attempt that ends mid-request stops too:** its request is aborted,
  and the retried attempt asks again. pi counts each such cut-off with the
  model's errors against its retry policy: a request cut off four times ends
  the turn unanswered.

So a tool's call to another object does not suspend the invocation, unless
the tool awaits it in `ctx.suspendable` (pi, LangGraph). A call outside a
tool, `ctx.working` and `ctx.stoppable`, or in `ctx.suspendable`, that
outlives Restate's inactivity timeout (a minute) suspends the invocation,
holding no process; a cancellation then ends the turn but not that call (a
[known limit](../sessions/README.md#known-limits)).

What a turn does, rule by rule, what the tests show of it and what it
assumes of Restate, the frameworks and you is specified in
[`docs/semantics.md`](../../docs/semantics.md).

## pi

Example: [`basic/pi.ts`](../examples/basic/pi.ts).

`withPi(options)` is configured once, at module scope, and runs each
invocation's closure:

```ts
const pi = withPi({ models, agent: { model }, tools: (ctx) => [transfer(ctx)] });

chat: (ctx, message: string) => pi(ctx, ({ ask }) => ask(message)),
history: (ctx) => pi(ctx, ({ messages }) => messages()),
```

`options` are pi's `Harness.open` options without `registry` and `readOnly`,
`tools`, the root conversation's `agent`, and a chord `context` (default
`BACKGROUND_CONTEXT`). `tools(ctx)` is called once per invocation, with its
`ctx`, and its tools are installed in the invocation's registry as one
extension, `withPi.tools`. A tool decided per call can also be installed in
the closure, in its `registry`. The closure gets, fresh for each invocation:

- `registry`: pi's registry, the option's tools in it; install more before the first `ask` or `harness()`.
- `ask(message)`: a turn of the root conversation under the request id; returns the answer's text.
- `messages()`: the root conversation's messages, `[]` before its first turn; resumes nothing.
- `harness()`: pi's Harness, opened for writing; `ask` uses the same one.

Exported types: `PiOptions`, `Pi`, `SqlKvOptions`, `Commits`, `Effects`.

From the first `ask` or `harness()`, pi may run a tool call a crash cut off.
`ask` submits the message under the request id, so a retry waits for the
same run: one `ask` per closure, a second is a `TerminalError`, and so is
a run that does not end `done`. `messages()` reads through a read-only
Harness, which runs nothing, unless this invocation has opened pi for
writing; on a key never written it commits pi's storage migrations. `harness()` keeps model requests and tool calls alive
and stops them on a cancellation (`keptModels`, `keptTools`), sets
`restartLimit: Infinity` unless your `settings` give one (pi parks work after
5 crashes otherwise), and aborts a run another invocation left (`abortLeft`).

Nothing is opened until the closure uses it, and what was opened is closed
when the closure ends. History is read in a handler, not a view: pi-durable's
storage migrates its tables as it opens, and a view's database refuses writes.

The pieces, for a need the factory does not cover: `openSqlKvStorage`,
`SqlKvDatabase`, `keptModels`, `keptTools`, `abortLeft`.

- `openSqlKvStorage(ctx.db)`: pi-durable's storage.
- `keptModels(ctx, models)`: the model registry, each request kept alive.
- `registry: keptTools(ctx, registry)` as the Harness opens: every tool of
  the registry kept alive.
- From pi itself: submit with `requestId: ctx.request.id`; declare tools
  `replay: 'safe'`, so a tool a crash cut off runs again with the same call
  id.
- A tool that awaits its call in `ctx.suspendable` lets the invocation
  suspend on it: the tool's `execute` runs inside its scope, which stops
  counting while the call is pending. When the call answers, the next
  attempt resumes the run and runs the tool again with the same call id, and
  its idempotency key reaches the same invocation; the model is not asked
  again for the reply that called the tool. What the tool did before the
  `ctx.suspendable` is done again.
- A crash in a tool resumes the turn without asking the model again.
- `new SqlKvDatabase(ctx.db, { commits: 'effects' })` batches pi's commits
  between effects; the handler drives it (arm it during the run, start an
  effect around each tool, pass `effects` to `keptModels`, flush at the end).
  `withPi` does not batch: open the Harness with the pieces for that.
- **Stopping a turn:** `keptModels` gives each request the stop signal
  beside pi's own, and `keptTools` gives it to each tool as its chord
  context's `abortSignal`; pi commits an aborted request as the run's
  failure, and the submission ends unanswered, as cancelled.
  `abortLeft(ctx, harness, context)` before the turn: a run another
  invocation left (cancelled while nothing could stop it, crashed as it
  stopped) is aborted, not resumed; this invocation's own is. The history
  holds the cancelled message with no reply.

## LangGraph

Example: [`basic/langgraph.ts`](../examples/basic/langgraph.ts).

`withLangGraph(options)` is configured once, at module scope, and runs each
invocation's closure, in a handler or a view:

```ts
const langgraph = withLangGraph({
  app: (ctx, checkpointer) => graph(ctx).compile({ checkpointer }), // or createReactAgent({ llm, tools, checkpointer })
});

chat: (ctx, message: string) => langgraph(ctx, ({ ask }) => ask(message)),
history: (ctx) => langgraph(ctx, ({ messages }) => messages()), // a view
```

`options` are `app`, which builds the invocation's app with the checkpointer
it is given (LangGraph binds tools as the graph is built, so tools that need
`ctx` are made there; an app compiled without that checkpointer is a
`TerminalError`), and the `thread` (default `'main'`). The closure gets, fresh
for each invocation:

- `ask(message)`: a run of the thread for a message whose id is the request id; returns the answer's text.
- `messages()`: the thread's messages, `[]` for a new thread; runs nothing.
- `app`: the invocation's app, built on first use.
- `config`: the thread, `durability: 'sync'`, `callbacks` and `signal`, for your own `invoke` or `stream`.

Exported types: `LangGraphOptions`, `LangGraph`, `LangGraphView`.

On a retry `ask` finds its message in the thread, and resumes the run from
its last step, or returns its answer if the run finished: one `ask` per
invocation, a second is a `TerminalError`. A new message goes in with an
error answer ahead of it for each tool call a cut-off turn (cancelled, or
never retried) left open, since a model provider rejects a request with an
unanswered call. `config` stores each step before
the next, keeps each model request and each tool alive (`KeepRunAlive` in
its `callbacks`), and stops the run on a cancellation (its `signal`). An
error a retry would meet again ends the invocation (`terminalOf`), and the
scopes are released when the closure ends. In a view the closure gets
`messages()`, `app`, and a `config` with the thread only; `app` is given the
view's context, and only reads. `ask` finds its retry by the message's id
in the thread: a graph that removes the message during the run is asked the
message again on the retry.

The pieces, for a need the factory does not cover: `SqlCheckpointSaver`,
`KeepRunAlive`, `terminalOf`.

- `compile({ checkpointer: new SqlCheckpointSaver(ctx.db) })`, and invoke with
  `durability: 'sync'`.
- `const kept = new KeepRunAlive(ctx)`, `callbacks: [kept]` in the run's
  config, and `kept.releaseAll()` once the run has ended. A tool run by
  `ToolNode`, or invoked from a node of your own, is covered; a tool's
  function called directly, outside LangChain's runnable machinery, is not.
- A tool that awaits its call in `ctx.suspendable` lets the invocation
  suspend on it. The callback opens the tool's scope apart from the tool's
  function, so `KeepRunAlive` tells `ctx.suspendable` the scope by the tool
  run LangChain carries to the function: a tool made with LangChain's `tool`
  is found, and its scope stops counting while the call is pending. When the
  call answers, the next attempt resumes the run from its last step, which
  runs the tool again with the same tool call id, and its idempotency key
  reaches the same invocation. A tool whose function LangChain runs another
  way (a subclass's own `_call`), or a `ctx.suspendable` inside a run the
  tool starts, finds no scope: nothing is stopped, and the tool is kept
  alive for its whole length.
- Give the run's `HumanMessage` the request's id. On a retry, if the thread
  has it, resume with `invoke(null, config)`, or return the last message if
  the run finished.
  Your own `invoke` with a new message after a cut-off turn has to answer
  the tool calls it left open itself (a `ToolMessage` for each, ahead of the
  message).
- `terminalOf(error)`: LangGraph's own errors that a retry meets again (the
  recursion limit, an invalid update) as terminal errors.
- A crash in a tool resumes the run without asking the model again.
- History is read in a view (`getState` over the saver, given the view's
  `ctx.db`), and writes and runs nothing.
- **Stopping a turn:** `signal: kept.signal` in the run's config (a
  callback cannot hand a request or a tool one). It aborts as a scope's stop
  signal does while a request is out or a tool runs, and reaches a tool as
  `config.signal`; LangGraph then stops the run, ends the step as aborted
  and runs no node more. The run fails, which ends the invocation as
  cancelled. The history holds the cancelled message with no reply.

## OpenCode

Example: [`basic/opencode.ts`](../examples/basic/opencode.ts).

`withOpenCode(options)` is configured once, at module scope, and runs each
invocation's closure:

```ts
const opencode = withOpenCode({
  config: { default_agent: 'build' },
  model,
  agent: 'build',
  plugins: (ctx) => [tools(ctx)],
});

chat: (ctx, message: string) => opencode(ctx, ({ ask }) => ask(message)),
history: (ctx) => opencode(ctx, ({ messages }) => messages()),
```

`options` are `openOpenCode`'s options without `restart`, which the factory
picks, and the session's `model`, `agent` and id (`session`, default
`'ses_main'`). A tool reaches OpenCode through a plugin, so `plugins` may be
a function of the invocation's `ctx`, called once per invocation; a plugin
decided per call can also be pushed onto the closure's `plugins`. The host
boots on the key's database `opencode`, beside `ctx.db` (OpenCode boots only
on a database that is empty or its own). The closure gets, fresh for each
invocation:

- `plugins`: the options' plugins, a fresh array; push more before the first `ask` or `host()`.
- `ask(message)`: a turn under a message id of the request id; returns the answer's text.
- `messages()`: the session's messages, `[]` for a key never written; resumes no turn.
- `host()`: OpenCode's host, booted for writing; `ask` uses the same one.

Exported types: `OpenCodeOptions`, `OpenCode`, `OpenCodeMessage`, `OpenOptions`, `Host`, `Restart`, `Fence`.

`ask` waits for the boot's sweep, creates the session if it is missing, and
submits the prompt unless a retry finds it: one `ask` per closure, a
second is a `TerminalError`, and so is a turn that does not succeed. It waits
for the answer in `stoppedBy`. `messages()` boots a host of its own with
`restart: 'none'`, closed before it returns, unless this invocation has
booted one for writing. Nothing is booted until the closure uses it, and
what was booted is closed when the closure ends. History is read in a
handler, not a view: `database()` takes a handler's `ctx.db` only, and the
boot migrates. OpenCode 2.2.7's client types do not reach this package (its
`OpenCode.Interface` resolves to `any`), so `messages()` returns
`OpenCodeMessage`, which names the fields read here. A turn left by an
invocation that was never retried is resumed by the next boot for writing,
not aborted: there is no counterpart of pi's `abortLeft`.

By default nothing of the machine OpenCode runs on reaches the model: no
skill, `AGENTS.md`, `opencode.json` or instruction file of the home, of
OpenCode's config directory or of the working directory, and no environment
block (the working directory's path, the platform). The model is told what the
plugins and `config` say (a config's `instructions` by absolute path or URL),
besides OpenCode's own prompts and today's date. The option `machine: true`
gives OpenCode's own discovery back, for a coding agent in a checked-out
repository: the skills of `~/.claude/skills`, `~/.agents/skills`,
`~/.config/opencode/skills` and of the working directory's `.claude`,
`.agents` and `.opencode`, the `AGENTS.md` files there and the instruction
files an `opencode.json` names go into the system prompt of every model
request (no `CLAUDE.md`), with the environment block. Either way the logins
of an OpenCode command line (`~/.local/share/opencode/auth.json`) are never
read or copied into the key's database; a provider's key comes from the
environment variable the provider names, or the config
([T-38, A-46, A-47](../../docs/semantics.md#what-opencode-takes-from-the-machine)).

The pieces, for a need the factory does not cover: `openOpenCode`,
`database`, `stoppedBy`.

- `openOpenCode(database(ctx.db, name), options)`: the host on a database of
  the key's own. Its `fence` option (`{ closed: false }` by default) fails
  every later statement once you set `closed`; the tests use it.
- Submit the prompt under a message id of the request's own; a retry finds it
  in the session and waits for its turn. The boot resumes a turn a crash
  left (`restart: 'resume'`, the default).
- OpenCode has no hook at a model request's end: `stoppedBy` keeps the whole
  turn alive in a `ctx.stoppable` scope of its own, its tools and their calls
  included.
- `ctx.suspendable` in a tool has no effect: the turn's scope is one it does
  not stop. OpenCode's next boot re-prompts the model, so the result of a
  tool call suspended on would be lost.
- A resumed turn asks the model to continue, and a cut-off tool call comes
  back under a new call id: such a tool needs its own idempotency.
- History is read in a handler (with `restart: 'none'`), not a view.
- **Stopping a turn:** wait for the turn with
  `stoppedBy(ctx, host, sessionID, wait)`, and close the host once the
  handler is done (the factory does). A cancellation
  interrupts the session's turn (`session.interrupt`), which OpenCode stores
  and which stops a response that is streaming; the wait then fails, which
  ends the invocation as cancelled. The history holds the partial reply
  written so far. OpenCode 2.2.7 hands its model request no signal: one that
  has not started streaming is aborted only as the host closes, through the
  `fetch` the entry gives OpenCode (over `openOpenCode`'s `fetch` option). A
  provider configured with a `fetch` of its own bypasses it.

## Tables

The integrations' tables are `restate_pi_*` and `restate_langgraph_*` in
`ctx.db`; OpenCode's are in the key's database `opencode` (`withOpenCode`'s). Give yours, and your databases, other names.

## Tests

`pnpm --filter @restatedev/ai test`: for each framework, on scripted models
(`test/fakes/`), a turn whose attempt dies in a tool call and is finished by
the next attempt, turns stopped during a model request and a tool's call
(`test/stop.test.ts`), a long tool kept alive and stopped
(`test/tools.test.ts`), and a tool awaiting its call in `ctx.suspendable`
(`test/suspendable.test.ts`); pi-durable's and LangGraph's storage suites;
and a check that each entry reaches only its own framework. `test/slow.ts`
(pi) and `test/slow-*.ts` are session objects whose model takes
`SLOW_SECONDS` (default 75) to answer, with a tool whose call takes
`SLOW_TOOL_SECONDS` (in `ctx.suspendable` with `SLOW_TOOL_SUSPENDS=1`) or
that works `SLOW_WORK_SECONDS`, for a real server (give `PORT`;
`NO_KEEPALIVE=1` turns pi's keep-alive off).
