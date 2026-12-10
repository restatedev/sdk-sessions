# Operations

This page is for running session objects in production: how to serve them, the environment variables a process reads,
where a database's bytes live, and the limits to plan for.

## Serving

`restate.serve` serves session objects and the SDK's services, virtual objects and workflows alike, each once:

<!-- from: packages/examples/docs/operations.ts#serve -->

```ts
// On PORT, 9080 by default. RESTATE_SERVE_ONLY=counter serves only the services it names.
await restate.serve(counter, clock);
```

- `RESTATE_SERVE_ONLY=a,b` deploys one program in parts. A name it lists that the program does not serve throws.
- `restate.connect({ services, name })` connects out to Restate instead of listening. `name` is the deployment you
  register (`connect://name`), and the key is `RESTATE_CONNECT_KEY`. The server must accept deployments that connect
  out, and, as for every session object, serve the explicit recovery protocol: ask whoever runs a hosted server whether it does. Use it
  rather than the SDK's own `connect`: it honours `RESTATE_SERVE_ONLY` and refuses a `restate.remote` handle.
- For another port or server, bind what `restate.served` lists to the SDK's endpoint:

<!-- from: packages/examples/docs/operations-endpoint.ts#endpoint -->

```ts
const endpoint = restate.endpoint();
for (const service of restate.served([counter])) endpoint.bind(service);
await endpoint.listen(9081);
```

- The endpoint's own settings work as for the SDK: `defaultServiceOptions`, and `withIdentityV1(key)` to verify
  Restate's request signatures. A request whose signature does not verify is answered 401 and runs nothing.
- At a SIGTERM the process ends its attempts under way with a shutdown, which Restate restarts at once (on another
  process, in a rolling deploy), and answers 503 to new ones while it goes away.

## When things go wrong

- A session object needs a bidirectional stream. An endpoint that would serve one over request/response (an HTTP/1.1
  handler built without `{ bidirectional: true }`) fails discovery, so Restate cannot register it. A fetch or Lambda
  endpoint refuses its invocations with a `TerminalError`.
- A Restate without the explicit recovery protocol (any release so far) cannot register
  a deployment with a session object, and an invocation of another protocol gets an HTTP 415: the handler never runs.
- A size variable that is not a size, or an object store URL that names no store, fails every database open with
  its message. The process keeps serving and the invocations are retried: check its log.
- Session objects are routed only on endpoints built from the copy of `@restatedev/restate-sdk` that
  `@restatedev/sessions` imports. An endpoint from another copy (a CommonJS one, or a second copy of the package) fails
  the handler with a terminal error that says so. Import `restate` from `@restatedev/sessions` alone.
- A handler that Restate runs again every inactivity timeout (a minute by default), each time logging the warning
  below, waits with nothing keeping it alive: put the wait in `ctx.working` or `ctx.stoppable`. If Restate's inactivity
  timeout is shorter, set `RESTATE_SESSIONS_HEARTBEAT` below half of it.
- A view that fails with "is gone" now and then held its snapshot while the handlers made two more checkpoints: keep
  views short ([views](../sessions/views.md)).
- A statement that fails with "database or disk is full" found the database at its limit: delete rows, or a LangGraph
  thread (`deleteThread`).

The package logs through the endpoint's logger (`setLogger`; by default the console, at `RESTATE_LOGGING`'s level), each
line starting with `@restatedev/sessions:`:

- a warning for an attempt that failed and is retried, with its invocation id and the error's name and message (a
  database open that fails on a bad variable is one). An attempt that Restate ended first (a suspension, a shutdown)
  logs nothing, whatever the handler throws afterwards;
- a warning for a handler's attempt that Restate ended after hearing nothing from it for its inactivity timeout, with
  nothing keeping it alive and nothing of Restate's to wait for: Restate runs the handler again at once, and would
  without end ([long work](../sessions/long-work.md#what-keeps-an-attempt-alive)). A suspension, a SIGTERM, a cancellation, a kill
  or a pause logs no such line;
- a warning for an attempt the VM failed (a protocol failure), with its message;
- a warning for a request refused with 401 (its signature does not verify; the line names the path) or 415;
- an error for an invocation that could not be served at all, which is answered 500 with a fixed text: the line has
  the reason;
- a line when a SIGTERM ends the attempts under way.

The package adds no input, output, header, object key or SQL parameter to a line; an error's message is logged as it
is.

## Environment variables

| Variable                     | Default                             | What it does                                                                                                 |
| ---------------------------- | ----------------------------------- | ------------------------------------------------------------------------------------------------------------ |
| `PORT`                       | `9080`                              | The port of `restate.serve`.                                                                                 |
| `RESTATE_SERVE_ONLY`         | every service                       | The services to serve, by name, separated by commas.                                                         |
| `RESTATE_SESSIONS_HEARTBEAT` | ⅓ of `inactivityTimeout`, else 20 s | The heartbeat interval in milliseconds ([long work](../sessions/long-work.md)), read when an attempt starts. |
| `RESTATE_SQL_CACHE`          | on                                  | `off`, `0`, `false` or `no` turns the page cache off.                                                        |
| `RESTATE_SQL_CACHE_MEMORY`   | `256MiB`                            | The page cache's memory; it also bounds the database states and idle engines kept.                           |
| `RESTATE_SQL_CACHE_DISK`     | `1GiB`                              | The page cache's disk file size.                                                                             |
| `RESTATE_SQL_CACHE_FILE`     | a temporary file, removed once open | The page cache's file.                                                                                       |
| `RESTATE_SQL_OBJECT_STORE`   | none                                | A URL (`s3://`, `gs://`, `az://`, `file:///`) for large databases.                                           |
| `RESTATE_SQL_L0_BYTES`       | `4MiB`                              | How much of a database's checkpoints stays in Restate before moving to the store.                            |

Sizes are bytes, or a number with `KiB`, `MiB` or `GiB`. The `RESTATE_SQL_` variables are read once per process, at
the first database open. Keep twice `RESTATE_SESSIONS_HEARTBEAT` below Restate's inactivity timeout.

## Where the data lives

- A key's database is stored in the object's Restate state, under keys that start with `v22/`. The handlers have no
  other state.
- A commit writes the pages it changed as an entry of a tail, then the head that points to it, and waits for Restate to
  acknowledge the head's write. Now and then a commit folds the tail into a checkpoint, whose packs never change.
- An invocation starts with only the database's head preloaded; a read that misses the page cache fetches the pages
  from the object's state. The explicit recovery protocol keeps no journal: what an attempt read is not recorded for
  the next.
- **The page cache** keeps, per process, the pages read and written and each database's state as of its last head.
  An attempt reads the stored head and fetches from Restate only the ranges the cache lacks. The cache keys include the
  database's random id, so one process can serve several Restate clusters.
- **The object store.** With `RESTATE_SQL_OBJECT_STORE` set, a database whose checkpoint packs in Restate pass
  `RESTATE_SQL_L0_BYTES` moves them to the store at a checkpoint; Restate keeps the head, the tail and the manifests.
  Credentials come from the provider's own variables (`AWS_*`, `GOOGLE_*`, `AZURE_*`). Once a database has moved
  packs, every process that serves it needs the same URL. Give each Restate cluster its own path: a database deletes
  the packs under its directory that its head does not need.
- A checkpoint the store fails leaves the commit in the tail, in Restate. The next is tried at a later commit, at
  longer intervals after each failure (up to one in 64), until the store answers again.

[The storage engine](../architecture/storage-engine.md) has the layout in full.

## Limits

- A Restate with the explicit recovery protocol: the image `ghcr.io/restatedev/restate:1.8.2-sessions`
  ([getting started](../start/first-session.md#run-it)); Node 24 or later; `@restatedev/restate-sdk` 1.18.2, which the
  package pins.
- One writer per key: handlers run one at a time per key, and views beside them.
- No key/value state, `run`, `sleep`, awakeables or promises in a session object. Put them in a `restate.object`,
  `restate.service` or `restate.workflow`, and call it. A session object refuses the SDK's `restate.handlers.*`, and
  the `state`, `enableLazyState` and `onJournalMismatchErrors` options (on a handler, the object or the endpoint's
  default service options), when it is defined. An endpoint that serves one refuses a `journalValueCodecProvider`.
- Each commit is one round trip to Restate. Group statements in a transaction.
- A session that runs `PRAGMA`, `ATTACH`, `DETACH` or a `TEMP` statement is not kept for the key's next attempt in
  the process: the next one opens the database afresh.
- A database holds up to 10 GiB, according to the storage (sdk-shared-core); a statement past it fails with "database
  or disk is full" as an SQL error.

## Exactly

- [S-38](../semantics.md#how-an-attempt-ends): another protocol is answered 415.
- [S-9](../semantics.md#keep-alive): the heartbeat interval.
- [S-6](../semantics.md#attempts): the preloaded head.
- [A-1](../semantics.md#restate), [A-4](../semantics.md#restate), [A-10](../semantics.md#restate): one writer per key,
  the inactivity timeout, the protocol and acknowledged writes.
