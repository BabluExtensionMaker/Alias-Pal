/*
 * AliasPal form analysis (runs in every frame, as a content script).
 *
 * Everything here is about understanding a page's sign-in / sign-up UI without
 * assuming it is one tidy <form> with a type="email" input:
 *   - sees through shadow DOM (open, and closed via chrome.dom) and works per frame
 *   - decides what a field is from its label, attributes, wrapper components and
 *     position next to a password field, not just its name
 *   - tells login from sign-up, finds the real submit button (not "Continue with Google")
 *   - reads errors, CAPTCHAs and step changes after a submit
 */
(function (root) {
  'use strict';

  const AP = root.AliasPal;
  const MAX_NODES = 15000;
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

  /* ---------- shadow-aware traversal ---------- */

  function shadowOf(el) {
    try {
      if (chrome.dom && chrome.dom.openOrClosedShadowRoot) return chrome.dom.openOrClosedShadowRoot(el);
    } catch {
      // fall back to open roots only
    }
    return el.shadowRoot || null;
  }

  // Parent in the composed tree: a shadow root's parent is its host.
  const parentOf = (n) => n.parentElement || (n.parentNode && n.parentNode.host) || null;

  // All elements under `start`, in (roughly) document order, descending into shadow roots.
  function deepElements(start) {
    const out = [];
    const stack = [start];
    while (stack.length && out.length < MAX_NODES) {
      const n = stack.pop();
      if (n.nodeType === 1) out.push(n);
      const kids = [];
      const s = n.nodeType === 1 ? shadowOf(n) : null;
      if (s) kids.push(...s.childNodes);
      kids.push(...n.childNodes);
      for (let i = kids.length - 1; i >= 0; i--) if (kids[i].nodeType === 1 || kids[i].nodeType === 11) stack.push(kids[i]);
    }
    return out;
  }

  const deepQueryAll = (start, sel) =>
    deepElements(start).filter((e) => {
      try {
        return e.matches(sel);
      } catch {
        return false;
      }
    });

  function deepText(start, limit) {
    const out = [];
    let len = 0;
    const stack = [start];
    while (stack.length && len < limit) {
      const n = stack.pop();
      if (n.nodeType === 3) {
        const t = n.nodeValue.trim();
        if (t) {
          out.push(t);
          len += t.length + 1;
        }
        continue;
      }
      if (n.nodeType === 1 && /^(SCRIPT|STYLE|NOSCRIPT|TEMPLATE)$/.test(n.tagName)) continue;
      const kids = [];
      const s = n.nodeType === 1 ? shadowOf(n) : null;
      if (s) kids.push(...s.childNodes);
      kids.push(...n.childNodes);
      for (let i = kids.length - 1; i >= 0; i--) stack.push(kids[i]);
    }
    return out.join(' ').replace(/\s+/g, ' ').slice(0, limit);
  }

  // The element that really has focus, through shadow roots.
  function deepActive() {
    let a = document.activeElement;
    for (let i = 0; a && i < 12; i++) {
      const s = shadowOf(a);
      if (s && s.activeElement) a = s.activeElement;
      else break;
    }
    return a;
  }

  function isVisible(el) {
    if (!el || !el.isConnected || !el.getClientRects().length) return false;
    const cs = getComputedStyle(el);
    if (cs.visibility === 'hidden' || cs.display === 'none' || parseFloat(cs.opacity) === 0) return false;
    const b = el.getBoundingClientRect();
    return b.width >= 1 && b.height >= 1;
  }

  /* ---------- fields ---------- */

  const TEXTLIKE = new Set(['text', 'email', 'tel', 'search', 'url', 'number', '']);

  function isUsableInput(el) {
    if (!(el instanceof HTMLInputElement) || el.disabled || el.readOnly) return false;
    const type = (el.getAttribute('type') || 'text').toLowerCase();
    if (type !== 'password' && !TEXTLIKE.has(type)) return false;
    if (el.getAttribute('aria-hidden') === 'true' || !isVisible(el)) return false;
    const b = el.getBoundingClientRect();
    if (b.width < 24 || b.height < 12 || b.right < 0 || b.bottom < 0) return false;
    if (el.tabIndex === -1 && /honey|trap|website|fax|hp_|bot/i.test(el.name + ' ' + el.id)) return false; // honeypots
    return true;
  }

  const usableInputs = (scope) => deepQueryAll(scope, 'input').filter(isUsableInput);

  // Everything a human or a component library might use to say what this field is.
  function labelText(el) {
    const parts = [
      el.getAttribute('aria-label'),
      el.placeholder,
      el.name,
      el.id,
      el.getAttribute('autocomplete'),
      el.title,
      el.getAttribute('data-testid'),
      el.getAttribute('data-test'),
    ];
    try {
      for (const l of el.labels || []) parts.push(l.textContent);
    } catch {
      // ignore
    }
    const by = el.getAttribute('aria-labelledby');
    const rootNode = el.getRootNode();
    if (by && rootNode.getElementById) {
      for (const id of by.split(/\s+/)) {
        const n = rootNode.getElementById(id);
        if (n) parts.push(n.textContent);
      }
    }
    // Wrapper components (e.g. <text-input label="Email or username" type="email">) carry the label themselves.
    let p = parentOf(el);
    for (let i = 0; i < 4 && p; i++, p = parentOf(p)) {
      if (p.getAttribute) for (const a of ['label', 'placeholder', 'name', 'type', 'autocomplete', 'aria-label']) {
        const v = p.getAttribute(a);
        if (v) parts.push(v);
      }
      if (p.tagName === 'LABEL') parts.push(p.textContent);
    }
    return parts.filter(Boolean).join(' ').replace(/\s+/g, ' ').toLowerCase();
  }

  const OTP_RE = /one[- ]?time|verification code|verify code|security code|confirmation code|\botp\b|2fa|mfa|authenticator|passcode|enter (?:the )?code|6[- ]digit/i;
  const NOT_CRED_RE = /search|query|coupon|promo|zip|postal|city|country|street|address line|first.?name|last.?name|full.?name|given.?name|family.?name|phone|mobile|\btel\b|captcha|company|organi[sz]ation|birth|\bage\b|gift|referral|invite/i;
  const EMAIL_RE = /e-?mail/i;
  const USER_RE = /user ?name|user ?id|\buser\b|login|identifier|account|handle|nick ?name|screen ?name|\buid\b|member/i;

  // -> 'password' | 'otp' | 'email' | 'username' | 'text' (generic) | 'excluded' | null (unusable)
  function fieldKind(el) {
    if (!isUsableInput(el)) return null;
    const type = (el.getAttribute('type') || 'text').toLowerCase();
    if (type === 'password') return 'password';
    const hay = labelText(el);
    const ac = (el.getAttribute('autocomplete') || '').toLowerCase();
    const maybeCode = /\bcode\b/.test(hay) && !/zip|postal|promo|coupon|country|area|referral|invite/.test(hay);
    if (/one-time-code/.test(ac) || OTP_RE.test(hay) || (maybeCode && (el.inputMode === 'numeric' || (el.maxLength > 0 && el.maxLength <= 8)))) return 'otp';
    if (type === 'tel') return 'excluded';
    if (type === 'search' && !EMAIL_RE.test(hay) && !USER_RE.test(hay)) return 'excluded';
    if (NOT_CRED_RE.test(hay) && !EMAIL_RE.test(hay) && !/user ?name|login/.test(hay)) return 'excluded';
    if (type === 'email' || /email/.test(ac) || el.inputMode === 'email' || EMAIL_RE.test(hay)) return 'email';
    if (/username/.test(ac) || USER_RE.test(hay)) return 'username';
    return 'text';
  }

  // Generic text field directly before a password field is the login identifier.
  function roleOf(el, inputs) {
    const k = fieldKind(el);
    if (k === 'password' || k === 'email' || k === 'username' || k === 'otp') return k;
    if (k === 'text') {
      const pi = inputs.findIndex((i) => i.type === 'password');
      const ei = inputs.indexOf(el);
      if (pi >= 0 && ei >= 0 && ei < pi) {
        const between = inputs.slice(ei + 1, pi).filter((i) => ['text', 'email', 'username'].includes(fieldKind(i)));
        if (!between.length) return 'username';
      }
    }
    return null;
  }

  /* ---------- buttons ---------- */

  const SUBMIT_SEL = 'button, input[type=submit], input[type=button], [role=button]';
  const BTN_DENY = /google|apple|facebook|github|microsoft|twitter|linkedin|sso|passkey|\bqr\b|forgot|reset|cancel|back|close|skip|show|hide|toggle|help|learn|terms|privacy|resend|different|continue with|(?:sign|log) ?(?:in|up) with|with (?:google|apple|facebook|email|phone)|phone number/i;
  const LOGIN_BTN = /^(?:log ?in|sign ?in|login|signin|enter|submit|continue|next|go)\b/i;
  const SIGNUP_BTN = /^(?:sign ?up|signup|register|create(?: an?)?(?: free)?(?: account)?|join(?: now| free)?|get started|continue|next|submit|agree (?:and|&) continue)\b/i;
  const ANY_BTN = /(?:log ?in|sign ?in|sign ?up|register|create|continue|next|submit|join|get started|verify|confirm|send|go)\b/i;

  const buttonText = (b) =>
    String(b.value || b.getAttribute('aria-label') || deepText(b, 80) || b.title || '').replace(/\s+/g, ' ').trim();

  function buttonScore(b, kind) {
    const t = buttonText(b);
    if (BTN_DENY.test(t)) return -100;
    let s = 0;
    if ((b.getAttribute('type') || '').toLowerCase() === 'submit') s += 3;
    if ((kind === 'signup' ? SIGNUP_BTN : LOGIN_BTN).test(t)) s += 4;
    else if (ANY_BTN.test(t)) s += 2;
    if (b.disabled || b.getAttribute('aria-disabled') === 'true') s -= 1;
    return s;
  }

  const isSubmitLike = (b) => isVisible(b) && Math.max(buttonScore(b, 'login'), buttonScore(b, 'signup')) >= 3;

  function findSubmit(scope, kind) {
    let best = null;
    let bestScore = 2;
    for (const b of deepQueryAll(scope, SUBMIT_SEL)) {
      if (!isVisible(b)) continue;
      const s = buttonScore(b, kind);
      if (s >= bestScore) {
        best = b;
        bestScore = s; // later wins ties: submit buttons come after the fields
      }
    }
    return best;
  }

  /* ---------- scope (the "form" even when it is not a <form>) ---------- */

  function scopeFor(el) {
    if (el.form && (usableInputs(el.form).length > 1 || deepQueryAll(el.form, SUBMIT_SEL).some(isSubmitLike))) return el.form;
    let n = el;
    let fallback = null;
    for (let i = 0; i < 14 && n; i++) {
      n = parentOf(n);
      if (!n || n === document.documentElement || n === document.body) break;
      const isDialog = n.tagName === 'DIALOG' || n.getAttribute('role') === 'dialog' || n.getAttribute('aria-modal') === 'true';
      if (n.tagName === 'FORM' || isDialog) return n;
      const inputs = usableInputs(n);
      if (inputs.length >= 1 && deepQueryAll(n, SUBMIT_SEL).some(isSubmitLike)) return n;
      if (inputs.length >= 2 && !fallback) fallback = n;
    }
    return fallback || el.parentElement || document.body;
  }

  /* ---------- reading a form ---------- */

  const SIGNUP_W = /sign ?up|create (?:an? )?(?:free )?account|register|registration|join|get started|new account/i;
  const LOGIN_W = /log ?in|sign ?in|welcome back|login/i;

  function analyzeScope(scope) {
    const inputs = usableInputs(scope);
    const roles = new Map(inputs.map((i) => [i, roleOf(i, inputs)]));
    const byRole = (r) => inputs.filter((i) => roles.get(i) === r);
    const passwords = inputs.filter((i) => i.type === 'password');
    const email = byRole('email')[0] || null;
    const username = byRole('username').find((i) => i !== email) || null;
    const singles = inputs.filter((i) => i.maxLength === 1 && i.type !== 'password');
    const otpSplit = singles.length >= 4 && singles.length <= 8 ? singles : [];
    const otp = byRole('otp')[0] || null;

    let signup = 0;
    let login = 0;
    if (passwords.length >= 2) signup += 4;
    for (const p of passwords) {
      const ac = (p.getAttribute('autocomplete') || '').toLowerCase();
      if (ac.includes('new-password')) signup += 3;
      if (ac.includes('current-password')) login += 3;
    }
    if (passwords.length === 1) login += 1;
    const heads = deepQueryAll(scope, 'h1,h2,h3,h4,legend,[role=heading]').map((h) => deepText(h, 80)).join(' | ');
    const btns = deepQueryAll(scope, SUBMIT_SEL).filter(isVisible).map(buttonText).filter((t) => !BTN_DENY.test(t)).join(' | ');
    if (SIGNUP_W.test(heads)) signup += 3;
    if (LOGIN_W.test(heads)) login += 3;
    if (SIGNUP_W.test(btns)) signup += 3;
    if (LOGIN_W.test(btns)) login += 3;
    const body = deepText(scope, 500);
    if (/create (?:an? )?account|register/i.test(body)) signup += 1;
    if (/forgot (?:your )?(?:password|username)|remember me|keep me (?:signed|logged) in/i.test(body)) login += 1;
    const where = location.pathname + ' ' + location.hash + ' ' + document.title;
    if (/sign-?up|regist|join|create/i.test(where)) signup += 2;
    if (/log-?in|sign-?in/i.test(where)) login += 2;
    const kind = signup > login ? 'signup' : login > signup ? 'login' : 'unknown';

    return { scope, inputs, email, username, passwords, otp, otpSplit, kind, signup, login, button: findSubmit(scope, kind) };
  }

  const analyzeForm = (el) => analyzeScope(scopeFor(el));

  // Role of a field the user just focused (null = not a credential field).
  function roleForFocus(el) {
    if (!isUsableInput(el)) return null;
    const scope = scopeFor(el);
    const inputs = usableInputs(scope);
    if (!inputs.includes(el)) inputs.push(el);
    return roleOf(el, inputs);
  }

  function closestDeep(el, pred) {
    for (let n = el; n; n = parentOf(n)) if (n.nodeType === 1 && pred(n)) return n;
    return null;
  }

  // Find the sign-in/up UI again after the page re-rendered (SPA steps replace nodes).
  function locateAuth(prev) {
    if (prev && prev.scope && prev.scope.isConnected && isVisible(prev.scope) && usableInputs(prev.scope).length) return analyzeScope(prev.scope);
    const all = usableInputs(document.documentElement);
    const cred = all.filter((i) => ['password', 'email', 'username', 'otp'].includes(roleOf(i, all)));
    if (!cred.length) return null;
    const inDialog = cred.find((i) => closestDeep(i, (n) => n.tagName === 'DIALOG' || n.getAttribute('role') === 'dialog' || n.getAttribute('aria-modal') === 'true'));
    const chosen = inDialog || cred.find((i) => i.type === 'password') || cred[0];
    return analyzeForm(chosen);
  }

  /* ---------- filling ---------- */

  function setNative(el, value) {
    const proto = Object.getPrototypeOf(el);
    const desc = Object.getOwnPropertyDescriptor(proto, 'value') || Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value');
    desc.set.call(el, value);
  }

  const fire = (el, type, init) => {
    const opts = Object.assign({ bubbles: true, composed: true, cancelable: true }, init);
    const ev = type === 'input' ? new InputEvent(type, opts) : type.startsWith('key') ? new KeyboardEvent(type, opts) : new Event(type, opts);
    el.dispatchEvent(ev);
  };

  // `typing` replays keystrokes: slower, but works on forms that ignore a bare value change.
  async function fillValue(el, value, typing) {
    try {
      el.focus({ preventScroll: true });
    } catch {
      // ignore
    }
    if (typing) {
      setNative(el, '');
      fire(el, 'input', { inputType: 'deleteContentBackward' });
      for (const ch of value) {
        fire(el, 'keydown', { key: ch });
        fire(el, 'keypress', { key: ch });
        setNative(el, el.value + ch);
        fire(el, 'input', { data: ch, inputType: 'insertText' });
        fire(el, 'keyup', { key: ch });
        if (value.length > 6) await sleep(8);
      }
    } else {
      setNative(el, value);
      fire(el, 'input', { data: value, inputType: 'insertText' });
    }
    fire(el, 'change');
    return el.value === value;
  }

  async function clearField(el) {
    setNative(el, '');
    fire(el, 'input', { inputType: 'deleteContentBackward' });
    fire(el, 'change');
    try {
      el.blur(); // many forms only re-validate (and drop stale errors) on blur
    } catch {
      // ignore
    }
  }

  // The empty verification-code field on the page: one box, or a row of single-digit boxes.
  // -> { single, split } or null
  function findOtp(rootNode) {
    const all = usableInputs(rootNode || document.documentElement);
    const singles = all.filter((i) => i.maxLength === 1 && i.type !== 'password');
    if (singles.length >= 4 && singles.length <= 8 && singles.every((i) => !i.value)) return { single: null, split: singles };
    const one = all.find((i) => fieldKind(i) === 'otp' && !i.value);
    return one ? { single: one, split: [] } : null;
  }

  // Put `code` into what findOtp returned. False when it does not fit (nothing is half-filled).
  async function fillCode(target, code) {
    if (target.split.length) {
      const digits = String(code).split('');
      if (digits.length !== target.split.length) return false;
      for (let i = 0; i < digits.length; i++) await fillValue(target.split[i], digits[i], true);
      return target.split.every((f, i) => f.value === digits[i]);
    }
    const el = target.single;
    if (el.maxLength > 0 && String(code).length > el.maxLength) return false;
    let ok = await fillValue(el, code, false);
    if (!ok) ok = await fillValue(el, code, true); // page ignored the bare value change
    return ok;
  }

  /* ---------- submitting ---------- */

  async function submit(ctx, anchor) {
    const btn = findSubmit(ctx.scope, ctx.kind);
    if (btn) {
      for (let i = 0; i < 12 && (btn.disabled || btn.getAttribute('aria-disabled') === 'true'); i++) await sleep(150);
      btn.click();
      return 'button';
    }
    const form = ctx.scope.tagName === 'FORM' ? ctx.scope : anchor && anchor.form;
    if (form && form.requestSubmit) {
      try {
        form.requestSubmit();
        return 'form';
      } catch {
        // fall through to Enter
      }
    }
    if (anchor) {
      for (const type of ['keydown', 'keypress', 'keyup']) fire(anchor, type, { key: 'Enter', code: 'Enter', keyCode: 13, which: 13 });
      return 'enter';
    }
    return null;
  }

  /* ---------- reading the result of a submit ---------- */

  const ERROR_HINT_RE = /error|invalid|incorrect|wrong|not (?:valid|allowed|accepted|supported|recogni[sz]ed|available|found|correct|match)|already|taken|exists|must|should|at least|too (?:short|weak|long|common|many)|fail|unable|couldn'?t|can'?t|cannot|required|try again|something went wrong|unavailable|disposable|temporar|blocked|denied|expired|unexpected|captcha|robot|human|locked|limit/i;
  const ERROR_CLASS_RE = /(?:^|[\s_-])(?:error|err|invalid|danger|fail|failure|alert|warning|feedback|help-block|has-error)(?:$|[\s_-])/i;

  function redish(n) {
    const m = getComputedStyle(n).color.match(/[\d.]+/g);
    if (!m) return false;
    const [r, g, b] = m.map(Number);
    return r >= 150 && g <= 110 && b <= 110 && r - g >= 60;
  }

  function consider(n, out) {
    const cls = (n.getAttribute('class') || '') + ' ';
    const classFlag = ERROR_CLASS_RE.test(cls) && !/success|info|\bok\b/i.test(cls);
    const roleFlag = n.getAttribute('role') === 'alert' || n.getAttribute('aria-live') === 'assertive';
    if (!classFlag && !roleFlag && n.childElementCount > 2) return; // cheap early exit: big containers are not messages
    const t = deepText(n, 220);
    if (t.length < 4 || t.length > 200 || !isVisible(n)) return;
    const red = redish(n);
    const strong = AP.classifyError(t, 'signup') !== 'unknown' || AP.looksLikeRejection(t);
    if (classFlag || ((roleFlag || red) && (strong || ERROR_HINT_RE.test(t)))) out.set(t, { red });
  }

  function errorSnapshot(scope) {
    const texts = new Map();
    for (const n of deepElements(scope)) consider(n, texts);
    // Site-wide toasts/alerts that render outside the form.
    for (const n of document.querySelectorAll('[role=alert],[aria-live=assertive],[class*=toast],[class*=snack],[class*=notif],[class*=flash]')) consider(n, texts);
    const invalid = new Set(usableInputs(scope).filter((i) => i.getAttribute('aria-invalid') === 'true'));
    return { texts, invalid };
  }

  // What appeared since `before` (new text, text that turned red, newly invalid fields).
  function newErrors(scope, before) {
    const now = errorSnapshot(scope);
    const texts = [];
    for (const [t, info] of now.texts) {
      const was = before.texts.get(t);
      if (!was || (info.red && !was.red)) texts.push(t);
    }
    const invalid = [...now.invalid].filter((i) => !before.invalid.has(i));
    return { texts, invalid };
  }

  function captchaPresent(scope) {
    for (const f of document.querySelectorAll('iframe')) {
      const s = (f.src || '') + ' ' + (f.title || '');
      if (!/recaptcha|hcaptcha|turnstile|captcha|arkoselabs|funcaptcha|geetest/i.test(s)) continue;
      if (f.closest('.grecaptcha-badge')) continue; // invisible reCAPTCHA badge
      const r = f.getBoundingClientRect();
      if (isVisible(f) && r.height >= 60 && (r.height > 150 || /anchor|challenge|bframe|checkbox/i.test(s) || r.width >= 250)) return true;
    }
    for (const w of document.querySelectorAll('.g-recaptcha,.h-captcha,.cf-turnstile')) {
      if (w.getAttribute('data-size') === 'invisible' || w.closest('.grecaptcha-badge')) continue;
      if (isVisible(w) && w.getBoundingClientRect().height >= 40) return true;
    }
    return /verify (?:that )?you(?:'re| are) (?:a )?human|i'?m not a robot|complete the captcha/i.test(deepText(scope || document.body, 600));
  }

  root.AliasPalForms = {
    sleep,
    shadowOf,
    parentOf,
    deepElements,
    deepQueryAll,
    deepText,
    deepActive,
    closestDeep,
    findOtp,
    fillCode,
    isVisible,
    isUsableInput,
    usableInputs,
    labelText,
    fieldKind,
    roleOf,
    roleForFocus,
    scopeFor,
    analyzeScope,
    analyzeForm,
    locateAuth,
    findSubmit,
    buttonText,
    fillValue,
    clearField,
    submit,
    errorSnapshot,
    newErrors,
    captchaPresent,
  };
})(typeof globalThis !== 'undefined' ? globalThis : self);
