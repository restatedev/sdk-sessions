# Test coverage

What each test covers. The suites and how to run them are in the
[README](README.md#build-and-test) and in [`packages/e2e`](packages/e2e/README.md).

## What is covered

| Layer                               | Where                                     | What it checks                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               | Depth                                                                                     |
| ----------------------------------- | ----------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ----------------------------------------------------------------------------------------- |
| Storage and SQL engine (Rust)       | sdk-shared-core's `src/{state,sql}/tests` | Two seeded campaigns: random SQL or state changes under random faults (errors before or after a request, cancellations, crashes keeping any prefix of the writes, an S3 that loses or delays writes), checked after every reopen against a model or a reference engine. Targeted tests for corruption, cancellation, races, readers beside a writer, a stale page cache with other writers, eviction, garbage collection, limits, failpoints                                                                                                                                                                                                                 | Strong. The campaigns run in sdk-shared-core                                              |
| The package (TypeScript, no server) | `packages/sessions/test`                  | `ctx.db`, transactions, which errors are terminal and which retried, schema steps, views, other databases per key, `tx.send` through crashes, the attempt's driver over a VM, cancellation, keep-alive scopes and `ctx.suspendable`                                                                                                                                                                                                                                                                                                                                                                                                                          | Good                                                                                      |
| Against a real server               | `packages/e2e`                            | `crash.ts`: 60 orders over 3 warehouses, 160 ledger transfers and 120 bank transfers, with the services SIGKILLed at random state requests and the server killed twice; the books must balance and every transfer move money once. `concurrency.ts`: concurrent awaits, suspension, cancellation. `versions.ts`: a session object across deployments, a schema step once per key, a rollback and a roll forward. `explicit-recovery.ts`: a commit acked, nothing journaled as a run, `ctx.working` past the inactivity timeout in one attempt, and the attempt shut down outside it. `bench.ts`: latency, throughput and stored bytes, measured, not checked | Good for about 4 minutes of `crash` and a few dozen keys in CI; nightly, a 45-minute soak |
| Without a server                    | `packages/e2e`                            | `identity.ts`: a deployment that verifies request signatures runs a signed invocation and refuses the others. `leak.ts`: an attempt's VM is freed once the attempt ends. `packaging.ts`: the packages packed, linted and installed as a user gets them                                                                                                                                                                                                                                                                                                                                                                                                       | Good                                                                                      |
| Framework integrations              | `packages/ai/test`                        | Each framework's turn through a crash in a tool, on scripted models; pi-durable's and LangGraph's storage suites                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             | Good; real models are for examples, by design                                             |

## History (2–3 November 2026)

What the coverage was, and the plan that closed its gaps, as written then.
The suites, the packages and the SDK version have changed since.

### Status (2 November 2026)

Status of `main` at 7eadb1c, run on 2 November 2026 (Node 24.22.2, Rust 1.97):
every suite passes. Lint 2m; TypeScript tests 1,015 (905 agents, 106 sessions,
4 examples) in 49s; Rust 144 in 1m (the 5 ignored are doc examples); e2e
`concurrency` 8s, `tools` 12s, `crash` 2m47s with the server killed twice and
the agents' process restarted up to 32 times.

Since then, the high-level agents were removed: `packages/ai` holds the
framework integrations (pi, LangGraph, OpenCode), each
tested without a server on scripted models, and `crash.ts` runs the sessions
alone (the ledger, the shop and the bank), the agents' prompts in it replaced
by ledger transfers that clients send.

### Status (3 November 2026)

The plan below is implemented:

| #     | Where                                                          | State                                                                                             |
| ----- | -------------------------------------------------------------- | ------------------------------------------------------------------------------------------------- |
| 1     | `crash.ts`, `sessions/test/random.ts`, `faults.ts`             | Done: `ABORT_SEED`, printed at the start and on failure                                           |
| 2     | sdk-shared-core, which runs the campaigns                      | Done                                                                                              |
| 3     | `e2e/versions.ts`, in PR CI                                    | Done                                                                                              |
| 4     | `sessions/test/bank.ts`, `crash.ts`                            | Done, with a TerminalError after a commit, a resend past idempotency retention, and cancellations |
| 5     | `native/src/node.rs`, `PageCacheConfig::sized`                 | Done: `RESTATE_SQL_CACHE_MEMORY`, `RESTATE_SQL_CACHE_DISK`, `RESTATE_SQL_CACHE=off`               |
| 6     | `src/sql/tests/integration/cache.rs` (sdk-shared-core)         | Done: truncated, overwritten and deleted cache files                                              |
| 7     | `crash.ts` (a rotating proxy in front of `shop`, `shop-small`) | Done                                                                                              |
| 8     | `crash.ts` (views read all along; `Account/slowStatement`)     | Done; whether a slow view hits "is gone" in a given run is not asserted                           |
| 9     | `crash.ts` `SOAK_MINUTES`; `nightly.yml` (`soak`, 45 minutes)  | Done                                                                                              |
| 10–12 | `nightly.yml` (`restate-latest`, `platforms`, `bench`)         | Done; the SDK is not in the matrix: the package pins it for its internals                         |
| +     | `schema.test.ts`                                               | A failing schema step: done                                                                       |

What the new tests found out:

- **A cancellation could hold back a committed transaction's sends
  indefinitely** (the soak, then `transaction.test.ts`). A cancellation that
  reached a commit as it synced ended the session after the commit was
  stored but before its `tx.send`s were made. No attempt follows a cancelled
  invocation, so they waited in the outbox for the key's next invocation, which
  may never come: in the soak, a transfer debited one account and never
  credited the other. Fixed: a transaction's sends are made right after
  its commit's writes, before it awaits anything, so a cancellation of that
  await comes after them; and an attempt whose session a failure ended opens
  it again as it ends, which empties the outbox.

- **A queued invocation is pinned to a deployment when it starts, not when
  it is sent** (`versions.ts`). So no invocation runs old code on a newer
  schema of its key, except after a rollback.
- **A rollback leaves a data step's work undone** (`versions.ts`). Rows that
  the old code wrote during a rollback never get the step, since it ran
  before them and runs once. A step that fills a column should be safe to
  find rows it never saw, or be a new step.
- **A failing schema step is terminal** (`schema.test.ts`): every invocation
  of a key that lacks it fails, not retried, until a fixed version is
  deployed.
- **The page cache's memory bound is loose at tiny sizes**: 64 KiB of memory
  held 211 KB, as a frame can be larger than a shard's share.
- **A damaged or deleted cache file never made a read wrong.**
- `crash.ts` takes about 4 minutes (3 before): the proxy cuts connections every
  3 seconds, and the bank, the views and a second shop process add work.
- **The soak livelocked its own shop**, every night: a process aborts at
  its share of every invocation's requests, so over 100 accounts the bank's
  retries killed the shop processes about 3 times a second (median life
  332 ms), and a write of `Warehouse/plum`, which every plum order goes
  through, took up to 250 attempts. An order queued behind it waited out the
  client's 300 s. The bank now runs in processes of its own, a soak's
  processes live at least 2 s before a random abort (`ABORT_AFTER_MS`), and
  a request that gets no answer names what holds its key.

### Gaps, as found

The gaps before the plan ran; the status table above says what closed each.

Ranked by what a failure would cost users, and by what no other layer catches.

1. **Versions.** No test registers a second deployment with a new schema step
   while invocations of the first are queued or running on the same key.
   The sessions README says a step added later runs once on each key's
   database.
2. **Nothing runs long.** The longest run is 3 minutes, so memory and
   page-cache growth, checkpoints and garbage collection under sustained load,
   and rare crash timings are never exercised against a server.
3. **Few keys, and money moves inside one key.** The ledger is one key. No
   test moves state between keys while processes crash, and nothing runs
   thousands of keys in one process.
4. **The page cache is never evicted or wiped end to end.** The e2e data is a
   few MB against a 256 MiB cache; a wipe only happens together with a crash;
   nothing truncates or deletes the cache file under a live process; and each
   service is served by one process, so two warm caches never alternate on a
   key against a real server. Only the cache's file location is configurable.
5. **Views run only beside idle handlers in e2e.** `crash.ts` reads `status`
   and `report` after the handlers are done. A view polled while a handler
   commits many times, and a view that outlives the owner's checkpoints
   (fails with "is gone", retried) are covered in Rust only.
6. **Crashes are not reproducible.** `faults.ts` aborts on `Math.random()`;
   a CI failure of `crash.ts` cannot be replayed.
7. **Few campaign seeds in CI.** 12 and 4 by default; a nightly run with
   hundreds is cheap.
8. **One server and SDK version** (restate-server 1.8.0, SDK 1.18.1), and the
   selector depends on SDK internals. A breaking upgrade shows only after the
   bump.
9. **One platform.** The suites run on Linux x64; macOS and arm64 get the
   packaging smoke test only.
10. **No performance regression check.** `bench.ts` and the Rust benches exist
    but nothing runs or compares them.

### The plan

Small PRs, in this order. "PR CI" runs on every push; "nightly" is a new
workflow, on a schedule and on demand, with logs uploaded on failure.

| #   | Change                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   | Checks                                                                           | Runs                   | Size   |
| --- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | -------------------------------------------------------------------------------- | ---------------------- | ------ |
| 1   | **A seed for `crash.ts`.** `ABORT_SEED` (default random, printed at the start) drives `faults.ts` and the client's choices; a failure names the seed to replay                                                                                                                                                                                                                                                                                                                                                                                                           | Reproducibility of every later crash run                                         | PR CI                  | Small  |
| 2   | **Nightly campaigns.** `STATE_SEEDS=1000`, `SQL_CAMPAIGN_SEEDS=500`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      | Rare interleavings in the storage engine                                         | Nightly                | Small  |
| 3   | **Two deployments.** In `e2e/versions.ts`: v1 holds key `k` in a long handler (awaiting a slow journaled `Helper`), several more invocations of `k` and of fresh keys are queued, v2 registers with one more schema step (a new table and a new column), then everything drains. Assert: every invocation completed on one deployment, the step ran once per key, v2 reads v1's commits, and a v1 invocation that ran after v2 on the same key (if Restate pins at creation) worked on the wider schema. The test pins down which deployment a queued invocation runs on | Gap 1                                                                            | PR CI                  | Medium |
| 4   | **A bank across keys.** `Account` session object, one key per account; `transfer` moves money by calling the other key with an idempotency key and records the transfer id on both sides, in `crash.ts` beside the ledger. Assert: total money conserved, every transfer applied exactly once on both keys, no transfer applied on one side only                                                                                                                                                                                                                         | Gap 3 (calls between keys under crashes; the harder half of "safe to run twice") | PR CI                  | Medium |
| 5   | **Cache settings.** `RESTATE_SQL_CACHE_MEMORY` and `RESTATE_SQL_CACHE_DISK` (bytes; `0` disables the cache) next to `RESTATE_SQL_CACHE_FILE`, documented in the native README. `crash.ts` gets a run with a 1 MiB cache so most reads miss and eviction happens under crashes                                                                                                                                                                                                                                                                                            | Gap 4 (eviction end to end)                                                      | PR CI                  | Small  |
| 6   | **A wiped cache under a live process** (Rust). Delete and truncate the cache file, and fail its writes, under an open `PageCache` with sessions running. Reads stay correct (served from the store), the process never serves bad bytes or dies                                                                                                                                                                                                                                                                                                                          | Gap 4 (fail safe)                                                                | PR CI                  | Small  |
| 7   | **Two processes per service.** `crash.ts` serves the ledger and the shop from two processes behind one deployment (Restate alternates), so a warm cache meets another writer's commits on a real server                                                                                                                                                                                                                                                                                                                                                                  | Gap 4 (the Rust `other_writers_never_leave_the_cache_stale` case, end to end)    | PR CI                  | Medium |
| 8   | **Views under load.** In `crash.ts`, a client polls `status` and `report` continuously while orders run; assert every answer is a committed state (monotone order status, books that balance at each read). Plus a view that sleeps across two checkpoints of its key: it fails with "is gone" and Restate retries it to a good answer                                                                                                                                                                                                                                   | Gap 5                                                                            | PR CI                  | Small  |
| 9   | **Soak mode.** `crash.ts` with `SOAK_MINUTES`, `KEYS` (thousands of orders and accounts), a server kill on a schedule, the tiny cache of #5 and the two processes of #7; RSS of every service process logged every minute and asserted below a bound at the end; the same invariants checked at the end                                                                                                                                                                                                                                                                  | Gap 2                                                                            | Nightly, 30-60 minutes | Medium |
| 10  | **Version matrix.** The e2e suites against the pinned restate-server and against the latest release (and the SDK's latest), allowed to fail, with a summary in the job                                                                                                                                                                                                                                                                                                                                                                                                   | Gap 8                                                                            | Nightly                | Small  |
| 11  | **Platform matrix.** The TypeScript sessions tests and `e2e/concurrency.ts` on macOS and arm64 Linux                                                                                                                                                                                                                                                                                                                                                                                                                                                                     | Gap 9                                                                            | Nightly                | Small  |
| 12  | **Benchmarks on a schedule.** `bench.ts` and `cargo bench` nightly, numbers published as a job artifact; thresholds only once a few weeks of numbers show the noise                                                                                                                                                                                                                                                                                                                                                                                                      | Gap 10                                                                           | Nightly                | Small  |

Order of value: #1 and #2 first (an afternoon, and they make the rest
debuggable); #3 and #4 next (correctness users rely on); then #5 to #9 (the
cache and the soak, which build on each other); #10 to #12 when convenient.

### Review of the earlier proposal, and additions

Changes to what was proposed in conversation:

- **The versions test is more specific, and partly a question.** Under
  exclusivity, v2 cannot touch a key while a v1 invocation holds it, so "v1
  code on a v2 schema" happens only if Restate pins a queued invocation to a
  deployment at creation rather than at its first attempt. The test
  establishes which.
- **The cache work is split in three** (#5 settings, #6 wipe, #7 two
  processes) instead of one, so each PR is reviewable, and the soak (#9)
  composes them rather than duplicating them.
- **The bank across keys records the transfer on both sides.** A transfer that
  is applied on one key and not the other is the bug worth finding; the
  invariant must look at both, not at the total alone.

Additions not in the earlier proposal:

- **Views under load and the "is gone" retry on a real server** (#8). The
  README promises the retry; nothing checks it end to end.
- **Cancellation and kill during crashes.** `concurrency.ts` cancels, but never
  while processes crash. #9 should cancel a random share of invocations
  mid-handler and kill some through the admin API, and assert the invariants
  still hold (a cancelled transfer either applied on both sides or neither).
- **A `TerminalError` after a commit, end to end.** The sessions README states the commit
  stays; a small case in #4 (a transfer that commits, then throws terminally)
  makes it a test.
- **A failing schema step.** I found no test of a step that fails midway on an
  existing key (bad SQL in step 3 of 3): the key must stay usable by the
  previous version, and a fixed step must apply once. A unit test in
  `schema.test.ts`, with #3.
- **A database grown to 100 MB under crashes.** `bench.ts` grows databases to
  100 MB but checks nothing; the soak (#9) should grow a few keys that far so
  checkpoints and compaction run under crashes against a server.
- **Idempotency retention.** A caller that resends after the retention
  (`idempotencyRetention` set to seconds in the test) starts a new invocation;
  the handler's own record of the business id must still make it a no-op.
  Small, in #4.

Not planned, on purpose: real models in tests (scripted models are the rule),
and tests of Restate itself (the
server's own guarantees are its project's to test; these tests check what the
package builds on them).
