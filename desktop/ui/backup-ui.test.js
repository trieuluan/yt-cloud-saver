const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');

const source = fs.readFileSync(`${__dirname}/app.js`, 'utf8');
const fmtStart = source.indexOf('function formatStorageBytes(');
const bannerStart = source.indexOf('window.showSaveResultBanner =');
const deleteStart = source.indexOf('async function confirmDeleteSubtitle(');
const deleteEnd = source.indexOf('\nfunction joinRemote(', deleteStart);
const settingsStart = source.indexOf('let pendingBackupSettingsAction = null;');
const settingsEnd = source.indexOf('\nfunction renderProviderModelsDropdown(', settingsStart);
assert(fmtStart >= 0 && bannerStart > fmtStart && deleteStart > bannerStart && deleteEnd > deleteStart);
assert(settingsStart >= 0 && settingsEnd > settingsStart);

const helpersSlice = source.slice(fmtStart, bannerStart);

async function checkDelete(choice, backups) {
  const calls = [];
  let click, close;
  const dialog = {
    addEventListener(type, fn) { if (type === 'click') click = fn; else if (type === 'close') close = fn; },
    showModal() { queueMicrotask(() => click({ target: { closest: () => ({ hasAttribute: (name) => name === `data-${choice}` }) } })); },
    querySelector() { return { focus() {} }; },
    close(value) { this.returnValue = value; close(); },
    remove() {},
  };
  const context = {
    document: { createElement: () => dialog, body: { appendChild() {} } },
    invoke: async (command, args) => { calls.push({ command, args }); return command === 'list_subtitle_backups' ? backups : undefined; },
    escapeHtml: String,
    latestTranslations: [{ fileName: 'fake.json', title: 'Video thử nghiệm' }],
    loadState: async () => {},
    refreshBackupStats: async () => {},
    showToast() {},
    queueMicrotask,
  };
  vm.runInNewContext(`${helpersSlice}\n${source.slice(deleteStart, deleteEnd)}`, context);
  await context.confirmDeleteSubtitle('fake.json');
  return { calls, html: dialog.innerHTML };
}

function makeFakeElement(initial = {}) {
  const classes = new Set(initial.classes || []);
  const attrs = new Map();
  return {
    textContent: initial.textContent || '',
    innerHTML: '',
    title: '',
    value: initial.value || '',
    disabled: Boolean(initial.disabled),
    selectedIndex: initial.selectedIndex || 0,
    options: initial.options || [],
    style: {},
    isConnected: true,
    classList: {
      add: (...vs) => vs.forEach((v) => classes.add(v)),
      remove: (...vs) => vs.forEach((v) => classes.delete(v)),
      toggle: (v, force) => {
        const next = force === undefined ? !classes.has(v) : Boolean(force);
        if (next) classes.add(v);
        else classes.delete(v);
        return next;
      },
      contains: (v) => classes.has(v),
    },
    setAttribute: (k, v) => attrs.set(k, String(v)),
    getAttribute: (k) => attrs.get(k) ?? null,
    hasAttribute: (k) => attrs.has(k),
    addEventListener(type, fn) { this._listeners ||= {}; (this._listeners[type] ||= []).push(fn); },
    async trigger(type, evt = {}) {
      for (const fn of (this._listeners?.[type] || [])) await fn(evt);
    },
    querySelectorAll: () => [],
    querySelector: () => null,
  };
}

(async () => {
  // API key deletion requires confirmation and keeps the UI unchanged on failure.
  const keyDeleteStart = source.indexOf('async function deleteSavedKey(');
  const keyDeleteEnd = source.indexOf('\ndocument.getElementById(\'deleteAiKeyBtn\')', keyDeleteStart);
  assert(keyDeleteStart >= 0 && keyDeleteEnd > keyDeleteStart);
  for (const [confirmed, fail, target] of [[false, false, 'ai/gemini'], [true, true, 'ai/gemini'], [true, false, 'ai/gemini'], [true, false, 'whisper/cloud']]) {
    const calls = [];
    const input = { value: 'pending', placeholder: 'saved' };
    const context = {
      window: { __TAURI__: { dialog: { confirm: async () => confirmed } } },
      invoke: async (command, args) => { calls.push({ command, args }); if (fail) throw Error('failed'); return false; },
      aiProfiles: { gemini: { apiKey: 'pending', hasKey: true } }, currentAiProvider: 'gemini',
      showToast() {}, SAVED_KEY_PLACEHOLDER: 'saved',
    };
    vm.runInNewContext(source.slice(keyDeleteStart, keyDeleteEnd), context);
    await context.deleteSavedKey(target, input);
    assert.equal(calls.length, confirmed ? 1 : 0);
    assert.equal(input.value, confirmed && !fail ? '' : 'pending');
    if (target === 'ai/gemini') assert.equal(context.aiProfiles.gemini.hasKey, !(confirmed && !fail));
  }

  // 1. Delete confirmation dialog
  for (const [choice, expected] of [['keep', false], ['all', true]]) {
    const { calls, html } = await checkDelete(choice, [{ sizeBytes: 2048 }]);
    assert.equal(calls.find((call) => call.command === 'delete_subtitle_cache').args.deleteBackups, expected);
    assert.match(html, /subtitle-delete-head/);
    assert.match(html, /Video thử nghiệm/);
    assert.match(html, /giữ 1 bản sao lưu/);
    assert.match(html, /cả 1 bản sao lưu \(2\.0 KB\)/);
  }
  const empty = await checkDelete('keep', []);
  assert.equal(empty.calls.find((call) => call.command === 'delete_subtitle_cache').args.deleteBackups, false);
  assert.doesNotMatch(empty.html, /data-all/);
  const cancel = await checkDelete('cancel', []);
  assert(!cancel.calls.some((call) => call.command === 'delete_subtitle_cache'));

  // 2. Banner B2 actions, detail tray toggle, export message, and inline undo confirmation
  const bannerCalls = [];
  const details = makeFakeElement({ classes: ['save-detail-tray', 'hidden'] });
  const exportMsg = makeFakeElement({ classes: ['save-export-msg', 'hidden'] });
  const exportText = makeFakeElement();
  const undoBar = makeFakeElement({ classes: ['bak-confirm-bar', 'is-restore', 'hidden'] });
  const undoText = makeFakeElement();
  const selectorMap = {
    '.save-detail-tray': details,
    '[data-save-export-msg]': exportMsg,
    '[data-save-export-text]': exportText,
    '[data-save-undo-bar]': undoBar,
    '[data-save-undo-text]': undoText,
  };
  const banner = {
    className: '',
    innerHTML: '',
    classList: makeFakeElement().classList,
    querySelector: (sel) => selectorMap[sel] || null,
  };
  const bannerCtx = {
    window: { openOcrReview: async (...args) => bannerCalls.push(['history', ...args]) },
    document: { getElementById: () => banner },
    escapeHtml: String,
    navigator: { clipboard: { writeText: async (txt) => bannerCalls.push(['copy', txt]) } },
    latestTranslations: [{ fileName: 'fake.json', sizeBytes: 953241, complete: true }],
    SubtitleStatus: require('./subtitle-status.js'),
    latestMaxSubtitleBackups: 3,
    showToast: (m) => bannerCalls.push(['toast', m]),
    loadState: async () => bannerCalls.push(['loadState']),
    setTimeout,
    invoke: async (cmd, args) => {
      bannerCalls.push([cmd, args]);
      if (cmd === 'list_subtitle_backups') return [{ fileName: 'fake.bak', createdAt: '2026-12-06T03:52:00+07:00', cueCount: 1606 }];
      if (cmd === 'export_subtitle_srt') return '/Users/test/Downloads/Video.srt';
      return 'ok';
    },
  };
  vm.runInNewContext(source.slice(fmtStart, deleteStart), bannerCtx);
  bannerCtx.window.showSaveResultBanner('fake.json', 'Video dài', {
    cueCount: 1606,
    changedCount: 5,
    backupPath: '/tmp/subtitles/fake.json.bak.20261206-035200',
    backupFileName: 'fake.json.bak.20261206-035200',
    backupSizeBytes: 632832,
    backupCount: 2,
    backupDeduped: false,
  });
  assert.equal(banner.className, 'save-banner');
  assert.match(banner.innerHTML, /save-check-dot/);
  assert.match(banner.innerHTML, /Đã lưu 1[.,]606 cue · 5 thay đổi/);
  assert.match(banner.innerHTML, /save-detail-tray hidden/);
  assert.match(banner.innerHTML, /618\.0 KB · 2\/3/);
  assert.doesNotMatch(banner.innerHTML.match(/<button[^>]*data-save-export[^>]*>/)[0], /disabled/);
  bannerCtx.latestTranslations[0].complete = false;
  bannerCtx.window.showSaveResultBanner('fake.json', 'Video dài', { cueCount: 1, changedCount: 0, backupPath: '/tmp/subtitles/fake.json.bak.20261206-035200' });
  assert.match(banner.innerHTML.match(/<button[^>]*data-save-export[^>]*>/)[0], /disabled aria-disabled="true" title="Chờ dịch xong"/);
  assert.match(banner.innerHTML, /Chưa thể xuất: phụ đề chưa dịch xong/);
  bannerCtx.latestTranslations[0].complete = true;

  const makeBannerBtn = (attr) => ({
    textContent: '',
    isConnected: true,
    hasAttribute: (name) => name === attr,
    setAttribute(k, v) { this[k] = v; },
  });
  await banner.onclick({ target: { closest: () => makeBannerBtn('data-save-export') } });
  assert(bannerCalls.some(([cmd, args]) => cmd === 'export_subtitle_srt' && args.fileName === 'fake.json' && args.mode === 'bilingual'));
  bannerCtx.latestTranslations[0].complete = false;
  const exportsBefore = bannerCalls.filter(([cmd]) => cmd === 'export_subtitle_srt').length;
  await banner.onclick({ target: { closest: () => makeBannerBtn('data-save-export') } });
  assert.equal(bannerCalls.filter(([cmd]) => cmd === 'export_subtitle_srt').length, exportsBefore);
  assert(bannerCalls.some(([cmd, msg]) => cmd === 'toast' && /chưa dịch xong.*Dịch lại/.test(msg)));
  assert(!exportMsg.classList.contains('hidden'));
  assert.match(exportText.textContent, /Downloads\/Video\.srt/);
  await banner.onclick({ target: { closest: () => makeBannerBtn('data-save-reveal-export') } });
  assert(bannerCalls.some(([cmd, args]) => cmd === 'reveal_in_finder' && args.path === '/Users/test/Downloads/Video.srt'));

  await banner.onclick({ target: { closest: () => makeBannerBtn('data-save-history') } });
  assert(bannerCalls.some(([cmd, file, opts]) => cmd === 'history' && file === 'fake.json' && opts.initialState === 'history'));

  const detailsBtn = makeBannerBtn('data-save-details');
  await banner.onclick({ target: { closest: () => detailsBtn } });
  assert(!details.classList.contains('hidden'));
  assert.equal(detailsBtn.textContent, 'Chi tiết ▴');
  await banner.onclick({ target: { closest: () => makeBannerBtn('data-save-copy') } });
  assert(bannerCalls.some(([cmd, txt]) => cmd === 'copy' && txt.includes('fake.json.bak')));
  await banner.onclick({ target: { closest: () => makeBannerBtn('data-save-open-folder') } });
  assert(bannerCalls.some(([cmd]) => cmd === 'open_subtitles_folder'));

  // Inline undo confirm bar: cancel keeps banner open without restoring, exec restores
  await banner.onclick({ target: { closest: () => makeBannerBtn('data-save-undo') } });
  assert(!undoBar.classList.contains('hidden'));
  assert.match(undoText.innerHTML, /06\/12 03:52/);
  await banner.onclick({ target: { closest: () => makeBannerBtn('data-save-undo-cancel') } });
  assert(undoBar.classList.contains('hidden'));
  assert(!bannerCalls.some(([cmd]) => cmd === 'restore_subtitle_backup'));

  await banner.onclick({ target: { closest: () => makeBannerBtn('data-save-undo') } });
  await banner.onclick({ target: { closest: () => makeBannerBtn('data-save-undo-exec') } });
  assert(bannerCalls.some(([cmd, args]) => cmd === 'restore_subtitle_backup' && args.backupName === 'fake.bak'));

  // 3. Settings Section D: 3 metric boxes, segmented limit, dedup & age confirm bars
  const segBtns = ['1', '3', '5'].map((cap) => makeFakeElement({ classes: cap === '3' ? ['active'] : [] }));
  segBtns.forEach((b, idx) => {
    const cap = ['1', '3', '5'][idx];
    b.setAttribute('data-backup-cap', cap);
  });
  const backupLimitSeg = makeFakeElement();
  backupLimitSeg.querySelectorAll = () => segBtns;
  const allOption = { textContent: 'Toàn bộ .bak' };
  const backupAgeSelect = makeFakeElement({
    value: '14',
    selectedIndex: 1,
    options: [{ text: 'Cũ hơn 7 ngày' }, { text: 'Cũ hơn 14 ngày' }, { text: 'Cũ hơn 30 ngày' }, allOption],
  });
  backupAgeSelect.querySelector = (sel) => (sel === 'option[value="all"]' ? allOption : null);
  const elements = {
    metricSubtitleVal: makeFakeElement(),
    metricBackupVal: makeFakeElement(),
    metricDupVal: makeFakeElement(),
    metricDupBox: makeFakeElement({ classes: ['metric-box'] }),
    backupDedupBtn: makeFakeElement(),
    backupStorageDir: makeFakeElement(),
    backupAgeSelect,
    backupCleanupBtn: makeFakeElement(),
    backupOpenFolderBtn: makeFakeElement(),
    backupLimitSeg,
    backupSettingsConfirmBar: makeFakeElement({ classes: ['bak-confirm-bar', 'hidden'] }),
    backupSettingsConfirmText: makeFakeElement(),
    backupSettingsExecBtn: makeFakeElement(),
    backupSettingsCancelBtn: makeFakeElement(),
    backupSettingsMessage: makeFakeElement({ classes: ['settings-status-msg', 'hidden'] }),
  };
  const settingsCalls = [];
  const settingsCtx = {
    document: { getElementById: (id) => elements[id] || null },
    escapeHtml: String,
    latestSubtitlesDir: '/Users/test/Library/Application Support/com.louis.yt-cloud-saver/subtitles',
    latestMaxSubtitleBackups: 3,
    loadState: async () => {},
    invoke: async (cmd, args) => {
      settingsCalls.push([cmd, args]);
      if (cmd === 'get_backup_storage_stats') {
        return { subtitleCount: 4, subtitleBytes: 4278190, backupCount: 5, backupBytes: 2589982, duplicateCount: 2, duplicateBytes: 1300234 };
      }
      return { deleted: 2, freedBytes: 1300234 };
    },
  };
  vm.runInNewContext(`${helpersSlice}\n${source.slice(settingsStart, settingsEnd)}`, settingsCtx);
  await settingsCtx.refreshBackupStats();
  assert.equal(elements.metricSubtitleVal.textContent, '4 tệp · 4.08 MB');
  assert.equal(elements.metricBackupVal.textContent, '5 tệp · 2.47 MB');
  assert.equal(elements.metricDupVal.textContent, '2 tệp · 1.24 MB');
  assert(elements.metricDupBox.classList.contains('warn'));
  assert.equal(elements.backupDedupBtn.disabled, false);
  assert.match(elements.backupDedupBtn.textContent, /Gộp & xoá 2 bản trùng/);
  assert.equal(elements.backupStorageDir.textContent, 'Application Support/.../subtitles');
  assert.match(allOption.textContent, /2\.47 MB/);

  await backupLimitSeg.trigger('click', { target: { closest: () => segBtns[2] } });
  assert.equal(settingsCalls.find(([cmd]) => cmd === 'save_app_config')[1].patch.maxSubtitleBackups, 5);
  assert(segBtns[2].classList.contains('active') && !segBtns[1].classList.contains('active'));

  await elements.backupDedupBtn.trigger('click');
  assert(!elements.backupSettingsConfirmBar.classList.contains('hidden'));
  await elements.backupSettingsExecBtn.trigger('click');
  assert(settingsCalls.some(([cmd, args]) => cmd === 'dedup_subtitle_backups' && args.fileName === null));
  assert.match(elements.backupSettingsMessage.textContent, /Đã xoá 2 bản \.bak/);

  await elements.backupCleanupBtn.trigger('click');
  await elements.backupSettingsExecBtn.trigger('click');
  assert.equal(settingsCalls.find(([cmd]) => cmd === 'cleanup_old_backups')[1].olderThanDays, 14);

  backupAgeSelect.value = 'all';
  backupAgeSelect.selectedIndex = 3;
  await elements.backupCleanupBtn.trigger('click');
  await elements.backupSettingsExecBtn.trigger('click');
  assert(settingsCalls.some(([cmd]) => cmd === 'clear_all_backups'));

  console.log('backup-ui: 12 passed, 0 failed');
})().catch((error) => { console.error(error); process.exitCode = 1; });
