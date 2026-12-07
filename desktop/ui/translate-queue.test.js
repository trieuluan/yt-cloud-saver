const assert = require('node:assert/strict');
const TranslateQueue = require('./translate-queue.js');

const job = (overrides = {}) => ({
  id: '1',
  kind: 'translate',
  title: 'A',
  url: 'https://youtube/watch?v=1',
  videoId: '1',
  status: 'downloading',
  progress: 33,
  stageText: 'Translating batch 2/5 (60%)',
  quality: 'Vietnamese',
  updatedAt: '2026-11-29T10:00:00Z',
  createdAt: '2026-11-29T09:00:00Z',
  ...overrides,
});

assert.equal(TranslateQueue.statusKey(job()), 'running');
assert.equal(TranslateQueue.statusKey(job({ status: 'queued' })), 'queued');
assert.equal(TranslateQueue.statusKey(job({ status: 'done' })), 'done');
assert.equal(TranslateQueue.statusKey(job({ status: 'error' })), 'error');
assert.equal(TranslateQueue.statusMeta(job({ status: 'error' })).label, 'Thất bại');

const newest = job({ id: 'new', updatedAt: '2026-11-29T12:00:00Z', title: 'B' });
const oldest = job({ id: 'old', updatedAt: '2026-11-29T08:00:00Z', title: 'C' });
assert.deepEqual(TranslateQueue.sortJobs([oldest, newest], 'newest').map((j) => j.id), ['new', 'old']);
assert.deepEqual(TranslateQueue.sortJobs([newest, oldest], 'oldest').map((j) => j.id), ['old', 'new']);
assert.deepEqual(TranslateQueue.sortJobs([newest, oldest], 'name-asc').map((j) => j.title), ['B', 'C']);
assert.deepEqual(TranslateQueue.sortJobs([newest, oldest], 'name-desc').map((j) => j.title), ['C', 'B']);

const statusJobs = [oldest, job({ id: 'q', status: 'queued', createdAt: '2026-11-29T08:30:00Z' }), newest];
const groups = TranslateQueue.groupByStatus(statusJobs);
assert.deepEqual(groups.map((g) => g.key), ['running', 'queued']);
assert.deepEqual(groups.find((g) => g.key === 'queued').items.map((j) => j.id), ['q']);

assert.equal(TranslateQueue.queuedCount([job(), job({ id: 'q', status: 'queued' })]), 1);
assert.equal(TranslateQueue.queuePosition(job({ id: 'q', status: 'queued' }), [job(), job({ id: 'q', status: 'queued' })]), 2);
// Global FIFO pool: cloud jobs also advance the position
assert.equal(
  TranslateQueue.queuePosition(
    job({ id: 'q2', status: 'queued', createdAt: '2026-11-29T10:00:00Z' }),
    [
      job({ id: 'r1', status: 'downloading' }),
      job({ id: 'r2', kind: 'cloud', status: 'uploading' }),
      job({ id: 'q1', status: 'queued', createdAt: '2026-11-29T09:30:00Z' }),
      job({ id: 'q2', status: 'queued', createdAt: '2026-11-29T10:00:00Z' }),
    ],
  ),
  4,
);

assert.equal(TranslateQueue.relativeTime('2026-11-29T09:59:55Z', Date.parse('2026-11-29T10:00:00Z')), 'vừa xong');
assert.equal(TranslateQueue.relativeTime('2026-11-29T09:57:00Z', Date.parse('2026-11-29T10:00:00Z')), '3 phút trước');
assert.equal(TranslateQueue.relativeTime('2026-11-29T05:00:00Z', Date.parse('2026-11-29T10:00:00Z')), '5 giờ trước');

assert.equal(TranslateQueue.targetLangCode('Vietnamese'), 'vi-VN');
assert.equal(TranslateQueue.targetLangCode('English'), 'en-US');
assert.deepEqual(TranslateQueue.langPair(job()), { source: 'auto', target: 'vi-VN' });
assert.equal(TranslateQueue.retryReason(job()), '');
for (const field of ['url', 'videoId', 'quality']) assert.ok(TranslateQueue.retryReason(job({ [field]: ' ' })));
assert.ok(TranslateQueue.retryReason(job(), [job({ id: 'other', status: 'queued' })]));
assert.equal(TranslateQueue.retryReason(job(), [job({ id: 'other', status: 'done' })]), '');
assert.deepEqual(TranslateQueue.parseStep('Translating batch 2/5 (60%)'), { step: 2, total: 5 });
assert.equal(TranslateQueue.parseStep('Starting translation...'), null);
assert.deepEqual(TranslateQueue.progressInfo(job({ progress: 0 })), { hasPct: false, pct: 0 });
assert.deepEqual(TranslateQueue.progressInfo(job({ progress: 33 })), { hasPct: true, pct: 33 });
assert.equal(TranslateQueue.sortLabel('name-asc'), 'Tên A–Z');
assert.equal(TranslateQueue.sortLabel('missing'), 'Mới nhất trước');

// U1: stageCode i18n + legacy fallback + done translate never keeps batch text
assert.equal(TranslateQueue.translateStageText(job({ kind: 'cloud', stageCode: 'uploading', stageText: 'Uploading...' })), 'Đang tải lên Drive…');
assert.equal(TranslateQueue.translateStageText(job({ kind: 'cloud', stageCode: 'saved', stageText: 'Saved to Drive' })), 'Đã lưu lên Drive');
assert.equal(TranslateQueue.translateStageText(job({ kind: 'cloud', stageCode: undefined, stageText: 'Downloading video...' })), 'Đang tải video…');
assert.equal(TranslateQueue.translateStageText(job({ kind: 'cloud', stageCode: undefined, stageText: 'Queued...' })), 'Đang chờ trong hàng đợi');
assert.equal(TranslateQueue.translateStageText(job({ kind: 'translate', status: 'downloading', stageCode: undefined, stageText: 'Translating batch 2/5 (60%)' })), 'Đang dịch đoạn 2/5 (60%)');
assert.equal(TranslateQueue.translateStageText(job({ kind: 'translate', status: 'done', stageCode: 'translate_done', stageText: 'Translating batch 5/5 (100%)' })), '');
assert.equal(TranslateQueue.translateStageText(job({ kind: 'translate', status: 'done', stageCode: undefined, stageText: 'Translating batch 2/5 (60%)' })), '');
assert.equal(TranslateQueue.translateStageText(job({ kind: 'translate', status: 'done', stageText: 'Translating batch 2/5 (60%)' }), { lineCount: 42 }), 'Đã dịch 42 dòng');
assert.equal(TranslateQueue.translateStageText(job({ kind: 'translate', status: 'done', stageText: 'Translating batch 2/5 (60%)', lineCount: 7 })), 'Đã dịch 7 dòng');

// U1 follow-up: terminal jobs never show stale live progress; live progress outranks stale stageCode
assert.equal(TranslateQueue.translateStageText(job({ kind: 'translate', status: 'error', stageText: 'Translating batch 2/5 (60%)' })), 'Thất bại');
assert.equal(TranslateQueue.translateStageText(job({ kind: 'cloud', status: 'cancelled', stageCode: 'uploading', stageText: 'Uploading...' })), 'Đã huỷ');
assert.equal(TranslateQueue.translateStageText(job({ kind: 'translate', status: 'downloading', stageCode: 'translate_start', stageText: 'Translating chunk 2/5 (40%)' })), 'Đang dịch đoạn 2/5 (40%)');
assert.equal(TranslateQueue.translateStageText(job({ kind: 'translate', status: 'downloading', stageCode: 'translate_start', stageText: 'Translating OCR segment 3/10 (30%)...' })), 'Đang dịch đoạn 3/10 (30%)');

// U1: filterCounts & tierJobs
const mixedJobs = [
  job({ id: 'c1', kind: 'cloud', status: 'downloading', updatedAt: '2026-11-29T12:00:00Z' }),
  job({ id: 'c2', kind: 'cloud', status: 'queued', updatedAt: '2026-11-29T11:00:00Z' }),
  job({ id: 'c3', kind: 'cloud', status: 'done', updatedAt: '2026-11-29T10:00:00Z' }),
  job({ id: 't1', kind: 'translate', videoId: 'v1', status: 'done', updatedAt: '2026-11-29T09:00:00Z' }),
  job({ id: 't2', kind: 'translate', videoId: 'v2', status: 'error', updatedAt: '2026-11-29T08:00:00Z' }),
];
const subs = [{ fileName: 'v1.json', videoId: 'v1', title: 'Sub 1' }];
assert.deepEqual(TranslateQueue.filterCounts(mixedJobs, subs, 42), {
  all: 5, // 3 cloud + 1 visible translate (t2) + 1 sub (v1 dedupes t1)
  cloud: 3,
  translate: 2,
  library: 42,
});
assert.deepEqual(
  TranslateQueue.filterCounts(
    [...mixedJobs, job({ id: 't_orphan', kind: 'translate', videoId: 'deleted_vid', status: 'done' })],
    subs,
    42,
  ),
  { all: 5, cloud: 3, translate: 2, library: 42 },
);

const mergingJob = job({ kind: 'cloud', status: 'downloading', phase: 'download', step: '1/2', phaseProgress: 100, stageCode: 'merging', stageText: '' });
assert.equal(TranslateQueue.cloudPhaseInfo(mergingJob).phase, 'merging');
assert.equal(TranslateQueue.cloudPhaseInfo({ ...mergingJob, step: '2/2' }).phase, 'merging');
assert.equal(TranslateQueue.cloudPhaseInfo({ ...mergingJob, stageCode: 'downloading', step: '2/2' }).phase, 'download');
assert.equal(TranslateQueue.translateStageText(mergingJob), 'Đang ghép video & âm thanh…');
assert.equal(TranslateQueue.cloudPhaseInfo({ ...mergingJob, status: 'uploading' }).phase, 'upload');

// Subtitle processing happens after download but before upload.
for (const stageCode of ['checking_sub_lang', 'embedding_subs']) {
  const cloudJob = job({ kind: 'cloud', status: 'downloading', phase: 'download', step: '1/2', phaseProgress: 100, stageCode, stageText: '' });
  assert.equal(TranslateQueue.cloudPhaseInfo(cloudJob).phase, 'subtitle');
  assert.match(TranslateQueue.translateStageText(cloudJob), /phụ đề/);
}

// U2: cloudPhaseInfo — 2-phase progress, 0% (no fake 8%), retry, errorPhase, cancelled, done
assert.deepEqual(
  TranslateQueue.cloudPhaseInfo(job({ kind: 'cloud', status: 'downloading', phase: 'download', step: '1/2', phaseProgress: 0, progress: 0 })),
  { phase: 'download', stepNum: 1, stepLabel: 'Bước 1/2', pct: 0, retrying: false, errorPhase: 'download' },
);
assert.deepEqual(
  TranslateQueue.cloudPhaseInfo(job({ kind: 'cloud', status: 'downloading', phase: 'download', step: '1/2', phaseProgress: 48, progress: 24 })),
  { phase: 'download', stepNum: 1, stepLabel: 'Bước 1/2', pct: 48, retrying: false, errorPhase: 'download' },
);
assert.deepEqual(
  TranslateQueue.cloudPhaseInfo(job({ kind: 'cloud', status: 'uploading', phase: 'upload', step: '2/2', phaseProgress: 82, progress: 91 })),
  { phase: 'upload', stepNum: 2, stepLabel: 'Bước 2/2', pct: 82, retrying: false, errorPhase: 'upload' },
);
assert.deepEqual(
  TranslateQueue.cloudPhaseInfo(job({ kind: 'cloud', status: 'uploading', phase: 'upload', step: '2/2', phaseProgress: 61, retrying: true })),
  { phase: 'upload', stepNum: 2, stepLabel: 'Bước 2/2', pct: 61, retrying: true, errorPhase: 'upload' },
);
assert.deepEqual(
  TranslateQueue.cloudPhaseInfo(job({ kind: 'cloud', status: 'error', errorPhase: 'download', phaseProgress: 22 })),
  { phase: 'download', stepNum: 1, stepLabel: 'Bước 1/2', pct: 22, retrying: false, errorPhase: 'download' },
);
assert.deepEqual(
  TranslateQueue.cloudPhaseInfo(job({ kind: 'cloud', status: 'error', errorPhase: 'upload', phaseProgress: 61 })),
  { phase: 'upload', stepNum: 2, stepLabel: 'Bước 2/2', pct: 61, retrying: false, errorPhase: 'upload' },
);
assert.deepEqual(
  TranslateQueue.cloudPhaseInfo(job({ kind: 'cloud', status: 'cancelled', phase: 'download', step: '1/2', phaseProgress: 35 })),
  { phase: 'download', stepNum: 1, stepLabel: 'Bước 1/2', pct: 35, retrying: false, errorPhase: 'download' },
);
assert.deepEqual(
  TranslateQueue.cloudPhaseInfo(job({ kind: 'cloud', status: 'done', phaseProgress: 100 })),
  { phase: 'download', stepNum: 1, stepLabel: 'Bước 1/2', pct: 100, retrying: false, errorPhase: 'download' },
);

const tiered = TranslateQueue.tierJobs(mixedJobs, 'newest');
assert.deepEqual(tiered.active.map((j) => j.id), ['c1']);
assert.deepEqual(tiered.queuedAndError.map((j) => j.id), ['c2', 't2']);
assert.deepEqual(tiered.done.map((j) => j.id), ['c3', 't1']);

// BUG-3: under default 'newest' sort, queued items in queuedAndError follow FIFO (createdAt asc)
const fifoJobs = [
  job({ id: 'q5', status: 'queued', createdAt: '2026-11-29T10:05:00Z', updatedAt: '2026-11-29T10:05:00Z' }),
  job({ id: 'q3', status: 'queued', createdAt: '2026-11-29T10:03:00Z', updatedAt: '2026-11-29T10:03:00Z' }),
  job({ id: 'e1', status: 'error', createdAt: '2026-11-29T10:00:00Z', updatedAt: '2026-11-29T10:02:00Z' }),
  job({ id: 'q4', status: 'queued', createdAt: '2026-11-29T10:04:00Z', updatedAt: '2026-11-29T10:04:00Z' }),
];
assert.deepEqual(
  TranslateQueue.tierJobs(fifoJobs, 'newest').queuedAndError.map((j) => j.id),
  ['q3', 'q4', 'q5', 'e1'],
);
assert.deepEqual(
  TranslateQueue.tierJobs(fifoJobs, 'oldest').queuedAndError.map((j) => j.id),
  ['e1', 'q3', 'q4', 'q5'],
);
