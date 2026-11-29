// oxlint-disable eslint/no-underscore-dangle -- the SDK's names, as `remote` carries them
// What `restate.serve` serves: the services given, each once, or those
// RESTATE_SERVE_ONLY names.
import * as restate from '@restatedev/sessions';
import { sdk, served } from '@restatedev/sessions/internal';
import { describe, expect, it } from 'vitest';

const helper = restate.service({ name: 'helper', handlers: { help: async (_ctx: restate.Context) => 'ok' } });
const notes = restate.sessionObject({ name: 'notes', handlers: { add: async () => {} } });
const lists = restate.sessionObject({ name: 'lists', handlers: { add: async () => {} } });

const names = (services: { name: string }[]) => services.map((s) => s.name);

describe('restate.serve', () => {
  it('serves each service once', () => {
    expect(names(served([notes, lists, notes]))).toEqual(['notes', 'lists']);
    expect(names(served([helper, notes, helper]))).toEqual(['helper', 'notes']);
  });

  it('serves only the services RESTATE_SERVE_ONLY names, and refuses a name of none', () => {
    expect(names(served([notes, helper, lists], 'lists, helper'))).toEqual(['helper', 'lists']);
    expect(() => served([notes], 'notes,nobody')).toThrow(/RESTATE_SERVE_ONLY names nobody/);
  });
});

describe('restate.connect', () => {
  it("is this module's own, so `export *` of the SDK does not shadow it", () => {
    expect(restate.connect).not.toBe(sdk.connect);
  });
});

describe('remote', () => {
  const workspace = restate.remote.object<restate.VirtualObjectDefinition<'workspace', unknown>>('workspace');

  it('carries what a client reads of a definition: its name, and its kind both ways', () => {
    expect(workspace.name).toBe('workspace');
    // `_kind` is what this package's clients read; the key is for code that tells kinds apart by it.
    expect((workspace as unknown as { _kind: string })._kind).toBe('object');
    expect('object' in workspace).toBe(true);
  });

  it('is refused where services are served: nothing here implements it', () => {
    expect(() => served([workspace])).toThrow(/workspace: a remote handle/);
  });
});
