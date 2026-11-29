# Interruptions: stopping, steering, cancellation, waits

> **A design record, not documentation.** This describes `@restatedev/agents`, a layer that is no longer in this
> tree. Its code, docs and tests are in git at commit `6bee9fec`; every path below is at that commit. Nothing here is
> an API you can call today.

A bare file name (`conversation.ts`, `object.ts`) is under `packages/agents/src/` at `6bee9fec`; files of the
session SDK are named with their full path.

The third of the three things the layer standardized: how a running turn is interrupted, the same way for every
framework. Four mechanisms: the turn's **stop signal**; **stopping** a turn (Restate's cancellation of its
invocation, and of the calls it made); **steering** (a message that joins the running turn at its next step); and
**waits** (a tool that waits for a signal or a person's approval). All four rest on the **companion**, so it comes
first.

Sources: `packages/agents/docs/turns.md` ("Stopping a turn", "Steering a turn"), `packages/agents/README.md`
("Calling an agent", "Signals", "The companion"), and the code in `packages/agents/src/common.ts`, `companion.ts`,
`steering.ts`, `tools.ts`, `object.ts`.

## The companion, and why waits need it

Each agent brought a companion of its own: a journaled virtual object (the Restate SDK's, not a session object) named
`<agent>.prebuilt.restate` and keyed as the agent (`assistant/alice` had `assistant.prebuilt.restate/alice`), served
beside the agent through the session SDK's `needing` ([sessions-seams.md](sessions-seams.md), seam 4). Restate refuses
service names that start with `restate`, so the marker is a suffix (`companion.ts:19-26`).

**Why it exists:** a session object's handler cannot wait on an awakeable, because it has no journal to replay one
from (`companion.ts:11-13`). The companion can: its shared `wait` handler holds an awakeable without holding a
process, and a session handler calls it with an idempotency key, so a retried attempt rejoins the same wait. The same
holds for everything else that must change while the turn runs and outlive its attempts: the running turn (for
`status` and `stop`), the steering inbox, and the revision followers wait on. It was the control plane: nothing in it
is needed to complete a turn (`packages/agents/docs/turns.md:48-57`).

**Its state** (`companion.ts:278-287`): `turn` (the `Started` being answered), `waiting` (the tools' waits, each with
its awakeable), `kept` (signals that came before their wait, by name), `inbox` (messages steered to turns not closed
yet), `revision`, `watching` (the `watch`es waiting for a newer revision).

**Its handlers** (`companion.ts:390-675`), all `ingressPrivate` (clients reach them only through the agent's views):
`wait` (shared), `resolve`, `pending` (shared), `listen`, `start`, `awaitTurn` (shared, no retention), `status`
(shared), `watch` (shared), `close`, `ended`, `reset`, `forget`, `publish`, `steer`, `taken`, `notifications`
(shared), `subscribe`, `unsubscribe`. The handler names and shapes were the Python SDK's
(`packages/agents/docs/turns.md:749-764`), per the layer's docs; not checked against sdk-python here.

**History:** up to 0.5 every agent of an endpoint shared one `signals` object keyed `<agent>:<key>`. A cluster has one
service of a name, so a Python and a TypeScript endpoint registered against it took the name from each other; commit
`f2db62a2` gave each agent its own, with sdk-python#311 doing the same. Nothing migrated: turns in flight, waits, kept
signals and the revision were left behind (`packages/agents/README.md:567-573`).

## The stop signal

Every `chat` turn had an `AbortSignal`, `stopSignalOf(ctx)` (`common.ts:236-260`), which aborted with:

- a `restate.CancelledError` once Restate cancelled the invocation: the turn ends, answered as cancelled;
- an `AttemptEnded` once the attempt ended first (suspended, given up, connection lost:
  `ctx.request.attemptCompletedSignal`, `common.ts:606-610`): the work stops and answers nothing, nothing is closed,
  and the next attempt goes on with the turn (commit `63900320`).

Frameworks passed it to their model requests and tools, and told the two reasons apart. `answerOnce` raced the run
against it (`conversation.ts:1709-1712`). Only a `chat` turn had one: a `prompt()` outside `chatHandler` could not be
stopped.

## Stopping a turn

`stop`, a view of every agent object, cancelled the invocation of the message being answered: Restate's cancellation,
as the admin API's `PATCH /invocations/<id>/cancel` (`packages/agents/README.md:204-218`).

```mermaid
sequenceDiagram
  autonumber
  participant C as Client
  participant V as Agent (stop view)
  participant S as Companion
  participant A as Agent (chat)
  participant DB as Key's database
  C->>V: stop
  V->>S: status (keyed by the stop request)
  S-->>V: answering: turn
  V-)A: cancel(turn)
  V-->>C: stopped: turn
  Note over A: stopSignalOf aborts: the framework stops, a model request too
  Note over A: its tools' Restate calls are cancelled, a wait forgets itself
  A->>DB: results for the cut-off calls, answer = Cancelled
  Note over A: sealed: a task of the run left behind stores nothing more
  A->>S: close(turn)
  Note over S: idle, publish
  Note over A: fails with CancelledError, the next message starts
```

(`packages/agents/docs/turns.md:384-432`.)

- **Which turn.** The view asked the companion's `status` with an idempotency key of its own request and a step name
  (`${ctx.request.id}:stop`), so a `stop` that Restate ran again got the same turn and cancelled it again (harmless),
  never the message that started after it (`object.ts:64-84`). It answered `{ stopped: <invocation id> | null }`.
- **The cancellation reached the turn** through explicit cancellation: `chat` had `explicitCancellation: true`
  (`common.ts:550`), and `chatTurn` awaited `cancelled(ctx)` in the background; on it, the stop signal aborted with a
  `CancelledError` and `cancelCalls(ctx)` cancelled every call the attempt made (`common.ts:599-605`).
- **The turn closed `cancelled` whenever the cancellation came**, also during a model request; the next message
  started afresh. A cancellation that came once the turn answered changed nothing: the answer stood
  (`common.ts:613-614`).
- **The run was fenced, then sealed.** A promise cannot be cancelled, so the run went on in the background:
  `Turn.close` fenced it (any write it tried from then on failed, a framework's copy included), waited for writes under
  way (so their calls get a result), and stored the results, the note and the answer in one transaction; then
  `Conversation.seal` refused every later write (`conversation.ts:916-963, 1568`; mutants `close-unfenced`,
  `close-before-writes-under-way`, `close-in-two-commits`, `copy-into-closing-turn`).
- **A tool cut short threw the stop's reason** rather than hand the model a failed call's error as its answer
  (`tools.ts:152-158`): the model never carried on with a cancelled call.
- **The calls its tools made were cancelled**: a sub-agent's task, a workflow run (a call, not a send, for exactly this
  reason: `tools.ts:233-236`), a wait in the companion (the companion's `wait` catches the `CancelledError` and sends
  itself `forget(id)`: `companion.ts:400-406`). A call that had returned is reported to the next model as having
  happened (`RETURNED_UNRECORDED`), not as cancelled.
- **The timing caveat.** A cancellation reached the turn's work at once while Restate kept the invocation's input
  open. Once Restate closed it (the turn sent and received nothing for the inactivity timeout, a minute by default), a
  cancellation reached the turn at its next step, when it next committed or called; for turns whose steps take
  longer, raise the server's `worker.invoker.inactivity-timeout` (`packages/agents/README.md:228-234`).
- **Not suspended on its own cancellation.** A turn that awaits `cancelled(ctx)` for its whole length must not be
  suspended on that alone once Restate closed the input, or the attempt ends in the middle of its work; commit
  `6f3ae3c1` fixed this in the session SDK ([sessions-seams.md](sessions-seams.md), seam 3).

**`clear`** stopped the turn the same way (`stopped(ctx, 'clear')`), then called the private `erase` with an
idempotency key, which ran after the messages queued before it: a message sent before `clear` was answered first,
then forgotten too. `erase` emptied the key's database and called the companion's `reset` (waits, kept signals and the
steering inbox forgotten, then a publish); ids and cursors carried on (`object.ts:138-160, 221-236`;
`companion.ts:562-567`).

**What a stopped turn looked like to the next model:** for Claude and LangGraph's built-in agent, the closed turn in
the window (its cut-off calls with results, then the `CANCELLED` note as its answer); for pi, DeepSeek and OpenCode,
`(Cancelled: the turn was stopped before it finished.)` at the start of the next prompt's text; for agentlib, the
turn's message, its taken steered messages, and the note, without its tool calls (`packages/agents/docs/plan.md:512`;
`packages/agents/src/agentlib/README.md`, "Steering and stopping").

## Steering

A message sent to the agent's `steer` view, rather than to `chat`, added to the turn being answered. The turn took it
at its next **step**: once the model's reply had a result for each of its tool calls, before the model's next request.
That request had the message after those results, and the turn's answer answered the turn's messages so far. If the
turn reached no step before it ended, the message was answered as a turn of its own, right after it. Either way, once
(`packages/agents/docs/turns.md:434-457`).

| The message is sent                                     | It is answered                                                                                  |
| ------------------------------------------------------- | ----------------------------------------------------------------------------------------------- |
| while the turn has a step ahead (a tool call runs, say) | by the turn being answered, which takes it at that step                                         |
| while the model writes the turn's final answer          | as the next turn, before the messages sent after it: no step follows                            |
| with no turn being answered                             | as a turn of its own, which it starts, as `chat/send` does                                      |
| to a turn that takes none, or past its 16               | as a turn of its own, once the turn being answered ended                                        |
| to a turn that then stops, fails, is refused or killed  | not at all if the turn took it (it ends with the turn); otherwise as a turn of its own after it |

The view answered `{ id, turn }`: the message's id (the request's id: sent with an idempotency key, a retried request
is the same message) and the turn that holds it for its next step, or `null` if it is answered as a turn of its own
(`Steered`, `companion.ts:200-210`). `status.steering` listed the messages the turn held and had not taken yet. A turn
nobody steered made no call more than before.

### How it held

From `packages/agents/docs/turns.md:541-596`, checked against the code:

- **Where it waits.** The companion's `steer` (`companion.ts:603-623`) always sent the agent's private `steered`
  handler the message at once, idempotency key `steer:<id>`, so it took its place in the key's queue as it was sent,
  in order with the messages after it. If the turn being answered took steered messages (`Started.steers`), it also
  held the message for that turn in `inbox`, at most `STEERS = 16` per turn, taken or not (`companion.ts:212-219`):
  so a turn steered on and on stays bounded, and so does what the companion holds.
- **How the turn learns of it.** From `publish`, which the turn makes anyway as it starts (its `start`) and after each
  write of its steps that commits: the companion answers it with the messages waiting for the turn (`published`,
  `companion.ts:300-313`; it reads the turn only if the inbox holds a message with text, so an unsteered turn costs one
  read of an empty inbox). The turn keeps the newest answer in its `Inbox` (`common.ts:356-388`) and waits for the
  publish after the results, so its next step takes what it returned.
- **Taken once.** At a step the integration called `takeSteers(ctx, conversation)` (`steering.ts:48-57`), which
  returns nothing unless the turn has an inbox, a message waits, the turn is not stopping, and every tool call has a
  result (`turn.openCalls().length > 0` returns nothing: mutant `steer-between-call-and-result`). `Turn.steer`
  (`conversation.ts:754-798`) stored each message once, by its id, checking the database (an id is stored once in the
  conversation, by whichever turn took it), as a message of the user that is a step of the turn, in
  `restate_agent_items` and `restate_agent_steers`, and in the same transaction sent the companion `taken` through the
  outbox (`tookSteers`, `steering.ts:65-68`, idempotency key `taken:<first id>`). A turn that stopped while it waited
  for the lock took none. Frameworks with their own history handed messages to their own inbox instead, and their copy
  into the turn stored them as steered (`copyIn` with `steer`), with `taken` in the same commit.
- **Marked taken.** `taken` (`companion.ts:633-644`) dropped the message's text and kept it, until the turn ended, as
  one of the turn's 16.
- **Answered once.** Once the turn ended, `steered` (`object.ts:260-274`) ran for each message: nothing if a turn
  stored it (`steerStored`), otherwise it answered it as a turn of its own with the agent's `chat` (`chatTurn`). A
  closed turn's inbox entries were forgotten at its close (`closed`, `companion.ts:353-359`).
- **A taken message is its turn's.** It went as the turn went: answered by the turn's answer, or stopped, refused,
  failed or ended with it, never answered again. A reply dropped to ask the model again dropped the messages taken
  after it, which `steered` then answered (`Turn.drop`, `conversation.ts:811-851`).
- **What the model saw.** In the window, the message where it was taken. Later, an earlier turn was its message, the
  messages steered to it, and its answer; budgets and summaries counted them. `latestAsk` skipped them: the turn goes
  on from its prompt (`conversation.ts:666-675`; mutant `steer-is-an-ask`).
- **Which turns take them.** `chatHandler(answer, { steers })` said whether its turns take steered messages, a boolean
  or a function of the context decided once per attempt (`common.ts:507-515, 573`). An agent whose `chat` was not a
  `chatHandler` refused `steer` with a 400 (`object.ts:171-183`). A background agent took none.

### What each framework did with a steered message

From `packages/agents/docs/frameworks.md:69-95`, checked where noted:

| Framework                      | When it takes them                                                  | How                                                                                                                                                                                                                                                                                   |
| ------------------------------ | ------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Claude                         | before the turn's first request, and after each round's results     | `takeSteers` (`claude/index.ts:212, 230`); the runner's next request is `history()`, which has them after the results. Not after a paused reply, which goes back as the last message                                                                                                  |
| LangGraph, built-in agent      | in the model node, before each request                              | `takeSteers` (`langgraph/index.ts:255`); they go in the request and stay in the run's state, with the id `steer:<id>` (`items.steered`)                                                                                                                                               |
| LangGraph, a graph of your own | none: each is a turn of its own                                     | the graph keeps its own state, which the turn cannot add to in place                                                                                                                                                                                                                  |
| pi                             | as a round of tool calls is done (pi-durable's `afterTools` hook)   | each message is submitted to pi's inbox (`whenBusy: 'steer'`, keyed `steer:<id>`, an entry of kind `restate.steer`: `pi/index.ts:196, 660`), which pi places after the round's results (`steeringMode: 'all'`, `pi/index.ts:554`); the copy of pi's commit stores it, with `taken`    |
| DeepSeek                       | at the step after it hears of it                                    | each message goes to the harness's step inbox (`agent.steer`, a user message `steer:<id>`); the copy of its flush stores it, with `taken`. One sent while a tool runs is heard of as its result is stored, as the next request goes out, so it joins at the step after that request's |
| OpenCode                       | as a tool call of a round returns (the tool's `execute.after` hook) | submitted with `delivery: 'steer'`, id `msg_steer_<id>`, `metadata.steer` its steer id (`opencode/index.ts:1042-1063`); OpenCode places it at the round's next step. The call's result is copied as the tool returned it first, so that copy's publish lists the message in time      |
| agentlib                       | at the run's next event once it asks for more                       | all waiting messages handed to agentlib's `controls.steering` as one update, through a channel of the generator SDK; agentlib's `steering` event says which it took; the turn keeps their ids in state `taken`, and tells the companion                                               |

**The modes.** The frameworks' own words for "join the running turn" vs "wait for the turn's end" mattered: pi's
`whenBusy: 'steer'` with `steeringMode: 'all'`; OpenCode's `delivery: 'steer'` (joins at the next step) vs
`delivery: 'queue'` (starts after the turn's last step, as a new turn of the same drain, with no idle marker between:
`packages/agents/docs/opencode.md:87-90`); the layer always used the joining mode, and never submitted a message
where the framework would place it past the turn's end:

- A pi round whose tool asks to end the run (`terminate`, a handoff) submitted no message: pi would end the round at
  its final boundary and start a run of its own for a message placed there, outside the turn (mutant
  `pi-steer-in-ending-round`).
- OpenCode would take a steer at the end of a turn too (read in `advanceToStep`, not tested): the integration only
  submits from a tool call's hook, so a late message is a turn of its own.
- OpenCode's result copy happens in the hook because waiting for the copy that follows OpenCode's commit inside the
  commit deadlocks: OpenCode commits a tool's result under the session's event lock, which the steer's submit also
  needs (`packages/agents/docs/opencode.md:144-151`).

### Limits

- A step comes once a reply's tool calls all have results: a tool that waits a day for an approval holds the message
  until it returns. Stop the turn to change course sooner.
- At most 16 messages per turn; past them, each is a turn of its own.
- pi, DeepSeek and OpenCode hear of a message only at a publish.
- A LangGraph graph of your own, a background agent, and an agent whose `chat` is no framework's `chat()` take none.

### Steering was tried, dropped, and brought back

Steering first existed in the layer's own design (taken at the next tool call), and was removed on 2026-11-02
(commit `5a6172a2`): it needed the companion to keep the messages steered to each turn and the turns closed last,
every framework to hand them to its conversation by id and count what it took across attempts, and the turn's close
to answer the rest as messages of their own unless it was cancelled; Claude and LangGraph never took any. A bug it had
just before (commit `836b2848`): a turn that took a message in one attempt and ended unanswered in the next answered
it again as a message of its own. It came back on 2026-11-09 (commit `dabdd547`) on the Python SDK's design
(restatedev/sdk-python#301): the message always queued as a turn of its own (`steered`), stored once by id in the
conversation, `taken` through the outbox, a bound of 16. That design is what is described above; the queued
`steered` invocation is what makes "answered once" hold without the close having to answer anything.

## Waits on a signal, and approvals

### The `signal` tool and the companion's waits

`signal(name, { description, input? })` (`tools.ts:451-460`) waited for a value from outside without holding a
process, and answered the model with it. Its wait:

- had the id `<invocation id>:<call id>` (the tool call's idempotency key), which `pending` showed and `signal`
  resolved (`tools.ts:467-483`);
- was a call of the companion's `wait` with that idempotency key, so a retried attempt rejoined it
  (`companion.ts:395-408`); `wait` made an awakeable and sent itself `listen`, which resolved it at once with a
  signal kept for that name, or added it to `waiting` and published;
- was recorded in the call records (tool `signal/<name>`), so it was opened once however often the tool call ran;
- failed the turn at once with the terminal `NoCompanion` on an object without a companion, before the call was
  recorded (`tools.ts:473-474`).

The agent's `signal` view (`object.ts:107`) called `resolve` with an idempotency key: by `id`, or else the oldest wait
for `name`; it answered `{ resolved: <id> | null }`. A signal no one waited for was dropped, so a stale approval
approves nothing later, unless `keep: true` kept it for the next wait of its name (`companion.ts:410-427`). `pending`
listed the waits oldest first, with the model's `input` if the tool took one.

**A wait ended with its turn:** a cancelled turn's wait forgot itself; a closed turn's waits (a killed one's) were
rejected and dropped at its close (`closed`, `companion.ts:360-366`).

### `waitFor`: a framework's own durable wait

`waitFor(ctx, callId, name, input?, { approval, rejoin })` (`tools.ts:485-515`) was what a `signal` tool does, for a
framework whose own tool calls wait for something outside:

- **The wait is its tool call's alone.** The framework stored its tool call before it waits, so a retried attempt
  waits again under the same id; a new call with the same input (the model asking again after the first's answer)
  waits anew and never gets an earlier call's approval or denial (no `rejoin` by default; mutant
  `wait-rejoins-another-call`).
- **`approval: true`:** the wait's answer is not the call's. A turn stopped before the call's result is stored
  reports the call as not done, whatever the approval returned (`outcomes` leaves approvals out; mutants
  `approval-is-the-calls-outcome`, `approval-is-a-done-call`).
- **`rejoin: true`:** for a framework that makes a call cut off by a crash again under a new id (DeepSeek, OpenCode),
  the call made again joins the wait an earlier attempt opened with the same input, until that call's result is
  stored; within one attempt, a call with the same input waits anew. This was where the layer differed from the Python
  SDK on purpose: Python's `wait_for` never rejoins, as Pydantic AI keeps a deferred call's id
  (`packages/agents/docs/README.md:146-150`).
- **What decides:** `approves(value)` (`common.ts:89-102`): `true`, `{ approved: true }`, or a text such as `approved`,
  `approve`, `yes`, `ok`, `allow`, `allowed` in any case allows; anything else denies, so a value that does not say
  "approved" never runs the tool.

### Per framework

- **LangGraph's `interrupt()`** in a graph of your own waited for a signal named `interrupt` (`INTERRUPT`,
  `langgraph/graph.ts:242`), listed in `pending` with the interrupt's value; the run resumed with
  `new Command({ resume })`. LangGraph gives an interrupt the id of its task's namespace, so a node's two `interrupt()`
  calls share an id: the wait id adds the count of resume values stored (`langgraph/graph.ts:263-264`; mutant
  `graph-interrupts-share-a-wait`). Static breakpoints (`interruptBefore`, `interruptAfter`) had nothing to wait for
  and were refused (`langgraph/graph.ts:86-99`). The prebuilt node `nodes.waitForSignal` did the same for a node.
- **DeepSeek's approvals** (`approval` option): `dsh-user-approval`'s `ApprovalService` was mounted, a
  `tools/pre-execute` policy answered `ask` for the named calls, and the answerer waited with
  `waitFor(ctx, callId, 'approval', { tool, args }, { approval: true, rejoin: true })`. The session was not flushed
  before the wait, so a crash while it waited left the log at the model request, the resume had the model ask again
  (`CONTINUE`), and the call made again under a new id joined the earlier wait: the person was asked once. A rejected
  call's record stayed until the invocation ended, so a later attempt making the same call again was rejected again
  without asking. The denial's reason could not reach the model (`packages/agents/docs/frameworks.md:501-555`).
- **OpenCode's permission asks** (`permissionPlugin` on `permission.evaluate`): with a workspace, OpenCode's rules
  allow everything but a few asks (a read of `*.env`). Without `approval`, an ask was denied as OpenCode denies one
  nobody is present for, and the model got the denial as the tool's error. With `approval: true`, an ask of a tool
  call waited for the signal `approval` (`{ tool, args, action, resources }`, `approval: true, rejoin: true`), the
  denial's text or `reason` reaching the model. Limits: the wait is the tool call's, so a call that asks twice has both
  answered by the first answer; and the hook cannot tell an ask from a probe (`permission.allows`), so a probe waits too
  (`packages/agents/docs/frameworks.md:801-842`). OpenCode alone, embedded, kept an ask in memory and the turn never
  ended (the test "OpenCode alone asks in memory").
- **agentlib** used agentlib's `onHumanApproval`, waiting for the signal `approval` through the companion's `wait`
  under agentlib's own name for the ask, `<agent>:approval:<call>:<n>` (`packages/agents/docs/frameworks.md:923-925`).

## Across a crash

| Interruption                              | A crash of the attempt                                                                                                                                                                    |
| ----------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| stop signal                               | aborts with `AttemptEnded` if the process lives on; the next attempt gets a fresh signal and goes on                                                                                      |
| a cancellation before the crash           | a retry of a cancelled invocation gets the cancellation at its first await (session SDK behaviour); the turn closes `cancelled`                                                           |
| a stopped turn's close                    | one transaction: a crash between its note and its answer cannot close it twice (mutant `close-in-two-commits`); a retry of the closed turn fails as it ended                              |
| a steered message held, not yet taken     | still in the companion's inbox and in Restate's queue as `steered`; the next attempt's `start` returns it, and the turn takes it at its next step                                         |
| a steered message taken                   | stored in the turn, `taken` sent with the commit, once (outbox); a retry finds it in `history()` and never takes it again                                                                 |
| a steered message the framework placed    | pi/DeepSeek: the copy is in the framework's transaction, so taken iff copied; OpenCode: a message submitted and not yet placed is placed by the resumed turn, after OpenCode's "Continue" |
| a wait for a signal                       | the next attempt calls `wait` with the same idempotency key and rejoins it; the turn is still answered meanwhile                                                                          |
| a framework approval (DeepSeek, OpenCode) | the call made again under a new id rejoins the wait by its input: one ask                                                                                                                 |
| killed while waiting                      | the watch closes the turn; its waits are rejected and leave `pending`; `settle` closes it in the conversation                                                                             |

## Where the old docs and the code at `6bee9fec` disagree

- `packages/agents/docs/frameworks.md:92-93` says a turn hears of steered messages "only at a publish (a tool call's
  start and end)". At `6bee9fec` a tool call's start publishes nothing (`toolCallStarted`, `common.ts:428-436`), and
  the turn publishes after each commit of its steps (`common.ts:414-426`); `docs/turns.md:549-554` has it right.
- `packages/agents/src/webhook.ts:1-5` says a delivery goes "to the message an agent answers, if it answers one, or
  else as a message of its own": wording from before steering was removed. `deliver` (`companion.ts:121-142`) always
  sends a message of its own to `chat`, as `packages/agents/README.md:633-635` says.
