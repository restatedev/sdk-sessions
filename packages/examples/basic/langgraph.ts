/**
 * LangGraph on a session object: a tool-calling graph whose checkpoints are in
 * the key's database, with a `transfer` tool that moves money through another
 * session object, `books`. A retry resumes the run from its last step and runs a
 * cut-off tool call again under the same id.
 *
 *   OPENAI_API_KEY=… node basic/langgraph.ts   # LangChain's OpenAI model reads its key from this process's environment
 *   # Restate, in another terminal, from its image: docs/start/first-session.md, "Run it"
 *   npx @restatedev/restate -y deployments register http://host.docker.internal:9080
 *   curl localhost:8080/langgraph_teller/alice/chat --json '"Please move 5 from account 1 to account 2"'
 *   curl localhost:8080/langgraph_teller/alice/history    # a view: reads the thread as stored, beside a running turn
 *   curl localhost:8080/books/main/moves                  # the transfer, recorded once however often the turn was retried
 */
import * as restate from '@restatedev/sessions';
import { AIMessage, HumanMessage } from '@langchain/core/messages';
import { tool } from '@langchain/core/tools';
import { MessagesAnnotation, StateGraph } from '@langchain/langgraph';
import { ToolNode, toolsCondition } from '@langchain/langgraph/prebuilt';
import { ChatOpenAI } from '@langchain/openai';
import { z } from 'zod';
import { ask, messages, sessionContext, SqlCheckpointSaver } from '@restatedev/agents/langgraph';

const books = restate.sessionObject({
  name: 'books',
  schema: ['CREATE TABLE moves (id TEXT PRIMARY KEY, from_account INTEGER, to_account INTEGER, amount INTEGER)'],
  handlers: {
    transfer: async (ctx, move: { from: number; to: number; amount: number }) => {
      // The request id is the same on every attempt, so a retry finds this row.
      await ctx.db.execute('INSERT OR IGNORE INTO moves VALUES (?, ?, ?, ?)', [
        ctx.request.id,
        move.from,
        move.to,
        move.amount,
      ]);
      return `moved ${move.amount} from account ${move.from} to account ${move.to}`;
    },
  },
  views: {
    // Reads only, beside the handlers: the moves recorded, one per invocation of `transfer`.
    moves: (ctx) => ctx.db.query('SELECT id, from_account, to_account, amount FROM moves ORDER BY rowid'),
  },
});

const model = new ChatOpenAI({ model: 'gpt-6-sol', useResponsesApi: true });

/** The teller's tool: moves money through `books`. */
const transfer = tool(
  async (move, config) => {
    const ctx = sessionContext(config);
    // A retry runs this call again under the same tool call id, and so does a later invocation that resumes the run
    // (an `ask` under the same request id): the key is built from what they all share, the session's key and the
    // call id, never the invocation id, so it reaches the same `books` invocation. Without an id, calls would share a key.
    if (!config.toolCall?.id) throw new Error('a tool call without an id');
    const idempotencyKey = `${ctx.key}:${config.toolCall.id}`;
    // Only a wait on Restate: `ctx.suspendable` lets the invocation suspend here instead of staying alive.
    return ctx.suspendable(() => ctx.rpc(books, 'main', { idempotencyKey }).transfer(move));
  },
  {
    name: 'transfer',
    description: 'Move an amount of money from one account to another.',
    schema: z.object({ from: z.number(), to: z.number(), amount: z.number().min(1) }),
  },
);

// The model, and the tools it calls, until it answers. Compiled once at module scope.
const tools = [transfer];
const modelWithTools = model.bindTools(tools);
const app = new StateGraph(MessagesAnnotation)
  .addNode('model', async ({ messages: thread }) => ({ messages: [await modelWithTools.invoke(thread)] }))
  .addNode('tools', new ToolNode(tools))
  .addEdge('__start__', 'model')
  .addConditionalEdges('model', toolsCondition)
  .addEdge('tools', 'model')
  .compile({ checkpointer: new SqlCheckpointSaver() });

const teller = restate.sessionObject({
  name: 'langgraph_teller',
  handlers: {
    // The message's id is the request id: a retry finds it in the thread, and resumes its run or returns its answer.
    chat: (ctx, message: string) => ask(ctx, app, message),
  },
  views: {
    history: async (ctx) =>
      (await messages(ctx.db)).flatMap((m) => {
        if (HumanMessage.isInstance(m)) return [{ role: 'user', text: m.text }];
        // The tools' results are left out.
        if (!AIMessage.isInstance(m)) return [];
        const rows = (m.tool_calls ?? []).map((call) => ({ role: 'tool call', text: call.name }));
        // One that only calls tools often has no text: its calls are its rows.
        if (m.text !== '') rows.unshift({ role: 'assistant', text: m.text });
        return rows;
      }),
  },
});

await restate.serve(teller, books);
