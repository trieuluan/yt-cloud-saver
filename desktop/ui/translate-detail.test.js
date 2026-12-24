const test = require('node:test');
const assert = require('node:assert/strict');
const TranslateDetail = require('./translate-detail.js');

test('OCR progress labels follow track and job state', () => {
  const makeEl = () => ({
    innerHTML: '', scrollTop: 0, clientHeight: 420,
    classList: { add() {}, remove() {}, contains() { return false; } },
    addEventListener() {}, querySelectorAll() { return []; }, querySelector() { return null; },
  });
  for (const [status, trackState, expected] of [
    ['downloading', 'running', 'OCR đang quét đoạn 2/3'],
    ['downloading', 'waiting', 'OCR xong 1/3 đoạn · đang chờ dịch'],
    ['done', 'done', 'Hoàn tất quét nguồn'],
    ['error', 'error', 'Lỗi quét nguồn'],
    ['cancelled', 'running', 'Đã dừng ở đoạn 2/3'],
  ]) {
    const headEl = makeEl();
    const ctrl = TranslateDetail.createController({ panelEl: makeEl(), headEl, tabsBarEl: makeEl(), toolbarEl: makeEl(), colHeadEl: makeEl(), scrollEl: makeEl(), jumpBtnEl: makeEl(), footEl: makeEl() });
    ctrl.openJob({ id: 'ocr-label', kind: 'translate', status, tracks: [{ id: 'ocr', state: trackState }] }, { focusClose: false });
    ctrl.applySnapshot({ meta: { jobId: 'ocr-label', rawCueCount: 1, completedChunks: 1, totalChunks: 3 }, cues: [{ idx: 1, startMs: 1, original: 'A', state: 'pending' }], signs: [] });
    assert.ok(headEl.innerHTML.includes(expected), `${status}/${trackState}`);
    ctrl.close({ restoreFocus: false });
  }
});

test('detail progress animates only active tracks', () => {
  const makeEl = () => ({ innerHTML: '', scrollTop: 0, clientHeight: 420, classList: { add() {}, remove() {} }, addEventListener() {}, querySelectorAll() { return []; }, querySelector() { return null; } });
  for (const [status, scan, translation, expected] of [
    ['downloading', 'running', 'running', 2], ['downloading', 'waiting', 'running', 1],
    ['downloading', 'running', 'waiting', 1], ['downloading', 'waiting', 'waiting', 0],
    ['cancelled', 'running', 'running', 0], ['error', 'running', 'running', 0], ['done', 'running', 'running', 0],
  ]) {
    const headEl = makeEl();
    const ctrl = TranslateDetail.createController({ panelEl: makeEl(), headEl, tabsBarEl: makeEl(), toolbarEl: makeEl(), colHeadEl: makeEl(), scrollEl: makeEl(), jumpBtnEl: makeEl(), footEl: makeEl() });
    ctrl.openJob({ id: 'activity', kind: 'translate', status, tracks: [{ id: 'ocr', state: scan }, { id: 'translate', state: translation }] }, { focusClose: false });
    assert.equal((headEl.innerHTML.match(/progress-running/g) || []).length, expected, `${status}/${scan}/${translation}`);
    ctrl.close({ restoreFocus: false });
  }
});

test('detail preparation and Whisper translation animate the active lane', () => {
  const makeEl = () => ({ innerHTML: '', scrollTop: 0, clientHeight: 420, classList: { add() {}, remove() {} }, addEventListener() {}, querySelectorAll() { return []; }, querySelector() { return null; } });
  const headEl = makeEl();
  const ctrl = TranslateDetail.createController({ panelEl: makeEl(), headEl, tabsBarEl: makeEl(), toolbarEl: makeEl(), colHeadEl: makeEl(), scrollEl: makeEl(), jumpBtnEl: makeEl(), footEl: makeEl() });
  ctrl.openJob({ id: 'prepare', kind: 'translate', status: 'downloading', phase: 'prepare', tracks: [] }, { focusClose: false });
  assert.match(headEl.innerHTML, /dp-lane-bar fill-ocr progress-running/);
  ctrl.close({ restoreFocus: false });
  ctrl.openJob({ id: 'whisper', kind: 'translate', status: 'downloading', tracks: [{ id: 'whisper', state: 'running' }] }, { focusClose: false });
  ctrl.applySnapshot({ meta: { jobId: 'whisper', translatingCueCount: 1 }, cues: [], signs: [] });
  assert.match(headEl.innerHTML, /dp-lane-bar fill-whisper"/);
  assert.match(headEl.innerHTML, /dp-lane-bar fill-translate progress-running/);
  ctrl.applySnapshot({ meta: { jobId: 'whisper', translatingCueCount: 0 }, cues: [], signs: [] });
  assert.match(headEl.innerHTML, /dp-lane-bar fill-whisper progress-running/);
  assert.doesNotMatch(headEl.innerHTML, /dp-lane-bar fill-translate progress-running/);
  ctrl.close({ restoreFocus: false });
});

test('provisional snapshots preserve rows and do not count as final', () => {
  const st = TranslateDetail.createState();
  st.open = true;
  st.activeJobId = 'job';
  TranslateDetail.applySnapshot(st, { rawCursor: 'r', bundleCursor: 'b', provisionalCursor: '1:0', provisional: [], meta: { jobId: 'job', translatedCueCount: 0 }, cues: [
    { idx: 1, startMs: 1, original: 'Hello', translated: '', state: 'pending', translating: true },
    { idx: 2, startMs: 2, original: 'Wait', translated: '', state: 'pending', translating: true },
  ], signs: [] });
  const oldCues = st.cues;
  const delta = { provisionalOnly: true, provisionalCursor: '1:1', provisional: [{ startMs: 1, original: 'Hello', translated: 'Xin chào' }] };
  assert.equal(TranslateDetail.applySnapshot(st, delta), true);
  assert.notEqual(st.cues, oldCues);
  const updatedCues = st.cues;
  assert.equal(TranslateDetail.applySnapshot(st, delta), false);
  assert.equal(st.cues, updatedCues);
  assert.equal(st.cues[0].provisional, 'Xin chào');
  assert.equal(st.cues[0].state, 'pending');
  assert.equal(st.meta.translatedCueCount, 0);
  assert.equal(TranslateDetail.computeFrontierTarget(st.cues).index, 0);
  assert.equal(st.cues.length, 2);
  st.cues[1].provisional = 'Đợi đã';
  assert.equal(TranslateDetail.computeFrontierTarget(st.cues).index, 1);
});

test('applySnapshot skips unchanged payloads and replaces snapshot when cursor changes', () => {
  const st = TranslateDetail.createState();
  st.open = true;
  st.activeJobId = 'job_1';
  st.autoScroll = false;

  const first = {
    unchanged: false,
    rawCursor: '100:200',
    bundleCursor: '100:300',
    meta: { jobId: 'job_1', translatedCueCount: 1, rawCueCount: 2 },
    cues: [
      { idx: 1, startMs: 1000, endMs: 2000, original: 'A', translated: 'A1', state: 'final' },
      { idx: 2, startMs: 3000, endMs: 4000, original: 'B', translated: '', state: 'pending' },
    ],
    signs: [{ startMs: 1500, endMs: 2500, original: 'S', translated: 'S1', kind: 'narrative', confidence: 0.9 }],
  };
  assert.equal(TranslateDetail.applySnapshot(st, first), true);
  assert.equal(st.cues.length, 2);
  assert.equal(st.signs.length, 1);
  assert.equal(st.newCueCount, 2);

  // Unchanged poll must be a no-op and preserve cues/signs/newCueCount.
  assert.equal(TranslateDetail.applySnapshot(st, {
    unchanged: true,
    rawCursor: '100:200',
    bundleCursor: '100:300',
    meta: { jobId: 'job_1' },
    cues: [],
    signs: [],
  }), false);
  assert.equal(st.cues.length, 2);
  assert.equal(st.newCueCount, 2);

  // Dedupe can shrink array length; full snapshot replacement handles it cleanly.
  const second = {
    unchanged: false,
    rawCursor: '105:180',
    bundleCursor: '105:290',
    meta: { jobId: 'job_1', translatedCueCount: 1, rawCueCount: 1 },
    cues: [
      { idx: 1, startMs: 1000, endMs: 4000, original: 'A B', translated: 'A1 B1', state: 'final' },
    ],
    signs: [],
  };
  assert.equal(TranslateDetail.applySnapshot(st, second), true);
  assert.equal(st.cues.length, 1);
  assert.equal(st.cues[0].endMs, 4000);
});

test('canOpenForJob allows translate jobs and cloud jobs in subtitle phase only', () => {
  assert.equal(TranslateDetail.canOpenForJob({ id: 't1', kind: 'translate', status: 'downloading' }), true);
  assert.equal(TranslateDetail.canOpenForJob({ id: 'c_sub', kind: 'cloud', phase: 'subtitle' }), true);
  assert.equal(TranslateDetail.canOpenForJob({ id: 'c_dl', kind: 'cloud', phase: 'download' }), false);
  assert.equal(TranslateDetail.canOpenForJob({ id: 'c_ul', kind: 'cloud', phase: 'upload' }), false);
});

test('virtual window & cueOffsetIndex bound DOM rows for 2500 cues and handle Esc + done transition', () => {
  const makeEl = (id = '') => ({
    id,
    innerHTML: '',
    scrollTop: 0,
    clientHeight: 420,
    classList: {
      set: new Set(),
      add(c) { this.set.add(c); },
      remove(c) { this.set.delete(c); },
      contains(c) { return this.set.has(c); },
    },
    listeners: {},
    addEventListener(ev, fn) { this.listeners[ev] = fn; },
    querySelectorAll() { return []; },
    querySelector() { return { focus() {} }; },
    firstElementChild: null,
    lastElementChild: null,
  });

  const panelEl = makeEl('translateDetailPanel');
  const scrimEl = makeEl('translateDetailScrim');
  const headEl = makeEl('dpHead');
  const tabsBarEl = makeEl('dpTabsBar');
  const toolbarEl = makeEl('dpToolbar');
  const colHeadEl = makeEl('dpColHead');
  const scrollEl = makeEl('dpScroll');
  const jumpBtnEl = makeEl('jumpLatestBtn');
  const footEl = makeEl('dpFoot');

  let restoredTarget = null;
  const ctrl = TranslateDetail.createController({
    panelEl,
    scrimEl,
    headEl,
    tabsBarEl,
    toolbarEl,
    colHeadEl,
    scrollEl,
    jumpBtnEl,
    footEl,
    onCloseFocusRestore: (jobId, triggerSelector) => {
      restoredTarget = { jobId, triggerSelector };
    },
  });

  const cues = Array.from({ length: 2500 }, (_, i) => ({
    idx: i + 1,
    startMs: i * 3000,
    endMs: i * 3000 + 2500,
    original: `Orig ${i + 1}`,
    translated: i < 1800 ? `Trans ${i + 1}` : '',
    state: i < 1800 ? 'final' : 'pending',
  }));

  ctrl.openJob({
    id: 'job_2500',
    kind: 'translate',
    videoId: 'v2500',
    quality: 'Vietnamese',
    status: 'downloading',
    title: 'Long Video',
    tracks: [{ id: 'ocr', state: 'running', processedMs: 5000000, totalMs: 7500000 }],
    phases: [{ id: 'prepare', status: 'done' }, { id: 'process', status: 'active' }],
  }, { triggerSelector: '[data-open-detail="job_2500"]', focusClose: false });

  ctrl.applySnapshot({
    unchanged: false,
    rawCursor: '1:1',
    bundleCursor: '1:2',
    meta: { jobId: 'job_2500', rawCueCount: 2500, translatedCueCount: 1800, failedCueCount: 0, totalDurationMs: 7500000, scannedMs: 6000000, completedChunks: 10, totalChunks: 12 },
    cues,
    signs: [],
  });

  // Verify bounded DOM row count in virtualized scroll container.
  const renderedRows = (scrollEl.innerHTML.match(/class="cue-row /g) || []).length;
  assert.ok(renderedRows > 0 && renderedRows <= 30, `expected bounded DOM rows (<=30), got ${renderedRows}`);
  assert.equal(headEl.innerHTML.includes('Đang dịch lô'), false);
  assert.equal(scrollEl.innerHTML.includes('Chờ tới lượt'), true);

  // Manual wheel pauses autoScroll and shows jump pill.
  scrollEl.listeners.wheel();
  assert.equal(ctrl.state.autoScroll, false);
  assert.equal(jumpBtnEl.classList.contains('hidden'), false);

  // Running -> done transition keeps panel open and wires Duyệt & Sửa (7).
  ctrl.syncFromDashboard(
    [{ id: 'job_2500', kind: 'translate', videoId: 'v2500', quality: 'Vietnamese', status: 'done', title: 'Long Video' }],
    [{ videoId: 'v2500', targetLang: 'Vietnamese', fileName: 'v2500_Vietnamese.json', mismatchCount: 5, duplicateCount: 2, noiseCount: 0 }],
  );
  assert.equal(ctrl.state.open, true);
  assert.equal(headEl.innerHTML.includes('Duyệt &amp; Sửa (7)'), true);
  assert.equal(headEl.innerHTML.includes('Xuất .srt'), false);

  // Close restores trigger focus metadata.
  ctrl.close({ restoreFocus: true });
  assert.equal(ctrl.state.open, false);
  assert.deepEqual(restoredTarget, { jobId: 'job_2500', triggerSelector: '[data-open-detail="job_2500"]' });
});

test('running -> done/error performs one post-terminal fetch (even with in-flight or IPC retry) and resumes on same-id retry', () => {
  const makeEl = (id = '') => ({
    id,
    innerHTML: '',
    scrollTop: 0,
    clientHeight: 420,
    classList: {
      set: new Set(),
      add(c) { this.set.add(c); },
      remove(c) { this.set.delete(c); },
      contains(c) { return this.set.has(c); },
    },
    listeners: {},
    addEventListener(ev, fn) { this.listeners[ev] = fn; },
    querySelectorAll() { return []; },
    querySelector() { return { focus() {} }; },
    firstElementChild: null,
    lastElementChild: null,
  });

  const ctrl = TranslateDetail.createController({
    panelEl: makeEl('translateDetailPanel'),
    scrimEl: makeEl('translateDetailScrim'),
    headEl: makeEl('dpHead'),
    tabsBarEl: makeEl('dpTabsBar'),
    toolbarEl: makeEl('dpToolbar'),
    colHeadEl: makeEl('dpColHead'),
    scrollEl: makeEl('dpScroll'),
    jumpBtnEl: makeEl('jumpLatestBtn'),
    footEl: makeEl('dpFoot'),
  });

  ctrl.openJob({
    id: 'job_poll',
    kind: 'translate',
    videoId: 'v_poll',
    quality: 'Vietnamese',
    status: 'downloading',
    title: 'Poll Test',
  }, { focusClose: false });

  // 1. Initial running poll populates rawCursor !== null.
  const t1 = ctrl.beginPoll();
  assert.ok(t1 && !t1.wasTerminal);
  ctrl.finishPoll(t1, {
    unchanged: false,
    rawCursor: '10:100',
    bundleCursor: '10:100',
    meta: { jobId: 'job_poll', rawCueCount: 100, translatedCueCount: 20 },
    cues: [{ idx: 1, startMs: 0, endMs: 1000, original: 'A', translated: '', state: 'pending' }],
    signs: [],
  }, true);
  assert.equal(ctrl.shouldPoll(), true);

  // 2. Running -> done: must still allow exactly 1 post-terminal fetch, then stop.
  ctrl.syncFromDashboard([{
    id: 'job_poll',
    kind: 'translate',
    videoId: 'v_poll',
    quality: 'Vietnamese',
    status: 'done',
    title: 'Poll Test',
  }], []);
  assert.equal(ctrl.shouldPoll(), true);
  const tDone = ctrl.beginPoll();
  assert.ok(tDone && tDone.wasTerminal);
  ctrl.finishPoll(tDone, {
    unchanged: false,
    rawCursor: '20:200',
    bundleCursor: '20:200',
    meta: { jobId: 'job_poll', rawCueCount: 100, translatedCueCount: 100 },
    cues: [{ idx: 1, startMs: 0, endMs: 1000, original: 'A', translated: 'A1', state: 'final' }],
    signs: [],
  }, true);
  assert.equal(ctrl.state.cues[0].translated, 'A1');
  assert.equal(ctrl.shouldPoll(), false);

  // 3. Same-id retry (done -> downloading) resumes polling; in-flight transition to error triggers followUp and retries on IPC error.
  ctrl.syncFromDashboard([{
    id: 'job_poll',
    kind: 'translate',
    videoId: 'v_poll',
    quality: 'Vietnamese',
    status: 'downloading',
    title: 'Poll Test',
  }], []);
  assert.equal(ctrl.shouldPoll(), true);

  const tInFlight = ctrl.beginPoll();
  assert.ok(tInFlight && !tInFlight.wasTerminal);
  // Status transitions to error while tInFlight is still running.
  ctrl.syncFromDashboard([{
    id: 'job_poll',
    kind: 'translate',
    videoId: 'v_poll',
    quality: 'Vietnamese',
    status: 'error',
    title: 'Poll Test',
  }], []);
  const resInFlight = ctrl.finishPoll(tInFlight, { unchanged: true, meta: { jobId: 'job_poll' }, cues: [], signs: [] }, true);
  assert.equal(resInFlight.followUp, true);
  assert.equal(ctrl.shouldPoll(), true);

  // Post-terminal IPC error keeps shouldPoll() true so next tick retries.
  const tErrFail = ctrl.beginPoll();
  assert.ok(tErrFail && tErrFail.wasTerminal);
  ctrl.finishPoll(tErrFail, null, false);
  assert.equal(ctrl.shouldPoll(), true);

  // Post-terminal retry succeeds -> stops polling.
  const tErrOk = ctrl.beginPoll();
  assert.ok(tErrOk && tErrOk.wasTerminal);
  ctrl.finishPoll(tErrOk, {
    unchanged: false,
    rawCursor: '20:200',
    bundleCursor: '25:250',
    meta: { jobId: 'job_poll', rawCueCount: 100, translatedCueCount: 80, failedCueCount: 20 },
    cues: [{ idx: 1, startMs: 0, endMs: 1000, original: 'A', translated: '', state: 'failed' }],
    signs: [],
  }, true);
  assert.equal(ctrl.shouldPoll(), false);
});

test('computeFrontierTarget prioritizes translating batch over old failed cues and scrolls to bottom when complete', () => {
  assert.deepEqual(
    TranslateDetail.computeFrontierTarget([
      { idx: 1, state: 'failed' },
      { idx: 2, state: 'final' },
      { idx: 3, state: 'pending', translating: true },
      { idx: 4, state: 'pending' },
    ]),
    { mode: 'translating', index: 1 },
  );
  assert.deepEqual(
    TranslateDetail.computeFrontierTarget([
      { idx: 1, state: 'failed' },
      { idx: 2, state: 'final' },
      { idx: 3, state: 'pending' },
    ]),
    { mode: 'pending', index: 1 },
  );
  assert.deepEqual(
    TranslateDetail.computeFrontierTarget([
      { idx: 1, state: 'final' },
      { idx: 2, state: 'final' },
      { idx: 3, state: 'passthrough' },
    ]),
    { mode: 'bottom', index: 2 },
  );
});

test('error jump button cycles failed cues separately, translating cues reveal cleanly, and 3000 cues stay virtualized', () => {
  const makeEl = (id = '') => ({
    id,
    innerHTML: '',
    scrollTop: 0,
    scrollHeight: 0,
    clientHeight: 420,
    classList: {
      set: new Set(),
      add(c) { this.set.add(c); },
      remove(c) { this.set.delete(c); },
      contains(c) { return this.set.has(c); },
    },
    listeners: {},
    addEventListener(ev, fn) { this.listeners[ev] = fn; },
    querySelectorAll() { return []; },
    querySelector() { return { focus() {} }; },
    firstElementChild: null,
    lastElementChild: null,
  });

  const panelEl = makeEl('translateDetailPanel');
  const scrimEl = makeEl('translateDetailScrim');
  const headEl = makeEl('dpHead');
  const tabsBarEl = makeEl('dpTabsBar');
  const toolbarEl = makeEl('dpToolbar');
  const colHeadEl = makeEl('dpColHead');
  const scrollEl = makeEl('dpScroll');
  const jumpBtnEl = makeEl('jumpLatestBtn');
  const footEl = makeEl('dpFoot');

  const ctrl = TranslateDetail.createController({
    panelEl,
    scrimEl,
    headEl,
    tabsBarEl,
    toolbarEl,
    colHeadEl,
    scrollEl,
    jumpBtnEl,
    footEl,
  });

  const cues = Array.from({ length: 3000 }, (_, i) => ({
    idx: i + 1,
    startMs: i * 2500,
    endMs: i * 2500 + 2000,
    original: `Orig ${i + 1}`,
    translated: i < 2990 && i !== 18 && i !== 20 ? `Dịch ${i + 1}` : '',
    state: i === 18 || i === 20 ? 'failed' : i < 2990 ? 'final' : 'pending',
    translating: i >= 2990 && i < 2993,
  }));

  ctrl.openJob({
    id: 'job_3k',
    kind: 'translate',
    videoId: 'v3k',
    quality: 'Vietnamese',
    status: 'downloading',
    title: '3k Video',
  }, { focusClose: false });

  // Initial snapshot must NOT mark already-done cues as just-translated.
  ctrl.applySnapshot({
    unchanged: false,
    rawCursor: '1:1',
    bundleCursor: '1:2@b1',
    meta: {
      jobId: 'job_3k',
      rawCueCount: 3000,
      translatedCueCount: 2988,
      translatingCueCount: 3,
      activeBatchStartIdx: 2991,
      activeBatchEndIdx: 2993,
      failedCueCount: 2,
    },
    cues,
    signs: [],
  });

  assert.equal(scrollEl.innerHTML.includes('is-just-translated'), false);
  assert.equal(scrollEl.innerHTML.includes('Đang dịch AI · Lô #2991–#2993'), true);
  let toolbarWrites = 0;
  let toolbarHtml = toolbarEl.innerHTML;
  Object.defineProperty(toolbarEl, 'innerHTML', { get: () => toolbarHtml, set: (value) => { toolbarWrites += 1; toolbarHtml = value; } });
  const delta = { provisionalOnly: true, provisionalCursor: '1:1', provisional: [{ startMs: cues[2990].startMs, original: cues[2990].original, translated: 'Bản tạm' }] };
  const previousCues = ctrl.state.cues;
  ctrl.applySnapshot(delta);
  assert.notEqual(ctrl.state.cues, previousCues);
  assert.equal(toolbarWrites, 0);
  assert.match(scrollEl.innerHTML, /animate-reveal/);
  ctrl.renderAll();
  assert.match(scrollEl.innerHTML, /animate-reveal/);
  const previousToken = ctrl.beginPoll();
  ctrl.openJob({ id: 'other', kind: 'translate', status: 'downloading' }, { focusClose: false });
  const nextToken = ctrl.beginPoll();
  ctrl.finishPoll(previousToken, null, false);
  assert.equal(ctrl.state.pollInFlight, true);
  ctrl.finishPoll(nextToken, null, false);
  ctrl.openJob({ id: 'job_3k', kind: 'translate', status: 'downloading', title: '3k Video' }, { focusClose: false });
  ctrl.applySnapshot({ rawCursor: '1:1', bundleCursor: '1:2@b1', meta: { jobId: 'job_3k', rawCueCount: 3000, translatedCueCount: 2988, translatingCueCount: 3, activeBatchStartIdx: 2991, activeBatchEndIdx: 2993, failedCueCount: 2 }, cues, signs: [] });
  assert.equal(toolbarEl.innerHTML.includes('2 lỗi · Tới #19'), true);
  const renderedRows = (scrollEl.innerHTML.match(/class="cue-row /g) || []).length;
  assert.ok(renderedRows > 0 && renderedRows <= 30, `expected bounded DOM rows (<=30), got ${renderedRows}`);

  // Clicking #dpJumpErrorBtn pauses autoScroll and cycles #19 -> #21.
  toolbarEl.listeners.click({ target: { closest: (sel) => (sel === '#dpJumpErrorBtn' ? {} : null) } });
  assert.equal(ctrl.state.autoScroll, false);
  assert.equal(ctrl.state.focusedErrorIdx, 19);
  assert.equal(toolbarEl.innerHTML.includes('2 lỗi · Tới #21'), true);
  assert.equal(jumpBtnEl.innerHTML.includes('Về cue đang dịch'), true);

  toolbarEl.listeners.click({ target: { closest: (sel) => (sel === '#dpJumpErrorBtn' ? {} : null) } });
  assert.equal(ctrl.state.focusedErrorIdx, 21);

  // Batch finishes -> #2991..#2993 transition to just-translated with reveal animation.
  const nextCues = cues.map((c) => (
    c.idx >= 2991 && c.idx <= 2993
      ? { ...c, translated: `Mới ${c.idx}`, state: 'final', translating: false }
      : c
  ));
  ctrl.applySnapshot({
    unchanged: false,
    rawCursor: '1:1',
    bundleCursor: '1:3',
    meta: {
      jobId: 'job_3k',
      rawCueCount: 3000,
      translatedCueCount: 2991,
      translatingCueCount: 0,
      failedCueCount: 2,
    },
    cues: nextCues,
    signs: [],
  });
  jumpBtnEl.listeners.click();
  assert.equal(ctrl.state.autoScroll, true);
  assert.equal(scrollEl.innerHTML.includes('Vừa dịch'), true);
  assert.equal(scrollEl.innerHTML.includes('animate-reveal'), true);
});

test('provisional animation survives repeated renders without restarting', () => {
  const { ctrl, scrollEl } = createProvisionalTestController();
  ctrl.applySnapshot({ provisionalOnly: true, provisionalCursor: '1:1', provisional: [{ startMs: 1, original: 'Hello', translated: 'Xin chào' }] });
  assert.match(scrollEl.innerHTML, /animate-reveal/);
  ctrl.renderAll();
  assert.match(scrollEl.innerHTML, /animate-reveal/);
});

test('provisional updates do not replace search toolbar', () => {
  const { ctrl, toolbarEl } = createProvisionalTestController();
  let writes = 0;
  let html = toolbarEl.innerHTML;
  Object.defineProperty(toolbarEl, 'innerHTML', { get: () => html, set: (value) => { writes += 1; html = value; } });
  ctrl.applySnapshot({ provisionalOnly: true, provisionalCursor: '1:1', provisional: [{ startMs: 1, original: 'Hello', translated: 'Xin chào' }] });
  assert.equal(writes, 0);
});

function createProvisionalTestController() {
  const makeEl = () => ({
    innerHTML: '', scrollTop: 0, clientHeight: 420,
    classList: { add() {}, remove() {}, contains() { return false; } },
    addEventListener() {}, querySelectorAll() { return []; }, querySelector() { return null; },
  });
  const panelEl = makeEl(), scrimEl = makeEl(), headEl = makeEl(), tabsBarEl = makeEl();
  const toolbarEl = makeEl(), colHeadEl = makeEl(), scrollEl = makeEl(), jumpBtnEl = makeEl(), footEl = makeEl();
  const ctrl = TranslateDetail.createController({ panelEl, scrimEl, headEl, tabsBarEl, toolbarEl, colHeadEl, scrollEl, jumpBtnEl, footEl });
  ctrl.openJob({ id: 'animation', kind: 'translate', status: 'downloading' }, { focusClose: false });
  ctrl.applySnapshot({ rawCursor: 'r', bundleCursor: 'b', meta: { jobId: 'animation', rawCueCount: 1, translatedCueCount: 0 }, cues: [{ idx: 1, startMs: 1, endMs: 2, original: 'Hello', translated: '', state: 'pending', translating: true }], signs: [] });
  return { ctrl, toolbarEl, scrollEl };
}

test('dashboard updates do not rebuild an unchanged cue table', () => {
  const makeEl = () => ({
    innerHTML: '', scrollTop: 0, clientHeight: 420,
    classList: { add() {}, remove() {} },
    addEventListener() {}, querySelectorAll() { return []; }, querySelector() { return null; },
  });
  const scrollEl = makeEl();
  const controller = TranslateDetail.createController({
    panelEl: makeEl(), headEl: makeEl(), tabsBarEl: makeEl(), toolbarEl: makeEl(),
    colHeadEl: makeEl(), scrollEl, jumpBtnEl: makeEl(), footEl: makeEl(),
  });
  const job = { id: 'stable', kind: 'translate', status: 'downloading' };
  controller.openJob(job, { focusClose: false });
  controller.applySnapshot({ cues: [{ idx: 1, startMs: 0, original: 'A', state: 'pending' }], signs: [] });
  scrollEl.innerHTML = 'unchanged DOM';
  controller.syncFromDashboard([job]);
  assert.equal(scrollEl.innerHTML, 'unchanged DOM');
});

test('manual virtual scroll anchors the visible cue across updates and removed cues', async () => {
  const makeEl = () => ({
    innerHTML: '', scrollTop: 0, clientHeight: 393,
    classList: { add() {}, remove() {} }, listeners: {},
    addEventListener(event, handler) { this.listeners[event] = handler; },
    querySelectorAll() { return []; }, querySelector() { return null; },
  });
  const scrollEl = makeEl();
  let html = '';
  let rows = [];
  scrollEl.firstElementChild = { style: {} };
  scrollEl.lastElementChild = { style: {} };
  Object.defineProperty(scrollEl, 'innerHTML', {
    get() { return html; },
    set(value) {
      html = value;
      const spacer = value.match(/^<div style="height:([\d.]+)px"/);
      scrollEl.firstElementChild.style.height = `${spacer ? spacer[1] : 0}px`;
      rows = [...value.matchAll(/<div class="cue-row [^"]*" data-cue-idx="(\d+)">([\s\S]*?)(?=<div class="cue-row |<div style="height:[\d.]+px"><\/div>$)/g)].map((match) => ({
        idx: Number(match[1]), offsetHeight: 68 + Number(match[1]) % 5 * 13 + (match[2].includes('LONG_TRANSLATION') ? 120 : 0) + (match[2].includes('just-tag') ? 20 : 0),
      }));
    },
  });
  scrollEl.querySelectorAll = (selector) => selector === '.cue-row' ? rows : [];
  const controller = TranslateDetail.createController({
    panelEl: makeEl(), headEl: makeEl(), tabsBarEl: makeEl(), toolbarEl: makeEl(),
    colHeadEl: makeEl(), scrollEl, jumpBtnEl: makeEl(), footEl: makeEl(),
  });
  const job = { id: 'anchor', kind: 'translate', status: 'downloading' };
  let cues = Array.from({ length: 1300 }, (_, index) => ({
    idx: index + 1, startMs: index * 3000, original: `Cue ${index + 1}`, state: 'pending',
  }));
  const snapshot = () => controller.applySnapshot({ meta: { jobId: 'anchor' }, cues, signs: [] });
  const visible = () => {
    let top = parseFloat(scrollEl.firstElementChild.style.height) - scrollEl.scrollTop;
    for (const row of rows) {
      if (top + row.offsetHeight > 0) return { idx: row.idx, offset: top };
      top += row.offsetHeight;
    }
    assert.fail('viewport has no rendered row');
  };
  const same = (before, after) => {
    assert.equal(after.idx, before.idx);
    assert.ok(Math.abs(after.offset - before.offset) <= 2, `${JSON.stringify({ before, after })}`);
  };
  controller.openJob(job, { focusClose: false });
  snapshot();
  scrollEl.listeners.wheel();
  scrollEl.scrollTop = 250;
  const beforeScroll = visible();
  scrollEl.listeners.scroll();
  same(beforeScroll, visible());
  scrollEl.scrollTop = 600 * 94 + 17;
  scrollEl.listeners.scroll();
  const before = visible();
  await new Promise((resolve) => setTimeout(resolve, 180));
  controller.syncFromDashboard([job]);
  same(before, visible());
  scrollEl.listeners.wheel();
  cues = cues.map((cue) => cue.idx >= before.idx - 3 && cue.idx <= before.idx + 1
    ? { ...cue, state: 'final', translated: 'LONG_TRANSLATION' } : cue);
  snapshot();
  same(before, visible());
  assert.doesNotMatch(scrollEl.innerHTML, /just-tag/);
  await new Promise((resolve) => setTimeout(resolve, 180));
  assert.match(scrollEl.innerHTML, /just-tag/);
  same(before, visible());
  await new Promise((resolve) => setTimeout(resolve, 1500));
  assert.doesNotMatch(scrollEl.innerHTML, /just-tag/);
  same(before, visible());
  cues = [...cues, { idx: 1301, startMs: 1300 * 3000, original: 'New', state: 'pending' }];
  snapshot();
  same(before, visible());
  cues = cues.filter((cue) => cue.idx !== before.idx);
  snapshot();
  const nearest = visible();
  assert.equal(nearest.idx, before.idx - 1);
  assert.ok(Math.abs(nearest.offset - before.offset) <= 2);
  controller.close({ restoreFocus: false });
});

test('frontier render clears skipDeltaOnce even without height changes', () => {
  const makeEl = () => ({
    innerHTML: '', scrollTop: 0, clientHeight: 393,
    classList: { add() {}, remove() {} }, listeners: {},
    addEventListener(event, handler) { this.listeners[event] = handler; },
    querySelectorAll() { return []; }, querySelector() { return null; },
  });
  const scrollEl = makeEl();
  let rows = [];
  scrollEl.firstElementChild = { style: {} };
  scrollEl.lastElementChild = { style: {} };
  Object.defineProperty(scrollEl, 'innerHTML', {
    set(value) {
      scrollEl.firstElementChild.style.height = `${value.match(/^<div style="height:([\d.]+)px"/)?.[1] || 0}px`;
      rows = [...value.matchAll(/data-cue-idx="(\d+)"/g)].map((match) => ({
        idx: Number(match[1]), offsetHeight: Number(match[1]) <= 11 ? 66 : 120,
      }));
    },
  });
  scrollEl.querySelectorAll = () => rows;
  const controller = TranslateDetail.createController({
    panelEl: makeEl(), headEl: makeEl(), tabsBarEl: makeEl(), toolbarEl: makeEl(),
    colHeadEl: makeEl(), scrollEl, jumpBtnEl: makeEl(), footEl: makeEl(),
  });
  controller.openJob({ id: 'skip', kind: 'translate', status: 'downloading' }, { focusClose: false });
  controller.applySnapshot({ meta: { jobId: 'skip' }, signs: [], cues: Array.from({ length: 100 }, (_, index) => ({ idx: index + 1, startMs: index * 1000, original: String(index), state: 'pending' })) });
  scrollEl.listeners.wheel();
  scrollEl.scrollTop = 800;
  scrollEl.listeners.scroll();
  let offset = parseFloat(scrollEl.firstElementChild.style.height) - scrollEl.scrollTop;
  const row = rows.find((item) => {
    if (offset + item.offsetHeight > 0) return true;
    offset += item.offsetHeight;
    return false;
  });
  assert.equal(row?.idx, 13);
  assert.equal(offset, -8);
  controller.close({ restoreFocus: false });
});

for (const autoScroll of [true, false]) {
  for (const action of ['tab', 'search']) {
    test(`${action} reset follows frontier only when auto-scroll is ${autoScroll ? 'enabled' : 'disabled'}`, () => {
      const makeEl = () => ({
        innerHTML: '', scrollTop: 0, clientHeight: 420,
        classList: { add() {}, remove() {} }, listeners: {},
        addEventListener(event, handler) { this.listeners[event] = handler; },
        querySelectorAll() { return []; }, querySelector() { return null; },
      });
      const tabsBarEl = makeEl();
      const toolbarEl = makeEl();
      const scrollEl = makeEl();
      const controller = TranslateDetail.createController({
        panelEl: makeEl(), headEl: makeEl(), tabsBarEl, toolbarEl,
        colHeadEl: makeEl(), scrollEl, jumpBtnEl: makeEl(), footEl: makeEl(),
      });
      controller.openJob({ id: 'tab-search', kind: 'translate', status: 'downloading' }, { focusClose: false });
      controller.applySnapshot({
        meta: { jobId: 'tab-search' },
        cues: Array.from({ length: 100 }, (_, index) => ({
          idx: index + 1, startMs: index * 1000, original: `Cue ${index + 1}`,
          state: 'pending', translating: index === 80,
        })),
        signs: [{ startMs: 0, original: 'Sign', kind: 'narrative' }],
      });
      controller.state.autoScroll = autoScroll;
      const tab = (name) => tabsBarEl.listeners.click({
        target: { closest: () => ({ getAttribute: () => name }) },
      });
      const search = (value) => toolbarEl.listeners.input({ target: { id: 'dpSearchInput', value } });
      const expectPosition = () => {
        if (autoScroll) {
          assert.equal(scrollEl.scrollTop, 79 * 66);
          assert.match(scrollEl.innerHTML, /data-cue-idx="81"/);
        } else assert.equal(scrollEl.scrollTop, 0);
      };
      if (action === 'tab') {
        tab('signs');
        assert.equal(scrollEl.scrollTop, 0);
        tab('cues');
      } else {
        search('#10');
        assert.equal(scrollEl.scrollTop, 0);
        search('');
      }
      expectPosition();
      if (autoScroll) {
        scrollEl.getBoundingClientRect = () => ({ top: 0, bottom: 420 });
        scrollEl.querySelector = () => ({ getBoundingClientRect: () => ({ top: 800, bottom: 850 }) });
        if (action === 'tab') {
          tab('signs');
          tab('cues');
        } else {
          search('#10');
          search('');
        }
        assert.equal(scrollEl.scrollTop, 79 * 66 + 800);
      }
      controller.close({ restoreFocus: false });
    });
  }
}

test('provisional updates preserve the manual scroll anchor', () => {
  const makeEl = () => ({
    innerHTML: '', scrollTop: 0, clientHeight: 393,
    classList: { add() {}, remove() {} }, listeners: {},
    addEventListener(event, handler) { this.listeners[event] = handler; },
    querySelectorAll() { return []; }, querySelector() { return null; },
  });
  const scrollEl = makeEl();
  let html = '', rows = [];
  scrollEl.firstElementChild = { style: {} };
  scrollEl.lastElementChild = { style: {} };
  Object.defineProperty(scrollEl, 'innerHTML', {
    get() { return html; },
    set(value) {
      html = value;
      scrollEl.firstElementChild.style.height = `${value.match(/^<div style="height:([\d.]+)px"/)?.[1] || 0}px`;
      rows = [...value.matchAll(/<div class="cue-row [^"]*" data-cue-idx="(\d+)">([\s\S]*?)(?=<div class="cue-row |<div style="height:[\d.]+px"><\/div>$)/g)].map((match) => ({
        idx: Number(match[1]), offsetHeight: match[2].includes('provisional-tag') ? 120 : 70,
      }));
    },
  });
  scrollEl.querySelectorAll = (selector) => selector === '.cue-row' ? rows : [];
  const controller = TranslateDetail.createController({ panelEl: makeEl(), headEl: makeEl(), tabsBarEl: makeEl(), toolbarEl: makeEl(), colHeadEl: makeEl(), scrollEl, jumpBtnEl: makeEl(), footEl: makeEl() });
  const cues = Array.from({ length: 100 }, (_, index) => ({ idx: index + 1, startMs: index * 3000, original: `Cue ${index + 1}`, state: 'pending', translating: true }));
  controller.openJob({ id: 'provisional-anchor', kind: 'translate', status: 'downloading' }, { focusClose: false });
  controller.applySnapshot({ meta: { jobId: 'provisional-anchor' }, cues, signs: [] });
  controller.state.autoScroll = false;
  scrollEl.scrollTop = 1400;
  scrollEl.listeners.scroll();
  const visible = () => {
    let top = parseFloat(scrollEl.firstElementChild.style.height) - scrollEl.scrollTop;
    for (const row of rows) {
      if (top + row.offsetHeight > 0) return { idx: row.idx, offset: top };
      top += row.offsetHeight;
    }
    assert.fail('viewport has no rendered row');
  };
  const before = visible();
  const selected = cues.slice(before.idx - 1, before.idx + 3);
  controller.applySnapshot({ provisionalOnly: true, provisionalCursor: '1:1', provisional: selected.slice(0, 1).map((cue) => ({ ...cue, translated: 'Bản tạm' })) });
  controller.applySnapshot({ provisionalOnly: true, provisionalCursor: '1:4', provisional: selected.map((cue) => ({ ...cue, translated: 'Bản tạm' })) });
  const after = visible();
  assert.equal(after.idx, before.idx);
  assert.ok(Math.abs(after.offset - before.offset) <= 2, JSON.stringify({ before, after }));
  assert.equal((html.match(/provisional-tag/g) || []).length, 4);
  controller.close({ restoreFocus: false });
});
