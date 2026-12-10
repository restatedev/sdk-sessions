# Choose an integration

`@restatedev/agents` does not force you into a proprietary agent loop. Instead, it exposes three subpath integrations — **`@restatedev/agents/pi`**, **`@restatedev/agents/langgraph`**, and **`@restatedev/agents/opencode`** — each running a real framework inside your session object's handler and backing its persistence with the key's SQLite database.

All three share the exact same Restate session guarantees (per-key isolation, exclusive queue, atomic SQL commits, heartbeats, cancellation, and spans), while differing meaningfully in how they persist history, replay tools, handle model retries, and expose live progress.

## Side-by-side comparison

| Dimension                            | [pi](../gitbook/integrations/pi.md)                                                        | [LangGraph](../gitbook/integrations/langgraph.md)                                        | [OpenCode](../gitbook/integrations/opencode.md)                                                                   |
| ------------------------------------ | ------------------------------------------------------------------------------------------ | ---------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------- |
| **Import path**                      | `@restatedev/agents/pi`                                                                    | `@restatedev/agents/langgraph`                                                           | `@restatedev/agents/opencode`                                                                                     |
| **Programming model**                | Managed turn loop (`Harness`) with declarative tools and automatic compaction              | Explicit `StateGraph` compiled once at module scope; you author every node and edge      | Embedded OpenCode runtime with Effect-based plugins, agents, and session events                                   |
| **Storage location**                 | `ctx.db` (`restate_pi_*` tables)                                                           | `ctx.db` (`langgraph_checkpoints`, `langgraph_writes`)                                   | Named DB `database(ctx.db, 'opencode')`, session `ses_main`                                                       |
| **Live history in a `view`?**        | **No** (handler only; runs migrations on open)                                             | **Yes** (`messages(ctx.db, thread)` reads checkpoints lock-free)                         | **No** (handler only; runs migrations on boot)                                                                    |
| **Interrupted tool recovery**        | Replays `replay: 'safe'` tools under the **same `callId`**; marks unsafe tools interrupted | Resumes pending graph tasks (`app.invoke(null)`) under the **same `config.toolCall.id`** | Marks tool interrupted, appends restart notice, and **asks the model** what to do next (new call ID if re-called) |
| **Suspension via `ctx.suspendable`** | First-class — resumes exact tool call                                                      | First-class — resumes exact tool call                                                    | Risky — model may skip re-calling tool on resume; prefer awaiting `ctx.rpc` directly                              |
| **Model error retry policy**         | Internal (`settings.retry`, default 3 retries; **cut-offs share this counter**)            | Retried by **Restate** (4xx refusals & graph errors mapped to `TerminalError`)           | Internal (up to 10 retries per step, then `TerminalError('unanswered: failed')`)                                  |
| **Tool idempotency key**             | `${ctx.key}:${callId}`                                                                     | `${ctx.key}:${config.toolCall.id}`                                                       | `${ctx.request.id}:${tool}:${effectFields}` (or caller/domain ID)                                                 |
| **Telemetry spans**                  | `model <p>/<m>`, `tool <name>`                                                             | `node <name>`, `model <p>/<m>`, `tool <name>`                                            | `model <p>/<m>` (covers whole step, overlaps tools), `tool <name>`                                                |
| **Peer version sensitivity**         | `~1.8.0` (`pi-ai`, `pi-durable`, `chord`)                                                  | `^1.4.0` / `^1.7.3` / `^1.2.2` (`@langchain/*`)                                          | **Exact pins:** `@opencode/*@2.4.5`, `effect@4.1.0`                                                               |

## Which integration should you pick?

```mermaid
flowchart TB
    Start["Choose an agent integration"] --> Q1{"Need live history views or custom graph topology?"}
    Q1 -->|Yes| LG["LangGraph — compiled graph, live views, Restate retries"]
    Q1 -->|No| Q2{"Want OpenCode's plugin and agent ecosystem?"}
    Q2 -->|Yes| OC["OpenCode — isolated named DB, plugins, model restart"]
    Q2 -->|No| PI["pi — turnkey Harness, compaction, safe tool replay"]
```

- **Choose [pi](../gitbook/integrations/pi.md)** when you want a compact, batteries-included turn loop with built-in context compaction, submission deduplication, and explicit `replay: 'safe'` opt-in per tool.
- **Choose [LangGraph](../gitbook/integrations/langgraph.md)** when you want full control over graph topology, custom state channels, prompt trimming/projection, live read-only history views while a turn is running, and Restate-controlled model retries.
- **Choose [OpenCode](../gitbook/integrations/opencode.md)** when you are already building on OpenCode's agent/plugin architecture and want durable per-key execution with clean isolation from host filesystem discovery.

## Your application always owns the boundary

Regardless of which integration you choose, `@restatedev/agents` keeps the architecture consistent:

```mermaid
flowchart TB
    Ingress["Restate Ingress / Clients"] --> Handler["Your Session Object Handler (auth, validation, routing)"]
    Handler --> Ask["Adapter ask(ctx, ...)"]
    Ask --> Framework["pi / LangGraph / OpenCode Runtime"]
    Framework --> Storage[("Per-Key SQLite State")]
    Handler --> View["Your Read-Only Views (progress, stop)"]
    View --> Storage
```

Your session object defines the public API, validates callers, owns business tables and domain receipts, and controls when and how turns are cancelled.

Dive into each framework next: [pi](../gitbook/integrations/pi.md), [LangGraph](../gitbook/integrations/langgraph.md), and [OpenCode](../gitbook/integrations/opencode.md).

[Package export map](https://github.com/restatedev/sdk-sessions/blob/760574673a7f575e20eb14ac173c7667672c35b5/packages/agents/package.json) · [Upstream agents overview](https://github.com/restatedev/sdk-sessions/blob/760574673a7f575e20eb14ac173c7667672c35b5/docs/agents/README.md) · [Known framework limits](https://github.com/restatedev/sdk-sessions/blob/760574673a7f575e20eb14ac173c7667672c35b5/docs/agents/limits.md)
