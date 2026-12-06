// The slow service of test/slow-opencode.ts (OpenCode), offline: a turn is answered
// once, in one model request, which the record that its `asked` handler
// returns lists, answered.
import * as restate from '@restatedev/sessions';
import { describe, expect, it } from 'vitest';
import { answer, chat, history, slowOpenCode } from './slow-opencode.ts';
import { asked, attempts } from './fakes/slow.ts';
import { objectOf, until } from './attempt.ts';
import { CONTINUE } from './fakes/opencode.ts';

describe('the slow service of OpenCode', () => {
  it('answers a turn in one model request, which asked lists', async () => {
    const object = objectOf(slowOpenCode, async () => undefined);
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
  }, 60_000);

  it('takes a turn of its own settings, counts its attempt, and reads the conversation back', async () => {
    const object = objectOf(slowOpenCode, async () => undefined);
    const answered = await object.run('turn-own', (ctx) => chat(ctx, { text: 'Hi', seconds: 0.05 })).result;
    expect(answered).toMatch(/^Answered after 0.05 s/);
    expect(attempts['turn-own']).toBe(1);
    const read = (await object.run('read', history).result).filter((m) => m.role === 'user' || m.role === 'assistant');
    expect(read).toEqual([
      { role: 'user', text: 'Hi' },
      { role: 'assistant', text: answered },
    ]);
  }, 60_000);

  it('with a model that fails, ends the turn with a TerminalError (T-33)', async () => {
    const object = objectOf(slowOpenCode, async () => undefined);
    const run = object.run('turn-fails', (ctx) => chat(ctx, { text: 'Hi', seconds: 0.05, fails: true }));
    await expect(run.result).rejects.toThrow('unanswered: failed');
    await expect(run.result).rejects.toBeInstanceOf(restate.TerminalError);
  }, 60_000);

  it('calls the tool again, under a new id, when it resumes a turn whose tool call a crash cut off', async () => {
    const before = asked.length;
    const object = objectOf(slowOpenCode, async () => undefined);
    const first = object.run('turn-cut', (ctx) => chat(ctx, { text: 'First', seconds: 0.05, workSeconds: 30 }));
    await until(() => asked.slice(before).some((r) => r.text === '(work)'), 'the tool’s work');
    first.kill();
    const answered = await object.run('turn-cut', (ctx) =>
      chat(ctx, { text: 'First', seconds: 0.05, workSeconds: 0.05 }),
    ).result;
    expect(answered).toMatch(/^Answered after 0.05 s/);
    const records = asked.slice(before);
    expect(records.filter((r) => r.text === '(work)').map((r) => r.how)).toEqual(['aborted', 'answered']);
    expect(records.some((r) => CONTINUE.test(r.text))).toBe(true);
  }, 60_000);
});
