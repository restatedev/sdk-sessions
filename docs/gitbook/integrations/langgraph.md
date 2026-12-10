# LangGraph

The **`@restatedev/agents/langgraph`** integration pairs LangGraph's `StateGraph` with a SQLite-backed **`SqlCheckpointSaver`** over `ctx.db`. Unlike pi and OpenCode, you **compile your graph once at module scope** — the current invocation's `SessionContext` flows cleanly through LangGraph's `RunnableConfig` via a private `Symbol`, and `messages(ctx.db)` works directly inside **concurrent read-only views**.

## Installation

```sh
npm install @restatedev/sessions@0.14.1 @restatedev/agents@0.14.1 \
  @langchain/core@^1.4.0 @langchain/langgraph@^1.7.3 @langchain/langgraph-checkpoint@^1.2.2 \
  @langchain/openai zod
```

## Complete example: compiled-once graph with live history view

```ts
import * as restate from '@restatedev/sessions';
import { ask, messages, runConfig, sessionContext, SqlCheckpointSaver } from '@restatedev/agents/langgraph';
import { HumanMessage, type AIMessage } from '@langchain/core/messages';
import { tool } from '@langchain/core/tools';
import { MessagesAnnotation, StateGraph } from '@langchain/langgraph';
import { ToolNode } from '@langchain/langgraph/prebuilt';
import { ChatOpenAI } from '@langchain/openai';
import { z } from 'zod';

const books =
  restate.remote.object<
    restate.VirtualObjectDefinition<
      'books',
      { transfer: (ctx: never, move: { from: number; to: number; amount: number }) => Promise<unknown> }
    >
  >('books');

// 1. Define tools at module scope — pull ctx dynamically via sessionContext(config)
const transfer = tool(
  async (move, config) => {
    const ctx = sessionContext(config);
    const callId = config.toolCall?.id;
    if (!callId) throw new restate.TerminalError('Missing toolCall.id');

    const idempotencyKey = `${ctx.key}:${callId}`;
    const receipt = await ctx.suspendable(() => ctx.rpc(books, 'main', { idempotencyKey }).transfer(move));
    return JSON.stringify(receipt);
  },
  {
    name: 'transfer',
    description: 'Transfer an integer amount from one account to another',
    schema: z.object({ from: z.number().int(), to: z.number().int(), amount: z.number().int().positive() }),
  },
);

const tools = [transfer];
const model = new ChatOpenAI({ model: process.env.MODEL_ID ?? 'gpt-4o-mini' }).bindTools(tools);

// 2. Compile the StateGraph ONCE with a shared SqlCheckpointSaver (no db arg needed!)
const app = new StateGraph(MessagesAnnotation)
  .addNode('agent', async (state, config) => {
    const reply = await model.invoke(state.messages, config);
    return { messages: [reply] };
  })
  .addNode('tools', new ToolNode(tools))
  .addEdge('__start__', 'agent')
  .addConditionalEdges('agent', (state) => {
    const last = state.messages.at(-1) as AIMessage | undefined;
    return last?.tool_calls?.length ? 'tools' : '__end__';
  })
  .addEdge('tools', 'agent')
  .compile({ checkpointer: new SqlCheckpointSaver() });

// 3. Expose handlers AND a concurrent read-only history view
const assistant = restate.sessionObject({
  name: 'langgraph_teller',
  handlers: {
    chat: (ctx, prompt: string) => ask(ctx, app, prompt),
    // Custom graph invocation (e.g., recursionLimit) using runConfig directly
    chatBounded: (ctx, prompt: string) =>
      ctx.stoppable(async (signal) => {
        const config = { ...runConfig(ctx, { signal }), recursionLimit: 6 };
        const state = await app.getState(config);
        const input =
          state.tasks.length > 0 ? null : { messages: [new HumanMessage({ id: ctx.request.id, content: prompt })] };
        const out = await app.invoke(input, config);
        return out.messages.at(-1)?.text ?? '';
      }),
    clear: async (ctx, thread = 'main') => {
      await new SqlCheckpointSaver(ctx.db).deleteThread(thread);
    },
  },
  views: {
    // Runs concurrently with active chat turns!
    history: async (ctx, thread = 'main') =>
      (await messages(ctx.db, thread)).map((m) => ({
        id: m.id,
        type: m.getType(),
        text: m.text,
      })),
  },
});

await restate.serve(assistant);
```

## Exported API surface

| Export                             | Signature / Purpose                                                                                                                                                                                                                                                                                                 |
| ---------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `SqlCheckpointSaver`               | `BaseCheckpointSaver` storing checkpoints and pending writes in `langgraph_checkpoints` & `langgraph_writes`. Constructor `new SqlCheckpointSaver(db?, serde?)` accepts no `db` when compiled once (pulls `ctx.db` from `runConfig`) or an explicit `Database \| DatabaseReader` for direct reads / `deleteThread`. |
| `ask(ctx, app, message, options?)` | Runs or resumes a turn inside `ctx.stoppable`. Options: `{ requestId?: string; thread?: string }` (defaults: `ctx.request.id`, `'main'`).                                                                                                                                                                           |
| `messages(db, thread = 'main')`    | Reads the latest checkpoint's `messages` channel. Safe in **both handlers and views** (checks `sqlite_master` without writing).                                                                                                                                                                                     |
| `runConfig(ctx, options?)`         | Builds the `RunnableConfig` attaching `ctx` under a private `Symbol`, `thread_id`, `durability: 'sync'`, `signal`, and `SpanHandler` callback.                                                                                                                                                                      |
| `sessionContext(config)`           | Extracts `SessionContext` inside a tool or node. **Throws immediately if `config.signal?.aborted`** so post-cancellation nodes never start new side effects.                                                                                                                                                        |

## How recovery, spans, and error classification work

### 1. Three-branch turn resolution in `ask`

On every attempt, `ask` calls `app.getState(config)` and inspects `said = state.values.messages ?? []`:

1. **Resume cut-off turn:** If `requestId` matches the **latest** `HumanMessage` (`at === last`) AND `state.tasks.length > 0`, `ask` invokes `app.invoke(null, config)`. LangGraph loads pending writes from `langgraph_writes`, skips already-finished tasks, and re-runs interrupted tools under the same `config.toolCall.id`.
2. **Return stored answer:** If `requestId` is found on an earlier or finished `HumanMessage` (`at >= 0`), `ask` locates the next human message (if any) and returns the text of the message immediately before it (throwing `TerminalError('graph stored no reply')` if none exists).
3. **Start a new turn:** Otherwise, `ask` scans `said` with `answersToOpenCalls()` to synthesize an error `ToolMessage` (`status: 'error'`, `"This tool call was cancelled before it finished."`) for any dangling `AIMessage.tool_calls` left by a previously cancelled or killed turn, appends `new HumanMessage({ id: requestId, content: message })`, and invokes `app.invoke(input, config)`.

### 2. Why `durability: 'sync'` matters

`runConfig` sets `durability: 'sync'` so LangGraph waits for every superstep checkpoint (`put` / `putWrites`) to commit to Restate **before** starting the next node. That guarantees a model's tool request is durable in SQLite before any tool executes — and a tool's result is durable before the model is called again.

### 3. Restate-driven model retries and `terminalOf()`

Unlike pi and OpenCode, `@restatedev/agents/langgraph` lets **Restate** drive retries for transient LLM errors (5xx, 408/409/425/429, network timeouts). Its `SpanHandler` tracks errors originating from `handleLLMError`, and `terminalOf()` walks up to 8 `error.cause` links to convert only genuinely permanent failures into `TerminalError`:

- Model HTTP `4xx` responses **excluding** `408, 409, 425, 429` → `TerminalError('request refused (<status>)')` (provider response text is omitted from the error string and kept on the span).
- `ContextOverflowError`, `GraphRecursionError`, `InvalidUpdateError`, `EmptyInputError` → `TerminalError(<name>)`.
- HTTP 4xx errors thrown by _tools_ (not tracked in `llmErrors`) are **not** automatically treated as model refusals — throw `restate.TerminalError` explicitly if a tool wants to fail the invocation permanently.

### 4. Telemetry spans

`SpanHandler` emits three kinds of spans in Restate's waterfall:

- `node <name>` (for each LangGraph node execution, excluding `langsmith:hidden` internal chains),
- `model <provider>/<model>` (for each chat model / LLM call), and
- `tool <name>` (for each tool call).

### 5. Operational pitfalls to remember

- **Keep the active `HumanMessage` (and its `id`) in graph state:** If a custom reducer or node removes it while the turn can still retry, Attempt 2 treats the prompt as brand new and submits it again. Trim or summarize a _projection_ inside your model node instead.
- **Don't inject `HumanMessage`s inside graph nodes** when using `ask` — `ask` treats human messages as turn boundaries. Use `runConfig` + `app.invoke` directly if your graph constructs synthetic human messages.
- **Check `config.signal?.aborted` before post-work `ctx.rpc`:** `sessionContext(config)` checks `signal.aborted` when called, but if a tool fetches `ctx` _before_ cancellation, awaits local work, and then invokes `ctx.rpc` after cancellation, `ctx.rpc` will still run unless you re-check `config.signal?.aborted`.
- **Clean up old checkpoints:** Every superstep stores full serialized state in `langgraph_checkpoints`. Call `deleteThread(threadId)` under your retention policy.
- **Multiple threads on one key still share one exclusive queue:** Use distinct Restate keys for independent concurrent conversations.

[LangGraph guide](https://github.com/restatedev/sdk-sessions/blob/760574673a7f575e20eb14ac173c7667672c35b5/docs/agents/langgraph.md) · [LangGraph teller example](https://github.com/restatedev/sdk-sessions/blob/760574673a7f575e20eb14ac173c7667672c35b5/packages/examples/docs/langgraph-teller.ts) · [Checkpointer source](https://github.com/restatedev/sdk-sessions/blob/760574673a7f575e20eb14ac173c7667672c35b5/packages/agents/src/langgraph/checkpointer.ts)
