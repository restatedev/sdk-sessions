// The slow service of test/slow-langgraph.ts (LangGraph), offline: a turn is answered
// once, in one model request, which the record that its `asked` handler
// returns lists, answered.
import * as restate from '@restatedev/sessions';
import { describe, expect, it } from 'vitest';
import { answer, chat, history, slowLangGraph } from './slow-langgraph.ts';
import { asked, attempts, FAILS } from './fakes/slow.ts';
import { objectOf } from './attempt.ts';

describe('the slow service of LangGraph', () => {
  it('answers a turn in one model request, which asked lists', async () => {
    const object = objectOf(slowLangGraph, async () => undefined);
    const answered = await object.run('inv1', (ctx) => answer(ctx, 'Hello', { seconds: 0.3 })).result;
    expect(answered).toBe('Answered after 0.3 s (request 1 of this process)');
    expect(asked).toEqual([
      {
        text: expect.stringContaining('Hello'),
        key: 'k',
        users: 1,
        began: expect.any(Number),
        ended: expect.any(Number),
        how: 'answered',
      },
    ]);
    expect(asked[0]!.ended! - asked[0]!.began).toBeGreaterThanOrEqual(290);
  });

  it('takes a turn of its own settings, counts its attempt, and reads the conversation back', async () => {
    const object = objectOf(slowLangGraph, async () => undefined);
    const answered = await object.run('turn-own', (ctx) => chat(ctx, { text: 'Hi', seconds: 0.05 })).result;
    expect(answered).toMatch(/^Answered after 0.05 s/);
    expect(attempts['turn-own']).toBe(1);
    const read = (await object.read((ctx) => history(ctx))).filter((m) => m.role === 'user' || m.role === 'assistant');
    expect(read).toEqual([
      { role: 'user', text: 'Hi' },
      { role: 'assistant', text: answered },
    ]);
  }, 60_000);

  it('with a model that fails, fails the attempt with a retryable error (T-24)', async () => {
    const object = objectOf(slowLangGraph, async () => undefined);
    const run = object.run('turn-fails', (ctx) => chat(ctx, { text: 'Hi', seconds: 0.05, fails: true }));
    await expect(run.result).rejects.toThrow(FAILS);
    await expect(run.result).rejects.not.toBeInstanceOf(restate.TerminalError);
  });
});
