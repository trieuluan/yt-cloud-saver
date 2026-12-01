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
  const problemLabel = (cue) => isDuplicate(cue) ? 'Cue trùng lặp' : cue.ocrReview?.suggestion.kind === 'trim' ? 'Nhiễu' : 'Chữ sai so với frame';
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
  return { duplicateLabels, isDuplicate, hanCount, safeTrim, differs, canApply, actionable, problemLabel, evidenceStats, matches, bulk, undoEntries, previousDecision, isOcrSource, jobCaches, hasReview, reviewQueue, signCues, originalParts, isProtected, nextPending, firstPending, snapshotState, decisionChanges, items, key, status, counts, filtered, jumpIndex };
})();

if (typeof module !== 'undefined') module.exports = OcrReview;

if (typeof document !== 'undefined') {
  const panel = document.getElementById('ocrReviewPanel');
  let fileName, bundle, mode, filter, current, saved, history, busy, message, opener, zoomTrigger, drawer, token, unresolved, editing;
  const evidenceCache = new Map();
  const labels = { pending: 'Chưa quyết định', accepted: 'Nhận', kept: 'Từ chối', deferred: 'Để sau' };
  const time = (ms) => { const value = Math.max(0, Number(ms) || 0); const seconds = Math.floor(value / 1000); return `${String(Math.floor(seconds / 3600)).padStart(2, '0')}:${String(Math.floor(seconds / 60) % 60).padStart(2, '0')}:${String(seconds % 60).padStart(2, '0')}.${String(value % 1000).padStart(3, '0')}`; };
  const list = () => OcrReview.items(bundle, mode);
  const state = (item) => OcrReview.status(item, saved);
  const queue = () => OcrReview.filtered(list(), saved, filter);
  const itemKey = OcrReview.key;
  const findCurrent = () => queue().find((item) => itemKey(item) === current) || queue()[0];
  const evidenceUrl = (file) => {
    if (!evidenceCache.has(file)) evidenceCache.set(file, invoke('get_ocr_evidence_image', { fileName, videoId: bundle.videoId, evidenceFile: file }).catch((error) => { evidenceCache.delete(file); throw error; }));
    return evidenceCache.get(file);
  };
  const closeZoom = () => {
    const overlay = document.getElementById('ocrZoomOverlay');
    if (overlay.classList.contains('hidden')) return false;
    overlay.classList.add('hidden');
    document.getElementById('ocrZoomImage').removeAttribute('src');
    if (zoomTrigger?.isConnected) zoomTrigger.focus();
    zoomTrigger = null;
    return true;
  };
  const focusActivity = (open) => {
    const view = document.getElementById('viewActivity');
    view.classList.toggle('ocr-review-open', open);
    for (const selector of ['#quickSaveForm', '.sync-bar', '.filter-bar', '#jobsList']) view.querySelector(selector)?.classList.toggle('hidden', open);
    document.querySelector('.tabs')?.classList.toggle('hidden', open);
  };
  const evidence = (item) => {
    const metadata = item.cue.ocrReview?.suggestion?.evidence;
    const stats = OcrReview.evidenceStats(metadata);
    if (!stats.referencedImages && !stats.availableImages) return `<div class="ocr-evidence"><div class="ocr-missing">Không có ảnh<br>bằng chứng</div><div class="ocr-detail">Không có ảnh cho mục này; chữ gốc vẫn được giữ.</div></div>`;
    if (!stats.availableImages) return `<div class="ocr-evidence"><div class="ocr-missing">metadata có ${stats.referencedImages} frame nhưng file không còn</div><div class="ocr-detail">availableImages 0 · referencedImages ${stats.referencedImages}</div></div>`;
    const image = stats.images[0];
    return `<div class="ocr-evidence"><button type="button" class="ocr-thumb" data-zoom="${escapeHtml(image.file)}" data-at="${Number(image.atMs) || 0}" aria-label="Phóng lớn ảnh bằng chứng"><img data-evidence="${escapeHtml(image.file)}" alt="Ảnh bằng chứng OCR"><span class="ocr-zoom-icon">⤢</span></button><div class="ocr-detail"><strong>Ảnh bằng chứng OCR</strong><br>availableImages ${stats.availableImages} · referencedImages ${stats.referencedImages}<br>${escapeHtml(item.cue.ocrReview.suggestion.reason || '')}<br><button type="button" class="ocr-link" data-zoom="${escapeHtml(image.file)}" data-at="${Number(image.atMs) || 0}">Phóng lớn ↗</button></div></div>`;
  };
  const editForm = (item) => `<section class="ocr-cue-panel"><form class="ocr-edit-form" data-edit-form><label for="ocr-edit-text"><strong>Sửa tay · ${escapeHtml(OcrReview.problemLabel(item.cue))}</strong></label><textarea id="ocr-edit-text" name="text" rows="3">${escapeHtml(item.cue.original)}</textarea><div><button type="submit">Lưu & dịch lại</button><button type="button" data-edit-cancel>Huỷ</button></div></form></section>`;
  const cueHtml = (item, allIndex, total) => {
    const cue = item.cue;
    const decision = state(item);
    const parts = item.source === 'ocr' ? OcrReview.originalParts(cue) : ['', cue.original, ''];
    const original = `${parts[0] ? `<del>${escapeHtml(parts[0])}</del>` : ''}${escapeHtml(parts[1])}${parts[2] ? `<del>${escapeHtml(parts[2])}</del>` : ''}`;
    const suggestion = cue.ocrReview?.suggestion;
    const prevCue = item.source === 'ocr' && OcrReview.isDuplicate(cue) ? bundle.cues[item.index - 1] : null;
    return `<section class="ocr-cue-panel"><div class="ocr-cue-head"><strong>${mode === 'sign' ? 'Sign' : 'OCR'} · #${allIndex + 1}/${total}</strong><span class="rq-status">${cue.ocrReview?.decision in OcrReview.duplicateLabels ? OcrReview.duplicateLabels[cue.ocrReview.decision] : mode === 'ocr' ? OcrReview.problemLabel(cue) : labels[decision]}</span><span class="ocr-time">${time(cue.startMs)} – ${time(cue.endMs)}</span></div>${evidence(item)}<div class="ocr-diff"><div class="rq-text"><b>${mode === 'sign' ? 'CHỮ TRÊN MÀN HÌNH' : 'CHỮ GỐC'} · bản gốc không đổi</b><div>${original}</div></div>${prevCue ? `<div class="rq-text"><b>CUE TRƯỚC · ${time(prevCue.startMs)} – ${time(prevCue.endMs)}</b><div>${escapeHtml(prevCue.original)}</div></div>` : ''}${mode === 'ocr' && OcrReview.differs(cue) ? `<div class="rq-text"><b>ĐỀ XUẤT OCR</b><div>${escapeHtml(suggestion.keep)}</div></div>` : ''}${mode === 'ocr' ? `<div class="rq-reason">${escapeHtml(suggestion?.reason || 'Giữ bản gốc nếu không chắc chắn.')}</div>` : ''}</div></section>`;
  };
  const render = () => {
    if (!fileName) return;
    if (!bundle) { panel.innerHTML = `<div class="ocr-review-empty" role="status">${escapeHtml(message || 'Đang tải dữ liệu…')}</div><button type="button" data-close>Thư viện phụ đề</button>`; return; }
    const all = list(), visible = queue(), item = findCurrent(), tally = OcrReview.counts(all, saved), done = tally.pending + tally.deferred === 0 && all.length > 0;
    if (item) current = itemKey(item);
    const allIndex = item ? all.findIndex((entry) => itemKey(entry) === current) : -1;
    const filteredIndex = item ? visible.findIndex((entry) => itemKey(entry) === current) : -1;
    const decided = tally.accepted + tally.kept;
    const locked = item?.source === 'ocr' && !OcrReview.safeTrim(item.cue);
    const actionable = !bundle.partial && item && (state(item) === 'pending' || state(item) === 'deferred');
    const body = bundle.partial ? '<div class="ocr-review-empty">Cache đang được tạo; chưa thể duyệt.</div>' : item ? (editing === itemKey(item) ? editForm(item) : cueHtml(item, allIndex, all.length)) : `<div class="rq-empty"><strong>${done ? `Đã duyệt xong toàn bộ ${all.length} mục` : all.length ? `Không có mục nào trong bộ lọc “${labels[filter]}”` : 'Không có mục để duyệt'}</strong><p>${done ? `${tally.accepted} Nhận · ${tally.kept} Từ chối. Bản gốc không đổi.` : all.length ? `Còn ${tally.pending + tally.deferred} mục chưa quyết định.` : 'Cache cũ có thể không chứa đề xuất.'}</p>${done ? '<button type="button" data-close>Quay lại Thư viện phụ đề</button>' : `<button type="button" data-filter="pending">Về Chưa quyết định (${tally.pending})</button>`} ${all.length ? '<button type="button" data-drawer>Mở danh sách đầy đủ</button>' : ''}</div>`;
    panel.innerHTML = `<div class="rq-header"><button type="button" class="ocr-back" data-close>‹ &nbsp;Thư viện phụ đề</button><div class="rq-heading"><div><h2>${mode === 'sign' ? 'Sign' : 'Đề xuất OCR'}</h2><div class="rq-title">${escapeHtml(bundle.title || fileName)}</div></div><div class="rq-position"><strong>${item ? filteredIndex + 1 : 0}/${visible.length}</strong><small>${item ? `Mục #${allIndex + 1}/${all.length} toàn bộ` : `${all.length} mục toàn bộ`}</small></div></div><div class="rq-progress"><span style="width:${all.length ? decided / all.length * 100 : 0}%"></span></div><div class="rq-summary"><span>${decided}/${all.length} đã quyết định · ${all.length - decided} còn lại</span><button type="button" data-drawer>Danh sách đầy đủ · ${all.length} mục</button></div><div class="rq-mode"><button type="button" data-mode="ocr" aria-pressed="${mode === 'ocr'}">OCR · ${OcrReview.items(bundle, 'ocr').length}</button><button type="button" data-mode="sign" aria-pressed="${mode === 'sign'}">Sign · ${OcrReview.items(bundle, 'sign').length}</button></div><div class="rq-filters">${Object.keys(labels).map((name) => `<button type="button" data-filter="${name}" aria-pressed="${filter === name}">${labels[name]} <span>${tally[name]}</span></button>`).join('')}<form data-jump-form><label class="sr-only" for="rq-jump">Đi tới mục toàn bộ</label><input id="rq-jump" name="jump" inputmode="numeric" placeholder="#" aria-label="Số mục toàn bộ"><button type="submit" aria-label="Đi tới mục">→</button></form></div></div>${message ? `<div class="ocr-review-notice" role="status">${escapeHtml(message)}</div>` : ''}<div class="rq-view" tabindex="0" aria-label="Nội dung mục duyệt">${body}</div><div class="rq-scroll-hint" aria-hidden="true">⌄ Cuộn để xem thêm</div><footer class="rq-footer"><div class="rq-actions"><button type="button" data-prev aria-label="Mục trước" ${!item || filteredIndex <= 0 || busy ? 'disabled title="Không có mục trước"' : ''}>‹</button><div class="rq-main-actions">${actionable && item.source === 'ocr' && OcrReview.isDuplicate(item.cue) ? `${Object.entries(OcrReview.duplicateLabels).map(([value, text]) => `<button type="button" data-decision="${value}" ${busy ? 'disabled' : ''}>${text}</button>`).join('')}<button type="button" data-decision="deferred" ${busy || state(item) === 'deferred' ? 'disabled title="Đã để sau"' : ''}>Bỏ qua</button>` : actionable ? `${mode === 'sign' || (item.source === 'ocr' && OcrReview.canApply(item.cue)) ? `<button type="button" class="rq-accept" data-decision="accepted" ${busy || locked ? 'disabled title="Đề xuất không đủ điều kiện an toàn"' : ''}>✓ ${mode === 'sign' ? 'Duyệt là Sign' : 'Thay theo đề xuất'}</button>` : ''}<button type="button" class="rq-reject" data-decision="kept" ${busy ? 'disabled' : ''}>× ${mode === 'sign' ? 'Không phải Sign' : 'Giữ gốc'}</button>${mode === 'ocr' ? `<button type="button" data-edit ${busy || OcrReview.isProtected(item.cue) ? 'disabled title="Mục bị khoá"' : ''}>✎ Sửa tay</button>` : ''}<button type="button" data-decision="deferred" ${busy || state(item) === 'deferred' ? 'disabled title="Đã để sau"' : ''}>Để sau</button>` : ''}</div><button type="button" data-next aria-label="Mục sau" ${!item || filteredIndex >= visible.length - 1 || busy ? 'disabled title="Không có mục sau"' : ''}>›</button></div><div class="rq-footnote">Bản gốc không đổi · quyết định xong tự sang mục sau.<button type="button" data-undo ${busy || !history.length ? 'disabled title="Không có thao tác để hoàn tác"' : ''}>↶ Hoàn tác</button></div></footer>${drawer ? `<div class="rq-shade" data-drawer-close></div><aside class="rq-drawer" role="dialog" aria-modal="true" aria-label="Danh sách đầy đủ"><div><strong>Danh sách đầy đủ</strong><button type="button" data-drawer-close aria-label="Đóng danh sách">×</button></div><p>${all.length} mục · ${decided} đã quyết định · ${all.length - decided} còn lại</p><div class="rq-drawer-list">${all.map((entry, index) => `<button type="button" data-select="${index}" ${itemKey(entry) === current ? 'aria-current="step"' : ''}><b>${String(index + 1).padStart(2, '0')}</b><span>${time(entry.cue.startMs)}<small>${escapeHtml(entry.cue.original)}</small></span><em>${labels[state(entry)]}</em></button>`).join('')}</div></aside>` : ''}`;
    if (unresolved) panel.innerHTML = `<div class="ocr-review-notice" role="status">Có quyết định cũ chưa đối chiếu. Vui lòng duyệt lại.</div>` + panel.innerHTML;
    panel.querySelector('.rq-title')?.setAttribute('tabindex', '0');
    if (mode === 'sign') panel.querySelector('.rq-footnote').firstChild.textContent = 'Quyết định Sign không thay đổi cách xuất hiện tại. ';
    if (busy) for (const control of panel.querySelectorAll('button, input')) { control.disabled = true; control.title = 'Đang lưu quyết định'; }
    const image = panel.querySelector('[data-evidence]');
    if (image) evidenceUrl(image.dataset.evidence).then((url) => { if (image.isConnected) image.src = url; }).catch(() => { if (image.isConnected) image.closest('.ocr-thumb').replaceWith(Object.assign(document.createElement('div'), { className: 'ocr-missing', textContent: 'Không tải được ảnh' })); });
    const content = panel.querySelector('.rq-view');
    panel.querySelector('.rq-scroll-hint').hidden = content.scrollHeight <= content.clientHeight;
  };
  const apply = async (item, text) => {
    const oldPosition = queue().findIndex((entry) => itemKey(entry) === itemKey(item));
    const snapshotCue = { original: item.cue.original, translated: item.cue.translated, ocrReview: JSON.parse(JSON.stringify(item.cue.ocrReview)) };
    busy = true; message = 'Đang dịch lại…'; render();
    try {
      token = await invoke('apply_ocr_text', { fileName, cueIndex: item.index, expectedStartMs: item.cue.startMs, expectedOriginal: item.cue.original, expectedToken: token, text });
      history.push({ kind: 'apply', item, snapshotCue, text, startMs: item.cue.startMs });
      const snapshot = await invoke('get_queue_snapshot', { fileName });
      bundle = snapshot.bundle; token = snapshot.token; saved = {};
      for (const record of snapshot.decisions) saved[`${record.source}:${record.index}`] = record.decision;
      const next = queue();
      current = next[Math.min(oldPosition, next.length - 1)] ? itemKey(next[Math.min(oldPosition, next.length - 1)]) : null;
      editing = null; message = '';
    } catch (error) { message = `Không áp dụng được: ${error}`; }
    busy = false; render();
    panel.querySelector('[data-decision], [data-edit], [data-filter]')?.focus();
  };
  const persist = async (item, decision) => {
    if (item.source === 'ocr' && decision !== 'deferred') {
      token = await invoke('set_ocr_review_decision', { fileName, cueIndex: item.index, expectedStartMs: item.cue.startMs, expectedOriginal: item.cue.original, expectedToken: token, decision: decision || null });
      item.cue.ocrReview.decision = decision || null;
    } else {
      const record = { source: item.source, index: item.index, startMs: item.cue.startMs, endMs: item.cue.endMs, original: item.cue.original, decision: decision || '' };
      token = await invoke('set_queue_decision', { fileName, item: record, expectedToken: token });
      if (decision) saved[itemKey(item)] = decision; else delete saved[itemKey(item)];
    }
  };
  const decide = async (item, decision) => {
    if (item.source === 'ocr' && decision === 'accepted') return apply(item, item.cue.ocrReview.suggestion.keep);
    const previous = state(item), previousRaw = item.source === 'ocr' ? item.cue.ocrReview.decision || null : null, before = queue(), oldPosition = before.findIndex((entry) => itemKey(entry) === itemKey(item));
    busy = true; message = 'Đang lưu…'; render();
    try {
      await persist(item, decision);
      history.push({ item, previous, previousRaw, decision });
      const next = queue();
      current = next[Math.min(oldPosition, next.length - 1)] ? itemKey(next[Math.min(oldPosition, next.length - 1)]) : null;
      message = '';
    } catch (error) { message = `Không lưu được quyết định: ${error}`; }
    busy = false; render();
    panel.querySelector('[data-decision], [data-undo], [data-filter]')?.focus();
  };
  const undo = async () => {
    const entry = history[history.length - 1]; if (!entry) return;
    busy = true; message = 'Đang hoàn tác…'; render();
    try {
      if (entry.kind === 'apply') {
        token = await invoke('restore_applied_cue', { fileName, cueIndex: entry.item.index, expectedStartMs: entry.startMs, expectedCurrent: entry.text, expectedToken: token, original: entry.snapshotCue.original, translated: entry.snapshotCue.translated, ocrReview: entry.snapshotCue.ocrReview });
        const snapshot = await invoke('get_queue_snapshot', { fileName });
        bundle = snapshot.bundle; token = snapshot.token; saved = {};
        for (const record of snapshot.decisions) saved[`${record.source}:${record.index}`] = record.decision;
        history.pop(); mode = 'ocr'; filter = 'pending'; current = `ocr:${entry.item.index}`; message = ''; busy = false; render(); return;
      }
      if (entry.item.source === 'ocr' && entry.decision !== 'deferred') await persist(entry.item, entry.previousRaw);
      else await persist(entry.item, entry.previous === 'pending' ? null : entry.previous);
      history.pop(); mode = entry.item.source === 'ocr' ? 'ocr' : 'sign'; filter = entry.previous; current = itemKey(entry.item); message = '';
    } catch (error) { message = `Không hoàn tác được: ${error}`; }
    busy = false; render(); panel.querySelector('[data-undo], [data-filter]')?.focus();
  };
  window.closeOcrReview = () => { if (busy) return; closeZoom(); focusActivity(false); panel.classList.add('hidden'); fileName = null; bundle = null; evidenceCache.clear(); opener?.focus(); };
  window.openOcrReview = async (name) => {
    if (busy) return;
    opener = document.activeElement; fileName = name; bundle = null; mode = 'ocr'; filter = 'pending'; current = null; saved = {}; history = []; busy = false; drawer = false; editing = null; message = ''; unresolved = 0; evidenceCache.clear();
    focusActivity(true); panel.classList.remove('hidden'); render();
    try {
      const { bundle: loaded, decisions: records, token: loadedToken, unresolved: unresolvedCount } = await invoke('get_queue_snapshot', { fileName: name });
      if (fileName !== name) return;
      bundle = loaded; token = loadedToken; unresolved = unresolvedCount; for (const record of records) saved[`${record.source}:${record.index}`] = record.decision;
      if (!OcrReview.items(bundle, 'ocr').length && OcrReview.items(bundle, 'sign').length) mode = 'sign';
    } catch (error) { if (fileName !== name) return; message = `Lỗi tải dữ liệu: ${error}`; }
    render(); panel.querySelector('[data-close]')?.focus();
  };
  panel.addEventListener('submit', (event) => {
    if (event.target.matches('[data-edit-form]')) {
      event.preventDefault(); const item = findCurrent(), text = event.target.elements.text.value.trim();
      if (!item || !text || text === item.cue.original) { message = 'Nội dung trống hoặc không đổi.'; render(); panel.querySelector('#ocr-edit-text')?.focus(); return; }
      return apply(item, text);
    }
    if (!event.target.matches('[data-jump-form]')) return;
    event.preventDefault(); const all = list(), index = OcrReview.jumpIndex(event.target.elements.jump.value, all.length);
    if (index < 0) { message = `Nhập số từ 1 đến ${all.length}.`; render(); panel.querySelector('#rq-jump')?.focus(); return; }
    filter = state(all[index]); current = itemKey(all[index]); message = ''; render(); panel.querySelector('#rq-jump')?.focus();
  });
  panel.addEventListener('keydown', (event) => {
    if (event.key === 'Enter' && (event.metaKey || event.ctrlKey) && event.target.form?.matches('[data-edit-form]')) {
      event.preventDefault();
      event.target.form.requestSubmit();
    }
    if (event.key === 'Enter' && event.target.id === 'rq-jump') {
      event.preventDefault();
      event.target.form.requestSubmit();
    }
  });
  panel.addEventListener('scroll', (event) => {
    if (!event.target.classList.contains('rq-view')) return;
    const content = event.target;
    panel.querySelector('.rq-scroll-hint').hidden = content.scrollHeight - content.scrollTop <= content.clientHeight + 2;
  }, true);
  panel.addEventListener('click', async (event) => {
    const button = event.target.closest('button');
    if (event.target.matches('[data-drawer-close]') && !button) { drawer = false; render(); panel.querySelector('[data-drawer]')?.focus(); return; }
    if (!button || busy) return;
    if (button.hasAttribute('data-close')) return window.closeOcrReview();
    if (!bundle) return;
    if (button.dataset.mode) { mode = button.dataset.mode; filter = 'pending'; current = null; message = ''; render(); panel.querySelector(`[data-mode="${mode}"]`)?.focus(); return; }
    if (button.dataset.filter) { filter = button.dataset.filter; current = null; message = ''; render(); panel.querySelector(`[data-filter="${filter}"]`)?.focus(); return; }
    if (button.hasAttribute('data-drawer')) { drawer = true; render(); panel.querySelector('[data-drawer-close]')?.focus(); return; }
    if (button.hasAttribute('data-drawer-close')) { drawer = false; render(); panel.querySelector('[data-drawer]')?.focus(); return; }
    if (button.dataset.select !== undefined) { const chosen = list()[Number(button.dataset.select)]; if (chosen) { filter = state(chosen); current = itemKey(chosen); } drawer = false; render(); panel.querySelector('[data-drawer]')?.focus(); return; }
    if (button.hasAttribute('data-undo')) return undo();
    const item = findCurrent();
    if (button.hasAttribute('data-edit') && item) { editing = itemKey(item); message = ''; render(); panel.querySelector('#ocr-edit-text')?.focus(); return; }
    if (button.hasAttribute('data-edit-cancel')) { editing = null; render(); panel.querySelector('[data-edit]')?.focus(); return; }
    if (button.dataset.decision && item) return decide(item, button.dataset.decision);
    if (button.hasAttribute('data-prev') || button.hasAttribute('data-next')) { const visible = queue(), index = visible.findIndex((entry) => itemKey(entry) === current), next = visible[index + (button.hasAttribute('data-prev') ? -1 : 1)]; if (next) current = itemKey(next); render(); panel.querySelector(button.hasAttribute('data-prev') ? '[data-prev]:not(:disabled)' : '[data-next]:not(:disabled)')?.focus(); return; }
    if (button.dataset.zoom) {
      zoomTrigger = button; const overlay = document.getElementById('ocrZoomOverlay'), image = document.getElementById('ocrZoomImage'), caption = document.getElementById('ocrZoomCaption');
      overlay.classList.remove('hidden'); image.removeAttribute('src'); caption.textContent = 'Đang tải ảnh bằng chứng…'; overlay.querySelector('[data-review-zoom-close]')?.focus();
      try { image.src = await evidenceUrl(button.dataset.zoom); caption.textContent = `Frame OCR · ${time(Number(button.dataset.at))}`; } catch (error) { caption.textContent = `Không tải được ảnh: ${error}`; }
    }
  });
  document.addEventListener('click', (event) => { if (event.target.closest('[data-review-zoom-close]') || event.target.id === 'ocrZoomOverlay') closeZoom(); });
  document.addEventListener('keydown', (event) => {
    if (event.key === 'Escape') { if (closeZoom()) return; if (drawer) { drawer = false; render(); panel.querySelector('[data-drawer]')?.focus(); } }
    if (event.key !== 'Tab') return;
    const overlay = document.getElementById('ocrZoomOverlay');
    const dialog = !overlay.classList.contains('hidden') ? overlay : drawer ? panel.querySelector('.rq-drawer') : null;
    if (!dialog) return;
    const targets = [...dialog.querySelectorAll('button:not(:disabled), input:not(:disabled), [tabindex="0"]')];
    if (!targets.length) return;
    if (event.shiftKey && document.activeElement === targets[0]) { event.preventDefault(); targets[targets.length - 1].focus(); }
    else if (!event.shiftKey && document.activeElement === targets[targets.length - 1]) { event.preventDefault(); targets[0].focus(); }
  });
}
