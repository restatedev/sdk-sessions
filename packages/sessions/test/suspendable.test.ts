// `ctx.suspendable`, on the wire (`side.ts`), with the heartbeats observed:
// while it runs, the `working` and `stoppable` scopes it is called inside do
// not keep the attempt alive, and when it settles they do again (two at once
// in one scope, once both have). Another
// scope at work meanwhile keeps the attempt alive; outside any scope it does
// nothing; a scope opened inside it (a `ctx.working`, a call of the
// database) heartbeats as ever, and so does a scope opened as one that it
// does not stop. A cancellation is as ever: a `stoppable` scope stopped by a
// `suspendable` inside it gets its signal, and the handler ends as cancelled.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import * as restate from '@restatedev/sessions';
import { locateScopes, openScope, type Scope } from '@restatedev/sessions/internal';
import { serveSession } from '../src/handler.ts';
import { outcome, pause, restateSide, seeded, type SideOptions, TYPE } from './side.ts';

/** Work the handler does outside Restate, each piece by name, until a test releases it. */
const outside = {
  at: new Set<string>(),
  releases: new Map<string, () => void>(),
  /** Why a `stoppable` scope's signal aborted, by class. */
  aborted: [] as string[],
};

/** The work `name`: it ends when released. */
const work = (name: string) =>
  new Promise<void>((resolve) => {
    outside.at.add(name);
    outside.releases.set(name, resolve);
  });

const release = (name: string) => outside.releases.get(name)!();

/** The pinned scope `held` has open, which it tells `suspendable` encloses its wait, as a framework's hooks do. */
let pinned: Scope | undefined;
locateScopes(() => pinned);

/** A call of Restate's that the test holds (`hold: ['Other/slow']`), answering `input`. */
const call = (ctx: restate.SessionContext, input = 'answered') =>
  ctx.rpc<string>({ service: 'Other', key: 'o', handler: 'slow', input });

const probe = restate.sessionObject({
  name: 'Suspends',
  schema: ['CREATE TABLE log (what TEXT NOT NULL)'],
  handlers: {
    seed: async () => 'seeded',
    /** Work of its own, a wait in `suspendable`, and work again, all in one scope. */
    waits: async (ctx: restate.SessionContext) =>
      ctx.working(async () => {
        await work('before');
        const answer = await ctx.suspendable(() => call(ctx));
        await work('after');
        return answer;
      }),
    /** Two waits in `suspendable` at once, in one scope, and work of its own after both. */
    overlaps: async (ctx: restate.SessionContext) =>
      ctx.working(async () => {
        const answers = await Promise.all([
          ctx.suspendable(() => call(ctx, 'one')),
          ctx.suspendable(() => call(ctx, 'two')),
        ]);
        await work('after');
        return answers.join(' ');
      }),
    /** Two scopes at once: one at work, one waiting in `suspendable`. */
    beside: async (ctx: restate.SessionContext) => {
      const [, answer] = await Promise.all([
        ctx.working(() => work('busy')),
        ctx.working(() => ctx.suspendable(() => call(ctx))),
      ]);
      return answer;
    },
    /** `suspendable` outside any scope, beside a scope at work. */
    outside: async (ctx: restate.SessionContext) => {
      const [, answer] = await Promise.all([ctx.working(() => work('busy')), ctx.suspendable(() => call(ctx))]);
      return answer;
    },
    /** A wait in `suspendable` alone, outside any scope. */
    alone: async (ctx: restate.SessionContext) => ctx.suspendable(() => call(ctx)),
    /** A `ctx.working` inside `suspendable`, inside a scope. */
    within: async (ctx: restate.SessionContext) =>
      ctx.working(() =>
        ctx.suspendable(async () => {
          await ctx.working(() => work('inner'));
          return call(ctx);
        }),
      ),
    /** A call of the database inside `suspendable`, inside a scope: its commit waits on Restate. */
    writes: async (ctx: restate.SessionContext) =>
      ctx.working(() => ctx.suspendable(() => ctx.db.execute("INSERT INTO log VALUES ('written')"))),
    /** A scope that `suspendable` does not stop, with a wait in `suspendable` inside. */
    held: async (ctx: restate.SessionContext) => {
      pinned = openScope(ctx, { pinned: true });
      try {
        return await ctx.suspendable(() => call(ctx));
      } finally {
        pinned.release();
        pinned = undefined;
      }
    },
    /** A `stoppable` scope, stopped by a wait in `suspendable` inside it. */
    stops: async (ctx: restate.SessionContext) =>
      ctx.stoppable((signal) => {
        signal.addEventListener('abort', () => outside.aborted.push((signal.reason as Error).constructor.name));
        return ctx.suspendable(() => call(ctx));
      }),
  },
});

/** Start `handler` on `state`, with the call to `Other/slow` held, and Restate's side `options`. */
function start(state: Map<string, Uint8Array>, handler: string, options: SideOptions = {}) {
  outside.at.clear();
  outside.releases.clear();
  outside.aborted = [];
  const r = restateSide(state, { hold: ['Other/slow'], ...options });
  const serving = serveSession(probe, handler, r.stream);
  r.start('k', null);
  const settling = r.settle();
  const beats = () => r.sent().filter((m) => m.type === TYPE.awaitingOn).length;
  return { r, beats, done: Promise.all([serving, settling]) };
}

/** The heartbeats sent over `ms`, once what was in flight has settled. */
async function beatsOver(beats: () => number, ms = 120): Promise<number> {
  await pause(30);
  const before = beats();
  await pause(ms);
  return beats() - before;
}

const CANCELLED = { code: 409, message: 'Cancelled' };

// Heartbeats every 10 ms, so that a scope's count shows within a test's pause.
let interval: string | undefined;
beforeAll(() => {
  interval = process.env.RESTATE_SESSIONS_HEARTBEAT;
  process.env.RESTATE_SESSIONS_HEARTBEAT = '10';
});
afterAll(() => {
  if (interval === undefined) delete process.env.RESTATE_SESSIONS_HEARTBEAT;
  else process.env.RESTATE_SESSIONS_HEARTBEAT = interval;
});

describe('ctx.suspendable', () => {
  it('[S-25][S-26] stops the scope around it heartbeating while it runs, and the scope heartbeats again after', async () => {
    const { r, beats, done } = start(new Map(), 'waits');
    await r.until(() => outside.at.has('before'), 'the work before');
    expect(await beatsOver(beats)).toBeGreaterThan(0);
    release('before');
    await r.until(() => r.calls.length > 0, 'the call');
    expect(await beatsOver(beats)).toBe(0);
    r.release('Other/slow');
    await r.until(() => outside.at.has('after'), 'the work after');
    expect(await beatsOver(beats)).toBeGreaterThan(0);
    release('after');
    await done;
    expect(outcome(r.sent())).toEqual({ value: '"answered"' });
  });

  it('[S-26] two at once in one scope: the scope counts again only once both have settled', async () => {
    const { r, beats, done } = start(new Map(), 'overlaps');
    await r.until(() => r.calls.length === 2, 'both calls');
    expect(await beatsOver(beats)).toBe(0);
    // One settles: the other still holds the scope out of the count.
    r.release('Other/slow');
    expect(await beatsOver(beats)).toBe(0);
    r.release('Other/slow');
    await r.until(() => outside.at.has('after'), 'the work after both');
    expect(await beatsOver(beats)).toBeGreaterThan(0);
    release('after');
    await done;
    expect(outcome(r.sent())).toEqual({ value: '"one two"' });
  });

  it('[S-25][S-26] leaves the attempt alive while another scope works beside it', async () => {
    const { r, beats, done } = start(new Map(), 'beside');
    await r.until(() => outside.at.has('busy') && r.calls.length > 0, 'the work and the call');
    expect(await beatsOver(beats)).toBeGreaterThan(0);
    // The scope at work ends: the one left is in `suspendable`.
    release('busy');
    expect(await beatsOver(beats)).toBe(0);
    r.release('Other/slow');
    await done;
    expect(outcome(r.sent())).toEqual({ value: '"answered"' });
  });

  it('[S-26] does nothing outside any scope: a scope beside it, which does not enclose it, heartbeats', async () => {
    const { r, beats, done } = start(new Map(), 'outside');
    await r.until(() => outside.at.has('busy') && r.calls.length > 0, 'the work and the call');
    expect(await beatsOver(beats)).toBeGreaterThan(0);
    release('busy');
    r.release('Other/slow');
    await done;
    expect(outcome(r.sent())).toEqual({ value: '"answered"' });
  });

  it('[S-26][S-27] just runs its function outside any scope: the attempt is silent, and the call answers', async () => {
    const { r, beats, done } = start(new Map(), 'alone');
    await r.until(() => r.calls.length > 0, 'the call');
    expect(await beatsOver(beats)).toBe(0);
    r.release('Other/slow');
    await done;
    expect(outcome(r.sent())).toEqual({ value: '"answered"' });
  });

  it('[S-26] stops none of the scopes opened inside it: a ctx.working there heartbeats', async () => {
    const { r, beats, done } = start(new Map(), 'within');
    await r.until(() => outside.at.has('inner'), 'the inner work');
    expect(await beatsOver(beats)).toBeGreaterThan(0);
    release('inner');
    await r.until(() => r.calls.length > 0, 'the call');
    expect(await beatsOver(beats)).toBe(0);
    r.release('Other/slow');
    await done;
    expect(outcome(r.sent())).toEqual({ value: '"answered"' });
  });

  it('[S-8][S-26] stops none of the scopes opened inside it: a call of the database there heartbeats while it waits on Restate', async () => {
    const state = await seeded(probe, 'seed', 'k');
    // The write's commit is never acked: the call of the database waits, in its own scope.
    const { r, beats, done } = start(state, 'writes', { withholdAnswer: 1 });
    await r.until(() => r.asks.includes('ack'), 'the commit');
    expect(await beatsOver(beats)).toBeGreaterThan(0);
    r.shutDown();
    await done;
  });

  it('[S-25][S-26] does not stop a scope opened as one it does not stop', async () => {
    const { r, beats, done } = start(new Map(), 'held');
    await r.until(() => r.calls.length > 0, 'the call');
    expect(await beatsOver(beats)).toBeGreaterThan(0);
    r.release('Other/slow');
    await done;
    expect(outcome(r.sent())).toEqual({ value: '"answered"' });
  });

  it('[S-26] leaves cancellation as it is: the stoppable scope it stopped gets its signal, and the handler ends as cancelled', async () => {
    const { r, beats, done } = start(new Map(), 'stops');
    await r.until(() => r.calls.length > 0, 'the call');
    expect(await beatsOver(beats)).toBe(0);
    r.cancel();
    await done;
    expect(outside.aborted).toEqual(['CancelledError']);
    expect(outcome(r.sent())).toEqual(CANCELLED);
    // The call was cancelled with it.
    expect(r.cancels).toEqual([r.calls[0]!.id]);
  });
});
