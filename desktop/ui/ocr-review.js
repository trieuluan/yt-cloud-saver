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
  return { safeTrim, matches, bulk, undoEntries, previousDecision };
})();

if (typeof module !== 'undefined') module.exports = OcrReview;

if (typeof document !== 'undefined') {
  const panel = document.getElementById('ocrReviewPanel');
  let fileName = null;
  let bundle = null;
  let filter = 'all';
  let history = [];
  let busy = false;
  let message = '';
  const labels = { trim: 'Cắt nhiễu', keep: 'Giữ', background: 'Chữ nền', sign: 'Sign', uncertain: 'Chưa chắc' };
  const decisionLabel = (decision) => decision === 'accepted' ? 'Đã chấp nhận' : decision === 'kept' ? 'Giữ nguyên' : 'Chưa quyết định / bỏ qua';
  const time = (ms) => {
    const seconds = Math.floor(ms / 1000);
    return `${String(Math.floor(seconds / 3600)).padStart(2, '0')}:${String(Math.floor(seconds / 60) % 60).padStart(2, '0')}:${String(seconds % 60).padStart(2, '0')}.${String(ms % 1000).padStart(3, '0')}`;
  };
  const result = (cue) => {
    const suggestion = cue.ocrReview.suggestion;
    if (suggestion.kind !== 'trim' || !suggestion.keep || !cue.original.includes(suggestion.keep)) return escapeHtml(suggestion.reason);
    const offset = cue.original.indexOf(suggestion.keep);
    return `<del>${escapeHtml(cue.original.slice(0, offset))}</del>${escapeHtml(suggestion.keep)}<del>${escapeHtml(cue.original.slice(offset + suggestion.keep.length))}</del>`;
  };
  const render = () => {
    if (!fileName) return;
    const cues = bundle?.cues || [];
    const rows = cues.map((cue, index) => ({ cue, index })).filter(({ cue }) => OcrReview.matches(cue, filter));
    const safe = OcrReview.bulk(cues);
    const disabled = busy || bundle?.partial;
    const state = !bundle ? (message ? 'Lỗi' : 'Đang tải') : bundle.partial ? 'Đang phân tích' : !cues.some((cue) => cue.ocrReview) ? 'Chưa có đề xuất' : cues.some((cue) => cue.ocrReview?.decision) ? 'Áp dụng một phần' : 'Có đề xuất';
    panel.innerHTML = `<div class="ocr-review-header"><div><h2>Thư viện phụ đề · Duyệt OCR</h2><p>${escapeHtml(bundle?.title || fileName)} · ${state}</p></div><button type="button" class="btn-ghost" data-review-close>Đóng</button></div>
      <p class="ocr-review-notice" role="status" aria-live="polite">${escapeHtml(message || 'Bản gốc và bản dịch không thay đổi. Xuất đã duyệt chỉ chứa thoại nguyên ngữ.')}</p>
      <div class="ocr-review-actions"><label>Lọc theo loại <select data-review-filter ${disabled ? 'disabled' : ''}><option value="all">Tất cả</option>${Object.entries(labels).map(([value, label]) => `<option value="${value}" ${filter === value ? 'selected' : ''}>${label}</option>`).join('')}</select></label>
      <button type="button" class="btn-secondary" data-review-bulk ${disabled || !safe.length ? 'disabled' : ''}>Chấp nhận nhóm an toàn (${safe.length})</button>
      <button type="button" class="btn-ghost" data-review-undo-last ${disabled || !history.length ? 'disabled' : ''}>Hoàn tác thao tác gần nhất</button></div>
      <div class="ocr-review-actions"><button type="button" class="btn-ghost" data-review-export="original" ${busy ? 'disabled' : ''}>Xuất gốc</button><button type="button" class="btn-ghost" data-review-export="reviewed" ${disabled ? 'disabled' : ''}>Xuất đã duyệt</button><button type="button" class="btn-ghost" data-review-export="signs" ${disabled ? 'disabled' : ''}>Xuất sign riêng</button></div>
      <div class="ocr-review-table-wrap"><table><caption>Đề xuất theo cue</caption><thead><tr><th scope="col">Thời gian</th><th scope="col">Nguyên văn</th><th scope="col">Kết quả / lý do giữ</th><th scope="col">Loại và bằng chứng</th><th scope="col">Quyết định</th></tr></thead><tbody>${rows.map(({ cue, index }) => {
        const suggestion = cue.ocrReview.suggestion;
        const canAccept = OcrReview.safeTrim(cue) || (!suggestion.locked && ['sign', 'background'].includes(suggestion.kind));
        const exact = suggestion.keep && cue.original.includes(suggestion.keep);
        return `<tr><td>${time(cue.startMs)} – ${time(cue.endMs)}</td><td>${escapeHtml(cue.original)}</td><td>${result(cue)}</td><td><strong>${escapeHtml(labels[suggestion.kind] || suggestion.kind)}</strong>${suggestion.locked ? ' · Khóa' : ''}<p>${escapeHtml(suggestion.reason)}<br>Lặp: ${Number(suggestion.stableFrames) || 0}/3 frame<br>Chuỗi con chính xác: ${suggestion.keep ? (exact ? 'Có' : 'Không') : 'Không có dữ liệu'}<br>Vị trí box: không lưu tọa độ<br>chưa có ảnh frame ở phiên bản này</p></td><td><strong>${decisionLabel(cue.ocrReview.decision)}</strong><div class="ocr-review-row-actions">${canAccept ? `<button type="button" data-review-decision="accepted" data-index="${index}" ${disabled ? 'disabled' : ''}>Chấp nhận</button>` : ''}<button type="button" data-review-decision="skip" data-index="${index}" ${disabled ? 'disabled' : ''}>Bỏ qua</button><button type="button" data-review-decision="kept" data-index="${index}" ${disabled ? 'disabled' : ''}>Giữ nguyên</button>${cue.ocrReview.decision || OcrReview.previousDecision(history, index) ? `<button type="button" data-review-undo="${index}" ${disabled ? 'disabled' : ''}>Hoàn tác cue</button>` : ''}</div></td></tr>`;
      }).join('')}</tbody></table>${rows.length ? '' : '<p>Không có cue phù hợp.</p>'}</div>
      <section aria-label="Sign riêng"><h3>Sign riêng</h3>${(bundle?.signs || []).map((sign) => `<p>${time(sign.startMs)} – ${time(sign.endMs)} · ${escapeHtml(sign.original)}</p>`).join('') || '<p>Không có sign đã lưu.</p>'}${cues.filter((cue) => cue.ocrReview?.suggestion.kind === 'sign').map((cue) => `<p>${time(cue.startMs)} · ${escapeHtml(cue.original)} · ${decisionLabel(cue.ocrReview.decision)}</p>`).join('')}</section>`;
  };
  const setDecision = async (index, decision) => {
    const cue = bundle.cues[index];
    await invoke('set_ocr_review_decision', { fileName, cueIndex: index, expectedStartMs: cue.startMs, expectedOriginal: cue.original, decision });
    cue.ocrReview.decision = decision;
  };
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
    panel.classList.add('hidden');
    if (busy) return;
    fileName = null; bundle = null; history = []; panel.classList.add('hidden');
  };
  window.openOcrReview = async (name) => {
    if (busy) return;
    fileName = name; bundle = null; history = []; filter = 'all'; message = '';
    panel.classList.remove('hidden'); render();
    try {
      const loaded = await invoke('get_ocr_review', { fileName: name });
      if (fileName !== name) return;
      bundle = loaded;
    } catch (error) {
      if (fileName !== name) return;
      message = `Lỗi tải đề xuất: ${error}`;
    }
    render();
    panel.scrollIntoView({ behavior: 'smooth', block: 'start' });
    panel.querySelector('[data-review-close]')?.focus();
  };
  panel.addEventListener('change', (event) => {
    if (event.target.matches('[data-review-filter]')) { filter = event.target.value; render(); panel.querySelector('[data-review-filter]')?.focus(); }
  });
  panel.addEventListener('click', async (event) => {
    const button = event.target.closest('button');
    if (!button || busy) return;
    if (button.hasAttribute('data-review-close')) return window.closeOcrReview();
    if (button.dataset.reviewExport) {
      try { message = `Đã xuất: ${await invoke('export_subtitle_srt', { fileName, mode: button.dataset.reviewExport })}`; }
      catch (error) { message = `Lỗi xuất: ${error}`; }
      render(); return;
    }
    if (button.dataset.reviewDecision) {
      await apply([{ index: Number(button.dataset.index), decision: button.dataset.reviewDecision === 'skip' ? null : button.dataset.reviewDecision }]);
    } else if (button.dataset.reviewUndo !== undefined) {
      const index = Number(button.dataset.reviewUndo);
      await apply([{ index, decision: OcrReview.previousDecision(history, index)?.decision ?? null }]);
    } else if (button.hasAttribute('data-review-bulk')) {
      const safe = OcrReview.bulk(bundle.cues);
      const list = safe.map(({ cue }) => `${time(cue.startMs)}: ${cue.original} → ${cue.ocrReview.suggestion.keep}`).join('\n');
      if (safe.length && window.confirm(`Chấp nhận ${safe.length} cue an toàn?\n\n${list}`)) await apply(safe.map(({ index }) => ({ index, decision: 'accepted' })));
    } else if (button.hasAttribute('data-review-undo-last')) {
      const last = history.pop();
      if (last) {
        const reversed = OcrReview.undoEntries(last);
        const count = await apply(reversed, false);
        if (count < reversed.length) history.push(OcrReview.undoEntries(reversed.slice(count)));
        render();
      }
    }
    if (!panel.classList.contains('hidden')) panel.querySelector('[data-review-filter]')?.focus();
  });
}
