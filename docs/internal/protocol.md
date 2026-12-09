# The persisted outbox and the journaled protocol paths

> **A design record, not documentation.** This describes code that is no longer in this tree. A path written
> `<hash>:<path>` is at that commit (`git show <hash>:<path>`). The rules cited are those of `docs/semantics.md` at
> `3cc91b8f`.

## What it was and what it was for

Until the explicit recovery protocol, session objects ran on shared-core's explicit recovery VM over Restate's
ordinary service protocol, V7 or V8, which carries a journal. Two things followed from that, and both went with the
protocol change (`cefd1cf3`):

- **The outbox.** A Restate send and a database commit were two separate things to Restate: nothing tied a send to
  the commit of the rows that decided it. So `tx.send` (in an exclusive handler's own database) stored the
  transaction's sends in the database's record `outbox`, beside its tables and in the same commit, and made them right
  after the commit's writes, before waiting for the commit's acknowledgement. Restate keeps an attempt's commands in
  order, so the sends were stored if and only if the commit was. A later open made again the sends still in the
  outbox, each with the idempotency key `transaction/<id>/<index>` (a random id per transaction) unless it had one of
  its own, so making one again was dropped; a delayed send kept when it was `due`, so one made again waited only what
  remained. A second commit emptied the outbox before `transaction` resolved. The user-visible surface was `tx.send`
  and its promise: sent once with the commit, never if it rolled back.
- **The journaled paths.** The handler accepted the protocol V7 and V8 only (`servedHere`, `MIN_PROTOCOL`), and the
  addon's state reads that missed the cache were journaled `get`s, since Restate 1.8 negotiated V7 at most and V8's
  ephemeral read was not reachable from a library; every session object declared metadata so that Restate's UI hid
  the database's state entries from the journal view (`dev.restate.tooling.journal.hidden.name.prefix: 'v22/'`, and
  the name `sync`). The e2e scripts ran the `restate-server` release that `@restatedev/restate-server` 1.8.0
  installed.

## Where the last working code is

| What                                       | Paths                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| ------------------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| the outbox                                 | `c7bc08f3:packages/sessions/src/session.ts` (`OUTBOX`, `Outgoing`, `StoredSend`, `encodeOutbox`, `commitOutbox`, `unstored`, `make`, `flush`, `Attempt.transaction`, and the open that makes what is left); the same at `3996a708:packages/sessions/src/session.ts`. `refusedSend` refused `tx.send` in a shared handler or in another database (`database(db, name)`), which had no outbox.                                                                                       |
| its tests                                  | `c7bc08f3:packages/sessions/test/transaction.test.ts`, `c7bc08f3:packages/sessions/test/cancellation.test.ts` ("leaves the outbox empty when the handler catches it and returns", "fails its first call, and makes the sends a crash left unmade as it ends"), `c7bc08f3:packages/sessions/test/transaction-cancel.test.ts` (on the fake runtime: rows and sends agree after a shutdown while the commit's ack is outstanding), `c7bc08f3:packages/sessions/test/database.test.ts` |
| the protocol V7/V8 and the journaled reads | `c7bc08f3:packages/sessions/src/handler.ts` (`servedHere`), `c7bc08f3:packages/sessions/src/session.ts` (`objectStore`, its `get`), `c7bc08f3:packages/sessions/src/object.ts` (`sqlMetadata`, `sqlOptions`), `c7bc08f3:packages/sessions/native/src/vm.rs`, `c7bc08f3:packages/sessions/src/driver.ts`, `c7bc08f3:packages/sessions/src/vm.ts`                                                                                                                                    |
| the design notes of that VM                | `c7bc08f3:packages/sessions/docs/explicit-recovery.md` (the store in Rust on the VM, the `Mutex`, the commit's sync as its head write, the sends between the head write and the wait for its ack)                                                                                                                                                                                                                                                                                  |
| the server the scripts ran                 | `c7bc08f3:packages/e2e/restate-server.ts`, `c7bc08f3:packages/e2e/package.json` (`@restatedev/restate-server` 1.8.0)                                                                                                                                                                                                                                                                                                                                                               |

Removed in `cefd1cf3` (2026-12-04) on the protocol's line, and brought onto this branch by the merge `8f701bb1`.

## What it stood on in `packages/sessions`, and what depended on it

It was part of `packages/sessions`: a database's records beside its tables, stored with a commit (`setRecord`,
`record`, still at `3cc91b8f:packages/sessions/src/database.ts`), the commit's hook run between its writes and its
wait (`withCommit`, still there, used now for a test's store without a VM), and Restate keeping an attempt's commands
in order. What depended on it:

- **The agents layer's steering `taken`** rode the transaction that stored the steered message, through the outbox, so
  the companion heard of it once and only once it was stored ([turns.md](turns.md#commits-per-turn-and-what-rides-them),
  [interruptions.md](interruptions.md#how-it-held)).
- **pi's batched commits**: a send made in a savepoint was made by the real commit whatever the savepoint did
  ([batched-commits.md](batched-commits.md)).
- **`reset(tx)`** kept the outbox while it dropped every table ([sessions-seams.md](sessions-seams.md), seam 11).

## The ground moved

- **A commit is one atomic group of the protocol**: its pages, its head and, after them, its sends; Restate applies all
  or none (S-2, S-31). Nothing is stored for later, nothing is made again, and a send keeps only its own idempotency
  key: this package gives it none (S-31). A transaction that writes nothing makes its sends in a group of their own. So
  what the outbox guaranteed (a send if and only if its commit) holds by construction, and what it added (a send made
  again by a later open) no longer happens.
- **A send Restate would refuse** (an empty idempotency key) fails the commit with a `TerminalError` (400), and the
  group is dropped with its rows (S-31).
- **No journal**: no state read is journaled, there is no journal view to hide the database from.
- **Only the runtime image serves the protocol** (`ghcr.io/restatedev/restate:1.8.2-sessions`); no Restate release does yet, so the CI job that ran
  the suites on the newest release was dropped ([testing.md](testing.md#e2e-suites-and-ci-jobs)).

## What was learned the hard way

- **Make the sends between the commit's writes and the wait for its acknowledgement**, not after the wait: whatever
  fails the wait (the attempt's end) then comes after them, and Restate's order of commands makes them stored exactly
  when the commit is (`c7bc08f3:packages/sessions/src/session.ts`, `Attempt.transaction`'s doc comment).
- **Empty the outbox right after the commit**, not at the handler's end: left until then, the sends would be made again
  by an attempt that resumes after a long wait (an approval), past the idempotency retention that drops a repeat
  (same comment).
- **A shared handler and another database have no outbox**, so `tx.send` there was refused rather than made without
  the guarantee; on this branch S-31 says where a send may ride.

## Known problems at the time of removal

None recorded in code. The design note's TODO, reading with V8's ephemeral get once a release shipped it, was overtaken
by the protocol change.

## A checklist to bring it back

There is nothing to bring back while session objects run on the explicit recovery protocol: the atomic group is the
outbox's guarantee. If a transport without atomic groups ever had to be served again:

1. Restore the outbox from `c7bc08f3:packages/sessions/src/session.ts` (the record, the keys
   `transaction/<id>/<index>`, the open that makes what is left, the flush after the commit) and its tests.
2. Re-add `refusedSend` for shared handlers and other databases, and state in S-31 which path a send takes.
3. Restore `servedHere` for V7/V8, the journaled `get`, and `sqlMetadata`, from `c7bc08f3`, with a Restate release to
   test against.
