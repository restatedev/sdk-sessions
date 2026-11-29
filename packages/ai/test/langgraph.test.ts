// LangGraph natively on a plain session object, with only the integration's
// entry (@restatedev/ai/langgraph): a run whose attempt dies in
// a tool call is resumed by the next attempt of the same invocation from its
// last checkpoint, without asking the model again for the stored reply, and
// the tool's call to another object carries the same idempotency key both
// times. A second message continues the thread; a view reads it back.
// `withLangGraph` does it for each invocation's closure: it keeps the run
// alive, stops it on a cancellation, releases its scopes, makes LangGraph's
// own repeatable errors terminal, and reads the thread without running it.
import { describe, expect, it } from 'vitest';
import * as restate from '@restatedev/sessions';
import { type AIMessage, type BaseMessage, HumanMessage, ToolMessage } from '@langchain/core/messages';
import type { ChatResult } from '@langchain/core/outputs';
import { tool } from '@langchain/core/tools';
import { Annotation, MessagesAnnotation, START, StateGraph } from '@langchain/langgraph';
import { createReactAgent, ToolNode, toolsCondition } from '@langchain/langgraph/prebuilt';
import { z } from 'zod';
import { KeepRunAlive, type LangGraph, SqlCheckpointSaver, terminalOf, withLangGraph } from '@restatedev/ai/langgraph';
import { Teller } from './fakes/langgraph.ts';
import { bankDyingIn, objectOf } from './attempt.ts';

const books = restate.sessionObject({
  name: 'books',
  handlers: { transfer: async (_ctx, t: { from: number; to: number; amount: number }) => `moved ${t.amount}` },
});
const bank = restate.sessionObject({ name: 'langgraph_bank', handlers: {} });

/** The teller, counting the model's requests: the text of each request's last message. */
class CountingTeller extends Teller {
  readonly asked: string[] = [];
  /** The attempt's open `ctx.working` scopes at each request. */
  readonly kept: number[] = [];
  open: () => number = () => 0;
  override reply(messages: BaseMessage[]) {
    this.asked.push(messages.at(-1)!.text);
    this.kept.push(this.open());
    return super.reply(messages);
  }
}

/** A message of a model request, as `RecordingTeller` notes it. */
interface Noted {
  type: string;
  text: string;
  /** An AI message's tool call ids. */
  calls: string[];
  /** A tool message's call id, and its status. */
  answers?: string;
  status?: string;
}

/** The teller, noting each request it gets in full. */
class RecordingTeller extends Teller {
  readonly requests: Noted[][] = [];
  override reply(messages: BaseMessage[]) {
    this.requests.push(
      messages.map((m) => ({
        type: m.getType(),
        text: m.text,
        calls: ((m as AIMessage).tool_calls ?? []).map((c) => c.id!),
        ...(ToolMessage.isInstance(m) && { answers: m.tool_call_id, status: m.status }),
      })),
    );
    return super.reply(messages);
  }
}

/** The tool calls of `request` that no tool message answers. */
const unanswered = (request: Noted[]) => {
  const answered = new Set(request.flatMap((m) => (m.answers === undefined ? [] : [m.answers])));
  return request.flatMap((m) => m.calls).filter((id) => !answered.has(id));
};

/** The teller's tool: moves money through `books`, under the example's idempotency key. */
const transfer = (ctx: Pick<restate.SessionContext, 'rpc' | 'request'>) =>
  tool(
    async (args, { toolCall }) =>
      ctx.rpc(books, 'main', { idempotencyKey: `${ctx.request.id}:${toolCall!.id}` }).transfer(args),
    {
      name: 'transfer',
      description: 'Move money.',
      schema: z.object({ from: z.number(), to: z.number(), amount: z.number() }),
    },
  );

/** The graph: the model, and the tools it calls, until it answers. Its tool calls through `ctx`. */
function graphOf(ctx: Pick<restate.SessionContext, 'rpc' | 'request'>, model: Teller) {
  const tools = [transfer(ctx)];
  return new StateGraph(MessagesAnnotation)
    .addNode('model', async ({ messages }) => ({ messages: [await model.bindTools(tools).invoke(messages)] }))
    .addNode('tools', new ToolNode(tools))
    .addEdge('__start__', 'model')
    .addConditionalEdges('model', toolsCondition)
    .addEdge('tools', 'model');
}

const THREAD = { configurable: { thread_id: 'main' } };

/** A run of the graph for `message`, once per invocation, with the pieces (`SqlCheckpointSaver`, `KeepRunAlive`, `terminalOf`). */
async function turn(ctx: restate.SessionContext, message: string, model: Teller) {
  const app = graphOf(ctx, model).compile({ checkpointer: new SqlCheckpointSaver(ctx.db) });
  const kept = new KeepRunAlive(ctx);
  const config = { ...THREAD, durability: 'sync' as const, callbacks: [kept] };
  // This invocation's message is in the thread if an earlier attempt gave it: its run is resumed, or done.
  const state = await app.getState(config);
  const messages = (state.values.messages ?? []) as BaseMessage[];
  const asked = messages.some((m) => m.id === ctx.request.id);
  try {
    if (asked && state.tasks.length === 0) return messages.at(-1)!.text;
    const input = asked ? null : { messages: [new HumanMessage({ id: ctx.request.id, content: message })] };
    const done = await app.invoke(input, config);
    return done.messages.at(-1)!.text;
  } catch (error) {
    throw terminalOf(error) ?? error;
  } finally {
    kept.releaseAll();
  }
}

/** The thread's messages, read through LangGraph in a view. */
async function history(ctx: restate.ViewContext) {
  const saver = new SqlCheckpointSaver(ctx.db);
  const state = await graphOf(ctx, new Teller({})).compile({ checkpointer: saver }).getState(THREAD);
  return ((state.values.messages ?? []) as BaseMessage[]).map((m) => `${m.getType()}: ${m.text}`);
}

/** A teller whose request waits until its signal aborts: what that signal was, once it aborted. */
class WaitingTeller extends Teller {
  readonly started = Promise.withResolvers<void>();
  aborted: unknown;
  override async _generate(_messages: BaseMessage[], options?: this['ParsedCallOptions']): Promise<ChatResult> {
    this.started.resolve();
    return new Promise((_resolve, reject) => {
      options?.signal?.addEventListener('abort', () => reject((this.aborted = options.signal!.reason)), { once: true });
    });
  }
}

/** `withLangGraph` on the test's graph, with `model`. */
const tellerOf = (model: Teller) =>
  withLangGraph({ app: (ctx, checkpointer) => graphOf(ctx, model).compile({ checkpointer }) });

/** `withLangGraph` on a prebuilt agent (`createReactAgent`), with `model`: the agent takes the checkpointer as it is made. */
const agentOf = (model: Teller) =>
  withLangGraph({
    app: (ctx, checkpointer) => createReactAgent({ llm: model, tools: [transfer(ctx)], checkpointer }),
  });

/** The thread's messages, as the example's history maps them, read through `teller`'s closure. */
const historyOf = (teller: ReturnType<typeof tellerOf>) => (ctx: restate.ViewContext) =>
  teller(ctx, async ({ messages }) => (await messages()).map((m) => `${m.getType()}: ${m.text}`));

/** An app of a graph of one node, `step`, compiled with `checkpointer`. */
const stepping = (step: () => Promise<{ messages: BaseMessage[] }>) => (checkpointer: SqlCheckpointSaver) =>
  new StateGraph(MessagesAnnotation).addNode('step', step).addEdge(START, 'step').compile({ checkpointer });

describe('withLangGraph', () => {
  it('[U-7][A-24] keeps model requests and tools alive, and the thread is stored', async () => {
    const model = new CountingTeller({});
    const { object, calls, keptInTool } = bankDyingIn(bank, []);
    model.open = () => object.open();
    const teller = tellerOf(model);
    expect(await object.run('inv1', (ctx) => teller(ctx, ({ ask }) => ask('Please move 5 from 1 to 2'))).result).toBe(
      'Done: moved 5',
    );
    expect(model.kept).toEqual([1, 1]);
    expect(calls).toHaveLength(1);
    expect(keptInTool).toEqual([1]);
    expect(object.open()).toBe(0);
    expect((await object.read(history)).at(-1)).toBe('ai: Done: moved 5');
  });

  it('[T-2][T-8][T-21][T-22][T-23][A-21][A-22] resumes a run its attempt died in, without asking the model again, continues the thread, and a view reads it', async () => {
    const model = new CountingTeller({});
    const { object, calls, keptInTool, inTool } = bankDyingIn(bank, [1]);
    model.open = () => object.open();
    const teller = tellerOf(model);
    const chat = (ctx: restate.SessionContext, message: string) => teller(ctx, ({ ask }) => ask(message));
    const first = object.run('inv1', (ctx) => chat(ctx, 'Please move 5 from 1 to 2'));
    await inTool(1);
    first.kill();
    expect(model.asked).toEqual(['Please move 5 from 1 to 2']);
    expect(await object.run('inv1', (ctx) => chat(ctx, 'Please move 5 from 1 to 2')).result).toBe('Done: moved 5');
    // Asked once for the prompt, and once for the tool's result: not again for the stored reply.
    expect(model.asked).toEqual(['Please move 5 from 1 to 2', 'moved 5']);
    expect(calls).toHaveLength(2);
    expect(calls[1]![1].idempotencyKey).toBe(calls[0]![1].idempotencyKey);
    expect(calls[0]![1].idempotencyKey).toMatch(/^inv1:call_/);
    expect(model.kept).toEqual([1, 1]);
    expect(keptInTool).toEqual([1, 1]);
    // A retry after the answer answers again from the thread, without the model.
    expect(await object.run('inv1', (ctx) => chat(ctx, 'Please move 5 from 1 to 2')).result).toBe('Done: moved 5');
    expect(model.asked).toHaveLength(2);
    expect(await object.run('inv2', (ctx) => chat(ctx, 'Hello')).result).toBe(
      'Ask me to "move 5 from 1 to 2", or to "audit" the books.',
    );
    expect(await object.read(historyOf(teller))).toEqual([
      'human: Please move 5 from 1 to 2',
      'ai: On it.',
      'tool: moved 5',
      'ai: Done: moved 5',
      'human: Hello',
      'ai: Ask me to "move 5 from 1 to 2", or to "audit" the books.',
    ]);
  });

  it('[T-1][T-19] builds the app for each invocation, with its own context: a tool of one is not in the next', async () => {
    const model = new CountingTeller({});
    const { object, calls } = bankDyingIn(bank, []);
    const built: { ctx: restate.SessionContext; app: unknown }[] = [];
    const teller = withLangGraph({
      app: (ctx, checkpointer) => {
        const app = graphOf(ctx, model).compile({ checkpointer });
        built.push({ ctx, app });
        return app;
      },
    });
    const seen: unknown[] = [];
    for (const id of ['inv1', 'inv2']) {
      await object.run(id, (ctx) =>
        teller(ctx, ({ app, ask }) => {
          seen.push(app);
          return ask('Please move 5 from 1 to 2');
        }),
      ).result;
    }
    expect(built).toHaveLength(2);
    expect(built[1]!.app).not.toBe(built[0]!.app);
    expect(built[1]!.ctx).not.toBe(built[0]!.ctx);
    expect(seen).toEqual([built[0]!.app, built[1]!.app]);
    // Each invocation's tool called with its own request id.
    expect(calls.map(([, call]) => call.idempotencyKey!.split(':')[0])).toEqual(['inv1', 'inv2']);
  });

  it('[T-3] takes one ask per invocation: a second is a TerminalError, and asks nothing', async () => {
    const model = new CountingTeller({});
    const { object } = bankDyingIn(bank, []);
    const teller = tellerOf(model);
    let first: string | undefined;
    const run = object.run('inv1', (ctx) =>
      teller(ctx, async ({ ask }) => {
        first = await ask('Hello');
        return ask('Hello again');
      }),
    );
    await expect(run.result).rejects.toBeInstanceOf(restate.TerminalError);
    await expect(run.result).rejects.toThrow(/one ask per invocation/);
    expect(first).toBe('Ask me to "move 5 from 1 to 2", or to "audit" the books.');
    expect(model.asked).toEqual(['Hello']);
  });

  it("[C-2][A-23] stops a model request on a cancellation through the config's signal", async () => {
    const model = new WaitingTeller({});
    const object = objectOf(bank, async () => 'moved 5');
    const run = object.run('inv1', (ctx) => tellerOf(model)(ctx, ({ ask }) => ask('Hello')));
    await model.started.promise;
    expect(object.open()).toBe(1);
    run.cancel();
    await expect(run.result).rejects.toBeInstanceOf(restate.CancelledError);
    expect(model.aborted).toBeInstanceOf(restate.CancelledError);
    expect(object.open()).toBe(0);
    // The history holds the cancelled message with no reply.
    expect(await object.read(historyOf(tellerOf(model)))).toEqual(['human: Hello']);
  });

  it('[T-5] releases the scopes still open when the work throws', async () => {
    const object = objectOf(bank, async () => 'moved 5');
    let during = 0;
    const run = object.run('inv1', (ctx) =>
      tellerOf(new Teller({}))(ctx, async ({ config }) => {
        // A model request starts, as LangChain reports it, and reports no end.
        config.callbacks[0]!.handleChatModelStart({}, [], 'run1');
        during = object.open();
        throw new Error('the work failed');
      }),
    );
    await expect(run.result).rejects.toThrow('the work failed');
    expect(during).toBe(1);
    expect(object.open()).toBe(0);
  });

  it("[T-24] ends a run LangGraph's runtime fails as a retry would again with a TerminalError, in the author's own invoke", async () => {
    const object = objectOf(bank, async () => 'moved 5');
    const run = object.run('inv1', (ctx) =>
      tellerOf(new Teller({}))(ctx, ({ app, config }) =>
        app.invoke(
          { messages: [new HumanMessage({ id: ctx.request.id, content: 'Please move 5 from 1 to 2' })] },
          { ...config, recursionLimit: 1 },
        ),
      ),
    );
    await expect(run.result).rejects.toBeInstanceOf(restate.TerminalError);
    await expect(run.result).rejects.toThrow(/recursion limit/);
  });

  describe("ends a run with a TerminalError for LangGraph's own errors a retry meets again, and only those", () => {
    /** An app `withLangGraph` takes. */
    type App = ReturnType<Parameters<typeof withLangGraph>[0]['app']>;
    /** A run of the app `compile` makes, in the closure's own invoke with `input`: how the invocation ended. */
    const ended = (
      compile: (checkpointer: SqlCheckpointSaver) => App,
      input: { messages: BaseMessage[] } | null = { messages: [new HumanMessage('Hello')] },
    ) => {
      const one = withLangGraph({ app: (_ctx, checkpointer) => compile(checkpointer) });
      const object = objectOf(bank, async () => 'moved 5');
      return object.run('inv1', (ctx) => one(ctx, ({ app, config }) => app.invoke(input, config))).result;
    };

    it('[T-24] an invalid update (InvalidUpdateError): two nodes writing one value in a step', async () => {
      const State = Annotation.Root({ ...MessagesAnnotation.spec, v: Annotation<string> });
      const failed = ended((checkpointer) =>
        new StateGraph(State)
          .addNode('a', () => ({ v: 'a' }))
          .addNode('b', () => ({ v: 'b' }))
          .addEdge(START, 'a')
          .addEdge(START, 'b')
          .compile({ checkpointer }),
      );
      await expect(failed).rejects.toBeInstanceOf(restate.TerminalError);
      await expect(failed).rejects.toThrow(/invalid state update/);
    });

    it('[T-24] no input (EmptyInputError)', async () => {
      const failed = ended(
        stepping(async () => ({ messages: [] })),
        null,
      );
      await expect(failed).rejects.toBeInstanceOf(restate.TerminalError);
      await expect(failed).rejects.toThrow(/no input/);
    });

    it('[T-24] not an error a node throws: it stays retryable', async () => {
      const failed = ended(
        stepping(async () => {
          throw new Error('the node failed');
        }),
      );
      await expect(failed).rejects.toThrow('the node failed');
      await expect(failed).rejects.not.toBeInstanceOf(restate.TerminalError);
    });

    it('[T-24] not an error a tool throws: it stays retryable', async () => {
      const failing = tool(
        async () => {
          throw new Error('the tool failed');
        },
        { name: 'failing', description: 'Fails.', schema: z.object({}) },
      );
      const failed = ended(
        stepping(async () => {
          await failing.invoke({});
          return { messages: [] };
        }),
      );
      await expect(failed).rejects.toThrow('the tool failed');
      await expect(failed).rejects.not.toBeInstanceOf(restate.TerminalError);
    });
  });

  it('[T-4][T-19] builds nothing until used, and refuses to be used after its closure ended', async () => {
    const object = objectOf(bank, async () => 'moved 5');
    let builds = 0;
    const teller = withLangGraph({
      app: (ctx, checkpointer) => {
        builds++;
        return graphOf(ctx, new Teller({})).compile({ checkpointer });
      },
    });
    let leaked: LangGraph<ReturnType<ReturnType<typeof graphOf>['compile']>> | undefined;
    await object.run('inv1', (ctx) => teller(ctx, async (given) => void (leaked = given))).result;
    expect(builds).toBe(0);
    await expect(leaked!.ask('Hello')).rejects.toThrow(/this invocation has ended/);
    await expect(leaked!.messages()).rejects.toThrow(/this invocation has ended/);
    expect(() => leaked!.app).toThrow(/this invocation has ended/);
    expect(() => leaked!.config).toThrow(/this invocation has ended/);
    // A plain Error, which Restate retries: not a TerminalError.
    const errors = [
      await leaked!.ask('Hello').catch((e: unknown) => e),
      await leaked!.messages().catch((e: unknown) => e),
      (() => {
        try {
          return leaked!.app;
        } catch (e) {
          return e;
        }
      })(),
    ];
    for (const error of errors) {
      expect(error).toBeInstanceOf(Error);
      expect(error).not.toBeInstanceOf(restate.TerminalError);
    }
    expect(builds).toBe(0);
  });

  it.each([
    ['another checkpointer', (db: restate.Database) => new SqlCheckpointSaver(db)],
    ['no checkpointer', () => undefined],
  ] as const)('[T-19][A-32] refuses an app compiled with %s, with a TerminalError', async (_how, other) => {
    const object = objectOf(bank, async () => 'moved 5');
    const model = new CountingTeller({});
    const teller = withLangGraph({
      app: (ctx) => graphOf(ctx, model).compile({ checkpointer: other(ctx.db) }),
    });
    const run = object.run('inv1', (ctx) => teller(ctx, ({ ask }) => ask('Hello')));
    await expect(run.result).rejects.toBeInstanceOf(restate.TerminalError);
    await expect(run.result).rejects.toThrow(/checkpointer/);
    expect(model.asked).toEqual([]);
  });

  it('[T-6][T-7][T-25] reads no messages on a key never written, in a handler and in a view', async () => {
    const object = objectOf(bank, async () => 'moved 5');
    const teller = tellerOf(new Teller({}));
    expect(await object.read(historyOf(teller))).toEqual([]);
    expect(await object.run('read', historyOf(teller)).result).toEqual([]);
  });

  it("[T-6][T-25] reads the thread's messages, and writes, asks and calls nothing, a run another invocation left included", async () => {
    const model = new CountingTeller({});
    const { object, calls, inTool } = bankDyingIn(bank, [2]);
    const teller = tellerOf(model);
    await object.run('inv1', (ctx) => teller(ctx, ({ ask }) => ask('Hello'))).result;
    // inv2 dies in its tool's call and is never retried: its run is left, with a task to run.
    const left = object.run('inv2', (ctx) => teller(ctx, ({ ask }) => ask('Please move 5 from 1 to 2')));
    await inTool(2);
    left.kill();
    const said = [
      'human: Hello',
      'ai: Ask me to "move 5 from 1 to 2", or to "audit" the books.',
      'human: Please move 5 from 1 to 2',
      'ai: On it.',
    ];
    let writes = 0;
    expect(await object.run('read', historyOf(teller), { onSync: async () => void writes++ }).result).toEqual(said);
    expect(await object.read(historyOf(teller))).toEqual(said);
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(writes).toBe(0);
    expect(model.asked).toEqual(['Hello', 'Please move 5 from 1 to 2']);
    expect(calls).toHaveLength(1);
  });

  it('[T-7][T-20][T-21] gives a view the thread, the app and a config with the thread only, keeps nothing alive, and no ask', async () => {
    const model = new CountingTeller({});
    const { object } = bankDyingIn(bank, []);
    const teller = tellerOf(model);
    await object.run('inv1', (ctx) => teller(ctx, ({ ask }) => ask('Hello'))).result;
    const seen = await object.read((ctx, open) =>
      teller(ctx, async ({ app, config, ...rest }) => {
        const state = await app.getState(config);
        const ask = (rest as { ask?: (message: string) => Promise<string> }).ask;
        return {
          config,
          // The view's own attempt: its scopes.
          open: open(),
          values: state.values.messages.length,
          ask: await ask?.('Hi').catch((e: unknown) => e),
        };
      }),
    );
    expect(seen.config).toEqual({ configurable: { thread_id: 'main' } });
    expect(seen.open).toBe(0);
    expect(seen.values).toBe(2);
    expect(seen.ask).toBeInstanceOf(restate.TerminalError);
    expect(model.asked).toEqual(['Hello']);
  });

  it('[C-6][C-10][T-26] answers the tool calls a cancelled turn left open, ahead of the next message', async () => {
    const model = new RecordingTeller({});
    const { object, inTool } = bankDyingIn(bank, [1]);
    const teller = tellerOf(model);
    const first = object.run('inv1', (ctx) => teller(ctx, ({ ask }) => ask('Please move 5 from 1 to 2')));
    await inTool(1);
    first.cancel();
    await expect(first.result).rejects.toBeInstanceOf(restate.CancelledError);
    expect(await object.run('inv2', (ctx) => teller(ctx, ({ ask }) => ask('Hello'))).result).toBe(
      'Ask me to "move 5 from 1 to 2", or to "audit" the books.',
    );
    const request = model.requests.at(-1)!;
    expect(request.map((m) => m.type)).toEqual(['human', 'ai', 'tool', 'human']);
    expect(request[2]).toMatchObject({ answers: request[1]!.calls[0], status: 'error' });
    expect(request[2]!.text).toMatch(/cancelled/);
    expect(unanswered(request)).toEqual([]);
  });

  it('[T-26] answers every open tool call of the thread, not only those of its last message', async () => {
    const model = new RecordingTeller({});
    const { object, inTool } = bankDyingIn(bank, [1]);
    const teller = tellerOf(model);
    // inv1 dies in its tool call and is never retried.
    const left = object.run('inv1', (ctx) => teller(ctx, ({ ask }) => ask('Please move 5 from 1 to 2')));
    await inTool(1);
    left.kill();
    // The author's own invoke, after it: the open call is no longer in the last message.
    await object.run('inv2', (ctx) =>
      teller(ctx, ({ app, config }) =>
        app.invoke({ messages: [new HumanMessage({ id: ctx.request.id, content: 'Hello' })] }, config),
      ),
    ).result;
    await object.run('inv3', (ctx) => teller(ctx, ({ ask }) => ask('Hello again'))).result;
    const request = model.requests.at(-1)!;
    expect(request.map((m) => m.type)).toEqual(['human', 'ai', 'human', 'ai', 'tool', 'human']);
    expect(request[4]).toMatchObject({ answers: request[1]!.calls[0], status: 'error' });
    expect(unanswered(request)).toEqual([]);
  });

  it('[T-26] adds no message ahead of the next one when no tool call is open', async () => {
    const model = new RecordingTeller({});
    const { object } = bankDyingIn(bank, []);
    const teller = tellerOf(model);
    await object.run('inv1', (ctx) => teller(ctx, ({ ask }) => ask('Please move 5 from 1 to 2'))).result;
    await object.run('inv2', (ctx) => teller(ctx, ({ ask }) => ask('Hello'))).result;
    expect(model.requests.at(-1)!.map((m) => m.type)).toEqual(['human', 'ai', 'tool', 'ai', 'human']);
  });

  it('[T-21][T-26] resumes a retry of the same request, its tool call open, without answering the call itself', async () => {
    const model = new RecordingTeller({});
    const { object, inTool } = bankDyingIn(bank, [1]);
    const teller = tellerOf(model);
    const chat = (ctx: restate.SessionContext) => teller(ctx, ({ ask }) => ask('Please move 5 from 1 to 2'));
    const first = object.run('inv1', chat);
    await inTool(1);
    first.kill();
    expect(await object.run('inv1', chat).result).toBe('Done: moved 5');
    const request = model.requests.at(-1)!;
    expect(request.map((m) => m.type)).toEqual(['human', 'ai', 'tool']);
    expect(request[2]).toMatchObject({ text: 'moved 5', status: 'success' });
  });

  it('[T-9] runs in the thread the options name', async () => {
    const model = new CountingTeller({});
    const object = objectOf(bank, async () => 'moved 5');
    const other = withLangGraph({
      app: (ctx, checkpointer) => graphOf(ctx, model).compile({ checkpointer }),
      thread: 'other',
    });
    await object.run('inv1', (ctx) => other(ctx, ({ ask }) => ask('Hello'))).result;
    expect(await object.read(historyOf(tellerOf(model)))).toEqual([]);
    expect(await object.read(historyOf(other))).toHaveLength(2);
  });
});

describe('withLangGraph, with a prebuilt agent (createReactAgent)', () => {
  it('[T-22][T-23][U-7] keeps the model request and the tool alive, and resumes a run its attempt died in from the stored steps', async () => {
    const model = new CountingTeller({});
    const { object, calls, keptInTool, inTool } = bankDyingIn(bank, [1]);
    model.open = () => object.open();
    const agent = agentOf(model);
    const chat = (ctx: restate.SessionContext) => agent(ctx, ({ ask }) => ask('Please move 5 from 1 to 2'));
    const first = object.run('inv1', chat);
    await inTool(1);
    first.kill();
    expect(model.asked).toEqual(['Please move 5 from 1 to 2']);

    expect(await object.run('inv1', chat).result).toBe('Done: moved 5');
    // Not asked again for the stored reply that called the tool: only for the tool's result.
    expect(model.asked).toEqual(['Please move 5 from 1 to 2', 'moved 5']);
    // The tool ran again under the same tool call id: the same idempotency key.
    expect(calls).toHaveLength(2);
    expect(calls[1]![1].idempotencyKey).toBe(calls[0]![1].idempotencyKey);
    expect(model.kept).toEqual([1, 1]);
    expect(keptInTool).toEqual([1, 1]);
    expect(object.open()).toBe(0);
  });

  it("[C-2][A-23] stops the model request on a cancellation through the config's signal", async () => {
    const model = new WaitingTeller({});
    const object = objectOf(bank, async () => 'moved 5');
    const run = object.run('inv1', (ctx) => agentOf(model)(ctx, ({ ask }) => ask('Hello')));
    await model.started.promise;
    expect(object.open()).toBe(1);
    run.cancel();
    await expect(run.result).rejects.toBeInstanceOf(restate.CancelledError);
    expect(model.aborted).toBeInstanceOf(restate.CancelledError);
    expect(object.open()).toBe(0);
  });
});

describe('LangGraph on a plain session object, through its integration', () => {
  it('resumes a run its attempt died in, without asking the model again, continues the thread, and a view reads it', async () => {
    const model = new CountingTeller({});
    // The first attempt dies in the tool's call: it never returns.
    const { object, calls, keptInTool, inTool } = bankDyingIn(bank, [1]);
    model.open = () => object.open();
    const first = object.run('inv1', (ctx) => turn(ctx, 'Please move 5 from 1 to 2', model));
    await inTool(1);
    first.kill();
    expect(model.asked).toEqual(['Please move 5 from 1 to 2']);

    const second = object.run('inv1', (ctx) => turn(ctx, 'Please move 5 from 1 to 2', model));
    expect(await second.result).toBe('Done: moved 5');
    // Asked once for the prompt, and once for the tool's result: not again for the stored reply.
    expect(model.asked).toEqual(['Please move 5 from 1 to 2', 'moved 5']);
    expect(calls).toHaveLength(2);
    expect(calls[1]![1].idempotencyKey).toBe(calls[0]![1].idempotencyKey);
    expect(calls[0]![1].idempotencyKey).toMatch(/^inv1:call_/);
    // Each model request ran kept alive (`KeepRunAlive`), and so did the tool, its call on Restate included.
    expect(model.kept).toEqual([1, 1]);
    expect(keptInTool).toEqual([1, 1]);

    // A retry after the answer answers again from the thread, without the model.
    expect(await object.run('inv1', (ctx) => turn(ctx, 'Please move 5 from 1 to 2', model)).result).toBe(
      'Done: moved 5',
    );
    expect(model.asked).toHaveLength(2);

    const third = object.run('inv2', (ctx) => turn(ctx, 'Hello', model));
    expect(await third.result).toBe('Ask me to "move 5 from 1 to 2", or to "audit" the books.');
    expect(await object.read(history)).toEqual([
      'human: Please move 5 from 1 to 2',
      'ai: On it.',
      'tool: moved 5',
      'ai: Done: moved 5',
      'human: Hello',
      'ai: Ask me to "move 5 from 1 to 2", or to "audit" the books.',
    ]);
  });

  it('reads an empty history in a view on a key never written', async () => {
    const object = objectOf(bank, async () => 'moved 5');
    expect(await object.read(history)).toEqual([]);
  });
});
