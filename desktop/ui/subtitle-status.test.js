'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { statusView, render, canExport } = require('./subtitle-status.js');

test('export yêu cầu hoàn tất với v2, giữ tương thích cũ', () => {
  assert.equal(canExport({complete:true}), true);
  assert.equal(canExport({complete:false}), false);
  assert.equal(canExport(null), true);
  assert.equal(canExport({schemaVersion:2, partial:true}), false);
  assert.equal(canExport({schemaVersion:2, partial:false, cues:[{state:'final'}, {state:'passthrough'}]}), true);
  assert.equal(canExport({schemaVersion:2, partial:false, cues:[{state:'pending'}]}), false);
  assert.equal(canExport({schemaVersion:2, partial:false, cues:[{state:'failed'}]}), false);
});

test('render năm trạng thái phụ đề', () => {
  const nodes = Object.fromEntries(['[role="progressbar"]', '.chip', '.seg', '.lbl', '.meta', '[data-sub-retry]', '[data-sub-resume]'].map(k => [k, { style: {}, setAttribute(key, value) { this[key] = value; } }]));
  const root = { querySelector: key => nodes[key] };
  for (const [status, label, retry, resume, pct] of [
    [{}, 'Đang chuẩn bị phụ đề…', false, false, 0],
    [{ complete: false, job_running: true, coverage_pct: 6 }, 'Đang dịch phần này…', false, false, 6],
    [{ complete: false, job_running: false, failed_count: 2, coverage_pct: 92 }, '2 đoạn lỗi', true, false, 92],
    [{ complete: false, job_running: false, coverage_pct: 30 }, 'Tạm dừng', false, true, 30],
    [{ complete: true, coverage_pct: 100 }, 'Phụ đề đầy đủ', false, false, 100],
  ]) {
    const view = render(root, status);
    assert.equal(view.label, label);
    assert.equal(nodes['.lbl'].textContent, label);
    assert.equal(nodes['[role="progressbar"]']['aria-valuenow'], String(pct));
    assert.equal(nodes['.seg'].style.width, `${pct}%`);
    assert.equal(nodes['[data-sub-retry]'].hidden, !retry);
    assert.equal(nodes['[data-sub-resume]'].hidden, !resume);
    assert.equal(statusView(status).canExport, status.complete === true);
  }
});
