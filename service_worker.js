// Game RAM Saver (MV3)
// Policy (modified):
// - While enabled, keep ONLY ONE "managed" tab alive.
// - "Whitelist" means PROTECTED domains that are NEVER unloaded/discarded.
// - On enable: discard background managed tabs (not whitelisted).
// - On tab switch: reload new managed tab if discarded; discard previous managed alive tab.
// - On Chrome focus lost: discard managed alive tab.
// - On Chrome focus gained: reload active managed tab if discarded.
// - On disable: restore all tabs discarded by the extension.

const K_ENABLED = "enabled";
const K_ALIVE = "alive"; // { tabId, windowId } or null
const K_DISCARDED = "discardedByExt"; // { [tabId]: true }
const K_LAST_ACTION = "lastActionAt"; // { [key]: timestamp }
const K_WHITELIST = "whitelistDomains"; // protected domains: ["example.com"]

const COOLDOWN_MS = 800;

// Default protected domains (edit later in popup)
const DEFAULT_WHITELIST = [""];

function now() {
  return Date.now();
}

async function getStore(keys) {
  return await chrome.storage.local.get(keys);
}

async function setStore(obj) {
  await chrome.storage.local.set(obj);
}

function isSpecialUrl(url) {
  if (!url || typeof url !== "string") return true;
  return (
    url.startsWith("chrome://") ||
    url.startsWith("chrome-extension://") ||
    url.startsWith("edge://") ||
    url.startsWith("about:") ||
    url.startsWith("file://")
  );
}

function getHostname(url) {
  try {
    return new URL(url).hostname || "";
  } catch {
    return "";
  }
}

function domainMatches(hostname, domain) {
  // exact match or subdomain match: a.b.example.com matches example.com
  return hostname === domain || hostname.endsWith("." + domain);
}

async function getWhitelist() {
  const { [K_WHITELIST]: wl } = await getStore([K_WHITELIST]);
  if (Array.isArray(wl) && wl.length > 0) return wl;
  return DEFAULT_WHITELIST;
}

async function isWhitelistedUrl(url) {
  if (!url || isSpecialUrl(url)) return false;
  const host = getHostname(url);
  if (!host) return false;
  const wl = await getWhitelist();
  return wl.some(d => domainMatches(host, d));
}

async function updateActionUI(enabled) {
  await chrome.action.setTitle({
    title: enabled ? "Game RAM Saver (ON)" : "Game RAM Saver (OFF)"
  });
}

async function getEnabled() {
  const { [K_ENABLED]: enabled } = await getStore([K_ENABLED]);
  return Boolean(enabled);
}

async function setEnabled(enabled) {
  await setStore({ [K_ENABLED]: Boolean(enabled) });
  await updateActionUI(Boolean(enabled));
}

async function getAlive() {
  const { [K_ALIVE]: alive } = await getStore([K_ALIVE]);
  return alive || null;
}

async function setAlive(tabId, windowId) {
  if (tabId == null) {
    await setStore({ [K_ALIVE]: null });
  } else {
    await setStore({ [K_ALIVE]: { tabId, windowId } });
  }
}

async function getDiscardedMap() {
  const { [K_DISCARDED]: m } = await getStore([K_DISCARDED]);
  return m || {};
}

async function setDiscardedMap(m) {
  await setStore({ [K_DISCARDED]: m });
}

async function markDiscarded(tabId, yes) {
  const m = await getDiscardedMap();
  const k = String(tabId);
  if (yes) m[k] = true;
  else delete m[k];
  await setDiscardedMap(m);
}

function actionKey(action, tabId) {
  return `${action}:${tabId}`;
}

async function coolDownOk(key) {
  const { [K_LAST_ACTION]: lastMap } = await getStore([K_LAST_ACTION]);
  const map = lastMap || {};
  const t = map[key] || 0;
  return now() - t >= COOLDOWN_MS;
}

async function stampAction(key) {
  const { [K_LAST_ACTION]: lastMap } = await getStore([K_LAST_ACTION]);
  const map = lastMap || {};
  map[key] = now();
  await setStore({ [K_LAST_ACTION]: map });
}

async function safeGetTab(tabId) {
  try {
    return await chrome.tabs.get(tabId);
  } catch {
    return null;
  }
}

// A "managed tab" is: not special URL AND not whitelisted (protected).
async function isManagedTab(tab) {
  if (!tab || typeof tab.id !== "number") return false;
  if (isSpecialUrl(tab.url)) return false;
  if (await isWhitelistedUrl(tab.url)) return false;
  return true;
}

async function discardTab(tabId) {
  const tab = await safeGetTab(tabId);
  if (!tab) return false;
  if (!(await isManagedTab(tab))) return false;

  if (tab.discarded) {
    await markDiscarded(tabId, true);
    return true;
  }

  const key = actionKey("discard", tabId);
  if (!(await coolDownOk(key))) return false;

  try {
    await chrome.tabs.discard(tabId);
    await stampAction(key);
    await markDiscarded(tabId, true);
    return true;
  } catch {
    return false;
  }
}

async function reloadTab(tabId) {
  const tab = await safeGetTab(tabId);
  if (!tab) return false;
  if (!(await isManagedTab(tab))) {
    // If it became whitelisted/special, stop tracking it
    await markDiscarded(tabId, false);
    return false;
  }

  const key = actionKey("reload", tabId);
  if (!(await coolDownOk(key))) return false;

  try {
    await chrome.tabs.reload(tabId);
    await stampAction(key);
    await markDiscarded(tabId, false);
    return true;
  } catch {
    return false;
  }
}

// On enable: discard all background MANAGED tabs in the focused window.
// Whitelisted tabs are untouched.
async function enforceSingleAliveInWindow(windowId) {
  const enabled = await getEnabled();
  if (!enabled) return;

  const tabs = await chrome.tabs.query({ windowId });
  if (!tabs || tabs.length === 0) return;

  const active = tabs.find(t => t.active);
  if (!active || typeof active.id !== "number") return;

  // Only set alive if active tab is managed.
  if (await isManagedTab(active)) {
    await setAlive(active.id, windowId);
  } else {
    await setAlive(null, windowId);
  }

  for (const t of tabs) {
    if (t.id === active.id) continue;
    if (typeof t.id !== "number") continue;
    await discardTab(t.id); // will ignore whitelisted/special tabs
  }
}

// On tab activation: if new tab is managed, keep only it alive among managed tabs.
async function handleTabActivated(activeInfo) {
  const enabled = await getEnabled();
  if (!enabled) return;

  const newTabId = activeInfo.tabId;
  const windowId = activeInfo.windowId;

  const newTab = await safeGetTab(newTabId);
  const newIsManaged = await isManagedTab(newTab);

  const prevAlive = await getAlive();
  const prevAliveId = prevAlive?.tabId;

  if (newIsManaged) {
    const discardedMap = await getDiscardedMap();
    if (discardedMap[String(newTabId)] || (newTab && newTab.discarded)) {
      await reloadTab(newTabId);
    }

    if (typeof prevAliveId === "number" && prevAliveId !== newTabId) {
      await discardTab(prevAliveId);
    }

    await setAlive(newTabId, windowId);
  } else {
    // If user switched to a whitelisted tab (or special), do not enforce "alive" on it.
    // Still keep background managed tabs discarded until selected.
    await setAlive(null, windowId);

    // Optional: discard the previous managed alive tab when leaving it
    if (typeof prevAliveId === "number") {
      await discardTab(prevAliveId);
    }
  }
}

async function handleFocusLost() {
  const enabled = await getEnabled();
  if (!enabled) return;

  const alive = await getAlive();
  const aliveTabId = alive?.tabId;
  if (typeof aliveTabId !== "number") return;

  await discardTab(aliveTabId);
}

async function handleFocusGained(windowId) {
  const enabled = await getEnabled();
  if (!enabled) return;

  const activeTabs = await chrome.tabs.query({ windowId, active: true });
  if (!activeTabs || activeTabs.length === 0) return;

  const active = activeTabs[0];
  if (!active || typeof active.id !== "number") return;

  if (await isManagedTab(active)) {
    await setAlive(active.id, windowId);

    const discardedMap = await getDiscardedMap();
    if (discardedMap[String(active.id)] || active.discarded) {
      await reloadTab(active.id);
    }
  } else {
    await setAlive(null, windowId);
  }
}

// On disable: restore all tabs discarded by this extension (managed tabs only).
async function restoreAllDiscardedTabs() {
  const map = await getDiscardedMap();
  const ids = Object.keys(map).map(x => Number(x)).filter(n => Number.isFinite(n));

  for (const tabId of ids) {
    const tab = await safeGetTab(tabId);
    if (!tab) {
      await markDiscarded(tabId, false);
      continue;
    }

    // Only restore tabs that are still managed (not whitelisted now)
    if (!(await isManagedTab(tab))) {
      await markDiscarded(tabId, false);
      continue;
    }

    if (tab.discarded) {
      await reloadTab(tabId);
    } else {
      await markDiscarded(tabId, false);
    }
  }
}

// Receive messages from popup (toggle ON/OFF, whitelist updates)
chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
  (async () => {
    if (msg?.type === "GET_STATE") {
      const enabled = await getEnabled();
      const whitelist = await getWhitelist();
      sendResponse({ ok: true, enabled, whitelist });
      return;
    }

    if (msg?.type === "SET_ENABLED") {
      const next = Boolean(msg.enabled);
      await setEnabled(next);

      if (next) {
        const win = await chrome.windows.getLastFocused({ populate: false });
        if (win && typeof win.id === "number") {
          await enforceSingleAliveInWindow(win.id);
        }
      } else {
        await restoreAllDiscardedTabs();
        await setAlive(null, null);
      }

      const whitelist = await getWhitelist();
      sendResponse({ ok: true, enabled: next, whitelist });
      return;
    }

    if (msg?.type === "SET_WHITELIST") {
      const wl = Array.isArray(msg.whitelist) ? msg.whitelist : [];
      await setStore({ [K_WHITELIST]: wl });

      // After whitelist changes, it’s safest to re-enforce discards in current window if enabled
      const enabled = await getEnabled();
      if (enabled) {
        const win = await chrome.windows.getLastFocused({ populate: false });
        if (win && typeof win.id === "number") {
          await enforceSingleAliveInWindow(win.id);
        }
      }

      sendResponse({ ok: true });
      return;
    }

    sendResponse({ ok: false, error: "Unknown message" });
  })();

  // Required to allow async sendResponse in MV3
  return true;
});

// Focus change events
chrome.windows.onFocusChanged.addListener(async (windowId) => {
  const enabled = await getEnabled();
  if (!enabled) return;

  if (windowId === chrome.windows.WINDOW_ID_NONE) {
    await handleFocusLost();
    return;
  }
  await handleFocusGained(windowId);
});

// Tab switch event
chrome.tabs.onActivated.addListener(async (activeInfo) => {
  await handleTabActivated(activeInfo);
});

// On install/update: initialize UI + whitelist if missing
chrome.runtime.onInstalled.addListener(async () => {
  const enabled = await getEnabled();
  await updateActionUI(enabled);

  const { [K_WHITELIST]: wl } = await getStore([K_WHITELIST]);
  if (!Array.isArray(wl)) {
    await setStore({ [K_WHITELIST]: DEFAULT_WHITELIST });
  }
});
