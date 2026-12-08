# SQL, views, and schema changes

`ctx.db` uses SQLite-compatible SQL. It is the database of the current object key. If you have worked with Python's SQLite API, the SQL will look familiar and the asynchronous context and lifetime will be new.

| Method                       | Result                             |
| ---------------------------- | ---------------------------------- |
| `query<T>(sql, params)`      | An array of named rows             |
| `get<T>(sql, params)`        | The first named row or `undefined` |
| `values(sql, params)`        | An array of positional rows        |
| `execute(sql, params)`       | A statement with no row result     |
| `transaction(async tx => …)` | The callback's result after commit |

Bind values through `?` parameters. A TypeScript row type describes what you expect from the query. Alias aggregate expressions and columns that share a name.

```ts
const row = await ctx.db.get<{ total: number }>('SELECT coalesce(sum(points), 0) AS total FROM awards');
return row?.total ?? 0;
```

SQL `NULL` maps to `null`, text to `string`, and ordinary integers and real values to `number`. Large integers can come back as `bigint`, which needs an explicit representation if you send it as JSON. Blobs read as `Buffer`, and parameters accept `Uint8Array`. A boolean parameter binds as 0 or 1.

## A view sees one committed head

An exclusive handler can read and write. A view can run alongside it and reads the committed database head supplied when the view invocation starts. The view opens its database on first use, but that lazy open does not move it to the latest writer head.

```mermaid
sequenceDiagram
    participant W as Writer
    participant D as Key database
    participant V as First view
    participant N as New view
    W->>D: Commit version 1
    V->>V: Start with head 1
    W->>D: Commit version 2
    V->>D: Open the supplied head
    D-->>V: Read version 1
    N->>D: Start and read
    D-->>N: Read version 2
```

Use a new view invocation when you need newer data. Old snapshots can become unavailable if writers checkpoint while a view is held open, so keep query views short. A view can call an RPC or issue `ctx.cancel`. Its database remains read-only, including SQL submitted through `query`.

## Change the schema by appending steps

`schema` is a list of SQL statements or async migration functions that receive a transaction. A writer applies missing steps when opening the key. It commits their changes and the schema version together. Editing an already applied step will leave existing keys on the layout they previously installed. Append a step instead.

```ts
schema: [
  'CREATE TABLE notes (id TEXT PRIMARY KEY, text TEXT NOT NULL)',
  'ALTER TABLE notes ADD COLUMN tag TEXT',
],
```

A fresh view can query tables on a key that has never been written. It applies the missing schema to its local read session and discards those changes when the view ends.

## Failures have different retry behavior

SQL rejected by the engine, invalid parameters, duplicate output column names, or a refused database operation surface as a terminal error with a SQL cause. Storage failures normally fail the attempt so Restate can retry. A terminal error after a successful commit leaves that earlier commit in place.

See [Transactions and retry safety](transactions.md) for the application consequences. [Database guide](https://github.com/restatedev/sdk-sessions/blob/23ec4485b90f8100ee09d723e0f45176f0aa50bc/docs/sessions/database.md) · [View snapshot rules](https://github.com/restatedev/sdk-sessions/blob/23ec4485b90f8100ee09d723e0f45176f0aa50bc/docs/sessions/views.md) · [Schema implementation](https://github.com/restatedev/sdk-sessions/blob/23ec4485b90f8100ee09d723e0f45176f0aa50bc/packages/sessions/src/schema.ts).
