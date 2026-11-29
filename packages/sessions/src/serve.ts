// `serve`, `connect` and `served`: the services of a program, each once, or
// those RESTATE_SERVE_ONLY names. Session objects run on the VM however they
// are served, also from an endpoint built by hand (see endpoint.ts).
import * as restate from '@restatedev/restate-sdk';
import { isRemote } from './calls.ts';

type Service = restate.ServeOptions['services'][number];

/**
 * Serve `services` on PORT (default 9080), each once. RESTATE_SERVE_ONLY,
 * names separated by commas (`triage,planner`), serves only those of them:
 * one program (or image), deployed in parts.
 *
 *   await restate.serve(notes, orders);
 */
export const serve = (...services: Service[]) =>
  restate.serve({ services: served(services, process.env.RESTATE_SERVE_ONLY), port: Number(process.env.PORT ?? 9080) });

/**
 * Connect out to Restate Cloud instead of listening: the SDK `connect`, with
 * the services as {@link served} lists them (the SDK would bind a remote
 * handle too).
 *
 *   restate.connect({ services: [notes, orders], name: 'notes-v1' });
 *
 * `name` is the deployment you register (`connect://notes-v1`); the key is
 * RESTATE_CONNECT_KEY. RESTATE_SERVE_ONLY applies as it does to
 * {@link serve}. It returns the SDK's `Connection` and does not wait for
 * the handshake: `await restate.connect(…).ready` is what waits.
 */
export const connect = (options: ConnectOptions) =>
  restate.connect({ ...options, services: served(options.services, process.env.RESTATE_SERVE_ONLY) });

/** The SDK `connect` options, with `services` passed through {@link served}. */
type ConnectOptions = Omit<Parameters<typeof restate.connect>[0], 'services'> & { services: Service[] };

/**
 * What {@link serve} serves of `services`: each once; with `names`
 * (separated by commas), only the services it names. For an endpoint of
 * your own:
 *
 *   const endpoint = restate.endpoint();
 *   for (const service of restate.served([notes, orders])) endpoint.bind(service);
 */
export function served(services: Service[], names?: string): Service[] {
  // Binding a remote handle would register a service with no handlers over the real one.
  const handles = services.filter(isRemote).map((s) => s.name);
  if (handles.length > 0) {
    throw new Error(
      `${handles.join(', ')}: a remote handle names what another deployment serves, so it cannot be served here`,
    );
  }
  const all = once(services);
  const wanted = (names ?? '')
    .split(',')
    .map((name) => name.trim())
    .filter(Boolean);
  if (wanted.length === 0) return all;
  const known = all.map((s) => s.name);
  const unknown = wanted.filter((name) => !known.includes(name));
  if (unknown.length > 0) {
    throw new Error(`RESTATE_SERVE_ONLY names ${unknown.join(', ')}: the services are ${known.join(', ')}`);
  }
  return all.filter((s) => wanted.includes(s.name));
}

/** The first service of each name. */
function once(services: Service[]): Service[] {
  const all = new Map<string, Service>();
  for (const service of services) if (!all.has(service.name)) all.set(service.name, service);
  return [...all.values()];
}
