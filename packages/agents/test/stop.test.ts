// A turn of each integration stopped by the attempt's stop signal, offline,
// on the slow services' scripted models (test/slow.ts, test/slow-langgraph.ts,
// test/slow-opencode.ts, shaped as the examples): a
// cancellation during a model request ends the request as aborted at once,
// the turn with the `CancelledError`, and the next message takes one request;
// the attempt's end during a model request ends the request as aborted,
// starts no other in that attempt, and the retried attempt resumes the turn.
// A cancellation during a tool's call to another object fails that call's
// await, ends the turn with the `CancelledError`, and no model request is
// answered after it; the integration asks to cancel nothing itself (the
// driver cancels the calls in flight: the sessions package's e2e semantics
// test, "a call the handler does not await takes the cancellation"). OpenCode's
// slow model has not started its response until it answers (OpenCode gives it
// no signal, but the host's fetch carries one); a response that streams is
// stopped too.
import { performance } from 'node:perf_hooks';
import * as restate from '@restatedev/sessions';
import { describe, expect, it } from 'vitest';
import { answer as pi, slow } from './slow.ts';
import { answer as langgraph, slowLangGraph } from './slow-langgraph.ts';
import { answer as opencode, slowOpenCode } from './slow-opencode.ts';
import { createModels } from '@earendil-works/pi-ai/models';
import { withPi } from '@restatedev/agents/pi';
import { asked } from './fakes/slow.ts';
import { textOf } from './fakes/pi.ts';
import { objectOf, until } from './attempt.ts';

type Answer = (
  ctx: restate.SessionContext,
  message: string,
  options: { seconds: number; toolSeconds?: number },
) => Promise<string>;

const services: [string, { readonly name: string }, Answer][] = [
  ['pi', slow, pi],
  ['LangGraph', slowLangGraph, langgraph],
  ['OpenCode', slowOpenCode, opencode],
];

/** The requests since `from`: what each asked last, of how many user messages, and how it ended. */
const since = (from: number) => asked.slice(from).map(({ text, users, how }) => ({ text, users, how }));

describe.each(services)('%s, stopped during a model request', (_name, object, answer) => {
  it('by a cancellation: the request ends as aborted, the turn with the CancelledError, and the next message is one request', async () => {
    const from = asked.length;
    const o = objectOf(object, async () => undefined);
    const first = o.run('inv1', (ctx) => answer(ctx, 'First', { seconds: 30 }));
    await until(() => asked.length > from, 'the model request');
    first.cancel();
    await expect(first.result).rejects.toBeInstanceOf(restate.CancelledError);
    const [request] = asked.slice(from);
    expect(request).toMatchObject({ text: 'First', how: 'aborted' });
    expect(request!.ended! - request!.began).toBeLessThan(5_000);
    const second = await o.run('inv2', (ctx) => answer(ctx, 'Second', { seconds: 0.1 })).result;
    expect(second).toMatch(/^Answered after 0.1 s/);
    // The second request holds the first message too: it was asked, and not answered.
    expect(since(from)).toEqual([
      { text: 'First', users: 1, how: 'aborted' },
      { text: expect.stringContaining('Second'), users: 2, how: 'answered' },
    ]);
  }, 20_000);

  it('by the attempt’s end: the request ends as aborted, no other starts in that attempt, and the retry resumes the turn', async () => {
    const from = asked.length;
    const o = objectOf(object, async () => undefined);
    const first = o.run('inv1', (ctx) => answer(ctx, 'First', { seconds: 30 }));
    await until(() => asked.length > from, 'the model request');
    first.kill();
    await until(() => asked[from]!.how !== undefined, 'the request’s end');
    expect(asked[from]).toMatchObject({ text: 'First', how: 'aborted' });
    await new Promise((resolve) => setTimeout(resolve, 200));
    expect(asked.length).toBe(from + 1);
    const retried = await o.run('inv1', (ctx) => answer(ctx, 'First', { seconds: 0.1 })).result;
    expect(retried).toMatch(/^Answered after 0.1 s/);
    expect(since(from)).toEqual([
      { text: 'First', users: 1, how: 'aborted' },
      // The turn resumed: asked again (pi, LangGraph), or asked to continue (OpenCode).
      { text: expect.any(String), users: expect.any(Number), how: 'answered' },
    ]);
  }, 20_000);
});

describe.each(services)('%s, cancelled during a tool call', (_name, object, answer) => {
  it('the tool’s call takes the cancellation, the turn ends with the CancelledError at once, no request is answered after, and the next message is one request', async () => {
    const from = asked.length;
    const naps: string[] = [];
    // The tool's call never answers: it is in flight when the cancellation comes.
    const o = objectOf(object, async (call) => {
      if (call.method !== 'nap') throw new Error(`an unexpected call of ${call.service}/${call.method}`);
      naps.push(call.service);
      return new Promise(() => {});
    });
    const first = o.run('inv1', (ctx) => answer(ctx, 'First', { seconds: 0.05, toolSeconds: 30 }));
    await until(() => naps.length > 0, 'the tool’s call');
    const cancelled = performance.now();
    first.cancel();
    await expect(first.result).rejects.toBeInstanceOf(restate.CancelledError);
    expect(performance.now() - cancelled).toBeLessThan(1_000);
    // What the integration asks to cancel itself (`ctx.cancel`): nothing. Its call is the driver's to cancel.
    expect(first.cancelled).toEqual([]);
    // The tool's call is the turn's only one, and no request after the cancellation is answered.
    expect(naps).toEqual([`${object.name}Tool`]);
    const late = asked.slice(from).filter((r) => r.began >= cancelled);
    for (const request of late) {
      expect(request.how).toBe('aborted');
      expect(request.ended! - request.began).toBeLessThan(1_000);
    }
    const before = asked.length;
    const second = await o.run('inv2', (ctx) => answer(ctx, 'Second', { seconds: 0.05, toolSeconds: 30 })).result;
    expect(second).toMatch(/^Answered after 0.05 s/);
    expect(asked.slice(before).map(({ text, how }) => ({ text, how }))).toEqual([
      { text: expect.stringContaining('Second'), how: 'answered' },
    ]);
    expect(naps).toHaveLength(1);
  }, 20_000);
});

describe('OpenCode, cancelled during a model request', () => {
  it.each([
    // OpenCode gives such a request no signal: the host's fetch, which the cancellation aborts, is all it has.
    ['before the response starts', 'waits' as const],
    // OpenCode's interrupt cancels the response.
    ['while its response streams', 'streams' as const],
  ])(
    '[C-3][A-31][T-36][C-10][A-27] %s: the request ends as aborted at once, the turn with the CancelledError',
    async (_when, response) => {
      const from = asked.length;
      const o = objectOf(slowOpenCode, async () => undefined);
      const first = o.run('inv1', (ctx) => opencode(ctx, 'First', { seconds: 30, response }));
      await until(() => asked.length > from, 'the model request');
      first.cancel();
      await expect(first.result).rejects.toBeInstanceOf(restate.CancelledError);
      const [request] = asked.slice(from);
      expect(request).toMatchObject({ text: expect.stringContaining('First'), how: 'aborted' });
      expect(request!.ended! - request!.began).toBeLessThan(1_000);
      const second = await o.run('inv2', (ctx) => opencode(ctx, 'Second', { seconds: 0.1, response })).result;
      expect(second).toMatch(/^Answered after 0.1 s/);
      expect(since(from)).toEqual([
        { text: expect.stringContaining('First'), users: 1, how: 'aborted' },
        { text: expect.stringContaining('Second'), users: 2, how: 'answered' },
      ]);
    },
    20_000,
  );
});

describe('pi, after a cancellation during a model request', () => {
  it('[C-1][A-19] holds the cancelled message with no reply, read through messages()', async () => {
    const from = asked.length;
    const o = objectOf(slow, async () => undefined);
    const first = o.run('inv1', (ctx) => pi(ctx, 'First', { seconds: 30 }));
    await until(() => asked.length > from, 'the model request');
    first.cancel();
    await expect(first.result).rejects.toBeInstanceOf(restate.CancelledError);
    const read = await o.run('read', (ctx) =>
      withPi({ models: createModels() })(ctx, async ({ messages }) =>
        (await messages()).flatMap((m) => (m.role === 'system' ? [] : [`${m.role}: ${textOf(m.content)}`])),
      ),
    ).result;
    expect(read).toEqual(['user: First']);
  }, 20_000);
});

describe('pi, after a run another invocation left', () => {
  it('[T-16][C-10] aborts that run before the next message: the next message is one request', async () => {
    const from = asked.length;
    const o = objectOf(slow, async () => undefined);
    // An attempt cut off during its request, whose invocation is then cancelled while no attempt runs: never retried.
    const first = o.run('inv1', (ctx) => pi(ctx, 'First', { seconds: 30 }));
    await until(() => asked.length > from, 'the model request');
    first.kill();
    await until(() => asked[from]!.how !== undefined, 'the request’s end');
    const second = await o.run('inv2', (ctx) => pi(ctx, 'Second', { seconds: 0.1 })).result;
    expect(second).toMatch(/^Answered after 0.1 s/);
    // Not "First" again: the left run was aborted, not resumed.
    expect(since(from)).toEqual([
      { text: 'First', users: 1, how: 'aborted' },
      { text: 'Second', users: 2, how: 'answered' },
    ]);
  }, 20_000);
});
