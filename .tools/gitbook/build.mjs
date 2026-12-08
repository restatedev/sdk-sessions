import { copyFile, mkdir, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import highlight from 'highlight.js/lib/core';
import shell from 'highlight.js/lib/languages/bash';
import typescript from 'highlight.js/lib/languages/typescript';
import { Marked, Renderer } from 'marked';

const guide = fileURLToPath(new URL('../../docs/gitbook/', import.meta.url));
const output = fileURLToPath(new URL('./dist/', import.meta.url));
const require = createRequire(import.meta.url);
const assets = path.join(output, 'assets');

const styles = await readFile(new URL('./style.css', import.meta.url), 'utf8');
const codeTheme = await readFile(require.resolve('highlight.js/styles/github-dark.css'), 'utf8');

await rm(output, { recursive: true, force: true });
await mkdir(assets, { recursive: true });
await writeFile(path.join(assets, 'style.css'), styles + '\n' + codeTheme);
await copyFile(new URL('./reader.js', import.meta.url), path.join(assets, 'reader.js'));
const mermaid = require.resolve('@mermaid-js/tiny');
await copyFile(mermaid, path.join(assets, 'mermaid.js'));
await copyFile(path.resolve(mermaid, '../../LICENSE'), path.join(assets, 'mermaid-LICENSE.txt'));
await copyFile(path.resolve(mermaid, '../../THIRD_PARTY_NOTICES'), path.join(assets, 'mermaid-NOTICES.txt'));
await copyFile(
  path.resolve(require.resolve('highlight.js/lib/core'), '../../LICENSE'),
  path.join(assets, 'highlight-LICENSE.txt'),
);

const escape = (text) =>
  String(text).replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;').replaceAll('"', '&quot;');

const slug = (text) =>
  text
    .toLowerCase()
    .replace(/[^\p{L}\p{N}_\s-]/gu, '')
    .trim()
    .replaceAll(' ', '-');

const route = (link) => (/^(https?:|mailto:|\/\/)/i.test(link) ? link : link.replace(/\.md(?=[?#]|$)/, '.html'));

const read = (file) => readFile(path.join(guide, file), 'utf8');
const summary = await read('SUMMARY.md');
const chapters = [];
let group = '';
for (const line of summary.split('\n')) {
  if (line.startsWith('## ')) group = line.slice(3);
  const match = /^[-*+] \[([^\]]+)\]\(([^)]+)\)$/.exec(line);
  if (match) chapters.push({ title: match[1], file: match[2], group });
}
if (!chapters.some(({ file }) => file === 'README.md')) throw new Error('SUMMARY.md must include README.md');

highlight.registerLanguage('ts', typescript);
highlight.registerLanguage('sh', shell);
const labels = { ts: 'TypeScript', sh: 'Shell', text: 'Text' };

function codeBlock({ text, lang }) {
  if (lang === 'mermaid') {
    return [
      '<figure class="diagram">',
      '  <figcaption><button type="button" class="expand-diagram" hidden>View larger</button></figcaption>',
      '  <pre class="mermaid">' + escape(text) + '</pre>',
      '</figure>',
    ].join('\n');
  }
  const code = highlight.getLanguage(lang) ? highlight.highlight(text, { language: lang }).value : escape(text);
  return [
    '<figure class="code">',
    '  <figcaption>' +
      escape(labels[lang] ?? lang ?? 'Text') +
      '<button type="button" class="copy">Copy</button></figcaption>',
    '  <pre><code class="hljs">' + code + '</code></pre>',
    '</figure>',
  ].join('\n');
}

function renderMarkdown(markdown) {
  let title = '';
  const toc = [];
  const renderer = new Renderer();
  renderer.code = codeBlock;
  renderer.heading = function (token) {
    const { depth, text } = token;
    const id = slug(text);
    if (depth === 1) title = text;
    if (depth === 2) toc.push({ id, label: text.replace(/[\x60*_]/g, '') });
    return '<h' + depth + ' id="' + id + '">' + this.parser.parseInline(token.tokens) + '</h' + depth + '>';
  };
  renderer.link = function (token) {
    const href = route(token.href);
    return '<a href="' + escape(href) + '">' + this.parser.parseInline(token.tokens) + '</a>';
  };
  renderer.html = (token) => (token.text.startsWith('<!--') ? '' : escape(token.text));
  const content = new Marked({ renderer }).parse(markdown);
  return { title, toc, content };
}

function navigation(relativeRoot, file) {
  let previousGroup = null;
  let html = '';
  for (const chapter of chapters) {
    if (chapter.group && chapter.group !== previousGroup) {
      html += '<h3>' + escape(chapter.group) + '</h3>';
    }
    previousGroup = chapter.group;
    const active = file === chapter.file;
    const attributes = active ? ' class="chapter active" aria-current="page"' : ' class="chapter"';
    html += '<a' + attributes + ' href="' + relativeRoot + route(chapter.file) + '">' + escape(chapter.title) + '</a>';
  }
  return html;
}

function adjacentChapters(relativeRoot, file) {
  const index = chapters.findIndex((chapter) => chapter.file === file);
  if (index < 0) return '';
  const items = [chapters[index - 1], chapters[index + 1]];
  return (
    '<nav class="pager" aria-label="Adjacent chapters">' +
    items
      .map((item, index) => {
        if (!item) return '<span></span>';
        const label = index ? 'Next' : 'Previous';
        return (
          '<a href="' + relativeRoot + route(item.file) + '"><small>' + label + '</small>' + escape(item.title) + '</a>'
        );
      })
      .join('') +
    '</nav>'
  );
}

function layout({ file, title, toc, content }) {
  const root = path.posix.relative(path.posix.dirname(file), '.') || '.';
  const base = root + '/';
  const diagramScript = content.includes('class="mermaid"')
    ? '<script defer src="' + base + 'assets/mermaid.js"></script>'
    : '';
  const pageToc = toc.map(({ id, label }) => '<a href="#' + id + '">' + escape(label) + '</a>').join('');
  return [
    '<!doctype html>',
    '<html lang="en">',
    '<head>',
    '  <meta charset="utf-8">',
    '  <meta name="viewport" content="width=device-width, initial-scale=1">',
    '  <title>' + escape(title) + ' · Restate SDK Sessions</title>',
    '  <link rel="icon" href="data:,">',
    '  <link rel="stylesheet" href="' + base + 'assets/style.css">',
    '  ' + diagramScript,
    '  <script defer src="' + base + 'assets/reader.js"></script>',
    '</head>',
    '<body>',
    '  <button class="menu" type="button" aria-controls="chapter-sidebar" aria-expanded="false">Chapters</button>',
    '  <aside id="chapter-sidebar">',
    '    <a class="brand" href="' +
      base +
      'README.html"><small>RESTATE TYPESCRIPT SDK</small>Sessions<br>and Agents</a>',
    '    <input id="chapter-filter" type="search" placeholder="Find a chapter…" aria-label="Find a chapter">',
    '    <nav aria-label="Chapters">' + navigation(base, file) + '</nav>',
    '  </aside>',
    '  <main>',
    '    <div class="crumb"><a href="https://github.com/restatedev/sdk-sessions">restatedev/sdk-sessions</a></div>',
    '    <article>' + content + adjacentChapters(base, file) + '</article>',
    '  </main>',
    '  <nav class="toc" aria-label="On this page"' +
      (toc.length ? '' : ' hidden') +
      '><b>On this page</b>' +
      pageToc +
      '</nav>',
    '  <dialog id="diagram-dialog" aria-label="Enlarged diagram">',
    '    <div class="diagram-toolbar"><span>Diagram</span><form method="dialog"><button>Close</button></form></div>',
    '    <div class="diagram-canvas"></div>',
    '  </dialog>',
    '</body>',
    '</html>',
    '',
  ].join('\n');
}

const pages = [...chapters.map(({ file }) => file), 'VALIDATION.md', 'examples/README.md'];
let diagramCount = 0;
for (const file of pages) {
  const page = renderMarkdown(await read(file));
  diagramCount += page.content.match(/class="mermaid"/g)?.length ?? 0;
  const target = path.join(output, route(file));
  await mkdir(path.dirname(target), { recursive: true });
  const html = layout({ file, ...page });
  await writeFile(target, html);
  if (file === 'README.md') await writeFile(path.join(output, 'index.html'), html);
}

const examples = (await readdir(path.join(guide, 'examples'))).filter((file) => file.endsWith('.ts'));
for (const file of examples) {
  await copyFile(path.join(guide, 'examples', file), path.join(output, 'examples', file));
}
console.log(
  'Built ' + pages.length + ' pages, ' + diagramCount + ' diagrams and ' + examples.length + ' example downloads.',
);
