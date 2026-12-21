const GalleryView = (() => {
  const popoverPosition = (rect, bounds, width, height) => ({
    left: Math.max(12, Math.min(rect.right - bounds.width, width - bounds.width - 12)),
    top: rect.bottom + 6 + bounds.height <= height - 12
      ? rect.bottom + 6 : Math.max(12, rect.top - bounds.height - 6),
  });
  const FILTERS = [
    { id: 'all', label: 'Tất cả' },
    { id: 'nosub', label: 'Chưa có sub' },
    { id: 'progress', label: 'Đang xem dở' },
    { id: 'vietsub', label: 'Có Vietsub' },
    { id: 'ocr', label: 'OCR Hardsub' },
    { id: 'local', label: 'Sẵn sàng offline' },
    { id: 'imported', label: 'Nhập từ máy tính' },
  ];

  const ico = (name, cls = 'ui-ico') => (typeof AppIcons !== 'undefined' && AppIcons.svg ? AppIcons.svg(name, cls) : '');

  const FALLBACK_THUMB_SVG = `
    <svg class="gal-thumb-fallback" viewBox="0 0 320 180" xmlns="http://www.w3.org/2000/svg" aria-hidden="true">
      <defs>
        <linearGradient id="galFallGrad" x1="0" y1="0" x2="1" y2="1">
          <stop offset="0%" stop-color="#141414"/>
          <stop offset="100%" stop-color="#242424"/>
        </linearGradient>
      </defs>
      <rect width="320" height="180" fill="url(#galFallGrad)"/>
      <circle cx="160" cy="90" r="24" fill="#ffffff" fill-opacity="0.10" stroke="rgba(255,255,255,0.28)" stroke-width="1.5"/>
      <polygon points="154,80 172,90 154,100" fill="#f1f1f1"/>
    </svg>`;

  const isSameLangVerdict = (verdict) => verdict === 'target_hardsub' || verdict === 'target_audio';

  const isBlockedError = (errText) => {
    const s = String(errText || '').toLowerCase();
    return s.includes('whisper') && (s.includes('install') || s.includes('cài') || s.includes('api key') || s.includes('disabled'))
      || s.includes('api key') && s.includes('required')
      || s.includes('chưa cài')
      || s.includes('not installed');
  };

  function createController({
    container,
    getServerBase = () => 'http://127.0.0.1:4873',
    getLibraryMeta = () => ({ series: {} }),
    getTranslateJob = () => null,
    getAllTranslateJobs = () => [],
    getToolReadiness = () => ({ ocrReady: true, whisperReady: false }),
    onPlayVideo,
    onPlayVideoList,
    onDownloadVideo,
    getDownloadState = () => ({}),
    onResolveConflict,
    onRevealLocal,
    onOpenOcrReview,
    onOpenTranslate,
    onCreateSubtitle,
    onCreateSubtitleBatch,
    onProbeLanguages,
    onCancelTranslateJob,
    onRetryTranslateJob,
    onRetranslate,
    onReocr,
    onRewhisper,
    onExportSrt,
    onDeleteSubtitle,
    onRestoreCloudSub,
    onOpenQueue,
    onOpenAiSettings,
    onOpenSeries,
    onToggleVideoInPlaylist,
    onCreatePlaylistWithVideos,
    onSyncDrive,
    escapeHtml = (s) => String(s || '').replace(/[&<>"']/g, (m) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[m])),
  }) {
    let activeFilter = 'all';
    let searchQuery = '';
    let activeSort = 'recent_watched';
    let latestItems = [];
    let shellMounted = false;
    let lastHeroSig = '';
    let lastQueueStripSig = '';
    let lastToolbarSig = '';
    let lastEmptySig = '';
    let popoverVideoId = null;
    let popoverNewName = '';
    let moreMenuVideoId = null;
    let armedDeleteFile = null;
    let multiSelectMode = false;
    let selectedVideoIds = new Set();
    let multiPlName = '';
    let showMultiAppendMenu = false;
    const probingIds = new Set();
    let batchModalOpen = false;
    let batchTriggerSelector = null;
    let batchTargetIds = [];
    let batchMode = 'auto';
    let batchForceSameLang = false;
    let batchIncludeExisting = false;
    let batchProbing = false;

    const isSubRunning = (item) => ['queued', 'running', 'downloading', 'uploading'].includes(String(getTranslateJob(item.videoId)?.status || '').toLowerCase());
    const lockedMenuActions = new Set(['retranslate', 'reocr', 'rewhisper', 'force-auto', 'create-auto', 'create-ocr', 'create-whisper', 'restore-cloud']);

    const resolveSubState = (item) => {
      const vid = item.videoId;
      if (probingIds.has(vid)) return 'probing';
      const tJob = getTranslateJob ? getTranslateJob(vid) : null;
      const status = String(tJob?.status || '').toLowerCase();
      if (status === 'running' || status === 'downloading' || status === 'uploading') return 'running';
      if (status === 'queued') return 'queued';
      if (item.subCache) return 'done';
      if (item.hasSub === true) return 'cloud_only_sub';
      const verdict = item.langProbe?.verdict;
      if (verdict === 'target_hardsub' || (status === 'done' && tJob?.subtitleDecision === 'skipped_same_lang')) {
        return 'same_hardsub';
      }
      if (verdict === 'target_audio') return 'same_audio';
      if (status === 'error') {
        return isBlockedError(tJob?.error) ? 'blocked' : 'error';
      }
      if (verdict === 'uncertain') return 'uncertain';
      return 'nosub';
    };

    const isNoSubBacklog = (item) => {
      if (isSubRunning(item)) return false;
      const st = resolveSubState(item);
      return st === 'nosub' || st === 'uncertain' || st === 'error' || st === 'blocked';
    };

    const countByFilter = (items) => {
      const counts = { all: items.length, nosub: 0, progress: 0, vietsub: 0, ocr: 0, local: 0, imported: 0 };
      for (const item of items) {
        const pos = Number(item.playback?.positionSec || 0);
        if (pos > 0 && !item.playback?.completed) counts.progress += 1;
        if (item.hasSub === true || item.subCache) counts.vietsub += 1;
        if (isNoSubBacklog(item)) counts.nosub += 1;
        if (String(item.subCache?.source || '').includes('ocr')) counts.ocr += 1;
        if (item.localPath) counts.local += 1;
        if (item.origin === 'local') counts.imported += 1;
      }
      return counts;
    };

    const cardSignature = (item, thumbUrl) => {
      const meta = getLibraryMeta ? getLibraryMeta() : null;
      const activePls = Object.values(meta?.series || {}).filter((s) => s && !s.deleted);
      const plSig = popoverVideoId === item.videoId
        ? activePls.map((p) => `${p.id}:${p.title}:${(p.episodes || []).length}:${(p.episodes || []).some((e) => e.videoId === item.videoId) ? 1 : 0}`)
        : (item.seriesRefs || []).map((r) => r.id);
      const tJob = getTranslateJob ? getTranslateJob(item.videoId) : null;
      const tSig = tJob
        ? `${tJob.id}:${tJob.status}:${tJob.progress}:${tJob.stageCode}:${tJob.stageText}:${tJob.error || ''}:${tJob.subtitleDecision || ''}`
        : '';
      return JSON.stringify([
        thumbUrl,
        item.title,
        item.channelFolder,
        item.size,
        item.durationSec,
        item.hasSub,
        item.subCache?.fileName || '',
        item.langProbe?.verdict || '',
        item.langProbe?.probedAt || '',
        probingIds.has(item.videoId) ? 1 : 0,
        tSig,
        getDownloadState(item.videoId),
        item.localPath ? 1 : 0,
        item.origin,
        item.pendingCount,
        item.subCache?.source || '',
        Math.floor(Number(item.playback?.positionSec || 0)),
        Boolean(item.playback?.completed),
        plSig,
        popoverVideoId === item.videoId ? 1 : 0,
        moreMenuVideoId === item.videoId ? 1 : 0,
        multiSelectMode ? 1 : 0,
        selectedVideoIds.has(item.videoId) ? 1 : 0,
      ]);
    };

    const buildInlineStateHtml = (item, subState, tJob) => {
      if (subState === 'probing') {
        return `
          <div class="card-inline-state probing" role="status">
            <div class="cis-row">
              <span class="cis-label">Quét mẫu 6 khung OCR → Whisper 30s…</span>
              <span class="cis-pct">Kiểm tra</span>
            </div>
            <div class="cis-tracks">
              <div class="cis-bar"><span class="probe" style="width:58%"></span></div>
            </div>
          </div>`;
      }
      if (subState === 'same_hardsub' || subState === 'same_audio') {
        const reason = item.langProbe?.detail
          || tJob?.subtitleReason
          || (subState === 'same_hardsub'
            ? 'Đã có chữ tiếng Việt trên hình · Không cần dịch AI'
            : 'Giọng nói đã là tiếng Việt · Đã tạm bỏ qua dịch');
        return `
          <div class="card-inline-state samelang" role="status">
            <span class="cis-label" data-tooltip="${escapeHtml(reason)}" data-tooltip-sub="Chỉ là gợi ý tiết kiệm AI · Bấm Vẫn tạo sub nếu muốn tạo file rời">${escapeHtml(reason)}</span>
          </div>`;
      }
      if (subState === 'uncertain') {
        const reason = item.langProbe?.detail || 'Mẫu thử ít lời thoại · Chưa rõ ngôn ngữ';
        return `
          <div class="card-inline-state uncertain" role="status">
            <span class="cis-label" data-tooltip="${escapeHtml(reason)}" data-tooltip-sub="Bấm Vẫn tạo sub để quét toàn bộ video">${escapeHtml(reason)}</span>
          </div>`;
      }
      if (subState === 'running') {
        const tracks = Array.isArray(tJob?.tracks) ? tJob.tracks : [];
        const ocrTrack = tracks.find((t) => t.id === 'ocr');
        const trTrack = tracks.find((t) => t.id === 'translate');
        const pct = Math.max(0, Math.min(100, Math.round(Number(tJob?.progress) || 0)));
        const ocrPct = ocrTrack && Number(ocrTrack.totalMs) > 0
          ? Math.min(100, Math.round(((Number(ocrTrack.processedMs) || 0) / Number(ocrTrack.totalMs)) * 100))
          : pct;
        const trPct = trTrack && Number(trTrack.totalMs) > 0
          ? Math.min(100, Math.round(((Number(trTrack.processedMs) || 0) / Number(trTrack.totalMs)) * 100))
          : pct;
        const stepText = tJob?.stageText || (pct > 0 ? `Đang tạo phụ đề ${pct}%` : 'Đang chuẩn bị…');
        return `
          <div class="card-inline-state running" role="status">
            <div class="cis-row">
              <span class="cis-label">${escapeHtml(stepText)}</span>
              <span class="cis-pct">Xem trước được</span>
            </div>
            <div class="cis-tracks">
              ${ocrTrack ? `<div class="cis-bar" title="Tiến độ OCR"><span class="ocr" style="width:${ocrPct}%"></span></div>` : ''}
              <div class="cis-bar" title="Tiến độ dịch AI"><span class="tr" style="width:${trPct}%"></span></div>
            </div>
          </div>`;
      }
      if (subState === 'queued') {
        return `
          <div class="card-inline-state queued" role="status">
            <div class="cis-row">
              <span class="cis-label">Đang chờ trong Đường dịch chung…</span>
              <span class="cis-pct">${item.localPath ? 'Offline' : 'Drive'}</span>
            </div>
          </div>`;
      }
      if (subState === 'blocked') {
        const msg = tJob?.error || 'Cần cài công cụ Whisper hoặc API Key để tiếp tục';
        return `
          <div class="card-inline-state blocked" role="alert">
            <span class="cis-label" data-tooltip="${escapeHtml(msg)}" data-tooltip-sub="Mở tab AI & Dịch sub để hoàn tất cài đặt">${escapeHtml(msg)}</span>
          </div>`;
      }
      if (subState === 'error') {
        const msg = tJob?.error || 'Tạo phụ đề thất bại';
        return `
          <div class="card-inline-state error" role="alert">
            <span class="cis-label" data-tooltip="${escapeHtml(msg)}" data-tooltip-sub="Bấm Thử lại để chạy tiếp từ đoạn dở dang">${escapeHtml(msg)}</span>
          </div>`;
      }
      return '';
    };

    const buildCardHtml = (item, thumbUrl) => {
      const vid = item.videoId;
      const subState = resolveSubState(item);
      const tJob = getTranslateJob ? getTranslateJob(vid) : null;
      const { progress, error, conflict, outcome } = getDownloadState(vid) || {};
      const pctDownload = Math.max(0, Math.min(100, Math.round(Number(progress?.percent) || 0)));
      const downloadStatus = progress
        ? `<div class="gal-download-status" role="status">Đang tải ${pctDownload}%<progress max="100" value="${pctDownload}" aria-label="Tiến độ tải video"></progress></div>`
        : error ? `<div class="gal-download-status" role="alert">${escapeHtml(error.message || 'Lỗi tải về')}</div>`
          : conflict ? `<div class="gal-download-status" role="alert">Đã có tệp cùng tên. Chọn cách xử lý:<div class="gal-conflict-actions"><button type="button" data-gal-resolve="overwrite" data-gal-vid="${escapeHtml(vid)}">Ghi đè</button><button type="button" data-gal-resolve="keep_both" data-gal-vid="${escapeHtml(vid)}">Giữ cả hai</button><button type="button" data-gal-resolve="skip" data-gal-vid="${escapeHtml(vid)}">Bỏ qua</button></div></div>`
            : outcome?.justCompleted ? '<div class="gal-download-status" role="status">Đã tải về máy</div>' : '';
      const durText = CloudLibrary.formatDuration(item.durationSec);
      const sizeText = CloudLibrary.formatBytes(item.size);
      const pos = Number(item.playback?.positionSec || 0);
      const dur = Number(item.playback?.durationSec || item.durationSec || 0);
      const pct = dur > 0 ? Math.min(100, Math.round((pos / dur) * 100)) : 0;
      const isDone = Boolean(item.playback?.completed) || pct >= 92;

      const meta = getLibraryMeta ? getLibraryMeta() : null;
      const activePls = Object.values(meta?.series || {}).filter((s) => s && !s.deleted);
      const savedCount = activePls.length
        ? activePls.filter((p) => (p.episodes || []).some((e) => e.videoId === vid)).length
        : (item.seriesRefs?.length || 0);
      const isPopOpen = popoverVideoId === vid;
      const isChecked = selectedVideoIds.has(vid);

      const badges = [];
      let longBadge = false;
      if (subState === 'done') {
        badges.push('<span class="m-badge vietsub">Vietsub</span>');
        if (String(item.subCache?.source || '').includes('ocr')) {
          badges.push('<span class="m-badge ocr">OCR</span>');
        }
        if (item.pendingCount > 0) {
          badges.push(`<span class="m-badge warn">Cần duyệt ${item.pendingCount}</span>`);
        }
      } else if (subState === 'probing') {
        longBadge = true;
        badges.push('<span class="m-badge probing">Đang kiểm tra ngôn ngữ</span>');
      } else if (subState === 'same_hardsub') {
        longBadge = true;
        badges.push('<span class="m-badge samelang">✓ Đã có sub Việt trên hình</span>');
      } else if (subState === 'same_audio') {
        longBadge = true;
        badges.push('<span class="m-badge samelang">✓ Đã là tiếng Việt</span>');
      } else if (subState === 'uncertain') {
        longBadge = true;
        badges.push('<span class="m-badge uncertain">? Chưa rõ</span>');
      } else if (subState === 'cloud_only_sub') {
        longBadge = true;
        badges.push('<span class="m-badge cloudsub">Vietsub (Cloud)</span>');
      } else if (subState === 'running') {
        const pctRun = Math.max(0, Math.min(100, Math.round(Number(tJob?.progress) || 0)));
        badges.push(`<span class="m-badge live">Đang tạo ${pctRun}%</span>`);
      } else if (subState === 'queued') {
        badges.push('<span class="m-badge queued">Đang chờ</span>');
      } else if (subState === 'blocked') {
        badges.push('<span class="m-badge warn">Cần cài tool</span>');
      } else if (subState === 'error') {
        badges.push('<span class="m-badge err">Lỗi dịch</span>');
      } else if (item.hasSub === false || !item.subCache) {
        badges.push('<span class="m-badge nosub">Chưa có sub</span>');
      }

      if (item.origin === 'local' && !longBadge && badges.length < 3) {
        badges.push('<span class="m-badge imported">Nhập từ máy</span>');
      }
      if (item.localPath && !longBadge && badges.length < 3) {
        badges.push('<span class="m-badge local">✓ Offline</span>');
      }

      let resumeLabel = '';
      if (isDone && pos > 0) {
        resumeLabel = '<span class="thumb-resume-label">✓ Đã xem xong</span>';
      } else if (pos > 3) {
        resumeLabel = `<span class="thumb-resume-label">Tiếp tục ${TheaterPlayer.formatTime(pos)}</span>`;
      }

      const progressBar = pos > 3
        ? `<div class="resume-track"><div class="resume-fill${isDone ? ' done' : ''}" style="width:${isDone ? 100 : pct}%"></div></div>`
        : '';

      const playBtnLabel = pos > 3 && !isDone ? '▶ Tiếp' : '▶ Xem';

      let ctxBtn = '';
      if (subState === 'nosub') {
        const srcHint = item.localPath
          ? 'Quét nhanh ngôn ngữ trên file Offline rồi tự tạo Vietsub'
          : 'Stream trực tiếp từ Google Drive — không cần tải MP4 về máy';
        ctxBtn = `<button class="cf-ctx-btn create-sub" type="button" data-gal-create-sub="${escapeHtml(vid)}" data-tooltip="Kiểm tra ngôn ngữ &amp; tạo phụ đề tiếng Việt" data-tooltip-sub="${escapeHtml(srcHint)}">✦ Tạo sub</button>`;
      } else if (subState === 'probing') {
        ctxBtn = `<button class="cf-ctx-btn probe-pill" type="button" disabled>Kiểm tra…</button>`;
      } else if (subState === 'same_hardsub' || subState === 'same_audio') {
        ctxBtn = `<button class="cf-ctx-btn force-anyway" type="button" data-gal-force-sub="${escapeHtml(vid)}" data-tooltip="Bỏ qua gợi ý trùng ngôn ngữ — vẫn tạo file phụ đề rời" data-tooltip-sub="Hữu ích khi muốn xuất .srt hoặc đoạn sau có ngoại ngữ">Vẫn tạo sub</button>`;
      } else if (subState === 'uncertain') {
        ctxBtn = `<button class="cf-ctx-btn create-sub" type="button" data-gal-force-sub="${escapeHtml(vid)}" data-tooltip="Chạy tạo phụ đề đầy đủ cho toàn bộ video">✦ Vẫn tạo sub</button>`;
      } else if (subState === 'running') {
        const pctRun = Math.max(0, Math.min(100, Math.round(Number(tJob?.progress) || 0)));
        ctxBtn = `<button class="cf-ctx-btn running-pill" type="button" data-gal-open-queue="${escapeHtml(vid)}" data-tooltip="Đang tạo phụ đề (${pctRun}%) · Bấm để mở Hàng chờ">Đang tạo ${pctRun}%</button>`;
      } else if (subState === 'queued') {
        ctxBtn = `<button class="cf-ctx-btn running-pill" type="button" data-gal-open-queue="${escapeHtml(vid)}" data-tooltip="Đang chờ trong Đường dịch chung">Đang chờ</button>`;
      } else if (subState === 'blocked') {
        ctxBtn = `<button class="cf-ctx-btn fix-block" type="button" data-gal-fix-block="${escapeHtml(vid)}" data-tooltip="Mở cài đặt AI &amp; Dịch sub để cài công cụ còn thiếu">⚙ Cài đặt</button>`;
      } else if (subState === 'error') {
        ctxBtn = `<button class="cf-ctx-btn retry-err" type="button" data-gal-retry-sub="${escapeHtml(tJob?.id || '')}" data-gal-vid="${escapeHtml(vid)}" data-tooltip="Thử lại từ bước đang dở">↻ Thử lại</button>`;
      } else if (subState === 'cloud_only_sub') {
        ctxBtn = `<button class="cf-ctx-btn create-sub" type="button" data-gal-restore-sub="${escapeHtml(vid)}" data-tooltip="Tải file phụ đề có sẵn từ _ytcs_subtitles trên Drive về máy">☁ Tải sub</button>`;
      } else if (item.pendingCount > 0 && item.subCache?.fileName) {
        ctxBtn = `<button class="cf-ctx-btn review-ocr" type="button" data-gal-ocr="${escapeHtml(item.subCache.fileName)}" data-tooltip="Duyệt &amp; sửa ${item.pendingCount} câu OCR nghi ngờ">✎ Duyệt ${item.pendingCount}</button>`;
      } else {
        ctxBtn = `<button class="cf-ctx-btn${savedCount ? ' in-pl' : ''}" type="button" data-gal-pl-pop="${escapeHtml(vid)}" data-tooltip="Lưu hoặc gỡ khỏi Playlist">${savedCount ? `✓ List (${savedCount})` : '+ Playlist'}</button>`;
      }

      let thirdBtn = '';
      if ((subState === 'running' || subState === 'queued') && tJob?.id) {
        thirdBtn = `<button class="cf-icon-btn cancel-act" type="button" data-gal-cancel-sub="${escapeHtml(tJob.id)}" aria-label="Huỷ tạo phụ đề" data-tooltip="Huỷ tạo phụ đề">${ico('close')}</button>`;
      } else if (item.localPath) {
        thirdBtn = `<button class="cf-icon-btn is-local" type="button" data-gal-reveal="${escapeHtml(item.localPath)}" aria-label="Mở trong Finder" data-tooltip="Đã lưu trên máy · Mở trong Finder">${ico('folder')}</button>`;
      } else if (item.remotePath) {
        thirdBtn = `<button class="cf-icon-btn" type="button" data-gal-dl="${escapeHtml(vid)}"${progress || conflict ? ' disabled' : ''} aria-label="${error ? 'Thử lại tải' : 'Lưu MP4 về máy'}" data-tooltip="${error ? 'Thử lại tải video về máy' : 'Lưu video MP4 gốc từ Google Drive về máy'}">${error ? '↻' : ico('download')}</button>`;
      }

      const moreBtn = `<button class="cf-icon-btn" type="button" data-gal-more="${escapeHtml(vid)}" aria-haspopup="menu" aria-expanded="${moreMenuVideoId === vid ? 'true' : 'false'}" aria-label="Thao tác khác" data-tooltip="Thao tác phụ đề &amp; video">⋯</button>`;

      const popoverHtml = isPopOpen
        ? `
          <div class="save-pl-popover" popover="manual" role="dialog" aria-label="Lưu vào Playlist">
            <div class="spp-head">
              <span>Lưu vào Playlist</span>
              <button class="btn-ghost btn-xs" style="height:22px;padding:0 6px;" type="button" data-gal-pop-close>✕</button>
            </div>
            <div class="spp-list">
              ${activePls.length
                ? activePls.map((pl) => {
                    const has = (pl.episodes || []).some((e) => e.videoId === vid);
                    return `
                      <label class="spp-item${has ? ' checked' : ''}">
                        <span class="spp-item-left">
                          <input type="checkbox" data-gal-pop-toggle="${escapeHtml(pl.id)}" data-gal-pop-vid="${escapeHtml(vid)}"${has ? ' checked' : ''} />
                          <span class="spp-item-title">${escapeHtml(pl.title)}</span>
                        </span>
                        <span class="spp-item-cnt">${pl.episodes?.length || 0}</span>
                      </label>`;
                  }).join('')
                : '<p class="empty" style="padding:6px 4px;">Chưa có Playlist nào. Tạo mới bên dưới.</p>'}
            </div>
            <div class="spp-create-row">
              <input id="galPopNewInput" class="spp-input" type="text" value="${escapeHtml(popoverNewName)}" placeholder="+ Tạo Playlist mới..." />
              <button class="btn-primary btn-xs" type="button" data-gal-pop-create="${escapeHtml(vid)}">Tạo</button>
            </div>
          </div>`
        : '';

      const locTag = item.localPath ? 'Offline' : (item.remotePath ? 'Drive' : 'Máy');
      const metaRight = [locTag, sizeText].filter(Boolean).join(' · ');

      return `
        <div class="thumb-box" data-gal-play="${escapeHtml(vid)}">
          ${FALLBACK_THUMB_SVG}
          <img class="thumb-img" data-thumb-vid="${escapeHtml(vid)}" src="${escapeHtml(thumbUrl)}" alt="" loading="lazy" />
          <div class="thumb-play-veil"><div class="thumb-play-circle">${ico('play')}</div></div>
          <div class="thumb-top-badges">
            <div class="badge-group">${badges.slice(0, 3).join('')}</div>
            ${multiSelectMode ? `<input class="gal-card-check" type="checkbox" data-gal-select-vid="${escapeHtml(vid)}"${isChecked ? ' checked' : ''} aria-label="Chọn ${escapeHtml(item.title)}" />` : ''}
          </div>
          ${resumeLabel}
          ${durText ? `<span class="thumb-duration">${escapeHtml(durText)}</span>` : ''}
          ${progressBar}
        </div>
        <div class="card-body">
          <div class="card-top-info">
            <h3 class="card-title" title="${escapeHtml(item.title)}">${escapeHtml(item.title)}</h3>
            <div class="card-submeta">
              <span class="card-channel">${ico('folder')} <span>${escapeHtml(item.channelFolder || 'Thư mục gốc')}</span></span>
              <span class="card-size">${escapeHtml(metaRight || '—')}</span>
            </div>
            ${buildInlineStateHtml(item, subState, tJob)}
          </div>
          <div class="card-foot">
            <button class="cf-play-btn" type="button" data-gal-play="${escapeHtml(vid)}">${playBtnLabel}</button>
            ${ctxBtn}
            ${thirdBtn}
            ${moreBtn}
          </div>
          ${downloadStatus}
        </div>
        ${popoverHtml}`;
    };

    const wireThumbImage = (imgEl) => {
      if (!imgEl || imgEl.dataset.wired === '1') return;
      imgEl.dataset.wired = '1';
      imgEl.addEventListener('load', () => {
        imgEl.dataset.loaded = '1';
        imgEl.style.display = 'block';
      });
      imgEl.addEventListener('error', () => {
        if (!imgEl.dataset.retried) {
          imgEl.dataset.retried = '1';
          const baseSrc = imgEl.getAttribute('src') || '';
          setTimeout(() => {
            if (imgEl.isConnected && imgEl.dataset.loaded !== '1') {
              const sep = baseSrc.includes('?') ? '&' : '?';
              imgEl.src = `${baseSrc}${sep}r=${Date.now()}`;
            }
          }, 1500);
          return;
        }
        imgEl.style.display = 'none';
      });
    };

    const ensureShell = () => {
      if (shellMounted && container.querySelector('#galGridSlot')) return;
      shellMounted = true;
      lastHeroSig = '';
      lastQueueStripSig = '';
      lastToolbarSig = '';
      lastEmptySig = '';
      const sortOptionsHtml = CloudLibrary.SORTS.map((s) => `
        <option value="${s.id}"${activeSort === s.id ? ' selected' : ''}>${escapeHtml(s.label)}</option>`).join('');
      container.innerHTML = `
        <div id="galHeroSlot"></div>
        <div id="galQueueStripSlot"></div>
        <div class="gallery-toolbar">
          <div id="galChipsSlot" class="filter-chips"></div>
          <div class="gallery-search-sort">
            <button id="galQuickTranslateBtn" class="btn-accent btn-xs" type="button" style="display:none;"></button>
            <input id="galSearchInput" class="search-input" type="search" value="${escapeHtml(searchQuery)}" placeholder="Tìm tên phim, kênh, mã ID..." aria-label="Tìm video" />
            <select id="galSortSelect" class="app-select" aria-label="Sắp xếp thư viện">${sortOptionsHtml}</select>
            <button id="galMultiBtn" class="btn-ghost btn-xs" type="button" title="Chọn nhiều video để tạo phụ đề hoặc gom vào Playlist">${ico('check')}<span>Chọn nhiều</span></button>
            <button id="galSyncBtn" class="btn-ghost btn-xs" type="button" title="Đồng bộ lại danh sách video trên Google Drive">${ico('sync')}<span>Đồng bộ</span></button>
          </div>
        </div>
        <div id="galGridSlot"></div>
        <div id="galSelectionBarSlot"></div>
        <div id="galMoreMenuSlot"></div>
        <div id="galBatchModalSlot"></div>
      `;
    };

    const renderQueueStrip = () => {
      const slot = container.querySelector('#galQueueStripSlot');
      if (!slot) return;
      const allJobs = (getAllTranslateJobs ? getAllTranslateJobs() : [])
        .filter((j) => ['queued', 'downloading', 'uploading'].includes(String(j.status || '').toLowerCase()));
      const probeCnt = probingIds.size;
      const sig = JSON.stringify([probeCnt, allJobs.map((j) => `${j.id}:${j.status}:${j.progress}:${j.stageText}`)]);
      if (sig === lastQueueStripSig) return;
      lastQueueStripSig = sig;
      if (!allJobs.length && !probeCnt) {
        slot.innerHTML = '';
        return;
      }
      const running = allJobs.filter((j) => j.status !== 'queued');
      const queued = allJobs.filter((j) => j.status === 'queued');
      const lead = running[0] || queued[0];
      const pct = lead ? Math.max(8, Math.min(100, Math.round(Number(lead.progress) || 8))) : 45;
      const label = probeCnt > 0 && !lead
        ? `Đang quét nhanh ngôn ngữ (${probeCnt} video)…`
        : `${lead?.title || 'Đang xử lý'} · ${lead?.stageText || (running.length ? `Đang tạo ${pct}%` : 'Đang chờ trong hàng đợi')}`;
      slot.innerHTML = `
        <div class="batch-queue-strip" role="status">
          <div class="bqs-left">
            <span class="bqs-pill"><span class="pulse-dot"></span>Đường dịch chung (${running.length + probeCnt}/${allJobs.length + probeCnt})</span>
            <span class="bqs-detail">${escapeHtml(label)}</span>
          </div>
          <div class="bqs-right">
            <div class="bqs-meter" aria-hidden="true"><i style="width:${pct}%"></i></div>
            ${onOpenQueue ? '<button class="btn-ghost btn-xs" type="button" data-gal-open-queue="">Hàng chờ ↗</button>' : ''}
          </div>
        </div>`;
    };

    const renderMoreMenu = () => {
      const slot = container.querySelector('#galMoreMenuSlot');
      if (!slot) return;
      if (!moreMenuVideoId) {
        slot.innerHTML = '';
        return;
      }
      const item = latestItems.find((i) => i.videoId === moreMenuVideoId);
      if (!item) {
        moreMenuVideoId = null;
        slot.innerHTML = '';
        return;
      }
      const vid = item.videoId;
      const running = isSubRunning(item);
      const subState = running && item.subCache ? 'done' : running && item.hasSub === true ? 'cloud_only_sub' : resolveSubState(item);
      const subFile = item.subCache?.fileName || '';
      const exportDisabled = typeof SubtitleStatus !== 'undefined' && !SubtitleStatus.canExport(item.subCache);
      const tools = getToolReadiness ? getToolReadiness() : {};
      const ocrHint = escapeHtml(tools.ocrEngineName || 'OCR');
      const whisperHint = tools.whisperReady ? 'Audio' : 'Cần cài';
      const isYoutube = !String(vid).startsWith('loc_');

      let subSection = '';
      if (subState === 'done' && subFile) {
        subSection = `
          <div class="menu-sec-label">Phụ đề AI</div>
          <button type="button" class="menu-opt" role="menuitem" data-gal-m-act="retranslate" data-gal-vid="${escapeHtml(vid)}" data-gal-file="${escapeHtml(subFile)}" data-tooltip="Giữ nguyên chữ gốc đã trích xuất, chỉ gọi AI dịch lại" data-tooltip-sub="Nhanh · Không quét lại hình hay nghe lại audio">
            <span>↻ Dịch lại chữ gốc</span><span class="menu-opt-hint">Giữ chữ gốc</span>
          </button>
          <button type="button" class="menu-opt" role="menuitem" data-gal-m-act="reocr" data-gal-vid="${escapeHtml(vid)}" data-gal-file="${escapeHtml(subFile)}" data-tooltip="Đọc lại chữ cứng (hardsub) trên khung hình video" data-tooltip-sub="Tự động lưu bản .bak trước khi quét lại">
            <span>Quét lại OCR</span><span class="menu-opt-hint">${ocrHint}</span>
          </button>
          <button type="button" class="menu-opt" role="menuitem" data-gal-m-act="rewhisper" data-gal-vid="${escapeHtml(vid)}" data-gal-file="${escapeHtml(subFile)}" data-tooltip="Nghe lại âm thanh gốc để tạo phụ đề bằng Whisper" data-tooltip-sub="Hữu ích khi video thuyết minh không có hardsub">
            <span>Nghe lại Whisper</span><span class="menu-opt-hint">${whisperHint}</span>
          </button>
          <div class="menu-sep"></div>
          <div class="menu-sec-label">Xuất .srt</div>
          <button type="button" class="menu-opt" role="menuitem" data-gal-m-act="export-vi" data-gal-file="${escapeHtml(subFile)}"${exportDisabled ? ' disabled aria-disabled="true" title="Chờ dịch xong"' : ''} data-tooltip="Lưu file phụ đề .srt ra máy tính" data-tooltip-sub="Có thêm tuỳ chọn xuất Song ngữ ngay bên dưới">
            <span>↓ Xuất .srt (Tiếng Việt)</span><span class="menu-opt-hint">Mặc định</span>
          </button>
          <button type="button" class="menu-opt" role="menuitem" data-gal-m-act="export-bi" data-gal-file="${escapeHtml(subFile)}"${exportDisabled ? ' disabled aria-disabled="true" title="Chờ dịch xong"' : ''} data-tooltip="Lưu file phụ đề .srt song ngữ (gốc + tiếng Việt)" data-tooltip-sub="Hiển thị đồng thời cả hai ngôn ngữ">
            <span>↓ Xuất .srt (Song ngữ)</span><span class="menu-opt-hint">Gốc + Việt</span>
          </button>`;
      } else if (subState === 'same_hardsub' || subState === 'same_audio') {
        subSection = `
          <div class="menu-sec-label">Đã nhận diện Tiếng Việt</div>
          <button type="button" class="menu-opt primary-opt" role="menuitem" data-gal-m-act="force-auto" data-gal-vid="${escapeHtml(vid)}" data-tooltip="Bỏ qua gợi ý trùng ngôn ngữ — vẫn tạo file phụ đề rời" data-tooltip-sub="Tự động chọn CC → OCR → Whisper">
            <span>✦ Vẫn tạo sub tự động</span><span class="menu-opt-hint">Ép chạy</span>
          </button>
          <button type="button" class="menu-opt" role="menuitem" data-gal-m-act="create-ocr" data-gal-vid="${escapeHtml(vid)}" data-tooltip="Đọc chữ cứng (hardsub) trên khung hình video" data-tooltip-sub="Bỏ qua bước kiểm tra ngôn ngữ">
            <span>Trích chữ trên hình (OCR)</span><span class="menu-opt-hint">${ocrHint}</span>
          </button>
          <button type="button" class="menu-opt" role="menuitem" data-gal-m-act="create-whisper" data-gal-vid="${escapeHtml(vid)}" data-tooltip="Nghe âm thanh gốc để chép lời bằng Whisper" data-tooltip-sub="Bỏ qua bước kiểm tra ngôn ngữ">
            <span>Chép lời âm thanh (Whisper)</span><span class="menu-opt-hint">${whisperHint}</span>
          </button>
          <button type="button" class="menu-opt" role="menuitem" data-gal-m-act="reprobe" data-gal-vid="${escapeHtml(vid)}" data-tooltip="Quét lại 6 khung hình OCR và mẫu 30s âm thanh" data-tooltip-sub="Cập nhật lại kết quả nhận diện ngôn ngữ">
            <span>Kiểm tra lại ngôn ngữ</span><span class="menu-opt-hint">6 khung + 30s</span>
          </button>`;
      } else if (subState === 'cloud_only_sub') {
        subSection = `
          <div class="menu-sec-label">Phụ đề trên Google Drive</div>
          <button type="button" class="menu-opt primary-opt" role="menuitem" data-gal-m-act="restore-cloud" data-gal-vid="${escapeHtml(vid)}" data-tooltip="Tải bản phụ đề có sẵn từ Google Drive về máy" data-tooltip-sub="Khôi phục từ _ytcs_subtitles để xem, sửa hoặc dịch lại">
            <span>☁ Tải cache phụ đề về máy</span><span class="menu-opt-hint">_ytcs_subtitles</span>
          </button>
          <button type="button" class="menu-opt" role="menuitem" data-gal-m-act="force-auto" data-gal-vid="${escapeHtml(vid)}" data-tooltip="Tạo lại file phụ đề mới cho video này" data-tooltip-sub="Chạy lại qua Đường dịch chung">
            <span>✦ Tạo lại phụ đề mới</span><span class="menu-opt-hint">Tự động</span>
          </button>`;
      } else {
        subSection = `
          <div class="menu-sec-label">Tạo phụ đề tiếng Việt</div>
          <button type="button" class="menu-opt primary-opt" role="menuitem" data-gal-m-act="create-auto" data-gal-vid="${escapeHtml(vid)}" data-tooltip="Tạo phụ đề tiếng Việt tự động (Quét ngôn ngữ → CC/OCR/Whisper)" data-tooltip-sub="Stream trực tiếp từ Google Drive — không cần tải MP4 về máy">
            <span>✦ Tạo sub tự động</span><span class="menu-opt-hint">Mặc định</span>
          </button>
          <button type="button" class="menu-opt" role="menuitem" data-gal-m-act="create-ocr" data-gal-vid="${escapeHtml(vid)}" data-tooltip="Quét chữ cứng (hardsub) trên khung hình video" data-tooltip-sub="Ép chạy OCR, bỏ qua bước kiểm tra ngôn ngữ">
            <span>Quét chữ trên hình (OCR)</span><span class="menu-opt-hint">${ocrHint}</span>
          </button>
          <button type="button" class="menu-opt" role="menuitem" data-gal-m-act="create-whisper" data-gal-vid="${escapeHtml(vid)}" data-tooltip="Nghe âm thanh gốc để tạo phụ đề bằng Whisper" data-tooltip-sub="Hữu ích khi video thuyết minh không có hardsub">
            <span>Nghe âm thanh (Whisper)</span><span class="menu-opt-hint">${whisperHint}</span>
          </button>`;
      }

      if (running) {
        subSection = subSection.replace(/<button([^>]*data-gal-m-act="([^"]+)"[^>]*)>([\s\S]*?)<\/button>/g, (match, attrs, action, body) => {
          if (!lockedMenuActions.has(action)) return match;
          return `<button${attrs.replace('class="menu-opt', 'class="menu-opt is-locked').replace(/data-tooltip="[^"]*"/, 'data-tooltip="Đang tạo sub — bấm ✕ trên thẻ để huỷ"').replace(/ data-tooltip-sub="[^"]*"/, '')} aria-disabled="true">${body.replace(/<span class="menu-opt-hint">[^<]*<\/span>/, '<span class="menu-opt-hint">Đang chạy</span>')}</button>`;
        });
      }

      const ytAction = isYoutube
        ? `<a class="menu-opt" role="menuitem" href="https://youtu.be/${escapeHtml(vid)}" target="_blank" rel="noopener noreferrer"><span>↗ Mở link YouTube gốc</span><span class="menu-opt-hint">YouTube</span></a>`
        : `<button type="button" class="menu-opt" role="menuitem" disabled><span>↗ Mở link YouTube gốc</span><span class="menu-opt-hint">File máy</span></button>`;

      slot.innerHTML = `
        <div class="floating-more-menu" role="menu" aria-label="Thao tác video và phụ đề">
          ${running && getTranslateJob(vid)?.id ? `<button type="button" class="menu-opt" role="menuitem" data-gal-cancel-sub="${escapeHtml(getTranslateJob(vid).id)}"><span>✕ Huỷ tạo sub</span></button><div class="menu-sep"></div>` : ''}
          ${subSection}
          <div class="menu-sep"></div>
          <div class="menu-sec-label">Video &amp; Lưu trữ</div>
          <button type="button" class="menu-opt" role="menuitem" data-gal-m-act="playlist" data-gal-vid="${escapeHtml(vid)}">
            <span>+ Lưu vào Playlist…</span>
          </button>
          ${item.localPath
            ? `<button type="button" class="menu-opt" role="menuitem" data-gal-m-act="reveal" data-gal-path="${escapeHtml(item.localPath)}"><span>Hiện video trong Finder</span></button>`
            : item.remotePath
              ? `<button type="button" class="menu-opt" role="menuitem" data-gal-m-act="download" data-gal-vid="${escapeHtml(vid)}"><span>↓ Tải MP4 gốc về máy</span></button>`
              : ''}
          ${ytAction}
          ${subFile ? `
            <div class="menu-sep"></div>
            <button type="button" class="menu-opt danger" role="menuitem" data-gal-m-act="delete-sub" data-gal-file="${escapeHtml(subFile)}">
              <span>${armedDeleteFile === subFile ? 'Bấm lần nữa để xoá' : 'Xoá phụ đề này'}</span>
              <span class="menu-opt-hint">${armedDeleteFile === subFile ? 'Chắc chắn?' : 'Giữ .bak'}</span>
            </button>` : ''}
        </div>`;

      const menuEl = slot.querySelector('.floating-more-menu');
      const anchor = container.querySelector(`[data-gal-more="${typeof CSS !== 'undefined' && CSS.escape ? CSS.escape(vid) : vid}"]`);
      if (menuEl && anchor) {
        const rect = anchor.getBoundingClientRect();
        const bounds = menuEl.getBoundingClientRect();
        const pos = popoverPosition(rect, { width: bounds.width || 252, height: bounds.height || 260 }, window.innerWidth, window.innerHeight);
        menuEl.style.left = `${pos.left}px`;
        menuEl.style.top = `${pos.top}px`;
      }
    };

    const classifyBatchBucket = (item) => {
      if (item.subCache || item.hasSub === true) return 'existing_sub';
      const v = item.langProbe?.verdict;
      if (isSameLangVerdict(v)) return 'same_lang';
      if (v === 'uncertain') return 'uncertain';
      return 'foreign';
    };

    const renderBatchModal = () => {
      const slot = container.querySelector('#galBatchModalSlot');
      if (!slot) return;
      if (!batchModalOpen) {
        slot.innerHTML = '';
        return;
      }
      const selected = latestItems.filter((i) => batchTargetIds.includes(i.videoId));
      const runningCount = selected.filter(isSubRunning).length;
      const pool = selected.filter((i) => !isSubRunning(i));
      const foreignList = pool.filter((i) => classifyBatchBucket(i) === 'foreign');
      const uncertainList = pool.filter((i) => classifyBatchBucket(i) === 'uncertain');
      const sameLangList = pool.filter((i) => classifyBatchBucket(i) === 'same_lang');
      const existingList = pool.filter((i) => classifyBatchBucket(i) === 'existing_sub');

      const effective = [
        ...foreignList,
        ...uncertainList,
        ...(batchForceSameLang ? sameLangList : []),
        ...(batchIncludeExisting ? existingList : []),
      ];
      const skippedSameCnt = batchForceSameLang ? 0 : sameLangList.length;
      const skippedSameSec = batchForceSameLang ? 0 : sameLangList.reduce((a, i) => a + (Number(i.durationSec) || 0), 0);
      const totalSec = effective.reduce((a, i) => a + (Number(i.durationSec) || 0), 0);
      const localCnt = effective.filter((i) => i.localPath).length;
      const driveCnt = effective.length - localCnt;
      const estStreamMb = driveCnt * 32;
      const estCues = effective.length ? Math.max(60, Math.round(totalSec / 6.5)) : 0;
      const estMinLow = effective.length ? Math.max(1, Math.round(totalSec / 900)) : 0;
      const estMinHigh = effective.length ? Math.max(2, Math.round(totalSec / 520)) : 0;
      const durSum = (arr) => CloudLibrary.formatDuration(arr.reduce((a, i) => a + (Number(i.durationSec) || 0), 0)) || '0:00';

      slot.innerHTML = `
        <div class="modal-backdrop" role="dialog" aria-modal="true" aria-labelledby="galBatchModalTitle">
          <div class="batch-modal">
            <div class="bm-head">
              <div>
                <h2 id="galBatchModalTitle">✦ Tạo phụ đề tiếng Việt hàng loạt</h2>
                <p>${batchProbing ? 'Đang quét nhanh 6 khung OCR → âm thanh 30s cho các video chưa kiểm tra…' : 'Đọc trực tiếp từ file Offline hoặc stream Drive, không cần tải MP4 về máy.'}</p>
              </div>
              <button class="btn-ghost btn-xs" type="button" data-gal-bm-close aria-label="Đóng">✕</button>
            </div>
            <div class="bm-probe-box">
              <div class="bm-probe-head">
                <span>Kết quả quét nhanh ngôn ngữ (${pool.length} video đã chọn)</span>
                <span class="bm-probe-tag">${batchProbing ? 'Đang quét…' : (skippedSameCnt > 0 ? `Tiết kiệm ${skippedSameCnt} video gốc Việt` : 'Sẵn sàng chạy')}</span>
              </div>
              <div class="bm-probe-groups">
                <div class="bm-pg-row">
                  <span class="bm-pg-left"><span class="bm-dot foreign"></span><span>Ngoại ngữ cần dịch (${foreignList.length} video · ${durSum(foreignList)})</span></span>
                  <span class="bm-pg-status will-run">✓ Sẽ tạo sub</span>
                </div>
                ${uncertainList.length ? `
                  <div class="bm-pg-row">
                    <span class="bm-pg-left"><span class="bm-dot uncertain"></span><span>Chưa rõ ngôn ngữ (${uncertainList.length} video · ${durSum(uncertainList)})</span></span>
                    <span class="bm-pg-status will-run">✓ Sẽ tạo sub</span>
                  </div>` : ''}
                ${sameLangList.length ? `
                  <div class="bm-pg-row">
                    <span class="bm-pg-left"><span class="bm-dot samelang"></span><span>Đã có tiếng Việt trên hình / giọng Việt (${sameLangList.length} video · ${durSum(sameLangList)})</span></span>
                    <span class="bm-pg-status ${batchForceSameLang ? 'will-run' : 'will-skip'}">${batchForceSameLang ? '✦ Ép tạo sub' : '⏭ Tự bỏ qua'}</span>
                  </div>` : ''}
              </div>
            </div>
            <div class="bm-modes" role="radiogroup" aria-label="Chế độ trích xuất chữ gốc">
              <button type="button" class="bm-mode-card${batchMode === 'auto' ? ' active' : ''}" data-gal-bm-mode="auto">
                <span class="bm-mode-title">✦ Tự động</span>
                <span class="bm-mode-sub">CC YouTube → Quét OCR → Nghe Whisper</span>
              </button>
              <button type="button" class="bm-mode-card${batchMode === 'ocr' ? ' active' : ''}" data-gal-bm-mode="ocr">
                <span class="bm-mode-title">Quét OCR hình</span>
                <span class="bm-mode-sub">Ép đọc hardsub trên khung hình video</span>
              </button>
              <button type="button" class="bm-mode-card${batchMode === 'whisper' ? ' active' : ''}" data-gal-bm-mode="whisper">
                <span class="bm-mode-title">Nghe Whisper</span>
                <span class="bm-mode-sub">Ép nhận diện giọng nói từ âm thanh</span>
              </button>
            </div>
            <div class="bm-estimate">
              ${runningCount ? `<div class="bm-est-row"><span>${runningCount} đang chạy, bỏ qua</span></div>` : ''}
              <div class="bm-est-row"><span>Quy mô xử lý thực tế</span><span>${effective.length}/${selected.length} video (${CloudLibrary.formatDuration(totalSec) || '0:00'})</span></div>
              ${skippedSameCnt > 0 ? `<div class="bm-est-row saved"><span>Tiết kiệm nhờ quét ngôn ngữ</span><span>Bỏ qua ${skippedSameCnt} video gốc Việt (${CloudLibrary.formatDuration(skippedSameSec) || '0:00'})</span></div>` : ''}
              <div class="bm-est-row"><span>Nguồn đọc &amp; băng thông Drive</span><span>${localCnt} Offline · ${driveCnt} stream Drive (~${estStreamMb} MB đệm, 0 GB tải MP4)</span></div>
              <div class="bm-est-row"><span>Ước lượng câu &amp; thời gian</span><span>~${estCues} câu · ~${estMinLow}–${estMinHigh} phút (Đường dịch chung)</span></div>
            </div>
            <div class="bm-checks">
              ${sameLangList.length ? `
                <label class="bm-check-row">
                  <input type="checkbox" id="galBmForceSameChk"${batchForceSameLang ? ' checked' : ''} />
                  <span>Vẫn tạo sub cho ${sameLangList.length} video đã có tiếng Việt (tạo file sub rời)</span>
                </label>` : ''}
              ${existingList.length ? `
                <label class="bm-check-row">
                  <input type="checkbox" id="galBmIncExistChk"${batchIncludeExisting ? ' checked' : ''} />
                  <span>Chạy lại cho cả ${existingList.length} video đã có file Vietsub (tự lưu .bak)</span>
                </label>` : ''}
            </div>
            <div class="bm-foot">
              <button class="btn-ghost" type="button" data-gal-bm-close>Huỷ</button>
              <button class="btn-primary" type="button" data-gal-bm-confirm${effective.length === 0 || batchProbing ? ' disabled' : ''}>✦ Bắt đầu tạo sub (${effective.length} video)</button>
            </div>
          </div>
        </div>`;
    };

    const renderSelectionBar = () => {
      const slot = container.querySelector('#galSelectionBarSlot');
      if (!slot) return;
      const cnt = selectedVideoIds.size;
      if (!multiSelectMode || cnt === 0) {
        slot.innerHTML = '';
        return;
      }
      const picked = latestItems.filter((i) => selectedVideoIds.has(i.videoId));
      const noSubPicked = picked.filter((i) => isNoSubBacklog(i));
      const sameLangPicked = picked.filter((i) => isSameLangVerdict(i.langProbe?.verdict));
      const hasSubPicked = picked.filter((i) => i.subCache || i.hasSub === true);

      const parts = [];
      if (noSubPicked.length) parts.push(`<strong>${noSubPicked.length} chưa có sub</strong>`);
      if (sameLangPicked.length) parts.push(`${sameLangPicked.length} đã là tiếng Việt`);
      if (hasSubPicked.length) parts.push(`${hasSubPicked.length} đã có Vietsub`);

      const meta = getLibraryMeta ? getLibraryMeta() : null;
      const activePls = Object.values(meta?.series || {}).filter((s) => s && !s.deleted);
      slot.innerHTML = `
        <div class="selection-action-bar gal-float-bar">
          <div class="sab-left">
            <span class="sab-count">✓ Đã chọn ${cnt} video</span>
            ${parts.length ? `<span class="sab-breakdown">${parts.join(' · ')}</span>` : ''}
            <input id="galMultiPlName" class="sab-input" type="text" value="${escapeHtml(multiPlName)}" placeholder="Đặt tên Playlist mới..." />
          </div>
          <div class="sab-actions">
            ${showMultiAppendMenu
              ? `
                <div class="sab-menu">
                  <div style="font-size:11px;font-weight:700;color:#fff;padding:2px 4px 4px;">Thêm ${cnt} video vào:</div>
                  ${activePls.length
                    ? activePls.map((pl) => `
                        <button class="sab-menu-item" type="button" data-gal-multi-append="${escapeHtml(pl.id)}">
                          <span style="overflow:hidden;text-overflow:ellipsis;white-space:nowrap;">📑 ${escapeHtml(pl.title)}</span>
                          <span style="font-family:var(--sub-mono);color:var(--text-3);">${pl.episodes?.length || 0}</span>
                        </button>`).join('')
                    : '<span style="font-size:11px;color:var(--text-3);padding:4px;">Chưa có Playlist nào.</span>'}
                </div>`
              : ''}
            ${onCreateSubtitleBatch
              ? `<button class="btn-accent btn-xs" type="button" data-gal-batch-sub-open>${noSubPicked.length ? `✦ Tạo sub (${noSubPicked.length} chưa có)` : `✦ Tạo / dịch lại (${cnt})`}</button>`
              : ''}
            <button class="btn-primary btn-xs" type="button" data-gal-multi-create>+ Tạo Playlist (${cnt})</button>
            <button class="btn-secondary btn-xs" type="button" data-gal-multi-toggle-append>+ Thêm vào Playlist ▾</button>
            <button class="btn-ghost btn-xs" type="button" data-gal-multi-play>▶ Phát</button>
            <button class="btn-ghost btn-xs" type="button" data-gal-multi-clear>Bỏ chọn</button>
          </div>
        </div>`;
    };

    const render = (items = latestItems) => {
      latestItems = Array.isArray(items) ? items : [];
      ensureShell();

      const counts = countByFilter(latestItems);
      const sorted = CloudLibrary.filterAndSort(latestItems, {
        query: searchQuery,
        filter: activeFilter,
        sort: activeSort,
      });

      const recentInProgress = [...latestItems]
        .filter((i) => Number(i.playback?.positionSec || 0) > 3 && !i.playback?.completed)
        .sort((a, b) => Date.parse(b.playback?.lastWatchedAt || 0) - Date.parse(a.playback?.lastWatchedAt || 0))[0] || null;

      const heroSig = recentInProgress
        ? `${recentInProgress.videoId}:${Math.floor(recentInProgress.playback?.positionSec || 0)}:${recentInProgress.seriesRefs?.[0]?.id || ''}`
        : 'none';
      const heroSlot = container.querySelector('#galHeroSlot');
      if (heroSlot && heroSig !== lastHeroSig) {
        lastHeroSig = heroSig;
        const heroThumbUrl = recentInProgress
          ? `${getServerBase()}/thumb/${encodeURIComponent(recentInProgress.videoId)}`
          : '';
        heroSlot.innerHTML = recentInProgress
          ? `
            <div class="resume-hero-strip">
              <div class="rh-left">
                <div class="rh-mini-thumb">
                  ${FALLBACK_THUMB_SVG}
                  <img src="${escapeHtml(heroThumbUrl)}" alt="" loading="lazy" onerror="this.style.display='none'" />
                </div>
                <span class="rh-tag">Đang xem gần nhất</span>
                <span class="rh-title">${escapeHtml(recentInProgress.title)}</span>
                <span class="rh-sub">· ${TheaterPlayer.formatTime(recentInProgress.playback.positionSec)}${recentInProgress.durationSec ? ` / ${TheaterPlayer.formatTime(recentInProgress.durationSec)}` : ''}</span>
              </div>
              <div class="rh-actions">
                <button class="btn-primary btn-xs" type="button" data-gal-play="${escapeHtml(recentInProgress.videoId)}">${ico('play')}<span>Xem tiếp ${TheaterPlayer.formatTime(recentInProgress.playback.positionSec)}</span></button>
                ${recentInProgress.seriesRefs?.[0] ? `<button class="btn-ghost btn-xs" type="button" data-gal-series="${escapeHtml(recentInProgress.seriesRefs[0].id)}">${ico('series')}<span>Mở Playlist</span></button>` : ''}
              </div>
            </div>`
          : '';
      }

      renderQueueStrip();

      const toolbarSig = `${activeFilter}:${JSON.stringify(counts)}`;
      const chipsSlot = container.querySelector('#galChipsSlot');
      if (chipsSlot && toolbarSig !== lastToolbarSig) {
        lastToolbarSig = toolbarSig;
        chipsSlot.innerHTML = FILTERS.map((f) => `
          <button class="chip${f.id === 'nosub' ? ' chip-nosub' : ''}${activeFilter === f.id ? ' active' : ''}" type="button" data-gal-filter="${f.id}">
            ${escapeHtml(f.label)} <span class="chip-num">${counts[f.id] ?? 0}</span>
          </button>`).join('');
      }

      const quickBtn = container.querySelector('#galQuickTranslateBtn');
      if (quickBtn) {
        const nosubCnt = counts.nosub || 0;
        if (activeFilter === 'nosub' && nosubCnt > 0 && onCreateSubtitleBatch) {
          quickBtn.style.display = '';
          quickBtn.textContent = `✦ Tạo sub tất cả (${nosubCnt})`;
        } else {
          quickBtn.style.display = 'none';
        }
      }

      const multiBtn = container.querySelector('#galMultiBtn');
      if (multiBtn) {
        multiBtn.classList.toggle('is-on', multiSelectMode);
        multiBtn.innerHTML = `${ico('check')}<span>${multiSelectMode ? `Đang chọn (${selectedVideoIds.size})` : 'Chọn nhiều'}</span>`;
      }

      const gridSlot = container.querySelector('#galGridSlot');
      if (!gridSlot) return;

      if (!sorted.length) {
        const emptySig = latestItems.length ? 'no_match' : 'empty';
        if (lastEmptySig !== emptySig || !gridSlot.querySelector('.empty-card')) {
          lastEmptySig = emptySig;
          gridSlot.innerHTML = `
            <div class="empty-card">
              <p class="empty-title">${latestItems.length ? 'Không có video khớp bộ lọc' : 'Thư viện Cloud đang trống'}</p>
              <p class="empty-desc">${latestItems.length ? 'Thử xoá bộ lọc hoặc đổi từ khoá tìm kiếm.' : 'Dán link YouTube ở mục Hàng chờ &amp; Phụ đề hoặc nhập video từ máy tính để bắt đầu.'}</p>
            </div>`;
        }
        renderSelectionBar();
        renderMoreMenu();
        renderBatchModal();
        return;
      }

      lastEmptySig = '';
      let gridEl = gridSlot.querySelector('.video-grid');
      if (!gridEl) {
        gridSlot.innerHTML = '<div class="video-grid"></div>';
        gridEl = gridSlot.querySelector('.video-grid');
      }

      const existingMap = new Map();
      Array.from(gridEl.children).forEach((el) => {
        const vid = el.getAttribute('data-gal-vid');
        if (vid) existingMap.set(vid, el);
      });

      const base = getServerBase();
      const nextChildren = [];
      for (const item of sorted) {
        const vid = item.videoId;
        const thumbUrl = `${base}/thumb/${encodeURIComponent(vid)}`;
        const sig = cardSignature(item, thumbUrl);
        let cardEl = existingMap.get(vid);

        if (!cardEl) {
          cardEl = document.createElement('article');
          cardEl.className = `media-card${popoverVideoId === vid ? ' popover-host' : ''}${moreMenuVideoId === vid ? ' menu-open' : ''}${selectedVideoIds.has(vid) ? ' is-selected' : ''}`;
          cardEl.setAttribute('data-gal-vid', vid);
          cardEl.dataset.sig = sig;
          cardEl.innerHTML = buildCardHtml(item, thumbUrl);
          wireThumbImage(cardEl.querySelector('img.thumb-img'));
        } else if (cardEl.dataset.sig !== sig) {
          const prevImg = cardEl.querySelector('img.thumb-img');
          const preserveLoadedImg = prevImg
            && prevImg.dataset.loaded === '1'
            && prevImg.getAttribute('src')?.startsWith(thumbUrl);
          cardEl.className = `media-card${popoverVideoId === vid ? ' popover-host' : ''}${moreMenuVideoId === vid ? ' menu-open' : ''}${selectedVideoIds.has(vid) ? ' is-selected' : ''}`;
          cardEl.dataset.sig = sig;
          cardEl.innerHTML = buildCardHtml(item, thumbUrl);
          const newImg = cardEl.querySelector('img.thumb-img');
          if (preserveLoadedImg && newImg && newImg.parentNode) {
            newImg.parentNode.replaceChild(prevImg, newImg);
          } else {
            wireThumbImage(newImg);
          }
        }
        nextChildren.push(cardEl);
      }

      const keepSet = new Set(nextChildren);
      Array.from(gridEl.children).forEach((el) => {
        if (!keepSet.has(el)) el.remove();
      });
      nextChildren.forEach((el, idx) => {
        const cur = gridEl.children[idx];
        if (cur !== el) {
          gridEl.insertBefore(el, cur || null);
        }
      });
      const popover = container.querySelector('.save-pl-popover');
      if (popover) {
        const trigger = popover.parentElement.querySelector('[data-gal-pl-pop]');
        if (!popover.matches(':popover-open')) popover.showPopover();
        const rect = trigger.getBoundingClientRect();
        const bounds = popover.getBoundingClientRect();
        const { left, top } = popoverPosition(rect, bounds, window.innerWidth, window.innerHeight);
        popover.style.left = `${left}px`;
        popover.style.top = `${top}px`;
      }
      renderSelectionBar();
      renderMoreMenu();
      renderBatchModal();
    };

    const openBatchModalWithProbe = async (candidateIds) => {
      batchTargetIds = [...candidateIds];
      batchModalOpen = true;
      batchForceSameLang = false;
      batchIncludeExisting = false;
      const needProbe = latestItems.filter(
        (i) => batchTargetIds.includes(i.videoId)
          && !isSubRunning(i)
          && !i.subCache
          && i.hasSub !== true
          && !i.langProbe,
      );
      batchProbing = Boolean(needProbe.length && onProbeLanguages);
      renderBatchModal();
      if (batchProbing) {
        try {
          await onProbeLanguages(needProbe);
        } finally {
          batchProbing = false;
          render(latestItems);
        }
      }
    };

    container.addEventListener('click', async (e) => {
      const selChk = e.target.closest('[data-gal-select-vid]');
      if (selChk) {
        e.stopPropagation();
        const vid = selChk.getAttribute('data-gal-select-vid');
        if (selChk.checked) selectedVideoIds.add(vid);
        else selectedVideoIds.delete(vid);
        render(latestItems);
        return;
      }
      if (e.target.closest('#galMultiBtn')) {
        multiSelectMode = !multiSelectMode;
        if (!multiSelectMode) {
          selectedVideoIds.clear();
          showMultiAppendMenu = false;
        }
        render(latestItems);
        return;
      }
      if (e.target.closest('[data-gal-multi-clear]')) {
        selectedVideoIds.clear();
        showMultiAppendMenu = false;
        render(latestItems);
        return;
      }
      if (e.target.closest('[data-gal-multi-toggle-append]')) {
        showMultiAppendMenu = !showMultiAppendMenu;
        renderSelectionBar();
        return;
      }
      const multiAppend = e.target.closest('[data-gal-multi-append]');
      if (multiAppend && onToggleVideoInPlaylist) {
        const plId = multiAppend.getAttribute('data-gal-multi-append');
        const ids = Array.from(selectedVideoIds);
        await onToggleVideoInPlaylist(plId, ids, true, latestItems);
        selectedVideoIds.clear();
        multiSelectMode = false;
        showMultiAppendMenu = false;
        render(latestItems);
        return;
      }
      if (e.target.closest('[data-gal-multi-create]') && onCreatePlaylistWithVideos) {
        const ids = Array.from(selectedVideoIds);
        if (!ids.length) return;
        const title = (container.querySelector('#galMultiPlName')?.value || multiPlName || '').trim() || 'Playlist mới';
        await onCreatePlaylistWithVideos(title, ids, latestItems);
        selectedVideoIds.clear();
        multiSelectMode = false;
        multiPlName = '';
        render(latestItems);
        return;
      }
      if (e.target.closest('[data-gal-multi-play]') && onPlayVideoList) {
        const ids = Array.from(selectedVideoIds);
        if (ids.length) onPlayVideoList(ids);
        return;
      }
      if (e.target.closest('[data-gal-batch-sub-open]')) {
        batchTriggerSelector = '[data-gal-batch-sub-open]';
        await openBatchModalWithProbe(Array.from(selectedVideoIds));
        return;
      }
      if (e.target.closest('#galQuickTranslateBtn')) {
        batchTriggerSelector = '#galQuickTranslateBtn';
        const ids = latestItems.filter((i) => isNoSubBacklog(i)).map((i) => i.videoId);
        if (ids.length) await openBatchModalWithProbe(ids);
        return;
      }
      const bmModeBtn = e.target.closest('[data-gal-bm-mode]');
      if (bmModeBtn) {
        batchMode = bmModeBtn.getAttribute('data-gal-bm-mode') || 'auto';
        renderBatchModal();
        return;
      }
      if (e.target.closest('[data-gal-bm-close]') || (batchModalOpen && e.target.classList?.contains('modal-backdrop'))) {
        batchModalOpen = false;
        renderBatchModal();
        if (batchTriggerSelector) container.querySelector(batchTriggerSelector)?.focus?.();
        return;
      }
      if (e.target.closest('[data-gal-bm-confirm]') && onCreateSubtitleBatch) {
        const pool = latestItems.filter((i) => batchTargetIds.includes(i.videoId));
        const targets = pool.filter((i) => {
          if (isSubRunning(i)) return false;
          const b = classifyBatchBucket(i);
          if (b === 'foreign' || b === 'uncertain') return true;
          if (b === 'same_lang') return batchForceSameLang;
          if (b === 'existing_sub') return batchIncludeExisting;
          return false;
        });
        batchModalOpen = false;
        selectedVideoIds.clear();
        multiSelectMode = false;
        render(latestItems);
        if (targets.length) {
          await onCreateSubtitleBatch(targets, {
            forceSource: batchMode === 'auto' ? null : batchMode,
            allowAutoSkip: !batchForceSameLang && batchMode === 'auto',
          });
        }
        return;
      }

      const moreTrigger = e.target.closest('[data-gal-more]');
      if (moreTrigger) {
        e.stopPropagation();
        const vid = moreTrigger.getAttribute('data-gal-more');
        moreMenuVideoId = moreMenuVideoId === vid ? null : vid;
        armedDeleteFile = null;
        render(latestItems);
        return;
      }

      const menuActEl = e.target.closest('[data-gal-m-act]');
      if (menuActEl) {
        const act = menuActEl.getAttribute('data-gal-m-act');
        const vid = menuActEl.getAttribute('data-gal-vid');
        const fileName = menuActEl.getAttribute('data-gal-file');
        const item = latestItems.find((i) => i.videoId === vid);
        const exportItem = latestItems.find((i) => i.subCache?.fileName === fileName);
        if (act.startsWith('export-') && exportItem && typeof SubtitleStatus !== 'undefined' && !SubtitleStatus.canExport(exportItem.subCache)) return;
        if (menuActEl.getAttribute('aria-disabled') === 'true' || (item && isSubRunning(item) && lockedMenuActions.has(act))) return;
        if (act === 'delete-sub' && fileName && onDeleteSubtitle) {
          if (armedDeleteFile !== fileName) {
            armedDeleteFile = fileName;
            renderMoreMenu();
            return;
          }
          moreMenuVideoId = null;
          armedDeleteFile = null;
          render(latestItems);
          await onDeleteSubtitle(fileName);
          return;
        }
        moreMenuVideoId = null;
        armedDeleteFile = null;
        render(latestItems);
        if (act === 'retranslate' && fileName && onRetranslate) await onRetranslate(fileName);
        else if (act === 'reocr' && fileName && onReocr) await onReocr(fileName);
        else if (act === 'rewhisper' && fileName && onRewhisper) await onRewhisper(fileName);
        else if (act === 'export-vi' && fileName && onExportSrt) await onExportSrt(fileName, 'translated');
        else if (act === 'export-bi' && fileName && onExportSrt) await onExportSrt(fileName, 'bilingual');
        else if (act === 'restore-cloud' && vid && onRestoreCloudSub) await onRestoreCloudSub(vid);
        else if (act === 'create-auto' && item && onCreateSubtitle) await onCreateSubtitle(item, { allowAutoSkip: true, forceSource: null });
        else if (act === 'force-auto' && item && onCreateSubtitle) await onCreateSubtitle(item, { allowAutoSkip: false, forceSource: null });
        else if (act === 'create-ocr' && item && onCreateSubtitle) await onCreateSubtitle(item, { allowAutoSkip: false, forceSource: 'ocr' });
        else if (act === 'create-whisper' && item && onCreateSubtitle) await onCreateSubtitle(item, { allowAutoSkip: false, forceSource: 'whisper' });
        else if (act === 'reprobe' && item && onProbeLanguages) await onProbeLanguages([item], true);
        else if (act === 'playlist' && vid) {
          popoverVideoId = vid;
          popoverNewName = '';
          render(latestItems);
        } else if (act === 'reveal' && onRevealLocal) {
          onRevealLocal(menuActEl.getAttribute('data-gal-path'));
        } else if (act === 'download' && vid && onDownloadVideo) {
          onDownloadVideo(vid);
        }
        return;
      }

      if (moreMenuVideoId && !e.target.closest('.floating-more-menu')) {
        moreMenuVideoId = null;
        armedDeleteFile = null;
        render(latestItems);
      }

      const popBtn = e.target.closest('[data-gal-pl-pop]');
      if (popBtn) {
        e.stopPropagation();
        const vid = popBtn.getAttribute('data-gal-pl-pop');
        if (popoverVideoId === vid) {
          popoverVideoId = null;
        } else {
          popoverVideoId = vid;
          popoverNewName = '';
        }
        render(latestItems);
        return;
      }
      if (e.target.closest('[data-gal-pop-close]')) {
        popoverVideoId = null;
        render(latestItems);
        return;
      }
      const popCreate = e.target.closest('[data-gal-pop-create]');
      if (popCreate && onCreatePlaylistWithVideos) {
        const vid = popCreate.getAttribute('data-gal-pop-create');
        const title = (container.querySelector('#galPopNewInput')?.value || popoverNewName || '').trim() || 'Playlist xem sau';
        await onCreatePlaylistWithVideos(title, [vid], latestItems);
        popoverNewName = '';
        render(latestItems);
        return;
      }
      if (popoverVideoId && !e.target.closest('.save-pl-popover')) {
        popoverVideoId = null;
        render(latestItems);
      }

      const fBtn = e.target.closest('[data-gal-filter]');
      if (fBtn) {
        activeFilter = fBtn.getAttribute('data-gal-filter') || 'all';
        render(latestItems);
        return;
      }
      if (e.target.closest('#galSyncBtn') && onSyncDrive) {
        onSyncDrive();
        return;
      }
      const createSubEl = e.target.closest('[data-gal-create-sub]');
      if (createSubEl) {
        const vid = createSubEl.getAttribute('data-gal-create-sub');
        const item = latestItems.find((i) => i.videoId === vid);
        if (item && onCreateSubtitle) {
          probingIds.add(vid);
          render(latestItems);
          try {
            await onCreateSubtitle(item, { allowAutoSkip: true, forceSource: null });
          } finally {
            probingIds.delete(vid);
            render(latestItems);
          }
        } else if (item && onOpenTranslate) {
          onOpenTranslate(item);
        }
        return;
      }
      const forceSubEl = e.target.closest('[data-gal-force-sub]');
      if (forceSubEl) {
        const vid = forceSubEl.getAttribute('data-gal-force-sub');
        const item = latestItems.find((i) => i.videoId === vid);
        if (item && onCreateSubtitle) {
          await onCreateSubtitle(item, { allowAutoSkip: false, forceSource: null });
        }
        return;
      }
      const cancelSubEl = e.target.closest('[data-gal-cancel-sub]');
      if (cancelSubEl && onCancelTranslateJob) {
        await onCancelTranslateJob(cancelSubEl.getAttribute('data-gal-cancel-sub'));
        return;
      }
      const retrySubEl = e.target.closest('[data-gal-retry-sub]');
      if (retrySubEl && onRetryTranslateJob) {
        const jobId = retrySubEl.getAttribute('data-gal-retry-sub');
        const vid = retrySubEl.getAttribute('data-gal-vid');
        await onRetryTranslateJob(jobId, latestItems.find((i) => i.videoId === vid));
        return;
      }
      const fixBlockEl = e.target.closest('[data-gal-fix-block]');
      if (fixBlockEl && onOpenAiSettings) {
        onOpenAiSettings();
        return;
      }
      const restoreSubEl = e.target.closest('[data-gal-restore-sub]');
      if (restoreSubEl && onRestoreCloudSub) {
        await onRestoreCloudSub(restoreSubEl.getAttribute('data-gal-restore-sub'));
        return;
      }
      const openQueueEl = e.target.closest('[data-gal-open-queue]');
      if (openQueueEl && onOpenQueue) {
        onOpenQueue(openQueueEl.getAttribute('data-gal-open-queue'));
        return;
      }
      const playEl = e.target.closest('[data-gal-play]');
      if (playEl && onPlayVideo) {
        const vid = playEl.getAttribute('data-gal-play');
        const item = latestItems.find((i) => i.videoId === vid);
        if (item) onPlayVideo(item);
        return;
      }
      const resolveEl = e.target.closest('[data-gal-resolve]');
      if (resolveEl && onResolveConflict) {
        onResolveConflict(resolveEl.getAttribute('data-gal-vid'), resolveEl.getAttribute('data-gal-resolve'));
        return;
      }
      const retranslateEl = e.target.closest('[data-gal-retranslate]');
      if (retranslateEl && onRetranslate) {
        onRetranslate(retranslateEl.getAttribute('data-gal-retranslate'));
        return;
      }
      const dlEl = e.target.closest('[data-gal-dl]');
      if (dlEl && onDownloadVideo) {
        onDownloadVideo(dlEl.getAttribute('data-gal-dl'));
        return;
      }
      const revEl = e.target.closest('[data-gal-reveal]');
      if (revEl && onRevealLocal) {
        onRevealLocal(revEl.getAttribute('data-gal-reveal'));
        return;
      }
      const ocrEl = e.target.closest('[data-gal-ocr]');
      if (ocrEl && onOpenOcrReview) {
        onOpenOcrReview(ocrEl.getAttribute('data-gal-ocr'));
        return;
      }
      const trEl = e.target.closest('[data-gal-tr]');
      if (trEl && onOpenTranslate) {
        const item = latestItems.find((i) => i.videoId === trEl.getAttribute('data-gal-tr'));
        if (item) onOpenTranslate(item);
        return;
      }
      const serEl = e.target.closest('[data-gal-series]');
      if (serEl && onOpenSeries) {
        onOpenSeries(serEl.getAttribute('data-gal-series'));
      }
    });

    const closePopover = () => {
      if (!popoverVideoId && !moreMenuVideoId) return;
      popoverVideoId = null;
      moreMenuVideoId = null;
      armedDeleteFile = null;
      render(latestItems);
    };
    window.addEventListener('resize', closePopover);
    document.addEventListener('scroll', (event) => {
      if (!event.target.closest?.('.save-pl-popover') && !event.target.closest?.('.floating-more-menu')) closePopover();
    }, true);

    const focusSelector = (selector) => {
      if (!selector) return;
      container.querySelector(selector)?.focus?.();
    };

    const handleEscape = (e) => {
      if (e.key !== 'Escape') return false;
      if (batchModalOpen) {
        e.preventDefault?.();
        batchModalOpen = false;
        renderBatchModal();
        focusSelector(batchTriggerSelector);
        return true;
      }
      if (moreMenuVideoId) {
        e.preventDefault?.();
        const closedVid = moreMenuVideoId;
        moreMenuVideoId = null;
        armedDeleteFile = null;
        render(latestItems);
        const escVid = typeof CSS !== 'undefined' && CSS.escape ? CSS.escape(closedVid) : closedVid;
        focusSelector(`[data-gal-more="${escVid}"]`);
        return true;
      }
      if (popoverVideoId) {
        e.preventDefault?.();
        const closedVid = popoverVideoId;
        popoverVideoId = null;
        render(latestItems);
        const escVid = typeof CSS !== 'undefined' && CSS.escape ? CSS.escape(closedVid) : closedVid;
        focusSelector(`[data-gal-pl-pop="${escVid}"]`);
        return true;
      }
      return false;
    };

    document.addEventListener('keydown', handleEscape);

    container.addEventListener('keydown', (e) => {
      if (e.target.id === 'galPopNewInput' && e.key === 'Enter') {
        e.preventDefault();
        container.querySelector('[data-gal-pop-create]')?.click();
      } else if (e.target.id === 'galMultiPlName' && e.key === 'Enter') {
        e.preventDefault();
        container.querySelector('[data-gal-multi-create]')?.click();
      }
    });

    container.addEventListener('input', (e) => {
      if (e.target.id === 'galSearchInput') {
        searchQuery = e.target.value || '';
        render(latestItems);
      } else if (e.target.id === 'galPopNewInput') {
        popoverNewName = e.target.value || '';
      } else if (e.target.id === 'galMultiPlName') {
        multiPlName = e.target.value || '';
      }
    });

    container.addEventListener('change', async (e) => {
      if (e.target.id === 'galSortSelect') {
        activeSort = e.target.value || 'newest';
        render(latestItems);
        return;
      }
      if (e.target.id === 'galBmForceSameChk') {
        batchForceSameLang = e.target.checked;
        renderBatchModal();
        return;
      }
      if (e.target.id === 'galBmIncExistChk') {
        batchIncludeExisting = e.target.checked;
        renderBatchModal();
        return;
      }
      const popChk = e.target.closest('[data-gal-pop-toggle]');
      if (popChk && onToggleVideoInPlaylist) {
        const plId = popChk.getAttribute('data-gal-pop-toggle');
        const vid = popChk.getAttribute('data-gal-pop-vid');
        await onToggleVideoInPlaylist(plId, [vid], e.target.checked, latestItems);
        render(latestItems);
      }
    });

    return { render };
  }

  return { createController, popoverPosition };
})();

if (typeof module !== 'undefined') module.exports = GalleryView;
