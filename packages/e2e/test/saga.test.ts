// A saga written as a session object, against a real Restate server: its
// progress lives in `ctx.db`, every attempt resumes from what is stored, and a
// cancellation or a terminal failure compensates the steps that may have
// happened, in reverse, with idempotency keys of their own. The calls it made
// are read from Restate (`sys_invocation`).
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import * as restate from '@restatedev/sessions';
import { CancelledError, TerminalError } from '@restatedev/restate-sdk';
import {
  admin,
  attach,
  call,
  callees,
  gate,
  held,
  isWaiting,
  open,
  outcomes,
  resolveAwakeable,
  send,
  serve,
  skip,
  until,
} from './restate.ts';

/** An order's row: how far the saga got, and, once it compensates, what it undoes. */
interface Order {
  status: 'started' | 'reserved' | 'charged' | 'compensating' | 'compensated';
  undo: string | null;
}

/** Each step, and the call that undoes it. */
const UNDO: Record<string, { service: string; handler: string }> = {
  reserve: { service: 'SagaInventory', handler: 'release' },
  charge: { service: 'SagaPayments', handler: 'refund' },
};

/** The steps that may have happened by `status`, last first. */
const HAPPENED: Record<string, string[]> = {
  started: ['reserve'],
  reserved: ['charge', 'reserve'],
  charged: ['charge', 'reserve'],
};

/** What `place` caught, by class, on each attempt, by order. */
const caught = new Map<string, string[]>();

const orders = restate.sessionObject({
  name: 'Orders',
  schema: ['CREATE TABLE orders (id TEXT PRIMARY KEY, status TEXT NOT NULL, undo TEXT)'],
  handlers: {
    place: async (ctx: restate.SessionContext) => {
      const id = ctx.key;
      // The same on every attempt: a repeated call reaches the invocation the
      // first attempt started.
      const callStep = (service: string, handler: string, step: string) =>
        ctx.rpc({ service, key: id, handler, input: id, idempotencyKey: `${ctx.request.id}/${step}` });
      const read = () => ctx.db.get<Order>('SELECT status, undo FROM orders WHERE id = ?', [id]);
      const record = (status: Order['status']) =>
        ctx.db.execute('UPDATE orders SET status = ? WHERE id = ?', [status, id]);
      /** A step whose call failed terminally did not happen, and has nothing to undo. */
      let didNotHappen: string | undefined;
      const step = async (name: string, service: string, handler: string) => {
        try {
          await callStep(service, handler, name);
        } catch (error) {
          if (error instanceof TerminalError && !(error instanceof CancelledError)) didNotHappen = name;
          throw error;
        }
      };
      /** Undo, from what is stored: a retry that finds the saga compensating goes on with the same list. */
      const compensate = async () => {
        const order = await read();
        if (order === undefined || order.status === 'compensated') return;
        let undo = order.undo ?? '';
        if (order.status !== 'compensating') {
          undo = HAPPENED[order.status]!.filter((s) => s !== didNotHappen).join(',');
          await ctx.db.execute("UPDATE orders SET status = 'compensating', undo = ? WHERE id = ?", [undo, id]);
        }
        for (const s of undo.split(',').filter(Boolean))
          await callStep(UNDO[s]!.service, UNDO[s]!.handler, `undo-${s}`);
        await record('compensated');
      };

      try {
        let order = await read();
        if (order === undefined) {
          await ctx.db.transaction((tx) => tx.execute("INSERT INTO orders (id, status) VALUES (?, 'started')", [id]));
          order = { status: 'started', undo: null };
        }
        if (order.status === 'compensating' || order.status === 'compensated') {
          throw new TerminalError(`order ${id} was cancelled`);
        }
        if (order.status === 'started') {
          await step('reserve', 'SagaInventory', 'reserve');
          // Work outside Restate between the steps; a test holds it there.
          if (id.startsWith('work-')) await gate(`work/${id}`);
          await record('reserved');
          order.status = 'reserved';
        }
        if (order.status === 'reserved') {
          await step('charge', 'SagaPayments', 'charge');
          await record('charged');
        }
        return 'charged';
      } catch (error) {
        const seen = caught.get(id) ?? [];
        seen.push(error instanceof CancelledError ? 'CancelledError' : (error as Error).name);
        caught.set(id, seen);
        // A cancellation is a TerminalError; the attempt's end (a shutdown) is
        // not, and the next attempt resumes: nothing to compensate.
        if (!(error instanceof TerminalError)) throw error;
        await compensate();
        throw error;
      }
    },
  },
  views: {
    status: async (ctx: restate.ViewContext) =>
      (await ctx.db.get<Order>('SELECT status, undo FROM orders WHERE id = ?', [ctx.key])) ?? null,
  },
});

/** The steps the test holds: each waits on an awakeable registered in `held` until resolved. */
const holding = new Set<string>();

/** A step of a callee: held if the test says so, declined for an order whose key starts with `decline`. */
const stepOf = (service: string, handler: string) => async (ctx: restate.ObjectContext) => {
  const name = `${service}/${ctx.key}/${handler}`;
  if (handler === 'charge' && ctx.key.startsWith('decline')) {
    throw new TerminalError('declined', { errorCode: 402 });
  }
  if (holding.has(name)) {
    const { id, promise } = ctx.awakeable<string>();
    held.set(name, id);
    await promise;
  }
  return 'done';
};

const inventory = restate.object({
  name: 'SagaInventory',
  handlers: { reserve: stepOf('SagaInventory', 'reserve'), release: stepOf('SagaInventory', 'release') },
});
const payments = restate.object({
  name: 'SagaPayments',
  handlers: { charge: stepOf('SagaPayments', 'charge'), refund: stepOf('SagaPayments', 'refund') },
});

/** The calls the saga invocation `id` made, as target and idempotency key. */
const made = async (id: string) =>
  (await callees(id)).map((c) => `${c.target} ${c.idempotency_key?.replace(id, 'inv') ?? ''}`);

const stored = async (key: string) => (await call(`Orders/${key}/status`)).body;

/** Starts `place` on `key`, the steps in `hold` held. */
async function placing(key: string, hold: string[] = []): Promise<string> {
  for (const h of hold) holding.add(h.replace('*', key));
  return send(`Orders/${key}/place`);
}

const heldStep = (name: string) => until(`the held step ${name}`, () => held.has(name));

describe.skipIf(skip)('a saga in a session object, against a Restate server', () => {
  let close: () => Promise<void>;
  beforeAll(async () => {
    ({ close } = await serve([orders, inventory, payments]));
  });
  afterAll(async () => {
    await close?.();
  });

  it('a: without a cancellation, reserves and charges once each, and ends charged', async () => {
    const id = await placing('sa');
    expect(await attach(id)).toMatchObject({ status: 200, body: 'charged' });
    expect(await made(id)).toEqual(['SagaInventory/sa/reserve inv/reserve', 'SagaPayments/sa/charge inv/charge']);
    expect(await stored('sa')).toEqual({ status: 'charged', undo: null });
    expect(await outcomes(id)).toEqual(['returned']);
  });

  it('b: cancelled while reserve is pending: reserve is cancelled, released, and the invocation ends cancelled', async () => {
    const id = await placing('sb', ['SagaInventory/*/reserve']);
    await heldStep('SagaInventory/sb/reserve');
    await admin(id, 'cancel');
    expect((await attach(id)).status).toBe(409);
    expect(await made(id)).toEqual([
      'SagaInventory/sb/reserve inv/reserve',
      'SagaInventory/sb/release inv/undo-reserve',
    ]);
    // The cancel reached the reserve call's invocation.
    await until('reserve cancelled', async () => (await callees(id))[0]!.status === 'completed');
    expect((await callees(id))[0]!.completion_failure).toMatch(/409|[Cc]ancel/);
    expect(await stored('sb')).toEqual({ status: 'compensated', undo: 'reserve' });
    expect(caught.get('sb')).toEqual(['CancelledError']);
  });

  it('c: cancelled while charge is pending: refunds, then releases', async () => {
    const id = await placing('sc', ['SagaPayments/*/charge']);
    await heldStep('SagaPayments/sc/charge');
    await admin(id, 'cancel');
    expect((await attach(id)).status).toBe(409);
    expect(await made(id)).toEqual([
      'SagaInventory/sc/reserve inv/reserve',
      'SagaPayments/sc/charge inv/charge',
      'SagaPayments/sc/refund inv/undo-charge',
      'SagaInventory/sc/release inv/undo-reserve',
    ]);
    expect(await stored('sc')).toEqual({ status: 'compensated', undo: 'charge,reserve' });
  });

  it('e: cancelled while working outside Restate: the next ctx.db call is refused, and it compensates from `started`', async () => {
    const id = await placing('work-se');
    await until('the work between the steps', () => isWaiting('work/work-se'));
    await admin(id, 'cancel');
    // Well inside the inactivity timeout: the attempt takes the signal in; nothing waits for it.
    await new Promise((resolve) => setTimeout(resolve, 300));
    open('work/work-se');
    expect((await attach(id)).status).toBe(409);
    expect(caught.get('work-se')).toEqual(['CancelledError']);
    // The refused `reserved` wrote nothing: compensated from `started`.
    expect(await made(id)).toEqual([
      'SagaInventory/work-se/reserve inv/reserve',
      'SagaInventory/work-se/release inv/undo-reserve',
    ]);
    expect(await stored('work-se')).toEqual({ status: 'compensated', undo: 'reserve' });
    expect(await outcomes(id)).toEqual(['returned']);
  });

  it('f: suspended in the middle of compensating: the next attempt, cancelled from its start, finishes it with the same keys', async () => {
    const id = await placing('sf', ['SagaInventory/*/reserve', 'SagaInventory/*/release']);
    await heldStep('SagaInventory/sf/reserve');
    await admin(id, 'cancel');
    await heldStep('SagaInventory/sf/release');
    // `compensating` was committed before `release` was called; the attempt
    // waits on it, silent, and suspends.
    await until('the suspension', async () => (await outcomes(id)).includes('suspended'));
    expect(await stored('sf')).toEqual({ status: 'compensating', undo: 'reserve' });
    await resolveAwakeable(held.get('SagaInventory/sf/release')!, 'done');
    expect((await attach(id)).status).toBe(409);
    expect(await outcomes(id)).toEqual(['suspended', 'returned']);
    // One release: the second attempt's call reached the first's, by its key.
    expect(await made(id)).toEqual([
      'SagaInventory/sf/reserve inv/reserve',
      'SagaInventory/sf/release inv/undo-reserve',
    ]);
    expect(await stored('sf')).toEqual({ status: 'compensated', undo: 'reserve' });
    // The first attempt caught the cancellation; the second's first await got it again, carried.
    expect(caught.get('sf')).toEqual(['CancelledError', 'CancelledError']);
  });

  it('g: a step that fails terminally: only the step before it is undone, and the invocation ends with that failure', async () => {
    const id = await placing('decline-g');
    const ended = await attach(id);
    expect(ended.status).toBe(402);
    expect(ended.text).toContain('declined');
    expect(await made(id)).toEqual([
      'SagaInventory/decline-g/reserve inv/reserve',
      'SagaPayments/decline-g/charge inv/charge',
      'SagaInventory/decline-g/release inv/undo-reserve',
    ]);
    expect(await stored('decline-g')).toEqual({ status: 'compensated', undo: 'reserve' });
  });

  it('h: shut down while reserve is outstanding: no compensation, and the next attempt resumes with the same key', async () => {
    const id = await placing('sh', ['SagaInventory/*/reserve']);
    await heldStep('SagaInventory/sh/reserve');
    await until('the suspension', async () => (await outcomes(id)).includes('suspended'));
    // The await failed with the attempt's end, which is no TerminalError.
    expect(caught.get('sh')).toEqual(['AttemptShutDown']);
    expect(await stored('sh')).toEqual({ status: 'started', undo: null });
    await resolveAwakeable(held.get('SagaInventory/sh/reserve')!, 'done');
    expect(await attach(id)).toMatchObject({ status: 200, body: 'charged' });
    expect(await made(id)).toEqual(['SagaInventory/sh/reserve inv/reserve', 'SagaPayments/sh/charge inv/charge']);
    expect(await stored('sh')).toEqual({ status: 'charged', undo: null });
  });
});
