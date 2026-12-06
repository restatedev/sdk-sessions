# Known limits

This page lists what an agent on a session object does today that you may
not expect, grouped by framework, and what you can do about each now. An item with an id is stated
exactly by that rule or assumption of the specification; the specification's
[known limits](../semantics.md#7-known-limits-and-open-decisions) name the
alternative under consideration for the limits that have one.

## Across the frameworks

**A cancellation of an invocation suspended in a turn does not cancel the
call it was suspended on** (S-24, C-7), in pi and LangGraph alike (an
OpenCode turn does not suspend, U-6). The turn ends cancelled; the tool's call runs to
its end. Today: if the callee must stop with the turn, do not await its call
in `ctx.suspendable`. A call awaited while the attempt is kept alive is
cancelled with the turn (C-6), at the cost of holding the process while it
waits.

**A cancellation of an invocation waiting for its retry takes effect only
when the retry is due** (A-13, C-8). Today: keep Restate's retry delays
short.

**A failed model request is handled three ways** (T-15, T-24, T-33). pi
retries it inside the attempt under `settings.retry`, then ends the turn with
a `TerminalError` (`unanswered: model_error`). LangGraph ends the turn at
once on a refusal a retry would meet again (a 4xx status but 408, 409, 425
and 429, or a context window too small), naming the status only, and leaves
every other failure (a 5xx, a 429, a network error) to Restate's retries, as
its retry policy says; this package sets no limit. OpenCode retries the step
itself, inside the attempt, up to 10 times (about 84 s, the attempt kept
alive meanwhile), then ends the turn with a `TerminalError`
(`unanswered: failed`); an error it does not retry (a provider's 400, a wrong
key) ends it at once. Today, in LangGraph: to end the turn on another
provider error you choose, catch it around `ask` and throw a `TerminalError`
(`withLangGraph` passes it through unchanged). In OpenCode, a plugin's
`retry` hook can shorten its retries or stop them, not go past 10.

**`messages()` can write** (T-6). On a key whose framework tables are
missing, reading the history creates them: pi's tables, LangGraph's schema
in a handler (a LangGraph view writes nothing), and OpenCode's database
`opencode`, which its boot migrates. In an invocation
whose earlier closure opened pi for writing and wrote nothing, pi's
`messages()` records the writer row (T-16). Today: nothing to do; expect
such a history read to make a commit.

**Using the closure's objects after it ended is a plain `Error`** (T-4),
which Restate retries. Today: await everything that uses `ask`,
`messages()`, `harness()`, `host()`, `app` or `config` before the closure
returns.

## pi

**A tool call cut off by a kill reads as aborted, even when its effect
landed** (T-16). When the process dies during a tool call and the
invocation is then killed in Restate, no attempt finishes the turn. The next
invocation on the key aborts the run it left, and pi answers the open tool
call with the error result "Tool <name> was aborted", whatever the tool had
done: a call it made to another service may have completed, and the history
does not say. The model sees only that result, so it cannot confirm the
effect. Today: let Restate retry the invocation rather than kill it: the
retry resumes the turn, runs a `replay: 'safe'` tool again under the same
call id, and its keyed call gets the callee's result (T-14, A-9). When you must
kill it, look at the callee: `books`'s view `moves`
([tools](tools.md#calling-another-service)) lists every transfer, and a
tool that reads it lets the model see whether the move landed.

**The second of two asks made at once never settles if the first fails**
(T-3). pi keeps an input queued behind a run that failed
(`settings.afterFailedRun: 'keep'`, its default) and starts nothing, in this
attempt and in every retry. Unless the first's error ends the closure
(`Promise.all`), the invocation waits until it is cancelled or killed, and
the key's later invocations wait behind it. Today: make the asks one after the other, or
set `settings: { afterFailedRun: 'withdraw' }`, and the second rejects with
`unanswered: run_failed`.

**A request id made at random makes a retry a second turn** (T-3). The
retry does not find the earlier submission: it keeps the earlier run and
submits the message again, and a tool the model calls runs in each turn.
Today: use an id the same on every attempt (the default, the invocation id,
or one made from it or from the handler's input).

**Two closures at once on a key are not supported** (T-3), and a closure
open after its `ask` runs a later closure's cut-off turn in its own Harness
on a retry (T-12). pi has one Harness per storage. Today: await each
`pi(ctx, …)` before the next, and give every closure the same tools (the
`tools` option).

**A model request cut off four times is never answered** (T-13). pi counts
each cut-off (a crash, or an attempt shut down) with its model errors against
one retry policy, `settings.retry` (3 retries by default). The fourth failure
of either kind ends the turn with a `TerminalError`, which Restate does not
retry; `restartLimit: Infinity` does not change it. Today: `withPi` passes
`settings.retry` to pi unchanged, so a higher `maxRetries` allows more
cut-offs, and more model retries too.

**pi's background compaction is cut off at the closure's end** (A-48). Once a
conversation's context passes `contextWindow - reserveTokens - backgroundTokens`,
pi starts a compaction in the background, a summarization request to the
model. The closure's end closes pi, which aborts it unless it has finished,
and the next turn runs it again: with turns shorter than a summarization,
each turn past that point pays for a summarization request that is cut off,
until the context passes `contextWindow - reserveTokens`, where pi compacts
inside the turn. pi's `waitForIdle` does not wait for it.
Today: set `settings: { compaction: { backgroundTokens: 0 } }`. pi then starts
no background compaction, and compacts inside the turn whose context passes
`contextWindow - reserveTokens`, before that turn's model request: that turn
waits for one summarization request more.

**A conversation keeps the agent it was created with** (A-46). The `agent`
option applies when a key's first `ask` creates the conversation; deploying
another model or other instructions does not change keys that have chatted.
Today: call pi's `configure` on the root, through `harness()`
([pi](pi.md#the-agent-of-a-conversation)).

**pi's waits between retries keep nothing alive.** pi's backoff before it
requests again (and a provider's `Retry-After`, up to `maxAgentDelayMs`, a
minute by default) runs outside any scope, and so does a parked tool's wait.
A wait longer than Restate's inactivity timeout gets the attempt shut down,
and Restate runs the invocation again; the next attempt resumes the turn
from what pi stored (read in pi; no test waits that long). Today: nothing to
do; to avoid the restart, keep `settings.retry`'s delays under the
inactivity timeout.

**A task an extension defines is not kept alive.** `keptTools` wraps the
tools of every extension, and `keptModels` the model requests, but an
extension's own durable tasks (`tasks`) run as pi runs them: their work
outside a model request keeps the attempt alive no more than any other code,
and does not get the stop signal. Today: do long work in a tool.

## LangGraph

**A long thread stores the conversation again at every step** (T-19). The
checkpointer `withLangGraph` gives keeps every checkpoint, and
`MessagesAnnotation`'s `messages` is stored whole at each step that writes
it: the thread's storage grows with the square of its length. Today: compile
the app with `new SqlCheckpointSaver(ctx.db, { history: 'latest' })`, which
keeps the latest checkpoint and what its delta channels need, and gives up
time travel ([LangGraph](langgraph.md#how-much-a-thread-stores)).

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
read the thread with `messages()` and look for an AI reply after it.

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

**A history view can fail for good on a key that has never had a LangGraph
turn** (T-37). If a failure reopens the view's database session, its next
read fails with a `TerminalError` ("no such table:
restate_langgraph_checkpoints"). Today: a key that has had a turn, or a
`messages()` call in a handler, has the tables and is not affected.

**What a tool does is beside its span, not under it** (T-40). LangChain's
callbacks open the spans, and nothing runs inside them, so in Restate's UI a
tool's calls and commits are shown beside the tool's span. Today: to have a
tool's work under a span of its own, wrap it in `ctx.span` in the tool.

## OpenCode

**A tool's key is the invocation and the call's input** (U-9). OpenCode
makes a call a crash cut off again under a new call id, so the examples key a
tool's call by `ctx.request.id` and its input, which the call made again
keeps. Two calls of one tool with the same input in one invocation are then
one callee invocation, the second getting the first's answer; a call the
model makes again with another input is a new one. Today: when two equal
calls in one invocation must both happen, add what tells them apart to the
input; when an effect must happen once whatever the model does, give it an
idempotency of its own.

**A turn left by an invocation that was never retried is resumed by the next
one** (T-34). Cancelled between attempts or killed, the turn stays claimed;
the next invocation's boot asks the model to continue it, and the next
message joins it, or follows it in the same drain. The
left turn's tools run under the next invocation's `ctx`, so a call it had
made can be made again under a new key. Today: let Restate retry the
invocation rather than kill it.

**A cancellation right after the prompt was submitted leaves it queued** (C-3,
A-43). Before OpenCode takes the prompt up, an interrupt does not remove it:
the next turn asks the model the cancelled message first, alone, then its
own. Today: nothing to do; expect the extra model request.

**A cancelled turn waits for a tool that read its signal** (C-5, A-29).
OpenCode lets such a tool stop on its own, and waits up to about 5 s for it
before the turn ends. Today: heed the signal, or do not read it.

**No instruction file is read** (T-38, A-50). OpenCode reads `AGENTS.md` and
a config's instruction files through a host environment its embedded profile
does not give it, so none reaches the model, `machine: true` included.
Today: put instructions in `config` or an agent's prompt.

**`ctx.suspendable` has no effect in an OpenCode tool** (U-6). The whole turn
runs in one stoppable scope, so a tool's call holds the process for as long
as it takes. Today: keep a tool's calls short, or do long waits outside the
turn.

**A history read waits behind a running turn** (T-7, T-35). OpenCode's
database is a handler's only (its boot migrates it), so `history` is a
handler, which waits in the key's queue. Today: nothing to do.

**A table of yours in the database `opencode` fails every boot** (A-32), with
a plain `Error` that Restate retries without end. Today: put your tables in
`ctx.db`.

**OpenCode reads some of the machine whatever `machine` says** (A-51, T-38).
Its boot makes its directories, stores the working directory as the
session's location, and its Bedrock and Vertex plugins read the machine's
AWS and gcloud configuration files into memory when they are there. Today:
run the service where those files are not, or are the deployment's own
([OpenCode](opencode.md#what-opencode-is-shown-of-the-machine)).

**A model request's span can end a moment late** (T-41). OpenCode reports a
response's end by an event, so in Restate's UI a model request's span may
end a moment after its step's first tool call started; a title request has
no span. Today: nothing to do.

## Exactly

[Section 7 of the specification](../semantics.md#7-known-limits-and-open-decisions)
lists every limit, the sessions' own included, with the rule that decides
it and the alternative.
