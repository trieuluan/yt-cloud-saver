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
  const slots = Object.fromEntries([
    'galHeroSlot', 'galQueueStripSlot', 'galChipsSlot', 'galGridSlot',
    'galSelectionBarSlot', 'galMoreMenuSlot', 'galBatchModalSlot',
  ].map((id) => [id, { innerHTML: '', querySelector() { return null; } }]));
  const grid = { children: [], insertBefore(el) { this.children.push(el); } };
  slots.galGridSlot.querySelector = (selector) => selector === '.video-grid' ? grid : null;
  const handlers = {};
  const docHandlers = {};
  const focused = [];
  const container = {
    innerHTML: '',
    querySelector: (selector) => {
      if (slots[selector.slice(1)]) return slots[selector.slice(1)];
      if (selector === '#galQuickTranslateBtn' || selector.startsWith('[data-gal-more') || selector.startsWith('[data-gal-pl-pop') || selector === '[data-gal-batch-sub-open]') {
        return { style: {}, focus() { focused.push(selector); } };
      }
      return null;
    },
    addEventListener: (type, handler) => { handlers[type] = handler; },
  };
  const old = { document: global.document, window: global.window, CloudLibrary: global.CloudLibrary };
  global.window = { addEventListener() {}, innerWidth: 1440, innerHeight: 900 };
  global.document = {
    addEventListener: (type, handler) => { docHandlers[type] = handler; },
    createElement: () => ({
      dataset: {}, attributes: {}, innerHTML: '',
      setAttribute(name, value) { this.attributes[name] = value; },
      getAttribute(name) { return this.attributes[name]; },
      querySelector() { return null; },
    }),
  };
  const cloudLibStub = {
    SORTS: [],
    filterAndSort: (items) => items,
    formatDuration: () => '1:00',
    formatBytes: () => '1 MB',
  };
  global.CloudLibrary = cloudLibStub;
  const restore = () => Object.assign(global, old);
  try {
    const controller = createController({ container, getDownloadState: () => state, ...callbacks });
    controller.render([item]);
    return {
      html: grid.children[0].innerHTML,
      get moreMenuHtml() { return slots.galMoreMenuSlot.innerHTML; },
      get batchModalHtml() { return slots.galBatchModalSlot.innerHTML; },
      focused,
      click: async (attributes, classList = []) => {
        global.CloudLibrary = cloudLibStub;
        try {
          return await handlers.click({
            stopPropagation() {},
            target: {
              classList: { contains: (c) => classList.includes(c) },
              closest(selector) {
                if (selector.startsWith('#') && attributes.id === selector.slice(1)) return this;
                return selector.startsWith('[') && Object.hasOwn(attributes, selector.slice(1, -1)) ? this : null;
              },
              getAttribute(name) { return attributes[name]; },
            },
          });
        } finally {
          restore();
        }
      },
      keydown: (key) => {
        global.CloudLibrary = cloudLibStub;
        try {
          return docHandlers.keydown?.({ key, preventDefault() {} });
        } finally {
          restore();
        }
      },
    };
  } finally {
    restore();
  }
}

const remote = { videoId: 'video-1', title: 'Video', remotePath: '/cloud/video.mp4' };

test('remote card renders enabled save icon action and create-sub CTA by default', async () => {
  const calls = [];
  const subCalls = [];
  const card = gallery(remote, {}, {
    onDownloadVideo: (id) => calls.push(id),
    onCreateSubtitle: (item) => subCalls.push(item.videoId),
  });
  assert.match(card.html, /data-gal-dl="video-1"/);
  assert.match(card.html, /data-gal-create-sub="video-1"[^>]*>✦ Tạo sub<\/button>/);
  assert.doesNotMatch(card.html, /gal-download-status/);
  await card.click({ 'data-gal-dl': 'video-1' });
  await card.click({ 'data-gal-create-sub': 'video-1' });
  assert.deepEqual(calls, ['video-1']);
  assert.deepEqual(subCalls, ['video-1']);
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
  assert.match(card.html, /data-gal-dl="video-1"[^>]*>↻<\/button>/);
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
  assert.match(card.html, /data-gal-reveal="\/tmp\/video.mp4"/);
  assert.doesNotMatch(card.html, /data-gal-dl=/);
  await card.click({ 'data-gal-reveal': '/tmp/video.mp4' });
  assert.deepEqual(calls, ['/tmp/video.mp4']);
});

test('subtitle, same-lang, and no-subtitle cards render smart single-row footer without truncated retranslate label', () => {
  const callbacks = { onRetranslate() {}, onCreateSubtitle() {} };
  const withSub = gallery({ ...remote, hasSub: true, subCache: { fileName: 'sub.srt' } }, {}, callbacks).html;
  const withoutSub = gallery({ ...remote, hasSub: false }, {}, callbacks).html;
  const sameLang = gallery({ ...remote, hasSub: false, langProbe: { verdict: 'target_hardsub', detail: '5/6 khung Việt' } }, {}, callbacks).html;
  assert.match(withSub, /class="m-badge vietsub">Vietsub/);
  assert.doesNotMatch(withSub, /↻ Chỉ dịch lại/);
  assert.match(withSub, /data-gal-more="video-1"/);
  assert.match(withoutSub, /class="m-badge nosub">Chưa có sub/);
  assert.match(withoutSub, /data-gal-create-sub="video-1"[^>]*>✦ Tạo sub<\/button>/);
  assert.match(sameLang, /class="m-badge samelang">✓ Đã có sub Việt trên hình/);
  assert.match(sameLang, /data-gal-force-sub="video-1"[^>]*>Vẫn tạo sub<\/button>/);
});

test('card action layout defines single-row flex footer with at most four controls', () => {
  const html = gallery({ ...remote, subCache: { fileName: 'sub.srt' }, pendingCount: 1 }, {}, { onRetranslate() {} }).html;
  const foot = html.match(/<div class="card-foot">([\s\S]*?)<\/div>\s*<\/div>/)[1];
  assert.equal((foot.match(/<button\b/g) || []).length, 4);
  const css = readFileSync(join(__dirname, 'styles.css'), 'utf8');
  assert.match(css, /\.card-foot\s*\{[^}]*display:\s*flex\s*;/);
});

test('Escape closes topmost overlay only, restores focus to trigger, and outside click closes menu', async () => {
  const view = gallery({ ...remote, hasSub: false }, {}, { onCreateSubtitleBatch() {} });
  await view.click({ 'data-gal-more': 'video-1' });
  assert.match(view.moreMenuHtml, /class="floating-more-menu"/);

  await view.click({ id: 'galQuickTranslateBtn' });
  assert.match(view.batchModalHtml, /galBatchModalTitle/);

  // 1st Escape closes only the topmost layer (batch modal), keeping menu open
  view.keydown('Escape');
  assert.equal(view.batchModalHtml, '');
  assert.match(view.moreMenuHtml, /class="floating-more-menu"/);
  assert.equal(view.focused[0], '#galQuickTranslateBtn');

  // 2nd Escape closes the card menu and restores focus to the ⋯ button
  view.keydown('Escape');
  assert.equal(view.moreMenuHtml, '');
  assert.equal(view.focused[1], '[data-gal-more="video-1"]');

  // Re-open menu and verify outside click still closes it
  await view.click({ 'data-gal-more': 'video-1' });
  assert.match(view.moreMenuHtml, /class="floating-more-menu"/);
  await view.click({});
  assert.equal(view.moreMenuHtml, '');
});

test('more menu items expose two-line AppTooltip attributes on both subtitled and unsubtitled cards', async () => {
  const withSub = gallery({ ...remote, hasSub: true, subCache: { fileName: 'sub.srt' } }, {}, { onRetranslate() {}, onExportSrt() {} });
  await withSub.click({ 'data-gal-more': 'video-1' });
  for (const act of ['retranslate', 'reocr', 'rewhisper', 'export-vi', 'export-bi']) {
    assert.match(
      withSub.moreMenuHtml,
      new RegExp(`data-gal-m-act="${act}"[^>]*data-tooltip="[^"]+"[^>]*data-tooltip-sub="[^"]+"`),
      `missing 2-line tooltip on ${act}`,
    );
  }

  const noSub = gallery({ ...remote, hasSub: false }, {}, { onCreateSubtitle() {} });
  await noSub.click({ 'data-gal-more': 'video-1' });
  for (const act of ['create-auto', 'create-ocr', 'create-whisper']) {
    assert.match(
      noSub.moreMenuHtml,
      new RegExp(`data-gal-m-act="${act}"[^>]*data-tooltip="[^"]+"[^>]*data-tooltip-sub="[^"]+"`),
      `missing 2-line tooltip on ${act}`,
    );
  }
});
