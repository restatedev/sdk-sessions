// One attempt of a session object's handler, on the explicit recovery
// protocol's VM (`vm.ts`, `native/src/vm.rs`).
//
// The protocol has no journal: every attempt runs the handler from its first
// line, and recovers from the state the earlier attempts stored. An action
// returns a handle, and its result comes back as a notification of that
// handle, which settles the action's promise here. So the handler can await
// actions in any combination (`Promise.all`, `Promise.race`).
//
// Two things move the attempt forward:
// - The input pump (handler.ts) is the only reader of the request body. It
//   passes each chunk, and the end of the body, to the VM.
// - The tick runs after every call into the VM, at most once per microtask
//   turn. It writes the VM's output, settles the promises of the actions that
//   completed, and notices the end of the attempt. It is the only place
//   notifications are taken: taking one is processing it, and it counts in
//   the `ShutdownMessage` of an attempt shut down. The cancel signal is the
//   notification of the reserved handle 1.
//
// Restate shuts an attempt down by closing the request body, after its
// inactivity timeout; the VM answers with `ShutdownMessage` at once. From then
// on every action throws, pending promises reject with the reason, the stop
// signal and `request.attemptCompletedSignal` abort, and Restate decides what
// follows: it suspends the invocation if a result is outstanding, and starts
// a new attempt at once otherwise. After the attempt's last message Restate
// closes its side first, and the response closes after it (`whenClosable`). A
// process going away ends its attempts with an unasked `ShutdownMessage`
// (`goAway`).
//
// Heartbeats keep Restate from shutting the attempt down while a keep-alive
// scope is open (see stop.ts). One timer serves them and outlives a run of
// scopes, so the per-statement database keep-alive does not arm and clear a
// timer each time. It re-arms only while a scope is open, and beats only after
// a full interval with nothing written: silence never reaches twice that.
import { AsyncLocalStorage } from 'node:async_hooks';
import * as restate from '@restatedev/restate-sdk';
import type { SessionRequest } from './object.ts';
import { Stop } from './stop.ts';
import {
  invalidInput,
  isShutDown,
  type Vm,
  type VmActionOptions,
  type VmFailure,
  type VmInput,
  type VmNotification,
} from './vm.ts';

/** Restate's inactivity timeout when neither the handler nor its object sets one: the server's default. */
export const DEFAULT_INACTIVITY_TIMEOUT_MS = 60_000;

/** The longest delay a timer holds: Node runs a longer one after 1 ms. */
export const MAX_TIMER_MS = 2 ** 31 - 1;

/**
 * How often an attempt with a keep-alive scope open tells Restate it makes
 * progress, in milliseconds: RESTATE_SESSIONS_HEARTBEAT if it is a positive
 * number, else a third of the handler's inactivity timeout
 * (`inactivityTimeoutMs`, a minute when it sets none); never more than a
 * timer holds ({@link MAX_TIMER_MS}).
 *
 * Restate shuts down an attempt it has heard nothing from for its inactivity
 * timeout, and a third of it leaves room for a late beat. A timeout set only
 * on the server, or on the endpoint's default service options, is not seen
 * here: a deployment that shortens it there must shorten this with it.
 */
export function heartbeatMs(inactivityTimeoutMs?: number): number {
  const set = Number(process.env.RESTATE_SESSIONS_HEARTBEAT);
  if (Number.isFinite(set) && set > 0) return Math.min(set, MAX_TIMER_MS);
  const timeout =
    inactivityTimeoutMs !== undefined && Number.isFinite(inactivityTimeoutMs) && inactivityTimeoutMs > 0
      ? inactivityTimeoutMs
      : DEFAULT_INACTIVITY_TIMEOUT_MS;
  return Math.min(MAX_TIMER_MS, Math.max(1, Math.floor(timeout / 3)));
}

/**
 * A value user code passed to an action is one Restate would refuse as
 * malformed (an invocation id that is not one, an empty idempotency key), as
 * the VM checks it (code 400). That action fails alone: nothing was sent, the
 * attempt goes on, and user code may catch it as any `TerminalError`.
 */
export class InvalidInput extends restate.TerminalError {}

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

/**
 * `spared` marks a wait a cancellation does not reject: a call's invocation
 * id, which cancelling the call needs, the session's own waits (an
 * invocation-state read), and a signal send.
 */
interface Waiting {
  resolve: (value: unknown) => void;
  reject: (error: Error) => void;
  spared: boolean;
}

/** What the attempt is of: the target it was invoked on, and how it handles cancellation. */
export interface AttemptOptions {
  service: string;
  handler: string;
  /** The handler stops its own work on the stop signal (see stop.ts). */
  explicitCancellation?: boolean;
  /**
   * Restate's inactivity timeout for this handler, in milliseconds, as the
   * handler or its object sets it: the heartbeat interval is a third of it
   * (see {@link heartbeatMs}).
   */
  inactivityTimeoutMs?: number;
}

export class AttemptDriver {
  private readonly vm: Vm;
  private readonly write: (chunk: Uint8Array) => void;
  private readonly options: AttemptOptions;

  /** Set once the attempt is over, to what ended it. */
  private ended: Error | undefined;
  private readonly waiting = new Map<number, Waiting>();
  private readonly onClosable = new Set<() => void>();
  private isClosable = false;
  private queued = false;
  /** The reserved handle of the cancel signal. */
  private readonly cancelHandle: number;
  /** The span the code running now is inside of: actions it makes are inside it too. */
  private readonly span = new AsyncLocalStorage<number>();
  /** The calls this attempt made, keyed by the handle of their result. */
  private readonly calls = new Map<number, Call>();
  /** Issuing the cancellations of the calls; the handler's end waits for it. */
  private cancelling: Promise<void> | undefined;
  private cancellationIn = false;
  /** The one cancellation, stop signal and keep-alive scopes of this attempt: see stop.ts. */
  readonly stop = new Stop(() => this.startHeartbeats());
  private heartbeats: ReturnType<typeof setTimeout> | undefined;
  /** The heartbeat interval, read once as the attempt starts (see {@link heartbeatMs}). */
  private readonly interval: number;
  /** Any write restarts Restate's inactivity timer. */
  private wroteAt = performance.now();
  private readonly aborter = new AbortController();
  /** The request's `attemptCompletedSignal`: aborts with what ended the attempt. */
  readonly completed: AbortSignal = this.aborter.signal;
  /** Read once: taking the input copies the body across the addon. */
  private theInput: VmInput | undefined;
  /** Restate closed the request body. */
  private inputClosed = false;
  /** Input reached the VM since a tick last took notifications: a notification may wait in it. */
  private unread = false;
  /**
   * Restate closed the body with input unread: the VM then answers the shutdown first, and a
   * notification that waited (a cancellation) is never taken.
   */
  private closedUnread = false;
  /** The process ends the attempt itself (`goAway`). */
  private wentAway = false;
  /** The attempt's end was written: the function's value or terminal error, or a retryable failure. */
  private finished = false;
  /** See {@link endedUnkept}. */
  private unkept = false;

  constructor(vm: Vm, write: (chunk: Uint8Array) => void, options: AttemptOptions) {
    this.vm = vm;
    this.write = write;
    this.options = options;
    this.cancelHandle = vm.cancelHandle();
    this.interval = heartbeatMs(options.inactivityTimeoutMs);
  }

  // --- Input and output

  notifyInput(chunk: Uint8Array): void {
    this.unread = true;
    this.vm.notifyInput(chunk);
    this.schedule();
  }

  /** The end of the request body. While the handler runs, this means Restate shut the attempt down. */
  notifyInputClosed(): void {
    this.inputClosed = true;
    this.closedUnread = this.unread;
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

  /**
   * Write what the VM has buffered. A closed attempt still flushes its last
   * output, and then, once Restate closed its side too, the response may close.
   */
  private flush(): void {
    this.queued = false;
    const output = this.vm.takeOutput();
    if (output.length > 0) {
      this.write(output);
      this.wroteAt = performance.now();
    }
    if (this.vm.shouldCloseOutput()) this.closable();
  }

  /** The response may close now: tell the listeners, once. */
  private closable(): void {
    const listeners = [...this.onClosable];
    this.onClosable.clear();
    this.isClosable = true;
    for (const listener of listeners) listener();
  }

  /**
   * Call `listener` once the response may close: the attempt's last message
   * is written and Restate closed its side (Restate closes first).
   */
  whenClosable(listener: () => void): void {
    if (this.isClosable) listener();
    else this.onClosable.add(listener);
  }

  /**
   * The process is going away (SIGTERM): end a running attempt with an
   * unasked `ShutdownMessage`, after which Restate starts a new attempt
   * elsewhere, and write it. The caller closes the response.
   */
  goAway(): void {
    this.wentAway = true;
    if (this.vm.state() !== 'closed') this.vm.shutdown();
    this.tick();
    this.end(this.ended ?? new AttemptShutDown());
    this.flush();
  }

  private tick(): void {
    this.queued = false;
    this.flush();
    if (this.ended !== undefined) return;
    // The actions of an atomic group the store aborted in the addon: never notified.
    for (const handle of this.vm.takeAborted()) {
      const waiting = this.waiting.get(handle);
      if (waiting === undefined) continue;
      this.waiting.delete(handle);
      waiting.reject(new Error('the atomic group of this action was aborted'));
    }
    this.unread = false;
    let notification: VmNotification | null;
    try {
      while ((notification = this.vm.takeNotification()) !== null) {
        if (notification.handle === this.cancelHandle) {
          this.cancelled();
          continue;
        }
        // A call is over once its result arrives, whatever it is.
        const call = this.calls.get(notification.handle);
        if (call !== undefined) call.done = true;
        const waiting = this.waiting.get(notification.handle);
        // A handle nothing waits for (a send's invocation id), or settled already.
        if (waiting === undefined) continue;
        this.waiting.delete(notification.handle);
        const result = settled(notification);
        if ('error' in result) waiting.reject(result.error);
        else waiting.resolve(result.value);
      }
    } catch (error) {
      this.end(isShutDown(error) ? new AttemptShutDown() : new AttemptFailed(String(error)));
      this.flush();
      return;
    }
    // Cancelled before this attempt (`StartMessage.cancelled`): the VM knows
    // from the start, and no notification comes.
    if (this.vm.isCancelled()) this.cancelled();
    if (this.vm.state() === 'closed') this.end(new AttemptShutDown());
  }

  private end(reason: Error): void {
    if (this.ended !== undefined) return;
    this.ended = reason;
    this.unkept =
      reason instanceof AttemptShutDown &&
      this.inputClosed &&
      !this.wentAway &&
      !this.finished &&
      !this.cancellationIn &&
      !this.closedUnread &&
      this.stop.alive === 0 &&
      this.waiting.size === 0 &&
      [...this.calls.values()].every((call) => call.done);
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

  /** Unconditionally release native/timer resources held by this driver. */
  dispose(): void {
    if (this.ended === undefined) {
      this.end(new AttemptShutDown());
    } else {
      this.stopHeartbeats();
      this.vm.endStateWaits();
      this.vm.clearScheduler();
    }
  }

  get over(): Error | undefined {
    return this.ended;
  }

  /**
   * Whether Restate shut the attempt down while nothing kept it alive and it
   * waited on nothing of Restate's: it closed the request body, the attempt
   * had written no end of its own and knew of no cancellation (nor had input
   * unread when the body closed, which may hold one), no scope
   * counted and no database call waited (`Stop.alive` 0), and no action's
   * result was outstanding, a call's answer included. Restate then starts the
   * next attempt at once (S-11). Set as the attempt ends; `serveSession` logs
   * a line for it. The driver cannot tell why Restate closed the body: see
   * S-40 for what the line can get wrong.
   */
  get endedUnkept(): boolean {
    return this.unkept;
  }

  // --- Cancellation

  /** Restate cancelled the invocation: cancel the calls in flight and reject pending results (see stop.ts). */
  private cancelled(): void {
    if (this.cancellationIn) return;
    this.cancellationIn = true;
    if (this.options.explicitCancellation) {
      this.stop.cancel({ signalOnly: true });
      return;
    }
    // Database waits in the addon are left to finish: Restate answers them promptly, and failing
    // the result of a commit's group already sent would report a landed commit as cancelled.
    // `serveSession` holds the handler's end until the cancellations are issued.
    this.cancelling = quiet(this.cancelPreviousCalls().then(() => undefined));
    const failure = new restate.CancelledError();
    // Deleting the current entry during iteration is safe, and rejection
    // handlers run in a later microtask, so nothing is added meanwhile.
    let failedAResult = false;
    for (const [handle, waiting] of this.waiting) {
      if (waiting.spared) continue;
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

  // --- Actions

  /** Call the VM, then schedule a tick. Throws once the attempt has ended, and an invalid input as a TerminalError. */
  private act<T>(act: (vm: Vm) => T): T {
    if (this.ended !== undefined) throw this.ended;
    try {
      return act(this.vm);
    } catch (error) {
      if (isShutDown(error)) {
        this.end(new AttemptShutDown());
        throw this.ended;
      }
      const refused = invalidInput(error);
      if (refused !== undefined) throw new InvalidInput(refused.message, { errorCode: refused.code });
      throw error;
    } finally {
      this.schedule();
    }
  }

  private promise(handle: number, spared = false): Promise<unknown> {
    if (this.ended !== undefined) return quiet(Promise.reject(this.ended));
    return quiet(
      new Promise<unknown>((resolve, reject) => {
        this.waiting.set(handle, { resolve, reject, spared });
      }),
    );
  }

  /**
   * Whether an owed cancellation fails a wait on Restate before it is made
   * (see stop.ts): once made, nothing would cancel what it started.
   */
  private owed(): boolean {
    return this.ended === undefined && this.stop.take();
  }

  /**
   * A fire-and-forget action. An ended attempt drops it, and a retry makes it
   * again; an invalid input throws, for user code to catch.
   */
  private tell(act: (vm: Vm) => unknown): void {
    if (this.ended !== undefined) return;
    try {
      this.act(act);
    } catch (error) {
      if (error instanceof InvalidInput) throw error;
      // Otherwise the attempt ended meanwhile.
    }
  }

  /**
   * A wait on Restate that takes a cancellation as a call's result does (a
   * signal read), and its promise: an owed cancellation fails it before it is
   * made, and a cancellation rejects it while it waits.
   */
  private issue(act: (vm: Vm) => number): Promise<unknown> {
    if (this.owed()) return quiet(Promise.reject(new restate.CancelledError()));
    return this.ask(act, { cancellable: true });
  }

  /**
   * An action whose result the handler awaits, and its promise. Unless
   * `cancellable`, a cancellation neither fails it before it is made nor
   * rejects it while it waits: the session's own waits (S-20).
   */
  private ask(act: (vm: Vm) => number, { cancellable = false } = {}): Promise<unknown> {
    let handle: number;
    try {
      handle = this.act(act);
    } catch (error) {
      return quiet(Promise.reject(error instanceof Error ? error : new Error(String(error))));
    }
    return this.promise(handle, !cancellable);
  }

  /**
   * The options of an action named `name`, inside the span the code running
   * now is inside of, if any.
   */
  optionsOf(name?: string, record?: VmActionOptions['record']): VmActionOptions {
    const parentSpan = this.span.getStore();
    return {
      ...(name !== undefined ? { name } : {}),
      ...(parentSpan !== undefined ? { parentSpan } : {}),
      ...(record !== undefined ? { record } : {}),
    };
  }

  /** The span the code running now is inside of, if any. */
  get currentSpan(): number | undefined {
    return this.span.getStore();
  }

  // --- Calls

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
    if (this.owed()) {
      const cancelled = quiet(Promise.reject(new restate.CancelledError()));
      return { result: cancelled, invocationId: cancelled };
    }
    let handles: { invocationId: number; result: number };
    try {
      handles = this.act((vm) =>
        vm.call(
          {
            service: target.service,
            handler: target.handler,
            key: target.key,
            idempotencyKey: target.idempotencyKey,
            headers: target.headers,
          },
          target.input,
          undefined,
          this.optionsOf(`${target.service}/${target.handler}`),
        ),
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
          {
            service: target.service,
            handler: target.handler,
            key: target.key,
            idempotencyKey: target.idempotencyKey,
            headers: target.headers,
          },
          target.input,
          target.delay,
          this.optionsOf(`${target.service}/${target.handler}`),
        ),
      );
    } catch (error) {
      // An ended attempt drops the send; the next attempt sends it again.
      // Any other error is the caller's (an invalid input, a bad delay) and throws, as on the SDK context.
      if (this.ended !== undefined) return;
      throw error;
    }
  }

  cancel(invocationId: string): void {
    this.tell((vm) => vm.cancelInvocation(invocationId, false, this.optionsOf('cancel')));
  }

  // --- Invocation state: this invocation's own, which every attempt of it
  // finds, and which ends with it. Bytes only. Its reads are the session's
  // own waits: a cancellation neither refuses nor rejects them.

  /** `null` for a key with no value. */
  stateGet(key: string): Promise<Uint8Array | null> {
    return quiet(
      this.ask((vm) => vm.getState('invocation', key, this.optionsOf(key))).then((value) =>
        value === undefined ? null : (value as Uint8Array),
      ),
    );
  }

  stateSet(key: string, value: Uint8Array): void {
    this.act((vm) => vm.setState('invocation', key, value, false, this.optionsOf(key)));
  }

  stateClear(key: string): void {
    this.act((vm) => vm.clearState('invocation', key, false, this.optionsOf(key)));
  }

  stateKeys(): Promise<string[]> {
    return quiet(this.ask((vm) => vm.getStateKeys('invocation', this.optionsOf())).then((keys) => keys as string[]));
  }

  // --- Signals: addressed to an invocation, by name

  /**
   * The signal `index` (from 0) of `name` this invocation received: its
   * payload, no bytes if it carries nothing, or a TerminalError if a failure.
   */
  signalRead(name: string, index: number): Promise<Uint8Array> {
    if (!Number.isInteger(index) || index < 0 || index > 0xffff_ffff) {
      return quiet(
        Promise.reject(
          new InvalidInput(`signal index must be an integer between 0 and 4294967295, not ${String(index)}`, {
            errorCode: 400,
          }),
        ),
      );
    }
    return quiet(
      this.issue((vm) => vm.signalRead(name, index, this.optionsOf(`${name}#${index}`))).then(
        (value) => (value as Uint8Array | undefined) ?? new Uint8Array(),
      ),
    );
  }

  /**
   * A signal `name` to invocation `invocationId`, with `value` or a failure:
   * resolves once Restate applied it. A send, which a cancellation neither
   * refuses nor rejects: an applied send cannot be taken back.
   */
  signalSend(invocationId: string, name: string, value: Uint8Array | restate.TerminalError): Promise<void> {
    const failure =
      value instanceof restate.TerminalError
        ? {
            code: carried((value as { code?: unknown }).code),
            message: value.message,
            metadata: Object.entries(value.metadata ?? {}).map(([key, v]) => ({ key, value: v })),
          }
        : null;
    const bytes = value instanceof Uint8Array ? value : null;
    // Its result wanted, the VM returns a handle.
    const send = (vm: Vm) => vm.signalSend(invocationId, name, bytes, failure, true, this.optionsOf(name)) as number;
    return quiet(this.ask(send).then(() => undefined));
  }

  // --- Spans, shown in Restate's UI: the actions made inside one are nested
  // under it (the object database's commits too: see `commitSends` and the
  // `ctx.db` of `Attempt` in session.ts)

  /**
   * Run `fn` inside a span `name`: the actions it makes (calls, sends, the
   * commits of its statements and transactions) are inside it. It ends with `fn`: with its value (`output`
   * serializes it, if given), or its failure. An attempt that ended leaves
   * it to Restate, which ends what an attempt left open.
   */
  async inSpan<T>(name: string, fn: () => Promise<T>, output?: (value: T) => Uint8Array | undefined): Promise<T> {
    if (this.ended !== undefined) return fn();
    let span: number;
    try {
      span = this.act((vm) => vm.spanStart(name, this.span.getStore()));
    } catch {
      return fn();
    }
    let value: T;
    try {
      value = await this.span.run(span, fn);
    } catch (error) {
      this.tell((vm) =>
        vm.spanEnd(span, null, {
          code: carried(error !== null && error !== undefined ? (error as { code?: unknown }).code : undefined),
          message: error instanceof Error ? error.message : String(error),
          metadata: [],
        }),
      );
      throw error;
    }
    this.tell((vm) => vm.spanEnd(span, output?.(value) ?? null, null));
    return value;
  }

  // --- Keep-alive

  /** The first scope opened: beat now if silent for a full interval, and arm the timer. */
  private startHeartbeats(): void {
    if (this.ended !== undefined) return;
    if (performance.now() - this.wroteAt >= this.interval) this.heartbeat();
    if (this.heartbeats === undefined && this.ended === undefined) this.arm(this.interval);
  }

  /** The timer fired. Stop if no scope is open; else beat if silent for a full interval, or wait out the rest. */
  private beat(): void {
    this.heartbeats = undefined;
    if (this.ended !== undefined || this.stop.alive === 0) return;
    const silent = performance.now() - this.wroteAt;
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

  // --- The input, and the end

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
  request(attemptHeaders: ReadonlyMap<string, string | string[] | undefined> = new Map()): SessionRequest {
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
      attempt: input.attempt,
      attemptCompletedSignal: this.completed,
    } as unknown as SessionRequest;
  }

  endSuccess(output: Uint8Array): void {
    this.last((vm) => vm.endSuccess(output));
  }

  endFailure(error: restate.TerminalError): void {
    this.last((vm) =>
      vm.endFailure({
        code: carried((error as { code?: unknown }).code),
        message: error.message,
        metadata: Object.entries(error.metadata ?? {}).map(([key, value]) => ({
          key,
          value: String(value as unknown),
        })),
      }),
    );
  }

  /** Fail the attempt; Restate retries it. */
  fail(message: string, stacktrace?: string, retryAfterMs?: number): void {
    if (this.ended !== undefined) return;
    this.finished = true;
    this.vm.notifyError(message, stacktrace, retryAfterMs);
    this.schedule();
  }

  private last(act: (vm: Vm) => void): void {
    if (this.ended !== undefined) return;
    this.finished = true;
    try {
      act(this.vm);
    } catch (error) {
      if (isShutDown(error) || this.vm.state() === 'closed') {
        // The attempt ended meanwhile; the VM wrote why.
      } else {
        this.finished = false;
        throw error;
      }
    }
    this.schedule();
  }
}

/** A failure's code as the protocol carries it: one that is not an integer in 0..65535 is sent as 500, not truncated. */
function carried(code: unknown): number {
  return typeof code === 'number' && Number.isInteger(code) && code >= 0 && code <= 0xffff ? code : 500;
}
