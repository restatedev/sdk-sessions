# Tools

This page shows how to write a tool for an agent on a session object: one
that calls another service exactly once across retries, one that works for a
long time, one that waits and lets the invocation suspend, one that waits for
a person's decision, and one that stops when the turn is cancelled. The same
tool is shown in pi and LangGraph (and in OpenCode where it can be), and a
table says where they differ.

## Calling another service

A retried attempt runs from its first line, so a tool call can run again.
Give the call an idempotency key built from the tool call's id, which tells
two calls apart, and from something every run of that call shares. In pi
that is `ctx.request.id`, the same on every attempt. In LangGraph it is the
session's key, `ctx.key`: LangGraph resumes a run another invocation left (an
`ask` under the same request id, in a new invocation), so the invocation id
can differ between the runs of one call while its call id does not; pi aborts
such a run instead of resuming it (T-16), so its key keeps the invocation id.
In OpenCode a call a crash cut off is made again by the model under a new
call id, so the call id is no part of the key: what the call made again keeps
is the invocation and the input (U-9). A call made again with the same key reaches the
same invocation and gets its result
([calls and sends](../sessions/calls-and-sends.md#on-a-retry)), but for a
workflow's `run` ([below](#waiting-for-a-person)).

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
  views: {
    // Reads only, beside the handlers: the moves recorded, one per invocation of `transfer`.
    moves: (ctx) => ctx.db.query('SELECT id, from_account, to_account, amount FROM moves ORDER BY rowid'),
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
      // The session's key and the call id: the same in every invocation that runs or resumes this call.
      const idempotencyKey = `${ctx.key}:${toolCall.id}`;
      return ctx.suspendable(() => ctx.rpc(books, 'main', { idempotencyKey }).transfer(move));
    },
    {
      name: 'transfer',
      description: 'Move an amount of money from one account to another.',
      schema: z.object({ from: z.number(), to: z.number(), amount: z.number().min(1) }),
    },
  );
```

OpenCode: a tool comes from a plugin; the key is `ctx.request.id` and the
input, which a call made again after a crash keeps
([OpenCode](opencode.md#tools) says what the key gives up).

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

## Long work

A tool that works for minutes needs nothing written: every tool runs inside a
stoppable scope the integration opens, which keeps the attempt alive
([long work](../sessions/long-work.md#what-keeps-an-attempt-alive)). Hand the
framework's signal to the work, so a cancellation stops it:

The model picks the URL, so these tools fetch only from the hosts they name
(`HOSTS`, beside them in the file).

<!-- from: packages/examples/docs/tools-work.ts#pi -->

```ts
const piReadPage = defineTool({
  name: 'read_page',
  description: 'Read a web page.',
  parameters: obj({ url: str() }),
  replay: 'safe',
  execute: async ({ url }, _api, context) => {
    const target = URL.parse(url);
    if (target?.protocol !== 'https:' || !HOSTS.has(target.hostname)) {
      return { isError: true, output: [{ type: 'text', text: `Only https pages of ${[...HOSTS].join(', ')}.` }] };
    }
    const page = await fetch(target, { signal: context.abortSignal, redirect: 'error' });
    return { output: [{ type: 'text', text: (await page.text()).slice(0, LIMIT) }] };
  },
});
```

<!-- from: packages/examples/docs/tools-work.ts#langgraph -->

```ts
const langGraphReadPage = tool(
  async ({ url }, { signal }) => {
    const target = URL.parse(url);
    if (target?.protocol !== 'https:' || !HOSTS.has(target.hostname)) {
      return `Only https pages of ${[...HOSTS].join(', ')}.`;
    }
    const page = await fetch(target, { signal, redirect: 'error' });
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
          const target = URL.parse(url);
          if (target?.protocol !== 'https:' || !HOSTS.has(target.hostname)) {
            return { content: `Only https pages of ${[...HOSTS].join(', ')}.` };
          }
          const page = await fetch(target, { signal, redirect: 'error' });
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
function called directly. In OpenCode the whole turn is one scope.

## Waiting on another service

A tool whose call to another service takes long holds the process while it
waits, kept alive. Await the call in `ctx.suspendable` instead, as the
`transfer` tool above does: if nothing else keeps the attempt
alive (no other tool at work, no model request open, no database call
waiting), the invocation suspends on the call, holding no process
([long work](../sessions/long-work.md#what-suspends)). When the call answers:

- the next attempt resumes the turn and runs the tool call again under the
  same call id; the keyed call gets the callee's result;
- the model is not asked again for the reply that called the tool;
- what the tool did before its `ctx.suspendable` is done again.

In LangGraph this works for a tool made with LangChain's `tool`; in a tool
whose own `_call` runs the function, `ctx.suspendable` pauses nothing. In
OpenCode it pauses nothing at all (U-6): the turn's one scope stays open, and
the call holds the process, since OpenCode's resume would fail a suspended
call as interrupted.

A cancellation of a suspended invocation ends the turn, but the call it was
suspended on is not cancelled and runs to its end ([limits](limits.md)).

## Waiting for a person

A tool that waits for a person's decision is a tool waiting on another
service: the decision is a workflow's durable promise, which the person
resolves with `decide`, and the tool awaits a shared handler that waits for
it. Each approval is one workflow, keyed by the tool call (shown in pi):

<!-- from: packages/examples/docs/tools-approval.ts#approvals -->

```ts
export const approvals = restate.workflow({
  name: 'approvals',
  handlers: {
    // A workflow declares a `run`; this one is never invoked.
    run: async () => {},
    // Waits for the decision. A shared handler: a call made again with the same key gets the same answer.
    decision: async (ctx: restate.WorkflowSharedContext, _request: { from: number; to: number; amount: number }) =>
      ctx.promise<string>('decision'),
    // A person decides: "approved", or "rejected: <why>".
    decide: async (ctx: restate.WorkflowSharedContext, decision: string) =>
      ctx.promise<string>('decision').resolve(decision),
  },
});
```

The tool awaits `decision` in `ctx.suspendable`, so the turn suspends until
the person decides, holding no process; the resumed turn makes the same
keyed call and gets the decision:

<!-- from: packages/examples/docs/tools-approval.ts#tool -->

```ts
export const requestApproval = (ctx: restate.SessionContext) =>
  defineTool({
    name: 'request_approval',
    description: 'Ask a supervisor to approve a transfer. Returns "approved" or "rejected: <why>".',
    parameters: obj({ from: int(), to: int(), amount: int({ minimum: 1 }) }),
    replay: 'safe',
    execute: async (request, { callId }) => {
      // One approval per tool call: the same key on every attempt, as the workflow's key and the call's.
      const key = `${ctx.request.id}:${callId}`;
      const decision = await ctx.suspendable(() => ctx.rpc(approvals, key, { idempotencyKey: key }).decision(request));
      return { output: [{ type: 'text', text: decision }] };
    },
  });
```

Each approval that waits is an invocation of `approvals/<key>/decision`
that has not completed (Restate's invocations list shows it); the person
answers with `decide` on that key. Do not await the workflow's `run`
instead: `run` runs once per key, and the resumed turn's call of it fails
with "the workflow method was already invoked", which the model then gets
as the tool's result in place of the decision.

## Stopping

A cancellation aborts the signal the framework hands the tool. A tool need
not pass the signal to its `ctx.rpc` calls: a cancellation rejects and
cancels the pending ones
([cancellation](../sessions/cancellation.md#how-a-cancellation-reaches-the-handler)).

| Framework | The signal                                        | A tool that ignores it                                     |
| --------- | ------------------------------------------------- | ---------------------------------------------------------- |
| pi        | `context.abortSignal`, the third argument         | Runs to its end, kept alive; then the turn ends cancelled. |
| LangGraph | `signal` of the second argument (`config.signal`) | The turn ends at once; the tool runs on in the process.    |
| OpenCode  | `signal` of `execute`'s second argument           | The turn ends at once (its interrupt); the tool runs on.   |

## A tool that throws

pi answers a tool whose `execute` throws with an error result, and the run
goes on: the model sees the result, marked as an error, with the error's
message as its text, and answers. A `TerminalError` is no exception: it does
not end the turn or the invocation, and Restate never sees it. A tool may
also return a result with `isError: true` and the text it chooses.

LangGraph's `ToolNode` answers a tool that throws with a `ToolMessage` of
status `error` whose text is the error's message and a request to fix the
mistake, and the run goes on, as LangGraph does on any host (its
`handleToolErrors` option, on by default). The tool's span ends with the
error.

OpenCode answers a tool that throws with an error result the model sees, and
the turn goes on, as OpenCode does on any host. The tool's span ends with the
error.

## Where they differ

|                           | pi                                                                       | LangGraph                                         | OpenCode                                                        |
| ------------------------- | ------------------------------------------------------------------------ | ------------------------------------------------- | --------------------------------------------------------------- |
| The key                   | `ctx.request.id` and `callId`                                            | `ctx.key` and `toolCall.id`                       | `ctx.request.id` and the input                                  |
| The tool's `ctx`          | `tools: (ctx) => [...]`                                                  | built in `app: (ctx, checkpointer) => ...`        | `plugins: (ctx) => [...]`                                       |
| Kept alive                | each tool call                                                           | each tool run through LangChain's runnables       | the whole turn                                                  |
| `ctx.suspendable`         | suspends                                                                 | suspends, in a tool made with `tool`              | pauses nothing                                                  |
| A call cut off by a crash | runs again, same id (`replay: 'safe'`); otherwise answered "interrupted" | runs again, same id, unless its result was stored | failed as interrupted; the model makes it again, under a new id |
| A tool that throws        | an error result the model sees, a `TerminalError` included               | `ToolNode`'s error message the model sees         | an error result the model sees                                  |
| Its span                  | `tool <name>`, what the tool does nested under it                        | `tool <name>`, what the tool does beside it       | `tool <name>`, what the tool does beside it                     |

## Exactly

- [U-1 to U-7](../semantics.md#5-suspension-in-a-turn): what keeps a turn
  alive and when it suspends; [U-9](../semantics.md#5-suspension-in-a-turn):
  an OpenCode tool's key.
- [C-4, C-5, C-6, C-7](../semantics.md#4-cancellation-of-a-turn): a tool
  cancelled.
- [T-14, T-17](../semantics.md#pi), [T-23](../semantics.md#langgraph),
  [T-32](../semantics.md#opencode): a tool call cut off by a crash.
- [T-39, T-40, T-41](../semantics.md#3-turn): a tool call's span.
- [A-47](../semantics.md#pi-earendil-workspi-durable-read-at-180-peerdependencies-allows-180): a tool that throws.
- [A-32](../semantics.md#authors-and-model-providers): the idempotency key is
  the author's.
- [A-9](../semantics.md#restate): a workflow's `run` cannot be called again
  by key.
- [S-25 to S-28](../semantics.md#suspension),
  [S-29](../semantics.md#calls-and-sends-across-attempts): `ctx.suspendable`
  and keyed calls.
