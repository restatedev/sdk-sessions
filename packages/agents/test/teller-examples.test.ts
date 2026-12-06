// The handlers of the docs' teller programs (packages/examples/docs/pi-teller.ts,
// langgraph-teller.ts and opencode-teller.ts), as they are written there, with
// scripted models: `chatWithId`, whose message carries an id of the caller's,
// and LangGraph's `history` view, which packages/examples/basic/langgraph.ts
// has too.
import { describe, expect, it } from 'vitest';
import * as restate from '@restatedev/sessions';
import { AIMessage, type BaseMessage, HumanMessage } from '@langchain/core/messages';
import { tool } from '@langchain/core/tools';
import { MessagesAnnotation, StateGraph } from '@langchain/langgraph';
import { ToolNode, toolsCondition } from '@langchain/langgraph/prebuilt';
import { z } from 'zod';
import { createModels } from '@earendil-works/pi-ai/models';
import { int, obj } from '@earendil-works/pi-schema';
import { defineTool } from '@earendil-works/pi-durable';
import { withLangGraph } from '@restatedev/agents/langgraph';
import { withPi } from '@restatedev/agents/pi';
import { withOpenCode } from '@restatedev/agents/opencode';
import type { Plugin } from '@opencode/plugin';
import { MODEL, script, scriptedPlugin, teller as openCodeTeller } from './fakes/opencode.ts';
import { Teller } from './fakes/langgraph.ts';
import { fakeProvider, teller, textOf } from './fakes/pi.ts';
import { bankDyingIn } from './attempt.ts';

const books = restate.sessionObject({
  name: 'books',
  handlers: { transfer: async (_ctx, t: { from: number; to: number; amount: number }) => `moved ${t.amount}` },
});

const ORDER = { id: 'order-7', message: 'Please move 4 from 1 to 3' };

/** pi's example's tool, with its idempotency key. */
const piTransfer = (ctx: restate.SessionContext) =>
  defineTool({
    name: 'transfer',
    description: 'Move an amount of money from one account to another.',
    parameters: obj({ from: int(), to: int(), amount: int({ minimum: 1 }) }),
    replay: 'safe',
    execute: async (move, { callId }) => {
      const idempotencyKey = `${ctx.request.id}:${callId}`;
      const moved = await ctx.suspendable(() => ctx.rpc(books, 'main', { idempotencyKey }).transfer(move));
      return { output: [{ type: 'text', text: moved }] };
    },
  });

/** LangGraph's example's tool, with its idempotency key: the session's key and the call id. */
const langgraphTransfer = (ctx: restate.SessionContext) =>
  tool(
    async (move, { toolCall }) => {
      if (!toolCall?.id) throw new Error('a tool call without an id');
      const idempotencyKey = `${ctx.key}:${toolCall.id}`;
      return ctx.suspendable(() => ctx.rpc(books, 'main', { idempotencyKey }).transfer(move));
    },
    {
      name: 'transfer',
      description: 'Move an amount of money from one account to another.',
      schema: z.object({ from: z.number(), to: z.number(), amount: z.number().min(1) }),
    },
  );

describe("pi's teller (packages/examples/docs/pi-teller.ts)", () => {
  const bank = restate.sessionObject({ name: 'pi_teller', handlers: {} });

  it('chatWithId, asked twice under one id by two invocations: one answer, one model turn, one transfer', async () => {
    const asked: string[] = [];
    const models = createModels();
    models.setProvider(
      fakeProvider('teller', 'teller', (context) => {
        asked.push(textOf(context.messages.at(-1)!.content));
        return teller(context);
      }),
    );
    const pi = withPi({
      models,
      agent: { model: { provider: 'teller', modelId: 'teller' } },
      tools: (ctx) => [piTransfer(ctx)],
    });
    // As the example's `chatWithId`.
    const chatWithId = (ctx: restate.SessionContext, { id, message }: { id: string; message: string }) =>
      pi(ctx, ({ ask }) => ask(message, { requestId: id }));
    const { object, calls } = bankDyingIn(bank, []);
    const first = await object.run('inv1', (ctx) => chatWithId(ctx, ORDER)).result;
    const second = await object.run('inv2', (ctx) => chatWithId(ctx, ORDER)).result;
    expect(first).toBe('Done: moved 4');
    expect(second).toBe(first);
    expect(asked).toEqual(['Please move 4 from 1 to 3', 'moved 4']);
    expect(calls).toHaveLength(1);
  });
});

/** The teller, counting its requests: the text of each request's last message. */
class CountingTeller extends Teller {
  readonly asked: string[] = [];
  override reply(messages: BaseMessage[]) {
    this.asked.push(messages.at(-1)!.text);
    return super.reply(messages);
  }
}

/** The teller, but a reply that calls a tool has no text, as a model's often has none. */
class QuietTeller extends CountingTeller {
  override reply(messages: BaseMessage[]) {
    const reply = super.reply(messages);
    return reply.tool_calls?.length ? new AIMessage({ content: '', tool_calls: reply.tool_calls }) : reply;
  }
}

/** The example's factory, with `model`. */
const langgraphOf = (model: Teller) =>
  withLangGraph({
    app: (ctx, checkpointer) => {
      const tools = [langgraphTransfer(ctx)];
      return new StateGraph(MessagesAnnotation)
        .addNode('model', async ({ messages }) => ({ messages: [await model.bindTools(tools).invoke(messages)] }))
        .addNode('tools', new ToolNode(tools))
        .addEdge('__start__', 'model')
        .addConditionalEdges('model', toolsCondition)
        .addEdge('tools', 'model')
        .compile({ checkpointer });
    },
  });

/** The `history` view of the LangGraph examples (docs/langgraph-teller.ts and basic/langgraph.ts: the same code). */
const historyOf = (langgraph: ReturnType<typeof langgraphOf>) => (ctx: restate.ViewContext) =>
  langgraph(ctx, async ({ messages }) =>
    (await messages()).flatMap((m) => {
      if (HumanMessage.isInstance(m)) return [{ role: 'user', text: m.text }];
      // The tools' results are left out.
      if (!AIMessage.isInstance(m)) return [];
      const rows = (m.tool_calls ?? []).map((call) => ({ role: 'tool call', text: call.name }));
      // One that only calls tools often has no text: its calls are its rows.
      if (m.text !== '') rows.unshift({ role: 'assistant', text: m.text });
      return rows;
    }),
  );

describe("LangGraph's teller (packages/examples/docs/langgraph-teller.ts)", () => {
  const bank = restate.sessionObject({ name: 'langgraph_teller', handlers: {} });

  it('chatWithId, asked twice under one id by two invocations: one answer, one model turn, one transfer', async () => {
    const model = new CountingTeller({});
    const langgraph = langgraphOf(model);
    // As the example's `chatWithId`.
    const chatWithId = (ctx: restate.SessionContext, { id, message }: { id: string; message: string }) =>
      langgraph(ctx, ({ ask }) => ask(message, { requestId: id }));
    const { object, calls } = bankDyingIn(bank, []);
    const first = await object.run('inv1', (ctx) => chatWithId(ctx, ORDER)).result;
    const second = await object.run('inv2', (ctx) => chatWithId(ctx, ORDER)).result;
    expect(first).toBe('Done: moved 4');
    expect(second).toBe(first);
    expect(model.asked).toEqual(['Please move 4 from 1 to 3', 'moved 4']);
    expect(calls).toHaveLength(1);
    expect(await object.read(historyOf(langgraph))).toEqual([
      { role: 'user', text: 'Please move 4 from 1 to 3' },
      { role: 'assistant', text: 'On it.' },
      { role: 'tool call', text: 'transfer' },
      { role: 'assistant', text: 'Done: moved 4' },
    ]);
  });

  it('history: a row per tool call where the model said nothing, no empty rows, and no tool results', async () => {
    const langgraph = langgraphOf(new QuietTeller({}));
    const { object } = bankDyingIn(bank, []);
    await object.run('inv1', (ctx) => langgraph(ctx, ({ ask }) => ask('Please move 5 from 1 to 2'))).result;
    // The thread as LangGraph keeps it: the AI message that calls the tool has no text.
    const kept = await object.read((ctx) =>
      langgraph(ctx, async ({ messages }) => (await messages()).map((m) => [m.getType(), m.text])),
    );
    expect(kept).toEqual([
      ['human', 'Please move 5 from 1 to 2'],
      ['ai', ''],
      ['tool', 'moved 5'],
      ['ai', 'Done: moved 5'],
    ]);
    expect(await object.read(historyOf(langgraph))).toEqual([
      { role: 'user', text: 'Please move 5 from 1 to 2' },
      { role: 'tool call', text: 'transfer' },
      { role: 'assistant', text: 'Done: moved 5' },
    ]);
  });

  it('history: empty on a key never written', async () => {
    const { object } = bankDyingIn(bank, []);
    expect(await object.read(historyOf(langgraphOf(new Teller({}))))).toEqual([]);
  });
});

describe("LangGraph's basic example (packages/examples/basic/langgraph.ts)", () => {
  const bank = restate.sessionObject({ name: 'langgraph_basic', handlers: {} });

  it('history: the user and assistant messages with their text and a row per tool call, no empty rows, after two turns', async () => {
    const langgraph = langgraphOf(new QuietTeller({}));
    const { object } = bankDyingIn(bank, []);
    await object.run('inv1', (ctx) => langgraph(ctx, ({ ask }) => ask('Please move 5 from 1 to 2'))).result;
    await object.run('inv2', (ctx) => langgraph(ctx, ({ ask }) => ask('Hello'))).result;
    expect(await object.read(historyOf(langgraph))).toEqual([
      { role: 'user', text: 'Please move 5 from 1 to 2' },
      { role: 'tool call', text: 'transfer' },
      { role: 'assistant', text: 'Done: moved 5' },
      { role: 'user', text: 'Hello' },
      { role: 'assistant', text: 'Ask me to "move 5 from 1 to 2", or to "audit" the books.' },
    ]);
  });
});

/** OpenCode's example's tool, with its key: the invocation and the call's input. */
const openCodeTools = (ctx: restate.SessionContext): Plugin.Plugin => ({
  id: 'teller.tools',
  async setup(plugin) {
    const transform = await plugin.tool.transform((editor) => {
      for (const { id } of editor.list()) editor.remove(id);
      editor.add({
        name: 'transfer',
        description: 'Move an amount of money from one account to another.',
        input: z.object({ from: z.number(), to: z.number(), amount: z.number().min(1) }),
        options: { codemode: false },
        execute: async (move) => {
          const idempotencyKey = `${ctx.request.id}:${JSON.stringify(move)}`;
          return { content: await ctx.rpc(books, 'main', { idempotencyKey }).transfer(move) };
        },
      });
    });
    return () => transform.dispose();
  },
});

describe("OpenCode's teller (packages/examples/docs/opencode-teller.ts)", () => {
  const bank = restate.sessionObject({ name: 'opencode_teller', handlers: {} });

  it('chatWithId, asked twice under one id by two invocations: one answer, one model turn, one transfer', async () => {
    script.requests.length = 0;
    script.reply = openCodeTeller;
    const opencode = withOpenCode({
      config: { default_agent: 'build' },
      model: MODEL,
      agent: 'build',
      plugins: (ctx) => [scriptedPlugin, openCodeTools(ctx)],
    });
    // As the example's `chatWithId`.
    const chatWithId = (ctx: restate.SessionContext, { id, message }: { id: string; message: string }) =>
      opencode(ctx, ({ ask }) => ask(message, { requestId: id }));
    const { object, calls } = bankDyingIn(bank, []);
    const first = await object.run('inv1', (ctx) => chatWithId(ctx, ORDER)).result;
    const second = await object.run('inv2', (ctx) => chatWithId(ctx, ORDER)).result;
    expect(first).toBe('Done: moved 4');
    expect(second).toBe(first);
    // The message, then the tool's result: one turn.
    expect(script.requests).toHaveLength(2);
    expect(calls).toHaveLength(1);
  }, 20_000);
});
