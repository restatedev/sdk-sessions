# pi

Import `ask` and `messages` from `@restatedev/agents/pi`. A turn opens a pi Harness over the key's database, submits to its root conversation, waits for the submission to settle, and closes the Harness. The [first agent](../start/first-agent.md) contains a complete setup.

```ts
handlers: {
  chat: (ctx, message: string) => ask(ctx, options, message),
  history: (ctx) => messages(ctx, options),
},
```

Build tools that need `ctx` for the current handler invocation. The `agent` option supplies the configuration for a new conversation. For an existing root, use `openStorage(ctx.db)` plus Harness `configure` to change it.

## A retry rejoins the same submission

The request ID goes directly to pi's submission record. An existing completed ID returns the stored answer or already settled error. A safe interrupted call can run again before the prompt is answered. A tool without safe replay can receive an interrupted result instead.

The adapter sets the Harness restart limit to infinity by default, since suspensions and process restarts also reopen it. The model retry policy is separate. Its default can end the turn on the fourth model failure or interrupted model request. Changing the restart limit alone does not change model retries.

Use [a stable key at the callee](../agents/tools.md) for a replay-safe tool. A later invocation can pick up an unfinished pi run left by a kill, so using only `ctx.request.id` for the tool's externally visible effect can duplicate it.

[pi package guide](https://github.com/restatedev/sdk-sessions/blob/23ec4485b90f8100ee09d723e0f45176f0aa50bc/docs/agents/pi.md) · [Working tool and configuration example](https://github.com/restatedev/sdk-sessions/blob/23ec4485b90f8100ee09d723e0f45176f0aa50bc/packages/examples/docs/pi-teller.ts) · [pi tests](https://github.com/restatedev/sdk-sessions/blob/23ec4485b90f8100ee09d723e0f45176f0aa50bc/packages/agents/test/pi.test.ts).
