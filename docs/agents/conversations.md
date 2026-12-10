# Conversations and messages

A **conversation** is the durable sequence of user prompts, model replies, tool requests, tool results, and framework metadata stored inside a key's database. Rather than inventing a lowest-common-denominator message schema that strips away provider-specific features (reasoning blocks, structured tool calls, multimodal parts, checkpoint metadata), `@restatedev/agents` lets each framework store and return its **own native records**.

## Following a conversation across turns

Suppose `assistant/alice` receives _"Transfer \$50 from account 1 to account 2"_. The model decides to call a `transfer` tool, the tool invokes a `books` session object and returns a receipt, and the model writes a confirmation reply. Later, a second request — _"What did I just transfer?"_ — arrives on the same key and starts a new turn with full access to the prior conversation:

```mermaid
sequenceDiagram
    participant C as Client
    participant H as chat Handler
    participant A as Framework Adapter
    participant DB as Key SQLite DB

    C->>H: Turn 1: "Transfer $50 from 1 to 2"
    H->>A: ask(ctx, options, prompt, { requestId: A })
    A->>DB: Commit user message A
    A->>DB: Commit model tool request (transfer)
    A->>DB: Commit tool result (receipt #91)
    A->>DB: Commit final assistant reply
    A-->>C: "Done — transferred $50 (receipt #91)."

    C->>H: Turn 2: "What did I just transfer?"
    H->>A: ask(ctx, options, prompt, { requestId: B })
    A->>DB: Load prior history + commit user message B
    A->>DB: Commit final assistant reply
    A-->>C: "You transferred $50 from account 1 to account 2."
```

A single `ask(...)` call may execute **many** model requests and tool rounds internally before returning the final assistant text string. The returned `string` is merely a convenient summary; the full trace of intermediate tool calls and results lives in the framework's SQLite tables.

## Watching a turn unfold in committed storage

To see what a client or view can observe _during_ a turn, trace a LangGraph thread (whose `messages(ctx.db)` works inside a concurrent read-only view) with `durability: 'sync'`:

| Moment in Turn A              | Committed `messages` channel in latest checkpoint                                 | What a polling view observes                                                        |
| ----------------------------- | --------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------- |
| 1. Prompt submitted           | `[HumanMessage(id: "friday-7")]`                                                  | User prompt is durable; model has not answered yet                                  |
| 2. Model node completes       | `[HumanMessage, AIMessage(tool_calls: [{ id: "cal-1", name: "calendar" }])]`      | Tool request is visible, with **no result yet**                                     |
| 3. Tool node completes        | `[HumanMessage, AIMessage, ToolMessage(tool_call_id: "cal-1", content: "...")]`   | Tool result is committed; final model synthesis pending                             |
| 4. Final model node completes | `[HumanMessage, AIMessage, ToolMessage, AIMessage(content: "Here is Friday...")]` | Assistant text exists; confirm invocation completion before declaring the turn done |
| 5. Turn B starts              | `[...prior messages, HumanMessage(id: "monday-8")]`                               | New turn appended to the same thread                                                |

Now observe what happens if a crash strikes between moments 2 and 3 (the model requested `cal-1`, the tool called the calendar service, and Node died before committing moment 3):

- **While Turn A is retrying**, a view sees the `AIMessage` with `tool_calls: [cal-1]` and no `ToolMessage`. Even though the view sees no tool result yet, the calendar service **may already have committed the booking**!
- **When Turn A resumes**, LangGraph finds `friday-7` as the latest human message with pending tasks (`state.tasks.length > 0`) and resumes the tool node under the same `cal-1` ID.
- **If an operator killed Turn A instead**, and Turn B arrives next, LangGraph inserts a synthetic error `ToolMessage` (`"This tool call was cancelled before it finished."`) for `cal-1` before appending Turn B's human message — even if the calendar service had actually booked the slot!

That contrast is why you must always read **business state from the callee's ledger**, and read **conversation history to understand what the model saw**.

## What each adapter persists

| Adapter       | Storage location                                       | Conversation identity                              | Native record type returned by `messages`                          | Callable from a `view`?                                                     |
| ------------- | ------------------------------------------------------ | -------------------------------------------------- | ------------------------------------------------------------------ | --------------------------------------------------------------------------- |
| **pi**        | `ctx.db` (`restate_pi_*` tables)                       | Harness root conversation (`ROOT_CONVERSATION_ID`) | `readonly Message[]` (`@earendil-works/pi-ai` typed content parts) | **No** (handler only — `SqliteStorage.open` runs migrations)                |
| **LangGraph** | `ctx.db` (`langgraph_checkpoints`, `langgraph_writes`) | `thread` (default `'main'`)                        | `BaseMessage[]` (`@langchain/core` message instances)              | **Yes** (`messages(ctx.db, thread)` checks `sqlite_master` without writing) |
| **OpenCode**  | Named DB `database(ctx.db, 'opencode')`                | Single session `ses_main` (`directory: '/'`)       | `OpenCodeMessage[]` (`SessionMessage.Info` with native parts)      | **No** (handler only — booting OpenCode runs migrations)                    |

Because pi and OpenCode require an exclusive handler for `messages(...)`, calling their `history` handler while `chat` is still running queues behind `chat`. If your UI needs live mid-turn updates for pi or OpenCode, write the UI fields you want (status, partial tool milestones, final answer) to a dedicated application table in `ctx.db` and expose a read-only `view` over that table.

## Six IDs to keep strictly separate

A production agent application touches six different identifiers. Treating two of them as interchangeable leads to subtle deduplication bugs:

| Identifier                                  | Scope / owner               | What it identifies                                                                                                                                      |
| ------------------------------------------- | --------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Object key** (`ctx.key`)                  | Session object              | Which SQLite database and exclusive queue handles the request                                                                                           |
| **Ingress `idempotency-key`**               | Restate HTTP ingress        | Deduplicating client HTTP retries into a single Restate invocation                                                                                      |
| **Invocation ID** (`ctx.request.id`)        | One Restate request         | Tracking, attaching to, signalling, or cancelling one invocation; default `requestId`                                                                   |
| **`requestId`** (`AskOptions.requestId`)    | Framework submission        | Locating the same turn across retries or new invocations (`HumanMessage.id` in LangGraph, submission `requestId` in pi, `msg_${requestId}` in OpenCode) |
| **Tool call ID** (`callId` / `toolCall.id`) | Model's native tool request | Matching a tool invocation to its result; reused on pi/LangGraph replay (new ID on OpenCode restart)                                                    |
| **Business effect ID**                      | Your domain service         | Authoritative idempotency key for an external mutation (survives kills, new invocations, and retention expiry)                                          |

## Projecting history cleanly for clients

Treat **stored framework state**, **model prompt input**, and **UI display history** as three distinct projections:

1. **Sanitize before sending to browsers.** Native framework records often include internal tool arguments, raw error traces, system prompts, or checkpoint metadata that end users should not see. Map `messages(...)` to an explicit DTO in your handler or view.
2. **Don't rely on framework history for immutable audit logs.** Context compaction (in pi), thread trimming or `deleteThread` (in LangGraph), or provider error cleanup can alter what `messages(...)` returns. Record compliance or billing events in dedicated application tables as they happen.
3. **Don't infer turn success solely from the last message.** An unfinished or killed turn may leave an unanswered user prompt, an assistant tool request, or a synthetic error `ToolMessage` at the end of history. Combine framework history with invocation outcome or an explicit turn-status row when displaying turn status to users.

Next, let's walk through the complete turn recovery matrix across crashes, cancellations, and kills in [Turns and recovery](../gitbook/agents/turns.md).

[Turn rules in semantics spec](https://github.com/restatedev/sdk-sessions/blob/760574673a7f575e20eb14ac173c7667672c35b5/docs/semantics.md#turns) · [pi history](https://github.com/restatedev/sdk-sessions/blob/760574673a7f575e20eb14ac173c7667672c35b5/docs/agents/pi.md#history) · [LangGraph history](https://github.com/restatedev/sdk-sessions/blob/760574673a7f575e20eb14ac173c7667672c35b5/docs/agents/langgraph.md#history-in-a-view) · [OpenCode history](https://github.com/restatedev/sdk-sessions/blob/760574673a7f575e20eb14ac173c7667672c35b5/docs/agents/opencode.md#history)
