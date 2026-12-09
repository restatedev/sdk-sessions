# Attempts on the explicit recovery protocol

Session objects run every attempt from the start and recover from the object's
state: nothing is replayed. Restate's explicit recovery protocol, version 1, is
made for exactly that: it has no journal, and an attempt's actions return
handles whose results come back as notifications. shared-core implements it as
`CoreExplicitRecoveryVM` ([sdk-shared-core#125]). This page describes how
@restatedev/sessions runs an attempt on it, and the decisions behind that.

The protocol needs a Restate that serves it: no release does yet, and the
image `ghcr.io/restatedev/restate:1.8.2-sessions` does.

[sdk-shared-core#125]: https://github.com/restatedev/sdk-shared-core/pull/125

## Why not the SDK's VM

The published SDK drives each awaited promise with a loop of its own, and only
one of them may wait on the server at a time. Two state reads awaited together
fail the attempt with `awaitNext already pending`. On the explicit recovery
VM an action returns a handle, its result comes back as a notification of that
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

### 0. shared-core at a git revision

The addon takes `restate-sdk-shared-core` as a git dependency at a pinned
revision (`native/Cargo.toml`), the one with the explicit recovery protocol:
no published version has it yet. Cargo fetches it; no checkout beside the
repository is needed.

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
actions, in the addon (`VmStore` in `native/src/node.rs`), and awaits their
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
tick once until it runs (`asked_to_tick`). A write that asks for no result is
answered by the VM at once, and its handle is dropped in Rust
(`issue_and_discard`) rather than queued for JavaScript. A read the VM can
answer locally is routed under the lock that issued it, so it never costs a
turn of the event loop either.

**The race the GIL hides.** sdk-python#314 issues a command and registers the
waiter for its handle in two separate borrows of the VM. That is safe there
only because the GIL will not run its tick in between. Behind a `Mutex` it is
not: a notification that is ready the moment the command is issued (an eager
state read, a write that asks for no result) would be routed to JavaScript by a
tick between the two, and the waiter would wait for something that had already
gone elsewhere. So `Vm::issue_and_wait` does both under one lock.

**The flush.** The store runs on the runtime's thread, where nothing writes the
response. `Vm::set_scheduler` takes the driver's tick, and every act of the
store asks for one once the lock is released, so what it sent is written and
what it waits for is routed.

**A commit is one atomic group.** A flush writes its tail entry and then its
head, the commit point. On the VM the two, and the sends the transaction made
(`tx.send`, given to the commit as `withCommit`: `commitWith` in
`database.ts`), go in one atomic group of the protocol, whose result the
commit waits for. Restate applies the group whole or not at all, so a send
goes out exactly when its rows are stored, and nothing has to remember a
send across a crash. A transaction that writes nothing sends in a group of
its own. A send Restate would refuse (an empty idempotency key) drops the
group, and the commit fails with a `TerminalError` (400). A commit larger than
8 MiB writes what exceeds that first, as plain writes that nothing names
until the head does. The store's actions are recorded as nothing, so
Restate's UI shows none of the pages.

**JavaScript is called at no point.** The store never calls back into
JavaScript on the VM: the sends ride the group. Without a VM, the store is
JavaScript's, and its `sync` runs what the transaction gave `withCommit`: the
sends, right after the commit's writes.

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
session object is journaled to encode. It answers `/discover` itself, with
manifest v6: the SDK's manifest, every session object's handler declared with
`protocolFamily: EXPLICIT_RECOVERY`, and the protocol's version range
(`explicitRecoveryProtocol`) beside the SDK's own, which stays for its
journaled services (`manifestV6`). A Restate that takes no manifest v6 is told
it is too old. A session object needs a bidirectional stream: an endpoint
that would serve one over request/response is refused at discovery. An
invocation of a session object whose content type is another protocol's, or
another version's, is answered 415 with nothing run, so Restate can offer a
lower version. On a SIGTERM the attempts the process serves end with an
unasked `ShutdownMessage`, after which Restate starts each again elsewhere at
once (`goAway`).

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
invocation, or a discovery, it will not verify with a 401, before anything
runs. An
invocation of a journaled object is handed to the SDK untouched, signature and
all, so the SDK goes on verifying what it serves.

The path is passed whole: shared-core's `normalise_path` strips a deployment
prefix itself, so a deployment registered under one verifies the same.

`verify` returns `Option<String>`, the reason it refused or nothing. Across
napi, `None` is **`null`**, not `undefined`, and `endpoint.ts` checks for
`null`. `packages/e2e/test/endpoint.test.ts` has the server sign with a key
made for the run and asserts that a signed invocation runs and answers: a test that only checks a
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

The interval is a third of the handler's `inactivityTimeout`, else of its
object's, else of the endpoint's default service options', else of a minute
(20 000 ms), worked out once per attempt; `RESTATE_SESSIONS_HEARTBEAT`, in
milliseconds, overrides it. A timeout the SDK does not see
(`RESTATE_WORKER__INVOKER__INACTIVITY_TIMEOUT`, the admin API) needs the
override.
`e2e/explicit-recovery.ts` runs with a 3-second timeout and a 750 ms interval;
`e2e/test/semantics.test.ts` declares the server's 3 seconds on its object.

A scope may contain a wait on Restate: a framework's tool, kept alive for its
whole length, that calls another service. `ctx.suspendable(fn)` pauses the
scopes that enclose the call while `fn` runs, and they count again when it
settles. So an attempt whose every open scope is paused is silent, and Restate
may suspend it on the call, while one with other work beside it stays alive. A
scope opened inside `fn` counts as ever. The enclosing scopes are found by an
`AsyncLocalStorage` that each scope's work runs in or, for a scope a framework
opens apart from the work it keeps alive (a framework's callbacks, around a
tool's function), by a locator the integration registers (`locateScopes`).
Where neither finds one, nothing is paused. A scope opened `pinned`
(`openScope(ctx, { pinned: true })`) is never paused: for an integration that
holds one scope for a whole turn, its tools included, because its framework
cannot pick up a suspended tool call. Pausing changes only the count: a paused
`stoppable` scope still takes a cancellation and gets its signal.

When Restate shuts an attempt down, the VM answers with `ShutdownMessage` at
once, the number of notifications the driver had taken, and Restate decides
what follows: it suspends the invocation if a result of the attempt is
outstanding (a call's answer, awaited or not; a signal it reads) and starts
the next attempt at once if none is. The response ends once Restate has closed
its side, not when the handler returns. The handler runs on until its work is
done, its actions throwing.

### 7. Cancellation: one state, in `Stop`

The VM tells of a cancellation with the cancel signal, the notification of
the reserved handle 1, which the tick takes; a cancellation that came before
the attempt is a flag of its start (`isCancelled()`). What follows is this
package's choice.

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
  cancelled, and every wait on Restate still pending (a call's result, a
  signal read) rejects with the SDK's `CancelledError`. A call's invocation id still settles, since cancelling
  the call needs it; a call whose id has not arrived is waited for, and
  `serveSession` ends the attempt only once those cancellations are issued.
- **The cancellation's state** is one of none, owed and delivered. It is
  delivered at once if a pending result was rejected, or if a `stoppable`
  scope is open; otherwise it is owed. An owed cancellation is taken by the
  handler's next `ctx.db` call (`Attempt.asked`, `session.ts`) or its next
  `ctx.rpc` or other wait on Restate (`AttemptDriver.call`,
  `AttemptDriver.issue`), which fails with it before anything is written or
  sent. `ctx.send` never takes it. A `stoppable` scope that opens
  while it is owed takes it: a framework that stops on the signal writes how
  it stopped (a turn's end, an aborted reply), and failing that write would
  lose the stop. An attempt that ends with a cancellation still owed drops
  it; the next attempt learns of the cancellation from the VM.
- **A retry of a cancelled invocation** learns of it before the handler
  starts, and its first call fails all the same
  (`e2e/test/transaction-cancel.test.ts`, "3: a carried cancellation refuses
  the transaction before it begins").
- **The handler's end.** Once the cancellation has been delivered, whichever
  way, a handler that then fails ends the invocation as cancelled, whatever
  it fails with; one that returns answers it. Frameworks wrap the failure
  their stop leaves in errors of their own, so the handler's error cannot be
  what decides it. `withAttempt` (`object.ts`) decides it when the handler's
  function settles. A handler that returned, and whose database then failed
  to save, ends with that failure.
- **The database's waits are not failed.** They are in the addon (a state
  read, the result of a commit's group), and Restate answers them promptly.
  The store cannot tell which of its waits the handler is owed: the open, the
  object's schema and the save all go through the same `issue_and_wait` as a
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
Restate, reject with the attempt's end. The addon tells its errors apart in
three ways: a call a retry would repeat has the napi code `InvalidArg`; a VM
action after Restate shut the attempt down throws a message that starts with
`ATTEMPT_SHUT_DOWN` (`isShutDown`, `vm.ts`); a database wait that failed
because the attempt is over carries the text
`restate-sessions: the attempt is over` (`STATE_WAIT_OVER`), which
`database.ts` takes as the attempt's end only on a session that failure
ended, so an SQL error that merely names the text stays an SQL error. An open
the VM refuses after the attempt's end fails with that end
(`Attempt.start`).

## What the server speaks

A session object's invocation comes with the content type
`application/vnd.restate.invocation.explicitrecovery.v1`. The VM refuses any
other (another protocol family, or another version) with a 415, and
`serveSession` answers it so, with nothing run. The SDK's journaled services
negotiate their own protocol with the SDK, unchanged.

## What the end-to-end runs prove

`pnpm --filter e2e test:e2e` runs the vitest tests of `packages/e2e/test`
against the runtime image in a container, and reads what Restate did from the
attempt record (`sys_journal_events`): a commit and its send as one atomic
group; a call that outlives its attempt answered to the next by its
idempotency key; a restart, and a SIGTERM's unasked shutdown; signals;
malformed ids and a refused send as terminal errors the handler catches;
invocation state; cancellation; spans; the endpoint (discovery, a path
prefix, 415, signatures); a saga's compensation and transactions under a
cancellation; and the rules of section 2 of `docs/semantics.md`, each test
naming the rules it shows.

`pnpm --filter e2e explicit-recovery` serves a session object with
`restate.serve` against the image's `restate-server` and checks that a
handler runs and commits, that nothing runs as a journaled `run`, that two
calls awaited at once both answer, that work in `ctx.working` past the
inactivity timeout answers in one attempt (also beside an outstanding call),
and that outside it the attempt is cut off and the next starts at once, or,
waiting on a call, suspends until the call answers.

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
runs (`notifyInput`: a read's state, a commit group's result), before the VM
reads it. A commit is two abort points.

Run the suites on Node 24, which this repository requires.

## What this adds to the public surface

- **Nothing, for getting onto the VM.** The seam is on
  `NodeEndpoint.prototype`, so a server built with `endpoint().http2Handler()`
  is on the VM, and `serve` delegates to the SDK.
- **`RESTATE_SESSIONS_HEARTBEAT`** (milliseconds), see 6 above.
- **`ctx.span`** and **`ctx.request.attempt`**: a span of Restate's UI around
  a handler's work, and the attempt's number.
- **`ctx.invocation`**: the invocation's own storage, and the signals it
  received, read by index; `ctx.invocation(id)` sends another invocation a
  signal ([signals](../../../docs/sessions/signals.md)).

## What differs from the SDK's path, beyond the VM

- **There is no `ctx.run`.** There are no runs on this VM, and a session
  object's journaled work belongs in a `restate.object` called with `ctx.rpc`.
  `SessionContext` has no `run`, and neither has `AttemptHost`.
- **`asTerminalError` is honoured** (the handler option): an error it names
  ends the invocation instead of being retried, as the SDK does.
- **A failed attempt logs one warning locally**, with its invocation and the
  error's name and message (`handler.ts`), and an attempt that suspends logs
  nothing, whatever the function throws after it.
- **Heartbeats only inside `ctx.working` and `ctx.stoppable`, and while a
  database call waits** (`Stop.keepAlive`), whatever is outstanding,
  including a call nobody awaits, and not while every open scope is paused
  by a `ctx.suspendable` and no database call waits. Outside them, a shutdown is the default:
  Restate starts a new attempt when a call answers, or at once if none is
  outstanding, so work of the handler's own that outlasts the timeout without
  a scope is done again by every attempt (see 6), and each such attempt logs
  a warning that says so as it ends (`AttemptDriver.endedUnkept`).
