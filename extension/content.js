(() => {
  const HOST_ID = 'yt-cloud-saver-host';
  const PLAYER_FRAME_ID = 'yt-cloud-saver-player';
  const SUB_OVERLAY_ID = 'yt-cloud-saver-subs';
  const SIGN_OVERLAY_ID = 'yt-cloud-saver-signs';
  const ACTIVE_STATUSES = new Set(['queued', 'downloading', 'uploading']);
  const SUBTITLE_API = globalThis.YTCS_SUBTITLE_MODE || {};
  const modeCtrl = SUBTITLE_API.createModeController
    ? SUBTITLE_API.createModeController('auto')
    : {
        getDefaultMode: () => 'auto',
        setDefaultMode: () => 'auto',
        getActiveMode: () => 'auto',
        hasUserOverride: () => false,
        selectMode: () => 'auto',
        resetOverride: () => {},
        onVideoChange: () => 'auto',
        buildSavePayload: (p) => ({ ...p }),
        consumeForSave: (p) => ({ ...p }),
      };
  const MODE_META = SUBTITLE_API.MODE_META || {
    auto: {
      value: 'auto',
      label: 'Tự động',
      actionLabel: 'Lưu + Tự động dịch sub',
      icon: '✨',
      desc: 'Bỏ qua nếu video đã trùng ngôn ngữ đích (không có hardsub ngoại ngữ).',
    },
    always: {
      value: 'always',
      label: 'Luôn gắn',
      actionLabel: 'Lưu + Luôn dịch & gắn sub',
      icon: '📝',
      desc: 'Luôn dịch/OCR và gắn track phụ đề .srt vào MP4.',
    },
    skip: {
      value: 'skip',
      label: 'Chỉ MP4',
      actionLabel: 'Chỉ lưu MP4 gốc (Nhanh)',
      icon: '⏭',
      desc: 'Tải & lưu thẳng MP4 gốc, không kiểm tra hay dịch phụ đề.',
    },
  };

  let currentJob = null;
  let isSavedInCloud = false;
  let pollTimer = null;
  let hostEl = null;
  let splitEl = null;
  let buttonEl = null;
  let caretEl = null;
  let labelEl = null;
  let modeTagEl = null;
  let progressEl = null;
  let chipEl = null;
  let chipTextEl = null;
  let chipBtnEl = null;
  let subBtnEl = null;
  let dubBtnEl = null;
  let barGroupEl = null;
  let currentTargetLang = 'Vietnamese';
  let confirmedSameLangVideoId = null;
  let sameLangNoticeTimer = null;

  let subBundle = null;
  let subMode = 'off'; // 'off' | 'bilingual' | 'translated'
  let dubEnabled = false;
  let lastSpokenCueIdx = -1;
  let lastSpokenTextNorm = '';
  let lastSpokenOrigNorm = '';
  let lastSpokenCueEndMs = -1;

  function charBagOverlap(a, b) {
    const ca = String(a || '').replace(/[\s.,!?;:'"…\-—()]+/g, '');
    const cb = String(b || '').replace(/[\s.,!?;:'"…\-—()]+/g, '');
    const maxLen = Math.max(ca.length, cb.length);
    if (!maxLen) return 1;
    const counts = new Map();
    for (const ch of ca) counts.set(ch, (counts.get(ch) || 0) + 1);
    let common = 0;
    for (const ch of cb) {
      const n = counts.get(ch) || 0;
      if (n > 0) {
        counts.set(ch, n - 1);
        common++;
      }
    }
    return common / maxLen;
  }
  let savedVolume = null;
  let syncRaf = null;
  let subStyle = {
    defaultMode: 'bilingual',
    fontSize: 18,
    textColor: '#ffffff',
    bgColor: '#000000',
    bgOpacity: 80,
    dubVoice: 'vi-VN-HoaiMyNeural',
    dubSpeed: 1.0,
    dubVolume: 0.15,
    dubVoiceGain: 1.3,
    multiVoice: false,
    dubFemaleVoice: 'vieneu:Ngọc Huyền',
    dubMaleVoice: 'vieneu:Hải Đăng',
    autoMergeSmallClusters: false,
    hardsubCover: 'blur',
    showSigns: true,
  };

  chrome.storage.local.get({ subStyle }, (res) => {
    if (res?.subStyle) subStyle = { ...subStyle, ...res.subStyle };
  });
  chrome.storage.onChanged.addListener((changes, area) => {
    if (area === 'local' && changes.subStyle?.newValue) {
      const prevDefault = subStyle.defaultMode;
      subStyle = { ...subStyle, ...changes.subStyle.newValue };
      if (subMode !== 'off' && prevDefault !== subStyle.defaultMode) {
        subMode = subStyle.defaultMode;
        subCycleStartMode = subStyle.defaultMode;
        updateSubButtons();
        if (!syncRaf) syncRaf = requestAnimationFrame(tickSubtitles);
      }
      if (dubEnabled && savedVolume !== null) {
        const video = document.querySelector('video.html5-main-video') || document.querySelector('video');
        if (video) video.volume = Math.min(savedVolume, Number(subStyle.dubVolume ?? 0.15));
      }
    }
    if (area === 'local' && changes.castSyncTick?.newValue) {
      const vid = getVideoId();
      if (vid) {
        sendBg('GET_SUBTITLES', { videoId: vid })
          .then((fresh) => {
            if (fresh && getVideoId() === vid) {
              subBundle = fresh;
              speakerVoiceMap.clear();
              speakerCountCache = null;
              ttsAudioCache.clear();
              preparedFromIdx = -1;
              preparedUpToIdx = -1;
            }
          })
          .catch(() => {});
      }
    }
  });

  function hexToRgba(hex, alpha) {
    const clean = (hex || '#000000').replace('#', '');
    const r = parseInt(clean.slice(0, 2), 16) || 0;
    const g = parseInt(clean.slice(2, 4), 16) || 0;
    const b = parseInt(clean.slice(4, 6), 16) || 0;
    return `rgba(${r}, ${g}, ${b}, ${alpha})`;
  }

  function sendBg(type, payload = {}) {
    return new Promise((resolve, reject) => {
      chrome.runtime.sendMessage({ type, ...payload }, (res) => {
        if (chrome.runtime.lastError) {
          return reject(new Error(chrome.runtime.lastError.message));
        }
        if (!res?.ok) {
          return reject(new Error(res?.error || 'Extension error'));
        }
        resolve(res.data);
      });
    });
  }

  function getVideoId() {
    const url = new URL(location.href);
    if (url.pathname === '/watch') {
      return url.searchParams.get('v');
    }
    const shortsMatch = url.pathname.match(/^\/shorts\/([A-Za-z0-9_-]+)/);
    return shortsMatch ? shortsMatch[1] : null;
  }

  function getCleanVideoUrl(videoId) {
    if (location.pathname.startsWith('/shorts/')) {
      return `https://www.youtube.com/shorts/${videoId}`;
    }
    return `https://www.youtube.com/watch?v=${videoId}`;
  }

  function getVideoTitle() {
    const h1 =
      document.querySelector('ytd-watch-metadata h1 yt-formatted-string') ||
      document.querySelector('h1.ytd-watch-metadata') ||
      document.querySelector('ytd-reel-video-renderer[is-active] h2');
    const text = h1?.textContent?.trim();
    if (text) return text;
    return document.title.replace(/\s*-\s*YouTube$/, '').trim();
  }

  function getChannelName() {
    const el =
      document.querySelector('ytd-watch-metadata ytd-channel-name a') ||
      document.querySelector('#owner #channel-name a') ||
      document.querySelector('ytd-reel-video-renderer[is-active] ytd-channel-name a');
    return el?.textContent?.trim() || '';
  }

  // Owner channel link first; collab pop-up links come after. '' when only handles exist.
  function getChannelId() {
    const links = document.querySelectorAll(
      'ytd-watch-metadata ytd-channel-name a, #owner #channel-name a, ytd-reel-video-renderer[is-active] ytd-channel-name a, #owner a[href*="/channel/"]'
    );
    return globalThis.YTCS_CHANNEL?.pickChannelId(Array.from(links, (a) => a.getAttribute('href'))) || '';
  }

  function getCurrentTimestamp() {
    const video = document.querySelector('video.html5-main-video') || document.querySelector('video');
    return video ? Math.floor(video.currentTime || 0) : 0;
  }

  const PLAYER_BAR_HOST_ID = 'ytcs-player-bar-host';
  let saveMenuEl = null;
  let menuModeSectionEl = null;
  let menuDoneSectionEl = null;
  let menuCacheBannerEl = null;
  let menuAttachAnywayEl = null;
  let removeConfirmArmed = false;

  function isYouTubeLightTheme() {
    const html = document.documentElement;
    const darkAttr = html.getAttribute('dark');
    if (darkAttr === 'false') return true;
    if (html.hasAttribute('dark') && darkAttr !== 'false') return false;
    const bg = window.getComputedStyle(document.body || html).backgroundColor;
    const m = bg && bg.match(/rgba?\((\d+),\s*(\d+),\s*(\d+)/);
    if (m) {
      const lum = (0.299 * Number(m[1]) + 0.587 * Number(m[2]) + 0.114 * Number(m[3])) / 255;
      return lum > 0.5;
    }
    return false;
  }

  function syncTheme() {
    if (!hostEl) return;
    hostEl.classList.toggle('light', isYouTubeLightTheme());
  }

  function closeSaveMenu(restoreFocus = false) {
    if (saveMenuEl) {
      saveMenuEl.classList.remove('open', 'open-up', 'align-right');
    }
    if (caretEl) caretEl.setAttribute('aria-expanded', 'false');
    removeConfirmArmed = false;
    const remBtn = saveMenuEl?.querySelector('[data-act="remove"]');
    if (remBtn) remBtn.textContent = '🗑 Remove from Cloud';
    if (restoreFocus && caretEl) {
      caretEl.focus();
    }
  }

  function positionSaveMenu() {
    if (!saveMenuEl || !splitEl) return;
    saveMenuEl.classList.remove('open-up', 'align-right');
    const rect = splitEl.getBoundingClientRect();
    const menuRect = saveMenuEl.getBoundingClientRect();
    const menuH = menuRect.height || 240;
    const menuW = menuRect.width || 276;
    const spaceBelow = window.innerHeight - rect.bottom;
    const spaceAbove = rect.top;
    if (spaceBelow < menuH + 12 && spaceAbove > spaceBelow) {
      saveMenuEl.classList.add('open-up');
    }
    if (rect.left + menuW > window.innerWidth - 16 && rect.right - menuW >= 16) {
      saveMenuEl.classList.add('align-right');
    }
  }

  function renderModeMenuOptions() {
    if (!menuModeSectionEl) return;
    const defaultMode = modeCtrl.getDefaultMode();
    const activeMode = modeCtrl.getActiveMode();
    menuModeSectionEl.querySelectorAll('.mode-opt-row').forEach((row) => {
      const m = row.dataset.modeRow;
      const opt = row.querySelector('.mode-opt');
      const isSelected = m === activeMode;
      const isDefault = m === defaultMode;
      row.classList.toggle('selected', isSelected);
      if (opt) opt.setAttribute('aria-checked', String(isSelected));
      const badge = row.querySelector('.badge-default');
      if (badge) badge.hidden = !isDefault;
      const pinBtn = row.querySelector('.btn-pin-default');
      if (pinBtn) pinBtn.hidden = isDefault;
    });
  }

  function hasCachedCompleteSubtitles() {
    return Boolean(subBundle && !subBundle.partial && Array.isArray(subBundle.cues) && subBundle.cues.length > 0);
  }

  function openSaveMenu(focusFirst = false) {
    if (!saveMenuEl) return;
    const isDone = currentJob?.status === 'done' || isSavedInCloud;
    if (menuModeSectionEl) menuModeSectionEl.hidden = isDone;
    if (menuDoneSectionEl) menuDoneSectionEl.hidden = !isDone;
    if (menuCacheBannerEl) {
      menuCacheBannerEl.hidden = isDone || !hasCachedCompleteSubtitles();
    }
    if (menuAttachAnywayEl) {
      const d = currentJob?.subtitleDecision;
      const canRetryAttach = d === 'skipped_same_lang' || d === 'embed_failed' || d === 'failed_fallback';
      menuAttachAnywayEl.hidden = !canRetryAttach;
      menuAttachAnywayEl.textContent =
        d === 'embed_failed' || d === 'failed_fallback' ? '↻ Thử gắn lại sub' : '↻ Gắn sub anyway';
    }
    renderModeMenuOptions();
    saveMenuEl.classList.add('open');
    if (caretEl) caretEl.setAttribute('aria-expanded', 'true');
    positionSaveMenu();
    if (focusFirst) {
      const items = getVisibleMenuItems();
      const selected = items.find((el) => el.closest('.mode-opt-row')?.classList.contains('selected')) || items[0];
      selected?.focus();
    }
  }

  function getVisibleMenuItems() {
    if (!saveMenuEl) return [];
    const container =
      menuDoneSectionEl && !menuDoneSectionEl.hidden ? menuDoneSectionEl : menuModeSectionEl;
    if (!container) return [];
    return Array.from(container.querySelectorAll('button:not([hidden])'));
  }

  async function refreshDefaultModeFromConfig() {
    try {
      const res = await sendBg('GET_CONFIG');
      if (res?.config?.targetLang) {
        currentTargetLang = res.config.targetLang;
      }
      const nextDefault = SUBTITLE_API.resolveDefaultModeFromConfig
        ? SUBTITLE_API.resolveDefaultModeFromConfig(res)
        : 'auto';
      modeCtrl.setDefaultMode(nextDefault);
      renderModeMenuOptions();
      updateSubButtons();
      if (!currentJob || (!ACTIVE_STATUSES.has(currentJob.status) && currentJob.status !== 'done')) {
        renderJobState(currentJob);
      }
    } catch {
      // Desktop offline or unreachable — keep fallback "auto"
    }
  }

  function createButtonHost() {
    const host = document.createElement('div');
    host.id = HOST_ID;
    host.style.display = 'inline-flex';
    host.style.alignItems = 'center';
    host.style.marginLeft = '8px';
    host.style.position = 'relative';
    hostEl = host;

    const shadow = host.attachShadow({ mode: 'closed' });
    shadow.innerHTML = `
      <style>
        :host {
          font-family: "Roboto", "Arial", sans-serif;
          position: relative;
          display: inline-flex;
          align-items: center;
          flex-wrap: wrap;
          gap: 6px;
        }
        .split-wrap {
          position: relative;
          display: inline-flex;
          align-items: center;
        }
        .split-save {
          position: relative;
          display: inline-flex;
          align-items: stretch;
          height: 36px;
          border-radius: 18px;
          overflow: hidden;
          background: rgba(255, 255, 255, 0.1);
          color: var(--yt-spec-text-primary, #f1f1f1);
          transition: background 140ms cubic-bezier(0.23, 1, 0.32, 1), color 140ms cubic-bezier(0.23, 1, 0.32, 1);
        }
        :host(.light) .split-save {
          background: rgba(0, 0, 0, 0.06);
          color: #0f0f0f;
        }
        .split-save[data-state="active"] {
          background: rgba(62, 166, 255, 0.18);
          color: #3ea6ff;
        }
        .split-save[data-state="done"] {
          background: rgba(43, 166, 64, 0.2);
          color: #4ade80;
        }
        :host(.light) .split-save[data-state="done"] {
          background: rgba(22, 163, 74, 0.14);
          color: #15803d;
        }
        .split-save[data-state="error"] {
          background: rgba(255, 78, 69, 0.2);
          color: #ff6b6b;
        }
        :host(.light) .split-save[data-state="error"] {
          background: rgba(220, 38, 38, 0.12);
          color: #dc2626;
        }
        .split-main, .split-caret {
          border: none;
          background: transparent;
          color: inherit;
          cursor: pointer;
          display: inline-flex;
          align-items: center;
          gap: 6px;
          font-family: inherit;
          font-size: 13px;
          font-weight: 500;
          padding: 0 12px;
          min-height: 36px;
          white-space: nowrap;
          transition: background 140ms cubic-bezier(0.23, 1, 0.32, 1), transform 120ms cubic-bezier(0.23, 1, 0.32, 1);
        }
        .split-main {
          padding: 0 10px 0 12px;
        }
        .split-caret {
          padding: 0 10px 0 8px;
          border-left: 1px solid rgba(255, 255, 255, 0.14);
          font-size: 11px;
        }
        :host(.light) .split-caret {
          border-left-color: rgba(0, 0, 0, 0.12);
        }
        .split-main:hover, .split-caret:hover {
          background: rgba(255, 255, 255, 0.12);
        }
        :host(.light) .split-main:hover, :host(.light) .split-caret:hover {
          background: rgba(0, 0, 0, 0.06);
        }
        .split-main:active, .split-caret:active {
          transform: scale(0.97);
        }
        .split-main:focus-visible, .split-caret:focus-visible {
          outline: 2px solid #3ea6ff;
          outline-offset: -2px;
        }
        .mode-tag {
          font-size: 10.5px;
          opacity: 0.85;
          padding: 1px 6px;
          border-radius: 999px;
          background: rgba(255, 255, 255, 0.12);
        }
        :host(.light) .mode-tag {
          background: rgba(0, 0, 0, 0.08);
        }
        .progress {
          position: absolute;
          left: 0;
          bottom: 0;
          height: 3px;
          width: 0%;
          background: #3ea6ff;
          transition: width 220ms cubic-bezier(0.23, 1, 0.32, 1);
          pointer-events: none;
        }
        svg {
          width: 17px;
          height: 17px;
          flex-shrink: 0;
          fill: currentColor;
        }
        .save-menu,
        .save-menu * {
          box-sizing: border-box;
        }
        .save-menu {
          position: absolute;
          top: calc(100% + 8px);
          bottom: auto;
          left: 0;
          width: 318px;
          max-width: calc(100vw - 32px);
          background: #1b1f29;
          border: 1px solid #2e3444;
          border-radius: 12px;
          padding: 6px;
          box-shadow: 0 12px 32px rgba(0, 0, 0, 0.55);
          display: none;
          flex-direction: column;
          gap: 3px;
          white-space: normal;
          z-index: 9999;
          transform-origin: top left;
        }
        .save-menu.open-up {
          top: auto;
          bottom: calc(100% + 8px);
          transform-origin: bottom left;
        }
        .save-menu.align-right {
          left: auto;
          right: 0;
        }
        :host(.light) .save-menu {
          background: #ffffff;
          border-color: #d1d5db;
          color: #0f0f0f;
          box-shadow: 0 10px 28px rgba(0, 0, 0, 0.14);
        }
        .save-menu.open {
          display: flex;
        }
        .menu-section[hidden] {
          display: none;
        }
        .menu-section {
          display: flex;
          flex-direction: column;
          gap: 3px;
          min-width: 0;
        }
        .menu-head {
          padding: 4px 8px 6px;
          font-size: 11px;
          font-weight: 600;
          color: #9aa3b2;
          display: flex;
          align-items: center;
          justify-content: space-between;
          gap: 8px;
        }
        :host(.light) .menu-head {
          color: #6b7280;
        }
        .menu-cache-banner {
          margin: 0 4px 4px;
          padding: 6px 9px;
          border-radius: 8px;
          background: rgba(6, 182, 212, 0.14);
          border: 1px solid rgba(34, 211, 238, 0.3);
          color: #a5f3fc;
          font-size: 11px;
          line-height: 1.35;
        }
        .menu-cache-banner[hidden] {
          display: none;
        }
        :host(.light) .menu-cache-banner {
          background: #ecfeff;
          border-color: #67e8f9;
          color: #0e7490;
        }
        .mode-opt-row {
          width: 100%;
          border: 1px solid transparent;
          border-radius: 8px;
          display: flex;
          align-items: flex-start;
          justify-content: space-between;
          gap: 6px;
          padding: 2px 6px 2px 2px;
        }
        .mode-opt-row:hover {
          background: #272d3b;
        }
        :host(.light) .mode-opt-row:hover {
          background: #f3f4f6;
        }
        .mode-opt-row.selected {
          background: rgba(59, 130, 246, 0.14);
          border-color: rgba(59, 130, 246, 0.4);
        }
        .mode-opt {
          flex: 1;
          min-width: 0;
          border: none;
          border-radius: 6px;
          background: transparent;
          color: #e2e8f0;
          padding: 6px 7px;
          text-align: left;
          cursor: pointer;
          display: flex;
          flex-direction: column;
          min-height: 36px;
          font-family: inherit;
        }
        :host(.light) .mode-opt {
          color: #111827;
        }
        .mode-opt-side {
          flex-shrink: 0;
          padding-top: 7px;
          display: flex;
          align-items: center;
        }
        .btn-pin-default {
          border: 1px solid rgba(255, 255, 255, 0.16);
          background: rgba(255, 255, 255, 0.08);
          color: #cbd5e1;
          font-family: inherit;
          font-size: 10px;
          font-weight: 600;
          padding: 2px 7px;
          border-radius: 999px;
          cursor: pointer;
          white-space: nowrap;
        }
        .btn-pin-default:hover {
          background: rgba(59, 130, 246, 0.28);
          border-color: rgba(59, 130, 246, 0.55);
          color: #fff;
        }
        .btn-pin-default[hidden] {
          display: none;
        }
        :host(.light) .btn-pin-default {
          background: #f3f4f6;
          border-color: #d1d5db;
          color: #374151;
        }
        :host(.light) .btn-pin-default:hover {
          background: #dbeafe;
          border-color: #93c5fd;
          color: #1d4ed8;
        }
        .mode-opt:focus-visible, .btn-pin-default:focus-visible, .menu-item:focus-visible, .btn-inline-override:focus-visible {
          outline: 2px solid #3ea6ff;
          outline-offset: 1px;
        }
        .mode-opt-title {
          font-size: 12.5px;
          font-weight: 600;
          display: flex;
          align-items: center;
          gap: 6px;
        }
        .mode-opt-desc {
          font-size: 11px;
          color: #9aa3b2;
          margin-top: 2px;
          line-height: 1.35;
          white-space: normal;
          overflow-wrap: break-word;
        }
        :host(.light) .mode-opt-desc {
          color: #6b7280;
        }
        .badge-default {
          font-size: 10px;
          font-weight: 600;
          padding: 1px 6px;
          border-radius: 999px;
          background: rgba(74, 222, 128, 0.16);
          color: #4ade80;
        }
        .badge-default[hidden] {
          display: none;
        }
        :host(.light) .badge-default {
          background: rgba(22, 163, 74, 0.12);
          color: #15803d;
        }
        .menu-foot-note {
          margin-top: 2px;
          padding: 5px 8px 2px;
          border-top: 1px solid #2b3140;
          font-size: 10.5px;
          color: #9aa3b2;
        }
        :host(.light) .menu-foot-note {
          border-top-color: #e5e7eb;
          color: #6b7280;
        }
        .menu-item {
          width: 100%;
          min-height: 32px;
          line-height: 1.3;
          padding: 7px 10px;
          border: none;
          border-radius: 8px;
          background: transparent;
          color: #e2e8f0;
          font-family: inherit;
          font-size: 12.5px;
          font-weight: 500;
          text-align: left;
          cursor: pointer;
          display: flex;
          align-items: center;
          gap: 6px;
        }
        .menu-item[hidden] {
          display: none;
        }
        :host(.light) .menu-item {
          color: #111827;
        }
        .menu-item:hover {
          background: #272d3b;
        }
        :host(.light) .menu-item:hover {
          background: #f3f4f6;
        }
        .menu-item.danger {
          color: #f87171;
        }
        :host(.light) .menu-item.danger {
          color: #dc2626;
        }
        .menu-item.danger:hover {
          background: rgba(239, 68, 68, 0.15);
        }
        .menu-sep {
          height: 1px;
          background: #2b3140;
          margin: 3px 4px;
        }
        :host(.light) .menu-sep {
          background: #e5e7eb;
        }
        .ext-decision-chip {
          display: none;
          flex-wrap: wrap;
          align-items: center;
          gap: 8px;
          padding: 5px 10px;
          border-radius: 8px;
          background: rgba(148, 163, 184, 0.12);
          border: 1px solid rgba(148, 163, 184, 0.25);
          font-size: 11.5px;
          color: #cbd5e1;
          max-width: 100%;
        }
        .ext-decision-chip.visible {
          display: inline-flex;
        }
        .ext-decision-chip[data-kind="uncertain"] {
          background: rgba(245, 158, 11, 0.12);
          border-color: rgba(245, 158, 11, 0.32);
          color: #fde68a;
        }
        .ext-decision-chip[data-kind="error-warn"] {
          background: rgba(239, 68, 68, 0.14);
          border-color: rgba(239, 68, 68, 0.38);
          color: #fecaca;
        }
        :host(.light) .ext-decision-chip {
          background: #f3f4f6;
          border-color: #d1d5db;
          color: #374151;
        }
        :host(.light) .ext-decision-chip[data-kind="uncertain"] {
          background: rgba(245, 158, 11, 0.12);
          border-color: rgba(245, 158, 11, 0.4);
          color: #92400e;
        }
        :host(.light) .ext-decision-chip[data-kind="error-warn"] {
          background: rgba(220, 38, 38, 0.1);
          border-color: rgba(220, 38, 38, 0.35);
          color: #991b1b;
        }
        .btn-inline-override {
          min-height: 28px;
          padding: 3px 9px;
          border-radius: 6px;
          border: 1px solid rgba(59, 130, 246, 0.45);
          background: rgba(59, 130, 246, 0.16);
          color: #93c5fd;
          font-family: inherit;
          font-size: 11px;
          font-weight: 600;
          cursor: pointer;
          white-space: nowrap;
        }
        .btn-inline-override[hidden] {
          display: none;
        }
        :host(.light) .btn-inline-override {
          background: #eff6ff;
          color: #1d4ed8;
          border-color: #93c5fd;
        }
      </style>
      <div class="split-wrap">
        <div class="split-save" data-state="idle">
          <button type="button" class="split-main" title="Save video to Cloud via local server">
            <svg viewBox="0 0 24 24" aria-hidden="true">
              <path d="M19.35 10.04A7.49 7.49 0 0 0 12 4C9.11 4 6.6 5.64 5.35 8.04A5.994 5.994 0 0 0 0 14c0 3.31 2.69 6 6 6h13c2.76 0 5-2.24 5-5 0-2.64-2.05-4.78-4.65-4.96zM17 13l-5 5-5-5h3V9h4v4h3z"/>
            </svg>
            <span class="label">Save to Cloud</span>
            <span class="mode-tag">Tự động</span>
          </button>
          <button type="button" class="split-caret" aria-label="Chọn chế độ gắn phụ đề" aria-expanded="false" aria-haspopup="menu">▾</button>
          <span class="progress"></span>
        </div>
        <div class="save-menu" role="menu" aria-label="Chế độ gắn phụ đề">
          <div class="menu-section menu-mode-section">
            <div class="menu-head">
              <span>Phụ đề khi lưu MP4</span>
              <span>Bấm là lưu ngay ⚡</span>
            </div>
            <div class="menu-cache-banner" hidden>⚡ Đã có sẵn bản dịch AI CC — gắn thẳng vào MP4 (0s)</div>
            <div class="mode-opt-row selected" data-mode-row="auto">
              <button type="button" class="mode-opt" data-mode="auto" role="menuitemradio" aria-checked="true">
                <div class="mode-opt-title">${MODE_META.auto.icon} ${MODE_META.auto.actionLabel || MODE_META.auto.label}</div>
                <div class="mode-opt-desc">${MODE_META.auto.desc}</div>
              </button>
              <div class="mode-opt-side">
                <span class="badge-default">Mặc định ✓</span>
                <button type="button" class="btn-pin-default" data-set-default="auto" hidden>Đặt mặc định</button>
              </div>
            </div>
            <div class="mode-opt-row" data-mode-row="always">
              <button type="button" class="mode-opt" data-mode="always" role="menuitemradio" aria-checked="false">
                <div class="mode-opt-title">${MODE_META.always.icon} ${MODE_META.always.actionLabel || MODE_META.always.label}</div>
                <div class="mode-opt-desc">${MODE_META.always.desc}</div>
              </button>
              <div class="mode-opt-side">
                <span class="badge-default" hidden>Mặc định ✓</span>
                <button type="button" class="btn-pin-default" data-set-default="always">Đặt mặc định</button>
              </div>
            </div>
            <div class="mode-opt-row" data-mode-row="skip">
              <button type="button" class="mode-opt" data-mode="skip" role="menuitemradio" aria-checked="false">
                <div class="mode-opt-title">${MODE_META.skip.icon} ${MODE_META.skip.actionLabel || MODE_META.skip.label}</div>
                <div class="mode-opt-desc">${MODE_META.skip.desc}</div>
              </button>
              <div class="mode-opt-side">
                <span class="badge-default" hidden>Mặc định ✓</span>
                <button type="button" class="btn-pin-default" data-set-default="skip">Đặt mặc định</button>
              </div>
            </div>
            <div class="menu-foot-note">Chọn dòng = lưu ngay video này · Bấm "Đặt mặc định" để nhớ cho các video sau.</div>
          </div>
          <div class="menu-section menu-done-section" hidden>
            <button type="button" class="menu-item" data-act="play" role="menuitem">▶ Play from Cloud</button>
            <button type="button" class="menu-item" data-act="attach-anyway" role="menuitem" hidden>↻ Gắn sub anyway</button>
            <button type="button" class="menu-item" data-act="resave" role="menuitem">↻ Re-save / Update</button>
            <div class="menu-sep"></div>
            <button type="button" class="menu-item danger" data-act="remove" role="menuitem">🗑 Remove from Cloud</button>
          </div>
        </div>
      </div>
      <div class="ext-decision-chip" data-kind="skipped">
        <span class="chip-text"></span>
        <button type="button" class="btn-inline-override" hidden>Gắn sub anyway</button>
      </div>
    `;

    splitEl = shadow.querySelector('.split-save');
    buttonEl = shadow.querySelector('.split-main');
    caretEl = shadow.querySelector('.split-caret');
    labelEl = shadow.querySelector('.label');
    modeTagEl = shadow.querySelector('.mode-tag');
    progressEl = shadow.querySelector('.progress');
    saveMenuEl = shadow.querySelector('.save-menu');
    menuModeSectionEl = shadow.querySelector('.menu-mode-section');
    menuDoneSectionEl = shadow.querySelector('.menu-done-section');
    menuCacheBannerEl = shadow.querySelector('.menu-cache-banner');
    menuAttachAnywayEl = shadow.querySelector('[data-act="attach-anyway"]');
    chipEl = shadow.querySelector('.ext-decision-chip');
    chipTextEl = shadow.querySelector('.chip-text');
    chipBtnEl = shadow.querySelector('.btn-inline-override');

    syncTheme();

    buttonEl.addEventListener('click', (e) => {
      e.stopPropagation();
      onButtonClick();
    });
    caretEl.addEventListener('click', (e) => {
      e.stopPropagation();
      if (saveMenuEl.classList.contains('open')) {
        closeSaveMenu(false);
      } else {
        openSaveMenu(false);
      }
    });
    chipBtnEl.addEventListener('click', (e) => {
      e.stopPropagation();
      triggerAttachSubAnyway();
    });
    saveMenuEl.addEventListener('click', async (e) => {
      e.stopPropagation();
      const pinBtn = e.target.closest('[data-set-default]');
      if (pinBtn) {
        const nextDefault = pinBtn.dataset.setDefault;
        if (!nextDefault) return;
        pinBtn.disabled = true;
        try {
          await sendBg('SAVE_CONFIG', { payload: { subtitleMode: nextDefault } });
          modeCtrl.setDefaultMode(nextDefault);
          modeCtrl.resetOverride();
          renderModeMenuOptions();
          renderJobState(currentJob);
        } catch {
          // Server offline — keep current default
        } finally {
          pinBtn.disabled = false;
        }
        return;
      }
      const modeOpt = e.target.closest('.mode-opt');
      if (modeOpt) {
        const chosenMode = modeOpt.dataset.mode;
        const videoId = getVideoId();
        if (videoId && chosenMode) {
          await triggerSaveVideo(videoId, chosenMode);
        }
        return;
      }
      const item = e.target.closest('.menu-item');
      if (item) onSaveMenuAction(item.dataset.act);
    });

    shadow.addEventListener('keydown', (e) => {
      e.stopPropagation();
      const target = e.target;
      const inButton = target === buttonEl || target === caretEl;
      const menuOpen = saveMenuEl?.classList.contains('open');

      if (e.key === 'Escape' && menuOpen) {
        e.preventDefault();
        closeSaveMenu(true);
        return;
      }
      if (inButton && e.key === 'ArrowDown') {
        e.preventDefault();
        openSaveMenu(true);
        return;
      }
      if (menuOpen && (e.key === 'ArrowDown' || e.key === 'ArrowUp' || e.key === 'Home' || e.key === 'End')) {
        const items = getVisibleMenuItems();
        if (!items.length) return;
        e.preventDefault();
        const curIdx = items.indexOf(shadow.activeElement);
        let nextIdx = 0;
        if (e.key === 'ArrowDown') nextIdx = curIdx >= 0 ? (curIdx + 1) % items.length : 0;
        else if (e.key === 'ArrowUp') nextIdx = curIdx >= 0 ? (curIdx - 1 + items.length) % items.length : items.length - 1;
        else if (e.key === 'Home') nextIdx = 0;
        else if (e.key === 'End') nextIdx = items.length - 1;
        items[nextIdx]?.focus();
      }
    });

    return host;
  }

  function ensurePlayerBarControls() {
    const rightControls = document.querySelector('#movie_player .ytp-right-controls');
    if (!rightControls) return;
    const existing = document.getElementById(PLAYER_BAR_HOST_ID);
    if (existing && existing.parentElement === rightControls) return;
    if (existing) existing.remove();

    const host = document.createElement('div');
    host.id = PLAYER_BAR_HOST_ID;
    Object.assign(host.style, {
      display: 'inline-flex',
      alignItems: 'center',
      height: '100%',
      marginRight: '8px',
      verticalAlign: 'middle',
      flexShrink: '0',
    });

    const shadow = host.attachShadow({ mode: 'open' });
    shadow.innerHTML = `
      <style>
        .bar-group {
          display: inline-flex;
          align-items: center;
          gap: 4px;
          padding: 3px;
          border-radius: 999px;
          background: rgba(18, 22, 30, 0.72);
          border: 1px solid rgba(255, 255, 255, 0.16);
          backdrop-filter: blur(8px);
          transition: opacity 0.18s ease;
        }
        .bar-group[data-same-lang="true"] {
          opacity: 0.45;
        }
        .bar-group[data-same-lang="true"]:hover,
        .bar-group[data-same-lang="true"]:focus-within {
          opacity: 1;
        }
        button {
          height: 26px;
          padding: 0 10px;
          border-radius: 999px;
          border: none;
          background: transparent;
          color: #e2e8f0;
          font-family: "Roboto", "Arial", sans-serif;
          font-size: 11.5px;
          font-weight: 600;
          display: inline-flex;
          align-items: center;
          gap: 5px;
          cursor: pointer;
          white-space: nowrap;
          transition: background 0.15s ease, color 0.15s ease;
        }
        button:hover {
          background: rgba(255, 255, 255, 0.14);
        }
        button[data-state="active"] {
          background: rgba(168, 85, 247, 0.34);
          color: #f3e8ff;
        }
        button[data-state="translated"] {
          background: rgba(59, 130, 246, 0.34);
          color: #dbeafe;
        }
        button[data-state="done"] {
          background: rgba(34, 197, 94, 0.3);
          color: #dcfce7;
        }
        button[data-state="working"] {
          background: rgba(59, 130, 246, 0.3);
          color: #dbeafe;
        }
        button[data-state="error"] {
          background: rgba(239, 68, 68, 0.3);
          color: #fecaca;
        }
        .dot {
          width: 6px;
          height: 6px;
          border-radius: 50%;
          background: currentColor;
          opacity: 0.85;
        }
      </style>
      <div class="bar-group">
        <button type="button" class="sub-btn" data-state="idle" title="Toggle AI Subtitles (Option/Alt + C)">
          <span class="dot"></span><span class="txt">AI CC: OFF</span>
        </button>
        <button type="button" class="dub-btn" data-state="idle" title="Toggle AI Voice Dubbing (Option/Alt + D)">
          <span class="dot"></span><span class="txt">Dub: OFF</span>
        </button>
      </div>
    `;

    barGroupEl = shadow.querySelector('.bar-group');
    subBtnEl = shadow.querySelector('.sub-btn');
    dubBtnEl = shadow.querySelector('.dub-btn');
    subBtnEl.addEventListener('click', (e) => {
      e.stopPropagation();
      onSubClick();
    });
    dubBtnEl.addEventListener('click', (e) => {
      e.stopPropagation();
      onDubClick();
    });

    rightControls.insertBefore(host, rightControls.firstChild);
    updateSubButtons();
  }

  function renderDecisionChip(job) {
    if (!chipEl || !chipTextEl || !chipBtnEl) return;
    const info = SUBTITLE_API.getDecisionChipInfo ? SUBTITLE_API.getDecisionChipInfo(job) : null;
    if (!info) {
      chipEl.classList.remove('visible');
      chipBtnEl.hidden = true;
      return;
    }
    chipEl.dataset.kind = info.kind;
    chipTextEl.textContent = info.message;
    chipBtnEl.hidden = !info.showAttachAnyway;
    chipBtnEl.disabled = false;
    chipBtnEl.textContent = info.buttonText || 'Gắn sub anyway';
    chipEl.classList.add('visible');
  }

  function renderJobState(job) {
    if (!splitEl || !buttonEl || !labelEl || !progressEl) return;
    const activeMode = modeCtrl.getActiveMode();
    const activeModeLabel = MODE_META[activeMode]?.label || 'Tự động';

    if (!job) {
      splitEl.dataset.state = 'idle';
      buttonEl.title = `Save video to Cloud (${activeModeLabel})`;
      labelEl.textContent = 'Save to Cloud';
      if (modeTagEl) {
        modeTagEl.textContent = activeModeLabel;
        modeTagEl.hidden = false;
      }
      progressEl.style.width = '0%';
      renderDecisionChip(null);
      return;
    }

    if (ACTIVE_STATUSES.has(job.status)) {
      splitEl.dataset.state = 'active';
      buttonEl.title = `${job.stageText || 'Đang xử lý...'} (Click to cancel)`;
      if (job.status === 'queued') {
        labelEl.textContent = 'Queued...';
        progressEl.style.width = '8%';
      } else if (job.stageCode === 'checking_sub_lang') {
        labelEl.textContent = `Kiểm tra sub… ${job.progress || 0}%`;
        progressEl.style.width = `${Math.max(5, job.progress || 0)}%`;
      } else if (job.status === 'downloading') {
        labelEl.textContent = `Downloading ${job.progress || 0}%`;
        progressEl.style.width = `${Math.max(5, job.progress || 0)}%`;
      } else {
        labelEl.textContent = `Uploading ${job.progress || 0}%`;
        progressEl.style.width = `${Math.max(5, job.progress || 0)}%`;
      }
      if (modeTagEl) {
        const jobMode = job.subtitleMode ? MODE_META[job.subtitleMode]?.label : activeModeLabel;
        modeTagEl.textContent = jobMode || activeModeLabel;
        modeTagEl.hidden = false;
      }
      renderDecisionChip(null);
      return;
    }

    if (job.status === 'done') {
      splitEl.dataset.state = 'done';
      buttonEl.title = `Saved to ${job.remote || 'Cloud'} (Click for options)`;
      labelEl.textContent = 'Saved ✓';
      const chipInfo = SUBTITLE_API.getDecisionChipInfo ? SUBTITLE_API.getDecisionChipInfo(job) : null;
      if (modeTagEl) {
        if (chipInfo?.tagText) {
          modeTagEl.textContent = chipInfo.tagText;
          modeTagEl.hidden = false;
        } else {
          modeTagEl.hidden = true;
        }
      }
      progressEl.style.width = '100%';
      renderDecisionChip(job);
      return;
    }

    if (job.status === 'error') {
      splitEl.dataset.state = 'error';
      buttonEl.title = job.error || 'Failed to save video';
      labelEl.textContent = 'Failed — Retry';
      if (modeTagEl) {
        modeTagEl.textContent = 'Thử lại';
        modeTagEl.hidden = false;
      }
      progressEl.style.width = '0%';
      renderDecisionChip(null);
      return;
    }

    splitEl.dataset.state = 'idle';
    labelEl.textContent = 'Save to Cloud';
    if (modeTagEl) {
      modeTagEl.textContent = activeModeLabel;
      modeTagEl.hidden = false;
    }
    progressEl.style.width = '0%';
    renderDecisionChip(null);
  }

  function stopPolling() {
    if (pollTimer) {
      clearTimeout(pollTimer);
      pollTimer = null;
    }
  }

  function startPolling(jobId) {
    stopPolling();
    let delay = 1200;
    const poll = async () => {
      const timer = pollTimer;
      try {
        const { job } = await sendBg('GET_JOB', { id: jobId });
        if (pollTimer !== timer) return;
        currentJob = job;
        renderJobState(job);
        if (!job || !ACTIVE_STATUSES.has(job.status)) {
          stopPolling();
          return;
        }
        delay = 1200;
      } catch {
        if (pollTimer !== timer) return;
        delay = Math.min(delay * 2, 30000);
      }
      pollTimer = setTimeout(poll, delay);
    };
    pollTimer = setTimeout(poll, delay);
  }

  async function triggerSaveVideo(videoId, explicitMode = null) {
    try {
      closeSaveMenu();
      renderJobState({ status: 'queued', progress: 0, stageText: 'Sending...' });
      const basePayload = {
        url: getCleanVideoUrl(videoId),
        videoId,
        title: getVideoTitle(),
        channelName: getChannelName(),
        channelId: getChannelId(),
        timestamp: getCurrentTimestamp(),
      };
      const payload = explicitMode
        ? { ...basePayload, subtitleMode: explicitMode }
        : modeCtrl.consumeForSave(basePayload);
      const { job } = await sendBg('SAVE_VIDEO', { payload });
      currentJob = job;
      renderJobState(job);
      if (ACTIVE_STATUSES.has(job.status)) {
        startPolling(job.id);
      }
    } catch (err) {
      currentJob = null;
      renderJobState({
        status: 'error',
        error: `Local server offline or error: ${err.message}`,
      });
    }
  }

  async function triggerAttachSubAnyway() {
    const videoId = getVideoId();
    if (!videoId) return;
    closeSaveMenu();
    if (chipBtnEl) {
      chipBtnEl.disabled = true;
      chipBtnEl.textContent = 'Đang gửi...';
    }
    try {
      let job;
      if (currentJob?.id) {
        const res = await sendBg('RETRY_JOB', {
          id: currentJob.id,
          payload: { subtitleMode: 'always' },
        });
        job = res.job;
      } else {
        const res = await sendBg('SAVE_VIDEO', {
          payload: {
            url: getCleanVideoUrl(videoId),
            videoId,
            title: getVideoTitle(),
            channelName: getChannelName(),
            channelId: getChannelId(),
            timestamp: getCurrentTimestamp(),
            subtitleMode: 'always',
          },
        });
        job = res.job;
      }
      currentJob = job;
      renderJobState(job);
      if (ACTIVE_STATUSES.has(job.status)) {
        startPolling(job.id);
      }
    } catch (err) {
      renderJobState({
        status: 'error',
        error: `Local server offline or error: ${err.message}`,
      });
    }
  }

  async function onSaveMenuAction(act) {
    const videoId = getVideoId();
    if (!videoId) return;
    if (act === 'play') {
      closeSaveMenu();
      maybeMountCloudPlayer(true);
    } else if (act === 'attach-anyway') {
      await triggerAttachSubAnyway();
    } else if (act === 'resave') {
      closeSaveMenu();
      await triggerSaveVideo(videoId);
    } else if (act === 'remove') {
      const remBtn = saveMenuEl?.querySelector('[data-act="remove"]');
      if (!removeConfirmArmed) {
        removeConfirmArmed = true;
        if (remBtn) remBtn.textContent = '⚠️ Click again to confirm';
        return;
      }
      closeSaveMenu();
      try {
        renderJobState({ status: 'queued', progress: 0, stageText: 'Removing...' });
        await sendBg('DELETE_SAVED', { videoId });
        currentJob = null;
        isSavedInCloud = false;
        renderJobState(null);
      } catch (err) {
        renderJobState({ status: 'error', error: err.message });
      }
    }
  }

  async function onButtonClick() {
    const videoId = getVideoId();
    if (!videoId) return;

    if (currentJob && ACTIVE_STATUSES.has(currentJob.status)) {
      try {
        const { job } = await sendBg('CANCEL_JOB', { id: currentJob.id });
        currentJob = job;
        stopPolling();
        renderJobState(null);
      } catch (err) {
        renderJobState({ status: 'error', error: err.message });
      }
      return;
    }

    if (currentJob?.status === 'done' || isSavedInCloud) {
      if (saveMenuEl) {
        const willOpen = !saveMenuEl.classList.contains('open');
        closeSaveMenu();
        if (willOpen) openSaveMenu(false);
      }
      return;
    }

    await triggerSaveVideo(videoId);
  }

  document.addEventListener('click', () => {
    closeSaveMenu(false);
  });

  function findActionContainer() {
    return (
      document.querySelector('ytd-watch-metadata #top-level-buttons-computed') ||
      document.querySelector('#actions-inner #top-level-buttons-computed') ||
      document.querySelector('ytd-watch-metadata #actions #menu')
    );
  }

  function removeCloudPlayer() {
    const existing = document.getElementById(PLAYER_FRAME_ID);
    if (existing) existing.remove();
  }

  let lastRenderedSignKey = '';

  function removeSubOverlay() {
    const el = document.getElementById(SUB_OVERLAY_ID);
    if (el) el.remove();
    const signEl = document.getElementById(SIGN_OVERLAY_ID);
    if (signEl) signEl.remove();
    lastRenderedSignKey = '';
    if (syncRaf) {
      cancelAnimationFrame(syncRaf);
      syncRaf = null;
    }
    const video = document.querySelector('video.html5-main-video') || document.querySelector('video');
    dubEnabled = false;
    stopDubbingSpeech(video, true);
    ttsAudioCache.clear();
    preparedUpToIdx = -1;
    updateSubButtons();
  }

  let translateInFlight = null;
  let activeTranslatePct = null;
  let activeTranslateStage = '';

  function langKeyJs(lang) {
    const base = String(lang || '').trim().toLowerCase().split(/[-_]/)[0];
    const map = {
      vietnamese: 'vie', vi: 'vie', vie: 'vie', 'tiếng việt': 'vie', 'tieng viet': 'vie',
      english: 'eng', en: 'eng', eng: 'eng',
      chinese: 'zho', 'simplified chinese': 'zho', 'traditional chinese': 'zho', zh: 'zho', zho: 'zho', chi: 'zho',
      japanese: 'jpn', ja: 'jpn', jpn: 'jpn',
      korean: 'kor', ko: 'kor', kor: 'kor',
      french: 'fra', fr: 'fra', fra: 'fra', fre: 'fra',
      spanish: 'spa', es: 'spa', spa: 'spa',
      german: 'deu', de: 'deu', deu: 'deu', ger: 'deu',
      thai: 'tha', th: 'tha', tha: 'tha',
      indonesian: 'ind', id: 'ind', ind: 'ind',
      russian: 'rus', ru: 'rus', rus: 'rus',
      portuguese: 'por', pt: 'por', por: 'por',
    };
    return map[base] || null;
  }

  function languagesMatchJs(a, b) {
    const ka = langKeyJs(a);
    return Boolean(ka && ka === langKeyJs(b));
  }

  function detectYouTubePageSameLang(videoId, targetLang) {
    if (!videoId) return false;
    if (confirmedSameLangVideoId === videoId || currentJob?.subtitleDecision === 'skipped_same_lang') {
      return true;
    }
    try {
      const scripts = document.scripts;
      for (let i = 0; i < scripts.length; i += 1) {
        const txt = scripts[i]?.textContent;
        if (!txt || !txt.includes(`"videoId":"${videoId}"`)) continue;
        const audioMatch = txt.match(/"defaultAudioLanguage":"([^"]+)"/);
        if (audioMatch && languagesMatchJs(audioMatch[1], targetLang)) {
          return true;
        }
        const asrMatch = txt.match(/"vssId":"a\.([a-zA-Z_-]+)"/);
        if (asrMatch && languagesMatchJs(asrMatch[1], targetLang)) {
          return true;
        }
      }
    } catch {
      // Ignore DOM script inspection errors
    }
    return false;
  }

  function dismissPlayerSameLangNotice() {
    if (sameLangNoticeTimer) {
      clearTimeout(sameLangNoticeTimer);
      sameLangNoticeTimer = null;
    }
    const old = document.getElementById('ytcs-same-lang-notice');
    if (old) old.remove();
  }

  function showPlayerSameLangNotice(message, videoId) {
    dismissPlayerSameLangNotice();
    const player = document.querySelector('#movie_player') || document.querySelector('#player');
    if (!player) return;

    const notice = document.createElement('div');
    notice.id = 'ytcs-same-lang-notice';
    Object.assign(notice.style, {
      position: 'absolute',
      right: '14px',
      bottom: '56px',
      zIndex: '65',
      display: 'inline-flex',
      alignItems: 'center',
      gap: '8px',
      padding: '7px 11px',
      borderRadius: '10px',
      background: 'rgba(15, 23, 42, 0.92)',
      border: '1px solid rgba(52, 211, 153, 0.38)',
      color: '#e2e8f0',
      fontFamily: '"Roboto", "Arial", sans-serif',
      fontSize: '12px',
      boxShadow: '0 8px 24px rgba(0, 0, 0, 0.45)',
      backdropFilter: 'blur(8px)',
    });
    notice.innerHTML = `
      <span style="color:#4ade80;font-weight:700;">✓</span>
      <span>${escapeHtmlSafe(message)}</span>
      <button type="button" class="ytcs-force-extract" style="border:1px solid rgba(96,165,250,0.45);background:rgba(59,130,246,0.2);color:#93c5fd;border-radius:6px;padding:3px 8px;font-size:11px;font-weight:600;cursor:pointer;">Vẫn trích chữ</button>
    `;
    const forceBtn = notice.querySelector('.ytcs-force-extract');
    forceBtn?.addEventListener('click', async (e) => {
      e.stopPropagation();
      dismissPlayerSameLangNotice();
      if (getVideoId() !== videoId) return;
      confirmedSameLangVideoId = null;
      subCycleStartMode = subStyle.defaultMode || 'bilingual';
      subMode = subCycleStartMode;
      updateSubButtons();
      if (!syncRaf) syncRaf = requestAnimationFrame(tickSubtitles);
      try {
        await ensureTranslatedBundle({ allowAutoSkip: false });
        if (getVideoId() === videoId && subMode !== 'off' && !syncRaf) {
          syncRaf = requestAnimationFrame(tickSubtitles);
        }
      } catch (err) {
        if (getVideoId() === videoId && subBtnEl) {
          subMode = 'off';
          subCycleStartMode = null;
          subBtnEl.title = err.message;
          subBtnEl.dataset.state = 'error';
          const txtEl = subBtnEl.querySelector('.txt');
          if (txtEl) txtEl.textContent = 'AI CC: Error';
        }
      }
    });

    player.appendChild(notice);
    sameLangNoticeTimer = setTimeout(() => {
      dismissPlayerSameLangNotice();
    }, 4500);
  }

  function updateSubButtons() {
    const isSameLangHint =
      subMode === 'off' &&
      !dubEnabled &&
      activeTranslatePct === null &&
      detectYouTubePageSameLang(getVideoId(), currentTargetLang);
    if (barGroupEl) {
      barGroupEl.dataset.sameLang = isSameLangHint ? 'true' : 'false';
    }
    if (subBtnEl) {
      const pctSuffix = activeTranslatePct !== null ? ` (${activeTranslatePct}%)` : '';
      subBtnEl.dataset.state =
        subMode === 'bilingual'
          ? 'active'
          : subMode === 'translated'
            ? 'translated'
            : activeTranslatePct !== null
              ? 'active'
              : 'idle';
      const label =
        subMode === 'bilingual'
          ? 'AI CC: Bilingual'
          : subMode === 'translated'
            ? 'AI CC: Translated'
            : 'AI CC: OFF';
      const txt = subBtnEl.querySelector('.txt');
      if (txt) txt.textContent = label + pctSuffix;
      subBtnEl.title =
        activeTranslateStage ||
        (isSameLangHint
          ? 'Video có vẻ đã cùng ngôn ngữ đích (vẫn bấm được nếu cần kiểm tra)'
          : 'Toggle AI Subtitles (Option/Alt + C)');
    }
    if (dubBtnEl) {
      dubBtnEl.dataset.state = dubEnabled ? 'done' : 'idle';
      const txt = dubBtnEl.querySelector('.txt');
      if (txt) txt.textContent = dubEnabled ? 'Dub: ON' : 'Dub: OFF';
    }
  }

  function escapeHtmlSafe(str) {
    return String(str || '')
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;');
  }

  function computeRenderedVideoBox(video, player) {
    const pr = player.getBoundingClientRect();
    if (!video || !pr.width || !pr.height) {
      return { left: 0, top: 0, width: pr.width || 640, height: pr.height || 360, playerH: pr.height || 360 };
    }
    const vr = video.getBoundingClientRect();
    const vw = video.videoWidth || vr.width || pr.width;
    const vh = video.videoHeight || vr.height || pr.height;
    if (!vw || !vh || !vr.width || !vr.height) {
      return { left: 0, top: 0, width: pr.width, height: pr.height, playerH: pr.height };
    }
    const vidAspect = vw / vh;
    const boxAspect = vr.width / vr.height;
    let rw = vr.width;
    let rh = vr.height;
    if (boxAspect > vidAspect + 0.01) {
      rw = vr.height * vidAspect;
    } else if (boxAspect < vidAspect - 0.01) {
      rh = vr.width / vidAspect;
    }
    const left = (vr.left - pr.left) + (vr.width - rw) * 0.5;
    const top = (vr.top - pr.top) + (vr.height - rh) * 0.5;
    return { left, top, width: rw, height: rh, playerH: pr.height };
  }

  function ensureSignOverlay(video) {
    const player = document.querySelector('#movie_player') || document.querySelector('#player');
    if (!player) return null;
    let layer = document.getElementById(SIGN_OVERLAY_ID);
    if (!layer) {
      layer = document.createElement('div');
      layer.id = SIGN_OVERLAY_ID;
      Object.assign(layer.style, {
        position: 'absolute',
        zIndex: '59',
        pointerEvents: 'none',
        overflow: 'hidden',
      });
      player.appendChild(layer);
    }
    const vbox = computeRenderedVideoBox(video, player);
    layer.style.left = `${Math.round(vbox.left)}px`;
    layer.style.top = `${Math.round(vbox.top)}px`;
    layer.style.width = `${Math.round(vbox.width)}px`;
    layer.style.height = `${Math.round(vbox.height)}px`;
    return { layer, vbox };
  }

  function renderActiveSigns(video, nowMs) {
    if (subMode === 'off' || subStyle.showSigns === false || !subBundle?.signs?.length) {
      const existing = document.getElementById(SIGN_OVERLAY_ID);
      if (existing && existing.innerHTML !== '') {
        existing.innerHTML = '';
        lastRenderedSignKey = '';
      }
      return;
    }
    const active = subBundle.signs.filter(
      (s) => s.translated && nowMs >= s.startMs && nowMs <= s.endMs,
    );
    const wrapped = ensureSignOverlay(video);
    if (!wrapped) return;
    const { layer, vbox } = wrapped;
    const stateKey = `${Math.round(vbox.height)}|${active.map((s) => `${s.startMs}:${s.translated}`).join('||')}`;
    if (stateKey === lastRenderedSignKey) return;
    lastRenderedSignKey = stateKey;

    if (!active.length) {
      layer.innerHTML = '';
      return;
    }

    layer.innerHTML = active
      .map((s) => {
        const fg = s.fgHex || '#FFFFFF';
        const bgAlpha = s.solidPlate ? 0.94 : 0.80;
        const bg = hexToRgba(s.bgHex || '#111827', bgAlpha);
        const fontFam =
          s.fontStyle === 'serif'
            ? "Georgia, 'Noto Serif', 'Times New Roman', serif"
            : "-apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif";
        const isVert = s.hPct > s.wPct * 1.75;
        const pxH = Math.max(18, (s.hPct / 100) * vbox.height);
        const baseFontPx = Math.max(11, Math.min(24, Math.round(isVert ? pxH * 0.18 : pxH * 0.42)));

        const parts = String(s.translated).split(/\s*·\s*/);
        const innerLines =
          parts.length >= 2
            ? `<div style="font-weight:700;font-size:${baseFontPx}px;line-height:1.22;letter-spacing:0.02em;">${escapeHtmlSafe(parts[0])}</div><div style="font-weight:500;font-size:${Math.max(10, Math.round(baseFontPx * 0.82))}px;opacity:0.92;line-height:1.22;margin-top:2px;">${escapeHtmlSafe(parts.slice(1).join(' · '))}</div>`
            : `<div style="font-weight:700;font-size:${baseFontPx}px;line-height:1.25;">${escapeHtmlSafe(s.translated)}</div>`;

        if (isVert) {
          const cx = Math.min(92, Math.max(8, s.xPct + s.wPct * 0.5));
          const cy = Math.min(88, Math.max(8, s.yPct + s.hPct * 0.5));
          return `
            <div style="position:absolute;left:${s.xPct.toFixed(2)}%;top:${s.yPct.toFixed(2)}%;width:${s.wPct.toFixed(2)}%;height:${s.hPct.toFixed(2)}%;background:${bg};backdrop-filter:blur(9px);-webkit-backdrop-filter:blur(9px);border-radius:6px;"></div>
            <div style="position:absolute;left:${cx.toFixed(2)}%;top:${cy.toFixed(2)}%;transform:translate(-50%,-50%);background:${bg};color:${fg};font-family:${fontFam};padding:5px 10px;border-radius:6px;border:1px solid rgba(255,255,255,0.18);box-shadow:0 4px 14px rgba(0,0,0,0.4);text-align:center;max-width:46%;">${innerLines}</div>
          `;
        }

        const leftPct = Math.max(0.5, s.xPct - 0.6);
        const topPct = Math.max(0.5, s.yPct - 0.4);
        const minWPct = Math.min(96 - leftPct, s.wPct + 1.2);
        const minHPct = Math.min(92 - topPct, s.hPct + 0.8);
        return `<div style="position:absolute;left:${leftPct.toFixed(2)}%;top:${topPct.toFixed(2)}%;min-width:${minWPct.toFixed(2)}%;min-height:${minHPct.toFixed(2)}%;max-width:68%;background:${bg};backdrop-filter:blur(9px);-webkit-backdrop-filter:blur(9px);color:${fg};font-family:${fontFam};padding:4px 10px;border-radius:6px;border:1px solid rgba(255,255,255,0.16);box-shadow:0 3px 12px rgba(0,0,0,0.38);display:flex;flex-direction:column;justify-content:center;align-items:center;text-align:center;">${innerLines}</div>`;
      })
      .join('');
  }

  function ensureSubOverlay(video) {
    const player = document.querySelector('#movie_player') || document.querySelector('#player');
    if (!player) return null;
    if (window.getComputedStyle(player).position === 'static') {
      player.style.position = 'relative';
    }
    let overlay = document.getElementById(SUB_OVERLAY_ID);
    const applyOverlayPosition = () => {
      if (!overlay) return;
      const coverMode = subStyle.hardsubCover || 'blur';
      const hbox = subBundle?.hardsubBox;
      if (coverMode !== 'off' && hbox && video) {
        const vbox = computeRenderedVideoBox(video, player);
        const bottomGapPx = Math.max(0, vbox.playerH - (vbox.top + vbox.height));
        const targetBottomPx = bottomGapPx + (Number(hbox.bottomPct || 7) / 100) * vbox.height;
        const autohide = player.classList.contains('ytp-autohide');
        const finalBottom = autohide ? Math.max(8, targetBottomPx - 4) : Math.max(56, targetBottomPx);
        overlay.style.bottom = `${Math.round(finalBottom)}px`;
        return;
      }
      overlay.style.bottom = player.classList.contains('ytp-autohide') ? '22px' : '66px';
    };

    if (!overlay) {
      overlay = document.createElement('div');
      overlay.id = SUB_OVERLAY_ID;
      Object.assign(overlay.style, {
        position: 'absolute',
        left: '6%',
        right: '6%',
        bottom: player.classList.contains('ytp-autohide') ? '22px' : '66px',
        zIndex: '60',
        textAlign: 'center',
        pointerEvents: 'none',
        display: 'flex',
        flexDirection: 'column',
        alignItems: 'center',
        gap: '4px',
        transition: 'bottom 0.18s ease',
      });
      player.appendChild(overlay);
    }
    player._ytcsSyncOverlayPos = applyOverlayPosition;
    if (!player._ytcsAutohideObs) {
      player._ytcsAutohideObs = new MutationObserver(() => player._ytcsSyncOverlayPos?.());
      player._ytcsAutohideObs.observe(player, { attributes: true, attributeFilter: ['class'] });
    }
    applyOverlayPosition();
    return overlay;
  }

  let cachedVoices = [];
  let speakSeq = 0;
  let speakTimer = null;
  let dubAudioEl = null;
  const ttsAudioCache = new Map();

  function refreshVoices() {
    if (!window.speechSynthesis) return;
    const list = window.speechSynthesis.getVoices();
    if (list && list.length) cachedVoices = list;
  }
  if (window.speechSynthesis) {
    refreshVoices();
    window.speechSynthesis.addEventListener?.('voiceschanged', refreshVoices);
  }

  function langCodeForTarget(targetLang) {
    const map = {
      Vietnamese: 'vi-VN',
      English: 'en-US',
      Japanese: 'ja-JP',
      Korean: 'ko-KR',
      Chinese: 'zh-CN',
    };
    return map[targetLang] || 'vi-VN';
  }

  function pickVoiceForLang(langCode) {
    refreshVoices();
    if (!cachedVoices.length) return null;
    const target = langCode.toLowerCase();
    const base = target.split('-')[0];
    const matches = cachedVoices.filter((v) => {
      const vl = (v.lang || '').toLowerCase().replace('_', '-');
      return vl === target || vl.startsWith(`${base}-`) || vl === base;
    });
    if (!matches.length) return null;
    return (
      matches.find((v) => v.localService && /linh|enhanced|premium/i.test(v.name)) ||
      matches.find((v) => /linh/i.test(v.name)) ||
      matches.find((v) => /google/i.test(v.name)) ||
      matches[0]
    );
  }

  function restoreVideoVolume(video) {
    if (savedVolume !== null && video) {
      video.volume = savedVolume;
      savedVolume = null;
    }
  }

  function pauseDubbingSpeech(video) {
    if (speakTimer) {
      clearTimeout(speakTimer);
      speakTimer = null;
    }
    if (dubAudioEl && !dubAudioEl.paused) {
      try {
        dubAudioEl.pause();
      } catch {}
    }
    if (window.speechSynthesis?.speaking) {
      try {
        window.speechSynthesis.pause();
      } catch {}
    }
    restoreVideoVolume(video);
  }

  function resumeDubbingIfSameCue(video, curIdx) {
    if (!dubEnabled || !video || video.paused) return false;
    if (curIdx >= 0 && curIdx === lastSpokenCueIdx) {
      if (dubAudioEl && dubAudioEl.src && dubAudioEl.paused && !dubAudioEl.ended && dubAudioEl.currentTime > 0) {
        duckVideoVolume(video);
        dubAudioEl.play().catch(() => {});
        return true;
      }
      if (window.speechSynthesis?.paused) {
        duckVideoVolume(video);
        window.speechSynthesis.resume();
        return true;
      }
    }
    return false;
  }

  function stopDubbingSpeech(video, resetCue = false) {
    speakSeq += 1;
    if (resetCue) {
      lastSpokenCueIdx = -1;
      lastSpokenTextNorm = '';
      lastSpokenOrigNorm = '';
      lastSpokenCueEndMs = -1;
    }
    if (speakTimer) {
      clearTimeout(speakTimer);
      speakTimer = null;
    }
    if (dubAudioEl) {
      try {
        dubAudioEl.onended = null;
        dubAudioEl.onerror = null;
        dubAudioEl.pause();
        dubAudioEl.removeAttribute('src');
        dubAudioEl.load();
      } catch {}
    }
    if (window.speechSynthesis) {
      try {
        window.speechSynthesis.pause();
        window.speechSynthesis.cancel();
      } catch {}
    }
    restoreVideoVolume(video);
  }

  function bindVideoDubEvents(video) {
    if (!video || video._ytcsDubBound) return;
    video._ytcsDubBound = true;
    video.addEventListener('pause', () => {
      if (dubEnabled) pauseDubbingSpeech(video);
    });
    video.addEventListener('play', () => {
      if (!dubEnabled || !subBundle?.cues?.length) return;
      const nowMs = video.currentTime * 1000;
      const curIdx = subBundle.cues.findIndex((c) => nowMs >= c.startMs && nowMs <= c.endMs);
      resumeDubbingIfSameCue(video, curIdx);
    });
    video.addEventListener('seeking', () => {
      preparedFromIdx = -1;
      preparedUpToIdx = -1;
      lastPrefetchedIdx = -1;
      if (dubEnabled) stopDubbingSpeech(video, true);
    });
    video.addEventListener('ended', () => {
      if (dubEnabled) stopDubbingSpeech(video, true);
    });
  }

  function computeDubRate(text, cue, video) {
    const playbackRate = Math.max(0.5, Number(video?.playbackRate) || 1);
    const cueMs = Math.max(400, (cue.endMs || 0) - (cue.startMs || 0));
    const availableSec = cueMs / 1000 / playbackRate;
    const clean = text.trim();
    const words = clean ? clean.split(/\s+/).length : 1;
    const estNaturalSec = Math.max(words / 2.7, clean.length / 14);
    const fitRate = estNaturalSec / Math.max(0.35, availableSec * 0.92);
    const userSpeed = Math.max(0.7, Math.min(2.0, Number(subStyle.dubSpeed) || 1.0));
    const baseRate = userSpeed * playbackRate;
    return Math.min(3.5, Math.max(baseRate, fitRate));
  }

  function hasSpeakableText(text) {
    return Boolean(text && /[\p{L}\p{N}]/u.test(text));
  }

  const speakerVoiceMap = new Map();
  let speakerCountCache = null;

  function getEffectiveSpeakerCode(rawSpeaker) {
    let sp = String(rawSpeaker || '');
    if (!sp) return '';
    const overrides = subBundle?.speakerOverrides || {};
    const ov = overrides[sp];
    if (ov && ov.startsWith('merge:')) {
      return ov.slice('merge:'.length);
    }
    if (!ov && subStyle.autoMergeSmallClusters && subBundle?.cues?.length) {
      if (!speakerCountCache || speakerCountCache.cuesRef !== subBundle.cues) {
        const counts = new Map();
        for (const c of subBundle.cues) {
          if (c?.speaker) counts.set(c.speaker, (counts.get(c.speaker) || 0) + 1);
        }
        const sorted = [...counts.entries()].sort((a, b) => b[1] - a[1]);
        speakerCountCache = {
          cuesRef: subBundle.cues,
          counts,
          leadMale: sorted.find(([k]) => k.startsWith('M:'))?.[0] || '',
          leadFemale: sorted.find(([k]) => k.startsWith('F:'))?.[0] || '',
        };
      }
      const cnt = speakerCountCache.counts.get(sp) || 0;
      if (cnt > 0 && cnt < 25) {
        const lead = sp.startsWith('M:') ? speakerCountCache.leadMale : speakerCountCache.leadFemale;
        if (lead && lead !== sp) return lead;
      }
    }
    return sp;
  }

  function resolveCueVoice(cue) {
    const base = subStyle.dubVoice || 'vi-VN-HoaiMyNeural';
    if (base === 'browser' || !subStyle.multiVoice || !cue?.speaker) return base;
    const sp = getEffectiveSpeakerCode(cue.speaker);
    const directOv = subBundle?.speakerOverrides?.[sp];
    if (directOv && !directOv.startsWith('merge:')) {
      return directOv;
    }
    const isVieneu = base.startsWith('vieneu:');
    if (!isVieneu) {
      if (sp.startsWith('F:')) return 'vi-VN-HoaiMyNeural';
      if (sp.startsWith('M:')) return 'vi-VN-NamMinhNeural';
      return base;
    }
    const cacheKey = `${subStyle.dubFemaleVoice || ''}|${subStyle.dubMaleVoice || ''}|${sp}`;
    if (speakerVoiceMap.has(cacheKey)) return speakerVoiceMap.get(cacheKey);
    if (sp.startsWith('F:')) {
      const fPool = [
        subStyle.dubFemaleVoice || 'vieneu:Ngọc Huyền',
        'vieneu:Thùy Dung',
        'vieneu:Trúc Ly',
        'vieneu:Ngọc Trân',
      ].filter((v, idx, a) => v && a.indexOf(v) === idx);
      const count = [...speakerVoiceMap.keys()].filter((k) => k.includes('|F:')).length;
      const chosen = fPool[count % fPool.length];
      speakerVoiceMap.set(cacheKey, chosen);
      return chosen;
    }
    if (sp.startsWith('M:')) {
      const mPool = [
        subStyle.dubMaleVoice || 'vieneu:Hải Đăng',
        'vieneu:Thiện Minh',
        'vieneu:Quang Sơn',
        'vieneu:Thái Sơn',
      ].filter((v, idx, a) => v && a.indexOf(v) === idx);
      const count = [...speakerVoiceMap.keys()].filter((k) => k.includes('|M:')).length;
      const chosen = mPool[count % mPool.length];
      speakerVoiceMap.set(cacheKey, chosen);
      return chosen;
    }
    return base;
  }

  function preloadAudioMeta(audioUrl) {
    return new Promise((resolve) => {
      const a = new Audio();
      let done = false;
      const finish = () => {
        if (done) return;
        done = true;
        resolve({
          audioUrl,
          duration: Number.isFinite(a.duration) && a.duration > 0 ? a.duration : 0,
        });
      };
      a.addEventListener('loadedmetadata', finish, { once: true });
      a.addEventListener('error', finish, { once: true });
      a.preload = 'metadata';
      a.src = audioUrl;
      setTimeout(finish, 180);
    });
  }

  function fetchEdgeTtsAudio(text, voice, rateStr) {
    const key = `${voice}|${rateStr}|${text}`;
    if (ttsAudioCache.has(key)) return ttsAudioCache.get(key);
    const runFetch = async () => {
      try {
        const res = await sendBg('SYNTH_TTS', { text, voice, rate: rateStr });
        if (!res?.audioUrl) throw new Error('Empty Edge TTS audio');
        return await preloadAudioMeta(res.audioUrl);
      } catch (firstErr) {
        await new Promise((r) => setTimeout(r, 150));
        const res2 = await sendBg('SYNTH_TTS', { text, voice, rate: rateStr });
        if (!res2?.audioUrl) throw firstErr;
        return await preloadAudioMeta(res2.audioUrl);
      }
    };
    const promise = runFetch();
    ttsAudioCache.set(key, promise);
    promise.catch(() => ttsAudioCache.delete(key));
    return promise;
  }

  function pruneRamCacheWindow(currentIdx, voice, rateStr) {
    if (!subBundle?.cues?.length || currentIdx < 0) return;
    const minKeep = Math.max(0, currentIdx - 5);
    const maxKeep = Math.min(subBundle.cues.length - 1, currentIdx + 25);
    const keepKeys = new Set();
    for (let i = minKeep; i <= maxKeep; i += 1) {
      const cue = subBundle.cues[i];
      const t = cue?.translated?.trim();
      if (t) {
        const cueVoice = resolveCueVoice(cue) || voice;
        keepKeys.add(`${cueVoice}|${rateStr}|${t}`);
      }
    }
    for (const key of ttsAudioCache.keys()) {
      if (!keepKeys.has(key)) {
        ttsAudioCache.delete(key);
      }
    }
  }

  let preparedFromIdx = -1;
  let preparedUpToIdx = -1;
  let prepareBatchInFlight = false;
  async function prepareBatchAhead(startIdx, count = 24) {
    const voice = subStyle.dubVoice || 'vi-VN-HoaiMyNeural';
    if (voice === 'browser' || !subBundle?.cues?.length) return;
    if (prepareBatchInFlight) return;
    if (preparedFromIdx >= 0 && startIdx >= preparedFromIdx && startIdx + 6 < preparedUpToIdx) return;

    const from = Math.max(0, startIdx);
    const to = Math.min(subBundle.cues.length, from + count);
    const byVoice = new Map();
    for (let i = from; i < to; i += 1) {
      const cue = subBundle.cues[i];
      const t = cue?.translated?.trim();
      if (!hasSpeakableText(t)) continue;
      const cueVoice = resolveCueVoice(cue) || voice;
      if (!byVoice.has(cueVoice)) byVoice.set(cueVoice, []);
      byVoice.get(cueVoice).push(t);
    }
    if (!byVoice.size) return;

    prepareBatchInFlight = true;
    try {
      await Promise.all(
        [...byVoice.entries()].map(([v, texts]) =>
          sendBg('PREPARE_TTS', { texts, voice: v, rate: '+15%' }).catch(() => {}),
        ),
      );
      preparedFromIdx = preparedFromIdx >= 0 && startIdx >= preparedFromIdx ? preparedFromIdx : from;
      preparedUpToIdx = Math.max(preparedUpToIdx, to);
    } finally {
      prepareBatchInFlight = false;
    }
  }

  let lastPrefetchedIdx = -1;
  async function prefetchNextCues(idx) {
    const voice = subStyle.dubVoice || 'vi-VN-HoaiMyNeural';
    if (voice === 'browser' || !subBundle?.cues?.length) return;
    if (idx === lastPrefetchedIdx) return;
    lastPrefetchedIdx = idx;
    pruneRamCacheWindow(idx, voice, '+15%');
    prepareBatchAhead(idx + 1, 12);
    const tasks = [];
    for (let offset = 1; offset <= 4; offset += 1) {
      const nextCue = subBundle.cues[idx + offset];
      const nextText = nextCue?.translated?.trim();
      if (hasSpeakableText(nextText)) {
        const cueVoice = resolveCueVoice(nextCue);
        tasks.push(fetchEdgeTtsAudio(nextText, cueVoice, '+15%').catch(() => {}));
      }
    }
    if (tasks.length) await Promise.all(tasks);
  }

  function duckVideoVolume(video) {
    if (!video) return;
    if (savedVolume === null) savedVolume = video.volume;
    video.volume = Math.min(savedVolume, Number(subStyle.dubVolume ?? 0.15));
  }

  function speakCueBrowser(text, cue, video, mySeq) {
    if (!window.speechSynthesis) return;
    if (window.speechSynthesis.speaking || window.speechSynthesis.pending) {
      window.speechSynthesis.cancel();
    }
    const langCode = langCodeForTarget(subBundle?.targetLang);
    const voice = pickVoiceForLang(langCode);
    const utter = new SpeechSynthesisUtterance(text);
    utter.lang = langCode;
    if (voice) utter.voice = voice;
    const rawRate = computeDubRate(text, cue, video);
    utter.rate = voice && !voice.localService ? Math.min(2.0, rawRate) : rawRate;

    const finish = () => {
      if (mySeq !== speakSeq) return;
      restoreVideoVolume(video);
    };
    utter.onend = finish;
    utter.onerror = finish;

    speakTimer = setTimeout(() => {
      speakTimer = null;
      if (mySeq !== speakSeq || !dubEnabled || video.paused) return;
      duckVideoVolume(video);
      window.speechSynthesis.speak(utter);
    }, 25);
  }

  async function speakCue(cue, video, idx) {
    if (!cue?.translated) return;
    const text = cue.translated.trim();
    if (!hasSpeakableText(text)) return;

    const mySeq = ++speakSeq;
    if (speakTimer) {
      clearTimeout(speakTimer);
      speakTimer = null;
    }
    if (dubAudioEl) {
      try {
        dubAudioEl.pause();
      } catch {}
    }

    const voice = resolveCueVoice(cue);
    if (voice === 'browser') {
      if (dubBtnEl) dubBtnEl.title = 'AI Voice Dubbing (Browser TTS)';
      speakCueBrowser(text, cue, video, mySeq);
      return;
    }

    if (dubBtnEl) dubBtnEl.title = `Edge AI Dubbing (${voice})`;
    prefetchNextCues(idx);

    try {
      const { audioUrl, duration } = await fetchEdgeTtsAudio(text, voice, '+15%');
      if (mySeq !== speakSeq || !dubEnabled || video.paused) {
        if (!dubAudioEl || dubAudioEl.paused) restoreVideoVolume(video);
        return;
      }

      if (!dubAudioEl) {
        dubAudioEl = new Audio();
        try {
          const AudioCtx = window.AudioContext || window.webkitAudioContext;
          if (AudioCtx) {
            const actx = new AudioCtx();
            const src = actx.createMediaElementSource(dubAudioEl);
            const gainNode = actx.createGain();
            const comp = actx.createDynamicsCompressor();
            comp.threshold.value = -3;
            comp.ratio.value = 8;
            src.connect(gainNode);
            gainNode.connect(comp);
            comp.connect(actx.destination);
            dubAudioEl._ytcsCtx = actx;
            dubAudioEl._ytcsGain = gainNode;
          }
        } catch {}
      }
      const voiceGain = Math.max(0.5, Math.min(2.0, Number(subStyle.dubVoiceGain ?? 1.3)));
      if (dubAudioEl._ytcsGain && dubAudioEl._ytcsCtx) {
        if (dubAudioEl._ytcsCtx.state === 'suspended') {
          dubAudioEl._ytcsCtx.resume().catch(() => {});
        }
        dubAudioEl._ytcsGain.gain.value = voiceGain;
        dubAudioEl.volume = 1.0;
      } else {
        dubAudioEl.volume = Math.min(1.0, voiceGain);
      }
      dubAudioEl.onended = () => {
        if (mySeq === speakSeq) restoreVideoVolume(video);
      };
      dubAudioEl.onerror = () => {
        if (mySeq === speakSeq) restoreVideoVolume(video);
      };
      dubAudioEl.src = audioUrl;

      const ytRate = Math.max(0.5, Number(video.playbackRate) || 1);
      const userSpeed = Math.max(0.7, Math.min(2.0, Number(subStyle.dubSpeed) || 1.0));
      const sourceRateFactor = voice.startsWith('vieneu:') ? 1.0 : 1.15;
      const baseAudioRate = (userSpeed * ytRate) / sourceRateFactor;
      let exactAudioRate = baseAudioRate;
      const audioDur = duration > 0 ? duration : (Number.isFinite(dubAudioEl.duration) ? dubAudioEl.duration : 0);
      if (audioDur > 0) {
        const nextCue = subBundle?.cues?.[idx + 1];
        const maxEndMs = nextCue
          ? Math.min((cue.endMs || 0) + 1200, Math.max(cue.endMs || 0, (nextCue.startMs || 0) - 80))
          : (cue.endMs || 0) + 1200;
        const remCueMs = Math.max(300, maxEndMs - video.currentTime * 1000);
        const availSec = remCueMs / 1000 / ytRate;
        const fitAudioRate = audioDur / Math.max(0.25, availSec * 0.96);
        exactAudioRate = Math.max(baseAudioRate, fitAudioRate);
      } else {
        exactAudioRate = computeDubRate(text, cue, video) / sourceRateFactor;
      }
      dubAudioEl.playbackRate = Math.min(2.5, Math.max(0.7, exactAudioRate));
      duckVideoVolume(video);
      await dubAudioEl.play();
    } catch {
      if (mySeq !== speakSeq || !dubEnabled || video.paused) {
        restoreVideoVolume(video);
        return;
      }
      speakCueBrowser(text, cue, video, mySeq);
    }
  }

  function tickSubtitles() {
    const video = document.querySelector('video.html5-main-video') || document.querySelector('video');
    if (video && (subBundle?.cues?.length || subBundle?.signs?.length) && (subMode !== 'off' || dubEnabled)) {
      const nowMs = video.currentTime * 1000;
      const idx = subBundle.cues ? subBundle.cues.findIndex((c) => nowMs >= c.startMs && nowMs <= c.endMs) : -1;
      const cue = idx >= 0 ? subBundle.cues[idx] : null;

      renderActiveSigns(video, nowMs);

      if (subMode !== 'off') {
        const overlay = ensureSubOverlay(video);
        if (overlay) {
          if (!cue) {
            overlay.innerHTML = '';
          } else {
            const coverMode = subStyle.hardsubCover || 'blur';
            const hasHardsub = Boolean(subBundle?.hardsubBox) && coverMode !== 'off';
            const a = Number(subStyle.bgOpacity ?? 80) / 100;
            const trAlpha = coverMode === 'solid' && hasHardsub ? 0.96 : hasHardsub ? Math.max(a, 0.78) : a;
            const trBg = hexToRgba(subStyle.bgColor, trAlpha.toFixed(2));
            const origBg = hexToRgba(subStyle.bgColor, (trAlpha * 0.86).toFixed(2));
            const blurCss =
              coverMode === 'blur' && hasHardsub
                ? 'backdrop-filter:blur(10px);-webkit-backdrop-filter:blur(10px);min-width:52%;'
                : coverMode === 'solid' && hasHardsub
                  ? 'min-width:56%;'
                  : '';
            const trSize = Number(subStyle.fontSize || 18);
            const origSize = Math.max(11, Math.round(trSize * 0.78));
            const origHtml =
              subMode === 'bilingual'
                ? `<div style="background:${origBg};${blurCss}color:#e2e8f0;padding:3px 12px;border-radius:6px;font-size:${origSize}px;line-height:1.35;">${escapeHtmlSafe(cue.original)}</div>`
                : '';
            const trHtml = `<div style="background:${trBg};${blurCss}color:${subStyle.textColor || '#ffffff'};padding:6px 16px;border-radius:8px;font-size:${trSize}px;font-weight:600;line-height:1.35;text-shadow:0 1px 3px #000;">${escapeHtmlSafe(cue.translated)}</div>`;
            overlay.innerHTML = origHtml + trHtml;
          }
        }
      }

      if (dubEnabled) {
        bindVideoDubEvents(video);
        if (video.paused) {
          if (dubAudioEl && !dubAudioEl.paused) {
            pauseDubbingSpeech(video);
          }
        } else if (idx >= 0 && idx !== lastSpokenCueIdx) {
          const normTr = String(cue.translated || cue.original || '').trim().toLowerCase().replace(/\s+/g, ' ');
          const normOrig = String(cue.original || '').trim().toLowerCase().replace(/\s+/g, ' ');
          const withinWindow =
            cue.startMs >= lastSpokenCueEndMs - 300 && cue.startMs - lastSpokenCueEndMs <= 1500;
          const isDupSplit =
            withinWindow &&
            Boolean(normTr) &&
            ((normTr === lastSpokenTextNorm &&
              (!normOrig || !lastSpokenOrigNorm || normOrig === lastSpokenOrigNorm)) ||
              (normOrig &&
                lastSpokenOrigNorm &&
                Math.min(normOrig.length, lastSpokenOrigNorm.length) >= 4 &&
                charBagOverlap(normOrig, lastSpokenOrigNorm) >= 0.72) ||
              (Math.min(normTr.length, lastSpokenTextNorm.length) >= 8 &&
                charBagOverlap(normTr, lastSpokenTextNorm) >= 0.75));
          lastSpokenCueIdx = idx;
          lastSpokenCueEndMs = Math.max(lastSpokenCueEndMs, Number(cue.endMs || 0));
          if (!isDupSplit) {
            lastSpokenTextNorm = normTr;
            lastSpokenOrigNorm = normOrig;
            speakCue(cue, video, idx);
          }
        }
      }
    }
    if (subMode !== 'off' || dubEnabled) {
      syncRaf = requestAnimationFrame(tickSubtitles);
    } else {
      syncRaf = null;
    }
  }

  async function waitForTranslateJob(jobId, videoId) {
    while (true) {
      await new Promise((r) => setTimeout(r, 1500));
      if (getVideoId() !== videoId) return null;
      const { job } = await sendBg('GET_JOB', { id: jobId });
      if (getVideoId() !== videoId) return null;
      if (!job) throw new Error('Translation job disappeared');

      // Progressive subtitle loading: update bundle cues/signs without clobbering user's chosen subMode
      if (job.progress >= 15 || job.status === 'done') {
        try {
          const partial = await sendBg('GET_SUBTITLES', { videoId });
          if (getVideoId() !== videoId) return null;
          if (partial && (partial.cues?.length || partial.signs?.length)) {
            subBundle = partial;
            if ((subMode !== 'off' || dubEnabled) && !syncRaf) {
              syncRaf = requestAnimationFrame(tickSubtitles);
            }
          }
        } catch {
          // Not cached yet
        }
      }

      if (job.status === 'done') {
        if (job.subtitleDecision === 'skipped_same_lang') {
          return {
            skippedSameLang: true,
            reason: job.subtitleReason || 'Video đã có sẵn ngôn ngữ đích — không cần dịch AI',
          };
        }
        const finalBundle = await sendBg('GET_SUBTITLES', { videoId }).catch(() => subBundle);
        if (getVideoId() === videoId && finalBundle) {
          subBundle = finalBundle;
        }
        return subBundle;
      }
      if (job.status === 'error' || job.status === 'cancelled') {
        throw new Error(job.error || 'Translation failed');
      }
      activeTranslatePct = job.progress || 0;
      activeTranslateStage = job.stageText || 'Translating...';
      updateSubButtons();
    }
  }

  async function ensureTranslatedBundle(opts = {}) {
    const allowAutoSkip = opts.allowAutoSkip !== false;
    const videoId = getVideoId();
    if (!videoId) return null;
    if (subBundle && subBundle.videoId === videoId && !subBundle.partial) {
      if (allowAutoSkip && subBundle.source === 'hardsub-ocr-target') {
        return {
          skippedSameLang: true,
          reason: 'Video đã có sẵn phụ đề ngôn ngữ đích trên hình — không cần dịch AI',
        };
      }
      return subBundle;
    }
    if (
      translateInFlight &&
      translateInFlight.videoId === videoId &&
      translateInFlight.allowAutoSkip === allowAutoSkip
    ) {
      return translateInFlight.promise;
    }

    const run = (async () => {
      activeTranslatePct = 0;
      activeTranslateStage = 'Starting translation...';
      updateSubButtons();
      try {
        const res = await sendBg('TRANSLATE_VIDEO', {
          payload: {
            url: getCleanVideoUrl(videoId),
            videoId,
            title: getVideoTitle(),
            allowAutoSkip,
          },
        });
        if (getVideoId() !== videoId) return null;
        if (res?.skippedSameLang) {
          return {
            skippedSameLang: true,
            reason: res.reason || 'Video đã có sẵn ngôn ngữ đích — không cần dịch AI',
          };
        }
        if (res?.cached && res?.bundle) {
          subBundle = res.bundle;
          return subBundle;
        }
        if (res?.job) {
          activeTranslatePct = res.job.progress || 5;
          activeTranslateStage = res.job.stageText || 'Translating...';
          updateSubButtons();
          return await waitForTranslateJob(res.job.id, videoId);
        }
        subBundle = res;
        return subBundle;
      } finally {
        if (translateInFlight?.videoId === videoId) {
          translateInFlight = null;
        }
        if (getVideoId() === videoId) {
          activeTranslatePct = null;
          activeTranslateStage = '';
          updateSubButtons();
        }
      }
    })();

    translateInFlight = { videoId, allowAutoSkip, promise: run };
    return run;
  }

  let subCycleStartMode = null;

  function syncSubModeToStorage(mode) {
    if (mode !== 'bilingual' && mode !== 'translated') return;
    if (subStyle.defaultMode === mode) return;
    subStyle = { ...subStyle, defaultMode: mode };
    chrome.storage.local.set({ subStyle });
  }

  async function onSubClick() {
    const clickVideoId = getVideoId();
    if (!clickVideoId) return;

    if (subMode === 'off') {
      subCycleStartMode = subStyle.defaultMode || 'bilingual';
      subMode = subCycleStartMode;
      updateSubButtons();
      if (!syncRaf) syncRaf = requestAnimationFrame(tickSubtitles);
      try {
        const result = await ensureTranslatedBundle({ allowAutoSkip: true });
        if (result?.skippedSameLang) {
          if (getVideoId() === clickVideoId) {
            confirmedSameLangVideoId = clickVideoId;
            subMode = 'off';
            subCycleStartMode = null;
            updateSubButtons();
            showPlayerSameLangNotice(
              result.reason || 'Video đã có sẵn ngôn ngữ đích — không cần dịch AI',
              clickVideoId,
            );
          }
          return;
        }
        if (getVideoId() === clickVideoId && subMode !== 'off' && !syncRaf) {
          syncRaf = requestAnimationFrame(tickSubtitles);
        }
      } catch (err) {
        if (getVideoId() === clickVideoId) {
          subMode = 'off';
          subCycleStartMode = null;
          subBtnEl.title = err.message;
          subBtnEl.dataset.state = 'error';
          const txtEl = subBtnEl.querySelector('.txt');
          if (txtEl) txtEl.textContent = 'AI CC: Error';
        }
      }
      return;
    }

    if (subCycleStartMode && subMode === subCycleStartMode) {
      subMode = subCycleStartMode === 'bilingual' ? 'translated' : 'bilingual';
      syncSubModeToStorage(subMode);
      updateSubButtons();
      if (!syncRaf) syncRaf = requestAnimationFrame(tickSubtitles);
      return;
    }

    subMode = 'off';
    subCycleStartMode = null;
    const overlay = document.getElementById(SUB_OVERLAY_ID);
    if (overlay) overlay.innerHTML = '';
    const signOverlay = document.getElementById(SIGN_OVERLAY_ID);
    if (signOverlay) signOverlay.innerHTML = '';
    lastRenderedSignKey = '';
    updateSubButtons();
  }

  async function onDubClick() {
    if (!dubEnabled) {
      try {
        const curVid = getVideoId();
        if (subBundle && subBundle.videoId === curVid && subBundle.cues?.length) {
          if (subBundle.partial) {
            ensureTranslatedBundle({ allowAutoSkip: false }).catch(() => {});
          }
        } else {
          await ensureTranslatedBundle({ allowAutoSkip: false });
        }
        const video = document.querySelector('video.html5-main-video') || document.querySelector('video');
        const wasPlaying = Boolean(video && !video.paused);
        const nowMs = (video?.currentTime || 0) * 1000;
        const curIdx = Math.max(0, subBundle?.cues?.findIndex((c) => c.endMs >= nowMs) ?? 0);
        preparedFromIdx = -1;
        preparedUpToIdx = -1;
        lastPrefetchedIdx = -1;
        const voice = subStyle.dubVoice || 'vi-VN-HoaiMyNeural';
        if (voice !== 'browser' && dubBtnEl) {
          if (wasPlaying) video.pause();
          dubBtnEl.dataset.state = 'working';
          const txt = dubBtnEl.querySelector('.txt');
          if (txt) txt.textContent = 'Dub: Buffering...';
          await prepareBatchAhead(curIdx, 8);
          // Pre-warm first 4 cues directly into browser RAM cache for instant 0ms playback
          const preloadTasks = [];
          for (let i = curIdx; i < Math.min(subBundle?.cues?.length || 0, curIdx + 4); i += 1) {
            const c = subBundle.cues[i];
            const t = c?.translated?.trim();
            if (hasSpeakableText(t)) {
              preloadTasks.push(fetchEdgeTtsAudio(t, resolveCueVoice(c), '+15%').catch(() => {}));
            }
          }
          if (preloadTasks.length) await Promise.all(preloadTasks);
          if (wasPlaying && video.paused) {
            video.play().catch(() => {});
          }
        }
        dubEnabled = true;
        if (subMode === 'off') {
          subCycleStartMode = subStyle.defaultMode || 'translated';
          subMode = subCycleStartMode;
        }
        lastSpokenCueIdx = -1;
        updateSubButtons();
        if (!syncRaf) syncRaf = requestAnimationFrame(tickSubtitles);
      } catch (err) {
        dubBtnEl.title = err.message;
        dubBtnEl.dataset.state = 'error';
      }
      return;
    }
    dubEnabled = false;
    const video = document.querySelector('video.html5-main-video') || document.querySelector('video');
    stopDubbingSpeech(video);
    updateSubButtons();
  }

  function hasYouTubePlayerError() {
    const errorRenderer = document.querySelector(
      '#movie_player .ytp-error, ytd-watch-flexy ytd-player-error-message-renderer, #player ytd-player-error-message-renderer',
    );
    if (!errorRenderer) return false;
    const style = window.getComputedStyle(errorRenderer);
    return style.display !== 'none' && style.visibility !== 'hidden';
  }

  function maybeMountCloudPlayer(force = false) {
    const videoId = getVideoId();
    if (!videoId || (!isSavedInCloud && !force)) return;
    if (document.getElementById(PLAYER_FRAME_ID)) return;
    if (!force && !hasYouTubePlayerError()) return;

    const ytVideo = document.querySelector('video.html5-main-video') || document.querySelector('video');
    if (ytVideo) {
      try {
        ytVideo.pause();
      } catch {}
      if (!ytVideo._ytcsCloudGuard) {
        ytVideo._ytcsCloudGuard = true;
        ytVideo.addEventListener('play', () => {
          if (document.getElementById(PLAYER_FRAME_ID)) {
            try {
              ytVideo.pause();
            } catch {}
          }
        });
      }
      stopDubbingSpeech(ytVideo, true);
      dubEnabled = false;
      updateSubButtons();
    }

    const container =
      document.querySelector('#movie_player') ||
      document.querySelector('#player-container-inner') ||
      document.querySelector('#player');
    if (!container) return;

    if (window.getComputedStyle(container).position === 'static') {
      container.style.position = 'relative';
    }

    const frame = document.createElement('iframe');
    frame.id = PLAYER_FRAME_ID;
    frame.src = chrome.runtime.getURL(`player.html?videoId=${encodeURIComponent(videoId)}`);
    frame.allow = 'autoplay; fullscreen';
    Object.assign(frame.style, {
      position: 'absolute',
      inset: '0',
      width: '100%',
      height: '100%',
      border: 'none',
      zIndex: '9999',
      background: '#000',
    });

    container.appendChild(frame);
    setTimeout(() => {
      try {
        frame.focus();
      } catch {}
    }, 50);
  }

  async function syncCurrentVideoJob() {
    const videoId = getVideoId();
    modeCtrl.onVideoChange(videoId);
    closeSaveMenu(false);
    stopPolling();
    removeCloudPlayer();
    removeSubOverlay();
    dismissPlayerSameLangNotice();
    confirmedSameLangVideoId = null;
    subBundle = null;
    speakerVoiceMap.clear();
    speakerCountCache = null;
    sendBg('SET_ACTIVE_VIDEO', { videoId: videoId || '', title: videoId ? getVideoTitle() : '' }).catch(() => {});
    subMode = 'off';
    subCycleStartMode = null;
    translateInFlight = null;
    activeTranslatePct = null;
    activeTranslateStage = '';
    dubEnabled = false;
    updateSubButtons();
    currentJob = null;
    isSavedInCloud = false;
    if (!videoId) {
      renderJobState(null);
      return;
    }
    try {
      const [{ jobs }, saved] = await Promise.all([
        sendBg('LIST_JOBS'),
        sendBg('GET_SAVED_IDS').catch(() => ({ ids: [] })),
      ]);
      const match = (jobs || []).find((j) => j.videoId === videoId && (j.kind || 'cloud') === 'cloud');
      if (match && (ACTIVE_STATUSES.has(match.status) || match.status === 'done')) {
        currentJob = match;
        isSavedInCloud = match.status === 'done' || (saved?.ids || []).includes(videoId);
        renderJobState(match);
        if (ACTIVE_STATUSES.has(match.status)) {
          startPolling(match.id);
        }
        maybeMountCloudPlayer();
        return;
      }
      if ((saved?.ids || []).includes(videoId)) {
        isSavedInCloud = true;
        const syncedDone = { status: 'done', remote: 'Google Drive (synced)' };
        currentJob = syncedDone;
        renderJobState(syncedDone);
        maybeMountCloudPlayer();
        return;
      }
    } catch {
      // Server may be offline; keep idle button
    }
    renderJobState(null);
  }

  function ensureButton() {
    if (!getVideoId()) return;
    maybeMountCloudPlayer();
    ensurePlayerBarControls();
    const container = findActionContainer();
    if (!container) return;

    const existing = document.getElementById(HOST_ID);
    if (existing && existing.parentElement === container) return;
    if (existing) existing.remove();

    const host = createButtonHost();
    container.appendChild(host);
    renderJobState(currentJob);
  }

  const themeObserver = new MutationObserver(() => syncTheme());
  themeObserver.observe(document.documentElement, {
    attributes: true,
    attributeFilter: ['dark', 'class', 'style'],
  });

  const observer = new MutationObserver(() => {
    ensureButton();
  });
  observer.observe(document.documentElement, { childList: true, subtree: true });

  window.addEventListener('message', (e) => {
    if (e.data?.type === 'YTCS_CLOSE_CLOUD_PLAYER') {
      const frame = document.getElementById(PLAYER_FRAME_ID);
      if (frame) frame.remove();
    }
  });

  window.addEventListener('keydown', (e) => {
    if (!getVideoId()) return;
    if (document.getElementById(PLAYER_FRAME_ID)) return;
    const t = e.target;
    if (t && (['INPUT', 'TEXTAREA', 'SELECT'].includes(t.tagName) || t.isContentEditable)) return;
    if (e.altKey && !e.ctrlKey && !e.metaKey && !e.shiftKey) {
      if (e.code === 'KeyC') {
        e.preventDefault();
        e.stopPropagation();
        onSubClick();
      } else if (e.code === 'KeyD') {
        e.preventDefault();
        e.stopPropagation();
        onDubClick();
      }
    }
  }, true);

  window.addEventListener('yt-navigate-finish', () => {
    ensureButton();
    refreshDefaultModeFromConfig();
    syncCurrentVideoJob();
  });

  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible') {
      refreshDefaultModeFromConfig();
      const vid = getVideoId();
      if (vid) {
        sendBg('SET_ACTIVE_VIDEO', { videoId: vid, title: getVideoTitle() }).catch(() => {});
      }
    }
  });

  ensureButton();
  refreshDefaultModeFromConfig();
  syncCurrentVideoJob();
})();
