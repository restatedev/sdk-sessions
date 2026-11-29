/**
 * docs/sessions/database.md: an inventory per key, with queries, a
 * transaction and a schema that grew.
 *
 *   node docs/database.ts
 */
import * as restate from '@restatedev/sessions';

// #region schema
const schema: restate.Step[] = [
  'CREATE TABLE items (sku TEXT PRIMARY KEY, qty INTEGER NOT NULL)',
  'CREATE TABLE moves (id TEXT PRIMARY KEY, sku TEXT NOT NULL, qty INTEGER NOT NULL)',
  // Added later: runs once on each key's database, the next time it opens.
  'ALTER TABLE items ADD COLUMN name TEXT',
  // A step can be a function of the transaction, to move data.
  async (tx) => {
    await tx.execute('UPDATE items SET name = sku WHERE name IS NULL');
  },
];
// #endregion

// #region execute
async function rename(ctx: restate.SessionContext, { sku, name }: { sku: string; name: string }) {
  // One statement outside a transaction is a commit of its own.
  await ctx.db.execute('UPDATE items SET name = ? WHERE sku = ?', [name, sku]);
}
// #endregion

interface Move {
  id: string;
  sku: string;
  qty: number;
}

// #region transaction
async function move(ctx: restate.SessionContext, { id, sku, qty }: Move) {
  return ctx.db.transaction(async (tx) => {
    if (await tx.get('SELECT 1 FROM moves WHERE id = ?', [id])) return 'already done';
    await tx.execute('INSERT INTO moves (id, sku, qty) VALUES (?, ?, ?)', [id, sku, qty]);
    await tx.execute('INSERT OR IGNORE INTO items (sku, qty) VALUES (?, 0)', [sku]);
    await tx.execute('UPDATE items SET qty = qty + ? WHERE sku = ?', [qty, sku]);
    const item = await tx.get<{ qty: number }>('SELECT qty FROM items WHERE sku = ?', [sku]);
    // Throwing rolls back the three writes above.
    if ((item?.qty ?? 0) < 0) throw new restate.TerminalError(`not enough ${sku}`);
    return 'moved';
  });
}
// #endregion

// #region queries
async function report(ctx: restate.ViewContext) {
  // Rows as objects, by column name. `T` describes a row; nothing checks it.
  const items = await ctx.db.query<{ sku: string; qty: number }>('SELECT sku, qty FROM items ORDER BY sku');
  // The first row, or undefined. An expression needs AS to name its column.
  const total = await ctx.db.get<{ total: number }>('SELECT coalesce(sum(qty), 0) AS total FROM items');
  // Rows as arrays, in column order.
  const moves = await ctx.db.values('SELECT id, qty FROM moves');
  return { items, total: total?.total ?? 0, moves: moves.length };
}
// #endregion

// #region object
const inventory = restate.sessionObject({
  name: 'inventory',
  schema,
  handlers: { move, rename },
  views: { report },
});
// #endregion

await restate.serve(inventory);
