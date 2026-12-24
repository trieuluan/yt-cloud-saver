/**
 * Slide-over detail panel for active/errored/cancelled/completed translation jobs
 * (and Cloud jobs in subtitle phase 2/3) inside the Activity view.
 */
const TranslateDetail = (() => {
  const ICONS = {
    ocr: '<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.55"><path d="M2.5 5.5V3.5a1 1 0 0 1 1-1h2M10.5 2.5h2a1 1 0 0 1 1 1v2M13.5 10.5v2a1 1 0 0 1-1 1h-2M5.5 13.5h-2a1 1 0 0 1-1-1v-2"/><path d="M5 8h6M6 10.5h4"/></svg>',
    whisper: '<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round"><path d="M3 6.5v3M5.5 4.5v7M8 2.5v11M10.5 4.5v7M13 6.5v3"/></svg>',
    hybrid: '<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round"><rect x="2" y="3" width="8" height="8" rx="1.5"/><path d="M12.5 5.5v5M14.5 7v2M4.5 7h3"/></svg>',
    check: '<svg class="dp-step-ico" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="m3.5 8.3 3 3 6-6.5"/></svg>',
    close: '<svg class="ui-ico" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round"><path d="m4.2 4.2 7.6 7.6m0-7.6-7.6 7.6"/></svg>',
    search: '<svg class="dp-search-ico" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.65" stroke-linecap="round"><circle cx="7.2" cy="7.2" r="4.6"/><path d="m10.7 10.7 2.8 2.8"/></svg>',
    alert: '<svg class="dp-banner-ico" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.65" stroke-linecap="round" stroke-linejoin="round"><path d="M8 2.2 14.2 13H1.8L8 2.2Z"/><path d="M8 6.3v3.3M8 11.4v.1"/></svg>',
    stop: '<svg class="dp-banner-ico" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.65"><circle cx="8" cy="8" r="5.8"/><rect x="6" y="6" width="4" height="4" rx="0.6" fill="currentColor" stroke="none"/></svg>',
    checkCircle: '<svg class="dp-banner-ico" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.65" stroke-linecap="round" stroke-linejoin="round"><circle cx="8" cy="8" r="5.8"/><path d="m5.5 8.1 1.7 1.7 3.3-3.6"/></svg>',
    chevronRight: '<svg class="ui-ico" style="width:12px;height:12px" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="m6 4 4 4-4 4"/></svg>',
    arrowDown: '<svg class="ui-ico" style="width:13px;height:13px" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"><path d="M8 3.2v9.4m0 0L4.4 9M8 12.6l3.6-3.6"/></svg>',
    arrowUp: '<svg class="ui-ico" style="width:12px;height:12px" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M8 13V3m0 0L4.5 6.5M8 3l3.5 3.5"/></svg>',
    retry: '<svg class="ui-ico" style="width:12px;height:12px" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"><path d="M13 5.2A5.3 5.3 0 0 0 3.6 4.4M3 2.5v2.5h2.5"/><path d="M3 10.8a5.3 5.3 0 0 0 9.4.8"/></svg>',
  };

  const cueIdentityKey = (cue) => `${Number(cue?.startMs) || 0}:${String(cue?.original || '')}`;

  const computeFrontierTarget = (items = []) => {
    if (!Array.isArray(items) || !items.length) return { mode: 'bottom', index: 0 };
    const trIdx = items.findIndex((c) => Boolean(c?.translating) && !c?.provisional);
    if (trIdx >= 0) {
      return { mode: 'translating', index: Math.max(0, trIdx - 1) };
    }
    for (let index = items.length - 1; index >= 0; index -= 1) {
      if (items[index]?.translating) return { mode: 'translating', index };
    }
    let lastDone = -1;
    for (let i = items.length - 1; i >= 0; i -= 1) {
      const s = items[i]?.state;
      if (s === 'final' || s === 'passthrough') {
        lastDone = i;
        break;
      }
    }
    let pendIdx = -1;
    if (lastDone >= 0) {
      for (let i = lastDone + 1; i < items.length; i += 1) {
        if (items[i]?.state === 'pending') {
          pendIdx = i;
          break;
        }
      }
    }
    if (pendIdx < 0) pendIdx = items.findIndex((c) => c?.state === 'pending');
    if (pendIdx >= 0) {
      return { mode: 'pending', index: Math.max(0, pendIdx - 1) };
    }
    return { mode: 'bottom', index: items.length - 1 };
  };

  const escapeHtml = (str) => String(str ?? '').replace(/[&<>"']/g, (c) => ({
    '&': '&amp;',
    '<': '&lt;',
    '>': '&gt;',
    '"': '&quot;',
    "'": '&#39;',
  }[c]));

  const formatTime = (ms) => {
    const s = Math.floor(Math.max(0, Number(ms) || 0) / 1000);
    const h = Math.floor(s / 3600);
    const m = Math.floor((s % 3600) / 60);
    const sec = s % 60;
    if (h > 0) return `${h}:${String(m).padStart(2, '0')}:${String(sec).padStart(2, '0')}`;
    return `${String(m).padStart(2, '0')}:${String(sec).padStart(2, '0')}`;
  };

  const formatNum = (n) => Number(n || 0).toLocaleString('vi-VN');

  const cueOffsetIndex = (offsets, value) => {
    if (!offsets || offsets.length < 2) return 0;
    let lo = 0;
    let hi = offsets.length - 1;
    while (lo < hi) {
      const mid = Math.floor((lo + hi + 1) / 2);
      if (offsets[mid] <= value) lo = mid;
      else hi = mid - 1;
    }
    return Math.min(lo, Math.max(0, offsets.length - 2));
  };

  const isTerminalStatus = (status) => {
    const s = String(status || '').toLowerCase();
    return s === 'done' || s === 'error' || s === 'cancelled';
  };

  const createState = () => ({
    open: false,
    activeJobId: null,
    jobSnapshot: null,
    matchedSub: null,
    rawCursor: null,
    bundleCursor: null,
    provisionalCursor: null,
    provisional: new Map(),
    animatedProvisional: new Map(),
    meta: null,
    cues: [],
    signs: [],
    activeTab: 'cues',
    search: '',
    autoScroll: true,
    newCueCount: 0,
    errorCursor: 0,
    focusedErrorIdx: null,
    hasLoadedSnapshot: false,
    justTranslatedUntil: new Map(),
    pollInFlight: false,
    finalSyncDone: false,
    pendingFinalSync: false,
    syncEpoch: 0,
    lastTriggerSelector: null,
  });

  const canOpenForJob = (job) => {
    if (!job) return false;
    if ((job.kind || 'cloud') === 'translate') return true;
    return job.kind === 'cloud' && job.phase === 'subtitle';
  };

  const applySnapshot = (st, resp) => {
    if (!resp || !st.open || !st.activeJobId) return false;
    if (resp.meta?.jobId && resp.meta.jobId !== st.activeJobId) return false;
    if (resp.unchanged) {
      return false;
    }
    const previousProvisional = st.provisional || new Map();
    if (Array.isArray(resp.provisional)) {
      st.provisional = new Map(resp.provisional.map((cue) => [cueIdentityKey(cue), cue.translated]));
      st.provisionalCursor = resp.provisionalCursor || 'none';
    }
    if (resp.provisionalOnly) {
      let changed = false;
      const cues = st.cues.map((cue) => {
        const provisional = st.provisional.get(cueIdentityKey(cue)) || '';
        if (cue.provisional === provisional) return cue;
        changed = true;
        return { ...cue, provisional };
      });
      if (changed) st.cues = cues;
      return changed;
    }
    const prevRawCount = st.cues.length;
    const prevTrCount = st.meta?.translatedCueCount
      ?? st.cues.filter((c) => c.state === 'final' || c.state === 'passthrough').length;
    const prevStates = new Map();
    if (st.hasLoadedSnapshot) {
      for (const c of st.cues) {
        prevStates.set(cueIdentityKey(c), c.state);
      }
    }

    st.rawCursor = resp.rawCursor || 'none';
    st.bundleCursor = resp.bundleCursor || 'none';
    st.meta = resp.meta || st.meta;
    st.cues = Array.isArray(resp.cues) ? resp.cues : [];
    for (const cue of st.cues) cue.provisional = st.provisional.get(cueIdentityKey(cue)) || '';
    st.signs = Array.isArray(resp.signs) ? resp.signs : [];

    const nowMs = Date.now();
    if (st.justTranslatedUntil instanceof Map) {
      for (const [k, exp] of st.justTranslatedUntil.entries()) {
        if (exp <= nowMs) st.justTranslatedUntil.delete(k);
      }
      if (st.hasLoadedSnapshot) {
        for (const c of st.cues) {
          if (c.state === 'final' || c.state === 'passthrough') {
            const prev = prevStates.get(cueIdentityKey(c));
            if ((prev === 'pending' || prev === undefined && prevRawCount > 0) && previousProvisional.get(cueIdentityKey(c)) !== c.translated) {
              st.justTranslatedUntil.set(cueIdentityKey(c), nowMs + 1400);
            }
          }
        }
      }
    }
    st.hasLoadedSnapshot = true;

    if (!st.autoScroll && st.activeTab === 'cues') {
      const nextTrCount = st.meta?.translatedCueCount
        ?? st.cues.filter((c) => c.state === 'final' || c.state === 'passthrough').length;
      const addedRaw = Math.max(0, st.cues.length - prevRawCount);
      const addedTr = Math.max(0, nextTrCount - prevTrCount);
      st.newCueCount += Math.max(addedRaw, addedTr);
    }
    return true;
  };

  const formatSpeakerLabel = (spk) => {
    if (!spk) return { cls: '', label: '' };
    const cls = spk.startsWith('M:') ? 'm' : spk.startsWith('F:') ? 'f' : '';
    const label = spk.replace(/^M:/, 'Nam ').replace(/^F:/, 'Nữ ').replace(/^U:/, 'Người ');
    return { cls, label };
  };

  const inferSourceInfo = (job, meta) => {
    const rawSource = meta?.source || job?.subtitleSource || '';
    const ocrEngine = meta?.ocrEngine || null;
    if (rawSource === 'whisper') return { source: 'whisper', tone: 'whisper', label: 'Whisper STT', engine: '' };
    if (rawSource === 'hardsub-ocr+whisper') {
      return { source: 'hardsub-ocr+whisper', tone: 'hybrid', label: 'Video OCR + Whisper', engine: ocrEngine || '' };
    }
    if (rawSource.startsWith('hardsub-ocr')) {
      return { source: 'hardsub-ocr', tone: 'ocr', label: 'Video OCR', engine: ocrEngine || '' };
    }
    if (rawSource === 'youtube-cc' || rawSource === 'youtube-cc-target') {
      return { source: rawSource, tone: 'ocr', label: 'YouTube CC', engine: '' };
    }
    const tracks = Array.isArray(job?.tracks) ? job.tracks : [];
    const hasOcr = tracks.some((t) => t.id === 'ocr');
    const hasWhisper = tracks.some((t) => t.id === 'whisper');
    if (hasOcr && hasWhisper) {
      return { source: 'hardsub-ocr+whisper', tone: 'hybrid', label: 'Video OCR + Whisper', engine: job?.providers?.ocr || '' };
    }
    if (hasWhisper) return { source: 'whisper', tone: 'whisper', label: 'Whisper STT', engine: '' };
    if (hasOcr) return { source: 'hardsub-ocr', tone: 'ocr', label: 'Video OCR', engine: job?.providers?.ocr || '' };
    return { source: 'hardsub-ocr', tone: 'ocr', label: 'Phụ đề AI', engine: '' };
  };

  const sourcePillHtml = (info) => {
    const ico = ICONS[info.tone] || ICONS.ocr;
    const eng = info.engine && info.source !== 'whisper'
      ? `<span class="sub-source-engine">· ${escapeHtml(info.engine)}</span>`
      : '';
    return `<span class="sub-source-pill tone-${info.tone} is-inline">${ico}<span>${escapeHtml(info.label)}</span>${eng}</span>`;
  };

  const buildViewModel = (st) => {
    const job = st.jobSnapshot || {};
    const meta = st.meta || {};
    const status = String(job.status || meta.status || 'downloading').toLowerCase();
    const isCloud = (job.kind || meta.kind) === 'cloud';
    const tracks = Array.isArray(job.tracks) ? job.tracks : [];
    const ocrTrack = tracks.find((t) => t.id === 'ocr');
    const trTrack = tracks.find((t) => t.id === 'translate');
    const whTrack = tracks.find((t) => t.id === 'whisper');
    const scanTrack = ocrTrack || whTrack;
    const failedTrack = tracks.find((t) => t.state === 'error');
    const sourceInfo = inferSourceInfo(job, meta);

    let badgeText = 'Đang xử lý';
    let badgeTone = 'running';
    if (status === 'done') {
      badgeText = 'Hoàn tất';
      badgeTone = 'done';
    } else if (status === 'cancelled') {
      badgeText = 'Đã huỷ';
      badgeTone = 'cancelled';
    } else if (status === 'error' || failedTrack) {
      badgeText = failedTrack?.id === 'ocr' ? 'Lỗi OCR' : failedTrack?.id === 'translate' ? 'Lỗi Dịch' : 'Lỗi';
      badgeTone = 'error';
    } else if (status === 'queued') {
      badgeText = 'Đang chờ';
      badgeTone = 'prepare';
    } else if (isCloud) {
      badgeText = `Phụ đề · ${job.step || 'Bước 2/3'}`;
      badgeTone = 'cloud-sub';
    } else if (job.phase === 'prepare') {
      badgeText = 'Chuẩn bị';
      badgeTone = 'prepare';
    } else if (whTrack && !ocrTrack) {
      badgeText = 'Whisper 1 rãnh';
      badgeTone = 'running';
    } else {
      badgeText = 'Nhận dạng & Dịch';
      badgeTone = 'running';
    }

    const phases = Array.isArray(job.phases) ? job.phases : [];
    const prepPhase = phases.find((p) => p.id === 'prepare');
    const procPhase = phases.find((p) => p.id === 'process');
    const compPhase = phases.find((p) => p.id === 'complete');
    const steps = [];
    if (isCloud) {
      steps.push({ label: 'Tải MP4', state: 'done' });
    } else {
      steps.push({
        label: 'Chuẩn bị',
        state: status === 'done' || prepPhase?.status === 'done' ? 'done' : prepPhase?.status === 'active' ? 'active' : 'pending',
      });
    }
    const isWhisperOnly = sourceInfo.source === 'whisper';
    steps.push({
      label: isWhisperOnly ? 'Whisper STT' : 'Quét OCR',
      state: status === 'done' || scanTrack?.state === 'done'
        ? 'done'
        : scanTrack?.state === 'error'
          ? 'error'
          : status === 'cancelled'
            ? 'cancelled'
            : scanTrack?.state === 'running' || (!scanTrack && procPhase?.status === 'active')
              ? 'active'
              : 'pending',
    });
    steps.push({
      label: 'Dịch AI',
      state: status === 'done' || trTrack?.state === 'done'
        ? 'done'
        : trTrack?.state === 'error'
          ? 'error'
          : status === 'cancelled'
            ? 'cancelled'
            : trTrack?.state === 'running'
              ? 'active'
              : 'pending',
    });
    steps.push({
      label: isCloud ? 'Gắn sub' : 'Ghi sub',
      state: status === 'done' || compPhase?.status === 'done' ? 'done' : compPhase?.status === 'active' ? 'active' : 'pending',
    });
    if (isCloud) {
      steps.push({ label: 'Upload Drive', state: status === 'done' ? 'done' : 'pending' });
    }

    const rawCount = Number(meta.rawCueCount ?? st.cues.length) || 0;
    const trCount = Number(meta.translatedCueCount ?? st.cues.filter((c) => c.state === 'final' || c.state === 'passthrough').length) || 0;
    const errCount = Number(meta.failedCueCount ?? st.cues.filter((c) => c.state === 'failed').length) || 0;
    const pendingCount = Math.max(0, rawCount - trCount - errCount);
    const totalChunks = Number(meta.totalChunks) || 0;
    const completedChunks = Number(meta.completedChunks) || 0;
    const totalDurationMs = meta.totalDurationMs || scanTrack?.totalMs || null;
    const scannedMs = Number(meta.scannedMs ?? scanTrack?.processedMs ?? 0) || 0;
    const scanPct = totalDurationMs > 0
      ? Math.min(100, Math.round((scannedMs / totalDurationMs) * 100))
      : totalChunks > 0
        ? Math.min(100, Math.round((completedChunks / totalChunks) * 100))
        : (status === 'done' ? 100 : 0);

    let scanLane;
    if (status === 'done') {
      scanLane = {
        label: isWhisperOnly ? 'Hoàn tất Whisper' : sourceInfo.source === 'hardsub-ocr+whisper' ? 'Hoàn tất OCR + Whisper' : 'Hoàn tất quét nguồn',
        val: totalDurationMs ? formatTime(totalDurationMs) : `${formatNum(rawCount)} cue`,
        pct: 100,
        laneCls: 'is-done',
        sub: 'Đã quét xong toàn bộ thời lượng video',
        fill: 'fill-done',
      };
    } else if (scanTrack?.state === 'done') {
      scanLane = {
        label: totalChunks > 0 ? `OCR xong · ${totalChunks}/${totalChunks} đoạn` : 'Quét nguồn xong',
        val: totalDurationMs ? `${formatTime(totalDurationMs)} / ${formatTime(totalDurationMs)}` : `${formatNum(rawCount)} cue`,
        pct: 100,
        laneCls: 'is-done',
        sub: `Đã lưu an toàn ${formatNum(rawCount)} cue gốc & ${formatNum(st.signs.length)} chữ cảnh`,
        fill: 'fill-done',
      };
    } else if (scanTrack?.state === 'error') {
      scanLane = {
        label: 'Lỗi quét nguồn',
        val: totalDurationMs ? `${formatTime(scannedMs)} / ${formatTime(totalDurationMs)}` : 'Tạm dừng',
        pct: scanPct,
        laneCls: 'is-error',
        sub: scanTrack?.error?.message || job.error || 'Quá trình quét nguồn gặp lỗi',
        fill: 'fill-error',
      };
    } else if (status === 'cancelled') {
      const segText = totalChunks > 0 ? `ở đoạn ${Math.min(totalChunks, completedChunks + 1)}/${totalChunks}` : '';
      scanLane = {
        label: `Đã dừng ${segText}`.trim(),
        val: totalDurationMs ? `${formatTime(scannedMs)} / ${formatTime(totalDurationMs)}` : formatTime(scannedMs),
        pct: scanPct,
        laneCls: '',
        sub: rawCount > 0 ? `Đã lưu tạm ${formatNum(rawCount)} cue gốc` : 'Chưa có câu thoại được lưu',
        fill: 'fill-cancel',
      };
    } else if (!isWhisperOnly && scanTrack?.state === 'waiting' && completedChunks > 0 && totalChunks > 0) {
      scanLane = {
        label: `OCR xong ${completedChunks}/${totalChunks} đoạn · đang chờ dịch`,
        val: totalDurationMs ? `${formatTime(scannedMs)} / ${formatTime(totalDurationMs)}` : formatTime(scannedMs),
        pct: scanPct,
        laneCls: '',
        sub: `Xong ${completedChunks} đoạn · ${formatNum(rawCount)} cue · ${formatNum(st.signs.length)} chữ cảnh`,
        fill: 'fill-ocr',
      };
    } else if (rawCount === 0) {
      const curSeg = totalChunks > 0 ? `Đoạn 1/${totalChunks}` : 'Đoạn mở đầu';
      const scanningOcr = (status === 'downloading' || status === 'uploading') && !isWhisperOnly && scanTrack?.state === 'running' && totalChunks > 0;
      scanLane = {
        label: status === 'queued' ? 'Đang chờ tới lượt' : scanningOcr ? `OCR đang quét đoạn ${Math.min(totalChunks, completedChunks + 1)}/${totalChunks}` : `Thăm dò · ${curSeg}`,
        val: totalDurationMs ? `00:00 / ${formatTime(totalDurationMs)}` : '00:00',
        pct: 0,
        laneCls: '',
        sub: status === 'queued' ? 'Tác vụ đang xếp hàng chờ chạy' : 'Đang quét đoạn mở đầu (chưa có câu thoại)',
        fill: isWhisperOnly ? 'fill-whisper' : 'fill-ocr',
      };
    } else {
      const curChunk = totalChunks > 0 ? Math.min(totalChunks, completedChunks + 1) : 0;
      const lbl = isWhisperOnly
        ? (totalChunks > 0 ? `Whisper chunk ${curChunk}/${totalChunks}` : 'Đang chép Whisper')
        : (totalChunks > 0 ? `OCR đang quét đoạn ${curChunk}/${totalChunks}` : 'Đang quét nguồn');
      scanLane = {
        label: lbl,
        val: totalDurationMs ? `${formatTime(scannedMs)} / ${formatTime(totalDurationMs)}` : formatTime(scannedMs),
        pct: scanPct,
        laneCls: '',
        sub: isWhisperOnly
          ? `Xong ${completedChunks} phần (${formatNum(rawCount)} cue)`
          : `Xong ${completedChunks} đoạn · ${formatNum(rawCount)} cue · ${formatNum(st.signs.length)} chữ cảnh`,
        fill: isWhisperOnly ? 'fill-whisper' : 'fill-ocr',
      };
    }

    const lastTrCue = [...st.cues].reverse().find((c) => c.state === 'final' || c.state === 'passthrough');
    const trPct = rawCount > 0 ? Math.min(100, Math.round((trCount / rawCount) * 100)) : (status === 'done' ? 100 : 0);
    const translatingCount = Number(meta.translatingCueCount ?? st.cues.filter((c) => c.translating).length) || 0;
    const batchStart = meta.activeBatchStartIdx;
    const batchEnd = meta.activeBatchEndIdx;
    const waitingCount = Math.max(0, pendingCount - translatingCount);
    let trLane;
    if (status === 'done') {
      const reviewPending = st.matchedSub
        ? (Number(st.matchedSub.mismatchCount) || 0) + (Number(st.matchedSub.duplicateCount) || 0) + (Number(st.matchedSub.noiseCount) || 0)
        : 0;
      trLane = {
        label: `Dịch ${formatNum(trCount)} / ${formatNum(rawCount)} cue`,
        val: '100%',
        pct: 100,
        laneCls: 'is-done',
        sub: `${formatNum(st.signs.length)} chữ cảnh${reviewPending > 0 ? ` · ${reviewPending} mục cần rà soát` : ''}`,
        fill: 'fill-done',
      };
    } else if (trTrack?.state === 'error') {
      const code = trTrack?.error?.code ? `HTTP ${trTrack.error.code} · ` : '';
      trLane = {
        label: `Dịch dừng · ${formatNum(trCount)} / ${formatNum(rawCount)}`,
        val: 'Tạm dừng',
        pct: trPct,
        laneCls: 'is-error',
        sub: `${code}${formatNum(pendingCount + errCount)} cue chưa dịch xong`,
        fill: 'fill-error',
      };
    } else if (rawCount === 0) {
      trLane = {
        label: 'Dịch AI · Chờ cue đầu',
        val: '0 cue',
        pct: 0,
        laneCls: '',
        sub: 'Tự bắt đầu dịch khi đoạn đầu quét xong',
        fill: isCloud ? 'fill-cloud' : 'fill-translate',
      };
    } else {
      const batchRange = translatingCount > 0 && batchStart && batchEnd
        ? (batchStart === batchEnd ? `lô #${batchStart}` : `lô #${batchStart}–#${batchEnd}`)
        : '';
      trLane = {
        label: `Dịch ${formatNum(trCount)} / ${formatNum(rawCount)} cue`,
        val: batchRange || (lastTrCue ? `tới ${formatTime(lastTrCue.endMs)}` : 'Đang chờ'),
        pct: trPct,
        laneCls: '',
        sub: translatingCount > 0
          ? `${formatNum(trCount)} xong · ${formatNum(translatingCount)} đang gửi AI · ${formatNum(waitingCount)} chờ tới lượt`
          : `${formatNum(trCount)} đã dịch · ${formatNum(pendingCount)} chờ tới lượt`,
        fill: status === 'cancelled' ? 'fill-cancel' : isCloud ? 'fill-cloud' : 'fill-translate',
      };
    }

    let banner = null;
    if (status === 'error' || failedTrack) {
      const errMsg = failedTrack?.error?.message || job.error || 'Tiến trình gặp lỗi khi xử lý.';
      const canRetryTrack = ['ocr', 'translate'].includes(failedTrack?.id);
      banner = {
        tone: 'is-error',
        icon: 'alert',
        title: failedTrack?.id === 'translate'
          ? `Dịch tạm dừng: ${errMsg}`
          : failedTrack?.id === 'ocr'
            ? `Quét OCR tạm dừng: ${errMsg}`
            : `Lỗi xử lý: ${errMsg}`,
        desc: scanTrack?.state === 'done'
          ? 'Phần quét nguồn đã hoàn tất và lưu an toàn. Bạn có thể bấm thử lại riêng phần Dịch mà không cần quét lại video.'
          : 'Dữ liệu đã quét trước khi dừng vẫn được giữ lại cho lần chạy tiếp theo.',
        actions: [
          {
            label: canRetryTrack
              ? `Thử lại ${failedTrack.id === 'ocr' ? 'OCR' : 'Dịch'}`
              : 'Thử lại',
            cls: 'btn-accent-cta',
            icon: 'retry',
            act: 'retry',
            track: canRetryTrack ? failedTrack.id : '',
          },
          { label: 'AI & Dịch sub', cls: 'btn-ghost btn-xs', icon: '', act: 'open-ai' },
        ],
      };
    } else if (status === 'cancelled') {
      banner = {
        tone: 'is-cancelled',
        icon: 'stop',
        title: totalChunks > 0
          ? `Đã huỷ tác vụ ở đoạn ${Math.min(totalChunks, completedChunks + 1)}/${totalChunks} (${formatTime(scannedMs)})`
          : 'Đã huỷ tác vụ',
        desc: trCount > 0
          ? `Chạy lại sẽ tiếp tục từ dữ liệu tạm đã lưu, không phải dịch lại ${formatNum(trCount)} câu đã xong.`
          : 'Bạn có thể chạy lại tác vụ bất kỳ lúc nào.',
        actions: [
          { label: 'Chạy lại', cls: 'btn-accent-cta', icon: 'retry', act: 'retry', track: '' },
          { label: 'Xoá', cls: 'btn-ghost btn-xs', icon: '', act: 'delete' },
        ],
      };
    } else if (status === 'done') {
      const reviewPending = st.matchedSub
        ? (Number(st.matchedSub.mismatchCount) || 0) + (Number(st.matchedSub.duplicateCount) || 0) + (Number(st.matchedSub.noiseCount) || 0)
        : 0;
      const reviewBtn = st.matchedSub
        ? [{
            label: reviewPending > 0 ? `Duyệt & Sửa (${reviewPending})` : 'Mở Duyệt & Sửa',
            cls: 'btn-primary btn-xs',
            icon: 'chevronRight',
            iconAfter: true,
            act: 'review',
          }]
        : [];
      banner = {
        tone: 'is-done',
        icon: 'checkCircle',
        title: `Hoàn tất ${formatNum(rawCount)} cue thoại & ${formatNum(st.signs.length)} chữ cảnh`,
        desc: st.matchedSub
          ? 'Bản phụ đề đã lưu vào thư viện bên trái; có thể chuyển thẳng sang Duyệt & Sửa.'
          : 'Bản phụ đề đã xử lý xong.',
        actions: reviewBtn,
      };
    }

    let footLeft = 'Tự động cập nhật tiến trình khi có dữ liệu mới';
    if (status === 'done') footLeft = 'Đã hoàn tất và lưu vào thư viện phụ đề';
    else if (status === 'error' || failedTrack) footLeft = 'Đã dừng do lỗi — dữ liệu đã quét được giữ lại';
    else if (status === 'cancelled') footLeft = 'Bản nháp đã lưu tạm cho lần chạy lại';
    else if (rawCount === 0) footLeft = 'Chưa có câu thoại — sẽ tự hiện ngay khi quét xong đoạn đầu';
    else if (!st.autoScroll) {
      footLeft = translatingCount > 0
        ? 'Đã tạm dừng tự cuộn — bấm nút nổi để về cue đang dịch'
        : 'Đã tạm dừng tự cuộn — bấm nút nổi để về cue mới nhất';
    }
    else if (isWhisperOnly) footLeft = 'Dữ liệu câu thoại được cập nhật khi xong mỗi phần âm thanh';

    const langPair = (typeof TranslateQueue !== 'undefined' && job.quality)
      ? (() => {
          const p = TranslateQueue.langPair(job);
          return `${p.source} → ${p.target}`;
        })()
      : `auto → ${meta.targetLang || job.quality || 'vi-VN'}`;

    return {
      title: job.title || job.url || meta.videoId || 'Tiến trình dịch',
      videoId: meta.videoId || job.videoId || '',
      durationMs: totalDurationMs,
      langPair,
      modelLabel: job.providers?.translate || job.remote || '',
      isCloud,
      cloudNote: isCloud ? 'Bước 2/3 của tác vụ Lưu Cloud · Bấm Huỷ sẽ dừng cả tải, phụ đề và upload Drive' : '',
      cancelLabel: isCloud ? 'Huỷ lưu Cloud' : 'Huỷ',
      isActive: status === 'downloading' || status === 'uploading' || status === 'queued',
      scanRunning: (status === 'downloading' || status === 'uploading') && ((!scanTrack && job.phase === 'prepare') || (scanTrack?.state === 'running' && !(isWhisperOnly && translatingCount > 0))),
      translateRunning: (status === 'downloading' || status === 'uploading') && (trTrack?.state === 'running' || (isWhisperOnly && whTrack?.state === 'running' && translatingCount > 0)),
      badgeText,
      badgeTone,
      sourceInfo,
      steps,
      scanLane,
      trLane,
      banner,
      footLeft,
      status,
    };
  };

  const createController = ({
    panelEl,
    scrimEl,
    headEl,
    tabsBarEl,
    toolbarEl,
    colHeadEl,
    scrollEl,
    jumpBtnEl,
    footEl,
    onAction,
    onCloseFocusRestore,
  }) => {
    const state = createState();
    let virtualView = null;
    let tableSignature = null;
    let translatedTimer = null;
    let wheelTimer = null;
    let wheelActive = false;
    let pendingTableRender = false;
    let pendingExpiry = false;

    const filterCues = () => {
      const q = state.search.trim().toLowerCase();
      if (!q) return state.cues;
      return state.cues.filter((c) => (
        String(c.original || '').toLowerCase().includes(q)
        || String(c.translated || '').toLowerCase().includes(q)
        || formatTime(c.startMs).includes(q)
        || `#${c.idx}`.includes(q)
      ));
    };

    const filterSigns = () => {
      const q = state.search.trim().toLowerCase();
      if (!q) return state.signs;
      return state.signs.filter((s) => (
        String(s.original || '').toLowerCase().includes(q)
        || String(s.translated || '').toLowerCase().includes(q)
        || formatTime(s.startMs).includes(q)
      ));
    };

    const renderFooter = (vm) => {
      if (!footEl) return;
      footEl.innerHTML = `
        <span class="dp-foot-left">${escapeHtml(vm.footLeft)}</span>
        <span class="dp-foot-right"><kbd class="kbd-mini">Esc</kbd> Đóng</span>
      `;
    };

    const updateJumpPill = () => {
      if (!jumpBtnEl) return;
      if (state.activeTab === 'cues' && !state.autoScroll && state.cues.length > 0) {
        const hasTranslating = Number(state.meta?.translatingCueCount || 0) > 0 || state.cues.some((c) => c.translating);
        const baseLabel = hasTranslating ? 'Về cue đang dịch' : 'Về cue mới nhất';
        const suffix = state.newCueCount > 0 ? ` · +${state.newCueCount} cue mới` : '';
        jumpBtnEl.innerHTML = `${ICONS.arrowDown}<span>${baseLabel}${escapeHtml(suffix)}</span>`;
        jumpBtnEl.classList.remove('hidden');
      } else {
        jumpBtnEl.classList.add('hidden');
      }
    };

    const renderVirtualWindow = (force = false) => {
      const v = virtualView;
      if (!v?.items?.length || !scrollEl) return;
      const top = scrollEl.scrollTop || 0;
      const h = scrollEl.clientHeight || 420;
      const first = Math.max(0, cueOffsetIndex(v.offsets, top) - 4);
      const last = Math.min(v.items.length, cueOffsetIndex(v.offsets, top + h) + 5);
      if (!force && first === v.first && last === v.last) return;
      v.first = first;
      v.last = last;

      const nowMs = Date.now();
      const batchStart = state.meta?.activeBatchStartIdx;
      const batchEnd = state.meta?.activeBatchEndIdx;

      let revealOrder = 0;
      const rowsHtml = v.items.slice(first, last).map((c) => {
        const isDone = c.state === 'final' || c.state === 'passthrough';
        const isFailed = c.state === 'failed';
        const isTranslating = !isDone && !isFailed && Boolean(c.translating);
        const isJustTranslated = isDone && (state.justTranslatedUntil?.get(cueIdentityKey(c)) || 0) > nowMs;
        const isErrorFocus = isFailed && state.focusedErrorIdx === c.idx;
        const clsList = [];
        if (isFailed) clsList.push('is-failed');
        if (isErrorFocus) clsList.push('is-error-focus');
        if (isTranslating) clsList.push('is-translating');
        if (isJustTranslated) clsList.push('is-just-translated');
        const rowCls = clsList.join(' ');
        const { cls: spkCls, label: spkLabel } = formatSpeakerLabel(c.speaker);
        let bodyCell = '';
        if (isDone) {
          if (isJustTranslated) {
            bodyCell = `<div class="cue-vi-row"><span class="just-tag">Vừa dịch</span><div class="cue-vi animate-reveal">${escapeHtml(c.translated)}</div></div>`;
          } else {
            bodyCell = `<div class="cue-vi">${escapeHtml(c.translated)}</div>`;
          }
        } else if (isFailed) {
          bodyCell = `<span class="cue-failed-tag">${ICONS.alert}<span>Lỗi dịch · tạm giữ chữ gốc</span></span><div class="cue-failed-hint">Bấm Thử lại Dịch ở trên để dịch bù</div>`;
        } else if (isTranslating) {
          if (c.provisional) {
            const key = cueIdentityKey(c);
            if (!state.animatedProvisional.has(key)) state.animatedProvisional.set(key, nowMs + Math.min(revealOrder++ * 25, 500));
            const elapsed = nowMs - state.animatedProvisional.get(key);
            const reveal = elapsed < 360;
            bodyCell = `<div class="cue-vi-row"><span class="just-tag provisional-tag">Tạm dịch</span><div class="cue-vi${reveal ? ' animate-reveal' : ''}"${reveal ? ` style="animation-delay:${-elapsed}ms"` : ''}>${escapeHtml(c.provisional)}</div></div>`;
          } else {
            const rangeText = c.idx === batchStart && batchEnd && batchEnd >= batchStart
              ? (batchStart === batchEnd ? ` · Lô #${batchStart}` : ` · Lô #${batchStart}–#${batchEnd}`)
              : '';
            bodyCell = `<div class="cue-translating-line"><span class="translating-pill"><span class="live-pulse-dot"></span>Đang dịch AI${escapeHtml(rangeText)}</span><span class="shimmer-bar${c.idx % 2 === 0 ? ' short' : ''}"></span></div>`;
          }
        } else {
          bodyCell = '<span class="cue-pending-pill">Chờ tới lượt</span>';
        }
        return `
          <div class="cue-row ${rowCls}" data-cue-idx="${c.idx}">
            <div class="cue-time-col">
              <span class="cue-idx">#${c.idx}</span>
              <span class="cue-ts">${formatTime(c.startMs)}</span>
              ${spkLabel ? `<span class="cue-spk ${spkCls}">${escapeHtml(spkLabel)}</span>` : ''}
            </div>
            <div class="cue-content">
              <div class="cue-orig">${escapeHtml(c.original)}</div>
              ${bodyCell}
            </div>
          </div>`;
      }).join('');

      const showEos = last === v.items.length
        && !state.search.trim()
        && isTerminalStatus(state.jobSnapshot?.status)
        && state.cues.length > 0;
      const eosHtml = showEos
        ? `<div class="cue-eos-marker">${ICONS.check}<span>Đã hiển thị trọn ${formatNum(v.items.length)} câu thoại · Cuối video (${formatTime(v.items[v.items.length - 1].endMs)})</span></div>`
        : '';

      scrollEl.innerHTML = `<div style="height:${v.offsets[first]}px"></div>${rowsHtml}${eosHtml}<div style="height:${v.offsets[v.items.length] - v.offsets[last]}px"></div>`;

      const anchor = cueOffsetIndex(v.offsets, top);
      const anchorOffset = v.offsets[anchor];
      let changed = false;
      scrollEl.querySelectorAll('.cue-row').forEach((row, i) => {
        const pos = first + i;
        const measured = row.getBoundingClientRect?.().height || row.offsetHeight;
        if (measured > 0 && Math.abs(v.heights[pos] - measured) > 0.01) {
          v.heights[pos] = measured;
          changed = true;
        }
      });
      if (changed) {
        let sum = 0;
        let cnt = 0;
        for (let i = first; i < last; i += 1) {
          sum += v.heights[i];
          cnt += 1;
        }
        if (cnt > 0 && !v.calibrated) {
          const avg = Math.max(66, Math.round(sum / cnt));
          v.calibrated = true;
          for (let i = 0; i < v.items.length; i += 1) {
            if (i < first || i >= last) v.heights[i] = avg;
          }
        }
        for (let i = 0; i < v.items.length; i += 1) {
          v.offsets[i + 1] = v.offsets[i] + v.heights[i];
        }
        const delta = v.offsets[anchor] - anchorOffset;
        if (scrollEl.firstElementChild) scrollEl.firstElementChild.style.height = `${v.offsets[first]}px`;
        if (scrollEl.lastElementChild) scrollEl.lastElementChild.style.height = `${v.offsets[v.items.length] - v.offsets[last]}px`;
        if (delta !== 0 && !v.skipDeltaOnce) scrollEl.scrollTop = top + delta;
      }
      v.skipDeltaOnce = false;
    };

    const scheduleTranslatedExpiry = () => {
      clearTimeout(translatedTimer);
      const now = Date.now();
      const next = Math.min(...Array.from(state.justTranslatedUntil.values()).filter((expiry) => expiry > now));
      if (Number.isFinite(next)) {
        translatedTimer = setTimeout(() => {
          if (!state.open) return;
          if (wheelActive) pendingExpiry = true;
          else renderVirtualWindow(true);
          scheduleTranslatedExpiry();
        }, Math.max(0, next - now));
      }
    };

    const scrollToFrontier = () => {
      if (!virtualView?.items?.length || !scrollEl) return;
      const target = computeFrontierTarget(virtualView.items);
      if (target.mode === 'bottom') {
        const viewH = scrollEl.clientHeight || 420;
        const estMaxTop = Math.max(0, (virtualView.offsets[virtualView.items.length] || 0) - viewH);
        virtualView.skipDeltaOnce = true;
        scrollEl.scrollTop = estMaxTop;
        renderVirtualWindow(true);
        const totalHeight = Math.max(
          Number(scrollEl.scrollHeight) || 0,
          virtualView.offsets[virtualView.items.length] || 0,
        );
        const exactMaxTop = Math.max(0, totalHeight - viewH);
        if (Math.abs((scrollEl.scrollTop || 0) - exactMaxTop) > 1) {
          virtualView.skipDeltaOnce = true;
          scrollEl.scrollTop = exactMaxTop;
          renderVirtualWindow(true);
        }
        return;
      }
      virtualView.skipDeltaOnce = true;
      const inset = state.provisional.size ? (scrollEl.clientHeight || 420) * 0.6 : 0;
      const index = inset && target.mode === 'translating' && virtualView.items[target.index]?.provisional
        ? Math.min(target.index + 1, virtualView.items.length - 1) : target.index;
      scrollEl.scrollTop = Math.max(0, (virtualView.offsets[index] || 0) - inset);
      renderVirtualWindow(true);
      if (virtualView.calibrated) {
        virtualView.skipDeltaOnce = true;
        scrollEl.scrollTop = Math.max(0, (virtualView.offsets[index] || 0) - inset);
        renderVirtualWindow(true);
      }
    };

    const renderHead = (vm) => {
      if (!headEl) return;
      const topAction = vm.isActive
        ? `<button type="button" class="btn-danger-outline" data-dp-action="cancel">${escapeHtml(vm.cancelLabel)}</button>`
        : '';

      const stepsHtml = vm.steps.map((s, idx) => {
        const icon = s.state === 'done' ? ICONS.check : '<span class="dp-step-dot"></span>';
        const sep = idx < vm.steps.length - 1 ? '<span class="dp-step-arrow">›</span>' : '';
        return `<span class="dp-step ${s.state}">${icon}<span>${escapeHtml(s.label)}</span></span>${sep}`;
      }).join('');

      const bannerHtml = vm.banner
        ? `
          <div class="dp-banner ${vm.banner.tone}" role="${vm.banner.tone === 'is-error' ? 'alert' : 'status'}">
            <div class="dp-banner-body">
              ${ICONS[vm.banner.icon] || ''}
              <div class="dp-banner-text">
                <div class="dp-banner-title">${escapeHtml(vm.banner.title)}</div>
                <div class="dp-banner-desc">${escapeHtml(vm.banner.desc)}</div>
              </div>
            </div>
            <div class="dp-banner-acts">
              ${vm.banner.actions.map((a) => `<button type="button" class="${a.cls}" data-dp-action="${a.act}" data-dp-track="${a.track || ''}">${!a.iconAfter && a.icon ? ICONS[a.icon] : ''}<span>${escapeHtml(a.label)}</span>${a.iconAfter && a.icon ? ICONS[a.icon] : ''}</button>`).join('')}
            </div>
          </div>`
        : '';

      const metaParts = [
        vm.videoId ? `<span class="mono">${escapeHtml(vm.videoId)}</span>` : '',
        vm.durationMs ? `<span class="mono">Thời lượng ${formatTime(vm.durationMs)}</span>` : '',
        `<span>${escapeHtml(vm.langPair)}</span>`,
        vm.modelLabel ? `<span>${escapeHtml(vm.modelLabel)}</span>` : '',
      ].filter(Boolean).join('<span class="dp-meta-sep">·</span>');

      headEl.innerHTML = `
        <div class="dp-head-top">
          <div class="dp-head-badges">
            <span class="state-badge ${vm.badgeTone}">${escapeHtml(vm.badgeText)}</span>
            ${sourcePillHtml(vm.sourceInfo)}
          </div>
          <div class="dp-head-actions">
            ${topAction}
            <button type="button" class="icon-btn-sq" id="dpCloseBtn" aria-label="Đóng panel chi tiết (Esc)" title="Đóng (Esc)">${ICONS.close}</button>
          </div>
        </div>
        <h2 class="dp-title" id="dpTitle" title="${escapeHtml(vm.title)}">${escapeHtml(vm.title)}</h2>
        <div class="dp-meta-row">
          ${metaParts}
          ${vm.cloudNote ? `<span class="dp-cloud-warn">${escapeHtml(vm.cloudNote)}</span>` : ''}
        </div>
        <div class="dp-steps-strip" aria-label="Các bước xử lý">${stepsHtml}</div>
        <div class="dp-lanes">
          <div class="dp-lane ${vm.scanLane.laneCls}">
            <div class="dp-lane-top">
              <span class="dp-lane-label">${escapeHtml(vm.scanLane.label)}</span>
              <span class="dp-lane-val">${escapeHtml(vm.scanLane.val)}</span>
            </div>
            <div class="dp-lane-bar ${vm.scanLane.fill}${vm.scanRunning ? ' progress-running' : ''}"><span class="${vm.scanLane.fill}" style="width:${vm.scanLane.pct}%"></span></div>
            <div class="dp-lane-sub" title="${escapeHtml(vm.scanLane.sub)}">${escapeHtml(vm.scanLane.sub)}</div>
          </div>
          <div class="dp-lane ${vm.trLane.laneCls}">
            <div class="dp-lane-top">
              <span class="dp-lane-label">${escapeHtml(vm.trLane.label)}</span>
              <span class="dp-lane-val">${escapeHtml(vm.trLane.val)}</span>
            </div>
            <div class="dp-lane-bar ${vm.trLane.fill}${vm.translateRunning ? ' progress-running' : ''}"><span class="${vm.trLane.fill}" style="width:${vm.trLane.pct}%"></span></div>
            <div class="dp-lane-sub" title="${escapeHtml(vm.trLane.sub)}">${escapeHtml(vm.trLane.sub)}</div>
          </div>
        </div>
        ${bannerHtml}
      `;
      if (typeof TranslateQueue !== 'undefined') TranslateQueue.syncProgressAnimations?.(headEl);
    };

    const renderTabs = () => {
      if (!tabsBarEl) return;
      const sortChip = state.activeTab === 'cues'
        ? `<span class="dp-sort-chip">${ICONS.arrowUp}<span>Sắp xếp: thời gian tăng</span></span>`
        : '';
      tabsBarEl.innerHTML = `
        <div class="dp-tabs" role="tablist" aria-label="Chi tiết tiến trình">
          <button type="button" class="dp-tab${state.activeTab === 'cues' ? ' active' : ''}" role="tab" aria-selected="${state.activeTab === 'cues'}" data-dp-tab="cues">
            <span>Câu thoại</span>
            <span class="dp-tab-cnt">${formatNum(state.cues.length)}</span>
          </button>
          <button type="button" class="dp-tab${state.activeTab === 'signs' ? ' active' : ''}" role="tab" aria-selected="${state.activeTab === 'signs'}" data-dp-tab="signs">
            <span>Chữ cảnh</span>
            <span class="dp-tab-cnt">${formatNum(state.signs.length)}</span>
          </button>
        </div>
        ${sortChip}
      `;
    };

    const renderToolbar = (vm) => {
      if (!toolbarEl) return;
      const doc = typeof document !== 'undefined' ? document : null;
      const focusedId = doc?.activeElement?.id || '';
      const selStart = doc?.activeElement?.selectionStart ?? null;
      const selEnd = doc?.activeElement?.selectionEnd ?? null;

      if (state.activeTab === 'signs') {
        toolbarEl.innerHTML = `
          <div class="dp-search-wrap">
            ${ICONS.search}
            <input class="dp-search-input" id="dpSearchInput" type="search" value="${escapeHtml(state.search)}" placeholder="Tìm bảng tên, chữ trên hình, mốc thời gian..." />
          </div>
        `;
      } else {
        const failedCues = state.cues.filter((c) => c.state === 'failed');
        const nextErr = failedCues.length ? failedCues[state.errorCursor % failedCues.length] : null;
        const errJumpHtml = nextErr
          ? `<button type="button" id="dpJumpErrorBtn" class="dp-tool-pill is-error-jump" title="Chuyển tới câu thoại lỗi">${ICONS.alert}<span>${failedCues.length} lỗi · Tới #${nextErr.idx}</span></button>`
          : '';
        toolbarEl.innerHTML = `
          <div class="dp-search-wrap">
            ${ICONS.search}
            <input class="dp-search-input" id="dpSearchInput" type="search" value="${escapeHtml(state.search)}" placeholder="Tìm chữ gốc, bản dịch, mốc thời gian..." />
          </div>
          ${errJumpHtml}
          <button type="button" id="dpAutoScrollBtn" class="btn-ghost ${state.autoScroll ? 'is-on' : 'is-paused'}" aria-pressed="${state.autoScroll}">
            <span class="auto-dot"></span>
            <span>${state.autoScroll ? 'Tự cuộn' : 'Tạm dừng'}</span>
          </button>
        `;
      }

      if (focusedId === 'dpSearchInput') {
        const inp = toolbarEl.querySelector('#dpSearchInput');
        if (inp) {
          inp.focus();
          if (selStart !== null && typeof inp.setSelectionRange === 'function') {
            try { inp.setSelectionRange(selStart, selEnd ?? selStart); } catch {}
          }
        }
      }
      renderFooter(vm);
    };

    const renderTable = (vm, preserveScroll = false) => {
      if (!colHeadEl || !scrollEl) return;
      const signature = [state.activeTab, state.search, state.activeTab === 'cues' ? state.cues : state.signs, state.focusedErrorIdx, state.meta?.activeBatchStartIdx, state.meta?.activeBatchEndIdx, vm.status, vm.sourceInfo.source];
      if (preserveScroll && tableSignature && signature.every((value, index) => value === tableSignature[index])) return;
      if (preserveScroll && wheelActive && (state.activeTab === 'signs' || !state.autoScroll)) {
        pendingTableRender = true;
        return;
      }
      tableSignature = signature;
      if (state.activeTab === 'signs') {
        const oldRows = preserveScroll ? Array.from(scrollEl.querySelectorAll('.sign-row')) : [];
        const scrollRect = scrollEl.getBoundingClientRect?.();
        const oldIndex = oldRows.findIndex((row) => row.getBoundingClientRect().bottom > scrollRect.top);
        const oldSign = oldIndex >= 0 ? (virtualView?.signs || [])[oldIndex] : null;
        const oldOffset = oldIndex >= 0 ? oldRows[oldIndex].getBoundingClientRect().top - scrollRect.top : 0;
        virtualView = null;
        colHeadEl.className = 'dp-col-head dp-sign-head';
        colHeadEl.innerHTML = '<span>Thời gian</span><span>Loại</span><span>Chữ trên hình</span><span>Bản dịch / Glossary</span>';
        const items = filterSigns();
        if (!state.signs.length) {
          colHeadEl.classList.add('hidden');
          const isWh = vm.sourceInfo.source === 'whisper';
          const title = isWh ? 'Không có chữ cảnh ở chế độ Whisper' : 'Chưa bắt được chữ cảnh nào';
          const desc = isWh
            ? 'Tác vụ này chỉ nhận diện giọng nói từ âm thanh nên không quét bảng tên hay chữ trên khung hình.'
            : 'Chữ trên màn hình sẽ xuất hiện ở đây sau khi hoàn tất đoạn quét đầu tiên.';
          scrollEl.innerHTML = `
            <div class="dp-empty">
              <div class="dp-empty-ico">${isWh ? ICONS.whisper : ICONS.ocr}</div>
              <h3>${escapeHtml(title)}</h3>
              <p>${escapeHtml(desc)}</p>
            </div>`;
        } else {
          colHeadEl.classList.remove('hidden');
          scrollEl.innerHTML = items.map((s) => {
            const kindLabel = s.kind === 'narrative' ? 'Bảng tên' : s.kind === 'decorative' ? 'Trang trí' : 'Chữ cảnh';
            const viCell = s.kind === 'decorative'
              ? '<span class="cue-pending-pill">Tự bỏ qua (cứu lại ở Duyệt &amp; Sửa)</span>'
              : s.translated
                ? `<div class="cue-vi">${escapeHtml(s.translated)}</div>`
                : '<span class="cue-pending-pill">Đang chờ dịch</span>';
            return `
              <div class="sign-row${s.kind === 'decorative' ? ' is-deco' : ''}">
                <div class="cue-time-col">
                  <span class="cue-ts">${formatTime(s.startMs)}</span>
                  <span class="cue-idx">→ ${formatTime(s.endMs)}</span>
                </div>
                <div>
                  <span class="sign-kind-badge ${escapeHtml(s.kind)}">${kindLabel}</span>
                  <div class="sign-conf">${Math.round((Number(s.confidence) || 0) * 100)}% tin cậy</div>
                </div>
                <div>
                  <div class="cue-orig">${escapeHtml(s.original)}</div>
                  ${s.note ? `<div class="sign-note">${escapeHtml(s.note)}</div>` : ''}
                </div>
                <div>${viCell}</div>
              </div>`;
          }).join('');
        }
        if (oldSign && items.length) {
          let index = items.findIndex((item) => cueIdentityKey(item) === cueIdentityKey(oldSign));
          if (index < 0) index = items.reduce((best, item, i) => Math.abs(item.startMs - oldSign.startMs) < Math.abs(items[best].startMs - oldSign.startMs) ? i : best, 0);
          const row = scrollEl.querySelectorAll('.sign-row')[index];
          if (row) scrollEl.scrollTop += row.getBoundingClientRect().top - scrollEl.getBoundingClientRect().top - oldOffset;
        } else if (!preserveScroll) scrollEl.scrollTop = 0;
        virtualView = { signs: items };
        renderFooter(vm);
        updateJumpPill();
        return;
      }

      colHeadEl.className = 'dp-col-head';
      colHeadEl.innerHTML = `
        <div class="dp-col-head-left"><span>#Cue · Thời gian</span></div>
        <div class="dp-col-head-right">
          <span>Chữ gốc &amp; Bản dịch</span>
          <span class="sub-note">Thứ tự video tăng dần (#1 → #${formatNum(state.cues.length)})</span>
        </div>
      `;
      const items = filterCues();
      if (!items.length) {
        virtualView = null;
        colHeadEl.classList.remove('hidden');
        if (!state.cues.length) {
          scrollEl.innerHTML = `
            <div class="dp-empty">
              <div class="dp-empty-ico">${vm.sourceInfo.source === 'whisper' ? ICONS.whisper : ICONS.ocr}</div>
              <h3>${vm.status === 'queued' ? 'Đang chờ trong hàng đợi' : 'Đang quét đoạn mở đầu — chưa có câu thoại'}</h3>
              <p>${vm.sourceInfo.source === 'whisper'
                ? 'Câu thoại sẽ xuất hiện ở đây sau khi hoàn tất phần âm thanh đầu tiên.'
                : 'Ngay khi quét xong đoạn mở đầu, toàn bộ câu gốc và bảng tên sẽ tự động xuất hiện ở bảng này.'}</p>
              <div class="dp-skeleton-rows" aria-hidden="true">
                <div class="sk-row"></div>
                <div class="sk-row" style="opacity:0.75"></div>
                <div class="sk-row" style="opacity:0.5"></div>
                <div class="sk-row" style="opacity:0.3"></div>
              </div>
            </div>`;
        } else {
          scrollEl.innerHTML = `
            <div class="dp-empty">
              <h3>Không tìm thấy câu thoại phù hợp</h3>
              <p>Thử từ khoá khác hoặc xoá nội dung tìm kiếm.</p>
            </div>`;
        }
        renderFooter(vm);
        updateJumpPill();
        return;
      }

      colHeadEl.classList.remove('hidden');
      const prevTop = scrollEl.scrollTop || 0;
      const previous = virtualView?.items ? virtualView : null;
      const scrollTopEdge = scrollEl.getBoundingClientRect?.().top;
      const oldRows = preserveScroll && previous && scrollTopEdge !== undefined ? Array.from(scrollEl.querySelectorAll('.cue-row')) : [];
      const visibleRow = oldRows.findIndex((row) => row.getBoundingClientRect().bottom > scrollTopEdge);
      const oldAnchor = visibleRow >= 0 ? previous.first + visibleRow : preserveScroll && previous ? cueOffsetIndex(previous.offsets, prevTop) : -1;
      const oldCue = oldAnchor >= 0 ? previous.items[oldAnchor] : null;
      const oldOffset = visibleRow >= 0 ? scrollTopEdge - oldRows[visibleRow].getBoundingClientRect().top : oldAnchor >= 0 ? prevTop - previous.offsets[oldAnchor] : 0;
      const measured = new Map(previous ? previous.items.map((item, i) => [cueIdentityKey(item), previous.heights[i]]) : []);
      const heights = new Float64Array(items.length);
      const offsets = new Float64Array(items.length + 1);
      for (let i = 0; i < items.length; i += 1) {
        heights[i] = measured.get(cueIdentityKey(items[i])) || 66;
        offsets[i + 1] = offsets[i] + heights[i];
      }
      virtualView = { items, heights, offsets, first: -1, last: -1, calibrated: Boolean(previous?.calibrated) };

      if (state.autoScroll && !state.search.trim()) {
        scrollToFrontier();
      } else {
        let anchor = oldCue ? items.findIndex((item) => cueIdentityKey(item) === cueIdentityKey(oldCue)) : -1;
        if (oldCue && anchor < 0) anchor = items.reduce((best, item, i) => Math.abs(item.startMs - oldCue.startMs) < Math.abs(items[best].startMs - oldCue.startMs) ? i : best, 0);
        scrollEl.scrollTop = anchor >= 0 ? offsets[anchor] + oldOffset : (preserveScroll ? prevTop : 0);
        renderVirtualWindow(true);
        if (visibleRow >= 0 && anchor >= 0) {
          const row = scrollEl.querySelectorAll('.cue-row')[anchor - virtualView.first];
          if (row) scrollEl.scrollTop = Math.ceil(scrollEl.scrollTop + row.getBoundingClientRect().top - scrollTopEdge + oldOffset);
        }
      }
      renderFooter(vm);
      updateJumpPill();
    };

    const renderAll = (preserveScroll = true) => {
      if (!state.open || !panelEl) return;
      const vm = buildViewModel(state);
      renderHead(vm);
      renderTabs();
      renderToolbar(vm);
      renderTable(vm, preserveScroll);
    };

    const restoreFrontier = () => {
      scrollToFrontier();
      const row = scrollEl?.querySelector('.cue-row.is-translating');
      if (!row) return;
      const bounds = scrollEl.getBoundingClientRect();
      const rect = row.getBoundingClientRect();
      if (rect.top >= bounds.bottom || rect.bottom <= bounds.top) {
        scrollEl.scrollTop += rect.top - bounds.top;
      }
    };

    const openJob = (job, { matchedSub = null, triggerSelector = null, focusClose = true } = {}) => {
      if (!canOpenForJob(job)) return;
      const sameJob = state.open && state.activeJobId === job.id;
      const prevTerminal = sameJob && isTerminalStatus(state.jobSnapshot?.status);
      const nextTerminal = isTerminalStatus(job.status);
      state.open = true;
      state.activeJobId = job.id;
      state.jobSnapshot = job;
      state.matchedSub = matchedSub;
      if (!sameJob) {
        clearTimeout(translatedTimer);
        clearTimeout(wheelTimer);
        wheelActive = false;
        pendingTableRender = false;
        pendingExpiry = false;
        virtualView = null;
        tableSignature = null;
        state.rawCursor = null;
        state.bundleCursor = null;
        state.provisionalCursor = null;
        state.provisional = new Map();
        state.animatedProvisional = new Map();
        state.meta = null;
        state.cues = [];
        state.signs = [];
        state.activeTab = 'cues';
        state.search = '';
        state.autoScroll = true;
        state.newCueCount = 0;
        state.errorCursor = 0;
        state.focusedErrorIdx = null;
        state.hasLoadedSnapshot = false;
        state.justTranslatedUntil = new Map();
        state.pollInFlight = false;
        state.finalSyncDone = false;
        state.pendingFinalSync = nextTerminal;
        state.syncEpoch += 1;
      } else if (!nextTerminal && prevTerminal) {
        // Re-opened via retry/rerun on the same job id: resume polling.
        state.finalSyncDone = false;
        state.pendingFinalSync = false;
        state.pollInFlight = false;
        state.syncEpoch += 1;
      } else if (nextTerminal && !prevTerminal) {
        state.finalSyncDone = false;
        state.pendingFinalSync = true;
      }
      if (triggerSelector) state.lastTriggerSelector = triggerSelector;
      panelEl?.classList.remove('is-closed');
      scrimEl?.classList.add('is-open');
      renderAll(sameJob);
      if (focusClose) {
        headEl?.querySelector('#dpCloseBtn')?.focus();
      }
    };

    const syncFromDashboard = (jobs = [], translations = []) => {
      if (!state.open || !state.activeJobId) return;
      const found = jobs.find((j) => j.id === state.activeJobId);
      if (found) {
        const prevTerminal = isTerminalStatus(state.jobSnapshot?.status);
        const nextTerminal = isTerminalStatus(found.status);
        state.jobSnapshot = found;
        if (!prevTerminal && nextTerminal) {
          // Job just transitioned to a terminal state: ensure one post-terminal snapshot fetch.
          state.finalSyncDone = false;
          state.pendingFinalSync = true;
        } else if (prevTerminal && !nextTerminal) {
          // Retry / re-run reusing the same job id: resume normal polling.
          state.finalSyncDone = false;
          state.pendingFinalSync = false;
          state.pollInFlight = false;
          state.syncEpoch += 1;
        }
        const targetLang = found.configSnapshot?.targetLang || found.quality || '';
        state.matchedSub = translations.find((s) => (
          s.videoId === found.videoId
          && (!targetLang || !s.targetLang || s.targetLang.toLowerCase() === targetLang.toLowerCase())
        )) || null;
        renderAll(true);
      }
    };

    const close = ({ restoreFocus = true } = {}) => {
      if (!state.open) return;
      clearTimeout(translatedTimer);
      clearTimeout(wheelTimer);
      wheelActive = false;
      pendingTableRender = false;
      pendingExpiry = false;
      state.open = false;
      state.pollInFlight = false;
      state.pendingFinalSync = false;
      state.syncEpoch += 1;
      panelEl?.classList.add('is-closed');
      scrimEl?.classList.remove('is-open');
      if (restoreFocus && typeof onCloseFocusRestore === 'function') {
        onCloseFocusRestore(state.activeJobId, state.lastTriggerSelector);
      }
    };

    headEl?.addEventListener('click', (e) => {
      if (e.target.closest('#dpCloseBtn')) {
        close({ restoreFocus: true });
        return;
      }
      const btn = e.target.closest('[data-dp-action]');
      if (!btn || typeof onAction !== 'function') return;
      onAction(btn.getAttribute('data-dp-action'), {
        job: state.jobSnapshot,
        matchedSub: state.matchedSub,
        track: btn.getAttribute('data-dp-track') || null,
      });
    });

    tabsBarEl?.addEventListener('click', (e) => {
      const tab = e.target.closest('[data-dp-tab]');
      if (!tab) return;
      state.activeTab = tab.getAttribute('data-dp-tab');
      state.search = '';
      renderAll(false);
      if (state.activeTab === 'cues' && state.autoScroll) restoreFrontier();
    });

    toolbarEl?.addEventListener('input', (e) => {
      if (e.target.id === 'dpSearchInput') {
        state.search = e.target.value;
        renderTable(buildViewModel(state), false);
        if (state.activeTab === 'cues' && state.autoScroll && !state.search.trim()) restoreFrontier();
      }
    });

    toolbarEl?.addEventListener('click', (e) => {
      if (e.target.closest('#dpJumpErrorBtn')) {
        clearTimeout(wheelTimer);
        wheelActive = false;
        pendingTableRender = false;
        pendingExpiry = false;
        const failedCues = state.cues.filter((c) => c.state === 'failed');
        if (!failedCues.length) return;
        const posInErr = state.errorCursor % failedCues.length;
        const targetCue = failedCues[posInErr];
        state.errorCursor = (posInErr + 1) % failedCues.length;
        state.focusedErrorIdx = targetCue.idx;
        state.autoScroll = false;
        if (state.search.trim()) state.search = '';
        const vm = buildViewModel(state);
        renderToolbar(vm);
        renderTable(vm, true);
        if (virtualView && virtualView.items.length && scrollEl) {
          const itemPos = virtualView.items.findIndex((c) => c.idx === targetCue.idx);
          if (itemPos >= 0) {
            const showIdx = Math.max(0, itemPos - 1);
            virtualView.skipDeltaOnce = true;
            scrollEl.scrollTop = virtualView.offsets[showIdx] || 0;
            renderVirtualWindow(true);
          }
        }
        updateJumpPill();
        return;
      }
      if (e.target.closest('#dpAutoScrollBtn')) {
        const needsRender = pendingTableRender;
        clearTimeout(wheelTimer);
        wheelActive = false;
        pendingTableRender = false;
        pendingExpiry = false;
        state.autoScroll = !state.autoScroll;
        if (state.autoScroll) {
          state.newCueCount = 0;
          state.focusedErrorIdx = null;
          if (needsRender) renderTable(buildViewModel(state), true);
          scrollToFrontier();
        }
        const vm = buildViewModel(state);
        renderToolbar(vm);
        updateJumpPill();
      }
    });

    scrollEl?.addEventListener('scroll', () => {
      if (!virtualView) return;
      renderVirtualWindow(false);
    }, { passive: true });

    scrollEl?.addEventListener('wheel', () => {
      wheelActive = true;
      clearTimeout(wheelTimer);
      wheelTimer = setTimeout(() => {
        wheelActive = false;
        if (!state.open) return;
        if (pendingTableRender) renderTable(buildViewModel(state), true);
        else if (pendingExpiry) renderVirtualWindow(true);
        pendingTableRender = false;
        pendingExpiry = false;
      }, 160);
      if (state.activeTab === 'cues' && state.autoScroll && state.cues.length > 0) {
        state.autoScroll = false;
        const vm = buildViewModel(state);
        renderToolbar(vm);
        updateJumpPill();
      }
    }, { passive: true });

    jumpBtnEl?.addEventListener('click', () => {
      const needsRender = pendingTableRender;
      clearTimeout(wheelTimer);
      wheelActive = false;
      pendingTableRender = false;
      pendingExpiry = false;
      state.autoScroll = true;
      state.newCueCount = 0;
      const vm = buildViewModel(state);
      renderToolbar(vm);
      if (needsRender) renderTable(vm, true);
      scrollToFrontier();
      updateJumpPill();
    });

    scrimEl?.addEventListener('click', () => close({ restoreFocus: true }));

    const shouldPoll = () => {
      if (!state.open || !state.activeJobId || state.pollInFlight) return false;
      if (!isTerminalStatus(state.jobSnapshot?.status)) return true;
      if (state.rawCursor === null) return true;
      return !state.finalSyncDone;
    };

    const beginPoll = () => {
      if (!shouldPoll()) return null;
      state.pollInFlight = true;
      return {
        jobId: state.activeJobId,
        rawCursor: state.rawCursor,
        bundleCursor: state.bundleCursor,
        provisionalCursor: state.provisionalCursor,
        wasTerminal: isTerminalStatus(state.jobSnapshot?.status),
        epoch: state.syncEpoch,
      };
    };

    const finishPoll = (token, resp, ok = true) => {
      if (!token || !state.open || state.activeJobId !== token.jobId || state.syncEpoch !== token.epoch) {
        return { followUp: false, changed: false };
      }
      state.pollInFlight = false;
      let changed = false;
      if (ok && resp) {
        changed = applySnapshot(state, resp);
        if (changed) {
          if (resp.provisionalOnly) renderTable(buildViewModel(state), !state.autoScroll);
          else renderAll(!state.autoScroll);
          scheduleTranslatedExpiry();
        }
        if (token.wasTerminal) {
          state.finalSyncDone = true;
          state.pendingFinalSync = false;
        }
      }
      const followUp = Boolean(ok && !token.wasTerminal && state.pendingFinalSync && !state.finalSyncDone);
      return { followUp, changed };
    };

    return {
      state,
      openJob,
      close,
      syncFromDashboard,
      applySnapshot: (resp) => {
        const changed = applySnapshot(state, resp);
        if (changed) {
          if (resp.provisionalOnly) renderTable(buildViewModel(state), !state.autoScroll);
          else renderAll(!state.autoScroll);
          scheduleTranslatedExpiry();
        }
        return changed;
      },
      renderAll,
      shouldPoll,
      beginPoll,
      finishPoll,
    };
  };

  return {
    createState,
    canOpenForJob,
    applySnapshot,
    cueOffsetIndex,
    computeFrontierTarget,
    formatTime,
    createController,
  };
})();

if (typeof module !== 'undefined') module.exports = TranslateDetail;
