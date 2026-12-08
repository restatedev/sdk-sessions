# Turns and recovery

A **turn** starts with a submitted message and covers the framework run that tries to answer it. A useful way to investigate a failure is to ask which request was running, which pieces of the framework run were already stored, and whether the same invocation will continue.

## One request ID, one turn

`ask` uses `ctx.request.id` unless you pass `{ requestId }`. That keeps the prompt identity the same when the handler runs again. For a new submitted message use a new ID. To make two turns inside one invocation, await both calls in order and give the second a stable distinct ID.

```ts
const answer = await ask(ctx, options, question);
const recap = await ask(ctx, options, 'Summarize your answer in one line.', {
  requestId: `${ctx.request.id}:recap`,
});
return { answer, recap };
```

On retry the first `ask` can read its prior result and the second can resume. A fresh random ID inside the handler would submit the same text again. A new invocation can pass an ID from the caller to identify an existing turn. Preserve it as long as that submission can be retried and reject conflicting uses of the same ID at your application boundary.

Restate serializes invocations per key. Within one handler, `Promise.all` can still start two framework runs on the same conversation. Await each `ask` before starting the next. Two simultaneous LangGraph asks can both return even though only one history survives.

## What happens during a normal turn

```mermaid
sequenceDiagram
    participant C as Client
    participant A as Chat attempt
    participant D as Framework store
    participant M as Model
    participant T as Tool
    C->>A: Submit chat
    A->>D: Find or submit stable request ID
    A->>M: Send prompt with framework context
    M-->>A: Reply requests a tool
    A->>D: Persist reply or checkpoint
    A->>T: Execute tool
    T-->>A: Return result
    A->>D: Persist step result
    A->>M: Ask with tool result
    M-->>A: Final reply
    A->>D: Persist final progress
    A-->>C: Return answer text
```

This is the conceptual sequence. The exact record, boundary, and return criteria differ. pi settles a Harness submission, LangGraph looks at graph state and messages, and OpenCode waits for its session's execution to settle and locates the reply positionally. There can be several model and tool rounds, and tools in one round can run in parallel.

`ask` opens a stoppable scope so model and tool work can stay alive. An awaited Restate call can suspend where the tool opts in. While an invocation waits or retries, the next chat stays queued. The supported way to change direction during a turn is to cancel that invocation and submit a new message.

## The same invocation retries

A process crash or retryable failure normally ends the **attempt**. Restate retries the invocation. The handler starts again and the adapter uses the request ID to find the stored work. If the framework stored a completed answer, the retry can return it. If local code before or after `ask` also has effects, give that code its own receipt or idempotency scheme.

### pi and LangGraph can reach the same tool call

```mermaid
sequenceDiagram
    participant A as First attempt
    participant D as Framework store
    participant S as Callee
    participant B as Retry
    A->>D: Store reply containing tool C1
    A->>S: Reserve stock with stable key
    Note over A: Attempt dies before storing the result
    S->>S: Reservation may have committed
    B->>D: Find the same prompt and tool C1
    B->>S: Reissue call using the same stable key
    S-->>B: Existing invocation result
    B->>D: Store tool result and final reply
```

pi reruns an interrupted tool when it is declared `replay: 'safe'`, and records an interruption for a tool it cannot safely replay. LangGraph can resume the pending graph tasks with the same tool call ID and skips work whose result is already available in its checkpoint state. The callee's stable key lets a replay find existing work. It also needs its own domain receipt if a later call could reach it outside the deduplication window.

### OpenCode puts the next choice back to the model

```mermaid
sequenceDiagram
    participant B as Resuming attempt
    participant D as OpenCode session
    participant M as Model
    participant S as Callee
    B->>D: Sweep the unfinished execution
    D->>D: Mark open tool interrupted and append restart notice
    B->>M: Continue from the recovered session
    alt Model calls the tool again
        M-->>B: Tool request with a new call ID
        B->>S: Resolve or apply the same business effect
        S-->>B: Result or existing receipt
    else Model finishes without re-calling
        M-->>B: Answer without the original tool result
    end
```

This can happen after crash recovery or a suspension. An external effect can exist even if the next answer does not mention its receipt. Give important effects an identity the tool or callee can recognize again. Follow the [OpenCode integration](../integrations/opencode.md) for the limits of relying on the model to retry a call.

## Answer failure, cancellation, and kill

| Event                           | Invocation                                                     | Conversation                                                                                                  |
| ------------------------------- | -------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------- |
| Answered                        | Returns text                                                   | Framework stores the work that produced it. A retry of the same request can find the answer.                  |
| Retryable error or lost process | May receive another attempt                                    | Stored progress remains available. A model request that was cut off may be issued again.                      |
| Terminal failure                | Ends with an error                                             | The attempted message and partial history can remain.                                                         |
| Cancelled                       | Receives cancellation on the active or next applicable attempt | The adapter reacts to cancellation if `ask` receives it. Committed SQL and completed external effects remain. |
| Killed and never retried        | Ends without application cleanup                               | A later ask handles the unfinished run according to its framework.                                            |

Provider errors differ across integrations. pi applies its model retry policy and can report `unanswered: model_error`. With defaults it gives up on the fourth failure in that policy, including cut-off requests. LangGraph classifies recognized permanent model refusals and some graph failures as terminal, leaving other errors to Restate retry policy. OpenCode handles retryable provider failures inside its runtime and can return `unanswered: failed`. Check the invocation's attempt and model span before deciding to submit the prompt again.

A stored model reply lets the adapter avoid repeating the request that produced it. A request cut off before durable progress can reach the provider again and be billed again. A finished history record also says nothing about whether the browser received the HTTP response.

### The final reply was stored before the process died

```mermaid
sequenceDiagram
    participant A as First attempt
    participant D as Framework store
    participant R as Restate
    participant B as Retry
    A->>D: Finish and store the framework outcome
    Note over A: Process dies before returning it
    R->>B: Start handler with the same invocation ID
    B->>D: Look up completed request ID
    D-->>B: Stored outcome for this request
    B-->>R: Return the answer
```

In this path the record already has enough information for the adapter to return the prior answer, so it avoids generating another one for that request. The adapter may still open the framework store and run its usual setup. For example, OpenCode sweeps a session for unfinished executions when it boots. If your handler also wrote an application receipt before the attempt ended, read that receipt before repeating the application's write.

## The next invocation encounters older unfinished work

A new prompt can arrive after an operator killed a prior invocation. A cancelled invocation can leave similar state if another database or RPC call receives the cancellation before the adapter. Use the following distinctions when deciding whether to kill an agent or allow its own cancellation path to run.

| Adapter   | What the next new prompt can do                                                                                                                                                                                                                                                                   |
| --------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| pi        | Finishes the prior run on the next submission. It can rerun a safe tool with its old tool call ID. When `ask` gets the cancellation, it attempts to store the abort so the next prompt can move on.                                                                                               |
| LangGraph | Inserts error tool results for open calls before the new prompt. Asking under the previous ID while it is still the latest human message with pending tasks can resume it, rather than take this new-prompt path.                                                                                 |
| OpenCode  | Sweeps and can resume the previous execution ahead of the new prompt. If the model reissues a tool, the call has a new tool call ID and runs under the new invocation. When `ask` takes cancellation, it interrupts or closes the old claim so it won't be picked up again if the close succeeds. |

LangGraph's synthetic error for an open tool says that the run was cut off. It does not check whether the external effect landed. Also, once a newer human message follows an unfinished request, the old ID can return a positional message that is not an assistant answer. If your application needs a definitive success status, store one.

For pi and OpenCode, keep `ask` first in the handler when you need it to receive an owed cancellation on resume. A preparatory database write can receive that cancellation first. Consult [Stopping a turn](steering.md) before putting a progress write in front of `ask`.

[Turn sequences](https://github.com/restatedev/sdk-sessions/blob/23ec4485b90f8100ee09d723e0f45176f0aa50bc/docs/agents/turns.md) · [Recovery and interruption cases](https://github.com/restatedev/sdk-sessions/blob/23ec4485b90f8100ee09d723e0f45176f0aa50bc/docs/agents/limits.md) · [Semantics and test references](https://github.com/restatedev/sdk-sessions/blob/23ec4485b90f8100ee09d723e0f45176f0aa50bc/docs/semantics.md#3-turn) · [Turn tests](https://github.com/restatedev/sdk-sessions/blob/23ec4485b90f8100ee09d723e0f45176f0aa50bc/packages/agents/test/semantics.test.ts).
