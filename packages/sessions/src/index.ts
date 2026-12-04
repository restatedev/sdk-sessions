// Session objects: Restate virtual objects whose state is a SQL database per
// key. It is the Restate SDK, with `restate.sessionObject` beside its own
// objects, services and workflows:
//
//   import * as restate from '@restatedev/sessions';
//
//   const notes = restate.sessionObject({
//     name: 'notes',
//     schema: ['CREATE TABLE notes (text TEXT NOT NULL)'],
//     handlers: {
//       add: async (ctx, text: string) => {
//         await ctx.db.execute('INSERT INTO notes (text) VALUES (?)', [text]);
//       },
//     },
//     views: {
//       list: async (ctx) => ctx.db.query<{ text: string }>('SELECT text FROM notes'),
//     },
//   });
//
// See README.md.

// The SDK, and what this module adds to it (or declares in its place: its
// `Client`, `SendClient` and `Target` are a session object's, and `serve`
// takes the services, with what they need beside them).
export * from '@restatedev/restate-sdk';
export type { Database, DatabaseReader, DatabaseWriter, Row, SqlParam, SqlValue, Transaction } from './session.ts';
export type { Step } from './schema.ts';
export {
  sessionObject,
  type Cancel,
  type Entry,
  type HandlerOptions,
  type SessionContext,
  type SessionRequest,
  type ViewContext,
} from './object.ts';
export type { CallOptions, Client, Rpc, Send, SendClient, SendOptions, Target } from './calls.ts';
// A handle on what another deployment serves: named and typed, not implemented here.
export { remote } from './calls.ts';
// In place of the SDK's: the services, on PORT, with what they need beside
// them; `connect`, the same for Restate Cloud (the SDK's own leaves them out);
// and `served`, the services with what they need, for an endpoint of your own
// — which runs them on the VM too (`endpoint.ts`).
export { connect, serve, served } from './serve.ts';
