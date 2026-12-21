const { test } = require('node:test');
const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const { join } = require('node:path');
const { createController, popoverPosition } = require('./gallery-view');

test('playlist popover clamps horizontally and flips above bottom triggers', () => {
  const bounds = { width: 282, height: 200 };
  assert.deepEqual(popoverPosition({ right: 80, top: 50, bottom: 75 }, bounds, 1000, 760), { left: 12, top: 81 });
  assert.deepEqual(popoverPosition({ right: 1100, top: 50, bottom: 75 }, bounds, 1000, 760), { left: 706, top: 81 });
  assert.deepEqual(popoverPosition({ right: 500, top: 700, bottom: 725 }, bounds, 1000, 760), { left: 218, top: 494 });
  assert.deepEqual(popoverPosition({ right: 500, top: 100, bottom: 125 }, bounds, 1000, 250), { left: 218, top: 12 });
});

// Minimal DOM for exercising the public renderer and delegated click handler in Node.
function gallery(item, state = {}, callbacks = {}) {
  const slots = Object.fromEntries(['galHeroSlot', 'galChipsSlot', 'galGridSlot', 'galSelectionBarSlot'].map((id) => [id, { innerHTML: '' }]));
  const grid = { children: [], insertBefore(el) { this.children.push(el); } };
  slots.galGridSlot.querySelector = (selector) => selector === '.video-grid' ? grid : null;
  const handlers = {};
  const container = {
    innerHTML: '',
    querySelector: (selector) => slots[selector.slice(1)] || null,
    addEventListener: (type, handler) => { handlers[type] = handler; },
  };
  const old = { document: global.document, window: global.window, CloudLibrary: global.CloudLibrary };
  global.window = { addEventListener() {} };
  global.document = {
    addEventListener() {},
    createElement: () => ({
      dataset: {}, attributes: {}, innerHTML: '',
      setAttribute(name, value) { this.attributes[name] = value; },
      getAttribute(name) { return this.attributes[name]; },
      querySelector() { return null; },
    }),
  };
  global.CloudLibrary = { SORTS: [], filterAndSort: (items) => items, formatDuration: () => '', formatBytes: () => '' };
  try {
    const controller = createController({ container, getDownloadState: () => state, ...callbacks });
    controller.render([item]);
    return {
      html: grid.children[0].innerHTML,
      click: (attributes) => handlers.click({
        stopPropagation() {},
        target: {
          closest(selector) { return selector.startsWith('[') && Object.hasOwn(attributes, selector.slice(1, -1)) ? this : null; },
          getAttribute(name) { return attributes[name]; },
        },
      }),
    };
  } finally {
    Object.assign(global, old);
  }
}

const remote = { videoId: 'video-1', title: 'Video', remotePath: '/cloud/video.mp4' };

test('remote card renders enabled save action by default', async () => {
  const calls = [];
  const card = gallery(remote, {}, { onDownloadVideo: (id) => calls.push(id) });
  assert.match(card.html, /data-gal-dl="video-1">↓ Lưu<\/button>/);
  assert.doesNotMatch(card.html, /gal-download-status/);
  await card.click({ 'data-gal-dl': 'video-1' });
  assert.deepEqual(calls, ['video-1']);
});

test('download progress disables save and displays clamped percentage', () => {
  for (const [percent, expected] of [[42.6, 43], [-2, 0], [120, 100]]) {
    const { html } = gallery(remote, { progress: { percent } });
    assert.match(html, /data-gal-dl="video-1" disabled/);
    assert.match(html, new RegExp(`role="status">Đang tải ${expected}%<progress max="100" value="${expected}"`));
  }
});

test('download error escapes message and enables retry', async () => {
  const calls = [];
  const card = gallery(remote, { error: { message: '<lỗi>' } }, { onDownloadVideo: (id) => calls.push(id) });
  assert.match(card.html, /role="alert">&lt;lỗi&gt;/);
  assert.match(card.html, /data-gal-dl="video-1">↻ Thử lại<\/button>/);
  await card.click({ 'data-gal-dl': 'video-1' });
  assert.deepEqual(calls, ['video-1']);
});

test('conflict disables save and exposes all resolution choices', async () => {
  const calls = [];
  const card = gallery(remote, { conflict: {} }, { onResolveConflict: (...args) => calls.push(args) });
  assert.match(card.html, /data-gal-dl="video-1" disabled/);
  assert.match(card.html, /role="alert">Đã có tệp cùng tên/);
  for (const [choice, label] of [['overwrite', 'Ghi đè'], ['keep_both', 'Giữ cả hai'], ['skip', 'Bỏ qua']]) {
    assert.match(card.html, new RegExp(`data-gal-resolve="${choice}" data-gal-vid="video-1">${label}</button>`));
    await card.click({ 'data-gal-resolve': choice, 'data-gal-vid': 'video-1' });
  }
  assert.deepEqual(calls, [['video-1', 'overwrite'], ['video-1', 'keep_both'], ['video-1', 'skip']]);
});

test('completed local download offers Finder instead of save', async () => {
  const calls = [];
  const card = gallery({ ...remote, localPath: '/tmp/video.mp4' }, { outcome: { justCompleted: true } }, { onRevealLocal: (path) => calls.push(path) });
  assert.match(card.html, /role="status">Đã tải về máy/);
  assert.match(card.html, /data-gal-reveal="\/tmp\/video.mp4">Finder/);
  assert.doesNotMatch(card.html, /data-gal-dl=/);
  await card.click({ 'data-gal-reveal': '/tmp/video.mp4' });
  assert.deepEqual(calls, ['/tmp/video.mp4']);
});

test('subtitle and no-subtitle cards retain save action', () => {
  const callbacks = { onRetranslate() {} };
  const withSub = gallery({ ...remote, hasSub: true, subCache: { fileName: 'sub.srt' } }, {}, callbacks).html;
  const withoutSub = gallery({ ...remote, hasSub: false }, {}, callbacks).html;
  assert.match(withSub, /class="m-badge vietsub">Vietsub/);
  assert.match(withSub, /data-gal-retranslate="sub.srt">↻ Chỉ dịch lại<\/button>/);
  assert.match(withoutSub, /class="m-badge nosub">Chưa có sub/);
  assert.doesNotMatch(withoutSub, /data-gal-retranslate/);
  for (const html of [withSub, withoutSub]) assert.match(html, /data-gal-dl="video-1">↓ Lưu/);
});

test('card action layout defines at most three grid columns', () => {
  const html = gallery({ ...remote, subCache: { fileName: 'sub.srt' }, pendingCount: 1 }, {}, { onRetranslate() {} }).html;
  const foot = html.match(/<div class="card-foot">([\s\S]*?)<\/div>\s*<\/div>/)[1];
  assert.equal((foot.match(/<button\b/g) || []).length, 5);
  const css = readFileSync(join(__dirname, 'styles.css'), 'utf8');
  assert.match(css, /\.card-foot\s*\{[^}]*display:\s*grid\s*;[^}]*grid-template-columns:\s*repeat\(3,\s*minmax\(0,\s*1fr\)\)/);
  assert.match(css, /\.card-mini-actions\s*\{[^}]*display:\s*contents\s*;/);
});
