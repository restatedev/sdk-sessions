# Session objects on Restate

This repository adds a library to the [Restate](https://restate.dev)
TypeScript SDK, and integrations of agent frameworks with it:

- **[`@restatedev/sessions`](packages/sessions/README.md)** gives every key of a
  virtual object its own SQL database. We call these _session objects_, or
  _sessions_ for short. The database lives in Restate's state, so there is no
  separate database to run.
- **[`@restatedev/ai`](packages/ai/README.md)** puts the storage of an
  agent framework in a session's database: pi, LangGraph and OpenCode, each
  used through its own API in a handler of yours.

The documentation, in the order a developer needs it, starts at [`docs/README.md`](docs/README.md).

If you are new to this, start with [the tutorial](packages/template/README.md).
It builds a wallet one idea per file, from a plain virtual object up to an
assistant on pi that keeps its conversation in a session object of its own,
one per user.

The specification of both, rule by rule, with what tests each rule and what
each relies on, is [`docs/semantics.md`](docs/semantics.md).

## Session objects

A session object is a virtual object with a `schema` and a database,
`ctx.db`. Each key (`alice`, `bob`, …) gets its own SQLite-compatible
database of up to 10 GiB. This one keeps notes per user
([`examples/basic/notes.ts`](packages/examples/basic/notes.ts)):

```ts
import * as restate from '@restatedev/sessions';

const notes = restate.sessionObject({
  name: 'notes',
  // Creates each key's database. Each statement runs once per key; append new ones later as needed.
  schema: ['CREATE TABLE notes (text TEXT NOT NULL)'],
  handlers: {
    add: async (ctx, note: string) => {
      await ctx.db.execute('INSERT INTO notes (text) VALUES (?)', [note]);
    },
  },
  views: {
    /** A view only reads, so it can run while `add` is writing. */
    list: async (ctx) => {
      const rows = await ctx.db.query<{ text: string }>('SELECT text FROM notes ORDER BY rowid');
      return rows.map(({ text }) => text);
    },
  },
});

await restate.serve(notes);
```

```sh
curl localhost:8080/notes/alice/add --json '"Buy milk"'
curl localhost:8080/notes/alice/list
```

Handlers run one at a time per key, and they are the only ones that write.
Views can run at any time, even while a handler is running, and only read
what has been committed.

Each statement is durable once it returns. To commit several statements at
once, put them in `ctx.db.transaction(tx => …)`. Messages you send with
`tx.send` inside a transaction go out only if it commits.

Session handlers don't replay a journal after a failure. Restate simply runs
the handler again from the start, against whatever the database holds by
then. That means a handler should be safe to run twice, for example by
recording a request or transfer id with its writes. The
[`@restatedev/sessions` README](packages/sessions/README.md) covers this, and
how the storage works.

## Agent frameworks on a session

An integration gives a framework its storage in the session's database, so
the framework keeps its own history there, and adds the little a turn needs
to survive a crash in a handler: keeping the attempt alive while a model
answers or a tool runs, and finding the turn again on a retry. You write a
plain `restate.sessionObject` and use the framework as its own docs describe.
This handler runs a pi turn, once per invocation
([`examples/basic/pi.ts`](packages/examples/basic/pi.ts)):

```ts
const pi = withPi({ models, agent: { model }, tools: (ctx) => [transfer(ctx)] });

chat: (ctx, message: string) => pi(ctx, ({ ask }) => ask(message)),
```

A tool decided per call can also be installed in the closure, in its `registry`.

See [`@restatedev/ai`](packages/ai/README.md) for each framework,
what makes it durable, and its limits, and
[the examples](packages/examples/README.md).

## Repository layout

This is a pnpm workspace ([`pnpm-workspace.yaml`](pnpm-workspace.yaml)) with
five packages, and the addon's package per platform
(`packages/sessions/npm`, see [packaging](#packaging)). Each of the five has
its own README; the two published libraries have their unit tests in
`test/`.

- [`packages/sessions`](packages/sessions/README.md): `@restatedev/sessions`.
  The storage is a Rust addon in
  [`native/`](packages/sessions/native/README.md), whose README walks through
  [the layers](packages/sessions/native/README.md#inside-the-layers) from
  Restate's key/value state up to `ctx.db`.
- [`packages/ai`](packages/ai/README.md): `@restatedev/ai`, an
  integration per framework.
- [`packages/template`](packages/template/README.md): the tutorial.
- [`packages/examples`](packages/examples/README.md): small examples, each a
  single file you run with Node.
- [`packages/e2e`](packages/e2e/README.md): tests against a real Restate
  server (crashes, concurrency, deployments, request signatures, a benchmark), and
  a check that the packages install and work as a user would get them.

## Requirements

- Restate server 1.8 or later.
- The published TypeScript SDK, version 1.18.2. `@restatedev/sessions` pins it,
  because it relies on some of the SDK's internals
  ([why](packages/sessions/README.md#concurrent-awaits)).

To run Restate in Docker:

```sh
docker run --rm -p 8080:8080 -p 9070:9070 --add-host=host.docker.internal:host-gateway \
  ghcr.io/restatedev/restate:1.8.0
```

## Build and test

You need Node 24 or later (the code is TypeScript that Node runs directly), pnpm, and Rust for the addon.

```sh
pnpm install
pnpm build        # builds the Rust addon
pnpm test         # every package's unit tests, and the Rust tests; no Restate server needed
pnpm lint         # tsc, oxlint, oxfmt --check, rustfmt and clippy
pnpm format
```

`pnpm --filter <package> test` runs a single package's tests, and you can
add a filter such as `langgraph`: `pnpm --filter @restatedev/ai test langgraph`.

### Tests against a real Restate server

The `e2e` scripts that need a Restate server start one themselves: the
1.8.0 release from `@restatedev/restate-server`, or the binary in
`RESTATE_SERVER` if you set it. `identity`, `leak` and `packaging` need
none. CI runs the seven below on pushes to `main` and on pull requests,
after `pnpm test`:

```sh
pnpm --filter e2e concurrency         # ~10 s: concurrent awaits without journal replay
pnpm --filter e2e versions            # ~15 s: an object across deployments, a rollback
pnpm --filter e2e crash               # ~4 min: the sessions through crashes
pnpm --filter e2e identity            # a deployment that verifies request signatures (no server)
pnpm --filter e2e explicit-recovery   # session objects on the explicit recovery VM
pnpm --filter e2e leak                # an attempt's VM freed once the attempt ends (no server)
pnpm --filter e2e turns               # ~1.5 min: pi, LangGraph and OpenCode turns as docs/semantics.md says
```

`real-model` runs the turns with a real model, and is not in CI:
`OPENAI_API_KEY=… pnpm --filter e2e real-model`.

`crash.ts` prints the seed of its random aborts; a failed run prints it again,
to run it once more with the same aborts. With `SOAK_MINUTES` it runs in
rounds until then, over as many keys as you give it, and checks every
service process's memory:

```sh
ABORT_SEED=1234 pnpm --filter e2e crash
SOAK_MINUTES=45 CRASH_ORDERS=300 CRASH_MOVES=600 CRASH_ACCOUNTS=100 pnpm --filter e2e crash
```

### The storage's campaigns

The storage and its seeded campaigns of random faults and crashes live in
[sdk-shared-core](https://github.com/restatedev/sdk-shared-core), and run
there (`src/state/tests`, `src/sql/tests`).

### Benchmarks

```sh
pnpm --filter e2e bench out.json   # latency, throughput and stored size, against a server
```

The storage's own benchmarks are in sdk-shared-core's `benches/`, and run
there (`cargo bench --features sql,__bench --bench flush_costs`, and the
others in its `benches/README.md`).

### Running them on your machine

Everything above runs locally as it does in CI
([`checks.yml`](.github/workflows/checks.yml) on pushes to `main` and on pull requests,
[`nightly.yml`](.github/workflows/nightly.yml) every night). The Restate
server comes for Linux and macOS, on x64 and arm64; on Windows, use WSL.

- The `e2e` tests take ports 8080 and 9070 (Restate), and 9132 and 9180 to
  9194 (the services): run them one at a time. `crash` and `concurrency`
  refuse to start while a Restate server already listens, and `crash` while
  a service's port is taken.
- `crash.ts` gives each of its four service processes a page cache file
  under the temporary directory: 1 GiB, sparse, or 8 MiB for the processes
  with the small cache. A failed run keeps that directory, with every
  process's log, and prints its path.
- The soak's memory check reads `/proc`, so it runs on Linux only;
  elsewhere the soak checks everything else.

[`coverage.md`](coverage.md) says what each test covers, and what is left.

To run an example, see [Run an example](packages/examples/README.md#run-an-example).

### Packaging

Inside the workspace, Node runs each package's TypeScript sources directly.
The published packages are compiled to ESM JavaScript with type declarations
in `dist/` (`pnpm --filter <package> build:ts`).

The addon ships as one npm package per platform
(`@restatedev/sessions-<platform>`, in `packages/sessions/npm`), and
`@restatedev/sessions` lists them as optional dependencies, so a package manager
installs only the one for its machine. CI builds them for Linux (x64 and
arm64, glibc 2.35 or later) and macOS on Apple silicon, and installs the
packed packages on each
([`packages.yml`](.github/workflows/packages.yml)). `@restatedev/ai` lists
each framework as an optional peer dependency, so a project installs only
the frameworks it uses.

```sh
pnpm --filter @restatedev/sessions build:dist   # the addon as published: smaller and fully optimized (takes minutes)
pnpm --filter e2e packaging                 # pack, lint and install both packages into a fresh project
```

### Releasing

The published packages (the two libraries and the addon's package per
platform: every package of the workspace without `private`) are released
together, with one version. Release notes are generated in the GitHub
release: edit them there.

1. On `main`, with a clean tree, prepare the release commit and tag (nothing
   is pushed):
   ```sh
   .tools/prepare-release.sh 0.2.0
   ```
2. Push the commit and the tag; the script prints the exact command:
   ```sh
   git push --atomic origin HEAD:main v0.2.0
   ```
3. The tag triggers [`release.yml`](.github/workflows/release.yml), which
   checks that every package carries the tag's version, runs the checks and
   builds the packages on the tagged commit (the addon for each platform,
   every package packed and installed on each), publishes those tarballs to
   npm and creates the GitHub release.

**Pre-releases:** a version such as `0.3.0-rc.1` is published under its
identifier as npm dist-tag (`rc`), never `latest`, and marked a pre-release
on GitHub.

**Backports:** run the script on a `release-*` branch and push there. A
version below npm's `latest` is published under the `release-<major>.<minor>`
dist-tag instead.

**Retrying:** if a job fails (a flaky test), re-run the failed jobs of the
run, or run the workflow by hand on the tag. Packages already on npm at that
version are skipped.

**npm:** the workflow publishes through [trusted
publishing](https://docs.npmjs.com/trusted-publishers) (no token), so each
package on npmjs.com lists this repository's `release.yml` as its trusted
publisher. A package that is not on npm yet cannot be created that way:
download the run's `packages` artifact and `npm publish` its tarball with a
token once, then re-run the `release` job.
