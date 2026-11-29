// docs/semantics.md and the tests, held together: every id the document
// defines is named by a unit test and by a real-server check, or the
// document's section 8 says why not; no test names an id the document lacks;
// and section 8's table is the one these tags make. With UPDATE_SEMANTICS=1
// the test writes that table into the document instead of comparing it.
//
// A tag is an id in square brackets at the start of a test's title (several,
// as `[S-3][T-1]`) or of a real-server check's label (as `[S-3, T-1]`; `|` and
// `/` also separate ids). The titles are those of packages/sessions/test and
// packages/ai/test; the labels those of packages/e2e/*.ts. Both are read from
// the sources, as string literals that begin with a tag. This file holds none.
import { readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const ROOT = fileURLToPath(new URL('../../../', import.meta.url));
const DOC = join(ROOT, 'docs', 'semantics.md');
const PACKAGES = join(ROOT, 'packages');
const SELF = fileURLToPath(import.meta.url);

/** An id: a prefix and a number. */
const ID = /\b[STCUA]-\d+\b/g;
const PREFIXES = ['S', 'T', 'C', 'U', 'A'];

/** The string literals of a TypeScript source, each as written between its quotes; a template's `${…}` kept whole. */
export function literals(source: string): string[] {
  const out: string[] = [];
  let i = 0;
  /** The last character that is not space or part of a comment, to tell a regular expression from a division. */
  let previous = '';
  const n = source.length;
  /** Skip a template's `${…}` from its `{`, through nested strings, templates and braces; the index after its `}`. */
  const expression = (from: number): number => {
    let depth = 0;
    let j = from;
    while (j < n) {
      const c = source[j]!;
      if (c === '{') depth++;
      else if (c === '}') {
        depth--;
        if (depth === 0) return j + 1;
      } else if (c === "'" || c === '"') j = quoted(j, c) - 1;
      else if (c === '`') j = template(j) - 1;
      j++;
    }
    return j;
  };
  const quoted = (from: number, quote: string): number => {
    let j = from + 1;
    while (j < n && source[j] !== quote) j += source[j] === '\\' ? 2 : 1;
    return j + 1;
  };
  const template = (from: number): number => {
    let j = from + 1;
    while (j < n && source[j] !== '`') {
      if (source[j] === '\\') j += 2;
      else if (source[j] === '$' && source[j + 1] === '{') j = expression(j + 1);
      else j++;
    }
    return j + 1;
  };
  while (i < n) {
    const c = source[i]!;
    const next = source[i + 1];
    if (c === '/' && next === '/') {
      while (i < n && source[i] !== '\n') i++;
    } else if (c === '/' && next === '*') {
      const end = source.indexOf('*/', i + 2);
      i = end < 0 ? n : end + 2;
    } else if (c === "'" || c === '"') {
      const end = quoted(i, c);
      out.push(source.slice(i + 1, end - 1));
      i = end;
      previous = c;
    } else if (c === '`') {
      const end = template(i);
      out.push(source.slice(i + 1, end - 1));
      i = end;
      previous = c;
    } else if (c === '/' && (previous === '' || '(,=:[!&|?{};+-*%<>~^'.includes(previous))) {
      // A regular expression literal: skip it, its classes included.
      let j = i + 1;
      let inClass = false;
      while (j < n && source[j] !== '\n') {
        const d = source[j];
        if (d === '\\') j++;
        else if (d === '[') inClass = true;
        else if (d === ']') inClass = false;
        else if (d === '/' && !inClass) break;
        j++;
      }
      i = j + 1;
      previous = 'x';
    } else {
      if (!/\s/.test(c)) previous = c;
      i++;
    }
  }
  return out;
}

/** A literal that begins with tags (after any `${…}` that holds them): its ids, and the text after them. */
export function tagged(literal: string): { ids: string[]; text: string } | undefined {
  const head = /^\s*((?:\$\{[^}]*\}\s*|\[[STCUA]-\d+(?:\s*[,|/]\s*[STCUA]-\d+)*\]\s*)+)/.exec(literal);
  if (!head || !/\[[STCUA]-\d+/.test(head[1]!)) return undefined;
  const ids = [...new Set(head[1]!.match(ID) ?? [])];
  const text = literal
    .slice(head[0].length)
    .replace(/\$\{[^}]*\}/g, '…')
    .replace(/\s+/g, ' ')
    .trim();
  return { ids, text };
}

/** The `.ts` files under `dir`, recursively, node_modules and directories whose name begins with a dot aside. */
function sources(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
    const path = join(dir, e.name);
    if (e.isDirectory()) return e.name === 'node_modules' || e.name.startsWith('.') ? [] : sources(path);
    return e.name.endsWith('.ts') ? [path] : [];
  });
}

interface Tag {
  /** Where: a path under packages/ for a unit test, a file name of packages/e2e for a check. */
  file: string;
  text: string;
  ids: string[];
}

function tagsIn(files: string[], name: (path: string) => string): Tag[] {
  return files
    .filter((path) => path !== SELF)
    .flatMap((path) =>
      literals(readFileSync(path, 'utf8')).flatMap((literal) => {
        const t = tagged(literal);
        return t ? [{ file: name(path), ...t }] : [];
      }),
    );
}

/** The tags of the unit tests, and of the real-server checks. */
export function collectTags() {
  const unit = tagsIn(
    [...sources(join(PACKAGES, 'sessions', 'test')), ...sources(join(PACKAGES, 'ai', 'test'))],
    (path) => relative(PACKAGES, path),
  );
  const e2e = join(PACKAGES, 'e2e');
  const server = tagsIn(
    readdirSync(e2e)
      .filter((f) => f.endsWith('.ts'))
      .map((f) => join(e2e, f)),
    (path) => relative(e2e, path),
  );
  return { unit, server };
}

/** The ids the document defines (`**S-3.**` at the start of a paragraph), in its order. */
export function definedIds(doc: string): string[] {
  return [...doc.matchAll(/^\*\*([STCUA]-\d+)\.\*\*/gm)].map((m) => m[1]!);
}

type Kind = 'not unit-testable' | 'no real-server check';

/** Section 8's reasons: lines `- S-3, S-4: no real-server check: <reason>`. */
export function reasonsOf(section: string) {
  const reasons = new Map<string, Partial<Record<Kind, string>>>();
  const named: string[] = [];
  for (const m of section.matchAll(
    /^- ([STCUA]-\d+(?:, [STCUA]-\d+)*): (not unit-testable|no real-server check): (.+)$/gm,
  )) {
    for (const id of m[1]!.split(', ')) {
      named.push(id);
      const r = reasons.get(id) ?? {};
      if (r[m[2] as Kind] !== undefined) throw new Error(`${id} has two reasons "${m[2]}"`);
      r[m[2] as Kind] = m[3]!.trim();
      reasons.set(id, r);
    }
  }
  return { reasons, named };
}

const byOrder = (a: string, b: string) => {
  const [pa, na] = [a.split('-')[0]!, Number(a.split('-')[1])];
  const [pb, nb] = [b.split('-')[0]!, Number(b.split('-')[1])];
  return PREFIXES.indexOf(pa) - PREFIXES.indexOf(pb) || na - nb;
};

const cell = (s: string) => s.replace(/\|/g, '\\|');
const entries = (tags: Tag[], id: string) =>
  [...new Set(tags.filter((t) => t.ids.includes(id)).map((t) => `\`${t.file}\` "${t.text}"`))].map(cell).join('; ');

const MARK = '<!-- prettier-ignore -->';
const HEADER = '| Id | Unit tests | Real-server checks | Not unit-testable | No real-server check |';

/** Section 8's table, as the tags and the reasons make it. */
export function tableOf(ids: string[], tags: ReturnType<typeof collectTags>, reasons: ReturnType<typeof reasonsOf>) {
  const rows = ids.toSorted(byOrder).map((id) => {
    const r = reasons.reasons.get(id) ?? {};
    return `| ${id} | ${entries(tags.unit, id)} | ${entries(tags.server, id)} | ${cell(r['not unit-testable'] ?? '')} | ${cell(r['no real-server check'] ?? '')} |`;
  });
  return [MARK, HEADER, '| --- | --- | --- | --- | --- |', ...rows].join('\n');
}

/** The document's section 8, and where in the document its table is. */
function sectionAndTable(doc: string) {
  const start = doc.indexOf('\n## 8.');
  if (start < 0) throw new Error('docs/semantics.md has no section 8');
  const after = doc.indexOf('\n## ', start + 1);
  const end = after < 0 ? doc.length : after;
  const section = doc.slice(start, end);
  const at = doc.indexOf(`${MARK}\n${HEADER}`, start);
  if (at < 0 || at > end) throw new Error(`section 8 has no table that begins "${MARK}" and "${HEADER}"`);
  let stop = doc.indexOf('\n', at + MARK.length + 1);
  while (stop >= 0 && doc[stop + 1] === '|') stop = doc.indexOf('\n', stop + 1);
  return { section, at, stop: stop < 0 ? doc.length : stop };
}

/** Whether a tag of `list` names `id`. */
const has = (list: Tag[], id: string) => list.some((t) => t.ids.includes(id));

describe('docs/semantics.md and its tests', () => {
  const doc = readFileSync(DOC, 'utf8');
  const ids = definedIds(doc);
  const defined = new Set(ids);
  const tags = collectTags();
  const { section, at, stop } = sectionAndTable(doc);
  const reasons = reasonsOf(section);

  it('defines each id once, and cites no id it does not define', () => {
    expect(ids.length).toBeGreaterThan(0);
    expect(ids.filter((id, i) => ids.indexOf(id) !== i)).toEqual([]);
    const cited = [...new Set(doc.match(ID) ?? [])];
    expect(cited.filter((id) => !defined.has(id))).toEqual([]);
  });

  it('every tag of a test title or a check label names an id the document defines', () => {
    const unknown = [...tags.unit, ...tags.server].flatMap((t) =>
      t.ids.filter((id) => !defined.has(id)).map((id) => `${id} in ${t.file} "${t.text}"`),
    );
    expect(unknown).toEqual([]);
  });

  it('every id has a unit test, or section 8 says why it is not unit-testable; and no reason stands beside a test', () => {
    expect(reasons.named.filter((id) => !defined.has(id))).toEqual([]);
    const missing = ids.filter((id) => !has(tags.unit, id) && !reasons.reasons.get(id)?.['not unit-testable']);
    expect(missing, 'ids with no unit test and no "not unit-testable: <reason>"').toEqual([]);
    const stale = ids.filter((id) => has(tags.unit, id) && reasons.reasons.get(id)?.['not unit-testable']);
    expect(stale, 'ids with a unit test and a "not unit-testable" reason').toEqual([]);
  });

  it('every id has a real-server check, or section 8 says why not; and no reason stands beside a check', () => {
    const missing = ids.filter((id) => !has(tags.server, id) && !reasons.reasons.get(id)?.['no real-server check']);
    expect(missing, 'ids with no real-server check and no "no real-server check: <reason>"').toEqual([]);
    const stale = ids.filter((id) => has(tags.server, id) && reasons.reasons.get(id)?.['no real-server check']);
    expect(stale, 'ids with a real-server check and a "no real-server check" reason').toEqual([]);
  });

  it("section 8's table is the one the tags and the reasons make (UPDATE_SEMANTICS=1 writes it)", () => {
    const table = tableOf(ids, tags, reasons);
    const written = doc.slice(at, stop);
    if (process.env.UPDATE_SEMANTICS === '1') {
      if (written !== table) writeFileSync(DOC, doc.slice(0, at) + table + doc.slice(stop));
      return;
    }
    const [want, got] = [table.split('\n'), written.split('\n')];
    const differ = want.flatMap((line, i) => (line === got[i] ? [] : [`want: ${line}\n got: ${got[i] ?? '(none)'}`]));
    if (got.length > want.length) differ.push(...got.slice(want.length).map((line) => `extra: ${line}`));
    expect(differ, 'rows of section 8 that differ from the generated table (UPDATE_SEMANTICS=1 to refresh)').toEqual(
      [],
    );
  });
});

/** `[id]`, built here so that this file holds no tag of its own. */
const tag = (id: string) => `[${id}]`;

describe('the tag reader', () => {
  it('reads tags at the start of literals, in either form, and ignores those of comments and expressions', () => {
    const source = [
      `it('${tag('S-1')}${tag('T-2')} a title', () => {});`,
      `check("[C-1, A-2|U-3] a label", body);`,
      `it(\`\${ids('${tag('S-4')}', '${tag('S-5')}')} templated \${x} title\`, f);`,
      `// it('${tag('S-9')} a comment')`,
      `const r = /['"]/; it('no tag here ${tag('S-8')}');`,
    ].join('\n');
    const found = literals(source).flatMap((l) => {
      const t = tagged(l);
      return t ? [t] : [];
    });
    expect(found).toEqual([
      { ids: ['S-1', 'T-2'], text: 'a title' },
      { ids: ['C-1', 'A-2', 'U-3'], text: 'a label' },
      { ids: ['S-4', 'S-5'], text: 'templated … title' },
    ]);
  });
});
