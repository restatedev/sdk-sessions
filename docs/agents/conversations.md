# Conversations

A conversation is what a framework stores in a key's database: the messages, the model's replies, its tool calls and
their results, and the framework's own state. Each integration keeps the framework's own records and returns them as
they are. This page says where each stores them, who can read them while a turn runs, and what a conversation is not.

## Where each framework keeps it

```mermaid
flowchart TB
    Key["key assistant/alice"] --> DB[("ctx.db")]
    Key --> Named[("database(ctx.db, 'opencode')")]
    DB --> App["your tables (schema)"]
    DB --> Pi["pi: restate_pi_… tables"]
    DB --> LG["LangGraph: langgraph_checkpoints, langgraph_writes"]
    Named --> OC["OpenCode: its migrations, session ses_main"]
```

|           | Stored in                                             | One conversation is          | `messages` returns          | History read in     |
| --------- | ----------------------------------------------------- | ---------------------------- | --------------------------- | ------------------- |
| pi        | `ctx.db`, tables `restate_pi_…`                       | pi's root conversation       | pi's `Message[]`            | a handler           |
| LangGraph | `ctx.db`, `langgraph_checkpoints`, `langgraph_writes` | a thread (`main` by default) | LangChain's `BaseMessage[]` | a handler or a view |
| OpenCode  | its own database beside `ctx.db`, `opencode`          | the session `ses_main`       | `OpenCodeMessage[]`         | a handler           |

- pi's and OpenCode's `messages` open the framework's storage, which runs its migrations: a view's read-only database
  refuses them. Read their history in a handler, which waits while a turn of the key runs or is suspended.
- LangGraph's `messages(ctx.db)` reads the thread's latest checkpoint and writes nothing, so it works in a view, beside
  a running turn. Each step is stored before the next starts, so a view sees the model's tool calls, then their
  results, as they land.
- To show a pi or OpenCode turn while it runs, record what you need in a table of your own from the handler, and read
  it in a view ([turns](turns.md#what-a-turn-is) has one).

## Across turns

```mermaid
sequenceDiagram
    participant C as caller
    participant H as chat
    participant DB as alice's database
    C->>H: turn 1: "Move 50 from 1 to 2"
    H->>DB: the message, the tool call, its result, the reply
    H-->>C: "Moved 50."
    C->>H: turn 2: "What did I just move?"
    H->>DB: reads turn 1, stores the message and the reply
    H-->>C: "50, from account 1 to account 2."
```

A turn may make several model requests and tool calls before it answers; `ask` returns the answer's text, and the
conversation holds the rest.

## What a conversation is not

- **Not the record of what happened.** A tool's result in the conversation is what the model saw. A crash between a
  tool's call and the storing of its result leaves the call unanswered, though the callee did its work; LangGraph
  answers such a call with an error message before the next turn ([limits](limits.md#langgraph)). Keep what happened
  in the callee's tables, and read it there.
- **Not your settings.** A user's limits or preferences that your code acts on belong in a table of your own:
  compaction can drop an old message, and a trimmed thread loses it.
- **Not an audit log.** pi compacts a long conversation, and LangGraph's `deleteThread` drops a thread. Record what
  must be kept in a table of your own, as it happens.
- **Not the turn's status.** A turn cancelled, failed or killed leaves the conversation ending in a message with no
  answer, or an error answer to a tool call. Tell a turn's outcome from its invocation (`attach`, or a table of your
  own), not from the last message.

## Growth and change

- **pi** keeps the agent a conversation was created with, and compacts a long conversation with a summarization
  request to the model ([pi](../integrations/pi.md#the-agent-of-a-conversation), [limits](limits.md#pi)).
- **LangGraph** keeps every checkpoint, each with the whole state: a thread grows with its length. Call
  `new SqlCheckpointSaver(ctx.db).deleteThread(thread)` when it is no longer needed. Trim what the model sees inside
  your model node, and keep the turn's human message in the state: `ask` finds a turn by it
  ([limits](limits.md#langgraph)).
- **OpenCode** makes one more model request on a session's first turn, to title it; it has no span.

A key's database holds up to 10 GiB ([operations](../applications/operations.md#limits)).

## Ids

| Id                                      | Names                                                 | Use it for                                          |
| --------------------------------------- | ----------------------------------------------------- | --------------------------------------------------- |
| the key, `ctx.key`                      | the conversation, its database and its queue          | routing a user's request to their conversation      |
| an ingress `idempotency-key`            | one invocation, however often the client sends it     | a client's retries of one request                   |
| the invocation id, `ctx.request.id`     | one invocation, every attempt of it                   | cancelling, attaching; the default request id       |
| the request id, `ask`'s `requestId`     | one turn, whichever invocation asks it                | a message the client may send twice                 |
| the tool call id                        | one tool call, kept when pi or LangGraph run it again | a tool's idempotency key, with `ctx.key`            |
| an id of the effect (an order, a grant) | the work in the world                                 | the callee's own record that the work was done once |

## Exactly

- [T-6](../semantics.md#turns): `messages`, and where each can run.
- [T-21](../semantics.md#langgraph), [T-26](../semantics.md#langgraph): LangGraph finds a turn by its message, and
  answers open tool calls.
- [T-44](../semantics.md#opencode), [T-47](../semantics.md#opencode): OpenCode's `messages`, and its spans.
