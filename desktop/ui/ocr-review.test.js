const assert = require('node:assert/strict');
const OcrReview = require('./ocr-review.js');

const cue = { original: '背景这是对话内容噪声', ocrReview: { suggestion: { kind: 'trim', keep: '这是对话内容', stableFrames: 2, locked: false } } };
assert.equal(OcrReview.safeTrim(cue), true);
assert.deepEqual(OcrReview.originalParts(cue), ['背景', '这是对话内容', '噪声']);
assert.deepEqual(OcrReview.originalParts({ original: '原文', ocrReview: { suggestion: { kind: 'keep' } } }), ['', '原文', '']);
assert.equal(OcrReview.safeTrim({ ...cue, ocrReview: { suggestion: { ...cue.ocrReview.suggestion, stableFrames: 1 } } }), false);
assert.equal(OcrReview.safeTrim({ ...cue, ocrReview: { suggestion: { ...cue.ocrReview.suggestion, locked: true } } }), false);
assert.equal(OcrReview.safeTrim({ ...cue, ocrReview: { suggestion: { ...cue.ocrReview.suggestion, keep: '这是' } } }), false);
assert.deepEqual(OcrReview.bulk([cue, { ...cue, ocrReview: { ...cue.ocrReview, decision: 'kept' } }]).map((entry) => entry.index), [0]);

const sign = { original: '屏幕文字', ocrReview: { suggestion: { kind: 'sign', locked: false, keep: null } } };
const protectedCue = { original: '去', ocrReview: { suggestion: { kind: 'keep', locked: true, keep: null } } };
const uncertainCue = { original: '不确定的字幕', ocrReview: { suggestion: { kind: 'uncertain', locked: false, keep: null } } };
const cues = [cue, sign, protectedCue, uncertainCue];
assert.deepEqual(OcrReview.reviewQueue(cues), [0]);
const uncertainWithProposal = { original: '不确定的字幕', ocrReview: { suggestion: { kind: 'uncertain', locked: false, keep: '不确定的字幕改' } } };
assert.deepEqual(OcrReview.reviewQueue([uncertainCue, uncertainWithProposal]), [1]);
assert.equal(OcrReview.canApply(cue), true);
assert.equal(OcrReview.canApply({ original: '完整', ocrReview: { suggestion: { kind: 'trim', keep: '完整' } } }), false);
assert.equal(OcrReview.canApply({ original: '完整 ', ocrReview: { suggestion: { kind: 'trim', keep: ' 完整' } } }), false);
assert.equal(OcrReview.signCues(cues)[0].index, 1);
assert.equal(OcrReview.isProtected(protectedCue), true);
assert.equal(OcrReview.isProtected(cue), false);
assert.deepEqual(OcrReview.evidenceStats({ images: [{ file: 'a' }, { file: 'b' }], referencedImages: 2, availableImages: 0 }), { availableImages: 0, referencedImages: 2, images: [] });
assert.deepEqual(OcrReview.evidenceStats({ images: [{ file: 'a' }, { file: 'b' }], referencedImages: 2, availableImages: 1 }), { availableImages: 1, referencedImages: 2, images: [{ file: 'a' }] });
assert.deepEqual(OcrReview.evidenceStats({ images: [{ file: 'a' }, { file: 'b' }] }), { availableImages: 2, referencedImages: 2, images: [{ file: 'a' }, { file: 'b' }] });

const queue = [0, 2];
const decisions = { 0: 'accepted' };
assert.equal(OcrReview.firstPending(queue, decisions), 1);
assert.equal(OcrReview.nextPending(0, queue, decisions), 1);
assert.equal(OcrReview.nextPending(1, queue, decisions), 2);
const snapshot = OcrReview.snapshotState(1, decisions, [0]);
assert.equal(snapshot.position, 1);
assert.deepEqual(snapshot.decisions, decisions);
assert.deepEqual(snapshot.postponed, [0]);
assert.deepEqual(OcrReview.decisionChanges({ 0: 'accepted' }, { 0: null, 2: 'kept' }), [{ index: 0, decision: null }, { index: 2, decision: 'kept' }]);

assert.equal(OcrReview.isOcrSource('hardsub-ocr'), true);
assert.equal(OcrReview.isOcrSource('whisper'), false);
assert.equal(OcrReview.hasReview({ cues }), true);
assert.equal(OcrReview.hasReview({ cues: [{ original: 'x' }] }), false);
const job = { videoId: 'abc' };
const caches = [
  { videoId: 'abc', source: 'hardsub-ocr' },
  { videoId: 'abc', source: 'whisper' },
  { videoId: 'xyz', source: 'hardsub-ocr' },
];
assert.deepEqual(OcrReview.jobCaches(job, caches).map((cache) => cache.source), ['hardsub-ocr']);

const bundle = { cues: [{ ...cue, startMs: 0, endMs: 1000 }, { ...sign, startMs: 0, endMs: 1000 }], signs: [{ original: sign.original, startMs: 0, endMs: 1000 }] };
assert.deepEqual(OcrReview.items({ cues }, 'ocr').map(OcrReview.key), ['ocr:0']);
const signItems = OcrReview.items(bundle, 'sign');
assert.deepEqual(signItems.map(OcrReview.key), ['sign:0', 'proposal:1']);
const saved = { 'sign:0': 'deferred', 'proposal:1': 'accepted' };
assert.deepEqual(OcrReview.counts(signItems, saved), { pending: 0, accepted: 1, kept: 0, deferred: 1 });
assert.equal(OcrReview.filtered(signItems, saved, 'deferred')[0].source, 'sign');
assert.equal(OcrReview.jumpIndex('2', 2), 1);
for (const invalid of ['0', '3', '1.5', '-1', '1x', '']) assert.equal(OcrReview.jumpIndex(invalid, 2), -1);
assert.equal(OcrReview.status({ source: 'ocr', index: 0, cue: bundle.cues[0] }, { 'ocr:0': 'deferred' }), 'deferred');

async function interactionCheck() {
  const vm = require('node:vm');
  const fs = require('node:fs');
  const listeners = {};
  const classList = { add() {}, remove() {}, toggle() {}, contains: () => true };
  const node = { classList, focus() {}, setAttribute() {}, removeAttribute() {}, firstChild: { textContent: '' }, querySelector: () => node, querySelectorAll: () => [], scrollHeight: 10, clientHeight: 10, dataset: {} };
  const panel = { ...node, innerHTML: '', addEventListener: (name, handler) => { listeners[name] = handler; } };
  const document = { activeElement: node, getElementById: (id) => id === 'ocrReviewPanel' ? panel : node, querySelector: () => node, addEventListener() {} };
  const fixture = {
    title: 'Fixture',
    videoId: 'fixture',
    cues: [
      { ...cue, startMs: 0, endMs: 1000, translated: 'cũ' },
      { original: '前面山路太骨了', translated: 'cứng lắm', startMs: 2000, endMs: 4000, ocrReview: { suggestion: { kind: 'uncertain', locked: false, keep: '前面山路太滑了' } } },
    ],
    signs: [],
  };
  let committed = null;
  const invoke = async (command, args) => {
    if (command === 'get_queue_snapshot') return { bundle: structuredClone(fixture), decisions: [], token: 'fixture-token', unresolved: 0 };
    if (command === 'commit_ocr_review_changes') {
      assert.equal(args.expectedToken, 'fixture-token');
      committed = args.changes;
      return { token: 'new-token', backupPath: '/tmp/fixture.json.bak', srtPath: '/tmp/fixture.srt', cueCount: 1 };
    }
  };
  const window = {};
  vm.runInNewContext(fs.readFileSync(require.resolve('./ocr-review.js'), 'utf8'), { window, document, invoke, escapeHtml: (value) => String(value), console });
  await window.openOcrReview('fixture.json');
  assert.match(panel.innerHTML, /Duyệt &amp; Sửa Sub/);
  assert.match(panel.innerHTML, /Thay tất cả đề xuất/);

  const click = (dataset, attributes = []) => listeners.click({
    target: {
      matches: () => false,
      closest: () => ({
        dataset,
        hasAttribute: (name) => attributes.includes(name),
      }),
    },
  });

  // Open detail (State 2) for item 0 and stage delete (noise)
  await click({ openItem: 'ocr:0' });
  assert.match(panel.innerHTML, /Xoá cue khỏi file sub/);
  await click({ stage: 'delete' });

  // Advances to item 1 (State 2 mismatch); open manual edit (State 4) and save bilingual
  assert.match(panel.innerHTML, /Đề xuất sửa theo frame/);
  await click({}, ['data-edit']);
  assert.match(panel.innerHTML, /Đang sửa trực tiếp cue #002/);
  listeners.submit({
    target: {
      matches: (selector) => selector === '[data-edit-form]',
      elements: { text: { value: '前面山路太滑了' }, translated: { value: 'trơn lắm' } },
    },
    preventDefault() {},
  });

  // Advances to State 5 (Before/After preview)
  assert.match(panel.innerHTML, /Xem trước kết quả/);
  assert.match(panel.innerHTML, /2 → 1 cue/);
  await click({}, ['data-commit-save']);
  assert.equal(committed.length, 2);
  assert.equal(committed[0].action, 'delete');
  assert.equal(committed[1].action, 'manual');
  assert.equal(committed[1].translated, 'trơn lắm');
}
interactionCheck().catch((error) => { console.error(error); process.exitCode = 1; });
