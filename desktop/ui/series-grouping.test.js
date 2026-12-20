const test = require('node:test');
const assert = require('node:assert/strict');
const SeriesGrouping = require('./series-grouping.js');

test('extractEpisodePattern parses Vietnamese, English, SxxExx, and CJK episode patterns', () => {
  const vn = SeriesGrouping.extractEpisodePattern('Phàm Nhân Tu Tiên — Tập 104: Hư Thiên Điện (4K Hardsub)');
  assert.equal(vn.baseStem, 'Phàm Nhân Tu Tiên');
  assert.equal(vn.episodeNumber, 104);

  const ep = SeriesGrouping.extractEpisodePattern('Tam Thể - EP.08 Kế Hoạch Diện Bích.mkv');
  assert.equal(ep.baseStem, 'Tam Thể');
  assert.equal(ep.episodeNumber, 8);

  const sx = SeriesGrouping.extractEpisodePattern('Severance S02E05 Trojan Horse');
  assert.equal(sx.baseStem, 'Severance');
  assert.equal(sx.seasonNumber, 2);
  assert.equal(sx.episodeNumber, 5);

  const cjk = SeriesGrouping.extractEpisodePattern('凡人修仙传 第104集 虚天殿');
  assert.equal(cjk.baseStem, '凡人修仙传');
  assert.equal(cjk.episodeNumber, 104);

  const part = SeriesGrouping.extractEpisodePattern('Rust Async Internals - Part 3');
  assert.equal(part.baseStem, 'Rust Async Internals');
  assert.equal(part.episodeNumber, 3);

  const ratio = SeriesGrouping.extractEpisodePattern('Tiên Nghịch (2/5) Hoá Thần');
  assert.equal(ratio.baseStem, 'Tiên Nghịch');
  assert.equal(ratio.episodeNumber, 2);
});

test('suggestSeriesGroups groups ungrouped multi-episode videos and skips dismissed/assigned', () => {
  const items = [
    { videoId: 'v1', title: 'Tiên Nghịch — Tập 60: Hoá Thần', channelFolder: 'Tencent' },
    { videoId: 'v2', title: 'Tiên Nghịch — Tập 59: Kết Anh', channelFolder: 'Tencent' },
    { videoId: 'v3', title: 'Standalone Rust Talk', channelFolder: 'Jon' },
    { videoId: 'v4', title: 'Kiếm Lai — Tập 18', channelFolder: 'Tencent' },
    { videoId: 'v5', title: 'Kiếm Lai — Tập 17', channelFolder: 'Tencent' },
  ];
  const existing = {
    s1: { id: 's1', deleted: false, episodes: [{ videoId: 'v4' }, { videoId: 'v5' }] },
  };
  const suggestions = SeriesGrouping.suggestSeriesGroups(items, existing, []);
  assert.equal(suggestions.length, 1);
  assert.equal(suggestions[0].title, 'Tiên Nghịch');
  assert.deepEqual(
    suggestions[0].items.map((i) => i.episodeNumber),
    [59, 60],
  );

  const dismissed = SeriesGrouping.suggestSeriesGroups(items, existing, [suggestions[0].signature]);
  assert.equal(dismissed.length, 0);
});

test('playlistsForVideo, playlistsForChannel, computePlaylistStats, and suggestPlaylistTitle', () => {
  const items = [
    { videoId: 'v1', title: 'Tiên Nghịch — FULL P1: Kết Đan', channelFolder: 'Bilibili', durationSec: 120, playback: { completed: true } },
    { videoId: 'v2', title: 'Tiên Nghịch — FULL P2: Hoá Thần', channelFolder: 'Bilibili', durationSec: 180, playback: { completed: false } },
    { videoId: 'v3', title: 'Rust Async Internals', channelFolder: 'Fireship', durationSec: 200, playback: { completed: false } },
  ];
  const itemById = new Map(items.map((i) => [i.videoId, i]));
  const pls = [
    { id: 'p1', title: 'Bilibili Mix', channelFolder: 'Bilibili', episodes: [{ videoId: 'v1' }, { videoId: 'v2' }] },
    { id: 'p2', title: 'Weekend Watch', channelFolder: null, episodes: [{ videoId: 'v2' }, { videoId: 'v3' }] },
  ];

  // 1 video can belong to multiple playlists
  assert.deepEqual(SeriesGrouping.playlistsForVideo(pls, 'v2').map((p) => p.id), ['p1', 'p2']);

  // Channel sees both channel-scoped and cross-channel playlists containing its videos
  const chPls = SeriesGrouping.playlistsForChannel(pls, 'Bilibili', itemById);
  assert.equal(chPls.length, 2);
  assert.equal(chPls[1].isMultiChannel, true);

  const stats = SeriesGrouping.computePlaylistStats(pls[0], itemById);
  assert.equal(stats.videoCount, 2);
  assert.equal(stats.totalDurationSec, 300);
  assert.equal(stats.watchedCount, 1);
  assert.equal(stats.coverVideoId, 'v1');

  assert.equal(SeriesGrouping.suggestPlaylistTitle([items[0], items[1]], 'Bilibili'), 'Tiên Nghịch');
  assert.equal(SeriesGrouping.suggestPlaylistTitle([items[0], items[2]], 'Bilibili'), 'Bilibili — Playlist');
});
