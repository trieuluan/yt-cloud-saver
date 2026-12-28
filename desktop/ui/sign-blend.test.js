const test = require('node:test');
const assert = require('node:assert/strict');
const { Client, framesMatch, framesStill, validCurve, expandChromaticMask, pruneFarInk, inkCount } = require('./sign-blend.js');

const sample = () => new Uint8ClampedArray(48 * 27 * 4);
const bitmap = (width = 10, height = 10) => ({ width, height, close() { this.closed = true; } });

test('pixel rules remain separate from attached text and expose frame coordinates', () => {
  const { detectRules } = require('./sign-blend.js');
  const width = 60, height = 40, pixels = new Uint8Array(width * height);
  for (let x = 4; x < 55; x++) pixels[12 * width + x] = 1;
  for (let y = 3; y < 35; y++) pixels[y * width + 40] = 1;
  for (let y = 12; y < 20; y++) for (let x = 15; x < 19; x++) pixels[y * width + x] = 1;
  const result = detectRules(pixels, width, height, 100, 200);
  assert.deepEqual(result.regions, [
    { left: 104, top: 212, width: 51, height: 1 },
    { left: 140, top: 203, width: 1, height: 32 },
  ]);
  assert.equal(result.mask[12 * width + 16], 1);
  assert.equal(result.mask[13 * width + 16], 0);
  assert.equal(result.mask[20 * width + 40], 1);
  assert.deepEqual(detectRules(new Uint8Array(width * height), width, height).regions, []);
});

test('erase quality rejects remaining ink, broken boundaries and absent strokes', () => {
  const { measureErase, eraseAccepts } = require('./sign-blend.js');
  const width = 10, height = 10, mask = new Uint8Array(width * height), pixels = new Uint8ClampedArray(width * height * 4);
  for (let row = 3; row < 7; row++) for (let col = 3; col < 7; col++) mask[row * width + col] = 1;
  const fg = { r: 255, g: 255, b: 255 }, bg = { r: 0, g: 0, b: 0 };
  const clean = measureErase(pixels, mask, width, height, fg, bg);
  assert.equal(eraseAccepts(clean, 16, 100), true);
  assert.equal(eraseAccepts(clean, 0, 100), false);
  pixels.fill(255, (3 * width + 2) * 4, (3 * width + 2) * 4 + 3);
  assert.ok(measureErase(pixels, mask, width, height, fg, bg).inkRatio > 0);
  const decoration = new Uint8Array(width * height);
  decoration[3 * width + 2] = 1;
  assert.equal(measureErase(pixels, mask, width, height, fg, bg, decoration).inkRatio, 0);
  pixels.fill(0, (3 * width + 2) * 4, (3 * width + 2) * 4 + 3);
  for (let index = 0; index < mask.length; index++) if (mask[index]) pixels.fill(255, index * 4, index * 4 + 3);
  const damaged = measureErase(pixels, mask, width, height, fg, bg);
  assert.equal(eraseAccepts(damaged, 16, 100), false);
  assert.ok(damaged.inkRatio > clean.inkRatio && damaged.boundaryMean > clean.boundaryMean);
});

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

test('vertical layout keeps words, source columns and forbidden regions separate', () => {
  const { layoutVerticalSigns } = require('./sign-blend.js');
  const role = { xPct: 12.36, yPct: 25.36, wPct: 4, hPct: 20.2, translated: 'Tiểu thư giới hắc đạo' };
  const name = { xPct: 16.67, yPct: 32.27, wPct: 6.67, hPct: 36.7, translated: 'Tô Hồng Tụ', fontStyle: 'serif' };
  const measure = (text, size) => [...text].length * size * 0.52;
  const layouts = layoutVerticalSigns([role, name], 720, 406, [], measure);
  assert.equal(layouts.length, 2);
  assert.deepEqual(layouts.map((entry) => entry.lines.join(' ')), [role.translated, name.translated]);
  assert.deepEqual(layouts[0].lines, ['Tiểu thư', 'giới', 'hắc đạo']);
  assert.deepEqual(layouts[1].lines, ['Tô', 'Hồng', 'Tụ']);
  assert.ok(layouts[0].bounds.left + layouts[0].bounds.width <= layouts[1].source.left);
  assert.match(layouts[1].fontFamily, /Noto Serif/);
  assert.ok(layouts[0].bounds.left + layouts[0].bounds.width <= layouts[1].bounds.left);
  assert.ok(layouts[1].fontSize > layouts[0].fontSize);
  const blockedFallback = layoutVerticalSigns([role], 720, 406, [{ left: 0, top: 0, width: 720, height: 406 }], measure);
  assert.equal(blockedFallback.length, 1);
  assert.equal(blockedFallback[0].fallback, true);
  assert.equal(blockedFallback[0].lines.join(' '), role.translated);
  assert.equal(layoutVerticalSigns([{ ...role, hPct: 2 }], 720, 406, [], measure).length, 0);
});

test('vertical placement stays centered without obstacles and opens away from either side', () => {
  const { layoutVerticalSigns } = require('./sign-blend.js');
  const cue = { xPct: 40, yPct: 10, wPct: 5, hPct: 60, translated: 'Tiểu thư giới hắc đạo' };
  const measure = (text, size) => [...text].length * size * 0.52;
  const place = (forbidden) => layoutVerticalSigns([cue], 720, 406, forbidden, measure)[0];
  const centered = place([]);
  assert.ok(centered);
  assert.ok(Math.abs(centered.bounds.left + centered.bounds.width / 2 - (centered.source.left + centered.source.width / 2)) < 0.01);
  for (const obstacle of [
    { left: 0, top: 0, width: 288, height: 406 },
    { left: 324, top: 0, width: 396, height: 406 },
  ]) {
    const layout = place([obstacle]);
    assert.ok(layout);
    assert.ok(layout.bounds.left >= obstacle.left + obstacle.width || layout.bounds.left + layout.bounds.width <= obstacle.left);
  }
});

test('vertical wrapping preserves Vietnamese combining marks', () => {
  const { layoutVerticalSigns } = require('./sign-blend.js');
  const text = 'ồ ễ ặ ự Ấ';
  const [layout] = layoutVerticalSigns([{ xPct: 40, yPct: 10, wPct: 8, hPct: 70, translated: text }], 720, 406, [], (value, size) => [...value].length * size * 0.5);
  assert.equal(layout.lines.join(' '), text);
});

test('vertical erase padding does not enter a neighboring source column', () => {
  const { verticalEraseCue } = require('./sign-blend.js');
  const role = { xPct: 12, yPct: 25, wPct: 4, hPct: 20 };
  const name = { xPct: 16.2, yPct: 30, wPct: 7, hPct: 37 };
  const first = verticalEraseCue(role, [role, name]);
  const second = verticalEraseCue(name, [role, name]);
  assert.ok(first.xPct + first.wPct <= name.xPct);
  assert.ok(second.xPct >= role.xPct + role.wPct);
  assert.equal(first.eraseOnly, true);
});

test('vertical layout respects edges and keeps untranslated neighboring source visible', () => {
  const { layoutVerticalSigns } = require('./sign-blend.js');
  const measure = (text, size) => [...text].length * size * 0.5;
  const name = { xPct: 16.7, yPct: 30, wPct: 7, hPct: 37, translated: 'Tô Hồng Tụ' };
  const forbidden = [{ left: 80, top: 90, width: 40, height: 120 }];
  for (const [width, height] of [[720, 406], [406, 720]]) {
    const layouts = layoutVerticalSigns([name], width, height, forbidden, measure);
    for (const entry of layouts) {
      assert.ok(entry.bounds.left >= 0 && entry.bounds.left + entry.bounds.width <= width);
      for (const strip of entry.clearStrips) {
        assert.ok(strip.left + strip.width <= forbidden[0].left || strip.left >= forbidden[0].left + forbidden[0].width || strip.top + strip.height <= forbidden[0].top || strip.top >= forbidden[0].top + forbidden[0].height);
      }
    }
  }
  assert.deepEqual(layoutVerticalSigns([{ ...name, translated: '' }], 720, 406, [], measure), []);
  const tightFallback = layoutVerticalSigns([{ ...name, xPct: 0, wPct: 1, translated: 'Unbreakableword' }], 720, 406, [{ left: 8, top: 0, width: 712, height: 406 }], measure);
  assert.equal(tightFallback.length, 1);
  assert.equal(tightFallback[0].fallback, true);
  assert.equal(tightFallback[0].lines.join(' '), 'Unbreakableword');
});

test('vertical layout places role flush against a dividing rule between real columns', () => {
  const { layoutVerticalSigns } = require('./sign-blend.js');
  const role = { xPct: 12.361111, yPct: 25.36946, wPct: 4.0, hPct: 20.197046, translated: 'Tiểu thư giới hắc đạo' };
  const name = { xPct: 16.666668, yPct: 32.26601, wPct: 6.666668, hPct: 36.69951, translated: 'Tô Hồng Tụ' };
  const stageW = 564, stageH = 317, sx = stageW / 640, sy = stageH / 360, gap = stageW * 4 / 1280;
  const rule = { left: 101 * sx - gap, top: 91 * sy - gap, width: 2 * sx + 2 * gap, height: 108 * sy + 2 * gap };
  const measure = (text, size) => [...text].length * size * 0.52;
  const layouts = layoutVerticalSigns([role, name], stageW, stageH, [rule], measure);
  assert.equal(layouts.length, 2);
  assert.ok(!layouts[0].fallback && !layouts[1].fallback);
  assert.deepEqual(layouts[0].lines, ['Tiểu thư', 'giới', 'hắc đạo']);
  assert.deepEqual(layouts[1].lines, ['Tô', 'Hồng', 'Tụ']);
  assert.ok(layouts[0].bounds.left >= 0);
  assert.ok(layouts[0].bounds.left + layouts[0].bounds.width <= rule.left);
  assert.ok(layouts[1].bounds.left >= rule.left + rule.width);
});

test('detectRules ignores thick character strokes while keeping thin rules', () => {
  const { detectRules } = require('./sign-blend.js');
  const width = 60, height = 40, pixels = new Uint8Array(width * height);
  // Thick 8px horizontal stroke (e.g. calligraphy bar) — must NOT be treated as a rule
  for (let y = 10; y < 18; y++) for (let x = 5; x < 45; x++) pixels[y * width + x] = 1;
  // Thin 2px vertical rule — MUST be detected
  for (let y = 4; y < 34; y++) { pixels[y * width + 52] = 1; pixels[y * width + 53] = 1; }
  const result = detectRules(pixels, width, height);
  assert.equal(result.regions.length, 1);
  assert.equal(result.regions[0].left, 52);
  assert.equal(result.regions[0].width, 2);
  assert.equal(result.mask[12 * width + 20], 0);
});

test('non-eraseOnly horizontal cues skip detectRules and vertical-only filters', () => {
  const { runNewAlgorithm } = require('./sign-blend.js');
  const prevCanvas = globalThis.OffscreenCanvas, prevImageData = globalThis.ImageData;
  const makeCtx = (w, h, data) => ({
    font: '',
    drawImage() {},
    scale() {},
    translate() {},
    clearRect() {},
    fillText() {},
    putImageData() {},
    measureText: (t) => ({ width: String(t).length * 7, actualBoundingBoxAscent: 8, actualBoundingBoxDescent: 2 }),
    getImageData: (x, y, rw, rh) => {
      const out = new Uint8ClampedArray(rw * rh * 4);
      for (let row = 0; row < rh; row++) for (let col = 0; col < rw; col++) {
        const si = ((y + row) * w + (x + col)) * 4, di = (row * rw + col) * 4;
        out[di] = data[si]; out[di + 1] = data[si + 1]; out[di + 2] = data[si + 2]; out[di + 3] = data[si + 3];
      }
      return { data: out, width: rw, height: rh };
    }
  });
  globalThis.ImageData = class { constructor(data, width, height) { this.data = data; this.width = width; this.height = height; } };
  globalThis.OffscreenCanvas = class {
    constructor(w, h) { this.width = w; this.height = h; this.data = new Uint8ClampedArray(w * h * 4); }
    getContext() { return makeCtx(this.width, this.height, this.data); }
  };
  try {
    const W = 80, H = 40, canvas = new OffscreenCanvas(W, H);
    canvas.data.fill(240);
    // Thin horizontal rule across the box + 1px dark speck; non-eraseOnly must NOT run detectRules
    for (let x = 10; x < 70; x++) { const p = (20 * W + x) * 4; canvas.data[p] = 20; canvas.data[p + 1] = 20; canvas.data[p + 2] = 20; }
    const sp = (10 * W + 25) * 4; canvas.data[sp] = 20; canvas.data[sp + 1] = 20; canvas.data[sp + 2] = 20;
    const baseCue = { xPct: 12.5, yPct: 25, wPct: 75, hPct: 50, fgHex: '#141414', bgHex: '#f0f0f0', translated: 'OK' };
    const horiz = runNewAlgorithm(canvas, baseCue);
    const erase = runNewAlgorithm(canvas, { ...baseCue, eraseOnly: true });
    assert.deepEqual(horiz.metrics.forbiddenRegions, []);
    assert.ok(erase.metrics.forbiddenRegions.length > 0);
  } finally {
    globalThis.OffscreenCanvas = prevCanvas;
    globalThis.ImageData = prevImageData;
  }
});

test('pickFontFamily, classifyFontStyleFromRgba, and vertical fontOverride', async () => {
  const { pickFontFamily, resolveSignWeight, classifyFontStyleFromRgba, cropClassifyBitmap, layoutVerticalSigns, Client } = require('./sign-blend.js');
  assert.match(pickFontFamily('brush'), /Protest Revolution/);
  assert.match(pickFontFamily('serif'), /Noto Serif/);
  assert.match(pickFontFamily('handwritten'), /Marker Felt/);
  assert.match(pickFontFamily('sans'), /Segoe UI/);
  assert.equal(resolveSignWeight('brush', 700), 400);
  assert.equal(resolveSignWeight('serif', 500), 400);
  assert.equal(resolveSignWeight('serif', 600), 700);
  assert.equal(resolveSignWeight('sans', 500), 500);

  // Curved text classifies as handwritten; tiny/thin strokes preserve fallbackStyle with uncertain=true
  const tinyRgba = new Uint8ClampedArray(20 * 20 * 4);
  assert.equal(classifyFontStyleFromRgba(tinyRgba, 20, 20, '#ffffff', '#000000', 8, 100, 'sans').fontStyle, 'handwritten');
  const tiny = classifyFontStyleFromRgba(tinyRgba, 20, 20, '#ffffff', '#000000', 0, 0, 'serif');
  assert.equal(tiny.fontStyle, 'serif');
  assert.equal(tiny.uncertain, true);
  assert.ok(tiny.confidence < 0.6);

  // Thin 1px stroke block (rMean < 1.6) returns uncertain=true and preserves cue.fontStyle
  const thinW = 80, thinH = 30;
  const thinRgba = new Uint8ClampedArray(thinW * thinH * 4);
  for (let i = 0; i < thinW * thinH; i++) { thinRgba[i * 4] = 10; thinRgba[i * 4 + 1] = 10; thinRgba[i * 4 + 2] = 20; thinRgba[i * 4 + 3] = 255; }
  for (let x = 10; x < 70; x++) {
    for (const y of [8, 15, 22]) { const p = (y * thinW + x) * 4; thinRgba[p] = 240; thinRgba[p + 1] = 240; thinRgba[p + 2] = 240; }
  }
  const thinPred = classifyFontStyleFromRgba(thinRgba, thinW, thinH, '#f0f0f0', '#0a0a14', 0, 0, 'sans');
  assert.equal(thinPred.uncertain, true);
  assert.equal(thinPred.fontStyle, 'sans');

  // cropClassifyBitmap returns null for <= 640px sources
  assert.equal(await cropClassifyBitmap({ videoWidth: 640, videoHeight: 360 }, { xPct: 10, yPct: 10, wPct: 20, hPct: 20 }), null);

  // fontOverride wins over inferred getStyle and cue.fontStyle in vertical layout
  const role = { xPct: 12.36, yPct: 25.36, wPct: 4, hPct: 20.2, translated: 'Tiểu thư giới hắc đạo', fontStyle: 'serif' };
  const name = { xPct: 16.67, yPct: 32.27, wPct: 6.67, hPct: 36.7, translated: 'Tô Hồng Tụ', fontStyle: 'sans', fontOverride: 'brush' };
  const measure = (text, size) => [...text].length * size * 0.52;
  const layouts = layoutVerticalSigns([role, name], 1280, 720, [], measure, (c) => c === role ? 'serif' : 'sans');
  assert.match(layouts[0].fontFamily, /Noto Serif/);
  assert.match(layouts[1].fontFamily, /Protest Revolution/);
  assert.ok(layouts[1].fontSize >= layouts[0].fontSize * 1.6);

  // Client.preloadFonts() attaches onmessage/onerror via ensureWorker so subsequent request() resolves
  let posted = [];
  const fakeWorker = { postMessage: (msg) => { posted.push(msg); if (msg.id > 0) fakeWorker.onmessage({ data: { id: msg.id, useNew: true, patch: { close() {} }, patchRect: { x: 0, y: 0, width: 1, height: 1 } } }); } };
  const client = new Client(() => fakeWorker);
  client.preloadFonts();
  assert.equal(typeof fakeWorker.onmessage, 'function');
  assert.equal(posted[0].preloadFonts, true);
});

test('runNewAlgorithm preserves thick stroke vertical gradient and keeps thin solid ink uniform', () => {
  const { runNewAlgorithm } = require('./sign-blend.js');
  const prevCanvas = globalThis.OffscreenCanvas;
  const prevImageData = globalThis.ImageData;
  const makePixelCanvas = (w, h, pixels) => ({
    width: w,
    height: h,
    getContext: () => ({
      drawImage() {},
      clearRect() {},
      fillRect() {},
      fillText() {},
      measureText: (t) => ({ width: [...t].length * 8 }),
      getImageData: (sx, sy, sw, sh) => {
        const out = new Uint8ClampedArray(sw * sh * 4);
        for (let y = 0; y < sh; y++) {
          for (let x = 0; x < sw; x++) {
            const src = ((sy + y) * w + (sx + x)) * 4;
            const dst = (y * sw + x) * 4;
            out[dst] = pixels[src]; out[dst + 1] = pixels[src + 1]; out[dst + 2] = pixels[src + 2]; out[dst + 3] = 255;
          }
        }
        return { data: out };
      },
      createImageData: (cw, ch) => ({ data: new Uint8ClampedArray(cw * ch * 4) }),
      putImageData() {},
      save() {}, restore() {}, translate() {}, rotate() {}, scale() {}, createLinearGradient: () => ({ addColorStop() {} }),
      transferToImageBitmap: () => ({ width: w, height: h, close() {} }),
    }),
    transferToImageBitmap: () => ({ width: w, height: h, close() {} }),
  });
  globalThis.OffscreenCanvas = function (w, h) { return makePixelCanvas(w, h, new Uint8ClampedArray(w * h * 4)); };
  globalThis.ImageData = class { constructor(data, w, h) { this.data = data; this.width = w; this.height = h; } };
  try {
    // 1. Thick stroke with genuine vertical gold gradient (#f5e5b0 -> #d49630)
    const w = 120, h = 120;
    const gradPx = new Uint8ClampedArray(w * h * 4);
    for (let i = 0; i < w * h; i++) { gradPx[i * 4] = 13; gradPx[i * 4 + 1] = 12; gradPx[i * 4 + 2] = 26; gradPx[i * 4 + 3] = 255; }
    for (let y = 20; y < 100; y++) {
      const t = (y - 20) / 79;
      const r = Math.round(245 - t * 33), g = Math.round(229 - t * 79), b = Math.round(176 - t * 128);
      for (let x = 53; x < 67; x++) { const p = (y * w + x) * 4; gradPx[p] = r; gradPx[p + 1] = g; gradPx[p + 2] = b; }
    }
    const resGrad = runNewAlgorithm(makePixelCanvas(w, h, gradPx), { xPct: 25, yPct: 10, wPct: 50, hPct: 80, fgHex: '#ecdeae', bgHex: '#0d0c1a', translated: 'Tô Hồng Tụ', eraseOnly: true });
    assert.notEqual(resGrad.metrics.fgTopHex, resGrad.metrics.fgBotHex);

    // 2. Thin solid dark ink (#53453f) on light paper (#d8d4ce) with slight top/bottom anti-alias fringe
    const solidPx = new Uint8ClampedArray(w * h * 4);
    for (let i = 0; i < w * h; i++) { solidPx[i * 4] = 216; solidPx[i * 4 + 1] = 212; solidPx[i * 4 + 2] = 206; solidPx[i * 4 + 3] = 255; }
    for (let y = 30; y < 90; y++) {
      for (let x = 56; x < 63; x++) { const p = (y * w + x) * 4; solidPx[p] = 83; solidPx[p + 1] = 69; solidPx[p + 2] = 63; }
    }
    const resSolid = runNewAlgorithm(makePixelCanvas(w, h, solidPx), { xPct: 25, yPct: 15, wPct: 50, hPct: 70, fgHex: '#53453f', bgHex: '#d8d4ce', translated: 'Im lặng', eraseOnly: true });
    assert.equal(resSolid.metrics.fgTopHex, resSolid.metrics.fgBotHex);
  } finally {
    globalThis.OffscreenCanvas = prevCanvas;
    globalThis.ImageData = prevImageData;
  }
});

test('findCueSceneStart skips previous-scene frame', () => {
  const { findCueSceneStart } = require('./sign-blend.js');
  const makeSample = (v) => new Uint8ClampedArray(48 * 27 * 4).fill(v);
  assert.equal(findCueSceneStart([{ sample: makeSample(10) }, { sample: makeSample(200) }, { sample: makeSample(200) }]), 1);
  assert.equal(findCueSceneStart([{ sample: makeSample(200) }, { sample: makeSample(200) }]), 0);
});
test('measureTightSignBox shrinks tilted/padded horizontal box and returns null when uncertain', () => {
  const { measureTightSignBox } = require('./sign-blend.js');
  const W = 200, H = 120;
  const px = new Uint8ClampedArray(W * H * 4);
  for (let i = 0; i < W * H; i++) { px[i * 4] = 200; px[i * 4 + 1] = 160; px[i * 4 + 2] = 150; px[i * 4 + 3] = 255; }
  // Draw 4 tilted glyph blocks along a 35-deg diagonal inside a large ROI
  for (let k = 0; k < 4; k++) {
    const cx = 30 + k * 22, cy = 32 + k * 15;
    for (let y = cy - 6; y <= cy + 6; y++) for (let x = cx - 6; x <= cx + 6; x++) {
      const p = (y * W + x) * 4;
      px[p] = 150; px[p + 1] = 25; px[p + 2] = 38;
    }
  }
  const canvas = {
    width: W, height: H,
    getContext: () => ({
      getImageData: (sx, sy, sw, sh) => {
        const data = new Uint8ClampedArray(sw * sh * 4);
        for (let y = 0; y < sh; y++) for (let x = 0; x < sw; x++) {
          const src = ((sy + y) * W + (sx + x)) * 4, dst = (y * sw + x) * 4;
          data[dst] = px[src]; data[dst + 1] = px[src + 1]; data[dst + 2] = px[src + 2]; data[dst + 3] = 255;
        }
        return { data };
      },
    }),
  };
  const cue = { xPct: 10, yPct: 15, wPct: 60, hPct: 70, fgHex: '#961926', bgHex: '#c8a096', translated: 'Mèo Trần Mặc' };
  const tight = measureTightSignBox(canvas, cue);
  assert.ok(tight);
  assert.ok(tight.wPct * tight.hPct < cue.wPct * cue.hPct * 0.85);
  assert.ok(Math.abs(tight.angleDeg) >= 20);
  // Uncertain / solidPlate returns null (keeps old box)
  assert.equal(measureTightSignBox(canvas, { ...cue, solidPlate: true }), null);
  assert.equal(measureTightSignBox(canvas, { ...cue, xPct: 0, yPct: 0, wPct: 15, hPct: 15, fgHex: '#111111' }), null);
});

