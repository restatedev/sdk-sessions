# Lessons: what was learned the hard way

> **A design record, not documentation.** This describes `@restatedev/agents`, a layer that is no longer in this
> tree. Its code, docs and tests are in git at commit `6bee9fec`; every path below is at that commit. Nothing here is
> an API you can call today.

A bare file name (`conversation.ts`, `object.ts`) is under `packages/agents/src/` at `6bee9fec`; files of the
session SDK are named with their full path.

What the design does not make obvious: the pitfalls the layer hit, what it tried and dropped, the orders of writes that
matter, and the invariants its tests pin. Sources: `packages/agents/docs/plan.md` (its decisions and review fixes),
`packages/agents/docs/testing.md` (59 mutants of past bugs, plus 21 steering mutants, each with the test that kills
it), the tests' names, and the commit messages of `git log 6bee9fec -- packages/agents`. Figures are left out on
purpose. The mutants are in `packages/agents/scripts/resurrect.ts`: each is a text of the code found exactly once,
what it becomes to bring the bug back, and the tests that must fail. **Every future fix should add one.**

## The order of writes

Most of the hard bugs were two writes in the wrong order, or one write split in two.

- **A turn's write takes its position and `seq` inside its transaction**, not before it waits for the database
  (commit `c73249c`; mutants `positions-taken-before-commit`, `answer-seq-taken-before-commit`). A framework's copy
  into the turn (pi's, DeepSeek's) can commit while another write waits; positions taken early go out of commit order,
  and a follower's cursor needs commit order. `answer-seq-taken-before-commit` **survived its first run**: the test
  made that write an ask-again, never the turn's answer. With the answer's seq taken early, the copy and the answer
  share a seq, and a follower whose cursor is at the copy misses the answer. A test of the answer beside a copy's
  transaction (`packages/agents/test/turns.test.ts`) now kills it.
- **A stopped turn's close: fence, wait, then one transaction.** The run left behind (a promise cannot be cancelled)
  must store nothing after the close (`close-unfenced`); a reply whose write was under way as the stop came must have
  its calls closed (`close-before-writes-under-way`); the results, the note and the answer go in one transaction, or a
  crash between them closes the turn again with a second note (`close-in-two-commits`); a framework copy into a turn
  being closed must not take the close's positions (`copy-into-closing-turn`). All from commit `ebfd4f9`.
- **A call's record commits before the call is made**, and that it answered rides the commit that stores the call's
  result, so the transcript never holds a result of a call recorded as unanswered (commit `b70a3373`). Then the record
  of a **new** call is written by a commit that also carries a pending answer (commit `3806d5c7`), so an answer is
  never left behind a call. An urgent answer is written alone at the end of the macrotask when no commit comes: a slow
  tool of the same round, or a call that waits for a signal, must not leave an answered call unrecorded meanwhile
  (tests in `packages/agents/test/calls-ride.test.ts`: "two calls at once", "two calls and a slow tool in one round").
- **A returned call is forgotten only once its result is stored** under the latest id it was made with
  (`calls-settled-early`), and forgotten then (`calls-never-settled`: the key's state grows with every call). Before
  commit `0a0a5d2b` a call was forgotten once it answered: OpenCode and DeepSeek made a call cut off by a crash again
  under a new id, and it was made twice.
- **OpenCode first, then the copy, then the store** when closing a dead turn: two stores with no shared transaction,
  and the only order that stays consistent across a crash between them (`packages/agents/docs/opencode.md:320-348`).
- **Copy in the framework's commit, publish after it.** pi copies in its storage facade's `onCommit`, never from
  `afterResponse`, which runs before pi's commit; and publishes in `afterCommit`. Publishing as the tool returned had a
  follower read the call without its output until the next publish (`pi-tool-end-before-stored`, and DeepSeek's).
  Publishing as a tool call starts shows a follower nothing new (`tool-start-published`).
- **Held rows are flushed before anything another party sees**: a publish, a Restate call, send or wait, and when
  the attempt fails in process (`flushHeld`). What was seen or called must not depend on what a crash would lose.
- **The companion's close is the turn's last write**, and a call the turn awaits: so the turn's own close comes before
  its watch's, and a follower sees one revision for the end, after the last write (commit `71020381`).
- **`clear` reads where ids and cursors got to before it empties the database**, and writes the start row in the same
  transaction as the reset (`erase`); a framework's own database first, since the conversation's rows say what is left.
- **`sync` reads the revision first, then the page in an invocation of its own**, because a view reads the database
  as of its own start ([turns.md](turns.md#what-a-client-sees)).
- **The steering `taken` goes in the outbox of the transaction that stores the message**, so the companion hears of
  it once, and only once it is stored (`steer-taken-not-told`).
- **A LangGraph task's writes are stored with the checkpoint that follows them** (commit `ffa7f2c6`), and a run whose
  last step's writes are stored but not its checkpoint goes on from them (commit `fd410364`).

## A commit is stored once it is handed to Restate

`Ledger.write` treats a commit whose wait for Restate's acknowledgement fails (a cancellation the SDK gives it) as
stored: its bookkeeping runs, then the error is thrown. Without that, the ledger would lack what the database holds, and
a close would give a stored result again, miss a stored call, or close an answered turn. Only a commit the engine
refused (an `SqlError`: rolled back) changes nothing (`packages/agents/src/conversation.ts:446-461`; tests "a commit
cancelled as it waits for Restate" in `packages/agents/test/commits.test.ts:359-380`). This depends on the session
SDK's error shape ([sessions-seams.md](sessions-seams.md), seam 18).

## Dead turns: finished is not closed

Before the port every framework finished a dead turn under the next invocation, and the bank tests passed only because
the fake ledger deduplicated transfers by id (`packages/agents/docs/frameworks.md:110-123`, references at `772682f`). Two
lessons:

- **Fakes must not hide the bug.** A ledger that dedups by transfer id makes "moved money once" true for the wrong
  reason. The fakes' tool ids were `toolu_<messages.length>`, unique only while the model got the whole conversation;
  once the history was bounded they repeated and the ledger deduplicated across turns. The fakes now give ids unique
  in the conversation (`packages/agents/docs/plan.md:661`).
- **"Finish it later" uses the wrong keys.** The finishing run's tools use the new invocation's idempotency keys and
  cannot see the dead invocation's call records, so a `call`, `send`, `subagent` or `workflow` it made can be made
  again. Hence D8: closed, never finished, in every framework, the framework's own store included.

## Pitfalls of Restate and the session SDK

- **A workflow's `run` refuses a second call whatever its idempotency key** ("the workflow method was already
  invoked"). A turn suspended while it waited made the call again on resume and got that error instead of the result.
  Fix: call without waiting, then attach by the call's invocation id, which a refused call shares with the run
  (`start`/`attach`; commit `d94c208e`). It stays a call so that stopping the turn cancels the run.
- **A handler that awaits its own cancellation can be suspended on it alone** once Restate closes its input: the
  attempt ends mid-work and only a cancellation resumes it (commit `6f3ae3c1`, fixed in the session SDK).
- **An attempt that ended keeps running** its model request and tools for nothing unless something aborts them
  (commit `63900320`: `attemptCompletedSignal` → `AttemptEnded`, told apart from a cancellation).
- **A killed invocation runs no code on its way out**: `status` said the agent was answering it until the next
  message, and its waits stayed in `pending`. Hence the companion's watch (`awaitTurn`, commit `71020381`), capped at
  an hour so no watch pins an old deployment for weeks.
- **A shared service name across SDKs**: one `signals` object for every agent of an endpoint, and a Python and a
  TypeScript endpoint took the name from each other (commit `f2db62a2`): one companion per agent instead.
- **Contexts are frozen, and module state leaks across invocations**: per-attempt state went from module maps to a
  scope on the context (`ScopeKey`, commit `99bf33b2`).
- **The call records in the object's state** depended on Restate storing a state write before the call that followed
  it; they moved into a table committed before the call (commit `42e8e3e8`).
- **Views read a snapshot; the unit tests' views did not.** `sync-page-before-revision` is killed only by the e2e tools
  suite: no unit test can see it (`packages/agents/docs/testing.md:186-188`). A rebuilt harness should give views a
  snapshot.

## Pitfalls of the database

- **Expressions more than 100 deep are refused**: match pairs with `IN (VALUES (?, ?), ...)`, never an `OR` chain. A
  LangGraph graph of about 95 channels could not be read, and its prune failed every step, retried forever.
- **`SELECT max(a), max(b)` scans the table**; one scalar subquery per maximum reads the end of the b-tree. In a new
  process the scan read the whole database at every turn (`lastof-scans`).
- **A page back read every turn to the end of the conversation** (`page-back-reads-to-the-end`), and pi's and
  DeepSeek's prompts read the window's and the budget's turns though their model never sees them
  (`pi-reads-whole-history`, fixed by `ownHistory`).
- **`slice(-0)` is the whole array**: `messages({ limit: 0 })` returned the latest messages (`limit-zero-reads-all`).

## Pitfalls of classifying errors

- **A refusal must end the turn, not leave it pending.** A message refused for good (a wrong API key) used to stay
  pending in the framework's store, and the next message, once the key was fixed, answered the refused one first
  (commit `cdbc2e89`). And a framework's own 424 closed its turn `failed`, so a retry answered it
  (`framework-refusal-closed-failed`).
- **A framework's own tool that calls a model API can fail like a refused provider** (a 404, a 400). Unmarked, it
  closed the prompt as refused rather than fail the attempt (commit `b04d7442`; `fromTool`; `pi-tool-error-refusal`).
- **A 400 is not always a refusal.** Taking the Anthropic SDK's `BadRequestError` for one meant a long Claude
  conversation (past the context window) answered 424 forever, until `clear`: bounding the input (the window and
  budget) was the real fix.
- **Errors a retry meets again must be terminal**: LangGraph's `GraphRecursionError`, `InvalidUpdateError`,
  `EmptyInputError` (`langgraph-invalid-update-retried`); a row the framework cannot load (`unreadable-row-retried`);
  pi's old `prompt(text, id)` signature, a `TypeError` retried forever (`pi-prompt-id-retried`).
- **Retrying the provider is the integration's job, without a limit**: pi-durable gave up after 3 retries and ended the
  turn on an outage (`pi-outage-ends-turn`); OpenCode stops at its own limits, so the integration fails the attempt
  there and lets Restate resume.
- **A JSON parse accepts any row**: each framework's `load` must check the shape, or another framework's rows read as
  empty messages (`claude-loads-any-row`, `pi-loads-any-row`, `deepseek-loads-any-row`).

## Pitfalls of the frameworks

- **Claude:** the API refuses an empty text block (`claude-empty-reply-sent`, and LangGraph's); a paused reply
  (`pause_turn`) is a step, not the answer (`claude-paused-reply-ends-turn`); the SDK's `ToolError` is for the model.
- **LangGraph JS:** the loop never merges `config.metadata` into a checkpoint, so the run's prompt is stamped by the
  saver (`graph-run-unnamed`); a node's `interrupt()`s share one id (`graph-interrupts-share-a-wait`); `history:
  'latest'` loses a `DeltaChannel`'s history unless the ancestors it is rebuilt from are kept.
- **DeepSeek:** asking again must answer with the reply to the ask (`deepseek-asks-the-prompt-again`); the input grew
  unbounded until compaction was mounted (`deepseek-no-compaction`); a call made again after a crash under a new id
  asked the person twice until approvals rejoined by input (`approval-asked-again-after-crash`).
- **pi:** minor releases change its API, so it is pinned to a minor (`~1.7.0`); a `withPi` handler that is no prompt
  resumed a gone invocation's run (`pi-dead-run-resumed`); a prompt aborted its own retried run beside a write of pi's
  (`pi-aborts-its-own-run`); a cancelled `withPi` whose work is no prompt succeeded (`pi-cancelled-work-succeeds`); a
  message submitted in a round that ends the run is answered by pi in a run of its own (`pi-steer-in-ending-round`).
- **OpenCode:** there is no public way to end a claimed turn (it left the package over this, and came back on its
  resume budget); OpenCode runs a tool as the model makes the call and stores the call's whole input after, so a crash
  between them leaves a call that ran stored without its input (commit `6f65cb97`; the scripted teller had to retry the
  prompt's first transfer, commit `8030e86f`); a dead prompt's input queued in OpenCode's inbox ran under the next
  invocation (found by the crash test; cancelled since); a turn read as running with nothing active could hold a wait
  loop forever (`STALLED_MS`, commit `1d22cab6`); waiting for a copy inside OpenCode's commit deadlocks on its event
  lock.

## Tried and dropped

- **The log** (`restate_agent_log`, rebuilt from each framework's store at every publish): every publish read the
  whole conversation. Replaced by the one store.
- **`output` asking again as a second prompt** (`<id>:2`), which in the store would be a second turn: replaced by
  asking within the turn, once (D9).
- **Steering, first version** (removed in `5a6172a2`, back in `dabdd547` on the Python SDK's design): see
  [interruptions.md](interruptions.md#steering-was-tried-dropped-and-brought-back). The difference that made the
  second one hold: every steered message is queued as a turn of its own the moment it is sent, so the close never has
  to answer anything.
- **"A call settled in an attempt is settled for that attempt only"** (`9c2ecb5a`), reverted the same day (`87df9865`):
  its diagnosis of the crash test's duplicate OpenCode transfers was wrong (the bank's transfer did not go through the
  call records). The real cause was OpenCode storing a call's input after running it (above). Lesson: check which path
  the duplicate took before fixing the bookkeeping.
- **A closer of the layer's own for OpenCode** (a custom `SessionRestart`): designed as the choice, reduced to an
  option of `db.ts` after the spike showed it bought little over OpenCode's budget (`packages/agents/docs/opencode.md:79-86`).
- **A fallback publish for a companion whose `start` returns nothing**: dropped once each agent brought its own
  companion, always the same code ([turns.md](turns.md#where-the-old-doc-and-the-code-at-6bee9fec-disagree)).
- **`alsoClearing` and `clear` hooks** used only by OpenCode: gone, replaced by `Items.erase` (commit `1371e59e`).
- **pi's `commits: 'effects'`** was kept opt-in, not the default: it loses what pi commits between one effect's result
  and the next effect's start in a crash, which widens the window in which a non-replayable tool is told it was
  interrupted (commit `5822c74e`). CI ran the agents suite and the e2e crash and steering suites a second time with it.

## Invariants the tests pin

From `packages/agents/docs/plan.md:482-513` ("What must hold afterwards", each with its tests) and the test files:

| Invariant                                                                                                                         | Test                                                                                                                                                                              |
| --------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Only the latest turn, while it has no answer, is written; a new turn is refused while one has none                                | `conversation.test.ts`: "is written only while it is being answered", "has open calls of its own"                                                                                 |
| A turn ends once, with a status, always with an assistant message at `answered_at`                                                | `conversation.test.ts`: "answered with nothing to say", "that ends with a tool after a message"                                                                                   |
| A retry of an answered turn reads only its answer; an unfinished turn carries on without re-asking a stored reply                 | `conversation.test.ts`: "answers a prompt once", "asks again within itself, once across attempts"; each framework's "answers a stored final reply without asking the model again" |
| A turn reads a bounded part of the conversation                                                                                   | `conversation.test.ts`: "loads the transcript, and only the latest turns whole", "reads only the turns its budget holds"                                                          |
| An ended turn stays in the window                                                                                                 | `conversation.test.ts`: "keeps a turn another invocation ended in the window"                                                                                                     |
| A dead turn is closed, never finished, with each call's outcome                                                                   | `conversation.test.ts`: "a turn left without an answer"; each framework's "closes a turn its gone invocation left"; `turns.test.ts`: settle                                       |
| Ids are positions; `seq` only grows; a cursor sees each change once; `clear` keeps ids and cursors                                | `messages.test.ts`: cursors, drops, "goes on from its ids and cursors once cleared"; `turns.test.ts`: erase                                                                       |
| A tool's Restate call is made once per tool call; a framework's wait is its call's alone; an approval is never the call's outcome | `calls.test.ts`; `turns.test.ts`: "a closed turn's calls" (`turns.test.ts:54-107`)                                                                                                |
| An invocation's two prompts keep their calls apart                                                                                | `turns.test.ts:283`: "an invocation that prompts twice"                                                                                                                           |
| A stopped run stores nothing after the close                                                                                      | `turns.test.ts:524-549`: "a stopped turn's run, left running"                                                                                                                     |
| Call records forgotten after each commit of steps, in a chat turn, a background agent, or outside a chat turn                     | `settling.test.ts:108-121`                                                                                                                                                        |
| One framework per agent; `summarize` needs the store; `window`/`budget` are checked                                               | `turns.test.ts:446-461`                                                                                                                                                           |
| Every framework's next model sees how a closed turn ended                                                                         | Claude, LangGraph: the closed turn in the window; DeepSeek, pi, OpenCode: the note (their tests)                                                                                  |
| Every prompt is in `messages` once and moves money once, through crashes and kills                                                | `packages/e2e/crash.ts`, every framework                                                                                                                                          |

The steering rules each have a mutant and a test (`packages/agents/docs/testing.md:133-168`): a held message is also
queued as a turn of its own (`steer-not-queued`); a closed turn's messages are forgotten (`steer-closed-turn-keeps-inbox`,
which **survived its first run** because a closed turn's messages are listed to no turn, so only what the companion
holds showed it); at most 16 (`steer-unbounded`); a taken message is not answered again (`steered-answers-taken`,
killed by e2e too); nor taken by two turns, nor by a turn that stopped as it got the ledger; not taken while a call has
no result; not the turn's ask; dropped with its reply; in history, the budget and the summary view; and per framework,
sent in the very next request and copied by the frameworks that place it themselves.

## What the crash and steering suites caught

`packages/e2e/crash.ts` ran every framework's agent in processes killed at random state requests (and the server
killed twice), each prompt resent until answered, some OpenCode prompts killed through Restate at a random moment, and
checked that every prompt moved money exactly once (a killed one at most once), each transfer made by its prompt's
turn (`packages/e2e/crash.ts:1-33`). It caught: OpenCode's transfer stored without its whole input after a crash, made
again (`6f65cb97`, `8030e86f`); a dead prompt's input in OpenCode's inbox run by the next invocation
(`packages/agents/docs/opencode.md:168-173`); and the misdiagnosis reverted in `87df9865`.

`packages/e2e/steering.ts` checked against a real server that the turn takes a message as its round of tools ends and
answers it, stored once, its queued `steered` doing nothing; that a request resent with its idempotency key is the
same message; that an agent taking none answers it as a turn of its own between the turn and the next message; that
with no turn it starts one; and that a turn stopped before its step leaves it to be answered on its own
(`packages/e2e/steering.ts:1-12`). It killed `steered-answers-taken` beside the unit test.

`packages/e2e/restate-tools.ts` (`pnpm --filter e2e tools`) killed `sync-page-before-revision`, the one mutant no unit
test could see.

## A note on the old docs

The old docs were kept in step with the code by a rule (each step that found a page wrong fixed it in the same commit:
`packages/agents/docs/plan.md:60-62`), and mostly were. Where they had drifted at `6bee9fec`, the code is followed in
this record and the drift is listed at the end of [turns.md](turns.md), [interruptions.md](interruptions.md) and in
[frameworks.md](frameworks.md).
