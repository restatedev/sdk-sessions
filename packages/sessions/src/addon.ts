// The addon (`native/`), loaded once: the database of a session
// (`database.ts`) and the VM of an attempt (`vm.ts`) both come from it.
import { createRequire } from 'node:module';
import type { NativeSession, Store } from './database.ts';
import { PLATFORMS, platform } from './platform.ts';
import type { Identity, Vm, VmHeader } from './vm.ts';

/** What the addon exports (`native/src/node.rs`, `native/src/vm.rs`). */
interface Addon {
  /** Open the database of `namespace` over `store`: see `open` in database.ts. */
  open(namespace: string, store: Store, reader: boolean): Promise<NativeSession>;
  /** Open the database of `namespace` over the attempt's VM: see `openOnVm` in database.ts. */
  openOnVm(namespace: string, store: Store, vm: Vm, name: string | undefined, reader: boolean): Promise<NativeSession>;
  /** The class of the sessions the opens resolve with. */
  Database: { prototype: NativeSession };
  /** `bidirectional` is false on a request/response transport (AWS Lambda, HTTP/1.1): see `serveSession`. */
  Vm: new (headers: VmHeader[], bidirectional: boolean) => Vm;
  /** Given the v1 public keys a deployment accepts (`publickeyv1_…`). */
  Identity: new (keys: string[]) => Identity;
}

/** The addon package of this machine's platform (see platform.ts). */
function load(): Addon {
  const machine = platform();
  const name = `@restatedev/sessions-${machine}`;
  try {
    return createRequire(import.meta.url)(name) as Addon;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'MODULE_NOT_FOUND') throw error;
    throw new Error(
      `@restatedev/sessions found no addon for ${machine}, the package ${name}: it ships them for ` +
        `${PLATFORMS.join(', ')}. In its repository, \`pnpm build\` builds this machine's.`,
      { cause: error },
    );
  }
}

export const addon = load();

/**
 * The `code` of each addon error kind this package tells apart (`Code` in
 * `native/src/call.rs`). Never match the text: it holds whatever a statement does.
 */
export const CODE = {
  /** A call a retry would repeat, though it may have ended the session. */
  refused: 'Refused',
  /** A call of the database that failed because the attempt is over. */
  attemptOver: 'AttemptOver',
  /** A VM action after Restate shut the attempt down. */
  shutDown: 'AttemptShutDown',
} as const;

/** The `code` of `error`, if it has one. */
export const codeOf = (error: unknown): unknown =>
  typeof error === 'object' && error !== null ? (error as { code?: unknown }).code : undefined;
