# Attempts on the explicit recovery VM

Session objects run every attempt from the start and recover from the object's
state: nothing is replayed. shared-core has a state machine for exactly that,
`ExplicitRecoveryVM` ([sdk-shared-core#118]). This page describes how
@restatedev/sessions runs an attempt on it, and the decisions behind that,
including where it differs from [sdk-python#314], which runs the same VM.

[sdk-shared-core#118]: https://github.com/restatedev/sdk-shared-core/pull/118
[sdk-python#314]: https://github.com/restatedev/sdk-python/pull/314

## Why not the SDK's VM

The published SDK drives each awaited promise with a loop of its own, and only
one of them may wait on the server at a time. Two state reads awaited together
fail the attempt with `awaitNext already pending`. On `ExplicitRecoveryVM` an
action returns a handle, its result comes back as a notification of that
handle, and the driver settles the action's promise with it. There is no
`do_progress` and no single await point, so a handler awaits what it likes.

## How an attempt runs

- `src/endpoint.ts` routes a session object's invocation away from the SDK's
  handler (decision 4), after verifying its signature (decision 5).
- `src/handler.ts` (`serveSession`) builds the VM (`src/vm.ts`, bound in
  `native/src/vm.rs`) and an `AttemptDriver` over it, pumps the request body
  into it, and ends the response.
- `src/driver.ts` (`AttemptDriver`) moves the attempt along: the input pump
  hands the VM each chunk, and a tick, scheduled after every call into the VM,
  writes its output and settles the promises of the actions that completed.
  It owns the attempt's `Stop` (`src/stop.ts`): the stop signal, the one
  cancellation the handler is owed, and the scopes that keep the attempt
  alive.
- `src/host.ts` (`AttemptHost`) is the one interface an attempt runs on: its
  key, its request, its `Stop`, its VM, and `call`, `send` and `cancel`. The
  driver provides it (`hostOf` in `handler.ts`); a test provides its own over
  an in-memory store (`test/support.ts`).
- `src/object.ts` (`invoke`) builds the handler's context and its database
  (`Attempt`, `src/session.ts`) over the host, runs the handler, and ends the
  attempt with how it ended (`withAttempt`).

## Decisions

### 0. shared-core from the registry

The addon takes `restate-sdk-shared-core` as an ordinary version (8.7.3, in
`native/Cargo.toml`). 8.7.1 makes the suspension of an attempt Restate shut
down name the cancellation next to the calls, so that cancelling an
invocation suspended on a call starts its next attempt (sdk-shared-core#120).
8.7.3 runs an SQL call polled outside a task in place, and shares compiled
statements between the sessions of one schema (sdk-shared-core#123).

### 1. The VM is bound in this addon, not taken from the SDK

The SDK builds its own `WasmVM` per invocation, from its own copy of
shared-core. sessions already ships a napi addon for the database, so the VM is
bound there too (`native/src/vm.rs`) and the two share one shared-core.

### 2. The VM lives behind a `Mutex`

`CoreExplicitRecoveryVM` is `Send` but not `Sync`, and two threads reach it:
JavaScript's, which ticks it, and the runtime's, where a database call that
waits for the store goes on (`answer` in `native/src/call.rs`). So it lives
behind a `Mutex` that every call takes briefly and never holds across an
await, and a call from the runtime's thread asks JavaScript for a tick once it
lets the lock go.

sdk-python needs none: the GIL serializes its binding.

### 3. The store is in Rust, on the VM

The database's store reads and writes the object's state as the VM's own
commands, in the addon (`VmStore` in `native/src/node.rs`), and awaits their
notifications there.

**Why: hops between event loops, and moving bytes.** A session's pages are the
hot path. A store in JavaScript makes each page cross the addon boundary twice
and be copied twice:

| per page             | JavaScript store                                                      | on the VM |
| -------------------- | --------------------------------------------------------------------- | --------- |
| thread hops          | 2 (out to JavaScript, back)                                           | 0         |
| copies of the value  | 2 (`Buffer::from(value.to_vec())` out, `Bytes::copy_from_slice` back) | 0         |
| promises, JS objects | one per operation                                                     | none      |

`Bytes` moves from the SQL layer into the VM's command and back without being
copied or leaving the thread. What remains on the boundary is the protocol's
own framing (the request body in, the response out), which is per frame, not
per page.

A commit wakes JavaScript at most once per tick: the scheduler is asked for a
tick once until it runs (`asked_to_tick`). A write that asks for no ack is
answered by the VM at once, and its handle is dropped in Rust
(`issue_and_discard`) rather than queued for JavaScript. A read the VM can
answer locally is routed under the lock that issued it, so it never costs a
turn of the event loop either.

**The race the GIL hides.** sdk-python#314 issues a command and registers the
waiter for its handle in two separate borrows of the VM. That is safe there
only because the GIL will not run its tick in between. Behind a `Mutex` it is
not: a notification that is ready the moment the command is issued (an eager
state read, a write that asks for no ack) would be routed to JavaScript by a
tick between the two, and the waiter would wait for something that had already
gone elsewhere. So `Vm::issue_and_wait` does both under one lock.

**The flush.** The store runs on the runtime's thread, where nothing writes the
response. `Vm::set_scheduler` takes the driver's tick, and every act of the
store asks for one once the lock is released, so what it sent is written and
what it waits for is routed.

**A commit's sync is its head write.** shared-core's `KvStore::put_and_sync`
lets a flush write its head and sync in one: Restate acks a write only after
the writes before it, so that ack _is_ the sync. A commit is:

```
SetState(v22/tail/1-…/0) · SetState(v22/head, requested_ack)
```

A `sync` with writes that no ack covers yet clears `v22/sync` with an ack.

**JavaScript is called at one point.** A committing transaction's sends are
made between the commit's head write and the wait for its ack. That is the
store's `sync`, which `database.ts`'s boundary uses to run what the
transaction gave `withCommit`: the same hook sdk-python#314 spends its
`COMMIT` op on.

**When a JavaScript store is used.** `open` takes one, for an attempt without
a VM: the tests that bring their own (the in-memory stores of
`database.test.ts`, and `test/support.ts`, whose `AttemptHost` has a `store`
and no `vm`). An attempt with a VM always takes the VM path (`openOnVm`).

### 4. One seam: `NodeEndpoint.prototype`, so every transport runs on the VM

The SDK builds its VM in a module-private dispatch, so there is no supported
seam. What every transport shares is one class: `restate.endpoint()` returns a
`NodeEndpoint`, and the tunnel behind `connect` builds `new NodeEndpoint()` of
its own. `endpoint.ts` wraps `handler`, `http2Handler`, `http1Handler` and
`listen` on that prototype, once per process, the first time a session object
is defined. Each handler it hands out runs a session object's invocation on
the VM and hands everything else to the SDK's own handler, unchanged.

`handler` dispatches per request rather than per build, so the bidirectional
rule is taken per request from `httpVersionMajor`: HTTP/2 unless told
otherwise, HTTP/1.1 only when asked, which is what the SDK's own two handlers
mean.

An endpoint with session objects refuses a journal value codec: nothing of a
session object is journaled to encode.

The seam covers the copy of the SDK that @restatedev/sessions imports. A
session object reached through the SDK's handler (a fetch endpoint, an
endpoint of a CommonJS copy of the SDK, or a process with two copies of
@restatedev/sessions) fails with a terminal error rather than run on a VM that
replays (`wrap` in `object.ts`).

The prototype and the endpoint's `builder` (`serviceDefinitions`, `keySet`,
`journalValueCodecProvider`) are SDK internals, so `@restatedev/restate-sdk`
stays pinned to 1.18.2. Unpinning needs them checked against a newer SDK.

### 5. This package verifies the request signature itself

The SDK verifies a request's signature inside the handler that this package
routes ahead of, and a `connect` deployment always verifies: its connect key
carries the signing key. So this package verifies before it dispatches, with
the verifier shared-core already has. `native/src/vm.rs` binds it as
`Identity` (shared-core's `request_identity` and `rust_crypto` features);
`endpoint.ts` builds one from `endpoint.builder.keySet` and refuses an
invocation it will not verify with a 401, before the handler runs. An
invocation of a journaled object is handed to the SDK untouched, signature and
all, so the SDK goes on verifying what it serves.

The path is passed whole: shared-core's `normalise_path` strips a deployment
prefix itself, so a deployment registered under one verifies the same.

`verify` returns `Option<String>`, the reason it refused or nothing. Across
napi, `None` is **`null`**, not `undefined`, and `endpoint.ts` checks for
`null`. `packages/e2e/identity.ts` signs with a key made for the run and
asserts that a signed invocation runs and answers: a test that only checks a
refusal would pass against a deployment that refuses everything.

### 6. A heartbeat inside `ctx.working` and `ctx.stoppable` and during the database's own waits, and only there

The VM has no runs, and Restate shuts an attempt down whenever its inactivity
timeout passes with nothing heard. That is the default: the attempt suspends
on what it waits for (or, waiting for nothing, starts again at once), and a
wait of days holds no process. Work of the handler's own that must not be cut
off, such as a model's request, says so with `ctx.working(fn)` or
`ctx.stoppable(fn)`.

Each of those opens a scope (`Stop.open`); `Stop.alive` counts the scopes
that keep the attempt alive. The database's own calls that wait count too
(`Stop.keepAlive`), as a count and not a scope: nothing finds or pauses them.
The driver has one timer. When the count goes from 0 to 1 it beats at once if
the attempt has been silent for a whole interval (most of Restate's timeout
may be gone), and arms the timer if it is not armed. When the timer fires, it
lets go if the attempt ended or nothing counts; otherwise it beats if the
attempt has been silent for a whole interval, and waits out the rest of the
interval if not. So a heartbeat is sent when the attempt has been silent for
an interval while a scope is open, whatever the attempt waits for, and the
silence never reaches twice the interval.

The interval is `RESTATE_SESSIONS_HEARTBEAT`, in milliseconds, read once per
attempt; by default 20 000, well inside Restate's default timeout of a minute.
A deployment that shortens `RESTATE_WORKER__INVOKER__INACTIVITY_TIMEOUT` must
shorten this with it. `e2e/explicit-recovery.ts` runs with a 3-second timeout
and a 750 ms interval.

A scope may contain a wait on Restate: a framework's tool, kept alive for its
whole length, that calls another service. `ctx.suspendable(fn)` pauses the
scopes that enclose the call while `fn` runs, and they count again when it
settles. So an attempt whose every open scope is paused is silent, and Restate
may suspend it on the call, while one with other work beside it stays alive. A
scope opened inside `fn` counts as ever. The enclosing scopes are found by an
`AsyncLocalStorage` that each scope's work runs in or, for a scope a framework
opens apart from the work it keeps alive (LangChain's callbacks, around a
tool's function), by a locator the integration registers (`locateScopes`).
Where neither finds one, nothing is paused. A scope opened `pinned`
(`openScope(ctx, { pinned: true })`) is never paused: the OpenCode integration
pins the scope it holds for a whole turn, its tools included, because OpenCode
cannot pick up a suspended tool call. Pausing changes only the count: a paused
`stoppable` scope still takes a cancellation and gets its signal.

When Restate shuts an attempt down during work of the handler's own, the
response ends then, not when the handler returns: Restate starts the next
attempt only once it has. The handler runs on until that work is done, its
actions throwing.

### 7. Cancellation: one state, in `Stop`

The VM has no notification for a cancellation: `isCancelled()` is a flag the
tick reads. What follows is this package's choice.

- **The stop signal.** `ctx.stoppable(fn)` hands `fn` the attempt's stop
  signal, which aborts once: with the `CancelledError` at a cancellation, or
  with the error that ended the attempt if that comes first. After a
  cancellation, the attempt's end is signalled by
  `ctx.request.attemptCompletedSignal`. The signal is the only way work that
  awaits nothing of Restate, such as a model's streamed request, learns of a
  cancellation.
- **`explicitCancellation: true`.** The signal aborts, and nothing else
  happens: nothing the handler awaits fails, no call is cancelled, nothing is
  owed, and the handler's end is its own.
- **Otherwise**, the calls the attempt made that have not answered are
  cancelled, and every call result still pending rejects with the SDK's
  `CancelledError`. A call's invocation id still settles, since cancelling
  the call needs it; a call whose id has not arrived is waited for, and
  `serveSession` ends the attempt only once those cancellations are issued.
- **The cancellation's state** is one of none, owed and delivered. It is
  delivered at once if a pending result was rejected, or if a `stoppable`
  scope is open; otherwise it is owed. An owed cancellation is taken by the
  handler's next `ctx.db` call (`Attempt.asked`, `session.ts`) or its next
  `ctx.rpc` (`AttemptDriver.call`), which fails with it before anything is
  written or sent. `ctx.send` never takes it. A `stoppable` scope that opens
  while it is owed takes it: a framework that stops on the signal writes how
  it stopped (a turn's end, an aborted reply), and failing that write would
  lose the stop. An attempt that ends with a cancellation still owed drops
  it; the next attempt learns of the cancellation from the VM.
- **A retry of a cancelled invocation** learns of it before the handler
  starts, and its first call fails all the same (`handler.test.ts`, "a retry
  of a cancelled invocation fails its first call").
- **The handler's end.** Once the cancellation has been delivered, whichever
  way, a handler that then fails ends the invocation as cancelled, whatever
  it fails with; one that returns answers it. Frameworks wrap the failure
  their stop leaves in errors of their own, so the handler's error cannot be
  what decides it. `withAttempt` (`object.ts`) decides it when the handler's
  function settles. A handler that returned, and whose database then failed
  to save, ends with that failure.
- **The database's waits are not failed.** They are in the addon (a state
  read, the ack of a commit's head write), and Restate answers them promptly.
  The store cannot tell which of its waits the handler is owed: the open, the
  object's schema, the sends a crashed attempt left unmade and the emptying
  of the outbox after a commit all go through the same `issue_and_wait` as a
  handler's statement, and a cancellation taken by one of them would be
  delivered to nobody, or report a committed transaction as cancelled. So
  the cancellation is taken only where the handler calls `ctx.db`, before
  the call issues anything: a `ctx.db` call that fails with `CancelledError`
  did nothing, and one already under way runs to its end. The addon has no
  cancellation state. A store wait that never comes, on a connection that
  stays up, would hold a cancellation back; the attempt's end fails them
  (`end_state_waits`).

The calls cancelled are the ones this attempt made and knows. A cancellation
that reaches a fresh attempt, after a call outlived the inactivity timeout and
the invocation was suspended on it, leaves that call running to its end. The
sessions README lists this with the other
[known limits](../README.md#known-limits).

### 8. An action of an attempt that ended is dropped, or rejects

A send (`AttemptDriver.send`), a cancellation of another invocation and the
attempt's end are dropped once the attempt is over: none can be sent, and a
new attempt makes them again. A call, and a database call that waited for
Restate, reject with the attempt's end. The addon's errors carry a `code`
(`Code` in `native/src/call.rs`): `Refused` for a call a retry would repeat,
`AttemptOver` for a database call that failed because the attempt is over,
and `AttemptShutDown` for an action after Restate shut the attempt down.
`src/addon.ts` and its callers tell them apart by that code, never by their
text.

## What the server negotiates

restate-server 1.8.0, which this repository pins, negotiates
`application/vnd.restate.invocation.v7` with SDK 1.18.2 (whose manifest offers
5 to 8).

The VM accepts V7 and V8 only. That matters in one place: on V8 a state value
the attempt does not know is read with an ephemeral get, and on V7 with a get
recorded in the journal. shared-core does both; the unit tests drive V8, and
the end-to-end tests V7. A Restate below V7 cannot serve a session object:
`endpoint.ts` answers such an invocation with a 415 naming the negotiated
protocol, rather than hand it to the SDK.

## What the end-to-end run proves

`pnpm --filter e2e explicit-recovery` serves a session object with
`restate.serve` against a real restate-server and checks, in order:

1. a handler runs on the VM and its commit is acked: V7 answers `CommandAck`,
   which the sync design rests on;
2. nothing in the journal is a run;
3. the commit's head write carries its own sync, and there is no `v22/sync`
   clear;
4. two calls awaited at once both answer;
5. work in `ctx.working` past the inactivity timeout answers in one attempt,
   also beside an outstanding call (the handler writes a row per attempt);
6. outside `ctx.working`, work past the timeout is cut off and the next
   attempt starts at once, and a wait on a call suspends, the next attempt
   starting when the call answers.

The journal of (1):

```
Input · GetLazyState(v22/head) · GetLazyState notification
      · SetState(v22/tail/1-…/0) · SetState(v22/head)
      · SetState(v22/tail/2-…/0) · SetState(v22/head)
      · Output
```

The read is a journaled `GetLazyState` rather than an ephemeral get, because
the server negotiated V7.

### What else runs on it

Every endpoint is on the VM however it is built, so every e2e suite runs its
session objects there. `versions` covers a session object across two
deployments: invocations pinned to the deployment they started on, a schema
step running once per key, a view of a key only the older version wrote, and a
rollback and roll-forward. `concurrency` covers statements and calls at once,
transactions queueing, a transaction's sends, a cancellation failing one call
once with the handler compensating after it, and a terminal SQL error.

`crash` serves through `e2e/serve.ts` with `withFaults`. A session on the VM
has no JavaScript store to wrap, so `test/faults.ts` aborts the process at the
VM's boundary, where every request of an attempt crosses into JavaScript:
before the driver writes the VM's output (`takeOutput`: a read, a commit's
tail and head, a call), and as a chunk of Restate's comes in once the attempt
runs (`notifyInput`: a read's state, a commit's ack), before the VM reads it.
A commit is two abort points.

Run the suites on Node 24, which this repository requires.

## What this adds to the public surface

- **Nothing, for getting onto the VM.** The seam is on
  `NodeEndpoint.prototype`, so a server built with `endpoint().http2Handler()`
  is on the VM, and `serve` delegates to the SDK.
- **`RESTATE_SESSIONS_HEARTBEAT`** (milliseconds), see 6 above.

## What differs from the SDK's path, beyond the VM

- **There is no `ctx.run`.** There are no runs on this VM, and a session
  object's journaled work belongs in a `restate.object` called with `ctx.rpc`.
  `SessionContext` has no `run`, and neither has `AttemptHost`.
- **`asTerminalError` is honoured** (the handler option): an error it names
  ends the invocation instead of being retried, as the SDK does.
- **A failed attempt logs nothing locally.** The SDK logs the error that failed
  an invocation before writing it to Restate; this path only writes it. The
  error reaches Restate either way, but `docker logs` is quieter.
- **Heartbeats only inside `ctx.working` and `ctx.stoppable`, and while a
  database call waits** (`Stop.keepAlive`), whatever is outstanding,
  including a call nobody awaits, and not while every open scope is paused
  by a `ctx.suspendable` and no database call waits. Outside them, a shutdown is the default:
  Restate starts a new attempt when a call answers, or at once if none is
  outstanding, so work of the handler's own that outlasts the timeout without
  a scope is done again by every attempt (see 6).

## The issue to open on sdk-typescript

Not opened from here: drafted for a person to send. The seam is a prototype
patch, and the SDK doing this itself is the better end state.

> **Let an SDK handler run on `ExplicitRecoveryVM`**
>
> shared-core has a state machine for handlers that are never replayed,
> `ExplicitRecoveryVM` (restatedev/sdk-shared-core#118). It is what
> `restate.internal.explicitRecovery()` handlers want: commands return
> notification handles, results come back in any order, and the SDK settles its
> own promises — so such a handler can await concurrently, with no journal and
> no single await point.
>
> @restatedev/sessions runs session objects on it today, but there is no
> supported way to give the SDK a different VM for an invocation: the dispatch
> that constructs the VM is module-private, and the package exports only `.`,
> `./fetch`, `./lambda` and `./node`. So the package patches
> `NodeEndpoint.prototype` — the class `restate.endpoint()`, `restate.serve`
> and `connect`'s tunnel all build theirs from — and routes a session object's
> invocation ahead of the SDK's handler. That works, and it is still a patch on
> a class the SDK is free to change.
>
> Two things would retire it:
>
> 1. the SDK runs `explicitRecovery()` handlers on `ExplicitRecoveryVM`
>    itself — the better end state, and it would serve every transport; or
> 2. an endpoint accepts a handler for an invocation it does not want to serve
>    itself, so no prototype needs patching.
>
> sdk-python did (1) in restatedev/sdk-python#314.
>
> Routing ahead of the SDK's handler also moves request signature verification
> out of it, so the package has to verify itself (shared-core's
> `IdentityVerifier`, which it already depends on). (1) would make that
> unnecessary too.
