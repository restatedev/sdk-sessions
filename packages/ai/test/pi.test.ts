// pi-durable natively on a plain session object, with only the integration's
// entry (@restatedev/ai/pi): a turn whose attempt dies in a tool
// call is finished by the next attempt of the same invocation, without asking
// the model again for what pi stored, and the tool's call to another object
// carries the same idempotency key both times. A second message continues
// pi's history; a view reads it back. `withPi` hands each invocation a fresh
// registry, one `ask`, reads that resume nothing, and a Harness kept alive,
// that aborts a left run, opened on first use and closed at the closure's end.
import { describe, expect, it, type MockInstance, vi } from 'vitest';
import * as restate from '@restatedev/sessions';
import { BACKGROUND_CONTEXT } from '@earendil-works/chord/context';
import { createModels } from '@earendil-works/pi-ai/models';
import { obj, int } from '@earendil-works/pi-schema';
import {
  createRegistry,
  defineExtension,
  defineTool,
  Harness,
  type Registry,
  ROOT_CONVERSATION_ID,
} from '@earendil-works/pi-durable';
import {
  type Commits,
  keptModels,
  keptTools,
  openSqlKvStorage,
  type PiOptions,
  SqlKvDatabase,
  withPi,
} from '@restatedev/ai/pi';
import { callTools, fakeProvider, say, teller, textOf, unavailable } from './fakes/pi.ts';
import { bankDyingIn, objectOf } from './attempt.ts';

const books = restate.sessionObject({
  name: 'books',
  handlers: { transfer: async (_ctx, t: { from: number; to: number; amount: number }) => `moved ${t.amount}` },
});
const bank = restate.sessionObject({ name: 'pi_bank', handlers: {} });

/** The teller, counting the model's requests, and the attempt's open `ctx.working` scopes (`open`) at each. */
function tellerModels(open: () => number = () => 0) {
  const asked: string[] = [];
  const kept: number[] = [];
  /** The messages the model saw, at each request. */
  const seen: number[] = [];
  const models = createModels();
  models.setProvider(
    fakeProvider('teller', 'teller', (context) => {
      asked.push(textOf(context.messages.at(-1)!.content));
      seen.push(context.messages.length);
      kept.push(open());
      return teller(context);
    }),
  );
  return { models, asked, seen, kept };
}

/** The bank's `transfer`, which calls `books` with an idempotency key of the request and the call. */
const transferOf = (ctx: restate.SessionContext) =>
  defineTool({
    name: 'transfer',
    description: 'Move money.',
    parameters: obj({ from: int(), to: int(), amount: int() }),
    replay: 'safe',
    execute: async (args, { callId }) => {
      const moved = await ctx.rpc(books, 'main', { idempotencyKey: `${ctx.request.id}:${callId}` }).transfer(args);
      return { output: [{ type: 'text', text: moved }] };
    },
  });

/** The bank's extension: `transfer`. */
const bankOf = (ctx: restate.SessionContext) => defineExtension({ name: 'bank', tools: [transferOf(ctx)] });

/** An `audit` tool, which notes the request it ran in, in `audits`. */
const auditOf = (ctx: restate.SessionContext, audits: string[]) =>
  defineTool({
    name: 'audit',
    description: 'Audit the books.',
    parameters: obj({}),
    replay: 'safe',
    execute: async () => {
      audits.push(ctx.request.id);
      return { output: [{ type: 'text', text: 'audited' }] };
    },
  });

/** The bank's tools in a registry. */
function registryOf(ctx: restate.SessionContext) {
  const registry = createRegistry();
  registry.install(bankOf(ctx));
  return registry;
}

/** Submits `message` under the request id, waits for its run, and returns the answer. */
async function answerIn(ctx: restate.SessionContext, harness: Harness, message: string) {
  const context = BACKGROUND_CONTEXT;
  const root = await harness.root(context, { agent: { model: { provider: 'teller', modelId: 'teller' } } });
  const submission = await root.submit({ type: 'input', content: message, requestId: ctx.request.id }, context);
  const { status, reason } = await submission.wait(context);
  if (status !== 'done') throw new restate.TerminalError(`unanswered: ${reason ?? status}`);
  const { messages } = await root.context(context);
  return textOf(messages.at(-1)!.content);
}

/** A turn of pi for `message`, once per invocation, wired with the pieces. */
async function turn(ctx: restate.SessionContext, message: string, models: ReturnType<typeof createModels>) {
  const context = BACKGROUND_CONTEXT;
  const harness = await Harness.open(
    await openSqlKvStorage(ctx.db),
    {
      models: keptModels(ctx, models),
      registry: keptTools(ctx, registryOf(ctx)),
      settings: { restartLimit: Infinity },
    },
    context,
  );
  try {
    return await answerIn(ctx, harness, message);
  } finally {
    await harness.close(context);
  }
}

/** `read` on a read-only Harness over `db`, opened with the pieces. */
async function readOnly<T>(db: restate.Database, read: (harness: Harness) => Promise<T>) {
  const context = BACKGROUND_CONTEXT;
  const harness = await Harness.open(
    await openSqlKvStorage(db),
    { models: createModels(), registry: createRegistry(), readOnly: true },
    context,
  );
  try {
    return await read(harness);
  } finally {
    await harness.close(context);
  }
}

/** pi's history, read through a read-only Harness over `db`. */
const historyIn = (db: restate.Database) =>
  readOnly(db, async (harness) => {
    const context = BACKGROUND_CONTEXT;
    // The root conversation, if a turn made it: `harness.root` would make it, which a read-only Harness refuses.
    const root = await harness.conversation(ROOT_CONVERSATION_ID, context);
    if (!root) return [];
    const { messages } = await root.context(context);
    // The model's context: pi's system prompt first, then the conversation.
    return messages.flatMap((m) => (m.role === 'system' ? [] : [`${m.role}: ${textOf(m.content)}`]));
  });

/** pi's history, read in a view: a view's database reads only, and `openSqlKvStorage` takes a handler's. */
const history = (ctx: restate.ViewContext) => historyIn(ctx.db as restate.Database);

/**
 * A turn of pi for `message` with its commits written as `commits` says. With `'effects'`, it drives the batch
 * itself, as pi/index.ts says a caller must: the commits between two effects share one transaction, so each effect
 * (a model request, a tool) writes what came before it first, and so does the run's end.
 */
async function batchedTurn(
  ctx: restate.SessionContext,
  message: string,
  models: ReturnType<typeof createModels>,
  commits: Commits,
) {
  const context = BACKGROUND_CONTEXT;
  let lost: unknown;
  const database = new SqlKvDatabase(ctx.db, { commits, failed: (error) => (lost = error) });
  const transfer = defineTool({
    name: 'transfer',
    description: 'Move money.',
    parameters: obj({ from: int(), to: int(), amount: int() }),
    replay: 'safe',
    execute: async (args, { callId }) => {
      // A tool is an effect: what pi committed before it is written first, and its own commits are not batched.
      const ended = database.effectStarted();
      try {
        await database.flush();
        const moved = await ctx.rpc(books, 'main', { idempotencyKey: `${ctx.request.id}:${callId}` }).transfer(args);
        return { output: [{ type: 'text', text: moved }] };
      } finally {
        ended();
      }
    },
  });
  const registry = createRegistry();
  registry.install(defineExtension({ name: 'bank', tools: [transfer] }));
  const effects = { started: () => database.effectStarted(), flush: () => database.flush() };
  const harness = await Harness.open(
    await openSqlKvStorage(ctx.db, database),
    {
      models: keptModels(ctx, models, effects),
      registry: keptTools(ctx, registry),
      settings: { restartLimit: Infinity },
    },
    context,
  );
  try {
    const root = await harness.root(context, { agent: { model: { provider: 'teller', modelId: 'teller' } } });
    database.armed = true;
    try {
      const submission = await root.submit({ type: 'input', content: message, requestId: ctx.request.id }, context);
      const { status, reason } = await submission.wait(context);
      if (status !== 'done') throw new restate.TerminalError(`unanswered: ${reason ?? status}`);
    } finally {
      database.armed = false;
      await database.flush();
    }
    if (lost !== undefined) throw lost;
    const { messages } = await root.context(context);
    return textOf(messages.at(-1)!.content);
  } finally {
    await harness.close(context);
  }
}

describe('pi on a plain session object, through its integration', () => {
  it('[T-8][T-12][A-16][U-7] finishes a turn its attempt died in, without asking the model again, and continues it', async () => {
    const { models, asked, seen, kept } = tellerModels(() => object.open());
    // The first attempt dies in the tool's call: it never returns.
    const { object, calls, keptInTool, inTool } = bankDyingIn(bank, [1]);
    const first = object.run('inv1', (ctx) => turn(ctx, 'Please move 5 from 1 to 2', models));
    await inTool(1);
    first.kill();
    expect(asked).toEqual(['Please move 5 from 1 to 2']);

    const second = object.run('inv1', (ctx) => turn(ctx, 'Please move 5 from 1 to 2', models));
    expect(await second.result).toBe('Done: moved 5');
    // Asked once for the prompt, and once for the tool's result: not again for the stored tool call.
    expect(asked).toEqual(['Please move 5 from 1 to 2', 'moved 5']);
    // The tool ran again with the same call id: the same idempotency key.
    expect(calls).toHaveLength(2);
    expect(calls[1]![1].idempotencyKey).toBe(calls[0]![1].idempotencyKey);
    expect(calls[0]![1].idempotencyKey).toMatch(/^inv1:/);

    const third = object.run('inv2', (ctx) => turn(ctx, 'Hello', models));
    expect(await third.result).toBe('Ask me to "move 5 from 1 to 2", or to "audit" the books.');
    // pi's own history carried the first turn into the next invocation's request: after pi's system prompt, each
    // request saw the one before it and two messages more (a reply and what answered it).
    expect(seen).toEqual([2, 4, 6]);
    // Each model request ran kept alive (`keptModels`), and so did the tool, its call on Restate included (`keptTools`).
    expect(kept).toEqual([1, 1, 1]);
    expect(keptInTool).toEqual([1, 1]);
  });

  // Finding: pi-durable's storage cannot open on a view's database. `SqliteStorage.open` applies its migrations
  // in a transaction (CREATE TABLE IF NOT EXISTS, INSERT OR IGNORE) before anything else, also for a read-only
  // Harness, and a view's `ctx.db` has no `transaction` or `execute` (a frozen reader of query, get and values).
  it.fails('reads the history through pi in a view', async () => {
    const { models } = tellerModels();
    const object = objectOf(bank, async () => 'moved 5');
    await object.run('inv1', (ctx) => turn(ctx, 'Hello', models)).result;
    expect(await object.read(history)).toEqual([
      'user: Hello',
      'assistant: Ask me to "move 5 from 1 to 2", or to "audit" the books.',
    ]);
  });

  it('[T-7] cannot open pi-durable storage on a view: its open writes', async () => {
    const { models } = tellerModels();
    const object = objectOf(bank, async () => 'moved 5');
    await object.run('inv1', (ctx) => turn(ctx, 'Hello', models)).result;
    await expect(object.read(history)).rejects.toThrow(/transaction is not a function/);
  });

  it('reads the history through pi in a handler, as the example does', async () => {
    const { models } = tellerModels();
    const object = objectOf(bank, async () => 'moved 5');
    await object.run('inv1', (ctx) => turn(ctx, 'Hello', models)).result;
    expect(await object.run('read', (ctx) => historyIn(ctx.db)).result).toEqual([
      'user: Hello',
      'assistant: Ask me to "move 5 from 1 to 2", or to "audit" the books.',
    ]);
  });

  it('reads an empty history in a handler on a key never written', async () => {
    const object = objectOf(bank, async () => 'moved 5');
    expect(await object.run('read', (ctx) => historyIn(ctx.db)).result).toEqual([]);
  });

  it("batches pi's commits between effects natively (`commits: 'effects'`), with fewer writes", async () => {
    const writes: Record<Commits, number> = { each: 0, effects: 0 };
    for (const commits of ['each', 'effects'] as const) {
      const { models } = tellerModels();
      const object = objectOf(bank, async (call) => `moved ${(call.parameter as { amount: number }).amount}`);
      const run = object.run('inv1', (ctx) => batchedTurn(ctx, 'Please move 5 from 1 to 2', models, commits), {
        onSync: async () => void writes[commits]++,
      });
      expect(await run.result).toBe('Done: moved 5');
    }
    expect(writes.effects).toBeGreaterThan(0);
    expect(writes.effects).toBeLessThan(writes.each);
  });
});

/** The request ids of the Harness's live inputs. */
const live = (h: Harness) =>
  h
    .inspect(BACKGROUND_CONTEXT)
    .then(({ submissions }) => submissions.flatMap((s) => (s.type === 'input' ? [s.requestId] : [])));

/** Harness.open, spied: each Harness it opens, with its options and its spied `close`. */
function spyOpen() {
  const real = Harness.open.bind(Harness);
  const opened: { options: Parameters<typeof Harness.open>[1]; close: MockInstance }[] = [];
  const spy = vi.spyOn(Harness, 'open').mockImplementation(async (storage, options, context) => {
    const harness = await real(storage, options, context);
    opened.push({ options, close: vi.spyOn(harness, 'close') });
    return harness;
  });
  return { opened, [Symbol.dispose]: () => spy.mockRestore() };
}

/** `harness`'s close, spied: it closes the Harness, then fails. */
function failingClose(harness: Harness) {
  const real = harness.close.bind(harness);
  return vi.spyOn(harness, 'close').mockImplementation(async (context) => {
    await real(context);
    throw new Error('the close failed');
  });
}

/** A turn of `pi`: the bank's tools installed at the top of the closure, then `ask`. */
const chatOn = (pi: ReturnType<typeof withPi>) => (ctx: restate.SessionContext, message: string) =>
  pi(ctx, ({ ask, registry }) => {
    registry.install(bankOf(ctx));
    return ask(message);
  });

/** The root conversation's messages, read through `pi`, as `role: text` without pi's system prompt. */
const historyOn = (pi: ReturnType<typeof withPi>) => (ctx: restate.SessionContext) =>
  pi(ctx, async ({ messages }) =>
    (await messages()).flatMap((m) => (m.role === 'system' ? [] : [`${m.role}: ${textOf(m.content)}`])),
  );

describe('withPi', () => {
  const model = { provider: 'teller', modelId: 'teller' };

  it.each([
    ['as they are', (models: ReturnType<typeof createModels>) => models, undefined],
    ['as functions', (models: ReturnType<typeof createModels>) => () => models, () => undefined],
  ] as const)(
    "[T-10][U-7] keeps harness()'s model requests and tool calls alive, with models and settings given %s",
    async (_how, given, settings) => {
      const { models, asked, kept } = tellerModels(() => object.open());
      const { object, calls, keptInTool } = bankDyingIn(bank, []);
      const pi = withPi({ models: given(models), settings });
      const answer = await object.run('inv1', (ctx) =>
        pi(ctx, async ({ harness, registry }) => {
          registry.install(bankOf(ctx));
          return answerIn(ctx, await harness(), 'Please move 5 from 1 to 2');
        }),
      ).result;
      expect(answer).toBe('Done: moved 5');
      expect(asked).toEqual(['Please move 5 from 1 to 2', 'moved 5']);
      expect(kept).toEqual([1, 1]);
      expect(calls).toHaveLength(1);
      expect(keptInTool).toEqual([1]);
      expect(object.open()).toBe(0);
    },
  );

  it('[T-17][U-7] answers a tool turn, its tool installed in the closure, kept alive', async () => {
    const { models, asked, kept } = tellerModels(() => object.open());
    const { object, calls, keptInTool } = bankDyingIn(bank, []);
    const chat = chatOn(withPi({ models, agent: { model } }));
    expect(await object.run('inv1', (ctx) => chat(ctx, 'Please move 5 from 1 to 2')).result).toBe('Done: moved 5');
    expect(asked).toEqual(['Please move 5 from 1 to 2', 'moved 5']);
    expect(kept).toEqual([1, 1]);
    expect(calls).toHaveLength(1);
    expect(keptInTool).toEqual([1]);
  });

  it('[T-1] hands each invocation its own registry: a tool installed in one is not in the next', async () => {
    // A model that calls `transfer` for any message, and reports its result.
    const models = createModels();
    models.setProvider(
      fakeProvider('teller', 'teller', (context) =>
        context.messages.at(-1)!.role === 'toolResult'
          ? say(`Done: ${textOf(context.messages.at(-1)!.content)}`)
          : callTools([['transfer', { from: 1, to: 2, amount: 5 }]]),
      ),
    );
    const { object, calls } = bankDyingIn(bank, []);
    const pi = withPi({ models, agent: { model } });
    const registries: Registry[] = [];
    const chat = (ctx: restate.SessionContext, install: boolean) =>
      pi(ctx, ({ ask, registry }) => {
        registries.push(registry);
        if (install) registry.install(bankOf(ctx));
        return ask('Please move 5 from 1 to 2');
      });
    expect(await object.run('inv1', (ctx) => chat(ctx, true)).result).toBe('Done: moved 5');
    // The model calls `transfer` again, which this invocation does not have: pi answers it as not available.
    expect(await object.run('inv2', (ctx) => chat(ctx, false)).result).toMatch(
      /^Done: .*Tool transfer is not available/s,
    );
    expect(calls).toHaveLength(1);
    expect(registries[1]).not.toBe(registries[0]);
    expect(registries[1]!.snapshot().tools()).toEqual([]);
  });

  it('[T-17][U-7] answers a tool turn, its tool given by the `tools` option, kept alive', async () => {
    const { models, asked, kept } = tellerModels(() => object.open());
    const { object, calls, keptInTool } = bankDyingIn(bank, []);
    const pi = withPi({ models, agent: { model }, tools: (ctx) => [transferOf(ctx)] });
    const answer = await object.run('inv1', (ctx) => pi(ctx, ({ ask }) => ask('Please move 5 from 1 to 2'))).result;
    expect(answer).toBe('Done: moved 5');
    expect(asked).toEqual(['Please move 5 from 1 to 2', 'moved 5']);
    expect(kept).toEqual([1, 1]);
    expect(calls).toHaveLength(1);
    expect(keptInTool).toEqual([1]);
  });

  it("[T-1] calls the `tools` option once per invocation, with its ctx: each turn's tool is bound to its own", async () => {
    const { models } = tellerModels();
    const { object, calls } = bankDyingIn(bank, []);
    const tools = vi.fn<NonNullable<PiOptions['tools']>>((ctx) => [transferOf(ctx)]);
    const pi = withPi({ models, agent: { model }, tools });
    const seen: restate.SessionContext[] = [];
    const chat = (ctx: restate.SessionContext) =>
      pi(ctx, ({ ask, registry }) => {
        seen.push(ctx);
        // The option's tools are in the closure's registry already.
        expect(
          registry
            .snapshot()
            .tools()
            .map(({ tool }) => tool.name),
        ).toEqual(['transfer']);
        return ask('Please move 5 from 1 to 2');
      });
    expect(await object.run('inv1', chat).result).toBe('Done: moved 5');
    expect(await object.run('inv2', chat).result).toBe('Done: moved 5');
    expect(tools).toHaveBeenCalledTimes(2);
    expect(tools.mock.calls[0]![0]).toBe(seen[0]);
    expect(tools.mock.calls[1]![0]).toBe(seen[1]);
    expect(calls.map(([, call]) => call.idempotencyKey)).toEqual([
      expect.stringMatching(/^inv1:/),
      expect.stringMatching(/^inv2:/),
    ]);
  });

  it.each([
    ['names it gets its tools', ['withPi.tools', 'audit'], /^Done: moved 5$/, 1],
    ['leaves it out does not', ['audit'], /^Done: .*Tool transfer is not available/s, 0],
  ] as const)(
    "[T-9][T-17][A-32] installs the `tools` option's tools as the extension `withPi.tools`: a selection by name that %s",
    async (_how, names, answered, transfers) => {
      const { models } = tellerModels();
      const { object, calls } = bankDyingIn(bank, []);
      // Selected by name, as pi stores a selection: `audit` is installed in the closure.
      const extensions = names.map((name) => defineExtension({ name }));
      const pi = withPi({ models, agent: { model, extensions }, tools: (ctx) => [transferOf(ctx)] });
      const answer = await object.run('inv1', (ctx) =>
        pi(ctx, ({ ask, registry }) => {
          registry.install(defineExtension({ name: 'audit', tools: [auditOf(ctx, [])] }));
          return ask('Please move 5 from 1 to 2');
        }),
      ).result;
      expect(answer).toMatch(answered);
      expect(calls).toHaveLength(transfers);
    },
  );

  it('[T-14][A-16] runs again a tool call of the `tools` option a crash cut off, under the same call id', async () => {
    const { models, asked } = tellerModels();
    const { object, calls, inTool } = bankDyingIn(bank, [1]);
    const pi = withPi({ models, agent: { model }, tools: (ctx) => [transferOf(ctx)] });
    const chat = (ctx: restate.SessionContext) => pi(ctx, ({ ask }) => ask('Please move 5 from 1 to 2'));
    const first = object.run('inv1', chat);
    await inTool(1);
    first.kill();
    expect(await object.run('inv1', chat).result).toBe('Done: moved 5');
    expect(asked).toEqual(['Please move 5 from 1 to 2', 'moved 5']);
    expect(calls).toHaveLength(2);
    expect(calls[1]![1].idempotencyKey).toBe(calls[0]![1].idempotencyKey);
  });

  it('[T-17] takes tools from the `tools` option and the closure together', async () => {
    const { models } = tellerModels();
    const { object, calls } = bankDyingIn(bank, []);
    const audits: string[] = [];
    const pi = withPi({ models, agent: { model }, tools: (ctx) => [transferOf(ctx)] });
    const chat = (ctx: restate.SessionContext, message: string) =>
      pi(ctx, ({ ask, registry }) => {
        registry.install(defineExtension({ name: 'audit', tools: [auditOf(ctx, audits)] }));
        return ask(message);
      });
    expect(await object.run('inv1', (ctx) => chat(ctx, 'Please move 5 from 1 to 2')).result).toBe('Done: moved 5');
    expect(await object.run('inv2', (ctx) => chat(ctx, 'Please audit the books')).result).toBe('Done: audited');
    expect(calls).toHaveLength(1);
    expect(audits).toEqual(['inv2']);
  });

  it('[T-2][T-12][A-15] answers a retried attempt of the same request without submitting the message again', async () => {
    const { models, asked } = tellerModels();
    const { object, calls, inTool } = bankDyingIn(bank, [1]);
    const pi = withPi({ models, agent: { model } });
    const chat = chatOn(pi);
    const first = object.run('inv1', (ctx) => chat(ctx, 'Please move 5 from 1 to 2'));
    await inTool(1);
    first.kill();
    expect(await object.run('inv1', (ctx) => chat(ctx, 'Please move 5 from 1 to 2')).result).toBe('Done: moved 5');
    expect(asked).toEqual(['Please move 5 from 1 to 2', 'moved 5']);
    expect(calls).toHaveLength(2);
    const said = await object.run('read', historyOn(pi)).result;
    expect(said.filter((m) => m.startsWith('user: '))).toEqual(['user: Please move 5 from 1 to 2']);
  });

  it('[T-3] takes one ask per invocation: a second is a TerminalError, and asks nothing', async () => {
    const { models, asked } = tellerModels();
    const object = objectOf(bank, async () => 'moved 5');
    const pi = withPi({ models, agent: { model } });
    let first: string | undefined;
    const run = object.run('inv1', (ctx) =>
      pi(ctx, async ({ ask }) => {
        first = await ask('Hello');
        return ask('Hello again');
      }),
    );
    await expect(run.result).rejects.toBeInstanceOf(restate.TerminalError);
    await expect(run.result).rejects.toThrow(/one ask per invocation/);
    expect(first).toBe('Ask me to "move 5 from 1 to 2", or to "audit" the books.');
    expect(asked).toEqual(['Hello']);
  });

  it('[T-11] ends a run pi does not end done with a TerminalError', async () => {
    const models = createModels();
    models.setProvider(fakeProvider('teller', 'teller', () => unavailable('503 Service Unavailable')));
    const object = objectOf(bank, async () => 'moved 5');
    const chat = chatOn(withPi({ models, agent: { model }, settings: { retry: { enabled: false } } }));
    const run = object.run('inv1', (ctx) => chat(ctx, 'Hello'));
    await expect(run.result).rejects.toBeInstanceOf(restate.TerminalError);
    await expect(run.result).rejects.toThrow(/^unanswered: /);
  });

  it("[T-11] gives pi the root conversation's agent: its model answers", async () => {
    const models = createModels();
    models.setProvider(fakeProvider('teller', 'teller', teller));
    models.setProvider(
      fakeProvider('echo', 'echo', (context) => say(`echo: ${textOf(context.messages.at(-1)!.content)}`)),
    );
    const object = objectOf(bank, async () => 'moved 5');
    const chat = chatOn(withPi({ models, agent: { model: { provider: 'echo', modelId: 'echo' } } }));
    expect(await object.run('inv1', (ctx) => chat(ctx, 'Hello')).result).toBe('echo: Hello');
  });

  it("[T-10][A-17][U-3] sets no restart limit: a tool call cut off 5 times, pi's own limit, runs again", async () => {
    const { models } = tellerModels();
    const { object, calls, inTool } = bankDyingIn(bank, [1, 2, 3, 4, 5]);
    const chat = chatOn(withPi({ models, agent: { model } }));
    for (let n = 1; n <= 5; n++) {
      const attempt = object.run('inv1', (ctx) => chat(ctx, 'Please move 5 from 1 to 2'));
      await inTool(n);
      attempt.kill();
    }
    expect(await object.run('inv1', (ctx) => chat(ctx, 'Please move 5 from 1 to 2')).result).toBe('Done: moved 5');
    expect(calls).toHaveLength(6);
  });

  it("[T-10][A-17] takes the author's restart limit: a tool call cut off once does not run again under a limit of 1", async () => {
    const { models, asked } = tellerModels();
    const { object, calls, inTool } = bankDyingIn(bank, [1]);
    const chat = chatOn(withPi({ models, agent: { model }, settings: { restartLimit: 1 } }));
    const first = object.run('inv1', (ctx) => chat(ctx, 'Please move 5 from 1 to 2'));
    await inTool(1);
    first.kill();
    expect(await object.run('inv1', (ctx) => chat(ctx, 'Please move 5 from 1 to 2')).result).toMatch(/^Done: /);
    expect(calls).toHaveLength(1);
    // The model got the cut-off call's error result instead.
    expect(asked).toHaveLength(2);
    expect(asked[1]).not.toBe('moved 5');
  });

  it('[T-16][T-18][A-17] aborts a run another invocation left before the work, and a read leaves it', async () => {
    const { models, asked } = tellerModels();
    const { object, calls, inTool } = bankDyingIn(bank, [1]);
    const pi = withPi({ models, agent: { model } });
    // inv1 dies in its tool's call and is never retried: its run is left.
    const first = object.run('inv1', (ctx) => chatOn(pi)(ctx, 'Please move 5 from 1 to 2'));
    await inTool(1);
    first.kill();
    // A read opens one read-only Harness, with the author's models as they are, and leaves the run.
    {
      using spied = spyOpen();
      await object.run('read', (ctx) => pi(ctx, ({ messages }) => messages())).result;
      expect(spied.opened).toHaveLength(1);
      expect(spied.opened[0]!.options.readOnly).toBe(true);
      expect(spied.opened[0]!.options.models).toBe(models);
      expect(spied.opened[0]!.close).toHaveBeenCalledOnce();
    }
    expect(await object.run('look', (ctx) => readOnly(ctx.db, live)).result).toEqual(['inv1']);
    // Before inv2's work, the left run is aborted: its tool is not called again, and its prompt not asked again.
    const second = object.run('inv2', (ctx) =>
      pi(ctx, async ({ harness, registry }) => {
        registry.install(bankOf(ctx));
        const h = await harness();
        expect(await live(h)).toEqual([]);
        return answerIn(ctx, h, 'Hello');
      }),
    );
    expect(await second.result).toBe('Ask me to "move 5 from 1 to 2", or to "audit" the books.');
    expect(calls).toHaveLength(1);
    expect(asked).toEqual(['Please move 5 from 1 to 2', 'Hello']);
  });

  it('[T-6][T-10] opens nothing until used, then one Harness for writing, read through after an ask, and closes it', async () => {
    const { models } = tellerModels();
    const object = objectOf(bank, async () => 'moved 5');
    const pi = withPi({ models, agent: { model } });
    using spied = spyOpen();
    await object.run('inv0', (ctx) => pi(ctx, async () => 'nothing')).result;
    expect(spied.opened).toHaveLength(0);
    const said = await object.run('inv1', (ctx) =>
      pi(ctx, async ({ ask, messages }) => {
        await ask('Hello');
        return (await messages()).map((m) => m.role);
      }),
    ).result;
    expect(said).toEqual(['user', 'assistant']);
    expect(spied.opened).toHaveLength(1);
    expect(spied.opened[0]!.options.readOnly).toBeUndefined();
    expect(spied.opened[0]!.close).toHaveBeenCalledOnce();
  });

  it('[T-5] closes the Harness when the work throws', async () => {
    const { models } = tellerModels();
    const { object } = bankDyingIn(bank, []);
    const pi = withPi({ models });
    let close: MockInstance | undefined;
    const run = object.run('inv1', (ctx) =>
      pi(ctx, async ({ harness }) => {
        close = vi.spyOn(await harness(), 'close');
        throw new Error('the work failed');
      }),
    );
    await expect(run.result).rejects.toThrow('the work failed');
    expect(close).toHaveBeenCalledOnce();
  });

  it("[T-5] keeps the work's error when closing the Harness fails too", async () => {
    const { models } = tellerModels();
    const object = objectOf(bank, async () => 'moved 5');
    const pi = withPi({ models });
    let close: MockInstance | undefined;
    const run = object.run('inv1', (ctx) =>
      pi(ctx, async ({ harness }) => {
        close = failingClose(await harness());
        throw new restate.TerminalError('the work failed');
      }),
    );
    await expect(run.result).rejects.toBeInstanceOf(restate.TerminalError);
    await expect(run.result).rejects.toThrow('the work failed');
    expect(close).toHaveBeenCalledOnce();
  });

  it('[T-5] fails the invocation when closing the Harness fails after the work succeeded', async () => {
    const { models } = tellerModels();
    const object = objectOf(bank, async () => 'moved 5');
    const pi = withPi({ models });
    const run = object.run('inv1', (ctx) =>
      pi(ctx, async ({ harness }) => {
        failingClose(await harness());
        return 'done';
      }),
    );
    await expect(run.result).rejects.toThrow('the close failed');
  });

  it('[T-4] refuses to be used after its closure ended', async () => {
    const { models } = tellerModels();
    const object = objectOf(bank, async () => 'moved 5');
    const pi = withPi({ models, agent: { model } });
    let leaked: Parameters<Parameters<typeof pi>[1]>[0] | undefined;
    await object.run('inv1', (ctx) => pi(ctx, async (given) => void (leaked = given))).result;
    await expect(leaked!.ask('Hello')).rejects.toThrow(/has ended/);
    await expect(leaked!.messages()).rejects.toThrow(/has ended/);
    // A promise that rejects, not a synchronous throw.
    const harness = leaked!.harness();
    await expect(harness).rejects.toThrow(/has ended/);
    // A plain Error, which Restate retries: not a TerminalError.
    for (const late of [leaked!.ask('Hello'), leaked!.messages(), leaked!.harness()]) {
      const error = await late.catch((e: unknown) => e);
      expect(error).toBeInstanceOf(Error);
      expect(error).not.toBeInstanceOf(restate.TerminalError);
    }
    // The registry stays writable.
    expect(() => leaked!.registry.install(defineExtension({ name: 'late' }))).not.toThrow();
  });

  it('[T-6][T-18] reads no messages on a key never written', async () => {
    const object = objectOf(bank, async () => 'moved 5');
    const pi = withPi({ models: createModels() });
    expect(await object.run('read', (ctx) => pi(ctx, ({ messages }) => messages())).result).toEqual([]);
  });

  it("[T-6][T-18] reads the turn's messages, and writes, asks and calls nothing, a run another invocation left included", async () => {
    const { models, asked } = tellerModels();
    const { object, calls, inTool } = bankDyingIn(bank, [2]);
    const pi = withPi({ models, agent: { model } });
    await object.run('inv1', (ctx) => chatOn(pi)(ctx, 'Hello')).result;
    // inv2 dies in its tool's call and is never retried: its run is left.
    const left = object.run('inv2', (ctx) => chatOn(pi)(ctx, 'Please move 5 from 1 to 2'));
    await inTool(2);
    left.kill();
    let writes = 0;
    const read = object.run('read', historyOn(pi), { onSync: async () => void writes++ });
    expect((await read.result).slice(0, 3)).toEqual([
      'user: Hello',
      'assistant: Ask me to "move 5 from 1 to 2", or to "audit" the books.',
      'user: Please move 5 from 1 to 2',
    ]);
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(writes).toBe(0);
    expect(asked).toEqual(['Hello', 'Please move 5 from 1 to 2']);
    expect(calls).toHaveLength(1);
  });
});

describe('keptModels', () => {
  // pi-durable cancels a deferred response as it stops a run after a cancellation, when the stop signal has
  // aborted: the cancel request is kept alive, with no stop signal joined to the caller's.
  it("cancels a deferred response in ctx.working, with the caller's own signal, after the stop signal aborted", async () => {
    let working = false;
    const received: { signal: AbortSignal | undefined; working: boolean }[] = [];
    const provider = fakeProvider('teller', 'teller', teller);
    const models = createModels();
    models.setProvider(
      new Proxy(provider, {
        get(target, name, receiver) {
          const value = Reflect.get(target, name, receiver) as unknown;
          if (name !== 'cancelDeferred' || typeof value !== 'function') return value;
          return (...args: unknown[]) => {
            received.push({ signal: (args[2] as { signal?: AbortSignal } | undefined)?.signal, working });
            return (value as (...a: unknown[]) => unknown).apply(target, args);
          };
        },
      }),
    );
    const stopped = new AbortController();
    stopped.abort(new restate.CancelledError());
    const ctx = {
      stoppable: <T>(fn: (signal: AbortSignal) => Promise<T>) => fn(stopped.signal),
      working: async <T>(fn: () => Promise<T>) => {
        working = true;
        try {
          return await fn();
        } finally {
          working = false;
        }
      },
    } as unknown as restate.SessionContext;
    const caller = new AbortController();
    const model = models.getModel('teller', 'teller')!;
    await keptModels(ctx, models).cancelDeferred(model, { id: 'job' } as never, { signal: caller.signal });
    expect(received).toEqual([{ signal: caller.signal, working: true }]);
    expect(received[0]!.signal).toBe(caller.signal);
  });
});
