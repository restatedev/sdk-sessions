# Turns

This page says what a turn of an agent on a session object is, and how it
ends: answered, cut off by the attempt's end, cancelled, or failed by the
model. It says what the caller gets and what the history holds in each case,
and where pi, LangGraph and OpenCode differ.

## What a turn is

A turn is one `ask(message)`: it stores the message and runs the framework
until it answers it, then returns the answer's text.

- **Named by the request id.** The message is stored under an id made of
  `ctx.request.id`, which is the same on every attempt of the invocation. A
  retried attempt finds the message and waits for its run instead of storing
  it again.
- **One per invocation.** A second `ask` in the same closure rejects with a
  `TerminalError`.
- **One at a time per key.** Restate runs one handler invocation per key at a
  time, so a second message waits until the first turn has ended, its retries
  included. A view runs beside it.
- **One conversation per key.** pi's root conversation, LangGraph's thread
  (`thread`, default `main`), OpenCode's session (`session`, default
  `ses_main`). A turn finds earlier turns as the framework stored them. For
  two conversations, use two keys.

A turn, and a view that cancels it:

<!-- from: packages/examples/docs/turns-stop.ts#object -->

```ts
const assistant = restate.sessionObject({
  name: 'assistant',
  handlers: {
    chat: (ctx, message: string) => pi(ctx, ({ ask }) => ask(message)),
  },
  views: {
    // A view runs beside the turn, so it can cancel it.
    stop: async (ctx, invocationId: string) => ctx.cancel(invocationId),
  },
});
```

`stop` takes the id of the `chat` invocation to cancel, the one its handler
sees as `ctx.request.id` ([cancellation](../sessions/cancellation.md#example)).

## How a turn ends

**Answered.** The caller gets the answer's text. The history holds the
message, the tool calls and their results, and the reply.

**The attempt dies** (the process crashes, or Restate shuts the attempt
down). Restate retries the invocation; the retry finds the message and
resumes the run from what was stored. A model reply that was stored is not
requested again. The caller waits and gets the answer of the same turn. A
tool call that was running is the place the three differ most (table below).

**Cancelled.** The model request or tool in flight is stopped, and the
invocation ends with `CancelledError`: the caller gets `[409] Cancelled`.
The history holds the message with no answer (OpenCode: with the part of
the reply streamed so far). The next message's first model request holds the
cancelled message before the new one. Exceptions:

- A cancellation that arrives after the answer was stored, while nothing is
  running: pi still ends the invocation cancelled; LangGraph and OpenCode
  answer it.
- A cancellation of an invocation suspended on a tool's call ends the turn,
  but that call is not cancelled
  ([cancellation](../sessions/cancellation.md#a-cancellation-of-a-suspended-invocation)).
- OpenCode: a request not yet streaming is aborted only when the host closes,
  at the closure's end; a prompt OpenCode had not taken up stays queued, and
  the next turn asks the model it first, alone.

[Cancellation](../sessions/cancellation.md) has what a cancellation does to
a handler in general, and when one that arrives while the invocation waits
for a retry takes effect.

**The model fails.** pi and OpenCode retry the request inside the attempt,
then end the turn: `ask` rejects with `TerminalError('unanswered: …')`,
which Restate does not retry, and the caller gets that error. LangGraph's
error is retryable: Restate retries the invocation as its retry policy says
(Restate 1.8 may pause it), and each retry resumes the run; this package
sets no limit.

## Where the three differ

|                                       | pi                                                                                  | LangGraph                                          | OpenCode                                         |
| ------------------------------------- | ----------------------------------------------------------------------------------- | -------------------------------------------------- | ------------------------------------------------ |
| History read in                       | a handler                                                                           | a handler or a view                                | a handler                                        |
| A model request cut off               | requested again; counts with model errors, the 4th failure ends the turn unanswered | requested again, no limit                          | the model is asked to continue                   |
| A tool call cut off                   | runs again, same call id, if `replay: 'safe'`; otherwise answered "interrupted"     | runs again, same call id                           | failed; the model may call again, under a new id |
| A model request fails                 | `TerminalError` after pi's retries                                                  | retried by Restate                                 | `TerminalError` after up to 10 retries           |
| Cancelled in a tool that ignores it   | the turn ends after the tool                                                        | the turn ends at once                              | the turn ends at once                            |
| Cancelled after the answer was stored | ends cancelled                                                                      | answers                                            | answers                                          |
| A turn another invocation left        | aborted; its message stays, with no reply                                           | its open tool calls answered with an error message | resumed; the next message joins it               |
| `ctx.suspendable` in a tool           | suspends                                                                            | suspends, in a tool made with `tool`               | no effect                                        |

## A turn cut off in a tool call, and resumed

In pi and LangGraph:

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
    A1->>A1: ask stores the message under ctx.request.id
    A1->>M: model request
    M-->>A1: tool call transfer, call id c1
    A1->>A1: the reply is stored
    A1->>B: transfer, key = request id + c1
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

The reply that called the tool is not requested again, and `books` runs once.
In OpenCode attempt 2 instead adds a message asking the model to continue,
fails the call `c1`, and asks the model; a new call has a new id, and `books`
runs again ([tools](tools.md)).

## Exactly

- [T-1 to T-9](../semantics.md#common-to-the-three-integrations): a turn.
- [T-12 to T-15](../semantics.md#pi), [T-21 to T-26](../semantics.md#langgraph),
  [T-28 to T-34](../semantics.md#opencode): retries and failures per
  framework.
- [C-1 to C-11](../semantics.md#4-cancellation-of-a-turn): cancellation.
- [U-1 to U-7](../semantics.md#5-suspension-in-a-turn): suspension.
- [T-13, T-24, T-34, C-3, S-24](../semantics.md#7-known-limits-and-open-decisions):
  known limits.
