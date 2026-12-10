import { BACKGROUND_CONTEXT } from '@earendil-works/chord/context';
import type { AssistantMessage, TranscriptContext } from '@earendil-works/pi-ai';
import { createModels } from '@earendil-works/pi-ai/models';
import { fauxProvider } from '@earendil-works/pi-ai/providers/faux';
import {
  createRegistry,
  defineTool,
  Harness,
  type HarnessOptions,
  type ToolRegistration,
} from '@earendil-works/pi-durable';
import { int, obj } from '@earendil-works/pi-schema';
import * as restate from '@restatedev/sessions';
import { describe, expect, it, vi } from 'vitest';
import { ask, messages, openStorage, type PiOptions } from '@restatedev/agents/pi';
import { bankDyingIn, objectOf, type Span, until } from './attempt.ts';
import { callTools, fakeProvider, say, teller, textOf, unavailable } from './fakes/pi.ts';

const bank = restate.sessionObject({ name: 'pi_bank', handlers: {} });
const books = restate.sessionObject({
  name: 'books',
  handlers: { transfer: async (_ctx, t: { from: number; to: number; amount: number }) => `moved ${t.amount}` },
});
const MODEL = { provider: 'teller', modelId: 'teller' };
const FAST_RETRY = { retry: { enabled: true, maxRetries: 3, baseDelayMs: 10, maxAgentDelayMs: 50 } };
const NO_RETRY = { retry: { enabled: false } };

const transferTool = (ctx: restate.SessionContext, replay: 'safe' | 'unsafe' = 'safe') =>
  defineTool({
    name: 'transfer',
    description: 'Move money between accounts.',
    parameters: obj({ from: int(), to: int(), amount: int() }),
    replay,
    execute: async (move, { callId }) => ({
      output: [
        { type: 'text', text: await ctx.rpc(books, 'main', { idempotencyKey: `${ctx.key}:${callId}` }).transfer(move) },
      ],
    }),
  });

const emptyTool = (
  name: string,
  execute: Parameters<typeof defineTool>[0]['execute'],
  replay: 'safe' | 'unsafe' = 'safe',
) => defineTool({ name, description: name, parameters: obj({}), replay, execute });

function tellerModels() {
  const asked: string[] = [];
  const models = createModels();
  models.setProvider(
    fakeProvider('teller', 'teller', (context) => {
      asked.push(textOf(context.messages.at(-1)!.content));
      return teller(context);
    }),
  );
  return { models, asked };
}

function scripted(
  respond: (
    context: TranscriptContext,
    signal: AbortSignal | undefined,
    n: number,
    modelId: string,
  ) => Promise<AssistantMessage>,
) {
  const requests: { last: string; how?: string }[] = [];
  const faux = fauxProvider({ provider: 'teller', models: [{ id: 'teller' }, { id: 'brisk' }] });
  const reply: Parameters<typeof faux.setResponses>[0][number] = async (context, options, _state, model) => {
    faux.appendResponses([reply]);
    const request: { last: string; how?: string } = { last: textOf(context.messages.at(-1)!.content) };
    requests.push(request);
    try {
      const message = await respond(context, options?.signal, requests.length, model.id);
      request.how = 'answered';
      return message;
    } catch {
      request.how = 'aborted';
      return say('');
    }
  };
  faux.setResponses([reply]);
  const models = createModels();
  models.setProvider(faux.provider);
  return { models, requests };
}

const waitAbort = (signal: AbortSignal | undefined) =>
  new Promise<AssistantMessage>((_resolve, reject) => {
    const stop = () => reject((signal?.reason as Error | undefined) ?? new Error('aborted'));
    if (signal?.aborted) stop();
    else signal?.addEventListener('abort', stop, { once: true });
  });

async function killInModel(respond: (n: number) => AssistantMessage) {
  const inModel = Promise.withResolvers<void>();
  const { models, requests } = scripted((_context, signal, n) => {
    if (n === 1) {
      inModel.resolve();
      return waitAbort(signal);
    }
    return Promise.resolve(respond(n));
  });
  const object = objectOf(bank, async () => undefined);
  const left = object.run('inv-left', (ctx) => ask(ctx, piOf(ctx, models, [], { settings: FAST_RETRY }), 'First'));
  await inModel.promise;
  left.kill();
  await until(() => requests[0]!.how !== undefined, 'first request aborted');
  return { object, models, requests };
}

/** `tool`, catching what its `execute` throws and returning it as an error result, as many tools do. */
const returning = (tool: ToolRegistration): ToolRegistration => ({
  ...tool,
  execute: async (...args: Parameters<ToolRegistration['execute']>) => {
    try {
      return await tool.execute(...args);
    } catch (error) {
      return { isError: true, output: [{ type: 'text', text: `failed: ${String(error)}` }] };
    }
  },
});

const piOf = (
  ctx: restate.SessionContext,
  models: ReturnType<typeof createModels>,
  tools: readonly ToolRegistration[] = [transferTool(ctx)],
  extra: Partial<PiOptions> = {},
): PiOptions => ({ models, agent: { model: MODEL }, tools, ...extra });

/** Tracks every timer pi arms through `HarnessOptions.setTimer` and reports how many remain live. */
function timerTracker() {
  const live = new Set<ReturnType<typeof setTimeout>>();
  const setTimer: NonNullable<HarnessOptions['setTimer']> = (callback, delayMs) => {
    const handle = setTimeout(() => {
      live.delete(handle);
      callback();
    }, delayMs);
    live.add(handle);
    return () => {
      clearTimeout(handle);
      live.delete(handle);
    };
  };
  return { setTimer, live: () => live.size };
}

async function captureUnhandled(work: () => Promise<void>): Promise<unknown[]> {
  const reasons: unknown[] = [];
  const saved = process.listeners('unhandledRejection');
  process.removeAllListeners('unhandledRejection');
  const onReject = (reason: unknown) => void reasons.push(reason);
  process.on('unhandledRejection', onReject);
  try {
    await work();
    await new Promise((resolve) => setImmediate(resolve));
  } finally {
    process.off('unhandledRejection', onReject);
    for (const listener of saved) process.on('unhandledRejection', listener);
  }
  return reasons;
}

describe('ask: turns, storage, and retries', () => {
  it('[T-2][T-6][T-7][T-8][T-9][T-11] answers a new message, stores the conversation, and reads it with messages()', async () => {
    const { models, asked } = tellerModels();
    const { object, calls } = bankDyingIn(bank, []);
    expect(await object.run('empty', (ctx) => messages(ctx, piOf(ctx, models))).result).toEqual([]);

    expect(await object.run('inv1', (ctx) => ask(ctx, piOf(ctx, models), 'Please move 5 from 1 to 2')).result).toBe(
      'Done: moved 5',
    );
    expect(asked).toEqual(['Please move 5 from 1 to 2', 'moved 5']);
    expect(calls).toHaveLength(1);

    const stored = await object.run('read', (ctx) => messages(ctx, piOf(ctx, models))).result;
    expect(
      stored.filter((m) => m.role === 'user' || m.role === 'assistant').map((m) => [m.role, textOf(m.content)]),
    ).toEqual([
      ['user', 'Please move 5 from 1 to 2'],
      ['assistant', 'On it.'],
      ['assistant', 'Done: moved 5'],
    ]);
  });

  it('[T-2][T-12][T-13][A-18] retries after a kill in the model request and answers once', async () => {
    const inModel = Promise.withResolvers<void>();
    const { models, requests } = scripted((context, signal, n) => {
      if (n === 1) {
        inModel.resolve();
        return waitAbort(signal);
      }
      return Promise.resolve(teller(context));
    });
    const object = objectOf(bank, async () => undefined);
    const first = object.run('inv1', (ctx) => ask(ctx, piOf(ctx, models, [], { settings: FAST_RETRY }), 'Hello'));
    await inModel.promise;
    first.kill();
    await until(() => requests[0]!.how !== undefined, 'first request aborted');
    expect(requests[0]!.how).toBe('aborted');

    expect(
      await object.run('inv1', (ctx) => ask(ctx, piOf(ctx, models, [], { settings: FAST_RETRY }), 'Hello')).result,
    ).toContain('Ask me');
    const stored = await object.run('read', (ctx) => messages(ctx, piOf(ctx, models))).result;
    expect(stored.filter((m) => m.role === 'user')).toHaveLength(1);
  });

  it('[T-12][T-14][U-3][A-16][A-32] retries after a kill in a replay-safe tool call under the same call id without re-asking the model', async () => {
    const { models, asked } = tellerModels();
    const { object, calls, inTool } = bankDyingIn(bank, [1]);
    const first = object.run('inv1', (ctx) => ask(ctx, piOf(ctx, models), 'Please move 5 from 1 to 2'));
    await inTool(1);
    first.kill();

    expect(await object.run('inv1', (ctx) => ask(ctx, piOf(ctx, models), 'Please move 5 from 1 to 2')).result).toBe(
      'Done: moved 5',
    );
    expect(asked).toEqual(['Please move 5 from 1 to 2', 'moved 5']);
    expect(calls).toHaveLength(2);
    expect(calls[1]![1].idempotencyKey).toBe(calls[0]![1].idempotencyKey);
  });

  it('[T-14][A-16] answers an unsafe tool call cut off by a kill as interrupted without running it again', async () => {
    const { models, asked } = tellerModels();
    const { object, calls, inTool } = bankDyingIn(bank, [1]);
    const run = (ctx: restate.SessionContext) =>
      ask(ctx, piOf(ctx, models, [transferTool(ctx, 'unsafe')]), 'Please move 5 from 1 to 2');
    const first = object.run('inv1', run);
    await inTool(1);
    first.kill();

    expect(await object.run('inv1', run).result).toContain('interrupted');
    expect(calls).toHaveLength(1);
    expect(asked[1]).toContain('interrupted');
  });

  it('[T-2][T-12][A-15] retries after the run ended: returns the stored answer without a model request', async () => {
    const { models, asked } = tellerModels();
    const { object } = bankDyingIn(bank, []);
    const first = await object.run('inv1', (ctx) => ask(ctx, piOf(ctx, models), 'Hello')).result;
    expect(await object.run('inv1', (ctx) => ask(ctx, piOf(ctx, models), 'Hello')).result).toBe(first);
    expect(asked).toEqual(['Hello']);
  });

  it('[T-3][A-15] asking the same request id twice in one attempt or across invocations returns the first answer', async () => {
    const { models, asked } = tellerModels();
    const { object } = bankDyingIn(bank, []);
    const [a, b] = await object.run('inv1', async (ctx) => [
      await ask(ctx, piOf(ctx, models), 'First'),
      await ask(ctx, piOf(ctx, models), 'Ignored second'),
    ]).result;
    expect(b).toBe(a);
    expect(
      await object.run('inv2', (ctx) => ask(ctx, piOf(ctx, models), 'Ignored third', { requestId: 'inv1' })).result,
    ).toBe(a);
    expect(asked).toEqual(['First']);
  });

  it('[T-2][T-3][T-12] two different request ids in one invocation both run and survive a crash in the second', async () => {
    const { models, asked } = tellerModels();
    const { object, calls, inTool } = bankDyingIn(bank, [1]);
    const run = async (ctx: restate.SessionContext) => [
      await ask(ctx, piOf(ctx, models), 'Hello', { requestId: `${ctx.request.id}:1` }),
      await ask(ctx, piOf(ctx, models), 'Please move 3 from 1 to 2', { requestId: `${ctx.request.id}:2` }),
    ];
    const first = object.run('inv1', run);
    await inTool(1);
    first.kill();
    const [one, two] = await object.run('inv1', run).result;
    expect(one).toContain('Ask me');
    expect(two).toBe('Done: moved 3');
    expect(asked).toEqual(['Hello', 'Please move 3 from 1 to 2', 'moved 3']);
    expect(calls[1]![1].idempotencyKey).toBe(calls[0]![1].idempotencyKey);
  });

  it('[T-11][T-15] an unanswered turn rejects with a TerminalError naming pi reason only, not provider detail', async () => {
    const secret = 'provider error echoing secret-prompt-token';
    const { models } = scripted(async () => unavailable(secret));
    const spans: Span[] = [];
    const error = await objectOf(bank, async () => undefined)
      .run('inv1', (ctx) => ask(ctx, piOf(ctx, models, [], { settings: NO_RETRY }), 'Hello'), { spans })
      .result.catch((e: unknown) => e);
    expect(error).toBeInstanceOf(restate.TerminalError);
    expect((error as Error).message).toBe('unanswered: model_error');
    expect((error as Error).message).not.toContain(secret);
    expect(spans).toEqual([{ name: 'model teller/teller', failure: secret }]);
  });

  it('[T-11][A-17] sets restartLimit to Infinity by default, and honours a caller restartLimit', async () => {
    const { models } = tellerModels();
    const { object, inTool } = bankDyingIn(bank, [1, 2, 3, 4, 5, 6]);
    const move = (ctx: restate.SessionContext) => ask(ctx, piOf(ctx, models), 'Please move 5 from 1 to 2');
    for (let i = 1; i <= 6; i++) {
      const attempt = object.run('inv1', move);
      await inTool(i);
      attempt.kill();
    }
    expect(await object.run('inv1', move).result).toBe('Done: moved 5');

    const limited = tellerModels();
    const { object: o2, calls: c2, inTool: inTool2 } = bankDyingIn(bank, [1]);
    const moveLimited = (ctx: restate.SessionContext) =>
      ask(
        ctx,
        piOf(ctx, limited.models, [transferTool(ctx)], { settings: { restartLimit: 1 } }),
        'Please move 5 from 1 to 2',
      );
    const cut = o2.run('inv1', moveLimited);
    await inTool2(1);
    cut.kill();
    expect(await o2.run('inv1', moveLimited).result).toContain('interrupted');
    expect(c2).toHaveLength(1);
  });

  it('[T-11][A-46] keeps the agent a conversation was created with until Harness.root().configure changes it', async () => {
    const seen: string[] = [];
    const { models } = scripted(async (_ctx, _signal, _n, modelId) => {
      seen.push(modelId);
      return say(`by ${modelId}`);
    });
    const object = objectOf(bank, async () => undefined);
    const brisk = { provider: 'teller', modelId: 'brisk' };
    expect(await object.run('inv1', (ctx) => ask(ctx, { models, agent: { model: MODEL } }, 'Hi')).result).toBe(
      'by teller',
    );
    expect(await object.run('inv2', (ctx) => ask(ctx, { models, agent: { model: brisk } }, 'Hi')).result).toBe(
      'by teller',
    );

    await object.run('cfg', async (ctx) => {
      const harness = await Harness.open(
        await openStorage(ctx.db),
        { models, registry: createRegistry() },
        BACKGROUND_CONTEXT,
      );
      try {
        await (await harness.root(BACKGROUND_CONTEXT)).configure({ model: brisk }, BACKGROUND_CONTEXT);
      } finally {
        await harness.close(BACKGROUND_CONTEXT);
      }
    }).result;
    expect(await object.run('inv3', (ctx) => ask(ctx, { models }, 'Hi')).result).toBe('by brisk');
    expect(seen).toEqual(['teller', 'teller', 'brisk']);
  });

  it('[T-12][T-14][A-17][A-32] a run left by a killed invocation finishes when the next message arrives, reusing ${ctx.key}:${callId}', async () => {
    const { models, asked } = tellerModels();
    const { object, calls, inTool } = bankDyingIn(bank, [1]);
    const left = object.run('inv-left', (ctx) => ask(ctx, piOf(ctx, models), 'Please move 5 from 1 to 2'));
    await inTool(1);
    left.kill();

    expect(await object.run('inv-next', (ctx) => ask(ctx, piOf(ctx, models), 'Hello')).result).toContain('Ask me');
    expect(asked).toEqual(['Please move 5 from 1 to 2', 'moved 5', 'Hello']);
    expect(calls).toHaveLength(2);
    expect(calls[1]![1].idempotencyKey).toBe(calls[0]![1].idempotencyKey);
  });

  it('[T-11][T-12][A-17] a run left by a killed invocation that fails on resume still answers the next message', async () => {
    const { object, models, requests } = await killInModel((n) =>
      n === 2 ? unavailable('400 Bad Request') : say('Second answer'),
    );
    expect(
      await object.run('inv-next', (ctx) => ask(ctx, piOf(ctx, models, [], { settings: FAST_RETRY }), 'Second')).result,
    ).toBe('Second answer');
    expect(requests.map((r) => r.last)).toEqual(['First', 'First', 'Second']);

    const stored = await object.run('read', (ctx) => messages(ctx, piOf(ctx, models))).result;
    expect(
      stored.filter((m) => m.role === 'user' || m.role === 'assistant').map((m) => [m.role, textOf(m.content)]),
    ).toEqual([
      ['user', 'First'],
      ['user', 'Second'],
      ['assistant', 'Second answer'],
    ]);
  });

  it('[T-11][T-12][T-15] a run left by a killed invocation that fails on resume, followed by a failing next message, rejects with model_error', async () => {
    const { object, models, requests } = await killInModel(() => unavailable('400 Bad Request'));
    const error = await object
      .run('inv-next', (ctx) => ask(ctx, piOf(ctx, models, [], { settings: () => FAST_RETRY }), 'Second'))
      .result.catch((e: unknown) => e);
    expect(error).toBeInstanceOf(restate.TerminalError);
    expect((error as Error).message).toBe('unanswered: model_error');
    expect(requests.map((r) => r.last)).toEqual(['First', 'First', 'Second']);
  });

  it('[T-11][T-12][A-17] honours a caller afterFailedRun', async () => {
    for (const asFn of [false, true]) {
      const withdraw = { ...FAST_RETRY, afterFailedRun: 'withdraw' as const };
      const settings: HarnessOptions['settings'] = asFn ? () => withdraw : withdraw;
      const { object, models, requests } = await killInModel((n) =>
        n === 2 ? unavailable('400 Bad Request') : say('Third answer'),
      );
      const error = await object
        .run('inv-next', (ctx) => ask(ctx, piOf(ctx, models, [], { settings }), 'Second'))
        .result.catch((e: unknown) => e);
      expect(error).toBeInstanceOf(restate.TerminalError);
      expect((error as Error).message).toBe('unanswered: run_failed');
      expect(requests.map((r) => r.last)).toEqual(['First', 'First']);

      expect(
        await object.run('inv-third', (ctx) => ask(ctx, piOf(ctx, models, [], { settings }), 'Third')).result,
      ).toBe('Third answer');
      expect(requests.map((r) => r.last)).toEqual(['First', 'First', 'Third']);
    }
  });
});

describe('scope and ctx.suspendable', () => {
  it.each([false, true])('[U-1][U-2] ctx.suspendable pauses the turn scope (flaky model retry = %s)', async (flaky) => {
    const seen: number[] = [];
    const object = objectOf(bank, async () => 'audited');
    const { models } = scripted(async (context, _signal, n) => {
      if (flaky && n === 1) return unavailable('503 Service Unavailable');
      const last = context.messages.at(-1)!;
      return last.role === 'toolResult' ? say(`Done: ${textOf(last.content)}`) : callTools([['audit', {}]]);
    });
    const audit = (ctx: restate.SessionContext) =>
      emptyTool('audit', async () => {
        seen.push(object.open());
        await ctx.suspendable(async () => {
          seen.push(object.open());
          await ctx.rpc(books, 'main', { idempotencyKey: `${ctx.key}:audit` }).transfer({ from: 1, to: 2, amount: 1 });
        });
        seen.push(object.open());
        return { output: [{ type: 'text', text: 'audited' }] };
      });
    expect(
      await object.run(`inv-${flaky}`, (ctx) =>
        ask(ctx, piOf(ctx, models, [audit(ctx)], { settings: FAST_RETRY }), 'audit please'),
      ).result,
    ).toBe('Done: audited');
    expect(seen).toEqual([1, 0, 1]);
    expect(object.open()).toBe(0);
  });

  it('[U-1][U-7] a concurrent tool is not kept alive while a sibling waits in ctx.suspendable, unless it wraps its work in ctx.working', async () => {
    for (const wrapped of [false, true]) {
      const waiterReady = Promise.withResolvers<void>();
      const releaseWaiter = Promise.withResolvers<void>();
      let openDuringWorker = -1;
      const { models } = scripted(async (context) =>
        context.messages.some((m) => m.role === 'toolResult')
          ? say('done')
          : callTools([
              ['waiter', {}],
              ['worker', {}],
            ]),
      );
      const object = objectOf(bank, async () => undefined);
      const doWork = async () => {
        await waiterReady.promise;
        openDuringWorker = object.open();
        releaseWaiter.resolve();
        return { output: [{ type: 'text' as const, text: 'worked' }] };
      };
      await object.run(`inv-${wrapped}`, (ctx) =>
        ask(
          ctx,
          piOf(ctx, models, [
            emptyTool('waiter', async () => {
              await ctx.suspendable(async () => {
                waiterReady.resolve();
                await releaseWaiter.promise;
              });
              return { output: [{ type: 'text', text: 'waited' }] };
            }),
            emptyTool('worker', () => (wrapped ? ctx.working(doWork) : doWork())),
          ]),
          'run both',
        ),
      ).result;
      expect(openDuringWorker).toBe(wrapped ? 1 : 0);
    }
  });
});

describe('cancellation, shutdown, timers, and unhandled rejections', () => {
  it('[C-7][C-8][C-10] cancellation owed when ask starts stores pi abort so the next message does not resume the run', async () => {
    const { models, asked } = tellerModels();
    const { object, inTool } = bankDyingIn(bank, [1]);
    const attempt1 = object.run('inv1', (ctx) => ask(ctx, piOf(ctx, models), 'Please move 5 from 1 to 2'));
    await inTool(1);
    attempt1.kill();

    const attempt2 = object.run('inv1', (ctx) => ask(ctx, piOf(ctx, models), 'Please move 5 from 1 to 2'), {
      cancelled: true,
    });
    await expect(attempt2.result).rejects.toBeInstanceOf(restate.CancelledError);

    expect(await object.run('inv2', (ctx) => ask(ctx, piOf(ctx, models), 'Hello')).result).toContain('Ask me');
    expect(asked).toEqual(['Please move 5 from 1 to 2', 'Hello']);
  });

  it('[C-7][C-8][T-12] an owed cancellation taken by a ctx.db call before ask leaves pi un-aborted, so the next message finishes the run first', async () => {
    const { models, asked } = tellerModels();
    const { object, calls, inTool } = bankDyingIn(bank, [2]);
    await object.run('init', (ctx) => ctx.db.execute('CREATE TABLE turns (id TEXT PRIMARY KEY)')).result;
    const chat = async (ctx: restate.SessionContext, message: string) => {
      await ctx.db.execute('INSERT OR IGNORE INTO turns (id) VALUES (?)', [ctx.request.id]);
      return ask(ctx, piOf(ctx, models), message);
    };

    const attempt1 = object.run('inv1', (ctx) => chat(ctx, 'Please move 5 from 1 to 2'));
    await inTool(2);
    attempt1.kill();

    const attempt2 = object.run('inv1', (ctx) => chat(ctx, 'Please move 5 from 1 to 2'), { cancelled: true });
    await expect(attempt2.result).rejects.toBeInstanceOf(restate.CancelledError);

    expect(await object.run('inv2', (ctx) => chat(ctx, 'Hello')).result).toContain('Ask me');
    expect(asked).toEqual(['Please move 5 from 1 to 2', 'moved 5', 'Hello']);
    expect(calls).toHaveLength(2);
    expect(calls[1]![1].idempotencyKey).toBe(calls[0]![1].idempotencyKey);
  });

  it('[C-1] a rejection from pi abort during cancellation still closes the Harness and ends with CancelledError', async () => {
    const timers = timerTracker();
    const inModel = Promise.withResolvers<void>();
    const { models } = scripted((_context, signal) => {
      inModel.resolve();
      return waitAbort(signal);
    });
    const realOpen = Harness.open.bind(Harness);
    let closeCalls = 0;
    const openSpy = vi.spyOn(Harness, 'open').mockImplementationOnce(async (...args) => {
      const harness = await realOpen(...args);
      const realClose = harness.close.bind(harness);
      vi.spyOn(harness, 'close').mockImplementation((ctx) => {
        closeCalls++;
        return realClose(ctx);
      });
      const realConversation = harness.conversation.bind(harness);
      vi.spyOn(harness, 'conversation').mockImplementation(async (id, ctx) => {
        const conv = await realConversation(id, ctx);
        if (conv) vi.spyOn(conv, 'abort').mockRejectedValueOnce(new Error('abort failed'));
        return conv;
      });
      return harness;
    });
    try {
      const run = objectOf(bank, async () => undefined).run('inv1', (ctx) =>
        ask(ctx, piOf(ctx, models, [], { settings: FAST_RETRY, setTimer: timers.setTimer }), 'Hello'),
      );
      await inModel.promise;
      run.cancel();
      await expect(run.result).rejects.toBeInstanceOf(restate.CancelledError);
      expect(closeCalls).toBe(1);
      expect(timers.live()).toBe(0);
    } finally {
      openSpy.mockRestore();
    }
  });

  it('[C-6] cancellation delivered while pi commits tool intent does not run the tool or issue its ctx.rpc', async () => {
    const { models, asked } = tellerModels();
    const { object, calls } = bankDyingIn(bank, [1]);
    const spans: Span[] = [];
    let cancelled = false;
    const run = object.run('inv1', (ctx) => ask(ctx, piOf(ctx, models), 'Please move 5 from 1 to 2'), {
      spans,
      onSync: async () => {
        // The commit right after the tool span opens is pi's tool-intent commit, just before `tool.execute`.
        if (!cancelled && spans.some((s) => s.name === 'tool transfer')) {
          cancelled = true;
          run.cancel();
        }
      },
    });
    const outcome = await Promise.race([
      run.result.then(
        () => 'resolved',
        (error: unknown) => (error instanceof restate.CancelledError ? 'cancelled' : String(error)),
      ),
      new Promise<string>((resolve) => setTimeout(() => resolve('hung'), 1_000)),
    ]);
    expect(cancelled).toBe(true);
    expect(outcome).toBe('cancelled');
    expect(calls).toHaveLength(0);
    expect(asked).toEqual(['Please move 5 from 1 to 2']);
  });

  it.each([
    ['throws', (ctx: restate.SessionContext) => transferTool(ctx)],
    ['catches the failure and returns it as its result', (ctx: restate.SessionContext) => returning(transferTool(ctx))],
  ] as const)(
    '[C-6] cancellation during a tool ctx.rpc, in a tool that %s: pi does not answer it to the model',
    async (_how, toolOf) => {
      const { models, asked } = tellerModels();
      const { object, inTool } = bankDyingIn(bank, [1]);
      const realOpen = Harness.open.bind(Harness);
      const openSpy = vi.spyOn(Harness, 'open').mockImplementationOnce(async (...args) => {
        const harness = await realOpen(...args);
        const realConversation = harness.conversation.bind(harness);
        vi.spyOn(harness, 'conversation').mockImplementation(async (id, ctx) => {
          await new Promise((resolve) => setTimeout(resolve, 20));
          return realConversation(id, ctx);
        });
        return harness;
      });
      try {
        const run = object.run('inv1', (ctx) =>
          ask(ctx, piOf(ctx, models, [toolOf(ctx)]), 'Please move 5 from 1 to 2'),
        );
        await inTool(1);
        run.cancel();
        await expect(run.result).rejects.toBeInstanceOf(restate.CancelledError);
        expect(asked).toEqual(['Please move 5 from 1 to 2']);
        const stored = await object.run('read', (ctx) => messages(ctx, piOf(ctx, models))).result;
        expect(stored.filter((m) => m.role === 'assistant').map((m) => textOf(m.content))).toEqual(['On it.']);
      } finally {
        openSpy.mockRestore();
      }
    },
  );

  it('[C-9] cancellation after ask returned is owed to the handler next ctx.db call', async () => {
    const { models } = tellerModels();
    const afterAsk = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const run = objectOf(bank, async () => undefined).run('inv1', async (ctx) => {
      const answer = await ask(ctx, piOf(ctx, models), 'Hello');
      afterAsk.resolve();
      await release.promise;
      await ctx.db.get('SELECT 1');
      return answer;
    });
    await afterAsk.promise;
    run.cancel();
    release.resolve();
    await expect(run.result).rejects.toBeInstanceOf(restate.CancelledError);
  });

  it.each([
    ['cancel', 'model'],
    ['kill', 'model'],
    ['kill', 'backoff'],
    ['cancel', 'backoff'],
  ] as const)('[C-1][C-4] %s during %s leaves no unhandled rejection and no pi timer running', async (how, phase) => {
    const timers = timerTracker();
    const ready = Promise.withResolvers<void>();
    const { models } = scripted((_context, signal) => {
      if (phase === 'backoff') return Promise.resolve(unavailable('503 Service Unavailable'));
      ready.resolve();
      return waitAbort(signal);
    });
    const settings =
      phase === 'backoff'
        ? { retry: { enabled: true, maxRetries: 3, baseDelayMs: 60_000, maxAgentDelayMs: 60_000 } }
        : FAST_RETRY;
    const object = objectOf(bank, async () => undefined);
    const unhandled = await captureUnhandled(async () => {
      const run = object.run('inv1', (ctx) =>
        ask(ctx, piOf(ctx, models, [], { settings, setTimer: timers.setTimer }), 'Hello'),
      );
      if (phase === 'backoff') await until(() => timers.live() > 0, 'pi backoff timer armed', 2_000);
      else await ready.promise;
      if (how === 'cancel') run.cancel();
      else run.kill();
      await run.result.catch(() => undefined);
      await until(() => timers.live() === 0, 'all pi timers disarmed', 2_000);
    });
    expect(unhandled).toEqual([]);
    expect(timers.live()).toBe(0);
  });
});

describe('spans', () => {
  it('[T-39] records model and tool spans in order, records errors and aborted, and produces the same turn with and without spans', async () => {
    const noop: NonNullable<HarnessOptions['telemetry']> = {
      startSpan: (_o, cb) =>
        Promise.resolve(
          cb({
            startSpan: (o, c) => noop.startSpan(o, c),
            addLink() {},
            addEvent() {},
            setAttributes() {},
            setStatus() {},
          }),
        ),
    };

    const results: { answer: string; asked: string[]; commits: number }[] = [];
    let observedSpans: Span[] = [];
    for (const withSpans of [true, false]) {
      const { models, asked } = tellerModels();
      const { object } = bankDyingIn(bank, []);
      const spans: Span[] = [];
      let commits = 0;
      const answer = await object.run(
        'inv1',
        (ctx) =>
          ask(
            ctx,
            piOf(ctx, models, [transferTool(ctx)], withSpans ? {} : { telemetry: noop }),
            'Please move 5 from 1 to 2',
          ),
        { spans, onSync: async () => void commits++ },
      ).result;
      results.push({ answer, asked, commits });
      if (withSpans) observedSpans = spans;
    }
    expect(results[0]).toEqual(results[1]);
    expect(observedSpans).toEqual([
      { name: 'model teller/teller' },
      { name: 'tool transfer' },
      { name: 'model teller/teller' },
    ]);

    // Tool that throws: tool span ends with failure; turn completes.
    const brokenSpans: Span[] = [];
    const { models: brokenModels } = scripted(async (context) =>
      context.messages.some((m) => m.role === 'toolResult') ? say('recovered') : callTools([['broken', {}]]),
    );
    const brokenTool = emptyTool('broken', async () => {
      throw new Error('boom');
    });
    expect(
      await objectOf(bank, async () => undefined).run(
        'inv1',
        (ctx) => ask(ctx, piOf(ctx, brokenModels, [brokenTool]), 'go'),
        {
          spans: brokenSpans,
        },
      ).result,
    ).toBe('recovered');
    expect(brokenSpans).toEqual([
      { name: 'model teller/teller' },
      { name: 'tool broken', failure: 'Tool broken threw' },
      { name: 'model teller/teller' },
    ]);

    // Cancelled during a model request: model span ends as 'aborted'.
    const cancelSpans: Span[] = [];
    const inReq = Promise.withResolvers<void>();
    const { models: cancelModels } = scripted((_ctx, signal) => {
      inReq.resolve();
      return waitAbort(signal);
    });
    const run = objectOf(bank, async () => undefined).run(
      'inv1',
      (ctx) => ask(ctx, piOf(ctx, cancelModels, []), 'wait'),
      {
        spans: cancelSpans,
      },
    );
    await inReq.promise;
    run.cancel();
    await expect(run.result).rejects.toBeInstanceOf(restate.CancelledError);
    expect(cancelSpans).toEqual([{ name: 'model teller/teller', failure: 'aborted' }]);

    // Cancelled during a tool's work: tool span ends as 'aborted'.
    const toolCancelSpans: Span[] = [];
    const inWork = Promise.withResolvers<void>();
    const { models: toolCancelModels } = scripted(async () => callTools([['slow_work', {}]]));
    const slowWork = emptyTool('slow_work', async (_args, _api, context) => {
      inWork.resolve();
      await waitAbort(context.abortSignal);
      return { output: [] };
    });
    const toolRun = objectOf(bank, async () => undefined).run(
      'inv1',
      (ctx) => ask(ctx, piOf(ctx, toolCancelModels, [slowWork]), 'go'),
      { spans: toolCancelSpans },
    );
    await inWork.promise;
    toolRun.cancel();
    await expect(toolRun.result).rejects.toBeInstanceOf(restate.CancelledError);
    expect(toolCancelSpans).toEqual([{ name: 'model teller/teller' }, { name: 'tool slow_work', failure: 'aborted' }]);
  });
});
