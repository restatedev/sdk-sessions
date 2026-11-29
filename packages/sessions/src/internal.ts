// Internal exports. For tests: attempts and databases over their own hosts
// and stores. For the libraries in this repository: schemas, extra databases,
// keep-alive scopes, and the copy of the Restate SDK that @restatedev/sessions
// runs, so that journaled handlers of a library serve beside its objects.
export * as sdk from '@restatedev/restate-sdk';
export { ensureSchemas, Schema } from './schema.ts';
export { asDatabase, lazyDatabase, database, deferSql, undeferSql, Attempt } from './session.ts';
export {
  open,
  type Connection,
  type Store,
  type ConnectionTransaction,
  type Stoppable,
  type Suspendable,
  type Working,
} from './database.ts';
// For tests that drive an attempt on the VM.
export { AttemptDriver, AttemptShutDown } from './driver.ts';
export type { AttemptHost } from './host.ts';
// For test attempts, and for integrations whose framework hooks hold scopes open (see stop.ts).
export { locateScopes, type Scope, Stop } from './stop.ts';
export { Vm } from './vm.ts';
export { served } from './serve.ts';
export { configOf, contextOf, HEAD_KEY, invoke, openScope, withAttempt } from './object.ts';
