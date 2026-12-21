const test = require('node:test');
const assert = require('node:assert/strict');
const SeriesGrouping = require('./series-grouping.js');
const SeriesView = require('./series-view.js');

global.SeriesGrouping = SeriesGrouping;
global.CloudLibrary = {
  formatDuration: (sec) => (sec ? `${Math.floor(sec / 60)}:${String(sec % 60).padStart(2, '0')}` : ''),
  formatBytes: (b) => (b ? `${Math.round(b / 1048576)} MB` : ''),
};
global.TheaterPlayer = {
  formatTime: (sec) => `${Math.floor(sec / 60)}:${String(Math.floor(sec % 60)).padStart(2, '0')}`,
};

function createContainerMock() {
  const listeners = {};
  return {
    innerHTML: '',
    addEventListener(type, fn) {
      listeners[type] = fn;
    },
    async dispatch(type, evt) {
      if (listeners[type]) return listeners[type](evt);
    },
    querySelector() { return null; },
    querySelectorAll() { return []; },
  };
}

test('computePlaylistStats builds 4-up coverVideoIds and honors pinned coverVideoId', () => {
  const itemById = new Map([
    ['v1', { videoId: 'v1', durationSec: 100 }],
    ['v2', { videoId: 'v2', durationSec: 200 }],
    ['v3', { videoId: 'v3', durationSec: 300 }],
    ['v4', { videoId: 'v4', durationSec: 400 }],
    ['v5', { videoId: 'v5', durationSec: 500 }],
  ]);

  const mosaicStats = SeriesGrouping.computePlaylistStats({
    id: 'p1',
    episodes: [{ videoId: 'v1' }, { videoId: 'v2' }, { videoId: 'v3' }, { videoId: 'v4' }, { videoId: 'v5' }],
  }, itemById);
  assert.deepEqual(mosaicStats.coverVideoIds, ['v1', 'v2', 'v3', 'v4']);
  assert.equal(mosaicStats.coverVideoId, 'v1');

  const pinnedStats = SeriesGrouping.computePlaylistStats({
    id: 'p2',
    coverVideoId: 'v3',
    episodes: [{ videoId: 'v1' }, { videoId: 'v2' }, { videoId: 'v3' }, { videoId: 'v4' }],
  }, itemById);
  assert.deepEqual(pinnedStats.coverVideoIds, ['v3']);
  assert.equal(pinnedStats.coverVideoId, 'v3');
});

test('SeriesView renders 3-mode canvas, mosaic covers, and calls reorder_series_episodes on move/drop', async () => {
  const container = createContainerMock();
  const calls = [];
  const items = [
    { videoId: 'v1', title: 'Ep 1', channelFolder: 'Anime', durationSec: 120, size: 10485760 },
    { videoId: 'v2', title: 'Ep 2', channelFolder: 'Anime', durationSec: 150, size: 12582912 },
    { videoId: 'v3', title: 'Ep 3', channelFolder: 'Anime', durationSec: 180, size: 14680064 },
    { videoId: 'v4', title: 'Ep 4', channelFolder: 'Anime', durationSec: 210, size: 16777216 },
  ];
  const meta = {
    series: {
      pl1: {
        id: 'pl1',
        title: 'Anime Arc',
        channelFolder: 'Anime',
        autoNext: true,
        episodes: [{ videoId: 'v1' }, { videoId: 'v2' }, { videoId: 'v3' }, { videoId: 'v4' }],
      },
    },
    dismissedSuggestions: [],
  };

  const ctrl = SeriesView.createController({
    container,
    invokeCmd: async (cmd, args) => {
      calls.push([cmd, args]);
      if (cmd === 'reorder_series_episodes') {
        meta.series.pl1.episodes = args.episodeIds.map((id) => ({ videoId: id }));
      }
      return meta;
    },
  });

  ctrl.render(items, meta);
  assert.match(container.innerHTML, /pl-mode-seg/);
  assert.match(container.innerHTML, /pl-mosaic-grid m-4/);
  assert.doesNotMatch(container.innerHTML, /<aside class="pl-rail">/);

  // Switch to Channels mode
  await container.dispatch('click', {
    target: {
      closest: (sel) => (sel === '[data-pl-view-mode]' ? { getAttribute: () => 'channels' } : null),
    },
  });
  assert.match(container.innerHTML, /chan-strip/);
  assert.match(container.innerHTML, /chan-hero/);

  // Open Playlist Detail and move track 0 down
  ctrl.selectPlaylist('pl1');
  assert.match(container.innerHTML, /pl-detail-hero/);
  assert.match(container.innerHTML, /Lưu cục bộ · chưa đồng bộ/);
  assert.doesNotMatch(container.innerHTML, /Đã đồng bộ Cloud/);
  assert.match(container.innerHTML, /draggable="true"/);

  await container.dispatch('click', {
    target: {
      closest: (sel) => (sel === '[data-pl-move]' ? { getAttribute: (k) => (k === 'data-idx' ? '0' : 'down') } : null),
    },
  });
  const reorderCall = calls.find(([cmd]) => cmd === 'reorder_series_episodes');
  assert.ok(reorderCall);
  assert.deepEqual(reorderCall[1].episodeIds, ['v2', 'v1', 'v3', 'v4']);
});

test('playlist sync badge requires confirmed upload and clears on edits or failure', async () => {
  const container = createContainerMock();
  const meta = { series: { pl1: { id: 'pl1', title: 'Local', episodes: [] } }, dismissedSuggestions: [] };
  let fail = false;
  let currentMetaOverride = null;
  const ctrl = SeriesView.createController({
    container,
    invokeCmd: async (cmd) => {
      if (fail) throw new Error('upload failed');
      if (cmd === 'get_library_meta' && currentMetaOverride) return structuredClone(currentMetaOverride);
      return structuredClone(meta);
    },
  });
  const sync = () => container.dispatch('click', { target: { closest: (selector) => selector === '[data-pl-sync]' ? {} : null } });
  ctrl.render([], meta);
  ctrl.selectPlaylist('pl1');
  assert.match(container.innerHTML, /Lưu cục bộ · chưa đồng bộ/);
  await sync();
  assert.match(container.innerHTML, /Đã đồng bộ Cloud/);
  meta.series.pl1.title = 'Edited';
  ctrl.render([], meta, true);
  assert.match(container.innerHTML, /Lưu cục bộ · chưa đồng bộ/);
  await sync();
  assert.match(container.innerHTML, /Đã đồng bộ Cloud/);
  currentMetaOverride = structuredClone(meta);
  currentMetaOverride.series.pl1.title = 'Changed during upload';
  await sync();
  assert.match(container.innerHTML, /Lưu cục bộ · chưa đồng bộ/);
  currentMetaOverride = null;
  await sync();
  assert.match(container.innerHTML, /Đã đồng bộ Cloud/);
  fail = true;
  await sync();
  assert.match(container.innerHTML, /Lưu cục bộ · chưa đồng bộ/);
  assert.doesNotMatch(container.innerHTML, /Đã đồng bộ Cloud/);
});
