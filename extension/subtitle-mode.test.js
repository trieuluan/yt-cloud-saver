const test = require('node:test');
const assert = require('node:assert/strict');
const {
  MODE_META,
  normalizeSubtitleMode,
  resolveDefaultModeFromConfig,
  resolveAskFromConfig,
  createModeController,
  getDecisionChipInfo,
} = require('./subtitle-mode.js');

test('resolveDefaultModeFromConfig maps legacy auto/unknown/missing to skip', () => {
  assert.equal(resolveDefaultModeFromConfig({ config: { subtitleMode: 'always' } }), 'always');
  assert.equal(resolveDefaultModeFromConfig({ config: { subtitleMode: 'skip' } }), 'skip');
  assert.equal(resolveDefaultModeFromConfig({ config: { subtitleMode: 'auto' } }), 'skip');
  assert.equal(resolveDefaultModeFromConfig({ config: { subtitleMode: 'unknown' } }), 'skip');
  assert.equal(resolveDefaultModeFromConfig(null), 'skip');
  assert.equal(resolveDefaultModeFromConfig({}), 'skip');
  assert.equal(normalizeSubtitleMode('  ALWAYS  '), 'always');
  assert.equal(MODE_META.auto, undefined);
  // Chooser shows actionLabel: must match the owner-specified wording.
  assert.equal(MODE_META.always.actionLabel, 'Tải + dịch tạo sub');
  assert.equal(MODE_META.skip.actionLabel, 'Chỉ tải mp4');
});

test('resolveAskFromConfig defaults to true, false only when explicitly disabled', () => {
  assert.equal(resolveAskFromConfig({ config: { askSubtitleMode: false } }), false);
  assert.equal(resolveAskFromConfig({ config: { askSubtitleMode: true } }), true);
  assert.equal(resolveAskFromConfig({}), true);
  assert.equal(resolveAskFromConfig(null), true);
});

test('createModeController applies per-click override without mutating default and omits subtitleMode when unchanged', () => {
  const ctrl = createModeController('skip');
  ctrl.onVideoChange('vid-1');

  assert.equal(ctrl.getDefaultMode(), 'skip');
  assert.equal(ctrl.getActiveMode(), 'skip');
  assert.equal(ctrl.hasUserOverride(), false);

  const defaultPayload = ctrl.buildSavePayload({ videoId: 'vid-1', url: 'https://www.youtube.com/watch?v=vid-1' });
  assert.equal('subtitleMode' in defaultPayload, false);

  ctrl.selectMode('always');
  assert.equal(ctrl.getDefaultMode(), 'skip');
  assert.equal(ctrl.getActiveMode(), 'always');
  assert.equal(ctrl.hasUserOverride(), true);

  const overridePayload = ctrl.consumeForSave({ videoId: 'vid-1' });
  assert.equal(overridePayload.subtitleMode, 'always');
  assert.equal(ctrl.getActiveMode(), 'skip');
  assert.equal(ctrl.hasUserOverride(), false);

  ctrl.selectMode('always');
  ctrl.selectMode('skip');
  assert.equal(ctrl.hasUserOverride(), false);
});

test('createModeController resets override when switching to another video', () => {
  const ctrl = createModeController('skip');
  ctrl.onVideoChange('vid-a');
  ctrl.selectMode('always');
  assert.equal(ctrl.getActiveMode(), 'always');

  // Same video does not reset
  ctrl.onVideoChange('vid-a');
  assert.equal(ctrl.getActiveMode(), 'always');

  // New video resets back to desktop default ("skip")
  ctrl.onVideoChange('vid-b');
  assert.equal(ctrl.getActiveMode(), 'skip');
  assert.equal(ctrl.hasUserOverride(), false);
});

test('getDecisionChipInfo returns skipped and embed_failed chips only for done jobs', () => {
  assert.equal(getDecisionChipInfo(null), null);
  assert.equal(getDecisionChipInfo({ status: 'downloading', subtitleDecision: 'skipped_same_lang' }), null);
  assert.equal(getDecisionChipInfo({ status: 'done', subtitleDecision: 'embedded' }), null);
  assert.equal(MODE_META.skip.label, 'Chỉ tải mp4');

  assert.deepEqual(getDecisionChipInfo({ status: 'done', subtitleDecision: 'skipped_same_lang' }), {
    kind: 'skipped',
    tagText: 'Đã bỏ qua sub',
    message: 'Video đã trùng ngôn ngữ đích, bỏ qua dịch & gắn sub',
    showAttachAnyway: true,
    buttonText: 'Gắn sub anyway',
  });

  assert.equal(getDecisionChipInfo({ status: 'done', subtitleDecision: 'uncertain_embedded' }), null);

  assert.deepEqual(
    getDecisionChipInfo({
      status: 'done',
      subtitleDecision: 'embed_failed',
      subtitleReason: 'Chưa gắn được sub (Gemini 429) · Đã lưu MP4 gốc',
    }),
    {
      kind: 'error-warn',
      tagText: 'Lỗi gắn sub',
      message: 'Chưa gắn được sub (Gemini 429) · Đã lưu MP4 gốc',
      showAttachAnyway: true,
      buttonText: '↻ Thử gắn lại sub',
    }
  );
});

test('popup.html ask-each-time checkbox uses checkbox-row layout and has no Auto option', () => {
  const html = require('node:fs').readFileSync(require('node:path').join(__dirname, 'popup.html'), 'utf8');
  assert.match(html, /<label class="checkbox-row">\s*<input id="popupAskSubtitleMode" type="checkbox"/);
  const select = html.match(/<select id="popupSubtitleModeSelect">[\s\S]*?<\/select>/)[0];
  assert.doesNotMatch(select, /value="auto"/);
});
