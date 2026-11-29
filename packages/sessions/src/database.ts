// A session database through the addon (`native/`): SQLite-compatible SQL
// kept in the object state. On the VM the addon reads and writes the state
// itself (`openOnVm`). Without a VM (tests) it calls a JavaScript `Store`
// (`open`), in the order it makes its requests.
//
// Call ordering. A `Connection` runs calls one at a time, in call order,
// through a promise queue (`serial`). A transaction holds the connection from
// `begin` to `commit` or `rollback`, and calls made meanwhile queue behind it.
// Inside the body, an `OpenTransaction` has its own queue, so every call the
// body makes runs before the commit, even one it does not await.
//
// The transaction guard refuses a `ctx.db` call from inside a transaction
// body with `SqlError`, because that call would wait for the body forever
// (see `Connection.running`).
//
// Fast paths. When nothing is queued, a call runs immediately, and if the
// addon answers synchronously (SQL on cached pages) the value is returned
// without a promise. Only this package sees such values (`...Now` methods);
// the public methods always return promises.
import { AsyncLocalStorage } from 'node:async_hooks';
import { Buffer } from 'node:buffer';
import { addon, CODE, codeOf } from './addon.ts';
import type { Vm } from './vm.ts';
import { AttemptShutDown } from './driver.ts';

/** An SQL value. Integers come back as numbers, or as bigints beyond 2^53. */
export type SqlValue = null | number | bigint | string | Uint8Array;

/** An SQL parameter: an `SqlValue`, or a boolean, stored as 0 or 1. */
export type SqlParam = SqlValue | boolean;

interface SqlQueryResult {
  columns: string[];
  rows: SqlValue[][];
}

/**
 * A failure a retry would repeat: rejected SQL (undoes only that statement),
 * a parameter that cannot bind, or a refused call, which may end the session
 * (a `COMMIT` in a transaction body). A storage error rejects unchanged.
 */
export class SqlError extends Error {
  override name = 'SqlError';
}

export type Row = Record<string, SqlValue>;

/** Reads of a database, or of one of its transactions. */
export interface DatabaseReader {
  /**
   * The rows of one statement, each an object by column name. `T` declares
   * the row shape, unchecked: integers past 2^53 come back as bigints, and
   * booleans as 0 or 1. Columns are named as SQL names them (an expression
   * needs `AS`). Two columns with the same name are an SQL error (from
   * `ctx.db`, a `TerminalError`): alias them, or use {@link values}.
   */
  query<T = Row>(sql: string, params?: SqlParam[]): Promise<T[]>;
  /** The first row of {@link query}, or `undefined` when there is none. */
  get<T = Row>(sql: string, params?: SqlParam[]): Promise<T | undefined>;
  /** The rows as arrays, in column order: for adapters, and for columns that share a name. */
  values(sql: string, params?: SqlParam[]): Promise<SqlValue[][]>;
}

/** SQL on a database, or on one of its transactions. */
export interface DatabaseWriter extends DatabaseReader {
  /** Run SQL (one or more statements), discarding rows; parameters only with a single statement. */
  execute(sql: string, params?: SqlParam[]): Promise<void>;
}

/** Throw for a parameter the addon would refuse before running anything (see `OpenTransaction`). */
function checkParams(params: SqlParam[] | undefined): void {
  for (const param of params ?? []) {
    const type = typeof param;
    if (type === 'bigint' && ((param as bigint) > 2n ** 63n - 1n || (param as bigint) < -(2n ** 63n))) {
      throw new Error('a bigint parameter exceeds 64 bits');
    }
    if (type === 'symbol' || type === 'function') {
      throw new Error(`unsupported SQL value: ${type === 'symbol' ? 'Symbol' : 'Function'}`);
    }
    if (type === 'object' && param !== null && !(param instanceof Uint8Array)) {
      throw new Error('unsupported SQL value: Object');
    }
  }
}

const nothing = (): void => {};

/** The rows as objects by column name. A repeated column name is an {@link SqlError}. */
function objects({ columns, rows }: SqlQueryResult): Row[] {
  const names = columns.length;
  let twice: string | undefined;
  for (let i = 1; i < names && twice === undefined; i++) {
    // A statement has few columns: comparing pairs costs less than a Set.
    for (let j = 0; j < i; j++) {
      if (columns[j] === columns[i]) {
        twice = columns[i];
        break;
      }
    }
  }
  if (twice !== undefined) {
    throw new SqlError(`the column ${twice} is named twice: alias one (AS), or read the rows with values()`);
  }
  // `Object.fromEntries` makes a column named `__proto__` an own property;
  // assignment would set the row's prototype instead.
  if (columns.includes('__proto__')) {
    return rows.map((row) => Object.fromEntries(columns.map((name, i) => [name, row[i]!])));
  }
  const result: Row[] = [];
  for (const row of rows) {
    const object: Row = {};
    for (let i = 0; i < names; i++) object[columns[i]!] = row[i]!;
    result.push(object);
  }
  return result;
}

// A ready result is mapped now; a throw from `map` becomes a rejection.
const mapped = <T>(result: Answer<SqlQueryResult>, map: (result: SqlQueryResult) => T): Promise<T> => {
  if (result instanceof Promise) return result.then(map);
  try {
    return Promise.resolve(map(result));
  } catch (error) {
    return Promise.reject(error);
  }
};

/** A {@link DatabaseWriter} over `run`, which may answer synchronously; each method returns a promise. */
export function sqlOver(
  run: (sql: string, params?: SqlParam[]) => Answer<SqlQueryResult>,
  failure: (error: unknown) => unknown = (error) => error,
): DatabaseWriter {
  // A `run` that throws becomes a rejection, as in an async function.
  const start = (sql: string, params?: SqlParam[]): Answer<SqlQueryResult> => {
    try {
      return run(sql, params);
    } catch (error) {
      return Promise.reject(error);
    }
  };
  const rowsOf = (result: SqlQueryResult): Row[] => {
    try {
      return objects(result);
    } catch (error) {
      throw failure(error);
    }
  };
  return {
    query: <T>(sql: string, params?: SqlParam[]) => mapped(start(sql, params), rowsOf) as Promise<T[]>,
    get: <T>(sql: string, params?: SqlParam[]) =>
      mapped(start(sql, params), (result) => rowsOf(result)[0] as T | undefined),
    values: (sql, params) => mapped(start(sql, params), (result) => result.rows),
    execute: (sql, params) => mapped(start(sql, params), nothing),
  };
}

/**
 * The object state as a key/value store. `sync` resolves once every earlier
 * write is stored. Writes are stored in order, so a crash keeps a prefix of
 * them. `get` sees this request's own writes; absent is `undefined` or `null`.
 */
export interface Store {
  get(key: string): Promise<Uint8Array | null | undefined>;
  set(key: string, value: Uint8Array): void;
  clear(key: string): void;
  sync(): Promise<void>;
  /** Every key. With it, a checkpoint deletes packs no checkpoint needs; without it they stay. */
  keys?(): Promise<string[]>;
}

/** An addon session. A call that needs nothing from the store returns its value or throws. */
export interface NativeSession {
  queryColumns(sql: string, params?: SqlParam[]): Answer<SqlQueryResult>;
  /** `queryColumns`, after the statements in `before`, in the same call. */
  queryColumnsAfter(before: string[], sql: string, params?: SqlParam[]): Answer<SqlQueryResult>;
  begin(): Answer<void>;
  /** `withCommit`: whether the transaction has work to run at the commit sync (see `Boundary.sync`). */
  commit(records: Record<string, Buffer>, withCommit: boolean): Answer<void>;
  rollback(): Answer<void>;
  record(name: string): Answer<Buffer>;
  isUsable(): boolean;
  save(): Answer<void>;
  close(): Promise<void>;
}

type Answer<T> = T | Promise<T>;

/** `ctx.working` (see stop.ts). */
export type Working = <T>(fn: () => T | Promise<T>) => Promise<T>;

/** `ctx.stoppable` (see stop.ts). */
export type Stoppable = <T>(fn: (signal: AbortSignal) => T | Promise<T>) => Promise<T>;

/** `ctx.suspendable` (see stop.ts). */
export type Suspendable = <T>(fn: () => T | Promise<T>) => Promise<T>;

/** Open the database of `namespace` over `store`. A `reader` (a view) reads the state as of the open. */
export async function open(namespace: string, store: Store, { reader = false } = {}): Promise<Connection> {
  const boundary = new Boundary(store);
  try {
    return new Connection(await addon.open(namespace, boundary, reader), boundary);
  } catch (error) {
    throw boundary.failed?.error ?? error;
  }
}

/**
 * Open the database of `namespace` over the attempt VM. The addon calls
 * JavaScript only at a commit sync, for {@link ConnectionTransaction.withCommit}.
 * `name` names a database beside the object database.
 */
export async function openOnVm(
  namespace: string,
  vm: Vm,
  { name, reader = false, keepAlive }: { name?: string; reader?: boolean; keepAlive?: Working } = {},
): Promise<Connection> {
  const boundary = new Boundary(undefined, keepAlive);
  try {
    return new Connection(await boundary.alive(() => addon.openOnVm(namespace, boundary, vm, name, reader)), boundary);
  } catch (error) {
    // The open reads the head inside the addon, so `boundary.failed` is never
    // set: the end of the attempt must still reach the handler as such.
    throw stateWaitFailure(error) ?? boundary.failed?.error ?? error;
  }
}

/**
 * The store as the addon calls it. A store error crosses the addon as text and
 * ends the session, so the first one is kept for later calls to fail with. A
 * commit sync first runs `withCommit`. On the VM the addon calls only `sync`.
 */
class Boundary implements Store {
  failed: { error: unknown } | undefined;
  /** What the next sync runs first: the `withCommit` work of the committing transaction. */
  withSync: (() => void) | undefined;
  readonly keys?: () => Promise<string[]>;
  private readonly store: Store | undefined;
  private readonly working: Working | undefined;

  constructor(store: Store | undefined, working?: Working) {
    this.store = store;
    this.working = working;
    const keys = store?.keys?.bind(store);
    if (keys) this.keys = () => this.kept(keys);
  }

  get(key: string) {
    return this.kept(() => this.stored().get(key));
  }

  set(key: string, value: Uint8Array) {
    this.kept(() => this.stored().set(key, value));
  }

  clear(key: string) {
    this.kept(() => this.stored().clear(key));
  }

  sync() {
    return this.kept(() => {
      const run = this.withSync;
      this.withSync = undefined;
      run?.();
      return this.store === undefined ? Promise.resolve() : this.store.sync();
    });
  }

  /** On the VM, reaching here is a bug in the addon. */
  private stored(): Store {
    if (this.store === undefined)
      throw new Error('@restatedev/sessions: the VM serves the state; the addon reads none here');
    return this.store;
  }

  /** A synchronous answer needs no keep-alive; a promise runs in `Stop.keepAlive`. */
  aliveNow<T>(call: () => Answer<T>): Answer<T> {
    const result = call();
    if (!(result instanceof Promise)) return result;
    return this.working === undefined ? result : this.working(() => result);
  }

  /** `call`, in the attempt keep-alive if there is one (on the VM). */
  alive<T>(call: () => T | Promise<T>): Promise<T> {
    return this.working === undefined ? (async () => call())() : this.working(call);
  }

  /** Run `request`, keeping the first error, whether thrown or rejected. */
  private kept<T>(request: () => T): T {
    const keep = (error: unknown): never => {
      this.failed ??= { error };
      throw error;
    };
    try {
      const result = request();
      return (result instanceof Promise ? result.catch(keep) : result) as T;
    } catch (error) {
      return keep(error);
    }
  }
}

/** {@link DatabaseWriter} on an addon session, built on `queryColumnsNow`. */
abstract class Sql implements DatabaseWriter {
  protected readonly native: NativeSession;
  protected readonly boundary: Boundary;
  private readonly over: DatabaseWriter;

  constructor(native: NativeSession, boundary: Boundary) {
    this.native = native;
    this.boundary = boundary;
    this.over = sqlOver((s, p) => this.queryColumnsNow(s, p));
  }

  /** The rows of one statement with their columns; synchronous if the addon answered so. A failure rejects. */
  abstract queryColumnsNow(sql: string, params?: SqlParam[]): Answer<SqlQueryResult>;

  queryColumns(sql: string, params?: SqlParam[]): Promise<SqlQueryResult> {
    const result = this.queryColumnsNow(sql, params);
    return result instanceof Promise ? result : Promise.resolve(result);
  }

  query<T = Row>(sql: string, params?: SqlParam[]): Promise<T[]> {
    return this.over.query<T>(sql, params);
  }

  get<T = Row>(sql: string, params?: SqlParam[]): Promise<T | undefined> {
    return this.over.get<T>(sql, params);
  }

  values(sql: string, params?: SqlParam[]): Promise<SqlValue[][]> {
    return this.over.values(sql, params);
  }

  execute(sql: string, params?: SqlParam[]): Promise<void> {
    return this.over.execute(sql, params);
  }

  /** {@link request} that returns a ready value synchronously, with no keep-alive. */
  protected requestNow<T>(call: () => Answer<T>): Answer<T> {
    let result: Answer<T>;
    try {
      result = this.boundary.aliveNow(call);
    } catch (error) {
      return Promise.reject(this.failure(error));
    }
    if (!(result instanceof Promise)) return result;
    return result.catch((error: unknown) => {
      throw this.failure(error);
    });
  }

  /** The result of `call`, or its {@link failure}, whether the addon throws or rejects. */
  protected request<T>(call: () => Answer<T>): Promise<T> {
    let alive: Promise<T>;
    try {
      alive = this.boundary.alive(call);
    } catch (error) {
      return Promise.reject(this.failure(error));
    }
    return alive.catch((error: unknown) => {
      throw this.failure(error);
    });
  }

  /** An {@link SqlError} if a retry would repeat `error`; the store error if that ended the session. */
  protected failure(error: unknown): unknown {
    if (error instanceof SqlError) return error;
    // On the VM the end of the attempt fails state waits inside the addon,
    // and only its code crosses back. Use the class the driver fails with.
    const stateWait = stateWaitFailure(error);
    if (stateWait !== undefined) return stateWait;
    const failed = this.boundary.failed;
    if (failed !== undefined && !this.native.isUsable()) return failed.error;
    const code = codeOf(error);
    // napi `InvalidArg`: an argument the addon cannot convert, which a retry would pass again.
    const repeats = code === CODE.refused || code === 'InvalidArg' || this.native.isUsable();
    return repeats ? new SqlError((error as Error).message, { cause: error }) : error;
  }
}

/** `AttemptShutDown` for a call that failed because the attempt ended; else `undefined`. */
function stateWaitFailure(error: unknown): unknown {
  return codeOf(error) === CODE.attemptOver ? new AttemptShutDown() : undefined;
}

/** A session of a database. Call ordering and the transaction guard: see the header. */
export class Connection extends Sql {
  /**
   * The transaction guard: the open transaction, in the async context of its
   * body. A call from a continuation created before the transaction, which
   * the body then awaits, is not refused and deadlocks.
   */
  private readonly running = new AsyncLocalStorage<OpenTransaction>();
  private queue: Promise<unknown> = Promise.resolve();
  /** The last transaction queued, until it ends. A call queued behind it fires its gate (`queued`). */
  private tail: Gate | undefined;
  /** Calls queued and not settled. With none, a call can take the fast path. */
  private inflight = 0;
  private readonly release = (): void => {
    this.inflight--;
  };

  queryColumnsNow(sql: string, params?: SqlParam[]): Answer<SqlQueryResult> {
    if (this.inflight === 0 && this.running.getStore()?.open !== true) {
      const result = this.requestNow(() => this.native.queryColumns(sql, params));
      if (!(result instanceof Promise)) return result;
      // Not ready: later calls queue behind it.
      this.inflight++;
      this.queue = result.then(this.release, this.release);
      return result;
    }
    return this.serial(() => this.request(() => this.native.queryColumns(sql, params)));
  }

  /**
   * Run `body` as one SQL transaction: once its calls settle, commit with its
   * records, or roll back if it rejects. A `COMMIT` or `ROLLBACK` statement
   * in it ends the session.
   */
  transaction<T>(body: (tx: ConnectionTransaction) => Promise<T>): Promise<T> {
    const gate = new Gate();
    return this.serial(async () => {
      try {
        return await this.run(gate, body);
      } finally {
        if (this.tail === gate) this.tail = undefined;
      }
    }, gate);
  }

  private async run<T>(gate: Gate, body: (tx: ConnectionTransaction) => Promise<T>): Promise<T> {
    await this.request(() => this.native.begin());
    const tx = new OpenTransaction(this.native, this.boundary, gate.promise);
    let result: T;
    try {
      result = await this.running.run(tx, () => body(tx));
      await tx.drain();
    } catch (error) {
      await tx.end();
      await this.rollback();
      throw error;
    }
    const records = tx.recordsSet();
    // The commit sync runs the `withCommit` work; a commit with no writes has no sync, so it runs after.
    const runs = tx.commitRuns();
    this.boundary.withSync = runs;
    let unsynced: (() => void) | undefined;
    try {
      // On the VM, the addon skips the call into JavaScript when there is no work.
      await this.boundary.alive(() => this.native.commit(records, runs !== undefined));
    } catch (error) {
      // A failed COMMIT (a deferred constraint) leaves the transaction open:
      // without the rollback, later calls would run inside it.
      await this.rollback();
      throw this.failure(error);
    } finally {
      unsynced = this.boundary.withSync;
      this.boundary.withSync = undefined;
    }
    unsynced?.();
    return result;
  }

  /** The record `name` as last committed (see {@link ConnectionTransaction.setRecord}); empty if never set. */
  record(name: string): Promise<Uint8Array> {
    return this.serial(async () => new Uint8Array(await this.request(() => this.native.record(name))));
  }

  /** An SQL error leaves the session usable; a storage error ends it. */
  isUsable(): boolean {
    return this.native.isUsable();
  }

  /** End the session after earlier calls. Rejects if a transaction is left open or a failure ended it. */
  save(): Promise<void> {
    return this.serial(() => this.request(() => this.native.save()));
  }

  /** End the session now, whatever its state. Queued calls reject. */
  close(): Promise<void> {
    return this.native.close();
  }

  /** Queue `call` after earlier calls. Refused from the body of an open transaction (the guard). */
  private serial<T>(call: () => Promise<T>, transaction?: Gate): Promise<T> {
    if (this.running.getStore()?.open) {
      return Promise.reject(new SqlError('inside a transaction, use the transaction handle its body gets'));
    }
    // Tell the last transaction a call waits for it. A new transaction becomes the last.
    this.tail?.fire();
    if (transaction !== undefined) this.tail = transaction;
    this.inflight++;
    const result = this.queue.then(call);
    this.queue = result.then(this.release, this.release);
    return result;
  }

  /** Roll back, ignoring errors: the caller rethrows its own error, which explains the failure. */
  private async rollback(): Promise<void> {
    try {
      await this.native.rollback();
    } catch {}
  }
}

/** SQL in one transaction while its body runs, and the records it commits with. */
export interface ConnectionTransaction extends DatabaseWriter {
  queryColumns(sql: string, params?: SqlParam[]): Promise<SqlQueryResult>;
  /** {@link queryColumns}, synchronous if the addon answered so (package code only). */
  queryColumnsNow(sql: string, params?: SqlParam[]): Answer<SqlQueryResult>;
  /**
   * Set the record `name` to `value` in this commit: a value kept outside the
   * tables, stored exactly when the transaction is, even if no row changes.
   * It stays until a later transaction sets it. An empty value reads as never
   * set. A name is at most 255 bytes and not `db`; a value at most 16 MiB.
   */
  setRecord(name: string, value: Uint8Array): void;
  /** The record `name` as this transaction would commit it. */
  record(name: string): Promise<Uint8Array>;
  /**
   * Run `run` right after the commit writes, before waiting for them (the
   * outbox, session.ts). Never if the transaction rolls back.
   */
  withCommit(run: () => void): void;
  /**
   * Run `sql` (one statement, no parameters) just before the next call, in the
   * same call into the addon. Returns false once the transaction has ended.
   * Statements left when the body settles run before the commit.
   */
  defer(sql: string): boolean;
  /** Take back the last `sql` queued by {@link defer} that no call has taken yet. Returns whether it did. */
  undefer(sql: string): boolean;
  /**
   * Settles (never rejects) once another call queues behind this transaction,
   * so a body holding it open can return. A call made before the transaction
   * began, or from the body (refused), does not settle it.
   */
  readonly queued: Promise<void>;
}

class Gate {
  readonly promise: Promise<void>;
  private resolve!: () => void;
  constructor() {
    this.promise = new Promise<void>((resolve) => (this.resolve = resolve));
  }
  fire(): void {
    this.resolve();
  }
}

/** A {@link ConnectionTransaction}, open until its body settles. Its calls queue as the header says. */
class OpenTransaction extends Sql implements ConnectionTransaction {
  private readonly records = new Map<string, Buffer>();
  private readonly withCommits: (() => void)[] = [];
  private queue: Promise<unknown> = Promise.resolve();
  private inflight = 0;
  private readonly release = (): void => {
    this.inflight--;
  };
  private deferred: string[] = [];
  private ended = false;
  readonly queued: Promise<void>;

  constructor(native: NativeSession, boundary: Boundary, queued: Promise<void>) {
    super(native, boundary);
    this.queued = queued;
  }

  get open(): boolean {
    return !this.ended;
  }

  /** Refuse further calls; settles once earlier calls have. */
  async end(): Promise<void> {
    this.ended = true;
    await this.queue;
  }

  recordsSet(): Record<string, Buffer> {
    return Object.fromEntries(this.records);
  }

  queryColumnsNow(sql: string, params?: SqlParam[]): Answer<SqlQueryResult> {
    if (this.ended) return Promise.reject(new SqlError('the transaction has ended'));
    // Check parameters before taking the deferred statements: a call the addon refuses up front must not
    // take them, or nothing would run them. After the fact this cannot be told from a failure of the SQL.
    if (this.deferred.length > 0) {
      try {
        checkParams(params);
      } catch (error) {
        return Promise.reject(this.failure(error));
      }
    }
    // Taken when the call is made, not when it runs: a call made before the deferral runs before it.
    const before = this.deferred.splice(0);
    const call = () =>
      before.length === 0 ? this.native.queryColumns(sql, params) : this.native.queryColumnsAfter(before, sql, params);
    if (this.inflight === 0) {
      const result = this.requestNow(call);
      if (!(result instanceof Promise)) return result;
      this.inflight++;
      this.queue = result.then(this.release, this.release);
      return result;
    }
    return this.serial(() => this.request(call));
  }

  defer(sql: string): boolean {
    if (this.ended) return false;
    this.deferred.push(sql);
    return true;
  }

  undefer(sql: string): boolean {
    const at = this.deferred.lastIndexOf(sql);
    if (at < 0) return false;
    this.deferred.splice(at, 1);
    return true;
  }

  /** {@link end}, then run deferred SQL that no call took. Its failure fails the transaction. */
  async drain(): Promise<void> {
    await this.end();
    for (const sql of this.deferred.splice(0)) await this.request(() => this.native.queryColumns(sql));
  }

  setRecord(name: string, value: Uint8Array): void {
    this.refuseEnded();
    this.records.set(name, Buffer.from(value));
  }

  withCommit(run: () => void): void {
    this.refuseEnded();
    this.withCommits.push(run);
  }

  commitRuns(): (() => void) | undefined {
    const runs = this.withCommits;
    return runs.length === 0 ? undefined : () => runs.forEach((run) => run());
  }

  record(name: string): Promise<Uint8Array> {
    // Read when called, so it is ordered with `setRecord`.
    const set = this.records.get(name);
    return this.serial(async () => new Uint8Array(set ?? (await this.request(() => this.native.record(name)))));
  }

  private serial<T>(call: () => Promise<T>): Promise<T> {
    if (this.ended) return Promise.reject(new SqlError('the transaction has ended'));
    this.inflight++;
    const result = this.queue.then(call);
    this.queue = result.then(this.release, this.release);
    return result;
  }

  private refuseEnded(): void {
    if (this.ended) throw new SqlError('the transaction has ended');
  }
}
