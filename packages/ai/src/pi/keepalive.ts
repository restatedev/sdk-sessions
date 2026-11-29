// Wraps pi's model registry (`Harness.open({ models })`) so that each request
// runs in a `ctx.stoppable` scope and gets the stop signal beside pi's own.
// pi-durable makes every model request through this registry (`streamSimple`,
// `fetchDeferred`, `completeSimple`), so the wrapper covers all of them without
// patching pi-durable. A request the signal aborts ends as aborted. pi-durable
// retries only a response that ended in an error, and commits an aborted one
// as the run's failure.
import type { Models } from '@earendil-works/pi-ai';
import type { AssistantMessageEventStream } from '@earendil-works/pi-ai';
import type * as restate from '@restatedev/sessions';
import { openScope } from '@restatedev/sessions/internal';

/** Every `Models` method takes its options third. */
const OPTIONS = 2;

function withSignal(args: unknown[], signal: AbortSignal): unknown[] {
  const options = args[OPTIONS] as { signal?: AbortSignal } | undefined;
  const given = options?.signal;
  const copy = [...args];
  copy[OPTIONS] = { ...options, signal: given ? AbortSignal.any([given, signal]) : signal };
  return copy;
}

/** The request is open from the call until the stream ends. */
const STREAMS = new Set<PropertyKey>(['stream', 'streamSimple', 'streamDeferred']);

/** The request is open until the promise settles. */
const REQUESTS = new Set<PropertyKey>([
  'complete',
  'completeSimple',
  'fetchDeferred',
  'cancelDeferred',
  'generateImages',
  'classify',
]);

/**
 * Requests pi-durable makes while it stops a run: `cancelDeferred` cancels the
 * provider's job after a cancellation. The stop signal has already aborted by
 * then, so these run in `ctx.working`, without it, with the caller's options.
 */
const STOPPING = new Set<PropertyKey>(['cancelDeferred']);

/** Batched-commit hooks for model requests, which are effects (see `SqlKvDatabase`). */
export interface Effects {
  /** The request starts: commits are written immediately until the returned function is called. */
  started(): () => void;
  flush(): Promise<void>;
}

/**
 * Keeps `stream` alive until `result()` settles (pi-ai ends an aborted stream
 * with an error event), the consumer stops iterating, or `signal` aborts.
 * A stream that reaches none of these leaves its effect open and batching off.
 */
function keptStream(
  alive: { release(): void },
  stream: AssistantMessageEventStream,
  signal: AbortSignal,
  ended: () => void,
): AssistantMessageEventStream {
  const release = () => {
    alive.release();
    ended();
  };
  stream.result().then(release, release);
  signal.addEventListener('abort', release, { once: true });
  if (signal.aborted) release();
  const iterate = stream[Symbol.asyncIterator].bind(stream);
  // A consumer that stops iterating (a `break`, a throw) abandons the stream.
  stream[Symbol.asyncIterator] = () => {
    const iterator = iterate();
    return {
      next: (...args) => iterator.next(...args),
      return: (value) => {
        release();
        return iterator.return?.(value) ?? Promise.resolve({ done: true as const, value });
      },
      throw: async (error) => {
        release();
        if (iterator.throw) return iterator.throw(error);
        throw error;
      },
    };
  };
  return stream;
}

/**
 * Wraps `models` so that each request keeps the attempt of `ctx` alive while
 * it is open and is aborted by the stop signal (except `STOPPING`). With
 * `effects`, each request is also an effect. A stream does not wait for its
 * flush: a model request has no effect that must not repeat.
 */
export function keptModels<M extends Models>(ctx: restate.SessionContext, models: M, effects?: Effects): M {
  return new Proxy(models, {
    get(target, property) {
      const member: unknown = Reflect.get(target, property, target);
      if (typeof member !== 'function') return member;
      const method = member.bind(target) as (...args: unknown[]) => unknown;
      if (STREAMS.has(property)) {
        return (...args: unknown[]) => {
          const ended = effects?.started() ?? (() => {});
          // A failed flush fails the attempt (storage.ts), not this request.
          void effects?.flush().catch(() => {});
          const alive = openScope(ctx);
          const kept = withSignal(args, alive.signal);
          const signal = (kept[OPTIONS] as { signal: AbortSignal }).signal;
          let stream: AssistantMessageEventStream;
          try {
            stream = method(...kept) as AssistantMessageEventStream;
          } catch (error) {
            alive.release();
            ended();
            throw error;
          }
          return keptStream(alive, stream, signal, ended);
        };
      }
      if (REQUESTS.has(property)) {
        const request = STOPPING.has(property)
          ? (args: unknown[]) => ctx.working(() => method(...args) as Promise<unknown>)
          : (args: unknown[]) => ctx.stoppable((signal) => method(...withSignal(args, signal)) as Promise<unknown>);
        if (!effects) return (...args: unknown[]) => request(args);
        return async (...args: unknown[]) => {
          const ended = effects.started();
          try {
            await effects.flush();
            return await request(args);
          } finally {
            ended();
          }
        };
      }
      return method;
    },
  });
}
