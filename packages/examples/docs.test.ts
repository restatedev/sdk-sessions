// The pages under docs/ (not docs/internal/), held to the code they show:
//
// - A code block after `<!-- from: path#region -->` is that region of that
//   file, as written between `// #region region` and `// #endregion`, without
//   the region's common indentation (and without the marker lines of regions
//   nested in it). The path is from the repository's root. Example files are
//   read as text, never imported.
// - Every relative link resolves to a file or a directory, and a link with an
//   anchor into a Markdown file names one of its headings, as GitHub makes
//   their anchors.
// - The "Contents" of docs/README.md links every other page, and only pages.
import assert from 'node:assert/strict';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, it } from 'vitest';

const ROOT = fileURLToPath(new URL('../../', import.meta.url));
const DOCS = join(ROOT, 'docs');

/** The Markdown files under `dir`, but those of docs/internal/, a historical record. */
function pages(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) return path === join(DOCS, 'internal') ? [] : pages(path);
    return entry.name.endsWith('.md') ? [path] : [];
  });
}

const FENCE = /^\s*(`{3,}|~{3,})/;

/** The lines of `text` outside fenced code blocks, with their line numbers. */
function prose(text: string): { line: string; at: number }[] {
  const out: { line: string; at: number }[] = [];
  let fence: string | undefined;
  text.split('\n').forEach((line, i) => {
    const open = FENCE.exec(line)?.[1];
    if (fence === undefined && open !== undefined) fence = open;
    else if (fence !== undefined && open !== undefined && open[0] === fence[0] && open.length >= fence.length) {
      fence = undefined;
    } else if (fence === undefined) out.push({ line, at: i + 1 });
  });
  return out;
}

/** A heading's anchor, as GitHub makes it (before duplicates are numbered). */
function slug(heading: string): string {
  return heading
    .replace(/\[([^\]]*)\]\([^)]*\)/g, '$1')
    .replace(/<[^>]*>/g, '')
    .trim()
    .toLowerCase()
    .replace(/[^\p{L}\p{M}\p{N}\p{Pc}\- ]/gu, '')
    .replace(/ /g, '-');
}

/** The anchors of a Markdown file's headings; a repeated heading gets `-1`, `-2`, … */
function anchors(text: string): Set<string> {
  const seen = new Map<string, number>();
  const out = new Set<string>();
  for (const { line } of prose(text)) {
    const heading = /^#{1,6}\s+(.*?)\s*#*\s*$/.exec(line)?.[1];
    if (heading === undefined) continue;
    const base = slug(heading);
    const n = seen.get(base) ?? 0;
    seen.set(base, n + 1);
    out.add(n === 0 ? base : `${base}-${n}`);
  }
  return out;
}

/** Region `name` of `source`, without its common indentation; undefined if it has none. */
function region(source: string, name: string): string | undefined {
  const lines = source.split('\n');
  const start = lines.findIndex((line) => line.trim() === `// #region ${name}`);
  if (start < 0) return undefined;
  const body: string[] = [];
  let depth = 0;
  for (const line of lines.slice(start + 1)) {
    const marker = line.trim();
    if (marker.startsWith('// #region ')) depth++;
    else if (marker === '// #endregion') {
      if (depth === 0) {
        const indent = Math.min(...body.filter((l) => l.trim() !== '').map((l) => l.length - l.trimStart().length));
        return body.map((l) => l.slice(Math.min(indent, l.length))).join('\n');
      }
      depth--;
    } else body.push(line);
  }
  return undefined;
}

const MARKER = /^<!-- from: (\S+?)#([\w-]+) -->$/;

/** Each marker of `text`, with the code block that follows it (blank lines between them allowed). */
function excerpts(text: string): { at: number; path: string; name: string; block: string | undefined }[] {
  const lines = text.split('\n');
  const out: { at: number; path: string; name: string; block: string | undefined }[] = [];
  lines.forEach((line, i) => {
    const marker = MARKER.exec(line.trim());
    if (marker === null) return;
    let j = i + 1;
    while (j < lines.length && lines[j]!.trim() === '') j++;
    const fence = FENCE.exec(lines[j] ?? '')?.[1];
    let block: string | undefined;
    if (fence !== undefined) {
      const end = lines.findIndex((l, k) => k > j && l.trim() === fence);
      if (end > j) block = lines.slice(j + 1, end).join('\n');
    }
    out.push({ at: i + 1, path: marker[1]!, name: marker[2]!, block });
  });
  return out;
}

/** The relative link targets of `text`'s prose (inline links and reference definitions), without inline code. */
function links(text: string): { at: number; target: string }[] {
  const out: { at: number; target: string }[] = [];
  for (const { line, at } of prose(text)) {
    const bare = line.replace(/(`+)[^`]*?\1/g, '');
    for (const match of bare.matchAll(/\]\(\s*<?([^)\s>]+)>?(?:\s+"[^"]*")?\s*\)/g)) {
      const target = match[1]!;
      if (/^[a-z][a-z0-9+.-]*:/i.test(target)) continue;
      out.push({ at, target });
    }
    // A reference-style definition: `[name]: target`.
    const definition = /^\s{0,3}\[[^\]]+\]:\s*<?([^\s>]+)>?/.exec(bare)?.[1];
    if (definition !== undefined && !/^[a-z][a-z0-9+.-]*:/i.test(definition)) out.push({ at, target: definition });
  }
  return out;
}

const PAGES = pages(DOCS).toSorted();
const name = (path: string) => relative(ROOT, path);

/** The pages the "Contents" section of docs/README.md links to, without anchors. */
function contents(): Set<string> {
  const index = join(DOCS, 'README.md');
  const section = /^## Contents\n([\s\S]*?)(?=^## )/m.exec(readFileSync(index, 'utf8'))?.[1] ?? '';
  return new Set(links(section).map(({ target }) => resolve(DOCS, decodeURIComponent(target.split('#')[0]!))));
}

describe('docs', () => {
  it('lists every page in the contents of docs/README.md, and nothing else', () => {
    const listed = contents();
    const others = PAGES.filter((page) => page !== join(DOCS, 'README.md'));
    assert.deepEqual(others.filter((page) => !listed.has(page)).map(name), [], 'pages missing from the contents');
    assert.deepEqual(
      [...listed].filter((page) => !others.includes(page)).map(name),
      [],
      'contents entries that are no page',
    );
  });

  for (const page of PAGES) {
    const text = readFileSync(page, 'utf8');

    it(`${name(page)}: every excerpt is its region`, () => {
      for (const { at, path, name: wanted, block } of excerpts(text)) {
        const where = `${name(page)}:${at} (${path}#${wanted})`;
        assert.ok(block !== undefined, `${where}: no code block follows the marker`);
        const file = join(ROOT, path);
        assert.ok(existsSync(file), `${where}: no such file`);
        const code = region(readFileSync(file, 'utf8'), wanted);
        assert.ok(code !== undefined, `${where}: no such region`);
        assert.equal(block, code, `${where}: the block differs from the region`);
      }
    });

    it(`${name(page)}: every relative link resolves`, () => {
      for (const { at, target } of links(text)) {
        const [path = '', anchor] = target.split('#');
        const file = path === '' ? page : resolve(dirname(page), decodeURIComponent(path));
        const where = `${name(page)}:${at} (${target})`;
        assert.ok(existsSync(file), `${where}: no such file`);
        if (anchor === undefined || anchor === '' || !file.endsWith('.md')) continue;
        assert.ok(anchors(readFileSync(file, 'utf8')).has(anchor), `${where}: no such heading`);
      }
    });
  }
});
