// OpenCode 2.2 on a session object's database, with OpenCode's own API.
//
//   const opencode = withOpenCode({ config, model, agent: 'build', plugins: (ctx) => [tools(ctx)] });   // module scope
//   chat: (ctx, message: string) => opencode(ctx, ({ ask }) => ask(message))
//
// The closure gets `plugins` (the option's first), `ask(message)`,
// `messages()` and `host()` (factory.ts). The host it boots is
// `openOpenCode(database(ctx.db, 'opencode'), options)`, closed when the
// closure ends. `database(ctx.db, name)` (from @restatedev/sessions/internal)
// is a separate database of the key, beside `ctx.db`: OpenCode boots only on a
// database that is empty or its own. `openOpenCode` boots OpenCode's workerd profile on it (db.ts).
//
// Crash: each OpenCode transaction is one session transaction. A prompt submitted
// under a message id derived from the request id is found again by a retry,
// which then waits for the turn instead of submitting it again. The boot sweeps
// the turns a crashed attempt left claimed and, with the default `restart:
// 'resume'`, resumes them by asking the model to continue. A tool call the crash
// cut off fails as interrupted: its result is lost, and a call the model makes
// again has a NEW id.
//
// Keep-alive: OpenCode has no hook at a model request's or tool call's end, so
// `stoppedBy` (stop.ts) keeps one pinned `ctx.stoppable` scope open for the whole
// turn. A `ctx.suspendable` in a tool does not pause it: a suspended call's
// result would be lost. See the `SessionContext` docs in @restatedev/sessions.
//
// Stop: on a cancellation `stoppedBy` interrupts the turn, which OpenCode stores,
// and the wait fails, which ends the invocation as cancelled. At the attempt's
// end the wait stops, and the next attempt's boot resumes the turn. Either way,
// closing the host then aborts a model request that has not started streaming.
export { openOpenCode, type Fence, type Host, type OpenOptions, type Restart } from './db.ts';
export { database } from '@restatedev/sessions/internal';
export { stoppedBy } from './stop.ts';
export { withOpenCode, type OpenCode, type OpenCodeMessage, type OpenCodeOptions } from './factory.ts';
