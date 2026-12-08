// AliasPal popup: temp inbox section. All provider work happens in the
// background worker; this file only renders what it returns.
(() => {
  'use strict';

  const $ = (id) => document.getElementById(id);

  function send(msg) {
    return new Promise((resolve) => {
      chrome.runtime.sendMessage(msg, (r) => {
        if (chrome.runtime.lastError) resolve({ ok: false, error: chrome.runtime.lastError.message });
        else resolve(r || { ok: false, error: 'No response from AliasPal.' });
      });
    });
  }

  // DOM via textContent only, so message content is never parsed as HTML.
  function h(tag, props, ...kids) {
    const el = document.createElement(tag);
    Object.assign(el, props || {});
    el.append(...kids);
    return el;
  }

  const short = (s, n) => (String(s).length > n ? String(s).slice(0, n - 1) + '…' : String(s));

  function ago(ms) {
    if (!ms) return '';
    const m = Math.round((Date.now() - ms) / 60000);
    if (m < 1) return 'just now';
    if (m < 60) return m + ' min ago';
    const hrs = Math.round(m / 60);
    return hrs < 24 ? hrs + ' h ago' : Math.round(hrs / 24) + ' d ago';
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

  let boxes = [];
  let current = null;
  let tabHost = '';
  let pollTimer = 0;
  const rendered = new Map(); // message id -> <li>, so open messages stay open across refreshes

  const currentBox = () => boxes.find((b) => b.address === current) || null;

  /* ---------- boxes ---------- */

  function renderBox() {
    const box = currentBox();
    $('temp-empty').hidden = Boolean(box);
    $('temp-body').hidden = !box;
    $('temp-select').replaceChildren(
      ...boxes.map((b) => h('option', { value: b.address, selected: b.address === current, textContent: b.address + '  ·  ' + b.providerName }))
    );
    $('temp-select').hidden = boxes.length < 2;
    if (!box) {
      $('temp-expiry').hidden = true;
      return;
    }
    $('temp-address').textContent = box.address;
    if (box.expiresAt) {
      const mins = Math.max(0, Math.round((box.expiresAt - Date.now()) / 60000));
      $('temp-expiry').textContent = mins ? 'expires in ' + mins + ' min' : 'expired';
      $('temp-expiry').hidden = false;
    } else {
      $('temp-expiry').textContent = box.providerName;
      $('temp-expiry').hidden = false;
    }
  }

  async function loadBoxes() {
    const r = await send({ type: 'temp-list' });
    boxes = r.ok ? r.boxes : [];
    if (!currentBox()) current = boxes.length ? boxes[0].address : null;
    rendered.clear();
    $('temp-messages').replaceChildren();
    renderBox();
    schedulePoll(0);
  }

  /* ---------- messages ---------- */

  function renderBody(body, r) {
    const codes = r.codes || [];
    const links = (r.links || []).slice(0, 5);
    const parts = [];
    if (codes.length) {
      parts.push(
        h(
          'div',
          { className: 'chips' },
          ...codes.map((c) => {
            const b = h('button', { type: 'button', className: 'ghost strong', textContent: 'Copy code ' + c });
            b.addEventListener('click', () => copy(c, b));
            return b;
          })
        )
      );
    }
    if (links.length) {
      parts.push(
        h(
          'div',
          { className: 'chips' },
          ...links.map((l) => {
            const open = h('button', { type: 'button', className: 'ghost' + (l.important ? ' strong' : ''), textContent: 'Open ↗ ' + short(l.host, 28), title: l.url });
            open.addEventListener('click', () => chrome.tabs.create({ url: l.url }));
            const cp = h('button', { type: 'button', className: 'ghost', textContent: 'Copy link', title: l.url });
            cp.addEventListener('click', () => copy(l.url, cp));
            return h('span', { className: 'chips' }, open, cp);
          })
        )
      );
    }
    parts.push(h('pre', { textContent: short(r.message.text || '(empty message)', 4000) }));
    body.replaceChildren(...parts);
  }

  function messageItem(m) {
    const li = h('li', { className: m.seen ? '' : 'unread' });
    const head = h(
      'button',
      { type: 'button', className: 'msg-head' },
      h('strong', { textContent: short(m.from || '(unknown sender)', 40) }),
      h('small', { textContent: (m.subject || '(no subject)') + (m.date ? ' · ' + ago(m.date) : '') })
    );
    const body = h('div', { className: 'msg-body', hidden: true });
    head.addEventListener('click', async () => {
      if (!body.hidden) {
        body.hidden = true;
        return;
      }
      body.hidden = false;
      if (body.dataset.loaded) return;
      body.textContent = 'Loading…';
      const r = await send({ type: 'temp-read', address: current, id: m.id });
      if (!r.ok) {
        body.textContent = 'Could not load this message: ' + r.error;
        return;
      }
      body.dataset.loaded = '1';
      li.classList.remove('unread');
      renderBody(body, r);
    });
    li.append(head, body);
    return li;
  }

  function renderMessages(msgs) {
    const list = $('temp-messages');
    const ids = new Set(msgs.map((m) => m.id));
    for (const [id, li] of rendered) {
      if (!ids.has(id)) {
        li.remove();
        rendered.delete(id);
      }
    }
    msgs.forEach((m, i) => {
      let li = rendered.get(m.id);
      if (!li) {
        li = messageItem(m);
        rendered.set(m.id, li);
      }
      if (list.children[i] !== li) list.insertBefore(li, list.children[i] || null);
    });
  }

  function setNote(text) {
    $('temp-note').textContent = text || '';
    $('temp-note').hidden = !text;
  }

  async function refresh() {
    const box = currentBox();
    if (!box) return 0;
    renderBox();
    const r = await send({ type: 'temp-messages', address: box.address });
    if (box.address !== current) return 0;
    if (r.ok) {
      renderMessages(r.messages);
      setNote(r.messages.length ? '' : 'No mail yet. New messages appear here automatically.');
      return r.pollMs || 6000;
    }
    setNote(r.expired ? 'This inbox has expired. Create a new one.' : 'Could not check the inbox: ' + r.error);
    return r.expired ? 0 : 15000;
  }

  function schedulePoll(delay) {
    clearTimeout(pollTimer);
    pollTimer = setTimeout(async () => {
      if (document.hidden) return schedulePoll(5000);
      const next = await refresh();
      if (next) schedulePoll(next);
    }, delay);
  }

  /* ---------- actions ---------- */

  $('temp-select').addEventListener('change', (e) => {
    current = e.target.value;
    rendered.clear();
    $('temp-messages').replaceChildren();
    renderBox();
    schedulePoll(0);
  });

  $('temp-copy').addEventListener('click', (e) => {
    const box = currentBox();
    if (box) copy(box.address, e.currentTarget);
  });

  $('temp-refresh').addEventListener('click', () => schedulePoll(0));

  $('temp-new').addEventListener('click', async (e) => {
    const btn = e.currentTarget;
    btn.disabled = true;
    btn.textContent = 'Creating…';
    $('temp-error').hidden = true;
    const r = await send({ type: 'temp-new', host: tabHost });
    btn.disabled = false;
    btn.textContent = 'New temp inbox';
    if (!r.ok) {
      const bits = (r.attempts || []).filter((a) => !a.ok).map((a) => a.provider + ': ' + a.error);
      $('temp-error').textContent = [r.error, bits.length ? '(' + bits.join('; ') + ')' : ''].filter(Boolean).join(' ');
      $('temp-error').hidden = false;
      return;
    }
    current = r.box.address;
    await loadBoxes();
    loadProviders();
  });

  let deleteTimer = 0;
  $('temp-delete').addEventListener('click', async (e) => {
    const btn = e.currentTarget;
    if (btn.dataset.armed !== '1') {
      btn.dataset.armed = '1';
      btn.textContent = 'Click again to confirm';
      deleteTimer = setTimeout(() => {
        btn.dataset.armed = '';
        btn.textContent = 'Delete inbox';
      }, 3000);
      return;
    }
    clearTimeout(deleteTimer);
    btn.dataset.armed = '';
    btn.textContent = 'Delete inbox';
    await send({ type: 'temp-delete', address: current });
    current = null;
    await loadBoxes();
  });

  /* ---------- providers and fallback settings ---------- */

  function providerMeta(p) {
    if (p.coolingDown) return 'paused for a few minutes after errors';
    if (p.lastError) return 'last error: ' + short(p.lastError, 50);
    if (p.lastOkAt) return 'worked ' + ago(p.lastOkAt);
    return p.note || '';
  }

  async function loadProviders() {
    const r = await send({ type: 'temp-status' });
    if (!r.ok) return;
    $('temp-auto').checked = r.settings.autoRotate;
    $('temp-max').value = r.settings.maxAttempts;
    $('provider-list').replaceChildren(
      ...r.providers.map((p, idx) => {
        const cb = h('input', { type: 'checkbox', checked: p.enabled });
        cb.dataset.id = p.id;
        const link = h('a', { href: p.homepage, target: '_blank', rel: 'noopener noreferrer', textContent: p.name });
        const meta = providerMeta(p);
        const num = h('small', { className: 'num', textContent: (idx + 1) + '.' });
        const body = h('span', { className: 'meta' }, link, meta ? h('small', { textContent: p.needsKey && !p.hasKey ? 'needs an API token (below)' : meta }) : '');
        if (p.needsKey) {
          const input = h('input', { type: 'password', placeholder: p.hasKey ? 'Token saved. Paste a new one to replace' : 'Paste API token', autocomplete: 'off', spellcheck: false });
          const save = h('button', { type: 'button', className: 'ghost', textContent: p.hasKey ? 'Update' : 'Save' });
          const note = h('small', { className: 'keynote', hidden: true });
          save.addEventListener('click', async () => {
            const r = await send({ type: 'temp-key-set', id: p.id, key: input.value });
            note.hidden = false;
            note.textContent = r.ok ? 'Saved.' : r.error || 'Could not save.';
            if (r.ok) { input.value = ''; loadProviders(); }
          });
          body.append(h('span', { className: 'keyrow' }, input, save), note);
        }
        return h('li', {}, num, cb, body);
      })
    );
  }

  async function saveProviderSettings() {
    const enabled = {};
    document.querySelectorAll('#provider-list input[type="checkbox"]').forEach((cb) => (enabled[cb.dataset.id] = cb.checked));
    await send({
      type: 'temp-settings-set',
      settings: { enabled, autoRotate: $('temp-auto').checked, maxAttempts: $('temp-max').value },
    });
  }

  $('temp-providers').addEventListener('change', saveProviderSettings);

  /* ---------- init ---------- */

  async function init() {
    try {
      const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
      const url = tab && tab.url ? new URL(tab.url) : null;
      if (url && (url.protocol === 'http:' || url.protocol === 'https:')) tabHost = url.hostname;
    } catch {
      tabHost = '';
    }
    await loadBoxes();
    loadProviders();
  }

  init();
})();
