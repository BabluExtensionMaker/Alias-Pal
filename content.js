// AliasPal content script (runs in every frame).
//  - shows a small "@ ▾" pill on sign-in/sign-up fields, including ones inside
//    shadow DOM, pop-up dialogs and iframes
//  - "@" runs the whole thing (autorun.js): log in with the saved login, or sign up
//    with a fresh email + generated password; retries on its own when the site refuses
//  - "▾" opens a menu for the specific variants
// UI lives in a closed shadow root so page styles can't break it and it can't
// break the page. Provider and vault calls never happen here.
(() => {
  'use strict';
  if (window.__aliasPalLoaded) return;
  window.__aliasPalLoaded = true;

  const AP = self.AliasPal;
  const F = self.AliasPalForms;
  const AUTO = self.AliasPalAuto;
  const H = 22; // button height
  const GROUP_W = 48;
  const WATCH_MS = 5000;
  const SUBMIT_WATCH_MS = 6000;
  const POLL_MAX_MS = 15 * 60 * 1000;

  const sleep = F.sleep;
  const short = (s, n) => (String(s).length > n ? String(s).slice(0, n - 1) + '…' : String(s));

  /* ---------- UI (shadow DOM) ---------- */

  const host = document.createElement('div');
  host.setAttribute('data-aliaspal', '');
  host.style.cssText = 'all:initial;display:block;position:fixed;top:0;left:0;width:0;height:0;z-index:2147483647;';
  const shadow = host.attachShadow({ mode: 'closed' });

  const style = document.createElement('style');
  style.textContent = `
    [hidden] { display: none !important; }
    * { box-sizing: border-box; }
    .grp { position: fixed; display: flex; height: ${H}px; border-radius: ${H}px; overflow: hidden;
      box-shadow: 0 1px 4px rgba(0,0,0,.3); background: #4f46e5; opacity: .93; transition: opacity .12s; }
    .grp:hover { opacity: 1; }
    .grp button { border: 0; margin: 0; padding: 0; background: none; color: #fff; cursor: pointer;
      font: 700 13px/1 system-ui, -apple-system, "Segoe UI", sans-serif; height: ${H}px; }
    .grp .main { width: ${H + 2}px; }
    .grp .more { width: ${GROUP_W - H - 2}px; font-size: 10px; border-left: 1px solid rgba(255,255,255,.35); }
    .grp button:hover { background: rgba(255,255,255,.18); }
    .grp.busy .main { animation: pulse 1s ease-in-out infinite; }
    @keyframes pulse { 50% { opacity: .35; } }
    .menu {
      position: fixed; width: 250px; padding: 4px; border-radius: 10px;
      background: #fff; color: #1b1d28; box-shadow: 0 6px 22px rgba(0,0,0,.28);
      font: 13px/1.3 system-ui, -apple-system, "Segoe UI", sans-serif;
    }
    .menu button {
      display: block; width: 100%; text-align: left; padding: 7px 10px; margin: 0;
      border: 0; border-radius: 7px; background: none; color: inherit; font: inherit; cursor: pointer;
    }
    .menu button:hover, .menu button:focus-visible { background: #eef0ff; outline: none; }
    .menu small { display: block; margin-top: 1px; color: #6b7084; font-size: 11px; }
    .menu hr { border: 0; border-top: 1px solid #e4e6ef; margin: 4px 6px; }
    .toast {
      position: fixed; max-width: 320px; padding: 8px 10px; border-radius: 8px;
      display: flex; gap: 10px; align-items: center;
      background: #1b1d28; color: #fff; box-shadow: 0 4px 14px rgba(0,0,0,.35);
      font: 12px/1.4 system-ui, -apple-system, "Segoe UI", sans-serif;
    }
    .toast.error { background: #b3261e; }
    .toast .act {
      flex: none; padding: 4px 9px; border: 0; border-radius: 6px; cursor: pointer;
      background: #fff; color: #1b1d28; font: 600 12px system-ui, sans-serif;
    }
    @media (prefers-color-scheme: dark) {
      .menu { background: #23253a; color: #eceef6; }
      .menu button:hover, .menu button:focus-visible { background: #31345a; }
      .menu small { color: #9a9fb5; }
      .menu hr { border-top-color: #3a3d55; }
    }
  `;

  const grp = document.createElement('div');
  grp.className = 'grp';
  grp.hidden = true;
  const mainBtn = document.createElement('button');
  mainBtn.type = 'button';
  mainBtn.className = 'main';
  mainBtn.textContent = '@';
  mainBtn.title = 'AliasPal: sign in or sign up automatically (press again to stop)';
  const moreBtn = document.createElement('button');
  moreBtn.type = 'button';
  moreBtn.className = 'more';
  moreBtn.textContent = '▾';
  moreBtn.title = 'More AliasPal options';
  moreBtn.setAttribute('aria-haspopup', 'menu');
  grp.append(mainBtn, moreBtn);

  const MENU_ITEMS = [
    { id: 'auto', label: 'Sign in / sign up automatically', hint: 'Same as pressing @' },
    { id: 'login', label: 'Log in with my saved login', hint: 'Fills the saved email and password' },
    { id: 'signup-alias', label: 'Sign up with my alias', hint: 'New alias + generated password' },
    { id: 'signup-temp', label: 'Sign up with a temp inbox', hint: 'Disposable email + generated password' },
    { sep: true },
    { id: 'alias', label: 'Only fill my alias', hint: "Reuses this site's alias" },
    { id: 'temp', label: 'Only fill a temp email', hint: 'Tries providers until the site accepts one' },
    { id: 'temp-next', label: 'Try next provider', hint: 'Skip the current temp address' },
  ];
  const menu = document.createElement('div');
  menu.className = 'menu';
  menu.setAttribute('role', 'menu');
  menu.hidden = true;
  const menuButtons = {};
  for (const it of MENU_ITEMS) {
    if (it.sep) {
      menu.append(document.createElement('hr'));
      continue;
    }
    const b = document.createElement('button');
    b.type = 'button';
    b.dataset.id = it.id;
    b.setAttribute('role', 'menuitem');
    b.append(it.label);
    const small = document.createElement('small');
    small.textContent = it.hint;
    b.append(small);
    menu.append(b);
    menuButtons[it.id] = b;
  }

  const toast = document.createElement('div');
  toast.className = 'toast';
  toast.setAttribute('role', 'status');
  toast.hidden = true;
  const toastMsg = document.createElement('span');
  const toastAct = document.createElement('button');
  toastAct.type = 'button';
  toastAct.className = 'act';
  toastAct.hidden = true;
  toast.append(toastMsg, toastAct);

  shadow.append(style, grp, menu, toast);

  // A modal <dialog> paints above everything else and makes everything outside it unclickable, so for a field
  // inside one (or inside an open popover) the buttons have to live inside that dialog too.
  function mountParent(el) {
    if (!el || !el.isConnected) return document.documentElement;
    const layer = F.closestDeep(el, (n) => {
      if (n.tagName === 'DIALOG' && n.open) return true;
      try {
        return n.matches(':popover-open');
      } catch {
        return false; // browser without the Popover API
      }
    });
    return layer || document.documentElement;
  }

  function mount(el) {
    const parent = mountParent(el);
    if (host.isConnected && host.parentNode === parent) return;
    parent.appendChild(host);
  }

  // `position: fixed` is measured from the viewport unless an ancestor has a transform (animated dialogs often do).
  // The host sits at top:0/left:0, so wherever it lands is the origin the buttons are measured from.
  function put(node, left, top) {
    const o = host.getBoundingClientRect();
    node.style.left = Math.round(left - o.left) + 'px';
    node.style.top = Math.round(top - o.top) + 'px';
  }

  /* ---------- positioning ---------- */

  let active = null;
  let raf = 0;

  function placeButton() {
    raf = 0;
    if (!active || !active.isConnected) {
      grp.hidden = true;
      return;
    }
    const r = active.getBoundingClientRect();
    if (r.width < 90 || r.height < 16 || r.bottom < 0 || r.top > window.innerHeight || r.right < 0) {
      grp.hidden = true;
      return;
    }
    grp.hidden = false;
    // Password fields often carry their own show/hide icon at the right edge; stay clear of it.
    const inset = active.type === 'password' ? 40 : 6;
    put(grp, Math.max(2, r.right - GROUP_W - inset), r.top + (r.height - H) / 2);
  }

  const schedulePlace = () => {
    if (!raf) raf = requestAnimationFrame(placeButton);
  };

  function setActive(el) {
    const role = el instanceof HTMLInputElement ? F.roleForFocus(el) : null;
    if (role === 'email' || role === 'username' || role === 'password') {
      active = el;
      mount(el);
      schedulePlace();
    } else if (active) {
      hideButton();
    }
  }

  function hideButton() {
    active = null;
    grp.hidden = true;
    menu.hidden = true;
  }

  /* ---------- toast ---------- */

  let toastTimer = 0;
  // say(text, { error, ms, action: { label, run } }); `anchor` defaults to the active field
  function say(message, opts, anchor) {
    const o = opts || {};
    mount(anchor || active);
    toastMsg.textContent = message;
    toast.className = 'toast' + (o.error ? ' error' : '');
    toastAct.hidden = !o.action;
    toastAct.onclick = o.action
      ? () => {
          Promise.resolve(o.action.run()).catch(() => {});
        }
      : null;
    if (o.action) toastAct.textContent = o.action.label;

    const at = anchor || active;
    if (at && at.isConnected) {
      const r = at.getBoundingClientRect();
      put(toast, Math.max(8, Math.min(r.left, window.innerWidth - 340)), Math.min(r.bottom + 8, window.innerHeight - 70));
    } else {
      put(toast, Math.max(8, window.innerWidth - 340), 12);
    }
    toast.hidden = false;
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => (toast.hidden = true), o.ms || (o.error ? 5000 : 3000));
  }

  async function copyText(text) {
    try {
      await navigator.clipboard.writeText(text);
      return true;
    } catch {
      const ta = document.createElement('textarea');
      ta.value = text;
      ta.style.cssText = 'position:fixed;opacity:0;top:0;left:0';
      document.body.appendChild(ta);
      ta.select();
      let ok = false;
      try {
        ok = document.execCommand('copy');
      } catch {
        ok = false;
      }
      ta.remove();
      return ok;
    }
  }

  /* ---------- messaging ---------- */

  function send(msg) {
    return new Promise((resolve) => {
      try {
        chrome.runtime.sendMessage(msg, (r) => {
          if (chrome.runtime.lastError) resolve({ ok: false, error: chrome.runtime.lastError.message });
          else resolve(r || { ok: false, error: 'No response from AliasPal.' });
        });
      } catch (e) {
        resolve({ ok: false, error: (e && e.message) || 'AliasPal is unavailable.' });
      }
    });
  }

  const extensionAlive = () => Boolean(chrome.runtime && chrome.runtime.id);

  /* ---------- inbox watching: surface verification codes ---------- */

  let inbox = null;

  function watchInbox(box, anchor) {
    if (inbox) clearTimeout(inbox.timer);
    pendingCode = null;
    const w = (inbox = { box, anchor: anchor || null, seen: new Set(), errors: 0, startedAt: Date.now(), timer: 0 });
    w.timer = setTimeout(() => pollInbox(w), 3000);
  }

  async function pollInbox(w) {
    if (inbox !== w || Date.now() - w.startedAt > POLL_MAX_MS) return;
    const r = await send({ type: 'temp-messages', address: w.box.address });
    if (inbox !== w) return;
    if (r.ok) {
      w.errors = 0;
      for (const m of r.messages) {
        if (w.seen.has(m.id)) continue;
        w.seen.add(m.id);
        await announce(w, m);
      }
    } else if (r.expired || ++w.errors > 5) {
      return;
    }
    w.timer = setTimeout(() => pollInbox(w), r.pollMs || 8000);
  }

  // A code that arrived before any code field was on screen; it is pasted as soon as one shows up.
  let pendingCode = null; // { code, address, id, at }
  let pasting = false;
  const CODE_MAX_AGE_MS = 15 * 60 * 1000;

  // Mail older than this is not the mail for the sign-in happening now.
  const isFresh = (m) => !m.date || Date.now() - m.date < CODE_MAX_AGE_MS;

  async function pasteCode(code, address, id, anchor) {
    const target = F.findOtp(document.documentElement);
    if (!target) return false;
    if (!(await F.fillCode(target, code))) return false;
    send({ type: 'temp-code-done', address, id });
    say('Filled the verification code.', { ms: 6000 }, anchor || target.single || target.split[0]);
    return true;
  }

  async function tryPending() {
    const p = pendingCode;
    if (!p || pasting) return;
    if (Date.now() - p.at > CODE_MAX_AGE_MS) {
      pendingCode = null;
      return;
    }
    if (Date.now() - (p.lastTry || 0) < 2000) return; // scanning the whole page is not free
    p.lastTry = Date.now();
    if (!F.findOtp(document.documentElement)) return;
    pasting = true;
    try {
      if (await pasteCode(p.code, p.address, p.id, null)) pendingCode = null;
    } finally {
      pasting = false;
    }
  }

  async function announce(w, m) {
    const r = await send({ type: 'temp-read', address: w.box.address, id: m.id });
    if (inbox !== w) return;
    if (r.ok && r.codeDone) return; // already pasted (this page was reloaded since)
    const from = short(m.from || 'a sender', 40);
    const codes = r.ok ? r.codes || [] : [];
    let prefs = { fillCodes: true, openLinks: true };
    try {
      prefs = await AP.getAutoSettings();
    } catch {
      // extension was reloaded; keep the defaults
    }
    if (inbox !== w) return;
    const fresh = isFresh(m);

    // 1. A code, and a code field on this page: paste it. (A running auto sign-up pastes its own.)
    if (codes.length && prefs.fillCodes && fresh && !AUTO.isRunning() && (await pasteCode(codes[0], w.box.address, m.id, w.anchor))) return;

    // 2. A verification link: open it in a new tab.
    if (r.ok && r.hasVerifyLink && prefs.openLinks && fresh) {
      const o = await send({ type: 'temp-open-verify', address: w.box.address, id: m.id });
      if (o.ok && o.opened) {
        say('Email from ' + from + '. Opened its verification link (' + short(o.host || '', 30) + ') in a new tab.', { ms: 12000 }, w.anchor);
        return;
      }
      if (o.ok && o.already) return; // opened earlier, e.g. by another page
    }

    // 3. Otherwise just say what arrived. A code with no field yet waits for one.
    if (codes.length) {
      if (prefs.fillCodes && fresh && !AUTO.isRunning()) pendingCode = { code: codes[0], address: w.box.address, id: m.id, at: Date.now() };
      say('Email from ' + from + '. Code: ' + codes[0], {
        ms: 30000,
        action: { label: 'Copy code', run: async () => say((await copyText(codes[0])) ? 'Code copied' : 'Could not copy the code', {}, w.anchor) },
      }, w.anchor);
    } else {
      say('New email from ' + from + ': ' + short(m.subject || '(no subject)', 60) + '. Open AliasPal to read it.', { ms: 15000 }, w.anchor);
    }
  }

  /* ---------- the auto action ---------- */

  const ui = {
    say: (m, o) => say(m, o),
    busy: (b) => grp.classList.toggle('busy', b),
    watchInbox: (box) => watchInbox(box, active),
    openMenu: () => openMenu(),
  };

  function runAuto(mode) {
    const el = menuTarget || active;
    if (!el && !AUTO.isRunning()) return;
    if (!extensionAlive()) {
      say('AliasPal was updated. Reload this page to use it.', { error: true });
      return;
    }
    if (AUTO.isRunning()) {
      AUTO.cancel();
      say('Stopping…', {});
      return;
    }
    stopTemp();
    AUTO.run({ el, mode, ui });
  }

  // Typing by the user stops an automatic run (not while it waits for them to enter a code).
  document.addEventListener(
    'keydown',
    (e) => {
      if (e.key === 'Escape') menu.hidden = true;
      if (e.isTrusted && AUTO.canInterrupt() && !e.metaKey && !e.ctrlKey && !e.altKey && e.key !== 'Shift') {
        AUTO.cancel();
        say('Stopped because you started typing.', {});
      }
    },
    true
  );

  /* ---------- email-only fills ---------- */

  async function fillAlias(el, forceNew) {
    try {
      const settings = await AP.getSettings();
      if (!AP.isConfigured(settings)) {
        say('Set your email in the AliasPal toolbar popup first.', { error: true });
        return;
      }
      let entry = settings.reuse && !forceNew ? await AP.findForHost(location.hostname) : null;
      const reused = Boolean(entry);
      if (!entry) entry = await AP.createAlias(settings, location.hostname);
      await F.fillValue(el, entry.alias, false);
      say(reused ? 'Filled your existing alias for this site' : 'Created and filled a new alias', {});
    } catch (err) {
      say('AliasPal: ' + ((err && err.message) || 'something went wrong'), { error: true });
    }
  }

  /* ---------- email-only temp inbox (watches the field for a refusal) ---------- */

  let tempSession = null;
  let generation = 0;

  function stopTemp() {
    generation++;
    if (tempSession) clearInterval(tempSession.watchTimer);
    tempSession = null;
  }

  const describeFailure = (r) => {
    const bits = (r.attempts || []).filter((a) => !a.ok).map((a) => a.provider + ': ' + a.error);
    return [r.error, bits.length ? '(' + bits.join('; ') + ')' : ''].filter(Boolean).join(' ');
  };

  // Visible text near the field that reads like "this address was refused".
  function nearbyRejectionTexts(el) {
    const out = new Set();
    const add = (t) => {
      const clean = String(t || '').replace(/\s+/g, ' ').trim();
      if (clean && AP.looksLikeRejection(clean)) out.add(clean);
    };
    for (const n of F.deepElements(F.scopeFor(el))) {
      if (n === el || n.childElementCount > 2 || !F.isVisible(n)) continue;
      const t = F.deepText(n, 220);
      if (t && t.length <= 200) add(t);
    }
    if (el.value && el.validationMessage) add(el.validationMessage);
    return out;
  }

  const snapshot = (el) => ({ ariaInvalid: el.getAttribute('aria-invalid'), texts: nearbyRejectionTexts(el) });

  function rejectionReason(el, before) {
    if (el.getAttribute('aria-invalid') === 'true' && before.ariaInvalid !== 'true') return 'the field was marked invalid';
    for (const t of nearbyRejectionTexts(el)) if (!before.texts.has(t)) return short(t, 90);
    return null;
  }

  async function startTemp(el) {
    if (!extensionAlive()) {
      say('AliasPal was updated. Reload this page to use it.', { error: true });
      return;
    }
    stopTemp();
    const gen = generation;
    say('Creating a temp inbox…', {});
    const r = await send({ type: 'temp-new' });
    if (gen !== generation) return;
    if (!r.ok) {
      say('Could not create a temp inbox. ' + describeFailure(r), { error: true, ms: 7000 });
      return;
    }
    await beginSession(el, r.box, 0, false);
  }

  async function beginSession(el, box, rotations, clearFirst) {
    const gen = ++generation;
    if (clearFirst) {
      await F.clearField(el);
      await sleep(300);
      if (gen !== generation) return;
      try {
        el.focus();
      } catch {
        // ignore
      }
    }
    const before = snapshot(el);
    await F.fillValue(el, box.address, false);
    try {
      el.blur(); // many forms only validate on blur
      el.focus();
    } catch {
      // ignore
    }
    const s = (tempSession = { el, box, rotations, before, submitted: false, markedGood: false, busy: false, watchUntil: Date.now() + WATCH_MS, watchTimer: 0 });
    say(rotations ? 'Trying ' + box.providerName + ': ' + box.address : 'Temp inbox ready (' + box.providerName + '). Checking that this site accepts it…', {});
    watchInbox(box, el);
    s.watchTimer = setInterval(() => checkWatch(s), 400);
  }

  async function checkWatch(s) {
    if (tempSession !== s || s.busy) return;
    if (!s.el.isConnected || s.el.value.toLowerCase() !== s.box.address.toLowerCase()) {
      clearInterval(s.watchTimer);
      return;
    }
    const reason = rejectionReason(s.el, s.before);
    if (reason) {
      clearInterval(s.watchTimer);
      await onRejected(s, reason, false);
      return;
    }
    if (Date.now() > s.watchUntil) {
      clearInterval(s.watchTimer);
      if (s.submitted && !s.markedGood) {
        s.markedGood = true;
        send({ type: 'temp-good', address: s.box.address });
      }
    }
  }

  async function onRejected(s, reason, manual) {
    s.busy = true;
    const el = s.el;
    const old = s.box;
    say(manual ? 'Switching away from ' + old.providerName + '…' : old.providerName + ' (' + old.domain + ') was refused: "' + reason + '". Trying the next provider…', { ms: 4000 });
    const r = await send({ type: 'temp-rejected', address: old.address, rotations: s.rotations, manual });
    if (tempSession !== s) return;
    stopTemp();
    if (r.ok && r.box) await beginSession(el, r.box, s.rotations + 1, true);
    else if (r.disabled) say('This site refused ' + old.providerName + '. Auto-rotate is off; use "Try next provider" in the menu.', { error: true, ms: 6000 });
    else if (r.exhausted) say('No temp provider worked on this site (' + (s.rotations + 1) + ' tried). Use your regular alias instead.', { error: true, ms: 7000 });
    else say('Could not get another inbox. ' + describeFailure(r), { error: true, ms: 7000 });
  }

  async function nextProvider() {
    const s = tempSession;
    if (!s || s.busy) {
      say('No temp inbox is active on this field.', { error: true });
      return;
    }
    clearInterval(s.watchTimer);
    await onRejected(s, 'manual', true);
  }

  document.addEventListener(
    'submit',
    (e) => {
      const s = tempSession;
      if (s && s.el.form && e.target === s.el.form) {
        s.submitted = true;
        s.watchUntil = Date.now() + SUBMIT_WATCH_MS;
        if (!s.busy) {
          clearInterval(s.watchTimer);
          s.watchTimer = setInterval(() => checkWatch(s), 400);
        }
      }
    },
    true
  );

  window.addEventListener('pagehide', () => {
    const s = tempSession;
    if (s && s.submitted && !s.markedGood && !s.busy) {
      s.markedGood = true;
      send({ type: 'temp-good', address: s.box.address });
    }
  });

  /* ---------- menu + events ---------- */

  let menuTarget = null;

  function openMenu() {
    menuTarget = active || menuTarget;
    menuButtons['temp-next'].hidden = !(tempSession && tempSession.el === menuTarget);
    menu.hidden = false;
    const b = grp.getBoundingClientRect();
    const h = menu.getBoundingClientRect().height;
    const top = b.bottom + 6 + h > window.innerHeight ? Math.max(8, b.top - 6 - h) : b.bottom + 6;
    put(menu, Math.max(8, Math.min(b.right - 250, window.innerWidth - 258)), top);
  }

  // Focus events are retargeted to the shadow host, so resolve the real field.
  const realTarget = (e) => {
    const p = e.composedPath && e.composedPath()[0];
    return p instanceof HTMLInputElement ? p : F.deepActive();
  };

  document.addEventListener('focusin', (e) => setActive(realTarget(e)), true);
  document.addEventListener(
    'focusout',
    (e) => {
      if (realTarget(e) === active && !AUTO.isRunning()) hideButton();
    },
    true
  );

  // Pop-ups often focus their field before this script sees a focus event, or re-render it; keep up.
  const checkFocused = () => {
    const a = F.deepActive();
    if (a instanceof HTMLInputElement && a !== active) setActive(a);
  };

  setInterval(() => {
    if (pendingCode) tryPending(); // a waiting code is pasted even if this tab is in the background
    if (!document.hasFocus() || document.hidden) return;
    const a = F.deepActive();
    if (a instanceof HTMLInputElement && a !== active) setActive(a);
    else if (active && !active.isConnected) hideButton();
    else if (active) schedulePlace();
  }, 700);

  // A pop-up window usually has its field focused before this script runs, and no focus event follows.
  checkFocused();
  window.addEventListener('focus', () => setTimeout(checkFocused, 50));

  window.addEventListener(
    'scroll',
    () => {
      schedulePlace();
      menu.hidden = true;
    },
    true
  );
  window.addEventListener('resize', schedulePlace);

  // Keep focus in the field while the buttons or menu are pressed.
  grp.addEventListener('mousedown', (e) => e.preventDefault());
  menu.addEventListener('mousedown', (e) => e.preventDefault());

  mainBtn.addEventListener('click', () => {
    menu.hidden = true;
    menuTarget = null;
    runAuto('auto');
  });
  moreBtn.addEventListener('click', () => {
    if (menu.hidden) openMenu();
    else menu.hidden = true;
  });

  menu.addEventListener('click', (e) => {
    const b = e.target instanceof Element ? e.target.closest('button[data-id]') : null;
    if (!b) return;
    const target = menuTarget || active;
    menu.hidden = true;
    if (!target) return;
    menuTarget = target;
    switch (b.dataset.id) {
      case 'alias':
        fillAlias(target, false);
        break;
      case 'temp':
        stopTemp();
        startTemp(target);
        break;
      case 'temp-next':
        nextProvider();
        break;
      default:
        runAuto(b.dataset.id);
    }
    menuTarget = null;
  });

  document.addEventListener(
    'mousedown',
    (e) => {
      if (!menu.hidden && e.target !== host) menu.hidden = true;
    },
    true
  );

  // Right-click menu (entries are created in background.js).
  let contextTarget = null;
  document.addEventListener(
    'contextmenu',
    (e) => {
      contextTarget = realTarget(e);
    },
    true
  );

  chrome.runtime.onMessage.addListener((msg) => {
    if (!msg || !['auto-run', 'fill-alias', 'fill-temp'].includes(msg.type)) return;
    const el = contextTarget instanceof HTMLInputElement ? contextTarget : F.deepActive();
    if (!(el instanceof HTMLInputElement)) return;
    if (msg.type === 'auto-run') {
      menuTarget = el;
      runAuto('auto');
      menuTarget = null;
    } else if (msg.type === 'fill-alias') fillAlias(el, false);
    else {
      stopTemp();
      startTemp(el);
    }
  });

  /* ---------- pick up where a reload left off ---------- */
  // After a sign-up submit the page often navigates; keep surfacing codes from the inbox used here.
  if (window === window.top) {
    send({ type: 'temp-resume' }).then((r) => {
      if (r && r.ok && r.box) watchInbox(r.box, null);
    });
  }
})();
