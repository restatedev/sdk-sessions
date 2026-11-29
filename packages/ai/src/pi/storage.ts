// pi-durable storage in the key's database: `SqlKvDatabase` is chord's
// `SqliteDatabase` facade over a database session (`ctx.db`). The session runs
// operations one at a time, as the facade requires, and a statement outside a
// transaction is its own transaction.
//
// By default each pi commit is one session transaction, one commit to Restate.
// A retry finds exactly the commits that completed, and pi resumes from them.
//
// With `commits: 'effects'`, the pi commits between two effects (a model
// request, a tool call) share one session transaction that is held open, each
// a savepoint in it. A batch that fails to commit loses commits pi was told
// were done, so the attempt must fail (`failed`), and the retry finds the state
// from before the batch.
//
// pi-durable's tables and indexes are prefixed `restate_pi_`, apart from yours.
import { AsyncLocalStorage } from 'node:async_hooks';
import type { DatabaseWriter, Database, Transaction } from '@restatedev/sessions';
import { deferSql, undeferSql } from '@restatedev/sessions/internal';
import {
  SqliteStorage,
  type SqliteDatabase,
  type SqliteExecutor,
  type SqliteValue,
} from '@earendil-works/pi-durable/storage/sqlite';

const PREFIX = 'restate_pi_';

class Executor implements SqliteExecutor {
  readonly db: DatabaseWriter;
  constructor(db: DatabaseWriter) {
    this.db = db;
  }
  async exec(sql: string) {
    await this.db.execute(sql);
  }
  async run(sql: string, ...params: SqliteValue[]) {
    await this.db.execute(sql, params);
  }
  /** `run`, resolving with SQLite's `changes()`, read next on the same connection. */
  async runCounted(sql: string, ...params: SqliteValue[]): Promise<number> {
    await this.db.execute(sql, params);
    return (await this.db.get<{ n: number }>('SELECT changes() AS n'))!.n;
  }
  async get<T extends object>(sql: string, ...params: SqliteValue[]): Promise<T | undefined> {
    return this.db.get<T>(sql, params);
  }
  async all<T extends object>(sql: string, ...params: SqliteValue[]): Promise<T[]> {
    return this.db.query<T>(sql, params);
  }
}

const SAVEPOINT = 'SAVEPOINT restate_pi';
const RELEASE = 'RELEASE restate_pi';

/** How pi's commits are written: each on its own, or batched between effects. */
export type Commits = 'effects' | 'each';

export interface SqlKvOptions {
  /** Default `'each'`: every pi commit is its own session transaction. */
  commits?: Commits;
  /**
   * Called once when a batch fails to commit: its commits were reported to pi
   * as done and are lost, so the attempt must fail. Later calls reject too.
   */
  failed?: (error: unknown) => void;
}

interface Batch {
  readonly tx: Transaction;
  /** Runs a function in the async context of the transaction body, where the session refuses `ctx.db` calls. */
  readonly run: <R>(fn: () => R) => R;
  /** Lets the body return, so the transaction commits. */
  readonly release: () => void;
}

interface Held {
  readonly batch: Batch;
  readonly done: Promise<void>;
  /** Whether a write in it was reported as done. Only then is a failed commit a loss. */
  acknowledged: boolean;
}

const REFUSED = 'inside a transaction, use the transaction handle its callback gets';

/**
 * chord's `SqliteDatabase` facade over the session `db`. With `commits:
 * 'effects'`, while it is {@link armed} and no effect is in flight
 * ({@link effectStarted}), the first write opens a session transaction that
 * stays open, and each pi transaction is a savepoint in it, so a failed one
 * undoes only itself. {@link flush} commits it. It also commits when a
 * `ctx.db` call of the handler queues behind it, so that call waits for one
 * commit only. Reads see the open batch.
 *
 * The caller drives the batching: set `armed` while a prompt runs, start an
 * effect and flush around each tool call and model request (`keptModels(ctx,
 * models, effects)` does it for model requests), and flush at the prompt's end.
 */
export class SqlKvDatabase extends Executor implements SqliteDatabase {
  readonly #session: Database;
  readonly #batching: boolean;
  readonly #failed: ((error: unknown) => void) | undefined;
  #chain: Promise<unknown> = Promise.resolve();
  #batch: Held | undefined;
  #armed = false;
  #effects = 0;
  /** The error of the first failed batch: every later call fails with it. */
  #failure: { error: unknown } | undefined;
  #told = false;
  /** Set inside a transaction callback, where a call to the adapter would wait for itself. */
  readonly #inside = new AsyncLocalStorage<true>();

  constructor(db: Database, { commits = 'each', failed }: SqlKvOptions = {}) {
    super(db);
    this.#session = db;
    this.#batching = commits === 'effects';
    this.#failed = failed;
  }

  /** Whether commits are batched: set it while pi runs a prompt. Does nothing without `'effects'`. */
  set armed(armed: boolean) {
    this.#armed = armed && this.#batching;
  }

  /**
   * Marks the start of an effect: every commit is written immediately until the
   * returned function is called. It does not flush: call {@link flush} too.
   */
  effectStarted(): () => void {
    if (!this.#batching) return () => {};
    this.#effects++;
    let ended = false;
    return () => {
      if (ended) return;
      ended = true;
      this.#effects--;
    };
  }

  /** Commits the open batch, if any. Rejects if the commit fails, or from a transaction callback. */
  async flush(): Promise<void> {
    if (!this.#batching) return;
    if (this.#inside.getStore()) throw new Error(REFUSED);
    await this.#run(() => this.#closeBatch());
  }

  async transaction<T>(callback: (transaction: SqliteExecutor) => Promise<T>): Promise<T> {
    if (!this.#batching) return this.#session.transaction((tx) => callback(new Executor(tx)));
    this.#refuseInside();
    return this.#run(() => (this.#writesBatched() ? this.#savepoint(callback) : this.#commitAlone(callback)));
  }

  override exec(sql: string) {
    return this.#batching ? this.#write((e) => e.exec(sql)) : super.exec(sql);
  }

  override run(sql: string, ...params: SqliteValue[]) {
    return this.#batching ? this.#write((e) => e.run(sql, ...params)) : super.run(sql, ...params);
  }

  /** Runs the statement and its count together: a statement between them would change what `changes()` counts. */
  override runCounted(sql: string, ...params: SqliteValue[]): Promise<number> {
    if (!this.#batching) return this.#session.transaction((tx) => new Executor(tx).runCounted(sql, ...params));
    return this.#write((e) => e.runCounted(sql, ...params), true);
  }

  override get<T extends object>(sql: string, ...params: SqliteValue[]): Promise<T | undefined> {
    return this.#batching ? this.#read((e) => e.get<T>(sql, ...params)) : super.get<T>(sql, ...params);
  }

  override all<T extends object>(sql: string, ...params: SqliteValue[]): Promise<T[]> {
    return this.#batching ? this.#read((e) => e.all<T>(sql, ...params)) : super.all<T>(sql, ...params);
  }

  /**
   * Writes a batch left by a run abandoned as the attempt ended, without failing: the attempt keeps its own error.
   */
  async close() {
    await this.flush().catch(() => {});
  }

  #writesBatched(): boolean {
    return this.#armed && this.#effects === 0;
  }

  #refuseInside() {
    if (this.#inside.getStore()) throw new Error(REFUSED);
  }

  #run<T>(call: () => Promise<T>): Promise<T> {
    const result = this.#chain.then(() => {
      if (this.#failure) {
        this.#tell();
        throw this.#failure.error;
      }
      return call();
    });
    this.#chain = result.catch(() => {});
    return result;
  }

  #read<T>(read: (executor: Executor) => Promise<T>): Promise<T> {
    this.#refuseInside();
    return this.#run(() => read(new Executor(this.#batch ? this.#batch.batch.tx : this.#session)));
  }

  #write<T>(write: (executor: Executor) => Promise<T>, counted = false): Promise<T> {
    this.#refuseInside();
    return this.#run(async () => {
      if (this.#writesBatched()) {
        const batch = await this.#opened();
        const result = await write(new Executor(batch.tx));
        this.#batch!.acknowledged = true;
        return result;
      }
      await this.#closeBatch();
      // `runCounted` needs a transaction. The other writes are a single statement.
      return counted ? this.#session.transaction((tx) => write(new Executor(tx))) : write(new Executor(this.#session));
    });
  }

  async #commitAlone<T>(callback: (transaction: SqliteExecutor) => Promise<T>): Promise<T> {
    await this.#closeBatch();
    return this.#session.transaction((tx) => this.#inside.run(true, () => callback(new Executor(tx))));
  }

  async #savepoint<T>(callback: (transaction: SqliteExecutor) => Promise<T>): Promise<T> {
    const { tx, run } = await this.#opened();
    const held = this.#batch!;
    // Deferred, the savepoint goes in one round trip with the commit's first statement.
    const deferred = deferSql(tx, SAVEPOINT);
    if (!deferred) await tx.execute(SAVEPOINT);
    let result: T;
    try {
      // In the batch body's async context, so a `ctx.db` call from the callback is refused instead of deadlocking.
      result = await run(() => this.#inside.run(true, () => callback(new Executor(tx))));
      // A savepoint still queued had no statement in it: drop it and skip the release. Otherwise defer the release.
      if (!deferred) await tx.execute(RELEASE);
      else if (!undeferSql(tx, SAVEPOINT) && !deferSql(tx, RELEASE)) await tx.execute(RELEASE);
    } catch (error) {
      try {
        await tx.execute('ROLLBACK TO restate_pi');
        await tx.execute(RELEASE);
      } catch {
        // The session failed too: the caller gets the commit's error, and the next call fails.
      }
      throw error;
    }
    held.acknowledged = true;
    return result;
  }

  async #opened(): Promise<Batch> {
    if (this.#batch) return this.#batch.batch;
    const opened = Promise.withResolvers<Batch>();
    const released = Promise.withResolvers<void>();
    const done = this.#session.transaction(async (tx) => {
      opened.resolve({ tx, run: AsyncLocalStorage.snapshot(), release: released.resolve });
      await released.promise;
    });
    done.catch((error: unknown) => opened.reject(error));
    // A batch that failed to open lost nothing: the calling write fails, and the next call tries again.
    const batch = await opened.promise;
    const held: Held = { batch, done, acknowledged: false };
    // A failure while open, after a write was acknowledged, is every later call's error.
    done.catch((error: unknown) => (held.acknowledged ? this.#fail(error, false) : undefined));
    this.#batch = held;
    // When another session call queues behind the batch, commit it after the current pi call. Nobody waits for
    // this flush: a failure already reaches the attempt through `#fail`.
    void batch.tx.queued.then(() => (this.#batch === held ? this.flush().catch(() => {}) : undefined));
    return batch;
  }

  async #closeBatch(): Promise<void> {
    const held = this.#batch;
    if (!held) return;
    this.#batch = undefined;
    // Drop a still-queued release of the last savepoint: the commit ends every savepoint.
    undeferSql(held.batch.tx, RELEASE);
    held.batch.release();
    try {
      await held.done;
    } catch (error) {
      // Commits reported to pi as done are lost. If none were, this fails as a plain commit would.
      if (!held.acknowledged) throw error;
      throw this.#fail(error);
    }
  }

  /**
   * Records a failed batch for every later call. With `tell` false (the session closing as the attempt ends),
   * `failed` waits until a later call meets the failure, so the attempt ends with its own error.
   */
  #fail(error: unknown, tell = true): unknown {
    this.#failure ??= { error };
    if (tell) this.#tell();
    return this.#failure.error;
  }

  #tell() {
    if (this.#told || !this.#failure) return;
    this.#told = true;
    this.#failed?.(this.#failure.error);
  }
}

/** Opens pi-durable storage on the session `db`. Pass `database` (a `SqlKvDatabase`) to batch commits. */
export function openSqlKvStorage(db: Database, database = new SqlKvDatabase(db)): Promise<SqliteStorage> {
  return SqliteStorage.open(database, { prefix: PREFIX });
}
