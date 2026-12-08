// AliasPal popup: vault setup/unlock, saved logins, and auto sign-in settings.
// The passphrase is only ever typed here (an extension page), never on a web page.
(() => {
  'use strict';

  const AP = self.AliasPal;
  const $ = (id) => document.getElementById(id);

  function send(msg) {
    return new Promise((resolve) => {
      chrome.runtime.sendMessage(msg, (r) => {
        if (chrome.runtime.lastError) resolve({ ok: false, error: chrome.runtime.lastError.message });
        else resolve(r || { ok: false, error: 'No response from AliasPal.' });
      });
    });
  }

  // DOM via textContent only, so stored values are never parsed as HTML.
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

  const fmtDate = (ms) => new Date(ms).toLocaleDateString(undefined, { day: 'numeric', month: 'short', year: 'numeric' });

  function showError(text) {
    $('vault-error').textContent = text || '';
    $('vault-error').hidden = !text;
  }

  let entries = [];

  /* ---------- state ---------- */

  async function refresh() {
    showError('');
    const s = await send({ type: 'vault-status' });
    const exists = Boolean(s.exists);
    const unlocked = Boolean(s.unlocked);
    $('vault-setup').hidden = exists;
    $('vault-locked').hidden = !exists || unlocked;
    $('vault-open').hidden = !unlocked;
    $('vault-chip').textContent = !exists ? 'not set up' : unlocked ? 'unlocked' : 'locked';
    if (unlocked) await loadEntries();
  }

  async function loadEntries() {
    const r = await send({ type: 'vault-list' });
    if (!r.ok) {
      if (r.locked) return refresh();
      return showError(r.error);
    }
    entries = r.entries;
    renderEntries();
  }

  function renderEntries() {
    const q = $('vault-search').value.trim().toLowerCase();
    const shown = entries.filter((e) => !q || (e.host + ' ' + e.username + ' ' + e.email).toLowerCase().includes(q));
    $('vault-empty').hidden = shown.length > 0;
    $('vault-empty').textContent = entries.length ? 'No matches.' : 'No saved logins yet. They appear here after AliasPal signs you up somewhere.';
    $('vault-list').replaceChildren(
      ...shown.map((e) => {
        const who = e.email || e.username;
        const title = h('strong', { textContent: e.host });
        if (e.pending) title.append(h('span', { className: 'tag', textContent: 'unconfirmed', title: 'AliasPal could not confirm that the site accepted this sign-up' }));
        const copyUser = h('button', { type: 'button', className: 'ghost', textContent: 'User', title: 'Copy the email/username' });
        copyUser.addEventListener('click', async () => {
          try {
            await navigator.clipboard.writeText(who);
            flash(copyUser, 'Copied');
          } catch {
            flash(copyUser, 'Failed');
          }
        });
        const copyPw = h('button', { type: 'button', className: 'ghost', textContent: 'Password', title: 'Copy the password' });
        copyPw.addEventListener('click', async () => {
          const r = await send({ type: 'vault-reveal', id: e.id });
          if (!r.ok) return flash(copyPw, 'Locked');
          try {
            await navigator.clipboard.writeText(r.password);
            flash(copyPw, 'Copied');
          } catch {
            flash(copyPw, 'Failed');
          }
        });
        const del = h('button', { type: 'button', className: 'ghost danger', textContent: '×', title: 'Delete this saved login' });
        del.setAttribute('aria-label', 'Delete saved login for ' + e.host);
        let armed = 0;
        del.addEventListener('click', async () => {
          if (!armed) {
            armed = setTimeout(() => ((armed = 0), (del.textContent = '×')), 3000);
            del.textContent = 'Sure?';
            return;
          }
          clearTimeout(armed);
          await send({ type: 'vault-remove', id: e.id });
          await loadEntries();
        });
        return h('li', {}, h('div', { className: 'meta' }, title, h('small', { textContent: who + ' · ' + fmtDate(e.created) })), copyUser, copyPw, del);
      })
    );
  }

  $('vault-search').addEventListener('input', renderEntries);

  /* ---------- forms ---------- */

  $('vault-setup').addEventListener('submit', async (ev) => {
    ev.preventDefault();
    const a = $('vs-pass').value;
    if (a !== $('vs-pass2').value) return showError('The two passphrases do not match.');
    const btn = ev.submitter || ev.target.querySelector('button.primary');
    btn.disabled = true;
    const r = await send({ type: 'vault-setup', passphrase: a });
    btn.disabled = false;
    if (!r.ok) return showError(r.error);
    $('vs-pass').value = $('vs-pass2').value = '';
    refresh();
  });

  $('vault-locked').addEventListener('submit', async (ev) => {
    ev.preventDefault();
    const btn = ev.submitter || ev.target.querySelector('button.primary');
    btn.disabled = true;
    const r = await send({ type: 'vault-unlock', passphrase: $('vl-pass').value });
    btn.disabled = false;
    if (!r.ok) return showError(r.error);
    $('vl-pass').value = '';
    refresh();
  });

  $('vault-lock').addEventListener('click', async () => {
    await send({ type: 'vault-lock' });
    refresh();
  });

  function armedReset(button, idleText) {
    let timer = 0;
    button.addEventListener('click', async () => {
      if (!timer) {
        button.textContent = 'Click again: this deletes every saved login';
        timer = setTimeout(() => {
          timer = 0;
          button.textContent = idleText;
        }, 4000);
        return;
      }
      clearTimeout(timer);
      timer = 0;
      button.textContent = idleText;
      await send({ type: 'vault-reset' });
      refresh();
    });
  }
  armedReset($('vault-reset'), 'Delete vault');
  armedReset($('vault-reset-locked'), 'Forgot it? Delete the vault');

  /* ---------- auto settings ---------- */

  async function loadAuto() {
    const s = await AP.getAutoSettings();
    $('auto-submit').checked = s.submit;
    $('auto-codes').checked = s.fillCodes;
    $('auto-links').checked = s.openLinks;
    $('auto-max').value = s.maxAttempts;
    $('auto-email').value = s.signupEmail;
  }

  $('auto-settings').addEventListener('change', async () => {
    const s = await AP.saveAutoSettings({
      submit: $('auto-submit').checked,
      fillCodes: $('auto-codes').checked,
      openLinks: $('auto-links').checked,
      maxAttempts: $('auto-max').value,
      signupEmail: $('auto-email').value,
    });
    $('auto-max').value = s.maxAttempts; // show the clamped value
  });

  refresh();
  loadAuto();
})();
