/**
 * LangGraph on a session object: a tool-calling graph whose `transfer` tool
 * moves money through `books`. docs/ai/langgraph.md.
 *
 *   OPENAI_API_KEY=… node docs/langgraph-teller.ts
 */
import * as restate from '@restatedev/sessions';
import { type BaseMessage, HumanMessage } from '@langchain/core/messages';
import { tool } from '@langchain/core/tools';
import { MessagesAnnotation, StateGraph } from '@langchain/langgraph';
import { ToolNode, toolsCondition } from '@langchain/langgraph/prebuilt';
import { ChatOpenAI } from '@langchain/openai';
import { z } from 'zod';
import { withLangGraph } from '@restatedev/ai/langgraph';
import { books } from './tools-books.ts';

const model = new ChatOpenAI({ model: 'gpt-6-sol', useResponsesApi: true });

// #region tool
const transfer = (ctx: restate.SessionContext) =>
  tool(
    async (move, { toolCall }) => {
      if (!toolCall?.id) throw new Error('a tool call without an id');
      const idempotencyKey = `${ctx.request.id}:${toolCall.id}`;
      return ctx.suspendable(() => ctx.rpc(books, 'main', { idempotencyKey }).transfer(move));
    },
    {
      name: 'transfer',
      description: 'Move an amount of money from one account to another.',
      schema: z.object({ from: z.number(), to: z.number(), amount: z.number().min(1) }),
    },
  );
// #endregion

// #region factory
const langgraph = withLangGraph({
  app: (ctx, checkpointer) => {
    const tools = [transfer(ctx)];
    return new StateGraph(MessagesAnnotation)
      .addNode('model', async ({ messages }) => ({ messages: [await model.bindTools(tools).invoke(messages)] }))
      .addNode('tools', new ToolNode(tools))
      .addEdge('__start__', 'model')
      .addConditionalEdges('model', toolsCondition)
      .addEdge('tools', 'model')
      .compile({ checkpointer });
  },
});
// #endregion

const teller = restate.sessionObject({
  name: 'langgraph_teller',
  handlers: {
    // #region chat
    chat: (ctx, message: string) => langgraph(ctx, ({ ask }) => ask(message)),
    // #endregion
    // #region invoke
    chatInSixSteps: (ctx, message: string) =>
      langgraph(ctx, async ({ app, config }) => {
        const state = await app.getState(config);
        const said: BaseMessage[] = state.values.messages ?? [];
        const found = said.some((m) => m.id === ctx.request.id);
        // A retry of a run that finished: its answer.
        if (found && state.tasks.length === 0) return said.at(-1)!.text;
        // A retry of a run cut off resumes it (null); a new message has the request id as its id.
        const input = found ? null : { messages: [new HumanMessage({ id: ctx.request.id, content: message })] };
        const result = await app.invoke(input, { ...config, recursionLimit: 6 });
        return result.messages.at(-1)!.text;
      }),
    // #endregion
  },
  views: {
    // #region history
    history: (ctx) =>
      langgraph(ctx, async ({ messages }) => (await messages()).map((m) => ({ role: m.getType(), text: m.text }))),
    // #endregion
  },
});

await restate.serve(teller, books);
