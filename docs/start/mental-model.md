# Concepts

This page explains the model of a session object: the object, its keys, their databases, handlers, views and attempts.
Read it once before the task pages; [getting started](first-session.md) has the code these words describe.

## Object, key, database

```mermaid
flowchart LR
    subgraph Restate
        subgraph notes ["session object notes"]
            A["key alice: a database, in the object's state"]
            B["key bob: a database, in the object's state"]
        end
    end
    H1["handler add, key alice"] -- "writes, one at a time" --> A
    V1["view list, key alice"] -- "reads a snapshot" --> A
    V2["view list, key alice"] -- "reads a snapshot" --> A
    H2["handler add, key bob"] -- "writes" --> B
```

- A **session object** is defined with `restate.sessionObject`. It is a kind of its own, beside the SDK's services,
  virtual objects and workflows, in the same program.
- Each **key** (`alice`, `bob`) has its own SQLite-compatible **database**, `ctx.db`. It is stored in Restate with the
  object's state, so there is no database server to run. The database is the key's only state.
- `schema` lists the statements that create each key's tables, applied once per key.

## Handler and view

- A **handler** runs exclusively per key: Restate runs one invocation of a key's handlers at a time, and queues the
  others. Only handlers write.
- A **view** runs beside the handlers, whenever it is called, and only reads. It reads the database as committed when
  its invocation started.
- A handler's context has `key`, `request`, `db`, `rpc`, `send`, `cancel`, `working`, `stoppable`, `suspendable` and
  `invocation` (its invocation's own storage and signals: [signals](../sessions/signals.md)). A view's has `key`,
  `request`, a read-only `db`, `rpc` and `cancel`.
- Neither has the object's key/value state, `run`, `sleep` or awakeables. Journaled work goes in a regular Restate service
  or object, which a handler calls.

## Invocation and attempt

An **invocation** is one request to a handler or a view, from its start to its result. An **attempt** is one run of it
on your process. An invocation has one attempt, or more after a failure.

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
- This is the difference from a journaled Restate handler: nothing is replayed. A handler is correct when running it
  again from the top gives the right result, which usually means recording a stable id with its writes. The diagram's
  `add` does not, and stores the note twice ([retries](../sessions/retries.md)).
- A commit is durable once its promise resolves. A wait on another service can **suspend** the invocation, holding no
  process; the attempt that resumes it also starts from the first line ([long work](../sessions/long-work.md)).

## Exactly

- [Terms](../semantics.md#1-terms): invocation, attempt, retry, handler, view, suspension.
- [S-1](../semantics.md#attempts), [S-2](../semantics.md#attempts): each attempt runs from the first line, and finds the
  database as committed.
- [S-4](../semantics.md#attempts), [S-5](../semantics.md#attempts), [S-6](../semantics.md#attempts): handlers and views, a
  view's context and its snapshot.
- [A-1](../semantics.md#restate): one exclusive invocation per key at a time.
