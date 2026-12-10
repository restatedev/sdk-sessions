# pi

This page shows how to run a pi-durable agent on a session object with
`openStorage`, `ask`, `messages` and `spans`: its turns, each under a request
id, its history, its tools, and opening pi's Harness directly. It also says what
a crash, a retry and a cancellation do to a pi turn. The code on this page is
one file you can run,
[`packages/examples/docs/pi-teller.ts`](../../packages/examples/docs/pi-teller.ts);
its top comment has the commands. Once it runs and is registered:

```sh
curl localhost:8080/pi_teller/alice/chat --json '"Please move 5 from account 1 to account 2"'
curl localhost:8080/pi_teller/alice/confirm --json '"Please move 3 from account 2 to account 1"'
curl localhost:8080/pi_teller/alice/chatWithId --json '{"id": "order-7", "message": "Please move 4 from account 1 to account 3"}'
curl localhost:8080/pi_teller/alice/history
curl localhost:8080/books/main/moves    # each transfer, recorded once
```

## Install

In your project, install `@restatedev/agents` with `@restatedev/sessions` and
pi's packages:

```sh
npm install @restatedev/agents @restatedev/sessions @earendil-works/pi-durable@~1.8.0 @earendil-works/pi-ai@~1.8.0 @earendil-works/chord@~1.8.0
```

The tool below builds its parameters with `@earendil-works/pi-schema`;
install it too if you import it, at the same version:
`npm install @earendil-works/pi-schema@~1.8.0`.

Restate runs from its image, and the service is registered as in getting started
([run it](../start/first-session.md#run-it)).

## The model's key

pi's providers read their key from the environment of the process that
serves the session object, not from Restate: `openaiProvider()` reads
`OPENAI_API_KEY`, and each other provider of `@earendil-works/pi-ai` its own
variable (`ANTHROPIC_API_KEY`, `GEMINI_API_KEY`, …). Set it where you start the
service:

```sh
OPENAI_API_KEY=… node docs/pi-teller.ts    # from packages/examples
```

A wrong key fails the turn: the caller gets a `TerminalError` whose message
is pi's reason (`unanswered: model_error`); the provider's error is on the
model request's span in Restate's UI
([when things go wrong](#when-things-go-wrong)).

## Configure options

Pass pi's `Harness.open` options (`models`, `settings`, …) together with the
root conversation's `agent` and the invocation's `tools`. Tools that need `ctx`
are built per invocation:

<!-- from: packages/examples/docs/pi-teller.ts#options -->

```ts
const models = createModels();
models.setProvider(openaiProvider());

const agent = { model: { provider: 'openai', modelId: 'gpt-6-sol' } };
const pi = (ctx: restate.SessionContext) => ({ models, agent, tools: [transfer(ctx)] });
```

pi stores its tables in `ctx.db` under the prefix `restate_pi_`.

## A turn

<!-- from: packages/examples/docs/pi-teller.ts#chat -->

```ts
chat: (ctx, message: string) => ask(ctx, pi(ctx), message),
```

`ask(ctx, options, message, askOptions?)` runs inside one `ctx.stoppable` scope,
opens pi's Harness over `openStorage(ctx.db)` with `restartLimit: Infinity`
(unless `settings` give one) and `spans(ctx, signal)`, installs `tools` as the
extension `tools`, submits `message` to the root conversation under the request
id, waits for it, reads the answer's text, and closes the Harness.

Every attempt Restate ends, every killed process and every suspension looks to
pi like a restart of a running task; pi's default `restartLimit` of 5 would stop
resuming work after five such openings, so `ask` passes `restartLimit: Infinity`
unless your `settings` give a limit.

A turn that does not end `done` rejects `ask` with a `TerminalError` whose
message is `unanswered: <pi's reason>` (`unanswered: model_error`, say). pi's
detail (the provider's message, which can echo what the request carried) stays
out of the error: it is on the model request's span in Restate's UI.

In Restate's UI (the invocation's page, Waterfall tab) each step of a turn is
a span of its own: each model request is `model <provider>/<model id>`
(`model openai/gpt-6-sol`), and each tool call is `tool <name>`
(`tool transfer`). A failed model request ends its span with the provider's
error; a throwing tool ends its span with pi's failure message; a cancelled
model request or tool ends its span as `aborted`. The spans are opened through
pi's telemetry and nothing runs inside one, so spans are side by side, and what
a tool does (calls, commits) and pi's commits appear beside them. A span left
open when the attempt ends (a tool that suspends, a crash) has no end in that
attempt; the next attempt opens a new one when it runs the step again. The
spans only show the turn: pi makes the same requests and commits with them.

### The request id

pi names each submission with a request id, and returns the submission it
already holds under an id instead of making a new one. That is what a retry
needs: a handler runs again from its first line after a crash, and its `ask`
finds the submission of the attempt before by its id, instead of asking the
model again. `ask(ctx, options, message, { requestId })` submits under
`requestId`, given to pi as it is; without it, under the invocation id
(`ctx.request.id`), which is the same on every attempt. pi refuses an id that
is empty or holds a lone surrogate or NUL with its `StorageRequestError`.

- **In one attempt**, one id is one submission. A second `ask` under the same
  id, the default included, gets the first's answer (or the first's error), and
  its message is not stored. To ask again in one invocation, pass another
  `requestId`.
- **Across attempts**, the same id is the retry: a submission already answered
  returns its answer without a model request, one in flight continues, and one
  not yet made is made.
- **Across invocations**, an id the conversation holds returns that
  submission's answer, whichever invocation made it: an id of your own (an
  order number, a client's message id) makes a message idempotent.

A message under an id of the caller's, given with the message:

<!-- from: packages/examples/docs/pi-teller.ts#request-id -->

```ts
// The caller's own id (an order number): asked again under it, by a retry or by another invocation, the message
// gets the answer of its first submission, once that was answered, and makes no second turn.
chatWithId: (ctx, { id, message }: { id: string; message: string }) =>
  ask(ctx, pi(ctx), message, { requestId: id }),
```

Sent twice, it is answered twice with the same text, and the second
invocation makes no model request and no transfer:

```sh
curl localhost:8080/pi_teller/alice/chatWithId --json '{"id": "order-7", "message": "Please move 4 from account 1 to account 3"}'
curl localhost:8080/pi_teller/alice/chatWithId --json '{"id": "order-7", "message": "Please move 4 from account 1 to account 3"}'
curl localhost:8080/books/main/moves    # one move of 4
```

Two turns in one invocation, the second under an id of its own:

<!-- from: packages/examples/docs/pi-teller.ts#confirm -->

```ts
// Two turns in one invocation: the second `ask` has an id of its own, the same on every attempt.
confirm: async (ctx, message: string) => {
  const options = pi(ctx);
  const answer = await ask(ctx, options, message);
  const check = await ask(ctx, options, 'In one line: which accounts and amounts did you just move?', {
    requestId: `${ctx.request.id}:check`,
  });
  return { answer, check };
},
```

A crash in the second turn retries the invocation: the first `ask` returns
its stored answer, and the second continues its run. The id must be the same
on every attempt, as these are: an id made at random in the handler is not
found by the retry, which then keeps the earlier run and submits the message
again, so one message makes two turns, and a tool the model calls runs in
each.

Make the asks of a key one after the other (`await` each `ask` before the
next): each `ask` opens its own Harness over the key's database, and pi does
not support two writing Harnesses open on the same storage at once.

## History

<!-- from: packages/examples/docs/pi-teller.ts#history -->

```ts
history: async (ctx) =>
  (await messages(ctx, pi(ctx))).flatMap((m) => {
    if (m.role === 'user') return [{ role: 'user', text: contentText(m.content, '') }];
    // pi's system prompt and the tools' results are left out.
    if (m.role !== 'assistant') return [];
    return m.content.flatMap((c) => {
      if (c.type === 'text' && c.text !== '') return [{ role: 'assistant', text: c.text }];
      return c.type === 'toolCall' ? [{ role: 'tool call', text: c.name }] : [];
    });
  }),
```

`messages(ctx, options)` opens a read-only Harness (`readOnly: true`), returns
the root conversation's messages as pi keeps them (`[]` before its first turn),
and closes the Harness. It runs no model request and resumes no run.

It is read in a handler, not a view: pi's `SqliteStorage.open` runs its
migrations transaction as it opens, so on a key never written `messages` writes
pi's tables, and a view's read-only database refuses writes. A handler runs
after the key's turn that runs or is suspended, so `history` waits until that
turn has ended. To show a turn while it runs, record what you need in a table
of your own from the handler and read it in a view, as the Stop example of
[turns](../agents/turns.md#what-a-turn-is) does.

## The agent of a conversation

The `agent` option (the model, the instructions, …) is what a key's
conversation is created with, by its first `ask`. pi keeps a conversation's
agent: deploying with another model or other instructions changes nothing for
keys that have chatted. To change the agent of a conversation that exists, open
pi's Harness directly on `openStorage(ctx.db)` and call `configure` on the
root:

<!-- from: packages/examples/docs/pi-teller.ts#reconfigure -->

```ts
// The `agent` option is what a key's conversation is created with; pi's `configure` changes one that exists.
reconfigure: async (ctx, modelId: string) => {
  const harness = await Harness.open(
    await openStorage(ctx.db),
    { models, registry: createRegistry() },
    BACKGROUND_CONTEXT,
  );
  try {
    // On a key that has not chatted, this creates the conversation with the default agent first.
    const root = await harness.root(BACKGROUND_CONTEXT, { agent });
    await root.configure({ model: { provider: 'openai', modelId } }, BACKGROUND_CONTEXT);
  } finally {
    await harness.close(BACKGROUND_CONTEXT);
  }
},
```

`configure` replaces the fields it is given and leaves the others; `null`
clears one. The next turn uses the new agent.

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
      // The session's key and the call id: the same in every invocation that runs or resumes this call.
      const idempotencyKey = `${ctx.key}:${callId}`;
      const moved = await ctx.suspendable(() => ctx.rpc(books, 'main', { idempotencyKey }).transfer(move));
      return { output: [{ type: 'text', text: moved }] };
    },
  });
```

- `tools` are installed as one pi extension named `tools`. An agent that
  selects extensions by name must include `tools`, or these tools are left out.
- `ask` runs the whole turn inside one `ctx.stoppable` scope, keeping the
  attempt alive through model requests and tools.
- The tool's idempotency key is the session's key and the tool call's id
  (`${ctx.key}:${callId}`), never the invocation id: if an invocation is killed
  mid-turn and never retried, pi finishes that run on the next message, running
  its `replay: 'safe'` tool call again under the same `callId` in the next
  invocation. That assumes the model provider does not reuse a `callId` on the
  same key within Restate's idempotency retention (pi passes the provider's id
  through, and an OpenAI-compatible server may emit an empty id or `call_0` per
  response, which would return an earlier call's result). With a provider whose
  call ids are not unique, include what makes the call unique in the key, such
  as the turn's request id and the fields of the effect.
- A tool receives pi's own abort signal as `context.abortSignal` (the third
  argument of `execute`), which pi aborts when the conversation is aborted.
- `ctx.suspendable` pauses the turn's `ctx.stoppable` scope so the invocation
  can suspend on a wait. While one tool waits in `ctx.suspendable`, another
  tool running at the same time is not kept alive by the turn's scope: wrap a
  tool's own long work in `ctx.working` if it may run beside a suspending tool.
  [Tools](../agents/tools.md) has the details.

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
  Restate does not retry. Its message is pi's reason
  (`unanswered: model_error`): the caller gets it, and Restate shows it as
  the invocation's failure. The provider's error is on the model request's
  span.
- **The invocation is cancelled.** When `ask` takes the cancellation (in
  flight, or as the first stoppable call of an attempt that starts cancelled),
  it calls pi's `Conversation.abort()`, which stops a model request or tool in
  flight at once and stores pi's abort marks so the turn is not resumed later.
  If an earlier `ctx.db` or `ctx.rpc` call in the handler takes an owed
  cancellation (while suspended or between attempts), `ask` does not run, pi
  stores no abort, and the next message finishes the run first
  ([known limits](../agents/limits.md#pi)). A tool that ignores `context.abortSignal`
  runs to its end first. The invocation ends with `CancelledError`. When pi
  stored the abort, the history holds the message with no reply, and the next
  message's first model request holds the cancelled message before the new one.
- **A run left by a killed invocation** (killed and never retried): pi finishes
  that run when the next message is submitted, running any `replay: 'safe'`
  tool call under the same call id, and then answers the next message. Because
  the tool's idempotency key is `${ctx.key}:${callId}`, the callee still runs
  once.

[Turns](../agents/turns.md) compares these outcomes with LangGraph.

## Exports

| Name                                          | What it is                                                                                       |
| --------------------------------------------- | ------------------------------------------------------------------------------------------------ |
| `SqlDatabase(db)`                             | pi-durable's `SqliteDatabase` facade over `ctx.db`.                                              |
| `openStorage(db, prefix?)`                    | Opens pi-durable's `SqliteStorage` on `ctx.db` (default prefix `restate_pi_`).                   |
| `ask(ctx, options, message, { requestId? }?)` | One retry-safe turn on pi's root conversation, inside `ctx.stoppable`, with spans.               |
| `messages(ctx, options)`                      | The root conversation's messages (`[]` before its first turn), read through a read-only Harness. |
| `spans(ctx, signal?)`                         | `TelemetryContext` adapter that records each model request and tool call as a `ctx.span`.        |

Types: `PiOptions`, `AskOptions`. `PiOptions` are pi's `Harness.open` options
without `registry` and `readOnly`, plus `tools`, `agent`, and `context`
(default `BACKGROUND_CONTEXT`). `settings.retry` goes to pi unchanged.

## Exactly

- [T-2, T-3, T-6 to T-9](../semantics.md#turns): a turn, `messages`.
- [T-11 to T-15](../semantics.md#pi): pi's turn, retries, tools, errors.
- [T-39](../semantics.md#pi): the spans of a turn.
- [C-1, C-4, C-7 to C-10](../semantics.md#4-cancellation-of-a-turn): pi
  cancelled.
- [U-1 to U-3, U-7](../semantics.md#5-suspension-in-a-turn): suspension in a pi
  tool.
- [Known limits](../semantics.md#7-known-limits-and-open-decisions).
