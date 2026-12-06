# OpenCode

This page shows how to run OpenCode, embedded in the handler, on a session
object with `withOpenCode`: its turns, each under a request id, its history,
tools given by plugins, and what OpenCode is and is not shown of the machine
it runs on. It also says what a crash, a retry and a cancellation do to an
OpenCode turn. The code on this page is one file you can run,
[`packages/examples/docs/opencode-teller.ts`](../../packages/examples/docs/opencode-teller.ts);
its top comment has the commands. Once it runs and is registered:

```sh
curl localhost:8080/opencode_teller/alice/chat --json '"Please move 5 from account 1 to account 2"'
curl localhost:8080/opencode_teller/alice/chatWithId --json '{"id": "order-7", "message": "Please move 4 from account 1 to account 3"}'
curl -X POST localhost:8080/opencode_teller/alice/history
curl localhost:8080/books/main/moves    # each transfer, recorded once
```

## Install

The released `@restatedev/agents` (0.13.0) has pi and LangGraph:
`withOpenCode` is in this repository's `main`, and comes to npm with the next
release. Until then, pack `@restatedev/agents` from a checkout of `main`, with
Node 24 and pnpm (`corepack enable`); the package is TypeScript, so no Rust
toolchain is needed:

```sh
pnpm install
pnpm --filter @restatedev/agents pack --pack-destination /tmp/packs
```

In your project, install that tarball with `@restatedev/sessions` from npm
and OpenCode's packages, at exactly these versions:

```sh
npm install @restatedev/sessions /tmp/packs/restatedev-agents-0.13.0.tgz @opencode/core@2.4.5 @opencode/plugin@2.4.5 @opencode/sdk@2.4.5 @opencode/server@2.4.5 effect@4.1.0
```

OpenCode's packages require each other, and `effect`, at exact versions, so
`@restatedev/agents` names them exactly: another version is not the one this
package was read and tested against. Add `zod` for a tool's input:
`npm install zod`. pi's and LangGraph's packages are not needed: each
integration's framework is an optional peer of `@restatedev/agents`.

Restate runs from its image, and the service is registered as in getting started
([run it](../getting-started.md#run-it)).

## The model's key

OpenCode's providers read their key from the environment of the process that
serves the session object, not from Restate: the OpenAI provider reads
`OPENAI_API_KEY`, the variable OpenCode's model catalogue names for it. Set it
where you start the service:

```sh
OPENAI_API_KEY=… node docs/opencode-teller.ts    # from packages/examples
```

A key can also be given in `config` (OpenCode's `opencode.json`, inline). A
wrong key fails the model request, which OpenCode does not retry, and the turn
ends with a `TerminalError` ([when things go wrong](#when-things-go-wrong)).

## Configure once

`withOpenCode(options)` runs once, at module scope. It returns
`opencode(ctx, closure)`, which you call in a handler.

<!-- from: packages/examples/docs/opencode-teller.ts#factory -->

```ts
const opencode = withOpenCode({
  config: { default_agent: 'build' },
  model: { providerID: 'openai', id: 'gpt-6-sol' },
  agent: 'build',
  plugins: (ctx) => [tools(ctx)],
});
```

OpenCode keeps its own database: the key's database named `opencode`, beside
`ctx.db`. OpenCode boots only on a database that is empty or its own, so put
no table of yours in `opencode`: its boot then fails with a plain `Error` on
every attempt, which Restate retries without end.

## A turn

<!-- from: packages/examples/docs/opencode-teller.ts#chat -->

```ts
chat: (ctx, message: string) => opencode(ctx, ({ ask }) => ask(message)),
```

`ask(message)` boots OpenCode, creates the session if it is missing, submits
the prompt under the message id `msg_` + the request id, and returns the
text of the turn's last reply (`''` for a turn that ended with none). A
retried attempt finds the message and waits for its turn. A turn that does
not succeed rejects `ask` with `TerminalError('unanswered: <outcome>')`, the
outcome OpenCode stored (`failed`, `interrupted`).

In Restate's UI (the invocation's page, Waterfall tab) each step of a turn is
a span of its own: each model request `model <provider>/<model id>`
(`model openai/gpt-6-sol`), named for the model OpenCode reports, and each
tool call `tool <name>` (`tool transfer`). A model request lasts from the
moment OpenCode makes it to the end of its response; a tool call from OpenCode's hook
before it runs to the one after. A step that fails ends its span with
OpenCode's error (up to 1000 characters); a tool call that fails, with the
tool's. The spans are side by side, not nested: OpenCode's events and hooks
open them, and nothing runs inside one, so what a tool does (a call to
another service, a commit) is shown beside them. OpenCode reports a
response's end by an event a moment after it happens, so a model request's
span may end a moment after its step's first tool call started. A span left
open when the closure ends (a cancellation, a crash) ends as "not ended". The
spans only show the turn: OpenCode makes the same requests with them.

### The request id

`ask(message, { requestId })` submits the message under the id `msg_` +
`requestId`, as it is; without it, the invocation id (`ctx.request.id`),
which is the same on every attempt. That is what a retry needs: a handler
runs again from its first line after a crash, and its `ask` finds the
message of the attempt before by its id, instead of submitting it again.

- **In one attempt**, a second `ask` under an id the session holds, the
  default included, in the same closure or another, gets the answer of that
  message's turn, and its own message is not submitted. To ask again in one
  invocation, pass another `requestId`.
- **Across attempts**, the same id is the retry: OpenCode's boot resumes the
  cut-off turn, and `ask` waits for it.
- **Across invocations**, an id the session holds returns the answer of that
  message's turn, whichever invocation asked it: an id of your own (an order
  number, a client's message id) makes a message idempotent.

A message under an id of the caller's, given with the message:

<!-- from: packages/examples/docs/opencode-teller.ts#request-id -->

```ts
// The caller's own id (an order number): asked again under it, by a retry or by another invocation, the message
// gets the answer of its first turn, and makes no second turn.
chatWithId: (ctx, { id, message }: { id: string; message: string }) =>
  opencode(ctx, ({ ask }) => ask(message, { requestId: id })),
```

Sent twice, it is answered twice with the same text, and the second
invocation makes no model request and no transfer. Asks under different ids
in one closure are answered one after the other: OpenCode queues a prompt
while its session runs a turn.

## History

<!-- from: packages/examples/docs/opencode-teller.ts#history -->

```ts
history: (ctx) =>
  opencode(ctx, async ({ messages }) =>
    (await messages()).flatMap((m) =>
      m.type === 'user' || m.type === 'assistant' ? [{ role: m.type, text: m.text ?? text(m) }] : [],
    ),
  ),
```

`messages()` returns the session's messages, oldest first, `[]` for a key
never written. It boots a host that resumes no turn, reads, and closes it; the
boot writes a lease row of OpenCode's, which the close deletes, so a read
commits twice and changes no message. It is read in a handler, not a view: the boot migrates the database `opencode`,
and a view cannot open it. So a history read waits behind a running turn of
its key. The list holds OpenCode's other messages too (a turn's `idle`
marker, a `synthetic` continue message after a crash). `OpenCodeMessage`
names the fields this package reads.

## Tools

A tool reaches OpenCode through a plugin. `plugins` can be a function of the
invocation's `ctx`, called once per invocation, before the closure runs.

<!-- from: packages/examples/docs/opencode-teller.ts#plugin -->

```ts
const tools = (ctx: restate.SessionContext): Plugin.Plugin => ({
  id: 'teller.tools',
  async setup(plugin) {
    const transform = await plugin.tool.transform((editor) => {
      // None of OpenCode's built-in tools.
      for (const { id } of editor.list()) editor.remove(id);
      editor.add({
        name: 'transfer',
        description: 'Move an amount of money from one account to another.',
        input: z.object({ from: z.number(), to: z.number(), amount: z.number().min(1) }),
        options: { codemode: false },
        // What OpenCode's resume of a cut-off call keeps: not the call's id, but the invocation and the input.
        execute: async (move) => {
          const idempotencyKey = `${ctx.request.id}:${JSON.stringify(move)}`;
          return { content: await ctx.rpc(books, 'main', { idempotencyKey }).transfer(move) };
        },
      });
    });
    return () => transform.dispose();
  },
});
```

- **The key.** OpenCode finishes a turn a crash cut off by resuming it: it
  fails the tool calls that were running, and the model makes a cut-off call
  again under a new call id, in a new assistant message (the two ids OpenCode
  gives the tool). What the call made again shares with the cut-off one is
  the invocation and, as models make it again, the input. So the tool's key
  is `ctx.request.id` and the input: the call made again reaches the cut-off
  call's callee invocation, and the transfer happens once. The key gives up
  three things. Two calls of the tool with the same input in one invocation
  (in one turn, or under two request ids) are one callee invocation, the
  second getting the first's answer. A call the model makes again with
  another input is a new one. And a turn left by an invocation that was never
  retried is resumed by the next invocation, whose request id differs
  (below). A tool whose effect must happen once whatever the model does needs
  an idempotency of the effect's own.
- OpenCode runs the whole turn in one stoppable scope: every model request
  and every tool, its calls included, keeps the attempt alive.
- So `ctx.suspendable` in a tool has no effect: the invocation never suspends
  during a turn, and a tool's call holds the process for as long as it takes.
  OpenCode tells a plugin where a call starts and ends, but a suspended call
  could not be picked up again: the next attempt's boot fails every running
  call as interrupted.
- A cancellation interrupts the turn; a tool gets that as the `signal` of its
  `execute`'s second argument. A tool that reads `signal` (destructuring the
  argument reads it) is let stop on its own: OpenCode waits for it to settle,
  about 5 s at most, before the turn ends; a tool that never reads it is
  interrupted at once.
- A plugin decided per call is pushed onto the closure's `plugins`, before
  the first `ask` or `host()`.

## When things go wrong

- **The attempt dies, anywhere in the turn.** The next attempt's boot resumes
  the turn: OpenCode adds a message asking the model to continue (role
  `synthetic`), fails the tool calls that were running, and asks the model
  again. A tool call the crash cut off is lost; if the model calls the tool
  again, the call has a new id, and the tool's key (above) reaches the cut-off
  call's callee invocation.
- **A model request fails.** OpenCode retries it inside the attempt when it
  deems the error retryable: up to 10 retries per step, about 84 s in all.
  Then, or at once for an error it does not retry (a provider's 400, a wrong
  key), `ask` rejects with `TerminalError('unanswered: failed')`, which
  Restate does not retry; the provider's message is on the model request's
  span. A plugin's `retry` hook can shorten the delays or stop the retries,
  not go past 10. pi and LangGraph handle a failed request differently
  ([limits](limits.md#across-the-frameworks)).
- **The invocation is cancelled.** The turn is interrupted, and the
  invocation ends with `CancelledError`. A response that streams stops; one
  not yet streaming is aborted only when the host closes, at the closure's
  end, and not at all if the provider has a `fetch` of its own. The history
  holds the message and the part of the reply streamed so far. A tool that
  read its signal and ignores it delays the end by about 5 s, and runs on. A cancellation after the prompt was submitted
  and before OpenCode took it up leaves the prompt queued: the next turn asks
  the model that message first, alone, then its own.
- **A turn left by an invocation that was never retried** (cancelled between
  attempts, killed) is resumed by the next boot, not aborted. The next message
  is answered in its drain: it joins the resumed turn's next model request, or,
  when that request went out first, follows the resumed turn's end, the left
  turn then getting an answer of its own; either way the new message's request
  holds the left message, the continue message and the new one. The left turn's tools run under the
  next invocation's `ctx`, so their keys carry the next request id, and a call
  the left turn made can be made again.

[Turns](turns.md) compares these outcomes with pi and LangGraph.

## What OpenCode is shown of the machine

With the default `machine: false`, nothing OpenCode finds on the machine
reaches the model: no skill, `AGENTS.md`, `opencode.json` or instruction file
of the home, OpenCode's config directory, the system directory or the working
directory, no environment block (the working directory's path, the platform),
and no environment variable. The model is told what the plugins and `config`
say, besides OpenCode's own prompts and skills and today's date.

`machine: true` gives OpenCode its own discovery back: the skills of
`~/.claude/skills`, `~/.agents/skills` and OpenCode's config directory
(`~/.config/opencode`), and of the working directory's `.claude`, `.agents`
and `.opencode`; its config files; and the environment block. OpenCode reads
instruction files (`AGENTS.md`, `CLAUDE.md`, the files a config's
`instructions` name) through the host's environment, which OpenCode's
embedded profile does not give it: none is read, `machine` or not. Put
instructions in `config` or an agent's prompt.

Either way, the logins of an OpenCode command line (its `auth.json`) are
never read or copied into the key's database. What OpenCode still does with
the machine, whatever `machine` says:

- It takes a provider's key from the environment variable the provider names
  (or from `config`), and replaces `{env:NAME}` in the config with that
  variable.
- Its boot creates OpenCode's directories (under the home where the XDG
  variables are unset), and stores the working directory as the session's
  location, in the key's database.
- Through OpenCode's Amazon Bedrock and Google Vertex plugins, it reads the
  machine's AWS and gcloud configuration and credential files
  (`~/.aws/config`, `~/.aws/credentials`, gcloud's configurations), when they
  are there, into memory, as the options of a login form; nothing of them
  reaches the model or the database. Run the service where those files are
  not, or are the deployment's own.

## Options

| Option    | What it is                                                                                   |
| --------- | -------------------------------------------------------------------------------------------- |
| `config`  | OpenCode's config (`opencode.json`), inline.                                                 |
| `model`   | The session's model, `{ providerID, id }`, as the session is created.                        |
| `agent`   | The session's agent.                                                                         |
| `session` | The session id. Default `'ses_main'`.                                                        |
| `plugins` | OpenCode plugins (models, tools, agents), or `(ctx) => plugins`, called once per invocation. |
| `machine` | Whether OpenCode takes what it finds on the machine (above). Default `false`.                |
| `fetch`   | The fetch for OpenCode's HTTP requests, model requests included. Default `globalThis.fetch`. |
| `fence`   | Once `closed`, every statement fails. For tests.                                             |

## What the closure gets

Fresh for each invocation, and ended with the closure:

| Name         | What it is                                                                                   |
| ------------ | -------------------------------------------------------------------------------------------- |
| `plugins`    | The options' plugins, a fresh array. Push more before the first `ask` or `host()`.           |
| `ask`        | One turn of the session, under `requestId` (default: the invocation id). Returns its answer. |
| `messages()` | The session's messages.                                                                      |
| `host()`     | OpenCode's host, booted for writing. `ask` uses the same one.                                |

Nothing is booted until the closure uses it, and what it booted is closed when
the closure ends. A use after that rejects with a plain `Error`.

## OpenCode's own host

`host()` is for OpenCode's API beyond one turn: `host.client` is OpenCode's
client, and `host.call(effect)` runs one of its calls. Its boot resumes the
turns left claimed in the database. OpenCode's client types do not reach this
package, so `host.client` is typed `any`. For a host you boot yourself, the
package exports the pieces (`openOpenCode`, `database`, `stoppedBy`); the
[package README](../../packages/agents/README.md#opencode) lists them. A host
you boot yourself shows no spans.

## Exactly

- [T-1 to T-9](../semantics.md#the-factory): the factory, a turn,
  `messages()`.
- [T-27 to T-36, T-38](../semantics.md#opencode): the host, the boot's
  resume, `ask`, model failures, `machine`.
- [T-41](../semantics.md#opencode): the spans of a turn.
- [C-3, C-5, C-8, C-9, C-10](../semantics.md#4-cancellation-of-a-turn):
  OpenCode cancelled.
- [U-6, U-7, U-9](../semantics.md#5-suspension-in-a-turn): no suspension in
  an OpenCode tool, and a tool's key.
- [A-32](../semantics.md#authors-and-model-providers): a table of yours in
  `opencode`.
- [A-50, A-51](../semantics.md#what-opencode-takes-from-the-machine): what
  OpenCode takes from the machine.
- [T-34, C-3, U-6, U-9, A-32, A-51](../semantics.md#7-known-limits-and-open-decisions):
  known limits.
