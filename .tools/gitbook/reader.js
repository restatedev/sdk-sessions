const menu = document.querySelector('.menu');
menu.addEventListener('click', () => {
  menu.setAttribute('aria-expanded', document.body.classList.toggle('nav-open'));
});

const filter = document.getElementById('chapter-filter');
const chapters = [...document.querySelectorAll('.chapter')];
document.querySelector('.chapter.active')?.scrollIntoView({ block: 'nearest' });
filter.addEventListener('input', () => {
  const query = filter.value.trim().toLowerCase();
  for (const link of chapters) {
    link.hidden = !link.textContent.toLowerCase().includes(query);
  }
});

for (const button of document.querySelectorAll('.copy')) {
  button.addEventListener('click', async () => {
    const snippet = button.closest('figure').querySelector('code').textContent.trimEnd();
    try {
      await navigator.clipboard.writeText(snippet);
      button.textContent = 'Copied';
    } catch {
      button.textContent = 'Select text to copy';
    }
    setTimeout(() => {
      button.textContent = 'Copy';
    }, 1400);
  });
}

const dialog = document.getElementById('diagram-dialog');
const canvas = dialog.querySelector('.diagram-canvas');
const diagrams = document.querySelectorAll('.mermaid');

async function renderDiagrams() {
  const mermaid = globalThis.mermaid;
  if (!mermaid || !diagrams.length) return;
  mermaid.initialize({
    startOnLoad: false,
    theme: 'neutral',
    securityLevel: 'strict',
    flowchart: { htmlLabels: false },
  });
  await mermaid.run({ nodes: diagrams });
  for (const node of diagrams) {
    const svg = node.querySelector('svg');
    if (!svg) continue;
    const button = node.closest('figure').querySelector('.expand-diagram');
    button.hidden = false;
    button.addEventListener('click', () => {
      const view = svg.cloneNode(true);
      const { width, height } = svg.viewBox.baseVal;
      view.style.removeProperty('max-width');
      view.setAttribute('width', width);
      view.setAttribute('height', height);
      canvas.replaceChildren(view);
      dialog.showModal();
    });
  }
}

dialog.addEventListener('close', () => canvas.replaceChildren());
renderDiagrams().catch((error) => console.error('Could not render a diagram', error));
