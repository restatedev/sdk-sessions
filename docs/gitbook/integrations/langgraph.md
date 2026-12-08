# LangGraph

Compile your graph with `new SqlCheckpointSaver()`. The integration supplies the session context through the graph run config. A tool or node that needs SQL, a call, or a send retrieves it with `sessionContext(config)`.

```ts
const assistant = restate.sessionObject({
  name: 'assistant',
  handlers: {
    chat: (ctx, prompt: string) => ask(ctx, graph, prompt),
  },
  views: {
    history: async (ctx) =>
      (await messages(ctx.db)).map((message) => ({
        type: message.getType(),
        text: message.text,
      })),
  },
});
```

Here `graph` is already compiled with the SQL checkpointer, and both functions come from `@restatedev/agents/langgraph`. The real graph can bind tools and filter or summarize model input. The history view reads the latest committed messages channel as of its invocation snapshot.

## The human message anchors recovery

`ask` looks up the current request ID on a human message in the thread. When it owns the latest human message and the snapshot has tasks, it invokes the graph with `null` to resume. When it finds a prior message with settled state, it reads the answer from the messages around it. A new request adds error results for open tool calls before adding its new human message.

Keep the in-flight human message and ID available to this lookup. If the graph removes it, a retry can treat the request as new. If graph nodes add their own `HumanMessage` inside a turn, the default adapter can mistake it for a turn boundary. In that case own the resume logic through `runConfig` and `app.invoke` with the appropriate input.

The default thread is `main`. You may set another name in the ask options and use the same name when reading history. This does not change Restate's exclusive queue for the key.

[LangGraph setup and recovery](https://github.com/restatedev/sdk-sessions/blob/23ec4485b90f8100ee09d723e0f45176f0aa50bc/docs/agents/langgraph.md) · [Complete graph and tool example](https://github.com/restatedev/sdk-sessions/blob/23ec4485b90f8100ee09d723e0f45176f0aa50bc/packages/examples/docs/langgraph-teller.ts) · [Checkpointer](https://github.com/restatedev/sdk-sessions/blob/23ec4485b90f8100ee09d723e0f45176f0aa50bc/packages/agents/src/langgraph/checkpointer.ts).
