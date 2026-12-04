// Session objects on the explicit recovery protocol, against a real Restate
// server, over as many attempts as an invocation takes: a commit with its
// send, a call that outlives its attempt, restarts, a SIGTERM, signals, a
// malformed id, a refused send, invocation state, cancellation and spans.
// What the runtime saw is read from the attempt record (`sys_journal_events`).
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import * as restate from '@restatedev/sessions';
import {
  attach as attachTo,
  flush,
  goAway,
  invocationState,
  readSignal,
  rideCommit,
  sendSignal,
} from '@restatedev/sessions/internal';
import {
  admin,
  attach,
  call,
  callees,
  causes,
  events,
  gate,
  held,
  inactivityMs,
  invocationOf,
  isWaiting,
  open,
  outcomes,
  query,
  resolveAwakeable,
  send,
  serve,
  signal,
  skip,
  until,
  type Event,
} from './restate.ts';

const bytes = (text: string) => new TextEncoder().encode(text);
const text = (value: Uint8Array | null) => (value === null ? null : new TextDecoder().decode(value));

/** Invocation ids Restate would refuse: user code that passes one gets a TerminalError (D65). */
const MALFORMED_IDS = ['inv_garbage', 'inv_1aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa', '', 'order-7'];

const ledger = restate.sessionObject({
  name: 'Ledger',
  schema: ['CREATE TABLE entries (id INTEGER PRIMARY KEY, body TEXT NOT NULL)'],
  handlers: {
    /** A row and, in the same commit, a send. */
    add: async (ctx: restate.SessionContext, body: string) => {
      await ctx.db.transaction(async (tx) => {
        await tx.execute('INSERT INTO entries (body) VALUES (?)', [body]);
        tx.send({ service: 'Mailer', key: ctx.key, handler: 'notify', input: body });
      });
      return ctx.request.attempt;
    },
    /** A transaction that only sends: its commit writes nothing. */
    onlySends: async (ctx: restate.SessionContext) => {
      await ctx.db.transaction(async (tx) => {
        tx.send({ service: 'Mailer', key: ctx.key, handler: 'notify', input: 'bare' });
      });
      return 'sent';
    },
    /** A rider, then a transaction that commits a row and a send: one group. */
    rides: async (ctx: restate.SessionContext) => {
      rideCommit(ctx.db, 'note', async (tx) => {
        await tx.execute("INSERT INTO entries (body) VALUES ('rider')");
      });
      await ctx.db.transaction(async (tx) => {
        await tx.execute("INSERT INTO entries (body) VALUES ('row')");
        tx.send({ service: 'Mailer', key: ctx.key, handler: 'notify', input: 'row' });
      });
      return 'rode';
    },
    /** A call with an idempotency key, so a later attempt reaches the same invocation. */
    charge: async (ctx: restate.SessionContext) => {
      const answer = await ctx.rpc<string>({
        service: 'Payments',
        key: ctx.key,
        handler: 'charge',
        input: 'card',
        idempotencyKey: `${ctx.request.id}/charge`,
      });
      return `${answer} on attempt ${ctx.request.attempt}`;
    },
    /** Commits a row once, whichever attempt it is on; the first waits outside Restate, on the test. */
    once: async (ctx: restate.SessionContext) => {
      const done = await ctx.db.get('SELECT 1 FROM entries WHERE body = ?', ['once']);
      if (done === undefined) await ctx.db.execute("INSERT INTO entries (body) VALUES ('once')");
      if (ctx.request.attempt === 1) await gate(`once/${ctx.key}`);
      return ctx.request.attempt;
    },
    /** Waits for the signal `approval`, then commits what it carried. */
    approve: async (ctx: restate.SessionContext) => {
      const approval = text(await readSignal(ctx, 'approval'));
      await ctx.db.execute('INSERT INTO entries (body) VALUES (?)', [`approval:${approval}`]);
      return `${approval} on attempt ${ctx.request.attempt}`;
    },
    /** Signals `approval` to another invocation, and waits until Restate applied it. */
    notify: async (ctx: restate.SessionContext, target: string) => {
      sendSignal(ctx, target, 'approval', bytes('"shipped"'));
      await flush(ctx);
      return 'notified';
    },
    /** Signals `approval` to another invocation, carrying a failure. */
    reject: async (ctx: restate.SessionContext, target: string) => {
      sendSignal(ctx, target, 'approval', new restate.TerminalError('rejected', { errorCode: 403 }));
      await flush(ctx);
      return 'rejected';
    },
    /** Cancels, signals and attaches to each malformed id, catching what each throws; then cancels `other`. */
    malformedIds: async (ctx: restate.SessionContext, other: string) => {
      const caught: string[] = [];
      const note = (error: unknown) => {
        if (!(error instanceof restate.TerminalError)) throw error;
        caught.push(`${error.code} ${error.message}`);
      };
      for (const malformed of MALFORMED_IDS) {
        try {
          ctx.cancel(malformed);
        } catch (error) {
          note(error);
        }
        try {
          sendSignal(ctx, malformed, 'done', bytes('"x"'));
        } catch (error) {
          note(error);
        }
        await attachTo(ctx, malformed).catch(note);
      }
      ctx.cancel(other);
      await ctx.db.transaction(async (tx) => {
        try {
          ctx.cancel('inv_garbage');
        } catch (error) {
          if (error instanceof restate.TerminalError) caught.push('in the transaction');
        }
        await tx.execute("INSERT INTO entries (body) VALUES ('after')");
      });
      await flush(ctx);
      return caught;
    },
    /** A transaction whose send Restate would refuse (an empty idempotency key), with a row or not; then a row. */
    refusedSend: async (ctx: restate.SessionContext, withRow: boolean) => {
      const caught: string[] = [];
      try {
        await ctx.db.transaction(async (tx) => {
          if (withRow) await tx.execute("INSERT INTO entries (body) VALUES ('rolled back')");
          tx.send({ service: 'Mailer', key: ctx.key, handler: 'notify', input: 'x', idempotencyKey: '' });
        });
      } catch (error) {
        if (!(error instanceof restate.TerminalError)) throw error;
        caught.push(`${error.code} ${error.message}`);
      }
      await ctx.db.execute("INSERT INTO entries (body) VALUES ('after')");
      return caught;
    },
    /** Invocation state: attempt 1 notes its step, flushes, then waits on nothing until it is shut down. */
    progress: async (ctx: restate.SessionContext) => {
      const state = invocationState(ctx);
      if ((await state.get('step')) === null) {
        state.set('step', bytes('reserved'));
        await flush(ctx);
        await gate(`progress/${ctx.key}`);
      }
      return `${text(await state.get('step'))} on attempt ${ctx.request.attempt}`;
    },
    /** A call the test holds: a cancellation lands while it is under way. */
    held: async (ctx: restate.SessionContext) =>
      ctx.rpc({ service: 'Payments', key: ctx.key, handler: 'slow', input: 'x' }),
    /** A span with a call inside, a span with a transaction inside, and a transaction in no span. */
    spans: async (ctx: restate.SessionContext) => {
      const answer = await ctx.span('asking', () =>
        ctx.rpc<string>({ service: 'Oracle', key: 'k1', handler: 'answer', input: 'q' }),
      );
      await ctx.span('saving', () =>
        ctx.db.transaction(async (tx) => {
          await tx.execute('INSERT INTO entries (body) VALUES (?)', [answer]);
        }),
      );
      await ctx.db.transaction(async (tx) => {
        await tx.execute("INSERT INTO entries (body) VALUES ('outside')");
      });
      return answer;
    },
  },
  views: {
    entries: async (ctx: restate.ViewContext) =>
      (await ctx.db.query<{ body: string }>('SELECT body FROM entries ORDER BY id')).map((r) => r.body),
  },
});

/** Journaled callees, served by the SDK beside the session object. */
const mailer = restate.object({
  name: 'Mailer',
  handlers: { notify: async (_ctx: restate.ObjectContext, what: string) => what },
});
/** Each handler waits on an awakeable the test resolves: `held` has its id. */
const payments = restate.object({
  name: 'Payments',
  handlers: {
    charge: async (ctx: restate.ObjectContext) => {
      const { id, promise } = ctx.awakeable<string>();
      held.set(`Payments/${ctx.key}/charge`, id);
      return promise;
    },
    slow: async (ctx: restate.ObjectContext) => {
      const { id, promise } = ctx.awakeable<string>();
      held.set(`Payments/${ctx.key}/slow`, id);
      return promise;
    },
  },
});
const oracle = restate.object({
  name: 'Oracle',
  handlers: { answer: async () => '42' },
});

/** The view's rows of key `key`. */
const entries = async (key: string) => (await call(`Ledger/${key}/entries`)).body;

/** The recorded actions of an attempt record, by kind. */
const recorded = (record: Event[], kind: string) => record.filter((e) => e.ty === 'ActionRecorded' && e.kind === kind);

describe.skipIf(skip)('session objects on the explicit recovery protocol, against a Restate server', () => {
  let close: () => Promise<void>;
  beforeAll(async () => {
    ({ close } = await serve([ledger, mailer, payments, oracle]));
  });
  afterAll(async () => {
    for (const name of ['once/e', 'once/f', 'progress/j']) open(name);
    await close?.();
  });

  it('runs a handler, commits its database and its send as one atomic group, and answers', async () => {
    const answer = await call('Ledger/a/add', 'first');
    expect(answer).toMatchObject({ status: 200, body: 1 });
    expect(await entries('a')).toEqual(['first']);

    const id = await invocationOf('Ledger', 'a', 'add');
    expect(await outcomes(id)).toEqual(['returned']);
    // The schema's commit as the session opens, then the transaction's: each a
    // group named `commit`. The database's writes are recorded as nothing, so
    // the transaction's group shows its send alone.
    const groups = recorded(await events(id), 'AtomicGroup');
    expect(groups.map((g) => g.name)).toEqual(['commit', 'commit']);
    const members = groups.at(-1)!.members as { kind: string; name: string; target: unknown }[];
    expect(members.map((m) => m.kind)).toEqual(['Call']);
    expect(members[0]).toMatchObject({
      name: 'Mailer/notify',
      target: { service: 'Mailer', handler: 'notify', key: 'a' },
    });
    // The send happened, once, without an idempotency key of the SDK's making.
    const made = await callees(id);
    expect(made.map((c) => [c.target, c.idempotency_key ?? null])).toEqual([['Mailer/a/notify', null]]);
  });

  it('a transaction that writes nothing sends in a group of its own; a rider rides the commit and its send', async () => {
    expect((await call('Ledger/b/onlySends')).body).toBe('sent');
    const bare = await invocationOf('Ledger', 'b', 'onlySends');
    const bareGroups = recorded(await events(bare), 'AtomicGroup');
    expect(bareGroups.filter((g) => (g.members as unknown[]).length > 0)).toHaveLength(1);
    expect(await callees(bare)).toHaveLength(1);

    expect((await call('Ledger/c/rides')).body).toBe('rode');
    const rides = await invocationOf('Ledger', 'c', 'rides');
    // The schema's commit and the transaction's: the rider cost no commit of its own.
    expect(recorded(await events(rides), 'AtomicGroup')).toHaveLength(2);
    expect(await entries('c')).toEqual(['row', 'rider']);
    expect(await callees(rides)).toHaveLength(1);
  });

  it('a call that outlives its attempt is answered to the next one, by its idempotency key', async () => {
    const id = await send('Ledger/d/charge');
    await until('the held charge', () => held.has('Payments/d/charge'));
    // Silent with the call outstanding: shut down for inactivity, and suspended.
    await until('the suspension', async () => (await outcomes(id)).includes('suspended'));
    await resolveAwakeable(held.get('Payments/d/charge')!, 'charged');
    expect(await attach(id)).toMatchObject({ status: 200, body: 'charged on attempt 2' });
    expect(await outcomes(id)).toEqual(['suspended', 'returned']);
    // One callee invocation: the second attempt's call reached the first's.
    const made = await callees(id);
    expect(made).toHaveLength(1);
    expect(made[0]!.idempotency_key).toBe(`${id}/charge`);
    const woke = (await causes(id))[1] as { kind: string; woken_by: { kind: string } };
    expect(woke).toMatchObject({ kind: 'wake_up', woken_by: { kind: 'result' } });
  });

  it('a restarted attempt runs the handler again from what is stored', async () => {
    // Attempt 1 waits outside Restate, silent and waiting for nothing: shut
    // down for inactivity, and restarted at once.
    const started = Date.now();
    const answer = await call('Ledger/e/once');
    expect(answer.body).toBe(2);
    expect(Date.now() - started).toBeGreaterThanOrEqual(inactivityMs());
    const id = await invocationOf('Ledger', 'e', 'once');
    expect(await outcomes(id)).toEqual(['restarted', 'returned']);
    expect(await causes(id)).toEqual([{ kind: 'first' }, { kind: 'restart' }]);
    expect(await entries('e')).toEqual(['once']);
  });

  it('a SIGTERM ends the attempt with an unasked shutdown, and Restate restarts it at once', async () => {
    const id = await send('Ledger/f/once');
    await until('attempt 1 waiting outside Restate', () => isWaiting('once/f'));
    const started = Date.now();
    // What `endpoint.ts` does for every attempt it serves on a SIGTERM.
    expect(goAway()).toBe(1);
    expect(await attach(id)).toMatchObject({ status: 200, body: 2 });
    // Not after the inactivity timeout: the shutdown was the SDK's own.
    expect(Date.now() - started).toBeLessThan(inactivityMs());
    expect(await outcomes(id)).toEqual(['restarted', 'returned']);
    open('once/f');
  });

  it('a signal read suspends the invocation, the signal wakes it, and a signal sent by another invocation does too', async () => {
    const id = await send('Ledger/g/approve');
    await until('the suspension', async () => (await outcomes(id)).includes('suspended'));
    await signal(id, 'approval', 'yes');
    expect(await attach(id)).toMatchObject({ status: 200, body: '"yes" on attempt 2' });
    expect(await entries('g')).toEqual(['approval:"yes"']);
    expect((await causes(id))[1]).toEqual({ kind: 'wake_up', woken_by: { kind: 'signal', signal_name: 'approval' } });

    // The same signal, sent by a session object to another invocation.
    const waiting = await send('Ledger/g2/approve');
    expect((await call('Ledger/n/notify', waiting)).body).toBe('notified');
    expect((await attach(waiting)).body).toMatch(/^"shipped" on attempt \d$/);
    const sent = recorded(await events(await invocationOf('Ledger', 'n', 'notify')), 'SendSignal');
    expect(sent.map((s) => [s.invocation_id, s.signal_name])).toEqual([[waiting, 'approval']]);
  });

  it('a signal that carries a failure fails the read, and the invocation with it', async () => {
    const waiting = await send('Ledger/h/approve');
    expect((await call('Ledger/h2/reject', waiting)).body).toBe('rejected');
    const ended = await attach(waiting);
    expect(ended.status).toBe(403);
    expect(ended.text).toContain('rejected');
    expect(await entries('h')).toEqual([]);
  });

  it('a malformed invocation id is a terminal error the handler catches, and the attempt goes on', async () => {
    const other = await send('Ledger/mal-other/approve');
    const answer = await call('Ledger/mal/malformedIds', other);
    expect(answer.status).toBe(200);
    const caught = answer.body as string[];
    expect(caught).toHaveLength(3 * MALFORMED_IDS.length + 1);
    for (const one of caught.slice(0, -1)) expect(one).toMatch(/^400 .*is not an invocation id/);
    expect(caught.at(-1)).toBe('in the transaction');
    // Nothing malformed reached Restate: one attempt, and only the good cancel.
    const id = await invocationOf('Ledger', 'mal', 'malformedIds');
    expect(await outcomes(id)).toEqual(['returned']);
    expect(recorded(await events(id), 'CancelInvocation').map((c) => c.invocation_id)).toEqual([other]);
    expect((await attach(other)).status).toBe(409);
    expect(await entries('mal')).toEqual(['after']);
  });

  it('a send Restate would refuse fails its commit with a TerminalError, and the attempt goes on', async () => {
    for (const withRow of [true, false]) {
      const key = `refused-${withRow}`;
      const answer = await call(`Ledger/${key}/refusedSend`, withRow);
      expect(answer.body).toEqual(['400 the idempotency key is empty']);
      const id = await invocationOf('Ledger', key, 'refusedSend');
      expect(await outcomes(id)).toEqual(['returned']);
      // The commit's group was dropped, its row with it; nothing was sent.
      expect(await callees(id)).toEqual([]);
      expect(await entries(key)).toEqual(['after']);
    }
  });

  it('invocation state carries progress across attempts, apart from the object', async () => {
    const answer = await call('Ledger/j/progress');
    expect(answer.body).toBe('reserved on attempt 2');
    const id = await invocationOf('Ledger', 'j', 'progress');
    expect(await outcomes(id)).toEqual(['restarted', 'returned']);
    // Not the object's: its state has no `step`.
    const objectState = await query<{ key: string }>(
      "SELECT key FROM state WHERE service_name = 'Ledger' AND service_key = 'j'",
    );
    expect(objectState.some((r) => r.key === 'step')).toBe(false);
  });

  it('a cancellation cancels the call under way and fails its await', async () => {
    const id = await send('Ledger/k/held');
    await until('the held call', () => held.has('Payments/k/slow'));
    await admin(id, 'cancel');
    const ended = await attach(id);
    expect(ended.status).toBe(409);
    // The callee was cancelled too, by the id Restate gave it.
    const made = await callees(id);
    expect(made).toHaveLength(1);
    await until('the callee cancelled', async () => (await callees(id))[0]!.status === 'completed');
    expect((await callees(id))[0]!.completion_failure).toMatch(/409|[Cc]ancel/);
  });

  it('a suspended invocation wakes on its cancellation, and the next attempt knows it from the start', async () => {
    const id = await send('Ledger/l/approve');
    await until('the suspension', async () => (await outcomes(id)).includes('suspended'));
    await admin(id, 'cancel');
    expect((await attach(id)).status).toBe(409);
    expect((await causes(id))[1]).toEqual({ kind: 'wake_up', woken_by: { kind: 'cancel' } });
    expect(await entries('l')).toEqual([]);
  });

  it('spans nest what is done inside them; a transaction opens none, and its commit is in the span it runs in', async () => {
    expect((await call('Ledger/m/spans')).body).toBe('42');
    expect(await entries('m')).toEqual(['42', 'outside']);
    const record = await events(await invocationOf('Ledger', 'm', 'spans'));
    const starts = record.filter((e) => e.ty === 'SpanStarted');
    expect(starts.map((s) => s.name)).toEqual(['asking', 'saving']);
    const [asking, saving] = starts.map((s) => s.span_id);
    const calls = recorded(record, 'Call');
    expect(calls.map((c) => [c.name, c.parent_span_id])).toEqual([['Oracle/answer', asking]]);
    // The schema's commit as the session opens, the transaction's in `saving`,
    // and the one in no span: neither of the last two opened a span.
    const groups = recorded(record, 'AtomicGroup');
    expect(groups.map((g) => [g.name, g.parent_span_id ?? null])).toEqual([
      ['commit', null],
      ['commit', saving],
      ['commit', null],
    ]);
    expect(record.filter((e) => e.ty === 'SpanEnded').map((e) => e.span_id)).toEqual([asking, saving]);
  });
});
