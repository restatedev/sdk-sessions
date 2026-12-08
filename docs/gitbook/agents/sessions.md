# Sessions, keys, and execution

A chat application's conversation belongs to a **service name and key**, such as `assistant/alice`. That pair chooses the SQL state and the queue for its handlers. A framework may also use a thread ID within the key. Restate serializes exclusive work at the key, even if the application has several threads inside it.

## Five lifetimes to distinguish

| Lifetime               | Identity                                       | What it owns                                                                                                 |
| ---------------------- | ---------------------------------------------- | ------------------------------------------------------------------------------------------------------------ |
| Session object         | Registered service name                        | The schema and the handlers or views that can run for its keys                                               |
| Key                    | Service name plus key                          | Durable SQL state and the exclusive invocation queue                                                         |
| Invocation             | `ctx.request.id`                               | One durable request, including its attempts, invocation storage, and signals                                 |
| Attempt                | `ctx.request.attempt` within the invocation    | One execution of the handler with its local variables, database handle, and signals about the attempt ending |
| Framework conversation | Key and the adapter's root, thread, or session | Stored messages, model and tool progress, and framework state                                                |

There is also a short-lived database session behind `ctx.db`. The next attempt gets a new handle opened on committed state. A later turn gets access to the same conversation by selecting the same key and framework identity.

For a product that supports several independent chats per person, use a conversation key such as `acct42-thread7`. Then a wait in one chat doesn't serialize every chat the person owns. If you choose a key per case instead, everyone working on the case shares both the state and the queue. Enforce access to that key at the application boundary.

## A waiting invocation still owns the key

Consider an agent that is waiting for a supervisor. Its tool calls the separate `approvals` workflow. The invocation can suspend without keeping a process alive. Restate keeps the exclusive slot assigned to it, and requests to other handlers on that key queue.

```mermaid
sequenceDiagram
    participant U as Client
    participant K as Agent key
    participant A as Active chat
    participant W as Approval workflow
    U->>K: Submit chat A
    K->>A: Start A
    A->>W: Await decision with stable call key
    Note over A,K: A suspends and keeps the key
    U->>K: Submit chat B
    Note over K: B queues
    U->>W: Reviewer resolves approval
    W-->>A: Decision wakes A
    A->>A: Fresh attempt resumes the turn
    A-->>U: A finishes
    K->>A: Start B
```

A progress **view** of the agent can run in parallel. An exclusive `history` handler cannot. A decision made on a workflow or separate service can also reach the wait without queuing behind A. This is the reason to put approval resolution outside the waiting key's exclusive handlers.

The same applies to cancellation. A view can request cancellation while a handler holds the key. A second exclusive handler to stop it would wait in its queue. The [Stop chapter](steering.md) shows how a view can find the target from an application-owned turn record.

## What lives at each boundary

```mermaid
flowchart TB
    A["assistant / alice"] --> D[("Primary database")]
    A --> N[("Named database")]
    A --> Q["Invocation queue"]
    D --> U["Application tables"]
    D --> P["pi or LangGraph storage"]
    N --> O["OpenCode session storage"]
    Q --> I["Active invocation"]
    I --> S["Invocation storage and signals"]
    I --> T["Current attempt"]
```

The diagram compares integration choices. pi stores the root conversation in `ctx.db`, and LangGraph stores checkpoints there for its logical thread. OpenCode uses a named database alongside `ctx.db` on the same key. An app still uses the primary database for its own tables when using OpenCode.

The published adapters leave application controls to your handlers and views. You define the chat endpoint, the progress query, and any stop or erasure policy. A separate approval workflow is an application component and has its own durable state. The repository's archived agent layer describes a prior design with a companion and shared conversation contract. Use the current adapter entry points for the behavior in this edition.

## Choose ownership for data and effects

A short conversation can retain a user's preference in its history. A preference required by business logic should have an explicit saved record that is independent of model history trimming. Put it in an application table if it shares the key's lifetime. Give it its own service if it must remain independent of old conversations or if several keys update it.

Apply the same separation to effects. An approval result says what a reviewer decided. A domain receipt says what your service applied. That receipt remains useful when a turn never returned an answer or a model no longer has the tool result in context.

[Session semantics](https://github.com/restatedev/sdk-sessions/blob/23ec4485b90f8100ee09d723e0f45176f0aa50bc/docs/semantics.md#2-sessions-attempts-keep-alive-cancellation-suspension) · [Agent architecture](https://github.com/restatedev/sdk-sessions/blob/23ec4485b90f8100ee09d723e0f45176f0aa50bc/docs/agents/README.md) · [Historical design record](https://github.com/restatedev/sdk-sessions/blob/23ec4485b90f8100ee09d723e0f45176f0aa50bc/docs/internal/README.md).
