// Tab bar for the popup. The last tab is remembered for the session.
(() => {
  const tabs = [...document.querySelectorAll('#tabs [data-tab]')];
  const panes = [...document.querySelectorAll('[data-pane]')];
  function show(name, remember = true) {
    if (!panes.some((p) => p.dataset.pane === name)) name = 'site';
    for (const t of tabs) t.setAttribute('aria-selected', String(t.dataset.tab === name));
    for (const p of panes) p.hidden = p.dataset.pane !== name;
    if (remember) { try { sessionStorage.setItem('apTab', name); } catch { /* optional */ } }
  }
  tabs.forEach((t, i) => {
    t.addEventListener('click', () => show(t.dataset.tab));
    t.addEventListener('keydown', (e) => {
      const d = e.key === 'ArrowRight' ? 1 : e.key === 'ArrowLeft' ? -1 : 0;
      if (!d) return;
      const n = tabs[(i + d + tabs.length) % tabs.length];
      n.focus();
      show(n.dataset.tab);
    });
  });
  window.apTab = show;
  let last = 'site';
  try { last = sessionStorage.getItem('apTab') || 'site'; } catch { /* optional */ }
  show(last, false);
})();
