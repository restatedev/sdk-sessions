# @restatedev/sessions

`@restatedev/sessions` is the Restate TypeScript SDK plus _session objects_,
a kind of their own in which each key has its own SQL database, `ctx.db`. We
call them _sessions_ for short. The database is stored in Restate with the
object's state, so there is no database server to run, and Restate gives each
key one writer at a time, retries, and durable calls to other services.

The documentation, from getting started to operations, starts at [`docs/README.md`](../../docs/README.md).

Session handlers don't use Restate's journal replay. When an attempt fails,
Restate runs the handler again from the start (_explicit recovery_), and the
handler continues from whatever it has committed to its database. The storage that makes this safe is a Rust addon in
[`native/`](native/README.md), built on Turso's SQLite-compatible engine.

It runs beside the published SDK, version 1.18.2, which it pins
([why](#concurrent-awaits)).

A session object runs on Restate's **explicit recovery protocol**, version 1
(content type `application/vnd.restate.invocation.explicitrecovery.v1`), over
HTTP/2 only. It needs the runtime image
`ghcr.io/restatedev/restate:1.8.2-sessions`. This
package serves discovery itself, as manifest v6: every session object's
handler is declared with `protocolFamily: EXPLICIT_RECOVERY`, beside the
protocol's range (`explicitRecoveryProtocol`); a Restate that takes no
manifest v6 is told it is too old. An invocation of a session object on
another protocol is answered 415. Journaled services and virtual objects are
unaffected: they are the SDK's, at any version it supports, and keep its
protocol range in the manifest.

```ts
import * as restate from '@restatedev/sessions';

const ledger = restate.sessionObject({
  name: 'Ledger',
  schema: ['CREATE TABLE accounts(id INTEGER PRIMARY KEY, balance INTEGER)'], // applied once per key
  handlers: {
    deposit: (ctx, { id, amount }: { id: number; amount: number }) =>
      ctx.db.transaction(async (tx) => {
        await tx.execute('UPDATE accounts SET balance = balance + ? WHERE id = ?', [amount, id]);
      }), // one transaction: durable as a whole once it resolves
  },
  views: {
    balance: async (ctx, id: number) =>
      ctx.db.get<{ balance: number }>('SELECT balance FROM accounts WHERE id = ?', [id]),
  },
});
```

What a handler and a view do, rule by rule, what the tests show of it and
what it assumes of Restate is specified in
[`docs/semantics.md`](../../docs/semantics.md).

## Defining a session object

`@restatedev/sessions` re-exports `@restatedev/restate-sdk`, so session objects
sit next to your regular services, virtual objects and workflows.
`restate.sessionObject({ name, schema, handlers, views })` takes:

- **`handlers`**, which run one at a time per key and are the only ones that
  write. Each gets a `SessionContext`.
- **`views`**, which can run at any time, alongside the handlers, and only
  read. Each gets a `ViewContext`. See [views](#views).

A name is either a handler or a view, not both. Each one is a function, or
`{ handler, ...options }` with the SDK's usual handler options (`input`,
`output`, `serde`, `asTerminalError`, `explicitCancellation`, `hooks`,
`description`, `ingressPrivate`, …). You only annotate the input; `ctx` is
inferred. `description`, `options` and `metadata` work as on any virtual
object, and each option resolves as the SDK resolves it: the handler's own,
else its object's `options`, else the endpoint's default service options;
`hooks` add up, the object's (else the endpoint's default) before the
handler's. A hook's `handler` interceptor wraps each attempt; a session
object's context has no `ctx.run`, so a `run` interceptor is never called. Three options are
refused: a session object starts an invocation with only its database's head
preloaded, and hides the database's state operations in Restate's UI, so it
sets `state` and `enableLazyState` itself; and its attempts are never
replayed, so `onJournalMismatchErrors` has nothing to act on. Any of them in
a handler's options or in `options` throws an `Error` when the object is
defined, and in the endpoint's default service options when the endpoint
serves it.

SDK handlers (`restate.handlers.*`) aren't accepted. Journaled work belongs
in a regular `restate.object`, `restate.service` or `restate.workflow`, which
your session object can call.

`restate.serve(...services)` serves them, session objects and the SDK's
alike, on `PORT` (9080 by default).
`restate.connect` does the same where the program connects out to Restate
rather than being called in:

```ts
restate.connect({ services: [notes, orders], name: 'notes-v1' });
```

`name` is the deployment you register (`connect://notes-v1`), and the key
is `RESTATE_CONNECT_KEY`. It returns at once, with the SDK's `Connection`;
`await restate.connect(…).ready` waits for the first handshake. Use this one, not the SDK's own `connect`: it
refuses a remote handle and honours `RESTATE_SERVE_ONLY`, as `serve` does.

`restate.remote` is a handle on something another program serves: named and
typed here, implemented there. Type it with the definition it names,
imported for its type alone, so that nothing of the other program is
imported, bundled or run here:

```ts
import type { orders as theirs } from '../their/orders.ts';

const orders = restate.remote.object<typeof theirs>('orders');
await ctx.rpc(orders, key).status(id); // typed as the one they serve
```

Wrong input, an unknown handler and a misspelt name are each a type error.
`serve` refuses a handle, since a service with no handlers would register
over the real one.

`RESTATE_SERVE_ONLY=a,b` serves only the services it names: one program,
deployed in parts. For anything else (another port, an HTTP/1.1 server), the
SDK's `restate.endpoint()` is there as ever: bind it what
`restate.served([...services])` lists. A session object needs a
bidirectional stream, so an HTTP/1.1 handler serves one only when built with
`{ bidirectional: true }` ([not supported](#not-supported)).

### The contexts

The contexts are small and explicit, and a new one is built for each
attempt:

```ts
interface SessionContext {
  readonly key: string;
  readonly request: SessionRequest; // id (the same on every attempt), attempt (1 for the first), headers, target...
  readonly db: Database;
  readonly rpc: Rpc;
  readonly send: Send;
  readonly cancel: Cancel; // cancel an invocation, by its id
  working<T>(fn: () => T | Promise<T>): Promise<T>; // keep the attempt alive while fn runs
  stoppable<T>(fn: (signal: AbortSignal) => T | Promise<T>): Promise<T>; // the same, with a stop signal
  suspendable<T>(fn: () => T | Promise<T>): Promise<T>; // the scopes around fn stop keeping the attempt alive
  span<T>(name: string, fn: () => Promise<T>): Promise<T>; // fn's calls, sends and commits nested in a span of Restate's UI
  readonly invocation: Invocation; // this invocation's storage and signals; invocation(id): send another a signal
}

interface ViewContext {
  readonly key: string;
  readonly request: SessionRequest;
  readonly db: DatabaseReader;
  readonly rpc: Rpc;
  readonly cancel: Cancel;
}
```

Neither has the object's key/value state, `run`, `sleep`, awakeables or
promises: the database is a session's only state. A handler's `invocation`
holds what belongs to its invocation alone, a key/value storage and the
signals the invocation received, and `invocation(id)` sends another
invocation a signal ([signals](../../docs/sessions/signals.md)). You can await their
operations concurrently, with `Promise.all` or `Promise.race`.

### Long work outside Restate

Restate shuts an attempt down once it has heard nothing from it for its
inactivity timeout, a minute by default. That is the default on purpose: the
attempt suspends on the calls it waits for, and a new attempt starts when
one answers, so a wait of hours or days holds no process. An attempt that
waits for nothing starts again at once.

Work of the handler's own that may take longer than that, such as a model's
request, runs in `ctx.working` or `ctx.stoppable`. While it runs, the
attempt sends Restate a heartbeat whenever it has been silent for a third of
the handler's inactivity timeout (20 seconds for the default minute;
`RESTATE_SESSIONS_HEARTBEAT`, in milliseconds, overrides it), whatever else
it waits for.
The two differ in how the work stops:

- `ctx.working(fn)` only keeps the attempt alive. `fn` gets no signal and
  runs to its end; a cancellation of the invocation reaches the handler at
  its next `ctx.db` call or `ctx.rpc`.
- `ctx.stoppable(fn)` does the same, and hands `fn` a stop signal. It aborts
  once: with the `CancelledError` when Restate cancels the invocation, or
  with the error that ended the attempt when the attempt ends first (a scope
  opened after either gets it aborted already). After a cancellation, the
  attempt's end is signalled by `ctx.request.attemptCompletedSignal`. Work
  that takes a signal, as a
  model's request does, belongs here: it stops at once, rather than run on
  for an invocation that is cancelled or an attempt that can store nothing.

```ts
// Work that takes no signal runs to its end.
const summary = await ctx.working(() => summarize(document));

// A model's request that takes one is aborted at a cancellation.
const response = await ctx.stoppable((signal) =>
  fetch('https://api.openai.com/v1/responses', { method: 'POST', headers, body, signal }),
);
```

Keep long waits on Restate (a call, a signal) out of both, or the attempt
holds its process for as long as they take. Work cut off outside them is
done again by the next attempt, which runs from the start. The database's
own calls keep the attempt alive by themselves.

A wait on Restate inside such a scope goes in `ctx.suspendable(fn)`: while
`fn` runs, the `ctx.working` and `ctx.stoppable` scopes it is called inside,
however deep, do not keep the attempt alive, and when it settles they do
again. That is for work that is kept alive as a whole but waits on Restate
for part of it, such as a framework's tool that calls another service: the
tool's own work is kept alive, and its wait on the call is not.

```ts
await ctx.stoppable(async (signal) => {
  // Work of its own: kept alive, and stopped by the signal.
  const order = await draftOrder(prompt, { signal });
  // Only a wait on Restate: the invocation may suspend on it.
  return ctx.suspendable(() => ctx.rpc(shop, 'main', { idempotencyKey: ctx.request.id }).place(order));
});
```

The attempt heartbeats while any scope keeps it alive. So with two pieces
of work at once, one of its own and one waiting in `ctx.suspendable`, the
attempt stays alive; once every open scope is inside a `ctx.suspendable`, it
sends nothing, and Restate may suspend the invocation on what it waits for.
What then holds:

- When the call answers, a new attempt runs the handler from its first line.
  What ran before the `ctx.suspendable` runs again, and the call inside it
  needs an idempotency key to reach the same invocation rather than start
  another.
- Other work running at the same time in the same scope is not kept alive
  while the `ctx.suspendable` is open: it is that scope that stops counting.
  A scope opened inside `fn` (a `ctx.working` there, or a `ctx.db` call)
  keeps the attempt alive as ever. Outside any scope, `fn` just runs.
- Cancellation is as ever: an await of Restate inside `fn` fails with the
  cancellation, and a `ctx.stoppable` scope around it gets its signal
  ([cancelling an invocation](#cancelling-an-invocation), and its
  [known limits](#known-limits)).
- A `ctx.suspendable` does not pause a _pinned_ scope
  (`openScope(ctx, { pinned: true })`): for an integration whose framework
  cannot resume a suspended tool call.

### Views

A view reads the session's database as committed, while handlers may be
committing at the same time. A chat UI can read a conversation while the
agent is still working on it, for example. A view reads a snapshot of the
database as it was when the view's invocation started, whatever the
handlers commit afterwards. What that snapshot reads stays until the
handlers' second checkpoint after it. A checkpoint comes every 128 commits,
or sooner by size. A view that is still running after that fails ("is
gone"), and Restate retries it (readers are described in sdk-shared-core's
`src/state/docs/DESIGN.md`).

A view's `db` has no `execute` or `transaction`, and its context has no
`send`. A write through `query` fails too, because a view's database is
read-only. A view can cancel an invocation, though: see
[cancelling an invocation](#cancelling-an-invocation).

```ts
views: {
  count: async (ctx) => ctx.db.get<{ accounts: number }>('SELECT count(*) AS accounts FROM accounts'),
},
```

## Retries

A handler runs in attempts. Restate starts a new attempt after a crash, a
retryable error or a shutdown of the attempt (see
[the caveats](#caveats)), and every attempt runs the handler from its first
line. A commit is durable once its promise resolves, and every later
attempt sees it. An error, terminal or not, doesn't undo what the handler
already committed.

So a handler's writes must be safe to run twice. The usual way is to record
an id that is the same on every attempt along with the writes, such as
`ctx.request.id` or an order id from the input, and check for it first.
Calls and sends are repeated on every attempt too, unless you give them an
idempotency key ([calls and sends](#calls-and-sends)).

What each operation does when a new attempt reaches it again:

| Operation                      | On a new attempt                                                                                                                      |
| ------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------- |
| `ctx.db`                       | Runs again against the database as committed. Record a stable id with your writes to recognize work already done.                     |
| `ctx.rpc`                      | Makes a new call, unless it has an idempotency key; then it reaches the invocation the earlier attempt started.                       |
| `ctx.send`                     | Sends again, unless it has an idempotency key; then Restate drops the repeat, and a delayed send keeps its first timer.               |
| `tx.send`                      | Sent with its transaction's commit, once per commit ([sends in a transaction](#sends-in-a-transaction)).                              |
| `ctx.working`, `ctx.stoppable` | Run their work again. The stop signal is the new attempt's: aborted already if the invocation was cancelled before the attempt began. |

## The database

`ctx.db` is the key's database. Its namespace is `service/key`, it is
stored in the object's state, and the process keeps a page cache of it.

- `query<T>(sql, params)` returns the rows of a statement as objects keyed
  by column name, and `get<T>` returns the first row or `undefined`. `T`
  describes a row but isn't checked at runtime. Integers above 2^53 come
  back as bigints, and booleans as 0 or 1. An expression needs `AS` to get a
  column name, and two columns with the same name are an error.
- `values(sql, params)` returns rows as arrays in column order, for adapters
  or for columns that share a name.
- `execute` runs one or more statements and returns no rows.

Outside a transaction, each statement is a commit of its own, and a
statement that changes nothing writes nothing. `ctx.db.transaction(tx => …)`
commits its body's statements together when the body resolves, and rolls
them back if it rejects. Every commit is one round trip to Restate, so a
transaction also makes a group of writes cheaper (its sends ride the same
commit, see [sends in a transaction](#sends-in-a-transaction)).

Calls to `ctx.db` run one at a time in the order you make them, even when
you await them together, and so do a transaction's statements. A
transaction holds `ctx.db` until it ends: inside its body, use `tx`, since a
call to `ctx.db` is refused (but see [known limits](#known-limits)).

If a crash happens between two commits, the first one stays. Statements that
must succeed or fail together belong in one transaction.

Libraries can keep their data in `ctx.db` too: the
[pi integration](../agents/README.md#pi) stores pi-durable's state there.

### Errors

An SQL error rejects with a `TerminalError` that carries the SQL error's
message, since a retry would fail the same way. Its `cause` is an `Error`
whose `name` is `'SqlError'`; the package exports no class for it, so tell
it apart by that name. That covers a statement the engine
rejects, a parameter it can't bind, and a call `ctx.db` refuses, including
the ones that close it: a `COMMIT` inside a transaction's body, or a
transaction still open when the handler returns. A storage error closes
`ctx.db` too, but it is retried. Errors thrown by your own code behave as in
any handler.

## The schema

`schema` lists the steps that create each key's database, in order. A step
is an SQL statement, or an async function that gets the transaction (to
move data, for example). The first attempt of a handler for a key applies
them in one transaction, when it opens the database.

The database records how far it got in a record next to its tables, which
commits together with the steps. So when you add a step later, such as a new
column or index, it runs once on each key's database. Never change a step
that has already run; add a new one instead. A view of a key that has never
been written sees empty tables.

Libraries that run in the database add their own tables. `@restatedev/agents`
names its tables `restate_…`, so give yours other names.

## Calls and sends

`ctx.rpc(target, key?, options?)` returns a client for a service, object or
workflow, typed by its definition. Objects and workflows need a key and
services don't; getting that wrong throws a `TerminalError`. For a target
known only at runtime, use `ctx.rpc({ service, key, handler, input })`,
which encodes JSON by default. `ctx.send` works the same way for one-way
messages, and also takes a `delay`. The options apply to every call made
through the client:

```ts
const owner = await ctx.rpc(nickname, name, { idempotencyKey: `${ctx.request.id}:claim` }).claim(ctx.key);
ctx.send(audit).record(entry);
```

The SDK never makes up idempotency keys: a call has one only if you pass it.
With a key, a new attempt, including one Restate starts when the call
answers, reaches the invocation the first attempt started and gets its
result. Build the key from the request id and what the call is for. Restate
scopes keys to the target handler and remembers them for the target's
idempotency retention, a day by default.

A key names one call. If an invocation makes the same call several times,
once per tool call for example, add something to the key that tells them
apart. Restate attaches a call with a key it has already seen to the earlier
invocation, whatever its input, so a key only fits a call whose input is the
same on every attempt. If the input depends on what the attempt read, put
that in the key, or use no key.

## Cancelling an invocation

`ctx.cancel(invocationId)` cancels an invocation, as Restate's admin API
does. It is made at once and not awaited. Handlers and views both have it.
An id that is not an invocation id throws a `TerminalError` (400) at once,
and nothing is sent.
A view that cancels its own object's running handler is a Stop button: the
handler is cancelled, and the next message waiting for the key runs.

```ts
views: {
  stop: async (ctx, invocationId: string) => ctx.cancel(invocationId),
},
```

Cancelling an invocation that already ended does nothing, so an attempt that
cancels the same id again is harmless. Be careful when the attempt itself
works out which invocation to cancel, such as by reading which one is
running. A second attempt may get a different answer: the message that
started once the first attempt's cancel took effect. Get the id from a call
with an idempotency key instead, which gives every attempt the same answer
([calls and sends](#calls-and-sends)).

A cancellation reaches a handler once, as a `CancelledError`. When it comes,
the results of `ctx.rpc` calls still pending reject with it, and the calls
the attempt made that have not answered are cancelled. If none was pending,
the cancellation is owed to the handler: its next `ctx.db` call or its next
`ctx.rpc` fails with it, before anything is written or sent, unless work in
`ctx.stoppable` takes it (below). `ctx.send` and `ctx.cancel` never fail
with it. A `ctx.db` call already under way when the cancellation comes runs
to its end. So a `CancelledError` from `ctx.db` says the call did nothing:
it wrote nothing, and a `transaction()` neither committed nor made its
sends. A transaction that resolves committed, and its sends are made, once.

The calls after it work. So a handler can compensate, or make the call
again:

```ts
try {
  await ctx.db.transaction(async (tx) => {
    /* ... */
  });
} catch (e) {
  if (!(e instanceof restate.CancelledError)) throw e;
  await ctx.db.execute('UPDATE orders SET status = ? WHERE id = ?', ['cancelled', id]);
  throw e;
}
```

Work that awaits nothing of Restate, such as a model's request that streams
for minutes, learns of a cancellation only from the stop signal of
`ctx.stoppable` ([long work outside Restate](#long-work-outside-restate)). A
cancellation that arrives while such a scope is open, or is still owed to
the handler when one opens, is told to the work by the signal, and is not
also owed to the handler's next call. So the database calls the work makes
as it stops (a framework storing the turn it stopped) are stored.

However the cancellation reached the handler (a `stoppable` scope's signal,
or a `ctx.rpc` or `ctx.db` call that failed with it, in this attempt or, for
a cancellation that came while the invocation was suspended, the attempt
that follows), its end is the cancellation's. A handler that then fails ends
the invocation as cancelled (`[409] Cancelled`), whatever it fails with and
however a library wrapped the error; one that returns answers it. This is
decided when the handler's function settles. A handler that returned, and
whose database then failed to save, ends with that failure (a storage error
is retried).

With the SDK's handler option `explicitCancellation: true`, nothing the
handler awaits fails and no call is cancelled. The stop signal aborts, and
that is all: the handler's end is its own.

A call that should be cancelled with its handler, and takes no longer than
an attempt may stay alive for, goes inside `ctx.stoppable`; a wait of hours
or days stays outside, where the invocation suspends and holds no process.
The pi integration of [`@restatedev/agents`](../agents/README.md) runs each model
request and each tool call in `ctx.stoppable`, a call the tool makes
included, so a pi tool needs no scope of its own.

A transaction whose body awaits something else (a `ctx.rpc`) that a
cancellation reaches fails with it and rolls back, unless the body catches
it. A retry of a cancelled invocation, after a crash or a suspension, gets
the cancellation at its first `ctx.db` call or `ctx.rpc`; the database's
open is the session's own, and is not failed. An invocation suspended after
its attempt learned of the cancellation is woken only by a result it waited
for, not by the cancellation again. Once Restate has shut an attempt down, a cancellation owed to the handler is
not delivered: a `ctx.rpc` then fails with the attempt's end, the first
`ctx.db` call on the session the end closed with a plain `Error` ("the
database is closed") and the next with the attempt's end, and the next
attempt gets the cancellation.

### Known limits

- **A cancellation does not cancel a call an earlier attempt made.** A call
  that outlives Restate's inactivity timeout, outside `ctx.working` and
  `ctx.stoppable` or inside `ctx.suspendable`, suspends the invocation. A
  cancellation that arrives then ends the turn as cancelled, in the attempt
  that follows, but that call is not cancelled and runs to its end.
- **A call the handler does not await still takes the cancellation.** The
  result of a call made with `void ctx.rpc(...)` rejects with the
  cancellation like any pending call, and that counts as delivering it: the
  handler's next `ctx.db` call is then not failed.
- **A deadlock inside a transaction is not always detected.** A `ctx.db`
  call made from inside a transaction's body is refused. One made from work
  started before the transaction, which the body then awaits, waits for the
  transaction to end, and the transaction waits for it.
- **Routing covers one copy of the SDK.** Session objects are routed on
  endpoints built from the copy of `@restatedev/restate-sdk` that
  `@restatedev/sessions` imports. An endpoint from a CommonJS copy of the
  SDK, or a process with two copies of `@restatedev/sessions`, is not
  covered: the handler fails with a terminal error that says the endpoint
  does not route to it.

## Sends in a transaction

A send made with `tx.send` goes out with its transaction's commit, and never
if it rolls back:

```ts
ctx.db.transaction(async (tx) => {
  await tx.execute('UPDATE accounts SET balance = balance - ? WHERE id = ?', [amount, from]);
  tx.send(store, 'a').reserve(item);
  tx.send(store, 'b', { delay: { hours: 1 } }).expire();
});
```

The sends are part of the transaction's commit: the commit is one atomic
group of the protocol, with the pages and the head first and the sends after
them, and Restate applies all of it or none of it. So a send goes out exactly
when its rows are stored, once per commit, with no idempotency key of this
package's making and nothing to remember across a crash. A retry that runs
the transaction again commits again, and sends again: check for the work
first. A transaction that writes nothing (its body only sends) makes its
sends in a group of their own, and `transaction()` resolves once Restate
applied it; that group leaves nothing in the database, so every attempt that
reaches the transaction sends again. A delay counts from the commit. A send Restate would refuse (an empty idempotency key) fails the
commit with a `TerminalError` (400), and the group is dropped with its rows.

A transaction with sends costs nothing extra: they ride its commit.

A send doesn't return an invocation id. When you need a call's result, make
the call before the transaction, with an idempotency key of its own, and
record its outcome in the transaction. The shop's `Orders` does this, and its
`expire` is a `tx.send`.

## How it works

**Where the data lives.** The database is stored in the object's state,
under the keys `v22/head`, `v22/tail/…`, `v22/manifest/…` and `v22/pack/…`.
The addon reads and writes them as the attempt's own state actions,
recorded as nothing: Restate's UI shows none of the pages. Handlers and views can't reach any other state key, since a session has
no key/value state of its own.

**Reads and writes.** A read is a state read. It goes to the runtime unless
this attempt wrote the key or the invocation started with it. An invocation
starts with only the database's head (`state: { preload: ['v22/head'] }`):
its open's first read needs no round trip, and it doesn't start by loading
every page. The protocol has no journal: nothing records a read. A
write or a clear is a state write, and returns at once. Restate keeps an
attempt's writes and sends in the order they were made, so a crash can lose
the last ones, but never a write without those before it.

**Commits.** A transaction writes the pages it changed, and its records, as
one tail entry under a key of its own. Then it writes the head, which points
to that entry; this is the commit point. The tail entry, the head and the
transaction's sends are one atomic group, whose result the commit waits
for, so a commit is one round trip. A commit larger than 8 MiB writes what
exceeds that first, as plain writes nothing names until the head does. Whatever a
crash keeps, the stored head only points to tail entries and checkpoints
that are stored too. Now and then, a commit first folds the tail into a
checkpoint (see the state's architecture, `src/state/docs/ARCHITECTURE.md`
in sdk-shared-core).

**The page cache.** The process caches the pages it read and wrote, and the
database's state as of its last head, for the key's next invocation.
Checkpoint packs never change, so the cache never invalidates them. An
attempt reads the stored head, and if another process wrote since, fetches
only the ranges the cache lacks. The head carries the database's random id,
which is part of the cache keys, so one process can serve several Restate
clusters, or a cluster that was wiped and recreated, without mixing up their
databases.

**Large databases in an object store.** By default every checkpoint pack
stays in the object's state. Set `RESTATE_SQL_OBJECT_STORE` to a URL
(`s3://bucket/path`, `gs://bucket/path`, `az://container/path`, or
`file:///a/directory`), and a database whose packs in Restate pass 4 MiB
(compressed) moves them to the object store in one upload. Restate keeps the
head, the tail, the manifests and the last few MiB, so a database under
4 MiB never touches the bucket. Each key's database gets its own directory
under the URL's path. Credentials and options come from the provider's own
variables (`AWS_ACCESS_KEY_ID`, `AWS_REGION`, `AWS_ENDPOINT` for MinIO or
R2, `GOOGLE_SERVICE_ACCOUNT`, `AZURE_STORAGE_ACCOUNT_NAME`, and so on). Two
rules: once a database has promoted, every process that serves it needs the
same `RESTATE_SQL_OBJECT_STORE`, or its opens fail; and give each Restate
cluster its own path, because a database deletes the packs under its
directory that its own head does not need. A URL that names no store fails
every open with its message.

`RESTATE_SQL_L0_BYTES` sets those 4 MiB (bytes, or with `KiB`, `MiB` or
`GiB`, read at the process's first open). `0` puts every checkpoint's pack
in the object store, however small the database. Restate then keeps only
the head, the tail of recent commits (up to two checkpoints' worth: 128
commits or 1 MiB each, plus the commit that passed it) and the last two
checkpoints' manifests (a few bytes per 16 KiB of database, and records of
up to 1 KiB). A cold read of anything older than the tail is an object
store read, and each checkpoint (every 128 commits, or sooner by size) an upload and a
listing of the database's directory. Until its first checkpoint, a
database is all tail, in Restate. The value may change from one deployment
to the next: a lower one moves what Restate holds at the next checkpoint, a
higher one keeps the checkpoints after it in Restate, and packs never move
back. Without `RESTATE_SQL_OBJECT_STORE` it changes nothing; a value that
is not a size fails every open with its message.

**No journal replay.** On a retry or a resume, the SDK normally replays the
journal: each operation returns its recorded result, and must match it.
That can't work here, because a later attempt makes different reads,
depending on what the page cache holds. The explicit recovery protocol has
no journal: every attempt runs the handler again from the start against the
state as it is, and Restate records what each attempt did for its UI
(attempts, calls, commits and spans; a `db.transaction` or a statement
opens no span of its own, and its commit is inside the `ctx.span` it runs
in, if any, so `ctx.span('save', () => ctx.db.transaction(...))` shows it as
one).
Recovery is then up to the storage:
opening the database reads the head, so a commit the crashed attempt didn't
finish is as if it never started.

**One writer.** The storage needs one writer per namespace. Restate runs one
exclusive invocation per key at a time, and one attempt of it at a time, so
the namespace is `service/key`, and only handlers write to it. Views read
alongside them.

## Concurrent awaits

You can await a context's calls and the
database's calls concurrently: with `Promise.all`, `Promise.race`, your own
combinators, several async functions at once, or a library's. The database's
own reads run concurrently too.

On its own, the published SDK drives each awaited promise with a loop of its
own, and lets only one of them wait for the server at a time
(`ExternalProgressChannel`). A second waiter fails the attempt with
`awaitNext already pending`, and it is retried forever.

A session object does not run on that VM. It runs on shared-core's
`CoreExplicitRecoveryVM`, the state machine of the explicit recovery protocol
([`docs/explicit-recovery.md`](docs/explicit-recovery.md)): an action returns
a notification handle, results come back as notifications, and the driver
settles each promise as its handle is notified. There is no single await point to
contend for, so a handler awaits whatever it likes.

`src/endpoint.ts` routes a session object's invocation there, by patching
`NodeEndpoint.prototype` — the class `restate.endpoint()`, `restate.serve`
and `connect`'s tunnel all build theirs from. That prototype and the
endpoint's builder are SDK internals as of 1.18.2, so the package pins that
version. A fetch or Lambda endpoint is not built from it and cannot serve a
session object; it is refused rather than half-served (see also
[known limits](#known-limits)).

What you get:

- **No await point to contend for.** Every awaited promise waits on its own
  handle, so a call awaited late isn't held up by a slow call made earlier.
- **An operation starts when you make it.** A call goes out without an
  `await`, and a failure nobody awaits is not an unhandled rejection.
- **Cancellation reaches every pending call**, and each one rejects with
  `CancelledError`; a `ctx.db` call already under way runs to its end, and
  work in `ctx.stoppable` gets it as its stop signal
  ([cancelling an invocation](#cancelling-an-invocation)).

```ts
const quote = restate.sessionObject({
  name: 'quote',
  handlers: {
    price: async (ctx, sku: string) => {
      const [price, stock] = await Promise.all([
        ctx.rpc(pricing).quote(sku),
        ctx.db.get<{ count: number }>('SELECT count FROM stock WHERE sku = ?', [sku]),
      ]);
      return { price, inStock: (stock?.count ?? 0) > 0 };
    },
  },
});
```

[`e2e/concurrency.ts`](../e2e/concurrency.ts) tests all of this against a
real server.

## Examples

The smallest is [`examples/basic/notes.ts`](../examples/basic/notes.ts): a
handler and a view with `ctx.db`. Two more live in [`test/`](test), where
the tests use them:

- [`ledger.ts`](test/ledger.ts): accounts and transfers between them,
  deduplicated by transfer id.
- [`shop.ts`](test/shop.ts): two session objects that call each other, a
  `Warehouse` per SKU and `Orders` per order. Placing an order reserves stock
  (a call) and schedules the order's expiry (a delayed send). Paying commits
  the stock, and an unpaid order releases it when it expires.

Each one runs on its own (`node test/shop.ts`, from here) or together with
the others (`node serve.ts` in [`packages/e2e/`](../e2e), or
`node serve.ts ledger shop` for a few), on port 9080 or `PORT`:

```sh
pnpm install && pnpm build   # from the repository root
cd packages/e2e && node serve.ts ledger shop                       # the ledger and the shop, on port 9080
# Restate, in another terminal: its image, as docs/start/first-session.md says
npx @restatedev/restate -y deployments register http://host.docker.internal:9080
curl localhost:8080/Ledger/bank/init --json '[8, 1000]'
curl localhost:8080/Warehouse/apple/restock --json '{"id": "first", "qty": 10}'   # orders need stock
curl localhost:8080/Orders/o1/place --json '{"sku": "apple", "qty": 2}'
```

Both run through crashes against a real server in
[the crash test](../e2e/crash.ts) (`pnpm --filter e2e crash`).

For an agent that keeps its state in `ctx.db`, see
[`@restatedev/agents/pi`](../agents/README.md#pi), which runs pi-durable's
storage in the session's database.

## Caveats

- **A shutdown is a restart.** Restate shuts an attempt down once its
  inactivity timeout passes with nothing heard from it, and the next attempt
  runs from the start: when a call it waits for answers, or at once if it
  waits for none. Only work in `ctx.working` or `ctx.stoppable`
  ([long work outside Restate](#long-work-outside-restate)) and the
  database's own calls keep an attempt alive: it sends a heartbeat whenever
  it has been silent for a third of the inactivity timeout that the handler,
  else its object, else the endpoint's default service options set (a
  minute when none does).
  `RESTATE_SESSIONS_HEARTBEAT`, in milliseconds, overrides the interval. A
  timeout set only on the server or through the admin API is not seen by the
  SDK: a deployment that shortens it there must shorten the interval with it.
- **One round trip per commit.** Every commit waits for Restate to apply its
  atomic group, a round trip to the runtime. Statements that commit one by
  one pay it each time, so group them in a transaction.
- **10 GiB per database.** A statement that would grow a key's database past
  that fails with SQLite's "database or disk is full", as an SQL error (a
  `TerminalError`), and `ctx.db` keeps working.
- **Assumptions still to confirm with the runtime.** An atomic group's
  result comes only once it and everything before it are applied. An
  abandoned attempt's actions are never applied after a new attempt starts
  (fencing). State that a read returns is durable. The crash tests kill
  processes, so they check recovery, not durability across a machine crash.

## Not supported

- The object's key/value state, durable steps, timers and awakeables in a session object.
  Put them in a regular `restate.object`, `service` or `workflow`, and call
  it.
- Request/response deployments, such as Lambda. A session object needs a
  bidirectional stream. A handler of `restate.endpoint()` that has none
  (HTTP/1.1, unless built with `{ bidirectional: true }`, or HTTP/2 built
  with `{ bidirectional: false }`) fails the invocation, which pauses it. A
  fetch or Lambda endpoint refuses it.

## Tests

- [`test/`](test): the library's own tests, without a server
  (`pnpm --filter @restatedev/sessions test`): session objects, transactions and
  their sends, views, SQL errors and lost writes.
- [`native/`](native/README.md#build-and-test): the addon's tests
  (`pnpm --filter @restatedev/sessions test:rust`).
- [`e2e/test/`](../e2e/test): against the runtime image, in a container
  (`pnpm --filter e2e test:e2e`): attempts, keep-alive, the stop signal,
  cancellation and suspension as [`docs/semantics.md`](../../docs/semantics.md)
  states them, the protocol's record of each attempt, and the endpoint.
- [`e2e/concurrency.ts`](../e2e/concurrency.ts) and
  [`e2e/crash.ts`](../e2e/crash.ts): against the image's `restate-server`,
  on Linux.

To test a session object of your own, run its handler attempt by attempt
with `invoke` of `@restatedev/sessions/internal` over its state in a `Map`,
as [testing](../../docs/applications/testing.md) shows. Inside this repository,
[`test/support.ts`](test/support.ts) has richer hosts, through crashes and
fencing, which `@restatedev/agents`'s tests use too; it is not part of the
published package.

`@restatedev/sessions/internal` exposes what the tests take apart:

- `invoke`: run a handler for one attempt, over an `AttemptHost` of your own
  (its key, request, `Stop`, the object's state as a `Store`, and calls);
- `contextOf`: a handler's or view's context over such a host;
- `Attempt` and `withAttempt`: an attempt's database, and how a handler ends;
- `open` and `asDatabase`: a database over a store of your own;
- `configOf`: what a session object's attempts get, for attempts of a test's own;
- `lazyDatabase`: a database opened on first use, as `ctx.db` is;
- `Connection`, `ConnectionTransaction` and `Store`: the types of `open`'s
  database, of one of its transactions, and of the store under it;
- `Stop` and `Scope`: an attempt's cancellation, stop signal and keep-alive
  scopes, and one such scope; `Working`, `Stoppable` and `Suspendable` are
  the types of `ctx.working`, `ctx.stoppable` and `ctx.suspendable`;
- `AttemptDriver`, `Vm` and `AttemptShutDown`: an attempt driven on the
  explicit recovery VM, the VM, and the error an attempt Restate shut down
  ends with; `CONTENT_TYPE`, `manifestV6` and `goAway`: the protocol's
  content type, the discovery manifest, and the end of a process's attempts
  on a SIGTERM;
- `HEAD_KEY`: the state key of a database's head.

It also has what a library that runs in the database can use: `Schema`
(tables a library owns, applied where it uses them with
`schema.ensure(ctx.db)`, which fails with a `TerminalError` given a
transaction's `tx`; `ensureSchemas` applies several in one commit), `database` (another database of the same key),
`sdk` (the copy of the Restate
SDK that `@restatedev/sessions` runs, so a library's journaled handlers
serve beside its objects) and `served` (also exported from
`@restatedev/sessions`: what `serve` serves, for an endpoint of your own);
and what an integration of a framework can: `openScope` (a `ctx.stoppable`
scope held open until it is released, for a framework's hooks; `pinned`, a
`ctx.suspendable` inside it does not stop it), and `locateScopes` (to tell
`ctx.suspendable` the scope a framework's hook opened apart from the work it
keeps alive; it returns a function that takes the locator back).

Nothing is kept per process but the native page cache, and the wrapper the
package installs on the SDK's endpoint class. What a session
object is given (its schema) is on its definition, and a
database or transaction this package makes holds its own link to its session.
