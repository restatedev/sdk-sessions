# Invocation storage and signals

Use the **key database** for data later chat requests need. Use `ctx.invocation.storage` for small JSON values that later attempts of this invocation need. It has `get`, `set`, `clear`, and `keys`. Another invocation on the same key gets its own storage.

An invocation can receive named signals. `ctx.invocation.signal(name).readAt(index)` reads a signal by zero-based position within its name. Repeating the read returns the same item. Reading doesn't consume it.

```ts
const approval = ctx.invocation.signal<{ approved: boolean }>('approval');
const decision = await ctx.suspendable(() => approval.readAt(0));
```

A different session handler can send with `ctx.invocation(invocationId).signal(name).resolve(payload)` or `.reject(reason)`. Its promise acknowledges application of the send. The recipient may already have ended. These APIs belong to a handler context, so a view needs another handler to send a signal on its behalf.

```mermaid
sequenceDiagram
    participant A as Receiving invocation
    participant R as Restate
    participant S as Sender
    A->>R: Read approval at index 0
    Note over A,R: May suspend while waiting
    S->>R: Resolve named signal for this invocation
    R-->>S: Applied
    R->>A: Start a new attempt if parked
    A->>R: Read approval at index 0 again
    R-->>A: Existing approval payload
```

## Couple progress with the data it describes

Signal sends can repeat on a retry. If several signals can report the same operation, deduplicate using a logical event ID. A transaction can store the event, apply the change, and advance a SQL cursor together.

An invocation storage update is a separate action from a SQL commit. A crash between them can lead to reading the signal again. That is safe if the SQL write detects the event it already applied. Signal sends also take effect separately from transactions, even if issued in a transaction callback.

If the next message on the same agent key is waiting in the exclusive queue, it cannot submit a decision to the active chat through another exclusive handler on that key. Use a separate decision service or send to the invocation by ID through an authorized application endpoint. A [workflow approval](../agents/signals.md) gives that decision its own key and lifetime.

[Signal examples](https://github.com/restatedev/sdk-sessions/blob/23ec4485b90f8100ee09d723e0f45176f0aa50bc/docs/sessions/signals.md) · [Storage and signal specification](https://github.com/restatedev/sdk-sessions/blob/23ec4485b90f8100ee09d723e0f45176f0aa50bc/docs/semantics.md#invocation-storage-and-signals) · [Signal tests against Restate](https://github.com/restatedev/sdk-sessions/blob/23ec4485b90f8100ee09d723e0f45176f0aa50bc/packages/e2e/test/invocation.test.ts).
