// Which errors fail a handler for good, as a TerminalError, and which Restate
// retries: an SQL error would repeat on a retry, so it is terminal while the
// session goes on; a storage error ends the session, and is retried; the
// handler's own errors pass as they are.
import * as restate from '@restatedev/sessions';
import * as internal from '@restatedev/sessions/internal';
import { database } from '@restatedev/sessions/internal';
import { expect, it } from 'vitest';
import { sqlAttempt } from './support.ts';

/** What `promise` rejects with; undefined if it resolves. */
const failure = (promise: Promise<unknown>) =>
  promise.then(
    () => undefined,
    (error: unknown) => error,
  );

it('[S-34] an SQL error of ctx.db is terminal, and the session goes on', async () => {
  const a = sqlAttempt({ map: new Map() });
  await a.end(async () => {
    const error = await failure(a.db.execute('SELECT * FROM missing'));
    expect(error).toBeInstanceOf(restate.TerminalError);
    expect((error as Error).message).toMatch(/missing/);
    expect((error as Error).cause).toBeInstanceOf(Error);
    expect((error as Error).cause).toHaveProperty('name', 'SqlError');
    expect(await a.db.values('SELECT 1')).toEqual([[1]]);
  });
});

it('[S-34] neither the package’s entry nor its internal entry exports SqlError', () => {
  expect('SqlError' in restate).toBe(false);
  expect('SqlError' in internal).toBe(false);
});

it('[S-34] an SQL error whose text names the attempt’s end is an SQL error all the same', async () => {
  const a = sqlAttempt({ map: new Map() });
  await a.end(async () => {
    const error = await failure(a.db.execute('SELECT * FROM "restate-sessions: the attempt is over"'));
    expect(error).toBeInstanceOf(restate.TerminalError);
    expect(await a.db.values('SELECT 1')).toEqual([[1]]);
  });
});

it('[S-34] rows with a column named twice are terminal, in a handler and in a body', async () => {
  const a = sqlAttempt({ map: new Map() });
  const twice = 'SELECT 1 AS id, 2 AS id';
  await a.end(async () => {
    expect(await failure(a.db.query(twice))).toBeInstanceOf(restate.TerminalError);
    expect(await failure(a.db.get(twice))).toBeInstanceOf(restate.TerminalError);
    await a.db.transaction(async (tx) => {
      expect(await failure(tx.query(twice))).toBeInstanceOf(restate.TerminalError);
    });
  });
});

it("[S-34] an SQL error inside a transaction is terminal there, and the body's rethrowing it rolls back", async () => {
  const a = sqlAttempt({ map: new Map() });
  await a.end(async () => {
    await a.db.execute('CREATE TABLE t (n INTEGER)');
    let inside: unknown;
    const error = await failure(
      a.db.transaction(async (tx) => {
        await tx.execute('INSERT INTO t VALUES (1)');
        inside = await failure(tx.execute('INSERT INTO missing VALUES (1)'));
        throw inside;
      }),
    );
    expect(inside).toBeInstanceOf(restate.TerminalError);
    expect(error).toBe(inside);
    expect(await a.db.values('SELECT count(*) FROM t')).toEqual([[0]]);
  });
});

it("[S-34] the body's own error passes as it is, and is retried", async () => {
  const a = sqlAttempt({ map: new Map() });
  const own = new Error('the payment service is down');
  const error = await failure(
    a.end(() =>
      a.db.transaction(async (tx) => {
        await tx.values('SELECT 1');
        throw own;
      }),
    ),
  );
  expect(error).toBe(own);
});

it('[S-34][S-37] a call to ctx.db, or a nested transaction, from inside a body is terminal', async () => {
  const a = sqlAttempt({ map: new Map() });
  await a.end(async () => {
    await a.db.execute('CREATE TABLE t (n INTEGER)');
    const errors = await Promise.all([
      failure(a.db.transaction(() => a.db.values('SELECT 1'))),
      failure(a.db.transaction(() => a.db.transaction(async () => {}))),
    ]);
    for (const error of errors) expect(error).toBeInstanceOf(restate.TerminalError);
    expect(await a.db.values('SELECT 1')).toEqual([[1]]);
  });
});

it('[S-34] a parameter the session cannot bind is terminal', async () => {
  const a = sqlAttempt({ map: new Map() });
  await a.end(async () => {
    const error = await failure(a.db.values('SELECT ?', [new Date() as never]));
    expect(error).toBeInstanceOf(restate.TerminalError);
    expect(await a.db.values('SELECT 1')).toEqual([[1]]);
  });
});

it('statements a body awaits together run in order, and none outlives its rollback', async () => {
  const a = sqlAttempt({ map: new Map() });
  await a.end(async () => {
    await a.db.execute('CREATE TABLE t (n INTEGER)');
    await a.db.transaction((tx) => Promise.all([1, 2, 3].map((n) => tx.execute('INSERT INTO t VALUES (?)', [n]))));
    expect(await a.db.values('SELECT n FROM t ORDER BY rowid')).toEqual([[1], [2], [3]]);
    const error = await failure(
      a.db.transaction((tx) =>
        Promise.all([tx.execute('INSERT INTO missing VALUES (1)'), tx.execute('INSERT INTO t VALUES (4)')]),
      ),
    );
    expect(error).toBeInstanceOf(restate.TerminalError);
    expect(await a.db.values('SELECT count(*) FROM t')).toEqual([[3]]);
  });
});

it('statements a body makes but does not await run before its commit', async () => {
  const a = sqlAttempt({ map: new Map() });
  await a.end(async () => {
    await a.db.execute('CREATE TABLE t (n INTEGER)');
    await a.db.transaction(async (tx) => {
      void tx.execute('INSERT INTO t VALUES (1)');
      void tx.execute('INSERT INTO t VALUES (2)');
    });
    expect(await a.db.values('SELECT n FROM t ORDER BY n')).toEqual([[1], [2]]);
  });
});

it('[S-34] a statement that ends the transaction of a body is terminal, though it ends the session', async () => {
  const a = sqlAttempt({ map: new Map() });
  const error = await failure(a.end(() => a.db.transaction((tx) => tx.execute('COMMIT'))));
  expect(error).toBeInstanceOf(restate.TerminalError);
  expect((error as Error).message).toMatch(/ended the transaction/);
});

it('[S-34][S-35] a transaction the handler left open is terminal: the failed save fails a handler that returned', async () => {
  const a = sqlAttempt({ map: new Map() });
  const error = await failure(a.end(() => a.db.execute('BEGIN')));
  expect(error).toBeInstanceOf(restate.TerminalError);
  expect((error as Error).message).toMatch(/left open/);
});

it('[S-35] the handler’s own error wins over a failed save', async () => {
  const a = sqlAttempt({ map: new Map() });
  const own = new Error('the work failed');
  const error = await failure(
    a.end(async () => {
      await a.db.execute('BEGIN');
      throw own;
    }),
  );
  expect(error).toBe(own);
});

it('[S-35] a failed end of a database from database() fails a handler that returned', async () => {
  const a = sqlAttempt({ map: new Map() });
  const error = await failure(
    a.end(async () => {
      await database(a.db, 'other').execute('BEGIN');
      return 'returned';
    }),
  );
  expect(error).toBeInstanceOf(restate.TerminalError);
  expect((error as Error).message).toMatch(/left open/);
});

it('[S-37] a call of ctx.db from work started before a transaction is not refused inside its body: it waits for the transaction', async () => {
  const a = sqlAttempt({ map: new Map() });
  await a.end(async () => {
    const gate = Promise.withResolvers<void>();
    // Work started before the transaction, which calls ctx.db once the body lets it.
    const work = (async () => {
      await gate.promise;
      return a.db.values('SELECT 1');
    })();
    const first = await a.db.transaction(async (tx) => {
      gate.resolve();
      // Awaiting `work` here would wait forever: it waits for this transaction.
      return Promise.race([
        work.then(
          () => 'answered',
          () => 'refused',
        ),
        tx.queued.then(() => 'queued'),
      ]);
    });
    expect(first).toBe('queued');
    expect(await work).toEqual([[1]]);
  });
});

it('[S-34] a storage error ends the session, and is retried', async () => {
  const fence = { closed: false };
  const a = sqlAttempt({ map: new Map(), fence });
  const error = await failure(
    a.end(async () => {
      await a.db.execute('CREATE TABLE t (n INTEGER)');
      fence.closed = true;
      await a.db.execute('INSERT INTO t VALUES (1)');
    }),
  );
  expect(error).toBeInstanceOf(Error);
  expect(error).not.toBeInstanceOf(restate.TerminalError);
  expect((error as Error).message).toMatch(/fenced/);
});

it('a cancellation that ends a call of ctx.db fails it with the CancelledError', async () => {
  let cancelled = false;
  const onSync = async () => {
    if (cancelled) throw new restate.CancelledError();
  };
  const a = sqlAttempt({ map: new Map(), onSync });
  const error = await failure(
    a.end(async () => {
      await a.db.execute('CREATE TABLE t (n INTEGER)');
      // Restate cancels the invocation while the commit waits for its sync.
      cancelled = true;
      await a.db.execute('INSERT INTO t VALUES (1)');
    }),
  );
  expect(error).toBeInstanceOf(restate.CancelledError);
});
