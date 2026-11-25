(() => {
  const els = {
    statusDot: document.getElementById("status-dot"),
    statusHost: document.getElementById("status-host"),
    statusSpeed: document.getElementById("status-speed"),
    statusBarWrap: document.getElementById("status-bar-wrap"),
    statusBarFill: document.getElementById("status-bar-fill"),
    statusCache: document.getElementById("status-cache"),
    statusWindow: document.getElementById("status-window"),
    enabled: document.getElementById("opt-enabled"),
    showHud: document.getElementById("opt-show-hud"),
    adBlock: document.getElementById("opt-adblock"),
    fullPrefetch: document.getElementById("opt-full-prefetch"),
    holdEnabled: document.getElementById("opt-hold-enabled"),
    holdSubRows: document.getElementById("hold-sub-rows"),
    btnRecordKey: document.getElementById("btn-record-key"),
    btnResetKey: document.getElementById("btn-reset-key"),
    concButtons: [...document.querySelectorAll("[data-conc]")],
    defRateButtons: [...document.querySelectorAll("[data-def-rate]")],
    holdRateButtons: [...document.querySelectorAll("[data-hold-rate]")]
  };

  let settings = null;
  let recordingKey = false;

  function formatSpeed(bps) {
    if (!Number.isFinite(bps) || bps <= 0) return "0 KB/s";
    const kbps = bps / 1024;
    if (kbps < 1024) return `${Math.round(kbps)} KB/s`;
    return `${(kbps / 1024).toFixed(2)} MB/s`;
  }

  function formatMB(bytes) {
    if (!Number.isFinite(bytes) || bytes <= 0) return "0.0";
    return (bytes / (1024 * 1024)).toFixed(1);
  }

  function formatKeyDisplay(code) {
    if (!code || code === "Space") return "Space";
    if (code === "ArrowRight") return "→";
    if (code === "ArrowLeft") return "←";
    if (code === "ArrowUp") return "↑";
    if (code === "ArrowDown") return "↓";
    if (code.startsWith("Key")) return code.slice(3);
    if (code.startsWith("Digit")) return code.slice(5);
    return code;
  }

  function sendBg(msg) {
    return new Promise((resolve) => {
      chrome.runtime.sendMessage(msg, (resp) => {
        if (chrome.runtime.lastError) {
          resolve({ ok: false });
          return;
        }
        resolve(resp || { ok: false });
      });
    });
  }

  async function patchSettings(patch) {
    const res = await sendBg({ type: "UPDATE_SETTINGS", patch });
    if (res.ok && res.settings) {
      settings = res.settings;
      renderSettings();
    }
  }

  function renderSettings() {
    if (!settings) return;
    els.enabled.checked = settings.enabled;
    els.showHud.checked = settings.showHud;
    els.adBlock.checked = settings.adBlock;
    els.fullPrefetch.checked = settings.fullPrefetch;
    els.holdEnabled.checked = settings.holdBoostEnabled;
    els.holdSubRows.hidden = !settings.holdBoostEnabled;

    els.btnRecordKey.classList.toggle("is-recording", recordingKey);
    els.btnRecordKey.textContent = recordingKey
      ? "请按键..."
      : formatKeyDisplay(settings.holdBoostKey);
    els.btnResetKey.hidden =
      recordingKey || !settings.holdBoostKey || settings.holdBoostKey === "Space";

    for (const b of els.concButtons) {
      b.classList.toggle("is-active", Number(b.dataset.conc) === settings.concurrency);
    }
    for (const b of els.defRateButtons) {
      b.classList.toggle(
        "is-active",
        Math.abs(Number(b.dataset.defRate) - settings.defaultPlaybackRate) < 0.05
      );
    }
    for (const b of els.holdRateButtons) {
      b.classList.toggle(
        "is-active",
        Math.abs(Number(b.dataset.holdRate) - settings.holdBoostRate) < 0.05
      );
    }
  }

  async function refreshTabStatus() {
    try {
      const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
      if (!tab || !tab.id || !tab.url) return;
      let host = "";
      try {
        host = new URL(tab.url).hostname;
      } catch {}

      const supported =
        host === "cycani.org" ||
        host.endsWith(".cycani.org") ||
        host === "libvio.host" ||
        host.endsWith(".libvio.host");

      if (!supported) {
        els.statusDot.className = "status-dot";
        els.statusHost.textContent = host || "当前标签页";
        els.statusSpeed.textContent = "--";
        els.statusBarWrap.hidden = true;
        els.statusCache.textContent = "打开视频播放页后自动生效";
        els.statusWindow.textContent = "";
        return;
      }

      const resp = await chrome.tabs
        .sendMessage(tab.id, { type: "POPUP_GET_STATS" })
        .catch(() => null);

      if (!resp || !resp.ok) {
        els.statusDot.className = "status-dot is-paused";
        els.statusHost.textContent = host;
        els.statusSpeed.textContent = "待刷新";
        els.statusBarWrap.hidden = true;
        els.statusCache.textContent = "刷新播放页后生效";
        els.statusWindow.textContent = "";
        return;
      }

      els.statusHost.textContent = resp.isPlayPage ? `${host} · 播放中` : `${host} · 浏览中`;
      const s = resp.stats;
      if (resp.isPlayPage && s && s.active && s.totalBytes > 0) {
        const pct = Math.min(100, Math.round((s.cachedBytes / s.totalBytes) * 100));
        const dotClass = !settings?.enabled
          ? "is-paused"
          : s.speedBps > 1024
            ? "is-active"
            : "";
        els.statusDot.className = `status-dot ${dotClass}`.trim();
        els.statusSpeed.textContent =
          pct >= 100
            ? "已缓存 100%"
            : s.isOverCached && s.speedBps < 1024
              ? `已缓冲 ${pct}%`
              : formatSpeed(s.speedBps);
        els.statusBarWrap.hidden = false;
        els.statusBarFill.style.width = `${Math.min(100, (s.cachedBytes / s.totalBytes) * 100).toFixed(1)}%`;
        els.statusCache.textContent = `${formatMB(s.cachedBytes)} / ${formatMB(s.totalBytes)} MB (${pct}%)`;
        els.statusWindow.textContent = s.fullPrefetch
          ? "整集"
          : `窗口 ${s.effectivePrefetchMb || 36} MB`;
      } else {
        els.statusDot.className = settings?.enabled ? "status-dot" : "status-dot is-paused";
        els.statusSpeed.textContent = settings?.enabled ? "就绪" : "已暂停";
        els.statusBarWrap.hidden = true;
        els.statusCache.textContent = resp.isPlayPage ? "等待视频加载..." : "进入播放页自动开始";
        els.statusWindow.textContent = "";
      }
    } catch {}
  }

  els.enabled.addEventListener("change", () => patchSettings({ enabled: els.enabled.checked }));
  els.showHud.addEventListener("change", () => patchSettings({ showHud: els.showHud.checked }));
  els.adBlock.addEventListener("change", () => patchSettings({ adBlock: els.adBlock.checked }));
  els.fullPrefetch.addEventListener("change", () =>
    patchSettings({ fullPrefetch: els.fullPrefetch.checked })
  );
  els.holdEnabled.addEventListener("change", () => {
    if (!els.holdEnabled.checked) {
      recordingKey = false;
    }
    patchSettings({ holdBoostEnabled: els.holdEnabled.checked });
  });

  for (const b of els.concButtons) {
    b.addEventListener("click", () => patchSettings({ concurrency: Number(b.dataset.conc) }));
  }
  for (const b of els.defRateButtons) {
    b.addEventListener("click", () =>
      patchSettings({ defaultPlaybackRate: Number(b.dataset.defRate) })
    );
  }
  for (const b of els.holdRateButtons) {
    b.addEventListener("click", () =>
      patchSettings({ holdBoostRate: Number(b.dataset.holdRate) })
    );
  }

  els.btnRecordKey.addEventListener("click", () => {
    recordingKey = !recordingKey;
    renderSettings();
  });

  els.btnResetKey.addEventListener("click", () => {
    recordingKey = false;
    patchSettings({ holdBoostKey: "Space" });
  });

  window.addEventListener(
    "keydown",
    (e) => {
      if (!recordingKey) return;
      e.preventDefault();
      e.stopPropagation();
      if (e.code === "Escape") {
        recordingKey = false;
        renderSettings();
        return;
      }
      if (
        [
          "ControlLeft",
          "ControlRight",
          "ShiftLeft",
          "ShiftRight",
          "AltLeft",
          "AltRight",
          "MetaLeft",
          "MetaRight"
        ].includes(e.code)
      ) {
        return;
      }
      recordingKey = false;
      patchSettings({ holdBoostKey: e.code });
    },
    true
  );

  async function init() {
    const res = await sendBg({ type: "GET_SETTINGS" });
    if (res.ok && res.settings) {
      settings = res.settings;
      renderSettings();
    }
    await refreshTabStatus();
    setInterval(refreshTabStatus, 1000);
  }

  init();
})();
