const assert = require('node:assert/strict');
const { safeTrim, matches, bulk, undoEntries, previousDecision } = require('./ocr-review.js');

const cue = { original: '背景这是对话内容噪声', ocrReview: { suggestion: { kind: 'trim', keep: '这是对话内容', stableFrames: 2, locked: false } } };
assert.equal(safeTrim(cue), true);
assert.equal(safeTrim({ ...cue, original: '不同内容' }), false);
assert.equal(safeTrim({ ...cue, ocrReview: { suggestion: { ...cue.ocrReview.suggestion, stableFrames: 1 } } }), false);
assert.equal(safeTrim({ ...cue, ocrReview: { suggestion: { ...cue.ocrReview.suggestion, locked: true } } }), false);
assert.equal(safeTrim({ ...cue, ocrReview: { suggestion: { ...cue.ocrReview.suggestion, keep: '这是' } } }), false);
assert.equal(matches(cue, 'trim'), true);
assert.equal(matches(cue, 'sign'), false);
assert.deepEqual(bulk([cue, { ...cue, ocrReview: { ...cue.ocrReview, decision: 'kept' } }]).map((entry) => entry.index), [0]);
assert.deepEqual(undoEntries([{ index: 1, decision: null }, { index: 2, decision: 'kept' }]), [{ index: 2, decision: 'kept' }, { index: 1, decision: null }]);
assert.equal(previousDecision([[{ index: 1, decision: null }], [{ index: 1, decision: 'kept' }]], 1).decision, 'kept');
console.log('OCR review helper tests passed');
