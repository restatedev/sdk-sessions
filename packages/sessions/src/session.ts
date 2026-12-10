// The database of one attempt (`ctx.db`, over database.ts): opened when an
// exclusive attempt starts (a view opens it on first read) and saved when the
// handler ends. Also transactions and their sends (`tx.send`), which commit
// with them: on the VM, inside the commit's atomic group.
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
  type SqlQueryResult,
  type Store,
  type ConnectionTransaction,
} from './database.ts';
import type { AttemptHost } from './host.ts';
import type { VmGroupSend } from './vm.ts';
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
   * Sends that commit with the transaction, and never if it rolls back: on
   * Restate, in the commit's atomic group, so the rows and the sends are
   * stored together or not at all. A delay counts from the commit.
   */
  readonly send: Send;
}

/** What a session object gives its attempts. */
export interface ObjectConfig {
  readonly schema?: Schema;
  /** The serde of a typed client's `tx.send` to a handler that declares none: the `serde` option, JSON by default. */
  readonly serde?: restate.Serde<unknown>;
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
function forBody(tx: ConnectionTransaction): DatabaseWriter {
  return sqlOver((sql, params) => forHandlerNow(tx.queryColumnsNow(sql, params)), handlerError);
}

/**
 * `connection` (opened without the SDK) as a `ctx.db`, for library tests and
 * tools. Its transactions cannot send. `Schema.ensure` works on it.
 */
export function asDatabase(connection: Connection): Database {
  const db: Database = {
    ...sqlOver((sql, params) => connection.queryColumnsNow(sql, params)),
    transaction: (body) => connection.transaction((tx) => body({ ...forBody(tx), send: refusedSend })),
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

/** `tx.send` where a transaction cannot send: in a view, or in a database other than the object database. */
const refusedSend: Send = () => {
  throw new TerminalError("a send of a transaction is an exclusive handler's, in the object's own database");
};

// A transaction's sends commit with it. On the VM they go in the commit's
// atomic group, after its writes (`commitWith`): Restate applies the rows and
// the sends together, or neither, so nothing has to remember them across a
// crash. A transaction that wrote nothing sends in a group of its own, and
// resolves once that is applied. Without the VM (a test's store), they are
// made through the host right after the commit's writes, before its sync
// (`withCommit`).

/** A send of a transaction, its parameter serialized. */
interface PendingSend {
  service: string;
  handler: string;
  key?: string;
  parameter: Uint8Array;
  /** In milliseconds. */
  delay?: number;
  idempotencyKey?: string;
  headers?: Record<string, string>;
}

function pendingSend(send: restate.GenericSend<unknown>): PendingSend {
  const { service, method, key, parameter, inputSerde, delay, idempotencyKey, headers } = send;
  let delayMs: number | undefined;
  if (delay !== undefined) {
    const ms = millisOrDurationToMillis(delay);
    if (!Number.isFinite(ms) || ms < 0) {
      throw new TerminalError(`send delay must be a non-negative finite duration, not ${String(ms)}`, {
        errorCode: 400,
      });
    }
    delayMs = Math.round(ms);
  }
  return {
    service,
    handler: method,
    ...(key !== undefined ? { key } : {}),
    parameter: (inputSerde ?? serde.binary).serialize(parameter),
    ...(delayMs !== undefined ? { delay: delayMs } : {}),
    ...(idempotencyKey !== undefined ? { idempotencyKey } : {}),
    ...(headers !== undefined ? { headers } : {}),
  };
}

/** `send` as the commit's atomic group makes it. */
const groupSend = (send: PendingSend): VmGroupSend => ({
  target: {
    service: send.service,
    handler: send.handler,
    ...(send.key !== undefined ? { key: send.key } : {}),
    ...(send.idempotencyKey !== undefined ? { idempotencyKey: send.idempotencyKey } : {}),
    ...(send.headers !== undefined
      ? { headers: Object.entries(send.headers).map(([key, value]) => ({ key, value })) }
      : {}),
  },
  input: send.parameter,
  ...(send.delay !== undefined ? { delay: send.delay } : {}),
  name: `${send.service}/${send.handler}`,
});

/** How a handler ended. */
type Outcome<T> = { value: T } | { error: unknown };

/** The attempt behind a `ctx.db`, for {@link database}. */
const ATTEMPT = new Link<Attempt>('database');

const DATABASE_NAME = /^[\w.-]{1,64}$/;

/**
 * The key's database `name`, separate from `ctx.db` (`db`): for a library
 * whose tables must be alone. It opens on first use and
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
  private readonly sends: PendingSend[] = [];
  private open = true;
  readonly send: Send;

  constructor(fallback?: restate.Serde<unknown>) {
    this.send = sendOf((send) => {
      if (!this.open) throw new TerminalError('the transaction has ended: send from inside its body');
      this.sends.push(pendingSend(send));
    }, fallback);
  }

  /** The body ended: the transaction's sends. */
  close(): PendingSend[] {
    this.open = false;
    return this.sends;
  }
}

/** What a call on a session the attempt's end closed fails with: the addon's text for a closed database. */
const CLOSED = 'the database is closed';

/**
 * One session of the attempt database. A failed open or a failed request ends
 * it. It closes when the attempt ends, unless {@link end} was called first:
 * at once here (`closed`), so that no later call reaches the addon, whose own
 * close runs later, on its threads.
 */
class Session {
  readonly ready: Promise<Connection>;
  /** Set by the call that fails on an ended session: the next call opens a new one. */
  retired = false;
  /** The attempt's end once it ended, and whether it ends this session (one opened once it is over never opens). */
  private readonly over: () => Error | undefined;
  private readonly endsIt: boolean;
  private connection: Connection | undefined;
  get opened(): Connection | undefined {
    return this.connection;
  }
  private failed = false;
  private release: () => void;

  constructor(ready: Promise<Connection>, ended: AbortSignal, over: () => Error | undefined) {
    this.ready = ready;
    this.over = over;
    // A session opened once the attempt is over never opens (`Attempt.start`): its calls fail with the end's error.
    this.endsIt = over() === undefined;
    this.release = this.endsIt
      ? onEnd(ended, () => void this.ready.then((db) => db.close()).catch(() => {}))
      : () => {};
    void this.track();
  }

  /**
   * Whether the attempt ended while the session was open: a call from then on is refused here ({@link refuse}),
   * whatever runs first as the attempt ends, the addon's close or an abort listener of the handler (of the stop
   * signal too, which aborts first).
   */
  get closed(): boolean {
    return this.endsIt && this.over() !== undefined;
  }

  /** The error of a call made once the attempt ended, which retires the session: the next call opens a new one. */
  refuse(): Error {
    this.retired = true;
    return new Error(CLOSED);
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

  private async track() {
    try {
      this.connection = await this.ready;
    } catch {
      this.failed = true;
    }
  }
}

/**
 * The SQL session of an attempt, shared by everything the handler does. With
 * `name`, it is the key's database `name` ({@link database}), which has no
 * object schema and whose transactions cannot send.
 */
export class Attempt {
  readonly db: Database;
  private readonly host: AttemptHost;
  private readonly view: boolean;
  private readonly config: ObjectConfig;
  private readonly name: string | undefined;
  /** Only the object database of an exclusive handler has transactions that send. */
  private readonly sends: boolean;
  private readonly databases = new Map<string, Attempt>();
  private session: Session | undefined;
  /** Calls that have not reached the connection yet: see {@link callNow}. */
  private unhanded = 0;
  /** Schemas applied in this session. A view applies them only in its session. */
  private readonly ensured = new Map<string, Schema>();
  private ended = false;
  /** {@link end} began: the other databases are ending. */
  private ending = false;

  constructor(host: AttemptHost, view: boolean, config: ObjectConfig = {}, name?: string) {
    this.host = host;
    this.view = view;
    this.config = config;
    this.name = name;
    this.sends = !view && name === undefined;
    const base = sqlOver((sql, params) => {
      // A statement's commit is inside the span it is called in, as a transaction's is (see `commitSends`).
      const parentSpan = host.driver?.currentSpan;
      return this.askedNow(() => this.callNow((db) => db.queryColumnsNow(sql, params, parentSpan)));
    }, handlerError);
    this.db = {
      ...base,
      transaction: (body) => this.asked(() => this.transaction(body)),
    };
    ensuring(this.db, (schemas) => this.asked(() => this.call((db) => this.ensureSchemas(db, schemas))));
    ATTEMPT.on(this.db, this);
  }

  /**
   * The rows of one statement with its column names, on the object database,
   * or on the key's database `name`: for `__query` (query.ts).
   */
  async queryColumns(sql: string, params?: SqlParam[], name?: string): Promise<SqlQueryResult> {
    if (name === undefined) return this.askedNow(() => this.callNow((db) => db.queryColumnsNow(sql, params)));
    if (!DATABASE_NAME.test(name)) {
      throw new TerminalError(`${JSON.stringify(name)} is not a database name`, { errorCode: 400 });
    }
    this.database(name);
    return this.databases.get(name)!.queryColumns(sql, params);
  }

  /** See {@link database}. */
  database(name: string): Database {
    if (this.ended || this.ending) throw new Error('the handler has ended: its SQL session is closed');
    let other = this.databases.get(name);
    if (other === undefined) this.databases.set(name, (other = new Attempt(this.host, this.view, this.config, name)));
    return other.db;
  }

  /**
   * Fail with an owed cancellation before anything runs (see stop.ts). Only
   * handler calls pass here: failing the session's own work (the open, the
   * object's schema, the save) would deliver the cancellation to nobody, or
   * report a committed transaction as cancelled.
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

  /**
   * Open the object database as an exclusive attempt starts, rather than on
   * its first call: its head is read and the object schema applied while the
   * handler gets going.
   */
  openNow() {
    if (this.sends && this.session === undefined) this.current().ready.catch(() => {});
  }

  /** The handler ended with `outcome`. The key's other databases end first, as the handler left them. */
  async end<T>(outcome: Outcome<T>): Promise<T> {
    // None opens from here: nothing would end it.
    this.ending = true;
    const databases = await Promise.allSettled([...this.databases.values()].map((d) => d.end({ value: undefined })));
    const value = await this.endSession(outcome);
    const failed = databases.find((d) => d.status === 'rejected');
    if (failed) throw failed.reason;
    return value;
  }

  /**
   * `body` as one transaction. In the object database of an exclusive
   * handler, its sends commit with it (see the block above `PendingSend`).
   */
  private async transaction<T>(body: (tx: Transaction) => Promise<T>): Promise<T> {
    return this.call((db) =>
      db.transaction(async (handle) => {
        const sends = this.sends ? new Sends(this.config.serde) : undefined;
        const tx: Transaction = { ...forBody(handle), send: sends?.send ?? refusedSend };
        let made: PendingSend[] = [];
        let result: T;
        try {
          result = await body(tx);
        } finally {
          made = sends?.close() ?? [];
        }
        this.commitSends(handle, made);
        return result;
      }),
    );
  }

  /**
   * Have the commit of `handle` make `sends` (none but in the object database of an exclusive handler): in its
   * atomic group on the VM, inside the span the handler's code is in, else through the host.
   */
  private commitSends(handle: ConnectionTransaction, sends: PendingSend[]) {
    const { host } = this;
    if (host.vm !== undefined) {
      // A transaction opens no span of its own: its group is inside the span the handler's code is in, if any.
      const parentSpan = host.driver?.currentSpan;
      handle.commitWith({ sends: sends.map(groupSend), ...(parentSpan !== undefined ? { parentSpan } : {}) });
      return;
    }
    if (sends.length === 0) return;
    handle.withCommit(() => {
      for (const { handler, parameter, ...send } of sends) {
        host.send({ ...send, method: handler, parameter, inputSerde: serde.binary });
      }
    });
  }

  /**
   * Run `call`, opening the session on first use. A call that fails on an
   * ended session retires it, and the next call opens a new one. So a failed
   * open at attempt start fails the first call.
   */
  private async call<T>(call: (db: Connection) => Promise<T>): Promise<T> {
    const session = this.current();
    // The attempt has ended: the call does not run.
    if (session.closed) throw session.refuse();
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
      if (session.closed) throw session.refuse();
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
    if (session?.closed === true && !session.retired && !this.ended) return Promise.reject(session.refuse());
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
    const holder: { session?: Session } = {};
    const refused = () => (holder.session?.closed ? holder.session.refuse() : undefined);
    return (holder.session = new Session(this.start(refused), ended, this.over));
  }

  /** The error the attempt ended with, once it ended: from the stop signal's end on (S-12). */
  private readonly over = (): Error | undefined => {
    const ended = this.host.request.attemptCompletedSignal;
    return this.host.stop.over ?? (ended.aborted ? (ended.reason as Error) : undefined);
  };

  private async start(refused: () => Error | undefined): Promise<Connection> {
    const { host, view } = this;
    const ended = host.request.attemptCompletedSignal;
    // An attempt that is over opens no session, nor goes on opening one: the call fails as the attempt ended.
    const stopIfOver = () => {
      const over = this.over();
      if (over !== undefined) throw over;
    };
    stopIfOver();
    // Escaped so that no key reads as another key's database (a name has no `/`).
    const key = `${host.request.target.service}/${encodeURIComponent(host.key)}`;
    const namespace = this.name === undefined ? key : `${key}/${this.name}`;
    // With a VM, the addon reads and writes the state itself, and no store call crosses into JavaScript.
    const keepAlive = <T>(fn: () => T | Promise<T>) => host.stop.keepAlive(fn);
    let db: Connection;
    if (host.vm !== undefined) {
      try {
        db = await openOnVm(namespace, host.vm, { name: this.name, reader: view, keepAlive, refused });
      } catch (error) {
        // The VM refuses the open of an attempt that is over: it fails as the attempt ended.
        throw ended.aborted ? (ended.reason as Error) : error;
      }
    } else if (host.store !== undefined)
      db = await open(namespace, objectStore(host.store, ended, view, this.name), { reader: view, refused });
    else throw new Error('@restatedev/sessions: an attempt has a VM or a store');
    try {
      // A write in a view fails instead of vanishing with the attempt.
      if (view) await db.execute('PRAGMA query_only = 1');
      // Also in a view, which never stores the steps: a key never written reads as empty tables.
      const own = this.ownSchema();
      if (own) await this.ensureSchemas(db, [own]);
      stopIfOver();
    } catch (error) {
      await db.close();
      throw this.over() ?? error;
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
   * Close the session. A view only closes. Otherwise the session is saved; one
   * that a failure ended closes, and what it committed is stored as it was.
   */
  private async close(): Promise<void> {
    if (this.session === undefined) return;
    const db = await this.session.end();
    if (this.view) return db?.close();
    // The attempt has ended (read once the session ended, which takes a while): nothing it saves would be stored.
    if (this.session.closed) return db?.close().catch(() => {});
    if (db?.isUsable()) return this.save(db);
    await db?.close().catch(() => {});
  }

  /** Save the session. The session closes if that fails. */
  private async save(db: Connection) {
    try {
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
}
