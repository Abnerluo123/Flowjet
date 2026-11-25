const DEFAULT_SETTINGS = {
  enabled: true,
  showHud: true,
  adBlock: true,
  concurrency: 24,
  fullPrefetch: false,
  holdBoostEnabled: true,
  holdBoostKey: "Space",
  holdBoostRate: 3.0,
  defaultPlaybackRate: 1.0
};

function normalizeSettings(raw) {
  return {
    enabled: raw.enabled !== undefined ? Boolean(raw.enabled) : DEFAULT_SETTINGS.enabled,
    showHud: raw.showHud !== undefined ? Boolean(raw.showHud) : DEFAULT_SETTINGS.showHud,
    adBlock: raw.adBlock !== undefined ? Boolean(raw.adBlock) : DEFAULT_SETTINGS.adBlock,
    concurrency: Math.min(32, Math.max(4, Number(raw.concurrency) || DEFAULT_SETTINGS.concurrency)),
    fullPrefetch:
      raw.fullPrefetch !== undefined ? Boolean(raw.fullPrefetch) : DEFAULT_SETTINGS.fullPrefetch,
    holdBoostEnabled:
      raw.holdBoostEnabled !== undefined
        ? Boolean(raw.holdBoostEnabled)
        : DEFAULT_SETTINGS.holdBoostEnabled,
    holdBoostKey:
      typeof raw.holdBoostKey === "string" && raw.holdBoostKey.trim()
        ? raw.holdBoostKey.trim()
        : DEFAULT_SETTINGS.holdBoostKey,
    holdBoostRate: Math.min(
      8,
      Math.max(1.25, Number(raw.holdBoostRate) || DEFAULT_SETTINGS.holdBoostRate)
    ),
    defaultPlaybackRate: Math.min(
      4,
      Math.max(0.5, Number(raw.defaultPlaybackRate) || DEFAULT_SETTINGS.defaultPlaybackRate)
    )
  };
}

async function getSettings() {
  const stored = await chrome.storage.local.get(DEFAULT_SETTINGS);
  return normalizeSettings(stored);
}

async function broadcastSettings(settings) {
  try {
    const tabs = await chrome.tabs.query({
      url: [
        "https://www.cycani.org/*",
        "https://cycani.org/*",
        "https://libvio.host/*",
        "https://*.libvio.host/*"
      ]
    });
    await Promise.all(
      tabs.map((tab) => {
        if (!tab.id) return Promise.resolve();
        return chrome.tabs.sendMessage(tab.id, { type: "SETTINGS_CHANGED", settings }).catch(() => {});
      })
    );
  } catch {}
}

chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
  (async () => {
    if (!msg || typeof msg.type !== "string") {
      sendResponse({ ok: false, error: "invalid message" });
      return;
    }

    if (msg.type === "GET_SETTINGS") {
      const settings = await getSettings();
      sendResponse({ ok: true, settings });
      return;
    }

    if (msg.type === "UPDATE_SETTINGS") {
      const current = await getSettings();
      const next = normalizeSettings({ ...current, ...(msg.patch || {}) });
      await chrome.storage.local.set(next);
      await broadcastSettings(next);
      sendResponse({ ok: true, settings: next });
      return;
    }

    sendResponse({ ok: false, error: "unknown message type" });
  })();

  return true;
});
