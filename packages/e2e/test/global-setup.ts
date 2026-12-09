// Starts one Restate server for the run, in a container, and tells the tests
// where it is (`inject('restate')`). The server signs its requests with a key
// made for the run, whose public half and PEM the tests get too.
import * as crypto from 'node:crypto';
import type { TestProject } from 'vitest/node';

/** The server the tests run against, or why there is none. */
export type RestateServer =
  | {
      ingress: string;
      admin: string;
      /** The deployments' inactivity timeout, in milliseconds. */
      inactivityMs: number;
      /** The `publickeyv1_…` key the server signs its requests with. */
      identityKey: string;
      /** Its private key, PEM: a test signs a request of its own with it. */
      identityPem: string;
    }
  | { skip: string };

declare module 'vitest' {
  export interface ProvidedContext {
    restate: RestateServer;
  }
}

// The runtime's session objects image, which its "Build Docker image" workflow builds from
// its `1.8.2-sessions` branch: no released server has the explicit recovery protocol yet.
const IMAGE = process.env.RESTATE_IMAGE ?? 'ghcr.io/restatedev/restate:1.8.2-sessions';
const INACTIVITY_MS = 3000;

/** base58, as a `publickeyv1_` key is encoded: a leading zero byte is a `1`. */
function base58(input: Uint8Array): string {
  const ALPHABET = '123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz';
  let n = 0n;
  for (const b of input) n = n * 256n + BigInt(b);
  let out = '';
  for (; n > 0n; n /= 58n) out = ALPHABET[Number(n % 58n)]! + out;
  for (const b of input) {
    if (b !== 0) break;
    out = `1${out}`;
  }
  return out;
}

/**
 * No server can start, for `reason`. Under CI (`CI` set) the run fails: a run whose every test is skipped would pass.
 * Elsewhere every test is skipped, and a warning says so.
 */
function unavailable(project: TestProject, reason: string): undefined {
  if (process.env.CI) throw new Error(`e2e: ${reason}; CI runs these tests against a server, so the run fails`);
  console.warn(`\n*** e2e: every test is SKIPPED: ${reason} ***\n`);
  project.provide('restate', { skip: reason });
  return undefined;
}

export default async function setup(project: TestProject): Promise<(() => Promise<void>) | undefined> {
  const { GenericContainer, ImageName, Wait, getContainerRuntimeClient } = await import('testcontainers');
  let client: Awaited<ReturnType<typeof getContainerRuntimeClient>>;
  try {
    client = await getContainerRuntimeClient();
  } catch (error) {
    return unavailable(project, `no container runtime: ${(error as Error).message}`);
  }
  const imageName = ImageName.fromString(IMAGE);
  if (!(await client.image.exists(imageName))) {
    try {
      await client.image.pull(imageName);
    } catch (error) {
      return unavailable(project, `no image ${IMAGE} (${(error as Error).message}): set RESTATE_IMAGE to another`);
    }
  }

  const { publicKey, privateKey } = crypto.generateKeyPairSync('ed25519');
  const raw = Buffer.from((publicKey.export({ format: 'jwk' }) as { x: string }).x, 'base64url');
  const identityPem = privateKey.export({ type: 'pkcs8', format: 'pem' }).toString();

  const container = await new GenericContainer(IMAGE)
    .withEnvironment({
      // Under rootless Podman the node otherwise advertises a link-local
      // address it cannot reach itself on, and never provisions.
      RESTATE_ADVERTISED_ADDRESS: 'http://127.0.0.1:5122/',
      RESTATE_BOOTSTRAP_NUM_PARTITIONS: '1',
      RESTATE_DEFAULT_NUM_PARTITIONS: '1',
      RESTATE_ROCKSDB_TOTAL_MEMORY_SIZE: '64 MB',
      RESTATE_LOG_FILTER: 'warn,restate_invoker_impl=info',
      RESTATE_WORKER__INVOKER__INACTIVITY_TIMEOUT: `${INACTIVITY_MS}ms`,
      RESTATE_WORKER__INVOKER__REQUEST_IDENTITY_PRIVATE_KEY_PEM_FILE: '/identity.pem',
    })
    .withCopyContentToContainer([{ content: identityPem, target: '/identity.pem' }])
    .withExposedPorts(8080, 9070)
    .withExtraHosts([{ host: 'host.docker.internal', ipAddress: 'host-gateway' }])
    .withWaitStrategy(Wait.forHttp('/health', 9070).forStatusCode(200))
    .withStartupTimeout(120_000)
    .start();

  project.provide('restate', {
    // The mapped ports, on IPv4: `localhost` may resolve to ::1, which the
    // container runtime's port forwarding does not always listen on.
    ingress: `http://127.0.0.1:${container.getMappedPort(8080)}`,
    admin: `http://127.0.0.1:${container.getMappedPort(9070)}`,
    inactivityMs: INACTIVITY_MS,
    identityKey: `publickeyv1_${base58(raw)}`,
    identityPem,
  });
  return async () => {
    // To read the server's log after a run: `RESTATE_E2E_KEEP=1`, then `docker logs <id>`.
    if (process.env.RESTATE_E2E_KEEP) {
      console.log(`restate server left running: container ${container.getId()}`);
      return;
    }
    await container.stop();
  };
}
