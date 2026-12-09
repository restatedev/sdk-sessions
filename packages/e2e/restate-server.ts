// The restate-server the tests against a Restate server start: the binary
// RESTATE_SERVER names, which must serve the explicit recovery protocol. No
// released restate-server does: take the one in the runtime's image, as CI
// does.
import { type ChildProcess, spawn, type SpawnOptions } from 'node:child_process';

const IMAGE = 'ghcr.io/restatedev/restate:1.8.2-sessions';

/** Why there is no server to start: what to set, and how to get the binary. */
const unset = `RESTATE_SERVER is not set. The suites start a restate-server with the explicit recovery protocol, which no
released server has. Take the one in the runtime's image (it needs glibc 2.39 or later):

  id=$(docker create ${IMAGE})
  docker cp "$id:/usr/local/bin/restate-server" ./restate-server && docker rm "$id"
  RESTATE_SERVER=$PWD/restate-server pnpm --filter e2e <suite>`;

/** The binary to start, or a failure saying what to set. */
export function restateServer(): string {
  const binary = process.env.RESTATE_SERVER;
  if (!binary) throw new Error(unset);
  return binary;
}

/** Start the restate-server with `args`, in its environment `options.env` (else this process's). */
export function spawnServer(args: string[], options: SpawnOptions = {}): ChildProcess {
  return spawn(restateServer(), args, { ...options, env: options.env ?? process.env });
}
