# Stopping a turn

A running invocation can be cancelled by its Restate invocation ID. A follow-up sent to `chat` queues as another turn, and the current adapters have no API to steer a correction into an active turn.

## Target the invocation you intend to stop

Submit `chat/send` if you want the invocation ID before it completes. A Stop view runs alongside that invocation. Have it verify the invocation belongs to the authorized conversation before calling `ctx.cancel(id)`. For example, it can read a turn record your application exposes. Another option is a trusted application backend that keeps the ID from submission and issues the cancellation.

```mermaid
sequenceDiagram
    participant U as Client
    participant R as Restate
    participant V as Stop view
    participant A as Chat attempt
    U->>R: Send chat
    R-->>U: Invocation ID
    R->>A: Run turn
    U->>V: Stop this invocation
    V->>V: Verify access and target
    V->>R: Request cancellation by ID
    R->>A: Deliver cancellation
    A->>A: Adapter stops its framework when reached
    A-->>R: Cancelled or already completed
```

A cancellation request and the invocation's final outcome are separate events. The work may already have returned an answer or committed an effect. Observe the actual invocation outcome before marking it cancelled.

## Where cancellation goes

With default cancellation behavior, pending RPC results and signal reads can reject with `CancelledError`. The runtime also aborts the stoppable scope's signal when present. Without a pending wait or active stoppable scope, the cancellation is owed to the next eligible SQL operation, RPC, or stoppable scope entry. Work can then do cleanup in the current attempt, subject to that attempt remaining alive. The handler's `explicitCancellation: true` option changes this to a signal-only policy and leaves the outcome to the handler.

For a suspended invocation, the next attempt starts with cancellation owed. The callee that the invocation suspended on can continue. For an invocation in retry backoff, cancellation can wait until the retry is due.

## Let the adapter receive the stop

A progress table can make a Stop view possible, but a write **before** `ask` can receive an owed cancellation on resume, before the adapter starts. In pi and OpenCode, the framework can then retain an unfinished run and pick it up on a later message. If stopping must reach the adapter, keep `ask` first and record submission identity outside that path or in the caller's application state. An existing progress row with no answer proves only that no answer was recorded there.

An administrative kill can end the invocation before framework cleanup runs. The [turn recovery matrix](turns.md#the-next-invocation-encounters-older-unfinished-work) shows what the next prompt can do with the remaining history.

[Cancellation semantics](https://github.com/restatedev/sdk-sessions/blob/23ec4485b90f8100ee09d723e0f45176f0aa50bc/docs/sessions/cancellation.md) · [Turn stop sequence and example](https://github.com/restatedev/sdk-sessions/blob/23ec4485b90f8100ee09d723e0f45176f0aa50bc/docs/agents/turns.md#how-a-turn-ends) · [Adapter stop tests](https://github.com/restatedev/sdk-sessions/blob/23ec4485b90f8100ee09d723e0f45176f0aa50bc/packages/agents/test/stop.test.ts).
