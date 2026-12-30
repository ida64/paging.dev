const query = (new URLSearchParams(location.search).get('q') ?? '').trim();
const status = document.getElementById('status');
const results = document.getElementById('results');

function excerpt(text, term) {
  const at = Math.max(0, text.toLowerCase().indexOf(term));
  const start = Math.max(0, at - 80);
  return `${start ? '…' : ''}${text.slice(start, at + 160)}…`;
}

function row(post, term) {
  const li = document.createElement('li');
  const a = document.createElement('a');
  a.href = post.url;
  a.textContent = post.title;
  const p = document.createElement('p');
  p.className = 'meta';
  p.textContent = `${post.date} | ${excerpt(post.text, term)}`;
  li.append(a, p);
  return li;
}

if (query) {
  document.querySelector('input[name=q]').value = query;
  const terms = query.toLowerCase().split(/\s+/);
  const response = await fetch(results.dataset.index);
  if (response.ok) {
    const hits = (await response.json()).filter((post) => {
      const haystack = `${post.title} ${post.text}`.toLowerCase();
      return terms.every((term) => haystack.includes(term));
    });
    results.append(...hits.map((post) => row(post, terms[0])));
    status.textContent = `${hits.length} result${hits.length === 1 ? '' : 's'} for "${query}"`;
  } else {
    status.textContent = `Search index failed to load (HTTP ${response.status}).`;
  }
} else {
  status.textContent = 'Type a query in the box below.';
}
