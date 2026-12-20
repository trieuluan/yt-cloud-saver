const test = require('node:test');
const assert = require('node:assert/strict');
const CloudLibrary = require('./cloud-library.js');

test('mergeLibraryItems dedupes by videoId and handles empty title / null modifiedAt', () => {
  const items = [
    {
      videoId: 'abc12345',
      title: '',
      remotePath: 'gdrive:YouTube Saved/Build Rust [abc12345].mp4',
      size: 681574400,
      modifiedAt: null,
      hasSub: null,
    },
    {
      videoId: 'xyz98765',
      title: 'SQLite Internals',
      remotePath: null,
      size: null,
      modifiedAt: '2026-12-01T10:00:00Z',
      hasSub: false,
    },
  ];
  const merged = CloudLibrary.mergeLibraryItems(items, {
    translations: [
      {
        videoId: 'xyz98765',
        fileName: 'xyz98765.json',
        title: 'SQLite Internals',
        lineCount: 96,
        sizeBytes: 12800,
        mismatchCount: 2,
        duplicateCount: 0,
        noiseCount: 0,
      },
    ],
    localDownloads: { abc12345: '/Users/dev/Downloads/Build Rust [abc12345].mp4' },
  });

  assert.equal(merged.length, 2);
  assert.equal(merged[0].title, 'Build Rust');
  assert.equal(merged[0].localPath, '/Users/dev/Downloads/Build Rust [abc12345].mp4');
  assert.equal(merged[0].hasSub, null);
  assert.equal(merged[1].isDraft, true);
  assert.equal(merged[1].size, 12800);
});

test('computeBadges treats hasSub = null as neutral and splitBadges caps at 3 + overflow', () => {
  const neutral = CloudLibrary.computeBadges({
    remotePath: 'gdrive:v.mp4',
    localPath: null,
    hasSub: null,
    isDraft: false,
    isOldVersion: false,
  });
  assert.deepEqual(neutral.map((b) => b.label), ['Trên Drive']);

  const fiveBadges = CloudLibrary.computeBadges({
    remotePath: 'gdrive:v.mp4',
    localPath: '/tmp/v.mp4',
    hasSub: true,
    isDraft: true,
    isOldVersion: true,
  });
  assert.equal(fiveBadges.length, 5);
  const split = CloudLibrary.splitBadges(fiveBadges, 3);
  assert.equal(split.visible.length, 3);
  assert.equal(split.overflow.length, 2);
});

test('filterAndSort searches by title or videoId and sorts by newest/name/size', () => {
  const items = [
    { videoId: 'id1', title: 'Zebra', size: 100, modifiedAt: '2026-12-01T00:00:00Z' },
    { videoId: 'id2', title: 'Alpha', size: 500, modifiedAt: '2026-12-02T00:00:00Z' },
    { videoId: 'id3', title: 'Beta', size: null, modifiedAt: null },
  ];
  assert.deepEqual(
    CloudLibrary.filterAndSort(items, { sort: 'newest' }).map((i) => i.videoId),
    ['id2', 'id1', 'id3'],
  );
  assert.deepEqual(
    CloudLibrary.filterAndSort(items, { sort: 'name' }).map((i) => i.videoId),
    ['id2', 'id3', 'id1'],
  );
  assert.deepEqual(
    CloudLibrary.filterAndSort(items, { sort: 'size' }).map((i) => i.videoId),
    ['id2', 'id1', 'id3'],
  );
  assert.deepEqual(
    CloudLibrary.filterAndSort(items, { query: 'id3' }).map((i) => i.videoId),
    ['id3'],
  );
});

test('paginate, truncateMiddlePath, classifySyncError, syncStepText, computeSyncDiff', () => {
  const page = CloudLibrary.paginate(Array.from({ length: 42 }, (_, i) => i), 20);
  assert.equal(page.shown, 20);
  assert.equal(page.total, 42);
  assert.equal(page.remaining, 22);

  const short = CloudLibrary.truncateMiddlePath('~/Downloads/YT Cloud Saver/subfolder/rust-async-p2.mp4', 45);
  assert.ok(short.includes('…'));
  assert.ok(short.endsWith('rust-async-p2.mp4'));

  assert.equal(CloudLibrary.classifySyncError('HTTP 401 unauthorized').kind, 'auth');
  assert.equal(CloudLibrary.classifySyncError('rclone binary not found').kind, 'rclone');
  assert.equal(CloudLibrary.classifySyncError('dial tcp: connection refused').kind, 'network');

  assert.match(CloudLibrary.syncStepText(0, 2), /0\/2/);
  assert.match(CloudLibrary.syncStepText(1, 2), /1\/2/);
  assert.match(CloudLibrary.syncStepText(2, 2), /2\/2/);

  const diff = CloudLibrary.computeSyncDiff(['a', 'b'], ['b', 'c', 'd', 'e']);
  assert.equal(diff.added, 3);
  assert.equal(diff.removed, 1);
  assert.equal(diff.text, '+3 mới · 1 đã xoá trên Drive');
});

test('P2-P4: extractChannelFolder, formatDuration, libraryMeta merge, filter chips, and duration/recent sort', () => {
  assert.equal(
    CloudLibrary.extractChannelFolder('gdrive:YouTube Saved/Bilibili/Ep1 [abc].mp4', 'gdrive:YouTube Saved'),
    'Bilibili',
  );
  assert.equal(
    CloudLibrary.extractChannelFolder('gdrive:YouTube Saved/Direct [abc].mp4', 'gdrive:YouTube Saved'),
    null,
  );
  assert.equal(
    CloudLibrary.extractChannelFolder('gdrive:YouTube Saved/Direct [abc].mp4', ''),
    null,
  );
  assert.equal(
    CloudLibrary.extractChannelFolder('gdrive:/YouTube Saved/ChanB/Ep2 [def].mp4', 'gdrive:YouTube Saved'),
    'ChanB',
  );
  assert.equal(CloudLibrary.formatDuration(1452), '24:12');
  assert.equal(CloudLibrary.formatDuration(3665), '1:01:05');

  const merged = CloudLibrary.mergeLibraryItems(
    [
      { videoId: 'yt1', title: 'Ep 1', remotePath: 'gdrive:YT/ChanA/Ep1 [yt1].mp4', size: 100 },
    ],
    {
      remoteRoot: 'gdrive:YT',
      libraryMeta: {
        videos: {
          loc_1234567890: {
            origin: 'local',
            localSourcePath: '/tmp/movie.mkv',
            durationSec: 3200,
            customTitle: 'Local Movie',
            updatedAt: '2026-12-20T12:00:00Z',
          },
        },
        playback: {
          yt1: { positionSec: 200, durationSec: 1000, completed: false, lastWatchedAt: '2026-12-20T13:00:00Z' },
        },
        series: {},
      },
    },
  );
  assert.equal(merged.length, 2);
  assert.deepEqual(
    CloudLibrary.filterAndSort(merged, { filter: 'progress' }).map((i) => i.videoId),
    ['yt1'],
  );
  assert.deepEqual(
    CloudLibrary.filterAndSort(merged, { filter: 'imported' }).map((i) => i.videoId),
    ['loc_1234567890'],
  );
  assert.deepEqual(
    CloudLibrary.filterAndSort(merged, { sort: 'duration' }).map((i) => i.videoId),
    ['loc_1234567890', 'yt1'],
  );
});
