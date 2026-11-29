// Test only: a plain session object running pi natively through the integration's
// entry (@restatedev/ai/pi), whose model takes SLOW_SECONDS
// (default 75) to answer: longer than Restate's inactivity timeout (a minute),
// for the keep-alive check against a real Restate server. The turn is
// `withPi`'s `ask`, as the example's (examples/basic/pi.ts) is: the attempt
// stays alive while the model works, and the message is answered once; with
// NO_KEEPALIVE=1 (the same wiring by hand, without `keptModels` and
// `keptTools`) Restate shuts the attempt down mid-request and runs it again
// from the start, asking the model again.
//
//   PORT=9181 SLOW_SECONDS=75 node test/slow.ts             # from packages/ai; register it with Restate
//   curl localhost:8080/Slow/k1/chat --json '"Hello"'
//   curl -X POST localhost:8080/Slow/other/asked            # another key: `asked` waits behind a turn of its own key
//
// Served on PORT when run as main (`serveIfMain`, whose default port is
// 9080: give PORT). Each answer says which request of this process it was,
// so a request made again shows; `asked` lists every request of the process
// (fakes/slow.ts). The model honours the abort signal pi hands it, which the
// keep-alive helper (`keptModels`) joins the attempt's stop signal to, and a
// run another invocation left is aborted (`abortLeft`). With
// SLOW_TOOL_SECONDS, "First" has a tool round (fakes/slow.ts): the tool `nap`
// calls `SlowTool`, with the example's idempotency key, in `ctx.suspendable`
// with SLOW_TOOL_SUSPENDS=1; with SLOW_WORK_SECONDS, `nap` works itself
// instead, stopped by its context's signal. `chat` also takes a turn of its
// own settings (`Turn`, fakes/slow.ts), `attempts` counts the attempts of each
// invocation of `chat`, and `history` reads the conversation through the
// factory's `messages()`, as `{ role, text }` (`user`, `assistant`, `tool`).
import * as restate from '@restatedev/sessions';
import { BACKGROUND_CONTEXT } from '@earendil-works/chord/context';
import type { Models } from '@earendil-works/pi-ai';
import { createModels } from '@earendil-works/pi-ai/models';
import { fauxProvider } from '@earendil-works/pi-ai/providers/faux';
import { createRegistry, defineExtension, defineTool, Harness } from '@earendil-works/pi-durable';
import { contentText } from '@earendil-works/pi-ai';
import { obj } from '@earendil-works/pi-schema';
import { serveIfMain } from '@restatedev/sessions/test/faults';
import { abortLeft, openSqlKvStorage, withPi } from '@restatedev/ai/pi';
import { callTools, say, textOf, unavailable } from './fakes/pi.ts';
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

/** Whether the model's requests and the tools keep the attempt alive. */
const keepsAlive = () => process.env.NO_KEEPALIVE !== '1';

/**
 * A model `slow/slow` that answers each request after `seconds`: with the
 * tool's call, for a tool round (`naps` calls of it, in one reply), or with
 * an error a provider would not have retried, if it `fails`. Its records
 * name `key`.
 */
function slowModels(seconds: number, toolSeconds: number | undefined, naps = 1, key?: string, fails = false): Models {
  const faux = fauxProvider({ provider: 'slow', models: [{ id: 'slow' }] });
  const reply: Parameters<typeof faux.setResponses>[0][number] = async (context, options) => {
    // Each reply queues the next: every request is answered.
    faux.appendResponses([reply]);
    try {
      const text = textOf(context.messages.at(-1)!.content);
      const users = context.messages.filter((m) => m.role === 'user').length;
      const said = await slowAnswer({ text, users, key }, seconds, options?.signal);
      if (fails) return unavailable(FAILS);
      const last = context.messages.at(-1)!;
      return last.role === 'user' && callsTool(text, toolSeconds)
        ? callTools(Array.from({ length: naps }, () => ['nap', {}]))
        : say(said);
    } catch {
      // Aborted: the faux provider sees the signal aborted and ends the stream as aborted.
      return say('');
    }
  };
  faux.setResponses([reply]);
  const models = createModels();
  models.setProvider(faux.provider);
  return models;
}

export const slowTool = napper('SlowTool');

/**
 * The extension of the tool `nap`, which calls `SlowTool` for `toolSeconds`, as
 * the example's tool calls `books`, as `how` says; or, given `workSeconds`,
 * works that long itself, taking its context's signal unless `heeds` is false.
 */
function napsOf(
  ctx: restate.SessionContext,
  toolSeconds = 0,
  workSeconds: number | undefined,
  heeds: boolean,
  how: Napping,
) {
  const nap = defineTool({
    name: 'nap',
    description: NAP,
    parameters: obj({}),
    replay: 'safe',
    execute: async (_args, { callId }, context) => {
      if (workSeconds !== undefined) {
        const worked = await work(workSeconds, heeds ? context.abortSignal : undefined, ctx.key);
        return { output: [{ type: 'text', text: worked }] };
      }
      const idempotencyKey = `${ctx.request.id}:${callId}`;
      const call = () => ctx.rpc(slowTool, ctx.key, { idempotencyKey }).nap(toolSeconds);
      const napped = await napping(ctx, call, how, context.abortSignal);
      return { output: [{ type: 'text', text: napped }] };
    },
  });
  return defineExtension({ name: 'slow', tools: [nap] });
}

/** Answer `message` once per invocation, with pi on the key's database. A tool round's reply calls the tool `naps` times (one by default). */
export async function answer(
  ctx: restate.SessionContext,
  message: string,
  {
    seconds = slowSeconds(),
    toolSeconds = slowToolSeconds(),
    workSeconds = slowWorkSeconds(),
    heeds = true,
    keepAlive = keepsAlive(),
    naps = 1,
    fails = false,
    suspends = slowToolSuspends(),
    aroundSeconds,
  }: {
    seconds?: number;
    toolSeconds?: number;
    workSeconds?: number;
    heeds?: boolean;
    keepAlive?: boolean;
    naps?: number;
    fails?: boolean;
  } & Napping = {},
) {
  const context = BACKGROUND_CONTEXT;
  const models = slowModels(seconds, toolSeconds ?? workSeconds, naps, ctx.key, fails);
  const extension = napsOf(ctx, toolSeconds, workSeconds, heeds, { suspends, aroundSeconds });
  const agent = { model: { provider: 'slow', modelId: 'slow' } };
  if (keepAlive) {
    // The models take this call's options (`seconds`, `naps`), so the factory is made here, not at module scope.
    return withPi({ models, agent })(ctx, ({ ask, registry }) => {
      registry.install(extension);
      return ask(message);
    });
  }
  // Without keep-alive: `ask`'s turn, opened by hand without `keptModels` and `keptTools`.
  const registry = createRegistry();
  registry.install(extension);
  const turn = async (harness: Harness) => {
    const root = await harness.root(context, { agent });
    const submission = await root.submit({ type: 'input', content: message, requestId: ctx.request.id }, context);
    const { status, reason } = await submission.wait(context);
    if (status !== 'done') throw new restate.TerminalError(`unanswered: ${reason ?? status}`);
    const { messages } = await root.context(context);
    return textOf(messages.at(-1)!.content);
  };
  const harness = await Harness.open(
    await openSqlKvStorage(ctx.db),
    { models, registry, settings: { restartLimit: Infinity } },
    context,
  );
  try {
    await abortLeft(ctx, harness, context);
    return await turn(harness);
  } finally {
    await harness.close(context);
  }
}

/** Reads only: the models are never asked. */
const reader = withPi({ models: createModels() });

/** A turn: `input` answered once per invocation, each attempt counted. */
export async function chat(ctx: restate.SessionContext, input: string | Turn) {
  const turn = turnOf(input);
  attempted(ctx.request.id, turn);
  const { text, ...options } = turn;
  return answer(ctx, text, options);
}

/** The conversation, read through the factory's `messages()`. A handler, not a view: pi's storage migrates its tables as it opens. */
export const history = (ctx: restate.SessionContext) =>
  reader(ctx, async ({ messages }) =>
    (await messages()).flatMap((m) =>
      m.role === 'user' || m.role === 'assistant' || m.role === 'toolResult'
        ? [{ role: m.role === 'toolResult' ? 'tool' : m.role, text: contentText(m.content, '') }]
        : [],
    ),
  );

export const slow = restate.sessionObject({
  name: 'Slow',
  handlers: {
    chat,
    // A handler, as the turn is; it reads this process's record, not the key's database.
    asked: async () => asked,
    attempts: async () => attempts,
    history,
    /**
     * Two calls of the tool object's `nap` through one client with one idempotency key, the second with another
     * input: both answers (packages/e2e/turns.ts, A-45).
     */
    twice: async (ctx: restate.SessionContext) => {
      const tool = ctx.rpc(slowTool, ctx.key, { idempotencyKey: `${ctx.request.id}:twice` });
      return [await tool.nap(0.2), await tool.nap(0.4)];
    },
  },
});

serveIfMain(import.meta, [slow, slowTool]);
