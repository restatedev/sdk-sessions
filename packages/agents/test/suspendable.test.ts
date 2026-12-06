// A tool that awaits its call of Restate's in `ctx.suspendable`, offline, on
// the slow services' scripted models (test/slow*.ts). In pi and LangGraph the
// tool's scope is the one the call is made inside, so it stops counting
// while the call is pending: the attempt keeps nothing alive, and Restate may
// suspend it. Work of the tool's own before and after the call counts, and
// so does another tool at work beside it. A turn cut off mid-call runs the
// tool again with the same call id, whose call reaches the same invocation.
// In OpenCode the scope is one that a `suspendable` does not stop, as it
// cannot pick a suspended tool call up again: it changes nothing there.
import type * as restate from '@restatedev/sessions';
import { HumanMessage } from '@langchain/core/messages';
import { RunnableLambda } from '@langchain/core/runnables';
import { StructuredTool, tool } from '@langchain/core/tools';
import { MessagesAnnotation, StateGraph } from '@langchain/langgraph';
import { z } from 'zod';
import { describe, expect, it } from 'vitest';
import { KeepRunAlive } from '@restatedev/agents/langgraph';
import { answer as pi, slow } from './slow.ts';
import { answer as langgraph, slowLangGraph } from './slow-langgraph.ts';
import { answer as opencode, slowOpenCode } from './slow-opencode.ts';
import { asked, type Napping } from './fakes/slow.ts';
import { type Call, objectOf, until } from './attempt.ts';

type Answer = (
  ctx: restate.SessionContext,
  message: string,
  options: { seconds: number; toolSeconds: number; naps?: number } & Napping,
) => Promise<string>;

/** The tool's calls of `<Object>Tool.nap`, which a test answers or fails, each as it was made and by which attempt. */
function napper() {
  const calls: { call: Call; attempt: number; answer: () => void; fail: (error: Error) => void }[] = [];
  return {
    calls,
    route: (call: Call, attempt: number) =>
      new Promise<unknown>((resolve, reject) => {
        calls.push({ call, attempt, answer: () => resolve(`Napped ${String(call.parameter)} s`), fail: reject });
      }),
  };
}

/** The runs of the tool's own work since `from`. */
const worked = (from: number) => asked.slice(from).filter((r) => r.text === '(work)');

/** The model's requests since `from`. */
const requests = (from: number) => asked.slice(from).filter((r) => r.text !== '(work)');

const resuming: [string, { readonly name: string }, Answer][] = [
  ['pi', slow, pi],
  ['LangGraph', slowLangGraph, langgraph],
];

describe.each(resuming)('%s, a tool awaiting its call in ctx.suspendable', (name, object, answer) => {
  /** The ids a test asserts for this row: pi's, or LangGraph's. */
  const ids = (forPi: string, forLangGraph: string) => (name === 'pi' ? forPi : forLangGraph);

  it(`${ids('[U-1][U-2]', '[U-2][U-4][A-33]')} keeps nothing alive while the call is pending, and answers with the call’s result: the model is asked twice`, async () => {
    const from = asked.length;
    const nap = napper();
    const o = objectOf(object, nap.route);
    const run = o.run('inv1', (ctx) => answer(ctx, 'First', { seconds: 0.05, toolSeconds: 1, suspends: true }));
    await until(() => nap.calls.length === 1, 'the tool’s call');
    expect(o.open()).toBe(0);
    nap.calls[0]!.answer();
    expect(await run.result).toMatch(/^Answered after 0.05 s/);
    expect(requests(from)).toHaveLength(2);
  }, 20_000);

  it('[U-2][U-7] keeps its own work alive before the call and after it', async () => {
    const from = asked.length;
    const nap = napper();
    const o = objectOf(object, nap.route);
    const run = o.run('inv1', (ctx) =>
      answer(ctx, 'First', { seconds: 0.05, toolSeconds: 1, suspends: true, aroundSeconds: 0.3 }),
    );
    await until(() => worked(from).length === 1, 'the work before');
    expect(o.open()).toBe(1);
    await until(() => nap.calls.length === 1, 'the tool’s call');
    expect(o.open()).toBe(0);
    nap.calls[0]!.answer();
    await until(() => worked(from).length === 2, 'the work after');
    expect(o.open()).toBe(1);
    expect(await run.result).toMatch(/^Answered after 0.05 s/);
    expect(worked(from).map((w) => w.how)).toEqual(['answered', 'answered']);
  }, 20_000);

  it('[U-2] beside another tool at work: the attempt is kept alive by that one', async () => {
    const nap = napper();
    const o = objectOf(object, nap.route);
    const run = o.run('inv1', (ctx) =>
      answer(ctx, 'First', { seconds: 0.05, toolSeconds: 1, suspends: true, aroundSeconds: 0.5, naps: 2 }),
    );
    await until(() => nap.calls.length === 2, 'both tools’ calls');
    expect(o.open()).toBe(0);
    // One call answers: its tool works again, the other still waits in `suspendable`.
    nap.calls[0]!.answer();
    await until(() => o.open() > 0, 'the one tool’s work after its call', 1_000);
    expect(o.open()).toBe(1);
    nap.calls[1]!.answer();
    expect(await run.result).toMatch(/^Answered after 0.05 s/);
  }, 20_000);

  it(`${ids('[U-2][U-3][A-16]', '[U-2][U-5][T-23][A-22]')} cut off mid-call and retried: the tool runs again with the same call id, reaches the same invocation, and answers`, async () => {
    const from = asked.length;
    const nap = napper();
    const o = objectOf(object, nap.route);
    const first = o.run('inv1', (ctx) => answer(ctx, 'First', { seconds: 0.05, toolSeconds: 1, suspends: true }));
    await until(() => nap.calls.length === 1, 'the tool’s call');
    expect(o.open()).toBe(0);
    // Restate suspends the invocation: the attempt ends, and what it awaits fails.
    first.kill();
    nap.calls[0]!.fail(new Error('the attempt ended'));
    const retried = o.run('inv1', (ctx) => answer(ctx, 'First', { seconds: 0.05, toolSeconds: 1, suspends: true }));
    await until(() => nap.calls.length === 2, 'the retried tool’s call');
    expect(nap.calls[1]!.attempt).toBe(2);
    expect(nap.calls[1]!.call.idempotencyKey).toBe(nap.calls[0]!.call.idempotencyKey);
    nap.calls[1]!.answer();
    expect(await retried.result).toMatch(/^Answered after 0.05 s/);
    // The first request's reply was stored: the model is asked again only for the tool's result.
    expect(requests(from)).toHaveLength(2);
  }, 20_000);
});

describe('OpenCode, a tool awaiting its call in ctx.suspendable', () => {
  it('[U-6][U-7] is kept alive as ever while the call is pending, and answers with the call’s result', async () => {
    const from = asked.length;
    const nap = napper();
    const o = objectOf(slowOpenCode, nap.route);
    const run = o.run('inv1', (ctx) => opencode(ctx, 'First', { seconds: 0.05, toolSeconds: 1, suspends: true }));
    await until(() => nap.calls.length === 1, 'the tool’s call');
    expect(o.open()).toBeGreaterThan(0);
    nap.calls[0]!.answer();
    expect(await run.result).toMatch(/^Answered after 0.05 s/);
    expect(requests(from).filter((r) => r.how === 'answered')).toHaveLength(2);
  }, 20_000);
});

describe('LangGraph, a ctx.suspendable that finds no tool scope', () => {
  it('[U-4][A-33] stops nothing in a tool’s own `_call`, nor inside a run the tool starts: the tool stays kept alive', async () => {
    const o = objectOf(slowLangGraph, async () => undefined);
    const open: Record<string, number> = {};
    let attempt: restate.SessionContext | undefined;
    /** The attempt's count of scopes inside a `suspendable` here, once what the counts went through has settled. */
    const measure = (how: string) =>
      attempt!.suspendable(async () => {
        await new Promise((resolve) => setTimeout(resolve, 0));
        open[how] = o.open();
      });
    /** A tool whose function LangChain does not run with the tool run's callbacks. */
    class Own extends StructuredTool {
      name = 'own';
      description = 'Naps.';
      schema = z.object({});
      override async _call() {
        await measure('own _call');
        return 'done';
      }
    }
    const made = tool(
      async () => {
        await measure('tool');
        await RunnableLambda.from(async () => measure('a run the tool starts')).invoke({});
        return 'done';
      },
      { name: 'made', description: 'Naps.', schema: z.object({}) },
    );
    const app = new StateGraph(MessagesAnnotation)
      .addNode('step', async () => {
        await new Own().invoke({});
        await made.invoke({});
        return { messages: [] };
      })
      .addEdge('__start__', 'step')
      .compile();
    await o.run('inv1', async (ctx) => {
      attempt = ctx;
      const kept = new KeepRunAlive(ctx);
      try {
        return await app.invoke({ messages: [new HumanMessage('Hello')] }, { callbacks: [kept], signal: kept.signal });
      } finally {
        kept.releaseAll();
      }
    }).result;
    // Only a tool made with `tool`, in its own function, is found.
    expect(open).toEqual({ 'own _call': 1, tool: 0, 'a run the tool starts': 1 });
  });
});
