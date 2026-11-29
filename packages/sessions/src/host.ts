// What one attempt of a session object's handler runs on.
import type * as restate from '@restatedev/restate-sdk';
import type { Store } from './database.ts';
import type { Stop } from './stop.ts';
import type { Vm } from './vm.ts';

/** What one attempt runs on: the driver over its VM (handler.ts), or a test's fake (test/support.ts). */
export interface AttemptHost {
  readonly key: string;
  /** Its `attemptCompletedSignal` aborts, with the error that ended it, when the attempt ends. */
  readonly request: restate.Request;
  /** See stop.ts. */
  readonly stop: Stop;
  /** The addon reads and writes the object state on it. A test gives `store` instead. */
  readonly vm?: Vm;
  /** The object's state in JavaScript, for an attempt without a VM (tests). */
  readonly store?: Store;
  call(call: restate.GenericCall<unknown, unknown>): Promise<unknown> & { invocationId: Promise<string> };
  send(send: restate.GenericSend<unknown>): void;
  cancel(invocationId: string): void;
}
