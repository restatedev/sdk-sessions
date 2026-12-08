# Choose an integration

Each integration runs a framework inside a session object's handler, gives it access to the key's durable storage, and provides an `ask` entry point. Choose by the model and tool framework your application uses, how it needs to read history, and how it should recover interrupted work.

| Integration               | Use when                                                                                       | History                                                         | Interrupted tool                                                   |
| ------------------------- | ---------------------------------------------------------------------------------------------- | --------------------------------------------------------------- | ------------------------------------------------------------------ |
| [pi](pi.md)               | You want a turn loop with framework-owned conversation state and declared tool replay behavior | Native messages from an exclusive handler                       | Replays a safe tool with the same call ID                          |
| [LangGraph](langgraph.md) | You want to author the graph, model nodes, state, and transitions                              | Native messages from the latest checkpoint in a view or handler | Can resume its pending tasks with the existing call ID             |
| [OpenCode](opencode.md)   | You want OpenCode's agent and plugin model                                                     | Native session records from an exclusive handler                | Marks interruption and lets the model decide whether to call again |

All three use the same session semantics for the key and invocation. They differ in what constitutes a completed turn and what they do when a new message follows unfinished work. See the [turn chapter](../agents/turns.md) before relying on retry and cancellation behavior.

## The application defines the interface

Choose a session object, give it an exclusive handler that calls `ask`, and expose views and tools appropriate to your app. Keep business authorization and durable effect receipts in application code. Each framework handles model and tool behavior with its own API.

```mermaid
flowchart TB
    H["Your chat handler"] --> A["Framework adapter: ask"]
    A --> F["Framework model and tools"]
    F --> D[("Per-key durable state")]
    H --> R["Restate invocation and attempt"]
    V["Application view"] --> D
```

[Exported integration paths](https://github.com/restatedev/sdk-sessions/blob/23ec4485b90f8100ee09d723e0f45176f0aa50bc/packages/agents/package.json) · [Upstream layers and controls](https://github.com/restatedev/sdk-sessions/blob/23ec4485b90f8100ee09d723e0f45176f0aa50bc/docs/agents/README.md) · [Framework limits](https://github.com/restatedev/sdk-sessions/blob/23ec4485b90f8100ee09d723e0f45176f0aa50bc/docs/agents/limits.md).
