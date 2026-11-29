// The turn semantics of docs/semantics.md against a real Restate server: a
// turn of each integration (pi, LangGraph, OpenCode) kept alive, suspended,
// cancelled, crashed and failed, each check naming the rules it shows. The
// services are the integrations' slow test services (packages/ai/test/slow.ts,
// slow-langgraph.ts, slow-opencode.ts), each in a process of its own (a check
// kills one), with a scripted model: no key, no network. Each turn gives its
// own settings (`Turn` of packages/ai/test/fakes/slow.ts: the model's seconds,
// a tool round's call or work, `ctx.suspendable`, a model that fails), so one
// process serves every check; the environment gives the defaults. What the
// checks look at: Restate's `sys_invocation` and `sys_journal_events` through
// the admin `/query`, and what a service reports: the model requests and the
// tool's work of each key (`asked`), and the attempts of each invocation of
// `chat` (`attempts`), both kept in the process, so lost when a check kills it.
//
//   pnpm --filter e2e turns   (RESTATE_SERVER=/path/to/restate-server to use another)
//
// Time. Restate's inactivity timeout is 3 s here (INACTIVITY), not a minute,
// and the heartbeat 750 ms (RESTATE_SESSIONS_HEARTBEAT), not 20 s: an attempt
// with a scope open is never silent for two heartbeats, 1.5 s, well inside the
// timeout (S-9, A-35), as in explicit-recovery.ts. What must be longer than
// what, so that each check keeps its meaning:
//   - "longer than the inactivity timeout" is LONG, 6 s, twice it: a model
//     request, a tool's work or a tool's call that long is cut off unless
//     something keeps the attempt alive (checks 1 to 5), and a suspension
//     happens 3 s into such a call, 3 s before it answers (checks 5, 9);
//   - a turn that a check cancels or kills waits on something longer still
//     (CUT, 12 s), and the cancellation must end it within PROMPT (3 s): an end
//     that came from the wait finishing would come 9 s later (checks 6 to 8);
//   - a check that kills a process or Restate waits for the work to be under
//     way first (the service reports it), so the kill cuts it.
// Every wait is on an event, Restate's or the service's, with a deadline whose
// failure says what was awaited, but one: check 21 gives OpenCode a second to
// store the part of a reply it got (STORED), which nothing outside its
// process shows.
//
// The three frameworks run side by side, each in its own process and each
// check on its own key; within a framework the checks run one after another
// (a service's scripted model and its record are its process's). Killing
// Restate stops everything, so that check (11) runs first, for the three at
// once. The suite ends by asking Restate whether it suspended an invocation on
// its cancel signal alone (suspensions.ts).
import assert from 'node:assert/strict';
import { type ChildProcess, spawn } from 'node:child_process';
import { mkdtempSync, openSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { Asked, Turn } from '../ai/test/fakes/slow.ts';
import { RESTATE_SERVER as SERVER } from './restate-server.ts';
import {
  ADMIN,
  admin,
  cancelledFailure,
  check,
  labelled,
  ended,
  healthy,
  invocation,
  invocations,
  listens,
  outcome,
  post,
  type Reply,
  refuseRunningServer,
  sleep,
  until,
} from './turn-support.ts';
import { assertNoneSuspendedOnCancellationAlone, suspensions } from './suspensions.ts';

/** Restate's inactivity timeout, ms. */
const INACTIVITY = 3000;
/** The heartbeat interval, ms: twice it well inside INACTIVITY (A-35). */
const HEARTBEAT = 750;
/** Seconds: longer than the inactivity timeout. */
const LONG = (2 * INACTIVITY) / 1000;
/** Seconds: what a cancelled or killed turn waits on, so that its end, if the wait finished, comes well after PROMPT. */
const CUT = (4 * INACTIVITY) / 1000;
/** Ms: how soon a cancelled turn ends. */
const PROMPT = INACTIVITY;
/** Seconds: a model request that is not the point of a check. */
const SHORT = 0.2;
const started = Date.now();

/** OpenCode's message asking the model to go on with a turn a restart interrupted (A-28). */
const CONTINUE = /^The server restarted while you were working/;
/** LangGraph's answer to a tool call a cancelled turn left open (T-26). */
const CUT_OFF = 'This tool call was cancelled before it finished.';

interface Framework {
  name: 'pi' | 'LangGraph' | 'OpenCode';
  service: string;
  file: string;
  port: number;
  /** Whether a tool's call in `ctx.suspendable` lets the turn suspend (U-1, U-4; not OpenCode: U-6). */
  suspends: boolean;
  child?: ChildProcess;
}

const frameworks: Framework[] = [
  { name: 'pi', service: 'Slow', file: 'slow.ts', port: 9185, suspends: true },
  { name: 'LangGraph', service: 'SlowLangGraph', file: 'slow-langgraph.ts', port: 9186, suspends: true },
  { name: 'OpenCode', service: 'SlowOpenCode', file: 'slow-opencode.ts', port: 9187, suspends: false },
];

// --- Processes

const dir = mkdtempSync(join(tmpdir(), 'restate-sessions-turns-'));
console.error(`logs in ${dir}`);
const logs = new Map<string, number>();
const log = (name: string) => logs.get(name) ?? logs.set(name, openSync(join(dir, name), 'a')).get(name)!;

await refuseRunningServer();

const startServer = () =>
  spawn(SERVER, ['--base-dir', join(dir, 'server')], {
    env: {
      ...process.env,
      RESTATE_BIND_IP: '127.0.0.1',
      RESTATE_LISTEN_MODE: 'tcp',
      RESTATE_WORKER__INVOKER__INACTIVITY_TIMEOUT: `${INACTIVITY}ms`,
      RESTATE_WORKER__INVOKER__ABORT_TIMEOUT: `${INACTIVITY * 10}ms`,
    },
    stdio: ['ignore', log('server.log'), log('server.log')],
  });
let server = startServer();
process.on('exit', () => {
  server.kill('SIGKILL');
  for (const fw of frameworks) fw.child?.kill('SIGKILL');
});
for (const signal of ['SIGINT', 'SIGTERM'] as const) process.on(signal, () => process.exit(1));

/** Kill Restate (SIGKILL) and start it again on the same data directory. */
async function restartServer() {
  const exited = new Promise((resolve) => server.once('exit', resolve));
  server.kill('SIGKILL');
  await exited;
  server = startServer();
  await healthy();
}

const AI = fileURLToPath(new URL('../ai/', import.meta.url));

/** Start `fw`'s service process, and wait until it listens. */
async function startService(fw: Framework) {
  fw.child = spawn(process.execPath, [join(AI, 'test', fw.file)], {
    cwd: AI,
    env: {
      ...process.env,
      PORT: String(fw.port),
      RESTATE_SESSIONS_HEARTBEAT: String(HEARTBEAT),
      SLOW_SECONDS: String(SHORT),
    },
    stdio: ['ignore', log(`${fw.name}.log`), log(`${fw.name}.log`)],
  });
  await listens(fw.port, `${fw.name}'s service`);
}

/** Kill `fw`'s service process (SIGKILL), and start it again on the same port. */
async function restartService(fw: Framework) {
  const child = fw.child!;
  const exited = new Promise((resolve) => child.once('exit', resolve));
  child.kill('SIGKILL');
  await exited;
  await startService(fw);
}

// --- Restate and the services

/** A reply's answer, which must be a turn's (`Answered after …`). */
function answerOf({ status, text }: Reply, what: string): string {
  assert.equal(status, 200, `${what}: ${status} ${text}`);
  const answer = JSON.parse(text) as string;
  assert.match(answer, /^Answered after/, what);
  return answer;
}

/** A turn sent to `fw` at `key`: its invocation id, and its reply once it ends. */
interface Sent {
  id: string;
  reply: Promise<Reply>;
  /** Whether the reply came. */
  settled: () => boolean;
}

/** Send the turn `turn` to `fw` at `key`, and wait until Restate shows its invocation. */
async function send(fw: Framework, key: string, turn: Turn, ms = 120_000): Promise<Sent> {
  const before = (await invocations(fw.service, key)).length;
  let done = false;
  const reply = post(`${fw.service}/${key}/chat`, turn, ms).finally(() => (done = true));
  const id = await until(`the invocation of ${fw.service}/${key}/chat in sys_invocation`, 10_000, async () => {
    return (await invocations(fw.service, key))[before]?.id;
  });
  return { id, reply, settled: () => done };
}

/** What `fw`'s process recorded for `key`: its model requests and its tool's work (`(work)`). */
async function asked(fw: Framework, key: string) {
  const r = await post(`${fw.service}/records/asked`, null, 30_000);
  if (r.status !== 200) throw new Error(`asked: ${r.status} ${r.text}`);
  return (JSON.parse(r.text) as Asked[]).filter((a) => a.key === key);
}
const requestsOf = (records: Asked[]) => records.filter((a) => a.text !== '(work)');
const workOf = (records: Asked[]) => records.filter((a) => a.text === '(work)');
const brief = (records: Asked[]) =>
  JSON.stringify(records.map(({ text, users, how }) => ({ text: text.slice(0, 40), users, how: how ?? 'out' })));

/** How many attempts of the invocation `id` of `chat` `fw`'s process ran. */
async function attempts(fw: Framework, id: string) {
  const r = await post(`${fw.service}/records/attempts`, null, 30_000);
  if (r.status !== 200) throw new Error(`attempts: ${r.status} ${r.text}`);
  return (JSON.parse(r.text) as Record<string, number>)[id] ?? 0;
}

/** The conversation at `key`, read through the factory's `messages()` (`history`, a handler or a view). */
async function history(fw: Framework, key: string, ms = 60_000) {
  const r = await post(`${fw.service}/${key}/history`, null, ms);
  if (r.status !== 200) throw new Error(`history: ${r.status} ${r.text}`);
  return JSON.parse(r.text) as { role: string; text: string }[];
}

/** The calls of `fw`'s tool object at `key`: the invocations of `<service>Tool.nap`. */
const callsOf = (fw: Framework, key: string) => invocations(`${fw.service}Tool`, key, 'nap');

/** Wait until the tool's call at `key` is running. */
const calling = (fw: Framework, key: string) =>
  until(`the tool's call ${fw.service}Tool/${key}/nap to run`, 10_000, async () =>
    (await callsOf(fw, key)).find((c) => c.status === 'running'),
  );

/** Wait until `fw`'s process reports a request (or the work, `work`) of `key` out, and not ended. */
const out = (fw: Framework, key: string, work = false) =>
  until(`${work ? "the tool's work" : 'a model request'} of ${key} under way`, 20_000, async () =>
    (work ? workOf : requestsOf)(await asked(fw, key)).find((a) => a.how === undefined),
  );

/** The statuses Restate shows for `id` until `stop` resolves, sampled. */
async function statuses(id: string, stop: Promise<unknown>) {
  const seen = new Set<string>();
  const state = { stopped: false };
  void stop.finally(() => (state.stopped = true));
  while (!state.stopped) {
    const row = await invocation(id).catch(() => undefined);
    if (row) seen.add(row.status);
    await sleep(150);
  }
  return seen;
}

/** The suspensions Restate recorded of `id`. */
const suspensionsOf = async (id: string) => (await suspensions(ADMIN)).filter((s) => s.id === id);

// --- Checks

/** A check of `fw` (of none: of the run); `label` is `[ids] name`, written as one literal (turn-support.ts `check`). */
const checkOf = (fw: Framework | undefined, label: string, body: () => Promise<void>) =>
  check(fw ? labelled(fw.name, label) : label, body);

const byName = <T>(fw: Framework, of: Record<Framework['name'], T>) => of[fw.name];

/**
 * The history after a cancelled turn (check 10): the cancelled message, no
 * answer to it, then the next message and its answer, last. The fake writes no
 * partial reply in OpenCode's case (its response comes whole), so none is
 * expected; LangGraph answers a tool call the turn left open (T-26).
 */
async function cancelledHistory(fw: Framework, key: string, cancelled: string, next: string, openCall: boolean) {
  const label = byName(fw, {
    pi: "[C-1, C-10, A-19] the history holds the cancelled message with no answer, then the next turn's",
    LangGraph: "[C-2, C-10, T-26] the history holds the cancelled message with no answer, then the next turn's",
    OpenCode: "[C-3, C-10, A-27, A-29] the history holds the cancelled message with no answer, then the next turn's",
  });
  await checkOf(fw, label.replace('] ', `] ${key}: `), async () => {
    const all = await history(fw, key);
    const said = all.filter((m) => m.role === 'user' || m.role === 'assistant');
    const shown = JSON.stringify(said.map((m) => `${m.role}: ${m.text.slice(0, 30)}`));
    const i = said.findIndex((m) => m.role === 'user' && m.text.includes(cancelled));
    const j = said.findIndex((m) => m.role === 'user' && m.text.includes(next));
    assert.ok(i >= 0 && j > i, `the cancelled message, then the next: ${shown}`);
    assert.ok(
      !said.slice(i + 1, j).some((m) => m.role === 'assistant' && /Answered/.test(m.text)),
      `no answer to the cancelled message: ${shown}`,
    );
    assert.ok(said.length - 1 > j && said.at(-1)!.text.startsWith('Answered'), `the next turn's answer last: ${shown}`);
    if (fw.name === 'LangGraph' && openCall) {
      const a = all.findIndex((m) => m.role === 'user' && m.text.includes(cancelled));
      const b = all.findIndex((m) => m.role === 'user' && m.text.includes(next));
      assert.ok(
        all.slice(a + 1, b).some((m) => m.role === 'tool' && m.text === CUT_OFF),
        `the open tool call answered as cut off before the next message: ${JSON.stringify(all)}`,
      );
    }
  });
}

/** The next message after a cancelled turn: one model request, holding both user messages (C-10). */
async function nextMessage(fw: Framework, key: string, text: string) {
  const reply = await (await send(fw, key, { text, seconds: SHORT })).reply;
  answerOf(reply, 'the next message');
  const requests = requestsOf(await asked(fw, key)).filter((a) => a.text.includes(text));
  assert.equal(requests.length, 1, `one request for the next message: ${brief(requests)}`);
  assert.equal(requests[0]!.users, 2, `the request holds both user messages: ${brief(requests)}`);
}

// 1.
async function keptAlive(fw: Framework) {
  await checkOf(
    fw,
    '[U-7, S-3, S-8, S-9, A-4, A-35] a model request longer than the inactivity timeout is answered by the first attempt (counted by its ctx.request.id), asked once',
    async () => {
      const sent = await send(fw, 'c1', { text: 'Hello c1', seconds: LONG });
      answerOf(await sent.reply, 'the turn');
      const requests = requestsOf(await asked(fw, 'c1'));
      assert.equal(requests.length, 1, `asked once: ${brief(requests)}`);
      assert.equal(requests[0]!.how, 'answered');
      assert.equal(await attempts(fw, sent.id), 1, 'attempts');
    },
  );
}

// 2.
async function notKeptAlive(fw: Framework) {
  await checkOf(
    fw,
    '[S-10, S-11, T-13, A-4] without the keep-alive (NO_KEEPALIVE), the same request is cut off and made again',
    async () => {
      const sent = await send(fw, 'c2', { text: 'Hello c2', seconds: LONG, keepAlive: false });
      // pi waits its retry delay (2 s) before it asks again.
      const requests = await until('the request made a second time', 4 * INACTIVITY + 10_000, async () => {
        const r = requestsOf(await asked(fw, 'c2')).filter((a) => a.text === 'Hello c2');
        return r.length >= 2 && r;
      });
      assert.ok(requests.length >= 2);
      assert.ok((await attempts(fw, sent.id)) >= 2, 'a second attempt');
      assert.ok(!sent.settled(), 'not answered meanwhile');
      // It would never be answered: each attempt is cut off. End it.
      await admin(sent.id, 'cancel');
      await ended(sent.id, 30_000, 'the cancelled invocation to end');
    },
  );
}

// 3.
async function toolWorks(fw: Framework) {
  await checkOf(
    fw,
    "[U-7, S-8] a tool's own work longer than the inactivity timeout runs once, in one attempt",
    async () => {
      const sent = await send(fw, 'c3', { text: 'First c3', seconds: SHORT, workSeconds: LONG });
      answerOf(await sent.reply, 'the turn');
      const records = await asked(fw, 'c3');
      assert.deepEqual(
        workOf(records).map((w) => w.how),
        ['answered'],
        `the work once: ${brief(records)}`,
      );
      assert.equal(
        requestsOf(records).length,
        2,
        `the model asked for the reply that calls the tool, and after it: ${brief(records)}`,
      );
      assert.equal(await attempts(fw, sent.id), 1, 'attempts');
    },
  );
}

// 4.
async function toolCalls(fw: Framework) {
  await checkOf(
    fw,
    "[U-7, S-27] a tool's call outlasting the inactivity timeout, not in ctx.suspendable: running meanwhile, one call, one attempt",
    async () => {
      const sent = await send(fw, 'c4', { text: 'First c4', seconds: SHORT, toolSeconds: LONG });
      await calling(fw, 'c4');
      const seen = await statuses(sent.id, sent.reply);
      answerOf(await sent.reply, 'the turn');
      assert.ok(!seen.has('suspended') && seen.has('running'), `statuses while it called: ${[...seen].join(', ')}`);
      assert.deepEqual(await suspensionsOf(sent.id), [], 'no suspension');
      assert.equal(await attempts(fw, sent.id), 1, 'attempts');
      assert.equal((await callsOf(fw, 'c4')).length, 1, 'calls');
      const records = await asked(fw, 'c4');
      assert.equal(
        requestsOf(records).filter((a) => a.text === 'First c4').length,
        1,
        `not asked again for the reply that called the tool: ${brief(records)}`,
      );
    },
  );
}

// 5.
async function toolSuspends(fw: Framework) {
  const label = byName(fw, {
    pi: "[U-1, U-2, U-3, S-25, S-28, A-5, A-6] a tool's call in ctx.suspendable: suspended meanwhile, resumed when it answers, one call, the model not asked again",
    LangGraph:
      "[U-2, U-4, U-5, S-25, S-28, A-5, A-6] a tool's call in ctx.suspendable: suspended meanwhile, resumed when it answers, one call, the model not asked again",
    OpenCode:
      "[U-6, S-27] a tool's call in ctx.suspendable: still running meanwhile (the turn's scope open), one call, one attempt",
  });
  await checkOf(fw, label, async () => {
    const sent = await send(fw, 'c5', { text: 'First c5', seconds: SHORT, toolSeconds: LONG, suspends: true });
    await calling(fw, 'c5');
    if (fw.suspends) {
      await until('the turn suspended', LONG * 1000, async () => (await invocation(sent.id))?.status === 'suspended');
      const [call] = await callsOf(fw, 'c5');
      assert.equal(call?.status, 'running', 'suspended while the call runs');
      answerOf(await sent.reply, 'the turn');
      const suspended = await suspensionsOf(sent.id);
      assert.ok(
        suspended.length > 0 && suspended.every((s) => !s.onCancellationAlone),
        `a suspension on the call: ${JSON.stringify(suspended)}`,
      );
      assert.ok((await attempts(fw, sent.id)) >= 2, 'resumed by a new attempt');
    } else {
      const seen = await statuses(sent.id, sent.reply);
      answerOf(await sent.reply, 'the turn');
      assert.ok(!seen.has('suspended'), `statuses while it called: ${[...seen].join(', ')}`);
      assert.deepEqual(await suspensionsOf(sent.id), [], 'no suspension');
      assert.equal(await attempts(fw, sent.id), 1, 'attempts');
    }
    assert.equal((await callsOf(fw, 'c5')).length, 1, 'one invocation of the callee');
    const records = await asked(fw, 'c5');
    assert.equal(
      requestsOf(records).filter((a) => a.text === 'First c5').length,
      1,
      `not asked again for the reply that called the tool: ${brief(records)}`,
    );
  });
}

/** Cancel `sent` and wait for its end: it must end `[409] Cancelled` within PROMPT. */
async function cancelPromptly(sent: Sent) {
  const at = Date.now();
  await admin(sent.id, 'cancel');
  const row = await ended(sent.id, CUT * 1000, 'the cancelled turn to end');
  const took = Date.now() - at;
  assert.ok(cancelledFailure(row), `ended cancelled: ${row.completion_result} ${row.completion_failure}`);
  assert.ok(took < PROMPT, `ended ${took} ms after the cancellation`);
  assert.equal((await sent.reply).status, 409, 'the reply');
}

// 6. and 10.
async function cancelledInRequest(fw: Framework) {
  const label = byName(fw, {
    pi: '[C-1, S-22, C-10, A-7, A-41] cancelled during a model request: ends cancelled at once, the request aborted; the next message is one request holding both',
    LangGraph:
      '[C-2, S-22, C-10, A-7, A-23] cancelled during a model request: ends cancelled at once, the request aborted; the next message is one request holding both',
    OpenCode:
      '[C-3, S-22, C-10, A-7, A-31, T-36] cancelled during a model request: ends cancelled at once, the request aborted; the next message is one request holding both',
  });
  await checkOf(fw, label, async () => {
    const sent = await send(fw, 'c6', { text: 'First c6', seconds: CUT });
    await out(fw, 'c6');
    await cancelPromptly(sent);
    const request = await until('the request to end', PROMPT, async () =>
      requestsOf(await asked(fw, 'c6')).find((a) => a.text === 'First c6' && a.how !== undefined),
    );
    assert.equal(request.how, 'aborted', 'the request');
    await nextMessage(fw, 'c6', 'Second c6');
  });
  await cancelledHistory(fw, 'c6', 'First c6', 'Second c6', false);
}

// 7. and 10.
async function cancelledInCall(fw: Framework) {
  await checkOf(
    fw,
    "[C-6, S-18, S-23, A-8] cancelled during a tool's call: ends cancelled at once, the callee cancelled, no request answered after; the next message is one request",
    async () => {
      const sent = await send(fw, 'c7', { text: 'First c7', seconds: SHORT, toolSeconds: CUT });
      const call = await calling(fw, 'c7');
      await cancelPromptly(sent);
      const callee = await ended(call.id, 10_000, 'the callee to end');
      assert.ok(
        cancelledFailure(callee),
        `the callee ended cancelled: ${callee.completion_result} ${callee.completion_failure}`,
      );
      await nextMessage(fw, 'c7', 'Second c7');
      const answered = requestsOf(await asked(fw, 'c7')).filter(
        (a) => a.how === 'answered' && !a.text.includes('Second c7'),
      );
      assert.deepEqual(
        answered.map((a) => a.text),
        ['First c7'],
        `answered before the next message: ${brief(answered)}`,
      );
    },
  );
  await cancelledHistory(fw, 'c7', 'First c7', 'Second c7', true);
}

// 8. and 10.
async function cancelledInWork(fw: Framework) {
  const label = byName(fw, {
    pi: "[C-4, S-15, A-20] cancelled during a tool's own work: the work stopped, ends cancelled at once",
    LangGraph: "[C-5, A-23] cancelled during a tool's own work: the work stopped, ends cancelled at once",
    OpenCode: "[C-5] cancelled during a tool's own work: the work stopped, ends cancelled at once",
  });
  await checkOf(fw, label, async () => {
    const sent = await send(fw, 'c8', { text: 'First c8', seconds: SHORT, workSeconds: CUT });
    await out(fw, 'c8', true);
    await cancelPromptly(sent);
    const work = await until("the work's end", PROMPT, async () =>
      workOf(await asked(fw, 'c8')).find((w) => w.how !== undefined),
    );
    assert.equal(work.how, 'aborted', 'the work');
    answerOf(await (await send(fw, 'c8', { text: 'Second c8', seconds: SHORT })).reply, 'the next message');
  });
  await cancelledHistory(fw, 'c8', 'First c8', 'Second c8', true);
}

// 9. and 10.
async function cancelledSuspended(fw: Framework) {
  await checkOf(
    fw,
    "[C-7, S-21, S-24, A-6] cancelled while suspended on a tool's call: ends cancelled; the callee runs on to its end (a known limit)",
    async () => {
      const sent = await send(fw, 'c9', { text: 'First c9', seconds: SHORT, toolSeconds: LONG, suspends: true });
      const call = await calling(fw, 'c9');
      await until('the turn suspended', LONG * 1000, async () => (await invocation(sent.id))?.status === 'suspended');
      await cancelPromptly(sent);
      const callee = await ended(call.id, LONG * 1000 + 10_000, 'the callee to end');
      assert.equal(callee.completion_result, 'success', `the callee ran to its end: ${callee.completion_failure}`);
      answerOf(await (await send(fw, 'c9', { text: 'Second c9', seconds: SHORT })).reply, 'the next message');
    },
  );
  await cancelledHistory(fw, 'c9', 'First c9', 'Second c9', true);
}

/** The retry found the turn's message and did not store it again (T-2): the history holds it once. */
async function storedOnce(fw: Framework, key: string, text: string) {
  const all = await history(fw, key);
  const stored = all.filter((m) => m.role === 'user' && m.text === text);
  assert.equal(
    stored.length,
    1,
    `the message stored once: ${JSON.stringify(all.map((m) => `${m.role}: ${m.text.slice(0, 30)}`))}`,
  );
}

// 11.
async function restateKilled() {
  const sent = new Map<Framework, Sent>();
  let setup: Error | undefined;
  try {
    for (const fw of frameworks) sent.set(fw, await send(fw, 'c11', { text: 'Hello c11', seconds: LONG }));
    await Promise.all(frameworks.map((fw) => out(fw, 'c11')));
    await restartServer();
  } catch (e) {
    setup = e as Error;
  }
  await Promise.all(
    frameworks.map((fw) =>
      checkOf(
        fw,
        byName(fw, {
          pi: '[T-2, T-12, T-13, A-2] Restate killed during a model request and started again: the retry asks once more, and answers; its message stored once',
          LangGraph:
            '[T-2, T-21, T-22, A-2] Restate killed during a model request and started again: the retry asks once more, and answers; its message stored once',
          OpenCode:
            '[T-2, T-28, T-32, A-2] Restate killed during a model request and started again: the retry asks once more, and answers; its message stored once',
        }),
        async () => {
          if (setup) throw setup;
          const { id } = sent.get(fw)!;
          const row = await ended(id, 60_000, 'the turn to complete after the restart');
          assert.equal(row.completion_result, 'success', `answered: ${row.completion_failure}`);
          const requests = requestsOf(await asked(fw, 'c11'));
          assert.equal(requests.length, 2, `the request cut off, and one more: ${brief(requests)}`);
          assert.equal(requests[1]!.how, 'answered');
          if (fw.name === 'OpenCode') assert.match(requests[1]!.text, CONTINUE, 'asked to continue');
          await storedOnce(fw, 'c11', 'Hello c11');
        },
      ),
    ),
  );
}

// 12.
async function killedInRequest(fw: Framework) {
  await checkOf(
    fw,
    byName(fw, {
      pi: '[T-2, T-12, T-13] the service killed during a model request and started again: the request is made again once, the turn answered, its message stored once',
      LangGraph:
        '[T-2, T-21, T-22] the service killed during a model request and started again: the request is made again once, the turn answered, its message stored once',
      OpenCode:
        '[T-2, T-28, T-29, T-32] the service killed during a model request and started again: the request is made again once, the turn answered, its message stored once',
    }),
    async () => {
      const sent = await send(fw, 'c12', { text: 'Hello c12', seconds: LONG });
      await out(fw, 'c12');
      await restartService(fw);
      answerOf(await sent.reply, 'the turn');
      const requests = requestsOf(await asked(fw, 'c12'));
      assert.equal(requests.length, 1, `made again once (the new process's record): ${brief(requests)}`);
      assert.equal(requests[0]!.how, 'answered');
      await storedOnce(fw, 'c12', 'Hello c12');
    },
  );
}

// 13.
async function killedInCall(fw: Framework) {
  const label = byName(fw, {
    pi: "[T-14, U-3, A-9, A-16, A-32] the service killed during a tool's call and started again: the turn answered; the callee invoked once (the same idempotency key)",
    LangGraph:
      "[T-23, A-9, A-22, A-32] the service killed during a tool's call and started again: the turn answered; the callee invoked once (the same idempotency key)",
    OpenCode:
      "[T-32, A-28] the service killed during a tool's call and started again: the turn answered; the model calls again under a new id, so the callee is invoked twice",
  });
  await checkOf(fw, label, async () => {
    const sent = await send(fw, 'c13', { text: 'First c13', seconds: SHORT, toolSeconds: LONG });
    await calling(fw, 'c13');
    await restartService(fw);
    answerOf(await sent.reply, 'the turn');
    const calls = await callsOf(fw, 'c13');
    assert.equal(calls.length, fw.name === 'OpenCode' ? 2 : 1, `invocations of the callee: ${JSON.stringify(calls)}`);
  });
}

// 14.
async function killedInWork(fw: Framework) {
  await checkOf(
    fw,
    byName(fw, {
      pi: "[T-14] the service killed during a tool's own work and started again: the work runs again, the turn answered",
      LangGraph:
        "[T-23] the service killed during a tool's own work and started again: the work runs again, the turn answered",
      OpenCode:
        "[T-32] the service killed during a tool's own work and started again: the work runs again, the turn answered",
    }),
    async () => {
      const sent = await send(fw, 'c14', { text: 'First c14', seconds: SHORT, workSeconds: LONG });
      await out(fw, 'c14', true);
      await restartService(fw);
      answerOf(await sent.reply, 'the turn');
      const records = await asked(fw, 'c14');
      assert.deepEqual(
        workOf(records).map((w) => w.how),
        ['answered'],
        `the work again (the new process's record): ${brief(records)}`,
      );
    },
  );
}

// 15.
async function queued(fw: Framework) {
  await checkOf(
    fw,
    '[T-8, S-4, A-1, A-37] a second message sent while a turn runs is answered after it; the history holds both turns in order',
    async () => {
      const first = await send(fw, 'c15', { text: 'One c15', seconds: 1 });
      await out(fw, 'c15');
      const second = await send(fw, 'c15', { text: 'Two c15', seconds: SHORT });
      const one = answerOf(await first.reply, 'the first');
      const two = answerOf(await second.reply, 'the second');
      const requests = requestsOf(await asked(fw, 'c15'));
      const [a, b] = [
        requests.find((r) => r.text.includes('One c15')),
        requests.find((r) => r.text.includes('Two c15')),
      ];
      assert.ok(
        a?.ended !== undefined && b !== undefined && a.ended <= b.began,
        `the second asked after the first ended: ${brief(requests)}`,
      );
      const said = (await history(fw, 'c15'))
        .filter((m) => (m.role === 'user' || m.role === 'assistant') && m.text !== '')
        .map((m) => `${m.role}: ${m.text}`);
      assert.deepEqual(said, ['user: One c15', `assistant: ${one}`, 'user: Two c15', `assistant: ${two}`]);
    },
  );
}

// 16.
async function readWhileRunning(fw: Framework) {
  const view = fw.name === 'LangGraph';
  await checkOf(
    fw,
    view
      ? "[S-4, T-7, T-25] a history read while a turn runs answers at once (a view), without the running turn's answer"
      : '[S-4, T-7, T-6] a history read while a turn runs answers after the turn (a handler), with its answer',
    async () => {
      const sent = await send(fw, 'c16', { text: 'Hello c16', seconds: LONG });
      await out(fw, 'c16');
      const read = await history(fw, 'c16', LONG * 1000 + 60_000);
      const done = sent.settled();
      const answer = answerOf(await sent.reply, 'the turn');
      const answered = read.some((m) => m.text === answer);
      if (view) {
        assert.ok(!done && !answered, `read before the turn ended: ${JSON.stringify(read)}`);
      } else {
        assert.ok(done && answered, `read after the turn, with its answer: ${JSON.stringify(read)}`);
      }
    },
  );
}

// 17.
async function leftTurn(fw: Framework) {
  const label = byName(fw, {
    pi: '[T-16, A-17] a turn left by an invocation killed mid-call, then a new message: the left run is aborted, the new message answered in one request',
    LangGraph:
      '[T-26, A-22] a turn left by an invocation killed mid-call, then a new message: the open tool call answered ahead of it',
    OpenCode:
      '[T-28, T-34, A-28] a turn left by an invocation killed mid-call, then a new message: the left turn resumed, its continue message (role `synthetic`) before the new one, which is answered last',
  });
  /** What OpenCode's model was asked, and the session, for the second OpenCode check. */
  let resumed: { requests: Asked[]; said: { role: string; text: string }[] } | undefined;
  await checkOf(fw, label, async () => {
    const turn = { seconds: SHORT, toolSeconds: 3 };
    const left = await send(fw, 'c17', { text: 'First c17', ...turn });
    await calling(fw, 'c17');
    await admin(left.id, 'kill');
    await ended(left.id, 10_000, 'the killed invocation to end');
    const answer = answerOf(await (await send(fw, 'c17', { text: 'Second c17', ...turn })).reply, 'the new message');
    const requests = requestsOf(await asked(fw, 'c17'));
    const answered = requests.filter((r) => r.how === 'answered');
    const said = (await history(fw, 'c17')).filter((m) => m.text !== '');
    const shown = JSON.stringify(said.map((m) => `${m.role}: ${m.text.slice(0, 40)}`));
    const i = said.findIndex((m) => m.role === 'user' && m.text === 'First c17');
    const j = said.findIndex((m) => m.role === 'user' && m.text === 'Second c17');
    assert.ok(
      i >= 0 && j > i && said.at(-1)?.text === answer,
      `the left message, the new one, its answer last: ${shown}`,
    );
    if (fw.name === 'OpenCode') {
      resumed = { requests, said };
      assert.ok(
        said.slice(i + 1, j).some((m) => m.role === 'synthetic' && CONTINUE.test(m.text)),
        `the left turn asked to continue (role synthetic) before the new message: ${shown}`,
      );
    } else {
      assert.deepEqual(
        answered.map((r) => r.text),
        ['First c17', 'Second c17'],
        `the left run not asked again: ${brief(requests)}`,
      );
      assert.equal(answered[1]!.users, 2, 'the new request holds both user messages');
      if (fw.name === 'LangGraph') {
        assert.ok(
          said.slice(i + 1, j).some((m) => m.role === 'tool' && m.text === CUT_OFF),
          `the open call answered: ${shown}`,
        );
      }
    }
  });
  if (fw.name !== 'OpenCode') return;
  await checkOf(
    fw,
    "[T-34, A-30] c17: the new message joins the resumed turn's next model request: one request holds the left message, the continue message and the new one, and is answered once",
    async () => {
      assert.ok(resumed, 'the check before did not get this far');
      const { requests, said } = resumed;
      const shown = JSON.stringify(said.map((m) => `${m.role}: ${m.text.slice(0, 40)}`));
      assert.ok(
        !requests.some((r) => CONTINUE.test(r.text)),
        `no model request for the resumed turn alone (its last message the continue): ${brief(requests)}`,
      );
      const answered = requests.filter((r) => r.how === 'answered');
      assert.deepEqual(
        answered.map((r) => r.text),
        ['First c17', 'Second c17'],
        `the left turn's request, then one for the resumed turn and the new message: ${brief(requests)}`,
      );
      assert.equal(
        answered[1]!.users,
        3,
        `that request holds the left message, the continue and the new one: ${brief(requests)}`,
      );
      const k = said.findIndex((m) => CONTINUE.test(m.text));
      const j = said.findIndex((m) => m.role === 'user' && m.text === 'Second c17');
      assert.ok(
        k >= 0 && j > k && said.slice(k + 1, -1).every((m) => m.role !== 'assistant'),
        `one answer, last, after the new message: no reply of the resumed turn's own: ${shown}`,
      );
    },
  );
}

// 18.
async function modelFails(fw: Framework) {
  if (fw.name === 'LangGraph') {
    await checkOf(
      fw,
      '[T-24, A-3] a model request that fails: the invocation is retried by Restate (then cancelled, to end clean)',
      async () => {
        const sent = await send(fw, 'c18', { text: 'Hello c18', seconds: SHORT, fails: true });
        await until('a third attempt', 30_000, async () => (await attempts(fw, sent.id)) >= 3);
        const row = await invocation(sent.id);
        assert.notEqual(row?.status, 'completed', 'not ended');
        await admin(sent.id, 'cancel');
        const end = await ended(sent.id, 30_000, 'the cancelled invocation to end');
        assert.ok(cancelledFailure(end), `ended cancelled: ${end.completion_failure}`);
      },
    );
    return;
  }
  await checkOf(
    fw,
    fw.name === 'pi'
      ? '[T-15, T-11] a model request that fails: the turn ends with a terminal error, not retried'
      : '[T-33, T-30, A-29] a model request that fails: the turn ends idle `failed`, a terminal error, not retried',
    async () => {
      const sent = await send(fw, 'c18', { text: 'Hello c18', seconds: SHORT, fails: true });
      const row = await ended(sent.id, 30_000, 'the turn to end');
      assert.equal(row.completion_result, 'failure');
      assert.match(row.completion_failure ?? '', fw.name === 'OpenCode' ? /unanswered: failed/ : /unanswered/);
      assert.equal(await attempts(fw, sent.id), 1, 'attempts');
    },
  );
}

// 19.
/** Seconds: the retry delay of check 19's first attempt, longer than PROMPT. */
const RETRY = (8 * INACTIVITY) / 3000;
async function cancelledBetweenAttempts(fw: Framework) {
  await checkOf(
    fw,
    '[C-8, S-19, S-21, A-13] cancelled while it waits 8 s for a retry: Restate acts on the cancellation once the retry is due, and that attempt starts with it owed: its first database call ends it cancelled, the model never asked',
    async () => {
      const sent = await send(fw, 'c19', { text: 'Hello c19', seconds: SHORT, retryAfter: RETRY });
      // Restate 1.8 shows an invocation that waits for its retry as `ready` (or `backing-off`).
      await until('the invocation waiting for its retry after its first attempt', 20_000, async () => {
        const status = (await invocation(sent.id))?.status;
        const n = await attempts(fw, sent.id);
        if (n === 1 && (status === 'ready' || status === 'backing-off')) return status;
        throw new Error(`${status}, ${n} attempts`);
      });
      const at = Date.now();
      await admin(sent.id, 'cancel');
      const row = await ended(sent.id, RETRY * 1000 + 10_000, 'the cancelled invocation to end');
      const took = Date.now() - at;
      assert.ok(cancelledFailure(row), `ended cancelled: ${row.completion_result} ${row.completion_failure}`);
      // Within PROMPT would be at once; the retry was due at most RETRY after the cancellation.
      assert.ok(took > PROMPT && took < RETRY * 1000 + PROMPT, `ended ${took} ms after the cancellation`);
      assert.equal((await sent.reply).status, 409, 'the reply');
      assert.equal(await attempts(fw, sent.id), 2, 'the attempt the cancellation started');
      const requests = requestsOf(await asked(fw, 'c19'));
      assert.deepEqual(requests, [], `the model never asked: ${brief(requests)}`);
    },
  );
}

// 21.
/** Ms: how long OpenCode is given to store the part of a reply it got, which nothing outside its process shows. */
const STORED = 1000;
async function cancelledMidReply(fw: Framework) {
  await checkOf(
    fw,
    '[C-3, A-27] cancelled while the response streams its reply: ends cancelled at once, the response stopped, and the history keeps the part streamed',
    async () => {
      const sent = await send(fw, 'c21', { text: 'First c21', seconds: CUT, partial: 'Partly said c21' });
      await out(fw, 'c21');
      await sleep(STORED);
      await cancelPromptly(sent);
      const request = await until('the request to end', PROMPT, async () =>
        requestsOf(await asked(fw, 'c21')).find((a) => a.text === 'First c21' && a.how !== undefined),
      );
      assert.equal(request.how, 'aborted', 'the request');
      const all = await history(fw, 'c21');
      const said = all
        .filter((m) => (m.role === 'user' || m.role === 'assistant') && m.text !== '')
        .map((m) => `${m.role}: ${m.text}`);
      assert.deepEqual(said, ['user: First c21', 'assistant: Partly said c21'], JSON.stringify(all));
    },
  );
}

// 20.
async function oneKeyTwoCalls(fw: Framework) {
  await checkOf(
    fw,
    "[A-45, A-9, S-29] two calls through one client with one idempotency key, the second's input another: one invocation of the callee, and the second gets the first's answer",
    async () => {
      const r = await post(`${fw.service}/c20/twice`, null, 30_000);
      assert.equal(r.status, 200, `${r.status} ${r.text}`);
      assert.deepEqual(JSON.parse(r.text), ['Napped 0.2 s', 'Napped 0.2 s'], 'the answers');
      const calls = await callsOf(fw, 'c20');
      assert.equal(calls.length, 1, `invocations of the callee: ${JSON.stringify(calls)}`);
    },
  );
}

/** One framework's checks, one after another; those that kill its process last. */
async function checks(fw: Framework) {
  await keptAlive(fw);
  if (fw.name === 'pi') await notKeptAlive(fw);
  await toolWorks(fw);
  await toolCalls(fw);
  await toolSuspends(fw);
  await cancelledInRequest(fw);
  await cancelledInCall(fw);
  await cancelledInWork(fw);
  if (fw.suspends) await cancelledSuspended(fw);
  await queued(fw);
  await readWhileRunning(fw);
  await leftTurn(fw);
  await modelFails(fw);
  await cancelledBetweenAttempts(fw);
  if (fw.name === 'pi') await oneKeyTwoCalls(fw);
  if (fw.name === 'OpenCode') await cancelledMidReply(fw);
  await killedInRequest(fw);
  await killedInCall(fw);
  await killedInWork(fw);
}

// --- The run

await healthy();
await Promise.all(frameworks.map(startService));
for (const fw of frameworks) {
  const r = await fetch(`${ADMIN}/deployments`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ uri: `http://127.0.0.1:${fw.port}`, force: true }),
    signal: AbortSignal.timeout(30_000),
  });
  if (!r.ok) throw new Error(`registering ${fw.name}: ${r.status} ${await r.text()}`);
}

await restateKilled();
await Promise.all(frameworks.map(checks));
await checkOf(undefined, '[S-11, S-24] Restate suspended no invocation on its cancel signal alone', async () => {
  await assertNoneSuspendedOnCancellationAlone(ADMIN);
});

const took = Math.round((Date.now() - started) / 1000);
console.log(
  outcome.failures.length === 0
    ? `\nall ${outcome.passed} checks passed in ${took} s`
    : `\n${outcome.failures.length} FAILED, ${outcome.passed} passed, in ${took} s (logs in ${dir}):\n  ${outcome.failures.join('\n  ')}`,
);
process.exit(outcome.failures.length === 0 ? 0 : 1);
