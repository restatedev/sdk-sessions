# The SQL engine

Above the storage engine is the SQL engine of `restate-sdk-shared-core`: `turso_core`, Turso's SQLite-compatible engine
in Rust, over a file layer of its own (`KvIo`). This page shows how a statement reads pages, what a commit writes, and
what the process keeps between attempts.

## Two files

| File            | Kept in                                                   | Holds                                  |
| --------------- | --------------------------------------------------------- | -------------------------------------- |
| `object.db`     | the storage engine's file `db`: 4 KiB pages, up to 10 GiB | the database                           |
| `object.db-wal` | memory only, up to 256 MiB                                | a transaction's pages until it commits |

```mermaid
flowchart TB
    Query["a statement or transaction"] --> Turso["turso_core"]
    Turso -->|"reads and writes"| KvIo["KvIo"]
    KvIo -->|"up to 16 reads at once"| State["file db: page cache, L0, L1"]
    KvIo --> Wal["the WAL, in memory"]
    Wal -->|"at commit: wal_checkpoint(TRUNCATE)"| Commit["one atomic group to Restate"]
```

- A read that the WAL, the open state or the cache can answer is answered at once. The others are queued and
  fetched up to 16 at a time, so a scan over cold pages makes batches of requests, not one per page.
- Before a commit compresses its pages, the engine zeroes the unused space of each B-tree page (left by deleted rows),
  so a page's diff against its previous image holds only what changed.
- A view's session is query-only (`PRAGMA query_only`). The schema it applies to a key never written stays in its
  memory and ends with it.

## A commit

1. The WAL is folded into `object.db`, in memory.
2. The changed pages go to the storage engine as one tail entry ([the layout](storage-engine.md#the-layout)).
3. The writes, the head and the transaction's `tx.send`s go in one atomic group named `commit`, under the span the
   commit runs in, so Restate's UI shows it there. Pages past the group's 8 MiB go first
   ([the VM](explicit-recovery.md#the-vm)).
4. A transaction that wrote nothing and sent something makes a `commit` group of its sends alone.

## What the process keeps

- **Statements in place.** A statement runs first on the JS thread. If it needs more (opening the database, compiling,
  a page not in memory, a commit, or a statement that once took 250 µs or more), it moves to the addon's threads, and
  the JS thread goes on.
- **Engines between attempts.** An attempt that ends with nothing open, at the key's last head, and that ran no
  `PRAGMA`, `ATTACH`, `DETACH` or `TEMP` statement, parks its engine in the page cache's memory (64 MiB of it at most).
  The key's next attempt at that head opens a connection on it, without reading the schema again.
- **Compiled statements, across keys.** Keys with the same schema share compiled statements: up to 1024 of them, for
  up to 256 schemas. Schema changes and connection-state statements (`PRAGMA`, `ATTACH`, `DETACH`, `TEMP`, `ANALYZE`,
  `VACUUM`, `REINDEX`, `EXPLAIN`) are never shared.

Next: [the API map](../reference/api.md).
