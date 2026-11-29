const assert = require('node:assert/strict');
const OcrReview = require('./ocr-review.js');

const cue = { original: '背景这是对话内容噪声', ocrReview: { suggestion: { kind: 'trim', keep: '这是对话内容', stableFrames: 2, locked: false } } };
assert.equal(OcrReview.safeTrim(cue), true);
assert.equal(OcrReview.safeTrim({ ...cue, ocrReview: { suggestion: { ...cue.ocrReview.suggestion, stableFrames: 1 } } }), false);
assert.equal(OcrReview.safeTrim({ ...cue, ocrReview: { suggestion: { ...cue.ocrReview.suggestion, locked: true } } }), false);
assert.equal(OcrReview.safeTrim({ ...cue, ocrReview: { suggestion: { ...cue.ocrReview.suggestion, keep: '这是' } } }), false);
assert.deepEqual(OcrReview.bulk([cue, { ...cue, ocrReview: { ...cue.ocrReview, decision: 'kept' } }]).map((entry) => entry.index), [0]);

const sign = { original: '屏幕文字', ocrReview: { suggestion: { kind: 'sign', locked: false, keep: null } } };
const protectedCue = { original: '去', ocrReview: { suggestion: { kind: 'keep', locked: true, keep: null } } };
const cues = [cue, sign, protectedCue];
assert.deepEqual(OcrReview.reviewQueue(cues), [0, 2]);
assert.equal(OcrReview.signCues(cues)[0].index, 1);
assert.equal(OcrReview.isProtected(protectedCue), true);
assert.equal(OcrReview.isProtected(cue), false);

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
