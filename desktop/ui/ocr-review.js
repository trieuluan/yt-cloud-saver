const OcrReview = (() => {
  const hanCount = (text) => (text.match(/[\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff]/g) || []).length;
  const safeTrim = (cue) => {
    const suggestion = cue.ocrReview?.suggestion;
    return Boolean(suggestion && !suggestion.locked && suggestion.kind === 'trim' &&
      suggestion.stableFrames >= 2 && typeof suggestion.keep === 'string' &&
      hanCount(suggestion.keep) > 3 && cue.original.includes(suggestion.keep));
  };
  const matches = (cue, filter) => Boolean(cue.ocrReview) &&
    (filter === 'all' || cue.ocrReview.suggestion.kind === filter);
  const bulk = (cues) => cues.map((cue, index) => ({ cue, index }))
    .filter(({ cue }) => safeTrim(cue) && !cue.ocrReview.decision);
  const undoEntries = (entries) => [...entries].reverse();
  const previousDecision = (history, index) => [...history].reverse().flat().find((entry) => entry.index === index);
  const isOcrSource = (source) => String(source || '').startsWith('hardsub-ocr');
  const jobCaches = (job, caches) => job.videoId ? caches.filter((cache) => cache.videoId === job.videoId && isOcrSource(cache.source)) : [];
  const hasReview = (bundle) => (bundle?.cues || []).some((cue) => cue.ocrReview);
  const reviewQueue = (cues) => cues.map((cue, index) => ({ cue, index }))
    .filter(({ cue }) => cue.ocrReview && cue.ocrReview.suggestion.kind !== 'sign')
    .map(({ index }) => index);
  const signCues = (cues) => cues.map((cue, index) => ({ cue, index }))
    .filter(({ cue }) => cue.ocrReview?.suggestion.kind === 'sign');
  const isProtected = (cue) => Boolean(cue?.ocrReview?.suggestion.locked);
  const nextPending = (position, queue, decisions) => {
    for (let i = position + 1; i < queue.length; i += 1) {
      if (!decisions[queue[i]]) return i;
    }
    return queue.length;
  };
  const firstPending = (queue, decisions) => {
    for (let i = 0; i < queue.length; i += 1) {
      if (!decisions[queue[i]]) return i;
    }
    return queue.length;
  };
  const snapshotState = (position, decisions, postponed) => ({
    position,
    decisions: { ...decisions },
    postponed: [...postponed],
  });
  const decisionChanges = (before, after) => {
    const indexes = new Set([...Object.keys(before), ...Object.keys(after)].map(Number));
    const changes = [];
    for (const index of indexes) {
      if ((before[index] ?? null) !== (after[index] ?? null)) {
        changes.push({ index, decision: after[index] ?? null });
      }
    }
    return changes;
  };
  return {
    hanCount, safeTrim, matches, bulk, undoEntries, previousDecision, isOcrSource,
    jobCaches, hasReview, reviewQueue, signCues, isProtected, nextPending, firstPending,
    snapshotState, decisionChanges,
  };
})();

if (typeof module !== 'undefined') module.exports = OcrReview;

if (typeof document !== 'undefined') {
  const panel = document.getElementById('ocrReviewPanel');
  let fileName = null;
  let bundle = null;
  let queue = [];
  let position = 0;
  let decisions = {};
  let postponed = [];
  let history = [];
  let busy = false;
  let message = '';
  const evidenceCache = new Map();

  const decisionLabel = (decision) => decision === 'accepted' ? 'Đã chấp nhận' : decision === 'kept' ? 'Giữ nguyên' : 'Chưa quyết định / bỏ qua';
  const time = (ms) => {
    const seconds = Math.floor(ms / 1000);
    return `${String(Math.floor(seconds / 3600)).padStart(2, '0')}:${String(Math.floor(seconds / 60) % 60).padStart(2, '0')}:${String(seconds % 60).padStart(2, '0')}.${String(ms % 1000).padStart(3, '0')}`;
  };
  const originalDiff = (cue) => {
    const suggestion = cue.ocrReview.suggestion;
    if (suggestion.kind !== 'trim' || !suggestion.keep || !cue.original.includes(suggestion.keep)) return escapeHtml(cue.original);
    const offset = cue.original.indexOf(suggestion.keep);
    return `${escapeHtml(cue.original.slice(0, offset))}<span class="ocr-removed">${escapeHtml(cue.original.slice(offset + suggestion.keep.length))}</span>`;
  };
  const proposalText = (cue) => {
    const suggestion = cue.ocrReview.suggestion;
    if (suggestion.kind === 'trim' && suggestion.keep) return suggestion.keep;
    return cue.original;
  };
  const evidenceImages = (cue) => cue.ocrReview?.suggestion.evidence?.images || [];
  const evidenceUrl = (file) => {
    if (evidenceCache.has(file)) return Promise.resolve(evidenceCache.get(file));
    return invoke('get_ocr_evidence_image', {
      fileName,
      videoId: bundle.videoId,
      evidenceFile: file,
    }).then((url) => {
      evidenceCache.set(file, url);
      return url;
    });
  };
  const evidenceElements = () => {
    const view = panel.closest('.view') || document.getElementById('viewActivity');
    return {
      quickSaveForm: document.getElementById('quickSaveForm'),
      syncBar: view?.querySelector('.sync-bar'),
      filterBar: view?.querySelector('.filter-bar'),
      jobsList: document.getElementById('jobsList'),
    };
  };
  const setActivityFocus = (reviewOpen) => {
    const elements = evidenceElements();
    const activityView = panel.closest('.view') || document.getElementById('viewActivity');
    const hide = reviewOpen
      ? [elements.quickSaveForm, elements.syncBar, elements.filterBar, elements.jobsList]
      : [];
    const show = reviewOpen ? [] : [elements.quickSaveForm, elements.syncBar, elements.filterBar, elements.jobsList];
    for (const el of hide) el?.classList.add('hidden');
    for (const el of show) el?.classList.remove('hidden');
    if (reviewOpen && activityView) activityView.classList.add('ocr-review-open');
    else if (activityView) activityView.classList.remove('ocr-review-open');
  };

  const closeOverlay = () => {
    const overlay = document.getElementById('ocrZoomOverlay');
    overlay?.classList.add('hidden');
    const img = document.getElementById('ocrZoomImage');
    if (img) img.removeAttribute('src');
  };

  const renderEmptyCache = () => {
    panel.innerHTML = `<div class="ocr-review-breadcrumb"><button type="button" class="ocr-back" data-review-close>‹ &nbsp;Thư viện phụ đề</button></div>
      <div class="ocr-review-heading"><div><h2>Duyệt đề xuất OCR</h2><div class="ocr-review-title" title="${escapeHtml(bundle?.title || fileName)}">${escapeHtml(bundle?.title || fileName)}</div></div><span class="ocr-tag ocr-tag-blue">OCR · ${escapeHtml(bundle?.targetLang || '')}</span></div>
      <div class="ocr-review-empty"><strong>Cache cũ · chưa có dữ liệu phân tích</strong><p>Lần OCR này chưa lưu đề xuất để duyệt. Bạn vẫn có thể xuất phụ đề gốc mà không chạy lại OCR.</p></div>
      <div class="ocr-review-smallcopy"><b>Cho lần OCR tiếp theo</b><br>Bật đề xuất lọc nhiễu trong AI &amp; Translate nếu muốn xem đề xuất. Mặc định tắt; không tự áp dụng; LLM tắt.</div>
      <p><button type="button" class="btn-ghost" data-review-settings>Đến AI &amp; Translate</button></p>
      <div class="ocr-review-footer"><div class="hint">Bản gốc không thay đổi.</div><button type="button" class="btn-primary" data-review-export="original">Xuất .srt gốc</button></div>`;
  };

  const renderPartial = () => {
    panel.innerHTML = `<div class="ocr-review-breadcrumb"><button type="button" class="ocr-back" data-review-close>‹ &nbsp;Thư viện phụ đề</button></div>
      <div class="ocr-review-heading"><div><h2>Duyệt đề xuất OCR</h2><div class="ocr-review-title" title="${escapeHtml(bundle?.title || fileName)}">${escapeHtml(bundle?.title || fileName)}</div></div><span class="ocr-tag ocr-tag-blue">Đang phân tích</span></div>
      <div class="ocr-review-empty"><strong>Cache đang được tạo</strong><p>Đề xuất sẽ xuất hiện khi quá trình OCR hoàn tất. Bản gốc hiện có vẫn có thể xuất.</p></div>
      <div class="ocr-review-footer"><div class="hint">Bản gốc không thay đổi.</div><button type="button" class="btn-primary" data-review-export="original" ${busy ? 'disabled' : ''}>Xuất .srt gốc</button></div>`;
  };

  const renderSigns = () => {
    const signItems = (bundle?.signs || []).map((sign) => ({ time: `${time(sign.startMs)} – ${time(sign.endMs)}`, text: sign.original, decision: '' }))
      .concat(OcrReview.signCues(bundle?.cues || []).map(({ cue }) => ({ time: `${time(cue.startMs)} – ${time(cue.endMs)}`, text: cue.original, decision: decisionLabel(cue.ocrReview.decision) })));
    if (!signItems.length) return '';
    return `<details class="ocr-signs"><summary>Sign riêng <span class="ocr-count">· ${signItems.length} mục</span></summary>${signItems.map((item) => `<p>${item.time}<br>${escapeHtml(item.text)}${item.decision ? ` · ${item.decision}` : ''}</p>`).join('')}<button type="button" class="ocr-link" data-review-export="signs">Xuất sign riêng</button></details>`;
  };

  const render = () => {
    if (!fileName) return;
    if (!bundle) {
      panel.innerHTML = `<div class="ocr-review-empty"><strong>${message ? 'Lỗi' : 'Đang tải'}</strong><p>${escapeHtml(message || 'Đang tải dữ liệu duyệt…')}</p></div>`;
      return;
    }
    if (bundle.partial) { renderPartial(); return; }
    if (!OcrReview.hasReview(bundle)) { renderEmptyCache(); return; }
    const cues = bundle.cues;
    queue = OcrReview.reviewQueue(cues);
    const reviewedCount = Object.values(decisions).filter(Boolean).length;
    const waitingCount = Math.max(queue.length - reviewedCount, 0);
    const currentIndex = position < queue.length ? queue[position] : -1;
    const currentCue = currentIndex >= 0 ? cues[currentIndex] : null;
    const total = queue.length;
    const summary = total > 0 ? `<div class="ocr-review-summary"><strong>${reviewedCount} / ${total} đề xuất đã quyết định</strong><span>· ${waitingCount} chưa quyết định</span><button type="button" class="ocr-link ocr-review-push" data-review-undo ${history.length ? '' : 'disabled'}>Hoàn tác</button></div>` : '';
    const cuePanel = currentCue && total > 0 ? (() => {
      const suggestion = currentCue.ocrReview.suggestion;
      const protectedCue = OcrReview.isProtected(currentCue);
      const images = evidenceImages(currentCue);
      const firstImage = images[0];
      const frameLabel = images.length ? `${images.length} frame` : 'Không có frame';
      const evidenceHtml = protectedCue
        ? `<div class="ocr-review-warning">Khóa bảo vệ: giữ nguyên; không trim hoặc xóa, kể cả duyệt nhóm.</div>`
        : `<div class="ocr-evidence">${firstImage
          ? `<button type="button" class="ocr-thumb" data-review-zoom data-file="${escapeHtml(firstImage.file)}" data-at="${firstImage.atMs}" aria-label="Phóng lớn frame nghiên cứu cue ${currentIndex}"><img data-evidence-img data-evidence-file="${escapeHtml(firstImage.file)}" alt="Frame nghiên cứu cue ${currentIndex}"><span class="ocr-zoom-icon">⤢</span></button>`
          : `<div class="ocr-missing">▧<br>Không có frame</div>`}
          <div class="ocr-detail"><strong>${firstImage ? `Frame nghiên cứu · ${frameLabel}` : 'Không có ảnh bằng chứng'}</strong>${escapeHtml(suggestion.reason || '')}${firstImage ? '<br><button type="button" class="ocr-link" data-review-zoom data-file="' + escapeHtml(firstImage.file) + '" data-at="' + firstImage.atMs + '">Phóng lớn ↗</button>' : ''}</div>
        </div>`;
      const decision = currentCue.ocrReview.decision;
      const actions = protectedCue
        ? `<button type="button" class="btn-primary" data-review-next>Tiếp theo</button>`
        : decision
          ? `<span class="ocr-count">Đã quyết định</span><button type="button" data-review-next>Tiếp theo</button>`
          : `<button type="button" class="btn-primary" data-review-accept>Chấp nhận</button><button type="button" data-review-keep>Giữ bản gốc</button><button type="button" data-review-skip>Để sau</button>`;
      return `<section class="ocr-cue-panel"><div class="ocr-cue-head"><strong>${protectedCue ? '🔒 Cue ngắn được bảo vệ' : `Đề xuất loại nhiễu · #${currentIndex}`}</strong><span class="ocr-time">${time(currentCue.startMs)} – ${time(currentCue.endMs)}</span></div>
        ${evidenceHtml}
        <div class="ocr-diff"><div class="ocr-line"><span class="ocr-label">Bản gốc</span><span>${originalDiff(currentCue)}</span></div><div class="ocr-line"><span class="ocr-label">${decision === 'accepted' ? 'Đã duyệt' : 'Đề xuất'}</span><span><span class="ocr-added">${escapeHtml(proposalText(currentCue))}</span>${protectedCue ? ' · giữ nguyên' : ''}</span></div></div>
        <div class="ocr-actions">${actions}<span class="ocr-count ocr-review-push">${position + 1} / ${total}</span></div></section>`;
    })() : '';
    const endNotice = total > 0 && position >= total
      ? `<div class="ocr-review-empty"><strong>Đã xem hết danh sách</strong><p>Cue để sau vẫn chưa quyết định và giữ nguyên khi xuất.</p></div><p><button type="button" class="btn-ghost" data-review-restart>Xem lại danh sách</button></p>`
      : '';
    panel.innerHTML = `<div class="ocr-review-breadcrumb"><button type="button" class="ocr-back" data-review-close>‹ &nbsp;Thư viện phụ đề</button></div>
      <div class="ocr-review-heading"><div><h2>Duyệt đề xuất OCR</h2><div class="ocr-review-title" title="${escapeHtml(bundle.title || fileName)}">${escapeHtml(bundle.title || fileName)}</div></div><span class="ocr-tag ocr-tag-blue">OCR · ${escapeHtml(bundle.targetLang || '')}</span></div>
      ${message ? `<p class="ocr-review-notice" role="status" aria-live="polite">${escapeHtml(message)}</p>` : ''}
      ${summary}
      ${cuePanel}
      ${endNotice}
      ${renderSigns()}
      <div class="ocr-review-footer"><div class="hint">${reviewedCount ? 'Xuất đủ cue; cue chưa duyệt giữ nguyên.' : 'Chưa quyết định: bản duyệt trùng bản gốc.'}</div><div class="ocr-review-footbuttons"><button type="button" data-review-export="original" ${busy ? 'disabled' : ''}>Xuất .srt gốc</button><button type="button" class="btn-primary" data-review-export="reviewed" ${busy ? 'disabled' : ''}>Xuất bản duyệt</button></div></div>`;
    const img = panel.querySelector('[data-evidence-img]');
    if (img?.dataset.evidenceFile) {
      evidenceUrl(img.dataset.evidenceFile).then((src) => {
        if (img.dataset.evidenceFile && img.getAttribute('src') !== src) img.src = src;
      }).catch(() => {
        img.closest('.ocr-thumb')?.replaceWith(Object.assign(document.createElement('div'), { className: 'ocr-missing', textContent: 'Không có frame' }));
      });
    }
  };

  const persistDecision = async (index, decision) => {
    const cue = bundle.cues[index];
    await invoke('set_ocr_review_decision', {
      fileName,
      cueIndex: index,
      expectedStartMs: cue.startMs,
      expectedOriginal: cue.original,
      decision,
    });
    cue.ocrReview.decision = decision;
  };

  const applyDecisionChanges = async (changes) => {
    for (const change of changes) {
      await persistDecision(change.index, change.decision);
    }
  };

  const advancePosition = () => {
    position = OcrReview.nextPending(position, queue, decisions);
  };

  const commitDecision = async (decision) => {
    if (busy || position >= queue.length) return;
    const cueIndex = queue[position];
    const snapshot = OcrReview.snapshotState(position, decisions, postponed);
    busy = true;
    message = 'Đang lưu quyết định…';
    render();
    try {
      await persistDecision(cueIndex, decision);
      history.push(snapshot);
      decisions = { ...decisions, [cueIndex]: decision };
      advancePosition();
      message = '';
    } catch (error) {
      message = `Lỗi lưu quyết định: ${error}`;
    }
    busy = false;
    render();
  };

  const commitNavigation = (kind) => {
    if (busy || position >= queue.length) return;
    const snapshot = OcrReview.snapshotState(position, decisions, postponed);
    history.push(snapshot);
    if (kind === 'skip') postponed.push(queue[position]);
    advancePosition();
    render();
  };

  const undoLast = async () => {
    if (busy || !history.length) return;
    const snapshot = history.pop();
    const changes = OcrReview.decisionChanges(decisions, snapshot.decisions);
    busy = true;
    message = 'Đang hoàn tác…';
    render();
    try {
      await applyDecisionChanges(changes);
      decisions = snapshot.decisions;
      postponed = snapshot.postponed;
      position = snapshot.position;
      message = '';
    } catch (error) {
      history.push(snapshot);
      message = `Lỗi hoàn tác: ${error}`;
    }
    busy = false;
    render();
  };

  const openZoom = async (button) => {
    const file = button.dataset.file;
    if (!file) return;
    const overlay = document.getElementById('ocrZoomOverlay');
    const image = document.getElementById('ocrZoomImage');
    const caption = document.getElementById('ocrZoomCaption');
    if (!overlay || !image) return;
    overlay.classList.remove('hidden');
    image.removeAttribute('src');
    if (caption) caption.textContent = 'Đang tải frame nghiên cứu…';
    try {
      const src = await evidenceUrl(file);
      image.src = src;
      const at = Number(button.dataset.at || 0);
      if (caption) caption.textContent = `Nguồn: ${escapeHtml(bundle.videoId)} · cue #${Number(button.dataset.index ?? -1)} · ${time(at)}. Evidence thật từ cache đang mở.`;
    } catch (error) {
      if (caption) caption.textContent = `Không tải được frame: ${error}`;
    }
  };

  const setDecision = async (index, decision) => persistDecision(index, decision);
  const apply = async (changes, record = true) => {
    busy = true;
    message = 'Đang lưu quyết định…';
    render();
    const completed = [];
    try {
      for (const change of changes) {
        const previous = bundle.cues[change.index].ocrReview.decision || null;
        await setDecision(change.index, change.decision);
        completed.push({ index: change.index, decision: previous });
      }
      message = `Đã lưu ${completed.length}/${changes.length} cue.`;
    } catch (error) {
      message = `Lỗi sau ${completed.length}/${changes.length} cue: ${error}. Hãy tải lại nếu cue đã thay đổi.`;
    }
    if (record && completed.length) history.push(completed);
    busy = false;
    render();
    return completed.length;
  };

  window.closeOcrReview = () => {
    closeOverlay();
    setActivityFocus(false);
    panel.classList.add('hidden');
    if (busy) return;
    fileName = null;
    bundle = null;
    queue = [];
    position = 0;
    decisions = {};
    postponed = [];
    history = [];
    evidenceCache.clear();
    message = '';
  };

  window.openOcrReview = async (name) => {
    if (busy) return;
    fileName = name;
    bundle = null;
    queue = [];
    position = 0;
    decisions = {};
    postponed = [];
    history = [];
    evidenceCache.clear();
    message = '';
    setActivityFocus(true);
    panel.classList.remove('hidden');
    render();
    panel.scrollIntoView({ behavior: 'smooth', block: 'start' });
    panel.querySelector('[data-review-close]')?.focus();
    try {
      const loaded = await invoke('get_ocr_review', { fileName: name });
      if (fileName !== name) return;
      bundle = loaded;
      queue = OcrReview.reviewQueue(loaded.cues || []);
      decisions = {};
      for (const index of queue) {
        const decision = loaded.cues[index]?.ocrReview?.decision;
        if (decision) decisions[index] = decision;
      }
      position = OcrReview.firstPending(queue, decisions);
    } catch (error) {
      if (fileName !== name) return;
      message = `Lỗi tải đề xuất: ${error}`;
    }
    render();
    panel.querySelector('[data-review-close]')?.focus();
  };

  panel.addEventListener('click', async (event) => {
    const button = event.target.closest('button');
    if (!button || busy) return;
    if (button.hasAttribute('data-review-close')) return window.closeOcrReview();
    if (button.hasAttribute('data-review-settings')) {
      window.closeOcrReview();
      switchTab('ai');
      document.getElementById('ocrSuggestionsInput')?.scrollIntoView({ block: 'center' });
      document.getElementById('ocrSuggestionsInput')?.focus();
      return;
    }
    if (button.dataset.reviewExport) {
      try {
        message = `Đã xuất: ${await invoke('export_subtitle_srt', { fileName, mode: button.dataset.reviewExport })}`;
      } catch (error) {
        message = `Lỗi xuất: ${error}`;
      }
      render();
      return;
    }
    if (button.hasAttribute('data-review-accept')) await commitDecision('accepted');
    else if (button.hasAttribute('data-review-keep')) await commitDecision('kept');
    else if (button.hasAttribute('data-review-skip')) commitNavigation('skip');
    else if (button.hasAttribute('data-review-next')) commitNavigation('next');
    else if (button.hasAttribute('data-review-undo')) await undoLast();
    else if (button.hasAttribute('data-review-restart')) {
      const firstPostponed = postponed[0];
      position = firstPostponed !== undefined ? Math.max(0, queue.indexOf(firstPostponed)) : 0;
      render();
    } else if (button.hasAttribute('data-review-zoom')) {
      button.dataset.index = String(position < queue.length ? queue[position] : '');
      await openZoom(button);
    }
    if (!panel.classList.contains('hidden')) panel.querySelector('[data-review-close]')?.focus();
  });

  document.addEventListener('click', (event) => {
    const close = event.target.closest('[data-review-zoom-close]');
    if (close) closeOverlay();
    else if (event.target === document.getElementById('ocrZoomOverlay')) closeOverlay();
  });

  document.addEventListener('keydown', (event) => {
    if (event.key === 'Escape') closeOverlay();
  });
}
