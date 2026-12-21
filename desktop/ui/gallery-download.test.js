const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const source = fs.readFileSync(require.resolve('./app.js'), 'utf8');
const slice = (start, end) => source.slice(source.indexOf(start), source.indexOf(end));

function fixture(invoke) {
  const calls = [];
  const c = {
    invoke, calls, activeCloudDownloads: new Map(), cloudDownloadErrors: new Map(),
    cloudDownloadConflicts: new Map(), cloudDownloadOutcomes: new Map(), latestLocalDownloads: {},
    latestDownloadDir: '/fixture', activityFilter: 'all', currentMainTab: 'gallery',
    renderMediaWorkspaces: () => calls.push('gallery'), renderCloudLibraryListOnly: () => calls.push('library'),
    showToast: (s) => calls.push(s), window: { confirm: () => true },
    jobsList: { querySelectorAll: () => [] }, loadState: async () => calls.push('load'),
  };
  vm.createContext(c);
  vm.runInContext(slice('function renderCloudDownloadState()', '\nfunction computeSubBadges('), c);
  return c;
}

test('download invoke updates gallery for progress, success, errors and conflicts', async () => {
  let resolve;
  const c = fixture(() => new Promise((r) => { resolve = r; }));
  const pending = c.startCloudDownload('id');
  assert.equal(c.activeCloudDownloads.get('id').percent, 0);
  assert.equal(c.calls[0], 'gallery');
  resolve({ path: '/fixture/video.mp4' });
  await pending;
  assert.equal(c.latestLocalDownloads.id, '/fixture/video.mp4');
  assert.equal(c.calls.at(-1), 'gallery');
  c.invoke = async () => { throw { code: 'other', message: 'échec' }; };
  await c.startCloudDownload('id');
  assert.equal(c.cloudDownloadErrors.get('id').message, 'échec');
  c.invoke = async () => ({ skipped: true, path: '/fixture/video.mp4' });
  await c.startCloudDownload('id');
  assert.equal(c.cloudDownloadConflicts.get('id').path, '/fixture/video.mp4');
  await c.resolveCloudConflict('id', 'skip');
  assert.equal(c.cloudDownloadConflicts.has('id'), false);
});

test('retranslation uses confirmation and existing command', async () => {
  const invocations = [];
  const c = fixture(async (...args) => invocations.push(args));
  c.window.confirm = () => false;
  await c.retranslateSubtitle('sub.json');
  assert.equal(invocations.length, 0);
  c.window.confirm = () => true;
  await c.retranslateSubtitle('sub.json');
  assert.equal(invocations[0][0], 'retranslate_subtitle_cache');
  assert.equal(invocations[0][1].fileName, 'sub.json');
  assert.ok(c.calls.includes('load'));
});

test('rerun menu labels explain each action', () => {
  const menu = slice('function renderSubMoreMenu(', '\nfunction renderSubLibraryCard(');
  assert.match(menu, /Chỉ dịch lại/);
  assert.match(menu, /Giữ chữ gốc, chỉ dịch lại; không quét hình hay nghe audio/);
  assert.match(menu, /Đọc lại chữ trên hình/);
  assert.match(menu, /Nghe lại audio/);
});
