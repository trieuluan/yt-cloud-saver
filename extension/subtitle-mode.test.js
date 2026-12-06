const test = require('node:test');
const assert = require('node:assert/strict');
const {
  normalizeSubtitleMode,
  resolveDefaultModeFromConfig,
  createModeController,
  getDecisionChipInfo,
} = require('./subtitle-mode.js');

test('resolveDefaultModeFromConfig handles desktop config, legacy embedSubtitles, and offline fallback', () => {
  assert.equal(resolveDefaultModeFromConfig({ config: { subtitleMode: 'always' } }), 'always');
  assert.equal(resolveDefaultModeFromConfig({ config: { subtitleMode: 'skip' } }), 'skip');
  assert.equal(resolveDefaultModeFromConfig({ config: { subtitleMode: 'unknown' } }), 'auto');
  assert.equal(resolveDefaultModeFromConfig({ config: { embedSubtitles: false } }), 'skip');
  assert.equal(resolveDefaultModeFromConfig({ config: { embedSubtitles: true } }), 'auto');
  assert.equal(resolveDefaultModeFromConfig(null), 'auto');
  assert.equal(resolveDefaultModeFromConfig({}), 'auto');
  assert.equal(normalizeSubtitleMode('  SKIP  '), 'skip');
});

test('createModeController applies per-click override without mutating default and omits subtitleMode when unchanged', () => {
  const ctrl = createModeController('auto');
  ctrl.onVideoChange('vid-1');

  assert.equal(ctrl.getDefaultMode(), 'auto');
  assert.equal(ctrl.getActiveMode(), 'auto');
  assert.equal(ctrl.hasUserOverride(), false);

  const defaultPayload = ctrl.buildSavePayload({ videoId: 'vid-1', url: 'https://www.youtube.com/watch?v=vid-1' });
  assert.equal('subtitleMode' in defaultPayload, false);

  ctrl.selectMode('always');
  assert.equal(ctrl.getDefaultMode(), 'auto');
  assert.equal(ctrl.getActiveMode(), 'always');
  assert.equal(ctrl.hasUserOverride(), true);

  const overridePayload = ctrl.consumeForSave({ videoId: 'vid-1' });
  assert.equal(overridePayload.subtitleMode, 'always');
  assert.equal(ctrl.getActiveMode(), 'auto');
  assert.equal(ctrl.hasUserOverride(), false);

  ctrl.selectMode('skip');
  ctrl.selectMode('auto');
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

test('getDecisionChipInfo returns skipped and uncertain chips only for done jobs', () => {
  assert.equal(getDecisionChipInfo(null), null);
  assert.equal(getDecisionChipInfo({ status: 'downloading', subtitleDecision: 'skipped_same_lang' }), null);
  assert.equal(getDecisionChipInfo({ status: 'done', subtitleDecision: 'embedded' }), null);

  assert.deepEqual(getDecisionChipInfo({ status: 'done', subtitleDecision: 'skipped_same_lang' }), {
    kind: 'skipped',
    tagText: 'Đã bỏ qua sub',
    message: 'Video đã là tiếng Việt, bỏ qua dịch & gắn sub',
    showAttachAnyway: true,
  });

  assert.deepEqual(getDecisionChipInfo({ status: 'done', subtitleDecision: 'failed_fallback' }), {
    kind: 'uncertain',
    tagText: 'Vẫn gắn sub',
    message: 'Vẫn gắn sub (không chắc ngôn ngữ)',
    showAttachAnyway: false,
  });
});
