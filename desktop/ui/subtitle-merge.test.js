const { test } = require('node:test');
const assert = require('node:assert/strict');
const { applyBundle } = require('./subtitle-merge.js');

test('rejects stale or unversioned snapshots after a versioned snapshot', () => {
  const current = { rev: 3, cues: [{ id: 'a', original: 'a' }] };
  assert.equal(applyBundle(current, { rev: 3, cues: [] }), current);
  assert.equal(applyBundle(current, { rev: 2, cues: [] }), current);
  assert.equal(applyBundle(current, { cues: [] }), current);
});

test('applies newer snapshot and preserves unchanged cue identity', () => {
  const cue = { id: 'a', original: 'a' };
  const current = { rev: 1, cues: [cue, { id: 'b', translated: '' }] };
  const next = { rev: 2, partial: true, cues: [{ ...cue }, { id: 'b', translated: 'B' }] };
  const result = applyBundle(current, next);
  assert.equal(result.cues[0], cue);
  assert.equal(result.cues[1].translated, 'B');
  assert.equal(current.cues[1].translated, '');
});

test('retains cues absent from an incremental versioned update', () => {
  const current = { rev: 1, cues: [{ id: 'a', startMs: 10 }, { id: 'b', startMs: 20 }] };
  const result = applyBundle(current, { rev: 2, cues: [{ id: 'b', startMs: 20, translated: 'B' }] });
  assert.deepEqual(result.cues.map(cue => cue.id), ['a', 'b']);
});

test('does not retain cues after source fingerprint changes', () => {
  const current = { rev: 1, sourceFp: 'old', cues: [{ id: 'a' }] };
  const next = { rev: 2, sourceFp: 'new', cues: [{ id: 'b' }] };
  assert.equal(applyBundle(current, next), next);
});

test('ignores invalid snapshots and accepts initial legacy snapshot', () => {
  assert.equal(applyBundle(null, {}), null);
  const snapshot = { cues: [{ original: 'a' }] };
  assert.equal(applyBundle(null, snapshot), snapshot);
});
