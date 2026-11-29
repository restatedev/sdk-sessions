# Long work

Restate shuts down an attempt it has heard nothing from for its inactivity timeout, a minute by default. This page shows
how to keep an attempt alive through work of your own that takes longer (`ctx.working`, `ctx.stoppable`), and how to let
it suspend on a wait for Restate inside that work (`ctx.suspendable`).

## Example

Work that takes no signal runs in `ctx.working`:

<!-- from: packages/examples/docs/long-work.ts#working -->

```ts
async function summarize(ctx: restate.SessionContext, text: string) {
  // Kept alive while it runs. It gets no signal, and runs to its end.
  const summary = await ctx.working(() => slowSummary(text));
  await ctx.db.execute('INSERT OR IGNORE INTO summaries (id, text) VALUES (?, ?)', [ctx.request.id, summary]);
  return summary;
}
```

Work that takes a signal, such as a model's request, runs in `ctx.stoppable`, which hands it the stop signal:

<!-- from: packages/examples/docs/long-work.ts#stoppable -->

```ts
async function ask(ctx: restate.SessionContext, prompt: string) {
  // Kept alive, and aborted at a cancellation or when the attempt ends.
  return ctx.stoppable(async (signal) => {
    const response = await fetch('https://model.example/v1/answer', { method: 'POST', body: prompt, signal });
    return response.text();
  });
}
```

A wait on Restate inside such work goes in `ctx.suspendable`:

<!-- from: packages/examples/docs/long-work.ts#suspendable -->

```ts
async function order(ctx: restate.SessionContext, prompt: string) {
  return ctx.stoppable(async (signal) => {
    // Work of its own: kept alive, and stopped by the signal.
    const draft = await slowSummary(prompt, signal);
    // Only a wait on Restate: the invocation may suspend on it.
    const options = { idempotencyKey: `${ctx.request.id}:place` };
    return ctx.suspendable(() => ctx.rpc(shop, options).place(draft));
  });
}
```

## What keeps an attempt alive

- The attempt counts its open scopes (`ctx.working`, `ctx.stoppable`) that no `ctx.suspendable` pauses, and the
  database calls that wait for Restate.
- While the count is above zero, the attempt sends Restate a heartbeat whenever it has written nothing for a whole
  interval: 20 seconds, or `RESTATE_SESSIONS_HEARTBEAT` in milliseconds. It is never silent for twice the interval.
- While the count is zero, nothing keeps the attempt alive: not a pending `ctx.rpc`, a timer, a promise or JavaScript
  work.
- A `ctx.rpc` awaited inside a scope that counts holds the process for as long as the call takes. Wrap it in
  `ctx.suspendable` to let the invocation suspend instead.

## What suspends

```mermaid
sequenceDiagram
    participant R as Restate
    participant A1 as attempt 1
    participant A2 as attempt 2
    A1->>R: heartbeats while slowSummary runs in ctx.stoppable
    A1->>R: call shop.place, in ctx.suspendable: no scope counts
    Note over A1,R: nothing written for the inactivity timeout
    R--xA1: shut down: the invocation suspends on the call
    Note over R: no process is held
    R->>A2: the call answered: attempt 2 runs order() from its first line
    Note over A2: slowSummary runs again
    A2->>R: call shop.place, same idempotency key
    R-->>A2: the first call's result
```

- When Restate shuts an attempt down, the invocation suspends if the attempt waits for something (a call's result,
  awaited or not). The next attempt starts when that arrives, or when the invocation is
  cancelled ([cancellation](cancellation.md#a-cancellation-of-a-suspended-invocation)).
- With nothing to wait for, the next attempt starts at once.
- The attempt that resumes runs from the first line. What ran before the `ctx.suspendable` runs again, and the call
  inside it needs an idempotency key to reach the same invocation.
- After its attempt ended, the function runs on until it settles, and nothing it does reaches Restate: `ctx.rpc`
  rejects, `ctx.send` and `ctx.cancel` are dropped, its result is ignored. The stop signal aborts with the end's error,
  and so does `ctx.request.attemptCompletedSignal`.
- Known limit: after a handler's result is written, both signals abort with `AttemptShutDown`, an error that names a
  shutdown.

## Options

| Call                  | Keeps the attempt alive                            | Stops the work                                     |
| --------------------- | -------------------------------------------------- | -------------------------------------------------- |
| `ctx.working(fn)`     | while `fn` runs                                    | no: `fn` runs to its end                           |
| `ctx.stoppable(fn)`   | while `fn` runs                                    | `fn(signal)`: aborted at a cancellation or the end |
| `ctx.suspendable(fn)` | no: pauses the scopes around it until `fn` settles | no                                                 |

- `ctx.suspendable` pauses the scopes that enclose the call, at any depth. A scope opened inside `fn` (a
  `ctx.working`, a database call) still counts. Outside any scope, `fn` just runs.
- Other work running in a paused scope meanwhile is not kept alive either: the scope stops counting, not the work.
- A paused `ctx.stoppable` still gets the signal at a cancellation.
- Keep twice the heartbeat interval below Restate's inactivity timeout. A deployment that shortens the timeout
  (`RESTATE_WORKER__INVOKER__INACTIVITY_TIMEOUT`) must shorten `RESTATE_SESSIONS_HEARTBEAT` too.
- The integrations of `@restatedev/ai` open their own scopes for model requests and tools. OpenCode's scope is pinned:
  `ctx.suspendable` has no effect in an OpenCode tool ([OpenCode](../ai/opencode.md#tools)).

## Exactly

- [S-8](../semantics.md#keep-alive), [S-9](../semantics.md#keep-alive), [S-10](../semantics.md#keep-alive): the count,
  the heartbeat, and what does not keep an attempt alive.
- [S-11](../semantics.md#keep-alive), [S-12](../semantics.md#keep-alive), [S-13](../semantics.md#keep-alive): a
  shutdown, the end of an attempt, and the function after it.
- [S-15](../semantics.md#the-stop-signal): the stop signal aborts once.
- [S-25](../semantics.md#suspension), [S-26](../semantics.md#suspension), [S-27](../semantics.md#suspension),
  [S-28](../semantics.md#suspension): when an invocation suspends, what `ctx.suspendable` pauses, and the attempt that
  resumes.
- [A-4](../semantics.md#restate), [A-6](../semantics.md#restate): Restate's inactivity timeout, and resumption.
- [Known limits](../semantics.md#7-known-limits-and-open-decisions): the S-12 row, and U-6 for OpenCode.
