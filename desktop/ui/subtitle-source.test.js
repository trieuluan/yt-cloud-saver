const test = require('node:test');
const assert = require('node:assert/strict');
const SubtitleSource = require('./subtitle-source.js');

test('formatSourceLabel maps all 4 backend source variants to Vietnamese labels and tones', () => {
  assert.deepEqual(
    { label: SubtitleSource.formatSourceLabel('youtube-cc').label, tone: SubtitleSource.formatSourceLabel('youtube-cc').tone },
    { label: 'YouTube CC', tone: 'yt' },
  );
  assert.deepEqual(
    { label: SubtitleSource.formatSourceLabel('youtube-cc-target').label, tone: SubtitleSource.formatSourceLabel('youtube-cc-target').tone },
    { label: 'YouTube CC', tone: 'yt' },
  );
  assert.deepEqual(
    { label: SubtitleSource.formatSourceLabel('hardsub-ocr').label, tone: SubtitleSource.formatSourceLabel('hardsub-ocr').tone },
    { label: 'Video OCR', tone: 'ocr' },
  );
  assert.deepEqual(
    { label: SubtitleSource.formatSourceLabel('hardsub-ocr-target').label, tone: SubtitleSource.formatSourceLabel('hardsub-ocr-target').tone },
    { label: 'Video OCR', tone: 'ocr' },
  );
  assert.deepEqual(
    { label: SubtitleSource.formatSourceLabel('hardsub-ocr+whisper').label, tone: SubtitleSource.formatSourceLabel('hardsub-ocr+whisper').tone },
    { label: 'Video OCR + Whisper', tone: 'hybrid' },
  );
  assert.deepEqual(
    { label: SubtitleSource.formatSourceLabel('whisper').label, tone: SubtitleSource.formatSourceLabel('whisper').tone },
    { label: 'Whisper STT', tone: 'whisper' },
  );
  assert.deepEqual(
    { label: SubtitleSource.formatSourceLabel('').label, tone: SubtitleSource.formatSourceLabel('').tone },
    { label: 'Whisper STT', tone: 'whisper' },
  );
  // Preserves custom/legacy strings such as "Whisper small"
  const custom = SubtitleSource.formatSourceLabel('Whisper small');
  assert.equal(custom.label, 'Whisper small');
  assert.equal(custom.tone, 'whisper');
});

test('formatOcrEngine normalizes apple-vision and ppocr-onnx and handles null', () => {
  assert.equal(SubtitleSource.formatOcrEngine('apple-vision').label, 'Apple Vision');
  assert.equal(SubtitleSource.formatOcrEngine('ppocr-onnx').label, 'PP-OCR');
  assert.equal(SubtitleSource.formatOcrEngine('PP-OCRv4').label, 'PP-OCRv4');
  assert.equal(SubtitleSource.formatOcrEngine(null), null);
  assert.equal(SubtitleSource.formatOcrEngine(''), null);
});

test('renderSourcePill renders engine only for OCR sources, includes tooltip attrs, and escapes XSS', () => {
  const ocrHtml = SubtitleSource.renderSourcePill({
    source: 'hardsub-ocr',
    ocrEngine: 'apple-vision',
    compact: true,
  });
  assert.match(ocrHtml, /sub-source-pill tone-ocr is-compact/);
  assert.match(ocrHtml, />Video OCR</);
  assert.match(ocrHtml, /sub-source-engine">· Apple Vision</);
  assert.match(ocrHtml, /data-tooltip="Nguồn: Video OCR · Engine: Apple Vision"/);

  const ytHtml = SubtitleSource.renderSourcePill({
    source: 'youtube-cc',
    ocrEngine: 'apple-vision', // must be ignored for non-OCR sources
  });
  assert.match(ytHtml, /tone-yt/);
  assert.match(ytHtml, />YouTube CC</);
  assert.doesNotMatch(ytHtml, /Apple Vision/);

  const xssHtml = SubtitleSource.renderSourcePill({
    source: 'hardsub-ocr',
    ocrEngine: '<img src=x onerror=alert(1)>',
  });
  assert.doesNotMatch(xssHtml, /<img/);
  assert.match(xssHtml, /&lt;img src=x onerror=alert\(1\)&gt;/);
});

test('inferJobSource derives source and engine from exportSub, subtitleSource, or job steps/tracks', () => {
  assert.deepEqual(
    SubtitleSource.inferJobSource({ steps: ['ocr', 'translate'], providers: { ocr: 'Apple Vision' } }),
    { source: 'hardsub-ocr', ocrEngine: 'Apple Vision' },
  );
  assert.deepEqual(
    SubtitleSource.inferJobSource({ steps: ['ocr', 'gap_fill_whisper', 'translate'], providers: { ocr: 'PP-OCRv4' } }),
    { source: 'hardsub-ocr+whisper', ocrEngine: 'PP-OCRv4' },
  );
  assert.deepEqual(
    SubtitleSource.inferJobSource({ kind: 'translate', steps: ['translate', 'write_sub'] }),
    { source: 'youtube-cc', ocrEngine: null },
  );
  assert.deepEqual(
    SubtitleSource.inferJobSource({ subtitleSource: 'whisper' }),
    { source: 'whisper', ocrEngine: null },
  );
  assert.equal(SubtitleSource.inferJobSource({ kind: 'cloud' }), null);
});
