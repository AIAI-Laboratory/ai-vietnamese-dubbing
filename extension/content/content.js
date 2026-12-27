/** Content script — chạy trên trang video được lib/sites.js hỗ trợ (Coursera, YouTube). */
(function () {
  const warn = (...args) => console.warn("[LDUB]", ...args);

  const PROTOCOL_VERSION = 3;
  console.log(`[LDUB] content script v${PROTOCOL_VERSION} đã nạp`);

  const ICON_MIC = '<svg class="ldub-icon" viewBox="0 0 48 48" aria-hidden="true"><rect x="2" y="2" width="44" height="44" rx="12" fill="#172747"/><path d="M15 10h18a6 6 0 0 1 6 6v9a6 6 0 0 1-6 6h-8l-9 7v-7h-1a6 6 0 0 1-6-6v-9a6 6 0 0 1 6-6Z" fill="#f4f7fb"/><rect x="15" y="19" width="3" height="7" rx="1.5" fill="#1b4f9c"/><rect x="20" y="15" width="3" height="15" rx="1.5" fill="#1b4f9c"/><rect x="25" y="18" width="3" height="9" rx="1.5" fill="#58c7d8"/><rect x="30" y="15" width="3" height="15" rx="1.5" fill="#1b4f9c"/></svg>';
  const ICON_PLAY =
    '<svg class="ldub-icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M5 5a2 2 0 0 1 3.008-1.728l11.997 6.998a2 2 0 0 1 .003 3.458l-12 7A2 2 0 0 1 5 19z"/></svg>';

  const DEFAULT_SETTINGS = {
    backendMode: "server",
    subtitlesOn: false,
    subtitlesEnOn: true,
    subtitlePosition: "bottom",
    subtitleSize: "medium",
    subtitleColor: "white-black",
    subtitleOffsetX: 0,
    subtitleOffsetY: 0,
    dubVolume: 1.0,
    bedVolume: 1.0,
    voice: "khanh_vy",
    availableVoices: /** @type {string[]} */ ([]),
    apiBaseUrl: "http://127.0.0.1:18765/v1",
    llmBaseUrl: "",
    translationModel: "",
    ttsModel: "korvatts",
    supportedSites: { coursera: true, youtube: true },
    viSyllablesPerSec: 3.3,
    planVersion: DUB.config.planVersion,
  };

  const SUBTITLE_SIZE_PCT = { small: 0.032, medium: 0.042, large: 0.056 };

  let video = null;
  let overlay = null;
  let dubBtn = null;
  let dockObserver = null;
  let dockRetryTimer = null;
  let audioWindows = [];
  const receivedWindowPayloads = new Map();
  let activeWindow = null;
  let subtitleEl = null;
  let controlsEl = null;
  let fullscreenBound = false;
  let storageBound = false;
  let controlsDismissAbort = null;
  let currentState = "idle";
  let currentPlan = null;
  let currentTranslated = null;
  let currentSubtitles = null;
  let lastSubtitleKey = null;
  let lastSubtitleIndex = -1;
  let syncTimer = null;
  let syncAbort = null;
  let mode = "dubbed";
  let settings = { ...DEFAULT_SETTINGS };
  let truncatedIds = new Set();
  let jobRunning = false;
  let activeJob = null;
  let nextJobId = 0;
  let heldForSynthesis = false;
  let userReleasedSynthesisHold = false;
  let duckTimer = null;
  const liveObjectUrls = new Set();
  const traceQueue = [];
  let traceFlushTimer = null;

  function flushTrace() {
    if (traceFlushTimer) {
      clearTimeout(traceFlushTimer);
      traceFlushTimer = null;
    }
    if (!traceQueue.length || contextGone()) {
      traceQueue.length = 0;
      return;
    }
    const batch = traceQueue.splice(0, 50);
    try {
      const result = chrome.runtime.sendMessage({ type: "LOG_CLIENT_EVENTS", events: batch });
      if (result && typeof result.catch === "function") result.catch(() => {});
    } catch (e) { /* bỏ qua lỗi gửi log */ }
  }

  function emitTrace(component, event, fields = {}, level = "info") {
    if (contextGone()) return;
    const jobId = activeJob ? `client-${activeJob.id}` : "-";
    traceQueue.push({ component, level, event, job_id: jobId, fields });
    if (traceQueue.length >= 10) {
      flushTrace();
    } else if (!traceFlushTimer) {
      traceFlushTimer = setTimeout(flushTrace, 1500);
    }
  }

  function finishJobOperation(operation, disconnect = true) {
    if (!operation) return;
    if (operation.heartbeatTimer) clearInterval(operation.heartbeatTimer);
    operation.heartbeatTimer = null;
    const port = operation.port;
    operation.port = null;
    if (activeJob === operation) activeJob = null;
    receivedWindowPayloads.clear();
    if (disconnect && port) {
      try { port.disconnect(); } catch (e) { /* port đã đóng */ }
    }
  }

  function cancelActiveJob() {
    const operation = activeJob;
    if (!operation) return;
    receivedWindowPayloads.clear();
    activeJob = null;
    operation.cancelled = true;
    if (operation.heartbeatTimer) clearInterval(operation.heartbeatTimer);
    operation.heartbeatTimer = null;
    try { operation.controller.abort(); } catch (e) { /* controller đã đóng */ }
    const port = operation.port;
    operation.port = null;
    if (port) {
      try { port.disconnect(); } catch (e) { /* port đã đóng */ }
    }
    jobRunning = false;
  }

  function beginJob(videoId, videoRef) {
    cancelActiveJob();
    const operation = {
      id: ++nextJobId,
      videoId,
      video: videoRef,
      controller: new AbortController(),
      port: null,
      heartbeatTimer: null,
      cancelled: false,
    };
    activeJob = operation;
    return operation;
  }

  function isCurrentJob(operation) {
    return activeJob === operation && !operation.cancelled
      && !operation.controller.signal.aborted
      && operation.video === video
      && operation.videoId === videoIdFromUrl();
  }

  /** Player SPA có thể thay video hoặc để lại UI khi extension được reload. */
  function clearStaleInjectedUi() {
    document.querySelectorAll(".ldub-overlay, .ldub-btn, .ldub-subtitle, .ldub-audio")
      .forEach((el) => {
        try { el.pause?.(); } catch (e) { /* phần tử cũ có thể không còn sống */ }
        el.remove();
      });
  }

  clearStaleInjectedUi();

  /** Người xem tự bấm play trong lúc chờ thì trả quyền điều khiển lại cho họ. */
  function releaseHold() {
    heldForSynthesis = false;
    userReleasedSynthesisHold = true;
    if (video) video.removeEventListener("play", releaseHold);
    emitTrace("sync", "hold_user_release", { video_t: video ? +video.currentTime.toFixed(2) : 0 });
  }

  /** Dừng video trong lúc tổng hợp — không có gì để nghe thì xem cũng vô nghĩa. */
  function holdVideoForSynthesis() {
    if (!video || video.paused || heldForSynthesis || userReleasedSynthesisHold) return;
    heldForSynthesis = true;
    video.addEventListener("play", releaseHold, { once: true });
    emitTrace("sync", "hold_start", { video_t: +video.currentTime.toFixed(2) });
    video.pause();
  }

  /** Chạy tiếp khi audio đầu tiên đã sẵn sàng, chỉ khi chính mình đã dừng nó. */
  function resumeVideoAfterSynthesis() {
    if (!heldForSynthesis) return;
    heldForSynthesis = false;
    userReleasedSynthesisHold = false;
    video.removeEventListener("play", releaseHold);
    video.play().catch(() => {});
  }

  /** Object URL sống theo document, gỡ thẻ <audio> không giải phóng blob — phải thu hồi tay. */
  function trackedObjectUrl(blob) {
    const url = URL.createObjectURL(blob);
    liveObjectUrls.add(url);
    return url;
  }

  function releaseObjectUrl(url) {
    if (!url || !liveObjectUrls.has(url)) return;
    URL.revokeObjectURL(url);
    liveObjectUrls.delete(url);
  }

  function releaseAllObjectUrls() {
    for (const url of liveObjectUrls) URL.revokeObjectURL(url);
    liveObjectUrls.clear();
  }
  const previewAudioCache = new Map();

  let site = null;
  if (!DUB.sites) {
    warn("lib/sites.js CHƯA nạp — kiểm tra content_scripts.js trong manifest.json");
  }

  function refreshSite() {
    const next = DUB.sites && DUB.sites.current ? DUB.sites.current() : null;
    if (next === site) return;
    site = next;
  }

  function videoIdFromUrl() {
    return site ? `${site.id}::${site.videoId()}` : location.pathname;
  }

  async function loadSettings() {
    const response = await chrome.runtime.sendMessage({ type: "GET_CONTENT_SETTINGS" });
    if (!response || !response.ok) {
      throw new Error((response && response.error) || "Không đọc được cài đặt extension");
    }
    settings = { ...DEFAULT_SETTINGS, ...(response.settings || {}) };
  }

  function saveSettings(patch) {
    Object.assign(settings, patch);
    chrome.runtime.sendMessage({ type: "PATCH_CONTENT_SETTINGS", patch })
      .then((response) => {
        if (!response || !response.ok) {
          console.warn("[LDUB] không lưu được cài đặt:", response && response.error);
        }
      })
      .catch((error) => console.warn("[LDUB] không lưu được cài đặt:", error));
  }

  function cacheKeyParts(videoId, voice = settings.voice) {
    return {
      videoId,
      voice,
      backendMode: settings.backendMode || "api",
      planVersion: settings.planVersion,
      translationPromptVersion: DUB.config.translationPromptVersion,
      viSyllablesPerSec: settings.viSyllablesPerSec,
      apiBaseUrl: settings.apiBaseUrl,
      llmBaseUrl: settings.llmBaseUrl,
      translationModel: settings.translationModel,
      ttsModel: settings.ttsModel,
    };
  }

  function findVideo() {
    const vids = [...document.querySelectorAll("video")];
    return vids.find((v) => v.duration > 0) || vids[0] || null;
  }

  const lifecycleBoundVideos = new WeakSet();
  function onVideoEnded() {
    if (!activeJob || activeJob.video !== video) return;
    cancelActiveJob();
    heldForSynthesis = false;
    userReleasedSynthesisHold = false;
    video.removeEventListener("play", releaseHold);
    currentState = audioWindows.length ? "ready" : "error";
    setPanel(0, audioWindows.length
      ? "Đã dừng tổng hợp vì video kết thúc; các đoạn đã tạo vẫn còn."
      : "Đã dừng tổng hợp vì video kết thúc.", true);
    refreshStatus();
  }

  function onVideoEmptied() {
    if (activeJob && activeJob.video === video) teardown();
  }

  function bindVideoLifecycle(videoElement) {
    if (lifecycleBoundVideos.has(videoElement)) return;
    lifecycleBoundVideos.add(videoElement);
    videoElement.addEventListener("ended", onVideoEnded);
    videoElement.addEventListener("emptied", onVideoEmptied);
  }

  function teardown() {
    cancelActiveJob();
    if (syncAbort) {
      syncAbort.abort();
      syncAbort = null;
    }
    if (syncTimer) {
      clearInterval(syncTimer);
      syncTimer = null;
    }
    stopDucking();
    for (const win of audioWindows) {
      if (win.el) {
        try { win.el.pause(); } catch (e) { /* phần tử đã gỡ */ }
        try { win.el.src = ""; } catch (e) { /* bỏ qua */ }
        win.el.remove();
        win.el = null;
      }
      releaseObjectUrl(win.blobUrl);
    }
    audioWindows = [];
    activeWindow = null;
    lastSubtitleIndex = -1;
    releaseAllObjectUrls();
    if (dockObserver) {
      dockObserver.disconnect();
      dockObserver = null;
    }
    if (dockRetryTimer) {
      clearTimeout(dockRetryTimer);
      dockRetryTimer = null;
    }
    jobRunning = false;
    heldForSynthesis = false;
    userReleasedSynthesisHold = false;
    if (video) video.removeEventListener("play", releaseHold);
    flushTrace();
    if (dubBtn) {
      setStatus(null);
      dubBtn.remove();
      dubBtn = null;
    }
    if (overlay) {
      overlay.remove();
      overlay = null;
    }
    if (subtitleEl) {
      subtitleEl.remove();
      subtitleEl = null;
    }
    if (controlsDismissAbort) {
      controlsDismissAbort.abort();
      controlsDismissAbort = null;
    }
    if (controlsEl) {
      controlsEl.remove();
      controlsEl = null;
    }
    if (video) resetVideoVolume();
    currentState = "idle";
    currentPlan = currentTranslated = currentSubtitles = null;
    video = null;
  }

  function resetVideoVolume() {
    try {
      video.muted = false;
      video.volume = 1;
    } catch (e) {
    }
  }

  let lastVideoIdentity = null;
  let navTimer = null;
  let orphaned = false;

  /** Reload extension trong lúc trang đang mở sẽ để lại content script này "mồ côi" */
  function contextGone() {
    try {
      return !chrome.runtime || !chrome.runtime.id;
    } catch (e) {
      return true;
    }
  }

  function shutdownOrphan() {
    if (orphaned) return;
    orphaned = true;
    cancelActiveJob();
    if (navTimer) clearInterval(navTimer);
    navTimer = null;
    stopDucking();
    if (syncTimer) clearInterval(syncTimer);
    if (syncAbort) syncAbort.abort();
    pauseAllWindows();
    if (video) resetVideoVolume();
    warn("extension vừa được tải lại — bản cũ trong trang này dừng lại, F5 để dùng tiếp");
    if (overlay) {
      setPanel(0, "Extension vừa được tải lại. Nhấn F5 để dùng tiếp.", true);
    }
  }

  function videoIdentity() {
    refreshSite();
    return site ? `${site.id}::${site.videoId()}` : `${location.pathname}`;
  }

  function checkNavigation() {
    if (contextGone()) {
      shutdownOrphan();
      return;
    }
    const here = videoIdentity();
    if (here !== lastVideoIdentity) {
      lastVideoIdentity = here;
      teardown();
      refreshSite();
    }
    init();
  }

  function watchNavigation() {
    refreshSite();
    lastVideoIdentity = videoIdentity();
    window.addEventListener("pagehide", cancelActiveJob);
    window.addEventListener("yt-navigate-finish", checkNavigation);
    window.addEventListener("popstate", checkNavigation);
    navTimer = setInterval(checkNavigation, 1000);
  }

  async function init() {
    if (!site) {
      if (video) teardown();
      return;
    }

    const v = findVideo();
    if (!v) {
      if (video) teardown();
      return;
    }
    if (v === video) return;
    if (video) teardown();
    video = v;
    bindVideoLifecycle(v);
    try {
      await loadSettings();
    } catch (error) {
      video = null;
      if (contextGone()) {
        shutdownOrphan();
        return;
      }
      console.error("[LDUB] không nạp được cài đặt extension:", error);
      return;
    }
    if (settings.supportedSites && settings.supportedSites[site.id] === false) {
      video = null;
      return;
    }
    injectOverlay();
  }

  /** Nơi gắn phần tử nổi: toàn màn hình chỉ vẽ phần tử fullscreen và con cháu của nó. */
  function floatingHost() {
    return document.fullscreenElement || document.webkitFullscreenElement || document.body;
  }

  /** Đưa phụ đề, bảng điều khiển và nút nổi về đúng nơi cần gắn. */
  function remountFloating() {
    const host = floatingHost();
    for (const el of [overlay, subtitleEl]) {
      if (el && el.parentElement !== host) host.appendChild(el);
    }
    if (dubBtn && !dubBtn.classList.contains("ldub-btn-docked")
        && dubBtn.parentElement !== host) {
      host.appendChild(dubBtn);
    }
    positionOverlay();
  }

  function injectOverlay() {
    if (overlay || dubBtn || subtitleEl) return;
    overlay = document.createElement("div");
    overlay.className = "ldub-overlay";
    overlay.innerHTML = `
      <div class="ldub-panel" hidden>
        <div class="ldub-panel-head">
          <div class="ldub-panel-title">${ICON_MIC}<span>SynthDub</span></div>
          <button type="button" class="ldub-panel-close" aria-label="Đóng thông báo">×</button>
        </div>
        <div class="ldub-progress"><div class="ldub-progress-bar"></div></div>
        <div class="ldub-note">Sẵn sàng.</div>
      </div>
    `;
    const closeBtn = overlay.querySelector(".ldub-panel-close");
    if (closeBtn) {
      closeBtn.addEventListener("click", () => {
        const panel = overlay && overlay.querySelector(".ldub-panel");
        if (panel) panel.hidden = true;
      });
    }
    document.body.appendChild(overlay);

    dubBtn = document.createElement("button");
    dubBtn.className = "ldub-btn ldub-btn-floating";
    dubBtn.type = "button";
    dubBtn.title = "Thuyết minh tiếng Việt";
    dubBtn.innerHTML = `${ICON_MIC}<span class="ldub-btn-text">Thuyết minh tiếng Việt</span>`;
    dubBtn.addEventListener("click", onDubClick);
    document.body.appendChild(dubBtn);

    if (!fullscreenBound) {
      fullscreenBound = true;
      document.addEventListener("fullscreenchange", remountFloating);
      document.addEventListener("webkitfullscreenchange", remountFloating);
    }
    if (!storageBound && chrome.storage && chrome.storage.onChanged && chrome.storage.onChanged.addListener) {
      storageBound = true;
      chrome.storage.onChanged.addListener((changes, area) => {
        if (area !== "local" || !changes.settings || !changes.settings.newValue) return;
        const next = changes.settings.newValue;
        const liveKeys = [
          "dubVolume", "bedVolume", "subtitlesOn", "subtitlesEnOn",
          "subtitlePosition", "subtitleSize", "subtitleColor",
          "subtitleOffsetX", "subtitleOffsetY",
        ];
        for (const key of liveKeys) {
          if (Object.prototype.hasOwnProperty.call(next, key)) settings[key] = next[key];
        }
        if (controlsEl) {
          const vi = controlsEl.querySelector(".ldub-cc");
          const en = controlsEl.querySelector(".ldub-cc-en");
          if (vi) vi.checked = settings.subtitlesOn === true;
          if (en) en.checked = settings.subtitlesEnOn !== false;
        }
        if (video) {
          applyVolumeForMode();
          positionOverlay();
          updateSubtitle();
        }
      });
    }

    subtitleEl = document.createElement("div");
    subtitleEl.className = "ldub-subtitle";
    subtitleEl.hidden = true;
    document.body.appendChild(subtitleEl);
    initSubtitleDrag();

    const reposition = () => positionOverlay();
    new ResizeObserver(reposition).observe(video);
    window.addEventListener("scroll", reposition, { passive: true });
    window.addEventListener("resize", reposition, { passive: true });
    reposition();

    tryDockToControlBar();
    tryLoadFromCache();
  }

  const SPEED_BTN_TEXT_RE = /^\d+(\.\d+)?x$/i; // dự phòng nếu trang đổi aria-label

  function findSpeedControlNear(v) {
    let btn = null;
    for (const selector of (site && site.dockSelectors) || []) {
      btn = document.querySelector(selector);
      if (btn) return btn;
    }
    const vr = v.getBoundingClientRect();
    for (const el of document.querySelectorAll('button, [role="button"]')) {
      const text = (el.textContent || "").trim();
      if (!SPEED_BTN_TEXT_RE.test(text)) continue;
      const r = el.getBoundingClientRect();
      if (r.top < vr.top - 20 || r.top > vr.bottom + 80) continue;
      if (r.left < vr.left - 20 || r.right > vr.right + 20) continue;
      btn = el;
      break;
    }
    return btn || null;
  }

  function tryDockToControlBar() {
    if (!video || !dubBtn) return;
    try {
      const speedBtn = findSpeedControlNear(video);
      const slot = speedBtn
        ? speedBtn.closest("div") || speedBtn.parentElement
        : null;
      const row = slot ? slot.parentElement : null;
      if (!slot || !row) {
        scheduleDockRetry();
        return;
      }

      row.appendChild(dubBtn);
      dubBtn.classList.remove("ldub-btn-floating");
      dubBtn.classList.add("ldub-btn-docked");
      dubBtn.style.position = "";
      dubBtn.style.top = dubBtn.style.left = dubBtn.style.bottom = "";
      positionOverlay();

      if (dockObserver) dockObserver.disconnect();
      dockObserver = new MutationObserver(() => {
        if (!row.contains(dubBtn)) tryDockToControlBar();
      });
      dockObserver.observe(row, { childList: true });
    } catch (e) {
      console.warn(
        "[LDUB] không gắn được vào thanh điều khiển của trang, giữ vị trí nổi.",
        e,
      );
    }
  }

  function scheduleDockRetry() {
    clearTimeout(dockRetryTimer);
    let attempts = 0;
    const tick = () => {
      attempts++;
      if (dubBtn && dubBtn.classList.contains("ldub-btn-docked")) return;
      if (findSpeedControlNear(video)) {
        tryDockToControlBar();
        return;
      }
      if (attempts < 6) dockRetryTimer = setTimeout(tick, 1000);
    };
    dockRetryTimer = setTimeout(tick, 1000);
  }

  function positionOverlay() {
    if (!video || !overlay || !dubBtn) return;
    const r = video.getBoundingClientRect();
    if (!dubBtn.classList.contains("ldub-btn-docked")) {
      const btnClearance = Math.max(64, r.height * 0.11);
      dubBtn.style.position = "fixed";
      dubBtn.style.top = "auto";
      dubBtn.style.bottom =
        Math.round(window.innerHeight - r.bottom + btnClearance) + "px";
      dubBtn.style.left = r.left + r.width - dubBtn.offsetWidth - 12 + "px";
    }
    const br = dubBtn.getBoundingClientRect();
    overlay.style.top = "auto";
    overlay.style.left = "auto";
    overlay.style.right = Math.round(window.innerWidth - br.right) + "px";
    overlay.style.bottom = Math.round(window.innerHeight - br.top + 8) + "px";
    if (subtitleEl) {
      subtitleEl.style.left = r.left + "px";
      subtitleEl.style.width = r.width + "px";
      subtitleEl.style.fontSize =
        Math.round(
          r.height *
            (SUBTITLE_SIZE_PCT[settings.subtitleSize] ||
              SUBTITLE_SIZE_PCT.medium),
        ) + "px";
      subtitleEl.dataset.color = settings.subtitleColor || "white-black";

      if (settings.subtitlePosition === "top") {
        subtitleEl.style.top =
          Math.round(r.top + Math.max(16, r.height * 0.03)) + "px";
        subtitleEl.style.bottom = "auto";
      } else {
        const clearance = Math.max(72, r.height * 0.12);
        subtitleEl.style.bottom =
          Math.round(window.innerHeight - r.bottom + clearance) + "px";
        subtitleEl.style.top = "auto";
      }
      subtitleEl.style.transform = `translate(${settings.subtitleOffsetX || 0}px, ${settings.subtitleOffsetY || 0}px)`;
    }
  }

  let subtitleDrag = null;

  function initSubtitleDrag() {
    subtitleEl.addEventListener("pointerdown", (e) => {
      if (!e.target.closest(".ldub-sub-box")) return;
      subtitleDrag = {
        startX: e.clientX,
        startY: e.clientY,
        startOffX: settings.subtitleOffsetX || 0,
        startOffY: settings.subtitleOffsetY || 0,
      };
      subtitleEl.classList.add("ldub-dragging");
      subtitleEl.setPointerCapture(e.pointerId);
      e.preventDefault();
    });
    subtitleEl.addEventListener("pointermove", (e) => {
      if (!subtitleDrag) return;
      settings.subtitleOffsetX =
        subtitleDrag.startOffX + (e.clientX - subtitleDrag.startX);
      settings.subtitleOffsetY =
        subtitleDrag.startOffY + (e.clientY - subtitleDrag.startY);
      subtitleEl.style.transform = `translate(${settings.subtitleOffsetX}px, ${settings.subtitleOffsetY}px)`;
    });
    const endDrag = () => {
      if (!subtitleDrag) return;
      subtitleDrag = null;
      subtitleEl.classList.remove("ldub-dragging");
      saveSettings({ subtitleOffsetX: settings.subtitleOffsetX, subtitleOffsetY: settings.subtitleOffsetY });
    };
    subtitleEl.addEventListener("pointerup", endDrag);
    subtitleEl.addEventListener("pointercancel", endDrag);
    subtitleEl.addEventListener("dblclick", (e) => {
      if (!e.target.closest(".ldub-sub-box")) return;
      settings.subtitleOffsetX = 0;
      settings.subtitleOffsetY = 0;
      saveSettings({ subtitleOffsetX: 0, subtitleOffsetY: 0 });
      positionOverlay();
    });
  }

  /** Nút chỉ còn icon (xem .ldub-btn trong CSS) — text vẫn cập nhật trong DOM (đọc được bằng screen reader) và làm title, hiện khi rê chuột vào. */
  const STATUS_CLASSES = [
    "ldub-status-working",
    "ldub-status-partial",
    "ldub-status-ready",
    "ldub-status-error",
  ];

  function setStatus(status) {
    if (!dubBtn) return;
    dubBtn.classList.remove(...STATUS_CLASSES);
    if (status) dubBtn.classList.add(`ldub-status-${status}`);
  }

  /** Đèn = hàm của (có lỗi?, job còn chạy?, đã có audio chưa?). */
  function refreshStatus() {
    if (currentState === "error") return setStatus("error");
    if (jobRunning) return setStatus(audioWindows.length ? "partial" : "working");
    return setStatus(audioWindows.length ? "ready" : null);
  }

  function setBtnLabel(text) {
    dubBtn.querySelector(".ldub-btn-text").textContent = text;
    dubBtn.title = text;
  }

  function setPanel(pct, note, open) {
    const panel = overlay.querySelector(".ldub-panel");
    const bar = overlay.querySelector(".ldub-progress-bar");
    const noteEl = overlay.querySelector(".ldub-note");
    if (open !== undefined) panel.hidden = !open;
    if (pct !== undefined)
      bar.style.width = Math.max(0, Math.min(100, pct)) + "%";
    if (note !== undefined) noteEl.textContent = note;
    positionOverlay();
  }

  async function tryLoadFromCache() {
    try {
      const rec = await DUB.cache.get(cacheKeyParts(videoIdFromUrl()));
      if (hasPlayableAudio(rec)) {
        setBtnLabel("Xem lại bản đã thuyết minh");
      }
    } catch (e) {
    }
  }

  async function onDubClick() {
    if (currentState === "ready") {
      toggleControls();
      return;
    }
    if (currentState === "loading") return;

    const videoRef = video;
    const activeSite = site;
    const videoId = videoIdFromUrl();
    if (!Number.isFinite(videoRef.duration) || videoRef.duration <= 0) {
      setPanel(
        0,
        "Video này chưa có thời lượng xác định (livestream, hoặc chưa nạp xong). "
          + "Không lồng tiếng được — thử lại khi video đã tải.",
        true,
      );
      currentState = "error";
      return;
    }

    const operation = beginJob(videoId, videoRef);
    setPanel(2, "Đang đọc phụ đề tiếng Anh...", true);
    currentState = "loading";
    jobRunning = true;
    refreshStatus();

    try {
      const cached = await DUB.cache
        .get(cacheKeyParts(videoId))
        .catch(() => null);
      if (!isCurrentJob(operation)) return;
      if (hasPlayableAudio(cached)) {
        setPanel(80, "Đang tải từ cache...", true);
        applyResult(cached);
        finishJobOperation(operation);
        jobRunning = false;
        refreshStatus();
        return;
      }

      holdVideoForSynthesis();
      const cues = await activeSite.getCues(videoRef, operation.controller.signal);
      if (!isCurrentJob(operation)) return;
      if (!cues || !cues.length) {
        setPanel(
          0,
          activeSite.noCuesHint
            || "Không tìm thấy phụ đề tiếng Anh cho bài này. Hãy bật CC trên player rồi thử lại.",
          true,
        );
        finishJobOperation(operation, false);
        jobRunning = false;
        currentState = "error";
        resumeVideoAfterSynthesis();
        refreshStatus();
        return;
      }

      const port = chrome.runtime.connect({ name: "dub-job" });
      operation.port = port;
      receivedWindowPayloads.clear();
      operation.heartbeatTimer = setInterval(() => {
        if (!isCurrentJob(operation) || !jobRunning) {
          clearInterval(operation.heartbeatTimer);
          operation.heartbeatTimer = null;
          return;
        }
        try {
          port.postMessage({ type: "KEEPALIVE", protocol: PROTOCOL_VERSION });
        } catch (error) {
          clearInterval(operation.heartbeatTimer);
          operation.heartbeatTimer = null;
        }
      }, 10000);
      port.onDisconnect.addListener(() => {
        if (!isCurrentJob(operation) || !jobRunning) return;
        finishJobOperation(operation, false);
        jobRunning = false;
        currentState = "error";
        const partial = audioWindows.length
          ? ` Đã tạo ${audioWindows.length} đoạn audio; phần này vẫn còn.`
          : " Chưa tạo xong đoạn audio đầu tiên.";
        setPanel(0, `Job mất kết nối với service worker.${partial} Xem log rồi thử lại.`, true);
        resumeVideoAfterSynthesis();
        refreshStatus();
      });
      port.onMessage.addListener((msg) => {
        if (!isCurrentJob(operation)) return;
        if (msg.type === "PROGRESS") reportProgress(msg);
        else if (msg.type === "WINDOW") {
          try {
            applyWindow(msg);
          } catch (error) {
            warn("không dựng được cửa sổ audio:", error);
            finishJobOperation(operation);
            jobRunning = false;
            setPanel(0, "Lỗi khi nhận audio: " + (error && error.message ? error.message : error), true);
            currentState = "error";
            resumeVideoAfterSynthesis();
            refreshStatus();
          }
        } else if (msg.type === "TRANSLATION_BATCH") {
          const translatedById = new Map((currentTranslated || []).map((row) => [row.id, row]));
          for (const row of msg.translated || []) translatedById.set(row.id, row);
          currentTranslated = [...translatedById.values()].sort((a, b) => a.id - b.id);
          const subtitlesById = new Map((currentSubtitles || []).map((row) => [row.id, row]));
          for (const row of msg.subtitles || []) subtitlesById.set(row.id, row);
          currentSubtitles = [...subtitlesById.values()].sort((a, b) => a.id - b.id);
          if (currentState === "ready") updateSubtitle();
        } else if (msg.type === "DONE") {
          const cachedWindows = [...receivedWindowPayloads.values()].sort((a, b) => a.index - b.index);
          DUB.cache
            .put(cacheKeyParts(videoId), {
              videoId,
              voice: settings.voice,
              planVersion: settings.planVersion,
              ...msg,
              windows: cachedWindows.length ? cachedWindows : msg.windows,
            })
            .catch((error) => console.warn("[LDUB] không lưu được cache:", error));
          reportTruncatedSentences(msg);
          finalizeFromDone(msg);
          finishJobOperation(operation);
          jobRunning = false;
          refreshStatus();
          flushTrace();
          if (dubBtn) dubBtn.title = "Thuyết minh tiếng Việt";
        } else if (msg.type === "ERROR") {
          finishJobOperation(operation);
          setPanel(0, "Lỗi: " + msg.message, true);
          currentState = "error";
          jobRunning = false;
          resumeVideoAfterSynthesis();
          refreshStatus();
          flushTrace();
        }
      });
      if (isCurrentJob(operation)) {
        port.postMessage({
          type: "START",
          protocol: PROTOCOL_VERSION,
          videoId,
          durationSec: videoRef.duration,
          cues,
        });
      }
    } catch (error) {
      if (!isCurrentJob(operation)) return;
      finishJobOperation(operation);
      jobRunning = false;
      setPanel(0, "Lỗi: " + (error && error.message ? error.message : String(error)), true);
      currentState = "error";
      resumeVideoAfterSynthesis();
      refreshStatus();
    }
  }

  /** Tiến độ job. */
  function reportProgress(msg) {
    const playing = currentState === "ready" && audioWindows.length > 0;
    const note = heldForSynthesis
      ? msg.note + " — video đang tạm dừng, tự chạy lại khi có tiếng"
      : msg.note;
    setPanel(msg.pct, note, !playing);
    refreshStatus();
    if (playing && dubBtn) {
      dubBtn.title = `Đang tổng hợp phần còn lại — ${Math.round(msg.pct)}%`;
    }
  }

  /** Bản ghi có audio phát được không. */
  function hasPlayableAudio(record) {
    if (!record) return false;
    if (record.audioBase64) return true;
    return Array.isArray(record.windows) && record.windows.some((win) => win && win.base64);
  }

  /** Bản ghi đầy đủ (từ cache, hoặc lúc job xong) */
  function applyResult(record) {
    reportTruncatedSentences(record);
    currentPlan = record.plan || null;
    currentTranslated = record.translated || null;
    currentSubtitles = record.subtitles;

    const windows = Array.isArray(record.windows) && record.windows.length
      ? record.windows
      : [{
        index: 0,
        startSec: 0,
        endSec: Infinity,
        base64: record.audioBase64,
        mime: record.audioMime,
        duckEnvelope: record.duckEnvelope,
      }];
    pauseAllWindows();
    for (const win of audioWindows) {
      if (win.el) {
        try { win.el.src = ""; } catch (e) { /* bỏ qua */ }
        win.el.remove();
        win.el = null;
      }
      releaseObjectUrl(win.blobUrl);
    }
    audioWindows = [];
    activeWindow = null;
    lastSubtitleIndex = -1;

    for (const win of windows) addWindow(win);
    finishSetup();
  }

  /** Một cửa sổ vừa tổng hợp xong đã về — phát được ngay nếu là cửa sổ đầu. */
  function applyWindow(msg) {
    currentPlan = msg.plan || currentPlan;
    currentTranslated = msg.translated || currentTranslated;
    currentSubtitles = msg.subtitles || currentSubtitles;
    if (msg.window && msg.window.base64) receivedWindowPayloads.set(msg.window.index, msg.window);
    addWindow(msg.window);
    if (audioWindows.length === 1) finishSetup();
    else if (!synthesisPendingAt(video.currentTime)) {
      userReleasedSynthesisHold = false;
      if (heldForSynthesis) {
        resumeVideoAfterSynthesis();
        hardResync();
      }
    }
  }

  /** Lưới đỡ cuối */
  function finalizeFromDone(msg) {
    if (currentState === "ready" && audioWindows.length) return;
    const hasWindows = Array.isArray(msg.windows) && msg.windows.length;
    if (!hasWindows && !msg.audioBase64) {
      setPanel(
        0,
        "TTS không trả audio. Kiểm tra model/voice và chế độ xử lý trong Cài đặt rồi thử lại.",
        true,
      );
      currentState = "error";
      return;
    }
    warn("đường phát dần không chạy, dựng lại từ bản đầy đủ khi job xong");
    applyResult(msg);
  }

  /** Chuyển sang trạng thái "đang thuyết minh" khi đã có audio để phát. */
  function finishSetup() {
    if (currentState === "ready") return;
    currentState = "ready";
    setPanel(
      100,
      truncatedIds.size
        ? `Sẵn sàng — ${truncatedIds.size} câu bị cắt cho vừa khe thời gian.`
        : "Sẵn sàng — đã thuyết minh.",
      false,
    );
    setBtnLabel("Đang thuyết minh");
    dubBtn.classList.add("ldub-btn-active");
    refreshStatus();

    injectControls();
    startSync();
    setMode("dubbed");
    if (!synthesisPendingAt(video ? video.currentTime : 0)) {
      userReleasedSynthesisHold = false;
      resumeVideoAfterSynthesis();
    }
  }

  const FIT_RATE_MIN = 0.90;
  const FIT_RATE_MAX = 1.35;
  const MAX_GAP_TAIL_SEC = 2.0;
  const MAX_SPILLOVER_SEC = 0.65;
  const MAX_SPILLOVER_NEXT_FRACTION = 0.30;
  const POOL_HYDRATE_THRESHOLD = 4;
  const POOL_LOOKBEHIND = 1;
  const POOL_LOOKAHEAD = 2;

  function playWindowEl(entry) {
    if (!entry || !entry.el) return;
    entry.el.play().catch((err) => {
      if (err && err.name === "AbortError") return;
      warn("play() lỗi:", err);
      emitTrace("playback", "play_error", {
        seg: entry.segmentId ?? "-",
        err: err && err.name ? err.name : String(err),
      }, "warn");
    });
  }

  function hydrateWindow(entry) {
    if (!entry || entry.el || !entry.blobUrl) return entry ? entry.el : null;
    const el = document.createElement("audio");
    el.className = "ldub-audio";
    el.preload = "auto";
    el.style.display = "none";
    el.addEventListener("loadedmetadata", () => {
      if (!Number.isFinite(entry.knownDurationSec) || entry.knownDurationSec <= 0) {
        const computed = DUB.windows.fitRate(
          el.duration,
          entry.endSec - entry.startSec,
          FIT_RATE_MAX,
          FIT_RATE_MIN,
        );
        entry.baseFitRate = computed;
        if (!Number.isFinite(entry.effectiveStartSec)) entry.fitRate = computed;
      }
      if (activeWindow === entry) {
        applyWindowPlaybackRate(entry);
        syncActiveTime();
        if (video && !video.paused && mode !== "original" && el.paused && !el.ended) {
          playWindowEl(entry);
        }
      }
    }, { once: true });
    el.addEventListener("ended", () => {
      if (activeWindow === entry) tickSync();
    });
    try {
      el.preservesPitch = true;
      el.mozPreservesPitch = true;
      el.webkitPreservesPitch = true;
    } catch (e) {
    }
    el.src = entry.blobUrl;
    el.volume = mode === "original" ? 0 : (settings.dubVolume ?? 1);
    document.body.appendChild(el);
    entry.el = el;
    return el;
  }

  function dehydrateWindow(entry) {
    if (!entry || !entry.el || entry === activeWindow) return;
    const el = entry.el;
    entry.el = null;
    try { el.pause(); } catch (e) { /* bỏ qua */ }
    try { el.src = ""; } catch (e) { /* bỏ qua */ }
    el.remove();
  }

  function syncWindowPool(centerSec) {
    if (audioWindows.length <= POOL_HYDRATE_THRESHOLD) {
      for (const win of audioWindows) hydrateWindow(win);
      return;
    }
    let centerIdx = audioWindows.findIndex((win) => centerSec < win.endSec);
    if (centerIdx < 0) centerIdx = audioWindows.length - 1;
    const minIdx = Math.max(0, centerIdx - POOL_LOOKBEHIND);
    const maxIdx = Math.min(audioWindows.length - 1, centerIdx + POOL_LOOKAHEAD);
    for (let i = 0; i < audioWindows.length; i++) {
      if (i >= minIdx && i <= maxIdx) hydrateWindow(audioWindows[i]);
      else dehydrateWindow(audioWindows[i]);
    }
  }

  function addWindow(win) {
    const startSec = Number(win.startSec) || 0;
    const endSec = typeof win.endSec === "number" ? win.endSec : Infinity;
    const knownDurationSec = Number.isFinite(win.durationSec) && win.durationSec > 0 ? win.durationSec : 0;
    const initialFitRate = knownDurationSec
      ? DUB.windows.fitRate(knownDurationSec, endSec - startSec, FIT_RATE_MAX, FIT_RATE_MIN)
      : 1;
    const blobUrl = trackedObjectUrl(base64ToBlob(win.base64, win.mime || "audio/wav"));
    const entry = {
      segmentId: Number.isFinite(win.segmentId) ? win.segmentId : (Number.isFinite(win.index) ? win.index + 1 : null),
      startSec,
      endSec,
      effectiveStartSec: null,
      el: null,
      blobUrl,
      knownDurationSec,
      baseFitRate: initialFitRate,
      fitRate: initialFitRate,
      duck: DUB.windows.decodeEnvelope(win.duckEnvelope),
      _spilledInto: null,
      _tailLogged: false,
    };
    DUB.windows.insert(audioWindows, entry);
    syncWindowPool(video ? video.currentTime : startSec);
  }

  function windowPlaybackRate(win) {
    const videoRate = video && Number.isFinite(video.playbackRate) ? video.playbackRate : 1;
    const fitRate = win && Number.isFinite(win.fitRate) ? win.fitRate : 1;
    return videoRate * fitRate;
  }

  function applyWindowPlaybackRate(win) {
    if (win && win.el) win.el.playbackRate = windowPlaybackRate(win);
  }

  function windowAt(seconds) {
    return DUB.windows.pick(audioWindows, seconds);
  }

  /** Có câu đã đến sát thời điểm phát nhưng audio TTS của câu đó còn đang tổng hợp. */
  function synthesisPendingAt(seconds) {
    if (!jobRunning || !currentPlan || !Array.isArray(currentPlan.segments)) return false;
    const segment = currentPlan.segments.find((item) => {
      const start = Number(item.start);
      const end = Number.isFinite(item.windowEnd)
        ? item.windowEnd
        : Number.isFinite(item.usableSlot)
          ? start + item.usableSlot
          : item.end;
      return Number.isFinite(start) && Number.isFinite(end)
        && seconds >= Math.max(0, start - 0.2) && seconds < end;
    });
    if (!segment) return false;
    return !audioWindows.some((win) => Math.abs(win.startSec - segment.start) < 0.05);
  }

  function remainingPlaybackSec(win) {
    const el = win && win.el;
    if (!el || el.ended) return 0;
    const dur = Number.isFinite(el.duration) && el.duration > 0 ? el.duration : (win.knownDurationSec || 0);
    if (!dur) return 0;
    const rate = el.playbackRate > 0 ? el.playbackRate : windowPlaybackRate(win);
    return Math.max(0, (dur - (Number(el.currentTime) || 0)) / rate);
  }

  function resetWindowTimingOverrides() {
    for (const win of audioWindows) {
      win.effectiveStartSec = null;
      win.fitRate = Number.isFinite(win.baseFitRate) ? win.baseFitRate : win.fitRate;
      win._spilledInto = null;
      win._tailLogged = false;
    }
  }

  /** Đổi cửa sổ đang phát */
  function useWindow(next, options = {}) {
    if (next === activeWindow) return;
    if (activeWindow) {
      activeWindow._spilledInto = null;
      activeWindow._tailLogged = false;
      if (activeWindow.el) activeWindow.el.pause();
    }
    activeWindow = next;
    if (!activeWindow) {
      syncWindowPool(video ? video.currentTime : 0);
      return;
    }
    hydrateWindow(activeWindow);
    if (options.fromStart && video) {
      activeWindow.effectiveStartSec = video.currentTime;
      const dur = activeWindow.knownDurationSec > 0
        ? activeWindow.knownDurationSec
        : (activeWindow.el && Number.isFinite(activeWindow.el.duration) && activeWindow.el.duration > 0
          ? activeWindow.el.duration
          : 0);
      const remainingSlot = Math.max(0.25, activeWindow.endSec - video.currentTime);
      activeWindow.fitRate = dur
        ? DUB.windows.fitRate(dur, remainingSlot, FIT_RATE_MAX, FIT_RATE_MIN)
        : activeWindow.baseFitRate;
    }
    applyWindowPlaybackRate(activeWindow);
    if (activeWindow.el) {
      activeWindow.el.volume = mode === "original" ? 0 : (settings.dubVolume ?? 1);
    }
    if (options.fromStart && activeWindow.el) {
      try { activeWindow.el.currentTime = 0; } catch (e) { /* bỏ qua */ }
    } else {
      syncActiveTime();
    }
    syncWindowPool(video ? video.currentTime : activeWindow.startSec);
    if (video && !video.paused && mode !== "original" && activeWindow.el) {
      playWindowEl(activeWindow);
    }
  }

  function playbackOffsetIn(win, seconds) {
    const fitRate = win && Number.isFinite(win.fitRate) ? win.fitRate : 1;
    const baseStart = win && Number.isFinite(win.effectiveStartSec) ? win.effectiveStartSec : win.startSec;
    return Math.max(0, seconds - baseStart) * fitRate;
  }

  function syncActiveTime() {
    if (!activeWindow || !activeWindow.el || !video) return;
    try {
      activeWindow.el.currentTime = playbackOffsetIn(activeWindow, video.currentTime);
    } catch (e) {
    }
  }

  function pauseAllWindows() {
    for (const win of audioWindows) {
      if (win.el) win.el.pause();
    }
  }

  function hasDuckEnvelope() {
    return audioWindows.some((win) => win.duck);
  }

  function bedGainAt(seconds) {
    const win = activeWindow || windowAt(seconds);
    if (win && !win.duck) return 0.1;
    return win ? DUB.windows.gainAt(win, seconds) : 1;
  }

  function applyBedVolume() {
    if (!video || mode === "original") return;
    const bed = (settings.bedVolume ?? 1) * bedGainAt(video.currentTime);
    try {
      video.muted = bed <= 0.001;
      video.volume = Math.min(1, Math.max(0, bed));
    } catch (e) {
    }
  }

  function startDucking() {
    stopDucking();
    if (!hasDuckEnvelope()) return;
    duckTimer = setInterval(applyBedVolume, 50);
  }

  function stopDucking() {
    if (duckTimer) {
      clearInterval(duckTimer);
      duckTimer = null;
    }
  }

  /** Báo các câu bị cắt nếu audio không vừa khe timeline. */
  function reportTruncatedSentences(record) {
    const cut = Array.isArray(record.overflowSegmentIds) ? record.overflowSegmentIds : [];
    truncatedIds = new Set(cut);
    if (!cut.length) return;
    console.warn(`[LDUB] ${cut.length} câu bị cắt cho vừa khe thời gian, id:`, cut);
  }

  /** Phát một câu mẫu rồi thu hồi blob ngay khi nghe xong. */
  function playAndRelease(blob) {
    const url = trackedObjectUrl(blob);
    const audio = new Audio(url);
    const release = () => releaseObjectUrl(url);
    audio.addEventListener("ended", release, { once: true });
    audio.addEventListener("error", release, { once: true });
    audio.play().catch(release);
  }

  function base64ToBlob(base64, mime) {
    const binary = atob(base64);
    const bytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
    return new Blob([bytes], { type: mime });
  }

  const SYNC_DEADBAND_SEC = 0.04;
  const SYNC_HARD_SEC = 0.3;
  const SYNC_RATE_TRIM = 0.05;

  function hardResync() {
    if (!video || !audioWindows.length) return;
    resetWindowTimingOverrides();
    useWindow(windowAt(video.currentTime));
    syncActiveTime();
  }

  function resumeIfPlaying() {
    if (!video || !activeWindow) return;
    hydrateWindow(activeWindow);
    if (!video.paused && mode !== "original" && activeWindow.el) playWindowEl(activeWindow);
  }

  function startSync() {
    if (syncAbort) syncAbort.abort();
    syncAbort = new AbortController();
    const on = (target, ev, fn) =>
      target.addEventListener(ev, fn, { signal: syncAbort.signal });

    hardResync();
    applyVolumeForMode();

    on(video, "play", resumeIfPlaying);
    on(video, "pause", pauseAllWindows);
    on(video, "ratechange", () => {
      if (activeWindow) applyWindowPlaybackRate(activeWindow);
    });

    on(video, "seeking", () => {
      pauseAllWindows();
      resetWindowTimingOverrides();
    });
    on(video, "seeked", () => {
      hardResync();
      resumeIfPlaying();
    });

    on(video, "waiting", pauseAllWindows);
    on(video, "playing", () => {
      hardResync();
      resumeIfPlaying();
    });
    on(video, "ended", pauseAllWindows);

    if (syncTimer) clearInterval(syncTimer);
    syncTimer = setInterval(tickSync, 80);
  }

  function tickSync() {
    if (!video || !audioWindows.length) return;
    updateSubtitle();
    applyBedVolume();
    if (video.paused || video.seeking || mode === "original") return;
    if (synthesisPendingAt(video.currentTime)) {
      useWindow(null);
      holdVideoForSynthesis();
      return;
    }
    userReleasedSynthesisHold = false;

    const wanted = windowAt(video.currentTime);
    if (wanted !== activeWindow) {
      if (activeWindow && activeWindow._spilledInto === wanted && activeWindow.el && activeWindow.el.ended) {
        useWindow(wanted, { fromStart: true });
        return;
      }
      if (activeWindow && activeWindow.el && !activeWindow.el.ended && !activeWindow.el.paused) {
        const rem = remainingPlaybackSec(activeWindow);
        if (wanted === null) {
          if (rem > 0.03 && video.currentTime >= activeWindow.startSec
            && video.currentTime - activeWindow.endSec < MAX_GAP_TAIL_SEC) {
            if (!activeWindow._tailLogged) {
              activeWindow._tailLogged = true;
              emitTrace("playback", "window_tail_gap", {
                seg: activeWindow.segmentId ?? "-",
                remaining_sec: +rem.toFixed(2),
                video_t: +video.currentTime.toFixed(2),
              });
            }
            return;
          }
        } else if (wanted.startSec >= activeWindow.startSec) {
          const nextSlot = wanted.endSec - wanted.startSec;
          const pastEnd = Math.max(0, video.currentTime - activeWindow.endSec);
          if (rem > 0.03 && rem <= MAX_SPILLOVER_SEC && pastEnd < MAX_SPILLOVER_SEC
            && nextSlot > 0 && rem <= nextSlot * MAX_SPILLOVER_NEXT_FRACTION) {
            if (!activeWindow._tailLogged) {
              activeWindow._tailLogged = true;
              emitTrace("playback", "window_tail_spillover", {
                seg: activeWindow.segmentId ?? "-",
                next_seg: wanted.segmentId ?? "-",
                remaining_sec: +rem.toFixed(2),
                next_slot: +nextSlot.toFixed(2),
              });
            }
            activeWindow._spilledInto = wanted;
            return;
          }
        }
        if (activeWindow._spilledInto === wanted && rem <= 0.03) {
          useWindow(wanted, { fromStart: true });
          return;
        }
        if (rem > 0.08) {
          const dur = Number.isFinite(activeWindow.el.duration) && activeWindow.el.duration > 0
            ? activeWindow.el.duration
            : (activeWindow.knownDurationSec || 0);
          emitTrace("playback", "window_cut_tail", {
            seg: activeWindow.segmentId ?? "-",
            next_seg: wanted ? (wanted.segmentId ?? "-") : "-",
            remaining_sec: +rem.toFixed(2),
            audio_sec: +dur.toFixed(2),
            slot_sec: +(activeWindow.endSec - activeWindow.startSec).toFixed(2),
            fit_rate: +(activeWindow.fitRate || 1).toFixed(2),
            video_t: +video.currentTime.toFixed(2),
          }, "warn");
        }
      }
      useWindow(wanted, { fromStart: Boolean(activeWindow && activeWindow._spilledInto === wanted) });
      return;
    }
    if (!activeWindow) return;
    hydrateWindow(activeWindow);
    const el = activeWindow.el;
    if (!el) return;
    if (el.paused) {
      if (!el.ended) playWindowEl(activeWindow);
      return;
    }

    const drift = playbackOffsetIn(activeWindow, video.currentTime) - el.currentTime;
    const base = windowPlaybackRate(activeWindow);
    const mediaReady = typeof el.readyState !== "number" || el.readyState >= 2;

    if (Math.abs(drift) > SYNC_HARD_SEC && mediaReady) {
      syncActiveTime();
      el.playbackRate = base;
    } else if (Math.abs(drift) > SYNC_DEADBAND_SEC) {
      const trim = Math.max(
        -SYNC_RATE_TRIM,
        Math.min(SYNC_RATE_TRIM, drift * 0.5),
      );
      el.playbackRate = base * (1 + trim);
    } else if (el.playbackRate !== base) {
      el.playbackRate = base;
    }
  }

  function findSubtitleAt(t) {
    const subs = currentSubtitles;
    if (!Array.isArray(subs) || !subs.length) return null;
    if (lastSubtitleIndex >= 0 && lastSubtitleIndex < subs.length) {
      const cur = subs[lastSubtitleIndex];
      if (t >= cur.start && t <= cur.end) return cur;
      const next = subs[lastSubtitleIndex + 1];
      if (next && t >= next.start && t <= next.end) {
        lastSubtitleIndex++;
        return next;
      }
    }
    let lo = 0;
    let hi = subs.length - 1;
    let candidate = -1;
    while (lo <= hi) {
      const mid = (lo + hi) >> 1;
      if (subs[mid].start <= t) {
        candidate = mid;
        lo = mid + 1;
      } else {
        hi = mid - 1;
      }
    }
    if (candidate >= 0 && t >= subs[candidate].start && t <= subs[candidate].end) {
      lastSubtitleIndex = candidate;
      return subs[candidate];
    }
    return null;
  }

  function updateSubtitle() {
    const showVi = settings.subtitlesOn && mode !== "original";
    const showEn = settings.subtitlesEnOn && mode !== "original";
    if ((!showVi && !showEn) || !currentSubtitles) {
      lastSubtitleKey = "hidden";
      subtitleEl.hidden = true;
      return;
    }
    const t = video.currentTime;
    const seg = findSubtitleAt(t);
    const vi = showVi && seg ? seg.vi : "";
    const en = showEn && seg ? seg.en : "";
    if (!vi && !en) {
      lastSubtitleKey = "empty";
      subtitleEl.hidden = true;
      return;
    }
    const key = `${seg.id}|${showVi ? vi : ""}|${showEn ? en : ""}`;
    if (key === lastSubtitleKey) return;
    lastSubtitleKey = key;
    subtitleEl.innerHTML = "";
    const box = document.createElement("span");
    box.className = "ldub-sub-box";
    if (en) {
      const l = document.createElement("span");
      l.className = "ldub-sub-line ldub-sub-en";
      l.textContent = en;
      box.appendChild(l);
    }
    if (vi) {
      const l = document.createElement("span");
      l.className = "ldub-sub-line ldub-sub-vi";
      l.textContent = vi;
      box.appendChild(l);
    }
    subtitleEl.appendChild(box);
    subtitleEl.hidden = false;
  }

  function injectControls() {
    if (controlsEl) controlsEl.remove();
    controlsEl = document.createElement("div");
    controlsEl.className = "ldub-controls";
    controlsEl.hidden = true;
    controlsEl.innerHTML = `
      <div class="ldub-seg" role="radiogroup" aria-label="Chế độ phát">
        <label class="ldub-seg-opt"><input type="radio" name="ldub-mode" value="dubbed" checked><span>Thuyết minh</span></label>
        <label class="ldub-seg-opt"><input type="radio" name="ldub-mode" value="original"><span>Gốc</span></label>
      </div>
      <label class="ldub-row ldub-switch-row">
        <span>Phụ đề tiếng Việt</span>
        <span class="ldub-switch"><input type="checkbox" class="ldub-cc" ${settings.subtitlesOn ? "checked" : ""}><span class="ldub-switch-track"></span></span>
      </label>
      <label class="ldub-row ldub-switch-row">
        <span>Phụ đề tiếng Anh</span>
        <span class="ldub-switch"><input type="checkbox" class="ldub-cc-en" ${settings.subtitlesEnOn !== false ? "checked" : ""}><span class="ldub-switch-track"></span></span>
      </label>
      <div class="ldub-block">
        <div class="ldub-block-label">Giọng đọc</div>
        <span class="ldub-voice-pick">
          <select class="ldub-voice"></select>
          <button type="button" class="ldub-preview-btn" title="Nghe thử giọng này">${ICON_PLAY}</button>
        </span>
      </div>
      <div class="ldub-hint"></div>
    `;
    overlay.appendChild(controlsEl);
    populateVoiceSelect();

    controlsEl.querySelectorAll('input[name="ldub-mode"]').forEach((el) => {
      el.addEventListener("change", (e) => setMode(e.target.value));
    });
    controlsEl.querySelector(".ldub-cc").addEventListener("change", (e) => {
      settings.subtitlesOn = e.target.checked;
      saveSettings({ subtitlesOn: settings.subtitlesOn });
      updateSubtitle();
    });
    const ccEn = controlsEl.querySelector(".ldub-cc-en");
    if (ccEn) {
      ccEn.addEventListener("change", (e) => {
        settings.subtitlesEnOn = e.target.checked;
        saveSettings({ subtitlesEnOn: settings.subtitlesEnOn });
        updateSubtitle();
      });
    }
    if (controlsDismissAbort) controlsDismissAbort.abort();
    controlsDismissAbort = new AbortController();
    document.addEventListener("pointerdown", (e) => {
      if (!controlsEl || controlsEl.hidden) return;
      const target = /** @type {Node|null} */ (e.target);
      if (target && (controlsEl.contains(target) || (dubBtn && dubBtn.contains(target)))) return;
      controlsEl.hidden = true;
    }, { signal: controlsDismissAbort.signal });
    document.addEventListener("keydown", (e) => {
      if (!controlsEl || controlsEl.hidden || e.key !== "Escape") return;
      controlsEl.hidden = true;
      if (dubBtn) dubBtn.focus();
    }, { signal: controlsDismissAbort.signal });
    controlsEl
      .querySelector(".ldub-voice")
      .addEventListener("change", (e) => onVoiceChange(e.target.value));
    controlsEl
      .querySelector(".ldub-preview-btn")
      .addEventListener("click", onPreviewVoiceClick);
  }

  async function onPreviewVoiceClick(e) {
    const btn = e.currentTarget;
    const hint = controlsEl.querySelector(".ldub-hint");
    const voice = controlsEl.querySelector(".ldub-voice").value;

    const cached = previewAudioCache.get(voice);
    if (cached) {
      playAndRelease(base64ToBlob(cached.base64, cached.mime));
      hint.textContent = "Đang phát (đã nhớ từ lần trước).";
      return;
    }

    btn.disabled = true;
    hint.textContent = "Đang tổng hợp câu mẫu...";
    try {
      const res = await chrome.runtime.sendMessage({
        type: "TTS_PREVIEW_API",
        voice,
        timeoutMs: 30000,
        text: "Xin chào, đây là giọng đọc thử cho video bài giảng tiếng Việt.",
      });
      if (!res.ok) {
        hint.textContent = "Lỗi nghe thử: " + res.error;
        return;
      }
      previewAudioCache.set(voice, { base64: res.base64, mime: res.mime });
      playAndRelease(base64ToBlob(res.base64, res.mime || "audio/wav"));
      hint.textContent = "Đang phát...";
    } catch (error) {
      hint.textContent = "Lỗi nghe thử: " + (error.message || String(error));
    } finally {
      btn.disabled = false;
    }
  }

  /** Đổ danh sách giọng đọc từ server để đổi nhanh ngay trong trình phát. */
  async function populateVoiceSelect() {
    const sel = controlsEl.querySelector(".ldub-voice");
    const hint = controlsEl.querySelector(".ldub-hint");
    sel.innerHTML = "";
    const serverVoices = Array.isArray(settings.availableVoices)
      ? settings.availableVoices.filter((v) => typeof v === "string" && v.trim())
      : [];
    const currentVoice = settings.voice || "khanh_vy";
    if (serverVoices.length > 1) {
      const choices = serverVoices.includes(currentVoice)
        ? serverVoices
        : [currentVoice, ...serverVoices];
      for (const voiceId of choices) {
        const option = document.createElement("option");
        option.value = voiceId;
        option.textContent = voiceId;
        if (voiceId === currentVoice) option.selected = true;
        sel.appendChild(option);
      }
      sel.value = currentVoice;
      sel.disabled = false;
      hint.textContent = "Chọn giọng để tổng hợp lại nhanh (không cần dịch lại).";
      return;
    }
    const option = document.createElement("option");
    option.value = currentVoice;
    option.textContent = option.value;
    sel.appendChild(option);
    sel.disabled = true;
    hint.textContent = "Đổi voice ID trong Cài đặt extension; đổi giọng được xử lý qua endpoint TTS của server.";
  }

  function toggleControls() {
    if (controlsEl) {
      controlsEl.hidden = !controlsEl.hidden;
      positionOverlay();
    }
  }

  function setMode(next) {
    mode = next;
    applyVolumeForMode();
    if (mode === "original") {
      pauseAllWindows();
    } else {
      useWindow(windowAt(video.currentTime));
      syncActiveTime();
      if (!video.paused && activeWindow && activeWindow.el) playWindowEl(activeWindow);
    }
    updateSubtitle();
  }

  function applyVolumeForMode() {
    if (mode === "original") {
      stopDucking();
      resetVideoVolume();
      for (const win of audioWindows) {
        if (win.el) win.el.volume = 0;
      }
      return;
    }
    for (const win of audioWindows) {
      if (win.el) win.el.volume = settings.dubVolume ?? 1;
    }
    applyBedVolume();
    startDucking();
  }

  async function onVoiceChange(voice) {
    settings.voice = voice;
    saveSettings({ voice });
    if (!currentPlan || !currentTranslated) return;

    const videoRef = video;
    const videoId = videoIdFromUrl();
    const operation = beginJob(videoId, videoRef);
    setPanel(5, "Đang đổi giọng...", true);
    jobRunning = true;
    refreshStatus();
    holdVideoForSynthesis();
    const port = chrome.runtime.connect({ name: "dub-job" });
    operation.port = port;
    receivedWindowPayloads.clear();
    port.onDisconnect.addListener(() => {
      if (!isCurrentJob(operation) || !jobRunning) return;
      finishJobOperation(operation, false);
      jobRunning = false;
      currentState = "error";
      setPanel(0, "Job đổi giọng đã dừng vì tab mất kết nối.", true);
      resumeVideoAfterSynthesis();
      refreshStatus();
    });
    let replaced = false;
    port.onMessage.addListener((msg) => {
      if (!isCurrentJob(operation)) return;
      if (msg.type === "PROGRESS") reportProgress(msg);
      else if (msg.type === "WINDOW") {
        try {
          if (!replaced) {
            replaced = true;
            pauseAllWindows();
            for (const win of audioWindows) {
              if (win.el) {
                try { win.el.src = ""; } catch (e) { /* bỏ qua */ }
                win.el.remove();
                win.el = null;
              }
              releaseObjectUrl(win.blobUrl);
            }
            audioWindows = [];
            activeWindow = null;
            lastSubtitleIndex = -1;
            currentState = "loading";
          }
          applyWindow(msg);
        } catch (error) {
          finishJobOperation(operation);
          jobRunning = false;
          currentState = "error";
          setPanel(0, "Lỗi khi đổi giọng: " + (error && error.message ? error.message : error), true);
          resumeVideoAfterSynthesis();
          refreshStatus();
        }
      } else if (msg.type === "DONE") {
        if (!replaced) finalizeFromDone(msg);
        const cachedWindows = [...receivedWindowPayloads.values()].sort((a, b) => a.index - b.index);
        DUB.cache
          .put(cacheKeyParts(videoId, voice), {
            videoId,
            voice,
            planVersion: settings.planVersion,
            plan: msg.plan,
            translated: msg.translated,
            subtitles: msg.subtitles,
            windows: cachedWindows.length ? cachedWindows : msg.windows,
          })
          .catch((error) => console.warn("[LDUB] không lưu được cache:", error));
        finishJobOperation(operation);
        jobRunning = false;
        refreshStatus();
      } else if (msg.type === "ERROR") {
        finishJobOperation(operation);
        setPanel(0, "Lỗi đổi giọng: " + msg.message, true);
        jobRunning = false;
        currentState = "error";
        resumeVideoAfterSynthesis();
        refreshStatus();
      }
    });
    if (isCurrentJob(operation)) {
      port.postMessage({
        type: "RESYNTH",
        protocol: PROTOCOL_VERSION,
        plan: currentPlan,
        translated: currentTranslated,
        voice,
      });
    }
  }

  watchNavigation();
  init();
})();
