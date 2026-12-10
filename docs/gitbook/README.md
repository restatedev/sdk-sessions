# Sessions and agents in TypeScript

This book is a complete engineering guide to building durable stateful applications and AI agents with **`@restatedev/sessions`** and **`@restatedev/agents`** from **restatedev/sdk-sessions**.

## Why session objects exist

Classic durable execution replays a handler from a journal of past side effects. That works well for deterministic workflows, but it fights back the moment you plug in a third-party runtime — an AI agent framework, an embedded SQL query planner, or an SDK with its own internal retries, background tasks, and non-deterministic scheduling.

A **session object** takes a different approach:

1. **Every key gets a private, durable SQLite-compatible database** (`ctx.db`) and an **exclusive handler queue**. One writer runs at a time per key; concurrent read-only **views** query committed snapshots without blocking the writer.
2. **Recovery is explicit, not replayed.** When an attempt crashes, suspends, or moves to another process, Restate runs the handler again from its first line with no journal replay. Your code — or an agent framework adapter — reads committed SQL state and resumes from where it left off.
3. **Database writes and outbound messages commit atomically.** Inside `ctx.db.transaction`, SQL mutations and `tx.send` messages land in a single Restate atomic group — eliminating the classic dual-write gap between updating state and dispatching downstream work.
4. **Storage scales transparently from kilobytes to gigabytes.** Small keys stay entirely inside Restate's object state (L0) with zero external infrastructure. Large keys promote compressed page packs to S3, GCS, or Azure (L1) while a process-local hybrid RAM/disk page cache (`foyer`) and a shared compiled statement cache keep hot queries fast.

On top of that foundation, `@restatedev/agents` integrates three real agent frameworks — **pi**, **LangGraph**, and **OpenCode** — each keeping its own native history model, tool runtime, and recovery strategy inside the key's durable boundary.

```mermaid
flowchart TB
    Client["Client / Ingress"] --> Restate["Restate Server (Explicit Recovery Protocol)"]
    Restate -->|"HTTP/2 bidi stream"| SDK["@restatedev/sessions (Node 24+)"]
    SDK --> App["Your Session Object Handlers & Views"]
    App --> Agents["@restatedev/agents (pi · LangGraph · OpenCode)"]
    SDK --> Native["Native Rust Addon (NAPI)"]
    Native --> VM["CoreExplicitRecoveryVM"]
    Native --> SQL["Embedded SQLite Engine (Turso) + Statement Cache"]
    SQL --> State["Tiered State Engine (L0 Restate KV · L1 Object Store · PageCache)"]
```

## How to read this book

| If you want to...                                                       | Start here                                                                                                                                          |
| ----------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------- |
| Grasp the core execution model in five minutes                          | [The mental model](start/mental-model.md)                                                                                                           |
| Run a working SQL-backed session object locally                         | [Your first session object](start/first-session.md)                                                                                                 |
| Run a durable AI agent turn and watch it survive retries                | [Your first agent turn](../start/first-agent.md)                                                                                                    |
| Master transactions, atomic outbox sends, and idempotency               | [Transactions and retry safety](sessions/transactions.md) and [Calls, sends, and commit](sessions/communication.md)                                 |
| Understand heartbeats, cancellation, suspension, and signals            | [Long work, cancellation, and suspension](sessions/long-work.md) and [Invocation storage and signals](sessions/signals.md)                          |
| Understand how agent turns recover across crashes, kills, and approvals | [Turns and recovery](agents/turns.md) and [Approvals and long waits](agents/signals.md)                                                             |
| Compare pi, LangGraph, and OpenCode side by side                        | [Choose an integration](../integrations/overview.md)                                                                                                |
| Put sessions and agents into production and test them thoroughly        | [Operating sessions and agents](applications/operations.md) and [Testing sessions and turns](applications/testing.md)                               |
| Learn how the VM, tiered storage, and embedded SQL engine work inside   | [The explicit recovery protocol and VM](../architecture/explicit-recovery.md) and [Tiered SQLite storage engine](../architecture/storage-engine.md) |
| Look up an API signature, env var, or hard limit                        | [API map](../reference/api.md) and [Configuration and limits](../reference/configuration.md)                                                        |

## Contents

### Start here

- [The mental model](start/mental-model.md)
- [Your first session object](start/first-session.md)
- [Your first agent turn](../start/first-agent.md)

### Sessions

- [SQL, views, and schema changes](sessions/database.md)
- [Transactions and retry safety](sessions/transactions.md)
- [Calls, sends, and commit](sessions/communication.md)
- [Long work, cancellation, and suspension](sessions/long-work.md)
- [Invocation storage and signals](sessions/signals.md)

### Agents

- [Sessions, keys, and execution](agents/sessions.md)
- [Conversations and messages](../agents/conversations.md)
- [Turns and recovery](agents/turns.md)
- [Tools and side effects](agents/tools.md)
- [Approvals and long waits](agents/signals.md)
- [Stopping a turn](agents/steering.md)
- [History and context](agents/history.md)

### Framework integrations

- [Choose an integration](../integrations/overview.md)
- [pi](integrations/pi.md)
- [LangGraph](integrations/langgraph.md)
- [OpenCode](integrations/opencode.md)

### Building an application

- [Clients and progress views](../applications/clients.md)
- [Operating sessions and agents](applications/operations.md)
- [Testing sessions and turns](applications/testing.md)

### Under the hood

- [The explicit recovery protocol and VM](../architecture/explicit-recovery.md)
- [Tiered SQLite storage engine](../architecture/storage-engine.md)
- [Embedded SQL execution and caching](../architecture/sql-engine.md)

### Reference

- [API map](../reference/api.md)
- [Configuration and limits](../reference/configuration.md)
- [Version and sources](reference/sources.md)

## Edition and prerequisites

This edition documents **`restatedev/sdk-sessions` v0.14.1** (`760574673a7f`), built on **`restate-sdk-shared-core` 8.7.4** (`b0db3a8`) and **`@restatedev/restate-sdk` 1.18.2**.

You need **Node 24 or later** (which executes TypeScript files directly without a build step) and a Restate runtime that serves the **Explicit Recovery Protocol**: the image `ghcr.io/restatedev/restate:1.8.2-sessions`. See [Version and sources](reference/sources.md) for the exact Docker image, native platform targets, and validation record.
