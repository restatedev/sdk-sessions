// Rules of `docs/semantics.md` (section 2) that no other file asserts, on the
// wire (`side.ts`): a handler served with `serveSession`, with Restate's side
// played by bytes. A title names the rule it asserts as `[S-n]`. An
// assumption `[A-n]` in a title marks a test of this repository's side of it:
// what the attempt writes, or does with what Restate sends. Restate's own side
// of an assumption needs a real server.
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { describe, expect, it } from 'vitest';
import * as restate from '@restatedev/sessions';
import { database, HEAD_KEY, openScope, type Stop } from '@restatedev/sessions/internal';
import * as sdk from '@restatedev/restate-sdk';
import { createEndpointHandler } from '@restatedev/restate-sdk/fetch';
import { serveSession } from '../src/handler.ts';
import { outcome, restateSide, run, said, seeded, text, TYPE, type SideOptions } from './side.ts';
import { REQUESTED_ACK } from './vm-support.ts';

/** What the handlers saw, for the test that runs them. */
const probe = {
  /** How many attempts reached the handler's first line. */
  starts: 0,
  /** Lets a parked handler go on. */
  goOn: undefined as (() => void) | undefined,
  /** What happened, in order. */
  events: [] as string[],
  /** What `restarts` saw of each attempt. */
  seen: [] as { ctx: unknown; db: unknown; stop: AbortSignal; abortedAtStart: boolean; completed: AbortSignal }[],
  /** The attempt's keep-alive count, as `counts` found it. */
  stop: undefined as Stop | undefined,
  alive: [] as number[],
};

function reset() {
  probe.starts = 0;
  probe.goOn = undefined;
  probe.events = [];
  probe.seen = [];
  probe.stop = undefined;
  probe.alive = [];
}

/** Wait until the test lets the handler go on: an attempt shut down here runs on once it does. */
const parked = () => new Promise<void>((resolve) => (probe.goOn = resolve));

/** An invocation the handlers cancel. */
const OTHER = 'inv_1aGuEfH1fC0F1tDaHYyy2FfUD7DhkVvjSl';

/** The name of an error a signal aborted with, or a promise rejected with. */
const name = (reason: unknown) => (reason as Error).name;

/** Errors `mapped` fails with, which its `asTerminalError` maps. */
class Mapped extends Error {}
class Plain extends Error {}

/** A journaled object the handlers call and send to. */
const target = restate.object({
  name: 'Target',
  handlers: { take: async (_ctx: restate.ObjectContext, n: number) => n },
});

/** An input serde whose `deserialize` fails, as input that is not what the handler takes. */
const refusing: restate.Serde<unknown> = {
  contentType: 'application/json',
  serialize: (value) => new TextEncoder().encode(JSON.stringify(value)),
  deserialize: () => {
    throw new Error('not a number');
  },
};

const rules = restate.sessionObject({
  name: 'Rules',
  schema: ['CREATE TABLE notes (id INTEGER PRIMARY KEY, body TEXT)'],
  handlers: {
    add: async (ctx: restate.SessionContext, body: string) => {
      await ctx.db.execute('INSERT INTO notes (body) VALUES (?)', [body]);
      return (await ctx.db.get<{ n: number }>('SELECT count(*) AS n FROM notes'))!.n;
    },
    /** Notes what each attempt's context, database and signals are; the first attempt parks. */
    restarts: async (ctx: restate.SessionContext) => {
      const attempt = ++probe.starts;
      let stop: AbortSignal | undefined;
      await ctx.stoppable(async (signal) => void (stop = signal));
      probe.seen.push({
        ctx,
        db: ctx.db,
        stop: stop!,
        abortedAtStart: stop!.aborted,
        completed: ctx.request.attemptCompletedSignal,
      });
      await ctx.db.values('SELECT 1');
      if (attempt === 1) await parked();
      return attempt;
    },
    /** Reads what earlier attempts committed, commits, calls; the first attempt parks. */
    remembers: async (ctx: restate.SessionContext) => {
      const attempt = ++probe.starts;
      const before = (await ctx.db.query<{ body: string }>('SELECT body FROM notes ORDER BY id')).map((r) => r.body);
      await ctx.db.execute('INSERT INTO notes (body) VALUES (?)', [`written by ${attempt}`]);
      const answer = await ctx.rpc<string>({
        service: 'Callee',
        key: 'a',
        handler: 'echo',
        input: `asked by ${attempt}`,
      });
      if (attempt === 1) await parked();
      return { before, answer };
    },
    whoAmI: async (ctx: restate.SessionContext) => ctx.request.id,
    /** Enough commits for the database to checkpoint, more than once. */
    fill: async (ctx: restate.SessionContext) => {
      for (let i = 0; i < 40; i++) {
        await ctx.db.transaction(async (tx) => {
          for (let j = 0; j < 50; j++) await tx.execute('INSERT INTO notes (body) VALUES (?)', ['x'.repeat(4000)]);
        });
      }
      return 'filled';
    },
    nothing: async () => 'done',
    /** A database beside the object's, never used. */
    besideUnused: async (ctx: restate.SessionContext) => {
      database(ctx.db, 'unused');
      return 'done';
    },
    /** The keep-alive count during a read the session answers at once, and during a commit. */
    counts: async (ctx: restate.SessionContext) => {
      const scope = openScope(ctx);
      const stop = scope.stop;
      scope.release();
      await ctx.db.values('SELECT count(*) FROM notes');
      const cached = ctx.db.values('SELECT count(*) FROM notes');
      probe.alive.push(stop.alive);
      await cached;
      probe.alive.push(stop.alive);
      probe.stop = stop;
      await ctx.db.execute("INSERT INTO notes (body) VALUES ('counted')");
      probe.events.push('committed');
    },
    /** Works outside Restate with nothing pending, until the test lets it go on. */
    parksOutside: async (ctx: restate.SessionContext) => {
      await ctx.db.values('SELECT 1');
      await parked();
      return 'late';
    },
    /** Notes the order in which the attempt's end reaches the stop signal, the request's signal and a call. */
    ends: async (ctx: restate.SessionContext) => {
      let stop: AbortSignal | undefined;
      await ctx.stoppable(async (signal) => void (stop = signal));
      const completed = ctx.request.attemptCompletedSignal;
      stop!.addEventListener('abort', () =>
        probe.events.push(`stop ${name(stop!.reason)}, request signal aborted: ${completed.aborted}`),
      );
      completed.addEventListener('abort', () => probe.events.push(`request signal ${name(completed.reason)}`));
      ctx.rpc({ service: 'Other', key: 'o', handler: 'slow', input: null }).catch((error: unknown) => {
        probe.events.push(`call ${name(error)}`);
        probe.events.push(`one error: ${error === stop!.reason && error === completed.reason}`);
      });
      await parked();
      return 'late';
    },
    /** Leaves stoppable work open, and returns or throws: what its signal and the request's abort with. */
    leaves: async (ctx: restate.SessionContext, how: 'return' | 'throw') => {
      void ctx.stoppable(
        (signal) =>
          new Promise<void>((resolve) =>
            signal.addEventListener('abort', () => {
              probe.events.push(`stop ${(signal.reason as Error).name}`);
              resolve();
            }),
          ),
      );
      const completed = ctx.request.attemptCompletedSignal;
      completed.addEventListener('abort', () =>
        probe.events.push(`request signal ${(completed.reason as Error).name}`),
      );
      if (how === 'throw') throw new Error('boom');
      return 'value';
    },
    /** After its attempt ended: a send, a cancel and a call. */
    afterEnd: async (ctx: restate.SessionContext) => {
      await ctx.db.values('SELECT 1');
      await parked();
      const done = [
        await said(async () => ctx.send({ service: 'Other', key: 'o', handler: 'note', input: 'late' })),
        await said(async () => ctx.cancel(OTHER)),
        await said(() => ctx.rpc({ service: 'Other', key: 'o', handler: 'slow', input: null })),
      ];
      probe.events.push(done.join(','));
      return 'unwritten';
    },
    /** Two calls of its database after its attempt ended: how each failed. */
    closedSession: async (ctx: restate.SessionContext) => {
      await ctx.db.values('SELECT 1');
      await parked();
      for (let i = 0; i < 2; i++) {
        try {
          await ctx.db.values('SELECT 1');
          probe.events.push('ok');
        } catch (error) {
          const e = error as Error;
          probe.events.push(`${e.name}${e instanceof restate.TerminalError ? ' (terminal)' : ''}: ${e.message}`);
        }
      }
    },
    /** Calls with and without idempotency keys, through one keyed client twice; the first attempt parks. */
    calls: async (ctx: restate.SessionContext) => {
      const attempt = ++probe.starts;
      const keyed = ctx.rpc(target, 't', { idempotencyKey: 'same' });
      await keyed.take(1);
      await keyed.take(2);
      await ctx.rpc({ service: 'Target', key: 't', handler: 'take', input: 3 });
      await ctx.rpc({ service: 'Target', key: 't', handler: 'take', input: 4, idempotencyKey: 'literal' });
      if (attempt === 1) await parked();
      return attempt;
    },
    /** Sends with and without a key, and one with a negative delay; the first attempt parks. */
    sends: async (ctx: restate.SessionContext) => {
      const attempt = ++probe.starts;
      ctx.send(target, 't', { idempotencyKey: 'sent-once' }).take(1);
      ctx.send({ service: 'Target', key: 't', handler: 'take', input: 2 });
      probe.events.push(
        await said(async () => ctx.send({ service: 'Target', key: 't', handler: 'take', input: 3, delay: -1 })),
      );
      if (attempt === 1) await parked();
      return attempt;
    },
    /** A transaction with a send. */
    txSends: async (ctx: restate.SessionContext) => {
      await ctx.db.transaction(async (tx) => {
        await tx.execute("INSERT INTO notes (body) VALUES ('tx')");
        tx.send(target, 't').take(1);
      });
      probe.events.push('committed');
      return 'done';
    },
    /** A commit, and what came of it. */
    commits: async (ctx: restate.SessionContext) => {
      probe.events.push(await said(() => ctx.db.execute("INSERT INTO notes (body) VALUES ('c')")));
      return 'done';
    },
    /** Fails as its input says: an error `asTerminalError` maps to a TerminalError, to a plain Error, or not at all. */
    mapped: {
      asTerminalError: (error: unknown) =>
        error instanceof Mapped
          ? new restate.TerminalError('mapped', { errorCode: 418 })
          : error instanceof Plain
            ? // The SDK's type says a TerminalError; the handler takes a plain Error too.
              (new Error('mapped to a plain error') as restate.TerminalError)
            : undefined,
      handler: async (_ctx: restate.SessionContext, which: string) => {
        throw which === 'mapped' ? new Mapped('m') : which === 'plain' ? new Plain('p') : new Error('not mapped');
      },
    },
    /** Fails with a retry delay of a fraction of a millisecond. */
    busy: async () => {
      throw new restate.RetryableError('busy', { retryAfter: 1234.6 });
    },
    /** Takes input it cannot deserialize. */
    refuses: {
      input: refusing,
      handler: async () => {
        probe.events.push('ran');
        return 'ran';
      },
    },
  },
  views: {
    /** Parks before its first read, then counts. */
    parkedCount: async (ctx: restate.ViewContext) => {
      await parked();
      return (await ctx.db.get<{ n: number }>('SELECT count(*) AS n FROM notes'))!.n;
    },
    nothingView: async () => 'done',
    countNow: async (ctx: restate.ViewContext) =>
      (await ctx.db.get<{ n: number }>('SELECT count(*) AS n FROM notes'))!.n,
    /** A write through the one call of a view's database that could carry one. */
    writes: async (ctx: restate.ViewContext) => ctx.db.query("INSERT INTO notes (body) VALUES ('v') RETURNING id"),
    /** Cancels invocations by id, well formed or not. */
    cancels: async (ctx: restate.ViewContext) => {
      const each = [OTHER, 'order-7', 'inv_bad'].map((id) => {
        try {
          ctx.cancel(id);
          return 'ok';
        } catch (error) {
          return `${(error as Error).name}${error instanceof restate.TerminalError ? ' (terminal)' : ''}`;
        }
      });
      probe.events.push(...each);
      return 'done';
    },
  },
});

/** Start `handler` on `state` for `key`, answering what the attempt asks; `done` settles once it ended. */
function start(
  state: Map<string, Uint8Array>,
  handler: string,
  key: string,
  input: unknown = null,
  options: SideOptions & { invocationId?: string } = {},
) {
  const r = restateSide(state, options);
  const serving = serveSession(rules, handler, r.stream);
  r.start(key, input, { invocationId: options.invocationId });
  const settling = r.settle();
  return { r, done: Promise.all([serving, settling]) };
}

/** Shut a parked attempt down, wait until its response ended, then let the handler run on to its end. */
async function shutDownParked(r: ReturnType<typeof restateSide>, done: Promise<unknown>) {
  await r.until(() => probe.goOn !== undefined, 'the handler parked');
  r.shutDown();
  await r.until(() => r.ended, 'the response to end');
  probe.goOn!();
  await done;
}

/** The value an invocation answered, parsed. */
function answered(r: ReturnType<typeof restateSide>): unknown {
  const ended = outcome(r.sent());
  if (ended === undefined || !('value' in ended)) throw new Error(`no value: ${JSON.stringify(ended)}`);
  return JSON.parse(ended.value);
}

/** The discovery manifest of an endpoint serving `definition`. */
async function manifest(definition: object) {
  const handle = createEndpointHandler({ services: [definition as never], bidirectional: true });
  const response = await handle(
    new Request('http://restate.test/discover', {
      headers: { accept: 'application/vnd.restate.endpointmanifest.v5+json' },
    }),
  );
  expect(response.status).toBe(200);
  return (await response.json()) as {
    services: {
      name: string;
      ty: string;
      handlers: { name: string; ty: string }[];
      enableLazyState?: boolean;
      eagerStateKeysWhitelist?: string[];
    }[];
  };
}

describe('attempts', () => {
  it('[S-1] a retry runs the function from its first line, with a new context, database and stop signal', async () => {
    reset();
    const state = new Map<string, Uint8Array>();
    const first = start(state, 'restarts', 's1');
    await shutDownParked(first.r, first.done);
    expect(outcome(first.r.sent())).toBeUndefined();
    const second = start(state, 'restarts', 's1');
    await second.done;
    expect(answered(second.r)).toBe(2);
    expect(probe.starts).toBe(2);
    const [a, b] = probe.seen as [(typeof probe.seen)[0], (typeof probe.seen)[0]];
    expect(b.ctx).not.toBe(a.ctx);
    expect(b.db).not.toBe(a.db);
    expect(b.stop).not.toBe(a.stop);
    expect(b.completed).not.toBe(a.completed);
    // The first attempt's signals aborted with its end; the retry's started fresh.
    expect((a.stop.reason as Error).name).toBe('AttemptShutDown');
    expect(b.abortedAtStart).toBe(false);
  }, 30_000);

  it('[S-2] a retry finds what earlier attempts committed, and gets none of their calls’ results: it makes the call again', async () => {
    reset();
    const state = new Map<string, Uint8Array>();
    const first = start(state, 'remembers', 's2');
    await shutDownParked(first.r, first.done);
    expect(first.r.calls.map((c) => c.input)).toEqual(['"asked by 1"']);
    const second = start(state, 'remembers', 's2');
    await second.done;
    expect(answered(second.r)).toEqual({ before: ['written by 1'], answer: 'asked by 2' });
    expect(second.r.calls.map((c) => c.input)).toEqual(['"asked by 2"']);
  }, 30_000);

  it('[S-3][A-2] ctx.request.id is the start message’s invocation id, unchanged, on every attempt (this side)', async () => {
    reset();
    const ids = [
      'inv_1aGuEfH1fC0F1tDaHYyy2FfUD7DhkVvjSl',
      'inv_1aGuEfH1fC0F1tDaHYyy2FfUD7DhkVvjSl',
      'inv_17nKX0uDBM3o0',
    ];
    const seen: unknown[] = [];
    for (const invocationId of ids) {
      const { r, done } = start(new Map(), 'whoAmI', 's3', null, { invocationId });
      await done;
      seen.push(answered(r));
    }
    expect(seen).toEqual(ids);
  }, 30_000);

  it('[S-5] a view on a key never written reads the empty tables its schema makes, and stores nothing; a write through it fails with a TerminalError', async () => {
    reset();
    const state = new Map<string, Uint8Array>();
    const read = start(state, 'countNow', 'vw1');
    await read.done;
    expect(answered(read.r)).toBe(0);
    const write = start(state, 'writes', 'vw1');
    await write.done;
    expect(outcome(write.r.sent())).toMatchObject({
      code: 500,
      message: expect.stringMatching(/query_only|readonly/i),
    });
    for (const r of [read.r, write.r]) {
      expect(r.sent().some((m) => m.type === TYPE.setState || m.type === TYPE.clearState)).toBe(false);
    }
    expect(state.size).toBe(0);
  }, 30_000);

  it('[S-4][A-1] a handler is registered as an exclusive handler of a virtual object, a view as a shared one (this side)', async () => {
    const [service] = (await manifest(rules)).services;
    expect(service!.ty).toBe('VIRTUAL_OBJECT');
    const kinds = Object.fromEntries(service!.handlers.map((h) => [h.name, h.ty]));
    expect(kinds.add).toBe('EXCLUSIVE');
    expect(kinds.restarts).toBe('EXCLUSIVE');
    expect(kinds.parkedCount).toBe('SHARED');
    expect(kinds.nothingView).toBe('SHARED');
  }, 30_000);
});

describe('a view’s snapshot, and when a database opens', () => {
  it('[S-6][A-12][A-42] the object preloads the database head alone, and reads every other key lazily (this side)', async () => {
    const [service] = (await manifest(rules)).services;
    expect(service!.enableLazyState).toBe(true);
    expect(service!.eagerStateKeysWhitelist).toEqual([HEAD_KEY]);
  }, 30_000);

  it('[S-6][A-12] a view reads the head its invocation started with, not one the handlers committed since (this side)', async () => {
    reset();
    const state = await seeded(rules, 'add', 'v-seed', 'one');
    // Lazy: the start carries the head alone, as Restate sends a preloaded key.
    const view = start(state, 'parkedCount', 'v-view', null, { lazy: true });
    await view.r.until(() => probe.goOn !== undefined, 'the view parked before its first read');
    // A handler commits meanwhile, on the same state.
    expect(await run(rules, 'add', state, 'v-writer', 'two')).toEqual({ value: '2' });
    probe.goOn!();
    await view.done;
    expect(answered(view.r)).toBe(1);
    // It never asked Restate for the head: it had it from the start.
    expect(view.r.asks).not.toContain(`read ${HEAD_KEY}`);
  }, 30_000);

  it('[S-6] a view that reads after the handlers checkpointed past its head fails with "is gone", a storage error, retried', async () => {
    reset();
    const state = await seeded(rules, 'add', 'g-seed', 'one');
    const view = start(state, 'parkedCount', 'g-view', null, { lazy: true });
    await view.r.until(() => probe.goOn !== undefined, 'the view parked before its first read');
    // Enough commits for checkpoints, which collect the tail the view's head names.
    expect(await run(rules, 'fill', state, 'g-writer')).toEqual({ value: '"filled"' });
    probe.goOn!();
    await view.done;
    const sent = view.r.sent();
    expect(outcome(sent)).toBeUndefined();
    const error = sent.find((m) => m.type === TYPE.error);
    expect(error, 'the view failed its attempt').toBeDefined();
    expect(text(error!.fields.get(2)?.[0] as Uint8Array)).toMatch(/is gone/);
  }, 60_000);

  it('[S-7] an exclusive attempt opens its database as it starts; a view, and a database from database(), only on their first call', async () => {
    reset();
    const state = await seeded(rules, 'add', 'o-seed', 'one');
    const exclusive = start(new Map(state), 'nothing', 'o-exclusive', null, { lazy: true });
    await exclusive.done;
    // It read what the open needs beyond the preloaded head, though the handler uses no database.
    expect(exclusive.r.asks.filter((a) => a.startsWith('read ')).length).toBeGreaterThan(0);
    const view = start(new Map(state), 'nothingView', 'o-view', null, { lazy: true });
    await view.done;
    expect(view.r.asks).toEqual([]);
    expect(view.r.sent().map((m) => m.type)).toEqual([TYPE.output, TYPE.end]);
    const beside = start(new Map(state), 'besideUnused', 'o-beside', null, { lazy: true });
    await beside.done;
    expect(beside.r.asks.filter((a) => a.includes('/db/unused/'))).toEqual([]);
  }, 30_000);
});

describe('keep-alive and shutdown', () => {
  it('[S-8] the keep-alive count holds a database call that waits on Restate, and not one the session answers at once', async () => {
    reset();
    const state = await seeded(rules, 'add', 'c-seed', 'one');
    // The commit's ack is never sent: the call waits on Restate until the test shuts the attempt down.
    const { r, done } = start(state, 'counts', 'c-count', null, { withholdAnswer: 1 });
    await r.until(() => r.asks.includes('ack'), 'the commit waiting for its ack');
    // A read answered from the session's pages: no count, at the call or after it.
    expect(probe.alive).toEqual([0, 0]);
    expect(probe.stop!.alive).toBe(1);
    expect(probe.events).toEqual([]);
    r.shutDown();
    await done;
    expect(probe.stop!.alive).toBe(0);
  }, 30_000);

  it('[S-11][A-14] shut down with no completion pending, the attempt writes an error with retry delay 0, and nothing more (this side)', async () => {
    reset();
    const { r, done } = start(new Map(), 'parksOutside', 'sd1');
    await shutDownParked(r, done);
    const sent = r.sent();
    expect(sent.some((m) => m.type === TYPE.suspension)).toBe(false);
    expect(outcome(sent)).toBeUndefined();
    const last = sent.at(-1)!;
    expect(last.type).toBe(TYPE.error);
    expect(last.fields.get(8)).toEqual([0]);
    expect(text(last.fields.get(2)?.[0] as Uint8Array)).toMatch(/no call pending/);
  }, 30_000);

  it('[S-12][A-5] at a shutdown the stop signal aborts before the request’s signal, all with the one error, and the response ends while the function still runs (this side)', async () => {
    reset();
    const { r, done } = start(new Map(), 'ends', 'e1', null, { hold: ['Other/slow'] });
    await r.until(() => r.calls.length === 1 && probe.goOn !== undefined, 'the call, and the handler parked');
    r.shutDown();
    // The function is still parked: the response ends without it.
    await r.until(() => r.ended, 'the response to end', 3_000);
    await r.until(() => probe.events.length === 4, 'the call rejected');
    expect(probe.events).toEqual([
      'stop AttemptShutDown, request signal aborted: false',
      'request signal AttemptShutDown',
      'call AttemptShutDown',
      'one error: true',
    ]);
    probe.goOn!();
    await done;
    expect(outcome(r.sent())).toBeUndefined();
  }, 30_000);

  it('[S-12][S-33] after a retryable error was written, the stop signal and the request’s signal abort with AttemptFailed', async () => {
    reset();
    const { r, done } = start(new Map(), 'leaves', 'l1', 'throw');
    await done;
    await r.until(() => probe.events.length === 2, 'both signals');
    expect(outcome(r.sent())).toBeUndefined();
    expect(
      text(
        r
          .sent()
          .find((m) => m.type === TYPE.error)!
          .fields.get(2)?.[0] as Uint8Array,
      ),
    ).toBe('boom');
    expect(probe.events).toEqual(['stop AttemptFailed', 'request signal AttemptFailed']);
  }, 30_000);

  it('[S-12] after the function’s value was written, the stop signal and the request’s signal abort with AttemptShutDown', async () => {
    reset();
    const { r, done } = start(new Map(), 'leaves', 'l2', 'return');
    await done;
    await r.until(() => probe.events.length === 2, 'both signals');
    expect(answered(r)).toBe('value');
    expect(probe.events).toEqual(['stop AttemptShutDown', 'request signal AttemptShutDown']);
  }, 30_000);

  it('[S-13][S-30][S-36] after the attempt’s end, ctx.send and ctx.cancel are dropped without an error, ctx.rpc rejects, and the return value writes nothing', async () => {
    reset();
    const { r, done } = start(new Map(), 'afterEnd', 'ae1');
    await r.until(() => probe.goOn !== undefined, 'the handler parked');
    r.shutDown();
    await r.until(() => r.ended, 'the response to end');
    const written = r.sent().length;
    probe.goOn!();
    await done;
    expect(probe.events).toEqual(['ok,ok,AttemptShutDown']);
    expect(r.sent()).toHaveLength(written);
    expect(r.sends).toEqual([]);
    expect(r.cancels).toEqual([]);
  }, 30_000);

  it('[S-14] after the attempt’s end, the first call on its open session fails with a plain Error, and the next with AttemptShutDown', async () => {
    reset();
    const { r, done } = start(new Map(), 'closedSession', 'cs1');
    await shutDownParked(r, done);
    expect(probe.events).toEqual([
      'Error: the database is closed',
      'AttemptShutDown: Restate shut the attempt down; a new attempt will run the handler from the start',
    ]);
  }, 30_000);
});

describe('calls and sends across attempts', () => {
  it('[S-29][A-9][A-45] ctx.rpc passes its idempotency key to the VM unchanged, one keyed client’s on each call, and makes up none, on every attempt (this side)', async () => {
    reset();
    const state = new Map<string, Uint8Array>();
    const first = start(state, 'calls', 'k1');
    await shutDownParked(first.r, first.done);
    const second = start(state, 'calls', 'k1');
    await second.done;
    expect(answered(second.r)).toBe(2);
    const keys = ['same', 'same', undefined, 'literal'];
    expect(first.r.calls.map((c) => c.idempotencyKey)).toEqual(keys);
    // The retry makes every call again, with the same keys: one without a key is a new invocation.
    expect(second.r.calls.map((c) => c.idempotencyKey)).toEqual(keys);
    expect(second.r.calls.map((c) => c.input)).toEqual(['1', '2', '3', '4']);
  }, 30_000);

  it('[S-30][A-9] ctx.send is made at once on every attempt that reaches it, with its key unchanged; a negative delay is not refused (this side)', async () => {
    reset();
    const state = new Map<string, Uint8Array>();
    const first = start(state, 'sends', 'sn1');
    // Made before the handler ends: both are out while the first attempt is parked.
    await first.r.until(() => first.r.sends.length === 3 && probe.goOn !== undefined, 'the sends, made at once');
    await shutDownParked(first.r, first.done);
    const second = start(state, 'sends', 'sn1');
    await second.done;
    for (const r of [first.r, second.r]) {
      expect(r.sends.map((s) => [s.idempotencyKey, s.input])).toEqual([
        ['sent-once', '1'],
        [undefined, '2'],
        [undefined, '3'],
      ]);
    }
    // No delay ctx.send can pass is one the VM refuses: the addon makes a negative one 0.
    expect(probe.events).toEqual(['ok', 'ok']);
  }, 30_000);

  it('[S-31][A-11] tx.send is written after the commit’s head write and before the commit that empties the outbox, keyed by its transaction (this side)', async () => {
    reset();
    const state = await seeded(rules, 'add', 'tx-seed', 'one');
    const { r, done } = start(state, 'txSends', 'tx1');
    await done;
    const sent = r.sent();
    const heads = sent.flatMap((m, i) =>
      m.type === TYPE.setState && text(m.fields.get(1)?.[0] as Uint8Array) === HEAD_KEY ? [i] : [],
    );
    const send = sent.findIndex((m) => m.type === TYPE.oneWayCall);
    expect(heads).toHaveLength(2);
    expect(heads.every((i) => (sent[i]!.flags & REQUESTED_ACK) !== 0)).toBe(true);
    expect(heads[0]!).toBeLessThan(send);
    expect(send).toBeLessThan(heads[1]!);
    expect(heads[1]!).toBeLessThan(sent.findIndex((m) => m.type === TYPE.output));
    expect(r.sends.map((s) => s.idempotencyKey)).toEqual([expect.stringMatching(/^transaction\/[0-9a-f-]{36}\/0$/)]);
  }, 30_000);

  it('[S-31] tx.send is made before the commit waits for its ack: out while the transaction has not resolved', async () => {
    reset();
    const state = await seeded(rules, 'add', 'tx-seed2', 'one');
    const { r, done } = start(state, 'txSends', 'tx2', null, { withholdAnswer: 1 });
    await r.until(() => r.sends.length === 1, 'the send');
    expect(r.asks).toEqual(['ack']);
    expect(probe.events).toEqual([]);
    r.shutDown();
    await done;
    expect(probe.events).toEqual([]);
  }, 30_000);

  it('[A-10] a commit resolves only once Restate acked its head write (this side)', async () => {
    reset();
    const state = await seeded(rules, 'add', 'ack-seed', 'one');
    const { r, done } = start(state, 'commits', 'ack1', null, { withholdAnswer: 1 });
    await r.until(() => r.asks.includes('ack'), 'the commit waiting for its ack');
    expect(probe.events).toEqual([]);
    r.shutDown();
    await done;
    expect(probe.events).toEqual(['AttemptShutDown']);
  }, 30_000);

  it('[A-10] a handler runs on service protocol V7 as on V8 (this side)', async () => {
    reset();
    for (const contentType of ['application/vnd.restate.invocation.v7', 'application/vnd.restate.invocation.v8']) {
      const { r, done } = start(new Map(), 'add', `p-${contentType.at(-1)}`, 'one', { contentType });
      await done;
      expect(r.head?.status).toBe(200);
      expect(answered(r)).toBe(1);
    }
  }, 30_000);

  it('[A-42] a key other than the head is read lazily, on V8 with an ephemeral get that is journaled nowhere (this side)', async () => {
    reset();
    const state = await seeded(rules, 'add', 'lz-seed', 'one');
    const { r, done } = start(state, 'add', 'lz1', 'two', { lazy: true });
    await done;
    expect(answered(r)).toBe(2);
    const reads = r.sent().filter((m) => m.type === TYPE.getStateEphemeral);
    expect(reads.length).toBeGreaterThan(0);
    expect(r.asks.filter((a) => a.startsWith('read ')).length).toBe(reads.length);
  }, 30_000);
});

describe('how an attempt ends', () => {
  it('[S-33] asTerminalError maps an error to the TerminalError it returns, a plain Error it returns to a TerminalError of code 500, and leaves the rest retryable', async () => {
    reset();
    const ends: unknown[] = [];
    for (const which of ['mapped', 'plain', 'other']) {
      const { r, done } = start(new Map(), 'mapped', `m-${which}`, which);
      await done;
      const error = r.sent().find((m) => m.type === TYPE.error);
      ends.push(outcome(r.sent()) ?? { retried: text(error?.fields.get(2)?.[0] as Uint8Array) });
    }
    expect(ends).toEqual([
      { code: 418, message: 'mapped' },
      { code: 500, message: 'mapped to a plain error' },
      { retried: 'not mapped' },
    ]);
  }, 30_000);

  it('[S-33][A-3] a retry delay is cut to whole milliseconds: 1234.6 is sent as 1234 (this side)', async () => {
    reset();
    const { r, done } = start(new Map(), 'busy', 'b1');
    await done;
    const error = r.sent().find((m) => m.type === TYPE.error);
    expect(error!.fields.get(8)).toEqual([1234]);
  }, 30_000);

  it('[S-36][A-8] ctx.cancel issues the cancellation at once by id, also of an id that only starts with inv, and throws a TerminalError for one that does not (this side)', async () => {
    reset();
    const { r, done } = start(new Map(), 'cancels', 'cn1');
    await done;
    expect(r.cancels).toEqual([OTHER, 'inv_bad']);
    expect(probe.events).toEqual(['ok', 'TerminalError (terminal)', 'ok']);
    expect(answered(r)).toBe('done');
  }, 30_000);

  it('[S-38] input that cannot be deserialized ends the invocation with a TerminalError of code 400, and the function never runs', async () => {
    reset();
    const { r, done } = start(new Map(), 'refuses', 'd1', 7);
    await done;
    expect(outcome(r.sent())).toEqual({ code: 400, message: 'failed to deserialize the input: not a number' });
    expect(probe.events).toEqual([]);
  }, 30_000);
});

describe('the SDK this package patches', () => {
  it('[A-36] @restatedev/restate-sdk is pinned and installed at 1.18.2, with the seams endpoint.ts patches and reads', () => {
    const own = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')) as {
      dependencies: Record<string, string>;
    };
    expect(own.dependencies['@restatedev/restate-sdk']).toBe('1.18.2');
    const require = createRequire(import.meta.url);
    const installed = JSON.parse(readFileSync(require.resolve('@restatedev/restate-sdk/package.json'), 'utf8')) as {
      version: string;
    };
    expect(installed.version).toBe('1.18.2');
    // `NodeEndpoint.prototype`, whose methods endpoint.ts wraps.
    const endpoint = sdk.endpoint() as unknown as { builder: Record<string, unknown> };
    const prototype = Object.getPrototypeOf(endpoint) as Record<string, unknown>;
    const methods = ['handler', 'http2Handler', 'http1Handler', 'listen'];
    expect(Object.fromEntries(methods.map((m) => [m, typeof prototype[m]]))).toEqual(
      Object.fromEntries(methods.map((m) => [m, 'function'])),
    );
    // `builder`'s fields, which endpoint.ts reads.
    expect(endpoint.builder.serviceDefinitions).toBeInstanceOf(Map);
    expect(Array.isArray(endpoint.builder.keySet)).toBe(true);
    expect('journalValueCodecProvider' in endpoint.builder).toBe(true);
    // And they carry what endpoint.ts takes from them.
    const bound = sdk
      .endpoint()
      .bind(rules)
      .withIdentityV1('publickeyv1_w7YHemBctH5Ck2nQRQ47iBBqhNHy4FV7t2Usbye2A6f') as never as {
      builder: { serviceDefinitions: Map<string, object>; keySet: string[] };
    };
    expect(bound.builder.serviceDefinitions.get('Rules')).toBe(rules);
    expect(bound.builder.keySet).toHaveLength(1);
  });
});
