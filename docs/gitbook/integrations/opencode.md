# OpenCode

The **`@restatedev/agents/opencode`** integration embeds OpenCode's `ServerWorkerd` runtime inside your session handler and persists its session state in a **separate named SQLite database** (`database(ctx.db, 'opencode')`) on the same Restate key. Your application's own tables in `ctx.db` never collide with OpenCode's schema migrations.

## Installation (exact peer versions required)

Because this integration wires directly into OpenCode's internal core, plugin, and server Effect layers, **pin the exact peer versions** listed in `@restatedev/agents/package.json`:

```sh
npm install @restatedev/sessions@0.14.1 @restatedev/agents@0.14.1 \
  @opencode/core@2.4.5 @opencode/plugin@2.4.5 @opencode/server@2.4.5 \
  effect@4.1.0 zod
```

## Complete example: domain teller agent with an OpenCode plugin

For a domain agent, strip OpenCode's default coding tools via `plugin.tool.transform` and register your own domain tools, constructing plugins per invocation so each tool receives `ctx`:

```ts
import * as restate from '@restatedev/sessions';
import { ask, messages, type OpenCodeOptions } from '@restatedev/agents/opencode';
import type { Plugin } from '@opencode/plugin';
import { z } from 'zod';

const books =
  restate.remote.object<
    restate.VirtualObjectDefinition<
      'books',
      { transfer: (ctx: never, move: { from: number; to: number; amount: number }) => Promise<unknown> }
    >
  >('books');

const tellerPlugin = (ctx: restate.SessionContext): Plugin.Plugin => ({
  id: 'domain.teller',
  async setup(plugin) {
    const reg = await plugin.tool.transform((editor) => {
      // Remove default coding tools (bash, read, edit, etc.) for a pure domain agent
      for (const { id } of editor.list()) editor.remove(id);
      editor.add({
        name: 'transfer',
        description: 'Transfer an integer amount from one account to another',
        input: z.object({
          from: z.number().int(),
          to: z.number().int(),
          amount: z.number().int().positive(),
        }),
        options: { codemode: false },
        execute: async (move) => {
          // Key on ctx.request.id + explicit effect fields (NOT OpenCode's call ID!)
          const idempotencyKey = `${ctx.request.id}:transfer:${move.from}:${move.to}:${move.amount}`;
          // Await directly (no ctx.suspendable) so OpenCode receives the result in this attempt
          const receipt = await ctx.rpc(books, 'main', { idempotencyKey }).transfer(move);
          return { content: JSON.stringify(receipt) };
        },
      });
    });
    return () => reg.dispose();
  },
});

const options: OpenCodeOptions = {
  config: {
    default_agent: 'build',
    provider: {
      openai: {
        options: { apiKey: '{env:OPENAI_API_KEY}' },
      },
    },
  },
  model: { providerID: 'openai', id: process.env.MODEL_ID ?? 'gpt-4o-mini' },
  agent: 'build',
  plugins: (ctx) => [tellerPlugin(ctx)],
};

const teller = restate.sessionObject({
  name: 'opencode_teller',
  handlers: {
    chat: (ctx, message: string) => ask(ctx, options, message),
    history: (ctx) => messages(ctx, options),
  },
});

await restate.serve(teller);
```

## Exported API surface

| Export                                    | Signature / Purpose                                                                                                                                                                              |
| ----------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `ask(ctx, options, message, askOptions?)` | Boots an embedded OpenCode host on `database(ctx.db, 'opencode')`, sweeps any unfinished execution, submits/locates `msg_${requestId}` in `ses_main`, waits for completion, and closes the host. |
| `messages(ctx, options?)`                 | Boots the host **without** sweeping suspended executions and returns `OpenCodeMessage[]` (`SessionMessage.Info[]`) in ascending order. **Must run in a handler** (not a view).                   |
| `OpenCodeOptions`                         | `{ config?, model?, agent?, plugins?: Plugin[] \| ((ctx) => Plugin[]), fetch?: typeof globalThis.fetch }`                                                                                        |
| `AskOptions`                              | `{ requestId?: string }` (defaults to `ctx.request.id`, stored as `msg_${requestId}`).                                                                                                           |
| `OpenCodeMessage`                         | Alias for `SessionMessage.Info`.                                                                                                                                                                 |

## How the embedded host isolates OpenCode

Booting OpenCode directly inside a server process normally pulls in local developer config (`~/.config/opencode`), project `AGENTS.md` files, git repo metadata, and local CLI `auth.json`. The adapter explicitly turns all of that off in `bootOpenCode`:

- **SQL storage:** Replaces OpenCode's Node database layer with `sqlClientLayer(database(ctx.db, 'opencode'))` backed by Restate, and sets `OpenCodeGlobal` paths to `'\0'` so migrations never import local CLI `auth.json`.
- **Discovery disabled:** Sets `Config.configured({ project: false, global: false, system: false, content: JSON.stringify(config) })`, disables `InstructionDiscovery`, filters out the `core/environment` built-in instruction (no cwd, OS, date, or git status), and pins `ses_main` to `directory: '/'`.
- **Restart limit:** Replaces `SessionRestart.node` with `SessionRestart.layer({ maxAttempts: Infinity })`.
- **Tool guard & abortable fetch:** Registers `toolGuardPlugin(signal)` **last** so every registered tool checks `signal.aborted` before starting and interrupts cleanly on abort; wraps `fetch` with `abortableFetch` (combining caller `init.signal` / `Request.signal` with host shutdown signal via `AbortSignal.any`).

> **Host filesystem caveat:** Even with discovery disabled, OpenCode 2.4.5's underlying libraries still probe `~/.aws/*` and `~/.config/gcloud/*` and create empty XDG/temp directories (`~/.local/share/opencode`, `/tmp/opencode`, etc.). Run production workers in clean containers without ambient developer credentials.

## Recovery, cancellation, and transport nuances

### 1. Model-mediated recovery (do not assume tool replay!)

When a turn crashes or suspends mid-tool in OpenCode:

1. On Attempt 2, `ask` synchronously subscribes to `SessionEvent.Execution.{Succeeded, Failed, Interrupted}` (`Effect.forkScoped({ startImmediately: true })`) and runs `host.sweep` (`SessionRestart.resumeSuspendedSessions`).
2. `SessionRestart` marks the interrupted tool part failed, appends a synthetic restart notice, and **asks the model how to proceed**.
3. The model may either invoke the tool again (receiving a **new tool call ID**) or finish without calling it at all!

Because of this:

- **Prefer awaiting `ctx.rpc` directly** (keeping the attempt alive) rather than `ctx.suspendable`, unless your application can tolerate the model finishing without the tool's response.
- **Never key side effects on OpenCode's tool call ID.** Key on `${ctx.request.id}:<toolName>:<explicitEffectFields>` — and if a killed invocation could be resumed by a _later_ invocation under a new `ctx.request.id`, include a caller-supplied business operation ID or callee-side deduplication.

### 2. Live vs. suspended cancellation

- On live cancellation, `ask` waits for any in-flight DB commit, calls `session.interrupt('ses_main')` and `session.wait('ses_main')`, and closes the host cleanly.
- If `session.interrupt` returns `false` (for example, the invocation was cancelled while suspended or between attempts), `ask` runs **`interruptClaimed()`**: it cancels the queued inbox entry and atomically publishes `Tool.Failed('aborted')`, `Step.Failed('aborted')`, and `Execution.Interrupted('user')` while releasing the session claim so the next prompt starts fresh.
- Tools that ignore `context.signal` hold cancellation for OpenCode's ~5 s interrupt grace window before the turn ends cancelled while the JS promise continues running locally. Streamed text deltas batch for ~100 ms, so trailing text can be lost on interrupt.

### 3. WebSocket transport, title requests, and spans

- **WebSocket bypasses `options.fetch`:** OpenCode's OpenAI provider defaults to a WebSocket transport (`ws`), which does **not** pass through `options.fetch` (though OpenCode does interrupt its own WebSocket transport on cancel/close). If you need a custom HTTP `fetch` transport (e.g., proxy or scripted tests), configure the provider accordingly.
- **Overlapping spans:** `SpanTracker` opens `model <providerID>/<id>` on `model.request` (only for `kind === 'primary'`, skipping the first-turn background title request) and closes it on `session.step.ended` / `failed` / `retry.scheduled`. Because step events close _after_ tools finish, each `model` span covers the whole step and visually overlaps its `tool <name>` spans in Restate's UI.
- **Refused turns:** OpenCode retries retryable provider errors up to 10 times per step, then throws `TerminalError('unanswered: failed')`. Note that the failed turn's user message stays in `ses_main` unanswered, so re-submitting the prompt shows the model both user messages.

[OpenCode setup & transport guide](https://github.com/restatedev/sdk-sessions/blob/760574673a7f575e20eb14ac173c7667672c35b5/docs/agents/opencode.md) · [OpenCode teller example](https://github.com/restatedev/sdk-sessions/blob/760574673a7f575e20eb14ac173c7667672c35b5/packages/examples/docs/opencode-teller.ts) · [OpenCode adapter source](https://github.com/restatedev/sdk-sessions/blob/760574673a7f575e20eb14ac173c7667672c35b5/packages/agents/src/opencode/index.ts) · [OpenCode tests](https://github.com/restatedev/sdk-sessions/blob/760574673a7f575e20eb14ac173c7667672c35b5/packages/agents/test/opencode.test.ts)
