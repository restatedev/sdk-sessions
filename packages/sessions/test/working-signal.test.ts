// The stop signal of `ctx.stoppable`, and how a cancelled handler ends, on
// the wire (`side.ts`). The signal aborts with the `CancelledError` when
// Restate cancels the invocation, and with the attempt's end when the
// attempt ends first. A stop is stored: the writes the work makes after the
// signal told it are not failed with the cancellation. Work that ignores
// cancellation (`ctx.working`, which gets no signal) is still cancelled: its
// next call fails with it. However the cancellation reached the handler, a
// handler that then fails ends the invocation as cancelled, and one that
// returns answers it. With `explicitCancellation` the signal aborts, and
// nothing else happens.
import { describe, expect, it } from 'vitest';
import * as restate from '@restatedev/sessions';
import { AttemptShutDown } from '../src/driver.ts';
import { serveSession } from '../src/handler.ts';
import { outcome, restateSide, run, type SideOptions } from './side.ts';

/** Work the handler does outside Restate, until a test releases it or its signal aborts. */
const outside = {
  running: false,
  release: () => {},
  /** Why the signal aborted, by class, as the work saw it; or `released`. */
  ended: [] as string[],
};

/** The work: it ends when released, or, given the signal, rejects with its reason at once. */
const work = (signal?: AbortSignal) =>
  new Promise<void>((resolve, reject) => {
    outside.running = true;
    outside.release = () => {
      outside.ended.push('released');
      resolve();
    };
    const abort = () => {
      outside.ended.push((signal!.reason as Error).constructor.name);
      reject(signal!.reason as Error);
    };
    if (signal?.aborted) abort();
    else signal?.addEventListener('abort', abort, { once: true });
  });

/** An invocation `sendsAndCancels` cancels. */
const OTHER = 'inv_1aGuEfH1fC0F1tDaHYyy2FfUD7DhkVvjSl';

/** How a framework stops: it writes that it stopped, then fails with an error of its own. */
const stopping = async (ctx: restate.SessionContext) => {
  await ctx.db.execute("INSERT INTO log VALUES ('stopped')");
  throw new Error('the run failed: its request was aborted');
};

/** A framework's own error around whatever its step failed with: what a cancelled handler fails with. */
const wrapped = (error: unknown) => new Error('the step failed', { cause: error });

const probe = restate.sessionObject({
  name: 'Probe',
  schema: ['CREATE TABLE log (what TEXT NOT NULL)'],
  handlers: {
    /** Stoppable, and writes how it stopped before it fails. */
    takes: async (ctx: restate.SessionContext) => {
      await ctx.db.execute("INSERT INTO log VALUES ('started')");
      try {
        await ctx.stoppable((signal) => work(signal));
      } catch {
        return stopping(ctx);
      }
      return 'done';
    },
    /** Stoppable, and answers once it stopped. */
    answers: async (ctx: restate.SessionContext) => {
      await ctx.db.execute("INSERT INTO log VALUES ('started')");
      try {
        await ctx.stoppable((signal) => work(signal));
      } catch {
        await ctx.db.execute("INSERT INTO log VALUES ('stopped')");
        return 'stopped';
      }
      return 'done';
    },
    /** Stoppable before it does anything else. */
    first: async (ctx: restate.SessionContext) => {
      try {
        await ctx.stoppable((signal) => work(signal));
      } catch {
        return stopping(ctx);
      }
      return 'done';
    },
    /** Keep-alive only: its work runs to its end, and then it writes. */
    ignores: async (ctx: restate.SessionContext) => {
      await ctx.db.execute("INSERT INTO log VALUES ('started')");
      await ctx.working(() => work());
      await ctx.db.execute("INSERT INTO log VALUES ('after')");
      return 'done';
    },
    /** Keep-alive only, and fails with an error of its own around what its next write failed with. */
    wraps: async (ctx: restate.SessionContext) => {
      await ctx.working(() => work());
      await ctx.db
        .execute("INSERT INTO log VALUES ('after')")
        .catch((error: unknown) => Promise.reject(wrapped(error)));
      return 'done';
    },
    /** Calls another object, and fails with an error of its own around what the call failed with. */
    calls: async (ctx: restate.SessionContext) => {
      await ctx.db.execute("INSERT INTO log VALUES ('started')");
      await ctx
        .rpc({ service: 'Other', key: 'o', handler: 'slow', input: null })
        .catch((error: unknown) => Promise.reject(wrapped(error)));
      return 'done';
    },
    /** Starts a call it never awaits, works outside Restate (keep-alive only), then writes. */
    leavesACall: async (ctx: restate.SessionContext) => {
      void ctx.rpc({ service: 'Other', key: 'o', handler: 'slow', input: null });
      await ctx.working(() => work());
      await ctx.db.execute("INSERT INTO log VALUES ('after')");
      return 'done';
    },
    /** Sends and cancels an invocation, then writes. */
    sendsAndCancels: async (ctx: restate.SessionContext) => {
      ctx.send({ service: 'Other', key: 'o', handler: 'slow', input: null });
      ctx.cancel(OTHER);
      await ctx.db.execute("INSERT INTO log VALUES ('after')");
      return 'done';
    },
    /** Leaves stoppable work running and fails at once, before any cancellation. */
    failsFirst: async (ctx: restate.SessionContext) => {
      void ctx.stoppable((signal) => work(signal)).catch(() => {});
      throw new restate.TerminalError('failed before any cancellation', { errorCode: 422 });
    },
    /** Stops its own work at a cancellation: it writes, then fails with an error of its own. */
    explicit: {
      explicitCancellation: true,
      handler: async (ctx: restate.SessionContext) => {
        await ctx.db.execute("INSERT INTO log VALUES ('started')");
        await ctx.stoppable((signal) => work(signal)).catch(() => {});
        await ctx.db.execute("INSERT INTO log VALUES ('stopped')");
        throw new restate.TerminalError('stopped on its own terms', { errorCode: 422 });
      },
    },
    /** Stops its own work at a cancellation: its keep-alive work runs on, and the write after it lands. */
    explicitWorks: {
      explicitCancellation: true,
      handler: async (ctx: restate.SessionContext) => {
        await ctx.db.execute("INSERT INTO log VALUES ('started')");
        await ctx.working(() => work());
        await ctx.db.execute("INSERT INTO log VALUES ('after')");
        throw new restate.TerminalError('ended on its own terms', { errorCode: 422 });
      },
    },
    /** Stops its own work at a cancellation: a call in flight is neither failed nor cancelled. */
    explicitCalls: {
      explicitCancellation: true,
      handler: async (ctx: restate.SessionContext) =>
        ctx.rpc({ service: 'Other', key: 'o', handler: 'slow', input: 'answered' }),
    },
  },
  views: {
    log: async (ctx: restate.ViewContext) =>
      (await ctx.db.query<{ what: string }>('SELECT what FROM log ORDER BY rowid')).map(({ what }) => what),
  },
});

/** Start `handler` on `state`, with Restate's side `options`. */
function start(state: Map<string, Uint8Array>, handler: string, options: SideOptions = {}) {
  outside.running = false;
  outside.ended = [];
  const r = restateSide(state, options);
  const serving = serveSession(probe, handler, r.stream);
  r.start('k', null);
  const settling = r.settle();
  return { r, done: Promise.all([serving, settling]) };
}

/** What the log holds, as committed. */
async function logged(state: Map<string, Uint8Array>) {
  const ended = await run(probe, 'log', state, 'k');
  if (ended === undefined || !('value' in ended)) throw new Error(`log ended with ${JSON.stringify(ended)}`);
  return JSON.parse(ended.value) as string[];
}

const CANCELLED = { code: 409, message: 'Cancelled' };

describe('the stop signal of ctx.stoppable', () => {
  it('[S-15][S-18][S-22] aborts at a cancellation; a stop is stored, and the failing handler ends as cancelled', async () => {
    const state = new Map<string, Uint8Array>();
    const { r, done } = start(state, 'takes');
    await r.until(() => outside.running, 'the work');
    r.cancel();
    await done;
    expect(outside.ended).toEqual(['CancelledError']);
    expect(outcome(r.sent())).toEqual(CANCELLED);
    // Written after the signal told the work: not failed with the cancellation.
    expect(await logged(state)).toEqual(['started', 'stopped']);
  });

  it('[S-18][S-22] lets a handler that answers once it stopped answer: the cancellation was delivered', async () => {
    const state = new Map<string, Uint8Array>();
    const { r, done } = start(state, 'answers');
    await r.until(() => outside.running, 'the work');
    r.cancel();
    await done;
    expect(outcome(r.sent())).toEqual({ value: '"stopped"' });
    expect(await logged(state)).toEqual(['started', 'stopped']);
  });

  it('[S-15][S-19][S-21] is aborted already for work that starts while a cancellation is owed: a retry of a cancelled invocation', async () => {
    const state = new Map<string, Uint8Array>();
    const { r, done } = start(state, 'first', { cancelAtStart: true });
    await done;
    expect(outside.ended).toEqual(['CancelledError']);
    expect(outcome(r.sent())).toEqual(CANCELLED);
    expect(await logged(state)).toEqual(['stopped']);
  });

  it('[S-12][S-15] aborts with the attempt’s end when Restate shuts the attempt down: nothing more is stored, nothing is answered', async () => {
    const state = new Map<string, Uint8Array>();
    const { r, done } = start(state, 'takes');
    await r.until(() => outside.running, 'the work');
    r.shutDown();
    await done;
    expect(outside.ended).toEqual([AttemptShutDown.name]);
    expect(outcome(r.sent())).toBeUndefined();
    expect(await logged(state)).toEqual(['started']);
  });

  it('[S-17] with explicitCancellation, aborts at a cancellation and does nothing else: the writes land, the handler’s end is its own', async () => {
    const state = new Map<string, Uint8Array>();
    const { r, done } = start(state, 'explicit');
    await r.until(() => outside.running, 'the work');
    r.cancel();
    await done;
    expect(outside.ended).toEqual(['CancelledError']);
    expect(outcome(r.sent())).toEqual({ code: 422, message: 'stopped on its own terms' });
    expect(await logged(state)).toEqual(['started', 'stopped']);
  });

  it('[S-17] with explicitCancellation, carries nothing to the next call: a write after keep-alive work lands', async () => {
    const state = new Map<string, Uint8Array>();
    const { r, done } = start(state, 'explicitWorks');
    await r.until(() => outside.running, 'the work');
    r.cancel();
    await new Promise((resolve) => setTimeout(resolve, 20));
    outside.release();
    await done;
    expect(outcome(r.sent())).toEqual({ code: 422, message: 'ended on its own terms' });
    expect(await logged(state)).toEqual(['started', 'after']);
  });

  it('[S-17] with explicitCancellation, fails no await and cancels no call: a call in flight answers', async () => {
    const state = new Map<string, Uint8Array>();
    const { r, done } = start(state, 'explicitCalls', { hold: ['Other/slow'] });
    await r.until(() => r.calls.length > 0, 'the call');
    r.cancel();
    await new Promise((resolve) => setTimeout(resolve, 20));
    r.release('Other/slow');
    await done;
    expect(outcome(r.sent())).toEqual({ value: '"answered"' });
    expect(r.cancels).toEqual([]);
  });
});

describe('work that ignores cancellation (ctx.working)', () => {
  it('[S-19] runs to its end, and is still cancelled: the next call fails with the cancellation', async () => {
    const state = new Map<string, Uint8Array>();
    const { r, done } = start(state, 'ignores');
    await r.until(() => outside.running, 'the work');
    r.cancel();
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(outside.ended).toEqual([]);
    outside.release();
    await done;
    expect(outcome(r.sent())).toEqual(CANCELLED);
    expect(await logged(state)).toEqual(['started']);
  });
});

describe('a handler that fails after a cancellation reached it ends as cancelled, whatever it fails with', () => {
  it('[S-19][S-22] reached by a call of its database', async () => {
    const state = new Map<string, Uint8Array>();
    const { r, done } = start(state, 'wraps');
    await r.until(() => outside.running, 'the work');
    r.cancel();
    await new Promise((resolve) => setTimeout(resolve, 20));
    outside.release();
    await done;
    expect(outcome(r.sent())).toEqual(CANCELLED);
    expect(await logged(state)).toEqual([]);
  });

  it('[S-18][S-22][S-23] reached by an await of Restate’s: a call in flight', async () => {
    const state = new Map<string, Uint8Array>();
    const { r, done } = start(state, 'calls', { hold: ['Other/slow'] });
    await r.until(() => r.calls.length > 0, 'the call');
    r.cancel();
    await done;
    expect(outcome(r.sent())).toEqual(CANCELLED);
    // The call was cancelled with it.
    expect(r.cancels).toEqual([r.calls[0]!.id]);
    expect(await logged(state)).toEqual(['started']);
  });

  it('[S-18][S-23] reached by a call it does not await: its next call of the database is then not failed', async () => {
    const state = new Map<string, Uint8Array>();
    const { r, done } = start(state, 'leavesACall', { hold: ['Other/slow'] });
    await r.until(() => outside.running && r.calls.length > 0, 'the call and the work');
    r.cancel();
    // The driver took the cancellation in: it cancelled the call.
    await r.until(() => r.cancels.length > 0, 'the call cancelled');
    outside.release();
    await done;
    expect(r.cancels).toEqual([r.calls[0]!.id]);
    expect(outcome(r.sent())).toEqual({ value: '"done"' });
    expect(await logged(state)).toEqual(['after']);
  });

  it('[S-20][S-36] not by a send or a cancel of its own while the cancellation is owed: the next call of the database takes it', async () => {
    const state = new Map<string, Uint8Array>();
    const { r, done } = start(state, 'sendsAndCancels', { cancelAtStart: true });
    await done;
    expect(r.sends.map((s) => `${s.service}/${s.handler}`)).toEqual(['Other/slow']);
    expect(r.cancels).toEqual([OTHER]);
    expect(outcome(r.sent())).toEqual(CANCELLED);
    expect(await logged(state)).toEqual([]);
  });

  it('[S-22] but not one that failed before the cancellation arrived, though its stoppable work was still open', async () => {
    // The handler failed on its first line; the cancellation lands while its
    // attempt still saves the session (the schema's commit, as the session
    // opens): the handler's end was decided when it failed.
    const state = new Map<string, Uint8Array>();
    const { r, done } = start(state, 'failsFirst', { cancelOnCommit: true });
    await done;
    expect(outside.ended).toEqual(['CancelledError']);
    expect(outcome(r.sent())).toEqual({ code: 422, message: 'failed before any cancellation' });
  });

  it('[S-21][S-22][S-24] reached in the attempt after a suspension: its first call of the database', async () => {
    const state = new Map<string, Uint8Array>();
    const { r, done } = start(state, 'wraps', { cancelAtStart: true });
    await r.until(() => outside.running, 'the work');
    outside.release();
    await done;
    expect(outcome(r.sent())).toEqual(CANCELLED);
    expect(await logged(state)).toEqual([]);
  });
});
