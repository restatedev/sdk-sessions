# The agents layer, and everything else trimmed: a design record

> **A design record, not documentation.** This directory describes code that was removed from this repository on the
> way to this branch, so that each piece can be brought back without rediscovering what was learned. It began as the
> record of the agents layer, a high-level package published as `@restatedev/agents` and removed by `57886b34`, whose
> code, docs and tests are in git at commit `6bee9fec` (on `main`); the pages on the layer cite paths at that commit
> unless they say otherwise. The pages added since cite every path as `<hash>:<path>`, which `git show` takes as it
> is. Nothing here is an API you can call today.

> **Two packages, one name.** The package `@restatedev/agents` of this branch, in `packages/agents` with its pages in
> `docs/agents/`, holds the pi integration (`withPi`, `@restatedev/agents/pi`) and, brought back after the 0.12.0
> release, the LangGraph integration (`withLangGraph`, `@restatedev/agents/langgraph`), and after the 0.13.0 release the
> OpenCode integration (`withOpenCode`, `@restatedev/agents/opencode`). It took that name after `3cc91b8f`; in the
> commits from `57886b34` up to the rename, `3cc91b8f` among them, it was called `@restatedev/ai`, in `packages/ai` (its
> pages, once written, in `docs/ai/`). "The agents layer", and `@restatedev/agents` in this record's prose, are the
> older package of that name, removed by `57886b34`, whose directory was also `packages/agents`. `@restatedev/ai` names
> the integrations package as it was named at the commit cited, and a `<hash>:<path>` keeps the path it had at that
> commit (`packages/ai` existed then). Where the record speaks of today's package it says "the pi integration"; the bare
> paths and commands of a checklist name today's tree.

A bare file name (`conversation.ts`, `object.ts`) in the layer's pages is under `packages/agents/src/` at `6bee9fec`;
files of the session SDK are named with their full path. "The first-release tree" is the tree the layer's pages were
written in: `@restatedev/sessions` and `@restatedev/ai`, without the layer, before the protocol change. "This branch"
is `3cc91b8f`. A date given with a commit is its commit date (`git log --format=%cs`); `git show` prints the author
date, which for some commits of the protocol change is days earlier.

## Everything trimmed

Each row has a page with the same parts: what it was, where the last working code is, what it stood on in
`packages/sessions`, what moved under it since, what was learned the hard way, the known problems when it was removed,
and a checklist to bring it back. Read [ground.md](ground.md) first: it is what changed under all of them.

| What was trimmed                                                                                                                                                                                                                    | Page                                                                                                                                                                                | Last commit with it                                                                                                     | Removed by                                                       |
| ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------- |
| The agents layer, `packages/agents`: the conversation of turns, `prompt()`, `messages()`, `tool()`, steering, interruptions, summaries, six integrations                                                                            | [layer.md](layer.md), with [turns.md](turns.md), [conversation.md](conversation.md), [interruptions.md](interruptions.md), [frameworks.md](frameworks.md), [lessons.md](lessons.md) | `ec8ab42d` (2026-12-05) on the explicit recovery protocol; `c7bc08f3` (2026-12-03) on `main`; the pages cite `6bee9fec` | `57886b34`, onto this branch by the merge `8f701bb1`             |
| The examples and template steps that used the layer                                                                                                                                                                                 | [layer.md](layer.md#where-the-last-working-code-is)                                                                                                                                 | `ec8ab42d`                                                                                                              | `57886b34`                                                       |
| The sessions seams only the layer used (`ScopeKey`, `rideCommit`, `flushRiders`, `reset`, `needing`, `definitionOf`, `start`, `attach`, `cancelled`, `cancelCalls`)                                                                 | [sessions-seams.md](sessions-seams.md), [ground.md](ground.md#the-library-seams)                                                                                                    | `ec8ab42d`                                                                                                              | `57886b34`, onto this branch by `8f701bb1`                       |
| LangGraph in `@restatedev/ai` (`withLangGraph`), back in this tree as `@restatedev/agents/langgraph`                                                                                                                                | [integrations.md](integrations.md)                                                                                                                                                  | `fd258642` (2026-12-05)                                                                                                 | `14df931d` (code, tests, examples, pages), `79e72468` (the rest) |
| OpenCode in `@restatedev/ai` (`withOpenCode`), back in this tree as `@restatedev/agents/opencode`                                                                                                                                   | [integrations.md](integrations.md)                                                                                                                                                  | `fd258642`                                                                                                              | `14df931d`, `79e72468`                                           |
| Their rules in `docs/semantics.md` (both back: LangGraph's T-19 to T-26, T-37, C-2, C-5, U-4, U-5, A-21 to A-24, A-33, A-39; OpenCode's T-27 to T-36, T-38, C-3, U-6, A-27 to A-31, A-40, A-43, its A-46 and A-47 as A-50 and A-51) | [integrations.md](integrations.md#their-rules-in-docssemanticsmd)                                                                                                                   | `fd258642`                                                                                                              | `79e72468`                                                       |
| DeepSeek: the layer's; `@restatedev/ai/deepseek` is in no kept commit                                                                                                                                                               | [integrations.md](integrations.md#deepseek)                                                                                                                                         | `ec8ab42d`                                                                                                              | `57886b34`                                                       |
| pi's batched commits (`commits: 'effects'`), in the layer                                                                                                                                                                           | [batched-commits.md](batched-commits.md)                                                                                                                                            | `a333cc1b` (2026-12-04)                                                                                                 | `ec8ab42d`                                                       |
| pi's batched commits, in `@restatedev/ai`                                                                                                                                                                                           | [batched-commits.md](batched-commits.md)                                                                                                                                            | `79e72468` (2026-12-05)                                                                                                 | `309f9065`                                                       |
| The sessions helpers only the batch used: `deferSql`, `undeferSql`, `defer`/`undefer`, `tx.queued` (the addon's `queryColumnsAfter` remains, unused)                                                                                | [batched-commits.md](batched-commits.md#the-sessions-helpers-only-the-batch-used)                                                                                                   | `3cc91b8f`, used by nothing there                                                                                       | after `3cc91b8f`                                                 |
| The persisted outbox                                                                                                                                                                                                                | [protocol.md](protocol.md)                                                                                                                                                          | `c7bc08f3` on `main`, `3996a708` on sessions-and-ai                                                                     | `cefd1cf3`, onto this branch by `8f701bb1`                       |
| The journaled protocol paths (the protocol V7/V8, journaled state reads, the journal view's hidden names, Restate 1.8 releases)                                                                                                     | [protocol.md](protocol.md)                                                                                                                                                          | `c7bc08f3`                                                                                                              | `cefd1cf3`                                                       |
| The fake runtime (`packages/sessions/test/{side,vm-support,wire}.ts`, then shared-core's bound by the addon) and the tests that drove it                                                                                            | [testing.md](testing.md#the-fake-runtime)                                                                                                                                           | `3996a708` (protocol V7/V8), `08f5c7b1` (2026-12-04, the new protocol)                                                  | `0d7e62c7`, and `8f701bb1` for the sessions-and-ai line          |
| The rules that now say "not observed by a test"                                                                                                                                                                                     | [testing.md](testing.md#rules-no-test-observes)                                                                                                                                     | (in force at `3cc91b8f`)                                                                                                |                                                                  |
| The e2e suites `steering`, `agentlib`, `tools`, the OpenCode hooks, the agents' groups of `serve.ts` and arms of `crash`                                                                                                            | [testing.md](testing.md#e2e-suites-and-ci-jobs)                                                                                                                                     | `ec8ab42d`                                                                                                              | `57886b34`, onto this branch by `8f701bb1`                       |
| The e2e suite `identity`                                                                                                                                                                                                            | [testing.md](testing.md#e2e-suites-and-ci-jobs)                                                                                                                                     | `c7bc08f3`                                                                                                              | `0d7e62c7` (moved into `packages/e2e/test/endpoint.test.ts`)     |
| CI: the second runs with `PI_COMMITS: effects`                                                                                                                                                                                      | [testing.md](testing.md#e2e-suites-and-ci-jobs)                                                                                                                                     | `a333cc1b`                                                                                                              | `ec8ab42d`                                                       |
| CI: the nightly job on the newest `restate-server` release, and the server suites on macOS                                                                                                                                          | [testing.md](testing.md#e2e-suites-and-ci-jobs)                                                                                                                                     | `24afef91` (2026-12-05)                                                                                                 | `68f7f978`                                                       |
| The closing checks of the e2e suites (no suspension on the cancel signal alone; then the attempt record)                                                                                                                            | [testing.md](testing.md#the-closing-checks)                                                                                                                                         | `c7bc08f3`; `fd258642`                                                                                                  | `fd258642`; `cfdb82e0` and `e76b8b79`                            |
| Smaller removals from sessions and the integrations (traces, `withStoreWrapper`, OpenCode's `restart: 'close'`, ...)                                                                                                                | [below](#removed-from-the-first-release-tree-after-this-record-was-written)                                                                                                         | `6bee9fec`, `c7bc08f3`, `ec8ab42d`                                                                                      | `57886b34`                                                       |

**Fetching the commits cited.** A clone of `main` has the layer's history (`6bee9fec`, `c7bc08f3`); the branch
`session-objects-protocol` has the protocol change (`cefd1cf3`, `0d7e62c7`, `08f5c7b1`, `a333cc1b`). The rest is
kept by GitHub as the heads of pull requests, which a clone does not fetch by default:
`git fetch origin 'refs/pull/*/head:refs/remotes/origin/pr/*'`. Pull request 58 is this branch (`3cc91b8f`, with
`ec8ab42d`, `8f701bb1`, `fd258642`, `14df931d`, `79e72468`, `309f9065`, `24afef91`, `68f7f978`, `cfdb82e0`,
`e76b8b79`); pull request 55 is sessions-and-ai (`57886b34`, `3996a708`); pull requests 10 and 13 hold the commits
that were squashed on merge (`c73249c` and `ebfd4f9` in 10's, squashed as `84cefaf8`; `2bd66aa` in 13's, squashed as
`9e835d6f`).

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

What ships first instead is `@restatedev/sessions` alone, plus thin integrations (in the first-release tree
`@restatedev/ai` with pi, LangGraph, DeepSeek and OpenCode; on this branch the pi integration alone) that put a
framework's own storage in the session's database and nothing else; the user writes a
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
[sessions-seams.md](sessions-seams.md#what-the-layers-frameworks-imported-from-the-adapter-files). On this branch
the integrations keep pi's, LangGraph's and OpenCode's (LangGraph's back in `packages/agents/src/langgraph`,
OpenCode's in `packages/agents/src/opencode`, [integrations.md](integrations.md)), and
DeepSeek's only in the layer ([integrations.md](integrations.md#deepseek)). The layer is also whole at `ec8ab42d`, on
the explicit recovery protocol, with the sessions seams it used ([layer.md](layer.md#where-the-last-working-code-is)).

## This directory

| Page                                     | What it holds                                                                                                                          |
| ---------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------- |
| [conversation.md](conversation.md)       | the standard conversation format: tables, items, call records, framework-owned history, what the model sees, summaries, views          |
| [turns.md](turns.md)                     | what a turn is: its life, its ends, dead turns, attempts, once per invocation, commits and riders, what a client sees, guarantees      |
| [interruptions.md](interruptions.md)     | the companion, the stop signal, stopping and cancellation, steering, waits and approvals, and each across a crash                      |
| [frameworks.md](frameworks.md)           | each framework fitted to the three standards; the Python SDK as the reference, and the deliberate differences                          |
| [sessions-seams.md](sessions-seams.md)   | what the layer needed from the session SDK and the adapters, seam by seam, and what must be decided before the first release           |
| [lessons.md](lessons.md)                 | what was learned the hard way: orders of writes, pitfalls, what was tried and dropped, invariants the tests pin                        |
| [ground.md](ground.md)                   | what changed under the record on this branch: the protocol, heartbeats, cancellation, the library seams, the tests                     |
| [layer.md](layer.md)                     | the agents layer as a trimmed item: its last commits (`ec8ab42d` on the new protocol), what moved under it, a checklist                |
| [integrations.md](integrations.md)       | OpenCode of `@restatedev/ai`, and DeepSeek: last code, rules, findings, known failures, a checklist; LangGraph's and OpenCode's return |
| [batched-commits.md](batched-commits.md) | pi's `commits: 'effects'` in the layer and in `@restatedev/ai`, why it was removed, and the sessions helpers only it used              |
| [protocol.md](protocol.md)               | the persisted outbox and the journaled protocol paths that the explicit recovery protocol replaced                                     |
| [testing.md](testing.md)                 | the fake runtimes, the cases a real server cannot hold open, the rules no test observes, the e2e suites, CI jobs and closing checks    |

To rebuild the layer: read [ground.md](ground.md) and [layer.md](layer.md), then [turns.md](turns.md), then
[conversation.md](conversation.md), then [interruptions.md](interruptions.md);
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

These pages may name the following, which the first-release tree no longer had when they were written. The commit
these lines first cited for them, `be888b2f`, belonged to the history that `57886b34` squashed and is in no
repository; below, each is given where a kept commit has it (present at `6bee9fec`, `c7bc08f3` and `ec8ab42d` unless
a line says otherwise; absent from `57886b34` on).

- Sessions: traces (`startTrace`/`endTrace`, `6bee9fec:packages/sessions/src/driver.ts`; absent from `ec8ab42d`, which
  has spans instead: `ctx.span`, `01204b88`).
- Sessions: `attach` of an invocation (`ec8ab42d:packages/sessions/src/object.ts`).
- Sessions: the driver's `cancellation()` promise, and the context's `cancelPreviousCalls`
  (`6bee9fec:packages/sessions/src/handler.ts`); the driver keeps `AttemptDriver.cancelPreviousCalls` at `3cc91b8f`.
- Sessions: `withStoreWrapper` (`ec8ab42d:packages/sessions/src/object.ts`).
- Sessions: the per-call heartbeat interval, the invocation id of a send, and `unsuspendable` and `scopeHere` (now
  `openScope`): in no kept commit. At `6bee9fec` the driver's `working(fn, everyMs)` took an interval
  (`6bee9fec:packages/sessions/src/driver.ts`), which no context exposed.
- AI: pi's `onCommit` and `afterCommit`: the layer's, at `6bee9fec:packages/agents/src/pi/storage.ts`; the
  `@restatedev/ai` copies are in no kept commit.
- AI: OpenCode's `restart: 'close'` with `closer`, `cutOff` and `ended`, its `committed` option, and the positional
  fence of `openOpenCode`: the layer's, at `6bee9fec:packages/agents/src/opencode/db.ts`. Its `local` option: in no
  kept commit.
- AI: DeepSeek's `abandon` and `writeNow`: the layer's, at `6bee9fec:packages/agents/src/deepseek/persistence.ts`.
- AI: the DeepSeek Harness integration, `@restatedev/ai/deepseek`: in no kept commit
  ([integrations.md](integrations.md#deepseek)).
