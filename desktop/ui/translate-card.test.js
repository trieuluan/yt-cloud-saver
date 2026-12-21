const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const SubtitleSource = require('./subtitle-source.js');
const source = fs.readFileSync(require.resolve('./app.js'), 'utf8');
const card = source.slice(source.indexOf('function renderTranslateCard('), source.indexOf('\nfunction positionDropdownMenu('));
const context = { SubtitleSource, SubtitleStatus: require('./subtitle-status.js'), TranslateQueue: { statusKey: (j) => ({ downloading: 'running' }[j.status] || j.status) }, retryPending: new Set(), retryErrors: new Map(), escapeHtml: (s) => String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]) };
vm.createContext(context);
vm.runInContext(card, context);
const job = { id: 'x', title: 'test', status: 'downloading', phase: 'process', phases: [{id:'prepare',status:'done'},{id:'process',status:'active'},{id:'complete',status:'pending'}], tracks: [{id:'ocr',processedMs:490000,totalMs:900000},{id:'translate',processedMs:320000,totalMs:900000}], providers:{ocr:'Apple Vision',translate:'Gemini'}, configSnapshot:{ocrSuggestions:false} };
test('track, retry, cancellation and noise', () => {
  let html = context.renderTranslateCard(job);
  assert.match(html, /OCR 8:10 \/ 15:00 · Dịch 5:20 \/ 15:00/);
  assert.match(html, /Apple Vision · Gemini/);
  assert.match(html, /sub-source-pill tone-ocr is-inline/);
  assert.match(html, />Video OCR</);
  job.tracks[1].state = 'error'; job.tracks[1].error = { message: '<unsafe>' }; job.status = 'error';
  html = context.renderTranslateCard(job);
  assert.match(html, /data-track="translate"/); assert.match(html, /&lt;unsafe&gt;/);
  job.status = 'cancelled'; html = context.renderTranslateCard(job);
  assert.match(html, /Đã dừng · OCR 8:10/); assert.doesNotMatch(html, /data-track=/);
  job.status = 'downloading'; job.stageCode = 'analyzing_noise';
  assert.doesNotMatch(context.renderTranslateCard(job), /Đang phân tích nhiễu/);
  job.configSnapshot.ocrSuggestions = true;
  assert.match(context.renderTranslateCard(job), /Đang phân tích nhiễu/);
  job.tracks = [{id:'whisper',processedMs:320000,totalMs:null}];
  html = context.renderTranslateCard(job); assert.match(html, /Whisper 5:20/); assert.doesNotMatch(html, /aria-valuenow/);
  // Clamp translate <= ocr only when ocr source exists; dynamic phase labels
  const clamped = { ...job, status: 'downloading', steps: ['download_video', 'ocr', 'translate', 'write_sub'], tracks: [{ id: 'ocr', processedMs: 200000, totalMs: 900000 }, { id: 'translate', processedMs: 500000, totalMs: 900000 }] };
  html = context.renderTranslateCard(clamped);
  assert.match(html, /OCR 3:20 \/ 15:00 · Dịch 3:20 \/ 15:00/);
  assert.match(html, /Ghi sub/);
  // Done and cancelled tones
  assert.match(context.renderTranslateCard({ ...clamped, status: 'done' }), /translate-card done/);
  assert.match(context.renderTranslateCard({ ...clamped, status: 'cancelled' }), /translate-card cancelled/);
});

test('delete button appears only on failed or cancelled translate cards', () => {
  Object.assign(context.TranslateQueue, { statusMeta: () => ({}), langPair: () => ({}), progressInfo: () => ({}), parseStep: () => null, relativeTime: () => '', translateStageText: () => '', queuePosition: () => 1, retryReason: () => '' });
  context.TQ_ICONS = {};
  for (const detailed of [false, true]) {
    for (const status of ['error', 'cancelled', 'running', 'queued']) {
      const fixture = { id: 'job"1', title: 'test', status, ...(detailed ? { phases: [], tracks: [] } : {}) };
      const html = context.renderTranslateCard(fixture);
      // The job id is escaped once in the rendered attribute.
      const expected = /<button class="btn-ghost btn-xs" data-delete="job&quot;1">Xoá<\/button>/;
      if (status === 'error' || status === 'cancelled') assert.match(html, expected);
      else assert.doesNotMatch(html, expected);
    }
  }
});

test('completed job export respects subtitle completeness', () => {
  Object.assign(context.TranslateQueue, { statusMeta: () => ({}), langPair: () => ({}), progressInfo: () => ({}), parseStep: () => null, relativeTime: () => '', translateStageText: () => '' });
  context.TQ_ICONS = {};
  const job = { id: 'done', status: 'done', videoId: 'v' };
  for (const complete of [true, false]) {
    const html = context.renderTranslateCard(job, [{ videoId: 'v', fileName: 'v.json', complete }]);
    const button = html.match(/<button[^>]*data-export-sub[^>]*>/)[0];
    if (complete) assert.doesNotMatch(button, /disabled/);
    else assert.match(button, /disabled aria-disabled="true" title="Chờ dịch xong"/);
  }
});
