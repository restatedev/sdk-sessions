// The e2e tests that run a Restate server in a container (`test/`): the image
// `RESTATE_IMAGE` names, by default ghcr.io/restatedev/restate:1.8.2-sessions
// (pulled if missing), built from the runtime's `1.8.2-sessions` branch.
// Docker, or Podman's socket, must be reachable; without it, or without the
// image, the run fails under CI (`CI` set), and elsewhere every test is
// skipped, with a warning. `pnpm --filter e2e test:e2e`.
import { defineConfig } from 'vitest/config';

// Testcontainers' reaper does not start under rootless Podman ("Log stream
// ended"): the setup stops its container itself. Set the variable to `false`
// to have the reaper back, under Docker.
process.env.TESTCONTAINERS_RYUK_DISABLED ??= 'true';

export default defineConfig({
  test: {
    include: ['test/**/*.test.ts'],
    globalSetup: ['test/global-setup.ts'],
    // One server for the whole run, and a test file's services on it: the
    // files share nothing else, but run one after the other to keep the
    // server's load, and so its timing, the same for every test.
    fileParallelism: false,
    testTimeout: 60_000,
    hookTimeout: 120_000,
  },
});
