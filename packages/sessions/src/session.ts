// The database of one attempt (`ctx.db`, over database.ts): opened when an
// exclusive attempt starts (a view opens it on first read) and saved when the
// handler ends. Also transactions and their sends (`tx.send`).
import { Buffer } from 'node:buffer';
import { randomUUID } from 'node:crypto';
import type * as restate from '@restatedev/restate-sdk';
import { CancelledError, serde, TerminalError } from '@restatedev/restate-sdk';
import { millisOrDurationToMillis } from '@restatedev/restate-sdk-core';
import {
  open,
  openOnVm,
  type Row,
  sqlOver,
  SqlError,
  type Connection,
  type DatabaseWriter,
  type SqlParam,
  type DatabaseReader,
  type SqlValue,
  type Store,
  type ConnectionTransaction,
} from './database.ts';
import type { AttemptHost } from './host.ts';
import { Link } from './link.ts';
import { apply, ensureOf, ensuring, type Schema } from './schema.ts';
import { type Send, sendOf } from './calls.ts';

export type { DatabaseReader, DatabaseWriter, Row, SqlParam, SqlValue };

/** `ctx.db`. Each statement outside {@link transaction} is its own transaction. Calls run in call order. */
export interface Database extends DatabaseWriter {
  /**
   * Run `body` as one transaction: it commits when `body` resolves, and rolls
   * back when it rejects. Other calls wait until it ends. A call to `ctx.db`
   * from inside `body` is refused, because it would wait for `body`: use the
   * `tx` that `body` gets, which is invalid once `body` settles.
   */
  transaction<T>(body: (tx: Transaction) => Promise<T>): Promise<T>;
}

/** One transaction of a {@link Database}: its SQL, and the sends it commits with. */
export interface Transaction extends DatabaseWriter {
  /**
   * Sends made right after the transaction commits, and never if it rolls
   * back. Each has its given idempotency key, or else
   * `transaction/<id>/<index>`, so a send that a retry makes again is dropped.
   */
  readonly send: Send;
  /**
   * Settles (never rejects) once another `ctx.db` call waits for this
   * transaction. A body that keeps the transaction open for more work can
   * return then, so the other call waits for one commit and no more.
   */
  readonly queued: Promise<void>;
}

/** What a session object gives its attempts. */
export interface ObjectConfig {
  readonly schema?: Schema;
}

/**
 * `promise`, or a rejection once the attempt ends. A suspended or aborted
 * attempt never settles what it waits for, and a session left waiting would
 * hold its lock for the life of the process.
 */
function raced<T>(ended: AbortSignal, promise: PromiseLike<T>): Promise<T> {
  if (ended.aborted) return Promise.reject(ended.reason as Error);
  return new Promise<T>((resolve, reject) => {
    const abort = () => reject(ended.reason as Error);
    ended.addEventListener('abort', abort, { once: true });
    void Promise.resolve(promise)
      .finally(() => ended.removeEventListener('abort', abort))
      .then(resolve, reject);
  });
}

/** Call `listener` when `ended` aborts (now, if it has). The returned function removes it. */
function onEnd(ended: AbortSignal, listener: () => void): () => void {
  if (ended.aborted) {
    listener();
    return () => {};
  }
  ended.addEventListener('abort', listener, { once: true });
  return () => ended.removeEventListener('abort', listener);
}

// A view writes nothing.
const refusedWrite = () => {
  throw new Error('a shared handler writes no state');
};

/** The state key of `key` in database `name`: `v22/head` becomes `v22/db/<name>/head`, still hidden by tooling. */
const beside = (name: string) => (key: string) => {
  const at = key.indexOf('/') + 1;
  return `${key.slice(0, at)}db/${name}/${key.slice(at)}`;
};

/** Undoes {@link beside}. `undefined` for a key of another database. */
const unbeside = (name: string) => (key: string) => {
  const at = key.indexOf('/') + 1;
  const prefix = `db/${name}/`;
  return at > 0 && key.startsWith(prefix, at) ? key.slice(0, at) + key.slice(at + prefix.length) : undefined;
};

/**
 * The object state `store` of a test attempt, as database `dbName` sees it:
 * keys named apart ({@link beside}), no writes in a `view`, and pending reads
 * rejected when the attempt ends.
 */
function objectStore(store: Store, ended: AbortSignal, view: boolean, dbName: string | undefined): Store {
  const keyOf = dbName === undefined ? (key: string) => key : beside(dbName);
  const get = (key: string) => raced(ended, store.get(keyOf(key)));
  if (view) return { get, set: refusedWrite, clear: refusedWrite, sync: async () => {} };
  const keys = store.keys?.bind(store);
  return {
    get,
    set: (key, value) => store.set(keyOf(key), value),
    clear: (key) => store.clear(keyOf(key)),
    sync: () => raced(ended, store.sync()),
    // For garbage collection.
    ...(keys && {
      keys: async () => {
        const all = await raced(ended, keys());
        if (dbName === undefined) return all;
        const own = unbeside(dbName);
        return all.flatMap((key) => own(key) ?? []);
      },
    }),
  };
}

/**
 * An {@link SqlError}, which a retry would repeat, becomes a
 * {@link TerminalError} with the SQL error as `cause`. Other errors are
 * retried as usual.
 */
function handlerError(error: unknown): unknown {
  if (!(error instanceof SqlError)) return error;
  const terminal = new TerminalError(error.message);
  terminal.cause = error;
  return terminal;
}

function forHandler<T>(call: Promise<T>): Promise<T> {
  return call.catch((error: unknown) => {
    throw handlerError(error);
  });
}

/** {@link forHandler} for a call that may answer synchronously (only this package sees that). */
function forHandlerNow<T>(call: T | Promise<T>): T | Promise<T> {
  return call instanceof Promise ? forHandler(call) : call;
}

/** The SQL of a transaction body over `tx`, failing as {@link forHandler} does. */
function forBody(tx: ConnectionTransaction): DatabaseWriter & { readonly queued: Promise<void> } {
  return {
    ...sqlOver((sql, params) => forHandlerNow(tx.queryColumnsNow(sql, params)), handlerError),
    queued: tx.queued,
  };
}

/** The connection transaction behind a body's `tx`, for {@link deferSql}. */
const DEFERRED = new Link<ConnectionTransaction>('deferred sql');

/**
 * Queue `sql` (one statement, no parameters) to run just before the next call
 * on `tx`, saving one addon crossing (see `ConnectionTransaction.defer`).
 * Returns false if `tx` cannot defer: then use `tx.execute`.
 */
export function deferSql(tx: Transaction, sql: string): boolean {
  return DEFERRED.of(tx)?.defer(sql) ?? false;
}

/** Take back the last `sql` queued by {@link deferSql} that no call has taken yet. Returns whether it did. */
export function undeferSql(tx: Transaction, sql: string): boolean {
  return DEFERRED.of(tx)?.undefer(sql) ?? false;
}

/**
 * `connection` (opened without the SDK) as a `ctx.db`, for library tests and
 * tools. Its transactions cannot send. `Schema.ensure` works on it.
 */
export function asDatabase(connection: Connection): Database {
  const db: Database = {
    ...sqlOver((sql, params) => connection.queryColumnsNow(sql, params)),
    transaction: (body) => connection.transaction((tx) => body(DEFERRED.on({ ...forBody(tx), send: refusedSend }, tx))),
  };
  return ensuring(db, (schemas) => apply(connection, schemas));
}

/** A database that `opener` opens on first use, as `ctx.db` does: for tests. */
export function lazyDatabase(opener: () => Promise<Database>): Database {
  let opened: Promise<Database> | undefined;
  const db = () => (opened ??= opener());
  const lazy: Database = {
    query: async (sql, params) => (await db()).query(sql, params),
    get: async (sql, params) => (await db()).get(sql, params),
    values: async (sql, params) => (await db()).values(sql, params),
    execute: async (sql, params) => (await db()).execute(sql, params),
    transaction: async (body) => (await db()).transaction(body),
  };
  return ensuring(lazy, async (schemas) => {
    const inner = await db();
    const ensure = ensureOf(inner);
    if (ensure === undefined)
      throw new TerminalError("lazyDatabase opens a handler's ctx.db, or a database of asDatabase");
    await ensure(schemas);
  });
}

/** `tx.send` where there is no outbox: in a view, or in a database other than the object database. */
const refusedSend: Send = () => {
  throw new TerminalError("a send of a transaction is an exclusive handler's, in the object's own database");
};

// The transactional outbox (`tx.send`). A transaction's sends are stored in
// the database record `outbox` (outside any table), in the same commit as its
// writes. The commit makes them right after its writes and before it waits
// for the ack (`withCommit`). Restate stores the commands of an attempt in
// order: the sends are stored only if the commit is, whatever fails the wait
// comes after them, and a later commit is stored only after them, so it may
// drop them from the outbox. Each send has the idempotency key
// `transaction/<random id>/<index>` unless it has its own, so a repeat is
// dropped. After a crash, the next open makes the sends still in the outbox.
// A second commit empties the outbox before `transaction` resolves, and so
// does the end of the attempt. Sends left there until the handler ends would
// be made again by an attempt that resumes a long wait (an approval), after
// the idempotency retention that drops repeats.

/** A send as stored, without its parameter. */
type StoredSend = Omit<restate.GenericSend<unknown>, 'parameter' | 'inputSerde' | 'delay'> & {
  /** In milliseconds. */
  delay?: number;
  /** When a delayed send is due (epoch ms). A send made again waits only for what remains. */
  due?: number;
};

/** The sends of one committed transaction, in the outbox. */
interface Outgoing {
  /** Random; part of each idempotency key. */
  id: string;
  /** Parameters in base64. */
  sends: (StoredSend & { parameter: string })[];
}

const OUTBOX = 'outbox';

/** An empty outbox is an empty record, which is how a record never set reads. */
function encodeOutbox(outbox: Outgoing[]): Uint8Array {
  return outbox.length === 0 ? new Uint8Array() : new TextEncoder().encode(JSON.stringify(outbox));
}

function decodeOutbox(record: Uint8Array): Outgoing[] {
  return record.length === 0 ? [] : (JSON.parse(new TextDecoder().decode(record)) as Outgoing[]);
}

function storedSend(send: restate.GenericSend<unknown>): Outgoing['sends'][number] {
  const { parameter, inputSerde, delay, ...rest } = send;
  return {
    ...rest,
    ...(delay !== undefined ? { delay: millisOrDurationToMillis(delay) } : {}),
    parameter: Buffer.from((inputSerde ?? serde.binary).serialize(parameter)).toString('base64'),
  };
}

/** How a handler ended. */
type Outcome<T> = { value: T } | { error: unknown };

/** The attempt behind a `ctx.db`, for {@link database}. */
const ATTEMPT = new Link<Attempt>('database');

const DATABASE_NAME = /^[\w.-]{1,64}$/;

/**
 * The key's database `name`, separate from `ctx.db` (`db`): for a library
 * whose tables must be alone, such as OpenCode. It opens on first use and
 * ends with the attempt. A name is 1 to 64 letters, digits, `_`, `-` or `.`.
 */
export function database(db: Database, name: string): Database {
  if (!DATABASE_NAME.test(name)) throw new TerminalError(`database: ${JSON.stringify(name)} is not a database name`);
  const attempt = ATTEMPT.of(db);
  if (attempt === undefined) throw new TerminalError("database takes a handler's ctx.db");
  return attempt.database(name);
}

/** The sends a transaction body makes (`tx.send`), until the body ends. */
class Sends {
  private readonly sends: Outgoing['sends'] = [];
  private open = true;
  readonly send: Send = sendOf((send) => {
    if (!this.open) throw new TerminalError('the transaction has ended: send from inside its body');
    this.sends.push(storedSend(send));
  });

  /** The body ended: its sends, if any, with delays counted from now. */
  close(): Outgoing | undefined {
    this.open = false;
    if (this.sends.length === 0) return undefined;
    const now = Date.now();
    for (const send of this.sends) if (send.delay !== undefined) send.due = now + send.delay;
    return { id: randomUUID(), sends: this.sends };
  }
}

/**
 * One session of the attempt database. A failed open or a failed request ends
 * it. It closes when the attempt ends, unless {@link end} was called first.
 */
class Session {
  readonly ready: Promise<Connection>;
  /** Set by the call that fails on an ended session: the next call opens a new one. */
  retired = false;
  private connection: Connection | undefined;
  get opened(): Connection | undefined {
    return this.connection;
  }
  private failed = false;
  private release: () => void = () => {};

  constructor(ready: Promise<Connection>, ended: AbortSignal) {
    this.ready = ready;
    void this.track(ended);
  }

  /** Whether a failure ended it. */
  get ended(): boolean {
    return this.failed || this.connection?.isUsable() === false;
  }

  /** The connection (none if the open failed). After this, the end of the attempt does not close it. */
  async end(): Promise<Connection | undefined> {
    const db = await this.ready.catch(() => undefined);
    this.release();
    return db;
  }

  close(): void {
    void this.end()
      .then((db) => db?.close())
      .catch(() => {});
  }

  private async track(ended: AbortSignal) {
    try {
      const db = await this.ready;
      this.connection = db;
      // When the attempt ends, the session closes once no statement runs, and later calls fail.
      this.release = onEnd(ended, () => void db.close().catch(() => {}));
    } catch {
      this.failed = true;
    }
  }
}

/**
 * The SQL session of an attempt, shared by everything the handler does. With
 * `name`, it is the key's database `name` ({@link database}), which has no
 * object schema and no outbox.
 */
export class Attempt {
  readonly db: Database;
  private readonly host: AttemptHost;
  private readonly view: boolean;
  private readonly config: ObjectConfig;
  private readonly name: string | undefined;
  /** Only the object database of an exclusive handler has an outbox. */
  private readonly hasOutbox: boolean;
  private readonly databases = new Map<string, Attempt>();
  private session: Session | undefined;
  /** Calls that have not reached the connection yet: see {@link callNow}. */
  private unhanded = 0;
  /** Ids of the outbox transactions whose sends this attempt made. */
  private readonly made = new Set<string>();
  /** Schemas applied in this session. A view applies them only in its session. */
  private readonly ensured = new Map<string, Schema>();
  private ended = false;

  constructor(host: AttemptHost, view: boolean, config: ObjectConfig = {}, name?: string) {
    this.host = host;
    this.view = view;
    this.config = config;
    this.name = name;
    this.hasOutbox = !view && name === undefined;
    const base = sqlOver(
      (sql, params) => this.askedNow(() => this.callNow((db) => db.queryColumnsNow(sql, params))),
      handlerError,
    );
    this.db = {
      ...base,
      transaction: (body) => this.asked(() => this.transaction(body)),
    };
    ensuring(this.db, (schemas) => this.asked(() => this.call((db) => this.ensureSchemas(db, schemas))));
    ATTEMPT.on(this.db, this);
  }

  /** See {@link database}. */
  database(name: string): Database {
    if (this.ended) throw new Error('the handler has ended: its SQL session is closed');
    let other = this.databases.get(name);
    if (other === undefined) this.databases.set(name, (other = new Attempt(this.host, this.view, this.config, name)));
    return other.db;
  }

  /**
   * Fail with an owed cancellation before anything runs (see stop.ts). Only
   * handler calls pass here: failing the session's own work (the open, sends
   * a crash left, emptying the outbox) would deliver the cancellation to
   * nobody, or report a committed transaction as cancelled.
   */
  private asked<T>(call: () => Promise<T>): Promise<T> {
    if (this.host.stop.take()) return Promise.reject(new CancelledError());
    return call();
  }

  /** {@link asked} for a call that may answer synchronously ({@link callNow}). */
  private askedNow<T>(call: () => T | Promise<T>): T | Promise<T> {
    if (this.host.stop.take()) return Promise.reject(new CancelledError());
    return call();
  }

  /** Open when the attempt starts: the sends a crash left must not wait until the handler uses the database. */
  openNow() {
    if (this.hasOutbox && this.session === undefined) this.current().ready.catch(() => {});
  }

  /** The handler ended with `outcome`. The key's other databases end first, as the handler left them. */
  async end<T>(outcome: Outcome<T>): Promise<T> {
    const databases = await Promise.allSettled([...this.databases.values()].map((d) => d.end({ value: undefined })));
    const value = await this.endSession(outcome);
    const failed = databases.find((d) => d.status === 'rejected');
    if (failed) throw failed.reason;
    return value;
  }

  /** `body` as one transaction, with its sends in the outbox (see the outbox block above). */
  private async transaction<T>(body: (tx: Transaction) => Promise<T>): Promise<T> {
    let outgoing: Outgoing | undefined;
    const value = await this.call((db) =>
      db.transaction(async (handle) => {
        const sends = this.hasOutbox ? new Sends() : undefined;
        const tx: Transaction = { ...forBody(handle), send: sends?.send ?? refusedSend };
        DEFERRED.on(tx, handle);
        let result: T;
        try {
          result = await body(tx);
        } finally {
          outgoing = sends?.close();
        }
        if (this.hasOutbox) await this.commitOutbox(handle, outgoing);
        return result;
      }),
    );
    if (outgoing !== undefined) await this.call((db) => this.flush(db));
    return value;
  }

  /**
   * Write the outbox with the commit of `handle`: the committed outbox minus
   * the sends already stored, plus `outgoing`, which the commit makes.
   */
  private async commitOutbox(handle: ConnectionTransaction, outgoing: Outgoing | undefined) {
    const outbox = await this.unstored(handle);
    if (outgoing !== undefined) {
      outbox.push(outgoing);
      handle.withCommit(() => this.make(outgoing));
    }
    handle.setRecord(OUTBOX, encodeOutbox(outbox));
  }

  /**
   * Run `call`, opening the session on first use. A call that fails on an
   * ended session retires it, and the next call opens a new one. So a failed
   * open at attempt start fails the first call.
   */
  private async call<T>(call: (db: Connection) => Promise<T>): Promise<T> {
    const session = this.current();
    // Counted until it reaches the connection, which orders it from there on.
    this.unhanded++;
    let counted = true;
    const handed = () => {
      if (counted) this.unhanded--;
      counted = false;
    };
    try {
      const db = await session.ready;
      handed();
      return await call(db);
    } catch (error) {
      handed();
      if (session.ended) session.retired = true;
      throw handlerError(error);
    }
  }

  /**
   * {@link call} that may return the value synchronously: only for an open
   * session with no earlier call still waiting to reach the connection.
   */
  private callNow<T>(call: (db: Connection) => T | Promise<T>): T | Promise<T> {
    const session = this.session;
    const db = session?.opened;
    if (this.unhanded > 0 || session === undefined || db === undefined || session.retired || this.ended) {
      return this.call(async (connection) => call(connection));
    }
    // As in `call`, the failing call retires a session that a failure ended.
    const failure = (error: unknown): unknown => {
      if (session.ended) session.retired = true;
      return handlerError(error);
    };
    let result: T | Promise<T>;
    try {
      result = call(db);
    } catch (error) {
      return Promise.reject(failure(error));
    }
    return result instanceof Promise
      ? result.catch((error: unknown) => {
          throw failure(error);
        })
      : result;
  }

  /** The session, opening a new one if there is none or it was retired. */
  private current(): Session {
    if (this.ended) throw new Error('the handler has ended: its SQL session is closed');
    if (this.session?.retired) this.session.close();
    if (this.session === undefined || this.session.retired) this.session = this.open();
    return this.session;
  }

  private open(): Session {
    // A view applies schema steps only in its session, so a new session lacks them.
    this.ensured.clear();
    const ended = this.host.request.attemptCompletedSignal;
    return new Session(this.start(ended), ended);
  }

  private async start(ended: AbortSignal): Promise<Connection> {
    const { host, view } = this;
    // Escaped so that no key reads as another key's database (a name has no `/`).
    const key = `${host.request.target.service}/${encodeURIComponent(host.key)}`;
    const namespace = this.name === undefined ? key : `${key}/${this.name}`;
    // With a VM, the addon reads and writes the state itself, and no store call crosses into JavaScript.
    const keepAlive = <T>(fn: () => T | Promise<T>) => host.stop.keepAlive(fn);
    let db: Connection;
    if (host.vm !== undefined) db = await openOnVm(namespace, host.vm, { name: this.name, reader: view, keepAlive });
    else if (host.store !== undefined)
      db = await open(namespace, objectStore(host.store, ended, view, this.name), { reader: view });
    else throw new Error('@restatedev/sessions: an attempt has a VM or a store');
    try {
      // A write in a view fails instead of vanishing with the attempt.
      if (view) await db.execute('PRAGMA query_only = 1');
      if (this.hasOutbox) {
        // Make the sends a crash left. A reopen in this attempt skips the sends it already made.
        const left = decodeOutbox(await db.record(OUTBOX));
        for (const outgoing of left) if (!this.made.has(outgoing.id)) this.make(outgoing, true);
        // Emptied immediately, as after a transaction (see the outbox block).
        if (left.length > 0) await this.flush(db);
      }
      // Also in a view, which never stores the steps: a key never written reads as empty tables.
      const own = this.ownSchema();
      if (own) await this.ensureSchemas(db, [own]);
    } catch (error) {
      await db.close();
      throw error;
    }
    return db;
  }

  /**
   * End the session, then settle as the handler did. The handler's error wins
   * (its commits are stored). A failure to end the session fails a handler
   * that succeeded (for example, one that left a transaction open).
   */
  private async endSession<T>(outcome: Outcome<T>): Promise<T> {
    this.ended = true;
    const failed = await this.close().then(
      () => undefined,
      (error: unknown) => ({ error }),
    );
    if ('error' in outcome) throw handlerError(outcome.error);
    if (failed !== undefined) throw handlerError(failed.error);
    return outcome.value;
  }

  /**
   * Close the session. A view only closes. Otherwise the outbox is emptied and
   * the session saved. If a failure ended the session, the object database is
   * opened again, to make the sends a crash left and empty the outbox: no retry
   * may follow (a cancelled invocation), and the next invocation may come after
   * the idempotency retention.
   */
  private async close(): Promise<void> {
    if (this.session === undefined) return;
    const db = await this.session.end();
    if (this.view) return db?.close();
    if (db?.isUsable()) return this.save(db);
    await db?.close().catch(() => {});
    if (!this.hasOutbox) return;
    const again = this.open();
    try {
      await this.save(await again.ready);
    } finally {
      void again.end();
    }
  }

  /** Empty the outbox and save the session. The session closes if that fails. */
  private async save(db: Connection) {
    try {
      if (this.hasOutbox) await this.flush(db);
      await db.save();
    } catch (error) {
      await db.close().catch(() => {});
      throw error;
    }
  }

  /** The object schema. The key's other databases do not get it. */
  private ownSchema(): Schema | undefined {
    return this.name === undefined ? this.config.schema : undefined;
  }

  /** Apply the steps of `schemas` that the database lacks, each schema once per session. */
  private async ensureSchemas(db: Connection, schemas: readonly Schema[]) {
    const lacking = schemas.filter((s) => !this.ensured.has(s.name));
    if (lacking.length === 0) return;
    await apply(db, lacking, { reader: this.view });
    for (const s of lacking) this.ensured.set(s.name, s);
  }

  /** Make the sends of a committed transaction. Each idempotency key makes a repeat a no-op. */
  private make({ id, sends }: Outgoing, again = false) {
    sends.forEach(({ parameter, due, delay, ...send }, index) => {
      this.host.send({
        ...send,
        // Made again after a crash, a delayed send waits only for the rest of its delay.
        ...(delay !== undefined ? { delay: again && due !== undefined ? Math.max(0, due - Date.now()) : delay } : {}),
        parameter: new Uint8Array(Buffer.from(parameter, 'base64')),
        inputSerde: serde.binary,
        idempotencyKey: send.idempotencyKey ?? `transaction/${id}/${index}`,
      });
    });
    this.made.add(id);
  }

  /** The committed outbox minus the sends this attempt made: any later commit stores those first. */
  private async unstored(db: Connection | ConnectionTransaction): Promise<Outgoing[]> {
    return decodeOutbox(await db.record(OUTBOX)).filter(({ id }) => !this.made.has(id));
  }

  /** Empty the outbox with a commit after its sends, so a later open does not make them again. */
  private async flush(db: Connection) {
    if ((await db.record(OUTBOX)).length === 0) return;
    // Read again inside the transaction: sends committed since the read above stay.
    await db.transaction(async (tx) => tx.setRecord(OUTBOX, encodeOutbox(await this.unstored(tx))));
  }
}
