# What a turn is

> **A design record, not documentation.** This describes `@restatedev/agents`, a layer that is no longer in this
> tree. Its code, docs and tests are in git at commit `6bee9fec`; every path below is at that commit. Nothing here is
> an API you can call today.

A bare file name (`conversation.ts`, `object.ts`) is under `packages/agents/src/` at `6bee9fec`; files of the
session SDK are named with their full path.

The second of the three things the layer standardized: one meaning of "a turn" for every framework, from a message
arriving to its end, through crashes, retries and kills. The primary source is `packages/agents/docs/turns.md`; the
code is `packages/agents/src/common.ts` (`chatHandler`, `chatTurn`, `answering`), `src/conversation.ts`
(`answerOnce`, `settle`), `src/companion.ts` and `src/object.ts`. How the turn is stored is in
[conversation.md](conversation.md); stopping, steering and cancelling it in [interruptions.md](interruptions.md).

## Words

- **Message.** One call of the agent's `chat` handler: one Restate invocation, whose id (`inv_1f…`) is also the
  message's id.
- **Turn.** One prompt and what answers it. Its id is the prompt's: the invocation's id, or `<id>:2`, `<id>:3` for
  later prompts of a handler that prompts more than once (`nextPromptId`, `common.ts:50-62`). A `chat` message is one
  turn.
- **Invocation.** The `chat` invocation answering a message, across its attempts: what the companion follows
  (`status` calls it `answering`) and what `stop` cancels. An invocation of a handler of your own can hold several
  turns.
- **Attempt.** One run of an invocation. A crash, a lost connection or a suspension ends an attempt; Restate starts
  another, which runs the handler from its first line and resumes from what the database has. Session handlers are not
  replayed.
- **Answering.** What `status` reported: `{ invocationId, since }` (`Answering`, `common.ts:228-234`; renamed from
  the type `Turn` of v0.3.0 so that `Turn` names the conversation's turn, wire format unchanged: D10).

(`packages/agents/docs/turns.md:30-72`.)

## One message at a time

A key answered one message at a time, in the order they came. `chat` was an exclusive handler of the session object,
and it kept the key while it waited (suspended on a signal, say): a message sent while the agent answered another
waited in Restate's queue for the key, and its turn started when the one before it ended. A message sent to `chat`
never joined the turn being answered; one sent to `steer` could, at the turn's next step
([interruptions.md](interruptions.md#steering)).

So **turns never overlap.** At most one turn has no answer, the latest. A turn that finds an earlier one without an
answer knows that turn's invocation is gone (killed, say): a live one would still hold the key. This one fact is what
dead-turn handling rests on (`packages/agents/src/conversation.ts:9-13`).

- **Answer now, or later:** `chat` answered with the answer; `chat/send` with the invocation id at once, and
  `/restate/invocation/<id>/attach` waited for the answer.
- **Once:** a message sent with an idempotency key is one invocation, answered once. A webhook's delivery
  (`deliver`, `companion.ts:121-142`) was such a message, keyed by the delivery.
- **To change course:** steer the turn, or stop it and send the message that replaces it, which is answered once the
  stopped turn ended, after any messages already waiting.

## A turn's life

```mermaid
sequenceDiagram
  autonumber
  participant C as Client
  participant A as Agent (chat)
  participant DB as Key's database
  participant S as Companion (assistant.prebuilt.restate)
  C->>A: chat("Plan my week")
  A->>S: start(turn, settles, steers, publishes)
  S-)S: awaitTurn(turn)
  Note over S: status.answering = turn, publish
  S-->>A: the revision, and the messages steered to the turn, if any
  A->>DB: the prompt's answer? (none yet)
  A->>DB: load the transcript and the window
  A->>DB: ask: the turn's row
  loop each step of the framework
    A->>DB: append the model's reply with tool calls, or the tool calls' results
    A->>S: publish (after the commit)
    S-->>A: the revision, and the messages steered to the turn, if any
  end
  A->>DB: answered: the final reply, the answer, and what the turn carries
  opt the earlier turns outgrow the budget
    A-)A: compact (runs before the next message)
  end
  A->>S: close(turn)
  Note over S: status.answering = null, publish once
  S-->>A: closed
  A-->>C: the answer
  Note over S: awaitTurn: the turn ended as it should, nothing to do
```

(`packages/agents/docs/turns.md:101-171`, checked against `chatTurn`, `common.ts:562-632`, and `answerOnce`,
`conversation.ts:1604-1670`.)

1. **Start.** `chatTurn` called the companion's `start` with `Started` (`companion.ts:233-250`): the invocation id
   and `since`; `settles: true` if the agent is on the conversation of turns (its `messages` view carries `Items`), so
   the companion would send it `settle` for a dead turn; `steers: true` if the turn takes steered messages (not in the
   background); `publishes: true` for a followed turn. `start` (`companion.ts:460-468`) closed a turn before it that
   never closed (`closed(..., gone = true)`), kept the new turn and sent `awaitTurn` (its watch) only if the
   invocation was new: a retried attempt calling `start` again changed nothing and kept `since`. For a followed turn
   `start` published, as the turn's first revision, and returned what `publish` returns (the revision, and messages
   steered to the turn), so the turn made no publish of its own to start.
2. **The prompt.** `answerOnce` applied the schemas, then read the prompt's answer by its id, one indexed read: a
   retried attempt of an answered turn returned it (or failed as the turn ended, `storedAnswer`,
   `common.ts:703-711`) and read nothing more. Otherwise it loaded the conversation, closed a turn left without an
   answer by another prompt (`ended`), and stored the prompt as the turn's row (`Conversation.ask`), or carried on
   with this prompt's row if an earlier attempt stored it.
3. **Steps.** The framework answered. Each step was stored as it came: a reply with tool calls in one transaction
   before its tools run, the tools' results before the model is asked again. A final reply was held and committed
   with the answer. After each write of steps that committed, the turn made what the `chat` turn asked for (a publish)
   once, and waited for it ([commits](#commits-per-turn-and-what-rides-them)).
4. **Answer.** The answer was stored on the turn's row, with what the turn carries and the final reply, in one
   commit (`Turn.answered`). If the turns before the next window outgrew the budget, the agent sent itself
   `compact`.
5. **End.** `chatTurn` forgot the settled call records (`settleAnswered`), then called the companion's `close` and
   waited for it (`common.ts:595-598`). `close` cleared the turn and published once: one revision for the turn's end,
   after its last write. Then the handler returned the answer, or threw the turn's error.

A **background** agent (`background: true`, a subagent say) published its turn's end only: neither its start nor its
steps woke a follower (its `start` did not say `publishes`; `common.ts:577-591`).

## How a turn ends

| How                                             | The handler                       | The turn's answer in the conversation                 | Who closes it in the companion   | Then                                                                      |
| ----------------------------------------------- | --------------------------------- | ----------------------------------------------------- | -------------------------------- | ------------------------------------------------------------------------- |
| **Answered**                                    | returns the answer                | the answer                                            | the turn                         | idle; the next message starts                                             |
| **Refused** (a wrong API key, an unknown model) | fails with HTTP 424, for good     | `Unanswered: …` (`UNANSWERED`)                        | the turn                         | idle; the next message is answered on its own                             |
| **Failed for good** (a terminal error)          | fails with it                     | `Error: <message>`                                    | the turn                         | idle                                                                      |
| **Stopped** (`stop`, `clear`, Restate's cancel) | fails with `CancelledError` (409) | `Cancelled: …` (`CANCELLED`)                          | the turn                         | idle; its tools' calls cancelled, their waits forgotten                   |
| **Crashed** (a process died, a retryable error) | none yet: Restate runs it again   | none yet: the turn goes on                            | nobody: the turn is not over     | still answering; the next attempt goes on with it                         |
| **Killed** (Restate's admin API)                | runs no code                      | `Ended: …` (`ENDED`), by `settle` or the next message | its watch (`awaitTurn`), at once | idle; its tools' waits dropped                                            |
| **Out of retries** (100 000 attempts)           | runs no code                      | `Ended: …`, as killed                                 | its watch, if Restate fails it   | idle; a turn Restate pauses instead stays answered until an operator acts |

(`packages/agents/docs/turns.md:177-205`.) The retry policy was the layer's object default: 50 ms after a crash,
doubling, at most 10 s apart, 100 000 attempts (`packages/agents/src/object.ts:45-47`); the old docs estimate that at
about 11 days.

The notes (`common.ts:154-182`): `CANCELLED` = "Cancelled: the turn was stopped before it finished.", `UNANSWERED` =
"Unanswered: the model's provider refused the request.", `ENDED` = "Ended: the turn ended before it finished, and was
not answered.", `NO_ANSWER` = "(no answer)" for an empty answer a provider would refuse to take back.

**How the end was classified** (`answerTurn`, `conversation.ts:1709-1744`): the run raced the turn's stop signal.

- `AttemptEnded`: rethrown, nothing written; the next attempt goes on.
- `CancelledError`: closed `cancelled` with `CANCELLED`, the conversation sealed, rethrown.
- A refusal: a `TerminalError` with code 424, or an error `refusalOf` recognizes (the Anthropic SDK's
  `AuthenticationError`, `PermissionDeniedError`, `NotFoundError`, `BadRequestError`, or messages about a missing API
  key; never a framework tool's error: `common.ts:657-694`): closed `refused` with `UNANSWERED`, a terminal 424.
- Another `TerminalError`: closed `failed` with `Error: <message>`, rethrown.
- Anything else: what the run holds is written (`flush`), and the error is rethrown: the attempt fails, Restate
  retries.
- An answer: checked (ask again once), then `answered`.

**Closing** (`Turn.close`, `conversation.ts:916-963`): the run is fenced (any write it makes from then on fails, a
framework's copy included), writes under way finish, each tool call without a result gets one (`cutOffResult`: the
error its Restate call returned, `RETURNED_UNRECORDED` if it returned, else the note), the note becomes the turn's last
reply and its answer, all in one transaction. So the next turn's model never sees a tool call without a result, and
knows how the turn ended. Before the port, each framework did this its own way and pi and DeepSeek not at all.

**A retry of a closed turn fails as it ended** (`storedAnswer`, `common.ts:696-711`): refused fails with 424, failed
with its error, cancelled with `CancelledError`, ended with a terminal error of its note. Without this a retry after a
crash right after the close answered the note as a success (mutant `retry-answers-closed-turn`).

**Closing in the companion** (`closed`, `companion.ts:322-368`), whoever closes: clear the turn if it is the one being
answered (sending the agent `settle` if the invocation is gone and `Started.settles`), forget the messages steered to
it, reject the awakeables of its tools' waits (ids start with `<turn>:`), and publish once if anything changed. A
second close changes nothing and publishes nothing.

## Dead turns

A turn closes itself only if its code runs to the end. A killed turn runs none, so it has no answer, and **must not
be finished**: its run is gone, so finishing it would answer a prompt nobody waits for, with a guess, under another
invocation's idempotency keys (D8, `packages/agents/docs/plan.md:106`). Before the port every framework finished such
a turn under the next invocation, and a `call`, `send`, `subagent` or `workflow` the dead turn made could be made
again, because the call records keep one invocation's calls (`packages/agents/docs/turns.md:215-219`). Two things
close a dead turn, whichever comes first.

### The companion notices: `settle`

`awaitTurn(turn)` (`companion.ts:484-501`), a shared handler with no journal or idempotency retention, raced
`attach` on the turn's invocation against an hour's sleep:

- the invocation failed (killed, out of retries, lost): the companion sent itself `ended(turn)`, which closes the turn
  as gone; if the turn said it `settles`, that sends the agent's private `settle(turn)` (a generic send to the agent,
  at the same key: `companion.ts:343-351`);
- the hour passed and the turn is still answered: a new watch takes over, so no watch waits for weeks on the
  deployment it started on (a turn waiting for an approval, say);
- a cancelled watch (an operator's) closes nothing: the turn may still run.

`settle` (`conversation.ts:1753-1762`; handler at `packages/agents/src/object.ts:244-252`) closed the latest turn only
if its prompt is that invocation's and it has no answer, loaded with a window of 0, ran `Items.settleOwn` first, then
`Turn.close(..., 'ended', ENDED)`, then published (the companion published as it closed the turn, before the
conversation stored how it ended). It read the outcomes the dead invocation stored, while the key's next invocation
had not replaced them, so a tool call whose Restate call returned before the kill was reported as having happened
(`RETURNED_UNRECORDED`), not as undone. An agent that did not settle (not on the store, or another SDK's) was sent
nothing: its next message closed such a turn.

### The next message comes first

A message queued behind the killed turn may start before the watch fires. Its `start` closed the turn before it in the
companion (and sent `settle`, which then waits behind it for the key and finds nothing to do), and its `answerOnce`
found the turn without an answer and closed it the same way, before its own prompt (`conversation.ts:1689-1694`).

| Closed by                              | When                                       | Its calls' outcomes                                   |
| -------------------------------------- | ------------------------------------------ | ----------------------------------------------------- |
| `settle`, from the companion's `ended` | as soon as Restate fails the invocation    | read, if still stored                                 |
| `settle`, from the next turn's `start` | after the next turn, which closed it first | (the next turn did)                                   |
| the next turn's `answerOnce`           | before its prompt                          | read, if still stored (the next turn stored none yet) |

A framework with its own history also had to not resume a dead turn's run in its own store, and give its next model
request the closing note ([conversation.md](conversation.md#framework-owned-history), [frameworks.md](frameworks.md)).

## Attempts: crashes and retries

A crash ends an attempt, not the turn. Restate runs the handler again from its first line, and the turn goes on from
what the database has (`packages/agents/docs/turns.md:311-382`):

- **The prompt, once.** Every attempt asks for the same prompt id, which finds the turn stored, answered or not. A
  run that stored its final reply but not its answer answers with that reply (`Turn.finalReply`,
  `conversation.ts:652-659`): the model is not asked again.
- **Tool calls, once.** Restate's tools make each call once by the key `<invocation>:<call id>`; a workflow's `run`
  once by the workflow id; a framework that gives a cut-off call a new id gets the earlier call back by tool and input
  ([conversation.md](conversation.md#tool-calls-once-the-call-records)).
- **Waits survive.** A tool waiting for a signal waits in the companion, by that key: the next attempt rejoins the
  same wait, and the turn is still answered meanwhile.
- **A dead attempt stops.** An attempt that ends while its process lives on (suspended, given up, connection lost)
  stops its work, a model request included: the turn's signal aborts with `AttemptEnded` on the request's
  `attemptCompletedSignal` (`common.ts:236-260, 606-610`). It stores nothing more, and nothing is closed: this is not
  a cancellation.
- **What the attempt held** in memory (a held final reply) is lost in a crash and made again; it is written before
  anything another party sees (`flushHeld`, `calls.ts:107-118`).

### What made a turn happen once per invocation, per framework

| Framework                 | Once per invocation by                                                                                       | Resume after a crash                                                                                                                                     |
| ------------------------- | ------------------------------------------------------------------------------------------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------- |
| every framework           | `answerOnce`: the prompt id, `answerIn` by the unique `prompt` column                                        | from the stored steps; a stored final reply is the answer                                                                                                |
| Claude                    | the store alone                                                                                              | the open calls run again with their ids, their results appended; then the runner from `history()` (`claude/index.ts:209-266`)                            |
| LangGraph, built-in agent | the store alone                                                                                              | START goes to the tools node if the turn has open calls; the round's calls run again together (one task) with the same ids                               |
| LangGraph, your graph     | the run's checkpoints stamped with the prompt id (`restate_prompt` metadata, `langgraph/graph.ts:121`)       | LangGraph's own, from the latest checkpoint and its pending writes                                                                                       |
| DeepSeek                  | the harness user message id `prompt:<id>` (`deepseek/index.ts:543`)                                          | every attempt boots a fresh harness and resumes the session; an unfinished prompt of this invocation is followed by `CONTINUE` (`deepseek/index.ts:624`) |
| pi                        | pi-durable's `requestId` = the prompt id; admission dedups on it                                             | the Harness reopens (running tasks become pending) and the submission is waited for; a cut-off tool runs again if its policy says `replay: 'safe'`       |
| OpenCode                  | its message id `msg_<prompt id>`; whose claim it is from `restate_agents_opencode` (`opencode/index.ts:180`) | OpenCode's own resume, for this prompt's claim only; a retry first boots a reader and copies, so a stored final reply answers without the model          |
| agentlib                  | Restate's journal: `chat` is a journaled handler                                                             | replay                                                                                                                                                   |

Details and the reasons are in [frameworks.md](frameworks.md).

## Several prompts in one handler

A handler of your own could prompt more than once (`claude.prompt(ctx, …)` twice): each prompt was a turn,
`<id>` then `<id>:2`. A retried attempt made them in the same order, so each found its own answer, and the companion's
turn was the invocation, all of them (`packages/agents/docs/turns.md:667-672`). The call records kept each prompt's
calls apart (`forPrompt`), so a second prompt making the same call as the first (same tool and input) made its own,
also after a crash that left the first's record unforgotten (mutants `calls-of-another-prompt`,
`outcomes-of-another-prompt`; test "an invocation that prompts twice" in `packages/agents/test/turns.test.ts:283`).

## A turn outside a `chat` turn

Storing a turn and telling followers about it were two jobs of two layers (`packages/agents/docs/turns.md:674-705`).
The conversation (`answerOnce`) stored the turn, whatever handler ran it. The `chat` turn (`chatTurn`: a
`chatHandler`, a framework's `chat()`, the private `steered`) started it in the companion, published its steps (unless
in the background) and closed it. `answerOnce` took what to do after each commit from the `chat` turn
(`afterStepsOf`, `common.ts:414-426`) without knowing it publishes.

A handler of your own that called a framework's `prompt()` outside `chatHandler` ran a turn only the conversation knew:
stored step by step and answered once, but `status` did not show it, `stop` did not stop it, no `steer` reached it,
and it published nothing. `chatHandler(answer)` wrapped such a handler for all of that.

| Object                                     | Companion | A turn of `chat` (`chatHandler`)              | A turn of a handler of your own (`prompt()`)                         |
| ------------------------------------------ | --------- | --------------------------------------------- | -------------------------------------------------------------------- |
| a framework's `agent()`                    | served    | published, steered, followed (`sync`)         | (it has none)                                                        |
| `sessionObject()` with a `messages` view   | served    | published, steered, followed (`sync`)         | stored; waits for signals; publishes nothing                         |
| `sessionObject()` without one              | served    | published (`watch`), not steered (no `steer`) | stored; waits for signals; publishes nothing                         |
| a session object of `@restatedev/sessions` | none      | fails at once (`NoCompanion`, terminal)       | stored; a wait for a signal fails the turn (`NoCompanion`, terminal) |

`NoCompanion` (`companion.ts:87-95`) was terminal on purpose: a programming error a retry meets again, which must not
look like a tool failure to the model (`tools.ts:159-161`).

## Commits per turn, and what rides them

A turn's commits, in order: the schemas (a key's first turn only, one commit for all), the prompt's row, each reply
with tool calls (before its tools), each write of results (before the next request), and the answer (with the held
final reply). Every commit is a round trip to Restate, which is why the layer went to some length to have fewer
(commits `ed98339a`, `f2db62a2`, `5822c74e`):

- **The final reply rides the answer** (held, `Ledger`, `conversation.ts:374-390`).
- **A step's tool results are one commit** (LangGraph's tools node writes the round's results in one write).
- **The call records ride the turn's commits** (the session SDK's riders): a new call's record is written by a commit
  that also carries what was pending, before the call is made; that a call answered rides the commit that stores its
  result (urgent: alone at the end of the macrotask if none comes); that a record is forgotten rides the next commit.
  Why: the transcript must never hold a result of a call that the record does not say answered, or a crash between
  the two would leave a stored result with a record that makes the call again; and a separate commit for each would
  double the turn's round trips (`packages/agents/src/calls.ts:22-33`; tests in
  `packages/agents/test/calls-ride.test.ts`).
- **The steering `taken`** rides the transaction that stores the steered message, through its outbox (`tx.send`), so
  the companion hears of it once, after the commit (`steering.ts:59-68`).
- **pi's commits between two effects can share one write** (`commits: 'effects'`, commit `5822c74e`): pi makes several
  commits per step, each a savepoint in one held transaction, written when an effect starts, before any publish,
  Restate call or wait (the holders of `calls.ts`, `holding`), at the end of a round of tools, when another `ctx.db`
  call queues behind it (`Transaction.queued`), and when the prompt ends.

**What runs after each commit of steps** (`answerOnce`, `conversation.ts:1640-1651`): first the call records whose
results the commit stored are forgotten (`settleAnswered`), once per commit, for every turn in a `chat` turn or not;
then what the `chat` turn asked for (the publish). A framework that copies its steps in a transaction of its own calls
`Turn.stepsCommitted()` once that commits (`conversation.ts:715-728`).

## What a client sees

| View                     | What it gives                                                                                                                       |
| ------------------------ | ----------------------------------------------------------------------------------------------------------------------------------- |
| `status`                 | `answering` (the turn from its `start` to its close, or null), `waiting` (its tools' waits), `steering` (messages it holds, if any) |
| `pending`                | the waits, oldest first, each with its id (`<turn>:<call>`) for `signal`                                                            |
| `messages`               | the conversation as stored ([conversation.md](conversation.md#the-messages-view-and-what-a-client-reads))                           |
| `notifications`, `watch` | the revision; `watch` waits (default 50 s, at most 60) for a newer one                                                              |
| `sync`                   | the revision, `status`, and the messages since a cursor, at once: what `follow()` reads                                             |

(`packages/agents/docs/turns.md:707-747`; `packages/agents/src/object.ts:94-209`.) Every view asked the companion, and
the companion's handlers were all `ingressPrivate`: the views were the only way a client reached it.

**The revision** (the companion's `publish`, `companion.ts:289-313`) increased at: a turn's start (its `start`); each
write of its steps that committed (not in the background), so a follower reads the calls as their tools start and
their results before the model's next request; a turn's close (its own, its watch's, or the next turn's `start`);
`settle`, once it closed a dead turn in the conversation; a wait that starts, is resolved, or is forgotten; a message
steered to the turn and its take (`taken`); `clear`. A final reply, held until the answer, showed with the turn's end.
For pi, DeepSeek and OpenCode the publish came after each of their commits that copied a reply with tool calls, or
results, and never as a tool call starts (mutant `tool-start-published`).

**`sync`'s order** (`object.ts:184-207`): wait for a revision newer than the client's (if given), read the revision,
then `status`, then the page, the page in an invocation of its own (`ctx.rpc` to the agent's `messages`). A view reads
the database as committed when its invocation started, and `sync` started before the revision (by the whole wait), so
reading the page in its own invocation, started after the revision, is what guarantees the page has every change the
revision counts. No unit test could see this (the unit tests' views read the database as it is); the e2e tools suite
killed the mutant `sync-page-before-revision` (`packages/agents/docs/testing.md:186-188`).

## Guarantees and limits

From `packages/agents/docs/turns.md:770-798`, each with a test listed in `packages/agents/docs/plan.md:482-513`:

- **One turn at a time per key**, in the order messages came. A turn is joined only by a message sent to `steer`, at
  a step, and that message is answered once.
- **A turn is completed from its own rows** and reads a bounded part of the conversation (the transcript the budget
  holds, and the window). A framework with its own history reads what that framework reads.
- **`status` says the turn being answered** from its start to its close, however it ends. A crashed turn is still
  being answered: it is.
- **A dead turn is closed, never finished**, by `settle` or the next message, with a result for each open call.
- **A turn's waits end with it**: a cancelled turn's forget themselves; a killed turn's are dropped when it closes.
- **A turn's work is done once** across attempts: its prompt by its id, Restate's calls by their idempotency keys. A
  tool of your own does something once only if it uses the idempotency key it is given.
- **Limits:**
  - An agent without a summary trims its earliest turns one at a time, so the start of the model's input changes at
    each turn and a provider's prompt cache misses.
  - A crash right after an answer is stored leaves the turn's finished calls recorded until the key's next invocation
    replaces them.
  - A summary that keeps failing is tried again after each turn.
  - Waits started by a handler other than `chat` are not turns: if that handler is killed, its waits stay in
    `pending` until a `signal` resolves them or `clear` forgets them.

## Where the old doc and the code at `6bee9fec` disagree

- `packages/agents/docs/turns.md:143-145` (and the message of commit `ed98339a`) says a companion that returns nothing
  from `start` gets a `publish` from the turn instead. `chatTurn` at `6bee9fec` has no such fallback
  (`common.ts:576-591`: it passes `start`'s answer to the inbox, which ignores `undefined`). The fallback was for an
  older deployment or the Python SDK's companion; since commit `f2db62a2` each agent brings its own companion, always
  the same code, so it was dropped. The code wins: a followed turn's start is published only by `start`.
- `packages/agents/README.md:268-270` and `docs/turns.md:429-431` say `clear` forgets the companion's "waits and kept
  signals"; the companion's `reset` also forgets the steering inbox (`companion.ts:562-567`), as
  `docs/conversation.md:229-231` says.
