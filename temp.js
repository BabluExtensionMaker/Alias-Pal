/*
 * AliasPal temp-mail engine.
 *
 * Owns the list of inboxes, per-site memory of which provider/domain a site
 * rejected, provider health (cooldowns after failures), and the fallback order.
 * Runs in the service worker; storage and providers are injectable for tests.
 */
(function (root) {
  'use strict';

  const DOMAIN_TTL = 6 * 3600e3; // how long a provider's domain list is cached
  const BOX_CAP = 20;
  const BOX_MAX_AGE = 3 * 24 * 3600e3;
  const HOST_CAP = 300;
  const FAIL_TTL = 30 * 24 * 3600e3; // forget "site X rejected domain Y" after a month
  const HANDLED_CAP = 200; // mails whose code was pasted / link opened
  const OPEN_CAP_PER_BOX = 3; // verification links opened automatically per inbox

  function chromeStore(area) {
    return {
      get: async (k) => (await chrome.storage[area].get(k))[k],
      set: (k, v) => chrome.storage[area].set({ [k]: v }),
    };
  }

  function randomInt(n) {
    const c = typeof crypto !== 'undefined' && crypto.getRandomValues ? crypto : require('crypto').webcrypto;
    return c.getRandomValues(new Uint32Array(1))[0] % n;
  }

  function shuffle(a) {
    for (let i = a.length - 1; i > 0; i--) {
      const j = randomInt(i + 1);
      [a[i], a[j]] = [a[j], a[i]];
    }
    return a;
  }

  function create(opts) {
    const o = opts || {};
    const now = o.now || Date.now;
    const store = o.store || chromeStore('local');
    const P = o.providers || root.AliasPalProviders.create({ getKey: async (id) => ((await store.get('tempKeys')) || {})[id] || '' });
    const syncStore = o.syncStore || chromeStore('sync');
    const openTab = o.openTab || ((url) => chrome.tabs.create({ url, active: true }));
    const pickVerify = o.pickVerifyLink || ((text, links) => root.AliasPalProviders.pickVerifyLink(text, links));

    /* ---------- storage helpers ---------- */

    // Serialize read-modify-write cycles so concurrent messages can't clobber each other.
    let chain = Promise.resolve();
    function update(key, fallback, mutate) {
      const run = chain.then(async () => {
        const cur = (await store.get(key)) ?? fallback();
        const out = await mutate(cur);
        await store.set(key, cur);
        return out;
      });
      chain = run.catch(() => {});
      return run;
    }

    const keyFor = (p, domain) => p.id + '|' + (p.fixedDomain ? '*' : domain);

    /* ---------- settings ---------- */

    function normalizeSettings(raw) {
      const r = raw || {};
      const enabled = {};
      for (const p of P.list) enabled[p.id] = r.enabled && r.enabled[p.id] !== undefined ? r.enabled[p.id] !== false : !p.defaultOff;
      const n = parseInt(r.maxAttempts, 10);
      return {
        enabled,
        autoRotate: r.autoRotate !== false,
        maxAttempts: Number.isFinite(n) ? Math.min(8, Math.max(1, n)) : 4,
      };
    }

    async function getSettings() {
      return normalizeSettings(await syncStore.get('tempSettings'));
    }

    async function setSettings(raw) {
      const s = normalizeSettings(raw);
      await syncStore.set('tempSettings', s);
      return s;
    }

    /* ---------- health ---------- */

    async function noteFail(id, err) {
      await update('tempHealth', () => ({}), (h) => {
        const e = h[id] || (h[id] = { fails: 0 });
        e.fails = (e.fails || 0) + 1;
        e.lastError = String((err && err.message) || err).slice(0, 120);
        e.lastFailAt = now();
        if (err && err.status === 429) e.until = now() + 60e3;
        else if (e.fails >= 3) e.until = now() + 5 * 60e3;
      });
    }

    async function noteOk(id) {
      await update('tempHealth', () => ({}), (h) => {
        h[id] = { fails: 0, lastOkAt: now() };
      });
    }

    /* ---------- candidates ---------- */

    async function getDomains(p) {
      const cache = (await store.get('tempDomains')) || {};
      const c = cache[p.id];
      if (c && now() - c.at < DOMAIN_TTL && c.domains.length) return c.domains;
      const domains = await p.listDomains();
      if (!domains.length) throw new Error('no domains offered');
      await update('tempDomains', () => ({}), (m) => {
        m[p.id] = { at: now(), domains };
      });
      return domains;
    }

    async function hostMemory(host) {
      const all = (await store.get('tempHosts')) || {};
      return all[host] || { failed: {}, good: null };
    }

    async function buildCandidates(host, settings) {
      const mem = await hostMemory(host);
      const health = (await store.get('tempHealth')) || {};
      const isFailed = (p, d) => {
        const t = mem.failed[keyFor(p, d)];
        return Boolean(t) && now() - t < FAIL_TTL;
      };

      const lists = await Promise.all(
        P.list.map(async (p) => {
          if (!settings.enabled[p.id]) return [];
          if (p.needsKey && !(await p.isReady())) return [];
          if (health[p.id] && health[p.id].until > now()) return [];
          let domains;
          try {
            domains = p.fixedDomain ? [null] : await getDomains(p);
          } catch (e) {
            await noteFail(p.id, e);
            return [];
          }
          return shuffle(domains.slice())
            .filter((d) => !isFailed(p, d))
            .map((d) => ({ p, domain: d }));
        })
      );

      // Round-robin across providers in their listed order: each provider gets one try before any gets a second.
      // Domains a site already refused count as that provider's earlier tries, so the order holds across rotations.
      const refused = (p) => Object.keys(mem.failed).filter((k) => k.startsWith(p.id + '|') && isFailed(p, k.slice(p.id.length + 1) === '*' ? null : k.slice(p.id.length + 1))).length;
      const ranked = [];
      lists.forEach((l, pi) => {
        const base = l.length ? refused(l[0].p) : 0;
        l.forEach((c, j) => ranked.push({ c, rank: base + j, pi }));
      });
      ranked.sort((a, b) => a.rank - b.rank || a.pi - b.pi);
      const out = ranked.map((r) => r.c);
      // Order is fixed on purpose: providers are tried in the order they are listed.
      return out;
    }

    /* ---------- boxes ---------- */

    const publicBox = (b) => ({
      address: b.address,
      providerId: b.providerId,
      providerName: b.providerName,
      domain: b.domain,
      created: b.created,
      expiresAt: b.expiresAt,
      host: b.host,
      pollMs: (P.byId[b.providerId] || {}).pollMs || 8000,
    });

    async function findBox(address) {
      const list = (await store.get('tempBoxes')) || [];
      return list.find((b) => b.address === address) || null;
    }

    async function saveBox(box) {
      await update('tempBoxes', () => [], (list) => {
        const i = list.findIndex((b) => b.address === box.address);
        if (i >= 0) list[i] = box;
      });
    }

    async function dropBox(box) {
      await update('tempBoxes', () => [], (list) => {
        const i = list.findIndex((b) => b.address === box.address);
        if (i >= 0) list.splice(i, 1);
      });
      const p = P.byId[box.providerId];
      if (p) {
        try {
          await p.deleteBox(box);
        } catch {
          // Best effort: the provider expires inboxes by itself.
        }
      }
    }

    function prune(list) {
      const t = now();
      for (let i = list.length - 1; i >= 0; i--) {
        if (t - list[i].created > BOX_MAX_AGE) list.splice(i, 1);
      }
      if (list.length > BOX_CAP) list.length = BOX_CAP;
    }

    async function newBox(args) {
      const host = (args && args.host) || '';
      const settings = await getSettings();
      const usable = [];
      for (const p of P.list) if (settings.enabled[p.id] && (!p.needsKey || (await p.isReady()))) usable.push(p);
      if (!usable.length) {
        return { ok: false, error: 'No providers are turned on. Enable at least one in the popup (TempMail.co also needs an API token).', attempts: [] };
      }
      const candidates = await buildCandidates(host, settings);
      const attempts = [];
      const brokenThisRun = new Set();

      for (const c of candidates) {
        // A provider that errors out never uses up the user's attempts: every provider gets a go.
        // Only per-domain refusals (422) are capped.
        if (attempts.filter((a) => a.domainOnly).length >= settings.maxAttempts) break;
        if (brokenThisRun.has(c.p.id)) continue;
        try {
          const made = await c.p.createBox({ domain: c.domain });
          const box = {
            providerId: c.p.id,
            providerName: c.p.name,
            address: made.address,
            domain: made.domain || c.domain || '',
            secret: made.secret,
            created: now(),
            expiresAt: made.ttlMs ? now() + made.ttlMs : null,
            host,
          };
          await update('tempBoxes', () => [], (list) => {
            list.unshift(box);
            prune(list);
          });
          await noteOk(c.p.id);
          attempts.push({ provider: c.p.name, domain: box.domain, ok: true });
          return { ok: true, box: publicBox(box), attempts };
        } catch (e) {
          attempts.push({ provider: c.p.name, domain: c.domain || '', ok: false, error: e.message, domainOnly: e.status === 422 });
          await noteFail(c.p.id, e);
          if (e.status !== 422) brokenThisRun.add(c.p.id); // 422 = this address/domain only
        }
      }
      return {
        ok: false,
        exhausted: true,
        error: attempts.length
          ? 'Every provider failed to create an inbox.'
          : 'No provider has an untried domain left for this site.',
        attempts,
      };
    }

    /* ---------- public operations ---------- */

    // The site refused `address`: remember that for this host, drop the box, try the next one.
    async function rejected(args) {
      const host = args.host || '';
      const rotations = args.rotations || 0;
      const settings = await getSettings();
      const box = await findBox(args.address);
      if (box) {
        const p = P.byId[box.providerId];
        if (p) {
          await update('tempHosts', () => ({}), (m) => {
            const e = m[host] || (m[host] = { failed: {}, good: null });
            const k = keyFor(p, box.domain);
            e.failed[k] = now();
            if (e.good === k) e.good = null;
            const hosts = Object.keys(m);
            if (hosts.length > HOST_CAP) delete m[hosts[0]];
          });
        }
        await dropBox(box);
      }
      if (!args.manual) {
        if (!settings.autoRotate) return { ok: false, disabled: true, error: 'Auto-rotate is off.' };
        if (rotations + 1 >= settings.maxAttempts) {
          return { ok: false, exhausted: true, error: 'Reached the limit of ' + settings.maxAttempts + ' attempts.' };
        }
      }
      return newBox({ host });
    }

    async function markGood(args) {
      const box = await findBox(args.address);
      const p = box && P.byId[box.providerId];
      if (!p) return { ok: false };
      await update('tempHosts', () => ({}), (m) => {
        const e = m[args.host] || (m[args.host] = { failed: {}, good: null });
        e.good = keyFor(p, box.domain);
      });
      return { ok: true };
    }

    async function list() {
      const boxes = (await store.get('tempBoxes')) || [];
      return boxes.map(publicBox);
    }

    async function messages(address) {
      const box = await findBox(address);
      if (!box) return { ok: false, error: 'Inbox not found.' };
      if (box.expiresAt && box.expiresAt < now()) return { ok: false, expired: true, error: 'This inbox has expired.' };
      const p = P.byId[box.providerId];
      try {
        const msgs = await p.listMessages(box);
        await saveBox(box); // the adapter may have refreshed a token
        msgs.sort((a, b) => b.date - a.date);
        return { ok: true, messages: msgs, pollMs: p.pollMs };
      } catch (e) {
        return { ok: false, error: e.message };
      }
    }

    async function read(address, id) {
      const box = await findBox(address);
      if (!box) return { ok: false, error: 'Inbox not found.' };
      try {
        const msg = await P.byId[box.providerId].readMessage(box, id);
        await saveBox(box);
        const done = ((await store.get('tempHandled')) || {})[address + '|' + id] || {};
        return {
          ok: true,
          message: msg,
          codes: msg.codes,
          links: msg.links,
          codeDone: Boolean(done.code),
          hasVerifyLink: Boolean(pickVerify(msg.text, msg.links)),
        };
      } catch (e) {
        return { ok: false, error: e.message };
      }
    }

    function trimHandled(m) {
      const keys = Object.keys(m).sort((a, b) => (m[a].at || 0) - (m[b].at || 0));
      while (keys.length > HANDLED_CAP) delete m[keys.shift()];
    }

    // The code from this mail was pasted into a page; don't paste it again after a reload.
    async function markCode(address, id) {
      const k = String(address) + '|' + String(id);
      await update('tempHandled', () => ({}), (m) => {
        const e = m[k] || (m[k] = {});
        e.code = true;
        e.at = now();
        trimHandled(m);
      });
      return { ok: true };
    }

    // Open the verification link of one mail in a new tab. The link is read here, from the mail itself,
    // never taken from a web page. Each mail opens at most once and each inbox at most OPEN_CAP_PER_BOX times.
    async function openVerify(address, id) {
      address = String(address);
      id = String(id);
      const box = await findBox(address);
      if (!box) return { ok: false, error: 'Inbox not found.' };
      let msg;
      try {
        msg = await P.byId[box.providerId].readMessage(box, id);
        await saveBox(box);
      } catch (e) {
        return { ok: false, error: e.message };
      }
      const link = pickVerify(msg.text, msg.links);
      if (!link) return { ok: true, opened: false };
      const k = address + '|' + id;
      const claimed = await update('tempHandled', () => ({}), (m) => {
        if (m[k] && m[k].link) return false;
        const opened = Object.keys(m).filter((x) => x.startsWith(address + '|') && m[x].link).length;
        if (opened >= OPEN_CAP_PER_BOX) return false;
        const e = m[k] || (m[k] = {});
        e.link = true; // claimed before opening, so two pages watching one inbox cannot both open it
        e.at = now();
        trimHandled(m);
        return true;
      });
      if (!claimed) return { ok: true, opened: false, already: true };
      try {
        await openTab(link.url);
      } catch (e) {
        await update('tempHandled', () => ({}), (m) => {
          if (m[k]) delete m[k].link;
        });
        return { ok: false, error: e.message };
      }
      return { ok: true, opened: true, host: link.host };
    }

    async function remove(address) {
      const box = await findBox(address);
      if (box) await dropBox(box);
      return { ok: true };
    }

    async function status() {
      const settings = await getSettings();
      const health = (await store.get('tempHealth')) || {};
      return Promise.all(P.list.map(async (p) => {
        const h = health[p.id] || {};
        return {
          id: p.id,
          name: p.name,
          homepage: p.homepage,
          note: p.note || '',
          enabled: settings.enabled[p.id],
          needsKey: Boolean(p.needsKey),
          hasKey: p.needsKey ? await p.isReady() : true,
          coolingDown: Boolean(h.until && h.until > now()),
          lastError: h.fails ? h.lastError || '' : '',
          lastOkAt: h.lastOkAt || 0,
        };
      }));
    }

    // After a form submit reloads the page, the content script asks for the inbox it was using on this site.
    async function resume(host) {
      const boxes = (await store.get('tempBoxes')) || [];
      const t = now();
      const b = boxes.find((x) => x.host === host && t - x.created < 20 * 60e3 && !(x.expiresAt && x.expiresAt < t));
      return b ? { ok: true, box: publicBox(b) } : { ok: false };
    }

    // API tokens for providers that need an account. Never returned to callers, only stored.
    async function setKey(id, key) {
      const p = P.list.find((x) => x.id === id && x.needsKey);
      if (!p) return { ok: false, error: 'That provider does not use a token.' };
      const k = String(key || '').trim();
      if (k && (k.length < 16 || k.length > 400 || /\s/.test(k))) return { ok: false, error: 'That does not look like an API token.' };
      await update('tempKeys', () => ({}), (m) => {
        if (k) m[id] = k;
        else delete m[id];
      });
      await update('tempHealth', () => ({}), (h) => {
        delete h[id];
      });
      return { ok: true, hasKey: Boolean(k) };
    }

    return { setKey, getSettings, setSettings, newBox, rejected, markGood, list, messages, read, markCode, openVerify, remove, status, resume };
  }

  const api = { create };
  root.AliasPalTemp = api;
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
})(typeof globalThis !== 'undefined' ? globalThis : self);
