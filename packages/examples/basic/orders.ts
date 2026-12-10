/**
 * Orders as a session object, the program behind the pictures of Restate's UI
 * in the repository's README. Each step of `place` runs in a span: it records
 * the order, reserves stock by calling another session object, charges a card
 * in `ctx.working`, books a courier through a service that waits on a durable
 * timer, and commits the payment with a send that ships the order later.
 *
 *   node basic/orders.ts
 *   # Restate, in another terminal, from its image: docs/start/first-session.md, "Run it"
 *   npx @restatedev/restate -y deployments register http://host.docker.internal:9080
 *   curl localhost:8080/orders/alice/place --json '{"sku": "kettle", "qty": 1}'   # "paid"
 *   curl localhost:8080/orders/alice/list         # the order, paid; shipped 30 seconds later
 *
 * To see a retry, start it with FLAKY set to the keys whose payments should
 * fail. For those keys, the first payment request of an order fails, and the
 * second one hangs: stop the process while it hangs (Ctrl-C) and start it
 * again. The third attempt finds the order recorded and the stock reserved,
 * and returns:
 *
 *   FLAKY=bob node basic/orders.ts
 *   curl localhost:8080/orders/bob/place --json '{"sku": "kettle", "qty": 1}'
 */
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import * as restate from '@restatedev/sessions';

const stock = restate.sessionObject({
  name: 'stock',
  schema: ['CREATE TABLE reserved (order_id TEXT PRIMARY KEY, qty INTEGER NOT NULL)'],
  handlers: {
    reserve: async (ctx, { order, qty }: { order: string; qty: number }) => {
      await ctx.db.execute('INSERT OR IGNORE INTO reserved (order_id, qty) VALUES (?, ?)', [order, qty]);
      return true;
    },
  },
});

// A plain Restate service: its wait is a durable timer, journaled by Restate.
const courier = restate.service({
  name: 'courier',
  handlers: {
    book: async (ctx: restate.Context, order: string) => {
      await ctx.sleep({ seconds: 2 });
      return `pickup for ${order}`;
    },
  },
});

/**
 * A stand-in for a payment provider, keyed by the order id as a real one is: the same order gets the same charge.
 * A request takes 1.5 seconds. For the keys in FLAKY, an order's first request fails after a second and its second
 * one hangs. It counts an order's requests in a file, so the count survives a restart of the process.
 */
async function chargeCard(key: string, order: string): Promise<string> {
  const file = join(tmpdir(), `charge-${order}`);
  const n = (existsSync(file) ? Number(readFileSync(file, 'utf8')) : 0) + 1;
  writeFileSync(file, String(n));
  const flaky = (process.env.FLAKY ?? '').split(',').includes(key);
  if (flaky && n === 1) {
    await sleep(1000);
    throw new Error('payment provider unavailable');
  }
  await sleep(flaky && n === 2 ? 120_000 : 1500);
  return `ch_${order.slice(-6)}`;
}

interface Order {
  sku: string;
  qty: number;
}

// #region place
async function place(ctx: restate.SessionContext, { sku, qty }: Order) {
  // The same on every attempt of this invocation: the order's id.
  const id = ctx.request.id;
  await ctx.span('record', () =>
    ctx.db.execute("INSERT OR IGNORE INTO orders (id, sku, qty, status) VALUES (?, ?, ?, 'placed')", [id, sku, qty]),
  );
  // A retry makes the call again; with this key, it gets the first call's result.
  const reserved = await ctx.span('reserve', () =>
    ctx.rpc(stock, sku, { idempotencyKey: `${id}:reserve` }).reserve({ order: id, qty }),
  );
  if (!reserved) throw new restate.TerminalError(`no ${sku} left`);
  // Kept alive while the provider answers, however long that takes.
  const charge = await ctx.span('charge', () => ctx.working(() => chargeCard(ctx.key, id)));
  const pickup = await ctx.span('courier', () => ctx.rpc(courier, { idempotencyKey: `${id}:courier` }).book(id));
  await ctx.span('confirm', () =>
    ctx.db.transaction(async (tx) => {
      // A retry finds the order paid, with its send: it sends nothing more.
      const order = await tx.get<{ status: string }>('SELECT status FROM orders WHERE id = ?', [id]);
      if (order?.status !== 'placed') return;
      await tx.execute("UPDATE orders SET status = 'paid', charge = ?, pickup = ? WHERE id = ?", [charge, pickup, id]);
      // Made once this transaction commits.
      tx.send(orders, ctx.key, { delay: { seconds: 30 } }).ship(id);
    }),
  );
  return 'paid';
}
// #endregion

async function ship(ctx: restate.SessionContext, id: string) {
  await ctx.db.execute("UPDATE orders SET status = 'shipped' WHERE id = ?", [id]);
}

const orders = restate.sessionObject({
  name: 'orders',
  schema: [
    'CREATE TABLE orders (id TEXT PRIMARY KEY, sku TEXT NOT NULL, qty INTEGER NOT NULL, status TEXT NOT NULL, charge TEXT, pickup TEXT)',
  ],
  handlers: { place, ship },
  views: {
    list: async (ctx) => ctx.db.query('SELECT sku, qty, status, charge, pickup FROM orders ORDER BY rowid'),
  },
});

await restate.serve(orders, stock, courier);
