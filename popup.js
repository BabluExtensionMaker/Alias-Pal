// AliasPal popup: this site's alias, settings, and alias history.
(() => {
  'use strict';

  const AP = self.AliasPal;
  const $ = (id) => document.getElementById(id);
  const LIST_CAP = 100;

  let settings = AP.normalizeSettings();
  let history = [];
  let tabHost = null;

  /* ---------- small helpers ---------- */

  // Build DOM with textContent only, so stored values are never parsed as HTML.
  function h(tag, props, ...kids) {
    const el = document.createElement(tag);
    Object.assign(el, props || {});
    el.append(...kids);
    return el;
  }

  function flash(button, text, ms = 1400) {
    const original = button.dataset.label || button.textContent;
    button.dataset.label = original;
    button.textContent = text;
    setTimeout(() => (button.textContent = original), ms);
  }

  async function copy(text, button) {
    try {
      await navigator.clipboard.writeText(text);
      flash(button, 'Copied');
    } catch {
      flash(button, 'Failed');
    }
  }

  const fmtDate = (ms) => new Date(ms).toLocaleDateString(undefined, { day: 'numeric', month: 'short', year: 'numeric' });

  async function reload() {
    history = await AP.getHistory();
    renderSite();
    renderList();
  }

  /* ---------- this site ---------- */

  function renderSite() {
    const supported = Boolean(tabHost);
    $('site-unsupported').hidden = supported;
    $('site-body').hidden = !supported;
    $('site-label').hidden = !supported;
    if (!supported) return;

    $('site-label').textContent = tabHost;
    const existing = history.find((e) => e.host === tabHost);
    const configured = AP.isConfigured(settings);

    $('current-alias').textContent = existing ? existing.alias : '-';
    $('copy-current').disabled = !existing;
    $('new-alias').textContent = existing ? 'Generate a new alias' : 'Generate alias';

    if (!configured) {
      $('site-hint').textContent = 'Set your email in Settings below to get started.';
    } else if (existing) {
      $('site-hint').textContent = 'Created ' + fmtDate(existing.created) + '. A new one replaces it for this site going forward.';
    } else {
      $('site-hint').textContent = 'No alias for this site yet.';
    }
  }

  $('copy-current').addEventListener('click', (e) => {
    const text = $('current-alias').textContent;
    if (text && text !== '-') copy(text, e.currentTarget);
  });

  $('new-alias').addEventListener('click', async () => {
    if (!AP.isConfigured(settings)) {
      if (window.apTab) window.apTab('settings');
      $('base').focus();
      return;
    }
    await AP.createAlias(settings, tabHost);
    await reload();
  });

  /* ---------- history ---------- */

  function renderList() {
    const q = $('search').value.trim().toLowerCase();
    const matches = history.filter((e) => !q || e.alias.toLowerCase().includes(q) || e.host.includes(q));
    const shown = matches.slice(0, LIST_CAP);

    $('count').textContent = history.length + (history.length === 1 ? ' alias' : ' aliases');
    $('empty').hidden = matches.length > 0;
    $('empty').textContent = history.length ? 'No matches.' : 'No aliases yet.';
    $('export').disabled = $('clear').disabled = history.length === 0;

    const items = shown.map((e) => {
      const copyBtn = h('button', { type: 'button', className: 'ghost', textContent: 'Copy' });
      copyBtn.addEventListener('click', () => copy(e.alias, copyBtn));

      const delBtn = h('button', { type: 'button', className: 'ghost danger', textContent: '×', title: 'Delete from history' });
      delBtn.setAttribute('aria-label', 'Delete ' + e.alias);
      delBtn.addEventListener('click', async () => {
        await AP.removeAlias(e.alias);
        await reload();
      });

      return h(
        'li',
        {},
        h('div', { className: 'meta' }, h('code', { textContent: e.alias }), h('small', { textContent: e.host + ' · ' + fmtDate(e.created) })),
        copyBtn,
        delBtn
      );
    });

    if (matches.length > LIST_CAP) {
      items.push(h('li', {}, h('small', { textContent: 'Showing the newest ' + LIST_CAP + ' of ' + matches.length + '. Search to narrow down.' })));
    }
    $('list').replaceChildren(...items);
  }

  $('search').addEventListener('input', renderList);

  $('export').addEventListener('click', () => {
    const blob = new Blob([AP.historyToCSV(history)], { type: 'text/csv' });
    const url = URL.createObjectURL(blob);
    const a = h('a', { href: url, download: 'aliaspal-aliases.csv' });
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  });

  let clearTimer = 0;
  $('clear').addEventListener('click', async (e) => {
    const btn = e.currentTarget;
    if (btn.dataset.armed !== '1') {
      btn.dataset.armed = '1';
      btn.textContent = 'Click again to confirm';
      clearTimer = setTimeout(() => {
        btn.dataset.armed = '';
        btn.textContent = 'Clear all';
      }, 3000);
      return;
    }
    clearTimeout(clearTimer);
    btn.dataset.armed = '';
    btn.textContent = 'Clear all';
    await AP.clearHistory();
    await reload();
  });

  /* ---------- settings ---------- */

  const form = $('settings-form');

  function formSettings() {
    return {
      mode: form.elements.mode.value,
      base: $('base').value,
      suffixLen: $('suffix-len').value,
      reuse: $('reuse').checked,
    };
  }

  function syncModeText() {
    const plus = form.elements.mode.value === 'plus';
    $('base-label').textContent = plus ? 'Your email address' : 'Your catch-all domain';
    $('base').placeholder = plus ? 'you@gmail.com' : 'example.com';
  }

  function renderPreview() {
    const s = AP.normalizeSettings(formSettings());
    const sample = AP.validateSettings(s).ok ? s : Object.assign({}, s, { base: s.mode === 'plus' ? 'you@example.com' : 'example.com' });
    $('preview').textContent = AP.buildAlias(sample, 'github');
  }

  function fillForm() {
    form.elements.mode.value = settings.mode;
    $('base').value = settings.base;
    $('suffix-len').value = settings.suffixLen;
    $('reuse').checked = settings.reuse;
    syncModeText();
    renderPreview();
  }

  form.addEventListener('input', renderPreview);

  form.elements.mode.forEach((radio) =>
    radio.addEventListener('change', () => {
      syncModeText();
      // A value typed for one mode is wrong for the other; don't leave it behind.
      if (!AP.validateSettings(formSettings()).ok) $('base').value = '';
      renderPreview();
    })
  );

  form.addEventListener('submit', async (e) => {
    e.preventDefault();
    const err = $('settings-error');
    try {
      settings = await AP.saveSettings(formSettings());
      err.hidden = true;
      fillForm();
      renderSite();
      flash($('save'), 'Saved');
    } catch (ex) {
      err.textContent = ex.message;
      err.hidden = false;
    }
  });

  /* ---------- init ---------- */

  async function init() {
    settings = await AP.getSettings();
    fillForm();
    if (!AP.isConfigured(settings) && window.apTab) window.apTab('settings', false);

    try {
      const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
      const url = tab && tab.url ? new URL(tab.url) : null;
      if (url && (url.protocol === 'http:' || url.protocol === 'https:')) {
        tabHost = AP.normalizeHost(url.hostname);
      }
    } catch {
      tabHost = null;
    }

    await reload();
  }

  init();
})();
