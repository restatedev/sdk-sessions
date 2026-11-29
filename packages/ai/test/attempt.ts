// Test support for the integrations, without a Restate server: an attempt of
// a plain session object's handler (@restatedev/sessions's own `sqlAttempt`), whose calls to
// other objects (`ctx.rpc`) a test answers, and an object whose state lives
// across attempts, through crashes. A cancellation fails the awaits of the
// calls in flight with the `CancelledError`, as the attempt's driver does.
// The driver also cancels their invocations, which no driver here does (the
// sessions package's wire tests observe it): what an attempt asks to cancel
// itself (`ctx.cancel`) is recorded.
import { randomUUID } from 'node:crypto';
import * as restate from '@restatedev/sessions';
import { type AttemptHost, contextOf } from '@restatedev/sessions/internal';
import { type AttemptOptions, sqlAttempt } from '@restatedev/sessions/test/support';

/** Wait until `condition` holds, polling, or fail after `ms`: by default within vitest's 5 s, so the wait is named. */
export async function until(condition: () => boolean, what: string, ms = 4_000) {
  const deadline = Date.now() + ms;
  while (!condition()) {
    if (Date.now() >= deadline) throw new Error(`waited ${ms}ms for ${what}`);
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

/** A call an attempt makes (`ctx.rpc`), as the SDK gets it. */
export interface Call {
  service: string;
  method: string;
  key?: string;
  parameter: unknown;
  idempotencyKey?: string;
}

/**
 * An attempt of a handler of `object`, whose calls and sends `route` answers:
 * `ctx`, and `view`, a view's context; `cancel`, Restate's cancellation of its
 * invocation, and `cancelled`, the invocations the attempt asked to cancel.
 *
 * Each attempt is a database of its own in this process: its service is
 * `object`'s name with a suffix of its own, so its namespace in the process's
 * page cache is too. An attempt a test killed goes on running, and its last
 * commit fails at the fence; under one namespace (`<name>/k`, the same in every
 * test of a file), a commit that fails after a later attempt opened refuses
 * that attempt's next one ("another state flushed since this one opened"),
 * which then fails, at a moment that depends on scheduling.
 */
export function attempt(
  options: AttemptOptions & { object: { readonly name: string }; route?: (call: Call) => Promise<unknown> },
) {
  const base = sqlAttempt({ service: `${options.object.name}-${randomUUID()}`, ...options });
  const route = (c: Call) => {
    if (!options.route) throw new Error(`no ${c.service} in this test`);
    return options.route({
      service: c.service,
      method: c.method,
      key: c.key,
      parameter: c.parameter,
      idempotencyKey: c.idempotencyKey,
    });
  };
  /** The calls in flight: how to fail their awaits. */
  const inFlight = new Set<{ fail: (error: Error) => void }>();
  /** What the attempt asked to cancel (`ctx.cancel`), by invocation id. */
  const cancelled: string[] = [];
  /** The sends `route` failed while the handler ran: the attempt fails with the first. */
  const unsent: unknown[] = [];
  let over = false;
  const host: AttemptHost = {
    ...base.host,
    call: (c) => {
      // The call's invocation, as the SDK names it.
      const id = `inv_${c.service}_${c.key ?? ''}`;
      const result = new Promise((resolve, reject) => {
        const call = { fail: reject };
        inFlight.add(call);
        (async () => route(c))()
          .then(resolve, reject)
          .finally(() => inFlight.delete(call));
      });
      return Object.assign(result, { invocationId: Promise.resolve(id) });
    },
    send: (c) => {
      // Fenced as the base's send is.
      base.host.send(c);
      // A send that `route` fails fails the attempt; one after the attempt's end is an unhandled rejection.
      (async () => route(c))().catch((error: unknown) => {
        if (over) throw error;
        unsent.push(error);
      });
    },
    cancel: (invocationId) => void cancelled.push(invocationId),
  };
  return {
    ...base,
    ctx: contextOf(host, base.db),
    view: contextOf(host, base.db, { view: true }),
    cancelled,
    end: <T>(handler: () => Promise<T>) =>
      base.end(handler).then(
        (value) => {
          over = true;
          if (unsent.length > 0) throw unsent[0];
          return value;
        },
        (error: unknown) => {
          over = true;
          throw unsent[0] ?? error;
        },
      ),
    /**
     * Restate cancels the invocation, as the driver takes it in: the awaits of
     * the calls in flight fail with the `CancelledError`, which then is not
     * carried to the handler's next call of its database.
     */
    cancel: () => {
      const calls = [...inFlight];
      inFlight.clear();
      for (const call of calls) call.fail(new restate.CancelledError());
      base.cancel({ failedAnAwait: calls.length > 0 });
    },
  };
}

/**
 * A bank, the session object `bank`, whose calls answer `moved <amount>`, but those of the attempts in `dying`,
 * which never return: its calls with the attempt that made each, the attempt's open scopes at each, and `inTool(n)`,
 * which settles once attempt `n` is in its call.
 */
export function bankDyingIn(bank: { readonly name: string }, dying: number[]) {
  const calls: [number, Call][] = [];
  const keptInTool: number[] = [];
  const started = new Map(dying.map((n) => [n, Promise.withResolvers<void>()]));
  const object = objectOf(bank, async (call, n) => {
    calls.push([n, call]);
    keptInTool.push(object.open());
    const dies = started.get(n);
    if (dies) {
      dies.resolve();
      return new Promise(() => {});
    }
    return `moved ${(call.parameter as { amount: number }).amount}`;
  });
  const inTool = (n: number) => {
    const dies = started.get(n);
    if (!dies) throw new Error(`attempt ${n} does not die in its call`);
    return dies.promise;
  };
  return { object, calls, keptInTool, inTool };
}

/**
 * A session object `object` at key `k`, its state living across attempts.
 * `run` is an attempt of a handler; `kill` ends it as a crash does: what it
 * stored stays, it stores nothing more (its fence closes), and nothing of it
 * is torn down, but its stop signal aborts with the attempt's end, as
 * Restate's shutdown of an attempt does; `cancel` cancels its invocation,
 * as Restate does. `read` is a view, in an attempt of its own, which it hands its own count of scopes.
 * `open` is how many scopes keep the latest attempt alive (`ctx.working`, `ctx.stoppable`, the integrations'
 * hooks), but those a `ctx.suspendable` stops.
 */
export function objectOf(object: { readonly name: string }, route: (call: Call, attempt: number) => Promise<unknown>) {
  const map = new Map<string, Uint8Array>();
  let attempts = 0;
  let latest: ReturnType<typeof attempt> | undefined;
  return {
    map,
    open: () => latest?.stop.alive ?? 0,
    run<T>(
      id: string,
      handler: (ctx: restate.SessionContext) => Promise<T>,
      {
        onSync,
        cancelled = false,
      }: Pick<AttemptOptions, 'onSync'> & {
        /**
         * The attempt starts with a cancellation owed, as a retry of an invocation Restate cancelled between two
         * attempts, or while it was suspended, does (the driver takes it from the VM before the handler starts).
         */
        cancelled?: boolean;
      } = {},
    ) {
      const n = ++attempts;
      const fence = { closed: false };
      const sql = attempt({ map, fence, key: 'k', id, object, onSync, route: (call) => route(call, n) });
      latest = sql;
      if (cancelled) sql.cancel();
      const result = sql.end(() => handler(sql.ctx));
      result.catch(() => {});
      return {
        result,
        kill: () => {
          fence.closed = true;
          sql.abort();
        },
        cancel: () => sql.cancel(),
        /** The invocations the attempt asked to cancel (`ctx.cancel`). */
        cancelled: sql.cancelled,
      };
    },
    /** A view, in an attempt of its own: `open` is how many scopes keep that attempt alive. */
    read<T>(view: (ctx: restate.ViewContext, open: () => number) => Promise<T>) {
      const sql = attempt({ map, key: 'k', id: `read${++attempts}`, object, shared: true });
      return sql.end(() => view(sql.view, () => sql.stop.alive));
    },
  };
}
