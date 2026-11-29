# pi

This page shows how to run a pi-durable agent on a session object with `withPi`: one turn per invocation, its
history, and its tools. It also says what a crash, a retry and a
cancellation do to a pi turn.

## Install

```sh
npm install @restatedev/sessions @restatedev/ai @earendil-works/pi-durable@~1.7.0 @earendil-works/pi-ai@~1.7.0 @earendil-works/chord@~1.7.0
```

The tool below builds its parameters with `@earendil-works/pi-schema`;
install it too if you import it.

## Configure once

`withPi(options)` runs once, at module scope. It returns `pi(ctx, closure)`,
which you call in a handler.

<!-- from: packages/examples/docs/pi-teller.ts#factory -->

```ts
const models = createModels();
models.setProvider(openaiProvider());

const pi = withPi({
  models,
  agent: { model: { provider: 'openai', modelId: 'gpt-6-sol' } },
  tools: (ctx) => [transfer(ctx)],
});
```

## A turn

<!-- from: packages/examples/docs/pi-teller.ts#chat -->

```ts
chat: (ctx, message: string) => pi(ctx, ({ ask }) => ask(message)),
```

`ask(message)` submits the message to pi's root conversation under
`ctx.request.id` and returns the answer's text. A retried attempt finds the
submission by that id and waits for the same run; it does not submit the
message again. One `ask` per closure: a second rejects with a
`TerminalError`. A run that does not end `done` rejects `ask` with
`TerminalError('unanswered: <reason>')`.

## History

<!-- from: packages/examples/docs/pi-teller.ts#history -->

```ts
history: (ctx) =>
  pi(ctx, async ({ messages }) =>
    (await messages()).map((m) => ({ role: m.role, text: contentText(m.content, '') })),
  ),
```

`messages()` returns the root conversation's messages, `[]` before its first
turn. It runs no model request and resumes no run. It is read in a handler,
not a view: pi's storage creates its tables as it opens, so on a key never
written `messages()` writes them, and a view's database refuses writes.

## Tools

<!-- from: packages/examples/docs/pi-teller.ts#tool -->

```ts
const transfer = (ctx: restate.SessionContext) =>
  defineTool({
    name: 'transfer',
    description: 'Move an amount of money from one account to another.',
    parameters: obj({ from: int(), to: int(), amount: int({ minimum: 1 }) }),
    // A call a crash cut off runs again under the same call id.
    replay: 'safe',
    execute: async (move, { callId }) => {
      const idempotencyKey = `${ctx.request.id}:${callId}`;
      const moved = await ctx.suspendable(() => ctx.rpc(books, 'main', { idempotencyKey }).transfer(move));
      return { output: [{ type: 'text', text: moved }] };
    },
  });
```

- `tools(ctx)` is called once per invocation, before the closure runs, also
  when the closure only reads. Its tools are installed as one pi extension
  named `withPi.tools`. An agent that selects extensions by name must name
  `withPi.tools`, or these tools are left out.
- A tool decided per call goes into the closure's `registry`, before the
  first `ask` or `harness()`.
- Each tool call runs in `ctx.stoppable`: the attempt is kept alive while it
  runs, and the stop signal reaches the tool as its context's `abortSignal`
  (the third argument of `execute`).
- `ctx.suspendable` around a wait on another service lets the invocation
  suspend on it. [Tools](tools.md) has the details.

## When things go wrong

- **The attempt dies during a model request.** pi counts the cut-off request
  as a failure under its retry policy (`settings.retry`: 3 retries from
  a 2 s base delay by default), waits, and requests again. Cut-offs and model
  errors share that one count: the fourth failure of either kind ends the
  run unanswered, and `ask` rejects with a `TerminalError`
  (`unanswered: interrupted` after four cut-offs), which Restate does not
  retry. That turn is never answered. A model reply pi stored is not
  requested again.
- **The attempt dies during a tool call.** A tool declared `replay: 'safe'`
  runs again under the same call id, so its idempotency key reaches the same
  callee invocation. Any other tool's call is answered with an error result
  ("interrupted and may have partially run"), and the run goes on with it.
- **A model request fails.** pi retries it inside the attempt if pi deems the
  error retryable, under the same retry policy. When the policy gives up, or
  the error is not retryable, `ask` rejects with a `TerminalError`, which
  Restate does not retry.
- **The invocation is cancelled.** A model request in flight is aborted at
  once, and the history holds the message with no reply. A tool gets the
  aborted signal; pi waits for its `execute` to settle, then ends the turn.
  A tool that ignores the signal runs to its end first. The invocation ends
  with `CancelledError`. The next message's first model request holds the
  cancelled message before the new one.
- **A run left by another invocation** (cancelled while suspended, or never
  retried) is aborted at the next writing open, not resumed; its message
  stays in the history with no reply.

[Turns](turns.md) compares these outcomes with LangGraph and OpenCode.

## Options

| Option                            | What it is                                                                                                                 |
| --------------------------------- | -------------------------------------------------------------------------------------------------------------------------- |
| `models`, `settings` and the rest | pi's `Harness.open` options, without `registry` and `readOnly`. `settings.restartLimit` is `Infinity` unless you give one. |
| `tools`                           | `(ctx) => tools`, called once per invocation and installed as the extension `withPi.tools`.                                |
| `agent`                           | The root conversation's agent, as `ask` opens it.                                                                          |
| `context`                         | The chord context of pi's calls. Default `BACKGROUND_CONTEXT`.                                                             |

`settings.retry` goes to pi unchanged: a higher `maxRetries` lets a turn
survive more cut-offs, and retries model errors more often too.

## What the closure gets

Fresh for each invocation, and ended with the closure:

| Name         | What it is                                                                                 |
| ------------ | ------------------------------------------------------------------------------------------ |
| `registry`   | pi's registry, with the `tools` option's tools in it. Install more before the first `ask`. |
| `ask`        | One turn of the root conversation, under the request id. Returns the answer's text.        |
| `messages()` | The root conversation's messages.                                                          |
| `harness()`  | pi's own Harness, opened for writing. `ask` uses the same one.                             |

Nothing is opened until the closure uses it, and what it opened is closed
when the closure ends. A call after that rejects with a plain `Error`.

## pi's own Harness

`harness()` is for what pi offers beyond one turn of the root conversation.
It is opened on `ctx.db` with every model request and every tool call kept
alive and stopped by a cancellation, `restartLimit: Infinity` unless your
`settings` give one, and any run another invocation left aborted. For a
Harness you open yourself, for example to batch pi's commits, the package
exports the pieces (`openSqlKvStorage`, `SqlKvDatabase`, `keptModels`,
`keptTools`, `abortLeft`); the
[package README](../../packages/ai/README.md#pi) lists them.

## Exactly

- [T-1 to T-9](../semantics.md#common-to-the-three-integrations): the
  factory, a turn, `messages()`.
- [T-10 to T-18](../semantics.md#pi): pi's turn, retries, tools, `abortLeft`.
- [C-1, C-4, C-9, C-10](../semantics.md#4-cancellation-of-a-turn): pi
  cancelled.
- [U-1, U-3, U-8](../semantics.md#5-suspension-in-a-turn): suspension in a pi
  tool.
- [T-13 and the others](../semantics.md#7-known-limits-and-open-decisions):
  known limits.
