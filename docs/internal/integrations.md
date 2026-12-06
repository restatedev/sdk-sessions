# The integrations that left `@restatedev/ai`: LangGraph, OpenCode, DeepSeek

> **LangGraph and OpenCode are back.** After the 0.12.0 release `withLangGraph` returned to this tree as
> `@restatedev/agents/langgraph` (`packages/agents/src/langgraph`, page `docs/agents/langgraph.md`, its rules in
> `docs/semantics.md` under their old ids), and after the 0.13.0 release `withOpenCode` as `@restatedev/agents/opencode`
> (`packages/agents/src/opencode`, page `docs/agents/opencode.md`, its rules under their old ids but two). What changed
> from `fd258642` on the way back is [below](#langgraph-brought-back) for LangGraph and
> [below](#opencode-brought-back) for OpenCode. This page stays the record for DeepSeek, and for both integrations'
> history.

> **A design record, not documentation.** This describes code that is no longer in this tree. A path written
> `<hash>:<path>` is at that commit (`git show <hash>:<path>`). Read [ground.md](ground.md) first. How the agents
> layer fitted the same frameworks to its conversation of turns is [frameworks.md](frameworks.md); this page is about
> the thin integrations that came after it.

Each framework had two lineages. The agents layer's (`@restatedev/agents/langgraph`, `/opencode`, `/deepseek`, at
`6bee9fec` and up to `ec8ab42d`) put the framework on the layer's conversation of turns. The thin integrations of
`@restatedev/ai` put only the framework's own storage in the key's database, behind one factory per framework, with
the user writing a plain session object; their adapter files are the layer's, moved (see the adapter table of
[sessions-seams.md](sessions-seams.md#what-the-layers-frameworks-imported-from-the-adapter-files)). This branch keeps
pi (`withPi`) and, since their return, LangGraph (`withLangGraph`) and OpenCode (`withOpenCode`).

## LangGraph and OpenCode

### What they were and what they were for

- **`@restatedev/ai/langgraph`**: `withLangGraph({ app, thread? })`, configured once at module scope, returns
  `langgraph(ctx, closure)`. `app(ctx, checkpointer)` builds the invocation's compiled graph, which must be compiled
  with the checkpointer given (else the first use is a `TerminalError`). The closure gets `ask(message)` (one turn of
  the thread: a `HumanMessage` whose id is `ctx.request.id`, the text of the run's last message as the answer; a
  retry finds the message and returns the answer or resumes the run from its last stored step), `messages()` (the
  thread's `messages` channel), `app` and `config` (the thread, `durability: 'sync'`, the keep-alive `callbacks` and
  the stop `signal`), for a run `ask` does not make. It took a view's context too (`messages()` only). The
  checkpoints lived in `ctx.db`, tables `restate_langgraph_*`, schema `restate-ai.langgraph`. Exports:
  `withLangGraph`, `SqlCheckpointSaver`, `KeepRunAlive`, `terminalOf` (`fd258642:packages/ai/src/langgraph/index.ts`).
- **`@restatedev/ai/opencode`**: `withOpenCode({ config, model, agent, session?, plugins, machine?, fetch?, fence? })`
  runs OpenCode 2.2.7 embedded in the handler. The closure gets `ask(message)` (boots OpenCode, creates the session if
  missing, submits under the message id `msg_` + `ctx.request.id`, returns the turn's last reply's text, or rejects
  with `TerminalError('unanswered: <outcome>')`), `messages()` (boots a host that resumes nothing; a handler only,
  since the boot migrates), `host()` (OpenCode's API beyond one turn) and `plugins` (tools reach OpenCode as plugins).
  OpenCode kept its own database, the key's database named `opencode` (`database(ctx.db, 'opencode')`), because it
  boots only on a database that is empty or its own. `machine: false` (the default) kept everything OpenCode finds on
  the machine (skills, `AGENTS.md`, `opencode.json`, the environment block) from the model. Exports:
  `withOpenCode`, `openOpenCode`, `database`, `stoppedBy` (`fd258642:packages/ai/src/opencode/index.ts`).

The user-facing pages are whole at the last commit: `fd258642:docs/ai/langgraph.md` and `fd258642:docs/ai/opencode.md`
(install, configure, a turn, history, tools, what goes wrong, options, the closure, the rule ids).

### Where the last working code is

The last commit with all of it is `fd258642` (2026-12-05). `14df931d` deleted the code, tests, examples and the two
doc pages (its subject speaks only of the testing page); `79e72468` removed the rest: the rules, the e2e arms, the
package's exports and peers, and the text of the shared pages.

| What                 | At `fd258642`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| -------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| LangGraph's code     | `fd258642:packages/ai/src/langgraph/factory.ts`, `fd258642:packages/ai/src/langgraph/checkpointer.ts`, `fd258642:packages/ai/src/langgraph/keepalive.ts`, `fd258642:packages/ai/src/langgraph/errors.ts`, `fd258642:packages/ai/src/langgraph/index.ts`                                                                                                                                                                                                                                                                      |
| OpenCode's code      | `fd258642:packages/ai/src/opencode/factory.ts`, `fd258642:packages/ai/src/opencode/db.ts`, `fd258642:packages/ai/src/opencode/stop.ts`, `fd258642:packages/ai/src/opencode/index.ts`                                                                                                                                                                                                                                                                                                                                         |
| LangGraph's tests    | `fd258642:packages/ai/test/langgraph.test.ts`, `fd258642:packages/ai/test/langgraph-rules.test.ts`, `fd258642:packages/ai/test/langgraph-parallel-rerun.test.ts`, `fd258642:packages/ai/test/slow-langgraph.test.ts`, the checkpointer's suites under `fd258642:packages/ai/test/storage/` (`langgraph.test.ts`, `langgraph-fork.test.ts`, `langgraph-latest.test.ts`, `langgraph-prune.test.ts`), the fake model `fd258642:packages/ai/test/fakes/langgraph.ts`                                                             |
| OpenCode's tests     | `fd258642:packages/ai/test/opencode.test.ts`, `fd258642:packages/ai/test/opencode-db.test.ts`, `fd258642:packages/ai/test/opencode-machine.test.ts`, `fd258642:packages/ai/test/slow-opencode.test.ts`, the fakes `fd258642:packages/ai/test/fakes/opencode.ts` and `fd258642:packages/ai/test/fakes/opencode-carrier.js`                                                                                                                                                                                                    |
| tests shared with pi | `fd258642:packages/ai/test/stop.test.ts`, `fd258642:packages/ai/test/suspendable.test.ts`, `fd258642:packages/ai/test/tools.test.ts`, `fd258642:packages/ai/test/closure.test.ts` (their LangGraph and OpenCode cases), and `fd258642:packages/ai/test/fakes/slow.ts`                                                                                                                                                                                                                                                        |
| the e2e services     | `fd258642:packages/ai/test/slow-langgraph.ts`, `fd258642:packages/ai/test/slow-opencode.ts` (served by the `turns` suite, one process per framework)                                                                                                                                                                                                                                                                                                                                                                         |
| the e2e checks       | `fd258642:packages/e2e/turns.ts` (every check run for the three frameworks side by side), `fd258642:packages/e2e/real-model.ts` (a turn on a real provider), `fd258642:packages/e2e/packaging.ts` (the packed package's subpaths)                                                                                                                                                                                                                                                                                            |
| examples             | `fd258642:packages/examples/basic/langgraph.ts`, `fd258642:packages/examples/basic/opencode.ts`, `fd258642:packages/examples/docs/langgraph-teller.ts`, `fd258642:packages/examples/docs/opencode-teller.ts` (the doc pages' snippets), and their cases in `fd258642:packages/examples/docs/tools-work.ts`                                                                                                                                                                                                                   |
| docs                 | `fd258642:docs/ai/langgraph.md`, `fd258642:docs/ai/opencode.md`; their parts of `fd258642:docs/ai/README.md`, `fd258642:docs/ai/limits.md`, `fd258642:docs/ai/tools.md`, `fd258642:docs/ai/turns.md`, `fd258642:packages/ai/README.md`, `fd258642:README.md`, `fd258642:coverage.md`                                                                                                                                                                                                                                         |
| the package          | `fd258642:packages/ai/package.json`: the `./langgraph` and `./opencode` exports (source and `publishConfig`), the optional peers (`@langchain/core` `^1.4.0`, `@langchain/langgraph` `^1.7.3`, `@langchain/langgraph-checkpoint` `^1.2.2`; `@opencode/core`, `plugin`, `sdk`, `server` and `effect` pinned exactly at 2.2.7 and 4.1.0), the dev dependencies (with `@langchain/langgraph-checkpoint-validation`); `fd258642:packages/ai/vitest.config.ts` (`globals: true`, which the checkpointer's validation suite needs) |
| the rules            | `fd258642:docs/semantics.md` (below)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |

`git show 14df931d` and `git show 79e72468`, read backwards, are the whole removal.

### Their rules in `docs/semantics.md`

(LangGraph's ids are back in `docs/semantics.md`: T-19 to T-26, T-37, C-2, C-5, U-4, U-5, A-21 to A-24, A-33 and
A-39, with T-1, T-7, T-9, C-11 and A-38 widened to both integrations again, and T-40 and A-49 new. OpenCode's are back
too: T-27 to T-36, T-38, C-3, U-6, A-27 to A-31, A-40 and A-43, with the shared rules widened to three, and T-41 and
U-9 new; its A-46 and A-47 came back as A-50 and A-51, since pi's rules took A-46 and A-47 in the meantime.)

Removed ids, none reused: T-19 to T-38, C-2, C-3, C-5, U-4, U-5, U-6, A-21 to A-24, A-27 to A-31, A-33, A-39, A-40,
A-43, A-46, A-47. Their text, and their rows in section 8 (each naming the test that observes it), are in
`fd258642:docs/semantics.md`: the subsections "LangGraph" and "OpenCode" of section 3, the LangGraph and OpenCode
clauses of sections 4 and 5, and in section 6 "LangGraph (`@langchain/langgraph` read at 1.7.3 ...)", "Across
frameworks, and model providers", "OpenCode (`@opencode/*` read at 2.2.7, pinned exactly)" and "What OpenCode takes
from the machine". Section 7's rows for T-21, T-24, T-26, T-34, T-37, C-3, U-6, A-32, A-47 are their known limits.

Five kept rules were narrowed to pi and must be widened again: T-1 (the factories), T-7 (which contexts a factory
takes: LangGraph also took a view's), T-9 (the names each integration owns in the key's databases: `restate_langgraph_*`,
the database `opencode`), C-11 (no scope between a model request and a tool, which LangGraph shared with pi) and A-38
(a framework's storage statement rejecting with `CancelledError`). Compare each at `fd258642` and `3cc91b8f`.

### What they stood on in `packages/sessions`

| Hook                                                                                                                                                       | At `3cc91b8f`                                                     |
| ---------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------- |
| `Schema` (the checkpointer's tables, applied where used)                                                                                                   | present                                                           |
| `openScope`, `locateScopes`, `Scope` (LangGraph's callbacks keep a model request and a tool alive; `ctx.suspendable` inside a tool finds the tool's scope) | present                                                           |
| `openScope` held for a whole OpenCode turn (`stoppedBy`), stopped by a cancellation                                                                        | present                                                           |
| `database(ctx.db, 'opencode')`, a second database of the key, with none of the object's schema                                                             | present; the name `opencode` is the author's namespace too (A-32) |
| `ctx.stoppable`, the stop signal (LangGraph's `config.signal`, OpenCode's interrupt)                                                                       | present                                                           |

Nothing they used was removed from sessions; they left `@restatedev/ai` alone.

### The ground moved

(LangGraph's part of what follows is done: its peers are optional again, pi's too, and CI and the nightly run
`turns` for pi and LangGraph.)

They were built on this protocol: `fd258642` is a commit of this branch, after `cefd1cf3`. What changed since is the
package around them:

- The pi integration's peers are required, not optional, now that pi is the only integration
  (`3cc91b8f:packages/ai/package.json`); with three integrations again each framework's peers go back to optional
  (`peerDependenciesMeta`), as at `fd258642`.
- CI and the nightly run `turns` for pi alone; the suites start the runtime image's `restate-server` with the
  protocol's flag (`3cc91b8f:.github/workflows/checks.yml`, `3cc91b8f:.github/workflows/nightly.yml`).
- The suspension checks that ended every e2e suite read the attempt record of the explicit recovery protocol since
  `fd258642` and then changed (`cfdb82e0`, `e76b8b79`): the `turns` checks to restore are those of `3cc91b8f`'s
  `turns.ts` widened to three frameworks, not the old file whole ([testing.md](testing.md#the-closing-checks)).

### What was learned the hard way

From the doc pages, the tests' findings and the rules' limits at `fd258642`:

- **OpenCode finishes a cut-off turn only by resuming it**, which adds a `synthetic` message asking the model to
  continue and fails the tool calls that were running. The model then makes a cut-off call again under a new call id,
  so a key built from the call id (`${ctx.request.id}:${id}`) reaches a new callee invocation: the callee runs twice.
  A tool whose effect must happen once needs an idempotency of its own (`fd258642:docs/ai/opencode.md`, "When things
  go wrong"; the `it.fails` in `fd258642:packages/ai/test/opencode.test.ts`). The layer met the same thing and
  rejoined calls by tool and input ([conversation.md](conversation.md#tool-calls-once-the-call-records)).
- **OpenCode has no hook at a model request's or a tool's end**, so a whole turn runs in one stoppable scope:
  `ctx.suspendable` in an OpenCode tool does nothing (U-6), and a tool's call holds the process.
- **OpenCode's own retries stop at 10 per step** (about 84 s), after which `ask` rejects terminally; a plugin's
  `retry` hook can shorten them, not extend them. LangGraph instead fails the attempt and Restate retries, so the three
  integrations disagreed on a failed model request (section 7, T-24, T-15, T-33).
- **A turn left by an invocation that was never retried is resumed by OpenCode's next boot**, and the next message
  joins it; its tools run under the next invocation's `ctx`, so their keys carry the next request id (T-34, C-8). pi
  aborts such a run (`abortLeft`); OpenCode had no equivalent.
- **A cancellation after a prompt was submitted and before OpenCode took it up leaves it queued**: the next turn asks
  the model the cancelled message first, alone (C-3, C-10, A-43).
- **A table of the author's in the database `opencode`** makes every boot fail with a plain `Error`, retried without
  end (A-32).
- **`delivery: 'queue'` does not join a running turn**: OpenCode promotes a queued prompt only at the idle boundary,
  as a new turn of the same drain; `'steer'` joins at the next step (the `it.fails` "d: a prompt queued ..." in
  `fd258642:packages/ai/test/opencode-db.test.ts`).
- **OpenCode's boot reads the machine's AWS and gcloud configuration** through its Bedrock and Vertex plugins, and
  stores the working directory as the session's location, whatever `machine` says (A-47, T-38).
- **LangGraph finds its retry by the message's id in the thread**: a graph that removes the message asks it again
  (T-21). Its `ask` answers a cut-off turn's open tool calls with a synthetic error `ToolMessage` ("This tool call was
  cancelled before it finished."), because a provider refuses a request with an unanswered call (T-26).
- **LangGraph's errors a retry would meet again are terminal**: `GraphRecursionError`, `InvalidUpdateError`,
  `EmptyInputError`, and a model request a provider refused (an error `KeepRunAlive.handleLLMError` marked, with an
  HTTP status of 4xx but 408, 409, 425 and 429, or LangChain's `ContextOverflowError`), its `TerminalError` naming the
  status only (`terminalOf`); every other error is retryable.
- **The checkpointer matches lists of rows with `IN (VALUES (?, ?), ...)`**: the database refuses an expression more
  than 100 deep ([lessons.md](lessons.md#pitfalls-of-the-database)).
- **A LangGraph view whose session was reopened lacks the checkpointer's tables** on a key whose stored database has
  none (T-37).

### Known problems at the time of removal

- `fd258642:packages/ai/test/opencode.test.ts`: `it.fails('finishes a turn its attempt died in without asking the
  model again')`: OpenCode asks the model a third time and makes the transfer again under a new idempotency key.
- `fd258642:packages/ai/test/opencode-db.test.ts`: `it.fails("d: a prompt queued (delivery 'queue') while a drain
  runs joins that turn at its next step")`: what OpenCode does, recorded as a test that fails.
- The open rows of section 7 above.

### A checklist to bring them back

1. Restore the files of `14df931d` from `fd258642` (`git checkout fd258642 -- <paths>` for the code, tests, fakes,
   e2e services, examples and the two doc pages in the table above); they come back under `packages/ai` and `docs/ai`,
   which are `packages/agents` and `docs/agents` today.
2. Re-apply `79e72468` backwards for `packages/agents/package.json` (exports, `publishConfig`, optional peers and
   `peerDependenciesMeta`, dev dependencies), `fd258642:packages/ai/vitest.config.ts`, the examples' and e2e's
   `package.json`, and regenerate the lockfile.
3. Restore their cases in the shared tests (`stop`, `suspendable`, `tools`, `closure`, `fakes/slow.ts`) and in
   `packages/examples/docs/tools-work.ts`.
4. Widen `packages/e2e/turns.ts` back to three frameworks on top of its present closing checks, and the LangGraph and
   OpenCode arms of `real-model.ts` and `packaging.ts`.
5. Re-add the rules from `fd258642:docs/semantics.md` under their old ids, widen T-1, T-7, T-9, C-11 and A-38, and
   regenerate section 8, so that every id the document defines has its row there and every Source names a file
   and a symbol that exist.
6. Restore the text of `docs/agents/{README,limits,tools,turns}.md`, `packages/agents/README.md`, the root `README.md` and
   `coverage.md` from `fd258642`.
7. Run `pnpm --filter ./packages/agents test` and `pnpm --filter e2e turns`; the two `it.fails` above should still
   fail as recorded, or be fixed and turned into tests.

### LangGraph brought back

The checklist above was followed for LangGraph alone (OpenCode's code, rules, tests and peers stay out). The code,
tests, examples and page came back from `fd258642` under `packages/agents` and `docs/agents`, and were brought up to
what changed since:

- **Names.** `@restatedev/agents/langgraph`; the checkpointer's schema is `restate_langgraph` (was
  `restate-ai.langgraph`; nothing was released with it, so no compatibility). pi keeps no named `Schema`, so the name
  follows the tables' prefix, `restate_langgraph_`, as pi's tables are `restate_pi_`.
- **`ask(message, { requestId })`**, as pi's: the `HumanMessage`'s id is the request id, by default `ctx.request.id`.
  The lookup is per id: the run of the thread's last human message, with tasks pending, is resumed; any other message
  found returns its run's answer (the message before the next human message). `fd258642` returned the thread's last
  message and resumed whatever was pending whenever the id was found, which with several ids in one invocation would
  give the first `ask` of a retry the second's run.
- **Guards removed**, as none of them is LangGraph's own: the one-`ask`-per-closure `TerminalError` (T-3 today), the
  `TerminalError` for `ask` in a view (a view's closure has no `ask` now, as its type said), and the `TerminalError`
  for an app compiled with another checkpointer or none (the app is used as it is; without one LangGraph's own
  `No checkpointer set` is what fails, retried). The use-after-end `Error` (T-4) stays, as pi's does.
- **Spans** (T-40): `KeepRunAlive` shows each node's run, model request and tool call as a span, from LangChain's
  callbacks; side by side, since nothing runs inside a span opened from a callback. Shown to observe only by comparing
  Restate's records of `test/langgraph-spans.test.ts` with the spans and without them, span events stripped.
- **Peers**: every framework's peers optional again (`peerDependenciesMeta`), pi's included, at `fd258642`'s
  LangGraph versions.
- **LangGraph's own behaviour, newly recorded:** LangGraph's `ToolNode` runs no tool call whose id a tool message of the thread answers
  (A-49), so a model that reuses a cut-off call's id has that call skipped; the slow test model's fixed call id did
  that in the e2e suite, and now gives each call an id of its own. Two `ask`s at once on one thread are two runs from
  one checkpoint, and the thread keeps the one stored last (T-3).

### OpenCode brought back

The checklist above was followed for OpenCode (DeepSeek stays out). The code, tests, fakes, e2e service, examples
and page came back from `fd258642` under `packages/agents` and `docs/agents`, first on OpenCode 2.2.7 as `fd258642`
had it, then on 2.4.5 ([below](#opencode-227-to-245)), and were brought up to what changed since:

- **Names.** `@restatedev/agents/opencode`. OpenCode's database is still the key's database `opencode`: nothing was
  released under another name, and the name is the author's namespace (A-32).
- **`ask(message, { requestId })`**, as pi's and LangGraph's: the message id is `msg_` + the request id, as it is, by
  default `ctx.request.id`. One id is one turn: a second `ask` under an id the session holds waits for that turn and
  returns its answer.
- **Guards**, each of `fd258642` with what became of it:
  - the one-`ask`-per-closure `TerminalError`: removed (one id, one turn, T-3);
  - the request id's characters outside `[A-Za-z0-9_-]` turned into `_`: removed. OpenCode takes any message id that
    starts with `msg_`, and the transform made two ids one (`a.b`, `a_b`);
  - `answerOf`'s plain `Error` for a turn that went idle `succeeded` without a reply: removed; such a turn answers `''`;
  - `answerOf`'s plain `Error` for a message not in the session: kept, as OpenCode's own read of a missing message
    fails; it keeps `ask` from returning another turn's answer;
  - `TerminalError('unanswered: <outcome>')` for a turn that ended otherwise: kept, OpenCode's outcome, as pi's
    `unanswered: <reason>`;
  - the use-after-end `Error` (T-4): kept, as the other two keep theirs;
  - `openOpenCode`'s `Error` for a workerd replacement of a node it could not read: removed; with OpenCode's packages
    pinned exactly, a replacement whose source is not read is kept as it is;
  - the SQL client's refusal of a nested transaction and of `executeStream`: kept, what the key's database gives (a
    transaction inside one is refused by `ctx.db` too), not a check of what OpenCode does;
  - `SessionRestart`'s `maxAttempts: Infinity`: kept, as pi's `restartLimit: Infinity` (Restate's retry policy
    decides);
  - the `TerminalError` of `database()` in a view: the sessions package's, not the integration's.
- **A tool's effect lands once** (U-9). OpenCode gives a tool its call id and its assistant message id
  (`sessionID`, `agent`, `messageID`, `id`), and both are new for the call the model makes again after a resume, as
  observed with a probe on 2.2.7 and on 2.4.5. What the call made again shares is the invocation and, as models make
  it, the input: the examples key a call by `${ctx.request.id}:${JSON.stringify(input)}`, and `turns.ts` check 13 shows
  the callee invoked once across a kill and a resume on a Restate server. OpenCode hands `execute` the input as the
  tool's schema parsed it, so a call made again with its fields in another order, or with a field the schema does not
  take, has the same key (`opencode.test.ts`, the `[U-9]` test of the examples' key). The `it.fails` "finishes a turn its attempt
  died in without asking the model again" still fails, for the model being asked a third time (OpenCode's resume),
  not for the key any more; the passing test beside it asserts the key is the same.
- **Spans** (T-41). OpenCode gives a plugin both places: its `model.request` hook opens a model request (its
  `session.step.started` event comes only once the response has begun, so a span opened there missed the wait for it,
  as the first pictures showed), and the `session.step.streamed`, `session.step.ended`, `session.step.failed` and
  `session.retry.scheduled` events end it, and the tool hooks
  `execute.before` and `execute.after` bound a tool call. A plugin of the factory's own opens the spans from them. The
  `fetch` option was not used: OpenCode's AI SDK models (the scripted one among them) make no request through it
  unless the provider uses the fetch it is given, and the fetch does not know the model.
- **U-6, rechecked.** "OpenCode has no hook at a tool's end" was not so at 2.2.7: `execute.after` is one, and the step
  events end a model request. The turn still runs in one scope, because a suspended tool call could not be picked up
  again: the next boot fails every running call as interrupted.
- **Peers.** Optional, as every framework's, and pinned exactly (`@opencode/*` 2.4.5 and `effect` 4.1.0): OpenCode's
  packages require each other and `effect` at exact versions.
- **The two `it.fails`** known at removal still fail as recorded, on 2.2.7 and on 2.4.5: "finishes a turn its attempt
  died in without asking the model again" (`opencode.test.ts`) and "d: a prompt queued (delivery 'queue') while a drain
  runs joins that turn at its next step" (`opencode-db.test.ts`).

### OpenCode 2.2.7 to 2.4.5

What the integration stands on, read in both versions and run against both:

- **Still holds:** the boot through `OpenCode.create` with replacements, `ServerWorkerd.replacements` and
  `serverOptions`, the `LayerNode.Replacement` record of a replacement's node; the database seam
  (`Database.layerFromClient` over an Effect `SqlClient`, OpenCode's migrations on it, the `@opencode/Global` key, so no
  login is imported); `SessionRestart.layer({ maxAttempts })` and its sweep's synthetic "The server restarted while you
  were working…" message; `session.prompt` with `id`, `delivery: 'queue'`, `resume: true`, and message ids that need
  only the prefix `msg_`; the plugin and tool interfaces the examples use (`tool.transform`, `editor.add`, `execute`'s
  `{ id, signal }`); the `execute.before` and `execute.after` hooks and the step events the spans read; a model request
  made with no abort signal of its own (A-31); ten retries per step (T-33); the call id and the assistant message id new
  for a call made again (U-9).
- **OpenCode changed: instruction files.** Before: with `machine: true` the `AGENTS.md` files and an `opencode.json`'s
  instruction files reached the model, and with `machine: false` a config's `instructions` by absolute path. Now none
  is read: OpenCode's instruction plugin reads through the host environment, which the workerd profile replaces with
  an unavailable one. T-38, A-50; the two `opencode-machine.test.ts` tests that read them now assert none.
- **OpenCode changed: a lease row.** Before: a boot on a database already migrated made no commit. Now every boot, a
  reader's included, writes a row of its own in `kv` and the host's close deletes it: a history read commits twice,
  and the close makes a statement after `ask` returned, which takes a cancellation owed then (its failure ignored, the
  invocation answers). T-6, A-25, C-9; the `[T-6][T-35]` read test and the first `[C-9]` test of `opencode.test.ts`.
- **OpenCode changed: background statements after the boot** (that lease, its automations' queries). Before: a
  cancellation owed after the boot went to `ask`'s first statement. Now one of these may take it, and OpenCode ignores
  its failure: `ask` creates the session and submits the prompt, and the scope `stoppedBy` opens ends the turn. C-11,
  A-38; the `[C-11]` "after the boot" test.
- **OpenCode changed: a tool that read its signal is let stop on its own.** Before: the interrupt ended the turn at
  once, whatever the tool did. Now a tool that read the `signal` of its context (destructuring the context reads it) is
  waited for, about 5 s at most (observed), and its result is the call's; one that never read it is interrupted at
  once. C-5, A-29; the `[C-5][A-29]` OpenCode test of `tools.test.ts`.
- **Observed differently: a message after a left turn.** At 2.2.7 the `turns` suite saw the next invocation's prompt
  join the resumed turn's next model request; at 2.4.5 it sees the prompt stored after that request went out, so the
  resumed turn runs to its end, with an answer of its own, and the new message follows in the same drain. Both are A-30
  as written; the unit host still sees the first. T-34, A-30; `turns.ts` checks 17 and 27 accept either and say which.
- **OpenCode changed: `InstructionBuiltIns.load` takes the session's working directory.** `openOpenCode`'s filter of
  the environment block passes it on.
- **OpenCode changed: the workerd profile's `Workspace` schedules a Durable Object's alarm** when it goes idle, through
  the profile's `storage`. `openOpenCode` gives it an alarm that does nothing.
- **OpenCode changed: durable tools.** 2.4 adds `Tool.durable` (a call in phases, `start`, `wait`, `cancel`, its data
  JSON) and lets a restarted server take over a running call of a tool listed in `SessionRestart.DurableTools` (empty
  by default) instead of failing it. Not used: a tool's call made again is still the model's (U-9). A-28.
- **OpenCode changed: the directories its boot makes** without the XDG variables: `~/.cache/opencode` alone in a
  container's run, where 2.2.7 made its data, state and temporary directories too. A-51. Its AWS and gcloud reads are the
  same (`strace` in a container, `machine: false`).

## DeepSeek

### What it was and what it was for

The DeepSeek Harness (`@deepseek-ai/dsh-*`), an event-sourced agent runtime whose persistence is a seam: a session
is an append-only log of events. In the agents layer (`deepseek.agent(...)`, `@restatedev/agents/deepseek`) it was a
framework with its own history, copied into the turn at each flush ([frameworks.md](frameworks.md#deepseek-harness)).
`@restatedev/ai` later had a thin DeepSeek integration of its own, `@restatedev/ai/deepseek`.

### Where the last working code is

- **The layer's**: `ec8ab42d:packages/agents/src/deepseek/index.ts`, `ec8ab42d:packages/agents/src/deepseek/persistence.ts`
  (`SqlSessionPersistence`, tables `restate_deepseek_sessions` and `restate_deepseek_events`),
  `ec8ab42d:packages/agents/src/deepseek/barriers.ts`, `ec8ab42d:packages/agents/src/deepseek/README.md`; tests
  `ec8ab42d:packages/agents/test/deepseek.test.ts`, `ec8ab42d:packages/agents/test/deepseek-barriers.test.ts`,
  `ec8ab42d:packages/agents/test/deepseek-commits.test.ts`, `ec8ab42d:packages/agents/test/fakes/deepseek.ts`; the
  example `ec8ab42d:packages/examples/basic/deepseek.ts`; its arm of `ec8ab42d:packages/e2e/crash.ts`. The same files
  are at `6bee9fec`, where the record's other pages cite them. Removed with the layer (`57886b34`, brought onto this
  branch by `8f701bb1`).
- **`@restatedev/ai/deepseek`**: in no commit of the repository. It was added and removed within the history that
  `57886b34` squashed; `57886b34:packages/ai/src/` has no `deepseek`. What it was is known only from what the
  record's pages said when they were written (DeepSeek's `abandon` and `writeNow`, the schema `restate-ai.deepseek`).
  To bring it back, start from the layer's adapter, `ec8ab42d:packages/agents/src/deepseek/persistence.ts`.

### What it stood on, and the ground moved

`Schema` (present), `ctx.working` around each model request through the harness's `llm/stream` hook (now any scope,
S-8), and, in the layer, the hooks of [sessions-seams.md](sessions-seams.md) (the copy into the turn in each flush's
transaction, the barriers that made the harness's own flushes soft before each effect). On this branch: no outbox, a
commit is one atomic group; heartbeats only in scopes, so a harness wait outside a model request lets the attempt go
silent; `ctx.suspendable` exists for a tool's call.

### What was learned the hard way

In [frameworks.md](frameworks.md#deepseek-harness) and [lessons.md](lessons.md#pitfalls-of-the-frameworks): asking
again must answer with the reply to the ask; mount compaction or the input grows until a request overflows; a call
made again after a crash comes back under a new id, so approvals and Restate calls must rejoin by tool and input;
the harness closes an interrupted harness turn and is followed up with `CONTINUE`, which costs a model request on
every resume; whether `abandon()` always wins against a flush of a tool's error result was not verified.

### Known problems at the time of removal

None recorded in code at `ec8ab42d` beyond those of [frameworks.md](frameworks.md#deepseek-harness) ("Not uniform").

### A checklist to bring it back

1. Start from `ec8ab42d:packages/agents/src/deepseek/persistence.ts` as the storage of a thin `withDeepSeek` factory
   shaped like `withPi` (`3cc91b8f:packages/ai/src/pi/factory.ts`), its schema named `restate-ai.deepseek`.
2. Keep the harness's model requests in `ctx.stoppable`, and its tool calls in scopes a `ctx.suspendable` can find.
3. Port the layer's tests (`deepseek.test.ts`, `deepseek-commits.test.ts`) to the factory, on `sqlAttempt`, and add
   DeepSeek to `packages/e2e/turns.ts`.
4. Write its rules in `docs/semantics.md` with new ids (it never had any), and its page under `docs/agents/`.
