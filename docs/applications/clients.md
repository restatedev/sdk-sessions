# Clients and progress views

End users rarely talk to Restate ingress directly. Instead, a web or mobile client talks to your **application backend (BFF / API gateway)**, which authenticates the user, enforces access to the requested key, submits invocations to Restate ingress, polls progress views, and handles Stop requests.

## Three ways to invoke a session object over ingress

Restate's ingress (`:8080`) exposes synchronous, asynchronous, and attach endpoints for every handler and view:

| Endpoint                              | Behavior                                                                   | When to use it                                                               |
| ------------------------------------- | -------------------------------------------------------------------------- | ---------------------------------------------------------------------------- |
| `POST /<object>/<key>/<handler>`      | Blocks until the invocation completes and returns the JSON result          | Short handlers, fast read-only views (`list`, `history`, `progress`)         |
| `POST /<object>/<key>/<handler>/send` | Enqueues the invocation immediately and returns `{ invocationId, status }` | Long-running agent turns, approvals, or anything the user might cancel       |
| `GET /restate/invocation/<id>/attach` | Blocks until invocation `<id>` completes and returns its final result      | Reconnecting after a browser refresh or waiting for a `/send` turn to finish |
| `GET /restate/invocation/<id>/output` | Returns the result immediately if finished, or HTTP `470` if still running | Non-blocking status polling from serverless/edge backends                    |

```sh
# 1. Submit asynchronously with a client-generated idempotency key
curl -sS localhost:8080/langgraph_teller/alice/chat/send \
  -H 'idempotency-key: turn-2026-12-09-001' \
  --json '"Draft a Friday plan."'
# -> {"invocationId":"inv_1abc...","status":"Accepted"}

# 2. Poll the concurrent history view while the turn is running
curl -sS localhost:8080/langgraph_teller/alice/history

# 3. Attach to receive the final answer (even after a page reload)
curl -sS localhost:8080/restate/invocation/inv_1abc.../attach
```

## Two-layer deduplication for unreliable clients

Mobile networks and browser refreshes frequently submit the exact same "Send" click twice. Protect against duplicate turns at **two layers**:

1. **Ingress `idempotency-key` header:** Deduplicates repeated HTTP POSTs into the **exact same Restate invocation** within Restate's idempotency retention window (default 1 day). Submitting the same `idempotency-key` again returns the original `invocationId` without enqueuing a second invocation.
2. **Application `requestId` in `ask(..., { requestId })`:** Deduplicates inside the **agent framework's SQLite store** even if a retry arrives _after_ Restate's ingress retention expires and creates a new invocation.

Always generate the logical turn ID once on the client (e.g., when the user clicks Send) and pass it in **both** the `idempotency-key` header and the request payload's `requestId`.

## Live progress views while a turn runs

Because exclusive handlers serialize per key, any UI that shows live mid-turn updates needs a **concurrent read-only view**:

```mermaid
sequenceDiagram
    participant UI as Browser
    participant BFF as App Backend (Auth)
    participant R as Restate Ingress
    participant Chat as chat Handler (Exclusive)
    participant View as progress / history View (Shared)

    UI->>BFF: POST /api/chats/alice/messages (turnId)
    BFF->>BFF: Authenticate user & verify access to key "alice"
    BFF->>R: POST /assistant/alice/chat/send (idempotency-key: turnId)
    R-->>BFF: { invocationId: "inv_123" }
    BFF-->>UI: { invocationId: "inv_123", status: "running" }
    R->>Chat: Run turn inv_123

    loop Poll or SSE push
        UI->>BFF: GET /api/chats/alice/progress
        BFF->>R: POST /assistant/alice/progress (View)
        R->>View: Snapshot read (runs concurrently!)
        View-->>UI: Committed checkpoints / milestones
    end

    Chat-->>R: Final answer commits
    UI->>BFF: GET /api/invocations/inv_123/result
    BFF->>R: GET /restate/invocation/inv_123/attach
    R-->>UI: Final answer (or Cancelled / Failed status)
```

How you populate that view depends on your framework:

- **LangGraph:** `messages(ctx.db, thread)` works directly inside a `view`. Every superstep commits synchronously (`durability: 'sync'`), so polling the view immediately reveals new tool requests and completed tool results as they land.
- **pi and OpenCode:** `messages(ctx, options)` requires an exclusive handler (because opening their stores runs migrations), so it queues behind an active `chat`. To expose mid-turn progress to a browser, write milestones (for example, inside your tool functions or before/after sub-steps) to a dedicated application table in `ctx.db` and read that table from a `view`. _(Remember the [stopping caveat](../gitbook/agents/steering.md#critical-trap-do-not-put-a-db-write-before-ask-in-pi-or-opencode): avoid writing to `ctx.db` *before* `ask` if suspended pi/OpenCode turns must receive owed cancellations directly.)_

## Security and authorization boundaries

Never expose Restate ingress (`:8080`) or Admin API (`:9070`) directly to untrusted browsers:

1. **Authenticate and authorize key ownership in your BFF.** Map the signed-in user's session to the allowed session object keys (`acct42-thread7`) before forwarding any request to Restate.
2. **Track `{ userId, key, invocationId }` in your backend** when `/send` returns an `invocationId`. That lets your backend verify ownership before attaching to results or issuing cancellation (`DELETE /invocations/<id>` or calling a `stop` view).
3. **Sanitize history payloads.** Project native framework records (`Message`, `BaseMessage`, `OpenCodeMessage`) into a strict UI DTO — strip internal system prompts, raw stack traces, secret tool metadata, or tool arguments not meant for end users.
4. **Always reconcile final status from the invocation outcome.** An empty answer column in a progress table cannot distinguish _"still running"_ from _"failed terminally"_ or _"cancelled"_. Pair view snapshots with `/attach` or `/output` (or Restate Admin API status) to report definitive turn status.

Next, learn how to deploy, tune, monitor, and debug session objects in production in [Operating sessions and agents](../gitbook/applications/operations.md).

[Current turn client pattern](https://github.com/restatedev/sdk-sessions/blob/760574673a7f575e20eb14ac173c7667672c35b5/docs/agents/turns.md#what-a-turn-is) · [View snapshots](https://github.com/restatedev/sdk-sessions/blob/760574673a7f575e20eb14ac173c7667672c35b5/docs/sessions/views.md) · [Stop & progress example](https://github.com/restatedev/sdk-sessions/blob/760574673a7f575e20eb14ac173c7667672c35b5/packages/examples/docs/turns-stop.ts)
