# Choose an integration

`@restatedev/agents` has one integration per framework: `@restatedev/agents/pi`, `@restatedev/agents/langgraph` and
`@restatedev/agents/opencode`. Each runs the framework in your handler, with its storage in the key's database, and
gives a turn (`ask`) and the history (`messages`). They share what session objects give: a database and a queue per
key, retries from the first line, keep-alive, suspension, cancellation and spans. This page shows where they differ.

- **pi** runs the loop: you write tools and the agent's settings. It compacts long conversations, and runs a tool
  cut off by a crash again when you declare it safe to.
- **LangGraph** runs your graph, compiled once at module scope. Its history can be read in a view, while a turn runs.
- **OpenCode** runs its own loop, with your tools in plugins, in a database of its own beside `ctx.db`.

```mermaid
flowchart TB
    Start["which integration?"] --> Q1{"read the history while a turn runs,<br/>or shape the loop as a graph?"}
    Q1 -->|yes| LG["LangGraph"]
    Q1 -->|no| Q2{"building on OpenCode's agents and plugins?"}
    Q2 -->|yes| OC["OpenCode"]
    Q2 -->|no| PI["pi: the loop, compaction, tools that run again"]
```

[Turns](../agents/turns.md#where-the-frameworks-differ) and [tools](../agents/tools.md#where-the-frameworks-differ)
compare the three in detail, [conversations](../agents/conversations.md#where-each-framework-keeps-it) says where each
stores its conversation, and [limits](../agents/limits.md) lists what each does that you may not expect.
