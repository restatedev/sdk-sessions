# The explicit recovery protocol

Session objects run on a service protocol of their own, explicit recovery, which Restate speaks beside its journal
replay protocol. The VM that speaks it, `ExplicitRecoveryVM`, is in `restate-sdk-shared-core`; the package drives it
through its native addon. This page shows what goes over the wire and how a SQL read reaches Restate. The package's
[design note](../../packages/sessions/docs/explicit-recovery.md) has the driver's side in full.

## Discovery and the stream

- Discovery answers with endpoint manifest v6. Each handler of a session object is declared on the protocol family
  `EXPLICIT_RECOVERY`, version 1, with `state: { preload: ["v22/head"] }`: Restate sends the key's database head in
  the first message.
- An invocation is one bidirectional HTTP/2 stream of content type
  `application/vnd.restate.invocation.explicitrecovery.v1`. A request of another protocol is answered 415, and runs
  nothing ([S-38](../semantics.md#how-an-attempt-ends)).
- Each message is an 8-byte header (its type, and the payload's length) and a protobuf payload. A message the VM does
  not know, or a stream cut inside a message, fails the attempt with 571 (protocol violation).

| Messages      | From    | What                                                                                                             |
| ------------- | ------- | ---------------------------------------------------------------------------------------------------------------- |
| Control       | Restate | `StartMessage`: the invocation, its key, its attempt, the preloaded state, whether it is cancelled               |
| Control       | SDK     | `EndMessage` (a value or a failure), `ErrorMessage` (a retryable failure), `ShutdownMessage`, `HeartbeatMessage` |
| Actions       | SDK     | state of the object or of the invocation, calls and sends, cancellations, signals, atomic groups, spans          |
| Notifications | Restate | the result of an action, and signals (cancellation is signal 1)                                                  |

## The VM

```mermaid
flowchart LR
    WS["WaitingStart"] -->|"StartMessage"| RUN["Running"]
    RUN -->|"atomic_group_start()"| GRP["InAtomicGroup"]
    GRP -->|"atomic_group_end() / abort()"| RUN
    RUN -->|"end(value or failure)"| CLS["Closed"]
    RUN -->|"input closed / error"| ERR["shut down / failed"]
    GRP -->|"input closed / error"| ERR
```

- **No replay.** The handler runs as soon as `StartMessage` arrives. Each action that waits for a result gets a handle
  (from 17 on; the first 16 are reserved, 1 for the cancellation), and results are taken in any order: calls,
  database reads and signal reads can be awaited together.
- **Local state.** The VM keeps the object's and the invocation's state as far as it knows them. A value up to 4 KiB
  that the attempt wrote stays in memory, so reading it again (the head, say) asks Restate nothing.
- **Atomic groups.** A commit opens a group, adds its writes and its sends, and closes it, without awaiting in between:
  Restate applies the group whole or not at all. Spans and heartbeats go out at once, outside the group.
- **A commit's size.** A group holds up to 8 MiB of keys and values. What does not fit goes out first, as writes of
  pages that nothing names until the head does; the head goes last, in the group. A crash between them leaves pages no
  head points to, and the database as it was.
- **Invalid input.** An invocation id that does not parse, an empty idempotency key or a signal index out of range is
  refused with 400 before anything is written, and the attempt goes on: the handler gets a `TerminalError` it can
  catch.
- **Shutdown.** When Restate closes its side, the VM writes `ShutdownMessage` with the count of notifications the
  handler took, drops an open group, and fails every later action; the addon marks those errors `ATTEMPT_SHUT_DOWN`,
  which the handler sees as the attempt's end ([long work](../sessions/long-work.md#what-suspends)).

## From SQL to Restate

```mermaid
flowchart LR
    JS["handler (JS thread)"] -->|"ctx.db"| SQL["SQL engine and storage (Rust)"]
    SQL -->|"VmStore: get, commit"| VM["ExplicitRecoveryVM, behind a mutex"]
    JS -->|"ctx.rpc, ctx.send, ctx.span"| VM
    VM -->|"one tick per batch"| Pump["the stream's writer (JS)"]
    Pump <-->|"HTTP/2"| Restate["Restate"]
```

- The VM sits behind one mutex that the JS thread and the addon's threads share, held only for in-memory work, never
  across a wait.
- `VmStore` is the storage engine's key/value store over that VM, in Rust: a page read that misses the cache, or a
  commit, issues its action and registers its waiter under one lock, then asks the JS side for one tick to write the
  stream. Pages do not cross into JavaScript.
- [The native addon's README](../../packages/sessions/native/README.md) lists its bindings.

Next: [the storage engine](storage-engine.md), which lays a database out over this key/value interface.
