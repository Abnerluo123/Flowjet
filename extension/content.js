(() => {
  if (window.__CYCITY_BOOST_CONTENT__) return;
  window.__CYCITY_BOOST_CONTENT__ = true;

  const HUD_BASE_GAP = 10;
  const HUD_SAFE_GAP = 8;
  const HUD_COLLISION_PAD = 4;

  const uiState = {
    settings: {
      enabled: true,
      showHud: true,
      adBlock: true,
      concurrency: 24,
      fullPrefetch: false,
      holdBoostEnabled: true,
      holdBoostKey: "Space",
      holdBoostRate: 3.0,
      defaultPlaybackRate: 1.0
    },
    stats: null,
    expanded: false,
    fallbackNotice: false,
    root: null,
    els: {},
    lastRight: null,
    lastBottom: null,
    lastAlignLeft: false,
    lastPillWidth: 0
  };

  let reqCounter = 0;
  const pendingRequests = new Map();
  let adCleanScheduled = false;
  let idlePurgeTimer = null;
  let avoidTimer = null;
  let avoidFollowTimer = null;
  let avoidRaf = null;
  let globalListenersBound = false;

  const AD_COMMENT_RE =
    /(?:tmall\.com|taobao\.com|jd\.com|t\.me\/|飞机杯|全网最低价|海外加速|========|优惠|找A酱)/i;

  function isCycani() {
    const h = location.hostname.toLowerCase();
    return h === "cycani.org" || h.endsWith(".cycani.org");
  }

  function isLibvio() {
    const h = location.hostname.toLowerCase();
    return h === "libvio.host" || h.endsWith(".libvio.host");
  }

  function isPlayPage() {
    if (isCycani()) {
      return /^\/anime\/\d+\/play\/\d+/i.test(location.pathname);
    }
    if (isLibvio()) {
      return /^\/w\/\d+-\d+-\d+\.html/i.test(location.pathname);
    }
    return false;
  }

  function formatKeyLabel(code) {
    if (!code || code === "Space") return "Space";
    if (code === "ArrowRight") return "→";
    if (code === "ArrowLeft") return "←";
    if (code === "ArrowUp") return "↑";
    if (code === "ArrowDown") return "↓";
    if (code.startsWith("Key")) return code.slice(3);
    if (code.startsWith("Digit")) return code.slice(5);
    return code;
  }

  function hideEl(el) {
    if (el && !el.classList.contains("ccb-ad-hidden")) {
      el.classList.add("ccb-ad-hidden");
    }
  }

  function applyAdblockClass() {
    const docEl = document.documentElement;
    if (!docEl) return;
    docEl.classList.toggle("ccb-adblock-off", !uiState.settings.adBlock);
  }

  function cleanAds() {
    adCleanScheduled = false;
    applyAdblockClass();
    if (!uiState.settings.adBlock || !isCycani()) return;

    const root = document.body || document.documentElement;
    if (!root) return;

    const appLinks = root.querySelectorAll('a[href*="mdl.cycity.pro"]');
    for (let i = 0; i < appLinks.length; i++) {
      const a = appLinks[i];
      hideEl(a);
      const p = a.parentElement;
      if (p && p !== document.body && p.children.length === 1) {
        hideEl(p);
      }
    }

    const adNodes = root.querySelectorAll(
      'section[data-slot="playback-adverts"], section[aria-label="广告"], a[rel~="sponsored"]'
    );
    for (let i = 0; i < adNodes.length; i++) {
      hideEl(adNodes[i]);
    }

    const articles = root.querySelectorAll('section[aria-label="番剧评论"] article, article');
    for (let i = 0; i < articles.length; i++) {
      const art = articles[i];
      if (art.classList.contains("ccb-ad-hidden")) continue;

      let isPinned = art.className && art.className.includes("border-primary/35");
      if (!isPinned) {
        const spans = art.querySelectorAll("span");
        for (let j = 0; j < spans.length; j++) {
          if (spans[j].textContent && spans[j].textContent.trim() === "置顶") {
            isPinned = true;
            break;
          }
        }
      }
      if (!isPinned) continue;

      const text = art.textContent || "";
      const author = art.querySelector("h3")?.textContent?.trim() || "";
      if (author === "次元城_Official" || AD_COMMENT_RE.test(text)) {
        hideEl(art);
      }
    }
  }

  function scheduleCleanAds() {
    if (adCleanScheduled) return;
    adCleanScheduled = true;
    requestAnimationFrame(cleanAds);
  }

  // ── HUD Automatic Occlusion Avoidance ─────────────────────────────────────

  function hasFixedOrStickyAncestor(el) {
    let cur = el.parentElement;
    for (let i = 0; i < 6 && cur && cur !== document.body && cur !== document.documentElement; i++) {
      const pos = getComputedStyle(cur).position;
      if (pos === "fixed" || pos === "sticky") return true;
      cur = cur.parentElement;
    }
    return false;
  }

  function collectCornerObstacles(root) {
    const vw = document.documentElement?.clientWidth || window.innerWidth;
    const vh = document.documentElement?.clientHeight || window.innerHeight;
    if (vw < 120 || vh < 120 || typeof document.elementsFromPoint !== "function") {
      return [];
    }

    const seen = new Set();
    const obstacles = [];
    const minX = Math.max(12, vw - 260);
    const minY = Math.max(12, vh - 180);

    for (let x = vw - 20; x >= minX; x -= 22) {
      for (let y = vh - 20; y >= minY; y -= 22) {
        let stack;
        try {
          stack = document.elementsFromPoint(x, y);
        } catch {
          continue;
        }
        for (let s = 0; s < stack.length; s++) {
          let el = stack[s];
          for (let d = 0; d < 4 && el && el instanceof Element; d++, el = el.parentElement) {
            if (seen.has(el)) continue;
            seen.add(el);

            if (
              root.contains(el) ||
              el === document.documentElement ||
              el === document.body ||
              el.tagName === "MAIN" ||
              el.tagName === "VIDEO" ||
              el.id === "flowjet-speed-overlay" ||
              el.classList.contains("ccb-ad-hidden")
            ) {
              continue;
            }

            const rect = el.getBoundingClientRect();
            if (
              rect.width < 16 ||
              rect.height < 16 ||
              rect.right <= 0 ||
              rect.bottom <= 0 ||
              rect.left >= vw ||
              rect.top >= vh ||
              rect.width > 320 ||
              rect.height > 320 ||
              rect.width * rect.height > 48000
            ) {
              continue;
            }

            const cs = getComputedStyle(el);
            if (
              cs.display === "none" ||
              cs.visibility === "hidden" ||
              parseFloat(cs.opacity) <= 0.05 ||
              cs.pointerEvents === "none"
            ) {
              continue;
            }

            const isFloating = cs.position === "fixed" || cs.position === "sticky";
            const isInteractive =
              el.matches('button, a[href], [role="button"], input, summary') ||
              cs.cursor === "pointer";

            if (isFloating || (isInteractive && hasFixedOrStickyAncestor(el))) {
              obstacles.push({
                left: rect.left,
                top: rect.top,
                right: rect.right,
                bottom: rect.bottom
              });
            }
          }
        }
      }
    }

    return obstacles;
  }

  function findSafeHudAnchor(pillRect, obstacles, vw, vh) {
    const pillW = Math.max(76, Math.round(pillRect.width || 110));
    const pillH = Math.max(28, Math.round(pillRect.height || 30));
    const maxRight = Math.min(260, Math.max(HUD_BASE_GAP, vw - pillW - HUD_BASE_GAP));
    const maxBottom = Math.min(220, Math.max(HUD_BASE_GAP, vh - pillH - HUD_BASE_GAP));

    const anchorToRect = (right, bottom) => ({
      left: vw - right - pillW,
      top: vh - bottom - pillH,
      right: vw - right,
      bottom: vh - bottom
    });

    const firstOverlap = (box) => {
      for (let i = 0; i < obstacles.length; i++) {
        const obs = obstacles[i];
        const separated =
          box.right + HUD_COLLISION_PAD <= obs.left ||
          box.left - HUD_COLLISION_PAD >= obs.right ||
          box.bottom + HUD_COLLISION_PAD <= obs.top ||
          box.top - HUD_COLLISION_PAD >= obs.bottom;
        if (!separated) return obs;
      }
      return null;
    };

    // 1. Default bottom-right anchor
    if (!firstOverlap(anchorToRect(HUD_BASE_GAP, HUD_BASE_GAP))) {
      return { right: HUD_BASE_GAP, bottom: HUD_BASE_GAP, alignLeft: false };
    }

    // 2. Shift left along bottom edge
    let rCand = HUD_BASE_GAP;
    for (let iter = 0; iter < 3; iter++) {
      const hit = firstOverlap(anchorToRect(rCand, HUD_BASE_GAP));
      if (!hit) {
        return { right: rCand, bottom: HUD_BASE_GAP, alignLeft: false };
      }
      rCand = Math.ceil(vw - hit.left + HUD_SAFE_GAP);
      if (rCand > maxRight) break;
    }

    // 3. Shift up along right edge
    let bCand = HUD_BASE_GAP;
    for (let iter = 0; iter < 3; iter++) {
      const hit = firstOverlap(anchorToRect(HUD_BASE_GAP, bCand));
      if (!hit) {
        return { right: HUD_BASE_GAP, bottom: bCand, alignLeft: false };
      }
      bCand = Math.ceil(vh - hit.top + HUD_SAFE_GAP);
      if (bCand > maxBottom) break;
    }

    // 4. Combined left + up candidate
    if (rCand <= maxRight && bCand <= maxBottom && !firstOverlap(anchorToRect(rCand, bCand))) {
      return { right: rCand, bottom: bCand, alignLeft: false };
    }

    // 5. Bottom-left fallback
    const leftRight = Math.max(HUD_BASE_GAP, vw - HUD_BASE_GAP - pillW);
    return { right: leftRight, bottom: HUD_BASE_GAP, alignLeft: true };
  }

  function updateHudPosition() {
    const root = uiState.root;
    const pill = uiState.els.pill;
    if (!root || !pill || !document.body || !document.body.contains(root)) return;
    if (uiState.expanded) return;

    const vw = document.documentElement?.clientWidth || window.innerWidth;
    const vh = document.documentElement?.clientHeight || window.innerHeight;
    if (vw < 120 || vh < 120) return;

    const pillRect = pill.getBoundingClientRect();
    const obstacles = collectCornerObstacles(root);
    const pos = findSafeHudAnchor(pillRect, obstacles, vw, vh);

    if (
      uiState.lastRight === null ||
      Math.abs(pos.right - uiState.lastRight) >= 2 ||
      Math.abs(pos.bottom - uiState.lastBottom) >= 2 ||
      pos.alignLeft !== uiState.lastAlignLeft
    ) {
      root.style.right = `${pos.right}px`;
      root.style.bottom = `${pos.bottom}px`;
      root.classList.toggle("fj-align-left", Boolean(pos.alignLeft));
      uiState.lastRight = pos.right;
      uiState.lastBottom = pos.bottom;
      uiState.lastAlignLeft = Boolean(pos.alignLeft);
    }
  }

  function scheduleHudAvoidance(delayMs = 120) {
    if (!uiState.root || uiState.expanded) return;
    if (avoidTimer) {
      clearTimeout(avoidTimer);
      avoidTimer = null;
    }
    if (avoidRaf) {
      cancelAnimationFrame(avoidRaf);
      avoidRaf = null;
    }
    if (delayMs <= 0) {
      avoidRaf = requestAnimationFrame(() => {
        avoidRaf = null;
        updateHudPosition();
      });
      return;
    }
    avoidTimer = setTimeout(() => {
      avoidTimer = null;
      avoidRaf = requestAnimationFrame(() => {
        avoidRaf = null;
        updateHudPosition();
      });
    }, delayMs);
  }

  function bindGlobalAvoidanceListeners() {
    if (globalListenersBound) return;
    globalListenersBound = true;

    window.addEventListener(
      "scroll",
      () => {
        if (!uiState.root) return;
        scheduleHudAvoidance(120);
        if (avoidFollowTimer) clearTimeout(avoidFollowTimer);
        avoidFollowTimer = setTimeout(() => {
          avoidFollowTimer = null;
          scheduleHudAvoidance(0);
        }, 350);
      },
      { passive: true }
    );

    window.addEventListener(
      "resize",
      () => {
        if (!uiState.root) return;
        scheduleHudAvoidance(80);
      },
      { passive: true }
    );

    document.addEventListener("fullscreenchange", () => {
      if (!uiState.root) return;
      scheduleHudAvoidance(120);
    });
  }

  // ── Messaging Helpers ─────────────────────────────────────────────────────

  function sendBg(msg) {
    return new Promise((resolve) => {
      let done = false;
      const finish = (val) => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        resolve(val);
      };
      const timer = setTimeout(() => finish({ ok: false, error: "timeout" }), 1000);
      try {
        if (!chrome?.runtime?.sendMessage) {
          finish({ ok: false, error: "no-runtime" });
          return;
        }
        chrome.runtime.sendMessage(msg, (resp) => {
          if (chrome.runtime.lastError) {
            finish({ ok: false, error: chrome.runtime.lastError.message });
            return;
          }
          finish(resp || { ok: false });
        });
      } catch (e) {
        finish({ ok: false, error: String(e) });
      }
    });
  }

  function requestMain(type, payload = {}, timeoutMs = 1500) {
    return new Promise((resolve) => {
      const requestId = ++reqCounter;
      const timer = setTimeout(() => {
        pendingRequests.delete(requestId);
        resolve(null);
      }, timeoutMs);
      pendingRequests.set(requestId, (val) => {
        clearTimeout(timer);
        resolve(val);
      });
      window.postMessage({ type, requestId, ...payload }, "*");
    });
  }

  function pushConfigToMain(extra = {}) {
    window.postMessage(
      {
        type: "CYCITY_BOOST_CONFIG",
        enabled: uiState.settings.enabled,
        concurrency: uiState.settings.concurrency,
        fullPrefetch: uiState.settings.fullPrefetch,
        holdBoostEnabled: uiState.settings.holdBoostEnabled,
        holdBoostKey: uiState.settings.holdBoostKey,
        holdBoostRate: uiState.settings.holdBoostRate,
        defaultPlaybackRate: uiState.settings.defaultPlaybackRate,
        ...extra
      },
      "*"
    );
  }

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

  // ── Floating HUD ──────────────────────────────────────────────────────────

  function removeHud() {
    if (avoidTimer) {
      clearTimeout(avoidTimer);
      avoidTimer = null;
    }
    if (avoidFollowTimer) {
      clearTimeout(avoidFollowTimer);
      avoidFollowTimer = null;
    }
    if (avoidRaf) {
      cancelAnimationFrame(avoidRaf);
      avoidRaf = null;
    }
    if (uiState.root) {
      uiState.root.remove();
      uiState.root = null;
      uiState.els = {};
    }
    uiState.lastRight = null;
    uiState.lastBottom = null;
    uiState.lastAlignLeft = false;
    uiState.lastPillWidth = 0;
  }

  function ensureHud() {
    if (!uiState.settings.showHud || !isPlayPage()) {
      removeHud();
      return;
    }

    if (uiState.root && document.body && document.body.contains(uiState.root)) {
      return;
    }
    if (!document.body) return;

    bindGlobalAvoidanceListeners();

    const root = document.createElement("div");
    root.id = "flowjet-hud";
    root.innerHTML = `
      <div class="fj-panel" hidden>
        <div class="fj-header">
          <div class="fj-title">Flowjet</div>
          <div class="fj-header-actions">
            <button type="button" class="fj-hide-btn" data-role="hide-hud-btn" title="隐藏页面悬浮窗（可在工具栏图标中恢复）">隐藏</button>
            <label class="fj-switch" title="启用/暂停视频加速">
              <input type="checkbox" data-role="enabled-toggle" />
              <span class="fj-slider"></span>
            </label>
          </div>
        </div>

        <div class="fj-card">
          <div class="fj-telemetry-top">
            <strong class="fj-speed-val" data-role="speed">0 KB/s</strong>
            <span class="fj-worker-badge" data-role="workers">0/24</span>
          </div>
          <div class="fj-progress-track">
            <div class="fj-progress-fill" data-role="progress-bar" style="width: 0%"></div>
          </div>
          <div class="fj-progress-meta">
            <span data-role="cached-text">0.0 / 0.0 MB (0%)</span>
            <span data-role="budget-text">窗口 36 MB</span>
          </div>
        </div>

        <div class="fj-card">
          <div class="fj-control-row">
            <span class="fj-control-label">默认倍速</span>
            <div class="fj-seg-group">
              <button type="button" class="fj-seg" data-rate="1">1x</button>
              <button type="button" class="fj-seg" data-rate="1.5">1.5x</button>
              <button type="button" class="fj-seg" data-rate="2">2x</button>
            </div>
          </div>

          <div class="fj-control-row">
            <span class="fj-control-label">整集预缓存</span>
            <label class="fj-switch">
              <input type="checkbox" data-role="full-prefetch-toggle" />
              <span class="fj-slider"></span>
            </label>
          </div>
        </div>

        <div class="fj-footer-note" data-role="hold-summary">长按 Space 3x · 插件图标可配更多</div>
      </div>

      <button type="button" class="fj-pill" data-role="pill" title="展开 Flowjet">
        <span class="fj-dot is-ready" data-role="dot"></span>
        <span class="fj-pill-text" data-role="pill-text">Flowjet</span>
      </button>
    `;

    document.body.appendChild(root);
    uiState.root = root;
    uiState.lastRight = HUD_BASE_GAP;
    uiState.lastBottom = HUD_BASE_GAP;
    uiState.lastAlignLeft = false;

    const q = (role) => root.querySelector(`[data-role="${role}"]`);
    uiState.els = {
      panel: root.querySelector(".fj-panel"),
      pill: q("pill"),
      dot: q("dot"),
      pillText: q("pill-text"),
      hideHudBtn: q("hide-hud-btn"),
      enabledToggle: q("enabled-toggle"),
      speed: q("speed"),
      workers: q("workers"),
      cachedText: q("cached-text"),
      progressBar: q("progress-bar"),
      budgetText: q("budget-text"),
      holdSummary: q("hold-summary"),
      rateButtons: [...root.querySelectorAll("[data-rate]")],
      fullPrefetchToggle: q("full-prefetch-toggle")
    };

    uiState.els.pill.addEventListener("click", () => {
      uiState.expanded = !uiState.expanded;
      renderHud();
      if (!uiState.expanded) {
        scheduleHudAvoidance(0);
      }
    });

    uiState.els.hideHudBtn.addEventListener("click", async () => {
      uiState.settings.showHud = false;
      uiState.expanded = false;
      removeHud();
      await sendBg({ type: "UPDATE_SETTINGS", patch: { showHud: false } });
    });

    uiState.els.enabledToggle.addEventListener("change", async (e) => {
      const enabled = Boolean(e.target.checked);
      const res = await sendBg({ type: "UPDATE_SETTINGS", patch: { enabled } });
      if (res.ok && res.settings) {
        uiState.settings = res.settings;
      } else {
        uiState.settings.enabled = enabled;
      }
      uiState.fallbackNotice = false;
      pushConfigToMain({ switchActive: true });
      renderHud();
    });

    uiState.els.fullPrefetchToggle.addEventListener("change", async (e) => {
      const fullPrefetch = Boolean(e.target.checked);
      const res = await sendBg({ type: "UPDATE_SETTINGS", patch: { fullPrefetch } });
      if (res.ok && res.settings) {
        uiState.settings = res.settings;
      } else {
        uiState.settings.fullPrefetch = fullPrefetch;
      }
      pushConfigToMain();
      await refreshStats();
    });

    for (const btn of uiState.els.rateButtons) {
      btn.addEventListener("click", async () => {
        const rate = Number(btn.dataset.rate);
        const res = await sendBg({ type: "UPDATE_SETTINGS", patch: { defaultPlaybackRate: rate } });
        if (res.ok && res.settings) {
          uiState.settings = res.settings;
        } else {
          uiState.settings.defaultPlaybackRate = rate;
        }
        pushConfigToMain({ applyRate: true });
        renderHud();
        await refreshStats();
      });
    }

    renderHud();
    scheduleHudAvoidance(0);
    setTimeout(() => scheduleHudAvoidance(0), 450);
    setTimeout(() => scheduleHudAvoidance(0), 1200);
  }

  function renderHud() {
    if (!uiState.root || !uiState.els.pill) return;
    const els = uiState.els;

    els.panel.hidden = !uiState.expanded;
    els.enabledToggle.checked = uiState.settings.enabled;
    els.fullPrefetchToggle.checked = uiState.settings.fullPrefetch;

    for (const btn of els.rateButtons) {
      btn.classList.toggle(
        "is-active",
        Math.abs(Number(btn.dataset.rate) - uiState.settings.defaultPlaybackRate) < 0.05
      );
    }

    els.holdSummary.textContent = uiState.settings.holdBoostEnabled
      ? `长按 ${formatKeyLabel(uiState.settings.holdBoostKey)} ${uiState.settings.holdBoostRate}x · 插件图标可配更多`
      : "长按倍速已关闭 · 插件图标可配更多";

    const s = uiState.stats;
    if (!uiState.settings.enabled) {
      els.dot.className = "fj-dot is-paused";
      els.pillText.textContent = "已暂停";
    } else if (uiState.fallbackNotice) {
      els.dot.className = "fj-dot is-paused";
      els.pillText.textContent = "原线路";
    } else if (s && s.active && s.totalBytes > 0) {
      const pct = Math.min(100, Math.round((s.cachedBytes / s.totalBytes) * 100));
      els.dot.className = s.speedBps > 1024 ? "fj-dot is-active" : "fj-dot is-ready";
      if (pct >= 100) {
        els.pillText.textContent = "已缓存 100%";
      } else if (s.isOverCached && s.speedBps < 1024) {
        els.pillText.textContent = `已缓冲 ${pct}%`;
      } else {
        els.pillText.textContent = `${formatSpeed(s.speedBps)} · ${pct}%`;
      }
    } else {
      els.dot.className = "fj-dot is-ready";
      els.pillText.textContent = "Flowjet";
    }

    if (s) {
      const pct =
        s.totalBytes > 0 ? Math.min(100, (s.cachedBytes / s.totalBytes) * 100) : 0;
      els.speed.textContent = formatSpeed(s.speedBps);
      els.workers.textContent = `${s.activeWorkers}/${s.concurrency}`;
      els.cachedText.textContent = `${formatMB(s.cachedBytes)} / ${formatMB(s.totalBytes)} MB (${Math.round(pct)}%)`;
      els.progressBar.style.width = `${pct.toFixed(1)}%`;

      if (uiState.settings.fullPrefetch) {
        els.budgetText.textContent = "整集";
      } else {
        const rateTag = s.playbackRate && s.playbackRate > 1.05 ? ` (${s.playbackRate}x)` : "";
        els.budgetText.textContent = `窗口 ${s.effectivePrefetchMb || 36} MB${rateTag}`;
      }
    }

    if (!uiState.expanded) {
      const newW = Math.round(els.pill.getBoundingClientRect().width || 0);
      if (newW > 0 && Math.abs(newW - uiState.lastPillWidth) >= 12) {
        uiState.lastPillWidth = newW;
        scheduleHudAvoidance(0);
      }
    }
  }

  async function refreshStats() {
    const stats = await requestMain("CYCITY_BOOST_GET_STATS", {}, 1000);
    if (stats) {
      uiState.stats = stats;
    }
    renderHud();
  }

  function handleIdlePurgeState(onPlay) {
    if (onPlay) {
      if (idlePurgeTimer) {
        clearTimeout(idlePurgeTimer);
        idlePurgeTimer = null;
      }
    } else if (!idlePurgeTimer) {
      idlePurgeTimer = setTimeout(() => {
        idlePurgeTimer = null;
        if (!isPlayPage()) {
          window.postMessage({ type: "CYCITY_BOOST_PURGE_IDLE" }, "*");
        }
      }, 60000);
    }
  }

  if (chrome?.runtime?.onMessage) {
    chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
      if (!msg || typeof msg.type !== "string") return;

      if (msg.type === "SETTINGS_CHANGED" && msg.settings) {
        const prevEnabled = uiState.settings.enabled;
        const prevRate = uiState.settings.defaultPlaybackRate;
        uiState.settings = { ...uiState.settings, ...msg.settings };

        cleanAds();
        ensureHud();
        pushConfigToMain({
          switchActive: prevEnabled !== uiState.settings.enabled,
          applyRate: Math.abs(prevRate - uiState.settings.defaultPlaybackRate) > 0.01
        });
        renderHud();
        sendResponse({ ok: true });
        return;
      }

      if (msg.type === "POPUP_GET_STATS") {
        sendResponse({
          ok: true,
          isPlayPage: isPlayPage(),
          host: location.hostname,
          stats: uiState.stats
        });
      }
    });
  }

  window.addEventListener("message", (event) => {
    if (event.source !== window || !event.data || typeof event.data !== "object") return;
    const msg = event.data;

    if (msg.type === "CYCITY_BOOST_STATS_RESP" && msg.requestId) {
      const resolver = pendingRequests.get(msg.requestId);
      if (resolver) {
        pendingRequests.delete(msg.requestId);
        resolver(msg.stats || null);
      }
      return;
    }

    if (msg.type === "CYCITY_BOOST_FALLBACK") {
      uiState.fallbackNotice = true;
      renderHud();
      return;
    }

    if (msg.type === "CYCITY_BOOST_ATTACHED") {
      uiState.fallbackNotice = false;
      renderHud();
    }
  });

  function init() {
    pushConfigToMain();
    window.postMessage({ type: "CYCITY_BOOST_PURGE_EXPIRED" }, "*");

    cleanAds();
    ensureHud();
    handleIdlePurgeState(isPlayPage());

    sendBg({ type: "GET_SETTINGS" }).then((settingsRes) => {
      if (settingsRes.ok && settingsRes.settings) {
        const prevEnabled = uiState.settings.enabled;
        const prevRate = uiState.settings.defaultPlaybackRate;
        uiState.settings = settingsRes.settings;
        cleanAds();
        ensureHud();
        pushConfigToMain({
          switchActive: prevEnabled !== uiState.settings.enabled,
          applyRate: Math.abs(prevRate - uiState.settings.defaultPlaybackRate) > 0.01
        });
        renderHud();
      }
    });

    const observer = new MutationObserver((mutations) => {
      scheduleCleanAds();
      if (uiState.root) {
        for (let i = 0; i < mutations.length; i++) {
          const t = mutations[i].target;
          if (t instanceof Node && uiState.root.contains(t)) continue;
          scheduleHudAvoidance(150);
          break;
        }
      }
    });
    observer.observe(document.documentElement || document, { childList: true, subtree: true });

    let lastHref = location.href;
    let wasOnPlay = isPlayPage();
    setInterval(async () => {
      const onPlay = isPlayPage();
      if (location.href !== lastHref) {
        lastHref = location.href;
        uiState.fallbackNotice = false;
        ensureHud();
        scheduleCleanAds();
        scheduleHudAvoidance(200);
      } else if (onPlay && uiState.settings.showHud && !uiState.root) {
        ensureHud();
      } else if ((!onPlay || !uiState.settings.showHud) && uiState.root) {
        removeHud();
      }

      if (onPlay !== wasOnPlay) {
        wasOnPlay = onPlay;
        handleIdlePurgeState(onPlay);
      }

      if (onPlay) {
        await refreshStats();
      }
    }, 1000);
  }

  if (document.readyState === "loading") {
    document.addEventListener(
      "DOMContentLoaded",
      () => {
        cleanAds();
        ensureHud();
      },
      { once: true }
    );
  }
  init();
})();
