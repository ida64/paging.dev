import mermaid from 'https://cdn.jsdelivr.net/npm/mermaid@12.4.0/dist/mermaid.esm.min.mjs';

mermaid.initialize({ startOnLoad: false, theme: 'neutral', fontFamily: 'Verdana, Geneva, sans-serif' });
await mermaid.run({ querySelector: 'pre.mermaid' });
