# OpenCode

The adapter boots an embedded OpenCode host on the key's `opencode` database for each `ask`. It reads and resumes any unfinished execution, then looks up or submits the prompt in `ses_main`. It waits for the session to settle before extracting the requested answer and closing the host.

Install the exact OpenCode peers from the repository. This adapter uses OpenCode's internal core and server modules, so keep the versions paired.

```sh
npm install @restatedev/sessions@0.14.0 @restatedev/agents@0.14.0 \
  @opencode/core@2.4.5 @opencode/plugin@2.4.5 @opencode/server@2.4.5 \
  effect@4.1.0 zod
```

Use the `config`, `model`, and `plugins` fields of `OpenCodeOptions`. Plugins can be constructed from the handler context. For a domain agent, the upstream example replaces OpenCode's default coding tools with the app's own tools.

```ts
handlers: {
  chat: (ctx, message: string) => ask(ctx, options, message),
  history: (ctx) => messages(ctx, options),
},
```

`messages` starts the host in an exclusive handler, reads the native records, and leaves unfinished turns alone. The handler waits in the key's queue.

## Recovery asks the model what to do next

A cut-off tool is marked interrupted. OpenCode adds its restart notice and calls the model again. The model can ask for the tool under a new ID or finish without that result. Model text following this recovery is insufficient to know whether a previous callee already applied an operation. Check a domain receipt.

For a tool that must collect a downstream result before the model proceeds, awaiting the RPC directly keeps the current attempt alive. Use `ctx.suspendable` when you can tolerate the model choosing how to continue on resume. This is a material difference from the safe replay path in pi.

OpenCode can use an additional model request to generate the session's title on its first turn. Its adapter records primary step spans. The OpenAI provider's WebSocket path and its HTTP `fetch` path also differ. See upstream when configuring a custom transport.

[OpenCode setup, tool registry and transport](https://github.com/restatedev/sdk-sessions/blob/23ec4485b90f8100ee09d723e0f45176f0aa50bc/docs/agents/opencode.md) · [Complete example](https://github.com/restatedev/sdk-sessions/blob/23ec4485b90f8100ee09d723e0f45176f0aa50bc/packages/examples/basic/opencode.ts) · [Recovery and interruption tests](https://github.com/restatedev/sdk-sessions/blob/23ec4485b90f8100ee09d723e0f45176f0aa50bc/packages/agents/test/opencode.test.ts).
