# Table of contents

- [Sessions and agents in TypeScript](README.md)

## Start here

- [The mental model](start/mental-model.md)
- [Your first session object](start/first-session.md)
- [Your first agent turn](../start/first-agent.md)

## Sessions

- [SQL, views, and schema changes](sessions/database.md)
- [Transactions and retry safety](sessions/transactions.md)
- [Calls, sends, and commit](sessions/communication.md)
- [Long work, cancellation, and suspension](sessions/long-work.md)
- [Invocation storage and signals](sessions/signals.md)

## Agents

- [Sessions, keys, and execution](agents/sessions.md)
- [Conversations and messages](../agents/conversations.md)
- [Turns and recovery](agents/turns.md)
- [Tools and side effects](agents/tools.md)
- [Approvals and long waits](agents/signals.md)
- [Stopping a turn](agents/steering.md)
- [History and context](agents/history.md)

## Framework integrations

- [Choose an integration](../integrations/overview.md)
- [pi](integrations/pi.md)
- [LangGraph](integrations/langgraph.md)
- [OpenCode](integrations/opencode.md)

## Building an application

- [Clients and progress views](../applications/clients.md)
- [Operating sessions and agents](applications/operations.md)
- [Testing sessions and turns](applications/testing.md)

## Under the hood

- [The explicit recovery protocol and VM](../architecture/explicit-recovery.md)
- [Tiered SQLite storage engine](../architecture/storage-engine.md)
- [Embedded SQL execution and caching](../architecture/sql-engine.md)

## Reference

- [API map](../reference/api.md)
- [Configuration and limits](../reference/configuration.md)
- [Version and sources](reference/sources.md)
