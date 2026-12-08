# Sessions and agents in TypeScript

Build applications with `@restatedev/sessions` and `@restatedev/agents` from **restatedev/sdk-sessions**.

A session object gives every key a SQL database and an exclusive handler queue. An agent uses that boundary to store a conversation and recover model and tool work across attempts. pi, LangGraph, and OpenCode each bring their own runtime and history format.

If you usually write Python, read the [mental model](start/mental-model.md) for the execution concepts, then run the [session quickstart](start/first-session.md) and [agent quickstart](start/first-agent.md) in Node. The examples use TypeScript.

| If you want to understand                                  | Start here                                            |
| ---------------------------------------------------------- | ----------------------------------------------------- |
| What a key owns and what waits in its queue                | [Sessions, keys, and execution](agents/sessions.md)   |
| What is stored as a conversation and what clients can read | [Conversations and messages](agents/conversations.md) |
| Which work repeats after a crash, cancellation, or kill    | [Turns and recovery](agents/turns.md)                 |
| How to commit a write and dispatch a message together      | [Calls, sends, and commit](sessions/communication.md) |
| How a tool waits for a decision without holding a process  | [Approvals and long waits](agents/signals.md)         |
| How the three frameworks differ                            | [Choose an integration](integrations/overview.md)     |

This edition follows upstream `main` at `23ec4485b90f`. The package manifests say `0.14.0`. Use Node 24 or later and the Restate runtime with explicit recovery enabled. [Version and sources](reference/sources.md) gives the build and validation details.
