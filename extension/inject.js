(() => {
  if (window.__CYCITY_BOOST_INJECTED__) return;
  window.__CYCITY_BOOST_INJECTED__ = true;

  const IS_TOP = window === window.top;
  const HOLD_THRESHOLD_MS = 220;

  const config = {
    enabled: true,
    concurrency: 24,
    prefetchMb: 36,
    fullPrefetch: false,
    holdBoostEnabled: true,
    holdBoostKey: "Space",
    holdBoostRate: 3.0,
    defaultPlaybackRate: 1.0
  };

  const srcDescriptor = Object.getOwnPropertyDescriptor(HTMLMediaElement.prototype, "src");
  if (!srcDescriptor || !srcDescriptor.set || !srcDescriptor.get) {
    return;
  }
  const origSrcSetter = srcDescriptor.set;
  const origSetAttribute = Element.prototype.setAttribute;
  const origRemoveAttribute = Element.prototype.removeAttribute;

  function shouldAccelerateUrl(url) {
    if (!config.enabled || typeof url !== "string") return false;
    if (url.startsWith("blob:") || url.startsWith("data:")) return false;
    let parsed;
    try {
      parsed = new URL(url, location.href);
    } catch {
      return false;
    }
    if (parsed.protocol !== "https:" && parsed.protocol !== "http:") return false;

    const pageHost = location.hostname.toLowerCase();
    const targetHost = parsed.hostname.toLowerCase();
    const lowerPath = parsed.pathname.toLowerCase();

    if (
      lowerPath.endsWith(".m3u8") ||
      lowerPath.endsWith(".m3u") ||
      lowerPath.endsWith(".mpd")
    ) {
      return false;
    }

    if (pageHost === "cycani.org" || pageHost.endsWith(".cycani.org")) {
      return targetHost.endsWith(".cycstream.com");
    }

    if (pageHost === "libvio.host" || pageHost.endsWith(".libvio.host")) {
      if (targetHost === pageHost) return false;
      return /\.(?:mp4|m4v|mov)$/i.test(lowerPath) || targetHost.includes("libvio.tw");
    }

    return false;
  }

  function findActiveVideo() {
    const active = window.CyCityBoostEngine?.getActiveSession()?.video;
    if (active && active.isConnected) return active;
    if (window.__CYCITY_BOOST_VIDEO__ && window.__CYCITY_BOOST_VIDEO__.isConnected) {
      return window.__CYCITY_BOOST_VIDEO__;
    }
    const videos = [...document.querySelectorAll("video")];
    return videos.find((v) => v.readyState > 0 || v.src || v.currentSrc) || videos[0] || null;
  }

  function postToTop(payload) {
    try {
      if (IS_TOP) {
        window.postMessage(payload, "*");
      } else {
        window.top.postMessage(payload, "*");
      }
    } catch {}
  }

  function forwardToChildIframes(payload) {
    if (!IS_TOP) return;
    const frames = document.querySelectorAll("iframe");
    for (let i = 0; i < frames.length; i++) {
      try {
        frames[i].contentWindow?.postMessage({ ...payload, __ccbFromTop: true }, "*");
      } catch {}
    }
  }

  function attachAccelerated(video, url) {
    const engine = window.CyCityBoostEngine;
    if (!engine) {
      origSrcSetter.call(video, url);
      return;
    }
    delete video.dataset.cycityFallbackUrl;
    video.dataset.cycityHookedUrl = url;
    video.dataset.cycityOrigUrl = url;
    window.__CYCITY_BOOST_LAST_ORIG__ = url;
    window.__CYCITY_BOOST_VIDEO__ = video;

    const onMetaApplyDefaultRate = () => {
      if (!holdState.active && config.defaultPlaybackRate && config.defaultPlaybackRate !== 1.0) {
        try {
          video.playbackRate = config.defaultPlaybackRate;
          engine.setPlaybackRate(config.defaultPlaybackRate);
        } catch {}
      }
    };
    video.addEventListener("loadedmetadata", onMetaApplyDefaultRate, { once: true });

    engine.attach(video, url, origSrcSetter, config, (origUrl, reason) => {
      postToTop({ type: "CYCITY_BOOST_FALLBACK", origUrl, reason: reason || "unknown" });
    });
    postToTop({ type: "CYCITY_BOOST_ATTACHED", origUrl: url });
  }

  function switchVideoMode(wantEnabled) {
    const engine = window.CyCityBoostEngine;
    const video = findActiveVideo();
    if (!video || !engine) return;
    const origUrl = video.dataset.cycityOrigUrl || window.__CYCITY_BOOST_LAST_ORIG__;
    if (!origUrl) return;

    const active = engine.getActiveSession();
    const isCurrentlyMse = Boolean(
      active && !active.destroyed && active.video === video && (video.src || "").startsWith("blob:")
    );

    if (wantEnabled && !isCurrentlyMse && shouldAccelerateUrl(origUrl)) {
      const resumeAt = Number.isFinite(video.currentTime) ? video.currentTime : 0;
      const wasPaused = video.paused;
      attachAccelerated(video, origUrl);
      if (resumeAt > 0.5) {
        video.addEventListener(
          "loadedmetadata",
          () => {
            if (Number.isFinite(video.duration) && resumeAt < video.duration) {
              video.currentTime = resumeAt;
            }
            if (!wasPaused) video.play().catch(() => {});
          },
          { once: true }
        );
      } else if (!wasPaused) {
        video.play().catch(() => {});
      }
    } else if (!wantEnabled && isCurrentlyMse) {
      const resumeAt = Number.isFinite(video.currentTime) ? video.currentTime : 0;
      const wasPaused = video.paused;
      engine.detachActive();
      origSrcSetter.call(video, origUrl);
      video.load();
      if (resumeAt > 0.5) {
        video.addEventListener(
          "loadedmetadata",
          () => {
            if (Number.isFinite(video.duration) && resumeAt < video.duration) {
              video.currentTime = resumeAt;
            }
            if (!wasPaused) video.play().catch(() => {});
          },
          { once: true }
        );
      } else if (!wasPaused) {
        video.play().catch(() => {});
      }
    }
  }

  Object.defineProperty(HTMLMediaElement.prototype, "src", {
    configurable: true,
    enumerable: true,
    get() {
      return srcDescriptor.get.call(this);
    },
    set(val) {
      if (this instanceof HTMLVideoElement) {
        const strVal = val === null || val === undefined ? "" : String(val);
        if (strVal !== this.dataset.cycityFallbackUrl) {
          delete this.dataset.cycityFallbackUrl;
          if (shouldAccelerateUrl(strVal)) {
            attachAccelerated(this, strVal);
            return;
          }
        }
        if (!strVal.startsWith("blob:")) {
          const active = window.CyCityBoostEngine?.getActiveSession();
          if (active && active.video === this) {
            window.CyCityBoostEngine.detachActive();
          }
          if (/^https?:\/\//i.test(strVal)) {
            this.dataset.cycityOrigUrl = strVal;
            window.__CYCITY_BOOST_LAST_ORIG__ = strVal;
            window.__CYCITY_BOOST_VIDEO__ = this;
          }
        }
      }
      origSrcSetter.call(this, val);
    }
  });

  Element.prototype.setAttribute = function cycitySetAttribute(name, value) {
    if (
      this instanceof HTMLVideoElement &&
      typeof name === "string" &&
      name.toLowerCase() === "src"
    ) {
      this.src = value;
      return;
    }
    return origSetAttribute.call(this, name, value);
  };

  Element.prototype.removeAttribute = function cycityRemoveAttribute(name) {
    if (
      this instanceof HTMLVideoElement &&
      typeof name === "string" &&
      name.toLowerCase() === "src"
    ) {
      const active = window.CyCityBoostEngine?.getActiveSession();
      if (active && active.video === this) {
        window.CyCityBoostEngine.detachActive();
      }
    }
    return origRemoveAttribute.call(this, name);
  };

  function inspectAndHookVideoElement(video) {
    if (!(video instanceof HTMLVideoElement)) return;
    if (!config.enabled) return;

    const active = window.CyCityBoostEngine?.getActiveSession();
    if (active && !active.destroyed && active.video === video) return;

    let rawSrc = video.getAttribute("src") || "";
    let fromSourceEl = false;
    if (!rawSrc) {
      const sourceEl = video.querySelector("source[src]");
      if (sourceEl) {
        rawSrc = sourceEl.getAttribute("src") || "";
        fromSourceEl = true;
      }
    }

    if (!rawSrc || rawSrc.startsWith("blob:") || !shouldAccelerateUrl(rawSrc)) return;
    if (video.dataset.cycityHookedUrl === rawSrc || video.dataset.cycityFallbackUrl === rawSrc) return;

    video.dataset.cycityHookedUrl = rawSrc;
    if (fromSourceEl) {
      for (const s of video.querySelectorAll("source")) s.remove();
    }
    try {
      video.pause();
    } catch {}
    attachAccelerated(video, rawSrc);
  }

  function scanVideosInNode(node) {
    if (!(node instanceof Element)) return;
    if (node instanceof HTMLVideoElement) {
      inspectAndHookVideoElement(node);
      return;
    }
    if (node.querySelectorAll) {
      const vids = node.querySelectorAll("video");
      for (let i = 0; i < vids.length; i++) {
        inspectAndHookVideoElement(vids[i]);
      }
    }
  }

  const videoObserver = new MutationObserver((mutations) => {
    if (!config.enabled) return;
    for (let i = 0; i < mutations.length; i++) {
      const m = mutations[i];
      if (m.type === "attributes") {
        inspectAndHookVideoElement(m.target);
      } else if (m.addedNodes) {
        for (let j = 0; j < m.addedNodes.length; j++) {
          scanVideosInNode(m.addedNodes[j]);
        }
      }
    }
  });
  videoObserver.observe(document, {
    childList: true,
    subtree: true,
    attributes: true,
    attributeFilter: ["src"]
  });

  document.addEventListener(
    "loadstart",
    (e) => {
      if (e.target instanceof HTMLVideoElement) {
        inspectAndHookVideoElement(e.target);
      }
    },
    true
  );

  // ── Hold-Key Speed Boost + Speed Overlay ──────────────────────────────────
  const holdState = {
    down: false,
    active: false,
    remoteForwarded: false,
    code: null,
    timer: null,
    video: null,
    prevRate: 1.0,
    startedFromPause: false,
    overlayEl: null
  };

  function isEditableTarget(target) {
    if (!(target instanceof Element)) return false;
    return Boolean(
      target.closest(
        'input, textarea, select, [contenteditable=""], [contenteditable="true"], [role="textbox"]'
      )
    );
  }

  function showSpeedOverlay(video, rate) {
    if (!holdState.overlayEl) {
      const el = document.createElement("div");
      el.id = "flowjet-speed-overlay";
      holdState.overlayEl = el;
    }
    const el = holdState.overlayEl;
    const isDark =
      typeof window.matchMedia === "function"
        ? window.matchMedia("(prefers-color-scheme: dark)").matches
        : true;
    el.setAttribute(
      "style",
      "position:fixed;top:24px;left:50%;transform:translateX(-50%);z-index:2147483647;" +
        "padding:6px 14px;border-radius:999px;backdrop-filter:blur(12px);-webkit-backdrop-filter:blur(12px);" +
        (isDark
          ? "background:rgba(20,20,23,0.84);color:#f4f4f5;border:1px solid rgba(255,255,255,0.14);box-shadow:0 8px 24px rgba(0,0,0,0.45);"
          : "background:rgba(255,255,255,0.88);color:#141416;border:1px solid rgba(0,0,0,0.10);box-shadow:0 8px 24px rgba(0,0,0,0.14);") +
        "font-size:12.5px;font-weight:600;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,'PingFang SC',sans-serif;" +
        "pointer-events:none;letter-spacing:0.2px;white-space:nowrap;"
    );
    el.textContent = `» ${rate}x 倍速中`;
    const mount =
      document.fullscreenElement ||
      (video && video.parentElement) ||
      document.body ||
      document.documentElement;
    if (mount && el.parentNode !== mount) {
      if (mount !== document.body && mount !== document.documentElement && mount !== document.fullscreenElement) {
        const cs = getComputedStyle(mount);
        if (cs.position === "static") {
          mount.style.position = "relative";
        }
        el.style.position = "absolute";
      } else {
        el.style.position = "fixed";
      }
      mount.appendChild(el);
    }
    el.style.display = "block";
  }

  function hideSpeedOverlay() {
    if (holdState.overlayEl) {
      holdState.overlayEl.style.display = "none";
    }
  }

  function activateHoldBoost(video) {
    if (!holdState.down || !video) return;
    holdState.active = true;
    holdState.prevRate = Number.isFinite(video.playbackRate) && video.playbackRate > 0 ? video.playbackRate : 1.0;
    holdState.startedFromPause = video.paused;
    if (video.paused) {
      video.play().catch(() => {});
    }
    const boostRate = Math.min(8, Math.max(1.25, Number(config.holdBoostRate) || 3.0));
    video.playbackRate = boostRate;
    window.CyCityBoostEngine?.setPlaybackRate(boostRate);
    showSpeedOverlay(video, boostRate);
  }

  function beginLocalHold(video, code) {
    if (holdState.down) return;
    holdState.down = true;
    holdState.active = false;
    holdState.code = code;
    holdState.video = video;
    holdState.timer = setTimeout(() => {
      activateHoldBoost(video);
    }, HOLD_THRESHOLD_MS);
  }

  function endLocalHold(fromBlur = false) {
    if (!holdState.down) return;
    clearTimeout(holdState.timer);
    holdState.timer = null;

    const wasActive = holdState.active;
    const video = holdState.video;
    const keyCode = holdState.code;
    const restoreRate = holdState.prevRate || config.defaultPlaybackRate || 1.0;
    const startedFromPause = holdState.startedFromPause;

    holdState.down = false;
    holdState.active = false;
    holdState.video = null;
    holdState.code = null;
    holdState.startedFromPause = false;

    if (wasActive && video) {
      video.playbackRate = restoreRate;
      if (startedFromPause && !video.paused) {
        video.pause();
      }
      window.CyCityBoostEngine?.setPlaybackRate(restoreRate);
      hideSpeedOverlay();
      return;
    }

    if (!fromBlur && video) {
      if (keyCode === "Space") {
        if (video.paused) video.play().catch(() => {});
        else video.pause();
      } else if (keyCode === "ArrowRight") {
        const dur = Number.isFinite(video.duration) ? video.duration : Infinity;
        video.currentTime = Math.min(dur, (video.currentTime || 0) + 5);
      } else if (keyCode === "ArrowLeft") {
        video.currentTime = Math.max(0, (video.currentTime || 0) - 5);
      }
    }
  }

  window.addEventListener(
    "keydown",
    (e) => {
      if (!config.holdBoostEnabled) return;
      if (e.ctrlKey || e.altKey || e.metaKey || e.isComposing) return;
      if (e.code !== config.holdBoostKey) return;
      if (isEditableTarget(e.target)) return;

      const video = findActiveVideo();
      if (video) {
        e.preventDefault();
        e.stopImmediatePropagation();
        if (e.repeat || holdState.down) return;
        beginLocalHold(video, e.code);
        return;
      }

      if (IS_TOP && document.querySelector("iframe")) {
        e.preventDefault();
        e.stopImmediatePropagation();
        if (e.repeat || holdState.remoteForwarded) return;
        holdState.remoteForwarded = true;
        holdState.code = e.code;
        forwardToChildIframes({ type: "CYCITY_BOOST_REMOTE_HOLD", phase: "down", code: e.code });
      }
    },
    true
  );

  window.addEventListener(
    "keyup",
    (e) => {
      if (e.code !== config.holdBoostKey && !holdState.down && !holdState.remoteForwarded) return;
      if (holdState.down && e.code === holdState.code) {
        e.preventDefault();
        e.stopImmediatePropagation();
        endLocalHold(false);
        return;
      }
      if (IS_TOP && holdState.remoteForwarded && e.code === holdState.code) {
        e.preventDefault();
        e.stopImmediatePropagation();
        holdState.remoteForwarded = false;
        holdState.code = null;
        forwardToChildIframes({ type: "CYCITY_BOOST_REMOTE_HOLD", phase: "up", code: e.code });
      }
    },
    true
  );

  window.addEventListener("blur", () => {
    endLocalHold(true);
    if (IS_TOP && holdState.remoteForwarded) {
      holdState.remoteForwarded = false;
      holdState.code = null;
      forwardToChildIframes({ type: "CYCITY_BOOST_REMOTE_HOLD", phase: "cancel" });
    }
  });

  // ── Cross-World & Cross-Iframe Message Handling ───────────────────────────
  const pendingIframeStats = new Map();
  let disconnectedChecks = 0;

  function checkAndDetachDisconnected(active) {
    if (active && active.video && !active.video.isConnected) {
      disconnectedChecks++;
      if (disconnectedChecks >= 2) {
        disconnectedChecks = 0;
        window.CyCityBoostEngine.detachActive();
      }
    } else {
      disconnectedChecks = 0;
    }
  }

  window.addEventListener("message", async (event) => {
    const isSameWindow = event.source === window;
    const isFromParent = !IS_TOP && event.source === window.parent;
    const isFromChild = IS_TOP && event.source !== window && event.origin === location.origin;

    if (!isSameWindow && !isFromParent && !isFromChild) return;
    const msg = event.data;
    if (!msg || typeof msg !== "object" || typeof msg.type !== "string") return;

    if (isFromChild) {
      if (msg.type === "CYCITY_BOOST_IFRAME_STATS_RESP" && msg.requestId) {
        const resolver = pendingIframeStats.get(msg.requestId);
        if (resolver && msg.stats?.active) {
          pendingIframeStats.delete(msg.requestId);
          resolver(msg.stats);
        }
      }
      return;
    }

    if (msg.type === "CYCITY_BOOST_CONFIG") {
      const prevEnabled = config.enabled;
      const prevDefaultRate = config.defaultPlaybackRate;
      if (msg.enabled !== undefined) config.enabled = Boolean(msg.enabled);
      if (msg.concurrency !== undefined) config.concurrency = Number(msg.concurrency) || 24;
      if (msg.prefetchMb !== undefined) config.prefetchMb = Number(msg.prefetchMb) || 36;
      if (msg.fullPrefetch !== undefined) config.fullPrefetch = Boolean(msg.fullPrefetch);
      if (msg.holdBoostEnabled !== undefined) config.holdBoostEnabled = Boolean(msg.holdBoostEnabled);
      if (msg.holdBoostKey !== undefined) config.holdBoostKey = String(msg.holdBoostKey || "Space");
      if (msg.holdBoostRate !== undefined) config.holdBoostRate = Number(msg.holdBoostRate) || 3.0;
      if (msg.defaultPlaybackRate !== undefined) {
        config.defaultPlaybackRate = Number(msg.defaultPlaybackRate) || 1.0;
      }

      window.CyCityBoostEngine?.updateConfig(config);

      if (msg.switchActive && prevEnabled !== config.enabled) {
        switchVideoMode(config.enabled);
      }

      if (msg.applyRate && config.defaultPlaybackRate !== prevDefaultRate && !holdState.active) {
        const v = findActiveVideo();
        if (v) {
          v.playbackRate = config.defaultPlaybackRate;
        }
        window.CyCityBoostEngine?.setPlaybackRate(config.defaultPlaybackRate);
      }

      if (IS_TOP && !msg.__ccbFromTop) {
        forwardToChildIframes(msg);
      }
      return;
    }

    if (msg.type === "CYCITY_BOOST_SET_RATE") {
      const rate = Math.min(8, Math.max(0.5, Number(msg.rate) || 1.0));
      config.defaultPlaybackRate = rate;
      const v = findActiveVideo();
      if (v && !holdState.active) {
        v.playbackRate = rate;
      }
      window.CyCityBoostEngine?.setPlaybackRate(rate);
      if (IS_TOP && !msg.__ccbFromTop) {
        forwardToChildIframes(msg);
      }
      return;
    }

    if (msg.type === "CYCITY_BOOST_REMOTE_HOLD" && !IS_TOP) {
      if (!config.holdBoostEnabled) return;
      if (msg.phase === "down") {
        const v = findActiveVideo();
        if (v) beginLocalHold(v, msg.code || config.holdBoostKey);
      } else if (msg.phase === "up") {
        endLocalHold(false);
      } else if (msg.phase === "cancel") {
        endLocalHold(true);
      }
      return;
    }

    if (msg.type === "CYCITY_BOOST_IFRAME_GET_STATS" && !IS_TOP) {
      const active = window.CyCityBoostEngine?.getActiveSession();
      checkAndDetachDisconnected(active);
      const stats = window.CyCityBoostEngine?.getStats(config) || null;
      try {
        window.parent.postMessage(
          { type: "CYCITY_BOOST_IFRAME_STATS_RESP", requestId: msg.requestId, stats },
          location.origin
        );
      } catch {}
      return;
    }

    if (msg.type === "CYCITY_BOOST_GET_STATS" && IS_TOP) {
      const active = window.CyCityBoostEngine?.getActiveSession();
      checkAndDetachDisconnected(active);
      const localStats = window.CyCityBoostEngine?.getStats(config) || null;
      if (localStats?.active || document.querySelectorAll("iframe").length === 0) {
        window.postMessage(
          { type: "CYCITY_BOOST_STATS_RESP", requestId: msg.requestId, stats: localStats },
          "*"
        );
        return;
      }

      // Query same-origin child iframes (e.g. libvio.host/vid/plyr/vr2.php)
      const iframeStats = await new Promise((resolve) => {
        const timer = setTimeout(() => {
          pendingIframeStats.delete(msg.requestId);
          resolve(null);
        }, 250);
        pendingIframeStats.set(msg.requestId, (st) => {
          clearTimeout(timer);
          resolve(st);
        });
        forwardToChildIframes({ type: "CYCITY_BOOST_IFRAME_GET_STATS", requestId: msg.requestId });
      });

      window.postMessage(
        {
          type: "CYCITY_BOOST_STATS_RESP",
          requestId: msg.requestId,
          stats: iframeStats || localStats
        },
        "*"
      );
      return;
    }

    if (msg.type === "CYCITY_BOOST_PURGE_EXPIRED") {
      window.CyCityBoostEngine?.purgeExpiredIfNeeded();
      if (IS_TOP && !msg.__ccbFromTop) forwardToChildIframes(msg);
      return;
    }

    if (msg.type === "CYCITY_BOOST_PURGE_IDLE") {
      window.CyCityBoostEngine?.purgeAllDiskCache();
      if (IS_TOP && !msg.__ccbFromTop) forwardToChildIframes(msg);
    }
  });

  window.addEventListener("pagehide", () => {
    endLocalHold(true);
    window.CyCityBoostEngine?.detachActive();
  });
})();
