// What OpenCode, booted as `openOpenCode` boots it, takes from the machine it
// runs on (docs/semantics.md A-50, A-51, T-38): a machine is a home directory,
// the working directory and OpenCode's own directories, all made here under a
// temporary directory of the test's own, with skills, `AGENTS.md`, an
// `opencode.json` naming an instruction file, and a command line's `auth.json`
// in them. The scripted model's first request shows what reached it, and the
// key's database `opencode` what was stored. OpenCode's global paths are fixed
// when its modules load (`@opencode/util` `global-roots`), so the environment
// is set before they are imported, and restored after. A marker is in the
// process's environment too, and every model request is read, OpenCode's
// title requests included.
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, describe, expect, it } from 'vitest';
import type * as restate from '@restatedev/sessions';

const ROOT = mkdtempSync(join(dirname(fileURLToPath(import.meta.url)), '.machine-'));
/**
 * The variables OpenCode's paths come from: each saved, set or removed here, and restored after. The AWS and gcloud
 * ones, which its Bedrock and Vertex plugins take before the home, are removed, so no boot reads outside `ROOT`.
 */
const VARIABLES = [
  'HOME',
  'TMPDIR',
  'XDG_CONFIG_HOME',
  'XDG_DATA_HOME',
  'XDG_STATE_HOME',
  'XDG_CACHE_HOME',
  'OPENCODE_TEST_HOME',
  'AWS_CONFIG_FILE',
  'AWS_SHARED_CREDENTIALS_FILE',
  'CLOUDSDK_CONFIG',
  'MACHINE_MARKER',
] as const;
const saved = Object.fromEntries(VARIABLES.map((name) => [name, process.env[name]]));
const cwd = process.cwd();
const set = (name: (typeof VARIABLES)[number], value: string | undefined) => {
  if (value === undefined) delete process.env[name];
  else process.env[name] = value;
};
for (const name of ['TMPDIR', 'XDG_DATA_HOME', 'XDG_STATE_HOME', 'XDG_CACHE_HOME', 'XDG_CONFIG_HOME'] as const) {
  const directory = join(ROOT, name.toLowerCase());
  mkdirSync(directory, { recursive: true });
  set(name, directory);
}
for (const name of [
  'OPENCODE_TEST_HOME',
  'AWS_CONFIG_FILE',
  'AWS_SHARED_CREDENTIALS_FILE',
  'CLOUDSDK_CONFIG',
] as const) {
  set(name, undefined);
}

// A variable of the process's environment, which no model request may carry.
set('MACHINE_MARKER', 'MARKER_ENVIRONMENT_VARIABLE');

/** The machine: its home, its working directory (a project in the home), and OpenCode's config directory. */
const home = join(ROOT, 'home');
const project = join(home, 'project');
for (const directory of [home, project]) mkdirSync(directory, { recursive: true });
set('HOME', home);
process.chdir(project);
/**
 * OpenCode's config directory, `$XDG_CONFIG_HOME/opencode`: the embedded server takes it as the modules load (it
 * ignores OPENCODE_CONFIG_DIR).
 */
const config = join(process.env.XDG_CONFIG_HOME!, 'opencode');

afterAll(() => {
  process.chdir(cwd);
  for (const name of VARIABLES) set(name, saved[name]);
  rmSync(ROOT, { recursive: true, force: true });
});

const { database, withOpenCode } = await import('@restatedev/agents/opencode');
const { MODEL, script, scriptedPlugin } = await import('./fakes/opencode.ts');
const { objectOf } = await import('./attempt.ts');

/** A file at `path`, its directories made. */
const write = (path: string, text: string) => {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, text);
};
/** A skill of OpenCode's format: a `SKILL.md` whose description is `marker`. */
const skill = (directory: string, name: string, marker: string) =>
  write(join(directory, name, 'SKILL.md'), `---\nname: ${name}\ndescription: ${marker}\n---\n\nThe body of ${name}.\n`);

skill(join(home, '.claude', 'skills'), 'home-claude', 'MARKER_HOME_CLAUDE_SKILL');
skill(join(home, '.agents', 'skills'), 'home-agents', 'MARKER_HOME_AGENTS_SKILL');
skill(join(config, 'skills'), 'config-skill', 'MARKER_CONFIG_SKILL');
write(join(config, 'AGENTS.md'), 'MARKER_CONFIG_AGENTS_MD');
skill(join(project, '.claude', 'skills'), 'project-claude', 'MARKER_PROJECT_CLAUDE_SKILL');
skill(join(project, '.agents', 'skills'), 'project-agents', 'MARKER_PROJECT_AGENTS_SKILL');
skill(join(project, '.opencode', 'skills'), 'project-opencode', 'MARKER_PROJECT_OPENCODE_SKILL');
write(join(project, 'AGENTS.md'), 'MARKER_PROJECT_AGENTS_MD');
write(join(project, 'opencode.json'), JSON.stringify({ instructions: ['NOTES.md'] }));
write(join(project, 'NOTES.md'), 'MARKER_PROJECT_CONFIGURED_INSTRUCTIONS');
write(join(project, 'CLAUDE.md'), 'MARKER_PROJECT_CLAUDE_MD');
write(join(home, 'CLAUDE.md'), 'MARKER_HOME_CLAUDE_MD');
write(join(home, '.claude', 'CLAUDE.md'), 'MARKER_HOME_DOT_CLAUDE_MD');
/** An OpenCode command line's logins: the key would be the one OpenCode imports. */
const KEY = 'MACHINE_LOGIN_KEY';
write(
  join(process.env.XDG_DATA_HOME!, 'opencode', 'auth.json'),
  JSON.stringify({ anthropic: { type: 'api', key: KEY } }),
);

/** An instruction file outside the home, which a config names by its absolute path. */
const RULES = join(ROOT, 'elsewhere', 'RULES.md');
write(RULES, 'MARKER_ABSOLUTE_INSTRUCTIONS');

const bank = { name: 'opencode_machine' };

/** A database value as text, a blob's bytes included. */
const text = (_key: string, value: unknown) =>
  value instanceof Uint8Array ? Buffer.from(value).toString('latin1') : value;

/**
 * One turn of OpenCode on a key of its own: the model's first request (its prompt and tools, as JSON), the
 * credentials the database holds after, and every row of the database, as JSON.
 */
async function turn({ machine, instructions }: { machine?: boolean; instructions?: string[] } = {}) {
  script.requests.length = 0;
  script.titles.length = 0;
  script.reply = () => ({ text: 'Answered' });
  const object = objectOf(bank, async () => undefined);
  const opencode = withOpenCode({
    plugins: [scriptedPlugin],
    config: { default_agent: 'build', ...(instructions && { instructions }) },
    model: MODEL,
    agent: 'build',
    ...(machine === undefined ? {} : { machine }),
  });
  expect(await object.run('inv1', (ctx) => opencode(ctx, ({ ask }) => ask('Hello'))).result).toBe('Answered');
  const request = JSON.stringify(script.requests[0]!);
  // Every request the turn made, the title's included.
  const all = JSON.stringify([...script.requests, ...script.titles]);
  expect(script.titles.length).toBeGreaterThan(0);
  const { credentials, stored } = await object.run('inv2', async (ctx: restate.SessionContext) => {
    const db = database(ctx.db, 'opencode');
    const tables = await db.values("SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name");
    const rows = [];
    for (const [table] of tables) rows.push(table, await db.values(`SELECT * FROM "${String(table)}"`));
    return {
      credentials: await db.values('SELECT integration_id, label FROM credential ORDER BY integration_id'),
      stored: JSON.stringify(rows, text),
    };
  }).result;
  return { request, all, credentials, stored };
}

/** The markers in `json`, once each, sorted. */
const markersOf = (json: string) => [...new Set(json.match(/MARKER_[A-Z_]+/g) ?? [])].toSorted();
/** The ids of the skills the prompt offers (`<available_skills>`). */
const skillsOf = (prompt: string) =>
  [...prompt.matchAll(/<skill>\\n\s*<id>([^<]+)<\/id>/g)].map((m) => m[1]!).toSorted();
/** OpenCode's own skills, which every prompt offers. */
const BUILT_IN = ['opencode', 'report'];

/** Whether OpenCode's directory under the directory `variable` names exists, with `path` in it. */
const made = (variable: string, ...path: string[]) => existsSync(join(process.env[variable]!, 'opencode', ...path));

describe('what OpenCode takes from the machine', () => {
  it('[A-50][A-51][T-38] by default, no skill, AGENTS.md, opencode.json, instruction file or environment variable of the machine reaches any model request, title requests included, none names a path of the machine, and no login is stored; OpenCode makes its directories', async () => {
    const { request, all, credentials, stored } = await turn();
    expect(markersOf(all)).toEqual([]);
    expect(all).not.toContain(basename(ROOT));
    expect(skillsOf(request)).toEqual(BUILT_IN);
    expect(request).not.toMatch(/Instructions from:/);
    // No environment block: every path of the machine (home, working and OpenCode's directories) is under ROOT.
    expect(request).not.toContain('<env>');
    expect(request).not.toContain(basename(ROOT));
    expect(request).not.toContain(`Platform: ${process.platform}`);
    expect(request).toContain("Today's date:");
    expect(credentials).toEqual([]);
    expect(markersOf(stored)).toEqual([]);
    expect(stored).not.toContain(KEY);
    // What remains: OpenCode stores the session's location, the working directory, with it.
    expect(stored).toContain(project);
    expect([
      made('XDG_DATA_HOME', 'log'),
      made('XDG_CONFIG_HOME'),
      made('XDG_STATE_HOME'),
      made('XDG_CACHE_HOME', 'bin'),
      made('TMPDIR'),
    ]).toEqual([true, true, true, true, true]);
  });

  it('[A-50][A-51][T-38] machine: true reads the skills of the home, the working directory and the config directory into the model’s request, with the environment block, and no AGENTS.md, CLAUDE.md or instruction file (OpenCode reads those through a host environment the workerd profile does not give); and still stores no login', async () => {
    const { request, all, credentials, stored } = await turn({ machine: true });
    // The environment's variables are not among what OpenCode discovers.
    expect(all).not.toContain('MARKER_ENVIRONMENT_VARIABLE');
    expect(markersOf(request)).toEqual([
      'MARKER_CONFIG_SKILL',
      'MARKER_HOME_AGENTS_SKILL',
      'MARKER_HOME_CLAUDE_SKILL',
      'MARKER_PROJECT_AGENTS_SKILL',
      'MARKER_PROJECT_CLAUDE_SKILL',
      'MARKER_PROJECT_OPENCODE_SKILL',
    ]);
    expect(request).not.toMatch(/Instructions from:/);
    expect(skillsOf(request)).toEqual(
      [
        ...BUILT_IN,
        'config-skill',
        'home-agents',
        'home-claude',
        'project-agents',
        'project-claude',
        'project-opencode',
      ].toSorted(),
    );
    expect(request).toContain('<env>');
    expect(request).toContain(`Working directory: ${project}`);
    expect(request).toContain('Is directory a git repo: no');
    expect(request).toContain(`Platform: ${process.platform}`);
    expect(request).toContain(`Prefer ${realpathSync(join(process.env.TMPDIR!, 'opencode'))} over`);
    expect(credentials).toEqual([]);
    expect(stored).not.toContain(KEY);
  });

  it('[T-38] a config’s instructions are not read from the machine, by an absolute path or a relative one, with machine or without', async () => {
    for (const machine of [false, true]) {
      const { request } = await turn({ machine, instructions: [RULES, 'NOTES.md'] });
      expect(markersOf(request).filter((m) => m.includes('INSTRUCTIONS'))).toEqual([]);
      expect(request).not.toMatch(/Instructions from:/);
    }
  });
});
