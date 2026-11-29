// One attempt of a session object's handler on the explicit recovery VM
// (`vm.ts`, `native/src/vm.rs`).
//
// No replay: every attempt runs the handler from its first line and recovers
// from the state that earlier attempts committed. Each VM action returns a
// handle. Its result arrives later as a notification for that handle, which
// settles the action's promise here. So the handler can await actions in any
// combination (`Promise.all`, `Promise.race`).
//
// Two things move the attempt forward:
// - The input pump (handler.ts) is the only reader of the request body. It
//   passes each chunk, and the end of the body, to the VM.
// - The tick runs after every call into the VM, at most once per microtask
//   turn. It writes the VM output, settles the promises of completed actions,
//   and notices the end of the attempt. This batches the output of actions
//   issued in the same turn, and flushes it before the event loop can block.
//
// The attempt ends when Restate closes the request body (after its inactivity
// timeout), or when the VM closes. From then on every action throws, pending
// promises reject with the reason, and `request.attemptCompletedSignal`
// aborts. A retry runs the handler again from the start.
//
// Heartbeats keep Restate from shutting the attempt down while a keep-alive
// scope is open (see stop.ts). One timer serves them and outlives a run of
// scopes, so the per-statement database keep-alive does not arm and clear a
// timer each time. It re-arms only while a scope is open, and beats only after
// a full interval with nothing written: silence never reaches twice that.
import * as restate from '@restatedev/restate-sdk';
import { Stop } from './stop.ts';
import { isShutDown, type Vm, type VmFailure, type VmInput, type VmNotification } from './vm.ts';

/**
 * RESTATE_SESSIONS_HEARTBEAT (ms), or 20 seconds. Restate's inactivity timeout
 * is a minute by default: a deployment that shortens it
 * (`RESTATE_WORKER__INVOKER__INACTIVITY_TIMEOUT`) must shorten this too.
 */
function heartbeatMs(): number {
  const set = Number(process.env.RESTATE_SESSIONS_HEARTBEAT);
  return Number.isFinite(set) && set > 0 ? set : 20_000;
}

/** Restate shut the attempt down. A new attempt runs the handler from the start. */
export class AttemptShutDown extends Error {
  constructor() {
    super('Restate shut the attempt down; a new attempt will run the handler from the start');
    this.name = 'AttemptShutDown';
  }
}

/** The attempt failed, and Restate retries it. */
export class AttemptFailed extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'AttemptFailed';
  }
}

/** A failed action as the SDK's `TerminalError`, so that user code catches it. */
function terminal(failure: VmFailure): restate.TerminalError {
  return new restate.TerminalError(failure.message, {
    errorCode: failure.code,
    metadata: Object.fromEntries(failure.metadata.map(({ key, value }) => [key, value])),
  });
}

/**
 * Mark `promise` handled: the end of the attempt rejects every pending promise,
 * and one nobody awaits (a lost race) would crash the process.
 */
export function quiet<T>(promise: Promise<T>): Promise<T> {
  promise.catch(() => {});
  return promise;
}

function settled(notification: VmNotification): { value: unknown } | { error: Error } {
  switch (notification.kind) {
    case 'void':
      return { value: undefined };
    case 'success':
      return { value: notification.bytes };
    case 'failure':
      return { error: terminal(notification.failure) };
    case 'stateKeys':
      return { value: notification.keys };
    case 'invocationId':
      return { value: notification.id };
    default:
      // An unknown kind settles with no value rather than leaving the promise pending forever.
      return { value: undefined };
  }
}

interface Call {
  id: Promise<string>;
  done: boolean;
  cancelled: boolean;
}

/** `id` marks an invocation id, which must settle even through a cancellation: cancelling the call needs it. */
interface Waiting {
  resolve: (value: unknown) => void;
  reject: (error: Error) => void;
  id: boolean;
}

export interface AttemptOptions {
  service: string;
  handler: string;
  /** A view: it reads beside the handlers and writes nothing. */
  shared?: boolean;
  /** The handler stops its own work on the stop signal (see stop.ts). */
  explicitCancellation?: boolean;
  /** For tests; defaults to {@link heartbeatMs}. */
  heartbeatMs?: number;
}

export class AttemptDriver {
  private readonly vm: Vm;
  private readonly write: (chunk: Uint8Array) => void;
  private readonly options: AttemptOptions;

  /** Set once the attempt is over, to what ended it. */
  private ended: Error | undefined;
  private readonly waiting = new Map<number, Waiting>();
  private queued = false;
  /** The calls this attempt made, keyed by the handle of their result. */
  private readonly calls = new Map<number, Call>();
  /** Issuing the cancellations of the calls; the handler's end waits for it. */
  private cancelling: Promise<void> | undefined;
  private cancellationIn = false;
  /** The one cancellation, stop signal and keep-alive scopes of this attempt: see stop.ts. */
  readonly stop = new Stop(() => this.startHeartbeats());
  private heartbeats: ReturnType<typeof setTimeout> | undefined;
  private readonly interval: number;
  /** Any write restarts Restate's inactivity timer. */
  private wroteAt = Date.now();
  private readonly aborter = new AbortController();
  /** The request's `attemptCompletedSignal`: aborts with what ended the attempt. */
  readonly completed: AbortSignal = this.aborter.signal;
  /** Read once: taking the input copies the body across the addon. */
  private theInput: VmInput | undefined;

  constructor(vm: Vm, write: (chunk: Uint8Array) => void, options: AttemptOptions) {
    this.vm = vm;
    this.write = write;
    this.options = options;
    this.interval = options.heartbeatMs ?? heartbeatMs();
  }

  notifyInput(chunk: Uint8Array): void {
    this.vm.notifyInput(chunk);
    this.schedule();
  }

  /** The end of the request body. While the handler runs, this means Restate shut the attempt down. */
  notifyInputClosed(): void {
    this.vm.notifyInputClosed();
    this.schedule();
  }

  isReadyToExecute(): boolean {
    return this.vm.isReadyToExecute();
  }

  /** Called by the VM after the database store acted on it from the runtime thread. */
  scheduleTick(): void {
    this.schedule();
  }

  private schedule(): void {
    if (this.queued) return;
    this.queued = true;
    queueMicrotask(() => (this.ended === undefined ? this.tick() : this.flush()));
  }

  /** Write what the VM has buffered. A closed attempt still flushes its last output. */
  private flush(): void {
    this.queued = false;
    const output = this.vm.takeOutput();
    if (output.length === 0) return;
    this.write(output);
    this.wroteAt = Date.now();
  }

  private tick(): void {
    this.queued = false;
    this.flush();
    if (this.ended !== undefined) return;
    let notification: VmNotification | null;
    try {
      while ((notification = this.vm.takeNotification()) !== null) {
        // A call is over once its result arrives, whatever it is.
        const call = this.calls.get(notification.handle);
        if (call !== undefined) call.done = true;
        const waiting = this.waiting.get(notification.handle);
        if (waiting === undefined) continue;
        this.waiting.delete(notification.handle);
        const result = settled(notification);
        if ('error' in result) waiting.reject(result.error);
        else waiting.resolve(result.value);
      }
    } catch (error) {
      this.end(isShutDown(error) ? new AttemptShutDown() : new AttemptFailed(String(error)));
      return;
    }
    // A cancellation has no notification; the VM reports it, also one from an earlier attempt.
    if (this.vm.isCancelled()) this.cancelled();
    if (this.vm.state() === 'closed') this.end(new AttemptShutDown());
  }

  private end(reason: Error): void {
    if (this.ended !== undefined) return;
    this.ended = reason;
    const waiting = [...this.waiting.values()];
    this.waiting.clear();
    for (const one of waiting) one.reject(reason);
    this.stopHeartbeats();
    // Nothing will answer the database's pending reads now. The scheduler
    // would keep this driver and the VM alive through the addon.
    this.vm.endStateWaits();
    this.vm.clearScheduler();
    // After `ended` is set, so nothing the stopping work does is stored. Before the request's signal, so a call
    // its listeners make is not failed by an owed cancellation.
    this.stop.end(reason);
    this.aborter.abort(reason);
  }

  get over(): Error | undefined {
    return this.ended;
  }

  /** Restate cancelled the invocation: cancel the calls in flight and reject pending results (see stop.ts). */
  private cancelled(): void {
    if (this.cancellationIn) return;
    this.cancellationIn = true;
    if (this.options.explicitCancellation) {
      this.stop.cancel({ signalOnly: true });
      return;
    }
    // Database waits in the addon are left to finish: Restate answers them promptly, and failing
    // the ack of a head write already sent would report a landed commit as cancelled.
    // `serveSession` holds the handler's end until the cancellations are issued.
    this.cancelling = quiet(this.cancelPreviousCalls().then(() => undefined));
    const failure = new restate.CancelledError();
    // Deleting the current entry during iteration is safe, and rejection
    // handlers run in a later microtask, so nothing is added meanwhile.
    let failedAResult = false;
    for (const [handle, waiting] of this.waiting) {
      if (waiting.id) continue;
      failedAResult = true;
      this.waiting.delete(handle);
      waiting.reject(failure);
    }
    this.stop.cancel({ failedAnAwait: failedAResult });
  }

  get cancellingCalls(): Promise<void> | undefined {
    return this.cancelling;
  }

  /**
   * Cancel the calls that have not answered. A call whose id has not arrived
   * is waited for: an uncancelled callee would run on with nothing waiting.
   */
  private async cancelPreviousCalls(): Promise<string[]> {
    const cancelled: string[] = [];
    // A snapshot: a call made while this loop awaits is not one this cancellation set out to stop.
    for (const call of Array.from(this.calls.values())) {
      if (call.done || call.cancelled) continue;
      let id: string;
      try {
        id = await call.id;
      } catch {
        continue; // its id never came: the attempt is over, or the call failed
      }
      if (call.done || call.cancelled) continue;
      call.cancelled = true;
      this.cancel(id);
      cancelled.push(id);
    }
    return cancelled;
  }

  /** Call the VM, then schedule a tick. Throws once the attempt has ended. */
  private act<T>(act: (vm: Vm) => T): T {
    if (this.ended !== undefined) throw this.ended;
    try {
      return act(this.vm);
    } catch (error) {
      if (isShutDown(error)) {
        this.end(new AttemptShutDown());
        throw this.ended;
      }
      throw error;
    } finally {
      this.schedule();
    }
  }

  private promise(handle: number, id = false): Promise<unknown> {
    if (this.ended !== undefined) return quiet(Promise.reject(this.ended));
    return quiet(
      new Promise<unknown>((resolve, reject) => {
        this.waiting.set(handle, { resolve, reject, id });
      }),
    );
  }

  /** A fire-and-forget action. It never throws: an ended attempt drops it, and a retry makes it again. */
  private tell(act: (vm: Vm) => unknown): void {
    if (this.ended !== undefined) return;
    try {
      this.act(act);
    } catch {
      // The attempt ended meanwhile.
    }
  }

  call(target: {
    service: string;
    handler: string;
    key?: string;
    input: Uint8Array;
    idempotencyKey?: string;
    headers?: { key: string; value: string }[];
  }): { result: Promise<Uint8Array | null>; invocationId: Promise<string> } {
    // An owed cancellation fails the call before it is made: once made, the
    // callee would run and nothing would cancel it.
    if (this.ended === undefined && this.stop.take()) {
      const cancelled = quiet(Promise.reject(new restate.CancelledError()));
      return { result: cancelled, invocationId: cancelled };
    }
    let handles: { invocationId: number; result: number };
    try {
      handles = this.act((vm) =>
        vm.call(target.service, target.handler, target.input, target.key, target.idempotencyKey, target.headers),
      );
    } catch (error) {
      const rejected = quiet(Promise.reject(error instanceof Error ? error : new Error(String(error))));
      return { result: rejected, invocationId: rejected };
    }
    const invocationId = quiet(this.promise(handles.invocationId, true).then((id) => String(id)));
    const result = quiet(
      this.promise(handles.result).then((value) => (value === undefined ? null : (value as Uint8Array))),
    );
    this.calls.set(handles.result, { id: invocationId, done: false, cancelled: false });
    return { result, invocationId };
  }

  /** A one-way send. A cancellation never fails it. */
  send(target: {
    service: string;
    handler: string;
    key?: string;
    input: Uint8Array;
    delay?: number;
    idempotencyKey?: string;
    headers?: { key: string; value: string }[];
  }): void {
    if (this.ended !== undefined) return;
    try {
      this.act((vm) =>
        vm.send(
          target.service,
          target.handler,
          target.input,
          target.key,
          target.delay,
          target.idempotencyKey,
          target.headers,
        ),
      );
    } catch (error) {
      // An ended attempt drops the send; the next attempt sends it again.
      // Any other error is a caller mistake (a bad delay) and throws, as on the SDK context.
      if (this.ended !== undefined) return;
      throw error;
    }
  }

  cancel(invocationId: string): void {
    this.tell((vm) => vm.cancelInvocation(invocationId));
  }

  /** The first scope opened: beat now if silent for a full interval, and arm the timer. */
  private startHeartbeats(): void {
    if (this.ended !== undefined) return;
    if (Date.now() - this.wroteAt >= this.interval) this.heartbeat();
    if (this.heartbeats === undefined && this.ended === undefined) this.arm(this.interval);
  }

  /** The timer fired. Stop if no scope is open; else beat if silent for a full interval, or wait out the rest. */
  private beat(): void {
    this.heartbeats = undefined;
    if (this.ended !== undefined || this.stop.alive === 0) return;
    const silent = Date.now() - this.wroteAt;
    if (silent < this.interval) {
      this.arm(this.interval - silent);
      return;
    }
    this.heartbeat();
    // A heartbeat can end the attempt.
    if (this.ended === undefined) this.arm(this.interval);
  }

  private arm(ms: number): void {
    this.heartbeats = setTimeout(() => this.beat(), ms);
    this.heartbeats.unref?.();
  }

  private heartbeat(): void {
    if (this.ended !== undefined) return;
    try {
      this.act((vm) => vm.heartbeat());
    } catch {
      // The attempt ended: the tick notices.
    }
  }

  private stopHeartbeats(): void {
    if (this.heartbeats === undefined) return;
    clearTimeout(this.heartbeats);
    this.heartbeats = undefined;
  }

  private input(): VmInput {
    this.theInput ??= this.vm.input();
    return this.theInput;
  }

  /** Available once the VM is ready to execute. */
  get key(): string {
    return this.input().key;
  }

  get body(): Uint8Array {
    return this.input().input;
  }

  /** The invocation's request, as `ctx.request`. */
  request(attemptHeaders: ReadonlyMap<string, string | string[] | undefined> = new Map()): restate.Request {
    const input = this.input();
    const target = {
      service: this.options.service,
      handler: this.options.handler,
      key: input.key || undefined,
      toString(): string {
        return this.key === undefined
          ? `${this.service}/${this.handler}`
          : `${this.service}/${this.key}/${this.handler}`;
      },
    };
    return {
      target,
      id: input.invocationId,
      headers: new Map(input.headers.map(({ key, value }) => [key, value])),
      attemptHeaders,
      body: input.input,
      extraArgs: [],
      idempotencyKey: input.idempotencyKey,
      scope: input.scope,
      limitKey: input.limitKey,
      attemptCompletedSignal: this.completed,
    } as unknown as restate.Request;
  }

  endSuccess(output: Uint8Array): void {
    this.last((vm) => vm.endSuccess(output));
  }

  /** A code the protocol cannot carry (not an integer in 0..65535) is sent as 500, not truncated. */
  endFailure(error: restate.TerminalError): void {
    const code = (error as { code?: unknown }).code;
    const carried = typeof code === 'number' && Number.isInteger(code) && code >= 0 && code <= 0xffff;
    this.last((vm) =>
      vm.endFailure({
        code: carried ? code : 500,
        message: error.message,
        metadata: Object.entries(error.metadata ?? {}).map(([key, value]) => ({ key, value })),
      }),
    );
  }

  /** Fail the attempt; Restate retries it. */
  fail(message: string, stacktrace?: string, retryAfterMs?: number): void {
    if (this.ended !== undefined) return;
    this.vm.notifyError(message, stacktrace, retryAfterMs);
    this.schedule();
  }

  private last(act: (vm: Vm) => void): void {
    if (this.ended !== undefined) return;
    try {
      act(this.vm);
    } catch {
      // The attempt ended meanwhile; the VM wrote why.
    }
    this.schedule();
  }
}
