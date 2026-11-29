# The frameworks, fitted to the three standards

> **A design record, not documentation.** This describes `@restatedev/agents`, a layer that is no longer in this
> tree. Its code, docs and tests are in git at commit `6bee9fec`; every path below is at that commit. Nothing here is
> an API you can call today.

A bare file name (`conversation.ts`, `object.ts`) is under `packages/agents/src/` at `6bee9fec`; files of the
session SDK are named with their full path.

How each of the six integrations (Claude, LangGraph, DeepSeek Harness, pi, OpenCode, agentlib) was fitted to the
conversation format ([conversation.md](conversation.md)), the turn ([turns.md](turns.md)) and interruptions
([interruptions.md](interruptions.md)): what mapped cleanly, what needed glue, and what could not be made uniform.

A warning about the main source. `packages/agents/docs/frameworks.md` was written as the research for the port: its
"Today" and "Before" sections describe v0.3.0, its `file:line` references are to commit `772682f` (its line 8), and
its "Target" sections are designs. Only its "As built" sections and the spike findings describe `6bee9fec`. This page
uses the framework READMEs (`packages/agents/src/<framework>/README.md`) and the code to say what was built, and the
research only for why.

The versions pinned at `6bee9fec` (`packages/agents/README.md:105-118`): `@anthropic-ai/sdk`; `@langchain/langgraph`
1.7.3 with `@langchain/core` 1.4.0; `@deepseek-ai/dsh-*` 0.2.2-rc.2; `@earendil-works/pi-durable`, `pi-ai`, `chord`
1.7.0 (`~1.7.0`: pi changes its API in minor releases); `@opencode/*` 2.2.7 with `effect` 4.1.0, pinned exactly, on
Node 24; `@restatedev/agentlib` 0.2.0 on `@restatedev/restate-sdk-gen` 1.18.2. Each framework was an optional peer
dependency, imported through its own subpath.

## What every integration did

An integration was a thin layer between its framework's agent loop and the turn, with five jobs, each failing in its
own way; the Python SDK found most of its bugs in jobs 3 and 5 (`packages/agents/docs/frameworks.md:14-26`):

| Job                                                                    | What goes wrong                                       |
| ---------------------------------------------------------------------- | ----------------------------------------------------- |
| 1. Translate messages: framework message ↔ stored item                 | a call is lost or misread after a reload              |
| 2. Store each step as it happens, from the framework's hooks           | a step is stored twice, or not at all, before a crash |
| 3. Resume: skip calls already made, don't ask again for a stored reply | a tool runs twice, or the model is asked again        |
| 4. Wrap tools: schema, argument validation, errors back to the model   | a wrong schema, or bad arguments crash the turn       |
| 5. Classify errors: refusal (424), retry, or terminal                  | a bad key retried forever, or a blip fails the turn   |

What the core gave an integration:

- **`Items<I>`** (job 1) and **`answerOnce(ctx, text, items, run, { window, budget, check, reminder, ownHistory,
  schemas })`** (`conversation.ts:1604-1617`), whose `run` gets the `Conversation`: `history()` is the model's input on
  the turn projection, `conversation.turn` the turn to write.
- **`Turn`**'s writes (`append`, `appendReply`, `askAgain`, `drop`, `carry`, `copyIn`, `steer`) and reads
  (`finalReply`, `openCalls`, `latestAsk`, `stored`, `steered`).
- **The tools of the layer** (`tool`, `call`, `send`, `workflow`, `signal`, `subagent`, `packages/agents/src/tools.ts`),
  which each framework turned into its own tool type: `run(args, { ctx, callId })` validated arguments with zod and
  returned text, a `TerminalError` became `Error: <message>` for the model, any other error failed the attempt
  (`tools.ts:142-167`). And `waitFor` for a framework's own durable wait.
- **The turn's signal** (`stopSignalOf`), **refusals** (`refusalOf`, `fromTool` to mark a framework tool's error so it
  is never taken for a refusal: `common.ts:644-682`), **steering** (`takeSteers`, or `inboxOf(ctx).listen` and
  `tookSteers` for a framework with its own inbox), and **keep-alive** (`keepAlive`, `keptAlive`: every model request
  in `ctx.working`, `common.ts:262-292`).
- **Publishing** was the `chat` turn's, not the integration's: `append`/`appendReply` made the after-commit hook
  themselves, a copying framework called `Turn.stepsCommitted()`; no integration published by hand.

Every agent took `model`, `system`, `tools` and `output`; pi and OpenCode took `workspace`. `system` was the whole
system prompt for Claude and LangGraph, and was added to the framework's own (which tells the model about its tools)
for pi, DeepSeek and OpenCode (`packages/agents/README.md:130-134`). A `model` was `provider/model-id`, else `MODEL`,
else the framework's default; a malformed or wrong-provider model failed at definition, a missing API key or unknown
model with a terminal 424 (`common.ts:64-137`; README "Models").

## The two ways to give the model its history (D4)

| Way                     | Frameworks                                         | Why                                                                                        |
| ----------------------- | -------------------------------------------------- | ------------------------------------------------------------------------------------------ |
| the turn projection     | Claude, LangGraph's built-in agent                 | they take a list of messages per request: the store is their state                         |
| framework-owned history | DeepSeek, pi, OpenCode, a LangGraph graph of yours | durable engines with their own stores, which cannot be handed a list of messages           |
| neither (journaled)     | agentlib                                           | on the classic Restate SDK: Restate's journal replays it; its conversation is in K/V state |

This was the one thing that could not be made uniform, and the layer papered over it at the edges: whatever the
model's history, the turn's row, its items (copies, for framework-owned history), its closing record, the views and
the companion were the same; and the closing note reached the framework as the start of the next prompt
([conversation.md](conversation.md#framework-owned-history)).

## Claude

The Anthropic SDK's tool runner (`client.beta.messages.toolRunner`): the tool-calling loop in the process, nothing
stored, the conversation in its params (`packages/agents/src/claude/README.md:1-15`). Code: `src/claude/index.ts`.

**Mapped cleanly.** An item is a `BetaMessageParam` as JSON. The runner's `messages` are `conversation.history()`, so
the turn projection fit directly. `prompt(text)` is a user message; `reply(text)` an assistant message; `results(calls)`
**one** user message with a `tool_result` per call (the API wants every result of a reply in the next message);
`read` takes user text, `tool_result`s, assistant text and `tool_use` calls; a `system` message and a server tool's
blocks (`server_tool_use` and its result, the MCP pair) say nothing, so they never leave an open call the API would
refuse a result for (`packages/agents/docs/frameworks.md:201-215`).

**Glue.**

- **Resume** (`claude/index.ts:199-266`): a stored final reply is the answer; else the open calls run again with
  their ids and their results are appended; then each reply is appended before its tools run, its results after.
- **The API refuses an empty text block**: an empty answer or message goes back as `(no answer)` (`NO_ANSWER`,
  `claude/index.ts:79-81, 110`; mutant `claude-empty-reply-sent`).
- **Stop reasons** (`claude/index.ts:256-320`): `pause_turn` stores the paused reply as a step and the model goes on
  from it (mutant `claude-paused-reply-ends-turn`); `max_tokens` and `refusal` end the turn with a terminal error ("Cut
  off" / "Declined" in the old research); `model_context_window_exceeded` is no answer (terminal).
- **The SDK's `ToolError`** is the tool's answer to the model, not a failure of the attempt (`claude/index.ts:151-163`).
  Before the port, Claude failed the attempt with it, and a bash command exiting non-zero was retried as long as
  Restate retried.
- **Steering** before the first request and after each round's results (`takeSteers`, `claude/index.ts:212, 230`);
  the runner is handed `history()` again after a take, never after a paused reply.
- **Structured output natively** where the model has structured outputs (`output_config.format`, `nativeOutput`), with
  the check kept for what the API does not hold the reply to.
- **Summaries** with the agent's own client and model (`summarizer`, `claude/index.ts:448-484`).

**Not uniform.** Earlier turns' tool calls leave the model's view by design (the window); Anthropic's prompt cache
breaks where a turn leaves the window (summaries limit it); thinking blocks must stay whole in the window's items
(`packages/agents/docs/frameworks.md:237-244`).

## LangGraph

`@langchain/langgraph`. Code: `src/langgraph/index.ts` (built-in agent), `graph.ts` (a graph of your own), `nodes.ts`,
`checkpointer.ts`, `errors.ts`, `keepalive.ts`.

### The built-in agent: on the turn projection

- **No checkpointer**: the store is its state (`packages/agents/src/langgraph/README.md:119-125`). An item is a
  LangChain `BaseMessage` (`dump`: `JSON.stringify(message.toDict())`; `load`: `mapStoredMessagesToChatMessages`).
- **The graph** (`langgraph/index.ts:166-267`): START goes to the tools node if the turn has open calls, else the
  model; the model node takes steered messages and appends its reply before it returns; the tools node runs a round's
  calls and appends the round's `ToolMessage`s in one write, so a crash during the tools runs the round's calls again,
  those that finished too, with the same ids. A stored final reply returns at once.
- **Errors**: `recursionLimit` 10 000 (`langgraph/index.ts:271`); LangGraph's errors a retry would meet again are
  terminal (`GraphRecursionError`, `InvalidUpdateError`, `EmptyInputError`: `errors.ts`, as the Python SDK's
  `_errors.py`). Before the port the limit was LangGraph's default 25, so about 12 tool rounds raised an error Restate
  retried with a fresh 25 steps; and an `InvalidUpdateError` was retried to the same update forever.
- A tool's error fails the attempt (the ToolNode would hand it to the model).

### A graph of your own: framework-owned history

`langgraph.agent({ graph })` (`graph.ts`, as the Python SDK's `_graph.py`; README "A graph of your own"):

- Its checkpoints are in the key's database (`SqlCheckpointSaver`, one thread per key, `durability: 'sync'`); between
  turns the thread keeps its latest checkpoint (`prune`).
- After each step, the AI and tool messages it added are copied into the conversation by their ids (a step's tool
  messages in one write); the conversation is a log, so a message the graph later removes or edits stays as copied.
- The run's prompt id is `prompt:<turn>` (`graph.ts:198`), and the saver stamps it on each checkpoint's metadata
  (`restate_prompt`, `graph.ts:121, 361`), because LangGraph's JavaScript loop does not merge `config.metadata` into a
  checkpoint (unlike Python's). Without it, a retried attempt started the run again (mutant `graph-run-unnamed`).
- A closed turn's closing record (its cut-off calls' results and the note) is the next run's input first.
- `interrupt()` waits for a Restate signal ([interruptions.md](interruptions.md#per-framework)); static breakpoints
  are refused.
- **Not uniform:** it takes no steered messages (its state is its own); `window`, `budget` and `summarize` do not
  reach its models; a step's side effects run again after a crash unless they are Restate's: hence the prebuilt nodes
  (`nodes.waitForSignal`, `nodes.workflow`, `nodes.call`, `nodes.send`, `nodes.subagent`), which join what they started
  by LangGraph's task id, and `langgraph.tools([...])`, which makes the layer's tools LangChain tools.

### The checkpointer

`SqlCheckpointSaver` (`checkpointer.ts`, schema `restate-agents.langgraph`; moved to the first-release tree's `@restatedev/ai`):
checkpoints, channel values by version, and pending writes in three tables; a step stores only the channels it changed.
Its queries match lists of rows, `(channel, version) IN (VALUES (?, ?), ...)` (the database refuses expressions more
than 100 deep: a graph of about 95 channels could not be read or pruned before; mutants `langgraph-values-or-chain`,
`langgraph-prune-or-chain`). `history: 'latest'` keeps the latest checkpoint and the ancestors a `DeltaChannel` is
rebuilt from (Python's `_kept`), without reading them back at each `put` (mutants `langgraph-delta-history-dropped`,
`langgraph-latest-reads-back`). A task's pending writes are stored in the transaction of the checkpoint that follows
them in the same macrotask, else alone at its end, and the `putWrites` promise resolves once stored (commits
`ffa7f2c6`, `fd410364`).

## DeepSeek Harness

`@deepseek-ai/dsh-*`. Code: `src/deepseek/index.ts`, `persistence.ts`, `barriers.ts`.

**Mapped cleanly.** The harness is event-sourced: a session is an append-only log of `{ type, seq, time, data }`
events, and persistence is a seam the integration implements (`SqlSessionPersistence`, tables
`restate_deepseek_sessions`, `restate_deepseek_events`, one session per key). It never replays: what changes per
attempt (event times, random message ids, tool call ids, a `request/header` per loop instance) breaks nothing
(`packages/agents/docs/frameworks.md:441-457`).

**Glue.**

- **Framework-owned history.** The harness keeps its log; `answerOnce` with `ownHistory` (`deepseek/index.ts:688`).
  An item is a dsh-llm `Message` with its harness seq (so the copy is idempotent). Each flush copies the running turn's
  new message events into the turn in the flush's own transaction (`persistence.copy`, `deepseek/index.ts:578`), then
  publishes (`flushed`, `deepseek/index.ts:592`). The harness's own copy of the prompt (`prompt:<id>`), `CONTINUE` and
  runtime context are not copied.
- **Once**: the harness user message for a prompt has the id `prompt:<id>`; asking again is `prompt:<id>:again`
  (`deepseek/index.ts:543`; mutant `deepseek-asks-the-prompt-again`).
- **Resume**: every attempt boots a fresh harness and resumes the session (`harness.agents.resume`,
  `deepseek/index.ts:559`); the harness closes an interrupted harness turn deterministically (outcome-unknown errors
  for started calls, per the old research), never continues it; for this invocation's own
  prompt the integration follows up `CONTINUE` ("Continue: your last turn was interrupted. Finish the request.",
  `deepseek/index.ts:189, 624`), a step of the same turn. The model then makes a cut-off call again under a **new id**,
  so Restate's tools and approvals rejoin by tool and input. Every resume costs a model request.
- **Dead turns**: never `CONTINUE` another invocation's prompt; `settle` closes the turn in the store; the next
  prompt's text starts with the closing note (`deepseek/index.ts:455`). The research proposed `agent.inject()` for the
  note (`packages/agents/docs/frameworks.md:478`); the code prefixes the prompt instead.
- **Fewer commits**: the harness's checkpoint policy flushes often; behind the barriers (`barriers.ts`,
  `guardModelRequests`) those flushes are soft, and the integration writes right before each model request, each
  tool body, each Restate effect and publish, after idle, on cancel and at the end (commit `95997e47`).
- **Compaction mounted**: `dsh-token-meter`, `dsh-compaction-tool-result-pruner` and `dsh-compaction-basic`, with a
  `compaction` option (`deepseek/index.ts:54-55, 153`). Before, the model's input grew until a request overflowed the
  window (mutant `deepseek-no-compaction`).
- **Stopped**: `agent.cancel({ kind: 'user' })` (the running tool gets an error, undispatched calls made-up results),
  the log written, then the turn closes `cancelled` (`cancelTurn`, `deepseek/index.ts:642-645`); after `abandon()` a
  failed attempt stores nothing more.
- **Approvals**: [interruptions.md](interruptions.md#per-framework).

**Not uniform.** The harness reads its whole log at every attempt, so a DeepSeek turn's reads are not bounded; a
cut-off call always comes back under a new id, so rejoining by input is essential; whether `abandon()` always wins
against a flush of a tool's error result was not verified (`packages/agents/docs/frameworks.md:485-488`). A harness
turn that failed with an overflow of the model's context is a terminal error, since a retry meets it again
(`deepseek/index.ts:216-220`); before the port it was retried forever.

## pi

pi-durable, pi-ai and chord. Code: `src/pi/index.ts`, `storage.ts`, `keepalive.ts`, `commits.ts`.

**Mapped cleanly.** pi-durable has its own storage over a SQL facade (`SqlKvDatabase`, tables `restate_pi_*`, its own
migrations in `restate_pi_durable_schema`), and each pi commit is one transaction of `ctx.db`. Its `requestId` dedups a
submission, so the prompt id fits job 3 directly (`packages/agents/src/pi/README.md:58-84`).

**Glue.**

- **Framework-owned history, pi-durable kept** (D5: the other way, the turn projection on pi-ai alone, would drop
  pi-durable's harness, coding tools, compaction and `withPi`). `answerOnce` with `ownHistory`
  (`pi/index.ts:685`). An item is a pi-ai `Message` with its entry id. Each pi commit's `onCommit` copies, in its
  transaction, the root conversation's `pi.assistant` and `pi.tool-result` entries after the turn's user entry and
  after the last copied (`pi/index.ts:625`); `afterCommit` publishes once a commit that copied a reply with tool calls,
  or results, is done (`pi/index.ts:634`), never from `afterResponse` (before pi's commit) and never as a tool starts
  (mutant `pi-tool-end-before-stored`).
- **Dead runs aborted before pi resumes them** (the spike of step 7): `Harness.open` loads live tasks and turns
  surviving `running` ones back to `pending` but dispatches nothing until asked; `Conversation.abort()` commits its
  abort marks first, so the dead run's tasks run their abort handlers, never their progress. The integration aborts
  the root conversation when it has a live input of another invocation (`harness.inspect`, `pi/index.ts:462-463`), as
  `withPi` opens, before any work (a prompt, a compaction, a wait); and, as a prompt starts, a live input of another of
  the invocation's prompts (`abortLeft`, `pi/index.ts:620`). Mutants `pi-dead-run-resumed`, `pi-aborts-its-own-run`.
- **The closing note** reaches pi as the start of the next prompt's input (`pi/index.ts:670`); no pi extension needed.
- **A pi run's end is its submission's**: `done` with its answer entry, or `unanswered` (cancellation, refusal,
  failure), which `answerOnce` closes. Asking again is a second submission, `<prompt id>:again`.
- **A provider's outage never ends the turn**: pi-durable gave up after 3 retries and settled the submission
  `unanswered`; the integration retries without limit (`retry`, `maxRetries` default `Infinity`, 2 s doubling, a
  minute apart at most, each retry committed with when it is due; `pi/index.ts:282-286`), a refusal never retried
  (mutant `pi-outage-ends-turn`). A pi tool that fails as a provider does is never taken for a refusal (mutant
  `pi-tool-error-refusal`).
- **Tools**: the layer's `tool()`s are `replay: 'safe'` (a crash runs them again with the same call id,
  `pi/index.ts:326`); pi's coding tools and users' `defineTool`s are not, and the model is told they were interrupted.
  `restartLimit: Infinity`, so Restate's retry policy decides (pi parks work after 5 crashes otherwise).
- **Steering** through pi's inbox ([interruptions.md](interruptions.md#what-each-framework-did-with-a-steered-message)).
- **`commits: 'effects'`**, opt-in: pi's commits between two effects share one held transaction, each a savepoint
  (README "One write for each effect"; [turns.md](turns.md#commits-per-turn-and-what-rides-them)).

**Not uniform.** The conversation is stored twice (pi's tables and the turn's items), and pi's tables grow without
bound; the views do not show pi's summaries and handoffs; `withPi` code that reads `entries()` sees pi's history, not
the store's (`packages/agents/docs/frameworks.md:627-632`).

## OpenCode

`@opencode/core`, `sdk`, `server`, `plugin`, embedded (no HTTP listener) on the workerd profile. Code:
`src/opencode/index.ts`, `db.ts`. The research is `packages/agents/docs/opencode.md`; its "As built" section is the
source here.

**History.** v0.3.0 ran OpenCode in a database of the key's own and finished dead turns (every boot resumes every
claimed turn with a synthetic "The server restarted while you were working. Continue …"). Step 8's spike found no
public call that ends a claimed turn (`session.interrupt` releases nothing in a process that does not run it), so
OpenCode left the package (D6). It came back once a dead turn could be closed in OpenCode's own store without the
model: OpenCode's resume budget, `SessionRestart.layer({ maxAttempts: 0 })`, in `OpenCode.create`'s overrides, which
writes a failed idle marker and releases the claim (commit `8e1ee517`).

**Glue, and why.**

- **Its own database** (`database(ctx.db, 'restate-agents.opencode')`, `opencode/index.ts:177`): OpenCode boots only on
  a database that is empty or its own, and runs its own migrations. `db.ts` boots it through
  `Database.configuredClient`, OpenCode's seam for an injected Effect `SqlClient`: each OpenCode transaction an SQL
  transaction, every statement refused once the attempt's fence closes.
- **Items are the integration's own** (`user`, `assistant` with text and tool calls, `results`), each copied with
  `from`, its OpenCode message id (and part id, for a result). OpenCode's messages are updated in place as they stream,
  against items appended once: an assistant message with tool calls is copied once its stream ended and no call still
  streams its input; one without, once OpenCode stored how its step ended (`finish`), never if the step failed or was
  cut off by the output limit (`length`, after which OpenCode asks the model to go on). A step a crash left without its
  end is never a reply, so such a retry resumes the turn and the model is asked again.
- **No shared transaction**: the copy follows each OpenCode commit in a `ctx.db` transaction of its own, idempotent by
  `from`, and catches up before each tool call, the answer and any close (`opencode/index.ts:20-26`). A crash only
  delays what followers see, never what the model gets.
- **Whose claim it is comes from `ctx.db`**: the last prompt submitted, recorded in `restate_agents_opencode` (one row,
  created inline: `opencode/index.ts:180, 629-637`) before its submit. A boot for that prompt resumes its turn
  (`maxAttempts: Infinity`, Restate's retry policy decides); a boot for any other closes it (`maxAttempts: 0`), and the
  sweep is awaited before anything is submitted. The integration never reads OpenCode's tables, whose layout changed
  between 2.0.32 and 2.2.6. Another prompt's input still in OpenCode's inbox (a prompt killed after OpenCode queued
  it, before its claim) is cancelled.
- **Dead turns: OpenCode first, then the copy, then the store** (`Items.settleOwn`, `opencode/index.ts:253-262`), the
  only order consistent across a crash between the two stores. The budget leaves OpenCode's history saying only that
  running calls were interrupted, so the next prompt starts with the note and the calls that did happen:
  `(Ended: … These calls did happen: …)` (`opencode/index.ts:645-653`).
- **Lazy boot**: an answered prompt's retry boots nothing, nor does one whose turn holds its final reply. A retry of
  the recorded prompt first boots a reader (`restart: 'none'`) and copies; if that brings the final reply, the boot that
  follows closes OpenCode's claim rather than resume it (`opencode/index.ts:1124-1147`). So every such retry boots
  twice.
- **Stopped**: copy, then `session.interrupt` (`opencode/index.ts:1188`), nothing copied after except the steered
  messages OpenCode placed as the turn stopped (they are the turn's); the turn closes cancelled whatever the interrupt
  does in an attempt whose fence closed.
- **A provider's outage**: OpenCode's `session.retry` hook (`retryPlugin`) with pi's backoff, never before the
  provider's `retry-after`; OpenCode's own schedule stops at 10 retries or its 4th timeout in a step, which the hook
  cannot extend, so an outage it would retry for the last time fails the attempt instead (not terminal), and the next
  attempt resumes the turn, retrying afresh.
- **A stalled turn** (neither running nor ended for 5 s, `STALLED_MS`, `opencode/index.ts:587-620`) fails the attempt;
  the retry's boot resumes it.
- **`clear`**: `Items.erase` (OpenCode's database, `opencode/index.ts:267`), then the store; not atomic.

**Alternatives weighed for closing OpenCode's dead turns** (`packages/agents/docs/opencode.md:412-423`):

| Approach                                                                | Verdict                                                                                                                                                                        |
| ----------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| A closer `SessionRestart` of the layer's own, through `overrides`       | Designed as the choice; after the spike an option of `db.ts` only (it buys little over the budget). Internal API: pinned exactly, a test per seam fails on an upgrade          |
| `SessionRestart.layer({ maxAttempts: 0 })` for another prompt's claim   | **Chosen.** Only an option of OpenCode's; loses which calls happened from OpenCode's history (the note says it); its error text is OpenCode's                                  |
| A plugin `context` hook that throws on the restart notice               | A backup: public API, but it runs after the synthetic "Continue" and stale tools settled, compaction or a title may call a model first, a throwing hook's outcome undocumented |
| Fork at the last answered message, then remove the dead session         | Public calls only, but not atomic, a new session id per dead turn, the event log restarts; until the remove, the next boot resumes the dead session                            |
| Export, edit, import under the same id (`/experimental/session/import`) | Would let OpenCode take the turn projection, but import is experimental, writes rows past the event log, and drops OpenCode's compaction                                       |
| SQL on OpenCode's tables                                                | No: the tables are projections of an event log, which would drift, and their layout changed in 2.2 (`session_part`)                                                            |
| `opencode serve` or ACP, which never run the sweep                      | No: claims stranded, no idle marker, and upstream treats it as a bug                                                                                                           |
| Wait for an upstream settle                                             | Propose it (a `session.settle`, or a per-boot filter of which sessions to resume), don't wait for it                                                                           |

**Not uniform, or left out.** Background work (subagent and question tools removed; background shell jobs refused)
until its recovery is mapped onto turns; a change of `model` for a key whose session exists (the session keeps its
model); three copies of each conversation (OpenCode's events, its messages, the turn's items); an event log that grows
without bound; a boot per attempt.

## agentlib

`@restatedev/agentlib` on `@restatedev/restate-sdk-gen`. Code: `src/agentlib/`. The one integration on the classic
Restate SDK, not in a session object, and not on the conversation of turns (`packages/agents/docs/frameworks.md:868-946`;
`src/agentlib/README.md`).

- **The object** is a virtual object of the SDK the session SDK pins (its `sdk` export), named as the agent; `chat` runs
  agentlib's `run` with `execute(ctx, …)` of the generator SDK. Restate journals each model call (a `run`), each tool's
  I/O, its calls and signals, and replays them after a crash, suspension or deployment: jobs 2 and 3 are Restate's own,
  and the integration stores nothing for them.
- **The conversation** is agentlib's `LazyStateConversation` in the object's K/V state: messages in chunks of 32
  (`t/<n>`), summary and count in `t/meta`, loaded since the summary at each turn's start; past 64 messages or 64 000
  characters, `compact` summarizes the earliest with the agent's model, keeping the latest 12 (`history` option). The
  messages as clients read them are one key each (`c/<id>`) with the cursor of their last change, beside `meta`. An
  invocation preloads `meta`, `taken` and `t/meta` alone, so `status` is not sent the conversation.
- **The same surface**: every agent's views, asking the same companion; `messages` reading the state; `sync` calling
  `messages` as an invocation of its own after the revision.
- **Tools**: the layer's tools carry what they do (`specOf`, `tools.ts:55-78`), and `toolsOf` makes agentlib's own,
  their calls journaled calls of the generator SDK (cancelled with the turn); `signal` the companion's `wait`; a
  `tool()`'s `run` a journaled `run` whose `ctx` has `key` and `request` alone (a `ctx.db` or `ctx.rpc` fails the
  turn). No call records and no idempotency keys: the journal makes each call once.
- **Endings**: a cancelled, refused or failed turn stores its message, the messages steered to it that it took, and a
  note (`Cancelled`, `Unanswered`, `Failed: …`), without its tool calls, whose results may be missing; **a killed turn
  is closed by the next message only** (`Ended`), not by the companion's `settle`: agentlib does not settle.
- **Models**: `openai/…` and `anthropic/…` on the AI SDK's providers, `retry: {}` so an outage fails the attempt and
  the object's retry policy retries; a 4xx or missing key is a 424. agentlib 0.1.0's `aiModel` asked for strict tools,
  which Anthropic refuses with bounded numbers; 0.2.0 leaves strict mode to the AI SDK.
- **Not uniform**: no `window`, `budget`, `summarize`, `schema` (no SQL database); a turn's journal holds the
  conversation it loaded.

## The reference: the Python SDK's agents

The Python SDK implemented the conversation of turns first (restatedev/sdk-python#296), and the layer ported it at
commit `434bb6f` of sdk-python: its `docs/agents/` (`turns.md`, `conversation.md`, `frameworks.md`, `learnings.md`,
`porting.md`, `testing.md`, `steps-retention.md`) and its code (`_conversation.py`, `_messages.py`, `_calls.py`,
`_turn.py`, `_signals.py`, `_object.py`, `_common.py`, `_tools.py`, `openai/_agent.py`, `langgraph/_agent.py`,
`langgraph/_graph.py`, `langgraph/_checkpointer.py`, and the tests `tests/agents_*.py`, `scripts/resurrect.py`)
(`packages/agents/docs/README.md:92-132`). The rule was "port the behaviour, not the idioms": an asyncio lock is a
promise chain, `Stop.guard` is a race with the turn's `AbortSignal`, per-attempt state is a `ScopeKey`. Shared exactly
(D2): the conversation's tables and schema steps, the call records' table, the companion's handler names and wire
shapes, the views' wire shapes, the constants' texts, and the defaults (`window` 1, `budget` 32 000).

Where the layer differed on purpose (`packages/agents/docs/README.md:138-154`, plus the code), per the layer's docs
and not re-checked against sdk-python:

- **Framework-owned history** as a way of its own: three of the layer's frameworks are durable engines; Python has it
  only for a LangGraph graph of your own (`graph=`).
- **`waitFor` can rejoin** (`rejoin`), which Python's `wait_for` never does: DeepSeek and OpenCode make a cut-off call
  again under a new id.
- **Snapshots not ported** (D3), their table created anyway.
- **A workflow's run is a call, not a send** (`runWorkflow`, `tools.ts:224-236`): stopping the turn cancels it;
  Python's `run_workflow` sends, and leaves the run going.
- **LangGraph's checkpointer keeps the name `restate-agents.langgraph`** (D11), not Python's
  `restate_agents.langgraph`.
- **A graph's run is stamped on its checkpoints by the saver**, and an interrupt's wait id adds the count of resumes,
  because JavaScript's LangGraph loop does not merge `config.metadata` and gives a node's interrupts one id.
- **Names**: `answerOnce`, `askAgain`, `stopSignalOf`, the `signal` tool (Python's `wait_for_signal`), `waitFor`.
- **One companion per agent**, `<agent>.prebuilt.restate`, in both SDKs since sdk-python#311; an agent and its
  companion are always the same code in the same deployment, so the companion never needed to speak to another SDK's
  agents.

## Where the old docs and the code at `6bee9fec` disagree

- `packages/agents/docs/frameworks.md` cites `file:line` at `772682f` (v0.3.0), not `6bee9fec`; its "Today" and
  "Before" sections describe v0.3.0. None of its line numbers are carried here.
- Its DeepSeek target (`docs/frameworks.md:475-478`) gives the closing note to the harness's next turn with
  `agent.inject()`; the code prefixes the next prompt's text with `(<note>)` (`deepseek/index.ts:455`), as pi and
  OpenCode do.
- Its steering section says a turn hears of steered messages "at a publish (a tool call's start and end)"
  (`docs/frameworks.md:92-93`); a tool call's start publishes nothing at `6bee9fec`
  ([interruptions.md](interruptions.md#where-the-old-docs-and-the-code-at-6bee9fec-disagree)).
