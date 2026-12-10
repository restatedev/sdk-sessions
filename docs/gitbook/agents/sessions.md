# Sessions, keys, and execution

When you run an AI agent inside a session object, Restate's key boundary becomes the agent's execution sandbox. Every request to `assistant/alice/chat` selects Alice's SQLite state and Alice's exclusive queue. Understanding how key granularity, invocation queues, storage boundaries, and domain state fit together prevents deadlocks, cross-tenant leaks, and fragile recovery logic.

## Five lifetimes to distinguish

Every agent system built with `@restatedev/agents` has five distinct lifetimes. Mixing them up — for example, keying a tool side effect on the wrong lifetime — is the most common source of production bugs:

| Lifetime                   | Identity                               | What it owns                                                                 | What ends it                                       |
| -------------------------- | -------------------------------------- | ---------------------------------------------------------------------------- | -------------------------------------------------- |
| **Session object**         | Registered service name (`assistant`)  | Schema steps, handlers, views, service options                               | Deployment change                                  |
| **Key**                    | Service name + key (`assistant/alice`) | Primary SQLite DB (`ctx.db`), optional named DBs, exclusive invocation queue | Explicit deletion / retention policy               |
| **Invocation**             | `ctx.request.id`                       | One durable request (retries, invocation storage, named signals)             | Return, `TerminalError`, `CancelledError`, or kill |
| **Attempt**                | `ctx.request.attempt` (`1, 2, ...`)    | One Node execution: JS heap, `ctx.db` handle, `AbortSignal`s, heartbeat loop | Return, crash, suspension, SIGTERM, or timeout     |
| **Framework conversation** | Key + adapter root/thread/session      | Stored prompts, replies, tool calls/results, checkpoints, framework config   | Application cleanup (e.g. `deleteThread`)          |

Notice the subtle relationship between **key** and **framework conversation**: LangGraph lets you pass a `thread` name inside a key's database, so one key can hold multiple named threads. However, **Restate serializes exclusive handlers at the key, never at the thread.** Two concurrent requests to `assistant/alice/chat` targeting different LangGraph threads still wait in Alice's single exclusive queue.

## Designing your key granularity

Choose your session object key to match the **unit of concurrency and isolation** your product needs:

| Product shape                                  | Recommended key                                      | Consequence                                                                                               |
| ---------------------------------------------- | ---------------------------------------------------- | --------------------------------------------------------------------------------------------------------- |
| Multi-chat workspace (ChatGPT / Slack threads) | `${userId}:${conversationId}` or `${conversationId}` | One waiting approval or slow turn in thread A never blocks thread B for the same user.                    |
| Single personal assistant per user             | `${userId}`                                          | All prompts share one continuous memory and execute strictly one at a time.                               |
| Case / ticket / incident copilot               | `case-${caseId}`                                     | Multiple team members collaborate on one shared conversation and database, serialized cleanly by Restate. |

Always enforce authentication and authorization on the key at your API gateway or application boundary — Restate routes by key string and does not know which caller is allowed to read or cancel `assistant/acct42-thread7`.

## A waiting invocation still holds the key

Suppose an agent calls a tool that needs a supervisor's approval. The tool calls a separate `approvals` workflow inside `ctx.suspendable(...)` and Restate parks the invocation to free Node memory. **Even while suspended, the invocation still owns the key's exclusive lock:**

```mermaid
sequenceDiagram
    participant U as Client
    participant K as assistant/alice (Queue)
    participant A as Turn A (Active Invocation)
    participant V as Progress / Stop View
    participant W as approvals/req-42 (Workflow)

    U->>K: POST /assistant/alice/chat (Turn A)
    K->>A: Start Turn A
    A->>W: ctx.suspendable -> rpc(approvals, 'req-42').decision()
    Note over A,K: Turn A suspends (Node memory freed, alice lock HELD)
    U->>K: POST /assistant/alice/chat (Turn B)
    Note over K: Turn B queues behind Turn A!
    U->>V: GET /assistant/alice/progress (View)
    V-->>U: Immediate snapshot (views bypass queue!)
    U->>W: POST /approvals/req-42/decide (approved)
    W-->>A: Decision wakes Turn A (Attempt 2)
    A-->>U: Turn A finishes & releases alice lock
    K->>A: Queue dequeues Turn B
```

Three architectural rules fall straight out of this diagram:

1. **Never put approval resolution on the waiting agent's exclusive handlers.** A handler like `assistant/alice/approve` would sit behind the suspended `chat` invocation and deadlock forever. Put approvals on a separate workflow (`approvals/<approvalId>`) or signal the invocation from an independent service.
2. **Never put a Stop button on an exclusive handler.** A `stop` endpoint must be a **view** (or an independent backend calling the Restate Admin API) so it can invoke `ctx.cancel(invocationId)` immediately while `chat` holds the key.
3. **Never expect an exclusive `history` handler to return while `chat` is running.** In LangGraph, `messages(ctx.db)` works inside a **view**, so browsers can poll live checkpoints. In pi and OpenCode, `messages(ctx, options)` requires an exclusive handler (because opening their stores runs SQLite migrations), so live progress for pi or OpenCode belongs in an application-owned progress table read by a view.

## Storage boundaries across the three integrations

Each integration stores its framework records inside the key's Restate object state, but at slightly different boundaries:

```mermaid
flowchart TB
    Key["Key: assistant / alice"] --> DB[("Primary DB: ctx.db")]
    Key --> Named[("Named DB: database(ctx.db, 'opencode')")]
    Key --> Queue["Exclusive Queue"]

    DB --> AppTables["Your Application Tables (schema: [...])"]
    DB --> PiTables["pi: restate_pi_* tables"]
    DB --> LGTables["LangGraph: langgraph_checkpoints & langgraph_writes"]
    Named --> OCTables["OpenCode: ses_main + native migration tables"]

    Queue --> Inv["Active Invocation (ctx.request.id)"]
    Inv --> InvStore["ctx.invocation.storage & signals"]
    Inv --> Att["Current Attempt (ctx.request.attempt)"]
```

- **pi** shares `ctx.db` using the table prefix `restate_pi_*` (configurable via `openStorage(ctx.db, prefix)`).
- **LangGraph** shares `ctx.db` using two lazily-created tables: `langgraph_checkpoints` and `langgraph_writes`.
- **OpenCode** uses a completely separate named database beside `ctx.db` (`database(ctx.db, 'opencode')`), keeping its migration tables isolated from your `sessionObject({ schema })` tables while remaining under the same key's exclusive lock and lifecycle.

## Separate conversation state from business truth

A conversation log is great for helping an LLM stay coherent, but it is **not** a substitute for domain tables or ledgers:

- **Preferences and business configuration:** If a user's spending limit or timezone matters to business logic, store it in an explicit application table (or a dedicated customer service). Framework context compaction or thread trimming can drop old messages without warning.
- **Side-effect receipts:** A tool result inside a conversation tells you what the **model saw**, not necessarily what **happened in the real world**. If an attempt crashed after a payment committed but before the framework saved the tool result, the conversation shows an open or interrupted tool call even though money moved. Always keep authoritative receipts in the owning service's database.
- **Application-owned API shape:** `@restatedev/agents` intentionally leaves endpoint design, authentication, progress tables, and retention policies to your session object. (Historical design notes under `docs/internal/` describe an earlier companion/shared-turn-store architecture; the current `v0.14.1` package exposes the direct framework adapters documented in this book.)

Next, let's trace how messages and multi-round turns appear in storage in [Conversations and messages](../../agents/conversations.md).

[Session semantics](https://github.com/restatedev/sdk-sessions/blob/760574673a7f575e20eb14ac173c7667672c35b5/docs/semantics.md#2-sessions-attempts-keep-alive-cancellation-suspension) · [Agent architecture](https://github.com/restatedev/sdk-sessions/blob/760574673a7f575e20eb14ac173c7667672c35b5/docs/agents/README.md) · [Historical design record](https://github.com/restatedev/sdk-sessions/blob/760574673a7f575e20eb14ac173c7667672c35b5/docs/internal/README.md)
