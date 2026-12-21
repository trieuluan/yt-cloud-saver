const SeriesView = (() => {
  const FALLBACK_THUMB_SVG = `
    <svg class="pl-thumb-fallback" viewBox="0 0 320 180" xmlns="http://www.w3.org/2000/svg" aria-hidden="true">
      <defs>
        <linearGradient id="plFallGrad" x1="0" y1="0" x2="1" y2="1">
          <stop offset="0%" stop-color="#141414"/>
          <stop offset="100%" stop-color="#242424"/>
        </linearGradient>
      </defs>
      <rect width="320" height="180" fill="url(#plFallGrad)"/>
      <circle cx="160" cy="90" r="22" fill="#ffffff" fill-opacity="0.10" stroke="rgba(255,255,255,0.28)" stroke-width="1.5"/>
      <polygon points="154,80 170,90 154,100" fill="#f1f1f1"/>
    </svg>`;

  const ico = (name, cls = 'ui-ico') => {
    if (typeof AppIcons !== 'undefined' && AppIcons.svg) {
      return AppIcons.svg(name, cls);
    }
    return '';
  };

  function createController({
    container,
    getServerBase = () => 'http://127.0.0.1:4873',
    invokeCmd,
    onPlayEpisode,
    onMetaUpdated,
    onToast = () => {},
    escapeHtml = (s) => String(s || '').replace(/[&<>"']/g, (m) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[m])),
  }) {
    let viewMode = 'playlists'; // 'playlists' | 'channels' | 'detail'
    let modeInitialized = false;
    let returnMode = 'playlists'; // 'playlists' | 'channels'
    let selectedPlaylistId = null;
    let selectedChannelName = null;
    let returnChannelName = null;
    let railQuery = '';
    let chanFilter = 'all'; // 'all' | 'ungrouped'
    let chanLayout = 'list'; // 'list' | 'grid'
    let suggestionIndex = 0;

    let checkedVideoIds = new Set();
    let lastCheckedIdx = -1;
    let newPlNameFromSelection = '';
    let newPlNameEdited = false;
    let showAppendMenu = false;

    let rowPopoverVideoId = null;
    let rowPopoverNewName = '';

    let renamingPlaylist = false;
    let renameDraft = '';
    let confirmDeleteId = null;
    let showAddVideoInline = false;
    let addVideoQuery = '';

    let showCreateModal = false;
    let createModalTitle = '';
    let lastMovedVideoId = null;
    let dragSourceIdx = null;

    let latestItems = [];
    let latestMeta = null;
    let syncedPlaylists = new Map();
    let syncInProgress = false;
    let pendingReorgPreviews = null;
    let lastRenderSig = '';

    const thumbHtml = (videoId, extraClass = '') => {
      if (!videoId) return FALLBACK_THUMB_SVG;
      const base = getServerBase();
      const src = `${base}/thumb/${encodeURIComponent(videoId)}`;
      return `
        ${FALLBACK_THUMB_SVG}
        <img class="${extraClass || 'pl-thumb-img'}" src="${escapeHtml(src)}" alt="" loading="lazy" onerror="this.style.display='none'" />`;
    };

    const mosaicCoverHtml = (stats) => {
      const ids = Array.isArray(stats?.coverVideoIds) && stats.coverVideoIds.length
        ? stats.coverVideoIds
        : (stats?.coverVideoId ? [stats.coverVideoId] : []);
      if (!ids.length) {
        return `<div class="pl-mosaic-grid m-1"><div class="mosaic-cell">${FALLBACK_THUMB_SVG}</div></div>`;
      }
      if (ids.length >= 4) {
        return `<div class="pl-mosaic-grid m-4">${ids.slice(0, 4).map((id) => `<div class="mosaic-cell">${thumbHtml(id)}</div>`).join('')}</div>`;
      }
      if (ids.length >= 2) {
        return `<div class="pl-mosaic-grid m-2">${ids.slice(0, 2).map((id) => `<div class="mosaic-cell">${thumbHtml(id)}</div>`).join('')}</div>`;
      }
      return `<div class="pl-mosaic-grid m-1"><div class="mosaic-cell">${thumbHtml(ids[0])}</div></div>`;
    };

    const syncSuggestedName = (itemById, channelName) => {
      if (newPlNameEdited) return;
      const picked = Array.from(checkedVideoIds).map((id) => itemById.get(id)).filter(Boolean);
      newPlNameFromSelection = SeriesGrouping.suggestPlaylistTitle(picked, channelName || '');
    };

    const positionRowPopover = () => {
      const pop = container.querySelector('.save-pl-popover');
      if (!pop || !rowPopoverVideoId) return;
      const trigger = container.querySelector(`[data-pl-row-pop="${CSS.escape ? CSS.escape(rowPopoverVideoId) : rowPopoverVideoId}"]`);
      if (!trigger || typeof trigger.getBoundingClientRect !== 'function') return;
      const rect = trigger.getBoundingClientRect();
      const bounds = pop.getBoundingClientRect();
      const vw = typeof window !== 'undefined' ? window.innerWidth : 1280;
      const vh = typeof window !== 'undefined' ? window.innerHeight : 820;
      const left = Math.max(12, Math.min(rect.right - bounds.width, vw - bounds.width - 12));
      const top = rect.bottom + 6 + bounds.height <= vh - 12
        ? rect.bottom + 6
        : Math.max(12, rect.top - bounds.height - 6);
      pop.style.left = `${left}px`;
      pop.style.top = `${top}px`;
    };

    const renderPopoverHtml = (vid, activePlaylists) => {
      if (rowPopoverVideoId !== vid) return '';
      return `
        <div class="save-pl-popover" role="dialog" aria-label="Lưu vào Playlist">
          <div class="spp-head">
            <span>Lưu vào Playlist</span>
            <button class="icon-sq-btn" style="width:22px;height:22px;" type="button" data-pl-row-pop-close aria-label="Đóng">${ico('close')}</button>
          </div>
          <div class="spp-list">
            ${activePlaylists.length
              ? activePlaylists.map((pl) => {
                  const has = (pl.episodes || []).some((e) => e.videoId === vid);
                  return `
                    <label class="spp-item${has ? ' checked' : ''}">
                      <span class="spp-item-left">
                        <input type="checkbox" data-pl-row-toggle-pl="${escapeHtml(pl.id)}" data-pl-row-vid="${escapeHtml(vid)}"${has ? ' checked' : ''} />
                        <span class="spp-item-title">${escapeHtml(pl.title)}</span>
                      </span>
                      <span class="spp-item-cnt">${pl.episodes?.length || 0}</span>
                    </label>`;
                }).join('')
              : '<p class="empty" style="padding:6px 4px;">Chưa có Playlist nào.</p>'}
          </div>
          <div class="spp-create-row">
            <input id="plRowPopInput" class="spp-input" type="text" value="${escapeHtml(rowPopoverNewName)}" placeholder="+ Tạo Playlist mới..." />
            <button class="btn-primary btn-xs" type="button" data-pl-row-pop-create="${escapeHtml(vid)}">Tạo</button>
          </div>
        </div>`;
    };

    const channelAvatarHtml = (chName) => {
      if (chName === 'Nhập từ máy tính' || chName === 'Video nhập từ máy') return ico('laptop');
      if (chName === 'Thư mục gốc') return ico('folder');
      return escapeHtml(String(chName || 'CH').slice(0, 2).toUpperCase());
    };

    const renderChannelPillHtml = (ch, isSelected) => `
      <button class="chan-pill${isSelected ? ' selected' : ''}" type="button" data-chan-select="${escapeHtml(ch.name)}">
        <span class="chan-pill-avatar">${channelAvatarHtml(ch.name)}</span>
        <span class="chan-pill-name">${escapeHtml(ch.name)}</span>
        <span class="chan-pill-cnt">${ch.items.length}</span>
      </button>`;

    const renderPlaylistCardHtml = (pl, itemById, fromMode) => {
      const stats = SeriesGrouping.computePlaylistStats(pl, itemById);
      const durStr = CloudLibrary.formatDuration(stats.totalDurationSec);
      const pct = stats.videoCount ? Math.round((stats.watchedCount / stats.videoCount) * 100) : 0;
      return `
        <article class="yt-pl-card" data-pl-open-from-chan="${escapeHtml(pl.id)}" data-pl-from="${escapeHtml(fromMode)}">
          <div class="yt-pl-thumb-wrap">
            <div class="yt-pl-thumb-inner">
              ${mosaicCoverHtml(stats)}
              <span class="yt-pl-count-strip">${ico('series')}<span>${stats.videoCount} video${durStr ? ` · ${escapeHtml(durStr)}` : ''}</span></span>
              ${stats.videoCount > 0 ? `<button class="pl-hover-play" type="button" data-pl-play-all="${escapeHtml(pl.id)}">${ico('play')}<span>Phát tất cả</span></button>` : ''}
              ${pct > 0 ? `<div class="pl-card-prog"><div class="pl-card-prog-fill" style="width:${pct}%"></div></div>` : ''}
            </div>
          </div>
          <div class="yt-pl-card-title" title="${escapeHtml(pl.title)}">${escapeHtml(pl.title)}</div>
          <div class="yt-pl-card-sub">
            <span class="pl-card-chan" style="display:inline-flex;align-items:center;gap:4px;">${ico('folder')}<span>${escapeHtml(stats.channelLabel)}</span></span>
            <span>Đã xem ${stats.watchedCount}/${stats.videoCount}</span>
          </div>
        </article>`;
    };

    const render = (items = latestItems, meta = latestMeta, force = false) => {
      latestItems = Array.isArray(items) ? items : [];
      latestMeta = meta || { series: {}, dismissedSuggestions: [] };

      const itemById = new Map(latestItems.map((i) => [i.videoId, i]));
      const activePlaylists = Object.values(latestMeta.series || {}).filter((s) => s && !s.deleted);
      const channels = SeriesGrouping.groupByChannel(latestItems);
      const suggestions = SeriesGrouping.suggestSeriesGroups(
        latestItems,
        latestMeta.series || {},
        latestMeta.dismissedSuggestions || [],
      );
      if (suggestionIndex >= suggestions.length) suggestionIndex = 0;

      if (!modeInitialized) {
        modeInitialized = true;
        viewMode = activePlaylists.length > 0 ? 'playlists' : 'channels';
      }

      if (viewMode === 'detail') {
        if (!selectedPlaylistId || !activePlaylists.some((s) => s.id === selectedPlaylistId)) {
          selectedPlaylistId = activePlaylists[0]?.id || null;
          if (!selectedPlaylistId) viewMode = 'channels';
        }
      }
      if (!selectedChannelName || !channels.some((c) => c.name === selectedChannelName)) {
        selectedChannelName = channels[0]?.name || null;
      }

      const sig = JSON.stringify([
        viewMode,
        returnMode,
        selectedPlaylistId,
        selectedChannelName,
        returnChannelName,
        railQuery,
        chanFilter,
        chanLayout,
        suggestionIndex,
        Array.from(checkedVideoIds),
        newPlNameFromSelection,
        showAppendMenu,
        rowPopoverVideoId,
        renamingPlaylist,
        confirmDeleteId,
        showAddVideoInline,
        addVideoQuery,
        showCreateModal,
        lastMovedVideoId,
        activePlaylists.map((s) => [s.id, s.title, s.autoNext, s.coverVideoId, (s.episodes || []).map((e) => e.videoId), syncedPlaylists.get(s.id) === JSON.stringify(s)]),
        channels.map((c) => [c.name, c.items.length, c.totalSize]),
        suggestions.map((sg) => [sg.signature, sg.items.length]),
        Boolean(pendingReorgPreviews),
        latestItems.map((i) => [i.videoId, i.title, i.localPath ? 1 : 0, Math.floor(Number(i.playback?.positionSec || 0)), Boolean(i.playback?.completed)]),
      ]);
      if (!force && sig === lastRenderSig && container.querySelector('.pl-workspace')) {
        return;
      }
      lastRenderSig = sig;

      const q = railQuery.trim().toLowerCase();
      const filteredChannels = channels.filter((c) => !q || c.name.toLowerCase().includes(q));
      const filteredPlaylists = activePlaylists.filter((p) => {
        if (!q) return true;
        const stats = SeriesGrouping.computePlaylistStats(p, itemById);
        return String(p.title || '').toLowerCase().includes(q)
          || String(stats.channelLabel || '').toLowerCase().includes(q);
      });

      const isPlTabActive = viewMode === 'playlists' || (viewMode === 'detail' && returnMode === 'playlists');
      const isChTabActive = viewMode === 'channels' || (viewMode === 'detail' && returnMode === 'channels');

      const topbarHtml = `
        <div class="pl-topbar">
          <div class="pl-topbar-left">
            <div class="pl-mode-seg" role="tablist" aria-label="Chế độ xem Playlist và Kênh">
              <button class="pl-mode-btn${isPlTabActive ? ' active' : ''}" type="button" data-pl-view-mode="playlists">
                ${ico('series')}<span>Tất cả Playlist</span><span class="pl-mode-cnt">${activePlaylists.length}</span>
              </button>
              <button class="pl-mode-btn${isChTabActive ? ' active' : ''}" type="button" data-pl-view-mode="channels">
                ${ico('folder')}<span>Kênh &amp; Thư mục</span><span class="pl-mode-cnt">${channels.length}</span>
              </button>
            </div>
          </div>
          <div class="pl-topbar-right">
            <input id="plRailSearch" class="search-input" style="width:225px;" type="search" value="${escapeHtml(railQuery)}" placeholder="Tìm playlist, kênh, tên tập..." aria-label="Tìm kênh hoặc playlist" />
            ${viewMode === 'channels' ? `
              <div class="view-layout-seg" title="Đổi bố cục danh sách / lưới">
                <button class="view-layout-btn${chanLayout === 'list' ? ' active' : ''}" type="button" data-chan-layout="list" aria-label="Xem dạng danh sách">${ico('list')}</button>
                <button class="view-layout-btn${chanLayout === 'grid' ? ' active' : ''}" type="button" data-chan-layout="grid" aria-label="Xem dạng lưới">${ico('grid')}</button>
              </div>` : ''}
            <button class="btn-ghost btn-xs" type="button" data-pl-sync title="Đồng bộ Playlist với Google Drive">${ico('sync')}<span>Đồng bộ</span></button>
            <button class="btn-primary btn-xs" type="button" data-pl-open-new>${ico('plus')}<span>Tạo Playlist</span></button>
          </div>
        </div>`;

      const createBoxHtml = showCreateModal
        ? `
          <div class="pl-quick-create-box">
            <div style="display:flex;align-items:center;gap:10px;flex:1;min-width:240px;">
              <span style="color:var(--accent-2);display:inline-flex;">${ico('series')}</span>
              <input id="plQuickCreateInput" class="search-input" style="flex:1;max-width:360px;" type="text" value="${escapeHtml(createModalTitle)}" placeholder="Nhập tên Playlist mới..." />
            </div>
            <div style="display:flex;gap:7px;">
              <button class="btn-ghost btn-xs" type="button" data-pl-cancel-new>Huỷ</button>
              <button class="btn-primary btn-xs" type="button" data-pl-confirm-new>Tạo &amp; Mở Playlist</button>
            </div>
          </div>`
        : '';

      let bodyHtml = `
        <div class="empty-card" style="margin:auto;max-width:460px;">
          <p class="empty-title">Chưa có Playlist hoặc Kênh nào</p>
          <p class="empty-desc">Đồng bộ Google Drive hoặc nhập video từ máy tính để bắt đầu sắp xếp Playlist kiểu YouTube.</p>
        </div>`;

      // MODE A: ALL PLAYLISTS OVERVIEW
      if (viewMode === 'playlists') {
        const activeSuggest = suggestions[suggestionIndex] || null;
        const suggestBannerHtml = activeSuggest
          ? `
            <div class="smart-suggest-bar">
              <div class="ss-left">
                <span class="ss-tag">${ico('sparkles')}<span>Gợi ý tạo Playlist</span></span>
                <span>Phát hiện <strong>${activeSuggest.items.length} video</strong> khớp mẫu <strong>«${escapeHtml(activeSuggest.title)}»</strong>${activeSuggest.channelFolder ? ` trong kênh <strong>${escapeHtml(activeSuggest.channelFolder)}</strong>` : ''}</span>
              </div>
              <div style="display:flex;gap:6px;flex-wrap:wrap;">
                <button class="btn-primary btn-xs" type="button" data-pl-accept-suggest="${escapeHtml(activeSuggest.signature)}">${ico('plus')}<span>Tạo Playlist (1-click)</span></button>
                ${suggestions.length > 1 ? '<button class="btn-ghost btn-xs" type="button" data-pl-next-suggest>Gợi ý kế</button>' : ''}
                <button class="btn-ghost btn-xs" type="button" data-pl-dismiss-suggest="${escapeHtml(activeSuggest.signature)}">Bỏ qua</button>
              </div>
            </div>`
          : '';

        const plCardsHtml = filteredPlaylists.length
          ? `<div class="yt-pl-grid">${filteredPlaylists.map((pl) => renderPlaylistCardHtml(pl, itemById, 'playlists')).join('')}</div>`
          : `<div class="pl-empty-inline">${activePlaylists.length ? 'Không có Playlist nào khớp từ khoá tìm kiếm.' : 'Chưa có Playlist nào. Chuyển sang mục Kênh & Thư mục để chọn video hoặc bấm "+ Tạo Playlist".'}</div>`;

        bodyHtml = `
          ${suggestBannerHtml}
          <div>
            <div class="subsec-bar" style="margin-bottom:10px;">
              <h2 class="subsec-title">Bộ sưu tập Playlist của bạn (${filteredPlaylists.length}) <span class="subsec-hint">· Rê chuột để Phát tất cả hoặc bấm vào thẻ để sắp xếp tập</span></h2>
            </div>
            ${plCardsHtml}
          </div>
          ${filteredChannels.length
            ? `
              <div>
                <div class="subsec-bar" style="margin-bottom:8px;">
                  <h3 class="subsec-title">Khám phá nhanh theo Kênh &amp; Thư mục (${filteredChannels.length})</h3>
                </div>
                <div class="chan-strip">${filteredChannels.map((ch) => renderChannelPillHtml(ch, false)).join('')}</div>
              </div>`
            : ''}`;
      }

      // MODE B: CHANNEL HUB (Zero Nested Left Rail)
      const selectedChannel = viewMode === 'channels'
        ? (channels.find((c) => c.name === selectedChannelName) || channels[0] || null)
        : null;

      if (viewMode === 'channels' && selectedChannel) {
        const chName = selectedChannel.name;
        const chItemsAll = selectedChannel.items || [];
        const chItems = q
          ? chItemsAll.filter((it) => String(it.title || '').toLowerCase().includes(q))
          : chItemsAll;
        const chPlaylists = SeriesGrouping.playlistsForChannel(activePlaylists, chName, itemById);
        const channelSuggestions = suggestions.filter((sg) => !sg.channelFolder || sg.channelFolder === chName);
        const activeSuggest = channelSuggestions[suggestionIndex % Math.max(1, channelSuggestions.length)] || suggestions[suggestionIndex] || null;

        const ungroupedItems = chItems.filter((it) => SeriesGrouping.playlistsForVideo(activePlaylists, it.videoId).length === 0);
        const visibleVideos = chanFilter === 'ungrouped' ? ungroupedItems : chItems;

        const suggestBannerHtml = activeSuggest
          ? `
            <div class="smart-suggest-bar">
              <div class="ss-left">
                <span class="ss-tag">${ico('sparkles')}<span>Gợi ý tạo Playlist</span></span>
                <span>Phát hiện <strong>${activeSuggest.items.length} video</strong> khớp mẫu <strong>«${escapeHtml(activeSuggest.title)}»</strong>${activeSuggest.channelFolder ? ` trong kênh <strong>${escapeHtml(activeSuggest.channelFolder)}</strong>` : ''}</span>
              </div>
              <div style="display:flex;gap:6px;flex-wrap:wrap;">
                <button class="btn-primary btn-xs" type="button" data-pl-accept-suggest="${escapeHtml(activeSuggest.signature)}">${ico('plus')}<span>Tạo Playlist (1-click)</span></button>
                ${suggestions.length > 1 ? '<button class="btn-ghost btn-xs" type="button" data-pl-next-suggest>Gợi ý kế</button>' : ''}
                <button class="btn-ghost btn-xs" type="button" data-pl-dismiss-suggest="${escapeHtml(activeSuggest.signature)}">Bỏ qua</button>
              </div>
            </div>`
          : '';

        const plCardsHtml = chPlaylists.length
          ? `<div class="yt-pl-grid">${chPlaylists.map((pl) => renderPlaylistCardHtml(pl, itemById, 'channels')).join('')}</div>`
          : '<div class="pl-empty-inline">Kênh này chưa có Playlist nào. Tích chọn các video bên dưới để tạo Playlist đầu tiên.</div>';

        const videoRowsHtml = visibleVideos.length
          ? (chanLayout === 'grid'
              ? `<div class="video-grid">${visibleVideos.map((it, rowIdx) => {
                  const checked = checkedVideoIds.has(it.videoId);
                  const inPls = SeriesGrouping.playlistsForVideo(activePlaylists, it.videoId);
                  const dur = CloudLibrary.formatDuration(it.durationSec);
                  const sz = CloudLibrary.formatBytes(it.size);
                  const pos = Number(it.playback?.positionSec || 0);
                  const totalDur = Number(it.playback?.durationSec || it.durationSec || 0);
                  const pct = totalDur > 0 ? Math.min(100, Math.round((pos / totalDur) * 100)) : 0;
                  const isDone = Boolean(it.playback?.completed) || pct >= 92;
                  const isPopOpen = rowPopoverVideoId === it.videoId;
                  return `
                    <article class="media-card${checked ? ' is-selected' : ''}${isPopOpen ? ' popover-host' : ''}" data-chan-row-idx="${rowIdx}">
                      <div class="thumb-box" data-chan-play="${escapeHtml(it.videoId)}">
                        ${thumbHtml(it.videoId, 'thumb-img')}
                        <div class="thumb-play-veil"><div class="thumb-play-circle">${ico('play')}</div></div>
                        <div class="thumb-top-badges">
                          <div class="badge-group">
                            ${it.hasSub === true || it.subCache ? '<span class="m-badge vietsub">Vietsub</span>' : ''}
                            ${String(it.subCache?.source || '').includes('ocr') ? '<span class="m-badge ocr">OCR</span>' : ''}
                            ${it.localPath ? '<span class="m-badge local">Offline</span>' : ''}
                          </div>
                          <input class="gal-card-check" type="checkbox" data-chan-toggle-vid="${escapeHtml(it.videoId)}" data-chan-idx="${rowIdx}"${checked ? ' checked' : ''} aria-label="Chọn ${escapeHtml(it.title)}" />
                        </div>
                        ${dur ? `<span class="thumb-duration">${escapeHtml(dur)}</span>` : ''}
                        ${pos > 3 ? `<div class="resume-track"><div class="resume-fill${isDone ? ' done' : ''}" style="width:${isDone ? 100 : pct}%"></div></div>` : ''}
                      </div>
                      <div class="card-body">
                        <h3 class="card-title" title="${escapeHtml(it.title)}">${escapeHtml(it.title)}</h3>
                        <div class="card-submeta">
                          <span class="card-channel">${escapeHtml(chName)}</span>
                          <span class="card-size">${escapeHtml(sz || '—')}</span>
                        </div>
                        <div class="card-foot">
                          <button class="play-inline-btn" type="button" data-chan-play="${escapeHtml(it.videoId)}">${ico('play')}<span>Phát</span></button>
                          <button class="mini-act-btn${inPls.length ? ' in-pl' : ''}" type="button" data-pl-row-pop="${escapeHtml(it.videoId)}">${inPls.length ? `✓ Playlist (${inPls.length})` : '+ Playlist'}</button>
                        </div>
                      </div>
                      ${renderPopoverHtml(it.videoId, activePlaylists)}
                    </article>`;
                }).join('')}</div>`
              : `<div class="chan-vid-list">${visibleVideos.map((it, rowIdx) => {
                  const checked = checkedVideoIds.has(it.videoId);
                  const inPls = SeriesGrouping.playlistsForVideo(activePlaylists, it.videoId);
                  const dur = CloudLibrary.formatDuration(it.durationSec);
                  const sz = CloudLibrary.formatBytes(it.size);
                  const pos = Number(it.playback?.positionSec || 0);
                  const totalDur = Number(it.playback?.durationSec || it.durationSec || 0);
                  const pct = totalDur > 0 ? Math.min(100, Math.round((pos / totalDur) * 100)) : 0;
                  const isDone = Boolean(it.playback?.completed) || pct >= 92;
                  const isPopOpen = rowPopoverVideoId === it.videoId;
                  return `
                    <div class="chan-vid-row${checked ? ' is-checked' : ''}${isPopOpen ? ' popover-host' : ''}" data-chan-row-idx="${rowIdx}">
                      <input class="vid-check" type="checkbox" data-chan-toggle-vid="${escapeHtml(it.videoId)}" data-chan-idx="${rowIdx}"${checked ? ' checked' : ''} aria-label="Chọn ${escapeHtml(it.title)}" />
                      <div class="row-thumb" data-chan-play="${escapeHtml(it.videoId)}">
                        ${thumbHtml(it.videoId)}
                        <div class="thumb-play-veil"><div class="thumb-play-circle">${ico('play')}</div></div>
                        ${dur ? `<span class="row-dur">${escapeHtml(dur)}</span>` : ''}
                        ${pos > 3 ? `<div class="row-prog"><div class="row-prog-fill${isDone ? ' done' : ''}" style="width:${isDone ? 100 : pct}%"></div></div>` : ''}
                      </div>
                      <div class="row-main">
                        <div class="row-title" title="${escapeHtml(it.title)}">${escapeHtml(it.title)}</div>
                        <div class="row-meta">
                          ${it.hasSub === true || it.subCache ? '<span class="tag-mini vietsub">Vietsub</span>' : ''}
                          ${String(it.subCache?.source || '').includes('ocr') ? '<span class="tag-mini ocr">OCR</span>' : ''}
                          ${it.localPath ? '<span class="tag-mini local">✓ Đã lưu máy</span>' : '<span>Drive Cloud</span>'}
                          ${sz ? `<span class="mono">· ${escapeHtml(sz)}</span>` : ''}
                          ${pos > 3 && !isDone ? `<span>· Đang xem ${TheaterPlayer.formatTime(pos)}</span>` : ''}
                          ${inPls.map((p) => `<span class="pl-membership-chip">${ico('series')}<span>${escapeHtml(p.title)}</span></span>`).join('')}
                        </div>
                      </div>
                      <div class="row-actions">
                        <button class="btn-secondary btn-xs" type="button" data-chan-play="${escapeHtml(it.videoId)}">${ico('play')}<span>Phát</span></button>
                        <button class="btn-ghost btn-xs${inPls.length ? ' is-on' : ''}" type="button" data-pl-row-pop="${escapeHtml(it.videoId)}">${inPls.length ? `${ico('check')}<span>Playlist (${inPls.length})</span>` : `${ico('plus')}<span>Playlist</span>`}</button>
                      </div>
                      ${renderPopoverHtml(it.videoId, activePlaylists)}
                    </div>`;
                }).join('')}</div>`)
          : '<p class="empty" style="padding:14px 0;">Không có video nào khớp bộ lọc.</p>';

        bodyHtml = `
          <div class="chan-strip">${channels.map((ch) => renderChannelPillHtml(ch, ch.name === chName)).join('')}</div>
          <div class="chan-hero">
            <div class="chan-hero-left">
              <div class="chan-hero-avatar">${channelAvatarHtml(chName)}</div>
              <div>
                <h2 class="chan-hero-title">${escapeHtml(chName)}</h2>
                <div class="chan-hero-meta">
                  <span class="sync-pill">${ico('check')}<span>Kênh Drive</span></span>
                  <span>${chPlaylists.length} playlist · ${chItemsAll.length} video${selectedChannel.totalSize ? ` · ${CloudLibrary.formatBytes(selectedChannel.totalSize)}` : ''}</span>
                </div>
              </div>
            </div>
            <div style="display:flex;gap:8px;flex-wrap:wrap;">
              ${ungroupedItems.length ? `<button class="btn-ghost btn-xs" type="button" data-chan-select-ungrouped>Chọn chưa gộp (${ungroupedItems.length})</button>` : ''}
              ${chItemsAll[0] ? `<button class="btn-primary btn-xs" type="button" data-chan-play-all="${escapeHtml(chName)}">${ico('play')}<span>Phát tất cả</span></button>` : ''}
            </div>
          </div>

          ${suggestBannerHtml}

          <div>
            <div class="subsec-bar" style="margin-bottom:9px;">
              <h3 class="subsec-title">Playlist trong kênh này (${chPlaylists.length})</h3>
              <span class="subsec-hint">Bấm vào thẻ Playlist để xem danh sách video, kéo thả sắp xếp hoặc Phát tất cả</span>
            </div>
            ${plCardsHtml}
          </div>

          <div>
            <div class="subsec-bar" style="margin-bottom:9px;">
              <h3 class="subsec-title">
                Video trong kênh (${chItems.length})
                <span class="subsec-hint">· Tích chọn video để gom nhanh vào Playlist</span>
              </h3>
              <div style="display:flex;gap:6px;">
                <button class="chip${chanFilter === 'all' ? ' active' : ''}" type="button" data-chan-flt="all">Tất cả <span class="chip-num">${chItems.length}</span></button>
                <button class="chip${chanFilter === 'ungrouped' ? ' active' : ''}" type="button" data-chan-flt="ungrouped">Chưa vào Playlist <span class="chip-num">${ungroupedItems.length}</span></button>
              </div>
            </div>
            ${videoRowsHtml}
          </div>`;
      }

      // MODE C: PLAYLIST DETAIL (2x2 Mosaic Hero + Drag-to-Reorder + 1-Click Cover Pin)
      const selectedPl = viewMode === 'detail'
        ? activePlaylists.find((s) => s.id === selectedPlaylistId) || null
        : null;

      if (viewMode === 'detail' && selectedPl) {
        const stats = SeriesGrouping.computePlaylistStats(selectedPl, itemById);
        const durStr = CloudLibrary.formatDuration(stats.totalDurationSec);
        const backChannel = returnChannelName || selectedPl.channelFolder || channels[0]?.name || null;
        const backBtnHtml = returnMode === 'channels' && backChannel
          ? `<button class="btn-ghost btn-xs" type="button" data-pl-back-chan="${escapeHtml(backChannel)}">${ico('arrowLeft')}<span>Quay lại kênh ${escapeHtml(backChannel)}</span></button>`
          : `<button class="btn-ghost btn-xs" type="button" data-pl-view-mode="playlists">${ico('arrowLeft')}<span>Tất cả Playlist</span></button>`;

        const epIds = new Set((selectedPl.episodes || []).map((e) => e.videoId));
        const addQ = addVideoQuery.trim().toLowerCase();
        const addCandidates = latestItems
          .filter((it) => !epIds.has(it.videoId))
          .filter((it) => !addQ || String(it.title || '').toLowerCase().includes(addQ));

        const titleAreaHtml = renamingPlaylist
          ? `
            <div style="display:flex;gap:7px;align-items:center;flex-wrap:wrap;">
              <input id="plRenameInput" class="search-input" style="width:280px;font-weight:700;" type="text" value="${escapeHtml(renameDraft || selectedPl.title)}" />
              <button class="btn-primary btn-xs" type="button" data-pl-save-rename>Lưu tên</button>
              <button class="btn-ghost btn-xs" type="button" data-pl-cancel-rename>Huỷ</button>
            </div>`
          : `
            <div class="pl-hero-title-row">
              <h2 class="pl-hero-title" title="${escapeHtml(selectedPl.title)}">${escapeHtml(selectedPl.title)}</h2>
              <button class="icon-sq-btn" type="button" data-pl-start-rename title="Đổi tên Playlist">${ico('edit')}</button>
            </div>`;

        const addInlineHtml = showAddVideoInline
          ? `
            <div class="pl-add-inline-box">
              <div style="display:flex;justify-content:space-between;align-items:center;gap:8px;flex-wrap:wrap;">
                <strong style="font-size:12.5px;">Thêm nhanh video vào «${escapeHtml(selectedPl.title)}»</strong>
                <div style="display:flex;gap:6px;align-items:center;">
                  <input id="plAddVidSearch" class="search-input" style="width:210px;height:28px;" type="search" value="${escapeHtml(addVideoQuery)}" placeholder="Tìm video để thêm..." />
                  <button class="btn-ghost btn-xs" type="button" data-pl-toggle-add>Đóng</button>
                </div>
              </div>
              <div class="pl-add-candidates">
                ${addCandidates.length
                  ? addCandidates.slice(0, 12).map((v) => `
                      <button class="btn-secondary btn-xs" type="button" data-pl-add-vid="${escapeHtml(v.videoId)}" title="${escapeHtml(v.title)}">${ico('plus')}<span>${escapeHtml(v.title.slice(0, 38))}${v.title.length > 38 ? '…' : ''}</span></button>
                    `).join('')
                  : '<span style="font-size:11.5px;color:var(--text-3);">Không còn video phù hợp để thêm.</span>'}
              </div>
            </div>`
          : '';

        const deleteBtnHtml = confirmDeleteId === selectedPl.id
          ? `
            <div style="display:inline-flex;align-items:center;gap:6px;padding:2px 8px;border-radius:8px;background:var(--rose-bg);border:1px solid var(--rose-bd);">
              <span style="font-size:11px;color:var(--rose-tx);">Xoá Playlist (giữ tệp Drive)?</span>
              <button class="btn-danger-ghost btn-xs" style="height:23px;" type="button" data-pl-confirm-delete="${escapeHtml(selectedPl.id)}">Xác nhận</button>
              <button class="btn-ghost btn-xs" style="height:23px;" type="button" data-pl-cancel-delete>Huỷ</button>
            </div>`
          : `<button class="btn-danger-ghost btn-xs" type="button" data-pl-ask-delete="${escapeHtml(selectedPl.id)}">${ico('trash')}<span>Xoá Playlist</span></button>`;

        const trackRowsHtml = (selectedPl.episodes || []).map((ep, idx) => {
          const item = itemById.get(ep.videoId);
          const title = ep.customTitle || item?.title || ep.videoId;
          const dur = CloudLibrary.formatDuration(item?.durationSec);
          const sz = CloudLibrary.formatBytes(item?.size);
          const chLabel = SeriesGrouping.resolveChannelName(item);
          const pos = Number(item?.playback?.positionSec || 0);
          const totalDur = Number(item?.playback?.durationSec || item?.durationSec || 0);
          const pct = totalDur > 0 ? Math.min(100, Math.round((pos / totalDur) * 100)) : 0;
          const isDone = Boolean(item?.playback?.completed) || pct >= 92;
          const isCover = selectedPl.coverVideoId === ep.videoId;
          const movedCls = lastMovedVideoId === ep.videoId ? ' was-moved' : '';

          return `
            <div class="pl-track-row${movedCls}" draggable="true" data-track-idx="${idx}" data-track-vid="${escapeHtml(ep.videoId)}">
              <span class="drag-grip" title="Kéo thả để đổi thứ tự phát">${ico('grip')}</span>
              <span class="pl-track-idx">${idx + 1}</span>
              <div class="row-thumb" data-pl-play="${escapeHtml(ep.videoId)}">
                ${thumbHtml(ep.videoId)}
                <div class="thumb-play-veil"><div class="thumb-play-circle">${ico('play')}</div></div>
                ${dur ? `<span class="row-dur">${escapeHtml(dur)}</span>` : ''}
                ${pos > 3 ? `<div class="row-prog"><div class="row-prog-fill${isDone ? ' done' : ''}" style="width:${isDone ? 100 : pct}%"></div></div>` : ''}
              </div>
              <div class="row-main">
                <div class="row-title" title="${escapeHtml(title)}">${escapeHtml(title)}</div>
                <div class="row-meta">
                  ${item ? `<span>${escapeHtml(chLabel)}</span>` : ''}
                  ${item?.hasSub === true || item?.subCache ? '<span class="tag-mini vietsub">Vietsub</span>' : ''}
                  ${String(item?.subCache?.source || '').includes('ocr') ? '<span class="tag-mini ocr">OCR</span>' : ''}
                  <span>· ${item?.localPath ? '✓ Đã lưu về máy' : 'Drive Cloud'}${sz ? ` · ${sz}` : ''}</span>
                </div>
              </div>
              <div class="row-actions">
                <button class="btn-secondary btn-xs" type="button" data-pl-play="${escapeHtml(ep.videoId)}">${ico('play')}<span>Phát</span></button>
                <button class="icon-sq-btn${isCover ? ' is-active' : ''}" type="button" data-pl-set-cover="${escapeHtml(ep.videoId)}" title="${isCover ? 'Đang ghim làm ảnh bìa (bấm để quay về bìa ghép 2×2)' : 'Ghim tập này làm ảnh bìa Playlist'}">${ico('star')}</button>
                <button class="icon-sq-btn" type="button" data-pl-move="up" data-idx="${idx}" ${idx === 0 ? 'disabled' : ''} title="Chuyển lên">${ico('arrowUp')}</button>
                <button class="icon-sq-btn" type="button" data-pl-move="down" data-idx="${idx}" ${idx === selectedPl.episodes.length - 1 ? 'disabled' : ''} title="Chuyển xuống">${ico('arrowDown')}</button>
                <button class="icon-sq-btn" type="button" data-pl-remove-vid="${escapeHtml(ep.videoId)}" title="Gỡ khỏi Playlist">${ico('close')}</button>
              </div>
            </div>`;
        }).join('');

        const previewHtml = pendingReorgPreviews
          ? `
            <div class="reorg-preview-box">
              <div style="font-size:12px;font-weight:600;margin-bottom:6px;">Xem trước chuyển ${pendingReorgPreviews.filter((p) => !p.skipReason).length} tệp trên Google Drive:</div>
              <div style="max-height:110px;overflow-y:auto;font-family:var(--sub-mono);font-size:10.5px;color:var(--text-2);">
                ${pendingReorgPreviews.map((p) => `<div>${escapeHtml(p.srcRemotePath || p.videoId)} → ${escapeHtml(p.dstRemotePath || p.skipReason)}</div>`).join('')}
              </div>
              <div style="display:flex;gap:6px;justify-content:flex-end;margin-top:8px;">
                <button class="btn-ghost btn-xs" type="button" data-reorg-cancel>Huỷ</button>
                <button class="btn-primary btn-xs" type="button" data-reorg-confirm>✓ Xác nhận chuyển trên Drive</button>
              </div>
            </div>`
          : '';

        bodyHtml = `
          <div class="pl-hero-toprow">
            ${backBtnHtml}
            ${syncedPlaylists.get(selectedPl.id) === JSON.stringify(selectedPl)
              ? `<span class="sync-pill">${ico('check')}<span>Đã đồng bộ Cloud</span></span>`
              : '<span class="sync-pill local">Lưu cục bộ · chưa đồng bộ</span>'}
          </div>

          <div class="pl-detail-hero">
            <div class="pl-hero-cover">
              ${mosaicCoverHtml(stats)}
              <div class="pl-hero-cover-badge">
                <span>${stats.videoCount} video</span>
                ${durStr ? `<span>${escapeHtml(durStr)}</span>` : ''}
              </div>
            </div>
            <div class="pl-hero-info">
              ${titleAreaHtml}
              <div class="pl-hero-stats">
                <span style="display:inline-flex;align-items:center;gap:5px;">${ico('folder')}<span>${escapeHtml(stats.channelLabel)}</span></span>
                <span>·</span>
                <span><strong>${stats.videoCount} video</strong>${durStr ? ` (${escapeHtml(durStr)})` : ''}</span>
                <span>·</span>
                <span>Đã xem ${stats.watchedCount}/${stats.videoCount}</span>
              </div>
              <div class="pl-hero-cta-row">
                ${selectedPl.episodes[0] ? `<button class="btn-primary btn-xs" type="button" data-pl-play-all="${escapeHtml(selectedPl.id)}">${ico('play')}<span>Phát tất cả</span></button>` : ''}
                ${selectedPl.episodes.length > 1 ? `<button class="btn-secondary btn-xs" type="button" data-pl-shuffle="${escapeHtml(selectedPl.id)}">${ico('shuffle')}<span>Phát ngẫu nhiên</span></button>` : ''}
                <button class="btn-ghost btn-xs" type="button" data-pl-toggle-add>${ico('plus')}<span>Thêm video</span></button>
                <button class="btn-ghost btn-xs${selectedPl.autoNext ? ' is-on' : ''}" type="button" data-pl-toggle-autonext="${escapeHtml(selectedPl.id)}">${ico('repeat')}<span>Tự chuyển: ${selectedPl.autoNext ? 'BẬT' : 'TẮT'}</span></button>
                ${deleteBtnHtml}
              </div>
            </div>
          </div>

          ${addInlineHtml}

          <div>
            <div class="subsec-bar" style="margin-bottom:8px;">
              <h3 class="subsec-title">Danh sách phát (${selectedPl.episodes.length}) <span class="subsec-hint">· Kéo thả để sắp xếp hoặc bấm ↑ / ↓</span></h3>
            </div>
            ${trackRowsHtml
              ? `<div class="clean-list-panel">${trackRowsHtml}</div>`
              : '<div class="pl-empty-inline">Playlist này chưa có video nào. Bấm "+ Thêm video" để thêm.</div>'}
          </div>

          <details class="drive-reorg-details"${pendingReorgPreviews ? ' open' : ''}>
            <summary class="drive-reorg-summary">
              <span style="display:inline-flex;align-items:center;gap:6px;">${ico('folder')}<span>Tổ chức lại tệp trên Google Drive (tuỳ chọn nâng cao)</span></span>
              <span class="dm-code">Đích: Playlists/${escapeHtml(selectedPl.title)}/</span>
            </summary>
            <div class="drive-move-box" style="margin-top:10px;">
              <div class="dm-paths">
                <div class="dm-title">Di chuyển vật lý các tệp của Playlist vào một thư mục Drive riêng</div>
                <div class="dm-code">Mặc định giữ nguyên tệp gốc như Playlist YouTube.</div>
              </div>
              <button class="btn-secondary btn-xs" type="button" data-reorg-preview="${escapeHtml(selectedPl.id)}">Xem trước &amp; Chuyển thư mục…</button>
            </div>
            ${previewHtml}
          </details>`;
      }

      const selCount = viewMode === 'channels' ? checkedVideoIds.size : 0;
      const appendMenuHtml = showAppendMenu
        ? `
          <div class="sab-menu">
            <div style="font-size:11px;font-weight:700;color:var(--text-1);padding:2px 4px 4px;">Thêm ${selCount} video vào:</div>
            ${activePlaylists.length
              ? activePlaylists.map((pl) => `
                  <button class="sab-menu-item" type="button" data-sab-append-pl="${escapeHtml(pl.id)}">
                    <span style="overflow:hidden;text-overflow:ellipsis;white-space:nowrap;">${escapeHtml(pl.title)}</span>
                    <span style="font-family:var(--font-mono);color:var(--text-3);">${pl.episodes?.length || 0}</span>
                  </button>`).join('')
              : '<span style="font-size:11px;color:var(--text-3);padding:4px;">Chưa có Playlist nào.</span>'}
          </div>`
        : '';

      const dockHtml = `
        <div class="selection-action-bar${selCount === 0 ? ' hidden' : ''}">
          <div class="sab-left">
            <span class="sab-count">✓ Đã chọn ${selCount} video</span>
            <input id="sabPlNameInput" class="sab-input" type="text" value="${escapeHtml(newPlNameFromSelection)}" placeholder="Đặt tên Playlist mới..." />
          </div>
          <div class="sab-actions">
            ${appendMenuHtml}
            <button class="btn-primary btn-xs" type="button" data-sab-create-pl>${ico('plus')}<span>Tạo Playlist (${selCount})</span></button>
            <button class="btn-secondary btn-xs" type="button" data-sab-toggle-append>Thêm vào Playlist ▾</button>
            <button class="btn-ghost btn-xs" type="button" data-sab-play>${ico('play')}<span>Phát</span></button>
            <button class="btn-ghost btn-xs" type="button" data-sab-clear>Bỏ chọn</button>
          </div>
        </div>`;

      container.innerHTML = `<div class="pl-workspace pl-canvas">${topbarHtml}${createBoxHtml}${bodyHtml}${dockHtml}</div>`;
      lastMovedVideoId = null;
      positionRowPopover();
    };

    container.addEventListener('input', (e) => {
      if (e.target.id === 'plRailSearch') {
        railQuery = e.target.value || '';
        render(latestItems, latestMeta, true);
        const inp = container.querySelector('#plRailSearch');
        if (inp) {
          inp.focus();
          inp.setSelectionRange(inp.value.length, inp.value.length);
        }
        return;
      }
      if (e.target.id === 'sabPlNameInput') {
        newPlNameFromSelection = e.target.value || '';
        newPlNameEdited = true;
        return;
      }
      if (e.target.id === 'plRenameInput') {
        renameDraft = e.target.value || '';
        return;
      }
      if (e.target.id === 'plQuickCreateInput') {
        createModalTitle = e.target.value || '';
        return;
      }
      if (e.target.id === 'plRowPopInput') {
        rowPopoverNewName = e.target.value || '';
        return;
      }
      if (e.target.id === 'plAddVidSearch') {
        addVideoQuery = e.target.value || '';
        render(latestItems, latestMeta, true);
        const inp = container.querySelector('#plAddVidSearch');
        if (inp) {
          inp.focus();
          inp.setSelectionRange(inp.value.length, inp.value.length);
        }
      }
    });

    container.addEventListener('keydown', (e) => {
      if (e.target.id === 'plRenameInput') {
        if (e.key === 'Enter') {
          e.preventDefault();
          container.querySelector('[data-pl-save-rename]')?.click();
        } else if (e.key === 'Escape') {
          renamingPlaylist = false;
          render(latestItems, latestMeta, true);
        }
      } else if (e.target.id === 'plQuickCreateInput' && e.key === 'Enter') {
        e.preventDefault();
        container.querySelector('[data-pl-confirm-new]')?.click();
      } else if (e.target.id === 'sabPlNameInput' && e.key === 'Enter') {
        e.preventDefault();
        container.querySelector('[data-sab-create-pl]')?.click();
      } else if (e.target.id === 'plRowPopInput' && e.key === 'Enter') {
        e.preventDefault();
        container.querySelector('[data-pl-row-pop-create]')?.click();
      } else if (e.key === 'Escape' && rowPopoverVideoId) {
        rowPopoverVideoId = null;
        render(latestItems, latestMeta, true);
      }
    });

    container.addEventListener('change', async (e) => {
      const rowPopChk = e.target.closest('[data-pl-row-toggle-pl]');
      if (rowPopChk) {
        const plId = rowPopChk.getAttribute('data-pl-row-toggle-pl');
        const vid = rowPopChk.getAttribute('data-pl-row-vid');
        const it = latestItems.find((x) => x.videoId === vid);
        const nextMeta = await invokeCmd('update_playlist_videos', {
          playlistId: plId,
          addVideos: e.target.checked ? [{ videoId: vid, customTitle: it?.title || null }] : [],
          removeVideoIds: e.target.checked ? [] : [vid],
        });
        if (onMetaUpdated) onMetaUpdated(nextMeta);
        render(latestItems, nextMeta, true);
        const plTitle = nextMeta?.series?.[plId]?.title || 'Playlist';
        onToast(e.target.checked ? `Đã lưu vào «${plTitle}»` : `Đã gỡ khỏi «${plTitle}»`);
      }
    });

    // HTML5 Drag-to-Reorder inside Playlist Detail
    container.addEventListener('dragstart', (e) => {
      const row = e.target.closest('.pl-track-row[data-track-idx]');
      if (!row) return;
      dragSourceIdx = Number(row.getAttribute('data-track-idx'));
      row.classList.add('is-dragging');
      if (e.dataTransfer) e.dataTransfer.effectAllowed = 'move';
    });

    container.addEventListener('dragend', () => {
      dragSourceIdx = null;
      container.querySelectorAll('.pl-track-row').forEach((r) => r.classList.remove('is-dragging', 'drop-above', 'drop-below'));
    });

    container.addEventListener('dragover', (e) => {
      const row = e.target.closest('.pl-track-row[data-track-idx]');
      if (!row || dragSourceIdx === null) return;
      e.preventDefault();
      const idx = Number(row.getAttribute('data-track-idx'));
      container.querySelectorAll('.pl-track-row').forEach((r) => r.classList.remove('drop-above', 'drop-below'));
      if (idx !== dragSourceIdx) {
        row.classList.add(idx < dragSourceIdx ? 'drop-above' : 'drop-below');
      }
    });

    container.addEventListener('drop', async (e) => {
      const row = e.target.closest('.pl-track-row[data-track-idx]');
      if (!row || dragSourceIdx === null || !selectedPlaylistId) return;
      e.preventDefault();
      const toIdx = Number(row.getAttribute('data-track-idx'));
      const fromIdx = dragSourceIdx;
      dragSourceIdx = null;
      const pl = latestMeta?.series?.[selectedPlaylistId];
      if (!pl || fromIdx === toIdx || fromIdx < 0 || toIdx < 0) return;
      const ids = (pl.episodes || []).map((ep) => ep.videoId);
      const [moved] = ids.splice(fromIdx, 1);
      if (!moved) return;
      ids.splice(toIdx, 0, moved);
      lastMovedVideoId = moved;
      const nextMeta = await invokeCmd('reorder_series_episodes', {
        seriesId: selectedPlaylistId,
        episodeIds: ids,
      });
      if (onMetaUpdated) onMetaUpdated(nextMeta);
      render(latestItems, nextMeta, true);
    });

    container.addEventListener('click', async (e) => {
      const chk = e.target.closest('[data-chan-toggle-vid]');
      if (chk) {
        const vid = chk.getAttribute('data-chan-toggle-vid');
        const idx = Number(chk.getAttribute('data-chan-idx'));
        const channels = SeriesGrouping.groupByChannel(latestItems);
        const ch = channels.find((c) => c.name === selectedChannelName);
        const activePls = Object.values(latestMeta?.series || {}).filter((s) => s && !s.deleted);
        const chItems = ch?.items || [];
        const visible = chanFilter === 'ungrouped'
          ? chItems.filter((it) => SeriesGrouping.playlistsForVideo(activePls, it.videoId).length === 0)
          : chItems;

        if (e.shiftKey && lastCheckedIdx >= 0 && Number.isFinite(idx)) {
          const [lo, hi] = [Math.min(lastCheckedIdx, idx), Math.max(lastCheckedIdx, idx)];
          for (let i = lo; i <= hi; i += 1) {
            if (visible[i]?.videoId) {
              if (chk.checked) checkedVideoIds.add(visible[i].videoId);
              else checkedVideoIds.delete(visible[i].videoId);
            }
          }
        } else if (chk.checked) {
          checkedVideoIds.add(vid);
        } else {
          checkedVideoIds.delete(vid);
        }
        lastCheckedIdx = idx;
        if (checkedVideoIds.size === 0) {
          newPlNameEdited = false;
          showAppendMenu = false;
        }
        syncSuggestedName(new Map(latestItems.map((i) => [i.videoId, i])), selectedChannelName);
        render(latestItems, latestMeta, true);
        return;
      }

      if (rowPopoverVideoId && !e.target.closest('.save-pl-popover') && !e.target.closest('[data-pl-row-pop]')) {
        rowPopoverVideoId = null;
        render(latestItems, latestMeta, true);
      }

      if (showAppendMenu && !e.target.closest('.sab-actions')) {
        showAppendMenu = false;
        render(latestItems, latestMeta, true);
      }

      const modeBtn = e.target.closest('[data-pl-view-mode]');
      if (modeBtn) {
        viewMode = modeBtn.getAttribute('data-pl-view-mode') || 'playlists';
        returnMode = viewMode;
        checkedVideoIds.clear();
        lastCheckedIdx = -1;
        rowPopoverVideoId = null;
        pendingReorgPreviews = null;
        container.scrollTop = 0;
        render(latestItems, latestMeta, true);
        return;
      }

      const layoutBtn = e.target.closest('[data-chan-layout]');
      if (layoutBtn) {
        chanLayout = layoutBtn.getAttribute('data-chan-layout') || 'list';
        render(latestItems, latestMeta, true);
        return;
      }

      const chBtn = e.target.closest('[data-chan-select]');
      if (chBtn) {
        viewMode = 'channels';
        returnMode = 'channels';
        selectedChannelName = chBtn.getAttribute('data-chan-select');
        checkedVideoIds.clear();
        lastCheckedIdx = -1;
        newPlNameEdited = false;
        showAppendMenu = false;
        rowPopoverVideoId = null;
        pendingReorgPreviews = null;
        render(latestItems, latestMeta, true);
        return;
      }

      const playAllPl = e.target.closest('[data-pl-play-all]');
      if (playAllPl && onPlayEpisode) {
        e.stopPropagation();
        const pl = latestMeta?.series?.[playAllPl.getAttribute('data-pl-play-all')];
        if (pl?.episodes?.[0]) {
          onPlayEpisode(pl.episodes[0].videoId, pl, { autoPlay: true, shuffle: false, openPlaylistTab: true });
        }
        return;
      }

      const plBtn = e.target.closest('[data-pl-select]');
      if (plBtn) {
        viewMode = 'detail';
        returnMode = 'playlists';
        selectedPlaylistId = plBtn.getAttribute('data-pl-select');
        returnChannelName = null;
        renamingPlaylist = false;
        confirmDeleteId = null;
        showAddVideoInline = false;
        pendingReorgPreviews = null;
        render(latestItems, latestMeta, true);
        return;
      }

      const plFromChan = e.target.closest('[data-pl-open-from-chan]');
      if (plFromChan) {
        const fromAttr = plFromChan.getAttribute('data-pl-from');
        returnMode = fromAttr === 'channels' ? 'channels' : 'playlists';
        returnChannelName = returnMode === 'channels' ? selectedChannelName : null;
        viewMode = 'detail';
        selectedPlaylistId = plFromChan.getAttribute('data-pl-open-from-chan');
        renamingPlaylist = false;
        confirmDeleteId = null;
        showAddVideoInline = false;
        pendingReorgPreviews = null;
        render(latestItems, latestMeta, true);
        return;
      }

      const backChan = e.target.closest('[data-pl-back-chan]');
      if (backChan) {
        viewMode = 'channels';
        returnMode = 'channels';
        selectedChannelName = backChan.getAttribute('data-pl-back-chan');
        returnChannelName = null;
        render(latestItems, latestMeta, true);
        return;
      }

      if (e.target.closest('[data-pl-open-new]')) {
        showCreateModal = !showCreateModal;
        createModalTitle = '';
        render(latestItems, latestMeta, true);
        container.querySelector('#plQuickCreateInput')?.focus();
        return;
      }

      if (e.target.closest('[data-pl-cancel-new]')) {
        showCreateModal = false;
        render(latestItems, latestMeta, true);
        return;
      }

      if (e.target.closest('[data-pl-confirm-new]')) {
        const title = (container.querySelector('#plQuickCreateInput')?.value || createModalTitle || '').trim();
        if (!title) return;
        const prevIds = new Set(Object.keys(latestMeta?.series || {}));
        const nextMeta = await invokeCmd('upsert_series', {
          series: {
            id: null,
            title,
            description: null,
            coverVideoId: null,
            channelFolder: viewMode === 'channels' ? (selectedChannelName || null) : null,
            autoNext: true,
            episodes: [],
          },
        });
        const newKey = Object.keys(nextMeta.series || {}).find((k) => !prevIds.has(k));
        const created = newKey ? nextMeta.series[newKey] : Object.values(nextMeta.series || {}).find((s) => s && !s.deleted && s.title === title);
        showCreateModal = false;
        createModalTitle = '';
        returnMode = viewMode === 'channels' ? 'channels' : 'playlists';
        viewMode = 'detail';
        selectedPlaylistId = created?.id || selectedPlaylistId;
        showAddVideoInline = true;
        if (onMetaUpdated) onMetaUpdated(nextMeta);
        render(latestItems, nextMeta, true);
        onToast(`Đã tạo Playlist «${title}»`);
        return;
      }

      const fltBtn = e.target.closest('[data-chan-flt]');
      if (fltBtn) {
        chanFilter = fltBtn.getAttribute('data-chan-flt') || 'all';
        render(latestItems, latestMeta, true);
        return;
      }

      if (e.target.closest('[data-chan-select-ungrouped]')) {
        const channels = SeriesGrouping.groupByChannel(latestItems);
        const ch = channels.find((c) => c.name === selectedChannelName);
        const activePls = Object.values(latestMeta?.series || {}).filter((s) => s && !s.deleted);
        for (const it of ch?.items || []) {
          if (SeriesGrouping.playlistsForVideo(activePls, it.videoId).length === 0) {
            checkedVideoIds.add(it.videoId);
          }
        }
        newPlNameEdited = false;
        syncSuggestedName(new Map(latestItems.map((i) => [i.videoId, i])), selectedChannelName);
        render(latestItems, latestMeta, true);
        return;
      }

      if (e.target.closest('[data-sab-clear]')) {
        checkedVideoIds.clear();
        lastCheckedIdx = -1;
        newPlNameEdited = false;
        showAppendMenu = false;
        render(latestItems, latestMeta, true);
        return;
      }

      if (e.target.closest('[data-sab-create-pl]')) {
        const ids = Array.from(checkedVideoIds);
        if (!ids.length) return;
        const title = (container.querySelector('#sabPlNameInput')?.value || newPlNameFromSelection || '').trim() || 'Playlist mới';
        const prevIds = new Set(Object.keys(latestMeta?.series || {}));
        const episodes = ids.map((vid, i) => {
          const it = latestItems.find((x) => x.videoId === vid);
          return {
            videoId: vid,
            episodeNumber: i + 1,
            customTitle: it?.title || vid,
          };
        });
        const nextMeta = await invokeCmd('upsert_series', {
          series: {
            id: null,
            title,
            description: null,
            coverVideoId: episodes[0]?.videoId || null,
            channelFolder: selectedChannelName || null,
            autoNext: true,
            episodes,
          },
        });
        const newKey = Object.keys(nextMeta.series || {}).find((k) => !prevIds.has(k));
        returnChannelName = selectedChannelName;
        returnMode = 'channels';
        checkedVideoIds.clear();
        newPlNameEdited = false;
        showAppendMenu = false;
        viewMode = 'detail';
        selectedPlaylistId = newKey || selectedPlaylistId;
        if (onMetaUpdated) onMetaUpdated(nextMeta);
        render(latestItems, nextMeta, true);
        onToast(`Đã tạo Playlist «${title}» (${episodes.length} video)`);
        return;
      }

      if (e.target.closest('[data-sab-toggle-append]')) {
        showAppendMenu = !showAppendMenu;
        render(latestItems, latestMeta, true);
        return;
      }

      const appendBtn = e.target.closest('[data-sab-append-pl]');
      if (appendBtn) {
        const plId = appendBtn.getAttribute('data-sab-append-pl');
        const ids = Array.from(checkedVideoIds);
        if (!ids.length) return;
        const addVideos = ids.map((vid) => {
          const it = latestItems.find((x) => x.videoId === vid);
          return { videoId: vid, customTitle: it?.title || null };
        });
        const nextMeta = await invokeCmd('update_playlist_videos', {
          playlistId: plId,
          addVideos,
          removeVideoIds: [],
        });
        checkedVideoIds.clear();
        newPlNameEdited = false;
        showAppendMenu = false;
        if (onMetaUpdated) onMetaUpdated(nextMeta);
        render(latestItems, nextMeta, true);
        const plTitle = nextMeta?.series?.[plId]?.title || 'Playlist';
        onToast(`Đã thêm ${ids.length} video vào «${plTitle}»`);
        return;
      }

      if (e.target.closest('[data-sab-play]') && onPlayEpisode) {
        const ids = Array.from(checkedVideoIds);
        if (!ids.length) return;
        onPlayEpisode(ids[0], null, { autoPlay: true, openPlaylistTab: true, customQueueIds: ids });
        return;
      }

      const rowPopBtn = e.target.closest('[data-pl-row-pop]');
      if (rowPopBtn) {
        const vid = rowPopBtn.getAttribute('data-pl-row-pop');
        rowPopoverVideoId = rowPopoverVideoId === vid ? null : vid;
        rowPopoverNewName = '';
        render(latestItems, latestMeta, true);
        return;
      }

      if (e.target.closest('[data-pl-row-pop-close]')) {
        rowPopoverVideoId = null;
        render(latestItems, latestMeta, true);
        return;
      }

      const rowPopCreate = e.target.closest('[data-pl-row-pop-create]');
      if (rowPopCreate) {
        const vid = rowPopCreate.getAttribute('data-pl-row-pop-create');
        const it = latestItems.find((x) => x.videoId === vid);
        const title = (container.querySelector('#plRowPopInput')?.value || rowPopoverNewName || '').trim() || 'Playlist xem sau';
        const nextMeta = await invokeCmd('upsert_series', {
          series: {
            id: null,
            title,
            description: null,
            coverVideoId: vid,
            channelFolder: it?.channelFolder || selectedChannelName || null,
            autoNext: true,
            episodes: [{ videoId: vid, episodeNumber: 1, customTitle: it?.title || vid }],
          },
        });
        rowPopoverNewName = '';
        if (onMetaUpdated) onMetaUpdated(nextMeta);
        render(latestItems, nextMeta, true);
        onToast(`Đã tạo & lưu vào «${title}»`);
        return;
      }

      const chanPlayAll = e.target.closest('[data-chan-play-all]');
      if (chanPlayAll && onPlayEpisode) {
        const chName = chanPlayAll.getAttribute('data-chan-play-all');
        const ch = SeriesGrouping.groupByChannel(latestItems).find((c) => c.name === chName);
        const ids = (ch?.items || []).map((i) => i.videoId);
        if (ids.length) {
          onPlayEpisode(ids[0], null, { autoPlay: true, openPlaylistTab: true, customQueueIds: ids });
        }
        return;
      }

      const chanPlayEl = e.target.closest('[data-chan-play]');
      if (chanPlayEl && onPlayEpisode) {
        const vid = chanPlayEl.getAttribute('data-chan-play');
        const ch = SeriesGrouping.groupByChannel(latestItems).find((c) => c.name === selectedChannelName);
        const ids = (ch?.items || []).map((i) => i.videoId);
        onPlayEpisode(vid, null, { autoPlay: true, openPlaylistTab: false, customQueueIds: ids.length ? ids : null });
        return;
      }

      const shufflePl = e.target.closest('[data-pl-shuffle]');
      if (shufflePl && onPlayEpisode) {
        const pl = latestMeta?.series?.[shufflePl.getAttribute('data-pl-shuffle')];
        if (pl?.episodes?.length) {
          const randIdx = Math.floor(Math.random() * pl.episodes.length);
          onPlayEpisode(pl.episodes[randIdx].videoId, pl, { autoPlay: true, shuffle: true, openPlaylistTab: true });
        }
        return;
      }

      const playEl = e.target.closest('[data-pl-play]');
      if (playEl && onPlayEpisode) {
        const vid = playEl.getAttribute('data-pl-play');
        const pl = latestMeta?.series?.[selectedPlaylistId] || null;
        onPlayEpisode(vid, pl, { autoPlay: true, openPlaylistTab: true });
        return;
      }

      if (e.target.closest('[data-pl-next-suggest]')) {
        suggestionIndex += 1;
        render(latestItems, latestMeta, true);
        return;
      }

      const acc = e.target.closest('[data-pl-accept-suggest]');
      if (acc) {
        const sig = acc.getAttribute('data-pl-accept-suggest');
        const suggestions = SeriesGrouping.suggestSeriesGroups(
          latestItems,
          latestMeta?.series || {},
          latestMeta?.dismissedSuggestions || [],
        );
        const target = suggestions.find((s) => s.signature === sig);
        if (!target) return;
        const prevIds = new Set(Object.keys(latestMeta?.series || {}));
        const nextMeta = await invokeCmd('upsert_series', {
          series: {
            id: null,
            title: target.title,
            description: null,
            coverVideoId: target.items[0]?.videoId || null,
            channelFolder: target.channelFolder,
            autoNext: true,
            episodes: target.items.map((it, i) => ({
              videoId: it.videoId,
              episodeNumber: i + 1,
              customTitle: it.title,
            })),
          },
        });
        const newKey = Object.keys(nextMeta.series || {}).find((k) => !prevIds.has(k));
        returnMode = viewMode === 'channels' ? 'channels' : 'playlists';
        returnChannelName = returnMode === 'channels' ? selectedChannelName : null;
        viewMode = 'detail';
        selectedPlaylistId = newKey || selectedPlaylistId;
        if (onMetaUpdated) onMetaUpdated(nextMeta);
        render(latestItems, nextMeta, true);
        onToast(`Đã tạo Playlist «${target.title}»`);
        return;
      }

      const dis = e.target.closest('[data-pl-dismiss-suggest]');
      if (dis) {
        const sig = dis.getAttribute('data-pl-dismiss-suggest');
        await invokeCmd('dismiss_series_suggestion', { signature: sig });
        const nextMeta = await invokeCmd('get_library_meta');
        if (onMetaUpdated) onMetaUpdated(nextMeta);
        render(latestItems, nextMeta, true);
        return;
      }

      if (e.target.closest('[data-pl-start-rename]')) {
        const pl = latestMeta?.series?.[selectedPlaylistId];
        renamingPlaylist = true;
        renameDraft = pl?.title || '';
        render(latestItems, latestMeta, true);
        const inp = container.querySelector('#plRenameInput');
        if (inp) {
          inp.focus();
          inp.select();
        }
        return;
      }

      if (e.target.closest('[data-pl-cancel-rename]')) {
        renamingPlaylist = false;
        render(latestItems, latestMeta, true);
        return;
      }

      if (e.target.closest('[data-pl-save-rename]')) {
        const pl = latestMeta?.series?.[selectedPlaylistId];
        const nextTitle = (container.querySelector('#plRenameInput')?.value || renameDraft || '').trim();
        if (!pl || !nextTitle) return;
        const nextMeta = await invokeCmd('upsert_series', {
          series: {
            id: pl.id,
            title: nextTitle,
            description: pl.description || null,
            coverVideoId: pl.coverVideoId,
            channelFolder: pl.channelFolder,
            autoNext: pl.autoNext,
            episodes: pl.episodes,
          },
        });
        renamingPlaylist = false;
        if (onMetaUpdated) onMetaUpdated(nextMeta);
        render(latestItems, nextMeta, true);
        onToast(`Đã đổi tên thành «${nextTitle}»`);
        return;
      }

      if (e.target.closest('[data-pl-toggle-add]')) {
        showAddVideoInline = !showAddVideoInline;
        addVideoQuery = '';
        render(latestItems, latestMeta, true);
        return;
      }

      const addVidBtn = e.target.closest('[data-pl-add-vid]');
      if (addVidBtn && selectedPlaylistId) {
        const vid = addVidBtn.getAttribute('data-pl-add-vid');
        const it = latestItems.find((x) => x.videoId === vid);
        const nextMeta = await invokeCmd('update_playlist_videos', {
          playlistId: selectedPlaylistId,
          addVideos: [{ videoId: vid, customTitle: it?.title || null }],
          removeVideoIds: [],
        });
        if (onMetaUpdated) onMetaUpdated(nextMeta);
        render(latestItems, nextMeta, true);
        onToast('Đã thêm video vào Playlist');
        return;
      }

      const rmVidBtn = e.target.closest('[data-pl-remove-vid]');
      if (rmVidBtn && selectedPlaylistId) {
        const vid = rmVidBtn.getAttribute('data-pl-remove-vid');
        const nextMeta = await invokeCmd('update_playlist_videos', {
          playlistId: selectedPlaylistId,
          addVideos: [],
          removeVideoIds: [vid],
        });
        if (onMetaUpdated) onMetaUpdated(nextMeta);
        render(latestItems, nextMeta, true);
        onToast('Đã gỡ video khỏi Playlist (tệp gốc được giữ nguyên)');
        return;
      }

      const setCoverBtn = e.target.closest('[data-pl-set-cover]');
      if (setCoverBtn && selectedPlaylistId) {
        const pl = latestMeta?.series?.[selectedPlaylistId];
        if (!pl) return;
        const vid = setCoverBtn.getAttribute('data-pl-set-cover');
        const nextCover = pl.coverVideoId === vid ? null : vid;
        const nextMeta = await invokeCmd('upsert_series', {
          series: {
            id: pl.id,
            title: pl.title,
            description: pl.description || null,
            coverVideoId: nextCover,
            channelFolder: pl.channelFolder,
            autoNext: pl.autoNext,
            episodes: pl.episodes,
          },
        });
        if (onMetaUpdated) onMetaUpdated(nextMeta);
        render(latestItems, nextMeta, true);
        onToast(nextCover ? 'Đã ghim làm ảnh bìa Playlist' : 'Đã bật lại bìa ghép 2×2 tự động');
        return;
      }

      const moveBtn = e.target.closest('[data-pl-move]');
      if (moveBtn && selectedPlaylistId) {
        const pl = latestMeta?.series?.[selectedPlaylistId];
        if (!pl) return;
        const idx = Number(moveBtn.getAttribute('data-idx'));
        const dir = moveBtn.getAttribute('data-pl-move');
        const ids = pl.episodes.map((ep) => ep.videoId);
        const swap = dir === 'up' ? idx - 1 : idx + 1;
        if (swap < 0 || swap >= ids.length) return;
        const movedVid = ids[idx];
        [ids[idx], ids[swap]] = [ids[swap], ids[idx]];
        lastMovedVideoId = movedVid;
        const nextMeta = await invokeCmd('reorder_series_episodes', {
          seriesId: selectedPlaylistId,
          episodeIds: ids,
        });
        if (onMetaUpdated) onMetaUpdated(nextMeta);
        render(latestItems, nextMeta, true);
        return;
      }

      const tog = e.target.closest('[data-pl-toggle-autonext]');
      if (tog) {
        const pl = latestMeta?.series?.[tog.getAttribute('data-pl-toggle-autonext')];
        if (!pl) return;
        const nextMeta = await invokeCmd('upsert_series', {
          series: {
            id: pl.id,
            title: pl.title,
            description: pl.description || null,
            coverVideoId: pl.coverVideoId,
            channelFolder: pl.channelFolder,
            autoNext: !pl.autoNext,
            episodes: pl.episodes,
          },
        });
        if (onMetaUpdated) onMetaUpdated(nextMeta);
        render(latestItems, nextMeta, true);
        return;
      }

      const askDel = e.target.closest('[data-pl-ask-delete]');
      if (askDel) {
        confirmDeleteId = askDel.getAttribute('data-pl-ask-delete');
        render(latestItems, latestMeta, true);
        return;
      }

      if (e.target.closest('[data-pl-cancel-delete]')) {
        confirmDeleteId = null;
        render(latestItems, latestMeta, true);
        return;
      }

      const del = e.target.closest('[data-pl-confirm-delete]');
      if (del) {
        const plId = del.getAttribute('data-pl-confirm-delete');
        const nextMeta = await invokeCmd('delete_series', { seriesId: plId });
        confirmDeleteId = null;
        pendingReorgPreviews = null;
        viewMode = returnMode === 'channels' && returnChannelName ? 'channels' : 'playlists';
        if (returnChannelName) selectedChannelName = returnChannelName;
        if (onMetaUpdated) onMetaUpdated(nextMeta);
        render(latestItems, nextMeta, true);
        onToast('Đã xoá Playlist');
        return;
      }

      if (e.target.closest('[data-pl-sync]')) {
        if (syncInProgress) return;
        syncInProgress = true;
        syncedPlaylists.clear();
        render(latestItems, latestMeta, true);
        try {
          const nextMeta = await invokeCmd('sync_library_meta');
          const currentMeta = await invokeCmd('get_library_meta');
          syncedPlaylists = new Map(Object.entries(nextMeta.series || {}).map(([id, series]) => [id, JSON.stringify(series)]));
          if (onMetaUpdated) onMetaUpdated(currentMeta);
          render(latestItems, currentMeta, true);
          onToast('Đã đồng bộ danh sách Playlist với Google Drive');
        } catch (err) {
          onToast(`Không thể đồng bộ Playlist: ${err}`);
        } finally {
          syncInProgress = false;
        }
        return;
      }

      const preBtn = e.target.closest('[data-reorg-preview]');
      if (preBtn) {
        const pl = latestMeta?.series?.[preBtn.getAttribute('data-reorg-preview')];
        if (!pl) return;
        const requests = pl.episodes.map((ep) => ({
          videoId: ep.videoId,
          targetFolder: `Playlists/${pl.title}`,
        }));
        pendingReorgPreviews = await invokeCmd('preview_drive_reorg', { requests });
        render(latestItems, latestMeta, true);
        return;
      }

      if (e.target.closest('[data-reorg-cancel]')) {
        pendingReorgPreviews = null;
        render(latestItems, latestMeta, true);
        return;
      }

      if (e.target.closest('[data-reorg-confirm]') && pendingReorgPreviews) {
        const report = await invokeCmd('execute_drive_reorg', { moves: pendingReorgPreviews });
        pendingReorgPreviews = null;
        render(latestItems, latestMeta, true);
        onToast(`Đã chuyển ${report.moved} tệp trên Drive${report.failed?.length ? ` (${report.failed.length} lỗi)` : ''}`);
      }
    });

    const selectPlaylist = (id) => {
      modeInitialized = true;
      viewMode = 'detail';
      returnMode = 'playlists';
      selectedPlaylistId = id;
      returnChannelName = null;
      renamingPlaylist = false;
      confirmDeleteId = null;
      render(latestItems, latestMeta, true);
    };

    return {
      render,
      selectSeries: selectPlaylist,
      selectPlaylist,
      selectChannel: (name) => {
        modeInitialized = true;
        viewMode = 'channels';
        returnMode = 'channels';
        selectedChannelName = name;
        checkedVideoIds.clear();
        render(latestItems, latestMeta, true);
      },
    };
  }

  return { createController };
})();

if (typeof module !== 'undefined') module.exports = SeriesView;
