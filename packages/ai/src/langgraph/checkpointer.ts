// A LangGraph checkpointer in the key's database: `SqlCheckpointSaver`, over a
// database session (`ctx.db`, with `values`, `execute` and `transaction(body)`).
// Values are stored as LangGraph's serializer writes them, in three tables:
// - `restate_langgraph_checkpoints`: each checkpoint, without channel values.
// - `restate_langgraph_channel_values`: each channel's value per version, stored
//   when a step changes it, so a step stores only what changed, not the whole
//   state. Versions are unique (a count and a random part): a fork from an
//   earlier checkpoint reuses the counts, and must not overwrite the values of
//   the branch it forked from.
// - `restate_langgraph_writes`: the pending writes of each checkpoint's tasks,
//   read back in the order live execution applies them (`writesSortKey`).
//
// Each `put` is one SQL transaction, so a step is stored whole. Operations run
// one at a time, in call order. A `putWrites` is held pending. If its step's
// `put` comes in the same macrotask (it does when the step's last task has just
// finished), the writes and the checkpoint commit in one transaction, so a step
// is stored before any task of the next starts. Otherwise the pending writes
// commit on their own at the end of the macrotask: a finished task is stored
// while its siblings run, and does not run again after a crash. Reads, `prune`
// and `deleteThread` store what is pending first. A failed commit rejects the
// promises of what it carried, nothing is stored again, and the retry goes on
// from what is stored.
//
// `history: 'latest'` makes each `put` drop earlier checkpoints, except those needed
// to rebuild a `DeltaChannel` (`#kept`): a thread then stores its state once, not per step.
import { randomUUID } from 'node:crypto';
import type { RunnableConfig } from '@langchain/core/runnables';
import {
  BaseCheckpointSaver,
  copyCheckpoint,
  maxChannelVersion,
  TASKS,
  compareWritesSortKeys,
  WRITES_IDX_MAP,
  writesSortKey,
  type ChannelVersions,
  type Checkpoint,
  type CheckpointListOptions,
  type CheckpointMetadata,
  type CheckpointPendingWrite,
  type CheckpointTuple,
  type PendingWrite,
  type SerializerProtocol,
} from '@langchain/langgraph-checkpoint';
import type { DatabaseReader, DatabaseWriter, Database, SqlValue } from '@restatedev/sessions';
import { Schema } from '@restatedev/sessions/internal';

const SCHEMA = new Schema('restate-ai.langgraph', [
  `CREATE TABLE restate_langgraph_checkpoints (
    thread_id TEXT NOT NULL,
    checkpoint_ns TEXT NOT NULL,
    checkpoint_id TEXT NOT NULL,
    parent_checkpoint_id TEXT,
    type TEXT NOT NULL,
    checkpoint BLOB NOT NULL,
    metadata BLOB NOT NULL,
    PRIMARY KEY (thread_id, checkpoint_ns, checkpoint_id)
  )`,
  `CREATE TABLE restate_langgraph_channel_values (
    thread_id TEXT NOT NULL,
    checkpoint_ns TEXT NOT NULL,
    channel TEXT NOT NULL,
    version TEXT NOT NULL,
    type TEXT NOT NULL,
    value BLOB,
    PRIMARY KEY (thread_id, checkpoint_ns, channel, version)
  )`,
  `CREATE TABLE restate_langgraph_writes (
    thread_id TEXT NOT NULL,
    checkpoint_ns TEXT NOT NULL,
    checkpoint_id TEXT NOT NULL,
    task_id TEXT NOT NULL,
    idx INTEGER NOT NULL,
    channel TEXT NOT NULL,
    type TEXT NOT NULL,
    value BLOB NOT NULL,
    task_path TEXT,
    PRIMARY KEY (thread_id, checkpoint_ns, checkpoint_id, task_id, idx)
  )`,
]);

const COLUMNS = 'thread_id, checkpoint_ns, checkpoint_id, parent_checkpoint_id, type, checkpoint, metadata';

type CheckpointRow = [
  threadId: string,
  ns: string,
  checkpointId: string,
  parentId: string | null,
  type: string,
  checkpoint: Uint8Array,
  metadata: Uint8Array,
];

// The stored type of a channel that a step emptied.
const EMPTY = 'empty';

/** Whether `actual` has every field of `expected`, recursively (a metadata filter). */
function matches(actual: unknown, expected: unknown): boolean {
  if (expected === null || typeof expected !== 'object') return actual === expected;
  if (actual === null || typeof actual !== 'object') return false;
  if (Array.isArray(expected) !== Array.isArray(actual)) return false;
  if (Array.isArray(expected) && expected.length !== (actual as unknown[]).length) return false;
  return Object.entries(expected).every(([key, value]) => matches((actual as Record<string, unknown>)[key], value));
}

/**
 * `versions` as SQL rows `(VALUES (?, ?), …)` to match `(channel, version)`
 * against, with their parameters. Not an `OR` per pair: the database refuses
 * an expression more than 100 deep, and a graph may have more channels.
 */
function pairs(versions: [string, unknown][]): [string, string[]] {
  return [
    `(VALUES ${versions.map(() => '(?, ?)').join(', ')})`,
    versions.flatMap(([channel, version]) => [channel, String(version)]),
  ];
}

const TABLES = ['restate_langgraph_checkpoints', 'restate_langgraph_channel_values', 'restate_langgraph_writes'];

/** A checkpoint the latest of its thread needs (see `#kept`). `counted`: its delta channels not snapshotted here. */
interface Needed {
  id: string;
  parent: string | null;
  versions: ChannelVersions;
  counted: Set<string>;
}

function needed(
  id: string,
  parent: string | null,
  checkpoint: Pick<Checkpoint, 'channel_versions'>,
  metadata: unknown,
) {
  const versions = checkpoint.channel_versions ?? {};
  const counters = (metadata as { counters_since_delta_snapshot?: object } | undefined)?.counters_since_delta_snapshot;
  // A channel missing from `channel_versions` was never written, so there is nothing to rebuild.
  return { id, parent, versions, counted: new Set(Object.keys(counters ?? {}).filter((c) => c in versions)) };
}

/** Deletes what thread `threadId` (namespace `ns`) stores besides the checkpoints `kept` and their values. */
async function dropEarlier(tx: DatabaseWriter, threadId: string, ns: string, kept: Needed[]) {
  const thread = [threadId, ns];
  const ids = kept.map((checkpoint) => checkpoint.id);
  for (const table of ['restate_langgraph_checkpoints', 'restate_langgraph_writes']) {
    await tx.execute(
      `DELETE FROM ${table} WHERE thread_id = ? AND checkpoint_ns = ? AND checkpoint_id NOT IN (${ids.map(() => '?').join(', ')})`,
      [...thread, ...ids],
    );
  }
  const versions = new Map<string, [string, unknown]>();
  for (const checkpoint of kept) {
    for (const [channel, version] of Object.entries(checkpoint.versions)) {
      versions.set(`${channel}\u0000${String(version)}`, [channel, version]);
    }
  }
  if (versions.size === 0) {
    await tx.execute('DELETE FROM restate_langgraph_channel_values WHERE thread_id = ? AND checkpoint_ns = ?', thread);
    return;
  }
  const [rows, params] = pairs([...versions.values()]);
  await tx.execute(
    `DELETE FROM restate_langgraph_channel_values WHERE thread_id = ? AND checkpoint_ns = ? AND (channel, version) NOT IN ${rows}`,
    [...thread, ...params],
  );
}

/** One `putWrites` call: its rows (still serializing), and the promise to settle once they are stored. */
interface PendingWrites {
  verb: string;
  rows: Promise<SqlValue[][]>;
  stored: PromiseWithResolvers<void>;
}

function settle(writes: PendingWrites[], error?: { error: unknown }) {
  for (const { stored } of writes) {
    if (error) stored.reject(error.error);
    else stored.resolve();
  }
}

/**
 * A LangGraph checkpointer that stores threads in the database session `db`
 * (see the top of this file). A `putWrites` promise resolves once its writes
 * are stored, so awaiting it, as LangGraph does before a run ends, is enough.
 */
export class SqlCheckpointSaver extends BaseCheckpointSaver {
  #db: Database | DatabaseReader;
  #latest: boolean;
  #metadata: Record<string, unknown>;
  /** With `history: 'latest'`: per `[thread, namespace]`, what the last `put` kept, newest first (see `#kept`). */
  #needed = new Map<string, Needed[]>();
  #ready: Promise<void> | undefined;
  #tail: Promise<unknown> = Promise.resolve();
  /** The writes of tasks that no operation has taken yet, in the order LangGraph called `putWrites`. */
  #pending: PendingWrites[] = [];
  #timer: NodeJS.Immediate | undefined;

  /**
   * `db`: `ctx.db`, or a view's read-only database. `history`: keep `all`
   * checkpoints (the default) or only the `latest`. `serde`: LangGraph's
   * serializer, its default if omitted. `metadata`: added to each checkpoint's
   * metadata (LangGraph's JavaScript runs do not store their config).
   */
  constructor(
    db: Database | DatabaseReader,
    {
      history = 'all',
      serde,
      metadata = {},
    }: { history?: 'all' | 'latest'; serde?: SerializerProtocol; metadata?: Record<string, unknown> } = {},
  ) {
    super(serde);
    this.#db = db;
    this.#latest = history === 'latest';
    this.#metadata = metadata;
  }

  /**
   * The count plus one, zero-padded so versions compare like their counts, and
   * a random part, so branches never share a version. A string: LangGraph
   * compares string versions as strings, though `compile` types them as numbers.
   */
  override getNextVersion(current: number | undefined): number {
    const count = current === undefined ? 0 : Number.parseInt(String(current).split('.')[0]!, 10);
    return `${String(count + 1).padStart(32, '0')}.${randomUUID()}` as unknown as number;
  }

  get #writer(): Database {
    if (!('transaction' in this.#db)) throw new Error("SqlCheckpointSaver: a view's database reads only");
    return this.#db;
  }

  /** The schema, ensured once. A failed ensure is not kept: the next operation tries again. */
  #ensured(): Promise<void> {
    if (this.#ready === undefined) {
      const ready = SCHEMA.ensure(this.#db);
      this.#ready = ready;
      ready.catch(() => {
        if (this.#ready === ready) this.#ready = undefined;
      });
    }
    return this.#ready;
  }

  #serial<T>(operation: () => Promise<T>): Promise<T> {
    const result = this.#tail.then(() => this.#ensured()).then(operation);
    this.#tail = result.catch(() => {});
    return result;
  }

  /** Takes the pending writes, which the caller must store in order, and cancels the end-of-macrotask store. */
  #take(): PendingWrites[] {
    if (this.#timer) clearImmediate(this.#timer);
    this.#timer = undefined;
    return this.#pending.splice(0);
  }

  async #store(tx: DatabaseWriter, writes: PendingWrites[]) {
    for (const { verb, rows } of writes) {
      for (const row of await rows) {
        await tx.execute(
          `${verb} INTO restate_langgraph_writes (thread_id, checkpoint_ns, checkpoint_id, task_id, idx, channel, type, value, task_path) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          row,
        );
      }
    }
  }

  /** Stores what is pending in its own transaction, in order with the other operations. */
  #storePending(): void {
    const writes = this.#take();
    if (writes.length === 0) return;
    this.#serial(async () => {
      // Serialize before the transaction opens, as `put` does.
      await Promise.all(writes.map(({ rows }) => rows));
      await this.#writer.transaction((tx) => this.#store(tx, writes));
    }).then(
      () => settle(writes),
      (error: unknown) => settle(writes, { error }),
    );
  }

  async #channelValues(threadId: string, ns: string, checkpoint: Checkpoint): Promise<Record<string, unknown>> {
    const versions = Object.entries(checkpoint.channel_versions ?? {});
    const values: Record<string, unknown> = {};
    if (versions.length === 0) return values;
    const [pairsOf, params] = pairs(versions);
    const rows = await this.#db.values(
      `SELECT channel, type, value FROM restate_langgraph_channel_values WHERE thread_id = ? AND checkpoint_ns = ? AND (channel, version) IN ${pairsOf}`,
      [threadId, ns, ...params],
    );
    for (const [channel, type, value] of rows as [string, string, Uint8Array][]) {
      if (type !== EMPTY) values[channel] = await this.serde.loadsTyped(type, value);
    }
    return values;
  }

  async #tuple([
    threadId,
    ns,
    checkpointId,
    parentId,
    type,
    stored,
    metadata,
  ]: CheckpointRow): Promise<CheckpointTuple> {
    const checkpoint: Checkpoint = await this.serde.loadsTyped(type, stored);
    checkpoint.channel_values = await this.#channelValues(threadId, ns, checkpoint);
    // A checkpoint of format v < 4 keeps its pending sends as writes of its parent.
    if (checkpoint.v < 4 && parentId !== null) await this.#migratePendingSends(checkpoint, threadId, ns, parentId);
    const writes = (
      (await this.#db.values(
        'SELECT task_id, channel, type, value, task_path, idx FROM restate_langgraph_writes WHERE thread_id = ? AND checkpoint_ns = ? AND checkpoint_id = ?',
        [threadId, ns, checkpointId],
      )) as [string, string, string, Uint8Array, string | null, number][]
    )
      .map((row) => ({ row, key: writesSortKey(row[4] ?? '', row[0], row[5]) }))
      .toSorted((a, b) => compareWritesSortKeys(a.key, b.key))
      .map(({ row }) => row);
    const config = (id: string) => ({ configurable: { thread_id: threadId, checkpoint_ns: ns, checkpoint_id: id } });
    return {
      config: config(checkpointId),
      checkpoint,
      metadata: await this.serde.loadsTyped(type, metadata),
      parentConfig: parentId === null ? undefined : config(parentId),
      pendingWrites: await Promise.all(
        writes.map(async ([taskId, channel, writeType, value]): Promise<CheckpointPendingWrite> => [
          taskId,
          channel,
          await this.serde.loadsTyped(writeType, value),
        ]),
      ),
    };
  }

  async #migratePendingSends(checkpoint: Checkpoint, threadId: string, ns: string, parentId: string) {
    const sends = await this.#db.values(
      'SELECT type, value FROM restate_langgraph_writes WHERE thread_id = ? AND checkpoint_ns = ? AND checkpoint_id = ? AND channel = ? ORDER BY rowid',
      [threadId, ns, parentId, TASKS],
    );
    checkpoint.channel_values[TASKS] = await Promise.all(
      (sends as [string, Uint8Array][]).map(([type, value]) => this.serde.loadsTyped(type, value)),
    );
    const versions = Object.values(checkpoint.channel_versions);
    checkpoint.channel_versions[TASKS] =
      versions.length > 0 ? maxChannelVersion(...versions) : this.getNextVersion(undefined);
  }

  /**
   * The checkpoints the thread's latest, `latest`, needs: itself, and the
   * ancestors LangGraph reads to rebuild its delta channels
   * (`getDeltaChannelHistory`), back to each channel's snapshot. Metadata
   * counts, per delta channel, the steps since its snapshot
   * (`counters_since_delta_snapshot`): no count means a snapshot there.
   */
  async #kept(tx: DatabaseWriter, threadId: string, ns: string, latest: Needed) {
    // The parent's list from the last `put`: the latest needs itself and some of those.
    const cached = this.#needed.get(JSON.stringify([threadId, ns]));
    const ancestors = cached?.[0]?.id === latest.parent ? cached : undefined;
    const kept: Needed[] = [];
    let waiting: Set<string> | undefined;
    for (let next: Needed | undefined = latest, i = 0; next !== undefined;) {
      kept.push(next);
      const { counted } = next;
      waiting = waiting === undefined ? counted : new Set([...waiting].filter((channel) => counted.has(channel)));
      if (waiting.size === 0 || next.parent === null) break;
      next = ancestors ? ancestors[i++] : await this.#read(tx, threadId, ns, next.parent);
    }
    return kept;
  }

  async #read(tx: DatabaseWriter, threadId: string, ns: string, id: string): Promise<Needed | undefined> {
    const rows = await tx.values(
      'SELECT parent_checkpoint_id, type, checkpoint, metadata FROM restate_langgraph_checkpoints WHERE thread_id = ? AND checkpoint_ns = ? AND checkpoint_id = ?',
      [threadId, ns, id],
    );
    const row = rows[0] as [string | null, string, Uint8Array, Uint8Array] | undefined;
    if (!row) return undefined;
    const [parent, type, stored, metadata] = row;
    const loaded: Checkpoint = await this.serde.loadsTyped(type, stored);
    return needed(id, parent, loaded, await this.serde.loadsTyped(type, metadata));
  }

  getTuple(config: RunnableConfig): Promise<CheckpointTuple | undefined> {
    this.#storePending();
    return this.#serial(async () => {
      const { thread_id, checkpoint_ns = '', checkpoint_id } = config.configurable ?? {};
      const rows = checkpoint_id
        ? await this.#db.values(
            `SELECT ${COLUMNS} FROM restate_langgraph_checkpoints WHERE thread_id = ? AND checkpoint_ns = ? AND checkpoint_id = ?`,
            [thread_id, checkpoint_ns, checkpoint_id],
          )
        : await this.#db.values(
            `SELECT ${COLUMNS} FROM restate_langgraph_checkpoints WHERE thread_id = ? AND checkpoint_ns = ? ORDER BY checkpoint_id DESC LIMIT 1`,
            [thread_id, checkpoint_ns],
          );
      return rows.length === 0 ? undefined : this.#tuple(rows[0] as CheckpointRow);
    });
  }

  async *list(
    config: RunnableConfig,
    { limit, before, filter }: CheckpointListOptions = {},
  ): AsyncGenerator<CheckpointTuple> {
    this.#storePending();
    const tuples = await this.#serial(async () => {
      const { thread_id, checkpoint_ns, checkpoint_id } = config.configurable ?? {};
      const where: string[] = [];
      const params: SqlValue[] = [];
      const filters: [string, SqlValue | undefined][] = [
        ['thread_id = ?', thread_id],
        ['checkpoint_ns = ?', checkpoint_ns ?? undefined],
        // Only the config's checkpoint, if it names one, as MemorySaver does.
        ['checkpoint_id = ?', checkpoint_id || undefined],
        ['checkpoint_id < ?', before?.configurable?.checkpoint_id],
      ];
      for (const [condition, value] of filters) {
        if (value === undefined) continue;
        where.push(condition);
        params.push(value);
      }
      const rows = await this.#db.values(
        `SELECT ${COLUMNS} FROM restate_langgraph_checkpoints ${where.length ? `WHERE ${where.join(' AND ')}` : ''} ORDER BY checkpoint_id DESC`,
        params,
      );
      const wanted = Object.fromEntries(Object.entries(filter ?? {}).filter(([, value]) => value !== undefined));
      const found: CheckpointTuple[] = [];
      for (const row of rows) {
        if (limit !== undefined && found.length >= limit) break;
        const tuple = await this.#tuple(row as CheckpointRow);
        if (matches(tuple.metadata, wanted)) found.push(tuple);
      }
      return found;
    });
    yield* tuples;
  }

  put(
    config: RunnableConfig,
    checkpoint: Checkpoint,
    metadata: CheckpointMetadata,
    newVersions: ChannelVersions,
  ): Promise<RunnableConfig> {
    // Reject before taking the pending writes, so they are still stored on their own.
    if (!config.configurable?.thread_id) {
      return Promise.reject(new Error('Missing "thread_id" field in passed "config.configurable".'));
    }
    // The writes from before this call commit in its transaction.
    const writes = this.#take();
    return this.#serial(async () => {
      const { thread_id, checkpoint_ns = '', checkpoint_id: parentId } = config.configurable ?? {};
      const { channel_values: values, ...rest } = copyCheckpoint(checkpoint);
      const [type, stored] = await this.serde.dumpsTyped(rest);
      const [metadataType, metadataValue] = await this.serde.dumpsTyped({ ...metadata, ...this.#metadata });
      if (type !== metadataType) throw new Error('Failed to serialize checkpoint and metadata to the same type.');
      const changed = await Promise.all(
        Object.entries(newVersions ?? {}).map(async ([channel, version]): Promise<SqlValue[]> => {
          const [valueType, value] = channel in values ? await this.serde.dumpsTyped(values[channel]) : [EMPTY, null];
          return [channel, String(version), valueType, value];
        }),
      );
      await Promise.all(writes.map(({ rows }) => rows));
      let kept: Needed[] | undefined;
      await this.#writer.transaction(async (tx) => {
        await this.#store(tx, writes);
        for (const row of changed) {
          await tx.execute(
            'INSERT OR REPLACE INTO restate_langgraph_channel_values (thread_id, checkpoint_ns, channel, version, type, value) VALUES (?, ?, ?, ?, ?, ?)',
            [thread_id, checkpoint_ns, ...row],
          );
        }
        await tx.execute(
          `INSERT OR REPLACE INTO restate_langgraph_checkpoints (${COLUMNS}) VALUES (?, ?, ?, ?, ?, ?, ?)`,
          [thread_id, checkpoint_ns, checkpoint.id, parentId ?? null, type, stored, metadataValue],
        );
        if (!this.#latest) return;
        const latest = needed(checkpoint.id, parentId ?? null, rest, metadata);
        kept = await this.#kept(tx, thread_id, checkpoint_ns, latest);
        await dropEarlier(tx, thread_id, checkpoint_ns, kept);
      });
      // After the commit only: a rollback leaves the previous list valid.
      if (kept) this.#needed.set(JSON.stringify([thread_id, checkpoint_ns]), kept);
      return { configurable: { thread_id, checkpoint_ns, checkpoint_id: checkpoint.id } };
    }).then(
      (stored) => {
        settle(writes);
        return stored;
      },
      (error: unknown) => {
        // Its writes fail with it and are not stored again.
        settle(writes, { error });
        throw error;
      },
    );
  }

  putWrites(config: RunnableConfig, writes: PendingWrite[], taskId: string, taskPath?: string): Promise<void> {
    const { thread_id, checkpoint_ns = '', checkpoint_id } = config.configurable ?? {};
    if (!thread_id) return Promise.reject(new Error('Missing thread_id field in config.configurable.'));
    if (!checkpoint_id) return Promise.reject(new Error('Missing checkpoint_id field in config.configurable.'));
    // Special writes (errors, interrupts) replace earlier ones. Others keep the first.
    const verb = writes.every(([channel]) => channel in WRITES_IDX_MAP) ? 'INSERT OR REPLACE' : 'INSERT OR IGNORE';
    const rows = Promise.all(
      writes.map(async ([channel, value], idx): Promise<SqlValue[]> => {
        const [type, stored] = await this.serde.dumpsTyped(value);
        return [
          thread_id,
          checkpoint_ns,
          checkpoint_id,
          taskId,
          WRITES_IDX_MAP[channel] ?? idx,
          channel,
          type,
          stored,
          taskPath ?? null,
        ];
      }),
    );
    // Rejections are observed by whoever stores or awaits these; until then they are not unhandled.
    rows.catch(() => {});
    const stored = Promise.withResolvers<void>();
    stored.promise.catch(() => {});
    this.#pending.push({ verb, rows, stored });
    // A `put` in this macrotask takes it, else it is stored on its own when the macrotask ends.
    this.#timer ??= setImmediate(() => {
      this.#timer = undefined;
      this.#storePending();
    });
    return stored.promise;
  }

  /**
   * Deletes checkpoints of `threadIds`, as LangGraph's `prune`: all but the
   * latest of each namespace (`keepLatest`, the default), or all (`delete`).
   * The latest keeps its pending writes, so a paused run still resumes, and
   * the ancestors its delta channels need (see `#kept`).
   */
  prune(threadIds: string[], { strategy = 'keepLatest' }: { strategy?: 'keepLatest' | 'delete' } = {}): Promise<void> {
    this.#storePending();
    return this.#serial(() =>
      this.#writer.transaction(async (tx) => {
        for (const threadId of threadIds) {
          if (strategy === 'delete') {
            for (const table of TABLES) await tx.execute(`DELETE FROM ${table} WHERE thread_id = ?`, [threadId]);
            continue;
          }
          const latest = await tx.values(
            'SELECT c.checkpoint_ns, c.checkpoint_id FROM restate_langgraph_checkpoints c WHERE c.thread_id = ? AND c.checkpoint_id = ' +
              '(SELECT max(l.checkpoint_id) FROM restate_langgraph_checkpoints l WHERE l.thread_id = c.thread_id AND l.checkpoint_ns = c.checkpoint_ns)',
            [threadId],
          );
          for (const [ns, id] of latest) {
            const checkpoint = await this.#read(tx, threadId, String(ns), String(id));
            if (!checkpoint) continue;
            this.#needed.delete(JSON.stringify([threadId, String(ns)]));
            await dropEarlier(tx, threadId, String(ns), await this.#kept(tx, threadId, String(ns), checkpoint));
          }
        }
      }),
    );
  }

  deleteThread(threadId: string): Promise<void> {
    this.#storePending();
    return this.#serial(() =>
      this.#writer.transaction(async (tx) => {
        for (const table of TABLES) await tx.execute(`DELETE FROM ${table} WHERE thread_id = ?`, [threadId]);
      }),
    );
  }
}
