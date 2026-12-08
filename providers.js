/*
 * AliasPal temp-mail providers.
 *
 * Every provider is an adapter with the same small interface, so the engine in
 * temp.js can treat them interchangeably and fall back from one to the next:
 *
 *   id, name, homepage, fixedDomain, pollMs
 *   listDomains()            -> string[]      (empty for fixed-domain providers)
 *   createBox({ domain })    -> { address, domain, secret, ttlMs }
 *   listMessages(box)        -> [{ id, from, subject, intro, date, seen }]
 *   readMessage(box, id)     -> { id, from, subject, date, text, codes, links }
 *   deleteBox(box)           -> void
 *
 * To add a provider, write one more adapter and push it onto `list` in create().
 * Plain script (no modules) so it loads in the service worker and in Node tests.
 */
(function (root) {
  'use strict';

  const TIMEOUT_MS = 10000;

  class ProviderError extends Error {
    constructor(message, status) {
      super(message);
      this.name = 'ProviderError';
      this.status = status || 0;
    }
  }

  /* ---------- text helpers ---------- */

  const NAMED = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ' };

  function decodeEntities(s) {
    return String(s == null ? '' : s).replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (m, e) => {
      if (e[0] === '#') {
        const n = e[1].toLowerCase() === 'x' ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10);
        return Number.isFinite(n) && n > 0 && n <= 0x10ffff ? String.fromCodePoint(n) : m;
      }
      const v = NAMED[e.toLowerCase()];
      return v === undefined ? m : v;
    });
  }

  function extractHrefs(html) {
    const out = [];
    const re = /<a\b[^>]*?\shref\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/gi;
    let m;
    while ((m = re.exec(String(html || '')))) out.push(decodeEntities(m[1] || m[2] || m[3] || '').trim());
    return out;
  }

  // Regex-based on purpose: the service worker has no DOM. The result is only
  // ever shown with textContent, never as HTML.
  function htmlToText(html) {
    let s = String(html || '');
    s = s.replace(/<(script|style|head)\b[\s\S]*?<\/\1>/gi, '');
    s = s.replace(/<a\b[^>]*?\shref\s*=\s*(?:"([^"]*)"|'([^']*)')[^>]*>([\s\S]*?)<\/a>/gi, (m, a, b, inner) => {
      const href = decodeEntities(a || b || '').trim();
      const label = decodeEntities(inner.replace(/<[^>]+>/g, '')).trim();
      return label && label !== href ? label + ' (' + href + ')' : href;
    });
    s = s.replace(/<br\s*\/?>|<\/(?:p|div|tr|li|h[1-6]|table)>/gi, '\n');
    s = s.replace(/<[^>]+>/g, '');
    s = decodeEntities(s);
    return s.replace(/[ \t ]+/g, ' ').replace(/ *\n */g, '\n').replace(/\n{3,}/g, '\n\n').trim();
  }

  function extractCodes(subject, text) {
    const hay = String(subject || '') + '\n' + String(text || '');
    const found = [];
    const push = (raw) => {
      const c = String(raw).replace(/[ -]/g, '');
      if (/^\d{4,8}$/.test(c) && !found.includes(c)) found.push(c);
    };
    let m;
    const after = /(?:code|otp|passcode|pin|verification|security)[^\d\n]{0,40}?(\d{3}[ -]\d{3}|\d{4,8})(?!\d)/gi;
    while ((m = after.exec(hay))) push(m[1]);
    const before = /(?<!\d)(\d{4,8})(?!\d)\s+(?:is|as)\s+your\s+[a-z ]{0,25}(?:code|otp|passcode|pin)/gi;
    while ((m = before.exec(hay))) push(m[1]);
    return found.slice(0, 3);
  }

  function extractLinks(text, html) {
    const urls = extractHrefs(html);
    const re = /https?:\/\/[^\s<>"'\])]+/gi;
    let m;
    while ((m = re.exec(String(text || '')))) urls.push(m[0].replace(/[.,;:!?]+$/, ''));
    const seen = new Set();
    const out = [];
    for (const raw of urls) {
      let u;
      try {
        u = new URL(raw);
      } catch {
        continue;
      }
      if (u.protocol !== 'http:' && u.protocol !== 'https:') continue;
      if (seen.has(u.href)) continue;
      seen.add(u.href);
      out.push({
        url: u.href,
        host: u.hostname,
        important: /verif|confirm|activat|magic|token|auth|reset|sign-?in|login|otp|code/i.test(u.href),
      });
    }
    out.sort((a, b) => (b.important ? 1 : 0) - (a.important ? 1 : 0));
    return out.slice(0, 20);
  }

  // The one link in a mail that confirms the address or account, or null. A link counts when its path/query
  // or the visible label next to it says verify/confirm/activate. Reset, unsubscribe and footer links never count.
  const VERIFY_RE = /verif|confirm|activat|validate/i;
  const NOT_VERIFY_RE = /unsubscri|opt-?out|reset|forgot|password|privacy|terms|policy|\bhelp\b|support|preference|manage|view[- ]?(?:in|online)|browser|facebook|twitter|instagram|linkedin|youtube|play\.google|apps\.apple/i;

  function pickVerifyLink(text, links) {
    const labels = new Map(); // href -> the words shown for it ("Verify email (https://...)" in htmlToText output)
    const re = /([^\n()]{2,80}?)\s*\((https?:\/\/[^\s)]+)\)/g;
    let m;
    while ((m = re.exec(String(text || '')))) {
      try {
        const k = new URL(m[2]).href;
        if (!labels.has(k)) labels.set(k, m[1].trim());
      } catch {
        // not a URL
      }
    }
    let best = null;
    let bestScore = 0;
    for (const l of links || []) {
      let u;
      try {
        u = new URL(l.url);
      } catch {
        continue;
      }
      const label = labels.get(u.href) || '';
      if (NOT_VERIFY_RE.test(label) || NOT_VERIFY_RE.test(u.hostname + u.pathname)) continue;
      const score = (VERIFY_RE.test(u.pathname + u.search) ? 2 : 0) + (VERIFY_RE.test(label) ? 3 : 0);
      if (score > bestScore) {
        best = l;
        bestScore = score;
      }
    }
    return best;
  }

  function analyze(subject, text, html) {
    return { codes: extractCodes(subject, text), links: extractLinks(text, html) };
  }

  /* ---------- http ---------- */

  function makeHttp(fetchImpl) {
    return async function http(url, opts) {
      const o = opts || {};
      const ctrl = new AbortController();
      const timer = setTimeout(() => ctrl.abort(), TIMEOUT_MS);
      try {
        const res = await fetchImpl(url, {
          method: o.method || 'GET',
          headers: o.headers,
          body: o.body === undefined ? undefined : JSON.stringify(o.body),
          signal: ctrl.signal,
          credentials: o.credentials || 'omit',
          cache: 'no-store',
        });
        const raw = await res.text();
        if (!res.ok) throw new ProviderError('HTTP ' + res.status, res.status);
        if (!raw) return null;
        try {
          return JSON.parse(raw);
        } catch {
          throw new ProviderError('unexpected (non-JSON) response');
        }
      } catch (e) {
        if (e instanceof ProviderError) throw e;
        if (e && e.name === 'AbortError') throw new ProviderError('timed out');
        throw new ProviderError('network error: ' + ((e && e.message) || e));
      } finally {
        clearTimeout(timer);
      }
    };
  }

  const randomLocal = (len) => root.AliasPal.randomSuffix(len);

  /* ---------- mail.tm family (mail.tm and mail.gw share one REST API) ---------- */

  function hydraList(j) {
    if (Array.isArray(j)) return j;
    if (j && Array.isArray(j['hydra:member'])) return j['hydra:member'];
    if (j && Array.isArray(j.member)) return j.member;
    return [];
  }

  function mailTmFamily(def, http) {
    const base = def.base;
    const jsonHeaders = { 'Content-Type': 'application/json', Accept: 'application/json' };
    const authHeaders = (box) => ({ Accept: 'application/json', Authorization: 'Bearer ' + box.secret.token });

    async function login(box) {
      const tok = await http(base + '/token', {
        method: 'POST',
        headers: jsonHeaders,
        body: { address: box.address, password: box.secret.password },
      });
      if (!tok || !tok.token) throw new ProviderError('no token returned');
      box.secret.token = tok.token;
      if (tok.id) box.secret.accountId = tok.id;
    }

    // Authenticated call; on 401 log in again once (tokens can lapse) and retry.
    async function authed(box, path, extra) {
      const go = () => http(base + path, Object.assign({ headers: authHeaders(box) }, extra));
      try {
        return await go();
      } catch (e) {
        if (e.status !== 401) throw e;
        await login(box);
        return go();
      }
    }

    return {
      id: def.id,
      name: def.name,
      homepage: def.homepage,
      note: def.note || '',
      defaultOff: Boolean(def.defaultOff),
      fixedDomain: false,
      pollMs: 5000,

      async listDomains() {
        const j = await http(base + '/domains?page=1', { headers: { Accept: 'application/json' } });
        return hydraList(j)
          .filter((d) => d && d.domain && d.isActive !== false && d.isPrivate !== true)
          .map((d) => String(d.domain).toLowerCase());
      },

      async createBox({ domain }) {
        if (!domain) throw new ProviderError('no domain available');
        const address = 't' + randomLocal(11) + '@' + domain;
        const password = randomLocal(20);
        await http(base + '/accounts', { method: 'POST', headers: jsonHeaders, body: { address, password } });
        const box = { address, secret: { password, token: '', accountId: '' } };
        await login(box);
        return { address, domain, secret: box.secret, ttlMs: null };
      },

      async listMessages(box) {
        const j = await authed(box, '/messages?page=1');
        return hydraList(j).map((m) => ({
          id: String(m.id),
          from: (m.from && (m.from.address || m.from.name)) || '',
          subject: String(m.subject || ''),
          intro: String(m.intro || ''),
          date: Date.parse(m.createdAt) || 0,
          seen: Boolean(m.seen),
        }));
      },

      async readMessage(box, id) {
        const m = await authed(box, '/messages/' + encodeURIComponent(id));
        if (!m) throw new ProviderError('empty message');
        const html = Array.isArray(m.html) ? m.html.join('\n') : String(m.html || '');
        const text = m.text ? String(m.text) : htmlToText(html);
        const subject = String(m.subject || '');
        return Object.assign(
          { id: String(m.id || id), from: (m.from && (m.from.address || m.from.name)) || '', subject, date: Date.parse(m.createdAt) || 0, text },
          analyze(subject, text, html)
        );
      },

      async deleteBox(box) {
        if (!box.secret.accountId) return;
        await authed(box, '/accounts/' + encodeURIComponent(box.secret.accountId), { method: 'DELETE' });
      },
    };
  }

  /* ---------- Guerrilla Mail ---------- */

  function guerrilla(http) {
    const ENDPOINT = 'https://api.guerrillamail.com/ajax.php';
    const common = { ip: '127.0.0.1', agent: 'AliasPal' };
    const call = (params) =>
      http(ENDPOINT + '?' + new URLSearchParams(Object.assign({}, common, params)).toString(), { credentials: 'include' });

    return {
      id: 'guerrilla',
      name: 'Guerrilla Mail',
      homepage: 'https://www.guerrillamail.com',
      note: 'Inboxes last about 60 minutes.',
      fixedDomain: true, // the provider picks the domain
      pollMs: 10000, // their docs ask clients not to poll aggressively

      async listDomains() {
        return [];
      },

      async createBox() {
        const a = await call({ f: 'get_email_address', lang: 'en' });
        if (!a || !a.email_addr || !a.sid_token) throw new ProviderError('no session returned');
        let address = a.email_addr;
        const sid = a.sid_token;
        try {
          // Swap the default (guessable) name for a random one.
          const s = await call({ f: 'set_email_user', email_user: randomLocal(12), lang: 'en', sid_token: sid });
          if (s && s.email_addr) address = s.email_addr;
        } catch {
          // keep the default address
        }
        return { address, domain: address.split('@')[1] || '', secret: { sid }, ttlMs: 60 * 60 * 1000 };
      },

      async listMessages(box) {
        const j = await call({ f: 'check_email', seq: '0', sid_token: box.secret.sid });
        const list = j && Array.isArray(j.list) ? j.list : [];
        return list
          .filter((m) => !/@guerrillamail\.com$/i.test(String(m.mail_from || ''))) // their welcome mail
          .map((m) => ({
            id: String(m.mail_id),
            from: decodeEntities(m.mail_from),
            subject: decodeEntities(m.mail_subject),
            intro: decodeEntities(m.mail_excerpt),
            date: (Number(m.mail_timestamp) || 0) * 1000,
            seen: m.mail_read === 1 || m.mail_read === '1' || m.mail_read === true,
          }));
      },

      async readMessage(box, id) {
        const m = await call({ f: 'fetch_email', email_id: id, sid_token: box.secret.sid });
        if (!m || m.mail_body == null) throw new ProviderError('empty message');
        const html = String(m.mail_body);
        const text = htmlToText(html);
        const subject = decodeEntities(m.mail_subject);
        return Object.assign(
          { id: String(id), from: decodeEntities(m.mail_from), subject, date: (Number(m.mail_timestamp) || 0) * 1000, text },
          analyze(subject, text, html)
        );
      },

      async deleteBox(box) {
        await call({ f: 'forget_me', site: 'guerrillamail.com', email_addr: box.address, sid_token: box.secret.sid });
      },
    };
  }

  /* ---------- TempMail.co (needs a free account's API token) ---------- */

  function tempmailco(http, getKey) {
    const base = 'https://api.tempmail.co/v1';
    const headers = async () => {
      const key = await getKey('tempmailco');
      if (!key) throw new ProviderError('no API token set', 401);
      return { Accept: 'application/json', Authorization: 'Bearer ' + key };
    };
    const rows = (j) => (j && Array.isArray(j.data) ? j.data : []);
    const enc = encodeURIComponent;

    return {
      id: 'tempmailco',
      name: 'TempMail.co',
      homepage: 'https://www.tempmail.co',
      note: 'Needs the API token from your free tempmail.co account. Written from their docs, not tested against the live service.',
      fixedDomain: true, // the provider picks the address
      needsKey: true,
      pollMs: 5000, // their limit is 5 requests per second
      async isReady() {
        return Boolean(await getKey('tempmailco'));
      },
      async listDomains() {
        return [];
      },
      async createBox() {
        const j = await http(base + '/addresses', { method: 'POST', headers: await headers() });
        const d = j && j.data;
        if (!d || !d.email) throw new ProviderError('no address returned');
        const address = String(d.email).toLowerCase();
        return { address, domain: address.split('@')[1] || '', secret: {}, ttlMs: Date.parse(d.expires_at) ? Date.parse(d.expires_at) - Date.now() : null };
      },
      async listMessages(box) {
        const j = await http(base + '/addresses/' + enc(box.address) + '/emails', { headers: await headers() });
        return rows(j).map((m) => ({
          id: String(m.uuid),
          from: String(m.from || ''),
          subject: String(m.subject || ''),
          intro: '',
          date: Date.parse(m.created_at) || 0,
          seen: false,
        }));
      },
      async readMessage(box, id) {
        const j = await http(base + '/emails/' + enc(id), { headers: await headers() });
        const m = j && j.data;
        if (!m) throw new ProviderError('empty message');
        const body = String(m.body || '');
        const looksHtml = /<\/?[a-z][\s\S]*>/i.test(body);
        const text = looksHtml ? htmlToText(body) : body;
        const subject = String(m.subject || '');
        return Object.assign({ id: String(m.uuid || id), from: String(m.from || ''), subject, date: Date.parse(m.created_at) || 0, text }, analyze(subject, text, looksHtml ? body : ''));
      },
      async deleteBox(box) {
        await http(base + '/addresses/' + enc(box.address), { method: 'DELETE', headers: await headers() });
      },
    };
  }

  /* ---------- registry ---------- */

  function create(opts) {
    const fetchImpl = (opts && opts.fetch) || ((...a) => root.fetch(...a)); // late-bound so tests can swap it
    const http = makeHttp(fetchImpl);
    const getKey = (opts && opts.getKey) || (async () => '');
    // Fallback order: TempMail.co, then Mail.tm, then Mail.gw (off by default), Guerrilla Mail last.
    const list = [
      tempmailco(http, getKey),
      mailTmFamily({ id: 'mailtm', name: 'Mail.tm', homepage: 'https://mail.tm', base: 'https://api.mail.tm' }, http),
      mailTmFamily(
        {
          id: 'mailgw',
          name: 'Mail.gw',
          homepage: 'https://mail.gw',
          base: 'https://api.mail.gw',
          note: 'Assumed to use the same API as Mail.tm. Not verified. Off by default.',
          defaultOff: true,
        },
        http
      ),
      guerrilla(http),
    ];
    const byId = {};
    for (const p of list) byId[p.id] = p;
    return { list, byId };
  }

  const api = { ProviderError, create, decodeEntities, htmlToText, extractCodes, extractLinks, extractHrefs, pickVerifyLink, analyze };
  root.AliasPalProviders = api;
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
})(typeof globalThis !== 'undefined' ? globalThis : self);
