# Testing sessions and turns

Choose tests by the boundary they need to observe.

| What you want to prove                                               | How to test it                                                                           |
| -------------------------------------------------------------------- | ---------------------------------------------------------------------------------------- |
| Re-running a handler uses its previous receipt                       | Execute two attempts against the same fake host state and invocation ID                  |
| SQL changes and transaction sends commit together                    | Assert both data and send outcomes after success and rollback                            |
| An adapter resumes a model and tool run                              | Use a scripted model, interrupt the attempt, and inspect its stored history and tool IDs |
| A suspended invocation releases the process and keeps the key        | Run against protocol-enabled Restate and observe it through ingress or the admin API     |
| Cancellation reaches the adapter before application code consumes it | Exercise the actual handler and its stop path with both live and parked attempts         |

The repository's test harness calls `invoke` from `@restatedev/sessions/internal` over a host with a key, request, real database addon, fake state store, and test doubles for calls and sends. Share the fake state between attempts, keep the same ID for a retry, and pass a new ID for a new invocation.

That test host exercises SQL and rerunning the handler. For server-driven cancellation, signal delivery, actual shutdown and protocol behavior, use the repository's e2e fixtures with a real Restate server. An adapter test using a scripted model can verify that the call identity survived recovery without using provider credentials.

From an isolated checkout with Node 24, pnpm, Rust, and the addon built:

```sh
pnpm typecheck
pnpm --filter @restatedev/sessions test
pnpm --filter @restatedev/agents test
pnpm --filter examples test
```

See the [validation record](../VALIDATION.md) for the runs behind this edition. [Testing guide and sample host](https://github.com/restatedev/sdk-sessions/blob/23ec4485b90f8100ee09d723e0f45176f0aa50bc/docs/sessions/testing.md) · [Semantics-to-tests map](https://github.com/restatedev/sdk-sessions/blob/23ec4485b90f8100ee09d723e0f45176f0aa50bc/docs/semantics.md#8-where-each-rule-is-tested) · [Server tests](https://github.com/restatedev/sdk-sessions/blob/23ec4485b90f8100ee09d723e0f45176f0aa50bc/packages/e2e/README.md).
