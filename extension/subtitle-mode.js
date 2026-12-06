(() => {
  const VALID_MODES = ['auto', 'always', 'skip'];

  const MODE_META = {
    auto: {
      value: 'auto',
      label: 'Tự động',
      icon: '✨',
      desc: 'Bỏ qua nếu video đã là tiếng Việt (không có hardsub ngoại ngữ).',
    },
    always: {
      value: 'always',
      label: 'Luôn gắn',
      icon: '📝',
      desc: 'Luôn dịch/OCR và gắn track phụ đề vào MP4.',
    },
    skip: {
      value: 'skip',
      label: 'Bỏ qua',
      icon: '⏭',
      desc: 'Chỉ tải & lưu MP4 gốc, không dịch phụ đề.',
    },
  };

  function normalizeSubtitleMode(mode, fallback = 'auto') {
    const m = typeof mode === 'string' ? mode.trim().toLowerCase() : '';
    return VALID_MODES.includes(m) ? m : fallback;
  }

  function resolveDefaultModeFromConfig(configResponse) {
    const cfg = configResponse?.config || configResponse || {};
    if (typeof cfg.subtitleMode === 'string') {
      return normalizeSubtitleMode(cfg.subtitleMode, 'auto');
    }
    if (typeof cfg.embedSubtitles === 'boolean') {
      return cfg.embedSubtitles ? 'auto' : 'skip';
    }
    return 'auto';
  }

  function createModeController(initialDefault = 'auto') {
    let defaultMode = normalizeSubtitleMode(initialDefault, 'auto');
    let overrideMode = null;
    let currentVideoId = null;

    return {
      getDefaultMode() {
        return defaultMode;
      },
      setDefaultMode(mode) {
        defaultMode = normalizeSubtitleMode(mode, 'auto');
        return defaultMode;
      },
      getActiveMode() {
        return overrideMode || defaultMode;
      },
      hasUserOverride() {
        return overrideMode !== null && overrideMode !== defaultMode;
      },
      selectMode(mode) {
        const normalized = normalizeSubtitleMode(mode, defaultMode);
        overrideMode = normalized === defaultMode ? null : normalized;
        return this.getActiveMode();
      },
      resetOverride() {
        overrideMode = null;
      },
      onVideoChange(videoId) {
        const next = videoId || null;
        if (next !== currentVideoId) {
          currentVideoId = next;
          overrideMode = null;
        }
        return this.getActiveMode();
      },
      buildSavePayload(basePayload) {
        const payload = { ...basePayload };
        if (this.hasUserOverride()) {
          payload.subtitleMode = overrideMode;
        }
        return payload;
      },
      consumeForSave(basePayload) {
        const payload = this.buildSavePayload(basePayload);
        overrideMode = null;
        return payload;
      },
    };
  }

  function getDecisionChipInfo(job) {
    if (!job || job.status !== 'done') return null;
    if (job.subtitleDecision === 'skipped_same_lang') {
      return {
        kind: 'skipped',
        tagText: 'Đã bỏ qua sub',
        message: 'Video đã là tiếng Việt, bỏ qua dịch & gắn sub',
        showAttachAnyway: true,
      };
    }
    if (job.subtitleDecision === 'failed_fallback') {
      return {
        kind: 'uncertain',
        tagText: 'Vẫn gắn sub',
        message: 'Vẫn gắn sub (không chắc ngôn ngữ)',
        showAttachAnyway: false,
      };
    }
    return null;
  }

  const api = {
    VALID_MODES,
    MODE_META,
    normalizeSubtitleMode,
    resolveDefaultModeFromConfig,
    createModeController,
    getDecisionChipInfo,
  };

  if (typeof globalThis !== 'undefined') {
    globalThis.YTCS_SUBTITLE_MODE = api;
  }
  if (typeof module !== 'undefined' && module.exports) {
    module.exports = api;
  }
})();
