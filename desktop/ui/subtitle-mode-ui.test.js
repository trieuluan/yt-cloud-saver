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
  '\nasync function confirmOverrideSubtitles('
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

test('cloud progress displays optional stats and warns only above 5 GB', () => {
  const job = { id: 'progress', status: 'downloading', phase: 'download', title: 'Video' };
  const html = renderCloudJobCardHtml({ ...job, sizeText: '2 GB / ~6 GB', speedText: '4 MB/s · còn ~10:00', phaseTotalBytes: 6_000_000_000 });
  assert.match(html, /2 GB \/ ~6 GB/);
  assert.match(html, /4 MB\/s · còn ~10:00/);
  assert.match(html, /Dung lượng ước tính trên 5 GB/);
  assert.doesNotMatch(renderCloudJobCardHtml({ ...job, sizeText: '2 GB / ~5 GB', phaseTotalBytes: 5_000_000_000 }), /cloud-size-warning|ETA/);
  assert.doesNotMatch(renderCloudJobCardHtml({ ...job, sizeText: '2 GB / 6 GB', phaseTotalBytes: 6_000_000_000 }), /cloud-size-warning/);
  assert.match(renderCloudJobCardHtml({ ...job, isEstimatedSize: true, phaseTotalBytes: 6_000_000_000 }), /cloud-size-warning/);
  assert.doesNotMatch(renderCloudJobCardHtml(job), /cloud-size-warning|ETA/);
  assert.match(renderCloudJobCardHtml({ ...job, etaText: '<script>' }), /ETA &lt;script&gt;/);
});

test('cloud subtitle processing shows actual progress', () => {
  const job = { id: 'sub', status: 'downloading', phase: 'download', stageCode: 'embedding_subs', progress: 42, phaseProgress: 100 };
  assert.match(renderCloudJobCardHtml(job), /Đang xử lý phụ đề · 42%/);
  assert.doesNotMatch(renderCloudJobCardHtml({ ...job, stageCode: 'checking_sub_lang' }), /xử lý phụ đề · \d+%/);
});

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

test('renderCloudJobCardHtml renders skipped_same_lang badge, dynamic audio language, and Gắn sub anyway button', () => {
  const html = renderCloudJobCardHtml({
    id: 'job-skip-1',
    status: 'done',
    title: 'Review Mac Mini M4',
    sizeText: '120 MB',
    subtitleDecision: 'skipped_same_lang',
    detectedAudioLang: 'vi',
    subtitleReason: 'Audio trùng ngôn ngữ đích, không phát hiện hardsub ngoại ngữ · Tiết kiệm AI',
  });

  assert.match(html, /cloud-pill-skip/);
  assert.match(html, /Bỏ qua sub · Tiếng Việt/);
  assert.match(html, /Audio trùng ngôn ngữ đích/);
  assert.match(html, /data-override-sub="job-skip-1"/);
  assert.match(html, /Gắn sub anyway/);

  const jaHtml = renderCloudJobCardHtml({
    id: 'job-skip-ja',
    status: 'done',
    title: 'Japanese Tech Review',
    subtitleDecision: 'skipped_same_lang',
    detectedAudioLang: 'ja',
  });
  assert.match(jaHtml, /Bỏ qua sub · Tiếng Nhật/);
});

test('renderCloudJobCardHtml renders uncertain_embedded warning badge without retry button', () => {
  const html = renderCloudJobCardHtml({
    id: 'job-warn-1',
    status: 'done',
    title: 'Vlog song ngữ',
    subtitleDecision: 'uncertain_embedded',
    subtitleReason: 'Độ tin cậy nhận diện thấp (58%) · Đã dịch & gắn sub an toàn',
  });

  assert.match(html, /cloud-pill-warn/);
  assert.match(html, /Không chắc → vẫn gắn/);
  assert.match(html, /Độ tin cậy nhận diện thấp \(58%\)/);
  assert.match(html, /Track: AI Sub/);
  assert.doesNotMatch(html, /data-override-sub/);
});

test('renderCloudJobCardHtml renders embed_failed error badge and retry button', () => {
  const html = renderCloudJobCardHtml({
    id: 'job-err-1',
    status: 'done',
    title: 'Documentary AI 2026',
    subtitleDecision: 'embed_failed',
    subtitleReason: 'Chưa gắn được sub (Gemini 429) · Đã lưu MP4 gốc',
  });

  assert.match(html, /cloud-pill-err-sub/);
  assert.match(html, /Lỗi gắn sub · MP4 gốc/);
  assert.match(html, /Gemini 429/);
  assert.match(html, /data-override-sub="job-err-1"/);
  assert.match(html, /Thử gắn lại sub/);
});

test('renderCloudJobCardHtml strips raw upstream JSON from embed_failed reason', () => {
  const html = renderCloudJobCardHtml({
    id: 'job-err-json',
    status: 'done',
    title: 'Me at the zoo',
    subtitleDecision: 'embed_failed',
    subtitleReason:
      'Chưa gắn được sub (Gemini HTTP 400 Bad Request: {"error":{"code":400,"details":[{"@type":"type.googleapis.com/google.rpc.ErrorInfo","domain...) · Đã lưu MP4 gốc',
  });

  assert.match(html, /Chưa gắn được sub \(Gemini HTTP 400 Bad Request\) · Đã lưu MP4 gốc/);
  assert.doesNotMatch(html, /googleapis\.com/);
  assert.doesNotMatch(html, /\{"error"/);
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

test('Desktop HTML moves subtitle selector into quickSaveForm and removes card from AI tab', () => {
  assert.doesNotMatch(indexHtml, /embedSubtitlesInput/);
  assert.doesNotMatch(indexHtml, /id="subtitleModeSelect"/);
  assert.doesNotMatch(indexHtml, /Gắn phụ đề dịch \(\.srt\) vào file MP4/);

  const quickSaveSlice = sliceBetween(indexHtml, '<form id="quickSaveForm"', '</form>');
  assert.match(quickSaveSlice, /<select[^>]*id="quickSubtitleModeSelect"/);
  assert.match(quickSaveSlice, /<option value="auto"/);
  assert.match(quickSaveSlice, /<option value="always"/);
  assert.match(quickSaveSlice, /<option value="skip"/);
});

test('Desktop persistSettings does not overwrite subtitleMode and quickSaveForm passes temporary override only', () => {
  const persistSlice = sliceBetween(appJs, 'async function persistSettings()', '\nasync function handleConnectDrive(');
  assert.doesNotMatch(persistSlice, /subtitleMode\s*:/);

  const quickSubmitSlice = sliceBetween(appJs, "quickSaveForm.addEventListener('submit'", '\nbrowseBtn.addEventListener');
  assert.match(quickSubmitSlice, /subtitleMode:\s*chosenMode/);
  assert.match(quickSubmitSlice, /quickSubOverridden\s*=\s*false/);
});
