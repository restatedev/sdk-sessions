// The endpoint of `@restatedev/sessions` in front of a real Restate server:
// discovery (manifest v6, the families side by side), a deployment behind a
// path prefix, a request of another protocol, and request signatures.
//
// The server signs every request it makes with the run's key; the endpoint
// verifies them. A signed invocation must run and answer: a test that only
// checks refusals would pass against a verifier that refuses everything.
// The refusals are checked by requests of this test's own, signed by the
// same key for the wrong path, expired, or not at all.
import * as crypto from 'node:crypto';
import * as http2 from 'node:http2';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import * as restate from '@restatedev/sessions';
import { CONTENT_TYPE } from '@restatedev/sessions/internal';
import { call, server, serve, skip } from './restate.ts';

let ran = 0;
const watched = restate.sessionObject({
  name: 'Watched',
  handlers: {
    touch: async (_ctx: restate.SessionContext, who: string) => {
      ran += 1;
      return `touched ${who}`;
    },
  },
});
/** Beside it, served by the SDK: journaled, and verified too. */
const plain = restate.object({
  name: 'Plain',
  handlers: { ping: async () => 'pong' },
});
/** Served behind a path prefix. */
const prefixed = restate.sessionObject({
  name: 'Prefixed',
  handlers: { touch: async (_ctx: restate.SessionContext, who: string) => `prefixed ${who}` },
});

const base64url = (input: Uint8Array | string) => Buffer.from(input).toString('base64url');

/** The headers of a request signed by the run's key for `audience`, as Restate signs them. */
function signature(audience: string, { expired = false } = {}): Record<string, string> {
  if ('skip' in server) return {};
  const key = crypto.createPrivateKey(server.identityPem);
  const now = Math.floor(Date.now() / 1000);
  const header = base64url(JSON.stringify({ alg: 'EdDSA', typ: 'JWT' }));
  const claims = base64url(
    JSON.stringify({ aud: audience, iat: now - 1, nbf: now - 1, exp: expired ? now - 1 : now + 300 }),
  );
  const signed = `${header}.${claims}`;
  return {
    'x-restate-signature-scheme': 'v1',
    'x-restate-jwt-v1': `${signed}.${base64url(crypto.sign(null, Buffer.from(signed), key))}`,
  };
}

/** The status a request of this test's own gets from the endpoint, before any runtime reads it. */
async function status(port: number, path: string, headers: Record<string, string>, method = 'POST'): Promise<number> {
  const client = http2.connect(`http://127.0.0.1:${port}`);
  try {
    const request = client.request({ ':method': method, ':path': path, ...headers });
    const code = await new Promise<number>((resolve, reject) => {
      request.on('response', (head) => resolve(Number(head[':status'])));
      request.on('error', reject);
    });
    request.close();
    return code;
  } finally {
    client.close();
  }
}

/** The protocol family of each handler of `service`, as the admin API describes them. */
const families = async (service: string) => (await handlersOf(service)).map((h) => h.protocol_family);

/** The handlers of `service` as the admin API describes them. */
async function handlersOf(service: string): Promise<Record<string, unknown>[]> {
  if ('skip' in server) return [];
  const r = await fetch(`${server.admin}/services/${service}`);
  return ((await r.json()) as { handlers: Record<string, unknown>[] }).handlers;
}

describe.skipIf(skip)('the sessions endpoint, against a Restate server', () => {
  let port = 0;
  const closing: (() => Promise<void>)[] = [];
  beforeAll(async () => {
    if ('skip' in server) return;
    // Registration is a signed discovery: it succeeds only if the endpoint verifies it.
    const main = await serve([watched, plain], { identityKey: server.identityKey });
    port = main.port;
    closing.push(main.close);
    closing.push((await serve([prefixed], { prefix: '/pfx', identityKey: server.identityKey })).close);
  });
  afterAll(async () => {
    for (const close of closing) await close();
  });

  it('declares the session objects on the explicit recovery protocol, and the SDK keeps its journaled services', async () => {
    expect(await families('Watched')).toEqual(['ExplicitRecovery']);
    expect(await families('Plain')).toEqual(['DurableExecution']);
  });

  it('a signed invocation of a session object runs and answers, behind a prefix too; the SDK still serves its own', async () => {
    const before = ran;
    expect(await call('Watched/k/touch', 'once')).toMatchObject({ status: 200, body: 'touched once' });
    expect(ran).toBe(before + 1);
    expect(await call('Prefixed/k/touch', 'there')).toMatchObject({ status: 200, body: 'prefixed there' });
    expect(await call('Plain/k/ping')).toMatchObject({ status: 200, body: 'pong' });
  });

  it('refuses an invocation unsigned, signed for another handler, or expired, before the handler runs', async () => {
    const before = ran;
    const headers = { 'content-type': CONTENT_TYPE, accept: CONTENT_TYPE };
    for (const signed of [
      {},
      signature('/invoke/Watched/other'),
      signature('/invoke/Watched/touch', { expired: true }),
    ]) {
      expect(await status(port, '/invoke/Watched/touch', { ...headers, ...signed })).toBe(401);
    }
    expect(ran).toBe(before);
    // The SDK's own services, and discovery, are verified too.
    expect(await status(port, '/invoke/Plain/ping', {})).toBe(401);
    const discovery = { accept: 'application/vnd.restate.endpointmanifest.v6+json' };
    expect(await status(port, '/discover', discovery, 'GET')).toBe(401);
    expect(await status(port, '/discover', { ...discovery, ...signature('/discover') }, 'GET')).toBe(200);
  });

  it('answers 415 to a signed invocation of a session object on another protocol, and runs nothing', async () => {
    const before = ran;
    const durable = 'application/vnd.restate.invocation.v5';
    expect(
      await status(port, '/invoke/Watched/touch', {
        'content-type': durable,
        accept: durable,
        ...signature('/invoke/Watched/touch'),
      }),
    ).toBe(415);
    expect(ran).toBe(before);
  });
});
