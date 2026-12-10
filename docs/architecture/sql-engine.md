# Embedded SQL execution and caching

Sitting right above the tiered `state` engine is the **`sql` engine** — an unmodified pure-Rust SQLite-compatible database engine (**`turso_core` 0.8.2**, from the Turso/Limbo project) coupled to Restate via a custom async virtual filesystem (`KvIo`), a warm-engine pool, a low-latency Node.js thread fast path, and a process-wide shared compiled statement cache.

## `KvIo`: running SQLite over an async KV store with an in-RAM WAL

Traditional SQLite assumes synchronous POSIX `pread`/`pwrite` syscalls against a local disk file and a durable `-wal` file. `restate-sdk-shared-core` adapts `turso_core::IO` cleanly to async cloud storage using **`KvIo`**, which exposes two virtual files:

| Virtual file             | Backing store                                                                              | Why                                                                                                                                                              |
| ------------------------ | ------------------------------------------------------------------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `object.db` (file 0)     | `state::File` `"db"` (4 KiB pages, up to **10 GiB**, enforced via `PRAGMA max_page_count`) | Durable paged database backed by L0 Restate KV, L1 Object Store, and `PageCache`.                                                                                |
| `object.db-wal` (file 1) | **Purely in-RAM** (never persisted to Restate!)                                            | Holds uncommitted pages during a transaction (capped at **`max_private_bytes = 256 MiB`**); WAL truncation drops blocks directly from memory without tombstones. |

```mermaid
flowchart TB
    Query["SQL Query / Transaction"] --> Turso["turso_core 0.8.2 (VDBE + B-tree)"]
    Turso -->|"enqueue read/write ops"| KvIo["KvIo Queue"]
    KvIo -->|"drive(): up to 16 concurrent reads"| State["state::File ('db') -> PageCache / L0 / L1"]
    KvIo -->|"sync in-RAM WAL"| Wal["In-RAM object.db-wal (<= 256 MiB)"]
    Wal -->|"PRAGMA wal_checkpoint(TRUNCATE) + tidied()"| Commit["state::Mutation::flush() -> Restate AtomicGroup"]
```

### Non-blocking `step()` and coalesced parallel reads

When `turso_core` executes a query, its VDBE calls `KvIo` to enqueue page reads without blocking:

- **`IO::step()` is strictly non-blocking:** it immediately serves any page already resident in the preloaded header blocks, the in-RAM WAL, or the local overlay.
- **`KvIo::drive()` executes async I/O:** it drains the queued operations on the async task, **coalescing up to `MAX_READS_IN_FLIGHT = 16` consecutive page reads in parallel** via `join_all` (with writes, truncates, and syncs acting as strict ordering barriers). That turns cold multi-page B-tree index scans over S3 or Restate KV into parallel batches instead of serial round trips!

### B-tree gap zeroing (`tidied()`)

SQLite B-tree pages contain a cell-pointer array growing forward from the page header, cell payloads growing backward from the end of the page, and an **unallocated gap** (plus interior freeblocks) in the middle that often holds stale bytes from deleted rows.

Right before compressing dirty pages on commit, `KvIo::flush_into()` runs **`tidied()`**, which parses SQLite B-tree page headers (types `2, 5, 10, 13`, accounting for the 100-byte database header on page 1) and **zeroes out all unallocated gaps and interior freeblock payloads**. That keeps zstd prefix diffs deterministic and dramatically smaller — shrinking tail entries and Restate KV bandwidth!

### Read-only views in RAM

When a view opens via `Open::reader()`, `VmStore` sets `reader = true` and `State` never flushes, while the JS session layer (`packages/sessions/src/session.ts`) executes `PRAGMA query_only = 1` on the connection to reject write statements at parse/execution time. Ephemeral schema initialization on untouched keys stays strictly inside `KvIo`'s private RAM overlay and disappears when the view finishes.

## The commit path: fusing SQL, records, `tx.send`, and spans

When an autocommit statement or `ctx.db.transaction` commits:

1. `Engine::commit()` executes a cached **`PRAGMA wal_checkpoint(TRUNCATE)`** purely in RAM (asserting `busy == 0`, `log == checkpointed`, and `wal_len() == 0`), folding every dirty WAL page into `object.db`.
2. `KvIo::flush_into()` runs `tidied()` on every dirty page and hands them — along with any updated named records — to `state::Mutation::flush()`.
3. On the Explicit Recovery VM, `node.rs` attaches a `WithCommit { sends, parent_span }` payload to `VmStore` guarded by an RAII **`CommitGuard`** (ensuring cleanup even if the future is dropped on cancellation).
4. `VmStore::commit()` calls `begin_commit()` (writing any puts exceeding the 8 MiB `ATOMIC_GROUP_BUDGET` first), writes remaining puts + deletes + `v22/head`, appends every buffered **`tx.send`** inside the exact same `AtomicGroup`, and closes the group with `name = "commit"` and `parent_span` so it nests inside your active `ctx.span` in Restate's UI!
5. If a transaction performed **no SQL writes** but queued `tx.send` calls, `VmStore::commit_alone()` emits those sends in their own standalone `"commit"` atomic group.

## Three layers of execution speed

To make hot SQLite reads feel almost like local in-memory lookups — even inside Node.js — the native engine layers three optimizations:

### 1. In-place Node.js thread fast path (`call::answer`)

Spawning a Tokio task and hopping back to the libuv event loop via `ThreadsafeFunction` adds microseconds of latency on every single SQL query. Instead, `packages/sessions/native/src/call.rs` polls every SQL future **once inline on the Node.js thread** (`Waker::noop()` inside `catch_unwind`):

- If the data is hot in RAM and finishes quickly, **`Poll::Ready` resolves immediately on the JS thread with zero Tokio task spawns!**
- If the engine detects `outside_task()` before any heavy work — opening a database, compiling a new SQL statement, flushing to Restate, measuring schema, reading a nonresident page, exceeding 64 VDBE steps, or running a statement whose historical max duration reached **`QUICK_IN_PLACE = 250 µs`** — it yields (`Poll::Pending`), and `call::answer()` seamlessly hands the future off to a Tokio worker thread so the Node event loop is never blocked!

### 2. `WarmEngine` parking across invocations

Opening a fresh SQLite database normally requires re-reading and parsing `sqlite_schema` into in-memory B-tree/table metadata. When a handler finishes cleanly (`Database::save()`):

- If the session has no open transaction, no dirty pages, is still at the namespace's latest flushed head, and never executed session-mutating statements (`PRAGMA`, `ATTACH`, `DETACH`, or `TEMP`), `Engine::park()` closes the `Connection` (clearing `last_insert_rowid()` and per-connection state) and **parks the warm `Arc<turso_core::Database>` + `Arc<KvIo>` inside `PageCache`** (weighted at `4 MiB + 16 × schema_bytes`, bounded by `parked_bytes = 64 MiB`).
- The next invocation on that key at the same head grabs the parked engine and opens a fresh `Connection` in microseconds — skipping schema parsing entirely!

### 3. Process-wide shared compiled statement cache (`statements::Cache`)

Even across **thousands of distinct keys** (such as 10,000 different users running the same `assistant` session object), every key shares the exact same schema and executes the exact same SQL queries (`SELECT ... FROM notes`, `INSERT INTO langgraph_checkpoints ...`). Compiling SQL text to Turso VDBE bytecode once per key would waste huge amounts of CPU and RAM.

`src/sql/statements.rs` solves this with a **process-wide LRU `statements::Cache`** that shares compiled `Arc<turso_core::PreparedProgram>` bytecode across _every_ key and session with an identical schema:

| Property                               | Exact mechanism                                                                                                                                                                                                                                             |
| -------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Schema identity (`SchemaId`)**       | Byte-for-byte interned snapshot of **(1)** `SELECT type, name, tbl_name, rootpage, sql FROM sqlite_schema ORDER BY rowid` (so differing root pages never collide), **(2)** `PRAGMA schema_version`, and **(3)** `page_size`. _(Not `PRAGMA user_version`!)_ |
| **Cache bounds (`Limits::default()`)** | Up to **1,024 compiled programs** (`16 MiB` total, max `256 KiB` / program, max `4 KiB` SQL text) across up to **256 distinct schemas** (`8 MiB` total, max `1 MiB` / schema). Evicting a schema cascades to its programs.                                  |
| **Safe instantiation**                 | `statements::instantiate()` re-stamps `PrepareContext::from_connection` and allocates a fresh subtransaction atomic per session so connections never share mutable execution state.                                                                         |
| **Excluded statements**                | DDL (`CREATE`/`DROP`/`ALTER`), connection-state commands (`PRAGMA`/`ATTACH`/`DETACH`/`TEMP`), and `ANALYZE`/`VACUUM`/`REINDEX`/`EXPLAIN` bypass the shared cache and invalidate per-session cached statements (up to `256` per session) on rollback.        |

Together, these three layers — **shared compiled bytecode**, **`WarmEngine` parking**, and **in-place JS polling over `foyer` RAM/disk caching** — let a single Node.js worker serve thousands of isolated SQLite session keys at sub-millisecond hot query latency while retaining full Restate durability.

Next, consult the complete [API map](../reference/api.md) and [Configuration and limits](../reference/configuration.md) reference chapters.

[Native call fast path (`call.rs`)](https://github.com/restatedev/sdk-sessions/blob/760574673a7f575e20eb14ac173c7667672c35b5/packages/sessions/native/src/call.rs) · [Native SQL & commit bridge (`node.rs`)](https://github.com/restatedev/sdk-sessions/blob/760574673a7f575e20eb14ac173c7667672c35b5/packages/sessions/native/src/node.rs) · [Native addon manifest (`Cargo.toml`)](https://github.com/restatedev/sdk-sessions/blob/760574673a7f575e20eb14ac173c7667672c35b5/packages/sessions/native/Cargo.toml)
