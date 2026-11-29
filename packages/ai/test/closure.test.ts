// The package's entries stay apart: it exports exactly the three integrations,
// and walking each one's imports (type-only ones and re-exports included)
// stays inside this package's src/, @restatedev/sessions (and its internal
// entry), Node's own modules, and that framework's packages: no entry loads
// another framework.
import { readFileSync } from 'node:fs';
import { dirname, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const PACKAGE = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const SRC = resolve(PACKAGE, 'src');
const MANIFEST = JSON.parse(readFileSync(resolve(PACKAGE, 'package.json'), 'utf8')) as {
  exports: Record<string, string>;
  publishConfig: { exports: Record<string, unknown> };
};

/** Each entry, and the packages of its framework. */
const FRAMEWORKS: Record<string, RegExp> = {
  pi: /^@earendil-works\//,
  langgraph: /^@langchain\//,
  opencode: /^(@opencode\/|effect(\/|$))/,
};

/** What any entry may import beside its framework's packages. */
const SHARED = /^(node:|@restatedev\/sessions(\/internal)?$)/;

/** The module specifiers of `source`: imports, re-exports and dynamic imports, type-only ones too; not in comments. */
function specifiers(source: string): string[] {
  const code = source.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '');
  const found = code.matchAll(/(?:\bfrom\s*|\bimport\s*\(?\s*)['"]([^'"]+)['"]/g);
  return [...found].map((match) => match[1]!);
}

/** The files of this package that `entry` reaches, and the packages they import. */
function closure(entry: string) {
  const files = new Set<string>([entry]);
  const packages = new Set<string>();
  const queue = [entry];
  for (let file = queue.shift(); file !== undefined; file = queue.shift()) {
    for (const specifier of specifiers(readFileSync(file, 'utf8'))) {
      if (!specifier.startsWith('.')) {
        packages.add(specifier);
        continue;
      }
      const next = resolve(dirname(file), specifier);
      if (files.has(next)) continue;
      files.add(next);
      queue.push(next);
    }
  }
  return { files: [...files].map((f) => relative(PACKAGE, f)), packages: [...packages] };
}

describe("the package's entries", () => {
  it('are exactly the three integrations, published as they are in source', () => {
    const names = Object.keys(FRAMEWORKS).map((name) => `./${name}`);
    expect(Object.keys(MANIFEST.exports).toSorted()).toEqual(names.toSorted());
    expect(Object.keys(MANIFEST.publishConfig.exports).toSorted()).toEqual(names.toSorted());
  });

  it.each(Object.entries(FRAMEWORKS))('%s reaches only src/, sessions and its own framework', (name, framework) => {
    const { files, packages } = closure(resolve(PACKAGE, MANIFEST.exports[`./${name}`]!));
    expect(files.filter((f) => !resolve(PACKAGE, f).startsWith(`${SRC}/`))).toEqual([]);
    expect(packages.filter((p) => !SHARED.test(p) && !framework.test(p))).toEqual([]);
    // It does load its framework: the walk resolves what it follows.
    expect(packages.some((p) => framework.test(p))).toBe(true);
  });

  it('a walk follows re-exports and type-only imports, and leaves out comments', () => {
    expect(
      specifiers(
        "// import x from './a.ts';\nexport { y } from './b.ts';\nimport type { Z } from './c.ts';\n/* from './d.ts' */\nconst e = import('./e.ts');",
      ),
    ).toEqual(['./b.ts', './c.ts', './e.ts']);
  });
});
