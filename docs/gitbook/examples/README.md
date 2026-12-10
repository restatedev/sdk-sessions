# Complete examples

All examples below are complete, Node 24-runnable TypeScript programs verified against `@restatedev/sessions@0.14.1` and `@restatedev/agents@0.14.1`.

| Example                                    | What it demonstrates                                                                                 |
| ------------------------------------------ | ---------------------------------------------------------------------------------------------------- |
| [notes.ts](notes.ts)                       | Minimal per-key SQLite session object, idempotent insert, and concurrent view                        |
| [orders.ts](orders.ts)                     | Multi-service checkout with `ctx.span`, keyed `ctx.rpc`, `ctx.working`, and atomic `tx.send`         |
| [assistant.ts](assistant.ts)               | Minimal pi agent turn inside a session object                                                        |
| [langgraph-teller.ts](langgraph-teller.ts) | Compiled-once LangGraph agent with `SqlCheckpointSaver`, suspendable tool RPC, and live history view |
| [opencode-teller.ts](opencode-teller.ts)   | OpenCode embedded host with custom `plugin.tool.transform` domain tool and effect-keyed RPC          |
| [approval.ts](approval.ts)                 | Human-in-the-loop approval workflow using shared handlers and `ctx.suspendable`                      |

Run any file with Node 24 and a protocol-enabled Restate server as shown in [Your first session object](../start/first-session.md) and [Your first agent turn](../../start/first-agent.md).
