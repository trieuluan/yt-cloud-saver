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
