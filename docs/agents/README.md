# Agents on session objects

`@restatedev/agents` runs three agent frameworks on session objects — pi,
LangGraph and OpenCode — each with its storage in the key's database. This page shows the
layers a turn passes through and who owns each, so you can tell where a
behaviour comes from and which part to use.

A turn in each, from the [pi](../integrations/pi.md), [LangGraph](../integrations/langgraph.md) and [OpenCode](../integrations/opencode.md) pages:

<!-- from: packages/examples/docs/pi-teller.ts#chat -->

```ts
chat: (ctx, message: string) => ask(ctx, pi(ctx), message),
```

<!-- from: packages/examples/docs/langgraph-teller.ts#chat -->

```ts
chat: (ctx, message: string) => ask(ctx, app, message),
```

<!-- from: packages/examples/docs/opencode-teller.ts#chat -->

```ts
chat: (ctx, message: string) => ask(ctx, options, message),
```

## The layers

```mermaid
flowchart TD
    H["your handler<br/>chat, history"]
    F["the integration<br/>ask, messages"]
    W["the framework<br/>pi-durable, LangGraph, OpenCode"]
    P["the storage & context<br/>openStorage, SqlCheckpointSaver, sessionContext, OpenCode SqlClient"]
    S["@restatedev/sessions<br/>ctx.db, ctx.request.id, ctx.stoppable, ctx.suspendable"]
    R["Restate<br/>one handler per key, retries, suspension, cancellation"]
    H --> F --> W --> P --> S --> R
```

**Your handler** is a handler of a `restate.sessionObject`. It decides what
a turn is asked, which tools the agent has, and what the caller gets back.

**The integration** (`openStorage`, `ask`, `messages`, `spans` from
`@restatedev/agents/pi`, `SqlCheckpointSaver`, `ask`, `messages`,
`runConfig`, `sessionContext` from `@restatedev/agents/langgraph`, and `ask`,
`messages` from `@restatedev/agents/opencode`) connects the
framework to the key's database and provides a retry-safe turn under a request
id (by default `ctx.request.id`), history reading, keep-alive and stop
handling, and spans.

**The framework** runs the model and the tools, and keeps the conversation
in its own tables and its own format. You use its API for tools, models and
anything beyond one turn.

**`@restatedev/sessions`** gives each key its own SQLite database (`ctx.db`)
and runs handlers without replay: a retried attempt runs from its first line
against what the database holds
([concepts](../start/mental-model.md#invocation-and-attempt)). It gives the request id,
the scopes that keep an attempt alive or let it suspend
([long work](../sessions/long-work.md)), and cancellation
([cancellation](../sessions/cancellation.md)).

**Restate** runs one handler invocation per key at a time, retries an
invocation whose attempt died, suspends an invocation that waits, cancels, and
deduplicates calls by idempotency key.

## What this package does not give

- **No agent of its own.** The agent is the framework's: its loop, its tools,
  its model providers.
- **No shared message format.** `messages` returns the framework's own
  messages: pi's `Message`, LangChain's `BaseMessage`, OpenCode's `OpenCodeMessage`.
- **No steering.** A turn cannot be given a message while it runs: one turn
  per invocation, and a second message to the key waits until the first turn
  has ended. A turn can be cancelled.

## Pages

- [pi](../integrations/pi.md), [LangGraph](../integrations/langgraph.md), [OpenCode](../integrations/opencode.md): install, configure, a turn,
  history, tools, exports.
- [Turns](turns.md): what a turn is, how it ends, and where the frameworks differ.
- [Tools](tools.md): the idempotency key, long work, waiting on a service,
  stopping.
- [Limits](limits.md): known limits, and what to do about each today.

## Exactly

- [T-2, T-3, T-6 to T-9](../semantics.md#turns): turn and history rules.
- [A-32](../semantics.md#authors-and-model-providers): what the package
  assumes of you.
