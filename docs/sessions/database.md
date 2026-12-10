# The database

`ctx.db` is the database of one key of a session object: SQLite-compatible SQL, stored in Restate with the object's
state. This page shows how to read it, write it, group writes in a transaction and change its tables, and what is
durable when.

## Example

An inventory per key. The schema creates the tables:

<!-- from: packages/examples/docs/database.ts#schema -->

```ts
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
```

A handler writes with `execute`. Outside a transaction, each statement commits on its own:

<!-- from: packages/examples/docs/database.ts#execute -->

```ts
async function rename(ctx: restate.SessionContext, { sku, name }: { sku: string; name: string }) {
  // One statement outside a transaction is a commit of its own.
  await ctx.db.execute('UPDATE items SET name = ? WHERE sku = ?', [name, sku]);
}
```

A transaction commits its body's statements together when the body resolves, and rolls them back when it rejects:

<!-- from: packages/examples/docs/database.ts#transaction -->

```ts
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
```

Handlers and views read with `query`, `get` and `values`:

<!-- from: packages/examples/docs/database.ts#queries -->

```ts
async function report(ctx: restate.ViewContext) {
  // Rows as objects, by column name. `T` describes a row; nothing checks it.
  const items = await ctx.db.query<{ sku: string; qty: number }>('SELECT sku, qty FROM items ORDER BY sku');
  // The first row, or undefined. An expression needs AS to name its column.
  const total = await ctx.db.get<{ total: number }>('SELECT coalesce(sum(qty), 0) AS total FROM items');
  // Rows as arrays, in column order.
  const moves = await ctx.db.values('SELECT id, qty FROM moves');
  return { items, total: total?.total ?? 0, moves: moves.length };
}
```

<!-- from: packages/examples/docs/database.ts#object -->

```ts
const inventory = restate.sessionObject({
  name: 'inventory',
  schema,
  handlers: { move, rename },
  views: { report },
});
```

| Call                     | In                         | Returns                                             |
| ------------------------ | -------------------------- | --------------------------------------------------- |
| `query<T>(sql, params?)` | handler, view, transaction | the rows, as objects by column name                 |
| `get<T>(sql, params?)`   | handler, view, transaction | the first row, or `undefined`                       |
| `values(sql, params?)`   | handler, view, transaction | the rows, as arrays in column order                 |
| `execute(sql, params?)`  | handler, transaction       | nothing; outside a transaction, a commit of its own |
| `transaction(body)`      | handler                    | what `body(tx)` returns, once its statements commit |

Bind values with `?` parameters rather than building SQL text from them.

## What is durable when

- A commit is durable once its promise resolves: a statement's outside a transaction, `transaction()`'s for its body.
  Every later attempt and invocation finds it.
- Each commit waits for Restate to acknowledge its write: one round trip. A transaction makes a group of writes one
  commit.
- In Restate's UI each commit is an action `commit` of its attempt. An attempt that applies schema steps (on a key's
  first invocation, or after a step was added) shows one commit more: the steps', made as it opens the database, under
  no span. A statement's commit, and a transaction's, is nested under the `ctx.span` it was called in, if any.
- A crash between two commits keeps the first. Statements that must succeed or fail together belong in one
  transaction.
- An error does not undo a commit, whether or not Restate retries it. The next attempt runs the handler from its first
  line against what was committed ([retries](retries.md)).
- That an acknowledged write survives rests on Restate (assumptions A-10 and A-42 below).

## Order and transactions

- `ctx.db` runs its calls one at a time, in the order you make them, also when you await them together with
  `Promise.all`.
- A transaction holds `ctx.db` until it ends. Inside its body, use `tx`: a call to `ctx.db` from the body is refused
  with an SQL error. `tx` is invalid once the body settles.
- The body's `tx` calls run in call order before the commit, even one the body does not await.
- Known limit: a `ctx.db` call made by work that started before the transaction, which the body then awaits, is not
  refused. The two wait for each other forever. Await earlier database calls before the transaction starts.
- Keep a transaction's body short. A call to another service or a model request inside it holds `ctx.db` while it
  waits, and its effect stays if the transaction then rolls back. Make the call before the transaction, and record its
  result in it.

## Errors

- An SQL error (SQL the engine rejects, a parameter it cannot bind, a call `ctx.db` refuses) rejects with a
  `TerminalError`: Restate does not retry it, since a retry would fail the same way. Its `cause` is the SQL error.
- A rejected statement undoes only itself. A transaction body that catches the error can go on; one that rethrows rolls
  back.
- A `COMMIT` statement inside a body is an SQL error, and closes `ctx.db`. A transaction left open (an `execute('BEGIN')`
  with no end) fails the handler with an SQL error when it returns.
- Known limit: the package does not export the SQL error's class. Tell it apart by `cause.name === 'SqlError'`.
- Two columns with the same name in one `query` or `get` row are an SQL error: alias one with `AS`, or use `values`.
- A storage error rejects unchanged, and Restate retries the attempt.
- Once the attempt has ended (a suspension, a shutdown), a database call rejects with the attempt's end and reaches
  nothing ([long work](long-work.md#what-suspends)).

## Values

| SQL     | JavaScript                                                       |
| ------- | ---------------------------------------------------------------- |
| NULL    | `null` (`undefined` as a parameter)                              |
| INTEGER | `number`, or `bigint` beyond 2^53; a boolean parameter is 0 or 1 |
| REAL    | `number` (a non-integral parameter)                              |
| TEXT    | `string`                                                         |
| BLOB    | `Buffer` (any `Uint8Array` as a parameter)                       |

A handler's result is JSON by default, which has no `bigint` and writes a `Buffer` as an object of bytes: convert them
before returning them.

## The schema

- `schema` lists the steps that make each key's database, in order. A step is an SQL statement, or an async function
  that gets the transaction.
- An exclusive attempt applies the steps the key's database lacks when it opens the database, in one transaction. The
  database records how many steps it has, in the same commit.
- To change the tables, append a step. Never edit or remove a step that may have run: keys that ran it do not run it
  again.
- A view applies missing steps only in its own session, which stores nothing. A key never written reads as empty
  tables.
- `@restatedev/agents` keeps pi's tables in the same database, named `restate_pi_…`,
  and LangGraph's checkpoints in tables named `langgraph_…`. Give yours other
  names.

## A database beside `ctx.db`

`database(ctx.db, name)`, from `@restatedev/sessions/internal`, opens another database of the same key, for a library
that keeps its tables apart from yours (`@restatedev/agents` keeps OpenCode's in one named `opencode`).

- It is stored in the same key's state, and its handler is the key's: one writer at a time, as for `ctx.db`.
- Its name matches `^[\w.-]{1,64}$`. It opens on its first call, applies no `schema`, and its transactions have no
  `send`.
- It is saved before `ctx.db` when the handler settles.

## Exactly

- [S-2](../semantics.md#attempts): what an attempt finds is the database as committed.
- [S-7](../semantics.md#attempts): an exclusive attempt opens the database as it starts; a view on its first call.
- [S-5](../semantics.md#attempts): a view's database is read-only, and its schema steps are never stored.
- [S-34](../semantics.md#how-an-attempt-ends): SQL errors are `TerminalError`s; storage errors are retried;
  `SqlError` is not exported (a known limit).
- [S-35](../semantics.md#how-an-attempt-ends): after the function settles, the database is saved; a failed save fails a
  handler that returned.
- [S-37](../semantics.md#how-an-attempt-ends): calls run one at a time; the deadlock it leaves is a known limit.
- [A-10](../semantics.md#restate), [A-11](../semantics.md#restate): Restate acknowledges a write only after what came
  before it is stored, and stores it in order.
- [A-42](../semantics.md#further-framework-and-storage-assumptions): state a read returns is durable.
- [Known limits](../semantics.md#7-known-limits-and-open-decisions): the S-34 and S-37 rows.
