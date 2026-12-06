# Contributing

How to build and test this repository, run its tests against a real Restate server, package it and release it. The
layout of the workspace is in the [README](README.md#repository).

## Build and test

You need Node 24 or later (the code is TypeScript that Node runs directly), pnpm, and Rust for the addon.

```sh
pnpm install
pnpm build        # builds the Rust addon
pnpm test         # every package's unit tests, and the Rust tests; no Restate server needed
pnpm lint         # tsc, oxlint, oxfmt --check, rustfmt and clippy
pnpm format
```

`pnpm --filter <package> test` runs a single package's tests, and you can add a filter such as `stop`:
`pnpm --filter @restatedev/agents test stop`.

To run an example, see [Run an example](packages/examples/README.md#run-an-example). [`coverage.md`](coverage.md) says
what each test covers, and what is left.

## Tests against a real Restate server

The `e2e` scripts that need a Restate server start one themselves: the binary in `RESTATE_SERVER`, with the explicit
recovery protocol's flag on. Take the `restate-server` of `ghcr.io/restatedev/restate:session-objects-protocol`; a
script started without `RESTATE_SERVER` says how ([`restate-server.ts`](packages/e2e/restate-server.ts)). CI takes that
image at one build, by the digest in [`.github/actions/restate-server`](.github/actions/restate-server/action.yml), so
the tag you pull may be a newer build than the one CI tests: to reproduce a CI run, use that digest. That
binary is built for Linux (x64 or arm64, glibc 2.39 or later), so these scripts run on Linux only; on macOS, run them
in a Linux container, or run `pnpm --filter e2e test:e2e`, which runs the vitest tests of `packages/e2e/test` against
that image, through testcontainers. `leak` and `packaging` need no server.

CI runs these on pushes to `main` and on pull requests, after the unit tests and `pnpm --filter e2e test:e2e`:

```sh
pnpm --filter e2e concurrency         # ~10 s: concurrent awaits without journal replay
pnpm --filter e2e versions            # ~15 s: an object across deployments, a rollback
pnpm --filter e2e crash               # ~4 min: the sessions through crashes
pnpm --filter e2e explicit-recovery   # session objects on the explicit recovery protocol
pnpm --filter e2e leak                # an attempt's VM freed once the attempt ends (no server)
pnpm --filter e2e turns               # ~2 min: pi's, LangGraph's and OpenCode's turns as docs/semantics.md says
```

`real-model` runs the turns with a real model, and is not in CI: `OPENAI_API_KEY=… pnpm --filter e2e real-model`.

Everything here runs locally as it does in CI ([`checks.yml`](.github/workflows/checks.yml) on pushes to `main` and on
pull requests, [`nightly.yml`](.github/workflows/nightly.yml) every night). The `e2e` scripts that start a Restate
server need Linux, as above; the unit tests, `pnpm --filter e2e test:e2e`, `leak` and `packaging` run on Linux and
macOS. On Windows, use WSL. The ports the suites take, the crash test's seeds and soak, and the files a failed run
keeps are in [`packages/e2e`](packages/e2e/README.md#running-them).

## Benchmarks

```sh
pnpm --filter e2e bench out.json   # latency, throughput and stored size, against a server
```

The storage, its seeded campaigns of random faults and crashes, and its own benchmarks live in
[sdk-shared-core](https://github.com/restatedev/sdk-shared-core), and run there: the campaigns in `src/state/tests`
and `src/sql/tests`, the benchmarks in `benches/` (`cargo bench --features sql,__bench --bench flush_costs`, and the
others in its `benches/README.md`).

## Packaging

Inside the workspace, Node runs each package's TypeScript sources directly. The published packages are compiled to ESM
JavaScript with type declarations in `dist/` (`pnpm --filter <package> build:ts`).

The addon ships as one npm package per platform (`@restatedev/sessions-<platform>`, in `packages/sessions/npm`), and
`@restatedev/sessions` lists them as optional dependencies, so a package manager installs only the one for its machine.
CI builds them for Linux (x64 and arm64, glibc 2.35 or later) and macOS on Apple silicon, and installs the packed
packages on each ([`packages.yml`](.github/workflows/packages.yml)). `@restatedev/agents` lists each framework's packages as
optional peer dependencies, at the versions it was tested with.

```sh
pnpm --filter @restatedev/sessions build:dist   # the addon as published: smaller and fully optimized (takes minutes)
pnpm --filter e2e packaging                     # pack, lint and install both packages into a fresh project, and the tutorial
```

## Releasing

The published packages (the two libraries and the addon's package per platform: every package of the workspace without
`private`) are released together, with one version. The tutorial ([`packages/template`](packages/template/README.md)),
which a reader copies and installs with npm, depends on the two libraries by range: the script sets it to
`^<version>` (the exact version for a pre-release) and updates the lockfile, and makes the pages that copy the tutorial
(this repository's README and the tutorial's) copy it at the release's tag, so that a copy and its packages are of one
version; the release workflow fails when either does not match the tag. Release notes are generated in the GitHub
release: edit them there.

1. On `main`, with a clean tree, prepare the release commit and tag (nothing is pushed):
   ```sh
   .tools/prepare-release.sh 0.12.0
   ```
2. Push the commit and the tag; the script prints the exact command:
   ```sh
   git push --atomic origin HEAD:main v0.12.0
   ```
3. The tag triggers [`release.yml`](.github/workflows/release.yml), which checks that every package carries the tag's
   version, runs the checks and builds the packages on the tagged commit (the addon for each platform, every package
   packed and installed on each), publishes those tarballs to npm and creates the GitHub release.

**Pre-releases:** a version such as `0.13.0-rc.1` is published under its identifier as npm dist-tag (`rc`), never
`latest`, and marked a pre-release on GitHub.

**Backports:** run the script on a `release-*` branch and push there. A version below npm's `latest` is published under
the `release-<major>.<minor>` dist-tag instead.

**Retrying:** if a job fails (a flaky test), re-run the failed jobs of the run, or run the workflow by hand on the tag.
Packages already on npm at that version are skipped.

**npm:** the workflow publishes through [trusted publishing](https://docs.npmjs.com/trusted-publishers) (no token), so
each package on npmjs.com lists this repository's `release.yml` as its trusted publisher. A package that is not on npm
yet cannot be created that way: download the run's `packages` artifact and `npm publish` its tarball with a token once,
then re-run the `release` job.
