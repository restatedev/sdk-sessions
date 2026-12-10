# Documentation

How to build on session objects (`@restatedev/sessions`), and how to run an agent framework on them — pi, LangGraph or
OpenCode (`@restatedev/agents`). Read Start in order; after that, go to the page your question is about.

**Prerequisites.** Node 24 or later, and a Restate server that speaks the explicit recovery protocol: the image
`ghcr.io/restatedev/restate:1.8.2-sessions` ([your first session object](start/first-session.md#run-it)).

## Contents

**Start**

- [The mental model](start/mental-model.md): object, key, database; handler and view; invocation and attempt.
- [Your first session object](start/first-session.md): from an empty directory to a session object answering.
- [Your first agent turn](start/first-agent.md): an assistant on pi, one conversation per key.

**Session objects**

- [The database](sessions/database.md): query, write, transactions, schema, what is durable when.
- [Views](sessions/views.md): read a key's database while a handler writes it.
- [Retries](sessions/retries.md): a handler that is safe to run again from its first line.
- [Calls and sends](sessions/calls-and-sends.md): call other services, send, send with a transaction, idempotency keys.
- [Long work](sessions/long-work.md): keep an attempt alive through slow work, and let it suspend.
- [Cancellation](sessions/cancellation.md): what a cancellation does to a handler, its calls and its database.
- [Invocation storage and signals](sessions/signals.md): wait for signals, and keep state across attempts.

**Agents**

- [Agents on session objects](agents/README.md): the layers of a turn, and choosing the key.
- [Conversations](agents/conversations.md): what each framework stores, and who can read it.
- [Turns](agents/turns.md): what a turn is, how it ends, stopping one.
- [Tools](agents/tools.md): tools that survive a retry, do long work, or wait for a person.
- [Known limits](agents/limits.md): what the integrations do that you may not expect.

**Integrations**

- [Choose an integration](integrations/overview.md): where pi, LangGraph and OpenCode differ.
- [pi](integrations/pi.md), [LangGraph](integrations/langgraph.md), [OpenCode](integrations/opencode.md): install,
  configure, a turn, history, tools.

**Applications**

- [Clients and progress views](applications/clients.md): what your backend sends, and how it shows progress.
- [Operations](applications/operations.md): serving, environment variables, where the data lives, limits.
- [Testing](applications/testing.md): without Restate, agents without a model, against a real Restate.

**Architecture**

- [The explicit recovery protocol](architecture/explicit-recovery.md): the wire, the VM, from SQL to Restate.
- [The storage engine](architecture/storage-engine.md): head, tail, checkpoints, packs, the page cache.
- [The SQL engine](architecture/sql-engine.md): reads, commits, and what a process keeps.

**Reference**

- [The specification](semantics.md): every rule of handlers, views and turns, with an id, the code that decides it and
  the tests that show it. Where a page and the specification differ, the specification is right.
- [API map](reference/api.md): every export, and where it is explained.
- [Configuration and limits](reference/configuration.md): options, errors, limits.

## Elsewhere

- [The tutorial](../packages/template/README.md): a wallet built one idea per file, up to an assistant on pi.
- The package READMEs: [`@restatedev/sessions`](../packages/sessions/README.md),
  [`@restatedev/agents`](../packages/agents/README.md), and the addon's [storage](../packages/sessions/native/README.md).
- [`internal/`](internal/README.md): the design record of code removed on the way to this version, kept so that each
  piece can be brought back; not documentation of an API you can call.
