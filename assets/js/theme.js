const root = document.documentElement;
const button = document.getElementById('theme');

// The accessible name says which theme a click switches to.
function label() {
  button.title = `Switch to ${root.dataset.theme === 'dark' ? 'light' : 'dark'} theme`;
}

button.addEventListener('click', () => {
  if (root.dataset.theme === 'dark') delete root.dataset.theme;
  else root.dataset.theme = 'dark';
  label();
  try {
    localStorage.setItem('theme', root.dataset.theme ?? 'light');
  } catch {
    // Storage blocked: the choice lasts for this page only.
  }
});

label();
button.hidden = false;
