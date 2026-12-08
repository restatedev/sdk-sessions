# Version and sources

This edition documents **restatedev/sdk-sessions** at `23ec4485b90f8100ee09d723e0f45176f0aa50bc`, the upstream main commit checked out on **8 December 2026**. It follows `@restatedev/sessions` and `@restatedev/agents` for TypeScript.

Both package manifests say `0.14.0`. The release tag `v0.14.0` points to `a3cc165d3de8f083c626c113e2277a2c02788b38`. The documented main commit additionally includes the session runtime, addon, and agent fixes from PR #83. To reproduce the source-era behavior, use the pinned checkout. [Main commit](https://github.com/restatedev/sdk-sessions/commit/23ec4485b90f8100ee09d723e0f45176f0aa50bc) · [Release tag](https://github.com/restatedev/sdk-sessions/releases/tag/v0.14.0).

## Use the pinned source

```sh
git clone https://github.com/restatedev/sdk-sessions.git
cd sdk-sessions
git checkout 23ec4485b90f8100ee09d723e0f45176f0aa50bc
pnpm install --frozen-lockfile
pnpm build
```

Use Node 24 or later and the matching Rust toolchain for the native addon. The SDK pins `@restatedev/restate-sdk` to 1.18.2 and shared core 8.7.4 to revision `bfa0347720e74e340e745bdb32ebbe398fa8e2ea`. Follow the repository's protocol-enabled server setup. [CONTRIBUTING](https://github.com/restatedev/sdk-sessions/blob/23ec4485b90f8100ee09d723e0f45176f0aa50bc/CONTRIBUTING.md) · [Addon manifest](https://github.com/restatedev/sdk-sessions/blob/23ec4485b90f8100ee09d723e0f45176f0aa50bc/packages/sessions/native/Cargo.toml) · [Pinned runtime image for CI](https://github.com/restatedev/sdk-sessions/blob/23ec4485b90f8100ee09d723e0f45176f0aa50bc/.github/actions/restate-server/action.yml).

## Reading map

| Question                                                | Upstream source                                                                                                                                                                                                                                              |
| ------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| What contract does the server and SDK implement?        | [Semantics specification](https://github.com/restatedev/sdk-sessions/blob/23ec4485b90f8100ee09d723e0f45176f0aa50bc/docs/semantics.md)                                                                                                                        |
| Which APIs belong to a session object?                  | [Sessions package reference](https://github.com/restatedev/sdk-sessions/blob/23ec4485b90f8100ee09d723e0f45176f0aa50bc/packages/sessions/README.md)                                                                                                           |
| Which adapter makes each history and recovery decision? | [Agents overview](https://github.com/restatedev/sdk-sessions/blob/23ec4485b90f8100ee09d723e0f45176f0aa50bc/docs/agents/README.md) and [turns](https://github.com/restatedev/sdk-sessions/blob/23ec4485b90f8100ee09d723e0f45176f0aa50bc/docs/agents/turns.md) |
| What cases need care in an application?                 | [Known limits](https://github.com/restatedev/sdk-sessions/blob/23ec4485b90f8100ee09d723e0f45176f0aa50bc/docs/agents/limits.md)                                                                                                                               |
| What did the earlier shared agent layer do?             | [Historical design record](https://github.com/restatedev/sdk-sessions/blob/23ec4485b90f8100ee09d723e0f45176f0aa50bc/docs/internal/README.md)                                                                                                                 |

The historical record includes a shared turn store, companion, and steering API from an earlier design. It explains the tradeoffs and terminology. The current public package exports the three framework adapters, so the guide bases lifecycle diagrams and examples on the current specification, source, and tests.

The [validation record](../VALIDATION.md) lists the checks run for the edition.
