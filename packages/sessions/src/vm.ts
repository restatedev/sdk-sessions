// The VM of a session object attempt: the explicit recovery state machine of
// shared-core, through the addon (`native/src/vm.rs`). How an attempt uses it:
// see driver.ts. The VM is synchronous and does no I/O: every call only
// buffers output.
import { addon, CODE, codeOf } from './addon.ts';

/** A header of the request, or of a call. */
export interface VmHeader {
  key: string;
  value: string;
}

/** A terminal failure: what a handler throws, and what a failed action completes with. */
export interface VmFailure {
  code: number;
  message: string;
  metadata: VmHeader[];
}

/** Written before the body. */
export interface VmResponseHead {
  statusCode: number;
  headers: VmHeader[];
}

/** The invocation's input, once the VM is ready to execute. */
export interface VmInput {
  invocationId: string;
  key: string;
  headers: VmHeader[];
  input: Buffer;
  scope?: string;
  limitKey?: string;
  idempotencyKey?: string;
}

/** The handles of a call: its invocation id, and its result. */
export interface VmCallHandle {
  invocationId: number;
  result: number;
}

/** A ready result. `kind` says which field holds it. */
export type VmNotification = { handle: number } & (
  | { kind: 'void' }
  | { kind: 'success'; bytes: Buffer }
  | { kind: 'failure'; failure: VmFailure }
  | { kind: 'stateKeys'; keys: string[] }
  | { kind: 'invocationId'; id: string }
);

/** Where the attempt is: `starting` until the input is in, then `running`, then `closed`. */
export type VmState = 'starting' | 'running' | 'closed';

/**
 * A command returns a handle, notified later through
 * {@link Vm.takeNotification}. A fire-and-forget command is notified
 * immediately.
 */
export interface Vm {
  /** The driver tick, called on this thread after the database store acts on the VM from the runtime thread. */
  setScheduler(scheduler: () => void): void;

  getResponseHead(): VmResponseHead;

  notifyInput(buffer: Uint8Array): void;
  /** While the handler runs, this shuts the attempt down. */
  notifyInputClosed(): void;
  takeOutput(): Buffer;

  isReadyToExecute(): boolean;
  input(): VmInput;

  /** The next ready result, in no particular order, or `null`. Throws once the attempt is closed. */
  takeNotification(): VmNotification | null;

  call(
    service: string,
    handler: string,
    buffer: Uint8Array,
    key?: string,
    idempotencyKey?: string,
    headers?: VmHeader[],
    name?: string,
  ): VmCallHandle;
  /** Returns the handle of the invocation id. `delay` is in milliseconds. */
  send(
    service: string,
    handler: string,
    buffer: Uint8Array,
    key?: string,
    delay?: number,
    idempotencyKey?: string,
    headers?: VmHeader[],
    name?: string,
  ): number;
  cancelInvocation(invocationId: string, name?: string): number;

  heartbeat(): void;
  /** Also true for a cancellation that arrived in an earlier attempt. */
  isCancelled(): boolean;
  /** Fail the pending reads and acks of the database store. They live in the addon, out of reach of the driver. */
  endStateWaits(): void;
  /** Release the scheduler: it holds the driver tick, so the driver and this VM would never be freed. */
  clearScheduler(): void;
  state(): VmState;

  endSuccess(buffer: Uint8Array): void;
  endFailure(failure: VmFailure): void;
  /** Fail the attempt, for example with a retryable error from the handler. */
  notifyError(message: string, stacktrace?: string, delayOverrideMs?: number): void;
}

export const Vm = addon.Vm;

/** Verifies the Restate request signature for invocations that skip the SDK handler (endpoint.ts). */
export interface Identity {
  /** `null` (the addon answers `None`) if the headers carry a signature of `path` by one of the keys, else why not. */
  verify(path: string, headers: VmHeader[]): string | null;
}

export const Identity = addon.Identity;

/** Whether `error` means Restate shut the attempt down, rather than a failure. */
export const isShutDown = (error: unknown): boolean => error instanceof Error && codeOf(error) === CODE.shutDown;
