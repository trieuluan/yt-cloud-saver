(() => {
  const VALID_MODES = ['always', 'skip'];

  const MODE_META = {
    always: {
      value: 'always',
      label: 'Tải + dịch tạo sub',
      actionLabel: 'Tải + dịch tạo sub',
      icon: '📝',
      desc: 'Luôn dịch/OCR và gắn track phụ đề .srt vào MP4.',
    },
    skip: {
      value: 'skip',
      label: 'Chỉ tải mp4',
      actionLabel: 'Chỉ tải mp4',
      icon: '⏭',
      desc: 'Tải & lưu thẳng MP4 gốc, không kiểm tra hay dịch phụ đề.',
    },
  };

  function normalizeSubtitleMode(mode, fallback = 'skip') {
    const m = typeof mode === 'string' ? mode.trim().toLowerCase() : '';
    return VALID_MODES.includes(m) ? m : fallback;
  }

  // Legacy 'auto' (old configs) normalizes to 'skip'.
  function resolveDefaultModeFromConfig(configResponse) {
    const cfg = configResponse?.config || configResponse || {};
    if (typeof cfg.subtitleMode === 'string') {
      return normalizeSubtitleMode(cfg.subtitleMode, 'skip');
    }
    return 'skip';
  }

  // Ask chooser on Save unless user opted out. Default true.
  function resolveAskFromConfig(configResponse) {
    const cfg = configResponse?.config || configResponse || {};
    return cfg.askSubtitleMode !== false;
  }

  function createModeController(initialDefault = 'skip') {
    let defaultMode = normalizeSubtitleMode(initialDefault, 'skip');
    let overrideMode = null;
    let currentVideoId = null;

    return {
      getDefaultMode() {
        return defaultMode;
      },
      setDefaultMode(mode) {
        defaultMode = normalizeSubtitleMode(mode, 'skip');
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
        message: job.subtitleReason || 'Video đã trùng ngôn ngữ đích, bỏ qua dịch & gắn sub',
        showAttachAnyway: true,
        buttonText: 'Gắn sub anyway',
      };
    }
    if (job.subtitleDecision === 'embed_failed' || job.subtitleDecision === 'failed_fallback') {
      return {
        kind: 'error-warn',
        tagText: 'Lỗi gắn sub',
        message: job.subtitleReason || 'Chưa gắn được sub — đã lưu MP4 gốc',
        showAttachAnyway: true,
        buttonText: '↻ Thử gắn lại sub',
      };
    }
    return null;
  }

  const api = {
    VALID_MODES,
    MODE_META,
    normalizeSubtitleMode,
    resolveDefaultModeFromConfig,
    resolveAskFromConfig,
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
