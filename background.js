// AliasPal service worker.
//  - right-click menu entries
//  - the single place that talks to temp-mail providers and holds the vault key,
//    so web pages (and content scripts) never touch either directly.
importScripts('shared.js', 'providers.js', 'temp.js', 'vault.js');

const AP = self.AliasPal;
const temp = self.AliasPalTemp.create();
const vault = self.AliasPalVault.create();

const MENUS = [
  { id: 'aliaspal-auto', title: 'AliasPal: sign in / sign up automatically', type: 'auto-run' },
  { id: 'aliaspal-fill', title: 'AliasPal: fill email with my alias', type: 'fill-alias' },
  { id: 'aliaspal-temp', title: 'AliasPal: fill email with a temp inbox', type: 'fill-temp' },
];

function setupMenu() {
  chrome.contextMenus.removeAll(() => {
    for (const m of MENUS) chrome.contextMenus.create({ id: m.id, title: m.title, contexts: ['editable'] });
  });
}

chrome.runtime.onInstalled.addListener(setupMenu);

chrome.contextMenus.onClicked.addListener((info, tab) => {
  const m = MENUS.find((x) => x.id === info.menuItemId);
  if (!m || !tab || tab.id == null) return;
  chrome.tabs.sendMessage(tab.id, { type: m.type }, { frameId: info.frameId || 0 }).catch(() => {
    // No content script in that frame (e.g. a restricted page).
  });
});

/* ---------- messages from the popup and content scripts ---------- */

// For a page, trust the URL the browser reports, not a value the page could influence.
function hostOf(sender, msg) {
  try {
    if (sender.tab && sender.url) return AP.normalizeHost(new URL(sender.url).hostname);
  } catch {
    // fall through
  }
  return AP.normalizeHost((msg && msg.host) || '');
}

const DENIED = { ok: false, error: 'Not allowed from a web page.' };

async function vaultCall(fn) {
  try {
    return await fn();
  } catch (e) {
    if (e && e.message === 'locked') return { ok: false, locked: true, error: 'The vault is locked.' };
    return { ok: false, error: String((e && e.message) || e) };
  }
}

async function handleVault(msg, sender) {
  const fromPage = Boolean(sender.tab);
  const host = hostOf(sender, msg);

  switch (msg.type) {
    case 'vault-status':
      return { ok: true, ...(await vault.status()) };

    // The only vault read a web page's content script can make: entries for its own site.
    case 'vault-find': {
      const st = await vault.status();
      if (!st.exists) return { ok: true, exists: false, locked: false, entries: [] };
      if (!st.unlocked) return { ok: true, exists: true, locked: true, entries: [] };
      return vaultCall(async () => ({ ok: true, exists: true, locked: false, entries: await vault.findForHost(host) }));
    }

    case 'vault-save':
      return vaultCall(async () => {
        const e = msg.entry || {};
        if (fromPage) e.host = host; // a page can only save logins for itself
        if (fromPage) e.site = host;
        return { ok: true, entry: await vault.save(e) };
      });

    case 'vault-confirm':
    case 'vault-remove':
      return vaultCall(async () => {
        if (fromPage && (await vault.entryHost(msg.id)) !== AP.registrableDomain(host)) return DENIED;
        return msg.type === 'vault-confirm' ? vault.confirm(msg.id) : vault.remove(msg.id);
      });

    // Everything below is for the extension's own popup only.
    case 'vault-setup':
    case 'vault-unlock':
    case 'vault-lock':
    case 'vault-reset':
    case 'vault-list':
    case 'vault-reveal':
      if (fromPage) return DENIED;
      return vaultCall(async () => {
        switch (msg.type) {
          case 'vault-setup':
            return vault.setup(msg.passphrase);
          case 'vault-unlock':
            return vault.unlock(msg.passphrase);
          case 'vault-lock':
            return vault.lock();
          case 'vault-reset':
            return vault.reset();
          case 'vault-list':
            return { ok: true, entries: await vault.list() };
          default:
            return vault.reveal(msg.id);
        }
      });
    default:
      return { ok: false, error: 'Unknown request.' };
  }
}

async function handle(msg, sender) {
  if (msg.type.startsWith('vault-')) return handleVault(msg, sender);
  const host = hostOf(sender, msg);
  switch (msg.type) {
    case 'temp-new':
      return temp.newBox({ host });
    case 'temp-rejected':
      return temp.rejected({ host, address: msg.address, rotations: msg.rotations, manual: Boolean(msg.manual) });
    case 'temp-good':
      return temp.markGood({ host, address: msg.address });
    case 'temp-resume':
      return temp.resume(host);
    case 'temp-list':
      return { ok: true, boxes: await temp.list() };
    case 'temp-messages':
      return temp.messages(msg.address);
    case 'temp-read':
      return temp.read(msg.address, msg.id);
    case 'temp-open-verify':
      return temp.openVerify(msg.address, msg.id);
    case 'temp-code-done':
      return temp.markCode(msg.address, msg.id);
    case 'temp-delete':
      return temp.remove(msg.address);
    case 'temp-status':
      return { ok: true, providers: await temp.status(), settings: await temp.getSettings() };
    case 'temp-key-set':
      if (sender.tab) return DENIED; // popup only; a web page must never be able to set or reach tokens
      return temp.setKey(msg.id, msg.key);
    case 'temp-settings-set':
      return { ok: true, settings: await temp.setSettings(msg.settings) };
    default:
      return { ok: false, error: 'Unknown request.' };
  }
}

chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  if (!msg || typeof msg.type !== 'string' || sender.id !== chrome.runtime.id) return false;
  if (!/^(temp|vault)-/.test(msg.type)) return false;
  handle(msg, sender).then(sendResponse, (e) => sendResponse({ ok: false, error: String((e && e.message) || e) }));
  return true; // keep the channel open for the async response
});
