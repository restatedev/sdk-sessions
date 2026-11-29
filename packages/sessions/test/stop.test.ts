// The scopes of an attempt's `Stop` (`src/stop.ts`), without a driver: how
// they count, how a `suspendable` takes the scopes around it out of the count,
// and a scope closed before a `suspendable` inside it settles.
import { describe, expect, it } from 'vitest';
import { CancelledError } from '@restatedev/restate-sdk';
import { openScope } from '../src/object.ts';
import { locateScopes, type Scope, Stop } from '../src/stop.ts';
import { sqlAttempt } from './support.ts';

describe("an attempt's scopes", () => {
  it('[S-8] count while open, and tell the first one opening', async () => {
    let alive = 0;
    const stop = new Stop(() => alive++);
    const gate = Promise.withResolvers<void>();
    const working = stop.working(() => gate.promise);
    const scope = stop.open();
    expect(stop.alive).toBe(2);
    expect(alive).toBe(1);
    scope.release();
    scope.release();
    gate.resolve();
    await working;
    expect(stop.alive).toBe(0);
    stop.open().release();
    expect(alive).toBe(2);
  });

  it('[S-26] closed while a suspendable inside is pending, count neither twice down nor up again when it settles', async () => {
    let alive = 0;
    const stop = new Stop(() => alive++);
    const gate = Promise.withResolvers<void>();
    let pending: Promise<void> | undefined;
    await stop.working(() => {
      pending = stop.suspendable(() => gate.promise);
      // The scope is out of the count while the suspendable runs.
      expect(stop.alive).toBe(0);
    });
    expect(stop.alive).toBe(0);
    gate.resolve();
    await pending;
    expect(stop.alive).toBe(0);
    expect(alive).toBe(1);
  });

  it('[S-25][S-26] a pinned one counts on through a suspendable inside it, where a plain one stops counting', async () => {
    const stop = new Stop();
    // The scope `suspendable` finds around it, as a framework's hooks tell it.
    let around: Scope | undefined;
    const located: (Scope | undefined)[] = [];
    locateScopes(() => (located.push(around), around));
    try {
      const plain = stop.open();
      around = plain;
      await stop.suspendable(async () => expect(stop.alive).toBe(0));
      plain.release();
      const pinned = stop.open({ pinned: true });
      around = pinned;
      await stop.suspendable(async () => expect(stop.alive).toBe(1));
      // The premise: the locator found the pinned scope, so only its being pinned kept it counting.
      expect(located.at(-1)).toBe(pinned);
      pinned.release();
      expect(stop.alive).toBe(0);
    } finally {
      around = undefined;
    }
  });

  it('[S-15] opened after the attempt’s end, has its signal aborted already, with the end', () => {
    const stop = new Stop();
    const end = new Error('the attempt ended');
    stop.end(end);
    const scope = stop.open({ stoppable: true });
    expect(scope.signal.aborted).toBe(true);
    expect(scope.signal.reason).toBe(end);
    scope.release();
  });

  it('[S-15][S-18] a stoppable one takes the cancellation, and its signal aborts only while it is open', () => {
    const stop = new Stop();
    const open = stop.open({ stoppable: true });
    const released = stop.open({ stoppable: true });
    const signal = released.signal;
    released.release();
    stop.cancel();
    expect(open.signal.reason).toBeInstanceOf(CancelledError);
    expect(signal.aborted).toBe(false);
    // Delivered by the scope's signal: nothing is owed, and the handler's failure is the cancellation's.
    expect(stop.take()).toBe(false);
    expect(stop.cancelled).toBe(true);
    open.release();
  });

  it('[S-15] the stop signal aborts once: after a cancellation the attempt’s end leaves its reason; ctx.stoppable hands that signal, which aborts after its function settled, where a released scope’s signal does not', async () => {
    const stop = new Stop();
    let handed: AbortSignal | undefined;
    await stop.stoppable(async (signal) => void (handed = signal));
    const scope = stop.open({ stoppable: true });
    const released = scope.signal;
    scope.release();
    stop.cancel();
    expect(handed).toBe(stop.signal);
    expect(handed!.reason).toBeInstanceOf(CancelledError);
    expect(released.aborted).toBe(false);
    stop.end(new Error('the attempt ended'));
    expect(stop.signal.reason).toBeInstanceOf(CancelledError);
  });

  it('[S-18][S-26] a stoppable one a suspendable paused still takes the cancellation: delivered, not owed', async () => {
    const stop = new Stop();
    let during = -1;
    await stop.stoppable(() =>
      stop.suspendable(async () => {
        during = stop.alive;
        stop.cancel();
      }),
    );
    // The premise: the scope was paused when the cancellation came.
    expect(during).toBe(0);
    expect(stop.take()).toBe(false);
    expect(stop.cancelled).toBe(true);
  });

  it('[S-26] one opened by openScope is in no async context: without a locator, a suspendable pauses nothing', async () => {
    const a = sqlAttempt({ map: new Map() });
    const scope = openScope(a.ctx);
    let during = -1;
    await a.ctx.suspendable(async () => void (during = a.stop.alive));
    scope.release();
    expect(during).toBe(1);
  });
});
