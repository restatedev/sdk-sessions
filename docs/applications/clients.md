# Clients and progress views

A browser or an app rarely calls Restate's ingress itself. Your backend does: it signs the user in, checks which keys
the user may reach, sends invocations to Restate, reads progress from views, and stops turns. This page shows the
calls it makes.

## Sending, attaching

| Request                               | Does                                                                |
| ------------------------------------- | ------------------------------------------------------------------- |
| `POST /<object>/<key>/<handler>`      | runs the handler or view, and answers with its result               |
| `POST /<object>/<key>/<handler>/send` | queues the invocation, and answers at once with its id              |
| `GET /restate/invocation/<id>/attach` | waits for that invocation's result: after a reload, after a `/send` |

```sh
curl localhost:8080/assistant/alice/chat/send -H 'idempotency-key: msg-42' --json '"Plan my Friday."'
# {"invocationId":"inv_1…","status":"Accepted"}
curl localhost:8080/assistant/alice/turns                  # a view: answers while the turn runs
curl localhost:8080/restate/invocation/inv_1…/attach       # the answer, once the turn ends
```

## A message sent twice

A client on a bad network sends the same message twice. Two ids make it count once:

- The `idempotency-key` header makes Restate's ingress answer a repeat with the first invocation, for the target's
  idempotency retention (a day by default).
- An id of the message's own, passed to `ask` as `requestId`, makes the conversation answer a repeat with the first
  turn's answer, also after that retention ([turns](../agents/turns.md#what-a-turn-is)).

Make the id once, where the user sends the message, and pass it in both.

## Progress while a turn runs

```mermaid
sequenceDiagram
    participant UI as browser
    participant B as your backend
    participant R as Restate
    participant T as chat (handler)
    participant V as turns (view)
    UI->>B: send a message
    B->>B: may this user reach alice?
    B->>R: assistant/alice/chat/send
    R-->>B: {"invocationId": "inv_1"}
    R->>T: run the turn
    loop while it runs
        UI->>B: progress?
        B->>R: assistant/alice/turns
        R->>V: beside the turn
        V-->>UI: what was committed so far
    end
    B->>R: /restate/invocation/inv_1/attach
    R-->>UI: the answer, or the error it ended with
```

A handler waits behind the turn, so progress comes from a view. In LangGraph, `messages(ctx.db)` in a view shows each
step as it is stored. In pi and OpenCode, record what the user should see in a table of your own and read it in a view
([conversations](../agents/conversations.md#where-each-framework-keeps-it)).

## What your backend keeps to itself

- Restate's ingress (8080) and admin API (9070) are not for browsers. Restate routes by key and checks no user: your
  backend decides which keys a user may reach, and which invocations they may stop.
- Keep `{ user, key, invocation id }` when `/send` answers, to check a request to attach or stop against it
  ([stopping a turn](../agents/turns.md#stopping-a-turn)).
- Send the browser what it should see, not the framework's records: those can hold the system prompt, tool arguments
  and errors.
- Tell a turn's outcome from `attach`: a view's rows cannot tell a turn that runs from one that failed or was
  cancelled.
