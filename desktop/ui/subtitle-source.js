const SubtitleSource = (() => {
  const escapeHtml = (str) =>
    String(str ?? '').replace(/[&<>"']/g, (c) => ({
      '&': '&amp;',
      '<': '&lt;',
      '>': '&gt;',
      '"': '&quot;',
      "'": '&#39;',
    }[c]));

  const ICONS = {
    yt: '<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5"><rect x="1.75" y="3.25" width="12.5" height="9.5" rx="2"/><path d="M6.8 6.5a1.6 1.6 0 1 0 0 3M11 6.5a1.6 1.6 0 1 0 0 3"/></svg>',
    ocr: '<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5"><path d="M2.5 5.5V3.5a1 1 0 0 1 1-1h2M10.5 2.5h2a1 1 0 0 1 1 1v2M13.5 10.5v2a1 1 0 0 1-1 1h-2M5.5 13.5h-2a1 1 0 0 1-1-1v-2"/><path d="M5 8h6M6 10.5h4"/></svg>',
    whisper: '<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round"><path d="M3 6.5v3M5.5 4.5v7M8 2.5v11M10.5 4.5v7M13 6.5v3"/></svg>',
    hybrid: '<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round"><rect x="2" y="3" width="8" height="8" rx="1.5"/><path d="M12.5 5.5v5M14.5 7v2M4.5 7h3"/></svg>',
    neutral: '<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5"><rect x="2.25" y="3.25" width="11.5" height="9.5" rx="2"/><path d="M5 7h6M5 9.5h4"/></svg>',
  };

  const SOURCE_MAP = {
    'youtube-cc': {
      key: 'youtube-cc',
      label: 'YouTube CC',
      tone: 'yt',
      isOcr: false,
      tooltipSub: 'Phụ đề lấy trực tiếp từ YouTube Closed Captions',
    },
    'youtube-cc-target': {
      key: 'youtube-cc',
      label: 'YouTube CC',
      tone: 'yt',
      isOcr: false,
      tooltipSub: 'Phụ đề lấy trực tiếp từ YouTube Closed Captions',
    },
    'hardsub-ocr': {
      key: 'hardsub-ocr',
      label: 'Video OCR',
      tone: 'ocr',
      isOcr: true,
      tooltipSub: 'Nhận diện chữ hardsub trực tiếp từ khung hình video',
    },
    'hardsub-ocr-target': {
      key: 'hardsub-ocr',
      label: 'Video OCR',
      tone: 'ocr',
      isOcr: true,
      tooltipSub: 'Nhận diện chữ hardsub trực tiếp từ khung hình video',
    },
    ocr: {
      key: 'hardsub-ocr',
      label: 'Video OCR',
      tone: 'ocr',
      isOcr: true,
      tooltipSub: 'Nhận diện chữ hardsub trực tiếp từ khung hình video',
    },
    'hardsub-ocr+whisper': {
      key: 'hardsub-ocr+whisper',
      label: 'Video OCR + Whisper',
      tone: 'hybrid',
      isOcr: true,
      tooltipSub: 'Quét hardsub OCR kết hợp Whisper chép bù đoạn thiếu',
    },
    whisper: {
      key: 'whisper',
      label: 'Whisper STT',
      tone: 'whisper',
      isOcr: false,
      tooltipSub: 'Chuyển giọng nói thành văn bản từ audio bằng Whisper',
    },
  };

  const formatSourceLabel = (source) => {
    const raw = String(source ?? '').trim();
    if (!raw) return SOURCE_MAP.whisper;
    const normalized = raw.toLowerCase();
    if (SOURCE_MAP[normalized]) return SOURCE_MAP[normalized];
    const isWhisperLike = normalized.startsWith('whisper');
    return {
      key: normalized,
      label: raw,
      tone: isWhisperLike ? 'whisper' : 'neutral',
      isOcr: normalized.includes('ocr'),
      tooltipSub: isWhisperLike
        ? SOURCE_MAP.whisper.tooltipSub
        : 'Nguồn phụ đề của bản dịch này',
    };
  };

  const formatOcrEngine = (engine) => {
    const raw = String(engine ?? '').trim();
    if (!raw) return null;
    const norm = raw.toLowerCase();
    if (norm === 'apple-vision' || norm === 'apple vision') {
      return {
        label: 'Apple Vision',
        tooltipSub: 'Engine OCR tích hợp macOS · quét khung hình cục bộ',
      };
    }
    if (norm === 'ppocr-onnx' || norm === 'ppocr' || norm === 'pp-ocr') {
      return {
        label: 'PP-OCR',
        tooltipSub: 'Engine PP-OCR ONNX · quét hardsub cục bộ',
      };
    }
    if (norm.startsWith('pp-ocr') || norm.startsWith('ppocr')) {
      return {
        label: raw,
        tooltipSub: 'Engine PP-OCR ONNX · quét hardsub cục bộ',
      };
    }
    return {
      label: raw,
      tooltipSub: 'Engine nhận diện chữ từ khung hình video',
    };
  };

  const inferJobSource = (job, exportSub = null) => {
    const explicit = exportSub?.source || job?.subtitleSource;
    let source = explicit ? String(explicit).trim() : '';

    if (!source && job) {
      const steps = Array.isArray(job.steps) ? job.steps : [];
      const tracks = Array.isArray(job.tracks) ? job.tracks : [];
      const hasOcr = steps.includes('ocr') || tracks.some((t) => t?.id === 'ocr');
      const hasWhisper =
        steps.includes('whisper') ||
        steps.includes('gap_fill_whisper') ||
        tracks.some((t) => t?.id === 'whisper');

      if (hasOcr && hasWhisper) source = 'hardsub-ocr+whisper';
      else if (hasOcr) source = 'hardsub-ocr';
      else if (hasWhisper) source = 'whisper';
      else if ((job.kind || 'cloud') === 'translate' && steps.includes('translate')) source = 'youtube-cc';
    }

    if (!source) return null;
    const meta = formatSourceLabel(source);
    const ocrEngine = meta.isOcr ? (exportSub?.ocrEngine || job?.providers?.ocr || null) : null;
    return { source, ocrEngine };
  };

  const renderSourcePill = (opts = {}) => {
    const {
      source,
      ocrEngine = null,
      compact = false,
      inline = false,
    } = opts || {};
    const meta = formatSourceLabel(source);
    const engineInfo = meta.isOcr ? formatOcrEngine(ocrEngine) : null;
    const iconSvg = ICONS[meta.tone] || ICONS.neutral;

    const tooltipMain = engineInfo
      ? `Nguồn: ${meta.label} · Engine: ${engineInfo.label}`
      : `Nguồn: ${meta.label}`;
    const tooltipSub = engineInfo ? engineInfo.tooltipSub : meta.tooltipSub;

    const cls = [
      'sub-source-pill',
      `tone-${meta.tone}`,
      compact ? 'is-compact' : '',
      inline ? 'is-inline' : '',
    ].filter(Boolean).join(' ');

    const engineHtml = engineInfo
      ? `<span class="sub-source-engine">· ${escapeHtml(engineInfo.label)}</span>`
      : '';

    return `<span class="${cls}" tabindex="0" data-tooltip="${escapeHtml(tooltipMain)}" data-tooltip-sub="${escapeHtml(tooltipSub)}"><span class="sub-source-icon" aria-hidden="true">${iconSvg}</span><span class="sub-source-label">${escapeHtml(meta.label)}</span>${engineHtml}</span>`;
  };

  function pollSubtitles({ base, videoId, initial, fetchFn = fetch, merge, onBundle, onStatus = () => {}, position, setTimer = setTimeout, clearTimer = clearTimeout }) {
    let current = initial, stopped = false, timer, lastFocus = 0;
    const endpoint = `${base}/subtitles/${encodeURIComponent(videoId)}`;
    async function focus() {
      try { await fetchFn(`${endpoint}/focus`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ video_id: videoId, position_sec: Math.max(0, Number(position()) || 0) }) }); } catch {}
    }
    async function tick() {
      if (stopped) return;
      try {
        const response = await fetchFn(`${endpoint}/status`);
        if (response.ok) {
          const status = await response.json();
          if (stopped) return;
          onStatus(status);
          if (status.version !== current?.rev) {
            const data = await fetchFn(`${endpoint}?since=${encodeURIComponent(current?.rev ?? '')}`);
            if (data.ok) {
              const next = await data.json();
              if (stopped) return;
              const merged = merge(current, next);
              if (merged !== current) { current = merged; onBundle(merged); }
            }
          }
          if (status.complete) return;
        }
        if (Date.now() - lastFocus >= 5000) { lastFocus = Date.now(); await focus(); }
      } catch {}
      if (!stopped) timer = setTimer(tick, 2000);
    }
    timer = setTimer(tick, 2000);
    return { stop() { stopped = true; clearTimer(timer); }, focus };
  }

  return {
    pollSubtitles,
    formatSourceLabel,
    formatOcrEngine,
    inferJobSource,
    renderSourcePill,
  };
})();

if (typeof module !== 'undefined') module.exports = SubtitleSource;
