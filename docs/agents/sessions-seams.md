# What the agents layer needed from the session SDK

> **A design record, not documentation.** This describes `@restatedev/agents`, a layer that is no longer in this
> tree. Its code, docs and tests are in git at commit `6bee9fec`; every path below is at that commit unless it says
> "the first-release tree" (the tree this file was written in: sessions and `@restatedev/ai`, just before the hooks listed here were pruned). Nothing here is an API you can call today.

File names: `session.ts`, `scope.ts`, `serve.ts`, `schema.ts`, `link.ts` are under `packages/sessions/src/`; every
other bare file name (`common.ts`, `companion.ts`, `conversation.ts`, `tools.ts`, `deepseek/index.ts`...) is under
`packages/agents/src/`; `object.ts` and `calls.ts`, which both packages have, are always given in full.

The agents layer sat on `@restatedev/sessions` and reached past its public surface in a number of places. This page
lists every such place (a "seam"), what the layer used it for, and whether it can be added back after a first release
of the session SDK without breaking users or their stored data, or whether something has to be decided before that
release.

The test applied to every row: a seam **must be decided before the first release** if it writes something durable
(a stored format, a state key, a record), claims a name in a namespace users also write into (table names, schema
names, service names), sets a default behaviour users will come to rely on, or fixes the shape of a public type.
Otherwise it is **additive later**: a new export, a new option, or an internal mechanism that changes nothing a user
already has.

How the list was made: every `import` of `@restatedev/sessions` and `@restatedev/sessions/internal` in
`packages/agents/src` (and its tests) at `6bee9fec`, the members of `restate.*` the layer used, and the behaviours
its code comments say it depends on. The imports, by file:

| File (at `6bee9fec`)                                                       | From `@restatedev/sessions/internal`                           |
| -------------------------------------------------------------------------- | -------------------------------------------------------------- |
| `packages/agents/src/common.ts:7`                                          | `cancelCalls`, `cancelled`, `definitionOf`, `Link`, `ScopeKey` |
| `packages/agents/src/companion.ts:15`                                      | `definitionOf`, `Link`, `needing`, `sdk`                       |
| `packages/agents/src/calls.ts:43`                                          | `flushRiders`, `rideCommit`, `Schema`, `ScopeKey`              |
| `packages/agents/src/conversation.ts:47`                                   | `definitionOf`, `ensureSchemas`, `Schema`                      |
| `packages/agents/src/object.ts:3`                                          | `reset`                                                        |
| `packages/agents/src/tools.ts:13`                                          | `attach`, `start`                                              |
| `packages/agents/src/claude/index.ts:35`                                   | `ScopeKey`                                                     |
| `packages/agents/src/opencode/index.ts`                                    | `database`, `reset`                                            |
| `packages/agents/src/pi/storage.ts`                                        | `deferSql`, `undeferSql`                                       |
| `packages/agents/src/deepseek/persistence.ts`, `langgraph/checkpointer.ts` | `Schema`                                                       |
| `packages/agents/src/webhook.ts`, `src/agentlib/*.ts`                      | `sdk`                                                          |

From the public `@restatedev/sessions` the layer used `sessionObject`, `serve`/`connect`/`served` (re-exported from
`packages/agents/src/index.ts:41`), the types `SessionContext`, `ViewContext`, `Database`, `DatabaseReader`,
`DatabaseWriter`, `Transaction`, `SqlParam`, `SqlValue`, `Entry`, `Step`, `ObjectOptions`, `HandlerOptions`, and the
SDK's re-exports (`TerminalError`, `CancelledError`, the definition types). Its tests also imported
`@restatedev/sessions/test/*` (`support`, `ledger`, `faults`, `bank`, `random`) and, from `/internal`, `invoke`,
`contextOf`, `asDatabase`, `open`, `AttemptContext`, `served`.

## The inventory

### 1. The `/internal` subpath itself

- **Where:** `packages/sessions/package.json`, `exports["./internal"]` and `publishConfig.exports["./internal"]`;
  `packages/sessions/src/internal.ts` (its whole export list, lines 6-42).
- **Used for:** every seam below that is not public. At `6bee9fec` the layer lived in the same repository, so a
  change to `/internal` and to the layer landed in one commit.
- **Decide before the first release.** The rebuilt layer is planned as a separate package, so whatever it needs must
  be importable from a published entry. `/internal` is in `publishConfig`, so at a first release it is a published
  subpath that anyone can import: what ships in it becomes, in practice, public, and pruning it afterwards breaks
  whoever imported it. Either decide that `/internal` is a surface with no stability promise (and say so where it is
  documented), or keep it out of the published package and move what a separate package needs into a documented
  entry. Adding a subpath later is additive; un-publishing one is not.
- **It ships regardless of the layer.** In the first-release tree, `@restatedev/ai` imports `Schema`
  (`packages/ai/src/langgraph/checkpointer.ts:73`, `src/deepseek/persistence.ts:35`), `deferSql`/`undeferSql`
  (`src/pi/storage.ts:21`) and re-exports `database` (`src/opencode/index.ts:23`) from it; its tests import
  `asDatabase`, `open`, `contextOf`, `AttemptContext`; and `packages/e2e` imports `sdk`, `AttemptDriver`, `Vm`, `open`.
  Nothing outside `packages/sessions` in the first-release tree imports `cancelCalls`, `cancelled`, `definitionOf`, `needing`,
  `ScopeKey`, `Link`, `rideCommit`, `flushRiders`, `reset`, `start`, `attach` or `ensureSchemas`: those are the ones
  only the layer used, and the candidates for pruning. All of them but `ensureSchemas` were then removed from the
  session SDK (`Link` stays as a class the package uses itself, no longer exported); a rebuilt layer takes them from
  `6bee9fec`.

### 2. Session objects with the SDK's handler options passed through

- **Where:** `restate.sessionObject` (`packages/sessions/src/object.ts:409`); a handler entry is a function or
  `{ handler, ...options }` with the SDK's handler options (`Entry`, `HandlerOptions`, `packages/sessions/src/object.ts:99-104`), passed to
  the SDK (`packages/sessions/src/object.ts:373-374`).
- **Used for:** the layer's `sessionObject()` wrapped it (`packages/agents/src/object.ts:369-439`) and set, per
  handler: `explicitCancellation: true` on `chat` and `steered` (`common.ts:550`, `packages/agents/src/object.ts:269`), `ingressPrivate`
  on `erase`, `settle`, `compact`, `steered` (`packages/agents/src/object.ts:221-258`), `inactivityTimeout` on the waiting views
  (`packages/agents/src/object.ts:92`), and an `input` serde with `accept: '*/*'` for a plain-text message (`common.ts:140-152, 548-549`).
  It also added `retryPolicy` to the object options (`packages/agents/src/object.ts:45-47`).
- **Decide before the first release** (already public). `Entry<C>` and `HandlerOptions` are public types; their
  shape (an SDK handler-options bag passed through) is what the layer relied on. Nothing new is needed if the first
  release keeps the pass-through; if it narrows the options a session handler takes, re-widening is additive, but
  narrowing after release is not.

### 3. Explicit cancellation: the option, `cancelled`, `cancelCalls`

- **Where:** the handler option `explicitCancellation` (the SDK's), recorded on the attempt's scope
  (`packages/sessions/src/scope.ts:19-20`, `packages/sessions/src/object.ts:374`); `cancelled(ctx)` and `cancelCalls(ctx)`
  (`packages/sessions/src/object.ts:536-546`), both refusing a handler without the option (`packages/sessions/src/object.ts:509-514`).
- **Used for:** a `chat` turn watched its own cancellation for the whole turn (`common.ts:601-605`): on it, the
  turn's `AbortSignal` aborted with a `CancelledError` (stopping a model request in flight), and `cancelCalls`
  cancelled every call the attempt had made (a sub-agent's task, a workflow run, a wait in the companion). Without
  the option, the SDK's default applies: a cancellation fails the handler's next await with a `CancelledError`
  (`packages/sessions/README.md`, "Cancelling an invocation", at `6bee9fec`), which cannot stop work that awaits no
  Restate promise (a streaming model request).
- **The default: decide before the first release. `cancelled`/`cancelCalls`: additive later.** What a cancellation
  does to a session handler without the option (and how it interacts with `ctx.db`, which the sessions README
  specifies) is a default users rely on. The two functions are exports over the SDK's internal context and change
  nothing for anyone who does not call them.
- **A third part, not an export:** `cancelled(ctx)` is documented as not suspending the invocation when it is the only
  thing pending (`packages/sessions/src/object.ts:518-535`); commit `6f3ae3c1` ("a handler that watches for its cancellation is not
  suspended on it") added this to the selector that preceded the explicit-recovery driver. Whether the driver at
  `6bee9fec` (`packages/sessions/src/driver.ts`) keeps that guarantee by the same mechanism was not checked here; the
  doc comment says it does. A rebuilt layer depends on it: without it, a turn whose input Restate closed would
  suspend on its own cancellation alone. It is internal behaviour, so **additive later**, but it needs a test that
  survives the pruning: `packages/e2e/suspensions.ts` at `6bee9fec`, which every e2e suite ended with, asks Restate
  whether it recorded an invocation suspended on its cancel signal and nothing else (signal 1 of every invocation:
  `suspensions.ts:1-20`).
- **What the first-release tree ships instead.** `cancelled` and `cancelCalls` are gone; `explicitCancellation` still
  passes through as the SDK's option. A handler learns of a cancellation from `ctx.stoppable(fn)`, which keeps the
  attempt alive as `ctx.working` does and hands `fn` a stop signal: it aborts with the `CancelledError` when Restate
  cancels the invocation, and with the attempt's end error when the attempt ends first. A cancellation told to work in
  `stoppable` is not also carried to the handler's next `ctx.db` call, so what a framework writes as it stops is
  stored. Once a cancellation has reached the handler (that signal, or an await of Restate or a `ctx.db` call that
  failed with it, in this attempt or the one after a suspension), a handler that then fails ends the invocation as
  `[409] Cancelled`, whatever it fails with; one that returns answers it. An `explicitCancellation` handler only gets
  the signal. Calls are cancelled by the attempt that made them: a cancellation that reaches a fresh attempt, after
  the invocation was suspended on a call, leaves that call running to its end. See the sessions README, "Cancelling
  an invocation".

### 4. `needing` and `served`: a definition that brings services with it

- **Where:** `needing(definition, services)` stores a thunk under `Symbol.for('restate-sessions.needs')`
  (`packages/sessions/src/serve.ts:14-22`); `served`, `serve` and `connect` walk it (`serve.ts:32-93`),
  `RESTATE_SERVE_ONLY` keeping each named service's needs (`serve.ts:61-82`).
- **Used for:** each agent brought its companion, `<agent>.prebuilt.restate`, served beside it without the user
  naming it (`packages/agents/src/companion.ts:60-63`). The agents README told users to use the session SDK's
  `connect`, not the Restate SDK's, for this reason (`packages/agents/README.md:73-78`).
- **Additive later.** Nothing is stored; a definition without the symbol is served as before. If the first release
  ships `serve`/`connect`/`served` without the walk, adding it later only serves more for definitions that ask. The
  public `served` and the `connect` wrapper exist in the first-release tree too; only `needing` is internal. `needing` and
  the walk were then removed: `served` lists each service once.

### 5. `definitionOf(ctx)`: the definition behind a context

- **Where:** the scope keeps the definition of the object whose handler runs (`scope.ts:21-31`);
  `definitionOf(ctx)` reads it (`packages/sessions/src/object.ts:225`).
- **Used for:** finding, from any context, what the layer had linked on the object: the agent's settings
  (`common.ts:311-344`), the companion (`companion.ts:106-111`), the object's name for `compact`
  (`conversation.ts:1664-1668`). This replaced lookups by service name (commit `99bf33b2`).
- **Additive later.** In-memory only. It requires that the definition returned by `sessionObject` is the object
  linked to the scope, which is how `sessionObject` already works (`packages/sessions/src/object.ts:455` links the made definition).

### 6. `ScopeKey`: per-attempt state on the context

- **Where:** `packages/sessions/src/scope.ts:44-78`, over the attempt's `Scope` (`scope.ts:16-33`).
- **Used for:** everything the layer kept per attempt: the prompt counter (`common.ts:51`, `nextPromptId`), the
  turn's stop signal (`common.ts:237`), the steering inbox (`common.ts:390`), the after-steps hook (`common.ts:423`),
  the running turn's `stored` predicate and the settling chain (`common.ts:454-457`), the framework tools' errors
  (`common.ts:645`), the call records of the attempt and what is held back (`packages/agents/src/calls.ts:87, 169, 201`).
- **Additive later.** In-memory only, and it ends with the attempt. A library cannot hang state on a context itself
  because the contexts are frozen (commit `99bf33b2`), so the scope has to come from the session SDK.

### 7. `Link`

- **Where:** `packages/sessions/src/link.ts` (22 lines: a non-enumerable symbol property).
- **Used for:** the layer's own links on definitions and handler entries: `AGENT` (`common.ts:311`), `ITEMS`
  (`common.ts:314`), `CHAT` (`common.ts:515`), `COMPANION` (`companion.ts:54`).
- **Additive later, or not needed.** The layer could carry its own copy; it touches no session SDK state.

### 8. The riders: `rideCommit` and `flushRiders`

- **Where:** `packages/sessions/src/session.ts:403-450` (the functions), and the attempt's commit path that runs
  them (`Attempt.ride`, `session.ts:608` on; a transaction writes the pending riders before it commits, around
  `session.ts:717-749`).
- **What it does:** a write registered under a slot runs in the next transaction of `ctx.db` that commits, before
  its commit; a later rider in the same slot replaces it; an `urgent` rider waits only for a transaction already under
  way, else is written alone at the end of the macrotask; `flushRiders` writes what is pending.
- **Used for:** the call records (`packages/agents/src/calls.ts:120-155`, slot `restate-agents.calls`): that a Restate call answered, and
  that a record is forgotten, ride the commit that stores the call's result, so the transcript never has a result of
  a call the record does not call answered (commit `b70a3373`, "a Restate call's answer and its settling ride the
  commit that stores the result"; then `3806d5c7`, "the record of a new call is written by a commit that also carries
  a pending answer").
- **Additive later.** It changes nothing stored by the session SDK (the rider writes the library's own table) and
  nothing for a handler that registers none. It is a change to the commit path, so it needs its tests
  (`packages/agents/test/calls-ride.test.ts` drove it) to come back with it.

### 9. `deferSql` / `undeferSql`, `Transaction.queued`, and pi's `commits: 'effects'`

- **Where:** `deferSql`/`undeferSql` (`session.ts:272-290`): one statement queued to run before the next call of a
  transaction, in the same crossing of the addon. `Transaction.queued` (public, `session.ts:49-64`): settles once
  another `ctx.db` call waits behind the open transaction.
- **Used for:** pi's storage with `commits: 'effects'` (`packages/agents/src/pi/storage.ts`), which holds one
  transaction open between two effects and runs each pi commit as a savepoint (`SAVEPOINT`/`RELEASE` deferred); it
  returns when `queued` settles so a waiting call costs one commit, not a stall (commit `5822c74e`).
- **Not agents-only.** The first-release tree's `packages/ai/src/pi/storage.ts:21` still imports `deferSql`/`undeferSql`, and
  `SqlKvDatabase` keeps the `commits` option. **Additive later** in any case (an export, an option, and a public
  promise already shipped), but pruning them breaks `@restatedev/ai`, not only the layer.

### 10. `start` / `attach`: a call by its invocation id

- **Where:** `packages/sessions/src/object.ts:467-506`.
- **Used for:** running a workflow's `run` once per workflow id (`runWorkflow`, `packages/agents/src/tools.ts:237-240`):
  Restate refuses a second call of `run` whatever its idempotency key, but the refused call's invocation id is the
  run's, so a later attempt attaches to the run an earlier one started; it stays a call, so `cancelCalls` cancels it
  (commit `d94c208e`). The agents README offered both to users for tools of their own
  (`packages/agents/README.md:468-476`).
- **Additive later.** Exports over the SDK context; nothing stored.

### 11. `reset(tx)`: empty the key's database in a transaction

- **Where:** `session.ts:315` (drops every table, view, index and trigger, applies the schemas again, keeps the
  outbox; commits with `tx`).
- **Used for:** the agent's `clear` (`erase`, `packages/agents/src/object.ts:221-236`): read where ids and cursors got
  to, then `reset` and write the start row in one transaction, so cursors never go back. OpenCode's own database was
  cleared the same way (`packages/agents/src/opencode/index.ts:267`).
- **Additive later** as an export. Its meaning depends on seam 13 (the schema record): `reset` forgets every
  library's schema progress because there is one record (`packages/sessions/src/schema.ts:28-32`).

### 12. `database(db, name)`: another database of the same key

- **Where:** `session.ts:456-467`; the name must match `^[\w.-]{1,64}$`.
- **Used for:** OpenCode's own database, `restate-agents.opencode` (`packages/agents/src/opencode/index.ts:177`),
  because OpenCode boots only on a database that is empty or its own.
- **Decide before the first release.** The first-release tree's `@restatedev/ai/opencode` re-exports `database`
  (`packages/ai/src/opencode/index.ts:23`), so it ships regardless of the layer, and a named database is stored in the
  key's Restate state under its name: a database `name` keeps its head, tail and packs under `v22/db/<name>/…`, beside
  the object's own `v22/head` (`packages/sessions/src/session.ts:154-180`; the namespace at `session.ts:844`), with no
  outbox and none of the object's schema (`session.ts:580-581`, `941`). So the naming rule and that key layout are a
  stored format.
  The namespace is shared: a user's `database(ctx.db, 'opencode')` and a library's choice of the same name are the
  same database. The layer used a `restate-`-prefixed name; the first-release tree's README example uses `'opencode'`
  (`packages/ai/README.md`, "OpenCode"). Decide which names libraries own.

### 13. `Schema`, `ensureSchemas`, and the schema record's namespace

- **Where:** `packages/sessions/src/schema.ts:28-80`. A database keeps one record, `schema`, mapping each schema name to
  how many of its steps ran. An object's own schema is named after the object (`packages/sessions/src/object.ts:434`:
  `new Schema(name, schema)`).
- **Used for:** the layer's tables, each in a schema of its own name, applied where used: `restate_agents.turns`
  (`conversation.ts:88`), `restate-agents.calls` (`packages/agents/src/calls.ts:75`), `restate-agents.langgraph`
  (`langgraph/checkpointer.ts`), `restate-agents.deepseek` (`deepseek/persistence.ts`). `answerOnce` applied the
  conversation's, the calls' and a framework's in one commit (`conversation.ts:1635`). A view applies missing steps
  in a session it discards, so a key never written reads as empty tables
  (`packages/agents/docs/conversation.md:580-585`).
- **Decide before the first release.** The record is stored, and its key is a name space shared by object names and
  library schema names. Library names start with `restate`, and Restate refuses service names that start with
  `restate` (`packages/agents/src/companion.ts:20-21`), so the two cannot collide today; that is a convention to
  write down, not an accident to keep. The step-counting rule ("a step that ran never changes") also fixed the layer to
  the Python SDK's steps for `restate_agents.turns`, in order (D2 of `packages/agents/docs/plan.md:100`), so that a
  database's record reads the same in both SDKs. `Schema`/`ensureSchemas` as exports are additive; the record format
  and the naming convention are not.

### 14. Reserved table names (`restate_` prefix)

- **Where:** a documentation promise. At `6bee9fec`, `packages/sessions/README.md:265` said `@restatedev/agents`
  names its tables `restate_…`; the agents README said any name not starting with `restate_` is the user's
  (`packages/agents/README.md:718-720`), and so did `sessionObject`'s doc (`packages/agents/src/object.ts:361-364`). In the first-release tree,
  `packages/sessions/README.md:264-265` says the same of `@restatedev/ai`.
- **The layer's tables:** `restate_agent_turns`, `restate_agent_items`, `restate_agent_conversation_start`,
  `restate_agent_snapshots`, `restate_agent_steers`, `restate_agent_calls`, `restate_agents_opencode`; the adapters'
  `restate_pi_*` (pi's own migrations, `restate_pi_durable_schema`), `restate_langgraph_*`, `restate_deepseek_*`.
- **Decide before the first release** (already done in the first-release tree's README for `@restatedev/ai`). Users' tables
  share the database; a user who creates `restate_agent_turns` before the layer returns would break it. Keeping the
  sentence general ("names starting with `restate_` belong to libraries") rather than naming one package covers the
  layer's return.

### 15. The companion's name, `<object>.prebuilt.restate`

- **Where:** `packages/agents/src/companion.ts:20-26`; the suffix was shared with the Python SDK's agents (commit
  `f2db62a2`, with restatedev/sdk-python#311).
- **Used for:** a journaled virtual object per agent, keyed as the agent, holding the running turn, waits, the
  steering inbox and the revision ([Interruptions](interruptions.md)).
- **Additive later**, with a cheap option now. The name lives in Restate's global service namespace and its state is
  stored under it, but only once the layer serves it; a sessions-only user is affected only if they already named a
  service `<something>.prebuilt.restate`. One sentence in the session SDK's docs reserving the suffix would remove
  even that.

### 16. The `[kind]` key of a remote handle

- **Where:** `packages/sessions/src/calls.ts:58-66`: a `remote.object(...)` handle carries `object: {}` (and
  `service`/`workflow` for the others) beside `_kind`, "for @restatedev/agents' tools (`'object' in target`)". In the first-release tree the key is still there (`packages/sessions/src/calls.ts:63`).
- **Used for:** the layer told a keyed target from a service by the SDK definition's own key
  (`packages/agents/src/tools.ts:202`, and `langgraph/nodes.ts:44`), so that a tool of a `remote` handle works as a tool
  of a real definition.
- **Additive later.** It is not in the handle's public type; a rebuilt layer can read `_kind` instead, or the key can
  be added back.

### 17. `sdk`: the Restate SDK as the session SDK runs it

- **Where:** `packages/sessions/src/internal.ts:6`.
- **Used for:** the companion (`restate.object` with journaled handlers, awakeables, `attach`, sleeps:
  `companion.ts:390-675`), the webhook service (`webhook.ts`), and agentlib's journaled object
  (`packages/agents/src/agentlib/`), all from the same SDK copy the session SDK patches, so they serve beside session
  objects on one endpoint.
- **Additive later.** But it ties the layer to the session SDK's pinned `@restatedev/restate-sdk` (1.18.2 at
  `6bee9fec`), including agentlib's `@restatedev/restate-sdk-gen` 1.18.2.

### 18. Behaviours of the public contexts the layer relied on

None of these is an export; each is a default users will also rely on, so each is **decided by the first release
whether or not the layer comes back**. Listed so that a change to any of them is checked against the layer's design.

- `ctx.request.id` is the invocation's id on every attempt: prompt ids (`common.ts:58-62`), idempotency keys
  `<invocation>:<call id>` (`tools.ts:149, 185`).
- `ctx.request.attemptCompletedSignal` aborts at every attempt's end: the turn stops its work with `AttemptEnded`
  rather than run on for an attempt that can store nothing (`common.ts:606-610`, commit `63900320`).
- `ctx.working` keeps an attempt alive while a model streams, and nothing else does (heartbeats only inside it,
  commit `ce2ac113`; in the first-release tree `ctx.stoppable` does too): the layer wrapped every model request
  (`common.ts:262-292`).
- A view reads the database as committed when its invocation started (`packages/sessions/src/object.ts:73-77`):
  `sync` reads its page in a separate invocation started after the revision, so the page has every change the
  revision counts (`packages/agents/src/object.ts:190-206`; the mutant `sync-page-before-revision`).
- `ViewContext.cancel(invocationId)` cancels from a view, harmless on an ended invocation (`packages/sessions/src/object.ts:86-93`): `stop`.
- `tx.send` is made once with its commit, from the outbox, with the given idempotency key: the steering `taken`
  rides the transaction that stores the steered message (`packages/agents/src/steering.ts:65-68`).
- A commit is stored once it is handed to Restate: a wait for the acknowledgement that fails afterwards leaves the
  rows stored, and only a commit the engine refused (an `SqlError`, surfaced as a `TerminalError` whose `cause.name`
  is `'SqlError'`) changed nothing (`packages/agents/src/conversation.ts:446-461, 512-518`). The layer's bookkeeping
  told the two apart by that error shape: a change to how the session SDK wraps SQL errors would silently break it.
  How this squares with the sessions README's statement that a `ctx.db` call failing with `CancelledError` did
  nothing (it describes the default, non-explicit mode) was not checked.
- A `ctx.db` call made inside a transaction body is refused (the `transaction` doc, `packages/sessions/src/session.ts:37-46`): the frameworks' copies into the
  turn are written through the `tx` they are given (`Turn.copyIn`, `conversation.ts:983-1019`).

### 19. The test harness

- **Where:** `@restatedev/sessions/test/*` (`exports["./test/*"]`, absent from `publishConfig`): `support`
  (`sqlAttempt`, `fakeContext`, `memoryStore`, `memoryDatabase`), `ledger`, `faults` (`serveIfMain`, `withFaults`),
  `bank`, `random`, `shop`; and from `/internal`: `invoke`, `contextOf`, `asDatabase`, `open`.
- **Used for:** every layer test ran a handler's attempts over an in-memory store, crashed at a chosen state request,
  and swept every crash point (`packages/agents/test/support.ts`); the e2e crash test used the ledger and bank.
- **Additive later**, but needed: a separate package cannot run the layer's tests against a published session SDK
  without a published test entry.

### 20. Layer-side names that do not touch the session SDK

For completeness, these were the layer's alone and need no session SDK decision: the reserved handler and view names
of an agent object (`signal`, `pending`, `status`, `stop`, `notifications`, `watch`, `sync`, `clear`, `steer`,
`erase`, `settle`, `compact`, `steered`: `packages/agents/src/object.ts:327-332, 387-394`), the handler metadata
`restate-agents.kind` of a webhook (`packages/agents/README.md:652-654`), and the companion's state keys (`turn`,
`waiting`, `kept`, `inbox`, `revision`, `watching`: `companion.ts:278-287`).

## Summary

| Seam                                                     | For                                                   | Verdict                       |
| -------------------------------------------------------- | ----------------------------------------------------- | ----------------------------- |
| `/internal` published                                    | everything non-public                                 | decide before                 |
| handler options pass-through (`Entry`)                   | `explicitCancellation`, `ingressPrivate`, serdes      | decide before (public type)   |
| cancellation default without the option                  | what a stop does                                      | decide before (default)       |
| `cancelled` / `cancelCalls`                              | stop a turn's work and calls                          | additive later                |
| `cancelled` does not suspend alone                       | a turn waiting on its cancellation                    | additive later (keep a test)  |
| `needing`                                                | companion served beside its agent                     | additive later                |
| `definitionOf`                                           | settings and companion from a context                 | additive later                |
| `ScopeKey`                                               | per-attempt state                                     | additive later                |
| `Link`                                                   | the layer's own links                                 | additive later / not needed   |
| `rideCommit` / `flushRiders`                             | call records ride the result's commit                 | additive later                |
| `deferSql` / `undeferSql`, `queued`, `commits: effects`  | pi's batched commits (still used by `@restatedev/ai`) | additive later                |
| `start` / `attach`                                       | a workflow run once per id                            | additive later                |
| `reset`                                                  | `clear`                                               | additive later                |
| `database(db, name)`                                     | OpenCode's own database                               | decide before (stored, names) |
| schema record and its names                              | library tables applied where used                     | decide before (stored, names) |
| `restate_` table prefix                                  | library tables beside users'                          | decide before (namespace)     |
| `<object>.prebuilt.restate`                              | the companion                                         | additive later (reserve now?) |
| `[kind]` key of `remote` handles                         | keyed targets in tools                                | additive later                |
| `sdk`                                                    | journaled companion, webhook, agentlib                | additive later                |
| context behaviours (ids, signals, views, outbox, errors) | turns, stop, sync, steering, bookkeeping              | decide before (defaults)      |
| `@restatedev/sessions/test/*`                            | the layer's tests                                     | additive later                |

## What the layer's frameworks imported from the adapter files

The thin integrations of `@restatedev/ai` in the first-release tree are the layer's adapter files, moved. The layer's
framework code (`src/<framework>/index.ts` and the files beside it) imported from them as follows.

| Adapter at `6bee9fec`                                 | What the layer imported or used                                                                                                                                 | In the first-release tree's `packages/ai`                                                                                                                                                                                   |
| ----------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `src/pi/storage.ts`                                   | `openSqlKvStorage`, `SqlKvDatabase` (its `commits` option, `armed`, `onCommit`, `afterCommit`: `pi/index.ts:488-640`), type `Commits` (also in `pi/commits.ts`) | all exported from `@restatedev/ai/pi` (`src/pi/index.ts:26`); `armed`, `onCommit`, `afterCommit` still on the class (`src/pi/storage.ts:134-168`); one comment changed                                                      |
| `src/pi/keepalive.ts`                                 | `keptModels` (`pi/index.ts:68, 562`)                                                                                                                            | exported (`src/pi/index.ts:27`, with type `Effects`)                                                                                                                                                                        |
| `src/langgraph/checkpointer.ts`                       | `SqlCheckpointSaver` (with `metadata` and `history` options: `langgraph/graph.ts:350, 361`), `SCHEMA` as `CHECKPOINTS` (`langgraph/index.ts:69, 412`)           | `SqlCheckpointSaver` exported; `SCHEMA` exported by the file but **not** by `@restatedev/ai/langgraph`; schema **renamed** `restate-ai.langgraph` (tables unchanged)                                                        |
| `src/langgraph/keepalive.ts`                          | `KeepModelsAlive` (`langgraph/graph.ts:71, 364`)                                                                                                                | exported, **renamed** `KeepRunAlive`: it keeps tools alive too                                                                                                                                                              |
| `src/langgraph/errors.ts`                             | `terminalOf` (`langgraph/graph.ts:70, 401`)                                                                                                                     | exported                                                                                                                                                                                                                    |
| `src/deepseek/persistence.ts`                         | `SqlSessionPersistence`, with the fields `copy`, `flushed`, `barriered` and the methods `writeNow`, `stat`, `abandon` (`deepseek/index.ts:485-645`)             | class exported; `writeNow`, `stat`, `abandon` kept (`src/deepseek/persistence.ts:83, 134, 144`); **`copy`, `flushed`, `barriered` and `harnessFlush` removed**; schema **renamed** `restate-ai.deepseek` (tables unchanged) |
| `src/deepseek/barriers.ts`                            | `guardModelRequests` (`deepseek/index.ts:94, 566`)                                                                                                              | **absent**                                                                                                                                                                                                                  |
| `src/opencode/db.ts`                                  | `openOpenCode`, types `Fence`, `Host`, `Restart` (`opencode/index.ts:114, 257-258, 1137-1147`)                                                                  | exported (`src/opencode/index.ts:22`, with `Closer`, `OpenOptions`); only the transaction symbol's name changed (`@restatedev/ai/OpenCodeTransaction`)                                                                      |
| `keepAlive`, `keptAlive` (in `src/common.ts:262-292`) | both, from pi's and LangGraph's keep-alive files and DeepSeek's `llm/stream` hook (`deepseek/index.ts:160`)                                                     | moved to `src/keepalive.ts`; `keptAlive` exported from `@restatedev/ai/deepseek` only; `keepAlive` exported from no entry                                                                                                   |

Two consequences for a returning layer:

- **The schema renames are a stored change.** A database written by the layer recorded `restate-agents.langgraph`
  and `restate-agents.deepseek`; one written through `@restatedev/ai` records `restate-ai.*` for the same table
  names. A layer that returns on top of `@restatedev/ai`'s adapters gets the `restate-ai.*` names; one that re-creates
  its own would find the tables already made under the other name and fail its first step (`CREATE TABLE` of a table
  that exists). Since neither name was released, this only matters if the first release ships `restate-ai.*` and the
  layer later wants a name of its own: it should not.
- **DeepSeek needs its hooks back.** The layer's copy of the harness's messages into the turn ran inside each flush's
  transaction (`copy`), published after it (`flushed`), and made the harness's own flushes soft behind barriers
  before each effect (`barriered`, `barriers.ts`; commit `95997e47`). These have to be re-added to
  `SqlSessionPersistence` (additive: optional fields) or re-implemented outside it.
