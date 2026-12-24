const test = require('node:test');
const assert = require('node:assert/strict');
const { Client, framesMatch, framesStill, validCurve, expandChromaticMask, pruneFarInk, inkCount } = require('./sign-blend.js');

const sample = () => new Uint8ClampedArray(48 * 27 * 4);
const bitmap = (width = 10, height = 10) => ({ width, height, close() { this.closed = true; } });

test('far specks are removed while nearby diacritics remain', () => {
  const main = { area: 20, cw: 8, ch: 10, minX: 10, maxX: 17, minY: 10, maxY: 19, pixels: [0] };
  const near = { area: 2, cw: 2, ch: 1, minX: 12, maxX: 13, minY: 5, maxY: 5, pixels: [1] };
  const far = { area: 2, cw: 2, ch: 1, minX: 50, maxX: 51, minY: 50, maxY: 50, pixels: [2] };
  const mask = new Uint8Array([1, 1, 1]);
  assert.equal(pruneFarInk([main, near, far], mask), 2);
  assert.deepEqual([...mask], [1, 1, 0]);
});

test('waiting threshold is stricter and foreground disappearance is measurable', () => {
  const first = sample(), changed = sample(); changed.fill(5);
  assert.equal(framesStill(first, changed), false);
  assert.equal(framesMatch(first, changed), true);
  const white = sample(); white.fill(255);
  assert.ok(inkCount(white, { fgHex: '#fff', bgHex: '#000' }) > 0);
  assert.equal(inkCount(first, { fgHex: '#fff', bgHex: '#000' }), 0);
});

test('faint ink five pixels from a stroke is masked, gray is not', () => {
  const width = 12, height = 3, count = width * height;
  const mask = new Uint8Array(count), clean = new Uint8Array(count), data = new Uint8Array(count * 4);
  const background = new Uint8Array(count).fill(200);
  data.fill(200); clean[1] = 1;
  data[6 * 4] = 206; data[6 * 4 + 1] = 198; data[6 * 4 + 2] = 198;
  expandChromaticMask(mask, clean, width, height, data, background, background, background, 2, -1, -1, Math.sqrt(6));
  assert.equal(mask[6], 1);
  assert.equal(mask[width + 6], 0);
});

test('curve limit scales with text span', () => {
  for (const scale of [0.5, 1, 2]) {
    assert.equal(validCurve(19.36 * scale, 120 * scale), true);
    assert.equal(validCurve(25 * scale, 120 * scale), false);
  }
});

test('scene comparison rejects changed scenes and accepts compression noise', () => {
  const first = sample(), noise = sample(), cut = sample();
  noise.fill(3); cut.fill(80);
  assert.equal(framesMatch(first, noise), true);
  assert.equal(framesMatch(first, cut), false);
  assert.equal(framesMatch(first, new Uint8Array(4)), false);
});

test('cache limits entries and bytes, closes evictions and mismatches', () => {
  const client = new Client();
  const entries = Array.from({ length: 13 }, () => bitmap());
  entries.forEach((patch, index) => client.put(index, sample(), { patch }));
  assert.equal(client.cache.size, 12);
  assert.equal(entries[0].closed, true);
  assert.equal(client.get(1, new Uint8ClampedArray(48 * 27 * 4).fill(80)), null);
  assert.equal(client.get(1, sample()).patch, entries[1]);
  const huge = bitmap(4000, 4000);
  assert.equal(client.put('huge', sample(), { patch: huge }), false);
  assert.equal(huge.closed, true);
  client.destroy();
  assert.ok(entries.every((entry) => entry.closed));
});

test('worker replies by id and discards stale results', async () => {
  const worker = { postMessage(message) { this.last = message; }, terminate() { this.terminated = true; } };
  const client = new Client(() => worker);
  const promise = client.request(bitmap(), {});
  const patch = bitmap();
  worker.onmessage({ data: { id: 999, useNew: true, patch } });
  assert.equal(patch.closed, true);
  const accepted = bitmap();
  worker.onmessage({ data: { id: worker.last.id, useNew: true, patch: accepted, patchRect: {} } });
  assert.equal((await promise).patch, accepted);
  const pending = client.request(bitmap(), {});
  worker.onerror();
  assert.equal(await pending, null);
  assert.equal(worker.terminated, true);
  accepted.close();
  client.destroy();
});

test('worker timeout terminates work and closes a late patch', async () => {
  const originalTimeout = global.setTimeout;
  const originalClear = global.clearTimeout;
  let timeout;
  global.setTimeout = (callback, delay) => { assert.equal(delay, 3000); timeout = callback; return 1; };
  global.clearTimeout = () => {};
  try {
    const worker = { postMessage(message) { this.id = message.id; }, terminate() { this.terminated = true; } };
    const client = new Client(() => worker);
    const pending = client.request(bitmap(), {});
    timeout();
    assert.equal(await pending, null);
    assert.equal(worker.terminated, true);
    const patch = bitmap();
    worker.onmessage({ data: { id: worker.id, useNew: true, patch } });
    assert.equal(patch.closed, true);
  } finally { global.setTimeout = originalTimeout; global.clearTimeout = originalClear; }
});

test('tiny projection tail stays one line while substantial second lines remain', () => {
  const { mergeTailBands } = require('./sign-blend.js');
  const points = (first, second) => [...Array(first).fill(10), ...Array(second).fill(42)];
  const tail = [[2, 39], [41, 44]];
  mergeTailBands(tail, points(2922, 73), 2, 44);
  assert.deepEqual(tail, [[2, 44]]);
  const lines = [[2, 39], [41, 44]];
  mergeTailBands(lines, points(100, 16), 2, 44);
  assert.deepEqual(lines, [[2, 39], [41, 44]]);
});
