// LangGraph through `withLangGraph`, rule by rule (docs/semantics.md, sections
// 3 to 6): each test names the rules and assumptions it asserts. The model is
// the scripted teller, which may hold a request open until the run's signal
// aborts it, so that an attempt can end, or the invocation be cancelled,
// during it. The assumptions about LangGraph (A-21 to A-24, A-38, A-39) are
// asserted on LangGraph as installed.
import { describe, expect, it } from 'vitest';
import * as restate from '@restatedev/sessions';
import { type BaseMessage, HumanMessage, RemoveMessage } from '@langchain/core/messages';
import type { ChatResult } from '@langchain/core/outputs';
import { tool } from '@langchain/core/tools';
import { MessagesAnnotation, START, StateGraph } from '@langchain/langgraph';
import { ToolNode, toolsCondition } from '@langchain/langgraph/prebuilt';
import { z } from 'zod';
import { KeepRunAlive, SqlCheckpointSaver, withLangGraph } from '@restatedev/ai/langgraph';
import { Teller } from './fakes/langgraph.ts';
import { attempt, bankDyingIn, type Call, objectOf, until } from './attempt.ts';

const books = restate.sessionObject({
  name: 'books',
  handlers: { transfer: async (_ctx, t: { from: number; to: number; amount: number }) => `moved ${t.amount}` },
});
const bank = restate.sessionObject({ name: 'langgraph_rules_bank', handlers: {} });

/** A model request as the teller saw it: its last message, its human messages, and how it ended. */
interface Request {
  last: string;
  humans: number;
  how?: 'answered' | 'aborted' | 'failed';
}

/**
 * The teller, whose request `n` (from 1) `holds` says to hold open until its signal aborts, or to fail: each request
 * noted in `requests`.
 */
class ScriptedTeller extends Teller {
  readonly requests: Request[] = [];
  holds: (n: number) => 'hang' | 'fail' | undefined = () => undefined;
  override async _generate(messages: BaseMessage[], options?: this['ParsedCallOptions']): Promise<ChatResult> {
    const request: Request = {
      last: messages.at(-1)!.text,
      humans: messages.filter((m) => m.getType() === 'human').length,
    };
    this.requests.push(request);
    const how = this.holds(this.requests.length);
    if (how === 'fail') {
      request.how = 'failed';
      throw new Error('503 Service Unavailable');
    }
    if (how === 'hang') {
      const signal = options?.signal;
      return new Promise((_resolve, reject) => {
        const abort = () => {
          request.how = 'aborted';
          reject(signal!.reason as Error);
        };
        if (signal?.aborted) abort();
        signal?.addEventListener('abort', abort, { once: true });
      });
    }
    request.how = 'answered';
    const message = this.reply(messages);
    return { generations: [{ text: message.text, message }] };
  }
}

/** The teller's tool: moves money through `books`, under the example's idempotency key, in `ctx.suspendable` if asked. */
const transferOf = (ctx: Pick<restate.SessionContext, 'rpc' | 'request' | 'suspendable'>, suspends = false) =>
  tool(
    async (args, { toolCall }) => {
      const call = () => ctx.rpc(books, 'main', { idempotencyKey: `${ctx.request.id}:${toolCall!.id}` }).transfer(args);
      return suspends ? ctx.suspendable(call) : call();
    },
    {
      name: 'transfer',
      description: 'Move money.',
      schema: z.object({ from: z.number(), to: z.number(), amount: z.number() }),
    },
  );

/** The graph: the model, and the tools it calls, until it answers. */
function graphOf(ctx: restate.SessionContext, model: Teller, suspends = false) {
  const tools = [transferOf(ctx, suspends)];
  return new StateGraph(MessagesAnnotation)
    .addNode('model', async ({ messages }) => ({ messages: [await model.bindTools(tools).invoke(messages)] }))
    .addNode('tools', new ToolNode(tools))
    .addEdge(START, 'model')
    .addConditionalEdges('model', toolsCondition)
    .addEdge('tools', 'model');
}

/** `withLangGraph` on the graph, with `model`: each state read the database refused noted in `refused`. */
const tellerOf = (model: Teller, suspends = false, refused?: unknown[]) =>
  withLangGraph({
    app: (ctx, checkpointer) => {
      if (refused !== undefined) {
        const getTuple = checkpointer.getTuple.bind(checkpointer);
        checkpointer.getTuple = (config) =>
          getTuple(config).catch((error: unknown) => {
            refused.push(error);
            throw error;
          });
      }
      return graphOf(ctx, model, suspends).compile({ checkpointer });
    },
  });

/** The thread's messages as `type: text`, read in a view. */
const historyOf = (object: ReturnType<typeof objectOf>) =>
  object.read((ctx) =>
    tellerOf(new Teller({}))(ctx, async ({ messages }) => (await messages()).map((m) => `${m.getType()}: ${m.text}`)),
  );

/** The tables of the key's database, read in a handler of its own. */
const tablesOf = async (object: ReturnType<typeof objectOf>) =>
  (
    await object.run('tables', (ctx) =>
      ctx.db.values("SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name"),
    ).result
  )
    .flat()
    .map(String);

/** Runs attempts of invocation `id` and ends each once its model request is out, `times` times. */
async function cutOff(
  object: ReturnType<typeof objectOf>,
  model: ScriptedTeller,
  id: string,
  handler: (ctx: restate.SessionContext) => Promise<unknown>,
  times: number,
) {
  for (let n = 0; n < times; n++) {
    const from = model.requests.length;
    const run = object.run(id, handler);
    await until(() => model.requests.length > from, 'a model request out');
    run.kill();
    await until(() => model.requests.at(-1)!.how !== undefined, 'the request’s end');
  }
}

/** An app of a graph of one node, `step`, compiled with `checkpointer`. */
const stepping = (checkpointer: SqlCheckpointSaver, step: () => Promise<{ messages: BaseMessage[] }>) =>
  new StateGraph(MessagesAnnotation).addNode('step', step).addEdge(START, 'step').compile({ checkpointer });

/** A view's closure on key `map` that reads, has its session retired by a failure, and reads again. */
async function readRetiredIn(map: Map<string, Uint8Array>, shared: boolean) {
  const teller = tellerOf(new Teller({}));
  const sql = attempt({ map, key: 'k', id: 'reader', object: bank, shared });
  return sql.end(() =>
    teller((shared ? sql.view : sql.ctx) as restate.SessionContext, async ({ messages }) => {
      const before = await messages();
      // A statement that ends the transaction of a body fails, and ends the session: the next call opens another.
      await expect(sql.db.transaction((tx) => tx.execute('COMMIT'))).rejects.toThrow(/the session has ended/);
      const after = await messages().catch((error: unknown) => error);
      return { before, after };
    }),
  );
}

describe('withLangGraph: the closure', () => {
  it('[T-6] messages() in a handler on a key never written stores LangGraph’s tables; in a view it writes nothing', async () => {
    const control = objectOf(bank, async () => 'moved 5');
    await control.run('read', (ctx) => ctx.db.values('SELECT 1')).result;
    expect(control.map.size).toBe(0);
    const teller = tellerOf(new Teller({}));
    const viewed = objectOf(bank, async () => 'moved 5');
    expect(await historyOf(viewed)).toEqual([]);
    expect(viewed.map.size).toBe(0);
    const object = objectOf(bank, async () => 'moved 5');
    let writes = 0;
    const read = object.run('read', (ctx) => teller(ctx, ({ messages }) => messages()), {
      onSync: async () => void writes++,
    });
    expect(await read.result).toEqual([]);
    expect(writes).toBeGreaterThan(0);
    expect(await tablesOf(object)).toEqual(
      expect.arrayContaining([
        'restate_langgraph_channel_values',
        'restate_langgraph_checkpoints',
        'restate_langgraph_writes',
      ]),
    );
  });

  it('[T-9] owns tables prefixed `restate_langgraph_`, and the message’s id is the invocation id', async () => {
    const object = objectOf(bank, async () => 'moved 5');
    const teller = tellerOf(new Teller({}));
    await object.run('inv1', (ctx) => teller(ctx, ({ ask }) => ask('Hello'))).result;
    const ids = await object.read((ctx) => teller(ctx, async ({ messages }) => (await messages()).map((m) => m.id)));
    expect(ids[0]).toBe('inv1');
    const tables = await tablesOf(object);
    expect(
      tables.filter((t) => !t.startsWith('restate_langgraph_') && !t.startsWith('_') && !t.startsWith('sqlite_')),
    ).toEqual([]);
  });

  it('[T-19] builds the app once per closure, given the context and a SqlCheckpointSaver over ctx.db', async () => {
    const object = objectOf(bank, async () => 'moved 5');
    const built: [restate.SessionContext, SqlCheckpointSaver][] = [];
    const teller = withLangGraph({
      app: (ctx, checkpointer) => {
        built.push([ctx, checkpointer]);
        return graphOf(ctx, new Teller({})).compile({ checkpointer });
      },
    });
    let given: restate.SessionContext | undefined;
    const same = await object.run('inv1', (ctx) => {
      given = ctx;
      return teller(ctx, async ({ app, ask, messages }) => {
        const first = app;
        await messages();
        await ask('Hello');
        return first === app;
      });
    }).result;
    expect(same).toBe(true);
    expect(built).toHaveLength(1);
    expect(built[0]![0]).toBe(given);
    expect(built[0]![1]).toBeInstanceOf(SqlCheckpointSaver);
  });

  it('[T-20] gives a handler the config of its runs: the thread, durability sync, KeepRunAlive and its signal', async () => {
    const object = objectOf(bank, async () => 'moved 5');
    const teller = withLangGraph({
      app: (ctx, checkpointer) => graphOf(ctx, new Teller({})).compile({ checkpointer }),
      thread: 't',
    });
    const config = await object.run('inv1', (ctx) => teller(ctx, (given) => given.config)).result;
    expect(Object.keys(config).toSorted()).toEqual(['callbacks', 'configurable', 'durability', 'signal']);
    expect(config.configurable).toEqual({ thread_id: 't' });
    expect(config.durability).toBe('sync');
    expect(config.callbacks).toHaveLength(1);
    expect(config.callbacks[0]).toBeInstanceOf(KeepRunAlive);
    expect(config.signal).toBe(config.callbacks[0]!.signal);
  });

  it('[T-5] releases the scopes its callbacks hold open when the closure returns', async () => {
    const object = objectOf(bank, async () => 'moved 5');
    let during = 0;
    const answer = await object.run('inv1', (ctx) =>
      tellerOf(new Teller({}))(ctx, async ({ config }) => {
        // A model request starts, as LangChain reports it, and reports no end.
        config.callbacks[0]!.handleChatModelStart({}, [], 'run1');
        during = object.open();
        return 'done';
      }),
    ).result;
    expect(answer).toBe('done');
    expect(during).toBe(1);
    expect(object.open()).toBe(0);
  });
});

describe('withLangGraph: a turn across attempts', () => {
  it('[T-21][A-32] a graph that removes the request’s message from the state asks it again on a retry', async () => {
    const object = objectOf(bank, async () => 'moved 5');
    let asked = 0;
    const teller = withLangGraph({
      app: (ctx, checkpointer) =>
        stepping(checkpointer, async () => {
          asked++;
          return { messages: [new RemoveMessage({ id: ctx.request.id }), new HumanMessage(`answer ${asked}`)] };
        }),
    });
    const chat = (ctx: restate.SessionContext) => teller(ctx, ({ ask }) => ask('Hello'));
    expect(await object.run('inv1', chat).result).toBe('answer 1');
    // The retry of the same invocation does not find its message: it runs the graph again.
    expect(await object.run('inv1', chat).result).toBe('answer 2');
    expect(asked).toBe(2);
  });

  it('[T-22] a model request cut off by the attempt’s end is made again, with no limit: five cut-offs, and the sixth answers', async () => {
    const model = new ScriptedTeller({});
    model.holds = (n) => (n <= 5 ? 'hang' : undefined);
    const object = objectOf(bank, async () => 'moved 5');
    const chat = (ctx: restate.SessionContext) => tellerOf(model)(ctx, ({ ask }) => ask('Hello'));
    await cutOff(object, model, 'inv1', chat, 5);
    expect(await object.run('inv1', chat).result).toMatch(/^Ask me/);
    expect(model.requests.map((r) => [r.last, r.humans, r.how])).toEqual([
      ...Array.from({ length: 5 }, () => ['Hello', 1, 'aborted']),
      ['Hello', 1, 'answered'],
    ]);
  });

  it('[T-24] a failed model request rejects the turn with a retryable error, and the retry resumes the run', async () => {
    const model = new ScriptedTeller({});
    model.holds = (n) => (n === 1 ? 'fail' : undefined);
    const object = objectOf(bank, async () => 'moved 5');
    const chat = (ctx: restate.SessionContext) => tellerOf(model)(ctx, ({ ask }) => ask('Hello'));
    const first = object.run('inv1', chat);
    await expect(first.result).rejects.toThrow('503 Service Unavailable');
    await expect(first.result).rejects.not.toBeInstanceOf(restate.TerminalError);
    // Restate retries the invocation: the run resumes from the stored input.
    expect(await object.run('inv1', chat).result).toMatch(/^Ask me/);
    expect(model.requests.map((r) => [r.last, r.humans, r.how])).toEqual([
      ['Hello', 1, 'failed'],
      ['Hello', 1, 'answered'],
    ]);
  });

  it("[A-21] stores the input checkpoint, and has its commit acked, before the run's first model request", async () => {
    let inFlight = 0;
    let pending = -1;
    let image: Map<string, Uint8Array> | undefined;
    const object = objectOf(bank, async () => 'moved 5');
    class Recording extends Teller {
      override async _generate(messages: BaseMessage[]): Promise<ChatResult> {
        pending = inFlight;
        image = new Map(object.map);
        const message = this.reply(messages);
        return { generations: [{ text: message.text, message }] };
      }
    }
    // The tables exist already: the first commit of the turn is its input's.
    await object.run('inv0', (ctx) => tellerOf(new Teller({}))(ctx, ({ messages }) => messages())).result;
    await object.run('inv1', (ctx) => tellerOf(new Recording({}))(ctx, ({ ask }) => ask('Hello')), {
      // Each commit's ack takes a while: one that LangGraph did not wait for is still in flight at the request.
      onSync: async () => {
        inFlight++;
        await new Promise((resolve) => setTimeout(resolve, 10));
        inFlight--;
      },
    }).result;
    expect(pending).toBe(0);
    const durable = objectOf(bank, async () => 'moved 5');
    for (const [k, v] of image!) durable.map.set(k, v);
    expect(await historyOf(durable)).toEqual(['human: Hello']);
  });

  it('[A-22][T-26] new input on a thread with pending tasks discards them: the left tool call does not run', async () => {
    const model = new ScriptedTeller({});
    const { object, calls, inTool } = bankDyingIn(bank, [1]);
    const teller = tellerOf(model);
    const left = object.run('inv1', (ctx) => teller(ctx, ({ ask }) => ask('Please move 5 from 1 to 2')));
    await inTool(1);
    left.kill();
    expect(await object.run('inv2', (ctx) => teller(ctx, ({ ask }) => ask('Hello'))).result).toMatch(/^Ask me/);
    expect(calls).toHaveLength(1);
  });

  it("[A-39][T-24] LangGraph's default recursion limit (25) ends a run that keeps stepping, with a TerminalError", async () => {
    const object = objectOf(bank, async () => 'moved 5');
    let steps = 0;
    const looping = withLangGraph({
      app: (_ctx, checkpointer) =>
        new StateGraph(MessagesAnnotation)
          .addNode('step', async () => {
            steps++;
            return { messages: [] };
          })
          .addEdge(START, 'step')
          .addEdge('step', 'step')
          .compile({ checkpointer }),
    });
    const run = object.run('inv1', (ctx) => looping(ctx, ({ ask }) => ask('Hello')));
    await expect(run.result).rejects.toBeInstanceOf(restate.TerminalError);
    await expect(run.result).rejects.toThrow(/recursion limit/);
    expect(steps).toBe(25);
  });
});

describe('withLangGraph: a view', () => {
  it('[T-37] reopened after a failure, on a key whose stored database lacks the tables, its next read fails', async () => {
    const { before, after } = await readRetiredIn(new Map(), true);
    expect(before).toEqual([]);
    expect(after).toBeInstanceOf(restate.TerminalError);
    expect((after as Error).message).toMatch(/no such table: restate_langgraph_checkpoints/);
  });

  it('[T-37] reopened after a failure, on a key whose stored database has the tables, reads on', async () => {
    const map = new Map<string, Uint8Array>();
    const object = objectOf(bank, async () => 'moved 5');
    await object.run('inv0', (ctx) => tellerOf(new Teller({}))(ctx, ({ messages }) => messages())).result;
    for (const [k, v] of object.map) map.set(k, v);
    expect(await readRetiredIn(map, true)).toEqual({ before: [], after: [] });
  });

  it('[T-37] in a handler, reopened after a failure on a key never written, reads on: the schema was stored', async () => {
    expect(await readRetiredIn(new Map(), false)).toEqual({ before: [], after: [] });
  });
});

describe('withLangGraph: cancellation', () => {
  it("[C-5][A-23] during a tool's own work: the run ends with the CancelledError at once, nothing is kept alive after it, and the tool runs on", async () => {
    const object = objectOf(bank, async () => 'moved 5');
    const started = Promise.withResolvers<void>();
    const finish = Promise.withResolvers<void>();
    const seen: unknown[] = [];
    const work = tool(
      async (_args, config) => {
        started.resolve();
        // It ignores its signal, and notes it.
        await finish.promise;
        seen.push(config.signal?.reason);
        return 'audited';
      },
      { name: 'audit', description: 'Audits.', schema: z.object({}) },
    );
    const teller = withLangGraph({
      app: (_ctx, checkpointer) =>
        new StateGraph(MessagesAnnotation)
          .addNode('model', async ({ messages }) => ({ messages: [await new Teller({}).invoke(messages)] }))
          .addNode('tools', new ToolNode([work]))
          .addEdge(START, 'model')
          .addConditionalEdges('model', toolsCondition)
          .addEdge('tools', 'model')
          .compile({ checkpointer }),
    });
    const run = object.run('inv1', (ctx) => teller(ctx, ({ ask }) => ask('Please audit')));
    await started.promise;
    expect(object.open()).toBe(1);
    run.cancel();
    await expect(run.result).rejects.toBeInstanceOf(restate.CancelledError);
    // At once: the tool is still at work, and no scope of it keeps the attempt alive.
    expect(seen).toEqual([]);
    expect(object.open()).toBe(0);
    finish.resolve();
    await until(() => seen.length === 1, 'the tool’s end');
    expect(seen[0]).toBeInstanceOf(restate.CancelledError);
  });

  it("[C-7][C-10][T-26] while suspended on a tool's call: the retry starts cancelled and fails at the state read, writes nothing, and the next message answers the open call", async () => {
    const model = new ScriptedTeller({});
    const answers: { call: Call; fail: (error: Error) => void }[] = [];
    const object = objectOf(bank, (call) => new Promise((_resolve, reject) => answers.push({ call, fail: reject })));
    const refused: unknown[] = [];
    const teller = tellerOf(model, true, refused);
    const chat = (ctx: restate.SessionContext, message: string) => teller(ctx, ({ ask }) => ask(message));
    const first = object.run('inv1', (ctx) => chat(ctx, 'Please move 5 from 1 to 2'));
    await until(() => answers.length === 1, 'the tool’s call');
    expect(object.open()).toBe(0);
    // Restate suspends the invocation: the attempt ends, and what it awaits fails.
    first.kill();
    answers[0]!.fail(new Error('the attempt ended'));
    let writes = 0;
    const retry = object.run('inv1', (ctx) => chat(ctx, 'Please move 5 from 1 to 2'), {
      cancelled: true,
      onSync: async () => void writes++,
    });
    await expect(retry.result).rejects.toBeInstanceOf(restate.CancelledError);
    // The state read, the integration's first call of the database, took it.
    expect(refused).toEqual([expect.any(restate.CancelledError)]);
    expect(writes).toBe(0);
    expect(answers).toHaveLength(1);
    expect(model.requests).toHaveLength(1);
    expect(await object.run('inv2', (ctx) => chat(ctx, 'Hello')).result).toMatch(/^Ask me/);
    expect(answers).toHaveLength(1);
    expect(model.requests.slice(1)).toEqual([{ last: 'Hello', humans: 2, how: 'answered' }]);
    expect((await historyOf(object)).slice(0, 4)).toEqual([
      'human: Please move 5 from 1 to 2',
      'ai: On it.',
      'tool: This tool call was cancelled before it finished.',
      'human: Hello',
    ]);
  });

  it('[C-8][C-10] between two attempts: the retry starts cancelled and fails at the state read without a model request, and the next message holds the cancelled one', async () => {
    const model = new ScriptedTeller({});
    model.holds = (n) => (n === 1 ? 'hang' : undefined);
    const object = objectOf(bank, async () => 'moved 5');
    const refused: unknown[] = [];
    const chat = (ctx: restate.SessionContext, message: string) =>
      tellerOf(model, false, refused)(ctx, ({ ask }) => ask(message));
    await cutOff(object, model, 'inv1', (ctx) => chat(ctx, 'First'), 1);
    let writes = 0;
    const retry = object.run('inv1', (ctx) => chat(ctx, 'First'), {
      cancelled: true,
      onSync: async () => void writes++,
    });
    await expect(retry.result).rejects.toBeInstanceOf(restate.CancelledError);
    expect(refused).toEqual([expect.any(restate.CancelledError)]);
    expect(writes).toBe(0);
    expect(model.requests).toHaveLength(1);
    expect(await object.run('inv2', (ctx) => chat(ctx, 'Second')).result).toMatch(/^Ask me/);
    expect(model.requests.slice(1)).toEqual([{ last: 'Second', humans: 2, how: 'answered' }]);
  });

  it('[C-9] after the run ended, no scope open: ask makes no further ctx.db call, and the invocation answers', async () => {
    const object = objectOf(bank, async () => 'moved 5');
    let open = -1;
    const teller = withLangGraph({
      app: (ctx, checkpointer) => {
        const app = graphOf(ctx, new Teller({})).compile({ checkpointer });
        const invoke = app.invoke.bind(app);
        app.invoke = (async (...args: Parameters<typeof invoke>) => {
          const done = await invoke(...args);
          // The cancellation arrives as the run has ended: owed, for no scope is open.
          open = object.open();
          run.cancel();
          return done;
        }) as typeof invoke;
        return app;
      },
    });
    const run = object.run('inv1', (ctx) => teller(ctx, ({ ask }) => ask('Hello')));
    expect(await run.result).toMatch(/^Ask me/);
    expect(open).toBe(0);
  });

  it('[C-11][A-38] while LangGraph stores a step, no scope open: its next write fails with the CancelledError, the run rejects at once, and the turn ends with it', async () => {
    const object = objectOf(bank, async () => 'moved 5');
    const ran: string[] = [];
    const failed: unknown[] = [];
    const teller = withLangGraph({
      app: (_ctx, checkpointer) => {
        const putWrites = checkpointer.putWrites.bind(checkpointer);
        checkpointer.putWrites = (...args) =>
          putWrites(...args).catch((error: unknown) => {
            failed.push(error);
            throw error;
          });
        // Nodes that are no model and no tool: nothing opens a scope.
        return new StateGraph(MessagesAnnotation)
          .addNode('a', async () => {
            ran.push('a');
            return { messages: [] };
          })
          .addNode('b', async () => {
            ran.push('b');
            return { messages: [] };
          })
          .addEdge(START, 'a')
          .addEdge('a', 'b')
          .compile({ checkpointer });
      },
    });
    // The tables exist already: the turn's first commit is its input's.
    await object.run('inv0', (ctx) => teller(ctx, ({ messages }) => messages())).result;
    let cancelledAt: number | undefined;
    const run = object.run('inv1', (ctx) => teller(ctx, ({ ask }) => ask('Hello')), {
      onSync: async () => {
        if (cancelledAt === undefined) {
          cancelledAt = object.open();
          run.cancel();
        }
      },
    });
    await expect(run.result).rejects.toBeInstanceOf(restate.CancelledError);
    expect(cancelledAt).toBe(0);
    expect(failed).toEqual([expect.any(restate.CancelledError)]);
    expect(ran).toEqual([]);
  });
});
