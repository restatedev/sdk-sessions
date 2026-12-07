import * as restate from '@restatedev/sessions';
import { type Cause, Context, Effect, Exit, Layer, Option } from 'effect';
import { Reactivity } from 'effect/reactivity';
import { SqlClient, Statement } from 'effect/sql';
import type { Connection } from 'effect/sql/SqlConnection';
import { SqlError, UnknownError } from 'effect/sql/SqlError';

const InTransaction = Context.Service<SqlClient.TransactionConnection, SqlClient.TransactionConnection.Service>(
  '@restatedev/agents/OpenCodeTransaction',
);

class Rollback extends Error {
  readonly failure: Cause.Cause<unknown>;
  constructor(failure: Cause.Cause<unknown>) {
    super('rollback');
    this.failure = failure;
  }
}

function sqlError(operation: string, cause: unknown): SqlError {
  return new SqlError({
    reason: new UnknownError({ cause, message: cause instanceof Error ? cause.message : String(cause), operation }),
  });
}

const runSql = <A>(fn: () => Promise<A>) => Effect.tryPromise({ try: fn, catch: (e) => sqlError('execute', e) });

function makeConnection(target: restate.DatabaseWriter): Connection {
  const query = (sql: string, params: readonly unknown[] = []) =>
    runSql(() => target.query(sql, params as restate.SqlValue[]));
  const values = (sql: string, params: readonly unknown[] = []) =>
    runSql(() => target.values(sql, params as restate.SqlValue[]));
  const execute: Connection['execute'] = (sql, params, transform) =>
    transform ? Effect.map(query(sql, params), transform) : query(sql, params);
  return {
    execute,
    executeRaw: query,
    executeValues: values,
    executeValuesUnprepared: values,
    executeUnprepared: execute,
    executeStream: () => {
      throw new Error('executeStream is not supported');
    },
  };
}

function runTransaction<A, E, R>(
  db: restate.Database,
  effect: Effect.Effect<A, E, R>,
): Effect.Effect<A, E | SqlError, R> {
  return Effect.withFiber<A, E | SqlError, R>((fiber) => {
    if (Option.isSome(Context.getOption(fiber.context, InTransaction))) {
      return Effect.fail(sqlError('transaction', new Error('nested transactions are not supported')));
    }
    return Effect.callback<A, E | SqlError, R>((resume, signal) => {
      const done = db
        .transaction(async (tx) => {
          const txContext = Context.add(fiber.context, InTransaction, [makeConnection(tx), 0]) as Context.Context<R>;
          const exit = await Effect.runPromiseExit(Effect.provideContext(effect, txContext), { signal });
          if (Exit.isFailure(exit)) throw new Rollback(exit.cause);
          return exit.value;
        })
        .then(
          (value) => resume(Effect.succeed(value)),
          (cause: unknown) =>
            resume(
              cause instanceof Rollback
                ? Effect.failCause(cause.failure as Cause.Cause<E>)
                : Effect.fail(sqlError('transaction', cause)),
            ),
        );
      // Wait for the transaction's rollback to finish before interruption completes.
      return Effect.promise(() => done);
    });
  });
}

export function sqlClientLayer(db: restate.Database): Layer.Layer<SqlClient.SqlClient> {
  const make = Effect.gen(function* () {
    const client = yield* SqlClient.make({
      acquirer: Effect.succeed(makeConnection(db)),
      compiler: Statement.makeCompilerSqlite(),
      driver: 'sqlite-restate',
      spanAttributes: [['db.system.name', 'sqlite']],
      transactionService: InTransaction,
    });
    return Object.assign(client, {
      withTransaction: <A, E, R>(effect: Effect.Effect<A, E, R>) => runTransaction(db, effect),
      transactionStatements: false,
    });
  });
  return Layer.effect(SqlClient.SqlClient, make).pipe(Layer.provide(Reactivity.layer));
}

/** Walk Effect / SqlError wrappers so deterministic database `TerminalError`s keep their kind. */
export function unwrapTerminal(error: unknown): restate.TerminalError | undefined {
  const seen = new Set<object>();
  const queue: unknown[] = [error];
  const enqueue = (value: unknown) => {
    if (typeof value === 'object' && value !== null) queue.push(value);
  };
  while (queue.length > 0 && seen.size < 256) {
    const at = queue.shift();
    if (typeof at !== 'object' || at === null || seen.has(at)) continue;
    seen.add(at);
    if (at instanceof restate.TerminalError) return at;
    for (const sym of Object.getOwnPropertySymbols(at)) enqueue((at as Record<symbol, unknown>)[sym]);
    const rec = at as Record<string, unknown>;
    if (Array.isArray(rec.reasons)) for (const r of rec.reasons) enqueue(r);
    if (Array.isArray(rec.errors)) for (const e of rec.errors) enqueue(e);
    enqueue(rec.cause);
    enqueue(rec.reason);
    enqueue(rec.error);
    enqueue(rec.defect);
  }
  return undefined;
}
