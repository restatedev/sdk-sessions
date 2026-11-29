// LangGraph's checkpointer conformance suite on checkpointer.ts, over a
// SQL database in memory: `pnpm --filter @restatedev/ai test langgraph`.
import type { RunnableConfig } from '@langchain/core/runnables';
import { type BaseCheckpointSaver, emptyCheckpoint, MemorySaver } from '@langchain/langgraph-checkpoint';
import { validate } from '@langchain/langgraph-checkpoint-validation';
import { describe, expect, it, vi } from 'vitest';
import { asDatabase, open, Schema, type Connection } from '@restatedev/sessions/internal';
import { memoryStore } from '@restatedev/sessions/test/support';
import { SqlCheckpointSaver } from '@restatedev/ai/langgraph';

let n = 0;
const databases = new WeakMap<SqlCheckpointSaver, Connection>();
validate({
  checkpointerName: '@restatedev/sessions',
  async createCheckpointer() {
    const db = await open(`langgraph-${process.pid}-${n++}`, memoryStore());
    const saver = new SqlCheckpointSaver(asDatabase(db));
    databases.set(saver, db);
    return saver;
  },
  async destroyCheckpointer(saver) {
    await databases.get(saver)?.close();
  },
});

/** A saver over a database of its own in memory, and the database's close. */
async function saverIn() {
  const db = await open(`langgraph-${process.pid}-${n++}`, memoryStore());
  return { saver: new SqlCheckpointSaver(asDatabase(db)), close: () => db.close() };
}

/** Checkpoint `id` of thread `thread`, a child of `parent` if given, stored by `saver`. */
const putCheckpoint = (saver: BaseCheckpointSaver, thread: string, id: string, parent?: string) =>
  saver.put(
    { configurable: { thread_id: thread, checkpoint_ns: '', ...(parent ? { checkpoint_id: parent } : {}) } },
    { ...emptyCheckpoint(), id },
    { source: 'loop', step: 0, parents: {} },
    {},
  );

/** The ids of the checkpoints `saver` lists for `config`, in its order. */
async function ids(saver: BaseCheckpointSaver, config: RunnableConfig) {
  const found: unknown[] = [];
  for await (const tuple of saver.list(config)) found.push(tuple.config.configurable?.checkpoint_id);
  return found;
}

describe('SqlCheckpointSaver as MemorySaver', () => {
  it('lists only the checkpoint of the config, when it names one', async () => {
    const { saver, close } = await saverIn();
    const memory = new MemorySaver();
    for (const s of [saver, memory]) {
      await putCheckpoint(s, 't', 'c1');
      await putCheckpoint(s, 't', 'c2', 'c1');
    }
    for (const config of [
      { configurable: { thread_id: 't', checkpoint_id: 'c1' } },
      { configurable: { thread_id: 't', checkpoint_ns: '', checkpoint_id: 'c2' } },
      { configurable: { thread_id: 't' } },
    ]) {
      expect(await ids(saver, config)).toEqual(await ids(memory, config));
    }
    expect(await ids(saver, { configurable: { thread_id: 't', checkpoint_id: 'c1' } })).toEqual(['c1']);
    await close();
  });

  it("keeps another thread's pending writes when a put has no thread_id", async () => {
    const { saver, close } = await saverIn();
    await putCheckpoint(saver, 'a', 'c1');
    const config = { configurable: { thread_id: 'a', checkpoint_ns: '', checkpoint_id: 'c1' } };
    const written = saver.putWrites(config, [['channel', 'value']], 'task');
    const refused = putCheckpoint(saver, '', 'c2');
    await expect(refused).rejects.toThrow(/thread_id/);
    await expect(written).resolves.toBeUndefined();
    expect((await saver.getTuple(config))?.pendingWrites).toEqual([['task', 'channel', 'value']]);
    await close();
  });
});

describe("SqlCheckpointSaver's schema", () => {
  it.each([
    ['the next operation', false],
    ['an operation queued behind the failed one', true],
  ])('is ensured again by %s after the first ensure failed, and kept once ensured', async (_which, queued) => {
    const { saver, close } = await saverIn();
    const ensure = vi.spyOn(Schema.prototype, 'ensure').mockRejectedValueOnce(new Error('a transient failure'));
    try {
      const first = putCheckpoint(saver, 't', 'c1');
      if (!queued) await first.catch(() => {});
      const second = putCheckpoint(saver, 't', 'c2', 'c1');
      await expect(first).rejects.toThrow('a transient failure');
      await second;
      expect(await ids(saver, { configurable: { thread_id: 't' } })).toEqual(['c2']);
      expect(ensure).toHaveBeenCalledTimes(2);
    } finally {
      ensure.mockRestore();
      await close();
    }
  });
});
