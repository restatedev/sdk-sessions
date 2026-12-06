# Semantics of session handlers and turns

This is the specification of how a session object's handler runs, keeps
alive, is cancelled and suspends (`@restatedev/sessions`), and of how a turn of
pi, of LangGraph or of OpenCode behaves on it (`@restatedev/agents`). It describes the
tree as it is, including behaviour that may change; such rules are listed again
under [Known limits and open decisions](#7-known-limits-and-open-decisions).
Where a README or a doc comment says something else, this document follows the
code.

How to read it:

- Every rule and assumption has an id (`S-3`, `T-12`, `A-7`). Ids are stable:
  a test names the rule it asserts as `[S-3]` in its title. New rules are
  appended; no id is reused.
- **Source:** names the code that decides a rule, as a file of this repository
  and a symbol in it (`Class.member` names a member of a class). Line numbers
  are not given.
- **Read:** names code outside this repository that a rule or an assumption
  rests on, as a package at the version installed or pinned, a file in it, and
  a symbol: `restate-sdk-shared-core@bfa0347` (the git revision
  `packages/sessions/native/Cargo.toml` pins, version 8.7.4), the SDK
  `@restatedev/restate-sdk@1.18.2`,
  and pi, LangGraph and OpenCode at the versions in `packages/agents/package.json`'s `devDependencies`.
- What this repository decides is a rule (S, T, C, U). What it relies on and
  does not decide (Restate, a framework, a model provider, the author) is an
  assumption (A), cited by the rules that need it.

## 1. Terms

- **Invocation:** one request to a handler or view of a session object, from
  its start to its result. Restate identifies it by its invocation id.
- **Attempt:** one execution of an invocation on the deployment, from Restate
  opening the request stream to its end. An invocation has one or more.
- **Retry:** an attempt after the first. It runs the function from its first
  line.
- **Handler:** an entry of `handlers`. It runs exclusively per key and writes
  the key's database.
- **View:** an entry of `views`. It runs beside the handlers and only reads.
- **Turn:** what one `ask(message)` of an integration does: it stores the
  message and runs the framework until it answers it.
- **Model request:** one request of the framework to a model provider.
- **Tool call:** one call of a tool that a model reply asked for, identified by
  the call id in that reply.
- **A tool's call:** a `ctx.rpc` a tool makes to another service.
- **Scope:** a span that keeps the attempt alive while it is open: a
  `ctx.working` or `ctx.stoppable` call, or an `openScope` until it is
  released.
- **Keep-alive:** the heartbeats the attempt sends while a scope is open or a
  database call waits.
- **Stop signal:** the attempt's `AbortSignal` that `ctx.stoppable` hands its
  function.
- **Cancellation:** Restate cancelling the invocation (the admin API, or
  `ctx.cancel` of another invocation).
- **Shutdown (of an attempt):** Restate closing the attempt's request stream
  while the handler runs (or the process going away, which ends the attempt
  the same way). The attempt is then over.
- **Suspension:** a shutdown after which Restate keeps the invocation waiting
  for a result of the attempt (a call's answer, a signal), holding no process.
- **Resumption:** the attempt Restate starts after a suspension.
- **Terminal error:** a `TerminalError` (or a subclass, such as
  `CancelledError`) that ends the invocation with a failure.
- **Retryable error:** any other error. It fails the attempt, and Restate
  retries the invocation.

## 2. Sessions: attempts, keep-alive, cancellation, suspension

A session object runs on Restate's explicit recovery protocol, version 1: the
request's content type is
`application/vnd.restate.invocation.explicitrecovery.v1`, and the VM is
shared-core's `CoreExplicitRecoveryVM`. The protocol has no journal. An action
returns a handle, its result comes back as a notification of that handle, and
the driver settles the action's promise with it.

### Attempts

**S-1.** Each attempt runs the handler's or view's function from its first
line, with a new context, database session and stop signal. Nothing of an
earlier attempt's JavaScript state carries over. When Restate starts an
attempt is A-3, A-4 and A-6. Source: `packages/sessions/src/handler.ts`
`serveSession`; `packages/sessions/src/object.ts` `invoke`.

**S-2.** What an attempt finds of earlier attempts is the key's databases as
committed: a commit is one atomic group of the protocol (its pages, its head
and its sends), and a commit whose group Restate applied is there. Nothing an
earlier attempt sent or received is replayed: an attempt does not get the
results of calls an earlier attempt made. Not observed by a test: that a
commit whose group was not applied is not found (no test ends an attempt
between a group and its result). Source: `packages/sessions/src/session.ts`
`Attempt.start`; `packages/sessions/src/database.ts` `openOnVm`,
`Connection.transaction`. Read: `restate-sdk-shared-core@bfa0347`
`src/explicit_recovery/mod.rs` `ExplicitRecoveryVM`.

**S-3.** `ctx.request.id` is the invocation id of the attempt's input,
unchanged; `ctx.request.attempt` is the attempt's number, 1 for the first.
That the id is the same on every attempt of an invocation and distinct
between invocations is A-2. Source: `packages/sessions/src/driver.ts`
`AttemptDriver.request`.

**S-4.** A handler is registered as an exclusive handler of a virtual object,
and a view as a shared one, and discovery declares both on the explicit
recovery protocol (`protocolFamily: EXPLICIT_RECOVERY`). That Restate runs one
exclusive invocation per key at a time, and shared ones beside it, is A-1.
An entry's SDK options resolve as the SDK resolves a handler's: `serde`,
`asTerminalError`, `explicitCancellation` and `inactivityTimeout` are the
handler's, else its object's, else the endpoint's default service options';
`input` and `output` are the handler's, else that `serde`, else JSON; `hooks`
are the object's (else the endpoint's default), then the handler's. That `serde` is also
what a typed client's calls and sends (`ctx.rpc`, `ctx.send`, `tx.send`) use
for a handler whose definition declares none. Each hook's `handler`
interceptor wraps each attempt (the input's decoding, the function, the
output's encoding), the first outermost; it and its `next()` reject with
what ended the attempt once it ends; no `run` interceptor is called (there is
no `ctx.run`). `state`, `enableLazyState` and `onJournalMismatchErrors` are
refused with an `Error`: in a handler's options or the object's when the
object is defined, in the endpoint's default service options when an
endpoint that binds a session object hands out its request handler. Source:
`packages/sessions/src/object.ts` `handlerOf`, `handlerEntry`,
`refuseOptions`; `packages/sessions/src/handler.ts` `intercepted`;
`packages/sessions/src/calls.ts` `rpcOf`;
`packages/sessions/src/endpoint.ts` `manifestV6`,
`refuseWhatTheVmCannotServe`.

**S-5.** A view's context has `key`, `request`, `db` (`query`, `get`,
`values`), `rpc` and `cancel`, and nothing else: no `send`, `working`,
`stoppable`, `suspendable`, `span`, `execute` or `transaction`. Its session
runs `PRAGMA query_only = 1`, and the addon opens it as a reader, which
refuses a write too: a writing statement through `query` fails with an
`SqlError` (either alone refuses it), which reaches the view as a
`TerminalError` (S-34). Schema steps a view applies stay in its session and
are never stored. Of the protocol's provisional additions, a view's context
reads its invocation state, and the state's writes (`set`, `clear`,
`clearAll`) and `sendSignal` throw a `TerminalError` from it, before anything
is sent. Source: `packages/sessions/src/object.ts` `contextOf`,
`readerOf`, `refusedInView`; `packages/sessions/src/session.ts` `Attempt.start`;
`packages/sessions/src/schema.ts` `apply`. Stated inexactly: see
[section 7](#rules-this-document-states-inexactly).

**S-6.** A view reads one snapshot: the database head its session opens. The
open reads the preloaded head (`sqlOptions`), which comes with the attempt's
start, so the snapshot is the head as of the invocation's start (A-12). A
view that reads after the handlers made further checkpoints since that head
fails with "is gone", a storage error, which is retried. Not observed by a
test: the "is gone" failure itself, and the exact count, which shared-core sets
at the owner's second checkpoint (no test holds a view open across the owner's
checkpoints on a server). Source: `packages/sessions/src/object.ts`
`sqlOptions`. Read: `restate-sdk-shared-core@bfa0347` `src/state/tail.rs`
`is gone`; `restate-sdk-shared-core@bfa0347` `src/state/store.rs` `due`.

**S-7.** An exclusive attempt opens the object's database as it starts, before
the function uses it. A view, and a database from `database(ctx.db, name)`,
open on their first call. The open makes no sends: a commit's sends are made
with it (S-31). Source: `packages/sessions/src/session.ts` `Attempt.openNow`,
`Attempt.start`.

### Keep-alive

**S-8.** The keep-alive count (`Stop.alive`) is the number of open scopes
(`ctx.working`, `ctx.stoppable`, `openScope`) that no `ctx.suspendable` pauses,
plus the number of database calls on the VM that wait for the addon to answer
asynchronously (an open, a statement, a commit). A database call answered
synchronously from cached pages does not count. Not observed by a test: that
a database call waiting on Restate counts (the unit tests count scopes; no test
holds a database call waiting on a server). Source:
`packages/sessions/src/stop.ts` `Stop.open`, `Stop.keepAlive`, `Scope.pause`;
`packages/sessions/src/database.ts` `Boundary.alive`, `Boundary.aliveNow`.

**S-9.** The heartbeat interval is `RESTATE_SESSIONS_HEARTBEAT` in
milliseconds if it is a positive number; else a third of the handler's
`inactivityTimeout`, else of its object's, else of the endpoint's default
service options', else of a minute (20 s); never more than a timer holds
(2^31−1 ms), so a longer one beats at that interval. It is worked out once,
when the attempt starts. A timeout set only on the server or through the
admin API is not seen. While the count is above 0, the driver writes a heartbeat whenever the
attempt has written nothing for a whole interval. When the count goes from 0
to 1, it writes one at once if the attempt has been silent for an interval
already, and otherwise waits a whole interval if the timer is not armed. So
while the count is above 0, the attempt is never silent for twice the
interval. Any output counts as not silent. Not observed by a test: when each
beat is written on a server (the tests show the interval worked out, the first
beat after a whole interval on the test's VM, and work kept alive past the
inactivity timeout on a server). Source:
`packages/sessions/src/driver.ts` `heartbeatMs`, `AttemptDriver.startHeartbeats`,
`AttemptDriver.beat`, `AttemptDriver.flush`; `packages/sessions/src/object.ts`
`handlerOf`.

**S-10.** While the count is 0, the attempt writes nothing of its own accord:
a pending `ctx.rpc`, a timer, a promise or JavaScript work does not keep it
alive. Source: `packages/sessions/src/driver.ts` `AttemptDriver.beat`.

**S-11.** When Restate closes the request stream while the function runs (a
shutdown, A-4), the VM writes `ShutdownMessage` at once, with the number of
notifications the driver had taken, and then nothing more; an atomic group
still open is dropped. The message names no result and no cancel signal:
Restate decides what follows. With a result of the attempt outstanding (a
call's answer, awaited or not; a signal it reads) it suspends the invocation
(A-6); with none it starts the next attempt at once (A-14). Source:
`packages/sessions/src/driver.ts` `AttemptDriver.tick`. Read:
`restate-sdk-shared-core@bfa0347` `src/explicit_recovery/vm/transitions/terminal.rs`
`HitShutdown`.

**S-12.** An attempt ends at a shutdown (with `AttemptShutDown`), at a VM
failure (with `AttemptFailed`, also right after a retryable error was written,
S-33), or once the VM has closed after the function's value or terminal error
was written (with `AttemptShutDown`). At the end a handler observes, in this
order: the stop signal aborting with that error (unless it aborted already),
then `request.attemptCompletedSignal` aborting with it, then every pending
`ctx.rpc` result rejecting with it (the rejections are issued first, but abort
listeners run at once and rejection handlers in a later microtask). The call,
both signals and the end share the one error. Heartbeats stop and the
database's waits in the addon fail too, in an order no test observes. The
response ends once the VM has written its last message and Restate has closed
its side of the stream (A-5), whether or not the function has settled: the
next attempt can run while the function of the last one still does. On a
SIGTERM it ends at once, after an unasked `ShutdownMessage`, and the process
logs one line, with how many attempts it ended, through the logger of the
first endpoint that served a session object; and if Restate never closes,
`CLOSE_TIMEOUT_MS` after the function settled. Not observed by a test: the
close timeout, and the end after a VM failure. Source:
`packages/sessions/src/driver.ts` `AttemptDriver.end`,
`AttemptDriver.whenClosable`, `AttemptDriver.goAway`;
`packages/sessions/src/handler.ts` `serveSession`;
`packages/sessions/src/endpoint.ts` `onSigterm`.

**S-13.** The function keeps running after its attempt ended, until it
settles, and nothing it does reaches Restate: `ctx.rpc` rejects with the end's
error; `ctx.send` and `ctx.cancel` are dropped without an error; its return
value or error writes nothing, and its error is not logged as a failed
attempt: an attempt that suspends logs nothing, also when the function (or pi
under it, whose storage then fails) throws an error of its own. (An attempt
Restate ended with nothing keeping it alive logs S-40's line as it ends,
whatever the function does after.) Nothing it does on its database is stored
either (S-14). Source: `packages/sessions/src/driver.ts`
`AttemptDriver.call`, `AttemptDriver.send`, `AttemptDriver.tell`,
`AttemptDriver.fail`; `packages/sessions/src/handler.ts` `endWith`.

**S-14.** The attempt's end closes its database sessions: in JavaScript at
once, from the moment the end begins (`Stop.over`, set before the stop
signal's listeners run, S-12), so that no `ctx.db` call made afterwards
reaches the addon, which closes the session itself later, on its own
threads, once `attemptCompletedSignal` aborts. A `ctx.db` call already
waiting on Restate rejects with `AttemptShutDown`, or with the plain "the
database is closed" if the session's close reaches it first: either may
reach such a call (see section 7). Read, not observed for such a call: the
VM's own error for the end, a plain `Error` "(599) The attempt was shut
down: …", when the VM refuses a read of the store before the addon fails its
waits; and a `TerminalError` "the database is closed" when the close stops a
statement while the session still reads as usable (an SQL error). The
commit of a transaction that writes nothing and sends, waiting on its sends'
group as the attempt ends, rejects with `AttemptShutDown`: that group waits
after the database's commit, so the session is usable until the close
reaches it, and the commit of a transaction that sends is read as the
attempt's end whatever the session says. A call made afterwards (a
statement or a transaction, on the object's database or on one beside it, in
a handler or a view) does not run, whether it is made in an abort listener
of the stop signal or of `attemptCompletedSignal`, or later: the first on a
session open or opening as the attempt ended rejects with a plain `Error`
("the database is closed"), not `AttemptShutDown`, and retires the session;
the next, which would open a new session, rejects with the end's error
(S-12: `AttemptShutDown` at a shutdown) and opens none. In a transaction
body that outlives the end, a statement the body makes afterwards does not
run either (it rejects with "the database is closed"), and the transaction
does not commit: it rejects with that error, and is neither committed nor
rolled back by the addon (the session's close drops it). A session whose
open is in progress as the attempt ends does not go on opening (`PRAGMA
query_only`, the schema): its calls reject with the end's error. Nothing such
a call would write is stored, and a session the end closed is not saved when
the function settles, wherever the end falls as it settles. What a call
already handed to the session (a statement running as the attempt ends)
gets stays as said above. Not observed by a test: a read already waiting on
Restate as the attempt ends (no test holds one there on a server). Source:
`packages/sessions/src/session.ts` `Session.refuse`, `Session.closed`,
`Attempt.call`, `Attempt.callNow`, `Attempt.transaction`, `Attempt.start`,
`Attempt.close`, `forBody`; `packages/sessions/src/stop.ts` `Stop.over`;
`packages/sessions/src/database.ts` `Connection.run`, `Sql.failure`,
`stateWaitFailure`; `packages/sessions/native/src/node.rs` `Database.commit`.
Read: `restate-sdk-shared-core@bfa0347` `src/sql/mod.rs` `CLOSED`;
`restate-sdk-shared-core@bfa0347` `src/explicit_recovery/vm/errors.rs`
`attempt_shut_down`.

### The stop signal

**S-15.** The stop signal aborts once: with a `CancelledError` at the
cancellation (also with `explicitCancellation`), or with the end's error at
the attempt's end (S-12), whichever comes first. A scope's signal follows it
while the scope is open. A scope opened after it aborted gets a signal that is
already aborted, with the same reason. A released scope's signal does not
abort afterwards. After a cancellation, only `attemptCompletedSignal` tells the
attempt's end. Source: `packages/sessions/src/stop.ts` `Stop.cancel`,
`Stop.end`, `Scope.signal`, `Scope.release`.

### Cancellation

**S-16.** The driver learns of a cancellation at a tick: from the cancel
signal, the notification of the reserved handle 1, or, for a cancellation
that came before this attempt, from the attempt's start (the VM's cancelled
flag). It handles one cancellation per attempt. Source:
`packages/sessions/src/driver.ts` `AttemptDriver.tick`,
`AttemptDriver.cancelled`. Read: `restate-sdk-shared-core@bfa0347` `src/lib.rs`
`CANCEL_NOTIFICATION_HANDLE`; `restate-sdk-shared-core@bfa0347`
`src/explicit_recovery/vm/mod.rs` `is_cancelled`.

**S-17.** With `explicitCancellation: true` (S-4), a cancellation
only aborts the stop signal: nothing rejects, no call is cancelled, nothing is
owed, and the function's own outcome ends the invocation. Source:
`packages/sessions/src/driver.ts` `AttemptDriver.cancelled`;
`packages/sessions/src/stop.ts` `Stop.cancel`.

**S-18.** Without it, at a cancellation: every pending wait on Restate for
another's result (a `ctx.rpc` result; a signal read of the `internal` entry)
rejects with a `CancelledError`, while a call's invocation id still settles,
and the session's own waits (S-20) wait on; the calls of S-23 are cancelled;
the cancellation becomes
_delivered_ if a wait was rejected or a stoppable scope (`ctx.stoppable`,
`openScope`, paused or not) is open, and _owed_ otherwise. Source:
`packages/sessions/src/driver.ts` `AttemptDriver.cancelled`;
`packages/sessions/src/stop.ts` `Stop.cancel`.

**S-19.** An owed cancellation is delivered by the first of: the function's
next `ctx.db` call (on `ctx.db` or a `database(ctx.db, name)`: a statement, a
transaction, a schema ensure), which rejects with a `CancelledError` before it
issues anything; its next `ctx.rpc` or signal read (S-18), which rejects with
a `CancelledError` and is not made; the next stoppable scope to
open (`ctx.stoppable`, `openScope`), whose signal is aborted from the start.
Source: `packages/sessions/src/session.ts` `Attempt.asked`,
`Attempt.askedNow`; `packages/sessions/src/driver.ts` `AttemptDriver.call`,
`AttemptDriver.issue`; `packages/sessions/src/stop.ts` `Stop.open`.

**S-20.** A cancellation never fails `ctx.send`, `ctx.cancel`, `tx.send`, a
`ctx.db` call already under way (a transaction already begun commits), or the
session's own work: its open, the object's schema, the save at the end, and
the invocation-state reads (`get`, `keys`) and flush of the `internal` entry,
which an owed cancellation does not refuse and a cancellation does not reject
while they wait (they leave it owed). A
transaction body that awaits a `ctx.rpc` the cancellation rejects fails and
rolls back unless it catches the error. Not observed by a test: a `ctx.db`
call under way as the cancellation arrives (a window no test holds open on a
server, A-44). Source:
`packages/sessions/src/driver.ts` `AttemptDriver.send`,
`AttemptDriver.cancelled`, `AttemptDriver.ask`; `packages/sessions/src/session.ts` `Attempt.asked`,
`Attempt.start`, `Attempt.close`.

**S-21.** A cancellation still owed when the attempt ends is dropped. The next
attempt learns of it from its start (S-16) before the function starts, and
starts with it owed. Not observed by a test: that an owed cancellation is not
delivered once the attempt has ended. Source: `packages/sessions/src/stop.ts` `Stop.end`;
`packages/sessions/src/driver.ts` `AttemptDriver.tick`.

**S-22.** Once a cancellation has been delivered, by any path, a function that
rejects ends the invocation with a `CancelledError` (code 409), whatever it
threw; a function that returns answers the invocation with its value. This is
decided when the function settles. The save that follows can still fail the
attempt (S-35). Not observed by a test on a server: a function that failed
before the cancellation arrived (the unit test shows an owed cancellation
leaves the function's own error). Source: `packages/sessions/src/object.ts` `withAttempt`. Read:
`@restatedev/restate-sdk@1.18.2` `dist/types/errors.js` `CancelledError`.

**S-23.** The calls a cancellation cancels are the `ctx.rpc` calls this attempt
made whose result had not arrived when the driver noticed the cancellation,
awaited or not. Each is cancelled by its invocation id; a call whose id has not
arrived is waited for. Calls made after that moment, calls of earlier attempts
and sends are not cancelled. If the attempt ends before a cancellation is
issued, it is dropped. Not observable here: the driver writes the function's
end only after these cancellations are issued (`serveSession` awaits them),
but no test tells that order from the other. Not observed by a test: a call
whose id had not arrived when the cancellation came (the id comes in the same
tick on a server), and that a call whose result had arrived is not cancelled
(a cancellation of an ended invocation changes nothing at Restate, A-8). Source:
`packages/sessions/src/driver.ts` `AttemptDriver.cancelPreviousCalls`;
`packages/sessions/src/handler.ts` `serveSession`.

**S-24.** A suspended invocation whose attempt had not learned of a
cancellation is woken by one (A-6): its next attempt starts with the
cancellation owed (S-21). The call it was suspended on is not cancelled
(S-23). An invocation suspended by an attempt that had learned of the
cancellation stays suspended until a result its attempt waited for arrives.
Source: `packages/sessions/src/driver.ts` `AttemptDriver.tick`. Read:
`restate-sdk-shared-core@bfa0347` `src/explicit_recovery/vm/transitions/terminal.rs`
`HitShutdown`.

### Suspension

**S-25.** An invocation suspends only if the keep-alive count stays 0 for
Restate's whole inactivity timeout, so that the attempt writes nothing (A-4),
and a result of the attempt is outstanding then (S-11). The count is 0 only
while every open scope is closed or paused and no database call waits; a
pinned scope is never paused. With no result outstanding, the next attempt
starts at once instead. Source: `packages/sessions/src/stop.ts`
`Stop.suspendable`, `Scope.pausable`; `packages/sessions/src/driver.ts`
`AttemptDriver.beat`.

**S-26.** `ctx.suspendable(fn)` pauses, until `fn` settles, every open scope of
the attempt that encloses the call and is not pinned. Enclosing scopes are the
scope the async context carries and its parents, and the scopes a registered
locator (`locateScopes`) returns and their parents. A scope opened by
`openScope` is in no async context: only a locator finds it. Not paused: scopes
opened inside `fn`, pinned scopes, the database's keep-alive. Outside any
scope found, `fn` just runs. A scope paused by several calls counts again when
the last settles. A paused stoppable scope still delivers a cancellation and
gets the signal. Not observed by a test on a server: two `ctx.suspendable` in
one scope, a database call inside `fn`, and the cancellation of a paused scope
(the unit tests of `Stop` count the pauses).
Source: `packages/sessions/src/stop.ts` `Stop.suspendable`,
`Stop.#enclosing`, `Scope.pause`, `Scope.resume`, `locateScopes`;
`packages/sessions/src/object.ts` `openScope`.

**S-27.** A wait on Restate (a `ctx.rpc`) made while the count is above 0 keeps
the attempt alive through heartbeats for as long as it takes: the invocation
does not suspend, and holds its process. Made while the count is 0, the attempt
is shut down after the inactivity timeout and the invocation suspends on it
(S-25). Source: `packages/sessions/src/driver.ts` `AttemptDriver.beat`.

**S-28.** After a suspension, the next attempt runs from the first line (S-1)
when a result its attempt waited for arrives (a call's answer, a signal) or
the invocation is cancelled (S-24, A-6). Everything before the wait runs
again. A `ctx.rpc` without an idempotency key starts a new invocation; with
one, it reaches the earlier invocation and gets its result (A-9), unless it
calls a workflow's `run`, which then fails (A-9). Source:
`packages/sessions/src/handler.ts` `serveSession`.

### Calls and sends across attempts

**S-29.** `ctx.rpc` passes its `idempotencyKey` unchanged to the VM's call, and
makes up none. Without a key, every attempt that reaches the call makes a new
invocation. Source: `packages/sessions/src/calls.ts` `rpcOf`;
`packages/sessions/src/handler.ts` `hostOf`.

**S-30.** `ctx.send` is made at once, on every attempt that reaches it, and
returns nothing. With an idempotency key, Restate drops a repeat (A-9). After
the attempt's end it is dropped. Its delay (milliseconds or a `Duration`)
becomes a number, and the addon makes it the time to invoke at, counting a
negative one as 0 (not observed by a test). A value Restate would refuse (an empty idempotency key)
throws a `TerminalError` of code 400 at once, and nothing is sent. Source:
`packages/sessions/src/driver.ts` `AttemptDriver.send`, `AttemptDriver.act`;
`packages/sessions/native/src/vm.rs` `invoke_at`.

**S-31.** `tx.send` records a send. A transaction's commit is one atomic group
of the protocol, which carries its pages and head and, after them, its sends:
Restate applies all of it or none of it. A send keeps its own idempotency key,
if it has one, and gets none of this package's. A transaction that writes
nothing makes its sends in a group of their own, and resolves once that is
applied; that group stores nothing in the database, so every attempt that
runs the transaction sends again: the sends are made once per commit. A rollback makes none. A delayed send counts its delay from the
commit. A send Restate would refuse (an empty idempotency key) fails the
commit with a `TerminalError` (400), and the group is dropped with its rows.
Without a VM (a test's store) the sends are made through the attempt's host
right after the commit's writes. Source: `packages/sessions/src/session.ts`
`Attempt.transaction`, `Attempt.commitSends`;
`packages/sessions/src/database.ts` `OpenTransaction.commitWith`,
`Connection.transaction`; `packages/sessions/native/src/node.rs`
`Database.commit`.

**S-32.** A commit's sends are made with it (S-31), so nothing is left to make
after a crash, and no attempt makes the sends of another. `tx.send` throws a
`TerminalError` in a view, in a database from `database()`, and after the body
settled. Source: `packages/sessions/src/session.ts` `refusedSend`, `Sends`.

### How an attempt ends

**S-33.** The function's outcome ends the attempt this way: a value answers the
invocation; `AttemptShutDown` or `AttemptFailed` writes nothing more; for any
other error that is not a `TerminalError`, what the `asTerminalError` option
(S-4) returns, if anything, takes its place, as in the SDK; a `TerminalError`
(a `CancelledError` included) ends
the invocation with its code (an integer 0 to 65535, else 500), message and
metadata; any other error fails the attempt with its message, stack and
`retryAfter` (milliseconds or a `Duration`, rounded to whole milliseconds)
as the retry delay, and Restate retries (A-3). Source:
`packages/sessions/src/handler.ts` `endWith`; `packages/sessions/src/driver.ts`
`AttemptDriver.endFailure`, `AttemptDriver.fail`.

**S-34.** A `ctx.db` call that fails with an `SqlError` (SQL the engine
rejects, a parameter that cannot bind, a call refused such as `ctx.db` inside a
transaction body, a `COMMIT` in a body, a transaction left open, a column name
twice) rejects with a `TerminalError` whose `cause` is the `SqlError`. A commit
whose send Restate would refuse rejects with a `TerminalError` of code 400
(S-31); only the commit of a transaction that sends is read so, so an SQL
error that reads the same (a trigger's `RAISE`) stays an `SqlError`. A storage error rejects unchanged and is retryable. Neither the
package's entry nor its `internal` entry exports `SqlError`. Source:
`packages/sessions/src/session.ts` `handlerError`;
`packages/sessions/src/database.ts` `Sql.failure`, `SqlError`.

**S-35.** After the function settles, the databases from `database()` end
and the object's database is saved. The code ends the others first
(`Attempt.end`); no test observes the order. The function's error wins over a
failed save. A failed save fails a function that
returned; so does a failed end of another database. From the moment the
function settles, `database()` throws, so no database opens that nothing
would end. Source: `packages/sessions/src/session.ts` `Attempt.end`,
`Attempt.endSession`, `Attempt.database`.

**S-36.** `ctx.cancel(id)` issues the cancellation at once, with the id as
given, and returns nothing; after the attempt's end it is dropped. An id that
is not an invocation id in Restate's format (`order-7`, `inv_garbage`, the
empty string) throws a `TerminalError` of code 400 at once, as the VM checks
it, and nothing is sent. Source: `packages/sessions/src/object.ts`
`contextOf`; `packages/sessions/src/driver.ts` `AttemptDriver.cancel`,
`AttemptDriver.tell`. Read: `restate-sdk-shared-core@bfa0347`
`src/explicit_recovery/mod.rs` `cmd_cancel_invocation`.

**S-37.** `ctx.db` runs its calls one at a time in call order, also when they
are awaited together. A transaction holds the database until it ends; a
`ctx.db` call from inside its body is refused (S-34). A call made from work
started before the transaction, which the body then awaits, is not refused,
and the two wait for each other forever. Source:
`packages/sessions/src/database.ts` `Connection.serial`, `Connection.running`.

**S-38.** An invocation whose content type is not that of the explicit
recovery protocol, version 1 (another protocol family, or another version),
is answered 415 and never runs. Discovery is answered with manifest v6, which
declares the session objects' handlers on the explicit recovery protocol with
its version range, and keeps the SDK's protocol range for its own services;
an endpoint that would serve session objects over request/response is
refused. Input that cannot be deserialized ends the invocation with a
`TerminalError` of code 400. A path is routed as the SDK routes it, in its
order: a serde preview, then an invocation (`…/invoke/<service>/<handler>`),
then discovery (a path whose last fragment is `discover`); so a handler named
`discover` is invoked. Source: `packages/sessions/src/handler.ts`
`serveSession`; `packages/sessions/src/vm.ts` `refusedStatus`;
`packages/sessions/src/endpoint.ts` `manifestV6`, `routeOf`.

**S-40.** A handler's attempt (not a view's, which has no scope to keep it
alive) logs one warning as it ends, through the endpoint's logger, with its
invocation: "Restate ended the attempt after hearing nothing from it for its
inactivity timeout, and runs the handler again from its first line: nothing
kept the attempt alive. Work of the handler's own (a timer, a fetch) keeps it
alive in ctx.working or ctx.stoppable; a wait on Restate inside them goes in
ctx.suspendable". It does when all of these hold as the attempt ends:
Restate closed the request body, and the body ended rather than broke off
(an admin kill or pause breaks it off); the process did not end the attempt
(a SIGTERM, `goAway`); the attempt had written no end of its own (a value, a
terminal error, a retryable failure); it knew of no cancellation, and no
input had reached the VM unread when the body closed (the VM answers the
shutdown first, so a cancel signal in that input is never taken); the
keep-alive count was 0 (S-8); and no action's result was outstanding, a
call's answer included, awaited or not, nor a signal read (so the shutdown is
no suspension, S-11). Restate then starts the next attempt at once (A-14),
whose own end is judged the same way. The line is all: nothing is thrown,
written or sent, and neither the function nor the heartbeats see a
difference. What it can get wrong: the process knows neither why Restate
closed the body nor the inactivity timeout set on the server, so a body
Restate closed cleanly for another reason while the attempt idled would log
it too (none is known: a kill and a pause break the body off, a cancellation
reaches the attempt first, a suspension leaves a result outstanding). It
stays silent where Restate does restart: when a result had arrived that the
driver had not yet taken, when a scope was open but its heartbeats were too
slow for the server's timeout (S-9), and when the attempt knew of a
cancellation (an invocation cancelled while its handler waits so is
restarted, and its next attempt starts with the cancellation owed). Not
observed by a test: a result that had arrived but was not taken, a scope with
too slow heartbeats. Source: `packages/sessions/src/driver.ts`
`AttemptDriver.end`, `AttemptDriver.endedUnkept`;
`packages/sessions/src/handler.ts` `serveSession`, `UNKEPT`.

### Spans

**S-39.** `ctx.span(name, fn)` runs `fn` inside a span `name` of the attempt's
record, which Restate's UI shows; on an attempt not served by Restate (a
test's) it just runs `fn`. The span ends with `fn`: with its failure if `fn`
throws. The actions made in its async context are nested under it (calls,
sends, cancels, the spans it opens), and so are the commits of statements and
transactions (`execute`, `query`, `get`, `values`, `transaction`) on `ctx.db`
and on a database from `database(ctx.db, name)`, each under the span open
where the call was made, also when the commit lands after the span ended. A
call commits once, at its end: a text of several statements outside a
transaction is one commit. A database call opens no span of its own. The
commit of the object's schema steps, made as the attempt opens the database,
is under no span; a read commits nothing. Not observed by a test: sends and
cancels under a span. Source: `packages/sessions/src/driver.ts`
`AttemptDriver.inSpan`, `AttemptDriver.optionsOf`;
`packages/sessions/src/session.ts` `Attempt` (its `ctx.db`),
`Attempt.commitSends`; `packages/sessions/native/src/node.rs`
`Database.query_columns`, `Database.commit`.

## 3. Turn

### The factory

**T-1.** A factory (`withPi`, `withLangGraph`, `withOpenCode`) is configured
once and returns a function of `(ctx, closure)`. Each call of it hands the
closure fresh objects that end with the closure. pi's `tools(ctx)` and
OpenCode's `plugins(ctx)` are called once per call, before the closure runs,
also when the closure only reads; LangGraph's `app` is called on first use
(T-19). Source: `packages/agents/src/pi/factory.ts` `withPi`;
`packages/agents/src/langgraph/factory.ts` `withLangGraph`;
`packages/agents/src/opencode/factory.ts` `withOpenCode`.

**T-2.** A turn is one `ask(message, options)`. It stores the message under
its request id, `options.requestId` as it is, by default `ctx.request.id`
(pi's `requestId`, LangGraph's `HumanMessage.id`, OpenCode's message id `msg_`

- the id), waits for the run of that message to end, and returns the answer's
  text. A retry finds the message by that id and waits for the same run instead
  of storing it again (T-11, T-12, T-21, T-29). pi refuses an id that is empty or holds a lone surrogate or NUL: `ask`
  rejects with pi's `StorageRequestError`, a plain `Error`, without storing its
  message, and a later `ask` in the closure is answered. OpenCode takes any
  message id that starts with `msg_`, so any request id. Source:
  `packages/agents/src/pi/factory.ts` `withPi`;
  `packages/agents/src/langgraph/factory.ts` `withLangGraph`;
  `packages/agents/src/opencode/factory.ts` `withOpenCode`. Read:
  `@earendil-works/pi-durable@1.8.0` `dist/session/session.js`
  `checkReadIdentity`; `@earendil-works/pi-durable@1.8.0` `dist/ids.js`
  `identityProblem`.

**T-3.** `ask` checks nothing of its own, neither the id nor how often it is
used; what one id is follows the framework. In pi, one request id is one
submission, as pi keeps them (A-15). In one
attempt, a second `ask` under an id the conversation holds (the default id
twice, in one closure or in closures of any factories, or one explicit id
twice) returns the first's answer, or rejects with the first's
`unanswered: …` error when the first's run did not end `done`, and stores
nothing: to ask again in one invocation, pass another `requestId`. Across
attempts the same id is the retry (T-12). Across invocations, an id the
conversation holds returns that submission's answer without a model request,
whichever invocation made it; when that invocation ended while the id's run
was in flight, `abortLeft` aborted the run (T-16), and `ask` under the id
rejects with `unanswered: aborted`. An id that differs between attempts (a
random one made in the handler) is not found by the retry: the retry keeps
the earlier attempt's run (T-16) and submits the message again, queued
behind it, so one message makes two turns, and a tool the run calls runs in
each. Use an id that is the same on every attempt (the invocation id, or one
made from it or from the handler's input).

Asks under different ids in one closure are answered one after the other,
also when made at once: pi queues an input while its conversation runs, and
by default (`settings.followUpMode: 'one-at-a-time'`) places one queued
input per run. With `followUpMode: 'all'`, the inputs queued while a run is
in flight share the next run, and each of their `ask`s returns that run's
answer (three made at once: the first runs alone, the other two together).
When the run of the first of asks made at once ends unanswered, pi keeps
the inputs queued behind it (its default `settings.afterFailedRun:
'keep'`) and starts nothing: the second `ask` does not settle. A retry finds
both ids as they were: the first rejects again, the second waits again.
Under `Promise.all` the closure fails with the first's error; with
`Promise.allSettled`, or the first's rejection caught while the second is
awaited, the invocation waits for the second, and with no scope open each
attempt is shut down at Restate's inactivity timeout and run again (not
observed by a test), while the key's later invocations wait behind it, until
it is cancelled or killed. Once it has ended, the next invocation on the key
aborts the queued input as left by another (T-16): it settles unanswered,
and its message is never stored. With
`afterFailedRun: 'withdraw'` the queued asks reject with
`unanswered: run_failed`. When an ask may fail, make the asks one after the
other.

Two closures at once on a key's storage (of one factory or of two) are not
supported: pi has one Harness per storage, and each closure opens its own.
When both Harnesses open before either writes, pi refuses the second's first
commit with a plain `Error` (`ID <n> already belongs to …`), which Restate
retries; a retry that starts after the first closure's ask has ended answers
both. Not observed by a test, read in pi: a second closure that opens while
the first's run is in flight puts that run's running tasks back to pending
and can run them again in its own Harness (a second model request, or a tool
call not declared replay-safe ending "interrupted", in one attempt), and its
`abortLeft`, if it reads the writer row before the first closure's commit
recorded it, aborts this invocation's own run. Await each closure before
starting the next. Source: `packages/agents/src/pi/factory.ts` `withPi`. Read:
`@earendil-works/pi-durable@1.8.0` `dist/harness/submissions.js`
`admitSubmission`; `@earendil-works/pi-durable@1.8.0`
`dist/storage/sqlite/commit.js` (the id check of a commit);
`@earendil-works/pi-durable@1.8.0` `dist/harness/generation.js`
`endFailedRun`; `@earendil-works/pi-durable@1.8.0` `dist/harness/inbox.js`
`applyBoundary`; `@earendil-works/pi-durable@1.8.0`
`dist/harness/scheduler.js` `open` (running tasks back to pending).

In LangGraph, `ask` finds an id the thread holds (T-21). In one attempt, a
second `ask` under it (the default id twice, in one closure or in closures of
two factories, or one explicit id twice) returns the answer of that
message's run and stores nothing; to ask again in one invocation, pass
another `requestId`. Across attempts the same id is the retry (T-21, T-22).
Across invocations, an id the thread holds returns the answer of that
message's run, whichever invocation asked it; when it is the thread's last
human message and its run has pending tasks (its invocation was killed, or
cancelled while the run was out), `ask` under it resumes the run, as
LangGraph resumes a thread, and a cut-off tool call runs again under its
call id, in the new invocation: a key built from the session's key and the
call id reaches the callee invocation the first made, one built from the
invocation id does not (U-5). Once
another message followed it, `ask` under the id returns the last message
before that one, which is no answer (T-21). An id that differs between
attempts (a random one) is not found by the retry: it puts the message in
again, after the answers of T-26 to the cut-off run's open calls, whose
pending tasks the new input discards (A-22), so one message makes two turns,
and a tool the model calls runs in each. Asks made at once on one thread
(`Promise.all`) are two runs from the same checkpoint, as two `invoke`s of a
thread are on any host: each returns its own run's answer, and the thread
keeps the run whose steps were stored last; the other's message and answer
are not in its history (observed with two asks under different ids). Source:
`packages/agents/src/langgraph/factory.ts` `withLangGraph`, `answerAt`.

In OpenCode, `ask` finds an id whose message the session holds (T-29). In one
attempt, a second `ask` under it (the default id twice, in one closure or in
closures of two factories, or one explicit id twice) waits for that message's
turn and returns its answer, and submits nothing; to ask again in one
invocation, pass another `requestId`. Across attempts the same id is the
retry (T-32). Across invocations, an id the session holds returns the answer
of that message's turn, whichever invocation asked it. After an `ask` that
failed before it submitted (a failed read), an `ask` under the same id
submits. Asks under different ids made at once are prompts queued in one
session: OpenCode answers them in turn, in one drain. Source:
`packages/agents/src/opencode/factory.ts` `withOpenCode`.

**T-4.** After the closure has settled, `ask`, `messages`, pi's `harness` and
OpenCode's `host` reject with a plain `Error`, and LangGraph's `app` and
`config` getters throw one. pi's `registry` and OpenCode's `plugins` stay
writable, with no effect. Source: `packages/agents/src/pi/factory.ts` `withPi`;
`packages/agents/src/langgraph/factory.ts` `withLangGraph`;
`packages/agents/src/opencode/factory.ts` `withOpenCode` (each closure's `live`). Stated inexactly: see [section 7](#rules-this-document-states-inexactly).

**T-5.** When the closure settles, what it opened is closed: pi's writing
Harness; OpenCode's writing host, after the spans still open are ended
(T-41); LangGraph releases the scopes its callbacks hold open and ends the
spans still open (T-40), and opens nothing more. If the closure threw, a failing close is ignored and
the closure's error is rethrown. If it returned, a failing close rejects the
invocation's function with the close's error. Source:
`packages/agents/src/pi/factory.ts` `withPi`; `packages/agents/src/langgraph/factory.ts`
`withLangGraph`; `packages/agents/src/langgraph/keepalive.ts` `KeepRunAlive.releaseAll`;
`packages/agents/src/opencode/factory.ts` `withOpenCode`; `packages/agents/src/opencode/spans.ts` `spansOf`.

**T-6.** `messages()` returns the conversation's stored messages, and `[]` for
a key never written. It submits, asks and resumes nothing. When this closure
has already opened the framework for writing, it reads through that. It can
write. Opening pi's storage runs its migrations in a transaction, every
time: on a key whose tables are missing, `messages()` commits them (tables
`restate_pi_*`); on tables that are there it changes nothing and commits
nothing, unless an earlier closure of the attempt opened pi for writing, its
`abortLeft` found another writer or none, and nothing has written pi since:
then that transaction records the writer row (T-16), a commit. LangGraph's
`messages()` in a handler stores the checkpointer's schema (tables
`restate_langgraph_*`) on a key that lacks it, and in a view writes nothing.
OpenCode's boots a host, which migrates the database `opencode` on a key
never written, and, at every boot, writes a lease row of OpenCode's in its
table `kv`, deleted as the host closes: two commits that change no message
(T-35).
Read, not tested (no database of an older pi version is at hand): on tables
an older version left, the same opening migrates them. Source:
`packages/agents/src/pi/factory.ts` `rootMessages`; `packages/agents/src/langgraph/factory.ts`
`withLangGraph`; `packages/agents/src/opencode/factory.ts` `sessionMessages`. Read:
`@earendil-works/pi-durable@1.8.0` `dist/storage/sqlite/storage.js`
`applySqliteMigrationsForSchema`; `@earendil-works/chord@1.8.0`
`dist/sqlite/migrations.js` `applySqliteMigrations`.

**T-7.** `withPi` and `withOpenCode` take a handler's context only;
`withLangGraph` takes a handler's or a view's, and a view's closure gets no
`ask` (T-21). OpenCode in a view fails at `database()` with a `TerminalError`.
Source: `packages/agents/src/pi/factory.ts` `withPi`;
`packages/agents/src/langgraph/factory.ts` `withLangGraph`;
`packages/agents/src/opencode/factory.ts` `withOpenCode`; `packages/sessions/src/session.ts` `database`.

**T-8.** Turns of different invocations on one key run one after another, in
the order Restate runs the invocations (S-4, A-1). What a turn finds of an
earlier one is the stored conversation, as the framework left it (T-16,
T-26, T-34). Source: `packages/sessions/src/object.ts` `handlerOf`.

**T-9.** Each integration owns these names in the key's databases. pi: the
root conversation; message id pi's `requestId` = `options.requestId`, by
default `ctx.request.id`; stored in `ctx.db`, tables `restate_pi_*` (pi's)
and `restate_withpi_writer` (one row: the invocation that last wrote pi's
storage after `abortLeft`, T-16), and the tools of the option in the
extension `withPi.tools`. LangGraph: the thread `thread`, default `main`;
message id `HumanMessage.id` = `options.requestId`, by default
`ctx.request.id`; stored in `ctx.db`, tables `restate_langgraph_*`, schema
`restate_langgraph`. OpenCode: the session `session`, default `ses_main`;
message id `msg_` + `options.requestId` as it is, by default
`ctx.request.id`; stored in the key's database `opencode`, beside `ctx.db`
(the same name as at its removal: nothing was released under another).
Source: `packages/agents/src/pi/factory.ts` `TOOLS`;
`packages/agents/src/pi/storage.ts` `PREFIX`, `WRITER`;
`packages/agents/src/langgraph/checkpointer.ts` `SCHEMA`; `packages/agents/src/langgraph/factory.ts` `withLangGraph`;
`packages/agents/src/opencode/factory.ts` `DATABASE`, `withOpenCode`.

### pi

**T-10.** `harness()` opens, once per closure, pi's Harness on
`openSqlKvStorage(ctx.db)` with the options' models wrapped by `keptModels`,
the closure's registry wrapped by `keptTools`, `restartLimit: Infinity` unless
the options' `settings` give one, and the `context` option (default
`BACKGROUND_CONTEXT`). Then it runs `abortLeft` (T-16); if that fails it closes
the Harness and rejects. Source: `packages/agents/src/pi/factory.ts` `withPi`,
`kept`.

**T-11.** `ask` opens the root conversation with the `agent` option, submits
`{ type: 'input', content: message, requestId }` (`options.requestId`, by
default `ctx.request.id`), and waits for
the submission. If it settles `done`, `ask` returns the text of the
submission's answer (the assistant message of its `answer` entry, read through
pi's storage), which is not the conversation's last message when a tool round
ended the run (`terminate`). Otherwise it rejects with a `TerminalError` whose
message is `unanswered: <reason>` (pi's status when it gives no reason), and
nothing more: the caller and the invocation's failure get no provider text.
Before that it opens a span `withPi.ask` around nothing but a throw: the span
ends with the error `unanswered: <reason>: <detail>`, the detail (the
provider's error message for `model_error`) cut to 1000 characters, or
`unanswered: <reason>` when pi stored none. On a server the span is two
actions of the attempt (its start and its end), no commit; an answered turn
opens none (its model requests and tool calls are spans of their own, T-39). The `agent` option takes effect only when this `ask` creates the
root conversation, on a key's first turn: pi keeps a conversation's agent,
and a factory whose `agent` differs changes nothing on a key that has one
(A-46). Source: `packages/agents/src/pi/factory.ts` `withPi`, `unanswered`.

**T-12.** On a retry, the submit finds the earlier submission by its request id
and writes nothing (A-15). A run that had ended is answered without a model
request. A run cut off is resumed once pi's scheduler runs again, at the
submit (A-17): the Harness counts its restart as it opens, but runs nothing
before. pi resumes every cut-off run of the conversation in the Harness
whose scheduler runs first, which need not be the closure that asks for it:
with two closures one after the other, a crash in the second's turn, and a
retry whose first closure stays open after its `ask` returned, the second's
run resumes in the first closure's Harness. Its model request is made there
and cut off again when that closure ends (the second closure requests it
once more), and its tool call runs with that closure's registry, so a tool
installed only in the second closure ends "interrupted". A first closure that
returns right after its `ask` may also have started the cut-off work before
its Harness closed: whether it did depends on when pi's scheduler runs.
Give every closure the same tools (the `tools` option), or keep an
invocation's turns in one closure. Source: `packages/agents/src/pi/factory.ts` `withPi`.

**T-13.** A model request cut off by the attempt's end (a crash or a
shutdown) is not resent as it was: pi counts it as a failed attempt of its
retry policy (`settings.retry`, by default 3 retries from a base delay of
2 s), waits the policy's delay, and requests again. Model errors and cut-offs
share that one count: the fourth failure of the request, of either kind, ends
the run unanswered, `ask` rejects with a `TerminalError` (after four cut-offs,
`unanswered: interrupted`), which Restate does not retry, and the attempt
after that asks the model nothing (A-18). So a turn whose request is cut off
four times is never answered. `restartLimit: Infinity` does not change this. A
reply pi stored is not requested again. Source: `packages/agents/src/pi/factory.ts`
`kept`.

**T-14.** A tool call cut off by the attempt's end runs again, under the same
call id, when the tool was declared `replay: 'safe'` and still is (A-16, A-32).
Otherwise pi answers the call with an error result ("interrupted and may have
partially run") and the run goes on: the model is asked with that result.
Source: `packages/agents/src/pi/tools.ts` `keptTools`. Read:
`@earendil-works/pi-durable@1.8.0` `dist/harness/tool.js` `ToolTask`.

**T-15.** A model request that fails is retried by pi inside the attempt if pi
deems the error retryable, under its retry policy; when the policy gives up,
or the error is not retryable, the run ends unanswered and `ask` rejects with
a `TerminalError`, which Restate does not retry (A-18). Source:
`packages/agents/src/pi/factory.ts` `withPi`.

**T-16.** `abortLeft(ctx, harness, context, db)` runs before the closure's
work; `db` is the database pi's storage was opened on, by default (and for
`withPi`) `ctx.db`. It reads `restate_withpi_writer` in `db`. When that names
`ctx.request.id`, every live run is this invocation's own and is kept,
whatever its request id, the retry resumes it, and nothing is recorded.
Otherwise (another invocation, or no row) it aborts the run of every
conversation that holds a live input submission with a request id, and then
the first transaction of pi on this attempt's `db` that writes records
`ctx.request.id` in the row, in that transaction. Why it holds: Restate runs
one exclusive invocation per key at a time (A-1), so every other invocation
that wrote pi on the key has ended; this invocation's own runs can only come
from an earlier attempt that got past this check and then wrote, which
recorded it; and an attempt that finds another writer has written nothing
since its check, so no live run is its own. An input without a request id,
and pi's internal writes, abort nothing. An aborted run's inputs settle
unanswered and its tasks run their abort handlers. A tool call the left run
had in flight is answered with pi's error result "Tool <name> was aborted",
which the next turn's model sees, whatever the tool did before its attempt
ended: a call it made to another service may have completed. With several such
conversations, each `abort()` is called before any is awaited, so the marks of
all of them are committed before pi's scheduler, which the first resumes,
dispatches a task: none of the left runs asks the model or calls a tool again.
Commits: pi writes only in
transactions, its migrations included, which run in one transaction at every
open of its storage and change nothing on tables that are there. So the row
rides a commit pi makes anyway, and a retry whose earlier attempt recorded it
makes the commits it would make without `abortLeft`. The one commit more: an
attempt that has recorded nothing yet (the check found another writer or
none), has written nothing since its check, and opens pi's storage again
(another closure, a `messages()`) commits the row in that opening's
migrations transaction. The row is armed by the `db` object `abortLeft` is
given: a storage opened on another object (a wrapper of `ctx.db`, or a named
database that `abortLeft` is not given) never records it, and a retry then
aborts the invocation's own runs. A table of yours named
`restate_withpi_writer` with another shape fails the check's read (no
`invocation` column) or the first writing commit after it (no `singleton`
key), and with it `harness()` and `ask`. Source:
`packages/agents/src/pi/left.ts` `abortLeft`; `packages/agents/src/pi/storage.ts`
`recordWriter`, `lastWriter`, `SqlKvDatabase.transaction`. Read:
`@earendil-works/pi-durable@1.8.0` `dist/storage/sqlite/storage.js`
`SqliteStorage.open` (migrations), `SqliteStorage.commit` (a transaction);
`dist/harness/harness.js` `ConversationImpl.abort` (resumes the scheduler,
then aborts); `dist/harness/scheduler.js` `abortConversation` (the marks'
commit queued before its first await), `#kick` (dispatch in a microtask);
`dist/session/session.js` `#enqueue` (commits in the order queued);
`@earendil-works/chord@1.8.0` `dist/sqlite/migrations.js`
`applySqliteMigrations`.

**T-17.** The `tools` option's tools are installed in the closure's registry as
one extension named `withPi.tools`. Tools installed in the closure are added; an
extension of that name installed there replaces them. Tools installed after
`harness()` opened, before `ask`, are offered to later model requests and are
found by a cut-off call too: pi runs that call again only when its scheduler
runs, at `ask`'s submit (A-17). A tool missing then ends the call with "Tool
<name> was interrupted and may have partially run", and the run goes on.
Source:
`packages/agents/src/pi/factory.ts` `withPi`; `packages/agents/src/pi/tools.ts`
`keptTools`. Read: `@earendil-works/pi-durable@1.8.0`
`dist/harness/registry.js` `install` (an extension of a known name replaces
it).

**T-18.** Without a writing Harness, `messages()` opens a read-only Harness on
`openSqlKvStorage(ctx.db)` with the options as given (models not wrapped),
reads the root conversation without creating it, and closes it before
returning. Opening the storage is the migrations' transaction of T-6, which
can commit pi's tables or the writer row (T-16); the read-only Harness
writes nothing. Source: `packages/agents/src/pi/factory.ts` `withPi`, `rootMessages`. Stated inexactly: see [section 7](#rules-this-document-states-inexactly).

**T-39.** Each model request and each tool call of a turn is a span of the
invocation (`ctx.span`), shown in Restate's UI; the spans observe only. A
model request (a request through the models `keptModels` wraps) is a span
`model <provider>/<model id>`, opened once the request is made, and also when
its method throws as it is called: the span then ends with the throw, before
the caller gets it as without the span (from a stream method a throw, the span
ended first; from a request method a rejection, as `ctx.stoppable` makes it).
It ends when its response ends (a stream's `result()`, a request's promise),
with an error when the response ended in one (`stopReason` `error` or
`aborted`: its `errorMessage`) or the request rejected (its message); either
is cut to 1000 characters. A stream's span ends sooner when its keep-alive
ends before its result settles: with the error `abandoned` when its consumer
stops reading, `aborted` when the stop signal or the caller's signal aborts it
(a signal already aborted when the stream is made included). A result that
has settled when that happens, in the same turn or before, still ends the span
with its own outcome. The caller gets the request's value or error one step
after the span's function settles, so the span ends before a span of the
caller that awaits the request or lets its throw through, and a rejection the
caller leaves unhandled is reported as without the span (a stream's `result()`
makes that promise when first asked). Nothing runs inside it, so pi's commits
around the request are not under it. A tool call is a span `tool <name>`
inside the tool's scope and around its `execute` alone: what `execute` does (a
`ctx.rpc`, a `ctx.span`, the commit of a statement or a transaction on
`ctx.db`, S-39) is nested under it, and it ends with the tool's error when
`execute` throws. pi's own commits, which store each step, are made outside
`execute`, so under no model or tool span. Two tool calls at work at once are
two spans, each with what its own tool does under it. All of them are inside
the span the closure runs in, if any. With them, pi makes the same requests in
the same order, gets the same values and errors in the same places, and makes
the same commits, calls and attempts; the scopes are the same. Each span is
two actions the attempt writes (its start and its end; no commit), which count
as output for the heartbeat as any output does (S-9). A span open when the
attempt ends (a tool that suspends in `ctx.suspendable`, a crash) has no end in
that attempt's record; the next attempt opens a new one when it runs the step
again. Source: `packages/agents/src/pi/keepalive.ts` `keptModels`, `observed`,
`keptStream`; `packages/agents/src/pi/tools.ts` `keptTools`;
`packages/sessions/src/driver.ts` `AttemptDriver.inSpan`.

### LangGraph

**T-19.** The app is built once per closure, on first use, by the `app`
option, given the context and a new `SqlCheckpointSaver(ctx.db)`. The app is
used as it is built: one compiled with another checkpointer keeps the thread
there, and one compiled without a checkpointer fails at `ask`'s state read
with LangGraph's own error (`No checkpointer set`), a plain error Restate
retries, before a model request. The saver given keeps every checkpoint
(`history: 'all'`), so a channel that stores its whole value at each step,
as `MessagesAnnotation`'s `messages` does, makes a thread's storage grow
with the square of its length (twice the turns, about four times the
bytes); an app compiled with `new SqlCheckpointSaver(ctx.db, { history:
'latest' })` keeps the latest checkpoint and what its delta channels need,
about the thread's own size. Source: `packages/agents/src/langgraph/factory.ts` `withLangGraph`;
`packages/agents/src/langgraph/checkpointer.ts` `SqlCheckpointSaver`.

**T-20.** In a handler, the run's config is `{ configurable: { thread_id },
durability: 'sync', callbacks: [KeepRunAlive], signal }`; in a view it is the
thread alone. Source: `packages/agents/src/langgraph/factory.ts` `withLangGraph`.

**T-21.** `ask(message, options)` reads the thread's state and looks for the
human message whose id is the request id (T-2); a message of another kind
with that id is not it. If it is the thread's last human message and tasks
are pending, it resumes the run with `invoke(null, config)`. If it is found
otherwise (its run ended, or another human message followed it), it
returns, without running, the text of its run's last message: the thread's
last message, or the message before the next human message, leaving out the
answers T-26 put in ahead of that next message (a tool message of status
`error` whose content is "This tool call was cancelled before it finished.",
just before it, answering a call of no message of the run). Any other
message stays the answer: a tool message of the run's own that answers an
earlier turn's call (an approval answered in the next turn) among them. `ask` tells
a turn by its human message: a graph whose node adds a human message during
the run, cut off after it, is not resumed by the retry, which returns the
last message before the node's (the request itself, when nothing came
between).
A found message whose run never ended (cancelled, or left by
another invocation) and that another message followed returns that way the
last message before the next one, which is no answer: the message itself
when its run stopped in a model request, the error answer of T-26 when it
stopped in a tool call. If none has the id, it invokes with the answers of
T-26 followed by `HumanMessage({ id: requestId, content: message })`. It returns the text of
the run's last message. A view's closure has no `ask`. Source:
`packages/agents/src/langgraph/factory.ts` `withLangGraph`, `answerAt`.

**T-22.** A retry resumes the run from its last stored step (A-21, A-22): a
model reply stored is not requested again; a model request cut off is made
again, with no limit in this repository. Source:
`packages/agents/src/langgraph/factory.ts` `withLangGraph`.

**T-23.** A tool call cut off by the attempt's end runs again on the retry
under the same tool call id, unless its task's writes were stored (A-22).
Each `putWrites` is stored or fails on its own, as LangGraph's `MemorySaver`
stores each call apart: one whose values the serializer refuses fails alone,
and the writes a `put` took for its transaction are stored in one of their
own when the `put` fails for a reason of its own (a checkpoint that does not
serialize, a metadata type mismatch, an SQL error of the checkpoint's rows);
the other tasks' writes are stored, and those tasks do not run again. A
`put` whose transaction failed because the attempt was cancelled or has
ended (its error a `CancelledError`, as an owed cancellation fails the
attempt's next database call, or `AttemptShutDown`) is followed by no write:
its writes fail with that error (A-38). Source:
`packages/agents/src/langgraph/checkpointer.ts` `SqlCheckpointSaver.putWrites`,
`SqlCheckpointSaver.put`, `serialized`, `stopped`.

**T-24.** A failed run rejects `ask` with LangGraph's error. The closure's error
becomes a `TerminalError` only if a retry would meet it again: a
`GraphRecursionError`, `InvalidUpdateError` or `EmptyInputError` (the
message names it, then gives the error's); or the refusal of a model
request. A model request's refusal is an error `KeepRunAlive` saw a chat
model's or a model's run fail with (`handleLLMError` marks it), or one whose
`cause` chain reaches such an error, that is LangChain's
`ContextOverflowError` ("the model request does not fit the model's context
window") or carries an HTTP status of 4xx other than 408, 409, 425 and 429,
on it or along its causes ("the model request was refused (400)"). The
status is read where LangChain's own retry reads it (`response.status`, else
`status`, else `statusCode`), else where the AWS SDK v3 puts it
(`$metadata.httpStatusCode`), a number. The message says nothing of the
provider's: that is where the model request's span ends (T-40). A model
provider's SDK puts the status on its error and LangChain's model classes
pass the error on: `ChatOpenAI` throws a 400, 401 (a wrong key), 403, 404 (a
model that does not exist) or 422 so, and a 400 for a context window too
small as a `ContextOverflowError` whose `cause` has it. A node's or a tool's
own error is no model request's, whatever its status, and stays retryable;
so does every other error, a failed model request whose status is 408, 409,
425, 429 or 5xx, or that has none (a network error, a timeout), among them,
and Restate's retry resumes the run (T-22). A `TerminalError` passes through
as it is, its code and metadata kept. A run without `KeepRunAlive` in its
callbacks marks nothing, so no refusal of it is terminal. A turn that a
refused model request ended stored no reply: the thread holds its message
with no answer, and the next message's first model request holds it as a
user message before the new one (C-10). Source:
`packages/agents/src/langgraph/errors.ts` `terminalOf`,
`markModelRequestError`, `causes`, `statusOf`, `refused`;
`packages/agents/src/langgraph/keepalive.ts` `KeepRunAlive.handleLLMError`;
`packages/agents/src/langgraph/factory.ts` `withLangGraph`. Read:
`@langchain/core@1.4.0` `dist/utils/async_caller.js`
`defaultFailedAttemptHandler`. Stated inexactly: see [section 7](#rules-this-document-states-inexactly).

**T-25.** `messages()` returns the thread's `messages` channel, `[]` when the
thread has none, in a handler or a view. Source:
`packages/agents/src/langgraph/factory.ts` `withLangGraph`.

**T-26.** For a new message, `ask` puts ahead of it one
`ToolMessage({ status: 'error', content: 'This tool call was cancelled before it finished.' })`
for each tool call of any AI message in the thread that no `ToolMessage`
answers, in thread order. A retry of the same request adds none. LangGraph's
`ToolNode` then runs no later tool call whose id one of these answers (A-49).
Source: `packages/agents/src/langgraph/factory.ts` `answersToOpenCalls`, `CUT_OFF`. Stated inexactly: see [section 7](#rules-this-document-states-inexactly).

**T-37.** The checkpointer ensures its schema once per saver and keeps that
success. In a view, the steps are applied only in the view's session (S-5); a
view whose session a failure retired and reopened does not apply them again, so
on a key whose stored database lacks LangGraph's tables its next read fails
with a `TerminalError` ("no such table: restate_langgraph_checkpoints"): the
view ends for good and is not retried. (The test retires the session by a
storage error made on purpose, a `COMMIT` in a transaction body of the
attempt's own database, which a view's `ctx` cannot make.)
Source: `packages/agents/src/langgraph/checkpointer.ts` `SqlCheckpointSaver`;
`packages/sessions/src/session.ts` `Attempt.open`.

**T-40.** Each node's run, each model request and each tool call of a
LangGraph turn run with `KeepRunAlive` in its callbacks is a span of the
invocation (`ctx.span`), shown in Restate's UI; the spans observe only. A
model request (a chat model's or a model's run) is a span
`model <provider>/<model name>`, from the `ls_provider` and `ls_model_name`
LangChain puts in the run's metadata (`model <provider>` without a model
name; the model's class without a provider); a tool call is `tool <name>`,
the tool run's name; a node's run is `node <name>`, the chain LangGraph runs
for a task (named for its node and tagged with its step; LangGraph's hidden
start node is not shown). Each is opened by its start callback and ended by
its end or error callback, with the error's message, cut to 1000
characters, when the step failed; a node's span ends with the node's error
too, and a step that rejects with `undefined` is failed too ("undefined").
A step a cancellation stopped ends its span with the failure `aborted`
instead, as pi's spans say it (T-39): one that ends in an error once the
run's stop signal (`KeepRunAlive.signal`) has aborted (the request or the
tool aborted, or a later step's), or whose error is the `CancelledError` (a
node whose own `ctx.db` call or `ctx.rpc` took the cancellation while no
model request or tool call was open, C-11). Nothing runs
inside a span, so the spans are side by side, not nested
in each other, and what a tool or a node does (a `ctx.rpc`, a `ctx.span`, a
commit of a transaction or of a statement) is beside its span, under no span of the turn. All of
them are inside the span the closure runs in, if any (LangChain runs the
callbacks in the async context of the run). `releaseAll` ends the spans
still open before the span the closure runs in ends: failed with `aborted`
once the run's stop signal has aborted (a model request that ignores its
signal, or one whose error comes later), else with "not ended" (a node
still running beside one that failed, with or without the
`CancelledError`, among them); from then on the
handler opens no scope and no span, so a run that
goes on after the closure (a tool that ignores the signal, and what it
starts) is neither kept alive nor shown. With them, LangGraph makes the same
requests in the same order, gets the same values and errors, and makes the
same commits, calls and attempts; the scopes are the same. Each span is two
actions the attempt writes (its start and its end; no commit), which count
as output for the heartbeat as any output does (S-9). A span open when the
attempt ends (a tool that suspends in `ctx.suspendable`, a crash, a
shutdown, whose stop signal also aborts) has no end in that attempt's
record; the next attempt opens a new one when it runs the step again.
Source: `packages/agents/src/langgraph/keepalive.ts` `KeepRunAlive`, `modelSpan`, `ABORTED`, `KeepRunAlive.#failed`;
`packages/sessions/src/driver.ts` `AttemptDriver.inSpan`.

### OpenCode

**T-27.** `host()` boots, once per closure, OpenCode on
`database(ctx.db, 'opencode')` with the closure's `plugins` as they are at the
boot, then the plugin of the spans (T-41), and `restart: 'resume'`. Source:
`packages/agents/src/opencode/factory.ts` `withOpenCode`; `packages/agents/src/opencode/db.ts` `openOpenCode`.

**T-28.** The boot's sweep resumes every turn left claimed in the database:
OpenCode adds a synthetic message asking the model to continue (role
`synthetic` in `messages()`), fails the turn's running tool calls, and starts
a new step, however often the turn was resumed before (A-28). Source:
`packages/agents/src/opencode/db.ts` `restarts`.

**T-29.** `ask` waits for the boot's sweep, creates the session (with the
`model` and `agent` options) if it is missing, and submits the prompt
(`delivery: 'queue'`, `resume: true`) under the message id of T-9 unless that
message is in the session. Then it waits in `stoppedBy` (C-3) for `answerOf`.
A queued prompt is not a message of the session until a turn takes it up
(A-43): a retry after a crash in that gap prompts again, and OpenCode stores
one copy and asks the model once. `ask` checks nothing of its own on the id
or on how often it is used (T-3). Source: `packages/agents/src/opencode/factory.ts` `withOpenCode`.

**T-30.** `answerOf` waits on `session.wait`, lists the session's messages, and
looks at those after the message. At an idle marker with outcome `succeeded`
it returns the text of the last assistant message before the marker, `''`
when the turn has none; at another outcome it rejects with
`TerminalError('unanswered: <outcome>')`. A message not in the session
rejects with a plain `Error`, as OpenCode's own read of a missing message
fails. Otherwise it polls again after 20 ms. Once its signal aborts it calls
the host no more. Source: `packages/agents/src/opencode/factory.ts` `answerOf`, `messagesOf`.

**T-31.** A session or message is missing only if OpenCode's call fails with
`_tag` `SessionNotFoundError` or `MessageNotFoundError`; any other failure
rejects `ask` or `messages()`. Source: `packages/agents/src/opencode/factory.ts` `found`.

**T-32.** On a retry the boot resumes the turn (T-28) and `ask` finds the
message and waits; the model is asked to continue. A tool call cut off by the
crash is failed; if the model calls the tool again the call has a new call id
and a new assistant message (A-28), and a key made of what the call made
again keeps reaches the cut-off call's callee invocation (U-9). Source:
`packages/agents/src/opencode/db.ts` `restarts`; `packages/agents/src/opencode/factory.ts` `withOpenCode`.

**T-33.** A model request that fails is retried by OpenCode inside the
attempt when it deems the error retryable (a plain thrown `Error` is; a 400
`APICallError` is not): up to 10 retries per step, each delay proposed from
2 s doubling to a cap of 10 s, about 84 s in all, while the turn's scope keeps
the attempt alive (U-6). Then, or at once for an error it does not retry, the
turn ends idle with outcome `failed`, and `ask` rejects with
`TerminalError('unanswered: failed')` (T-30), which Restate does not retry
(A-29); a retry of the invocation asks nothing. The failure names OpenCode's
outcome only; the provider's message is on the model request's span (T-41).
OpenCode's config has no setting for this; the only seam is a plugin's `retry`
hook (`session.hook('retry', …)`, through `withOpenCode`'s `plugins`), which
can shorten the delay or stop the retries but not go past 10. Read, not
tested: OpenCode also retries rate limits, a provider's 5xx, 408 and 409,
transport errors and incomplete streams, and not auth, quota or
content-policy errors; the tests see the proposed delays in the hook and
never wait them out. Source: `packages/agents/src/opencode/factory.ts` `answerOf`. Read:
`@opencode/core@2.4.5` `dist/model-retry.js`.

**T-34.** A turn left claimed by an invocation that was never retried is
resumed by the next boot for writing, the next invocation's included. That
invocation's prompt, queued, is answered in the resumed turn's drain (A-30):
stored before the resumed turn's next model request loads its context, it
joins that request, which holds the left message, the synthetic continue
message and the new message, and is answered once, the left turn getting no
answer of its own (observed on the unit host); stored after it, it waits for
the resumed turn's last step, the left turn ending with an answer of its own,
and then its request holds all three (observed on a Restate server at
2.4.5). The left turn's tools run under the next invocation's `ctx`, so
their idempotency keys carry the next invocation's request id (U-9). There is
no counterpart of pi's `abortLeft`. Source: `packages/agents/src/opencode/factory.ts` `withOpenCode`.

**T-35.** Without a writing host, `messages()` boots a host with
`restart: 'none'`, which resumes nothing and leaves claims as they are, reads,
and closes it before returning. Source: `packages/agents/src/opencode/factory.ts` `withOpenCode`;
`packages/agents/src/opencode/db.ts` `restarts`. Stated inexactly: see [section 7](#rules-this-document-states-inexactly).

**T-36.** Closing a host interrupts OpenCode's fibers, then aborts the signal
that `openOpenCode`'s `fetch` adds to every request OpenCode makes. A request
made with a fetch of a provider's own does not get it (A-31). Source:
`packages/agents/src/opencode/db.ts` `openOpenCode`.

**T-38.** `openOpenCode`'s option `machine` is `false` by default, and
`withOpenCode` passes it on. Off, the boot replaces OpenCode's `Config`,
`InstructionDiscovery` and `InstructionBuiltIns` nodes: OpenCode discovers no
config file, skill, `AGENTS.md` or instruction file of the home, its config
directory, the system directory or the working directory, and its model
requests carry no environment block, so they name no path of the machine
(nor the platform or whether the directory is a git repository); today's date
stays. `machine: true` keeps OpenCode's own discovery and environment block
(A-50). Either way OpenCode reads no instruction file (an `AGENTS.md`, a
config's `instructions` by path; by URL read and not tested): it reads them
through its host environment, which the workerd profile does not give it. Either way the database's
migrations see a `Global` whose directories no file system call takes, and
the database holds no credential of the machine (A-51); that the import of a
command line's `auth.json` reads nothing is read, not tested (Node refuses a
path holding a NUL before any system call). Off, no environment variable of
the process reaches a model request (only a provider's key, read by the
provider). The tests read every model request, title requests included.
Source: `packages/agents/src/opencode/db.ts` `openOpenCode`, `discoveryOff`, `database`.

**T-41.** Each model request and each tool call of an OpenCode turn run
through `withOpenCode` is a span of the invocation (`ctx.span`), shown in
Restate's UI; the spans observe only. They come from what OpenCode gives a
plugin, through a plugin of the factory's own, booted after the closure's: a
model request is OpenCode's step, a span `model <provider>/<model id>` named
for the model of OpenCode's `model.request` hook, which OpenCode runs as it
makes a turn's request (not a title's or a summary's, which are not shown),
and opened there; OpenCode's `session.step.started` event, which comes once
the response has begun, ties it to its step (a step whose hook opened no span
opens one at that event). It lasts to the end of the response: OpenCode's `session.step.streamed` when the step
called a tool (OpenCode then runs the calls, and reports the response's end
a moment after it starts the first), else the step's `session.step.ended`, or
`session.step.failed`, which OpenCode sends after `session.step.streamed` for
a response that failed, or `session.retry.scheduled`, for a request that
failed and that OpenCode makes again in the same step (each retry a span of
its own); a failure ends the span with OpenCode's error message, cut to 1000
characters. A tool call is a span `tool <name>` from the
tool's `execute.before` hook to its `execute.after` hook, failed with the
tool's error message (cut to 1000) when it failed. OpenCode's events reach
the plugin a moment after OpenCode sends them; its hooks run as the call
runs. Nothing runs inside a
span, so the spans are side by side, and what a tool does (a `ctx.rpc`, a
commit) is beside its span, under no span of the turn; all of them are inside
the span the closure runs in, if any. When the closure ends, the spans still
open (a step or a call that a cancellation interrupted, or the attempt's end
cut off) end, failed with "not ended", and from then on nothing opens a span.
With them, OpenCode makes the same requests in the same order and the
invocation makes the same calls and commits; the scopes are the same. The
factory's turn alone shows them: a host booted with `openOpenCode` has no
spans. Source: `packages/agents/src/opencode/spans.ts` `spansOf`; `packages/agents/src/opencode/factory.ts` `withOpenCode`;
`packages/sessions/src/driver.ts` `AttemptDriver.inSpan`.

## 4. Cancellation of a turn

Each rule says what stops, after which event, how the invocation and the
callee end, and what the history holds. The integrations' scopes are
stoppable, so a cancellation that arrives while one is open is delivered to it
(S-18) and fails no later `ctx.db` call.

**C-1.** During a model request, pi: the request's scope delivers the
cancellation and the stop signal aborts the request in the same tick. pi stores
the aborted response as the run's failure, the submission settles unanswered,
`ask` rejects, and the invocation ends with `CancelledError` (S-22). The history
holds the message with no reply (A-19). Source: `packages/agents/src/pi/keepalive.ts`
`keptModels`. Stated inexactly: see [section 7](#rules-this-document-states-inexactly).

**C-2.** During a model request, LangGraph: `KeepRunAlive.signal` aborts in the
same tick, the run rejects at once (A-23), and the invocation ends with
`CancelledError`. The step is not stored, so the thread holds the message with
no reply. Source: `packages/agents/src/langgraph/keepalive.ts`
`KeepRunAlive.signal`.

**C-3.** During a turn, OpenCode: the scope of `stoppedBy` (U-6) delivers the
cancellation, and `stoppedBy` calls `session.interrupt`. The wait ends when
`answerOf` sees the turn's idle marker (T-30), or with the interrupt's error if
the interrupt fails, or at the attempt's end, whichever comes first. The
invocation ends with `CancelledError`. A response that streams stops at the
interrupt; one not yet streaming is aborted only when the host closes at the
closure's end (T-36, A-31). The history holds the cancelled message with no
answer but the part of the reply streamed before the interrupt, if any. A
cancellation after the prompt was submitted and before OpenCode took
it up leaves the prompt queued: the session holds only an idle marker
`interrupted`, `answerOf` rejects with a plain `Error` ("message … is not in
the session"), and the invocation ends with `CancelledError` only through
S-22; the next invocation's turn first asks the model the cancelled message
alone, then its own (C-10). Source: `packages/agents/src/opencode/stop.ts` `stoppedBy`, `stopping`.
Stated inexactly: see [section 7](#rules-this-document-states-inexactly).

**C-4.** During a tool's own work, pi: the tool's scope delivers the
cancellation and the tool gets the aborted signal as its context's
`abortSignal`. pi waits for the tool's `execute` to settle, records the call,
and asks the model; that request's scope opens with the signal aborted, so the
request is aborted as it starts and the run fails. The invocation ends with
`CancelledError`. A tool that ignores the signal runs to its end first, kept
alive (A-20). Source: `packages/agents/src/pi/tools.ts` `keptTools`;
`packages/sessions/src/stop.ts` `Scope.signal`.

**C-5.** During a tool's own work, LangGraph: the run rejects at once and the
invocation ends with `CancelledError`, whether or not the tool honours its
`config.signal`. The tool's scope is released at the abort, by LangChain's
tool-error callback, not at the closure's end. A tool that ignores the signal
runs on in the process after the invocation ended. OpenCode: a tool that never
read the signal its `execute` gets is interrupted, and the turn ends at once,
the tool's function running on; one that read it (destructuring the context
reads it) is waited for, about 5 s at most, then interrupted: one that heeds
the signal stops, and the turn ends as it settles (A-29). Source:
`packages/agents/src/langgraph/keepalive.ts` `KeepRunAlive`; `packages/agents/src/opencode/stop.ts` `stoppedBy`.

**C-6.** During a tool's call to another service made in this attempt, in any
of the three: the call's result rejects with `CancelledError`, and the
callee's invocation is cancelled before the function's end is written
(S-23); then the turn stops as in C-4, C-5 or C-3. The callee ends as Restate's cancellation makes
it end (A-8). Source: `packages/sessions/src/driver.ts`
`AttemptDriver.cancelled`. Stated inexactly: see [section 7](#rules-this-document-states-inexactly).

**C-7.** While the turn's invocation is suspended on a tool's call (pi and
LangGraph, U-1, U-4; an OpenCode turn does not suspend, U-6): the next attempt starts with the cancellation owed (S-24). The
integration's first `ctx.db` call (pi's storage open, LangGraph's state
read) rejects with it, `ask` rejects, and the invocation ends with
`CancelledError`. The call it was suspended on is not cancelled and runs to
its end. The turn is left in the history: pi's run is aborted by the next
invocation's `abortLeft` (T-16); LangGraph's open tool call is answered by
the next `ask` (T-26). Source: `packages/sessions/src/session.ts` `Attempt.asked`.

**C-8.** Between two attempts (an attempt ended, the retry not started): as in
C-7, the next attempt starts with the cancellation owed and the first `ctx.db`
call of the integration rejects with it; the model is not asked. Restate
starts that attempt when the retry is due, not at the cancellation (A-13). In
OpenCode that call is a statement of the boot, so the boot fails, the turn
stays claimed, and the next invocation's boot resumes it (T-34). Calls the
ended attempt made are not cancelled. Source:
`packages/sessions/src/session.ts` `Attempt.asked`; `packages/agents/src/opencode/db.ts` `connection`.

**C-9.** After the answer was stored and no scope is open, the cancellation is
owed. The invocation ends with `CancelledError` only if the function then makes
a `ctx.db` call or a `ctx.rpc` (or opens a stoppable scope) and rejects;
otherwise it returns and answers. pi's `ask` reads the answer through pi's
storage after the run ended, which takes it (A-25): the invocation ends with
`CancelledError`. LangGraph's `ask` and OpenCode's make no further statement
(A-25): the invocation answers, unless the closure's own next call takes it;
OpenCode's host's close, at the closure's end, makes one, which takes it and
ignores its failure: the invocation answers. Source: `packages/sessions/src/object.ts` `withAttempt`.

**C-10.** After any of C-1 to C-8, the next message's first model request holds
the cancelled message as a user message before the new one (A-19, A-22,
A-27): pi's `abortLeft` settles the left input unanswered but keeps its
message, LangGraph's `ask` appends to the thread, and OpenCode's prompt joins
the session. An OpenCode prompt the cancellation left queued (C-3) is taken
up first: the model is asked it alone, then the new message with it. Source:
`packages/agents/src/pi/left.ts` `abortLeft`; `packages/agents/src/langgraph/factory.ts`
`withLangGraph`; `packages/agents/src/opencode/factory.ts` `withOpenCode`.

**C-11.** During a turn while no scope is open (pi or LangGraph between a
model request and a tool, or while the framework stores a step; OpenCode
during its boot, before `stoppedBy` opens its scope), the cancellation is
owed and goes to the first of (S-19): the next scope the integration opens,
whose signal is aborted at once, so the turn stops as in C-1 to C-5; or the
framework's next statement on `ctx.db` (or on the database `opencode`),
which rejects with `CancelledError`. What the framework does with that
rejection is A-38: pi and LangGraph fail the run; OpenCode's boot completes
when the statement was one of its background work (its lease in `kv`, its
automations, which go on after the boot), and `ask`'s own statements then go
through: the interrupt leaves the prompt queued as in C-3. Tested: the framework's next statement taking it. Not tested here: the
next scope of a turn taking it (S-19's scope branch is the sessions' test),
and the turn that waits with no scope open until the shutdown. If the
closure then rejects, the invocation ends with `CancelledError` (S-22). If
the turn instead waits with no scope open, Restate shuts the attempt down after
its inactivity timeout, the next attempt starts at once (S-11), and it fails on
its first `ctx.db` call as in C-8. Source: `packages/sessions/src/session.ts`
`Attempt.askedNow`; `packages/sessions/src/stop.ts` `Stop.cancel`.

## 5. Suspension in a turn

**U-1.** pi: a tool's `execute` runs inside `ctx.stoppable` in the async
context, so a `ctx.suspendable` in it pauses the tool's scope (and any scope
enclosing the turn). A model request's scope (`openScope`) is not paused by
anything. Source: `packages/agents/src/pi/tools.ts` `keptTools`;
`packages/agents/src/pi/keepalive.ts` `keptModels`. Stated inexactly: see [section 7](#rules-this-document-states-inexactly).

**U-2.** For a turn to suspend on a tool's call, the tool awaits the call in
`ctx.suspendable` and nothing else keeps the attempt alive meanwhile: no other
tool at work, no model request open, no database call waiting (S-25). For the
resumed turn to reach the same callee, the call carries an idempotency key
built from the tool call's id and from what every run of the call shares:
`ctx.request.id` in pi, the session's key in LangGraph (U-5; A-32). Source:
`packages/sessions/src/stop.ts` `Stop.suspendable`.

**U-3.** pi, when the call answers: the next attempt's `ask` resumes pi's
scheduler (A-17), which runs the tool call again; with `replay: 'safe'` it
runs under the same call id, its keyed call gets the callee's result (a
keyed call of a workflow's `run` fails instead, A-9, and the model gets that
failure as the tool's result), and the model is not asked again
for the reply that called the tool (A-16). What the tool did before its
`ctx.suspendable` is done again. Each resumption counts as a restart of the
tool's task, which `restartLimit: Infinity` does not limit (A-17). Source:
`packages/agents/src/pi/factory.ts` `kept`.

**U-4.** LangGraph: `KeepRunAlive` opens a tool's scope from its start callback,
apart from the tool's function, and a locator finds it by the parent run id of
the callbacks LangChain carries into the function (A-33). A tool made with
LangChain's `tool` is found, so a `ctx.suspendable` in it pauses the scope. A
tool whose own `_call` runs the function, or a `ctx.suspendable` inside a run
the tool starts, finds no scope: nothing is paused. Source:
`packages/agents/src/langgraph/keepalive.ts` `KeepRunAlive`, `locateScopes`.

**U-5.** LangGraph, when the call answers: the next attempt's `ask` resumes the
run (T-21), the tools step runs again with the same tool call ids, the keyed
call gets the callee's result, and the model reply that called the tool is not
requested again (A-22). A run another invocation left is resumed the same way
by an `ask` under its request id (T-3), so a LangGraph tool's key is built
from the session's key and the tool call's id (`${ctx.key}:${toolCall.id}`),
never from the invocation id: the call id is the stored AI message's, the
same in every run of the call, and unique in the thread as long as the model
gives each call an id of its own (A-49). Source: `packages/agents/src/langgraph/factory.ts`
`withLangGraph`.

**U-6.** OpenCode: `stoppedBy` opens a scope (`openScope`, with
`pinned: true`) for the whole turn. No locator finds it, so a
`ctx.suspendable` in a tool pauses nothing: the count stays above 0, the
SDK suspends nothing during a turn, and a tool's call holds the process for as
long as it takes (S-27), kept alive by the heartbeat (S-9). Where the
heartbeat does not keep up with Restate's inactivity timeout (a deployment
whose timeout is below the heartbeat's interval, A-35), Restate itself
suspends the attempt waiting on the tool's call at its timeout, and the next
attempt's boot resumes the turn as after a crash (T-28, U-9; observed in a
test whose object kept the default heartbeat against a 3 s timeout). OpenCode does tell a plugin where a tool call
starts and ends (its `execute.before` and `execute.after` hooks, which the
spans use, T-41), so a scope per call could be opened; it is not, because a
suspended call could not be picked up again: the next attempt's boot fails
every running call as interrupted (T-28), and its result would be lost. That
the scope is pinned is not observable today: it would matter only to a
`ctx.suspendable` that found the scope, and none can. Source: `packages/agents/src/opencode/stop.ts`
`stoppedBy`.

**U-7.** Waits that keep a turn's invocation running: every model request, a
tool's own work, a tool's call awaited outside `ctx.suspendable`, the
database's calls, and in OpenCode the whole turn. Source:
`packages/agents/src/pi/keepalive.ts` `keptModels`;
`packages/agents/src/pi/tools.ts` `keptTools`;
`packages/agents/src/langgraph/keepalive.ts` `KeepRunAlive`; `packages/agents/src/opencode/stop.ts` `stoppedBy`.

**U-8.** pi: a tool whose `execute` returns a park closes its scope as it
returns. pi commits the park after that, a database call that keeps the
attempt alive until it is done (S-8); an attempt that ends before that commit
lands leaves the task running, and the next attempt runs the tool again. While
the run waits on a committed park nothing keeps the attempt alive, so Restate
shuts it down after its inactivity timeout; with no call pending, the next
attempt starts at once (S-11) and reopens pi (A-34). Source:
`packages/agents/src/pi/tools.ts` `keptTools`.

**U-9.** OpenCode: what a tool call made again after a resume shares with the
cut-off one is the invocation (`ctx.request.id`, the same on every attempt),
the tool's name and, as models make it again, its input; not its call id nor
its assistant message id, the two OpenCode gives the tool (`execute`'s second
argument). The examples' tools key a call to another service by
`${ctx.request.id}:${JSON.stringify(input)}`, so a call cut off by a crash
and made again by the resumed turn reaches the cut-off call's callee
invocation, which runs once (A-45, A-9). The key gives up: two calls of one
tool with the same input in one invocation (in one turn, or in two asks) are
one callee invocation, the second getting the first's answer; a call the
model makes again with another input is a new one; and a turn left by
another invocation (T-34) makes its cut-off call again under the next
invocation's id, so that call can run twice. An author whose effect must
happen once whatever the model does needs an idempotency of the effect's own
(A-32). Source: `packages/examples/docs/opencode-teller.ts` `tools`;
`packages/examples/basic/opencode.ts` `tools`.

## 6. Assumptions

Each is a statement this repository does not decide, what breaks if it is
false, and how we would notice.

### Restate

The Restate this repository runs on serves the explicit recovery protocol,
version 1: no released Restate does yet. It is the image
`ghcr.io/restatedev/restate:session-objects-protocol`, with
`RESTATE_EXPERIMENTAL_ENABLE_EXPLICIT_RECOVERY_PROTOCOL=true`; the
assumptions below were read against it.

**A-1.** Restate runs at most one exclusive invocation per key at a time, and
one attempt of it at a time; shared handlers run beside it. Breaks: S-4, T-8,
T-16 (a run of a live invocation would be aborted as left),
the database's one-writer rule (two writers corrupt it). Notice: the crash and
concurrency suites, a database failing its checks.

**A-2.** Every attempt of an invocation gets the same invocation id, and two
invocations never share one. Breaks: S-3 and every turn rule (T-2): a retry
would not find its turn, or two invocations would share one. Notice: a retry
asking the model again (`turns.ts` checks 11 and 12).

**A-3.** Restate retries an invocation whose attempt failed with a retryable
error, after the retry delay the attempt gave or its retry policy's, and stops
only as its retry policy says (possibly pausing the invocation). Breaks: S-33.
Notice:
invocations stuck in backing-off or paused. Not observed by a check: what
Restate does once the policy gives up (the checks cancel such an invocation
first).

**A-4.** Restate shuts an attempt down by closing its request stream once its
inactivity timeout (the handler's `inactivityTimeout`, else its object's, else the server's
`RESTATE_WORKER__INVOKER__INACTIVITY_TIMEOUT`, default one minute) passes
with no message from the deployment, and any message, a heartbeat included,
restarts that timer. Breaks: S-9 to S-11, S-25, S-27: kept work would be cut
off, or an invocation would never suspend. Notice: `explicit-recovery.ts`
checks 4 to 7; `turns.ts` checks 1 and 2, and `test/semantics.test.ts`, which
set the timeout to 3 s (the default of a minute is not observed).

**A-5.** After the attempt's last message Restate closes its side of the
stream first, and the deployment closes its response after it; Restate waits
up to its abort timeout (default one minute) for that. Breaks: S-12 (an
attempt Restate aborts instead of ending). Notice: aborted attempts in
Restate's log; `CLOSE_TIMEOUT_MS` reached in `serveSession`.

**A-6.** Restate decides what follows a shutdown. It suspends the invocation
when a result of the attempt is outstanding (a call's answer, awaited or not;
a signal it reads), and starts the next attempt at once when none is. A
suspended invocation is woken by such a result, and by a cancellation unless
the suspended attempt had learned of it; the next attempt's start says
whether the invocation was cancelled. Breaks: S-11, S-24, S-28, C-7. Notice:
`test/protocol.test.ts` (causes `wake_up` by `result`, `signal`, `cancel`),
`test/semantics.test.ts` "[S-24][A-6] …"; `concurrency.ts` "a suspension
resumes on the first of two pending operations"; `turns.ts` checks 5 and 9.

**A-7.** Restate tells a running attempt of a cancellation with the cancel
signal, a notification of the reserved handle 1, and an attempt that starts
after one with the cancelled flag of its start. Breaks: S-16, S-21. Notice:
`test/protocol.test.ts` "a suspended invocation wakes on its cancellation…";
`concurrency.ts` "a cancellation reaches every pending operation".

**A-8.** Cancelling an invocation by its id (`cancelInvocation`) makes Restate
cancel it: a running callee gets a cancellation, and one that has ended is not
affected. How the callee then ends is the callee's own semantics (S-22 for a
session object). Breaks: C-6, S-36. Notice: a callee completing after its
caller was cancelled (`turns.ts` check 7; `test/protocol.test.ts` "a
cancellation cancels the call under way…"). Not observed by a check: that a
callee that has ended is not affected.

**A-9.** A call or send with an idempotency key reaches the invocation an
earlier call with that key started, whatever its input, for as long as Restate
keeps the key (the target's idempotency retention, one day by default); keys
are scoped to the target handler. Not a workflow's `run`, which runs once per
workflow key: a call of `run` on a key whose `run` was invoked fails with a
`TerminalError` ("the workflow method was already invoked"), also under the
first call's idempotency key, instead of getting that invocation's result; a
shared handler of the workflow is reached as any other target. Breaks: S-28
to S-30, U-2: a resumed tool would start a second callee. Notice:
`test/protocol.test.ts` "a call that outlives its attempt…" (one callee);
`test/approval.test.ts` (the workflow's `run`); a callee invoked twice.

**A-10.** Restate applies an atomic group whole or not at all, and sends its
result only once it, and every action before it, is applied; an abandoned
attempt's actions are never applied after a new attempt starts. Breaks: S-2,
S-31 (a commit or its sends could be lost, applied in part, or applied twice).
Notice: `test/protocol.test.ts` "runs a handler, commits its database and its
send as one atomic group…"; `crash.ts`. Not observed by a check: that an
abandoned attempt's actions are never applied after a new attempt started (the
crash suite's balances would show it only if its faults happened to land
there).

**A-11.** Restate applies an attempt's actions in the order they were written.
Breaks: S-2 (a commit's head applied before the pages it points to). Notice:
`crash.ts` ("every transfer between accounts is on both keys or on neither").

**A-12.** A preloaded state key (`v22/head`) comes with the attempt's start as
it was when the invocation started, to shared handlers too. Breaks: S-6 (a
view's snapshot would be the head at its first read, not at its start).
Notice: a view reading rows committed after it started (`concurrency.ts` "a
view reads the database as of its start").

**A-13.** A cancellation that arrives while an invocation waits for its retry
is acted on only when the retry is due: Restate does not start the next
attempt at the cancellation, but when the retry delay has passed, and that
attempt learns of the cancellation (A-7). Breaks: C-8's timing (a cancellation
waits out the retry delay, which the error's `retryAfter` or the retry policy
sets). Notice: `turns.ts` check 19, with a delay the error's `retryAfter`
gives (8 s); with the retry policy's own backoff it is assumed the same, not
observed. Not re-observed on the explicit recovery runtime.

**A-14.** An attempt shut down with no result outstanding is restarted at
once (outcome `restarted`, cause `restart`), and the restart is not counted
against the retry policy. Breaks: S-11, U-8: an attempt with nothing pending,
shut down repeatedly, would back off or pause. Notice: `test/protocol.test.ts`
"a restarted attempt runs the handler again…"; `explicit-recovery.ts` check 6
timing; growing retry counts. Not observed by a check: that such a restart is
not counted against the policy (no check exhausts it).

### pi (`@earendil-works/pi-durable`, read at 1.8.0; `peerDependencies` allows `~1.8.0`)

**A-15.** A submission whose request id the conversation already holds returns
the stored submission without writing. Breaks: T-12: a retry submits the
message a second time; T-3: a second `ask` under one id stores its message. Notice: `pi.test.ts` "answers a retried attempt of the
same request without submitting the message again". Read:
`@earendil-works/pi-durable@1.8.0` `dist/harness/submissions.js`
`admitSubmission`.

**A-16.** A tool call cut off in its `execute` phase runs again under the same
call id only if the stored and the current tool both say `replay: 'safe'`;
otherwise it ends with an "interrupted" error result and the run continues.
Breaks: T-14, U-3. Notice: `pi.test.ts` "runs again a tool call of the `tools`
option a crash cut off, under the same call id". Read:
`@earendil-works/pi-durable@1.8.0` `dist/harness/tool.js` `ToolTask`.

**A-17.** `Harness.open` counts a restart of every task it finds running
(`restartLimit`, default 5, ends a task cut off that often) but runs none: pi's
scheduler opens paused, and runs them once something resumes it (a submit, a
wait, an abort, a signal). A read-only Harness resumes nothing. A tool the
registry lacks when a cut-off call runs again is not run: the call ends with
"Tool <name> was interrupted and may have partially run". `Harness.open` does
not reach a left run's next model request before `abortLeft`'s abort is
committed. `abortLeft`'s abort resumes the scheduler too; it aborts only when
no live run is this invocation's own (T-16), so no cut-off call of this
invocation's runs inside `harness()`. Breaks: T-12, T-16, T-17,
U-3. Notice: `pi-rules.test.ts` T-17 and A-17 tests. Read: `@earendil-works/pi-durable@1.8.0`
`dist/harness/scheduler.js` `restarts`; `@earendil-works/pi-durable@1.8.0`
`dist/harness/agent.js` `DEFAULT_RESTART_LIMIT`.

**A-18.** pi charges a model request cut off by a restart as a failed attempt of
`settings.retry` (default 3 retries from a base delay of 2 s), as it does a
retryable model error, and ends the run unanswered once the policy gives up.
Breaks: T-13, T-15. Notice: `pi-rules.test.ts` T-13 tests. Read:
`@earendil-works/pi-durable@1.8.0` `dist/harness/generation.js` `interrupted`;
`@earendil-works/pi-durable@1.8.0` `dist/harness/agent.js`
`DEFAULT_RETRY_POLICY`.

**A-19.** pi stores the input before the run's first model request, stores an
aborted response as the run's failure instead of retrying it, and keeps the
cancelled user message in the context of the next run. Breaks: T-12, C-1,
C-10. Notice: `stop.test.ts` (`users: 2` in the next request).

**A-20.** pi waits for a tool's `execute` to settle before it ends a run that
was stopped, and passes `context.abortSignal` to the tool. Breaks: C-4. Notice:
`tools.test.ts` "pi: the tool runs to its end, and the turn then ends with the
CancelledError".

**A-47.** pi answers a tool call whose `execute` throws, with any error, a
`TerminalError` included, with an error result (`isError: true`, the text
`<harness>`, `[error] <the error's message>`, `</harness>` on three lines),
ends the call's task `failed`, and goes on with the run: the next model
request has that result. Read in pi, not tested: while pi aborts the call's
task, a throw ends it as aborted instead. Breaks: what a tool's author can expect of a throw
(a `TerminalError` would end the turn). Notice: `pi.test.ts` "answers a tool
that throws". Read: `@earendil-works/pi-durable@1.8.0`
`dist/harness/tool.js` `run`.

**A-48.** pi starts a background compaction (a summarization request) in
the commit before a model request once the context passes
`contextWindow - reserveTokens - backgroundTokens`. Its task is a
conversation's background task: `Harness.waitForIdle` does not wait for it,
and closing the Harness aborts it. Under `withPi`, which closes the Harness
when the closure ends (T-5), a compaction that has not finished by then is
aborted, and the next turn runs it again; one that finishes before the turn
ends completes. So with turns shorter than a summarization request, every
turn past that threshold pays for a summarization request that is cut off,
until the context passes `contextWindow - reserveTokens`: there pi compacts
inside the turn and waits for it before the request. With
`backgroundTokens: 0` pi starts no background compaction, and compacts only
so, inside the turn. Breaks: what a turn costs (a cut-off summarization
request per turn) and when the context shrinks. Notice: `pi.test.ts` A-48 tests. Read:
`@earendil-works/pi-durable@1.8.0` `dist/harness/generation.js`
`thresholdCompaction`; `@earendil-works/pi-durable@1.8.0`
`dist/harness/compaction.js` `createCompaction`.

**A-46.** `Harness.root(context, { agent })` applies `agent` only in the commit
that creates the root conversation; on a root that exists it returns it
unchanged. A conversation's agent changes only through pi's own `configure`
on it (`Conversation.configure`). Breaks: T-11 (a deployment whose factory
names another model would, or would not, change keys that chatted). Notice:
`pi.test.ts` "keeps the agent a conversation was created with" and "pi's
configure on the root". Read: `@earendil-works/pi-durable@1.8.0`
`dist/harness/harness.js` `#create`; `@earendil-works/pi-durable@1.8.0`
`dist/harness/agent.js` `configure`.

### LangGraph (`@langchain/langgraph` read at 1.7.3, allowed `^1.7.3`; `@langchain/core` 1.4.0, allowed `^1.4.0`)

**A-21.** With `durability: 'sync'`, each step's checkpoint is stored before
the next step runs, and the input checkpoint is stored before the first model
request. (A retry that did not find the message would submit it again.) Breaks: T-22 (a step run
twice, a model reply requested twice). Notice: `langgraph.test.ts` "resumes a
run its attempt died in, without asking the model again". Read:
`@langchain/langgraph@1.7.3` `dist/pregel/loop.js` `_awaitCheckpointerPromises`.

**A-22.** `invoke(null, config)` resumes from the last checkpoint and runs the
pending tasks whose writes were not stored; a rerun tools step reads the tool
calls, with their ids, from the stored AI message. Invoking with new input on a
thread with pending tasks discards them. Breaks: T-21 to T-23, U-5. Notice:
`langgraph-parallel-rerun.test.ts`; `suspendable.test.ts` "cut off mid-call and
retried". Read: `@langchain/langgraph@1.7.3` `dist/pregel/loop.js` `_first`.

**A-23.** When the run config's `signal` aborts, `invoke` rejects at once, without
waiting for running tasks. LangChain passes `config.signal` to chat model
requests and to tools made with `tool`. Breaks: C-2, C-5. Notice:
`stop.test.ts` and `tools.test.ts` (LangGraph rows). Read:
`@langchain/langgraph@1.7.3` `dist/pregel/runner.js` `_executeTasksWithRetry`.

**A-24.** LangGraph runs tools and chat models through LangChain's runnables, so
that the start, end and error callbacks fire, the start awaited
(`awaitHandlers`) before the work, in the async context of the run, with a
node's chain named for its node and tagged with its step, and a chat model's
run carrying its provider and model name in its metadata; and the graph keeps
the message whose id is the request id in `messages` for the whole run.
Breaks: U-4, U-7, T-40 (a step not shown, or not named), T-21 (a retry starts
a second run of the message). Notice: `tools.test.ts` "is kept alive when a
node invokes it, and not when its function is called directly"; the T-40
tests of `langgraph.test.ts` and `test/langgraph-spans.test.ts`.

### Across frameworks, and model providers

**A-25.** pi reads the answer through its storage after the run ends, through
`ctx.db`, so a cancellation owed after the answer was stored is taken there
(C-9). LangGraph's `ask` makes no `ctx.db` call after its run: a
cancellation owed then is not taken. OpenCode makes none after `ask` returns
until the host closes, at the closure's end, when it deletes its lease row in
`kv`: a cancellation owed then is taken by that statement, whose failure
OpenCode's close ignores, and the invocation answers. Breaks: C-9 per framework. Notice: the
C-9 tests of `pi-rules.test.ts`, `langgraph-rules.test.ts` and
`opencode.test.ts`.

**A-26.** A model provider rejects a request whose history holds a tool call
with no answer before the next user message, and accepts pi's answer to a
cut-off call ("interrupted") in its place (T-14), and LangGraph's answers
appended out of position (T-26). Breaks: T-14, T-26, C-10 (the message after
a cut-off or cancelled turn is rejected). Notice: a 400 from a provider on the message after a cut-off turn
(`real-model.ts`, run by hand with a provider's key).

### OpenCode (`@opencode/*` read at 2.4.5, pinned exactly)

OpenCode's packages depend on each other at exact versions, and on `effect`
at an exact version: `@opencode/core@2.4.5` requires `@opencode/plugin@2.4.5`,
`@opencode/util@2.4.5` and `effect@4.1.0`, and the integration's Effect
services must be those OpenCode's modules load. So the peers are pinned
exactly.

**A-27.** OpenCode keeps the interrupted turn's user message in the session,
once a turn took the prompt up, with the part of the reply that streamed
before the interrupt, and the next turn's model request holds them; a prompt
not taken up stays queued and is asked first, alone, by the next turn
(C-3). Breaks: C-3, C-10. Notice: `stop.test.ts` "OpenCode,
cancelled during a model request".

**A-28.** OpenCode's boot sweep (`SessionRestart`, `maxAttempts: Infinity`
here, 10 by OpenCode's default, as pi's restart limit is lifted: Restate's
retry policy decides) adds the synthetic message "The server restarted while
you were working…", fails the turn's running tool calls, and starts a new
step; host close interrupts with reason `shutdown`, which leaves the turn
claimed. A call the model makes again has a new call id and belongs to a new
assistant message. Since 2.4, a restarted server takes over a running call of a
tool listed in `SessionRestart.DurableTools` (a tool made with OpenCode's
`Tool.durable`) instead of failing it; the list is empty by default, and this
package lists none. Breaks: T-28, T-32, C-8. Notice: `opencode-db.test.ts`
"b: resumes a crashed turn". Read: `@opencode/core@2.4.5`
`dist/session/execution/restart.js` `CONTINUE_AFTER_SERVER_RESTART`.

**A-29.** `session.interrupt` stores the turn as interrupted (idle outcome
`interrupted`) and cancels a streaming response; a tool that read the `signal`
of its context is let stop on its own: the signal aborts, and the interrupt
waits for the tool to settle, about 5 s at most (observed), its result then
being the call's; a tool that never read it is interrupted at once; a failed turn ends idle with
outcome `failed`; OpenCode's message list in order `asc` puts a prompt before
its turn's replies and idle marker, also for a message id this package makes.
Breaks: C-3, T-30, T-33. Notice: `stop.test.ts` OpenCode rows; a turn's answer
read from the wrong turn.

**A-30.** A prompt queued (`delivery: 'queue'`) while a resumed turn drains
joins the turn's next model request when it is stored before that request
loads its context, as it is when a boot resumes the turn and the next prompt
follows at once on the unit host; one that arrives after that request is out
starts after the turn's last step, in the same drain, as it does on a Restate
server at 2.4.5, where `ask`'s statements wait behind the boot's own. Breaks:
T-34. Notice:
`opencode-db.test.ts` "d (queue), as observed"; `turns.ts` check 17.

**A-31.** OpenCode 2.4.5 makes a model request with no abort signal of its own,
and through the `fetch` server option; a provider configured with a `fetch` of
its own bypasses it. Breaks: C-3, T-36 (a request not yet streaming would run
on after the host closed). Notice: `stop.test.ts` "before the response starts".

**A-40.** OpenCode's `session.wait` returns once the session has nothing
running, or soon enough that `answerOf`'s 20 ms poll does not spin; the listed
messages include the turn's idle marker by then. Breaks: T-30 (a busy loop, or a
missed end). Notice: CPU use during a long OpenCode turn; the A-40 tests of
`opencode.test.ts`.

**A-43.** OpenCode stores the prompt (its user message, under the given id)
when a turn takes it up, before that turn's first model request. Until then
the prompt is queued and is not a message of the session (`message.get` fails
with `MessageNotFoundError`): a retry after a crash in that gap prompts again,
and OpenCode stores one copy and asks the model once. Breaks: T-29, T-32 (a
crash between them would leave a turn whose message a retry does not find).
Notice: a message asked twice after a crash.

### Authors and model providers

**A-32.** The author builds a tool's idempotency key from the tool call's id
and `ctx.request.id` (pi) or the session's key (LangGraph, U-5), or from
`ctx.request.id` and the call's input (OpenCode, U-9), declares pi tools
`replay: 'safe'` where running again is safe, compiles the LangGraph app with
the checkpointer it is given, installs pi tools and OpenCode plugins before
the first `ask` or `harness()`/`host()`, selects pi extensions by name only
with `withPi.tools` among them, does not remove the request's message from a
LangGraph state mid-run, and names its own tables other than `restate_pi_*`
and `restate_langgraph_*` and its own databases other than `opencode`. A table
of the author's in the database `opencode` makes OpenCode's boot fail with a
plain `Error` ("Database is not empty and has no session table"), which
Restate retries without end; the author's table is left as it was. Breaks:
T-9, T-14, T-17, T-19, T-21, T-27, U-2, U-3, U-9. Notice: a callee invoked
twice; a tool call answered as interrupted; a message asked twice; a thread a
retry does not find; an OpenCode boot failing on every attempt.

**A-33.** LangChain's async context gives a tool's function the callbacks of
its tool run, whose parent run id is the run id the start callback got. Breaks:
U-4 (a `ctx.suspendable` in a LangGraph tool pauses nothing). Notice:
`suspendable.test.ts` LangGraph rows.

**A-34.** A pi tool's park ends its `execute`; pi then commits the park, and
the run waits for the park's wake in pi with no `ctx` call. Breaks: U-8.
Notice: `pi-rules.test.ts` U-8 tests.

**A-35.** Twice `RESTATE_SESSIONS_HEARTBEAT` is below Restate's inactivity
timeout (S-9 lets silence reach just under twice the interval). Breaks: S-9
(kept work cut off by a shutdown). Notice:
`explicit-recovery.ts` runs with a 3 s timeout and a 750 ms interval.

**A-36.** `@restatedev/restate-sdk` stays at 1.18.2: `endpoint.ts` patches
`NodeEndpoint.prototype` and reads `builder.serviceDefinitions`, `keySet` and
`journalValueCodecProvider`. Breaks: every S rule (session objects would not
reach the VM). Notice: `endpoint.test.ts`; `patchEndpoint` throws when a method
is missing.

**A-37.** Restate's per-key queue holds the next invocation of a key until the
current one has completed, all its retries included. Breaks: T-8, T-12 (a retry
would find a later turn's messages). Notice: a turn answered with another
turn's reply.

### Further framework and storage assumptions

**A-38.** What a framework does when a storage statement rejects with
`CancelledError` mid-turn, no scope open. pi: the scheduler's commit fails,
`ask` rejects with pi's `SessionFailed` ("Session failed after a storage
error; close and reopen it"), a plain `Error`, and no tool starts; the
invocation ends with `CancelledError` only through S-22. LangGraph: the held
`putWrites` rejects and the run rejects, no node having run (the step's `put`
had committed); when it is the `put`'s transaction that takes the
cancellation, the writes it held reject with the same `CancelledError`, and
the saver writes nothing more (T-23). OpenCode: only when the rejected
statement is the boot's own first does the boot fail (C-8). In the runs of its
test, a cancellation that arrived while the boot's migration ran went to a
statement of OpenCode's background work (a query of its `project` table),
whose failure OpenCode ignored: the boot completed, and `stoppedBy` opened
already aborted (C-3); the test asserts only what both paths share (the
invocation ends with `CancelledError`, the model is not asked, the session
holds no user message). Breaks: C-11 (a turn would wait until a shutdown, or a
scope kept open would hold the process). Notice: the A-38 tests of
`pi-rules.test.ts`, `langgraph-rules.test.ts` and `opencode.test.ts`.

**A-39.** LangGraph's `recursionLimit` (25 unless the config sets one) ends a
run that keeps stepping with `GraphRecursionError`, which T-24 makes terminal.
Breaks: T-24 (a run that loops would be retried by Restate, asking the model
each time). Notice: `langgraph.test.ts` "ends a run LangGraph's runtime fails
as a retry would again"; the default is a test's constant.

**A-41.** Every method of pi-ai's `Models` takes its options as the third
argument, where `keptModels` puts the stop signal (`OPTIONS = 2`). Breaks: C-1,
U-7 (a request not kept alive, or not stopped, or an argument overwritten).
Notice: `stop.test.ts` pi rows; `slow.test.ts`.

**A-42.** State a lazy read returns is durable (the sessions README lists it
among the assumptions to confirm with the runtime). Breaks: S-2 (a retry could
find a commit later lost). Notice: no check; the crash tests kill processes,
not machines.

**A-44.** Restate answers the database's state reads and acks promptly while
the attempt runs, so a cancellation that waits for a `ctx.db` call under way
(S-20) is delivered soon after. Breaks: S-20 (a cancellation held back for as
long as a wait lasts). Notice: a cancelled invocation slow to end during a
commit.

**A-45.** Two calls of the same handler with the same idempotency key, made
through one keyed client, reach one invocation, as A-9 implies. Breaks: S-29.
Notice: a client reused for two different calls returning the first's result.

**A-49.** LangGraph's `ToolNode` runs only the tool calls of the last AI
message whose id no tool message of the thread answers, and a model provider
gives each tool call an id of its own in a thread. A model that gives a call
the id of a call T-26 answered has that call skipped, and the model is asked
again without its result. Breaks: T-26 (a call after a cut-off turn not
run), T-23. Notice: `langgraph.test.ts` "a model that reuses a cut-off
call's id in the next turn"; a tool the model called that never ran. Read:
`@langchain/langgraph@1.7.3` `dist/prebuilt/tool_node.js` `toolMessageIds`.

### What OpenCode takes from the machine

**A-50.** OpenCode, booted as `openOpenCode` boots it with `machine: true`,
puts what it finds on the machine into the system prompt of its model
requests: the skills (`SKILL.md`) in `~/.claude/skills`, `~/.agents/skills`
and its config directory's `skills`, and in `.claude/skills`,
`.agents/skills` and `.opencode/skills` of the working directory and its
parents, and its config files; and, in an environment block, the working
directory's path, its root, whether it is a git repository, the platform and
OpenCode's temporary directory. Its instruction files (the `AGENTS.md` of its
config directory and those from the working directory up, a `CLAUDE.md` with
its `claude` option, the files an `opencode.json` names) it reads through its
host environment (`Environment`), which the workerd profile replaces with an
unavailable one: none is read, `machine` or not; at 2.2.7, `AGENTS.md` files
and configured instruction files were read. Its config directory
is `$XDG_CONFIG_HOME/opencode` (`~/.config/opencode` without it), fixed when
OpenCode's modules load (the embedded host ignores `OPENCODE_CONFIG_DIR`);
the working directory is `process.cwd()` when the session is created. Read,
not tested: OpenCode also reads its system directory
(`/Library/Application Support/opencode`, `/etc/opencode`) and macOS managed
preferences, and fetches a skill or an instruction file a config names by URL.
What turns this off (T-38), all of OpenCode's own: `Config.configured` with
`project` and `global` off discovers no config file and no `.claude`,
`.agents` or `.opencode` directory (so no skill directory) and no managed
preferences, and with `system` off does not resolve the system directory;
`InstructionDiscovery.configured` with `project` and `global` off reads no
`AGENTS.md`; the environment block is the source keyed `core/environment` of
`InstructionBuiltIns`, beside the date's (its `load` takes the session's
working directory since 2.4, passed on as given). Off, the boot still lists
the working directory's `.opencode/skills` directories and looks at its
config directory's `opencode.json` without opening it (observed with `strace`
in a container); nothing of them reaches a request. The server options cannot do it:
they take `config.project` and `config.claude`, not `global` or `system`.
The embedded host applies `openOpenCode`'s replacements after the server's own,
and the last replacement of a node wins. Breaks: T-38 (a deployment's machine
would change its agents' instructions, and its paths would be sent to the
provider). Notice: a model following instructions nobody gave it; the A-50
tests of `opencode-machine.test.ts`.

**A-51.** OpenCode's boot, as `openOpenCode` boots it, reads and writes the
machine beyond the key's database too: it makes its directories (with the XDG
variables set, as the unit test sets them: `$XDG_DATA_HOME/opencode` and its
`log`, `$XDG_CONFIG_HOME/opencode`, `$XDG_STATE_HOME/opencode`,
`$XDG_CACHE_HOME/opencode/bin`, `$TMPDIR/opencode`; without them, in a
container's run, `~/.cache/opencode` alone at 2.4.5, where 2.2.7 made the
others under the home too), and it stores the working directory with the
session, as its location. Its import of an OpenCode
command line's logins (a migration run on a database's first boot, and on a
later one where it has not run) reads `auth.json` in the data directory of
the `Global` service the database layer is given, and copies its credentials
into the table `credential`; it is the only migration that reads `Global`.
`openOpenCode` gives that layer a `Global` of its own, by OpenCode's key
`@opencode/Global` (`@opencode/util` is not a dependency of this package),
whose directories are a path holding a NUL, which Node's file system calls
refuse before they reach the disk: the import reads nothing and stores
nothing, `machine` or not (T-38). A wrong key would not fail the boot (the
layer would get the app's own `Global`); the test's credential row would come
back. OpenCode's Amazon Bedrock and Google Vertex provider plugins, which are
among its internal plugins, open `~/.aws/config` and `~/.aws/credentials`
(for profile names) and gcloud's `active_config`, configurations and
`application_default_credentials.json` (for projects and regions) when the
files are there (observed with `strace` in a container, at 2.2.7 and 2.4.5,
`machine: false`), as the options of a login form, which OpenCode keeps in
memory; no seam stops these reads but removing the two plugins, which also
removes those providers' setup from the environment. It takes a provider's
key from the environment variable models.dev names for it (such as
`OPENAI_API_KEY`), and replaces `{env:NAME}` in the config with that
variable. Breaks: T-38 (a deployment would store its machine's OpenCode
logins in every key's state). Notice: rows in `credential`; OpenCode's
directories under the home; the A-51 tests of `opencode-machine.test.ts`.

## 7. Known limits and open decisions

`@restatedev/agents` integrates pi (`@restatedev/agents/pi`), LangGraph (`@restatedev/agents/langgraph`) and OpenCode (`@restatedev/agents/opencode`).

| Rule             | What happens today                                                                                                                                                                                                                                                                                                                                                                                                | Alternative                                                                                                                                                                                                                         |
| ---------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| S-24, C-7        | A cancellation after a suspension ends the turn, but the call the invocation was suspended on is not cancelled and runs to its end.                                                                                                                                                                                                                                                                               | Record the calls in flight (their invocation ids) in the database, and cancel them in the next attempt.                                                                                                                             |
| S-18             | A call the handler does not await takes the cancellation (its result rejects), so the next `ctx.db` call is not failed and a handler that returns answers.                                                                                                                                                                                                                                                        | Count only awaited results as delivery, or always owe the cancellation to the next call.                                                                                                                                            |
| S-14             | A database call made once the attempt's end closed its session fails with a plain `Error`, not `AttemptShutDown`; a call already waiting on Restate as the attempt ends may get either, whichever reaches it first.                                                                                                                                                                                               | Map a call on a session closed by the attempt's end to `AttemptShutDown`.                                                                                                                                                           |
| S-34             | `SqlError` is not exported, so `cause instanceof SqlError` is not possible.                                                                                                                                                                                                                                                                                                                                       | Export it.                                                                                                                                                                                                                          |
| T-13             | A pi model request cut off four times (crashes or attempt ends), or failed and cut off four times in all, ends the turn with a `TerminalError`, though `restartLimit` is `Infinity`; the turn is never answered.                                                                                                                                                                                                  | Raise `settings.retry.maxRetries` in `kept`, or count cut-offs apart from model errors.                                                                                                                                             |
| T-6              | `messages()` writes the framework's tables on a key where they are missing or behind.                                                                                                                                                                                                                                                                                                                             | Read without migrating, returning `[]` when the tables are missing.                                                                                                                                                                 |
| T-4              | Use after the closure ended is a plain `Error`, which Restate retries.                                                                                                                                                                                                                                                                                                                                            | A `TerminalError`.                                                                                                                                                                                                                  |
| S-12             | After a handler's end is written, the stop signal and `attemptCompletedSignal` abort with `AttemptShutDown`, which names a shutdown.                                                                                                                                                                                                                                                                              | A reason that names the attempt's normal end.                                                                                                                                                                                       |
| S-37             | A `ctx.db` call from work started before a transaction, which its body awaits, deadlocks instead of being refused.                                                                                                                                                                                                                                                                                                | Track the calls queued before the transaction, and refuse an await of one inside the body.                                                                                                                                          |
| S-40             | An invocation cancelled while its handler waits with nothing keeping it alive is restarted at every inactivity timeout as well (each next attempt starts with the cancellation owed, which nothing takes while it waits), and logs no warning.                                                                                                                                                                    | Log the warning for it too, naming the owed cancellation: the package's (`AttemptDriver.endedUnkept` drops the cancellation's guard). That such an invocation is restarted at all, and not ended as cancelled, is Restate's (A-14). |
| A-48             | A background compaction pi starts is aborted when the closure ends unless it finished first: with short turns, each turn past the threshold pays for a cut-off summarization request until pi compacts inside a turn.                                                                                                                                                                                             | Wait for pi's background tasks before closing (pi 1.8.0's `waitForIdle` does not cover them); today, `settings.compaction.backgroundTokens: 0`.                                                                                     |
| A-13, C-8        | A cancellation of an invocation that waits for its retry takes effect only when the retry is due.                                                                                                                                                                                                                                                                                                                 | Restate's to change; keep retry delays short.                                                                                                                                                                                       |
| T-3, T-16        | An explicit request id whose run its invocation left in flight (cancelled, killed) is aborted by the next invocation, so a later `ask` under that id rejects with `unanswered: aborted`; pi on another host would resume the run and answer it.                                                                                                                                                                   | Keep the run of a live input whose id the new `ask` names: decided at `ask`, after `harness()` has aborted.                                                                                                                         |
| T-3              | Two closures at once on a key's storage are not supported. When both open before either writes, pi refuses the second's first commit with a plain `Error`, and Restate retries the invocation; a closure opened while the other's run is in flight may run that run's tasks again, or abort it (read in pi, not observed).                                                                                        | Share one writing Harness per attempt across closures.                                                                                                                                                                              |
| T-3              | When the first of asks made at once ends unanswered, the second never settles (pi's `afterFailedRun: 'keep'` keeps it queued), in every retry; unless the closure fails with the first's error, the invocation waits until it is cancelled or killed, the key's later invocations behind it, and the next one then aborts the queued input.                                                                       | `afterFailedRun: 'withdraw'` as `withPi`'s default, so the queued asks reject; today an author's `settings` can set it.                                                                                                             |
| T-3, T-12        | A request id that differs between attempts (a random one) is not found by the retry: the message makes two turns, and a tool the model calls runs in each.                                                                                                                                                                                                                                                        | None in `withPi`, which gives pi the id as it is: an id the same on every attempt.                                                                                                                                                  |
| T-12             | A closure that stays open after its `ask` runs a later closure's cut-off run in its own Harness: the request is cut off again at its end, and a tool installed only in the later closure ends "interrupted".                                                                                                                                                                                                      | Share one writing Harness per attempt across closures.                                                                                                                                                                              |
| T-16, T-6, T-18  | An attempt whose check found another writer or none, that has written nothing since and opens pi's storage again (another closure, `messages()`), commits the writer row in the migrations' transaction: one commit more.                                                                                                                                                                                         | Record the row only in a transaction that changes pi's tables.                                                                                                                                                                      |
| T-24, T-15, T-33 | A failed model request: LangGraph retries through Restate, without limit, one that failed with a 408, 409, 425, 429 or 5xx status or none (a network error), and ends the turn at once on a refusal; pi ends the turn with a `TerminalError` once its retry policy gives up; OpenCode retries the step itself, up to 10 times (about 84 s), and then ends the turn with a `TerminalError` (`unanswered: failed`). | Make LangGraph's model failures terminal after a number of attempts, or make pi's retryable.                                                                                                                                        |
| T-26             | LangGraph's `ask` answers open tool calls with a synthetic error message, appended out of position for calls before the last message; the answer says nothing of what a cut-off tool had done.                                                                                                                                                                                                                    | Remove the unanswered calls, or insert each answer after its call.                                                                                                                                                                  |
| T-21             | LangGraph finds its retry by the message's id in the thread; a graph that removes the message asks it again.                                                                                                                                                                                                                                                                                                      | Record the request id outside the messages channel (checkpoint metadata or a table).                                                                                                                                                |
| T-37             | A LangGraph view whose session was reopened lacks the checkpointer's tables on a key whose stored database has none.                                                                                                                                                                                                                                                                                              | Forget the saver's ensured schema when the session it ran on ends.                                                                                                                                                                  |
| T-3, T-21        | Two LangGraph asks made at once on one thread are two runs from one checkpoint: both answered, and the thread keeps only the run stored last.                                                                                                                                                                                                                                                                     | Queue the asks of a closure on a thread, as pi does.                                                                                                                                                                                |
| T-21             | A LangGraph `ask` under the id of a message whose run never ended and that another message followed returns the last message before the next one: the message itself, or T-26's error answer, as if it were the answer.                                                                                                                                                                                           | Reject such an `ask`, or return what the run's last AI message said; either is a choice LangGraph does not make.                                                                                                                    |
| T-21             | `ask` tells a LangGraph turn by its human message: a graph whose node adds a human message during the run, cut off after it, is not resumed by the retry, which returns the last message before the node's.                                                                                                                                                                                                       | Find the run by its input checkpoint (LangGraph's metadata `source: 'input'`) rather than by the human messages.                                                                                                                    |
| T-40             | What a LangGraph tool or node does (its calls, spans and commits) is beside its span, not under it: LangChain's callbacks open the spans, and nothing runs inside one.                                                                                                                                                                                                                                            | Run each tool's function inside its span (wrap the graph's tools), as `keptTools` does in pi.                                                                                                                                       |
| T-34, C-8        | OpenCode resumes a turn left by an invocation that was never retried, and the next message joins it or follows it.                                                                                                                                                                                                                                                                                                | Interrupt claimed turns of other requests before prompting, as pi's `abortLeft` does.                                                                                                                                               |
| T-34, U-9        | The tools of an OpenCode turn left by another invocation run under the next invocation's `ctx`: a key made of the request id differs, so a call the left turn made is made again under a new key.                                                                                                                                                                                                                 | Interrupt claimed turns of other requests before prompting (the T-34, C-8 row).                                                                                                                                                     |
| U-9              | OpenCode makes a cut-off tool call again under a new call id: the examples key a call by the invocation and its input, so two calls of one tool with the same input in one invocation are one callee invocation, and a call made again with another input is a new one.                                                                                                                                           | Rejoin calls by tool and input in the integration, as the earlier agents layer did, or a key OpenCode would keep across its resume.                                                                                                 |
| U-6              | `ctx.suspendable` has no effect in an OpenCode tool.                                                                                                                                                                                                                                                                                                                                                              | None while OpenCode cannot pick up a suspended tool call.                                                                                                                                                                           |
| C-3, C-10, A-43  | A cancellation after an OpenCode prompt was submitted and before OpenCode took it up leaves the prompt queued: the next invocation's turn asks the model the cancelled message first, alone.                                                                                                                                                                                                                      | Remove the queued prompt at the interrupt.                                                                                                                                                                                          |
| A-32             | A table of the author's in the database `opencode` makes every boot fail with a plain `Error`, which Restate retries without end.                                                                                                                                                                                                                                                                                 | Make that refusal a `TerminalError`.                                                                                                                                                                                                |
| A-51, T-38       | OpenCode's boot still reads the machine's AWS and gcloud configuration and credential files when they are there (its Bedrock and Vertex plugins, for a login form kept in memory), makes its directories, and stores the working directory as the session's location.                                                                                                                                             | Remove the two plugins (a plugin `remove` operation of a plugin source of `openOpenCode`'s own), losing those providers' setup from the environment; a location of the integration's own.                                           |
| T-41             | OpenCode reports a model request's end by an event that reaches the plugin a moment after it is sent, so a model request's span can end a moment after the step's first tool call starts; a title request is not shown.                                                                                                                                                                                           | A hook at a model request's end in OpenCode.                                                                                                                                                                                        |

### Rules this document states inexactly

These rules are stated more strongly than the code behaves, or their tests would not notice if they were false; each is listed with what holds.

| Rule | What the rule says                                                                                        | What holds instead                                                                                                                                                                                                                                                                                                                                           |
| ---- | --------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| T-18 | Without a writing Harness, `messages()` opens a read-only Harness.                                        | A failed open of `harness()` is kept for the rest of the closure: a later `harness()`, `ask` or `messages()` rejects with the first error and opens nothing.                                                                                                                                                                                                 |
| T-35 | Without a writing host, `messages()` boots a host with `restart: 'none'`.                                 | A failed boot of `host()` is kept for the rest of the closure: a later `host()`, `ask` or `messages()` rejects with the first error and boots nothing.                                                                                                                                                                                                       |
| C-3  | The wait ends when `answerOf` sees the turn's idle marker, and the invocation ends with `CancelledError`. | A cancellation that arrives after the turn went idle `succeeded`, while `stoppedBy`'s scope is still open, is delivered and interrupts, but `answerOf` then reads `succeeded` and returns the reply: the invocation answers with it. No rule covers this window (C-9 has no scope open).                                                                     |
| U-1  | A model request's scope (`openScope`) is not paused by anything.                                          | Only the streaming requests (`stream`, `streamSimple`, `streamDeferred`) open an `openScope`. `complete`, `completeSimple`, `fetchDeferred`, `generateImages` and `classify` run in `ctx.stoppable` (`cancelDeferred` in `ctx.working`), a scope of the async context, so a `ctx.suspendable` inside the request pauses it.                                  |
| T-4  | After the closure has settled, `ask`, `messages`, `harness` and `host` reject with a plain `Error`.       | `ended` is set only when the factory resumes after the closure's promise, so a call made in a microtask as the closure returns is not refused. In pi such an `ask` opens the Harness after the closure settled and fails with pi's "Session is closed".                                                                                                      |
| C-6  | The callee's invocation is cancelled before the function's end is written.                                | The driver issues the cancellations before it writes the end, but no test tells that order from the other (S-23).                                                                                                                                                                                                                                            |
| C-1  | pi stores the aborted response as the run's failure.                                                      | pi does so (A-19), but no test observes the stored failure: the tests see the request aborted, the invocation cancelled and the history without a reply.                                                                                                                                                                                                     |
| S-5  | The addon opens a view's session as a reader, which refuses a write too; either alone refuses it.         | Only `PRAGMA query_only = 1` refuses a writing statement: a session the addon opens as a reader, without the PRAGMA, takes the write and reads it back. What the reader changes is the view's store, which refuses to store a write (`refusedWrite`; on the VM, "a view writes no state").                                                                   |
| T-24 | Only the errors it lists become terminal; a refused request is a model request's.                         | A `TerminalError` thrown in the closure stays terminal (`terminalOf(error) ?? error`). Once a cancellation was delivered, any error ends the invocation with `CancelledError` (S-22). A model request's error is marked only by `KeepRunAlive`: a model request whose run does not have it among its callbacks is not seen, and its refusal stays retryable. |
| T-26 | Each tool call of any AI message that no `ToolMessage` answers gets an error answer.                      | A tool call without an `id` gets none: `answersToOpenCalls` skips it.                                                                                                                                                                                                                                                                                        |

**Rules whose tests are weaker than the rule.** Each line names a change of the source that makes the rule false and that the rule's tests do not notice.

| Rule                     | Change the tests do not notice                                                                                                                                                                                                                                         |
| ------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| C-1, C-2, C-5, C-6, C-11 | In pi and LangGraph, `openScope` opening a scope that is not stoppable, so a cancellation is owed instead of delivered to the request's or tool's scope.                                                                                                               |
| C-5                      | `KeepRunAlive.handleToolError` doing nothing, so a tool's scope is released only at the closure's end: the tests count open scopes after `releaseAll`.                                                                                                                 |
| C-6                      | Removing `cancelPreviousCalls` from `AttemptDriver.cancelled`: the host of `packages/agents`' unit tests cancels no callee (the S-18 and S-23 tests notice it).                                                                                                        |
| T-10                     | Dropping `?? Infinity` for `settings` given as a function: no test reads that form's restart limit (nor do U-3's and T-13's).                                                                                                                                          |
| U-7                      | Removing `streamDeferred`, `fetchDeferred`, `generateImages` or `classify` from `keptModels`' sets: no test makes those requests (the A-41 test only lists the methods).                                                                                               |
| S-26                     | Dropping `scope.stop === this` from `Stop.#enclosing`, so a `ctx.suspendable` pauses an enclosing scope of another attempt.                                                                                                                                            |
| S-40                     | Logging the warning for a view's attempt too (dropping the `entry.view` check in `serveSession`): no test restarts a view.                                                                                                                                             |
| C-11                     | OpenCode's `ask` refusing to create the session or to submit the prompt once a cancellation is owed: since 2.4 a background statement of OpenCode's may take the cancellation first, so the test asserts only the `CancelledError` and that no model request was made. |
| T-6                      | OpenCode's read committing more than its lease row: the test asserts that a read commits and changes no message, not what it writes.                                                                                                                                   |

## 8. Where each rule is tested

The table below is generated, not written: `packages/agents/test/semantics.test.ts`
makes it from the ids this document defines and the tags of the tests. A tag
is an id in square brackets at the start of a unit test's title in
`packages/sessions/test` or `packages/agents/test` (several as `[S-3][T-1]`), or
of a real-server check: a label in `packages/e2e/*.ts` (as `[S-3, T-1]`; `|`
and `/` also separate ids), or a test title in `packages/e2e/test/*.test.ts`. The test fails when a tag names an id this document does not
define; when an id has neither a unit test nor a `not unit-testable` reason
below, or neither a real-server check nor a `no real-server check` reason
below (every id needs both, or a reason: S and A ids too); when a reason
stands beside a test of its kind; and when the table differs from the one it
makes. After changing a tag or a reason, refresh the table with
`UPDATE_SEMANTICS=1 pnpm --filter @restatedev/agents exec vitest run test/semantics.test.ts`.

- A tag on a unit test means that at least one change of the source that
  makes the rule false fails the tests of its rule. It does not show that
  every such change would:
  [section 7](#rules-this-document-states-inexactly) lists the rules where one
  is known not to. A tag on a real-server check means its assertions were read
  against the rule, since Restate cannot be mutated. A clause no test can show
  is written as such in the rule itself.
- Unit tests are named by their path under `packages/`. They run attempts
  without the VM and without Restate (`packages/sessions/test/support.ts`, and
  `packages/agents/test/attempt.ts` over it), and their host cancels no callee. A
  rule that needs the protocol's wire has no unit test: it is checked against
  the runtime.
- Real-server checks are files of `packages/e2e`: the vitest tests of
  `test/*.test.ts` run against the runtime image in a container
  (testcontainers, `pnpm --filter e2e test:e2e`); `turns.ts`,
  `explicit-recovery.ts`, `concurrency.ts` and `crash.ts` start the image's
  `restate-server` themselves. All run in CI; `real-model.ts` needs a model
  provider's key and is run by hand. A check's label prints when it runs;
  `crash.ts`'s are its assertions' messages.
- `turns.ts` check 26 (a run left by an invocation cancelled while
  suspended, under explicit ids) shows that a left run is not resumed: it
  would pass as well if every live run were aborted, a retry's own included.
  That a retry keeps its own run is checks 25 and 27; 27 also fails if an
  invocation that aborted a left run does not record itself as the writer.

Reasons, one line each (`- <ids>: not unit-testable: <reason>` or
`- <ids>: no real-server check: <reason>`), which the table repeats:

- S-1, S-2, S-3, S-10, S-11, S-12, S-16, S-17, S-21, S-23, S-24, S-27, S-28, S-30, S-33, S-39: not unit-testable: decided between the driver, the VM and Restate on the protocol's wire, which only the runtime speaks; the unit tests run attempts without shared-core's VM (`driver.test.ts` drives the driver on a VM of its own, for which waits a cancellation takes), so these are checked against the runtime image (`test/*.test.ts`).
- A-2, A-3, A-5, A-6, A-7, A-8, A-9, A-10, A-11, A-14, A-45: not unit-testable: what Restate does with an attempt's messages; no unit test has Restate.
- A-35: not unit-testable: a deployment's heartbeat setting against Restate's inactivity timeout; the interval this package works out is S-9's, unit-tested.
- A-42: not unit-testable: the durability of what Restate stores; no unit test has Restate.
- A-44: not unit-testable: how promptly Restate answers the database's reads and commits; no unit test has Restate.
- A-13: not unit-testable: when Restate starts the next attempt after a cancellation is Restate's, and no unit test has Restate; the repository's side, a retry that starts with the cancellation owed, is S-21's.
- A-26: not unit-testable: what a model provider accepts; only a real provider shows it (`real-model.ts`).
- A-37: not unit-testable: Restate's per-key queue; the repository's side, registering handlers as exclusive, is S-4's.
- S-35: no real-server check: what the session does after the function settles (the other databases end, then the object's is saved) is decided in the process, and Restate sees only the commits; the unit tests run it over a store of their own.
- T-1, T-4, T-5, T-9, T-10, T-17, T-18, T-19, T-20, T-27, T-31: no real-server check: decided in the process by the integration over its framework, with no message to or from Restate of its own; the unit tests run the same code and the framework itself.
- A-25: no real-server check: pi's read inside `ask` follows the stored answer by a few microtasks, a window a real server cannot be made to hold open; the unit tests hold it. C-9's other clause, an owed cancellation that nothing of the closure takes, is `turns.ts` check 21.
- C-11, A-38: no real-server check: the window with no scope open mid-turn lasts while the framework stores a step, milliseconds a real server cannot be made to hold on purpose, and neither pi nor LangGraph nor OpenCode offers a hook to wait in between two steps; the unit tests hold it open with a held acknowledgement.
- T-37: no real-server check: needs a view's session retired by a storage error, which a real server cannot be made to give a view on purpose; the unit test makes one by hand.
- A-44: no real-server check: needs a cancellation that arrives while a `ctx.db` call waits on Restate, a window a real-server check cannot hit on purpose; the unit tests play Restate's acks by hand.
- U-8: no real-server check: what is pi's (the park closes the scope, the commit after it, the reopen) is in the process and unit-tested; what is Restate's (the shutdown after the inactivity timeout, the next attempt at once) is S-11's and A-14's, checked by `explicit-recovery.ts` check 6.
- A-15, A-18, A-21, A-24, A-33, A-34, A-39, A-40, A-43, A-47, A-48, A-49: no real-server check: a framework's own behaviour in the process, at the version this document names; Restate takes no part, and the unit tests run the framework itself.
- A-50, A-51, T-38: no real-server check: what OpenCode reads and writes on the machine is the process's, not Restate's, and what reaches the key's database is decided in the process; the unit test gives OpenCode a home, working directory and XDG directories of its own and reads the model's requests and the database after, which a real-server check would only repeat.
- A-42: no real-server check: needs a machine failure (state Restate acked, lost with its machine); the crash suites kill processes, not machines.

<!-- prettier-ignore -->
| Id | Unit tests | Real-server checks | Not unit-testable | No real-server check |
| --- | --- | --- | --- | --- |
| S-1 |  | `concurrency.ts` "a retried attempt starts over, and reads what the one before committed"; `explicit-recovery.ts` "work outside working past the inactivity timeout is cut off, and the next attempt starts at once"; `test/protocol.test.ts` "a restarted attempt runs the handler again from what is stored"; `test/semantics.test.ts` "a retry runs from the first line with a new context and database, finds what was committed, and makes the call again" | decided between the driver, the VM and Restate on the protocol's wire, which only the runtime speaks; the unit tests run attempts without shared-core's VM (`driver.test.ts` drives the driver on a VM of its own, for which waits a cancellation takes), so these are checked against the runtime image (`test/*.test.ts`). |  |
| S-2 |  | `concurrency.ts` "a retried attempt starts over, and reads what the one before committed"; `crash.ts` "the bank neither made nor lost money"; `explicit-recovery.ts` "work outside working past the inactivity timeout is cut off, and the next attempt starts at once"; `test/protocol.test.ts` "runs a handler, commits its database and its send as one atomic group, and answers"; `test/semantics.test.ts` "a retry runs from the first line with a new context and database, finds what was committed, and makes the call again" | decided between the driver, the VM and Restate on the protocol's wire, which only the runtime speaks; the unit tests run attempts without shared-core's VM (`driver.test.ts` drives the driver on a VM of its own, for which waits a cancellation takes), so these are checked against the runtime image (`test/*.test.ts`). |  |
| S-3 |  | `turns.ts` "a model request longer than the inactivity timeout is answered by the first attempt (counted by its ctx.request.id), asked once"; `test/semantics.test.ts` "a retry runs from the first line with a new context and database, finds what was committed, and makes the call again" | decided between the driver, the VM and Restate on the protocol's wire, which only the runtime speaks; the unit tests run attempts without shared-core's VM (`driver.test.ts` drives the driver on a VM of its own, for which waits a cancellation takes), so these are checked against the runtime image (`test/*.test.ts`). |  |
| S-4 | `sessions/test/options.test.ts` "for a handler with none, one with its own, one with an output serde and a view, of an object with options and of one without"; `sessions/test/options.test.ts` "on an endpoint with default service options, under the object's and the handler's own"; `sessions/test/options.test.ts` "state, enableLazyState and onJournalMismatchErrors: on a handler or the object when it is defined, in the endpoint's default service options once a session object is bound"; `sessions/test/options.test.ts` "use the calling handler's serde, else its object's, as the SDK's clients do"; `sessions/test/semantics.test.ts` "a handler is registered as an exclusive handler of a virtual object, a view as a shared one, both on the explicit recovery protocol" | `crash.ts` ": available …, sold …"; `turns.ts` "a second message sent while a turn runs is answered after it; the history holds both turns in order"; `turns.ts` "a history read while a turn runs answers after the turn (a handler), with its answer"; `turns.ts` "a history read while a turn runs answers at once (a view), without the running turn's answer"; `test/endpoint.test.ts` "declares the session objects on the explicit recovery protocol, and the SDK keeps its journaled services"; `test/options.test.ts` "the object's serde decodes the input and encodes the output, as discovery declares"; `test/options.test.ts` "the endpoint's default serde does, for an object that sets none"; `test/options.test.ts` "the object's hooks wrap each attempt: the handler interceptor runs around the function"; `test/options.test.ts` "a hook's handler interceptor and its next() reject with what ended the attempt, while the function runs on" |  |  |
| S-5 | `sessions/test/reader.test.ts` "refuses a write, which no attempt would keep"; `sessions/test/schema.test.ts` "reads a key never written as empty tables, in a shared handler, storing nothing"; `sessions/test/session-object.test.ts` "a context has the key, the request, the database, calls, cancel, working, stoppable, suspendable and span; a view no sends, working or span, and reads only"; `sessions/test/session-object.test.ts` "a view's write fails, rather than vanish"; `sessions/test/session-object.test.ts` "sendSignal from a view's context throws a TerminalError: a view sends nothing" | `test/protocol.test.ts` "a view reads its invocation state; its writes and a signal it sends throw a TerminalError, and nothing is sent"; `test/semantics.test.ts` "a view reads empty tables on a key never written, and a write through it fails with a TerminalError" |  |  |
| S-6 | `sessions/test/semantics.test.ts` "the object preloads the database head alone, and reads every other key lazily" | `concurrency.ts` "a view reads the database as of its start: a commit made before its first read is not in it"; `crash.ts` ", read …: available …, out …"; `crash.ts` ": a view's two reads" |  |  |
| S-7 | `sessions/test/semantics.test.ts` "an exclusive attempt opens its database as it starts; a view, and a database from database(), only on their first call" | `crash.ts` "each transfer on both keys or neither"; `test/commits.test.ts` "a database from database(ctx.db, name) keeps its rows through checkpoints and garbage collection, under keys of its own" |  |  |
| S-8 | `sessions/test/stop.test.ts` "count while open, and tell the first one opening"; `sessions/test/stop.test.ts` "a working scope whose work throws is closed: it counts no more, and the error is the work’s" | `explicit-recovery.ts` "work in working past the inactivity timeout answers in one attempt: the heartbeat kept it alive"; `explicit-recovery.ts` "work in working beside an outstanding call answers in one attempt"; `turns.ts` "a model request longer than the inactivity timeout is answered by the first attempt (counted by its ctx.request.id), asked once"; `turns.ts` "a tool's own work longer than the inactivity timeout runs once, in one attempt"; `test/semantics.test.ts` "work in ctx.working longer than the timeout answers in one attempt; outside it, the attempt is shut down and restarted" |  |  |
| S-9 | `sessions/test/driver.test.ts` "is worked out once, when the attempt starts"; `sessions/test/driver.test.ts` "is never longer than a timer holds, whatever the inactivity timeout or RESTATE_SESSIONS_HEARTBEAT"; `sessions/test/options.test.ts` "on an endpoint with default service options, under the object's and the handler's own"; `sessions/test/semantics.test.ts` "is a third of the handler’s inactivity timeout, else its object’s, else of a minute"; `sessions/test/semantics.test.ts` "RESTATE_SESSIONS_HEARTBEAT overrides it when it is a positive number, and only then" | `explicit-recovery.ts` "work in working past the inactivity timeout answers in one attempt: the heartbeat kept it alive"; `explicit-recovery.ts` "work in working beside an outstanding call answers in one attempt"; `turns.ts` "a model request longer than the inactivity timeout is answered by the first attempt (counted by its ctx.request.id), asked once"; `test/semantics.test.ts` "work in ctx.working longer than the timeout answers in one attempt; outside it, the attempt is shut down and restarted" |  |  |
| S-10 |  | `explicit-recovery.ts` "work outside working past the inactivity timeout is cut off, and the next attempt starts at once"; `turns.ts` "without the keep-alive (NO_KEEPALIVE), the same request is cut off and made again"; `test/semantics.test.ts` "work in ctx.working longer than the timeout answers in one attempt; outside it, the attempt is shut down and restarted" | decided between the driver, the VM and Restate on the protocol's wire, which only the runtime speaks; the unit tests run attempts without shared-core's VM (`driver.test.ts` drives the driver on a VM of its own, for which waits a cancellation takes), so these are checked against the runtime image (`test/*.test.ts`). |  |
| S-11 |  | `concurrency.ts` "a suspension resumes on the first of two pending operations"; `concurrency.ts` "no invocation of a session object is left suspended or unfinished: every one Restate suspended was woken again"; `explicit-recovery.ts` "work outside working past the inactivity timeout is cut off, and the next attempt starts at once"; `explicit-recovery.ts` "a wait on a call outside working suspends, and the next attempt starts when the call answers"; `turns.ts` "without the keep-alive (NO_KEEPALIVE), the same request is cut off and made again"; `turns.ts` "no invocation of a session object is left suspended or unfinished: every one Restate suspended was woken again"; `test/logging.test.ts` "an attempt that waits with nothing keeping it alive: Restate restarts it at its inactivity timeout, the next waits again, and each restarted attempt logs one warning"; `test/protocol.test.ts` "a call that outlives its attempt is answered to the next one, by its idempotency key"; `test/protocol.test.ts` "a restarted attempt runs the handler again from what is stored"; `test/semantics.test.ts` "the same call inside ctx.suspendable suspends; the answer starts the next attempt, which reaches it by its key"; `test/semantics.test.ts` "silent with a call it does not await still outstanding, the attempt is shut down and suspends; the result wakes the invocation" | decided between the driver, the VM and Restate on the protocol's wire, which only the runtime speaks; the unit tests run attempts without shared-core's VM (`driver.test.ts` drives the driver on a VM of its own, for which waits a cancellation takes), so these are checked against the runtime image (`test/*.test.ts`). |  |
| S-12 |  | `test/commits.test.ts` "an attempt that ends with its commit in flight, …: the function sees AttemptShutDown, the next attempt finds the commit once, and its send is made once"; `test/commits.test.ts` "a transaction that only sends, its attempt ended by …: the function sees AttemptShutDown, Restate runs the invocation again, and each attempt that committed made its send (… invocations)"; `test/protocol.test.ts` "a SIGTERM ends the attempt with an unasked shutdown, and Restate restarts it at once"; `test/semantics.test.ts` "at a shutdown the stop signal aborts before the request’s signal, with the one error; afterwards rpc rejects with it, a send is dropped, a new scope is aborted, and the database is closed"; `test/semantics.test.ts` "with a call pending at a shutdown, the handler sees the stop signal, then the request’s signal, then the call’s rejection, one error; a send and a cancel after it reach nothing; the next attempt runs while the first function still does"; `test/semantics.test.ts` "a handler that starts a call and returns answers; the call rejects at the end with the end's error, and its rejection, which the handler never handles, is not reported unhandled"; `test/semantics.test.ts` "after the value is written the stop signal and then the request’s signal abort with AttemptShutDown, after a retryable error with AttemptFailed" | decided between the driver, the VM and Restate on the protocol's wire, which only the runtime speaks; the unit tests run attempts without shared-core's VM (`driver.test.ts` drives the driver on a VM of its own, for which waits a cancellation takes), so these are checked against the runtime image (`test/*.test.ts`). |  |
| S-13 | `sessions/test/attempt-end.test.ts` "a statement a transaction body makes once the attempt ended does not run, and the transaction does not commit: the next attempt finds nothing"; `sessions/test/attempt-end.test.ts` "a transaction body that returns once the attempt ended, its statements made before: the transaction does not commit"; `sessions/test/attempt-end.test.ts` "the handler’s session is not saved once the attempt ended, wherever the end falls as the handler returns"; `sessions/test/attempt-end.test.ts` "the attempt ending during schema application stops remaining steps and commits nothing (a view: %s)"; `sessions/test/attempt-end.test.ts` "a transaction queued behind a slow in-flight statement does not begin or run its body once the attempt ended"; `sessions/test/attempt-end.test.ts` "a commit that fails because the attempt ended does not call rollback on the addon"; `sessions/test/attempt-end.test.ts` "the end between Attempt.close reading closed and the queued save does not call save on the addon and still closes the session" | `test/logging.test.ts` "an attempt that suspends in ctx.suspendable: no line; the next attempt answers"; `test/logging.test.ts` "an attempt that suspends, and whose function then throws an error of its own: no line; the next attempt answers"; `test/logging.test.ts` "an attempt that suspends on a call awaited outside any scope: no line; the next attempt answers"; `test/logging.test.ts` "an attempt that suspends on a call whose callee sleeps durably, outside any scope and in ctx.suspendable: no line; the next attempt answers"; `test/logging.test.ts` "an attempt that suspends on a signal read outside any scope: no line; the signal starts the next attempt, which answers"; `test/logging.test.ts` "a pi turn that suspends in its tool's ctx.suspendable: no line; the next attempt answers"; `test/logging.test.ts` "a LangGraph turn that suspends in its tool's ctx.suspendable: no line; the next attempt answers"; `test/semantics.test.ts` "at a shutdown the stop signal aborts before the request’s signal, with the one error; afterwards rpc rejects with it, a send is dropped, a new scope is aborted, and the database is closed"; `test/semantics.test.ts` "a database call made after the attempt ended does not run: the first on an open session rejects with "the database is closed", the next with AttemptShutDown, in an abort listener of the stop signal or of the end, or later; in a transaction body, its statement does not run and it does not commit; the next attempt finds nothing written"; `test/semantics.test.ts` "with a call pending at a shutdown, the handler sees the stop signal, then the request’s signal, then the call’s rejection, one error; a send and a cancel after it reach nothing; the next attempt runs while the first function still does" |  |  |
| S-14 | `sessions/test/attempt-end.test.ts` "a statement a transaction body makes once the attempt ended does not run, and the transaction does not commit: the next attempt finds nothing"; `sessions/test/attempt-end.test.ts` "a transaction body that returns once the attempt ended, its statements made before: the transaction does not commit"; `sessions/test/attempt-end.test.ts` "a call made in an abort listener of the stop signal at the end does not run: the stop signal aborts before the request’s signal"; `sessions/test/attempt-end.test.ts` "the session’s open, the attempt ending while it is in progress, makes no call once the attempt ended (a view: %s)"; `sessions/test/attempt-end.test.ts` "the handler’s session is not saved once the attempt ended, wherever the end falls as the handler returns"; `sessions/test/attempt-end.test.ts` "the attempt ending during schema application stops remaining steps and commits nothing (a view: %s)"; `sessions/test/attempt-end.test.ts` "a transaction queued behind a slow in-flight statement does not begin or run its body once the attempt ended"; `sessions/test/attempt-end.test.ts` "a commit that fails because the attempt ended does not call rollback on the addon"; `sessions/test/attempt-end.test.ts` "the end between Attempt.close reading closed and the queued save does not call save on the addon and still closes the session" | `test/commits.test.ts` "a transaction that only sends, its attempt ended by …: the function sees AttemptShutDown, Restate runs the invocation again, and each attempt that committed made its send (… invocations)"; `test/semantics.test.ts` "at a shutdown the stop signal aborts before the request’s signal, with the one error; afterwards rpc rejects with it, a send is dropped, a new scope is aborted, and the database is closed"; `test/semantics.test.ts` "a database call made after the attempt ended does not run: the first on an open session rejects with "the database is closed", the next with AttemptShutDown, in an abort listener of the stop signal or of the end, or later; in a transaction body, its statement does not run and it does not commit; the next attempt finds nothing written" |  |  |
| S-15 | `sessions/test/stop.test.ts` "opened after the attempt’s end, has its signal aborted already, with the end"; `sessions/test/stop.test.ts` "a stoppable one takes the cancellation, and its signal aborts only while it is open"; `sessions/test/stop.test.ts` "the stop signal aborts once: after a cancellation the attempt’s end leaves its reason; ctx.stoppable hands that signal, which aborts after its function settled, where a released scope’s signal does not" | `turns.ts` "cancelled during a tool's own work: the work stopped, ends cancelled at once"; `test/semantics.test.ts` "at a shutdown the stop signal aborts before the request’s signal, with the one error; afterwards rpc rejects with it, a send is dropped, a new scope is aborted, and the database is closed"; `test/semantics.test.ts` "the stop signal aborts with the CancelledError; the stop is stored, and a handler that then fails ends as cancelled" |  |  |
| S-16 |  | `concurrency.ts` "a cancellation reaches every pending operation"; `test/protocol.test.ts` "a suspended invocation wakes on its cancellation, and the next attempt knows it from the start"; `test/semantics.test.ts` "an invocation suspended by an attempt that knew of the cancellation stays suspended until a result its attempt waited for arrives; the call made after the cancellation is neither failed nor cancelled" | decided between the driver, the VM and Restate on the protocol's wire, which only the runtime speaks; the unit tests run attempts without shared-core's VM (`driver.test.ts` drives the driver on a VM of its own, for which waits a cancellation takes), so these are checked against the runtime image (`test/*.test.ts`). |  |
| S-17 |  | `test/options.test.ts` "with the object's explicitCancellation a call held through a cancellation answers the handler"; `test/semantics.test.ts` "with explicitCancellation the signal aborts and nothing else: the write and the call after it land, and the handler answers"; `test/semantics.test.ts` "with explicitCancellation a call in flight through the cancellation is not rejected or cancelled: it answers the handler" | decided between the driver, the VM and Restate on the protocol's wire, which only the runtime speaks; the unit tests run attempts without shared-core's VM (`driver.test.ts` drives the driver on a VM of its own, for which waits a cancellation takes), so these are checked against the runtime image (`test/*.test.ts`). |  |
| S-18 | `sessions/test/driver.test.ts` "a cancellation rejects a signal read that waits, and leaves an invocation-state read, a key listing and a flush waiting"; `sessions/test/stop.test.ts` "a stoppable one takes the cancellation, and its signal aborts only while it is open"; `sessions/test/stop.test.ts` "a stoppable one a suspendable paused still takes the cancellation: delivered, not owed" | `concurrency.ts` "a cancellation reaches every pending operation"; `turns.ts` "cancelled during a tool's call: ends cancelled at once, the callee cancelled, no request answered after; the next message is one request"; `test/protocol.test.ts` "a cancellation cancels the call under way and fails its await"; `test/saga.test.ts` "b: cancelled while reserve is pending: reserve is cancelled, released, and the invocation ends cancelled"; `test/semantics.test.ts` "the stop signal aborts with the CancelledError; the stop is stored, and a handler that then fails ends as cancelled"; `test/semantics.test.ts` "a handler that answers once its stoppable work stopped answers: the cancellation was delivered"; `test/semantics.test.ts` "a call the handler does not await takes the cancellation, and is cancelled: the next database call is not failed" |  |  |
| S-19 | `sessions/test/cancellation.test.ts` "an owed one fails the next call of a database from database() before it asks the store anything; the call after works"; `sessions/test/cancellation.test.ts` "an owed one fails a schema ensure before it asks the store anything; the ensure after applies it"; `sessions/test/driver.test.ts` "an owed cancellation refuses a signal read before it is made, and not an invocation-state read or a flush, which leave it owed" | `concurrency.ts` "a cancellation fails one await, once; what committed is sent, and the handler compensates after it"; `turns.ts` "cancelled while it waits 8 s for a retry: Restate acts on the cancellation once the retry is due, and that attempt starts with it owed: its first database call ends it cancelled, the model never asked"; `test/saga.test.ts` "e: cancelled while working outside Restate: the next ctx.db call is refused, and it compensates from `started`"; `test/semantics.test.ts` "work in ctx.working runs to its end; the next database call fails with the CancelledError, the one after works, and the handler answers"; `test/semantics.test.ts` "a handler that fails after the cancellation reached it ends as cancelled, whatever it threw"; `test/semantics.test.ts` "an owed cancellation refuses the next ctx.rpc before it is made: no callee; the database calls after it work"; `test/transaction-cancel.test.ts` "3: a carried cancellation refuses the transaction before it begins; the next one commits"; `test/transaction-cancel.test.ts` "5b: a body that throws, with the signal carried into it: refused before it begins, and nothing else fails" |  |  |
| S-20 | `sessions/test/driver.test.ts` "a cancellation rejects a signal read that waits, and leaves an invocation-state read, a key listing and a flush waiting"; `sessions/test/driver.test.ts` "an owed cancellation refuses a signal read before it is made, and not an invocation-state read or a flush, which leave it owed" | `concurrency.ts` "a cancellation fails one await, once; what committed is sent, and the handler compensates after it"; `test/semantics.test.ts` "a send and a cancel do not take an owed cancellation: the database call after them does"; `test/transaction-cancel.test.ts` "2: the body awaits a call when the signal comes: the call is cancelled, and the transaction rolls back"; `test/transaction-cancel.test.ts` "2b: the body catches the cancellation and goes on: the transaction commits, with its send" |  |  |
| S-21 |  | `turns.ts` "cancelled while suspended on a tool's call: ends cancelled; the callee runs on to its end (a known limit)"; `turns.ts` "cancelled while it waits 8 s for a retry: Restate acts on the cancellation once the retry is due, and that attempt starts with it owed: its first database call ends it cancelled, the model never asked"; `test/protocol.test.ts` "a suspended invocation wakes on its cancellation, and the next attempt knows it from the start"; `test/saga.test.ts` "f: suspended in the middle of compensating: the next attempt, cancelled from its start, finishes it with the same keys"; `test/transaction-cancel.test.ts` "3: a carried cancellation refuses the transaction before it begins; the next one commits" | decided between the driver, the VM and Restate on the protocol's wire, which only the runtime speaks; the unit tests run attempts without shared-core's VM (`driver.test.ts` drives the driver on a VM of its own, for which waits a cancellation takes), so these are checked against the runtime image (`test/*.test.ts`). |  |
| S-22 | `sessions/test/semantics.test.ts` "once a cancellation was delivered, a handler that fails ends with a CancelledError, whatever it threw; one that returns answers" | `concurrency.ts` "a cancellation fails one await, once; what committed is sent, and the handler compensates after it"; `turns.ts` "cancelled during a model request: ends cancelled at once, the request aborted; the next message is one request holding both"; `turns.ts` "cancelled during a model request: ends cancelled at once, the request aborted, its span and its node's end as aborted; the next message is one request holding both"; `test/semantics.test.ts` "the stop signal aborts with the CancelledError; the stop is stored, and a handler that then fails ends as cancelled"; `test/semantics.test.ts` "a handler that answers once its stoppable work stopped answers: the cancellation was delivered"; `test/semantics.test.ts` "work in ctx.working runs to its end; the next database call fails with the CancelledError, the one after works, and the handler answers"; `test/semantics.test.ts` "a handler that fails after the cancellation reached it ends as cancelled, whatever it threw" |  |  |
| S-23 |  | `turns.ts` "cancelled during a tool's call: ends cancelled at once, the callee cancelled, no request answered after; the next message is one request"; `test/protocol.test.ts` "a cancellation cancels the call under way and fails its await"; `test/saga.test.ts` "b: cancelled while reserve is pending: reserve is cancelled, released, and the invocation ends cancelled"; `test/semantics.test.ts` "a call the handler does not await takes the cancellation, and is cancelled: the next database call is not failed"; `test/transaction-cancel.test.ts` "2: the body awaits a call when the signal comes: the call is cancelled, and the transaction rolls back" | decided between the driver, the VM and Restate on the protocol's wire, which only the runtime speaks; the unit tests run attempts without shared-core's VM (`driver.test.ts` drives the driver on a VM of its own, for which waits a cancellation takes), so these are checked against the runtime image (`test/*.test.ts`). |  |
| S-24 |  | `turns.ts` "cancelled while suspended on a tool's call: ends cancelled; the callee runs on to its end (a known limit)"; `test/protocol.test.ts` "a suspended invocation wakes on its cancellation, and the next attempt knows it from the start"; `test/saga.test.ts` "f: suspended in the middle of compensating: the next attempt, cancelled from its start, finishes it with the same keys"; `test/semantics.test.ts` "an invocation suspended by an attempt that knew of the cancellation stays suspended until a result its attempt waited for arrives; the call made after the cancellation is neither failed nor cancelled" | decided between the driver, the VM and Restate on the protocol's wire, which only the runtime speaks; the unit tests run attempts without shared-core's VM (`driver.test.ts` drives the driver on a VM of its own, for which waits a cancellation takes), so these are checked against the runtime image (`test/*.test.ts`). |  |
| S-25 | `sessions/test/stop.test.ts` "a pinned one counts on through a suspendable inside it, where a plain one stops counting"; `sessions/test/stop.test.ts` "a suspendable leaves the count above 0 while another scope works beside it, which does not enclose the call" | `concurrency.ts` "a suspension resumes on the first of two pending operations"; `explicit-recovery.ts` "a wait on a call outside working suspends, and the next attempt starts when the call answers"; `turns.ts` "a tool's call in ctx.suspendable: suspended meanwhile, woken by its result, one call, the model not asked again"; `test/semantics.test.ts` "ctx.suspendable pauses an openScope scope only when a locator finds it, and never a pinned one"; `test/semantics.test.ts` "ctx.suspendable beside a ctx.working leaves the attempt alive; outside any scope it just runs, and the silent attempt is restarted"; `test/semantics.test.ts` "the same call inside ctx.suspendable suspends; the answer starts the next attempt, which reaches it by its key"; `test/semantics.test.ts` "silent with a call it does not await still outstanding, the attempt is shut down and suspends; the result wakes the invocation" |  |  |
| S-26 | `sessions/test/stop.test.ts` "closed while a suspendable inside is pending, count neither twice down nor up again when it settles"; `sessions/test/stop.test.ts` "a pinned one counts on through a suspendable inside it, where a plain one stops counting"; `sessions/test/stop.test.ts` "a stoppable one a suspendable paused still takes the cancellation: delivered, not owed"; `sessions/test/stop.test.ts` "a suspendable leaves the count above 0 while another scope works beside it, which does not enclose the call"; `sessions/test/stop.test.ts` "outside any scope, a suspendable just runs its function, once, and pauses nothing: an open scope it is not inside counts on"; `sessions/test/stop.test.ts` "two at once in one scope: it counts again only once both have settled"; `sessions/test/stop.test.ts` "one opened by openScope is in no async context: without a locator, a suspendable pauses nothing" | `test/semantics.test.ts` "ctx.suspendable pauses an openScope scope only when a locator finds it, and never a pinned one"; `test/semantics.test.ts` "ctx.suspendable beside a ctx.working leaves the attempt alive; outside any scope it just runs, and the silent attempt is restarted"; `test/semantics.test.ts` "a scope opened inside ctx.suspendable keeps the attempt alive"; `test/semantics.test.ts` "the same call inside ctx.suspendable suspends; the answer starts the next attempt, which reaches it by its key" |  |  |
| S-27 |  | `explicit-recovery.ts` "a wait on a call outside working suspends, and the next attempt starts when the call answers"; `turns.ts` "a tool's call outlasting the inactivity timeout, not in ctx.suspendable: running meanwhile, one call, one attempt"; `turns.ts` "a tool's call in ctx.suspendable: still running meanwhile (the turn's scope open), one call, one attempt"; `test/protocol.test.ts` "a call that outlives its attempt is answered to the next one, by its idempotency key"; `test/semantics.test.ts` "a call awaited inside ctx.working is kept alive past the timeout, and answers to the same attempt"; `test/semantics.test.ts` "the same call inside ctx.suspendable suspends; the answer starts the next attempt, which reaches it by its key" | decided between the driver, the VM and Restate on the protocol's wire, which only the runtime speaks; the unit tests run attempts without shared-core's VM (`driver.test.ts` drives the driver on a VM of its own, for which waits a cancellation takes), so these are checked against the runtime image (`test/*.test.ts`). |  |
| S-28 |  | `concurrency.ts` "a suspension resumes on the first of two pending operations"; `crash.ts` "reserve invocations"; `explicit-recovery.ts` "a wait on a call outside working suspends, and the next attempt starts when the call answers"; `turns.ts` "a tool's call in ctx.suspendable: suspended meanwhile, woken by its result, one call, the model not asked again"; `test/approval.test.ts` "the same tool awaiting the workflow's run: the resumed turn's keyed call of run is refused, and the model gets the refusal as the tool's result"; `test/protocol.test.ts` "a call that outlives its attempt is answered to the next one, by its idempotency key"; `test/protocol.test.ts` "a signal read suspends the invocation, the signal wakes it, and a signal sent by another invocation does too"; `test/saga.test.ts` "h: shut down while reserve is outstanding: no compensation, and the next attempt resumes with the same key"; `test/semantics.test.ts` "the same call inside ctx.suspendable suspends; the answer starts the next attempt, which reaches it by its key" | decided between the driver, the VM and Restate on the protocol's wire, which only the runtime speaks; the unit tests run attempts without shared-core's VM (`driver.test.ts` drives the driver on a VM of its own, for which waits a cancellation takes), so these are checked against the runtime image (`test/*.test.ts`). |  |
| S-29 | `sessions/test/session-object.test.ts` "calls: typed, with options with the target; and literal" | `crash.ts` "reserve invocations"; `turns.ts` "two calls through one client with one idempotency key, the second's input another: one invocation of the callee, and the second gets the first's answer"; `test/protocol.test.ts` "a call that outlives its attempt is answered to the next one, by its idempotency key"; `test/saga.test.ts` "h: shut down while reserve is outstanding: no compensation, and the next attempt resumes with the same key" |  |  |
| S-30 |  | `crash.ts` "each transfer on both keys or neither"; `test/semantics.test.ts` "a send takes its delay as a Duration: the callee is scheduled 2 s after it was sent, and runs after it"; `test/semantics.test.ts` "a send Restate would refuse throws a TerminalError of code 400 at once" | decided between the driver, the VM and Restate on the protocol's wire, which only the runtime speaks; the unit tests run attempts without shared-core's VM (`driver.test.ts` drives the driver on a VM of its own, for which waits a cancellation takes), so these are checked against the runtime image (`test/*.test.ts`). |  |
| S-31 | `sessions/test/session-object.test.ts` "a handler commits, and its transaction sends once it committed"; `sessions/test/session-object.test.ts` "a transaction that rolls back sends nothing"; `sessions/test/transaction.test.ts` "sends once the transaction commits, with no key of its own making, and keeps no table or record of them"; `sessions/test/transaction.test.ts` "sends nothing for a transaction rolled back"; `sessions/test/transaction.test.ts` "a send its commit makes carries its delay unchanged: counted from when the commit makes it, not from the body’s end" | `concurrency.ts` "a transaction's sends reach their target"; `concurrency.ts` "a cancellation fails one await, once; what committed is sent, and the handler compensates after it"; `crash.ts` "each transfer on both keys or neither"; `test/commits.test.ts` "an attempt that ends with its commit in flight, …: the function sees AttemptShutDown, the next attempt finds the commit once, and its send is made once"; `test/commits.test.ts` "a transaction that only sends, its attempt ended by …: the function sees AttemptShutDown, Restate runs the invocation again, and each attempt that committed made its send (… invocations)"; `test/commits.test.ts` "a transaction that only sends, its group’s answer passed after the input that came once the invocation was cancelled: the commit succeeds, its send is made once, and the next database call takes the cancellation"; `test/commits.test.ts` "a commit larger than an atomic group carries, with a send: all of it lands, and the send is made once"; `test/protocol.test.ts` "runs a handler, commits its database and its send as one atomic group, and answers"; `test/protocol.test.ts` "a transaction that writes nothing sends in a group of its own"; `test/protocol.test.ts` "the sends of a transaction that writes nothing are made again by an attempt that runs it again: once per commit"; `test/protocol.test.ts` "a send Restate would refuse fails its commit with a TerminalError, and the attempt goes on" |  |  |
| S-32 | `sessions/test/transaction.test.ts` "makes them once: an attempt that resumes after them makes them no more"; `sessions/test/transaction.test.ts` "refuses a send in a transaction of a database from database(), with a TerminalError"; `sessions/test/transaction.test.ts` "refuses a send after the body" | `crash.ts` "each transfer on both keys or neither" |  |  |
| S-33 |  | `concurrency.ts` "a retried attempt starts over, and reads what the one before committed"; `concurrency.ts` "an SQL error that the handler fails with is terminal"; `test/options.test.ts` "the object's asTerminalError ends the invocation with the TerminalError it maps to, on the first attempt"; `test/semantics.test.ts` "a retryable error with a retry delay fails the attempt, and Restate retries it after that delay"; `test/semantics.test.ts` "asTerminalError maps an error it names to the TerminalError it returns; a plain Error it returns is retried, as the rest, as the SDK does"; `test/semantics.test.ts` "a TerminalError whose code the protocol cannot carry ends the invocation with 500" | decided between the driver, the VM and Restate on the protocol's wire, which only the runtime speaks; the unit tests run attempts without shared-core's VM (`driver.test.ts` drives the driver on a VM of its own, for which waits a cancellation takes), so these are checked against the runtime image (`test/*.test.ts`). |  |
| S-34 | `sessions/test/errors.test.ts` "an SQL error of ctx.db is terminal, and the session goes on"; `sessions/test/errors.test.ts` "an SQL error whose text reads as a refused send (a trigger’s RAISE) is an SQL error all the same, in a transaction too"; `sessions/test/errors.test.ts` "neither the package’s entry nor its internal entry exports SqlError"; `sessions/test/errors.test.ts` "an SQL error whose text names the attempt’s end is an SQL error all the same"; `sessions/test/errors.test.ts` "rows with a column named twice are terminal, in a handler and in a body"; `sessions/test/errors.test.ts` "an SQL error inside a transaction is terminal there, and the body's rethrowing it rolls back"; `sessions/test/errors.test.ts` "the body's own error passes as it is, and is retried"; `sessions/test/errors.test.ts` "a call to ctx.db, or a nested transaction, from inside a body is terminal"; `sessions/test/errors.test.ts` "a parameter the session cannot bind is terminal"; `sessions/test/errors.test.ts` "a statement that ends the transaction of a body is terminal, though it ends the session"; `sessions/test/errors.test.ts` "a transaction the handler left open is terminal: the failed save fails a handler that returned"; `sessions/test/errors.test.ts` "a storage error ends the session, and is retried"; `sessions/test/session-object.test.ts` "a view's write fails, rather than vanish" | `concurrency.ts` "a call to ctx.db inside a transaction is refused, with a terminal error"; `concurrency.ts` "an SQL error that the handler fails with is terminal"; `test/protocol.test.ts` "a send Restate would refuse fails its commit with a TerminalError, and the attempt goes on" |  |  |
| S-35 | `sessions/test/databases.test.ts` "is refused once the handler returned, while the attempt ends the databases it opened"; `sessions/test/errors.test.ts` "a transaction the handler left open is terminal: the failed save fails a handler that returned"; `sessions/test/errors.test.ts` "the handler’s own error wins over a failed save"; `sessions/test/errors.test.ts` "a failed end of a database from database() fails a handler that returned" |  |  | what the session does after the function settles (the other databases end, then the object's is saved) is decided in the process, and Restate sees only the commits; the unit tests run it over a store of their own. |
| S-36 | `sessions/test/session-object.test.ts` "a view cancels an invocation by its id, as given" | `concurrency.ts` "a cancellation fails one await, once; what committed is sent, and the handler compensates after it"; `test/protocol.test.ts` "a malformed invocation id is a terminal error the handler catches, and the attempt goes on"; `test/semantics.test.ts` "a send and a cancel do not take an owed cancellation: the database call after them does" |  |  |
| S-37 | `sessions/test/errors.test.ts` "a call to ctx.db, or a nested transaction, from inside a body is terminal"; `sessions/test/errors.test.ts` "a call of ctx.db from work started before a transaction is not refused inside its body: it waits for the transaction"; `sessions/test/promises.test.ts` "a call made behind a transaction runs after it, in the order it was made"; `sessions/test/ready-calls.test.ts` "ready, pending and ready calls made in one tick complete in call order"; `sessions/test/ready-calls.test.ts` "a call behind a transaction runs after it, whether the transaction was answered at once or not"; `sessions/test/ready-calls.test.ts` "every public call is a promise, ready or not, and they complete in call order"; `sessions/test/ready-calls.test.ts` "a query made right after a transaction runs after it, though its session was open and answered at once" | `concurrency.ts` "transactions started at once queue, and ctx.db sees both"; `concurrency.ts` "a call to ctx.db inside a transaction is refused, with a terminal error" |  |  |
| S-38 | `sessions/test/endpoint.test.ts` "a handler named discover is invoked, as the SDK routes it, not answered with the manifest"; `sessions/test/endpoint.test.ts` "discovery is answered at /discover, behind a prefix too"; `sessions/test/semantics.test.ts` "the manifest names the explicit recovery protocol’s range, and request/response is refused" | `test/endpoint.test.ts` "declares the session objects on the explicit recovery protocol, and the SDK keeps its journaled services"; `test/endpoint.test.ts` "a handler named discover, of a session object or of the SDK, is invoked, not answered with the manifest"; `test/endpoint.test.ts` "answers 415 to a signed invocation of a session object on another protocol, and runs nothing"; `test/semantics.test.ts` "input that cannot be deserialized ends the invocation with a TerminalError of code 400" |  |  |
| S-39 |  | `test/protocol.test.ts` "spans nest what is done inside them; a transaction opens none, and its commit is in the span it runs in"; `test/span-commits.test.ts` "a statement's commit outside a transaction, and a transaction's, are nested under the span they run in; a key's first invocation also commits the schema, under no span"; `test/span-commits.test.ts` "a read in a span commits nothing, and the statement after the span commits under none"; `test/span-commits.test.ts` "a statement started in a span that ends before it commits is nested under that span, and the handler answers"; `test/span-commits.test.ts` "a text of several statements in one call, in a span, commits once, nested under the span"; `test/span-commits.test.ts` "on a database beside the object's, a statement's and a transaction's commit are nested under the span they run in" | decided between the driver, the VM and Restate on the protocol's wire, which only the runtime speaks; the unit tests run attempts without shared-core's VM (`driver.test.ts` drives the driver on a VM of its own, for which waits a cancellation takes), so these are checked against the runtime image (`test/*.test.ts`). |  |
| S-40 | `sessions/test/driver.test.ts` "counts when no scope is open, no database call waits, and no result is outstanding; a call already answered is not"; `sessions/test/driver.test.ts` "does not count with a call outstanding, awaited or not: Restate suspends the invocation on it"; `sessions/test/driver.test.ts` "does not count with a signal read outstanding"; `sessions/test/driver.test.ts` "does not count while a scope counts, or a database call waits (the keep-alive)"; `sessions/test/driver.test.ts` "does not count when the process ends the attempt (goAway), even with the body closed in the same turn"; `sessions/test/driver.test.ts` "does not count when the VM failed the attempt as the body closed"; `sessions/test/driver.test.ts` "does not count when the VM closed without Restate closing the body"; `sessions/test/driver.test.ts` "does not count after the attempt's end was written: a value, or a retryable failure"; `sessions/test/driver.test.ts` "does not count once the attempt knew of a cancellation"; `sessions/test/driver.test.ts` "counts when Restate closes the body with nothing outstanding"; `sessions/test/driver.test.ts` "does not count when the cancel signal was taken before the body closed"; `sessions/test/driver.test.ts` "does not count when the cancel signal arrived and the body closed before a tick took it" | `test/logging.test.ts` "an attempt that waits with nothing keeping it alive: Restate restarts it at its inactivity timeout, the next waits again, and each restarted attempt logs one warning"; `test/logging.test.ts` "the same wait in ctx.working: kept alive, it answers in one attempt, and no line is logged"; `test/logging.test.ts` "an attempt that suspends on a call awaited outside any scope: no line; the next attempt answers"; `test/logging.test.ts` "an attempt that suspends on a call whose callee sleeps durably, outside any scope and in ctx.suspendable: no line; the next attempt answers"; `test/logging.test.ts` "an attempt that suspends on a signal read outside any scope: no line; the signal starts the next attempt, which answers"; `test/logging.test.ts` "an attempt the process ends (a SIGTERM) while it waits with nothing keeping it alive: no line; the next attempt answers"; `test/logging.test.ts` "an attempt that learned of a cancellation, then waits with nothing keeping it alive past the inactivity timeout: no line; the next attempt ends cancelled"; `test/logging.test.ts` "an attempt killed, or paused, while it waits with nothing keeping it alive: no line (Restate breaks the request off)"; `test/logging.test.ts` "an OpenCode turn whose tool awaits its call in ctx.suspendable past the inactivity timeout: no suspension, one attempt kept alive, no line" |  |  |
| T-1 | `agents/test/langgraph.test.ts` "builds the app for each invocation, with its own context: a tool of one is not in the next"; `agents/test/opencode.test.ts` "hands each invocation its own plugins: a tool pushed in one is not in the next"; `agents/test/opencode.test.ts` "calls the `plugins` option once per invocation, with its ctx: each turn's tool is bound to its own"; `agents/test/opencode.test.ts` "takes plugins from the `plugins` option and the closure together"; `agents/test/opencode.test.ts` "calls the `plugins` option once per invocation, before the closure runs, also when the closure only reads or does nothing"; `agents/test/pi-rules.test.ts` "calls the `tools` option once per call, before the closure runs, also when the closure only reads"; `agents/test/pi.test.ts` "hands each invocation its own registry: a tool installed in one is not in the next"; `agents/test/pi.test.ts` "calls the `tools` option once per invocation, with its ctx: each turn's tool is bound to its own" |  |  | decided in the process by the integration over its framework, with no message to or from Restate of its own; the unit tests run the same code and the framework itself. |
| T-2 | `agents/test/langgraph.test.ts` "resumes a run its attempt died in, without asking the model again, continues the thread, and a view reads it"; `agents/test/langgraph.test.ts` "a second ask under the same request id returns the first's answer, asks nothing and stores nothing; under another id it is a second turn"; `agents/test/opencode.test.ts` "finishes a turn its attempt died in by asking the model to continue, and continues it (%s)"; `agents/test/opencode.test.ts` "submits no second prompt on a retry of a request whose prompt is in the session, and answers its turn"; `agents/test/pi-rules.test.ts` "answers two asks under different ids in one invocation, one after the other: two model requests, the history in order"; `agents/test/pi-rules.test.ts` "a requestId of null, or options of null, is the invocation id"; `agents/test/pi-rules.test.ts` "a requestId %s is refused by pi: ask rejects with pi's StorageRequestError, a plain Error, its message not stored; the next ask in the closure is answered"; `agents/test/pi.test.ts` "answers a retried attempt of the same request without submitting the message again" | `real-model.ts` "a turn that uses the tool is answered; the callee ran once"; `turns.ts` "Restate killed during a model request and started again: the retry asks once more, and answers; its message stored once"; `turns.ts` "the service killed during a model request and started again: the request is made again once, the turn answered, its message stored once"; `turns.ts` "two asks under different request ids in one invocation: both answered, one model request each, the history in order" |  |  |
| T-3 | `agents/test/langgraph-edges.test.ts` "a run another invocation left in the tool's call, resumed by the next under the same request id: the call is made again under the same key, and reaches one callee invocation"; `agents/test/langgraph.test.ts` "a second ask under the same request id returns the first's answer, asks nothing and stores nothing; under another id it is a second turn"; `agents/test/langgraph.test.ts` "a crash during the second of two asks, in its tool's call: the retry gets the first's stored answer without a model request, and the second's run resumes and completes once"; `agents/test/langgraph.test.ts` "two asks made at once under different ids: two runs from the same checkpoint, each answered, and the thread keeps the run that stored last"; `agents/test/langgraph.test.ts` "an explicit id whose run another invocation left cut off in a tool call, asked again by the next invocation: LangGraph resumes the run, and it answers"; `agents/test/langgraph.test.ts` "an id whose run never ended and that another message followed (%s): ask under it returns, without running, the last message before the next one: %s"; `agents/test/langgraph.test.ts` "an id that differs between attempts: the retry does not find the cut-off message and asks it again, after an error answer to its open call"; `agents/test/opencode.test.ts` "asks again in one invocation under another request id; the same id again returns its turn, asking nothing"; `agents/test/opencode.test.ts` "after an ask that failed before it prompted, an ask under the same id prompts and answers"; `agents/test/pi-rules.test.ts` "two asks made at once, the first fails: the second stays queued and does not settle, also in a retry; the next invocation aborts it"; `agents/test/pi-rules.test.ts` "two asks made at once under `Promise.all`, the first fails: the invocation fails with its error, and the next one aborts the second"; `agents/test/pi-rules.test.ts` "with pi’s `afterFailedRun: "withdraw"`, two asks made at once, the first fails: the second rejects"; `agents/test/pi-rules.test.ts` "with pi’s `followUpMode: "all"`, three asks made at once: the first runs alone, the other two share the next run and its answer"; `agents/test/pi-rules.test.ts` "answers two asks under different ids in one invocation, one after the other: two model requests, the history in order"; `agents/test/pi-rules.test.ts` "answers two asks under different ids made at once: pi runs one turn after the other"; `agents/test/pi-rules.test.ts` "answers a second ask under %s in one attempt with the first's answer: one model request, the second message not stored"; `agents/test/pi-rules.test.ts` "an id that differs between attempts (a random one): the retry keeps the earlier run and submits the message again, two turns, and the tool moves twice"; `agents/test/pi-rules.test.ts` "the same explicit id from another invocation gets the stored submission's answer, without a model request"; `agents/test/pi-rules.test.ts` "the same explicit id from another invocation, its run left in flight: the run is aborted, and the ask rejects unanswered"; `agents/test/pi.test.ts` "answers a second ask under the same request id with the first's answer, and asks nothing"; `agents/test/pi.test.ts` "answers a second ask under the invocation id across %s with the first's answer, and asks nothing"; `agents/test/pi.test.ts` "rejects a second ask under the id of a failed first ask with the first's error, and asks nothing"; `agents/test/pi.test.ts` "two asks made at once in two closures, under %s: each closure's Harness writes pi's storage, and pi refuses the second's commit with a plain Error; the retry answers both"; `agents/test/pi.test.ts` "lets one closure ask and another read the messages in the same invocation" | `turns.ts` "a second ask under the invocation id, from a second factory: the first's answer, the model asked once, the second message not stored"; `turns.ts` "two asks under different request ids in one invocation: both answered, one model request each, the history in order" |  |  |
| T-4 | `agents/test/langgraph.test.ts` "builds nothing until used, and refuses to be used after its closure ended"; `agents/test/opencode.test.ts` "refuses to be used after its closure ended, with a plain Error; its plugins stay writable, to no effect"; `agents/test/pi.test.ts` "refuses to be used after its closure ended" |  |  | decided in the process by the integration over its framework, with no message to or from Restate of its own; the unit tests run the same code and the framework itself. |
| T-5 | `agents/test/langgraph-edges.test.ts` "ends the spans a run left open (a run the closure did not wait for) before the span the closure runs in ends"; `agents/test/langgraph-edges.test.ts` "opens no scope and no span for a run a tool starts after the closure ended"; `agents/test/langgraph-rules.test.ts` "releases the scopes its callbacks hold open when the closure returns"; `agents/test/langgraph.test.ts` "releases the scopes still open when the work throws"; `agents/test/opencode.test.ts` "closes the host when the work returns, and boots on the key's database `opencode`"; `agents/test/opencode.test.ts` "closes the host when the work throws"; `agents/test/opencode.test.ts` "keeps the work's error when closing the host fails too"; `agents/test/opencode.test.ts` "fails the invocation when closing the host fails after the work succeeded"; `agents/test/pi.test.ts` "closes the Harness when the work throws"; `agents/test/pi.test.ts` "keeps the work's error when closing the Harness fails too"; `agents/test/pi.test.ts` "fails the invocation when closing the Harness fails after the work succeeded" |  |  | decided in the process by the integration over its framework, with no message to or from Restate of its own; the unit tests run the same code and the framework itself. |
| T-6 | `agents/test/langgraph-rules.test.ts` "messages() in a handler on a key never written stores LangGraph’s tables; in a view it writes nothing"; `agents/test/langgraph.test.ts` "reads no messages on a key never written, in a handler and in a view"; `agents/test/langgraph.test.ts` "reads the thread's messages, and writes, asks and calls nothing, a run another invocation left included"; `agents/test/opencode.test.ts` "reads the session's messages, asks and calls nothing and resumes no turn, a turn another invocation left included"; `agents/test/opencode.test.ts` "reads no messages on a key never written"; `agents/test/opencode.test.ts` "boots nothing until used, and reads before and after an ask"; `agents/test/opencode.test.ts` "on a key never written, messages() writes: the boot creates OpenCode's tables"; `agents/test/opencode.test.ts` "messages() in a closure that booted for writing reads through that host, booting no other"; `agents/test/pi-rules.test.ts` "messages() on a key never written writes pi’s storage tables, where a plain read writes nothing"; `agents/test/pi-rules.test.ts` "an attempt that opened pi for writing and has written nothing records the writer at its next open of pi’s storage: messages() in another closure makes a commit"; `agents/test/pi.test.ts` "opens nothing until used, then one Harness for writing, read through after an ask, and closes it"; `agents/test/pi.test.ts` "reads no messages on a key never written"; `agents/test/pi.test.ts` "reads the turn's messages, and writes, asks and calls nothing, a run another invocation left included" | `real-model.ts` "a follow-up is answered and refers to the first; the history reads both"; `turns.ts` "a history read while a turn runs answers after the turn (a handler), with its answer" |  |  |
| T-7 | `agents/test/langgraph.test.ts` "reads no messages on a key never written, in a handler and in a view"; `agents/test/langgraph.test.ts` "gives a view the thread, the app and a config with the thread only, keeps nothing alive, and no ask"; `agents/test/opencode.test.ts` "cannot open OpenCode in a view"; `agents/test/opencode.test.ts` "in a view, fails at database() with a TerminalError"; `agents/test/pi-rules.test.ts` "takes a handler’s context only: messages() in a view fails, as pi’s storage cannot open there"; `agents/test/pi.test.ts` "cannot open pi-durable storage on a view: its open writes" | `turns.ts` "a history read while a turn runs answers after the turn (a handler), with its answer"; `turns.ts` "a history read while a turn runs answers at once (a view), without the running turn's answer" |  |  |
| T-8 | `agents/test/langgraph.test.ts` "resumes a run its attempt died in, without asking the model again, continues the thread, and a view reads it"; `agents/test/opencode.test.ts` "a turn finds the earlier one as OpenCode stored it: its request holds the earlier message and reply"; `agents/test/pi.test.ts` "finishes a turn its attempt died in, without asking the model again, and continues it" | `real-model.ts` "a follow-up is answered and refers to the first; the history reads both"; `turns.ts` "a second message sent while a turn runs is answered after it; the history holds both turns in order" |  |  |
| T-9 | `agents/test/langgraph-rules.test.ts` "owns tables prefixed `restate_langgraph_`, and the message’s id is the invocation id"; `agents/test/langgraph.test.ts` "runs in the thread the options name"; `agents/test/opencode.test.ts` "closes the host when the work returns, and boots on the key's database `opencode`"; `agents/test/opencode.test.ts` "keeps the session the options name"; `agents/test/opencode.test.ts` "keys each message by its request id as it is, and finds each turn's answer whatever ids sort before or after it"; `agents/test/opencode.test.ts` "finds OpenCode's boot refusing it with a plain, retryable Error, its own table left as it was"; `agents/test/pi-rules.test.ts` "owns tables prefixed `restate_pi_` and `restate_withpi_writer`, which names the invocation; the message’s request id is the invocation id by default"; `agents/test/pi-rules.test.ts` "a table of the key named `restate_withpi_writer` with another shape fails the turn, before a model request: %s"; `agents/test/pi.test.ts` "installs the `tools` option's tools as the extension `withPi.tools`: a selection by name that %s" |  |  | decided in the process by the integration over its framework, with no message to or from Restate of its own; the unit tests run the same code and the framework itself. |
| T-10 | `agents/test/pi-rules.test.ts` "opens one Harness per closure, on the `context` option, with the author's models and registry wrapped"; `agents/test/pi-rules.test.ts` "closes the Harness and rejects when aborting a left run fails"; `agents/test/pi.test.ts` "keeps harness()'s model requests and tool calls alive, with models and settings given %s"; `agents/test/pi.test.ts` "sets no restart limit: a tool call cut off 5 times, pi's own limit, runs again"; `agents/test/pi.test.ts` "takes the author's restart limit: a tool call cut off once does not run again under a limit of 1"; `agents/test/pi.test.ts` "opens nothing until used, then one Harness for writing, read through after an ask, and closes it" |  |  | decided in the process by the integration over its framework, with no message to or from Restate of its own; the unit tests run the same code and the framework itself. |
| T-11 | `agents/test/pi.test.ts` "ends a run pi does not end done with a TerminalError"; `agents/test/pi.test.ts` "gives pi the root conversation's agent: its model answers"; `agents/test/pi.test.ts` "says the run's reason, and not the provider's message, in the TerminalError of a failed turn; the message is on the span `withPi.ask`"; `agents/test/pi.test.ts` "bounds the provider's message on the span to 1000 characters"; `agents/test/pi.test.ts` "opens no span `withPi.ask` for a turn that is answered"; `agents/test/pi.test.ts` "returns the text of the submission's answer: a round whose tool ends the run answers with that reply's text"; `agents/test/pi.test.ts` "keeps the agent a conversation was created with: a factory with another model or instructions on a key that chatted changes nothing" | `real-model.ts` "a turn that uses the tool is answered; the callee ran once"; `turns.ts` "a model request that fails: the turn ends with a terminal error that names pi's reason only, not retried; the provider's message is on the turn's span"; `turns.ts` "a turn whose factory names another model, on a key that chatted: answered by the conversation's model; after pi's configure on the root, by the new one" |  |  |
| T-12 | `agents/test/pi-rules.test.ts` "a retry after the run ended answers from storage, without a model request"; `agents/test/pi-rules.test.ts` "a crash during the second closure’s model request; in the retry the first closure stays open after its ask: the second’s run resumes in its Harness, whose end cuts the request off again"; `agents/test/pi-rules.test.ts` "a crash during the second closure’s tool call, its tool installed in that closure only; in the retry the first closure stays open after its ask: the cut-off call runs again in its Harness, which lacks the tool"; `agents/test/pi-rules.test.ts` "a crash during the second of two asks: the retry gets the first's stored answer without a model request, and the second completes once"; `agents/test/pi-rules.test.ts` "a crash during the second of two asks made in two closures: the retry gets the first's stored answer, and the second completes once"; `agents/test/pi-rules.test.ts` "an id that differs between attempts (a random one): the retry keeps the earlier run and submits the message again, two turns, and the tool moves twice"; `agents/test/pi-rules.test.ts` "a retry that makes the same asks in the other order: each finds its own submission"; `agents/test/pi-rules.test.ts` "a crash during the first of two asks, the retry asking the other first: the cut-off turn is resumed, not aborted"; `agents/test/pi.test.ts` "finishes a turn its attempt died in, without asking the model again, and continues it"; `agents/test/pi.test.ts` "answers a retried attempt of the same request without submitting the message again" | `real-model.ts` "the service killed while the tool's call is in flight, started again: the turn is answered"; `turns.ts` "Restate killed during a model request and started again: the retry asks once more, and answers; its message stored once"; `turns.ts` "the service killed during a model request and started again: the request is made again once, the turn answered, its message stored once"; `turns.ts` "the service killed during the second of two asks (explicit ids), in its tool's call: the retry gets the first's stored answer without a model request, the second completes once" |  |  |
| T-13 | `agents/test/pi-rules.test.ts` "cut off four times, ends the turn with a TerminalError, and the attempt after asks nothing"; `agents/test/pi-rules.test.ts` "cut off three times, is requested again, and the fourth request answers"; `agents/test/pi-rules.test.ts` "shares the count with model errors: an error and three cut-offs end the turn"; `agents/test/pi-rules.test.ts` "a crash during the second closure’s model request; in the retry the first closure stays open after its ask: the second’s run resumes in its Harness, whose end cuts the request off again" | `turns.ts` "without the keep-alive (NO_KEEPALIVE), the same request is cut off and made again"; `turns.ts` "Restate killed during a model request and started again: the retry asks once more, and answers; its message stored once"; `turns.ts` "the service killed during a model request and started again: the request is made again once, the turn answered, its message stored once" |  |  |
| T-14 | `agents/test/pi-rules.test.ts` "runs a tool not declared replay-safe, cut off, no more: the model gets an "interrupted" error result"; `agents/test/pi-rules.test.ts` "runs a cut-off call declared replay-safe no more once the current tool is not"; `agents/test/pi-rules.test.ts` "a crash during the second closure’s tool call, its tool installed in that closure only; in the retry the first closure stays open after its ask: the cut-off call runs again in its Harness, which lacks the tool"; `agents/test/pi.test.ts` "runs again a tool call of the `tools` option a crash cut off, under the same call id" | `real-model.ts` "the service killed while the tool's call is in flight, started again: the turn is answered"; `turns.ts` "the service killed during a tool's call and started again: the turn answered; the callee invoked once (the same idempotency key)"; `turns.ts` "the service killed during a tool's own work and started again: the work runs again, the turn answered"; `turns.ts` "the service killed during the second of two asks (explicit ids), in its tool's call: the retry gets the first's stored answer without a model request, the second completes once"; `turns.ts` "a turn left by an invocation killed mid-call, then a new turn whose service is killed in its own tool's call: the left run aborted, the retry keeps the new turn's run, the turn answered, the callee invoked once for it" |  |  |
| T-15 | `agents/test/pi-rules.test.ts` "retries a retryable model error in the attempt, and once the policy gives up, ends with a TerminalError"; `agents/test/pi-rules.test.ts` "retries a retryable model error in the attempt, and answers once a request does"; `agents/test/pi-rules.test.ts` "ends a model error pi does not deem retryable with a TerminalError, at its first request"; `agents/test/pi-rules.test.ts` "shares the count with model errors: an error and three cut-offs end the turn" | `turns.ts` "a model request that fails: the turn ends with a terminal error that names pi's reason only, not retried; the provider's message is on the turn's span" |  |  |
| T-16 | `agents/test/pi-commits.test.ts` "are all in transactions, its migrations at open included: no statement runs outside one, on a fresh key or after"; `agents/test/pi-rules.test.ts` "records the writer in pi’s own commits: a turn makes as many commits as pi opened without `abortLeft`"; `agents/test/pi-rules.test.ts` "aborts the run of an input another invocation left, whatever its request id (%s): its tool call is not run again"; `agents/test/pi-rules.test.ts` "aborts the runs of two conversations another invocation left in their model requests: neither asks the model again"; `agents/test/pi-rules.test.ts` "aborts the runs of two conversations another invocation left in their tool calls: neither calls its tool again"; `agents/test/pi-rules.test.ts` "keeps the run of an input without a request id: pi resumes it"; `agents/test/pi-rules.test.ts` "keeps the run of an earlier attempt of the same invocation, whatever its request id: pi resumes it"; `agents/test/pi-rules.test.ts` "aborts a run left by pi opened without `abortLeft`, whose writer is not recorded, even under this invocation’s id"; `agents/test/pi-rules.test.ts` "aborts in a retry a run another invocation left, when no earlier attempt wrote pi"; `agents/test/pi-rules.test.ts` "an invocation that aborted a run another left, then wrote and crashed: its retry keeps its own run, and answers"; `agents/test/pi-rules.test.ts` "a Harness wired by hand on a named database, given to `abortLeft` too: a retry keeps its own run, and answers"; `agents/test/pi-rules.test.ts` "a retry whose earlier attempt recorded the writer makes as many commits as the same retry without `abortLeft`: a crash %s"; `agents/test/pi-rules.test.ts` "an attempt that opened pi for writing and has written nothing records the writer at its next open of pi’s storage: messages() in another closure makes a commit"; `agents/test/pi-rules.test.ts` "a table of the key named `restate_withpi_writer` with another shape fails the turn, before a model request: %s"; `agents/test/pi-rules.test.ts` "a retry that makes the same asks in the other order: each finds its own submission"; `agents/test/pi-rules.test.ts` "a crash during the first of two asks, the retry asking the other first: the cut-off turn is resumed, not aborted"; `agents/test/pi-rules.test.ts` "the same explicit id from another invocation, its run left in flight: the run is aborted, and the ask rejects unanswered"; `agents/test/pi-rules.test.ts` "a run left by an invocation cancelled while suspended, then a new message, under %s: the left run is not resumed"; `agents/test/pi-rules.test.ts` "while suspended on a tool’s call: the retry starts cancelled, fails at pi’s storage open, writes nothing, and the next message aborts the left run"; `agents/test/pi.test.ts` "aborts a run another invocation left before the work, and a read leaves it"; `agents/test/pi.test.ts` "a tool call in flight when its invocation ended, never retried, reads as aborted to the next turn, though its call to another object completed"; `agents/test/stop.test.ts` "aborts that run before the next message: the next message is one request" | `turns.ts` "a turn left by an invocation killed mid-call, then a new message: the left run is aborted, the new message answered in one request"; `turns.ts` "the service killed during the second of two asks (explicit ids), in its tool's call: the retry gets the first's stored answer without a model request, the second completes once"; `turns.ts` "a turn left by an invocation killed mid-call, then a new turn whose service is killed in its own tool's call: the left run aborted, the retry keeps the new turn's run, the turn answered, the callee invoked once for it"; `turns.ts` "a run left by an invocation cancelled while suspended on a tool's call, then a new message, both under explicit request ids: the left run is not resumed, the new message answered in one request" |  |  |
| T-17 | `agents/test/pi-rules.test.ts` "an extension named `withPi.tools` installed in the closure replaces the `tools` option’s tools"; `agents/test/pi-rules.test.ts` "a tool installed after harness() opened is offered to the model requests after it"; `agents/test/pi-rules.test.ts` "a cut-off call runs again only once pi’s scheduler is resumed: a tool installed after harness(), before ask, is found"; `agents/test/pi-rules.test.ts` "a cut-off call that runs again while the registry lacks its tool is not run: it ends as interrupted"; `agents/test/pi.test.ts` "answers a tool turn, its tool installed in the closure, kept alive"; `agents/test/pi.test.ts` "answers a tool turn, its tool given by the `tools` option, kept alive"; `agents/test/pi.test.ts` "installs the `tools` option's tools as the extension `withPi.tools`: a selection by name that %s"; `agents/test/pi.test.ts` "takes tools from the `tools` option and the closure together" |  |  | decided in the process by the integration over its framework, with no message to or from Restate of its own; the unit tests run the same code and the framework itself. |
| T-18 | `agents/test/pi.test.ts` "aborts a run another invocation left before the work, and a read leaves it"; `agents/test/pi.test.ts` "reads no messages on a key never written"; `agents/test/pi.test.ts` "reads the turn's messages, and writes, asks and calls nothing, a run another invocation left included" |  |  | decided in the process by the integration over its framework, with no message to or from Restate of its own; the unit tests run the same code and the framework itself. |
| T-19 | `agents/test/langgraph-rules.test.ts` "builds the app once per closure, given the context and a SqlCheckpointSaver over ctx.db"; `agents/test/langgraph.test.ts` "builds the app for each invocation, with its own context: a tool of one is not in the next"; `agents/test/langgraph.test.ts` "builds nothing until used, and refuses to be used after its closure ended"; `agents/test/langgraph.test.ts` "uses an app compiled with another SqlCheckpointSaver on ctx.db as it is: the thread is the same"; `agents/test/langgraph.test.ts` "uses an app compiled without a checkpointer as it is: LangGraph's own error, retryable, before a model request"; `agents/test/storage/langgraph-latest.test.ts` "stores a thread of MessagesAnnotation in about its own size, where 'all' grows with the square of its length" |  |  | decided in the process by the integration over its framework, with no message to or from Restate of its own; the unit tests run the same code and the framework itself. |
| T-20 | `agents/test/langgraph-rules.test.ts` "gives a handler the config of its runs: the thread, durability sync, KeepRunAlive and its signal"; `agents/test/langgraph.test.ts` "gives a view the thread, the app and a config with the thread only, keeps nothing alive, and no ask" |  |  | decided in the process by the integration over its framework, with no message to or from Restate of its own; the unit tests run the same code and the framework itself. |
| T-21 | `agents/test/langgraph-edges.test.ts` "finds the answer of a turn the author's own invoke ran, though a later ask answered an older turn's open call ahead of its message"; `agents/test/langgraph-edges.test.ts` "keeps a turn's real last message, a tool message answering an earlier turn's call (an approval split across turns), as its answer"; `agents/test/langgraph-edges.test.ts` "takes an id another kind of message of the thread holds for a new message: asks it"; `agents/test/langgraph-edges.test.ts` "a node that adds a human message during the turn, cut off after it: the retry does not resume the run, and returns the request itself"; `agents/test/langgraph-rules.test.ts` "a graph that removes the request’s message from the state asks it again on a retry"; `agents/test/langgraph.test.ts` "resumes a run its attempt died in, without asking the model again, continues the thread, and a view reads it"; `agents/test/langgraph.test.ts` "a crash during the second of two asks, in its tool's call: the retry gets the first's stored answer without a model request, and the second's run resumes and completes once"; `agents/test/langgraph.test.ts` "an explicit id whose run another invocation left cut off in a tool call, asked again by the next invocation: LangGraph resumes the run, and it answers"; `agents/test/langgraph.test.ts` "an id whose run never ended and that another message followed (%s): ask under it returns, without running, the last message before the next one: %s"; `agents/test/langgraph.test.ts` "gives a view the thread, the app and a config with the thread only, keeps nothing alive, and no ask"; `agents/test/langgraph.test.ts` "resumes a retry of the same request, its tool call open, without answering the call itself" | `real-model.ts` "a turn that uses the tool is answered; the callee ran once"; `turns.ts` "Restate killed during a model request and started again: the retry asks once more, and answers; its message stored once"; `turns.ts` "the service killed during a model request and started again: the request is made again once, the turn answered, its message stored once"; `turns.ts` "a second ask under the invocation id, from a second factory: the first's answer, the model asked once, the second message not stored"; `turns.ts` "two asks under different request ids in one invocation: both answered, one model request each, the history in order"; `turns.ts` "the service killed during the second of two asks (explicit ids), in its tool's call: the retry gets the first's stored answer without a model request, the second completes once"; `turns.ts` "a turn left by an invocation killed mid-call, then a new turn whose service is killed in its own tool's call: the left call answered as cut off, the retry resumes the new turn's run, the turn answered, the callee invoked once for it" |  |  |
| T-22 | `agents/test/langgraph-rules.test.ts` "a model request cut off by the attempt’s end is made again, with no limit: five cut-offs, and the sixth answers"; `agents/test/langgraph.test.ts` "resumes a run its attempt died in, without asking the model again, continues the thread, and a view reads it"; `agents/test/langgraph.test.ts` "keeps the model request and the tool alive, and resumes a run its attempt died in from the stored steps" | `turns.ts` "Restate killed during a model request and started again: the retry asks once more, and answers; its message stored once"; `turns.ts` "the service killed during a model request and started again: the request is made again once, the turn answered, its message stored once" |  |  |
| T-23 | `agents/test/langgraph-parallel-rerun.test.ts` "does not run the finished node again after a crash (the durable bytes at that moment)"; `agents/test/langgraph-parallel-rerun.test.ts` "does not run the finished node again after the attempt fails (the same database)"; `agents/test/langgraph.test.ts` "resumes a run its attempt died in, without asking the model again, continues the thread, and a view reads it"; `agents/test/langgraph.test.ts` "a crash during the second of two asks, in its tool's call: the retry gets the first's stored answer without a model request, and the second's run resumes and completes once"; `agents/test/langgraph.test.ts` "keeps the model request and the tool alive, and resumes a run its attempt died in from the stored steps"; `agents/test/storage/langgraph-writes.test.ts` "of two tasks of one step, one refused by the serializer: the other's are stored, and it does not run again on the retry"; `agents/test/storage/langgraph-writes.test.ts` "held for a checkpoint whose own serializing fails: they are stored on their own"; `agents/test/storage/langgraph-writes.test.ts` "held for a put whose transaction fails on the checkpoint's own row: they are stored on their own"; `agents/test/storage/langgraph-writes.test.ts` "held for a put whose transaction takes an owed cancellation: no write follows it, and they fail with the CancelledError"; `agents/test/storage/langgraph-writes.test.ts` "held for a put whose transaction fails as the attempt ends: no write follows it, and they fail with AttemptShutDown"; `agents/test/suspendable.test.ts` "cut off mid-call and retried: the tool runs again with the same call id, reaches the same invocation, and answers" | `real-model.ts` "the service killed while the tool's call is in flight, started again: the turn is answered"; `turns.ts` "the service killed during a tool's call and started again: the turn answered; the callee invoked once (the same idempotency key)"; `turns.ts` "the service killed during a tool's own work and started again: the work runs again, the turn answered"; `turns.ts` "the service killed during the second of two asks (explicit ids), in its tool's call: the retry gets the first's stored answer without a model request, the second completes once"; `turns.ts` "a turn left by an invocation killed mid-call, then a new turn whose service is killed in its own tool's call: the left call answered as cut off, the retry resumes the new turn's run, the turn answered, the callee invoked once for it" |  |  |
| T-24 | `agents/test/langgraph-rules.test.ts` "a failed model request rejects the turn with a retryable error, and the retry resumes the run"; `agents/test/langgraph-rules.test.ts` "LangGraph's default recursion limit (25) ends a run that keeps stepping, with a TerminalError"; `agents/test/langgraph.test.ts` "ends a run LangGraph's runtime fails as a retry would again with a TerminalError, in the author's own invoke"; `agents/test/langgraph.test.ts` "an invalid update (InvalidUpdateError): two nodes writing one value in a step"; `agents/test/langgraph.test.ts` "no input (EmptyInputError)"; `agents/test/langgraph.test.ts` "not an error a node throws: it stays retryable"; `agents/test/langgraph.test.ts` "not a node’s own HTTP error with %s, nor a tool’s called in a node: only a model request’s refusal is terminal"; `agents/test/langgraph.test.ts` "a TerminalError passes through unchanged, its code and metadata kept, whatever status it carries"; `agents/test/langgraph.test.ts` "a node that catches the model request’s refusal and throws an error of its own whose cause it is: terminal"; `agents/test/langgraph.test.ts` "not an error a tool throws: it stays retryable"; `agents/test/langgraph.test.ts` "%s: the turn ends with a TerminalError that says the model request was refused, and with which status, nothing of the provider’s message, which is on the model request’s span; after one request; the thread holds the message with no reply, and the next turn’s request holds both"; `agents/test/langgraph.test.ts` "the provider’s message is on the model request’s span, bounded to 1000 characters, and not in the TerminalError"; `agents/test/langgraph.test.ts` "%s: stays retryable, and the retry asks again and answers"; `agents/test/langgraph.test.ts` "a frozen error carrying a 400: terminal when marked (also through a cause chain), retryable when unmarked" | `turns.ts` "a model request that fails: the invocation is retried by Restate (then cancelled, to end clean); the model request's span ends with the provider's message"; `turns.ts` "a model request the provider refuses (a 400): the turn ends with a TerminalError that says so and gives the status, nothing of the provider's message, which is where the node's and the model request's spans end; after one attempt and one request; the next message is one request holding both" |  |  |
| T-25 | `agents/test/langgraph.test.ts` "reads no messages on a key never written, in a handler and in a view"; `agents/test/langgraph.test.ts` "reads the thread's messages, and writes, asks and calls nothing, a run another invocation left included" | `turns.ts` "a history read while a turn runs answers at once (a view), without the running turn's answer" |  |  |
| T-26 | `agents/test/langgraph-rules.test.ts` "new input on a thread with pending tasks discards them: the left tool call does not run"; `agents/test/langgraph-rules.test.ts` "while suspended on a tool's call: the retry starts cancelled and fails at the state read, writes nothing, and the next message answers the open call"; `agents/test/langgraph.test.ts` "answers the tool calls a cancelled turn left open, ahead of the next message"; `agents/test/langgraph.test.ts` "answers every open tool call of the thread, not only those of its last message"; `agents/test/langgraph.test.ts` "a model that reuses a cut-off call's id in the next turn: LangGraph's ToolNode does not run the call, which the error answer already answers"; `agents/test/langgraph.test.ts` "adds no message ahead of the next one when no tool call is open"; `agents/test/langgraph.test.ts` "resumes a retry of the same request, its tool call open, without answering the call itself" | `real-model.ts` "cancelled while the tool's call is in flight: ends cancelled, the callee cancelled; a follow-up is answered"; `turns.ts` "the history holds the cancelled message with no answer, then the next turn's"; `turns.ts` "a turn left by an invocation killed mid-call, then a new message: the open tool call answered ahead of it, the new message answered in one request"; `turns.ts` "a turn left by an invocation killed mid-call, then a new turn whose service is killed in its own tool's call: the left call answered as cut off, the retry resumes the new turn's run, the turn answered, the callee invoked once for it"; `turns.ts` "a run left by an invocation cancelled while suspended on a tool's call, then a new message, both under explicit request ids: the left run is not resumed, the new message answered in one request" |  |  |
| T-27 | `agents/test/opencode.test.ts` "closes the host when the work returns, and boots on the key's database `opencode`"; `agents/test/opencode.test.ts` "boots nothing until used, and reads before and after an ask"; `agents/test/opencode.test.ts` "boots once per closure, with the plugins as they are at the boot: a tool pushed after the boot is not offered" |  |  | decided in the process by the integration over its framework, with no message to or from Restate of its own; the unit tests run the same code and the framework itself. |
| T-28 | `agents/test/opencode-db.test.ts` "b: resumes a crashed turn: the model is asked, and the turn finishes"; `agents/test/opencode-db.test.ts` "resumes a turn left claimed however often it was resumed before: eleven resumes, past OpenCode's default of ten" | `turns.ts` "Restate killed during a model request and started again: the retry asks once more, and answers; its message stored once"; `turns.ts` "the service killed during a model request and started again: the request is made again once, the turn answered, its message stored once"; `turns.ts` "a turn left by an invocation killed mid-call, then a new message: the left turn resumed, its continue message (role `synthetic`) before the new one, which is answered last" |  |  |
| T-29 | `agents/test/opencode.test.ts` "submits no second prompt on a retry of a request whose prompt is in the session, and answers its turn"; `agents/test/opencode.test.ts` "prompts only once the boot's sweep is done"; `agents/test/opencode.test.ts` "is stored before the turn's first model request: a crash there, and the retry finds it and prompts nothing"; `agents/test/opencode.test.ts` "is not in the session yet when the submit returns: a crash there, the retry prompts again, and the session holds it once"; `agents/test/opencode.test.ts` "creates a missing session with the `model` and `agent` options, and prompts under the message id, queued and resuming" | `turns.ts` "the service killed during a model request and started again: the request is made again once, the turn answered, its message stored once"; `turns.ts` "a second ask under the invocation id, from a second factory: the first's answer, the model asked once, the second message not stored"; `turns.ts` "two asks under different request ids in one invocation: both answered, one model request each, the history in order"; `turns.ts` "the service killed during the second of two asks (explicit ids), in its tool's call: the retry gets the first's stored answer without a model request; the second is resumed, its call made again with the same key: the callee invoked once" |  |  |
| T-30 | `agents/test/opencode.test.ts` "answers with the last reply of the message's turn"; `agents/test/opencode.test.ts` "fails, and not as terminal, for a message not in the session"; `agents/test/opencode.test.ts` "answers nothing for a turn that went idle without a reply"; `agents/test/opencode.test.ts` "calls the host no more once a cancelled ask has rejected, its wait abandoned"; `agents/test/opencode.test.ts` "ends a turn that does not succeed with a TerminalError: a run again of a turn a cancellation interrupted"; `agents/test/opencode.test.ts` "keys each message by its request id as it is, and finds each turn's answer whatever ids sort before or after it"; `agents/test/opencode.test.ts` "fails with a TerminalError `unanswered: <outcome>` for a turn that went idle with another outcome"; `agents/test/opencode.test.ts` "waits on `session.wait` and lists again until the turn's idle marker is there" | `turns.ts` "a model request that fails: the turn ends idle `failed`, a terminal error that names OpenCode's outcome only, not retried; the model request's span ends with the provider's message" |  |  |
| T-31 | `agents/test/opencode.test.ts` "rejects out of messages() when reading the session fails"; `agents/test/opencode.test.ts` "rejects out of ask, creating no session, when reading the session fails"; `agents/test/opencode.test.ts` "rejects out of ask, prompting nothing, when reading the message fails" |  |  | decided in the process by the integration over its framework, with no message to or from Restate of its own; the unit tests run the same code and the framework itself. |
| T-32 | `agents/test/opencode-db.test.ts` "b: resumes a crashed turn: the model is asked, and the turn finishes"; `agents/test/opencode.test.ts` "finishes a turn its attempt died in by asking the model to continue, and continues it (%s)"; `agents/test/opencode.test.ts` "submits no second prompt on a retry of a request whose prompt is in the session, and answers its turn"; `agents/test/opencode.test.ts` "is stored before the turn's first model request: a crash there, and the retry finds it and prompts nothing" | `turns.ts` "Restate killed during a model request and started again: the retry asks once more, and answers; its message stored once"; `turns.ts` "the service killed during a model request and started again: the request is made again once, the turn answered, its message stored once"; `turns.ts` "the service killed during a tool's call and started again: the turn answered; the model calls again under a new id with the same input, so the callee is invoked once (the same idempotency key)"; `turns.ts` "the service killed during a tool's own work and started again: the work runs again, the turn answered"; `turns.ts` "the service killed during the second of two asks (explicit ids), in its tool's call: the retry gets the first's stored answer without a model request; the second is resumed, its call made again with the same key: the callee invoked once"; `turns.ts` "a turn left by an invocation killed mid-call, then a new turn whose service is killed in its own tool's call: the left turn resumed into the new one, the retry resumes it, its call made again with the same key, the turn answered, the callee invoked once for it" |  |  |
| T-33 | `agents/test/opencode.test.ts` "is retried by OpenCode ten times, 2 s then up to 10 s apart, and the turn then ends failed: a TerminalError; each request a span that ends with the failure"; `agents/test/opencode.test.ts` "is not retried when a plugin says so: one request, and the turn ends failed"; `agents/test/opencode.test.ts` "is not retried when the provider rejects the request (HTTP 400): one request, and the turn ends failed" | `turns.ts` "a model request that fails: the turn ends idle `failed`, a terminal error that names OpenCode's outcome only, not retried; the model request's span ends with the provider's message" |  |  |
| T-34 | `agents/test/opencode.test.ts` "is resumed by the next invocation's boot, a read before it leaving it claimed, and the next message joins it"; `agents/test/opencode.test.ts` "the next message, submitted while the resumed turn's step runs, starts after that turn's last step, in the same drain"; `agents/test/opencode.test.ts` "a retry that starts with a cancellation owed fails in the boot, asks nothing, and leaves the turn claimed" | `turns.ts` "a turn left by an invocation killed mid-call, then a new message: the left turn resumed, its continue message (role `synthetic`) before the new one, which is answered last"; `turns.ts` "c17: the new message is answered in the resumed turn's drain: it joins the resumed turn's next model request, or, stored after that request went out, follows the resumed turn's last step; its request holds the left message, the continue message and the new one"; `turns.ts` "a turn left by an invocation killed mid-call, then a new turn whose service is killed in its own tool's call: the left turn resumed into the new one, the retry resumes it, its call made again with the same key, the turn answered, the callee invoked once for it" |  |  |
| T-35 | `agents/test/opencode.test.ts` "reads the session's messages, asks and calls nothing and resumes no turn, a turn another invocation left included"; `agents/test/opencode.test.ts` "closes the host messages() boots to read before it returns, also when the read throws"; `agents/test/opencode.test.ts` "is resumed by the next invocation's boot, a read before it leaving it claimed, and the next message joins it"; `agents/test/opencode.test.ts` "messages() in a closure that booted for writing reads through that host, booting no other" | `turns.ts` "a history read while a turn runs answers after the turn (a handler), with its answer" |  |  |
| T-36 | `agents/test/opencode-db.test.ts` "a boot that fails closes what it opened, and aborts the requests it made"; `agents/test/opencode-db.test.ts` "a request not yet streaming gets no signal of OpenCode's: the interrupt leaves it, and the host's close aborts it through the fetch"; `agents/test/opencode-db.test.ts` "a request made through a provider's own fetch gets no signal at all: the host's close does not reach it"; `agents/test/opencode-db.test.ts` "interrupts the turn before it aborts the request: the step is stored as interrupted, not as a failed request, and the turn stays claimed"; `agents/test/stop.test.ts` "%s: the request ends as aborted at once, the turn with the CancelledError" | `turns.ts` "cancelled during a model request: ends cancelled at once, the request aborted; the next message is one request holding both" |  |  |
| T-37 | `agents/test/langgraph-rules.test.ts` "reopened after a failure, on a key whose stored database lacks the tables, its next read fails"; `agents/test/langgraph-rules.test.ts` "reopened after a failure, on a key whose stored database has the tables, reads on"; `agents/test/langgraph-rules.test.ts` "in a handler, reopened after a failure on a key never written, reads on: the schema was stored" |  |  | needs a view's session retired by a storage error, which a real server cannot be made to give a view on purpose; the unit test makes one by hand. |
| T-38 | `agents/test/opencode-machine.test.ts` "by default, no skill, AGENTS.md, opencode.json, instruction file or environment variable of the machine reaches any model request, title requests included, none names a path of the machine, and no login is stored; OpenCode makes its directories"; `agents/test/opencode-machine.test.ts` "machine: true reads the skills of the home, the working directory and the config directory into the model’s request, with the environment block, and no AGENTS.md, CLAUDE.md or instruction file (OpenCode reads those through a host environment the workerd profile does not give); and still stores no login"; `agents/test/opencode-machine.test.ts` "a config’s instructions are not read from the machine, by an absolute path or a relative one, with machine or without" |  |  | what OpenCode reads and writes on the machine is the process's, not Restate's, and what reaches the key's database is decided in the process; the unit test gives OpenCode a home, working directory and XDG directories of its own and reads the model's requests and the database after, which a real-server check would only repeat. |
| T-39 | `agents/test/model-spans.test.ts` "a request inside a span of the caller that returns its promise: the request’s span ends before the caller’s"; `agents/test/model-spans.test.ts` "a stream inside a span of the caller that returns its result: the request’s span ends before the caller’s"; `agents/test/model-spans.test.ts` "a request that rejects, its promise neither awaited nor caught: the rejection is unhandled, as without the span"; `agents/test/model-spans.test.ts` "a request that rejects: its span ends with the error, bounded to 1000 characters"; `agents/test/model-spans.test.ts` "a stream whose result rejects: its span ends with the error, bounded to 1000 characters"; `agents/test/model-spans.test.ts` "%s that throws as it is called: the caller gets the throw as without the span, and a span ends with the error"; `agents/test/model-spans.test.ts` "a stream its consumer stops reading, whose result never settles: its span ends when the consumer stops"; `agents/test/model-spans.test.ts` "%s that throws as it is called, inside a span of the caller that lets the throw through: the request’s span ends before the caller’s"; `agents/test/model-spans.test.ts` "a stream made with a signal already aborted, whose provider has already ended it: its span ends with %s"; `agents/test/model-spans.test.ts` "a stream whose result has settled, its consumer stopping at once: its span ends with the response, not as abandoned"; `agents/test/model-spans.test.ts` "a stream whose result settles, the caller’s signal aborting in the same turn: its span ends with the response, not as aborted"; `agents/test/pi.test.ts` "makes each model request a span `model <provider>/<model id>` and each tool call a span `tool <name>`, in the order pi makes them; the turn is the same"; `agents/test/pi.test.ts` "nests the spans a tool opens under its call's span, and a turn's spans under the span the closure runs in"; `agents/test/pi.test.ts` "two tool calls of one reply, at work at once: a span each, and what each opens is under its own"; `agents/test/pi.test.ts` "a tool that throws: its span ends with the tool's error, and the model gets the error result as without spans"; `agents/test/pi.test.ts` "a model request that fails: its span ends with the provider's error, bounded to 1000 characters" | `test/pi-spans.test.ts` "a turn of two tool rounds: a span per model request and per tool call, in order, the tool's call to another object and its statement's commit nested under its tool span, pi's commits under none"; `test/pi-spans.test.ts` "two tool calls of one reply: a span each, both under no span, each with what its tool does under it, the model request before and after"; `test/pi-spans.test.ts` "a tool that throws: its span ends with the tool's error; a model request that fails: its span ends with the provider's error"; `test/pi-spans.test.ts` "a turn that suspends in a tool: the tool span is left open, with no end in the record; the next attempt opens it again, then the model request" |  |  |
| T-40 | `agents/test/langgraph-edges.test.ts` "ends the spans a run left open (a run the closure did not wait for) before the span the closure runs in ends"; `agents/test/langgraph-edges.test.ts` "opens no scope and no span for a run a tool starts after the closure ended"; `agents/test/langgraph.test.ts` "the provider’s message is on the model request’s span, bounded to 1000 characters, and not in the TerminalError"; `agents/test/langgraph.test.ts` "makes each model request a span `model <provider>/<model name>`, each tool call `tool <name>` and each node's run `node <name>`, in the order LangGraph runs them"; `agents/test/langgraph.test.ts` "the turn is the same with the spans: the same model requests, calls, scopes and commits"; `agents/test/langgraph.test.ts` "puts the spans under the span the closure runs in; what a tool opens is beside its span, not under it"; `agents/test/langgraph.test.ts` "a tool that throws: its span ends with the tool's error, and the model gets ToolNode's error message as without spans"; `agents/test/langgraph.test.ts` "a model request that fails: its span and its node's end with the error, the model's bounded to 1000 characters"; `agents/test/langgraph.test.ts` "a model request a cancellation stops, whose request %s: its span and its node's end as aborted"; `agents/test/langgraph.test.ts` "a tool call a cancellation stops, whose tool %s: its span and its node's end as aborted; the steps before end as they did"; `agents/test/langgraph.test.ts` "a node a cancellation stops while no model request or tool call is open (its own database call takes the owed cancellation): its span ends as aborted"; `agents/test/langgraph.test.ts` "a model request that rejects with undefined: its span and its node’s end failed, not as succeeded"; `agents/test/langgraph.test.ts` "names a model that gives no model name by its provider alone" | `turns.ts` "cancelled during a model request: ends cancelled at once, the request aborted, its span and its node's end as aborted; the next message is one request holding both"; `turns.ts` "cancelled during a tool's own work: the work stopped, ends cancelled at once, the tool call's span and its node's end as aborted"; `turns.ts` "a model request that fails: the invocation is retried by Restate (then cancelled, to end clean); the model request's span ends with the provider's message"; `turns.ts` "a model request the provider refuses (a 400): the turn ends with a TerminalError that says so and gives the status, nothing of the provider's message, which is where the node's and the model request's spans end; after one attempt and one request; the next message is one request holding both"; `test/langgraph-spans.test.ts` "a turn of two tool rounds: a span per node's run, model request and tool call, in order, side by side; the tool's call to another object and its statement's commit under no span"; `test/langgraph-spans.test.ts` "two tool calls of one reply: a span each, inside the node `tools`, the model request before and after"; `test/langgraph-spans.test.ts` "a tool that throws: its span ends with the tool's error; a model request that fails: its span and its node's end with the error, and Restate retries the attempt"; `test/langgraph-spans.test.ts` "a turn that suspends in a tool: its spans are left open, with no end in the record; the next attempt opens them again, then the model request" |  |  |
| T-41 | `agents/test/opencode-spans.test.ts` "makes each model request a span `model <provider>/<model id>` and each tool call `tool <name>`, in the order OpenCode runs them"; `agents/test/opencode-spans.test.ts` "puts the spans under the span the closure runs in; what a tool opens is beside its span, not under it"; `agents/test/opencode-spans.test.ts` "a tool that throws: its span ends with the tool's error, and the turn goes on as OpenCode's does"; `agents/test/opencode-spans.test.ts` "a model request that fails: its span ends with OpenCode's error, and ask rejects with `unanswered: failed`"; `agents/test/opencode-spans.test.ts` "the attempt ends in a tool call: its span ends "not ended" as the closure ends; the retry shows the resumed turn"; `agents/test/opencode-spans.test.ts` "the turn is the same with the spans: the same model requests, calls, scopes and commits"; `agents/test/opencode.test.ts` "is retried by OpenCode ten times, 2 s then up to 10 s apart, and the turn then ends failed: a TerminalError; each request a span that ends with the failure" | `turns.ts` "a model request that fails: the turn ends idle `failed`, a terminal error that names OpenCode's outcome only, not retried; the model request's span ends with the provider's message"; `test/opencode-spans.test.ts` "a turn of two tool rounds: a span per model request and tool call, in order, side by side; the tool's call to another object and its statement's commit under no span"; `test/opencode-spans.test.ts` "a tool that throws: its span ends with the tool's error; a model request that fails: its span ends with the provider's message, and the turn ends `unanswered: failed`"; `test/opencode-spans.test.ts` "a tool that awaits its call in ctx.suspendable: the turn does not suspend; its spans end in the one attempt" |  |  |
| C-1 | `agents/test/pi-rules.test.ts` "during a model request: the request is aborted and not retried, the turn ends with the CancelledError, and the next message holds the cancelled one"; `agents/test/stop.test.ts` "holds the cancelled message with no reply, read through messages()" | `real-model.ts` "cancelled while the model writes a long answer: ends cancelled; a follow-up is answered"; `turns.ts` "the history holds the cancelled message with no answer, then the next turn's"; `turns.ts` "cancelled during a model request: ends cancelled at once, the request aborted; the next message is one request holding both" |  |  |
| C-2 | `agents/test/langgraph.test.ts` "stops a model request on a cancellation through the config's signal"; `agents/test/langgraph.test.ts` "a model request a cancellation stops, whose request %s: its span and its node's end as aborted"; `agents/test/langgraph.test.ts` "stops the model request on a cancellation through the config's signal" | `real-model.ts` "cancelled while the model writes a long answer: ends cancelled; a follow-up is answered"; `turns.ts` "the history holds the cancelled message with no answer, then the next turn's"; `turns.ts` "cancelled during a model request: ends cancelled at once, the request aborted, its span and its node's end as aborted; the next message is one request holding both" |  |  |
| C-3 | `agents/test/opencode-db.test.ts` "session.interrupt cancels a streaming response and stores the turn as interrupted"; `agents/test/opencode-db.test.ts` "a request not yet streaming gets no signal of OpenCode's: the interrupt leaves it, and the host's close aborts it through the fetch"; `agents/test/opencode.test.ts` "calls the host no more once a cancelled ask has rejected, its wait abandoned"; `agents/test/opencode.test.ts` "ends a turn that does not succeed with a TerminalError: a run again of a turn a cancellation interrupted"; `agents/test/opencode.test.ts` "holds the partial reply of a cancelled turn, read through messages()"; `agents/test/opencode.test.ts` "ends its wait at the attempt’s end after a cancellation, whose interrupt has not ended it"; `agents/test/opencode.test.ts` "the interrupt leaves the message queued: the next invocation asks it first, then its own"; `agents/test/opencode.test.ts` "ends its wait with the interrupt's error when the interrupt fails"; `agents/test/opencode.test.ts` "the response had streamed part of its reply: the interrupt stops it, and the history keeps that part"; `agents/test/stop.test.ts` "%s: the request ends as aborted at once, the turn with the CancelledError" | `turns.ts` "the history holds the cancelled message with no answer, then the next turn's"; `turns.ts` "cancelled during a model request: ends cancelled at once, the request aborted; the next message is one request holding both"; `turns.ts` "cancelled while the response streams its reply: ends cancelled at once, the response stopped, and the history keeps the part streamed" |  |  |
| C-4 | `agents/test/pi-rules.test.ts` "during a tool's own work: the tool gets the aborted signal, pi waits for it, and the turn ends with the CancelledError without another request"; `agents/test/tools.test.ts` "pi: the tool runs to its end, and the turn then ends with the CancelledError" | `turns.ts` "cancelled during a tool's own work: the work stopped, ends cancelled at once" |  |  |
| C-5 | `agents/test/langgraph-rules.test.ts` "during a tool's own work: the run ends with the CancelledError at once, nothing is kept alive after it, and the tool runs on"; `agents/test/langgraph.test.ts` "a tool call a cancellation stops, whose tool %s: its span and its node's end as aborted; the steps before end as they did"; `agents/test/tools.test.ts` "OpenCode: a tool that read its signal is let stop on its own: the interrupt waits for it (it settles within OpenCode’s grace), and the turn then ends with the CancelledError"; `agents/test/tools.test.ts` "LangGraph: the run ends with the CancelledError at once, and the tool’s function runs on to its end" | `turns.ts` "cancelled during a tool's own work: the work stopped, ends cancelled at once, the tool call's span and its node's end as aborted"; `turns.ts` "cancelled during a tool's own work: the work stopped, ends cancelled at once" |  |  |
| C-6 | `agents/test/langgraph.test.ts` "answers the tool calls a cancelled turn left open, ahead of the next message"; `agents/test/opencode.test.ts` "a tool's call in flight takes the cancellation: its result rejects with the CancelledError, and the turn ends with it"; `agents/test/pi-rules.test.ts` "during a tool's call to another object: the call's await fails with the CancelledError, and the turn ends with it, without another request answered" | `real-model.ts` "cancelled while the tool's call is in flight: ends cancelled, the callee cancelled; a follow-up is answered"; `turns.ts` "cancelled during a tool's call: ends cancelled at once, the callee cancelled, no request answered after; the next message is one request" |  |  |
| C-7 | `agents/test/langgraph-rules.test.ts` "while suspended on a tool's call: the retry starts cancelled and fails at the state read, writes nothing, and the next message answers the open call"; `agents/test/pi-rules.test.ts` "a run left by an invocation cancelled while suspended, then a new message, under %s: the left run is not resumed"; `agents/test/pi-rules.test.ts` "while suspended on a tool’s call: the retry starts cancelled, fails at pi’s storage open, writes nothing, and the next message aborts the left run" | `turns.ts` "cancelled while suspended on a tool's call: ends cancelled; the callee runs on to its end (a known limit)"; `turns.ts` "a run left by an invocation cancelled while suspended on a tool's call, then a new message, both under explicit request ids: the left run is not resumed, the new message answered in one request" |  |  |
| C-8 | `agents/test/langgraph-rules.test.ts` "between two attempts: the retry starts cancelled and fails at the state read without a model request, and the next message holds the cancelled one"; `agents/test/opencode.test.ts` "a retry that starts with a cancellation owed fails in the boot, asks nothing, and leaves the turn claimed"; `agents/test/pi-rules.test.ts` "between two attempts: the retry starts cancelled, fails at pi’s storage open without a model request, and the next message holds the cancelled one" | `turns.ts` "cancelled while it waits 8 s for a retry: Restate acts on the cancellation once the retry is due, and that attempt starts with it owed: its first database call ends it cancelled, the model never asked" |  |  |
| C-9 | `agents/test/langgraph-rules.test.ts` "after the run ended, no scope open: ask makes no further ctx.db call, and the invocation answers"; `agents/test/opencode.test.ts` "a cancellation after the answer, while no scope is open: OpenCode makes one statement after it, its host’s close releasing its lease, whose failure it ignores, and the invocation answers"; `agents/test/opencode.test.ts` "a cancellation after the answer, while no scope is open: the closure's next read takes it, and the closure rejecting ends the invocation cancelled"; `agents/test/pi-rules.test.ts` "after the run ended, no scope open: ask reads the answer through pi’s storage, which takes the owed cancellation" | `turns.ts` "cancelled once ask returned, no scope open: the cancellation is owed, the closure's next ctx.db call takes it, and the closure returns: the invocation answers" |  |  |
| C-10 | `agents/test/langgraph-rules.test.ts` "while suspended on a tool's call: the retry starts cancelled and fails at the state read, writes nothing, and the next message answers the open call"; `agents/test/langgraph-rules.test.ts` "between two attempts: the retry starts cancelled and fails at the state read without a model request, and the next message holds the cancelled one"; `agents/test/langgraph.test.ts` "answers the tool calls a cancelled turn left open, ahead of the next message"; `agents/test/opencode.test.ts` "after a cancellation, the next message's first request holds the cancelled message before it"; `agents/test/opencode.test.ts` "the interrupt leaves the message queued: the next invocation asks it first, then its own"; `agents/test/pi-rules.test.ts` "a run left by an invocation cancelled while suspended, then a new message, under %s: the left run is not resumed"; `agents/test/pi-rules.test.ts` "during a model request: the request is aborted and not retried, the turn ends with the CancelledError, and the next message holds the cancelled one"; `agents/test/pi-rules.test.ts` "while suspended on a tool’s call: the retry starts cancelled, fails at pi’s storage open, writes nothing, and the next message aborts the left run"; `agents/test/pi-rules.test.ts` "between two attempts: the retry starts cancelled, fails at pi’s storage open without a model request, and the next message holds the cancelled one"; `agents/test/stop.test.ts` "%s: the request ends as aborted at once, the turn with the CancelledError"; `agents/test/stop.test.ts` "aborts that run before the next message: the next message is one request" | `real-model.ts` "cancelled while the model writes a long answer: ends cancelled; a follow-up is answered"; `real-model.ts` "cancelled while the tool's call is in flight: ends cancelled, the callee cancelled; a follow-up is answered"; `turns.ts` "the history holds the cancelled message with no answer, then the next turn's"; `turns.ts` "cancelled during a model request: ends cancelled at once, the request aborted; the next message is one request holding both"; `turns.ts` "cancelled during a model request: ends cancelled at once, the request aborted, its span and its node's end as aborted; the next message is one request holding both"; `turns.ts` "a run left by an invocation cancelled while suspended on a tool's call, then a new message, both under explicit request ids: the left run is not resumed, the new message answered in one request" |  |  |
| C-11 | `agents/test/langgraph-rules.test.ts` "while LangGraph stores a step, no scope open: its next write fails with the CancelledError, the run rejects at once, and the turn ends with it"; `agents/test/langgraph.test.ts` "a node a cancellation stops while no model request or tool call is open (its own database call takes the owed cancellation): its span ends as aborted"; `agents/test/opencode.test.ts` "during the boot: the turn ends with the CancelledError, the model not asked and the message not among the session's messages"; `agents/test/opencode.test.ts` "after the boot, before the prompt: the next statement rejects, and the turn ends with the CancelledError"; `agents/test/pi-rules.test.ts` "while pi stores a step, no scope open: its next commit fails with the CancelledError, pi fails the run at once, and the turn ends with the CancelledError" |  |  | the window with no scope open mid-turn lasts while the framework stores a step, milliseconds a real server cannot be made to hold on purpose, and neither pi nor LangGraph nor OpenCode offers a hook to wait in between two steps; the unit tests hold it open with a held acknowledgement. |
| U-1 | `agents/test/pi-rules.test.ts` "a model request's scope is not paused by a ctx.suspendable: it keeps the attempt alive"; `agents/test/suspendable.test.ts` "keeps nothing alive while the call is pending, and answers with the call’s result: the model is asked twice" | `turns.ts` "a tool's call in ctx.suspendable: suspended meanwhile, woken by its result, one call, the model not asked again" |  |  |
| U-2 | `agents/test/suspendable.test.ts` "keeps nothing alive while the call is pending, and answers with the call’s result: the model is asked twice"; `agents/test/suspendable.test.ts` "keeps its own work alive before the call and after it"; `agents/test/suspendable.test.ts` "beside another tool at work: the attempt is kept alive by that one"; `agents/test/suspendable.test.ts` "cut off mid-call and retried: the tool runs again with the same call id, reaches the same invocation, and answers" | `turns.ts` "a tool's call in ctx.suspendable: suspended meanwhile, woken by its result, one call, the model not asked again" |  |  |
| U-3 | `agents/test/pi-rules.test.ts` "a tool resumed after its ctx.suspendable runs again from its start, under the same call id, and the model is not asked again for its call"; `agents/test/pi.test.ts` "sets no restart limit: a tool call cut off 5 times, pi's own limit, runs again"; `agents/test/suspendable.test.ts` "cut off mid-call and retried: the tool runs again with the same call id, reaches the same invocation, and answers" | `turns.ts` "a tool's call in ctx.suspendable: suspended meanwhile, woken by its result, one call, the model not asked again"; `turns.ts` "the service killed during a tool's call and started again: the turn answered; the callee invoked once (the same idempotency key)"; `test/approval.test.ts` "the example's tool awaits the workflow's shared handler: the turn suspends, a person decides, and the resumed turn gets the decision"; `test/approval.test.ts` "the same tool awaiting the workflow's run: the resumed turn's keyed call of run is refused, and the model gets the refusal as the tool's result" |  |  |
| U-4 | `agents/test/suspendable.test.ts` "keeps nothing alive while the call is pending, and answers with the call’s result: the model is asked twice"; `agents/test/suspendable.test.ts` "stops nothing in a tool’s own `_call`, nor inside a run the tool starts: the tool stays kept alive" | `turns.ts` "a tool's call in ctx.suspendable: suspended meanwhile, woken by its result, one call, the model not asked again" |  |  |
| U-5 | `agents/test/langgraph-edges.test.ts` "a run another invocation left in the tool's call, resumed by the next under the same request id: the call is made again under the same key, and reaches one callee invocation"; `agents/test/suspendable.test.ts` "cut off mid-call and retried: the tool runs again with the same call id, reaches the same invocation, and answers" | `turns.ts` "a tool's call in ctx.suspendable: suspended meanwhile, woken by its result, one call, the model not asked again" |  |  |
| U-6 | `agents/test/suspendable.test.ts` "is kept alive as ever while the call is pending, and answers with the call’s result" | `turns.ts` "a tool's call in ctx.suspendable: still running meanwhile (the turn's scope open), one call, one attempt"; `test/logging.test.ts` "an OpenCode turn whose tool awaits its call in ctx.suspendable past the inactivity timeout: no suspension, one attempt kept alive, no line"; `test/opencode-spans.test.ts` "a tool that awaits its call in ctx.suspendable: the turn does not suspend; its spans end in the one attempt" |  |  |
| U-7 | `agents/test/langgraph.test.ts` "keeps model requests and tools alive, and the thread is stored"; `agents/test/langgraph.test.ts` "keeps the model request and the tool alive, and resumes a run its attempt died in from the stored steps"; `agents/test/opencode.test.ts` "finishes a turn its attempt died in by asking the model to continue, and continues it (%s)"; `agents/test/pi.test.ts` "finishes a turn its attempt died in, without asking the model again, and continues it"; `agents/test/pi.test.ts` "keeps harness()'s model requests and tool calls alive, with models and settings given %s"; `agents/test/pi.test.ts` "answers a tool turn, its tool installed in the closure, kept alive"; `agents/test/pi.test.ts` "answers a tool turn, its tool given by the `tools` option, kept alive"; `agents/test/suspendable.test.ts` "keeps its own work alive before the call and after it"; `agents/test/suspendable.test.ts` "is kept alive as ever while the call is pending, and answers with the call’s result"; `agents/test/tools.test.ts` "are both kept alive while they work, and a cancellation stops both"; `agents/test/tools.test.ts` "is kept alive when a node invokes it, and not when its function is called directly" | `turns.ts` "a model request longer than the inactivity timeout is answered by the first attempt (counted by its ctx.request.id), asked once"; `turns.ts` "a tool's own work longer than the inactivity timeout runs once, in one attempt"; `turns.ts` "a tool's call outlasting the inactivity timeout, not in ctx.suspendable: running meanwhile, one call, one attempt" |  |  |
| U-8 | `agents/test/pi-rules.test.ts` "a tool that parks closes its scope as it returns: while the run waits on the park nothing keeps the attempt alive, and no ctx call is made"; `agents/test/pi-rules.test.ts` "an attempt that ends as its tool returns the park, before pi commits it, leaves the task running: the next attempt runs the tool again"; `agents/test/pi-rules.test.ts` "a run that waits on a park is reopened by the next attempt, and goes on there once woken" |  |  | what is pi's (the park closes the scope, the commit after it, the reopen) is in the process and unit-tested; what is Restate's (the shutdown after the inactivity timeout, the next attempt at once) is S-11's and A-14's, checked by `explicit-recovery.ts` check 6. |
| U-9 | `agents/test/opencode.test.ts` "finishes a turn its attempt died in by asking the model to continue, and continues it (%s)"; `agents/test/opencode.test.ts` "the examples’ key is the same for the cut-off call and the call the model makes again, with its fields in another order and one the tool does not take" | `turns.ts` "the service killed during a tool's call and started again: the turn answered; the model calls again under a new id with the same input, so the callee is invoked once (the same idempotency key)"; `turns.ts` "the service killed during the second of two asks (explicit ids), in its tool's call: the retry gets the first's stored answer without a model request; the second is resumed, its call made again with the same key: the callee invoked once"; `turns.ts` "a turn left by an invocation killed mid-call, then a new turn whose service is killed in its own tool's call: the left turn resumed into the new one, the retry resumes it, its call made again with the same key, the turn answered, the callee invoked once for it" |  |  |
| A-1 | `sessions/test/semantics.test.ts` "a handler is registered as an exclusive handler of a virtual object, a view as a shared one, both on the explicit recovery protocol" | `crash.ts` ": available …, sold …"; `turns.ts` "a second message sent while a turn runs is answered after it; the history holds both turns in order" |  |  |
| A-2 |  | `turns.ts` "Restate killed during a model request and started again: the retry asks once more, and answers; its message stored once" | what Restate does with an attempt's messages; no unit test has Restate. |  |
| A-3 |  | `concurrency.ts` "a retried attempt starts over, and reads what the one before committed"; `turns.ts` "a model request that fails: the invocation is retried by Restate (then cancelled, to end clean); the model request's span ends with the provider's message" | what Restate does with an attempt's messages; no unit test has Restate. |  |
| A-4 | `sessions/test/semantics.test.ts` "is a third of the handler’s inactivity timeout, else its object’s, else of a minute" | `explicit-recovery.ts` "work in working past the inactivity timeout answers in one attempt: the heartbeat kept it alive"; `explicit-recovery.ts` "work in working beside an outstanding call answers in one attempt"; `explicit-recovery.ts` "work outside working past the inactivity timeout is cut off, and the next attempt starts at once"; `explicit-recovery.ts` "a wait on a call outside working suspends, and the next attempt starts when the call answers"; `turns.ts` "a model request longer than the inactivity timeout is answered by the first attempt (counted by its ctx.request.id), asked once"; `turns.ts` "without the keep-alive (NO_KEEPALIVE), the same request is cut off and made again"; `test/protocol.test.ts` "a restarted attempt runs the handler again from what is stored" |  |  |
| A-5 |  | `turns.ts` "a tool's call in ctx.suspendable: suspended meanwhile, woken by its result, one call, the model not asked again" | what Restate does with an attempt's messages; no unit test has Restate. |  |
| A-6 |  | `concurrency.ts` "a suspension resumes on the first of two pending operations"; `concurrency.ts` "no invocation of a session object is left suspended or unfinished: every one Restate suspended was woken again"; `explicit-recovery.ts` "a wait on a call outside working suspends, and the next attempt starts when the call answers"; `turns.ts` "a tool's call in ctx.suspendable: suspended meanwhile, woken by its result, one call, the model not asked again"; `turns.ts` "cancelled while suspended on a tool's call: ends cancelled; the callee runs on to its end (a known limit)"; `turns.ts` "no invocation of a session object is left suspended or unfinished: every one Restate suspended was woken again"; `test/protocol.test.ts` "a call that outlives its attempt is answered to the next one, by its idempotency key"; `test/protocol.test.ts` "a signal read suspends the invocation, the signal wakes it, and a signal sent by another invocation does too"; `test/protocol.test.ts` "a suspended invocation wakes on its cancellation, and the next attempt knows it from the start"; `test/semantics.test.ts` "an invocation suspended by an attempt that knew of the cancellation stays suspended until a result its attempt waited for arrives; the call made after the cancellation is neither failed nor cancelled" | what Restate does with an attempt's messages; no unit test has Restate. |  |
| A-7 |  | `concurrency.ts` "a cancellation reaches every pending operation"; `turns.ts` "cancelled during a model request: ends cancelled at once, the request aborted; the next message is one request holding both"; `turns.ts` "cancelled during a model request: ends cancelled at once, the request aborted, its span and its node's end as aborted; the next message is one request holding both"; `test/protocol.test.ts` "a cancellation cancels the call under way and fails its await"; `test/protocol.test.ts` "a suspended invocation wakes on its cancellation, and the next attempt knows it from the start" | what Restate does with an attempt's messages; no unit test has Restate. |  |
| A-8 |  | `turns.ts` "cancelled during a tool's call: ends cancelled at once, the callee cancelled, no request answered after; the next message is one request"; `test/protocol.test.ts` "a cancellation cancels the call under way and fails its await" | what Restate does with an attempt's messages; no unit test has Restate. |  |
| A-9 |  | `crash.ts` "the ledger has each transfer once"; `crash.ts` "each transfer on both keys or neither"; `crash.ts` "reserve invocations"; `crash.ts` "transfer invocations"; `turns.ts` "the service killed during a tool's call and started again: the turn answered; the callee invoked once (the same idempotency key)"; `turns.ts` "the service killed during a tool's call and started again: the turn answered; the model calls again under a new id with the same input, so the callee is invoked once (the same idempotency key)"; `turns.ts` "two calls through one client with one idempotency key, the second's input another: one invocation of the callee, and the second gets the first's answer"; `test/approval.test.ts` "the same tool awaiting the workflow's run: the resumed turn's keyed call of run is refused, and the model gets the refusal as the tool's result"; `test/protocol.test.ts` "a call that outlives its attempt is answered to the next one, by its idempotency key" | what Restate does with an attempt's messages; no unit test has Restate. |  |
| A-10 |  | `crash.ts` "the bank neither made nor lost money"; `crash.ts` "each transfer on both keys or neither"; `explicit-recovery.ts` "a handler runs on the VM and its commit’s atomic group is applied"; `test/protocol.test.ts` "runs a handler, commits its database and its send as one atomic group, and answers" | what Restate does with an attempt's messages; no unit test has Restate. |  |
| A-11 |  | `crash.ts` "each transfer on both keys or neither"; `test/protocol.test.ts` "runs a handler, commits its database and its send as one atomic group, and answers" | what Restate does with an attempt's messages; no unit test has Restate. |  |
| A-12 | `sessions/test/semantics.test.ts` "the object preloads the database head alone, and reads every other key lazily" | `concurrency.ts` "a view reads the database as of its start: a commit made before its first read is not in it" |  |  |
| A-13 |  | `turns.ts` "cancelled while it waits 8 s for a retry: Restate acts on the cancellation once the retry is due, and that attempt starts with it owed: its first database call ends it cancelled, the model never asked" | when Restate starts the next attempt after a cancellation is Restate's, and no unit test has Restate; the repository's side, a retry that starts with the cancellation owed, is S-21's. |  |
| A-14 |  | `explicit-recovery.ts` "work outside working past the inactivity timeout is cut off, and the next attempt starts at once"; `test/protocol.test.ts` "a restarted attempt runs the handler again from what is stored" | what Restate does with an attempt's messages; no unit test has Restate. |  |
| A-15 | `agents/test/pi-rules.test.ts` "a retry after the run ended answers from storage, without a model request"; `agents/test/pi-rules.test.ts` "a submission under a request id the conversation holds returns the stored one, and writes nothing"; `agents/test/pi-rules.test.ts` "the same explicit id from another invocation gets the stored submission's answer, without a model request"; `agents/test/pi.test.ts` "answers a retried attempt of the same request without submitting the message again" |  |  | a framework's own behaviour in the process, at the version this document names; Restate takes no part, and the unit tests run the framework itself. |
| A-16 | `agents/test/pi-rules.test.ts` "runs a tool not declared replay-safe, cut off, no more: the model gets an "interrupted" error result"; `agents/test/pi-rules.test.ts` "runs a cut-off call declared replay-safe no more once the current tool is not"; `agents/test/pi-rules.test.ts` "a tool resumed after its ctx.suspendable runs again from its start, under the same call id, and the model is not asked again for its call"; `agents/test/pi.test.ts` "finishes a turn its attempt died in, without asking the model again, and continues it"; `agents/test/pi.test.ts` "runs again a tool call of the `tools` option a crash cut off, under the same call id"; `agents/test/suspendable.test.ts` "cut off mid-call and retried: the tool runs again with the same call id, reaches the same invocation, and answers" | `turns.ts` "the service killed during a tool's call and started again: the turn answered; the callee invoked once (the same idempotency key)" |  |  |
| A-17 | `agents/test/pi-rules.test.ts` "a cut-off call runs again only once pi’s scheduler is resumed: a tool installed after harness(), before ask, is found"; `agents/test/pi-rules.test.ts` "a cut-off call that runs again while the registry lacks its tool is not run: it ends as interrupted"; `agents/test/pi-rules.test.ts` "pi’s default restart limit is 5: with it, a tool call cut off 5 times does not run again"; `agents/test/pi.test.ts` "sets no restart limit: a tool call cut off 5 times, pi's own limit, runs again"; `agents/test/pi.test.ts` "takes the author's restart limit: a tool call cut off once does not run again under a limit of 1"; `agents/test/pi.test.ts` "aborts a run another invocation left before the work, and a read leaves it" | `turns.ts` "a turn left by an invocation killed mid-call, then a new message: the left run is aborted, the new message answered in one request" |  |  |
| A-18 | `agents/test/pi-rules.test.ts` "retries a retryable model error in the attempt, and once the policy gives up, ends with a TerminalError"; `agents/test/pi-rules.test.ts` "pi’s default retry policy: 3 retries from a base delay of 2 s"; `agents/test/pi-rules.test.ts` "cut off four times, ends the turn with a TerminalError, and the attempt after asks nothing"; `agents/test/pi-rules.test.ts` "cut off three times, is requested again, and the fourth request answers"; `agents/test/pi-rules.test.ts` "shares the count with model errors: an error and three cut-offs end the turn" |  |  | a framework's own behaviour in the process, at the version this document names; Restate takes no part, and the unit tests run the framework itself. |
| A-19 | `agents/test/pi-rules.test.ts` "stores the input, and has its commit acked, before the run's first model request"; `agents/test/pi-rules.test.ts` "during a model request: the request is aborted and not retried, the turn ends with the CancelledError, and the next message holds the cancelled one"; `agents/test/stop.test.ts` "holds the cancelled message with no reply, read through messages()" | `turns.ts` "the history holds the cancelled message with no answer, then the next turn's" |  |  |
| A-20 | `agents/test/pi-rules.test.ts` "during a tool's own work: the tool gets the aborted signal, pi waits for it, and the turn ends with the CancelledError without another request"; `agents/test/tools.test.ts` "pi: the tool runs to its end, and the turn then ends with the CancelledError" | `turns.ts` "cancelled during a tool's own work: the work stopped, ends cancelled at once" |  |  |
| A-21 | `agents/test/langgraph-rules.test.ts` "stores the input checkpoint, and has its commit acked, before the run's first model request"; `agents/test/langgraph.test.ts` "resumes a run its attempt died in, without asking the model again, continues the thread, and a view reads it" |  |  | a framework's own behaviour in the process, at the version this document names; Restate takes no part, and the unit tests run the framework itself. |
| A-22 | `agents/test/langgraph-parallel-rerun.test.ts` "does not run the finished node again after a crash (the durable bytes at that moment)"; `agents/test/langgraph-parallel-rerun.test.ts` "does not run the finished node again after the attempt fails (the same database)"; `agents/test/langgraph-rules.test.ts` "new input on a thread with pending tasks discards them: the left tool call does not run"; `agents/test/langgraph.test.ts` "resumes a run its attempt died in, without asking the model again, continues the thread, and a view reads it"; `agents/test/suspendable.test.ts` "cut off mid-call and retried: the tool runs again with the same call id, reaches the same invocation, and answers" | `turns.ts` "the service killed during a tool's call and started again: the turn answered; the callee invoked once (the same idempotency key)"; `turns.ts` "a turn left by an invocation killed mid-call, then a new message: the open tool call answered ahead of it, the new message answered in one request" |  |  |
| A-23 | `agents/test/langgraph-rules.test.ts` "during a tool's own work: the run ends with the CancelledError at once, nothing is kept alive after it, and the tool runs on"; `agents/test/langgraph.test.ts` "stops a model request on a cancellation through the config's signal"; `agents/test/langgraph.test.ts` "stops the model request on a cancellation through the config's signal"; `agents/test/tools.test.ts` "LangGraph: the run ends with the CancelledError at once, and the tool’s function runs on to its end" | `turns.ts` "cancelled during a model request: ends cancelled at once, the request aborted, its span and its node's end as aborted; the next message is one request holding both"; `turns.ts` "cancelled during a tool's own work: the work stopped, ends cancelled at once, the tool call's span and its node's end as aborted" |  |  |
| A-24 | `agents/test/langgraph.test.ts` "keeps model requests and tools alive, and the thread is stored"; `agents/test/tools.test.ts` "is kept alive when a node invokes it, and not when its function is called directly" |  |  | a framework's own behaviour in the process, at the version this document names; Restate takes no part, and the unit tests run the framework itself. |
| A-25 | `agents/test/pi-rules.test.ts` "after the run ended, no scope open: ask reads the answer through pi’s storage, which takes the owed cancellation" |  |  | pi's read inside `ask` follows the stored answer by a few microtasks, a window a real server cannot be made to hold open; the unit tests hold it. C-9's other clause, an owed cancellation that nothing of the closure takes, is `turns.ts` check 21. |
| A-26 |  | `real-model.ts` "a follow-up is answered and refers to the first; the history reads both"; `real-model.ts` "cancelled while the tool's call is in flight: ends cancelled, the callee cancelled; a follow-up is answered" | what a model provider accepts; only a real provider shows it (`real-model.ts`). |  |
| A-27 | `agents/test/opencode.test.ts` "holds the partial reply of a cancelled turn, read through messages()"; `agents/test/opencode.test.ts` "after a cancellation, the next message's first request holds the cancelled message before it"; `agents/test/opencode.test.ts` "the interrupt leaves the message queued: the next invocation asks it first, then its own"; `agents/test/opencode.test.ts` "the response had streamed part of its reply: the interrupt stops it, and the history keeps that part"; `agents/test/stop.test.ts` "%s: the request ends as aborted at once, the turn with the CancelledError" | `turns.ts` "the history holds the cancelled message with no answer, then the next turn's"; `turns.ts` "cancelled while the response streams its reply: ends cancelled at once, the response stopped, and the history keeps the part streamed" |  |  |
| A-28 | `agents/test/opencode-db.test.ts` "b: resumes a crashed turn: the model is asked, and the turn finishes"; `agents/test/opencode-db.test.ts` "interrupts the turn before it aborts the request: the step is stored as interrupted, not as a failed request, and the turn stays claimed"; `agents/test/opencode-db.test.ts` "resumes a turn left claimed however often it was resumed before: eleven resumes, past OpenCode's default of ten" | `turns.ts` "the service killed during a tool's call and started again: the turn answered; the model calls again under a new id with the same input, so the callee is invoked once (the same idempotency key)"; `turns.ts` "a turn left by an invocation killed mid-call, then a new message: the left turn resumed, its continue message (role `synthetic`) before the new one, which is answered last" |  |  |
| A-29 | `agents/test/opencode-db.test.ts` "session.interrupt cancels a streaming response and stores the turn as interrupted"; `agents/test/opencode.test.ts` "ends a turn that does not succeed with a TerminalError: a run again of a turn a cancellation interrupted"; `agents/test/opencode.test.ts` "is retried by OpenCode ten times, 2 s then up to 10 s apart, and the turn then ends failed: a TerminalError; each request a span that ends with the failure"; `agents/test/opencode.test.ts` "keys each message by its request id as it is, and finds each turn's answer whatever ids sort before or after it"; `agents/test/tools.test.ts` "OpenCode: a tool that read its signal is let stop on its own: the interrupt waits for it (it settles within OpenCode’s grace), and the turn then ends with the CancelledError" | `turns.ts` "the history holds the cancelled message with no answer, then the next turn's"; `turns.ts` "a model request that fails: the turn ends idle `failed`, a terminal error that names OpenCode's outcome only, not retried; the model request's span ends with the provider's message" |  |  |
| A-30 | `agents/test/opencode-db.test.ts` "d (queue), as observed: a queued prompt starts after the turn's last step, in the same drain"; `agents/test/opencode.test.ts` "the next message, submitted while the resumed turn's step runs, starts after that turn's last step, in the same drain" | `turns.ts` "c17: the new message is answered in the resumed turn's drain: it joins the resumed turn's next model request, or, stored after that request went out, follows the resumed turn's last step; its request holds the left message, the continue message and the new one" |  |  |
| A-31 | `agents/test/opencode-db.test.ts` "a request not yet streaming gets no signal of OpenCode's: the interrupt leaves it, and the host's close aborts it through the fetch"; `agents/test/opencode-db.test.ts` "a request made through a provider's own fetch gets no signal at all: the host's close does not reach it"; `agents/test/stop.test.ts` "%s: the request ends as aborted at once, the turn with the CancelledError" | `turns.ts` "cancelled during a model request: ends cancelled at once, the request aborted; the next message is one request holding both" |  |  |
| A-32 | `agents/test/langgraph-rules.test.ts` "a graph that removes the request’s message from the state asks it again on a retry"; `agents/test/opencode.test.ts` "boots once per closure, with the plugins as they are at the boot: a tool pushed after the boot is not offered"; `agents/test/opencode.test.ts` "finds OpenCode's boot refusing it with a plain, retryable Error, its own table left as it was"; `agents/test/pi-rules.test.ts` "a tool installed after harness() opened is offered to the model requests after it"; `agents/test/pi-rules.test.ts` "a cut-off call that runs again while the registry lacks its tool is not run: it ends as interrupted"; `agents/test/pi.test.ts` "installs the `tools` option's tools as the extension `withPi.tools`: a selection by name that %s" | `turns.ts` "the service killed during a tool's call and started again: the turn answered; the callee invoked once (the same idempotency key)" |  |  |
| A-33 | `agents/test/suspendable.test.ts` "keeps nothing alive while the call is pending, and answers with the call’s result: the model is asked twice"; `agents/test/suspendable.test.ts` "stops nothing in a tool’s own `_call`, nor inside a run the tool starts: the tool stays kept alive" |  |  | a framework's own behaviour in the process, at the version this document names; Restate takes no part, and the unit tests run the framework itself. |
| A-34 | `agents/test/pi-rules.test.ts` "a tool that parks closes its scope as it returns: while the run waits on the park nothing keeps the attempt alive, and no ctx call is made"; `agents/test/pi-rules.test.ts` "an attempt that ends as its tool returns the park, before pi commits it, leaves the task running: the next attempt runs the tool again"; `agents/test/pi-rules.test.ts` "a run that waits on a park is reopened by the next attempt, and goes on there once woken" |  |  | a framework's own behaviour in the process, at the version this document names; Restate takes no part, and the unit tests run the framework itself. |
| A-35 |  | `explicit-recovery.ts` "work in working past the inactivity timeout answers in one attempt: the heartbeat kept it alive"; `turns.ts` "a model request longer than the inactivity timeout is answered by the first attempt (counted by its ctx.request.id), asked once" | a deployment's heartbeat setting against Restate's inactivity timeout; the interval this package works out is S-9's, unit-tested. |  |
| A-36 | `sessions/test/semantics.test.ts` "@restatedev/restate-sdk is pinned and installed at 1.18.2, with the seams endpoint.ts patches and reads" | `explicit-recovery.ts` "a handler runs on the VM and its commit’s atomic group is applied" |  |  |
| A-37 |  | `turns.ts` "a second message sent while a turn runs is answered after it; the history holds both turns in order" | Restate's per-key queue; the repository's side, registering handlers as exclusive, is S-4's. |  |
| A-38 | `agents/test/langgraph-rules.test.ts` "while LangGraph stores a step, no scope open: its next write fails with the CancelledError, the run rejects at once, and the turn ends with it"; `agents/test/opencode.test.ts` "a retry that starts with a cancellation owed fails in the boot, asks nothing, and leaves the turn claimed"; `agents/test/pi-rules.test.ts` "while pi stores a step, no scope open: its next commit fails with the CancelledError, pi fails the run at once, and the turn ends with the CancelledError"; `agents/test/storage/langgraph-writes.test.ts` "held for a put whose transaction takes an owed cancellation: no write follows it, and they fail with the CancelledError"; `agents/test/storage/langgraph-writes.test.ts` "held for a put whose transaction fails as the attempt ends: no write follows it, and they fail with AttemptShutDown" |  |  | the window with no scope open mid-turn lasts while the framework stores a step, milliseconds a real server cannot be made to hold on purpose, and neither pi nor LangGraph nor OpenCode offers a hook to wait in between two steps; the unit tests hold it open with a held acknowledgement. |
| A-39 | `agents/test/langgraph-rules.test.ts` "LangGraph's default recursion limit (25) ends a run that keeps stepping, with a TerminalError" |  |  | a framework's own behaviour in the process, at the version this document names; Restate takes no part, and the unit tests run the framework itself. |
| A-40 | `agents/test/opencode-db.test.ts` "session.wait returns only once the turn has ended, and the listed messages then end with its idle marker"; `agents/test/opencode-db.test.ts` "session.wait started as the submit returns, before the turn took the prompt up, returns only once the turn has ended" |  |  | a framework's own behaviour in the process, at the version this document names; Restate takes no part, and the unit tests run the framework itself. |
| A-41 | `agents/test/pi-rules.test.ts` "has no method beside those read: a new one may be a request keptModels does not know"; `agents/test/pi-rules.test.ts` "passes %s its options third: the provider gets the stop signal there" | `turns.ts` "cancelled during a model request: ends cancelled at once, the request aborted; the next message is one request holding both" |  |  |
| A-42 |  |  | the durability of what Restate stores; no unit test has Restate. | needs a machine failure (state Restate acked, lost with its machine); the crash suites kill processes, not machines. |
| A-43 | `agents/test/opencode.test.ts` "is stored before the turn's first model request: a crash there, and the retry finds it and prompts nothing"; `agents/test/opencode.test.ts` "is not in the session yet when the submit returns: a crash there, the retry prompts again, and the session holds it once" |  |  | a framework's own behaviour in the process, at the version this document names; Restate takes no part, and the unit tests run the framework itself. |
| A-44 |  |  | how promptly Restate answers the database's reads and commits; no unit test has Restate. | needs a cancellation that arrives while a `ctx.db` call waits on Restate, a window a real-server check cannot hit on purpose; the unit tests play Restate's acks by hand. |
| A-45 |  | `turns.ts` "two calls through one client with one idempotency key, the second's input another: one invocation of the callee, and the second gets the first's answer" | what Restate does with an attempt's messages; no unit test has Restate. |  |
| A-46 | `agents/test/pi.test.ts` "keeps the agent a conversation was created with: a factory with another model or instructions on a key that chatted changes nothing"; `agents/test/pi.test.ts` "pi's configure on the root, through harness(), changes a conversation's agent, on %s: the next turn uses the new model, with the factory's instructions" | `turns.ts` "a turn whose factory names another model, on a key that chatted: answered by the conversation's model; after pi's configure on the root, by the new one" |  |  |
| A-47 | `agents/test/pi.test.ts` "answers a tool that throws, a TerminalError included, with an error result the model sees, and the turn goes on" |  |  | a framework's own behaviour in the process, at the version this document names; Restate takes no part, and the unit tests run the framework itself. |
| A-48 | `agents/test/pi.test.ts` "a background compaction still running when the closure ends is aborted, and run again by the next turn; past `contextWindow - reserveTokens` pi compacts inside the turn"; `agents/test/pi.test.ts` "a background compaction that finishes before the turn ends completes"; `agents/test/pi.test.ts` "pi's Harness.waitForIdle in the closure does not wait for a background compaction: it is aborted all the same"; `agents/test/pi.test.ts` "with `backgroundTokens: 0`, pi compacts inside the turn that passes `contextWindow - reserveTokens`: the summary is answered" |  |  | a framework's own behaviour in the process, at the version this document names; Restate takes no part, and the unit tests run the framework itself. |
| A-49 | `agents/test/langgraph.test.ts` "a model that reuses a cut-off call's id in the next turn: LangGraph's ToolNode does not run the call, which the error answer already answers" |  |  | a framework's own behaviour in the process, at the version this document names; Restate takes no part, and the unit tests run the framework itself. |
| A-50 | `agents/test/opencode-machine.test.ts` "by default, no skill, AGENTS.md, opencode.json, instruction file or environment variable of the machine reaches any model request, title requests included, none names a path of the machine, and no login is stored; OpenCode makes its directories"; `agents/test/opencode-machine.test.ts` "machine: true reads the skills of the home, the working directory and the config directory into the model’s request, with the environment block, and no AGENTS.md, CLAUDE.md or instruction file (OpenCode reads those through a host environment the workerd profile does not give); and still stores no login" |  |  | what OpenCode reads and writes on the machine is the process's, not Restate's, and what reaches the key's database is decided in the process; the unit test gives OpenCode a home, working directory and XDG directories of its own and reads the model's requests and the database after, which a real-server check would only repeat. |
| A-51 | `agents/test/opencode-machine.test.ts` "by default, no skill, AGENTS.md, opencode.json, instruction file or environment variable of the machine reaches any model request, title requests included, none names a path of the machine, and no login is stored; OpenCode makes its directories"; `agents/test/opencode-machine.test.ts` "machine: true reads the skills of the home, the working directory and the config directory into the model’s request, with the environment block, and no AGENTS.md, CLAUDE.md or instruction file (OpenCode reads those through a host environment the workerd profile does not give); and still stores no login" |  |  | what OpenCode reads and writes on the machine is the process's, not Restate's, and what reaches the key's database is decided in the process; the unit test gives OpenCode a home, working directory and XDG directories of its own and reads the model's requests and the database after, which a real-server check would only repeat. |
