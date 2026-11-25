(() => {
  if (window.CyCityBoostEngine) return;

  const MP4Box = window.MP4Box;
  const BLOCK_SIZE = 256 * 1024; // 256 KB
  const CACHE_NAME = "cycity-boost-v1";
  const CACHE_ORIGIN = "https://cycity-cache.local";
  const CACHE_TTL_MS = 2 * 60 * 60 * 1000; // 2 hours automatic expiry
  const HOT_RAM_MAX_BLOCKS = 512; // 128 MB per session
  const URGENT_WINDOW_BLOCKS = 12; // 3 MB ahead of playhead
  const BASE_PREFETCH_MB = 36; // Default ~36 MB lookahead at 1.0x when fullPrefetch is OFF
  const BASE_MSE_AHEAD_SEC = 75; // Scales up dynamically at higher playbackRate
  const HEDGE_THRESHOLD_MS = 1200;
  const SPEED_WINDOW_MS = 3000;
  const MAX_PENDING_SEGS_PER_TRACK = 12;
  const SEGMENT_SAMPLES = 48; // ~2s per fMP4 fragment

  function sleep(ms) {
    return new Promise((r) => setTimeout(r, ms));
  }

  async function sha256Hex(text) {
    if (window.crypto?.subtle) {
      const data = new TextEncoder().encode(text);
      const hash = await window.crypto.subtle.digest("SHA-256", data);
      return Array.from(new Uint8Array(hash), (b) => b.toString(16).padStart(2, "0")).join("");
    }
    // Fallback FNV-1a 64-bit hex if subtle unavailable
    let h1 = 0x811c9dc5;
    let h2 = 0x9e3779b9;
    for (let i = 0; i < text.length; i++) {
      const c = text.charCodeAt(i);
      h1 = Math.imul(h1 ^ c, 0x01000193) >>> 0;
      h2 = Math.imul(h2 ^ (c + i), 0x85ebca6b) >>> 0;
    }
    return h1.toString(16).padStart(8, "0") + h2.toString(16).padStart(8, "0");
  }

  function parseContentRangeTotal(header) {
    if (!header) return null;
    const idx = header.lastIndexOf("/");
    if (idx < 0) return null;
    const val = header.slice(idx + 1).trim();
    if (!val || val === "*") return null;
    const n = Number(val);
    return Number.isSafeInteger(n) && n >= 0 ? n : null;
  }

  function normalizeCodecMime(type, codec) {
    let c = String(codec || "").trim();
    // Some MP4 boxes report mp4a.40.02 which MSE expects as mp4a.40.2
    c = c.replace(/mp4a\.40\.0+(\d+)/i, "mp4a.40.$1");
    return `${type}/mp4; codecs="${c}"`;
  }

  function isBufferedAt(buffered, timeSec, tolerance = 0.4) {
    if (!buffered || buffered.length === 0) return false;
    for (let i = 0; i < buffered.length; i++) {
      const s = buffered.start(i);
      const e = buffered.end(i);
      if (timeSec >= s - tolerance && timeSec <= e - 0.1) {
        return true;
      }
    }
    return false;
  }

  function bufferedAheadSec(video) {
    if (!video || !video.buffered || video.buffered.length === 0) return 0;
    const t = Number.isFinite(video.currentTime) ? video.currentTime : 0;
    for (let i = 0; i < video.buffered.length; i++) {
      const s = video.buffered.start(i);
      const e = video.buffered.end(i);
      if (t >= s - 0.5 && t <= e + 0.5) {
        return Math.max(0, e - t);
      }
    }
    return 0;
  }

  class SpeedMeter {
    constructor() {
      this.samples = [];
      this.peakBps = 0;
    }

    record(bytes) {
      const now = performance.now();
      this.samples.push([now, bytes]);
      this.prune(now);
      const cur = this.compute(now);
      if (cur > this.peakBps) this.peakBps = cur;
    }

    prune(now) {
      while (this.samples.length > 0 && now - this.samples[0][0] > SPEED_WINDOW_MS) {
        this.samples.shift();
      }
    }

    compute(now) {
      this.prune(now);
      if (this.samples.length === 0) return 0;
      let total = 0;
      for (let i = 0; i < this.samples.length; i++) {
        total += this.samples[i][1];
      }
      const oldest = this.samples[0][0];
      const spanSec = Math.min(SPEED_WINDOW_MS, Math.max(600, now - oldest)) / 1000;
      return Math.round(total / spanSec);
    }

    snapshot() {
      const now = performance.now();
      const speedBps = this.compute(now);
      if (speedBps > this.peakBps) this.peakBps = speedBps;
      return { speedBps, peakBps: this.peakBps };
    }
  }

  class BlockStore {
    constructor(videoKey) {
      this.videoKey = videoKey;
      this.ram = new Map();
      this.cache = null;
      this.diskSupported = typeof window.caches !== "undefined";
    }

    async open() {
      if (!this.diskSupported) return null;
      try {
        this.cache = await window.caches.open(CACHE_NAME);
      } catch {
        this.cache = null;
        this.diskSupported = false;
      }
      return this.cache;
    }

    metaUrl() {
      return `${CACHE_ORIGIN}/${this.videoKey}/meta`;
    }

    blockUrl(idx) {
      return `${CACHE_ORIGIN}/${this.videoKey}/${idx}`;
    }

    async readMetaAndCompletedBlocks() {
      const cache = await this.open();
      if (!cache) return { totalSize: null, diskBlocks: [] };

      let totalSize = null;
      try {
        const metaResp = await cache.match(this.metaUrl());
        if (metaResp) {
          const meta = await metaResp.json();
          if (meta && Number.isSafeInteger(meta.totalSize) && meta.totalSize > 0) {
            totalSize = meta.totalSize;
          }
        }
      } catch {}

      const diskBlocks = [];
      if (totalSize !== null) {
        try {
          const prefix = `${CACHE_ORIGIN}/${this.videoKey}/`;
          const reqs = await cache.keys();
          for (let i = 0; i < reqs.length; i++) {
            const url = reqs[i].url;
            if (!url.startsWith(prefix)) continue;
            const suffix = url.slice(prefix.length);
            if (/^\d+$/.test(suffix)) {
              diskBlocks.push(Number(suffix));
            }
          }
        } catch {}
      }
      return { totalSize, diskBlocks };
    }

    async saveMeta(totalSize) {
      if (!this.cache) await this.open();
      if (!this.cache) return;
      try {
        const resp = new Response(
          JSON.stringify({ totalSize, blockSize: BLOCK_SIZE, updatedAt: Date.now() }),
          { headers: { "Content-Type": "application/json" } }
        );
        await this.cache.put(this.metaUrl(), resp);
      } catch {}
    }

    getRam(idx) {
      const val = this.ram.get(idx);
      if (!val) return null;
      this.ram.delete(idx);
      this.ram.set(idx, val);
      return val;
    }

    putRam(idx, uint8) {
      if (this.ram.has(idx)) {
        this.ram.delete(idx);
      } else if (this.ram.size >= HOT_RAM_MAX_BLOCKS) {
        const oldest = this.ram.keys().next().value;
        if (oldest !== undefined) this.ram.delete(oldest);
      }
      this.ram.set(idx, uint8);
    }

    async getDisk(idx) {
      if (!this.cache) return null;
      try {
        const resp = await this.cache.match(this.blockUrl(idx));
        if (!resp) return null;
        const ab = await resp.arrayBuffer();
        const u8 = new Uint8Array(ab);
        this.putRam(idx, u8);
        return u8;
      } catch {
        return null;
      }
    }

    putDisk(idx, uint8) {
      if (!this.cache) return;
      // Fire-and-forget async Cache API write; clone bytes so RAM buffer stays isolated
      try {
        const resp = new Response(uint8, {
          headers: { "Content-Type": "application/octet-stream" }
        });
        this.cache.put(this.blockUrl(idx), resp).catch(() => {});
      } catch {}
    }

    clearRam() {
      this.ram.clear();
    }

    async purgeOtherEpisodes(keepVideoKey) {
      if (!this.cache) await this.open();
      if (!this.cache) return 0;
      let removed = 0;
      try {
        const keepPrefix = `${CACHE_ORIGIN}/${keepVideoKey}/`;
        const reqs = await this.cache.keys();
        const toDelete = [];
        let hasKeepKeys = false;
        for (let i = 0; i < reqs.length; i++) {
          if (reqs[i].url.startsWith(keepPrefix)) {
            hasKeepKeys = true;
          } else {
            toDelete.push(reqs[i]);
          }
        }
        if (toDelete.length === 0) return 0;

        if (!hasKeepKeys) {
          // Fast path when switching to a new episode: drop entire old cache store in one call
          await window.caches.delete(CACHE_NAME);
          this.cache = await window.caches.open(CACHE_NAME);
          return toDelete.length;
        }

        // Otherwise delete stale entries in small batches so CacheStorage stays responsive
        for (let i = 0; i < toDelete.length; i += 16) {
          const batch = toDelete.slice(i, i + 16);
          await Promise.all(batch.map((req) => this.cache.delete(req).catch(() => {})));
          removed += batch.length;
        }
      } catch {}
      return removed;
    }
  }

  // Block states: 0 = Missing, 1 = InFlight, 2 = DiskOnly, 3 = RamReady
  const STATE_MISSING = 0;
  const STATE_INFLIGHT = 1;
  const STATE_DISK = 2;
  const STATE_RAM = 3;

  class ShardDownloader {
    constructor(origUrl, videoKey, config) {
      this.origUrl = origUrl;
      this.parsedUrl = new URL(origUrl);
      this.parsedUrl.hash = "";
      this.cleanUrl = this.parsedUrl.toString();
      this.videoKey = videoKey;
      this.store = new BlockStore(videoKey);
      this.concurrency = Math.min(32, Math.max(4, Number(config.concurrency) || 24));
      this.basePrefetchMb = Math.max(16, Number(config.prefetchMb) || BASE_PREFETCH_MB);
      this.fullPrefetch = Boolean(config.fullPrefetch);
      this.playbackRate = Math.min(8, Math.max(0.5, Number(config.playbackRate) || 1.0));
      this.supportsWildcard = this.parsedUrl.hostname.endsWith(".cycstream.com");
      this.salt = Math.random().toString(36).slice(2, 4).padEnd(2, "0");
      this.wildcardDisabled = false;

      this.totalSize = 0;
      this.totalBlocks = 0;
      this.states = new Uint8Array(0);
      this.inFlightMap = new Map(); // blockIdx -> { startedAt, hedged, waiters: [], ac: AbortController }
      this.cursorBlock = 0;
      this.activeWorkers = 0;
      this.cachedCount = 0;
      this.cacheHits = 0;
      this.cacheHitBytes = 0;
      this.speedMeter = new SpeedMeter();
      this.destroyed = false;
      this.abortController = new AbortController();
      this.wakeResolvers = [];
      this.workersStarted = false;
      this.refillActive = true;
    }

    contiguousCachedAhead() {
      let ahead = 0;
      for (let i = this.cursorBlock; i < this.totalBlocks; i++) {
        const s = this.states[i];
        if (s === STATE_DISK || s === STATE_RAM) ahead++;
        else break;
      }
      return ahead;
    }

    syncRefillState() {
      if (this.fullPrefetch || this.totalBlocks === 0) {
        this.refillActive = true;
        return;
      }
      const targetBlocks = Math.ceil((this.effectivePrefetchMb() * 1024 * 1024) / BLOCK_SIZE);
      const lowWaterBlocks = Math.max(URGENT_WINDOW_BLOCKS + 8, Math.floor(targetBlocks * 0.6));
      const remaining = Math.max(0, this.totalBlocks - this.cursorBlock);
      const highTarget = Math.min(remaining, targetBlocks);
      const lowTarget = Math.min(remaining, lowWaterBlocks);
      const ahead = this.contiguousCachedAhead();
      if (this.refillActive && ahead >= highTarget) {
        this.refillActive = false;
      } else if (!this.refillActive && ahead < lowTarget) {
        this.refillActive = true;
      }
    }

    effectiveConcurrency() {
      return this.supportsWildcard && !this.wildcardDisabled
        ? this.concurrency
        : Math.min(this.concurrency, 8);
    }

    effectivePrefetchMb() {
      if (this.fullPrefetch && this.totalSize > 0) {
        return Math.max(this.basePrefetchMb, Math.ceil(this.totalSize / (1024 * 1024)));
      }
      return Math.min(256, Math.round(this.basePrefetchMb * Math.max(1, this.playbackRate)));
    }

    lookaheadEndBlock() {
      if (this.totalBlocks === 0) return 0;
      if (this.fullPrefetch) return this.totalBlocks;
      const targetBlocks = Math.ceil((this.effectivePrefetchMb() * 1024 * 1024) / BLOCK_SIZE);
      return Math.min(this.totalBlocks, this.cursorBlock + targetBlocks);
    }

    shardUrl(workerIdx) {
      if (!this.supportsWildcard || this.wildcardDisabled) {
        return this.cleanUrl;
      }
      const tag = String(workerIdx % 48).padStart(2, "0");
      return `${this.parsedUrl.protocol}//c${this.salt}${tag}.cycstream.com${this.parsedUrl.pathname}${this.parsedUrl.search}`;
    }

    blockLen(idx) {
      if (idx < 0 || idx >= this.totalBlocks) return 0;
      const start = idx * BLOCK_SIZE;
      return Math.min(BLOCK_SIZE, this.totalSize - start);
    }

    async init() {
      const { totalSize: cachedTotal, diskBlocks } = await this.store.readMetaAndCompletedBlocks();
      let totalSize = cachedTotal;

      if (!totalSize) {
        const probeUrl = this.shardUrl(0);
        const refPolicy = this.supportsWildcard ? "no-referrer" : "strict-origin-when-cross-origin";
        let resp;
        try {
          resp = await fetch(probeUrl, {
            headers: { Range: "bytes=0-0" },
            mode: "cors",
            credentials: "omit",
            referrerPolicy: refPolicy,
            signal: this.abortController.signal
          });
        } catch (err) {
          if (probeUrl !== this.cleanUrl && !this.destroyed) {
            this.wildcardDisabled = true;
            resp = await fetch(this.cleanUrl, {
              headers: { Range: "bytes=0-0" },
              mode: "cors",
              credentials: "omit",
              referrerPolicy: "strict-origin-when-cross-origin",
              signal: this.abortController.signal
            });
          } else {
            throw err;
          }
        }

        if (!resp.ok && resp.status !== 206) {
          throw new Error(`upstream probe HTTP ${resp.status}`);
        }
        totalSize = parseContentRangeTotal(resp.headers.get("content-range"));
        if (!totalSize && resp.status === 200) {
          const cl = Number(resp.headers.get("content-length"));
          if (Number.isSafeInteger(cl) && cl > 0) totalSize = cl;
        }
        try {
          await resp.body?.cancel();
        } catch {}

        if (!totalSize || totalSize <= 0) {
          throw new Error("unable to determine video totalSize");
        }
      }

      // Evict older episodes first (awaiting fast drop if switching episodes), then save current meta
      await this.store.purgeOtherEpisodes(this.videoKey);
      this.store.saveMeta(totalSize);

      this.totalSize = totalSize;
      this.totalBlocks = Math.max(1, Math.ceil(totalSize / BLOCK_SIZE));
      this.states = new Uint8Array(this.totalBlocks);

      for (let i = 0; i < diskBlocks.length; i++) {
        const idx = diskBlocks[i];
        if (idx >= 0 && idx < this.totalBlocks && this.states[idx] === STATE_MISSING) {
          this.states[idx] = STATE_DISK;
          this.cachedCount++;
        }
      }

      this.ensureWorkers();
      return totalSize;
    }

    updateConfig(patch, isSessionReady = true) {
      const prevFull = this.fullPrefetch;
      const prevBase = this.basePrefetchMb;
      if (patch.concurrency !== undefined) {
        this.concurrency = Math.min(32, Math.max(4, Number(patch.concurrency) || 24));
      }
      if (patch.prefetchMb !== undefined) {
        this.basePrefetchMb = Math.max(16, Number(patch.prefetchMb) || BASE_PREFETCH_MB);
      }
      if (patch.fullPrefetch !== undefined) {
        this.fullPrefetch = Boolean(patch.fullPrefetch);
      }
      if ((prevFull && !this.fullPrefetch) || this.basePrefetchMb < prevBase) {
        this.enforceBufferBudget(isSessionReady);
      }
      this.syncRefillState();
      this.wakeAll();
    }

    setPlaybackRate(rate, isSessionReady = true) {
      const next = Math.min(8, Math.max(0.5, Number(rate) || 1.0));
      const prev = this.playbackRate;
      this.playbackRate = next;
      if (next < prev && !this.fullPrefetch) {
        this.enforceBufferBudget(isSessionReady);
      }
      this.syncRefillState();
      this.wakeAll();
    }

    enforceBufferBudget(isSessionReady = true) {
      if (this.fullPrefetch || this.totalBlocks === 0) return 0;
      const lookaheadEnd = this.lookaheadEndBlock();
      let aborted = 0;
      for (const [idx, entry] of Array.from(this.inFlightMap.entries())) {
        if (entry.waiters.length > 0) continue;
        const isCritical = idx <= 3 || idx === this.totalBlocks - 1;
        if (idx >= lookaheadEnd && (isSessionReady || !isCritical)) {
          aborted++;
          this.inFlightMap.delete(idx);
          if (this.states[idx] === STATE_INFLIGHT) {
            this.states[idx] = STATE_MISSING;
          }
          for (let i = 0; i < entry.waiters.length; i++) {
            entry.waiters[i](null);
          }
          try {
            entry.ac.abort();
          } catch {}
        }
      }
      this.syncRefillState();
      return aborted;
    }

    setCursorByte(byteOffset) {
      const prev = this.cursorBlock;
      const idx = Math.min(
        this.totalBlocks - 1,
        Math.max(0, Math.floor(byteOffset / BLOCK_SIZE))
      );
      if (idx !== prev) {
        this.cursorBlock = idx;
        this.syncRefillState();
        if (this.refillActive || idx < prev || Math.abs(idx - prev) > 4) {
          this.wakeAll();
        }
      }
    }

    wakeAll() {
      const list = this.wakeResolvers.splice(0, this.wakeResolvers.length);
      for (let i = 0; i < list.length; i++) list[i]();
    }

    waitWake(timeoutMs = 400) {
      return new Promise((resolve) => {
        let done = false;
        const finish = () => {
          if (done) return;
          done = true;
          clearTimeout(timer);
          resolve();
        };
        const timer = setTimeout(finish, timeoutMs);
        this.wakeResolvers.push(finish);
      });
    }

    ensureWorkers() {
      if (this.workersStarted || this.destroyed) return;
      this.workersStarted = true;
      for (let i = 0; i < 32; i++) {
        this.workerLoop(i);
      }
    }

    pickNextBlock() {
      if (this.destroyed || this.totalBlocks === 0) return null;
      this.syncRefillState();
      const total = this.totalBlocks;
      const cursor = Math.min(total - 1, Math.max(0, this.cursorBlock));
      const lookaheadEnd = this.lookaheadEndBlock();

      // 1. Critical head (0..1MB) & last block (for non-faststart moov)
      const critical = [0, 1, 2, 3, total - 1];
      for (let i = 0; i < critical.length; i++) {
        const idx = critical[i];
        if (idx >= 0 && idx < total && this.states[idx] === STATE_MISSING) {
          return idx;
        }
      }

      // 2. Urgent window at playback cursor
      const urgentEnd = Math.min(total, cursor + URGENT_WINDOW_BLOCKS);
      for (let idx = cursor; idx < urgentEnd; idx++) {
        if (this.states[idx] === STATE_MISSING) return idx;
      }

      // 3. Lookahead prefetch window (hysteresis batch refill when fullPrefetch is OFF)
      if (this.fullPrefetch || this.refillActive) {
        for (let idx = urgentEnd; idx < lookaheadEnd; idx++) {
          if (this.states[idx] === STATE_MISSING) return idx;
        }
      }

      // 4. Wrap-around if fullPrefetch is active
      if (this.fullPrefetch) {
        for (let idx = 0; idx < cursor; idx++) {
          if (this.states[idx] === STATE_MISSING) return idx;
        }
      }
      return null;
    }

    async workerLoop(workerIdx) {
      let errors = 0;
      while (!this.destroyed) {
        if (workerIdx >= this.effectiveConcurrency()) {
          await this.waitWake(1000);
          continue;
        }
        const idx = this.pickNextBlock();
        if (idx === null) {
          await this.waitWake(400);
          continue;
        }

        const entry = this.markInFlight(idx);
        this.activeWorkers++;
        const ok = await this.downloadBlock(idx, workerIdx, entry);
        this.activeWorkers--;

        if (ok) {
          errors = 0;
        } else {
          errors++;
          await sleep(Math.min(1500, 150 * Math.min(errors, 8)));
        }
      }
    }

    markInFlight(idx) {
      this.states[idx] = STATE_INFLIGHT;
      let entry = this.inFlightMap.get(idx);
      if (!entry) {
        entry = {
          startedAt: performance.now(),
          hedged: false,
          waiters: [],
          ac: new AbortController()
        };
        this.inFlightMap.set(idx, entry);
      }
      return entry;
    }

    resolveInFlight(idx, u8OrNull, expectedEntry = null) {
      const entry = this.inFlightMap.get(idx);
      if (!entry || (expectedEntry && entry !== expectedEntry)) return;
      this.inFlightMap.delete(idx);
      for (let i = 0; i < entry.waiters.length; i++) {
        entry.waiters[i](u8OrNull);
      }
    }

    async downloadBlock(idx, workerIdx, entry) {
      const len = this.blockLen(idx);
      if (len <= 0) {
        this.resolveInFlight(idx, null, entry);
        return true;
      }
      const start = idx * BLOCK_SIZE;
      const end = start + len - 1;
      const url = this.shardUrl(workerIdx);
      const refPolicy = this.supportsWildcard ? "no-referrer" : "strict-origin-when-cross-origin";

      try {
        const resp = await fetch(url, {
          headers: { Range: `bytes=${start}-${end}` },
          mode: "cors",
          credentials: "omit",
          referrerPolicy: refPolicy,
          signal: entry.ac.signal
        });

        const validStatus =
          resp.status === 206 || (resp.status === 200 && start === 0 && len === this.totalSize);
        if (!validStatus) {
          if ((resp.status === 403 || resp.status === 404) && !this.wildcardDisabled && this.supportsWildcard) {
            this.wildcardDisabled = true;
          }
          try { await resp.body?.cancel(); } catch {}
          this.failInFlight(idx, entry);
          return false;
        }

        const buf = new Uint8Array(len);
        let filled = 0;
        const reader = resp.body.getReader();
        while (true) {
          const { done, value } = await reader.read();
          if (done) break;
          if (this.destroyed || entry.ac.signal.aborted) {
            try { await reader.cancel(); } catch {}
            this.failInFlight(idx, entry);
            return false;
          }
          const copyLen = Math.min(value.byteLength, len - filled);
          if (copyLen > 0) {
            buf.set(value.subarray(0, copyLen), filled);
            filled += copyLen;
            this.speedMeter.record(copyLen);
          }
          if (filled >= len) {
            try { await reader.cancel(); } catch {}
            break;
          }
        }

        if (filled !== len || entry.ac.signal.aborted || this.inFlightMap.get(idx) !== entry) {
          this.failInFlight(idx, entry);
          return false;
        }

        if (this.states[idx] !== STATE_RAM) {
          this.store.putRam(idx, buf);
          this.store.putDisk(idx, buf);
          if (this.states[idx] === STATE_MISSING || this.states[idx] === STATE_INFLIGHT) {
            this.cachedCount++;
          }
          this.states[idx] = STATE_RAM;
          this.syncRefillState();
        }
        this.resolveInFlight(idx, buf, entry);
        return true;
      } catch {
        this.failInFlight(idx, entry);
        return false;
      }
    }

    failInFlight(idx, expectedEntry = null) {
      const current = this.inFlightMap.get(idx);
      if (expectedEntry && current !== expectedEntry) {
        return;
      }
      if (this.states[idx] === STATE_INFLIGHT) {
        this.states[idx] = STATE_MISSING;
      }
      this.resolveInFlight(idx, null, expectedEntry);
      this.wakeAll();
    }

    async readBlock(idx) {
      const deadline = performance.now() + 35000;
      let waitedForNet = false;

      while (!this.destroyed) {
        const ramHit = this.store.getRam(idx);
        if (ramHit) {
          if (!waitedForNet) {
            this.cacheHits++;
            this.cacheHitBytes += ramHit.byteLength;
          }
          return ramHit;
        }

        const st = this.states[idx];
        if (st === STATE_DISK) {
          const diskData = await this.store.getDisk(idx);
          if (diskData) {
            this.states[idx] = STATE_RAM;
            if (!waitedForNet) {
              this.cacheHits++;
              this.cacheHitBytes += diskData.byteLength;
            }
            return diskData;
          }
          this.states[idx] = STATE_MISSING;
        }

        waitedForNet = true;
        if (this.states[idx] === STATE_MISSING) {
          const newEntry = this.markInFlight(idx);
          const shardIdx = (idx + 5) % Math.max(1, this.effectiveConcurrency());
          this.activeWorkers++;
          this.downloadBlock(idx, shardIdx, newEntry).finally(() => {
            this.activeWorkers--;
          });
        }

        const entry = this.inFlightMap.get(idx);
        if (entry) {
          if (
            !entry.hedged &&
            idx <= this.cursorBlock + 2 &&
            performance.now() - entry.startedAt >= HEDGE_THRESHOLD_MS
          ) {
            entry.hedged = true;
            const hedgeShard = (idx + 17) % Math.max(this.effectiveConcurrency(), 24);
            this.activeWorkers++;
            this.downloadBlock(idx, hedgeShard, entry).finally(() => {
              this.activeWorkers--;
            });
          }

          const res = await new Promise((resolve) => {
            let settled = false;
            const finish = (v) => {
              if (settled) return;
              settled = true;
              clearTimeout(timer);
              resolve(v);
            };
            const timer = setTimeout(() => finish("check"), 500);
            entry.waiters.push(finish);
          });
          if (res instanceof Uint8Array) return res;
        } else {
          await sleep(100);
        }

        if (performance.now() > deadline) {
          throw new Error(`timeout waiting for block ${idx}`);
        }
      }
      throw new Error("downloader destroyed");
    }

    getStats() {
      const { speedBps, peakBps } = this.speedMeter.snapshot();
      let cachedBytes = 0;
      const lastLen = this.totalSize - (this.totalBlocks - 1) * BLOCK_SIZE;
      for (let i = 0; i < this.totalBlocks; i++) {
        const s = this.states[i];
        if (s === STATE_DISK || s === STATE_RAM) {
          cachedBytes += i === this.totalBlocks - 1 ? lastLen : BLOCK_SIZE;
        }
      }
      let bufferAheadBlocks = 0;
      for (let i = this.cursorBlock; i < this.totalBlocks; i++) {
        const s = this.states[i];
        if (s === STATE_DISK || s === STATE_RAM) bufferAheadBlocks++;
        else break;
      }
      const bufferAheadBytes = Math.min(this.totalSize, bufferAheadBlocks * BLOCK_SIZE);
      const effPrefetchMb = this.effectivePrefetchMb();
      const targetBudgetBytes = effPrefetchMb * 1024 * 1024;
      return {
        active: !this.destroyed,
        key: this.videoKey,
        speedBps,
        peakSpeedBps: peakBps,
        cachedBytes,
        totalBytes: this.totalSize,
        bufferAheadBytes,
        activeWorkers: this.activeWorkers,
        concurrency: this.effectiveConcurrency(),
        configuredConcurrency: this.concurrency,
        prefetchMb: effPrefetchMb,
        effectivePrefetchMb: effPrefetchMb,
        fullPrefetch: this.fullPrefetch,
        playbackRate: this.playbackRate,
        isOverCached: !this.fullPrefetch && (!this.refillActive || bufferAheadBytes >= targetBudgetBytes),
        supportsWildcard: this.supportsWildcard && !this.wildcardDisabled,
        cacheHits: this.cacheHits,
        cacheHitBytes: this.cacheHitBytes
      };
    }

    destroy() {
      this.destroyed = true;
      try {
        this.abortController.abort();
      } catch {}
      for (const [idx, entry] of Array.from(this.inFlightMap.entries())) {
        try {
          entry.ac.abort();
        } catch {}
        this.resolveInFlight(idx, null, entry);
      }
      this.wakeAll();
      this.store.clearRam();
    }
  }

  class MseSession {
    constructor(video, origUrl, origSrcSetter, config, onFallback, onStats) {
      this.video = video;
      this.origUrl = origUrl;
      this.origSrcSetter = origSrcSetter;
      this.config = config;
      this.onFallback = onFallback;
      this.onStats = onStats;

      this.destroyed = false;
      this.mediaSource = null;
      this.blobUrl = null;
      this.mp4box = null;
      this.downloader = null;
      this.tracks = new Map(); // id -> TrackState
      this.isReady = false;
      this.feedOffset = 0;
      this.seekEpoch = 0;
      this.pendingSeekTime = null;
      this.seekDebounceTimer = null;
      this.eofFlushed = false;
      this.endOfStreamCalled = false;
      this.feedWake = [];
      this.lastEvictAt = 0;
      this.playbackRate = Math.min(8, Math.max(0.5, Number(config.defaultPlaybackRate) || 1.0));

      this._onSeeking = this.handleSeeking.bind(this);
      this._onTimeUpdate = this.handleTimeUpdate.bind(this);
      this._onSourceOpen = this.handleSourceOpen.bind(this);
      this._onRateChange = this.handleRateChange.bind(this);
    }

    effectiveMseAheadSec() {
      return Math.min(120, Math.round(BASE_MSE_AHEAD_SEC * Math.max(1, this.playbackRate)));
    }

    async start() {
      if (typeof MediaSource === "undefined" || typeof MP4Box === "undefined") {
        this.fallback("missing-mse-or-mp4box");
        return;
      }
      const parsed = new URL(this.origUrl);
      const hashMatch = (parsed.hash || "").match(/t=(\d+(?:\.\d+)?)/i);
      if (hashMatch) {
        const t = parseFloat(hashMatch[1]);
        if (Number.isFinite(t) && t > 0.5) {
          this.pendingSeekTime = t;
        }
      }

      const pathname = parsed.pathname;
      const videoKey = await sha256Hex(pathname);
      if (this.destroyed) return;

      const dlConfig = { ...this.config, playbackRate: this.playbackRate };
      this.downloader = new ShardDownloader(this.origUrl, videoKey, dlConfig);
      this.mediaSource = new MediaSource();
      this.blobUrl = URL.createObjectURL(this.mediaSource);

      this.mediaSource.addEventListener("sourceopen", this._onSourceOpen, { once: true });
      this.video.addEventListener("seeking", this._onSeeking);
      this.video.addEventListener("timeupdate", this._onTimeUpdate);
      this.video.addEventListener("ratechange", this._onRateChange);

      this.origSrcSetter.call(this.video, this.blobUrl);
    }

    async handleSourceOpen() {
      if (this.destroyed) return;
      try {
        await this.downloader.init();
      } catch (err) {
        this.fallback(`probe-failed: ${err?.message || err}`);
        return;
      }
      if (this.destroyed || this.mediaSource.readyState !== "open") return;

      this.mp4box = MP4Box.createFile();
      this.mp4box.onError = (e) => {
        if (!this.destroyed) this.fallback(`mp4box-error: ${e}`);
      };
      this.mp4box.onReady = (info) => this.handleMp4Ready(info);
      this.mp4box.onSegment = (id, user, buffer, sampleNumber, last) =>
        this.handleSegment(id, user, buffer, sampleNumber, last);

      this.feederLoop();
    }

    handleMp4Ready(info) {
      if (this.destroyed || !this.mediaSource || this.mediaSource.readyState !== "open") return;
      try {
        const dur =
          info.duration && info.timescale ? info.duration / info.timescale : 0;
        if (Number.isFinite(dur) && dur > 0) {
          this.mediaSource.duration = dur;
        }

        const chosen = [];
        const vTrack = info.videoTracks && info.videoTracks[0];
        if (!vTrack) {
          this.fallback("no-video-track");
          return;
        }
        const vMime = normalizeCodecMime("video", vTrack.codec);
        if (!MediaSource.isTypeSupported(vMime)) {
          this.fallback(`unsupported-video-codec: ${vMime}`);
          return;
        }
        chosen.push({ track: vTrack, kind: "video", mime: vMime });

        const aTrack = info.audioTracks && info.audioTracks[0];
        if (aTrack) {
          const aMime = normalizeCodecMime("audio", aTrack.codec);
          if (MediaSource.isTypeSupported(aMime)) {
            chosen.push({ track: aTrack, kind: "audio", mime: aMime });
          }
        }

        for (let i = 0; i < chosen.length; i++) {
          const { track, kind, mime } = chosen[i];
          const sb = this.mediaSource.addSourceBuffer(mime);
          const trackState = {
            id: track.id,
            kind,
            mime,
            sb,
            queue: [],
            updating: false,
            needAbort: false,
            epoch: this.seekEpoch
          };
          sb.addEventListener("updateend", () => {
            trackState.updating = false;
            this.pumpTrack(trackState);
            this.maybeEndOfStream();
            this.wakeFeeder();
          });
          sb.addEventListener("error", () => {
            if (!this.destroyed) this.fallback("sourcebuffer-error");
          });
          this.tracks.set(track.id, trackState);
          this.mp4box.setSegmentOptions(track.id, trackState, {
            nbSamples: SEGMENT_SAMPLES
          });
        }

        const initSegs = this.mp4box.initializeSegmentation();
        for (let i = 0; i < initSegs.length; i++) {
          const seg = initSegs[i];
          const trackState = this.tracks.get(seg.id);
          if (trackState) {
            trackState.queue.push({ type: "append", data: seg.buffer, isInit: true });
            this.pumpTrack(trackState);
          }
        }

        this.mp4box.start();
        this.isReady = true;

        if (this.pendingSeekTime !== null) {
          const target = this.pendingSeekTime;
          this.pendingSeekTime = null;
          this.performSeek(target);
        } else {
          this.wakeFeeder();
        }
      } catch (err) {
        this.fallback(`onready-error: ${err?.message || err}`);
      }
    }

    handleSegment(id, trackState, buffer, sampleNumber, _last) {
      if (this.destroyed || !trackState || trackState.epoch !== this.seekEpoch) return;
      trackState.queue.push({ type: "append", data: buffer });
      this.pumpTrack(trackState);
      try {
        this.mp4box.releaseUsedSamples(id, sampleNumber);
      } catch {}
    }

    pumpTrack(trackState) {
      if (
        this.destroyed ||
        !this.mediaSource ||
        this.mediaSource.readyState !== "open" ||
        trackState.updating ||
        trackState.sb.updating
      ) {
        return;
      }

      if (trackState.needAbort) {
        trackState.needAbort = false;
        try {
          trackState.sb.abort();
        } catch {}
      }

      if (trackState.queue.length === 0) return;
      const item = trackState.queue.shift();

      if (item.type === "remove") {
        if (item.end > item.start) {
          try {
            trackState.updating = true;
            trackState.sb.remove(item.start, item.end);
          } catch {
            trackState.updating = false;
            this.pumpTrack(trackState);
          }
        } else {
          this.pumpTrack(trackState);
        }
        return;
      }

      if (item.type === "append") {
        try {
          trackState.updating = true;
          trackState.sb.appendBuffer(item.data);
        } catch (err) {
          trackState.updating = false;
          if (err && err.name === "QuotaExceededError") {
            trackState.queue.unshift(item);
            const cur = Number.isFinite(this.video.currentTime) ? this.video.currentTime : 0;
            const evictEnd = Math.max(0, cur - 5);
            if (evictEnd > 0.5) {
              trackState.queue.unshift({ type: "remove", start: 0, end: evictEnd });
              this.pumpTrack(trackState);
            } else {
              this.fallback("quota-exceeded");
            }
          } else {
            this.fallback(`append-error: ${err?.message || err}`);
          }
        }
      }
    }

    maybeEndOfStream() {
      if (
        this.destroyed ||
        !this.eofFlushed ||
        this.endOfStreamCalled ||
        !this.mediaSource ||
        this.mediaSource.readyState !== "open"
      ) {
        return;
      }
      for (const trackState of this.tracks.values()) {
        if (trackState.queue.length > 0 || trackState.updating || trackState.sb.updating) {
          return;
        }
      }
      this.endOfStreamCalled = true;
      try {
        this.mediaSource.endOfStream();
      } catch {}
    }

    maxQueuedSegs() {
      let maxQ = 0;
      for (const t of this.tracks.values()) {
        if (t.queue.length > maxQ) maxQ = t.queue.length;
      }
      return maxQ;
    }

    wakeFeeder() {
      const list = this.feedWake.splice(0, this.feedWake.length);
      for (let i = 0; i < list.length; i++) list[i]();
    }

    waitFeeder(ms = 250) {
      return new Promise((resolve) => {
        let done = false;
        const finish = () => {
          if (done) return;
          done = true;
          clearTimeout(t);
          resolve();
        };
        const t = setTimeout(finish, ms);
        this.feedWake.push(finish);
      });
    }

    async feederLoop() {
      while (!this.destroyed) {
        if (this.eofFlushed || this.feedOffset >= this.downloader.totalSize) {
          if (!this.eofFlushed && this.isReady) {
            this.eofFlushed = true;
            try {
              this.mp4box.flush();
            } catch {}
            this.maybeEndOfStream();
          }
          await this.waitFeeder(400);
          continue;
        }

        if (this.isReady) {
          const ahead = bufferedAheadSec(this.video);
          if (ahead >= this.effectiveMseAheadSec() || this.maxQueuedSegs() >= MAX_PENDING_SEGS_PER_TRACK) {
            await this.waitFeeder(250);
            continue;
          }
        }

        const epoch = this.seekEpoch;
        const offset = this.feedOffset;
        const blockIdx = Math.floor(offset / BLOCK_SIZE);
        this.downloader.setCursorByte(offset);

        let blockData;
        try {
          blockData = await this.downloader.readBlock(blockIdx);
        } catch (err) {
          if (!this.destroyed) this.fallback(`read-block-error: ${err?.message || err}`);
          return;
        }
        if (this.destroyed) return;
        if (epoch !== this.seekEpoch) continue;

        const blockStart = blockIdx * BLOCK_SIZE;
        const sliceStart = offset - blockStart;
        const ab = blockData.slice(sliceStart).buffer;
        ab.fileStart = offset;

        let nextOffset;
        try {
          nextOffset = this.mp4box.appendBuffer(ab);
        } catch (err) {
          this.fallback(`mp4box-append-error: ${err?.message || err}`);
          return;
        }

        if (epoch !== this.seekEpoch) continue;

        if (typeof nextOffset === "number" && Number.isFinite(nextOffset)) {
          this.feedOffset = nextOffset;
        } else {
          this.feedOffset = offset + ab.byteLength;
        }
      }
    }

    handleTimeUpdate() {
      if (this.destroyed || !this.isReady) return;
      const now = performance.now();
      if (now - this.lastEvictAt < 4000) return;
      this.lastEvictAt = now;
      this.evictOldBuffers(this.video.currentTime);
    }

    evictOldBuffers(curTime) {
      if (!Number.isFinite(curTime)) return;
      for (const trackState of this.tracks.values()) {
        if (trackState.queue.length > 0 || trackState.updating || trackState.sb.updating) continue;
        const b = trackState.sb.buffered;
        if (!b || b.length === 0) continue;
        const firstStart = b.start(0);
        if (curTime - firstStart > 50) {
          const removeEnd = Math.max(firstStart, curTime - 35);
          if (removeEnd > firstStart + 1) {
            trackState.queue.push({ type: "remove", start: firstStart, end: removeEnd });
            this.pumpTrack(trackState);
          }
        }
      }
    }

    handleSeeking() {
      if (this.destroyed) return;
      const target = Number.isFinite(this.video.currentTime) ? this.video.currentTime : 0;
      if (!this.isReady) {
        this.pendingSeekTime = target;
        return;
      }

      clearTimeout(this.seekDebounceTimer);
      this.seekDebounceTimer = setTimeout(() => {
        if (this.destroyed || !this.isReady) return;
        const curTarget = Number.isFinite(this.video.currentTime) ? this.video.currentTime : 0;

        // Check if target is already buffered across all active SourceBuffers
        let allBuffered = this.tracks.size > 0;
        for (const t of this.tracks.values()) {
          if (!isBufferedAt(t.sb.buffered, curTarget)) {
            allBuffered = false;
            break;
          }
        }
        if (allBuffered) {
          this.wakeFeeder();
          return;
        }

        this.performSeek(curTarget);
      }, 40);
    }

    performSeek(targetTime) {
      if (this.destroyed || !this.mp4box) return;
      this.seekEpoch++;
      this.eofFlushed = false;
      this.endOfStreamCalled = false;

      const epoch = this.seekEpoch;
      let seekInfo;
      try {
        seekInfo = this.mp4box.seek(targetTime, true);
      } catch (err) {
        this.fallback(`mp4box-seek-error: ${err?.message || err}`);
        return;
      }

      for (const trackState of this.tracks.values()) {
        trackState.epoch = epoch;
        trackState.queue = trackState.queue.filter((item) => item.isInit);
        if (trackState.queue.length === 0) {
          trackState.needAbort = true;
        }

        const b = trackState.sb.buffered;
        if (b && b.length > 0) {
          const minS = b.start(0);
          const maxE = b.end(b.length - 1);
          if (maxE > minS) {
            trackState.queue.push({ type: "remove", start: minS, end: maxE });
          }
        }
        this.pumpTrack(trackState);
      }

      if (seekInfo && typeof seekInfo.offset === "number") {
        this.feedOffset = seekInfo.offset;
        this.downloader.setCursorByte(seekInfo.offset);
      }
      this.wakeFeeder();
    }

    handleRateChange() {
      if (this.destroyed || !this.video) return;
      this.setPlaybackRate(this.video.playbackRate);
    }

    setPlaybackRate(rate) {
      const next = Math.min(8, Math.max(0.5, Number(rate) || 1.0));
      const prev = this.playbackRate;
      this.playbackRate = next;
      if (this.downloader) {
        this.downloader.setPlaybackRate(next, this.isReady);
      }
      if (next > prev) {
        this.wakeFeeder();
      }
    }

    updateConfig(patch) {
      if (this.downloader) {
        this.downloader.updateConfig(patch, this.isReady);
      }
    }

    getStats() {
      const base = this.downloader
        ? this.downloader.getStats()
        : {
            active: !this.destroyed,
            key: null,
            speedBps: 0,
            peakSpeedBps: 0,
            cachedBytes: 0,
            totalBytes: 0,
            bufferAheadBytes: 0,
            activeWorkers: 0,
            concurrency: this.config.concurrency || 24,
            prefetchMb: this.config.prefetchMb || BASE_PREFETCH_MB,
            effectivePrefetchMb: this.config.prefetchMb || BASE_PREFETCH_MB,
            fullPrefetch: Boolean(this.config.fullPrefetch),
            playbackRate: this.playbackRate,
            isOverCached: false,
            cacheHits: 0,
            cacheHitBytes: 0
          };
      return {
        ...base,
        mode: "extension-mse"
      };
    }

    fallback(reason) {
      if (this.destroyed) return;
      const resumeAt = Number.isFinite(this.video.currentTime) ? this.video.currentTime : 0;
      const wasPaused = this.video.paused;
      const video = this.video;
      const origUrl = this.origUrl;
      const origSrcSetter = this.origSrcSetter;
      const onFallback = this.onFallback;

      this.destroy();

      try {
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
      } catch {}

      if (onFallback) onFallback(origUrl, reason);
    }

    destroy() {
      if (this.destroyed) return;
      this.destroyed = true;
      clearTimeout(this.seekDebounceTimer);
      try {
        this.video.removeEventListener("seeking", this._onSeeking);
        this.video.removeEventListener("timeupdate", this._onTimeUpdate);
        this.video.removeEventListener("ratechange", this._onRateChange);
      } catch {}
      if (this.downloader) {
        this.downloader.destroy();
      }
      if (this.blobUrl) {
        try {
          URL.revokeObjectURL(this.blobUrl);
        } catch {}
      }
      this.tracks.clear();
      this.wakeFeeder();
    }
  }

  let activeSession = null;

  window.CyCityBoostEngine = {
    attach(video, origUrl, origSrcSetter, config, onFallback) {
      if (activeSession) {
        activeSession.destroy();
        activeSession = null;
      }
      const session = new MseSession(video, origUrl, origSrcSetter, config, onFallback);
      activeSession = session;
      session.start();
      return session;
    },

    detachActive() {
      if (activeSession) {
        activeSession.destroy();
        activeSession = null;
      }
    },

    getActiveSession() {
      return activeSession;
    },

    updateConfig(patch) {
      if (activeSession) {
        activeSession.updateConfig(patch);
      }
    },

    setPlaybackRate(rate) {
      if (activeSession && !activeSession.destroyed) {
        activeSession.setPlaybackRate(rate);
      }
    },

    getStats(defaultConfig) {
      if (activeSession && !activeSession.destroyed) {
        return activeSession.getStats();
      }
      const basePrefetch = defaultConfig?.prefetchMb || BASE_PREFETCH_MB;
      return {
        active: false,
        mode: "extension-mse",
        key: null,
        speedBps: 0,
        peakSpeedBps: 0,
        cachedBytes: 0,
        totalBytes: 0,
        bufferAheadBytes: 0,
        activeWorkers: 0,
        concurrency: defaultConfig?.concurrency || 24,
        prefetchMb: basePrefetch,
        effectivePrefetchMb: basePrefetch,
        fullPrefetch: Boolean(defaultConfig?.fullPrefetch),
        playbackRate: defaultConfig?.defaultPlaybackRate || 1.0,
        isOverCached: false,
        cacheHits: 0,
        cacheHitBytes: 0
      };
    },

    async purgeExpiredIfNeeded(ttlMs = CACHE_TTL_MS) {
      if (activeSession && !activeSession.destroyed) {
        return { purged: false, reason: "session-active" };
      }
      if (typeof window.caches === "undefined") {
        return { purged: false, reason: "no-cache-api" };
      }
      try {
        const exists = await window.caches.has(CACHE_NAME);
        if (!exists) return { purged: false, reason: "empty" };

        const cache = await window.caches.open(CACHE_NAME);
        const reqs = await cache.keys();
        if (reqs.length === 0) {
          await window.caches.delete(CACHE_NAME);
          return { purged: true, reason: "no-entries" };
        }

        const now = Date.now();
        let hasFreshMeta = false;
        for (let i = 0; i < reqs.length; i++) {
          if (!reqs[i].url.endsWith("/meta")) continue;
          try {
            const resp = await cache.match(reqs[i]);
            const meta = resp ? await resp.json() : null;
            if (meta && Number.isFinite(meta.updatedAt) && now - meta.updatedAt <= ttlMs) {
              hasFreshMeta = true;
              break;
            }
          } catch {}
        }

        if (!hasFreshMeta) {
          await window.caches.delete(CACHE_NAME);
          return { purged: true, reason: "expired" };
        }
        return { purged: false, reason: "fresh" };
      } catch {
        return { purged: false, reason: "error" };
      }
    },

    async purgeAllDiskCache() {
      if (activeSession && !activeSession.destroyed) {
        return { ok: false, reason: "session-active" };
      }
      return this.clearAllCaches();
    },

    async clearAllCaches() {
      if (activeSession?.downloader) {
        activeSession.downloader.store.clearRam();
        if (activeSession.downloader.states) {
          activeSession.downloader.states.fill(STATE_MISSING);
          activeSession.downloader.cachedCount = 0;
          activeSession.downloader.cacheHits = 0;
          activeSession.downloader.cacheHitBytes = 0;
        }
      }
      let deleted = false;
      try {
        if (typeof window.caches !== "undefined") {
          deleted = await window.caches.delete(CACHE_NAME);
        }
      } catch {}
      return { ok: true, deleted };
    }
  };
})();
