# OpenCode

This page shows how to run OpenCode 2.2, embedded in the handler, on a
session object with `withOpenCode`: one turn per invocation, its history,
tools given by plugins, and what OpenCode takes from the machine it runs on.
It also says what a crash, a retry and a cancellation do to an OpenCode turn.

## Install

```sh
npm install @restatedev/sessions @restatedev/ai @opencode/core@2.2.7 @opencode/plugin@2.2.7 @opencode/sdk@2.2.7 @opencode/server@2.2.7 effect@4.1.0
```

The example's tool takes a `zod` schema.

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
the prompt under the message id `msg_` + `ctx.request.id`, and returns the
text of the turn's last reply. A retried attempt finds the message and waits
for its turn. One `ask` per closure: a second rejects with a
`TerminalError`. A turn that does not succeed rejects `ask` with
`TerminalError('unanswered: <outcome>')`.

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
never written. It boots a host that resumes no turn, reads, and closes it. It
is read in a handler, not a view: the boot migrates the database `opencode`,
and a view cannot open it. The list holds OpenCode's other messages too (a
turn's `idle` marker, a `synthetic` continue message after a crash).
`OpenCodeMessage` names the fields this package reads.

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
        // A call the model makes again after a crash has a new id, and so a new key.
        execute: async (move, { id }) => ({
          content: await ctx.rpc(books, 'main', { idempotencyKey: `${ctx.request.id}:${id}` }).transfer(move),
        }),
      });
    });
    return () => transform.dispose();
  },
});
```

- OpenCode has no hook at a model request's or a tool's end, so the whole
  turn runs in one stoppable scope: every model request and every tool,
  its calls included, keeps the attempt alive.
- So `ctx.suspendable` in a tool has no effect: the invocation never suspends
  during a turn, and a tool's call holds the process for as long as it takes.
- A cancellation interrupts the turn; a tool gets that as the `signal` of its
  `execute`'s second argument.
- A plugin decided per call is pushed onto the closure's `plugins`, before
  the first `ask` or `host()`.

## When things go wrong

- **The attempt dies, anywhere in the turn.** The next attempt's boot resumes
  the turn: OpenCode adds a message asking the model to continue (role
  `synthetic`), fails the tool calls that were running, and asks the model
  again. A tool call the crash cut off is lost; if the model calls the tool
  again, the call has a new id, so a key built from the call id reaches a new
  callee invocation: the callee runs twice. A tool whose effect must happen
  once needs an idempotency of its own.
- **A model request fails.** OpenCode retries it inside the attempt when it
  deems the error retryable: up to 10 retries per step, about 84 s in all.
  Then, or at once for an error it does not retry, `ask` rejects with
  `TerminalError('unanswered: failed')`, which Restate does not retry. A
  plugin's `retry` hook can shorten the delays or stop the retries, not go
  past 10.
- **The invocation is cancelled.** The turn is interrupted, and the
  invocation ends with `CancelledError`. A response that streams stops; one
  not yet streaming is aborted only when the host closes, at the closure's
  end, and not at all if the provider has a `fetch` of its own. The history
  holds the message and the part of the reply streamed so far. A tool that
  ignores its signal runs on. A cancellation after the prompt was submitted
  and before OpenCode took it up leaves the prompt queued: the next turn asks
  the model that message first, alone, then its own.
- **A turn left by an invocation that was never retried** (cancelled between
  attempts, say) is resumed by the next boot, not aborted. The next message
  joins it: one model request holds the left message, the continue message
  and the new one, and is answered once. The left turn's tools run under the
  next invocation's `ctx`, so their keys carry the next request id.

[Turns](turns.md) compares these outcomes with pi and LangGraph.

## What OpenCode takes from the machine

With the default `machine: false`, nothing OpenCode finds on the machine
reaches the model: no skill, `AGENTS.md`, `opencode.json` or instruction file
of the home, OpenCode's config directory, the system directory or the working
directory, and no environment block (the working directory's path, the
platform). The model is told what the plugins and `config` say, besides
OpenCode's own prompts and skills and today's date. A config's `instructions` are read by
absolute path or URL, not by a relative path.

`machine: true` gives OpenCode its own discovery back, for a coding agent in
a checked-out repository: the skills of `~/.claude/skills`,
`~/.agents/skills` and OpenCode's config directory (`~/.config/opencode`),
and of the working directory's `.claude`, `.agents` and `.opencode`; the
`AGENTS.md` files from the working directory up to the home; the instruction
files an `opencode.json` names; and the environment block. It
reads no `CLAUDE.md`.

Either way, the logins of an OpenCode command line (its `auth.json`) are
never read or copied into the key's database. A provider's key comes from
the environment variable the provider names, or from `config`. The boot still
creates OpenCode's directories (under the home where the XDG variables are
unset), stores the working directory
as the session's location, and, through OpenCode's Bedrock and Vertex
plugins, reads the machine's AWS and gcloud configuration files into memory
([limits](limits.md)).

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

| Name         | What it is                                                                                     |
| ------------ | ---------------------------------------------------------------------------------------------- |
| `plugins`    | The options' plugins, a fresh array. Push more before the first `ask` or `host()`.             |
| `ask`        | One turn of the session, under a message id made of the request id. Returns the answer's text. |
| `messages()` | The session's messages.                                                                        |
| `host()`     | OpenCode's host, booted for writing. `ask` uses the same one.                                  |

Nothing is booted until the closure uses it, and what it booted is closed when
the closure ends. A call after that rejects with a plain `Error`.

## OpenCode's own host

`host()` is for OpenCode's API beyond one turn: `host.client` is OpenCode's
client, and `host.call(effect)` runs one of its calls. Its boot resumes the
turns left claimed in the database. OpenCode 2.2.7's client types do not
reach this package, so `host.client` is typed `any`. For a host you boot
yourself, the package exports the pieces (`openOpenCode`, `database`,
`stoppedBy`); the [package README](../../packages/ai/README.md#opencode)
lists them.

## Exactly

- [T-1 to T-9](../semantics.md#common-to-the-three-integrations): the
  factory, a turn, `messages()`.
- [T-27 to T-36, T-38](../semantics.md#opencode): the host, the boot's
  resume, `ask`, model failures, `machine`.
- [C-3, C-5, C-8, C-9, C-10](../semantics.md#4-cancellation-of-a-turn):
  OpenCode cancelled.
- [U-6, U-7](../semantics.md#5-suspension-in-a-turn): no suspension in an
  OpenCode tool.
- [A-32](../semantics.md#authors-and-model-providers): a table of yours in
  `opencode`.
- [A-46, A-47](../semantics.md#what-opencode-takes-from-the-machine): what
  OpenCode takes from the machine.
- [T-34, C-3, U-6, A-32, A-47](../semantics.md#7-known-limits-and-open-decisions):
  known limits.
