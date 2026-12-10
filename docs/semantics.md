# Semantics of session handlers and turns

This is the specification of how a session object's handler runs, keeps
alive, is cancelled and suspends (`@restatedev/sessions`), and of how a turn of
pi, LangGraph or OpenCode behaves on it (`@restatedev/agents`). It describes the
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
  a symbol: `restate-sdk-shared-core@b0db3a8` (the git revision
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
`Connection.transaction`. Read: `restate-sdk-shared-core@b0db3a8`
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
`stoppable`, `suspendable`, `span`, `invocation`, `execute` or
`transaction`. Its session runs `PRAGMA query_only = 1`, and the addon opens
it as a reader, which refuses a write too: a writing statement through
`query` fails with an `SqlError` (either alone refuses it), which reaches the
view as a `TerminalError` (S-34). Schema steps a view applies stay in its
session and are never stored. Source:
`packages/sessions/src/object.ts` `contextOf`, `readerOf`;
`packages/sessions/src/session.ts` `Attempt.start`;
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
`sqlOptions`. Read: `restate-sdk-shared-core@b0db3a8` `src/state/tail.rs`
`is gone`; `restate-sdk-shared-core@b0db3a8` `src/state/store.rs` `due`.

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
`restate-sdk-shared-core@b0db3a8` `src/explicit_recovery/vm/transitions/terminal.rs`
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
Read: `restate-sdk-shared-core@b0db3a8` `src/sql/mod.rs` `CLOSED`;
`restate-sdk-shared-core@b0db3a8` `src/explicit_recovery/vm/errors.rs`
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
`AttemptDriver.cancelled`. Read: `restate-sdk-shared-core@b0db3a8` `src/lib.rs`
`CANCEL_NOTIFICATION_HANDLE`; `restate-sdk-shared-core@b0db3a8`
`src/explicit_recovery/vm/mod.rs` `is_cancelled`.

**S-17.** With `explicitCancellation: true` (S-4), a cancellation
only aborts the stop signal: nothing rejects, no call is cancelled, nothing is
owed, and the function's own outcome ends the invocation. Source:
`packages/sessions/src/driver.ts` `AttemptDriver.cancelled`;
`packages/sessions/src/stop.ts` `Stop.cancel`.

**S-18.** Without it, at a cancellation: every pending wait on Restate for
another's result (a `ctx.rpc` result; a signal read, S-42)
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
`ctx.invocation.storage`'s `get` and `keys` and a signal send (S-43), which
an owed cancellation does not refuse and a cancellation does not reject while
they wait (they leave it owed). A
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
`restate-sdk-shared-core@b0db3a8` `src/explicit_recovery/vm/transitions/terminal.rs`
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
`AttemptDriver.tell`. Read: `restate-sdk-shared-core@b0db3a8`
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

### Invocation storage and signals

**S-41.** `ctx.invocation.storage` is the invocation's own state (the
protocol's invocation scope). `get(key)` answers what an attempt of the
invocation set under `key`, read as JSON whatever the handler's `serde`, and
`null` for a key never set or cleared; `keys()` lists the keys that have a
value, a cleared one not among them. `set` writes its value as JSON; `set`
and `clear` are actions with no result. `get` and `keys` are the session's
own waits (S-20). A storage write and a database commit are two actions,
never one atomic group: an attempt that ends after a commit and before the
write that follows it leaves the commit without the write, and the next
attempt finds the one and not the other. A view's context has no
`invocation` (S-5); on an attempt with no VM (a test's), each of the four
throws a `TerminalError`. Who sees it, and for how long, is A-50. Source:
`packages/sessions/src/object.ts` `invocationOf`, `driverOf`;
`packages/sessions/src/driver.ts` `AttemptDriver.stateGet`,
`AttemptDriver.stateSet`, `AttemptDriver.stateClear`,
`AttemptDriver.stateKeys`; `packages/sessions/native/src/node.rs`
`VmCommit`.

**S-42.** `ctx.invocation.signal(name)` returns a receiver that keeps
nothing: each `readAt(index)` is one signal read, of the signal `index`
(counted from 0) of `name` the invocation received, whatever was read
before. It resolves with the signal's payload, read as JSON whatever the
handler's `serde` (`undefined` for a signal that carries nothing); a signal
that carries a failure rejects it with a `TerminalError` of that code and
message. A read is a wait on Restate for another's result, as a `ctx.rpc`
result is (S-18, S-19, S-11). A view's context has no `invocation` (S-5);
on an attempt with no VM, `readAt` throws a `TerminalError`. Which signal a
read finds is A-51. Source: `packages/sessions/src/object.ts`
`invocationOf`; `packages/sessions/src/driver.ts` `AttemptDriver.signalRead`,
`AttemptDriver.issue`. Read: `restate-sdk-shared-core@b0db3a8`
`src/explicit_recovery/vm/transitions/actions.rs` `CmdSignalRead`.

**S-43.** `ctx.invocation(invocationId).signal(name)` returns a reference
with `resolve(payload)` and `reject(reason)`. Each makes one signal send to
that invocation, wanting its result, and returns a promise that resolves once
Restate applied the send (A-52): `resolve` sends the payload written as JSON,
whatever the handler's `serde`; `reject` sends a failure, a `TerminalError`'s
code and message, or a string as the message of one of code 500. An id that
is not an invocation id rejects the promise with a `TerminalError` (400), and
nothing is sent; on an attempt with no VM the call throws a `TerminalError`.
A send is a send for a cancellation (S-20). Made in a transaction's body, it
is sent at once, apart from the commit's atomic group, and stays sent when
the transaction rolls back: the addon's commit carries the transaction's
calls' sends alone (`VmCommit`). Every attempt that reaches a send sends
again. A view's context has no `invocation` (S-5). Source:
`packages/sessions/src/object.ts` `referenceTo`;
`packages/sessions/src/driver.ts` `AttemptDriver.signalSend`,
`AttemptDriver.ask`; `packages/sessions/native/src/node.rs` `VmCommit`.
Read: `restate-sdk-shared-core@b0db3a8`
`src/explicit_recovery/vm/transitions/actions.rs` `CmdSignalSend`.

## 3. Turn

### Turns

**T-2.** A turn is one `ask`. It stores the message under its request id,
`options.requestId` as it is, by default `ctx.request.id` (pi's `requestId`,
LangGraph's `HumanMessage.id`, OpenCode's `msg_${requestId}`), waits for the run of that message to end, and
returns the answer's text. A retry finds the message by that id and waits for
the same run instead of storing it again (T-11, T-12, T-21, T-41). Source:
`packages/agents/src/pi/index.ts` `ask`; `packages/agents/src/langgraph/index.ts` `ask`;
`packages/agents/src/opencode/index.ts` `ask`.

**T-3.** `ask` checks nothing of its own, neither the id nor how often it is
used; what one id is follows the framework. In pi, one request id is one
submission, as pi keeps them (A-15). In one attempt, a second `ask` under an id
the conversation holds (the default id twice, or one explicit id twice) returns
the first's answer, or rejects with the first's `unanswered: …` error when the
first's run did not end `done`, and stores nothing: to ask again in one
invocation, pass another `requestId`. Across attempts the same id is the retry
(T-12). Across invocations, an id the conversation holds returns that
submission's answer without a model request, whichever invocation made it. An id
that differs between attempts (a random one) is not found by the retry: pi
resumes the earlier run and submits the message again, so one message makes two
turns. Await each `ask` before the next: each `ask` opens its own Harness on
`ctx.db`, and pi does not support two writing Harnesses on one storage at once.
Source: `packages/agents/src/pi/index.ts` `ask`. Read:
`@earendil-works/pi-durable@1.8.0` `dist/harness/submissions.js` `admitSubmission`.

In LangGraph, `ask` finds an id the thread holds (T-21). In one attempt, a
second `ask` under it returns the answer of that message's run and stores
nothing; to ask again in one invocation, pass another `requestId`. Across
attempts the same id is the retry (T-21, T-22). Across invocations, an id the
thread holds returns the answer of that message's run, whichever invocation
asked it; when it is the thread's last human message and its run has pending
tasks (its invocation was killed, or cancelled while the run was out), `ask`
under it resumes the run, as LangGraph resumes a thread, and a cut-off tool
call runs again under its call id, in the new invocation: a key built from the
session's key and the call id reaches the callee invocation the first made, one
built from the invocation id does not (U-5). Once another message followed it,
`ask` under the id returns the last message before that one, which is no answer
(T-21). An id that differs between attempts (a random one) is not found by the
retry: it puts the message in again, after the answers of T-26 to the cut-off
run's open calls, whose pending tasks the new input discards (A-22), so one
message makes two turns, and a tool the model calls runs in each. Asks made at
once on one thread (`Promise.all`) are two runs from the same checkpoint, as
two `invoke`s of a thread are on any host: each returns its own run's answer,
and the thread keeps the run whose steps were stored last; the other's message
and answer are not in its history. Source:
`packages/agents/src/langgraph/index.ts` `ask`.

In OpenCode, `ask` looks up `msg_${requestId}` in session `ses_main` (T-41). In
one attempt or across invocations, a second `ask` under an id the session holds
returns that turn's positional answer (T-42) without submitting again; to ask
again in one invocation, pass another `requestId`. Across attempts the same id
is the retry: `SessionRestart.sweep()` resumes any cut-off turn and `ask`
returns the answer once settled. An id that differs between attempts is not
found by the retry, which submits the message a second time. Two `ask` calls
made at once (`Promise.all`) boot two OpenCode hosts against the same database;
make them one after the other. Source: `packages/agents/src/opencode/index.ts`
`ask`, `extractAnswer`.

**T-6.** `messages` returns the conversation's stored messages, and `[]` for
a key never written. It submits, asks and resumes nothing. In pi,
`messages(ctx, options)` opens a read-only Harness (`readOnly: true`) on
`openStorage(ctx.db)`, reads the root conversation without creating it, and
closes the Harness; opening pi's storage runs its migrations transaction every
time, creating `restate_pi_*` tables on a key where they are missing. In
LangGraph, `messages(db, thread?)` reads through `SqlCheckpointSaver` and writes
nothing in either a handler or a view, returning `[]` when the tables do not
exist yet. In OpenCode, `messages(ctx, options)` boots OpenCode on
`database(ctx.db, 'opencode')` (running OpenCode's migrations without
`SessionRestart.sweep()`) and returns `[]` when `ses_main` does not exist yet
(T-44, A-53). Source: `packages/agents/src/pi/index.ts` `messages`;
`packages/agents/src/pi/storage.ts` `openStorage`;
`packages/agents/src/langgraph/index.ts` `messages`;
`packages/agents/src/langgraph/checkpointer.ts` `SqlCheckpointSaver`;
`packages/agents/src/opencode/index.ts` `messages`. Read:
`@earendil-works/pi-durable@1.8.0` `dist/storage/sqlite/storage.js`
`applySqliteMigrationsForSchema`; `@earendil-works/chord@1.8.0`
`dist/sqlite/migrations.js` `applySqliteMigrations`.

**T-7.** pi's and OpenCode's `ask` and `messages` take a handler's context only; LangGraph's
`ask` takes a handler's context only, while `messages` takes a handler's or a
view's database (`ctx.db`). Source: `packages/agents/src/pi/index.ts` `ask`,
`messages`; `packages/agents/src/langgraph/index.ts` `ask`, `messages`;
`packages/agents/src/opencode/index.ts` `ask`, `messages`.

**T-8.** Turns of different invocations on one key run one after another, in
the order Restate runs the invocations (S-4, A-1). What a turn finds of an
earlier one is the stored conversation, as the framework left it (T-12, T-26, T-48).
Source: `packages/sessions/src/object.ts` `handlerOf`.

**T-9.** Each integration owns these names in the key's databases. pi: the
root conversation; message id pi's `requestId` = `askOptions.requestId`, by
default `ctx.request.id`; stored in `ctx.db`, tables `restate_pi_*` (pi's),
and the tools of `options.tools` in the extension `tools`. LangGraph: the
thread `thread`, default `main`; message id `HumanMessage.id` =
`options.requestId`, by default `ctx.request.id`; stored in `ctx.db`, tables
`langgraph_checkpoints` and `langgraph_writes`. OpenCode: session `ses_main`;
message id `msg_${requestId}`, by default `msg_${ctx.request.id}`; stored in
the named database `database(ctx.db, 'opencode')`. Source:
`packages/agents/src/pi/index.ts` `ask`;
`packages/agents/src/pi/storage.ts` `openStorage`;
`packages/agents/src/langgraph/checkpointer.ts` `CREATE_CHECKPOINTS`, `CREATE_WRITES`;
`packages/agents/src/langgraph/index.ts` `ask`;
`packages/agents/src/opencode/index.ts` `DATABASE_NAME`, `SESSION_ID`, `ask`.

### pi

**T-11.** `ask(ctx, options, message, askOptions)` runs inside one
`ctx.stoppable((signal) => …)` scope, installs `options.tools` in a fresh
registry as `tools`, opens pi's Harness on `openStorage(ctx.db)` with
`restartLimit: Infinity` and `afterFailedRun: 'continue'` unless
`options.settings` sets them and
`telemetry: open.telemetry ?? spans(ctx, signal)`, opens the root conversation
with `options.agent`, submits `{ type: 'input', content: message, requestId }`
(`askOptions.requestId`, by default `ctx.request.id`), waits for the submission,
reads the answer entry, and closes the Harness. If it settles `done`, `ask`
returns the text of the submission's answer entry. Otherwise it rejects with a
`TerminalError` whose message is `unanswered: <reason>` (pi's status when it
gives no reason), and nothing more: the caller and the invocation's failure get
no provider text. The `agent` option takes effect only when this `ask` creates
the root conversation, on a key's first turn: pi keeps a conversation's agent
until `Conversation.configure` changes it (A-46). Source:
`packages/agents/src/pi/index.ts` `ask`, `withDefaultSettings`;
`packages/agents/src/pi/storage.ts` `openStorage`, `SqlDatabase`.

**T-12.** On a retry, the submit finds the earlier submission by its request id
and writes nothing (A-15). A run that had ended is answered without a model
request. A run cut off (by a crash, shutdown, a killed earlier invocation, or an
earlier invocation whose owed cancellation was taken before `ask`, C-7, C-8) is
resumed once pi's scheduler runs again, at the submit (A-17): the Harness counts
its restart as it opens, but runs nothing before. If a resumed run left by an
earlier invocation fails on a model error, `afterFailedRun: 'continue'` starts
the next run with the queued message (A-17), leaving the earlier message
unanswered in the conversation; if `options.settings` sets
`afterFailedRun: 'withdraw'`, the queued message settles `unanswered: run_failed`
instead. Source: `packages/agents/src/pi/index.ts` `ask`, `withDefaultSettings`.

**T-13.** A model request cut off by the attempt's end (a crash or a
shutdown) is counted by pi as a failed attempt of its retry policy
(`settings.retry`, by default 3 retries from a base delay of 2 s), waits the
policy's delay, and requests again. Model errors and cut-offs share that one
count: the fourth failure of either kind ends the run unanswered and `ask`
rejects with a `TerminalError` (A-18), which Restate does not retry.
`restartLimit: Infinity` does not change this. A reply pi stored is not
requested again. Source: `packages/agents/src/pi/index.ts` `withDefaultSettings`.

**T-14.** A tool call cut off by the attempt's end (or left by a killed earlier
invocation) runs again, under the same call id, when the tool was declared
`replay: 'safe'` and still is (A-16, A-32). Otherwise pi answers the call with
an error result ("interrupted and may have partially run") and the run goes on:
the model is asked with that result. Source:
`packages/agents/src/pi/index.ts` `ask`. Read:
`@earendil-works/pi-durable@1.8.0` `dist/harness/tool.js` `ToolTask`.

**T-15.** A model request that fails is retried by pi inside the attempt if pi
deems the error retryable, under its retry policy; when the policy gives up,
or the error is not retryable, the run ends unanswered and `ask` rejects with
a `TerminalError`, which Restate does not retry (A-18). Source:
`packages/agents/src/pi/index.ts` `ask`.

**T-39.** Each model request and each tool call of a pi turn run with
`spans(ctx, signal?)` as `HarnessOptions.telemetry` (the default in `ask`) is a
span of the invocation (`ctx.span`), shown in Restate's UI; the adapter observes
only, opens no scope, and keeps nothing alive. A model request (`pi.ai.request`
or `pi.ai.poll`) is `model <provider>/<model id>`; a tool call
(`pi.durable.phase` for `pi.tool` with `kind: 'run'`) is `tool <name>`. A
failed model request ends its span with the provider's error (capped by pi-ai);
a throwing tool ends its span with pi's failure status (`Tool <name> threw`); a
step ended by cancellation ends as `aborted`. Nothing runs inside a span, so
spans are side by side under any outer span, and tool actions and pi commits
appear beside them. With the adapter, pi makes the same requests, calls, scopes
and commits as without it. A span open when the attempt ends (a suspension or
crash) has no end in that attempt's record. Source:
`packages/agents/src/pi/index.ts` `spans`, `ABORTED`. Read:
`@earendil-works/pi-ai@1.8.0` `dist/telemetry.js` `observeModelRequest`;
`@earendil-works/pi-durable@1.8.0` `dist/harness/scheduler.js` `#phase`;
`@earendil-works/pi-durable@1.8.0` `dist/harness/tool.js` `readCall`.

### LangGraph

**T-21.** `ask(ctx, app, message, options)` runs inside one
`ctx.stoppable((signal) => …)` scope with `runConfig(ctx, { thread, signal })`
(`configurable: { thread_id, [CONTEXT]: ctx }`, `durability: 'sync'`, `signal`,
`callbacks: [SpanHandler]`; `thread` defaults to `'main'`; `requestId` defaults
to `ctx.request.id`). `sessionContext(config)` reads `ctx` from
`config.configurable` in any tool, node, or subgraph, throwing if absent or if
`config.signal` has aborted; the symbol key is invisible to checkpoint and
metadata serialization. `ask` reads
the thread's state and looks for the human message whose id is the request id
(T-2); a message of another kind with that id is not it. If it is the thread's
last human message and tasks are pending, it resumes the run with `invoke(null,
config)`. If it is found otherwise (its run ended, or another human message
followed it), it returns, without running, the text of the message before the
next human message (or the thread's last). If none has the id, it invokes with
the answers of T-26 followed by `HumanMessage({ id: requestId, content: message
})`. It returns the text of the run's last message. Source:
`packages/agents/src/langgraph/index.ts` `ask`, `runConfig`;
`packages/agents/src/langgraph/checkpointer.ts` `sessionContext`.

**T-22.** A retry resumes the run from its last stored step (A-21, A-22): a
model reply stored is not requested again; a model request cut off is made
again, with no limit in this repository. Source:
`packages/agents/src/langgraph/index.ts` `ask`.

**T-23.** A tool call cut off by the attempt's end runs again on the retry
under the same tool call id, unless its task's writes were stored (A-22).
`SqlCheckpointSaver` reads the run's database from `config.configurable` (or
from its constructor for direct reads and `deleteThread`), stores each `put` as
one statement and each `putWrites` as one transaction on that database, creates
tables `langgraph_checkpoints` and `langgraph_writes` once per database on first
write in a handler, and keeps every checkpoint until `deleteThread`. Source:
`packages/agents/src/langgraph/checkpointer.ts` `SqlCheckpointSaver.put`,
`SqlCheckpointSaver.putWrites`, `SqlCheckpointSaver.deleteThread`.

**T-24.** A failed run rejects `ask` with LangGraph's error. `ask` rethrows it
as a `TerminalError` if a retry would meet it again: a `GraphRecursionError`,
`InvalidUpdateError`, `EmptyInputError`, `ContextOverflowError`, or a model
request refusal — an error that `SpanHandler.handleLLMError` saw a model request
fail with (on itself or along its `cause` chain) carrying an HTTP status of 4xx
other than 408, 409, 425 and 429 (`response.status`, `status`, `statusCode`, or
`$metadata.httpStatusCode`). A tool's or node's own 4xx error is not treated as
a model refusal and stays retryable. The `TerminalError`'s message gives the
error's name or the status (`request refused (<status>)`), nothing of a
provider's text. Every other error (408, 409, 425, 429, 5xx, or an error without
a status) stays retryable and Restate's retry resumes the run (T-22). An
existing `TerminalError` passes through unchanged. Source:
`packages/agents/src/langgraph/index.ts` `SpanHandler`, `terminalOf`, `ask`.

**T-25.** `messages(db, thread?)` reads the thread's latest checkpoint via
`SqlCheckpointSaver` and returns its `messages` channel, `[]` when the thread
or its tables do not exist, creating nothing in a handler or a view. Source:
`packages/agents/src/langgraph/index.ts` `messages`;
`packages/agents/src/langgraph/checkpointer.ts` `SqlCheckpointSaver.getTuple`.

**T-26.** For a new message, `ask` puts ahead of it one
`ToolMessage({ status: 'error', content: 'This tool call was cancelled before it finished.' })`
for each tool call of any AI message in the thread that no `ToolMessage`
answers, in thread order. A retry of the same request adds none. LangGraph's
`ToolNode` then runs no later tool call whose id one of these answers (A-49).
Source: `packages/agents/src/langgraph/index.ts` `answersToOpenCalls`, `CUT_OFF`. Stated inexactly: see [section 7](#rules-this-document-states-inexactly).

**T-40.** Each node's run, each model request and each tool call of a
LangGraph turn run with `runConfig(ctx, { signal })` (which `ask` uses) is a
span of the invocation (`ctx.span`), shown in Restate's UI; the handler
observes only, opens no scope, and keeps nothing alive. A model request is
`model <provider>/<model name>` (`model <provider>` without a model name; the
model's class without a provider); a tool call is `tool <name>`; a node's run
is `node <name>` (excluding hidden start chains). Each is opened by its start
callback and ended by its end or error callback, with the error's message
bounded to 1000 characters when the step fails, or `aborted` when the stop
signal has aborted or the error is `CancelledError`. Nothing runs inside a
span, so spans are side by side under any outer span, and tool actions and
commits appear beside them. `ask` closes any still-open spans in its `finally`
block. With the handler, LangGraph makes the same requests, calls, scopes and
commits as without it. A span open when the attempt ends (a suspension or
crash) has no end in that attempt's record. Source:
`packages/agents/src/langgraph/index.ts` `runConfig`, `SpanHandler`, `ABORTED`.

### OpenCode

**T-41.** `ask(ctx, options, message, { requestId? }?)` runs inside one
`ctx.stoppable((signal) => …)` scope. It boots a fresh embedded OpenCode host
over `database(ctx.db, 'opencode')` (session `ses_main`). If `signal` is already
aborted with `CancelledError`, it ends any claimed turn as interrupted while
releasing its claim (`interruptClaimed`, C-7) without running
`SessionRestart.sweep()` or asking the model, and throws `signal.reason`; if
`signal` is aborted for any other reason, it closes without storing and throws
`signal.reason`. Otherwise it runs `turn`: `SessionRestart.sweep()` (with
`maxAttempts: Infinity`), checks the session's stored messages for
`msg_${requestId}` (`requestId` defaults to `ctx.request.id`), submits
`msg_${requestId}` if absent, waits via OpenCode's `Bus` (`Execution.Succeeded`,
`Failed`, `Interrupted`) and `Queue` until settled (T-42), and closes the host
before returning. When resuming a cut-off tool call, `SessionRestart.sweep()`
marks the call interrupted, appends a synthetic restart notice, and makes one
model request after the resume (A-56, U-10); whether the model calls the tool
again is the model's choice (the scripted tests re-call it; observed with
`gpt-6-sol` in one kill run and one suspension run, the model answered without
re-calling it). Source: `packages/agents/src/opencode/index.ts` `ask`, `turn`,
`interruptClaimed`; `packages/agents/src/opencode/host.ts` `bootOpenCode`.

**T-42.** `ask` extracts the answer of `msg_${requestId}` positionally: from
that user message up to the next `user` or `idle` message (keeping synthetic
restart notices inside the turn), returning the text of the last assistant
message in that slice (`''` when none). If the turn ended in a non-`succeeded`
`idle` message, `ask` rejects with `TerminalError("unanswered: <outcome>")`,
carrying no provider error text. A refused/failed turn leaves its user message
in `ses_main` unanswered (observed with `gpt-6-sol`: sending the same message
again showed the model both messages and led it to call `transfer` twice under
the same idempotency key — one callee effect — and answer as if it had acted
twice). Source: `packages/agents/src/opencode/index.ts` `extractAnswer`.

**T-43.** OpenCode's Effect `SqlClient` adapter executes queries and
transactions against `database(ctx.db, 'opencode')` with
`transactionStatements: false`, refuses nested transactions, rolls back on
effect failure or interruption (propagating the effect's own cause on failure,
and awaiting rollback before interruption completes), surfaces commit failures
as `SqlError`, and unwraps `TerminalError` through Effect/`SqlError` wrappers
(`unwrapTerminal`) so deterministic database errors reach the handler as
`TerminalError`. Source: `packages/agents/src/opencode/sql.ts`
`sqlClientLayer`, `runTransaction`, `unwrapTerminal`.

**T-44.** `messages(ctx, options)` boots an embedded OpenCode host over
`database(ctx.db, 'opencode')` without calling `SessionRestart.sweep()`, reads
`Session.Service.messages({ sessionID: 'ses_main', order: 'asc' })`, returns
`[]` when the session does not exist yet, and closes the host before returning.
It requires a handler context (not a view) because booting OpenCode runs its
SQLite migrations (A-53). Source: `packages/agents/src/opencode/index.ts`
`messages`.

**T-45.** Booting on a non-empty `opencode` database that has no `session`
table fails cleanly without hanging (A-53). When the attempt ends or is killed,
the host closes cleanly and the abortable `fetch` wrapper aborts in-flight HTTP
requests (including non-streaming requests where the SDK passes no `signal`)
with no unhandled rejection. Source: `packages/agents/src/opencode/host.ts`
`bootOpenCode`; `packages/agents/src/opencode/sql.ts` `unwrapTerminal`.

**T-46.** Project, global, and system config discovery, instruction and skill
discovery, `auth.json` lookup (NUL `Global` paths), and OpenCode's
`core/environment` system prompt block are unconditionally disabled, with no
option to enable them, and `ses_main` is created with the fixed neutral
location `'/'` (`SESSION_DIRECTORY`) rather than `process.cwd()`, so no planted
host file, environment block, or process working directory enters model
requests, credentials, or the stored session row. Source:
`packages/agents/src/opencode/index.ts` `SESSION_DIRECTORY`, `ensureSession`;
`packages/agents/src/opencode/host.ts` `discoveryOff`,
`openCodeDatabaseLayer`, `bootOpenCode`.

**T-47.** `SpanTracker` observes OpenCode's `model.request`, `execute.before`,
and `execute.after` hooks and `session.step.started`, `session.step.ended`,
`session.step.failed`, and `session.retry.scheduled` events, opening
`model <provider>/<model id>` and `tool <name>` spans side by side under any
enclosing span. Only `primary` model requests open spans: on a session's first
turn, OpenCode also forks a background `SessionTitle.generate` request
(`kind: 'title'`), which has no span. Because `session.step.streamed` carries no
status and fires before mid-stream failures, each `model` span closes on
`session.step.ended`, `session.step.failed`, or `session.retry.scheduled`,
overlapping its `tool` spans. Error messages are cut to 1000 characters;
cancelled spans end as `aborted`; spans open when an attempt ends or suspends
have no end; if `setup` throws while registering hooks, earlier hooks are
disposed and no event loop starts; spans observe only and leave requests, tool
calls, messages, and commits unchanged. Source:
`packages/agents/src/opencode/spans.ts` `SpanTracker`.

**T-48.** When an earlier invocation left an active turn (killed and never
retried, or cancelled while suspended or between attempts with an earlier
`ctx.db` or `ctx.rpc` call of the handler taking the owed cancellation before
`ask`, S-19), `SessionRestart.sweep()` at the start of the next invocation's
`ask` resumes that left turn before answering the new message: OpenCode marks
any cut-off tool call interrupted and asks the model again inside the new
invocation, so if the model calls the tool again (as the scripted model does),
the tool runs under a new call id and the new invocation's `ctx.request.id` (a
key built from `ctx.request.id` does not match the earlier invocation's callee
call and invokes the callee a second time). Each `requestId` reads its own
positional answer once settled. Source:
`packages/agents/src/opencode/index.ts` `ask`;
`packages/agents/src/opencode/host.ts` `bootOpenCode`.

## 4. Cancellation of a turn

Each rule says what stops, after which event, how the invocation and the
callee end, and what the history holds. The integrations' scopes are
stoppable, so a cancellation that arrives while one is open is delivered to it
(S-18) and fails no later `ctx.db` call.

**C-1.** During a model request, pi: `ask`'s `ctx.stoppable` scope delivers the
cancellation and calls `root.abort()`, which aborts the request in flight and
stores pi's abort marks; the submission settles `unanswered: aborted`, `ask`
rejects, and the invocation ends with `CancelledError` (S-22). The history
holds the message with no reply (A-19). Source:
`packages/agents/src/pi/index.ts` `ask`.

**C-2.** During a model request, LangGraph: `ask`'s `ctx.stoppable` signal
aborts in the same tick, the run rejects at once (A-23), and the invocation
ends with `CancelledError`. The step is not stored, so the thread holds the
message with no reply. Source: `packages/agents/src/langgraph/index.ts` `ask`.

**C-4.** During a tool's own work, pi: `ask`'s `ctx.stoppable` scope delivers
the cancellation and calls `root.abort()`; pi aborts the tool's
`context.abortSignal`, waits for `execute` to settle, and settles the
submission `unanswered: aborted`. The invocation ends with `CancelledError`. A
tool that ignores the signal runs to its end first, kept alive (A-20). Source:
`packages/agents/src/pi/index.ts` `ask`.

**C-5.** During a tool's own work, LangGraph: the run rejects at once and the
invocation ends with `CancelledError`, whether or not the tool honours its
`config.signal`. A tool that ignores the signal runs on in the process after
the invocation ended; if it already got `ctx` from `sessionContext(config)`
before the cancellation and makes a `ctx.rpc` after it, the call is made and
the callee runs on (the runtime's rule for a call made after a delivered
cancellation, S-19; check `config.signal?.aborted` before a call that must not
happen after a cancellation). Source: `packages/agents/src/langgraph/index.ts`
`ask`; `packages/agents/src/langgraph/checkpointer.ts` `sessionContext`.

**C-6.** During a tool's call to another service made in this attempt, in pi,
LangGraph or OpenCode: the call's result rejects with `CancelledError`, and the
callee's invocation is cancelled before the function's end is written
(S-23); then the turn stops as in C-4, C-5 or C-13. The callee ends as Restate's cancellation makes
it end (A-8). Source: `packages/sessions/src/driver.ts`
`AttemptDriver.cancelled`. Stated inexactly: see [section 7](#rules-this-document-states-inexactly).

**C-7.** While the turn's invocation is suspended on a tool's call (U-1,
U-4, U-9): the next attempt starts with the cancellation owed (S-24). In pi, when
`ask` is what takes the owed cancellation, its `ctx.stoppable` delivers it,
opens pi, calls `abort()` on the root conversation so pi stores its abort and
does not resume the run later, and rejects with `CancelledError`; if an earlier
`ctx.db` or `ctx.rpc` call of the handler takes the owed cancellation first
(S-19), `ask` does not run, pi stores no abort, and the next message's `ask`
finishes that run before its own (T-12). In LangGraph, the state read rejects
with it, `ask` rejects, and open tool calls are answered by the next `ask`
(T-26). In OpenCode, when `ask` is what takes the owed cancellation, it boots
OpenCode without running `SessionRestart.sweep()`, cancels any
undelivered inbox item for its request id, publishes `Tool.Failed` for any
running or streaming tool part, `Step.Failed` for each incomplete assistant
step, and `Execution.Interrupted` (`reason: 'user'`) atomically while releasing
the session claim (`SessionStore.release`), and rejects with `CancelledError`
without asking the model; the next `ask` does not resume the cancelled turn. If
an earlier `ctx.db` or `ctx.rpc` call of the handler takes the owed cancellation
first (S-19), `ask` does not run and the next `ask` resumes the left turn (T-48).
The call it was suspended on is not cancelled and runs to its end.
Source: `packages/agents/src/pi/index.ts` `ask`;
`packages/agents/src/opencode/index.ts` `ask`, `interruptClaimed`;
`packages/sessions/src/session.ts` `Attempt.asked`.

**C-8.** Between two attempts (an attempt ended, the retry not started): as in
C-7, the next attempt starts with the cancellation owed and ends with
`CancelledError`; the model is not asked in that attempt (and in pi and
OpenCode, if an earlier call of the handler takes the cancellation before `ask`,
the next message finishes or resumes the run first, T-12, T-48). Restate starts
that attempt when the retry is due, not at the cancellation (A-13). Calls the
ended attempt made are not cancelled. Source: `packages/agents/src/pi/index.ts` `ask`;
`packages/agents/src/opencode/index.ts` `ask`, `interruptClaimed`;
`packages/sessions/src/session.ts` `Attempt.asked`.

**C-9.** After `ask` returned and no scope is open, the cancellation is owed.
The invocation ends with `CancelledError` only if the function then makes a
`ctx.db` call or a `ctx.rpc` (or opens a stoppable scope) and rejects;
otherwise it returns and answers. Source: `packages/sessions/src/object.ts` `withAttempt`.

**C-10.** After any of C-1 to C-8 or C-12 to C-14, the next message's first model request holds
the cancelled message as a user message before the new one (A-19, A-22, A-54): pi
stored its abort and keeps the cancelled user message, LangGraph's `ask`
appends to the thread, and OpenCode keeps the interrupted user message in
`ses_main`. Source: `packages/agents/src/pi/index.ts` `ask`;
`packages/agents/src/langgraph/index.ts` `ask`;
`packages/agents/src/opencode/index.ts` `ask`.

**C-12.** During an OpenCode model request (streaming or non-streaming), or
when a cancellation is already owed before `ask` boots: `ask`'s `ctx.stoppable`
stop signal aborts, interrupting the session (`Session.interrupt`, or
`interruptClaimed` when the attempt starts cancelled), closing any open provider
WebSocket (via `SessionModelTransport` and `WebSocketTransport`), and aborting
in-flight HTTP requests through the abortable `fetch` wrapper (A-54). Open spans
end as `aborted`, the invocation ends with `CancelledError`, and the history
holds the user message with no reply. Source:
`packages/agents/src/opencode/index.ts` `ask`, `interruptClaimed`;
`packages/agents/src/opencode/host.ts` `bootOpenCode`;
`packages/agents/src/opencode/spans.ts` `SpanTracker`.

**C-13.** During an OpenCode tool's own work or call: OpenCode hands `{ signal }`
as the second argument of `execute`, and `toolGuardPlugin` (registered after all
user plugins) wraps every tool's `execute` at the Effect level so a tool never
starts once `ask`'s stop signal has aborted and a rejection (such as
`CancelledError` from `ctx.rpc`) or return after abort waits for OpenCode's
cancel signal and interrupts instead of feeding a tool error back to the model.
A tool that reads `signal` stops at once, ending its span and the step's span as
`aborted` and the invocation with `CancelledError`. A tool that ignores `signal`
is left running in the process once OpenCode's interrupt grace window (about
5 s) forces the turn to end cancelled. Source:
`packages/agents/src/opencode/index.ts` `ask`;
`packages/agents/src/opencode/host.ts` `toolGuardPlugin`.

**C-14.** OpenCode batches streamed text deltas for about 100 ms before
committing them. Cancelling mid-stream stores streamed text only once OpenCode
has flushed its delta batch (`session.text.delta`); the last moments of
streamed text can be lost at an interrupt. Source:
`packages/agents/src/opencode/index.ts` `ask`. Read: `@opencode/core@2.4.5`
(streamed text delta batching).

## 5. Suspension in a turn

**U-1.** pi: `ask` runs the whole turn inside one `ctx.stoppable` scope in the
async context, so a `ctx.suspendable` in a tool pauses that scope (also after a
retried model request from pi's backoff timer). While one tool waits in
`ctx.suspendable`, another tool running concurrently is not kept alive by the
paused turn scope; wrap its own long work in `ctx.working`. Source:
`packages/agents/src/pi/index.ts` `ask`.

**U-2.** For a turn to suspend on a tool's call, the tool awaits the call in
`ctx.suspendable` and nothing else keeps the attempt alive meanwhile: no other
scope open, no database call waiting (S-25). For the resumed turn to reach the
same callee across retries and across invocations, the call carries an
idempotency key built from the session's key and the tool call's id
(`${ctx.key}:${callId}` in pi, `${ctx.key}:${toolCall.id}` in LangGraph; A-32).
Source: `packages/sessions/src/stop.ts` `Stop.suspendable`.

**U-3.** pi, when the call answers: the next attempt's `ask` resumes pi's
scheduler (A-17), which runs the tool call again; with `replay: 'safe'` it
runs under the same call id, its keyed call gets the callee's result (a
keyed call of a workflow's `run` fails instead, A-9, and the model gets that
failure as the tool's result), and the model is not asked again
for the reply that called the tool (A-16). What the tool did before its
`ctx.suspendable` is done again. Each resumption counts as a restart of the
tool's task, which `restartLimit: Infinity` does not limit (A-17). Source:
`packages/agents/src/pi/index.ts` `withDefaultSettings`, `ask`.

**U-4.** LangGraph: `ask` runs the graph inside one `ctx.stoppable` scope in
the async context, so a `ctx.suspendable` in a tool pauses that scope (for
`ask`, and for an author's own `ctx.stoppable` wrapping `invoke` or `stream`).
While one tool waits in `ctx.suspendable`, another tool running concurrently is
not kept alive by the paused run scope; wrap its own long work in
`ctx.working`. Source: `packages/agents/src/langgraph/index.ts` `ask`.

**U-5.** LangGraph, when the call answers: the next attempt's `ask` resumes the
run (T-21), the tools step runs again with the same tool call ids, the keyed
call gets the callee's result, and the model reply that called the tool is not
requested again (A-22). A run another invocation left is resumed the same way
by an `ask` under its request id (T-3), so a LangGraph tool's key is built
from the session's key and the tool call's id (`${ctx.key}:${toolCall.id}`),
never from the invocation id: the call id is the stored AI message's, the
same in every run of the call, and unique in the thread as long as the model
gives each call an id of its own (A-49). Source: `packages/agents/src/langgraph/index.ts`
`ask`.

**U-7.** Waits that keep a turn's invocation running: every model request, a
tool's own work, a tool's call awaited outside `ctx.suspendable`, and the
database's calls. Source: `packages/agents/src/pi/index.ts` `ask`;
`packages/agents/src/langgraph/index.ts` `ask`;
`packages/agents/src/opencode/index.ts` `ask`.

**U-9.** OpenCode: `ask` runs the turn inside one plain `ctx.stoppable` scope
in the async context, so a `ctx.suspendable` in a tool pauses that scope and
lets Restate suspend the invocation when nothing else keeps it alive. Because
resumption asks the model again rather than re-running the cut-off tool call
directly (U-10), prefer awaiting `ctx.rpc` directly unless an answer that may
not know the tool's result is acceptable. While one tool waits in
`ctx.suspendable`, another tool running concurrently is not kept alive by the
paused run scope; wrap its own long work in `ctx.working`. Source:
`packages/agents/src/opencode/index.ts` `ask`.

**U-10.** OpenCode, when a suspended call answers or after a crash in a tool:
the next attempt's `ask` boots OpenCode and runs `SessionRestart.sweep()`,
which marks the cut-off tool call as interrupted, appends a synthetic restart
notice, and makes one model request after the resume (A-56). Whether the model
calls the tool again is the model's choice: with the scripted model, it emits a
new tool call with a new call id, and a tool's idempotency key built from
`ctx.request.id`, the tool name, and explicit effect fields reaches the same
callee invocation and gets its result (A-9, A-32); observed with a real model
(`gpt-6-sol`, one kill run and one suspension run, not tested in CI), that one
request after the resume was the final answer without re-calling the tool, so
the answer did not know the tool's result even though the callee's effect
landed. Source: `packages/agents/src/opencode/index.ts` `ask`;
`packages/agents/src/opencode/host.ts` `bootOpenCode`.

## 6. Assumptions

Each is a statement this repository does not decide, what breaks if it is
false, and how we would notice.

### Restate

The Restate this repository runs on serves the explicit recovery protocol,
version 1: no released Restate does yet. It is the image
`ghcr.io/restatedev/restate:1.8.2-sessions`; the
assumptions below were read against it.

**A-1.** Restate runs at most one exclusive invocation per key at a time, and
one attempt of it at a time; shared handlers run beside it. Breaks: S-4, T-8,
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
against the retry policy. Breaks: S-11: an attempt with nothing pending,
shut down repeatedly, would back off or pause. Notice: `test/protocol.test.ts`
"a restarted attempt runs the handler again…"; `explicit-recovery.ts` check 6
timing; growing retry counts. Not observed by a check: that such a restart is
not counted against the policy (no check exhausts it).

**A-50.** Restate keeps an invocation's own state (the protocol's invocation
scope) for that invocation alone: every attempt of it reads what an earlier
attempt set, after a retry and after a suspension, and another invocation of
the same key reads none of it; it is dropped when the invocation ends.
Breaks: S-41. Notice: `test/invocation.test.ts` "storage survives a retry
and a suspension…". Not observed by a check: that the state is
dropped when the invocation ends (Restate's SQL introspection shows no state
of the invocation scope).

**A-51.** Restate keeps every signal an invocation receives, by name, in the
order they arrive, for as long as the invocation runs: one sent before the
invocation reads it as well as one sent while it waits, through the admin
API (`POST /invocations/<id>/signals/<name>`, the body as the payload) or by
another invocation. It answers the read of index `i` of a name once the
signal at `i` has arrived, at once if it has, and the same in every attempt.
Breaks: S-42. Notice: `test/invocation.test.ts`, `test/protocol.test.ts` "a
signal read suspends the invocation…".

**A-52.** Restate answers a signal send that wants its result once it has
applied it: the send is on the sender's record, and the signal is on its way
to its target, which keeps it (A-51). Each send adds a signal; Restate drops
no repeat. A send to an invocation that has ended is applied too, and changes
nothing there. Breaks: S-43. Notice: `test/invocation.test.ts` "a send
resolves once Restate applied it…", "a send to an invocation that already
ended…", "each attempt that sends adds a signal…".

### pi (`@earendil-works/pi-durable`, read at 1.8.0; `peerDependencies` allows `~1.8.0`)

**A-15.** A submission whose request id the conversation already holds returns
the stored submission without writing. Breaks: T-12: a retry submits the
message a second time; T-3: a second `ask` under one id stores its message. Notice: `pi.test.ts`. Read:
`@earendil-works/pi-durable@1.8.0` `dist/harness/submissions.js`
`admitSubmission`.

**A-16.** A tool call cut off in its `execute` phase runs again under the same
call id only if the stored and the current tool both say `replay: 'safe'`;
otherwise it ends with an "interrupted" error result and the run continues.
Breaks: T-14, U-3. Notice: `pi.test.ts`. Read:
`@earendil-works/pi-durable@1.8.0` `dist/harness/tool.js` `ToolTask`.

**A-17.** `Harness.open` counts a restart of every task it finds running
(`restartLimit`, default 5, ends a task cut off that often) but runs none: pi's
scheduler opens paused, and runs them once something resumes it (a submit, a
wait, an abort, a signal). A read-only Harness resumes nothing. When a run
fails (pi's reasons `model_error`, `no_model`, `interrupted`, `restart_limit`,
`nothing_to_answer` and `turn_limit`), `settings.afterFailedRun` (pi's default
`'keep'`) decides the inputs queued behind it: `'keep'` leaves them queued until
the next input, `'continue'` starts the next run with them, and `'withdraw'`
settles them `unanswered` with reason `run_failed`. Breaks: T-12, U-3. Notice:
`pi.test.ts`. Read: `@earendil-works/pi-durable@1.8.0`
`dist/harness/scheduler.js` `restarts`; `@earendil-works/pi-durable@1.8.0`
`dist/harness/agent.js` `DEFAULT_RESTART_LIMIT`, `resolveSettings`;
`@earendil-works/pi-durable@1.8.0` `dist/harness/types.d.ts`
`HarnessSettings.afterFailedRun`; `@earendil-works/pi-durable@1.8.0`
`dist/harness/generation.js` `prepareFailure`, `endFailedRun`.

**A-18.** pi charges a model request cut off by a restart as a failed attempt of
`settings.retry` (default 3 retries from a base delay of 2 s), as it does a
retryable model error, and ends the run unanswered once the policy gives up.
Breaks: T-13, T-15. Notice: `pi.test.ts`. Read:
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

**A-46.** `Harness.root(context, { agent })` applies `agent` only in the commit
that creates the root conversation; on a root that exists it returns it
unchanged. A conversation's agent changes only through pi's own `configure`
on it (`Conversation.configure`). Breaks: T-11. Notice: `pi.test.ts`. Read:
`@earendil-works/pi-durable@1.8.0` `dist/harness/harness.js` `#create`;
`@earendil-works/pi-durable@1.8.0` `dist/harness/agent.js` `configure`.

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
Breaks: T-40 (a step not shown, or not named), T-21 (a retry starts
a second run of the message). Notice: the T-40 tests of `langgraph.test.ts` and
`test/langgraph-spans.test.ts`.

### OpenCode (`@opencode/core` 2.4.5, `@opencode/plugin` 2.4.5, `@opencode/server` 2.4.5, `effect` 4.1.0)

**A-53.** `OpenCodeDatabase.layerFromClient` runs OpenCode's SQLite migrations
on startup and refuses a non-empty database that has no `session` table.
Breaks: T-44, T-45 (views cannot read OpenCode history; a polluted `opencode`
database fails at boot). Notice: `opencode.test.ts` A-53 tests; `turns.ts`
history-while-running check. Read: `@opencode/core@2.4.5` `Database`.

**A-54.** `Session.interrupt` ends an active session execution as interrupted,
closing any open provider WebSocket (during handshake, send, wait, or streaming
via `SessionModelTransport` and `WebSocketTransport`; `Scope.close` also closes
all channels on host teardown — read in `@opencode/core@2.4.5`,
`@opencode/ai@2.4.5`, and `ws`, not exercised live). Provider HTTP calls (and
non-primary requests such as `SessionTitle`, or the HTTP fallback when WebSocket
connect fails or `transport: 'http'` is set) route through the configured
`fetch` (abortable via our signal wrapper even when a non-streaming call omits
`signal`), whereas OpenCode's default OpenAI WebSocket path connects directly
through `ws` and bypasses `fetch`. Even with discovery disabled, OpenCode
2.4.5's runtime still probes `~/.aws/*` and `~/.config/gcloud/*` and creates
empty XDG/temp directories. Breaks: C-12, T-45, T-46 (aborted requests hanging,
or host files leaking). Notice: `opencode.test.ts` A-54 test; `turns.ts`
cancel-during-model check; `opencode-machine.test.ts`. Read:
`@opencode/core@2.4.5` `Session`, `SessionModelTransport`,
`@opencode/ai@2.4.5` `WebSocketTransport`, `@opencode/server@2.4.5`
`ServerFetch`.

**A-55.** OpenCode retries retryable provider errors internally (up to 10
retries per step, emitting `session.retry.scheduled`) and ends the turn with an
`idle` outcome of `failed` when retries give up or on a non-retryable 4xx
error. Breaks: T-42, T-47 (provider errors surfacing as retryable instead of
terminal, or missing retry spans). Notice: `opencode.test.ts` and
`opencode-spans.test.ts` A-55 tests; `test/opencode-spans.test.ts`; `turns.ts`
400 check. Read: `@opencode/core@2.4.5` `SessionRetry`.

**A-56.** `SessionRestart.sweep()` marks any in-flight tool call of an
interrupted attempt as interrupted, inserts a synthetic restart notice, and
makes one model request after the resume rather than re-running the original
tool call id (`Tool.durable` and `Tool.idempotent` do not apply to direct tool
calls). Whether the model calls the tool again is the model's choice: scripted
tests re-call under a new call id; observed with `gpt-6-sol` (one kill run and
one suspension run), the model answered without re-calling the tool. Breaks:
U-10, T-41 (a tool keying on OpenCode's call id would invoke its callee twice
when the model retries, and a model that does not retry leaves the answer
without the tool's result). Notice: `opencode.test.ts`, `suspendable.test.ts`,
and `turns.ts` A-56 checks. Read: `@opencode/core@2.4.5` `SessionRestart`.

### Across frameworks, and model providers

**A-26.** A model provider rejects a request whose history holds a tool call
with no answer before the next user message, and accepts pi's answer to a
cut-off call ("interrupted") in its place (T-14), and LangGraph's answers
appended out of position (T-26). Breaks: T-14, T-26, C-10 (the message after
a cut-off or cancelled turn is rejected). Notice: a 400 from a provider on the message after a cut-off turn
(`real-model.ts`, run by hand with a provider's key).

### Authors and model providers

**A-32.** The author builds a tool's idempotency key from the session's key and
the tool call's id (`${ctx.key}:${callId}` in pi, `${ctx.key}:${toolCall.id}`
in LangGraph, U-2, U-5), or from `ctx.request.id`, the tool name, and explicit
effect fields (OpenCode, U-10), declares pi tools `replay: 'safe'` where running again
is safe, compiles the LangGraph app once with `SqlCheckpointSaver()`, selects
pi extensions by name only with `tools` among them, does not remove the
request's message from a LangGraph state mid-run, and names its own tables
other than `restate_pi_*` and `langgraph_*`. `${ctx.key}:${callId}` assumes the
model provider does not repeat a call id on the same key within Restate's
idempotency retention (pi passes the provider's id through, and an
OpenAI-compatible server may return an empty id or `call_0` per response,
causing a later call to receive an earlier call's result); with such a provider,
the author adds what makes the call unique, such as the request id and the
fields of the effect. Breaks: T-9, T-14, T-21, U-2, U-3. Notice: a callee
invoked twice; a later tool call returning an earlier call's result; a tool
call answered as interrupted; a message asked twice; a thread a retry does not
find.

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

**A-39.** LangGraph's `recursionLimit` (25 unless the config sets one) ends a
run that keeps stepping with `GraphRecursionError`, which T-24 makes terminal.
Breaks: T-24 (a run that loops would be retried by Restate, asking the model
each time). Notice: `langgraph.test.ts` "ends a run LangGraph's runtime fails
as a retry would again"; the default is a test's constant.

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

## 7. Known limits and open decisions

`@restatedev/agents` integrates pi (`@restatedev/agents/pi`), LangGraph (`@restatedev/agents/langgraph`), and OpenCode (`@restatedev/agents/opencode`).

| Rule                  | What happens today                                                                                                                                                                                                                                                                                                                                                                              | Alternative                                                                                                                                                                                                                                     |
| --------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| S-24, C-7             | A cancellation after a suspension ends the turn, but the call the invocation was suspended on is not cancelled and runs to its end.                                                                                                                                                                                                                                                             | Record the calls in flight (their invocation ids) in the database, and cancel them in the next attempt.                                                                                                                                         |
| S-18                  | A call the handler does not await takes the cancellation (its result rejects), so the next `ctx.db` call is not failed and a handler that returns answers.                                                                                                                                                                                                                                      | Count only awaited results as delivery, or always owe the cancellation to the next call.                                                                                                                                                        |
| S-14                  | A database call made once the attempt's end closed its session fails with a plain `Error`, not `AttemptShutDown`; a call already waiting on Restate as the attempt ends may get either, whichever reaches it first.                                                                                                                                                                             | Map a call on a session closed by the attempt's end to `AttemptShutDown`.                                                                                                                                                                       |
| S-34                  | `SqlError` is not exported, so `cause instanceof SqlError` is not possible.                                                                                                                                                                                                                                                                                                                     | Export it.                                                                                                                                                                                                                                      |
| T-13                  | A pi model request cut off four times (crashes or attempt ends), or failed and cut off four times in all, ends the turn with a `TerminalError`, though `restartLimit` is `Infinity`; the turn is never answered.                                                                                                                                                                                | Raise `settings.retry.maxRetries`, or count cut-offs apart from model errors.                                                                                                                                                                   |
| T-6                   | pi's `messages` writes pi's tables on a key where they are missing or behind, so it cannot run in a view.                                                                                                                                                                                                                                                                                       | Read without migrating, returning `[]` when the tables are missing.                                                                                                                                                                             |
| S-12                  | After a handler's end is written, the stop signal and `attemptCompletedSignal` abort with `AttemptShutDown`, which names a shutdown.                                                                                                                                                                                                                                                            | A reason that names the attempt's normal end.                                                                                                                                                                                                   |
| S-37                  | A `ctx.db` call from work started before a transaction, which its body awaits, deadlocks instead of being refused.                                                                                                                                                                                                                                                                              | Track the calls queued before the transaction, and refuse an await of one inside the body.                                                                                                                                                      |
| S-40                  | An invocation cancelled while its handler waits with nothing keeping it alive is restarted at every inactivity timeout as well (each next attempt starts with the cancellation owed, which nothing takes while it waits), and logs no warning.                                                                                                                                                  | Log the warning for it too, naming the owed cancellation: the package's (`AttemptDriver.endedUnkept` drops the cancellation's guard). That such an invocation is restarted at all, and not ended as cancelled, is Restate's (A-14).             |
| A-13, C-8             | A cancellation of an invocation that waits for its retry takes effect only when the retry is due.                                                                                                                                                                                                                                                                                               | Restate's to change; keep retry delays short.                                                                                                                                                                                                   |
| T-3, T-12             | A request id that differs between attempts (a random one) is not found by the retry: the message makes two turns, and a tool the model calls runs in each.                                                                                                                                                                                                                                      | Use an id that is the same on every attempt.                                                                                                                                                                                                    |
| T-12                  | A pi run left unfinished by a killed invocation finishes when the next message is submitted, running its `replay: 'safe'` tools again under the same call id; if that left run fails on a model error, `afterFailedRun: 'continue'` starts the next run with the new message, leaving the left message unanswered in the conversation.                                                          | Build tool idempotency keys from `${ctx.key}:${callId}` so the callee runs once.                                                                                                                                                                |
| T-24, T-15            | LangGraph retries through Restate, without limit, a model request that failed with a 408, 409, 425, 429 or 5xx status or none (a network error); pi ends the turn with a `TerminalError` once its retry policy gives up.                                                                                                                                                                        | Make LangGraph's retries bounded.                                                                                                                                                                                                               |
| T-26                  | LangGraph's `ask` answers open tool calls with a synthetic error message, appended out of position for calls before the last message; the answer says nothing of what a cut-off tool had done.                                                                                                                                                                                                  | Remove the unanswered calls, or insert each answer after its call.                                                                                                                                                                              |
| T-21                  | LangGraph finds its retry by the message's id in the thread; a graph that removes the message asks it again.                                                                                                                                                                                                                                                                                    | Record the request id outside the messages channel (checkpoint metadata or a table).                                                                                                                                                            |
| U-1, U-4              | `ask` runs the turn in one `ctx.stoppable` scope, so while one tool waits in `ctx.suspendable`, a concurrent tool's own work is not kept alive unless wrapped in `ctx.working`.                                                                                                                                                                                                                 | Open a scope per tool, or wrap concurrent long work in `ctx.working`.                                                                                                                                                                           |
| T-3, T-21             | Two LangGraph asks made at once on one thread are two runs from one checkpoint: both answered, and the thread keeps only the run stored last.                                                                                                                                                                                                                                                   | Queue the asks on a thread.                                                                                                                                                                                                                     |
| T-21                  | A LangGraph `ask` under the id of a message whose run never ended and that another message followed returns the last message before the next one: the message itself, or T-26's error answer, as if it were the answer.                                                                                                                                                                         | Reject such an `ask`, or return what the run's last AI message said; either is a choice LangGraph does not make.                                                                                                                                |
| T-21                  | `ask` tells a LangGraph turn by its human message: a graph whose node adds a human message during the run, cut off after it, is not resumed by the retry, which returns the last message before the node's.                                                                                                                                                                                     | Find the run by its input checkpoint (LangGraph's metadata `source: 'input'`) rather than by the human messages.                                                                                                                                |
| T-39, T-40            | What a tool or node does (its calls, spans and commits) is beside its span, not under it: telemetry and callbacks open the spans, and nothing runs inside one.                                                                                                                                                                                                                                  | Wrap a tool's work in `ctx.span` inside the tool if nesting is wanted.                                                                                                                                                                          |
| S-41                  | A write to `ctx.invocation.storage` and a database commit are two actions: an attempt that ends between them leaves the commit without the write, so the work before a stored position can run again.                                                                                                                                                                                           | Let a commit's atomic group carry invocation-state writes (the binding's `VmCommit`); until then, keep a position the work depends on in the database, in the work's transaction.                                                               |
| T-44, A-53            | OpenCode's `messages()` boots OpenCode and runs SQLite migrations on the `opencode` database, so it must run in a handler rather than a view.                                                                                                                                                                                                                                                   | Read OpenCode's message tables directly without booting migrations, returning `[]` when missing.                                                                                                                                                |
| T-41, U-9, U-10, A-56 | OpenCode's `SessionRestart` marks a cut-off tool call interrupted, appends a synthetic restart notice, and makes one model request after the resume instead of re-running the call id directly; whether the model calls the tool again (under a new call id) or answers without knowing the tool's result (observed with `gpt-6-sol` after both a kill and a suspension) is the model's choice. | Await `ctx.rpc` directly to hold the process unless an answer that may not know the tool's result is acceptable, or wait for OpenCode upstream replay-by-call-id support.                                                                       |
| T-42, A-55            | A refused OpenCode turn (such as a 400) leaves its user message in `ses_main` unanswered, so repeating the same message shows the model both messages (observed with `gpt-6-sol`: two `transfer` calls under the same idempotency key — one callee effect — and an answer claiming it moved the amount twice).                                                                                  | Account for the prior unanswered message when resending, or enforce callee-side idempotency and check the result.                                                                                                                               |
| T-48, C-7, C-8        | An OpenCode turn left unfinished by a killed invocation (or by a cancellation taken by an earlier `ctx.db` or `ctx.rpc` call before `ask`) is resumed by the next invocation's `SessionRestart.sweep()` under the new invocation's `ctx.request.id`, so if the model calls the tool again, a `${ctx.request.id}:...` tool key invokes the callee a second time.                                 | Keep `ask` first in the handler if a suspended cancellation must not resume; key effects that must happen at most once across killed invocations by a caller-supplied id independent of `ctx.request.id`, or enforce idempotency at the callee. |
| T-47                  | What an OpenCode tool does is beside its span, not under it, each `model` span covers the whole step (overlapping its `tool` spans) because `session.step.streamed` carries no status and fires before mid-stream failures, and the first turn's background `SessionTitle` request (`kind: 'title'`) has no span.                                                                               | Wrap tool bodies in `ctx.span` in the tool; close `model` spans on streaming end once OpenCode emits stream outcome status.                                                                                                                     |
| C-13                  | An OpenCode tool that ignores `signal` holds cancellation for OpenCode's ~5 s interrupt grace window before ending cancelled and leaving the tool running in the process.                                                                                                                                                                                                                       | Pass `signal` to slow work inside tools.                                                                                                                                                                                                        |
| C-14                  | OpenCode batches streamed text deltas for about 100 ms, so the last moments of streamed text can be lost on an interrupt.                                                                                                                                                                                                                                                                       | Treat interrupted turns as unanswered.                                                                                                                                                                                                          |
| T-46, A-54            | With discovery off, OpenCode 2.4.5's runtime still probes `~/.aws/*` and `~/.config/gcloud/*` and creates empty XDG/temp directories on the host filesystem.                                                                                                                                                                                                                                    | Run in a container or restricted environment.                                                                                                                                                                                                   |
| S-19, C-5             | A LangGraph tool or node that already got `ctx` from `sessionContext(config)` before the cancellation, was busy with its own work, and makes a `ctx.rpc` after it still makes the call and leaves the callee running while the turn has ended cancelled (the runtime's rule for a call made after a delivered cancellation, S-19).                                                              | Refuse `ctx.rpc` after a delivered cancellation in `@restatedev/sessions`; today, check `config.signal?.aborted` before a call that must not happen after a cancellation.                                                                       |

### Rules this document states inexactly

These rules are stated more strongly than the code behaves, or their tests would not notice if they were false; each is listed with what holds.

| Rule | What the rule says                                                                                | What holds instead                                                                                                                                                                                                                                                                         |
| ---- | ------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| C-6  | The callee's invocation is cancelled before the function's end is written.                        | The driver issues the cancellations before it writes the end, but no test tells that order from the other (S-23).                                                                                                                                                                          |
| S-5  | The addon opens a view's session as a reader, which refuses a write too; either alone refuses it. | Only `PRAGMA query_only = 1` refuses a writing statement: a session the addon opens as a reader, without the PRAGMA, takes the write and reads it back. What the reader changes is the view's store, which refuses to store a write (`refusedWrite`; on the VM, "a view writes no state"). |
| T-26 | Each tool call of any AI message that no `ToolMessage` answers gets an error answer.              | A tool call without an `id` gets none: `answersToOpenCalls` skips it.                                                                                                                                                                                                                      |

**Rules whose tests are weaker than the rule.** Each line names a change of the source that makes the rule false and that the rule's tests do not notice.

| Rule | Change the tests do not notice                                                                                                                                  |
| ---- | --------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| C-6  | Removing `cancelPreviousCalls` from `AttemptDriver.cancelled`: the host of `packages/agents`' unit tests cancels no callee (the S-18 and S-23 tests notice it). |
| S-26 | Dropping `scope.stop === this` from `Stop.#enclosing`, so a `ctx.suspendable` pauses an enclosing scope of another attempt.                                     |
| S-40 | Logging the warning for a view's attempt too (dropping the `entry.view` check in `serveSession`): no test restarts a view.                                      |

## 8. Where each rule is tested

The table below is generated, not written: `packages/agents/test/semantics.test.ts`
makes it from the ids this document defines and the tags of the tests. A tag
is an id in square brackets at the start of a unit test's title in
`packages/sessions/test` or `packages/agents/test` (several as `[S-3][T-2]`), or
of a real-server check: a label in `packages/e2e/*.ts` (as `[S-3, T-2]`; `|`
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

Reasons, one line each (`- <ids>: not unit-testable: <reason>` or
`- <ids>: no real-server check: <reason>`), which the table repeats:

- S-1, S-2, S-3, S-10, S-11, S-12, S-16, S-17, S-21, S-23, S-24, S-27, S-28, S-30, S-33, S-39: not unit-testable: decided between the driver, the VM and Restate on the protocol's wire, which only the runtime speaks; the unit tests run attempts without shared-core's VM (`driver.test.ts` drives the driver on a VM of its own, for which waits a cancellation takes), so these are checked against the runtime image (`test/*.test.ts`).
- A-2, A-3, A-5, A-6, A-7, A-8, A-9, A-10, A-11, A-14, A-45, A-50, A-51, A-52: not unit-testable: what Restate does with an attempt's messages; no unit test has Restate.
- A-35: not unit-testable: a deployment's heartbeat setting against Restate's inactivity timeout; the interval this package works out is S-9's, unit-tested.
- A-42: not unit-testable: the durability of what Restate stores; no unit test has Restate.
- A-44: not unit-testable: how promptly Restate answers the database's reads and commits; no unit test has Restate.
- A-13: not unit-testable: when Restate starts the next attempt after a cancellation is Restate's, and no unit test has Restate; the repository's side, a retry that starts with the cancellation owed, is S-21's.
- A-26: not unit-testable: what a model provider accepts; only a real provider shows it (`real-model.ts`).
- A-37: not unit-testable: Restate's per-key queue; the repository's side, registering handlers as exclusive, is S-4's.
- S-35: no real-server check: what the session does after the function settles (the other databases end, then the object's is saved) is decided in the process, and Restate sees only the commits; the unit tests run it over a store of their own.
- T-9: no real-server check: decided in the process by the integration over its framework, with no message to or from Restate of its own; the unit tests run the same code and the framework itself.
- A-44: no real-server check: needs a cancellation that arrives while a `ctx.db` call waits on Restate, a window a real-server check cannot hit on purpose; the unit tests play Restate's acks by hand.
- A-15, A-18, A-21, A-24, A-39, A-49: no real-server check: a framework's own behaviour in the process, at the version this document names; Restate takes no part, and the unit tests run the framework itself.
- T-43, T-45, T-46: no real-server check: decided in the process by OpenCode's SQLite adapter, teardown wrapper, and discovery-off layers with planted host files; Restate takes no part, and the unit tests run OpenCode itself.
- C-14: no real-server check: observing OpenCode's ~100 ms streamed delta batch flush requires subscribing to OpenCode's in-process `session.text.delta` event before cancelling; the unit test runs OpenCode itself against a scripted streaming server.
- A-42: no real-server check: needs a machine failure (state Restate acked, lost with its machine); the crash suites kill processes, not machines.

<!-- prettier-ignore -->
| Id | Unit tests | Real-server checks | Not unit-testable | No real-server check |
| --- | --- | --- | --- | --- |
| S-1 |  | `concurrency.ts` "a retried attempt starts over, and reads what the one before committed"; `explicit-recovery.ts` "work outside working past the inactivity timeout is cut off, and the next attempt starts at once"; `test/protocol.test.ts` "a restarted attempt runs the handler again from what is stored"; `test/semantics.test.ts` "a retry runs from the first line with a new context and database, finds what was committed, and makes the call again" | decided between the driver, the VM and Restate on the protocol's wire, which only the runtime speaks; the unit tests run attempts without shared-core's VM (`driver.test.ts` drives the driver on a VM of its own, for which waits a cancellation takes), so these are checked against the runtime image (`test/*.test.ts`). |  |
| S-2 |  | `concurrency.ts` "a retried attempt starts over, and reads what the one before committed"; `crash.ts` "the bank neither made nor lost money"; `explicit-recovery.ts` "work outside working past the inactivity timeout is cut off, and the next attempt starts at once"; `test/protocol.test.ts` "runs a handler, commits its database and its send as one atomic group, and answers"; `test/semantics.test.ts` "a retry runs from the first line with a new context and database, finds what was committed, and makes the call again" | decided between the driver, the VM and Restate on the protocol's wire, which only the runtime speaks; the unit tests run attempts without shared-core's VM (`driver.test.ts` drives the driver on a VM of its own, for which waits a cancellation takes), so these are checked against the runtime image (`test/*.test.ts`). |  |
| S-3 |  | `turns.ts` "a model request longer than the inactivity timeout is answered by the first attempt (counted by its ctx.request.id), asked once"; `test/semantics.test.ts` "a retry runs from the first line with a new context and database, finds what was committed, and makes the call again" | decided between the driver, the VM and Restate on the protocol's wire, which only the runtime speaks; the unit tests run attempts without shared-core's VM (`driver.test.ts` drives the driver on a VM of its own, for which waits a cancellation takes), so these are checked against the runtime image (`test/*.test.ts`). |  |
| S-4 | `sessions/test/options.test.ts` "for a handler with none, one with its own, one with an output serde and a view, of an object with options and of one without"; `sessions/test/options.test.ts` "on an endpoint with default service options, under the object's and the handler's own"; `sessions/test/options.test.ts` "state, enableLazyState and onJournalMismatchErrors: on a handler or the object when it is defined, in the endpoint's default service options once a session object is bound"; `sessions/test/options.test.ts` "use the calling handler's serde, else its object's, as the SDK's clients do"; `sessions/test/semantics.test.ts` "a handler is registered as an exclusive handler of a virtual object, a view as a shared one, both on the explicit recovery protocol" | `crash.ts` ": available …, sold …"; `turns.ts` "a second message sent while a turn runs is answered after it; the history holds both turns in order"; `turns.ts` "a history read while a turn runs answers after the turn (a handler), with its answer"; `turns.ts` "a history read while a turn runs answers at once (a view), without the running turn's answer"; `test/endpoint.test.ts` "declares the session objects on the explicit recovery protocol, and the SDK keeps its journaled services"; `test/options.test.ts` "the object's serde decodes the input and encodes the output, as discovery declares"; `test/options.test.ts` "the endpoint's default serde does, for an object that sets none"; `test/options.test.ts` "the object's hooks wrap each attempt: the handler interceptor runs around the function"; `test/options.test.ts` "a hook's handler interceptor and its next() reject with what ended the attempt, while the function runs on" |  |  |
| S-5 | `sessions/test/reader.test.ts` "refuses a write, which no attempt would keep"; `sessions/test/schema.test.ts` "reads a key never written as empty tables, in a shared handler, storing nothing"; `sessions/test/session-object.test.ts` "a context has the key, the request, the database, calls, cancel, working, stoppable, suspendable, span and invocation; a view no sends, working, span or invocation, and reads only"; `sessions/test/session-object.test.ts` "a view's write fails, rather than vanish" | `test/protocol.test.ts` "a view has no invocation of its own: it neither reads nor sends signals"; `test/semantics.test.ts` "a view reads empty tables on a key never written, and a write through it fails with a TerminalError" |  |  |
| S-6 | `sessions/test/semantics.test.ts` "the object preloads the database head alone, and reads every other key lazily" | `concurrency.ts` "a view reads the database as of its start: a commit made before its first read is not in it"; `crash.ts` ", read …: available …, out …"; `crash.ts` ": a view's two reads" |  |  |
| S-7 | `sessions/test/semantics.test.ts` "an exclusive attempt opens its database as it starts; a view, and a database from database(), only on their first call" | `crash.ts` "each transfer on both keys or neither"; `test/commits.test.ts` "a database from database(ctx.db, name) keeps its rows through checkpoints and garbage collection, under keys of its own" |  |  |
| S-8 | `sessions/test/stop.test.ts` "count while open, and tell the first one opening"; `sessions/test/stop.test.ts` "a working scope whose work throws is closed: it counts no more, and the error is the work’s" | `explicit-recovery.ts` "work in working past the inactivity timeout answers in one attempt: the heartbeat kept it alive"; `explicit-recovery.ts` "work in working beside an outstanding call answers in one attempt"; `turns.ts` "a model request longer than the inactivity timeout is answered by the first attempt (counted by its ctx.request.id), asked once"; `turns.ts` "a tool's own work longer than the inactivity timeout runs once, in one attempt"; `test/semantics.test.ts` "work in ctx.working longer than the timeout answers in one attempt; outside it, the attempt is shut down and restarted" |  |  |
| S-9 | `sessions/test/driver.test.ts` "is worked out once, when the attempt starts"; `sessions/test/driver.test.ts` "is never longer than a timer holds, whatever the inactivity timeout or RESTATE_SESSIONS_HEARTBEAT"; `sessions/test/options.test.ts` "on an endpoint with default service options, under the object's and the handler's own"; `sessions/test/semantics.test.ts` "is a third of the handler’s inactivity timeout, else its object’s, else of a minute"; `sessions/test/semantics.test.ts` "RESTATE_SESSIONS_HEARTBEAT overrides it when it is a positive number, and only then" | `explicit-recovery.ts` "work in working past the inactivity timeout answers in one attempt: the heartbeat kept it alive"; `explicit-recovery.ts` "work in working beside an outstanding call answers in one attempt"; `turns.ts` "a model request longer than the inactivity timeout is answered by the first attempt (counted by its ctx.request.id), asked once"; `test/semantics.test.ts` "work in ctx.working longer than the timeout answers in one attempt; outside it, the attempt is shut down and restarted" |  |  |
| S-10 |  | `explicit-recovery.ts` "work outside working past the inactivity timeout is cut off, and the next attempt starts at once"; `turns.ts` "without the keep-alive (NO_KEEPALIVE), the same request is cut off and made again"; `test/semantics.test.ts` "work in ctx.working longer than the timeout answers in one attempt; outside it, the attempt is shut down and restarted" | decided between the driver, the VM and Restate on the protocol's wire, which only the runtime speaks; the unit tests run attempts without shared-core's VM (`driver.test.ts` drives the driver on a VM of its own, for which waits a cancellation takes), so these are checked against the runtime image (`test/*.test.ts`). |  |
| S-11 |  | `concurrency.ts` "a suspension resumes on the first of two pending operations"; `concurrency.ts` "no invocation of a session object is left suspended or unfinished: every one Restate suspended was woken again"; `explicit-recovery.ts` "work outside working past the inactivity timeout is cut off, and the next attempt starts at once"; `explicit-recovery.ts` "a wait on a call outside working suspends, and the next attempt starts when the call answers"; `turns.ts` "without the keep-alive (NO_KEEPALIVE), the same request is cut off and made again"; `turns.ts` "no invocation of a session object is left suspended or unfinished: every one Restate suspended was woken again"; `test/logging.test.ts` "an attempt that waits with nothing keeping it alive: Restate restarts it at its inactivity timeout, the next waits again, and each restarted attempt logs one warning"; `test/protocol.test.ts` "a call that outlives its attempt is answered to the next one, by its idempotency key"; `test/protocol.test.ts` "a restarted attempt runs the handler again from what is stored"; `test/semantics.test.ts` "the same call inside ctx.suspendable suspends; the answer starts the next attempt, which reaches it by its key"; `test/semantics.test.ts` "silent with a call it does not await still outstanding, the attempt is shut down and suspends; the result wakes the invocation" | decided between the driver, the VM and Restate on the protocol's wire, which only the runtime speaks; the unit tests run attempts without shared-core's VM (`driver.test.ts` drives the driver on a VM of its own, for which waits a cancellation takes), so these are checked against the runtime image (`test/*.test.ts`). |  |
| S-12 |  | `test/commits.test.ts` "an attempt that ends with its commit in flight, …: the function sees AttemptShutDown, the next attempt finds the commit once, and its send is made once"; `test/commits.test.ts` "a transaction that only sends, its attempt ended by …: the function sees AttemptShutDown, Restate runs the invocation again, and each attempt that committed made its send (… invocations)"; `test/protocol.test.ts` "a SIGTERM ends the attempt with an unasked shutdown, and Restate restarts it at once"; `test/semantics.test.ts` "at a shutdown the stop signal aborts before the request’s signal, with the one error; afterwards rpc rejects with it, a send is dropped, a new scope is aborted, and the database is closed"; `test/semantics.test.ts` "with a call pending at a shutdown, the handler sees the stop signal, then the request’s signal, then the call’s rejection, one error; a send and a cancel after it reach nothing; the next attempt runs while the first function still does"; `test/semantics.test.ts` "a handler that starts a call and returns answers; the call rejects at the end with the end's error, and its rejection, which the handler never handles, is not reported unhandled"; `test/semantics.test.ts` "after the value is written the stop signal and then the request’s signal abort with AttemptShutDown, after a retryable error with AttemptFailed" | decided between the driver, the VM and Restate on the protocol's wire, which only the runtime speaks; the unit tests run attempts without shared-core's VM (`driver.test.ts` drives the driver on a VM of its own, for which waits a cancellation takes), so these are checked against the runtime image (`test/*.test.ts`). |  |
| S-13 | `sessions/test/attempt-end.test.ts` "a statement a transaction body makes once the attempt ended does not run, and the transaction does not commit: the next attempt finds nothing"; `sessions/test/attempt-end.test.ts` "a transaction body that returns once the attempt ended, its statements made before: the transaction does not commit"; `sessions/test/attempt-end.test.ts` "the handler’s session is not saved once the attempt ended, wherever the end falls as the handler returns"; `sessions/test/attempt-end.test.ts` "the attempt ending during schema application stops remaining steps and commits nothing (a view: %s)"; `sessions/test/attempt-end.test.ts` "a transaction queued behind a slow in-flight statement does not begin or run its body once the attempt ended"; `sessions/test/attempt-end.test.ts` "a commit that fails because the attempt ended does not call rollback on the addon"; `sessions/test/attempt-end.test.ts` "the end between Attempt.close reading closed and the queued save does not call save on the addon and still closes the session" | `test/logging.test.ts` "an attempt that suspends in ctx.suspendable: no line; the next attempt answers"; `test/logging.test.ts` "an attempt that suspends, and whose function then throws an error of its own: no line; the next attempt answers"; `test/logging.test.ts` "an attempt that suspends on a call awaited outside any scope: no line; the next attempt answers"; `test/logging.test.ts` "an attempt that suspends on a call whose callee sleeps durably, outside any scope and in ctx.suspendable: no line; the next attempt answers"; `test/logging.test.ts` "an attempt that suspends on a signal read outside any scope: no line; the signal starts the next attempt, which answers"; `test/logging.test.ts` "a pi turn that suspends in its tool's ctx.suspendable: no line; the next attempt answers"; `test/logging.test.ts` "a LangGraph turn that suspends in its tool's ctx.suspendable: no line; the next attempt answers"; `test/semantics.test.ts` "at a shutdown the stop signal aborts before the request’s signal, with the one error; afterwards rpc rejects with it, a send is dropped, a new scope is aborted, and the database is closed"; `test/semantics.test.ts` "a database call made after the attempt ended does not run: the first on an open session rejects with "the database is closed", the next with AttemptShutDown, in an abort listener of the stop signal or of the end, or later; in a transaction body, its statement does not run and it does not commit; the next attempt finds nothing written"; `test/semantics.test.ts` "with a call pending at a shutdown, the handler sees the stop signal, then the request’s signal, then the call’s rejection, one error; a send and a cancel after it reach nothing; the next attempt runs while the first function still does" |  |  |
| S-14 | `sessions/test/attempt-end.test.ts` "a statement a transaction body makes once the attempt ended does not run, and the transaction does not commit: the next attempt finds nothing"; `sessions/test/attempt-end.test.ts` "a transaction body that returns once the attempt ended, its statements made before: the transaction does not commit"; `sessions/test/attempt-end.test.ts` "a call made in an abort listener of the stop signal at the end does not run: the stop signal aborts before the request’s signal"; `sessions/test/attempt-end.test.ts` "the session’s open, the attempt ending while it is in progress, makes no call once the attempt ended (a view: %s)"; `sessions/test/attempt-end.test.ts` "the handler’s session is not saved once the attempt ended, wherever the end falls as the handler returns"; `sessions/test/attempt-end.test.ts` "the attempt ending during schema application stops remaining steps and commits nothing (a view: %s)"; `sessions/test/attempt-end.test.ts` "a transaction queued behind a slow in-flight statement does not begin or run its body once the attempt ended"; `sessions/test/attempt-end.test.ts` "a commit that fails because the attempt ended does not call rollback on the addon"; `sessions/test/attempt-end.test.ts` "the end between Attempt.close reading closed and the queued save does not call save on the addon and still closes the session"; `agents/test/langgraph.test.ts` "%s in the middle of a step (including a tool that finishes afterwards) leaves no unhandled rejection" | `test/commits.test.ts` "a transaction that only sends, its attempt ended by …: the function sees AttemptShutDown, Restate runs the invocation again, and each attempt that committed made its send (… invocations)"; `test/semantics.test.ts` "at a shutdown the stop signal aborts before the request’s signal, with the one error; afterwards rpc rejects with it, a send is dropped, a new scope is aborted, and the database is closed"; `test/semantics.test.ts` "a database call made after the attempt ended does not run: the first on an open session rejects with "the database is closed", the next with AttemptShutDown, in an abort listener of the stop signal or of the end, or later; in a transaction body, its statement does not run and it does not commit; the next attempt finds nothing written" |  |  |
| S-15 | `sessions/test/stop.test.ts` "opened after the attempt’s end, has its signal aborted already, with the end"; `sessions/test/stop.test.ts` "a stoppable one takes the cancellation, and its signal aborts only while it is open"; `sessions/test/stop.test.ts` "the stop signal aborts once: after a cancellation the attempt’s end leaves its reason; ctx.stoppable hands that signal, which aborts after its function settled, where a released scope’s signal does not" | `turns.ts` "cancelled during a tool's own work: the work stopped, ends cancelled at once, the tool call's span ends as aborted"; `test/semantics.test.ts` "at a shutdown the stop signal aborts before the request’s signal, with the one error; afterwards rpc rejects with it, a send is dropped, a new scope is aborted, and the database is closed"; `test/semantics.test.ts` "the stop signal aborts with the CancelledError; the stop is stored, and a handler that then fails ends as cancelled" |  |  |
| S-16 |  | `concurrency.ts` "a cancellation reaches every pending operation"; `test/protocol.test.ts` "a suspended invocation wakes on its cancellation, and the next attempt knows it from the start"; `test/semantics.test.ts` "an invocation suspended by an attempt that knew of the cancellation stays suspended until a result its attempt waited for arrives; the call made after the cancellation is neither failed nor cancelled" | decided between the driver, the VM and Restate on the protocol's wire, which only the runtime speaks; the unit tests run attempts without shared-core's VM (`driver.test.ts` drives the driver on a VM of its own, for which waits a cancellation takes), so these are checked against the runtime image (`test/*.test.ts`). |  |
| S-17 |  | `test/options.test.ts` "with the object's explicitCancellation a call held through a cancellation answers the handler"; `test/semantics.test.ts` "with explicitCancellation the signal aborts and nothing else: the write and the call after it land, and the handler answers"; `test/semantics.test.ts` "with explicitCancellation a call in flight through the cancellation is not rejected or cancelled: it answers the handler" | decided between the driver, the VM and Restate on the protocol's wire, which only the runtime speaks; the unit tests run attempts without shared-core's VM (`driver.test.ts` drives the driver on a VM of its own, for which waits a cancellation takes), so these are checked against the runtime image (`test/*.test.ts`). |  |
| S-18 | `sessions/test/driver.test.ts` "a cancellation rejects a signal read that waits, and leaves an invocation-state read, a key listing and a signal send waiting"; `sessions/test/stop.test.ts` "a stoppable one takes the cancellation, and its signal aborts only while it is open"; `sessions/test/stop.test.ts` "a stoppable one a suspendable paused still takes the cancellation: delivered, not owed" | `concurrency.ts` "a cancellation reaches every pending operation"; `turns.ts` "cancelled during a tool's call: ends cancelled at once, the callee cancelled, no request answered after; the next message is one request"; `test/protocol.test.ts` "a cancellation cancels the call under way and fails its await"; `test/saga.test.ts` "b: cancelled while reserve is pending: reserve is cancelled, released, and the invocation ends cancelled"; `test/semantics.test.ts` "the stop signal aborts with the CancelledError; the stop is stored, and a handler that then fails ends as cancelled"; `test/semantics.test.ts` "a handler that answers once its stoppable work stopped answers: the cancellation was delivered"; `test/semantics.test.ts` "a call the handler does not await takes the cancellation, and is cancelled: the next database call is not failed" |  |  |
| S-19 | `sessions/test/cancellation.test.ts` "an owed one fails the next call of a database from database() before it asks the store anything; the call after works"; `sessions/test/cancellation.test.ts` "an owed one fails a schema ensure before it asks the store anything; the ensure after applies it"; `sessions/test/driver.test.ts` "an owed cancellation refuses a signal read before it is made, and not an invocation-state read or a signal send, which leave it owed"; `agents/test/langgraph.test.ts` "window 1c (%s, %s): after sessionContext, cancellation before ctx.rpc still makes the call (S-19) while ask ends cancelled"; `agents/test/langgraph.test.ts` "window 2 (%s): a tool catching CancelledError from ctx.rpc still issues a second ctx.rpc (S-19) while ask ends cancelled" | `concurrency.ts` "a cancellation fails one await, once; what committed is sent, and the handler compensates after it"; `turns.ts` "cancelled while it waits 8 s for a retry: Restate acts on the cancellation once the retry is due, and that attempt starts with it owed: its first database call ends it cancelled, the model never asked"; `test/saga.test.ts` "e: cancelled while working outside Restate: the next ctx.db call is refused, and it compensates from `started`"; `test/semantics.test.ts` "work in ctx.working runs to its end; the next database call fails with the CancelledError, the one after works, and the handler answers"; `test/semantics.test.ts` "a handler that fails after the cancellation reached it ends as cancelled, whatever it threw"; `test/semantics.test.ts` "an owed cancellation refuses the next ctx.rpc before it is made: no callee; the database calls after it work"; `test/transaction-cancel.test.ts` "3: a carried cancellation refuses the transaction before it begins; the next one commits"; `test/transaction-cancel.test.ts` "5b: a body that throws, with the signal carried into it: refused before it begins, and nothing else fails" |  |  |
| S-20 | `sessions/test/driver.test.ts` "a cancellation rejects a signal read that waits, and leaves an invocation-state read, a key listing and a signal send waiting"; `sessions/test/driver.test.ts` "an owed cancellation refuses a signal read before it is made, and not an invocation-state read or a signal send, which leave it owed" | `concurrency.ts` "a cancellation fails one await, once; what committed is sent, and the handler compensates after it"; `test/invocation.test.ts` "a cancellation of the sender neither refuses nor fails its send"; `test/semantics.test.ts` "a send and a cancel do not take an owed cancellation: the database call after them does"; `test/transaction-cancel.test.ts` "2: the body awaits a call when the signal comes: the call is cancelled, and the transaction rolls back"; `test/transaction-cancel.test.ts` "2b: the body catches the cancellation and goes on: the transaction commits, with its send" |  |  |
| S-21 |  | `turns.ts` "cancelled while suspended on a tool's call: ends cancelled; the callee runs on to its end (a known limit)"; `turns.ts` "cancelled while it waits 8 s for a retry: Restate acts on the cancellation once the retry is due, and that attempt starts with it owed: its first database call ends it cancelled, the model never asked"; `test/protocol.test.ts` "a suspended invocation wakes on its cancellation, and the next attempt knows it from the start"; `test/saga.test.ts` "f: suspended in the middle of compensating: the next attempt, cancelled from its start, finishes it with the same keys"; `test/transaction-cancel.test.ts` "3: a carried cancellation refuses the transaction before it begins; the next one commits" | decided between the driver, the VM and Restate on the protocol's wire, which only the runtime speaks; the unit tests run attempts without shared-core's VM (`driver.test.ts` drives the driver on a VM of its own, for which waits a cancellation takes), so these are checked against the runtime image (`test/*.test.ts`). |  |
| S-22 | `sessions/test/semantics.test.ts` "once a cancellation was delivered, a handler that fails ends with a CancelledError, whatever it threw; one that returns answers" | `concurrency.ts` "a cancellation fails one await, once; what committed is sent, and the handler compensates after it"; `turns.ts` "cancelled during a model request: ends cancelled at once, the request aborted, its span ends as aborted; the next message is one request holding both"; `turns.ts` "cancelled during a model request: ends cancelled at once, the request aborted, its span and its node's end as aborted; the next message is one request holding both"; `test/semantics.test.ts` "the stop signal aborts with the CancelledError; the stop is stored, and a handler that then fails ends as cancelled"; `test/semantics.test.ts` "a handler that answers once its stoppable work stopped answers: the cancellation was delivered"; `test/semantics.test.ts` "work in ctx.working runs to its end; the next database call fails with the CancelledError, the one after works, and the handler answers"; `test/semantics.test.ts` "a handler that fails after the cancellation reached it ends as cancelled, whatever it threw" |  |  |
| S-23 |  | `turns.ts` "cancelled during a tool's call: ends cancelled at once, the callee cancelled, no request answered after; the next message is one request"; `test/protocol.test.ts` "a cancellation cancels the call under way and fails its await"; `test/saga.test.ts` "b: cancelled while reserve is pending: reserve is cancelled, released, and the invocation ends cancelled"; `test/semantics.test.ts` "a call the handler does not await takes the cancellation, and is cancelled: the next database call is not failed"; `test/transaction-cancel.test.ts` "2: the body awaits a call when the signal comes: the call is cancelled, and the transaction rolls back" | decided between the driver, the VM and Restate on the protocol's wire, which only the runtime speaks; the unit tests run attempts without shared-core's VM (`driver.test.ts` drives the driver on a VM of its own, for which waits a cancellation takes), so these are checked against the runtime image (`test/*.test.ts`). |  |
| S-24 |  | `turns.ts` "cancelled while suspended on a tool's call: ends cancelled; the callee runs on to its end (a known limit)"; `test/protocol.test.ts` "a suspended invocation wakes on its cancellation, and the next attempt knows it from the start"; `test/saga.test.ts` "f: suspended in the middle of compensating: the next attempt, cancelled from its start, finishes it with the same keys"; `test/semantics.test.ts` "an invocation suspended by an attempt that knew of the cancellation stays suspended until a result its attempt waited for arrives; the call made after the cancellation is neither failed nor cancelled" | decided between the driver, the VM and Restate on the protocol's wire, which only the runtime speaks; the unit tests run attempts without shared-core's VM (`driver.test.ts` drives the driver on a VM of its own, for which waits a cancellation takes), so these are checked against the runtime image (`test/*.test.ts`). |  |
| S-25 | `sessions/test/stop.test.ts` "a pinned one counts on through a suspendable inside it, where a plain one stops counting"; `sessions/test/stop.test.ts` "a suspendable leaves the count above 0 while another scope works beside it, which does not enclose the call" | `concurrency.ts` "a suspension resumes on the first of two pending operations"; `explicit-recovery.ts` "a wait on a call outside working suspends, and the next attempt starts when the call answers"; `turns.ts` "a tool's call in ctx.suspendable: suspended meanwhile, woken by its result, one call, the model not asked again"; `turns.ts` "a tool's call in ctx.suspendable: suspended meanwhile, woken by its result, resumed with a restart notice and one callee invocation"; `test/semantics.test.ts` "ctx.suspendable pauses an openScope scope only when a locator finds it, and never a pinned one"; `test/semantics.test.ts` "ctx.suspendable beside a ctx.working leaves the attempt alive; outside any scope it just runs, and the silent attempt is restarted"; `test/semantics.test.ts` "the same call inside ctx.suspendable suspends; the answer starts the next attempt, which reaches it by its key"; `test/semantics.test.ts` "silent with a call it does not await still outstanding, the attempt is shut down and suspends; the result wakes the invocation" |  |  |
| S-26 | `sessions/test/stop.test.ts` "closed while a suspendable inside is pending, count neither twice down nor up again when it settles"; `sessions/test/stop.test.ts` "a pinned one counts on through a suspendable inside it, where a plain one stops counting"; `sessions/test/stop.test.ts` "a stoppable one a suspendable paused still takes the cancellation: delivered, not owed"; `sessions/test/stop.test.ts` "a suspendable leaves the count above 0 while another scope works beside it, which does not enclose the call"; `sessions/test/stop.test.ts` "outside any scope, a suspendable just runs its function, once, and pauses nothing: an open scope it is not inside counts on"; `sessions/test/stop.test.ts` "two at once in one scope: it counts again only once both have settled"; `sessions/test/stop.test.ts` "one opened by openScope is in no async context: without a locator, a suspendable pauses nothing" | `test/semantics.test.ts` "ctx.suspendable pauses an openScope scope only when a locator finds it, and never a pinned one"; `test/semantics.test.ts` "ctx.suspendable beside a ctx.working leaves the attempt alive; outside any scope it just runs, and the silent attempt is restarted"; `test/semantics.test.ts` "a scope opened inside ctx.suspendable keeps the attempt alive"; `test/semantics.test.ts` "the same call inside ctx.suspendable suspends; the answer starts the next attempt, which reaches it by its key" |  |  |
| S-27 |  | `explicit-recovery.ts` "a wait on a call outside working suspends, and the next attempt starts when the call answers"; `turns.ts` "a tool's call outlasting the inactivity timeout, not in ctx.suspendable: running meanwhile, one call, one attempt"; `test/protocol.test.ts` "a call that outlives its attempt is answered to the next one, by its idempotency key"; `test/semantics.test.ts` "a call awaited inside ctx.working is kept alive past the timeout, and answers to the same attempt"; `test/semantics.test.ts` "the same call inside ctx.suspendable suspends; the answer starts the next attempt, which reaches it by its key" | decided between the driver, the VM and Restate on the protocol's wire, which only the runtime speaks; the unit tests run attempts without shared-core's VM (`driver.test.ts` drives the driver on a VM of its own, for which waits a cancellation takes), so these are checked against the runtime image (`test/*.test.ts`). |  |
| S-28 |  | `concurrency.ts` "a suspension resumes on the first of two pending operations"; `crash.ts` "reserve invocations"; `explicit-recovery.ts` "a wait on a call outside working suspends, and the next attempt starts when the call answers"; `turns.ts` "a tool's call in ctx.suspendable: suspended meanwhile, woken by its result, one call, the model not asked again"; `turns.ts` "a tool's call in ctx.suspendable: suspended meanwhile, woken by its result, resumed with a restart notice and one callee invocation"; `test/approval.test.ts` "the same tool awaiting the workflow's run: the resumed turn's keyed call of run is refused, and the model gets the refusal as the tool's result"; `test/protocol.test.ts` "a call that outlives its attempt is answered to the next one, by its idempotency key"; `test/protocol.test.ts` "a signal read suspends the invocation, the signal wakes it, and a signal sent by another invocation does too"; `test/saga.test.ts` "h: shut down while reserve is outstanding: no compensation, and the next attempt resumes with the same key"; `test/semantics.test.ts` "the same call inside ctx.suspendable suspends; the answer starts the next attempt, which reaches it by its key" | decided between the driver, the VM and Restate on the protocol's wire, which only the runtime speaks; the unit tests run attempts without shared-core's VM (`driver.test.ts` drives the driver on a VM of its own, for which waits a cancellation takes), so these are checked against the runtime image (`test/*.test.ts`). |  |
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
| S-40 | `sessions/test/driver.test.ts` "counts when no scope is open, no database call waits, and no result is outstanding; a call already answered is not"; `sessions/test/driver.test.ts` "does not count with a call outstanding, awaited or not: Restate suspends the invocation on it"; `sessions/test/driver.test.ts` "does not count with a signal read outstanding"; `sessions/test/driver.test.ts` "does not count while a scope counts, or a database call waits (the keep-alive)"; `sessions/test/driver.test.ts` "does not count when the process ends the attempt (goAway), even with the body closed in the same turn"; `sessions/test/driver.test.ts` "does not count when the VM failed the attempt as the body closed"; `sessions/test/driver.test.ts` "does not count when the VM closed without Restate closing the body"; `sessions/test/driver.test.ts` "does not count after the attempt's end was written: a value, or a retryable failure"; `sessions/test/driver.test.ts` "does not count once the attempt knew of a cancellation"; `sessions/test/driver.test.ts` "counts when Restate closes the body with nothing outstanding"; `sessions/test/driver.test.ts` "does not count when the cancel signal was taken before the body closed"; `sessions/test/driver.test.ts` "does not count when the cancel signal arrived and the body closed before a tick took it" | `test/logging.test.ts` "an attempt that waits with nothing keeping it alive: Restate restarts it at its inactivity timeout, the next waits again, and each restarted attempt logs one warning"; `test/logging.test.ts` "the same wait in ctx.working: kept alive, it answers in one attempt, and no line is logged"; `test/logging.test.ts` "an attempt that suspends on a call awaited outside any scope: no line; the next attempt answers"; `test/logging.test.ts` "an attempt that suspends on a call whose callee sleeps durably, outside any scope and in ctx.suspendable: no line; the next attempt answers"; `test/logging.test.ts` "an attempt that suspends on a signal read outside any scope: no line; the signal starts the next attempt, which answers"; `test/logging.test.ts` "an attempt the process ends (a SIGTERM) while it waits with nothing keeping it alive: no line; the next attempt answers"; `test/logging.test.ts` "an attempt that learned of a cancellation, then waits with nothing keeping it alive past the inactivity timeout: no line; the next attempt ends cancelled"; `test/logging.test.ts` "an attempt killed, or paused, while it waits with nothing keeping it alive: no line (Restate breaks the request off)" |  |  |
| S-41 | `sessions/test/driver.test.ts` "a handler's ctx.invocation over the driver: storage and signals in JSON whatever the handler's serde, a key never set read as null, a signal read anew at every call, one with nothing as undefined, a failure as its TerminalError; a send resolves once applied, a string rejection a TerminalError of code 500"; `sessions/test/session-object.test.ts` "on an attempt not served by Restate, ctx.invocation's storage, signals and sends throw a TerminalError" | `test/invocation.test.ts` "storage survives a retry and a suspension, and another invocation of the key does not see it"; `test/invocation.test.ts` "a cleared key reads null and is gone from keys(), which lists what was set, in the attempt and the next"; `test/invocation.test.ts` "a loop that keeps its position in storage acts again only on the signal whose position its ended attempt had not stored"; `test/invocation.test.ts` "the docs' poll counts one vote per voter, sent by the voters, across a suspension" |  |  |
| S-42 | `sessions/test/driver.test.ts` "a handler's ctx.invocation over the driver: storage and signals in JSON whatever the handler's serde, a key never set read as null, a signal read anew at every call, one with nothing as undefined, a failure as its TerminalError; a send resolves once applied, a string rejection a TerminalError of code 500"; `sessions/test/session-object.test.ts` "on an attempt not served by Restate, ctx.invocation's storage, signals and sends throw a TerminalError" | `test/invocation.test.ts` "a signal sent before the handler reads it and one sent while it waits are read at their indexes"; `test/invocation.test.ts` "a retried attempt reads the same signals at the same indexes"; `test/invocation.test.ts` "a loop that keeps its position in storage acts again only on the signal whose position its ended attempt had not stored"; `test/invocation.test.ts` "the docs' poll counts one vote per voter, sent by the voters, across a suspension"; `test/protocol.test.ts` "a signal read suspends the invocation, the signal wakes it, and a signal sent by another invocation does too"; `test/protocol.test.ts` "a signal that carries a failure fails the read, and the invocation with it"; `test/protocol.test.ts` "a suspended invocation wakes on its cancellation, and the next attempt knows it from the start" |  |  |
| S-43 | `sessions/test/driver.test.ts` "a handler's ctx.invocation over the driver: storage and signals in JSON whatever the handler's serde, a key never set read as null, a signal read anew at every call, one with nothing as undefined, a failure as its TerminalError; a send resolves once applied, a string rejection a TerminalError of code 500"; `sessions/test/session-object.test.ts` "on an attempt not served by Restate, ctx.invocation's storage, signals and sends throw a TerminalError" | `test/invocation.test.ts` "the docs' poll counts one vote per voter, sent by the voters, across a suspension"; `test/invocation.test.ts` "a send resolves once Restate applied it: on record before the sender goes on, and read by its target"; `test/invocation.test.ts` "a send to an invocation that already ended resolves, and changes nothing there"; `test/invocation.test.ts` "a send from a transaction is not part of its commit: the transaction rolls back, and the signal arrives"; `test/invocation.test.ts` "each attempt that sends adds a signal: a retried sender sends twice"; `test/invocation.test.ts` "a cancellation of the sender neither refuses nor fails its send" |  |  |
| T-2 | `agents/test/langgraph.test.ts` "answers a new message, stores the thread, and counts the teller turn commits"; `agents/test/langgraph.test.ts` "retries after a kill in the model request and answers once"; `agents/test/langgraph.test.ts` "retries after the run ended: returns the stored answer without a model request"; `agents/test/langgraph.test.ts` "two different request ids in one invocation both run and survive a crash in the second"; `agents/test/opencode.test.ts` "runs a teller turn, stores history in the opencode database, and reads [] on a fresh key"; `agents/test/pi.test.ts` "answers a new message, stores the conversation, and reads it with messages()"; `agents/test/pi.test.ts` "retries after a kill in the model request and answers once"; `agents/test/pi.test.ts` "retries after the run ended: returns the stored answer without a model request"; `agents/test/pi.test.ts` "two different request ids in one invocation both run and survive a crash in the second" | `real-model.ts` "a turn that uses the tool is answered; the callee ran once"; `turns.ts` "Restate killed during a model request and started again: the retry asks once more, and answers; its message stored once"; `turns.ts` "the service killed during a model request and started again: the request is made again once, the turn answered, its message stored once"; `turns.ts` "two asks under different request ids in one invocation: both answered, one model request each, the history in order" |  |  |
| T-3 | `agents/test/langgraph.test.ts` "asking the same request id twice in one attempt or across invocations returns the first answer without a second turn"; `agents/test/langgraph.test.ts` "two different request ids in one invocation both run and survive a crash in the second"; `agents/test/opencode.test.ts` "re-asking under the same requestId returns the stored answer with no model request or second tool call"; `agents/test/opencode.test.ts` "supports two asks in one handler with different requestIds (including reverse-sorting ids) and survives a crash in the second"; `agents/test/pi.test.ts` "asking the same request id twice in one attempt or across invocations returns the first answer"; `agents/test/pi.test.ts` "two different request ids in one invocation both run and survive a crash in the second" | `turns.ts` "a second ask under the invocation id in the same invocation: the first's answer, the model asked once, the second message not stored"; `turns.ts` "two asks under different request ids in one invocation: both answered, one model request each, the history in order" |  |  |
| T-6 | `agents/test/langgraph.test.ts` "messages() in a handler on a thread never written creates nothing and returns []"; `agents/test/opencode.test.ts` "runs a teller turn, stores history in the opencode database, and reads [] on a fresh key"; `agents/test/pi.test.ts` "answers a new message, stores the conversation, and reads it with messages()"; `agents/test/storage/langgraph.test.ts` "creates nothing and reads as empty on a thread never written" | `real-model.ts` "a follow-up is answered and refers to the first; the history reads both"; `turns.ts` "a history read while a turn runs answers after the turn (a handler), with its answer" |  |  |
| T-7 | `agents/test/pi.test.ts` "answers a new message, stores the conversation, and reads it with messages()" | `turns.ts` "a history read while a turn runs answers after the turn (a handler), with its answer"; `turns.ts` "a history read while a turn runs answers at once (a view), without the running turn's answer" |  |  |
| T-8 | `agents/test/pi.test.ts` "answers a new message, stores the conversation, and reads it with messages()" | `real-model.ts` "a follow-up is answered and refers to the first; the history reads both"; `turns.ts` "a second message sent while a turn runs is answered after it; the history holds both turns in order" |  |  |
| T-9 | `agents/test/langgraph.test.ts` "keeps threads apart when `thread` is given"; `agents/test/opencode.test.ts` "runs a teller turn, stores history in the opencode database, and reads [] on a fresh key"; `agents/test/pi.test.ts` "answers a new message, stores the conversation, and reads it with messages()" |  |  | decided in the process by the integration over its framework, with no message to or from Restate of its own; the unit tests run the same code and the framework itself. |
| T-11 | `agents/test/pi.test.ts` "answers a new message, stores the conversation, and reads it with messages()"; `agents/test/pi.test.ts` "an unanswered turn rejects with a TerminalError naming pi reason only, not provider detail"; `agents/test/pi.test.ts` "sets restartLimit to Infinity by default, and honours a caller restartLimit"; `agents/test/pi.test.ts` "keeps the agent a conversation was created with until Harness.root().configure changes it"; `agents/test/pi.test.ts` "a run left by a killed invocation that fails on resume still answers the next message"; `agents/test/pi.test.ts` "a run left by a killed invocation that fails on resume, followed by a failing next message, rejects with model_error"; `agents/test/pi.test.ts` "honours a caller afterFailedRun" | `real-model.ts` "a turn that uses the tool is answered; the callee ran once"; `turns.ts` "a model request that fails: the turn ends with a terminal error that names pi's reason only, not retried; the provider's message is on the model request's span"; `turns.ts` "a turn whose options name another model, on a key that chatted: answered by the conversation's model; after pi's configure on the root, by the new one" |  |  |
| T-12 | `agents/test/pi.test.ts` "retries after a kill in the model request and answers once"; `agents/test/pi.test.ts` "retries after a kill in a replay-safe tool call under the same call id without re-asking the model"; `agents/test/pi.test.ts` "retries after the run ended: returns the stored answer without a model request"; `agents/test/pi.test.ts` "two different request ids in one invocation both run and survive a crash in the second"; `agents/test/pi.test.ts` "a run left by a killed invocation finishes when the next message arrives, reusing …:…"; `agents/test/pi.test.ts` "a run left by a killed invocation that fails on resume still answers the next message"; `agents/test/pi.test.ts` "a run left by a killed invocation that fails on resume, followed by a failing next message, rejects with model_error"; `agents/test/pi.test.ts` "honours a caller afterFailedRun"; `agents/test/pi.test.ts` "an owed cancellation taken by a ctx.db call before ask leaves pi un-aborted, so the next message finishes the run first"; `agents/test/stop.test.ts` "finishes the left run before answering the next message" | `real-model.ts` "the service killed while the tool's call is in flight, started again: the turn is answered"; `turns.ts` "Restate killed during a model request and started again: the retry asks once more, and answers; its message stored once"; `turns.ts` "the service killed during a model request and started again: the request is made again once, the turn answered, its message stored once"; `turns.ts` "a turn left by an invocation killed mid-call, then a new message: pi finishes the left run under the same idempotency key (one callee invocation), then answers the new message"; `turns.ts` "the service killed during the second of two asks (explicit ids), in its tool's call: the retry gets the first's stored answer without a model request, the second completes once"; `turns.ts` "a turn left by an invocation killed mid-call, then a new turn whose service is killed in its own tool's call: the left run finishes under the same key, the retry keeps the new turn's run, the turn answered, the callee invoked once per turn" |  |  |
| T-13 | `agents/test/pi.test.ts` "retries after a kill in the model request and answers once" | `turns.ts` "without the keep-alive (NO_KEEPALIVE), the same request is cut off and made again"; `turns.ts` "Restate killed during a model request and started again: the retry asks once more, and answers; its message stored once"; `turns.ts` "the service killed during a model request and started again: the request is made again once, the turn answered, its message stored once" |  |  |
| T-14 | `agents/test/pi.test.ts` "retries after a kill in a replay-safe tool call under the same call id without re-asking the model"; `agents/test/pi.test.ts` "answers an unsafe tool call cut off by a kill as interrupted without running it again"; `agents/test/pi.test.ts` "a run left by a killed invocation finishes when the next message arrives, reusing …:…" | `real-model.ts` "the service killed while the tool's call is in flight, started again: the turn is answered"; `turns.ts` "the service killed during a tool's call and started again: the turn answered; the callee invoked once (the same idempotency key)"; `turns.ts` "the service killed during a tool's own work and started again: the work runs again, the turn answered"; `turns.ts` "a turn left by an invocation killed mid-call, then a new message: pi finishes the left run under the same idempotency key (one callee invocation), then answers the new message"; `turns.ts` "the service killed during the second of two asks (explicit ids), in its tool's call: the retry gets the first's stored answer without a model request, the second completes once"; `turns.ts` "a turn left by an invocation killed mid-call, then a new turn whose service is killed in its own tool's call: the left run finishes under the same key, the retry keeps the new turn's run, the turn answered, the callee invoked once per turn" |  |  |
| T-15 | `agents/test/pi.test.ts` "an unanswered turn rejects with a TerminalError naming pi reason only, not provider detail"; `agents/test/pi.test.ts` "a run left by a killed invocation that fails on resume, followed by a failing next message, rejects with model_error" | `turns.ts` "a model request that fails: the turn ends with a terminal error that names pi's reason only, not retried; the provider's message is on the model request's span" |  |  |
| T-21 | `agents/test/langgraph.test.ts` "answers a new message, stores the thread, and counts the teller turn commits"; `agents/test/langgraph.test.ts` "retries after a kill in the model request and answers once"; `agents/test/langgraph.test.ts` "retries after a kill in a tool call: reruns under the same call id without re-asking the model"; `agents/test/langgraph.test.ts` "retries after the run ended: returns the stored answer without a model request"; `agents/test/langgraph.test.ts` "asking the same request id twice in one attempt or across invocations returns the first answer without a second turn"; `agents/test/langgraph.test.ts` "two different request ids in one invocation both run and survive a crash in the second" | `real-model.ts` "a turn that uses the tool is answered; the callee ran once"; `turns.ts` "Restate killed during a model request and started again: the retry asks once more, and answers; its message stored once"; `turns.ts` "the service killed during a model request and started again: the request is made again once, the turn answered, its message stored once"; `turns.ts` "a second ask under the invocation id in the same invocation: the first's answer, the model asked once, the second message not stored"; `turns.ts` "two asks under different request ids in one invocation: both answered, one model request each, the history in order"; `turns.ts` "the service killed during the second of two asks (explicit ids), in its tool's call: the retry gets the first's stored answer without a model request, the second completes once"; `turns.ts` "a turn left by an invocation killed mid-call, then a new turn whose service is killed in its own tool's call: the left call answered as cut off, the retry resumes the new turn's run, the turn answered, the callee invoked once for it" |  |  |
| T-22 | `agents/test/langgraph.test.ts` "retries after a kill in the model request and answers once"; `agents/test/langgraph.test.ts` "retries after a kill in a tool call: reruns under the same call id without re-asking the model" | `turns.ts` "Restate killed during a model request and started again: the retry asks once more, and answers; its message stored once"; `turns.ts` "the service killed during a model request and started again: the request is made again once, the turn answered, its message stored once" |  |  |
| T-23 | `agents/test/langgraph.test.ts` "retries after a kill in a tool call: reruns under the same call id without re-asking the model"; `agents/test/suspendable.test.ts` "cut off mid-call and retried: the tool runs again with the same call id, reaches the same invocation, and answers" | `real-model.ts` "the service killed while the tool's call is in flight, started again: the turn is answered"; `turns.ts` "the service killed during a tool's call and started again: the turn answered; the callee invoked once (the same idempotency key)"; `turns.ts` "the service killed during a tool's own work and started again: the work runs again, the turn answered"; `turns.ts` "the service killed during the second of two asks (explicit ids), in its tool's call: the retry gets the first's stored answer without a model request, the second completes once"; `turns.ts` "a turn left by an invocation killed mid-call, then a new turn whose service is killed in its own tool's call: the left call answered as cut off, the retry resumes the new turn's run, the turn answered, the callee invoked once for it" |  |  |
| T-24 | `agents/test/langgraph.test.ts` "turns GraphRecursionError, InvalidUpdateError, EmptyInputError, and ContextOverflowError into TerminalError"; `agents/test/langgraph.test.ts` "turns non-retryable 4xx (%s) into a TerminalError with the status and no provider text"; `agents/test/langgraph.test.ts` "leaves %s retryable (not a TerminalError)"; `agents/test/langgraph.test.ts` "passes an existing TerminalError through unchanged"; `agents/test/langgraph.test.ts` "leaves a tool error carrying 404 retryable and reruns the tool on retry"; `agents/test/langgraph.test.ts` "leaves a node error carrying 401 retryable and reruns the node on retry" | `turns.ts` "a model request that fails: the invocation is retried by Restate (then cancelled, to end clean); the model request's span ends with the provider's message"; `turns.ts` "a model request the provider refuses (a 400): the turn ends with a TerminalError that says so and gives the status, nothing of the provider's message, which is where the node's and the model request's spans end; after one attempt and one request; the next message is one request holding both" |  |  |
| T-25 | `agents/test/langgraph.test.ts` "answers a new message, stores the thread, and counts the teller turn commits"; `agents/test/langgraph.test.ts` "messages() in a handler on a thread never written creates nothing and returns []"; `agents/test/storage/langgraph.test.ts` "creates nothing and reads as empty on a thread never written" | `turns.ts` "a history read while a turn runs answers at once (a view), without the running turn's answer" |  |  |
| T-26 | `agents/test/langgraph.test.ts` "a second message after a turn cut off in a tool call answers the open call first so the provider request is valid" | `real-model.ts` "cancelled while the tool's call is in flight: ends cancelled, the callee cancelled; a follow-up is answered"; `turns.ts` "the history holds the cancelled message with no answer, then the next turn's"; `turns.ts` "a turn left by an invocation killed mid-call, then a new message: the open tool call answered ahead of it, the new message answered in one request"; `turns.ts` "a turn left by an invocation killed mid-call, then a new turn whose service is killed in its own tool's call: the left call answered as cut off, the retry resumes the new turn's run, the turn answered, the callee invoked once for it"; `turns.ts` "a run left by an invocation cancelled while suspended on a tool's call, then a new message, both under explicit request ids: the left run is not resumed, the new message answered in one request" |  |  |
| T-39 | `agents/test/pi.test.ts` "records model and tool spans in order, records errors and aborted, and produces the same turn with and without spans" | `turns.ts` "cancelled during a model request: ends cancelled at once, the request aborted, its span ends as aborted; the next message is one request holding both"; `turns.ts` "cancelled during a tool's own work: the work stopped, ends cancelled at once, the tool call's span ends as aborted"; `turns.ts` "a model request that fails: the turn ends with a terminal error that names pi's reason only, not retried; the provider's message is on the model request's span"; `test/pi-spans.test.ts` "a turn of two tool rounds: a span per model request and per tool call, in order, side by side; tool actions and pi commits under no span"; `test/pi-spans.test.ts` "two tool calls of one reply: a span each, side by side, the model request before and after"; `test/pi-spans.test.ts` "a tool that throws: its span ends failed; a model request that fails: its span ends with the provider's error"; `test/pi-spans.test.ts` "a turn that suspends in a tool: the tool span is left open, with no end in the record; the next attempt opens it again, then the model request" |  |  |
| T-40 | `agents/test/langgraph.test.ts` "cancellation during a model request ends cancelled and ends open spans as aborted"; `agents/test/langgraph.test.ts` "cancellation during a tool call ends cancelled and ends the tool and node spans as aborted"; `agents/test/langgraph.test.ts` "cancellation during a tool own work ends cancelled and ends the tool and node spans as aborted"; `agents/test/langgraph.test.ts` "records node, model and tool spans in order, nested under an outer span"; `agents/test/langgraph.test.ts` "ends a failed step span with the error message bounded to 1000 characters"; `agents/test/langgraph.test.ts` "runs the same turn with and without spans: same requests, calls, scopes, commits, and answer" | `turns.ts` "cancelled during a model request: ends cancelled at once, the request aborted, its span and its node's end as aborted; the next message is one request holding both"; `turns.ts` "cancelled during a tool's own work: the work stopped, ends cancelled at once, the tool call's span and its node's end as aborted"; `turns.ts` "a model request that fails: the invocation is retried by Restate (then cancelled, to end clean); the model request's span ends with the provider's message"; `turns.ts` "a model request the provider refuses (a 400): the turn ends with a TerminalError that says so and gives the status, nothing of the provider's message, which is where the node's and the model request's spans end; after one attempt and one request; the next message is one request holding both"; `test/langgraph-spans.test.ts` "a turn of two tool rounds: a span per node's run, model request and tool call, in order, side by side; the tool's call to another object and its statement's commit under no span"; `test/langgraph-spans.test.ts` "two tool calls of one reply: a span each, inside the node `tools`, the model request before and after"; `test/langgraph-spans.test.ts` "a tool that throws: its span ends with the tool's error; a model request that fails: its span and its node's end with the error, and Restate retries the attempt"; `test/langgraph-spans.test.ts` "a turn that suspends in a tool: its spans are left open, with no end in the record; the next attempt opens them again, then the model request" |  |  |
| T-41 | `agents/test/opencode.test.ts` "runs a teller turn, stores history in the opencode database, and reads [] on a fresh key"; `agents/test/opencode.test.ts` "re-asking under the same requestId returns the stored answer with no model request or second tool call"; `agents/test/opencode.test.ts` "supports two asks in one handler with different requestIds (including reverse-sorting ids) and survives a crash in the second"; `agents/test/opencode.test.ts` "crash during tool call: OpenCode resumes with synthetic notice, model gets a new call id, and explicit key deduplicates"; `agents/test/opencode.test.ts` "resumes past OpenCode default 10-attempt limit (no resume limit of our own)" | `turns.ts` "Restate killed during a model request and started again: the retry asks once more, and answers; its message stored once"; `turns.ts` "the service killed during a model request and started again: the request is made again once, the turn answered, its message stored once"; `turns.ts` "the service killed during a tool's call and started again: the turn answered; the callee invoked once (the same idempotency key)"; `turns.ts` "the service killed during a tool's own work and started again: the work runs again, the turn answered"; `turns.ts` "a second ask under the invocation id in the same invocation: the first's answer, the model asked once, the second message not stored"; `turns.ts` "two asks under different request ids in one invocation: both answered, one model request each, the history in order"; `turns.ts` "the service killed during the second of two asks (explicit ids), in its tool's call: the retry gets the first's stored answer without a model request, the second resumes and completes once" |  |  |
| T-42 | `agents/test/opencode.test.ts` "supports two asks in one handler with different requestIds (including reverse-sorting ids) and survives a crash in the second"; `agents/test/opencode.test.ts` "two prompts queued in one execution return each prompt its own answer, even if the second fails"; `agents/test/opencode.test.ts` "a turn left claimed by inv1 is resumed by inv2; each requestId reads its own answer"; `agents/test/opencode.test.ts` "a failed prompt followed by a succeeded prompt keeps each outcome distinct" | `turns.ts` "a turn left by an invocation killed mid-call, then a new message: the left turn is resumed at boot and the new message answered after it"; `turns.ts` "a model request that fails (400): the turn ends with a TerminalError naming OpenCode's outcome only, not retried; the provider's message is on the model request's span"; `turns.ts` "the service killed during the second of two asks (explicit ids), in its tool's call: the retry gets the first's stored answer without a model request, the second resumes and completes once"; `test/opencode-spans.test.ts` "a failing tool ends its span with the error; a 400 model error ends its span and fails terminally" |  |  |
| T-43 | `agents/test/opencode.test.ts` "preserves deterministic database TerminalError and refuses nested transactions" |  |  | decided in the process by OpenCode's SQLite adapter, teardown wrapper, and discovery-off layers with planted host files; Restate takes no part, and the unit tests run OpenCode itself. |
| T-44 | `agents/test/opencode.test.ts` "runs a teller turn, stores history in the opencode database, and reads [] on a fresh key"; `agents/test/opencode.test.ts` "messages() does not resume a turn left claimed by a killed attempt" | `turns.ts` "a history read while a turn runs answers after the turn (a handler), with its answer" |  |  |
| T-45 | `agents/test/opencode.test.ts` "preserves deterministic database TerminalError and refuses nested transactions"; `agents/test/opencode.test.ts` "refuses an opencode database that holds unrelated tables without hanging"; `agents/test/opencode.test.ts` "closes host and aborts non-streaming fetch when attempt ends, leaving no unhandled rejection" |  |  | decided in the process by OpenCode's SQLite adapter, teardown wrapper, and discovery-off layers with planted host files; Restate takes no part, and the unit tests run OpenCode itself. |
| T-46 | `agents/test/opencode-machine.test.ts` "carries no planted config, instruction, skill, env var, environment block, or auth.json into model requests or credentials" |  |  | decided in the process by OpenCode's SQLite adapter, teardown wrapper, and discovery-off layers with planted host files; Restate takes no part, and the unit tests run OpenCode itself. |
| T-47 | `agents/test/opencode-spans.test.ts` "records model and tool spans under the enclosing span; what a tool opens is beside its span"; `agents/test/opencode-spans.test.ts` "observes only: a turn with SpanTracker makes the same requests, tool calls, messages, and commits as one without it"; `agents/test/opencode-spans.test.ts` "ends a retried model request span with its bounded error and opens a new span for the retry"; `agents/test/opencode-spans.test.ts` "cancellation during a %s model request ends its span as aborted"; `agents/test/opencode-spans.test.ts` "cancellation during a tool that heeds signal ends tool and step spans as aborted"; `agents/test/opencode-spans.test.ts` "attempt end during a model request leaves the open span with no end in the record"; `agents/test/opencode-spans.test.ts` "closes an untied request span when step.failed or retry.scheduled arrives before step.started"; `agents/test/opencode-spans.test.ts` "keeps step.failed when a stream emits tool.called and step.streamed before failing"; `agents/test/opencode-spans.test.ts` "disposes earlier hooks and never subscribes to events if a hook registration throws in setup" | `turns.ts` "cancelled during a model request: ends cancelled at once, the request aborted, its span ends as aborted; the next message is one request holding both"; `turns.ts` "cancelled during a tool's own work: the work stopped, ends cancelled at once, the step and tool spans end as aborted"; `turns.ts` "a model request that fails (400): the turn ends with a TerminalError naming OpenCode's outcome only, not retried; the provider's message is on the model request's span"; `test/opencode-spans.test.ts` "a turn of two tool rounds records model and tool spans side by side with no nested actions or late spans"; `test/opencode-spans.test.ts` "a failing tool ends its span with the error; a 400 model error ends its span and fails terminally"; `test/opencode-spans.test.ts` "a tool awaiting ctx.suspendable lets Restate suspend the turn; attempt 1 leaves spans open and attempt 2 resumes with a restart notice" |  |  |
| T-48 | `agents/test/opencode.test.ts` "a turn left claimed by inv1 is resumed by inv2; each requestId reads its own answer"; `agents/test/opencode.test.ts` "a turn left by an invocation killed and never retried is resumed by the next invocation under its new call id and invocation id" | `turns.ts` "a turn left by an invocation killed mid-call, then a new message: the left turn is resumed at boot and the new message answered after it"; `turns.ts` "a turn left by an invocation killed mid-call, then a new turn whose service is killed during the resumed call: the retry deduplicates the resumed call and invokes the new turn's call distinctly" |  |  |
| C-1 | `agents/test/pi.test.ts` "a rejection from pi abort during cancellation still closes the Harness and ends with CancelledError"; `agents/test/pi.test.ts` "%s during %s leaves no unhandled rejection and no pi timer running"; `agents/test/stop.test.ts` "holds the cancelled message with no reply, read through messages()" | `real-model.ts` "cancelled while the model writes a long answer: ends cancelled; a follow-up is answered"; `turns.ts` "the history holds the cancelled message with no answer, then the next turn's"; `turns.ts` "cancelled during a model request: ends cancelled at once, the request aborted, its span ends as aborted; the next message is one request holding both" |  |  |
| C-2 | `agents/test/langgraph.test.ts` "cancellation during a model request ends cancelled and ends open spans as aborted" | `real-model.ts` "cancelled while the model writes a long answer: ends cancelled; a follow-up is answered"; `turns.ts` "the history holds the cancelled message with no answer, then the next turn's"; `turns.ts` "cancelled during a model request: ends cancelled at once, the request aborted, its span and its node's end as aborted; the next message is one request holding both" |  |  |
| C-4 | `agents/test/pi.test.ts` "%s during %s leaves no unhandled rejection and no pi timer running"; `agents/test/tools.test.ts` "pi: the tool runs to its end, and the turn then ends with the CancelledError" | `turns.ts` "cancelled during a tool's own work: the work stopped, ends cancelled at once, the tool call's span ends as aborted" |  |  |
| C-5 | `agents/test/langgraph.test.ts` "cancellation during a tool own work ends cancelled and ends the tool and node spans as aborted"; `agents/test/langgraph.test.ts` "window 1c (%s, %s): after sessionContext, cancellation before ctx.rpc still makes the call (S-19) while ask ends cancelled"; `agents/test/langgraph.test.ts` "window 2 (%s): a tool catching CancelledError from ctx.rpc still issues a second ctx.rpc (S-19) while ask ends cancelled"; `agents/test/tools.test.ts` "LangGraph: the run ends with the CancelledError at once, and the tool’s function runs on to its end" | `turns.ts` "cancelled during a tool's own work: the work stopped, ends cancelled at once, the tool call's span and its node's end as aborted" |  |  |
| C-6 | `agents/test/langgraph.test.ts` "cancellation during a tool call ends cancelled and ends the tool and node spans as aborted"; `agents/test/langgraph.test.ts` "window 1a (%s): cancellation during the model checkpoint commit never starts the tool or calls ctx.rpc"; `agents/test/langgraph.test.ts` "window 1b (%s): cancellation during handleChainStart before the node body never issues ctx.rpc"; `agents/test/langgraph.test.ts` "window 1c (%s, before sessionContext): cancellation before sessionContext throws CancelledError without calling ctx.rpc"; `agents/test/langgraph.test.ts` "window 2 (%s, %s, parallel=%s): cancellation during ctx.rpc never asks the model again or stores a tool result"; `agents/test/opencode.test.ts` "window 2: cancel while tool awaits its call with Session.interrupt delayed: ends cancelled without asking model again"; `agents/test/pi.test.ts` "cancellation delivered while pi commits tool intent does not run the tool or issue its ctx.rpc"; `agents/test/pi.test.ts` "cancellation during a tool ctx.rpc, in a tool that %s: pi does not answer it to the model" | `real-model.ts` "cancelled while the tool's call is in flight: ends cancelled, the callee cancelled; a follow-up is answered"; `turns.ts` "cancelled during a tool's call: ends cancelled at once, the callee cancelled, no request answered after; the next message is one request" |  |  |
| C-7 | `agents/test/opencode.test.ts` "an attempt that starts cancelled ends the claimed turn as interrupted without a model request so the next message does not resume it"; `agents/test/pi.test.ts` "cancellation owed when ask starts stores pi abort so the next message does not resume the run"; `agents/test/pi.test.ts` "an owed cancellation taken by a ctx.db call before ask leaves pi un-aborted, so the next message finishes the run first" | `turns.ts` "cancelled while suspended on a tool's call: ends cancelled; the callee runs on to its end (a known limit)"; `turns.ts` "a run left by an invocation cancelled while suspended on a tool's call, then a new message, both under explicit request ids: the left run is not resumed, the new message answered in one request" |  |  |
| C-8 | `agents/test/pi.test.ts` "cancellation owed when ask starts stores pi abort so the next message does not resume the run"; `agents/test/pi.test.ts` "an owed cancellation taken by a ctx.db call before ask leaves pi un-aborted, so the next message finishes the run first" | `turns.ts` "cancelled while it waits 8 s for a retry: Restate acts on the cancellation once the retry is due, and that attempt starts with it owed: its first database call ends it cancelled, the model never asked" |  |  |
| C-9 | `agents/test/pi.test.ts` "cancellation after ask returned is owed to the handler next ctx.db call" | `turns.ts` "cancelled once ask returned, no scope open: the cancellation is owed, the closure's next ctx.db call takes it, and the closure returns: the invocation answers" |  |  |
| C-10 | `agents/test/langgraph.test.ts` "a second message after a turn cut off in a tool call answers the open call first so the provider request is valid"; `agents/test/pi.test.ts` "cancellation owed when ask starts stores pi abort so the next message does not resume the run" | `real-model.ts` "cancelled while the model writes a long answer: ends cancelled; a follow-up is answered"; `real-model.ts` "cancelled while the tool's call is in flight: ends cancelled, the callee cancelled; a follow-up is answered"; `turns.ts` "the history holds the cancelled message with no answer, then the next turn's"; `turns.ts` "cancelled during a model request: ends cancelled at once, the request aborted, its span ends as aborted; the next message is one request holding both"; `turns.ts` "cancelled during a model request: ends cancelled at once, the request aborted, its span and its node's end as aborted; the next message is one request holding both"; `turns.ts` "a run left by an invocation cancelled while suspended on a tool's call, then a new message, both under explicit request ids: the left run is not resumed, the new message answered in one request" |  |  |
| C-12 | `agents/test/opencode-spans.test.ts` "cancellation during a %s model request ends its span as aborted"; `agents/test/opencode-spans.test.ts` "cancellation during a tool that heeds signal ends tool and step spans as aborted"; `agents/test/opencode.test.ts` "an already-owed cancellation ends ask with CancelledError without asking the model"; `agents/test/opencode.test.ts` "an attempt that starts cancelled ends the claimed turn as interrupted without a model request so the next message does not resume it"; `agents/test/opencode.test.ts` "cancelling during a streaming reply stores text only after OpenCode flushes its delta batch"; `agents/test/opencode.test.ts` "window 1: cancel after execute.before, before tool.execute issues its call: ends promptly cancelled without calling callee or asking model again"; `agents/test/opencode.test.ts` "window 2: cancel while tool awaits its call with Session.interrupt delayed: ends cancelled without asking model again" | `turns.ts` "the history holds the cancelled message with no answer, then the next turn's"; `turns.ts` "cancelled during a model request: ends cancelled at once, the request aborted, its span ends as aborted; the next message is one request holding both" |  |  |
| C-13 | `agents/test/opencode-spans.test.ts` "cancellation during a tool that heeds signal ends tool and step spans as aborted"; `agents/test/opencode.test.ts` "window 1: cancel after execute.before, before tool.execute issues its call: ends promptly cancelled without calling callee or asking model again"; `agents/test/tools.test.ts` "OpenCode (never reads signal): the turn ends with CancelledError at once, and the tool runs on"; `agents/test/tools.test.ts` "OpenCode (reads signal, ignores it): OpenCode waits for the tool to finish within its grace window, then ends cancelled" | `turns.ts` "cancelled during a tool's own work: the work stopped, ends cancelled at once, the step and tool spans end as aborted" |  |  |
| C-14 | `agents/test/opencode.test.ts` "cancelling during a streaming reply stores text only after OpenCode flushes its delta batch" |  |  | observing OpenCode's ~100 ms streamed delta batch flush requires subscribing to OpenCode's in-process `session.text.delta` event before cancelling; the unit test runs OpenCode itself against a scripted streaming server. |
| U-1 | `agents/test/pi.test.ts` "ctx.suspendable pauses the turn scope (flaky model retry = %s)"; `agents/test/pi.test.ts` "a concurrent tool is not kept alive while a sibling waits in ctx.suspendable, unless it wraps its work in ctx.working"; `agents/test/suspendable.test.ts` "keeps nothing alive while the call is pending, and answers with the call’s result: the model is asked twice" | `turns.ts` "a tool's call in ctx.suspendable: suspended meanwhile, woken by its result, one call, the model not asked again" |  |  |
| U-2 | `agents/test/langgraph.test.ts` "pauses the run scope during ctx.suspendable in ask, wrapped invoke, and wrapped stream"; `agents/test/pi.test.ts` "ctx.suspendable pauses the turn scope (flaky model retry = %s)"; `agents/test/suspendable.test.ts` "keeps nothing alive while the call is pending, and answers with the call’s result: the model is asked twice"; `agents/test/suspendable.test.ts` "keeps its own work alive before the call and after it"; `agents/test/suspendable.test.ts` "cut off mid-call and retried: the tool runs again with the same call id, reaches the same invocation, and answers" | `turns.ts` "a tool's call in ctx.suspendable: suspended meanwhile, woken by its result, one call, the model not asked again" |  |  |
| U-3 | `agents/test/pi.test.ts` "retries after a kill in a replay-safe tool call under the same call id without re-asking the model"; `agents/test/suspendable.test.ts` "cut off mid-call and retried: the tool runs again with the same call id, reaches the same invocation, and answers" | `turns.ts` "a tool's call in ctx.suspendable: suspended meanwhile, woken by its result, one call, the model not asked again"; `turns.ts` "the service killed during a tool's call and started again: the turn answered; the callee invoked once (the same idempotency key)"; `test/approval.test.ts` "the example's tool awaits the workflow's shared handler: the turn suspends, a person decides, and the resumed turn gets the decision"; `test/approval.test.ts` "the same tool awaiting the workflow's run: the resumed turn's keyed call of run is refused, and the model gets the refusal as the tool's result" |  |  |
| U-4 | `agents/test/langgraph.test.ts` "pauses the run scope during ctx.suspendable in ask, wrapped invoke, and wrapped stream"; `agents/test/langgraph.test.ts` "a concurrent tool is not kept alive while a sibling waits in ctx.suspendable, unless it wraps its own work in ctx.working"; `agents/test/suspendable.test.ts` "keeps nothing alive while the call is pending, and answers with the call’s result: the model is asked twice" | `turns.ts` "a tool's call in ctx.suspendable: suspended meanwhile, woken by its result, one call, the model not asked again" |  |  |
| U-5 | `agents/test/langgraph.test.ts` "retries after a kill in a tool call: reruns under the same call id without re-asking the model"; `agents/test/suspendable.test.ts` "cut off mid-call and retried: the tool runs again with the same call id, reaches the same invocation, and answers" | `turns.ts` "a tool's call in ctx.suspendable: suspended meanwhile, woken by its result, one call, the model not asked again" |  |  |
| U-7 | `agents/test/pi.test.ts` "a concurrent tool is not kept alive while a sibling waits in ctx.suspendable, unless it wraps its work in ctx.working"; `agents/test/suspendable.test.ts` "keeps its own work alive before the call and after it"; `agents/test/tools.test.ts` "share the run scope while they work, and a cancellation stops both" | `turns.ts` "a model request longer than the inactivity timeout is answered by the first attempt (counted by its ctx.request.id), asked once"; `turns.ts` "a tool's own work longer than the inactivity timeout runs once, in one attempt"; `turns.ts` "a tool's call outlasting the inactivity timeout, not in ctx.suspendable: running meanwhile, one call, one attempt" |  |  |
| U-9 | `agents/test/suspendable.test.ts` "pauses the turn scope while the call is pending, and answers when the call returns"; `agents/test/suspendable.test.ts` "cut off mid-call and retried: OpenCode asks the model again, the tool reaches the same key, and answers" | `turns.ts` "a tool's call in ctx.suspendable: suspended meanwhile, woken by its result, resumed with a restart notice and one callee invocation"; `test/opencode-spans.test.ts` "a tool awaiting ctx.suspendable lets Restate suspend the turn; attempt 1 leaves spans open and attempt 2 resumes with a restart notice" |  |  |
| U-10 | `agents/test/opencode.test.ts` "crash during tool call: OpenCode resumes with synthetic notice, model gets a new call id, and explicit key deduplicates"; `agents/test/opencode.test.ts` "a turn left by an invocation killed and never retried is resumed by the next invocation under its new call id and invocation id"; `agents/test/suspendable.test.ts` "cut off mid-call and retried: OpenCode asks the model again, the tool reaches the same key, and answers" | `turns.ts` "a tool's call in ctx.suspendable: suspended meanwhile, woken by its result, resumed with a restart notice and one callee invocation"; `turns.ts` "the service killed during a tool's call and started again: the turn answered; the callee invoked once (the same idempotency key)"; `turns.ts` "the service killed during the second of two asks (explicit ids), in its tool's call: the retry gets the first's stored answer without a model request, the second resumes and completes once"; `turns.ts` "a turn left by an invocation killed mid-call, then a new turn whose service is killed during the resumed call: the retry deduplicates the resumed call and invokes the new turn's call distinctly"; `test/opencode-spans.test.ts` "a tool awaiting ctx.suspendable lets Restate suspend the turn; attempt 1 leaves spans open and attempt 2 resumes with a restart notice" |  |  |
| A-1 | `sessions/test/semantics.test.ts` "a handler is registered as an exclusive handler of a virtual object, a view as a shared one, both on the explicit recovery protocol" | `crash.ts` ": available …, sold …"; `turns.ts` "a second message sent while a turn runs is answered after it; the history holds both turns in order" |  |  |
| A-2 |  | `turns.ts` "Restate killed during a model request and started again: the retry asks once more, and answers; its message stored once" | what Restate does with an attempt's messages; no unit test has Restate. |  |
| A-3 |  | `concurrency.ts` "a retried attempt starts over, and reads what the one before committed"; `turns.ts` "a model request that fails: the invocation is retried by Restate (then cancelled, to end clean); the model request's span ends with the provider's message" | what Restate does with an attempt's messages; no unit test has Restate. |  |
| A-4 | `sessions/test/semantics.test.ts` "is a third of the handler’s inactivity timeout, else its object’s, else of a minute" | `explicit-recovery.ts` "work in working past the inactivity timeout answers in one attempt: the heartbeat kept it alive"; `explicit-recovery.ts` "work in working beside an outstanding call answers in one attempt"; `explicit-recovery.ts` "work outside working past the inactivity timeout is cut off, and the next attempt starts at once"; `explicit-recovery.ts` "a wait on a call outside working suspends, and the next attempt starts when the call answers"; `turns.ts` "a model request longer than the inactivity timeout is answered by the first attempt (counted by its ctx.request.id), asked once"; `turns.ts` "without the keep-alive (NO_KEEPALIVE), the same request is cut off and made again"; `test/protocol.test.ts` "a restarted attempt runs the handler again from what is stored" |  |  |
| A-5 |  | `turns.ts` "a tool's call in ctx.suspendable: suspended meanwhile, woken by its result, one call, the model not asked again"; `turns.ts` "a tool's call in ctx.suspendable: suspended meanwhile, woken by its result, resumed with a restart notice and one callee invocation" | what Restate does with an attempt's messages; no unit test has Restate. |  |
| A-6 |  | `concurrency.ts` "a suspension resumes on the first of two pending operations"; `concurrency.ts` "no invocation of a session object is left suspended or unfinished: every one Restate suspended was woken again"; `explicit-recovery.ts` "a wait on a call outside working suspends, and the next attempt starts when the call answers"; `turns.ts` "a tool's call in ctx.suspendable: suspended meanwhile, woken by its result, one call, the model not asked again"; `turns.ts` "a tool's call in ctx.suspendable: suspended meanwhile, woken by its result, resumed with a restart notice and one callee invocation"; `turns.ts` "cancelled while suspended on a tool's call: ends cancelled; the callee runs on to its end (a known limit)"; `turns.ts` "no invocation of a session object is left suspended or unfinished: every one Restate suspended was woken again"; `test/protocol.test.ts` "a call that outlives its attempt is answered to the next one, by its idempotency key"; `test/protocol.test.ts` "a signal read suspends the invocation, the signal wakes it, and a signal sent by another invocation does too"; `test/protocol.test.ts` "a suspended invocation wakes on its cancellation, and the next attempt knows it from the start"; `test/semantics.test.ts` "an invocation suspended by an attempt that knew of the cancellation stays suspended until a result its attempt waited for arrives; the call made after the cancellation is neither failed nor cancelled" | what Restate does with an attempt's messages; no unit test has Restate. |  |
| A-7 |  | `concurrency.ts` "a cancellation reaches every pending operation"; `turns.ts` "cancelled during a model request: ends cancelled at once, the request aborted, its span ends as aborted; the next message is one request holding both"; `turns.ts` "cancelled during a model request: ends cancelled at once, the request aborted, its span and its node's end as aborted; the next message is one request holding both"; `test/protocol.test.ts` "a cancellation cancels the call under way and fails its await"; `test/protocol.test.ts` "a suspended invocation wakes on its cancellation, and the next attempt knows it from the start" | what Restate does with an attempt's messages; no unit test has Restate. |  |
| A-8 |  | `turns.ts` "cancelled during a tool's call: ends cancelled at once, the callee cancelled, no request answered after; the next message is one request"; `test/protocol.test.ts` "a cancellation cancels the call under way and fails its await" | what Restate does with an attempt's messages; no unit test has Restate. |  |
| A-9 |  | `crash.ts` "the ledger has each transfer once"; `crash.ts` "each transfer on both keys or neither"; `crash.ts` "reserve invocations"; `crash.ts` "transfer invocations"; `turns.ts` "the service killed during a tool's call and started again: the turn answered; the callee invoked once (the same idempotency key)"; `turns.ts` "two calls through one client with one idempotency key, the second's input another: one invocation of the callee, and the second gets the first's answer"; `test/approval.test.ts` "the same tool awaiting the workflow's run: the resumed turn's keyed call of run is refused, and the model gets the refusal as the tool's result"; `test/protocol.test.ts` "a call that outlives its attempt is answered to the next one, by its idempotency key" | what Restate does with an attempt's messages; no unit test has Restate. |  |
| A-10 |  | `crash.ts` "the bank neither made nor lost money"; `crash.ts` "each transfer on both keys or neither"; `explicit-recovery.ts` "a handler runs on the VM and its commit’s atomic group is applied"; `test/protocol.test.ts` "runs a handler, commits its database and its send as one atomic group, and answers" | what Restate does with an attempt's messages; no unit test has Restate. |  |
| A-11 |  | `crash.ts` "each transfer on both keys or neither"; `test/protocol.test.ts` "runs a handler, commits its database and its send as one atomic group, and answers" | what Restate does with an attempt's messages; no unit test has Restate. |  |
| A-12 | `sessions/test/semantics.test.ts` "the object preloads the database head alone, and reads every other key lazily" | `concurrency.ts` "a view reads the database as of its start: a commit made before its first read is not in it" |  |  |
| A-13 |  | `turns.ts` "cancelled while it waits 8 s for a retry: Restate acts on the cancellation once the retry is due, and that attempt starts with it owed: its first database call ends it cancelled, the model never asked" | when Restate starts the next attempt after a cancellation is Restate's, and no unit test has Restate; the repository's side, a retry that starts with the cancellation owed, is S-21's. |  |
| A-14 |  | `explicit-recovery.ts` "work outside working past the inactivity timeout is cut off, and the next attempt starts at once"; `test/protocol.test.ts` "a restarted attempt runs the handler again from what is stored" | what Restate does with an attempt's messages; no unit test has Restate. |  |
| A-15 | `agents/test/pi.test.ts` "retries after the run ended: returns the stored answer without a model request"; `agents/test/pi.test.ts` "asking the same request id twice in one attempt or across invocations returns the first answer" |  |  | a framework's own behaviour in the process, at the version this document names; Restate takes no part, and the unit tests run the framework itself. |
| A-16 | `agents/test/pi.test.ts` "retries after a kill in a replay-safe tool call under the same call id without re-asking the model"; `agents/test/pi.test.ts` "answers an unsafe tool call cut off by a kill as interrupted without running it again"; `agents/test/suspendable.test.ts` "cut off mid-call and retried: the tool runs again with the same call id, reaches the same invocation, and answers" | `turns.ts` "the service killed during a tool's call and started again: the turn answered; the callee invoked once (the same idempotency key)" |  |  |
| A-17 | `agents/test/pi.test.ts` "sets restartLimit to Infinity by default, and honours a caller restartLimit"; `agents/test/pi.test.ts` "a run left by a killed invocation finishes when the next message arrives, reusing …:…"; `agents/test/pi.test.ts` "a run left by a killed invocation that fails on resume still answers the next message"; `agents/test/pi.test.ts` "honours a caller afterFailedRun"; `agents/test/stop.test.ts` "finishes the left run before answering the next message" | `turns.ts` "a turn left by an invocation killed mid-call, then a new message: pi finishes the left run under the same idempotency key (one callee invocation), then answers the new message" |  |  |
| A-18 | `agents/test/pi.test.ts` "retries after a kill in the model request and answers once" |  |  | a framework's own behaviour in the process, at the version this document names; Restate takes no part, and the unit tests run the framework itself. |
| A-19 | `agents/test/stop.test.ts` "holds the cancelled message with no reply, read through messages()" | `turns.ts` "the history holds the cancelled message with no answer, then the next turn's" |  |  |
| A-20 | `agents/test/tools.test.ts` "pi: the tool runs to its end, and the turn then ends with the CancelledError" | `turns.ts` "cancelled during a tool's own work: the work stopped, ends cancelled at once, the tool call's span ends as aborted" |  |  |
| A-21 | `agents/test/langgraph.test.ts` "answers a new message, stores the thread, and counts the teller turn commits" |  |  | a framework's own behaviour in the process, at the version this document names; Restate takes no part, and the unit tests run the framework itself. |
| A-22 | `agents/test/langgraph.test.ts` "retries after a kill in a tool call: reruns under the same call id without re-asking the model"; `agents/test/suspendable.test.ts` "cut off mid-call and retried: the tool runs again with the same call id, reaches the same invocation, and answers" | `turns.ts` "the service killed during a tool's call and started again: the turn answered; the callee invoked once (the same idempotency key)"; `turns.ts` "a turn left by an invocation killed mid-call, then a new message: the open tool call answered ahead of it, the new message answered in one request" |  |  |
| A-23 | `agents/test/tools.test.ts` "LangGraph: the run ends with the CancelledError at once, and the tool’s function runs on to its end" | `turns.ts` "cancelled during a model request: ends cancelled at once, the request aborted, its span and its node's end as aborted; the next message is one request holding both"; `turns.ts` "cancelled during a tool's own work: the work stopped, ends cancelled at once, the tool call's span and its node's end as aborted" |  |  |
| A-24 | `agents/test/langgraph.test.ts` "records node, model and tool spans in order, nested under an outer span" |  |  | a framework's own behaviour in the process, at the version this document names; Restate takes no part, and the unit tests run the framework itself. |
| A-26 |  | `real-model.ts` "a follow-up is answered and refers to the first; the history reads both"; `real-model.ts` "cancelled while the tool's call is in flight: ends cancelled, the callee cancelled; a follow-up is answered" | what a model provider accepts; only a real provider shows it (`real-model.ts`). |  |
| A-32 | `agents/test/pi.test.ts` "retries after a kill in a replay-safe tool call under the same call id without re-asking the model"; `agents/test/pi.test.ts` "a run left by a killed invocation finishes when the next message arrives, reusing …:…" | `turns.ts` "the service killed during a tool's call and started again: the turn answered; the callee invoked once (the same idempotency key)" |  |  |
| A-35 |  | `explicit-recovery.ts` "work in working past the inactivity timeout answers in one attempt: the heartbeat kept it alive"; `turns.ts` "a model request longer than the inactivity timeout is answered by the first attempt (counted by its ctx.request.id), asked once" | a deployment's heartbeat setting against Restate's inactivity timeout; the interval this package works out is S-9's, unit-tested. |  |
| A-36 | `sessions/test/semantics.test.ts` "@restatedev/restate-sdk is pinned and installed at 1.18.2, with the seams endpoint.ts patches and reads" | `explicit-recovery.ts` "a handler runs on the VM and its commit’s atomic group is applied" |  |  |
| A-37 |  | `turns.ts` "a second message sent while a turn runs is answered after it; the history holds both turns in order" | Restate's per-key queue; the repository's side, registering handlers as exclusive, is S-4's. |  |
| A-39 | `agents/test/langgraph.test.ts` "turns GraphRecursionError, InvalidUpdateError, EmptyInputError, and ContextOverflowError into TerminalError" |  |  | a framework's own behaviour in the process, at the version this document names; Restate takes no part, and the unit tests run the framework itself. |
| A-42 |  |  | the durability of what Restate stores; no unit test has Restate. | needs a machine failure (state Restate acked, lost with its machine); the crash suites kill processes, not machines. |
| A-44 |  |  | how promptly Restate answers the database's reads and commits; no unit test has Restate. | needs a cancellation that arrives while a `ctx.db` call waits on Restate, a window a real-server check cannot hit on purpose; the unit tests play Restate's acks by hand. |
| A-45 |  | `turns.ts` "two calls through one client with one idempotency key, the second's input another: one invocation of the callee, and the second gets the first's answer" | what Restate does with an attempt's messages; no unit test has Restate. |  |
| A-46 | `agents/test/pi.test.ts` "keeps the agent a conversation was created with until Harness.root().configure changes it" | `turns.ts` "a turn whose options name another model, on a key that chatted: answered by the conversation's model; after pi's configure on the root, by the new one" |  |  |
| A-49 | `agents/test/langgraph.test.ts` "a second message after a turn cut off in a tool call answers the open call first so the provider request is valid" |  |  | a framework's own behaviour in the process, at the version this document names; Restate takes no part, and the unit tests run the framework itself. |
| A-50 |  | `test/invocation.test.ts` "storage survives a retry and a suspension, and another invocation of the key does not see it"; `test/invocation.test.ts` "a cleared key reads null and is gone from keys(), which lists what was set, in the attempt and the next" | what Restate does with an attempt's messages; no unit test has Restate. |  |
| A-51 |  | `test/invocation.test.ts` "a signal sent before the handler reads it and one sent while it waits are read at their indexes"; `test/invocation.test.ts` "a retried attempt reads the same signals at the same indexes"; `test/protocol.test.ts` "a signal read suspends the invocation, the signal wakes it, and a signal sent by another invocation does too" | what Restate does with an attempt's messages; no unit test has Restate. |  |
| A-52 |  | `test/invocation.test.ts` "a send resolves once Restate applied it: on record before the sender goes on, and read by its target"; `test/invocation.test.ts` "a send to an invocation that already ended resolves, and changes nothing there"; `test/invocation.test.ts` "each attempt that sends adds a signal: a retried sender sends twice" | what Restate does with an attempt's messages; no unit test has Restate. |  |
| A-53 | `agents/test/opencode.test.ts` "runs a teller turn, stores history in the opencode database, and reads [] on a fresh key"; `agents/test/opencode.test.ts` "refuses an opencode database that holds unrelated tables without hanging" | `turns.ts` "a history read while a turn runs answers after the turn (a handler), with its answer" |  |  |
| A-54 | `agents/test/opencode.test.ts` "closes host and aborts non-streaming fetch when attempt ends, leaving no unhandled rejection"; `agents/test/opencode.test.ts` "an attempt that starts cancelled ends the claimed turn as interrupted without a model request so the next message does not resume it" | `turns.ts` "cancelled during a model request: ends cancelled at once, the request aborted, its span ends as aborted; the next message is one request holding both" |  |  |
| A-55 | `agents/test/opencode-spans.test.ts` "ends a retried model request span with its bounded error and opens a new span for the retry"; `agents/test/opencode.test.ts` "two prompts queued in one execution return each prompt its own answer, even if the second fails" | `turns.ts` "a model request that fails (400): the turn ends with a TerminalError naming OpenCode's outcome only, not retried; the provider's message is on the model request's span"; `test/opencode-spans.test.ts` "a failing tool ends its span with the error; a 400 model error ends its span and fails terminally" |  |  |
| A-56 | `agents/test/opencode.test.ts` "crash during tool call: OpenCode resumes with synthetic notice, model gets a new call id, and explicit key deduplicates"; `agents/test/opencode.test.ts` "a turn left by an invocation killed and never retried is resumed by the next invocation under its new call id and invocation id"; `agents/test/suspendable.test.ts` "cut off mid-call and retried: OpenCode asks the model again, the tool reaches the same key, and answers" | `turns.ts` "a tool's call in ctx.suspendable: suspended meanwhile, woken by its result, resumed with a restart notice and one callee invocation"; `turns.ts` "the service killed during a tool's call and started again: the turn answered; the callee invoked once (the same idempotency key)"; `turns.ts` "the service killed during a tool's own work and started again: the work runs again, the turn answered" |  |  |
