const OcrReview = (() => {
  const hanCount = (text) => (text.match(/[\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff]/g) || []).length;
  const safeTrim = (cue) => {
    const suggestion = cue.ocrReview?.suggestion;
    return Boolean(suggestion && !suggestion.locked && suggestion.kind === 'trim' && suggestion.stableFrames >= 2 && typeof suggestion.keep === 'string' && hanCount(suggestion.keep) > 3 && cue.original.includes(suggestion.keep));
  };
  const evidenceStats = (metadata) => {
    const images = Array.isArray(metadata?.images) ? metadata.images : [];
    const referencedImages = Number.isInteger(metadata?.referencedImages) ? Math.max(0, metadata.referencedImages) : images.length;
    const availableImages = Number.isInteger(metadata?.availableImages) ? Math.max(0, Math.min(metadata.availableImages, images.length)) : images.length;
    return { availableImages, referencedImages: Math.max(referencedImages, availableImages), images: images.slice(0, availableImages) };
  };
  const matches = (cue, filter) => Boolean(cue.ocrReview) && (filter === 'all' || cue.ocrReview.suggestion.kind === filter);
  const bulk = (cues) => cues.map((cue, index) => ({ cue, index })).filter(({ cue }) => safeTrim(cue) && !cue.ocrReview.decision);
  const undoEntries = (entries) => [...entries].reverse();
  const previousDecision = (history, index) => [...history].reverse().flat().find((entry) => entry.index === index);
  const isOcrSource = (source) => String(source || '').startsWith('hardsub-ocr');
  const jobCaches = (job, caches) => job.videoId ? caches.filter((cache) => cache.videoId === job.videoId && isOcrSource(cache.source)) : [];
  const hasReview = (bundle) => (bundle?.cues || []).some((cue) => cue.ocrReview && (cue.ocrReview.suggestion.kind === 'trim' || cue.ocrReview.suggestion.kind === 'uncertain' || cue.ocrReview.suggestion.kind === 'sign'));
  const normalizeText = (text) => String(text || '').replace(/\s+/g, ' ').trim();
  const differs = (cue) => { const keep = cue.ocrReview?.suggestion.keep; return Boolean(keep) && normalizeText(keep) !== normalizeText(cue.original); };
  const canApply = (cue) => cue.ocrReview?.suggestion.kind === 'trim' && differs(cue);
  const duplicateLabels = { keep_first: 'Giữ #1', keep_second: 'Giữ #2', merge: 'Gộp 2 cue', keep_both: 'Giữ cả 2' };
  const isDuplicate = (cue) => cue.ocrReview?.suggestion.kind === 'duplicate';
  const actionable = (cue) => Boolean(cue.ocrReview) && (isDuplicate(cue) || ((cue.ocrReview.suggestion.kind === 'trim' || cue.ocrReview.suggestion.kind === 'uncertain') && differs(cue)));
  const problemLabel = (cue) => isDuplicate(cue) ? 'Cue trùng lặp' : cue.ocrReview?.suggestion.kind === 'trim' ? (cue.ocrReview.suggestion.keep && cue.original !== cue.ocrReview.suggestion.keep ? 'Thừa ký tự' : 'Nhiễu không phải thoại') : 'Chữ sai so với frame';
  const categoryOf = (cue) => isDuplicate(cue) ? 'duplicate' : cue.ocrReview?.suggestion.kind === 'trim' ? 'noise' : 'mismatch';
  const reviewQueue = (cues) => cues.map((cue, index) => ({ cue, index })).filter(({ cue }) => actionable(cue)).map(({ index }) => index);
  const signCues = (cues) => cues.map((cue, index) => ({ cue, index })).filter(({ cue }) => cue.ocrReview?.suggestion.kind === 'sign');
  const originalParts = (cue) => {
    const suggestion = cue.ocrReview?.suggestion;
    const keep = suggestion?.kind === 'trim' && suggestion.keep;
    const offset = keep ? cue.original.indexOf(keep) : -1;
    return offset < 0 ? ['', cue.original, ''] : [cue.original.slice(0, offset), keep, cue.original.slice(offset + keep.length)];
  };
  const isProtected = (cue) => Boolean(cue?.ocrReview?.suggestion.locked);
  const nextPending = (position, queue, decisions) => { for (let index = position + 1; index < queue.length; index += 1) if (!decisions[queue[index]]) return index; return queue.length; };
  const firstPending = (queue, decisions) => nextPending(-1, queue, decisions);
  const snapshotState = (position, decisions, postponed) => ({ position, decisions: { ...decisions }, postponed: [...postponed] });
  const decisionChanges = (before, after) => [...new Set([...Object.keys(before), ...Object.keys(after)].map(Number))].filter((index) => (before[index] ?? null) !== (after[index] ?? null)).map((index) => ({ index, decision: after[index] ?? null }));
  const items = (bundle, mode) => mode === 'sign'
    ? [...(bundle.signs || []).map((cue, index) => ({ source: 'sign', index, cue })), ...signCues(bundle.cues || []).map(({ cue, index }) => ({ source: 'proposal', index, cue }))]
    : reviewQueue(bundle.cues || []).map((index) => ({ source: 'ocr', index, cue: bundle.cues[index] }));
  const key = (item) => `${item.source}:${item.index}`;
  const status = (item, saved) => item.source === 'ocr' ? (item.cue.ocrReview.decision in duplicateLabels ? 'accepted' : item.cue.ocrReview.decision) || saved[key(item)] || 'pending' : saved[key(item)] || (item.source === 'proposal' && item.cue.ocrReview.decision) || 'pending';
  const counts = (list, saved) => list.reduce((result, item) => { result[status(item, saved)] += 1; return result; }, { pending: 0, accepted: 0, kept: 0, deferred: 0 });
  const filtered = (list, saved, filter) => list.filter((item) => status(item, saved) === filter);
  const jumpIndex = (value, length) => /^\d+$/.test(String(value)) && Number(value) >= 1 && Number(value) <= length ? Number(value) - 1 : -1;
  const charDiffHtml = (beforeText, afterText, escapeFn) => {
    const a = [...String(beforeText || '')];
    const b = [...String(afterText || '')];
    const n = a.length, m = b.length;
    if (n * m > 40000) {
      return { beforeHtml: escapeFn(beforeText), afterHtml: escapeFn(afterText), changedChars: Math.max(n, m) };
    }
    const dp = Array.from({ length: n + 1 }, () => new Uint16Array(m + 1));
    for (let i = n - 1; i >= 0; i -= 1) {
      for (let j = m - 1; j >= 0; j -= 1) {
        dp[i][j] = a[i] === b[j] ? 1 + dp[i + 1][j + 1] : Math.max(dp[i + 1][j], dp[i][j + 1]);
      }
    }
    let i = 0, j = 0, beforeHtml = '', afterHtml = '', delBuf = '', addBuf = '', changedChars = 0;
    const flushDel = () => { if (delBuf) { beforeHtml += `<span class="diff-del">${escapeFn(delBuf)}</span>`; changedChars += [...delBuf].length; delBuf = ''; } };
    const flushAdd = () => { if (addBuf) { afterHtml += `<span class="diff-add">${escapeFn(addBuf)}</span>`; addBuf = ''; } };
    while (i < n || j < m) {
      if (i < n && j < m && a[i] === b[j]) {
        flushDel(); flushAdd();
        const ch = escapeFn(a[i]);
        beforeHtml += ch; afterHtml += ch;
        i += 1; j += 1;
      } else if (j < m && (i === n || dp[i][j + 1] >= dp[i + 1][j])) {
        addBuf += b[j]; j += 1;
      } else {
        delBuf += a[i]; i += 1;
      }
    }
    flushDel(); flushAdd();
    return { beforeHtml, afterHtml, changedChars };
  };
  const resolveViewState = (opts = {}) => (opts?.mode === 'history' || opts?.initialState === 'history' || opts?.initialState === '5') ? 'history' : 'list';
  const summarizeHistory = (bundle) => {
    const cues = Array.isArray(bundle?.cues) ? bundle.cues : [];
    const loggedEntries = [];
    const stats = { applied: 0, merged: 0, deleted: 0, manual: 0 };
    cues.forEach((cue, index) => {
      const decision = cue?.ocrReview?.decision;
      if (!decision) return;
      if (decision === 'accepted' || decision === 'replace') stats.applied += 1;
      else if (decision === 'merge' || decision === 'keep_first' || decision === 'keep_second' || decision === 'merged') stats.merged += 1;
      else if (decision === 'delete' || decision === 'deleted') stats.deleted += 1;
      else if (decision === 'manual') stats.manual += 1;
      loggedEntries.push({ index, cue, decision });
    });
    return {
      origCount: cues.length,
      sourceLabel: bundle?.source || 'hardsub-ocr',
      loggedEntries,
      stats,
    };
  };
  return { duplicateLabels, isDuplicate, hanCount, safeTrim, differs, canApply, actionable, problemLabel, categoryOf, evidenceStats, matches, bulk, undoEntries, previousDecision, isOcrSource, jobCaches, hasReview, reviewQueue, signCues, originalParts, isProtected, nextPending, firstPending, snapshotState, decisionChanges, items, key, status, counts, filtered, jumpIndex, charDiffHtml, resolveViewState, summarizeHistory };
})();

if (typeof module !== 'undefined') module.exports = OcrReview;

if (typeof document !== 'undefined') {
  const panel = document.getElementById('ocrReviewPanel');
  let fileName, bundle, filter, viewState, currentKey, staged, history, busy, message, opener, zoomTrigger, token;
  const evidenceCache = new Map();
  const pad3 = (n) => String(Math.max(1, Number(n) || 1)).padStart(3, '0');
  const time = (ms) => {
    const value = Math.max(0, Number(ms) || 0);
    const seconds = Math.floor(value / 1000);
    return `${String(Math.floor(seconds / 3600)).padStart(2, '0')}:${String(Math.floor(seconds / 60) % 60).padStart(2, '0')}:${String(seconds % 60).padStart(2, '0')}.${String(value % 1000).padStart(3, '0')}`;
  };
  const shortTime = (ms) => time(ms).slice(3);
  const escape = (val) => (typeof escapeHtml === 'function' ? escapeHtml(val) : String(val ?? ''));

  const evidenceUrl = (file) => {
    if (!evidenceCache.has(file)) {
      evidenceCache.set(file, invoke('get_ocr_evidence_image', { fileName, videoId: bundle.videoId, evidenceFile: file }).catch((error) => {
        evidenceCache.delete(file);
        throw error;
      }));
    }
    return evidenceCache.get(file);
  };

  const closeZoom = () => {
    const overlay = document.getElementById('ocrZoomOverlay');
    if (!overlay || overlay.classList.contains('hidden')) return false;
    overlay.classList.add('hidden');
    document.getElementById('ocrZoomImage')?.removeAttribute('src');
    if (zoomTrigger?.isConnected) zoomTrigger.focus();
    zoomTrigger = null;
    return true;
  };

  const focusActivity = (open) => {
    const view = document.getElementById('viewActivity');
    if (!view) return;
    view.classList.toggle('ocr-review-open', open);
    for (const selector of ['#quickSaveForm', '.sync-bar', '.filter-bar', '#jobsList', '#activityHint', '#setupBanner']) {
      view.querySelector(selector)?.classList.toggle('hidden', open);
    }
    document.querySelector('.tabs')?.classList.toggle('hidden', open);
  };

  const allItems = () => {
    if (!bundle) return [];
    const cues = bundle.cues || [];
    return cues
      .map((cue, index) => ({ source: 'ocr', index, cue }))
      .filter(({ cue }) => OcrReview.actionable(cue) || Boolean(cue.ocrReview?.decision));
  };

  const itemStatus = (item) => {
    const k = OcrReview.key(item);
    if (staged[k]) {
      return staged[k].action === 'deferred' ? 'deferred' : 'decided';
    }
    return item.cue.ocrReview?.decision ? 'decided' : 'pending';
  };

  const isPending = (item) => itemStatus(item) === 'pending' || itemStatus(item) === 'deferred';

  const filterItems = (items, activeFilter) => {
    if (activeFilter === 'pending') return items.filter(isPending);
    if (activeFilter === 'decided') return items.filter((it) => itemStatus(it) === 'decided');
    if (activeFilter === 'mismatch' || activeFilter === 'duplicate' || activeFilter === 'noise') {
      return items.filter((it) => OcrReview.categoryOf(it.cue) === activeFilter);
    }
    return items;
  };

  const badgeHtml = (cue) => {
    const cat = OcrReview.categoryOf(cue);
    if (cat === 'duplicate') return '<span class="sub-badge sub-badge-duplicate">Cue trùng lặp</span>';
    if (cat === 'noise') return `<span class="sub-badge sub-badge-noise">${escape(OcrReview.problemLabel(cue))}</span>`;
    return '<span class="sub-badge sub-badge-mismatch">Chữ sai so với frame</span>';
  };

  const computeStats = (items) => {
    let pending = 0, mismatch = 0, duplicate = 0, noise = 0, decided = 0;
    for (const item of items) {
      const cat = OcrReview.categoryOf(item.cue);
      if (cat === 'mismatch') mismatch += 1;
      else if (cat === 'duplicate') duplicate += 1;
      else if (cat === 'noise') noise += 1;
      if (itemStatus(item) === 'decided') decided += 1;
      else pending += 1;
    }
    const stagedList = Object.values(staged);
    const replaceCount = stagedList.filter((c) => c.action === 'replace').length;
    const mergeCount = stagedList.filter((c) => c.action === 'merge' || c.action === 'keep_first' || c.action === 'keep_second').length;
    const deleteCount = stagedList.filter((c) => c.action === 'delete').length;
    const manualCount = stagedList.filter((c) => c.action === 'manual').length;
    const safeBulkCandidates = items.filter((it) => isPending(it) && OcrReview.categoryOf(it.cue) !== 'duplicate' && OcrReview.differs(it.cue));
    return {
      total: items.length,
      pending,
      mismatch,
      duplicate,
      noise,
      decided,
      stagedCount: stagedList.filter((c) => c.action !== 'deferred').length,
      replaceCount,
      mergeCount,
      deleteCount,
      manualCount,
      safeBulkCandidates,
    };
  };

  const findItem = (items, keyStr) => items.find((it) => OcrReview.key(it) === keyStr) || items[0] || null;

  const hydrateEvidenceImages = () => {
    for (const img of panel.querySelectorAll('[data-evidence]')) {
      const file = img.dataset.evidence;
      if (!file) continue;
      evidenceUrl(file)
        .then((url) => { if (img.isConnected) img.src = url; })
        .catch(() => {
          if (img.isConnected) img.style.display = 'none';
        });
    }
  };

  const renderFrameCard = (cue, compact = false) => {
    const metadata = cue.ocrReview?.suggestion?.evidence;
    const stats = OcrReview.evidenceStats(metadata);
    const img = stats.images[0];
    const diff = OcrReview.differs(cue) ? OcrReview.charDiffHtml(cue.original, cue.ocrReview.suggestion.keep, escape) : null;
    const atMs = img ? Number(img.atMs) || cue.startMs : cue.startMs;
    const secLabel = shortTime(atMs).slice(0, 5);
    const hardsubText = OcrReview.differs(cue) ? cue.ocrReview.suggestion.keep : cue.original;
    return `
      <div class="frame-card">
        <div class="frame-viewport${compact ? ' compact' : ''}">
          ${img ? `<img data-evidence="${escape(img.file)}" alt="Frame OCR">` : ''}
          <div class="frame-osd">
            <span class="frame-chip">Frame @ ${time(atMs)}</span>
            ${img ? `<button type="button" class="frame-chip" data-zoom="${escape(img.file)}" data-at="${atMs}">⤢ Phóng lớn</button>` : '<span class="frame-chip">Không có ảnh</span>'}
          </div>
          <div class="hardsub-box">${escape(hardsubText)}</div>
        </div>
        ${compact ? '' : `
          <div class="frame-caption-bar">
            <span>${img ? `Ảnh frame trích từ video gốc tại giây ${secLabel}` : 'Không có ảnh frame trích xuất; đối chiếu text gốc'}</span>
            <span>${diff ? `Khác ${diff.changedChars} ký tự so với OCR` : 'Kiểm tra thủ công'}</span>
          </div>
        `}
      </div>
    `;
  };

  const renderState1 = (items, stats) => {
    const visible = filterItems(items, filter);
    const pct = stats.total ? Math.round((stats.decided / stats.total) * 100) : 0;
    const rowsHtml = visible.length
      ? visible.map((item) => {
          const k = OcrReview.key(item);
          const cue = item.cue;
          const cat = OcrReview.categoryOf(cue);
          const st = staged[k];
          const done = itemStatus(item) === 'decided';
          const isSelected = k === currentKey;
          const meta = cue.ocrReview?.suggestion?.evidence;
          const ev = OcrReview.evidenceStats(meta);
          const img = ev.images[0];
          const prevCue = cat === 'duplicate' ? bundle.cues[item.index - 1] : null;
          const thumbHtml = cat === 'duplicate'
            ? '<div class="queue-thumb-empty">2 cue<br>trùng</div>'
            : img
              ? `<div class="queue-thumb"><img data-evidence="${escape(img.file)}" alt=""><span class="hardsub-mini">${escape(cue.ocrReview?.suggestion?.keep || cue.original)}</span></div>`
              : '<div class="queue-thumb-empty">Không<br>ảnh</div>';
          const idLabel = cat === 'duplicate' && prevCue
            ? `#${pad3(item.index)} · #${pad3(item.index + 1)}`
            : `#${pad3(item.index + 1)}`;
          const timeRange = cat === 'duplicate' && prevCue
            ? `${time(Math.min(prevCue.startMs, cue.startMs))} – ${time(Math.max(prevCue.endMs, cue.endMs))}`
            : `${time(cue.startMs)} – ${time(cue.endMs)}`;

          let mainTextHtml = escape(st?.original || cue.original);
          if (cat === 'mismatch' && OcrReview.differs(cue) && !st) {
            mainTextHtml = OcrReview.charDiffHtml(cue.original, cue.ocrReview.suggestion.keep, escape).beforeHtml;
          } else if (cat === 'duplicate' && prevCue) {
            mainTextHtml = `${escape(prevCue.original)} / ${escape(cue.original)}`;
          }

          let subLineHtml = '';
          if (st && st.action !== 'deferred') {
            const labelMap = { replace: 'Đã thay đề xuất', manual: 'Đã sửa tay', delete: 'Đã đánh dấu xoá', merge: 'Đã gộp 2 cue', keep: 'Giữ nguyên gốc', keep_first: `Giữ #${pad3(item.index)}`, keep_second: `Giữ #${pad3(item.index + 1)}` };
            subLineHtml = `<strong>${labelMap[st.action] || 'Đã sửa'}</strong> · ${escape(st.translated || cue.translated || '')}`;
          } else if (cat === 'noise') {
            const [prefix, , suffix] = OcrReview.originalParts(cue);
            subLineHtml = prefix || suffix
              ? `Đề xuất bỏ phần thừa: <strong>${escape([prefix, suffix].filter(Boolean).join('…'))}</strong>`
              : `Đề xuất: <strong>Xoá cue khỏi file sub</strong> (${escape(cue.ocrReview?.suggestion?.reason || 'nhiễu')})`;
          } else if (cat === 'duplicate' && prevCue) {
            const overlapMs = Math.max(0, Math.min(prevCue.endMs, cue.endMs) - Math.max(prevCue.startMs, cue.startMs));
            subLineHtml = `Chồng lấn ${(overlapMs / 1000).toFixed(2)}s · Chọn giữ 1 cue hoặc gộp`;
          } else if (OcrReview.differs(cue)) {
            subLineHtml = `Đề xuất: <strong>${escape(cue.ocrReview.suggestion.keep)}</strong>`;
          } else {
            subLineHtml = 'Chưa có đề xuất tự động · Mở để đối chiếu frame';
          }

          return `
            <div class="queue-row${isSelected ? ' selected' : ''}">
              ${thumbHtml}
              <div class="queue-main">
                <div class="queue-row-top">
                  <span class="cue-id">${idLabel}</span>
                  ${badgeHtml(cue)}
                  <span class="mono-time">${timeRange}</span>
                </div>
                <div class="queue-text">${mainTextHtml}</div>
                <div class="queue-sub">${subLineHtml}</div>
              </div>
              <div class="queue-right">
                <span class="sub-badge ${done ? 'sub-badge-done' : 'sub-badge-pending'}">${done ? '✓ Đã sửa' : 'Chờ xử lý'}</span>
                <button type="button" class="sub-btn sub-btn-sm" data-open-item="${escape(k)}">${done ? 'Xem' : 'Mở ›'}</button>
              </div>
            </div>
          `;
        }).join('')
      : `<div class="ocr-review-empty">${stats.total ? 'Không có mục nào trong bộ lọc này.' : 'Không có mục nào cần duyệt trong file phụ đề này.'}</div>`;

    return `
      <div class="app-topbar">
        <div class="topbar-left">
          <button type="button" class="back-btn" data-close>‹ Thư viện</button>
          <div class="title-stack">
            <div class="app-h1">Duyệt &amp; Sửa Sub</div>
            <div class="file-meta">${escape(bundle.title || fileName)} · ${bundle.cues.length} cue</div>
          </div>
        </div>
        <div class="topbar-right">
          <div class="progress-pill">
            <div class="mini-bar"><span style="width:${pct}%"></span></div>
            <span>${stats.decided}/${stats.total} mục</span>
          </div>
          <button type="button" class="sub-btn sub-btn-sm sub-btn-primary" data-go-preview>Lưu file sub</button>
        </div>
      </div>

      <div class="filter-strip">
        <div class="filter-chips">
          <button type="button" class="chip${filter === 'pending' ? ' active' : ''}" data-filter="pending">Chờ duyệt <span>${stats.pending}</span></button>
          <button type="button" class="chip${filter === 'mismatch' ? ' active' : ''}" data-filter="mismatch">Chữ sai frame <span>${stats.mismatch}</span></button>
          <button type="button" class="chip${filter === 'duplicate' ? ' active' : ''}" data-filter="duplicate">Cue trùng <span>${stats.duplicate}</span></button>
          <button type="button" class="chip${filter === 'noise' ? ' active' : ''}" data-filter="noise">Nhiễu <span>${stats.noise}</span></button>
          <button type="button" class="chip${filter === 'decided' ? ' active' : ''}" data-filter="decided">Đã sửa <span>${stats.decided}</span></button>
        </div>
        <button type="button" class="sub-btn sub-btn-sm" data-bulk-apply ${stats.safeBulkCandidates.length === 0 || busy ? 'disabled' : ''}>Thay tất cả đề xuất (${stats.safeBulkCandidates.length})</button>
      </div>

      ${message ? `<div class="ocr-review-notice" style="margin:10px 16px 0;" role="status">${escape(message)}</div>` : ''}

      <div class="queue-scroll">
        <div class="queue-list">${rowsHtml}</div>
      </div>

      <div class="action-footer">
        <span class="file-meta">Thay đổi được giữ tạm cho tới khi bấm Lưu file sub</span>
        <div class="action-group">
          <button type="button" class="sub-btn sub-btn-sm" data-undo ${!history.length || busy ? 'disabled' : ''}>↶ Hoàn tác</button>
          <button type="button" class="sub-btn sub-btn-sm sub-btn-success" data-go-preview>Xem trước kết quả (${stats.stagedCount})</button>
        </div>
      </div>
    `;
  };

  const renderState2 = (items, item) => {
    const pos = items.findIndex((it) => OcrReview.key(it) === OcrReview.key(item));
    const cue = item.cue;
    const cat = OcrReview.categoryOf(cue);
    const hasDiff = OcrReview.differs(cue);
    const st = staged[OcrReview.key(item)];
    const done = itemStatus(item) === 'decided';
    const suggestionText = cue.ocrReview?.suggestion?.keep || '';
    const diff = hasDiff ? OcrReview.charDiffHtml(cue.original, suggestionText, escape) : null;

    const [trimPrefix, trimKeep, trimSuffix] = OcrReview.originalParts(cue);
    const trimExtra = [trimPrefix, trimSuffix].filter(Boolean).join('…');
    const shortTrimExtra = [...trimExtra].length > 12 ? `${[...trimExtra].slice(0, 12).join('')}…` : trimExtra;
    const compareHtml = cat === 'noise'
      ? trimExtra
        ? `
          <div class="compare-grid">
            <div class="text-box">
              <div class="box-label"><span>Text gốc trong file sub</span><span>OCR</span></div>
              <div class="zh-line"><span class="diff-del">${escape(trimPrefix)}</span>${escape(trimKeep)}<span class="diff-del">${escape(trimSuffix)}</span></div>
              <div class="vi-line">${escape(cue.translated || '')}</div>
            </div>
            <div class="text-box suggested">
              <div class="box-label"><strong>Đề xuất xử lý</strong><span>Giữ lại</span></div>
              <div class="zh-line"><strong>${escape(trimKeep)}</strong></div>
              <div class="vi-line">${escape(cue.ocrReview?.suggestion?.reason || '')}</div>
            </div>
          </div>
        `
        : `
          <div class="compare-grid">
            <div class="text-box">
              <div class="box-label"><span>Text gốc trong file sub</span><span>OCR</span></div>
              <div class="zh-line"><span class="diff-del">${escape(cue.original)}</span></div>
              <div class="vi-line">${escape(cue.translated || '')}</div>
            </div>
            <div class="text-box suggested">
              <div class="box-label"><strong>Đề xuất xử lý</strong><span>Nhiễu</span></div>
              <div class="zh-line" style="color:var(--sub-rose-tx);">Xoá cue khỏi file sub</div>
              <div class="vi-line">${escape(cue.ocrReview?.suggestion?.reason || 'Không thuộc lời thoại')}</div>
            </div>
          </div>
        `
      : hasDiff
        ? `
          <div class="compare-grid">
            <div class="text-box">
              <div class="box-label"><span>Text gốc trong file sub</span><span>OCR</span></div>
              <div class="zh-line">${diff.beforeHtml}</div>
              <div class="vi-line">${escape(cue.translated || '')}</div>
            </div>
            <div class="text-box suggested">
              <div class="box-label"><strong>Đề xuất sửa theo frame</strong><span>Khớp ảnh</span></div>
              <div class="zh-line">${diff.afterHtml}</div>
              <div class="vi-line">${escape(st?.translated || cue.translated || '')}</div>
            </div>
          </div>
          <div class="preview-strip">
            <span class="preview-strip-label">Xem trước nếu thay:</span>
            <span class="preview-strip-val">${escape(suggestionText)} · ${escape(st?.translated || cue.translated || '')}</span>
          </div>
        `
        : `
          <div class="compare-grid single">
            <div class="text-box">
              <div class="box-label"><span>Text gốc trong file sub</span><span>OCR</span></div>
              <div class="zh-line">${escape(cue.original)}</div>
              <div class="vi-line">${escape(cue.translated || '')}</div>
            </div>
          </div>
        `;

    return `
      <div class="app-topbar">
        <div class="topbar-left">
          <button type="button" class="back-btn" data-go-list>‹ Danh sách</button>
          <div class="title-stack">
            <div class="app-h1">Mục ${pos + 1}/${items.length} · <span class="cue-id">#${pad3(item.index + 1)}</span></div>
            <div class="file-meta">${escape(bundle.title || fileName)}</div>
          </div>
        </div>
        <div class="topbar-right">
          <button type="button" class="sub-btn sub-btn-sm" data-prev ${pos <= 0 || busy ? 'disabled' : ''}>‹ Trước</button>
          <button type="button" class="sub-btn sub-btn-sm" data-next ${pos >= items.length - 1 || busy ? 'disabled' : ''}>Sau ›</button>
        </div>
      </div>

      ${message ? `<div class="ocr-review-notice" style="margin:10px 16px 0;" role="status">${escape(message)}</div>` : ''}

      <div class="detail-body">
        <div class="cue-meta-bar">
          <div class="cue-meta-left">
            ${badgeHtml(cue)}
            <span class="mono-time">${time(cue.startMs)} – ${time(cue.endMs)}</span>
          </div>
          <span class="sub-badge ${done ? 'sub-badge-done' : 'sub-badge-pending'}">${done ? '✓ Đã sửa' : 'Chờ xử lý'}</span>
        </div>

        ${renderFrameCard(cue, false)}
        ${compareHtml}
      </div>

      <div class="action-footer">
        <div class="action-group">
          ${cat === 'noise'
            ? trimExtra
              ? `<button type="button" class="sub-btn sub-btn-primary" data-stage="replace">✓ Bỏ <code>${escape(shortTrimExtra)}</code></button>`
              : `<button type="button" class="sub-btn sub-btn-primary" data-stage="delete">✓ Thay theo đề xuất</button>`
            : hasDiff
              ? `<button type="button" class="sub-btn sub-btn-primary" data-stage="replace">✓ Thay theo đề xuất</button>`
              : ''}
          <button type="button" class="sub-btn" data-stage="keep">Giữ gốc</button>
          <button type="button" class="sub-btn" data-edit ${OcrReview.isProtected(cue) ? 'disabled' : ''}>✎ Sửa tay</button>
        </div>
        <button type="button" class="sub-btn sub-btn-ghost" data-stage="deferred">Bỏ qua ›</button>
      </div>
    `;
  };

  const renderState3 = (items, item) => {
    const pos = items.findIndex((it) => OcrReview.key(it) === OcrReview.key(item));
    const cue = item.cue;
    const prevCue = bundle.cues[item.index - 1] || cue;
    const idx1 = Math.max(1, item.index);
    const idx2 = item.index + 1;
    const minStart = Math.min(prevCue.startMs, cue.startMs);
    const maxEnd = Math.max(prevCue.endMs, cue.endMs);
    const totalMs = Math.max(1, maxEnd - minStart);
    const overlapMs = Math.max(0, Math.min(prevCue.endMs, cue.endMs) - Math.max(prevCue.startMs, cue.startMs));
    const durA = Math.max(0, prevCue.endMs - prevCue.startMs);
    const durB = Math.max(0, cue.endMs - cue.startMs);
    const leftA = ((prevCue.startMs - minStart) / totalMs) * 100;
    const widthA = Math.max(12, (durA / totalMs) * 100);
    const leftB = ((cue.startMs - minStart) / totalMs) * 100;
    const widthB = Math.max(12, (durB / totalMs) * 100);
    const recIsSecond = cue.original.length >= prevCue.original.length;
    const recIdx = recIsSecond ? idx2 : idx1;
    const diff = OcrReview.charDiffHtml(prevCue.original, cue.original, escape);

    return `
      <div class="app-topbar">
        <div class="topbar-left">
          <button type="button" class="back-btn" data-go-list>‹ Danh sách</button>
          <div class="title-stack">
            <div class="app-h1">Mục ${pos + 1}/${items.length} · <span class="cue-id">#${pad3(idx1)} – #${pad3(idx2)}</span></div>
            <div class="file-meta">${escape(bundle.title || fileName)}</div>
          </div>
        </div>
        <div class="topbar-right">
          <button type="button" class="sub-btn sub-btn-sm" data-prev ${pos <= 0 || busy ? 'disabled' : ''}>‹ Trước</button>
          <button type="button" class="sub-btn sub-btn-sm" data-next ${pos >= items.length - 1 || busy ? 'disabled' : ''}>Sau ›</button>
        </div>
      </div>

      <div class="detail-body">
        <div class="cue-meta-bar">
          <div class="cue-meta-left">
            <span class="sub-badge sub-badge-duplicate">Cue trùng lặp</span>
            <span class="mono-time">${time(minStart)} – ${time(maxEnd)}</span>
          </div>
          <span class="sub-badge sub-badge-pending">Chồng lấn ${(overlapMs / 1000).toFixed(2)}s</span>
        </div>

        <div class="timeline-bar">
          <div class="box-label">
            <span>Vị trí trên timeline</span>
            <span class="mono-time">Tổng ${(totalMs / 1000).toFixed(2)}s</span>
          </div>
          <div class="tl-track">
            <div class="tl-seg-a" style="left:${leftA.toFixed(1)}%;width:${Math.min(100 - leftA, widthA).toFixed(1)}%;">#${pad3(idx1)} (${(durA / 1000).toFixed(2)}s)</div>
            <div class="tl-seg-b" style="left:${leftB.toFixed(1)}%;width:${Math.min(100 - leftB, widthB).toFixed(1)}%;">#${pad3(idx2)} (${(durB / 1000).toFixed(2)}s)</div>
          </div>
        </div>

        <div class="compare-grid">
          <div class="text-box cue-choice${!recIsSecond ? ' recommended' : ''}">
            <div class="box-label">
              ${!recIsSecond ? `<strong style="color:var(--sub-amber-tx)">Cue #${pad3(idx1)} · Đầy đủ hơn</strong>` : `<span>Cue #${pad3(idx1)}</span>`}
              <span class="mono-time">${shortTime(prevCue.startMs)} – ${shortTime(prevCue.endMs)}</span>
            </div>
            <div class="zh-line">${escape(prevCue.original)}</div>
            <div class="vi-line">${escape(prevCue.translated || '')}</div>
          </div>

          <div class="text-box cue-choice${recIsSecond ? ' recommended' : ''}">
            <div class="box-label">
              ${recIsSecond ? `<strong style="color:var(--sub-amber-tx)">Cue #${pad3(idx2)} · Đầy đủ hơn</strong>` : `<span>Cue #${pad3(idx2)}</span>`}
              <span class="mono-time">${shortTime(cue.startMs)} – ${shortTime(cue.endMs)}</span>
            </div>
            <div class="zh-line">${recIsSecond ? diff.afterHtml : escape(cue.original)}</div>
            <div class="vi-line">${escape(cue.translated || '')}</div>
          </div>
        </div>

        <div class="overlap-banner">
          <span>Gợi ý: Gộp thành 1 cue <strong>${time(minStart)} – ${time(maxEnd)}</strong> giữ lời đầy đủ của #${pad3(recIdx)}.</span>
        </div>
      </div>

      <div class="action-footer">
        <div class="action-group">
          <button type="button" class="sub-btn sub-btn-amber" data-stage="merge">⊕ Gộp 2 cue</button>
          <button type="button" class="sub-btn" data-stage="keep_first">Giữ #${pad3(idx1)}</button>
          <button type="button" class="sub-btn" data-stage="keep_second">Giữ #${pad3(idx2)}</button>
          <button type="button" class="sub-btn" data-edit>✎ Sửa tay</button>
        </div>
        <button type="button" class="sub-btn sub-btn-ghost" data-stage="deferred">Bỏ qua ›</button>
      </div>
    `;
  };

  const renderState4 = (items, item) => {
    const pos = items.findIndex((it) => OcrReview.key(it) === OcrReview.key(item));
    const cue = item.cue;
    const st = staged[OcrReview.key(item)];
    const currentOrig = st?.original ?? (OcrReview.differs(cue) ? cue.ocrReview.suggestion.keep : cue.original);
    const currentVi = st?.translated ?? cue.translated ?? '';
    const diff = OcrReview.differs(cue) ? OcrReview.charDiffHtml(cue.original, cue.ocrReview.suggestion.keep, escape) : null;
    const charLen = [...currentOrig].length;
    const lineCount = currentOrig.split(/\r?\n/).length;

    return `
      <div class="app-topbar">
        <div class="topbar-left">
          <button type="button" class="back-btn" data-go-list>‹ Danh sách</button>
          <div class="title-stack">
            <div class="app-h1">Mục ${pos + 1}/${items.length} · <span class="cue-id">#${pad3(item.index + 1)}</span></div>
            <div class="file-meta">${escape(bundle.title || fileName)}</div>
          </div>
        </div>
        <div class="topbar-right">
          ${badgeHtml(cue)}
        </div>
      </div>

      ${message ? `<div class="ocr-review-notice" style="margin:10px 16px 0;" role="status">${escape(message)}</div>` : ''}

      <div class="detail-body">
        ${renderFrameCard(cue, true)}

        <div class="text-box" style="padding:9px 12px;">
          <div class="box-label">
            <span>Text gốc trước khi sửa</span>
            <span class="mono-time">${time(cue.startMs)} – ${time(cue.endMs)}</span>
          </div>
          <div class="zh-line" style="font-size:13.5px; color:var(--sub-text-2);">${diff ? diff.beforeHtml : escape(cue.original)}</div>
        </div>

        <form class="editor-card" data-edit-form>
          <div class="editor-head">
            <span>✎ Đang sửa trực tiếp cue #${pad3(item.index + 1)}</span>
            <span class="mono-time" id="ocrEditStats">${charLen} ký tự · ${lineCount} dòng</span>
          </div>
          <textarea id="ocr-edit-text" name="text" class="editor-textarea" rows="2">${escape(currentOrig)}</textarea>
          <input id="ocr-edit-vi" name="translated" class="editor-sub-input" type="text" value="${escape(currentVi)}" placeholder="Bản dịch tiếng Việt..." />
          <div class="editor-actions-row">
            <span class="file-meta">Nhấn Cmd+Enter để lưu và sang mục tiếp</span>
            <div class="action-group">
              <button type="button" class="sub-btn sub-btn-sm" data-edit-cancel>Huỷ</button>
              <button type="submit" class="sub-btn sub-btn-sm sub-btn-primary">✓ Lưu nội dung sửa</button>
            </div>
          </div>
        </form>
      </div>

      <div class="action-footer">
        <div class="action-group">
          <span class="sub-btn sub-btn-active-edit">✎ Đang sửa tay</span>
          <button type="button" class="sub-btn" data-stage="keep">Giữ gốc</button>
        </div>
        <button type="button" class="sub-btn sub-btn-ghost" data-stage="deferred">Bỏ qua ›</button>
      </div>
    `;
  };

  const renderState5 = (items, stats) => {
    const stagedList = Object.values(staged).filter((c) => c.action !== 'deferred');
    const removedCount = stagedList.filter((c) => c.action === 'delete' || c.action === 'merge' || c.action === 'keep_first' || c.action === 'keep_second').length;
    const origCount = (bundle.cues || []).length;
    const afterCount = Math.max(0, origCount - removedCount);
    const deletedIds = stagedList.filter((c) => c.action === 'delete').map((c) => `#${pad3(c.cueIndex + 1)}`);

    const beforeRows = [];
    const afterRows = [];
    for (const ch of stagedList) {
      const cue = bundle.cues[ch.cueIndex];
      if (!cue) continue;
      if (ch.action === 'replace' && cue.ocrReview?.suggestion?.kind === 'trim') {
        const keep = ch.original || cue.ocrReview.suggestion.keep;
        const diff = OcrReview.charDiffHtml(cue.original, keep, escape);
        beforeRows.push(`
          <div class="srt-item">
            <div class="srt-item-top"><span class="cue-id">#${pad3(ch.cueIndex + 1)}</span><span class="mono-time">${shortTime(cue.startMs)} – ${shortTime(cue.endMs)}</span></div>
            <div class="srt-zh">${diff.beforeHtml}</div>
            <div class="srt-vi">${escape(cue.translated || '')}</div>
          </div>
        `);
        afterRows.push(`
          <div class="srt-item fixed">
            <div class="srt-item-top"><span class="cue-id">#${pad3(ch.cueIndex + 1)} · Giữ phần đề xuất</span><span class="mono-time">${shortTime(cue.startMs)} – ${shortTime(cue.endMs)}</span></div>
            <div class="srt-zh">${diff.afterHtml}</div>
            <div class="srt-vi">${escape(ch.translated || cue.translated || '')}</div>
          </div>
        `);
      } else if (ch.action === 'delete') {
        beforeRows.push(`
          <div class="srt-item removed">
            <div class="srt-item-top"><span class="cue-id">#${pad3(ch.cueIndex + 1)}</span><span class="mono-time">${shortTime(cue.startMs)} – ${shortTime(cue.endMs)}</span></div>
            <div class="srt-zh"><del>${escape(cue.original)}</del></div>
            <div class="srt-vi">${escape(cue.ocrReview?.suggestion?.reason || 'Nhiễu (không phải thoại)')}</div>
          </div>
        `);
        afterRows.push(`
          <div class="srt-item fixed deleted-note">
            <div class="srt-item-top"><span class="cue-id">#${pad3(ch.cueIndex + 1)} · Đã xoá khỏi file sub</span><span class="mono-time">—</span></div>
            <div class="srt-vi">Không xuất hiện trong file phụ đề sau khi lưu.</div>
          </div>
        `);
      } else if (ch.action === 'merge' || ch.action === 'keep_first' || ch.action === 'keep_second') {
        const prevCue = bundle.cues[ch.cueIndex - 1] || cue;
        const tStart = ch.startMs ?? Math.min(prevCue.startMs, cue.startMs);
        const tEnd = ch.endMs ?? Math.max(prevCue.endMs, cue.endMs);
        const afterOrig = ch.original || cue.original;
        const afterVi = ch.translated || cue.translated || '';
        const actionTag = ch.action === 'merge' ? 'Đã gộp' : ch.action === 'keep_first' ? `Giữ #${pad3(ch.cueIndex)}` : `Giữ #${pad3(ch.cueIndex + 1)}`;
        beforeRows.push(`
          <div class="srt-item">
            <div class="srt-item-top"><span class="cue-id">#${pad3(ch.cueIndex)} + #${pad3(ch.cueIndex + 1)}</span><span class="mono-time">${shortTime(tStart)} – ${shortTime(tEnd)}</span></div>
            <div class="srt-zh">${escape(prevCue.original)} / ${escape(cue.original)}</div>
            <div class="srt-vi">Lặp 2 dòng liên tiếp</div>
          </div>
        `);
        afterRows.push(`
          <div class="srt-item fixed">
            <div class="srt-item-top"><span class="cue-id">#${pad3(ch.cueIndex)} · ${actionTag}</span><span class="mono-time">${shortTime(tStart)} – ${shortTime(tEnd)}</span></div>
            <div class="srt-zh">${escape(afterOrig)}</div>
            <div class="srt-vi">${escape(afterVi)}</div>
          </div>
        `);
      } else {
        const afterOrig = ch.original || cue.original;
        const afterVi = ch.translated || cue.translated || '';
        const diff = OcrReview.charDiffHtml(cue.original, afterOrig, escape);
        const tag = ch.action === 'manual' ? 'Sửa tay' : ch.action === 'keep' ? 'Giữ gốc' : 'Đề xuất';
        beforeRows.push(`
          <div class="srt-item">
            <div class="srt-item-top"><span class="cue-id">#${pad3(ch.cueIndex + 1)}</span><span class="mono-time">${shortTime(cue.startMs)} – ${shortTime(cue.endMs)}</span></div>
            <div class="srt-zh">${diff.beforeHtml}</div>
            <div class="srt-vi">${escape(cue.translated || '')}</div>
          </div>
        `);
        afterRows.push(`
          <div class="srt-item fixed">
            <div class="srt-item-top"><span class="cue-id">#${pad3(ch.cueIndex + 1)} · ${tag}</span><span class="mono-time">${shortTime(cue.startMs)} – ${shortTime(cue.endMs)}</span></div>
            <div class="srt-zh">${diff.afterHtml}</div>
            <div class="srt-vi">${escape(afterVi)}</div>
          </div>
        `);
      }
    }

    const emptyPreview = '<div class="srt-item"><div class="srt-vi">Chưa có thay đổi nào được chọn. Hãy duyệt các mục trước khi lưu.</div></div>';

    return `
      <div class="app-topbar">
        <div class="topbar-left">
          <button type="button" class="back-btn" data-go-list>‹ Quay lại duyệt</button>
          <div class="title-stack">
            <div class="app-h1">Xem trước kết quả <span class="sub-badge sub-badge-done">Sẵn sàng lưu</span></div>
            <div class="file-meta">${escape(bundle.title || fileName)} · ${origCount} → ${afterCount} cue</div>
          </div>
        </div>
        <div class="topbar-right">
          <button type="button" class="sub-btn sub-btn-sm" data-undo ${!history.length || busy ? 'disabled' : ''}>↶ Hoàn tác</button>
          <button type="button" class="sub-btn sub-btn-sm sub-btn-primary" data-commit-save ${!stagedList.length || busy ? 'disabled' : ''}>✓ Ghi vào file sub</button>
        </div>
      </div>

      ${message ? `<div class="ocr-review-notice" style="margin:10px 16px 0;" role="status">${escape(message)}</div>` : ''}

      <div class="detail-body">
        <div class="stats-row">
          <span class="stat-chip"><strong>${stats.replaceCount}</strong> Thay theo đề xuất</span>
          <span class="stat-chip"><strong>${stats.mergeCount}</strong> Gộp cue trùng</span>
          <span class="stat-chip"><strong>${stats.deleteCount}</strong> Xoá cue nhiễu</span>
          <span class="stat-chip"><strong>${stats.manualCount}</strong> Sửa tay</span>
        </div>

        <div class="summary-split">
          <div class="srt-panel">
            <div class="srt-head">
              <span>Trước khi sửa (bản gốc)</span>
              <span class="mono-time">${stagedList.length + stats.mergeCount} cue gốc</span>
            </div>
            <div class="srt-list">${beforeRows.length ? beforeRows.join('') : emptyPreview}</div>
          </div>

          <div class="srt-panel after">
            <div class="srt-head after">
              <span>Sau khi sửa (file sẽ lưu)</span>
              <span class="mono-time">${Math.max(0, stagedList.length - stats.deleteCount)} cue sạch${deletedIds.length ? ` · xoá ${deletedIds.join(', ')}` : ''}</span>
            </div>
            <div class="srt-list">${afterRows.length ? afterRows.join('') : emptyPreview}</div>
          </div>
        </div>
      </div>

      <div class="action-footer">
        <span class="file-meta">Tự động tạo bản sao lưu .bak trước khi ghi đè</span>
        <div class="action-group">
          <button type="button" class="sub-btn" data-go-list>Duyệt tiếp (${stats.pending})</button>
          <button type="button" class="sub-btn sub-btn-primary" data-commit-save ${!stagedList.length || busy ? 'disabled' : ''}>✓ Lưu ${stagedList.length} thay đổi</button>
        </div>
      </div>
    `;
  };

  const renderHistory = () => {
    const { origCount, sourceLabel, loggedEntries, stats } = OcrReview.summarizeHistory(bundle);
    const beforeHtml = loggedEntries.length
      ? loggedEntries.map(({ index, cue, decision }) => `
          <div class="srt-item">
            <div class="srt-item-top"><span class="cue-id">#${pad3(index + 1)}</span><span class="mono-time">${shortTime(cue.startMs)} – ${shortTime(cue.endMs)}</span></div>
            <div class="srt-zh">${escape(cue.original)}</div>
            <div class="srt-vi">${escape(decision)}</div>
          </div>
        `).join('')
      : `<div class="srt-item">
           <div class="srt-item-top"><span class="cue-id">Không có diff chi tiết</span><span>—</span></div>
           <div class="srt-vi">Các lần sửa thủ công hoặc bản sạch sẵn không lưu snapshot từng cue.</div>
         </div>`;

    const afterHtml = loggedEntries.length
      ? loggedEntries.map(({ index, cue }) => `
          <div class="srt-item fixed">
            <div class="srt-item-top"><span class="cue-id">#${pad3(index + 1)} · Đã lưu</span><span class="mono-time">${shortTime(cue.startMs)} – ${shortTime(cue.endMs)}</span></div>
            <div class="srt-zh">${escape(cue.original)}</div>
            <div class="srt-vi">${escape(cue.translated || '')}</div>
          </div>
        `).join('')
      : `<div class="srt-item fixed">
           <div class="srt-item-top"><span class="cue-id">File .srt hiện hành</span><span>Sẵn sàng xuất</span></div>
           <div class="srt-zh">Có thể xuất .srt ngay hoặc mở thư mục phụ đề để kiểm tra bản .bak.</div>
         </div>`;

    const noticeText = loggedEntries.length
      ? `<strong>Trạng thái hiện tại:</strong> Đã ghi nhận ${loggedEntries.length} mục sửa trong cache JSON cho phiên trước.`
      : '<strong>Trạng thái hiện tại:</strong> Bản phụ đề đã sạch và lưu xong. Chưa có log từng cue được lưu lại trong cache JSON cho phiên trước (chỉ có khi commit từ trình duyệt OCR có ghi nhật ký).';

    return `
      <div class="ocr-topbar">
        <div class="ocr-topbar-row">
          <div class="ocr-topbar-left">
            <button type="button" class="back-btn" data-close>‹ Thư viện</button>
            <span class="ocr-h1">Lịch sử sửa</span>
            <span class="badge-clean">● Đã sạch</span>
          </div>
          <button type="button" class="btn-ghost btn-xs" data-history-export ${busy ? 'disabled' : ''}>↓ Xuất .srt</button>
        </div>
        <div class="video-meta-bar">
          <span class="video-meta-title">${escape(bundle.title || fileName)}</span>
          <span class="video-meta-count">${origCount} cue · ${escape(sourceLabel)}</span>
        </div>
      </div>

      ${message ? `<div class="ocr-review-notice" style="margin:10px 16px 0;" role="status">${escape(message)}</div>` : ''}

      <div class="detail-body">
        <div class="stats-row">
          <span class="stat-chip"><strong>${stats.applied}</strong> Đề xuất đã áp dụng</span>
          <span class="stat-chip"><strong>${stats.merged}</strong> Gộp trùng</span>
          <span class="stat-chip"><strong>${stats.deleted}</strong> Xoá nhiễu</span>
          <span class="stat-chip"><strong>${stats.manual}</strong> Sửa tay</span>
        </div>

        <div class="history-notice">${noticeText}</div>

        <div class="summary-split">
          <div class="srt-panel">
            <div class="srt-head">
              <span>Bản gốc (trước sửa)</span>
              <span class="video-meta-count">${loggedEntries.length} mục có log</span>
            </div>
            <div class="srt-list">${beforeHtml}</div>
          </div>

          <div class="srt-panel after">
            <div class="srt-head after">
              <span>Bản hiện tại (đã lưu)</span>
              <span class="video-meta-count">${origCount} cue sạch</span>
            </div>
            <div class="srt-list">${afterHtml}</div>
          </div>
        </div>
      </div>

      <div class="action-footer">
        <span class="file-meta">Chế độ chỉ đọc · Bản đã lưu</span>
        <div class="action-group">
          <button type="button" class="btn-ghost" data-history-open-folder ${busy ? 'disabled' : ''}>📁 Mở thư mục sub</button>
          <button type="button" class="sub-btn sub-btn-primary" data-close>Quay lại Thư viện</button>
        </div>
      </div>
    `;
  };

  const render = () => {
    if (!fileName) return;
    if (!bundle) {
      panel.innerHTML = `<div class="detail-body"><div class="ocr-review-empty" role="status">${escape(message || 'Đang tải dữ liệu…')}</div><button type="button" class="sub-btn" data-close>‹ Thư viện</button></div>`;
      return;
    }
    if (viewState === 'history') {
      panel.innerHTML = renderHistory();
      return;
    }
    const items = allItems();
    const stats = computeStats(items);
    if (!currentKey && items.length) {
      const firstPend = items.find(isPending) || items[0];
      currentKey = OcrReview.key(firstPend);
    }
    const currentItem = findItem(items, currentKey);
    if (currentItem) currentKey = OcrReview.key(currentItem);

    if (viewState === 'preview') {
      panel.innerHTML = renderState5(items, stats);
    } else if (viewState === 'edit' && currentItem) {
      panel.innerHTML = renderState4(items, currentItem);
    } else if (viewState === 'detail' && currentItem) {
      panel.innerHTML = OcrReview.categoryOf(currentItem.cue) === 'duplicate'
        ? renderState3(items, currentItem)
        : renderState2(items, currentItem);
    } else {
      panel.innerHTML = renderState1(items, stats);
    }
    hydrateEvidenceImages();
  };

  const stageAction = (item, actionObj, advance = true) => {
    const k = OcrReview.key(item);
    const prev = staged[k] ? { ...staged[k] } : null;
    history.push({ keys: [k], prev: { [k]: prev }, viewState, currentKey });
    staged[k] = actionObj;
    message = '';
    if (advance) {
      const items = allItems();
      const idx = items.findIndex((it) => OcrReview.key(it) === k);
      const next = items.slice(idx + 1).find(isPending) || items.find(isPending);
      if (next) {
        currentKey = OcrReview.key(next);
        if (viewState === 'edit') viewState = 'detail';
      } else {
        viewState = 'preview';
      }
    }
    render();
  };

  const stageBulkSafe = () => {
    const items = allItems();
    const stats = computeStats(items);
    if (!stats.safeBulkCandidates.length) return;
    const keys = [];
    const prev = {};
    for (const item of stats.safeBulkCandidates) {
      const k = OcrReview.key(item);
      keys.push(k);
      prev[k] = staged[k] ? { ...staged[k] } : null;
      const isNoise = OcrReview.categoryOf(item.cue) === 'noise';
      staged[k] = isNoise
        ? { action: 'delete', cueIndex: item.index, expectedStartMs: item.cue.startMs, expectedOriginal: item.cue.original }
        : { action: 'replace', cueIndex: item.index, expectedStartMs: item.cue.startMs, expectedOriginal: item.cue.original, original: item.cue.ocrReview.suggestion.keep, translated: item.cue.translated };
    }
    history.push({ keys, prev, viewState, currentKey });
    message = `Đã áp dụng tạm ${keys.length} đề xuất.`;
    render();
  };

  const undo = () => {
    const entry = history.pop();
    if (!entry) return;
    for (const k of entry.keys) {
      if (entry.prev[k]) staged[k] = entry.prev[k];
      else delete staged[k];
    }
    if (entry.currentKey) currentKey = entry.currentKey;
    if (entry.viewState) viewState = entry.viewState;
    message = '';
    render();
  };

  const commitSave = async () => {
    const changes = Object.values(staged).filter((c) => c.action !== 'deferred');
    if (!changes.length || busy) return;
    busy = true;
    message = 'Đang tạo bản sao lưu .bak và lưu file phụ đề…';
    render();
    try {
      const result = await invoke('commit_ocr_review_changes', {
        fileName,
        expectedToken: token,
        changes,
        exportMode: 'bilingual',
      });
      token = result.token;
      staged = {};
      history = [];
      busy = false;
      window.closeOcrReview();
      if (typeof loadState === 'function') await loadState();
      const hint = document.getElementById('activityHint');
      if (hint) {
        hint.classList.remove('hidden');
        hint.textContent = `Đã lưu ${result.cueCount} cue (${result.srtPath}) · Backup: ${result.backupPath}`;
      }
    } catch (error) {
      busy = false;
      message = `Lưu thất bại: ${error}`;
      render();
    }
  };

  window.closeOcrReview = () => {
    if (busy) return;
    closeZoom();
    focusActivity(false);
    panel.classList.add('hidden');
    fileName = null;
    bundle = null;
    evidenceCache.clear();
    opener?.focus?.();
  };

  window.openOcrReview = async (name, opts = {}) => {
    if (busy) return;
    opener = document.activeElement;
    fileName = name;
    bundle = null;
    filter = 'pending';
    viewState = OcrReview.resolveViewState(opts);
    currentKey = null;
    staged = {};
    history = [];
    busy = false;
    message = '';
    evidenceCache.clear();
    focusActivity(true);
    panel.classList.remove('hidden');
    render();
    try {
      const snapshot = await invoke('get_queue_snapshot', { fileName: name });
      if (fileName !== name) return;
      bundle = snapshot.bundle;
      token = snapshot.token;
    } catch (error) {
      if (fileName !== name) return;
      message = `Lỗi tải dữ liệu: ${error}`;
    }
    render();
  };

  panel.addEventListener('input', (event) => {
    if (event.target.id === 'ocr-edit-text') {
      const val = event.target.value;
      const statsEl = panel.querySelector('#ocrEditStats');
      if (statsEl) statsEl.textContent = `${[...val].length} ký tự · ${val.split(/\r?\n/).length} dòng`;
    }
  });

  panel.addEventListener('submit', (event) => {
    if (!event.target.matches('[data-edit-form]')) return;
    event.preventDefault();
    const items = allItems();
    const item = findItem(items, currentKey);
    if (!item) return;
    const text = event.target.elements.text.value.trim();
    const translated = event.target.elements.translated?.value.trim() || item.cue.translated || '';
    if (!text) {
      message = 'Nội dung phụ đề không được để trống.';
      render();
      panel.querySelector('#ocr-edit-text')?.focus();
      return;
    }
    stageAction(item, {
      action: 'manual',
      cueIndex: item.index,
      expectedStartMs: item.cue.startMs,
      expectedOriginal: item.cue.original,
      original: text,
      translated,
    });
  });

  panel.addEventListener('keydown', (event) => {
    if (event.key === 'Enter' && (event.metaKey || event.ctrlKey) && event.target.form?.matches('[data-edit-form]')) {
      event.preventDefault();
      event.target.form.requestSubmit();
    }
  });

  panel.addEventListener('click', async (event) => {
    const button = event.target.closest('button');
    if (!button || busy) return;
    if (button.hasAttribute('data-close')) return window.closeOcrReview();
    if (!bundle) return;

    if (button.dataset.filter) {
      filter = button.dataset.filter;
      message = '';
      render();
      return;
    }
    if (button.hasAttribute('data-history-export')) {
      busy = true;
      message = '';
      render();
      try {
        const savedPath = await invoke('export_subtitle_srt', { fileName, mode: 'translated' });
        message = `Đã xuất .srt: ${savedPath}`;
      } catch (error) {
        message = `Xuất .srt thất bại: ${error}`;
      } finally {
        busy = false;
        render();
      }
      return;
    }
    if (button.hasAttribute('data-history-open-folder')) {
      try {
        await invoke('open_subtitles_folder');
      } catch (error) {
        message = `Không mở được thư mục sub: ${error}`;
        render();
      }
      return;
    }
    if (button.hasAttribute('data-bulk-apply')) return stageBulkSafe();
    if (button.hasAttribute('data-undo')) return undo();
    if (button.hasAttribute('data-go-preview')) { viewState = 'preview'; message = ''; render(); return; }
    if (button.hasAttribute('data-go-list')) { viewState = 'list'; message = ''; render(); return; }
    if (button.hasAttribute('data-commit-save')) return commitSave();
    if (button.dataset.openItem) {
      currentKey = button.dataset.openItem;
      viewState = 'detail';
      message = '';
      render();
      return;
    }

    const items = allItems();
    const item = findItem(items, currentKey);
    if (!item) return;

    if (button.hasAttribute('data-prev') || button.hasAttribute('data-next')) {
      const idx = items.findIndex((it) => OcrReview.key(it) === OcrReview.key(item));
      const target = items[idx + (button.hasAttribute('data-prev') ? -1 : 1)];
      if (target) currentKey = OcrReview.key(target);
      render();
      return;
    }
    if (button.hasAttribute('data-edit')) { viewState = 'edit'; message = ''; render(); panel.querySelector('#ocr-edit-text')?.focus(); return; }
    if (button.hasAttribute('data-edit-cancel')) { viewState = 'detail'; message = ''; render(); return; }

    if (button.dataset.stage) {
      const action = button.dataset.stage;
      const cue = item.cue;
      if (action === 'replace') {
        stageAction(item, { action: 'replace', cueIndex: item.index, expectedStartMs: cue.startMs, expectedOriginal: cue.original, original: cue.ocrReview.suggestion.keep, translated: cue.translated });
      } else if (action === 'delete') {
        stageAction(item, { action: 'delete', cueIndex: item.index, expectedStartMs: cue.startMs, expectedOriginal: cue.original });
      } else if (action === 'keep') {
        stageAction(item, { action: 'keep', cueIndex: item.index, expectedStartMs: cue.startMs, expectedOriginal: cue.original });
      } else if (action === 'deferred') {
        stageAction(item, { action: 'deferred', cueIndex: item.index, expectedStartMs: cue.startMs, expectedOriginal: cue.original });
      } else if (action === 'merge') {
        const prevCue = bundle.cues[item.index - 1] || cue;
        const recIsSecond = cue.original.length >= prevCue.original.length;
        const chosen = recIsSecond ? cue : prevCue;
        stageAction(item, {
          action: 'merge',
          cueIndex: item.index,
          expectedStartMs: cue.startMs,
          expectedOriginal: cue.original,
          keepIndex: recIsSecond ? item.index : Math.max(0, item.index - 1),
          startMs: Math.min(prevCue.startMs, cue.startMs),
          endMs: Math.max(prevCue.endMs, cue.endMs),
          original: chosen.original,
          translated: chosen.translated,
        });
      } else if (action === 'keep_first' || action === 'keep_second') {
        const prevCue = bundle.cues[item.index - 1] || cue;
        const chosen = action === 'keep_first' ? prevCue : cue;
        stageAction(item, {
          action,
          cueIndex: item.index,
          expectedStartMs: cue.startMs,
          expectedOriginal: cue.original,
          original: chosen.original,
          translated: chosen.translated,
        });
      }
      return;
    }

    if (button.dataset.zoom) {
      zoomTrigger = button;
      const overlay = document.getElementById('ocrZoomOverlay');
      const image = document.getElementById('ocrZoomImage');
      const caption = document.getElementById('ocrZoomCaption');
      if (overlay && image && caption) {
        overlay.classList.remove('hidden');
        image.removeAttribute('src');
        caption.textContent = 'Đang tải ảnh bằng chứng…';
        try {
          image.src = await evidenceUrl(button.dataset.zoom);
          caption.textContent = `Frame OCR · ${time(Number(button.dataset.at))}`;
        } catch (error) {
          caption.textContent = `Không tải được ảnh: ${error}`;
        }
      }
    }
  });

  document.addEventListener('click', (event) => {
    if (event.target.closest('[data-review-zoom-close]') || event.target.id === 'ocrZoomOverlay') closeZoom();
  });
  document.addEventListener('keydown', (event) => {
    if (event.key === 'Escape') closeZoom();
  });
}
