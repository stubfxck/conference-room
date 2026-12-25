(() => {
  const root = document.documentElement;
  const apply = (theme) => {
    root.dataset.theme = theme;
    document.querySelector('meta[name=theme-color]').content = theme === 'light' ? '#f5f4f6' : '#000000';
  };
  let saved = null;
  try { saved = localStorage.getItem('cr:theme'); } catch {}
  apply(saved === 'light' ? 'light' : 'dark');
  addEventListener('click', (e) => {
    if (!e.target.closest?.('.theme')) return;
    const next = root.dataset.theme === 'light' ? 'dark' : 'light';
    apply(next);
    try { localStorage.setItem('cr:theme', next); } catch {}
  });
})();
