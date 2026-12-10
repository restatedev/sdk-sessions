# Documentation

These pages tell you how to build on session objects (`@restatedev/sessions`) and how to run an agent framework on
them — pi, LangGraph or OpenCode (`@restatedev/agents`). Find the question you have below, and read that page.

## Start

Read [the book, Sessions and agents in TypeScript](gitbook/README.md), for a guided tour of sessions, conversations, and turn recovery, chapter by chapter.

| Page                                           | Read it to                                                                                     |
| ---------------------------------------------- | ---------------------------------------------------------------------------------------------- |
| [Getting started](start/first-session.md)      | go from an empty directory to a session object answering a request                             |
| [Concepts](start/mental-model.md)              | learn the model: object, key, database, handler, view, attempt                                 |
| [The tutorial](../packages/template/README.md) | build a wallet one idea per file, from a session object with one handler to an assistant on pi |

## Session objects

| Page                                           | Read it to                                                                        |
| ---------------------------------------------- | --------------------------------------------------------------------------------- |
| [The database](sessions/database.md)           | query, write, group writes in a transaction, change the schema                    |
| [Retries](sessions/retries.md)                 | write a handler that is safe to run again from its first line                     |
| [Calls and sends](sessions/calls-and-sends.md) | call other services, send messages, send with a transaction, use idempotency keys |
| [Long work](sessions/long-work.md)             | keep an attempt alive through slow work, and let it suspend on a call             |
| [Signals](sessions/signals.md)                 | wait for signals sent to an invocation, and keep its own state across attempts    |
| [Cancellation](sessions/cancellation.md)       | know what a cancellation does to a handler, its calls and its database            |
| [Views](sessions/views.md)                     | read a key's database while a handler writes it                                   |
| [Operations](applications/operations.md)       | serve, configure the cache and the object store, know the limits                  |
| [Testing](applications/testing.md)             | test a session object without Restate, and against a real Restate                 |

## Agent frameworks

| Page                                   | Read it to                                                                     |
| -------------------------------------- | ------------------------------------------------------------------------------ |
| [Overview](agents/README.md)           | see the layers a turn passes through                                           |
| [pi](integrations/pi.md)               | run pi with `openStorage`, `ask`, `messages` and `spans`                       |
| [LangGraph](integrations/langgraph.md) | run a compiled LangGraph graph with `SqlCheckpointSaver`, `ask` and `messages` |
| [OpenCode](integrations/opencode.md)   | run OpenCode with `ask` and `messages`                                         |
| [Turns](agents/turns.md)               | know what a turn is, how it ends, and where the frameworks differ              |
| [Tools](agents/tools.md)               | write a tool that survives a retry, does long work, or waits on a service      |
| [Limits](agents/limits.md)             | know what the integrations do that you may not expect, and what to do today    |

## Reference

- [The specification](semantics.md): every rule of handlers, views and turns, with an id, the code that decides it and
  the tests that show it. The other pages link to the rules they rest on; where a page and the specification differ,
  the specification is right.
- The package READMEs: [`@restatedev/sessions`](../packages/sessions/README.md) and
  [`@restatedev/agents`](../packages/agents/README.md), and the addon's
  [storage](../packages/sessions/native/README.md).
- [`internal/`](internal/README.md): the design record of code removed on the way to this version, kept so that each
  piece can be brought back; not documentation of an API you can call.
