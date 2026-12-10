# Turns

This page says what a turn of an agent on a session object is, and how it
ends: answered, cut off by the attempt's end, cancelled, or failed by the
model. It says what the caller gets and what the history holds in each case,
and where pi, LangGraph and OpenCode differ.

## What a turn is

A turn is one `ask`: it stores the message and runs the framework until it
answers it, then returns the answer's text.

- **Named by a request id.** The message is stored under the `requestId`
  given to `ask(..., { requestId })`, by default `ctx.request.id`, which is the
  same on every attempt of the invocation. A retried attempt finds the message
  and waits for its run instead of storing it again; that is why a turn needs
  an id at all. pi submits the message under that id; LangGraph gives it to the
  `HumanMessage` as its id; OpenCode stores it as `msg_${requestId}`.
- **One id, one turn.** In one attempt, a second `ask` under the same id gets
  the first's answer and its message is not stored: to ask again in one
  invocation, pass another `requestId`. Across attempts the same id is the
  retry. Across invocations an id the conversation holds returns that turn's
  answer, so an id of the caller's own makes a message idempotent
  ([pi](../integrations/pi.md#the-request-id), [LangGraph](../integrations/langgraph.md#the-request-id) and
  [OpenCode](../integrations/opencode.md#the-request-id) have the three scopes and an example
  with two turns). The id must be the same
  on every attempt: one made at random in the handler makes the retry a second
  turn of the same message.
- **One at a time per key.** Restate runs one handler invocation per key at a
  time, so a second message waits until the first turn has ended, its retries
  included. A view runs beside it. Inside an invocation, await each `ask`
  before the next: pi does not support two writing Harnesses on one storage at
  once ([pi](../integrations/pi.md#the-request-id)), LangGraph runs two asks made at once
  on one thread as two runs at once ([LangGraph](../integrations/langgraph.md#the-request-id)),
  and OpenCode boots two hosts against one database
  ([OpenCode](../integrations/opencode.md#the-request-id)).
- **One conversation per key.** pi's root conversation, LangGraph's thread
  (`thread`, default `main`), OpenCode's session (`ses_main` in the key's
  `opencode` database). A turn finds earlier turns as the framework
  stored them; in pi also the agent the conversation was created with
  ([pi](../integrations/pi.md#the-agent-of-a-conversation)). For two conversations, use two
  keys.

A handler that reads the key, pi's and OpenCode's `history` included, waits while a turn
runs or is suspended. A view does not; LangGraph's `history` can be one. A turn
that records itself in a table of its own, and two views: one that lists the
turns while one runs, and one that cancels a turn:

<!-- from: packages/examples/docs/turns-stop.ts#object -->

```ts
const assistant = restate.sessionObject({
  name: 'assistant',
  schema: ['CREATE TABLE turns (id TEXT PRIMARY KEY, message TEXT NOT NULL, answer TEXT)'],
  handlers: {
    chat: async (ctx, message: string) => {
      // Under the invocation id, the same on every attempt: a retry finds the row, and a view sees it at once.
      await ctx.db.execute('INSERT OR IGNORE INTO turns (id, message) VALUES (?, ?)', [ctx.request.id, message]);
      const answer = await ask(ctx, options, message);
      await ctx.db.execute('UPDATE turns SET answer = ? WHERE id = ?', [answer, ctx.request.id]);
      return answer;
    },
  },
  views: {
    // A view runs beside the turn; a handler (pi's `messages()` is read in one) waits for it.
    turns: (ctx) => ctx.db.query('SELECT id, message, answer FROM turns ORDER BY rowid'),
    // Only a turn of this key that has no answer yet: not any invocation id a caller names.
    stop: async (ctx, id: string) => {
      const open = await ctx.db.get('SELECT 1 FROM turns WHERE id = ? AND answer IS NULL', [id]);
      if (open === undefined) throw new restate.TerminalError(`no turn ${id} without an answer here`);
      ctx.cancel(id);
    },
  },
});
```

`turns` lists the turns while one runs, and `stop` cancels one
([stopping a turn](#stopping-a-turn)). A turn that ended without an answer
(cancelled, or failed) keeps its row with no answer.

## How a turn ends

**Answered.** The caller gets the answer's text. The history holds the
message, the tool calls and their results, and the reply.

**The attempt dies** (the process crashes, or Restate shuts the attempt
down). Restate retries the invocation; the retry finds the message and
resumes the run from what was stored. A model reply that was stored is not
requested again. The caller waits and gets the answer of the same turn. A
model request that was cut off is requested again: pi counts it with its
model errors, and the fourth failure ends the turn unanswered; LangGraph and
OpenCode request it again with no limit. A tool call that was running runs again
under the same call id: in pi if its tool is declared `replay: 'safe'`, and
is otherwise answered "interrupted"; in LangGraph always, unless its result
was stored; in OpenCode, `SessionRestart` marks the cut-off call as interrupted,
appends a synthetic restart notice, and asks the model again (table below).

**Cancelled.** The model request or tool in flight is stopped, and the
invocation ends with `CancelledError`: the caller gets `[409] Cancelled`.
The history holds the message with no answer. The next message's first model
request holds the cancelled message before the new one. Exceptions:

- A cancellation that arrives once `ask` has returned waits for the handler's
  next `ctx.db` call or `ctx.rpc`, which fails with it. A handler that makes
  none (or catches that failure) returns, and the caller gets the answer.
- A tool that ignores the framework's abort signal runs to its end; in pi the
  turn ends cancelled after it, in LangGraph at once (the tool's function
  running on in the process), and in OpenCode after OpenCode's interrupt grace
  window (about 5 s, the tool's function running on in the process).
- A cancellation of an invocation suspended on a tool's call ends the turn,
  but that call is not cancelled
  ([cancellation](../sessions/cancellation.md#a-cancellation-of-a-suspended-invocation)).

[Cancellation](../sessions/cancellation.md) has what a cancellation does to
a handler in general, and when one that arrives while the invocation waits
for a retry takes effect.

**The model fails.** pi retries the request inside the attempt, then ends
the turn: `ask` rejects with a `TerminalError`, which Restate does not retry,
and the caller gets that error. Its message names pi's reason only,
`unanswered: model_error`; the provider's message, which can echo what the
request carried, is on the model request's span in Restate's UI.
In LangGraph a model request error carrying an HTTP 4xx status other than 408,
409, 425 and 429 (or LangChain's `ContextOverflowError`, or LangGraph's
`GraphRecursionError`, `InvalidUpdateError` or `EmptyInputError`) ends the turn
with a `TerminalError` that names the error or status only ("request refused
(401)"), which Restate does not retry. Any other failure is retryable: the
attempt fails, Restate retries the invocation as its retry policy says, and
each retry resumes the run; this package sets no limit. The provider's message
is on the model request's span. In OpenCode, OpenCode retries retryable
provider errors itself (up to 10 per step) and then ends the turn as failed;
`ask` rejects with a `TerminalError` (`unanswered: failed`), with the
provider's message on the step's span.

A turn another invocation left unfinished (killed and never retried): pi
finishes it when the next message is submitted, running its `replay: 'safe'`
tool calls again under the same call id (`${ctx.key}:${callId}`); LangGraph
answers its open tool calls with an error message ahead of the next message;
OpenCode's `SessionRestart` resumes the left turn before the next message is
answered. A cancelled turn is not resumed in LangGraph, nor in pi or OpenCode
when `ask` takes the cancellation; in pi and OpenCode, if an earlier `ctx.db`
or `ctx.rpc` call in the handler takes an owed cancellation instead, the next
message finishes or resumes that run first ([pi](limits.md#pi),
[OpenCode](limits.md#opencode)).

## Stopping a turn

A turn is stopped by cancelling its invocation. The `stop` view above does it: a view runs beside the turn, where a
handler of the same key would wait behind it.

```mermaid
sequenceDiagram
    participant U as client
    participant R as Restate
    participant V as view stop
    participant A as chat
    U->>R: assistant/alice/chat/send
    R-->>U: {"invocationId": "inv_1"}
    R->>A: run the turn
    U->>R: assistant/alice/stop "inv_1"
    R->>V: run beside the turn
    V->>V: inv_1 is a turn of alice with no answer
    V->>R: ctx.cancel("inv_1")
    R->>A: cancellation: the model request or tool in flight stops
    A-->>R: CancelledError (409)
```

- The caller learns the id by sending `chat` with Restate's `/send`, which answers with it, or from the `turns` view.
  `stop` takes it as the `chat` handler sees it, `ctx.request.id`
  ([cancellation](../sessions/cancellation.md#example)).
- `ctx.cancel` cancels any invocation it is given: `stop` first checks that the id is a turn of its key with no answer
  yet. Check who may stop which key in your backend too ([clients](../applications/clients.md)).
- Keep `ask` first in the handler when a turn may be cancelled while suspended. `chat` above runs its `INSERT` first:
  the next attempt's `INSERT` takes the owed cancellation, `ask` never runs, and in pi and OpenCode the next message
  finishes the stopped run first ([limits](limits.md#pi)). To list turns without that, record them from your backend
  when `/send` answers.
- A cancellation may arrive as the turn commits its answer. Tell the outcome from the invocation (`attach`), not from
  the request to stop.
- A kill ends the invocation at once, without a cancellation: pi and OpenCode then finish the run on the key's next
  message, and LangGraph answers its open tool calls with an error message.

## Where the frameworks differ

|                                     | pi                                                                                  | LangGraph                                                                          | OpenCode                                                                                                                     |
| ----------------------------------- | ----------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------- |
| History read in                     | a handler                                                                           | a handler or a view                                                                | a handler                                                                                                                    |
| A model request cut off             | requested again; counts with model errors, the 4th failure ends the turn unanswered | requested again, no limit                                                          | requested again via `SessionRestart`, no limit (`maxAttempts: Infinity`)                                                     |
| A tool call cut off                 | runs again, same call id, if `replay: 'safe'`; otherwise answered "interrupted"     | runs again, same call id                                                           | marked interrupted; model asked again with restart notice (new call id if re-called; model may answer without retrying)      |
| A model request fails               | `TerminalError` after pi's retries                                                  | `TerminalError` if refused (a 4xx but 408, 409, 425, 429); else retried by Restate | `TerminalError` (`unanswered: failed`) after OpenCode's retries (up to 10 per step)                                          |
| Cancelled in a tool that ignores it | the turn ends after the tool                                                        | the turn ends at once                                                              | the turn ends cancelled after OpenCode's ~5 s grace window                                                                   |
| A turn a killed invocation left     | finished when the next message arrives (rerunning `replay: 'safe'` tools)           | its open tool calls answered with an error message                                 | resumed by `SessionRestart` before the next message is answered                                                              |
| `ctx.suspendable` in a tool         | pauses the turn's scope (put concurrent long work in `ctx.working`)                 | pauses the run's scope (put concurrent long work in `ctx.working`)                 | pauses scope; resume asks the model again (may answer without re-calling); prefer awaiting directly (sibling: `ctx.working`) |
| A turn's spans in Restate's UI      | a model request, a tool call, side by side                                          | a node, a model request, a tool call, side by side                                 | a model step (overlapping its tools) and each tool call, side by side                                                        |

## A turn cut off in a tool call, and resumed

```mermaid
sequenceDiagram
    participant C as caller
    participant R as Restate
    participant A1 as attempt 1
    participant A2 as attempt 2
    participant M as model
    participant B as books
    C->>R: chat "move 5 from 1 to 2"
    R->>A1: run chat
    A1->>A1: ask stores the message under its request id
    A1->>M: model request
    M-->>A1: tool call transfer, call id c1
    A1->>A1: the reply is stored
    A1->>B: transfer, key = ctx.key + c1
    Note over A1: the process crashes
    R->>A2: retry chat
    A2->>A2: ask finds the message, resumes the run
    A2->>B: transfer again, same key
    B-->>A2: the first invocation's result
    A2->>M: model request with the tool's result
    M-->>A2: answer
    A2-->>R: answer
    R-->>C: answer
```

The same in pi and LangGraph: the reply that called the tool is not
requested again, and `books` runs once ([tools](tools.md)). In OpenCode,
attempt 2 marks the cut-off tool call interrupted and makes one model request
after the resume; whether the model calls `books` again (reaching the same
callee invocation through the explicit effect-field key) or answers without
knowing the tool's result is the model's choice ([OpenCode](../integrations/opencode.md#tools)).

Attempt 2 in OpenCode:

```mermaid
sequenceDiagram
    participant A2 as attempt 2
    participant OC as OpenCode session
    participant M as model
    participant B as books
    A2->>OC: SessionRestart: mark the cut-off call interrupted, add a restart notice
    A2->>M: model request
    alt the model calls the tool again
        M-->>A2: tool call, with a new call id
        A2->>B: transfer, keyed by the effect's fields
        B-->>A2: the first invocation's result
    else the model answers
        M-->>A2: an answer that does not know the tool's result
    end
```

## Exactly

- [T-2, T-3, T-6 to T-9](../semantics.md#turns): a turn; [T-3](../semantics.md#turns): one request id, one turn.
- [T-11 to T-15](../semantics.md#pi), [T-21 to T-26](../semantics.md#langgraph), [T-41 to T-48](../semantics.md#opencode):
  retries and failures per framework.
- [C-1, C-2, C-4 to C-10, C-12 to C-14](../semantics.md#4-cancellation-of-a-turn): cancellation.
- [U-1 to U-5, U-7, U-9, U-10](../semantics.md#5-suspension-in-a-turn): suspension.
- [T-13, T-24, T-47, U-10, S-24](../semantics.md#7-known-limits-and-open-decisions):
  known limits.
