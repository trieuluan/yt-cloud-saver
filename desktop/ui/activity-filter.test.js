const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const CloudLibrary = require('./cloud-library.js');
const TranslateQueue = require('./translate-queue.js');
const SubtitleSource = require('./subtitle-source.js');

const appSource = fs.readFileSync(require.resolve('./app.js'), 'utf8');

function sliceBetween(startMarker, endMarker) {
  const start = appSource.indexOf(startMarker);
  assert.notEqual(start, -1, `Missing start marker: ${startMarker}`);
  const end = appSource.indexOf(endMarker, start);
  assert.notEqual(end, -1, `Missing end marker: ${endMarker}`);
  return appSource.slice(start, end);
}

const toolbarSlice = sliceBetween('function updateToolbarControls(', '\nfunction renderCloudJobCardHtml(');
const librarySlice = sliceBetween('function isYouTubeVideoId(', '\nasync function startCloudDownload(');
const subAndJobsSlice = sliceBetween('function computeSubBadges(', '\nconst TQ_ICONS');

function createMockEl(id = '') {
  let html = '';
  const classes = new Set();
  const attrs = new Map();
  return {
    id,
    writes: 0,
    textContent: '',
    scrollTop: 0,
    value: '',
    get innerHTML() {
      return html;
    },
    set innerHTML(next) {
      this.writes += 1;
      html = String(next);
    },
    classList: {
      toggle(cls, force) {
        if (force === undefined) {
          if (classes.has(cls)) classes.delete(cls);
          else classes.add(cls);
        } else if (force) {
          classes.add(cls);
        } else {
          classes.delete(cls);
        }
      },
      contains(cls) {
        return classes.has(cls);
      },
      add(cls) {
        classes.add(cls);
      },
      remove(cls) {
        classes.delete(cls);
      },
    },
    setAttribute(k, v) {
      attrs.set(k, String(v));
    },
    getAttribute(k) {
      return attrs.get(k) ?? null;
    },
    querySelector() {
      return null;
    },
    querySelectorAll() {
      return [];
    },
  };
}

function createHarness() {
  const countEls = ['all', 'cloud', 'translate', 'library'].map((key) => {
    const el = createMockEl(`count-${key}`);
    el.setAttribute('data-count-for', key);
    return el;
  });

  const dynamicLibIds = ['libSearchInput', 'libListWrap', 'libSortLabel', 'libSortMenu', 'libSearchClearBtn'];
  const dynamicEls = new Map();

  const tabActivity = createMockEl('tabActivity');
  const toolbarSortWrap = createMockEl('toolbarSortWrap');
  const toolbarSortLabel = createMockEl('toolbarSortLabel');
  const toolbarSortMenu = createMockEl('toolbarSortMenu');
  const jobsList = createMockEl('jobsList');

  const origDesc = Object.getOwnPropertyDescriptor(jobsList, 'innerHTML');
  Object.defineProperty(jobsList, 'innerHTML', {
    get() {
      return origDesc.get.call(this);
    },
    set(next) {
      origDesc.set.call(this, next);
      if (String(next).includes('id="libListWrap"')) {
        for (const id of dynamicLibIds) {
          dynamicEls.set(id, createMockEl(id));
        }
      } else {
        dynamicEls.clear();
      }
    },
  });

  const context = {
    CloudLibrary,
    TranslateQueue,
    SubtitleSource,
    OcrReview: {
      isOcrSource: (s) => String(s || '').toLowerCase().includes('ocr'),
      jobCaches: () => [],
    },
    ACTIVE_STATUSES: new Set(['queued', 'downloading', 'uploading']),
    latestOcrStatus: { ready: true, engineName: 'PP-OCRv5' },
    armedSubDeleteFile: null,
    activityFilter: 'all',
    activitySort: 'newest',
    latestJobs: [],
    latestTranslations: [],
    latestLibraryItems: [],
    latestLocalDownloads: {},
    latestSavedCount: 0,
    latestHasRemote: true,
    latestDownloadDir: '~/Downloads',
    librarySearchQuery: '',
    librarySort: 'newest',
    libraryPageLimit: 20,
    activeCloudDownloads: new Map(),
    cloudDownloadConflicts: new Map(),
    cloudDownloadErrors: new Map(),
    cloudDownloadOutcomes: new Map(),
    tabActivity,
    toolbarSortWrap,
    toolbarSortLabel,
    toolbarSortMenu,
    jobsList,
    document: {
      getElementById(id) {
        return dynamicEls.get(id) || null;
      },
      querySelectorAll(selector) {
        if (selector === '[data-count-for]') return countEls;
        return [];
      },
    },
    escapeHtml: (s) =>
      String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]),
    renderCloudJobCardHtml: (j) => `<div class="cloud-card" data-job="${j.id}">${j.title || j.id}</div>`,
    renderTranslateCard: (j) => `<div class="translate-card" data-job="${j.id}">${j.title || j.id}</div>`,
    positionDropdownMenu: () => {},
  };

  vm.createContext(context);
  vm.runInContext(`${toolbarSlice}\n${librarySlice}\n${subAndJobsSlice}`, context);

  return {
    context,
    jobsList,
    toolbarSortWrap,
    toolbarSortMenu,
    countEls,
    getLibEl: (id) => dynamicEls.get(id) || null,
    switchFilter(filter) {
      context.activityFilter = filter;
      context.renderJobs(context.latestJobs, context.latestTranslations);
    },
  };
}

const sampleTranslations = [
  {
    fileName: 'sub1.json',
    videoId: 'dQw4w9WgXcQ',
    title: 'Sample Sub Video',
    source: 'ocr',
    lineCount: 120,
    mismatchCount: 2,
    duplicateCount: 0,
    noiseCount: 0,
    reviewedCount: 0,
    sizeBytes: 4096,
  },
];

const sampleLibrary = [
  {
    videoId: 'dQw4w9WgXcQ',
    title: 'Sample Sub Video',
    remotePath: 'gdrive:YouTube Saved/Sample.mp4',
    size: 1024000,
    modifiedAt: '2026-12-01T10:00:00Z',
    hasSub: true,
  },
];

test('switching all -> library -> all restores Activity cards instead of staying stuck on Cloud Library', () => {
  const h = createHarness();
  h.context.latestJobs = [];
  h.context.latestTranslations = sampleTranslations;
  h.context.latestLibraryItems = sampleLibrary;
  h.context.latestSavedCount = 1;

  h.switchFilter('all');
  assert.match(h.jobsList.innerHTML, /sub-v2-card/);
  assert.equal(h.toolbarSortWrap.classList.contains('hidden'), false);

  h.switchFilter('library');
  assert.match(h.jobsList.innerHTML, /id="libListWrap"/);
  assert.match(h.getLibEl('libListWrap').innerHTML, /lib-row/);
  assert.equal(h.toolbarSortWrap.classList.contains('hidden'), true);

  h.switchFilter('all');
  assert.match(h.jobsList.innerHTML, /sub-v2-card/);
  assert.doesNotMatch(h.jobsList.innerHTML, /id="libListWrap"/);
  assert.equal(h.toolbarSortWrap.classList.contains('hidden'), false);
});

test('switching all -> empty cloud -> translate / all restores non-empty cards instead of stuck empty card', () => {
  const h = createHarness();
  h.context.latestJobs = [];
  h.context.latestTranslations = sampleTranslations;
  h.context.latestLibraryItems = sampleLibrary;
  h.context.latestSavedCount = 1;

  h.switchFilter('all');
  assert.match(h.jobsList.innerHTML, /sub-v2-card/);

  h.switchFilter('cloud');
  assert.match(h.jobsList.innerHTML, /Chưa có tác vụ Cloud nào/);
  assert.equal(h.toolbarSortWrap.classList.contains('hidden'), true);

  h.switchFilter('translate');
  assert.match(h.jobsList.innerHTML, /sub-v2-card/);
  assert.doesNotMatch(h.jobsList.innerHTML, /Chưa có tác vụ Cloud nào/);
  assert.equal(h.toolbarSortWrap.classList.contains('hidden'), false);

  h.switchFilter('cloud');
  assert.match(h.jobsList.innerHTML, /Chưa có tác vụ Cloud nào/);

  h.switchFilter('all');
  assert.match(h.jobsList.innerHTML, /sub-v2-card/);
  assert.doesNotMatch(h.jobsList.innerHTML, /Chưa có tác vụ Cloud nào/);
});

test('rapid round-trip transitions across all four filters always render matching content', () => {
  const h = createHarness();
  h.context.latestJobs = [];
  h.context.latestTranslations = sampleTranslations;
  h.context.latestLibraryItems = sampleLibrary;
  h.context.latestSavedCount = 1;

  const sequence = ['all', 'library', 'cloud', 'library', 'translate', 'cloud', 'all', 'translate', 'library', 'all'];
  for (const filter of sequence) {
    h.switchFilter(filter);
    if (filter === 'library') {
      assert.match(h.jobsList.innerHTML, /id="libListWrap"/);
      assert.match(h.getLibEl('libListWrap').innerHTML, /lib-row/);
    } else if (filter === 'cloud') {
      assert.match(h.jobsList.innerHTML, /Chưa có tác vụ Cloud nào/);
    } else {
      assert.match(h.jobsList.innerHTML, /sub-v2-card/);
      assert.doesNotMatch(h.jobsList.innerHTML, /id="libListWrap"/);
      assert.doesNotMatch(h.jobsList.innerHTML, /Chưa có tác vụ Cloud nào/);
    }
  }
});

test('2s polling renderJobs calls with unchanged data do not rewrite DOM nodes', () => {
  const h = createHarness();
  h.context.latestJobs = [];
  h.context.latestTranslations = sampleTranslations;
  h.context.latestLibraryItems = sampleLibrary;
  h.context.latestSavedCount = 1;

  // 1. Non-empty Activity view
  h.switchFilter('all');
  const activityWritesAfterEnter = h.jobsList.writes;
  const sortMenuWritesAfterEnter = h.toolbarSortMenu.writes;
  for (let i = 0; i < 4; i += 1) {
    h.context.renderJobs(h.context.latestJobs, h.context.latestTranslations);
  }
  assert.equal(h.jobsList.writes, activityWritesAfterEnter);
  assert.equal(h.toolbarSortMenu.writes, sortMenuWritesAfterEnter);

  // 2. Empty Cloud view
  h.switchFilter('cloud');
  const cloudWritesAfterEnter = h.jobsList.writes;
  for (let i = 0; i < 4; i += 1) {
    h.context.renderJobs(h.context.latestJobs, h.context.latestTranslations);
  }
  assert.equal(h.jobsList.writes, cloudWritesAfterEnter);

  // 3. Cloud Library view
  h.switchFilter('library');
  const libWrap = h.getLibEl('libListWrap');
  const libSortMenu = h.getLibEl('libSortMenu');
  const jobsWritesOnLibEnter = h.jobsList.writes;
  const wrapWritesOnLibEnter = libWrap.writes;
  const libMenuWritesOnEnter = libSortMenu.writes;
  for (let i = 0; i < 4; i += 1) {
    h.context.renderJobs(h.context.latestJobs, h.context.latestTranslations);
  }
  assert.equal(h.jobsList.writes, jobsWritesOnLibEnter);
  assert.equal(libWrap.writes, wrapWritesOnLibEnter);
  assert.equal(libSortMenu.writes, libMenuWritesOnEnter);
});

test('YTCL-70: single row per video (no .job-banner), orphan done translate hidden, and single primary CTA', () => {
  const h = createHarness();
  const nowIso = new Date().toISOString();
  h.context.latestJobs = [
    {
      id: 'tr_done_match',
      kind: 'translate',
      videoId: 'dQw4w9WgXcQ',
      title: 'Sample Sub Video',
      targetLang: 'Vietnamese',
      status: 'done',
      updatedAt: nowIso,
      createdAt: nowIso,
    },
    {
      id: 'tr_done_orphan',
      kind: 'translate',
      videoId: 'deleted_vid',
      title: 'Deleted Sub Video',
      targetLang: 'Vietnamese',
      status: 'done',
      updatedAt: nowIso,
      createdAt: nowIso,
    },
  ];
  h.context.latestTranslations = sampleTranslations;

  h.switchFilter('all');
  const html = h.jobsList.innerHTML;
  assert.doesNotMatch(html, /job-banner/);
  assert.doesNotMatch(html, /Deleted Sub Video/);
  assert.equal((html.match(/class="sub-v2-card /g) || []).length, 1);
  assert.equal((html.match(/Duyệt &amp; Sửa \(2\) ›/g) || []).length, 1);
  assert.doesNotMatch(html, /Duyệt &amp; Sửa Sub/);
});

test('YTCL-70: "Vừa dịch xong" badge respects 30-minute window and skips isOldVersion', () => {
  const h = createHarness();
  const now = Date.now();
  const fiveMinAgo = new Date(now - 5 * 60 * 1000).toISOString();
  const thirtyOneMinAgo = new Date(now - 31 * 60 * 1000).toISOString();

  h.context.latestJobs = [
    {
      id: 'tr_fresh',
      kind: 'translate',
      videoId: 'vid_fresh',
      targetLang: 'Vietnamese',
      status: 'done',
      updatedAt: fiveMinAgo,
      createdAt: fiveMinAgo,
    },
    {
      id: 'tr_stale',
      kind: 'translate',
      videoId: 'vid_stale',
      targetLang: 'Vietnamese',
      status: 'done',
      updatedAt: thirtyOneMinAgo,
      createdAt: thirtyOneMinAgo,
    },
  ];
  h.context.latestTranslations = [
    {
      fileName: 'fresh_vi.json',
      videoId: 'vid_fresh',
      title: 'Fresh Sub',
      targetLang: 'Vietnamese',
      source: 'ocr',
      lineCount: 100,
      mismatchCount: 0,
      duplicateCount: 0,
      noiseCount: 5,
      reviewedCount: 0,
      sizeBytes: 2048,
      isDraft: true,
      isOldVersion: false,
    },
    {
      fileName: 'fresh_old_en.json',
      videoId: 'vid_fresh',
      title: 'Fresh Sub Old',
      targetLang: 'English',
      source: 'ocr',
      lineCount: 100,
      mismatchCount: 0,
      duplicateCount: 0,
      noiseCount: 0,
      reviewedCount: 2,
      sizeBytes: 2048,
      isDraft: false,
      isOldVersion: true,
    },
    {
      fileName: 'stale_vi.json',
      videoId: 'vid_stale',
      title: 'Stale Sub',
      targetLang: 'Vietnamese',
      source: 'ocr',
      lineCount: 100,
      mismatchCount: 0,
      duplicateCount: 0,
      noiseCount: 3,
      reviewedCount: 0,
      sizeBytes: 2048,
      isDraft: true,
      isOldVersion: false,
    },
  ];

  h.switchFilter('all');
  const html = h.jobsList.innerHTML;
  assert.match(html, /sub-fresh-pill">✓ Vừa dịch xong · 5 phút trước</);
  assert.doesNotMatch(html, /31 phút trước/);
  const oldCardIdx = html.indexOf('data-sub-card="fresh_old_en.json"');
  assert.notEqual(oldCardIdx, -1);
  assert.equal(html.slice(Math.max(0, oldCardIdx - 40), oldCardIdx).includes('is-recent'), false);
});

test('YTCL-70: splits Cần rà soát & Thư viện phụ đề disjointly and hides empty Cần rà soát', () => {
  const h = createHarness();
  h.context.latestTranslations = [
    {
      fileName: 'rev1.json',
      videoId: 'v1',
      title: 'Review 1',
      source: 'ocr',
      lineCount: 50,
      mismatchCount: 2,
      duplicateCount: 1,
      noiseCount: 2,
      reviewedCount: 0,
      sizeBytes: 1000,
      isDraft: true,
    },
    {
      fileName: 'clean1.json',
      videoId: 'v2',
      title: 'Clean 1',
      source: 'whisper',
      lineCount: 80,
      mismatchCount: 0,
      duplicateCount: 0,
      noiseCount: 0,
      reviewedCount: 0,
      sizeBytes: 1200,
    },
  ];

  h.switchFilter('all');
  const html = h.jobsList.innerHTML;
  assert.match(html, /Cần rà soát <span class="group-count">1 bản sub<\/span>/);
  assert.match(html, /5 mục chưa duyệt/);
  assert.match(html, /Thư viện phụ đề <span class="group-count">1 bản sub<\/span>/);

  h.context.latestTranslations = [h.context.latestTranslations[1]];
  h.switchFilter('all');
  assert.doesNotMatch(h.jobsList.innerHTML, /Cần rà soát/);
  assert.match(h.jobsList.innerHTML, /Thư viện phụ đề <span class="group-count">1 bản sub<\/span>/);
});

test('YTCL-70: places Cần rà soát above Hàng chờ & lỗi and Đã xong gần đây', () => {
  const h = createHarness();
  const nowIso = new Date().toISOString();
  h.context.latestJobs = [
    { id: 'c_run', kind: 'cloud', status: 'downloading', title: 'Cloud Running', updatedAt: nowIso, createdAt: nowIso },
    { id: 't_err', kind: 'translate', status: 'error', title: 'Translate Error', updatedAt: nowIso, createdAt: nowIso },
    { id: 'c_done', kind: 'cloud', status: 'done', title: 'Cloud Done', updatedAt: nowIso, createdAt: nowIso },
  ];
  h.context.latestTranslations = [
    {
      fileName: 'rev1.json',
      videoId: 'v1',
      title: 'Review Item',
      source: 'ocr',
      lineCount: 10,
      mismatchCount: 1,
      duplicateCount: 0,
      noiseCount: 0,
      reviewedCount: 0,
      sizeBytes: 500,
      isDraft: true,
    },
    {
      fileName: 'clean1.json',
      videoId: 'v2',
      title: 'Clean Item',
      source: 'ocr',
      lineCount: 20,
      mismatchCount: 0,
      duplicateCount: 0,
      noiseCount: 0,
      reviewedCount: 1,
      sizeBytes: 600,
    },
  ];

  h.switchFilter('all');
  const html = h.jobsList.innerHTML;
  const idxRunning = html.indexOf('Đang thực hiện');
  const idxReview = html.indexOf('Cần rà soát');
  const idxQueue = html.indexOf('Hàng chờ &amp; lỗi');
  const idxDoneCloud = html.indexOf('Đã xong gần đây');
  const idxLibrary = html.indexOf('Thư viện phụ đề');
  assert.ok(idxRunning !== -1 && idxReview !== -1 && idxQueue !== -1 && idxDoneCloud !== -1 && idxLibrary !== -1);
  assert.ok(idxRunning < idxReview);
  assert.ok(idxReview < idxQueue);
  assert.ok(idxQueue < idxDoneCloud);
  assert.ok(idxDoneCloud < idxLibrary);

  h.context.latestJobs = h.context.latestJobs.slice(1);
  h.switchFilter('all');
  const htmlNoRun = h.jobsList.innerHTML;
  assert.ok(htmlNoRun.indexOf('Cần rà soát') < htmlNoRun.indexOf('Hàng chờ &amp; lỗi'));
  assert.ok(htmlNoRun.indexOf('Cần rà soát') < htmlNoRun.indexOf('Đã xong gần đây'));
});

test('YTCL-70: Thư viện Cloud chip counts only Drive items (remotePath != null) and view filters local-only', () => {
  const h = createHarness();
  h.context.latestJobs = [];
  h.context.latestTranslations = sampleTranslations;
  h.context.latestSavedCount = 1;
  h.context.latestLibraryItems = [
    ...sampleLibrary,
    { videoId: 'localOnly1', title: 'Local Only Item', remotePath: null, size: null, modifiedAt: null, hasSub: true },
  ];

  h.switchFilter('all');
  const libCountEl = h.countEls.find((el) => el.getAttribute('data-count-for') === 'library');
  assert.equal(libCountEl.textContent, '1');

  h.switchFilter('library');
  const libWrapHtml = h.getLibEl('libListWrap').innerHTML;
  assert.match(libWrapHtml, /Sample Sub Video/);
  assert.doesNotMatch(libWrapHtml, /Local Only Item/);
});
