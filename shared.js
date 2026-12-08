/*
 * AliasPal shared logic.
 *
 * A plain script (no ES modules) so the exact same file can be loaded by the
 * popup, injected as a content script, and required from Node for tests.
 */
(function (root) {
  'use strict';

  const DEFAULTS = Object.freeze({
    mode: 'plus', // 'plus' = you+tag@gmail.com, 'catchall' = tag@yourdomain.com
    base: '',
    suffixLen: 4,
    reuse: true,
  });

  // No 0/o, 1/l/i: easier to read aloud and retype.
  const ALPHABET = 'abcdefghjkmnpqrstuvwxyz23456789';

  // Second-level labels used under country TLDs (example.co.uk, example.com.au).
  const SECOND_LEVEL = new Set(['co', 'com', 'org', 'net', 'gov', 'edu', 'ac', 'or', 'ne', 'go']);

  const PLUS_EMAIL_RE = /^[^\s@+]+@[^\s@]+\.[^\s@]+$/;
  const DOMAIN_RE = /^(?=.{4,253}$)([a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,}$/;

  /* ---------- pure helpers ---------- */

  function getCrypto() {
    if (typeof crypto !== 'undefined' && crypto.getRandomValues) return crypto;
    if (typeof require === 'function') return require('crypto').webcrypto;
    throw new Error('No secure random source available');
  }

  function randomSuffix(len) {
    const c = getCrypto();
    // Reject byte values that would make some letters more likely than others.
    const limit = 256 - (256 % ALPHABET.length);
    let out = '';
    while (out.length < len) {
      const bytes = c.getRandomValues(new Uint8Array(len * 2));
      for (const b of bytes) {
        if (b < limit) {
          out += ALPHABET[b % ALPHABET.length];
          if (out.length === len) break;
        }
      }
    }
    return out;
  }

  function normalizeHost(hostname) {
    return String(hostname || '')
      .toLowerCase()
      .trim()
      .replace(/\.$/, '')
      .replace(/^www\d*\./, '');
  }

  // "accounts.github.com" -> "github", "shop.example.co.uk" -> "example"
  function siteLabel(hostname) {
    const h = normalizeHost(hostname);
    if (!h || /^[\d.]+$/.test(h) || h.includes(':')) return 'site'; // IPs / IPv6
    const parts = h.split('.').filter(Boolean);
    let label;
    if (parts.length === 1) {
      label = parts[0]; // localhost, intranet hosts
    } else {
      let idx = parts.length - 2;
      const tld = parts[parts.length - 1];
      if (parts.length >= 3 && tld.length === 2 && SECOND_LEVEL.has(parts[parts.length - 2])) {
        idx = parts.length - 3;
      }
      label = parts[idx];
    }
    label = label.replace(/[^a-z0-9-]/g, '').replace(/^-+|-+$/g, '');
    return label.slice(0, 24) || 'site';
  }

  function normalizeSettings(raw) {
    const s = Object.assign({}, DEFAULTS, raw || {});
    s.mode = s.mode === 'catchall' ? 'catchall' : 'plus';
    s.base = String(s.base || '').trim().toLowerCase();
    if (s.mode === 'catchall') s.base = s.base.replace(/^@+/, '');
    const n = parseInt(s.suffixLen, 10);
    s.suffixLen = Number.isFinite(n) ? Math.min(10, Math.max(3, n)) : DEFAULTS.suffixLen;
    s.reuse = s.reuse !== false;
    return s;
  }

  function validateSettings(raw) {
    const s = normalizeSettings(raw);
    if (!s.base) {
      return { ok: false, error: s.mode === 'plus' ? 'Enter your email address.' : 'Enter your domain.' };
    }
    if (s.mode === 'plus' && !PLUS_EMAIL_RE.test(s.base)) {
      return { ok: false, error: 'Enter your address without a "+" tag, e.g. you@gmail.com.' };
    }
    if (s.mode === 'catchall' && !DOMAIN_RE.test(s.base)) {
      return { ok: false, error: 'Enter a domain such as example.com (no @ or https://).' };
    }
    return { ok: true, error: '' };
  }

  function isConfigured(raw) {
    return validateSettings(raw).ok;
  }

  function buildAlias(raw, label, suffix) {
    const s = normalizeSettings(raw);
    const tag = label + '.' + (suffix || randomSuffix(s.suffixLen));
    if (s.mode === 'catchall') return tag + '@' + s.base;
    const at = s.base.lastIndexOf('@');
    return s.base.slice(0, at) + '+' + tag + s.base.slice(at);
  }

  function csvCell(v) {
    let s = String(v == null ? '' : v);
    if (/^[=+\-@]/.test(s)) s = "'" + s; // keep spreadsheets from treating it as a formula
    return /[",\n]/.test(s) ? '"' + s.replace(/"/g, '""') + '"' : s;
  }

  function historyToCSV(list) {
    const rows = [['alias', 'site', 'created']].concat(
      list.map((e) => [e.alias, e.host, new Date(e.created).toISOString()])
    );
    return rows.map((r) => r.map(csvCell).join(',')).join('\n') + '\n';
  }

  /* ---------- "this site rejected the address" heuristic ---------- */
  // Used by the content script on short bits of text near an email field.

  const DISPOSABLE_RE = /disposable|temporary (?:e-?mail|address|inbox|domain|account)|throw-?away|burner|temp[\s-]?mail|anonymous e-?mail|fake e-?mail|public e-?mail|free e-?mail provider/i;
  // "address" alone also appears in IP/shipping/billing errors, so it only counts away from those.
  const EMAIL_WORD_RE = /e-?mail|(?<!ip |mac |web |shipping |billing |street |home |postal |mailing )\baddress\b(?! bar)/i;
  const BAD_RE = /invalid|not valid|valid e-?mail|not (?:allowed|accepted|supported|permitted|recogni[sz]ed|available)|isn'?t (?:valid|allowed|supported|accepted)|is not|blocked|banned|prohibited|can(?:no|')t (?:be )?use|use (?:a |an )?(?:different|another|real|permanent|personal|work|business)|try (?:a |another)/i;

  function looksLikeRejection(text) {
    const t = String(text || '');
    if (!t || t.length > 200) return false;
    return DISPOSABLE_RE.test(t) || (EMAIL_WORD_RE.test(t) && BAD_RE.test(t));
  }

  /* ---------- registrable domain, passwords, usernames ---------- */

  // "login.shop.example.co.uk" -> "example.co.uk"; used to match saved logins across subdomains.
  function registrableDomain(hostname) {
    const h = normalizeHost(hostname);
    if (!h || /^[\d.]+$/.test(h) || h.includes(':')) return h;
    const parts = h.split('.').filter(Boolean);
    if (parts.length <= 2) return parts.join('.');
    const tld = parts[parts.length - 1];
    const n = tld.length === 2 && SECOND_LEVEL.has(parts[parts.length - 2]) ? 3 : 2;
    return parts.slice(-n).join('.');
  }

  function randomInt(n) {
    const c = getCrypto();
    const limit = Math.floor(0x100000000 / n) * n; // reject the biased tail
    const buf = new Uint32Array(1);
    do {
      c.getRandomValues(buf);
    } while (buf[0] >= limit);
    return buf[0] % n;
  }

  const PW_SETS = {
    lower: 'abcdefghijkmnopqrstuvwxyz',
    upper: 'ABCDEFGHJKLMNPQRSTUVWXYZ',
    digits: '23456789',
    symbols: '!@#$%&*-_+=?', // conservative: accepted by most password rules
  };

  const PW_DEFAULT = Object.freeze({ length: 18, lower: true, upper: true, digits: true, symbols: true });

  function generatePassword(policy) {
    const o = Object.assign({}, PW_DEFAULT, policy || {});
    let classes = ['lower', 'upper', 'digits', 'symbols'].filter((k) => o[k]);
    if (!classes.length) classes = ['lower', 'digits'];
    const length = Math.min(64, Math.max(8, classes.length, parseInt(o.length, 10) || PW_DEFAULT.length));
    const all = classes.map((k) => PW_SETS[k]).join('');
    const pick = (s) => s[randomInt(s.length)];
    const chars = classes.map((k) => pick(PW_SETS[k]));
    while (chars.length < length) chars.push(pick(all));
    for (let i = chars.length - 1; i > 0; i--) {
      const j = randomInt(i + 1);
      [chars[i], chars[j]] = [chars[j], chars[i]];
    }
    // Some sites reject a leading symbol: make sure the first character is a letter or digit.
    if (PW_SETS.symbols.includes(chars[0])) {
      const k = chars.findIndex((c) => !PW_SETS.symbols.includes(c));
      if (k > 0) [chars[0], chars[k]] = [chars[k], chars[0]];
    }
    return chars.join('');
  }

  function generateUsername() {
    return 'ap_' + randomSuffix(9);
  }

  // Adjust the password policy from a site's complaint ("at least 12 characters", "no special characters"...).
  function escalatePolicy(policy, text, count) {
    const q = Object.assign({}, PW_DEFAULT, policy || {});
    const t = String(text || '');
    const m = t.match(/(\d{1,2})\s*(?:or more\s*)?(?:characters|chars|letters)/i);
    q.length = m ? Math.min(64, Math.max(q.length, parseInt(m[1], 10) + 6)) : Math.min(32, q.length + 4);
    if (
      /(?:no|without|not (?:allowed|permitted)|cannot contain|only (?:letters|alphanumeric)|alphanumeric)[^.]{0,30}(?:special|symbol)|(?:special|symbol)[^.]{0,30}not (?:allowed|permitted|supported)|only letters and numbers|alphanumeric only/i.test(t)
    ) {
      q.symbols = false;
    } else if (/special|symbol|punctuation/i.test(t)) {
      q.symbols = true;
    } else if ((count || 0) >= 2) {
      q.symbols = !q.symbols; // rule not stated: try the other flavour
    }
    if (/upper/i.test(t)) q.upper = true;
    if (/lower/i.test(t)) q.lower = true;
    if (/number|digit/i.test(t)) q.digits = true;
    return q;
  }

  /* ---------- classifying a form error message ---------- */

  const ERR = {
    captcha: /captcha|i'?m not a robot|verify (?:that )?you(?:'re| are) (?:a )?human|human verification|security check/i,
    blocked: /too many (?:attempts|requests|tries|failed|login)|rate.?limit|temporarily (?:locked|blocked|banned|disabled)|account (?:is )?(?:locked|disabled|suspended)|try again in \d|slow down|suspicious activity|unusual activity/i,
    required: /\brequired\b|can'?t be blank|cannot be blank|must not be (?:empty|blank)|is empty/i,
    username: /user ?name|handle|nickname|screen ?name/i,
    usernameBad: /taken|unavailable|exists|in use|not available|invalid|already|not allowed|reserved/i,
    emailTaken: /(?:e-?mail|address).{0,40}(?:already|taken|in use|exists|registered|associated)|(?:already|exists).{0,40}(?:e-?mail|address|account)|account.{0,25}(?:already|exists)/i,
    password: /password.{0,60}(?:must|should|at least|too (?:short|weak|simple|common|long)|characters?|upper|lower|number|digit|special|symbol|strong|complex|contain|include|match)|(?:weak|common) password|passwords? (?:do(?:es)?n'?t|do not) match/i,
    badLogin: /incorrect|invalid (?:password|credentials|login|username|e-?mail)|wrong (?:password|username|e-?mail)|(?:password|credentials).{0,30}(?:not (?:correct|valid|match)|invalid|incorrect|wrong)|no account|(?:couldn'?t|could not|can'?t|cannot|unable to) (?:find|log|sign) |not recogni[sz]ed|doesn'?t match|does not match|unknown (?:user|account)|not found/i,
    transient: /something went wrong|try again|temporar(?:y|ily)|unavailable|network|timed? ?out|server error|oops|unexpected error|internal error|service error|please retry|connection/i,
  };

  const HICCUP_RE = /something went wrong|try again|temporar(?:y|ily) (?:error|problem|issue|unavailable)|server error|oops|unexpected error|internal error|service error|please retry|timed? ?out|network error/i;

  // -> 'captcha' | 'blocked' | 'required' | 'email' | 'username' | 'password' | 'bad-login' | 'transient' | 'unknown'
  function classifyError(text, mode) {
    const t = String(text || '');
    if (ERR.captcha.test(t)) return 'captcha';
    if (ERR.blocked.test(t)) return 'blocked';
    // A plain server hiccup is not about the address: never rotate the email for it.
    if (HICCUP_RE.test(t) && !DISPOSABLE_RE.test(t) && !/e-?mail|address/i.test(t)) return 'transient';
    if (mode === 'signup') {
      if (ERR.username.test(t) && ERR.usernameBad.test(t)) return 'username';
      if (ERR.emailTaken.test(t) || looksLikeRejection(t)) return 'email';
      if (ERR.password.test(t)) return 'password';
      if (ERR.required.test(t)) return 'required';
      if (ERR.badLogin.test(t) && /password/i.test(t)) return 'password';
    } else {
      if (ERR.required.test(t)) return 'required';
      if (ERR.badLogin.test(t) || ERR.password.test(t) || looksLikeRejection(t)) return 'bad-login';
    }
    if (ERR.transient.test(t)) return 'transient';
    return 'unknown';
  }

  /* ---------- auto sign-in settings + storage (chrome.storage) ---------- */

  const AUTO_DEFAULTS = Object.freeze({ submit: true, maxAttempts: 4, signupEmail: 'auto', fillCodes: true, openLinks: true });

  function normalizeAuto(raw) {
    const r = Object.assign({}, AUTO_DEFAULTS, raw || {});
    const n = parseInt(r.maxAttempts, 10);
    return {
      submit: r.submit !== false,
      maxAttempts: Number.isFinite(n) ? Math.min(8, Math.max(1, n)) : AUTO_DEFAULTS.maxAttempts,
      signupEmail: ['auto', 'alias', 'temp'].includes(r.signupEmail) ? r.signupEmail : 'auto',
      fillCodes: r.fillCodes !== false,
      openLinks: r.openLinks !== false,
    };
  }

  async function getAutoSettings() {
    const { autoSettings } = await chrome.storage.sync.get('autoSettings');
    return normalizeAuto(autoSettings);
  }

  async function saveAutoSettings(raw) {
    const s = normalizeAuto(raw);
    await chrome.storage.sync.set({ autoSettings: s });
    return s;
  }

  /* ---------- storage (chrome.storage) ---------- */
  // Settings go in sync storage (your base email follows you between devices).
  // The alias history stays in local storage: it lists the sites you use.

  async function getSettings() {
    const { settings } = await chrome.storage.sync.get('settings');
    return normalizeSettings(settings);
  }

  async function saveSettings(raw) {
    const s = normalizeSettings(raw);
    const v = validateSettings(s);
    if (!v.ok) throw new Error(v.error);
    await chrome.storage.sync.set({ settings: s });
    return s;
  }

  async function getHistory() {
    const { aliases } = await chrome.storage.local.get('aliases');
    return Array.isArray(aliases) ? aliases : [];
  }

  async function findForHost(hostname) {
    const host = normalizeHost(hostname);
    const list = await getHistory();
    return list.find((e) => e.host === host) || null; // newest first
  }

  async function createAlias(raw, hostname) {
    const s = normalizeSettings(raw);
    const v = validateSettings(s);
    if (!v.ok) throw new Error(v.error);
    const host = normalizeHost(hostname);
    const label = siteLabel(host);
    const list = await getHistory();
    const taken = new Set(list.map((e) => e.alias));
    let alias = buildAlias(s, label);
    for (let i = 0; i < 20 && taken.has(alias); i++) alias = buildAlias(s, label);
    const entry = { alias, host, label, created: Date.now() };
    list.unshift(entry);
    await chrome.storage.local.set({ aliases: list });
    return entry;
  }

  async function removeAlias(alias) {
    const list = await getHistory();
    await chrome.storage.local.set({ aliases: list.filter((e) => e.alias !== alias) });
  }

  async function clearHistory() {
    await chrome.storage.local.set({ aliases: [] });
  }

  const api = {
    DEFAULTS,
    ALPHABET,
    randomSuffix,
    normalizeHost,
    siteLabel,
    normalizeSettings,
    validateSettings,
    isConfigured,
    buildAlias,
    historyToCSV,
    looksLikeRejection,
    registrableDomain,
    randomInt,
    generatePassword,
    generateUsername,
    escalatePolicy,
    classifyError,
    normalizeAuto,
    getAutoSettings,
    saveAutoSettings,
    getSettings,
    saveSettings,
    getHistory,
    findForHost,
    createAlias,
    removeAlias,
    clearHistory,
  };

  root.AliasPal = api;
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
})(typeof globalThis !== 'undefined' ? globalThis : self);
