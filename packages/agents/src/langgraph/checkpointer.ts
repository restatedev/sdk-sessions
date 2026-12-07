import type { RunnableConfig } from '@langchain/core/runnables';
import {
  BaseCheckpointSaver,
  TASKS,
  WRITES_IDX_MAP,
  compareWritesSortKeys,
  copyCheckpoint,
  maxChannelVersion,
  writesSortKey,
  type Checkpoint,
  type CheckpointListOptions,
  type CheckpointMetadata,
  type CheckpointPendingWrite,
  type CheckpointTuple,
  type PendingWrite,
  type SerializerProtocol,
} from '@langchain/langgraph-checkpoint';
import type { Database, DatabaseReader, SessionContext, SqlValue } from '@restatedev/sessions';

/** Key under `config.configurable` carrying the run's `SessionContext` (invisible to JSON/Object.entries/metadata). */
export const CONTEXT = Symbol.for('@restatedev/agents/langgraph/context');

const ctxOf = (config?: { configurable?: object }) =>
  config?.configurable ? (config.configurable as { [CONTEXT]?: SessionContext })[CONTEXT] : undefined;

/**
 * Read the current invocation's `SessionContext` from a tool's or node's run config. A tool or node that starts once
 * its run was stopped gets none: it throws the stop's reason, so nothing acts after a cancellation.
 */
export function sessionContext(config?: { configurable?: object; signal?: AbortSignal }): SessionContext {
  const ctx = ctxOf(config);
  if (!ctx) throw new Error('sessionContext: no session context in config; run through ask() or runConfig()');
  if (config?.signal?.aborted) throw config.signal.reason ?? new Error('Aborted');
  return ctx;
}

const HAS_TABLES = "SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'langgraph_checkpoints'";

const CREATE_CHECKPOINTS = `CREATE TABLE IF NOT EXISTS langgraph_checkpoints (
  thread_id TEXT NOT NULL, checkpoint_ns TEXT NOT NULL DEFAULT '', checkpoint_id TEXT NOT NULL,
  parent_checkpoint_id TEXT, type TEXT, checkpoint BLOB, metadata BLOB,
  PRIMARY KEY (thread_id, checkpoint_ns, checkpoint_id))`;

const CREATE_WRITES = `CREATE TABLE IF NOT EXISTS langgraph_writes (
  thread_id TEXT NOT NULL, checkpoint_ns TEXT NOT NULL DEFAULT '', checkpoint_id TEXT NOT NULL,
  task_id TEXT NOT NULL, task_path TEXT NOT NULL DEFAULT '', idx INTEGER NOT NULL,
  channel TEXT NOT NULL, type TEXT, value BLOB,
  PRIMARY KEY (thread_id, checkpoint_ns, checkpoint_id, task_id, idx))`;

const SELECT_CHECKPOINT =
  'SELECT thread_id, checkpoint_ns, checkpoint_id, parent_checkpoint_id, type, checkpoint, metadata FROM langgraph_checkpoints';

interface WriteRow {
  task_id: string;
  task_path: string;
  idx: number;
  channel: string;
  type: string | null;
  value: Uint8Array | null;
}

interface CheckpointRow {
  thread_id: string;
  checkpoint_ns: string;
  checkpoint_id: string;
  parent_checkpoint_id: string | null;
  type: string | null;
  checkpoint: Uint8Array | null;
  metadata: Uint8Array | null;
}

/** Zero-copy view so a Node Buffer from SQLite comes back from `loadsTyped('bytes', …)` as a plain `Uint8Array`. */
const asBytes = (value: Uint8Array | null) =>
  value ? new Uint8Array(value.buffer, value.byteOffset, value.byteLength) : new Uint8Array();

/** Sort pending writes in JS so order matches live execution regardless of SQL collation. */
const sortWrites = (rows: WriteRow[]) =>
  rows
    .map((row) => ({ key: writesSortKey(row.task_path, row.task_id, row.idx), row }))
    .toSorted((a, b) => compareWritesSortKeys(a.key, b.key))
    .map(({ row }) => row);

/** LangGraph checkpointer backed by the run's session database (or an explicit database for direct reads/deletes). */
export class SqlCheckpointSaver extends BaseCheckpointSaver {
  readonly #db: Database | DatabaseReader | undefined;
  readonly #ready = new WeakMap<Database | DatabaseReader, Promise<void>>();

  constructor(db?: Database | DatabaseReader, serde?: SerializerProtocol) {
    super(serde);
    this.#db = db;
  }

  #dbOf(config?: RunnableConfig): Database | DatabaseReader {
    const db = ctxOf(config)?.db ?? this.#db;
    if (!db) throw new Error('SqlCheckpointSaver: no database in run config or constructor');
    return db;
  }

  #writer(config?: RunnableConfig): Database {
    const db = this.#dbOf(config);
    if (!('transaction' in db)) throw new Error("SqlCheckpointSaver: a view's database reads only");
    return db;
  }

  async #tablesExist(db: Database | DatabaseReader): Promise<boolean> {
    const ready = this.#ready.get(db);
    if (ready) {
      await ready;
      return true;
    }
    const row = await db.get(HAS_TABLES);
    if (row !== undefined) this.#ready.set(db, Promise.resolve());
    return row !== undefined;
  }

  async #createTables(db: Database): Promise<void> {
    try {
      if ((await db.get(HAS_TABLES)) !== undefined) return;
      await db.transaction(async (tx) => {
        await tx.execute(CREATE_CHECKPOINTS);
        await tx.execute(CREATE_WRITES);
      });
    } catch (error) {
      this.#ready.delete(db);
      throw error;
    }
  }

  async #ensureTables(config: RunnableConfig): Promise<Database> {
    const db = this.#writer(config);
    let ready = this.#ready.get(db);
    if (!ready) {
      ready = this.#createTables(db);
      this.#ready.set(db, ready);
    }
    await ready;
    return db;
  }

  async #toTuple(
    db: Database | DatabaseReader,
    row: CheckpointRow,
    givenConfig?: RunnableConfig,
  ): Promise<CheckpointTuple> {
    const writes = await db.query<WriteRow>(
      `SELECT task_id, task_path, idx, channel, type, value FROM langgraph_writes
       WHERE thread_id = ? AND checkpoint_ns = ? AND checkpoint_id = ?`,
      [row.thread_id, row.checkpoint_ns, row.checkpoint_id],
    );
    const pendingWrites = await Promise.all(
      sortWrites(writes).map(async (w): Promise<CheckpointPendingWrite> => [
        w.task_id,
        w.channel,
        await this.serde.loadsTyped(w.type ?? 'json', asBytes(w.value)),
      ]),
    );
    const checkpoint = (await this.serde.loadsTyped(row.type ?? 'json', asBytes(row.checkpoint))) as Checkpoint;
    if (checkpoint.v < 4 && row.parent_checkpoint_id !== null) {
      const sends = await db.query<{ type: string | null; value: Uint8Array | null }>(
        `SELECT type, value FROM langgraph_writes
         WHERE thread_id = ? AND checkpoint_ns = ? AND checkpoint_id = ? AND channel = '${TASKS}'
         ORDER BY task_id, idx`,
        [row.thread_id, row.checkpoint_ns, row.parent_checkpoint_id],
      );
      checkpoint.channel_values ??= {};
      checkpoint.channel_values[TASKS] = await Promise.all(
        sends.map(({ type, value }) => this.serde.loadsTyped(type ?? 'json', asBytes(value))),
      );
      const versions = Object.values(checkpoint.channel_versions);
      checkpoint.channel_versions[TASKS] =
        versions.length > 0 ? maxChannelVersion(...versions) : this.getNextVersion(undefined);
    }
    const base = { thread_id: row.thread_id, checkpoint_ns: row.checkpoint_ns };
    return {
      config: givenConfig ?? { configurable: { ...base, checkpoint_id: row.checkpoint_id } },
      checkpoint,
      metadata: (await this.serde.loadsTyped(row.type ?? 'json', asBytes(row.metadata))) as CheckpointMetadata,
      parentConfig: row.parent_checkpoint_id
        ? { configurable: { ...base, checkpoint_id: row.parent_checkpoint_id } }
        : undefined,
      pendingWrites,
    };
  }

  async getTuple(config: RunnableConfig): Promise<CheckpointTuple | undefined> {
    const db = this.#dbOf(config);
    const { thread_id, checkpoint_ns = '', checkpoint_id } = config.configurable ?? {};
    if (thread_id === undefined || thread_id === null || thread_id === '') return undefined;
    if (!(await this.#tablesExist(db))) return undefined;
    const args: SqlValue[] = [String(thread_id), checkpoint_ns as string];
    if (checkpoint_id) args.push(checkpoint_id as string);
    const row = await db.get<CheckpointRow>(
      `${SELECT_CHECKPOINT} WHERE thread_id = ? AND checkpoint_ns = ? ${checkpoint_id ? 'AND checkpoint_id = ?' : 'ORDER BY checkpoint_id DESC LIMIT 1'}`,
      args,
    );
    return row === undefined ? undefined : this.#toTuple(db, row, checkpoint_id ? config : undefined);
  }

  async *list(config: RunnableConfig, options?: CheckpointListOptions): AsyncGenerator<CheckpointTuple> {
    const db = this.#dbOf(config);
    if (!(await this.#tablesExist(db))) return;
    const { limit, before, filter } = options ?? {};
    const { thread_id, checkpoint_ns, checkpoint_id } = config.configurable ?? {};
    const where: string[] = [];
    const args: SqlValue[] = [];
    if (thread_id) {
      where.push('thread_id = ?');
      args.push(thread_id as string);
    }
    if (checkpoint_ns !== undefined && checkpoint_ns !== null) {
      where.push('checkpoint_ns = ?');
      args.push(checkpoint_ns as string);
    }
    if (checkpoint_id) {
      where.push('checkpoint_id = ?');
      args.push(checkpoint_id as string);
    }
    if (before?.configurable?.checkpoint_id !== undefined) {
      where.push('checkpoint_id < ?');
      args.push(before.configurable.checkpoint_id as string);
    }
    for (const [key, value] of Object.entries(filter ?? {})) {
      if (value === undefined) continue;
      where.push('jsonb(CAST(metadata AS TEXT))->? = ?');
      args.push(`$.${JSON.stringify(key)}`, JSON.stringify(value));
    }
    let sql = SELECT_CHECKPOINT;
    if (where.length > 0) sql += ` WHERE ${where.join(' AND ')}`;
    sql += ' ORDER BY checkpoint_id DESC';
    if (limit !== undefined) {
      if (!Number.isInteger(limit) || limit < 0) throw new Error(`Invalid checkpoint list limit: ${String(limit)}`);
      sql += ' LIMIT ?';
      args.push(limit);
    }
    for (const row of await db.query<CheckpointRow>(sql, args)) yield await this.#toTuple(db, row);
  }

  async put(config: RunnableConfig, checkpoint: Checkpoint, metadata: CheckpointMetadata): Promise<RunnableConfig> {
    if (!config.configurable) throw new Error('Empty configuration supplied.');
    const {
      thread_id: threadId,
      checkpoint_ns: checkpointNs = '',
      checkpoint_id: parentId = null,
    } = config.configurable;
    if (!threadId) throw new Error('Missing "thread_id" field in passed "config.configurable".');
    const db = await this.#ensureTables(config);
    const [[type1, serializedCheckpoint], [type2, serializedMetadata]] = await Promise.all([
      this.serde.dumpsTyped(copyCheckpoint(checkpoint)),
      this.serde.dumpsTyped(metadata),
    ]);
    if (type1 !== type2) throw new Error('Failed to serialize checkpoint and metadata to the same type.');
    await db.execute(
      `INSERT OR REPLACE INTO langgraph_checkpoints
       (thread_id, checkpoint_ns, checkpoint_id, parent_checkpoint_id, type, checkpoint, metadata)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
      [
        threadId as string,
        checkpointNs as string,
        checkpoint.id,
        parentId as string | null,
        type1,
        serializedCheckpoint,
        serializedMetadata,
      ],
    );
    return { configurable: { thread_id: threadId, checkpoint_ns: checkpointNs, checkpoint_id: checkpoint.id } };
  }

  async putWrites(config: RunnableConfig, writes: PendingWrite[], taskId: string, taskPath?: string): Promise<void> {
    if (!config.configurable) throw new Error('Empty configuration supplied.');
    const { thread_id: threadId, checkpoint_ns: checkpointNs = '', checkpoint_id: checkpointId } = config.configurable;
    if (!threadId) throw new Error('Missing thread_id field in config.configurable.');
    if (!checkpointId) throw new Error('Missing checkpoint_id field in config.configurable.');
    const db = await this.#ensureTables(config);
    const conflict = writes.every(([channel]) => channel in WRITES_IDX_MAP) ? 'OR REPLACE' : 'OR IGNORE';
    const rows = await Promise.all(
      writes.map(async ([channel, value], idx): Promise<SqlValue[]> => {
        const [type, serialized] = await this.serde.dumpsTyped(value);
        return [
          threadId as string,
          checkpointNs as string,
          checkpointId as string,
          taskId,
          taskPath ?? '',
          WRITES_IDX_MAP[channel] ?? idx,
          channel,
          type,
          serialized,
        ];
      }),
    );
    await db.transaction(async (tx) => {
      for (const row of rows) {
        await tx.execute(
          `INSERT ${conflict} INTO langgraph_writes
           (thread_id, checkpoint_ns, checkpoint_id, task_id, task_path, idx, channel, type, value)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          row,
        );
      }
    });
  }

  async deleteThread(threadId: string): Promise<void> {
    const db = this.#writer();
    if (!(await this.#tablesExist(db))) return;
    await db.transaction(async (tx) => {
      await tx.execute('DELETE FROM langgraph_checkpoints WHERE thread_id = ?', [threadId]);
      await tx.execute('DELETE FROM langgraph_writes WHERE thread_id = ?', [threadId]);
    });
  }
}
