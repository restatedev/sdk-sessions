# The agents layer: a design record

> **A design record, not documentation.** This directory describes `@restatedev/agents`, a high-level agents layer
> that was removed from this repository before its first release. Its code, docs and tests are in git at commit
> `6bee9fec` (on `main`); every path in these pages is at that commit unless it says otherwise. Nothing here is an API
> you can call today. It is written for whoever rebuilds the layer as a separate package.

A bare file name (`conversation.ts`, `object.ts`) is under `packages/agents/src/` at `6bee9fec`; files of the
session SDK are named with their full path. "The first-release tree" is the tree these pages were written in:
`@restatedev/sessions` and `@restatedev/ai`, without the layer.

## What the layer was

`@restatedev/agents` ran an AI agent as a Restate session object: each key of the agent (a user, a thread) was one
conversation, in that key's own SQL database, answered one message at a time, through crashes, restarts and a person
who takes a day to approve, with each message answered once and each tool call made once
(`packages/agents/README.md:1-8`). It covered six frameworks behind one surface: pi (pi-durable), LangGraph, Claude
(the Anthropic SDK's tool runner), the DeepSeek Harness, OpenCode (embedded), and agentlib (Restate's own, journaled on
the classic SDK).

Its surface, at `6bee9fec` (`packages/agents/src/index.ts`, `package.json` exports):

- **`<framework>.agent({ name, ...options })`**: a ready agent object with the handler `chat` and the views
  `messages`, `status`, `steer`, `stop`, `clear`, `sync`, `notifications`, `watch`, `signal`, `pending`. Options common
  to all: `model`, `system`, `tools`, `output`, and `description`, `background`, `schema`, `window`, `budget`
  (`packages/agents/README.md:80-174`).
- **`sessionObject({ name, schema?, handlers, views, ... })`**: a session object set up for agents (retries for weeks,
  the companion served beside it, the built-in views), into which `<framework>.chat(options)` and
  `<framework>.messages()` were put beside handlers of your own (`packages/agents/src/object.ts:340-439`).
- **`<framework>.chat(options)`** (a `chatHandler`), **`<framework>.prompt(ctx, text, options)`** (a prompt answered
  once in any handler), **`<framework>.messages()`** (the `messages` view, which carries the framework's `Items`), and
  **`chatHandler(answer, { steers })`** to make a handler of your own a `chat` turn.
- **Tools that work the same in every framework**: `tool({ name, description, input, run, keepalive? })`, and
  Restate's own: `call`, `send`, `workflow`, `signal`, `subagent` (`packages/agents/src/tools.ts`).
- **The companion**: each agent's own journaled object, `<agent>.prebuilt.restate`, keyed as the agent, holding the
  running turn, its tools' waits, the steering inbox and a revision (`packages/agents/src/companion.ts`).
- **The client**, `@restatedev/agents/client`: `agent(name)` (an agent's definition as Restate's client takes it,
  typed), `follow(restate, agent, key)` (a loop of `sync`s), `asText`, and the handlers' types; it imported nothing
  of the agent's code, so a web app bundles it (`packages/agents/src/client.ts`).
- **Webhooks**: `webhook({ name, auth, idempotencyHeader, route, key, message })`, a service that checks a delivery's
  HMAC signature and delivers it to agents as a message of its own; and `deliver(ctx, agent, key, text, {
  idempotencyKey })` from any handler (`packages/agents/src/webhook.ts`, `companion.ts:113-142`).
- **`serve`, `connect`, `served`**: the session SDK's, re-exported, which serve each agent with its companion.
- **agentlib**: `@restatedev/agents/agentlib`, an agent on the classic Restate SDK with the same views and companion,
  but not on the conversation of turns (`packages/agents/src/agentlib/`).

## What it gave that the thin integrations do not

What ships first instead is `@restatedev/sessions` alone, plus `@restatedev/ai`: integrations (pi, LangGraph,
DeepSeek, OpenCode) that put a framework's own storage in the session's database and nothing else; the user writes a
plain session object and uses the framework as its docs say (the first-release tree's `packages/ai/README.md`). Compared with
that, the layer gave:

- **One conversation format for every framework**, in the same tables as the Python SDK's agents, with message ids,
  cursors, a full and a summary view, and a client that reads any agent the same way
  ([conversation.md](conversation.md)).
- **One meaning of a turn**: answered once per invocation by its prompt id, retried from what is stored without
  asking the model again for a stored reply, ended in one of five statuses, and a turn whose invocation was killed
  **closed, never finished**, with each open call's outcome ([turns.md](turns.md)). The thin integrations leave the
  user to find the turn on a retry, and finish a cut-off turn by asking the model to continue.
- **Tool calls made once** across crashes, also when a framework makes a cut-off call again under a new id (the call
  records), and a workflow's run made once per id ([conversation.md](conversation.md#tool-calls-once-the-call-records)).
- **Interruptions that work the same everywhere**: `stop` (Restate's cancellation, reaching a model request in flight
  and the calls the turn made), `steer` (a message joining the running turn at its next step, or else answered as a
  turn of its own, once), durable waits for signals and approvals that survive crashes, and `clear`
  ([interruptions.md](interruptions.md)).
- **Bounded model input** for frameworks that take a list of messages (a window, a token budget, summaries), and the
  rule that earlier turns reach the model only from their rows.
- **Followers**: `status`, `pending`, a revision, `watch` and `sync`, so a UI follows a turn as it runs, holding no
  process.
- **The same tools, the same errors, the same keep-alive, the same refusal handling (424)** in every framework.

## Why it was taken out of the first release

In the owner's words:

> I feel like the agents, although a simpler user experience, carry a lot of weight in the form of: standardizing the
> conversation format; standardizing what a turn is; standardizing interruptions, steering and cancellation. I want to
> capture this in the form of docs/, exactly all these things, so when we will reintroduce them we won't have to
> rediscover.

So the first release is sessions alone, plus the thin integrations; the agents runtime is to come back later as a
separate package. These pages are what remains of the layer's knowledge in the tree. The session SDK's hooks that only
the layer used were pruned after these pages were written; [sessions-seams.md](sessions-seams.md) says which of them can be added back later
without breaking anyone, and which need deciding before the first release.

## Where it is in git

All at `6bee9fec`:

| What                    | Where                                                                                                                                                                         |
| ----------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| The package's README    | `packages/agents/README.md`                                                                                                                                                   |
| Its design docs         | `packages/agents/docs/{README,conversation,turns,frameworks,access-patterns,opencode,plan,testing}.md`                                                                        |
| Each framework's README | `packages/agents/src/{pi,langgraph,claude,deepseek,opencode,agentlib}/README.md`                                                                                              |
| The core                | `packages/agents/src/{conversation,common,companion,object,tools,calls,messages,output,steering,webhook,client,index}.ts`                                                     |
| The frameworks          | `packages/agents/src/<framework>/index.ts` and the files beside it; `src/agentlib/`                                                                                           |
| Its tests               | `packages/agents/test/` (scripted models in `test/fakes/`, the made-up framework `test/fakes/items.ts`, crash support `test/support.ts`, storage suites `test/storage/`)      |
| Mutants of past bugs    | `packages/agents/scripts/resurrect.ts`; access patterns: `packages/agents/scripts/access-patterns.ts`                                                                         |
| End-to-end suites       | `packages/e2e/crash.ts`, `steering.ts`, `restate-tools.ts`, `agentlib.ts`                                                                                                     |
| The session SDK it used | `packages/sessions/src/{serve,scope,link,session,calls,object,schema,internal}.ts`, `packages/sessions/README.md`                                                             |
| History                 | `git log 6bee9fec -- packages/agents` (116 commits); the port to the conversation of turns is `84cefaf8` (#10), steering `dabdd547` (#15), OpenCode's return `8e1ee517` (#19) |
| The reference           | the Python SDK's `restate.agents` at sdk-python `434bb6f` (restatedev/sdk-python#296), listed in `packages/agents/docs/README.md:92-132`                                      |

The adapter files moved to the first-release tree's `packages/ai` (pi's storage, LangGraph's checkpointer, DeepSeek's
persistence, OpenCode's host, the keep-alive helpers); what changed in the move is in
[sessions-seams.md](sessions-seams.md#what-the-layers-frameworks-imported-from-the-adapter-files).

## This directory

| Page                                   | What it holds                                                                                                                     |
| -------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------- |
| [conversation.md](conversation.md)     | the standard conversation format: tables, items, call records, framework-owned history, what the model sees, summaries, views     |
| [turns.md](turns.md)                   | what a turn is: its life, its ends, dead turns, attempts, once per invocation, commits and riders, what a client sees, guarantees |
| [interruptions.md](interruptions.md)   | the companion, the stop signal, stopping and cancellation, steering, waits and approvals, and each across a crash                 |
| [frameworks.md](frameworks.md)         | each framework fitted to the three standards; the Python SDK as the reference, and the deliberate differences                     |
| [sessions-seams.md](sessions-seams.md) | what the layer needed from the session SDK and the adapters, seam by seam, and what must be decided before the first release      |
| [lessons.md](lessons.md)               | what was learned the hard way: orders of writes, pitfalls, what was tried and dropped, invariants the tests pin                   |

To rebuild: read [turns.md](turns.md), then [conversation.md](conversation.md), then [interruptions.md](interruptions.md);
then [frameworks.md](frameworks.md) for the framework at hand, and [lessons.md](lessons.md) before writing the first
test. The old `packages/agents/docs/plan.md` at `6bee9fec` is the order the layer was built in, with each step's tests.

## Glossary

- **Agent, key.** A session object of the layer (`assistant`) and one of its keys (`alice`): one conversation, in its
  own SQL database.
- **Message.** One call of the agent's `chat` handler: one Restate invocation, whose id is the message's.
- **Turn.** One prompt and what answers it; its id is the prompt id. The unit of the conversation, in storage, code
  and views.
- **Prompt id.** The invocation's id for its first prompt, then `<id>:2`, `<id>:3` (`nextPromptId`); unique in
  `restate_agent_turns.prompt`.
- **Invocation.** One run of a handler to its end, across attempts. A `chat` invocation is one turn; a handler of your
  own can hold several.
- **Attempt.** One run of an invocation. A crash, a lost connection or a suspension ends it; the next starts from the
  handler's first line, from what the database holds.
- **Conversation.** A key's turns; in code, `Conversation<I>`, loaded for a turn.
- **Transcript.** Per turn, its row: the prompt and the answer. **Trajectory.** Per turn, its steps.
- **Item.** A framework's own message or event, stored as text and read through `Items`.
- **Step.** A write of the turn's run: a reply with tool calls, or the tools' results. "At a step" (for steering)
  means once a reply's tool calls all have results, before the next model request.
- **Window.** The turns the model sees whole: every turn its framework did not answer, then the latest `window`
  answered ones.
- **Budget.** How many tokens of the turns before the window the model sees, as their messages and answers.
- **Turn projection.** The model's input composed from the turns (`history()`). **Framework-owned history.** The
  model's input is the framework's own store; the turn holds copies.
- **Status.** How a turn ended: `answered`, `cancelled`, `failed`, `refused`, `ended`. Null while it is answered.
- **Note.** The text that closes a turn and answers each of its open calls: `CANCELLED`, `UNANSWERED`, `ENDED`,
  `Error: …`.
- **Dead turn.** A turn whose invocation is gone (killed, out of retries) without closing it. It is closed (`ended`),
  never finished.
- **Settle.** The agent's private handler that closes a dead turn in the conversation, sent by the companion. Not to
  be confused with **settling call records** (`settleCalls`): forgetting the records whose results are stored.
- **Companion.** The agent's own journaled object, `<agent>.prebuilt.restate`, keyed as the agent: the control plane.
- **Answering.** What `status` reports: the invocation being answered and since when.
- **Revision.** A number the companion increases at each change a client could see; `watch` and `sync` wait for a
  newer one.
- **Publish.** The companion's handler that increases the revision; a turn publishes as it starts and after each
  commit of its steps, and learns of steered messages from the answer.
- **Follower.** A client that reads each new revision (`follow`, `sync`).
- **Steer.** A message sent to the `steer` view, which joins the running turn at its next step, or else is answered as
  a turn of its own. **Steered.** The agent's private handler queued for each steer, which answers it if no turn took
  it.
- **Inbox.** The companion's list of messages steered to turns not closed yet (`inbox`), and the turn's in-memory copy
  of the latest published list (`Inbox`). **Taken.** A steered message stored by a turn; the companion's `taken`
  handler marks it.
- **Wait.** A tool's wait for a signal, held by the companion's `wait`, id `<invocation>:<call id>`. **Signal.** A value
  that resolves a wait (the `signal` view), or is kept for the next wait of its name (`keep`).
- **Approval.** A wait a tool call makes before it runs (`waitFor(..., { approval: true })`); its answer is never the
  call's outcome.
- **Call record.** The record of a Restate call a tool made (`restate_agent_calls`), so it is made once per tool call;
  matched by id and tool within the prompt, or **rejoined** by tool and input when a framework makes a cut-off call
  again under a new id.
- **Rider.** A write that rides the next commit of `ctx.db` (the session SDK's `rideCommit`), in a **slot** (one rider
  per slot; the call records' slot is `restate-agents.calls`). A different **slot** is the holder slot of `holding` in
  `calls.ts` (what is held back: the conversation's rows, pi's batched commits).
- **Held.** A step written to memory only, until the next write (the final reply, until the answer).
- **Fence, seal.** A turn being closed is fenced (its run's writes fail); a stopped conversation is sealed (nothing
  more is stored).
- **Stop signal.** The turn's `AbortSignal` (`stopSignalOf`): a `CancelledError` on cancellation, an `AttemptEnded`
  when the attempt ends first.
- **Background agent.** One that publishes only its turns' ends (`background: true`), and takes no steered messages.
- **Copy.** A framework-owned-history integration's write of the framework's messages into the turn (`copyIn`).
- **Summary, compact.** The summary of the earliest turns, stored in the start row by the private `compact` handler.

## Removed from the first-release tree after this record was written

These pages may name the following, which the first-release tree no longer has; all present at `be888b2f`.

- Sessions: traces (`startTrace`/`endTrace`).
- Sessions: `attach` of an invocation.
- Sessions: the driver's `cancellation()` promise, and the context's `cancelPreviousCalls`.
- Sessions: `withStoreWrapper`.
- Sessions: the per-call heartbeat interval.
- Sessions: the invocation id of a send.
- Sessions: `unsuspendable` and `scopeHere` (now `openScope`).
- AI: pi's `onCommit` and `afterCommit`.
- AI: OpenCode's `restart: 'close'` with `closer`, `cutOff` and `ended`; its `committed` and `local` options; and the
  positional fence of `openOpenCode`.
- AI: DeepSeek's `abandon` and `writeNow`.
- AI: the DeepSeek Harness integration, `@restatedev/ai/deepseek`.
