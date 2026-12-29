const TheaterPlayer = (() => {
  const SUB_MODES = ['bilingual', 'translated', 'original', 'off'];
  const PLAYBACK_RATES = [0.5, 0.75, 1.0, 1.25, 1.5, 1.75, 2.0];
  const FONT_SIZES = [16, 22, 26, 34, 44];
  const FONT_SIZE_MIN = 14;
  const FONT_SIZE_MAX = 48;
  const DUB_SPEEDS = [0.9, 1.0, 1.1, 1.2, 1.35, 1.5];
  const EDGE_VOICES = [
    { id: 'vi-VN-HoaiMyNeural', name: 'Hoài Mỹ', gender: 'Nữ', gCls: 'tf', meta: 'Miền Bắc · Microsoft Neural' },
    { id: 'vi-VN-NamMinhNeural', name: 'Nam Minh', gender: 'Nam', gCls: 'tm', meta: 'Miền Bắc · Microsoft Neural' },
  ];
  const VIENEU_PRESET_VOICES = [
    { id: 'vieneu:Ngọc Huyền', name: 'Ngọc Huyền', gender: 'Nữ', gCls: 'tf', meta: 'Nữ Bắc · Tự nhiên' },
    { id: 'vieneu:Hải Đăng', name: 'Hải Đăng', gender: 'Nam', gCls: 'tm', meta: 'Nam Bắc · Tự nhiên' },
    { id: 'vieneu:Trúc Ly', name: 'Trúc Ly', gender: 'Nữ', gCls: 'tf', meta: 'Nữ Bắc · Tự nhiên' },
    { id: 'vieneu:Thiện Minh', name: 'Thiện Minh', gender: 'Nam', gCls: 'tm', meta: 'Nam Bắc · Kể chuyện' },
    { id: 'vieneu:Mai Anh', name: 'Mai Anh', gender: 'Nữ', gCls: 'tf', meta: 'Nữ Bắc · Tin tức' },
    { id: 'vieneu:Đoan Trang', name: 'Đoan Trang', gender: 'Nữ', gCls: 'tf', meta: 'Nữ Bắc · Tự nhiên' },
    { id: 'vieneu:Thùy Dung', name: 'Thùy Dung', gender: 'Nữ', gCls: 'tf', meta: 'Nữ Nam · Tin tức' },
    { id: 'vieneu:Mỹ Duyên', name: 'Mỹ Duyên', gender: 'Nữ', gCls: 'tf', meta: 'Nữ Nam · Đọc truyện' },
    { id: 'vieneu:Ngọc Trân', name: 'Ngọc Trân', gender: 'Nữ', gCls: 'tf', meta: 'Nữ Trung · Tự nhiên' },
    { id: 'vieneu:Quang Sơn', name: 'Quang Sơn', gender: 'Nam', gCls: 'tm', meta: 'Nam Trung · Tự nhiên' },
    { id: 'vieneu:Thái Sơn', name: 'Thái Sơn', gender: 'Nam', gCls: 'tm', meta: 'Nam Nam · Kể chuyện' },
    { id: 'vieneu:Adam bựa', name: 'Adam bựa', gender: 'Nam', gCls: 'tm', meta: 'Nam Bắc · Tự nhiên' },
  ];
  const seekZone = (x, width) => width <= 0 ? 'center' : x / width < 0.35 ? 'left' : x / width > 0.65 ? 'right' : 'center';
  const speedKey = (item, series) => series?.id ? `playlist:${series.id}` : item?.channelId ? `channel:${item.channelId}` : item?.channelFolder ? `channel:${item.channelFolder}` : null;
  const readSpeedMemory = () => {
    try { return JSON.parse(localStorage.getItem('ytcs_speed_memory')) || {}; } catch { return {}; }
  };
  const rememberedSpeed = (memory, key, fallback) => PLAYBACK_RATES.includes(memory?.[key]) ? memory[key] : (PLAYBACK_RATES.includes(Number(fallback)) ? Number(fallback) : 1);
  const saveSpeedMemory = (key, rate) => {
    if (!key) return;
    try { localStorage.setItem('ytcs_speed_memory', JSON.stringify({ ...readSpeedMemory(), [key]: rate })); } catch {}
  };
  const readSubLayoutMemory = () => {
    try { return JSON.parse(localStorage.getItem('ytcs_sub_layout_memory')) || {}; } catch { return {}; }
  };
  const saveSubLayoutMemory = (key, layout) => {
    if (!key) return;
    try { localStorage.setItem('ytcs_sub_layout_memory', JSON.stringify({ ...readSubLayoutMemory(), [key]: layout })); } catch {}
  };
  const clampFontSize = (px) => Math.max(FONT_SIZE_MIN, Math.min(FONT_SIZE_MAX, Math.round(Number(px) || 22)));
  // Layout size: unlike getBoundingClientRect it ignores a running motion transform.
  const layoutBox = (el) => (el?.offsetWidth ? { width: el.offsetWidth, height: el.offsetHeight } : el?.getBoundingClientRect?.());

  // FLIP for layout switches: the final layout applies at once, only transform and opacity move.
  const createLayoutMotion = (container) => {
    const CHROME = '.header, .sidebar, .footer, .sys-drawer, .setup-banner';
    let stopRunning = null;
    let mutating = false;
    const stop = () => { const s = stopRunning; stopRunning = null; s?.(); };
    const cancel = () => { stop(); if (container.style) container.style.animation = ''; };
    // pictureOnly: the frame only changes width (side panel), so the picture moves alone and the controls slide with its edges.
    const run = (mutate, duration, { pictureOnly = false } = {}) => {
      // A layout change made by another one belongs to the motion already being measured.
      if (mutating) return mutate();
      const apply = () => { mutating = true; try { mutate(); } finally { mutating = false; } };
      const stage = container.querySelector('#tpStage');
      if (typeof stage?.animate !== 'function' || document.hidden
        || globalThis.matchMedia?.('(prefers-reduced-motion: reduce)')?.matches) {
        cancel();
        apply();
        return;
      }
      const parts = [
        ...(document.querySelectorAll?.(CHROME) || []),
        container.querySelector('.tp-mode-strip'),
        container.querySelector('.tp-rail'),
        ...(pictureOnly ? ['.tp-ctrl-left', '.tp-ctrl-right'].map((q) => container.querySelector(q)) : []),
      ].filter(Boolean);
      // ponytail: the whole seek track stretches, knob included (only shown on hover); counter-scale it if that shows.
      const track = pictureOnly ? container.querySelector('.tp-timeline-rail') : null;
      const trackWidth = () => track?.getBoundingClientRect().width;
      const snap = (el) => {
        const rect = el.getBoundingClientRect();
        if (!rect.width || !rect.height) return null;
        const style = globalThis.getComputedStyle?.(el);
        return { rect, opacity: Number(style?.opacity ?? 1), display: style?.display };
      };
      // The picture itself, so both ends share one aspect ratio and a uniform scale.
      const film = () => {
        const box = stage.getBoundingClientRect();
        const v = container.querySelector('#tpVideo');
        const r = !container.classList.contains('tp-mini') && v?.videoWidth
          ? computeRenderedVideoRect(box, v.videoWidth, v.videoHeight)
          : { left: 0, top: 0, width: box.width, height: box.height };
        return { x: box.left + r.left + r.width / 2, y: box.top + r.top + r.height / 2, width: r.width, box };
      };
      // Measured before stopping: an interrupted motion carries on from what is on screen.
      const from = film();
      const before = parts.map(snap);
      const trackFrom = trackWidth();
      const wasMini = container.classList.contains('tp-mini');
      stop();
      if (container.style) container.style.animation = 'none';
      apply();
      // Overflow can only be opened on an unscrolled page without losing its scroll position.
      const open = !container.scrollTop;
      container.classList.add('tp-flip');
      if (open) container.classList.add('tp-flip-open');
      if (pictureOnly) container.classList.add('tp-flip-picture');
      const to = film();
      const after = parts.map(snap);
      const anims = [];
      const ghosts = [];
      const play = (el, frames) => anims.push(el.animate(frames, { duration, easing: 'cubic-bezier(0.16, 1, 0.3, 1)' }));
      const trackTo = trackWidth();
      if (trackFrom && trackTo && trackFrom !== trackTo) play(track, [{ transformOrigin: '0 50%', scale: `${trackFrom / trackTo} 1` }, { transformOrigin: '0 50%', scale: '1 1' }]);
      const layers = ['#tpSubOverlay', '#tpSignOverlay'].map((q) => container.querySelector(q)).filter((el) => el?.animate);
      // Cut the element's letterbox away so only the picture travels, never black bars over the page.
      const video = pictureOnly ? container.querySelector('#tpVideo') : null;
      if (video?.videoWidth && video.style) {
        const r = computeRenderedVideoRect({ width: video.offsetWidth, height: video.offsetHeight }, video.videoWidth, video.videoHeight);
        video.style.clipPath = `inset(${r.top}px ${r.left}px)`;
        ghosts.push(() => { video.style.clipPath = ''; });
      }
      if (from.width && to.width) {
        const x = from.x - to.x;
        const y = from.y - to.y;
        const scale = from.width / to.width;
        // Individual translate/scale compose with a layer's own centering transform.
        (pictureOnly ? [container.querySelector('#tpVideo'), ...layers] : [stage]).filter((el) => el?.animate).forEach((el) => {
          const transformOrigin = `${to.x - to.box.left - (el === stage ? 0 : el.offsetLeft)}px ${to.y - to.box.top - (el === stage ? 0 : el.offsetTop)}px`;
          play(el, [{ transformOrigin, translate: `${x}px ${y}px`, scale: String(scale) }, { transformOrigin, translate: '0px 0px', scale: '1' }]);
        });
      }
      // Docking: the small player's text would fill the whole frame at the start, so fade it in.
      if (!wasMini && container.classList.contains('tp-mini')) layers.forEach((el) => play(el, [{ opacity: 0 }, { opacity: 0, offset: 0.6 }, { opacity: 1 }]));
      parts.forEach((el, i) => {
        const was = before[i];
        const now = after[i];
        const rail = el.classList.contains('tp-rail');
        const away = rail ? { transform: 'translateX(100%)' } : { opacity: 0 };
        const rest = rail ? { transform: 'none' } : { opacity: 1 };
        if (was && now) {
          const x = was.rect.left - now.rect.left;
          const y = was.rect.top - now.rect.top;
          if (x || y || was.opacity < 1) play(el, [{ transform: `translate(${x}px, ${y}px)`, opacity: was.opacity }, { transform: 'none', opacity: 1 }]);
        } else if (now) {
          play(el, [away, rest]);
        } else if (was) {
          // Keep the leaving element on screen, out of flow, so the final layout is already in place.
          const saved = el.getAttribute('style');
          const { left, top, width, height } = was.rect;
          Object.entries({
            display: was.display || 'block', position: 'fixed', left: `${left}px`, top: `${top}px`, width: `${width}px`,
            height: `${height}px`, margin: '0', 'box-sizing': 'border-box', 'z-index': '150', 'pointer-events': 'none',
          }).forEach(([k, val]) => el.style.setProperty(k, val, 'important'));
          ghosts.push(() => (saved === null ? el.removeAttribute('style') : el.setAttribute('style', saved)));
          play(el, [rail ? rest : { opacity: was.opacity }, away]);
        }
      });
      stopRunning = () => {
        anims.forEach((a) => { a.onfinish = null; a.cancel(); });
        ghosts.forEach((restore) => restore());
        container.classList.remove('tp-flip', 'tp-flip-open', 'tp-flip-picture', 'view-enter');
      };
      anims.forEach((a) => { a.onfinish = stop; });
      if (!anims.length) stop();
    };
    return { run, cancel };
  };

  const computeRenderedVideoRect = (stageRect, videoWidth, videoHeight) => {
    const sw = Math.max(1, Number(stageRect?.width) || 880);
    const sh = Math.max(1, Number(stageRect?.height) || 495);
    const vw = Number(videoWidth) || 0;
    const vh = Number(videoHeight) || 0;
    if (vw <= 0 || vh <= 0) return { left: 0, top: 0, width: sw, height: sh };
    const scale = Math.min(sw / vw, sh / vh);
    const rw = vw * scale;
    const rh = vh * scale;
    return { left: (sw - rw) * 0.5, top: (sh - rh) * 0.5, width: rw, height: rh };
  };
  const computeSignRect = (rect, sign) => {
    const pct = (value) => Math.max(0, Math.min(100, Number(value) || 0));
    const x = pct(sign.xPct), y = pct(sign.yPct);
    return {
      left: rect.left + rect.width * x / 100,
      top: rect.top + rect.height * y / 100,
      width: rect.width * Math.min(pct(sign.wPct), 100 - x) / 100,
      height: rect.height * Math.min(pct(sign.hPct), 100 - y) / 100,
    };
  };
  const computeScaledFontSize = (basePx, videoWidthPx, isExpanded = false) => {
    const base = clampFontSize(basePx);
    if (!isExpanded || !videoWidthPx) return base;
    const scale = Math.max(0.9, Math.min(1.65, Number(videoWidthPx) / 960));
    return Math.round(base * scale);
  };

  const ICONS = {
    play: '<svg viewBox="0 0 24 24" fill="currentColor" aria-hidden="true" focusable="false"><path d="M8 5v14l11-7z"/></svg>',
    replay: '<svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M3 12a9 9 0 1 0 3-6.7L3 8"/><path d="M3 3v5h5"/></svg>',
    pause: '<svg viewBox="0 0 24 24" fill="currentColor" aria-hidden="true" focusable="false"><path d="M6 19h4V5H6v14zm8-14v14h4V5h-4z"/></svg>',
    next: '<svg viewBox="0 0 24 24" fill="currentColor" aria-hidden="true" focusable="false"><path d="M6 18l8.5-6L6 6v12zM16 6v12h2V6h-2z"/></svg>',
    volHigh: '<svg viewBox="0 0 24 24" fill="currentColor" aria-hidden="true" focusable="false"><path d="M3 9v6h4l5 5V4L7 9H3zm13.5 3c0-1.77-1.02-3.29-2.5-4.03v8.05c1.48-.73 2.5-2.25 2.5-4.02zM14 3.23v2.06c2.89.86 5 3.54 5 6.71s-2.11 5.85-5 6.71v2.06c4.01-.91 7-4.49 7-8.77s-2.99-7.86-7-8.77z"/></svg>',
    volLow: '<svg viewBox="0 0 24 24" fill="currentColor" aria-hidden="true" focusable="false"><path d="M5 9v6h4l5 5V4L9 9H5zm11.5 3c0-1.77-1.02-3.29-2.5-4.03v8.05c1.48-.73 2.5-2.25 2.5-4.02z"/></svg>',
    volMute: '<svg viewBox="0 0 24 24" fill="currentColor" aria-hidden="true" focusable="false"><path d="M16.5 12c0-1.77-1.02-3.29-2.5-4.03v2.21l2.45 2.45c.03-.2.05-.41.05-.63zm2.5 0c0 .94-.2 1.82-.54 2.64l1.51 1.51C20.63 14.91 21 13.5 21 12c0-4.28-2.99-7.86-7-8.77v2.06c2.89.86 5 3.54 5 6.71zM4.27 3L3 4.27 7.73 9H3v6h4l5 5v-6.73l4.25 4.25c-.67.52-1.42.93-2.25 1.18v2.06c1.38-.31 2.63-.95 3.69-1.81L19.73 21 21 19.73l-9-9L4.27 3zM12 4L9.91 6.09 12 8.18V4z"/></svg>',
    cc: '<svg viewBox="0 0 24 24" fill="currentColor" aria-hidden="true" focusable="false"><path d="M19 4H5a2 2 0 00-2 2v12a2 2 0 002 2h14a2 2 0 002-2V6a2 2 0 00-2-2zm-8 7H9.5v-.5h-2v3h2V13H11v1a1 1 0 01-1 1H7a1 1 0 01-1-1v-4a1 1 0 011-1h3a1 1 0 011 1v1zm7 0h-1.5v-.5h-2v3h2V13H18v1a1 1 0 01-1 1h-3a1 1 0 01-1-1v-4a1 1 0 011-1h3a1 1 0 011 1v1z"/></svg>',
    dub: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true" focusable="false"><path d="M4 11v3a2 2 0 002 2h1v-6H6a2 2 0 00-2 2zM20 11v3a2 2 0 01-2 2h-1v-6h1a2 2 0 012 2z"/><path d="M5 11a7 7 0 0114 0"/><path d="M10 13v4M12 11v8M14 13v4"/></svg>',
    settings: '<svg viewBox="0 0 24 24" fill="currentColor" aria-hidden="true" focusable="false"><path d="M19.14 12.94c.04-.3.06-.61.06-.94 0-.32-.02-.64-.07-.94l2.03-1.58a.49.49 0 00.12-.61l-1.92-3.32a.49.49 0 00-.59-.22l-2.39.96c-.5-.38-1.03-.7-1.62-.94l-.36-2.54a.48.48 0 00-.48-.41h-3.84c-.24 0-.43.17-.47.41l-.36 2.54c-.59.24-1.13.57-1.62.94l-2.39-.96a.49.49 0 00-.59.22L2.74 8.87a.48.48 0 00.12.61l2.03 1.58c-.05.3-.07.62-.07.94s.02.64.07.94l-2.03 1.58a.49.49 0 00-.12.61l1.92 3.32c.12.22.37.29.59.22l2.39-.96c.5.38 1.03.7 1.62.94l.36 2.54c.05.24.24.41.48.41h3.84c.24 0 .44-.17.47-.41l.36-2.54c.59-.24 1.13-.56 1.62-.94l2.39.96c.22.08.47 0 .59-.22l1.92-3.32a.49.49 0 00-.12-.61l-2.01-1.58zM12 15.6A3.6 3.6 0 1112 8.4a3.6 3.6 0 010 7.2z"/></svg>',
    pip: '<svg viewBox="0 0 24 24" fill="currentColor" aria-hidden="true" focusable="false"><path d="M19 11h-8v6h8v-6zm4 8V4.98C23 3.88 22.1 3 21 3H3c-1.1 0-2 .88-2 1.98V19c0 1.1.9 2 2 2h18c1.1 0 2-.9 2-2zm-2 .02H3V4.97h18v14.05z"/></svg>',
    fullscreenEnter: '<svg viewBox="0 0 24 24" fill="currentColor" aria-hidden="true" focusable="false"><path d="M7 14H5v5h5v-2H7v-3zm-2-4h2V7h3V5H5v5zm12 7h-3v2h5v-5h-2v3zM14 5v2h3v3h2V5h-5z"/></svg>',
    fullscreenExit: '<svg viewBox="0 0 24 24" fill="currentColor" aria-hidden="true" focusable="false"><path d="M5 16h3v3h2v-5H5v2zm3-8H5v2h5V5H8v3zm6 11h2v-3h3v-2h-5v5zm2-11V5h-2v5h5V8h-3z"/></svg>',
    check: '<svg viewBox="0 0 24 24" fill="currentColor" aria-hidden="true" focusable="false"><path d="M9 16.17L4.83 12l-1.42 1.41L9 19 21 7l-1.41-1.41z"/></svg>',
    chevron: '<svg viewBox="0 0 24 24" fill="currentColor" aria-hidden="true" focusable="false"><path d="M10 6L8.59 7.41 13.17 12l-4.58 4.59L10 18l6-6z"/></svg>',
    back: '<svg viewBox="0 0 24 24" fill="currentColor" aria-hidden="true" focusable="false"><path d="M20 11H7.83l5.59-5.59L12 4l-8 8 8 8 1.41-1.41L7.83 13H20v-2z"/></svg>',
    speed: '<svg viewBox="0 0 24 24" fill="currentColor" aria-hidden="true" focusable="false"><path d="M10 8v8l6-4-6-4zm1.5-6C6.25 2 2 6.25 2 11.5S6.25 21 11.5 21 21 16.75 21 11.5 16.75 2 11.5 2zm0 17C7.36 19 4 15.64 4 11.5S7.36 4 11.5 4 19 7.36 19 11.5 15.64 19 11.5 19z"/></svg>',
    font: '<svg viewBox="0 0 24 24" fill="currentColor" aria-hidden="true" focusable="false"><path d="M9 4v3h5v12h3V7h5V4H9zm-6 8h3v7h3v-7h3V9H3v3z"/></svg>',
    seekBack: '<svg viewBox="0 0 24 24" fill="currentColor" aria-hidden="true" focusable="false"><path d="M11 18V6l-8.5 6 8.5 6zm.5-6l8.5 6V6l-8.5 6z"/></svg>',
    seekFwd: '<svg viewBox="0 0 24 24" fill="currentColor" aria-hidden="true" focusable="false"><path d="M4 18l8.5-6L4 6v12zm9-12v12l8.5-6L13 6z"/></svg>',
    close: '<svg viewBox="0 0 24 24" fill="currentColor" aria-hidden="true" focusable="false"><path d="M19 6.41L17.59 5 12 10.59 6.41 5 5 6.41 10.59 12 5 17.59 6.41 19 12 13.41 17.59 19 19 17.59 13.41 12z"/></svg>',
    theater: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linejoin="round" aria-hidden="true" focusable="false"><rect x="2.5" y="5.5" width="19" height="13" rx="2"/></svg>',
    playlist: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" aria-hidden="true" focusable="false"><path d="M4 6h16M4 12h16M4 18h10"/></svg>',
    playSmall: '<svg viewBox="0 0 24 24" fill="currentColor" aria-hidden="true" focusable="false"><path d="M8 5v14l11-7z"/></svg>',
    stopSmall: '<svg viewBox="0 0 24 24" fill="currentColor" aria-hidden="true" focusable="false"><rect x="6" y="6" width="12" height="12" rx="1.5"/></svg>',
  };

  const shortcutAction = (key) => ({ ' ': 'play', k: 'play', ArrowLeft: 'back5', j: 'back10', ArrowRight: 'forward5', l: 'forward10', m: 'mute', f: 'fullscreen', c: 'subtitles', t: 'theater' }[key] || null);

  const nextSubMode = (current) => {
    const idx = SUB_MODES.indexOf(current);
    return SUB_MODES[(idx + 1) % SUB_MODES.length];
  };

  const subModeLabel = (mode) => {
    switch (mode) {
      case 'bilingual':
        return 'CC: Song ngữ';
      case 'translated':
        return 'CC: Tiếng Việt';
      case 'original':
        return 'CC: Phụ đề gốc';
      default:
        return 'CC: Tắt';
    }
  };

  const formatTime = (sec) => {
    const s = Math.max(0, Math.floor(Number(sec) || 0));
    const h = Math.floor(s / 3600);
    const m = Math.floor((s % 3600) / 60);
    const r = s % 60;
    const pad = (n) => String(n).padStart(2, '0');
    return h > 0 ? `${h}:${pad(m)}:${pad(r)}` : `${m}:${pad(r)}`;
  };

  const isWatchedProgress = (positionSec, durationSec) => {
    const dur = Number(durationSec) || 0;
    const pos = Number(positionSec) || 0;
    return dur > 0 && pos / dur >= 0.92;
  };

  const computeDubRate = (text, cue, playbackRate = 1.0, userSpeed = 1.0) => {
    const rate = Math.max(0.5, Number(playbackRate) || 1);
    const cueMs = Math.max(400, (Number(cue?.endMs) || 0) - (Number(cue?.startMs) || 0));
    const availableSec = cueMs / 1000 / rate;
    const clean = String(text || '').trim();
    const words = clean ? clean.split(/\s+/).length : 1;
    const estNaturalSec = Math.max(words / 2.7, clean.length / 14);
    const fitRate = estNaturalSec / Math.max(0.35, availableSec * 0.92);
    const uSpeed = Math.max(0.7, Math.min(2.0, Number(userSpeed) || 1.0));
    return Math.min(3.5, Math.max(uSpeed * rate, fitRate));
  };

  const cueOrderCache = new WeakMap();
  const findActiveCueIndex = (cues = [], nowMs = 0, previous = -1) => {
    if (!Array.isArray(cues) || !cues.length) return -1;
    let prefixEnds = cueOrderCache.get(cues);
    if (prefixEnds === undefined) {
      prefixEnds = [];
      let maxEnd = -Infinity;
      for (let index = 0; index < cues.length; index += 1) {
        const cue = cues[index];
        if (!Number.isFinite(cue?.startMs) || (index && cue.startMs < cues[index - 1].startMs)) {
          prefixEnds = null;
          break;
        }
        const end = Number(cue.endMs);
        if (!Number.isNaN(end)) maxEnd = Math.max(maxEnd, end);
        prefixEnds.push(maxEnd);
      }
      cueOrderCache.set(cues, prefixEnds);
    }
    if (prefixEnds) {
      for (const index of [previous, previous + 1]) {
        const cue = cues[index];
        if (cue && (index === 0 || prefixEnds[index - 1] < nowMs) && nowMs >= cue.startMs && nowMs <= cue.endMs) return index;
      }
      let low = 0;
      let high = cues.length;
      while (low < high) {
        const mid = Math.floor((low + high) / 2);
        if (prefixEnds[mid] >= nowMs) high = mid;
        else low = mid + 1;
      }
      return low < cues.length && nowMs >= cues[low].startMs && nowMs <= cues[low].endMs ? low : -1;
    }
    for (let i = 0; i < cues.length; i += 1) {
      const c = cues[i];
      if (nowMs >= c.startMs && nowMs <= c.endMs) return i;
    }
    return -1;
  };

  const getNextSeriesEpisode = (series, currentVideoId) => {
    if (!series || !Array.isArray(series.episodes) || !currentVideoId) return null;
    const idx = series.episodes.findIndex((ep) => ep.videoId === currentVideoId);
    if (idx < 0 || idx + 1 >= series.episodes.length) return null;
    return series.episodes[idx + 1];
  };

  const buildShuffledQueue = (videoIds = [], startVideoId = null, rng = Math.random) => {
    const unique = [];
    const seen = new Set();
    for (const id of Array.isArray(videoIds) ? videoIds : []) {
      if (id && !seen.has(id)) {
        seen.add(id);
        unique.push(id);
      }
    }
    const rest = startVideoId ? unique.filter((id) => id !== startVideoId) : unique.slice();
    for (let i = rest.length - 1; i > 0; i -= 1) {
      const j = Math.floor(rng() * (i + 1));
      [rest[i], rest[j]] = [rest[j], rest[i]];
    }
    if (startVideoId && seen.has(startVideoId)) {
      return [startVideoId, ...rest];
    }
    return rest;
  };

  const getNextQueueVideoId = (queueIds = [], currentVideoId = null) => {
    if (!Array.isArray(queueIds) || !queueIds.length || !currentVideoId) return null;
    const idx = queueIds.indexOf(currentVideoId);
    if (idx < 0 || idx + 1 >= queueIds.length) return null;
    return queueIds[idx + 1];
  };

  const pickDefaultLibraryItem = (items = []) => {
    const list = Array.isArray(items) ? items.filter((i) => i && i.videoId) : [];
    if (!list.length) return null;
    const inProgress = list
      .filter((i) => Number(i.playback?.positionSec || 0) > 3 && !i.playback?.completed)
      .sort((a, b) => Date.parse(b.playback?.lastWatchedAt || 0) - Date.parse(a.playback?.lastWatchedAt || 0));
    if (inProgress.length) return inProgress[0];
    return list[0];
  };

  function createController({
    container,
    getServerBase = () => 'http://127.0.0.1:4873',
    invokeCmd,
    getPlayerPrefs = () => ({}),
    getVieneuInfo = () => ({ runtimeInstalled: false, downloadedModels: [], customVoices: [] }),
    onSavePrefs,
    onProgressSaved,
    onOpenOcrReview,
    onBackToGallery,
    onExpandMini,
    onOpenSeries,
    onPlayLibraryItem,
    onOpenAiSettings,
    onTheaterModeChange,
    // An item with `streamUrl` is not a library video: no thumbnail, subtitles,
    // saved position or queue. The host draws its own panel through these.
    onExternalMounted,
    onExternalBack,
    escapeHtml = (s) => String(s || '').replace(/[&<>"']/g, (m) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[m])),
  }) {
    let currentItem = null;
    let externalCleanup = null;
    let currentSeries = null;
    let activeQueueIds = [];
    let isShuffleActive = false;
    let customQueueTitle = null;
    let librarySnapshot = [];
    let subBundle = null;
    let subtitlePoll = null;
    let subLoading = false;
    let subMode = 'bilingual';
    let signStyle = 'blend';
    let signClient = null;
    let signFrameCallback = null;
    let signPixelDisabled = false;
    let signLastSample = 0;
    let signSampleCanvas = null;
    let signPreloadVideo = null;
    let signPreloadBusy = false;
    let signPreloadTimer = null;
    let signPreloadSeq = 0;
    let signPreloadLastNow = 0;
    const signPreloadDone = new Set();
    const signSettledKeys = new Set();
    const signSceneCutAt = new Map();
    const signTightBoxCache = new Map();
    const SIGN_PRELOAD_GRACE_MS = 80;
    const signStates = new Map();
    let signFontsNotified = false;
    let lastActiveSubMode = 'bilingual';
    let fontSize = 18;
    let subBgMode = 'blur'; // 'transparent' | 'blur' | 'solid'
    let subPosX = 50;
    let subPosY = 78;
    let hardsubMaskOn = true;
    let subPosManual = false;
    let theaterMode = false;
    let theaterRailCollapsed = false;
    const motion = createLayoutMotion(container);
    globalThis.window?.addEventListener?.('resize', motion.cancel);
    let railScrollTop = 0;
    let pageScrollTop = 0;
    let dubEnabled = false;
    let normalVolume = 0.85;
    let isMuted = false;
    let isDucked = false;
    let isStagedPaused = false;
    let pendingSeekTarget = null;
    let seekTimer = null;
    let activeDrawerTab = 'cues'; // 'cues' | 'playlist'
    let cueSearchQuery = '';
    let cueSearchTimer = null;
    let cueView = null;
    let activeCueIndex = -1;
    const searchCache = new WeakMap();
    let autoScrollCues = true;
    let playbackRate = 1.0;
    let settingsView = null; // null | 'root' | 'speed' | 'subtitles' | 'fontsize' | 'dubbing'
    let subTuneOpen = false;

    let dubAudioEl = null;
    let previewAudioEl = null;
    let previewVoiceId = '';
    let previewLoadingId = '';
    let pipTrack = null;
    let stageResizeObserver = null;
    let cueResizeObserver = null;
    let lastSpokenIdx = -1;
    let speakSeq = 0;
    let mediaLoadSeq = 0;
    let preparedUpTo = -1;
    let prepareInFlight = false;
    let lastSavedAt = 0;
    let nextCountdownTimer = null;
    let duckRestoreTimer = null;
    let activeRaf = null;
    let isScrubbing = false;
    let isVolDragging = false;
    let isSubDragging = false;
    let suppressNextVideoClick = false;
    let controlsTimer = null;
    let feedbackTimer = null;
    let volPeekTimer = null;
    let stageToastTimer = null;
    let videoClickTimer = null;
    const ttsCache = new Map();

    const hasSubCues = () => Array.isArray(subBundle?.cues) && subBundle.cues.length > 0;
    const hasSigns = () => Array.isArray(subBundle?.signs) && subBundle.signs.some((sign) => sign.translated && sign.reviewStatus !== 'pending' && sign.reviewStatus !== 'rejected');
    const isVieneuReady = () => {
      const info = getVieneuInfo() || {};
      return Boolean(info.runtimeInstalled) && Array.isArray(info.downloadedModels) && info.downloadedModels.length > 0;
    };
    const isAnyOverlayOpen = () => Boolean(settingsView || subTuneOpen);

    const subModeShortName = (mode) => {
      switch (mode) {
        case 'bilingual': return 'Song ngữ';
        case 'translated': return 'Tiếng Việt';
        case 'original': return 'Phụ đề gốc';
        default: return 'Tắt';
      }
    };

    const flashStageToast = (msg) => {
      const el = container.querySelector('#tpStageToast');
      if (!el) return;
      el.textContent = msg;
      el.classList.add('show');
      clearTimeout(stageToastTimer);
      stageToastTimer = setTimeout(() => el.classList.remove('show'), 1600);
    };

    const clearDuckRestoreTimer = () => {
      if (duckRestoreTimer) {
        clearTimeout(duckRestoreTimer);
        duckRestoreTimer = null;
      }
    };

    const applyVideoVolume = (v) => {
      if (!v) return;
      const prefs = getPlayerPrefs() || {};
      const duckTarget = prefs.dubDuckMode === 'mute_original' ? 0 : Number(prefs.dubVolume ?? 0.15);
      if (isMuted) {
        v.muted = true;
        v.volume = 0;
      } else {
        v.muted = false;
        v.volume = isDucked ? Math.min(normalVolume, duckTarget) : normalVolume;
      }
      syncVolumeControls();
    };

    const syncVolumeControls = () => {
      const slider = container.querySelector('#tpVolumeSlider');
      const fillEl = container.querySelector('#tpVolFill');
      const thumbEl = container.querySelector('#tpVolThumb');
      const tipEl = container.querySelector('#tpVolTip');
      const muteBtn = container.querySelector('#tpMuteBtn');
      const muteIcon = container.querySelector('#tpMuteIcon');
      const muteTip = container.querySelector('#tpMuteTip');
      const prefs = getPlayerPrefs() || {};
      const duckTarget = prefs.dubDuckMode === 'mute_original' ? 0 : Number(prefs.dubVolume ?? 0.15);
      const effectivePct = isMuted
        ? 0
        : Math.round((isDucked ? Math.min(normalVolume, duckTarget) : normalVolume) * 100);
      if (slider) {
        slider.setAttribute('aria-valuenow', String(effectivePct));
        slider.setAttribute('aria-valuetext', `${effectivePct}%`);
      }
      if (fillEl) fillEl.style.width = `${effectivePct}%`;
      if (thumbEl) thumbEl.style.left = `${effectivePct}%`;
      if (tipEl) {
        tipEl.textContent = !isMuted && isDucked ? `${effectivePct}% (Nền AI)` : `${effectivePct}%`;
        tipEl.classList.toggle('is-ducked', Boolean(!isMuted && isDucked));
      }
      const iconSvg = (isMuted || effectivePct === 0)
        ? ICONS.volMute
        : (effectivePct < 50 ? ICONS.volLow : ICONS.volHigh);
      if (muteIcon) muteIcon.innerHTML = iconSvg;
      else if (muteBtn) muteBtn.innerHTML = iconSvg;
      if (muteTip) muteTip.textContent = (isMuted || effectivePct === 0) ? 'Bật tiếng (m)' : 'Tắt tiếng (m)';
      if (muteBtn) muteBtn.setAttribute('aria-label', (isMuted || effectivePct === 0) ? 'Bật tiếng (m)' : 'Tắt tiếng (m)');
    };

    const syncControlBarState = () => {
      const cuesReady = hasSubCues();
      const subBtn = container.querySelector('#tpSubBtn');
      const subTip = container.querySelector('#tpSubTip');
      if (subBtn) {
        const available = !subLoading && cuesReady;
        const active = available && subMode !== 'off';
        subBtn.classList.toggle('is-unavailable', !available);
        subBtn.classList.toggle('is-on', active);
        subBtn.setAttribute('aria-disabled', available ? 'false' : 'true');
        const tipText = subLoading
          ? 'Đang kiểm tra phụ đề…'
          : (!cuesReady
            ? 'Video chưa có phụ đề'
            : (active ? `Phụ đề: ${subModeShortName(subMode)} (c)` : 'Bật phụ đề (c)'));
        if (subTip) subTip.textContent = tipText;
        subBtn.setAttribute('aria-label', tipText);
      }

      const dubBtn = container.querySelector('#tpDubBtn');
      const dubTip = container.querySelector('#tpDubTip');
      if (dubBtn) {
        const available = !subLoading && cuesReady;
        const active = available && dubEnabled;
        dubBtn.classList.toggle('is-unavailable', !available);
        dubBtn.classList.toggle('is-dub-on', active);
        dubBtn.setAttribute('aria-disabled', available ? 'false' : 'true');
        const tipText = subLoading
          ? 'Đang kiểm tra phụ đề…'
          : (!cuesReady
            ? 'Chưa có phụ đề để thuyết minh'
            : (active ? 'Thuyết minh AI: Đang bật' : 'Bật Thuyết minh AI'));
        if (dubTip) dubTip.textContent = tipText;
        dubBtn.setAttribute('aria-label', tipText);
      }

      const gearBadge = container.querySelector('#tpGearBadge');
      if (gearBadge) {
        gearBadge.textContent = `${playbackRate}×`;
        gearBadge.classList.toggle('hidden', playbackRate === 1.0);
      }

      const fsIcon = container.querySelector('#tpFullscreenIcon');
      const fsTip = container.querySelector('#tpFullscreenTip');
      const isFs = typeof document !== 'undefined' && Boolean(document.fullscreenElement);
      if (fsIcon) fsIcon.innerHTML = isFs ? ICONS.fullscreenExit : ICONS.fullscreenEnter;
      if (fsTip) fsTip.textContent = isFs ? 'Thoát toàn màn hình (f)' : 'Toàn màn hình (f)';

      const theaterBtn = container.querySelector('#tpTheaterBtn');
      const theaterTip = container.querySelector('#tpTheaterTip');
      if (theaterBtn) {
        theaterBtn.classList.toggle('is-on', theaterMode);
        theaterBtn.setAttribute('aria-pressed', String(theaterMode));
      }
      if (theaterTip) theaterTip.textContent = theaterMode ? 'Thoát chế độ rạp (t)' : 'Chế độ rạp (t)';

      const subTuneBtn = container.querySelector('#tpSubTuneBtn');
      if (subTuneBtn) {
        subTuneBtn.classList.toggle('is-blue', subTuneOpen);
        subTuneBtn.classList.toggle('is-open', subTuneOpen);
        subTuneBtn.classList.toggle('is-unavailable', !subLoading && !cuesReady);
      }
      const railFontBtn = container.querySelector('#tpFontBtn');
      if (railFontBtn) railFontBtn.classList.toggle('is-on', subTuneOpen);

      const immersive = theaterMode || isFs;
      container.classList?.toggle('is-immersive', immersive);
      const exitLabel = container.querySelector('#tpExitLabel');
      if (exitLabel) exitLabel.textContent = theaterMode ? 'Thoát rạp' : 'Thoát toàn màn hình';

      const layoutEl = container.querySelector('.theater-layout');
      const cueBody = container.querySelector('#tpDrawerBody');
      const wasClosed = Boolean(layoutEl?.classList.contains?.('is-rail-collapsed'));
      // display:none drops the list position, so carry it across close/open.
      if (theaterRailCollapsed && !wasClosed) railScrollTop = cueBody?.scrollTop || 0;
      layoutEl?.classList.toggle('is-rail-collapsed', theaterRailCollapsed);
      if (!theaterRailCollapsed && wasClosed && cueBody) {
        cueBody.scrollTop = railScrollTop;
        if (typeof requestAnimationFrame === 'function') requestAnimationFrame(() => { cueBody.scrollTop = railScrollTop; });
      }
      container.querySelectorAll('[data-tp-rail-open]').forEach((b) => b.classList.toggle('hidden', !theaterRailCollapsed));

      onTheaterModeChange?.(theaterMode);
    };

    const getStageVideoRect = () => {
      const stage = container.querySelector('#tpStage');
      const v = container.querySelector('#tpVideo');
      const rect = layoutBox(stage);
      return computeRenderedVideoRect(rect, v?.videoWidth, v?.videoHeight);
    };

    const getEffectiveFontSize = () => {
      const vRect = getStageVideoRect();
      const isFs = typeof document !== 'undefined' && Boolean(document.fullscreenElement);
      return computeScaledFontSize(fontSize, vRect.width, theaterMode || isFs);
    };

    const persistSubLayout = (prefsPatch = null) => {
      const key = speedKey(currentItem, currentSeries);
      if (key) {
        saveSubLayoutMemory(key, {
          fontSize,
          subBgMode,
          subPosX,
          ...(subPosManual ? { subPosY } : {}),
          hardsubMaskOn,
        });
      }
      if (onSavePrefs) {
        onSavePrefs(prefsPatch || {
          fontSize,
          subBgMode,
          subPosX,
          subPosY,
          subAutoAlignHardsub: hardsubMaskOn,
        });
      }
    };

    const clampSubY = (value, minimum = 18) => {
      const height = container.querySelector('#tpSubOverlay')?.offsetHeight || 0;
      const videoHeight = getStageVideoRect().height;
      const maximum = videoHeight > 0 ? Math.min(96, 100 - height * 50 / videoHeight) : 96;
      return Math.max(minimum, Math.min(Math.max(minimum, maximum), value));
    };

    const hardsubCenterY = (box) => 100 - Number(box.bottomPct ?? 12) - Number(box.heightPct ?? 12) * 0.5;

    const alignSubToHardsub = () => {
      const box = subBundle?.hardsubBox;
      if (hardsubMaskOn && !subPosManual && box) {
        subPosY = clampSubY(hardsubCenterY(box));
      }
    };

    const syncSubOverlayGeometry = () => {
      const box = container.querySelector('#tpSubOverlay');
      const stage = container.querySelector('#tpStage');
      const stageRect = layoutBox(stage);
      const vRect = getStageVideoRect();
      const sw = Math.max(1, Number(stageRect?.width) || vRect.width || 880);
      const sh = Math.max(1, Number(stageRect?.height) || vRect.height || 495);

      const pxX = vRect.left + (subPosX / 100) * vRect.width;
      const pxY = vRect.top + (clampSubY(subPosY) / 100) * vRect.height;

      if (box) {
        box.style.left = `${((pxX / sw) * 100).toFixed(2)}%`;
        box.style.top = `${((pxY / sh) * 100).toFixed(2)}%`;
        box.style.maxWidth = `${Math.round(vRect.width * 0.88)}px`;
        box.classList.remove('bg-transparent', 'bg-blur', 'bg-solid');
        box.classList.add(`bg-${subBgMode}`);
        box.classList.toggle('is-adjusting', subTuneOpen);
        box.classList.toggle('is-hardsub-aligned', hardsubMaskOn);
      }
    };

    let pipBundle = null;
    let pipMode = null;
    const syncPipTextTrack = () => {
      const v = container.querySelector('#tpVideo');
      if (!v || typeof v.addTextTrack !== 'function') return;
      if (!pipTrack) {
        pipTrack = v.addTextTrack('captions', 'Tiếng Việt', 'vi');
        pipTrack.mode = 'disabled';
        pipBundle = null;
        pipMode = null;
      }
      if (pipBundle === subBundle && pipMode === subMode) return;
      pipBundle = subBundle;
      pipMode = subMode;
      const previousMode = pipTrack.mode;
      pipTrack.mode = 'hidden';
      while (pipTrack.cues && pipTrack.cues.length > 0) {
        pipTrack.removeCue(pipTrack.cues[0]);
      }
      pipTrack.mode = previousMode;
      const CueCtor = typeof VTTCue !== 'undefined' ? VTTCue : null;
      if (!CueCtor || !hasSubCues() || subMode === 'off') return;
      for (const c of subBundle.cues) {
        const start = Math.max(0, (Number(c.startMs) || 0) / 1000);
        const end = Math.max(start + 0.2, (Number(c.endMs) || 0) / 1000);
        const txt = subMode === 'original'
          ? (c.original || '')
          : subMode === 'translated'
            ? (c.translated || c.original || '')
            : [c.translated, c.original && c.original !== c.translated ? c.original : ''].filter(Boolean).join('\n');
        if (txt) {
          try { pipTrack.addCue(new CueCtor(start, end, txt)); } catch {}
        }
      }
    };

    const renderSubPopover = () => {
      const pop = container.querySelector('#tpSubPop');
      syncRailMenu();
      const deck = container.querySelector('.tp-deck');
      if (deck) deck.classList.toggle('menu-open', isAnyOverlayOpen());
      if (!pop) return;
      pop.classList.toggle('hidden', !subTuneOpen);
      if (!subTuneOpen) {
        syncSubOverlayGeometry();
        return;
      }
      const effPx = getEffectiveFontSize();
      const presets = FONT_SIZES;
      const hasOcrBox = Boolean(subBundle?.hardsubBox);
      const xLabel = Math.abs(subPosX - 50) < 2 ? 'Giữa' : `${Math.round(subPosX)}%`;
      const scrollTop = pop.querySelector?.('.pop-body')?.scrollTop || 0;
      pop.innerHTML = `
        <div class="pop-hd">
          <div class="pop-hdl">
            <span class="pop-title">Phụ đề &amp; Đè Hardsub</span>
          </div>
          <span class="tag ${hasOcrBox ? 'tok' : 'ta'}">${hasOcrBox ? 'Khớp OCR' : 'Tuỳ chỉnh'}</span>
          <button class="btn-ghost btn-xs" type="button" data-tp-rail-menu-close aria-label="Đóng cài đặt">×</button>
        </div>
        <div class="pop-body">
          <div class="seg" role="group" aria-label="Chế độ phụ đề">
            ${[
              { id: 'bilingual', label: 'Song ngữ' },
              { id: 'translated', label: 'Chỉ Việt' },
              { id: 'original', label: 'Chỉ Gốc' },
              { id: 'off', label: 'Tắt' },
            ].map((m) => `<button type="button" class="${subMode === m.id ? 'active' : ''}" data-tp-ssub="${m.id}">${m.label}</button>`).join('')}
          </div>
          <div class="pop-sec">
            <div class="pop-lr">
              <span class="pop-lbl">Cỡ chữ (Tự giãn theo khung)</span>
              <span class="pop-val num">${fontSize}px${effPx !== fontSize ? ` → ${effPx}px` : ''}</span>
            </div>
            <div class="range-r">
              <span class="redge num">${FONT_SIZE_MIN}</span>
              <input id="tpFontRange" type="range" min="${FONT_SIZE_MIN}" max="${FONT_SIZE_MAX}" step="2" value="${fontSize}" aria-label="Cỡ chữ phụ đề" />
              <span class="redge num">${FONT_SIZE_MAX}</span>
            </div>
            <div class="chip-row">
              ${presets.map((f) => `<button type="button" class="chip${fontSize === f ? ' active' : ''}" data-tp-sfont="${f}">${f}</button>`).join('')}
            </div>
          </div>
          <div class="pop-sec">
            <span class="pop-lbl">Nền khung chữ</span>
            <div class="seg">
              ${[
                { id: 'transparent', label: 'Trong suốt' },
                { id: 'blur', label: 'Kính mờ' },
                { id: 'solid', label: 'Nền đặc' },
              ].map((b) => `<button type="button" class="${subBgMode === b.id ? 'active' : ''}" data-tp-sbg="${b.id}">${b.label}</button>`).join('')}
            </div>
          </div>
          <div class="pop-sec">
            <div class="pop-lr">
              <span class="pop-lbl">Tự canh hardsub</span>
              <button id="tpHardsubMaskToggle" class="sw${hardsubMaskOn ? ' on' : ''}" type="button"><i></i><span>${hardsubMaskOn ? 'Đang bật' : 'Đã tắt'}</span></button>
            </div>
          </div>
          <div class="pos-row">
            <span class="pos-tx num">X: ${xLabel} · Y: ${Math.round(subPosY)}% (Theo Kênh)</span>
            <button id="tpResetSubPosBtn" class="btn-xs" type="button">↺ Đặt lại</button>
          </div>
        </div>`;
      const body = pop.querySelector?.('.pop-body');
      if (body) body.scrollTop = scrollTop;
      syncSubOverlayGeometry();
    };

    const syncRailMenu = () => {
      const railSettings = settingsView === 'dubbing' || settingsView === 'fontsize';
      const open = Boolean(railSettings || subTuneOpen);
      const rail = container.querySelector('.tp-rail-open');
      const stage = container.querySelector('#tpStage');
      const menu = container.querySelector('#tpRailMenu');
      const settings = container.querySelector('#tpSettingsMenu');
      const settingsDestination = railSettings ? menu : stage;
      const floating = Boolean(stage && (theaterMode || document.fullscreenElement));
      const destination = floating ? stage : rail;
      menu?.classList.toggle('is-floating', floating);
      menu?.classList.toggle('is-visible', open);
      rail?.classList.toggle('has-menu', open && !floating);
      if (open && !floating && theaterRailCollapsed) {
        setRailClosed(false);
      }
      if (menu && destination && menu.parentNode !== destination) {
        const body = container.querySelector(settingsView ? '#tpSettingsMenu' : '#tpSubPop')?.querySelector('.pop-body');
        const menuScroll = settings?.scrollTop || 0;
        const bodyScroll = body?.scrollTop || 0;
        if (floating) destination.appendChild(menu);
        else destination.insertBefore(menu, destination.firstChild);
        if (settings) settings.scrollTop = menuScroll;
        if (body) body.scrollTop = bodyScroll;
      }
      if (settings && settingsDestination && settings.parentNode !== settingsDestination) {
        const scrollTop = settings.scrollTop;
        const body = settings.querySelector?.('.pop-body');
        const bodyScrollTop = body?.scrollTop || 0;
        settingsDestination.appendChild(settings);
        settings.scrollTop = scrollTop;
        if (body) body.scrollTop = bodyScrollTop;
      }
    };

    const renderSettingsMenu = () => {
      const menu = container.querySelector('#tpSettingsMenu');
      const btn = container.querySelector('#tpSettingsBtn');
      const deck = container.querySelector('.tp-deck');
      const isOpen = Boolean(settingsView);
      syncRailMenu();
      if (btn) {
        btn.classList.toggle('is-open', isOpen);
        btn.setAttribute('aria-expanded', String(isOpen));
      }
      if (deck) deck.classList.toggle('menu-open', isAnyOverlayOpen());
      if (!menu) return;
      menu.classList.toggle('is-open', isOpen);
      menu.classList.toggle('is-wide', settingsView === 'dubbing');
      if (!isOpen) return;

      const scrollTop = menu.scrollTop;
      const bodyScrollTop = menu.querySelector?.('.pop-body')?.scrollTop || 0;

      try {
      const cuesReady = hasSubCues();
      const prefs = getPlayerPrefs() || {};
      const duckVal = prefs.dubDuckMode === 'mute_original' ? 0 : Number(prefs.dubVolume ?? 0.15);

      if (settingsView === 'root') {
        const rateText = playbackRate === 1.0 ? 'Chuẩn' : `${playbackRate}×`;
        const ccText = subLoading ? 'Đang tải…' : (cuesReady ? subModeShortName(subMode) : 'Chưa có phụ đề');
        const dubText = !cuesReady
          ? 'Cần phụ đề'
          : (dubEnabled ? `Bật · Nền ${Math.round(duckVal * 100)}%` : 'Tắt');
        menu.innerHTML = `
          <button class="tpm-row" type="button" data-tp-snav="speed">
            <span class="tpm-row-left">${ICONS.speed}<span>Tốc độ phát</span></span>
            <span class="tpm-row-right"><span>${rateText}</span>${ICONS.chevron}</span>
          </button>
          <button class="tpm-row${cuesReady || hasSigns() ? '' : ' is-disabled'}" type="button" data-tp-snav="${cuesReady || hasSigns() ? 'subtitles' : ''}">
            <span class="tpm-row-left">${ICONS.cc}<span>Phụ đề / CC</span></span>
            <span class="tpm-row-right"><span>${ccText}</span>${cuesReady || hasSigns() ? ICONS.chevron : ''}</span>
          </button>
          <button class="tpm-row${cuesReady ? '' : ' is-disabled'}" type="button" data-tp-snav="${cuesReady ? 'fontsize' : ''}">
            <span class="tpm-row-left">${ICONS.font}<span>Cỡ chữ &amp; Đè Hardsub</span></span>
            <span class="tpm-row-right"><span>${cuesReady ? `${fontSize}px` : '—'}</span>${cuesReady ? ICONS.chevron : ''}</span>
          </button>
          <button class="tpm-row${cuesReady ? '' : ' is-disabled'}" type="button" data-tp-snav="${cuesReady ? 'dubbing' : ''}">
            <span class="tpm-row-left">${ICONS.dub}<span>Thuyết minh AI</span></span>
            <span class="tpm-row-right"><span>${dubText}</span>${cuesReady ? ICONS.chevron : ''}</span>
          </button>`;
        return;
      }

      if (settingsView === 'speed') {
        menu.innerHTML = `
          <div class="tpm-header">
            <button class="tpm-back-btn" type="button" data-tp-snav="root" aria-label="Quay lại">${ICONS.back}</button>
            <span class="tpm-title">Tốc độ phát</span>
          </div>
          ${PLAYBACK_RATES.map((r) => `
            <button class="tpm-opt${playbackRate === r ? ' selected' : ''}" type="button" data-tp-srate="${r}">
              <span class="tpm-check">${playbackRate === r ? ICONS.check : ''}</span>
              <span>${r === 1.0 ? 'Chuẩn (1×)' : `${r}×`}</span>
            </button>`).join('')}`;
        return;
      }

      if (settingsView === 'subtitles') {
        const modes = [
          { id: 'bilingual', label: 'Song ngữ (Tiếng Việt + Gốc)' },
          { id: 'translated', label: 'Chỉ Tiếng Việt' },
          { id: 'original', label: 'Chỉ Phụ đề gốc' },
          { id: 'off', label: 'Tắt phụ đề' },
        ];
        menu.innerHTML = `
          <div class="tpm-header">
            <button class="tpm-back-btn" type="button" data-tp-snav="root" aria-label="Quay lại">${ICONS.back}</button>
            <span class="tpm-title">Phụ đề / CC (${subBundle?.cues?.length || 0} câu)</span>
          </div>
          ${modes.map((m) => `
            <button class="tpm-opt${subMode === m.id ? ' selected' : ''}" type="button" data-tp-ssub="${m.id}">
              <span class="tpm-check">${subMode === m.id ? ICONS.check : ''}</span>
              <span>${m.label}</span>
            </button>`).join('')}
          <div class="tpm-header"><span class="tpm-title">Chữ cảnh</span></div>
          ${[['blend', 'Hòa vào phim'], ['box', 'Hộp che']].map(([value, label]) => `
            <button class="tpm-opt${signStyle === value ? ' selected' : ''}" type="button" data-tp-sign-style="${value}">
              <span class="tpm-check">${signStyle === value ? ICONS.check : ''}</span><span>${label}</span>
            </button>`).join('')}`;
        return;
      }

      if (settingsView === 'fontsize') {
        menu.innerHTML = `
          <div class="tpm-header">
            <span class="tpm-title">Cỡ chữ phụ đề</span>
            <button class="btn-ghost btn-xs" type="button" data-tp-rail-menu-close aria-label="Đóng cài đặt">×</button>
          </div>
          ${FONT_SIZES.map((px) => `
            <button class="tpm-opt${fontSize === px ? ' selected' : ''}" type="button" data-tp-sfont="${px}">
              <span class="tpm-check">${fontSize === px ? ICONS.check : ''}</span>
              <span>${px}px</span>
            </button>`).join('')}`;
        return;
      }

      if (settingsView === 'dubbing') {
        const vn = getVieneuInfo() || {};
        const vnReady = isVieneuReady();
        const customVoices = Array.isArray(vn.customVoices) ? vn.customVoices : [];
        const curVoice = prefs.dubVoice || 'vi-VN-HoaiMyNeural';
        const isMulti = Boolean(prefs.multiVoice);
        const curMale = prefs.dubMaleVoice || 'vieneu:Hải Đăng';
        const curFemale = prefs.dubFemaleVoice || 'vieneu:Ngọc Huyền';
        const curSpeed = Number(prefs.dubSpeed || 1.0);
        const vnStatusText = !vn.runtimeInstalled
          ? 'Chưa cài Runtime'
          : (!(vn.downloadedModels?.length) ? 'Chưa tải Model' : `${vn.downloadedModels[0]} đã cài`);

        const maleChoices = [
          ...EDGE_VOICES.filter((v) => v.gender === 'Nam'),
          ...(vnReady ? [
            ...customVoices.map((cv) => ({ id: `vieneu:custom:${cv.id}`, name: cv.name })),
            ...VIENEU_PRESET_VOICES.filter((v) => v.gender === 'Nam'),
          ] : []),
        ];
        const femaleChoices = [
          ...EDGE_VOICES.filter((v) => v.gender === 'Nữ'),
          ...(vnReady ? [
            ...customVoices.map((cv) => ({ id: `vieneu:custom:${cv.id}`, name: cv.name })),
            ...VIENEU_PRESET_VOICES.filter((v) => v.gender === 'Nữ'),
          ] : []),
        ];

        const renderVoiceRow = (v, missing = false) => {
          const isSel = curVoice === v.id;
          const isTry = previewVoiceId === v.id;
          const isLoad = previewLoadingId === v.id;
          return `
            <div class="v-row${isSel ? ' selected' : ''}${missing ? ' is-miss' : ''}" data-tp-svoice="${missing ? '' : escapeHtml(v.id)}">
              <div class="vrl">
                <span class="vn">${escapeHtml(v.name)}</span>
                <span class="tag ${v.gCls}">${escapeHtml(v.gender)}</span>
                <span class="vm">${escapeHtml(v.meta)}</span>
              </div>
              ${missing
                ? '<button class="tag tw" type="button" data-tp-open-ai-settings>Chưa cài</button>'
                : `<button class="v-try${isTry ? ' is-playing' : ''}" type="button" data-tp-try-voice="${escapeHtml(v.id)}">${isLoad ? 'Đang nạp…' : (isTry ? 'Dừng' : 'Nghe thử')}</button>`}
            </div>`;
        };

        menu.innerHTML = `
          <div class="pop-hd">
            <div class="pop-hdl">
              <span class="pop-title">Thuyết minh AI</span>
            </div>
            <button class="sw${dubEnabled ? ' on' : ''}" type="button" data-tp-sdub-toggle="1"><i></i><span>${dubEnabled ? 'Đang bật' : 'Đang tắt'}</span></button>
            <button class="btn-ghost btn-xs" type="button" data-tp-rail-menu-close aria-label="Đóng cài đặt">×</button>
          </div>
          <div class="pop-body">
            <div class="seg" role="tablist" aria-label="Chế độ phân vai">
              <button type="button" class="${!isMulti ? 'active' : ''}" data-tp-smultivoice="0">Một giọng</button>
              <button type="button" class="${isMulti ? 'active' : ''}" data-tp-smultivoice="1">Nhiều giọng (Nam/Nữ)</button>
            </div>
            <div class="pair-grid${isMulti ? '' : ' hidden'}">
              <div class="pair-box">
                <span class="pop-lbl">Giọng Nữ (F)</span>
                <div class="pair-r">
                  <select id="tpFemaleVoiceSelect" class="pair-sel" aria-label="Chọn giọng nữ">
                    ${femaleChoices.map((o) => `<option value="${escapeHtml(o.id)}"${curFemale === o.id ? ' selected' : ''}>${escapeHtml(o.name)}</option>`).join('')}
                  </select>
                  <button class="mplay${previewVoiceId === curFemale ? ' is-playing' : ''}" type="button" data-tp-try-voice="${escapeHtml(curFemale)}" aria-label="Nghe thử giọng nữ">${previewVoiceId === curFemale ? ICONS.stopSmall : ICONS.playSmall}</button>
                </div>
              </div>
              <div class="pair-box">
                <span class="pop-lbl">Giọng Nam (M)</span>
                <div class="pair-r">
                  <select id="tpMaleVoiceSelect" class="pair-sel" aria-label="Chọn giọng nam">
                    ${maleChoices.map((o) => `<option value="${escapeHtml(o.id)}"${curMale === o.id ? ' selected' : ''}>${escapeHtml(o.name)}</option>`).join('')}
                  </select>
                  <button class="mplay${previewVoiceId === curMale ? ' is-playing' : ''}" type="button" data-tp-try-voice="${escapeHtml(curMale)}" aria-label="Nghe thử giọng nam">${previewVoiceId === curMale ? ICONS.stopSmall : ICONS.playSmall}</button>
                </div>
              </div>
            </div>
            <div class="pop-sec">
              <div class="vg-hd"><span>Edge Neural · Online</span><span class="tag tok">Sẵn sàng</span></div>
              <div class="v-list">${EDGE_VOICES.map((v) => renderVoiceRow(v, false)).join('')}</div>
              <div class="vg-hd"><span>VieNeu-TTS · Offline trên máy</span><span class="tag ${vnReady ? 'tok' : 'tw'}">${escapeHtml(vnStatusText)}</span></div>
              <div class="v-list">
                ${customVoices.map((cv) => renderVoiceRow({ id: `vieneu:custom:${cv.id}`, name: cv.name, gender: 'Riêng', gCls: 'ta', meta: 'Custom Voice' }, !vnReady)).join('')}
                ${VIENEU_PRESET_VOICES.slice(0, 3).map((v) => renderVoiceRow(v, !vnReady)).join('')}
              </div>
              <div class="vg-hd"><span>Hệ thống (macOS / Trình duyệt)</span><span class="tag tok">0 MB</span></div>
              <div class="v-list">${renderVoiceRow({ id: 'browser', name: 'Giọng hệ thống (vi-VN)', gender: 'Tự động', gCls: 'ta', meta: 'Offline · speechSynthesis' }, false)}</div>
            </div>
            <div class="pop-sec">
              <div class="pop-lr"><span class="pop-lbl">Tốc độ đọc</span><span class="pop-val num">${curSpeed}×</span></div>
              <div class="chip-row">
                ${DUB_SPEEDS.map((r) => `<button type="button" class="chip${Math.abs(curSpeed - r) < 0.02 ? ' active' : ''}" data-tp-sdubspeed="${r}">${r}×</button>`).join('')}
              </div>
            </div>
            <div class="pop-sec">
              <span class="pop-lbl">Âm nền video gốc</span>
              <div class="seg">
                ${[
                  { val: 0, mode: 'mute_original', label: '0% Tắt gốc' },
                  { val: 0.15, mode: 'duck', label: '15% Hạ nhỏ' },
                  { val: 0.30, mode: 'duck', label: '30% Hạ vừa' },
                ].map((d) => {
                  const isSel = d.val === 0
                    ? prefs.dubDuckMode === 'mute_original'
                    : (prefs.dubDuckMode !== 'mute_original' && Math.abs(duckVal - d.val) < 0.02);
                  return `<button type="button" class="${isSel ? 'active' : ''}" data-tp-sduck="${d.val}" data-tp-sduck-mode="${d.mode}">${d.label}</button>`;
                }).join('')}
              </div>
            </div>
          </div>`;
      }
      } finally {
        menu.scrollTop = scrollTop;
        const body = menu.querySelector?.('.pop-body');
        if (body) body.scrollTop = bodyScrollTop;
      }
    };

    const stopPreviewVoice = () => {
      previewVoiceId = '';
      previewLoadingId = '';
      if (previewAudioEl) {
        try {
          previewAudioEl.onended = null;
          previewAudioEl.onerror = null;
          previewAudioEl.pause();
          previewAudioEl.removeAttribute('src');
          previewAudioEl.load();
        } catch {}
      }
      if (typeof window !== 'undefined' && window.speechSynthesis) {
        try { window.speechSynthesis.cancel(); } catch {}
      }
    };

    const previewVoice = async (voice) => {
      if (!voice) return;
      if (previewVoiceId === voice || previewLoadingId === voice) {
        stopPreviewVoice();
        renderSettingsMenu();
        return;
      }
      stopDub(false);
      stopPreviewVoice();
      const sample = 'Xin chào, đây là giọng đọc thử cho trình phát Theater.';
      if (voice === 'browser') {
        if (typeof window !== 'undefined' && window.speechSynthesis && typeof SpeechSynthesisUtterance !== 'undefined') {
          previewVoiceId = voice;
          renderSettingsMenu();
          const u = new SpeechSynthesisUtterance(sample);
          u.lang = 'vi-VN';
          u.rate = Number(getPlayerPrefs()?.dubSpeed || 1.0);
          u.onend = () => { if (previewVoiceId === voice) { previewVoiceId = ''; renderSettingsMenu(); } };
          u.onerror = () => { if (previewVoiceId === voice) { previewVoiceId = ''; renderSettingsMenu(); } };
          window.speechSynthesis.speak(u);
        } else {
          flashStageToast('Trình duyệt không hỗ trợ giọng hệ thống');
        }
        return;
      }
      previewLoadingId = voice;
      renderSettingsMenu();
      try {
        const url = `${getServerBase()}/tts?text=${encodeURIComponent(sample)}&voice=${encodeURIComponent(voice)}&rate=%2B0%25`;
        const resp = await fetch(url);
        if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
        const blob = await resp.blob();
        if (previewLoadingId !== voice) return;
        const blobUrl = URL.createObjectURL(blob);
        if (!previewAudioEl) previewAudioEl = new Audio();
        previewAudioEl.src = blobUrl;
        previewLoadingId = '';
        previewVoiceId = voice;
        renderSettingsMenu();
        previewAudioEl.onended = () => {
          URL.revokeObjectURL(blobUrl);
          if (previewVoiceId === voice) { previewVoiceId = ''; renderSettingsMenu(); }
        };
        previewAudioEl.onerror = () => {
          URL.revokeObjectURL(blobUrl);
          if (previewVoiceId === voice) { previewVoiceId = ''; renderSettingsMenu(); }
        };
        await previewAudioEl.play();
      } catch {
        previewLoadingId = '';
        previewVoiceId = '';
        flashStageToast('Không phát được giọng đọc thử');
        renderSettingsMenu();
      }
    };

    const stopDub = (resetIdx = false) => {
      speakSeq += 1;
      clearDuckRestoreTimer();
      if (resetIdx) lastSpokenIdx = -1;
      if (dubAudioEl) {
        try {
          dubAudioEl.onended = null;
          dubAudioEl.onerror = null;
          dubAudioEl.pause();
          dubAudioEl.removeAttribute('src');
          dubAudioEl.load();
        } catch {}
      }
      if (typeof window !== 'undefined' && window.speechSynthesis) {
        try { window.speechSynthesis.cancel(); } catch {}
      }
      isDucked = false;
      applyVideoVolume(container.querySelector('#tpVideo'));
    };

    const teardownMedia = () => {
      motion.cancel();
      externalCleanup?.();
      externalCleanup = null;
      subtitlePoll?.stop();
      subtitlePoll = null;
      mediaLoadSeq += 1;
      const signVideo = container.querySelector('#tpVideo');
      if (signFrameCallback != null) signVideo?.cancelVideoFrameCallback?.(signFrameCallback);
      signFrameCallback = null;
      signClient?.destroy?.();
      signClient = null;
      signFontsNotified = false;
      teardownSignPreload();
      signSettledKeys.clear();
      signStates.clear();
      signPixelDisabled = false;
      signLastSample = 0;
      signSampleCanvas = null;
      clearTimeout(seekTimer);
      pendingSeekTarget = null;
      clearTimeout(videoClickTimer);
      clearTimeout(controlsTimer);
      clearTimeout(feedbackTimer);
      clearTimeout(volPeekTimer);
      clearTimeout(stageToastTimer);
      settingsView = null;
      subTuneOpen = false;
      isVolDragging = false;
      isSubDragging = false;
      suppressNextVideoClick = false;
      pipTrack = null;
      stageResizeObserver?.disconnect();
      stageResizeObserver = null;
      cueResizeObserver?.disconnect();
      cueResizeObserver = null;
      stopPreviewVoice();
      stopDub(true);
      clearAutoNextTimer();
      if (activeRaf) {
        cancelAnimationFrame(activeRaf);
        activeRaf = null;
      }
      container.querySelectorAll('video').forEach((v) => {
        try {
          v.onloadedmetadata = null;
          v.onplay = null;
          v.onpause = null;
          v.onloadstart = v.onwaiting = v.onstalled = null;
          v.oncanplay = v.onseeked = v.onplaying = v.onerror = null;
          v.ontimeupdate = null;
          v.onseeking = null;
          v.onended = null;
          v.onenterpictureinpicture = v.onleavepictureinpicture = null;
          v.pause();
          v.muted = true;
          v.removeAttribute('src');
          v.load();
        } catch {}
      });
    };

    const clearAutoNextTimer = () => {
      if (nextCountdownTimer) {
        clearInterval(nextCountdownTimer);
        nextCountdownTimer = null;
      }
      const overlay = container.querySelector('#tpNextOverlay');
      if (overlay) overlay.classList.add('hidden');
    };

    const persistProgress = async (force = false) => {
      const v = container.querySelector('#tpVideo');
      if (!v || !currentItem?.videoId || currentItem.streamUrl) return;
      const item = currentItem;
      const now = Date.now();
      if (!force && now - lastSavedAt < 5000) return;
      const dur = Number(v.duration) || Number(currentItem.durationSec) || 0;
      const pos = Number(v.currentTime) || 0;
      if (pos <= 0 || !Number.isFinite(pos)) return;
      lastSavedAt = now;
      try {
        const saved = await invokeCmd('save_playback_progress', {
          videoId: item.videoId,
          positionSec: pos,
          durationSec: dur,
        });
        item.playback = saved;
        if (onProgressSaved) onProgressSaved(item.videoId, saved);
      } catch {}
    };

    const resolveCueVoice = (cue) => {
      const prefs = getPlayerPrefs() || {};
      const vnReady = isVieneuReady();
      let voice = prefs.dubVoice || 'vi-VN-HoaiMyNeural';
      if (prefs.multiVoice) {
        let sp = String(cue?.speaker || '');
        const ov = subBundle?.speakerOverrides?.[sp];
        if (ov && ov.startsWith('merge:')) sp = ov.slice('merge:'.length);
        const direct = subBundle?.speakerOverrides?.[sp];
        if (direct && !direct.startsWith('merge:')) {
          voice = direct;
        } else {
          const upper = sp.toUpperCase();
          const gender = String(cue?.gender || '').toLowerCase();
          if (upper.startsWith('M:') || gender === 'male' || gender === 'm') {
            voice = prefs.dubMaleVoice || 'vieneu:Hải Đăng';
          } else if (upper.startsWith('F:') || gender === 'female' || gender === 'f') {
            voice = prefs.dubFemaleVoice || 'vieneu:Ngọc Huyền';
          }
        }
      }
      if (voice.startsWith('vieneu:') && !vnReady) {
        const sp = String(cue?.speaker || '').toUpperCase();
        return sp.startsWith('M:') ? 'vi-VN-NamMinhNeural' : 'vi-VN-HoaiMyNeural';
      }
      return voice;
    };

    const prepareBatchAhead = async (startIdx) => {
      if (!subBundle?.cues?.length || prepareInFlight || startIdx + 6 < preparedUpTo) return;
      const prefs = getPlayerPrefs() || {};
      const voice = resolveCueVoice(subBundle.cues[startIdx]);
      if (voice === 'browser') return;
      const from = Math.max(0, startIdx);
      const to = Math.min(subBundle.cues.length, from + 20);
      const texts = [];
      for (let i = from; i < to; i += 1) {
        const t = subBundle.cues[i]?.translated?.trim();
        if (t) texts.push(t);
      }
      if (!texts.length) return;
      prepareInFlight = true;
      try {
        await fetch(`${getServerBase()}/tts/prepare`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ texts, voice, rate: '+0%' }),
        });
        preparedUpTo = to;
      } catch {}
      prepareInFlight = false;
    };

    const speakCue = async (cue, idx) => {
      const text = cue?.translated?.trim();
      if (!text) return;
      const v = container.querySelector('#tpVideo');
      if (!v || v.paused || !dubEnabled) return;

      const seq = ++speakSeq;
      clearDuckRestoreTimer();
      // Pause any currently playing TTS immediately before async fetch so cues never overlap.
      if (dubAudioEl) {
        try {
          dubAudioEl.onended = null;
          dubAudioEl.onerror = null;
          dubAudioEl.pause();
        } catch {}
      }

      const prefs = getPlayerPrefs() || {};
      const voice = resolveCueVoice(cue);
      const rateNum = computeDubRate(text, cue, v.playbackRate, prefs.dubSpeed || 1.0);

      if (voice === 'browser') {
        if (typeof window !== 'undefined' && window.speechSynthesis && typeof SpeechSynthesisUtterance !== 'undefined') {
          try { window.speechSynthesis.cancel(); } catch {}
          isDucked = true;
          applyVideoVolume(v);
          const u = new SpeechSynthesisUtterance(text);
          u.lang = 'vi-VN';
          u.rate = Math.min(2.0, Math.max(0.7, rateNum));
          const restore = () => {
            if (seq !== speakSeq) return;
            clearDuckRestoreTimer();
            duckRestoreTimer = setTimeout(() => {
              if (seq === speakSeq) {
                isDucked = false;
                applyVideoVolume(container.querySelector('#tpVideo'));
              }
            }, 350);
          };
          u.onend = restore;
          u.onerror = restore;
          window.speechSynthesis.speak(u);
        }
        return;
      }

      const pctDelta = Math.round((rateNum - 1) * 100);
      const rateStr = `${pctDelta >= 0 ? '+' : ''}${pctDelta}%`;
      const url = `${getServerBase()}/tts?text=${encodeURIComponent(text)}&voice=${encodeURIComponent(voice)}&rate=${encodeURIComponent(rateStr)}`;

      isDucked = true;
      applyVideoVolume(v);

      try {
        if (!dubAudioEl) dubAudioEl = new Audio();
        if (seq !== speakSeq || !dubEnabled || v.paused) return;
        let blobUrl = ttsCache.get(url);
        if (!blobUrl) {
          const resp = await fetch(url);
          if (!resp.ok) throw new Error('TTS HTTP error');
          const blob = await resp.blob();
          blobUrl = URL.createObjectURL(blob);
          if (ttsCache.size > 40) {
            const firstKey = ttsCache.keys().next().value;
            URL.revokeObjectURL(ttsCache.get(firstKey));
            ttsCache.delete(firstKey);
          }
          ttsCache.set(url, blobUrl);
        }
        if (seq !== speakSeq || !dubEnabled || v.paused) return;
        dubAudioEl.src = blobUrl;
        dubAudioEl.onended = () => {
          if (seq !== speakSeq) return;
          clearDuckRestoreTimer();
          duckRestoreTimer = setTimeout(() => {
            if (seq === speakSeq) {
              isDucked = false;
              applyVideoVolume(container.querySelector('#tpVideo'));
            }
          }, 400);
        };
        await dubAudioEl.play();
        prepareBatchAhead(idx + 1);
      } catch {
        if (seq === speakSeq) {
          isDucked = false;
          applyVideoVolume(v);
        }
      }
    };

    const setStagedPaused = (staged) => {
      isStagedPaused = Boolean(staged);
      const resumeEl = container.querySelector('#tpResumeOverlay');
      if (resumeEl && !isStagedPaused) resumeEl.classList.add('hidden');
    };

    const activeSceneSigns = (video) => (subBundle?.signs || []).filter((sign) => sign.reviewStatus !== 'pending' && sign.reviewStatus !== 'rejected' && sign.translated && video.currentTime * 1000 >= sign.startMs && video.currentTime * 1000 <= sign.endMs);
    const signKey = (sign) => JSON.stringify(sign);
    const sampleSign = (video, sign) => {
      const canvas = signSampleCanvas ||= document.createElement('canvas');
      canvas.width = 48; canvas.height = 27;
      const context = canvas.getContext('2d', { willReadFrequently: true });
      const left = Math.max(0, (Number(sign.xPct) - Number(sign.wPct) * 0.25) / 100);
      const top = Math.max(0, (Number(sign.yPct) - Number(sign.hPct) * 0.25) / 100);
      const right = Math.min(1, (Number(sign.xPct) + Number(sign.wPct) * 1.25) / 100);
      const bottom = Math.min(1, (Number(sign.yPct) + Number(sign.hPct) * 1.25) / 100);
      if (right <= left || bottom <= top) throw new Error('Invalid sign bounds');
      context.drawImage(video, left * video.videoWidth, top * video.videoHeight, (right - left) * video.videoWidth, (bottom - top) * video.videoHeight, 0, 0, 48, 27);
      return context.getImageData(0, 0, 48, 27).data;
    };
    const sampleFullFrame = (video) => {
      const canvas = signSampleCanvas ||= document.createElement('canvas');
      canvas.width = 48; canvas.height = 27;
      const context = canvas.getContext('2d', { willReadFrequently: true });
      context.drawImage(video, 0, 0, 48, 27);
      return context.getImageData(0, 0, 48, 27).data;
    };
    const teardownSignPreload = () => {
      signPreloadSeq += 1;
      clearTimeout(signPreloadTimer);
      signPreloadTimer = null;
      signPreloadBusy = false;
      signPreloadDone.clear();
      signSceneCutAt.clear();
      signTightBoxCache.clear();
      signPreloadLastNow = 0;
      if (signPreloadVideo) {
        try { signPreloadVideo.pause?.(); } catch {}
        try { signPreloadVideo.removeAttribute?.('src'); signPreloadVideo.load?.(); } catch {}
        try { signPreloadVideo.remove?.(); } catch {}
        signPreloadVideo = null;
      }
    };
    const preloadUpcomingSigns = (video) => {
      const blend = typeof window !== 'undefined' ? window.SignBlend : null;
      if (!blend || !currentItem?.localPath || signPixelDisabled || signStyle !== 'blend' || container.classList.contains('tp-mini')) return;
      if (video.ended || video.readyState < 3 || !video.videoWidth || !video.videoHeight) return;
      const now = video.currentTime * 1000;
      const pausedNearStart = video.paused && (subBundle?.signs || []).some((s) => s.reviewStatus !== 'pending' && s.reviewStatus !== 'rejected' && s.translated && now >= s.startMs && now < s.startMs + 250 && !signPreloadDone.has(signKey(s)));
      if (video.paused && !pausedNearStart) return;
      const src = video.currentSrc || video.src;
      if (!src || signPreloadBusy) return;
      if (now + 500 < signPreloadLastNow) signPreloadDone.clear();
      signPreloadLastNow = now;
      const windowEnd = now + 10000;
      const upcoming = (subBundle?.signs || [])
        .filter((s) => s.reviewStatus !== 'pending' && s.reviewStatus !== 'rejected' && s.translated && (pausedNearStart ? (now >= s.startMs && now < s.startMs + 250) : (s.startMs >= now && s.startMs <= windowEnd)))
        .filter((s) => {
          const k = signKey(s);
          return !signPreloadDone.has(k) && !signClient?.cache?.has?.(k);
        })
        .sort((a, b) => a.startMs - b.startMs);
      if (!upcoming.length) return;
      const anchor = upcoming[0];
      const group = upcoming.filter((s) => Math.abs(s.startMs - anchor.startMs) <= 150);
      const probeMs = Math.max(anchor.startMs, Math.min(anchor.endMs - 80, anchor.startMs + 350));
      const generation = mediaLoadSeq;
      const preloadSeq = ++signPreloadSeq;
      signPreloadBusy = true;
      const finish = () => {
        if (preloadSeq !== signPreloadSeq) return;
        clearTimeout(signPreloadTimer);
        signPreloadTimer = null;
        signPreloadBusy = false;
      };
      const markGroupDone = () => {
        if (preloadSeq !== signPreloadSeq) return;
        for (const s of group) signPreloadDone.add(signKey(s));
      };
      try {
        if (!signPreloadVideo) {
          const pv = document.createElement('video');
          pv.muted = true;
          pv.playsInline = true;
          pv.preload = 'auto';
          if (video.crossOrigin) pv.crossOrigin = video.crossOrigin;
          Object.assign(pv.style, {
            position: 'fixed', left: '-9999px', top: '-9999px',
            width: '1px', height: '1px', opacity: '0', pointerEvents: 'none',
          });
          container.appendChild?.(pv);
          signPreloadVideo = pv;
        }
        const pv = signPreloadVideo;
        if (pv.src !== src) pv.src = src;
        const stillValid = () => preloadSeq === signPreloadSeq && generation === mediaLoadSeq && signPreloadVideo === pv && Boolean(currentItem?.localPath) && signStyle === 'blend' && !signPixelDisabled && !container.classList.contains('tp-mini');
        const runSeek = () => {
          if (!stillValid() || video.readyState < 3) { finish(); return; }
          const onSeeked = async () => {
            clearTimeout(signPreloadTimer);
            if (!stillValid() || video.readyState < 3 || !pv.videoWidth || !pv.videoHeight) { finish(); return; }
            await new Promise((r) => (typeof requestAnimationFrame === 'function' ? requestAnimationFrame(r) : setTimeout(r, 16)));
            if (!stillValid() || !pv.videoWidth || !pv.videoHeight) { finish(); return; }
            try {
              signClient ||= new blend.Client();
              const frame = document.createElement('canvas');
              frame.width = 640; frame.height = Math.max(1, Math.round(640 * pv.videoHeight / pv.videoWidth));
              frame.getContext('2d').drawImage(pv, 0, 0, frame.width, frame.height);
              const sources = (subBundle?.signs || []).filter((entry) => probeMs >= entry.startMs && probeMs <= entry.endMs);
              const fullProbe = sampleFullFrame(pv);
              const fullValid = fullProbe.some((v) => v > 0);
              const prepared = [];
              for (const sign of group) {
                if (!stillValid()) break;
                const key = signKey(sign);
                signPreloadDone.add(key);
                if (signClient.cache?.has?.(key)) continue;
                const sample = sampleSign(pv, sign);
                const vertical = Number(sign.hPct) * pv.videoHeight > Number(sign.wPct) * pv.videoWidth * 1.3;
                const [image, classifyImage] = await Promise.all([
                  createImageBitmap(frame),
                  blend.cropClassifyBitmap?.(pv, sign) ?? Promise.resolve(null),
                ]);
                if (!stillValid()) { image.close?.(); classifyImage?.close?.(); break; }
                prepared.push({ sign, key, sample, vertical, image, classifyImage });
              }
              if (anchor.endMs - anchor.startMs >= 300 && fullValid && blend.isSceneCut && blend.isAbruptCut && blend.frameDiff && stillValid()) {
                const seekPv = (ms) => new Promise((resolveSeek) => {
                  const doneSeek = () => { clearTimeout(tId); resolveSeek(true); };
                  const tId = setTimeout(() => { pv.removeEventListener?.('seeked', doneSeek); resolveSeek(false); }, 300);
                  pv.addEventListener?.('seeked', doneSeek, { once: true });
                  pv.currentTime = ms / 1000;
                });
                if (await seekPv(anchor.startMs) && stillValid()) {
                  let lo = anchor.startMs, hi = probeMs;
                  let fullLo = sampleFullFrame(pv), fullHi = fullProbe;
                  if (blend.isSceneCut(fullLo, fullHi)) {
                    while (hi - lo > 45 && stillValid()) {
                      const mid = Math.round((lo + hi) / 2);
                      if (!(await seekPv(mid)) || !stillValid()) break;
                      const fullMid = sampleFullFrame(pv);
                      if (blend.frameDiff(fullLo, fullMid).mean >= blend.frameDiff(fullMid, fullHi).mean) { hi = mid; fullHi = fullMid; }
                      else { lo = mid; fullLo = fullMid; }
                    }
                    if (blend.isAbruptCut(fullLo, fullHi) && stillValid()) {
                      const cutAtMs = Math.round((lo + hi) / 2);
                      for (const sign of group) signSceneCutAt.set(signKey(sign), cutAtMs);
                    }
                  }
                }
              }
              if (video.paused && stillValid()) {
                updateSignFrames(video);
                renderSigns(activeSceneSigns(video), video);
              }
              for (const item of prepared) {
                if (!stillValid()) { item.image.close?.(); item.classifyImage?.close?.(); continue; }
                const { sign, key, sample, vertical, image, classifyImage } = item;
                const result = await signClient.request(image, vertical ? blend.verticalEraseCue(sign, sources) : sign, classifyImage);
                if (!stillValid()) { result?.patch?.close?.(); break; }
                if (result && signClient.put(key, sample, result)) {
                  signSettledKeys.add(key);
                } else if (!result && !vertical && !sign.solidPlate && blend.measureTightSignBox) {
                  const tight = blend.measureTightSignBox(frame, sign);
                  if (tight) signTightBoxCache.set(key, tight);
                }
              }
            } catch {
              markGroupDone();
            } finally {
              finish();
            }
          };
          signPreloadTimer = setTimeout(() => {
            pv.removeEventListener?.('seeked', onSeeked);
            markGroupDone();
            finish();
          }, 3000);
          pv.addEventListener?.('seeked', onSeeked, { once: true });
          pv.currentTime = probeMs / 1000;
        };
        if (pv.readyState >= 1) runSeek();
        else {
          const onMeta = () => { clearTimeout(signPreloadTimer); runSeek(); };
          signPreloadTimer = setTimeout(() => {
            pv.removeEventListener?.('loadedmetadata', onMeta);
            markGroupDone();
            finish();
          }, 3000);
          pv.addEventListener?.('loadedmetadata', onMeta, { once: true });
        }
      } catch {
        markGroupDone();
        finish();
      }
    };
    const updateSignFrames = (video) => {
      const blend = typeof window !== 'undefined' ? window.SignBlend : null;
      if (container.classList.contains('tp-mini')) {
        if (signPreloadVideo || signPreloadBusy) teardownSignPreload();
        return;
      }
      if (!blend || signPixelDisabled || signStyle !== 'blend' || video.readyState < 2 || !video.videoWidth || !video.videoHeight) return;
      const now = video.currentTime * 1000;
      const active = activeSceneSigns(video);
      const activeKeys = new Set(active.map(signKey));
      for (const [key] of signStates) {
        if (!activeKeys.has(key)) signStates.delete(key);
      }
      for (const sign of active) {
        const key = signKey(sign);
        const vertical = Number(sign.hPct) * video.videoHeight > Number(sign.wPct) * video.videoWidth * 1.3;
        let state = signStates.get(key);
        if (state?.status === 'box') continue;
        if (vertical && state?.status === 'waiting' && now - state.firstSeen >= 3000) {
          state.status = 'box'; state.result = null; state.epoch++;
          continue;
        }
        if (state?.result && signClient?.cache.get(key)?.result !== state.result) {
          state.status = 'box'; state.result = null;
          continue;
        }
        try {
          const sample = sampleSign(video, sign);
          const cached = signClient?.cache.get(key);
          const cutAtMs = signSceneCutAt.get(key);
          const maxHideMs = Math.min(600, Math.max(250, (sign.endMs - sign.startMs) * 0.45));
          const inCutWindow = cutAtMs != null && now < Math.min(cutAtMs, sign.startMs + maxHideMs);
          const matchFn = vertical ? blend.framesMatch : (blend.framesStill || blend.framesMatch);
          const hasPreload = Boolean(cached?.sample && signSettledKeys.has(key));
          if ((!state || state.status === 'waiting') && hasPreload && matchFn(cached.sample, sample)) {
            const hit = signClient.get ? signClient.get(key, sample) : cached.result;
            if (hit) {
              signStates.set(key, {
                status: 'blend',
                sample: cached.sample,
                prevSample: sample,
                readySample: sample,
                ink: blend.inkCount && sign.fgHex && sign.bgHex ? blend.inkCount(sample, sign) : 0,
                started: now,
                firstSeen: state?.firstSeen ?? now,
                result: hit,
                epoch: (state?.epoch ?? 0) + 1,
                attempts: 0,
                retryAt: 0,
                pending: false,
              });
              continue;
            }
          }
          if (!state) {
            state = {
              status: 'waiting',
              sample,
              started: now,
              firstSeen: now,
              lastNow: now,
              inPrevScene: inCutWindow,
              graceUntil: (hasPreload || inCutWindow) ? performance.now() + SIGN_PRELOAD_GRACE_MS : 0,
              result: null,
              epoch: 0,
              attempts: 0,
              retryAt: 0,
              pending: false,
            };
            signStates.set(key, state);
          } else if (hasPreload && state.status === 'waiting' && performance.now() < state.graceUntil) {
            state.lastNow = now;
            continue;
          } else if (state.status === 'waiting' && !state.inPrevScene && inCutWindow) {
            state.inPrevScene = true;
            state.graceUntil = performance.now() + SIGN_PRELOAD_GRACE_MS;
            state.lastNow = now;
          } else if (state.status === 'waiting' && state.inPrevScene && ((cutAtMs != null && !inCutWindow) || now - sign.startMs >= maxHideMs)) {
            state.inPrevScene = false;
            state.graceUntil = 0;
            state.sample = sample;
            state.started = now;
            state.lastNow = now;
            state.tightBoxChecked = false;
            state.tightBox = null;
          } else if (now < state.started) {
            if (state.status === 'blend') { state.status = 'box'; state.result = null; }
            else { state.sample = sample; state.started = now; state.lastNow = now; state.tightBoxChecked = false; state.tightBox = null; state.epoch++; state.attempts = 0; state.retryAt = 0; state.pending = false; state.result = null; }
          } else if (state.status === 'blend') {
            const ink = blend.inkCount && sign.fgHex && sign.bgHex ? blend.inkCount(sample, sign, state.sample) : state.ink;
            const match = vertical
              ? blend.framesMatch(state.prevSample || state.sample, sample) && (!blend.framesDrift || blend.framesDrift(state.sample, sample))
              : blend.framesMatch(state.sample, sample);
            if (!match || (state.ink >= 4 && ink < state.ink * 0.35)) {
              state.status = 'box'; state.result = null;
            } else if (vertical) {
              state.prevSample = sample;
            }
          } else if (!matchFn(state.sample, sample)) {
            if (active.length === 1 && signClient?.pending?.size) signClient.stopWorker();
            const sceneChanged = !blend.isSceneCut || blend.isSceneCut(state.sample, sample);
            state.sample = sample; state.started = now; state.lastNow = now; state.inPrevScene = false; state.graceUntil = 0;
            if (sceneChanged) { state.tightBoxChecked = false; state.tightBox = null; }
            state.epoch++; state.attempts = 0; state.retryAt = 0; state.pending = false; state.result = null;
          } else if (state.result && now - state.started >= 300) {
            state.sample = state.readySample;
            state.prevSample = state.readySample;
            state.ink = blend.inkCount && sign.fgHex && sign.bgHex ? blend.inkCount(state.readySample, sign) : 0;
            state.status = 'blend';
            signSettledKeys.add(key);
          } else if (now - state.started >= 90 && !state.pending && state.attempts < 3 && now >= state.retryAt) {
            state.lastNow = now;
            if (state.inPrevScene) continue;
            state.pending = true;
            signClient ||= new blend.Client();
            const cached = signClient.cache.get(key);
            if (cached?.sample && matchFn(cached.sample, sample)) {
              state.result = signClient.get(key, sample);
              state.readySample = sample;
              state.pending = false;
            } else {
              state.attempts++;
              const frame = document.createElement('canvas');
              frame.width = 640; frame.height = Math.max(1, Math.round(640 * video.videoHeight / video.videoWidth));
              frame.getContext('2d').drawImage(video, 0, 0, frame.width, frame.height);
              const generation = mediaLoadSeq;
              const epoch = state.epoch;
              const requestSample = sample;
              const current = () => generation === mediaLoadSeq && signStates.get(key) === state && state.status === 'waiting' && state.epoch === epoch;
              Promise.all([createImageBitmap(frame), blend.cropClassifyBitmap?.(video, sign) ?? Promise.resolve(null)]).then(([image, classifyImage]) => {
                if (!current()) { image.close(); classifyImage?.close?.(); return null; }
                const sources = (subBundle?.signs || []).filter((entry) => now >= entry.startMs && now <= entry.endMs);
                return signClient.request(image, vertical ? blend.verticalEraseCue(sign, sources) : sign, classifyImage);
              }).then((result) => {
                if (!result) {
                  if (current()) { state.pending = false; state.retryAt = video.currentTime * 1000 + 200; if (vertical && state.attempts >= 3) state.status = 'box'; }
                  return;
                }
                if (!current()) { result.patch.close?.(); return; }
                state.pending = false;
                if (!signClient.put(key, requestSample, result)) return;
                state.readySample = requestSample;
                state.result = result;
              }).catch(() => { if (current()) { state.pending = false; state.retryAt = video.currentTime * 1000 + 200; if (vertical && state.attempts >= 3) state.status = 'box'; } });
            }
          }
        } catch {
          signPixelDisabled = true;
          teardownSignPreload();
          for (const existing of signStates.values()) { existing.status = 'box'; existing.result = null; }
          signClient?.stopWorker?.();
          break;
        }
      }
      preloadUpcomingSigns(video);
    };

    const isPreloadGrace = (sign) => {
      const state = signStates.get(signKey(sign));
      if (signStyle !== 'blend' || signPixelDisabled || state?.status !== 'waiting') return false;
      if (state.graceUntil > performance.now()) return true;
      const maxHideMs = Math.min(600, Math.max(250, (sign.endMs - sign.startMs) * 0.45));
      return Boolean(state.inPrevScene && (state.lastNow ?? sign.startMs) - sign.startMs < maxHideMs);
    };

    const renderSigns = (signs, video) => {
      const layer = container.querySelector('#tpSignOverlay');
      const stage = container.querySelector('#tpStage');
      if (!layer || !stage) return;
      const rect = computeRenderedVideoRect({ width: stage.clientWidth, height: stage.clientHeight }, video.videoWidth, video.videoHeight);
      const visible = !container.classList.contains('tp-mini') && video.videoWidth && video.videoHeight
        ? signs.filter((sign) => !isPreloadGrace(sign))
        : [];
      const now = video.currentTime * 1000;
      const activeSources = (subBundle?.signs || []).filter((sign) => now >= sign.startMs && now <= sign.endMs);
      const subtitles = container.querySelector('#tpSubOverlay');
      const subBox = subtitles && !subtitles.classList.contains('hidden') ? subtitles.getBoundingClientRect() : null;
      const scaled = subBox ? stage.getBoundingClientRect() : null;
      const unscale = scaled?.width ? (stage.offsetWidth || scaled.width) / scaled.width : 1;
      const subtitleRect = subBox ? {
        left: Math.round((subBox.left - scaled.left) * unscale), top: Math.round((subBox.top - scaled.top) * unscale),
        width: Math.round(subBox.width * unscale), height: Math.round(subBox.height * unscale),
      } : null;
      const key = JSON.stringify([rect, visible, activeSources, subtitleRect, signStyle, signPixelDisabled, visible.map((sign) => {
        const st = signStates.get(signKey(sign));
        return [st?.status, Boolean(st?.inPrevScene), Boolean(st?.tightBox), !st?.tightBoxChecked];
      })]);
      if (layer.dataset.renderKey === key) return;
      layer.dataset.renderKey = key;
      layer.replaceChildren();
      const blend = typeof window !== 'undefined' ? window.SignBlend : null;
      const vertical = visible.filter((sign) => Number(sign.hPct) * rect.height > Number(sign.wPct) * rect.width * 1.3);
      if (blend?.layoutVerticalSigns && vertical.length) {
        const blocked = activeSources.filter((sign) => !vertical.includes(sign))
          .map((sign) => ({ left: sign.xPct * rect.width / 100, top: sign.yPct * rect.height / 100, width: sign.wPct * rect.width / 100, height: sign.hPct * rect.height / 100 }));
        for (const sign of vertical) {
          for (const region of signStates.get(signKey(sign))?.result?.metrics?.forbiddenRegions || []) {
            const sx = rect.width / 640, sy = rect.height / Math.round(640 * video.videoHeight / video.videoWidth), gap = rect.width * 4 / 1280;
            blocked.push({ left: region.left * sx - gap, top: region.top * sy - gap, width: region.width * sx + 2 * gap, height: region.height * sy + 2 * gap });
          }
        }
        if (subBundle?.hardsubBox) {
          const h = subBundle.hardsubBox;
          blocked.push({ left: Number(h.leftPct ?? 0) * rect.width / 100, top: (100 - Number(h.bottomPct ?? 0) - Number(h.heightPct ?? 0)) * rect.height / 100, width: Number(h.widthPct ?? 100) * rect.width / 100, height: Number(h.heightPct ?? 0) * rect.height / 100 });
        }
        if (subtitleRect) {
          blocked.push({ left: subtitleRect.left - rect.left, top: subtitleRect.top - rect.top, width: subtitleRect.width, height: subtitleRect.height });
        }
        const context = document.createElement('canvas').getContext('2d');
        const measure = (value, size, font, style) => {
          context.font = `${style === 'brush' ? 400 : 700} ${size}px ${font}`;
          return context.measureText(value).width;
        };
        const resolveVerticalStyle = (sign) => signStates.get(signKey(sign))?.result?.metrics?.inferredFont || sign.fontStyle || 'sans';
        if (!signFontsNotified) {
          signFontsNotified = true;
          blend.ensureSignFontsLoaded?.().then?.(() => {
            if (!layer.isConnected) return;
            delete layer.dataset.renderKey;
            const currentVideo = container.querySelector('#tpVideo');
            if (currentVideo) renderSigns(activeSceneSigns(currentVideo), currentVideo);
          });
        }
        blend.appendVerticalSigns(layer, blend.layoutVerticalSigns(vertical, rect.width, rect.height, blocked, measure, resolveVerticalStyle), rect.left, rect.top,
          (sign) => {
            const related = vertical.filter((other) => Math.abs((sign.xPct + sign.wPct / 2) - (other.xPct + other.wPct / 2)) <= Math.max(sign.wPct, other.wPct) * 3 && sign.yPct < other.yPct + other.hPct && other.yPct < sign.yPct + sign.hPct);
            const ready = related.every((other) => ['blend', 'box'].includes(signStates.get(signKey(other))?.status));
            return signStyle === 'blend' && !signPixelDisabled && ready && signStates.get(signKey(sign))?.status === 'blend' ? signStates.get(signKey(sign)).result : null;
          },
          rect.width, rect.height);
      }
      let tightCanvas = null;
      visible.forEach((sign) => {
        if (blend?.layoutVerticalSigns && vertical.includes(sign)) return;
        const state = signStates.get(signKey(sign));
        if (signStyle === 'blend' && !signPixelDisabled && state?.status === 'blend' && state.result?.patch) {
          try {
            const patch = state.result.patch;
            const position = state.result.patchRect;
            const canvas = document.createElement('canvas');
            canvas.width = patch.width; canvas.height = patch.height;
            canvas.getContext('2d').drawImage(patch, 0, 0);
            Object.assign(canvas.style, { position: 'absolute', left: `${rect.left + position.x * rect.width}px`, top: `${rect.top + position.y * rect.height}px`, width: `${position.width * rect.width}px`, height: `${position.height * rect.height}px` });
            layer.appendChild(canvas);
            return;
          } catch { state.status = 'box'; }
        }
        if (state && !state.tightBoxChecked && !state.inPrevScene && !sign.solidPlate && blend?.measureTightSignBox) {
          const preloadedTight = signTightBoxCache.get(signKey(sign));
          if (preloadedTight) {
            state.tightBoxChecked = true;
            state.tightBox = preloadedTight;
          } else if (video.readyState >= 2 && video.videoWidth) {
            state.tightBoxChecked = true;
            try {
              if (!tightCanvas) {
                tightCanvas = document.createElement('canvas');
                tightCanvas.width = 640; tightCanvas.height = Math.max(1, Math.round(640 * video.videoHeight / video.videoWidth));
                tightCanvas.getContext('2d').drawImage(video, 0, 0, tightCanvas.width, tightCanvas.height);
              }
              state.tightBox = blend.measureTightSignBox(tightCanvas, sign);
            } catch {}
          }
        }
        let activeTight = state?.tightBox || signTightBoxCache.get(signKey(sign)) || null;
        const origBounds = computeSignRect(rect, sign);
        let bounds = activeTight ? computeSignRect(rect, { ...sign, ...activeTight }) : origBounds;
        if (activeTight && visible.some((other) => {
          if (other === sign) return false;
          const ob = computeSignRect(rect, other);
          const ix = Math.max(0, Math.min(bounds.left + bounds.width, ob.left + ob.width) - Math.max(bounds.left, ob.left));
          const iy = Math.max(0, Math.min(bounds.top + bounds.height, ob.top + ob.height) - Math.max(bounds.top, ob.top));
          return ix * iy > 0;
        })) {
          activeTight = null;
          bounds = origBounds;
        }
        if (!bounds.width || !bounds.height) return;
        const el = document.createElement('div');
        el.className = sign.solidPlate ? 'tp-sign has-solid-plate' : 'tp-sign';
        const text = document.createElement('span');
        text.textContent = sign.translated;
        el.appendChild(text);
        const bg = /^#[\da-f]{3}([\da-f]{3})?$/i.test(sign.bgHex || '') ? sign.bgHex : '#111827';
        const fullBg = bg.length === 4 ? `#${[...bg.slice(1)].map((digit) => digit + digit).join('')}` : bg;
        const inferredHoriz = state?.result?.metrics?.inferredFont;
        const horizStyle = sign.fontOverride && sign.fontOverride !== 'auto' ? sign.fontOverride : (inferredHoriz || sign.fontStyle || 'sans');
        Object.assign(el.style, {
          left: `${bounds.left}px`, top: `${bounds.top}px`, width: `${bounds.width}px`, height: `${bounds.height}px`,
          color: /^#[\da-f]{3}([\da-f]{3})?$/i.test(sign.fgHex || '') ? sign.fgHex : '#ffffff',
          backgroundColor: sign.solidPlate ? bg : (activeTight ? `${fullBg}f7` : `${fullBg}e6`),
          fontFamily: blend?.pickFontFamily ? blend.pickFontFamily(horizStyle) : (horizStyle === 'serif' ? 'serif' : 'sans-serif'),
          transform: activeTight?.angleDeg ? `rotate(${activeTight.angleDeg}deg)` : '',
          transformOrigin: 'center center',
        });
        layer.appendChild(el);
        const fitEl = (b) => {
          let size = Math.max(8, Math.min(48, b.height * 0.65, rect.width / 35));
          el.style.fontSize = `${size}px`;
          while (size > 8 && (el.scrollHeight > el.clientHeight || el.scrollWidth > el.clientWidth)) {
            size = Math.max(8, size - 1);
            el.style.fontSize = `${size}px`;
          }
        };
        fitEl(bounds);
        if (activeTight && (el.scrollHeight > el.clientHeight || el.scrollWidth > el.clientWidth)) {
          Object.assign(el.style, { left: `${origBounds.left}px`, top: `${origBounds.top}px`, width: `${origBounds.width}px`, height: `${origBounds.height}px`, transform: '' });
          fitEl(origBounds);
        }
      });
    };
    const renderSubOverlay = (cue) => {
      const box = container.querySelector('#tpSubOverlay');
      if (!box) return;
      if (!hasSubCues() || subMode === 'off' || !cue) {
        box.classList.add('hidden');
        syncSubOverlayGeometry();
        return;
      }
      const effPx = getEffectiveFontSize();
      const dragPillHtml = `<div class="tp-drag-pill">Kéo để canh đè hardsub · Y: ${Math.round(subPosY)}%</div>`;
      const orig = cue.original || '';
      if (['pending', 'failed'].includes(cue.state) && !cue.userEdited) {
        const html = `${dragPillHtml}<div class="sub-line-orig" style="opacity:.6;font-size:${effPx}px;">${escapeHtml(orig)}</div><div class="sub-line-orig" style="font-size:12px;">${cue.state === 'failed' ? 'dịch lỗi' : 'chưa dịch'}</div>`;
        if (box.innerHTML !== html) box.innerHTML = html;
        box.classList.remove('hidden');
        syncSubOverlayGeometry();
        return;
      }
      const vi = cue.translated || '';
      let html = dragPillHtml;
      let hasLine = false;
      if ((subMode === 'bilingual' || subMode === 'translated') && vi) {
        html += `<div class="sub-line-vi" style="font-size:${effPx}px;">${escapeHtml(vi)}</div>`;
        hasLine = true;
      }
      if ((subMode === 'bilingual' || subMode === 'original') && orig && orig !== vi) {
        html += `<div class="sub-line-orig" style="font-size:${Math.max(12, Math.round(effPx * 0.68))}px;">${escapeHtml(orig)}</div>`;
        hasLine = true;
      }
      if (!hasLine) {
        box.classList.add('hidden');
        syncSubOverlayGeometry();
        return;
      }
      if (box.innerHTML !== html) box.innerHTML = html;
      box.classList.remove('hidden');
      syncSubOverlayGeometry();
    };

    const syncTransportUi = (v) => {
      if (!v || !currentItem) return;
      const curEl = container.querySelector('#tpCurTime');
      const durEl = container.querySelector('#tpDurTime');
      const fillEl = container.querySelector('#tpSeekFill');
      const knobEl = container.querySelector('#tpSeekKnob');
      const bufEl = container.querySelector('#tpSeekBuf');
      const playBtn = container.querySelector('#tpPlayToggle');
      const playIcon = container.querySelector('#tpPlayIcon');
      const playTip = container.querySelector('#tpPlayTip');
      const timeline = container.querySelector('#tpTimeline');
      const dur = Number(v.duration) || Number(currentItem.durationSec) || 0;
      const pos = pendingSeekTarget ?? (Number(v.currentTime) || 0);

      if (timeline) {
        timeline.setAttribute('aria-valuemax', String(Math.floor(dur)));
        timeline.setAttribute('aria-valuenow', String(Math.floor(pos)));
        timeline.setAttribute('aria-valuetext', `${formatTime(pos)} / ${formatTime(dur)}`);
      }
      if (curEl) curEl.textContent = formatTime(pos);
      if (durEl) durEl.textContent = formatTime(dur);
      if (dur > 0) {
        const pct = Math.min(100, Math.max(0, (pos / dur) * 100));
        if (fillEl) fillEl.style.width = `${pct}%`;
        if (knobEl) knobEl.style.left = `${pct}%`;
      }
      if (bufEl && dur > 0 && v.buffered && v.buffered.length > 0) {
        const bufEnd = v.buffered.end(v.buffered.length - 1);
        bufEl.style.width = `${Math.min(100, Math.max(0, (bufEnd / dur) * 100))}%`;
      }
      const state = v.paused ? 'paused' : 'playing';
      const deckState = v.ended ? 'ended' : state;
      if (playBtn && playBtn.dataset.state !== deckState) {
        const label = v.ended ? 'Phát lại (k)' : v.paused ? 'Phát (k)' : 'Tạm dừng (k)';
        const svg = v.ended ? ICONS.replay : v.paused ? ICONS.play : ICONS.pause;
        if (playIcon) playIcon.innerHTML = svg;
        else playBtn.innerHTML = svg;
        if (playTip) playTip.textContent = label;
        playBtn.setAttribute('aria-label', label);
        playBtn.dataset.state = deckState;
      }
      const miniPlay = container.querySelector('#tpMiniPlay');
      if (miniPlay && miniPlay.dataset.state !== state) {
        const label = v.paused ? 'Phát' : 'Tạm dừng';
        miniPlay.innerHTML = v.paused ? ICONS.play : ICONS.pause;
        miniPlay.setAttribute('aria-label', label);
        miniPlay.setAttribute('title', label);
        miniPlay.dataset.state = state;
      }
      const miniTime = container.querySelector('#tpMiniTime');
      if (miniTime) miniTime.textContent = `${formatTime(pos)} / ${formatTime(dur)}`;
      const miniProgressFill = container.querySelector('#tpMiniProgressFill');
      const miniProgress = container.querySelector('#tpMiniProgress');
      if (miniProgress) {
        miniProgress.setAttribute('aria-valuemax', String(Math.floor(dur)));
        miniProgress.setAttribute('aria-valuenow', String(Math.floor(pos)));
        miniProgress.setAttribute('aria-valuetext', `${formatTime(pos)} / ${formatTime(dur)}`);
      }
      if (miniProgressFill && dur > 0) {
        miniProgressFill.style.width = `${Math.min(100, Math.max(0, (pos / dur) * 100))}%`;
      }
    };

    const tick = () => {
      const v = container.querySelector('#tpVideo');
      if (!v || !currentItem) {
        activeRaf = null;
        return;
      }
      const nowMs = (v.currentTime || 0) * 1000;
      const cues = subBundle?.cues || [];
      const idx = findActiveCueIndex(cues, nowMs, activeCueIndex);
      const cue = idx >= 0 ? cues[idx] : null;
      const activeSigns = (subBundle?.signs || []).filter((s) => s.reviewStatus !== 'pending' && s.reviewStatus !== 'rejected' && Boolean(s.translated) && nowMs >= s.startMs && nowMs <= s.endMs);
      if (container.classList.contains('tp-mini') && (signPreloadVideo || signPreloadBusy)) teardownSignPreload();
      const hasSignToCheck = signStyle === 'blend' && !signPixelDisabled && !container.classList.contains('tp-mini') && activeSigns.some((s) => {
        const state = signStates.get(signKey(s));
        return !state || state.inPrevScene || (state.graceUntil > 0 && performance.now() < state.graceUntil);
      });
      if (hasSignToCheck || ((!v.requestVideoFrameCallback || v.paused) && performance.now() - signLastSample >= 100)) {
        signLastSample = performance.now();
        updateSignFrames(v);
      }
      renderSigns(activeSigns, v);
      renderSubOverlay(cue);
      syncTransportUi(v);

      if (idx !== activeCueIndex) {
        activeCueIndex = idx;
        if (idx >= 0 && subBundle?.partial && !cueSearchQuery.trim() && cueView && !cueView.positions.has(idx)) updateDynamicPanels();
        container.querySelectorAll('.tp-cue-row.active').forEach((el) => el.classList.remove('active'));
        if (idx >= 0) {
          let row = container.querySelector(`.tp-cue-row[data-cue-idx="${idx}"]`);
          if (!row && autoScrollCues && activeDrawerTab === 'cues') {
            scrollToCue(idx);
            row = container.querySelector(`.tp-cue-row[data-cue-idx="${idx}"]`);
          }
          if (row) {
            row.classList.add('active');
            if (autoScrollCues && activeDrawerTab === 'cues' && typeof row.scrollIntoView === 'function') {
              row.scrollIntoView({ block: 'nearest', behavior: 'smooth' });
            }
          }
        }
      }
      if (idx !== lastSpokenIdx) {
        if (dubEnabled && idx >= 0 && !v.paused) {
          lastSpokenIdx = idx;
          speakCue(cue, idx);
        } else if (idx < 0) {
          lastSpokenIdx = -1;
        }
      }

      persistProgress(false);
      activeRaf = requestAnimationFrame(tick);
    };

    const cueOffsetIndex = (offsets, value) => {
      let low = 0;
      let high = offsets.length - 1;
      while (low < high) {
        const mid = Math.floor((low + high + 1) / 2);
        if (offsets[mid] <= value) low = mid;
        else high = mid - 1;
      }
      return Math.min(low, offsets.length - 2);
    };

    const renderCueWindow = (force = false) => {
      const view = cueView;
      if (!view || activeDrawerTab !== 'cues' || !view.items.length) return;
      const body = view.body;
      const top = body.scrollTop || 0;
      const first = Math.max(0, cueOffsetIndex(view.offsets, top) - 5);
      const last = Math.min(view.items.length, cueOffsetIndex(view.offsets, top + (body.clientHeight || 600)) + 6);
      if (!force && first === view.first && last === view.last) return;
      view.first = first;
      view.last = last;
      body.innerHTML = `<div style="height:${view.offsets[first]}px;flex:none"></div>` + view.items.slice(first, last).map(({ c, idx }) => `
        <div class="tp-cue-row${idx === activeCueIndex ? ' active' : ''}" data-cue-idx="${idx}" data-cue-sec="${(c.startMs || 0) / 1000}">
          <div class="tp-cue-meta"><span>#${idx + 1} · ${formatTime((c.startMs || 0) / 1000)}</span>${c.speaker ? `<span>${escapeHtml(c.speaker)}</span>` : ''}</div>
          <div class="tp-cue-vi">${escapeHtml(c.translated || c.original || '')}</div>
          ${c.original && c.translated && c.original !== c.translated ? `<div class="tp-cue-orig">${escapeHtml(c.original)}</div>` : ''}
        </div>`).join('') + `<div style="height:${view.offsets[view.items.length] - view.offsets[last]}px;flex:none"></div>`;
      const anchor = cueOffsetIndex(view.offsets, top);
      let correction = 0;
      let changed = false;
      body.querySelectorAll?.('.tp-cue-row').forEach((row, index) => {
        const position = first + index;
        const height = row.offsetHeight + 6;
        if (row.offsetHeight && Math.abs(view.heights[position] - height) > 0.5) {
          if (position < anchor) correction += height - view.heights[position];
          view.heights[position] = height;
          changed = true;
        }
      });
      if (changed) {
        for (let index = 0; index < view.items.length; index += 1) view.offsets[index + 1] = view.offsets[index] + view.heights[index];
        body.scrollTop = top + correction;
        if (body.firstElementChild) body.firstElementChild.style.height = `${view.offsets[first]}px`;
        if (body.lastElementChild) body.lastElementChild.style.height = `${view.offsets[view.items.length] - view.offsets[last]}px`;
      }
    };

    const scrollToCue = (idx) => {
      const view = cueView;
      if (!view) return;
      const position = view.positions.get(idx);
      if (position === undefined) return;
      const top = view.offsets[position];
      const bottom = view.offsets[position + 1];
      const body = view.body;
      if (top < body.scrollTop || bottom > body.scrollTop + body.clientHeight) {
        body.scrollTop = Math.max(0, top - (body.clientHeight || 600) / 2);
        renderCueWindow();
      }
    };

    const getBaseQueueIds = () => {
      if (currentSeries?.episodes?.length) {
        return currentSeries.episodes.map((ep) => ep.videoId);
      }
      if (activeQueueIds.length) return activeQueueIds;
      const chan = currentItem?.channelFolder;
      const peers = librarySnapshot.filter((i) => i && i.videoId && (!chan || i.channelFolder === chan));
      return peers.slice(0, 25).map((it) => it.videoId);
    };

    const getNextTargetVideoId = () => {
      if (currentItem?.streamUrl) return null;
      const q = activeQueueIds.length ? activeQueueIds : getBaseQueueIds();
      return getNextQueueVideoId(q, currentItem?.videoId);
    };

    const buildPlaylistItems = () => {
      const q = activeQueueIds.length ? activeQueueIds : getBaseQueueIds();
      const byId = new Map(librarySnapshot.map((i) => [i.videoId, i]));
      const epById = new Map((currentSeries?.episodes || []).map((ep) => [ep.videoId, ep]));
      return q.map((vid) => {
        const it = byId.get(vid);
        const ep = epById.get(vid);
        return {
          videoId: vid,
          title: ep?.customTitle || it?.title || vid,
          channel: it?.channelFolder || currentSeries?.channelFolder || 'Thư viện',
          durationSec: it?.durationSec || it?.playback?.durationSec || 0,
        };
      });
    };

    const updateDynamicPanels = () => {
      if (!currentItem) return;
      const cues = subBundle?.cues || [];
      const q = cueSearchQuery.trim().toLowerCase();
      const nowMs = (container.querySelector('#tpVideo')?.currentTime || 0) * 1000;
      const activeIndex = Math.max(0, findActiveCueIndex(cues, nowMs));
      const start = Math.max(0, activeIndex - 20);

      const cuesTabBtn = container.querySelector('[data-tp-dtab="cues"]');
      if (cuesTabBtn) cuesTabBtn.textContent = `Phụ đề & Thoại (${cues.length})`;

      const playlist = buildPlaylistItems();
      const plTabBtn = container.querySelector('[data-tp-dtab="playlist"]');
      if (plTabBtn) plTabBtn.textContent = `Danh sách phát (${playlist.length})`;

      const cueSearchWrap = container.querySelector('#tpCueSearchWrap');
      if (cueSearchWrap) cueSearchWrap.classList.toggle('hidden', activeDrawerTab !== 'cues');

      const bodyEl = container.querySelector('#tpDrawerBody');
      if (bodyEl) {
        const scrollTop = bodyEl.scrollTop;
        bodyEl.classList.toggle('tp-cue-virtual', activeDrawerTab === 'cues');
        if (activeDrawerTab === 'playlist') {
          cueView = null;
          const base = getServerBase();
          const curIdx = Math.max(0, playlist.findIndex((p) => p.videoId === currentItem.videoId));
          const plTitle = currentSeries?.title || customQueueTitle || currentItem.channelFolder || 'Danh sách phát';
          bodyEl.innerHTML = playlist.length
            ? `
              <div class="tp-pl-rail-meta">
                <div style="min-width:0;">
                  <div class="tp-pl-rail-name" title="${escapeHtml(plTitle)}">${escapeHtml(plTitle)}</div>
                  <div class="tp-pl-rail-sub">Đang phát ${curIdx + 1}/${playlist.length}${isShuffleActive ? ' · Ngẫu nhiên' : ''}</div>
                </div>
                <button id="tpShuffleToggleBtn" class="btn-ghost btn-xs${isShuffleActive ? ' is-on' : ''}" type="button" title="Phát ngẫu nhiên">Trộn</button>
              </div>
              <div class="tp-pl-queue">
                ${playlist.map((ep, idx) => {
                  const isPlaying = ep.videoId === currentItem.videoId;
                  const thumbUrl = `${base}/thumb/${encodeURIComponent(ep.videoId)}`;
                  const durStr = ep.durationSec > 0 ? formatTime(ep.durationSec) : '';
                  return `
                    <button class="tp-q-row${isPlaying ? ' playing' : ''}" type="button" data-tp-pick="${escapeHtml(ep.videoId)}">
                      <span class="tp-q-idx">${isPlaying ? '▶' : idx + 1}</span>
                      <div class="tp-q-thumb">
                        <img src="${escapeHtml(thumbUrl)}" alt="" loading="lazy" onerror="this.style.display='none'" />
                        ${durStr ? `<span class="tp-q-dur">${escapeHtml(durStr)}</span>` : ''}
                      </div>
                      <div class="tp-q-info">
                        <div class="tp-q-title">${escapeHtml(ep.title)}</div>
                        <div class="tp-q-chan">${escapeHtml(ep.channel)}</div>
                      </div>
                    </button>`;
                }).join('')}
              </div>`
            : '<p class="empty" style="padding:16px 8px;">Chưa có video khác trong danh sách phát.</p>';
        } else {
          const partialStart = !q && subBundle?.partial ? start : -1;
          if (!cueView || cueView.body !== bodyEl || cueView.bundle !== subBundle || cueView.query !== q || cueView.partialStart !== partialStart) {
            let searchable = subBundle && searchCache.get(subBundle);
            if (!searchable && subBundle) {
              searchable = cues.map((cue) => [cue.translated, cue.original, cue.speaker].map((text) => String(text || '').toLowerCase()));
              searchCache.set(subBundle, searchable);
            }
            const items = cues.map((c, idx) => ({ c, idx })).filter(({ idx }) => q
              ? searchable[idx].some((text) => text.includes(q))
              : partialStart < 0 || (idx >= partialStart && idx < partialStart + 40));
            const heights = items.map(() => 76);
            const offsets = [0];
            heights.forEach((height) => offsets.push(offsets[offsets.length - 1] + height));
            cueView = { body: bodyEl, bundle: subBundle, query: q, partialStart, items, heights, offsets, positions: new Map(items.map((item, index) => [item.idx, index])), first: -1, last: -1 };
            if (items.length) renderCueWindow(true);
            else bodyEl.innerHTML = `<p class="empty" style="padding:16px 8px;">${cues.length ? 'Không tìm thấy câu thoại phù hợp.' : 'Video này chưa có phụ đề dịch. Bấm "Dịch AI" từ thư viện để tạo phụ đề.'}</p>`;
          }
        }
        if (activeDrawerTab === 'playlist') bodyEl.scrollTop = scrollTop;
      }

      const resumeMeta = container.querySelector('#tpResumeSubCount');
      if (resumeMeta && !currentItem.streamUrl) {
        resumeMeta.textContent = subLoading
          ? 'Đang nạp phụ đề…'
          : (cues.length ? `Song ngữ (${cues.length} câu)` : 'Chưa có phụ đề');
      }

      syncControlBarState();
      renderSettingsMenu();
      renderSubPopover();
      syncPipTextTrack();
      syncSubOverlayGeometry();
    };

    const mountPlayerShell = () => {
      if (!currentItem) {
        container.innerHTML = `
          <div class="empty-card" style="margin:auto;max-width:460px;">
            <p class="empty-title">Thư viện chưa có video để phát</p>
            <p class="empty-desc">Dán link YouTube ở mục Hàng chờ &amp; Phụ đề hoặc nhập video từ máy tính để bắt đầu xem trong trình phát Theater.</p>
            <div class="empty-actions">
              <button class="btn-primary" type="button" data-tp-back>← Mở Thư viện Cloud</button>
            </div>
          </div>`;
        return;
      }

      const base = getServerBase();
      const external = Boolean(currentItem.streamUrl);
      const streamUrl = currentItem.streamUrl || `${base}/stream/${encodeURIComponent(currentItem.videoId)}`;
      const thumbUrl = external ? '' : `${base}/thumb/${encodeURIComponent(currentItem.videoId)}`;
      const nextVid = getNextTargetVideoId();
      const nextItem = nextVid ? librarySnapshot.find((i) => i.videoId === nextVid) : null;
      const sourceText = external
        ? 'Phát trực tiếp từ Telegram'
        : currentItem.localPath ? '✓ Đã lưu về máy · Phát offline' : 'Phát trực tiếp từ Google Drive';
      const loadingLabel = external ? 'Đang mở video từ Telegram…' : currentItem.localPath ? 'Đang nạp video…' : 'Đang kết nối Google Drive…';

      const resumePos = Number(currentItem.playback?.positionSec || 0);
      const resumeDur = Number(currentItem.playback?.durationSec || currentItem.durationSec || 0);
      const resumePct = resumeDur > 0 ? Math.min(100, Math.round((resumePos / resumeDur) * 100)) : 0;
      const canResume = resumePos > 3 && !isWatchedProgress(resumePos, resumeDur);

      const miniChannel = currentSeries?.title || currentItem.channelFolder || 'Thư viện Cloud';

      const railLabel = external ? 'Nguồn Telegram' : 'Phụ đề &amp; Playlist';
      const episodeIndex = currentSeries?.episodes?.findIndex((ep) => ep.videoId === currentItem.videoId) ?? -1;
      const topSub = external
        ? [currentItem.chatName, currentItem.topicName].filter(Boolean).join(' · ')
        : currentSeries
          ? `${currentSeries.title}${episodeIndex >= 0 ? ` · Tập ${episodeIndex + 1}/${currentSeries.episodes.length}` : ''}`
          : (customQueueTitle || currentItem.channelFolder || 'Video đơn lẻ');

      container.innerHTML = `
        <div class="tp-mini-bar">
          <div class="tp-mini-meta">
            <div class="tp-mini-title" title="${escapeHtml(currentItem.title || 'Video')}">${escapeHtml(currentItem.title || 'Video')}</div>
            <div class="tp-mini-sub">
              <span class="tp-mini-channel" title="${escapeHtml(miniChannel)}">${escapeHtml(miniChannel)}</span>
              <span aria-hidden="true">·</span>
              <span id="tpMiniTime" class="tp-mini-time">${formatTime(resumePos)} / ${formatTime(resumeDur)}</span>
            </div>
          </div>
          <div class="tp-mini-controls">
            <button type="button" id="tpMiniPlay" class="tp-mini-play-btn" aria-label="${isStagedPaused ? 'Phát' : 'Tạm dừng'}" title="${isStagedPaused ? 'Phát' : 'Tạm dừng'}">${isStagedPaused ? ICONS.play : ICONS.pause}</button>
            ${nextVid ? `<button type="button" class="tp-mini-next-btn" data-tp-play-next aria-label="Video kế tiếp" title="Video kế tiếp">${ICONS.next}</button>` : ''}
          </div>
        </div>
        <div class="tp-mode-strip">
          <div class="tp-breadcrumb">
            <button class="btn-ghost btn-xs" type="button" data-tp-back>← ${external ? 'Danh sách Telegram' : 'Thư viện Cloud'}</button>
            <span id="tpSourcePill" class="tp-source-badge${external ? ' is-tg' : ''}">${sourceText}</span>
            <span class="tp-crumb-title" title="${escapeHtml(currentItem.title)}">${escapeHtml(currentItem.title)}</span>
          </div>
          <div style="display:flex;align-items:center;gap:7px;">
            <button class="btn-ghost btn-xs" type="button" data-tp-rail-open>${railLabel}</button>
            ${currentItem.subCache ? `<button class="btn-ghost btn-xs" type="button" data-tp-ocr-review>Duyệt &amp; Sửa OCR</button>` : ''}
            ${currentSeries ? `<button class="btn-ghost btn-xs" type="button" data-tp-series>Mở Playlist (${currentSeries.episodes?.length || 0} video)</button>` : ''}
          </div>
        </div>

        <div class="theater-layout">
          <div class="theater-main">
            <div id="tpSubtitleStatus" class="tp-subtitle-status" hidden>
              <span class="chip" role="status" aria-live="polite"><i></i><span class="lbl">Đang chuẩn bị phụ đề…</span></span>
              <div class="seek" role="progressbar" aria-label="Phụ đề đã dịch" aria-valuemin="0" aria-valuemax="100" aria-valuenow="0"><div class="seg done"></div></div>
              <span class="meta">Coverage 0%</span>
              <div class="tp-subtitle-actions"><button type="button" aria-label="Thử lại các dòng lỗi" data-sub-retry hidden>Thử lại</button>
              <button type="button" aria-label="Tiếp tục dịch phụ đề" data-sub-resume hidden>Tiếp tục dịch</button></div>
            </div>
            <div class="tp-stage" id="tpStage">
              <video id="tpVideo" crossorigin="anonymous" src="${escapeHtml(streamUrl)}" poster="${escapeHtml(thumbUrl)}" playsinline preload="metadata"></video>
              <div id="tpSignOverlay" class="tp-sign-overlay" aria-hidden="true"></div>
              <div id="tpLoadingOverlay" class="tp-loading${isStagedPaused ? ' hidden' : ''}" role="status" aria-live="polite">
                <div class="tp-loading-spinner" aria-hidden="true"></div>
                <span id="tpLoadingText">${loadingLabel}</span>
                <button id="tpRetry" type="button" class="hidden">↻ Thử tải lại</button>
                <button type="button" class="tp-error-back" data-tp-back>Quay lại ${external ? 'danh sách Telegram' : 'Thư viện'}</button>
              </div>
              <div class="tp-mini-stage-actions">
                <button type="button" class="tp-mini-stage-btn" data-tp-mini-expand aria-label="Mở rộng về Theater" title="Mở rộng về Theater">${ICONS.fullscreenEnter}</button>
                <button type="button" class="tp-mini-stage-btn" data-tp-mini-close aria-label="Đóng trình phát" title="Đóng trình phát">${ICONS.close}</button>
              </div>
              <div id="tpMiniProgress" class="tp-mini-progress" role="slider" tabindex="0" aria-label="Tua video" aria-valuemin="0" aria-valuemax="${Math.floor(resumeDur)}" aria-valuenow="${Math.floor(resumePos)}" aria-valuetext="${formatTime(resumePos)} / ${formatTime(resumeDur)}">
                <div id="tpMiniProgressFill" class="tp-mini-progress-fill" style="width:${resumePct}%"></div>
              </div>
              <div id="tpSeekRipple" class="tp-seek-ripple" aria-live="polite"></div>
              <div class="tp-top-overlay">
                <div class="tp-top-left">
                  <button type="button" class="tp-exit-pill" data-tp-exit-theater>← <span id="tpExitLabel">Thoát rạp</span> <kbd>t</kbd></button>
                  <span id="tpTopSource" class="tp-source-badge${external ? ' is-tg' : ''}">${external ? 'Telegram' : 'Google Drive'}</span>
                  <span class="tp-top-title" title="${escapeHtml(currentItem.title)}">${escapeHtml(currentItem.title)}</span>
                  <span class="tp-top-sub">· ${escapeHtml(topSub)}</span>
                </div>
                <button type="button" class="tp-exit-pill" data-tp-rail-open>${railLabel}</button>
              </div>
              <button id="tpCenterPlay" class="tp-center-play" type="button" aria-label="Phát">${ICONS.play}</button>

              <div id="tpResumeOverlay" class="tp-resume-card${isStagedPaused ? '' : ' hidden'}">
                <div class="tp-resume-eyebrow">
                  <span>${canResume ? 'TIẾP TỤC XEM GẦN NHẤT' : 'SẴN SÀNG PHÁT'}</span>
                  <span class="mono-time">${formatTime(resumePos)} / ${formatTime(resumeDur)}${resumePct > 0 ? ` (${resumePct}%)` : ''}</span>
                </div>
                <h2 class="tp-resume-title">${escapeHtml(currentItem.title)}</h2>
                <div class="tp-resume-meta">
                  <span>${escapeHtml(currentItem.channelFolder || 'Thư mục gốc')}</span>
                  <span>·</span>
                  <span id="tpResumeSubCount">${external ? 'Phát trực tiếp từ Telegram' : 'Đang nạp phụ đề…'}</span>
                </div>
                ${resumePct > 0 ? `<div class="tp-resume-bar"><div class="tp-resume-fill" style="width:${resumePct}%"></div></div>` : ''}
                <div class="tp-resume-actions">
                  <button id="tpResumePlayBtn" class="btn-primary" type="button">${canResume ? `▶ Phát tiếp từ ${formatTime(resumePos)}` : '▶ Bắt đầu phát'}</button>
                  ${canResume ? `<button id="tpRestartBtn" class="btn-ghost" type="button">↺ Xem lại từ đầu</button>` : ''}
                  ${nextVid ? `<button class="btn-ghost btn-xs" style="margin-left:auto;" type="button" data-tp-play-next>Video kế</button>` : ''}
                </div>
              </div>

              <div id="tpStageToast" class="tp-stage-toast" role="status" aria-live="polite"></div>
              <div id="tpFeedback" class="tp-feedback" aria-hidden="true"></div>
              <div id="tpSubOverlay" class="tp-sub-overlay hidden"></div>
              <div id="tpNextOverlay" class="tp-next-overlay hidden">
                <div>
                  <div class="tp-next-title">Video kế tiếp: ${nextItem ? escapeHtml(nextItem.title) : escapeHtml(nextVid || '')}</div>
                  <div id="tpNextCountdown" class="tp-next-sub">Tự chuyển sau 5 giây…</div>
                </div>
                <div style="display:flex;gap:6px;">
                  <button class="btn-primary btn-xs" type="button" data-tp-play-next>▶ Phát ngay</button>
                  <button class="btn-ghost btn-xs" type="button" data-tp-cancel-next>Huỷ</button>
                </div>
              </div>
              <div id="tpSettingsMenu" class="tp-settings-menu" role="menu" aria-label="Cài đặt trình phát"></div>
              <div class="tp-deck">
                <div class="tp-scrubber-row">
                  <div id="tpTimeline" class="tp-timeline" role="slider" aria-label="Thanh tua video" aria-valuemin="0" aria-valuemax="${Math.floor(resumeDur)}" aria-valuenow="${Math.floor(resumePos)}" tabindex="0">
                    <div class="tp-timeline-rail">
                      <div id="tpSeekBuf" class="tp-timeline-buf"></div>
                      <div id="tpSeekHover" class="tp-timeline-hover"></div>
                      <div id="tpSeekFill" class="tp-timeline-fill" style="width:${resumePct}%"></div>
                      <div id="tpSeekKnob" class="tp-timeline-knob" style="left:${resumePct}%"></div>
                    </div>
                    <span id="tpSeekTooltip" class="tp-seek-tooltip"></span>
                  </div>
                </div>
                <div class="tp-controls-row">
                  <div class="tp-ctrl-left">
                    <button id="tpPlayToggle" class="tp-icon-btn" type="button" aria-label="${isStagedPaused ? 'Phát (k)' : 'Tạm dừng (k)'}">
                      <span id="tpPlayIcon">${isStagedPaused ? ICONS.play : ICONS.pause}</span>
                      <span id="tpPlayTip" class="tp-tip tip-left">${isStagedPaused ? 'Phát (k)' : 'Tạm dừng (k)'}</span>
                    </button>
                    ${nextVid ? `
                      <button id="tpNextBtn" class="tp-icon-btn" type="button" data-tp-play-next aria-label="Video kế tiếp">
                        ${ICONS.next}
                        <span class="tp-tip">${nextItem ? `Tiếp theo: ${escapeHtml(nextItem.title)}` : 'Video kế tiếp'}</span>
                      </button>` : ''}
                    <div class="tp-vol-area" id="tpVolArea">
                      <button id="tpMuteBtn" class="tp-icon-btn" type="button" aria-label="Tắt tiếng (m)">
                        <span id="tpMuteIcon">${isMuted || normalVolume === 0 ? ICONS.volMute : (normalVolume < 0.5 ? ICONS.volLow : ICONS.volHigh)}</span>
                        <span id="tpMuteTip" class="tp-tip">${isMuted || normalVolume === 0 ? 'Bật tiếng (m)' : 'Tắt tiếng (m)'}</span>
                      </button>
                      <div id="tpVolumeSlider" class="tp-vol-panel" role="slider" aria-label="Âm lượng" aria-valuemin="0" aria-valuemax="100" aria-valuenow="${isMuted ? 0 : Math.round(normalVolume * 100)}" tabindex="0">
                        <div class="tp-vol-rail" id="tpVolRail">
                          <div class="tp-vol-fill" id="tpVolFill" style="width:${isMuted ? 0 : Math.round(normalVolume * 100)}%"></div>
                          <div class="tp-vol-thumb" id="tpVolThumb" style="left:${isMuted ? 0 : Math.round(normalVolume * 100)}%"></div>
                        </div>
                        <span class="tp-vol-tip" id="tpVolTip">${isMuted ? 0 : Math.round(normalVolume * 100)}%</span>
                      </div>
                    </div>
                    <span class="tp-time">
                      <span id="tpCurTime">${formatTime(resumePos)}</span>
                      <span class="tp-time-sep"> / </span>
                      <span id="tpDurTime" class="tp-time-dur">${formatTime(resumeDur)}</span>
                    </span>
                  </div>
                  <div class="tp-ctrl-right">
                    <button id="tpSubBtn" class="tp-icon-btn is-unavailable" type="button" aria-disabled="true" aria-label="Đang kiểm tra phụ đề…">
                      ${ICONS.cc}
                      <span class="tp-active-bar"></span>
                      <span id="tpSubTip" class="tp-tip">Đang kiểm tra phụ đề…</span>
                    </button>
                    <button id="tpDubBtn" class="tp-icon-btn is-unavailable" type="button" aria-disabled="true" aria-label="Chưa có phụ đề để thuyết minh">
                      ${ICONS.dub}
                      <span class="tp-active-bar"></span>
                      <span id="tpDubTip" class="tp-tip">Chưa có phụ đề để thuyết minh</span>
                    </button>
                    <button id="tpSubTuneBtn" class="tp-icon-btn is-unavailable" type="button" aria-label="Cỡ chữ và đè hardsub">
                      <span class="tp-itxt">A±</span>
                      <span class="tp-active-bar"></span>
                      <span class="tp-tip">Cỡ chữ &amp; Đè hardsub</span>
                    </button>
                    <button id="tpSettingsBtn" class="tp-icon-btn" type="button" aria-label="Cài đặt" aria-expanded="false">
                      ${ICONS.settings}
                      <span id="tpGearBadge" class="tp-gear-badge${playbackRate === 1.0 ? ' hidden' : ''}">${playbackRate}×</span>
                      <span class="tp-tip">Cài đặt</span>
                    </button>
                    <button id="tpPipBtn" class="tp-icon-btn" type="button" aria-label="Hình trong hình">
                      ${ICONS.pip}
                      <span class="tp-tip">Hình trong hình</span>
                    </button>
                    <button id="tpTheaterBtn" class="tp-icon-btn" type="button" aria-label="Chế độ rạp (t)" aria-pressed="${theaterMode}">
                      ${ICONS.theater}
                      <span class="tp-active-bar"></span>
                      <span id="tpTheaterTip" class="tp-tip">Chế độ rạp (t)</span>
                    </button>
                    <button id="tpFullscreenBtn" class="tp-icon-btn" type="button" aria-label="Toàn màn hình (f)">
                      <span id="tpFullscreenIcon">${ICONS.fullscreenEnter}</span>
                      <span id="tpFullscreenTip" class="tp-tip tip-right">Toàn màn hình (f)</span>
                    </button>
                  </div>
                </div>
              </div>

            </div>
          </div>

          <aside class="tp-rail${theaterRailCollapsed ? ' is-collapsed' : ''}" aria-label="Phụ đề và danh sách phát">
            <div class="tp-rail-open">
              <div id="tpRailMenu" class="tp-rail-menu">
                <div id="tpSubPop" class="tp-sub-pop hidden" role="dialog" aria-label="Cỡ chữ và đè hardsub"></div>
              </div>
              <div class="tp-rail-head">
                <div class="tp-rail-title-row">
                  <div class="tp-rail-title" title="${escapeHtml(currentItem.title)}">${escapeHtml(currentItem.title)}</div>
                  <div class="tp-rail-acts">
                    <button id="tpFontBtn" class="btn-ghost btn-xs" type="button" title="Chỉnh cỡ chữ &amp; đè hardsub">A±</button>
                    <button id="tpRailCollapseBtn" class="btn-ghost btn-xs" type="button" aria-label="Đóng bảng bên">Đóng ×</button>
                  </div>
                </div>
                <div class="tp-drawer-tabs">
                  <button class="tp-dtab${activeDrawerTab === 'cues' ? ' active' : ''}" type="button" data-tp-dtab="cues">Phụ đề &amp; Thoại (0)</button>
                  <button class="tp-dtab${activeDrawerTab === 'playlist' ? ' active' : ''}" type="button" data-tp-dtab="playlist">Danh sách phát (0)</button>
                </div>
              </div>
              <div id="tpCueSearchWrap" class="tp-cue-search${activeDrawerTab === 'cues' ? '' : ' hidden'}">
                <input id="tpCueSearch" class="tp-cue-input" type="search" value="${escapeHtml(cueSearchQuery)}" placeholder="Tìm câu thoại, thuật ngữ..." />
                <button id="tpAutoScrollBtn" class="btn-ghost btn-xs${autoScrollCues ? ' is-on' : ''}" type="button">● Tự cuộn</button>
              </div>
              <div id="tpDrawerBody" class="tp-cue-list"></div>
            </div>
          </aside>
        </div>
      `;

      const stageNode = container.querySelector('#tpStage');
      if (stageNode && typeof ResizeObserver !== 'undefined') {
        stageResizeObserver?.disconnect();
        stageResizeObserver = new ResizeObserver(() => {
          syncSubOverlayGeometry();
          if (subTuneOpen) renderSubPopover();
        });
        stageResizeObserver.observe(stageNode);
      }
      const cueBody = container.querySelector('#tpDrawerBody');
      if (cueBody && typeof ResizeObserver !== 'undefined') {
        let width = 0;
        cueResizeObserver?.disconnect();
        cueResizeObserver = new ResizeObserver(() => {
          if (cueBody.clientWidth !== width) {
            width = cueBody.clientWidth;
            renderCueWindow(true);
          } else renderCueWindow();
        });
        cueResizeObserver.observe(cueBody);
      }

      const v = container.querySelector('#tpVideo');
      if (v) {
        const loading = container.querySelector('#tpLoadingOverlay');
        const loadingText = container.querySelector('#tpLoadingText');
        const retry = container.querySelector('#tpRetry');
        let failed = false;
        let corsFallbackTried = false;
        let corsResume = null;
        if (typeof v.requestVideoFrameCallback === 'function') {
          const inspectFrame = () => {
            updateSignFrames(v);
            renderSigns(activeSceneSigns(v), v);
            signFrameCallback = v.requestVideoFrameCallback(inspectFrame);
          };
          signFrameCallback = v.requestVideoFrameCallback(inspectFrame);
        }
        const setLoading = (visible) => {
          loading.classList.toggle('hidden', !visible);
          container.querySelector('#tpStage').classList.toggle('tp-buffering', visible);
          container.querySelector('#tpStage').classList.toggle('tp-initial', visible && !(v.readyState >= 2)); // no frame yet
          if (visible) showControls();
        };
        const startLoading = () => {
          if (!failed && (!v.paused || !isStagedPaused)) setLoading(true);
        };
        const finishLoading = () => { if (!failed) setLoading(false); };
        let lastTime = Number(v.currentTime) || 0;
        const recoverLoading = () => {
          const time = Number(v.currentTime) || 0;
          const advanced = time > lastTime && !v.seeking;
          lastTime = time;
          if (!failed && (v.readyState >= 3 || advanced)) {
            finishLoading();
            if (!isStagedPaused && v.paused && !v.ended) v.play().catch(() => {});
          }
        };
        v.onloadstart = v.onwaiting = v.onstalled = startLoading;
        v.oncanplay = v.onseeked = recoverLoading;
        v.onplaying = () => { finishLoading(); recoverLoading(); };
        v.ontimeupdate = recoverLoading;
        v.onerror = () => {
          // The host's overlay explains a Telegram failure.
          if (currentItem?.streamUrl) { failed = true; setLoading(false); return; }
          if (!corsFallbackTried) {
            corsFallbackTried = true;
            corsResume = { time: Number(v.currentTime) || lastTime || resumePos || 0, paused: isStagedPaused };
            signPixelDisabled = true;
            signClient?.stopWorker?.();
            v.removeAttribute('crossorigin');
            v.load();
            return;
          }
          failed = true;
          loading.classList.add('tp-loading-error');
          loadingText.textContent = 'Không thể tải video';
          retry.classList.remove('hidden');
          setLoading(true);
        };
        retry.onclick = () => {
          failed = false;
          loading.classList.remove('tp-loading-error');
          loadingText.textContent = currentItem.localPath ? 'Đang nạp video…' : 'Đang kết nối Google Drive…';
          retry.classList.add('hidden');
          setStagedPaused(false);
          setLoading(true);
          v.load();
          v.play().catch(() => {});
        };
        if (!isStagedPaused) setLoading(true);
        v.playbackRate = playbackRate;
        applyVideoVolume(v);
        v.onloadedmetadata = () => {
          const restore = corsResume;
          corsResume = null;
          if (restore || canResume) {
            try {
              v.currentTime = restore ? restore.time : resumePos;
            } catch {}
          }
          if (restore) setStagedPaused(restore.paused);
          syncSubOverlayGeometry();
          if (!isStagedPaused) {
            v.play().catch(() => {});
          } else if (restore) {
            v.pause();
          }
          syncTransportUi(v);
        };
        v.onenterpictureinpicture = () => {
          if (pipTrack) pipTrack.mode = subMode === 'off' ? 'disabled' : 'showing';
        };
        v.onleavepictureinpicture = () => {
          if (pipTrack) pipTrack.mode = 'disabled';
        };
        v.onplay = () => {
          container.querySelector('#tpStage')?.classList.remove('is-paused');
          setStagedPaused(false);
          showControls();
          syncTransportUi(v);
        };
        v.onpause = () => {
          if (v.error && !corsFallbackTried) return;
          finishLoading();
          container.querySelector('#tpStage')?.classList.add('is-paused');
          setStagedPaused(true);
          showControls();
          stopDub(false);
          persistProgress(true);
          syncTransportUi(v);
        };
        v.onseeking = () => {
          signPreloadDone.clear();
          subtitlePoll?.focus();
          updateDynamicPanels();
          stopDub(true);
          syncTransportUi(v);
        };
        v.onended = () => {
          stopDub(true);
          persistProgress(true);
          syncTransportUi(v);
          const nextId = getNextTargetVideoId();
          if (nextId && currentSeries?.autoNext !== false) {
            let secs = 5;
            const overlay = container.querySelector('#tpNextOverlay');
            const cd = container.querySelector('#tpNextCountdown');
            if (overlay) overlay.classList.remove('hidden');
            if (cd) cd.textContent = `Tự chuyển sau ${secs} giây…`;
            nextCountdownTimer = setInterval(() => {
              secs -= 1;
              if (secs <= 0) {
                clearAutoNextTimer();
                if (onPlayLibraryItem) {
                  onPlayLibraryItem(nextId, currentSeries, {
                    shuffle: isShuffleActive,
                    openPlaylistTab: activeDrawerTab === 'playlist',
                    customQueueIds: activeQueueIds,
                  });
                } else if (onOpenSeries && currentSeries) {
                  onOpenSeries(currentSeries.id, nextId);
                }
              } else if (cd) {
                cd.textContent = `Tự chuyển sau ${secs} giây…`;
              }
            }, 1000);
          }
        };
      }

      updateDynamicPanels();
      syncVolumeControls();
      syncControlBarState();
      if (activeRaf) cancelAnimationFrame(activeRaf);
      activeRaf = requestAnimationFrame(tick);
    };

    const seekToFraction = (frac) => {
      const v = container.querySelector('#tpVideo');
      if (!v) return;
      const dur = Number(v.duration) || Number(currentItem?.durationSec) || 0;
      if (!Number.isFinite(dur) || dur <= 0) return;
      const clamped = Math.max(0, Math.min(1, frac));
      clearTimeout(seekTimer);
      pendingSeekTarget = null;
      v.currentTime = clamped * dur;
      syncTransportUi(v);
    };

    const showControls = () => {
      const stage = container.querySelector('#tpStage');
      const video = container.querySelector('#tpVideo');
      if (!stage || !video) return;
      stage.classList.remove('tp-idle');
      clearTimeout(controlsTimer);
      if (!video.paused && !isStagedPaused && !isAnyOverlayOpen() && !isScrubbing && !isVolDragging && !isSubDragging) {
        controlsTimer = setTimeout(() => {
          if (!video.paused && !isStagedPaused && !isAnyOverlayOpen() && !isScrubbing && !isVolDragging && !isSubDragging && !(stage.contains(document.activeElement) && document.activeElement?.matches?.(':focus-visible') !== false)) {
            stage.classList.add('tp-idle');
          }
        }, 2500);
      }
    };

    const showFeedback = (svgHtml, labelText = '') => {
      const icon = container.querySelector('#tpFeedback');
      if (!icon) return;
      icon.innerHTML = `${svgHtml}${labelText ? `<span class="tp-feedback-label">${escapeHtml(labelText)}</span>` : ''}`;
      icon.classList.remove('visible');
      void icon.offsetWidth;
      icon.classList.add('visible');
      clearTimeout(feedbackTimer);
      feedbackTimer = setTimeout(() => icon.classList.remove('visible'), 500);
    };

    const adjustVolumeBy = (delta) => {
      const base = isMuted ? 0 : normalVolume;
      const next = Math.max(0, Math.min(1, Math.round((base + delta) * 100) / 100));
      isMuted = next === 0;
      if (!isMuted) normalVolume = next;
      isDucked = false;
      applyVideoVolume(container.querySelector('#tpVideo'));
      if (onSavePrefs) onSavePrefs({ volume: normalVolume, muted: isMuted });
      const area = container.querySelector('#tpVolArea');
      if (area) {
        area.classList.add('is-vol-expanded');
        clearTimeout(volPeekTimer);
        volPeekTimer = setTimeout(() => area.classList.remove('is-vol-expanded'), 1100);
      }
      return next;
    };

    const toggleSubtitles = () => {
      if (subLoading) return;
      if (!hasSubCues()) {
        flashStageToast('Video chưa có phụ đề');
        return;
      }
      if (subMode === 'off') {
        subMode = lastActiveSubMode || 'bilingual';
      } else {
        lastActiveSubMode = subMode;
        subMode = 'off';
      }
      syncControlBarState();
      renderSettingsMenu();
      renderSubPopover();
      syncPipTextTrack();
      if (onSavePrefs) onSavePrefs({ subMode });
    };

    const toggleTheaterMode = (force = null) => {
      const next = force === null ? !theaterMode : Boolean(force);
      const apply = () => {
        if (next && !theaterMode) pageScrollTop = container.scrollTop || 0;
        theaterMode = next;
        syncControlBarState();
        syncRailMenu();
        syncSubOverlayGeometry();
        if (!theaterMode) container.scrollTop = pageScrollTop;
      };
      // Fullscreen has the system's own motion.
      if (document.fullscreenElement) apply();
      else motion.run(apply, 280);
      if (onSavePrefs) onSavePrefs({ theaterMode, theaterRailCollapsed });
      showControls();
    };

    const setRailClosed = (closed) => {
      const apply = () => {
        theaterRailCollapsed = closed;
        syncControlBarState();
        syncSubOverlayGeometry();
      };
      motion.run(apply, 210, { pictureOnly: true });
      if (onSavePrefs) onSavePrefs({ theaterRailCollapsed });
      showControls();
    };

    const togglePlayback = (video, feedback = false) => {
      if (!video) return;
      const wasPaused = video.paused;
      if (wasPaused) {
        setStagedPaused(false);
        video.play().catch(() => { setStagedPaused(true); showControls(); });
      } else {
        setStagedPaused(true);
        video.pause();
      }
      if (feedback) showFeedback(wasPaused ? ICONS.play : ICONS.pause);
      showControls();
    };

    container.addEventListener('mousemove', (event) => {
      if (!event.target.closest('#tpStage')) return;
      showControls();
      const timeline = event.target.closest('#tpTimeline');
      const tooltip = container.querySelector('#tpSeekTooltip');
      const hoverBar = container.querySelector('#tpSeekHover');
      const video = container.querySelector('#tpVideo');
      if (timeline && tooltip && video) {
        const rect = timeline.getBoundingClientRect();
        if (rect.width > 0) {
          const fraction = Math.max(0, Math.min(1, (event.clientX - rect.left) / rect.width));
          if (hoverBar) hoverBar.style.width = `${fraction * 100}%`;
          const px = Math.max(26, Math.min(rect.width - 26, fraction * rect.width));
          tooltip.style.left = `${px}px`;
          tooltip.textContent = formatTime(fraction * (Number(video.duration) || Number(currentItem?.durationSec) || 0));
        }
      }
    });
    container.addEventListener('mouseenter', showControls, true);
    container.addEventListener('focusin', (event) => { if (event.target.closest('#tpStage')) showControls(); });
    container.addEventListener('focusout', (event) => { if (event.target.closest('#tpStage')) showControls(); });
    const queueRelativeSeek = (video, delta) => {
      const duration = Number(video.duration);
      pendingSeekTarget = Math.max(0, Math.min(Number.isFinite(duration) && duration > 0 ? duration : Infinity, (pendingSeekTarget ?? (Number(video.currentTime) || 0)) + delta));
      syncTransportUi(video);
      clearTimeout(seekTimer);
      seekTimer = setTimeout(() => {
        const target = pendingSeekTarget;
        pendingSeekTarget = null;
        video.currentTime = target;
        syncTransportUi(video);
      }, 90);
    };

    container.addEventListener('dblclick', (event) => {
      if (event.target.id !== 'tpVideo' || container.classList?.contains('tp-mini')) return;
      clearTimeout(videoClickTimer);
      const stage = container.querySelector('#tpStage');
      const rect = stage.getBoundingClientRect();
      const zone = seekZone(event.clientX - rect.left, rect.width);
      if (zone === 'center') return container.querySelector('#tpFullscreenBtn')?.click();
      const video = container.querySelector('#tpVideo');
      queueRelativeSeek(video, zone === 'left' ? -10 : 10);
      const ripple = container.querySelector('#tpSeekRipple');
      if (ripple) {
        ripple.className = `tp-seek-ripple ${zone}`;
        ripple.textContent = zone === 'left' ? '−10 giây' : '+10 giây';
        void ripple.offsetWidth;
        ripple.classList.add('show');
      }
    });

    container.addEventListener('wheel', (event) => {
      if (event.target.closest('#tpDrawerBody')) {
        autoScrollCues = false;
        container.querySelector('#tpAutoScrollBtn')?.classList.remove('is-on');
      }
      if (!event.target.closest('#tpVolArea')) return;
      event.preventDefault();
      adjustVolumeBy(event.deltaY < 0 ? 0.05 : -0.05);
      showControls();
    }, { passive: false });

    container.addEventListener('scroll', (event) => {
      if (event.target === cueView?.body) renderCueWindow();
    }, true);

    container.addEventListener('touchstart', (event) => {
      if (!event.target.closest('#tpDrawerBody')) return;
      autoScrollCues = false;
      container.querySelector('#tpAutoScrollBtn')?.classList.remove('is-on');
    }, { passive: true });

    const onDocKeydown = (event) => {
      if (container.classList?.contains('tp-mini') && event.target.closest('#tpMiniProgress')) {
        const video = container.querySelector('#tpVideo');
        const duration = Number(video?.duration) || Number(currentItem?.durationSec) || 0;
        if (!Number.isFinite(duration) || duration <= 0) return;
        const position = Number(video.currentTime) || 0;
        const target = { ArrowLeft: position - 5, ArrowDown: position - 5, ArrowRight: position + 5, ArrowUp: position + 5, Home: 0, End: duration }[event.key];
        if (target === undefined) return;
        event.preventDefault();
        seekToFraction(target / duration);
        return;
      }
      if (!currentItem || container.classList?.contains('tp-mini') || !container.isConnected || !container.getClientRects().length || (event.key !== 'Escape' && event.target.closest('input, textarea, select, [contenteditable]:not([contenteditable="false"])')) || event.altKey || event.ctrlKey || event.metaKey) return;
      if (event.key === 'Escape') {
        const dialog = document.querySelectorAll?.('.modal:not(.hidden), [aria-modal="true"]:not(.hidden)');
        // The command palette keeps aria-modal while hidden by its parent: only count rendered dialogs.
        if (event.defaultPrevented || event.isComposing || Array.from(dialog || []).some((node) => node.getClientRects?.().length !== 0)) return;
      }
      showControls();
      if (event.key === 'Escape' && isAnyOverlayOpen()) {
        event.preventDefault();
        settingsView = null;
        subTuneOpen = false;
        renderSettingsMenu();
        renderSubPopover();
        syncControlBarState();
        container.querySelector('#tpSettingsBtn')?.focus?.();
        showControls();
        return;
      }
      if (event.key === 'Escape') {
        // One layer per press: menu (above), side panel, fullscreen, theater.
        const fullscreen = document.fullscreenElement;
        if (!(theaterMode || fullscreen) || event.target.closest('textarea, [contenteditable]:not([contenteditable="false"]), input:not([type="range"]):not([type="checkbox"]):not([type="radio"])')) return;
        event.preventDefault();
        if (!theaterRailCollapsed) setRailClosed(true);
        else if (fullscreen) document.exitFullscreen?.()?.catch?.(() => {});
        else toggleTheaterMode(false);
        return;
      }
      if ((event.key === 'ArrowUp' || event.key === 'ArrowDown') && event.target.closest('#tpStage')) {
        event.preventDefault();
        const next = adjustVolumeBy(event.key === 'ArrowUp' ? 0.05 : -0.05);
        showFeedback(next === 0 ? ICONS.volMute : ICONS.volHigh, `${Math.round(next * 100)}%`);
        showControls();
        return;
      }
      const action = shortcutAction(event.key.length === 1 ? event.key.toLowerCase() : event.key);
      if (!action) return;
      const video = container.querySelector('#tpVideo');
      if (!video) return;
      event.preventDefault();
      showControls();
      if (action === 'play') togglePlayback(video, true);
      else if (action === 'mute') {
        container.querySelector('#tpMuteBtn')?.click();
        showFeedback(isMuted ? ICONS.volMute : ICONS.volHigh, isMuted ? 'Tắt tiếng' : `${Math.round(normalVolume * 100)}%`);
      }
      else if (action === 'fullscreen') container.querySelector('#tpFullscreenBtn')?.click();
      else if (action === 'subtitles') toggleSubtitles();
      else if (action === 'theater') toggleTheaterMode();
      else {
        const delta = { back5: -5, back10: -10, forward5: 5, forward10: 10 }[action];
        queueRelativeSeek(video, delta);
        showFeedback(delta > 0 ? ICONS.seekFwd : ICONS.seekBack, `${delta > 0 ? '+' : '−'}${Math.abs(delta)}s`);
      }
    };
    document.addEventListener('keydown', onDocKeydown);
    container.addEventListener('focusin', () => showControls());
    container.addEventListener('focusout', () => showControls());

    const onFullscreenChange = () => {
      syncRailMenu();
      syncControlBarState();
      syncSubOverlayGeometry();
      // Entering or leaving fullscreen is instant here; the system animates it.
      motion.cancel();
    };
    document.addEventListener?.('fullscreenchange', onFullscreenChange);

    container.addEventListener('pointerdown', (e) => {
      const win = typeof window !== 'undefined' ? window : globalThis;
      if (e.target.id === 'tpDrawerBody') {
        autoScrollCues = false;
        container.querySelector('#tpAutoScrollBtn')?.classList.remove('is-on');
      }
      const subBox = e.target.closest('#tpSubOverlay');
      if (subBox && subTuneOpen) {
        e.stopPropagation();
        isSubDragging = true;
        const updatePos = (clientX, clientY) => {
          const stageRect = container.querySelector('#tpStage')?.getBoundingClientRect?.();
          const vRect = getStageVideoRect();
          if (!stageRect || vRect.width <= 0 || vRect.height <= 0) return;
          let nx = ((clientX - stageRect.left - vRect.left) / vRect.width) * 100;
          const ny = ((clientY - stageRect.top - vRect.top) / vRect.height) * 100;
          if (Math.abs(nx - 50) < 3) nx = 50;
          subPosX = Math.max(15, Math.min(85, Math.round(nx * 10) / 10));
          subPosY = clampSubY(Math.round(ny * 10) / 10, 16);
          subPosManual = true;
          renderSubPopover();
        };
        const onMove = (ev) => {
          if (isSubDragging) updatePos(ev.clientX, ev.clientY);
        };
        const onUp = () => {
          isSubDragging = false;
          suppressNextVideoClick = true;
          setTimeout(() => { suppressNextVideoClick = false; }, 0);
          persistSubLayout({ subPosX, subPosY });
          win.removeEventListener?.('pointermove', onMove);
          win.removeEventListener?.('pointerup', onUp);
          showControls();
        };
        win.addEventListener?.('pointermove', onMove);
        win.addEventListener?.('pointerup', onUp);
        return;
      }
      const volSlider = e.target.closest('#tpVolumeSlider');
      if (volSlider) {
        e.stopPropagation();
        isVolDragging = true;
        const volArea = container.querySelector('#tpVolArea');
        const volRail = container.querySelector('#tpVolRail') || volSlider;
        if (volArea) volArea.classList.add('is-vol-dragging');
        const updateVolFromClientX = (clientX) => {
          const rect = volRail.getBoundingClientRect();
          if (!rect || rect.width <= 0) return;
          const frac = Math.max(0, Math.min(1, (clientX - rect.left) / rect.width));
          isMuted = frac === 0;
          if (!isMuted) normalVolume = frac;
          isDucked = false;
          applyVideoVolume(container.querySelector('#tpVideo'));
        };
        updateVolFromClientX(e.clientX);
        showControls();
        const onMove = (ev) => {
          if (!isVolDragging) return;
          updateVolFromClientX(ev.clientX);
        };
        const onUp = () => {
          isVolDragging = false;
          suppressNextVideoClick = true;
          setTimeout(() => { suppressNextVideoClick = false; }, 0);
          if (volArea) volArea.classList.remove('is-vol-dragging');
          if (onSavePrefs) onSavePrefs({ volume: normalVolume, muted: isMuted });
          win.removeEventListener?.('pointermove', onMove);
          win.removeEventListener?.('pointerup', onUp);
          showControls();
        };
        win.addEventListener?.('pointermove', onMove);
        win.addEventListener?.('pointerup', onUp);
        return;
      }

      const timeline = e.target.closest('#tpTimeline, #tpMiniProgress');
      if (!timeline) return;
      if (timeline.id === 'tpMiniProgress') timeline.focus();
      isScrubbing = true;
      timeline.classList.add('is-scrubbing');
      const rect = timeline.getBoundingClientRect();
      if (rect.width > 0) seekToFraction((e.clientX - rect.left) / rect.width);
      const onMove = (ev) => {
        if (!isScrubbing) return;
        const r = timeline.getBoundingClientRect();
        if (r.width > 0) seekToFraction((ev.clientX - r.left) / r.width);
      };
      const onUp = () => {
        isScrubbing = false;
        timeline.classList.remove('is-scrubbing');
        win.removeEventListener?.('pointermove', onMove);
        win.removeEventListener?.('pointerup', onUp);
        win.removeEventListener?.('pointercancel', onUp);
        showControls();
      };
      win.addEventListener?.('pointermove', onMove);
      win.addEventListener?.('pointerup', onUp);
      win.addEventListener?.('pointercancel', onUp);
    });

    container.addEventListener('input', (e) => {
      if (e.target.id === 'tpCueSearch') {
        const value = e.target.value || '';
        clearTimeout(cueSearchTimer);
        cueSearchTimer = setTimeout(() => {
          cueSearchQuery = value;
          updateDynamicPanels();
        }, 150);
        return;
      }
      if (e.target.id === 'tpFontRange') {
        fontSize = clampFontSize(e.target.value);
        renderSubPopover();
        persistSubLayout({ fontSize });
        return;
      }
    });

    container.addEventListener('change', (e) => {
      if (e.target.id === 'tpFemaleVoiceSelect') {
        if (onSavePrefs) onSavePrefs({ dubFemaleVoice: e.target.value });
        renderSettingsMenu();
        return;
      }
      if (e.target.id === 'tpMaleVoiceSelect') {
        if (onSavePrefs) onSavePrefs({ dubMaleVoice: e.target.value });
        renderSettingsMenu();
      }
    });

    container.addEventListener('click', (e) => {
      if (e.target.closest('[data-tp-rail-menu-close]')) {
        settingsView = null;
        subTuneOpen = false;
        renderSettingsMenu();
        renderSubPopover();
        syncControlBarState();
        return;
      }
      const railSettings = settingsView === 'dubbing' || settingsView === 'fontsize';
      if (settingsView && !e.target.closest('#tpSettingsMenu') && !e.target.closest('#tpSettingsBtn') && !(railSettings && (e.target.closest('#tpRailMenu') || e.target.closest('#tpFullscreenBtn') || e.target.closest('#tpTheaterBtn') || e.target.closest('#tpPipBtn')))) {
        settingsView = null;
        renderSettingsMenu();
        showControls();
        if (e.target.id === 'tpVideo') return;
      }
      if (subTuneOpen && !e.target.closest('#tpSubPop') && !e.target.closest('#tpSubTuneBtn') && !e.target.closest('#tpFontBtn') && !e.target.closest('#tpSubOverlay') && !e.target.closest('#tpRailMenu') && !e.target.closest('#tpFullscreenBtn') && !e.target.closest('#tpTheaterBtn') && !e.target.closest('#tpPipBtn')) {
        subTuneOpen = false;
        renderSubPopover();
        syncControlBarState();
        showControls();
        if (e.target.id === 'tpVideo') return;
      }
      if (e.target.id === 'tpVideo') {
        if (suppressNextVideoClick) {
          suppressNextVideoClick = false;
          return;
        }
        if (container.classList?.contains('tp-mini')) {
          onExpandMini?.();
          return;
        }
        clearTimeout(videoClickTimer);
        if (e.detail !== 2) videoClickTimer = setTimeout(() => togglePlayback(e.target, true), 220);
        return;
      }
      if (e.target.closest('[data-sub-retry], [data-sub-resume]')) {
        const id = currentItem?.videoId;
        if (id) fetch(`${getServerBase()}/retry`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ video_id: id }) }).catch(() => {});
        return;
      }
      if (e.target.closest('[data-tp-mini-expand]')) { onExpandMini?.(); return; }
      if (e.target.closest('[data-tp-mini-close]')) {
        setStagedPaused(true);
        persistProgress(true);
        teardownMedia();
        currentItem = null;
        container.classList.add('hidden');
        container.classList.remove('tp-mini');
        return;
      }
      if (e.target.closest('#tpMiniPlay')) { togglePlayback(container.querySelector('#tpVideo')); return; }
      if (e.target.closest('[data-tp-back]')) {
        const external = Boolean(currentItem?.streamUrl);
        teardownMedia();
        persistProgress(true);
        if (external) onExternalBack?.();
        else if (onBackToGallery) onBackToGallery();
        return;
      }
      if (e.target.closest('#tpResumePlayBtn')) {
        const v = container.querySelector('#tpVideo');
        setStagedPaused(false);
        if (v) v.play().catch(() => {});
        return;
      }
      if (e.target.closest('#tpRestartBtn')) {
        const v = container.querySelector('#tpVideo');
        clearTimeout(seekTimer);
        pendingSeekTarget = null;
        setStagedPaused(false);
        if (v) {
          v.currentTime = 0;
          v.play().catch(() => {});
        }
        return;
      }
      if (e.target.closest('#tpPlayToggle')) {
        togglePlayback(container.querySelector('#tpVideo'));
        return;
      }
      if (e.target.closest('#tpMuteBtn')) {
        isMuted = !isMuted;
        if (!isMuted && normalVolume === 0) normalVolume = 0.5;
        applyVideoVolume(container.querySelector('#tpVideo'));
        if (onSavePrefs) onSavePrefs({ volume: normalVolume, muted: isMuted });
        return;
      }
      if (e.target.closest('#tpSubBtn')) {
        toggleSubtitles();
        return;
      }
      if (e.target.closest('#tpFontBtn') || e.target.closest('#tpSubTuneBtn')) {
        if (subLoading) return;
        if (!hasSubCues()) {
          flashStageToast('Video chưa có phụ đề');
          return;
        }
        settingsView = null;
        subTuneOpen = !subTuneOpen;
        renderSettingsMenu();
        renderSubPopover();
        syncControlBarState();
        showControls();
        return;
      }
      if (e.target.closest('[data-tp-close-subpop]')) {
        subTuneOpen = false;
        renderSubPopover();
        syncControlBarState();
        showControls();
        return;
      }
      if (e.target.closest('#tpTheaterBtn')) {
        toggleTheaterMode();
        return;
      }
      if (e.target.closest('#tpRailCollapseBtn')) {
        setRailClosed(true);
        return;
      }
      if (e.target.closest('[data-tp-rail-open]')) {
        setRailClosed(false);
        return;
      }
      if (e.target.closest('[data-tp-exit-theater]')) {
        if (document.fullscreenElement) document.exitFullscreen?.()?.catch?.(() => {});
        if (theaterMode) toggleTheaterMode(false);
        return;
      }
      if (e.target.closest('#tpCenterPlay')) { togglePlayback(container.querySelector('#tpVideo')); return; }
      if (e.target.closest('#tpDubBtn')) {
        if (subLoading) return;
        if (!hasSubCues()) {
          flashStageToast('Chưa có phụ đề để thuyết minh');
          return;
        }
        dubEnabled = !dubEnabled;
        if (!dubEnabled) stopDub(true);
        syncControlBarState();
        renderSettingsMenu();
        if (onSavePrefs) onSavePrefs({ dubEnabled });
        return;
      }
      if (e.target.closest('#tpSettingsBtn')) {
        subTuneOpen = false;
        renderSubPopover();
        settingsView = settingsView ? null : 'root';
        renderSettingsMenu();
        syncControlBarState();
        showControls();
        return;
      }
      const snav = e.target.closest('[data-tp-snav]');
      if (snav) {
        const target = snav.getAttribute('data-tp-snav');
        if (target === 'fontsize') {
          settingsView = null;
          subTuneOpen = true;
          renderSettingsMenu();
          renderSubPopover();
          syncControlBarState();
          showControls();
          return;
        }
        if (target) {
          settingsView = target;
          renderSettingsMenu();
          showControls();
        }
        return;
      }
      const signStyleChoice = e.target.closest('[data-tp-sign-style]');
      if (signStyleChoice) {
        signStyle = signStyleChoice.getAttribute('data-tp-sign-style') === 'box' ? 'box' : 'blend';
        if (signStyle !== 'blend') teardownSignPreload();
        signStates.clear();
        onSavePrefs?.({ signStyle });
        renderSettingsMenu();
        showControls();
        return;
      }
      const srate = e.target.closest('[data-tp-srate]');
      if (srate) {
        playbackRate = Number(srate.getAttribute('data-tp-srate')) || 1.0;
        const key = speedKey(currentItem, currentSeries);
        if (key) saveSpeedMemory(key, playbackRate);
        else if (onSavePrefs) onSavePrefs({ playbackRate });
        const v = container.querySelector('#tpVideo');
        if (v) v.playbackRate = playbackRate;
        settingsView = 'root';
        syncControlBarState();
        renderSettingsMenu();
        showControls();
        return;
      }
      const ssub = e.target.closest('[data-tp-ssub]');
      if (ssub) {
        if (!hasSubCues()) return;
        subMode = ssub.getAttribute('data-tp-ssub') || 'bilingual';
        if (subMode !== 'off') lastActiveSubMode = subMode;
        if (!subTuneOpen) settingsView = 'root';
        syncControlBarState();
        renderSettingsMenu();
        renderSubPopover();
        syncPipTextTrack();
        if (onSavePrefs) onSavePrefs({ subMode });
        showControls();
        return;
      }
      const sfont = e.target.closest('[data-tp-sfont]');
      if (sfont) {
        fontSize = clampFontSize(sfont.getAttribute('data-tp-sfont'));
        if (!subTuneOpen) settingsView = 'root';
        renderSettingsMenu();
        renderSubPopover();
        persistSubLayout({ fontSize });
        showControls();
        return;
      }
      const sbg = e.target.closest('[data-tp-sbg]');
      if (sbg) {
        subBgMode = sbg.getAttribute('data-tp-sbg') || 'blur';
        renderSubPopover();
        persistSubLayout({ subBgMode });
        showControls();
        return;
      }
      if (e.target.closest('#tpHardsubMaskToggle')) {
        hardsubMaskOn = !hardsubMaskOn;
        alignSubToHardsub();
        renderSubPopover();
        persistSubLayout({ subAutoAlignHardsub: hardsubMaskOn });
        showControls();
        return;
      }
      if (e.target.closest('#tpResetSubPosBtn')) {
        subPosX = 50;
        const ocrBox = subBundle?.hardsubBox;
        subPosY = ocrBox
          ? clampSubY(hardsubCenterY(ocrBox))
          : 78;
        subPosManual = true;
        renderSubPopover();
        persistSubLayout({ subPosX, subPosY });
        showControls();
        return;
      }
      if (e.target.closest('[data-tp-sdub-toggle]')) {
        if (!hasSubCues()) return;
        dubEnabled = !dubEnabled;
        if (!dubEnabled) stopDub(true);
        syncControlBarState();
        renderSettingsMenu();
        if (onSavePrefs) onSavePrefs({ dubEnabled });
        showControls();
        return;
      }
      const smulti = e.target.closest('[data-tp-smultivoice]');
      if (smulti) {
        const multiVoice = smulti.getAttribute('data-tp-smultivoice') === '1';
        if (onSavePrefs) onSavePrefs({ multiVoice });
        renderSettingsMenu();
        showControls();
        return;
      }
      const svoice = e.target.closest('[data-tp-svoice]');
      if (svoice && !e.target.closest('[data-tp-try-voice]')) {
        const vid = svoice.getAttribute('data-tp-svoice');
        if (vid) {
          if (onSavePrefs) onSavePrefs({ dubVoice: vid });
          lastSpokenIdx = -1;
          renderSettingsMenu();
          showControls();
        }
        return;
      }
      const tryVoiceBtn = e.target.closest('[data-tp-try-voice]');
      if (tryVoiceBtn) {
        e.stopPropagation();
        previewVoice(tryVoiceBtn.getAttribute('data-tp-try-voice'));
        return;
      }
      if (e.target.closest('[data-tp-open-ai-settings]')) {
        settingsView = null;
        renderSettingsMenu();
        onOpenAiSettings?.();
        return;
      }
      const sdubspeed = e.target.closest('[data-tp-sdubspeed]');
      if (sdubspeed) {
        const dubSpeed = Number(sdubspeed.getAttribute('data-tp-sdubspeed')) || 1.0;
        if (onSavePrefs) onSavePrefs({ dubSpeed });
        renderSettingsMenu();
        showControls();
        return;
      }
      const sduck = e.target.closest('[data-tp-sduck]');
      if (sduck) {
        const val = Number(sduck.getAttribute('data-tp-sduck'));
        const mode = sduck.getAttribute('data-tp-sduck-mode') || 'duck';
        if (onSavePrefs) onSavePrefs({ dubDuckMode: mode, dubVolume: val });
        applyVideoVolume(container.querySelector('#tpVideo'));
        renderSettingsMenu();
        showControls();
        return;
      }
      if (e.target.closest('#tpPipBtn')) {
        const v = container.querySelector('#tpVideo');
        if (typeof document !== 'undefined' && document.pictureInPictureElement) {
          document.exitPictureInPicture?.().catch(() => {});
        } else if (typeof v?.requestPictureInPicture === 'function') {
          v.requestPictureInPicture().catch(() => flashStageToast('Thiết bị không hỗ trợ Hình trong hình'));
        } else {
          flashStageToast('Thiết bị không hỗ trợ Hình trong hình');
        }
        return;
      }
      if (e.target.closest('#tpFullscreenBtn')) {
        const stage = container.querySelector('#tpStage');
        if (!stage) return;
        if (document.fullscreenElement) document.exitFullscreen?.().catch(() => {});
        else (container.querySelector('.theater-layout') || stage).requestFullscreen?.().catch(() => {});
        return;
      }
      const dtab = e.target.closest('[data-tp-dtab]');
      if (dtab) {
        activeDrawerTab = dtab.getAttribute('data-tp-dtab') || 'cues';
        container.querySelectorAll('[data-tp-dtab]').forEach((b) => b.classList.toggle('active', b === dtab));
        updateDynamicPanels();
        return;
      }
      if (e.target.closest('#tpAutoScrollBtn')) {
        autoScrollCues = !autoScrollCues;
        const btn = container.querySelector('#tpAutoScrollBtn');
        if (btn) btn.classList.toggle('is-on', autoScrollCues);
        if (autoScrollCues && activeCueIndex >= 0) {
          scrollToCue(activeCueIndex);
          container.querySelector(`.tp-cue-row[data-cue-idx="${activeCueIndex}"]`)?.scrollIntoView?.({ block: 'nearest', behavior: 'smooth' });
        }
        return;
      }
      if (e.target.closest('[data-tp-cancel-next]')) {
        clearAutoNextTimer();
        return;
      }
      if (e.target.closest('#tpShuffleToggleBtn')) {
        isShuffleActive = !isShuffleActive;
        const baseIds = currentSeries?.episodes?.length
          ? currentSeries.episodes.map((ep) => ep.videoId)
          : getBaseQueueIds();
        activeQueueIds = isShuffleActive
          ? buildShuffledQueue(baseIds, currentItem?.videoId)
          : baseIds;
        updateDynamicPanels();
        return;
      }
      const nextBtn = e.target.closest('[data-tp-play-next]');
      if (nextBtn) {
        clearAutoNextTimer();
        const nextId = getNextTargetVideoId();
        if (nextId) {
          if (onPlayLibraryItem) {
            onPlayLibraryItem(nextId, currentSeries, {
              shuffle: isShuffleActive,
              openPlaylistTab: activeDrawerTab === 'playlist',
              customQueueIds: activeQueueIds,
            });
          } else if (onOpenSeries && currentSeries) {
            onOpenSeries(currentSeries.id, nextId);
          }
        }
        return;
      }
      const pickBtn = e.target.closest('[data-tp-pick]');
      if (pickBtn) {
        const vid = pickBtn.getAttribute('data-tp-pick');
        if (!vid || vid === currentItem?.videoId) return;
        if (onPlayLibraryItem) {
          onPlayLibraryItem(vid, currentSeries, {
            shuffle: isShuffleActive,
            openPlaylistTab: activeDrawerTab === 'playlist',
            customQueueIds: activeQueueIds,
          });
        } else {
          const item = librarySnapshot.find((i) => i.videoId === vid);
          if (item) openVideo(item, currentSeries, { autoPlay: true, shuffle: isShuffleActive, openPlaylistTab: activeDrawerTab === 'playlist', customQueueIds: activeQueueIds });
        }
        return;
      }
      if (e.target.closest('[data-tp-series]') && onOpenSeries) {
        pausePlayback();
        onOpenSeries(currentSeries?.id, null);
        return;
      }
      if (e.target.closest('[data-tp-ocr-review]') && currentItem?.subCache && onOpenOcrReview) {
        pausePlayback();
        onOpenOcrReview(currentItem.subCache.fileName);
        return;
      }
      const cueRow = e.target.closest('.tp-cue-row[data-cue-sec]');
      if (cueRow) {
        const v = container.querySelector('#tpVideo');
        if (v) {
          clearTimeout(seekTimer);
          pendingSeekTarget = null;
          setStagedPaused(false);
          v.currentTime = Number(cueRow.getAttribute('data-cue-sec')) || 0;
          v.play().catch(() => {});
        }
      }
    });

    const openVideo = async (
      item,
      series = null,
      { autoPlay = true, shuffle = false, openPlaylistTab = false, customQueueIds = null, customQueueLabel = null } = {},
    ) => {
      teardownMedia();
      const loadSeq = mediaLoadSeq;
      currentItem = item || null;
      currentSeries = series || null;
      subBundle = null;
      preparedUpTo = -1;
      cueSearchQuery = '';
      clearTimeout(cueSearchTimer);
      cueView = null;
      activeCueIndex = -1;
      isStagedPaused = !autoPlay;
      isShuffleActive = Boolean(shuffle);
      customQueueTitle = customQueueLabel || null;
      if (openPlaylistTab) activeDrawerTab = 'playlist';

      const baseIds = currentSeries?.episodes?.length
        ? currentSeries.episodes.map((ep) => ep.videoId)
        : (Array.isArray(customQueueIds) && customQueueIds.length ? customQueueIds : []);
      if (baseIds.length) {
        activeQueueIds = isShuffleActive
          ? buildShuffledQueue(baseIds, currentItem?.videoId)
          : baseIds.slice();
      } else {
        activeQueueIds = [];
      }

      const prefs = getPlayerPrefs() || {};
      const key = speedKey(currentItem, currentSeries);
      const layoutMem = key ? readSubLayoutMemory()?.[key] : null;
      playbackRate = rememberedSpeed(readSpeedMemory(), key, prefs.playbackRate);
      subMode = prefs.subMode || 'bilingual';
      signStyle = prefs.signStyle === 'box' ? 'box' : 'blend';
      if (subMode !== 'off') lastActiveSubMode = subMode;
      subLoading = true;
      fontSize = clampFontSize(layoutMem?.fontSize ?? prefs.fontSize ?? 18);
      subBgMode = layoutMem?.subBgMode || prefs.subBgMode || 'blur';
      subPosX = Number.isFinite(Number(layoutMem?.subPosX ?? prefs.subPosX)) ? Number(layoutMem?.subPosX ?? prefs.subPosX) : 50;
      subPosY = Number.isFinite(Number(layoutMem?.subPosY ?? prefs.subPosY)) ? Number(layoutMem?.subPosY ?? prefs.subPosY) : 78;
      subPosManual = layoutMem?.subPosY != null || (prefs.subPosY != null && Number(prefs.subPosY) !== 78);
      hardsubMaskOn = layoutMem?.hardsubMaskOn !== undefined ? Boolean(layoutMem.hardsubMaskOn) : (prefs.subAutoAlignHardsub !== false);
      theaterMode = Boolean(prefs.theaterMode);
      theaterRailCollapsed = prefs.theaterRailCollapsed !== undefined ? Boolean(prefs.theaterRailCollapsed) : theaterMode;
      dubEnabled = Boolean(prefs.dubEnabled);
      normalVolume = Number.isFinite(Number(prefs.volume)) ? Number(prefs.volume) : 0.85;
      isMuted = Boolean(prefs.muted);

      mountPlayerShell();
      if (!currentItem) {
        subLoading = false;
        return;
      }
      if (currentItem.streamUrl) {
        subLoading = false;
        externalCleanup = onExternalMounted?.(container, currentItem) || null;
        return;
      }

      const base = getServerBase();
      try {
        const [subRes, infoRes] = await Promise.all([
          fetch(`${base}/subtitles/${encodeURIComponent(currentItem.videoId)}`).then((r) => (r.ok ? r.json() : null)).catch(() => null),
          fetch(`${base}/stream-info/${encodeURIComponent(currentItem.videoId)}`).then((r) => (r.ok ? r.json() : null)).catch(() => null),
        ]);
        if (loadSeq !== mediaLoadSeq || currentItem?.videoId !== item.videoId) return;
        subBundle = subRes;
        if (subRes?.signs?.length && typeof window !== 'undefined' && window.SignBlend) {
          window.SignBlend.ensureSignFontsLoaded?.();
          if (typeof window.SignBlend.Client === 'function' && typeof window.SignBlend.Client.prototype?.preloadFonts === 'function') signClient ||= new window.SignBlend.Client();
          signClient?.preloadFonts?.();
        }
        alignSubToHardsub();
        if (subRes?.partial && typeof SubtitleSource !== 'undefined' && typeof SubtitleMerge !== 'undefined') {
          subtitlePoll = SubtitleSource.pollSubtitles({
            base, videoId: item.videoId, initial: subRes, merge: SubtitleMerge.applyBundle,
            position: () => container.querySelector('#tpVideo')?.currentTime || 0,
            onStatus: (status) => {
              if (loadSeq !== mediaLoadSeq || currentItem?.videoId !== item.videoId) return;
              const root = container.querySelector('#tpSubtitleStatus');
              if (root && typeof SubtitleStatus !== 'undefined') { root.hidden = false; SubtitleStatus.render(root, status); }
            },
            onBundle: (next) => {
              if (loadSeq !== mediaLoadSeq || currentItem?.videoId !== item.videoId) return;
              const body = container.querySelector('#tpDrawerBody');
              const scrollTop = body?.scrollTop;
              subBundle = next;
              alignSubToHardsub();
              updateDynamicPanels();
              if (body && scrollTop != null) body.scrollTop = scrollTop;
            },
          });
        }
        subLoading = false;
        const pill = container.querySelector('#tpSourcePill');
        if (infoRes?.source && pill) {
          const loadingText = container.querySelector('#tpLoadingText');
          if (loadingText && !container.querySelector('#tpLoadingOverlay').classList.contains('tp-loading-error')) {
            loadingText.textContent = infoRes.source === 'local' ? 'Đang nạp video…' : 'Đang kết nối Google Drive…';
          }
          pill.textContent = infoRes.source === 'local'
            ? '✓ Đã lưu về máy · Phát offline'
            : '☁ Phát trực tiếp từ Google Drive';
          const topSource = container.querySelector('#tpTopSource');
          if (topSource && infoRes.source === 'local') topSource.textContent = 'Đã lưu về máy';
        }
        // Update panels and control bar in-place without recreating <video id="tpVideo">.
        updateDynamicPanels();
      } catch {
        if (loadSeq === mediaLoadSeq) {
          subLoading = false;
          updateDynamicPanels();
        }
      }
    };

    const pausePlayback = () => {
      stopDub(false);
      clearAutoNextTimer();
      const v = container.querySelector('#tpVideo');
      if (v && !v.paused) {
        try {
          v.pause();
        } catch {}
      }
      persistProgress(true);
    };

    const syncLibraryContext = (items = [], findSeriesForVideo = null) => {
      librarySnapshot = Array.isArray(items) ? items : [];
      if (currentItem) {
        const updated = librarySnapshot.find((i) => i.videoId === currentItem.videoId);
        if (updated) currentItem = updated;
        if (container.querySelector('#tpDrawerBody')) {
          updateDynamicPanels();
        }
      }
    };

    const ensureDefaultVideo = (items = [], findSeriesForVideo = null) => {
      librarySnapshot = Array.isArray(items) ? items : [];
      if (currentItem) {
        const fresh = librarySnapshot.find((i) => i.videoId === currentItem.videoId);
        if (fresh) currentItem = fresh;
        return;
      }
      const def = pickDefaultLibraryItem(librarySnapshot);
      if (def) {
        const ser = typeof findSeriesForVideo === 'function' ? findSeriesForVideo(def.videoId) : null;
        openVideo(def, ser, { autoPlay: false });
      } else {
        mountPlayerShell();
      }
    };

    /** Stops an external source and empties the player. */
    const closeExternal = () => {
      if (!currentItem?.streamUrl) return;
      teardownMedia();
      const v = container.querySelector('#tpVideo');
      v?.pause?.();
      v?.removeAttribute?.('src');
      v?.load?.();
      currentItem = null;
      container.innerHTML = '';
    };

    const destroy = () => {
      clearTimeout(videoClickTimer);
      clearTimeout(cueSearchTimer);
      teardownMedia();
      document.removeEventListener?.('keydown', onDocKeydown);
      document.removeEventListener?.('fullscreenchange', onFullscreenChange);
    };

    return {
      openVideo,
      ensureDefaultVideo,
      syncLibraryContext,
      pausePlayback,
      closeExternal,
      animateLayout: motion.run,
      cancelMotion: motion.cancel,
      render: mountPlayerShell,
      destroy,
      getCurrentItem: () => currentItem,
      isTheaterMode: () => theaterMode,
    };
  }

  return {
    SUB_MODES,
    FONT_SIZES,
    shortcutAction,
    nextSubMode,
    subModeLabel,
    formatTime,
    isWatchedProgress,
    computeDubRate,
    findActiveCueIndex,
    getNextSeriesEpisode,
    buildShuffledQueue,
    getNextQueueVideoId,
    pickDefaultLibraryItem,
    createController,
    seekZone,
    speedKey,
    rememberedSpeed,
    clampFontSize,
    computeRenderedVideoRect,
    createLayoutMotion,
    computeSignRect,
    computeScaledFontSize,
  };
})();

if (typeof module !== 'undefined') module.exports = TheaterPlayer;
