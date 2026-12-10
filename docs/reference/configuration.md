# Configuration and limits

Quick reference for every process environment variable, Restate server setting, handler option, error classification, and hard storage/protocol limit in `@restatedev/sessions@0.14.1` and `restate-sdk-shared-core@8.7.4`.

## Worker environment variables

| Variable                     | Default                                             | Read when                        | Description                                                                                                                                                               |
| ---------------------------- | --------------------------------------------------- | -------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `PORT`                       | `9080`                                              | `restate.serve()` / `listen()`   | TCP port for the HTTP/2 endpoint.                                                                                                                                         |
| `RESTATE_SERVE_ONLY`         | unset (all)                                         | `serve()` / `connect()`          | Comma-separated list of service names to expose; unknown names throw at startup.                                                                                          |
| `RESTATE_CONNECT_KEY`        | none                                                | `restate.connect()`              | Authentication key for outbound connect deployments (`connect://<name>`).                                                                                                 |
| `RESTATE_LOGGING`            | SDK default                                         | Process start                    | Log level for `@restatedev/sessions:` runtime logs.                                                                                                                       |
| `RESTATE_SESSIONS_HEARTBEAT` | `floor(inactivityTimeout / 3)` (default `20000` ms) | Per attempt start                | Positive finite heartbeat interval in milliseconds (clamped to `2^31 - 1`). Must be `< serverInactivityTimeout / 2` when server timeout is lowered externally.            |
| `RESTATE_SQL_CACHE`          | enabled                                             | Once per process (first DB open) | Set to `off`, `0`, `false`, or `no` (case-insensitive) to disable `PageCache`.                                                                                            |
| `RESTATE_SQL_CACHE_MEMORY`   | `256MiB`                                            | Once per process                 | `foyer` RAM budget (also bounds `NamespaceCache` and parked `WarmEngine`s). Accepts bytes or `KiB` / `MiB` / `GiB`.                                                       |
| `RESTATE_SQL_CACHE_DISK`     | `1GiB`                                              | Once per process                 | `foyer` local disk cache file size (`KiB` / `MiB` / `GiB` or bytes).                                                                                                      |
| `RESTATE_SQL_CACHE_FILE`     | Unlinked temp file                                  | Once per process                 | Explicit path for the disk cache file (unlinked default vanishes automatically on process exit).                                                                          |
| `RESTATE_SQL_OBJECT_STORE`   | unset (L0 only)                                     | Once per process                 | L1 pack store URL: `s3://`, `gs://`, `az://`, or `file:///`. Uses standard `AWS_*`, `GOOGLE_*`, `AZURE_*` credentials. Give every Restate cluster its own prefix!         |
| `RESTATE_SQL_L0_BYTES`       | `4MiB`                                              | Once per process                 | Max compressed L0 pack + tail bytes in Restate state before promoting packs to L1. `0` sends every checkpoint pack to L1. No-op unless `RESTATE_SQL_OBJECT_STORE` is set. |

> **Invalid SQL env vars** (bad size strings or invalid `RESTATE_SQL_OBJECT_STORE` URL) do not abort Node startup — they fail every database open with an `io::Error` retried by Restate.

## Restate server settings

| Setting                                       | Value / Default | Purpose                                                                                                           |
| --------------------------------------------- | --------------- | ----------------------------------------------------------------------------------------------------------------- |
| `RESTATE_WORKER__INVOKER__INACTIVITY_TIMEOUT` | `1m` (default)  | Idle time before Restate closes an attempt stream (suspends if an RPC/signal is outstanding; restarts otherwise). |

## Handler, object, and endpoint options

Resolution order: **handler options → session object `options` → endpoint `defaultServiceOptions`**.

- **Supported options:** `inactivityTimeout`, `serde` (fallback for `input` / `output` serdes, default JSON), `asTerminalError`, `explicitCancellation`, `hooks` (concatenated: object-or-default followed by handler), `retryPolicy*`, `idempotencyRetention`, `ingressPrivate`, `journalRetention`, `abortTimeout`.
- **Forbidden options (throw at definition or startup):** `state`, `enableLazyState`, `onJournalMismatchErrors`, and `journalValueCodecProvider` on endpoints hosting session objects.

## Error classes and retryability

| Error                                            | Exported?                           | HTTP / Restate code        | Retried by Restate?             | Common causes                                                                                                                         |
| ------------------------------------------------ | ----------------------------------- | -------------------------- | ------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------- |
| `TerminalError`                                  | Yes (`@restatedev/sessions`)        | `0..65535` (default `500`) | **No**                          | Application business errors, `asTerminalError` mappings, input deserialization failure (`400`), agent `unanswered: ...`.              |
| `CancelledError`                                 | Yes (`@restatedev/sessions`)        | `409`                      | **No**                          | Invocation cancelled via `ctx.cancel` or Admin API (subclass of `TerminalError`).                                                     |
| `TerminalError` with `cause.name === 'SqlError'` | `SqlError` is internal              | `500`                      | **No**                          | SQL syntax/constraint error, duplicate column names in `query`/`get`, `ctx.db` called inside transaction, write in view, DB > 10 GiB. |
| `InvalidInput` (extends `TerminalError`)         | Internal (catch as `TerminalError`) | `400`                      | **No**                          | Malformed invocation ID, empty `idempotencyKey`, negative/NaN delay, invalid signal index.                                            |
| Plain `Error` (non-terminal)                     | Built-in                            | `500`                      | **Yes** (respects `retryAfter`) | Transient storage/S3 errors, stale view snapshot (`"... is gone"`), network/provider failures, unhandled bugs.                        |
| `AttemptShutDown` / `AttemptFailed`              | `AttemptShutDown` in `./internal`   | —                          | Handled by VM                   | Stream closed on suspension, shutdown, or SIGTERM `goAway` — `endWith` writes nothing.                                                |

## Hard protocol, SQL, and storage limits

| Limit                                                       | Value                                                                            | Where enforced                                                                                  |
| ----------------------------------------------------------- | -------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------- |
| Maximum SQLite database size per key                        | **10 GiB** (`MAX_FILE_BYTES`)                                                    | `PRAGMA max_page_count` → `SqlError` (`database or disk is full`)                               |
| Maximum uncommitted in-RAM WAL / private state per session  | **256 MiB** (`max_private_bytes`)                                                | `KvIo`                                                                                          |
| Maximum single SQL query result size                        | **64 MiB** (`max_result_bytes`)                                                  | `sql::Engine`                                                                                   |
| Atomic group payload budget                                 | **8 MiB** (`ATOMIC_GROUP_BUDGET`)                                                | `explicit_recovery::commit` (larger commits pre-write overflow chunks before opening the group) |
| Named database (`database(ctx.db, name)`) name format       | `/^[\w.-]{1,64}$/`                                                               | `packages/sessions/src/session.ts`                                                              |
| Internal record name / value limits                         | **255 B** name (not `'db'`), **16 MiB** value                                    | `state` engine                                                                                  |
| Signal index range                                          | `0` .. `0xffffffff` (`u32`)                                                      | `CoreExplicitRecoveryVM` / `AttemptDriver`                                                      |
| Checkpoint triggers                                         | **128** tail entries or **1 MiB** tail bytes                                     | `StateOptions::default()`                                                                       |
| Snapshot retention for concurrent views                     | **2 checkpoints** (`checkpoint` + `previous`)                                    | `v22/head` (`SH23`)                                                                             |
| Process-wide compiled statement cache (`statements::Cache`) | **1,024** programs (`16 MiB`), **256** schemas (`8 MiB`), max **4 KiB** SQL text | `src/sql/statements.rs`                                                                         |
| Coalesced concurrent page reads per query                   | **16** (`MAX_READS_IN_FLIGHT`)                                                   | `KvIo::drive()`                                                                                 |
| Stream close grace wait after final VM message              | **30 s** (`CLOSE_TIMEOUT_MS`)                                                    | `packages/sessions/src/handler.ts`                                                              |

[Operations guide](https://github.com/restatedev/sdk-sessions/blob/760574673a7f575e20eb14ac173c7667672c35b5/docs/sessions/operations.md) · [Native storage README](https://github.com/restatedev/sdk-sessions/blob/760574673a7f575e20eb14ac173c7667672c35b5/packages/sessions/native/README.md) · [Semantics specification](https://github.com/restatedev/sdk-sessions/blob/760574673a7f575e20eb14ac173c7667672c35b5/docs/semantics.md)
