'use strict';

function makeCanvas(width, height) { return new OffscreenCanvas(width, height); }
function validCurve(sag, span) { return Math.abs(sag) >= 1.5 && Math.abs(sag) <= span * 0.2; }
function mergeTailBands(lineBands, rotPtsV, minV, maxV) {
  if (lineBands.length > 1) {
    const mass = lineBands.map(([lo, hi]) => rotPtsV.reduce((count, value) => count + (value >= lo && value <= hi), 0));
    const top = Math.max(...mass);
    if (mass.filter((count) => count >= top * 0.15).length === 1) lineBands.splice(0, lineBands.length, [minV, maxV]);
  }
}
// ponytail: detects straight axis-aligned rules; use a line detector for angled rules.
function detectRules(mask, width, height, offsetX = 0, offsetY = 0) {
  const rules = new Uint8Array(mask.length), regions = [], maxThickness = 6;
  for (const horizontal of [true, false]) {
    const along = horizontal ? width : height, across = horizontal ? height : width;
    const minLength = Math.max(12, Math.ceil(along * 0.45));
    const bands = [];
    for (let a = 0; a < across; a++) {
      let start = -1;
      for (let b = 0; b <= along; b++) {
        const present = b < along && mask[horizontal ? a * width + b : b * width + a];
        if (present && start < 0) start = b;
        if (!present && start >= 0) {
          if (b - start >= minLength) {
            const rect = horizontal
              ? { left: offsetX + start, top: offsetY + a, width: b - start, height: 1, runs: [{ a, start, end: b }] }
              : { left: offsetX + a, top: offsetY + start, width: 1, height: b - start, runs: [{ a, start, end: b }] };
            const last = bands[bands.length - 1];
            if (last && (horizontal
              ? last.top + last.height === rect.top && last.left === rect.left && last.width === rect.width
              : last.left + last.width === rect.left && last.top === rect.top && last.height === rect.height)) {
              if (horizontal) last.height++; else last.width++;
              last.runs.push({ a, start, end: b });
            } else bands.push(rect);
          }
          start = -1;
        }
      }
    }
    for (const band of bands) {
      const thickness = horizontal ? band.height : band.width;
      if (thickness > maxThickness) continue;
      for (const run of band.runs) {
        for (let b = run.start; b < run.end; b++) rules[horizontal ? run.a * width + b : b * width + run.a] = 1;
      }
      const { runs: _runs, ...rect } = band;
      regions.push(rect);
    }
  }
  return { mask: rules, regions };
}
function matchesCueInk(r, g, b, fg, bg) {
  const fgDistance = Math.hypot(r - fg.r, g - fg.g, b - fg.b);
  const bgDistance = Math.hypot(r - bg.r, g - bg.g, b - bg.b);
  if (fgDistance <= 70 && fgDistance + 10 < bgDistance) return true;
  const lum = rgbLuma(r, g, b), fgLum = rgbLuma(fg.r, fg.g, fg.b), bgLum = rgbLuma(bg.r, bg.g, bg.b);
  const dr = r - lum, dg = g - lum, db = b - lum;
  const fr = fg.r - fgLum, fgc = fg.g - fgLum, fb = fg.b - fgLum;
  const chroma = Math.hypot(dr, dg, db), fgChroma = Math.hypot(fr, fgc, fb);
  return fgChroma > 22 && chroma >= 14 && (dr * fr + dg * fgc + db * fb) / (chroma * fgChroma) >= 0.75
    && (fgLum < bgLum ? bgLum - lum : lum - bgLum) >= 24 && bgDistance >= 30;
}
function measureErase(data, mask, width, height, fg, bg, excluded = null) {
  let count = 0, ink = 0, boundary = 0, edgeCount = 0;
  for (let y = 0; y < height; y++) for (let x = 0; x < width; x++) {
    const index = y * width + x;
    if (!mask[index]) {
      if (excluded?.[index]) continue;
      const near = (x > 0 && mask[index - 1]) || (x + 1 < width && mask[index + 1]) || (y > 0 && mask[index - width]) || (y + 1 < height && mask[index + width]);
      if (near) {
        count++;
        const pixel = index * 4;
        if (matchesCueInk(data[pixel], data[pixel + 1], data[pixel + 2], fg, bg)) ink++;
      }
      continue;
    }
    count++;
    const pixel = index * 4;
    if (matchesCueInk(data[pixel], data[pixel + 1], data[pixel + 2], fg, bg)) ink++;
    for (const [dx, dy] of [[1, 0], [-1, 0], [0, 1], [0, -1]]) {
      const nx = x + dx, ny = y + dy;
      if (nx < 0 || ny < 0 || nx >= width || ny >= height || mask[ny * width + nx]) continue;
      const neighbor = (ny * width + nx) * 4;
      boundary += Math.hypot(data[pixel] - data[neighbor], data[pixel + 1] - data[neighbor + 1], data[pixel + 2] - data[neighbor + 2]);
      edgeCount++;
    }
  }
  return { inkRatio: count ? ink / count : 1, boundaryMean: edgeCount ? boundary / edgeCount : Infinity, maskedPixels: count, edgeCount };
}
function eraseAccepts(metrics, matchingInk, nPix) {
  return matchingInk >= Math.max(4, nPix * 0.004) && metrics.maskedPixels >= 4 && metrics.edgeCount > 0 && metrics.inkRatio <= 0.12 && metrics.boundaryMean <= 40;
}
function pruneFarInk(components, cleanMask) {
  const inked = components.filter((component) => cleanMask[component.pixels[0]]);
  const largest = Math.max(0, ...inked.map((component) => component.area));
  const main = inked.filter((component) => component.area >= largest * 0.2);
  const reach = Math.max(6, 0.5 * Math.max(0, ...main.map((component) => Math.min(component.cw, component.ch))));
  let removed = 0;
  for (const component of inked) {
    if (component.area >= largest * 0.2 || main.some((anchor) => Math.hypot(Math.max(0, anchor.minX - component.maxX, component.minX - anchor.maxX), Math.max(0, anchor.minY - component.maxY, component.minY - anchor.maxY)) <= reach)) continue;
    for (const pixel of component.pixels) cleanMask[pixel] = 0;
    removed += component.area;
  }
  return removed;
}
function expandChromaticMask(mask, clean, width, height, data, bgR, bgG, bgB, fgDr, fgDg, fgDb, fgChroma) {
  const rowSums = new Uint32Array((width + 1) * height);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) rowSums[y * (width + 1) + x + 1] = rowSums[y * (width + 1) + x] + clean[y * width + x];
  }
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const index = y * width + x;
      if (mask[index]) continue;
      const pixel = index * 4;
      const dr = data[pixel] - bgR[index], dg = data[pixel + 1] - bgG[index], db = data[pixel + 2] - bgB[index];
      const mean = (dr + dg + db) / 3;
      const cr = dr - mean, cg = dg - mean, cb = db - mean;
      const chroma = Math.hypot(cr, cg, cb);
      if (chroma < 3 || (cr * fgDr + cg * fgDg + cb * fgDb) / (chroma * fgChroma) < 0.7) continue;
      for (let dy = -7; dy <= 7 && !mask[index]; dy++) {
        const ny = y + dy;
        if (ny < 0 || ny >= height) continue;
        const radius = Math.floor(Math.sqrt(49 - dy * dy));
        const left = Math.max(0, x - radius), right = Math.min(width - 1, x + radius);
        const row = ny * (width + 1);
        if (rowSums[row + right + 1] > rowSums[row + left]) mask[index] = 1;
      }
    }
  }
}
  function rgbLuma(r, g, b) {
    return 0.299 * r + 0.587 * g + 0.114 * b;
  }

  function toHex(r, g, b) {
    return '#' + [r, g, b].map(v => clamp(Math.round(v), 0, 255).toString(16).padStart(2, '0')).join('');
  }

  const ALGO_PARAMS = {
    bgPatchRadius: 9,        // 19x19 local background percentile window
    chromaThreshold: 22,     // fg chroma threshold to activate hue-matching
    hueCosMin: 0.45,         // min cosine similarity for chromatic ink
    lumContrastMin: 24,      // min signed luminance delta from local bg
    colorDistMin: 30,        // min Euclidean RGB distance from local bg
    dilateRadiusSq: 2,       // <= sqrt(2) px dilation (~1.4px) to kill halo without blotchiness
    inpaintPasses: 8,        // harmonic smoothing passes inside mask
    angleMinDeg: -35,
    angleMaxDeg: 35,
    angleStepDeg: 1,
    acceptScoreMin: 65,      // >= 65 => use new style, < 65 => fallback
    minReadableFontPx: 9.5
  };

  function hexToRgb(hex) {
    let clean = /^#[\da-f]{3}([\da-f]{3})?$/i.test(hex || '') ? hex.slice(1) : '000000';
    if (clean.length === 3) clean = [...clean].map((digit) => digit + digit).join('');
    return {
      r: parseInt(clean.slice(0, 2), 16),
      g: parseInt(clean.slice(2, 4), 16),
      b: parseInt(clean.slice(4, 6), 16)
    };
  }

  function clamp(v, lo, hi) {
    return v < lo ? lo : (v > hi ? hi : v);
  }

  function mulberry32(seed) {
    let a = seed >>> 0;
    return function () {
      a |= 0;
      a = (a + 0x6D2B79F5) | 0;
      let t = Math.imul(a ^ (a >>> 15), 1 | a);
      t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
      return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
  }

  const SIGN_FONT_SPECS = [
    ['Protest Revolution', 'fonts/protest-revolution-vietnamese.woff2', '400', 'U+0102-0103, U+0110-0111, U+0128-0129, U+0168-0169, U+01A0-01A1, U+01AF-01B0, U+0300-0301, U+0303-0304, U+0308-0309, U+0323, U+0329, U+1EA0-1EF9, U+20AB'],
    ['Protest Revolution', 'fonts/protest-revolution-latin.woff2', '400', 'U+0000-00FF, U+0131, U+0152-0153, U+02BB-02BC, U+02C6, U+02DA, U+02DC, U+0304, U+0308, U+0329, U+2000-206F, U+20AC, U+2122, U+2191, U+2193, U+2212, U+FEFF, U+FFFD'],
    ['Noto Serif', 'fonts/noto-serif-400-vietnamese.woff2', '400', 'U+0102-0103, U+0110-0111, U+0128-0129, U+0168-0169, U+01A0-01A1, U+01AF-01B0, U+0300-0301, U+0303-0304, U+0308-0309, U+0323, U+0329, U+1EA0-1EF9, U+20AB'],
    ['Noto Serif', 'fonts/noto-serif-400-latin.woff2', '400', 'U+0000-00FF, U+0131, U+0152-0153, U+02BB-02BC, U+02C6, U+02DA, U+02DC, U+0304, U+0308, U+0329, U+2000-206F, U+20AC, U+2122, U+2191, U+2193, U+2212, U+FEFF, U+FFFD'],
    ['Noto Serif', 'fonts/noto-serif-700-vietnamese.woff2', '700', 'U+0102-0103, U+0110-0111, U+0128-0129, U+0168-0169, U+01A0-01A1, U+01AF-01B0, U+0300-0301, U+0303-0304, U+0308-0309, U+0323, U+0329, U+1EA0-1EF9, U+20AB'],
    ['Noto Serif', 'fonts/noto-serif-700-latin.woff2', '700', 'U+0000-00FF, U+0131, U+0152-0153, U+02BB-02BC, U+02C6, U+02DA, U+02DC, U+0304, U+0308, U+0329, U+2000-206F, U+20AC, U+2122, U+2191, U+2193, U+2212, U+FEFF, U+FFFD'],
  ];
  let signFontsPromise = null;
  function ensureSignFontsLoaded() {
    if (signFontsPromise) return signFontsPromise;
    if (typeof document !== 'undefined' && document.fonts) {
      const sample = 'Tô Hồng Tụ ặ ủ ơ ư Đ';
      signFontsPromise = Promise.all([
        document.fonts.load('400 16px "Protest Revolution"', sample).catch(() => {}),
        document.fonts.load('400 16px "Noto Serif"', sample).catch(() => {}),
        document.fonts.load('700 16px "Noto Serif"', sample).catch(() => {}),
      ]).then(() => document.fonts.ready).catch(() => {});
      return signFontsPromise;
    }
    const fontSet = typeof self !== 'undefined' ? self.fonts : null;
    if (!fontSet || typeof FontFace === 'undefined') { signFontsPromise = Promise.resolve(); return signFontsPromise; }
    const base = (typeof self !== 'undefined' && self.location?.href) ? self.location.href : '';
    signFontsPromise = Promise.all(SIGN_FONT_SPECS.map(async ([family, relUrl, weight, unicodeRange]) => {
      try {
        const url = base ? new URL(relUrl, base).href : relUrl;
        const face = new FontFace(family, `url("${url}") format("woff2")`, { weight, style: 'normal', unicodeRange });
        const loaded = await face.load();
        fontSet.add(loaded);
      } catch {}
    })).then(() => fontSet.ready).catch(() => {});
    return signFontsPromise;
  }

  function pickFontFamily(fontStyle) {
    if (fontStyle === 'brush') return '"Protest Revolution", "Marker Felt", cursive';
    if (fontStyle === 'handwritten') return '"Marker Felt", "Comic Sans MS", "Segoe UI", sans-serif';
    if (fontStyle === 'serif') return '"Noto Serif", Georgia, "Times New Roman", serif';
    return '-apple-system, BlinkMacSystemFont, "Segoe UI", "Noto Sans", sans-serif';
  }

  function resolveSignWeight(style, rawWeight) {
    if (style === 'brush') return 400;
    if (style === 'serif') return rawWeight >= 600 ? 700 : 400;
    return rawWeight;
  }

  // Precomputed 4-class linear softmax weights on 14 scale-invariant features (fitted on Expanded Tuning Set)
  const FONT_STYLE_MODEL = {
    classes: ['brush', 'handwritten', 'serif', 'sans'],
    means: [0.37671, 2.39678, 2.28607, 0.64102, 0.0495, 0.21477, -0.00774, 0.35707, 0.60674, 0.23452, 0.95543, 0.6332, 0.33358, 0.26686],
    stds: [0.07307, 0.67663, 0.5347, 0.26245, 0.37638, 0.2295, 0.3475, 0.15532, 0.15683, 0.15772, 0.02769, 0.08126, 0.1159, 0.04957],
    confThresh: 0.45,
    W: [
      [0.2233, 0.1499, 0.6299, -0.0914, -0.3614, -0.8492, -0.0831, -0.0224, -0.3705, -0.8668, 0.3146, -0.3916, -0.3895, -0.1326, 0.7469],
      [-1.2164, 0.0484, -0.6534, 0.5372, 0.007, -0.8763, -0.0947, 0.3395, 0.1408, -0.463, 0.2178, 0.2073, -1.0265, -0.204, -0.3166],
      [-0.0199, 0.697, 0.0857, -0.2351, 0.2064, 1.8498, 0.0637, 0.3336, 0.7007, 0.7057, -0.2425, -0.0464, 0.7589, 0.2041, -0.1195],
      [1.0129, -0.8953, -0.0622, -0.2107, 0.1479, -0.1244, 0.1142, -0.6508, -0.4711, 0.6241, -0.29, 0.2308, 0.6571, 0.1325, -0.3108],
    ],
  };

  function extractStyleFeatures(alpha, mask, w, h) {
    const n = w * h;
    let fgCount = 0, minX = w, minY = h, maxX = -1, maxY = -1;
    for (let y = 0; y < h; y++) {
      for (let x = 0; x < w; x++) {
        const i = y * w + x;
        if (mask[i]) {
          fgCount++;
          if (x < minX) minX = x; if (x > maxX) maxX = x;
          if (y < minY) minY = y; if (y > maxY) maxY = y;
        }
      }
    }
    if (Math.min(maxX - minX + 1, maxY - minY + 1) < 28 || fgCount < 120) return null;

    const dt = new Float32Array(n);
    const INF = 1e6;
    for (let i = 0; i < n; i++) dt[i] = mask[i] ? INF : 0;
    for (let y = 0; y < h; y++) {
      for (let x = 0; x < w; x++) {
        const i = y * w + x;
        if (!dt[i]) continue;
        let v = dt[i];
        if (x > 0) v = Math.min(v, dt[i - 1] + 1);
        if (y > 0) v = Math.min(v, dt[i - w] + 1);
        if (x > 0 && y > 0) v = Math.min(v, dt[i - w - 1] + 1.414);
        if (x + 1 < w && y > 0) v = Math.min(v, dt[i - w + 1] + 1.414);
        dt[i] = v;
      }
    }
    for (let y = h - 1; y >= 0; y--) {
      for (let x = w - 1; x >= 0; x--) {
        const i = y * w + x;
        if (!dt[i]) continue;
        let v = dt[i];
        if (x + 1 < w) v = Math.min(v, dt[i + 1] + 1);
        if (y + 1 < h) v = Math.min(v, dt[i + w] + 1);
        if (x + 1 < w && y + 1 < h) v = Math.min(v, dt[i + w + 1] + 1.414);
        if (x > 0 && y + 1 < h) v = Math.min(v, dt[i + w - 1] + 1.414);
        dt[i] = v;
      }
    }

    const radii = [], vStrokeR = [], hStrokeR = [];
    const skel = new Uint8Array(n);
    for (let y = 1; y < h - 1; y++) {
      for (let x = 1; x < w - 1; x++) {
        const i = y * w + x;
        if (!mask[i]) continue;
        const d = dt[i];
        const hMax = d >= dt[i - 1] && d >= dt[i + 1] && (d > dt[i - 1] || d > dt[i + 1]);
        const vMax = d >= dt[i - w] && d >= dt[i + w] && (d > dt[i - w] || d > dt[i + w]);
        if ((hMax || vMax) && d >= 1) {
          skel[i] = 1;
          radii.push(d);
          if (hMax && !vMax) vStrokeR.push(d);
          if (vMax && !hMax) hStrokeR.push(d);
        }
      }
    }
    if (radii.length < 10) return null;
    radii.sort((a, b) => a - b);
    const rMean = radii.reduce((s, v) => s + v, 0) / radii.length;
    const rMed = radii[radii.length >> 1];
    const rP25 = radii[Math.floor(radii.length * 0.25)];
    const rP75 = radii[Math.floor(radii.length * 0.75)];
    const rP90 = radii[Math.floor(radii.length * 0.90)];
    const rMax = radii[radii.length - 1];
    const rStd = Math.sqrt(radii.reduce((s, v) => s + (v - rMean) ** 2, 0) / radii.length);

    const rCV = rStd / Math.max(0.5, rMean);
    const rP90Ratio = rP90 / Math.max(0.8, rP25);
    const rMaxMedRatio = rMax / Math.max(0.8, rMed);
    const rIqrRatio = (rP75 - rP25) / Math.max(0.8, rMed);
    const rSkew = (rMean - rMed) / Math.max(0.2, rStd);

    const vMean = vStrokeR.length ? vStrokeR.reduce((s, v) => s + v, 0) / vStrokeR.length : rMean;
    const hMean = hStrokeR.length ? hStrokeR.reduce((s, v) => s + v, 0) / hStrokeR.length : rMean;
    const vhStrokeRatio = Math.log2(Math.max(0.25, Math.min(4.0, vMean / Math.max(0.5, hMean))));
    const vhCountRatio = Math.log2(Math.max(0.25, Math.min(4.0, (vStrokeR.length + 1) / (hStrokeR.length + 1))));

    const thinFrac = radii.filter((r) => r <= Math.max(1.1, 0.58 * rMed)).length / radii.length;
    let endpointTotal = 0, sharpTips = 0;
    for (let y = 2; y < h - 2; y++) {
      for (let x = 2; x < w - 2; x++) {
        const i = y * w + x;
        if (!skel[i]) continue;
        let nb = 0;
        for (let dy = -1; dy <= 1; dy++) {
          for (let dx = -1; dx <= 1; dx++) {
            if (dx === 0 && dy === 0) continue;
            if (skel[i + dy * w + dx]) nb++;
          }
        }
        if (nb <= 2) {
          endpointTotal++;
          if (dt[i] <= Math.max(1.2, 0.60 * rMed)) sharpTips++;
        }
      }
    }
    const tipFrac = sharpTips / Math.max(1, endpointTotal);

    const bins = new Float32Array(8);
    const gradAng = new Float32Array(n);
    const gradMag = new Float32Array(n);
    let totalEdge = 0, perimCount = 0, orthoSum = 0, curvatSum = 0;
    for (let y = 1; y < h - 1; y++) {
      for (let x = 1; x < w - 1; x++) {
        const i = y * w + x;
        if (mask[i] && (!mask[i - 1] || !mask[i + 1] || !mask[i - w] || !mask[i + w])) perimCount++;
        const gx = -alpha[i - w - 1] + alpha[i - w + 1] - 2 * alpha[i - 1] + 2 * alpha[i + 1] - alpha[i + w - 1] + alpha[i + w + 1];
        const gy = -alpha[i - w - 1] - 2 * alpha[i - w] - alpha[i - w + 1] + alpha[i + w - 1] + 2 * alpha[i + w] + alpha[i + w + 1];
        const mag = Math.hypot(gx, gy);
        gradMag[i] = mag;
        if (mag > 0.25) {
          let ang = Math.atan2(gy, gx);
          if (ang < 0) ang += Math.PI;
          gradAng[i] = ang;
          bins[Math.min(7, Math.floor((ang / Math.PI) * 8))] += mag;
          totalEdge += mag;
          orthoSum += mag * Math.cos(4 * ang);
          if (mask[i] && (!mask[i - 1] || !mask[i + 1] || !mask[i - w] || !mask[i + w])) {
            let mnb = 0;
            for (let dy = -1; dy <= 1; dy++) for (let dx = -1; dx <= 1; dx++) if (mask[i + dy * w + dx]) mnb++;
            if (mnb <= 4 || mnb === 7) curvatSum++;
          }
        }
      }
    }
    let smoothEdges = 0, edgePairs = 0;
    for (let y = 2; y < h - 2; y++) {
      for (let x = 2; x < w - 2; x++) {
        const i = y * w + x;
        if (gradMag[i] <= 0.5) continue;
        for (const j of [i + 1, i + w]) {
          if (gradMag[j] > 0.5) {
            edgePairs++;
            if (Math.abs(Math.cos(gradAng[i] - gradAng[j])) > 0.96) smoothEdges++;
          }
        }
      }
    }
    const edgeSmoothness = smoothEdges / Math.max(1, edgePairs);
    const orthoAlign = orthoSum / Math.max(1e-6, totalEdge);
    let edgeEnt = 0;
    for (let b = 0; b < 8; b++) {
      const p = bins[b] / Math.max(1e-6, totalEdge);
      if (p > 1e-6) edgeEnt -= p * Math.log2(p);
    }
    edgeEnt /= 3.0;
    const inkDensity = fgCount / Math.max(1, (maxX - minX + 1) * (maxY - minY + 1));
    const contourJitter = curvatSum / Math.max(1, perimCount);

    return [rCV, rP90Ratio, rMaxMedRatio, rIqrRatio, rSkew, vhStrokeRatio, vhCountRatio, thinFrac, tipFrac, orthoAlign, edgeEnt, edgeSmoothness, inkDensity, contourJitter];
  }

  function scoreStyleFeatures(feat, curveSagitta, spanU, fallbackStyle) {
    const fallback = fallbackStyle || 'sans';
    if (validCurve(curveSagitta, spanU) && Math.abs(curveSagitta) >= 5 && spanU > 0 && Math.abs(curveSagitta) >= spanU * 0.025) {
      return { fontStyle: 'handwritten', confidence: 0.85, uncertain: false };
    }
    if (!feat) return { fontStyle: fallback, confidence: 0.35, uncertain: true };
    const x = feat.map((v, j) => (v - FONT_STYLE_MODEL.means[j]) / FONT_STYLE_MODEL.stds[j]);
    const logits = FONT_STYLE_MODEL.W.map((row) => row[14] + x.reduce((acc, xv, j) => acc + row[j] * xv, 0));
    const mx = Math.max(...logits);
    const exps = logits.map((l) => Math.exp(l - mx));
    const sumExp = exps.reduce((a, b) => a + b, 0);
    const probs = exps.map((e) => e / sumExp);
    let bestIdx = 0;
    for (let c = 1; c < probs.length; c++) if (probs[c] > probs[bestIdx]) bestIdx = c;
    const bestProb = +probs[bestIdx].toFixed(2);
    if (bestProb < FONT_STYLE_MODEL.confThresh) return { fontStyle: fallback, confidence: bestProb, uncertain: true };
    return { fontStyle: FONT_STYLE_MODEL.classes[bestIdx], confidence: bestProb, uncertain: false };
  }

  function classifyFontStyleFromRgba(rgba, w, h, fgHex, bgHex, curveSagitta = 0, spanU = 0, fallbackStyle = 'sans') {
    const fallback = fallbackStyle || 'sans';
    if (validCurve(curveSagitta, spanU) && Math.abs(curveSagitta) >= 5 && spanU > 0 && Math.abs(curveSagitta) >= spanU * 0.025) {
      return { fontStyle: 'handwritten', confidence: 0.85, uncertain: false };
    }
    if (!rgba || w < 4 || h < 4) return { fontStyle: fallback, confidence: 0.35, uncertain: true };
    let bg = /^#?([0-9a-f]{6})$/i.test(bgHex || '') ? hexToRgb(bgHex) : null;
    let fg = /^#?([0-9a-f]{6})$/i.test(fgHex || '') ? hexToRgb(fgHex) : null;
    bg = bg ? [bg.r, bg.g, bg.b] : null;
    fg = fg ? [fg.r, fg.g, fg.b] : null;
    if (!bg || !fg) {
      const br = [], bgc = [], bb = [];
      for (let x = 0; x < w; x++) {
        for (const y of [0, h - 1]) {
          const p = (y * w + x) * 4;
          br.push(rgba[p]); bgc.push(rgba[p + 1]); bb.push(rgba[p + 2]);
        }
      }
      br.sort((a, b) => a - b); bgc.sort((a, b) => a - b); bb.sort((a, b) => a - b);
      const mid = br.length >> 1;
      if (!bg) bg = [br[mid], bgc[mid], bb[mid]];
      if (!fg) {
        let bestD = 0, bestRgb = [255, 255, 255];
        for (let i = 0; i < w * h; i++) {
          const p = i * 4;
          const d = Math.hypot(rgba[p] - bg[0], rgba[p + 1] - bg[1], rgba[p + 2] - bg[2]);
          if (d > bestD) { bestD = d; bestRgb = [rgba[p], rgba[p + 1], rgba[p + 2]]; }
        }
        fg = bestRgb;
      }
    }
    const fgDist = Math.max(25, Math.hypot(fg[0] - bg[0], fg[1] - bg[1], fg[2] - bg[2]));
    const lo = fgDist * 0.22, hi = fgDist * 0.72;
    const n = w * h;
    const alpha = new Float32Array(n);
    const mask = new Uint8Array(n);
    for (let i = 0; i < n; i++) {
      const p = i * 4;
      const d = Math.hypot(rgba[p] - bg[0], rgba[p + 1] - bg[1], rgba[p + 2] - bg[2]);
      const a = Math.max(0, Math.min(1, (d - lo) / (hi - lo)));
      alpha[i] = a;
      if (a >= 0.45) mask[i] = 1;
    }
    return scoreStyleFeatures(extractStyleFeatures(alpha, mask, w, h), curveSagitta, spanU, fallback);
  }

  function cropClassifyBitmap(source, cue) {
    try {
      const sw = source?.videoWidth || source?.naturalWidth || 0;
      const sh = source?.videoHeight || source?.naturalHeight || 0;
      if (!(sw > 640 && sh > 0 && typeof createImageBitmap === 'function')) return Promise.resolve(null);
      const sx = Math.max(0, Math.floor((Number(cue.xPct) / 100) * sw));
      const sy = Math.max(0, Math.floor((Number(cue.yPct) / 100) * sh));
      const cw = Math.max(4, Math.min(sw - sx, Math.ceil((Number(cue.wPct) / 100) * sw)));
      const ch = Math.max(4, Math.min(sh - sy, Math.ceil((Number(cue.hPct) / 100) * sh)));
      const c = makeCanvas(cw, ch);
      c.getContext('2d').drawImage(source, sx, sy, cw, ch, 0, 0, cw, ch);
      return createImageBitmap(c).catch(() => null);
    } catch { return Promise.resolve(null); }
  }

  function estimateLocalBgAndMask(data, rw, rh, cue) {
    const nPix = rw * rh;
    const fg = hexToRgb(cue.fgHex), bg = hexToRgb(cue.bgHex);
    const fgLum = rgbLuma(fg.r, fg.g, fg.b), bgLum = rgbLuma(bg.r, bg.g, bg.b);
    const fgIsDarker = fgLum < bgLum;
    const fgDr = fg.r - fgLum, fgDg = fg.g - fgLum, fgDb = fg.b - fgLum;
    const fgChroma = Math.hypot(fgDr, fgDg, fgDb);
    const chromaSeparation = Math.hypot(fgDr - (bg.r - bgLum), fgDg - (bg.g - bgLum), fgDb - (bg.b - bgLum));
    const isChromaticInk = fgChroma > ALGO_PARAMS.chromaThreshold && chromaSeparation >= 12;

    const cell = ALGO_PARAMS.bgPatchRadius;
    const gw = Math.max(2, Math.ceil(rw / cell)), gh = Math.max(2, Math.ceil(rh / cell));
    const gridR = new Float32Array(gw * gh), gridG = new Float32Array(gw * gh), gridB = new Float32Array(gw * gh);
    const tmpLum = new Float32Array(cell * cell * 4), tmpIdx = new Int32Array(cell * cell * 4);
    for (let gy = 0; gy < gh; gy++) {
      for (let gx = 0; gx < gw; gx++) {
        const x0 = clamp(gx * cell - Math.floor(cell / 2), 0, rw - 1);
        const y0 = clamp(gy * cell - Math.floor(cell / 2), 0, rh - 1);
        const x1 = clamp(x0 + cell * 2, 1, rw), y1 = clamp(y0 + cell * 2, 1, rh);
        let cnt = 0;
        for (let y = y0; y < y1; y++) for (let x = x0; x < x1; x++) {
          const p = (y * rw + x) * 4;
          tmpLum[cnt] = rgbLuma(data[p], data[p + 1], data[p + 2]);
          tmpIdx[cnt] = p;
          cnt++;
        }
        const order = Array.from({ length: cnt }, (_, k) => k).sort((a, b) => tmpLum[a] - tmpLum[b]);
        const pickIdx = tmpIdx[order[clamp(Math.floor(cnt * (fgIsDarker ? 0.78 : 0.22)), 0, cnt - 1)]];
        const gi = gy * gw + gx;
        gridR[gi] = data[pickIdx]; gridG[gi] = data[pickIdx + 1]; gridB[gi] = data[pickIdx + 2];
      }
    }

    const localBgR = new Float32Array(nPix), localBgG = new Float32Array(nPix), localBgB = new Float32Array(nPix);
    const rawMask = new Uint8Array(nPix), contrastMask = new Uint8Array(nPix);
    for (let y = 0; y < rh; y++) {
      const fy = (y / rh) * (gh - 1), y0 = Math.floor(fy), y1 = Math.min(gh - 1, y0 + 1), ty = fy - y0;
      for (let x = 0; x < rw; x++) {
        const fx = (x / rw) * (gw - 1), x0 = Math.floor(fx), x1 = Math.min(gw - 1, x0 + 1), tx = fx - x0;
        const i00 = y0 * gw + x0, i10 = y0 * gw + x1, i01 = y1 * gw + x0, i11 = y1 * gw + x1;
        const i = y * rw + x, p = i * 4;
        const br = (gridR[i00] * (1 - tx) + gridR[i10] * tx) * (1 - ty) + (gridR[i01] * (1 - tx) + gridR[i11] * tx) * ty;
        const bgc = (gridG[i00] * (1 - tx) + gridG[i10] * tx) * (1 - ty) + (gridG[i01] * (1 - tx) + gridG[i11] * tx) * ty;
        const bb = (gridB[i00] * (1 - tx) + gridB[i10] * tx) * (1 - ty) + (gridB[i01] * (1 - tx) + gridB[i11] * tx) * ty;
        localBgR[i] = br; localBgG[i] = bgc; localBgB[i] = bb;
        const r = data[p], g = data[p + 1], b = data[p + 2];
        const lum = rgbLuma(r, g, b), bLum = rgbLuma(br, bgc, bb);
        const signedContrast = fgIsDarker ? (bLum - lum) : (lum - bLum);
        const colorDist = Math.hypot(r - br, g - bgc, b - bb);
        if (colorDist >= ALGO_PARAMS.colorDistMin || Math.abs(lum - bLum) >= ALGO_PARAMS.lumContrastMin) contrastMask[i] = 1;
        if (signedContrast < ALGO_PARAMS.lumContrastMin && colorDist < ALGO_PARAMS.colorDistMin) continue;
        const dr = r - lum, dg = g - lum, db = b - lum, chroma = Math.hypot(dr, dg, db);
        if (isChromaticInk) {
          if (chroma >= 14 && (dr * fgDr + dg * fgDg + db * fgDb) / (chroma * fgChroma) >= ALGO_PARAMS.hueCosMin && colorDist >= ALGO_PARAMS.colorDistMin * 0.8) rawMask[i] = 1;
        } else if (signedContrast >= ALGO_PARAMS.lumContrastMin && chroma < 55) {
          rawMask[i] = 1;
        }
      }
    }
    return { fg, bg, fgLum, bgLum, fgIsDarker, fgDr, fgDg, fgDb, fgChroma, isChromaticInk, localBgR, localBgG, localBgB, rawMask, contrastMask };
  }

  function runNewAlgorithm(sourceCanvas, cue, classifyCanvas = null) {
    const t0 = performance.now();
    const W = sourceCanvas.width;
    const H = sourceCanvas.height;
    const fullCtx = sourceCanvas.getContext('2d');
    const fullImg = fullCtx.getImageData(0, 0, W, H).data;

    const rx = clamp(Math.round((cue.xPct / 100) * W), 0, W - 2);
    const ry = clamp(Math.round((cue.yPct / 100) * H), 0, H - 2);
    const rw = clamp(Math.round((cue.wPct / 100) * W), 2, W - rx);
    const rh = clamp(Math.round((cue.hPct / 100) * H), 2, H - ry);

    const roiImg = fullCtx.getImageData(rx, ry, rw, rh);
    const data = roiImg.data;
    const nPix = rw * rh;

    const fg = hexToRgb(cue.fgHex);
    const bg = hexToRgb(cue.bgHex);
    const fgLum = rgbLuma(fg.r, fg.g, fg.b);
    const bgLum = rgbLuma(bg.r, bg.g, bg.b);
    const fgIsDarker = fgLum < bgLum;

    const fgDr = fg.r - fgLum, fgDg = fg.g - fgLum, fgDb = fg.b - fgLum;
    const fgChroma = Math.hypot(fgDr, fgDg, fgDb);
    const chromaSeparation = Math.hypot(fgDr - (bg.r - bgLum), fgDg - (bg.g - bgLum), fgDb - (bg.b - bgLum));
    const isChromaticInk = fgChroma > ALGO_PARAMS.chromaThreshold && chromaSeparation >= 12;

    // Step 1: Estimate local background surface
    const cell = ALGO_PARAMS.bgPatchRadius;
    const gw = Math.max(2, Math.ceil(rw / cell));
    const gh = Math.max(2, Math.ceil(rh / cell));
    const gridR = new Float32Array(gw * gh);
    const gridG = new Float32Array(gw * gh);
    const gridB = new Float32Array(gw * gh);
    const tmpLum = new Float32Array(cell * cell * 4);
    const tmpIdx = new Int32Array(cell * cell * 4);

    for (let gy = 0; gy < gh; gy++) {
      for (let gx = 0; gx < gw; gx++) {
        const x0 = clamp(gx * cell - Math.floor(cell / 2), 0, rw - 1);
        const y0 = clamp(gy * cell - Math.floor(cell / 2), 0, rh - 1);
        const x1 = clamp(x0 + cell * 2, 1, rw);
        const y1 = clamp(y0 + cell * 2, 1, rh);
        let cnt = 0;
        for (let y = y0; y < y1; y++) {
          for (let x = x0; x < x1; x++) {
            const p = (y * rw + x) * 4;
            tmpLum[cnt] = rgbLuma(data[p], data[p + 1], data[p + 2]);
            tmpIdx[cnt] = p;
            cnt++;
          }
        }
        const order = Array.from({ length: cnt }, (_, k) => k);
        order.sort((a, b) => tmpLum[a] - tmpLum[b]);
        const q = fgIsDarker ? 0.78 : 0.22;
        const pickIdx = tmpIdx[order[clamp(Math.floor(cnt * q), 0, cnt - 1)]];
        const gi = gy * gw + gx;
        gridR[gi] = data[pickIdx];
        gridG[gi] = data[pickIdx + 1];
        gridB[gi] = data[pickIdx + 2];
      }
    }

    const localBgR = new Float32Array(nPix);
    const localBgG = new Float32Array(nPix);
    const localBgB = new Float32Array(nPix);
    for (let y = 0; y < rh; y++) {
      const fy = (y / rh) * (gh - 1);
      const y0 = Math.floor(fy), y1 = Math.min(gh - 1, y0 + 1), ty = fy - y0;
      for (let x = 0; x < rw; x++) {
        const fx = (x / rw) * (gw - 1);
        const x0 = Math.floor(fx), x1 = Math.min(gw - 1, x0 + 1), tx = fx - x0;
        const i00 = y0 * gw + x0, i10 = y0 * gw + x1, i01 = y1 * gw + x0, i11 = y1 * gw + x1;
        const idx = y * rw + x;
        localBgR[idx] = (gridR[i00]*(1-tx) + gridR[i10]*tx)*(1-ty) + (gridR[i01]*(1-tx) + gridR[i11]*tx)*ty;
        localBgG[idx] = (gridG[i00]*(1-tx) + gridG[i10]*tx)*(1-ty) + (gridG[i01]*(1-tx) + gridG[i11]*tx)*ty;
        localBgB[idx] = (gridB[i00]*(1-tx) + gridB[i10]*tx)*(1-ty) + (gridB[i01]*(1-tx) + gridB[i11]*tx)*ty;
      }
    }

    // Step 2: Candidate stroke detection + Connected-component separation (borders & non-text)
    const rawMask = new Uint8Array(nPix);
    const contrastMask = new Uint8Array(nPix); // any high-contrast non-bg pixel (for obstacle detection)

    for (let i = 0; i < nPix; i++) {
      const p = i * 4;
      const r = data[p], g = data[p + 1], b = data[p + 2];
      const br = localBgR[i], bgc = localBgG[i], bb = localBgB[i];
      const lum = rgbLuma(r, g, b);
      const bLum = rgbLuma(br, bgc, bb);
      const signedContrast = fgIsDarker ? (bLum - lum) : (lum - bLum);
      const colorDist = Math.hypot(r - br, g - bgc, b - bb);

      if (colorDist >= ALGO_PARAMS.colorDistMin || Math.abs(lum - bLum) >= ALGO_PARAMS.lumContrastMin) {
        contrastMask[i] = 1;
      }
      if (signedContrast < ALGO_PARAMS.lumContrastMin && colorDist < ALGO_PARAMS.colorDistMin) continue;

      if (isChromaticInk) {
        const dr = r - lum, dg = g - lum, db = b - lum;
        const chroma = Math.hypot(dr, dg, db);
        if (chroma < 14) continue;
        const cosSim = (dr * fgDr + dg * fgDg + db * fgDb) / (chroma * fgChroma);
        if (cosSim >= ALGO_PARAMS.hueCosMin && colorDist >= ALGO_PARAMS.colorDistMin * 0.8) {
          rawMask[i] = 1;
        }
      } else {
        const dr = r - lum, dg = g - lum, db = b - lum;
        const chroma = Math.hypot(dr, dg, db);
        if (signedContrast >= ALGO_PARAMS.lumContrastMin && chroma < 55) {
          rawMask[i] = 1;
        }
      }
    }

    const detectedRules = { regions: [], mask: new Uint8Array(nPix) };
    if (cue.eraseOnly) {
      const padX = Math.ceil(rw * 0.5), padY = Math.ceil(rh * 0.25);
      const scanX = Math.max(0, rx - padX), scanY = Math.max(0, ry - padY);
      const scanW = Math.min(W, rx + rw + padX) - scanX, scanH = Math.min(H, ry + rh + padY) - scanY;
      const scanData = fullCtx.getImageData(scanX, scanY, scanW, scanH).data, scanMask = new Uint8Array(scanW * scanH);
      for (let y = 0; y < scanH; y++) for (let x = 0; x < scanW; x++) {
        const p = (y * scanW + x) * 4;
        const bx = clamp(scanX + x - rx, 0, rw - 1), by = clamp(scanY + y - ry, 0, rh - 1), i = by * rw + bx;
        if (Math.hypot(scanData[p] - localBgR[i], scanData[p + 1] - localBgG[i], scanData[p + 2] - localBgB[i]) >= ALGO_PARAMS.colorDistMin) scanMask[y * scanW + x] = 1;
      }
      const scanRules = detectRules(scanMask, scanW, scanH, scanX, scanY);
      detectedRules.regions = scanRules.regions;
      for (let y = 0; y < rh; y++) for (let x = 0; x < rw; x++) {
        const i = y * rw + x;
        detectedRules.mask[i] = scanRules.mask[(ry + y - scanY) * scanW + rx + x - scanX];
        if (detectedRules.mask[i]) rawMask[i] = 0;
      }
    }

    // Extract connected components with shape & color stats
    const visited = new Uint8Array(nPix);
    const queue = new Int32Array(nPix);
    const components = [];

    for (let i = 0; i < nPix; i++) {
      if (!rawMask[i] || visited[i]) continue;
      let head = 0, tail = 0;
      queue[tail++] = i;
      visited[i] = 1;
      let minX = rw, maxX = -1, minY = rh, maxY = -1;
      let sumR = 0, sumG = 0, sumB = 0, touchesEdge = false;

      while (head < tail) {
        const cur = queue[head++];
        const cx = cur % rw, cy = (cur / rw) | 0;
        if (cx < minX) minX = cx;
        if (cx > maxX) maxX = cx;
        if (cy < minY) minY = cy;
        if (cy > maxY) maxY = cy;
        if (cx <= 1 || cx >= rw - 2 || cy <= 1 || cy >= rh - 2) touchesEdge = true;
        const cp = cur * 4;
        sumR += data[cp]; sumG += data[cp + 1]; sumB += data[cp + 2];

        for (let dy = -1; dy <= 1; dy++) {
          for (let dx = -1; dx <= 1; dx++) {
            if (dx === 0 && dy === 0) continue;
            const nx = cx + dx, ny = cy + dy;
            if (nx < 0 || nx >= rw || ny < 0 || ny >= rh) continue;
            const ni = ny * rw + nx;
            if (rawMask[ni] && !visited[ni]) {
              visited[ni] = 1;
              queue[tail++] = ni;
            }
          }
        }
      }

      if (tail < (isChromaticInk ? 1 : 2)) continue;
      const cw = maxX - minX + 1, ch = maxY - minY + 1;
      const fillRatio = tail / (cw * ch);
      const meanR = sumR / tail, meanG = sumG / tail, meanB = sumB / tail;
      components.push({
        pixels: queue.slice(0, tail),
        area: tail, cw, ch, minX, maxX, minY, maxY,
        fillRatio, touchesEdge,
        meanR, meanG, meanB,
        meanLum: rgbLuma(meanR, meanG, meanB)
      });
    }

    // Find dominant ink color from compact, interior (non-border, non-speck for eraseOnly) components
    const isVerticalBox = Boolean(cue.eraseOnly) && rh > rw * 1.3;
    const interiorComps = components.filter(c =>
      (!cue.eraseOnly || c.area >= 4) && !c.touchesEdge && c.cw < rw * (isVerticalBox ? 0.95 : 0.45) && c.ch < rh * (isVerticalBox ? 0.45 : 0.6)
    );
    const sizeableComps = cue.eraseOnly ? components.filter(c => c.area >= 4) : [];
    const refComps = interiorComps.length > 0 ? interiorComps : (sizeableComps.length > 0 ? sizeableComps : components);
    let domR = fg.r, domG = fg.g, domB = fg.b, domArea = 0;
    if (refComps.length > 0) {
      let sR = 0, sG = 0, sB = 0;
      for (const c of refComps) {
        sR += c.meanR * c.area;
        sG += c.meanG * c.area;
        sB += c.meanB * c.area;
        domArea += c.area;
      }
      domR = sR / domArea; domG = sG / domArea; domB = sB / domArea;
    }
    const domLum = rgbLuma(domR, domG, domB);

    // Filter out borders, edge-touching frames, and color-outlier non-text objects
    const cleanMask = new Uint8Array(nPix);
    const decorationMask = detectedRules.mask;
    let strokeCount = 0;
    let rejectedNonTextArea = 0;
    const keptComps = [];

    for (const c of components) {
      const isLongThinHoriz = c.cw > rw * 0.55 && c.ch <= 7;
      const isLongThinVert = c.ch > rh * 0.55 && c.cw <= 7;
      const isHollowFrame = c.cw > rw * 0.50 && c.ch > rh * 0.50 && c.fillRatio < 0.16;
      const isEdgeFrame = c.touchesEdge && (c.cw > rw * 0.45 || c.ch > rh * 0.45) && c.fillRatio < 0.20;
      const colorDiffDom = Math.hypot(c.meanR - domR, c.meanG - domG, c.meanB - domB);
      const lumDiffDom = Math.abs(c.meanLum - domLum);
      const isColorOutlier = refComps.length > 0 && colorDiffDom > 65 && lumDiffDom > 50;

      if (isLongThinHoriz || isLongThinVert || isHollowFrame || isEdgeFrame || isColorOutlier) {
        if (isLongThinHoriz || isLongThinVert || isHollowFrame || isEdgeFrame) for (const pixel of c.pixels) decorationMask[pixel] = 1;
        rejectedNonTextArea += c.area;
        continue;
      }
      if (c.area >= 4) {
        keptComps.push(c);
        for (let k = 0; k < c.pixels.length; k++) cleanMask[c.pixels[k]] = 1;
        strokeCount += c.area;
      }
    }

    // Also absorb tiny 2-3px ink-colored specks near kept text components
    if (keptComps.length > 0) {
      let tMinX = rw, tMaxX = 0, tMinY = rh, tMaxY = 0;
      for (const c of keptComps) {
        if (c.minX < tMinX) tMinX = c.minX;
        if (c.maxX > tMaxX) tMaxX = c.maxX;
        if (c.minY < tMinY) tMinY = c.minY;
        if (c.maxY > tMaxY) tMaxY = c.maxY;
      }
      for (const c of components) {
        if (c.area >= 4) continue;
        const nearText = c.maxX >= tMinX - 14 && c.minX <= tMaxX + 14 && c.maxY >= tMinY - 14 && c.minY <= tMaxY + 14;
        const colorDiffDom = Math.hypot(c.meanR - domR, c.meanG - domG, c.meanB - domB);
        if (nearText && colorDiffDom <= 55) {
          for (let k = 0; k < c.pixels.length; k++) cleanMask[c.pixels[k]] = 1;
          strokeCount += c.area;
        }
      }
    }

    strokeCount -= pruneFarInk(components, cleanMask);
    if (!strokeCount) return { outCanvas: null, patchRect: null, useNew: false, metrics: { strokePct: 0, forbiddenRegions: detectedRules.regions } };

    // Obstacle mask = high-contrast non-bg pixels NOT in cleanMask (e.g. stick figure, borders)
    const obstacleMask = new Uint8Array(nPix);
    for (let i = 0; i < nPix; i++) {
      if (contrastMask[i] && !cleanMask[i]) obstacleMask[i] = 1;
    }

    // Measure original stroke thickness using BOTH horizontal & vertical runs (take smaller to avoid horizontal-bar bias)
    const hRuns = [], vRuns = [];
    for (let y = 0; y < rh; y++) {
      let run = 0;
      for (let x = 0; x < rw; x++) {
        if (cleanMask[y * rw + x]) run++;
        else if (run > 0) { hRuns.push(run); run = 0; }
      }
      if (run > 0) hRuns.push(run);
    }
    for (let x = 0; x < rw; x++) {
      let run = 0;
      for (let y = 0; y < rh; y++) {
        if (cleanMask[y * rw + x]) run++;
        else if (run > 0) { vRuns.push(run); run = 0; }
      }
      if (run > 0) vRuns.push(run);
    }
    hRuns.sort((a, b) => a - b);
    vRuns.sort((a, b) => a - b);
    const medH = hRuns.length > 0 ? hRuns[Math.floor(hRuns.length * 0.45)] : 2;
    const medV = vRuns.length > 0 ? vRuns[Math.floor(vRuns.length * 0.45)] : 2;
    const medianRun = Math.min(medH, medV);
    let inferredWeight = 400;
    if (medianRun >= 4.0) inferredWeight = 700;
    else if (medianRun >= 3.0) inferredWeight = 600;
    else if (medianRun >= 2.2) inferredWeight = 500;

    // Sample true ink color from ERODED stroke core (top 10% highest-contrast interior pixels)
    const coreSamples = [];
    for (let y = 1; y < rh - 1; y++) {
      for (let x = 1; x < rw - 1; x++) {
        const i = y * rw + x;
        if (!cleanMask[i]) continue;
        const isInterior = cleanMask[i - 1] && cleanMask[i + 1] && cleanMask[i - rw] && cleanMask[i + rw];
        if (isInterior) {
          const p = i * 4;
          const dist = Math.hypot(data[p] - localBgR[i], data[p + 1] - localBgG[i], data[p + 2] - localBgB[i]);
          coreSamples.push({ dist, y, r: data[p], g: data[p + 1], b: data[p + 2] });
        }
      }
    }
    if (coreSamples.length < 12) {
      coreSamples.length = 0;
      for (let i = 0; i < nPix; i++) {
        if (cleanMask[i]) {
          const p = i * 4;
          const dist = Math.hypot(data[p] - localBgR[i], data[p + 1] - localBgG[i], data[p + 2] - localBgB[i]);
          coreSamples.push({ dist, y: (i / rw) | 0, r: data[p], g: data[p + 1], b: data[p + 2] });
        }
      }
      coreSamples.sort((a, b) => b.dist - a.dist);
      coreSamples.length = Math.min(coreSamples.length, Math.max(4, Math.floor(coreSamples.length * 0.10)));
    } else {
      coreSamples.sort((a, b) => b.dist - a.dist);
      coreSamples.length = Math.max(4, Math.floor(coreSamples.length * 0.20));
    }

    let sampledFgHex = cue.fgHex;
    let fgTopHex = sampledFgHex, fgBotHex = sampledFgHex;
    if (coreSamples.length >= 4) {
      const midSample = coreSamples[Math.floor(coreSamples.length * 0.25)];
      sampledFgHex = toHex(midSample.r, midSample.g, midSample.b);
      // Sample vertical gradient from eroded interior pixels, taking highest-contrast core per slice
      const gradPool = [];
      for (let y = 1; y < rh - 1; y++) {
        for (let x = 1; x < rw - 1; x++) {
          const i = y * rw + x;
          if (!cleanMask[i] || !cleanMask[i - 1] || !cleanMask[i + 1] || !cleanMask[i - rw] || !cleanMask[i + rw]) continue;
          const p = i * 4;
          const dist = Math.hypot(data[p] - localBgR[i], data[p + 1] - localBgG[i], data[p + 2] - localBgB[i]);
          gradPool.push({ dist, y, r: data[p], g: data[p + 1], b: data[p + 2] });
        }
      }
      const usePool = gradPool;
      if (usePool.length >= 8) {
        const avgSlice = (arr) => {
          const core = [...arr].sort((a, b) => b.dist - a.dist).slice(0, Math.max(1, Math.ceil(arr.length * 0.5)));
          let sr = 0, sg = 0, sb = 0;
          for (const s of core) { sr += s.r; sg += s.g; sb += s.b; }
          return [sr / core.length, sg / core.length, sb / core.length];
        };
        const rowCounts = new Int32Array(rh);
        for (const s of usePool) rowCounts[s.y]++;
        const bands = [];
        let bStart = -1;
        for (let y = 0; y < rh; y++) {
          if (rowCounts[y] > 0) { if (bStart < 0) bStart = y; }
          else if (bStart >= 0) { bands.push([bStart, y - 1]); bStart = -1; }
        }
        if (bStart >= 0) bands.push([bStart, rh - 1]);
        const validBands = bands.filter(([y0, y1]) => (y1 - y0 + 1) >= 4);
        const topSamples = [], botSamples = [];
        if (validBands.length >= 2) {
          for (const [y0, y1] of validBands) {
            const sub = usePool.filter((s) => s.y >= y0 && s.y <= y1).sort((a, b) => a.y - b.y);
            if (sub.length < 4) continue;
            const k = Math.max(1, Math.floor(sub.length * 0.18));
            topSamples.push(avgSlice(sub.slice(0, k)));
            botSamples.push(avgSlice(sub.slice(sub.length - k)));
          }
        }
        let tr, tg, tb, br, bgc, bb;
        if (topSamples.length >= 2) {
          const med = (arr, idx) => { const s = arr.map((v) => v[idx]).sort((a, b) => a - b); return s[s.length >> 1]; };
          tr = med(topSamples, 0); tg = med(topSamples, 1); tb = med(topSamples, 2);
          br = med(botSamples, 0); bgc = med(botSamples, 1); bb = med(botSamples, 2);
        } else {
          const byY = usePool.sort((a, b) => a.y - b.y);
          const slice = Math.max(2, Math.floor(byY.length * 0.18));
          [tr, tg, tb] = avgSlice(byY.slice(0, slice));
          [br, bgc, bb] = avgSlice(byY.slice(byY.length - slice));
        }
        if (Math.hypot(tr - br, tg - bgc, tb - bb) >= 22) {
          fgTopHex = toHex(tr, tg, tb);
          fgBotHex = toHex(br, bgc, bb);
        } else {
          fgTopHex = fgBotHex = sampledFgHex;
        }
      }
    }

    // Dilate cleanMask gently (<= sqrt(2) px) to remove anti-aliased fringe without blotchiness
    const inpaintMask = new Uint8Array(nPix);
    for (let y = 0; y < rh; y++) {
      for (let x = 0; x < rw; x++) {
        if (!cleanMask[y * rw + x]) continue;
        for (let dy = -1; dy <= 1; dy++) {
          for (let dx = -1; dx <= 1; dx++) {
            if (dx * dx + dy * dy > ALGO_PARAMS.dilateRadiusSq) continue;
            const nx = x + dx, ny = y + dy;
            if (nx >= 0 && nx < rw && ny >= 0 && ny < rh) {
              inpaintMask[ny * rw + nx] = 1;
            }
          }
        }
      }
    }

    if (isChromaticInk) {
      expandChromaticMask(inpaintMask, cleanMask, rw, rh, data, localBgR, localBgG, localBgB, fgDr, fgDg, fgDb, fgChroma);
    }

    // Preserve detected rules even where they touch ink or its expanded fringe.
    for (let i = 0; i < nPix; i++) if (detectedRules.mask[i]) inpaintMask[i] = 0;

    // Fill small enclosed holes inside inpaintMask (thick stroke cores where localBg was contaminated)
    const holeVis = new Uint8Array(nPix);
    for (let i = 0; i < nPix; i++) {
      if (inpaintMask[i] || holeVis[i] || detectedRules.mask[i]) continue;
      let head = 0, tail = 0, touchesBorder = false;
      queue[tail++] = i;
      holeVis[i] = 1;
      while (head < tail) {
        const cur = queue[head++];
        const cx = cur % rw, cy = (cur / rw) | 0;
        if (cx === 0 || cx === rw - 1 || cy === 0 || cy === rh - 1) touchesBorder = true;
        for (const [dx, dy] of [[-1, 0], [1, 0], [0, -1], [0, 1]]) {
          const nx = cx + dx, ny = cy + dy;
          if (nx < 0 || nx >= rw || ny < 0 || ny >= rh) continue;
          const ni = ny * rw + nx;
          if (!inpaintMask[ni] && !holeVis[ni] && !detectedRules.mask[ni]) {
            holeVis[ni] = 1;
            queue[tail++] = ni;
          }
        }
      }
      if (!touchesBorder && tail <= 128) {
        for (let k = 0; k < tail; k++) inpaintMask[queue[k]] = 1;
      }
    }

    // Refine obstacleMask: exclude inpaintMask (anti-aliased fringe) & tiny <16px specks
    const obsRaw = new Uint8Array(nPix);
    for (let i = 0; i < nPix; i++) {
      if (contrastMask[i] && !inpaintMask[i]) obsRaw[i] = 1;
    }
    obstacleMask.fill(0);
    const obsVis = new Uint8Array(nPix);
    for (let i = 0; i < nPix; i++) {
      if (!obsRaw[i] || obsVis[i]) continue;
      let head = 0, tail = 0;
      queue[tail++] = i;
      obsVis[i] = 1;
      while (head < tail) {
        const cur = queue[head++];
        const cx = cur % rw, cy = (cur / rw) | 0;
        for (let dy = -1; dy <= 1; dy++) {
          for (let dx = -1; dx <= 1; dx++) {
            if (dx === 0 && dy === 0) continue;
            const nx = cx + dx, ny = cy + dy;
            if (nx < 0 || nx >= rw || ny < 0 || ny >= rh) continue;
            const ni = ny * rw + nx;
            if (obsRaw[ni] && !obsVis[ni]) { obsVis[ni] = 1; queue[tail++] = ni; }
          }
        }
      }
      if (tail >= 16) {
        for (let k = 0; k < tail; k++) obstacleMask[queue[k]] = 1;
      }
    }

    for (let i = 0; i < nPix; i++) if (detectedRules.mask[i]) obstacleMask[i] = 1;

    // Background uniformity & raw clutter stats on unmasked pixels (!inpaintMask, including pattern/obstacles)
    const residuals = [];
    const rawColorDists = [];
    let edgeHits = 0, edgeSamples = 0;
    const medBgR = localBgR[Math.floor(nPix / 2)], medBgG = localBgG[Math.floor(nPix / 2)], medBgB = localBgB[Math.floor(nPix / 2)];
    for (let y = 0; y < rh - 1; y++) {
      for (let x = 0; x < rw - 1; x++) {
        const i = y * rw + x;
        if (inpaintMask[i]) continue;
        const p = i * 4;
        const lum = rgbLuma(data[p], data[p + 1], data[p + 2]);
        const bLum = rgbLuma(localBgR[i], localBgG[i], localBgB[i]);
        if (!obstacleMask[i]) residuals.push(Math.abs(lum - bLum));
        rawColorDists.push(Math.hypot(data[p] - medBgR, data[p + 1] - medBgG, data[p + 2] - medBgB));
        const pR = (i + 1) * 4, pD = (i + rw) * 4;
        const gx = Math.abs(lum - rgbLuma(data[pR], data[pR + 1], data[pR + 2]));
        const gy = Math.abs(lum - rgbLuma(data[pD], data[pD + 1], data[pD + 2]));
        if (gx + gy > 20) edgeHits++;
        edgeSamples++;
      }
    }
    residuals.sort((a, b) => a - b);
    const bgMad = residuals.length > 0 ? residuals[Math.floor(residuals.length * 0.5)] : 30;
    const bgP85 = residuals.length > 0 ? residuals[Math.floor(residuals.length * 0.85)] : 40;
    const edgeDensity = edgeSamples > 0 ? edgeHits / edgeSamples : 1;
    const rawDistMean = rawColorDists.length > 0 ? rawColorDists.reduce((a, b) => a + b, 0) / rawColorDists.length : 50;

    // Step 3: Inpaint masked pixels (onion-peel + harmonic + real local texture transfer)
    const outData = new Uint8ClampedArray(data);
    const filled = new Uint8Array(nPix);
    for (let i = 0; i < nPix; i++) filled[i] = inpaintMask[i] ? 0 : 1;

    let remaining = 1, safety = 0;
    while (remaining > 0 && safety < 40) {
      remaining = 0;
      safety++;
      const nextFilled = [];
      for (let y = 0; y < rh; y++) {
        for (let x = 0; x < rw; x++) {
          const i = y * rw + x;
          if (filled[i]) continue;
          let sumW = 0, sumR = 0, sumG = 0, sumB = 0;
          for (let dy = -2; dy <= 2; dy++) {
            for (let dx = -2; dx <= 2; dx++) {
              if (dx === 0 && dy === 0) continue;
              const nx = x + dx, ny = y + dy;
              if (nx < 0 || nx >= rw || ny < 0 || ny >= rh) continue;
              const ni = ny * rw + nx;
              if (!filled[ni]) continue;
              const w = 1 / (dx * dx + dy * dy);
              const np = ni * 4;
              sumW += w;
              sumR += outData[np] * w;
              sumG += outData[np + 1] * w;
              sumB += outData[np + 2] * w;
            }
          }
          if (sumW > 0) nextFilled.push([i, sumR / sumW, sumG / sumW, sumB / sumW]);
          else remaining++;
        }
      }
      if (nextFilled.length === 0) break;
      for (const [i, r, g, b] of nextFilled) {
        const p = i * 4;
        outData[p] = r; outData[p + 1] = g; outData[p + 2] = b;
        filled[i] = 1;
      }
    }

    for (let pass = 0; pass < ALGO_PARAMS.inpaintPasses; pass++) {
      for (let y = 1; y < rh - 1; y++) {
        for (let x = 1; x < rw - 1; x++) {
          const i = y * rw + x;
          if (!inpaintMask[i]) continue;
          const p = i * 4;
          const pL = (i - 1) * 4, pR = (i + 1) * 4, pU = (i - rw) * 4, pD = (i + rw) * 4;
          outData[p]     = (outData[pL]     + outData[pR]     + outData[pU]     + outData[pD]) * 0.25;
          outData[p + 1] = (outData[pL + 1] + outData[pR + 1] + outData[pU + 1] + outData[pD + 1]) * 0.25;
          outData[p + 2] = (outData[pL + 2] + outData[pR + 2] + outData[pU + 2] + outData[pD + 2]) * 0.25;
        }
      }
    }

    // Subtle local grain matched to bgMad
    const rng = mulberry32(rw * 131 + rh * 17);
    const grainAmp = Math.min(3.5, bgMad * 0.55);
    for (let i = 0; i < nPix; i++) {
      if (!inpaintMask[i]) continue;
      const p = i * 4;
      const noise = (rng() + rng() - 1) * grainAmp;
      outData[p]     = clamp(outData[p] + noise, 0, 255);
      outData[p + 1] = clamp(outData[p + 1] + noise, 0, 255);
      outData[p + 2] = clamp(outData[p + 2] + noise, 0, 255);
    }

    // Measure post-inpaint residual & boundary continuity
    let postDiffSum = 0, postCount = 0;
    let ringResidueHits = 0, ringCount = 0;
    for (let y = 1; y < rh - 1; y++) {
      for (let x = 1; x < rw - 1; x++) {
        const i = y * rw + x;
        const p = i * 4;
        const lum = rgbLuma(outData[p], outData[p + 1], outData[p + 2]);
        const bLum = rgbLuma(localBgR[i], localBgG[i], localBgB[i]);
        if (inpaintMask[i]) {
          postDiffSum += Math.abs(lum - bLum);
          postCount++;
        } else if (inpaintMask[i-1] || inpaintMask[i+1] || inpaintMask[i-rw] || inpaintMask[i+rw]) {
          ringCount++;
          const signed = fgIsDarker ? (bLum - lum) : (lum - bLum);
          if (signed > ALGO_PARAMS.lumContrastMin * 0.85) ringResidueHits++;
        }
      }
    }
    const postResidual = postCount > 0 ? postDiffSum / postCount : 0;
    const residueRatio = ringCount > 0 ? ringResidueHits / ringCount : 0;

    // Step 4: Auto-infer tilt angle, line count, alignment, and quadratic curve
    const pts = [];
    for (let y = 0; y < rh; y++) {
      for (let x = 0; x < rw; x++) {
        if (cleanMask[y * rw + x]) pts.push(x, y);
      }
    }

    let bestAngleDeg = 0, bestEnergy = -1;
    const cx0 = rw / 2, cy0 = rh / 2;
    const histSize = Math.ceil(Math.hypot(rw, rh)) + 4;
    const hist = new Float32Array(histSize);

    if (pts.length >= 20) {
      for (let deg = ALGO_PARAMS.angleMinDeg; deg <= ALGO_PARAMS.angleMaxDeg; deg += ALGO_PARAMS.angleStepDeg) {
        const rad = -deg * Math.PI / 180;
        const cosA = Math.cos(rad), sinA = Math.sin(rad);
        hist.fill(0);
        for (let k = 0; k < pts.length; k += 2) {
          const dx = pts[k] - cx0, dy = pts[k + 1] - cy0;
          const ryRot = dx * sinA + dy * cosA + histSize / 2;
          hist[clamp(Math.round(ryRot), 0, histSize - 1)] += 1;
        }
        let energy = 0;
        for (let b = 0; b < histSize; b++) energy += hist[b] * hist[b];
        if (energy > bestEnergy) {
          bestEnergy = energy;
          bestAngleDeg = deg;
        }
      }
    }

    const radBest = -bestAngleDeg * Math.PI / 180;
    const cosB = Math.cos(radBest), sinB = Math.sin(radBest);
    let minU = Infinity, maxU = -Infinity, minV = Infinity, maxV = -Infinity;
    const rotPtsU = [], rotPtsV = [];
    for (let k = 0; k < pts.length; k += 2) {
      const dx = pts[k] - cx0, dy = pts[k + 1] - cy0;
      const u = dx * cosB - dy * sinB;
      const v = dx * sinB + dy * cosB;
      rotPtsU.push(u); rotPtsV.push(v);
      if (u < minU) minU = u;
      if (u > maxU) maxU = u;
      if (v < minV) minV = v;
      if (v > maxV) maxV = v;
    }

    // Auto-detect number of lines & alignment from vertical projection at bestAngleDeg
    const vSpan = Math.max(1, Math.ceil(maxV - minV + 1));
    const vProj = new Float32Array(vSpan);
    for (let k = 0; k < rotPtsV.length; k++) {
      const bin = clamp(Math.floor(rotPtsV[k] - minV), 0, vSpan - 1);
      vProj[bin] += 1;
    }
    const maxVProj = Math.max(...vProj, 1);
    const lineBands = [];
    let inBand = false, bandStart = 0;
    for (let b = 0; b < vSpan; b++) {
      const active = vProj[b] >= maxVProj * 0.12;
      if (active && !inBand) { inBand = true; bandStart = b; }
      else if (!active && inBand) {
        if (b - bandStart >= 4) lineBands.push([minV + bandStart, minV + b - 1]);
        inBand = false;
      }
    }
    if (inBand && vSpan - bandStart >= 4) lineBands.push([minV + bandStart, minV + vSpan - 1]);
    mergeTailBands(lineBands, rotPtsV, minV, maxV);
    const inferredLineCount = Math.max(1, lineBands.length);

    let inferredAlign = 'center';
    if (inferredLineCount >= 2) {
      const lineStats = lineBands.map(([vLo, vHi]) => {
        let lMinU = Infinity, lMaxU = -Infinity;
        for (let k = 0; k < rotPtsV.length; k++) {
          if (rotPtsV[k] >= vLo && rotPtsV[k] <= vHi) {
            if (rotPtsU[k] < lMinU) lMinU = rotPtsU[k];
            if (rotPtsU[k] > lMaxU) lMaxU = rotPtsU[k];
          }
        }
        return { left: lMinU, center: (lMinU + lMaxU) * 0.5 };
      });
      const leftSpread = Math.max(...lineStats.map(s => s.left)) - Math.min(...lineStats.map(s => s.left));
      const centerSpread = Math.max(...lineStats.map(s => s.center)) - Math.min(...lineStats.map(s => s.center));
      if (leftSpread < 10 && centerSpread > leftSpread * 1.4) inferredAlign = 'left';
    }

    // Direct quadratic centerline fit for 1-line text (captures curve even if curved!)
    let curveSagitta = 0, curveSlopeB = 0;
    if (inferredLineCount === 1 && rotPtsU.length >= 40 && (maxU - minU) > 30) {
      const bins = 8;
      const binU = [], binV = [];
      const spanU = maxU - minU;
      const midU = (minU + maxU) * 0.5;
      const midV = (minV + maxV) * 0.5;
      for (let b = 0; b < bins; b++) {
        const uLo = minU + (b / bins) * spanU;
        const uHi = minU + ((b + 1) / bins) * spanU;
        const vs = [];
        for (let k = 0; k < rotPtsU.length; k++) {
          if (rotPtsU[k] >= uLo && rotPtsU[k] <= uHi) vs.push(rotPtsV[k]);
        }
        if (vs.length >= 4) {
          vs.sort((a, b) => a - b);
          binU.push((uLo + uHi) * 0.5 - midU);
          binV.push(vs[Math.floor(vs.length * 0.5)] - midV);
        }
      }
      if (binU.length >= 5) {
        // Fit v = a*u^2 + b*u + c (3x3 normal equations)
        let s0=binU.length, s1=0, s2=0, s3=0, s4=0, sv=0, suv=0, su2v=0;
        for (let i = 0; i < binU.length; i++) {
          const u = binU[i], v = binV[i], u2 = u*u;
          s1 += u; s2 += u2; s3 += u2*u; s4 += u2*u2;
          sv += v; suv += u*v; su2v += u2*v;
        }
        // Solve 3x3 Gaussian elimination
        const M = [
          [s4, s3, s2, su2v],
          [s3, s2, s1, suv],
          [s2, s1, s0, sv]
        ];
        for (let r = 0; r < 3; r++) {
          let piv = r;
          for (let r2 = r + 1; r2 < 3; r2++) if (Math.abs(M[r2][r]) > Math.abs(M[piv][r])) piv = r2;
          [M[r], M[piv]] = [M[piv], M[r]];
          if (Math.abs(M[r][r]) < 1e-8) continue;
          for (let r2 = 0; r2 < 3; r2++) {
            if (r2 === r) continue;
            const f = M[r2][r] / M[r][r];
            for (let c = r; c < 4; c++) M[r2][c] -= f * M[r][c];
          }
        }
        const aCoef = Math.abs(M[0][0]) > 1e-8 ? M[0][3] / M[0][0] : 0;
        const bCoef = Math.abs(M[1][1]) > 1e-8 ? M[1][3] / M[1][1] : 0;
        const halfW = spanU * 0.5;
        const sag = aCoef * halfW * halfW;
        if (validCurve(sag, spanU)) {
          curveSagitta = sag;
          curveSlopeB = bCoef;
        }
      }
    }

    // Step 5: Detect safe background bounds across FULL height/width of text block
    const textCenterU = (minU + maxU) * 0.5;
    const textCenterV = (minV + maxV) * 0.5;
    const textCenterX = rx + cx0 + textCenterU * cosB + textCenterV * sinB;
    const textCenterY = ry + cy0 - textCenterU * sinB + textCenterV * cosB;

    const cIdx = clamp(Math.round(textCenterY - ry), 0, rh - 1) * rw + clamp(Math.round(textCenterX - rx), 0, rw - 1);
    const refBgR = localBgR[cIdx], refBgG = localBgG[cIdx], refBgB = localBgB[cIdx];

    function scanSafeDistBand(du, dv, perpU, perpV, halfSpan, maxSteps) {
      let minSafe = maxSteps;
      const offsets = [-halfSpan, -halfSpan * 0.5, 0, halfSpan * 0.5, halfSpan];
      for (const off of offsets) {
        const ox = textCenterX + perpU * off;
        const oy = textCenterY + perpV * off;
        let raySafe = 0;
        for (let s = 2; s <= maxSteps; s += 2) {
          const px = Math.round(ox + du * s);
          const py = Math.round(oy + dv * s);
          if (px < 3 || px >= W - 3 || py < 3 || py >= H - 3) break;
          const lx = px - rx, ly = py - ry;
          const inRoi = (lx >= 0 && lx < rw && ly >= 0 && ly < rh);
          if (inRoi && obstacleMask[ly * rw + lx]) break;
          const isStroke = inRoi && (cleanMask[ly * rw + lx] || inpaintMask[ly * rw + lx]);
          if (!isStroke) {
            const fp = (py * W + px) * 4;
            const distRef = Math.hypot(fullImg[fp] - refBgR, fullImg[fp + 1] - refBgG, fullImg[fp + 2] - refBgB);
            if (distRef > 38) break;
          }
          raySafe = s;
        }
        if (raySafe < minSafe) minSafe = raySafe;
      }
      return minSafe;
    }

    const ux = cosB, uy = -sinB;
    const vx = sinB, vy = cosB;
    const halfTextH = Math.max(6, (maxV - minV) * 0.45);
    const halfTextW = Math.max(12, (maxU - minU) * 0.45);
    const safeLeft = scanSafeDistBand(-ux, -uy, vx, vy, halfTextH, Math.round(W * 0.35));
    const safeRight = scanSafeDistBand(ux, uy, vx, vy, halfTextH, Math.round(W * 0.35));
    const safeUp = scanSafeDistBand(-vx, -vy, ux, uy, halfTextW, Math.round(H * 0.25));
    const safeDown = scanSafeDistBand(vx, vy, ux, uy, halfTextW, Math.round(H * 0.25));

    let obstacleSafeDown = safeDown;
    for (let u = minU - 4; u <= maxU + 4; u += 4) {
      for (let v = textCenterV + 4; v <= rh; v += 2) {
        const lx = Math.round(cx0 + u * cosB + v * sinB);
        const ly = Math.round(cy0 - u * sinB + v * cosB);
        if (lx >= 0 && lx < rw && ly >= 0 && ly < rh && obstacleMask[ly * rw + lx]) {
          obstacleSafeDown = Math.min(obstacleSafeDown, Math.max(4, v - textCenterV - 3));
          break;
        }
      }
    }

    const maxAvailH = Math.max(16, Math.min(safeUp + obstacleSafeDown - 6, Math.max((maxV - minV) * 1.35, safeUp + obstacleSafeDown - 8)));

    // Compute font sizing & punctuation-first line wrapping
    const tmpCtx = makeCanvas(10, 10).getContext('2d');
    const classifyRgba = classifyCanvas ? classifyCanvas.getContext('2d').getImageData(0, 0, classifyCanvas.width, classifyCanvas.height).data : data;
    const classifyW = classifyCanvas ? classifyCanvas.width : rw;
    const classifyH = classifyCanvas ? classifyCanvas.height : rh;
    const fontClass = classifyFontStyleFromRgba(classifyRgba, classifyW, classifyH, cue.fgHex, cue.bgHex, curveSagitta, maxU - minU, cue.fontStyle);
    const inferredFont = fontClass.fontStyle;
    const fontConfidence = fontClass.confidence;
    const activeStyle = cue.fontOverride && cue.fontOverride !== 'auto' ? cue.fontOverride : inferredFont;
    inferredWeight = resolveSignWeight(activeStyle, inferredWeight);
    const fontFamily = pickFontFamily(activeStyle);
    const rawWords = cue.translated.split(/\s+/);

    function wrapWithPunctuation(fontPx, maxW, targetLines) {
      if (!rawWords.length) return [''];
      tmpCtx.font = `${inferredWeight} ${fontPx}px ${fontFamily}`;
      if (targetLines === 1) return [cue.translated];
      if (targetLines === 2) {
        // 1. Prioritize breaking after punctuation (. ! ? · , ;)
        let bestPunct = null, bestPunctRank = -1, bestPunctDiff = Infinity;
        for (let i = 1; i < rawWords.length; i++) {
          const prev = rawWords[i - 1];
          const cur = rawWords[i];
          let rank = 0;
          let l1Words = rawWords.slice(0, i);
          let l2Words = rawWords.slice(i);
          if (cur === '·') {
            rank = 3;
            l2Words = rawWords.slice(i + 1); // drop '·' when breaking at '·'
          } else if (/[.!?]$/.test(prev)) {
            rank = 3;
          } else if (prev.endsWith('·')) {
            rank = 3;
            l1Words = [...rawWords.slice(0, i - 1), prev.slice(0, -1)]; // drop trailing '·'
          } else if (/[,;]$/.test(prev)) {
            rank = 2;
          }
          if (rank === 0 || l2Words.length === 0) continue;
          const l1 = l1Words.join(' ').trim();
          const l2 = l2Words.join(' ').trim();
          const w1 = tmpCtx.measureText(l1).width;
          const w2 = tmpCtx.measureText(l2).width;
          if (w1 <= maxW && w2 <= maxW) {
            const diff = Math.abs(w1 - w2);
            if (rank > bestPunctRank || (rank === bestPunctRank && diff < bestPunctDiff)) {
              bestPunctRank = rank;
              bestPunctDiff = diff;
              bestPunct = [l1, l2];
            }
          }
        }
        if (bestPunct) return bestPunct;

        // 2. Balanced word split fallback
        let bestSplit = null, bestDiff = Infinity;
        for (let i = 1; i < rawWords.length; i++) {
          const l1 = rawWords.slice(0, i).join(' ');
          const l2 = rawWords.slice(i).join(' ');
          const w1 = tmpCtx.measureText(l1).width;
          const w2 = tmpCtx.measureText(l2).width;
          if (w1 <= maxW && w2 <= maxW) {
            const diff = Math.abs(w1 - w2);
            if (diff < bestDiff) { bestDiff = diff; bestSplit = [l1, l2]; }
          }
        }
        if (bestSplit) return bestSplit;
      }
      // Greedy fallback for 3+ lines
      const lines = [];
      let line = '';
      for (const w of rawWords) {
        if (w === '·' && line) { lines.push(line); line = ''; continue; }
        const test = line ? line + ' ' + w : w;
        if (tmpCtx.measureText(test).width <= maxW) line = test;
        else { if (line) lines.push(line); line = w; }
      }
      if (line) lines.push(line);
      return lines;
    }

    const origLineH = (maxV - minV) / inferredLineCount;
    const origHalfW = (maxU - minU) * 0.5;
    let fontSize = ALGO_PARAMS.minReadableFontPx;
    let finalLines = [cue.translated];
    let foundFit = false;
    let bestLayoutScore = -1;

    for (const tryLines of [inferredLineCount, inferredLineCount + 1, inferredLineCount + 2]) {
      let fs = Math.min(24, origLineH * 1.04, Math.max(ALGO_PARAMS.minReadableFontPx, maxAvailH / (tryLines * 1.15)));
      while (fs >= ALGO_PARAMS.minReadableFontPx) {
        const sidePad = Math.max(4, 0.5 * fs);
        const safeW = Math.max(30, (safeLeft + safeRight) - 2 * sidePad);
        const wrapped = wrapWithPunctuation(fs, safeW, tryLines);
        tmpCtx.font = `${inferredWeight} ${fs}px ${fontFamily}`;
        const widest = Math.max(...wrapped.map(l => tmpCtx.measureText(l).width));
        const totalH = wrapped.length * fs * 1.18;
        if (widest <= safeW && totalH <= maxAvailH) {
          const sameLineBonus = (tryLines === inferredLineCount && fs >= ALGO_PARAMS.minReadableFontPx) ? 12 : 0;
          const layoutPriority = fs + sameLineBonus;
          if (layoutPriority > bestLayoutScore) {
            bestLayoutScore = layoutPriority;
            fontSize = fs;
            finalLines = wrapped;
            foundFit = true;
          }
          break;
        }
        fs -= 0.5;
      }
    }
    if (!foundFit) {
      fontSize = ALGO_PARAMS.minReadableFontPx;
      const sidePad = Math.max(4, 0.5 * fontSize);
      const safeW = Math.max(30, (safeLeft + safeRight) - 2 * sidePad);
      finalLines = wrapWithPunctuation(fontSize, safeW, inferredLineCount + 2);
    }

    let sentencePreferred = false;
    if (foundFit && inferredLineCount === 2) {
      const sentenceBreak = rawWords.findIndex((word, index) => index < rawWords.length - 1 && /[.!?]$/.test(word));
      if (sentenceBreak >= 0) {
        const sentences = [rawWords.slice(0, sentenceBreak + 1).join(' '), rawWords.slice(sentenceBreak + 1).join(' ')];
        for (let size = fontSize; size >= fontSize * 0.75; size -= 0.5) {
          tmpCtx.font = `${inferredWeight} ${size}px ${fontFamily}`;
          const width = Math.max(...sentences.map(line => tmpCtx.measureText(line).width));
          const available = Math.max(30, safeLeft + safeRight - 2 * Math.max(4, 0.5 * size));
          if (width <= available && 2 * size * 1.18 <= maxAvailH) {
            fontSize = size;
            finalLines = sentences;
            sentencePreferred = true;
            break;
          }
        }
      }
    }

    // Compute exact horizontal placement inside [-safeLeft + sidePad, +safeRight - sidePad]
    const sidePad = Math.max(4, 0.5 * fontSize);
    tmpCtx.font = `${inferredWeight} ${fontSize}px ${fontFamily}`;
    let renderedW = Math.max(...finalLines.map(l => tmpCtx.measureText(l).width));
    const safeMinU = -safeLeft + sidePad;
    const safeMaxU = safeRight - sidePad;
    let blockCenterU = 0;
    let blockLeftU = -renderedW * 0.5;
    if (inferredAlign === 'left') {
      blockLeftU = clamp(-origHalfW, safeMinU, Math.max(safeMinU, safeMaxU - renderedW));
      blockCenterU = blockLeftU + renderedW * 0.5;
    } else {
      blockCenterU = clamp(0, safeMinU + renderedW * 0.5, Math.max(safeMinU + renderedW * 0.5, safeMaxU - renderedW * 0.5));
      blockLeftU = blockCenterU - renderedW * 0.5;
    }
    // Vertical placement inside [-safeUp + 3, +obstacleSafeDown - 3]
    const originalLineSpacing = lineBands.length === 2 ? (lineBands[1][0] + lineBands[1][1] - lineBands[0][0] - lineBands[0][1]) * 0.5 : 0;
    let lineAdvance = sentencePreferred ? Math.max(fontSize * 1.18, Math.min(originalLineSpacing, maxAvailH - fontSize)) : fontSize * 1.18;
    const totalTextH = sentencePreferred ? fontSize + (finalLines.length - 1) * lineAdvance : finalLines.length * fontSize * 1.18;
    let blockCenterV = clamp(0, -safeUp + 3 + totalTextH * 0.5, Math.max(-safeUp + 3 + totalTextH * 0.5, obstacleSafeDown - 3 - totalTextH * 0.5));

    // Helper: render text onto any 2D context with given offset & size
    function drawTranslatedText(ctx, centerOffsetU, leftOffsetU, centerOffsetV, lines, fSize, forceCenter) {
      ctx.save();
      ctx.translate(textCenterX, textCenterY);
      ctx.rotate(bestAngleDeg * Math.PI / 180);
      const lineH = sentencePreferred && lines.length === 2 && fSize === fontSize ? lineAdvance : fSize * 1.18;
      const startY = centerOffsetV - lineH * (lines.length - 1) / 2;
      if (fgTopHex !== fgBotHex) {
        const gTop = startY - fSize * 0.55;
        const gBot = startY + (lines.length - 1) * lineH + fSize * 0.55;
        const grad = ctx.createLinearGradient(0, gTop, 0, gBot);
        grad.addColorStop(0, fgTopHex);
        grad.addColorStop(1, fgBotHex);
        ctx.fillStyle = grad;
      } else {
        ctx.fillStyle = sampledFgHex;
      }
      ctx.globalAlpha = 0.96;
      ctx.textBaseline = 'middle';
      ctx.font = `${inferredWeight} ${fSize}px ${fontFamily}`;

      if (lines.length === 1 && Math.abs(curveSagitta) >= 1.5) {
        const text = lines[0];
        const totW = ctx.measureText(text).width;
        const halfW = totW * 0.5;
        let curX = centerOffsetU - halfW;
        ctx.textAlign = 'center';
        for (const ch of Array.from(text)) {
          const cw = ctx.measureText(ch).width;
          const midX = curX + cw * 0.5;
          const norm = halfW > 0 ? (midX - centerOffsetU) / halfW : 0;
          const dy = curveSagitta * (norm * norm - 0.35) + curveSlopeB * (midX - centerOffsetU);
          const slope = (halfW > 0 ? (2 * curveSagitta * norm) / halfW : 0) + curveSlopeB;
          ctx.save();
          ctx.translate(midX, startY + dy);
          ctx.rotate(Math.atan(slope));
          ctx.fillText(ch, 0, 0);
          ctx.restore();
          curX += cw;
        }
      } else {
        const align = forceCenter ? 'center' : inferredAlign;
        ctx.textAlign = align;
        const drawX = align === 'left' ? leftOffsetU : centerOffsetU;
        lines.forEach((line, idx) => {
          ctx.fillText(line, drawX, startY + idx * lineH);
        });
      }
      ctx.restore();
    }

    const placementClass = new Uint8Array(W * H);
    for (let y = 0; y < H; y++) {
      for (let x = 0; x < W; x++) {
        const lx = x - rx, ly = y - ry;
        const inRoi = lx >= 0 && lx < rw && ly >= 0 && ly < rh;
        const local = ly * rw + lx, index = y * W + x, pixel = index * 4;
        if (inRoi && obstacleMask[local]) placementClass[index] = 2;
        else if (!(inRoi && inpaintMask[local]) && Math.hypot(fullImg[pixel] - refBgR, fullImg[pixel + 1] - refBgG, fullImg[pixel + 2] - refBgB) > 38) placementClass[index] = 1;
      }
    }
    const placementNear = new Uint8Array(W * H);
    for (let y = 0; y < H; y++) {
      for (let x = 0; x < W; x++) {
        if (x < 3 || x >= W - 3 || y < 3 || y >= H - 3 || placementClass[y * W + x - 3] || placementClass[y * W + x + 3] || placementClass[(y - 3) * W + x] || placementClass[(y + 3) * W + x]) placementNear[y * W + x] = 1;
      }
    }
    const maskCanvas = makeCanvas(W, H);
    const mCtx = maskCanvas.getContext('2d', { willReadFrequently: true });
    // Post-placement pixel verification on transparent canvas
    function verifyPlacedTextPixels(centerOffsetU, leftOffsetU, centerOffsetV, lines, fSize, forceCenter) {
      mCtx.clearRect(0, 0, W, H);
      drawTranslatedText(mCtx, centerOffsetU, leftOffsetU, centerOffsetV, lines, fSize, forceCenter);
      mCtx.font = `${inferredWeight} ${fSize}px ${fontFamily}`;
      const widest = Math.max(...lines.map((line) => mCtx.measureText(line).width));
      const alignLeft = !forceCenter && inferredAlign === 'left' && !(lines.length === 1 && Math.abs(curveSagitta) >= 1.5);
      const centerU = alignLeft ? leftOffsetU + widest * 0.5 : centerOffsetU;
      const halfW = widest * 0.5 + 2 * fSize;
      const halfH = Math.max(lineAdvance, fSize * 1.2) * (lines.length - 1) * 0.5 + 2 * fSize + Math.abs(curveSagitta) * 1.35 + Math.abs(curveSlopeB) * halfW;
      const centerX = textCenterX + centerU * cosB + centerOffsetV * sinB;
      const centerY = textCenterY - centerU * sinB + centerOffsetV * cosB;
      const halfX = Math.abs(cosB) * halfW + Math.abs(sinB) * halfH;
      const halfY = Math.abs(sinB) * halfW + Math.abs(cosB) * halfH;
      const x0 = Math.max(0, Math.floor(centerX - halfX)), y0 = Math.max(0, Math.floor(centerY - halfY));
      const x1 = Math.min(W, Math.ceil(centerX + halfX)), y1 = Math.min(H, Math.ceil(centerY + halfY));
      if (x1 <= x0 || y1 <= y0) return { totalTextPx: 0, overflowPx: 1, obstacleTouchPx: 0, nearEdgePx: 0, nearEndPx: 0 };
      const mData = mCtx.getImageData(x0, y0, x1 - x0, y1 - y0).data;
      const endThreshold = centerOffsetU + mCtx.measureText(lines[0]).width * 0.5 - fSize * 1.5;
      const startThreshold = centerOffsetU - mCtx.measureText(lines[0]).width * 0.5 + fSize * 1.5;
      let totalTextPx = 0, overflowPx = 0, obstacleTouchPx = 0, nearEdgePx = 0, nearEndPx = 0;

      const clearance = Math.max(3, Math.ceil(fSize * 0.35));
      for (let y = y0; y < y1; y++) {
        for (let x = x0; x < x1; x++) {
          const a = mData[((y - y0) * (x1 - x0) + x - x0) * 4 + 3];
          if (a <= 20) continue;
          totalTextPx++;
          if (x < rx || x >= rx + rw || y < ry || y >= ry + rh) { overflowPx++; continue; }
          if (x < 3 || x >= W - 3 || y < 3 || y >= H - 3) { overflowPx++; continue; }
          const classification = placementClass[y * W + x];
          if (classification === 2) { obstacleTouchPx++; continue; }
          if (classification === 1) { overflowPx++; continue; }
          // Check < 3px clearance from background edge or obstacle
          if (placementNear[y * W + x] || x < clearance || y < clearance || x >= W - clearance || y >= H - clearance || placementClass[y * W + x - clearance] || placementClass[y * W + x + clearance] || placementClass[(y - clearance) * W + x] || placementClass[(y + clearance) * W + x]) {
            nearEdgePx++;
            const localU = (x - textCenterX) * cosB - (y - textCenterY) * sinB;
            if (localU > endThreshold || localU < startThreshold) nearEndPx++;
          }
        }
      }
      return { totalTextPx, overflowPx, obstacleTouchPx, nearEdgePx, nearEndPx };
    }

    const sliceHeights = [];
    const sliceCount = Math.max(8, Math.ceil((maxU - minU) / 12));
    const bands = inferredLineCount > 1 ? lineBands : [[minV, maxV]];
    for (const [bandTop, bandBottom] of bands) {
      for (let slice = 0; slice < sliceCount; slice++) {
        const values = [];
        for (let point = 0; point < rotPtsU.length; point++) {
          const u = rotPtsU[point], v = rotPtsV[point];
          if (u < minU + slice * (maxU - minU) / sliceCount || u >= minU + (slice + 1) * (maxU - minU) / sliceCount || v < bandTop || v > bandBottom) continue;
          const normalized = (u - (minU + maxU) * 0.5) / Math.max(1, (maxU - minU) * 0.5);
          values.push(v - curveSagitta * normalized * normalized - curveSlopeB * (u - (minU + maxU) * 0.5));
        }
        if (values.length >= 6) {
          values.sort((a, b) => a - b);
          sliceHeights.push(values[Math.floor((values.length - 1) * 0.95)] - values[Math.floor((values.length - 1) * 0.05)] + 1);
        }
      }
    }
    sliceHeights.sort((a, b) => a - b);
    const originalInkHeight = sliceHeights.length ? sliceHeights[Math.floor(sliceHeights.length / 2)] : origLineH;

    let curveBest = null;
    if (inferredLineCount === 1 && Math.abs(curveSagitta) >= 1.5) {
      let curvedFit = false;
      for (let size = Math.min(24, originalInkHeight * 1.55); size >= ALGO_PARAMS.minReadableFontPx && !curvedFit; size -= 0.5) {
        tmpCtx.font = `${inferredWeight} ${size}px ${fontFamily}`;
        const ink = tmpCtx.measureText(cue.translated);
        if (ink.actualBoundingBoxAscent + ink.actualBoundingBoxDescent < originalInkHeight * 0.65) break;
        if (ink.width > Math.min(rw / Math.max(0.01, Math.abs(cosB)), rh / Math.max(0.01, Math.abs(sinB)))) continue;
        for (let up = 0; up <= Math.max(18, originalInkHeight * 1.2); up += 2) {
          for (const horizontal of [0, -4, 4, -8, 8, -12, 12]) {
            const check = verifyPlacedTextPixels(horizontal, horizontal - ink.width * 0.5, -up, [cue.translated], size, true);
            const penalty = check.overflowPx + check.obstacleTouchPx + check.nearEdgePx;
            if (!curveBest || penalty < curveBest.penalty) curveBest = { size, up, horizontal, penalty, ...check };
            if (!check.overflowPx && !check.obstacleTouchPx && !check.nearEndPx && check.nearEdgePx <= check.totalTextPx * 0.02) {
              fontSize = size; finalLines = [cue.translated]; renderedW = ink.width;
              blockCenterU = horizontal; blockLeftU = horizontal - ink.width * 0.5; blockCenterV = -up;
              foundFit = true; curvedFit = true; break;
            }
          }
          if (curvedFit) break;
        }
      }
    }
    if (!sentencePreferred && inferredLineCount === 2) {
      const split = rawWords.findIndex((word, index) => index < rawWords.length - 1 && /[.!?]$/.test(word));
      if (split >= 0) {
        const sentences = [rawWords.slice(0, split + 1).join(' '), rawWords.slice(split + 1).join(' ')];
        const oldSize = fontSize, oldAdvance = lineAdvance;
        const startSize = Math.min(24, origLineH * 1.04);
        sentencePreferred = true;
        let sentenceFit = false;
        for (let size = startSize; size >= startSize * 0.75 && size >= ALGO_PARAMS.minReadableFontPx && !sentenceFit; size -= 0.5) {
          fontSize = size;
          lineAdvance = Math.max(size * 1.18, Math.min(originalLineSpacing, maxAvailH - size));
          tmpCtx.font = `${inferredWeight} ${size}px ${fontFamily}`;
          const width = Math.max(...sentences.map(line => tmpCtx.measureText(line).width));
          const left = inferredAlign === 'left' ? -origHalfW : -width * 0.5;
          const center = inferredAlign === 'left' ? left + width * 0.5 : 0;
          for (const vertical of [0, -2, 2, -4, 4]) {
            const check = verifyPlacedTextPixels(center, left, vertical, sentences, size, false);
            if (!check.overflowPx && !check.obstacleTouchPx && !check.nearEdgePx) {
              finalLines = sentences; renderedW = width; blockLeftU = left;
              blockCenterU = center; blockCenterV = vertical; foundFit = true; sentenceFit = true; break;
            }
          }
        }
        if (!sentenceFit) { fontSize = oldSize; lineAdvance = oldAdvance; sentencePreferred = false; }
      }
    }
    const pxCheck = verifyPlacedTextPixels(blockCenterU, blockLeftU, blockCenterV, finalLines, fontSize, false);

    // Step 6: 4-part Self-Scoring (0..100)
    const strokeRatio = strokeCount / nPix;
    let matchingInk = 0;
    for (let index = 0; index < nPix; index++) {
      if (cleanMask[index] && matchesCueInk(data[index * 4], data[index * 4 + 1], data[index * 4 + 2], fg, bg)) matchingInk++;
    }
    const bgUniformityScore = clamp(
      35 * (1 - Math.max(0, bgMad - 2.0) / 10 - Math.max(0, edgeDensity - 0.08) / 0.28 - Math.max(0, rawDistMean - 18) / 45),
      0, 35
    );

    let strokeCleanScore = 25;
    if (strokeRatio < 0.004) strokeCleanScore = 4;
    else if (strokeRatio > 0.28) strokeCleanScore = Math.max(0, 25 - (strokeRatio - 0.28) * 110);
    strokeCleanScore -= Math.min(10, residueRatio * 45);
    strokeCleanScore -= Math.min(18, (rejectedNonTextArea / Math.max(1, strokeCount)) * 5);
    strokeCleanScore = clamp(strokeCleanScore, 0, 25);

    const inpaintQualityScore = clamp(20 * (1 - Math.max(0, postResidual - 2.2) / 12), 0, 20);

    tmpCtx.font = `${inferredWeight} ${fontSize}px ${fontFamily}`;
    const placedInk = tmpCtx.measureText(finalLines.join(' '));
    const fontScaleRatio = originalInkHeight > 0 ? (placedInk.actualBoundingBoxAscent + placedInk.actualBoundingBoxDescent) / originalInkHeight : 1;
    let layoutFitScore = 20;
    const pixelFailed = (pxCheck.overflowPx > 0 || pxCheck.obstacleTouchPx > 0 || pxCheck.nearEndPx > 0);
    if (pixelFailed) {
      layoutFitScore = 0;
    } else {
      if (!foundFit) layoutFitScore -= 10;
      if (fontScaleRatio < 0.65) layoutFitScore -= Math.min(10, (0.65 - fontScaleRatio) * 28);
      if (pxCheck.nearEdgePx > 0) layoutFitScore -= Math.min(8, Math.ceil(pxCheck.nearEdgePx / 4));
    }
    layoutFitScore = clamp(layoutFitScore, 0, 20);

    const totalScore = Math.round(bgUniformityScore + strokeCleanScore + inpaintQualityScore + layoutFitScore);
    const layoutFailed = !foundFit || fontScaleRatio < 0.65 || layoutFitScore < 1;
    const eraseMetrics = cue.eraseOnly ? measureErase(outData, inpaintMask, rw, rh, fg, bg, decorationMask) : null;
    const useNew = strokeRatio >= 0.004 && matchingInk / nPix >= 0.004 && (cue.eraseOnly
      ? eraseAccepts(eraseMetrics, matchingInk, nPix)
      : !pixelFailed && !layoutFailed && totalScore >= ALGO_PARAMS.acceptScoreMin);

    let reason = '';
    if (pixelFailed) {
      reason = `Chữ mới tràn nền (${pxCheck.overflowPx} px) hoặc chạm vật cản (${pxCheck.obstacleTouchPx} px) -> loại bỏ, quay về kiểu hiện tại.`;
    } else if (layoutFailed && bgUniformityScore >= 16) {
      reason = 'Chữ không vừa hoặc nhỏ hơn 65% chữ gốc -> quay về kiểu hiện tại.';
    } else if (useNew && totalScore >= 85) {
      reason = `Nền đồng đều (${Math.round(bgUniformityScore)}/35), tách nét sạch, lấp mịn và chữ vừa khung (${Math.round(layoutFitScore)}/20).`;
    } else if (useNew) {
      reason = `Nền có vân/nhăn nhẹ (${Math.round(bgUniformityScore)}/35) nhưng đủ điều kiện dùng kiểu mới.`;
    } else if (bgUniformityScore < 16) {
      reason = `Nền quá rối/nhiều họa tiết (${Math.round(bgUniformityScore)}/35) -> quay về kiểu hiện tại.`;
    } else {
      reason = `Tách nét/lấp nền hoặc bố cục chưa đạt (${totalScore}/100) -> quay về kiểu hiện tại.`;
    }

    // Step 7: Render final image
    let outCanvas = null;
    let patchRect = null;
    if (useNew) {
      const lowCanvas = makeCanvas(W, H);
      const lowCtx = lowCanvas.getContext('2d');
      const patch = new Uint8ClampedArray(outData);
      for (let i = 0; i < nPix; i++) {
        const x = i % rw, y = Math.floor(i / rw);
        patch[i * 4 + 3] = !inpaintMask[i] ? 0 : x === 0 || y === 0 || x === rw - 1 || y === rh - 1 || !inpaintMask[i - 1] || !inpaintMask[i + 1] || !inpaintMask[i - rw] || !inpaintMask[i + rw] ? 224 : 255;
      }
      lowCtx.putImageData(new ImageData(patch, rw, rh), rx, ry);
      if (!cue.eraseOnly) drawTranslatedText(lowCtx, blockCenterU, blockLeftU, blockCenterV, finalLines, fontSize, false);
      const alpha = lowCtx.getImageData(0, 0, W, H).data;
      let left = W, top = H, right = 0, bottom = 0;
      for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) {
        if (alpha[(y * W + x) * 4 + 3]) { left = Math.min(left, x); top = Math.min(top, y); right = Math.max(right, x); bottom = Math.max(bottom, y); }
      }
      left = Math.max(0, left - 2); top = Math.max(0, top - 2);
      right = Math.min(W, right + 3); bottom = Math.min(H, bottom + 3);
      patchRect = { x: left / W, y: top / H, width: (right - left) / W, height: (bottom - top) / H };
      outCanvas = makeCanvas((right - left) * 3, (bottom - top) * 3);
      const outCtx = outCanvas.getContext('2d');
      const background = makeCanvas(rw, rh);
      background.getContext('2d').putImageData(new ImageData(patch, rw, rh), 0, 0);
      outCtx.scale(3, 3);
      outCtx.translate(-left, -top);
      outCtx.drawImage(background, rx, ry);
      if (!cue.eraseOnly) drawTranslatedText(outCtx, blockCenterU, blockLeftU, blockCenterV, finalLines, fontSize, false);
    }

    const elapsedMs = +(performance.now() - t0).toFixed(2);
    return {
      outCanvas,
      patchRect,
      elapsedMs,
      totalScore,
      useNew,
      reason,
      metrics: {
        bgUniformityScore: Math.round(bgUniformityScore),
        strokeCleanScore: Math.round(strokeCleanScore),
        inpaintQualityScore: Math.round(inpaintQualityScore),
        eraseMetrics,
        forbiddenRegions: detectedRules.regions,
        layoutFitScore: Math.round(layoutFitScore),
        strokePct: +(strokeRatio * 100).toFixed(2),
        bgMad: +bgMad.toFixed(2),
        edgeDensity: +edgeDensity.toFixed(3),
        rawDistMean: +rawDistMean.toFixed(1),
        postResidual: +postResidual.toFixed(2),
        angleDeg: bestAngleDeg,
        curveSagitta: +curveSagitta.toFixed(2),
        inferredFont,
        fontConfidence,
        inferredLineCount,
        inferredAlign,
        inferredWeight,
        fontSize: +fontSize.toFixed(1),
        originalInkHeight: +originalInkHeight.toFixed(1),
        originalLineSpacing: +originalLineSpacing.toFixed(1),
        lineAdvance: +lineAdvance.toFixed(1),
        fontScaleRatio: +fontScaleRatio.toFixed(2),
        curveBest,
        finalLines,
        sampledFgHex,
        fgTopHex,
        fgBotHex,
        rejectedNonTextArea,
        pxCheck,
      }
    };
  }


if (typeof WorkerGlobalScope !== 'undefined' && self instanceof WorkerGlobalScope) {
  self.onmessage = async ({ data }) => {
    try {
      if (data.preloadFonts) { await ensureSignFontsLoaded(); self.postMessage({ id: data.id, preloaded: true }); return; }
      if (!data.cue?.eraseOnly) await ensureSignFontsLoaded();
      const canvas = makeCanvas(data.image.width, data.image.height);
      canvas.getContext('2d').drawImage(data.image, 0, 0);
      data.image.close?.();
      let classifyCanvas = null;
      if (data.classifyImage) {
        classifyCanvas = makeCanvas(data.classifyImage.width, data.classifyImage.height);
        classifyCanvas.getContext('2d').drawImage(data.classifyImage, 0, 0);
        data.classifyImage.close?.();
      }
      const result = runNewAlgorithm(canvas, data.cue, classifyCanvas);
      const patch = result.outCanvas ? result.outCanvas.transferToImageBitmap() : null;
      self.postMessage({ id: data.id, useNew: result.useNew, metrics: result.metrics, elapsedMs: result.elapsedMs, patch, patchRect: result.patchRect }, patch ? [patch] : []);
    } catch (error) { self.postMessage({ id: data.id, error: String(error) }); }
  };
}

const SignBlend = (() => {
  function verticalEraseCue(cue, sources = []) {
    let left = Math.max(0, cue.xPct - cue.wPct * 0.1), right = Math.min(100, cue.xPct + cue.wPct * 1.1);
    let top = Math.max(0, cue.yPct - cue.hPct * 0.1), bottom = Math.min(100, cue.yPct + cue.hPct * 1.1);
    for (const other of sources) {
      if (other === cue || (other.xPct === cue.xPct && other.yPct === cue.yPct && other.wPct === cue.wPct && other.hPct === cue.hPct)) continue;
      if (other.yPct < bottom && other.yPct + other.hPct > top) {
        if (other.xPct + other.wPct <= cue.xPct) left = Math.max(left, other.xPct + other.wPct);
        if (other.xPct >= cue.xPct + cue.wPct) right = Math.min(right, other.xPct);
      }
      if (other.xPct < right && other.xPct + other.wPct > left) {
        if (other.yPct + other.hPct <= cue.yPct) top = Math.max(top, other.yPct + other.hPct);
        if (other.yPct >= cue.yPct + cue.hPct) bottom = Math.min(bottom, other.yPct);
      }
    }
    return { ...cue, xPct: left, yPct: top, wPct: right - left, hPct: bottom - top, eraseOnly: true };
  }
  function wrapVerticalWords(words, size, width, height, font, measure) {
    const limit = Math.floor(height / (size * 1.22)), target = words.length <= 3 ? words.length : Math.ceil(words.length / 2);
    let best = null;
    const visit = (offset, lines) => {
      if (offset === words.length) {
        const widths = lines.map((line) => measure(line, size, font));
        const score = Math.abs(lines.length - target) * 1000 + (lines.length > 1 && lines[0].split(' ').length === 1 && words.length > 3 ? 10000 : 0) + (lines.length > 2 && lines[lines.length - 1].split(' ').length === 1 && words.length > 4 ? 10000 : 0) + (Math.max(...widths) - Math.min(...widths)) / size;
        if (!best || score < best.score) best = { lines: [...lines], score };
        return;
      }
      if (lines.length >= limit) return;
      for (let end = offset + 1; end <= words.length; end++) {
        const line = words.slice(offset, end).join(' ');
        if (measure(line, size, font) > width - 4) break;
        visit(end, [...lines, line]);
      }
    };
    if (words.length <= 16 && limit > 0) visit(0, []);
    return best;
  }
  function layoutVerticalSigns(cues, width, height, forbidden = [], measure = (text, size) => text.length * size * 0.6, getStyle = null) {
    if (!(width > 0 && height > 0)) return [];
    const overlaps = (a, b) => a.left < b.left + b.width && b.left < a.left + a.width && a.top < b.top + b.height && b.top < a.top + a.height;
    const source = (cue) => ({ left: cue.xPct * width / 100, top: cue.yPct * height / 100, width: cue.wPct * width / 100, height: cue.hPct * height / 100 });
    const resolveFont = (cue) => {
      const style = cue.fontOverride && cue.fontOverride !== 'auto' ? cue.fontOverride : (getStyle ? getStyle(cue) : cue.fontStyle || 'sans');
      return pickFontFamily(style);
    };
    const boxes = cues.map(source);
    const result = [];
    const order = cues.map((cue, index) => index).sort((a, b) => boxes[b].width - boxes[a].width);
    for (const index of order) {
      const cue = cues[index], box = boxes[index], words = String(cue.translated || '').trim().split(/\s+/u).filter(Boolean);
      if (!words.length || box.width <= 0 || box.height <= box.width * 1.3) continue;
      const obstacles = forbidden.concat(boxes.filter((_, other) => other !== index), result.map((entry) => entry.bounds));
      const font = resolveFont(cue);
      const style = cue.fontOverride && cue.fontOverride !== 'auto' ? cue.fontOverride : (getStyle ? getStyle(cue) : cue.fontStyle || 'sans');
      const minSize = Math.max(9, width * 0.015);
      let maxSize = Math.min(width * 0.055, box.width * 0.72);
      const centerX = box.left + box.width / 2;
      for (const entry of result) {
        if (entry.source.width > box.width * 1.25 && entry.source.top < box.top + box.height && box.top < entry.source.top + entry.source.height
            && Math.abs((entry.source.left + entry.source.width / 2) - centerX) < width * 0.15) {
          maxSize = Math.min(maxSize, entry.fontSize * (box.width / entry.source.width) * 0.85);
        }
      }
      maxSize = Math.max(minSize, maxSize);
      const ruleGap = Math.max(6, width * 0.007);
      const paddedObstacles = obstacles.map((obs, oIdx) => oIdx < forbidden.length
        ? { left: obs.left - ruleGap, top: obs.top - ruleGap, width: obs.width + ruleGap * 2, height: obs.height + ruleGap * 2 }
        : obs);
      let found = null;
      for (let size = maxSize; size >= minSize; size -= 0.5) {
        const largestWord = Math.max(...words.map((word) => measure(word, size, font, style)));
        const wanted = Math.max(box.width * 1.15, largestWord + 4);
        const maxWidth = Math.max(wanted, box.width * (box.width < width * 0.055 ? 3.5 : 1.45));
        for (let candidateWidth = wanted; candidateWidth <= maxWidth + 0.1; candidateWidth += Math.max(2, size / 2)) {
          const wrapped = wrapVerticalWords(words, size, candidateWidth, box.height, font, (t, s, f) => measure(t, s, f, style));
          if (!wrapped) continue;
          const top = box.top;
          const flush = paddedObstacles
            .filter((other) => other.top < top + box.height && top < other.top + other.height)
            .flatMap((other) => [other.left - candidateWidth - 0.01, other.left + other.width + 0.01])
            .sort((a, b) => Math.abs(a + candidateWidth / 2 - centerX) - Math.abs(b + candidateWidth / 2 - centerX));
          const candidates = [box.left + (box.width - candidateWidth) / 2, box.left + box.width - candidateWidth, box.left, ...flush];
          for (const left of candidates) {
            const bounds = { left, top, width: candidateWidth, height: box.height };
            if (left < 0 || top < 0 || left + candidateWidth > width || top + box.height > height || paddedObstacles.some((other) => overlaps(bounds, other))) continue;
            if (!found || wrapped.score < found.score - 0.1) found = { cue, index, bounds, source: box, lines: wrapped.lines, fontSize: size, fontFamily: font, score: wrapped.score };
            break;
          }
        }
      }
      if (found) result.push(found);
      else {
        const fallbackSize = Math.max(8, minSize);
        const largestWord = Math.max(...words.map((word) => measure(word, fallbackSize, font)));
        const fallbackWidth = Math.min(width, Math.max(box.width, largestWord + 4));
        const wrapped = wrapVerticalWords(words, fallbackSize, fallbackWidth, box.height, font, measure);
        const left = clamp(box.left + (box.width - fallbackWidth) / 2, 0, Math.max(0, width - fallbackWidth));
        const top = clamp(box.top, 0, Math.max(0, height - box.height));
        result.push({ cue, index, bounds: { left, top, width: fallbackWidth, height: box.height }, source: box, lines: wrapped?.lines ?? [words.join(' ')], fontSize: fallbackSize, fontFamily: font, score: Infinity, fallback: true });
      }
    }
    for (const entry of result) {
      const padding = Math.max(1, entry.source.width * 0.16);
      let strips = [{ left: Math.max(0, entry.source.left - padding), top: entry.source.top, width: Math.min(padding, entry.source.left), height: entry.source.height }];
      const blockers = forbidden.concat(boxes.filter((_, index) => index !== entry.index), result.filter((other) => other !== entry).map((other) => other.bounds));
      for (const blocker of blockers) {
        strips = strips.flatMap((strip) => {
          if (!overlaps(strip, blocker)) return [strip];
          const top = Math.max(strip.top, blocker.top), bottom = Math.min(strip.top + strip.height, blocker.top + blocker.height);
          return [
            { ...strip, height: top - strip.top },
            { ...strip, top: bottom, height: strip.top + strip.height - bottom },
          ].filter((part) => part.width > 0 && part.height > 0);
        });
      }
      entry.clearStrips = strips;
    }
    return result.sort((a, b) => a.index - b.index);
  }
  function appendVerticalSigns(layer, layouts, left = 0, top = 0, getPatch = () => null, imageWidth = 0, imageHeight = 0) {
    for (const { cue, bounds, lines, fontSize, fontFamily, clearStrips, fallback } of layouts) {
      const background = /^#[\da-f]{3}([\da-f]{3})?$/i.test(cue.bgHex || '') ? cue.bgHex : '#111827';
      const result = fallback ? null : getPatch(cue);
      if (result?.patch && result.patchRect) {
        const canvas = document.createElement('canvas');
        canvas.dataset.verticalPatch = '';
        canvas.width = result.patch.width; canvas.height = result.patch.height;
        canvas.getContext('2d').drawImage(result.patch, 0, 0);
        const position = result.patchRect;
        Object.assign(canvas.style, { position: 'absolute', left: `${left + position.x * imageWidth}px`, top: `${top + position.y * imageHeight}px`, width: `${position.width * imageWidth}px`, height: `${position.height * imageHeight}px`, pointerEvents: 'none' });
        layer.appendChild(canvas);
      }
      const blended = Boolean(result?.patch && result.patchRect);
      for (const strip of blended ? [] : clearStrips) {
        const fill = document.createElement('div');
        fill.className = 'sign-vertical-plate';
        Object.assign(fill.style, { left: `${left + strip.left}px`, top: `${top + strip.top}px`, width: `${strip.width}px`, height: `${strip.height}px`, backgroundColor: background });
        layer.appendChild(fill);
      }
      const plate = document.createElement('div');
      const bgRgb = hexToRgb(background);
      const isLightBg = rgbLuma(bgRgb.r, bgRgb.g, bgRgb.b) > 150;
      const fgTopHex = result?.metrics?.fgTopHex;
      const fgBotHex = result?.metrics?.fgBotHex;
      const hasGradient = Boolean(fgTopHex && fgBotHex && fgTopHex !== fgBotHex);
      plate.className = 'sign-vertical-plate' + (isLightBg ? ' is-light-bg' : '') + (hasGradient ? ' has-gradient' : '');
      Object.assign(plate.style, {
        left: `${left + bounds.left}px`, top: `${top + bounds.top}px`, width: `${bounds.width}px`, height: `${bounds.height}px`,
        backgroundColor: blended ? 'transparent' : background,
        color: /^#[\da-f]{3}([\da-f]{3})?$/i.test(cue.fgHex || '') ? cue.fgHex : '#ffffff',
        fontSize: `${fontSize}px`, fontFamily,
      });
      for (const line of lines) {
        const row = document.createElement('span');
        row.textContent = line;
        if (hasGradient) row.style.backgroundImage = `linear-gradient(180deg, ${fgTopHex}, ${fgBotHex})`;
        plate.appendChild(row);
      }
      layer.appendChild(plate);
    }
  }
  function frameDiff(first, second) {
    if (!first || !second || first.length !== 48 * 27 * 4 || second.length !== first.length) return { mean: 255, changed: 1 };
    let total = 0, changed = 0;
    for (let index = 0; index < first.length; index += 4) {
      const difference = (Math.abs(first[index] - second[index]) + Math.abs(first[index + 1] - second[index + 1]) + Math.abs(first[index + 2] - second[index + 2])) / 3;
      total += difference;
      if (difference > 24) changed++;
    }
    return { mean: total / (48 * 27), changed: changed / (48 * 27) };
  }
  function compareFrames(first, second, meanLimit, changedLimit) {
    const d = frameDiff(first, second);
    return d.mean <= meanLimit && d.changed <= changedLimit;
  }
  const framesMatch = (first, second) => compareFrames(first, second, 7, 0.08);
  const framesStill = (first, second) => compareFrames(first, second, 3, 0.03);
  const framesDrift = (first, second) => compareFrames(first, second, 16, 0.18);
  const isSceneCut = (first, second) => !compareFrames(first, second, 12, 0.15);
  const isAbruptCut = (first, second) => {
    const d = frameDiff(first, second);
    return d.mean > 18 && d.changed > 0.25;
  };

  function findCueSceneStart(samples) {
    if (!Array.isArray(samples) || samples.length < 2) return 0;
    if (isSceneCut(samples[0].sample, samples[1].sample)) {
      if (samples.length === 2 || !isSceneCut(samples[1].sample, samples[2].sample)) return 1;
      if (samples.length >= 4 && !isSceneCut(samples[2].sample, samples[3].sample)) return 2;
      return 1;
    }
    return 0;
  }


  function measureTightSignBox(sourceCanvas, cue) {
    if (!sourceCanvas || !cue || cue.solidPlate) return null;
    const W = sourceCanvas.width, H = sourceCanvas.height;
    if (W < 16 || H < 16) return null;
    const rx = clamp(Math.round((Number(cue.xPct) / 100) * W), 0, W - 2);
    const ry = clamp(Math.round((Number(cue.yPct) / 100) * H), 0, H - 2);
    const rw = clamp(Math.round((Number(cue.wPct) / 100) * W), 2, W - rx);
    const rh = clamp(Math.round((Number(cue.hPct) / 100) * H), 2, H - ry);
    if (rw < 8 || rh < 8) return null;
    const data = sourceCanvas.getContext('2d', { willReadFrequently: true }).getImageData(rx, ry, rw, rh).data;
    const nPix = rw * rh;
    const { rawMask } = estimateLocalBgAndMask(data, rw, rh, cue);

    const visited = new Uint8Array(nPix), queue = new Int32Array(nPix);
    let minX = rw, minY = rh, maxX = -1, maxY = -1, strokeCount = 0;
    const strokePts = [];
    const comps = [];
    for (let i = 0; i < nPix; i++) {
      if (!rawMask[i] || visited[i]) continue;
      let head = 0, tail = 0, area = 0, cx0 = rw, cy0 = rh, cx1 = -1, cy1 = -1, sumCx = 0, sumCy = 0;
      const compPts = [];
      visited[i] = 1; queue[tail++] = i;
      while (head < tail) {
        const cur = queue[head++], cx = cur % rw, cy = Math.floor(cur / rw);
        area++;
        sumCx += cx; sumCy += cy;
        compPts.push(cx, cy);
        if (cx < cx0) cx0 = cx; if (cx > cx1) cx1 = cx;
        if (cy < cy0) cy0 = cy; if (cy > cy1) cy1 = cy;
        for (const nb of [cur - 1, cur + 1, cur - rw, cur + rw]) {
          if (nb < 0 || nb >= nPix || visited[nb] || !rawMask[nb]) continue;
          if (Math.abs((nb % rw) - cx) > 1) continue;
          visited[nb] = 1; queue[tail++] = nb;
        }
      }
      if (area < 3) continue;
      if (cx1 - cx0 + 1 > rw * 0.85 && cy1 - cy0 + 1 > rh * 0.85 && area > nPix * 0.45) continue;
      strokeCount += area;
      comps.push({ area, cx: sumCx / area, cy: sumCy / area, w: cx1 - cx0 + 1, h: cy1 - cy0 + 1, pts: compPts });
      for (let k = 0; k < compPts.length; k += 2) strokePts.push(compPts[k], compPts[k + 1]);
      if (cx0 < minX) minX = cx0; if (cx1 > maxX) maxX = cx1;
      if (cy0 < minY) minY = cy0; if (cy1 > maxY) maxY = cy1;
    }
    if (strokeCount < 12 || strokeCount / nPix < 0.004 || maxX < minX || maxY < minY) return null;

    const trLen = String(cue.translated || '').trim().length;
    const minW = Math.min(rw, Math.max(36, Math.round(trLen * 4.5)));
    const minH = Math.min(rh, 20);

    // Exclude oversized illustration blobs when multiple smaller text components exist
    let textComps = comps;
    if (comps.length >= 4) {
      const small = comps.filter((c) => !(c.w > rw * 0.45 && c.h > rh * 0.45));
      if (small.length >= 3 && small.reduce((s, c) => s + c.area, 0) >= strokeCount * 0.3) {
        textComps = small;
      }
    }
    const textPts = [];
    for (const c of textComps) for (let k = 0; k < c.pts.length; k += 2) textPts.push(c.pts[k], c.pts[k + 1]);
    const pca = (pts) => {
      const n = pts.length / 2;
      let sx = 0, sy = 0;
      for (let k = 0; k < pts.length; k += 2) { sx += pts[k]; sy += pts[k + 1]; }
      const mx = sx / n, my = sy / n;
      let cxx = 0, cyy = 0, cxy = 0;
      for (let k = 0; k < pts.length; k += 2) {
        const dx = pts[k] - mx, dy = pts[k + 1] - my;
        cxx += dx * dx; cyy += dy * dy; cxy += dx * dy;
      }
      const t = 0.5 * Math.atan2(2 * cxy, cxx - cyy);
      return { mx, my, theta: t, angleDeg: (t * 180) / Math.PI };
    };
    let { mx: muX, my: muY, theta, angleDeg } = pca(textPts);
    if (Math.abs(angleDeg) >= 10 && Math.abs(angleDeg) <= 65) {
      let cosT = Math.cos(theta), sinT = Math.sin(theta);
      const projV = (x, y) => -(x - muX) * sinT + (y - muY) * cosT;
      let activePts = textPts;
      const measureRotated = (pts) => {
        let minU = Infinity, maxU = -Infinity, minV = Infinity, maxV = -Infinity;
        for (let k = 0; k < pts.length; k += 2) {
          const dx = pts[k] - muX, dy = pts[k + 1] - muY;
          const u = dx * cosT + dy * sinT;
          const v = -dx * sinT + dy * cosT;
          if (u < minU) minU = u; if (u > maxU) maxU = u;
          if (v < minV) minV = v; if (v > maxV) maxV = v;
        }
        return { minU, maxU, minV, maxV };
      };
      let rot = measureRotated(activePts);
      // If off-axis non-text strokes (e.g. adjacent illustration) inflate spanV or skew PCA, find densest text line across candidate angles
      if ((rot.maxU - rot.minU) * (rot.maxV - rot.minV) >= nPix * 0.65 && textComps.length >= 3) {
        const band = Math.min(20, Math.max(12, Math.round(rh * 0.14)));
        let bestKept = null, bestObj = -1, bestTheta = theta;
        for (const deg of [-45, -35, -25, -15, 0, 15, 25, 35, 45]) {
          const t = (deg * Math.PI) / 180;
          const ct = Math.cos(t), st = Math.sin(t);
          const vs = textComps.map((c) => -(c.cx - muX) * st + (c.cy - muY) * ct);
          for (const v0 of vs) {
            let area = 0, cnt = 0;
            const cand = [];
            for (let j = 0; j < textComps.length; j++) {
              if (Math.abs(vs[j] - v0) <= band) { area += textComps[j].area; cnt++; cand.push(textComps[j]); }
            }
            if (cnt < 2 || area < strokeCount * 0.3) continue;
            const obj = area * (1 + Math.min(cnt, 6) * 0.15);
            if (obj > bestObj) { bestObj = obj; bestKept = cand; bestTheta = t; }
          }
        }
        if (bestKept) {
          activePts = [];
          for (const c of bestKept) for (let k = 0; k < c.pts.length; k += 2) activePts.push(c.pts[k], c.pts[k + 1]);
          ({ mx: muX, my: muY, theta, angleDeg } = pca(activePts));
          if (Math.abs(angleDeg) < 10 || Math.abs(angleDeg) > 65) { theta = bestTheta; angleDeg = (theta * 180) / Math.PI; }
          cosT = Math.cos(theta); sinT = Math.sin(theta);
          rot = measureRotated(activePts);
        }
      }
      const padU = Math.max(4, Math.round((rot.maxU - rot.minU) * 0.06));
      const padV = Math.max(3, Math.round((rot.maxV - rot.minV) * 0.12));
      const spanU = Math.max(minW, (rot.maxU - rot.minU) + 2 * padU);
      const spanV = Math.max(minH, (rot.maxV - rot.minV) + 2 * padV);
      if (spanU * spanV < nPix * 0.85 && spanV >= 10) {
        const cu = (rot.minU + rot.maxU) / 2, cv = (rot.minV + rot.maxV) / 2;
        const cx = rx + muX + cu * cosT - cv * sinT;
        const cy = ry + muY + cu * sinT + cv * cosT;
        return {
          xPct: clamp(((cx - spanU / 2) / W) * 100, 0, 100),
          yPct: clamp(((cy - spanV / 2) / H) * 100, 0, 100),
          wPct: (spanU / W) * 100,
          hPct: (spanV / H) * 100,
          angleDeg: +angleDeg.toFixed(1),
        };
      }
    }

    const padX = Math.max(3, Math.round(rw * 0.04)), padY = Math.max(3, Math.round(rh * 0.05));
    let tx0 = Math.max(0, minX - padX), tx1 = Math.min(rw, maxX + 1 + padX);
    let ty0 = Math.max(0, minY - padY), ty1 = Math.min(rh, maxY + 1 + padY);
    let tw = tx1 - tx0, th = ty1 - ty0;
    if (tw < rw * 0.35 || th < rh * 0.25) return null;

    if (tw < minW) {
      const cx = (tx0 + tx1) / 2;
      tx0 = clamp(Math.round(cx - minW / 2), 0, rw - minW);
      tx1 = tx0 + minW;
      tw = minW;
    }
    if (th < minH) {
      const cy = (ty0 + ty1) / 2;
      ty0 = clamp(Math.round(cy - minH / 2), 0, rh - minH);
      ty1 = ty0 + minH;
      th = minH;
    }
    if (tw * th >= nPix * 0.9) return null;
    return {
      xPct: ((rx + tx0) / W) * 100,
      yPct: ((ry + ty0) / H) * 100,
      wPct: (tw / W) * 100,
      hPct: (th / H) * 100,
    };
  }

  function inkCount(sample, cue, reference = sample) {
    const fg = hexToRgb(cue.fgHex), bg = hexToRgb(cue.bgHex);
    let count = 0;
    for (let index = 0; index < sample.length; index += 4) {
      const matches = (pixels) => matchesCueInk(pixels[index], pixels[index + 1], pixels[index + 2], fg, bg);
      if (matches(reference) && matches(sample)) count++;
    }
    return count;
  }

  class Client {
    constructor(workerFactory = () => new Worker('sign-blend.js')) {
      this.workerFactory = workerFactory;
      this.worker = null;
      this.pending = new Map();
      this.cache = new Map();
      this.bytes = 0;
      this.sequence = 0;
    }
    ensureWorker() {
      if (!this.worker) {
        this.worker = this.workerFactory();
        this.worker.onmessage = ({ data }) => {
          const pending = this.pending.get(data.id);
          if (!pending) { data.patch?.close?.(); return; }
          clearTimeout(pending.timer);
          this.pending.delete(data.id);
          if (data.useNew && data.patch && data.patchRect) pending.resolve(data);
          else { data.patch?.close?.(); pending.resolve(null); }
        };
        this.worker.onerror = () => this.stopWorker();
      }
      return this.worker;
    }
    preloadFonts() {
      try {
        this.ensureWorker().postMessage({ id: 0, preloadFonts: true });
      } catch {}
    }
    request(image, cue, classifyImage = null) {
      return new Promise((resolve) => {
        try {
          this.ensureWorker();
          const id = ++this.sequence;
          const timer = setTimeout(() => this.stopWorker(), 3000);
          this.pending.set(id, { resolve, timer });
          const transfer = classifyImage ? [image, classifyImage] : [image];
          this.worker.postMessage({ id, image, cue, classifyImage }, transfer);
        } catch {
          image?.close?.();
          classifyImage?.close?.();
          this.stopWorker();
          resolve(null);
        }
      });
    }
    get(key, sample) {
      const value = this.cache.get(key);
      if (!value || !framesMatch(value.sample, sample)) return null;
      this.cache.delete(key); this.cache.set(key, value);
      return value.result;
    }
    put(key, sample, result) {
      if (!result?.patch) return false;
      const bytes = result.patch.width * result.patch.height * 4;
      if (this.cache.has(key)) this.evict(key);
      if (bytes > 24 * 1024 * 1024) { result.patch.close?.(); return false; }
      this.cache.set(key, { sample: new Uint8ClampedArray(sample), result, bytes });
      this.bytes += bytes;
      while (this.cache.size > 12 || this.bytes > 24 * 1024 * 1024) this.evict(this.cache.keys().next().value);
      return true;
    }
    evict(key) {
      const value = this.cache.get(key);
      if (!value) return;
      value.result.patch.close?.(); this.bytes -= value.bytes; this.cache.delete(key);
    }
    stopWorker() {
      this.worker?.terminate(); this.worker = null;
      for (const pending of this.pending.values()) { clearTimeout(pending.timer); pending.resolve(null); }
      this.pending.clear();
    }
    destroy() { this.stopWorker(); for (const key of this.cache.keys()) this.evict(key); }
  }
  return { framesMatch, framesStill, framesDrift, frameDiff, isSceneCut, isAbruptCut, findCueSceneStart, measureTightSignBox, inkCount, Client, detectRules, runNewAlgorithm, validCurve, expandChromaticMask, pruneFarInk, mergeTailBands, layoutVerticalSigns, appendVerticalSigns, verticalEraseCue, measureErase, eraseAccepts, pickFontFamily, resolveSignWeight, classifyFontStyleFromRgba, cropClassifyBitmap, ensureSignFontsLoaded };
})();
if (typeof window !== 'undefined') window.SignBlend = SignBlend;
if (typeof module !== 'undefined') module.exports = SignBlend;
