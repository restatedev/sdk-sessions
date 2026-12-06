// What `@restatedev/sessions` logs of an attempt against a real Restate
// server, through the endpoint's logger: a handler's retryable failure, with
// the invocation it belongs to, and never the input; one warning for each
// attempt Restate ended with nothing keeping it alive, which it then runs
// again; and nothing for an attempt that suspends, whether the handler waits
// on a call or a signal outside any scope, in `ctx.suspendable` itself, or a
// tool does, a pi tool through `withPi` or a LangGraph tool through
// `withLangGraph`, nor for one the process ends, a cancelled one, a killed or
// paused one, or one a scope keeps alive, an OpenCode turn's included (which
// does not suspend: its tool's `ctx.suspendable` keeps the attempt, U-6).
import { setTimeout as sleep } from 'node:timers/promises';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import * as restate from '@restatedev/sessions';
import { goAway, readSignal } from '@restatedev/sessions/internal';
import { createModels } from '@earendil-works/pi-ai/models';
import { fauxAssistantMessage, fauxProvider, fauxText, fauxToolCall } from '@earendil-works/pi-ai/providers/faux';
import { contentText } from '@earendil-works/pi-ai/utils/text';
import { defineTool } from '@earendil-works/pi-durable';
import { obj } from '@earendil-works/pi-schema';
import { withPi } from '@restatedev/agents/pi';
import { BaseChatModel } from '@langchain/core/language_models/chat_models';
import { AIMessage, type BaseMessage } from '@langchain/core/messages';
import type { ChatResult } from '@langchain/core/outputs';
import { tool } from '@langchain/core/tools';
import { MessagesAnnotation, StateGraph } from '@langchain/langgraph';
import { ToolNode, toolsCondition } from '@langchain/langgraph/prebuilt';
import { z } from 'zod';
import { withLangGraph } from '@restatedev/agents/langgraph';
import type { Plugin } from '@opencode/plugin';
import { withOpenCode } from '@restatedev/agents/opencode';
import { MODEL, script, scriptedPlugin, textOf } from '../../agents/test/fakes/opencode.ts';
import {
  admin,
  attach,
  call,
  causes,
  events,
  gate,
  held,
  inactivityMs,
  invocationOf,
  isWaiting,
  open,
  outcomes,
  resolveAwakeable,
  send,
  serve,
  signal,
  skip,
  until,
} from './restate.ts';

/** The line for an attempt Restate ended with nothing keeping it alive. */
const UNKEPT =
  "@restatedev/sessions: Restate ended the attempt after hearing nothing from it for its inactivity timeout, and runs the handler again from its first line: nothing kept the attempt alive. Work of the handler's own (a timer, a fetch) keeps it alive in ctx.working or ctx.stoppable; a wait on Restate inside them goes in ctx.suspendable";

/** The package's lines: level, invocation id and message. */
const lines: { level: string; invocationId?: string; message: string }[] = [];
const logger: restate.LoggerTransport = (meta, message) => {
  const text = String(message);
  if (text.startsWith('@restatedev/sessions:')) {
    lines.push({ level: meta.level, invocationId: meta.context?.invocationId, message: text });
  }
};

/** A call the test answers: the callee waits on an awakeable registered in `held`. */
const wait = (ctx: restate.SessionContext, idempotencyKey: string) =>
  ctx.rpc<string>({ service: 'LoggedHeld', key: ctx.key, handler: 'wait', input: null, idempotencyKey });

/** A call that answers after a durable sleep of the callee, longer than the inactivity timeout. */
const nap = (ctx: restate.SessionContext, idempotencyKey: string) =>
  ctx.rpc<string>({ service: 'LoggedSleeper', key: ctx.key, handler: 'nap', input: null, idempotencyKey });

/** Resolve the awakeable the callee `LoggedHeld/<key>` registered, once it has. */
async function answerHeld(key: string, value: string): Promise<void> {
  await until(`the awakeable of LoggedHeld/${key}`, () => held.has(`LoggedHeld/${key}`));
  await resolveAwakeable(held.get(`LoggedHeld/${key}`)!, value);
}

/** The package's lines about invocation `id`. */
const linesOf = (id: string) => lines.filter((l) => l.invocationId === id);

/** A scripted model: a tool round (`wait`) for the user's message, then the tool's result, said back. */
function scripted() {
  const faux = fauxProvider({ provider: 'logged', models: [{ id: 'logged' }] });
  const reply: Parameters<typeof faux.setResponses>[0][number] = (context) => {
    // Each reply queues the next: every request is answered.
    faux.appendResponses([reply]);
    const last = context.messages.at(-1)!;
    return last.role === 'toolResult'
      ? fauxAssistantMessage(fauxText(`Done: ${contentText(last.content, '')}`))
      : fauxAssistantMessage([fauxToolCall('wait', {})], { stopReason: 'toolUse' });
  };
  faux.setResponses([reply]);
  const models = createModels();
  models.setProvider(faux.provider);
  return models;
}

/** pi with the tool `wait`, which awaits the call the test answers in `ctx.suspendable`. */
const pi = withPi({
  models: scripted(),
  agent: { model: { provider: 'logged', modelId: 'logged' } },
  tools: (ctx) => [
    defineTool({
      name: 'wait',
      description: 'Waits for an answer.',
      parameters: obj({}),
      replay: 'safe',
      execute: async (_args, { callId }) => {
        const answer = await ctx.suspendable(() => wait(ctx, `${ctx.request.id}:${callId}`));
        return { output: [{ type: 'text' as const, text: answer }] };
      },
    }),
  ],
});

/** A scripted LangChain model: a tool round (`wait`) for the user's message, then the tool's result, said back. */
class Scripted extends BaseChatModel {
  override _llmType() {
    return 'logged';
  }

  override bindTools(_tools: unknown[]) {
    return this;
  }

  override async _generate(messages: BaseMessage[]): Promise<ChatResult> {
    const last = messages.at(-1)!;
    const reply =
      last.getType() === 'tool'
        ? new AIMessage(`Done: ${last.text}`)
        : new AIMessage({ content: '', tool_calls: [{ id: 'call_wait', name: 'wait', args: {} }] });
    return { generations: [{ text: reply.text, message: reply }] };
  }
}

/** LangGraph with the tool `wait`, which awaits the call the test answers in `ctx.suspendable`. */
const langgraph = withLangGraph({
  app: (ctx, checkpointer) => {
    const tools = [
      tool(async (_args, { toolCall }) => ctx.suspendable(() => wait(ctx, `${ctx.key}:${toolCall!.id}`)), {
        name: 'wait',
        description: 'Waits for an answer.',
        schema: z.object({}),
      }),
    ];
    const model = new Scripted({});
    return new StateGraph(MessagesAnnotation)
      .addNode('model', async ({ messages }) => ({ messages: [await model.bindTools(tools).invoke(messages)] }))
      .addNode('tools', new ToolNode(tools))
      .addEdge('__start__', 'model')
      .addConditionalEdges('model', toolsCondition)
      .addEdge('tools', 'model')
      .compile({ checkpointer });
  },
});

/** OpenCode with the tool `wait`, which awaits the call the test answers in `ctx.suspendable`. */
const waitPlugin = (ctx: restate.SessionContext): Plugin.Plugin => ({
  id: 'logged.tools',
  async setup(plugin) {
    const transform = await plugin.tool.transform((editor) => {
      for (const { id } of editor.list()) editor.remove(id);
      editor.add({
        name: 'wait',
        description: 'Waits for an answer.',
        input: z.object({}),
        options: { codemode: false },
        execute: async (input) => ({
          content: await ctx.suspendable(() => wait(ctx, `${ctx.request.id}:${JSON.stringify(input)}`)),
        }),
      });
    });
    return () => transform.dispose();
  },
});
const opencode = withOpenCode({
  plugins: (ctx) => [scriptedPlugin, waitPlugin(ctx)],
  config: { default_agent: 'build' },
  model: MODEL,
  agent: 'build',
});
// A tool round (`wait`) for the user's message, then the tool's result, said back.
script.reply = ({ prompt }) => {
  const last = prompt.at(-1)!;
  return last.role === 'tool'
    ? { text: `Done: ${textOf(last)}` }
    : { call: { id: `call_wait_${Date.now()}`, name: 'wait', input: {} } };
};

const logged = restate.sessionObject({
  name: 'Logged',
  handlers: {
    /** Fails its first attempt, then answers. */
    flaky: async (ctx: restate.SessionContext, _secret: string) => {
      if (ctx.request.attempt === 1) throw new Error('boom');
      return ctx.request.attempt;
    },
    /** Awaits the call the test answers in `ctx.suspendable`, inside `ctx.working`: suspends, then answers. */
    suspends: async (ctx: restate.SessionContext) => {
      const answer = await ctx.working(() => ctx.suspendable(() => wait(ctx, `${ctx.request.id}/wait`)));
      return `${answer} on attempt ${ctx.request.attempt}`;
    },
    /** As `suspends`, but the first attempt throws an error of its own when the call rejects at the suspension. */
    suspendsThenThrows: async (ctx: restate.SessionContext) => {
      try {
        const answer = await ctx.working(() => ctx.suspendable(() => wait(ctx, `${ctx.request.id}/wait`)));
        return `${answer} on attempt ${ctx.request.attempt}`;
      } catch {
        throw new Error('the call rejected');
      }
    },
    /** Waits on a timer, with no scope open, longer than the inactivity timeout, on its first two attempts. */
    waitsUnkept: async (ctx: restate.SessionContext) => {
      if (ctx.request.attempt <= 2) await sleep(inactivityMs() * 1.5);
      return `attempt ${ctx.request.attempt}`;
    },
    /** Awaits the call the test answers with no scope open: suspends, then answers. */
    suspendsOnCall: async (ctx: restate.SessionContext) => {
      const answer = await wait(ctx, `${ctx.request.id}/wait`);
      return `${answer} on attempt ${ctx.request.attempt}`;
    },
    /** Awaits a call whose callee sleeps durably, with no scope open: suspends, then answers. */
    sleepsOnCall: async (ctx: restate.SessionContext) => {
      const answer = await nap(ctx, `${ctx.request.id}/nap`);
      return `${answer} on attempt ${ctx.request.attempt}`;
    },
    /** The same call in ctx.suspendable, inside ctx.working: suspends, then answers. */
    sleepsInSuspendable: async (ctx: restate.SessionContext) => {
      const answer = await ctx.working(() => ctx.suspendable(() => nap(ctx, `${ctx.request.id}/nap`)));
      return `${answer} on attempt ${ctx.request.attempt}`;
    },
    /** Reads a signal the test sends, with no scope open: suspends, then answers. */
    readsSignal: async (ctx: restate.SessionContext) => {
      const value = await readSignal(ctx, 'go', 0);
      return `${new TextDecoder().decode(value)} on attempt ${ctx.request.attempt}`;
    },
    /** Waits on a gate the test holds on its first attempt, with no scope open; the process goes away meanwhile. */
    waitsForGoAway: async (ctx: restate.SessionContext) => {
      if (ctx.request.attempt === 1) await gate(`goAway/${ctx.request.id}`);
      return `attempt ${ctx.request.attempt}`;
    },
    /** Waits on a timer with no scope open on its first attempt; the test cancels it meanwhile. */
    waitsCancelled: async (ctx: restate.SessionContext) => {
      if (ctx.request.attempt === 1) await sleep(inactivityMs() * 1.5);
      await ctx.db.query('SELECT 1');
      return `attempt ${ctx.request.attempt}`;
    },
    /** Waits on a timer with no scope open, on every attempt; the test kills it. */
    waitsKilled: async (ctx: restate.SessionContext) => {
      await sleep(inactivityMs() * 1.5);
      return `attempt ${ctx.request.attempt}`;
    },
    /** A pi turn whose tool awaits the call the test answers in `ctx.suspendable`: suspends, then answers. */
    chat: async (ctx: restate.SessionContext, message: string) => pi(ctx, ({ ask }) => ask(message)),
    /** A LangGraph turn whose tool awaits the call the test answers in `ctx.suspendable`: suspends, then answers. */
    graph: async (ctx: restate.SessionContext, message: string) => langgraph(ctx, ({ ask }) => ask(message)),
  },
});

/** The server's inactivity timeout, which global-setup.ts sets (`inactivityMs()`), so that the heartbeats keep up. */
const kept = restate.sessionObject({
  name: 'LoggedKept',
  options: { inactivityTimeout: 3_000 },
  handlers: {
    /** Waits on a timer in ctx.working longer than the inactivity timeout: kept alive, it answers in one attempt. */
    waitsKept: async (ctx: restate.SessionContext) => {
      await ctx.working(() => sleep(inactivityMs() * 1.5));
      return `attempt ${ctx.request.attempt}`;
    },
    /**
     * An OpenCode turn whose tool awaits the call the test answers in `ctx.suspendable`: the turn's scope keeps the
     * attempt alive throughout (U-6), with heartbeats that keep up with the inactivity timeout.
     */
    code: async (ctx: restate.SessionContext, message: string) => opencode(ctx, ({ ask }) => ask(message)),
  },
});

const loggedHeld = restate.object({
  name: 'LoggedHeld',
  handlers: {
    wait: async (ctx: restate.ObjectContext) => {
      const { id, promise } = ctx.awakeable<string>();
      held.set(`LoggedHeld/${ctx.key}`, id);
      return promise;
    },
  },
});

const loggedSleeper = restate.object({
  name: 'LoggedSleeper',
  handlers: {
    nap: async (ctx: restate.ObjectContext) => {
      await ctx.sleep(inactivityMs() * 1.5);
      return 'rested';
    },
  },
});

describe.skipIf(skip)('what the package logs of an attempt, against a Restate server', () => {
  let close: () => Promise<void>;
  beforeAll(async () => {
    ({ close } = await serve([logged, kept, loggedHeld, loggedSleeper], { logger }));
  });
  afterAll(async () => {
    await close?.();
  });

  it('an attempt that fails and is retried: one warning with its invocation and the error, without the input', async () => {
    expect((await call('Logged/a/flaky', 'input-sentinel')).body).toBe(2);
    const id = await invocationOf('Logged', 'a', 'flaky');
    expect(lines.filter((l) => l.invocationId === id)).toEqual([
      {
        level: 'warn',
        invocationId: id,
        message: '@restatedev/sessions: the handler failed, and Restate retries it: Error: boom',
      },
    ]);
    expect(JSON.stringify(lines)).not.toContain('input-sentinel');
  });

  it('[S-13] an attempt that suspends in ctx.suspendable: no line; the next attempt answers', async () => {
    const id = await send('Logged/s1/suspends');
    await until('the suspension', async () => (await outcomes(id)).includes('suspended'));
    await answerHeld('s1', 'paid');
    expect(await attach(id)).toMatchObject({ status: 200, body: 'paid on attempt 2' });
    expect(await outcomes(id)).toEqual(['suspended', 'returned']);
    expect(linesOf(id)).toEqual([]);
  });

  it('[S-13] an attempt that suspends, and whose function then throws an error of its own: no line; the next attempt answers', async () => {
    const id = await send('Logged/s2/suspendsThenThrows');
    await until('the suspension', async () => (await outcomes(id)).includes('suspended'));
    await answerHeld('s2', 'paid');
    expect(await attach(id)).toMatchObject({ status: 200, body: 'paid on attempt 2' });
    expect(await outcomes(id)).toEqual(['suspended', 'returned']);
    expect(linesOf(id)).toEqual([]);
  });

  it('[S-11][S-40] an attempt that waits with nothing keeping it alive: Restate restarts it at its inactivity timeout, the next waits again, and each restarted attempt logs one warning', async () => {
    const id = await send('Logged/w1/waitsUnkept');
    expect(await attach(id)).toMatchObject({ status: 200, body: 'attempt 3' });
    expect(await outcomes(id)).toEqual(['restarted', 'restarted', 'returned']);
    expect((await causes(id)).map((c) => (c as { kind: string }).kind)).toEqual(['first', 'restart', 'restart']);
    // The functions of the first two attempts return after their end: nothing more of theirs is logged.
    await sleep(inactivityMs());
    expect(linesOf(id)).toEqual([
      { level: 'warn', invocationId: id, message: UNKEPT },
      { level: 'warn', invocationId: id, message: UNKEPT },
    ]);
  });

  it('[S-40] the same wait in ctx.working: kept alive, it answers in one attempt, and no line is logged', async () => {
    const id = await send('LoggedKept/w2/waitsKept');
    expect(await attach(id)).toMatchObject({ status: 200, body: 'attempt 1' });
    expect(await outcomes(id)).toEqual(['returned']);
    expect(linesOf(id)).toEqual([]);
  });

  it('[S-13][S-40] an attempt that suspends on a call awaited outside any scope: no line; the next attempt answers', async () => {
    const id = await send('Logged/c1/suspendsOnCall');
    await until('the suspension', async () => (await outcomes(id)).includes('suspended'));
    await answerHeld('c1', 'paid');
    expect(await attach(id)).toMatchObject({ status: 200, body: 'paid on attempt 2' });
    expect(await outcomes(id)).toEqual(['suspended', 'returned']);
    expect(linesOf(id)).toEqual([]);
  });

  it('[S-13][S-40] an attempt that suspends on a call whose callee sleeps durably, outside any scope and in ctx.suspendable: no line; the next attempt answers', async () => {
    const outside = await send('Logged/n1/sleepsOnCall');
    const inside = await send('Logged/n2/sleepsInSuspendable');
    expect(await attach(outside)).toMatchObject({ status: 200, body: 'rested on attempt 2' });
    expect(await attach(inside)).toMatchObject({ status: 200, body: 'rested on attempt 2' });
    expect(await outcomes(outside)).toEqual(['suspended', 'returned']);
    expect(await outcomes(inside)).toEqual(['suspended', 'returned']);
    expect([...linesOf(outside), ...linesOf(inside)]).toEqual([]);
  });

  it('[S-13][S-40] an attempt that suspends on a signal read outside any scope: no line; the signal starts the next attempt, which answers', async () => {
    const id = await send('Logged/g1/readsSignal');
    await until('the suspension', async () => (await outcomes(id)).includes('suspended'));
    await signal(id, 'go', 'went');
    expect(await attach(id)).toMatchObject({ status: 200, body: '"went" on attempt 2' });
    expect(await outcomes(id)).toEqual(['suspended', 'returned']);
    expect(linesOf(id)).toEqual([]);
  });

  it('[S-40] an attempt the process ends (a SIGTERM) while it waits with nothing keeping it alive: no line; the next attempt answers', async () => {
    const id = await send('Logged/t1/waitsForGoAway');
    await until('the first attempt waiting', () => isWaiting(`goAway/${id}`));
    // What `endpoint.ts` does for every attempt it serves on a SIGTERM.
    expect(goAway()).toBe(1);
    open(`goAway/${id}`);
    expect(await attach(id)).toMatchObject({ status: 200, body: 'attempt 2' });
    expect(linesOf(id)).toEqual([]);
  });

  it('[S-40] an attempt that learned of a cancellation, then waits with nothing keeping it alive past the inactivity timeout: no line; the next attempt ends cancelled', async () => {
    const id = await send('Logged/x1/waitsCancelled');
    await until('the first attempt', async () => (await events(id)).some((e) => e.ty === 'AttemptStarted'));
    await admin(id, 'cancel');
    expect((await attach(id)).status).toBe(409);
    expect((await outcomes(id))[0]).toBe('restarted');
    await sleep(inactivityMs());
    expect(linesOf(id)).toEqual([]);
  });

  it('[S-40] an attempt killed, or paused, while it waits with nothing keeping it alive: no line (Restate breaks the request off)', async () => {
    const killed = await send('Logged/k1/waitsKilled');
    const paused = await send('Logged/k2/waitsKilled');
    for (const id of [killed, paused]) {
      await until('the first attempt', async () => (await events(id)).some((e) => e.ty === 'AttemptStarted'));
    }
    await admin(killed, 'kill');
    await admin(paused, 'pause');
    await sleep(inactivityMs() * 2);
    expect(await outcomes(killed)).toEqual(['killed']);
    expect(await outcomes(paused)).toEqual(['paused']);
    await admin(paused, 'kill');
    expect([...linesOf(killed), ...linesOf(paused)]).toEqual([]);
  });

  it("[S-13] a pi turn that suspends in its tool's ctx.suspendable: no line; the next attempt answers", async () => {
    const id = await send('Logged/p1/chat', 'Wait for it');
    await until('the suspension', async () => (await outcomes(id)).includes('suspended'));
    await answerHeld('p1', 'paid');
    expect(await attach(id)).toMatchObject({ status: 200, body: 'Done: paid' });
    expect(await outcomes(id)).toEqual(['suspended', 'returned']);
    expect(linesOf(id)).toEqual([]);
  });

  it('[U-6][S-40] an OpenCode turn whose tool awaits its call in ctx.suspendable past the inactivity timeout: no suspension, one attempt kept alive, no line', async () => {
    const id = await send('LoggedKept/oc1/code', 'Wait for it');
    await until('the call to the held object', () => held.has('LoggedHeld/oc1'));
    await sleep(inactivityMs() * 1.5);
    await answerHeld('oc1', 'paid');
    expect(await attach(id)).toMatchObject({ status: 200, body: 'Done: paid' });
    expect(await outcomes(id)).toEqual(['returned']);
    expect(linesOf(id)).toEqual([]);
  });

  it("[S-13] a LangGraph turn that suspends in its tool's ctx.suspendable: no line; the next attempt answers", async () => {
    const id = await send('Logged/lg1/graph', 'Wait for it');
    await until('the suspension', async () => (await outcomes(id)).includes('suspended'));
    await answerHeld('lg1', 'paid');
    expect(await attach(id)).toMatchObject({ status: 200, body: 'Done: paid' });
    expect(await outcomes(id)).toEqual(['suspended', 'returned']);
    expect(linesOf(id)).toEqual([]);
  });
});
