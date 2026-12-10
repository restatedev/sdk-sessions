# The explicit recovery protocol and VM

Everything in `@restatedev/sessions` rests on a dedicated service protocol implemented in **`restate-sdk-shared-core`** (`CoreExplicitRecoveryVM`) and bridged into Node.js through a native Rust NAPI addon. Understanding how this protocol differs from Restate's classic journal-replay protocol makes every timing, cancellation, commit, and suspension rule immediately intuitive.

## Wire protocol negotiation and framing

Session objects advertise themselves during deployment discovery using **Endpoint Manifest v6** (`application/vnd.restate.endpointmanifest.v6+json`) with:

- `protocolFamily: "EXPLICIT_RECOVERY"`,
- `explicitRecoveryProtocol: { minVersion: 1, maxVersion: 1 }`, and
- `state: { preload: ["v22/head"] }` so Restate sends the key's SQLite head inside the very first message with zero extra round trips!

Invocations run strictly over a **bidirectional HTTP/2 stream** carrying `Content-Type: application/vnd.restate.invocation.explicitrecovery.v1`. Any request arriving with a different content type is refused immediately by `CoreExplicitRecoveryVM::new()` with **HTTP 415** before user code runs.

Every frame on the stream uses a compact 8-byte header followed by a Protobuf payload (`dev.restate.service.explicitrecovery`):

```text
 0              15 16             31
+-----------------+-----------------+
|  MessageType    |  Reserved (0)   |
+-----------------+-----------------+
|         Payload Length (u32)      |
+-----------------------------------+
|       Protobuf Payload Bytes      |
+-----------------------------------+
```

Unknown message types or truncated frames at EOF fail the stream with **`571 PROTOCOL_VIOLATION`**.

### Message catalog

| Range                               | Direction     | Messages                                                                                                                                                                                                                                                                                         |
| ----------------------------------- | ------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| **Control** (`0x0000–0x03FF`)       | Runtime → SDK | `StartMessage` (`id`, `key`, `attempt`, `next_result_id`, `cancelled`, `state_map[]` with scope tags, `is_*_partial_state`, `features[]`)                                                                                                                                                        |
| **Control** (`0x0000–0x03FF`)       | SDK → Runtime | `ShutdownMessage` (`processed_notifications`), `ErrorMessage` (`code`, `message`, `stacktrace`, `next_retry_delay`, `behavior: RETRY\|PAUSE\|FAIL`), `EndMessage` (`Value\|Failure`), `HeartbeatMessage`                                                                                         |
| **Actions** (`0x0400–0x7FFF`)       | SDK → Runtime | State (`GetState`, `GetStateKeys`, `SetState`, `ClearState`, `ClearAllState` on `OBJECT` or `INVOCATION` scope), Invocations (`Call`, `AttachInvocation`, `CancelInvocation`), Signals (`ReadSignal`, `SendSignal`), Durability (`Flush`, `AtomicGroup`), Observability (`SpanStart`, `SpanEnd`) |
| **Notifications** (`0x8000–0xFFFF`) | Runtime → SDK | `ResultNotification` (`result_id` + `Void\|Value\|Failure\|invocation_id\|StateKeys`), `SignalNotification` (`BuiltInSignal::CANCEL = 1`)                                                                                                                                                        |

Every non-span action carries an `ActionTemplate` with `result_id` (`0` means "fire-and-forget / no notification needed"), `name`, `parent_span_id`, and `record: RecordLevel::{DEFAULT, NONE, SUMMARY, FULL}`. All SQLite KV state operations use `RecordLevel::NONE` so raw database page bytes never bloat Restate's invocation UI trace.

## `CoreExplicitRecoveryVM` vs. classic replay `CoreVM`

Classic `CoreVM` manages a 5-state replay state machine (`WaitingStart → WaitingReplayEntries → Replaying → Processing → Closed`) with determinism checks, `RunState` tracking, and a single `do_progress` await point.

`CoreExplicitRecoveryVM` strips away replay completely. Its finite state machine has just **four `State` variants** (`WaitingStart`, `Running`, `InAtomicGroup`, `Closed`), plus terminal `HitShutdown` / `HitError` failure transitions:

```mermaid
flowchart LR
    WS["WaitingStart"] -->|"StartMessage"| RUN["Running (Attempt)"]
    RUN -->|"atomic_group_start()"| GRP["InAtomicGroup (Attempt, OpenGroup)"]
    GRP -->|"atomic_group_end() / abort()"| RUN
    RUN -->|"end(Success or Failure)"| CLS["Closed"]
    RUN -->|"notify_input_closed() / error"| ERR["Shutdown / Error"]
    GRP -->|"notify_input_closed() / error"| ERR
```

Key architectural consequences:

1. **Zero replay, arbitrary concurrency.** As soon as `StartMessage` arrives, `is_ready_to_execute()` is `true`. Each action that wants a result allocates a checked monotonically increasing `NotificationHandle` (starting at `17`; handles `1..=16` are reserved, with `CANCEL_NOTIFICATION_HANDLE = 1`). Notifications are drained via `take_next_notification()`, so handlers can run arbitrary concurrent `Promise.all` operations without ever tripping an `awaitNext already pending` error.
2. **Two-scope `LocalState` cache.** The VM tracks `StateScope::OBJECT` and `StateScope::INVOCATION` independently along with each scope's `is_partial` flag from `StartMessage`. Written values up to **`4 KiB`** (`keep_written_values_up_to`) stay resident in RAM as `Entry::Value`, so small reads like `v22/head` or invocation cursors resolve locally with **zero wire round trips** (`from_runtime: false` — local hits do not increment `processed_notifications`).
3. **Strict `AtomicGroup` sections.** `atomic_group_start()` transitions the VM synchronously into `InAtomicGroup(Attempt, OpenGroup)` — never held across an `await`. Inside the group, only groupable mutations (`SetState`, `ClearState`, `ClearAllState`, `Call`, `CancelInvocation`, `SendSignal`) are accepted, and their pending result handles and `LocalState` changes are buffered inside `OpenGroup` until `atomic_group_end()` commits the group (meaning `atomic_group_abort()` cleanly drops the entire group in `O(|group|)` without polluting VM state). Spans and `HeartbeatMessage` bypass the open group and send immediately.
4. **The 8 MiB `ATOMIC_GROUP_BUDGET`.** Restate's default maximum message size is 32 MiB; `explicit_recovery::commit` caps each atomic group at **`ATOMIC_GROUP_BUDGET = 8 MiB`**. If a SQLite commit touches more than 8 MiB of pages, `begin_commit()` emits the overflow immutable page chunks _before_ opening the atomic group as unreferenced `RecordLevel::NONE` writes, then places the remaining puts, deletes, updated `v22/head`, and all `tx.send` calls inside the atomic group! Because overflow chunks are unreachable until `v22/head` flips, atomicity is preserved even for huge transactions.
5. **Catchable `INVALID_INPUT` (`400`) without breaking the attempt.** Malformed inputs (bad invocation ID syntax, empty `idempotencyKey`, invalid signal index) return a `400` error (`is_invalid_input() == true`) without writing a single byte to the wire and without terminating the attempt or poisoning open groups. The JS SDK surfaces this directly as a catchable `TerminalError`.
6. **Accurate shutdown accounting.** When Restate closes the request stream (`notify_input_closed`), the VM transitions via `HitShutdown`, immediately emits `ShutdownMessage { processed_notifications }` (counting only _runtime-delivered_ notifications handed out by `take_next_notification`), drops any open atomic group, and fails subsequent calls with `codes::SUSPENDED` (which the native addon in `native/src/vm.rs` prefixes with `ATTEMPT_SHUT_DOWN`).

## Zero-JS-hop `VmStore`: how the native addon connects SQL to the VM

A naive NAPI binding would bounce every 4 KiB SQLite page read or write from Rust → JS → Rust → HTTP/2. `@restatedev/sessions` eliminates that overhead completely:

```mermaid
flowchart LR
    JS["Node.js Handler (JS Thread)"] -->|"SQL query / tx"| NativeSQL["Embedded Turso SQLite + State Engine (Rust / Tokio)"]
    NativeSQL -->|"VmStore::get / commit (0 JS hops!)"| Mutex["Shared VmInner Mutex (CoreExplicitRecoveryVM)"]
    JS -->|"ctx.rpc / ctx.send / ctx.span"| Mutex
    Mutex -->|"Coalesced tick (ThreadsafeFunction)"| Pump["JS HTTP/2 Stream Pump"]
    Pump <-->|"HTTP/2 Bidi Stream"| Restate["Restate Server"]
```

- `CoreExplicitRecoveryVM` lives inside `Arc<Mutex<VmInner>>` shared between the Node.js thread and the Rust Tokio runtime. The mutex is only ever held for non-blocking memory operations — never across `.await`.
- **`VmStore`** implements the storage engine's `KvStore` trait directly in Rust over `VmInner`. When SQLite needs a missing page or flushes a commit, `Vm::issue_and_wait` enqueues the VM action and registers a Tokio `oneshot` waiter under **one lock acquisition** (preventing races with the JS tick loop), then signals a coalesced JS tick (`asked_to_tick`) via `ThreadsafeFunction` to flush the HTTP/2 stream!
- Result: **zero JavaScript crossings and zero extra byte copies** per page read or commit write.

Next, let's dive into how a 10 GiB SQLite database is stored efficiently over this KV interface in [Tiered SQLite storage engine](storage-engine.md).

[Explicit recovery architecture doc](https://github.com/restatedev/sdk-sessions/blob/760574673a7f575e20eb14ac173c7667672c35b5/packages/sessions/docs/explicit-recovery.md) · [Native VM bridge (`vm.rs`)](https://github.com/restatedev/sdk-sessions/blob/760574673a7f575e20eb14ac173c7667672c35b5/packages/sessions/native/src/vm.rs) · [Native store bridge (`node.rs`)](https://github.com/restatedev/sdk-sessions/blob/760574673a7f575e20eb14ac173c7667672c35b5/packages/sessions/native/src/node.rs)
