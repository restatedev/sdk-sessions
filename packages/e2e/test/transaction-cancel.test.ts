// A transaction under a cancellation, against a real Restate server: it
// either resolves, and then its rows are committed and its send went out
// once, or rejects with `CancelledError`, and then it committed nothing and
// sent nothing. And the handler sees one `CancelledError` for the one signal.
// Only the cases a test can provoke deterministically against a server are
// here: the signal while the body awaits a call, while it works outside
// Restate, and carried into the attempt from its start.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import * as restate from '@restatedev/sessions';
import { readSignal } from '@restatedev/sessions/internal';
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
  send,
  serve,
  skip,
  until,
} from './restate.ts';

/** How a step ended: `ok`, or the name of what it threw (`CancelledError` for a cancellation). */
async function said(step: () => Promise<unknown>): Promise<string> {
  try {
    await step();
    return 'ok';
  } catch (error) {
    return error instanceof restate.CancelledError ? 'CancelledError' : (error as Error).name;
  }
}

/** One transaction that reads, inserts `body` and sends `body` to `TxMail/notify`. */
const insertAndSend = (db: restate.SessionContext['db'], body: string) =>
  db.transaction(async (tx) => {
    await tx.get('SELECT count(*) AS n FROM rows');
    await tx.execute('INSERT INTO rows (body) VALUES (?)', [body]);
    tx.send({ service: 'TxMail', key: body, handler: 'notify', input: body });
  });

/** The call each handler makes last. */
const echo = (ctx: restate.SessionContext) => ctx.rpc({ service: 'TxCallee', key: 'a', handler: 'echo', input: 'A' });

/** The first attempt waits for a signal that never comes, so it suspends: a cancel then wakes the next, cancelled from its start. */
const suspendFirst = async (ctx: restate.SessionContext) => {
  if (ctx.request.attempt === 1) await readSignal(ctx, 'never');
};

const store = restate.sessionObject({
  name: 'TxStore',
  schema: ['CREATE TABLE rows (id INTEGER PRIMARY KEY, body TEXT)'],
  handlers: {
    /** A transaction whose body awaits a call; it catches that call's failure if `catches`. */
    bodyCalls: async (ctx: restate.SessionContext, catches: boolean) => {
      let inBody = 'not reached';
      const work = () => ctx.rpc({ service: 'TxSlow', key: ctx.key, handler: 'work', input: 'W' });
      const tx = await said(() =>
        ctx.db.transaction(async (t) => {
          await t.execute("INSERT INTO rows (body) VALUES ('tx')");
          let called = 'ok';
          if (catches) called = await said(work);
          else await work();
          inBody = called;
          t.send({ service: 'TxMail', key: `${ctx.key}-tx`, handler: 'notify', input: 'tx' });
        }),
      );
      const statement = await said(() => ctx.db.execute("INSERT INTO rows (body) VALUES ('after')"));
      return [inBody, tx, statement].join(',');
    },
    /** After a suspended first attempt: two transactions, one after the other, then a statement. */
    two: async (ctx: restate.SessionContext) => {
      await suspendFirst(ctx);
      const first = await said(() => insertAndSend(ctx.db, `${ctx.key}-first`));
      const second = await said(() => insertAndSend(ctx.db, `${ctx.key}-second`));
      const statement = await said(() => ctx.db.execute("INSERT INTO rows (body) VALUES ('after')"));
      return [first, second, statement].join(',');
    },
    /** A transaction whose body writes, works outside Restate (if asked), and throws. */
    throws: async (ctx: restate.SessionContext, work: boolean) => {
      if (!work) await suspendFirst(ctx);
      const tx = await said(() =>
        ctx.db.transaction(async (t) => {
          await t.execute("INSERT INTO rows (body) VALUES ('tx')");
          t.send({ service: 'TxMail', key: `${ctx.key}-tx`, handler: 'notify', input: 'tx' });
          if (work) await gate(`throws/${ctx.key}`);
          await t.get('SELECT count(*) AS n FROM rows');
          throw new Error('the body failed');
        }),
      );
      const statement = await said(() => ctx.db.execute("INSERT INTO rows (body) VALUES ('after')"));
      const echoed = await said(() => echo(ctx));
      return [tx, statement, echoed].join(',');
    },
  },
  views: {
    rows: async (ctx: restate.ViewContext) =>
      (await ctx.db.query<{ body: string }>('SELECT body FROM rows ORDER BY id')).map((r) => r.body),
  },
});

const mail = restate.object({
  name: 'TxMail',
  handlers: { notify: async (_ctx: restate.ObjectContext, what: string) => what },
});
const callee = restate.object({
  name: 'TxCallee',
  handlers: { echo: async (_ctx: restate.ObjectContext, what: string) => what },
});
/** Held by the test: waits on an awakeable registered in `held`. */
const slow = restate.object({
  name: 'TxSlow',
  handlers: {
    work: async (ctx: restate.ObjectContext) => {
      const { id, promise } = ctx.awakeable<string>();
      held.set(`TxSlow/${ctx.key}/work`, id);
      return promise;
    },
  },
});

const rows = async (key: string) => (await call(`TxStore/${key}/rows`)).body;
/** The sends of the invocation `id` to `TxMail`, by key. */
const mailed = async (id: string) =>
  (await callees(id)).filter((c) => c.target.startsWith('TxMail/')).map((c) => c.target);

describe.skipIf(skip)('a transaction under a cancellation either committed or did nothing, and says which', () => {
  let close: () => Promise<void>;
  beforeAll(async () => {
    ({ close } = await serve([store, mail, callee, slow]));
  });
  afterAll(async () => {
    await close?.();
  });

  it('2: the body awaits a call when the signal comes: the call is cancelled, and the transaction rolls back', async () => {
    const id = await send('TxStore/body1/bodyCalls', false);
    await until('the call in the body', () => held.has('TxSlow/body1/work'));
    await admin(id, 'cancel');
    expect(await attach(id)).toMatchObject({ status: 200, body: 'not reached,CancelledError,ok' });
    expect(await rows('body1')).toEqual(['after']);
    expect(await mailed(id)).toEqual([]);
    const work = (await callees(id)).find((c) => c.target.startsWith('TxSlow/'))!;
    await until(
      'the call cancelled',
      async () => (await callees(id)).find((c) => c.id === work.id)!.status === 'completed',
    );
  });

  it('2b: the body catches the cancellation and goes on: the transaction commits, with its send', async () => {
    const id = await send('TxStore/body2/bodyCalls', true);
    await until('the call in the body', () => held.has('TxSlow/body2/work'));
    await admin(id, 'cancel');
    expect(await attach(id)).toMatchObject({ status: 200, body: 'CancelledError,ok,ok' });
    expect(await rows('body2')).toEqual(['tx', 'after']);
    expect(await mailed(id)).toEqual(['TxMail/body2-tx/notify']);
  });

  it('3: a carried cancellation refuses the transaction before it begins; the next one commits', async () => {
    const id = await send('TxStore/carried/two');
    await until('the suspension', async () => (await outcomes(id)).includes('suspended'));
    await admin(id, 'cancel');
    expect(await attach(id)).toMatchObject({ status: 200, body: 'CancelledError,ok,ok' });
    expect(await rows('carried')).toEqual(['carried-second', 'after']);
    expect(await mailed(id)).toEqual(['TxMail/carried-second/notify']);
  });

  it('5: a body that throws, with the signal arriving during it: no row, no send, and one CancelledError after it', async () => {
    const id = await send('TxStore/throws/throws', true);
    await until('the body working outside Restate', () => isWaiting('throws/throws'));
    await admin(id, 'cancel');
    await new Promise((resolve) => setTimeout(resolve, 300));
    open('throws/throws');
    // The body's own error, then the cancellation at the next await.
    expect(await attach(id)).toMatchObject({ status: 200, body: 'Error,CancelledError,ok' });
    expect(await rows('throws')).toEqual([]);
    expect(await mailed(id)).toEqual([]);
  });

  it('5b: a body that throws, with the signal carried into it: refused before it begins, and nothing else fails', async () => {
    const id = await send('TxStore/throws2/throws', false);
    await until('the suspension', async () => (await outcomes(id)).includes('suspended'));
    await admin(id, 'cancel');
    expect(await attach(id)).toMatchObject({ status: 200, body: 'CancelledError,ok,ok' });
    expect(await rows('throws2')).toEqual(['after']);
    expect(await mailed(id)).toEqual([]);
  });
});
