const TranslateQueue = (() => {
  const SORTS = [
    { id: 'newest', label: 'Mới nhất trước' },
    { id: 'oldest', label: 'Cũ nhất trước' },
    { id: 'name-asc', label: 'Tên A–Z' },
    { id: 'name-desc', label: 'Tên Z–A' },
    { id: 'status', label: 'Trạng thái' },
  ];

  const STATUS_META = {
    running: { label: 'Đang dịch', cls: 'running', rank: 0 },
    queued: { label: 'Chờ dịch', cls: 'queued', rank: 1 },
    done: { label: 'Hoàn tất', cls: 'done', rank: 2 },
    error: { label: 'Thất bại', cls: 'error', rank: 3 },
    cancelled: { label: 'Đã huỷ', cls: 'cancelled', rank: 4 },
  };

  const TARGET_CODES = {
    vietnamese: 'vi-VN',
    english: 'en-US',
    japanese: 'ja-JP',
    korean: 'ko-KR',
    chinese: 'zh-CN',
  };

  const statusKey = (job) => {
    const s = String(job && job.status ? job.status : '').toLowerCase();
    if (s === 'downloading' || s === 'uploading') return 'running';
    if (s === 'queued') return 'queued';
    if (s === 'done') return 'done';
    if (s === 'cancelled') return 'cancelled';
    return 'error';
  };

  const statusMeta = (job) => STATUS_META[statusKey(job)] || STATUS_META.error;

  const cloudConfigError = (error) => {
    const text = String(error || '');
    if (/^(Invalid cloud destination\.|Đích cloud không hợp lệ\.)/.test(text)) return 'Đích cloud không hợp lệ. Mở Cloud & Cài đặt để chọn thư mục.';
    if (/^Cloud remote '.+:' (is not configured|chưa được cấu hình)\./.test(text)) return 'Cloud chưa được cấu hình. Mở Cloud & Cài đặt để kết nối.';
    if (/^Google Drive \('.+:'\) (is not signed in yet|chưa đăng nhập)\./.test(text)) return 'Google Drive chưa đăng nhập. Mở Cloud & Cài đặt để kết nối lại.';
    return '';
  };

  const timeMs = (value) => {
    const t = Date.parse(String(value || ''));
    return Number.isFinite(t) ? t : 0;
  };

  const updatedMs = (job) => timeMs(job && (job.updatedAt || job.createdAt));
  const createdMs = (job) => timeMs(job && (job.createdAt || job.updatedAt));

  const sortJobs = (jobs, sort = 'newest') => {
    const arr = [...(jobs || [])];
    const byNewest = (a, b) => updatedMs(b) - updatedMs(a);
    const byOldest = (a, b) => updatedMs(a) - updatedMs(b);
    const title = (job) => String(job && (job.title || job.url) || '');
    const byName = (a, b) => title(a).localeCompare(title(b), 'vi', { sensitivity: 'base' });
    const byNameDesc = (a, b) => byName(b, a);

    if (sort === 'oldest') arr.sort(byOldest);
    else if (sort === 'name-asc') arr.sort(byName);
    else if (sort === 'name-desc') arr.sort(byNameDesc);
    else if (sort === 'status') {
      arr.sort((a, b) => {
        const rankDelta = statusMeta(a).rank - statusMeta(b).rank;
        if (rankDelta !== 0) return rankDelta;
        if (statusKey(a) === 'queued') return createdMs(a) - createdMs(b);
        return byNewest(a, b);
      });
    } else arr.sort(byNewest);
    return arr;
  };

  const groupByStatus = (jobs) => {
    const order = ['running', 'queued', 'done', 'error', 'cancelled'];
    return order
      .map((key) => {
        const items = (jobs || []).filter((job) => statusKey(job) === key);
        return {
          key,
          label: STATUS_META[key].label,
          cls: STATUS_META[key].cls,
          count: items.length,
          items: sortJobs(items, key === 'queued' ? 'oldest' : 'newest'),
        };
      })
      .filter((group) => group.count > 0);
  };

  const activeJob = (jobs) => (jobs || []).find((job) => statusKey(job) === 'running') || null;
  const queuedItems = (jobs) => (jobs || []).filter((job) => statusKey(job) === 'queued');
  const queuedCount = (jobs) => queuedItems(jobs).length;

  const queuePosition = (job, jobs) => {
    // Global FIFO pool (all kinds share max_concurrent): running jobs first, then queued by age.
    const list = jobs || [];
    const running = list.filter((item) => statusKey(item) === 'running').length;
    const queuedBefore = list.filter(
      (item) => statusKey(item) === 'queued' && createdMs(item) < createdMs(job),
    ).length;
    return running + queuedBefore + 1;
  };

  const relativeTime = (iso, now = Date.now()) => {
    const t = timeMs(iso);
    if (!t) return '';
    const diff = Math.max(0, now - t);
    const sec = Math.floor(diff / 1000);
    if (sec < 10) return 'vừa xong';
    if (sec < 60) return `${sec} giây trước`;
    const min = Math.floor(sec / 60);
    if (min < 60) return `${min} phút trước`;
    const hour = Math.floor(min / 60);
    if (hour < 24) return `${hour} giờ trước`;
    return `${Math.floor(hour / 24)} ngày trước`;
  };

  const targetLangCode = (lang) => {
    const clean = String(lang || '').trim().toLowerCase();
    return TARGET_CODES[clean] || String(lang || '').trim();
  };

  const langPair = (job) => ({
    source: String((job && job.sourceLang) || 'auto'),
    target: targetLangCode(job && (job.targetLang || job.quality)),
  });

  const retryReason = (job, jobs = []) => {
    const isLocalOrigin = String(job.videoId || '').startsWith('loc_') || job.origin === 'local';
    if ((!isLocalOrigin && !job.url?.trim()) || !job.videoId?.trim() || !job.quality?.trim()) {
      return 'Thiếu URL, mã video hoặc ngôn ngữ đích';
    }
    if (jobs.some((other) => other.id !== job.id && other.kind === 'translate' && other.videoId === job.videoId && ['queued', 'downloading', 'uploading'].includes(other.status))) return 'Video này đang được dịch';
    return '';
  };

  const parseStep = (text) => {
    const match = String(text || '').match(/(?:batch|chunk|đoạn|segment|cue|bước)\s*(\d+)\s*\/\s*(\d+)/i);
    if (!match) return null;
    return { step: Number(match[1]), total: Number(match[2]) };
  };

  const progressText = (text) => {
    const match = String(text || '').match(/(?:batch|chunk|đoạn|segment|cue|bước)\s*(\d+)\s*\/\s*(\d+)(?:\s*\((\d+)%\))?/i);
    if (!match) return '';
    return `Đang dịch đoạn ${match[1]}/${match[2]}${match[3] ? ` (${match[3]}%)` : ''}`;
  };

  const progressInfo = (job) => {
    const pct = Number(job && job.progress);
    if (Number.isFinite(pct) && pct > 0 && pct <= 100) return { hasPct: true, pct: Math.round(pct) };
    return { hasPct: false, pct: 0 };
  };

  const SUBTITLE_STAGE_CODES = new Set([
    'checking_sub_lang',
    'sub_preparing',
    'sub_ocr',
    'sub_whisper',
    'sub_translating',
    'embedding_subs',
    'sub_skipped_same_lang',
  ]);

  const SUBTITLE_PCT_CODES = new Set([
    'sub_preparing',
    'sub_ocr',
    'sub_whisper',
    'sub_translating',
  ]);

  const cloudPhaseInfo = (job) => {
    const j = job || {};
    const status = String(j.status || '').toLowerCase();
    const rawPhase = String(j.phase || '').toLowerCase();
    const rawErrPhase = String(j.errorPhase || '').toLowerCase();
    const rawStep = String(j.step || '').trim();
    const stageCode = String(j.stageCode || '').toLowerCase();
    const decision = String(j.subtitleDecision || '').toLowerCase();
    const rawMode = String(j.subtitleMode || j.configSnapshot?.subtitleMode || '').toLowerCase();

    const hasSubtitleSignal =
      rawPhase === 'subtitle'
      || rawErrPhase === 'subtitle'
      || SUBTITLE_STAGE_CODES.has(stageCode)
      || (Boolean(decision) && decision !== 'skipped_by_mode');

    const totalSteps = rawMode === 'skip'
      ? 2
      : rawMode === 'always'
        ? 3
        : (hasSubtitleSignal ? 3 : 2);
    const hasSubtitleStep = totalSteps === 3;

    const isUpload = status === 'uploading'
      || rawErrPhase === 'upload'
      || rawPhase === 'upload'
      || (status !== 'downloading' && (rawStep === '3/3' || (totalSteps === 2 && rawStep === '2/2')));
    const isSubtitle = !isUpload && (
      (status === 'downloading' && (rawPhase === 'subtitle' || SUBTITLE_STAGE_CODES.has(stageCode)))
      || (status !== 'downloading' && (rawErrPhase === 'subtitle' || rawPhase === 'subtitle' || SUBTITLE_STAGE_CODES.has(stageCode)))
    );
    const isMerging = !isUpload && !isSubtitle && status === 'downloading' && stageCode === 'merging';
    const phase = isUpload ? 'upload' : isSubtitle ? 'subtitle' : isMerging ? 'merging' : 'download';

    const stepNum = totalSteps === 2
      ? (isUpload ? 2 : 1)
      : (isUpload ? 3 : isSubtitle ? 2 : 1);
    const stepLabel = `Bước ${stepNum}/${totalSteps}`;

    let pct = 0;
    if (status === 'done') {
      pct = 100;
    } else if (status !== 'queued') {
      const hasPhasePct = j.phaseProgress !== undefined && j.phaseProgress !== null && Number.isFinite(Number(j.phaseProgress));
      const rawPct = hasPhasePct ? Number(j.phaseProgress) : Number(j.progress);
      pct = Number.isFinite(rawPct) ? Math.max(0, Math.min(100, Math.round(rawPct))) : 0;
    }

    const retrying = Boolean(j.retrying) || stageCode === 'retrying';
    const errorPhase = ['download', 'subtitle', 'upload'].includes(rawErrPhase)
      ? rawErrPhase
      : (phase === 'upload' ? 'upload' : phase === 'subtitle' ? 'subtitle' : 'download');

    let subtitleSubStage = null;
    if (stageCode === 'checking_sub_lang') subtitleSubStage = 'checking';
    else if (stageCode === 'sub_preparing') subtitleSubStage = 'preparing';
    else if (stageCode === 'sub_ocr') subtitleSubStage = 'ocr';
    else if (stageCode === 'sub_whisper') subtitleSubStage = 'whisper';
    else if (stageCode === 'sub_translating') subtitleSubStage = 'translating';
    else if (stageCode === 'embedding_subs') subtitleSubStage = 'muxing';
    else if (stageCode === 'sub_skipped_same_lang' || decision === 'skipped_same_lang') subtitleSubStage = 'skipped';

    const subtitleHasPct = SUBTITLE_PCT_CODES.has(stageCode)
      || (stageCode === 'embedding_subs' && pct > 0 && pct < 99);

    const terminalErr = status === 'error';
    const terminalCancel = status === 'cancelled';

    const dlSeg = (() => {
      if (stepNum > 1 || status === 'done') return { id: 'download', label: 'Tải', state: 'done', pct: 100, indeterminate: false, badge: '✓' };
      if (terminalErr) return { id: 'download', label: 'Tải', state: 'error', pct: Math.max(12, pct), indeterminate: false, badge: `✕ ${pct}%` };
      if (terminalCancel) return { id: 'download', label: 'Tải', state: 'cancelled', pct, indeterminate: false, badge: `Dừng ${pct}%` };
      if (status === 'queued') return { id: 'download', label: 'Tải', state: 'pending', pct: 0, indeterminate: false, badge: '—' };
      const activePct = isMerging ? 99 : pct;
      return { id: 'download', label: 'Tải', state: retrying ? 'retrying' : 'active', pct: activePct, indeterminate: isMerging, badge: `${activePct}%` };
    })();

    const subSeg = (() => {
      if (!hasSubtitleStep) return null;
      if (status === 'done' || stepNum > 2) {
        if (decision === 'skipped_same_lang' || stageCode === 'sub_skipped_same_lang') {
          return { id: 'subtitle', label: 'Phụ đề', state: 'skipped', pct: 100, indeterminate: false, badge: '⏭ Bỏ qua' };
        }
        if (decision === 'embed_failed' || decision === 'failed_fallback') {
          return { id: 'subtitle', label: 'Phụ đề', state: 'warn', pct: 100, indeterminate: false, badge: '⚠ Lỗi sub' };
        }
        return { id: 'subtitle', label: 'Phụ đề', state: 'done', pct: 100, indeterminate: false, badge: '✓' };
      }
      if (stepNum < 2 || status === 'queued') {
        return { id: 'subtitle', label: 'Phụ đề', state: 'pending', pct: 0, indeterminate: false, badge: '—' };
      }
      if (terminalErr) {
        const badge = subtitleHasPct && pct > 0 ? `✕ ${pct}%` : '✕ Lỗi';
        return { id: 'subtitle', label: 'Phụ đề', state: 'error', pct: Math.max(12, pct), indeterminate: false, badge };
      }
      if (terminalCancel) {
        const badge = subtitleHasPct && pct > 0 ? `Dừng ${pct}%` : 'Đã dừng';
        return { id: 'subtitle', label: 'Phụ đề', state: 'cancelled', pct: subtitleHasPct ? pct : 30, indeterminate: false, badge };
      }
      if (subtitleSubStage === 'checking') {
        return { id: 'subtitle', label: 'Phụ đề', state: 'active', pct: 100, indeterminate: true, badge: 'Kiểm tra' };
      }
      if (subtitleSubStage === 'muxing') {
        return { id: 'subtitle', label: 'Phụ đề', state: 'active', pct: 99, indeterminate: true, badge: '99%' };
      }
      if (subtitleSubStage === 'skipped') {
        return { id: 'subtitle', label: 'Phụ đề', state: 'skipped', pct: 100, indeterminate: false, badge: '⏭ Bỏ qua' };
      }
      const badge = subtitleHasPct ? `${pct}%` : 'Chuẩn bị';
      return {
        id: 'subtitle',
        label: 'Phụ đề',
        state: retrying ? 'retrying' : 'active',
        pct: subtitleHasPct ? pct : 100,
        indeterminate: !subtitleHasPct,
        badge,
      };
    })();

    const ulSeg = (() => {
      const ulStep = totalSteps;
      if (status === 'done') return { id: 'upload', label: 'Upload', state: 'done', pct: 100, indeterminate: false, badge: '✓' };
      if (stepNum < ulStep || status === 'queued') return { id: 'upload', label: 'Upload', state: 'pending', pct: 0, indeterminate: false, badge: '—' };
      if (terminalErr) return { id: 'upload', label: 'Upload', state: 'error', pct: Math.max(12, pct), indeterminate: false, badge: `✕ ${pct}%` };
      if (terminalCancel) return { id: 'upload', label: 'Upload', state: 'cancelled', pct, indeterminate: false, badge: `Dừng ${pct}%` };
      return { id: 'upload', label: 'Upload', state: retrying ? 'retrying' : 'active', pct, indeterminate: false, badge: `${pct}%` };
    })();

    const segments = subSeg ? [dlSeg, subSeg, ulSeg] : [dlSeg, ulSeg];

    return {
      phase,
      stepNum,
      totalSteps,
      hasSubtitleStep,
      stepLabel,
      pct,
      retrying,
      errorPhase,
      subtitleSubStage,
      subtitleHasPct,
      segments,
    };
  };

  const STAGE_CODE_LABELS = {
    queued: 'Đang chờ trong hàng đợi',
    starting: 'Đang khởi tạo…',
    downloading: 'Đang tải video…',
    merging: 'Đang ghép video & âm thanh…',
    checking_sub_lang: 'Đang kiểm tra ngôn ngữ phụ đề…',
    sub_preparing: 'Đang chuẩn bị phụ đề…',
    sub_ocr: 'Đang nhận diện OCR…',
    sub_whisper: 'Đang nhận diện giọng nói…',
    sub_translating: 'Đang dịch phụ đề…',
    sub_skipped_same_lang: 'Đã bỏ qua phụ đề (cùng ngôn ngữ)',
    embedding_subs: 'Đang gắn phụ đề vào video…',
    uploading: 'Đang tải lên Drive…',
    saved: 'Đã lưu lên Drive',
    translate_start: 'Đang bắt đầu dịch…',
    translate_done: 'Đã dịch xong',
    failed: 'Thất bại',
    cancelled: 'Đã huỷ',
  };

  const sortLabel = (sort) => {
    const found = SORTS.find((option) => option.id === sort);
    return found ? found.label : SORTS[0].label;
  };

  const translateStageText = (job, sub = null) => {
    if (!job) return '';
    const key = statusKey(job);
    const kind = job.kind || 'cloud';
    if (kind === 'translate' && key === 'done') {
      // Real count only; no "Đã dịch xong" fallback (badge already says Hoàn tất).
      const count = Number(sub?.lineCount ?? job.lineCount);
      return Number.isFinite(count) && count > 0 ? `Đã dịch ${count} dòng` : '';
    }
    if (key === 'error') return STAGE_CODE_LABELS.failed;
    if (key === 'cancelled') return STAGE_CODE_LABELS.cancelled;

    const raw = String(job.stageText || '').trim();
    // Live progress text outranks a stale stageCode left behind by text-only job updates.
    if (key === 'running') {
      const progress = progressText(raw);
      if (progress) return progress;
    }

    const code = String(job.stageCode || '').trim();
    if (code && STAGE_CODE_LABELS[code]) return STAGE_CODE_LABELS[code];

    if (!raw) {
      if (key === 'queued') return STAGE_CODE_LABELS.queued;
      if (key === 'done') return STAGE_CODE_LABELS.saved;
      return STAGE_CODE_LABELS.downloading;
    }
    if (/^queued\.{0,3}$/i.test(raw)) return STAGE_CODE_LABELS.queued;
    if (/^starting\.{0,3}$/i.test(raw)) return STAGE_CODE_LABELS.starting;
    if (/^downloading(?:\s+video)?\.{0,3}$/i.test(raw)) return STAGE_CODE_LABELS.downloading;
    if (/^merging\.{0,3}$/i.test(raw)) return STAGE_CODE_LABELS.merging;
    if (/^uploading\.{0,3}$/i.test(raw)) return STAGE_CODE_LABELS.uploading;
    if (/^embedding\s+subtitles?\.{0,3}$/i.test(raw)) return STAGE_CODE_LABELS.embedding_subs;
    if (/^saved(?:\s+to\s+drive)?$/i.test(raw)) return STAGE_CODE_LABELS.saved;
    if (/^starting\s+translation\.{0,3}$/i.test(raw)) return STAGE_CODE_LABELS.translate_start;
    if (/^cancelled$/i.test(raw)) return STAGE_CODE_LABELS.cancelled;
    if (/^(?:failed|error)$/i.test(raw)) return STAGE_CODE_LABELS.failed;
    const progress = progressText(raw);
    if (progress) return progress;
    return raw;
  };

  const filterCounts = (jobs = [], translations = [], savedCount = 0) => {
    const subs = Array.isArray(translations) ? translations : [];
    const list = Array.isArray(jobs) ? jobs : [];
    const cloud = list.filter((j) => (j.kind || 'cloud') !== 'translate').length;
    const activeOrFailedTranslateJobs = list.filter(
      (j) => (j.kind || 'cloud') === 'translate' && j.status !== 'done',
    ).length;
    const translate = activeOrFailedTranslateJobs + subs.length;
    return {
      all: cloud + translate,
      cloud,
      translate,
      library: Math.max(0, Number(savedCount) || 0),
    };
  };

  const tierJobs = (jobs = [], sort = 'newest') => {
    const sorted = sortJobs(jobs, sort);
    const active = [];
    const queued = [];
    const errorOrCancelled = [];
    const done = [];
    for (const job of sorted) {
      const k = statusKey(job);
      if (k === 'running') active.push(job);
      else if (k === 'done') done.push(job);
      else if (sort === 'newest' && k === 'queued') queued.push(job);
      else errorOrCancelled.push(job);
    }
    if (sort === 'newest' && queued.length > 1) {
      queued.sort((a, b) => createdMs(a) - createdMs(b));
    }
    const queuedAndError = sort === 'newest'
      ? [...queued, ...errorOrCancelled]
      : errorOrCancelled;
    return { active, queuedAndError, done };
  };

  const syncProgressAnimations = (root) => {
    for (const bar of root?.querySelectorAll?.('.progress-running') || []) {
      for (const animation of bar.getAnimations?.({ subtree: true }) || []) {
        if (animation.animationName === 'barFlow') animation.startTime = 0;
      }
    }
  };

  return {
    SORTS,
    STAGE_CODE_LABELS,
    statusKey,
    syncProgressAnimations,
    statusMeta,
    cloudConfigError,
    sortJobs,
    groupByStatus,
    activeJob,
    queuedItems,
    queuedCount,
    queuePosition,
    relativeTime,
    targetLangCode,
    langPair,
    retryReason,
    parseStep,
    progressInfo,
    cloudPhaseInfo,
    sortLabel,
    translateStageText,
    filterCounts,
    tierJobs,
  };
})();

if (typeof module !== 'undefined') module.exports = TranslateQueue;
