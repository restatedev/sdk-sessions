// docs/applications/testing.md: a session object's handler, run attempt by attempt
// without Restate, over its state in memory.
// #region imports
import type * as restate from '@restatedev/sessions';
import { invoke, Stop, type AttemptHost, type Store } from '@restatedev/sessions/internal';
import { expect, test } from 'vitest';
import { points } from './testing.ts';
// #endregion

// #region host
/** One attempt of invocation `id` on key `key` of `points`, over `state`, the object's state. */
function attempt(state: Map<string, Uint8Array>, id: string, key = 'alice'): AttemptHost {
  const store: Store = {
    get: async (name) => state.get(name),
    set: (name, value) => void state.set(name, Uint8Array.from(value)),
    clear: (name) => void state.delete(name),
    sync: async () => {},
  };
  const signal = new AbortController().signal;
  const request = { id, target: { service: points.name, key }, attempt: 1, attemptCompletedSignal: signal };
  return {
    key,
    request: request as unknown as restate.SessionRequest,
    stop: new Stop(),
    store,
    call: () => {
      throw new Error('this test makes no calls');
    },
    send: () => {},
    cancel: () => {},
  };
}
// #endregion

// #region test
test('an award counts once, however many attempts run it', async () => {
  const state = new Map<string, Uint8Array>();
  expect(await invoke(points, 'award', attempt(state, 'inv_1'), 10)).toBe(10);
  // A retry: the same invocation id, over the state the first attempt left.
  expect(await invoke(points, 'award', attempt(state, 'inv_1'), 10)).toBe(10);
  // Another invocation counts.
  expect(await invoke(points, 'award', attempt(state, 'inv_2'), 5)).toBe(15);
});
// #endregion
