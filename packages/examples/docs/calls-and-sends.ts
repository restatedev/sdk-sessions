/**
 * docs/sessions/calls-and-sends.md: an order per key that reserves stock
 * (a call), schedules its own expiry with its commit (`tx.send`), and releases
 * the stock when it expires (`ctx.send`).
 *
 *   node docs/calls-and-sends.ts
 */
import * as restate from '@restatedev/sessions';

const stock = restate.sessionObject({
  name: 'stock',
  schema: ['CREATE TABLE reserved (order_id TEXT PRIMARY KEY, qty INTEGER NOT NULL)'],
  handlers: {
    reserve: async (ctx, { order, qty }: { order: string; qty: number }) => {
      await ctx.db.execute('INSERT OR IGNORE INTO reserved (order_id, qty) VALUES (?, ?)', [order, qty]);
      return true;
    },
    release: async (ctx, order: string) => {
      await ctx.db.execute('DELETE FROM reserved WHERE order_id = ?', [order]);
    },
  },
});

const audit = restate.service({
  name: 'audit',
  handlers: {
    record: async (_ctx: restate.Context, line: string) => {
      console.log(line);
    },
  },
});

interface Order {
  sku: string;
  qty: number;
}

// #region place
async function place(ctx: restate.SessionContext, { sku, qty }: Order) {
  // A typed client. An object takes its key; the options apply to every call the client makes.
  const options = { idempotencyKey: `${ctx.request.id}:reserve` };
  const reserved = await ctx.rpc(stock, sku, options).reserve({ order: ctx.key, qty });
  if (!reserved) throw new restate.TerminalError(`no ${sku} left`);
  await ctx.db.transaction(async (tx) => {
    // A retry finds the order committed, with its send: it sends nothing more.
    if (await tx.get('SELECT 1 FROM orders WHERE id = ?', [ctx.request.id])) return;
    await tx.execute('INSERT INTO orders (id, sku, qty) VALUES (?, ?, ?)', [ctx.request.id, sku, qty]);
    // Made once this transaction commits, and never if it rolls back.
    tx.send(orders, ctx.key, { delay: { minutes: 30 } }).expire();
  });
  return 'placed';
}
// #endregion

// #region expire
async function expire(ctx: restate.SessionContext) {
  const order = await ctx.db.get<{ sku: string }>('SELECT sku FROM orders');
  if (order === undefined) return;
  // A one-way message, made at once. With its key, Restate drops the repeat a retry makes.
  ctx.send(stock, order.sku, { idempotencyKey: `${ctx.request.id}:release` }).release(ctx.key);
  // A target known only at run time: untyped, and JSON unless you pass serdes.
  ctx.send({ service: 'audit', handler: 'record', input: `expired ${ctx.key}` });
}
// #endregion

const orders = restate.sessionObject({
  name: 'orders',
  schema: ['CREATE TABLE orders (id TEXT PRIMARY KEY, sku TEXT NOT NULL, qty INTEGER NOT NULL)'],
  handlers: { place, expire },
});

await restate.serve(orders, stock, audit);
