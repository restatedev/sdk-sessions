# Known limits

This page lists what an agent on a session object does today that you may
not expect, grouped by framework, and what you can do about each now. Each
item is a row of the specification's
[known limits](../semantics.md#7-known-limits-and-open-decisions), where the
alternative under consideration is named too.

## Across the frameworks

**A cancellation of an invocation suspended in a turn does not cancel the
call it was suspended on** (S-24, C-7). This is pi and LangGraph: OpenCode never
suspends during a turn. The turn ends cancelled; the tool's call runs to
its end. Today: if the callee must stop with the turn, do not await its call
in `ctx.suspendable`. A call awaited while the attempt is kept alive is
cancelled with the turn (C-6), at the cost of holding the process while it
waits.

**A cancellation of an invocation waiting for its retry takes effect only
when the retry is due** (A-13, C-8). Today: keep Restate's retry delays
short.

**A failed model request ends the turn in pi and OpenCode, and is retried by
Restate in LangGraph** (T-15, T-33, T-24). pi retries inside the attempt
under `settings.retry`; OpenCode up to 10 times per step, which only a
plugin's `retry` hook can shorten or stop. Today, in LangGraph: to end the
turn on a provider error you choose, catch it around `ask` and throw a
`TerminalError` (`withLangGraph` passes it through unchanged). Otherwise
Restate retries as its retry policy says; this package sets no limit.

**`messages()` can write** (T-6). On a key whose framework tables are
missing, reading the history creates them (pi's tables, LangGraph's schema in
a handler, OpenCode's database). A LangGraph view writes nothing. Today:
nothing to do; expect a history read of a new key to make a commit.

**Using the closure's objects after it ended is a plain `Error`** (T-4),
which Restate retries. Today: await everything that uses `ask`,
`messages()`, `harness()`, `host()`, `app` or `config` before the closure
returns.

## pi

**A model request cut off four times is never answered** (T-13). pi counts
each cut-off (a crash, or an attempt shut down) with its model errors against
one retry policy, `settings.retry` (3 retries by default). The fourth failure
of either kind ends the turn with a `TerminalError`, which Restate does not
retry; `restartLimit: Infinity` does not change it. Today: `withPi` passes
`settings.retry` to pi unchanged, so a higher `maxRetries` allows more
cut-offs, and more model retries too.

## LangGraph

**A graph that removes the request's message asks it again on a retry**
(T-21). `ask` finds its retry by a message whose id is the request id. Today:
do not remove that message from the state during the run.

**Open tool calls are answered out of position** (T-26). For a call before
the thread's last message, the error answer goes after that message, not
after the call. Today: nothing to do.

**A history view can fail for good on a key that has never had a LangGraph
turn** (T-37). If a failure reopens the view's database session, its next
read fails with a `TerminalError` ("no such table:
restate_langgraph_checkpoints"). Today: a key that has had a turn, or a
`messages()` call in a handler, has the tables and is not affected.

## OpenCode

**`ctx.suspendable` in a tool has no effect** (U-6). The whole turn is one
scope, so a tool's call holds the process for as long as it takes. Today:
none; OpenCode cannot pick up a suspended tool call.

**A turn left by an invocation that was never retried is resumed, and the
next message joins it** (T-34, C-8). One model request holds the left
message, a continue message and the new one, and is answered once; the left
turn gets no answer of its own. Its tools run under the next invocation's
`ctx`, so their idempotency keys carry the next request id, and a call the
left turn made is made again. Today: give a tool whose effect must happen
once an idempotency of its own.

**A cancelled prompt OpenCode had not taken up stays queued** (C-3, C-10,
A-43). The next turn asks the model that message first, alone, then its own.
Today: nothing to do; expect the extra model request.

**A table of yours in the database `opencode` makes every boot fail** (A-32)
with a plain `Error`, which Restate retries without end. Today: keep your
tables in `ctx.db` or in a database of another name.

**The boot reads some of the machine** (A-47, T-38). With `machine: false`
nothing the boot finds reaches the model, and an OpenCode command line's
logins are never read. But OpenCode's Bedrock and Vertex plugins read the
machine's AWS and gcloud configuration and credential files for a login form
kept in memory, and the session stores the working directory as its
location. Today: no option turns these off.

## Exactly

[Section 7 of the specification](../semantics.md#7-known-limits-and-open-decisions)
lists every limit, the sessions' own included, with the rule that decides
it and the alternative.
