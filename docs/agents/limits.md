# Known limits

This page lists what an agent on a session object does today that you may
not expect, grouped by framework, and what you can do about each now. An item
with an id is stated exactly by that rule or assumption of the specification;
the specification's
[known limits](../semantics.md#7-known-limits-and-open-decisions) name the
alternative under consideration for the limits that have one.

## Across the frameworks

**A cancellation of an invocation suspended in a turn does not cancel the
call it was suspended on** (S-24, C-7), in pi, LangGraph and OpenCode alike. The turn ends
cancelled; the tool's call runs to its end. Today: if the callee must stop with
the turn, do not await its call in `ctx.suspendable`. A call awaited while the
attempt is kept alive is cancelled with the turn (C-6), at the cost of holding
the process while it waits.

**A cancellation of an invocation waiting for its retry takes effect only
when the retry is due** (A-13, C-8). Today: keep Restate's retry delays
short.

**A failed model request ends the turn in pi, and in LangGraph only on a
model refusal or terminal error** (T-15, T-24). pi retries inside the
attempt under `settings.retry`, then ends the turn on any model error;
LangGraph's `ask` ends the turn at once on a model request's refusal (an HTTP
4xx status other than 408, 409, 425 and 429) or on LangChain's
`ContextOverflowError` or LangGraph's `GraphRecursionError`,
`InvalidUpdateError` or `EmptyInputError`, naming the error or status only,
and leaves every other failure (a 5xx, a 429, a network error, or a tool's or
node's own 4xx) to Restate's retries. Today, in LangGraph: to end the turn on
another error you choose, catch it around `ask` and throw a `TerminalError`
(`ask` passes an existing `TerminalError` through unchanged). Otherwise Restate
retries as its retry policy says; this package sets no limit.

**One scope for the whole turn: concurrent work beside a suspending tool**
(U-1, U-4, U-9). In pi, LangGraph and OpenCode, `ask` runs the turn in a single
`ctx.stoppable` scope. While one tool waits in `ctx.suspendable`, that scope is
paused, so another tool running at the same time is not kept alive in its own
work. Today: wrap a tool's own long work in `ctx.working`.

**What a tool does is beside its span, not under it** (T-39, T-40, T-47). The
frameworks' telemetry, callbacks and hooks open the spans, and nothing runs inside
them, so in Restate's UI a tool's calls and commits are shown beside the tool's
span. Today: to have a tool's work under a span of its own, wrap it in
`ctx.span` in the tool.

## pi

**`messages` writes pi's tables on a new key and cannot run in a view** (T-6).
pi's `SqliteStorage.open` runs its migrations transaction every time it opens,
so on a key whose tables are missing, `messages` creates them; a view's
read-only database refuses writes. Today: read history in a handler, or record
what a view needs in a table of your own.

**A run left by a killed invocation, or by a cancellation `ask` did not take,
finishes on the next message** (T-12, C-7, C-8). If an invocation is killed
mid-turn in Restate and never retried, pi finishes that run when the next
message is submitted, running any `replay: 'safe'` tool call again under the
same call id in the next invocation. If the run pi resumes fails on a model
error, the next message is still answered after it and the left message stays
unanswered in the conversation: `ask` passes pi `afterFailedRun: 'continue'`
unless `settings` give a value. A turn is also left, and finished the same way,
when it is cancelled
while suspended on a tool's call or between two attempts and the handler makes
a `ctx.db` or `ctx.rpc` call before `ask`: that earlier call takes the owed
cancellation, `ask` never runs in that attempt, pi stores no abort, and the
next message's `ask` finishes the cancelled run before answering its own
message. A cancelled pi turn is not resumed only when `ask` is what takes the
cancellation (in flight, or as the first stoppable call of the cancelled
attempt). Today: build tool idempotency keys from `${ctx.key}:${callId}` (not
`ctx.request.id`) so a rerun `replay: 'safe'` tool still reaches one callee
invocation, and keep `ask` first in the handler if a turn cancelled while
suspended must not finish on the next message.

**A request id made at random makes a retry a second turn** (T-3). The retry
does not find the earlier submission: it keeps the earlier run and submits the
message again, and a tool the model calls runs in each turn. Today: use an id
that is the same on every attempt (the default `ctx.request.id`, or one made
from it or from the handler's input).

**Two `ask`s at once on a key are not supported** (T-3). Each `ask` opens its
own Harness over the key's database, and pi does not support two writing
Harnesses on one storage at once. Today: `await` each `ask` before the next.

**A model request cut off four times is never answered** (T-13). pi counts
each cut-off (a crash, or an attempt shut down) with its model errors against
one retry policy, `settings.retry` (3 retries by default). The fourth failure
of either kind ends the turn with a `TerminalError`, which Restate does not
retry; `restartLimit: Infinity` does not change it. Today: `ask` passes
`settings.retry` to pi unchanged, so a higher `maxRetries` allows more
cut-offs, and more model retries too.

**pi's background compaction is cut off when `ask` closes the Harness.** Once a
conversation's context passes `contextWindow - reserveTokens - backgroundTokens`,
pi starts a compaction in the background, a summarization request to the model.
When `ask` finishes and closes the Harness, a compaction that has not finished
is aborted, and the next turn runs it again until the context passes
`contextWindow - reserveTokens`, where pi compacts inside the turn. Today: set
`settings: { compaction: { backgroundTokens: 0 } }` to compact only inside the
turn.

**A conversation keeps the agent it was created with** (A-46). The `agent`
option applies when a key's first `ask` creates the conversation; deploying
with another model or other instructions does not change keys that have
chatted. Today: open pi's Harness on `openStorage(ctx.db)` and call `configure`
on the root ([pi](../integrations/pi.md#the-agent-of-a-conversation)).

## LangGraph

**A thread's storage grows with each step's whole state.** `SqlCheckpointSaver`
keeps every checkpoint and stores the whole state per checkpoint (as
`@langchain/langgraph-checkpoint-sqlite` does), so a thread's storage grows
with its length. Today: call
`new SqlCheckpointSaver(ctx.db).deleteThread(threadId)` when a thread is no
longer needed.

**A graph that removes the request's message asks it again on a retry**
(T-21). `ask` finds its retry by a message whose id is the request id. Today:
do not remove that message from the state during the run.

**A request id made at random makes a retry a second turn** (T-3, T-21). The
retry does not find the message: it puts the message in again, after an
error answer to the tool calls the cut-off run left open, and a tool the
model calls runs in each turn. Today: use an id the same on every attempt.

**An id whose run never ended returns a non-answer once another message
followed it** (T-21). `ask` under the id of a message whose turn was
cancelled, or left by an invocation never retried, returns the last message
before the next one: the message itself (stopped in a model request) or the
error answer to its open tool call. Today: when such an id may come back,
read the thread with `messages(ctx.db)` and look for an AI reply after it.

**A node that adds a human message is taken for the end of the turn**
(T-21). `ask` tells a turn by its human message. A graph whose node adds a
`HumanMessage` during the run, cut off after it by a crash, is not resumed by
the retry: `ask` returns the last message before the node's, the request
itself when nothing came between. Today: have such a node add another kind of
message, or resume such a run with your own `invoke(null, config)`.

**Two asks at once on one thread are two runs at once** (T-3). `ask` does
not queue: each reads the thread and runs the graph, as two `invoke`s of
one thread would on any host. Today: make the asks one after the other.

**A left turn's open tool calls are answered as cancelled, even when their
effect landed** (T-26). A turn whose invocation was cancelled or killed in a
tool call leaves the call open; the next message goes in after an error
answer to it ("This tool call was cancelled before it finished."), whatever
the tool had done. Today: let Restate retry the invocation rather than kill
it; when you must, look at the callee.

**Open tool calls are answered out of position** (T-26). For a call before
the thread's last message, the error answer goes after that message, not
after the call. Today: nothing to do.

**A `ctx.rpc` made by a tool or node after a delivered cancellation still runs**
(S-19, C-5). `sessionContext(config)` throws if `config.signal` has already
aborted, so a tool or node starting after the cancellation gets no context; one
that already got `ctx` before the cancellation, was busy with its own work, and
makes a `ctx.rpc` after it still makes the call and leaves the callee running
while the turn has ended cancelled (the runtime's rule for a call made after a
delivered cancellation, S-19). Today: check `config.signal?.aborted` before a
call that must not happen after a cancellation.

## OpenCode

**`messages()` must run in a handler and runs OpenCode's migrations** (T-6,
T-44, A-53). Booting OpenCode runs its SQLite migrations on the `opencode`
database, so `messages(ctx, options)` cannot run in a view. Today: read
OpenCode history from a handler.

**A cut-off tool call is not re-run directly; the model chooses whether to call
it again** (T-41, U-9, U-10, A-56). After a crash or a `ctx.suspendable`
suspension, OpenCode's `SessionRestart` marks the cut-off call as interrupted,
appends a synthetic restart notice, and makes one model request after the resume
(`Tool.durable` and `Tool.idempotent` do not apply to direct calls). Whether the
model then makes the call again is the model's choice: when it does, it emits a
new call id, so tools cannot key on OpenCode's call id and must key by
`ctx.request.id`, the tool name, and the explicit fields that identify the
effect (with callee-side idempotency where needed); when it does not (observed
with `gpt-6-sol` after both a kill and a suspension), that one request is the
final answer and does not know the tool's result, although the callee's effect
already happened. While a tool pauses `ask`'s `ctx.stoppable` scope in
`ctx.suspendable`, concurrent sibling tools' own work is also not kept alive
unless wrapped in `ctx.working`. Today: await `ctx.rpc` directly to hold the
process rather than in `ctx.suspendable`, unless an answer that may not know the
tool's result is acceptable ([OpenCode](../integrations/opencode.md#tools)).

**A refused turn's user message stays in the session unanswered** (T-42, A-55).
When a model request is refused (such as a 400) and `ask` rejects with
`TerminalError("unanswered: failed")`, the turn's user message remains in
`ses_main`. If the caller sends the same message again, the model sees both user
messages (observed with `gpt-6-sol`: the model called `transfer` twice under the
same idempotency key — one callee effect — and answered as if it had moved the
amount twice). Today: account for the prior unanswered message when resending,
or enforce callee-side idempotency and verify the result.

**Model spans cover the whole step** (T-47). Because `session.step.streamed`
carries no status and fires before mid-stream failures, each
`model <provider>/<model id>` span closes on `session.step.ended`,
`session.step.failed`, or `session.retry.scheduled` and overlaps its `tool`
spans. Today: wrap a tool's own work in `ctx.span` if you want its calls nested
under a span.

**Streamed text deltas are batched for about 100 ms** (C-12, C-14). When a turn
is interrupted mid-stream, the last moments of streamed text may not have been
flushed to storage yet. Today: treat cancelled turns as unanswered.

**A tool that ignores `signal` holds cancellation for OpenCode's ~5 s grace
window** (C-13). OpenCode waits its interrupt grace window before forcing the
turn to end, after which the invocation ends with `CancelledError` and the
tool's promise continues running in the process. Today: pass `signal` to slow
work inside tools.

**A turn left by a killed invocation, or by a cancellation `ask` did not take,
resumes on the next message under the new invocation id** (T-48, C-7, C-8). If
an invocation is killed mid-turn in Restate and never retried — or if a turn is
cancelled while suspended on a tool's call or between two attempts and an
earlier `ctx.db` or `ctx.rpc` call in the handler takes the owed cancellation
before `ask` runs — the turn stays claimed in the `opencode` database. The next
invocation's `SessionRestart.sweep()` resumes that left turn before answering
the new message, marking any cut-off tool call interrupted and asking the model
again inside the new invocation. If the model calls the tool again, it runs
under a new call id and the **new** invocation's `ctx.request.id`, so a key
built from `ctx.request.id` (as in the examples) does not match the earlier
invocation's callee call and invokes the callee a second time. A cancelled
OpenCode turn is not resumed when `ask` is what takes the cancellation (in
flight, or as the first stoppable call
of the cancelled attempt). Today: keep `ask` first in the handler if a turn
cancelled while suspended must not resume on the next message, and for an effect
that must happen at most once even if its invocation is killed, key it by a
caller-supplied id independent of `ctx.request.id` or enforce idempotency at the
callee.

**Two asks at once (`Promise.all`) boot two hosts on one database** (T-3).
Today: await each `ask` before starting the next.

**Host filesystem touches with discovery off** (T-46, A-54). Discovery of
project, global, and system config, instructions, skills, and `auth.json` is
unconditionally off, and `core/environment` is omitted from prompts, but
OpenCode 2.4.5's runtime still probes `~/.aws/*` and `~/.config/gcloud/*` and
creates empty XDG/temp directories (`~/.local/share/opencode`,
`~/.config/opencode`, `~/.local/state/opencode`, `~/.cache/opencode`,
`/tmp/opencode`). Today: run in a container or restricted environment if those
paths must not be touched.

## Exactly

[Section 7 of the specification](../semantics.md#7-known-limits-and-open-decisions)
lists every limit, the sessions' own included, with the rule that decides
it and the alternative.
