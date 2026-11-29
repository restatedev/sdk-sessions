// Test only: a plain session object running LangGraph natively through the
// integration's entry (@restatedev/ai/langgraph), shaped as the example
// (examples/basic/langgraph.ts) is: a run once per invocation, its
// `HumanMessage` under the request's id, checkpoints in the key's database
// with `durability: 'sync'`, and the model's request kept alive
// (`KeepRunAlive`), all through `withLangGraph`'s `ask`. Its model takes
// SLOW_SECONDS (default 75) to answer: one model request a turn, but with
// SLOW_TOOL_SECONDS, when "First" has a tool round (fakes/slow.ts): the tool
// `nap`, in the graph's `ToolNode`, calls `SlowLangGraphTool` with the
// example's idempotency key, in `ctx.suspendable` with SLOW_TOOL_SUSPENDS=1;
// with SLOW_WORK_SECONDS, `nap` works itself instead, stopped by the signal
// of its config.
//
//   PORT=9182 SLOW_SECONDS=75 node test/slow-langgraph.ts   # from packages/ai; register it with Restate
//   curl localhost:8080/SlowLangGraph/k1/chat --json '"Hello"'
//   curl -X POST localhost:8080/SlowLangGraph/other/asked   # another key: `asked` waits behind a turn of its own key
//
// Served on PORT when run as main (`serveIfMain`, whose default port is
// 9080: give PORT). Each answer says which request of this process it was;
// `asked` lists every request of the process (fakes/slow.ts). The model
// honours the abort signal of its call options, which LangChain takes from
// the run's config: the keep-alive helper's stop signal (`kept.signal`), as
// the example's run is given. `chat` also takes a turn of its own settings
// (`Turn`, fakes/slow.ts), `attempts` counts the attempts of each invocation
// of `chat`, and the view `history` reads the thread through the factory's
// `messages()`, as `{ role, text }` (`user`, `assistant`, `tool`), beside a
// running turn.
import * as restate from '@restatedev/sessions';
import { BaseChatModel } from '@langchain/core/language_models/chat_models';
import { AIMessage, type BaseMessage } from '@langchain/core/messages';
import type { ChatResult } from '@langchain/core/outputs';
import { tool } from '@langchain/core/tools';
import { MessagesAnnotation, StateGraph } from '@langchain/langgraph';
import { ToolNode, toolsCondition } from '@langchain/langgraph/prebuilt';
import { z } from 'zod';
import { serveIfMain } from '@restatedev/sessions/test/faults';
import { withLangGraph } from '@restatedev/ai/langgraph';
import {
  asked,
  attempted,
  attempts,
  callsTool,
  FAILS,
  NAP,
  napper,
  type Napping,
  napping,
  slowAnswer,
  slowSeconds,
  slowToolSeconds,
  slowToolSuspends,
  slowWorkSeconds,
  type Turn,
  turnOf,
  work,
} from './fakes/slow.ts';

/**
 * A chat model that answers each request after `seconds`: with the tool's
 * call, for a tool round (`naps` calls of it, in one reply), or fails if it
 * `fails`. Its records name `key`.
 */
class SlowModel extends BaseChatModel {
  readonly #seconds: number;
  readonly #toolSeconds: number | undefined;
  readonly #naps: number;
  readonly #key: string | undefined;
  readonly #fails: boolean;

  constructor(seconds: number, toolSeconds: number | undefined, naps = 1, key?: string, fails = false) {
    super({});
    this.#seconds = seconds;
    this.#toolSeconds = toolSeconds;
    this.#naps = naps;
    this.#key = key;
    this.#fails = fails;
  }

  override _llmType() {
    return 'slow';
  }

  // It knows its tool.
  override bindTools(_tools: unknown[]) {
    return this;
  }

  override async _generate(messages: BaseMessage[], options: this['ParsedCallOptions']): Promise<ChatResult> {
    const users = messages.filter((m) => m.getType() === 'human').length;
    const last = messages.at(-1)!;
    const text = await slowAnswer({ text: last.text, users, key: this.#key }, this.#seconds, options.signal);
    if (this.#fails) throw new Error(FAILS);
    const message =
      last.getType() === 'human' && callsTool(last.text, this.#toolSeconds)
        ? new AIMessage({
            content: '',
            tool_calls: Array.from({ length: this.#naps }, (_, i) => ({
              id: i === 0 ? 'call_nap' : `call_nap_${i}`,
              name: 'nap',
              args: {},
            })),
          })
        : new AIMessage(text);
    return { generations: [{ text: message.text, message }] };
  }
}

export const slowLangGraphTool = napper('SlowLangGraphTool');

/**
 * The graph: the model, and the tool `nap` it may call (which calls
 * `SlowLangGraphTool` as `how` says, or works `workSeconds` itself, taking
 * the signal of its config unless `heeds` is false), until it answers.
 */
function graphOf(
  model: SlowModel,
  ctx: restate.SessionContext,
  toolSeconds = 0,
  workSeconds: number | undefined,
  heeds: boolean,
  how: Napping,
) {
  const nap = tool(
    async (_input, { toolCall, signal }) => {
      if (workSeconds !== undefined) return work(workSeconds, heeds ? signal : undefined, ctx.key);
      if (!toolCall?.id) throw new Error('a tool call without an id');
      const idempotencyKey = `${ctx.request.id}:${toolCall.id}`;
      return napping(ctx, () => ctx.rpc(slowLangGraphTool, ctx.key, { idempotencyKey }).nap(toolSeconds), how, signal);
    },
    { name: 'nap', description: NAP, schema: z.object({}) },
  );
  return new StateGraph(MessagesAnnotation)
    .addNode('model', async ({ messages }) => ({ messages: [await model.bindTools([nap]).invoke(messages)] }))
    .addNode('tools', new ToolNode([nap]))
    .addEdge('__start__', 'model')
    .addConditionalEdges('model', toolsCondition)
    .addEdge('tools', 'model');
}

/**
 * Answer `message` once per invocation, as the example's `chat` does. A
 * tool round's reply calls the tool `naps` times (one by default); a tool
 * that works ignores its signal if `heeds` is false.
 */
export async function answer(
  ctx: restate.SessionContext,
  message: string,
  {
    seconds = slowSeconds(),
    toolSeconds = slowToolSeconds(),
    workSeconds = slowWorkSeconds(),
    naps = 1,
    heeds = true,
    fails = false,
    suspends = slowToolSuspends(),
    aroundSeconds,
  }: {
    seconds?: number;
    toolSeconds?: number;
    workSeconds?: number;
    naps?: number;
    heeds?: boolean;
    fails?: boolean;
  } & Napping = {},
) {
  const model = new SlowModel(seconds, toolSeconds ?? workSeconds, naps, ctx.key, fails);
  const how = { suspends, aroundSeconds };
  // The model and the tool take this call's options (`seconds`, `naps`), so the factory is made here, not at module scope.
  const langgraph = withLangGraph({
    app: (given, checkpointer) => graphOf(model, given, toolSeconds, workSeconds, heeds, how).compile({ checkpointer }),
  });
  return langgraph(ctx, ({ ask }) => ask(message));
}

/** Reads only: nothing runs, so the model is never asked. */
const reader = withLangGraph({
  app: (given, checkpointer) =>
    graphOf(new SlowModel(0, undefined), given, 0, undefined, true, {}).compile({ checkpointer }),
});

/** A message's role, as the other services name it. */
const roles: Record<string, string> = { human: 'user', ai: 'assistant', tool: 'tool' };

/** A turn: `input` answered once per invocation, each attempt counted. */
export async function chat(ctx: restate.SessionContext, input: string | Turn) {
  const turn = turnOf(input);
  attempted(ctx.request.id, turn);
  const { text, ...options } = turn;
  return answer(ctx, text, options);
}

/** The thread, read through the factory's `messages()`: a view, beside a running turn. */
export const history = (ctx: restate.ViewContext) =>
  reader(ctx, async ({ messages }) =>
    (await messages()).map((m) => ({ role: roles[m.getType()] ?? m.getType(), text: m.text })),
  );

export const slowLangGraph = restate.sessionObject({
  name: 'SlowLangGraph',
  handlers: {
    chat,
    // A handler, as the turn is; it reads this process's record, not the key's database.
    asked: async () => asked,
    attempts: async () => attempts,
  },
  views: {
    history,
  },
});

serveIfMain(import.meta, [slowLangGraph, slowLangGraphTool]);
