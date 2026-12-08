# Long work and suspension

An invocation can outlive a Node process or wait a long time for another Restate service. Choose which work needs a live attempt and which work can let the invocation suspend.

| API                   | Use                                                                       |
| --------------------- | ------------------------------------------------------------------------- |
| `ctx.working(fn)`     | Keep the attempt alive through slow external work such as file processing |
| `ctx.stoppable(fn)`   | Keep it alive and give the work an `AbortSignal` to honor                 |
| `ctx.suspendable(fn)` | Pause the surrounding keep-alive scopes while awaiting a Restate result   |

For an external request that can honor cancellation, pass the signal down to the actual I/O:

```ts
const result = await ctx.stoppable((signal) => fetch(reportUrl, { signal }).then((response) => response.text()));
```

These scopes control attempt lifetime. The work runs again if a later attempt reaches it. Consider caching its result or using an idempotency key at the external service when it has an effect.

## An attempt can end while the invocation waits

A pending RPC or signal read can give Restate an outstanding result to wait for. Without other keep-alive work, Restate can close the attempt after its inactivity timeout and park the invocation. Once the result arrives, it starts a fresh attempt. An idle JavaScript timer or promise alone supplies no durable result to park on.

```mermaid
sequenceDiagram
    participant A as First attempt
    participant R as Restate
    participant S as Callee
    participant B as Next attempt
    A->>R: Issue RPC with stable key
    R->>S: Start callee
    Note over A,R: The call waits without keep-alive
    R--xA: End attempt after inactivity
    Note over R: Invocation suspended and still owns the key
    S-->>R: Callee result arrives
    R->>B: Run handler from the first line
    B->>R: Issue RPC with the same key
    R-->>B: Return existing callee result
```

A waiting turn inside the agent's `ctx.stoppable` scope normally keeps its process. Use `ctx.suspendable` around a durable wait when the adapter can recover at that boundary. In pi and LangGraph the stored tool call can be rerun under its existing ID. OpenCode can ask the model again and depends on whether it elects to repeat the call. [Tools and side effects](../agents/tools.md) compares these choices.

## A shared turn scope can cover parallel tools

Pausing a scope for one tool also pauses that scope's heartbeat for a sibling. If the sibling is doing slow local work that must continue, give it its own `ctx.working` scope. A database action waiting on Restate also keeps the attempt alive while the action is pending.

The default heartbeat interval is 20 seconds when no nearer inactivity setting is used. It is normally a third of the inactivity timeout resolved from handler, service, or endpoint options. A timeout set only on the server is invisible to the SDK, so set `RESTATE_SESSIONS_HEARTBEAT` accordingly if you shorten it.

When an attempt ends the SDK fences its database and RPC work. JavaScript that ignores its abort signal can continue locally and still affect an external system. Pass through signals and make external writes retry-safe.

[Long work guide](https://github.com/restatedev/sdk-sessions/blob/23ec4485b90f8100ee09d723e0f45176f0aa50bc/docs/sessions/long-work.md) · [Keep-alive and suspension specification](https://github.com/restatedev/sdk-sessions/blob/23ec4485b90f8100ee09d723e0f45176f0aa50bc/docs/semantics.md#keep-alive) · [Attempt driver](https://github.com/restatedev/sdk-sessions/blob/23ec4485b90f8100ee09d723e0f45176f0aa50bc/packages/sessions/src/driver.ts).
