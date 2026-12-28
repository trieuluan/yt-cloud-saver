const assert = require('node:assert/strict');
const OcrReview = require('./ocr-review.js');
assert.equal(OcrReview.signEvidenceTime({ startMs: 1500, endMs: 2700 }), 1500);
assert.equal(OcrReview.signEvidenceTime({ startMs: 1500, endMs: 2700, evidenceMs: 1650 }), 1650);
assert.equal(OcrReview.signEvidenceTime({ startMs: 1500, endMs: 3500 }), 2500);

const cue = { original: '背景这是对话内容噪声', ocrReview: { suggestion: { kind: 'trim', keep: '这是对话内容', stableFrames: 2, locked: false } } };
assert.equal(OcrReview.safeTrim(cue), true);
assert.equal(OcrReview.problemLabel(cue), 'Thừa ký tự');
assert.equal(OcrReview.problemLabel({ original: 'noise', ocrReview: { suggestion: { kind: 'trim', keep: 'noise' } } }), 'Chữ sai so với frame');
assert.equal(OcrReview.problemLabel({ original: 'A', ocrReview: { suggestion: { kind: 'duplicate' } } }), 'Cue trùng lặp');
assert.deepEqual(OcrReview.originalParts(cue), ['背景', '这是对话内容', '噪声']);
assert.deepEqual(OcrReview.originalParts({ original: '原文', ocrReview: { suggestion: { kind: 'keep' } } }), ['', '原文', '']);
assert.equal(OcrReview.safeTrim({ ...cue, ocrReview: { suggestion: { ...cue.ocrReview.suggestion, stableFrames: 1 } } }), false);
assert.equal(OcrReview.safeTrim({ ...cue, ocrReview: { suggestion: { ...cue.ocrReview.suggestion, locked: true } } }), false);
assert.equal(OcrReview.safeTrim({ ...cue, ocrReview: { suggestion: { ...cue.ocrReview.suggestion, keep: '这是' } } }), false);
assert.deepEqual(OcrReview.bulk([cue, { ...cue, ocrReview: { ...cue.ocrReview, decision: 'kept' } }]).map((entry) => entry.index), [0]);

const sign = { original: '屏幕文字', ocrReview: { suggestion: { kind: 'sign', locked: false, keep: null } } };
const protectedCue = { original: '去', ocrReview: { suggestion: { kind: 'keep', locked: true, keep: null } } };
const uncertainCue = { original: '不确定的字幕', ocrReview: { suggestion: { kind: 'uncertain', locked: false, keep: null } } };
const cues = [cue, sign, protectedCue, uncertainCue];
assert.deepEqual(OcrReview.reviewQueue(cues), [0]);
const backgroundCue = { original: '•••', ocrReview: { suggestion: { kind: 'background', keep: null } } };
assert.deepEqual(OcrReview.reviewQueue([backgroundCue]), [0]);
assert.equal(OcrReview.categoryOf(backgroundCue), 'noise');
assert.equal(OcrReview.problemLabel(backgroundCue), 'Nhiễu không phải thoại');
assert.equal(OcrReview.matches(backgroundCue, 'noise'), true);
assert.equal(OcrReview.hasReview({ cues: [backgroundCue] }), true);
const uncertainWithProposal = { original: '不确定的字幕', ocrReview: { suggestion: { kind: 'uncertain', locked: false, keep: '不确定的字幕改' } } };
assert.deepEqual(OcrReview.reviewQueue([uncertainCue, uncertainWithProposal]), [1]);
assert.equal(OcrReview.canApply(cue), true);
assert.equal(OcrReview.canApply({ original: '完整', ocrReview: { suggestion: { kind: 'trim', keep: '完整' } } }), false);
assert.equal(OcrReview.canApply({ original: '完整 ', ocrReview: { suggestion: { kind: 'trim', keep: ' 完整' } } }), false);
assert.equal(OcrReview.signCues(cues)[0].index, 1);
assert.equal(OcrReview.isProtected(protectedCue), true);
assert.equal(OcrReview.isProtected(cue), false);
assert.deepEqual(OcrReview.evidenceStats({ images: [{ file: 'a' }, { file: 'b' }], referencedImages: 2, availableImages: 0 }), { availableImages: 0, referencedImages: 2, images: [] });
assert.deepEqual(OcrReview.evidenceStats({ images: [{ file: 'a' }, { file: 'b' }], referencedImages: 2, availableImages: 1 }), { availableImages: 1, referencedImages: 2, images: [{ file: 'a' }] });
assert.deepEqual(OcrReview.evidenceStats({ images: [{ file: 'a' }, { file: 'b' }] }), { availableImages: 2, referencedImages: 2, images: [{ file: 'a' }, { file: 'b' }] });

const queue = [0, 2];
const decisions = { 0: 'accepted' };
assert.equal(OcrReview.firstPending(queue, decisions), 1);
assert.equal(OcrReview.nextPending(0, queue, decisions), 1);
assert.equal(OcrReview.nextPending(1, queue, decisions), 2);
const snapshot = OcrReview.snapshotState(1, decisions, [0]);
assert.equal(snapshot.position, 1);
assert.deepEqual(snapshot.decisions, decisions);
assert.deepEqual(snapshot.postponed, [0]);
assert.deepEqual(OcrReview.decisionChanges({ 0: 'accepted' }, { 0: null, 2: 'kept' }), [{ index: 0, decision: null }, { index: 2, decision: 'kept' }]);

assert.equal(OcrReview.isOcrSource('hardsub-ocr'), true);
assert.equal(OcrReview.isOcrSource('whisper'), false);
assert.equal(OcrReview.hasReview({ cues }), true);
assert.equal(OcrReview.hasReview({ cues: [{ original: 'x' }] }), false);
const job = { videoId: 'abc' };
const caches = [
  { videoId: 'abc', source: 'hardsub-ocr' },
  { videoId: 'abc', source: 'whisper' },
  { videoId: 'xyz', source: 'hardsub-ocr' },
];
assert.deepEqual(OcrReview.jobCaches(job, caches).map((cache) => cache.source), ['hardsub-ocr']);

const bundle = { cues: [{ ...cue, startMs: 0, endMs: 1000 }, { ...sign, startMs: 0, endMs: 1000 }], signs: [{ original: sign.original, startMs: 0, endMs: 1000 }] };
assert.deepEqual(OcrReview.items({ cues }, 'ocr').map(OcrReview.key), ['ocr:0']);
const signItems = OcrReview.items(bundle, 'sign');
assert.deepEqual(signItems.map(OcrReview.key), ['sign:0', 'proposal:1']);
const saved = { 'sign:0': 'deferred', 'proposal:1': 'accepted' };
assert.deepEqual(OcrReview.counts(signItems, saved), { pending: 0, accepted: 1, kept: 0, deferred: 1 });
assert.equal(OcrReview.filtered(signItems, saved, 'deferred')[0].source, 'sign');
assert.equal(OcrReview.jumpIndex('2', 2), 1);
for (const invalid of ['0', '3', '1.5', '-1', '1x', '']) assert.equal(OcrReview.jumpIndex(invalid, 2), -1);
assert.equal(OcrReview.status({ source: 'ocr', index: 0, cue: bundle.cues[0] }, { 'ocr:0': 'deferred' }), 'deferred');
assert.equal(OcrReview.resolveViewState({}), 'list');
assert.equal(OcrReview.resolveViewState({ initialState: '5' }), 'history');
assert.equal(OcrReview.resolveViewState({ initialState: 'history' }), 'history');
assert.equal(OcrReview.resolveViewState({ mode: 'history' }), 'history');
const emptyHistory = OcrReview.summarizeHistory({ source: 'hardsub-ocr', cues: [{ original: 'a' }, { original: 'b' }] });
assert.equal(emptyHistory.origCount, 2);
assert.equal(emptyHistory.loggedEntries.length, 0);
assert.deepEqual(emptyHistory.stats, { applied: 0, merged: 0, deleted: 0, manual: 0 });
const loggedHistory = OcrReview.summarizeHistory({
  source: 'hardsub-ocr',
  cues: [
    { original: 'a', ocrReview: { decision: 'accepted' } },
    { original: 'b', ocrReview: { decision: 'manual' } },
  ],
});
assert.equal(loggedHistory.loggedEntries.length, 2);
assert.equal(loggedHistory.stats.applied, 1);
assert.equal(loggedHistory.stats.manual, 1);
assert.equal(loggedHistory.isLegacy, true);
assert.equal(loggedHistory.entries.length, 2);

// decision: 'manual' is treated as accepted in status/counts
assert.equal(OcrReview.status({ source: 'ocr', index: 0, cue: { ocrReview: { decision: 'manual' } } }, {}), 'accepted');
assert.deepEqual(OcrReview.counts([{ source: 'ocr', index: 0, cue: { ocrReview: { decision: 'manual' } } }], {}), { pending: 0, accepted: 1, kept: 0, deferred: 0 });

// summarizeHistory with ocrReviewHistory (trim, manual, merge, delete, keep)
const richHistory = OcrReview.summarizeHistory({
  source: 'hardsub-ocr',
  cues: [
    { original: '这是你身为晚辈的礼', translated: 'Lễ nghĩa đâu rồi!', startMs: 1423000, endMs: 1425000 },
    { original: '你妈就是这么教你的', translated: 'Mẹ dạy thế à?', startMs: 1426800, endMs: 1429300 },
    { original: '也教你化学，以后叫我王老师就行', translated: 'Dạy hoá nữa', startMs: 18000, endMs: 20800 },
    { original: ' giữ nguyên ', translated: 'giữ nguyên', startMs: 30000, endMs: 32000 },
  ],
  ocrReviewHistory: [
    {
      editedAt: '2026-12-06T16:07:00Z',
      action: 'trim',
      source: 'trim',
      cueIndexBefore: 0,
      cueIndexAfter: 0,
      startMsBefore: 1423000,
      endMsBefore: 1425000,
      startMsAfter: 1423000,
      endMsAfter: 1425000,
      originalBefore: '这是你身为晚辈的礼！',
      originalAfter: '这是你身为晚辈的礼',
      translatedBefore: 'Lễ nghĩa đâu rồi!',
      translatedAfter: 'Lễ nghĩa đâu rồi!',
      mergedFrom: [],
      reason: 'Chuỗi chính xác lặp trong vùng phụ đề',
    },
    {
      editedAt: '2026-12-06T16:07:00Z',
      action: 'manual',
      source: 'manual',
      cueIndexBefore: 1,
      cueIndexAfter: 1,
      startMsBefore: 1426800,
      endMsBefore: 1429300,
      startMsAfter: 1426800,
      endMsAfter: 1429300,
      originalBefore: '你妈就是这么教你的？—',
      originalAfter: '你妈就是这么教你的',
      translatedBefore: 'Mẹ dạy thế?',
      translatedAfter: 'Mẹ dạy thế à?',
      mergedFrom: [],
      reason: null,
    },
    {
      editedAt: '2026-12-06T16:07:00Z',
      action: 'merge',
      source: 'duplicate',
      cueIndexBefore: 3,
      cueIndexAfter: 2,
      startMsBefore: 19000,
      endMsBefore: 20800,
      startMsAfter: 18000,
      endMsAfter: 20800,
      originalBefore: '以后叫我王老师就行',
      originalAfter: '也教你化学，以后叫我王老师就行',
      translatedBefore: 'Gọi thầy Vương',
      translatedAfter: 'Dạy hoá nữa',
      mergedFrom: [
        { cueIndex: 2, startMs: 18000, endMs: 19000, original: '也教你化学', translated: 'Dạy hoá' },
        { cueIndex: 3, startMs: 19000, endMs: 20800, original: '以后叫我王老师就行', translated: 'Gọi thầy Vương' },
      ],
      reason: '2 cue trùng lặp',
    },
    {
      editedAt: '2026-12-06T16:07:00Z',
      action: 'delete',
      source: 'noise',
      cueIndexBefore: 4,
      cueIndexAfter: null,
      startMsBefore: 5500,
      endMsBefore: 6000,
      startMsAfter: null,
      endMsAfter: null,
      originalBefore: 'bnic-TUV',
      originalAfter: null,
      translatedBefore: 'nhiễu',
      translatedAfter: null,
      mergedFrom: [],
      reason: 'Nhiễu không phải thoại',
    },
    {
      editedAt: '2026-12-06T16:07:00Z',
      action: 'keep',
      source: 'trim',
      cueIndexBefore: 5,
      cueIndexAfter: 3,
      startMsBefore: 30000,
      endMsBefore: 32000,
      startMsAfter: 30000,
      endMsAfter: 32000,
      originalBefore: ' giữ nguyên ',
      originalAfter: ' giữ nguyên ',
      translatedBefore: 'giữ nguyên',
      translatedAfter: 'giữ nguyên',
      mergedFrom: [],
      reason: null,
    },
  ],
});
const removedMergeHistory = OcrReview.summarizeHistory({ cues: [], ocrReviewHistory: [{ action: 'delete', cueIndexBefore: 0, cueIndexAfter: null, originalBefore: 'a' }] });
assert.equal(removedMergeHistory.counts.delete, 1);
assert.equal(removedMergeHistory.entries[0].originalAfter, null);
assert.equal(removedMergeHistory.unchangedSamples.length, 0);
assert.equal(richHistory.hasDetailedHistory, true);
assert.equal(richHistory.isLegacy, false);
assert.deepEqual(richHistory.counts, { all: 4, trim: 1, manual: 1, merge: 1, delete: 1 });
assert.equal(richHistory.unchangedTotal, 1);
assert.equal(OcrReview.filterHistoryEntries(richHistory.entries, { filter: 'manual' }).length, 1);
assert.equal(OcrReview.filterHistoryEntries(richHistory.entries, { query: 'Lễ nghĩa' }).length, 1);
assert.equal(OcrReview.filterHistoryEntries(richHistory.entries, { query: '#5' }).length, 1);
assert.equal(OcrReview.filterHistoryEntries(richHistory.entries, { filter: 'all', showUnchanged: true, unchangedSamples: richHistory.unchangedSamples }).length, 5);
assert.equal(OcrReview.findHistoryJumpTarget(richHistory.entries, '#3'), richHistory.entries[2].historyKey);
assert.equal(OcrReview.findHistoryJumpTarget(richHistory.entries, '999'), null);

async function interactionCheck() {
  const vm = require('node:vm');
  const fs = require('node:fs');
  const listeners = {};
  const documentListeners = {};
  const backupCalls = [];
  let dialogChoice = 'cancel';
  let lastDialog;
  const classList = { add() {}, remove() {}, toggle() {}, contains: () => true };
  const node = { classList, focus() {}, setAttribute() {}, removeAttribute() {}, firstChild: { textContent: '' }, querySelector: () => node, querySelectorAll: () => [], scrollHeight: 10, clientHeight: 10, dataset: {} };
  let detailBody = { ...node, scrollTop: 0 };
  let selectedRect = null;
  const newScroller = () => ({ ...node, scrollTop: 0, getBoundingClientRect: () => ({ top: 0, bottom: 100 }), querySelector: () => selectedRect && { getBoundingClientRect: () => selectedRect } });
  let scroller = newScroller();
  let frameImages = [];
  let extraFrames = [];
  let html = '';
  const panel = {
    ...node,
    get innerHTML() { return html; },
    set innerHTML(value) { html = value; detailBody = { ...node, scrollTop: 0 }; scroller = newScroller(); },
    querySelector: (selector) => selector === '.detail-body' ? detailBody : selector === '.queue-scroll' ? scroller : node,
    querySelectorAll: (selector) => selector === '[data-frame-source]' ? frameImages : selector === '[data-frame-extra]' ? extraFrames : [],
    addEventListener: (name, handler) => { (listeners[name] ||= []).push(handler); },
  };
  const document = {
    activeElement: node, getElementById: (id) => id === 'ocrReviewPanel' ? panel : node, querySelector: () => node, addEventListener: (name, handler) => { (documentListeners[name] ||= []).push(handler); },
    body: { appendChild() {} },
    createElement: (tag) => {
      if (tag === 'div' || tag === 'img') return { style: {}, classList, isConnected: true, appendChild() {}, remove() { this.isConnected = false; } };
      const handlers = {};
      return lastDialog = {
        innerHTML: '', returnValue: '', setAttribute() {}, addEventListener: (name, fn) => { handlers[name] = fn; },
        querySelector: () => node, remove() {},
        close(value = '') { this.returnValue = value; handlers.close(); },
        showModal() { if (dialogChoice !== null) this.close(dialogChoice); },
        choose(value) { handlers.click({ target: { closest: () => ({ dataset: { choice: value } }) } }); },
        backdrop() { handlers.click({ target: this }); },
      };
    },
  };
  const fixture = {
    title: 'Fixture',
    videoId: 'fixture',
    cues: [
      { ...cue, startMs: 0, endMs: 1000, translated: 'cũ' },
      { original: '前面山路太骨了', translated: 'cứng lắm', startMs: 2000, endMs: 4000, ocrReview: { suggestion: { kind: 'uncertain', locked: false, keep: '前面山路太滑了' } } },
    ],
    signs: [],
  };
  let commitMode = 'ok';
  let exportCalls = 0;
  let deferredCommit = null;
  let committed = null;
  let cleanupRequested = false;
  const recovered = [];
  let frameError = null;
  let evidenceHook = null;
  let rejectLoad;
  let deferLoad = false;
  const invoke = async (command, args) => {
    if (command === 'get_ocr_evidence_image') {
      if (evidenceHook) return evidenceHook(args.evidenceFile);
      throw new Error('missing image');
    }
    if (command === 'recover_ocr_frame') {
      recovered.push(args);
      if (frameError) throw new Error(frameError);
      return 'data:image/jpeg;base64,fixture';
    }
    if (command === 'get_queue_snapshot') {
      if (deferLoad) return new Promise((resolve, reject) => { rejectLoad = reject; });
      if (args.fileName === 'clean.json') {
        return { bundle: { title: 'Clean Video', videoId: 'CwO-1ztHrm0', source: 'hardsub-ocr', cues: [{ original: 'line 1', translated: 'dòng 1' }], signs: [] }, decisions: [], token: 'clean-token', unresolved: 0 };
      }
      if (args.fileName === 'long.json') {
        return {
          bundle: {
            title: 'Long Video',
            videoId: 'long',
            cues: [
              { original: "'你怎么来了", translated: 'Cậu sao lại tới đây?', startMs: 3893250, endMs: 3894250, ocrReview: { suggestion: { kind: 'trim', keep: '你怎么来了', stableFrames: 2, locked: false } } },
            ],
            signs: [],
          },
          decisions: [],
          token: 'long-token',
          unresolved: 0,
        };
      }
      return { bundle: structuredClone(fixture), decisions: [], token: 'fixture-token', unresolved: 0 };
    }
    if (command === 'list_subtitle_backups') {
      return [
        { fileName: 'fixture.json.bak.20261206-035200', createdAt: '2026-12-06T03:52:00+07:00', source: 'hardsub-ocr', sizeBytes: 632832, cueCount: 1606, sha256Prefix: '9f2a4c112233', isDuplicate: false, duplicateOf: null, isLegacy: false },
        { fileName: 'fixture.json.bak.20261204-191400', createdAt: '2026-12-04T19:14:00+07:00', source: 'hardsub-ocr', sizeBytes: 632832, cueCount: 1606, sha256Prefix: '9f2a4c112233', isDuplicate: true, duplicateOf: 'fixture.json.bak.20261206-035200', isLegacy: false },
      ];
    }
    if (command === 'get_dashboard_state') return { config: { maxSubtitleBackups: 1 } };
    if (['restore_subtitle_backup', 'delete_subtitle_backup', 'clear_subtitle_backups', 'dedup_subtitle_backups'].includes(command)) { backupCalls.push(command); return {}; }
    if (command === 'export_subtitle_srt') {
      exportCalls++;
      return '/tmp/Clean Video.srt';
    }
    if (command === 'commit_ocr_review_changes') {
      assert.equal(args.expectedToken, 'fixture-token');
      committed = args.changes;
      cleanupRequested = args.cleanupEvidence;
      if (commitMode === 'deferred') {
        return new Promise((resolve, reject) => {
          deferredCommit = { resolve, reject };
        });
      }
      return { token: 'new-token', backupPath: '/tmp/fixture.json.bak', backupFileName: 'fixture.json.bak.20261206-035200', backupCount: 1, backupSizeBytes: 10, backupDeduped: false, changedCount: 1, cueCount: 1 };
    }
  };
  const window = { matchMedia: () => ({ matches: true }) };
  class TestImage { decode() { return Promise.resolve(); } }
  vm.runInNewContext(fs.readFileSync(require.resolve('./ocr-review.js'), 'utf8'), { window, document, invoke, Image: TestImage, SubtitleStatus: require('./subtitle-status.js'), console, setTimeout, clearTimeout, performance, requestAnimationFrame: (callback) => callback() });

  deferLoad = true;
  const loading = window.openOcrReview('fixture.json');
  assert.match(panel.innerHTML, /role="status"[^>]*>.*spinner/s);
  assert.match(panel.innerHTML, /sk-row/);
  assert.match(panel.innerHTML, /data-close/);
  rejectLoad(new Error('fixture offline'));
  await loading;
  assert.match(panel.innerHTML, /Không thể tải dữ liệu/);
  assert.match(panel.innerHTML, /fixture offline/);
  assert.match(panel.innerHTML, /data-close/);
  assert.doesNotMatch(panel.innerHTML, /spinner|sk-row/);
  deferLoad = false;

  const click = (dataset, attributes = []) => listeners.click[2]({
    target: {
      matches: () => false,
      closest: () => ({
        dataset,
        disabled: false,
        setAttribute() {},
        hasAttribute: (name) => attributes.includes(name),
      }),
    },
  });
  const selectCategory = async (category) => click({ filter: category });
  const bulkCategory = async (category) => {
    await selectCategory(category);
    dialogChoice = 'confirm';
    await click({ bulkCategory: category }, ['data-bulk-category']);
    dialogChoice = 'cancel';
  };
  const historyInput = (attr, value) => listeners.input[0]({
    target: {
      id: '',
      value,
      selectionStart: value.length,
      selectionEnd: value.length,
      matches: (sel) => sel === attr,
    },
  });

  const originalCues = fixture.cues;
  fixture.cues = [{ ...cue, startMs: 0, endMs: 3000, ocrReview: { suggestion: { ...cue.ocrReview.suggestion, evidence: { images: [{ file: 'first', atMs: 1000 }, { file: 'second', atMs: 2000 }] } } } }];
  const pendingImages = {};
  evidenceHook = (file) => new Promise((resolve, reject) => { pendingImages[file] = { resolve, reject }; });
  const slideStatus = { textContent: '' };
  const makeFrame = (dataset) => ({ dataset, isConnected: true, style: {}, src: '', parentElement: { querySelector: () => null } });
  const frame = makeFrame({ frameSource: 'ocr', frameIndex: '0', frameFile: 'first' });
  const secondFrame = makeFrame({ frameExtra: 'second' });
  frameImages = [frame];
  extraFrames = [secondFrame];
  await window.openOcrReview('fixture.json');
  await click({ openItem: 'ocr:0' });
  assert.match(panel.innerHTML, /class="frame-strip"/);
  const status = { textContent: '' }, count = { textContent: '' }, caption = { textContent: '' }, zoom = { dataset: {} };
  const buttons = {};
  const strip = { isConnected: true, clientWidth: 400, scrollLeft: 0, style: {}, classList: { contains: (name) => name === 'frame-strip' }, closest: () => card,
    scrollTo({ left }) { this.scrollLeft = left; } };
  const viewport = { isConnected: true, classList, querySelector: (selector) => selector === '.frame-strip' ? strip : null,
    querySelectorAll: () => [frame, secondFrame], setPointerCapture() {}, hasPointerCapture: () => true, releasePointerCapture() {}, closest: () => card };
  const card = { dataset: { frameCue: '0', frameCurrent: '0', frameWanted: '0' }, isConnected: true,
    querySelector: (selector) => selector === '.frame-strip' ? strip : selector === '[data-frame-time]' ? status : selector === '[data-zoom]' ? zoom : selector === '[data-frame-caption]' ? caption : selector === '[data-frame-count]' ? count : buttons[selector.includes('"-1"') ? '-1' : '1'], querySelectorAll: () => [] };
  for (const step of ['-1', '1']) buttons[step] = { dataset: { frameStep: step }, attrs: { 'aria-disabled': String(step === '-1') }, disabled: false,
    closest: () => card, hasAttribute: () => false, getAttribute(name) { return this.attrs[name]; }, setAttribute(name, value) { this.attrs[name] = value; } };
  const moveFrame = (step) => listeners.click[2]({ target: { closest: () => buttons[step] } });
  await moveFrame('1');
  assert.equal(count.textContent, '2/2');
  assert.equal(zoom.dataset.zoom, 'second');
  assert.equal(zoom.dataset.at, '2000');
  pendingImages.second.resolve('second-url');
  await Promise.resolve(); await Promise.resolve(); await Promise.resolve();
  pendingImages.first.resolve('first-url');
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(frame.src, 'first-url');
  assert.equal(secondFrame.src, 'second-url');
  await listeners.click[2]({ target: { closest: () => ({ dataset: zoom.dataset, disabled: false, hasAttribute: (name) => name === 'data-zoom', closest: () => viewport }) } });
  assert.equal(node.src, 'second-url');
  assert.equal(buttons['1'].attrs['aria-disabled'], 'true');
  await moveFrame('-1');
  assert.equal(count.textContent, '1/2');
  assert.equal(buttons['-1'].attrs['aria-disabled'], 'true');
  strip.scrollLeft = 240; listeners.scroll[0]({ target: strip });
  assert.equal(count.textContent, '2/2');
  strip.scrollLeft = 100; listeners.scroll[0]({ target: strip });
  assert.equal(count.textContent, '1/2');
  strip.scrollLeft = 0; listeners.scroll[0]({ target: strip });
  const target = { closest: (selector) => selector === '.frame-slider' ? viewport : null, matches: () => false };
  const pointer = (type, x, at, pointerTarget = target) => listeners[type][0]({ target: pointerTarget, pointerType: 'mouse', button: 0, pointerId: 1, clientX: x, clientY: 0, timeStamp: at });
  pointer('pointerdown', 200, 0); pointer('pointermove', 160, 200); pointer('pointerup', 160, 400);
  assert.equal(card.dataset.frameCurrent, '0');
  pointer('pointerdown', 200, 0); pointer('pointermove', 100, 200); pointer('pointerup', 100, 400);
  assert.equal(card.dataset.frameCurrent, '1');
  pointer('pointerdown', 200, 0); pointer('pointermove', 330, 30); pointer('pointercancel', 330, 40);
  assert.equal(card.dataset.frameCurrent, '1');
  const zoomTarget = { closest: (selector) => selector === '.frame-slider' ? viewport : selector === 'button' ? zoom : null };
  pointer('pointerdown', 200, 0, zoomTarget); pointer('pointermove', 330, 30); pointer('pointerup', 330, 40);
  assert.equal(card.dataset.frameCurrent, '1');
  listeners.keydown[0]({ target, key: 'ArrowLeft', preventDefault() {}, stopPropagation() {} });
  assert.equal(card.dataset.frameCurrent, '0');
  pointer('pointerdown', 200, 0); pointer('pointermove', 170, 30); pointer('pointerup', 170, 40);
  assert.equal(card.dataset.frameCurrent, '1');
  pointer('pointerdown', 200, 0); pointer('pointermove', 50, 30); pointer('pointerup', 50, 40);
  assert.equal(card.dataset.frameCurrent, '1');
  await moveFrame('-1');
  assert.equal(listeners.wheel, undefined);
  pointer('pointerdown', 200, 0); pointer('pointermove', 100, 20);
  card.isConnected = false;
  pointer('pointerup', 100, 30);
  card.isConnected = true;
  const failedFrame = makeFrame({ frameExtra: 'broken' });
  failedFrame.parentElement.querySelector = (selector) => selector === '[data-frame-status]' ? slideStatus : null;
  extraFrames = [failedFrame];
  evidenceHook = async (file) => { if (file === 'broken') throw new Error('fixture failure'); return `${file}-url`; };
  await window.openOcrReview('fixture.json');
  await click({ openItem: 'ocr:0' });
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(slideStatus.textContent, 'Không thể tải ảnh');
  frameImages = [];
  extraFrames = [];
  evidenceHook = null;
  fixture.cues.push(
    { ...fixture.cues[0], startMs: 4000, ocrReview: { suggestion: { ...cue.ocrReview.suggestion, evidence: { images: [{ file: 'only', atMs: 4000 }] } } } },
    { ...fixture.cues[0], startMs: 8000, ocrReview: { suggestion: { ...cue.ocrReview.suggestion, evidence: { images: [] } } } },
  );
  await window.openOcrReview('fixture.json');
  await click({ openItem: 'ocr:0' });
  assert.match(panel.innerHTML, /1\/2/);
  await click({}, ['data-next']);
  assert.doesNotMatch(panel.innerHTML, /data-frame-step/);
  await click({}, ['data-next']);
  assert.doesNotMatch(panel.innerHTML, /data-frame-step/);
  await click({}, ['data-prev']);
  await click({}, ['data-prev']);
  assert.match(panel.innerHTML, /1\/2/);
  fixture.cues = originalCues;
  await window.openOcrReview('fixture.json');
  scroller.scrollTop = 350;
  await click({ openItem: 'ocr:0' });
  await click({}, ['data-go-list']);
  assert.equal(scroller.scrollTop, 350);
  assert.match(panel.innerHTML, /queue-row selected/);
  await click({ openItem: 'ocr:0' });
  await click({}, ['data-next']);
  selectedRect = { top: 120, bottom: 160 };
  await click({}, ['data-go-list']);
  assert.equal(scroller.scrollTop, 410);
  listeners.change[0]({ target: { checked: false, matches: (selector) => selector === '[data-toggle-hide-deco]' } });
  assert.equal(scroller.scrollTop, 410);
  selectedRect = null;
  await click({}, ['data-go-preview']);
  await click({}, ['data-go-list']);
  assert.equal(scroller.scrollTop, 410);
  await selectCategory('noise');
  assert.equal(scroller.scrollTop, 0);
  scroller.scrollTop = 200;
  await click({ pendingView: 'pending' });
  assert.equal(scroller.scrollTop, 0);
  scroller.scrollTop = 200;
  await window.openOcrReview('fixture.json');
  assert.equal(scroller.scrollTop, 0);
  const previous = { original: 'trước', startMs: 0, endMs: 2000 };
  const duplicate = { original: 'sau', startMs: 1000, endMs: 3000, ocrReview: { suggestion: { kind: 'duplicate' } } };
  const withImage = (item, file) => ({ ...item, ocrReview: { suggestion: { ...item.ocrReview?.suggestion, evidence: { images: [{ file, atMs: 1000 }] } } } });
  for (const [first, second, expected] of [
    [previous, duplicate, []],
    [withImage(previous, 'first.jpg'), duplicate, ['first.jpg']],
    [previous, withImage(duplicate, 'second.jpg'), ['second.jpg']],
    [withImage(previous, 'first.jpg'), withImage(duplicate, 'second.jpg'), ['first.jpg', 'second.jpg']],
  ]) {
    fixture.cues = [first, second];
    await window.openOcrReview('fixture.json');
    if (expected.length) assert.match(panel.innerHTML, new RegExp(`data-evidence="${expected.at(-1)}"`));
    else assert.match(panel.innerHTML, /2 cue<br>trùng/);
    await click({ openItem: 'ocr:1' });
    for (const file of expected) {
      assert.ok(panel.innerHTML.includes(`data-frame-file="${file}"`));
      assert.ok(panel.innerHTML.includes(`data-zoom="${file}"`));
    }
    if (expected.length === 2) {
      assert.match(panel.innerHTML, /Frame cue[^<]*<span[^>]*>#001<\/span>/);
      assert.match(panel.innerHTML, /Frame cue[^<]*<span[^>]*>#002<\/span>/);
    }
    assert.match(panel.innerHTML, /class="cue-timeline-strip"/);
    assert.match(panel.innerHTML, /class="duplicate-pair-grid"/);
    assert.doesNotMatch(panel.innerHTML, /class="hardsub-box"/);
    assert.match(panel.innerHTML, /data-undo/);
    assert.match(panel.innerHTML, /data-retry-frame/);
    if (!expected.length) assert.match(panel.innerHTML, /Đang tìm frame trên máy/);
    assert.match(panel.innerHTML, /data-frame-source="ocr" data-frame-index="0"/);
    assert.match(panel.innerHTML, /data-frame-source="ocr" data-frame-index="1"/);
  }
  fixture.cues = [previous, duplicate];
  await window.openOcrReview('fixture.json');
  assert.equal(recovered.length, 0, 'list must not recover frames');
  let frameStatus = { textContent: '', remove() { this.removed = true; } };
  let frameImage = { dataset: { frameSource: 'ocr', frameIndex: '1', frameFile: '' }, isConnected: true, style: {}, parentElement: { querySelector: () => frameStatus } };
  frameImages = [frameImage];
  await click({ openItem: 'ocr:1' });
  await new Promise(setImmediate);
  assert.equal(recovered.length, 1);
  assert.equal(recovered[0].source, 'ocr');
  assert.equal(recovered[0].index, 1);
  assert.equal(frameImage.src, 'data:image/jpeg;base64,fixture');
  assert.equal(frameStatus.removed, true);
  await click({ openItem: 'ocr:1' });
  await new Promise(setImmediate);
  assert.equal(recovered.length, 1, 'frame cache must survive rerender');
  frameImages = [];
  frameError = 'Không tìm thấy video gốc trên máy; không tự tải video';
  await window.openOcrReview('fixture.json');
  frameStatus = { textContent: '', remove() {} };
  frameImage = { dataset: { frameSource: 'sign', frameIndex: '0', frameFile: 'gone.jpg' }, isConnected: true, style: {}, parentElement: { querySelector: () => frameStatus } };
  frameImages = [frameImage];
  await click({ openItem: 'ocr:1' });
  await new Promise(setImmediate);
  assert.match(frameStatus.textContent, /Không tìm thấy video gốc trên máy/);
  assert.equal(frameImage.style.display, 'none');
  frameImages = [];
  frameError = null;
  fixture.cues = originalCues;
  fixture.complete = false;
  await window.openOcrReview('fixture.json', { initialState: 'history' });
  for (const button of panel.innerHTML.match(/<button[^>]*data-history-export[^>]*>/g)) assert.match(button, /disabled aria-disabled="true" title="Chờ dịch xong"/);
  await click({}, ['data-history-export']);
  assert.equal(exportCalls, 0, 'incomplete bundle must not invoke export');
  delete fixture.complete;
  // 0 changes state: open preview before staging anything
  await window.openOcrReview('fixture.json');
  assert.match(panel.innerHTML, /Duyệt &amp; Sửa Sub/);
  assert.match(panel.innerHTML, /Sửa chữ theo đề xuất[\s\S]*?bulk-menu-count">2/);
  assert.match(panel.innerHTML, /Thừa ký tự/);

  await click({}, ['data-go-preview']);
  assert.match(panel.innerHTML, /<div class="ocr-topbar">/);
  assert.match(panel.innerHTML, /<h2 class="ocr-h1">Xem trước kết quả<\/h2>/);
  assert.match(panel.innerHTML, /Chưa có thay đổi/);
  assert.match(panel.innerHTML, /0<\/span> \/ 2 cue sẽ đổi/);
  assert.match(panel.innerHTML, /Chưa có thay đổi nào được chọn/);
  assert.match(panel.innerHTML, /‹ Quay lại duyệt \(2 mục chờ\)/);
  assert.doesNotMatch(panel.innerHTML, /class="breakdown-row"/);
  assert.match(panel.innerHTML, /<button[^>]*disabled[^>]*data-commit-save/);

  // Back to list, open detail (State 2), remove proposed extra text
  await click({}, ['data-go-list']);
  await click({ openItem: 'ocr:0' });
  assert.match(panel.innerHTML, /<span class="diff-del">背景<\/span>这是对话内容<span class="diff-del">噪声<\/span>/);
  assert.match(panel.innerHTML, /<strong>这是对话内容<\/strong>/);
  assert.match(panel.innerHTML, /✓ Bỏ <code>背景…噪声<\/code>/);
  await click({ stage: 'replace' });

  // Cancel closing or opening another file preserves staged changes.
  assert.equal(await window.closeOcrReview(), false);
  assert.match(lastDialog.innerHTML, /data-choice="save"/);
  assert.match(lastDialog.innerHTML, /data-choice="discard"/);
  assert.match(lastDialog.innerHTML, /data-choice="cancel"/);
  await window.openOcrReview('clean.json');
  await click({}, ['data-go-preview']);
  assert.match(panel.innerHTML, /1<\/span> \/ 2 cue sẽ đổi/);
  await click({}, ['data-go-list']);

  // Preview with N = 1 pending: verify "Duyệt tiếp (1 còn chờ)" appears
  await click({}, ['data-go-preview']);
  assert.match(panel.innerHTML, /1<\/span> \/ 2 cue sẽ đổi/);
  assert.match(panel.innerHTML, /1 còn chờ/);
  assert.match(panel.innerHTML, /Duyệt tiếp \(1 còn chờ\)/);
  await click({}, ['data-go-list']);
  await click({ openItem: 'ocr:1' });

  // State 2 mismatch; open manual edit (State 4) and save bilingual
  assert.match(panel.innerHTML, /Đề xuất sửa theo frame/);
  await click({}, ['data-edit']);
  assert.match(panel.innerHTML, /Đang sửa trực tiếp cue #002/);
  listeners.submit[0]({
    target: {
      matches: (selector) => selector === '[data-edit-form]',
      elements: { text: { value: '前面山路太滑了' }, translated: { value: 'trơn lắm' } },
    },
    preventDefault() {},
  });

  // Advances to State 5 (Before/After preview)
  assert.match(panel.innerHTML, /<div class="ocr-topbar">/);
  assert.match(panel.innerHTML, /<h2 class="ocr-h1">Xem trước kết quả<\/h2>/);
  assert.match(panel.innerHTML, /2<\/span> \/ 2 cue sẽ đổi/);
  assert.match(panel.innerHTML, /0 giữ nguyên/);
  assert.equal((panel.innerHTML.match(/data-commit-save/g) || []).length, 1);
  assert.match(panel.innerHTML, /✓ Ghi 2 thay đổi vào file sub/);
  assert.match(panel.innerHTML, /bak-warn-line/);
  assert.match(panel.innerHTML, /ghi đè mất bản gốc ban đầu/);
  assert.match(panel.innerHTML, /\.bak/);
  // Preserves YTCL-71 labels & hides zero-count breakdown pills & hides Duyệt tiếp (0)
  assert.match(panel.innerHTML, /Thừa ký tự/);
  assert.match(panel.innerHTML, /Bỏ <code>背景…噪声<\/code>/);
  assert.match(panel.innerHTML, /Bỏ ký tự thừa/);
  assert.match(panel.innerHTML, /Sửa tay/);
  assert.doesNotMatch(panel.innerHTML, /Gộp cue trùng/);
  assert.doesNotMatch(panel.innerHTML, /Xoá cue nhiễu/);
  assert.doesNotMatch(panel.innerHTML, /Duyệt tiếp/);
  assert.match(panel.innerHTML, /✓ Đã rà soát xong/);

  // Saving from the close dialog keeps the panel open if saving fails.
  commitMode = 'deferred';
  dialogChoice = 'save';
  const closeWithSave = window.closeOcrReview();
  await new Promise((resolve) => setImmediate(resolve));
  deferredCommit.reject(new Error('Backup failed'));
  assert.equal(await closeWithSave, false);
  assert.match(panel.innerHTML, /Lưu thất bại/);
  dialogChoice = 'cancel';

  // Saving state (busy = true) -> Error state -> Retry succeeds
  commitMode = 'deferred';
  const pendingSave = click({}, ['data-commit-save']);
  assert.match(panel.innerHTML, /Đang lưu…/);
  assert.match(panel.innerHTML, /state-banner saving/);
  assert.match(panel.innerHTML, /\.bak/);
  assert.match(panel.innerHTML, /<button[^>]*data-go-list[^>]*disabled/);
  assert.match(panel.innerHTML, /<button[^>]*data-undo[^>]*disabled/);
  assert.match(panel.innerHTML, /<button[^>]*disabled[^>]*data-commit-save/);

  deferredCommit.reject(new Error('Backup failed: EACCES: Permission denied'));
  await pendingSave;
  assert.match(panel.innerHTML, /Lưu thất bại/);
  assert.match(panel.innerHTML, /state-banner-err/);
  assert.match(panel.innerHTML, /Không tạo được bản sao lưu \(\.bak\)/);
  assert.match(panel.innerHTML, /EACCES: Permission denied/);
  assert.match(panel.innerHTML, /cue hiện tại chưa bị thay đổi/);
  assert.match(panel.innerHTML, /data-history-open-folder/);
  assert.match(panel.innerHTML, /↻ Thử ghi lại/);
  assert.doesNotMatch(panel.innerHTML, /<button[^>]*disabled[^>]*data-commit-save/);

  commitMode = 'ok';
  await click({}, ['data-commit-save']);
  assert.equal(committed.length, 2);
  assert.equal(committed[0].action, 'replace');
  assert.equal(committed[1].action, 'manual');
  assert.equal(committed[1].translated, 'trơn lắm');

  // Save from the dialog closes only after the write succeeds.
  await window.openOcrReview('fixture.json');
  await click({ openItem: 'ocr:0' });
  await click({ stage: 'replace' });
  dialogChoice = null;
  const savingClose = window.closeOcrReview();
  assert.equal(await window.closeOcrReview(), false);
  lastDialog.choose('save');
  assert.equal(await savingClose, true);
  assert.equal(committed[0].action, 'replace');
  dialogChoice = 'cancel';

  // Bulk trim suggestions must preserve the dialogue and cue count.
  fixture.cues = [
    { original: '这是你身为晚辈的礼！', ocrReview: { suggestion: { kind: 'trim', keep: '这是你身为晚辈的礼', stableFrames: 2, locked: false } } },
    { original: '你这个媳妇什么样子自己清楚、—', ocrReview: { suggestion: { kind: 'trim', keep: '你这个媳妇什么样子自己清楚', stableFrames: 2, locked: false } } },
  ];
  await window.openOcrReview('fixture.json');
  await selectCategory('mismatch');
  assert.match(panel.innerHTML, /Sửa chữ <span>2<\/span>/);
  assert.match(panel.innerHTML, /data-open-item="ocr:0"/);
  await selectCategory('noise');
  assert.match(panel.innerHTML, /Nhiễu <span>0<\/span>/);
  assert.doesNotMatch(panel.innerHTML, /data-open-item="ocr:0"/);
  dialogChoice = 'confirm';
  await click({ bulkCategory: 'replace' }, ['data-bulk-category']);
  dialogChoice = 'cancel';
  await click({}, ['data-go-preview']);
  assert.match(panel.innerHTML, /2 cue/);
  assert.match(panel.innerHTML, /这是你身为晚辈的礼/);
  assert.match(panel.innerHTML, /你这个媳妇什么样子自己清楚/);
  assert.match(panel.innerHTML, /Thừa ký tự/);
  assert.doesNotMatch(panel.innerHTML, /Đã xoá khỏi file \.srt|Xoá cue nhiễu/);
  await click({}, ['data-commit-save']);
  assert.deepEqual(Array.from(committed, (change) => change.action), ['replace', 'replace']);
  assert.equal(committed[0].original, '这是你身为晚辈的礼');
  assert.equal(committed[1].original, '你这个媳妇什么样子自己清楚');

  // Menu and each tab stage exactly the same candidates, independent of the segment.
  fixture.cues = [
    { ...cue, startMs: 0, endMs: 1000 },
    { ...backgroundCue, original: 'logo', startMs: 1000, endMs: 2000 },
    { ...backgroundCue, original: '一二三四', startMs: 2000, endMs: 3000 },
    { original: 'long dialogue', startMs: 3000, endMs: 4000 },
    { original: 'short', startMs: 3900, endMs: 5000, ocrReview: { suggestion: { kind: 'duplicate' } } },
  ];
  for (const [kind, tab] of [['replace', 'mismatch'], ['noise', 'noise'], ['duplicate', 'duplicate']]) {
    const results = [];
    for (const source of ['pending', tab]) {
      await window.openOcrReview('fixture.json');
      await selectCategory(source);
      if (source !== 'pending') await click({ pendingView: 'all' });
      dialogChoice = 'confirm';
      await click({ bulkCategory: kind }, ['data-bulk-category']);
      dialogChoice = 'cancel';
      await click({}, ['data-go-preview']);
      committed = null;
      await click({}, ['data-commit-save']);
      results.push(Array.from(committed, (change) => [change.action, change.cueIndex]));
    }
    assert.deepEqual(results[0], results[1], `${kind}: menu and tab candidates`);
  }

  // Every cancellation path leaves pending changes and history untouched.
  for (const cancellation of ['cancel', 'escape', 'backdrop']) {
    await window.openOcrReview('fixture.json');
    const before = panel.innerHTML;
    dialogChoice = null;
    const pendingDialog = click({ bulkCategory: 'replace' }, ['data-bulk-category']);
    if (cancellation === 'cancel') lastDialog.choose('cancel');
    else if (cancellation === 'escape') lastDialog.close();
    else lastDialog.backdrop();
    await pendingDialog;
    assert.equal(panel.innerHTML, before, `${cancellation}: no changes`);
    dialogChoice = 'cancel';
  }
  fixture.cues = [{ ...backgroundCue, original: 'logo' }];
  await window.openOcrReview('fixture.json');
  dialogChoice = null;
  const zeroSkipped = click({ bulkCategory: 'noise' }, ['data-bulk-category']);
  assert.match(lastDialog.innerHTML, /Không có mục nào bị bỏ qua/);
  assert.match(lastDialog.innerHTML, /Xoá 1 cue/);
  lastDialog.choose('cancel');
  await zeroSkipped;
  dialogChoice = 'cancel';
  await click({}, ['data-toggle-bulk-menu']);
  let prevented = false, stopped = false;
  documentListeners.keydown[0]({ key: 'Escape', preventDefault() { prevented = true; }, stopImmediatePropagation() { stopped = true; } });
  assert.equal(prevented && stopped, true, 'menu Escape must not reach review close');
  assert.match(panel.innerHTML, /Duyệt &amp; Sửa Sub/);

  // Bulk controls count actionable suggestions and disable empty actions.
  fixture.cues = [{ original: 'ordinary text' }];
  await window.openOcrReview('fixture.json');
  for (const category of ['replace', 'noise', 'duplicate']) assert.match(panel.innerHTML, new RegExp(`data-bulk-category="${category}" disabled`));
  assert.match(panel.innerHTML, /class="action-footer review-list-footer"[\s\S]*?data-toggle-bulk-menu[\s\S]*?class="footer-sep"[\s\S]*?data-undo/);
  assert.doesNotMatch(panel.innerHTML.match(/<div class="filter-strip">[\s\S]*?<\/div>\s*<\/div>/)[0], /data-bulk-/);
  for (const [category, label] of [['mismatch', 'Sửa chữ'], ['duplicate', 'Gộp cue trùng'], ['noise', 'Xoá nhiễu']]) {
    await selectCategory(category);
    assert.match(panel.innerHTML, new RegExp(`<button[^>]*disabled[^>]*>${label} \\(0(?: cặp| cue)?\\)</button>`));
    assert.match(panel.innerHTML, /class="action-footer review-list-footer"[\s\S]*?data-bulk-category=[\s\S]*?class="footer-sep"[\s\S]*?data-undo/);
  }
  await selectCategory('decided');
  assert.doesNotMatch(panel.innerHTML, /data-bulk-category|data-toggle-bulk-menu/);
  assert.doesNotMatch(panel.innerHTML, /Thay tất cả đề xuất/);

  fixture.cues = [previous, duplicate, { ...duplicate, original: 'giữa', startMs: 3000 }, { ...duplicate, original: 'cuối', startMs: 4000 }];
  fixture.signs = [
    { original: 'đã duyệt', startMs: 0, reviewStatus: 'approved' },
    { original: 'chờ', startMs: 1000, reviewStatus: 'pending' },
    { original: 'trang trí', startMs: 2000, reviewStatus: 'pending', kind: 'decorative' },
  ];
  await window.openOcrReview('fixture.json');
  await selectCategory('duplicate');
  assert.match(panel.innerHTML, /data-pending-view="all" aria-pressed="true"[^>]*>Tất cả <span>3<\/span>/);
  assert.match(panel.innerHTML, /data-pending-view="pending" aria-pressed="false"[^>]*>Chưa xử lý <span>3<\/span>/);
  assert.match(panel.innerHTML, /title="Bỏ qua khi gộp tất cả[^\"]*">Xung đột/);
  await click({ openItem: 'ocr:1' });
  await click({}, ['data-next']);
  assert.match(panel.innerHTML, /Mục 2\/3/);
  await click({}, ['data-prev']);
  assert.match(panel.innerHTML, /Mục 1\/3/);
  await click({}, ['data-go-list']);
  await bulkCategory('duplicate');
  assert.ok(panel.innerHTML.indexOf('data-open-item="ocr:2"') < panel.innerHTML.indexOf('data-open-item="ocr:1"'));
  assert.match(panel.innerHTML, /Xung đột/);
  const togglePending = (checked) => click({ pendingView: checked ? 'pending' : 'all' });
  await togglePending(true);
  assert.match(panel.innerHTML, /data-pending-view="pending" aria-pressed="true"[^>]*>Chưa xử lý <span>1<\/span>/);
  assert.match(panel.innerHTML, /data-open-item="ocr:2"/);
  assert.doesNotMatch(panel.innerHTML, /data-open-item="ocr:1"/);
  await selectCategory('sign');
  assert.match(panel.innerHTML, /data-pending-view="all" aria-pressed="false"[^>]*>Tất cả <span>2<\/span>/);
  assert.match(panel.innerHTML, /data-pending-view="pending" aria-pressed="true"[^>]*>Chưa xử lý <span>1<\/span>/);
  assert.match(panel.innerHTML, /data-open-item="sign:1"/);
  assert.doesNotMatch(panel.innerHTML, /data-open-item="sign:0"/);
  listeners.change[0]({ target: { checked: false, matches: (selector) => selector === '[data-toggle-hide-deco]' } });
  assert.match(panel.innerHTML, /data-pending-view="all" aria-pressed="false"[^>]*>Tất cả <span>3<\/span>/);
  assert.match(panel.innerHTML, /data-pending-view="pending" aria-pressed="true"[^>]*>Chưa xử lý <span>2<\/span>/);
  await selectCategory('pending');
  assert.doesNotMatch(panel.innerHTML, /data-pending-view=/);
  await selectCategory('decided');
  assert.doesNotMatch(panel.innerHTML, /data-pending-view=/);
  await selectCategory('mismatch');
  assert.match(panel.innerHTML, /Không còn mục chưa xử lý/);
  await togglePending(false);
  await click({}, ['data-undo']);
  fixture.signs = [];
  fixture.cues = [
    { original: '文字噪音', startMs: 0, ocrReview: { suggestion: { kind: 'noise' } } },
    { original: '字', startMs: 1000, ocrReview: { suggestion: { kind: 'noise' } } },
    { original: '你好', startMs: 2000, ocrReview: { suggestion: { kind: 'background' } } },
  ];
  await window.openOcrReview('fixture.json');
  await selectCategory('noise');
  assert.match(panel.innerHTML, /title="Bỏ qua khi xoá tất cả[^\"]*">Cần xem tay/);
  assert.match(panel.innerHTML, /Xoá nhiễu \(1 cue\)/);

  // A duplicate bulk action stages a merge, not a text replacement.
  fixture.cues = [
    { original: 'longer dialogue', translated: 'a', startMs: 0, endMs: 1000 },
    { original: 'dialogue', translated: 'b', startMs: 900, endMs: 2000, ocrReview: { suggestion: { kind: 'duplicate' } } },
  ];
  await window.openOcrReview('fixture.json');
  await selectCategory('duplicate');
  assert.match(panel.innerHTML, /Gộp cue trùng \(1 cặp\)/);
  await bulkCategory('duplicate');
  await click({}, ['data-go-preview']);
  committed = null;
  await click({}, ['data-commit-save']);
  assert.deepEqual(Array.from(committed || [], (change) => [change.action, change.cueIndex, change.keepIndex]), [['merge', 1, 0]]);
  assert.equal(committed[0].original, 'longer dialogue');
  assert.equal(committed[0].startMs, 0);
  assert.equal(committed[0].endMs, 2000);

  // Overlapping duplicate pairs cannot both be staged in one batch.
  fixture.cues = [0, 1, 2].map((i) => ({
    original: 'A', translated: 'A', startMs: i * 1000, endMs: (i + 1) * 1000,
    ...(i ? { ocrReview: { suggestion: { kind: 'duplicate' } } } : {}),
  }));
  await window.openOcrReview('fixture.json');
  await bulkCategory('duplicate');
  assert.match(panel.innerHTML, /(?:bỏ qua[^<]*1|1[^<]*bỏ qua)/i);
  await click({}, ['data-go-preview']);
  committed = null;
  await click({}, ['data-commit-save']);
  assert.deepEqual(Array.from(committed || [], (change) => [change.action, change.cueIndex]), [['merge', 1]]);

  // A compatible edit on the previous cue must survive the duplicate batch.
  fixture.cues = [
    { ...cue, startMs: 0, endMs: 1000, translated: 'a' },
    { original: 'duplicate', startMs: 900, endMs: 2000, ocrReview: { suggestion: { kind: 'duplicate' } } },
  ];
  await window.openOcrReview('fixture.json');
  await click({ openItem: 'ocr:0' });
  await click({ stage: 'replace' });
  await click({}, ['data-go-list']);
  await bulkCategory('duplicate');
  await click({}, ['data-go-preview']);
  committed = null;
  await click({}, ['data-commit-save']);
  assert.deepEqual(Array.from(committed || [], (change) => change.action), ['replace', 'merge']);

  // A delete of the chosen merge target conflicts and must be skipped.
  fixture.cues = [
    { ...backgroundCue, original: 'noise that is much longer', startMs: 0, endMs: 1000 },
    { original: 'A', startMs: 900, endMs: 2000, ocrReview: { suggestion: { kind: 'duplicate' } } },
  ];
  await window.openOcrReview('fixture.json');
  await click({ openItem: 'ocr:0' });
  await click({ stage: 'delete' });
  await click({}, ['data-go-list']);
  await bulkCategory('duplicate');
  assert.match(panel.innerHTML, /Xung đột/);
  await click({}, ['data-go-preview']);
  committed = null;
  await click({}, ['data-commit-save']);
  assert.deepEqual(Array.from(committed || [], (change) => change.action), ['delete']);

  // Noise with two Han characters or a keep proposal must never be deleted.
  fixture.cues = [
    { ...backgroundCue, original: '一二三', startMs: 0, endMs: 1000 },
    { ...backgroundCue, original: '一二三四', startMs: 1000, endMs: 2000 },
    { original: 'abc', startMs: 2000, endMs: 3000, ocrReview: { suggestion: { kind: 'noise', keep: 'abc' } } },
    { ...backgroundCue, original: '...', startMs: 3000, endMs: 4000 },
  ];
  await window.openOcrReview('fixture.json');
  await selectCategory('noise');
  assert.match(panel.innerHTML, /Xoá nhiễu \(1 cue\)/);
  await bulkCategory('noise');
  // One undo reverts the whole batch, not only its last cue.
  await click({}, ['data-undo']);
  assert.match(panel.innerHTML, /Xoá nhiễu \(1 cue\)/);
  await click({}, ['data-go-preview']);
  assert.match(panel.innerHTML, /Chưa có thay đổi/);
  await click({}, ['data-go-list']);
  await bulkCategory('noise');
  await click({}, ['data-go-preview']);
  committed = null;
  await click({}, ['data-commit-save']);
  assert.deepEqual(Array.from(committed || [], (change) => [change.action, change.cueIndex]), [['delete', 3]]);

  // Rust background suggestions appear in the noise group and can be deleted.
  fixture.cues = [backgroundCue];
  await window.openOcrReview('fixture.json');
  await click({ openItem: 'ocr:0' });
  assert.match(panel.innerHTML, /data-stage="delete"/);
  await click({ stage: 'delete' });
  assert.match(panel.innerHTML, /Đã xoá khỏi file \.srt/);
  await click({}, ['data-commit-save']);
  assert.equal(committed[0].action, 'delete');

  // Adjacent staged trim and duplicate merge must reach the backend together.
  fixture.cues = [
    { ...cue, startMs: 0, endMs: 1000, translated: 'a' },
    { original: 'duplicate', translated: 'b', startMs: 900, endMs: 2000, ocrReview: { suggestion: { kind: 'duplicate' } } },
  ];
  await window.openOcrReview('fixture.json');
  await click({ openItem: 'ocr:0' });
  await click({ stage: 'replace' });
  await click({ openItem: 'ocr:1' });
  await click({ stage: 'merge' });
  committed = null;
  await click({}, ['data-commit-save']);
  assert.deepEqual(Array.from(committed || [], (change) => change.action), ['replace', 'merge']);

  // Deleting the first cue is compatible when the merge keeps the second.
  fixture.cues = [
    { ...backgroundCue, startMs: 0, endMs: 1000 },
    { original: 'long duplicate', startMs: 900, endMs: 2000, ocrReview: { suggestion: { kind: 'duplicate' } } },
  ];
  await window.openOcrReview('fixture.json');
  await click({ openItem: 'ocr:0' });
  await click({ stage: 'delete' });
  await click({ openItem: 'ocr:1' });
  await click({ stage: 'merge' });
  await click({}, ['data-go-preview']);
  assert.match(panel.innerHTML, /2 → 1 cue \(-1\)/);
  committed = null;
  await click({}, ['data-commit-save']);
  assert.deepEqual(Array.from(committed || [], (change) => change.action), ['delete', 'merge']);

  // Deleting the chosen merge target conflicts and identifies both cues.
  fixture.cues = [
    { ...backgroundCue, original: 'noise that is much longer', startMs: 0, endMs: 1000 },
    { original: 'A', startMs: 900, endMs: 2000, ocrReview: { suggestion: { kind: 'duplicate' } } },
  ];
  await window.openOcrReview('fixture.json');
  await click({ openItem: 'ocr:0' });
  await click({ stage: 'delete' });
  await click({ openItem: 'ocr:1' });
  await click({ stage: 'merge' });
  committed = null;
  await click({}, ['data-commit-save']);
  assert.equal(committed, null);
  assert.match(panel.innerHTML, /cue #1 đụng thao tác gộp cue #1–#2/);
  assert.match(panel.innerHTML, /Hoàn tác/);
  dialogChoice = 'discard';
  await window.closeOcrReview();
  dialogChoice = 'cancel';

  // A deletion adjacent to, but outside, the duplicate pair is independent.
  fixture.cues = [
    { ...backgroundCue, startMs: 0, endMs: 500 },
    { original: 'A', startMs: 1000, endMs: 2000 },
    { original: 'A', startMs: 2000, endMs: 3000, ocrReview: { suggestion: { kind: 'duplicate' } } },
    { ...backgroundCue, startMs: 3000, endMs: 3500 },
  ];
  await window.openOcrReview('fixture.json');
  await click({ openItem: 'ocr:0' });
  await click({ stage: 'delete' });
  await click({ openItem: 'ocr:2' });
  await click({ stage: 'merge' });
  await click({ openItem: 'ocr:3' });
  await click({ stage: 'delete' });
  committed = null;
  await click({}, ['data-commit-save']);
  assert.deepEqual(Array.from(committed || [], (change) => change.action), ['delete', 'merge', 'delete']);

  // Consecutive duplicate pairs must be submitted as a complete chain.
  fixture.cues = [0, 1, 2].map((i) => ({
    original: 'A', translated: 'A', startMs: i * 1000, endMs: (i + 1) * 1000,
    ...(i ? { ocrReview: { suggestion: { kind: 'duplicate' } } } : {}),
  }));
  await window.openOcrReview('fixture.json');
  await click({ openItem: 'ocr:1' });
  await click({ stage: 'merge' });
  await click({ openItem: 'ocr:2' });
  await click({ stage: 'merge' });
  committed = null;
  await click({}, ['data-commit-save']);
  assert.deepEqual(Array.from(committed || [], (change) => change.cueIndex), [1, 2]);

  // Do not silently discard a staged edit on the other cue of a duplicate pair.
  fixture.cues = [
    { ...cue, startMs: 0, endMs: 1000, translated: 'a' },
    { original: 'duplicate', translated: 'b', startMs: 900, endMs: 2000, ocrReview: { suggestion: { kind: 'duplicate' } } },
  ];
  await window.openOcrReview('fixture.json');
  await click({ openItem: 'ocr:0' });
  await click({ stage: 'replace' });
  await click({ stage: 'keep_second' });
  await click({}, ['data-go-list']);
  await click({ openItem: 'ocr:1' });
  await click({}, ['data-edit']);
  dialogChoice = null;
  const editText = { value: 'bản sửa chưa lưu' };
  listeners.submit[0]({ target: { matches: () => true, elements: { text: editText } }, preventDefault() {} });
  assert.match(lastDialog.innerHTML, /Cue #2 đang được gộp với cue #1/);
  assert.equal(editText.value, 'bản sửa chưa lưu');
  lastDialog.close();
  await new Promise((resolve) => setImmediate(resolve));
  dialogChoice = 'cancel';
  await click({}, ['data-go-preview']);
  committed = null;
  await click({}, ['data-commit-save']);
  assert.equal(committed, null);
  assert.match(panel.innerHTML, /cue #1 đụng thao tác gộp cue #1–#2/);
  dialogChoice = 'discard';
  assert.equal(await window.closeOcrReview(), true);
  dialogChoice = 'cancel';

  // Hour-long cue timestamp preserved in preview
  await window.openOcrReview('long.json');
  await click({ openItem: 'ocr:0' });
  await click({ stage: 'replace' });
  assert.match(panel.innerHTML, /01:04:53\.250 – 01:04:54\.250/);

  // Open read-only History mode for clean OCR subtitle (empty state)
  dialogChoice = 'discard';
  await window.openOcrReview('clean.json', { initialState: 'history' });
  assert.match(panel.innerHTML, /Lịch sử sửa/);
  for (const button of panel.innerHTML.match(/<button[^>]*data-history-export[^>]*>/g)) assert.doesNotMatch(button, /disabled/);
  assert.doesNotMatch(panel.innerHTML, /bak-panel/);
  assert.match(panel.innerHTML, /Không có thay đổi nào/);
  assert.match(panel.innerHTML, /Đã sạch/);
  assert.match(panel.innerHTML, /Chế độ chỉ đọc · Bản đã lưu/);
  assert.match(panel.innerHTML, /Quay lại Thư viện/);
  assert.doesNotMatch(panel.innerHTML, /Sẵn sàng lưu/);
  assert.doesNotMatch(panel.innerHTML, /Hoàn tác/);
  assert.doesNotMatch(panel.innerHTML, /Ghi .* vào file sub/);
  assert.doesNotMatch(panel.innerHTML, /Ghi vào file sub/);
  assert.doesNotMatch(panel.innerHTML, /Quay lại duyệt/);
  await click({}, ['data-history-export']);
  assert.match(panel.innerHTML, /Đã xuất \.srt: \/tmp\/Clean Video\.srt/);

  // History mode with <=5 entries (auto-expanded) + filter + search + jump + toggle
  fixture.ocrReviewHistory = richHistory.entries.map((e, i) => ({
    editedAt: '2026-12-06T16:07:00Z',
    action: e.action,
    source: e.source,
    cueIndexBefore: i,
    cueIndexAfter: e.category === 'delete' ? null : i,
    startMsBefore: e.startMs,
    endMsBefore: e.endMs,
    startMsAfter: e.category === 'delete' ? null : e.startMs,
    endMsAfter: e.category === 'delete' ? null : e.endMs,
    originalBefore: e.originalBefore,
    originalAfter: e.originalAfter,
    translatedBefore: e.translatedBefore,
    translatedAfter: e.translatedAfter,
    mergedFrom: e.mergedFrom.map((m) => ({ ...m, cueIndex: m.id - 1 })),
    reason: e.reason,
  }));
  await window.openOcrReview('fixture.json', { initialState: 'history' });
  assert.match(panel.innerHTML, /class="c-item open"/);
  assert.match(panel.innerHTML, /Tất cả <span class="chip-count">4<\/span>/);
  assert.match(panel.innerHTML, /Bỏ ký tự thừa <span class="chip-count">1<\/span>/);
  assert.match(panel.innerHTML, /Sửa tay <span class="chip-count">1<\/span>/);
  assert.match(panel.innerHTML, /Gộp <span class="chip-count">1<\/span>/);
  assert.match(panel.innerHTML, /Xoá <span class="chip-count">1<\/span>/);
  await click({ historyFilter: 'manual' });
  assert.match(panel.innerHTML, /Sửa tay/);
  assert.doesNotMatch(panel.innerHTML, /bnic-TUV/);
  await click({}, ['data-history-reset-filter']);
  historyInput('[data-history-search]', 'bnic-TUV');
  assert.match(panel.innerHTML, /bnic-TUV/);
  assert.doesNotMatch(panel.innerHTML, /这是你身为晚辈的礼/);
  historyInput('[data-history-search]', '');
  historyInput('[data-history-jump-input]', '#2');
  await click({}, ['data-history-jump-btn']);
  assert.match(panel.innerHTML, /is-highlight/);
  await click({}, ['data-history-toggle-all']);
  assert.doesNotMatch(panel.innerHTML, /class="c-item open/);

  // History mode with >5 entries (auto-collapsed)
  fixture.ocrReviewHistory = Array.from({ length: 8 }, (_, i) => ({
    editedAt: '2026-12-06T16:07:00Z',
    action: 'trim',
    source: 'trim',
    cueIndexBefore: i,
    cueIndexAfter: i,
    startMsBefore: 1000 * i,
    endMsBefore: 1000 * i + 500,
    startMsAfter: 1000 * i,
    endMsAfter: 1000 * i + 500,
    originalBefore: `文本${i}!`,
    originalAfter: `文本${i}`,
    translatedBefore: `Dòng ${i}`,
    translatedAfter: `Dòng ${i}`,
    mergedFrom: [],
    reason: 'trim',
  }));
  await window.openOcrReview('fixture.json', { initialState: 'history' });
  assert.doesNotMatch(panel.innerHTML, /class="c-item open/);
  detailBody.scrollTop = 350;
  const historyKey = panel.innerHTML.match(/data-history-toggle="([^"]+)"/)[1];
  await click({ historyToggle: historyKey });
  assert.match(panel.innerHTML, /class="c-item open/);
  assert.equal(detailBody.scrollTop, 350);
  await window.openOcrReview('fixture.json', { initialState: 'history' });
  assert.equal(detailBody.scrollTop, 0);

  // Legacy file without ocrReviewHistory but with ocrReview.decision
  delete fixture.ocrReviewHistory;
  fixture.cues = [{ original: '文本0', translated: 'Dòng 0', startMs: 0, endMs: 500, ocrReview: { decision: 'manual' } }];
  await window.openOcrReview('fixture.json', { initialState: 'history' });
  assert.match(panel.innerHTML, /Chưa ghi lịch sử chi tiết cho phiên này/);
  assert.match(panel.innerHTML, /文本0/);

  const css = fs.readFileSync(require.resolve('./styles.css'), 'utf8');
  assert.match(css, /\.ocr-review\s+\.ocr-topbar\s+\.ocr-h1\s*\{[^}]*font-size:\s*14px/);
  assert.match(css, /\.ocr-topbar\s+\.back-btn,\s*\.ocr-topbar\s+\[data-undo\],\s*\.ocr-topbar\s+\[data-history-export\]\s*\{[^}]*min-height:\s*28px/);
  assert.match(css, /@media\s*\(max-width:\s*500px\)\s*\{[\s\S]*?\.ocr-review\s+\.ocr-topbar\s+\.ocr-h1\s*\{\s*font-size:\s*13\.5px/);
  assert.match(css, /@media\s*\(max-width:\s*680px\)\s*\{[^}]*\.summary-split\s*\{[^}]*grid-template-columns:\s*minmax\(0,\s*1fr\)/);
  assert.match(css, /@media\s*\(max-width:\s*680px\)\s*\{[\s\S]*?\.diff-pair\s*\{[^}]*grid-template-columns:\s*minmax\(0,\s*1fr\)/);
  assert.match(css, /\.frame-viewport\s+img\s*\{[^}]*object-fit:\s*contain/);
  assert.doesNotMatch(css, /\.frame-viewport\s*\{[^}]*height:\s*174px/);
  assert.match(css, /#viewActivity\.ocr-review-open\s*>\s*\.activity-pane\s*\{[^}]*padding:\s*0/);

  // Retry frame button clears cache and triggers recover_ocr_frame again
  fixture.cues = [previous, duplicate];
  await window.openOcrReview('fixture.json');
  frameImages = [{ dataset: { frameSource: 'ocr', frameIndex: '1', frameFile: '' }, isConnected: true, style: {}, parentElement: { querySelector: () => frameStatus } }];
  await click({ openItem: 'ocr:1' });
  const recoveredBeforeRetry = recovered.length;
  await click({ retryFrame: 'ocr', retryIndex: '1' }, ['data-retry-frame']);
  await new Promise(setImmediate);
  assert.equal(recovered.length, recoveredBeforeRetry + 1);
  frameImages = [];
  fixture.cues = originalCues;

  // Scene text & signs review tab (Chữ cảnh)
  fixture.signs = [
    { startMs: 1606500, endMs: 1608000, original: '静音模式。', translated: '', xPct: 27, yPct: 38, wPct: 44, hPct: 20, fgHex: '#1C1917', bgHex: '#EFE6D5', solidPlate: true, fontStyle: 'serif', kind: 'scene', reviewStatus: 'pending', confidence: 1.0, note: 'Giữa khung' },
    { startMs: 4407000, endMs: 4409000, original: "I'm yours", translated: '', xPct: 23, yPct: 64, wPct: 7, hPct: 4, fgHex: '#fff', bgHex: '#000', solidPlate: false, fontStyle: 'sans', kind: 'decorative', reviewStatus: 'rejected', confidence: 1.0, note: 'Áo' },
  ];
  await window.openOcrReview('fixture.json', { initialState: 'sign' });
  assert.match(panel.innerHTML, /Chữ cảnh/);
  assert.doesNotMatch(panel.innerHTML, /data-bulk-apply|data-bulk-category|class="footer-sep"/);
  assert.match(panel.innerHTML, /静音模式。/);
  assert.doesNotMatch(panel.innerHTML, /I'm yours/);
  assert.match(panel.innerHTML, /Ẩn chữ trang trí trên áo \(1\)/);
  await click({ openItem: 'sign:0' });
  assert.match(panel.innerHTML, /data-frame-source="sign" data-frame-index="0" data-frame-file=""/);
  assert.match(panel.innerHTML, /data-sign-stage/);
  assert.match(panel.innerHTML, /class="single-detail-grid"/);
  assert.match(panel.innerHTML, /data-zoom=""/);

  // Contained image rect & sign box clamping across 9:16, 16:9, 4:3, 21:9
  assert.deepEqual(OcrReview.computeContainedImageRect(580, 220, 360, 640), {
    left: 228.125,
    top: 0,
    width: 123.75,
    height: 220,
  });
  assert.deepEqual(OcrReview.computeContainedImageRect(580, 220, 1920, 1080), {
    left: 94.44444444444446,
    top: 0,
    width: 391.1111111111111,
    height: 220,
  });
  const r43 = OcrReview.computeContainedImageRect(400, 220, 400, 300);
  assert.ok(Math.abs(r43.left - 160 / 3) < 1e-9);
  assert.ok(Math.abs(r43.top) < 1e-9);
  assert.ok(Math.abs(r43.width - 880 / 3) < 1e-9);
  assert.ok(Math.abs(r43.height - 220) < 1e-9);
  assert.deepEqual(OcrReview.computeContainedImageRect(500, 220, 2100, 900), {
    left: 0,
    top: 2.857142857142861,
    width: 500,
    height: 214.28571428571428,
  });
  const topEdgeBox = OcrReview.computeSignBoxStyle({ top: 0, height: 220 }, { xPct: 90, yPct: 4, wPct: 25, hPct: 12 });
  assert.equal(topEdgeBox.widthPct, 10);
  assert.equal(topEdgeBox.flipLabelBelow, true);
  const midBox = OcrReview.computeSignBoxStyle({ top: 0, height: 220 }, { xPct: 10, yPct: 66, wPct: 76, hPct: 13.5 });
  assert.equal(midBox.flipLabelBelow, false);
  await click({}, ['data-go-list']);
  await click({ signApprove: '0' });
  assert.match(panel.innerHTML, /Đã đánh dấu Duyệt #S001/);
  fixture.signs = [];
  fixture.cues = [{ ...cue, startMs: 0, endMs: 1000, ocrReview: { ...cue.ocrReview, decision: 'kept' } }];
  dialogChoice = 'discard';
  await window.openOcrReview('fixture.json');
  dialogChoice = 'cancel';
  await click({}, ['data-go-preview']);
  assert.match(panel.innerHTML, /Không có thay đổi mới/);
  assert.doesNotMatch(panel.innerHTML, /<button[^>]*disabled[^>]*data-commit-save/);
  committed = null;
  await click({}, ['data-commit-save']);
  assert.equal(committed.length, 0);
  assert.equal(cleanupRequested, true);

  fixture.cues = [{ original: 'gốc', translated: 'dịch gốc', startMs: 0, endMs: 1000, ocrReview: { suggestion: { kind: 'uncertain', locked: false, keep: 'đề xuất' } } }];
  await window.openOcrReview('fixture.json');
  await click({ openItem: 'ocr:0' });
  await click({}, ['data-edit']);
  listeners.submit[0]({ target: { matches: () => true, elements: { text: { value: 'sửa tay' }, translated: { value: 'dịch tay' } } }, preventDefault() {} });
  await click({}, ['data-go-list']);
  await click({ openItem: 'ocr:0' });
  assert.match(panel.innerHTML, /Kết quả đã chọn[\s\S]*sửa tay[\s\S]*dịch tay/);
  assert.doesNotMatch(panel.innerHTML, /data-stage="deferred"/);
  dialogChoice = 'cancel';
  await click({ stage: 'keep' });
  assert.match(lastDialog.innerHTML, /sửa tay[\s\S]*gốc[\s\S]*dịch gốc/);
  assert.match(panel.innerHTML, /Kết quả đã chọn[\s\S]*sửa tay/);
  dialogChoice = 'confirm';
  await click({ stage: 'keep' });
  await click({}, ['data-go-list']);
  await click({ openItem: 'ocr:0' });
  assert.match(panel.innerHTML, /Kết quả đã chọn[\s\S]*gốc/);
  await click({}, ['data-edit']);
  assert.match(panel.innerHTML, /<textarea[^>]*>gốc<\/textarea>/);

  dialogChoice = 'discard';
  fixture.cues = [{ original: 'noise', translated: 'bản gốc', startMs: 0, endMs: 1000, ocrReview: { suggestion: { kind: 'noise', locked: false } } }];
  await window.openOcrReview('fixture.json');
  dialogChoice = 'cancel';
  await click({ openItem: 'ocr:0' });
  assert.match(panel.innerHTML, /Xoá cue này/);
  await click({ stage: 'deferred' });
  await click({}, ['data-go-list']);
  await click({ openItem: 'ocr:0' });
  assert.match(panel.innerHTML, /data-stage="deferred"/);
  assert.doesNotMatch(panel.innerHTML, /Kết quả đã chọn/);
  await click({}, ['data-edit']);
  listeners.submit[0]({ target: { matches: () => true, elements: { text: { value: 'chữ tay' }, translated: { value: 'dịch tay' } } }, preventDefault() {} });
  await click({}, ['data-go-list']);
  await click({ openItem: 'ocr:0' });
  await click({ stage: 'delete' });
  assert.match(lastDialog.innerHTML, /chữ tay[\s\S]*Xoá cue/);
  assert.match(panel.innerHTML, /Kết quả đã chọn[\s\S]*chữ tay/);
  dialogChoice = 'confirm';
  await click({ stage: 'delete' });
  await click({}, ['data-go-list']);
  await click({ openItem: 'ocr:0' });
  assert.match(panel.innerHTML, /Sẽ xoá cue này/);
  await click({}, ['data-edit']);
  assert.match(panel.innerHTML, /<textarea[^>]*>noise<\/textarea>/);

  const openFixture = async (cues, extra = {}) => {
    fixture.cues = cues;
    Object.assign(fixture, extra);
    dialogChoice = 'discard';
    await window.openOcrReview('fixture.json');
    dialogChoice = 'cancel';
    await click({ openItem: `ocr:${cues.length - 1}` });
  };
  const first = { original: 'first longer', translated: 'dịch đầu', startMs: 100, endMs: 1000 };
  const second = { original: 'second', translated: 'dịch sau', startMs: 900, endMs: 2000, ocrReview: { suggestion: { kind: 'duplicate' } } };
  await openFixture([first, second]);
  assert.ok(panel.innerHTML.indexOf('data-stage="merge"') < panel.innerHTML.indexOf('data-edit'));
  await click({ stage: 'keep_first' });
  await click({}, ['data-go-list']);
  await click({ openItem: 'ocr:1' });
  assert.match(panel.innerHTML, /Kết quả đã chọn[\s\S]*first longer[\s\S]*dịch đầu/);
  assert.match(panel.innerHTML, /Đã giữ #001 · Chưa lưu/);
  assert.match(panel.innerHTML, /✓ Đang giữ #001/);

  for (const decision of ['merge', 'keep_first', 'keep_second']) {
    await openFixture([{ original: 'không liên quan', startMs: 0, endMs: 99 }, { ...second, ocrReview: { ...second.ocrReview, decision } }]);
    assert.doesNotMatch(panel.innerHTML, /không liên quan|data-stage="(?:merge|keep_first|keep_second)"/);
    assert.match(panel.innerHTML, /Đã lưu vào file[\s\S]*Kết quả đã chọn[\s\S]*second/);
    await click({}, ['data-edit']);
    assert.match(panel.innerHTML, /<textarea[^>]*>second<\/textarea>/);
  }

  await openFixture([first, second]);
  await click({ stage: 'merge' });
  await click({}, ['data-go-list']);
  await click({ openItem: 'ocr:1' });
  assert.match(panel.innerHTML, /Đã gộp 2 cue · Chưa lưu/);
  assert.match(panel.innerHTML, /00:00:00\.100 – 00:00:02\.000[\s\S]*first longer[\s\S]*dịch đầu/);
  assert.match(panel.innerHTML, /✓ Đã gộp 2 cue/);

  await openFixture([first, second]);
  await click({}, ['data-edit']);
  listeners.submit[0]({ target: { matches: () => true, elements: { text: { value: 'thủ công' }, translated: { value: 'dịch tay' } } }, preventDefault() {} });
  await click({}, ['data-go-list']);
  await click({ openItem: 'ocr:1' });
  assert.match(panel.innerHTML, /Đã sửa tay · Chưa lưu/);
  assert.match(panel.innerHTML, /data-edit[^>]*>✎ Sửa tiếp/);
  for (const action of ['merge', 'keep_first', 'keep_second']) assert.match(panel.innerHTML, new RegExp(`data-stage="${action}"[^>]*disabled[^>]*title=`));

  const savedManual = { original: 'đã lưu <&', translated: 'dịch', startMs: 100, endMs: 1000, ocrReview: { decision: 'manual', suggestion: { kind: 'noise' } } };
  await openFixture([savedManual], { ocrReviewHistory: [{ cueIndexAfter: 0, startMsAfter: 55, originalAfter: 'khác', originalBefore: 'sai cue' }] });
  assert.doesNotMatch(panel.innerHTML, /sai cue|Text gốc trước khi sửa/);
  assert.match(panel.innerHTML, /đã lưu &lt;&amp;/);
  const oldDialog = lastDialog;
  await click({ stage: 'keep' });
  assert.equal(lastDialog, oldDialog);
  await click({}, ['data-go-list']);
  await click({ openItem: 'ocr:0' });
  for (const cancellation of ['escape', 'backdrop']) {
    dialogChoice = null;
    const pendingDialog = click({ stage: 'delete' });
    assert.match(lastDialog.innerHTML, /đã lưu &lt;&amp;/);
    if (cancellation === 'escape') lastDialog.close(); else lastDialog.backdrop();
    await pendingDialog;
    assert.match(panel.innerHTML, /đã lưu &lt;&amp;/);
  }
  dialogChoice = 'confirm';
  await click({ stage: 'delete' });
  delete fixture.ocrReviewHistory;

  const mismatch = { original: 'gốc', translated: 'dịch', startMs: 100, endMs: 1000, ocrReview: { suggestion: { kind: 'uncertain', locked: false, keep: 'mới' } } };
  await openFixture([mismatch]);
  await click({ stage: 'replace' });
  await click({}, ['data-go-list']);
  await click({ openItem: 'ocr:0' });
  const beforeKeepDialog = lastDialog;
  await click({ stage: 'keep' });
  assert.equal(lastDialog, beforeKeepDialog);

  await openFixture([{ ...mismatch, ocrReview: { ...mismatch.ocrReview, decision: 'manual' } }]);
  await click({ stage: 'keep' });
  await click({}, ['data-go-list']);
  await click({ openItem: 'ocr:0' });
  dialogChoice = 'cancel';
  await click({ stage: 'replace' });
  assert.match(lastDialog.innerHTML, /gốc[\s\S]*mới[\s\S]*dịch/);
  assert.match(panel.innerHTML, /Đã giữ gốc/);

  await openFixture([{ ...first, ocrReview: { decision: 'manual', suggestion: { kind: 'uncertain', keep: 'x' } } }, { ...second, original: 'second much longer than first' }]);
  dialogChoice = 'cancel';
  await click({ stage: 'merge' });
  assert.match(lastDialog.innerHTML, /Ghi đè bản sửa tay ở #1\?/);
  assert.match(lastDialog.innerHTML, /first longer[\s\S]*second much longer than first[\s\S]*dịch sau/);

  await openFixture([{ ...mismatch, ocrReview: { ...mismatch.ocrReview, decision: 'manual' } }], { ocrReviewHistory: [{ cueIndexAfter: 0, startMsAfter: 100, originalAfter: 'gốc', originalBefore: 'lịch sử đúng', translatedBefore: 'dịch cũ' }] });
  assert.match(panel.innerHTML, /Text gốc trước khi sửa[\s\S]*lịch sử đúng[\s\S]*dịch cũ/);
  delete fixture.ocrReviewHistory;

  await openFixture([{ ...cue, startMs: 0, endMs: 1000, translated: 'dịch trim' }]);
  await click({ stage: 'replace' });
  await click({}, ['data-go-list']);
  await click({ openItem: 'ocr:0' });
  assert.match(panel.innerHTML, /Kết quả đã chọn[\s\S]*这是对话内容[\s\S]*dịch trim/);
  assert.match(panel.innerHTML, /✓ Bỏ <code>/);
}
require('node:test')('OCR review interactions', interactionCheck);

require('node:test')('late sign preview patches are closed and never drawn', async () => {
  const vm = require('node:vm');
  const fs = require('node:fs');
  const source = fs.readFileSync(require.resolve('./ocr-review.js'), 'utf8');
  const body = source.slice(source.indexOf('  const scheduleSignPreview ='), source.indexOf('  const syncSignFrameStages ='));
  for (const reason of ['typing', 'font', 'item', 'close']) {
    const requests = [];
    const drawn = [];
    const box = { style: {}, dataset: {}, textContent: '' };
    const stage = { isConnected: true, querySelector: (selector) => selector === '.sign-overlay-sim' ? box : null, appendChild: (patch) => drawn.push(patch) };
    const image = { naturalWidth: 640, naturalHeight: 360, addEventListener() {} };
    const panel = { querySelector: (selector) => ({ '[data-sign-stage]': stage, '[data-frame-source="sign"]': image, '#sign-edit-vi': { value: 'dịch' }, '#sign-edit-font': { value: 'auto' } })[selector] };
    const context = { panel, window: { SignBlend: { framesStill: () => true, Client: class { request() { return new Promise((resolve) => requests.push(resolve)); } } } },
      document: { createElement: () => ({ dataset: {}, style: {}, getContext: () => ({ drawImage() {}, getImageData: () => ({ data: [] }) }) }) },
      createImageBitmap: async () => ({ close() {} }), recoverSignFrame: async () => 'frame', setSignFrameTime() {},
      OcrReview: { key: () => 'sign:0', signPreviewTime: (_, index) => index * 400 }, allSigns: () => [{ index: 0, cue: {} }], signStatusOf: () => 'approved', currentKey: 'sign:0',
      evidenceCache: new Map(), fileName: 'fixture', bundle: { videoId: 'fixture' }, syncSignFrameStages() {},
      clearTimeout() {}, setTimeout: (callback) => { context.timer = callback; }, Image: class { constructor() { this.naturalWidth = 640; this.naturalHeight = 360; } set src(value) { this.url = value; this.onload(); } get src() { return this.url; } }, console };
    vm.createContext(context);
    vm.runInContext(`let signPreviewClient = null, signPreviewTimer = null, signPreviewVersion = 0, signOverlayPreview = true; ${body}\n globalThis.schedule = scheduleSignPreview; globalThis.invalidate = () => signPreviewVersion++;`, context);
    context.schedule();
    const oldRun = context.timer();
    await new Promise(setImmediate);
    assert.equal(requests.length, 1, reason);
    if (reason === 'typing' || reason === 'font') {
      context.schedule();
      const newRun = context.timer();
      await new Promise(setImmediate);
      assert.equal(requests.length, 2, reason);
      requests[1]({ patch: { width: 1, height: 1, close() {} }, patchRect: { x: 0, y: 0, width: 1, height: 1 } });
      await newRun;
      assert.equal(drawn.length, 1, reason);
    } else {
      context.invalidate();
      if (reason === 'close') stage.isConnected = false;
    }
    let closed = false;
    requests[0]({ patch: { close() { closed = true; } } });
    await oldRun;
    assert.equal(closed, true, reason);
    assert.equal(drawn.length, reason === 'typing' || reason === 'font' ? 1 : 0, reason);
  }
});

require('node:test')('sign preview leaves source visible without an allowed translation', () => {
  const vm = require('node:vm');
  const source = require('node:fs').readFileSync(require.resolve('./ocr-review.js'), 'utf8');
  const body = source.slice(source.indexOf('  const scheduleSignPreview ='), source.indexOf('  const syncSignFrameStages ='));
  const box = { style: {}, textContent: '' }, input = { value: '' };
  const stage = { querySelector: (selector) => selector === '.sign-overlay-sim' ? box : null };
  let status = 'approved', timers = 0;
  const context = { panel: { querySelector: (selector) => ({ '[data-sign-stage]': stage, '[data-frame-source="sign"]': {}, '#sign-edit-vi': input })[selector] },
    allSigns: () => [{ cue: {} }], OcrReview: { key: () => 'sign:0' }, currentKey: 'sign:0', signStatusOf: () => status,
    clearTimeout() {}, setTimeout: () => { timers++; } };
  vm.createContext(context);
  vm.runInContext(`let signPreviewTimer = null, signPreviewVersion = 0, signOverlayPreview = true, signPreviewClient = null; ${body}\nglobalThis.schedule = scheduleSignPreview;`, context);
  context.schedule();
  assert.equal(box.style.display, 'none');
  input.value = 'dịch'; status = 'rejected'; context.schedule();
  assert.equal(box.style.display, 'none');
  assert.equal(timers, 0);
  status = 'approved'; context.schedule();
  assert.equal(box.style.display, '');
  assert.equal(timers, 1);
});

require('node:test')('sign frame failures retry, cache reuses success, and preview reserves evidence quota', async () => {
  const vm = require('node:vm');
  const source = require('node:fs').readFileSync(require.resolve('./ocr-review.js'), 'utf8');
  const body = source.slice(source.indexOf('  const recoverSignFrame ='), source.indexOf('  const setSignFrameTime ='));
  let calls = 0, fail = true;
  const context = { evidenceCache: new Map(), signFrameAttempts: new Map(), fileName: 'sub', bundle: { videoId: 'video' },
    OcrReview: require('./ocr-review.js'), invoke: async () => { calls++; if (fail) { fail = false; throw Error('missing video'); } return `frame${calls}`; } };
  vm.createContext(context);
  vm.runInContext(`${body}\nglobalThis.recover = recoverSignFrame;`, context);
  const cue = { startMs: 0, endMs: 2000, evidenceMs: 175 };
  await assert.rejects(context.recover(0, cue));
  assert.equal(await context.recover(0, cue), 'frame2');
  assert.equal(await context.recover(0, cue), 'frame2');
  assert.equal(calls, 2);
  const other = { ...cue, evidenceMs: 175 };
  for (let index = 0; index < 4; index++) await context.recover(1, other, `preview${index}`);
  await assert.rejects(context.recover(1, other, 'preview4'), /5 frame/);
  assert.ok(await context.recover(1, other));
  assert.equal(context.signFrameAttempts.get(1), 5);
});

require('node:test')('always-moving sign preview announces box', async () => {
  const vm = require('node:vm');
  const source = require('node:fs').readFileSync(require.resolve('./ocr-review.js'), 'utf8');
  const body = source.slice(source.indexOf('  const scheduleSignPreview ='), source.indexOf('  const syncSignFrameStages ='));
  const notice = {}, box = { style: {} }, image = { naturalWidth: 640, naturalHeight: 360 };
  const stage = { isConnected: true, querySelector: (selector) => selector === '.sign-overlay-sim' ? box : null };
  const panel = { querySelector: (selector) => ({ '[data-sign-stage]': stage, '[data-frame-source="sign"]': image, '#sign-edit-vi': { value: 'dịch' }, '[data-sign-motion-status]': notice })[selector] };
  const context = { panel, window: { SignBlend: { framesStill: () => false } }, document: { createElement: () => ({ getContext: () => ({ drawImage() {}, getImageData: () => ({ data: [] }) }) }) },
    recoverSignFrame: async () => 'frame', OcrReview: { key: () => 'sign:0', signPreviewTime: (_, index) => index * 400 }, allSigns: () => [{ index: 0, cue: {} }], signStatusOf: () => 'approved', currentKey: 'sign:0', syncSignFrameStages() {}, clearTimeout() {}, setTimeout: (callback) => { context.timer = callback; }, Image: class { constructor() { this.naturalWidth = 640; this.naturalHeight = 360; } set src(value) { this.onload(); } } };
  vm.createContext(context);
  vm.runInContext(`let signPreviewClient = null, signPreviewTimer = null, signPreviewVersion = 0, signOverlayPreview = true; ${body}\nglobalThis.schedule = scheduleSignPreview;`, context);
  context.schedule(); await context.timer();
  assert.equal(notice.textContent, 'Cảnh chuyển động; dùng hộp che.');
});

require('node:test')('legacy thumbnail recovery only runs for visible entries', async () => {
  const vm = require('node:vm');
  const source = require('node:fs').readFileSync(require.resolve('./ocr-review.js'), 'utf8');
  const body = source.slice(source.indexOf('    const recoverThumbnail ='), source.indexOf("    for (const img of panel.querySelectorAll('[data-frame-source]'))"));
  const images = Array.from({ length: 50 }, (_, index) => ({ dataset: { signThumb: String(index) }, isConnected: true, addEventListener() {} }));
  let observer, calls = [];
  const context = { panel: { querySelectorAll: () => images }, bundle: { signs: images.map(() => ({ startMs: 0, endMs: 1200 })) }, OcrReview: require('./ocr-review.js'),
    recoverSignFrame: async (index) => { calls.push(index); return `frame${index}`; }, syncSignFrameStages() {}, signThumbObserver: null,
    IntersectionObserver: class { constructor(callback) { this.callback = callback; observer = this; } observe() {} unobserve() {} } };
  vm.createContext(context); vm.runInContext(body, context);
  observer.callback([{ target: images[3], isIntersecting: true }, { target: images[20], isIntersecting: false }, { target: images[49], isIntersecting: true }]);
  await new Promise(setImmediate);
  assert.deepEqual(calls, [3, 49]);
  assert.equal(images[3].src, 'frame3'); assert.equal(images[20].src, undefined);
});

require('node:test')('zoom uses the currently displayed preview frame and timestamp', async () => {
  const vm = require('node:vm');
  const source = require('node:fs').readFileSync(require.resolve('./ocr-review.js'), 'utf8');
  const setTime = source.slice(source.indexOf('  const setSignFrameTime ='), source.indexOf('  const closeZoom ='));
  const zoom = source.slice(source.indexOf("    if (button.hasAttribute('data-zoom')) {"), source.indexOf("\n  });\n\n  document.addEventListener('click'"));
  const label = {}, button = { dataset: { zoom: 'old-evidence' }, hasAttribute: () => true }, displayed = { src: 'preview-frame' };
  const viewport = { querySelector: (selector) => selector === '[data-sign-frame-time]' ? label : selector === '[data-zoom]' ? button : displayed, closest: () => null };
  button.closest = () => viewport;
  const overlay = { classList: { remove() {} } }, image = { removeAttribute() {} }, caption = {};
  const context = { button, document: { getElementById: (id) => ({ ocrZoomOverlay: overlay, ocrZoomImage: image, ocrZoomCaption: caption })[id] }, time: (value) => String(value), evidenceUrl: async () => { throw Error('old file'); } };
  vm.createContext(context); vm.runInContext(`let zoomTrigger; ${setTime}\nglobalThis.setTime = setSignFrameTime; globalThis.openZoom = async () => { ${zoom} };`, context);
  context.setTime({ closest: () => viewport }, 3500); await context.openZoom();
  assert.equal(image.src, 'preview-frame'); assert.equal(caption.textContent, 'Frame OCR · 3500'); assert.equal(label.textContent, 'Frame @ 3500');
});

require('node:test')('rehydrating evidence after preview restores frame and label', async () => {
  const vm = require('node:vm');
  const source = require('node:fs').readFileSync(require.resolve('./ocr-review.js'), 'utf8');
  const body = source.slice(source.indexOf("    for (const img of panel.querySelectorAll('[data-frame-source]'))"), source.indexOf("    for (const img of panel.querySelectorAll('[data-frame-extra]'))"));
  const image = { dataset: { frameSource: 'sign', frameIndex: '0', frameFile: '' }, isConnected: true, src: 'preview', style: {}, parentElement: { querySelector: () => null } };
  let label;
  const context = { panel: { querySelectorAll: () => [image] }, bundle: { videoId: 'video', signs: [{ startMs: 1500, endMs: 2700 }] }, OcrReview: require('./ocr-review.js'), evidenceCache: new Map(), recoverSignFrame: async () => 'evidence', setSignFrameTime: (_, at) => { label = at; }, syncSignFrameStages() {}, scheduleSignPreview() {} };
  vm.createContext(context); vm.runInContext(body, context); await new Promise(setImmediate);
  assert.equal(image.src, 'evidence'); assert.equal(label, 1500);
});

require('node:test')('disabling preview rerenders the evidence view', () => {
  const vm = require('node:vm');
  const source = require('node:fs').readFileSync(require.resolve('./ocr-review.js'), 'utf8');
  const body = source.slice(source.indexOf("    if (button.hasAttribute('data-toggle-sign-sim')) {"), source.indexOf("    if (button.hasAttribute('data-sign-ai-translate')) {"));
  const fields = { '#sign-edit-orig': { value: 'gốc' }, '#sign-edit-vi': { value: 'dịch' }, '#sign-edit-font': { value: 'auto' } };
  let renders = 0, schedules = 0;
  const context = { panel: { querySelector: (key) => fields[key] }, button: { hasAttribute: () => true }, render: () => { renders++; }, scheduleSignPreview: () => { schedules++; } };
  vm.createContext(context); vm.runInContext(`let signOverlayPreview = true; globalThis.toggle = () => { ${body} }; globalThis.isOn = () => signOverlayPreview;`, context);
  context.toggle(); assert.equal(context.isOn(), false); assert.equal(renders, 1); assert.equal(schedules, 1);
});

require('node:test')('scheduleSignPreview skips start-of-cue scene cut, allows gentle drift, and tightens fallback box', async () => {
  const vm = require('node:vm');
  const source = require('node:fs').readFileSync(require.resolve('./ocr-review.js'), 'utf8');
  const body = source.slice(source.indexOf('  const scheduleSignPreview = () => {'), source.indexOf('  const syncSignFrameStages = () => {'));
  const box = { style: {}, dataset: {}, textContent: '' };
  const img = { naturalWidth: 1280, naturalHeight: 720, dataset: { signFrameMs: '1000' }, src: 'f0', addEventListener(ev, fn) { if (ev === 'load') fn(); } };
  const stage = { clientWidth: 640, clientHeight: 360, isConnected: true, querySelector: (s) => s === '.sign-overlay-sim' ? box : null, querySelectorAll: () => [], appendChild() {} };
  const notice = { textContent: '' };
  const cue = { startMs: 1000, endMs: 2200, xPct: 18, yPct: 54, wPct: 26, hPct: 37, fgHex: '#971926', bgHex: '#c69a91', translated: 'Mèo Trần Mặc' };
  const samples = { f0: new Uint8ClampedArray(48 * 27 * 4), f1: new Uint8ClampedArray(48 * 27 * 4).fill(200) };
  let tightCalled = 0;
  const context = {
    OcrReview: require('./ocr-review.js'),
    panel: { querySelector: (s) => ({ '[data-sign-stage]': stage, '[data-frame-source="sign"]': img, '#sign-edit-vi': { value: 'Mèo Trần Mặc' }, '#sign-edit-font': { value: 'auto' }, '[data-sign-motion-status]': notice })[s] || null },
    currentKey: require('./ocr-review.js').key({ source: 'sign', index: 0, cue }),
    allSigns: () => [{ source: 'sign', index: 0, cue }],
    signStatusOf: () => 'pending',
    staged: {},
    signOverlayPreview: true,
    signPreviewTimer: null,
    signPreviewVersion: 0,
    signPreviewClient: null,
    recoverSignFrame: async (_, __, pos) => pos === 'preview0' ? 'f0' : 'f1',
    setSignFrameTime: (el, at) => { el.dataset.signFrameMs = String(at); },
    syncSignFrameStages() {},
    createImageBitmap: async () => ({ close() {} }),
    Image: class { set src(v) { this._src = v; this.naturalWidth = 1280; this.naturalHeight = 720; queueMicrotask(() => this.onload?.()); } get src() { return this._src; } },
    document: { createElement: () => ({ width: 0, height: 0, getContext: () => ({ drawImage() {}, getImageData: () => ({ data: samples[img.src] || samples.f1 }) }) }) },
    window: {
      SignBlend: {
        ensureSignFontsLoaded: async () => {},
        pickFontFamily: () => 'sans-serif',
        findCueSceneStart: () => 1,
        isSceneCut: () => false,
        framesStill: () => false,
        trackSampleShift: () => ({ ok: false }),
        measureTightSignBox: () => { tightCalled++; return { xPct: 17.4, yPct: 66.8, wPct: 28.6, hPct: 14.2, angleDeg: 35.7 }; },
        Client: class { request() { return Promise.resolve(null); } stopWorker() {} },
      },
    },
    clearTimeout, setTimeout: (fn) => (fn(), 1),
  };
  vm.createContext(context);
  vm.runInContext(`${body}\nglobalThis.schedule = scheduleSignPreview;`, context);
  context.schedule();
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(tightCalled, 1);
  assert.equal(img.dataset.signFrameMs, '1300');
  assert.equal(box.style.transform, 'rotate(35.7deg)');
});

// --- YTCL-211: Chữ cảnh grouping ---
{
  const sitem = (index, original, translated, confidence = 0.9, reviewStatus = null) =>
    ({ source: 'sign', index, cue: { original, translated, confidence, startMs: index * 1000, endMs: index * 1000 + 500, xPct: 1 + index, yPct: 2 + index, reviewStatus } });
  const statusOf = (staged) => (item) => {
    const st = staged[OcrReview.key(item)];
    if (st?.action === 'approve_sign' || st?.action === 'edit_sign') return 'approved';
    if (st?.action === 'reject_sign') return 'rejected';
    return item.cue.reviewStatus || 'pending';
  };

  // Gom nhóm: >=2 cue chờ duyệt cùng original -> 1 nhóm; singleton không gom.
  {
    const items = [sitem(0, '芝芝莓莓', ''), sitem(1, '芝芝莓莓', ''), sitem(2, '男主', '')];
    const groups = OcrReview.groupSignItems(items, statusOf({}));
    assert.equal(groups.size, 1);
    assert.deepEqual([...groups.keys()], ['芝芝莓莓']);
    assert.equal(groups.get('芝芝莓莓').length, 2);
  }

  // Cue đã duyệt/đã từ chối không bao giờ bị gom, dù original trùng.
  {
    const items = [sitem(0, 'X', '', 0.9, 'approved'), sitem(1, 'X', ''), sitem(2, 'X', '')];
    const groups = OcrReview.groupSignItems(items, statusOf({}));
    assert.equal(groups.get('X').length, 2); // chỉ 2 cue pending, không tính cue đã duyệt
  }

  // Xung đột bản dịch: >=2 bản dịch khác nhau (đã có sẵn) -> conflict=true; cùng bản dịch hoặc rỗng -> false.
  {
    const conflicted = OcrReview.groupSignItems([sitem(0, 'E', 'Trứng gà'), sitem(1, 'E', 'Tiệm trứng gà')], statusOf({})).get('E');
    assert.equal(OcrReview.signTranslationConflict(conflicted).conflict, true);
    assert.deepEqual(OcrReview.signTranslationConflict(conflicted).distinct.sort(), ['Trứng gà', 'Tiệm trứng gà'].sort());
    const agreeing = OcrReview.groupSignItems([sitem(0, 'F', 'Cơm'), sitem(1, 'F', 'Cơm')], statusOf({})).get('F');
    assert.equal(OcrReview.signTranslationConflict(agreeing).conflict, false);
    const blank = OcrReview.groupSignItems([sitem(0, 'G', ''), sitem(1, 'G', '')], statusOf({})).get('G');
    assert.equal(OcrReview.signTranslationConflict(blank).conflict, false);
  }

  // Tách khỏi nhóm / gộp lại: split loại cue khỏi nhóm (group tụt xuống <2 thành viên thì biến mất);
  // bỏ split trả cue về nhóm.
  {
    const items = [sitem(0, '鸡鸡蛋', ''), sitem(1, '鸡鸡蛋', '')];
    const split = new Set([OcrReview.key(items[0])]);
    assert.equal(OcrReview.groupSignItems(items, statusOf({}), split).has('鸡鸡蛋'), false);
    split.delete(OcrReview.key(items[0]));
    assert.equal(OcrReview.groupSignItems(items, statusOf({})).get('鸡鸡蛋').length, 2);
  }

  // Duyệt nhóm: bản dịch chung áp cho mọi cue còn trong nhóm; giữ nguyên startMs/xPct/cueIndex.
  {
    const items = [sitem(3, 'H', ''), sitem(7, 'H', '')];
    const changes = OcrReview.groupSignChanges(items, 'approve', 'Bản dịch chung');
    assert.equal(changes.length, 2);
    changes.forEach(({ change }, i) => {
      assert.equal(change.action, 'edit_sign');
      assert.equal(change.translated, 'Bản dịch chung');
      assert.equal(change.cueIndex, items[i].index);
      assert.equal(change.expectedStartMs, items[i].cue.startMs);
      assert.equal(change.expectedOriginal, items[i].cue.original);
    });
  }

  // Duyệt nhóm với ô trống: mỗi cue giữ bản dịch sẵn có của chính nó (không ép về chung) -> approve_sign.
  {
    const items = [sitem(0, 'I', 'sẵn có'), sitem(1, 'I', 'sẵn có')];
    const changes = OcrReview.groupSignChanges(items, 'approve', '');
    assert.equal(changes[0].change.translated, 'sẵn có');
    assert.equal(changes[0].change.action, 'approve_sign');
  }

  // Bỏ cả nhóm: mọi cue reject_sign, bản dịch rỗng.
  {
    const items = [sitem(0, 'J', 'x'), sitem(1, 'J', 'x')];
    const changes = OcrReview.groupSignChanges(items, 'reject', 'bất kỳ gì đang gõ');
    for (const { change } of changes) { assert.equal(change.action, 'reject_sign'); assert.equal(change.translated, ''); }
  }

  // Nút "tin cậy cao" bỏ qua CẢ nhóm xung đột (kể cả thành viên đủ conf), vẫn lấy cue lẻ và nhóm đồng thuận đủ conf.
  {
    const items = [
      sitem(0, 'conflict', 'A', 0.95), sitem(1, 'conflict', 'B', 0.95), // nhóm xung đột, conf cao -> loại cả 2
      sitem(2, 'standalone', '', 0.9), // lẻ, đủ conf -> lấy
      sitem(3, 'agree', 'C', 0.9), sitem(4, 'agree', 'C', 0.9), // nhóm đồng thuận, đủ conf -> lấy cả 2
      sitem(5, 'lowconf', '', 0.5), // lẻ, thiếu conf -> loại
    ];
    const targets = OcrReview.reliableSignTargets(items, statusOf({}));
    assert.deepEqual(targets.map((it) => it.index).sort((a, b) => a - b), [2, 3, 4]);
  }

  // Tách cue khỏi nhóm xung đột đưa nó trở lại diện "tin cậy cao" (phần còn lại của nhóm xung đột vẫn bị loại nếu vẫn xung đột).
  {
    const items = [sitem(0, 'K', 'A', 0.95), sitem(1, 'K', 'B', 0.95)];
    const split = new Set([OcrReview.key(items[0])]);
    const targets = OcrReview.reliableSignTargets(items, statusOf({}), split);
    // #0 tách ra -> đủ điều kiện riêng; #1 còn lại một mình không còn đủ 2 thành viên để thành
    // nhóm xung đột nữa, nên cũng đủ điều kiện (khác với lúc cả 2 còn nhóm, bị loại cả cặp).
    assert.deepEqual(targets.map((it) => it.index).sort((a, b) => a - b), [0, 1]);
  }

  // dedupeTranslateBatch: cùng text -> cùng chỉ số, đảm bảo 1 lệnh dịch áp cho mọi cue trùng chữ.
  {
    const { uniqueTexts, mapBack } = OcrReview.dedupeTranslateBatch(['A', 'B', 'A', 'A', 'C']);
    assert.deepEqual(uniqueTexts, ['A', 'B', 'C']);
    assert.deepEqual(mapBack, [0, 1, 0, 0, 2]);
  }

  // Hoàn tác nhóm sau khi đã có thao tác khác: tìm đúng entry theo id (không phải LIFO), trả cue về
  // trạng thái/bản dịch cũ của riêng nhóm đó, giữ nguyên thao tác không liên quan.
  {
    const staged = {};
    const groupEntry = {
      id: 'sg-1',
      keys: ['sign:0', 'sign:1'],
      prev: { 'sign:0': null, 'sign:1': null },
    };
    staged['sign:0'] = { action: 'approve_sign', cueIndex: 0, translated: 'Cơm' };
    staged['sign:1'] = { action: 'approve_sign', cueIndex: 1, translated: 'Cơm' };
    const otherEntry = { id: 'sg-2', keys: ['sign:9'], prev: { 'sign:9': null } };
    staged['sign:9'] = { action: 'reject_sign', cueIndex: 9 };
    let history = [groupEntry, otherEntry];

    const idx = history.findIndex((e) => e.id === 'sg-1');
    const [removed] = history.splice(idx, 1);
    OcrReview.applyUndoEntry(staged, removed);

    assert.equal(staged['sign:0'], undefined);
    assert.equal(staged['sign:1'], undefined);
    assert.deepEqual(staged['sign:9'], { action: 'reject_sign', cueIndex: 9 }); // không đụng thao tác khác
    assert.deepEqual(history.map((e) => e.id), ['sg-2']); // chỉ gỡ đúng entry nhóm, giữ entry còn lại
  }

  // Thời gian/vị trí của cue không bao giờ bị groupSignChanges hay groupSignItems đổi (chỉ tạo staged change riêng).
  {
    const cue = { original: 'L', translated: '', confidence: 0.9, startMs: 5000, endMs: 5500, xPct: 12.3, yPct: 45.6 };
    const item = { source: 'sign', index: 4, cue };
    const other = { source: 'sign', index: 9, cue: { ...cue } };
    const before = JSON.stringify(cue);
    OcrReview.groupSignChanges([item, other], 'approve', 'Bản dịch');
    OcrReview.groupSignItems([item, other], statusOf({}));
    assert.equal(JSON.stringify(cue), before);
    assert.equal(cue.startMs, 5000);
    assert.equal(cue.xPct, 12.3);
  }

  // Mục 2: nhóm có 1 cue đã dịch + cue trống, ô chung trống -> cả nhóm dùng đúng bản dịch đó.
  {
    const items = [sitem(0, 'L', 'Trứng gà'), sitem(1, 'L', ''), sitem(2, 'L', '  Trứng gà ')];
    assert.equal(OcrReview.sharedSignTranslation(items), 'Trứng gà');
    const ch = OcrReview.groupSignChanges(items, 'approve', '');
    assert.deepEqual(ch.map((c) => c.change.translated), ['Trứng gà', 'Trứng gà', 'Trứng gà']);
    assert.deepEqual(ch.map((c) => c.change.action), ['approve_sign', 'edit_sign', 'edit_sign']);
    // xung đột (2 bản dịch) -> không có bản chung; ô chung nhập tay vẫn thắng
    const conf = [sitem(0, 'L', 'A'), sitem(1, 'L', 'B'), sitem(2, 'L', '')];
    assert.equal(OcrReview.sharedSignTranslation(conf), '');
    assert.deepEqual(OcrReview.groupSignChanges(conf, 'approve', 'C').map((c) => c.change.translated), ['C', 'C', 'C']);
  }

  // Mục 2: "Duyệt mục tin cậy cao" theo cùng quy tắc; nhóm xung đột vẫn bị bỏ qua; cue lẻ giữ bản dịch riêng.
  {
    const items = [sitem(0, 'L', 'Trứng gà'), sitem(1, 'L', ''), sitem(2, 'K', 'A'), sitem(3, 'K', 'B'), sitem(4, 'M', 'Riêng')];
    const out = OcrReview.reliableSignChanges(items, statusOf({}));
    assert.deepEqual(out.map((c) => [c.index, c.change.translated]), [[0, 'Trứng gà'], [1, 'Trứng gà'], [4, 'Riêng']]);
    assert.equal(out.length, OcrReview.reliableSignTargets(items, statusOf({})).length); // số nút = số cue thật sự duyệt
  }

  // Mục 3: duyệt nhóm -> bỏ riêng 1 cue -> Hoàn tác nhóm -> Hoàn tác chung: cue về đúng trạng thái trước khi duyệt nhóm.
  {
    const staged = { 'sign:5': { action: 'edit_sign', cueIndex: 5, translated: 'cũ' } }; // đã có từ trước
    const hist = [];
    const gk = ['sign:0', 'sign:1', 'sign:5'];
    hist.push({ id: 'sg-1', keys: gk, prev: { 'sign:0': null, 'sign:1': null, 'sign:5': { ...staged['sign:5'] } } });
    for (const k of gk) staged[k] = { action: 'approve_sign', translated: 'X' };
    hist.push({ keys: ['sign:1'], prev: { 'sign:1': { ...staged['sign:1'] } } }); // bỏ riêng cue 1
    staged['sign:1'] = { action: 'reject_sign' };
    hist.push({ keys: ['sign:9', 'sign:0'], prev: { 'sign:9': null, 'sign:0': { ...staged['sign:0'] } } }); // thao tác khác, có 1 key của nhóm
    staged['sign:9'] = { action: 'reject_sign' };
    staged['sign:0'] = { action: 'edit_sign', translated: 'Y' };

    OcrReview.undoHistoryEntry(staged, hist, 'sg-1');
    assert.equal(staged['sign:0'], undefined);
    assert.equal(staged['sign:1'], undefined);
    assert.deepEqual(staged['sign:5'], { action: 'edit_sign', cueIndex: 5, translated: 'cũ' });
    assert.equal(hist.length, 1); // mục chỉ có sign:1 bị xóa; mục còn lại mất key nhóm
    assert.deepEqual(hist[0].keys, ['sign:9']);
    assert.deepEqual(Object.keys(hist[0].prev), ['sign:9']);
    OcrReview.applyUndoEntry(staged, hist.pop()); // Hoàn tác chung
    assert.equal(staged['sign:9'], undefined);
    assert.equal(staged['sign:0'], undefined); // không bị duyệt lại
    assert.equal(staged['sign:1'], undefined);
    assert.equal(OcrReview.undoHistoryEntry(staged, [], 'nope'), null);
  }

  // Cue đã tách: bản dịch riêng giữ nguyên khi duyệt và lưu cùng nhóm; hoàn tác đúng; ô trống thì dịch AI.
  {
    const items = [sitem(0, '餐具自取', ''), sitem(1, '餐具自取', ''), sitem(2, '餐具自取', '')];
    const split = new Set(['sign:0']);
    const staged = {};
    const own = OcrReview.signApproveChange(items[0], ' Lấy bát đũa tại đây ');
    assert.deepEqual(own, { action: 'edit_sign', cueIndex: 0, expectedStartMs: 0, expectedOriginal: '餐具自取', original: '餐具自取', translated: 'Lấy bát đũa tại đây' });
    const entry = { keys: ['sign:0'], prev: { 'sign:0': null } };
    staged['sign:0'] = own;
    const rest = OcrReview.groupSignItems(items, statusOf(staged), split).get('餐具自取');
    for (const c of OcrReview.groupSignChanges(rest, 'approve', 'Tự lấy bát đũa')) staged[c.key] = c.change;
    assert.deepEqual(Object.values(staged).map((c) => c.translated), ['Lấy bát đũa tại đây', 'Tự lấy bát đũa', 'Tự lấy bát đũa']);
    assert.deepEqual(OcrReview.signsNeedingTranslation(Object.values(staged)), []);
    // Nhóm để trống: chỉ cue của nhóm đi dịch AI, cue tách không bị ghi đè.
    const blank = [own, ...OcrReview.groupSignChanges(rest, 'approve', '').map((c) => c.change)];
    assert.deepEqual(OcrReview.signsNeedingTranslation(blank).map((c) => c.cueIndex), [1, 2]);
    OcrReview.applyUndoEntry(staged, entry);
    assert.equal(staged['sign:0'], undefined);
    assert.equal(staged['sign:1'].translated, 'Tự lấy bát đũa');
    // Có sẵn bản dịch: chưa gõ thì giữ; xóa trắng thì dịch AI.
    const had = sitem(5, 'X', 'Cũ');
    assert.deepEqual([OcrReview.signApproveChange(had).action, OcrReview.signApproveChange(had).translated], ['approve_sign', 'Cũ']);
    assert.equal(OcrReview.signsNeedingTranslation([OcrReview.signApproveChange(had, '')]).length, 1);
    // "Tin cậy cao" cũng dùng chữ trong ô riêng, và không lấy bản dịch của nhóm.
    const mixed = [items[0], sitem(1, '餐具自取', 'Nhóm'), items[2]];
    const bulk = (drafts) => OcrReview.reliableSignChanges(mixed, statusOf({}), split, drafts).map((c) => c.change.translated);
    assert.deepEqual(bulk({ 'sign:0': 'Riêng' }), ['Riêng', 'Nhóm', 'Nhóm']);
    assert.deepEqual(bulk({}), ['', 'Nhóm', 'Nhóm']);
  }

  // "Tin cậy cao" dùng chữ đang gõ ở ô chung của nhóm, theo quy tắc "Duyệt cả N".
  {
    const run = (items, drafts) => OcrReview.reliableSignChanges(items, statusOf({}), new Set(), {}, drafts).map((c) => [c.index, c.change.translated]);
    const g = [sitem(0, 'G', ''), sitem(1, 'G', 'Có sẵn'), sitem(2, 'G', '')];
    assert.deepEqual(run(g, { G: ' Nháp ' }), [[0, 'Nháp'], [1, 'Nháp'], [2, 'Nháp']]); // có chữ: dùng chữ
    assert.deepEqual(run(g, { G: '  ' }), [[0, 'Có sẵn'], [1, 'Có sẵn'], [2, 'Có sẵn']]); // trống: bản chung sẵn có
    const blank = OcrReview.reliableSignChanges([sitem(0, 'H', ''), sitem(1, 'H', '')], statusOf({}), new Set(), {}, {}).map((c) => c.change);
    assert.equal(OcrReview.dedupeTranslateBatch(OcrReview.signsNeedingTranslation(blank).map((c) => c.original)).uniqueTexts.length, 1); // dịch AI 1 lần cho cả nhóm
    // Nhóm xung đột vẫn bị bỏ qua dù ô có chữ; chữ nháp không bị đụng.
    const drafts = { K: 'Nháp K', L: 'Nháp L' };
    assert.deepEqual(run([sitem(0, 'K', 'A'), sitem(1, 'K', 'B')], drafts), []);
    // Nhóm chỉ một phần đủ ngưỡng: cue đủ ngưỡng nhận chữ nháp, cue còn lại vẫn chờ; nháp còn nguyên.
    const part = [sitem(0, 'L', '', 0.9), sitem(1, 'L', '', 0.5), sitem(2, 'L', '', 0.95)];
    assert.deepEqual(run(part, drafts), [[0, 'Nháp L'], [2, 'Nháp L']]);
    assert.deepEqual(drafts, { K: 'Nháp K', L: 'Nháp L' });
    // Hoàn tác: cue về chờ duyệt, nháp vẫn còn.
    const staged = {};
    const out = OcrReview.reliableSignChanges(part, statusOf(staged), new Set(), {}, drafts);
    const entry = { keys: out.map((c) => c.key), prev: Object.fromEntries(out.map((c) => [c.key, null])) };
    for (const c of out) staged[c.key] = c.change;
    assert.deepEqual(part.map(statusOf(staged)), ['approved', 'pending', 'approved']);
    OcrReview.applyUndoEntry(staged, entry);
    assert.deepEqual(part.map(statusOf(staged)), ['pending', 'pending', 'pending']);
    assert.equal(drafts.L, 'Nháp L');
  }
}
console.log('YTCL-211 sign grouping: OK');
