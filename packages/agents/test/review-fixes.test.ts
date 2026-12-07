// Regression tests for verified review fixes in @restatedev/agents.
import { AIMessage, HumanMessage, ToolMessage } from '@langchain/core/messages';
import type { RunnableConfig } from '@langchain/core/runnables';
import type { Checkpoint, CheckpointMetadata } from '@langchain/langgraph-checkpoint';
import type { Session } from '@opencode/core/session';
import type { SessionMessage } from '@opencode/core/session/message';
import * as restate from '@restatedev/sessions';
import { database } from '@restatedev/sessions/internal';
import { ask as langgraphAsk, runConfig, SqlCheckpointSaver } from '@restatedev/agents/langgraph';
import { ask as opencodeAsk } from '@restatedev/agents/opencode';
import { ask as piAsk, spans as piSpans, SqlDatabase } from '@restatedev/agents/pi';
import { createModels } from '@earendil-works/pi-ai/models';
import { defineTool } from '@earendil-works/pi-durable';
import { obj } from '@earendil-works/pi-schema';
import { beforeEach, describe, expect, it } from 'vitest';
import { abortableFetch, bootOpenCode } from '../src/opencode/host.ts';
import { SpanTracker } from '../src/opencode/spans.ts';
import { unwrapTerminal } from '../src/opencode/sql.ts';
import { endOf, objectOf, type Span, until } from './attempt.ts';
import { MODEL, script, scriptedFetch, scriptedPlugin, teller } from './fakes/opencode.ts';
import { callTools, fakeProvider } from './fakes/pi.ts';

const lgObj = restate.sessionObject({ name: 'rf_langgraph', handlers: {} });
const ocObj = restate.sessionObject({ name: 'rf_opencode', handlers: {} });
const piObj = restate.sessionObject({ name: 'rf_pi', handlers: {} });

beforeEach(() => {
  script.requests.length = 0;
  script.titles.length = 0;
  script.signals.length = 0;
  script.response = 'streams';
  script.lead = undefined;
  script.reply = teller;
  script.onRequest = undefined;
});

const makeCheckpoint = (id: string, v = 4): Checkpoint => ({
  v,
  id,
  ts: '2026-01-01T00:00:00.000Z',
  channel_values: {},
  channel_versions: {},
  versions_seen: {},
});

describe('LangGraph fixes (AG-1, M-AG1, M-AG2, M-AG3, L-AG1)', () => {
  it('AG-1: ask() throws CancelledError immediately when already cancelled, without returning cached answers or invoking the graph', async () => {
    const object = objectOf(lgObj, async () => undefined);
    let getStateCalls = 0;
    let invokeCalls = 0;
    const app = {
      getState: async () => {
        getStateCalls++;
        return {
          values: { messages: [new HumanMessage({ id: 'inv1', content: 'hi' }), new AIMessage('cached')] },
          tasks: [],
        } as never;
      },
      invoke: async () => {
        invokeCalls++;
        return { messages: [new AIMessage('should not run')] };
      },
    };
    const gate = Promise.withResolvers<void>();
    const run = object.run('inv1', async (ctx) => {
      await gate.promise;
      return langgraphAsk(ctx, app, 'hi');
    });
    run.cancel();
    gate.resolve();
    await expect(run.result).rejects.toBeInstanceOf(restate.CancelledError);
    expect(getStateCalls).toBe(0);
    expect(invokeCalls).toBe(0);
  });

  it('M-AG1: SpanHandler leaves spans open on attempt shutdown, ignores late callbacks after close, and closes on cancel for direct runConfig()', async () => {
    // 1. Attempt shutdown leaves open spans unended (not marked aborted).
    const object1 = objectOf(lgObj, async () => undefined);
    const spans1: Span[] = [];
    const inModel = Promise.withResolvers<void>();
    const run1 = object1.run(
      'inv1',
      async (ctx) => {
        const app = {
          getState: async () => ({ values: { messages: [] }, tasks: [] }) as never,
          invoke: async (_input: unknown, config: RunnableConfig) => {
            const cb = (config.callbacks as { handleLLMStart: (...a: unknown[]) => void }[])[0]!;
            cb.handleLLMStart({ id: ['TestLLM'] }, [], 'r1', undefined, undefined, undefined, {
              ls_provider: 'test',
              ls_model_name: 'm1',
            });
            inModel.resolve();
            await new Promise((_res, rej) => {
              config.signal?.addEventListener('abort', () => rej(config.signal?.reason), { once: true });
            });
            return { messages: [] };
          },
        };
        return langgraphAsk(ctx, app, 'hi');
      },
      { spans: spans1 },
    );
    await inModel.promise;
    run1.kill();
    await run1.result.catch(() => {});
    expect(spans1).toEqual([{ name: 'model test/m1' }]);
    expect(endOf(spans1[0]!)).toBeUndefined();

    // 2. Direct runConfig() caller cancelling via signal ends open spans as 'aborted'.
    const object2 = objectOf(lgObj, async () => undefined);
    const spans2: Span[] = [];
    const inDirect = Promise.withResolvers<void>();
    const run2 = object2.run(
      'inv2',
      (ctx) =>
        ctx.stoppable(async (signal) => {
          const cfg = runConfig(ctx, { signal });
          const cb = cfg.callbacks[0] as unknown as {
            handleLLMStart: (...a: unknown[]) => void;
            close: () => void;
          };
          cb.handleLLMStart({ id: ['TestLLM'] }, [], 'r2', undefined, undefined, undefined, {
            ls_provider: 'direct',
            ls_model_name: 'm2',
          });
          inDirect.resolve();
          await new Promise<never>((_res, rej) => {
            signal.addEventListener('abort', () => rej(signal.reason), { once: true });
          });
        }),
      { spans: spans2 },
    );
    await inDirect.promise;
    run2.cancel();
    await expect(run2.result).rejects.toBeInstanceOf(restate.CancelledError);
    expect(spans2).toEqual([{ name: 'model direct/m2', failure: 'aborted' }]);
    expect(endOf(spans2[0]!)).toBeDefined();
  });

  it('M-AG2: SqlCheckpointSaver quotes filter keys, validates LIMIT, isolates v<4 sends by checkpoint_ns, and handles missing thread_id', async () => {
    const object = objectOf(lgObj, async () => undefined);
    await object.run('inv1', async (ctx) => {
      const saver = new SqlCheckpointSaver(ctx.db);
      expect(await saver.getTuple({ configurable: {} })).toBeUndefined();

      await saver.put({ configurable: { thread_id: 't1', checkpoint_ns: 'ns-a' } }, makeCheckpoint('cp1'), {
        source: 'input',
        step: 0,
        parents: {},
        'custom-key.name': 'hit',
      } as unknown as CheckpointMetadata);
      await saver.put({ configurable: { thread_id: 't1', checkpoint_ns: 'ns-a' } }, makeCheckpoint('cp2'), {
        source: 'loop',
        step: 1,
        parents: {},
        'custom-key.name': 'miss',
      } as unknown as CheckpointMetadata);

      const matched: string[] = [];
      for await (const item of saver.list(
        { configurable: { thread_id: 't1' } },
        { filter: { 'custom-key.name': 'hit' }, limit: 5 },
      )) {
        matched.push(item.checkpoint.id);
      }
      expect(matched).toEqual(['cp1']);

      // Invalid LIMIT throws cleanly instead of interpolating `LIMIT NaN`.
      const badList = async () => {
        for await (const _ of saver.list({ configurable: { thread_id: 't1' } }, { limit: Number.NaN })) {
          void _;
        }
      };
      await expect(badList()).rejects.toThrow(/Invalid checkpoint list limit/);

      // v<4 pending sends migration isolates by checkpoint_ns.
      await saver.putWrites(
        { configurable: { thread_id: 't2', checkpoint_ns: 'ns-1', checkpoint_id: 'p1' } },
        [['__pregel_tasks', { send: 'from-ns-1' }]],
        'task1',
      );
      await saver.putWrites(
        { configurable: { thread_id: 't2', checkpoint_ns: 'ns-2', checkpoint_id: 'p1' } },
        [['__pregel_tasks', { send: 'from-ns-2' }]],
        'task2',
      );
      await saver.put(
        { configurable: { thread_id: 't2', checkpoint_ns: 'ns-1', checkpoint_id: 'p1' } },
        makeCheckpoint('c1', 3),
        {
          source: 'loop',
          step: 1,
          parents: {},
        },
      );
      const tuple = await saver.getTuple({ configurable: { thread_id: 't2', checkpoint_ns: 'ns-1' } });
      expect(tuple?.checkpoint.channel_values['__pregel_tasks']).toEqual([{ send: 'from-ns-1' }]);

      // Numeric thread_id round-trips through put and getTuple (matching SQLite TEXT affinity).
      await saver.put({ configurable: { thread_id: 1 } }, makeCheckpoint('num-cp', 4), {
        source: 'input',
        step: 0,
        parents: {},
      });
      const numericTuple = await saver.getTuple({ configurable: { thread_id: 1 } });
      expect(numericTuple?.checkpoint.id).toBe('num-cp');
    }).result;
  });

  it('M-AG3 & L-AG1: answersToOpenCalls preserves tool name, terminalOf handles outer status wrapper, and empty messages throws TerminalError', async () => {
    const object = objectOf(lgObj, async () => undefined);
    // 1. M-AG3: cut-off tool call synthetic ToolMessage carries `name: call.name`.
    const seenInputs: unknown[] = [];
    await object.run('inv1', (ctx) =>
      langgraphAsk(
        ctx,
        {
          getState: async () =>
            ({
              values: {
                messages: [
                  new HumanMessage({ id: 'old', content: 'move' }),
                  new AIMessage({
                    content: '',
                    tool_calls: [{ id: 'tc_1', name: 'transfer', args: { amount: 5 } }],
                  }),
                ],
              },
              tasks: [],
            }) as never,
          invoke: async (input) => {
            seenInputs.push(input);
            return { messages: [new AIMessage('ok')] };
          },
        },
        'next',
      ),
    ).result;
    const msgs = (seenInputs[0] as { messages: unknown[] }).messages;
    const synthetic = msgs[0] as ToolMessage;
    expect(ToolMessage.isInstance(synthetic)).toBe(true);
    expect(synthetic.tool_call_id).toBe('tc_1');
    expect(synthetic.name).toBe('transfer');

    // 2. L-AG1: wrapper carrying status 400 around an llmErrors cause maps to TerminalError.
    await expect(
      object.run('inv2', (ctx) =>
        langgraphAsk(
          ctx,
          {
            getState: async () => ({ values: { messages: [] }, tasks: [] }) as never,
            invoke: async (_input, config) => {
              const inner = new Error('raw model failure');
              const cb = (config.callbacks as { handleLLMError: (e: unknown, id: string) => void }[])[0]!;
              cb.handleLLMError(inner, 'run-1');
              throw Object.assign(new Error('wrapper'), { status: 400, cause: inner });
            },
          },
          'fail',
        ),
      ).result,
    ).rejects.toMatchObject({ name: 'TerminalError', message: 'request refused (400)' });

    // 3. L-AG1: empty messages returned by graph throws TerminalError instead of TypeError.
    await expect(
      object.run('inv3', (ctx) =>
        langgraphAsk(
          ctx,
          {
            getState: async () => ({ values: { messages: [] }, tasks: [] }) as never,
            invoke: async () => ({ messages: [] }),
          },
          'empty',
        ),
      ).result,
    ).rejects.toBeInstanceOf(restate.TerminalError);
  });
});

describe('OpenCode fixes (AG-2, AG-3, AG-4, AG-5, C1, M-AG5)', () => {
  it('AG-2: unwrapTerminal ignores primitive symbol metadata and walks AggregateError.errors', () => {
    const leaf = new restate.TerminalError('deterministic sql failure');
    const noisy: Record<symbol | string, unknown> = { cause: new AggregateError([new Error('other'), leaf], 'agg') };
    // Attach 50 primitive symbol properties that previously exhausted the 32-entry seen budget.
    for (let i = 0; i < 50; i++) noisy[Symbol(`meta_${i}`)] = `primitive_${i}`;
    expect(unwrapTerminal(noisy)).toBe(leaf);
  });

  it('AG-3: fresh-cancelled key does not migrate opencode DB, and already-ended attempt throws attempt reason', async () => {
    const object = objectOf(ocObj, async () => undefined);
    const gate = Promise.withResolvers<void>();
    const run = object.run('inv1', async (ctx) => {
      await gate.promise;
      return opencodeAsk(ctx, { config: { default_agent: 'build' }, model: MODEL, fetch: scriptedFetch }, 'hi');
    });
    run.cancel();
    gate.resolve();
    await expect(run.result).rejects.toBeInstanceOf(restate.CancelledError);
    // Verify opencode DB still has no tables (no unnecessary migration).
    const tables = await object.run('check', (ctx) =>
      database(ctx.db, 'opencode').query("SELECT name FROM sqlite_master WHERE type = 'table'"),
    ).result;
    expect(tables).toEqual([]);

    // Already-ended attempt throws the attempt-end error without booting OpenCode.
    const endedObj = objectOf(ocObj, async () => undefined);
    const endedGate = Promise.withResolvers<void>();
    const killed = endedObj.run('inv-ended', async (ctx) => {
      await endedGate.promise;
      return opencodeAsk(ctx, { config: { default_agent: 'build' }, model: MODEL, fetch: scriptedFetch }, 'hi');
    });
    killed.kill();
    endedGate.resolve();
    await expect(killed.result).rejects.toThrow(/attempt|shut down|killed/i);
  });

  it('AG-4: SpanTracker handles step.failed without assistantMessageID, empty error message, and drains buffered step.ended on teardown', async () => {
    const object = objectOf(ocObj, async () => undefined);
    const spans: Span[] = [];
    await object.run(
      'inv1',
      async (ctx) => {
        const tracker = new SpanTracker(ctx);
        let modelHook:
          | ((m: { kind: string; sessionID: string; model: { providerID: string; id: string } }) => void)
          | undefined;
        const queue: unknown[] = [];
        let waiter: ((r: IteratorResult<unknown>) => void) | undefined;
        const fakeHost = {
          session: {
            hook: (_n: string, cb: NonNullable<typeof modelHook>) => {
              modelHook = cb;
              return Promise.resolve({ dispose: async () => {} });
            },
          },
          tool: { hook: () => Promise.resolve({ dispose: async () => {} }) },
          event: {
            subscribe: ({ signal }: { signal?: AbortSignal } = {}) => {
              signal?.addEventListener('abort', () => waiter?.({ value: undefined, done: true }));
              return (async function* () {
                for (;;) {
                  if (queue.length > 0) yield queue.shift();
                  else {
                    const next = await new Promise<IteratorResult<unknown>>((resolve) => {
                      waiter = resolve;
                    });
                    if (next.done) return;
                    yield next.value;
                  }
                }
              })();
            },
          },
        };
        const emit = (ev: unknown) => {
          if (waiter) {
            const w = waiter;
            waiter = undefined;
            w({ value: ev, done: false });
          } else queue.push(ev);
        };
        const teardown = await tracker.plugin().setup(fakeHost as never);
        // 1. step.failed without assistantMessageID and with empty error message -> closes request span with 'failed'.
        modelHook?.({ kind: 'primary', sessionID: 'ses_1', model: MODEL });
        emit({ type: 'session.step.failed', data: { sessionID: 'ses_1', error: { message: '' } } });
        await until(() => endOf(spans[0]!) !== undefined, 'first span ended');

        // 2. Buffered step.ended delivered asynchronously right as teardown starts -> drained instead of 'not ended'.
        modelHook?.({ kind: 'primary', sessionID: 'ses_1', model: MODEL });
        emit({ type: 'session.step.started', data: { sessionID: 'ses_1', assistantMessageID: 'm2', model: MODEL } });
        setTimeout(() => {
          emit({ type: 'session.step.ended', data: { sessionID: 'ses_1', assistantMessageID: 'm2' } });
        }, 5);
        await teardown?.();
        tracker.close();
      },
      { spans },
    ).result;
    expect(spans).toEqual([
      { name: 'model scripted/scripted', failure: 'failed' },
      { name: 'model scripted/scripted' },
    ]);
  });

  it('M-AG5: abortableFetch preserves Request.signal when init.signal is omitted', async () => {
    let capturedSignal: AbortSignal | undefined;
    const baseFetch: typeof globalThis.fetch = async (_input, init) => {
      capturedSignal = init?.signal ?? undefined;
      return new Response('{}', { status: 200 });
    };
    const hostStop = new AbortController();
    const wrapped = abortableFetch(baseFetch, hostStop.signal);

    // 1. Request.signal already aborted, no init.signal passed.
    const caller1 = new AbortController();
    caller1.abort(new Error('caller aborted'));
    await wrapped(new Request('https://example.invalid', { signal: caller1.signal }));
    expect(capturedSignal?.aborted).toBe(true);

    // 2. Request.signal live, aborts when caller aborts; hostStop remains un-aborted.
    const caller2 = new AbortController();
    await wrapped(new Request('https://example.invalid', { signal: caller2.signal }));
    expect(capturedSignal?.aborted).toBe(false);
    caller2.abort(new Error('late caller abort'));
    expect(capturedSignal?.aborted).toBe(true);

    // 3. Request.signal live, aborts when hostStop aborts.
    const caller3 = new AbortController();
    await wrapped(new Request('https://example.invalid', { signal: caller3.signal }));
    expect(capturedSignal?.aborted).toBe(false);
    hostStop.abort(new Error('host closed'));
    expect(capturedSignal?.aborted).toBe(true);
  });

  it('C1 & AG-5: retry with prompt already in inbox succeeds without conflict, and orphaned user message does not hang', async () => {
    const object = objectOf(ocObj, async () => undefined);
    const opts = {
      config: { default_agent: 'build' },
      model: MODEL,
      agent: 'build',
      fetch: scriptedFetch,
      plugins: [scriptedPlugin],
    };
    // Queue prompt without running it (resume: false) to simulate retry while queued in inbox.
    await object.run('seed', async (ctx) => {
      const host = await bootOpenCode(database(ctx.db, 'opencode'), opts);
      try {
        const sid = 'ses_main' as Session.ID;
        await host.run(
          host.session.create({
            id: sid,
            location: { directory: '/' as never },
            model: MODEL as never,
            agent: 'build' as never,
          }),
        );
        await host.run(
          host.session.prompt({
            sessionID: sid,
            id: 'msg_queued' as SessionMessage.ID,
            text: 'Hello',
            delivery: 'queue',
            resume: false,
          }),
        );
      } finally {
        await host.close();
      }
    }).result;

    script.reply = () => ({ text: 'From inbox' });
    const answer = await object.run('inv-queued', (ctx) => opencodeAsk(ctx, opts, 'Hello', { requestId: 'queued' }))
      .result;
    expect(answer).toBe('From inbox');
  }, 30_000);
});

describe('pi fixes (AG-6, AG-7, M-AG4)', () => {
  it('AG-6: already-ended attempt fails without opening pi storage, and stubborn tool cancellation respects attemptCompletedSignal', async () => {
    const models = createModels();
    models.setProvider(fakeProvider('teller', 'teller', () => callTools([['stubborn', {}]])));

    // 1. Already-ended attempt throws without opening storage.
    const endedObj = objectOf(piObj, async () => undefined);
    const endedGate = Promise.withResolvers<void>();
    const endedRun = endedObj.run('inv-ended', async (ctx) => {
      await endedGate.promise;
      return piAsk(ctx, { models, agent: { model: { provider: 'teller', modelId: 'teller' } } }, 'hi');
    });
    endedRun.kill();
    endedGate.resolve();
    await expect(endedRun.result).rejects.toThrow(/attempt|shut down|killed/i);

    // 2. Stubborn tool ignores abort during cancellation; killing the attempt settles ask() promptly.
    const started = Promise.withResolvers<void>();
    const releaseTool = Promise.withResolvers<void>();
    const stubborn = defineTool({
      name: 'stubborn',
      description: 'never aborts',
      parameters: obj({}),
      execute: async () => {
        started.resolve();
        await releaseTool.promise;
        return { output: [{ type: 'text', text: 'done' }] };
      },
    });
    const obj2 = objectOf(piObj, async () => undefined);
    const run2 = obj2.run('inv-stubborn', (ctx) =>
      piAsk(ctx, { models, agent: { model: { provider: 'teller', modelId: 'teller' } }, tools: [stubborn] }, 'go'),
    );
    await started.promise;
    run2.cancel();
    // Attempt shuts down while stubborn tool is still stuck.
    setTimeout(() => run2.kill(), 30);
    await expect(run2.result).rejects.toBeInstanceOf(restate.CancelledError);
    releaseTool.resolve();
  });

  it('AG-7: pi spans() catches direct throws, marks cancelled returns as aborted, leaves shutdown open, and caps error text at 1000 chars', async () => {
    // 1. Direct throw without setStatus & long error truncation.
    const obj1 = objectOf(piObj, async () => undefined);
    const spans1: Span[] = [];
    const longMsg = 'e'.repeat(1200);
    await obj1.run(
      'inv1',
      async (ctx) => {
        const tel = piSpans(ctx);
        await expect(
          tel.startSpan({ name: 'pi.ai.request', attributes: { provider: 'p', model: 'm' } }, async () => {
            throw new Error(longMsg);
          }),
        ).rejects.toThrow(longMsg);
      },
      { spans: spans1 },
    ).result;
    expect(spans1).toEqual([{ name: 'model p/m', failure: `${'e'.repeat(1000)}…` }]);

    // 2. Cleanly returning callback when signal aborted with CancelledError marks span as 'aborted'.
    const obj2 = objectOf(piObj, async () => undefined);
    const spans2: Span[] = [];
    await obj2.run(
      'inv2',
      async (ctx) => {
        const ac = new AbortController();
        const tel = piSpans(ctx, ac.signal);
        await tel.startSpan({ name: 'pi.ai.request', attributes: { provider: 'p', model: 'm' } }, async () => {
          ac.abort(new restate.CancelledError());
          return 'ok';
        });
      },
      { spans: spans2 },
    ).result;
    expect(spans2).toEqual([{ name: 'model p/m', failure: 'aborted' }]);

    // 3. Attempt shutdown leaves span open (unended).
    const obj3 = objectOf(piObj, async () => undefined);
    const spans3: Span[] = [];
    const inSpan = Promise.withResolvers<void>();
    const finishSpan = Promise.withResolvers<void>();
    const run3 = obj3.run(
      'inv3',
      async (ctx) => {
        const tel = piSpans(ctx);
        await tel.startSpan({ name: 'pi.ai.request', attributes: { provider: 'p', model: 'm' } }, async () => {
          inSpan.resolve();
          await finishSpan.promise;
        });
      },
      { spans: spans3 },
    );
    await inSpan.promise;
    run3.kill();
    finishSpan.resolve();
    await run3.result.catch(() => {});
    expect(spans3).toEqual([{ name: 'model p/m' }]);
    expect(endOf(spans3[0]!)).toBeUndefined();
  });

  it('M-AG4: Executor.runCounted() queues execute and SELECT changes() contiguously inside a transaction', async () => {
    const object = objectOf(piObj, async () => undefined);
    const counts = await object.run('inv1', async (ctx) => {
      const db = new SqlDatabase(ctx.db);
      await db.exec('CREATE TABLE items (id INTEGER PRIMARY KEY, v INTEGER)');
      await db.exec('INSERT INTO items (id, v) VALUES (1, 10), (2, 10), (3, 20)');
      return db.transaction(async (tx) => {
        // Launch two runCounted() calls concurrently inside the same transaction.
        const [a, b] = await Promise.all([
          tx.runCounted('UPDATE items SET v = 11 WHERE v = 10'),
          tx.runCounted('DELETE FROM items WHERE v = 20'),
        ]);
        return [a, b];
      });
    }).result;
    expect(counts).toEqual([2, 1]);
  });
});
