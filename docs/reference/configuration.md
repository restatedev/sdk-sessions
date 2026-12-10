# Configuration and limits

The options a session object takes, the errors a handler sees, and the limits of a database. The environment variables
a process reads are in [operations](../applications/operations.md#environment-variables), and Restate's inactivity
timeout (`RESTATE_WORKER__INVOKER__INACTIVITY_TIMEOUT`, a minute by default) in [long work](../sessions/long-work.md).

## Handler, object, and endpoint options

A handler's option wins over its object's, which wins over the endpoint's `defaultServiceOptions`.

- The SDK's handler and object options apply, among them `inactivityTimeout`, `serde` (JSON by default), `asTerminalError`, `explicitCancellation`, `hooks`, the retry policy, `idempotencyRetention` and `ingressPrivate`.
- Refused when the object is defined or the endpoint bound: `state`, `enableLazyState` and `onJournalMismatchErrors`, and on an endpoint that serves a session object, `journalValueCodecProvider`.

## Errors

| A handler sees                                    | Retried | For example                                                                                      |
| ------------------------------------------------- | ------- | ------------------------------------------------------------------------------------------------ |
| `TerminalError` (its `errorCode`, 500 by default) | no      | your own; input that does not deserialize (400); an agent's `unanswered: …`                      |
| `CancelledError` (409), a `TerminalError`         | no      | its invocation was cancelled ([cancellation](../sessions/cancellation.md))                       |
| `TerminalError` whose `cause.name` is `SqlError`  | no      | SQL the engine rejects, a write in a view, `ctx.db` inside a transaction body, a full database   |
| `TerminalError` of code 400                       | no      | an invocation id that does not parse, an empty idempotency key, a negative delay, a bad index    |
| any other error                                   | yes     | a storage or network failure, a view's snapshot that is gone; after `retryAfter`, if it has one  |
| the attempt's end                                 | no      | Restate ended the attempt (a suspension, a shutdown): what the handler does next reaches nothing |

## Limits

| Limit                             | Value                                   | Past it                                                    |
| --------------------------------- | --------------------------------------- | ---------------------------------------------------------- |
| A key's database                  | 10 GiB                                  | the statement fails: "database or disk is full", SQL error |
| A transaction's uncommitted pages | 256 MiB                                 | the write fails and ends the database's session            |
| One statement's result            | 64 MiB                                  | the read fails and ends the database's session             |
| A named database's name           | `^[\w.-]{1,64}$`                        | `database` throws a `TerminalError`                        |
| A signal's index                  | 0 to 2^32−1                             | the read rejects with code 400                             |
| A view's snapshot                 | while the handlers make two checkpoints | "is gone", retried ([views](../sessions/views.md))         |
