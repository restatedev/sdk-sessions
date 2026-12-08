# Tools and side effects

A tool is a function registered with the framework. The agent adapter ties its execution to the session attempt. The framework supplies a tool call ID and a cancellation signal, and it decides what happens to an interrupted tool.

## Use an identity the receiver can recognize

For pi and LangGraph, a resumed run can rerun a stored tool request under the same call ID. The retry can be under a different Restate invocation if a later `ask` resumes an old run. Use the key and stable tool call ID, plus any service, thread, or operation namespace needed to avoid collisions. The receiver can use a domain receipt when the original invocation's idempotency retention has expired.

A pi tool calls a reservation service along these lines:

```ts
execute: async ({ sku, quantity }, { callId }) => {
  const idempotencyKey = `assistant:${ctx.key}:${callId}`;
  const result = await ctx.suspendable(() =>
    ctx.rpc(inventory, sku, { idempotencyKey }).reserve(quantity),
  );
  return { output: [{ type: 'text', text: result }] };
},
```

Declare `replay: 'safe'` for this pi tool only when operations such as that reservation are safe to reissue. LangGraph tools get the call ID from the tool config and the session context via `sessionContext(config)`.

## When the framework can generate a different call ID

OpenCode can put interrupted work back to the model. A repeated tool request then has a new framework call ID. A key derived from the invocation, tool name, and effect fields can recognize it during retries of the same invocation, provided the fields define the same operation. After a kill, recovery can run in a new invocation too. Use a domain operation ID independent of both IDs when the effect must deduplicate across that boundary.

Imagine a model received permission to create a particular reservation and then lost the tool response. A stable reservation ID lets the next tool call find its receipt. A key based only on `sku` would accidentally merge distinct reservations for the same item. Choose an identity that describes one operation without equating every repeat of similar inputs.

## External I/O and cancellation

Forward the framework's signal to slow HTTP clients or other I/O that supports it. A stopped provider request can already have been processed. A tool that ignores cancellation may keep running locally after the handler has finished, depending on the adapter. Enforce any critical side-effect policy at the receiver.

| Adapter   | Signal supplied to a tool                  | If the tool ignores it                                                                |
| --------- | ------------------------------------------ | ------------------------------------------------------------------------------------- |
| pi        | The tool execution context's `abortSignal` | Cancellation can wait for the tool to settle                                          |
| LangGraph | `config.signal`                            | The turn can end while the function keeps running locally                             |
| OpenCode  | `signal` in the tool context               | The turn can end after OpenCode's interrupt grace period while the function continues |

Frameworks can convert tool exceptions into results visible to the model. In pi, throwing a `TerminalError` from inside a tool typically becomes a tool error result. Decide at the handler boundary when the invocation itself should fail terminally.

The agent's displayed reply is not a ledger. Read a durable receipt to verify an important effect, including after a cancellation or crash. [Tool patterns by framework](https://github.com/restatedev/sdk-sessions/blob/23ec4485b90f8100ee09d723e0f45176f0aa50bc/docs/agents/tools.md) · [Tool behavior tests](https://github.com/restatedev/sdk-sessions/blob/23ec4485b90f8100ee09d723e0f45176f0aa50bc/packages/agents/test/tools.test.ts) · [OpenCode recovery limits](https://github.com/restatedev/sdk-sessions/blob/23ec4485b90f8100ee09d723e0f45176f0aa50bc/docs/agents/limits.md#opencode).
