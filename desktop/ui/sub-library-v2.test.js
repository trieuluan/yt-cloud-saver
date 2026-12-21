const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const CloudLibrary = require('./cloud-library.js');
const AppTooltip = require('./tooltip.js');
const SubtitleSource = require('./subtitle-source.js');

const appSource = fs.readFileSync(require.resolve('./app.js'), 'utf8');
const helpersSlice = appSource.slice(
  appSource.indexOf('function isYouTubeVideoId('),
  appSource.indexOf('\nfunction renderLibraryMoreMenu('),
);
const subCardSlice = appSource.slice(
  appSource.indexOf('function computeSubBadges('),
  appSource.indexOf('\nfunction renderJobs('),
);

const context = {
  CloudLibrary,
  SubtitleSource,
  SubtitleStatus: require('./subtitle-status.js'),
  OcrReview: { isOcrSource: (s) => String(s || '').toLowerCase().includes('ocr') },
  latestOcrStatus: { ready: true, engineName: 'PP-OCRv5' },
  armedSubDeleteFile: null,
  escapeHtml: (s) =>
    String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]),
};
vm.createContext(context);
vm.runInContext(`${helpersSlice}\n${subCardSlice}`, context);

test('partial subtitles show retry and export explanation outside the menu', () => {
  for (const mismatchCount of [0, 1]) {
    const html = context.renderSubLibraryCard({ fileName: 'partial.json', complete: false, mismatchCount });
    assert.match(html, /sub-v2-actions[\s\S]*?data-retranslate-sub="partial.json"[\s\S]*?Dịch lại[\s\S]*?export-dropdown/);
    assert.match(html, /Chưa dịch xong · chưa thể xuất/);
    const exports = html.match(/<button[^>]*data-export-sub="partial\.json"[^>]*>/g);
    assert.equal(exports.length, 3);
    for (const button of exports) assert.match(button, /disabled aria-disabled="true" title="Chờ dịch xong"/);
  }
  const done = context.renderSubLibraryCard({ fileName: 'done.json', complete: true });
  assert.doesNotMatch(done, /Chưa dịch xong · chưa thể xuất/);
  for (const button of done.match(/<button[^>]*data-export-sub="done\.json"[^>]*>/g)) assert.doesNotMatch(button, /disabled/);
});

test('hidden subtitle metadata cannot intercept chip clicks on hover or focus', () => {
  const css = fs.readFileSync(require.resolve('./styles.css'), 'utf8');
  assert.match(css, /\.sub-v2-card:hover \.lib-meta-text,\s*\.sub-v2-card:focus-within \.lib-meta-text\s*\{[^}]*opacity:\s*0;[^}]*pointer-events:\s*none;/);
});

test('Subtitle Library V2 card renders 2 rows for pending items, +N overflow, and Bản tạm/Bản cũ', () => {
  const html = context.renderSubLibraryCard({
    fileName: 'long_vi.json',
    videoId: 'dQw4w9WgXcQ',
    title: 'Very Long Title That Should Clamp At 2 Lines',
    targetLang: 'Vietnamese',
    source: 'ocr',
    lineCount: 620,
    mismatchCount: 12,
    duplicateCount: 5,
    noiseCount: 3,
    reviewedCount: 2,
    sizeBytes: 86220,
    isDraft: true,
    isOldVersion: true,
  });

  assert.match(html, /sub-v2-card highlight/);
  assert.match(html, /sub-source-pill tone-ocr is-compact/);
  assert.match(html, />Video OCR</);
  assert.match(html, /Duyệt &amp; Sửa \(20\) ›/);
  assert.match(html, /12 sai frame/);
  assert.match(html, /5 trùng/);
  assert.match(html, /3 nhiễu/);
  assert.match(html, /lib-badge-overflow[^>]*>\+3</);
  assert.match(html, /Bản tạm/);
  assert.match(html, /Bản cũ/);
  assert.match(html, /youtu\.be\/dQw4w9WgXcQ ⧉ Sao chép/);
  assert.match(html, /data-sub-reveal="long_vi\.json"/);
  assert.match(html, /data-sub-delete="long_vi\.json"/);
});

test('Subtitle Library V2 clean card renders 1 row, hides Bản tạm when pendingCount === 0, and handles 0 URL', () => {
  const cleanOcr = context.renderSubLibraryCard({
    fileName: 'local_only_vi.json',
    videoId: 'local_1234567890abcdef',
    title: 'React Server Components Deep Dive',
    targetLang: 'Vietnamese',
    source: 'ocr',
    lineCount: 96,
    mismatchCount: 0,
    duplicateCount: 0,
    noiseCount: 0,
    reviewedCount: 5,
    sizeBytes: 12800,
    isDraft: true, // backend edge case: UI must still suppress Bản tạm when pendingCount === 0
    isOldVersion: true,
  });

  assert.match(cleanOcr, /sub-v2-card is-clean/);
  assert.match(cleanOcr, /Đã sạch/);
  assert.match(cleanOcr, /class="badge-explain"[^>]*data-tooltip="Phiên bản cũ của cùng video"[^>]*data-tooltip-sub="Đã có bản phụ đề mới hơn trong thư viện"[^>]*>Bản cũ</);
  assert.doesNotMatch(cleanOcr, /Bản tạm/);
  assert.match(cleanOcr, /Lịch sử sửa/);
  assert.match(cleanOcr, /data-ocr-review-state="history"/);
  assert.match(cleanOcr, /ID: local_12…/);
  assert.doesNotMatch(cleanOcr, /youtu\.be/);

  const whisperCard = context.renderSubLibraryCard({
    fileName: 'whisper_vi.json',
    videoId: '9bZkp7q19f0',
    title: 'Podcast #142',
    targetLang: 'Vietnamese',
    source: 'Whisper small',
    lineCount: 412,
    mismatchCount: 0,
    duplicateCount: 0,
    noiseCount: 0,
    reviewedCount: 0,
    sizeBytes: 51200,
    isDraft: false,
    isOldVersion: false,
  });

  assert.match(whisperCard, /Whisper small/);
  assert.doesNotMatch(whisperCard, /↓ \.srt ▾/);
  assert.match(whisperCard, /aria-haspopup="menu"/);
  assert.match(whisperCard, /role="menu"/);
  assert.match(whisperCard, /data-export-mode="translated"/);
  assert.match(whisperCard, /Mặc định/);
  assert.match(whisperCard, /data-export-mode="original"/);
  assert.match(whisperCard, /data-export-mode="bilingual"/);
  assert.match(whisperCard, /youtu\.be\/9bZkp7q19f0/);

  const recentReviewCard = context.renderSubLibraryCard({
    fileName: 'recent_vi.json',
    videoId: 'dQw4w9WgXcQ',
    title: 'Recent Video',
    targetLang: 'Vietnamese',
    source: 'ocr',
    lineCount: 120,
    mismatchCount: 0,
    duplicateCount: 0,
    noiseCount: 5,
    reviewedCount: 0,
    sizeBytes: 2048,
    isDraft: true,
    isOldVersion: false,
  }, null, null, 'Vừa dịch xong · 2 phút trước');
  assert.match(recentReviewCard, /sub-v2-card highlight is-recent/);
  assert.match(recentReviewCard, /sub-fresh-pill">✓ Vừa dịch xong · 2 phút trước</);
  assert.match(recentReviewCard, /class="badge-explain"[^>]*data-tooltip="Bản tạm — còn 5 mục OCR chưa duyệt"[^>]*data-tooltip-sub="Duyệt xong sẽ tự chuyển sang trạng thái Đã sạch trong Thư viện"[^>]*>Bản tạm</);

  const css = fs.readFileSync(require.resolve('./styles.css'), 'utf8');
  assert.match(css, /\.sub-v2-clean-sub\s*\{[^}]*min-height:\s*20px;/);
  assert.match(css, /\.sub-dot-badge\.noise\s+\.lib-badge-dot\s*\{\s*background:\s*#8b95a7;/);
  assert.doesNotMatch(css, /\.sub-dot-badge\.noise\s+\.lib-badge-dot\s*\{\s*background:\s*#ef4444;/);
});

test('subtitle card reserves chip space and aligns actions with the title', () => {
  const css = fs.readFileSync(require.resolve('./styles.css'), 'utf8');
  assert.match(css, /\.sub-v2-top\s*\{[^}]*align-items:\s*flex-start/);
  assert.doesNotMatch(css, /\.sub-v2-card\.is-clean\s+\.sub-v2-top\s*\{/);
  assert.match(css, /\.sub-v2-title\s*\{[^}]*-webkit-line-clamp:\s*2/);
  assert.match(css, /\.sub-v2-clean-sub,\s*\.sub-v2-bottom\s*\{[^}]*flex-wrap:\s*wrap/);
  assert.match(css, /\.sub-v2-card\s+\.lib-badges\s*\{[^}]*flex-wrap:\s*wrap/);
  assert.match(css, /\.sub-v2-card\s+\.lib-meta-slot\s*\{[^}]*display:\s*grid[^}]*flex-shrink:\s*0[^}]*margin-left:\s*auto/);
  assert.match(css, /\.sub-v2-card\s+\.lib-meta-slot\s*>\s*\*\s*\{[^}]*grid-area:\s*1\s*\/\s*1/);
  assert.match(css, /\.sub-v2-card:focus-within\s+\.lib-yt-chip/);
});

test('AppTooltip checks truncation, timing constants, and non-overlapping positioning', () => {
  assert.equal(AppTooltip.OPEN_DELAY_MS, 400);
  assert.equal(AppTooltip.isTruncated({ scrollWidth: 200, clientWidth: 200, scrollHeight: 34, clientHeight: 34 }), false);
  assert.equal(AppTooltip.isTruncated({ scrollWidth: 240, clientWidth: 200, scrollHeight: 34, clientHeight: 34 }), true);
  assert.equal(AppTooltip.isTruncated({ scrollWidth: 200, clientWidth: 200, scrollHeight: 50, clientHeight: 34 }), true);

  const mockAttr = (attrs) => ({
    getAttribute: (k) => attrs[k] ?? null,
    hasAttribute: (k) => Object.prototype.hasOwnProperty.call(attrs, k),
    scrollWidth: attrs._sw ?? 100,
    clientWidth: attrs._cw ?? 100,
    scrollHeight: attrs._sh ?? 20,
    clientHeight: attrs._ch ?? 20,
  });

  assert.equal(AppTooltip.shouldShowFor(mockAttr({ 'data-tooltip': 'Full', 'data-tooltip-truncate': '' })), false);
  assert.equal(
    AppTooltip.shouldShowFor(mockAttr({ 'data-tooltip': 'Full', 'data-tooltip-truncate': '', _sw: 150, _cw: 100 })),
    true,
  );
  assert.equal(AppTooltip.shouldShowFor(mockAttr({ 'data-tooltip': 'Always' })), true);

  const posTop = AppTooltip.computeTooltipPosition(
    { left: 16, top: 120, bottom: 154 },
    { width: 280, height: 48 },
    { width: 520, height: 680 },
  );
  assert.equal(posTop.placement, 'top');
  assert.equal(posTop.top, 66);
  assert.equal(posTop.left, 16);

  const posFlip = AppTooltip.computeTooltipPosition(
    { left: 16, top: 20, bottom: 54 },
    { width: 280, height: 48 },
    { width: 520, height: 680 },
  );
  assert.equal(posFlip.placement, 'bottom');
  assert.equal(posFlip.top, 60);
});

test('Subtitle Library V2 card renders .bak pill normal and duplicate warning without leaking paths', () => {
  const withDup = context.renderSubLibraryCard({
    fileName: 'dup_vi.json',
    videoId: '2lzyhJFHXdQ',
    title: 'Video có bản trùng',
    targetLang: 'Vietnamese',
    source: 'hardsub-ocr',
    lineCount: 1606,
    mismatchCount: 0,
    duplicateCount: 0,
    noiseCount: 0,
    reviewedCount: 5,
    sizeBytes: 953241,
    backupCount: 3,
    backupDuplicateCount: 1,
  });
  assert.match(withDup, /class="bak-pill-btn has-dup"/);
  assert.match(withDup, /3 bản \.bak · 1 trùng/);
  assert.doesNotMatch(withDup, /\/Users\//);

  const noDup = context.renderSubLibraryCard({
    fileName: 'nodup_vi.json',
    videoId: '2lzyhJFHXdQ',
    title: 'Video không trùng',
    targetLang: 'Vietnamese',
    source: 'hardsub-ocr',
    lineCount: 120,
    mismatchCount: 0,
    duplicateCount: 0,
    noiseCount: 0,
    reviewedCount: 0,
    sizeBytes: 20480,
    backupCount: 2,
    backupDuplicateCount: 0,
  });
  assert.match(noDup, /class="bak-pill-btn"/);
  assert.match(noDup, /2 bản \.bak</);
  assert.doesNotMatch(noDup, /has-dup/);
});

test('Subtitle Library V2 renders Vietnamese source labels and OCR engine across all 4 sources', () => {
  const yt = context.renderSubLibraryCard({
    fileName: 'yt_vi.json',
    videoId: '9bZkp7q19f0',
    title: 'YouTube CC Video',
    source: 'youtube-cc',
    lineCount: 100,
    sizeBytes: 10240,
  });
  assert.match(yt, /tone-yt/);
  assert.match(yt, />YouTube CC</);

  const ocrVision = context.renderSubLibraryCard({
    fileName: 'ocr_vi.json',
    videoId: 'CwO-1ztHrm0',
    title: 'OCR Apple Vision Video',
    source: 'hardsub-ocr',
    ocrEngine: 'apple-vision',
    lineCount: 200,
    sizeBytes: 20480,
  });
  assert.match(ocrVision, /tone-ocr/);
  assert.match(ocrVision, />Video OCR</);
  assert.match(ocrVision, /sub-source-engine">· Apple Vision</);
  assert.match(ocrVision, /Đã sạch/);

  const hybridPpocr = context.renderSubLibraryCard({
    fileName: 'hybrid_vi.json',
    videoId: 'dQw4w9WgXcQ',
    title: 'Hybrid Video',
    source: 'hardsub-ocr+whisper',
    ocrEngine: 'ppocr-onnx',
    lineCount: 300,
    mismatchCount: 2,
    sizeBytes: 30720,
  });
  assert.match(hybridPpocr, /tone-hybrid is-compact/);
  assert.match(hybridPpocr, />Video OCR \+ Whisper</);
  assert.match(hybridPpocr, /sub-source-engine">· PP-OCR</);

  const whisper = context.renderSubLibraryCard({
    fileName: 'wh_vi.json',
    videoId: '7k8m9n0p1q2',
    title: 'Whisper Video',
    source: 'whisper',
    lineCount: 150,
    sizeBytes: 15360,
  });
  assert.match(whisper, /tone-whisper/);
  assert.match(whisper, />Whisper STT</);
});
