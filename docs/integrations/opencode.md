# OpenCode

This page shows how to run OpenCode (`@opencode/core` 2.4.5) on a session object with `ask` and `messages`: its turns,
each under a request id, its history in a handler, its tools, what OpenCode sees of the machine, and what a crash, a
retry, a suspension and a cancellation do to an OpenCode turn. The code on this page is one file you can run,
[`packages/examples/docs/opencode-teller.ts`](../../packages/examples/docs/opencode-teller.ts); its top comment has the
commands. Once it runs and is registered:

```sh
curl localhost:8080/opencode_teller/alice/chat --json '"Please move 5 from account 1 to account 2"'
curl localhost:8080/opencode_teller/alice/confirm --json '"Please move 3 from account 2 to account 1"'
curl localhost:8080/opencode_teller/alice/chatWithId --json '{"id": "order-7", "message": "Please move 4 from account 1 to account 3"}'
curl localhost:8080/opencode_teller/alice/chatWithId --json '{"id": "order-7", "message": "Please move 4 from account 1 to account 3"}'
curl localhost:8080/opencode_teller/alice/history
curl localhost:8080/books/main/moves    # each transfer, recorded once
```

## Install

In your project, install `@restatedev/agents` with `@restatedev/sessions` and OpenCode's packages, at exactly these
versions:

```sh
npm install @restatedev/agents @restatedev/sessions @opencode/core@2.4.5 @opencode/plugin@2.4.5 @opencode/server@2.4.5 effect@4.1.0 zod
```

`@opencode/sdk`, pi's packages and LangGraph's packages are not needed: each framework is an optional peer of
`@restatedev/agents`.

Restate runs from its image, and the service is registered as in getting started
([run it](../start/first-session.md#run-it)).

## The model's key

OpenCode reads provider credentials from the configuration you pass, resolving `{env:...}` placeholders from the
environment of the process that serves the session object, not from Restate. Set `OPENAI_API_KEY` (or your provider's
variable) where you start the service:

```sh
OPENAI_API_KEY=… node docs/opencode-teller.ts    # from packages/examples
```

A wrong key fails the model request with the provider's refusal (a 401); OpenCode ends the turn as failed and `ask`
rejects with a `TerminalError` (`unanswered: failed`), which Restate does not retry. The provider's error text is on the
model span in Restate's UI ([when things go wrong](#when-things-go-wrong)).

## Configure

Configure `OpenCodeOptions` once at module scope:

<!-- from: packages/examples/docs/opencode-teller.ts#options -->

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
```

OpenCode's state for each key lives in its own SQLite database beside `ctx.db` (`database(ctx.db, 'opencode')`), holding
one OpenCode session (`ses_main`) per key. Your own tables in `ctx.db` stay separate from OpenCode's tables.

This integration composes OpenCode directly through `@opencode/server` (`createEmbeddedRoutes`, `ServerFetch.build`) and
`@opencode/core` (`Session.Service`, `SdkPlugins.Service`, `SessionRestart.Service`, `Bus.Service`) instead of
`@opencode/sdk` or the deprecated `OpenCode.create` override hook. Because those modules are internal to OpenCode, the
peer versions are exact-pinned to `2.4.5` and `effect@4.1.0`.

## A turn

<!-- from: packages/examples/docs/opencode-teller.ts#chat -->

```ts
chat: (ctx, message: string) => ask(ctx, options, message),
```

`ask(ctx, options, message, { requestId? }?)` runs inside one `ctx.stoppable` scope. It boots a fresh OpenCode host over
the key's `opencode` database, sweeps any cut-off turn via OpenCode's `SessionRestart` (with `maxAttempts: Infinity`),
submits the message under `requestId` (default `ctx.request.id`) if the session does not already hold it, waits for the
session to settle via OpenCode's event bus, and tears down the host before returning the answer's text.

In Restate's UI (the invocation's page, Waterfall tab) each step and tool call of a turn is a span of its own:

- **Model step:** `model <provider>/<model id>` (for example `model openai/gpt-6-sol`). OpenCode's `session.step.streamed` event carries no status and fires before
  mid-stream failures, whereas `session.step.ended`, `session.step.failed` and `session.retry.scheduled` fire after the
  step's tool calls finish. Each `model` span therefore closes on the step's terminal event and overlaps its `tool`
  spans.
- **Tool call:** `tool <name>` (for example `tool transfer`), lasting from `execute.before` to `execute.after`.

On a session's first turn, OpenCode also makes one background model request (`SessionTitle.generate`, kind `title`)
alongside the first step to generate a title for `ses_main`. Because `SpanTracker` only records `primary` model steps,
that request has no span in Restate's UI; once the session has a title, later turns do not make it.

Spans observe only and sit side by side: nothing runs inside them, so a tool's `ctx.rpc` calls and OpenCode's database
commits appear beside them. A failed tool or model step ends its span with the error (cut to 1000 characters); a
cancelled turn ends its open spans as `aborted`; a span open when the attempt dies or suspends has no end in that
attempt's record.

### The request id

`ask(ctx, options, message, { requestId })` stores the user message with OpenCode message id `msg_${requestId}`
(default `requestId`: `ctx.request.id`). `ctx.request.id` is the same on every attempt, so a retry finds the message of
the earlier attempt instead of submitting it again.

- **In one attempt**, a second `ask` under an id the session already holds returns that turn's stored answer without
  making a model request. To ask again in one invocation, pass another `requestId`.
- **Across attempts**, the same id is the retry: if the turn already finished, `ask` returns its stored answer without a
  model request; if it was cut off mid-turn, `SessionRestart` resumes it and `ask` waits for the resumed turn to finish.
- **Across invocations**, an id the session holds returns that turn's stored answer, whichever invocation asked it: an
  id of the caller's own (an order number, a client's message id) makes a message idempotent. The answer is read
  positionally from the user message up to the next `user` or `idle` message, keeping any synthetic restart notices
  inside the turn.

A message under an id of the caller's, given with the message:

<!-- from: packages/examples/docs/opencode-teller.ts#request-id -->

```ts
// The caller's own id (an order number): asked again under it, by a retry or by another invocation,
// the message gets the answer of its first run, and makes no second turn.
chatWithId: (ctx, { id, message }: { id: string; message: string }) =>
  ask(ctx, options, message, { requestId: id }),
```

Two turns in one invocation, the second under an id of its own:

<!-- from: packages/examples/docs/opencode-teller.ts#confirm -->

```ts
// Two turns in one invocation: the second `ask` has an id of its own, the same on every attempt.
confirm: async (ctx, message: string) => {
  const answer = await ask(ctx, options, message);
  const check = await ask(ctx, options, 'In one line: which accounts and amounts did you just move?', {
    requestId: `${ctx.request.id}:check`,
  });
  return { answer, check };
},
```

The id must be the same on every attempt: an id made at random in the handler is not found by a retry, so the retry
submits the message a second time. Make `ask` calls on a key one after the other, not concurrently with `Promise.all`:
two concurrent `ask` calls boot two OpenCode hosts against the same database.

## History

<!-- from: packages/examples/docs/opencode-teller.ts#history -->

```ts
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

`messages(ctx, options)` returns the session's stored `OpenCodeMessage[]` (`SessionMessage.Info[]`) in ascending order,
or `[]` on a key that has never chatted. It boots OpenCode without calling `SessionRestart.sweep()`, so reading history
never resumes or modifies a cut-off turn.

`history` is a **handler**, not a view: booting OpenCode runs OpenCode's SQLite migrations on the `opencode` database,
and a view refuses writes.

## Tools

OpenCode tools are registered through plugins (`plugins: (ctx) => [...]`), which receive the attempt's `ctx`:

<!-- from: packages/examples/docs/opencode-teller.ts#tool -->

```ts
const transfer = (ctx: restate.SessionContext): Plugin.Plugin => ({
  id: 'teller.tools',
  async setup(plugin) {
    const reg = await plugin.tool.transform((editor) => {
      // Remove OpenCode's built-in tools; expose only `transfer`.
      for (const { id } of editor.list()) editor.remove(id);
      editor.add({
        name: 'transfer',
        description: 'Move an amount of money from one account to another.',
        input: z.object({ from: z.number(), to: z.number(), amount: z.number().min(1) }),
        options: { codemode: false },
        execute: async (move) => {
          // Key by the invocation, tool name, and explicit effect fields: OpenCode gives a resumed call a new id.
          const idempotencyKey = `${ctx.request.id}:transfer:${move.from}:${move.to}:${move.amount}`;
          const moved = await ctx.rpc(books, 'main', { idempotencyKey }).transfer(move);
          return { content: moved };
        },
      });
    });
    return () => reg.dispose();
  },
});
```

- **Built-in tools.** By default OpenCode registers its built-in coding tools (`bash`, `read`, `edit`, …). Remove them in
  `plugin.tool.transform` when your agent should only call your own tools, and pass `options: { codemode: false }` so
  OpenCode exposes each custom tool directly.
- **Idempotency keys.** Unlike pi and LangGraph, OpenCode does not re-run a cut-off tool call under its original call
  id. After a crash or suspension, `SessionRestart` marks the cut-off call as interrupted, appends a synthetic restart
  notice, and asks the model again (`Tool.durable` and `Tool.idempotent` do not apply to direct calls). Whether the
  model then makes the call again is the model's choice: when it does, it emits a new call id, so an idempotency key
  cannot be built from OpenCode's call id — build it from `ctx.request.id`, the tool name, and the explicit fields that
  identify the effect (here `from`, `to`, `amount`), not `JSON.stringify` of raw model input. When the model does not
  retry (observed with `gpt-6-sol` after both a kill and a suspension), the turn ends with an answer that does not know
  the tool's result, although the callee's effect already happened. Know what that key gives up:
  - two calls of the same tool with the exact same fields in one invocation deduplicate to one effect;
  - if the model retries with different fields, that produces a second effect;
  - an effect that must happen once regardless of what the model sends needs its own idempotency check at the callee.
- **Suspension (`ctx.suspendable`).** `ask` runs the whole turn inside one plain `ctx.stoppable` scope, keeping model
  requests and tools alive. Awaiting `ctx.rpc` directly (as `transfer` above does) keeps the attempt alive and holds the
  process while the callee runs. Awaiting `ctx.rpc` inside `ctx.suspendable` pauses the run's scope so Restate can
  suspend the invocation when nothing else keeps it alive; when the callee answers, Restate starts a new attempt,
  `SessionRestart` marks the cut-off tool call interrupted, adds a synthetic restart notice to history, and makes one
  model request after the resume. That request may be a new tool call (reaching the same callee invocation through the
  key above) or a final answer that does not know the callee's result (observed with `gpt-6-sol`, even though the effect
  landed). Prefer awaiting `ctx.rpc` directly rather than in `ctx.suspendable`, unless an answer that may not know the
  tool's result is acceptable (and while the run's scope is paused, any concurrent sibling tool's own work must be
  wrapped in `ctx.working` to stay alive).
- **Stopping.** OpenCode hands `{ signal }` as the second argument of `execute` ([tools](../agents/tools.md#stopping)). Pass it to
  long work such as `fetch`. A tool that reads `signal` stops at once; a tool that ignores `signal` is left running in
  the process after OpenCode's interrupt grace window (about 5 s), when the turn ends cancelled.

## What OpenCode is shown of the machine

Discovery of machine and project files is unconditionally disabled (there is no option to enable it). OpenCode does not
read `opencode.json`, `AGENTS.md`, `CLAUDE.md`, `SKILL.md`, `auth.json`, `/etc/opencode`, or `~/.claude`, its
`core/environment` system prompt block is omitted so model requests carry no working directory, platform, date, or git
status from the host, and `ses_main` is created with the fixed neutral location `'/'` (never `process.cwd()`) so nothing
of the process's working directory is stored in the `opencode` database.

Observed under `strace` on Linux, OpenCode 2.4.5's runtime still performs these filesystem touches on the host:

- probes AWS and Google Cloud credential paths (`~/.aws/config`, `~/.aws/credentials`,
  `~/.config/gcloud/active_config`, `~/.config/gcloud/configurations`,
  `~/.config/gcloud/application_default_credentials.json`) during provider initialization;
- probes and creates empty XDG and temp directories (`~/.local/share/opencode` including `log` and `repos`,
  `~/.config/opencode`, `~/.local/state/opencode`, `~/.cache/opencode`, `/tmp/opencode`);
- resolves `{env:...}` placeholders in the `config` you pass from process environment variables.

## When things go wrong

- **The attempt dies during a model request or tool call.** Restate retries the invocation. The retry boots OpenCode,
  `SessionRestart` marks the cut-off step or tool call as interrupted, appends a synthetic restart notice, and resumes
  the turn (`maxAttempts: Infinity`). Model replies already stored are kept; cut-off tool calls are not re-invoked with
  their old call id, so OpenCode makes one model request after the resume with the interruption notice. Whether the
  model makes the call again is the model's choice: if it does, a keyed call reaches the same callee invocation; if it
  does not (observed with `gpt-6-sol`), the turn ends with an answer that does not know the tool's result, although the
  effect already happened.
- **A model request fails.** OpenCode handles retries itself (up to 10 retries per step). Once OpenCode ends the turn as
  failed, `ask` rejects with `TerminalError("unanswered: failed")`, which Restate does not retry. The provider's error
  message is not in the `TerminalError`; it is recorded on the step's span in Restate's UI (up to 1000 characters). A
  refused turn's user message stays in `ses_main` unanswered, so sending the same message again shows the model both
  messages (observed with `gpt-6-sol`: the model called `transfer` twice under the same idempotency key — one callee
  effect — and answered as if it had moved the amount twice).
- **A tool throws.** OpenCode catches the error, records it as an error tool result for the model, ends the tool's span
  with the error, and continues the turn. A `TerminalError` thrown out of the session layer itself (such as a bad SQL
  statement) passes through Effect wrappers unchanged (`unwrapTerminal`).
- **The invocation is cancelled.** The `ctx.stoppable` stop signal aborts, interrupting the OpenCode session
  (`Session.interrupt`), which closes any open provider WebSocket (during handshake, send, wait, or streaming, via
  `SessionModelTransport` and `WebSocketTransport`) and aborts any in-flight HTTP request through the abortable `fetch`
  wrapper. Pending `ctx.rpc` calls are cancelled by Restate, and `ask`'s tool guard keeps a tool from starting or
  feeding a cancellation error back to the model while the interrupt lands. The invocation ends with `CancelledError`,
  and open spans end as `aborted`. OpenCode batches streamed text deltas for about 100 ms, so the last moments of
  streamed text can be lost at an interrupt. The next message's first model request holds the cancelled user message
  before the new one.
- **A turn cancelled while suspended or between attempts.** When `ask` is what takes the owed cancellation, it boots
  OpenCode without running `SessionRestart.sweep()`, cancels any undelivered inbox item for its request id, marks any
  claimed turn's running tool parts and incomplete assistant steps failed, publishes OpenCode's `Execution.Interrupted`
  event while releasing the session claim, and rejects with `CancelledError` without asking the model. The next message
  does not resume the cancelled turn.
- **A turn left by a killed invocation (or by a cancellation `ask` did not take).** If an invocation is killed mid-turn in
  Restate and never retried — or if an earlier `ctx.db` or `ctx.rpc` call in the handler took an owed cancellation before
  `ask` ran — the turn remains claimed in the `opencode` database. When the next invocation calls `ask`, OpenCode's
  `SessionRestart.sweep()` resumes that left turn before answering the new message: OpenCode marks any cut-off tool call
  interrupted, appends a synthetic restart notice, and asks the model again; if the model calls the tool again, it runs
  under a new call id inside the **new** invocation. Because `ctx.request.id` is now the new invocation's id, a tool
  keyed with `${ctx.request.id}:...` (as in the examples) builds a different idempotency key and invokes its callee a
  second time. An effect that must run at most once across a killed invocation needs an idempotency key independent of
  `ctx.request.id` (such as a caller-supplied transfer or order id) or an idempotency check of its own at the callee,
  and handlers that must not leave a cancelled turn behind should keep `ask` first.

[Turns](../agents/turns.md) compares these outcomes with pi and LangGraph.

## Exports and options

| Name                                          | What it is                                                                               |
| --------------------------------------------- | ---------------------------------------------------------------------------------------- |
| `ask(ctx, options, message, { requestId? }?)` | One retry-safe OpenCode turn inside `ctx.stoppable`, with spans and restart recovery.    |
| `messages(ctx, options)`                      | The session's stored `OpenCodeMessage[]` in ascending order, `[]` before the first turn. |
| `OpenCodeOptions`                             | Configuration: `config`, `model`, `agent`, `plugins`, `fetch`.                           |
| `AskOptions`                                  | Per-turn options: `requestId` (default `ctx.request.id`).                                |
| `OpenCodeMessage`                             | Alias for OpenCode's `SessionMessage.Info`.                                              |

| Option    | Required | Purpose                                                                                                                                                                                                                                                                                                                  |
| --------- | -------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `config`  | no       | OpenCode configuration object (`provider`, `default_agent`, …), inline.                                                                                                                                                                                                                                                  |
| `model`   | no       | `{ providerID, id }` passed to the session's prompt.                                                                                                                                                                                                                                                                     |
| `agent`   | no       | Agent name passed to the session's prompt.                                                                                                                                                                                                                                                                               |
| `plugins` | no       | `Plugin.Plugin[]` or `(ctx: restate.SessionContext) => Plugin.Plugin[]`.                                                                                                                                                                                                                                                 |
| `fetch`   | no       | Custom `fetch` wrapped with the host's abort signal for HTTP provider requests (default `globalThis.fetch`). OpenCode's OpenAI provider defaults to WebSocket (`transport: 'websocket'`), which connects directly via `ws` and bypasses `fetch` unless OpenCode falls back to HTTP or `transport: 'http'` is configured. |

## Exactly

- [T-2, T-3, T-6 to T-9](../semantics.md#turns): turn and history rules.
- [T-41 to T-48](../semantics.md#opencode): OpenCode turns, restarts, errors, history, spans, and machine isolation.
- [C-6, C-12 to C-14](../semantics.md#4-cancellation-of-a-turn): cancellation.
- [U-9, U-10](../semantics.md#5-suspension-in-a-turn): suspension.
- [A-53 to A-56](../semantics.md#opencode-opencodecore-245-opencodeplugin-245-opencodeserver-245-effect-410):
  OpenCode assumptions.
