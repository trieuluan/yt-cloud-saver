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
assert.deepEqual(OcrReview.reviewQueue(cues), [0, 3]);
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
assert.deepEqual(OcrReview.items({ cues }, 'ocr').map(OcrReview.key), ['ocr:0', 'ocr:3']);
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
  const fixture = { title: 'Fixture', videoId: 'fixture', cues: [{ ...cue, startMs: 0, endMs: 1000 }], signs: [] };
  let records = [], fail = false;
  const invoke = async (command, args) => {
    if (command === 'get_queue_snapshot') return { bundle: structuredClone(fixture), decisions: structuredClone(records), token: 'fixture-token', unresolved: 1 };
    assert.equal(args.expectedToken, 'fixture-token');
    if (fail) throw new Error('fixture write failed');
    if (command === 'set_queue_decision') { records = args.item.decision ? [args.item] : []; return 'fixture-token'; }
    if (command === 'set_ocr_review_decision') { fixture.cues[args.cueIndex].ocrReview.decision = args.decision; return 'fixture-token'; }
  };
  const window = {};
  vm.runInNewContext(fs.readFileSync(require.resolve('./ocr-review.js'), 'utf8'), { window, document, invoke, escapeHtml: (value) => String(value), console });
  await window.openOcrReview('fixture.json');
  assert.match(panel.innerHTML, /role="status">Có quyết định cũ chưa đối chiếu\. Vui lòng duyệt lại\./);
  const click = (dataset, attributes = []) => listeners.click({ target: { matches: () => false, closest: () => ({ dataset, hasAttribute: (name) => attributes.includes(name) }) } });
  fail = true;
  await click({ decision: 'accepted' });
  assert.match(panel.innerHTML, /Không lưu được quyết định/);
  assert.equal(fixture.cues[0].ocrReview.decision, undefined);
  fail = false;
  await click({ decision: 'deferred' });
  assert.match(panel.innerHTML, /Có quyết định cũ chưa đối chiếu/);
  assert.equal(records[0].decision, 'deferred');
  await window.openOcrReview('fixture.json');
  await click({ filter: 'deferred' });
  assert.match(panel.innerHTML, /Để sau/);
  await click({ decision: 'accepted' });
  assert.equal(fixture.cues[0].ocrReview.decision, 'accepted');
  await click({}, ['data-undo']);
  assert.equal(fixture.cues[0].ocrReview.decision, null);
  assert.match(panel.innerHTML, /Để sau/);
}
interactionCheck().catch((error) => { console.error(error); process.exitCode = 1; });
