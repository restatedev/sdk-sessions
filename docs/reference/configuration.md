# Configuration and limits

The options a session object takes, the errors a handler sees, and the limits of a database. The environment variables
a process reads are in [operations](../applications/operations.md#environment-variables), and Restate's inactivity
timeout (`RESTATE_WORKER__INVOKER__INACTIVITY_TIMEOUT`, a minute by default) in [long work](../sessions/long-work.md).

## Handler, object, and endpoint options

A handler's option wins over its object's, which wins over the endpoint's `defaultServiceOptions`.

- The SDK's handler and object options apply, among them `inactivityTimeout`, `serde` (JSON by default), `asTerminalError`, `explicitCancellation`, `hooks`, the retry policy, `idempotencyRetention` and `ingressPrivate`.
- Refused when the object is defined or the endpoint bound: `state`, `enableLazyState` and `onJournalMismatchErrors`, and on an endpoint that serves a session object, `journalValueCodecProvider`.

## Error classes and retryability

| Error                                            | Exported?                           | Code                  | Retried by Restate?            | Common causes                                                                                                                         |
| ------------------------------------------------ | ----------------------------------- | --------------------- | ------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------- |
| `TerminalError`                                  | Yes (`@restatedev/sessions`)        | its `errorCode` (500) | no                             | Application business errors, `asTerminalError` mappings, input deserialization failure (`400`), agent `unanswered: ...`.              |
| `CancelledError`                                 | Yes (`@restatedev/sessions`)        | `409`                 | no                             | Invocation cancelled via `ctx.cancel` or Admin API (subclass of `TerminalError`).                                                     |
| `TerminalError` with `cause.name === 'SqlError'` | `SqlError` is internal              | `500`                 | no                             | SQL syntax/constraint error, duplicate column names in `query`/`get`, `ctx.db` called inside transaction, write in view, DB > 10 GiB. |
| `InvalidInput` (extends `TerminalError`)         | Internal (catch as `TerminalError`) | `400`                 | no                             | Malformed invocation ID, empty `idempotencyKey`, negative/NaN delay, invalid signal index.                                            |
| Plain `Error` (non-terminal)                     | Built-in                            | `500`                 | yes, after `retryAfter` if set | Transient storage/S3 errors, stale view snapshot (`"... is gone"`), network/provider failures, unhandled bugs.                        |
| `AttemptShutDown` / `AttemptFailed`              | `AttemptShutDown` in `./internal`   | —                     | no: the attempt already ended  | Restate ended the attempt (a suspension, a shutdown, a SIGTERM); nothing is written.                                                  |

## Limits

| Limit                                                       | Value                                                                | Where enforced                                                                                  |
| ----------------------------------------------------------- | -------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------- |
| Maximum SQLite database size per key                        | 10 GiB (`MAX_FILE_BYTES`)                                            | `PRAGMA max_page_count` → `SqlError` (`database or disk is full`)                               |
| Maximum uncommitted in-RAM WAL / private state per session  | 256 MiB (`max_private_bytes`)                                        | `KvIo`                                                                                          |
| Maximum single SQL query result size                        | 64 MiB (`max_result_bytes`)                                          | `sql::Engine`                                                                                   |
| Atomic group payload budget                                 | 8 MiB (`ATOMIC_GROUP_BUDGET`)                                        | `explicit_recovery::commit` (larger commits pre-write overflow chunks before opening the group) |
| Named database (`database(ctx.db, name)`) name format       | `/^[\w.-]{1,64}$/`                                                   | `packages/sessions/src/session.ts`                                                              |
| Internal record name / value limits                         | 255 B name (not `'db'`), 16 MiB value                                | `state` engine                                                                                  |
| Signal index range                                          | `0` .. `0xffffffff` (`u32`)                                          | `CoreExplicitRecoveryVM` / `AttemptDriver`                                                      |
| Checkpoint triggers                                         | 128 tail entries or 1 MiB tail bytes                                 | `StateOptions::default()`                                                                       |
| Snapshot retention for concurrent views                     | 2 checkpoints (`checkpoint` + `previous`)                            | `v22/head`                                                                                      |
| Process-wide compiled statement cache (`statements::Cache`) | 1,024 programs (`16 MiB`), 256 schemas (`8 MiB`), max 4 KiB SQL text | `src/sql/statements.rs`                                                                         |
| Coalesced concurrent page reads per query                   | 16 (`MAX_READS_IN_FLIGHT`)                                           | `KvIo::drive()`                                                                                 |
| Stream close grace wait after final VM message              | 30 s (`CLOSE_TIMEOUT_MS`)                                            | `packages/sessions/src/handler.ts`                                                              |
