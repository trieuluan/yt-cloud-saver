const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const TranslateQueue = require('./translate-queue.js');

const indexHtml = fs.readFileSync(path.join(__dirname, 'index.html'), 'utf8');
const appJs = fs.readFileSync(path.join(__dirname, 'app.js'), 'utf8');

function sliceBetween(src, startMarker, endMarker) {
  const start = src.indexOf(startMarker);
  assert.ok(start !== -1, `Missing marker: ${startMarker}`);
  const end = src.indexOf(endMarker, start);
  assert.ok(end !== -1, `Missing end marker: ${endMarker}`);
  return src.slice(start, end);
}

const escapeHtmlFn = sliceBetween(appJs, 'function escapeHtml(', '\nfunction formatStorageBytes(');
const renderCardSlice = sliceBetween(
  appJs,
  'function renderCloudJobCardHtml(',
  '\nfunction renderSubtitleModeHelper('
);

const factory = new Function(
  'TranslateQueue',
  'monotonicCloudPct',
  'renderCloudMoreMenu',
  `${escapeHtmlFn}\n${renderCardSlice}\nreturn { renderCloudJobCardHtml, formatAudioLangLabel };`
);

const { renderCloudJobCardHtml } = factory(
  TranslateQueue,
  () => 100,
  () => '<button type="button" class="icon-more-btn">⋯</button>'
);

test('STAGE_CODE_LABELS includes checking_sub_lang and sub_skipped_same_lang', () => {
  assert.equal(
    TranslateQueue.STAGE_CODE_LABELS.checking_sub_lang,
    'Đang kiểm tra ngôn ngữ phụ đề…'
  );
  assert.equal(
    TranslateQueue.STAGE_CODE_LABELS.sub_skipped_same_lang,
    'Đã bỏ qua phụ đề (cùng ngôn ngữ)'
  );
});

test('renderCloudJobCardHtml renders skipped_same_lang badge, reason, and Gắn sub anyway button', () => {
  const html = renderCloudJobCardHtml({
    id: 'job-skip-1',
    status: 'done',
    title: 'Review Mac Mini M4',
    sizeText: '120 MB',
    subtitleDecision: 'skipped_same_lang',
    detectedAudioLang: 'vi',
    subtitleReason: 'Audio tiếng Việt (96%), không phát hiện hardsub ngoại ngữ · Tiết kiệm Gemini',
  });

  assert.match(html, /cloud-pill-skip/);
  assert.match(html, /Bỏ qua sub · Tiếng Việt/);
  assert.match(html, /Audio tiếng Việt \(96%\)/);
  assert.match(html, /data-override-sub="job-skip-1"/);
  assert.match(html, /Gắn sub anyway/);
});

test('renderCloudJobCardHtml renders failed_fallback warning badge and confidence reason', () => {
  const html = renderCloudJobCardHtml({
    id: 'job-warn-1',
    status: 'done',
    title: 'Vlog song ngữ',
    subtitleDecision: 'failed_fallback',
    subtitleReason: 'Độ tin cậy nhận diện thấp (58%) · Đã dịch & gắn sub Việt để an toàn',
  });

  assert.match(html, /cloud-pill-warn/);
  assert.match(html, /Không chắc → vẫn gắn/);
  assert.match(html, /Độ tin cậy nhận diện thấp \(58%\)/);
  assert.match(html, /Track: vie \(AI\)/);
  assert.doesNotMatch(html, /data-override-sub/);
});

test('renderCloudJobCardHtml keeps normal embedded done card compact without decision row', () => {
  const html = renderCloudJobCardHtml({
    id: 'job-ok-1',
    status: 'done',
    title: 'Normal English Video',
    subtitleDecision: 'embedded',
  });

  assert.match(html, /cloud-pill-done/);
  assert.doesNotMatch(html, /cloud-sub-decision/);
  assert.doesNotMatch(html, /data-override-sub/);
});

test('Settings HTML uses subtitleModeSelect with 3 modes and callouts instead of embedSubtitlesInput', () => {
  assert.doesNotMatch(indexHtml, /embedSubtitlesInput/);
  assert.match(indexHtml, /<select[^>]*id="subtitleModeSelect"/);
  assert.match(indexHtml, /<option value="auto">Tự động \(khuyến nghị\)<\/option>/);
  assert.match(indexHtml, /<option value="always">Luôn gắn<\/option>/);
  assert.match(indexHtml, /<option value="skip">Bỏ qua<\/option>/);
  assert.match(indexHtml, /Áp dụng mặc định khi bấm Save từ Extension hoặc Desktop/);
  assert.match(indexHtml, /Tiết kiệm Gemini:/);
  assert.match(indexHtml, /Lưu ý ca lồng tiếng:/);
});
