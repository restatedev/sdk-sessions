# History and context

In a long-lived agent, three distinct views of "history" quickly diverge:

1. **Stored framework state** — every entry, checkpoint, or part persisted in SQLite for crash recovery.
2. **Model context** — the bounded token window actually sent to the LLM on the next request.
3. **Application UI & audit trail** — what end users see on screen and what compliance records permanently.

```mermaid
flowchart TB
    FS[("Framework Storage (SQLite)")] --> Native["messages() Native History"]
    FS --> ModelCtx["Framework Context Selection / Compaction"]
    Native --> UI["App UI Projection (sanitized DTOs)"]
    ModelCtx --> LLM["Next Model Request"]
    Receipts[("App Tables & Domain Receipts")] --> Audit["Progress Views & Audit Trail"]
```

Each integration handles storage growth, compaction, and configuration updates differently.

## pi: Harness-owned context and compaction

pi's `Harness` owns the root conversation in `restate_pi_*` tables and automatically compacts older turns as the context grows.

### Two pi-specific behaviors you must plan for

1. **The `agent` option only applies when a key's root conversation is first created.** If you deploy a new code release that changes `options.agent.model` (say, upgrading from `gpt-4o-mini` to `gpt-4o`), **existing keys keep using their originally stored agent configuration!** To migrate an existing key's model or system prompt, expose a handler that opens the Harness directly and calls `root.configure(...)`:

```ts
import { BACKGROUND_CONTEXT } from '@earendil-works/chord/context';
import { createRegistry, Harness } from '@earendil-works/pi-durable';
import { openStorage } from '@restatedev/agents/pi';

reconfigure: async (ctx, modelId: string) => {
  const harness = await Harness.open(
    await openStorage(ctx.db),
    { models, registry: createRegistry() },
    BACKGROUND_CONTEXT,
  );
  try {
    const root = await harness.root(BACKGROUND_CONTEXT);
    await root.configure({ model: { provider: 'openai', modelId } }, BACKGROUND_CONTEXT);
  } finally {
    await harness.close(BACKGROUND_CONTEXT);
  }
};
```

2. **Background compaction gets aborted when `ask` closes the Harness.** When context size crosses `contextWindow - reserveTokens - backgroundTokens`, pi kicks off a background compaction task. Because `ask` closes the Harness as soon as the turn's answer settles, unfinished background compaction is aborted and retried on subsequent turns until context hits `contextWindow - reserveTokens` (in-turn compaction). To avoid wasted background compaction tokens, configure in-turn compaction explicitly:

```ts
const options = {
  models,
  agent: { model: { provider: 'openai', modelId } },
  settings: {
    compaction: { backgroundTokens: 0 },
  },
};
```

## LangGraph: full checkpoints, projections, and retention

`SqlCheckpointSaver` stores every step's **full serialized graph state** in `langgraph_checkpoints` and pending task writes in `langgraph_writes`. That makes resume and time-travel debugging effortless, with three practical implications:

1. **Preserve the current turn's `HumanMessage` (with its `id`) in graph state.** `ask` locates an in-flight or completed turn by searching `state.values.messages` for `m.getType() === 'human' && m.id === requestId`. If a graph node trims or overwrites the active `HumanMessage` from state while the turn can still retry, Attempt 2 will not find `requestId` and will **submit the prompt a second time**!
   - **Right way to trim context:** Keep the canonical messages in graph state (at least through the active turn) and slice or summarize a **projection** right before calling `model.invoke(trimmedMessages)` inside your model node.
2. **Do not have graph nodes inject synthetic `HumanMessage`s mid-turn.** `ask` treats the latest `HumanMessage` in the channel as the turn boundary. If your graph architecture intentionally appends synthetic `HumanMessage` instances inside a turn, drive `app.invoke` directly with `runConfig(ctx, { signal })` instead of calling `ask`.
3. **Set a checkpoint retention policy.** Because every superstep persists a full snapshot of graph state, long-lived threads accumulate storage steadily (and remember the 10 GiB per-key SQLite cap). Call `deleteThread(threadId)` when conversations expire or archive them to external storage:

```ts
import { SqlCheckpointSaver } from '@restatedev/agents/langgraph';

clearHistory: async (ctx, thread = 'main') => {
  await new SqlCheckpointSaver(ctx.db).deleteThread(thread);
};
```

## OpenCode: isolated session history and background title requests

OpenCode stores its entire conversation in the single session `ses_main` inside the named database `database(ctx.db, 'opencode')`.

- **Machine isolation:** The adapter unconditionally disables project, global, and system config/instruction discovery, strips the `core/environment` built-in instruction (so cwd, OS, date, and git status never leak into prompts), and pins the session directory to `'/'`.
- **First-turn title request:** On a session's first turn, OpenCode may issue a secondary background model request to generate a session title. `SpanTracker` only opens `model` spans for `kind === 'primary'` requests, so that title request does not clutter primary turn spans — though it still consumes provider tokens unless disabled in OpenCode `config`.
- **Reading history safely:** `messages(ctx, options)` boots OpenCode on `database(ctx.db, 'opencode')` **without** running `host.sweep` (`SessionRestart`), so reading history never accidentally resumes an abandoned turn. Because booting runs migrations, `messages` must run in an exclusive handler.

## Designing clean UI history and audit trails

Across all three frameworks, follow three simple guidelines for production apps:

- **Collapse verbose tool payloads in UI projections.** Keep raw tool JSON for debugging and model reasoning, while exposing concise, sanitized fields (tool name, summary, status) to browsers.
- **Keep compliance and billing records in your own SQL tables.** Write an explicit `audit_events` table via `sessionObject({ schema })` (or send events to an audit service via `tx.send`) so compaction or `deleteThread` can never erase legally required records.
- **Reconcile unfinished turns explicitly.** If a turn fails terminally, is cancelled, or is killed, its stored framework history may end with an unanswered user prompt or an error tool result. Pair history reads with invocation outcome or your application's turn table to render clear status badges in the UI.

Now let's compare all three integrations head-to-head and examine each one in detail in [Choose an integration](../../integrations/overview.md).

[pi limits & compaction](https://github.com/restatedev/sdk-sessions/blob/760574673a7f575e20eb14ac173c7667672c35b5/docs/agents/limits.md#pi) · [LangGraph history](https://github.com/restatedev/sdk-sessions/blob/760574673a7f575e20eb14ac173c7667672c35b5/docs/agents/langgraph.md#history-in-a-view) · [Checkpointer source](https://github.com/restatedev/sdk-sessions/blob/760574673a7f575e20eb14ac173c7667672c35b5/packages/agents/src/langgraph/checkpointer.ts) · [OpenCode history](https://github.com/restatedev/sdk-sessions/blob/760574673a7f575e20eb14ac173c7667672c35b5/docs/agents/opencode.md#history)
