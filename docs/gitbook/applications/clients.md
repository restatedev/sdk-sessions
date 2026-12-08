# Clients and progress views

The client sends a prompt to your session object's handler over Restate ingress. Choose what to return immediately, what the UI can query while work runs, and how it will identify a retry.

## Send and attach

| Request                               | What the client receives                             |
| ------------------------------------- | ---------------------------------------------------- |
| `POST /assistant/alice/chat`          | Response after the handler returns                   |
| `POST /assistant/alice/chat/send`     | A submission receipt that includes the invocation ID |
| `GET /restate/invocation/<id>/attach` | The result when the invocation finishes              |

The invocation ID is also the target for cancellation. To retry a submission over an unreliable connection, generate an ingress `idempotency-key` once for that action and reuse it. A new chat gets a new identity. If the UI sends a stable logical message ID through the request body, the handler can use it for the adapter's `requestId` too.

```sh
curl -sS localhost:8080/assistant/alice/chat/send \
  -H 'idempotency-key: draft-plan-42' --json '"Draft a Friday plan."'
```

## Show progress from the boundary that has it

LangGraph's history can be read in a view while chat runs. pi and OpenCode history uses an exclusive handler. To show progress before they finish, keep an application-owned table of the fields your UI needs and read it from a view. For precise status, combine the application record with the invocation's actual outcome. An absent answer also covers failure and cancellation.

```mermaid
sequenceDiagram
    participant U as Browser
    participant R as Restate ingress
    participant A as Chat handler
    participant V as Progress view
    U->>R: Submit asynchronously
    R-->>U: Invocation ID
    R->>A: Run or queue chat
    U->>V: Fetch current progress
    V-->>U: Committed snapshot
    A-->>R: Final result
    U->>R: Attach by invocation ID
    R-->>U: Same stored result
```

The current framework adapters expose their native history APIs. If you need incremental delivery, define an application cursor or render periodic snapshots with your own message IDs. Expose sanitized application fields and verify access to the key and invocation before returning history or issuing cancellation.

[Current turn client example](https://github.com/restatedev/sdk-sessions/blob/23ec4485b90f8100ee09d723e0f45176f0aa50bc/docs/agents/turns.md#what-a-turn-is) · [Snapshot reads](https://github.com/restatedev/sdk-sessions/blob/23ec4485b90f8100ee09d723e0f45176f0aa50bc/docs/sessions/views.md) · [Stop example](https://github.com/restatedev/sdk-sessions/blob/23ec4485b90f8100ee09d723e0f45176f0aa50bc/packages/examples/docs/turns-stop.ts).
