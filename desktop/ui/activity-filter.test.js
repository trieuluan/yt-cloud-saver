const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const CloudLibrary = require('./cloud-library.js');
const TranslateQueue = require('./translate-queue.js');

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
