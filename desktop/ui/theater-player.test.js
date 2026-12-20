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
