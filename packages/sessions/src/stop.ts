// The stop signal, the cancellation and the keep-alive scopes of one attempt.
// The driver keeps one `Stop` per attempt (`driver.ts`), and so does a test
// without Restate (`test/support.ts`), so both follow the same rules.
//
// Cancellation. When Restate cancels the invocation, the handler is told once:
// - If a `stoppable` scope is open, or opens while the cancellation is owed,
//   its signal tells the work. Nothing more is owed: the work usually writes
//   how it stopped (an aborted reply), and failing that write would lose it.
// - Else, if the driver rejected a pending `ctx.rpc` result with it, that was
//   the delivery, even for a call the handler never awaited.
// - Else it is owed: the next database call or `ctx.rpc` fails with it, before
//   anything is written or sent. It never fails `ctx.send` or a `tx` call.
// A retry of a cancelled invocation starts with the cancellation owed.
// After delivery, a handler that fails ends the invocation as cancelled,
// whatever it threw. One that returns answers it. `withAttempt` (object.ts)
// decides this when the handler settles. With `explicitCancellation` only
// the signal aborts.
//
// The stop signal aborts once: with the cancellation, or with the error that
// ended the attempt, whichever comes first. After a cancellation, the end of
// the attempt is signalled by `request.attemptCompletedSignal`.
//
// Keep-alive. While a `working` or `stoppable` scope is open, `alive` is above
// 0 and the driver sends heartbeats. `suspendable(fn)` pauses the scopes that
// enclose the call until `fn` settles, so an attempt whose open scopes are all
// paused may be suspended by Restate. Scopes opened inside `fn` and `pinned`
// scopes are not paused. Enclosing scopes are found through the async context,
// or through `locateScopes`; if neither finds one, nothing is paused. The
// database's `keepAlive` counts but is never paused.
import { AsyncLocalStorage } from 'node:async_hooks';
import { CancelledError } from '@restatedev/restate-sdk';

/** A scope of an attempt's {@link Stop}, from {@link Stop.open} until it is released. */
export class Scope {
  readonly parent: Scope | undefined;
  /** A `suspendable` pauses only the scopes of the same attempt. */
  readonly stop: Stop;
  readonly #pinned: boolean;
  readonly #count: (by: 1 | -1) => void;
  readonly #closed: () => void;
  /** How many `suspendable` calls inside it are running. */
  #paused = 0;
  #open = true;
  #signal: AbortSignal | undefined;
  #follow: (() => void) | undefined;

  constructor(stop: Stop, count: (by: 1 | -1) => void, closed: () => void, pinned: boolean, parent: Scope | undefined) {
    this.stop = stop;
    this.#count = count;
    this.#closed = closed;
    this.#pinned = pinned;
    this.parent = parent;
    count(1);
  }

  /** Aborts with the stop signal, but only while this scope is open. Created on first read. */
  get signal(): AbortSignal {
    if (this.#signal === undefined) {
      const controller = new AbortController();
      this.#signal = controller.signal;
      const attempt = this.stop.signal;
      if (this.#open && attempt.aborted) controller.abort(attempt.reason);
      else if (this.#open) {
        this.#follow = () => controller.abort(attempt.reason);
        attempt.addEventListener('abort', this.#follow, { once: true });
      }
    }
    return this.#signal;
  }

  /** Close the scope. Idempotent and synchronous: afterwards it neither counts nor listens. */
  release(): void {
    if (!this.#open) return;
    this.#open = false;
    if (this.#paused === 0) this.#count(-1);
    if (this.#follow !== undefined) this.stop.signal.removeEventListener('abort', this.#follow);
    this.#follow = undefined;
    this.#closed();
  }

  get pausable(): boolean {
    return this.#open && !this.#pinned;
  }

  pause(): void {
    if (this.#paused++ === 0 && this.#open) this.#count(-1);
  }

  resume(): void {
    if (--this.#paused === 0 && this.#open) this.#count(1);
  }
}

/** The innermost scope the running code was called inside. */
const enclosing = new AsyncLocalStorage<Scope>();

const locators = new Set<() => Scope | undefined>();

/**
 * Tell `suspendable` which scope a call is made inside when the async context
 * cannot: for a framework whose hooks open a scope around work they do not
 * call themselves (LangChain callbacks around a tool). `locate` runs where
 * `suspendable` is called and returns the enclosing scope, if it knows one.
 */
export function locateScopes(locate: () => Scope | undefined): void {
  locators.add(locate);
}

export class Stop {
  readonly #controller = new AbortController();
  readonly #onAlive: (() => void) | undefined;
  #cancellation: 'none' | 'owed' | 'delivered' = 'none';
  /** Open `stoppable` scopes: a cancellation that arrives meanwhile is delivered to them. */
  #listening = 0;
  #alive = 0;
  readonly #count = (by: 1 | -1): void => {
    this.#alive += by;
    if (by === 1 && this.#alive === 1) this.#onAlive?.();
  };

  /** `onAlive` is called when the number of live scopes goes from 0 to 1. */
  constructor(onAlive?: () => void) {
    this.#onAlive = onAlive;
  }

  /** How many scopes keep the attempt alive. The driver sends heartbeats while it is above 0. */
  get alive(): number {
    return this.#alive;
  }

  get signal(): AbortSignal {
    return this.#controller.signal;
  }

  /** Whether the cancellation was delivered to the handler, by any path. */
  get cancelled(): boolean {
    return this.#cancellation === 'delivered';
  }

  /**
   * Restate cancelled the invocation. `signalOnly` is for `explicitCancellation`.
   * `failedAnAwait` says the driver already rejected a pending result with it.
   */
  cancel({ signalOnly = false, failedAnAwait = false }: { signalOnly?: boolean; failedAnAwait?: boolean } = {}): void {
    if (this.#controller.signal.aborted) return;
    if (!signalOnly) this.#cancellation = this.#listening > 0 || failedAnAwait ? 'delivered' : 'owed';
    this.#controller.abort(new CancelledError());
  }

  /** The attempt ended with `reason`. An owed cancellation is dropped. */
  end(reason: Error): void {
    if (this.#cancellation === 'owed') this.#cancellation = 'none';
    this.#controller.abort(reason);
  }

  /** Whether a cancellation is owed; if so, the caller delivers it by failing. */
  take(): boolean {
    if (this.#cancellation !== 'owed') return false;
    this.#cancellation = 'delivered';
    return true;
  }

  /**
   * Open a scope until it is released: the building block of `working`,
   * `stoppable` and the integrations' hooks.
   */
  open({ stoppable = false, pinned = false }: { stoppable?: boolean; pinned?: boolean } = {}): Scope {
    if (stoppable) {
      this.#listening++;
      if (this.#cancellation === 'owed') this.#cancellation = 'delivered';
    }
    const closed = stoppable ? () => void this.#listening-- : () => {};
    return new Scope(this, this.#count, closed, pinned, enclosing.getStore());
  }

  working<T>(fn: () => T | Promise<T>): Promise<T> {
    return this.#inside(this.open(), fn);
  }

  stoppable<T>(fn: (signal: AbortSignal) => T | Promise<T>): Promise<T> {
    return this.#inside(this.open({ stoppable: true }), () => fn(this.signal));
  }

  async suspendable<T>(fn: () => T | Promise<T>): Promise<T> {
    const stopped = this.#enclosing();
    for (const scope of stopped) scope.pause();
    try {
      return await fn();
    } finally {
      for (const scope of stopped) scope.resume();
    }
  }

  /** The database's keep-alive around a call that waits: counted, but not a scope, so never paused. */
  async keepAlive<T>(fn: () => T | Promise<T>): Promise<T> {
    this.#count(1);
    try {
      return await fn();
    } finally {
      this.#count(-1);
    }
  }

  async #inside<T>(scope: Scope, fn: () => T | Promise<T>): Promise<T> {
    try {
      return await enclosing.run(scope, fn);
    } finally {
      scope.release();
    }
  }

  #enclosing(): Set<Scope> {
    const found = new Set<Scope>();
    const add = (innermost: Scope | undefined) => {
      for (let scope = innermost; scope !== undefined; scope = scope.parent) {
        if (scope.stop === this && scope.pausable) found.add(scope);
      }
    };
    add(enclosing.getStore());
    for (const locate of locators) add(locate());
    return found;
  }
}
