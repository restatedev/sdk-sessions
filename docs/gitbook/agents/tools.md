# Tools and side effects

An agent becomes genuinely useful — and genuinely dangerous — the moment you give it tools that mutate state, spend money, or call external APIs. Inside a session object, tools run in the same Node process as the handler, receive the invocation's `SessionContext` (`ctx`), and inherit Restate's retry, suspension, and cancellation semantics.

## Choosing the right idempotency key for a tool

Because an interrupted tool can run again on retry — or even inside a _later_ invocation if a previous turn was killed — **every side-effecting tool needs a stable idempotency key** passed to its downstream service.

The right key formula depends on the framework:

### 1. pi and LangGraph: key on `${ctx.key}:${callId}`

Both pi (`replay: 'safe'`) and LangGraph re-run an interrupted tool call under the **exact same native tool call ID**, even across crashes, suspensions, or (in pi) a later invocation finishing a killed turn. Do **not** include `ctx.request.id` in the key — if a killed pi turn is finished by a subsequent invocation, `ctx.request.id` changes while `callId` stays the same!

**pi tool:**

```ts
import { defineTool } from '@earendil-works/pi-durable';
import { int, obj } from '@earendil-works/pi-schema';

const transferTool = (ctx: restate.SessionContext) =>
  defineTool({
    name: 'transfer',
    description: 'Transfer money between two accounts',
    parameters: obj({ from: int(), to: int(), amount: int({ minimum: 1 }) }),
    replay: 'safe', // Required so pi replays this tool after crash/suspension!
    execute: async (move, { callId }) => {
      const idempotencyKey = `${ctx.key}:${callId}`;
      const receipt = await ctx.suspendable(() => ctx.rpc(books, 'main', { idempotencyKey }).transfer(move));
      return { output: [{ type: 'text', text: JSON.stringify(receipt) }] };
    },
  });
```

**LangGraph tool (compiled once at module scope):**

```ts
import { tool } from '@langchain/core/tools';
import { sessionContext } from '@restatedev/agents/langgraph';
import { z } from 'zod';

const transferTool = tool(
  async (move, config) => {
    // Retrieves ctx AND immediately throws if config.signal is already aborted!
    const ctx = sessionContext(config);
    const callId = config.toolCall?.id;
    if (!callId) throw new restate.TerminalError('Missing tool call ID');

    const idempotencyKey = `${ctx.key}:${callId}`;
    const receipt = await ctx.suspendable(() => ctx.rpc(books, 'main', { idempotencyKey }).transfer(move));
    return JSON.stringify(receipt);
  },
  {
    name: 'transfer',
    description: 'Transfer money between two accounts',
    schema: z.object({ from: z.number().int(), to: z.number().int(), amount: z.number().int().positive() }),
  },
);
```

### 2. OpenCode: key on explicit effect fields (or a domain operation ID)

Because OpenCode marks an interrupted tool failed and lets the model re-issue it under a **brand-new call ID**, keying on `callId` would duplicate the side effect! Instead:

- Key on `` `${ctx.request.id}:<toolName>:<explicitEffectFields>` `` (never raw `JSON.stringify(args)`, whose key ordering can vary), **and**
- Await `ctx.rpc` directly (without `ctx.suspendable`) when the model must see the tool's result before continuing, **and**
- If at-most-once deduplication must also survive an administrative **kill** (where a later invocation finishes the turn under a new `ctx.request.id`), include a **caller-supplied business operation ID** in the tool's domain contract.

```ts
// Inside an OpenCode plugin.tool.transform hook:
execute: async (move) => {
  const idempotencyKey = `${ctx.request.id}:transfer:${move.from}:${move.to}:${move.amount}`;
  // Awaited directly (keeps attempt alive) so OpenCode doesn't ask the model to guess on resume
  const receipt = await ctx.rpc(books, 'main', { idempotencyKey }).transfer(move);
  return { content: JSON.stringify(receipt) };
},
```

Be careful not to make effect-field keys _too_ coarse: keying a reservation only on `sku` would accidentally merge two legitimately separate orders for the same SKU.

## Handling `AbortSignal` and cancellation inside tools

Always forward the framework's abort signal down to HTTP fetches, database clients, or subprocesses — and validate external inputs (such as enforcing HTTPS and a host allowlist before calling `fetch`):

```ts
// Safe external HTTP read tool (works the same across all three frameworks)
const HOSTS = new Set(['docs.restate.dev', 'example.com']);

async function readPage(rawUrl: string, signal: AbortSignal): Promise<string> {
  const url = new URL(rawUrl);
  if (url.protocol !== 'https:' || !HOSTS.has(url.hostname)) {
    throw new Error(`Disallowed URL: ${rawUrl}`);
  }
  const response = await fetch(url, { signal });
  if (!response.ok) throw new Error(`HTTP ${response.status}`);
  return response.text();
}
```

Here is where each framework hands you its `AbortSignal` — and what happens if a buggy tool ignores it:

| Adapter       | Where the tool gets its `AbortSignal`        | Guarded before `execute` starts?                           | What happens if the tool ignores the signal on cancel?                                                                          |
| ------------- | -------------------------------------------- | ---------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------- |
| **pi**        | `context.abortSignal` (2nd arg of `execute`) | Yes (`guardTools` aborts before starting if cancelled)     | Cancellation waits for the tool promise to settle (or until attempt ends).                                                      |
| **LangGraph** | `config.signal` (2nd arg of `tool`)          | `sessionContext(config)` throws if `config.signal.aborted` | Turn ends immediately with `CancelledError`, while the JS function continues running locally in Node.                           |
| **OpenCode**  | `context.signal` in plugin tool `execute`    | Yes (`toolGuardPlugin` wraps all tools last)               | Holds cancellation for OpenCode's ~5 s interrupt grace window, then ends cancelled while the JS function keeps running locally. |

> **LangGraph cancellation nuance (Rule `S-19`):** If a LangGraph tool calls `const ctx = sessionContext(config)` _before_ cancellation arrives, awaits some local work, and then invokes `ctx.rpc(...)` _after_ cancellation was already delivered to the graph, `ctx.rpc` can still execute unless you check `if (config.signal?.aborted) throw config.signal.reason;` right before calling `ctx.rpc`.

## Parallel tools and `ctx.suspendable`

Models frequently request several tool calls in a single round, and frameworks execute them concurrently. Remember Rule `S-26` from [Long work, cancellation, and suspension](../../sessions/long-work.md):

- `ask` wraps the entire turn in one shared `ctx.stoppable` scope.
- If Tool A enters `ctx.suspendable(() => ctx.rpc(approvals, ...))`, that pauses `ask`'s shared scope — including for Tool B running alongside it!
- If Tool B is performing slow local I/O (like fetching a 50 MB report over HTTP) while Tool A suspends, wrap Tool B's local I/O in its own `ctx.working(...)` (or `ctx.stoppable(...)`) scope so heartbeats continue until Tool B finishes.

## Tool errors, spans, and receipts

- **Tool exceptions are usually fed back to the model.** In pi, throwing even a `restate.TerminalError` from inside a tool typically surfaces as a tool error result to the LLM so the model can recover or explain the failure, rather than failing the Restate invocation. If an error must abort the entire invocation, record it and fail at the handler boundary.
- **Spans appear side by side.** By default, the adapter's `tool <name>` telemetry span sits beside (not wrapping) any `ctx.rpc` or `ctx.db` commits the tool triggers. If you want tool RPCs visually nested inside a custom span in Restate's UI, wrap the body inside `ctx.span('my-step', ...)`.
- **The assistant's reply is never a ledger.** Even if a tool succeeded and returned a receipt, a subsequent crash, cancellation, or model hallucination can prevent the final assistant text from reflecting reality. Always inspect the callee's durable database to verify critical side effects.

Next, let's build durable human-in-the-loop approvals that suspend for hours or days without holding memory in [Approvals and long waits](signals.md).

[Tool patterns by framework](https://github.com/restatedev/sdk-sessions/blob/760574673a7f575e20eb14ac173c7667672c35b5/docs/agents/tools.md) · [Tool behavior tests](https://github.com/restatedev/sdk-sessions/blob/760574673a7f575e20eb14ac173c7667672c35b5/packages/agents/test/tools.test.ts) · [Books & work examples](https://github.com/restatedev/sdk-sessions/blob/760574673a7f575e20eb14ac173c7667672c35b5/packages/examples/docs/tools-work.ts)
