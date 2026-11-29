// `stoppedBy`: waits for an OpenCode turn in one pinned `ctx.stoppable` scope,
// and stops the turn with the scope's signal. OpenCode makes model requests in
// its own fibers, which no signal of the handler reaches. Its own stop is
// `session.interrupt`, which stores the turn as interrupted and cancels a
// streaming response: a cancellation uses it. The attempt's end stores nothing,
// so it does not interrupt: the wait ends immediately, and the next attempt's
// boot resumes the turn. The stop signal aborts only once, so after a
// cancellation the attempt's end comes from `ctx.request.attemptCompletedSignal`:
// an interrupt still under way does not hold the wait past it.
import * as restate from '@restatedev/sessions';
import { openScope } from '@restatedev/sessions/internal';
import type { Host } from './db.ts';

/**
 * Runs `wait` (for a turn of session `sessionID`), kept alive and stopped by
 * the attempt of `ctx`. On a cancellation the turn is interrupted, and `wait`
 * sees it end. At the attempt's end the wait throws immediately. Close the
 * host afterwards: that aborts a model request that has not started streaming.
 *
 *   await stoppedBy(ctx, host, sessionID, () => host.call(host.client.session.wait({ sessionID })));
 */
export async function stoppedBy<T>(
  ctx: restate.SessionContext,
  host: Host,
  sessionID: string,
  wait: () => Promise<T>,
): Promise<T> {
  const scope = openScope(ctx, { pinned: true });
  try {
    return await stopping(scope.signal, ctx.request.attemptCompletedSignal, host, sessionID, wait);
  } finally {
    scope.release();
  }
}

/** True if `signal` aborted because the invocation was cancelled, not because the attempt ended. */
const cancelled = (signal: AbortSignal) => signal.aborted && signal.reason instanceof restate.CancelledError;

/** `wait`, stopped by `signal` and ended by the attempt's end (`ended`). */
async function stopping<T>(
  signal: AbortSignal,
  ended: AbortSignal,
  host: Host,
  sessionID: string,
  wait: () => Promise<T>,
): Promise<T> {
  const stopped = Promise.withResolvers<never>();
  stopped.promise.catch(() => {});
  const stop = () => {
    if (!cancelled(signal)) return stopped.reject(signal.reason);
    // An interrupt that fails leaves the turn running: the wait fails with the interrupt's error instead.
    host.call(host.client.session.interrupt({ sessionID: sessionID as never })).catch(stopped.reject);
  };
  const end = () => stopped.reject(ended.reason);
  if (signal.aborted) stop();
  else signal.addEventListener('abort', stop, { once: true });
  if (ended.aborted) end();
  else ended.addEventListener('abort', end, { once: true });
  try {
    return await Promise.race([wait(), stopped.promise]);
  } finally {
    signal.removeEventListener('abort', stop);
    ended.removeEventListener('abort', end);
  }
}
