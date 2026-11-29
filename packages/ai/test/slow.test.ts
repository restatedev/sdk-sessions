// The keep-alive service of test/slow.ts, offline: while its slow model
// works, the attempt has a `ctx.stoppable` scope open with the keep-alive
// helper, and none without it (NO_KEEPALIVE=1). Against a real Restate server
// that is the difference between one request and a request made again. Each
// turn is one model request, which the record that `asked` returns lists;
// the scripted model ends at once when its request's signal aborts. A turn
// may give its own settings, such as a model that fails, which ends the turn
// unanswered; `history` reads the conversation back.
import * as restate from '@restatedev/sessions';
import { describe, expect, it } from 'vitest';
import { answer, chat, history, slow } from './slow.ts';
import { asked, attempts, slowAnswer } from './fakes/slow.ts';
import { objectOf, until } from './attempt.ts';

describe('the slow service of the keep-alive check', () => {
  it.each([
    [true, 1],
    [false, 0],
  ])('with the keep-alive helper %s, has %i scope open while the model works', async (keepAlive, open) => {
    const before = asked.length;
    const object = objectOf(slow, async () => undefined);
    const run = object.run('inv1', (ctx) => answer(ctx, 'Hello', { seconds: 0.3, keepAlive }));
    // While the request is out.
    await until(() => asked.length > before, 'the model request');
    expect(object.open()).toBe(open);
    expect(asked[before]!.how).toBeUndefined();
    expect(await run.result).toBe(`Answered after 0.3 s (request ${before + 1} of this process)`);
    expect(object.open()).toBe(0);
    expect(asked.slice(before)).toEqual([
      { text: 'Hello', key: 'k', users: 1, began: expect.any(Number), ended: expect.any(Number), how: 'answered' },
    ]);
  });

  it('records a request whose signal aborts as aborted, at once', async () => {
    const before = asked.length;
    const aborter = new AbortController();
    const request = slowAnswer({ text: 'Hello', users: 1 }, 30, aborter.signal);
    setTimeout(() => aborter.abort(new Error('stop')), 50);
    await expect(request).rejects.toThrow('stop');
    const [record] = asked.slice(before);
    expect(record).toMatchObject({ text: 'Hello', how: 'aborted' });
    expect(record!.ended! - record!.began).toBeLessThan(1000);
  });

  it('takes a turn of its own settings, counts its attempt, and reads the conversation back', async () => {
    const object = objectOf(slow, async () => undefined);
    const answered = await object.run('turn-own', (ctx) => chat(ctx, { text: 'Hi', seconds: 0.05 })).result;
    expect(answered).toMatch(/^Answered after 0.05 s/);
    expect(attempts['turn-own']).toBe(1);
    expect(await object.run('read', history).result).toEqual([
      { role: 'user', text: 'Hi' },
      { role: 'assistant', text: answered },
    ]);
  });

  it('with a model that fails, ends the turn unanswered with a TerminalError, asking once', async () => {
    const before = asked.length;
    const object = objectOf(slow, async () => undefined);
    const run = object.run('turn-fails', (ctx) => chat(ctx, { text: 'Hi', seconds: 0.05, fails: true }));
    await expect(run.result).rejects.toBeInstanceOf(restate.TerminalError);
    await expect(run.result).rejects.toThrow('unanswered: model_error');
    expect(asked.slice(before)).toHaveLength(1);
  });
});
