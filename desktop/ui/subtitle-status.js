'use strict';

const SubtitleStatus = (() => {
  function statusView(status = {}) {
    const coverage = Math.max(0, Math.min(100, Number(status.coverage_pct) || 0));
    const complete = status.complete === true;
    const running = status.job_running === true;
    const failed = Number(status.failed_count) > 0;
    const starting = status.job_running == null && status.complete == null;
    const label = starting ? 'Đang chuẩn bị phụ đề…' : complete ? 'Phụ đề đầy đủ' : running ? 'Đang dịch phần này…' : failed ? `${Number(status.failed_count)} đoạn lỗi` : 'Tạm dừng';
    return { coverage, label, canExport: complete, showRetry: !complete && !running && failed, showResume: !starting && !complete && !running && !failed, ariaText: `${label} · Coverage ${coverage}%` };
  }
  function render(root, status) {
    const view = statusView(status);
    root.querySelector('.chip').className = `chip ${status.complete ? 'ok' : status.job_running ? 'busy' : view.showRetry ? 'err' : 'idle'}`;
    const progress = root.querySelector('[role="progressbar"]');
    progress.setAttribute('aria-valuenow', String(view.coverage));
    root.querySelector('.seg').style.width = `${view.coverage}%`;
    root.querySelector('.lbl').textContent = view.label;
    root.querySelector('.meta').textContent = `Coverage ${view.coverage}%`;
    root.querySelector('[data-sub-retry]').hidden = !view.showRetry;
    root.querySelector('[data-sub-resume]').hidden = !view.showResume;
    return view;
  }
  function canExport(status) {
    if (!status) return true;
    if (status.complete === false || status.partial === true) return false;
    if (status.complete === true) return true;
    if (Number(status.schemaVersion) >= 2) return status.partial === false && Array.isArray(status.cues) && status.cues.every(c => c.userEdited || c.state === 'final' || c.state === 'passthrough');
    return true;
  }
  return { statusView, render, canExport };
})();
if (typeof module !== 'undefined') module.exports = SubtitleStatus;
