# API map

## Sessions

| Entry point                                        | Where to use it                                                 |
| -------------------------------------------------- | --------------------------------------------------------------- |
| `sessionObject({ name, schema, handlers, views })` | Define keyed state and its entry points                         |
| `ctx.db.query`, `get`, `values`                    | Read in a handler or view                                       |
| `ctx.db.execute`, `transaction`                    | Write in an exclusive handler                                   |
| `ctx.rpc`, `ctx.cancel`                            | Call or cancel from a handler or view                           |
| `ctx.send`, `tx.send`                              | Send immediately or as part of a SQL commit                     |
| `ctx.working`, `stoppable`, `suspendable`, `span`  | Manage or observe a handler attempt                             |
| `ctx.invocation`                                   | Access per-invocation storage or consume and send named signals |
| `serve`, `connect`, `served`, `remote`             | Expose definitions or call targets by handle                    |

[Sessions public exports](https://github.com/restatedev/sdk-sessions/blob/23ec4485b90f8100ee09d723e0f45176f0aa50bc/packages/sessions/src/index.ts) · [Handler and view contexts](https://github.com/restatedev/sdk-sessions/blob/23ec4485b90f8100ee09d723e0f45176f0aa50bc/packages/sessions/src/object.ts) · [Sessions package reference](https://github.com/restatedev/sdk-sessions/blob/23ec4485b90f8100ee09d723e0f45176f0aa50bc/packages/sessions/README.md).

## Agents

| Import path                    | Common operations | Framework-specific operations                       |
| ------------------------------ | ----------------- | --------------------------------------------------- |
| `@restatedev/agents/pi`        | `ask`, `messages` | `openStorage`, `spans`                              |
| `@restatedev/agents/langgraph` | `ask`, `messages` | `SqlCheckpointSaver`, `runConfig`, `sessionContext` |
| `@restatedev/agents/opencode`  | `ask`, `messages` | `OpenCodeOptions`, `OpenCodeMessage`                |

`ask` returns the answer text. History types and context requirements follow the framework. See [Conversations and messages](../agents/conversations.md) before choosing a UI endpoint.

[Agents package and export map](https://github.com/restatedev/sdk-sessions/blob/23ec4485b90f8100ee09d723e0f45176f0aa50bc/packages/agents/package.json) · [Agents package reference](https://github.com/restatedev/sdk-sessions/blob/23ec4485b90f8100ee09d723e0f45176f0aa50bc/packages/agents/README.md).
