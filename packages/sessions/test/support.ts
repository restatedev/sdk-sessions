// Test support: an object's state in memory, and an attempt of a handler over
// it, with @restatedev/sessions's own `ctx.db`, through crashes
// and fencing, without a Restate server.
import { randomUUID } from 'node:crypto';
import * as restate from '@restatedev/sessions';
import {
  asDatabase,
  AttemptShutDown,
  configOf,
  contextOf,
  lazyDatabase,
  open,
  Attempt,
  Stop,
  withAttempt,
} from '@restatedev/sessions/internal';
import type { AttemptHost, Store } from '@restatedev/sessions/internal';

/**
 * A handler's `ctx.db` over `map` without the SDK, opened on its first call:
 * an attempt's, which sends nothing. Give the same map to the next attempt's.
 */
export function memoryDatabase(map = new Map<string, Uint8Array>()): restate.Database {
  return lazyDatabase(async () => asDatabase(await open(`memory-${randomUUID()}`, memoryStore(map))));
}

/**
 * An SQL store over `map`. Give the same map to several databases for an
 * object's state that lives across attempts. Writes through a closed `fence`
 * throw, as Restate fences an attempt that a newer one replaced.
 */
export function memoryStore(map = new Map<string, Uint8Array>(), fence = { closed: false }): Store {
  const check = () => {
    if (fence.closed) throw new Error('fenced');
  };
  return {
    get: async (key) => map.get(key),
    set: (key, value) => {
      check();
      map.set(key, Uint8Array.from(value));
    },
    clear: (key) => {
      check();
      map.delete(key);
    },
    sync: async () => {},
    keys: async () => [...map.keys()],
  };
}

/** An attempt of a handler, for {@link sqlAttempt}. */
export interface AttemptOptions {
  /** The object's state, which lives across attempts. */
  map: Map<string, Uint8Array>;
  /** Closed, the attempt's writes and sends throw, as a fenced attempt's. */
  fence?: { closed: boolean };
  /** The object's key. */
  key?: string;
  /** The request id. */
  id?: string;
  /** Each send the attempt makes. */
  send?: (send: restate.GenericSend<Uint8Array>) => void;
  /** Each invocation the attempt cancels (`ctx.cancel`), by its id. */
  cancel?: (invocationId: string) => void;
  /** Before each of the attempt's state requests. */
  onRequest?: () => void;
  /** The store's sync of a commit's writes: it may reject, as one the attempt's end left, or the SDK cancelled, does. */
  onSync?: () => Promise<void>;
  /**
   * Each request the attempt awaits (a state get, the state's keys, a sync),
   * as the SDK settles it: it may reject with a CancelledError, as one the SDK
   * cancels does.
   */
  onAwait?: () => Promise<void>;
  /** A shared handler's attempt: its `ctx.db` reads beside the owner's, and writes nothing. */
  shared?: boolean;
  /** The session object it is an attempt of: its name, schema and config. */
  object?: { readonly name: string };
  /** The object's name, if no `object`: by default, one of its own. */
  service?: string;
}

/**
 * `ctx.db` of an attempt, @restatedev/sessions's own, over `map`, and `end`,
 * which runs the handler and ends the attempt's session as an object's
 * handler does. Each attempt is a database of its own in this process (a
 * namespace of its own), so that one a crash abandoned does not share the
 * page cache. Its `stop` counts the scopes of `ctx.working` and
 * `ctx.stoppable` that keep the attempt alive (`stop.alive`).
 */
export function sqlAttempt({
  map,
  fence = { closed: false },
  key = 'k',
  id = 'inv',
  send = () => {},
  cancel = () => {},
  onRequest = () => {},
  onSync = async () => {},
  onAwait = async () => {},
  shared = false,
  object,
  service = object?.name ?? `test-${randomUUID()}`,
}: AttemptOptions) {
  const check = () => {
    onRequest();
    if (fence.closed) throw new Error('fenced');
  };
  // The request's `attemptCompletedSignal`: aborted when the attempt ends, however it ends.
  const attemptCompleted = new AbortController();
  // The stop signal of `ctx.stoppable`, the cancellation owed and the scopes, by the driver's rules (`src/stop.ts`).
  const stop = new Stop();
  const ended = (reason: Error = new AttemptShutDown()) => {
    stop.end(reason);
    attemptCompleted.abort(reason);
  };
  const store: Store = {
    get: async (k) => {
      onRequest();
      const value = map.get(k);
      await onAwait();
      return value;
    },
    set: (k, value) => {
      check();
      map.set(k, Uint8Array.from(value));
    },
    clear: (k) => {
      check();
      map.delete(k);
    },
    keys: async () => {
      onRequest();
      const keys = [...map.keys()];
      await onAwait();
      return keys;
    },
    sync: async () => {
      await onSync();
      await onAwait();
    },
  };
  const host: AttemptHost = {
    key,
    request: {
      id,
      target: { service, key },
      attemptCompletedSignal: attemptCompleted.signal,
    } as unknown as restate.Request,
    stop,
    store,
    call: () => {
      throw new Error('this attempt calls nothing');
    },
    send: (s) => {
      check();
      // The outbox's: its parameter is the bytes it stored.
      send(s as restate.GenericSend<Uint8Array>);
    },
    cancel,
  };
  const attempt = new Attempt(host, shared, object && configOf(object));
  return {
    db: attempt.db,
    /** What the attempt runs on: a test's contexts over another `call` take it. */
    host,
    /** The attempt's cancellation, stop signal and scopes. */
    stop,
    /** The handler's context, over this attempt's `ctx.db`. */
    ctx: contextOf(host, attempt.db),
    /** A view's context, over this attempt's `ctx.db`. */
    view: contextOf(host, attempt.db, { view: true }),
    /** Open the session now, as an exclusive attempt starts. */
    openNow: () => attempt.openNow(),
    /** `handler`'s result, once its session ended, as an object's handler ends (`withAttempt`). */
    end: <T>(handler: () => Promise<T>) => withAttempt(handler, attempt, stop).finally(() => ended()),
    /**
     * Restate cancels the invocation, as the driver takes it in: the stop
     * signal aborts with the `CancelledError`, and the cancellation is owed
     * to the work in a `stoppable` scope, or else to the handler's next call
     * of its database; with `failedAnAwait`, the caller failed an await of
     * the handler's with it (a call in flight, as the driver fails it), and
     * nothing is owed.
     */
    cancel: ({ failedAnAwait = false }: { failedAnAwait?: boolean } = {}) => stop.cancel({ failedAnAwait }),
    /** The attempt ends, as when Restate fences or suspends it: the stop signal aborts with `AttemptShutDown`. */
    abort: () => ended(),
  };
}

/** A call or send a {@link fakeHost} was asked for. */
export interface Made {
  service: string;
  method: string;
  key?: string;
  parameter: unknown;
  idempotencyKey?: string;
  delay?: number;
}

/** A parameter as JSON: a send made again from the outbox has it as bytes. */
const decoded = (parameter: unknown, inputSerde?: unknown) =>
  parameter instanceof Uint8Array && inputSerde === restate.serde.binary
    ? parameter.length === 0
      ? undefined
      : (JSON.parse(new TextDecoder().decode(parameter)) as unknown)
    : parameter;

/** A call or send as a test sees it. */
const made = (c: restate.GenericCall<unknown, unknown> | restate.GenericSend<unknown>): Made => ({
  service: c.service,
  method: c.method,
  ...(c.key !== undefined ? { key: c.key } : {}),
  parameter: decoded(c.parameter, c.inputSerde),
  ...(c.idempotencyKey !== undefined ? { idempotencyKey: c.idempotencyKey } : {}),
  ...('delay' in c && c.delay !== undefined ? { delay: Number(c.delay) } : {}),
});

/** One attempt of a session object's handler, for `invoke` of @restatedev/sessions/internal. */
export function fakeHost({
  map,
  key = 'k',
  id = 'inv',
  service,
  calls = [],
  sends = [],
  cancels = [],
  answer = () => null,
}: {
  map: Map<string, Uint8Array>;
  key?: string;
  id?: string;
  /** The object's name: its definition's. */
  service: string;
  calls?: Made[];
  sends?: Made[];
  /** The ids of the invocations it cancels. */
  cancels?: string[];
  /** The answer to each call. */
  answer?: (call: Made) => unknown;
}): AttemptHost {
  return {
    key,
    request: {
      id,
      target: { service, key, handler: 'h' },
      attemptCompletedSignal: new AbortController().signal,
    } as unknown as restate.Request,
    stop: new Stop(),
    store: memoryStore(map),
    call: (c) => {
      const call = made(c);
      calls.push(call);
      return Object.assign(Promise.resolve(answer(call)), { invocationId: Promise.resolve(`inv_${c.service}`) });
    },
    send: (s) => void sends.push(made(s)),
    cancel: (invocationId) => void cancels.push(invocationId),
  };
}
