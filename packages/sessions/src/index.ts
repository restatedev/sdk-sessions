// Session objects: Restate virtual objects whose state is a SQL database per
// key. This module is the Restate SDK (`import * as restate from
// '@restatedev/sessions'`) plus `restate.sessionObject` (example in object.ts).
// See README.md.

// The SDK, plus additions. `Client`, `SendClient`, `Target`, `serve` and
// `connect` replace the SDK exports of the same name.
export * from '@restatedev/restate-sdk';
export type { Database, DatabaseReader, DatabaseWriter, Row, SqlParam, SqlValue, Transaction } from './session.ts';
export type { Step } from './schema.ts';
export {
  sessionObject,
  type Cancel,
  type Entry,
  type HandlerOptions,
  type SessionContext,
  type ViewContext,
} from './object.ts';
export type { CallOptions, Client, Rpc, Send, SendClient, SendOptions, Target } from './calls.ts';
export { remote } from './calls.ts';
// See serve.ts.
export { connect, serve, served } from './serve.ts';
