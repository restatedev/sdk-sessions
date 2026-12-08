# Conversations and messages

A conversation is the framework's durable record of prompts, model replies, tool calls and results, and enough state for later turns. It persists across invocations of the same key. In this SDK the framework supplies its storage model and native message types.

## Follow one conversation across requests

Suppose `assistant/alice` gets “Plan Friday.” The model requests a calendar tool, the tool returns a list of free times, and the model answers. The next chat, “What about Monday?”, enters the same key and starts a fresh turn with access to the conversation. Bob's key has its own state.

```mermaid
sequenceDiagram
    participant C as Client
    participant H as Chat handler
    participant F as Framework adapter
    participant D as Stored conversation
    C->>H: Plan Friday
    H->>F: ask with request ID A
    F->>D: Store user message and progress
    F->>D: Store reply and result of the turn
    F-->>C: Friday plan
    C->>H: What about Monday?
    H->>F: ask with request ID B
    F->>D: Load history and record B
    F-->>C: Monday plan
```

A turn may have several model requests and tool rounds. The final string returned by `ask` is one projection of that work. A history read can expose the framework's stored model and tool entries, while your UI might show the user prompt, selected tool activity, and the final reply.

## How a turn appears in a stored thread

This example uses LangGraph so a view can read the thread during the turn. The IDs are illustrative. A graph may store several checkpoints for each of these moments.

| Moment                 | Latest checkpoint's message channel                       | What the client can show                               |
| ---------------------- | --------------------------------------------------------- | ------------------------------------------------------ |
| Prompt for A committed | Human message with ID `friday-7`                          | “Plan Friday” is present                               |
| Model node finishes    | Human message, AI tool request with call ID `calendar-c1` | Calendar work was requested                            |
| Tool node finishes     | Prior messages plus the tool result for `calendar-c1`     | The calendar result is available                       |
| Model answers          | Prior messages plus the AI reply                          | Show the answer if the app confirms the turn completed |
| B starts               | Earlier messages plus a new human message for `monday-8`  | A new turn follows A in the thread                     |

If a process crash leaves the model node's checkpoint but cuts off the tool node, the retry of `friday-7` can find pending graph tasks and resume them. The thread retains one human message with that ID. A view can still return the stored tool request with no result during the gap. A calendar reservation might already exist in its owning service if the call committed before this checkpoint could record its response.

If an operator kills the invocation and a new prompt follows, the new-message path instead adds an error result for the open call. The same apparent gap in history can lead to different recovery. For a tool's actual outcome read its callee's receipt, and for what the model saw read the framework's progress.

## The adapters persist different things

| Adapter   | Conversation identity within the key | Durable records                                                                        | Where to read history                           |
| --------- | ------------------------------------ | -------------------------------------------------------------------------------------- | ----------------------------------------------- |
| pi        | The Harness root conversation        | Native pi entries and submissions in `restate_pi_*` tables within `ctx.db`             | `messages(ctx, options)` in a handler           |
| LangGraph | Configured `thread`, default `main`  | Graph checkpoints and pending writes in `ctx.db`                                       | `messages(ctx.db, thread)` in a handler or view |
| OpenCode  | `ses_main`                           | Session messages, parts, and execution state in the key's separate `opencode` database | `messages(ctx, options)` in a handler           |

For LangGraph, a thread name is scoped to the key's database. One key with two named threads still has one exclusive queue. Use different keys to execute the two conversations independently. For live progress, LangGraph's `messages` reads the latest checkpoint in the caller's snapshot. It sees what is committed, so a tool still running may have no result there yet.

pi opens a read-only Harness for history but applies storage migrations when opening storage. OpenCode also runs its migrations when the host boots. Both require a handler context, so those history calls queue behind an active chat. If a browser must see partial progress for either, write the needed fields to an application table and read that table through a view.

## Keep these IDs separate

| ID                      | Belongs to                                 | Use it to                                                             |
| ----------------------- | ------------------------------------------ | --------------------------------------------------------------------- |
| Object key              | Session object                             | Route to one state and queue                                          |
| Ingress idempotency key | Caller submission                          | Retry sending the same request to Restate                             |
| Invocation ID           | One durable Restate request                | Follow or cancel it and recognize its attempts                        |
| `requestId`             | Framework submission inside a conversation | Find the same turn after retry or repeated submission                 |
| Tool call ID            | A model's native tool request              | Match a tool result to the corresponding invocation of that tool      |
| Business effect ID      | Your domain                                | Verify or deduplicate an external effect even if framework IDs change |

In pi, the request ID names the Harness submission. In LangGraph it goes on the `HumanMessage`. In OpenCode it becomes `msg_${requestId}` in `ses_main`. The default is the invocation ID in all three. A UI display ID is an application choice.

## The framework history, model input, and UI each serve a purpose

`messages` returns the framework's own format. pi provides messages with typed content parts, LangGraph returns `BaseMessage` instances from a channel, and OpenCode returns native session records. You can normalize those to your own UI format with explicit choices about tool arguments, results, errors, and access.

The model receives the framework's chosen history. A graph may transform it before every model call. pi's Harness can compact its context and owns the root's configured agent. OpenCode has its own session and context policy. If clients need a shared history contract, define it in the application and map each framework's records to it.

For an audit trail that survives context changes, record the application events you need as they occur. If you need a per-turn status after a kill, store it and reconcile it in the application using invocation and domain state. The framework's unfinished history is useful evidence, but an incomplete turn's last message may be a tool error or an unanswered prompt.

[Current conversation rules and storage identities](https://github.com/restatedev/sdk-sessions/blob/23ec4485b90f8100ee09d723e0f45176f0aa50bc/docs/semantics.md#turns) · [pi history](https://github.com/restatedev/sdk-sessions/blob/23ec4485b90f8100ee09d723e0f45176f0aa50bc/docs/agents/pi.md#history) · [LangGraph history](https://github.com/restatedev/sdk-sessions/blob/23ec4485b90f8100ee09d723e0f45176f0aa50bc/docs/agents/langgraph.md#history-in-a-view) · [OpenCode history](https://github.com/restatedev/sdk-sessions/blob/23ec4485b90f8100ee09d723e0f45176f0aa50bc/docs/agents/opencode.md#history).
