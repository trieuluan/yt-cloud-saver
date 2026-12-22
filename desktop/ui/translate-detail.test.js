const test = require('node:test');
const assert = require('node:assert/strict');
const TranslateDetail = require('./translate-detail.js');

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
  assert.equal(scrollEl.innerHTML.includes('Đang chờ dịch'), true);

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
