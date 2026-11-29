// One attempt on the explicit recovery VM (`src/driver.ts`), with Restate's
// side played by wire bytes. What the selector had to fake — several promises
// awaited at once, each waiting on Restate — falls out of the VM here: an
// action returns a handle, and the tick settles the promise of that handle.
import { describe, expect, it, vi } from 'vitest';
import * as restate from '@restatedev/restate-sdk';
import { CancelledError } from '@restatedev/restate-sdk';
import { AttemptDriver, AttemptShutDown } from '../src/driver.ts';
import { decode, frame, uint, field } from './wire.ts';
import { drain, messages, startedVm, TYPE, types, value } from './vm-support.ts';

/** An attempt over a started VM, with the bytes it writes. */
function attempt(
  options: {
    partial?: boolean;
    state?: Record<string, string>;
    shared?: boolean;
    explicitCancellation?: boolean;
    heartbeatMs?: number;
  } = {},
) {
  const written: Uint8Array[] = [];
  /** Everything ever written, which clearing `written` for an assertion keeps. */
  const all: Uint8Array[] = [];
  const vm = startedVm('"hello"', options);
  const a = new AttemptDriver(vm, (chunk: Uint8Array) => void (written.push(chunk), all.push(chunk)), {
    service: 'Probe',
    handler: 'run',
    shared: options.shared,
    explicitCancellation: options.explicitCancellation,
    heartbeatMs: options.heartbeatMs,
  });
  return {
    attempt: a,
    vm,
    written,
    /** Everything written so far, as messages. */
    sent: () => messages(Buffer.concat(written)),
    /** A call of the attempt's, which waits on Restate as a `ctx.rpc` does. */
    makeCall(handler = 'reserve') {
      return a.call({ service: 'Store', handler, input: Buffer.from('"x"') });
    },
    /** Answer the `nth` call sent so far (0-based): its invocation id, its result, or both. */
    answerCall(nth: number, { id, result }: { id?: string; result?: string } = {}) {
      const calls = messages(Buffer.concat(all)).filter((m) => m.type === TYPE.call);
      const command = calls[nth]!.fields;
      if (id !== undefined) {
        a.notifyInput(
          frame(TYPE.callInvocationIdCompletion, [...uint(1, command.get(10)![0] as number), ...bytesField(16, id)]),
        );
      }
      if (result !== undefined) {
        a.notifyInput(
          frame(TYPE.callCompletion, [...uint(1, command.get(11)![0] as number), ...field(5, 2, value(result))]),
        );
      }
    },
    /** Restate acks the `nth` command it was sent (1-based, as the journal numbers them). */
    ack(nth: number) {
      a.notifyInput(frame(TYPE.commandAck, uint(1, nth)));
    },
  };
}

/**
 * Restate's default inactivity timeout, after which it shuts down an attempt
 * it heard nothing from: `worker.invoker.inactivity-timeout`
 * (`RESTATE_WORKER__INVOKER__INACTIVITY_TIMEOUT`), one minute by default, per
 * Restate's server configuration reference and `docs/semantics.md` A-4.
 */
const RESTATE_INACTIVITY_TIMEOUT_MS = 60_000;

/** Let the queued microtasks run. */
const turn = () => new Promise((resolve) => setTimeout(resolve, 0));

describe('an attempt on the explicit recovery VM', () => {
  it('settles two calls awaited at once, which is what the selector existed to do', async () => {
    const r = attempt();
    // Both issued in the same turn, both waiting on Restate. On the SDK's own
    // loop this is "awaitNext already pending".
    const both = Promise.all([r.makeCall('one').result, r.makeCall('two').result]);
    await turn();
    expect(types(Buffer.concat(r.written))).toEqual([TYPE.call, TYPE.call]);
    r.answerCall(0, { result: '"1"' });
    r.answerCall(1, { result: '"2"' });
    await turn();
    expect((await both).map((v: Uint8Array | null) => (v === null ? null : Buffer.from(v).toString()))).toEqual([
      '"1"',
      '"2"',
    ]);
  });

  it('batches the output of the actions issued in one turn into a single write', async () => {
    const r = attempt();
    void r.makeCall('one').result;
    void r.makeCall('two').result;
    r.attempt.send({ service: 'Store', handler: 'note', input: Buffer.from('"x"') });
    expect(r.written).toHaveLength(0); // nothing is written before the tick
    await turn();
    expect(r.written).toHaveLength(1);
    expect(types(r.written[0]!)).toEqual([TYPE.call, TYPE.call, 0x040e]);
  });

  it('a call gives its invocation id and its result, each from its own notification', async () => {
    const r = attempt();
    const call = r.attempt.call({ service: 'Store', handler: 'reserve', key: 'k', input: Buffer.from('"x"') });
    await turn();
    const sent = r.sent();
    expect(sent.map((m) => m.type)).toEqual([TYPE.call]);
    // Restate answers the id, then the result.
    const command = sent[0]!.fields;
    const idHandle = command.get(10)![0] as number;
    const resultHandle = command.get(11)![0] as number;
    r.attempt.notifyInput(
      frame(TYPE.callInvocationIdCompletion, [...uint(1, idHandle), ...bytesField(16, 'inv_called')]),
    );
    await turn();
    expect(await call.invocationId).toBe('inv_called');
    r.attempt.notifyInput(frame(TYPE.callCompletion, [...uint(1, resultHandle), ...field(5, 2, value('"done"'))]));
    await turn();
    expect(Buffer.from((await call.result)!).toString()).toBe('"done"');
  });

  it('[S-12][A-4] the attempt Restate shuts down rejects everything still waiting', async () => {
    const r = attempt();
    const first = r.makeCall('one').result;
    const second = r.makeCall('two').result;
    await turn();
    r.attempt.notifyInputClosed();
    await turn();
    await expect(first).rejects.toBeInstanceOf(AttemptShutDown);
    await expect(second).rejects.toBeInstanceOf(AttemptShutDown);
    expect(r.attempt.over).toBeInstanceOf(AttemptShutDown);
    // An action after the end rejects rather than hanging.
    await expect(r.makeCall('three').result).rejects.toBeInstanceOf(AttemptShutDown);
  });

  it('[S-16][A-7] takes the cancel signal in at a tick, and nothing suspends on it', async () => {
    const r = attempt();
    await turn();
    expect(r.attempt.stop.take()).toBe(false);
    // The signal has no notification of its own: a tick notices the flag.
    r.attempt.notifyInput(frame(TYPE.signal, [...uint(2, 1), ...bytesField(4, '')]));
    await turn();
    // Nothing waited for it: it is owed to the handler's next await.
    expect(r.attempt.stop.take()).toBe(true);
    // Nothing was sent for it: the attempt never told Restate it waits.
    expect(drain(r.vm)).toEqual([]);
  });

  it('[S-23][A-8] cancels the calls it made, by the ids Restate gave them', async () => {
    const r = attempt();
    const call = r.attempt.call({ service: 'Store', handler: 'reserve', input: Buffer.from('"x"') });
    call.result.catch(() => {});
    await turn();
    const command = r.sent()[0]!.fields;
    r.attempt.notifyInput(
      frame(TYPE.callInvocationIdCompletion, [...uint(1, command.get(10)![0] as number), ...bytesField(16, 'inv_a')]),
    );
    await turn();
    await call.invocationId;
    r.written.length = 0;
    r.attempt.notifyInput(frame(TYPE.signal, [...uint(2, 1), ...bytesField(4, '')]));
    await turn();
    await r.attempt.cancellingCalls;
    await turn();
    const sent = r.sent();
    expect(sent.map((m) => m.type)).toEqual([0x0410]); // SendSignalCommand: the cancellation
    expect(Buffer.from(sent[0]!.fields.get(1)![0] as Uint8Array).toString()).toBe('inv_a');
  });

  it('[S-18] an implicit cancellation fails what waits on Restate, and cancels the calls in flight', async () => {
    const r = attempt({ partial: true });
    const call = r.attempt.call({ service: 'Store', handler: 'reserve', input: Buffer.from('"x"') });
    await turn();
    const command = r.sent()[0]!.fields;
    r.attempt.notifyInput(
      frame(TYPE.callInvocationIdCompletion, [...uint(1, command.get(10)![0] as number), ...bytesField(16, 'inv_a')]),
    );
    await turn();
    await call.invocationId;
    const waiting = r.makeCall('one').result;
    await turn();
    r.written.length = 0;
    r.attempt.notifyInput(frame(TYPE.signal, [...uint(2, 1), ...bytesField(4, '')]));
    await turn();
    // The await fails as a cancelled invocation's do...
    const failed = await waiting.then(
      () => undefined,
      (e: unknown) => e as Error & { code?: number },
    );
    // The class everything downstream classifies on: `cancellation.test.ts`
    // asserts it.
    expect(failed?.name).toBe('CancelledError');
    // ...and the call in flight was cancelled.
    expect(types(Buffer.concat(r.written))).toContain(0x0410);
  });

  it('[S-17] an explicit cancellation only aborts the stop signal, leaving the handler to stop its own work', async () => {
    const r = attempt({ explicitCancellation: true });
    let cancelled = false;
    const stopped = r.attempt.stop.stoppable(
      (signal) => new Promise<void>((resolve) => signal.addEventListener('abort', () => resolve(), { once: true })),
    );
    void stopped.then(() => (cancelled = true));
    const waiting = r.makeCall('one').result;
    let settled = false;
    void waiting.then(
      () => (settled = true),
      () => (settled = true),
    );
    await turn();
    r.written.length = 0;
    r.attempt.notifyInput(frame(TYPE.signal, [...uint(2, 1), ...bytesField(4, '')]));
    await turn();
    expect(cancelled).toBe(true);
    // The call is left alone: the handler decides what to stop.
    expect(settled).toBe(false);
    expect(types(Buffer.concat(r.written))).toEqual([]);
    r.answerCall(0, { result: '"1"' });
    await turn();
    expect(Buffer.from((await waiting)!).toString()).toBe('"1"');
  });

  it('[S-19] a carried cancellation fails a new call before the call goes out', async () => {
    const r = attempt();
    // Nothing waits: the cancellation is carried to the handler's next await.
    r.attempt.notifyInput(frame(TYPE.signal, [...uint(2, 1), ...bytesField(4, '')]));
    await turn();
    r.written.length = 0;
    const call = r.makeCall('one');
    await turn();
    // The call fails with it, and was never made: no callee runs that nobody cancels.
    expect(r.sent().map((m) => m.type)).not.toContain(TYPE.call);
    await expect(call.result).rejects.toBeInstanceOf(CancelledError);
    await expect(call.invocationId).rejects.toBeInstanceOf(CancelledError);
    // Delivered once: the database's next call is owed nothing.
    expect(r.attempt.stop.take()).toBe(false);
  });

  it('[S-23] does not cancel a call that already answered', async () => {
    const r = attempt();
    const call = r.attempt.call({ service: 'Store', handler: 'reserve', input: Buffer.from('"x"') });
    await turn();
    const command = r.sent()[0]!.fields;
    r.attempt.notifyInput(
      frame(TYPE.callInvocationIdCompletion, [...uint(1, command.get(10)![0] as number), ...bytesField(16, 'inv_a')]),
    );
    r.attempt.notifyInput(
      frame(TYPE.callCompletion, [...uint(1, command.get(11)![0] as number), ...field(5, 2, value('"done"'))]),
    );
    await turn();
    await call.result;
    r.written.length = 0;
    // It is over: cancelling it would cancel an invocation that already ended.
    r.attempt.notifyInput(frame(TYPE.signal, [...uint(2, 1), ...bytesField(4, '')]));
    await turn();
    await r.attempt.cancellingCalls;
    await turn();
    expect(types(Buffer.concat(r.written))).toEqual([]);
  });

  it('[S-18][S-23] cancels a call whose invocation id arrives only after the cancellation: the id still settles, the result rejects', async () => {
    const r = attempt();
    const call = r.attempt.call({ service: 'Store', handler: 'reserve', input: Buffer.from('"x"') });
    call.result.catch(() => {});
    await turn();
    const command = r.sent()[0]!.fields;
    // The cancellation lands while the id is still outstanding.
    r.attempt.notifyInput(frame(TYPE.signal, [...uint(2, 1), ...bytesField(4, '')]));
    await turn();
    r.written.length = 0;
    r.attempt.notifyInput(
      frame(TYPE.callInvocationIdCompletion, [
        ...uint(1, command.get(10)![0] as number),
        ...bytesField(16, 'inv_late'),
      ]),
    );
    await turn();
    await r.attempt.cancellingCalls;
    await turn();
    expect(types(Buffer.concat(r.written))).toContain(0x0410); // the cancellation went out
    // The id settles through the cancellation (cancelling needs it); the result does not.
    expect(await call.invocationId).toBe('inv_late');
    await expect(call.result).rejects.toBeInstanceOf(CancelledError);
  });

  it('[S-16][S-23] takes one cancellation per attempt: a call made after it was delivered is neither failed nor cancelled at later ticks', async () => {
    const r = attempt();
    r.attempt.notifyInput(frame(TYPE.signal, [...uint(2, 1), ...bytesField(4, '')]));
    await turn();
    expect(r.attempt.stop.take()).toBe(true);
    const call = r.makeCall('after');
    await turn();
    r.answerCall(0, { id: 'inv_after' });
    await turn();
    r.written.length = 0;
    // The VM's cancelled flag is still set at every tick.
    r.attempt.scheduleTick();
    await turn();
    r.answerCall(0, { result: '"1"' });
    await turn();
    expect(Buffer.from((await call.result)!).toString()).toBe('"1"');
    expect(types(Buffer.concat(r.written))).not.toContain(0x0410);
  });

  it('[S-3][S-12] the request names its target, and its signal aborts when the attempt ends', async () => {
    const r = attempt();
    const request = r.attempt.request(new Map([['content-type', 'application/vnd.restate.invocation.v8']]));
    expect(request.target.service).toBe('Probe');
    expect(String(request.target)).toBe('Probe/thekey/run');
    expect(request.id).toBe('inv_test');
    expect(request.attemptHeaders.get('content-type')).toContain('invocation.v8');
    expect(request.attemptCompletedSignal.aborted).toBe(false);
    r.attempt.notifyInputClosed();
    await turn();
    expect(request.attemptCompletedSignal.aborted).toBe(true);
  });

  it('[S-8][S-9][S-10][S-27][A-4] heartbeats only inside working, whatever the attempt waits for', async () => {
    const r = attempt({ heartbeatMs: 5 });
    const beats = () => types(Buffer.concat(r.written)).filter((t) => t === TYPE.awaitingOn).length;
    // Outside working the attempt is silent, waiting or not: Restate may shut it down.
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(beats()).toBe(0);
    // Inside, it heartbeats on the interval, with a call outstanding too; at
    // once if it has been silent for an interval already.
    const waiting = r.makeCall('one').result;
    await turn();
    r.written.length = 0;
    await new Promise((resolve) => setTimeout(resolve, 10));
    const release = Promise.withResolvers<void>();
    const working = r.attempt.stop.working(() => release.promise.then(() => 'done'));
    await turn();
    expect(beats()).toBe(1);
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(beats()).toBeGreaterThan(1);
    // Two scopes open: the attempt is kept alive until the last closes.
    const inner = Promise.withResolvers<void>();
    const nested = r.attempt.stop.working(() => inner.promise);
    release.resolve();
    expect(await working).toBe('done');
    const during = beats();
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(beats()).toBeGreaterThan(during);
    inner.resolve();
    await nested;
    await turn();
    const after = beats();
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(beats()).toBe(after);
    r.answerCall(0, { result: '"1"' });
    await waiting;
  });

  it('[S-9] beats once the attempt was silent for an interval, though an earlier scope armed the timer, and never twice as long', async () => {
    // Fake timers: the margins are exact, whatever else the machine is doing.
    vi.useFakeTimers();
    try {
      const r = attempt({ heartbeatMs: 100 });
      const beats = () => types(Buffer.concat(r.written)).filter((t) => t === TYPE.awaitingOn).length;
      // A short scope arms the timer, an interval after the attempt last wrote (its start), and ends.
      await r.attempt.stop.working(async () => {});
      await vi.advanceTimersByTimeAsync(60);
      // A longer one opens 60 ms in: the timer it finds armed beats when the silence is an interval long.
      const release = Promise.withResolvers<void>();
      const working = r.attempt.stop.working(() => release.promise);
      await vi.advanceTimersByTimeAsync(30);
      expect(beats()).toBe(0);
      await vi.advanceTimersByTimeAsync(20);
      expect(beats()).toBe(1);
      // Then one an interval after each write, while the scope is open.
      for (let i = 0; i < 5; i++) {
        const before = beats();
        await vi.advanceTimersByTimeAsync(100);
        expect(beats()).toBe(before + 1);
      }
      release.resolve();
      await working;
    } finally {
      vi.useRealTimers();
    }
  });

  it('[S-9] reads the heartbeat interval once, as the attempt starts', async () => {
    const before = process.env.RESTATE_SESSIONS_HEARTBEAT;
    try {
      process.env.RESTATE_SESSIONS_HEARTBEAT = '20';
      const r = attempt();
      const beats = () => types(Buffer.concat(r.written)).filter((t) => t === TYPE.awaitingOn).length;
      // The environment changes: the attempt keeps the interval it read.
      process.env.RESTATE_SESSIONS_HEARTBEAT = '100000';
      const release = Promise.withResolvers<void>();
      const working = r.attempt.stop.working(() => release.promise);
      await new Promise((resolve) => setTimeout(resolve, 150));
      expect(beats()).toBeGreaterThan(0);
      release.resolve();
      await working;
    } finally {
      if (before === undefined) delete process.env.RESTATE_SESSIONS_HEARTBEAT;
      else process.env.RESTATE_SESSIONS_HEARTBEAT = before;
    }
  });

  it('[S-9][A-35] beats after 20 s by default, also for a RESTATE_SESSIONS_HEARTBEAT that is no positive number, and twice that is under Restate’s default inactivity timeout', async () => {
    const before = process.env.RESTATE_SESSIONS_HEARTBEAT;
    vi.useFakeTimers();
    try {
      const first: number[] = [];
      for (const set of [undefined, '0', '-5', 'soon', '']) {
        if (set === undefined) delete process.env.RESTATE_SESSIONS_HEARTBEAT;
        else process.env.RESTATE_SESSIONS_HEARTBEAT = set;
        // No `heartbeatMs`: the attempt reads the environment, as in production.
        const r = attempt();
        const beats = () => types(Buffer.concat(r.written)).filter((t) => t === TYPE.awaitingOn).length;
        const release = Promise.withResolvers<void>();
        const working = r.attempt.stop.working(() => release.promise);
        let at = 0;
        while (beats() === 0 && at < 120_000) {
          await vi.advanceTimersByTimeAsync(1_000);
          at += 1_000;
        }
        first.push(at);
        release.resolve();
        await working;
      }
      expect(first).toEqual([20_000, 20_000, 20_000, 20_000, 20_000]);
      // S-9 lets the attempt be silent for just under twice the interval.
      expect(2 * first[0]!).toBeLessThan(RESTATE_INACTIVITY_TIMEOUT_MS);
    } finally {
      vi.useRealTimers();
      if (before === undefined) delete process.env.RESTATE_SESSIONS_HEARTBEAT;
      else process.env.RESTATE_SESSIONS_HEARTBEAT = before;
    }
  });

  it('[S-9] opens a working scope right after writing without a heartbeat of its own', async () => {
    const r = attempt({ heartbeatMs: 1_000 });
    // Something written just now restarted Restate's timer: the scope's
    // first heartbeat waits for the interval (the database opens one per call).
    void r.makeCall('one').result;
    await turn();
    r.written.length = 0;
    await r.attempt.stop.working(async () => {
      await turn();
    });
    await turn();
    expect(types(Buffer.concat(r.written))).not.toContain(TYPE.awaitingOn);
  });

  it('[S-8] closes a working scope whose work throws', async () => {
    const r = attempt({ heartbeatMs: 5 });
    await expect(
      r.attempt.stop.working(() => {
        throw new Error('boom');
      }),
    ).rejects.toThrow('boom');
    await turn();
    r.written.length = 0;
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(types(Buffer.concat(r.written))).not.toContain(TYPE.awaitingOn);
  });

  it('ends the handler with its output, and writes it', async () => {
    const r = attempt();
    r.attempt.endSuccess(Buffer.from('"done"'));
    await turn();
    expect(types(Buffer.concat(r.written))).toEqual([TYPE.output, TYPE.end]);
  });

  it('[S-33] ends the handler with its terminal failure, and a code past the protocol’s as 500', async () => {
    expect(await codeOf(422)).toBe(422);
    // Truncated to 16 bits, 70000 would be 4464: a code the handler never chose.
    expect(await codeOf(70_000)).toBe(500);
    expect(await codeOf(-1)).toBe(500);
    expect(await codeOf(4.5)).toBe(500);
  });

  it('[S-12][S-33] a failed attempt writes an error and ends no invocation', async () => {
    const r = attempt();
    r.attempt.fail('the model is down', 'at model.ts:1');
    await turn();
    expect(types(Buffer.concat(r.written))).toEqual([TYPE.error]);
    // Taking notifications now raises the error that closed the attempt.
    expect(r.attempt.over?.name).toBe('AttemptFailed');
  });
});

/** The code an attempt ends its invocation with, for a handler's terminal failure of `errorCode`. */
async function codeOf(errorCode: number) {
  const r = attempt();
  r.attempt.endFailure(new restate.TerminalError('failed', { errorCode }));
  await turn();
  const output = r.sent().find((m) => m.type === TYPE.output)!;
  return decode(output.fields.get(15)![0] as Uint8Array).get(1)![0];
}

/** A bytes field, for the completions that carry a plain string. */
function bytesField(number: number, text: string): number[] {
  return field(number, 2, [...new TextEncoder().encode(text)]);
}
