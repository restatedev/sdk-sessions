# Tools

This page shows how to write a tool for an agent on a session object: one
that calls another service exactly once across retries, one that works for a
long time, one that waits and lets the invocation suspend, one that waits for
a person's decision, and one that stops when the turn is cancelled. The same
tool is shown in pi, LangGraph and OpenCode, and a table says where they differ.

## Calling another service

A retried attempt runs from its first line, so a tool call can run again.
Give the call an idempotency key built from the session's key (`ctx.key`) and
the tool call's id (`${ctx.key}:${callId}` in pi, `${ctx.key}:${toolCall.id}`
in LangGraph), never the invocation id: in both frameworks, a run left by a
killed invocation can be resumed in a later invocation, where the invocation id
differs while the session's key and the call id stay the same. A call made
again with the same key reaches the same invocation and gets its result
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
      // The session's key and the call id: the same in every invocation that runs or resumes this call.
      const idempotencyKey = `${ctx.key}:${callId}`;
      const moved = await ctx.suspendable(() => ctx.rpc(books, 'main', { idempotencyKey }).transfer(move));
      return { output: [{ type: 'text', text: moved }] };
    },
  });
```

LangGraph: the call id is `config.toolCall.id`, and `sessionContext(config)`
reads the invocation's `ctx`; a retry runs the tool call again under that id.

<!-- from: packages/examples/docs/langgraph-teller.ts#tool -->

```ts
const transfer = tool(
  async (move, config) => {
    const ctx = sessionContext(config);
    if (!config.toolCall?.id) throw new Error('a tool call without an id');
    // The session's key and the call id: the same in every invocation that runs or resumes this call.
    const idempotencyKey = `${ctx.key}:${config.toolCall.id}`;
    return ctx.suspendable(() => ctx.rpc(books, 'main', { idempotencyKey }).transfer(move));
  },
  {
    name: 'transfer',
    description: 'Move an amount of money from one account to another.',
    schema: z.object({ from: z.number(), to: z.number(), amount: z.number().min(1) }),
  },
);
```

OpenCode: after a crash or suspension, OpenCode marks a cut-off tool call as
interrupted and asks the model again; if the model calls the tool again, it gets
a new call id. Key the call by `ctx.request.id`, the tool name, and the explicit
fields that identify the effect (not `JSON.stringify` of raw model input):

<!-- from: packages/examples/docs/opencode-teller.ts#tool -->

```ts
const transfer = (ctx: restate.SessionContext): Plugin.Plugin => ({
  id: 'teller.tools',
  async setup(plugin) {
    const reg = await plugin.tool.transform((editor) => {
      // Remove OpenCode's built-in tools; expose only `transfer`.
      for (const { id } of editor.list()) editor.remove(id);
      editor.add({
        name: 'transfer',
        description: 'Move an amount of money from one account to another.',
        input: z.object({ from: z.number(), to: z.number(), amount: z.number().min(1) }),
        options: { codemode: false },
        execute: async (move) => {
          // Key by the invocation, tool name, and explicit effect fields: OpenCode gives a resumed call a new id.
          const idempotencyKey = `${ctx.request.id}:transfer:${move.from}:${move.to}:${move.amount}`;
          const moved = await ctx.rpc(books, 'main', { idempotencyKey }).transfer(move);
          return { content: moved };
        },
      });
    });
    return () => reg.dispose();
  },
});
```

That key gives up two things: two calls of one tool with the same fields in one
invocation deduplicate to one effect, and a call made again with different
fields produces another effect. An effect that must happen once whatever the
model sends needs an idempotency check of its own at the callee.

## Long work

A tool that works for minutes needs nothing written: in pi, LangGraph and OpenCode,
`ask` runs the whole turn inside one `ctx.stoppable` scope, which keeps the
attempt alive
([long work](../sessions/long-work.md#what-keeps-an-attempt-alive)). Hand the
framework's signal to the work, so a cancellation stops it. If a tool's own
long work may run at the same time as a sibling tool waiting in
`ctx.suspendable`, wrap the long work in `ctx.working` so the paused turn scope
does not stop keeping it alive.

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
    const reg = await plugin.tool.transform((editor) => {
      for (const { id } of editor.list()) editor.remove(id);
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
    return () => reg.dispose();
  },
};
```

## Waiting on another service

A tool whose call to another service takes long holds the process while it
waits, kept alive. Await the call in `ctx.suspendable` instead, as the
`transfer` tool above does: if nothing else keeps the attempt alive (no other
scope open, no database call waiting), the invocation suspends on the call,
holding no process ([long work](../sessions/long-work.md#what-suspends)). When
the call answers:

- the next attempt resumes the turn and runs the tool call again under the
  same call id; the keyed call gets the callee's result;
- the model is not asked again for the reply that called the tool;
- what the tool did before its `ctx.suspendable` is done again.

Because `ask` wraps the whole turn in one `ctx.stoppable` scope in all three
frameworks, `ctx.suspendable` pauses that scope, and another tool running
beside a suspending tool is not kept alive in its own work unless it wraps that
work in `ctx.working`.

In OpenCode, when a suspended call answers, `SessionRestart` marks the cut-off
tool call as interrupted, adds a synthetic restart notice, and makes one model
request after the resume. Whether the model then calls the tool again is the
model's choice: when it does, the keyed call gets the callee's result; when it
does not (observed with `gpt-6-sol`), the turn ends with an answer that does not
know the tool's result, although the effect already happened. Prefer awaiting
the call directly (as `opencode-teller.ts` does) to hold the process instead,
unless an answer that may not know the tool's result is acceptable.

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
      // One approval per tool call: the same key in every invocation that runs or resumes this call.
      const key = `${ctx.key}:${callId}`;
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

```mermaid
sequenceDiagram
    participant A1 as turn, attempt 1
    participant W as approvals/alice:c1
    participant P as the supervisor
    participant A2 as turn, attempt 2
    A1->>W: ctx.suspendable: decision(request)
    Note over A1: the invocation suspends, holding no process
    P->>W: decide "approved"
    W-->>A2: the decision starts the next attempt
    A2->>W: decision(request), the same key
    W-->>A2: "approved", at once
    A2->>A2: the tool's result goes to the model
```

- The model's word is no approval. The service that moves the money checks the decision itself (in the `approvals`
  workflow, or a token `decide` returns), and `decide` checks who may decide for that key.
- A turn cancelled while it waits leaves the approval open: its `decision` call is not cancelled
  ([limits](limits.md#across-the-frameworks)). If a late decision must not count, record the cancelled turn and check
  it before acting.
- A workflow fits a decision that outlives the turn and that others look up by its key. A signal to the invocation
  ([signals](../sessions/signals.md)) fits events that belong to one invocation and end with it.
- In OpenCode, the resumed turn asks the model again, which may answer without calling `request_approval` again
  ([waiting on another service](#waiting-on-another-service)).

## Stopping

A cancellation aborts the signal the framework hands the tool. A tool need
not pass the signal to its `ctx.rpc` calls: a cancellation rejects and
cancels the pending ones
([cancellation](../sessions/cancellation.md#how-a-cancellation-reaches-the-handler)).

| Framework | The signal                                        | A tool that ignores it                                                                        |
| --------- | ------------------------------------------------- | --------------------------------------------------------------------------------------------- |
| pi        | `context.abortSignal`, the third argument         | Runs to its end, kept alive; then the turn ends cancelled.                                    |
| LangGraph | `signal` of the second argument (`config.signal`) | The turn ends at once; the tool runs on in the process.                                       |
| OpenCode  | `signal` of the second argument (`{ signal }`)    | After OpenCode's ~5 s grace window, the turn ends cancelled; the tool runs on in the process. |

A tool call that starts after the cancellation does not run: pi and OpenCode check the signal before each tool, and in
LangGraph `sessionContext(config)` throws once `config.signal` has aborted.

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

OpenCode catches a tool's throw, records it as an error tool result for the
model, ends the tool's span with the error, and continues the run.

## Where the frameworks differ

|                           | pi                                                                       | LangGraph                                                         | OpenCode                                                                                                                              |
| ------------------------- | ------------------------------------------------------------------------ | ----------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------- |
| The call id               | `callId` of the second argument                                          | `toolCall.id` of the second argument                              | new id if the model retries on resume; key by invocation, tool name and explicit effect fields                                        |
| The tool's `ctx`          | built per invocation and passed in `options.tools`                       | `sessionContext(config)` from the second argument                 | `plugins: (ctx) => [...]`                                                                                                             |
| Kept alive                | the whole turn (`ask`'s `ctx.stoppable`)                                 | the whole run (`ask`'s `ctx.stoppable`)                           | the whole run (`ask`'s `ctx.stoppable`)                                                                                               |
| `ctx.suspendable`         | pauses the turn's scope; put concurrent long work in `ctx.working`       | pauses the run's scope; put concurrent long work in `ctx.working` | pauses scope; resume asks the model again (may answer without re-calling); prefer awaiting directly; sibling work needs `ctx.working` |
| A call cut off by a crash | runs again, same id (`replay: 'safe'`); otherwise answered "interrupted" | runs again, same id, unless its result was stored                 | marked interrupted; model asked again with restart notice (model chooses whether to re-call)                                          |
| A tool that throws        | an error result the model sees, a `TerminalError` included               | `ToolNode`'s error message the model sees                         | an error result the model sees                                                                                                        |
| Its span                  | `tool <name>`, what the tool does beside it                              | `tool <name>`, what the tool does beside it                       | `tool <name>`, what the tool does beside it                                                                                           |

## Exactly

- [U-1 to U-5, U-7, U-9, U-10](../semantics.md#5-suspension-in-a-turn): what keeps a turn
  alive and when it suspends.
- [C-4, C-5, C-6, C-7, C-12 to C-14](../semantics.md#4-cancellation-of-a-turn): a tool
  cancelled.
- [T-14](../semantics.md#pi), [T-23](../semantics.md#langgraph), [T-41, T-48](../semantics.md#opencode): a tool
  call cut off by a crash.
- [T-39, T-40, T-47](../semantics.md#3-turn): a tool call's span.
- [A-32](../semantics.md#authors-and-model-providers): the idempotency key is
  the author's.
- [A-9](../semantics.md#restate): a workflow's `run` cannot be called again
  by key.
- [S-25 to S-28](../semantics.md#suspension),
  [S-29](../semantics.md#calls-and-sends-across-attempts): `ctx.suspendable`
  and keyed calls.
