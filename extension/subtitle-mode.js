(() => {
  const VALID_MODES = ['auto', 'always', 'skip'];

  const MODE_META = {
    auto: {
      value: 'auto',
      label: 'Tự động',
      actionLabel: 'Lưu + Tự động dịch sub',
      icon: '✨',
      desc: 'Bỏ qua nếu video đã trùng ngôn ngữ đích (không có hardsub ngoại ngữ).',
    },
    always: {
      value: 'always',
      label: 'Luôn gắn',
      actionLabel: 'Lưu + Luôn dịch & gắn sub',
      icon: '📝',
      desc: 'Luôn dịch/OCR và gắn track phụ đề .srt vào MP4.',
    },
    skip: {
      value: 'skip',
      label: 'Chỉ MP4',
      actionLabel: 'Chỉ lưu MP4 gốc (Nhanh)',
      icon: '⏭',
      desc: 'Tải & lưu thẳng MP4 gốc, không kiểm tra hay dịch phụ đề.',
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
        message: job.subtitleReason || 'Video đã trùng ngôn ngữ đích, bỏ qua dịch & gắn sub',
        showAttachAnyway: true,
        buttonText: 'Gắn sub anyway',
      };
    }
    if (job.subtitleDecision === 'uncertain_embedded') {
      return {
        kind: 'uncertain',
        tagText: 'Đã gắn sub',
        message: job.subtitleReason || 'Không chắc ngôn ngữ → Đã dịch & gắn sub',
        showAttachAnyway: false,
        buttonText: '',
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
