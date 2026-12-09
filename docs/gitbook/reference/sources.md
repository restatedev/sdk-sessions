# Version and sources

This edition documents **`restatedev/sdk-sessions` v0.14.1** at release commit **`760574673a7f575e20eb14ac173c7667672c35b5`**, covering `@restatedev/sessions@0.14.1` and `@restatedev/agents@0.14.1` for TypeScript on Node 24+.

## Pinned dependency versions

| Component                             | Version / Revision                                                                                                    |
| ------------------------------------- | --------------------------------------------------------------------------------------------------------------------- |
| `restatedev/sdk-sessions`             | `v0.14.1` (`760574673a7f575e20eb14ac173c7667672c35b5`)                                                                |
| `restate-sdk-shared-core`             | `8.7.4` (`b0db3a820be41e5a263207d2d0fd45b2634c9b78`, includes PR `#125` Explicit Recovery VM & PR `#129` audit fixes) |
| `@restatedev/restate-sdk`             | `1.18.2`                                                                                                              |
| Embedded SQLite engine (`turso_core`) | `0.8.2`                                                                                                               |
| Local hybrid cache (`foyer`)          | `0.22.3`                                                                                                              |
| Node.js runtime                       | `>= 24`                                                                                                               |
| Restate CI server image               | `ghcr.io/restatedev/restate:1.8.2-sessions`                                                                           |

## Use the pinned source

To build the native addon and run the full repository workspace from the exact documented commit:

```sh
git clone https://github.com/restatedev/sdk-sessions.git
cd sdk-sessions
git checkout 760574673a7f575e20eb14ac173c7667672c35b5
pnpm install --frozen-lockfile
pnpm build
```

Prebuilt native addon packages ship for macOS `arm64`, Linux `x64` (`glibc >= 2.35`), and Linux `arm64` (`glibc >= 2.35`). See [CONTRIBUTING.md](https://github.com/restatedev/sdk-sessions/blob/760574673a7f575e20eb14ac173c7667672c35b5/CONTRIBUTING.md) and [Cargo.toml](https://github.com/restatedev/sdk-sessions/blob/760574673a7f575e20eb14ac173c7667672c35b5/packages/sessions/native/Cargo.toml) for building from source.

## Upstream reading map

| Question                                                      | Upstream file                                                                                                                                                    |
| ------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Every normative rule (S-1..S-43, C-_, T-_, U-*) and its tests | [Semantics specification](https://github.com/restatedev/sdk-sessions/blob/760574673a7f575e20eb14ac173c7667672c35b5/docs/semantics.md)                            |
| `@restatedev/sessions` package reference                      | [Sessions README](https://github.com/restatedev/sdk-sessions/blob/760574673a7f575e20eb14ac173c7667672c35b5/packages/sessions/README.md)                          |
| `@restatedev/agents` package reference                        | [Agents README](https://github.com/restatedev/sdk-sessions/blob/760574673a7f575e20eb14ac173c7667672c35b5/packages/agents/README.md)                              |
| Native storage, `foyer` cache, and L1 object store details    | [Native storage README](https://github.com/restatedev/sdk-sessions/blob/760574673a7f575e20eb14ac173c7667672c35b5/packages/sessions/native/README.md)             |
| Explicit recovery runtime architecture                        | [Explicit recovery design](https://github.com/restatedev/sdk-sessions/blob/760574673a7f575e20eb14ac173c7667672c35b5/packages/sessions/docs/explicit-recovery.md) |
| Known framework edge cases and workarounds                    | [Known limits](https://github.com/restatedev/sdk-sessions/blob/760574673a7f575e20eb14ac173c7667672c35b5/docs/agents/limits.md)                                   |
| Historical pre-v0.14 shared agent layer notes                 | [Internal design record](https://github.com/restatedev/sdk-sessions/blob/760574673a7f575e20eb14ac173c7667672c35b5/docs/internal/README.md)                       |
| Pinned CI Restate server image & flags                        | [Restate server action](https://github.com/restatedev/sdk-sessions/blob/760574673a7f575e20eb14ac173c7667672c35b5/.github/actions/restate-server/action.yml)      |

See the [validation record](../VALIDATION.md) for the structural, build, and TypeScript checks run for this edition.
