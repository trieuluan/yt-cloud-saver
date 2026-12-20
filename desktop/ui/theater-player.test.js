const test = require('node:test');
const assert = require('node:assert/strict');
const TheaterPlayer = require('./theater-player.js');

test('nextSubMode cycles bilingual -> translated -> original -> off -> bilingual', () => {
  let m = 'bilingual';
  m = TheaterPlayer.nextSubMode(m);
  assert.equal(m, 'translated');
  m = TheaterPlayer.nextSubMode(m);
  assert.equal(m, 'original');
  m = TheaterPlayer.nextSubMode(m);
  assert.equal(m, 'off');
  m = TheaterPlayer.nextSubMode(m);
  assert.equal(m, 'bilingual');
});

test('isWatchedProgress marks >= 92% as completed', () => {
  assert.equal(TheaterPlayer.isWatchedProgress(91, 100), false);
  assert.equal(TheaterPlayer.isWatchedProgress(92, 100), true);
  assert.equal(TheaterPlayer.isWatchedProgress(0, 0), false);
});

test('computeDubRate stays bounded within [0.7, 3.5]', () => {
  const shortCue = { startMs: 0, endMs: 500 };
  const longText = 'Một câu thoại rất dài để kiểm tra tốc độ đọc thuyết minh AI tự động khớp khung hình';
  const r = TheaterPlayer.computeDubRate(longText, shortCue, 1.0, 1.0);
  assert.ok(r >= 1.0 && r <= 3.5);
});

test('getNextSeriesEpisode returns next episode or null at end', () => {
  const series = {
    id: 's1',
    episodes: [
      { videoId: 'ep1', episodeNumber: 1 },
      { videoId: 'ep2', episodeNumber: 2 },
    ],
  };
  assert.equal(TheaterPlayer.getNextSeriesEpisode(series, 'ep1').videoId, 'ep2');
  assert.equal(TheaterPlayer.getNextSeriesEpisode(series, 'ep2'), null);
});

test('pickDefaultLibraryItem prioritizes most recent in-progress video', () => {
  const items = [
    { videoId: 'v1', title: 'Done', playback: { positionSec: 90, durationSec: 100, completed: true, lastWatchedAt: '2026-12-20T12:00:00Z' } },
    { videoId: 'v2', title: 'Older Progress', playback: { positionSec: 40, durationSec: 100, completed: false, lastWatchedAt: '2026-12-20T10:00:00Z' } },
    { videoId: 'v3', title: 'Recent Progress', playback: { positionSec: 25, durationSec: 100, completed: false, lastWatchedAt: '2026-12-20T13:00:00Z' } },
  ];
  assert.equal(TheaterPlayer.pickDefaultLibraryItem(items).videoId, 'v3');
  assert.equal(TheaterPlayer.pickDefaultLibraryItem([{ videoId: 'v0' }]).videoId, 'v0');
  assert.equal(TheaterPlayer.pickDefaultLibraryItem([]), null);
});

test('buildShuffledQueue keeps startVideoId first and preserves all unique items', () => {
  const ids = ['v1', 'v2', 'v3', 'v4', 'v2'];
  const q = TheaterPlayer.buildShuffledQueue(ids, 'v3', () => 0.25);
  assert.equal(q[0], 'v3');
  assert.equal(q.length, 4);
  assert.deepEqual(new Set(q), new Set(['v1', 'v2', 'v3', 'v4']));
  assert.equal(TheaterPlayer.getNextQueueVideoId(q, 'v3'), q[1]);
  assert.equal(TheaterPlayer.getNextQueueVideoId(q, q[3]), null);
});
