// LangGraph on a session object's database, with LangGraph's own API.
//
//   const teller = withLangGraph({ app: (ctx, checkpointer) => graph(ctx).compile({ checkpointer }) });  // module scope
//   chat: (ctx, message: string) => teller(ctx, ({ ask }) => ask(message))
//
// The closure gets `ask(message)`, `messages()`, the invocation's `app` and its
// run's `config` (factory.ts); in a view, `messages()`, `app` and the thread.
// It is this wiring of the pieces below:
//
//   const app = graph.compile({ checkpointer: new SqlCheckpointSaver(ctx.db) });
//   const kept = new KeepRunAlive(ctx);
//   const config = { configurable: { thread_id: 'main' }, durability: 'sync', callbacks: [kept], signal: kept.signal };
//   try { await app.invoke(input, config) } catch (e) { throw terminalOf(e) ?? e } finally { kept.releaseAll() }
//
// Crash: `SqlCheckpointSaver` stores the graph's checkpoints in the key's
// database (checkpointer.ts). With `durability: 'sync'` each step is stored
// before the next runs, so a retry resumes the run from its last step with
// `invoke(null, config)`. A stored model reply is not requested again. A tool
// call cut off by a crash or a suspension runs again under the SAME tool call
// id, so a callee invoked with an idempotency key built from that id runs once
// and its result reaches the model. `ask` tells whether its input is already in
// the thread (a message whose id is the request id): invoking with the input
// again would start a new run.
//
// Keep-alive: `KeepRunAlive` is a callback handler that keeps a `ctx.stoppable`
// scope open while a model request is open or a tool runs, wherever the graph
// calls them (keepalive.ts). A tool may await a call to Restate in
// `ctx.suspendable`, so the invocation can suspend on it. Call `releaseAll()`
// once the run has ended. See the `SessionContext` docs in @restatedev/sessions.
//
// Stop: `kept.signal` in the run's config aborts on a cancellation or at the
// attempt's end, and LangGraph stops the run, its model request and its tool.
// On a cancellation the run fails and the invocation ends as cancelled. At the
// attempt's end nothing is stored, and the next attempt resumes the run.
//
// `terminalOf` (errors.ts) makes LangGraph errors that a retry would meet again
// terminal, so Restate does not retry them and ask the model each time.
export { SqlCheckpointSaver } from './checkpointer.ts';
export { KeepRunAlive } from './keepalive.ts';
export { terminalOf } from './errors.ts';
export { withLangGraph, type LangGraph, type LangGraphOptions, type LangGraphView } from './factory.ts';
