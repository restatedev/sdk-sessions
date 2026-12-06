// OpenCode 2.4 on a session object's database, with OpenCode's own API.
//
//   const opencode = withOpenCode({ config, model, agent: 'build', plugins: (ctx) => [tools(ctx)] });   // module scope
//   chat: (ctx, message: string) => opencode(ctx, ({ ask }) => ask(message))
//
// The closure gets `plugins` (the option's first), `ask(message, { requestId })`,
// `messages()` and `host()` (factory.ts). The host it boots is
// `openOpenCode(database(ctx.db, 'opencode'), options)`, closed when the
// closure ends. `database(ctx.db, name)` (from @restatedev/sessions/internal)
// is a separate database of the key, beside `ctx.db`: OpenCode boots only on a
// database that is empty or its own. `openOpenCode` boots OpenCode's workerd profile on it (db.ts).
//
// Crash: each OpenCode transaction is one session transaction. A prompt submitted
// under the message id `msg_` + the request id is found again by a retry,
// which then waits for the turn instead of submitting it again. The boot sweeps
// the turns a crashed attempt left claimed and, with the default `restart:
// 'resume'`, resumes them by asking the model to continue. A tool call the crash
// cut off fails as interrupted: its result is lost, and a call the model makes
// again has a NEW id, and the same input: a tool keys its call to another
// service by the request id and its input.
//
// Keep-alive: `stoppedBy` (stop.ts) keeps one pinned `ctx.stoppable` scope open
// for the whole turn. OpenCode tells a plugin where a tool call starts and ends,
// but a suspended call could not be picked up again (the next boot fails it as
// interrupted), so a `ctx.suspendable` in a tool does not pause the turn. See the
// `SessionContext` docs in @restatedev/sessions.
//
// Spans: each model request (OpenCode's step) and each tool call is a span of
// the invocation, `model <provider>/<model id>` and `tool <name>`, from
// OpenCode's events and tool hooks (spans.ts), which only observes.
//
// Stop: on a cancellation `stoppedBy` interrupts the turn, which OpenCode stores,
// and the wait fails, which ends the invocation as cancelled. At the attempt's
// end the wait stops, and the next attempt's boot resumes the turn. Either way,
// closing the host then aborts a model request that has not started streaming.
export { openOpenCode, type Fence, type Host, type OpenOptions, type Restart } from './db.ts';
export { database } from '@restatedev/sessions/internal';
export { stoppedBy } from './stop.ts';
export { withOpenCode, type AskOptions, type OpenCode, type OpenCodeMessage, type OpenCodeOptions } from './factory.ts';
