// What `restate.connect` hands the Restate SDK: the services given, each
// once, or those RESTATE_SERVE_ONLY names; never a remote handle, which the
// SDK's own `connect` would bind.
import type * as sdk from '@restatedev/restate-sdk';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const { connected } = vi.hoisted(() => ({ connected: vi.fn<(options: unknown) => unknown>() }));

vi.mock('@restatedev/restate-sdk', async (original) => ({
  ...(await original<typeof sdk>()),
  connect: connected,
}));

const restate = await import('@restatedev/sessions');

const notes = restate.sessionObject({ name: 'notes', handlers: { add: async () => {} } });
const lists = restate.sessionObject({ name: 'lists', handlers: { add: async () => {} } });

/** The options the SDK's `connect` was called with. */
const options = () => connected.mock.calls[0]![0] as { services: { name: string }[]; name?: string };

describe('restate.connect', () => {
  beforeEach(() => {
    connected.mockClear();
    delete process.env.RESTATE_SERVE_ONLY;
  });

  it('binds the services it is given, each once, and passes the rest through', () => {
    restate.connect({ services: [notes, lists, notes], name: 'notes-v1' });
    expect(options().services.map((s) => s.name)).toEqual(['notes', 'lists']);
    expect(options().name).toBe('notes-v1');
  });

  it('honours RESTATE_SERVE_ONLY', () => {
    process.env.RESTATE_SERVE_ONLY = 'notes';
    restate.connect({ services: [notes, lists], name: 'notes-v1' });
    expect(options().services.map((s) => s.name)).toEqual(['notes']);
  });

  it('refuses a remote handle, as serving one does', () => {
    const workspace = restate.remote.object<sdk.VirtualObjectDefinition<'workspace', unknown>>('workspace');
    expect(() => restate.connect({ services: [workspace], name: 'x' })).toThrow(/workspace: a remote handle/);
    expect(connected).not.toHaveBeenCalled();
  });
});
