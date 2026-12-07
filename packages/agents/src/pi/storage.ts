import type { Database, DatabaseWriter } from '@restatedev/sessions';
import {
  SqliteStorage,
  type SqliteDatabase,
  type SqliteExecutor,
  type SqliteValue,
} from '@earendil-works/pi-durable/storage/sqlite';

class Executor<D extends DatabaseWriter = DatabaseWriter> implements SqliteExecutor {
  protected readonly db: D;

  constructor(db: D) {
    this.db = db;
  }

  async exec(sql: string): Promise<void> {
    await this.db.execute(sql);
  }

  async run(sql: string, ...params: SqliteValue[]): Promise<void> {
    await this.db.execute(sql, params);
  }

  async runCounted(sql: string, ...params: SqliteValue[]): Promise<number> {
    // Queue both statements synchronously so concurrent callers inside a transaction cannot interleave.
    const [, row] = await Promise.all([
      this.db.execute(sql, params),
      this.db.get<{ n: number }>('SELECT changes() AS n'),
    ]);
    return row!.n;
  }

  get<T extends object>(sql: string, ...params: SqliteValue[]): Promise<T | undefined> {
    return this.db.get<T>(sql, params);
  }

  all<T extends object>(sql: string, ...params: SqliteValue[]): Promise<T[]> {
    return this.db.query<T>(sql, params);
  }
}

/** pi-durable's `SqliteDatabase` facade over a session object's SQL database (`ctx.db`). */
export class SqlDatabase extends Executor<Database> implements SqliteDatabase {
  transaction<T>(callback: (tx: SqliteExecutor) => Promise<T>): Promise<T> {
    return this.db.transaction((tx) => callback(new Executor(tx)));
  }

  // Group statement and `changes()` so no statement comes between them.
  override runCounted(sql: string, ...params: SqliteValue[]): Promise<number> {
    return this.transaction((tx) => tx.runCounted(sql, ...params));
  }

  async close(): Promise<void> {}
}

/** Open pi-durable's `SqliteStorage` on `db` under its own table prefix (`restate_pi_` by default). */
export function openStorage(db: Database, prefix = 'restate_pi_'): Promise<SqliteStorage> {
  return SqliteStorage.open(new SqlDatabase(db), { prefix });
}
