# History and context

What the framework stores, what the model sees, and what you return through a history endpoint are decisions at different layers. Deleting a displayed message or filtering a model request does not automatically delete the framework's stored state.

## pi manages its root context

pi's Harness stores the root conversation and compacts model context as the conversation grows. The stored agent configuration is chosen when the root is first created. A deployment with different defaults still finds the existing configuration. To change it, open the Harness over the same session storage and call `configure` on the root.

The repository documents a compaction caveat. If `ask` finishes and closes the Harness before background compaction finishes, that work can be aborted and repeated on a later turn. Configuring `settings.compaction.backgroundTokens: 0` makes compaction happen in a run rather than as background work.

## LangGraph uses graph state

`SqlCheckpointSaver` persists the graph's state by thread and namespace. `messages(ctx.db, thread)` reads the latest checkpoint's message channel. Your graph chooses which messages to send to its model and may add trimming or summarization.

Keep the human message with the current `requestId` accessible in the graph's state while its turn can retry. The adapter finds that message to resume the run. Removing it too early can cause a retry to submit the same prompt again. Use a projection for model input when you want to trim the request without losing the state needed for recovery.

Each checkpoint stores the graph state for that point. Set a retention policy for threads you no longer need. The checkpointer has `deleteThread(threadId)` for that purpose. This is separate from application data and client views that you may retain.

## OpenCode owns its session history

OpenCode stores its primary session, including native message parts, in a named database. The adapter finds an answer within that ordered session record. It can start a background title request on the first turn that is not shown as a primary model span. Session state and context belong to OpenCode, and `messages` returns the stored records without starting another model run.

```mermaid
flowchart TB
    D[("Framework storage")] --> H["Native history read"]
    D --> M["Framework selects model input"]
    H --> U["App renders selected fields"]
    M --> R["Next model request"]
    E[("Application receipts")] --> P["Progress or audit view"]
```

For example, show a long tool result collapsed in your UI, let the framework summarize it for a model request, and keep the external operation receipt in an app table. Each action can succeed independently. Inspect both invocation state and application receipts when a turn's history contains a partial answer.

[pi compaction and configuration](https://github.com/restatedev/sdk-sessions/blob/23ec4485b90f8100ee09d723e0f45176f0aa50bc/docs/agents/limits.md#pi) · [LangGraph history and checkpoint limits](https://github.com/restatedev/sdk-sessions/blob/23ec4485b90f8100ee09d723e0f45176f0aa50bc/docs/agents/langgraph.md#history-in-a-view) · [Checkpointer source](https://github.com/restatedev/sdk-sessions/blob/23ec4485b90f8100ee09d723e0f45176f0aa50bc/packages/agents/src/langgraph/checkpointer.ts) · [OpenCode history](https://github.com/restatedev/sdk-sessions/blob/23ec4485b90f8100ee09d723e0f45176f0aa50bc/docs/agents/opencode.md#history).
