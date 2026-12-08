/*
 * AliasPal vault: saved logins, encrypted at rest.
 *
 *  - One blob in chrome.storage.local: AES-256-GCM ciphertext of the entry list.
 *  - The key is derived from a passphrase with PBKDF2-SHA256 (600k iterations)
 *    and never stored on disk. After unlocking, it is kept as a JWK in
 *    chrome.storage.session (memory only, extension pages and the service worker
 *    only, cleared when the browser closes) with an 8 hour idle expiry.
 *  - Forget the passphrase and the data cannot be recovered. That is the point.
 *
 * Runs in the service worker. Content scripts never see the key; they ask the
 * background worker for the entries of their own site only.
 */
(function (root) {
  'use strict';

  const KEY_TTL = 8 * 3600e3;
  const MIN_PASSPHRASE = 8;

  function toB64(buf) {
    const b = new Uint8Array(buf);
    let s = '';
    for (let i = 0; i < b.length; i += 0x8000) s += String.fromCharCode.apply(null, b.subarray(i, i + 0x8000));
    return btoa(s);
  }
  const fromB64 = (s) => Uint8Array.from(atob(s), (c) => c.charCodeAt(0));
  const toHex = (u8) => Array.from(u8, (b) => b.toString(16).padStart(2, '0')).join('');

  function chromeArea(name) {
    return {
      get: async (k) => (await chrome.storage[name].get(k))[k],
      set: (k, v) => chrome.storage[name].set({ [k]: v }),
      remove: (k) => chrome.storage[name].remove(k),
    };
  }

  function create(opts) {
    const o = opts || {};
    const cr = o.crypto || root.crypto;
    const subtle = cr.subtle;
    const store = o.store || chromeArea('local');
    const session = o.session || chromeArea('session');
    const iterations = o.iterations || 600000;
    const now = o.now || Date.now;
    const AP = o.AP || root.AliasPal;
    const enc = new TextEncoder();
    const dec = new TextDecoder();

    let chain = Promise.resolve();
    const serial = (fn) => {
      const run = chain.then(fn);
      chain = run.catch(() => {});
      return run;
    };

    /* ---------- crypto ---------- */

    async function deriveKey(passphrase, salt, iter) {
      const base = await subtle.importKey('raw', enc.encode(passphrase), 'PBKDF2', false, ['deriveKey']);
      return subtle.deriveKey(
        { name: 'PBKDF2', salt, iterations: iter, hash: 'SHA-256' },
        base,
        { name: 'AES-GCM', length: 256 },
        true,
        ['encrypt', 'decrypt']
      );
    }

    async function seal(key, entries) {
      const iv = cr.getRandomValues(new Uint8Array(12));
      const ct = await subtle.encrypt({ name: 'AES-GCM', iv }, key, enc.encode(JSON.stringify(entries)));
      return { iv: toB64(iv), data: toB64(ct) };
    }

    async function open(key, blob) {
      const pt = await subtle.decrypt({ name: 'AES-GCM', iv: fromB64(blob.iv) }, key, fromB64(blob.data));
      return JSON.parse(dec.decode(pt));
    }

    async function rememberKey(key) {
      await session.set('vaultKey', { jwk: await subtle.exportKey('jwk', key), expires: now() + KEY_TTL });
    }

    async function currentKey() {
      const k = await session.get('vaultKey');
      if (!k) return null;
      if (k.expires < now()) {
        await session.remove('vaultKey');
        return null;
      }
      return subtle.importKey('jwk', k.jwk, { name: 'AES-GCM' }, true, ['encrypt', 'decrypt']);
    }

    /* ---------- lifecycle ---------- */

    async function status() {
      const exists = Boolean(await store.get('vault'));
      const key = exists ? await currentKey() : null;
      return { exists, unlocked: Boolean(key) };
    }

    function checkPassphrase(p) {
      if (typeof p !== 'string' || p.length < MIN_PASSPHRASE) throw new Error('Use a passphrase of at least ' + MIN_PASSPHRASE + ' characters.');
    }

    function setup(passphrase) {
      return serial(async () => {
        if (await store.get('vault')) throw new Error('A vault already exists.');
        checkPassphrase(passphrase);
        const salt = cr.getRandomValues(new Uint8Array(16));
        const key = await deriveKey(passphrase, salt, iterations);
        const blob = await seal(key, []);
        await store.set('vault', { v: 1, iter: iterations, salt: toB64(salt), iv: blob.iv, data: blob.data });
        await rememberKey(key);
        return { ok: true };
      });
    }

    function unlock(passphrase) {
      return serial(async () => {
        const v = await store.get('vault');
        if (!v) throw new Error('No vault yet. Create one first.');
        const key = await deriveKey(String(passphrase || ''), fromB64(v.salt), v.iter);
        try {
          await open(key, v);
        } catch {
          throw new Error('Wrong passphrase.');
        }
        await rememberKey(key);
        return { ok: true };
      });
    }

    async function lock() {
      await session.remove('vaultKey');
      return { ok: true };
    }

    function reset() {
      return serial(async () => {
        await store.remove('vault');
        await session.remove('vaultKey');
        return { ok: true };
      });
    }

    /* ---------- entries ---------- */

    // Read-modify-write under the key. Throws 'locked' when there is no usable key.
    function withEntries(write, mutate) {
      return serial(async () => {
        const v = await store.get('vault');
        const key = v && (await currentKey());
        if (!key) throw new Error('locked');
        const entries = await open(key, v);
        const result = await mutate(entries);
        if (write) {
          const blob = await seal(key, entries);
          await store.set('vault', Object.assign({}, v, blob));
        }
        await rememberKey(key); // sliding expiry
        return result;
      });
    }

    const hostKey = (h) => AP.registrableDomain(h);

    const clean = (e) => ({
      id: e.id,
      host: e.host,
      site: e.site || '',
      username: e.username || '',
      email: e.email || '',
      password: e.password || '',
      source: e.source || 'manual',
      pending: Boolean(e.pending),
      created: e.created,
      updated: e.updated,
    });

    const publicEntry = (e) => {
      const c = clean(e);
      delete c.password;
      return c;
    };

    function save(input) {
      return withEntries(true, (entries) => {
        const t = now();
        let e = input.id ? entries.find((x) => x.id === input.id) : null;
        if (!e) {
          e = { id: toHex(cr.getRandomValues(new Uint8Array(12))), created: t };
          entries.unshift(e);
        }
        Object.assign(e, {
          host: hostKey(input.host || e.host || ''),
          site: input.site != null ? input.site : e.site,
          username: input.username != null ? input.username : e.username,
          email: input.email != null ? input.email : e.email,
          password: input.password != null ? input.password : e.password,
          source: input.source || e.source || 'manual',
          pending: input.pending != null ? Boolean(input.pending) : Boolean(e.pending),
          updated: t,
        });
        return clean(e);
      });
    }

    const confirm = (id) =>
      withEntries(true, (entries) => {
        const e = entries.find((x) => x.id === id);
        if (e) e.pending = false;
        return { ok: Boolean(e) };
      });

    const remove = (id) =>
      withEntries(true, (entries) => {
        const i = entries.findIndex((x) => x.id === id);
        if (i >= 0) entries.splice(i, 1);
        return { ok: i >= 0 };
      });

    const findForHost = (host) =>
      withEntries(false, (entries) =>
        entries
          .filter((e) => e.host === hostKey(host))
          .sort((a, b) => b.updated - a.updated)
          .map(clean)
      );

    const list = () => withEntries(false, (entries) => entries.slice().sort((a, b) => b.updated - a.updated).map(publicEntry));

    const reveal = (id) =>
      withEntries(false, (entries) => {
        const e = entries.find((x) => x.id === id);
        return e ? { ok: true, password: e.password, username: e.username, email: e.email } : { ok: false };
      });

    const entryHost = (id) =>
      withEntries(false, (entries) => {
        const e = entries.find((x) => x.id === id);
        return e ? e.host : null;
      });

    return { status, setup, unlock, lock, reset, save, confirm, remove, findForHost, list, reveal, entryHost };
  }

  const api = { create };
  root.AliasPalVault = api;
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
})(typeof globalThis !== 'undefined' ? globalThis : self);
