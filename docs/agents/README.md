# Agents on session objects

`@restatedev/agents` runs three agent frameworks on session objects, pi,
LangGraph and OpenCode, each with its storage in the key's database. This page shows the
layers a turn passes through and who owns each, so you can tell where a
behaviour comes from and which part to use.

A turn in each, from the [pi](pi.md), [LangGraph](langgraph.md) and
[OpenCode](opencode.md) pages:

<!-- from: packages/examples/docs/pi-teller.ts#chat -->

```ts
chat: (ctx, message: string) => pi(ctx, ({ ask }) => ask(message)),
```

<!-- from: packages/examples/docs/langgraph-teller.ts#chat -->

```ts
chat: (ctx, message: string) => langgraph(ctx, ({ ask }) => ask(message)),
```

<!-- from: packages/examples/docs/opencode-teller.ts#chat -->

```ts
chat: (ctx, message: string) => opencode(ctx, ({ ask }) => ask(message)),
```

## The layers

```mermaid
flowchart TD
    H["your handler<br/>chat, history"]
    F["the factory<br/>withPi, withLangGraph, withOpenCode"]
    W["the framework<br/>pi-durable, LangGraph, OpenCode"]
    P["the pieces<br/>storage adapters, keep-alive wrappers, stop glue"]
    S["@restatedev/sessions<br/>ctx.db, ctx.request.id, ctx.stoppable, ctx.suspendable"]
    R["Restate<br/>one handler per key, retries, suspension, cancellation"]
    H --> F --> W --> P --> S --> R
```

**Your handler** is a handler of a `restate.sessionObject`. It decides what
a turn is asked, which tools the agent has, and what the caller gets back.
It calls the factory's function with its `ctx` and a closure.

**The factory** (`withPi` from `@restatedev/agents/pi`, `withLangGraph` from
`@restatedev/agents/langgraph`, `withOpenCode` from
`@restatedev/agents/opencode`) is configured once, at module scope. For each invocation
it opens the framework on the key's database, hands the closure `ask` (one
turn, named by a request id, by default `ctx.request.id`), `messages()` (the history), a place for
tools and the framework's own object, and closes what it opened when the
closure ends.

**The framework** runs the model and the tools, and keeps the conversation
in its own tables and its own format. You use its API for tools, models and
anything beyond one turn.

**The pieces** (also `@restatedev/agents`) connect the framework to the session
object: a storage adapter puts the framework's storage in the key's
database; keep-alive wrappers keep the attempt alive while a model request
or a tool runs, in a stoppable scope that
gets the stop signal; the stop glue ends a cancelled turn and deals with a
turn another invocation left. The factory is built from them.

**`@restatedev/sessions`** gives each key its own SQLite database (`ctx.db`)
and runs handlers without replay: a retried attempt runs from its first line
against what the database holds
([concepts](../concepts.md#invocation-and-attempt)). It gives the request id,
the scopes that keep an attempt alive or let it suspend
([long work](../sessions/long-work.md)), and cancellation
([cancellation](../sessions/cancellation.md)).

**Restate** runs one handler invocation per key at a time, retries an
invocation whose attempt died, suspends an invocation that waits, cancels, and
deduplicates calls by idempotency key.

## What this package does not give

- **No agent of its own.** The agent is the framework's: its loop, its tools,
  its model providers.
- **No shared message format.** `messages()` returns the framework's own
  messages: pi's `Message`, LangChain's `BaseMessage`, OpenCode's messages.
- **No steering.** A turn cannot be given a message while it runs: one turn
  per invocation, and a second message to the key waits until the first turn
  has ended. A turn can be cancelled.

## The factory or the pieces

Use the factory. It is one turn of one conversation per key, with the
crash, retry and cancellation handling of [turns](turns.md) done for you,
and the framework's own object (pi's Harness, LangGraph's app and config,
OpenCode's host) for more. Use the pieces when
you open the framework yourself, for something the factory does not do; then
the request id, the keep-alive and the stop handling are yours to wire, as
the [package README](../../packages/agents/README.md) describes for each
framework.

## Pages

- [pi](pi.md), [LangGraph](langgraph.md), [OpenCode](opencode.md): install,
  configure, a turn, history, tools, options.
- [Turns](turns.md): what a turn is, how it ends, and where the three differ.
- [Tools](tools.md): the idempotency key, long work, waiting on a service,
  stopping.
- [Limits](limits.md): known limits, and what to do about each today.

## Exactly

- [T-1 to T-9](../semantics.md#the-factory): what the three factories
  share.
- [A-32](../semantics.md#authors-and-model-providers): what the package
  assumes of you.
