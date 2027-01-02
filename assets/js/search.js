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
  const heading = document.createElement('h2');
  heading.append(a);
  const date = document.createElement('p');
  date.className = 'meta';
  date.textContent = post.date;
  const text = document.createElement('p');
  text.textContent = excerpt(post.text, term);
  li.append(date, heading, text);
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
}
