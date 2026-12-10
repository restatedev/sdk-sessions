# The mental model

This page explains the model of a session object: the object, its keys, their databases, handlers, views, invocations
and attempts, and what a retry finds. Read it once before the other chapters;
[your first session object](first-session.md) has the code these words describe.

## Object, key, database

```mermaid
flowchart TB
    O["session object notes"] --> KA["key alice"]
    O --> KB["key bob"]
    KA --> QA["queue: one handler at a time"]
    QA --> HA["handler add (reads and writes)"]
    HA --> DA[("alice's database")]
    VA["view list (reads a snapshot)"] --> DA
    KB --> QB["queue: one handler at a time"]
    QB --> HB["handler add"]
    HB --> DB[("bob's database")]
```

- A **session object** is defined with `restate.sessionObject`. It is a kind of its own, beside the SDK's services,
  virtual objects and workflows, in the same program.
- Each **key** (`alice`, `bob`) has its own SQLite-compatible **database**, `ctx.db`. It is stored in Restate with the
  object's state, so there is no database server to run. The database is the key's only state.
- `schema` lists the statements that create each key's tables, applied once per key.

## Handler and view

- A **handler** runs exclusively per key: Restate runs one invocation of a key's handlers at a time, and queues the
  others. Only handlers write. Another key's handler runs at the same time.
- A **view** runs beside the handlers, whenever it is called, and only reads. It reads the database as committed when
  its invocation started.
- A handler's context has `key`, `request`, `db`, `rpc`, `send`, `cancel`, `working`, `stoppable`, `suspendable`,
  `span` and `invocation` (its invocation's own storage and signals: [signals](../sessions/signals.md)). A view's has
  `key`, `request`, a read-only `db`, `rpc` and `cancel`.
- Neither has the object's key/value state, `run`, `sleep` or awakeables. Journaled work goes in a regular Restate
  service or object, which a handler calls.

## Invocation and attempt

An **invocation** is one request to a handler or a view, from its start to its result, named by `ctx.request.id`. An
**attempt** is one run of it on your process, numbered by `ctx.request.attempt`. An invocation has one attempt, or
more after a failure.

```mermaid
sequenceDiagram
    participant C as caller
    participant R as Restate
    participant P as your process
    C->>R: notes/alice/add "Buy milk"
    R->>P: attempt 1
    P->>R: commit: INSERT
    Note over P: the process dies
    R->>P: attempt 2: runs add from its first line
    P->>R: commit: INSERT
    P-->>R: result
    R-->>C: result
```

- Every attempt runs the function from its first line, with a new context. It finds what earlier attempts committed to
  the database, and nothing else: no JavaScript state, no results of earlier calls.
- Restate starts another attempt after a crash, an error that is not a `TerminalError`, or a shutdown of an attempt
  it heard nothing from for its inactivity timeout.
- A commit is durable once its promise resolves. A wait on another service can **suspend** the invocation, holding no
  process; the attempt that resumes it also starts from the first line ([long work](../sessions/long-work.md)).

## Explicit recovery, not replay

A journaled Restate handler (a service, a virtual object or a workflow of `@restatedev/restate-sdk`) records each
`ctx.run`, call and sleep in a journal, and after a crash replays the handler against it. A session object's handler
runs on Restate's explicit recovery protocol: nothing is replayed, and a retry starts from the first line against the
database as committed.

|                        | Journaled handler                                 | Session object                                                   |
| ---------------------- | ------------------------------------------------- | ---------------------------------------------------------------- |
| State                  | key/value (`ctx.get`, `ctx.set`)                  | a SQL database per key (`ctx.db`)                                |
| After a crash          | replays the journal; the code must be determinate | runs again from the first line, against what was committed       |
| A side effect, once    | `ctx.run` journals its result                     | a row recorded with the write, or a call with an idempotency key |
| A message with a write | a send journaled after the state change           | `tx.send`, committed with the transaction                        |
| Long work of its own   | inside `ctx.run`                                  | inside `ctx.working` or `ctx.stoppable`                          |
| Code it runs           | determinate code                                  | any async TypeScript, an agent framework's loop included         |

A handler is correct when running it again from the top gives the right result, which usually means recording a stable
id with its writes. The diagram's `add` does not, and stores the note twice ([retries](../sessions/retries.md)).

## Three ways back to the same key

1. **A retry of the same invocation**: the same `ctx.request.id`, a higher `ctx.request.attempt`. A write recorded under
   `ctx.request.id` is found, and not made again.
2. **A new invocation with the same id of your own**: a new `ctx.request.id`, but the same order id, message id or
   grant id in the input (a client that sent its request twice). A write recorded under that id is found.
3. **A new invocation with a new id**: the next piece of work on the key, which finds everything committed before it.

Agents add two terms. A **conversation** is what an agent framework stores in a key's database; a **turn** is one
`ask`, from a message to its answer ([agents](../agents/README.md)).

## Exactly

- [Terms](../semantics.md#1-terms): invocation, attempt, retry, handler, view, suspension.
- [S-1](../semantics.md#attempts), [S-2](../semantics.md#attempts): each attempt runs from the first line, and finds the
  database as committed.
- [S-3](../semantics.md#attempts): `ctx.request.id` and `ctx.request.attempt`.
- [S-4](../semantics.md#attempts), [S-5](../semantics.md#attempts), [S-6](../semantics.md#attempts): handlers and views,
  a view's context and its snapshot.
- [A-1](../semantics.md#restate): one exclusive invocation per key at a time.
