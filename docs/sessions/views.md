# Views

A view is an entry of a session object that only reads, and runs beside the handlers instead of waiting for them. This
page shows how to read a key's database while a handler of the same key is writing it, and what a view sees.

## Example

`load` writes for a long time; `progress` answers at once, whatever `load` is doing:

<!-- from: packages/examples/docs/views.ts#load -->

```ts
async function load(ctx: restate.SessionContext, lines: string[]) {
  for (const [n, text] of lines.entries()) {
    // Each statement commits on its own, so a view that starts later sees the lines so far.
    await ctx.db.execute('INSERT OR IGNORE INTO lines (n, text) VALUES (?, ?)', [n, text]);
  }
  return lines.length;
}
```

<!-- from: packages/examples/docs/views.ts#progress -->

```ts
async function progress(ctx: restate.ViewContext) {
  // The database as committed when this view's invocation started.
  const row = await ctx.db.get<{ done: number }>('SELECT count(*) AS done FROM lines');
  return row?.done ?? 0;
}
```

<!-- from: packages/examples/docs/views.ts#object -->

```ts
const imports = restate.sessionObject({
  name: 'imports',
  schema: ['CREATE TABLE lines (n INTEGER PRIMARY KEY, text TEXT NOT NULL)'],
  handlers: { load },
  views: { progress },
});
```

```sh
curl localhost:8080/imports/a/load --json '["one", "two", "three"]'
curl localhost:8080/imports/a/progress
```

## What a view sees

```mermaid
sequenceDiagram
    participant H as handler load (exclusive)
    participant DB as the key's database
    participant V as view progress (shared)
    H->>DB: commit line 0
    H->>DB: commit line 1
    V->>DB: starts: its snapshot is the head as of now
    H->>DB: commit line 2
    V->>DB: SELECT count(*)
    DB-->>V: 2: line 2 is not in the snapshot
```

- A handler is registered as an exclusive handler of its object, a view as a shared one. Restate runs one
  handler per key at a time, and views beside it.
- A view reads one snapshot: the database as committed when its invocation started. Every read of the view sees the
  same snapshot, whatever the handlers commit meanwhile. To see newer commits, call the view again: a view that polls
  in a loop sees the same rows every time.
- A view that is still reading after the handlers made further checkpoints since its snapshot fails with "is gone", a
  storage error, which Restate retries on a newer snapshot. The storage keeps the last two checkpoints. Keep views
  short.
- A view opens the database on its first call: one that only calls `ctx.cancel` never opens it.
- A key that has never been written reads as empty tables: the view applies the schema in its own session, which
  stores nothing.

## What a view can do

- `ctx.key`, `ctx.request`, `ctx.db` with `query`, `get` and `values`, `ctx.rpc` and `ctx.cancel`. Nothing else: no
  `send`, `working`, `stoppable`, `suspendable`, `invocation`, `execute` or `transaction`.
- A writing statement through `query` fails with an SQL error, which reaches the view as a `TerminalError`: the view's
  database is read-only.
- `ctx.cancel` lets a view stop a handler of its own key ([cancellation](cancellation.md#example)).
- A name is either a handler or a view, not both.

## Exactly

- [S-4](../semantics.md#attempts): handlers exclusive, views shared.
- [S-5](../semantics.md#attempts): a view's context, and its read-only database.
- [S-6](../semantics.md#attempts): one snapshot, as of the invocation's start; "is gone".
- [S-7](../semantics.md#attempts): a view opens the database on its first call.
- [A-1](../semantics.md#restate), [A-12](../semantics.md#restate): one exclusive invocation per key; the head sent
  with the invocation's start.
