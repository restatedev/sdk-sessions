# Choose an integration

`@restatedev/agents` has one integration per framework: `@restatedev/agents/pi`, `@restatedev/agents/langgraph` and
`@restatedev/agents/opencode`. Each runs the framework in your handler, with its storage in the key's database, and
gives a turn (`ask`) and the history (`messages`). They share what session objects give: a database and a queue per
key, retries from the first line, keep-alive, suspension, cancellation and spans. This page shows where they differ.

|                                | [pi](pi.md)                                                    | [LangGraph](langgraph.md)                                       | [OpenCode](opencode.md)                                        |
| ------------------------------ | -------------------------------------------------------------- | --------------------------------------------------------------- | -------------------------------------------------------------- |
| You write                      | tools and the agent's settings; pi runs the loop               | the graph, compiled once at module scope                        | plugins with tools; OpenCode runs the loop                     |
| Stored in                      | `ctx.db`, `restate_pi_…` tables                                | `ctx.db`, `langgraph_…` tables                                  | its own database beside `ctx.db`                               |
| History in a view              | no: a handler                                                  | yes                                                             | no: a handler                                                  |
| A tool call cut off by a crash | runs again under its call id, if `replay: 'safe'`              | runs again under its call id                                    | marked interrupted; the model decides whether to call it again |
| A tool that suspends           | resumes that call                                              | resumes that call                                               | resumes by asking the model: prefer awaiting the call directly |
| A tool's idempotency key       | `${ctx.key}:${callId}`                                         | `${ctx.key}:${toolCall.id}`                                     | the invocation, the tool and the effect's fields               |
| A model request that fails     | pi retries, then the turn ends; cut-offs count with the errors | a refusal ends the turn; Restate retries the rest               | OpenCode retries, then the turn ends                           |
| Peer versions                  | `~1.8.0`                                                       | `^1.4.0` (`@langchain/core`), `^1.7.3` (`@langchain/langgraph`) | exactly `2.4.5` (`@opencode/*`) and `effect` `4.1.0`           |

```mermaid
flowchart TB
    Start["which integration?"] --> Q1{"read the history while a turn runs,<br/>or shape the loop as a graph?"}
    Q1 -->|yes| LG["LangGraph"]
    Q1 -->|no| Q2{"building on OpenCode's agents and plugins?"}
    Q2 -->|yes| OC["OpenCode"]
    Q2 -->|no| PI["pi: the loop, compaction, tools that run again"]
```

[Turns](../agents/turns.md#where-the-frameworks-differ) and [tools](../agents/tools.md#where-the-frameworks-differ)
compare the three in detail, and [limits](../agents/limits.md) lists what each does that you may not expect.
