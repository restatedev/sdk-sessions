# End-to-end tests

The tests against a real Restate server. The script suites start the binary
`RESTATE_SERVER` names ([`restate-server.ts`](restate-server.ts)), with
`RESTATE_EXPERIMENTAL_ENABLE_EXPLICIT_RECOVERY_PROTOCOL=true`: it must have
the explicit recovery protocol, so take the `restate-server` of the image
below, as CI does. It is a Linux binary (x64 or
arm64, glibc 2.39 or later), so the script suites run on Linux only; on
macOS, run them in a Linux container, or run the tests of [`test/`](test)
(`pnpm --filter e2e test:e2e`), which start the image itself:

```sh
id=$(docker create ghcr.io/restatedev/restate:session-objects-protocol)
docker cp "$id:/usr/local/bin/restate-server" ./restate-server && docker rm "$id"
RESTATE_SERVER=$PWD/restate-server pnpm --filter e2e concurrency
```

Without `RESTATE_SERVER` a suite fails at once, saying so. `leak` and
`packaging` start no server. Each package's own tests, which need no server,
are in its `test/` directory (`pnpm test` at the root runs them all).

- [`test/`](test): session objects on the explicit recovery protocol against
  the runtime as a container image, through testcontainers
  (`pnpm --filter e2e test:e2e`, about 40 s): attempts and their record
  (restart, suspension, a SIGTERM, a call answered to the next attempt,
  signals, invocation state, spans and the commits under them, malformed ids,
  a refused send, what the package logs), a saga's compensation,
  transactions under a cancellation, the spans of a pi turn, of a
  LangGraph turn and of an OpenCode turn, a pi tool that waits for a person's decision, the README's orders example run as a
  process of its own (a failed attempt, then one killed with its process), and the endpoint (discovery, a
  path prefix, 415, request signatures). The image is
  `RESTATE_IMAGE`, by default `ghcr.io/restatedev/restate:session-objects-protocol`
  (pulled if missing), which the runtime's "Build Docker image" workflow
  builds from its `session-objects-protocol` branch; for a local build, run
  `just docker-local-fedora` in the runtime's repository and point
  `RESTATE_IMAGE` at it. Without Docker (or Podman's socket) or the image,
  the run fails under CI (`CI` set), since a run whose every test is skipped
  would pass; elsewhere it warns and skips every test.
- [`crash.ts`](crash.ts): the sessions of
  [`@restatedev/sessions`'s tests](../sessions/test) (the ledger, the shop, and
  the bank of one account per key), through crashes: the services abort at
  random, the server is killed twice, transfers are cancelled, and views are
  read all along (`pnpm --filter e2e crash`). The ledger and the shop's
  services run in two processes behind one deployment, one with a small page
  cache, and take turns; the bank's, in two more behind another. Every random
  choice comes from a seed it prints (`ABORT_SEED`), and `SOAK_MINUTES=n`
  makes it a soak that also checks memory, where a process aborts at random
  only once it has run `SOAK_MIN_LIFE_MS` (default 2000). A request that gets
  no answer fails with what holds its key: the invocation that started, those
  queued behind it, and what the one that started waits for.
  [`serve.ts`](serve.ts) serves them all, or some (`node serve.ts ledger shop`).
- [`versions.ts`](versions.ts): a session object across deployments: an
  invocation queued behind another runs on the deployment registered by the
  time it starts, a schema step runs once per key, and a rollback and a roll
  forward keep the database working (`pnpm --filter e2e versions`).
- [`concurrency.ts`](concurrency.ts): the context without journal replay
  (`pnpm --filter e2e concurrency`).
- [`explicit-recovery.ts`](explicit-recovery.ts): a session object on the
  explicit recovery protocol: its commit is one atomic group, nothing runs as a journaled `run`,
  work in `ctx.working` past the inactivity timeout finishes in one attempt,
  and outside it the attempt is shut down
  (`pnpm --filter e2e explicit-recovery`).
- [`turns.ts`](turns.ts): the turn semantics of
  [`docs/semantics.md`](../../docs/semantics.md) for pi, LangGraph and OpenCode side by side, each check naming
  the rule ids it shows: model requests, a tool's work and a tool's calls kept
  alive past the inactivity timeout, a call in `ctx.suspendable` suspending
  and woken by its result, cancellations during a request,
  a call, a tool's work and a suspension, with the history after each, Restate
  and the service processes killed mid-turn, queued messages, history reads
  beside a turn, a turn left by a killed invocation, and a model that fails
  (`pnpm --filter e2e turns`, about two minutes). The services are the
  integrations' slow test services (`packages/agents/test/slow.ts`,
  `slow-langgraph.ts`, `slow-opencode.ts`), with scripted models, each in a
  process of its own, on ports 9185, 9186 and 9187. The
  server's inactivity timeout is 3 seconds and the services' heartbeat 750 ms
  (`RESTATE_SESSIONS_HEARTBEAT`), in place of a minute and 20 seconds, so that
  "longer than the inactivity timeout" is 6 seconds; the file's header says
  what must be longer than what for each check to keep its meaning. A failed
  run keeps the server's and the services' logs, and prints their directory.
  Each check's label begins with the ids of `docs/semantics.md` it shows
  (`[C-1, S-22, C-10] …`), as do the labels of `explicit-recovery.ts`,
  `concurrency.ts` and `crash.ts`'s tagged assertions; section 8 of the
  specification is generated from them (`packages/agents/test/semantics.test.ts`).
- [`real-model.ts`](real-model.ts): the same shape with a real model (OpenAI,
  as the example in `packages/examples/basic` is wired), not in CI: a session
  object per integration with a tool that calls a slow callee, the turns,
  cancellations and a crash whose histories a provider must accept
  (`OPENAI_API_KEY=… pnpm --filter e2e real-model`; without the key it says so
  and exits 0). Its services run on ports 9188 and 9189, with Restate's default
  inactivity timeout and heartbeat.
- [`leak.ts`](leak.ts): an attempt's VM is freed once the attempt ends,
  without a Restate server: the test drives the VM in its own process
  (`pnpm --filter e2e leak`).
- [`suspensions.ts`](suspensions.ts): what Restate recorded of suspensions
  (the attempt record): `turns` reads what woke each suspended invocation,
  and `crash` prints how many there were. `concurrency`, `crash` and `turns`
  end by asking Restate whether an invocation of one of their session objects
  is left suspended, which would wait for a result nothing is left to send,
  or otherwise unfinished. `concurrency` gives its
  server an inactivity timeout of its own (1 second). `crash` passes its
  environment to the server unchanged, so a short timeout set there reaches
  it:
  `RESTATE_WORKER__INVOKER__INACTIVITY_TIMEOUT=40ms pnpm --filter e2e crash`.
- [`bench.ts`](bench.ts): SQL in sessions: latency, throughput and stored
  bytes, for databases up to 100 MB (`pnpm --filter e2e bench [out.json]`).
- [`packaging.ts`](packaging.ts): the packages as a user installs them,
  without a Restate server: packed, linted (publint, Are the Types Wrong?),
  and installed with npm into a project with pi, whose integration loads and
  type-checks in a session object, while the LangGraph and OpenCode entries
  name the package they lack; then LangGraph's packages, after which
  `withLangGraph` loads and type-checks too, and OpenCode's, after which
  `withOpenCode` does; then the tutorial, copied out of the tree
  and installed with npm from the same tarballs: its lessons type-check, and
  lesson 1 answers discovery (`pnpm --filter e2e packaging`).

## Running them

- The suites take ports 8080 and 9070 (Restate), and 9132 and 9180 to 9194 (the services): run them one at a time.
  `crash` and `concurrency` refuse to start while a Restate server already listens, and `crash` while a service's port
  is taken.
- `crash.ts` gives each of its four service processes a page cache file under the temporary directory: 1 GiB, sparse,
  or 8 MiB for the processes with the small cache. A failed run keeps that directory, with every process's log, and
  prints its path.
- `crash.ts` prints the seed of its random aborts; a failed run prints it again, to run it once more with the same
  aborts. With `SOAK_MINUTES` it runs in rounds until then, over as many keys as you give it, and checks every service
  process's memory. The memory check reads `/proc`, so it runs on Linux only; elsewhere the soak checks everything
  else.

```sh
ABORT_SEED=1234 pnpm --filter e2e crash
SOAK_MINUTES=45 CRASH_ORDERS=300 CRASH_MOVES=600 CRASH_ACCOUNTS=100 pnpm --filter e2e crash
```
