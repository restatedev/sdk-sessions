// Routes every invocation of a session object to the explicit recovery VM
// (handler.ts), however the deployment is served.
//
// The SDK builds its VM per invocation in module-private code, so there is no
// supported seam. Every Node transport shares one class: `restate.endpoint()`
// returns a `NodeEndpoint`, and the tunnel behind `connect` builds one too.
// This module patches the prototype of that class. `handler`, `http2Handler`
// and `http1Handler` return a request handler that sends session objects to
// the VM and everything else to the SDK handler, unchanged. `listen` builds
// its server from the patched `http2Handler`. Requests routed to the VM are
// verified here, because the SDK verifies signatures in the handler they skip.
//
// The patch covers the copy of the SDK that this module imports (ESM). A
// CommonJS copy of the SDK, or a second copy of this package, is not covered.
import * as http2 from 'node:http2';
import type { Http2ServerRequest, Http2ServerResponse } from 'node:http2';
import type { IncomingMessage, ServerResponse } from 'node:http';
import * as restate from '@restatedev/restate-sdk';
import { MIN_PROTOCOL, servedHere, serveSession, type Stream } from './handler.ts';
import { isSessionObject } from './object.ts';
import { Identity, type VmHeader } from './vm.ts';

/** Marks the prototype this package has already wrapped. */
const PATCHED = Symbol.for('restate-sessions.endpoint-patched') as unknown as string;

/** What this package needs of the SDK endpoint, which its types do not declare. */
interface Endpoint {
  builder: {
    serviceDefinitions: Map<string, object>;
    keySet: string[];
    journalValueCodecProvider?: unknown;
  };
  handler(options?: { bidirectional?: boolean }): (request: never, response: never) => void;
  http2Handler(options?: { bidirectional?: boolean }): (request: never, response: never) => void;
  http1Handler(options?: { bidirectional?: boolean }): (request: never, response: never) => void;
  listen(port?: number): Promise<number>;
}

/** The session objects bound to `endpoint`, by name. */
function sessionsOf(endpoint: Endpoint): Map<string, { name: string }> {
  const bound = new Map<string, { name: string }>();
  for (const [name, definition] of endpoint.builder.serviceDefinitions) {
    if (isSessionObject(definition)) bound.set(name, definition as { name: string });
  }
  return bound;
}

/** Refuse endpoint options that the VM cannot serve beside session objects. */
function refuseWhatTheVmCannotServe(endpoint: Endpoint, sessions: Map<string, unknown>): void {
  if (sessions.size === 0) return;
  if (endpoint.builder.journalValueCodecProvider !== undefined) {
    throw new Error(
      '@restatedev/sessions: a journal value codec is not supported for session objects: ' +
        'their attempts are never replayed, and nothing of theirs is journaled to encode',
    );
  }
}

/** The request's headers, as the verifier takes them. */
function headersOf(headers: Readonly<Record<string, string | string[] | undefined>>): VmHeader[] {
  return Object.entries(headers).flatMap(([key, value]) =>
    value === undefined ? [] : [{ key, value: Array.isArray(value) ? (value[0] ?? '') : value }],
  );
}

/** One invocation over HTTP/2, as {@link Stream}. */
function streamOf(request: Http2ServerRequest, response: Http2ServerResponse): Stream {
  return {
    headers: request.headers,
    body: request,
    writeHead: (status, headers) => void response.writeHead(status, headers),
    write: (chunk) => void response.write(chunk),
    close: () => void response.end(),
  };
}

/**
 * The path and route of `url` (its last three segments), or `undefined`. Never
 * throws: a throw in the request listener is an `uncaughtException`.
 */
function parse(url: string): { path: string; service: string; handler: string } | undefined {
  let path;
  try {
    path = new URL(url, 'http://invoke').pathname;
  } catch {
    return undefined;
  }
  const parts = path.split('/');
  if (parts.length < 3 || parts[parts.length - 3] !== 'invoke') return undefined;
  const service = parts[parts.length - 2]!;
  const handler = parts[parts.length - 1]!;
  return service === '' || handler === '' ? undefined : { path, service, handler };
}

/** `sdk`, with session object invocations run on the VM instead. */
function routing(
  endpoint: Endpoint,
  sdk: (request: never, response: never) => void,
  bidirectional: (request: { httpVersionMajor?: number }) => boolean,
): (request: Http2ServerRequest | IncomingMessage, response: Http2ServerResponse | ServerResponse) => void {
  const sessions = sessionsOf(endpoint);
  refuseWhatTheVmCannotServe(endpoint, sessions);
  // A `connect` endpoint always has keys: the SDK refuses a connect key without the signing key.
  const identity = endpoint.builder.keySet.length > 0 ? new Identity(endpoint.builder.keySet) : undefined;
  return (request, response) => {
    const route = sessions.size === 0 ? undefined : parse(request.url ?? '');
    const definition = route === undefined ? undefined : sessions.get(route.service);
    if (definition === undefined || route === undefined) {
      sdk(request as never, response as never);
      return;
    }
    const { path } = route;
    // `null` means verified (the addon answers `None`). Without keys, nothing is verified.
    const unsigned = identity === undefined ? null : identity.verify(path, headersOf(request.headers));
    if (unsigned !== null) {
      // The same answer as the SDK.
      (response as Http2ServerResponse).writeHead(401, { 'content-type': 'text/plain' });
      response.end('Unauthorized');
      return;
    }
    // After the signature check, so that an unsigned request learns nothing about what is bound here.
    if (!servedHere(request.headers)) {
      // A Restate too old for the VM. The SDK would refuse the handler with a
      // misleading message about endpoint types, so say what is wrong.
      const type = request.headers['content-type'];
      const spoken = /\.invocation\.(v\d+)/.exec((Array.isArray(type) ? type[0] : type) ?? '')?.[1] ?? 'none';
      (response as Http2ServerResponse).writeHead(415, { 'content-type': 'text/plain' });
      response.end(
        `@restatedev/sessions: ${route.service}/${route.handler} is a session object, which runs on the ` +
          `explicit recovery VM and needs Restate's service protocol v${MIN_PROTOCOL} or later; this ` +
          `invocation negotiated ${spoken}. Upgrade the Restate server.`,
      );
      return;
    }
    serveSession(definition, route.handler, streamOf(request as Http2ServerRequest, response as Http2ServerResponse), {
      bidirectional: bidirectional(request),
    }).catch((error: unknown) => {
      // The attempt could not be served at all: the VM wrote nothing.
      if (!response.headersSent) (response as Http2ServerResponse).writeHead(500, { 'content-type': 'text/plain' });
      response.end(error instanceof Error ? error.message : String(error));
    });
  };
}

/** Patch once per process. Called by {@link sessionObject}, as the package has `sideEffects: false`. */
export function patchEndpoint(): void {
  const prototype = Object.getPrototypeOf(restate.endpoint()) as Record<string, unknown>;
  if (prototype[PATCHED] === true) return;
  const missing = (['handler', 'http2Handler', 'http1Handler', 'listen'] as const).filter(
    (method) => typeof prototype[method] !== 'function',
  );
  if (missing.length > 0) {
    throw new Error(
      `@restatedev/sessions runs a session object's invocations by wrapping the SDK's endpoint, which this SDK ` +
        `version does not have (${missing.join(', ')}): use the @restatedev/restate-sdk that @restatedev/sessions pins`,
    );
  }

  // The SDK defaults: HTTP/2 is bidirectional unless told otherwise, HTTP/1.1 only when asked.
  const wrap = (
    method: 'handler' | 'http2Handler' | 'http1Handler',
    mode: (set: boolean | undefined, request: { httpVersionMajor?: number }) => boolean,
  ) => {
    const original = prototype[method] as Endpoint['handler'];
    prototype[method] = function (this: Endpoint, options?: { bidirectional?: boolean }) {
      const sdk = original.call(this, options);
      return routing(this, sdk, (request) => mode(options?.bidirectional, request)) as never;
    };
  };
  // `handler` serves both protocols, so it decides per request.
  wrap('handler', (set, request) => ((request.httpVersionMajor ?? 2) >= 2 ? set !== false : set === true));
  wrap('http2Handler', (set) => set !== false);
  wrap('http1Handler', (set) => set === true);

  // The SDK `listen` builds its server from a module-private handler, not from `http2Handler`.
  prototype.listen = function (this: Endpoint, port?: number): Promise<number> {
    const chosen = port ?? Number(process.env.PORT ?? 9080);
    const server = http2.createServer(this.http2Handler() as never);
    return new Promise<number>((resolve, reject) => {
      server.once('error', reject);
      server.listen(chosen, () => {
        const address = server.address();
        if (address === null || typeof address === 'string') reject(new TypeError('listen binds to a port'));
        else resolve(address.port);
      });
    });
  };
  prototype[PATCHED] = true;
}
