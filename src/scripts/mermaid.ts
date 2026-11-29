/**
 * Renders ```mermaid code blocks as diagrams. The library is fetched only on
 * pages that contain one, and diagrams are redrawn when the light/dark theme
 * is toggled (the `dark` class on <html>).
 */
export const initMermaid = async (): Promise<void> => {
  const blocks = document.querySelectorAll<HTMLElement>('pre > code.language-mermaid');
  if (blocks.length === 0) return;

  const nodes = [...blocks].map((code) => {
    const div = document.createElement('div');
    div.className = 'mermaid-diagram';
    div.dataset.source = code.textContent ?? '';
    code.parentElement?.replaceWith(div);
    return div;
  });

  const { default: mermaid } = await import('mermaid');
  const render = async (): Promise<void> => {
    const dark = document.documentElement.classList.contains('dark');
    mermaid.initialize({ startOnLoad: false, theme: dark ? 'dark' : 'default' });
    for (const node of nodes) {
      node.removeAttribute('data-processed');
      node.textContent = node.dataset.source ?? '';
    }
    await mermaid.run({ nodes });
  };

  await render();
  new MutationObserver(() => void render()).observe(document.documentElement, {
    attributes: true,
    attributeFilter: ['class'],
  });
};
