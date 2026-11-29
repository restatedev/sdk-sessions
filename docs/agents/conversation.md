# The standard conversation format

> **A design record, not documentation.** This describes `@restatedev/agents`, a layer that is no longer in this
> tree. Its code, docs and tests are in git at commit `6bee9fec`; every path below is at that commit. Nothing here is
> an API you can call today.

A bare file name (`conversation.ts`, `object.ts`) is under `packages/agents/src/` at `6bee9fec`; files of the
session SDK are named with their full path.

The first of the three things the layer standardized: one conversation format for every framework. Before it
(v0.3.0) each framework kept its own conversation in its own tables, and a log, `restate_agent_log`, was a copy of it
that clients read, rebuilt at every publish. The conversation of turns replaced all of that with one store, the same
for every framework and the same tables as the Python SDK's `restate.agents`
(`packages/agents/docs/conversation.md:7-13`).

The primary sources are `packages/agents/docs/conversation.md` and `packages/agents/docs/access-patterns.md`; the code
is `packages/agents/src/conversation.ts` (tables, `Conversation`, `Turn`, `answerOnce`, `settle`, `compact`),
`src/messages.ts` (the `messages` view) and `src/calls.ts` (the call records). What a turn is, in time, is in
[turns.md](turns.md).

## The model

- **A conversation is a key's database.** Each key of an agent (`alice` of `assistant`) had its own SQL database, and
  its conversation was the tables below in it. Nothing was shared with another key.
- **A conversation is a sequence of turns,** in the order their messages came. A turn is one prompt and what answers
  it: its **row** (the prompt; once it ended, its status, its answer and what it carries; the rows together are the
  _transcript_) and its **steps** (everything else it stored: the model's replies, tool calls and results, a message
  that asked again; a turn's steps are its _trajectory_).
- **Turns never overlap,** so at most one turn has no answer: the latest.
- **Every row belongs to one turn,** and only the latest turn, while it has no answer, is written.
- **The model's input is composed in one place,** `Conversation.history()` (the _turn projection_), unless the
  framework keeps its own history ([framework-owned history](#framework-owned-history)).
- **Clients read the turns as stored,** in two projections of the same rows: the full view (every step) and the
  summary view (each turn's message and answer), under the same message ids.

(`packages/agents/docs/conversation.md:19-42`.)

## The tables

One schema, `restate_agents.turns`, in every key's database. Its steps were the Python SDK's, in the same order, so
that a database's record of its schemas read the same in both SDKs: the session SDK's `Schema` counts steps by name
([sessions-seams.md](sessions-seams.md), seam 13). From `packages/agents/src/conversation.ts:88-133`:

```ts
export const SCHEMA = new Schema('restate_agents.turns', [
  `CREATE TABLE ${TURNS} (
    n INTEGER PRIMARY KEY,
    seq INTEGER NOT NULL,
    prompt TEXT NOT NULL UNIQUE,
    item TEXT NOT NULL,
    status TEXT,
    answer TEXT,
    agent TEXT,
    carried TEXT,
    answered_at INTEGER,
    answered_seq INTEGER,
    asked_at INTEGER
  )`,
  `CREATE INDEX ${TURNS}_seq ON ${TURNS} (seq)`,
  `CREATE INDEX ${TURNS}_answered_seq ON ${TURNS} (answered_seq)`,
  `CREATE TABLE ${STEPS} (
    n INTEGER PRIMARY KEY,
    turn INTEGER NOT NULL,
    seq INTEGER NOT NULL,
    item TEXT NOT NULL,
    reply INTEGER,
    agent TEXT
  )`,
  `CREATE INDEX ${STEPS}_seq ON ${STEPS} (seq)`,
  `CREATE TABLE ${START} (
    row INTEGER PRIMARY KEY CHECK (row = 0),
    n INTEGER NOT NULL,
    seq INTEGER NOT NULL,
    summary TEXT,
    summarized INTEGER
  )`,
  `CREATE TABLE ${SNAPSHOTS} (
    id INTEGER PRIMARY KEY,
    covers INTEGER NOT NULL,
    turn INTEGER,
    items TEXT NOT NULL
  )`,
  // Appended: a new table, which costs a view that applies it to its own session nothing.
  `CREATE TABLE ${STEERED} (
    n INTEGER PRIMARY KEY,
    turn INTEGER NOT NULL,
    id TEXT NOT NULL UNIQUE
  )`,
]);
```

`TURNS` is `restate_agent_turns`, `STEPS` `restate_agent_items`, `START` `restate_agent_conversation_start`,
`SNAPSHOTS` `restate_agent_snapshots`, `STEERED` `restate_agent_steers` (`conversation.ts:73-85`).

### Why each column is there

**`restate_agent_turns`**, one row per turn (the transcript):

| Column         | What, and why                                                                                                                                                                                                          |
| -------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `n`            | The turn's position: also the message id of its prompt. Turns and items share one sequence of positions, so a turn's steps are one range of the primary key: one range read, and dropping a reply is one range delete. |
| `seq`          | The change it was written at. Grows with every row written, so a client can ask what changed since a cursor.                                                                                                           |
| `prompt`       | The prompt id, `UNIQUE`: the invocation's id, or `<id>:2`, `<id>:3` for later prompts of one handler. Every attempt asks by it, so a retried attempt finds its turn (answered, or not yet) with one indexed read.      |
| `item`         | The prompt, as the framework's item.                                                                                                                                                                                   |
| `status`       | Null while the turn is answered; then `answered`, `cancelled`, `failed`, `refused` or `ended` (`conversation.ts:139`).                                                                                                 |
| `answer`       | The answer, or the note that closed the turn.                                                                                                                                                                          |
| `agent`        | The agent the conversation is with after this turn (after a handoff, say). No framework of the layer filled it.                                                                                                        |
| `carried`      | The framework's own state as of the turn's end, as text. No framework of the layer filled it (nothing calls `Turn.carry` in `src/`).                                                                                   |
| `answered_at`  | The position of the turn's answer message: its last message of the assistant, the id the full view shows the answer under.                                                                                             |
| `answered_seq` | The `seq` given as the turn was answered, for the summary view, which reads turn rows only.                                                                                                                            |
| `asked_at`     | When the row was stored, Unix milliseconds.                                                                                                                                                                            |

**`restate_agent_items`**, every other row (the trajectories): `n` (its position, after its turn's and before the
next turn's), `turn` (its turn's position), `seq`, `item` (the framework's item: a reply, a tool result...), `reply`
(the position of the reply it is part of, so that a reply of several items shows as one message and `drop` removes it
whole) and `agent` (the agent that gave the reply).

**`restate_agent_conversation_start`**, one row (`row = 0`), present only once `clear`, a summary or a dropped reply
wrote it: `n` (the first position, past what `clear` forgot), `seq` (the last seq given, so cursors never go back),
`summary` and `summarized` (the summary of the earliest turns, and the position it covers up to). With no row, the
conversation starts at position 0 with no summary.

**`restate_agent_snapshots`**: the Python SDK's snapshots, not ported (D3, `packages/agents/docs/plan.md:101`). The
table was created and never written, so that the schema's steps stayed Python's.

**`restate_agent_steers`**: the messages steered to a turn that it took ([interruptions.md](interruptions.md)): their
position, their turn's, and their steer id, unique, so a message is stored once in the conversation by whichever turn
took it, and the agent's `steered` handler finds it with one read of that index (`steerStored`,
`conversation.ts:1175`). It is the schema's last step, marked "Appended" in the code (`conversation.ts:126`); commit
`dabdd547` says steering followed the Python SDK's design "on the same tables and wire names". That the Python SDK's
schema has this step in the same position was not checked against sdk-python.

### Rules of the store

From `packages/agents/docs/conversation.md:135-189`, confirmed in `conversation.ts`:

- **Appends only,** one transaction per step. The exceptions: a reply at the end can be dropped to ask the model again
  (one range delete of items and steers, its `seq` kept in the start row: `Turn.drop`, `conversation.ts:819-851`); and
  a turn's end is one `UPDATE` of its row (`ANSWER`, `conversation.ts:1247`).
- **Held steps.** In `answerOnce`'s run, a step that holds no tool call nor result (the final reply, a message that
  asks again) was held in memory and written by the next write, in its transaction, so the final reply committed with
  the turn's answer (`Ledger.holdsBack`, `conversation.ts:494-498`; `Turn.#insert`, `conversation.ts:1058-1091`). What
  is held is written (`flushHeld`, `calls.ts:116-118`) before a publish, before each Restate call, send or wait of the
  library, and when the attempt fails with an error in process; a crash loses it, and the retry makes it again.
- **A write and what the conversation keeps of it go together.** `Ledger.write` (`conversation.ts:462-491`) took the
  next position and `seq` inside the transaction, so that a framework's copy committing while a write waits for the
  database takes positions after it, in commit order. A commit is stored once handed to Restate: a wait for the
  acknowledgement that fails afterwards still runs the bookkeeping, then throws; only a commit the engine rolled back
  changes nothing (`rolledBack`, `conversation.ts:517-518`). A close waits for a write under way, so it closes the
  calls that write made and never gives a stored result again.
- **Each item is the framework's own,** stored and loaded by the framework (`Items.dump`, `Items.load`), read by the
  core only through `Items.read`. So one object's conversation is one framework's: `answerOnce` refused items other
  than the `messages` view's (D7; `conversation.ts:1619-1624`). A row the framework cannot load fails the turn or the
  view with a terminal error (`loadItem`, `conversation.ts:1102`): a retry would read the same row. Each framework's
  `load` checked the row's shape, since a JSON parse alone takes any row (mutants `claude-loads-any-row`,
  `pi-loads-any-row`, `deepseek-loads-any-row` in `packages/agents/docs/testing.md:114-116`).
- **One writer.** Writes go one after another through a lock per conversation (`Ledger.lock`), so parallel tool
  calls each get positions of their own, and every write checks that its turn is the latest, without an answer, not
  fenced, and that the conversation is not sealed (`Turn.#checkWritable`, `conversation.ts:1026-1032`).
- **Every turn ends with an assistant message:** its last reply (no tool calls, no call or result after it), the
  note that closed it, or else its answer stored as a reply, from the agent the turn is with. That message's position
  is `answered_at`. Only an empty answer gets no message (`Turn.answered`, `conversation.ts:862-899`).

## What a message is: items, and what they say

A framework's item type `I` was opaque to the core. A framework gave its `Items<I>` (`conversation.ts:166-203`):

```ts
export interface Items<I> {
  dump(item: I): string;
  load(stored: string): I;
  prompt(text: string): I;
  reply(text: string, agent?: string): I;
  results(results: [Call, string][]): I[];
  read(item: I): Parsed;
  summary?(text: string): I[];
  steered?(text: string, steerId: string): I;
  settleOwn?(ctx: restate.SessionContext, turn: Turn<I>, status: Status): Promise<void>;
  erase?(ctx: restate.SessionContext): Promise<void>;
}
```

- `prompt`, `reply` and `results` made items the core needed to write itself: a closing note, an answer stored as a
  reply, the results that close cut-off calls. `results` gave each call its result as text.
- `read` returned a `Parsed` (`conversation.ts:159-164`): `said` (`['user' | 'assistant', text]`, for a message),
  `calls` (`{ id, name, input }`) and `results` (`{ id, output, error? }`). A result is an error if `error`, or if its
  output starts with `Error: ` (`failed`, `conversation.ts:156`).
- `summary` gave the summary in the framework's own form; by default a user's message, `SUMMARY` + the text
  (`'A summary of our conversation so far:\n\n'`), and an assistant's `'Understood.'` (`conversation.ts:206-210`).
- `steered` made the item of a steered message (LangGraph's has the id `steer:<id>`); by default a prompt's item
  (`conversation.ts:212-214`).
- `settleOwn` and `erase` were for a framework with a store of its own copied after the fact (OpenCode): bring that
  store to the turn's end and copy before a close; empty it on `clear` (`conversation.ts:191-202`).

So the **kinds of message** the core knew were: a message of the user (a prompt, a message that asked again, a steered
message), a message of the assistant (a reply, which may also carry tool calls), a tool call, and a tool result; any
other item (a reasoning item, a system message, a server tool's blocks) `said` nothing and was carried as it was.

In memory, each row was an `Entry<I>` (`conversation.ts:217-251`): its position, item, and, as they apply, the
prompt id, the answer, the reply it belongs to, the agent, its parsed form, its turn, carried state, status,
`answeredAt`, `answeredSeq`, `askedAt`, its steer id, and, on a prompt of the transcript, the steered messages its turn
took.

## A worked example

Four messages to one key, `window: 1`, on the tests' made-up framework (`packages/agents/test/fakes/items.ts`). This
is `packages/agents/docs/conversation.md:238-333`, invocation ids shortened:

1. **A** ("What's the weather in Lisbon?"): the model calls `weather`, gets the result, answers.
2. **B** ("Reply in JSON"): the first reply is prose, so the turn's check asks again within the turn.
3. **C** ("Book a table for 8pm"): the model calls `book`, and the invocation dies before the call returns.
4. **D** ("Hello?"): before its prompt, D finds C without an answer, and closes it.

`restate_agent_turns`:

| n   | seq | prompt  | item                                | status   | answer                                                          | answered_at | answered_seq |
| --- | --- | ------- | ----------------------------------- | -------- | --------------------------------------------------------------- | ----------- | ------------ |
| 0   | 1   | `inv_A` | user: What's the weather in Lisbon? | answered | Sunny and 24°C in Lisbon.                                       | 3           | 5            |
| 4   | 6   | `inv_B` | user: Reply in JSON                 | answered | `{"weather": "sunny"}`                                          | 7           | 10           |
| 8   | 11  | `inv_C` | user: Book a table for 8pm          | ended    | Ended: the turn ended before it finished, and was not answered. | 11          | 15           |
| 12  | 16  | `inv_D` | user: Hello?                        | answered | Hello! The table wasn't booked: shall I try again?              | 13          | 18           |

`restate_agent_items`:

| n   | turn | seq | item                                                          | reply | Written by                      |
| --- | ---- | --- | ------------------------------------------------------------- | ----- | ------------------------------- |
| 1   | 0    | 2   | assistant: call `c1` `weather(city="Lisbon")`                 | 1     | A's run                         |
| 2   | 0    | 3   | result `c1`: sunny, 24°C                                      |       | A's run                         |
| 3   | 0    | 4   | assistant: Sunny and 24°C in Lisbon.                          | 3     | A's run                         |
| 5   | 4    | 7   | assistant: Sure: sunny.                                       | 5     | B's run                         |
| 6   | 4    | 8   | user: Reply again, with JSON only.                            |       | B's check (`askAgain`)          |
| 7   | 4    | 9   | assistant: `{"weather": "sunny"}`                             | 7     | B's run, again                  |
| 9   | 8    | 12  | assistant: call `c2` `book(place="Taberna", at="20:00")`      | 9     | C's run                         |
| 10  | 8    | 13  | result `c2`: Ended: …                                         |       | D, closing C                    |
| 11  | 8    | 14  | assistant: Ended: …                                           |       | D, closing C                    |
| 13  | 12   | 17  | assistant: Hello! The table wasn't booked: shall I try again? | 13    | D's answer, stored as its reply |

What it shows: positions interleave, each turn one range; `seq` follows writes, not positions (C's closing rows were
written by D before D's own row); every turn ends with an assistant message at `answered_at`; a dead turn is closed,
not finished (its open call got the note as its result); asking again is a step, not a turn.

The `messages` view, `view: "summary"`: each turn's message and answer, under the full view's ids.

| id  | role      | text                                               |
| --- | --------- | -------------------------------------------------- |
| 0   | user      | What's the weather in Lisbon?                      |
| 3   | assistant | Sunny and 24°C in Lisbon.                          |
| 4   | user      | Reply in JSON                                      |
| 7   | assistant | `{"weather": "sunny"}`                             |
| 8   | user      | Book a table for 8pm                               |
| 11  | assistant | Ended: …                                           |
| 12  | user      | Hello?                                             |
| 13  | assistant | Hello! The table wasn't booked: shall I try again? |

`view: "full"` (the default) shows every step: id 1 is the tool call `c1` with its output (the result at position 2 is
folded into its call, so 2 is no message of its own), then 3; B's 5, 6 and 7; C's 9 (`c2`, with the closing note as
its output) and 11; D's 12 and 13.

What D's model got (`history()`, `window: 1`):

| Item                                 | From                                             |
| ------------------------------------ | ------------------------------------------------ |
| user: What's the weather in Lisbon?  | A, before the window: its prompt…                |
| assistant: Sunny and 24°C in Lisbon. | …and its answer, without its tool call           |
| user: Reply in JSON                  | B, the latest turn its framework answered: whole |
| assistant: Sure: sunny.              |                                                  |
| user: Reply again, with JSON only.   |                                                  |
| assistant: `{"weather": "sunny"}`    |                                                  |
| user: Book a table for 8pm           | C, ended: whole, whatever the window             |
| assistant: call `c2` `book(...)`     |                                                  |
| result `c2`: Ended: …                |                                                  |
| assistant: Ended: …                  |                                                  |
| user: Hello?                         | D, the turn being answered                       |

The window is, from the latest turn back, every turn its framework didn't answer (D, being answered, and C, ended),
then the latest `window` turns it answered (B). A is before the window: the model sees its prompt and answer only,
within the budget.

## Which turns a turn loads

A turn read what it needed, not the whole conversation (`packages/agents/docs/conversation.md:335-366`;
`Conversation.load`, `transcriptOf`, `windowStart` in `conversation.ts`):

1. The start row, and the last position and `seq` given (`lastOf`, `conversation.ts:286`: one scalar subquery per
   table, each reading the end of its b-tree; see [lessons.md](lessons.md)).
2. The transcript, from the latest turn back, 64 rows at a time (`PAGE`, `conversation.ts:1095`), until it held the
   window and the earlier turns the budget holds, or the summary's end.
3. The trajectories of the window's turns: one range read from the first window turn's position on.

The **window**, from the latest turn back: every turn its framework did not answer (the one being answered, only ever
the latest, and any another invocation ended, whose carried state is a guess, so the next turn must read what
happened from their rows); then the latest `window` turns their framework answered. Once the window holds its
`window` answered turns, the walk stops: an ended turn before them is not in it.

| Turns, oldest first             | `window` | Loaded whole                                           |
| ------------------------------- | -------- | ------------------------------------------------------ |
| a, b, _being answered_          | 1        | b, _being answered_                                    |
| a, b, _being answered_          | 0        | _being answered_                                       |
| a, _ended_, _being answered_    | 0        | _ended_, _being answered_                              |
| a, _ended_, c, _being answered_ | 1        | c, _being answered_ (c carried on from the ended turn) |

`window` was an agent option (default `WINDOW = 1`: the previous turn's tool calls stay in view for a follow-up), or
`'all'` (`packages/agents/src/common.ts:195-199`). A retried attempt of an answered turn read only its answer, by the
prompt's unique id (`answerIn`, `conversation.ts:315`).

## What the model sees

`Conversation.history()` (`conversation.ts:1475`), in order:

1. The summary of the earliest turns, if any (`summaryItems`).
2. The turns before the window, as their prompt, the messages steered to them, and their answer
   (`Items.reply(answer, agent)`): the latest of them that the agent's `budget` holds. `BUDGET` was 32 000 tokens,
   counted as 4 characters each (`common.ts:201-202`; `turnSize`, `conversation.ts:261-263`, counts the prompt, the
   steered messages and the answer).
3. The window's turns, whole.

The turn's `reminder` (structured output's request for JSON, below) was added to the prompt here and never stored
(`Turn.reminder`, `conversation.ts:558-564`).

The contract for every integration on the turn projection: **earlier turns reach the model only from their rows.** A
framework must never depend on an earlier turn's steps outside the window; what it needs from them, it carries
(`agent`, `carried`). Claude and LangGraph's built-in agent were on the turn projection. Before it, both sent the
whole conversation every turn, and a long Claude conversation ended in a 400 taken for a refusal, so every later
message failed with 424 until `clear` (`packages/agents/docs/conversation.md:390-393`).

`Conversation.knowsResult(id)` (`conversation.ts:1408`) told a framework whether the model had already been given a
tool call's result, across the loaded turns. (The old doc also lists a `newResults(items)`,
`packages/agents/docs/turns.md:633`; no such method exists in `src/` at `6bee9fec`.)

## Summaries

From `packages/agents/docs/conversation.md:395-439` and `compact` (`conversation.ts:1782-1799`):

- **When.** Once a turn was answered, if the turns before the next turn's window outgrew the budget and the agent had a
  `summarize`, `answerOnce` sent the agent `compact`, a private exclusive handler, with the idempotency key
  `<prompt id>:compact` (`conversation.ts:1664-1668`). It ran before the key's next message.
- **What.** The turns before the next window, but the latest that half the budget holds, which stay as they are, with
  the summary before them. Turns stayed stored; `messages` showed them as before.
- **The request.** `SUMMARIZE` (`common.ts:208-209`: "Summarize the conversation below, for the assistant who carries
  it on: keep the facts, names, numbers, decisions, the user's preferences, and what is still open. Answer with the
  summary only."), then the earlier summary, then each turn as `User: <prompt>`, its steered messages as `User:` lines,
  and `Assistant: <answer>` (`transcribed`, `conversation.ts:1765-1773`).
- **Who.** The agent's `summarize(ctx, request)`; Claude and LangGraph gave one with their own model. An agent
  without one only trimmed the earliest turns. `summarize` without the conversation of turns was refused at definition
  (`packages/agents/src/object.ts:412-417`).
- **Failure.** Logged, and tried again after the next turn; the turn's answer was already returned. A
  `CancelledError` is rethrown.
- `compact` left a turn without an answer alone; the next message closed it first.
- Within a turn, a framework's own compaction (Anthropic's server-side compaction, say) still applied: it is the
  turn's items.
- The summary was stored in the start row (`restart(ctx.db, { ...start, summary, summarized })`).

## Framework-owned history

Three frameworks were durable engines with their own stores that cannot be handed a list of messages as history:
pi (pi-durable's entries), the DeepSeek Harness (its event log) and OpenCode (its own database). Their turns were
stored as every framework's, but the model's history was the framework's (D4, `packages/agents/docs/plan.md:102`;
`packages/agents/docs/conversation.md:441-495`):

- **The turn's row is the store's.** `answerOnce` answered the prompt once by its id and stored the prompt and the
  answer, as for any framework; retries, refusals, stops and failures ended the turn the same way.
- **Only the latest turns are read** (`answerOnce`'s `ownHistory`, `conversation.ts:1625-1630`): window and budget 0,
  so a prompt reads the turn it answers and the one before it, whose end the model is told of. `summarize` is not for
  it.
- **The turn's items are copies.** The run copied each message the framework stored (replies, tool calls, results)
  into the turn (`Turn.copyIn`, `conversation.ts:983-1019`), in the same transaction as the framework's own write
  (pi's commit, DeepSeek's flush), so a crash copies nothing twice and loses nothing copied. OpenCode's database is
  another SQL session with no shared transaction: its copy followed each OpenCode commit in a transaction of its own,
  idempotent by OpenCode's message and part ids, and caught up before each tool call, the answer and any close
  (`packages/agents/src/opencode/index.ts:20-23`; `Items.settleOwn`).
- **What the framework says to itself is not the conversation.** Its own loop messages (DeepSeek's `CONTINUE`,
  runtime context, OpenCode's "Continue" after a restart) were not copied, or were items whose `read` says nothing; the
  framework's own copy of the prompt was not copied (the row is the prompt).
- **The model's input is the framework's**: `history()`, `window`, `budget` and summaries did not apply; pi and
  OpenCode compacted on their own, DeepSeek with `dsh-compaction-basic` mounted.
- **Closing reaches the framework.** A closed turn got its closing record in the store, and the framework's next model
  request had to see how it ended: the closing note started the next prompt's text, `(<note>)\n\n` then the prompt,
  while the views show the prompt as asked (`deepseek/index.ts:455`, `pi/index.ts:670`, `opencode/index.ts:645-653`;
  OpenCode's ended note also lists the calls that did happen).
- **A dead turn is not resumed by the framework**: before it resumes anything, a dead turn's run is aborted (pi), not
  continued (DeepSeek), or closed in the framework's store (OpenCode's resume budget), then copied, then closed in the
  store.
- **The window still loads** (bounded), so `answerOnce` can close a turn left without an answer.
- **The views read the store**, never the framework's tables.

The precedent was the Python SDK's LangGraph graph of your own (`langgraph.agent(graph=...)`): the graph keeps its
state in its checkpointer, its turns hold copies of the messages after the run's input, matched by id. The layer's
LangGraph graph of your own did the same ([frameworks.md](frameworks.md)).

## What a turn carries

The agent and the framework's state were stored with the turn's answer in one update, also when the turn was closed
(`Turn.answered`, `Turn.close`): the agent (the one the conversation is with, else the turn's latest reply's, else the
previous turn's: `#agent`, `conversation.ts:902-905`) and the state (else the previous turn's). The next turn resumed
with them when its window held none of their source. No framework of the layer needed either: the columns were there
for one that does (a Claude server tool's container id, say) and for the Python SDK's layout.

## Tool calls, once: the call records

A tool call's idempotency key was `<invocation>:<call id>`. The tools built on Restate (`call`, `send`, `workflow`,
`subagent`, `signal`) and a framework's own waits (`waitFor`) recorded each Restate call they made, so that it was
made once however often the tool call ran (`packages/agents/src/calls.ts:1-40`). The record was one row of
`restate_agent_calls`, schema `restate-agents.calls` (the Python SDK's too), holding the calls of the key's latest
invocation as JSON; the next invocation's first call replaced it (`calls.ts:75-81`):

| Field            | What                                                                                       |
| ---------------- | ------------------------------------------------------------------------------------------ |
| `tool`           | what the call is: the tool and its target (`signal/approval`, `orders/status`)             |
| `input`          | the call's input, JSON with sorted keys (`canonical`, `calls.ts:190-198`)                  |
| `ids`            | the tool call ids it was made under; the first is its own and gives the idempotency key    |
| `attempt`        | the attempt that last made it (a random id per attempt)                                    |
| `done`, `failed` | whether the Restate call returned, and the terminal error it returned (`Error: <message>`) |
| `approval`       | the call is an approval its tool call waited for (`waitFor(..., { approval: true })`)      |
| `prompt`         | the prompt whose turn made it (`answerOnce`'s)                                             |

- **Matching** (`callOf`, `calls.ts:228-278`): by id **and** tool (one tool call may make two calls: an approval, then
  its own), within the prompt being answered (`forPrompt`, `calls.ts:210-219`); if none and `rejoin`, the call another
  attempt made with the same tool and input (a framework that makes a cut-off call again under a new id gets the same
  Restate call). Restate's own tools rejoin; a framework's own wait does not, unless it asks (DeepSeek and OpenCode
  approvals do).
- **A workflow's `run`** was called without an idempotency key and waited for by the call's invocation id
  (`runWorkflow`, `tools.ts:237-240`): Restate runs it once per workflow id and refuses a second call whatever its key,
  but the refused call's invocation id is the run's.
- **Writing.** A new record committed before its call was made, by a transaction under way or one of its own, and
  that commit also carried what was pending (`store`, `calls.ts:139-143`). That a call answered rode the commit that
  stored its result, urgently (written alone at the end of the macrotask if no commit was under way); that a record
  was forgotten rode the next commit (`ride`, `calls.ts:152-155`; the session SDK's riders,
  [sessions-seams.md](sessions-seams.md) seam 8).
- **Forgetting** (`settleCalls`, `calls.ts:289-295`): after each commit of the turn's steps, before each tool call and
  at the turn's end, a record whose call returned was forgotten once the turn had its result under the latest id it
  was made with (`Turn.stored`, `conversation.ts:688-691`): a success, or the very error the call returned. Another
  error (one the framework made up for a cut-off call) did not count.
- **Closing a turn** gave each open call a result (`cutOffResult`, `common.ts:190-193`): the error its Restate call
  returned, or `RETURNED_UNRECORDED` if it returned ("Done, but the turn was stopped before this call's result was
  recorded: it did happen, so check its effect before doing it again."), or else the closing note. An approval
  returning is not the call (`outcomes` leaves approvals out, `calls.ts:308-327`). `settle` read the dead invocation's
  records while the key's next invocation had not replaced them.

## How each framework's messages mapped to the store

The detail is in [frameworks.md](frameworks.md); in short (`packages/agents/docs/frameworks.md:97-106`, corrected to
the code):

|                     | Claude                         | LangGraph (built-in agent) | DeepSeek Harness                          | pi                                 | OpenCode                                                                  | agentlib                           |
| ------------------- | ------------------------------ | -------------------------- | ----------------------------------------- | ---------------------------------- | ------------------------------------------------------------------------- | ---------------------------------- |
| An item             | a `BetaMessageParam`           | a LangChain `BaseMessage`  | a dsh-llm `Message`, with its harness seq | a pi-ai `Message`, with entry id   | the integration's own (`user`, `assistant`, `results`), with OpenCode ids | none: not on the store             |
| The model's history | turn projection                | turn projection            | its own (event log)                       | its own (pi-durable's entries)     | its own (its database)                                                    | agentlib's `LazyStateConversation` |
| Steps stored from   | the run loop, before tools run | the graph's nodes          | each flush, in its transaction            | each pi commit, in its transaction | each OpenCode commit, copied after it                                     | Restate's journal                  |

A LangGraph graph of your own was framework-owned history too: its checkpoints in the key's database, the messages
after the run's input copied by id. agentlib was the one integration not on the conversation of turns at all: its
conversation was in the object's key/value state ([frameworks.md](frameworks.md#agentlib)).

## Structured output

With `output` (a zod object), an agent answered with data: its reply was its answer as JSON of the schema, and `chat`
answered with the parsed value (`packages/agents/src/output.ts:1-16`; `packages/agents/README.md:575-601`):

- **Asked natively** where possible: Claude's structured outputs (`output_config.format` on every request of the run,
  via the SDK's `betaZodOutputFormat`; `nativeOutput` overrides), with nothing in the system prompt or the prompt.
- **Otherwise asked in the prompt**: the system prompt asks for it with the schema, and a `reminder` is added after
  each prompt for the model. The reminder is never stored: `messages` shows the prompt as asked (mutant
  `reminder-stored`).
- **Checked either way** (`answerOnce`'s `check`, `common.ts:211-218`): JSON in a code fence, or after a sentence, is
  taken. A reply that does not fit is answered with what is wrong, once, as a step of the turn (`Turn.askAgain`:
  "Your reply is not the answer asked for: … Reply again, with the JSON only."), and the turn's answer is the reply to
  that (D9). A second reply that does not fit fails the turn, terminal, closed `failed` (`check(answer, last)` throws).
  A retried attempt that finds the ask stored does not ask again (`conversation.ts:1697-1708`).
- Before the port, `output` asked again with a second prompt (`<id>:2`), which would have been a second turn.

## The `messages` view and what a client reads

`page(db, items, request)` in `packages/agents/src/messages.ts`, as the Python SDK's `_messages.py`:

- **A message** (`ChatMessage`, `common.ts:713-728`) is `{ id, role: 'user' | 'assistant', parts }`, each part text
  or a tool call `{ type: 'tool', id, name, input, output?, error? }`. Its id is the position of the row that starts
  it; a tool result is folded into its call's message (so ids have gaps), and `error: true` marks an output that is
  the tool's error.
- **Its `seq`** is the latest of its rows'. A message changes when a row is added to it, so a client following from a
  cursor gets it again, under the same id (`messages.ts:1-20`).
- **Rendering** reads both tables from a turn's position on: a turn's prompt always starts a message and its
  trajectory only adds to messages of its own turn, so a page reads only the rows it needs (`messages.ts:12-16`).
- **The request** (`MessagesRequest`, `common.ts:735-748`): `view` (`full`, the default, or `summary`), `limit`
  (default 50; `limit: 0` gives none, mutant `limit-zero-reads-all`), `before` (older messages), `cursor` (what
  changed since). **The page** (`Messages`, `common.ts:755-766`): `messages`, `more`, `cursor`, and `first`, the id of
  the first message once the conversation was cleared.
- **The summary view** reads the turn rows only: the prompt at `n`/`seq`, the answer at
  `answered_at`/`answered_seq`, and the messages steered to the turn, under their full-view ids.
- **Wire compatibility.** The wire format of `messages` and `sync` stayed v0.3.0's, with `view` added; message ids
  became positions (with gaps), which a client keeping messages by id does not notice
  (`packages/agents/docs/turns.md:717-721`).

Clients reached it through Restate's ingress (`/assistant/alice/messages`), through `sync` (the revision, `status`,
and the messages since a cursor, in one request; see [turns.md](turns.md#what-a-client-sees)), and through
`@restatedev/agents/client` (`follow`, a loop of `sync`s; `asText(message)`; the handler types), which imported
Restate's client and nothing of the agent's code, so a web app bundles it (`packages/agents/src/client.ts:1-14`).

## The schemas and the database

- **Each library has its own schema**, a name and a list of steps, applied by `SCHEMA.ensure(ctx.db)` wherever its
  tables are used, recorded per schema name as a count of steps. `answerOnce` applied the conversation's, the call
  records' and a framework's (`schemas`) with `ensureSchemas` in one transaction, so a key's first turn made one commit
  for them (`conversation.ts:1632-1635`). A view applied missing steps in its own session, which it discarded, so a
  key never written read as empty tables.
- **Names:** `restate_agents.turns` (the Python SDK's name), `restate-agents.calls` (the Python SDK's too),
  `restate-agents.langgraph` (kept against Python's `restate_agents.langgraph`, D11, because its tables are a
  framework's and a rename would break v0.3.0 databases), `restate-agents.deepseek`. In the first-release tree the adapters
  record `restate-ai.langgraph` and `restate-ai.deepseek` ([sessions-seams.md](sessions-seams.md)).
- **Steps never change**; a change is a step of its own. The port itself was the exception (D1): it started new
  databases, with no migration from v0.3.0, whose tables were left unused.
- **`clear`** (the private `erase`, `packages/agents/src/object.ts:221-236`) ensured the schema and read where the next
  conversation starts (`nextStart`: past the last position and `seq`) before it emptied the database (`reset`), then
  wrote the start row (`restart`) in the same transaction; a framework's own database first (`Items.erase`), since the
  conversation's rows say what is left. Message ids and cursors carried on.
- **The database** is the session object's SQL engine (sdk-shared-core's, the same for the Python SDK). It refuses an
  expression more than 100 deep: match many pairs with a list of rows, `(channel, version) IN (VALUES (?, ?), ...)`,
  never with an `OR` of each (`packages/agents/docs/conversation.md:598-602`).

## Access patterns: what made it cheap on a key-value store

The key's database is stored in Restate's state (head, tail entries, manifest, packs). These rules, from
`packages/agents/docs/access-patterns.md` (measured with `packages/agents/scripts/access-patterns.ts`, a port of the
Python SDK's script; the figures are left out here on purpose), are what kept a turn's cost bounded:

- **A turn reads a bounded part of the conversation**, however long it grows: the start row, the transcript the budget
  holds (64 rows a page, from the latest back) and the window's steps in one range read. A retried attempt of an
  answered turn reads only its answer, by the prompt's unique index.
- **Positions as primary keys** make a turn's steps one range, and a reply's drop one range delete.
- **Maxima from the ends of the b-trees.** `lastOf` asks for each table's last position and `seq` in a scalar
  subquery of its own, which reads the end of its b-tree; a `SELECT` of several aggregates scans the table, which in a
  new process reads the whole database. The fix (`2bd66aa`) made the cold turn's reads stop growing with the
  conversation; its test counts the pack parts `lastOf` reads (`packages/agents/test/conversation.test.ts`, "the last
  position and seq are read from the ends of the tables, without a scan"), and the mutant `lastof-scans` brings the
  scan back.
- **Few commits per turn.** Each commit is a tail entry and the head written to Restate, and a sync. A turn committed
  its prompt, the reply with tool calls, the tools' results and the answer (the final reply held and written with the
  answer); a key's first turn applied its schemas in one commit.
- **A warm turn reads only the head** of the key's stored database, beyond what its process caches; a cold turn reads
  its open (head, manifest, each tail entry since the last
  checkpoint) and the pack parts its SQL touches, of which the transcript's page dominates because turn rows are
  spread among their steps in the file.
- **A follower pays an open at every call**: a view never reuses the process's state of the key. Hence `sync` reads
  once per revision, not per poll.
- **Steering costs nothing unsteered**: a turn nobody steers made no call more ([interruptions.md](interruptions.md)).
- Not covered by the measurements: the companion, the call records, and whether a real server sends a key's whole
  state with each invocation (`packages/agents/docs/access-patterns.md:37-39`).

## Where the old docs and the code at `6bee9fec` disagree

- `packages/agents/docs/conversation.md:466-468` says OpenCode's copy catches up "before each publish, the answer and
  any close"; the code catches up before each tool call, the answer and any close
  (`packages/agents/src/opencode/index.ts:20-23`), as `docs/frameworks.md:734-735` says.
- `packages/agents/docs/turns.md:633` lists `newResults(items)` on `Conversation`; it is not in `src/` at `6bee9fec`.
- `packages/agents/docs/conversation.md:219-227` ("Around the conversation") leaves out OpenCode's
  `restate_agents_opencode` table in `ctx.db` (`opencode/index.ts:180, 629`) and its own database
  `restate-agents.opencode` (`opencode/index.ts:177`).
