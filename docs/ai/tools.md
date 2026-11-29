# Tools

This page shows how to write a tool for an agent on a session object: one
that calls another service exactly once across retries, one that works for a
long time, one that waits and lets the invocation suspend, and one that
stops when the turn is cancelled. The same tool is shown in pi, LangGraph and
OpenCode, and a table says where they differ.

## Calling another service

A retried attempt runs from its first line, so a tool call can run again.
Give the call an idempotency key built from `ctx.request.id` and the tool
call's id: the request id is the same on every attempt, and the call id tells
two calls of one turn apart. A call made again with the same key reaches the
same invocation and gets its result
([calls and sends](../sessions/calls-and-sends.md#on-a-retry)).

The callee records the move once per invocation:

<!-- from: packages/examples/docs/tools-books.ts#books -->

```ts
export const books = restate.sessionObject({
  name: 'books',
  schema: ['CREATE TABLE moves (id TEXT PRIMARY KEY, from_account INTEGER, to_account INTEGER, amount INTEGER)'],
  handlers: {
    transfer: async (ctx, move: { from: number; to: number; amount: number }) => {
      // The request id is the same on every attempt, so a retry finds this row.
      await ctx.db.execute('INSERT OR IGNORE INTO moves VALUES (?, ?, ?, ?)', [
        ctx.request.id,
        move.from,
        move.to,
        move.amount,
      ]);
      return `moved ${move.amount} from account ${move.from} to account ${move.to}`;
    },
  },
});
```

pi: the call id is `callId`; `replay: 'safe'` makes a call a crash cut off
run again under that id.

<!-- from: packages/examples/docs/pi-teller.ts#tool -->

```ts
const transfer = (ctx: restate.SessionContext) =>
  defineTool({
    name: 'transfer',
    description: 'Move an amount of money from one account to another.',
    parameters: obj({ from: int(), to: int(), amount: int({ minimum: 1 }) }),
    // A call a crash cut off runs again under the same call id.
    replay: 'safe',
    execute: async (move, { callId }) => {
      const idempotencyKey = `${ctx.request.id}:${callId}`;
      const moved = await ctx.suspendable(() => ctx.rpc(books, 'main', { idempotencyKey }).transfer(move));
      return { output: [{ type: 'text', text: moved }] };
    },
  });
```

LangGraph: the call id is `toolCall.id`; a retry runs the tool call again
under that id.

<!-- from: packages/examples/docs/langgraph-teller.ts#tool -->

```ts
const transfer = (ctx: restate.SessionContext) =>
  tool(
    async (move, { toolCall }) => {
      if (!toolCall?.id) throw new Error('a tool call without an id');
      const idempotencyKey = `${ctx.request.id}:${toolCall.id}`;
      return ctx.suspendable(() => ctx.rpc(books, 'main', { idempotencyKey }).transfer(move));
    },
    {
      name: 'transfer',
      description: 'Move an amount of money from one account to another.',
      schema: z.object({ from: z.number(), to: z.number(), amount: z.number().min(1) }),
    },
  );
```

OpenCode: the call id is `id`. After a crash OpenCode does not run the call
again: it asks the model to continue, and a call the model makes again has a
new id. The key then does not hold across a crash, and the callee runs
twice. A tool whose effect must happen once needs an idempotency of its
own.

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

## Long work

A tool that works for minutes needs nothing written: every tool runs inside a
stoppable scope the integration opens, which keeps the attempt alive
([long work](../sessions/long-work.md#what-keeps-an-attempt-alive)). Hand the
framework's signal to the work, so a cancellation stops it:

<!-- from: packages/examples/docs/tools-work.ts#pi -->

```ts
const piReadPage = defineTool({
  name: 'read_page',
  description: 'Read a web page.',
  parameters: obj({ url: str() }),
  replay: 'safe',
  execute: async ({ url }, _api, context) => {
    const page = await fetch(url, { signal: context.abortSignal });
    return { output: [{ type: 'text', text: (await page.text()).slice(0, LIMIT) }] };
  },
});
```

<!-- from: packages/examples/docs/tools-work.ts#langgraph -->

```ts
const langGraphReadPage = tool(
  async ({ url }, { signal }) => {
    const page = await fetch(url, { signal });
    return (await page.text()).slice(0, LIMIT);
  },
  { name: 'read_page', description: 'Read a web page.', schema: z.object({ url: z.string() }) },
);
```

<!-- from: packages/examples/docs/tools-work.ts#opencode -->

```ts
const openCodeReadPage: Plugin.Plugin = {
  id: 'reader.tools',
  async setup(plugin) {
    const transform = await plugin.tool.transform((editor) => {
      editor.add({
        name: 'read_page',
        description: 'Read a web page.',
        input: z.object({ url: z.string() }),
        options: { codemode: false },
        execute: async ({ url }, { signal }) => {
          const page = await fetch(url, { signal });
          return { content: (await page.text()).slice(0, LIMIT) };
        },
      });
    });
    return () => transform.dispose();
  },
};
```

In LangGraph the scope is opened by the run's callbacks, so it covers a tool
run by `ToolNode`, `createReactAgent` or a node's `invoke`, not a tool's
function called directly.

## Waiting on another service

A tool whose call to another service takes long holds the process while it
waits, kept alive. In pi and LangGraph, await the call in `ctx.suspendable`
instead, as the `transfer` tools above do: if nothing else keeps the attempt
alive (no other tool at work, no model request open, no database call
waiting), the invocation suspends on the call, holding no process
([long work](../sessions/long-work.md#what-suspends)). When the call answers:

- the next attempt resumes the turn and runs the tool call again under the
  same call id; the keyed call gets the callee's result;
- the model is not asked again for the reply that called the tool;
- what the tool did before its `ctx.suspendable` is done again.

In LangGraph this works for a tool made with LangChain's `tool`; in a tool
whose own `_call` runs the function, `ctx.suspendable` pauses nothing. In
OpenCode `ctx.suspendable` has no effect: the whole turn is one scope it does
not pause, and a suspended tool call's result would be lost.

A cancellation of a suspended invocation ends the turn, but the call it was
suspended on is not cancelled and runs to its end ([limits](limits.md)).

## Stopping

A cancellation aborts the signal the framework hands the tool. A tool need
not pass the signal to its `ctx.rpc` calls: a cancellation rejects and
cancels the pending ones
([cancellation](../sessions/cancellation.md#how-a-cancellation-reaches-the-handler)).

| Framework | The signal                                        | A tool that ignores it                                     |
| --------- | ------------------------------------------------- | ---------------------------------------------------------- |
| pi        | `context.abortSignal`, the third argument         | Runs to its end, kept alive; then the turn ends cancelled. |
| LangGraph | `signal` of the second argument (`config.signal`) | The turn ends at once; the tool runs on in the process.    |
| OpenCode  | `signal` of the second argument                   | The turn ends at once; the tool runs on in the process.    |

## Where the three differ

|                           | pi                                                                       | LangGraph                                   | OpenCode                                 |
| ------------------------- | ------------------------------------------------------------------------ | ------------------------------------------- | ---------------------------------------- |
| The call id               | `callId` of the second argument                                          | `toolCall.id` of the second argument        | `id` of the second argument              |
| The tool's `ctx`          | `tools: (ctx) => [...]`                                                  | built in `app: (ctx, checkpointer) => ...`  | `plugins: (ctx) => [...]`                |
| Kept alive                | each tool call                                                           | each tool run through LangChain's runnables | the whole turn                           |
| `ctx.suspendable`         | suspends                                                                 | suspends, in a tool made with `tool`        | no effect                                |
| A call cut off by a crash | runs again, same id (`replay: 'safe'`); otherwise answered "interrupted" | runs again, same id                         | failed; the model may call again, new id |

## Exactly

- [U-1 to U-7](../semantics.md#5-suspension-in-a-turn): what keeps a turn
  alive and when it suspends.
- [C-4, C-5, C-6, C-7](../semantics.md#4-cancellation-of-a-turn): a tool
  cancelled.
- [T-14, T-17](../semantics.md#pi), [T-23](../semantics.md#langgraph),
  [T-32](../semantics.md#opencode): a tool call cut off by a crash.
- [A-32](../semantics.md#authors-and-model-providers): the idempotency key is
  the author's.
- [S-25 to S-28](../semantics.md#suspension),
  [S-29](../semantics.md#calls-and-sends-across-attempts): `ctx.suspendable`
  and keyed calls.
