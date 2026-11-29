# Semantics of session handlers and turns

This is the specification of how a session object's handler runs, keeps
alive, is cancelled and suspends (`@restatedev/sessions`), and of how a turn of
pi, LangGraph and OpenCode behaves on it (`@restatedev/ai`). It describes the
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
  a symbol: `restate-sdk-shared-core@8.7.3` (pinned in
  `packages/sessions/native/Cargo.toml`), the SDK `@restatedev/restate-sdk@1.18.2`,
  and the frameworks at the versions in `packages/ai/package.json`'s
  `devDependencies`.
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
  while the handler runs. The attempt is then over.
- **Suspension:** a shutdown after which Restate keeps the invocation waiting
  for a call's answer, holding no process.
- **Resumption:** the attempt Restate starts after a suspension.
- **Terminal error:** a `TerminalError` (or a subclass, such as
  `CancelledError`) that ends the invocation with a failure.
- **Retryable error:** any other error. It fails the attempt, and Restate
  retries the invocation.

## 2. Sessions: attempts, keep-alive, cancellation, suspension

### Attempts

**S-1.** Each attempt runs the handler's or view's function from its first
line, with a new context, database session and stop signal. Nothing of an
earlier attempt's JavaScript state carries over. When Restate starts an
attempt is A-3, A-4 and A-6. Source: `packages/sessions/src/handler.ts`
`serveSession`; `packages/sessions/src/object.ts` `invoke`.

**S-2.** What an attempt finds of earlier attempts is the key's databases as
committed: a commit whose head write Restate acked is there. An attempt does
not get the results of calls an earlier attempt made. Not observed by a test:
that a write after the last acked commit is not found (no test ends an attempt
between a head write and its ack; the VM decides it).
Source: `packages/sessions/src/session.ts` `Attempt.start`;
`packages/sessions/src/database.ts` `openOnVm`. Read:
`restate-sdk-shared-core@8.7.3` `src/explicit_recovery/mod.rs`
`ExplicitRecoveryVM`.

**S-3.** `ctx.request.id` is the invocation id of the invocation's start
message, unchanged. That it is the same on every attempt of an invocation and
distinct between invocations is A-2. Source:
`packages/sessions/src/driver.ts` `AttemptDriver.request`.

**S-4.** A handler is registered as an exclusive handler of a virtual object,
and a view as a shared one. That Restate runs one exclusive invocation per key
at a time, and shared ones beside it, is A-1. Source:
`packages/sessions/src/object.ts` `handlerOf`.

**S-5.** A view's context has `key`, `request`, `db` (`query`, `get`,
`values`), `rpc` and `cancel`, and nothing else: no `send`, `working`,
`stoppable`, `suspendable`, `execute` or `transaction`. Its session runs
`PRAGMA query_only = 1`, and the addon opens it as a reader, which refuses a
write too: a writing statement through `query` fails with an `SqlError`
(either alone refuses it), which reaches the view as a `TerminalError` (S-34).
Schema steps a view applies stay in its session and are never stored. Source:
`packages/sessions/src/object.ts` `contextOf`, `readerOf`;
`packages/sessions/src/session.ts` `Attempt.start`;
`packages/sessions/src/schema.ts` `apply`. Stated inexactly: see [section 7](#rules-this-document-states-inexactly).

**S-6.** A view reads one snapshot: the database head its session opens. The
open reads the preloaded head (`sqlOptions`), so the snapshot is the head as of
the invocation's start (A-12). A view that reads after the handlers made
further checkpoints since that head fails with "is gone", a storage error,
which is retried. Not observed by a test: the exact count, which shared-core
sets at the owner's second checkpoint (the tests make many). Source: `packages/sessions/src/object.ts` `sqlOptions`. Read:
`restate-sdk-shared-core@8.7.3` `src/state/tail.rs` `is gone`;
`restate-sdk-shared-core@8.7.3` `src/state/store.rs` `due`.

**S-7.** An exclusive attempt opens the object's database as it starts, before
the function uses it, and makes the sends a crash left in its outbox (S-32). A
view, and a database from `database(ctx.db, name)`, open on their first call.
Source: `packages/sessions/src/session.ts` `Attempt.openNow`, `Attempt.start`.

### Keep-alive

**S-8.** The keep-alive count (`Stop.alive`) is the number of open scopes
(`ctx.working`, `ctx.stoppable`, `openScope`) that no `ctx.suspendable` pauses,
plus the number of database calls on the VM that wait for the addon to answer
asynchronously (an open, a statement, a commit). A database call answered
synchronously from cached pages does not count. Source:
`packages/sessions/src/stop.ts` `Stop.open`, `Stop.keepAlive`, `Scope.pause`;
`packages/sessions/src/database.ts` `Boundary.alive`, `Boundary.aliveNow`.

**S-9.** The heartbeat interval is `RESTATE_SESSIONS_HEARTBEAT` in
milliseconds if it is a positive number, else 20000, read once when the attempt
starts. While the count is above 0, the driver writes a heartbeat whenever the
attempt has written nothing for a whole interval. When the count goes from 0
to 1, it writes one at once if the attempt has been silent for an interval
already, and otherwise waits a whole interval if the timer is not armed. So
while the count is above 0, the attempt is never silent for twice the
interval. Any output counts as not silent. Source:
`packages/sessions/src/driver.ts` `heartbeatMs`, `AttemptDriver.startHeartbeats`,
`AttemptDriver.beat`, `AttemptDriver.flush`.

**S-10.** While the count is 0, the attempt writes nothing of its own accord:
a pending `ctx.rpc`, a timer, a promise or JavaScript work does not keep it
alive. Source: `packages/sessions/src/driver.ts` `AttemptDriver.beat`.

**S-11.** When Restate closes the request stream while the function runs (a
shutdown, A-4), the VM writes a suspension on every completion still pending
(such as each call's invocation id and result, awaited or not) and on the
cancel signal unless the attempt already knows of a cancellation. With no completion
pending it writes instead an error with retry delay 0, so the next attempt
starts at once (A-14). Then it writes nothing more. Read in shared-core, not
tested: a state read still unanswered on V7 is among the completions named.
Source: `packages/sessions/src/driver.ts` `AttemptDriver.tick`. Read:
`restate-sdk-shared-core@8.7.3` `src/explicit_recovery/vm/transitions/terminal.rs`
`HitShutdown`.

**S-12.** An attempt ends at a shutdown (with `AttemptShutDown`), at a VM
failure (with `AttemptFailed`, also right after a retryable error was written,
S-33), or once the VM has closed after the function's value or terminal error
was written (with `AttemptShutDown`). At the end every pending `ctx.rpc`
result rejects with that error; then the stop signal aborts with it unless it
aborted already, then `request.attemptCompletedSignal` aborts with it. The
call, both signals and the end share the one error. Heartbeats stop and the
database's waits in the addon fail too, in an order no test observes. The
response ends one macrotask later, whether or not the function has settled. Source: `packages/sessions/src/driver.ts` `AttemptDriver.end`;
`packages/sessions/src/handler.ts` `serveSession`.

**S-13.** The function keeps running after its attempt ended, until it
settles, and nothing it does reaches Restate: `ctx.rpc` rejects with the end's
error; `ctx.send` and `ctx.cancel` are dropped without an error; its return
value or error writes nothing. Source: `packages/sessions/src/driver.ts`
`AttemptDriver.call`, `AttemptDriver.send`, `AttemptDriver.tell`,
`AttemptDriver.fail`; `packages/sessions/src/handler.ts` `endWith`.

**S-14.** The attempt's end closes its database sessions. A `ctx.db` call
already waiting on Restate rejects with `AttemptShutDown`. The first call made
afterwards on an open session rejects with a plain `Error` ("the database is
closed"), not `AttemptShutDown`, and retires the session; the next call opens
a new session, whose open the VM refuses, and rejects with `AttemptShutDown`.
Source: `packages/sessions/src/session.ts` `Session.track`, `Attempt.callNow`,
`Attempt.current`; `packages/sessions/src/database.ts` `Sql.failure`,
`stateWaitFailure`. Read: `restate-sdk-shared-core@8.7.3` `src/sql/mod.rs`
`CLOSED`.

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

**S-16.** The driver learns of a cancellation at a tick, from the VM's
cancelled flag, which is also set by a cancellation an earlier attempt
received. It handles one cancellation per attempt. Source:
`packages/sessions/src/driver.ts` `AttemptDriver.tick`,
`AttemptDriver.cancelled`. Read: `restate-sdk-shared-core@8.7.3`
`src/explicit_recovery/vm/transitions/input.rs` `CANCEL_SIGNAL_ID`.

**S-17.** With the handler option `explicitCancellation: true`, a cancellation
only aborts the stop signal: nothing rejects, no call is cancelled, nothing is
owed, and the function's own outcome ends the invocation. Source:
`packages/sessions/src/driver.ts` `AttemptDriver.cancelled`;
`packages/sessions/src/stop.ts` `Stop.cancel`.

**S-18.** Without it, at a cancellation: every pending `ctx.rpc` result
rejects with a `CancelledError` (invocation id promises still settle); the
calls of S-23 are cancelled; the cancellation becomes _delivered_ if a result
was rejected or a stoppable scope (`ctx.stoppable`, `openScope`, paused or
not) is open, and _owed_ otherwise. Source: `packages/sessions/src/driver.ts`
`AttemptDriver.cancelled`; `packages/sessions/src/stop.ts` `Stop.cancel`.

**S-19.** An owed cancellation is delivered by the first of: the function's
next `ctx.db` call (on `ctx.db` or a `database(ctx.db, name)`: a statement, a
transaction, a schema ensure), which rejects with a `CancelledError` before it
issues anything; its next `ctx.rpc`, which rejects with a `CancelledError` and
is not made; the next stoppable scope to open (`ctx.stoppable`, `openScope`),
whose signal is aborted from the start. Source: `packages/sessions/src/session.ts` `Attempt.asked`,
`Attempt.askedNow`; `packages/sessions/src/driver.ts` `AttemptDriver.call`;
`packages/sessions/src/stop.ts` `Stop.open`.

**S-20.** A cancellation never fails `ctx.send`, `ctx.cancel`, `tx.send`, a
`ctx.db` call already under way (a transaction already begun commits), or the
session's own work: its open, the sends a crash left, emptying the outbox, the
save at the end. A transaction body that awaits a `ctx.rpc` the cancellation
rejects fails and rolls back unless it catches the error. Source:
`packages/sessions/src/driver.ts` `AttemptDriver.send`,
`AttemptDriver.cancelled`; `packages/sessions/src/session.ts` `Attempt.asked`,
`Attempt.start`, `Attempt.close`.

**S-21.** A cancellation still owed when the attempt ends is dropped. The next
attempt learns of it from the VM (S-16) before the function starts, and starts
with it owed. Source: `packages/sessions/src/stop.ts` `Stop.end`;
`packages/sessions/src/driver.ts` `AttemptDriver.tick`.

**S-22.** Once a cancellation has been delivered, by any path, a function that
rejects ends the invocation with a `CancelledError` (code 409), whatever it
threw; a function that returns answers the invocation with its value. This is
decided when the function settles. The save that follows can still fail the
attempt (S-35). Source: `packages/sessions/src/object.ts` `withAttempt`. Read:
`@restatedev/restate-sdk@1.18.2` `dist/types/errors.js` `CancelledError`.

**S-23.** The calls a cancellation cancels are the `ctx.rpc` calls this attempt
made whose result had not arrived when the driver noticed the cancellation,
awaited or not. Each is cancelled by its invocation id; a call whose id has not
arrived is waited for. Calls made after that moment, calls of earlier attempts
and sends are not cancelled. If the attempt ends before a cancellation is
issued, it is dropped. Not observable here: the driver writes the function's
end only after these cancellations are issued (`AttemptDriver.tell` awaits
them), but no test tells that order from the other (removing the wait fails
none). Source: `packages/sessions/src/driver.ts`
`AttemptDriver.cancelPreviousCalls`, `AttemptDriver.tell`;
`packages/sessions/src/handler.ts` `serveSession`.

**S-24.** A suspension names the cancel signal unless the attempt knew of a
cancellation (S-11). So cancelling a suspended invocation starts its next
attempt (A-6), which starts with the cancellation owed (S-21). The call it was
suspended on is not cancelled (S-23). An invocation suspended by an attempt
that knew of a cancellation stays suspended until a call answers. Read:
`restate-sdk-shared-core@8.7.3` `src/explicit_recovery/vm/transitions/terminal.rs`
`HitShutdown`.

### Suspension

**S-25.** An invocation suspends only if the keep-alive count stays 0 for
Restate's whole inactivity timeout, so that the attempt writes nothing (A-4),
and a completion is pending then (S-11). The count is 0 only while every open
scope is closed or paused and no database call waits; a pinned scope is never
paused. With no completion pending, the next attempt starts at once instead.
Source: `packages/sessions/src/stop.ts` `Stop.suspendable`, `Scope.pausable`;
`packages/sessions/src/driver.ts` `AttemptDriver.beat`.

**S-26.** `ctx.suspendable(fn)` pauses, until `fn` settles, every open scope of
the attempt that encloses the call and is not pinned. Enclosing scopes are the
scope the async context carries and its parents, and the scopes a registered
locator (`locateScopes`) returns and their parents. A scope opened by
`openScope` is in no async context: only a locator finds it. Not paused: scopes
opened inside `fn`, pinned scopes, the database's keep-alive. Outside any
scope found, `fn` just runs. A scope paused by several calls counts again when
the last settles. A paused stoppable scope still delivers a cancellation and
gets the signal. Source: `packages/sessions/src/stop.ts` `Stop.suspendable`,
`Stop.#enclosing`, `Scope.pause`, `Scope.resume`, `locateScopes`;
`packages/sessions/src/object.ts` `openScope`.

**S-27.** A wait on Restate (a `ctx.rpc`) made while the count is above 0 keeps
the attempt alive through heartbeats for as long as it takes: the invocation
does not suspend, and holds its process. Made while the count is 0, the attempt
is shut down after the inactivity timeout and the invocation suspends on it
(S-25). Source: `packages/sessions/src/driver.ts` `AttemptDriver.beat`.

**S-28.** After a suspension, the next attempt runs from the first line (S-1)
when a named completion arrives or the invocation is cancelled (A-6).
Everything before the wait runs again. A `ctx.rpc` without an idempotency key
starts a new invocation; with one, it reaches the earlier invocation and gets
its result (A-9). Source: `packages/sessions/src/handler.ts` `serveSession`.

### Calls and sends across attempts

**S-29.** `ctx.rpc` passes its `idempotencyKey` unchanged to the VM's call, and
makes up none. Without a key, every attempt that reaches the call makes a new
invocation. Source: `packages/sessions/src/calls.ts` `rpcOf`;
`packages/sessions/src/handler.ts` `hostOf`.

**S-30.** `ctx.send` is made at once, on every attempt that reaches it, and
returns nothing. With an idempotency key, Restate drops a repeat (A-9). After
the attempt's end it is dropped. Nothing `ctx.send` passes is refused: its
delay (milliseconds or a `Duration`) becomes a number, and the addon sends a
negative one as 0. Source: `packages/sessions/src/driver.ts`
`AttemptDriver.send`; `packages/sessions/native/src/vm.rs` `send`.

**S-31.** `tx.send` records a send. The sends are stored in the record `outbox`
in the commit of the transaction's writes, and made between the commit's head
write and the wait for its ack, each with the idempotency key
`transaction/<random id>/<index>` unless it has its own. Before `transaction()`
resolves, a second commit removes them from the outbox. A rollback makes none.
A delayed send that its commit makes carries its delay unchanged, so Restate
counts the delay from the commit; the outbox records its due time as the
body's end plus the delay, which a send made again after a crash waits for
(S-32). Source:
`packages/sessions/src/session.ts` `Attempt.transaction`,
`Attempt.commitOutbox`, `Attempt.flush`, `Sends.close`.

**S-32.** An exclusive attempt's open makes the sends left in the committed
outbox, with the same keys and what remains of their delays (counted from the
body's end, S-31), then empties it. Not observable: the save at the end
empties the outbox too, and one whose session a failure ended opens it again
to do so (`Attempt.save`); the open and the commit's second write leave it
empty on every path a test could build. `tx.send` throws a
`TerminalError` in a view, in a database from `database()`, and after the body
settled. Source: `packages/sessions/src/session.ts` `Attempt.start`,
`Attempt.close`, `Attempt.save`, `Attempt.make`, `refusedSend`.

### How an attempt ends

**S-33.** The function's outcome ends the attempt this way: a value answers the
invocation; `AttemptShutDown` or `AttemptFailed` writes nothing more; a
non-terminal error that the `asTerminalError` option maps ends the invocation
with that terminal error; a `TerminalError` (a `CancelledError` included) ends
the invocation with its code (an integer 0 to 65535, else 500), message and
metadata; any other error fails the attempt with its message, stack and
`retryAfter` (milliseconds or a `Duration`, truncated to whole milliseconds
by the SDK's `millisOrDurationToMillis`) as the retry delay, and Restate retries (A-3). Source: `packages/sessions/src/handler.ts`
`endWith`; `packages/sessions/src/driver.ts` `AttemptDriver.endFailure`,
`AttemptDriver.fail`.

**S-34.** A `ctx.db` call that fails with an `SqlError` (SQL the engine
rejects, a parameter that cannot bind, a call refused such as `ctx.db` inside a
transaction body, a `COMMIT` in a body, a transaction left open, a column name
twice) rejects with a `TerminalError` whose `cause` is the `SqlError`. A
storage error rejects unchanged and is retryable. Neither the package's
entry nor its `internal` entry exports `SqlError`. Source:
`packages/sessions/src/session.ts` `handlerError`;
`packages/sessions/src/database.ts` `Sql.failure`, `SqlError`.

**S-35.** After the function settles, the databases from `database()` end
and the object's database is saved. The code ends the others first
(`Attempt.end`); no test observes the order. The function's error wins over a
failed save. A failed save fails a function that
returned; so does a failed end of another database. Source:
`packages/sessions/src/session.ts` `Attempt.end`, `Attempt.endSession`.

**S-36.** `ctx.cancel(id)` throws a `TerminalError` at once for an id that does
not start with `inv`. Otherwise it issues the cancellation at once, with the
id as given (`inv_bad` is not refused), and returns nothing; after the
attempt's end it is dropped. Source:
`packages/sessions/src/object.ts` `contextOf`; `packages/sessions/src/driver.ts`
`AttemptDriver.cancel`.

**S-37.** `ctx.db` runs its calls one at a time in call order, also when they
are awaited together. A transaction holds the database until it ends; a
`ctx.db` call from inside its body is refused (S-34). A call made from work
started before the transaction, which the body then awaits, is not refused,
and the two wait for each other forever. Source:
`packages/sessions/src/database.ts` `Connection.serial`, `Connection.running`.

**S-38.** An invocation on service protocol below V7 is answered 415 and never
runs. Read, not tested: the SDK's discovery manifest still advertises
`minProtocolVersion: 5` (`@restatedev/restate-sdk@1.18.2`
`dist/endpoint/endpoint.js`). Input that cannot be deserialized ends the invocation with a
`TerminalError` of code 400. Source: `packages/sessions/src/handler.ts`
`servedHere`, `deserialized`; `packages/sessions/src/endpoint.ts` `routing`.

## 3. Turn

### Common to the three integrations

**T-1.** A factory (`withPi`, `withLangGraph`, `withOpenCode`) is configured
once and returns a function of `(ctx, closure)`. Each call of it hands the
closure fresh objects that end with the closure. pi's `tools(ctx)` and
OpenCode's `plugins(ctx)` are called once per call, before the closure runs,
also when the closure only reads. Source: `packages/ai/src/pi/factory.ts`
`withPi`; `packages/ai/src/langgraph/factory.ts` `withLangGraph`;
`packages/ai/src/opencode/factory.ts` `withOpenCode`.

**T-2.** A turn is one `ask(message)`. It stores the message under an id made
of `ctx.request.id`, waits for the run of that message to end, and returns the
answer's text. A retry finds the message by that id and waits for the same run
instead of storing it again (T-11, T-21, T-29). Source:
`packages/ai/src/pi/factory.ts` `withPi`; `packages/ai/src/langgraph/factory.ts`
`withLangGraph`; `packages/ai/src/opencode/factory.ts` `withOpenCode`.

**T-3.** `ask` runs once per closure: a second call rejects with a
`TerminalError` and does nothing else, whatever the first did. Source:
`packages/ai/src/pi/factory.ts` `withPi`; `packages/ai/src/langgraph/factory.ts`
`withLangGraph`; `packages/ai/src/opencode/factory.ts` `withOpenCode`.

**T-4.** After the closure has settled, `ask`, `messages`, pi's `harness` and
OpenCode's `host` reject with a plain `Error`, and LangGraph's `app` and
`config` getters throw one. pi's `registry` and OpenCode's `plugins` stay
writable, with no effect. Source: `packages/ai/src/pi/factory.ts` `withPi`;
`packages/ai/src/langgraph/factory.ts` `withLangGraph`;
`packages/ai/src/opencode/factory.ts` `withOpenCode` (each closure's `live`). Stated inexactly: see [section 7](#rules-this-document-states-inexactly).

**T-5.** When the closure settles, what it opened is closed: pi's writing
Harness, OpenCode's writing host; LangGraph releases the scopes its callbacks
hold open. If the closure threw, a failing close is ignored and the closure's
error is rethrown. If it returned, a failing close rejects the invocation's
function with the close's error. Source: `packages/ai/src/pi/factory.ts`
`withPi`; `packages/ai/src/opencode/factory.ts` `withOpenCode`;
`packages/ai/src/langgraph/factory.ts` `withLangGraph`;
`packages/ai/src/langgraph/keepalive.ts` `KeepRunAlive.releaseAll`.

**T-6.** `messages()` returns the conversation's stored messages, and `[]` for
a key never written. It submits, asks and resumes nothing. When this closure
has already opened the framework for writing, it reads through that. It can
write: on a key whose tables are missing, pi's `messages()` commits pi's
storage migrations (tables `restate_pi_*`), LangGraph's in a handler stores
its schema, and OpenCode's boots the host, which migrates the database
`opencode`; LangGraph's in a view writes nothing. Read, not tested (no
database of an older framework version is at hand): on tables an older
version left, the same opening migrates them. Source: `packages/ai/src/pi/factory.ts`
`rootMessages`; `packages/ai/src/langgraph/factory.ts` `withLangGraph`;
`packages/ai/src/opencode/factory.ts` `sessionMessages`. Read:
`@earendil-works/pi-durable@1.7.0` `dist/storage/sqlite/storage.js`
`applySqliteMigrationsForSchema`.

**T-7.** pi and OpenCode take a handler's context only; LangGraph takes a
handler's or a view's. OpenCode in a view fails at `database()` with a
`TerminalError`. Source: `packages/ai/src/pi/factory.ts` `withPi`;
`packages/ai/src/opencode/factory.ts` `withOpenCode`;
`packages/sessions/src/session.ts` `database`.

**T-8.** Turns of different invocations on one key run one after another, in
the order Restate runs the invocations (S-4, A-1). What a turn finds of an
earlier one is the stored conversation, as each framework left it (T-16, T-26,
T-34). Source: `packages/sessions/src/object.ts` `handlerOf`.

**T-9.** Each integration owns these names in the key's databases:

| Integration | Conversation                          | Message id                                                               | Stored in                                                                        |
| ----------- | ------------------------------------- | ------------------------------------------------------------------------ | -------------------------------------------------------------------------------- |
| pi          | the root conversation                 | pi's `requestId` = `ctx.request.id`                                      | `ctx.db`, tables `restate_pi_*`; tools of the option in extension `withPi.tools` |
| LangGraph   | thread `thread`, default `main`       | `HumanMessage.id` = `ctx.request.id`                                     | `ctx.db`, tables `restate_langgraph_*`, schema `restate-ai.langgraph`            |
| OpenCode    | session `session`, default `ses_main` | `msg_` + `ctx.request.id`, each character outside `[A-Za-z0-9_-]` as `_` | the key's database `opencode`                                                    |

Source: `packages/ai/src/pi/factory.ts` `TOOLS`; `packages/ai/src/pi/storage.ts`
`PREFIX`; `packages/ai/src/langgraph/checkpointer.ts` `SCHEMA`;
`packages/ai/src/langgraph/factory.ts` `withLangGraph`;
`packages/ai/src/opencode/factory.ts` `DATABASE`, `withOpenCode`.

### pi

**T-10.** `harness()` opens, once per closure, pi's Harness on
`openSqlKvStorage(ctx.db)` with the options' models wrapped by `keptModels`,
the closure's registry wrapped by `keptTools`, `restartLimit: Infinity` unless
the options' `settings` give one, and the `context` option (default
`BACKGROUND_CONTEXT`). Then it runs `abortLeft` (T-16); if that fails it closes
the Harness and rejects. Source: `packages/ai/src/pi/factory.ts` `withPi`,
`kept`.

**T-11.** `ask` opens the root conversation with the `agent` option, submits
`{ type: 'input', content: message, requestId: ctx.request.id }`, and waits for
the submission. If it settles `done`, `ask` returns the text of the root
conversation's last message; otherwise it rejects with
`TerminalError('unanswered: <reason>')`. Source: `packages/ai/src/pi/factory.ts`
`withPi`.

**T-12.** On a retry, the submit finds the earlier submission by its request id
and writes nothing (A-15). A run that had ended is answered without a model
request. A run cut off is resumed once pi's scheduler runs again, at the
submit (A-17): the Harness counts its restart as it opens, but runs nothing
before. Source: `packages/ai/src/pi/factory.ts` `withPi`.

**T-13.** A model request cut off by the attempt's end (a crash or a
shutdown) is not resent as it was: pi counts it as a failed attempt of its
retry policy (`settings.retry`, by default 3 retries from a base delay of
2 s), waits the policy's delay, and requests again. Model errors and cut-offs
share that one count: the fourth failure of the request, of either kind, ends
the run unanswered, `ask` rejects with a `TerminalError` (after four cut-offs,
`unanswered: interrupted`), which Restate does not retry, and the attempt
after that asks the model nothing (A-18). So a turn whose request is cut off
four times is never answered. `restartLimit: Infinity` does not change this. A
reply pi stored is not requested again. Source: `packages/ai/src/pi/factory.ts`
`kept`.

**T-14.** A tool call cut off by the attempt's end runs again, under the same
call id, when the tool was declared `replay: 'safe'` and still is (A-16, A-32).
Otherwise pi answers the call with an error result ("interrupted and may have
partially run") and the run goes on: the model is asked with that result.
Source: `packages/ai/src/pi/tools.ts` `keptTools`. Read:
`@earendil-works/pi-durable@1.7.0` `dist/harness/tool.js` `ToolTask`.

**T-15.** A model request that fails is retried by pi inside the attempt if pi
deems the error retryable, under its retry policy; when the policy gives up,
or the error is not retryable, the run ends unanswered and `ask` rejects with
a `TerminalError`, which Restate does not retry (A-18). Source:
`packages/ai/src/pi/factory.ts` `withPi`.

**T-16.** `abortLeft` aborts, before the closure's work, the run of every
conversation holding a live input submission that has a request id, and whose
request id is neither `ctx.request.id` nor prefixed `<ctx.request.id>:`. An
input without a request id, and pi's internal writes, abort nothing. An aborted run's inputs
settle unanswered and its tasks run their abort handlers. The run of an earlier
attempt of the same invocation is kept and resumed. Source:
`packages/ai/src/pi/left.ts` `abortLeft`, `ours`.

**T-17.** The `tools` option's tools are installed in the closure's registry as
one extension named `withPi.tools`. Tools installed in the closure are added; an
extension of that name installed there replaces them. Tools installed after
`harness()` opened, before `ask`, are offered to later model requests and are
found by a cut-off call too: pi runs that call again only when its scheduler
runs, at `ask`'s submit (A-17). A tool missing then ends the call with "Tool
<name> was interrupted and may have partially run", and the run goes on.
Source:
`packages/ai/src/pi/factory.ts` `withPi`; `packages/ai/src/pi/tools.ts`
`keptTools`. Read: `@earendil-works/pi-durable@1.7.0`
`dist/harness/registry.js` `install` (an extension of a known name replaces
it).

**T-18.** Without a writing Harness, `messages()` opens a read-only Harness on
`openSqlKvStorage(ctx.db)` with the options as given (models not wrapped),
reads the root conversation without creating it, and closes it before
returning. Source: `packages/ai/src/pi/factory.ts` `withPi`, `rootMessages`. Stated inexactly: see [section 7](#rules-this-document-states-inexactly).

### LangGraph

**T-19.** The app is built once per closure, on first use, by the `app`
option, given the context and a new `SqlCheckpointSaver(ctx.db)`. An app whose
`checkpointer` is not that saver is a `TerminalError`. Source:
`packages/ai/src/langgraph/factory.ts` `withLangGraph`.

**T-20.** In a handler, the run's config is `{ configurable: { thread_id },
durability: 'sync', callbacks: [KeepRunAlive], signal }`; in a view it is the
thread alone. Source: `packages/ai/src/langgraph/factory.ts` `withLangGraph`.

**T-21.** `ask` reads the thread's state. If a message has the id
`ctx.request.id` and no task is pending, it returns the last message's text
without running. If one has that id and tasks are pending, it resumes the run
with `invoke(null, config)`. If none has it, it invokes with the answers of
T-26 followed by `HumanMessage({ id: ctx.request.id, content: message })`. It
returns the text of the run's last message. In a view, `ask` is a
`TerminalError`. Source: `packages/ai/src/langgraph/factory.ts`
`withLangGraph`.

**T-22.** A retry resumes the run from its last stored step (A-21, A-22): a
model reply stored is not requested again; a model request cut off is made
again, with no limit in this repository. Source:
`packages/ai/src/langgraph/factory.ts` `withLangGraph`.

**T-23.** A tool call cut off by the attempt's end runs again on the retry
under the same tool call id, unless its task's writes were stored (A-22).
Source: `packages/ai/src/langgraph/checkpointer.ts` `SqlCheckpointSaver.putWrites`.

**T-24.** A failed run rejects `ask` with LangGraph's error. The closure's error
becomes a `TerminalError` only if it is a `GraphRecursionError`,
`InvalidUpdateError` or `EmptyInputError`; any other error, a failed model
request included, is retryable, and Restate's retry resumes the run (T-22).
Source: `packages/ai/src/langgraph/errors.ts` `terminalOf`;
`packages/ai/src/langgraph/factory.ts` `withLangGraph`. Stated inexactly: see [section 7](#rules-this-document-states-inexactly).

**T-25.** `messages()` returns the thread's `messages` channel, `[]` when the
thread has none, in a handler or a view. Source:
`packages/ai/src/langgraph/factory.ts` `withLangGraph`.

**T-26.** For a new message, `ask` puts ahead of it one
`ToolMessage({ status: 'error', content: 'This tool call was cancelled before it finished.' })`
for each tool call of any AI message in the thread that no `ToolMessage`
answers, in thread order. A retry of the same request adds none. Source:
`packages/ai/src/langgraph/factory.ts` `answersToOpenCalls`, `CUT_OFF`. Stated inexactly: see [section 7](#rules-this-document-states-inexactly).

**T-37.** The checkpointer ensures its schema once per saver and keeps that
success. In a view, the steps are applied only in the view's session (S-5); a
view whose session a failure retired and reopened does not apply them again, so
on a key whose stored database lacks LangGraph's tables its next read fails
with a `TerminalError` ("no such table: restate_langgraph_checkpoints"): the
view ends for good and is not retried. (The test retires the session by a
storage error made on purpose, a `COMMIT` in a transaction body of the
attempt's own database, which a view's `ctx` cannot make.)
Source: `packages/ai/src/langgraph/checkpointer.ts` `SqlCheckpointSaver`;
`packages/sessions/src/session.ts` `Attempt.open`.

### OpenCode

**T-27.** `host()` boots, once per closure, OpenCode on
`database(ctx.db, 'opencode')` with the closure's `plugins` as they are at the
boot and `restart: 'resume'`. Source: `packages/ai/src/opencode/factory.ts`
`withOpenCode`; `packages/ai/src/opencode/db.ts` `openOpenCode`.

**T-28.** The boot's sweep resumes every turn left claimed in the database:
OpenCode adds a synthetic message asking the model to continue (role
`synthetic` in `messages()`), fails the turn's running tool calls, and starts
a new step, however often the turn was
resumed before (A-28). Source: `packages/ai/src/opencode/db.ts` `restarts`.

**T-29.** `ask` waits for the boot's sweep, creates the session (with the
`model` and `agent` options) if it is missing, and submits the prompt
(`delivery: 'queue'`, `resume: true`) under the message id of T-9 unless that
message is in the session. Then it waits in `stoppedBy` (C-3) for `answerOf`.
A queued prompt is not a message of the session until a turn takes it up
(A-43): a retry after a crash in that gap prompts again, and OpenCode stores
one copy and asks the model once. Source:
`packages/ai/src/opencode/factory.ts` `withOpenCode`.

**T-30.** `answerOf` waits on `session.wait`, lists the session's messages, and
looks at those after the message. At an idle marker with outcome `succeeded`
it returns the text of the last assistant message before the marker; at
another outcome it rejects with `TerminalError('unanswered: <outcome>')`. A
message not in the session, or a turn ended without a reply, rejects with a
plain `Error`. Otherwise it polls again after 20 ms. Once its signal aborts it
calls the host no more. Source: `packages/ai/src/opencode/factory.ts`
`answerOf`, `messagesOf`.

**T-31.** A session or message is missing only if OpenCode's call fails with
`_tag` `SessionNotFoundError` or `MessageNotFoundError`; any other failure
rejects `ask` or `messages()`. Source: `packages/ai/src/opencode/factory.ts`
`found`.

**T-32.** On a retry the boot resumes the turn (T-28) and `ask` finds the
message and waits; the model is asked to continue. A tool call cut off by the
crash is failed; if the model calls the tool again it has a new call id (A-28).
Source: `packages/ai/src/opencode/db.ts` `restarts`;
`packages/ai/src/opencode/factory.ts` `withOpenCode`.

**T-33.** A model request that fails is retried by OpenCode inside the
attempt when it deems the error retryable (a plain thrown `Error` is; a 400
`APICallError` is not): up to 10 retries per step, each delay proposed from
2 s doubling to a cap of 10 s, about 84 s in all, while the turn's scope keeps
the attempt alive (U-6). Then, or at once for an error it does not retry, the
turn ends idle with outcome `failed`, and `ask` rejects with
`TerminalError('unanswered: failed')` (T-30), which Restate does not retry
(A-29); a retry of the invocation asks nothing. OpenCode's config has no
setting for this; the only seam is a plugin's `retry` hook
(`session.hook('retry', …)`, through `withOpenCode`'s `plugins`), which can
shorten the delay or stop the retries but not go past 10. Read, not tested:
OpenCode also retries rate limits, a provider's 5xx, 408 and 409, transport
errors and incomplete streams, and not auth, quota or content-policy errors;
the tests see the proposed delays in the hook and never wait them out.
Source: `packages/ai/src/opencode/factory.ts` `answerOf`. Read:
`@opencode/core@2.2.7` `dist/model-retry.js`, `dist/session/runner/retry.js`.

**T-34.** A turn left claimed by an invocation that was never retried is
resumed by the next boot for writing, the next invocation's included. That
invocation's prompt, queued, joins the resumed turn's next model request: one
request holds the left message, the synthetic continue message and the new
message, and is answered once; the left turn gets no answer of its own. Only a
prompt that arrives after that request is out waits behind it, in the same
drain (A-30). The left turn's tools run under the next invocation's `ctx`, so
their idempotency keys carry the next invocation's request id. There is no
counterpart of pi's `abortLeft`. Source: `packages/ai/src/opencode/factory.ts`
`withOpenCode`.

**T-35.** Without a writing host, `messages()` boots a host with
`restart: 'none'`, which resumes nothing and leaves claims as they are, reads,
and closes it before returning. Source: `packages/ai/src/opencode/factory.ts`
`withOpenCode`; `packages/ai/src/opencode/db.ts` `restarts`. Stated inexactly: see [section 7](#rules-this-document-states-inexactly).

**T-36.** Closing a host interrupts OpenCode's fibers, then aborts the signal
that `openOpenCode`'s `fetch` adds to every request OpenCode makes. A request
made with a fetch of a provider's own does not get it (A-31). Source:
`packages/ai/src/opencode/db.ts` `openOpenCode`.

**T-38.** `openOpenCode`'s option `machine` is `false` by default, and
`withOpenCode` passes it on. Off, the boot replaces OpenCode's `Config`,
`InstructionDiscovery` and `InstructionBuiltIns` nodes: OpenCode discovers no
config file, skill, `AGENTS.md` or instruction file of the home, its config
directory, the system directory or the working directory, and its model
requests carry no environment block, so they name no path of the machine
(nor the platform or whether the directory is a git repository); today's date
stays. A config's `instructions` are then read by absolute path (or URL, read
and not tested) and not by a relative one. `machine: true` keeps OpenCode's
own discovery and environment block (A-46). Either way the database's
migrations see a `Global` whose directories no file system call takes, and
the database holds no credential of the machine (A-47); that the import of a
command line's `auth.json` reads nothing is read, not tested (Node refuses a
path holding a NUL before any system call). The tests read the prompt and the
tools' names of a request, not the tools' descriptions or a title request;
those named no path of the machine in a run checked by hand. Source:
`packages/ai/src/opencode/db.ts` `openOpenCode`, `discoveryOff`, `database`.

## 4. Cancellation of a turn

Each rule says what stops, after which event, how the invocation and the
callee end, and what the history holds. The integrations' scopes are
stoppable, so a cancellation that arrives while one is open is delivered to it
(S-18) and fails no later `ctx.db` call.

**C-1.** During a model request, pi: the request's scope delivers the
cancellation and the stop signal aborts the request in the same tick. pi stores
the aborted response as the run's failure, the submission settles unanswered,
`ask` rejects, and the invocation ends with `CancelledError` (S-22). The history
holds the message with no reply (A-19). Source: `packages/ai/src/pi/keepalive.ts`
`keptModels`. Stated inexactly: see [section 7](#rules-this-document-states-inexactly).

**C-2.** During a model request, LangGraph: `KeepRunAlive.signal` aborts in the
same tick, the run rejects at once (A-23), and the invocation ends with
`CancelledError`. The step is not stored, so the thread holds the message with
no reply. Source: `packages/ai/src/langgraph/keepalive.ts`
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
alone, then its own (C-10). Source: `packages/ai/src/opencode/stop.ts`
`stoppedBy`, `stopping`. Stated inexactly: see [section 7](#rules-this-document-states-inexactly).

**C-4.** During a tool's own work, pi: the tool's scope delivers the
cancellation and the tool gets the aborted signal as its context's
`abortSignal`. pi waits for the tool's `execute` to settle, records the call,
and asks the model; that request's scope opens with the signal aborted, so the
request is aborted as it starts and the run fails. The invocation ends with
`CancelledError`. A tool that ignores the signal runs to its end first, kept
alive (A-20). Source: `packages/ai/src/pi/tools.ts` `keptTools`;
`packages/sessions/src/stop.ts` `Scope.signal`.

**C-5.** During a tool's own work, LangGraph: the run rejects at once and the
invocation ends with `CancelledError`, whether or not the tool honours its
`config.signal`. The tool's scope is released at the abort, by LangChain's
tool-error callback, not at the closure's end. A tool that ignores the signal
runs on in the process after the invocation ended. OpenCode: the interrupt
ends the turn without waiting for the tool; a tool that heeds the signal its
`execute` gets is stopped, and one that ignores it runs on (A-29). Source:
`packages/ai/src/langgraph/keepalive.ts` `KeepRunAlive`.

**C-6.** During a tool's call to another service made in this attempt, in any
of the three: the call's result rejects with `CancelledError`, and the callee's
invocation is cancelled before the function's end is written (S-23); then the
turn stops as in C-4 or C-5. The callee ends as Restate's cancellation makes
it end (A-8). Source: `packages/sessions/src/driver.ts`
`AttemptDriver.cancelled`. Stated inexactly: see [section 7](#rules-this-document-states-inexactly).

**C-7.** While the turn's invocation is suspended on a tool's call (pi and
LangGraph, U-1, U-4): the next attempt starts with the cancellation owed
(S-24). The integration's first `ctx.db` call (pi's storage open, LangGraph's
state read) rejects with it, `ask` rejects, and the invocation ends with
`CancelledError`. The call it was suspended on is not cancelled and runs to its
end. The turn is left in the history: pi's run is aborted by the next
invocation's `abortLeft` (T-16); LangGraph's open tool call is answered by the
next `ask` (T-26). Source: `packages/sessions/src/session.ts` `Attempt.asked`.

**C-8.** Between two attempts (an attempt ended, the retry not started): as in
C-7, the next attempt starts with the cancellation owed and the first `ctx.db`
call of the integration rejects with it; the model is not asked. Restate
starts that attempt when the retry is due, not at the cancellation (A-13). In OpenCode that call is a statement
of the boot, so the boot fails, the turn stays claimed, and the next
invocation's boot resumes it (T-34). Calls the ended attempt made are not
cancelled. Source: `packages/sessions/src/session.ts` `Attempt.asked`;
`packages/ai/src/opencode/db.ts` `connection`.

**C-9.** After the answer was stored and no scope is open, the cancellation is
owed. The invocation ends with `CancelledError` only if the function then makes
a `ctx.db` call or a `ctx.rpc` (or opens a stoppable scope) and rejects;
otherwise it returns and answers. pi's `ask` reads the answer through pi's
storage after the run ended, which takes it: the invocation ends with
`CancelledError`. LangGraph's `ask` and OpenCode's make no further statement
(A-25): the invocation answers, unless the closure's own next call takes it.
Source: `packages/sessions/src/object.ts` `withAttempt`.

**C-10.** After any of C-1 to C-8, the next message's first model request holds
the cancelled message as a user message before the new one (A-19, A-22,
A-27): pi's `abortLeft` settles the left input unanswered but keeps its
message, LangGraph's `ask` appends to the thread, and OpenCode's prompt joins
the session. An OpenCode prompt the cancellation left queued (C-3) is taken up
first: the model is asked it alone, then the new message with it. Source: `packages/ai/src/pi/left.ts` `abortLeft`;
`packages/ai/src/langgraph/factory.ts` `withLangGraph`;
`packages/ai/src/opencode/factory.ts` `withOpenCode`.

**C-11.** During a turn while no scope is open (pi or LangGraph between a model
request and a tool, or while the framework stores a step; OpenCode during its
boot, before `stoppedBy` opens its scope), the cancellation is owed and goes
to the first of (S-19): the next scope the integration opens, whose signal is
aborted at once, so the turn stops as in C-1 to C-5; or the framework's next
statement on `ctx.db` (or on the database `opencode`), which rejects with
`CancelledError`. What the framework does with that rejection is A-38: pi and
LangGraph fail the run; OpenCode's boot completes when the statement was one
of its background work, and the interrupt then leaves the prompt queued as in
C-3. Tested: the framework's next statement taking it. Not tested here: the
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
anything. Source: `packages/ai/src/pi/tools.ts` `keptTools`;
`packages/ai/src/pi/keepalive.ts` `keptModels`. Stated inexactly: see [section 7](#rules-this-document-states-inexactly).

**U-2.** For a turn to suspend on a tool's call, the tool awaits the call in
`ctx.suspendable` and nothing else keeps the attempt alive meanwhile: no other
tool at work, no model request open, no database call waiting (S-25). For the
resumed turn to reach the same callee, the call carries an idempotency key
built from `ctx.request.id` and the tool call's id (A-32). Source:
`packages/sessions/src/stop.ts` `Stop.suspendable`.

**U-3.** pi, when the call answers: the next attempt's `ask` resumes pi's
scheduler (A-17), which runs the tool call again; with `replay: 'safe'` it
runs under the same call id, its keyed call gets the callee's result, and the model is not asked again
for the reply that called the tool (A-16). What the tool did before its
`ctx.suspendable` is done again. Each resumption counts as a restart of the
tool's task, which `restartLimit: Infinity` does not limit (A-17). Source:
`packages/ai/src/pi/factory.ts` `kept`.

**U-4.** LangGraph: `KeepRunAlive` opens a tool's scope from its start callback,
apart from the tool's function, and a locator finds it by the parent run id of
the callbacks LangChain carries into the function (A-33). A tool made with
LangChain's `tool` is found, so a `ctx.suspendable` in it pauses the scope. A
tool whose own `_call` runs the function, or a `ctx.suspendable` inside a run
the tool starts, finds no scope: nothing is paused. Source:
`packages/ai/src/langgraph/keepalive.ts` `KeepRunAlive`, `locateScopes`.

**U-5.** LangGraph, when the call answers: the next attempt's `ask` resumes the
run (T-21), the tools step runs again with the same tool call ids, the keyed
call gets the callee's result, and the model reply that called the tool is not
requested again (A-22). Source: `packages/ai/src/langgraph/factory.ts`
`withLangGraph`.

**U-6.** OpenCode: `stoppedBy` opens a scope (`openScope`, with
`pinned: true`) for the whole turn. No locator finds it, so a
`ctx.suspendable` in a tool pauses nothing: the count stays above 0, the
invocation never suspends during a turn, and a tool's call holds the process
for as long as it takes (S-27). That the scope is pinned is not observable
today: it would matter only to a `ctx.suspendable` that found the scope, and
none can. Source: `packages/ai/src/opencode/stop.ts` `stoppedBy`.

**U-7.** Waits that keep a turn's invocation running: every model request, a
tool's own work, a tool's call awaited outside `ctx.suspendable`, the database's
calls, and in OpenCode the whole turn. Source: `packages/ai/src/pi/keepalive.ts`
`keptModels`; `packages/ai/src/pi/tools.ts` `keptTools`;
`packages/ai/src/langgraph/keepalive.ts` `KeepRunAlive`;
`packages/ai/src/opencode/stop.ts` `stoppedBy`.

**U-8.** pi: a tool whose `execute` returns a park closes its scope as it
returns. pi commits the park after that, a database call that keeps the
attempt alive until it is done (S-8); an attempt that ends before that commit
lands leaves the task running, and the next attempt runs the tool again. While
the run waits on a committed park nothing keeps the attempt alive, so Restate
shuts it down after its inactivity timeout; with no call pending, the next
attempt starts at once (S-11) and reopens pi (A-34). Source:
`packages/ai/src/pi/tools.ts` `keptTools`.

## 6. Assumptions

Each is a statement this repository does not decide, what breaks if it is
false, and how we would notice.

### Restate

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
only as its retry policy says (in Restate 1.8, possibly pausing the invocation).
Breaks: S-33, T-24 (a LangGraph model failure is retried forever or paused).
Notice: invocations stuck in backing-off or paused. Not observed by a check:
what Restate does once the policy gives up (the checks cancel such an
invocation first).

**A-4.** Restate shuts an attempt down by closing its request stream once its
inactivity timeout (`RESTATE_WORKER__INVOKER__INACTIVITY_TIMEOUT`, default one
minute) passes with no message from the deployment, and any message, a
heartbeat included, restarts that timer. Breaks: S-9 to S-11, S-25, S-27: kept
work would be cut off, or an invocation would never suspend. Notice:
`explicit-recovery.ts` checks 4 to 7; `turns.ts` checks 1 and 2, which set the
timeout to 3 s (the default of a minute is not observed).

**A-5.** After it closes the stream, Restate waits up to its abort timeout
(default one minute) for the response to end; the driver ends it one macrotask
after the attempt's end, well inside that. Breaks: S-12 (an attempt Restate
aborts instead of suspending). Notice: aborted attempts in Restate's log.

**A-6.** A suspended invocation is resumed, with a new attempt, when a
completion its suspension names arrives or, if it names the cancel signal, when
the invocation is cancelled; the new attempt's earlier entries include a
cancellation that arrived meanwhile. Breaks: S-24, S-28, C-7. Notice:
`concurrency.ts` "a suspension resumes on the first of two pending operations";
`turns.ts` checks 5 and 9.

**A-7.** Restate tells a running attempt of a cancellation with the cancel
signal on its stream, and an attempt that starts after one with an entry among
the earlier ones. Breaks: S-16, S-21. Notice: `concurrency.ts` "a cancellation
reaches every pending operation".

**A-8.** Cancelling an invocation by its id (`cancelInvocation`) makes Restate
cancel it: a running callee gets a cancellation, and one that has ended is not
affected. How the callee then ends is the callee's own semantics (S-22 for a
session object). Breaks: C-6, S-36. Notice: a callee completing after its
caller was cancelled (`turns.ts` check 7). Not observed by a check: that a
callee that has ended is not affected.

**A-9.** A call or send with an idempotency key reaches the invocation an
earlier call with that key started, whatever its input, for as long as Restate
keeps the key (the target's idempotency retention, one day by default); keys
are scoped to the target handler. Breaks: S-28 to S-31, U-2: a resumed tool
would start a second callee, a send after the retention would be made again.
Notice: `crash.ts` (ledger transfers made once); a callee invoked twice.

**A-10.** Restate 1.8 negotiates service protocol V7 with this SDK, and V7 and
V8 both ack a state write only after the commands before it are stored; an
abandoned attempt's commands are never applied after a new attempt starts.
Breaks: S-2, S-31, S-32 (a commit or a send could be lost or applied twice).
Notice: `explicit-recovery.ts` check 1; `crash.ts`. Not observed by a check:
that an abandoned attempt's commands are never applied after a new attempt
started (the crash suite's balances would show it only if its faults happened
to land there).

**A-11.** Restate stores an attempt's commands in the order they were written.
Breaks: S-31 (a send stored without its commit, or a commit without its
sends). Notice: `crash.ts` ("every transfer between accounts is on both keys or
on neither").

**A-12.** A preloaded state key (`v22/head`) is sent with the invocation's
start as it was then, to shared handlers too. Breaks: S-6 (a view's snapshot
would be the head at its first read, not at its start). Notice: a view reading
rows committed after it started.

**A-13.** A cancellation that arrives while an invocation waits for its retry
is acted on only when the retry is due: Restate 1.8 does not start the next
attempt at the cancellation, but when the retry delay has passed, and that
attempt learns of the cancellation (A-7). Breaks: C-8's timing (a cancellation
waits out the retry delay, which the error's `retryAfter` or the retry policy
sets). Notice: `turns.ts` check 19, with a delay the error's `retryAfter`
gives (8 s); with the retry policy's own backoff it is assumed the same, not
observed.

**A-14.** An attempt that fails with retry delay 0 is retried at once and the
retry is not counted against the retry policy. Breaks: S-11, U-8: an attempt
with nothing pending, shut down repeatedly, would back off or pause. Notice:
`explicit-recovery.ts` check 6 timing; growing retry counts. Not observed by a
check: that such a retry is not counted against the policy (no check
exhausts it).

### pi (`@earendil-works/pi-durable`, read at 1.7.0; `peerDependencies` allows `~1.7.0`)

**A-15.** A submission whose request id the conversation already holds returns
the stored submission without writing. Breaks: T-12: a retry submits the
message a second time. Notice: `pi.test.ts` "answers a retried attempt of the
same request without submitting the message again". Read:
`@earendil-works/pi-durable@1.7.0` `dist/harness/submissions.js`
`admitSubmission`.

**A-16.** A tool call cut off in its `execute` phase runs again under the same
call id only if the stored and the current tool both say `replay: 'safe'`;
otherwise it ends with an "interrupted" error result and the run continues.
Breaks: T-14, U-3. Notice: `pi.test.ts` "runs again a tool call of the `tools`
option a crash cut off, under the same call id". Read:
`@earendil-works/pi-durable@1.7.0` `dist/harness/tool.js` `ToolTask`.

**A-17.** `Harness.open` counts a restart of every task it finds running
(`restartLimit`, default 5, ends a task cut off that often) but runs none: pi's
scheduler opens paused, and runs them once something resumes it (a submit, a
wait, an abort, a signal). A read-only Harness resumes nothing. A tool the
registry lacks when a cut-off call runs again is not run: the call ends with
"Tool <name> was interrupted and may have partially run". `Harness.open` does
not reach a left run's next model request before `abortLeft`'s abort is
committed. Read in pi, not tested: `abortLeft`'s abort resumes the scheduler
too, so where another invocation left a run, a cut-off call of this
invocation's may already run inside `harness()`. Breaks: T-12, T-16, T-17,
U-3. Notice: `pi-rules.test.ts` T-17 and A-17 tests. Read: `@earendil-works/pi-durable@1.7.0`
`dist/harness/scheduler.js` `restarts`; `@earendil-works/pi-durable@1.7.0`
`dist/harness/agent.js` `DEFAULT_RESTART_LIMIT`.

**A-18.** pi charges a model request cut off by a restart as a failed attempt of
`settings.retry` (default 3 retries from a base delay of 2 s), as it does a
retryable model error, and ends the run unanswered once the policy gives up.
Breaks: T-13, T-15. Notice: `pi-rules.test.ts` T-13 tests. Read:
`@earendil-works/pi-durable@1.7.0` `dist/harness/generation.js` `interrupted`;
`@earendil-works/pi-durable@1.7.0` `dist/harness/agent.js`
`DEFAULT_RETRY_POLICY`.

**A-19.** pi stores the input before the run's first model request, stores an
aborted response as the run's failure instead of retrying it, and keeps the
cancelled user message in the context of the next run. Breaks: T-12, C-1,
C-10. Notice: `stop.test.ts` (`users: 2` in the next request).

**A-20.** pi waits for a tool's `execute` to settle before it ends a run that
was stopped, and passes `context.abortSignal` to the tool. Breaks: C-4. Notice:
`tools.test.ts` "pi: the tool runs to its end, and the turn then ends with the
CancelledError".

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
(`awaitHandlers`) before the work; and the graph keeps the message whose id is
the request id in `messages` for the whole run. Breaks: U-4, U-7, T-21 (a retry
starts a second run of the message). Notice: `tools.test.ts` "is kept alive
when a node invokes it, and not when its function is called directly".

### Across frameworks, and model providers

**A-25.** pi reads the answer through its storage after the run ends, through
`ctx.db`, so a cancellation owed after the answer was stored is taken there
(C-9). LangGraph's `ask` makes no `ctx.db` call after its run, and OpenCode
none on its database after `ask` returns, the host's close included: a
cancellation owed then is not taken. Breaks: C-9 per framework. Notice: the
C-9 tests of `pi-rules.test.ts`, `langgraph-rules.test.ts` and
`opencode.test.ts`.

**A-26.** A model provider rejects a request whose history holds a tool call
with no answer before the next user message, and accepts answers appended out
of position (T-26). Breaks: T-26 (the answers are rejected) or makes it
unnecessary. Notice: a 400 from a provider on the message after a cut-off turn
(`real-model.ts`, run by hand with a provider's key).

### OpenCode (`@opencode/*` read at 2.2.7, pinned exactly)

**A-27.** OpenCode keeps the interrupted turn's user message in the session,
once a turn took the prompt up, with the part of the reply that streamed
before the interrupt, and the next turn's model request holds them; a prompt
not taken up stays queued and is asked first, alone, by the next turn
(C-3). Breaks: C-3, C-10. Notice: `stop.test.ts` "OpenCode,
cancelled during a model request".

**A-28.** OpenCode's boot sweep (`SessionRestart`, `maxAttempts: Infinity`
here, 10 by OpenCode's default) adds the synthetic message "The server
restarted while you were working…", fails the turn's running tool calls, and
starts a new step; host close interrupts with reason `shutdown`, which leaves
the turn claimed. Breaks: T-28, T-32, C-8. Notice: `opencode-db.test.ts` "b:
resumes a crashed turn". Read: `@opencode/core@2.2.7`
`dist/session/execution/restart.js` `CONTINUE_AFTER_SERVER_RESTART`.

**A-29.** `session.interrupt` stores the turn as interrupted (idle outcome
`interrupted`) and cancels a streaming response; a failed turn ends idle with
outcome `failed`; OpenCode's message list in order `asc` puts a prompt before
its turn's replies and idle marker, also for a message id this package makes.
Breaks: C-3, T-30, T-33. Notice: `stop.test.ts` OpenCode rows; a turn's answer
read from the wrong turn.

**A-30.** A prompt queued (`delivery: 'queue'`) while a resumed turn drains
joins the turn's next model request when it is stored before that request
loads its context, as it is when a boot resumes the turn and the next prompt
follows at once; one that arrives after that request is out starts after the
turn's last step, in the same drain. Breaks: T-34. Notice:
`opencode-db.test.ts` "d (queue), as observed"; `turns.ts` check 17.

**A-31.** OpenCode 2.2.7 makes a model request with no abort signal of its own,
and through the `fetch` server option; a provider configured with a `fetch` of
its own bypasses it. Breaks: C-3, T-36 (a request not yet streaming would run
on after the host closed). Notice: `stop.test.ts` "before the response starts".

### Authors and model providers

**A-32.** The author builds a tool's idempotency key from `ctx.request.id` and
the tool call's id, declares pi tools `replay: 'safe'` where running again is
safe, compiles the LangGraph app with the checkpointer it is given, installs
pi tools and OpenCode plugins before the first `ask` or `harness()`/`host()`,
selects pi extensions by name only with `withPi.tools` among them, does not
remove the request's message from a LangGraph state mid-run, and names its own
tables other than `restate_pi_*` and `restate_langgraph_*` and its own
databases other than `opencode`. A table of the author's in the database
`opencode` makes OpenCode's boot fail with a plain `Error` ("Database is not
empty and has no session table"), which Restate retries without end; the
author's table is left as it was. Breaks: T-9, T-14, T-17, T-21, T-27, U-2,
U-3. Notice: a callee invoked twice; a tool call answered as interrupted; a
message asked twice; an OpenCode boot failing on every attempt.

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
had committed). OpenCode: only when the rejected statement is the boot's own
first does the boot fail (C-8). In the runs of its test, a cancellation that
arrived while the boot's migration ran went to a statement of OpenCode's
background work (a query of its `project` table), whose failure OpenCode
ignored: the boot completed, and `stoppedBy` opened already aborted (C-3);
the test asserts only what both paths share (the invocation ends with
`CancelledError`, the model is not asked, the session holds no user
message). Breaks: C-11 (a turn would
wait until a shutdown, or a scope kept open would hold the process). Notice:
the A-38 tests of `pi-rules.test.ts`, `langgraph-rules.test.ts` and
`opencode.test.ts`.

**A-39.** LangGraph's `recursionLimit` (25 unless the config sets one) ends a
run that keeps stepping with `GraphRecursionError`, which T-24 makes terminal.
Breaks: T-24 (a run that loops would be retried by Restate, asking the model
each time). Notice: `langgraph.test.ts` "ends a run LangGraph's runtime fails
as a retry would again"; the default is a test's constant.

**A-40.** OpenCode's `session.wait` returns once the session has nothing
running, or soon enough that `answerOf`'s 20 ms poll does not spin; the listed
messages include the turn's idle marker by then. Breaks: T-30 (a busy loop, or a
missed end). Notice: CPU use during a long OpenCode turn; the A-40 tests of
`opencode.test.ts`.

**A-41.** Every method of pi-ai's `Models` takes its options as the third
argument, where `keptModels` puts the stop signal (`OPTIONS = 2`). Breaks: C-1,
U-7 (a request not kept alive, or not stopped, or an argument overwritten).
Notice: `stop.test.ts` pi rows; `slow.test.ts`.

**A-42.** State a lazy read returns is durable (the sessions README lists it
among the assumptions to confirm with the runtime). Breaks: S-2 (a retry could
find a commit later lost). Notice: no check; the crash tests kill processes,
not machines.

**A-43.** OpenCode stores the prompt (its user message, under the given id)
when a turn takes it up, before that turn's first model request. Until then
the prompt is queued and is not a message of the session (`message.get` fails
with `MessageNotFoundError`): a retry after a crash in that gap prompts again,
and OpenCode stores one copy and asks the model once. Breaks: T-29, T-32 (a
crash between them would leave a turn whose message a retry does not find).
Notice: a message asked twice after a crash.

**A-44.** Restate answers the database's state reads and acks promptly while
the attempt runs, so a cancellation that waits for a `ctx.db` call under way
(S-20) is delivered soon after. Breaks: S-20 (a cancellation held back for as
long as a wait lasts). Notice: a cancelled invocation slow to end during a
commit.

**A-45.** Two calls of the same handler with the same idempotency key, made
through one keyed client, reach one invocation, as A-9 implies. Breaks: S-29.
Notice: a client reused for two different calls returning the first's result.

### What OpenCode takes from the machine

**A-46.** OpenCode, booted as `openOpenCode` boots it with `machine: true`,
puts what it finds on the machine into the system prompt of its model
requests: the skills (`SKILL.md`) in `~/.claude/skills`, `~/.agents/skills`
and its config directory's `skills`, and in `.claude/skills`,
`.agents/skills` and `.opencode/skills` of the working directory and its
parents; the `AGENTS.md` of its config directory, and those from the working
directory up to the home (or the project's root); and the instruction files
an `opencode.json` there names; and, in an environment block, the working
directory's path, its root, whether it is a git repository, the platform and
OpenCode's temporary directory. It reads no `CLAUDE.md`. Its config directory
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
`AGENTS.md`, and finds no relative path a config's `instructions` name; the
environment block is the source keyed `core/environment` of
`InstructionBuiltIns`, beside the date's. The server options cannot do it:
they take `config.project` and `config.claude`, not `global` or `system`.
The embedded host applies `openOpenCode`'s replacements after the server's own
(`makeRoutes`), and the last replacement of a node wins (`LayerNode.compile`).
Breaks: T-38 (a deployment's machine would change its agents' instructions,
and its paths would be sent to the provider). Notice: a model following
instructions nobody gave it. Read: `@opencode/core@2.2.7`
`dist/chunks/skill-59t7prs1.js` (its `src/config/discovery.ts`) `discover3`,
`dist/chunks/skill-qpwcdkdj.js` (`src/config.ts`) `configured7`,
`dist/chunks/skill-gq4kcekm.js` (`src/config/plugin/compatibility.ts`),
`dist/chunks/skill-yk24hp8e.js` (`src/config/plugin/skill.ts`),
`dist/chunks/skill-gwy1vyex.js` (`src/config/plugin/instruction.ts`),
`dist/chunks/skill-md3zabxq.js` (`src/instruction-discovery.ts`),
`dist/chunks/skill-fsj649ft.js` (`src/instructions/builtins.ts`);
`@opencode/server@2.2.7` `dist/chunks/process-xjbee3xk.js` `makeRoutes`;
`@opencode/util@2.2.7` `dist/effect/layer-node.js` `compile`.

**A-47.** OpenCode's boot, as `openOpenCode` boots it, reads and writes the
machine beyond the key's database too: it makes its directories
(`$XDG_DATA_HOME/opencode` and its `log`, `$XDG_CONFIG_HOME/opencode`,
`$XDG_STATE_HOME/opencode`, `$XDG_CACHE_HOME/opencode/bin`, `$TMPDIR/opencode`;
under the home where the XDG variables are unset), and it stores the working
directory with the session, as its location. Its import of an OpenCode
command line's logins (the migration
`20260805200742_import_legacy_credentials`, run on a database's first boot,
and on a later one where it has not run) reads `auth.json` in the data
directory of the `Global` service the database layer is given, and copies its
credentials into the table `credential`; it is the only migration that reads
`Global`. `openOpenCode` gives that layer a `Global` of its own, by OpenCode's
key `@opencode/Global` (`@opencode/util` is not a dependency of this
package), whose directories are a path holding a NUL, which Node's file
system calls refuse before they reach the disk: the import reads nothing and
stores nothing, `machine` or not (T-38). A wrong key would not fail the boot
(the layer would get the app's own `Global`); the test's credential row would
come back. Read, not tested: OpenCode's Amazon Bedrock and Google Vertex
provider plugins, which are among its internal plugins, read when they start
`~/.aws/config` and `~/.aws/credentials`
(for profile names) and gcloud's configurations and
`application_default_credentials.json` (for projects and regions), as the
options of a login form, which OpenCode keeps in memory; no seam stops these
reads but removing the two plugins, which also removes those providers' setup
from the environment. It takes a provider's key from the environment variable
models.dev names for it (such as `OPENAI_API_KEY`), and replaces `{env:NAME}`
in the config with that variable. Breaks: T-38 (a deployment would store its
machine's OpenCode logins in every key's state). Notice: rows in
`credential`; OpenCode's directories under the home. Read:
`@opencode/util@2.2.7` `dist/global.js` `acquire`, `dist/global-roots.js`;
`@opencode/core@2.2.7` `dist/chunks/skill-zz5vv3aq.js`
`importLegacyCredentials2`, `dist/chunks/skill-zy49vnz2.js`
(`src/database/migration.ts`) `apply3`, `dist/chunks/skill-hgmkpkcx.js`
(`src/database/database.ts`) `layerFromClient2`,
`dist/chunks/skill-1n336mze.js` (`src/plugin/provider/amazon-bedrock.ts`),
`dist/chunks/skill-m3wtee5d.js` (`src/plugin/provider/google-vertex.ts`).

## 7. Known limits and open decisions

| Rule             | What happens today                                                                                                                                                                                                         | Alternative                                                                                                                                                                               |
| ---------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| S-24, C-7        | A cancellation after a suspension ends the turn, but the call the invocation was suspended on is not cancelled and runs to its end.                                                                                        | Record the calls in flight (their invocation ids) in the database, and cancel them in the next attempt.                                                                                   |
| S-18             | A call the handler does not await takes the cancellation (its result rejects), so the next `ctx.db` call is not failed and a handler that returns answers.                                                                 | Count only awaited results as delivery, or always owe the cancellation to the next call.                                                                                                  |
| T-24, T-15, T-33 | LangGraph retries a failed model request through Restate (a retryable error), where pi and OpenCode end the turn with a `TerminalError`.                                                                                   | Make LangGraph's model failures terminal after its own retries, or make pi's and OpenCode's retryable.                                                                                    |
| T-34, C-8        | OpenCode resumes a turn left by an invocation that was never retried, and the next message joins it.                                                                                                                       | Interrupt claimed turns of other requests before prompting, as pi's `abortLeft` does.                                                                                                     |
| T-26             | LangGraph's `ask` answers open tool calls with a synthetic error message, appended out of position for calls before the last message.                                                                                      | Remove the unanswered calls, or insert each answer after its call.                                                                                                                        |
| T-21             | LangGraph finds its retry by the message's id in the thread; a graph that removes the message asks it again.                                                                                                               | Record the request id outside the messages channel (checkpoint metadata or a table).                                                                                                      |
| S-14             | A database call on a connection the attempt's end closed fails with a plain `Error`, not `AttemptShutDown`.                                                                                                                | Map a call on a session closed by the attempt's end to `AttemptShutDown`.                                                                                                                 |
| U-6              | `ctx.suspendable` has no effect in an OpenCode tool.                                                                                                                                                                       | None while OpenCode cannot pick up a suspended tool call.                                                                                                                                 |
| S-34             | `SqlError` is not exported, so `cause instanceof SqlError` is not possible.                                                                                                                                                | Export it.                                                                                                                                                                                |
| T-13             | A pi model request cut off four times (crashes or attempt ends), or failed and cut off four times in all, ends the turn with a `TerminalError`, though `restartLimit` is `Infinity`; the turn is never answered.           | Raise `settings.retry.maxRetries` in `kept`, or count cut-offs apart from model errors.                                                                                                   |
| T-6              | `messages()` writes the framework's tables on a key where they are missing or behind.                                                                                                                                      | Read without migrating, returning `[]` when the tables are missing.                                                                                                                       |
| T-4              | Use after the closure ended is a plain `Error`, which Restate retries.                                                                                                                                                     | A `TerminalError`.                                                                                                                                                                        |
| S-12             | After a handler's end is written, the stop signal and `attemptCompletedSignal` abort with `AttemptShutDown`, which names a shutdown.                                                                                       | A reason that names the attempt's normal end.                                                                                                                                             |
| S-31, S-32       | A delayed `tx.send` made again after a crash waits for what remains of its delay counted from the body's end; the send its commit made counts from the commit.                                                             | Store the due time at the commit.                                                                                                                                                         |
| T-37             | A LangGraph view whose session was reopened lacks the checkpointer's tables on a key whose stored database has none.                                                                                                       | Forget the saver's ensured schema when the session it ran on ends.                                                                                                                        |
| S-37             | A `ctx.db` call from work started before a transaction, which its body awaits, deadlocks instead of being refused.                                                                                                         | Track the calls queued before the transaction, and refuse an await of one inside the body.                                                                                                |
| C-3, C-10, A-43  | A cancellation after an OpenCode prompt was submitted and before OpenCode took it up leaves the prompt queued: the next invocation's turn asks the model the cancelled message first, alone.                               | Remove the queued prompt at the interrupt.                                                                                                                                                |
| T-34             | The tools of an OpenCode turn left by another invocation run under the next invocation's `ctx`: their idempotency keys carry the next request id, so a call the left turn made is made again under a new key.              | Interrupt claimed turns of other requests before prompting (the T-34, C-8 row).                                                                                                           |
| A-32             | A table of the author's in the database `opencode` makes every boot fail with a plain `Error`, which Restate retries without end.                                                                                          | Make that refusal a `TerminalError`.                                                                                                                                                      |
| A-13, C-8        | A cancellation of an invocation that waits for its retry takes effect only when the retry is due.                                                                                                                          | Restate's to change; keep retry delays short.                                                                                                                                             |
| A-47, T-38       | OpenCode's boot still reads the machine's AWS and gcloud configuration and credential files (its Bedrock and Vertex plugins, for a login form kept in memory), and stores the working directory as the session's location. | Remove the two plugins (a plugin `remove` operation of a plugin source of `openOpenCode`'s own), losing those providers' setup from the environment; a location of the integration's own. |

### Rules this document states inexactly

These rules are stated more strongly than the code behaves, or their tests would not notice if they were false; each is listed with what holds.

| Rule | What the rule says                                                                                        | What holds instead                                                                                                                                                                                                                                                                                                          |
| ---- | --------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| C-3  | The wait ends when `answerOf` sees the turn's idle marker, and the invocation ends with `CancelledError`. | A cancellation that arrives after the turn went idle `succeeded`, while `stoppedBy`'s scope is still open, is delivered and interrupts, but `answerOf` then reads `succeeded` and returns the reply: the invocation answers with it. No rule covers this window (C-9 has no scope open).                                    |
| T-18 | Without a writing Harness, `messages()` opens a read-only Harness.                                        | A failed open of `harness()` is kept for the rest of the closure: a later `harness()`, `ask` or `messages()` rejects with the first error and opens nothing.                                                                                                                                                                |
| T-35 | Without a writing host, `messages()` boots a host with `restart: 'none'`.                                 | A failed boot of `host()` is kept for the rest of the closure: a later `host()`, `ask` or `messages()` rejects with the first error and boots nothing.                                                                                                                                                                      |
| U-1  | A model request's scope (`openScope`) is not paused by anything.                                          | Only the streaming requests (`stream`, `streamSimple`, `streamDeferred`) open an `openScope`. `complete`, `completeSimple`, `fetchDeferred`, `generateImages` and `classify` run in `ctx.stoppable` (`cancelDeferred` in `ctx.working`), a scope of the async context, so a `ctx.suspendable` inside the request pauses it. |
| T-4  | After the closure has settled, `ask`, `messages`, `harness` and `host` reject with a plain `Error`.       | `ended` is set only when the factory resumes after the closure's promise, so a call made in a microtask as the closure returns is not refused. In pi such an `ask` opens the Harness after the closure settled and fails with pi's "Session is closed".                                                                     |
| C-6  | The callee's invocation is cancelled before the function's end is written.                                | The driver issues the cancellations before it writes the end, but no test tells that order from the other (S-23).                                                                                                                                                                                                           |
| T-24 | Any error but the three LangGraph errors, a failed model request included, is retryable.                  | A `TerminalError` thrown in the closure stays terminal (`terminalOf(error) ?? error`). Once a cancellation was delivered, any error ends the invocation with `CancelledError` (S-22).                                                                                                                                       |
| T-26 | Each tool call of any AI message that no `ToolMessage` answers gets an error answer.                      | A tool call without an `id` gets none: `answersToOpenCalls` skips it.                                                                                                                                                                                                                                                       |
| C-1  | pi stores the aborted response as the run's failure.                                                      | pi does so (A-19), but no test observes the stored failure: the tests see the request aborted, the invocation cancelled and the history without a reply.                                                                                                                                                                    |
| S-5  | The addon opens a view's session as a reader, which refuses a write too; either alone refuses it.         | Only `PRAGMA query_only = 1` refuses a writing statement: a session the addon opens as a reader, without the PRAGMA, takes the write and reads it back. What the reader changes is the view's store, which refuses to store a write (`refusedWrite`; on the VM, "a view writes no state").                                  |

**Rules whose tests are weaker than the rule.** Each line names a change of the source that makes the rule false and that the rule's tests do not notice.

| Rule                     | Change the tests do not notice                                                                                                                                           |
| ------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| C-1, C-2, C-5, C-6, C-11 | In pi and LangGraph, `openScope` opening a scope that is not stoppable, so a cancellation is owed instead of delivered to the request's or tool's scope.                 |
| C-5                      | `KeepRunAlive.handleToolError` doing nothing, so a tool's scope is released only at the closure's end: the tests count open scopes after `releaseAll`.                   |
| C-6                      | Removing `cancelPreviousCalls` from `AttemptDriver.cancelled`: the ai unit tests' host cancels no callee (the S-18 and S-23 tests notice it).                            |
| T-3                      | pi setting `asked` only after `await harness()`: no test makes two concurrent `ask`s, and no pi test asks again after a first `ask` that failed.                         |
| T-9                      | OpenCode replacing `-` in the message id too (`/[^\w]/g`): no tested request id contains `-`.                                                                            |
| T-10                     | Dropping `?? Infinity` for `settings` given as a function: no test reads that form's restart limit (nor do U-3's and T-13's).                                            |
| U-7                      | Removing `streamDeferred`, `fetchDeferred`, `generateImages` or `classify` from `keptModels`' sets: no test makes those requests (the A-41 test only lists the methods). |
| S-26                     | Dropping `scope.stop === this` from `Stop.#enclosing`, so a `ctx.suspendable` pauses an enclosing scope of another attempt.                                              |

## 8. Where each rule is tested

The table below is generated, not written: `packages/ai/test/semantics.test.ts`
makes it from the ids this document defines and the tags of the tests. A tag
is an id in square brackets at the start of a unit test's title in
`packages/sessions/test` or `packages/ai/test` (several as `[S-3][T-1]`), or
of a check's label in `packages/e2e/*.ts` (as `[S-3, T-1]`; `|` and `/` also
separate ids). The test fails when a tag names an id this document does not
define; when an id has neither a unit test nor a `not unit-testable` reason
below, or neither a real-server check nor a `no real-server check` reason
below (every id needs both, or a reason: S and A ids too); when a reason
stands beside a test of its kind; and when the table differs from the one it
makes. After changing a tag or a reason, refresh the table with
`UPDATE_SEMANTICS=1 pnpm --filter @restatedev/ai exec vitest run test/semantics.test.ts`.

- A tag on a unit test means that at least one change of the source that
  makes the rule false fails the tests of its rule. It does not show that
  every such change would:
  [section 7](#rules-this-document-states-inexactly) lists the rules where one
  is known not to. A tag on a real-server check means its assertions were read
  against the rule, since Restate cannot be mutated. A clause no test can show
  is written as such in the rule itself.
- Unit tests are named by their path under `packages/`. The ai tests run
  attempts without the VM (`packages/ai/test/attempt.ts` over
  `packages/sessions/test/support.ts`), and their host cancels no callee.
- Real-server checks are files of `packages/e2e`: `turns.ts`,
  `explicit-recovery.ts`, `concurrency.ts` and `crash.ts` run in CI;
  `real-model.ts` needs a model provider's key and is run by hand. A check's
  label prints when it runs; `crash.ts`'s are its assertions' messages.

Reasons, one line each (`- <ids>: not unit-testable: <reason>` or
`- <ids>: no real-server check: <reason>`), which the table repeats:

- A-13: not unit-testable: when Restate starts the next attempt after a cancellation is Restate's, and no unit test has Restate; the repository's side, a retry that starts with the cancellation owed, is S-21's.
- A-26: not unit-testable: what a model provider accepts; only a real provider shows it (`real-model.ts`).
- A-37: not unit-testable: Restate's per-key queue; the repository's side, registering handlers as exclusive, is S-4's.
- S-5, S-12, S-13, S-14, S-17, S-35: no real-server check: decided in the process by the driver and the session over the shared-core VM; the unit tests run that VM and play Restate's side of its wire, so what Restate would get is read there, and Restate decides nothing of it.
- S-26: no real-server check: which scopes a `ctx.suspendable` pauses is the keep-alive count, in the process; its effect on Restate, a suspension, is S-25's, checked by `turns.ts` check 5.
- S-38: no real-server check: Restate 1.8 negotiates V7 or V8 with this SDK (A-10), so no real server here offers a protocol below V7; the 400 of input that cannot be deserialized is the SDK's, unit-tested on the wire.
- T-1, T-3, T-4, T-5, T-9, T-10, T-17, T-18, T-19, T-20, T-27, T-31, T-35: no real-server check: decided in the process by the integration over its framework, with no message to or from Restate of its own; the unit tests run the same code and the framework itself.
- T-37: no real-server check: needs a view's session retired by a storage error, which a real server cannot be made to give a view on purpose; the unit test makes one by hand.
- C-9, A-25: no real-server check: not written yet. pi's read inside `ask` follows the stored answer by a few microtasks, a window only the unit tests hold open; but a closure that waits after `ask` returns, with no scope open, holds the window open up to the inactivity timeout, so a check can be written.
- C-11, A-38: no real-server check: not written yet. The unit tests hold the mid-turn window with no scope open (between a model request and a tool, or while a step is stored) with a held acknowledgement; a LangGraph node that is neither a model nor a tool, and that waits, holds it open on a real server, so a check can be written.
- A-44: no real-server check: needs a cancellation that arrives while a `ctx.db` call waits on Restate, a window a real-server check cannot hit on purpose; the unit tests play Restate's acks by hand.
- U-8: no real-server check: what is pi's (the park closes the scope, the commit after it, the reopen) is in the process and unit-tested; what is Restate's (the shutdown after the inactivity timeout, the next attempt at once) is S-11's and A-14's, checked by `explicit-recovery.ts` check 6.
- A-15, A-18, A-21, A-24, A-33, A-34, A-39, A-40, A-43: no real-server check: a framework's own behaviour in the process, at the version this document names; Restate takes no part, and the unit tests run the framework itself.
- A-46, A-47, T-38: no real-server check: what OpenCode reads and writes on the machine is the process's, not Restate's, and what reaches the key's database is decided in the process; the unit test gives OpenCode a home, working directory and XDG directories of its own and reads the model's request and the database after, which a real-server check would only repeat.
- A-42: no real-server check: needs a machine failure (state Restate acked, lost with its machine); the crash suites kill processes, not machines.

<!-- prettier-ignore -->
| Id | Unit tests | Real-server checks | Not unit-testable | No real-server check |
| --- | --- | --- | --- | --- |
| S-1 | `sessions/test/semantics.test.ts` "a retry runs the function from its first line, with a new context, database and stop signal" | `concurrency.ts` "a retried attempt starts over, and reads what the one before committed"; `explicit-recovery.ts` "work outside working past the inactivity timeout is cut off, and the next attempt starts at once" |  |  |
| S-2 | `sessions/test/semantics.test.ts` "a retry finds what earlier attempts committed, and gets none of their calls’ results: it makes the call again" | `concurrency.ts` "a retried attempt starts over, and reads what the one before committed"; `crash.ts` "the bank neither made nor lost money"; `explicit-recovery.ts` "work outside working past the inactivity timeout is cut off, and the next attempt starts at once" |  |  |
| S-3 | `sessions/test/driver.test.ts` "the request names its target, and its signal aborts when the attempt ends"; `sessions/test/semantics.test.ts` "ctx.request.id is the start message’s invocation id, unchanged, on every attempt (this side)" | `turns.ts` "a model request longer than the inactivity timeout is answered by the first attempt (counted by its ctx.request.id), asked once" |  |  |
| S-4 | `sessions/test/semantics.test.ts` "a handler is registered as an exclusive handler of a virtual object, a view as a shared one (this side)" | `crash.ts` ": available …, sold …"; `turns.ts` "a second message sent while a turn runs is answered after it; the history holds both turns in order"; `turns.ts` "a history read while a turn runs answers at once (a view), without the running turn's answer"; `turns.ts` "a history read while a turn runs answers after the turn (a handler), with its answer" |  |  |
| S-5 | `sessions/test/reader.test.ts` "refuses a write, which no attempt would keep"; `sessions/test/schema.test.ts` "reads a key never written as empty tables, in a shared handler, storing nothing"; `sessions/test/semantics.test.ts` "a view on a key never written reads the empty tables its schema makes, and stores nothing; a write through it fails with a TerminalError"; `sessions/test/session-object.test.ts` "a context has the key, the request, the database, calls, cancel, working and suspendable; a view no sends or working, and reads only"; `sessions/test/session-object.test.ts` "a view's write fails, rather than vanish" |  |  | decided in the process by the driver and the session over the shared-core VM; the unit tests run that VM and play Restate's side of its wire, so what Restate would get is read there, and Restate decides nothing of it. |
| S-6 | `sessions/test/semantics.test.ts` "the object preloads the database head alone, and reads every other key lazily (this side)"; `sessions/test/semantics.test.ts` "a view reads the head its invocation started with, not one the handlers committed since (this side)"; `sessions/test/semantics.test.ts` "a view that reads after the handlers checkpointed past its head fails with "is gone", a storage error, retried" | `concurrency.ts` "a view reads the database as of its start: a commit made before its first read is not in it"; `crash.ts` ", read …: available …, out …"; `crash.ts` ": a view's two reads" |  |  |
| S-7 | `sessions/test/semantics.test.ts` "an exclusive attempt opens its database as it starts; a view, and a database from database(), only on their first call"; `sessions/test/session-object.test.ts` "sends a crash left unmade go out as the next attempt starts, though it uses no database" | `crash.ts` "each transfer on both keys or neither" |  |  |
| S-8 | `sessions/test/driver.test.ts` "heartbeats only inside working, whatever the attempt waits for"; `sessions/test/driver.test.ts` "closes a working scope whose work throws"; `sessions/test/semantics.test.ts` "the keep-alive count holds a database call that waits on Restate, and not one the session answers at once"; `sessions/test/stop.test.ts` "count while open, and tell the first one opening"; `sessions/test/suspendable.test.ts` "stops none of the scopes opened inside it: a call of the database there heartbeats while it waits on Restate" | `explicit-recovery.ts` "work in working past the inactivity timeout answers in one attempt: the heartbeat kept it alive"; `explicit-recovery.ts` "work in working beside an outstanding call answers in one attempt"; `turns.ts` "a model request longer than the inactivity timeout is answered by the first attempt (counted by its ctx.request.id), asked once"; `turns.ts` "a tool's own work longer than the inactivity timeout runs once, in one attempt" |  |  |
| S-9 | `sessions/test/driver.test.ts` "heartbeats only inside working, whatever the attempt waits for"; `sessions/test/driver.test.ts` "beats once the attempt was silent for an interval, though an earlier scope armed the timer, and never twice as long"; `sessions/test/driver.test.ts` "reads the heartbeat interval once, as the attempt starts"; `sessions/test/driver.test.ts` "beats after 20 s by default, also for a RESTATE_SESSIONS_HEARTBEAT that is no positive number, and twice that is under Restate’s default inactivity timeout"; `sessions/test/driver.test.ts` "opens a working scope right after writing without a heartbeat of its own" | `explicit-recovery.ts` "work in working past the inactivity timeout answers in one attempt: the heartbeat kept it alive"; `explicit-recovery.ts` "work in working beside an outstanding call answers in one attempt"; `turns.ts` "a model request longer than the inactivity timeout is answered by the first attempt (counted by its ctx.request.id), asked once" |  |  |
| S-10 | `sessions/test/driver.test.ts` "heartbeats only inside working, whatever the attempt waits for" | `explicit-recovery.ts` "work outside working past the inactivity timeout is cut off, and the next attempt starts at once"; `turns.ts` "without the keep-alive (NO_KEEPALIVE), the same request is cut off and made again" |  |  |
| S-11 | `sessions/test/semantics.test.ts` "shut down with no completion pending, the attempt writes an error with retry delay 0, and nothing more (this side)"; `sessions/test/shutdown-cancel.test.ts` "suspends on the cancel signal too, while no cancellation has come"; `sessions/test/shutdown-cancel.test.ts` "suspends on the call alone once a cancellation came: waiting on it would resume at once" | `concurrency.ts` "a suspension resumes on the first of two pending operations"; `concurrency.ts` "Restate suspended no invocation on its cancel signal alone"; `explicit-recovery.ts` "work outside working past the inactivity timeout is cut off, and the next attempt starts at once"; `explicit-recovery.ts` "a wait on a call outside working suspends, and the next attempt starts when the call answers"; `turns.ts` "without the keep-alive (NO_KEEPALIVE), the same request is cut off and made again"; `turns.ts` "Restate suspended no invocation on its cancel signal alone" |  |  |
| S-12 | `sessions/test/driver.test.ts` "the attempt Restate shuts down rejects everything still waiting"; `sessions/test/driver.test.ts` "the request names its target, and its signal aborts when the attempt ends"; `sessions/test/driver.test.ts` "a failed attempt writes an error and ends no invocation"; `sessions/test/handler.test.ts` "a handler that starts a call and returns leaves no unhandled rejection"; `sessions/test/semantics.test.ts` "at a shutdown the stop signal aborts before the request’s signal, all with the one error, and the response ends while the function still runs (this side)"; `sessions/test/semantics.test.ts` "after a retryable error was written, the stop signal and the request’s signal abort with AttemptFailed"; `sessions/test/semantics.test.ts` "after the function’s value was written, the stop signal and the request’s signal abort with AttemptShutDown"; `sessions/test/working-signal.test.ts` "aborts with the attempt’s end when Restate shuts the attempt down: nothing more is stored, nothing is answered" |  |  | decided in the process by the driver and the session over the shared-core VM; the unit tests run that VM and play Restate's side of its wire, so what Restate would get is read there, and Restate decides nothing of it. |
| S-13 | `sessions/test/semantics.test.ts` "after the attempt’s end, ctx.send and ctx.cancel are dropped without an error, ctx.rpc rejects, and the return value writes nothing" |  |  | decided in the process by the driver and the session over the shared-core VM; the unit tests run that VM and play Restate's side of its wire, so what Restate would get is read there, and Restate decides nothing of it. |
| S-14 | `sessions/test/handler.test.ts` "a read the attempt’s end fails as the session opens fails with AttemptShutDown"; `sessions/test/handler.test.ts` "a read the attempt’s end fails in a statement fails with AttemptShutDown"; `sessions/test/handler.test.ts` "a database opened after the attempt’s end fails with AttemptShutDown"; `sessions/test/semantics.test.ts` "after the attempt’s end, the first call on its open session fails with a plain Error, and the next with AttemptShutDown"; `sessions/test/transaction-cancel.test.ts` "4b: the commit's wait fails with AttemptShutDown, as a call's await does" |  |  | decided in the process by the driver and the session over the shared-core VM; the unit tests run that VM and play Restate's side of its wire, so what Restate would get is read there, and Restate decides nothing of it. |
| S-15 | `sessions/test/stop.test.ts` "opened after the attempt’s end, has its signal aborted already, with the end"; `sessions/test/stop.test.ts` "a stoppable one takes the cancellation, and its signal aborts only while it is open"; `sessions/test/stop.test.ts` "the stop signal aborts once: after a cancellation the attempt’s end leaves its reason; ctx.stoppable hands that signal, which aborts after its function settled, where a released scope’s signal does not"; `sessions/test/working-signal.test.ts` "aborts at a cancellation; a stop is stored, and the failing handler ends as cancelled"; `sessions/test/working-signal.test.ts` "is aborted already for work that starts while a cancellation is owed: a retry of a cancelled invocation"; `sessions/test/working-signal.test.ts` "aborts with the attempt’s end when Restate shuts the attempt down: nothing more is stored, nothing is answered" | `turns.ts` "cancelled during a tool's own work: the work stopped, ends cancelled at once" |  |  |
| S-16 | `sessions/test/driver.test.ts` "takes the cancel signal in at a tick, and nothing suspends on it"; `sessions/test/driver.test.ts` "takes one cancellation per attempt: a call made after it was delivered is neither failed nor cancelled at later ticks"; `sessions/test/handler.test.ts` "a retry of a cancelled invocation fails its first call, and works after it" | `concurrency.ts` "a cancellation reaches every pending operation" |  |  |
| S-17 | `sessions/test/driver.test.ts` "an explicit cancellation only aborts the stop signal, leaving the handler to stop its own work"; `sessions/test/working-signal.test.ts` "with explicitCancellation, aborts at a cancellation and does nothing else: the writes land, the handler’s end is its own"; `sessions/test/working-signal.test.ts` "with explicitCancellation, carries nothing to the next call: a write after keep-alive work lands"; `sessions/test/working-signal.test.ts` "with explicitCancellation, fails no await and cancels no call: a call in flight answers" |  |  | decided in the process by the driver and the session over the shared-core VM; the unit tests run that VM and play Restate's side of its wire, so what Restate would get is read there, and Restate decides nothing of it. |
| S-18 | `sessions/test/driver.test.ts` "an implicit cancellation fails what waits on Restate, and cancels the calls in flight"; `sessions/test/driver.test.ts` "cancels a call whose invocation id arrives only after the cancellation: the id still settles, the result rejects"; `sessions/test/stop.test.ts` "a stoppable one takes the cancellation, and its signal aborts only while it is open"; `sessions/test/stop.test.ts` "a stoppable one a suspendable paused still takes the cancellation: delivered, not owed"; `sessions/test/working-signal.test.ts` "aborts at a cancellation; a stop is stored, and the failing handler ends as cancelled"; `sessions/test/working-signal.test.ts` "lets a handler that answers once it stopped answer: the cancellation was delivered"; `sessions/test/working-signal.test.ts` "reached by an await of Restate’s: a call in flight"; `sessions/test/working-signal.test.ts` "reached by a call it does not await: its next call of the database is then not failed" | `concurrency.ts` "a cancellation reaches every pending operation"; `turns.ts` "cancelled during a tool's call: ends cancelled at once, the callee cancelled, no request answered after; the next message is one request" |  |  |
| S-19 | `sessions/test/cancellation.test.ts` "an owed one fails the next call of a database from database() before it asks the store anything; the call after works"; `sessions/test/cancellation.test.ts` "an owed one fails a schema ensure before it asks the store anything; the ensure after applies it"; `sessions/test/driver.test.ts` "a carried cancellation fails a new call before the call goes out"; `sessions/test/handler.test.ts` "a cancellation that lands on a commit in flight is delivered once, to the await after it"; `sessions/test/handler.test.ts` "a read that asks Restate nothing sees a carried cancellation too, once"; `sessions/test/handler.test.ts` "a carried cancellation fails the next call of the database before it writes or sends anything"; `sessions/test/handler.test.ts` "a retry's carried cancellation fails the call's result, not the id it makes first"; `sessions/test/transaction-cancel.test.ts` "3: a carried cancellation refuses the transaction before it begins; the next one commits"; `sessions/test/transaction-cancel.test.ts` "5b: a body that throws, with the signal carried into it: refused before it begins, and nothing else fails"; `sessions/test/working-signal.test.ts` "is aborted already for work that starts while a cancellation is owed: a retry of a cancelled invocation"; `sessions/test/working-signal.test.ts` "runs to its end, and is still cancelled: the next call fails with the cancellation"; `sessions/test/working-signal.test.ts` "reached by a call of its database" | `concurrency.ts` "a cancellation fails one await, once; what committed is sent, and the handler compensates after it"; `turns.ts` "cancelled while it waits 8 s for a retry: Restate acts on the cancellation once the retry is due, and that attempt starts with it owed: its first database call ends it cancelled, the model never asked" |  |  |
| S-20 | `sessions/test/handler.test.ts` "a cancellation does not fail a commit already under way: its head is out, and it lands"; `sessions/test/handler.test.ts` "a cancellation that lands on a commit in flight is delivered once, to the await after it"; `sessions/test/handler.test.ts` "a retry's carried cancellation fails the call's result, not the id it makes first"; `sessions/test/handler.test.ts` "a send does not swallow the cancellation the call after it is owed"; `sessions/test/transaction-cancel.test.ts` "2: the body awaits a call when the signal comes: the call is cancelled, and the transaction rolls back"; `sessions/test/transaction-cancel.test.ts` "2b: the body catches the cancellation and goes on: the transaction commits, with its send"; `sessions/test/working-signal.test.ts` "not by a send or a cancel of its own while the cancellation is owed: the next call of the database takes it" | `concurrency.ts` "a cancellation fails one await, once; what committed is sent, and the handler compensates after it" |  |  |
| S-21 | `sessions/test/handler.test.ts` "once the attempt is shut down, a carried cancellation is not delivered: the attempt is over"; `sessions/test/handler.test.ts` "a retry of a cancelled invocation fails its first call, and works after it"; `sessions/test/handler.test.ts` "a retry's carried cancellation fails the call's result, not the id it makes first"; `sessions/test/working-signal.test.ts` "is aborted already for work that starts while a cancellation is owed: a retry of a cancelled invocation"; `sessions/test/working-signal.test.ts` "reached in the attempt after a suspension: its first call of the database" | `turns.ts` "cancelled while suspended on a tool's call: ends cancelled; the callee runs on to its end (a known limit)"; `turns.ts` "cancelled while it waits 8 s for a retry: Restate acts on the cancellation once the retry is due, and that attempt starts with it owed: its first database call ends it cancelled, the model never asked" |  |  |
| S-22 | `sessions/test/working-signal.test.ts` "aborts at a cancellation; a stop is stored, and the failing handler ends as cancelled"; `sessions/test/working-signal.test.ts` "lets a handler that answers once it stopped answer: the cancellation was delivered"; `sessions/test/working-signal.test.ts` "reached by a call of its database"; `sessions/test/working-signal.test.ts` "reached by an await of Restate’s: a call in flight"; `sessions/test/working-signal.test.ts` "but not one that failed before the cancellation arrived, though its stoppable work was still open"; `sessions/test/working-signal.test.ts` "reached in the attempt after a suspension: its first call of the database" | `concurrency.ts` "a cancellation fails one await, once; what committed is sent, and the handler compensates after it"; `turns.ts` "cancelled during a model request: ends cancelled at once, the request aborted; the next message is one request holding both" |  |  |
| S-23 | `sessions/test/driver.test.ts` "cancels the calls it made, by the ids Restate gave them"; `sessions/test/driver.test.ts` "does not cancel a call that already answered"; `sessions/test/driver.test.ts` "cancels a call whose invocation id arrives only after the cancellation: the id still settles, the result rejects"; `sessions/test/driver.test.ts` "takes one cancellation per attempt: a call made after it was delivered is neither failed nor cancelled at later ticks"; `sessions/test/transaction-cancel.test.ts` "2: the body awaits a call when the signal comes: the call is cancelled, and the transaction rolls back"; `sessions/test/working-signal.test.ts` "reached by an await of Restate’s: a call in flight"; `sessions/test/working-signal.test.ts` "reached by a call it does not await: its next call of the database is then not failed" | `turns.ts` "cancelled during a tool's call: ends cancelled at once, the callee cancelled, no request answered after; the next message is one request" |  |  |
| S-24 | `sessions/test/shutdown-cancel.test.ts` "suspends on the cancel signal too, while no cancellation has come"; `sessions/test/shutdown-cancel.test.ts` "suspends on the call alone once a cancellation came: waiting on it would resume at once"; `sessions/test/working-signal.test.ts` "reached in the attempt after a suspension: its first call of the database" | `concurrency.ts` "Restate suspended no invocation on its cancel signal alone"; `turns.ts` "cancelled while suspended on a tool's call: ends cancelled; the callee runs on to its end (a known limit)"; `turns.ts` "Restate suspended no invocation on its cancel signal alone" |  |  |
| S-25 | `sessions/test/stop.test.ts` "a pinned one counts on through a suspendable inside it, where a plain one stops counting"; `sessions/test/suspendable.test.ts` "stops the scope around it heartbeating while it runs, and the scope heartbeats again after"; `sessions/test/suspendable.test.ts` "leaves the attempt alive while another scope works beside it"; `sessions/test/suspendable.test.ts` "does not stop a scope opened as one it does not stop" | `concurrency.ts` "a suspension resumes on the first of two pending operations"; `explicit-recovery.ts` "a wait on a call outside working suspends, and the next attempt starts when the call answers"; `turns.ts` "a tool's call in ctx.suspendable: suspended meanwhile, resumed when it answers, one call, the model not asked again" |  |  |
| S-26 | `sessions/test/stop.test.ts` "closed while a suspendable inside is pending, count neither twice down nor up again when it settles"; `sessions/test/stop.test.ts` "a pinned one counts on through a suspendable inside it, where a plain one stops counting"; `sessions/test/stop.test.ts` "a stoppable one a suspendable paused still takes the cancellation: delivered, not owed"; `sessions/test/stop.test.ts` "one opened by openScope is in no async context: without a locator, a suspendable pauses nothing"; `sessions/test/suspendable.test.ts` "stops the scope around it heartbeating while it runs, and the scope heartbeats again after"; `sessions/test/suspendable.test.ts` "two at once in one scope: the scope counts again only once both have settled"; `sessions/test/suspendable.test.ts` "leaves the attempt alive while another scope works beside it"; `sessions/test/suspendable.test.ts` "does nothing outside any scope: a scope beside it, which does not enclose it, heartbeats"; `sessions/test/suspendable.test.ts` "just runs its function outside any scope: the attempt is silent, and the call answers"; `sessions/test/suspendable.test.ts` "stops none of the scopes opened inside it: a ctx.working there heartbeats"; `sessions/test/suspendable.test.ts` "stops none of the scopes opened inside it: a call of the database there heartbeats while it waits on Restate"; `sessions/test/suspendable.test.ts` "does not stop a scope opened as one it does not stop"; `sessions/test/suspendable.test.ts` "leaves cancellation as it is: the stoppable scope it stopped gets its signal, and the handler ends as cancelled" |  |  | which scopes a `ctx.suspendable` pauses is the keep-alive count, in the process; its effect on Restate, a suspension, is S-25's, checked by `turns.ts` check 5. |
| S-27 | `sessions/test/driver.test.ts` "heartbeats only inside working, whatever the attempt waits for"; `sessions/test/suspendable.test.ts` "just runs its function outside any scope: the attempt is silent, and the call answers" | `explicit-recovery.ts` "a wait on a call outside working suspends, and the next attempt starts when the call answers"; `turns.ts` "a tool's call outlasting the inactivity timeout, not in ctx.suspendable: running meanwhile, one call, one attempt"; `turns.ts` "a tool's call in ctx.suspendable: still running meanwhile (the turn's scope open), one call, one attempt" |  |  |
| S-28 | `sessions/test/saga.test.ts` "h: shut down while reserve is outstanding: no compensation, and the next attempt resumes with the same key" | `concurrency.ts` "a suspension resumes on the first of two pending operations"; `crash.ts` "reserve invocations"; `explicit-recovery.ts` "a wait on a call outside working suspends, and the next attempt starts when the call answers"; `turns.ts` "a tool's call in ctx.suspendable: suspended meanwhile, resumed when it answers, one call, the model not asked again" |  |  |
| S-29 | `sessions/test/saga.test.ts` "h: shut down while reserve is outstanding: no compensation, and the next attempt resumes with the same key"; `sessions/test/semantics.test.ts` "ctx.rpc passes its idempotency key to the VM unchanged, one keyed client’s on each call, and makes up none, on every attempt (this side)"; `sessions/test/session-object.test.ts` "calls: typed, with options with the target; and literal" | `crash.ts` "reserve invocations"; `turns.ts` "two calls through one client with one idempotency key, the second's input another: one invocation of the callee, and the second gets the first's answer" |  |  |
| S-30 | `sessions/test/handler.test.ts` "a send takes a Duration delay, not only milliseconds"; `sessions/test/semantics.test.ts` "after the attempt’s end, ctx.send and ctx.cancel are dropped without an error, ctx.rpc rejects, and the return value writes nothing"; `sessions/test/semantics.test.ts` "ctx.send is made at once on every attempt that reaches it, with its key unchanged; a negative delay is not refused (this side)" | `crash.ts` "each transfer on both keys or neither" |  |  |
| S-31 | `sessions/test/semantics.test.ts` "tx.send is written after the commit’s head write and before the commit that empties the outbox, keyed by its transaction (this side)"; `sessions/test/semantics.test.ts` "tx.send is made before the commit waits for its ack: out while the transaction has not resolved"; `sessions/test/session-object.test.ts` "a handler commits, and its transaction sends once it committed"; `sessions/test/session-object.test.ts` "a transaction that rolls back sends nothing"; `sessions/test/transaction.test.ts` "sends once the transaction commits, each with a key of the transaction"; `sessions/test/transaction.test.ts` "sends nothing for a transaction rolled back"; `sessions/test/transaction.test.ts` "empties the outbox as soon as the sends are made, before the handler ends"; `sessions/test/transaction.test.ts` "a send made again after a crash waits for what remains of its delay, counted from the body’s end: not from tx.send, nor from the commit"; `sessions/test/transaction.test.ts` "a send its commit makes carries its delay unchanged: counted from when the commit makes it, not from the body’s end" | `concurrency.ts` "a transaction's sends reach their target"; `concurrency.ts` "a cancellation fails one await, once; what committed is sent, and the handler compensates after it"; `crash.ts` "each transfer on both keys or neither" |  |  |
| S-32 | `sessions/test/cancellation.test.ts` "leaves the outbox empty when the handler catches it and returns"; `sessions/test/cancellation.test.ts` "fails its first call, and makes the sends a crash left unmade as it ends"; `sessions/test/session-object.test.ts` "sends a crash left unmade go out as the next attempt starts, though it uses no database"; `sessions/test/transaction.test.ts` "sends again, with the same keys, what a crash after the commit lost"; `sessions/test/transaction.test.ts` "makes the sends of a commit that a cancellation interrupted, as the handler ends with the CancelledError"; `sessions/test/transaction.test.ts` "empties the outbox it sent again as it opens, before the handler ends"; `sessions/test/transaction.test.ts` "a send made again after a crash waits for what remains of its delay, counted from the body’s end: not from tx.send, nor from the commit"; `sessions/test/transaction.test.ts` "refuses a send in a transaction of a database from database(), with a TerminalError"; `sessions/test/transaction.test.ts` "refuses a send after the body" | `crash.ts` "each transfer on both keys or neither" |  |  |
| S-33 | `sessions/test/driver.test.ts` "ends the handler with its terminal failure, and a code past the protocol’s as 500"; `sessions/test/driver.test.ts` "a failed attempt writes an error and ends no invocation"; `sessions/test/handler.test.ts` "a RetryableError fails the attempt with its retry delay, given as milliseconds or as a Duration"; `sessions/test/semantics.test.ts` "after a retryable error was written, the stop signal and the request’s signal abort with AttemptFailed"; `sessions/test/semantics.test.ts` "asTerminalError maps an error to the TerminalError it returns, a plain Error it returns to a TerminalError of code 500, and leaves the rest retryable"; `sessions/test/semantics.test.ts` "a retry delay is cut to whole milliseconds: 1234.6 is sent as 1234 (this side)" | `concurrency.ts` "a retried attempt starts over, and reads what the one before committed"; `concurrency.ts` "an SQL error that the handler fails with is terminal" |  |  |
| S-34 | `sessions/test/errors.test.ts` "an SQL error of ctx.db is terminal, and the session goes on"; `sessions/test/errors.test.ts` "neither the package’s entry nor its internal entry exports SqlError"; `sessions/test/errors.test.ts` "an SQL error whose text names the attempt’s end is an SQL error all the same"; `sessions/test/errors.test.ts` "rows with a column named twice are terminal, in a handler and in a body"; `sessions/test/errors.test.ts` "an SQL error inside a transaction is terminal there, and the body's rethrowing it rolls back"; `sessions/test/errors.test.ts` "the body's own error passes as it is, and is retried"; `sessions/test/errors.test.ts` "a call to ctx.db, or a nested transaction, from inside a body is terminal"; `sessions/test/errors.test.ts` "a parameter the session cannot bind is terminal"; `sessions/test/errors.test.ts` "a statement that ends the transaction of a body is terminal, though it ends the session"; `sessions/test/errors.test.ts` "a transaction the handler left open is terminal: the failed save fails a handler that returned"; `sessions/test/errors.test.ts` "a storage error ends the session, and is retried"; `sessions/test/session-object.test.ts` "a view's write fails, rather than vanish" | `concurrency.ts` "a call to ctx.db inside a transaction is refused, with a terminal error"; `concurrency.ts` "an SQL error that the handler fails with is terminal" |  |  |
| S-35 | `sessions/test/errors.test.ts` "a transaction the handler left open is terminal: the failed save fails a handler that returned"; `sessions/test/errors.test.ts` "the handler’s own error wins over a failed save"; `sessions/test/errors.test.ts` "a failed end of a database from database() fails a handler that returned" |  |  | decided in the process by the driver and the session over the shared-core VM; the unit tests run that VM and play Restate's side of its wire, so what Restate would get is read there, and Restate decides nothing of it. |
| S-36 | `sessions/test/semantics.test.ts` "after the attempt’s end, ctx.send and ctx.cancel are dropped without an error, ctx.rpc rejects, and the return value writes nothing"; `sessions/test/semantics.test.ts` "ctx.cancel issues the cancellation at once by id, also of an id that only starts with inv, and throws a TerminalError for one that does not (this side)"; `sessions/test/session-object.test.ts` "a view cancels an invocation by its id; one that is no id fails for good"; `sessions/test/working-signal.test.ts` "not by a send or a cancel of its own while the cancellation is owed: the next call of the database takes it" | `concurrency.ts` "a cancellation fails one await, once; what committed is sent, and the handler compensates after it" |  |  |
| S-37 | `sessions/test/errors.test.ts` "a call to ctx.db, or a nested transaction, from inside a body is terminal"; `sessions/test/errors.test.ts` "a call of ctx.db from work started before a transaction is not refused inside its body: it waits for the transaction"; `sessions/test/promises.test.ts` "a call made behind a transaction runs after it, in the order it was made"; `sessions/test/ready-calls.test.ts` "ready, pending and ready calls made in one tick complete in call order"; `sessions/test/ready-calls.test.ts` "a call behind a transaction runs after it, whether the transaction was answered at once or not"; `sessions/test/ready-calls.test.ts` "every public call is a promise, ready or not, and they complete in call order"; `sessions/test/ready-calls.test.ts` "a query made right after a transaction runs after it, though its session was open and answered at once" | `concurrency.ts` "transactions started at once queue, and ctx.db sees both"; `concurrency.ts` "a call to ctx.db inside a transaction is refused, with a terminal error" |  |  |
| S-38 | `sessions/test/endpoint.test.ts` "tells a Restate too old for the VM which it is, and refuses"; `sessions/test/handler.test.ts` "serves only the protocol versions the VM accepts"; `sessions/test/semantics.test.ts` "input that cannot be deserialized ends the invocation with a TerminalError of code 400, and the function never runs" |  |  | Restate 1.8 negotiates V7 or V8 with this SDK (A-10), so no real server here offers a protocol below V7; the 400 of input that cannot be deserialized is the SDK's, unit-tested on the wire. |
| T-1 | `ai/test/langgraph.test.ts` "builds the app for each invocation, with its own context: a tool of one is not in the next"; `ai/test/opencode.test.ts` "hands each invocation its own plugins: a tool pushed in one is not in the next"; `ai/test/opencode.test.ts` "calls the `plugins` option once per invocation, with its ctx: each turn's tool is bound to its own"; `ai/test/opencode.test.ts` "takes plugins from the `plugins` option and the closure together"; `ai/test/opencode.test.ts` "calls the `plugins` option once per invocation, before the closure runs, also when the closure only reads or does nothing"; `ai/test/pi-rules.test.ts` "calls the `tools` option once per call, before the closure runs, also when the closure only reads"; `ai/test/pi.test.ts` "hands each invocation its own registry: a tool installed in one is not in the next"; `ai/test/pi.test.ts` "calls the `tools` option once per invocation, with its ctx: each turn's tool is bound to its own" |  |  | decided in the process by the integration over its framework, with no message to or from Restate of its own; the unit tests run the same code and the framework itself. |
| T-2 | `ai/test/langgraph.test.ts` "resumes a run its attempt died in, without asking the model again, continues the thread, and a view reads it"; `ai/test/opencode.test.ts` "finishes a turn its attempt died in by asking the model to continue, and continues it (%s)"; `ai/test/opencode.test.ts` "submits no second prompt on a retry of a request whose prompt is in the session, and answers its turn"; `ai/test/pi.test.ts` "answers a retried attempt of the same request without submitting the message again" | `real-model.ts` "a turn that uses the tool is answered; the callee ran once"; `turns.ts` "Restate killed during a model request and started again: the retry asks once more, and answers; its message stored once"; `turns.ts` "the service killed during a model request and started again: the request is made again once, the turn answered, its message stored once" |  |  |
| T-3 | `ai/test/langgraph.test.ts` "takes one ask per invocation: a second is a TerminalError, and asks nothing"; `ai/test/opencode.test.ts` "takes one ask per invocation: a second is a TerminalError, and asks nothing"; `ai/test/opencode.test.ts` "takes one ask per invocation whatever the first did: after a first that failed, a second is a TerminalError, and prompts nothing"; `ai/test/pi.test.ts` "takes one ask per invocation: a second is a TerminalError, and asks nothing" |  |  | decided in the process by the integration over its framework, with no message to or from Restate of its own; the unit tests run the same code and the framework itself. |
| T-4 | `ai/test/langgraph.test.ts` "builds nothing until used, and refuses to be used after its closure ended"; `ai/test/opencode.test.ts` "refuses to be used after its closure ended, with a plain Error; its plugins stay writable, to no effect"; `ai/test/pi.test.ts` "refuses to be used after its closure ended" |  |  | decided in the process by the integration over its framework, with no message to or from Restate of its own; the unit tests run the same code and the framework itself. |
| T-5 | `ai/test/langgraph-rules.test.ts` "releases the scopes its callbacks hold open when the closure returns"; `ai/test/langgraph.test.ts` "releases the scopes still open when the work throws"; `ai/test/opencode.test.ts` "closes the host when the work returns, and boots on the key's database `opencode`"; `ai/test/opencode.test.ts` "closes the host when the work throws"; `ai/test/opencode.test.ts` "keeps the work's error when closing the host fails too"; `ai/test/opencode.test.ts` "fails the invocation when closing the host fails after the work succeeded"; `ai/test/pi.test.ts` "closes the Harness when the work throws"; `ai/test/pi.test.ts` "keeps the work's error when closing the Harness fails too"; `ai/test/pi.test.ts` "fails the invocation when closing the Harness fails after the work succeeded" |  |  | decided in the process by the integration over its framework, with no message to or from Restate of its own; the unit tests run the same code and the framework itself. |
| T-6 | `ai/test/langgraph-rules.test.ts` "messages() in a handler on a key never written stores LangGraph’s tables; in a view it writes nothing"; `ai/test/langgraph.test.ts` "reads no messages on a key never written, in a handler and in a view"; `ai/test/langgraph.test.ts` "reads the thread's messages, and writes, asks and calls nothing, a run another invocation left included"; `ai/test/opencode.test.ts` "reads the session's messages, and writes, asks and calls nothing, a turn another invocation left included"; `ai/test/opencode.test.ts` "reads no messages on a key never written"; `ai/test/opencode.test.ts` "boots nothing until used, and reads before and after an ask"; `ai/test/opencode.test.ts` "on a key never written, messages() writes: the boot creates OpenCode's tables"; `ai/test/opencode.test.ts` "messages() in a closure that booted for writing reads through that host, booting no other"; `ai/test/pi-rules.test.ts` "messages() on a key never written writes pi’s storage tables, where a plain read writes nothing"; `ai/test/pi.test.ts` "opens nothing until used, then one Harness for writing, read through after an ask, and closes it"; `ai/test/pi.test.ts` "reads no messages on a key never written"; `ai/test/pi.test.ts` "reads the turn's messages, and writes, asks and calls nothing, a run another invocation left included" | `real-model.ts` "a follow-up is answered and refers to the first; the history reads both"; `turns.ts` "a history read while a turn runs answers after the turn (a handler), with its answer" |  |  |
| T-7 | `ai/test/langgraph.test.ts` "reads no messages on a key never written, in a handler and in a view"; `ai/test/langgraph.test.ts` "gives a view the thread, the app and a config with the thread only, keeps nothing alive, and no ask"; `ai/test/opencode.test.ts` "cannot open OpenCode in a view"; `ai/test/opencode.test.ts` "in a view, fails at database() with a TerminalError"; `ai/test/pi-rules.test.ts` "takes a handler’s context only: messages() in a view fails, as pi’s storage cannot open there"; `ai/test/pi.test.ts` "cannot open pi-durable storage on a view: its open writes" | `turns.ts` "a history read while a turn runs answers at once (a view), without the running turn's answer"; `turns.ts` "a history read while a turn runs answers after the turn (a handler), with its answer" |  |  |
| T-8 | `ai/test/langgraph.test.ts` "resumes a run its attempt died in, without asking the model again, continues the thread, and a view reads it"; `ai/test/opencode.test.ts` "a turn finds the earlier one as OpenCode stored it: its request holds the earlier message and reply"; `ai/test/pi.test.ts` "finishes a turn its attempt died in, without asking the model again, and continues it" | `real-model.ts` "a follow-up is answered and refers to the first; the history reads both"; `turns.ts` "a second message sent while a turn runs is answered after it; the history holds both turns in order" |  |  |
| T-9 | `ai/test/langgraph-rules.test.ts` "owns tables prefixed `restate_langgraph_`, and the message’s id is the invocation id"; `ai/test/langgraph.test.ts` "runs in the thread the options name"; `ai/test/opencode.test.ts` "closes the host when the work returns, and boots on the key's database `opencode`"; `ai/test/opencode.test.ts` "keeps the session the options name"; `ai/test/opencode.test.ts` "keys each message by its request id, characters outside [A-Za-z0-9_-] as _, and finds each turn's answer whatever ids sort before or after it"; `ai/test/opencode.test.ts` "finds OpenCode's boot refusing it with a plain, retryable Error, its own table left as it was"; `ai/test/pi-rules.test.ts` "owns tables prefixed `restate_pi_`, and the message’s request id is the invocation id"; `ai/test/pi.test.ts` "installs the `tools` option's tools as the extension `withPi.tools`: a selection by name that %s" |  |  | decided in the process by the integration over its framework, with no message to or from Restate of its own; the unit tests run the same code and the framework itself. |
| T-10 | `ai/test/pi-rules.test.ts` "opens one Harness per closure, on the `context` option, with the author's models and registry wrapped"; `ai/test/pi-rules.test.ts` "closes the Harness and rejects when aborting a left run fails"; `ai/test/pi.test.ts` "keeps harness()'s model requests and tool calls alive, with models and settings given %s"; `ai/test/pi.test.ts` "sets no restart limit: a tool call cut off 5 times, pi's own limit, runs again"; `ai/test/pi.test.ts` "takes the author's restart limit: a tool call cut off once does not run again under a limit of 1"; `ai/test/pi.test.ts` "opens nothing until used, then one Harness for writing, read through after an ask, and closes it" |  |  | decided in the process by the integration over its framework, with no message to or from Restate of its own; the unit tests run the same code and the framework itself. |
| T-11 | `ai/test/pi.test.ts` "ends a run pi does not end done with a TerminalError"; `ai/test/pi.test.ts` "gives pi the root conversation's agent: its model answers" | `real-model.ts` "a turn that uses the tool is answered; the callee ran once"; `turns.ts` "a model request that fails: the turn ends with a terminal error, not retried" |  |  |
| T-12 | `ai/test/pi-rules.test.ts` "a retry after the run ended answers from storage, without a model request"; `ai/test/pi.test.ts` "finishes a turn its attempt died in, without asking the model again, and continues it"; `ai/test/pi.test.ts` "answers a retried attempt of the same request without submitting the message again" | `real-model.ts` "the service killed while the tool's call is in flight, started again: the turn is answered"; `turns.ts` "Restate killed during a model request and started again: the retry asks once more, and answers; its message stored once"; `turns.ts` "the service killed during a model request and started again: the request is made again once, the turn answered, its message stored once" |  |  |
| T-13 | `ai/test/pi-rules.test.ts` "cut off four times, ends the turn with a TerminalError, and the attempt after asks nothing"; `ai/test/pi-rules.test.ts` "cut off three times, is requested again, and the fourth request answers"; `ai/test/pi-rules.test.ts` "shares the count with model errors: an error and three cut-offs end the turn" | `turns.ts` "without the keep-alive (NO_KEEPALIVE), the same request is cut off and made again"; `turns.ts` "Restate killed during a model request and started again: the retry asks once more, and answers; its message stored once"; `turns.ts` "the service killed during a model request and started again: the request is made again once, the turn answered, its message stored once" |  |  |
| T-14 | `ai/test/pi-rules.test.ts` "runs a tool not declared replay-safe, cut off, no more: the model gets an "interrupted" error result"; `ai/test/pi-rules.test.ts` "runs a cut-off call declared replay-safe no more once the current tool is not"; `ai/test/pi.test.ts` "runs again a tool call of the `tools` option a crash cut off, under the same call id" | `real-model.ts` "the service killed while the tool's call is in flight, started again: the turn is answered"; `turns.ts` "the service killed during a tool's call and started again: the turn answered; the callee invoked once (the same idempotency key)"; `turns.ts` "the service killed during a tool's own work and started again: the work runs again, the turn answered" |  |  |
| T-15 | `ai/test/pi-rules.test.ts` "retries a retryable model error in the attempt, and once the policy gives up, ends with a TerminalError"; `ai/test/pi-rules.test.ts` "retries a retryable model error in the attempt, and answers once a request does"; `ai/test/pi-rules.test.ts` "ends a model error pi does not deem retryable with a TerminalError, at its first request"; `ai/test/pi-rules.test.ts` "shares the count with model errors: an error and three cut-offs end the turn" | `turns.ts` "a model request that fails: the turn ends with a terminal error, not retried" |  |  |
| T-16 | `ai/test/pi-rules.test.ts` "aborts the run of an input whose request id is another invocation’s: its tool call is not run again"; `ai/test/pi-rules.test.ts` "keeps the run of an input whose request id is prefixed `<invocation id>:`: pi resumes it"; `ai/test/pi-rules.test.ts` "keeps the run of an input without a request id: pi resumes it"; `ai/test/pi-rules.test.ts` "while suspended on a tool’s call: the retry starts cancelled, fails at pi’s storage open, writes nothing, and the next message aborts the left run"; `ai/test/pi.test.ts` "aborts a run another invocation left before the work, and a read leaves it"; `ai/test/stop.test.ts` "aborts that run before the next message: the next message is one request" | `turns.ts` "a turn left by an invocation killed mid-call, then a new message: the left run is aborted, the new message answered in one request" |  |  |
| T-17 | `ai/test/pi-rules.test.ts` "an extension named `withPi.tools` installed in the closure replaces the `tools` option’s tools"; `ai/test/pi-rules.test.ts` "a tool installed after harness() opened is offered to the model requests after it"; `ai/test/pi-rules.test.ts` "a cut-off call runs again only once pi’s scheduler is resumed: a tool installed after harness(), before ask, is found"; `ai/test/pi-rules.test.ts` "a cut-off call that runs again while the registry lacks its tool is not run: it ends as interrupted"; `ai/test/pi.test.ts` "answers a tool turn, its tool installed in the closure, kept alive"; `ai/test/pi.test.ts` "answers a tool turn, its tool given by the `tools` option, kept alive"; `ai/test/pi.test.ts` "installs the `tools` option's tools as the extension `withPi.tools`: a selection by name that %s"; `ai/test/pi.test.ts` "takes tools from the `tools` option and the closure together" |  |  | decided in the process by the integration over its framework, with no message to or from Restate of its own; the unit tests run the same code and the framework itself. |
| T-18 | `ai/test/pi.test.ts` "aborts a run another invocation left before the work, and a read leaves it"; `ai/test/pi.test.ts` "reads no messages on a key never written"; `ai/test/pi.test.ts` "reads the turn's messages, and writes, asks and calls nothing, a run another invocation left included" |  |  | decided in the process by the integration over its framework, with no message to or from Restate of its own; the unit tests run the same code and the framework itself. |
| T-19 | `ai/test/langgraph-rules.test.ts` "builds the app once per closure, given the context and a SqlCheckpointSaver over ctx.db"; `ai/test/langgraph.test.ts` "builds the app for each invocation, with its own context: a tool of one is not in the next"; `ai/test/langgraph.test.ts` "builds nothing until used, and refuses to be used after its closure ended"; `ai/test/langgraph.test.ts` "refuses an app compiled with %s, with a TerminalError" |  |  | decided in the process by the integration over its framework, with no message to or from Restate of its own; the unit tests run the same code and the framework itself. |
| T-20 | `ai/test/langgraph-rules.test.ts` "gives a handler the config of its runs: the thread, durability sync, KeepRunAlive and its signal"; `ai/test/langgraph.test.ts` "gives a view the thread, the app and a config with the thread only, keeps nothing alive, and no ask" |  |  | decided in the process by the integration over its framework, with no message to or from Restate of its own; the unit tests run the same code and the framework itself. |
| T-21 | `ai/test/langgraph-rules.test.ts` "a graph that removes the request’s message from the state asks it again on a retry"; `ai/test/langgraph.test.ts` "resumes a run its attempt died in, without asking the model again, continues the thread, and a view reads it"; `ai/test/langgraph.test.ts` "gives a view the thread, the app and a config with the thread only, keeps nothing alive, and no ask"; `ai/test/langgraph.test.ts` "resumes a retry of the same request, its tool call open, without answering the call itself" | `real-model.ts` "a turn that uses the tool is answered; the callee ran once"; `turns.ts` "Restate killed during a model request and started again: the retry asks once more, and answers; its message stored once"; `turns.ts` "the service killed during a model request and started again: the request is made again once, the turn answered, its message stored once" |  |  |
| T-22 | `ai/test/langgraph-rules.test.ts` "a model request cut off by the attempt’s end is made again, with no limit: five cut-offs, and the sixth answers"; `ai/test/langgraph.test.ts` "resumes a run its attempt died in, without asking the model again, continues the thread, and a view reads it"; `ai/test/langgraph.test.ts` "keeps the model request and the tool alive, and resumes a run its attempt died in from the stored steps" | `turns.ts` "Restate killed during a model request and started again: the retry asks once more, and answers; its message stored once"; `turns.ts` "the service killed during a model request and started again: the request is made again once, the turn answered, its message stored once" |  |  |
| T-23 | `ai/test/langgraph-parallel-rerun.test.ts` "does not run the finished node again after a crash (the durable bytes at that moment)"; `ai/test/langgraph-parallel-rerun.test.ts` "does not run the finished node again after the attempt fails (the same database)"; `ai/test/langgraph.test.ts` "resumes a run its attempt died in, without asking the model again, continues the thread, and a view reads it"; `ai/test/langgraph.test.ts` "keeps the model request and the tool alive, and resumes a run its attempt died in from the stored steps"; `ai/test/suspendable.test.ts` "cut off mid-call and retried: the tool runs again with the same call id, reaches the same invocation, and answers" | `real-model.ts` "the service killed while the tool's call is in flight, started again: the turn is answered"; `turns.ts` "the service killed during a tool's call and started again: the turn answered; the callee invoked once (the same idempotency key)"; `turns.ts` "the service killed during a tool's own work and started again: the work runs again, the turn answered" |  |  |
| T-24 | `ai/test/langgraph-rules.test.ts` "a failed model request rejects the turn with a retryable error, and the retry resumes the run"; `ai/test/langgraph-rules.test.ts` "LangGraph's default recursion limit (25) ends a run that keeps stepping, with a TerminalError"; `ai/test/langgraph.test.ts` "ends a run LangGraph's runtime fails as a retry would again with a TerminalError, in the author's own invoke"; `ai/test/langgraph.test.ts` "an invalid update (InvalidUpdateError): two nodes writing one value in a step"; `ai/test/langgraph.test.ts` "no input (EmptyInputError)"; `ai/test/langgraph.test.ts` "not an error a node throws: it stays retryable"; `ai/test/langgraph.test.ts` "not an error a tool throws: it stays retryable" | `turns.ts` "a model request that fails: the invocation is retried by Restate (then cancelled, to end clean)" |  |  |
| T-25 | `ai/test/langgraph.test.ts` "reads no messages on a key never written, in a handler and in a view"; `ai/test/langgraph.test.ts` "reads the thread's messages, and writes, asks and calls nothing, a run another invocation left included" | `turns.ts` "a history read while a turn runs answers at once (a view), without the running turn's answer" |  |  |
| T-26 | `ai/test/langgraph-rules.test.ts` "new input on a thread with pending tasks discards them: the left tool call does not run"; `ai/test/langgraph-rules.test.ts` "while suspended on a tool's call: the retry starts cancelled and fails at the state read, writes nothing, and the next message answers the open call"; `ai/test/langgraph.test.ts` "answers the tool calls a cancelled turn left open, ahead of the next message"; `ai/test/langgraph.test.ts` "answers every open tool call of the thread, not only those of its last message"; `ai/test/langgraph.test.ts` "adds no message ahead of the next one when no tool call is open"; `ai/test/langgraph.test.ts` "resumes a retry of the same request, its tool call open, without answering the call itself" | `real-model.ts` "cancelled while the tool's call is in flight: ends cancelled, the callee cancelled; a follow-up is answered"; `turns.ts` "the history holds the cancelled message with no answer, then the next turn's"; `turns.ts` "a turn left by an invocation killed mid-call, then a new message: the open tool call answered ahead of it" |  |  |
| T-27 | `ai/test/opencode.test.ts` "closes the host when the work returns, and boots on the key's database `opencode`"; `ai/test/opencode.test.ts` "boots nothing until used, and reads before and after an ask"; `ai/test/opencode.test.ts` "boots once per closure, with the plugins as they are at the boot: a tool pushed after the boot is not offered" |  |  | decided in the process by the integration over its framework, with no message to or from Restate of its own; the unit tests run the same code and the framework itself. |
| T-28 | `ai/test/opencode-db.test.ts` "b: resumes a crashed turn: the model is asked, and the turn finishes"; `ai/test/opencode-db.test.ts` "resumes a turn left claimed however often it was resumed before: eleven resumes, past OpenCode's default of ten" | `turns.ts` "Restate killed during a model request and started again: the retry asks once more, and answers; its message stored once"; `turns.ts` "the service killed during a model request and started again: the request is made again once, the turn answered, its message stored once"; `turns.ts` "a turn left by an invocation killed mid-call, then a new message: the left turn resumed, its continue message (role `synthetic`) before the new one, which is answered last" |  |  |
| T-29 | `ai/test/opencode.test.ts` "submits no second prompt on a retry of a request whose prompt is in the session, and answers its turn"; `ai/test/opencode.test.ts` "prompts only once the boot's sweep is done"; `ai/test/opencode.test.ts` "is stored before the turn's first model request: a crash there, and the retry finds it and prompts nothing"; `ai/test/opencode.test.ts` "is not in the session yet when the submit returns: a crash there, the retry prompts again, and the session holds it once"; `ai/test/opencode.test.ts` "creates a missing session with the `model` and `agent` options, and prompts under the message id, queued and resuming" | `real-model.ts` "a turn that uses the tool is answered; the callee ran once"; `turns.ts` "the service killed during a model request and started again: the request is made again once, the turn answered, its message stored once" |  |  |
| T-30 | `ai/test/opencode.test.ts` "answers with the last reply of the message's turn"; `ai/test/opencode.test.ts` "fails, and not as terminal, for a message not in the session"; `ai/test/opencode.test.ts` "fails, and not as terminal, for a turn that went idle without a reply"; `ai/test/opencode.test.ts` "calls the host no more once a cancelled ask has rejected, its wait abandoned"; `ai/test/opencode.test.ts` "ends a turn that does not succeed with a TerminalError: a run again of a turn a cancellation interrupted"; `ai/test/opencode.test.ts` "keys each message by its request id, characters outside [A-Za-z0-9_-] as _, and finds each turn's answer whatever ids sort before or after it"; `ai/test/opencode.test.ts` "fails with a TerminalError `unanswered: <outcome>` for a turn that went idle with another outcome"; `ai/test/opencode.test.ts` "waits on `session.wait` and lists again until the turn's idle marker is there" | `turns.ts` "a model request that fails: the turn ends idle `failed`, a terminal error, not retried" |  |  |
| T-31 | `ai/test/opencode.test.ts` "rejects out of messages() when reading the session fails"; `ai/test/opencode.test.ts` "rejects out of ask, creating no session, when reading the session fails"; `ai/test/opencode.test.ts` "rejects out of ask, prompting nothing, when reading the message fails" |  |  | decided in the process by the integration over its framework, with no message to or from Restate of its own; the unit tests run the same code and the framework itself. |
| T-32 | `ai/test/opencode-db.test.ts` "b: resumes a crashed turn: the model is asked, and the turn finishes"; `ai/test/opencode.test.ts` "finishes a turn its attempt died in by asking the model to continue, and continues it (%s)"; `ai/test/opencode.test.ts` "submits no second prompt on a retry of a request whose prompt is in the session, and answers its turn"; `ai/test/opencode.test.ts` "is stored before the turn's first model request: a crash there, and the retry finds it and prompts nothing" | `real-model.ts` "the service killed while the tool's call is in flight, started again: the turn is answered"; `turns.ts` "Restate killed during a model request and started again: the retry asks once more, and answers; its message stored once"; `turns.ts` "the service killed during a model request and started again: the request is made again once, the turn answered, its message stored once"; `turns.ts` "the service killed during a tool's call and started again: the turn answered; the model calls again under a new id, so the callee is invoked twice"; `turns.ts` "the service killed during a tool's own work and started again: the work runs again, the turn answered" |  |  |
| T-33 | `ai/test/opencode.test.ts` "is retried by OpenCode ten times, 2 s then up to 10 s apart, and the turn then ends failed: a TerminalError"; `ai/test/opencode.test.ts` "is not retried when a plugin says so: one request, and the turn ends failed"; `ai/test/opencode.test.ts` "is not retried when the provider rejects the request (HTTP 400): one request, and the turn ends failed" | `turns.ts` "a model request that fails: the turn ends idle `failed`, a terminal error, not retried" |  |  |
| T-34 | `ai/test/opencode.test.ts` "is resumed by the next invocation's boot, a read before it leaving it claimed, and the next message joins it"; `ai/test/opencode.test.ts` "the next message, submitted while the resumed turn's step runs, starts after that turn's last step, in the same drain"; `ai/test/opencode.test.ts` "a retry that starts with a cancellation owed fails in the boot, asks nothing, and leaves the turn claimed" | `turns.ts` "a turn left by an invocation killed mid-call, then a new message: the left turn resumed, its continue message (role `synthetic`) before the new one, which is answered last"; `turns.ts` "c17: the new message joins the resumed turn's next model request: one request holds the left message, the continue message and the new one, and is answered once" |  |  |
| T-35 | `ai/test/opencode.test.ts` "reads the session's messages, and writes, asks and calls nothing, a turn another invocation left included"; `ai/test/opencode.test.ts` "closes the host messages() boots to read before it returns, also when the read throws"; `ai/test/opencode.test.ts` "is resumed by the next invocation's boot, a read before it leaving it claimed, and the next message joins it"; `ai/test/opencode.test.ts` "messages() in a closure that booted for writing reads through that host, booting no other" |  |  | decided in the process by the integration over its framework, with no message to or from Restate of its own; the unit tests run the same code and the framework itself. |
| T-36 | `ai/test/opencode-db.test.ts` "a boot that fails closes what it opened, and aborts the requests it made"; `ai/test/opencode-db.test.ts` "a request not yet streaming gets no signal of OpenCode's: the interrupt leaves it, and the host's close aborts it through the fetch"; `ai/test/opencode-db.test.ts` "a request made through a provider's own fetch gets no signal at all: the host's close does not reach it"; `ai/test/opencode-db.test.ts` "interrupts the turn before it aborts the request: the step is stored as interrupted, not as a failed request, and the turn stays claimed"; `ai/test/stop.test.ts` "%s: the request ends as aborted at once, the turn with the CancelledError" | `turns.ts` "cancelled during a model request: ends cancelled at once, the request aborted; the next message is one request holding both" |  |  |
| T-37 | `ai/test/langgraph-rules.test.ts` "reopened after a failure, on a key whose stored database lacks the tables, its next read fails"; `ai/test/langgraph-rules.test.ts` "reopened after a failure, on a key whose stored database has the tables, reads on"; `ai/test/langgraph-rules.test.ts` "in a handler, reopened after a failure on a key never written, reads on: the schema was stored" |  |  | needs a view's session retired by a storage error, which a real server cannot be made to give a view on purpose; the unit test makes one by hand. |
| T-38 | `ai/test/opencode-machine.test.ts` "by default, no skill, AGENTS.md, opencode.json or instruction file of the machine reaches the model, its request names no path of the machine, and no login is stored; OpenCode makes its directories"; `ai/test/opencode-machine.test.ts` "machine: true reads skills, AGENTS.md and opencode.json of the home, the working directory and the config directory into the model’s request, CLAUDE.md not, with the environment block; and still stores no login"; `ai/test/opencode-machine.test.ts` "by default, a config’s instructions are read by absolute path, and not by a relative one" |  |  | what OpenCode reads and writes on the machine is the process's, not Restate's, and what reaches the key's database is decided in the process; the unit test gives OpenCode a home, working directory and XDG directories of its own and reads the model's request and the database after, which a real-server check would only repeat. |
| C-1 | `ai/test/pi-rules.test.ts` "during a model request: the request is aborted and not retried, the turn ends with the CancelledError, and the next message holds the cancelled one"; `ai/test/stop.test.ts` "holds the cancelled message with no reply, read through messages()" | `real-model.ts` "cancelled while the model writes a long answer: ends cancelled; a follow-up is answered"; `turns.ts` "the history holds the cancelled message with no answer, then the next turn's"; `turns.ts` "cancelled during a model request: ends cancelled at once, the request aborted; the next message is one request holding both" |  |  |
| C-2 | `ai/test/langgraph.test.ts` "stops a model request on a cancellation through the config's signal"; `ai/test/langgraph.test.ts` "stops the model request on a cancellation through the config's signal" | `real-model.ts` "cancelled while the model writes a long answer: ends cancelled; a follow-up is answered"; `turns.ts` "the history holds the cancelled message with no answer, then the next turn's"; `turns.ts` "cancelled during a model request: ends cancelled at once, the request aborted; the next message is one request holding both" |  |  |
| C-3 | `ai/test/opencode-db.test.ts` "session.interrupt cancels a streaming response and stores the turn as interrupted"; `ai/test/opencode-db.test.ts` "a request not yet streaming gets no signal of OpenCode's: the interrupt leaves it, and the host's close aborts it through the fetch"; `ai/test/opencode.test.ts` "calls the host no more once a cancelled ask has rejected, its wait abandoned"; `ai/test/opencode.test.ts` "ends a turn that does not succeed with a TerminalError: a run again of a turn a cancellation interrupted"; `ai/test/opencode.test.ts` "holds the partial reply of a cancelled turn, read through messages()"; `ai/test/opencode.test.ts` "ends its wait at the attempt’s end after a cancellation, whose interrupt has not ended it"; `ai/test/opencode.test.ts` "the interrupt leaves the message queued: the next invocation asks it first, then its own"; `ai/test/opencode.test.ts` "ends its wait with the interrupt's error when the interrupt fails"; `ai/test/opencode.test.ts` "the response had streamed part of its reply: the interrupt stops it, and the history keeps that part"; `ai/test/stop.test.ts` "%s: the request ends as aborted at once, the turn with the CancelledError" | `real-model.ts` "cancelled while the model writes a long answer: ends cancelled; a follow-up is answered"; `turns.ts` "the history holds the cancelled message with no answer, then the next turn's"; `turns.ts` "cancelled during a model request: ends cancelled at once, the request aborted; the next message is one request holding both"; `turns.ts` "cancelled while the response streams its reply: ends cancelled at once, the response stopped, and the history keeps the part streamed" |  |  |
| C-4 | `ai/test/pi-rules.test.ts` "during a tool's own work: the tool gets the aborted signal, pi waits for it, and the turn ends with the CancelledError without another request"; `ai/test/tools.test.ts` "pi: the tool runs to its end, and the turn then ends with the CancelledError" | `turns.ts` "cancelled during a tool's own work: the work stopped, ends cancelled at once" |  |  |
| C-5 | `ai/test/langgraph-rules.test.ts` "during a tool's own work: the run ends with the CancelledError at once, nothing is kept alive after it, and the tool runs on"; `ai/test/tools.test.ts` "OpenCode: the turn ends with the CancelledError at once (its interrupt), and the tool runs on to its end"; `ai/test/tools.test.ts` "LangGraph: the run ends with the CancelledError at once, and the tool’s function runs on to its end" | `turns.ts` "cancelled during a tool's own work: the work stopped, ends cancelled at once" |  |  |
| C-6 | `ai/test/langgraph.test.ts` "answers the tool calls a cancelled turn left open, ahead of the next message"; `ai/test/opencode.test.ts` "a tool's call in flight takes the cancellation: its result rejects with the CancelledError, and the turn ends with it"; `ai/test/pi-rules.test.ts` "during a tool's call to another object: the call's await fails with the CancelledError, and the turn ends with it, without another request answered" | `real-model.ts` "cancelled while the tool's call is in flight: ends cancelled, the callee cancelled; a follow-up is answered"; `turns.ts` "cancelled during a tool's call: ends cancelled at once, the callee cancelled, no request answered after; the next message is one request" |  |  |
| C-7 | `ai/test/langgraph-rules.test.ts` "while suspended on a tool's call: the retry starts cancelled and fails at the state read, writes nothing, and the next message answers the open call"; `ai/test/pi-rules.test.ts` "while suspended on a tool’s call: the retry starts cancelled, fails at pi’s storage open, writes nothing, and the next message aborts the left run" | `turns.ts` "cancelled while suspended on a tool's call: ends cancelled; the callee runs on to its end (a known limit)" |  |  |
| C-8 | `ai/test/langgraph-rules.test.ts` "between two attempts: the retry starts cancelled and fails at the state read without a model request, and the next message holds the cancelled one"; `ai/test/opencode.test.ts` "a retry that starts with a cancellation owed fails in the boot, asks nothing, and leaves the turn claimed"; `ai/test/pi-rules.test.ts` "between two attempts: the retry starts cancelled, fails at pi’s storage open without a model request, and the next message holds the cancelled one" | `turns.ts` "cancelled while it waits 8 s for a retry: Restate acts on the cancellation once the retry is due, and that attempt starts with it owed: its first database call ends it cancelled, the model never asked" |  |  |
| C-9 | `ai/test/langgraph-rules.test.ts` "after the run ended, no scope open: ask makes no further ctx.db call, and the invocation answers"; `ai/test/opencode.test.ts` "a cancellation after the answer, while no scope is open: OpenCode makes no statement after it, and the invocation answers"; `ai/test/opencode.test.ts` "a cancellation after the answer, while no scope is open: the closure's next read takes it, and the closure rejecting ends the invocation cancelled"; `ai/test/pi-rules.test.ts` "after the run ended, no scope open: ask reads the answer through pi’s storage, which takes the owed cancellation" |  |  | not written yet. pi's read inside `ask` follows the stored answer by a few microtasks, a window only the unit tests hold open; but a closure that waits after `ask` returns, with no scope open, holds the window open up to the inactivity timeout, so a check can be written. |
| C-10 | `ai/test/langgraph-rules.test.ts` "while suspended on a tool's call: the retry starts cancelled and fails at the state read, writes nothing, and the next message answers the open call"; `ai/test/langgraph-rules.test.ts` "between two attempts: the retry starts cancelled and fails at the state read without a model request, and the next message holds the cancelled one"; `ai/test/langgraph.test.ts` "answers the tool calls a cancelled turn left open, ahead of the next message"; `ai/test/opencode.test.ts` "after a cancellation, the next message's first request holds the cancelled message before it"; `ai/test/opencode.test.ts` "the interrupt leaves the message queued: the next invocation asks it first, then its own"; `ai/test/pi-rules.test.ts` "during a model request: the request is aborted and not retried, the turn ends with the CancelledError, and the next message holds the cancelled one"; `ai/test/pi-rules.test.ts` "while suspended on a tool’s call: the retry starts cancelled, fails at pi’s storage open, writes nothing, and the next message aborts the left run"; `ai/test/pi-rules.test.ts` "between two attempts: the retry starts cancelled, fails at pi’s storage open without a model request, and the next message holds the cancelled one"; `ai/test/stop.test.ts` "%s: the request ends as aborted at once, the turn with the CancelledError"; `ai/test/stop.test.ts` "aborts that run before the next message: the next message is one request" | `real-model.ts` "cancelled while the model writes a long answer: ends cancelled; a follow-up is answered"; `real-model.ts` "cancelled while the tool's call is in flight: ends cancelled, the callee cancelled; a follow-up is answered"; `turns.ts` "the history holds the cancelled message with no answer, then the next turn's"; `turns.ts` "cancelled during a model request: ends cancelled at once, the request aborted; the next message is one request holding both" |  |  |
| C-11 | `ai/test/langgraph-rules.test.ts` "while LangGraph stores a step, no scope open: its next write fails with the CancelledError, the run rejects at once, and the turn ends with it"; `ai/test/opencode.test.ts` "during the boot: the turn ends with the CancelledError, the model not asked and the message not among the session's messages"; `ai/test/opencode.test.ts` "after the boot, before the prompt: the next statement rejects, and the turn ends with the CancelledError"; `ai/test/pi-rules.test.ts` "while pi stores a step, no scope open: its next commit fails with the CancelledError, pi fails the run at once, and the turn ends with the CancelledError" |  |  | not written yet. The unit tests hold the mid-turn window with no scope open (between a model request and a tool, or while a step is stored) with a held acknowledgement; a LangGraph node that is neither a model nor a tool, and that waits, holds it open on a real server, so a check can be written. |
| U-1 | `ai/test/pi-rules.test.ts` "a model request's scope is not paused by a ctx.suspendable: it keeps the attempt alive"; `ai/test/suspendable.test.ts` "keeps nothing alive while the call is pending, and answers with the call’s result: the model is asked twice" | `turns.ts` "a tool's call in ctx.suspendable: suspended meanwhile, resumed when it answers, one call, the model not asked again" |  |  |
| U-2 | `ai/test/suspendable.test.ts` "keeps nothing alive while the call is pending, and answers with the call’s result: the model is asked twice"; `ai/test/suspendable.test.ts` "keeps its own work alive before the call and after it"; `ai/test/suspendable.test.ts` "beside another tool at work: the attempt is kept alive by that one"; `ai/test/suspendable.test.ts` "cut off mid-call and retried: the tool runs again with the same call id, reaches the same invocation, and answers" | `turns.ts` "a tool's call in ctx.suspendable: suspended meanwhile, resumed when it answers, one call, the model not asked again" |  |  |
| U-3 | `ai/test/pi-rules.test.ts` "a tool resumed after its ctx.suspendable runs again from its start, under the same call id, and the model is not asked again for its call"; `ai/test/pi.test.ts` "sets no restart limit: a tool call cut off 5 times, pi's own limit, runs again"; `ai/test/suspendable.test.ts` "cut off mid-call and retried: the tool runs again with the same call id, reaches the same invocation, and answers" | `turns.ts` "a tool's call in ctx.suspendable: suspended meanwhile, resumed when it answers, one call, the model not asked again"; `turns.ts` "the service killed during a tool's call and started again: the turn answered; the callee invoked once (the same idempotency key)" |  |  |
| U-4 | `ai/test/suspendable.test.ts` "keeps nothing alive while the call is pending, and answers with the call’s result: the model is asked twice"; `ai/test/suspendable.test.ts` "stops nothing in a tool’s own `_call`, nor inside a run the tool starts: the tool stays kept alive" | `turns.ts` "a tool's call in ctx.suspendable: suspended meanwhile, resumed when it answers, one call, the model not asked again" |  |  |
| U-5 | `ai/test/suspendable.test.ts` "cut off mid-call and retried: the tool runs again with the same call id, reaches the same invocation, and answers" | `turns.ts` "a tool's call in ctx.suspendable: suspended meanwhile, resumed when it answers, one call, the model not asked again" |  |  |
| U-6 | `ai/test/suspendable.test.ts` "is kept alive as ever while the call is pending, and answers with the call’s result" | `turns.ts` "a tool's call in ctx.suspendable: still running meanwhile (the turn's scope open), one call, one attempt" |  |  |
| U-7 | `ai/test/langgraph.test.ts` "keeps model requests and tools alive, and the thread is stored"; `ai/test/langgraph.test.ts` "keeps the model request and the tool alive, and resumes a run its attempt died in from the stored steps"; `ai/test/opencode.test.ts` "finishes a turn its attempt died in by asking the model to continue, and continues it (%s)"; `ai/test/pi.test.ts` "finishes a turn its attempt died in, without asking the model again, and continues it"; `ai/test/pi.test.ts` "keeps harness()'s model requests and tool calls alive, with models and settings given %s"; `ai/test/pi.test.ts` "answers a tool turn, its tool installed in the closure, kept alive"; `ai/test/pi.test.ts` "answers a tool turn, its tool given by the `tools` option, kept alive"; `ai/test/suspendable.test.ts` "keeps its own work alive before the call and after it"; `ai/test/suspendable.test.ts` "is kept alive as ever while the call is pending, and answers with the call’s result"; `ai/test/tools.test.ts` "are both kept alive while they work, and a cancellation stops both"; `ai/test/tools.test.ts` "is kept alive when a node invokes it, and not when its function is called directly" | `turns.ts` "a model request longer than the inactivity timeout is answered by the first attempt (counted by its ctx.request.id), asked once"; `turns.ts` "a tool's own work longer than the inactivity timeout runs once, in one attempt"; `turns.ts` "a tool's call outlasting the inactivity timeout, not in ctx.suspendable: running meanwhile, one call, one attempt" |  |  |
| U-8 | `ai/test/pi-rules.test.ts` "a tool that parks closes its scope as it returns: while the run waits on the park nothing keeps the attempt alive, and no ctx call is made"; `ai/test/pi-rules.test.ts` "an attempt that ends as its tool returns the park, before pi commits it, leaves the task running: the next attempt runs the tool again"; `ai/test/pi-rules.test.ts` "a run that waits on a park is reopened by the next attempt, and goes on there once woken" |  |  | what is pi's (the park closes the scope, the commit after it, the reopen) is in the process and unit-tested; what is Restate's (the shutdown after the inactivity timeout, the next attempt at once) is S-11's and A-14's, checked by `explicit-recovery.ts` check 6. |
| A-1 | `sessions/test/semantics.test.ts` "a handler is registered as an exclusive handler of a virtual object, a view as a shared one (this side)" | `crash.ts` ": available …, sold …"; `turns.ts` "a second message sent while a turn runs is answered after it; the history holds both turns in order" |  |  |
| A-2 | `sessions/test/semantics.test.ts` "ctx.request.id is the start message’s invocation id, unchanged, on every attempt (this side)" | `turns.ts` "Restate killed during a model request and started again: the retry asks once more, and answers; its message stored once" |  |  |
| A-3 | `sessions/test/handler.test.ts` "a RetryableError fails the attempt with its retry delay, given as milliseconds or as a Duration"; `sessions/test/semantics.test.ts` "a retry delay is cut to whole milliseconds: 1234.6 is sent as 1234 (this side)" | `concurrency.ts` "a retried attempt starts over, and reads what the one before committed"; `turns.ts` "a model request that fails: the invocation is retried by Restate (then cancelled, to end clean)" |  |  |
| A-4 | `sessions/test/driver.test.ts` "the attempt Restate shuts down rejects everything still waiting"; `sessions/test/driver.test.ts` "heartbeats only inside working, whatever the attempt waits for"; `sessions/test/vm.test.ts` "closing the input while the handler runs shuts the attempt down" | `explicit-recovery.ts` "work in working past the inactivity timeout answers in one attempt: the heartbeat kept it alive"; `explicit-recovery.ts` "work in working beside an outstanding call answers in one attempt"; `explicit-recovery.ts` "work outside working past the inactivity timeout is cut off, and the next attempt starts at once"; `explicit-recovery.ts` "a wait on a call outside working suspends, and the next attempt starts when the call answers"; `turns.ts` "a model request longer than the inactivity timeout is answered by the first attempt (counted by its ctx.request.id), asked once"; `turns.ts` "without the keep-alive (NO_KEEPALIVE), the same request is cut off and made again" |  |  |
| A-5 | `sessions/test/semantics.test.ts` "at a shutdown the stop signal aborts before the request’s signal, all with the one error, and the response ends while the function still runs (this side)" | `turns.ts` "a tool's call in ctx.suspendable: suspended meanwhile, resumed when it answers, one call, the model not asked again" |  |  |
| A-6 | `sessions/test/shutdown-cancel.test.ts` "suspends on the cancel signal too, while no cancellation has come"; `sessions/test/shutdown-cancel.test.ts` "suspends on the call alone once a cancellation came: waiting on it would resume at once" | `concurrency.ts` "a suspension resumes on the first of two pending operations"; `explicit-recovery.ts` "a wait on a call outside working suspends, and the next attempt starts when the call answers"; `turns.ts` "a tool's call in ctx.suspendable: suspended meanwhile, resumed when it answers, one call, the model not asked again"; `turns.ts` "cancelled while suspended on a tool's call: ends cancelled; the callee runs on to its end (a known limit)" |  |  |
| A-7 | `sessions/test/driver.test.ts` "takes the cancel signal in at a tick, and nothing suspends on it"; `sessions/test/handler.test.ts` "a retry of a cancelled invocation fails its first call, and works after it"; `sessions/test/vm.test.ts` "the cancel signal shows in isCancelled, with no notification of its own" | `concurrency.ts` "a cancellation reaches every pending operation"; `turns.ts` "cancelled during a model request: ends cancelled at once, the request aborted; the next message is one request holding both" |  |  |
| A-8 | `sessions/test/driver.test.ts` "cancels the calls it made, by the ids Restate gave them"; `sessions/test/semantics.test.ts` "ctx.cancel issues the cancellation at once by id, also of an id that only starts with inv, and throws a TerminalError for one that does not (this side)" | `turns.ts` "cancelled during a tool's call: ends cancelled at once, the callee cancelled, no request answered after; the next message is one request" |  |  |
| A-9 | `sessions/test/semantics.test.ts` "ctx.rpc passes its idempotency key to the VM unchanged, one keyed client’s on each call, and makes up none, on every attempt (this side)"; `sessions/test/semantics.test.ts` "ctx.send is made at once on every attempt that reaches it, with its key unchanged; a negative delay is not refused (this side)" | `crash.ts` "the ledger has each transfer once"; `crash.ts` "each transfer on both keys or neither"; `crash.ts` "reserve invocations"; `crash.ts` "transfer invocations"; `turns.ts` "the service killed during a tool's call and started again: the turn answered; the callee invoked once (the same idempotency key)"; `turns.ts` "two calls through one client with one idempotency key, the second's input another: one invocation of the callee, and the second gets the first's answer" |  |  |
| A-10 | `sessions/test/handler.test.ts` "serves only the protocol versions the VM accepts"; `sessions/test/semantics.test.ts` "a commit resolves only once Restate acked its head write (this side)"; `sessions/test/semantics.test.ts` "a handler runs on service protocol V7 as on V8 (this side)"; `sessions/test/transaction-cancel.test.ts` "4b: the commit's wait fails with AttemptShutDown, as a call's await does" | `crash.ts` "the bank neither made nor lost money"; `crash.ts` "each transfer on both keys or neither"; `explicit-recovery.ts` "a handler runs on the VM and its commit is acked (CommandAck on the negotiated protocol)" |  |  |
| A-11 | `sessions/test/semantics.test.ts` "tx.send is written after the commit’s head write and before the commit that empties the outbox, keyed by its transaction (this side)" | `crash.ts` "each transfer on both keys or neither" |  |  |
| A-12 | `sessions/test/semantics.test.ts` "the object preloads the database head alone, and reads every other key lazily (this side)"; `sessions/test/semantics.test.ts` "a view reads the head its invocation started with, not one the handlers committed since (this side)" | `concurrency.ts` "a view reads the database as of its start: a commit made before its first read is not in it" |  |  |
| A-13 |  | `turns.ts` "cancelled while it waits 8 s for a retry: Restate acts on the cancellation once the retry is due, and that attempt starts with it owed: its first database call ends it cancelled, the model never asked" | when Restate starts the next attempt after a cancellation is Restate's, and no unit test has Restate; the repository's side, a retry that starts with the cancellation owed, is S-21's. |  |
| A-14 | `sessions/test/semantics.test.ts` "shut down with no completion pending, the attempt writes an error with retry delay 0, and nothing more (this side)" | `explicit-recovery.ts` "work outside working past the inactivity timeout is cut off, and the next attempt starts at once" |  |  |
| A-15 | `ai/test/pi-rules.test.ts` "a retry after the run ended answers from storage, without a model request"; `ai/test/pi-rules.test.ts` "a submission under a request id the conversation holds returns the stored one, and writes nothing"; `ai/test/pi.test.ts` "answers a retried attempt of the same request without submitting the message again" |  |  | a framework's own behaviour in the process, at the version this document names; Restate takes no part, and the unit tests run the framework itself. |
| A-16 | `ai/test/pi-rules.test.ts` "runs a tool not declared replay-safe, cut off, no more: the model gets an "interrupted" error result"; `ai/test/pi-rules.test.ts` "runs a cut-off call declared replay-safe no more once the current tool is not"; `ai/test/pi-rules.test.ts` "a tool resumed after its ctx.suspendable runs again from its start, under the same call id, and the model is not asked again for its call"; `ai/test/pi.test.ts` "finishes a turn its attempt died in, without asking the model again, and continues it"; `ai/test/pi.test.ts` "runs again a tool call of the `tools` option a crash cut off, under the same call id"; `ai/test/suspendable.test.ts` "cut off mid-call and retried: the tool runs again with the same call id, reaches the same invocation, and answers" | `turns.ts` "the service killed during a tool's call and started again: the turn answered; the callee invoked once (the same idempotency key)" |  |  |
| A-17 | `ai/test/pi-rules.test.ts` "a cut-off call runs again only once pi’s scheduler is resumed: a tool installed after harness(), before ask, is found"; `ai/test/pi-rules.test.ts` "a cut-off call that runs again while the registry lacks its tool is not run: it ends as interrupted"; `ai/test/pi-rules.test.ts` "pi’s default restart limit is 5: with it, a tool call cut off 5 times does not run again"; `ai/test/pi.test.ts` "sets no restart limit: a tool call cut off 5 times, pi's own limit, runs again"; `ai/test/pi.test.ts` "takes the author's restart limit: a tool call cut off once does not run again under a limit of 1"; `ai/test/pi.test.ts` "aborts a run another invocation left before the work, and a read leaves it" | `turns.ts` "a turn left by an invocation killed mid-call, then a new message: the left run is aborted, the new message answered in one request" |  |  |
| A-18 | `ai/test/pi-rules.test.ts` "retries a retryable model error in the attempt, and once the policy gives up, ends with a TerminalError"; `ai/test/pi-rules.test.ts` "pi’s default retry policy: 3 retries from a base delay of 2 s"; `ai/test/pi-rules.test.ts` "cut off four times, ends the turn with a TerminalError, and the attempt after asks nothing"; `ai/test/pi-rules.test.ts` "cut off three times, is requested again, and the fourth request answers"; `ai/test/pi-rules.test.ts` "shares the count with model errors: an error and three cut-offs end the turn" |  |  | a framework's own behaviour in the process, at the version this document names; Restate takes no part, and the unit tests run the framework itself. |
| A-19 | `ai/test/pi-rules.test.ts` "stores the input, and has its commit acked, before the run's first model request"; `ai/test/pi-rules.test.ts` "during a model request: the request is aborted and not retried, the turn ends with the CancelledError, and the next message holds the cancelled one"; `ai/test/stop.test.ts` "holds the cancelled message with no reply, read through messages()" | `turns.ts` "the history holds the cancelled message with no answer, then the next turn's" |  |  |
| A-20 | `ai/test/pi-rules.test.ts` "during a tool's own work: the tool gets the aborted signal, pi waits for it, and the turn ends with the CancelledError without another request"; `ai/test/tools.test.ts` "pi: the tool runs to its end, and the turn then ends with the CancelledError" | `turns.ts` "cancelled during a tool's own work: the work stopped, ends cancelled at once" |  |  |
| A-21 | `ai/test/langgraph-rules.test.ts` "stores the input checkpoint, and has its commit acked, before the run's first model request"; `ai/test/langgraph.test.ts` "resumes a run its attempt died in, without asking the model again, continues the thread, and a view reads it" |  |  | a framework's own behaviour in the process, at the version this document names; Restate takes no part, and the unit tests run the framework itself. |
| A-22 | `ai/test/langgraph-parallel-rerun.test.ts` "does not run the finished node again after a crash (the durable bytes at that moment)"; `ai/test/langgraph-parallel-rerun.test.ts` "does not run the finished node again after the attempt fails (the same database)"; `ai/test/langgraph-rules.test.ts` "new input on a thread with pending tasks discards them: the left tool call does not run"; `ai/test/langgraph.test.ts` "resumes a run its attempt died in, without asking the model again, continues the thread, and a view reads it"; `ai/test/suspendable.test.ts` "cut off mid-call and retried: the tool runs again with the same call id, reaches the same invocation, and answers" | `turns.ts` "the service killed during a tool's call and started again: the turn answered; the callee invoked once (the same idempotency key)"; `turns.ts` "a turn left by an invocation killed mid-call, then a new message: the open tool call answered ahead of it" |  |  |
| A-23 | `ai/test/langgraph-rules.test.ts` "during a tool's own work: the run ends with the CancelledError at once, nothing is kept alive after it, and the tool runs on"; `ai/test/langgraph.test.ts` "stops a model request on a cancellation through the config's signal"; `ai/test/langgraph.test.ts` "stops the model request on a cancellation through the config's signal"; `ai/test/tools.test.ts` "LangGraph: the run ends with the CancelledError at once, and the tool’s function runs on to its end" | `turns.ts` "cancelled during a model request: ends cancelled at once, the request aborted; the next message is one request holding both"; `turns.ts` "cancelled during a tool's own work: the work stopped, ends cancelled at once" |  |  |
| A-24 | `ai/test/langgraph.test.ts` "keeps model requests and tools alive, and the thread is stored"; `ai/test/tools.test.ts` "is kept alive when a node invokes it, and not when its function is called directly" |  |  | a framework's own behaviour in the process, at the version this document names; Restate takes no part, and the unit tests run the framework itself. |
| A-25 | `ai/test/pi-rules.test.ts` "after the run ended, no scope open: ask reads the answer through pi’s storage, which takes the owed cancellation" |  |  | not written yet. pi's read inside `ask` follows the stored answer by a few microtasks, a window only the unit tests hold open; but a closure that waits after `ask` returns, with no scope open, holds the window open up to the inactivity timeout, so a check can be written. |
| A-26 |  | `real-model.ts` "a follow-up is answered and refers to the first; the history reads both"; `real-model.ts` "cancelled while the tool's call is in flight: ends cancelled, the callee cancelled; a follow-up is answered" | what a model provider accepts; only a real provider shows it (`real-model.ts`). |  |
| A-27 | `ai/test/opencode.test.ts` "holds the partial reply of a cancelled turn, read through messages()"; `ai/test/opencode.test.ts` "after a cancellation, the next message's first request holds the cancelled message before it"; `ai/test/opencode.test.ts` "the interrupt leaves the message queued: the next invocation asks it first, then its own"; `ai/test/opencode.test.ts` "the response had streamed part of its reply: the interrupt stops it, and the history keeps that part"; `ai/test/stop.test.ts` "%s: the request ends as aborted at once, the turn with the CancelledError" | `turns.ts` "the history holds the cancelled message with no answer, then the next turn's"; `turns.ts` "cancelled while the response streams its reply: ends cancelled at once, the response stopped, and the history keeps the part streamed" |  |  |
| A-28 | `ai/test/opencode-db.test.ts` "b: resumes a crashed turn: the model is asked, and the turn finishes"; `ai/test/opencode-db.test.ts` "interrupts the turn before it aborts the request: the step is stored as interrupted, not as a failed request, and the turn stays claimed"; `ai/test/opencode-db.test.ts` "resumes a turn left claimed however often it was resumed before: eleven resumes, past OpenCode's default of ten" | `turns.ts` "the service killed during a tool's call and started again: the turn answered; the model calls again under a new id, so the callee is invoked twice"; `turns.ts` "a turn left by an invocation killed mid-call, then a new message: the left turn resumed, its continue message (role `synthetic`) before the new one, which is answered last" |  |  |
| A-29 | `ai/test/opencode-db.test.ts` "session.interrupt cancels a streaming response and stores the turn as interrupted"; `ai/test/opencode.test.ts` "ends a turn that does not succeed with a TerminalError: a run again of a turn a cancellation interrupted"; `ai/test/opencode.test.ts` "is retried by OpenCode ten times, 2 s then up to 10 s apart, and the turn then ends failed: a TerminalError"; `ai/test/opencode.test.ts` "keys each message by its request id, characters outside [A-Za-z0-9_-] as _, and finds each turn's answer whatever ids sort before or after it"; `ai/test/tools.test.ts` "OpenCode: the turn ends with the CancelledError at once (its interrupt), and the tool runs on to its end" | `turns.ts` "the history holds the cancelled message with no answer, then the next turn's"; `turns.ts` "a model request that fails: the turn ends idle `failed`, a terminal error, not retried" |  |  |
| A-30 | `ai/test/opencode-db.test.ts` "d (queue), as observed: a queued prompt starts after the turn's last step, in the same drain"; `ai/test/opencode.test.ts` "the next message, submitted while the resumed turn's step runs, starts after that turn's last step, in the same drain" | `turns.ts` "c17: the new message joins the resumed turn's next model request: one request holds the left message, the continue message and the new one, and is answered once" |  |  |
| A-31 | `ai/test/opencode-db.test.ts` "a request not yet streaming gets no signal of OpenCode's: the interrupt leaves it, and the host's close aborts it through the fetch"; `ai/test/opencode-db.test.ts` "a request made through a provider's own fetch gets no signal at all: the host's close does not reach it"; `ai/test/stop.test.ts` "%s: the request ends as aborted at once, the turn with the CancelledError" | `turns.ts` "cancelled during a model request: ends cancelled at once, the request aborted; the next message is one request holding both" |  |  |
| A-32 | `ai/test/langgraph-rules.test.ts` "a graph that removes the request’s message from the state asks it again on a retry"; `ai/test/langgraph.test.ts` "refuses an app compiled with %s, with a TerminalError"; `ai/test/opencode.test.ts` "boots once per closure, with the plugins as they are at the boot: a tool pushed after the boot is not offered"; `ai/test/opencode.test.ts` "finds OpenCode's boot refusing it with a plain, retryable Error, its own table left as it was"; `ai/test/pi-rules.test.ts` "a tool installed after harness() opened is offered to the model requests after it"; `ai/test/pi-rules.test.ts` "a cut-off call that runs again while the registry lacks its tool is not run: it ends as interrupted"; `ai/test/pi.test.ts` "installs the `tools` option's tools as the extension `withPi.tools`: a selection by name that %s" | `turns.ts` "the service killed during a tool's call and started again: the turn answered; the callee invoked once (the same idempotency key)" |  |  |
| A-33 | `ai/test/suspendable.test.ts` "keeps nothing alive while the call is pending, and answers with the call’s result: the model is asked twice"; `ai/test/suspendable.test.ts` "stops nothing in a tool’s own `_call`, nor inside a run the tool starts: the tool stays kept alive" |  |  | a framework's own behaviour in the process, at the version this document names; Restate takes no part, and the unit tests run the framework itself. |
| A-34 | `ai/test/pi-rules.test.ts` "a tool that parks closes its scope as it returns: while the run waits on the park nothing keeps the attempt alive, and no ctx call is made"; `ai/test/pi-rules.test.ts` "an attempt that ends as its tool returns the park, before pi commits it, leaves the task running: the next attempt runs the tool again"; `ai/test/pi-rules.test.ts` "a run that waits on a park is reopened by the next attempt, and goes on there once woken" |  |  | a framework's own behaviour in the process, at the version this document names; Restate takes no part, and the unit tests run the framework itself. |
| A-35 | `sessions/test/driver.test.ts` "beats after 20 s by default, also for a RESTATE_SESSIONS_HEARTBEAT that is no positive number, and twice that is under Restate’s default inactivity timeout" | `explicit-recovery.ts` "work in working past the inactivity timeout answers in one attempt: the heartbeat kept it alive"; `turns.ts` "a model request longer than the inactivity timeout is answered by the first attempt (counted by its ctx.request.id), asked once" |  |  |
| A-36 | `sessions/test/endpoint.test.ts` "runs a session object on the explicit recovery VM"; `sessions/test/semantics.test.ts` "@restatedev/restate-sdk is pinned and installed at 1.18.2, with the seams endpoint.ts patches and reads" | `explicit-recovery.ts` "a handler runs on the VM and its commit is acked (CommandAck on the negotiated protocol)" |  |  |
| A-37 |  | `turns.ts` "a second message sent while a turn runs is answered after it; the history holds both turns in order" | Restate's per-key queue; the repository's side, registering handlers as exclusive, is S-4's. |  |
| A-38 | `ai/test/langgraph-rules.test.ts` "while LangGraph stores a step, no scope open: its next write fails with the CancelledError, the run rejects at once, and the turn ends with it"; `ai/test/opencode.test.ts` "a retry that starts with a cancellation owed fails in the boot, asks nothing, and leaves the turn claimed"; `ai/test/pi-rules.test.ts` "while pi stores a step, no scope open: its next commit fails with the CancelledError, pi fails the run at once, and the turn ends with the CancelledError" |  |  | not written yet. The unit tests hold the mid-turn window with no scope open (between a model request and a tool, or while a step is stored) with a held acknowledgement; a LangGraph node that is neither a model nor a tool, and that waits, holds it open on a real server, so a check can be written. |
| A-39 | `ai/test/langgraph-rules.test.ts` "LangGraph's default recursion limit (25) ends a run that keeps stepping, with a TerminalError" |  |  | a framework's own behaviour in the process, at the version this document names; Restate takes no part, and the unit tests run the framework itself. |
| A-40 | `ai/test/opencode-db.test.ts` "session.wait returns only once the turn has ended, and the listed messages then end with its idle marker"; `ai/test/opencode-db.test.ts` "session.wait started as the submit returns, before the turn took the prompt up, returns only once the turn has ended" |  |  | a framework's own behaviour in the process, at the version this document names; Restate takes no part, and the unit tests run the framework itself. |
| A-41 | `ai/test/pi-rules.test.ts` "has no method beside those read: a new one may be a request keptModels does not know"; `ai/test/pi-rules.test.ts` "passes %s its options third: the provider gets the stop signal there" | `turns.ts` "cancelled during a model request: ends cancelled at once, the request aborted; the next message is one request holding both" |  |  |
| A-42 | `sessions/test/semantics.test.ts` "the object preloads the database head alone, and reads every other key lazily (this side)"; `sessions/test/semantics.test.ts` "a key other than the head is read lazily, on V8 with an ephemeral get that is journaled nowhere (this side)" |  |  | needs a machine failure (state Restate acked, lost with its machine); the crash suites kill processes, not machines. |
| A-43 | `ai/test/opencode.test.ts` "is stored before the turn's first model request: a crash there, and the retry finds it and prompts nothing"; `ai/test/opencode.test.ts` "is not in the session yet when the submit returns: a crash there, the retry prompts again, and the session holds it once" |  |  | a framework's own behaviour in the process, at the version this document names; Restate takes no part, and the unit tests run the framework itself. |
| A-44 | `sessions/test/handler.test.ts` "a cancellation does not fail a commit already under way: its head is out, and it lands"; `sessions/test/handler.test.ts` "a cancellation that lands on a commit in flight is delivered once, to the await after it" |  |  | needs a cancellation that arrives while a `ctx.db` call waits on Restate, a window a real-server check cannot hit on purpose; the unit tests play Restate's acks by hand. |
| A-45 | `sessions/test/semantics.test.ts` "ctx.rpc passes its idempotency key to the VM unchanged, one keyed client’s on each call, and makes up none, on every attempt (this side)" | `turns.ts` "two calls through one client with one idempotency key, the second's input another: one invocation of the callee, and the second gets the first's answer" |  |  |
| A-46 | `ai/test/opencode-machine.test.ts` "by default, no skill, AGENTS.md, opencode.json or instruction file of the machine reaches the model, its request names no path of the machine, and no login is stored; OpenCode makes its directories"; `ai/test/opencode-machine.test.ts` "machine: true reads skills, AGENTS.md and opencode.json of the home, the working directory and the config directory into the model’s request, CLAUDE.md not, with the environment block; and still stores no login" |  |  | what OpenCode reads and writes on the machine is the process's, not Restate's, and what reaches the key's database is decided in the process; the unit test gives OpenCode a home, working directory and XDG directories of its own and reads the model's request and the database after, which a real-server check would only repeat. |
| A-47 | `ai/test/opencode-machine.test.ts` "by default, no skill, AGENTS.md, opencode.json or instruction file of the machine reaches the model, its request names no path of the machine, and no login is stored; OpenCode makes its directories"; `ai/test/opencode-machine.test.ts` "machine: true reads skills, AGENTS.md and opencode.json of the home, the working directory and the config directory into the model’s request, CLAUDE.md not, with the environment block; and still stores no login" |  |  | what OpenCode reads and writes on the machine is the process's, not Restate's, and what reaches the key's database is decided in the process; the unit test gives OpenCode a home, working directory and XDG directories of its own and reads the model's request and the database after, which a real-server check would only repeat. |
