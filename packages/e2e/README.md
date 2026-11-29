# End-to-end tests

The tests against a real Restate server: the release that
`@restatedev/restate-server` installs ([`restate-server.ts`](restate-server.ts)),
or the binary `RESTATE_SERVER` names. `identity`, `leak` and `packaging` start
no server. Each package's own tests, which need no server, are in its `test/`
directory (`pnpm test` at the root runs them all).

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
- [`identity.ts`](identity.ts): a deployment that verifies request
  signatures, which every `connect` is, without a Restate server: the test
  sends the invocations itself. A signed invocation of a session
  object runs and answers, under a deployment prefix too; an unsigned one,
  one signed for another handler and one with an expired token are each
  refused with a 401 before the handler runs
  (`pnpm --filter e2e identity`).
- [`explicit-recovery.ts`](explicit-recovery.ts): a session object on the
  explicit recovery VM: its commit is acked, nothing is journaled as a run,
  work in `ctx.working` past the inactivity timeout finishes in one attempt,
  and outside it the attempt is shut down
  (`pnpm --filter e2e explicit-recovery`).
- [`turns.ts`](turns.ts): the turn semantics of
  [`docs/semantics.md`](../../docs/semantics.md) for pi, LangGraph and
  OpenCode, each check naming the rule ids it shows: model requests, a tool's
  work and a tool's calls kept alive past the inactivity timeout, a call in
  `ctx.suspendable` suspending (pi, LangGraph), cancellations during a request,
  a call, a tool's work and a suspension, with the history after each, Restate
  and the service processes killed mid-turn, queued messages, history reads
  beside a turn, a turn left by a killed invocation, and a model that fails
  (`pnpm --filter e2e turns`, about a minute and a half). The services are the
  integrations' slow test services (`packages/ai/test/slow*.ts`), with a
  scripted model, each in a process of its own on ports 9185 to 9187. The
  server's inactivity timeout is 3 seconds and the services' heartbeat 750 ms
  (`RESTATE_SESSIONS_HEARTBEAT`), in place of a minute and 20 seconds, so that
  "longer than the inactivity timeout" is 6 seconds; the file's header says
  what must be longer than what for each check to keep its meaning. A failed
  run keeps the server's and the services' logs, and prints their directory.
  Each check's label begins with the ids of `docs/semantics.md` it shows
  (`[C-1, S-22, C-10] …`), as do the labels of `explicit-recovery.ts`,
  `concurrency.ts` and `crash.ts`'s tagged assertions; section 8 of the
  specification is generated from them (`packages/ai/test/semantics.test.ts`).
- [`real-model.ts`](real-model.ts): the same shape with a real model (OpenAI,
  as the examples in `packages/examples/basic` are wired), not in CI: a session
  object per integration with a tool that calls a slow callee, the turns,
  cancellations and a crash whose histories a provider must accept
  (`OPENAI_API_KEY=… pnpm --filter e2e real-model`; without the key it says so
  and exits 0). Its services run on ports 9188 to 9190, with Restate's default
  inactivity timeout and heartbeat.
- [`leak.ts`](leak.ts): an attempt's VM is freed once the attempt ends,
  without a Restate server: the test drives the VM in its own process
  (`pnpm --filter e2e leak`).
- [`suspensions.ts`](suspensions.ts): what `concurrency` and `crash` ask
  Restate at their end: whether it suspended an invocation on its cancel
  signal alone, which only a cancellation resumes. `concurrency` gives its
  server an inactivity timeout of its own (1 second). `crash` passes its
  environment to the server unchanged, so a short timeout set there reaches
  it:
  `RESTATE_WORKER__INVOKER__INACTIVITY_TIMEOUT=40ms pnpm --filter e2e crash`.
- [`bench.ts`](bench.ts): SQL in sessions: latency, throughput and stored
  bytes, for databases up to 100 MB (`pnpm --filter e2e bench [out.json]`).
- [`packaging.ts`](packaging.ts): the packages as a user installs them,
  without a Restate server: packed, linted (publint, Are the Types Wrong?),
  and installed with npm into a project with pi alone, whose integration
  loads and type-checks in a session object, the other integrations failing
  for their missing frameworks (`pnpm --filter e2e packaging`).
