# The mental model

Start with a session object called `assistant`. A request to `assistant/alice/chat` selects the `alice` key, where one handler can write and views can read committed data. `assistant/bob/chat` selects a different database and queue.

```mermaid
flowchart TB
    A["assistant"] --> K1["Key alice"]
    A --> K2["Key bob"]
    K1 --> Q["Exclusive queue"]
    K1 --> D[("SQL state")]
    Q --> H["Chat handler"]
    H --> D
    V["Concurrent view"] --> D
    K2 --> S[("Separate SQL state")]
```

| Term           | What it means in this SDK                                       |
| -------------- | --------------------------------------------------------------- |
| Session object | A named Restate definition with a SQL database per key          |
| Invocation     | One durable request to a handler or view                        |
| Attempt        | One execution of that request in Node                           |
| Conversation   | The records a framework keeps for one key and thread or session |
| Turn           | One framework `ask`, starting from one submitted message        |
| Model request  | One provider request inside the turn                            |

The handler starts at its first line on every attempt. Its local variables start over. The database and the invocation's own durable storage supply what was saved. For a tool call or model reply, the applicable framework decides which stored progress it can use.

There are three common ways to return to the same conversation:

- A new attempt runs the same invocation and uses the same `ctx.request.id`.
- A new invocation with the same application `requestId` asks the adapter to locate a turn the framework already stores.
- A new invocation with a new `requestId` submits another turn while keeping the key's prior history.

Those layers explain most surprises. A second chat queues while the first is suspended. A second attempt can finish the first chat. An idle process and a still active invocation can coexist.

The [session chapter](../agents/sessions.md) develops the lifetimes and [turn recovery](../agents/turns.md) shows the sequences. [Upstream concepts](https://github.com/restatedev/sdk-sessions/blob/23ec4485b90f8100ee09d723e0f45176f0aa50bc/docs/concepts.md) · [Semantics specification](https://github.com/restatedev/sdk-sessions/blob/23ec4485b90f8100ee09d723e0f45176f0aa50bc/docs/semantics.md).
