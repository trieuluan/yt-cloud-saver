const SeriesView = (() => {
  const FALLBACK_THUMB_SVG = `
    <svg class="pl-thumb-fallback" viewBox="0 0 320 180" xmlns="http://www.w3.org/2000/svg" aria-hidden="true">
      <defs>
        <linearGradient id="plFallGrad" x1="0" y1="0" x2="1" y2="1">
          <stop offset="0%" stop-color="#0f172a"/>
          <stop offset="100%" stop-color="#1e293b"/>
        </linearGradient>
      </defs>
      <rect width="320" height="180" fill="url(#plFallGrad)"/>
      <circle cx="160" cy="90" r="22" fill="#2563eb" fill-opacity="0.28" stroke="#60a5fa" stroke-width="1.5"/>
      <polygon points="154,80 170,90 154,100" fill="#e2e8f0"/>
    </svg>`;

  function createController({
    container,
    getServerBase = () => 'http://127.0.0.1:4873',
    invokeCmd,
    onPlayEpisode,
    onMetaUpdated,
    onToast = () => {},
    escapeHtml = (s) => String(s || '').replace(/[&<>"']/g, (m) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[m])),
  }) {
    let selectedMode = 'channel'; // 'channel' | 'playlist'
    let selectedPlaylistId = null;
    let selectedChannelName = null;
    let returnChannelName = null;
    let railQuery = '';
    let chanFilter = 'all'; // 'all' | 'ungrouped'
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

    let latestItems = [];
    let latestMeta = null;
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

    const syncSuggestedName = (itemById, channelName) => {
      if (newPlNameEdited) return;
      const picked = Array.from(checkedVideoIds).map((id) => itemById.get(id)).filter(Boolean);
      newPlNameFromSelection = SeriesGrouping.suggestPlaylistTitle(picked, channelName || '');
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

      if (selectedMode === 'playlist') {
        if (!selectedPlaylistId || !activePlaylists.some((s) => s.id === selectedPlaylistId)) {
          selectedPlaylistId = activePlaylists[0]?.id || null;
          if (!selectedPlaylistId && channels.length) {
            selectedMode = 'channel';
            selectedChannelName = channels[0].name;
          }
        }
      } else {
        if (!selectedChannelName || !channels.some((c) => c.name === selectedChannelName)) {
          selectedChannelName = channels[0]?.name || null;
          if (!selectedChannelName && activePlaylists.length) {
            selectedMode = 'playlist';
            selectedPlaylistId = activePlaylists[0].id;
          }
        }
      }

      const sig = JSON.stringify([
        selectedMode,
        selectedPlaylistId,
        selectedChannelName,
        returnChannelName,
        railQuery,
        chanFilter,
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
        activePlaylists.map((s) => [s.id, s.title, s.autoNext, s.coverVideoId, (s.episodes || []).map((e) => e.videoId)]),
        channels.map((c) => [c.name, c.items.length, c.totalSize]),
        suggestions.map((sg) => [sg.signature, sg.items.length]),
        Boolean(pendingReorgPreviews),
        latestItems.map((i) => [i.videoId, i.title, i.localPath ? 1 : 0, Math.floor(Number(i.playback?.positionSec || 0)), Boolean(i.playback?.completed)]),
      ]);
      if (!force && sig === lastRenderSig && container.querySelector('.pl-workspace')) {
        return;
      }
      lastRenderSig = sig;

      const selectedPl = selectedMode === 'playlist'
        ? activePlaylists.find((s) => s.id === selectedPlaylistId) || null
        : null;
      const selectedChannel = selectedMode === 'channel'
        ? channels.find((c) => c.name === selectedChannelName) || null
        : null;

      const q = railQuery.trim().toLowerCase();
      const filteredChannels = channels.filter((c) => !q || c.name.toLowerCase().includes(q));
      const filteredPlaylists = activePlaylists.filter((p) => !q || String(p.title || '').toLowerCase().includes(q));

      const leftRailHtml = `
        <aside class="pl-rail">
          <input id="plRailSearch" class="search-input" style="width:100%;" type="search" value="${escapeHtml(railQuery)}" placeholder="Tìm kênh hoặc playlist..." aria-label="Tìm kênh hoặc playlist" />

          <div class="rail-sec-head">
            <h3 class="rail-sec-title">Kênh &amp; Thư mục (${filteredChannels.length})</h3>
            <button class="btn-ghost btn-xs" type="button" data-pl-sync title="Đồng bộ Playlist với Google Drive">↻ Đồng bộ</button>
          </div>
          <div class="chan-nav-list">
            ${filteredChannels.length
              ? filteredChannels.map((ch) => {
                  const plCnt = SeriesGrouping.playlistsForChannel(activePlaylists, ch.name, itemById).length;
                  const isSel = selectedMode === 'channel' && ch.name === selectedChannelName;
                  const initials = ch.name === 'Nhập từ máy tính' || ch.name === 'Video nhập từ máy'
                    ? '💻'
                    : ch.name === 'Thư mục gốc'
                      ? '📁'
                      : ch.name.slice(0, 2).toUpperCase();
                  return `
                    <button class="chan-nav-item${isSel ? ' selected' : ''}" type="button" data-chan-select="${escapeHtml(ch.name)}">
                      <div class="chan-avatar">${escapeHtml(initials)}</div>
                      <div class="chan-nav-body">
                        <div class="chan-nav-name">${escapeHtml(ch.name)}</div>
                        <div class="chan-nav-sub">${plCnt} playlist · ${ch.items.length} video</div>
                      </div>
                    </button>`;
                }).join('')
              : '<p class="empty" style="padding:6px 2px;">Chưa có kênh hoặc thư mục nào.</p>'}
          </div>

          <div class="rail-sec-head" style="margin-top:4px;">
            <h3 class="rail-sec-title">Playlist của bạn (${filteredPlaylists.length})</h3>
            <button class="btn-ghost btn-xs" type="button" data-pl-open-new>+ Tạo mới</button>
          </div>
          ${showCreateModal
            ? `
              <div class="pl-quick-create-box">
                <input id="plQuickCreateInput" class="search-input" style="width:100%;" type="text" value="${escapeHtml(createModalTitle)}" placeholder="Nhập tên Playlist mới..." />
                <div style="display:flex;gap:6px;justify-content:flex-end;">
                  <button class="btn-ghost btn-xs" type="button" data-pl-cancel-new>Huỷ</button>
                  <button class="btn-primary btn-xs" type="button" data-pl-confirm-new>Tạo</button>
                </div>
              </div>`
            : ''}
          <div class="pl-nav-list">
            ${filteredPlaylists.length
              ? filteredPlaylists.map((pl) => {
                  const stats = SeriesGrouping.computePlaylistStats(pl, itemById);
                  const isSel = selectedMode === 'playlist' && pl.id === selectedPlaylistId;
                  const durStr = CloudLibrary.formatDuration(stats.totalDurationSec);
                  return `
                    <button class="pl-nav-item${isSel ? ' selected' : ''}" type="button" data-pl-select="${escapeHtml(pl.id)}">
                      <div class="pl-mini-stack">
                        ${thumbHtml(stats.coverVideoId)}
                        <span class="pl-mini-cnt">📑 ${stats.videoCount}</span>
                      </div>
                      <div class="pl-nav-info">
                        <div class="pl-nav-title">${escapeHtml(pl.title)}</div>
                        <div class="pl-nav-meta">${escapeHtml(stats.channelLabel)}${durStr ? ` · ${durStr}` : ''}</div>
                      </div>
                    </button>`;
                }).join('')
              : '<p class="empty" style="padding:6px 2px;">Chưa có Playlist nào. Chọn video trong kênh để tạo nhanh.</p>'}
          </div>
        </aside>`;

      let stageHtml = `
        <section class="pl-stage">
          <div class="pl-stage-scroll no-float-pad">
            <div class="empty-card" style="margin:auto;max-width:460px;">
              <p class="empty-title">Chưa có Playlist hoặc Kênh nào</p>
              <p class="empty-desc">Đồng bộ Google Drive hoặc nhập video từ máy tính để bắt đầu sắp xếp Playlist kiểu YouTube.</p>
            </div>
          </div>
        </section>`;

      if (selectedChannel) {
        const chName = selectedChannel.name;
        const chItems = selectedChannel.items || [];
        const chPlaylists = SeriesGrouping.playlistsForChannel(activePlaylists, chName, itemById);
        const channelSuggestions = suggestions.filter((sg) => !sg.channelFolder || sg.channelFolder === chName);
        const activeSuggest = channelSuggestions[suggestionIndex % Math.max(1, channelSuggestions.length)] || suggestions[suggestionIndex] || null;

        const ungroupedItems = chItems.filter((it) => SeriesGrouping.playlistsForVideo(activePlaylists, it.videoId).length === 0);
        const visibleVideos = chanFilter === 'ungrouped' ? ungroupedItems : chItems;

        const suggestBannerHtml = activeSuggest
          ? `
            <div class="smart-suggest-bar">
              <div class="ss-left">
                <span class="ss-tag">✨ Gợi ý tạo Playlist</span>
                <span>Phát hiện <strong>${activeSuggest.items.length} video</strong> khớp mẫu <strong>«${escapeHtml(activeSuggest.title)}»</strong>${activeSuggest.channelFolder ? ` trong kênh <strong>${escapeHtml(activeSuggest.channelFolder)}</strong>` : ''}</span>
              </div>
              <div style="display:flex;gap:6px;flex-wrap:wrap;">
                <button class="btn-primary btn-xs" type="button" data-pl-accept-suggest="${escapeHtml(activeSuggest.signature)}">+ Tạo Playlist (1-click)</button>
                ${suggestions.length > 1 ? '<button class="btn-ghost btn-xs" type="button" data-pl-next-suggest>Gợi ý kế</button>' : ''}
                <button class="btn-ghost btn-xs" type="button" data-pl-dismiss-suggest="${escapeHtml(activeSuggest.signature)}">Bỏ qua</button>
              </div>
            </div>`
          : '';

        const plCardsHtml = chPlaylists.length
          ? `
            <div class="yt-pl-grid">
              ${chPlaylists.map((pl) => {
                const stats = SeriesGrouping.computePlaylistStats(pl, itemById);
                const durStr = CloudLibrary.formatDuration(stats.totalDurationSec);
                return `
                  <div class="yt-pl-card" data-pl-open-from-chan="${escapeHtml(pl.id)}">
                    <div class="yt-pl-thumb-wrap">
                      <div class="yt-pl-thumb-inner">
                        ${thumbHtml(stats.coverVideoId)}
                        <span class="yt-pl-count-strip">📑 ${stats.videoCount} video${durStr ? ` · ${durStr}` : ''}</span>
                      </div>
                    </div>
                    <div class="yt-pl-card-title" title="${escapeHtml(pl.title)}">${escapeHtml(pl.title)}</div>
                    <div class="yt-pl-card-sub">
                      <span>${pl.isMultiChannel ? 'Đa kênh · ' : ''}Đã xem ${stats.watchedCount}/${stats.videoCount}</span>
                      <span style="color:#93c5fd;font-weight:600;">Xem &amp; Phát ›</span>
                    </div>
                  </div>`;
              }).join('')}
            </div>`
          : '<div class="pl-empty-inline">Kênh này chưa có Playlist nào. Tích chọn các video bên dưới để tạo Playlist đầu tiên.</div>';

        const videoRowsHtml = visibleVideos.length
          ? visibleVideos.map((it, rowIdx) => {
              const checked = checkedVideoIds.has(it.videoId);
              const inPls = SeriesGrouping.playlistsForVideo(activePlaylists, it.videoId);
              const dur = CloudLibrary.formatDuration(it.durationSec);
              const sz = CloudLibrary.formatBytes(it.size);
              const pos = Number(it.playback?.positionSec || 0);
              const totalDur = Number(it.playback?.durationSec || it.durationSec || 0);
              const pct = totalDur > 0 ? Math.min(100, Math.round((pos / totalDur) * 100)) : 0;
              const isDone = Boolean(it.playback?.completed) || pct >= 92;
              const isPopOpen = rowPopoverVideoId === it.videoId;
              const openUp = rowIdx >= Math.max(2, visibleVideos.length - 2);

              const popHtml = isPopOpen
                ? `
                  <div class="save-pl-popover${openUp ? ' open-up' : ''}" role="dialog" aria-label="Lưu vào Playlist">
                    <div class="spp-head">
                      <span>Lưu vào Playlist</span>
                      <button class="btn-ghost btn-xs" style="height:22px;padding:0 6px;" type="button" data-pl-row-pop-close>✕</button>
                    </div>
                    <div class="spp-list">
                      ${activePlaylists.length
                        ? activePlaylists.map((pl) => {
                            const has = (pl.episodes || []).some((e) => e.videoId === it.videoId);
                            return `
                              <label class="spp-item${has ? ' checked' : ''}">
                                <span class="spp-item-left">
                                  <input type="checkbox" data-pl-row-toggle-pl="${escapeHtml(pl.id)}" data-pl-row-vid="${escapeHtml(it.videoId)}"${has ? ' checked' : ''} />
                                  <span class="spp-item-title">${escapeHtml(pl.title)}</span>
                                </span>
                                <span class="spp-item-cnt">${pl.episodes?.length || 0}</span>
                              </label>`;
                          }).join('')
                        : '<p class="empty" style="padding:6px 4px;">Chưa có Playlist nào.</p>'}
                    </div>
                    <div class="spp-create-row">
                      <input id="plRowPopInput" class="spp-input" type="text" value="${escapeHtml(rowPopoverNewName)}" placeholder="+ Tạo Playlist mới..." />
                      <button class="btn-primary btn-xs" type="button" data-pl-row-pop-create="${escapeHtml(it.videoId)}">Tạo</button>
                    </div>
                  </div>`
                : '';

              return `
                <div class="chan-vid-row${checked ? ' is-checked' : ''}${isPopOpen ? ' popover-host' : ''}" data-chan-row-idx="${rowIdx}">
                  <input class="vid-check" type="checkbox" data-chan-toggle-vid="${escapeHtml(it.videoId)}" data-chan-idx="${rowIdx}"${checked ? ' checked' : ''} aria-label="Chọn ${escapeHtml(it.title)}" />
                  <div class="row-thumb" data-chan-play="${escapeHtml(it.videoId)}">
                    ${thumbHtml(it.videoId)}
                    ${dur ? `<span class="row-dur">${escapeHtml(dur)}</span>` : ''}
                    ${pos > 3 ? `<div class="row-prog"><div class="row-prog-fill${isDone ? ' done' : ''}" style="width:${isDone ? 100 : pct}%"></div></div>` : ''}
                  </div>
                  <div class="row-main">
                    <div class="row-title" title="${escapeHtml(it.title)}">${escapeHtml(it.title)}</div>
                    <div class="row-meta">
                      ${it.hasSub === true || it.subCache ? '<span class="tag-mini vietsub">Vietsub</span>' : ''}
                      ${String(it.subCache?.source || '').includes('ocr') ? '<span class="tag-mini ocr">OCR</span>' : ''}
                      ${it.localPath ? '<span class="tag-mini local">✓ Đã lưu máy</span>' : '<span>☁ Drive</span>'}
                      ${sz ? `<span>· ${escapeHtml(sz)}</span>` : ''}
                      ${pos > 3 && !isDone ? `<span>· Đang xem ${TheaterPlayer.formatTime(pos)}</span>` : ''}
                      ${inPls.map((p) => `<span class="pl-membership-chip">📑 ${escapeHtml(p.title)}</span>`).join('')}
                    </div>
                  </div>
                  <div class="row-actions">
                    <button class="play-inline-btn" type="button" data-chan-play="${escapeHtml(it.videoId)}">▶ Phát</button>
                    <button class="mini-act-btn${inPls.length ? ' in-pl' : ''}" type="button" data-pl-row-pop="${escapeHtml(it.videoId)}">${inPls.length ? `✓ Playlist (${inPls.length})` : '+ Playlist'}</button>
                  </div>
                  ${popHtml}
                </div>`;
            }).join('')
          : '<p class="empty" style="padding:10px 0;">Không có video nào khớp bộ lọc.</p>';

        const selCount = checkedVideoIds.size;
        const appendMenuHtml = showAppendMenu
          ? `
            <div class="sab-menu">
              <div style="font-size:11px;font-weight:700;color:#fff;padding:2px 4px 4px;">Thêm ${selCount} video vào:</div>
              ${activePlaylists.length
                ? activePlaylists.map((pl) => `
                    <button class="sab-menu-item" type="button" data-sab-append-pl="${escapeHtml(pl.id)}">
                      <span style="overflow:hidden;text-overflow:ellipsis;white-space:nowrap;">📑 ${escapeHtml(pl.title)}</span>
                      <span style="font-family:var(--sub-mono);color:var(--text-3);">${pl.episodes?.length || 0}</span>
                    </button>`).join('')
                : '<span style="font-size:11px;color:var(--text-3);padding:4px;">Chưa có Playlist nào.</span>'}
            </div>`
          : '';

        const initials = chName === 'Nhập từ máy tính' || chName === 'Video nhập từ máy'
          ? '💻'
          : chName === 'Thư mục gốc'
            ? '📁'
            : chName.slice(0, 2).toUpperCase();

        stageHtml = `
          <section class="pl-stage">
            <div class="pl-stage-scroll${selCount === 0 ? ' no-float-pad' : ''}">
              <div class="chan-hero">
                <div class="chan-hero-left">
                  <div class="chan-hero-avatar">${escapeHtml(initials)}</div>
                  <div>
                    <h2 class="chan-hero-title">${escapeHtml(chName)}</h2>
                    <div class="chan-hero-meta">
                      <span class="sync-pill">✓ Kênh Drive</span>
                      <span>${chPlaylists.length} playlist · ${chItems.length} video${selectedChannel.totalSize ? ` · ${CloudLibrary.formatBytes(selectedChannel.totalSize)}` : ''}</span>
                    </div>
                  </div>
                </div>
                <div style="display:flex;gap:7px;flex-wrap:wrap;">
                  ${chItems[0] ? `<button class="btn-primary btn-xs" type="button" data-chan-play-all="${escapeHtml(chName)}">▶ Phát tất cả</button>` : ''}
                  ${ungroupedItems.length ? `<button class="btn-ghost btn-xs" type="button" data-chan-select-ungrouped>☑ Chọn chưa gộp (${ungroupedItems.length})</button>` : ''}
                </div>
              </div>

              ${suggestBannerHtml}

              <div>
                <div class="subsec-bar" style="margin-bottom:7px;">
                  <h3 class="subsec-title">Playlist trong kênh này (${chPlaylists.length})</h3>
                  <span class="subsec-hint">Bấm vào thẻ Playlist để xem danh sách video, sắp xếp hoặc Phát tất cả</span>
                </div>
                ${plCardsHtml}
              </div>

              <div>
                <div class="subsec-bar" style="margin-bottom:7px;">
                  <h3 class="subsec-title">
                    Video trong kênh (${chItems.length})
                    <span class="subsec-hint">· Tích chọn video bên dưới để tạo hoặc thêm vào Playlist</span>
                  </h3>
                  <div style="display:flex;gap:5px;">
                    <button class="chip${chanFilter === 'all' ? ' active' : ''}" style="height:24px;font-size:11px;" type="button" data-chan-flt="all">Tất cả (${chItems.length})</button>
                    <button class="chip${chanFilter === 'ungrouped' ? ' active' : ''}" style="height:24px;font-size:11px;" type="button" data-chan-flt="ungrouped">Chưa vào Playlist (${ungroupedItems.length})</button>
                  </div>
                </div>
                <div class="chan-vid-list">${videoRowsHtml}</div>
              </div>
            </div>

            <div class="selection-action-bar${selCount === 0 ? ' hidden' : ''}">
              <div class="sab-left">
                <span class="sab-count">✓ Đã chọn ${selCount} video</span>
                <input id="sabPlNameInput" class="sab-input" type="text" value="${escapeHtml(newPlNameFromSelection)}" placeholder="Đặt tên Playlist mới..." />
              </div>
              <div class="sab-actions">
                ${appendMenuHtml}
                <button class="btn-primary btn-xs" type="button" data-sab-create-pl>+ Tạo Playlist (${selCount})</button>
                <button class="btn-secondary btn-xs" type="button" data-sab-toggle-append>+ Thêm vào Playlist ▾</button>
                <button class="btn-ghost btn-xs" type="button" data-sab-play>▶ Phát</button>
                <button class="btn-ghost btn-xs" type="button" data-sab-clear>Bỏ chọn</button>
              </div>
            </div>
          </section>`;
      } else if (selectedPl) {
        const stats = SeriesGrouping.computePlaylistStats(selectedPl, itemById);
        const durStr = CloudLibrary.formatDuration(stats.totalDurationSec);
        const backChannel = returnChannelName || selectedPl.channelFolder || channels[0]?.name || null;
        const epIds = new Set((selectedPl.episodes || []).map((e) => e.videoId));
        const addQ = addVideoQuery.trim().toLowerCase();
        const addCandidates = latestItems
          .filter((it) => !epIds.has(it.videoId))
          .filter((it) => !addQ || String(it.title || '').toLowerCase().includes(addQ));

        const titleAreaHtml = renamingPlaylist
          ? `
            <div style="display:flex;gap:6px;align-items:center;flex-wrap:wrap;">
              <input id="plRenameInput" class="search-input" style="width:270px;font-weight:600;" type="text" value="${escapeHtml(renameDraft || selectedPl.title)}" />
              <button class="btn-primary btn-xs" type="button" data-pl-save-rename>Lưu tên</button>
              <button class="btn-ghost btn-xs" type="button" data-pl-cancel-rename>Huỷ</button>
            </div>`
          : `
            <div class="pl-hero-title-row">
              <h2 class="pl-hero-title" title="${escapeHtml(selectedPl.title)}">${escapeHtml(selectedPl.title)}</h2>
              <button class="btn-ghost btn-xs" type="button" data-pl-start-rename>✎ Đổi tên</button>
            </div>`;

        const addInlineHtml = showAddVideoInline
          ? `
            <div class="pl-add-inline-box">
              <div style="display:flex;justify-content:space-between;align-items:center;gap:8px;flex-wrap:wrap;">
                <strong style="font-size:12px;color:#fff;">Thêm nhanh video vào «${escapeHtml(selectedPl.title)}»</strong>
                <div style="display:flex;gap:6px;align-items:center;">
                  <input id="plAddVidSearch" class="search-input" style="width:200px;height:26px;" type="search" value="${escapeHtml(addVideoQuery)}" placeholder="Tìm video để thêm..." />
                  <button class="btn-ghost btn-xs" type="button" data-pl-toggle-add>Đóng ✕</button>
                </div>
              </div>
              <div class="pl-add-candidates">
                ${addCandidates.length
                  ? addCandidates.slice(0, 12).map((v) => `
                      <button class="btn-secondary btn-xs" type="button" data-pl-add-vid="${escapeHtml(v.videoId)}" title="${escapeHtml(v.title)}">+ ${escapeHtml(v.title.slice(0, 38))}${v.title.length > 38 ? '…' : ''}</button>
                    `).join('')
                  : '<span style="font-size:11.5px;color:var(--text-3);">Không còn video phù hợp để thêm.</span>'}
              </div>
            </div>`
          : '';

        const deleteBtnHtml = confirmDeleteId === selectedPl.id
          ? `
            <div style="display:inline-flex;align-items:center;gap:5px;padding:2px 6px;border-radius:7px;background:rgba(248,113,113,0.12);border:1px solid rgba(248,113,113,0.4);">
              <span style="font-size:11px;color:#fca5a5;">Xoá Playlist (giữ tệp Drive)?</span>
              <button class="btn-danger-ghost btn-xs" type="button" data-pl-confirm-delete="${escapeHtml(selectedPl.id)}">Xác nhận</button>
              <button class="btn-ghost btn-xs" type="button" data-pl-cancel-delete>Huỷ</button>
            </div>`
          : `<button class="btn-danger-ghost btn-xs" type="button" data-pl-ask-delete="${escapeHtml(selectedPl.id)}">Xoá Playlist</button>`;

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

          return `
            <div class="pl-track-row">
              <span class="pl-track-idx">${idx + 1}</span>
              <div class="row-thumb" data-pl-play="${escapeHtml(ep.videoId)}">
                ${thumbHtml(ep.videoId)}
                ${dur ? `<span class="row-dur">${escapeHtml(dur)}</span>` : ''}
                ${pos > 3 ? `<div class="row-prog"><div class="row-prog-fill${isDone ? ' done' : ''}" style="width:${isDone ? 100 : pct}%"></div></div>` : ''}
              </div>
              <div class="row-main">
                <div class="row-title" title="${escapeHtml(title)}">${escapeHtml(title)}</div>
                <div class="row-meta">
                  ${item ? `<span>📁 ${escapeHtml(chLabel)}</span>` : ''}
                  ${item?.hasSub === true || item?.subCache ? '<span class="tag-mini vietsub">Vietsub</span>' : ''}
                  ${String(item?.subCache?.source || '').includes('ocr') ? '<span class="tag-mini ocr">OCR</span>' : ''}
                  <span>· ${item?.localPath ? '✓ Đã lưu về máy' : '☁ Trên Drive'}${sz ? ` · ${sz}` : ''}</span>
                </div>
              </div>
              <div class="row-actions">
                <button class="play-inline-btn" type="button" data-pl-play="${escapeHtml(ep.videoId)}">▶ Phát</button>
                <button class="btn-ghost btn-xs" type="button" data-pl-move="up" data-idx="${idx}" ${idx === 0 ? 'disabled' : ''} title="Chuyển lên">↑</button>
                <button class="btn-ghost btn-xs" type="button" data-pl-move="down" data-idx="${idx}" ${idx === selectedPl.episodes.length - 1 ? 'disabled' : ''} title="Chuyển xuống">↓</button>
                <button class="btn-ghost btn-xs" type="button" data-pl-remove-vid="${escapeHtml(ep.videoId)}" title="Gỡ khỏi Playlist">✕</button>
              </div>
            </div>`;
        }).join('');

        const previewHtml = pendingReorgPreviews
          ? `
            <div class="reorg-preview-box">
              <div style="font-size:12px;font-weight:600;margin-bottom:6px;">Xem trước chuyển ${pendingReorgPreviews.filter((p) => !p.skipReason).length} tệp trên Google Drive:</div>
              <div style="max-height:110px;overflow-y:auto;font-family:var(--sub-mono);font-size:10.5px;color:#cbd5e1;">
                ${pendingReorgPreviews.map((p) => `<div>${escapeHtml(p.srcRemotePath || p.videoId)} → ${escapeHtml(p.dstRemotePath || p.skipReason)}</div>`).join('')}
              </div>
              <div style="display:flex;gap:6px;justify-content:flex-end;margin-top:8px;">
                <button class="btn-ghost btn-xs" type="button" data-reorg-cancel>Huỷ</button>
                <button class="btn-primary btn-xs" type="button" data-reorg-confirm>✓ Xác nhận chuyển trên Drive</button>
              </div>
            </div>`
          : '';

        stageHtml = `
          <section class="pl-stage">
            <div class="pl-stage-scroll no-float-pad">
              <div class="pl-hero-toprow">
                ${backChannel ? `<button class="btn-ghost btn-xs" type="button" data-pl-back-chan="${escapeHtml(backChannel)}">← Quay lại kênh ${escapeHtml(backChannel)}</button>` : '<span></span>'}
                <span class="sync-pill">✓ Đã đồng bộ Cloud</span>
              </div>

              <div class="pl-detail-hero">
                <div class="pl-hero-cover">
                  ${thumbHtml(stats.coverVideoId)}
                  <div class="pl-hero-cover-badge">
                    <span>📑 ${stats.videoCount} video</span>
                    ${durStr ? `<span>${durStr}</span>` : ''}
                  </div>
                </div>
                <div class="pl-hero-info">
                  ${titleAreaHtml}
                  <div class="pl-hero-stats">
                    <span>📁 ${escapeHtml(stats.channelLabel)}</span>
                    <span>·</span>
                    <span><strong>${stats.videoCount} video</strong>${durStr ? ` (${durStr})` : ''}</span>
                    <span>·</span>
                    <span>Đã xem ${stats.watchedCount}/${stats.videoCount}</span>
                  </div>
                  <div class="pl-hero-cta-row">
                    ${selectedPl.episodes[0] ? `<button class="btn-primary btn-xs" type="button" data-pl-play-all="${escapeHtml(selectedPl.id)}">▶ Phát tất cả</button>` : ''}
                    ${selectedPl.episodes.length > 1 ? `<button class="btn-secondary btn-xs" type="button" data-pl-shuffle="${escapeHtml(selectedPl.id)}">🔀 Phát ngẫu nhiên</button>` : ''}
                    <button class="btn-ghost btn-xs" type="button" data-pl-toggle-add>+ Thêm video</button>
                    <button class="btn-ghost btn-xs" type="button" data-pl-toggle-autonext="${escapeHtml(selectedPl.id)}">🔁 Tự chuyển: ${selectedPl.autoNext ? 'BẬT' : 'TẮT'}</button>
                    ${deleteBtnHtml}
                  </div>
                </div>
              </div>

              ${addInlineHtml}

              <div style="display:flex;flex-direction:column;gap:6px;">
                ${trackRowsHtml || '<p class="empty" style="padding:10px 0;">Playlist này chưa có video nào. Bấm "+ Thêm video" để thêm.</p>'}
              </div>

              <details class="drive-reorg-details"${pendingReorgPreviews ? ' open' : ''}>
                <summary class="drive-reorg-summary">
                  <span>📁 Tổ chức lại tệp trên Google Drive (tuỳ chọn nâng cao)</span>
                  <span class="dm-code">Đích: Playlists/${escapeHtml(selectedPl.title)}/</span>
                </summary>
                <div class="drive-move-box" style="margin-top:8px;">
                  <div class="dm-paths">
                    <div class="dm-title">Di chuyển vật lý các tệp của Playlist vào một thư mục Drive riêng</div>
                    <div class="dm-code">Mặc định giữ nguyên tệp gốc như Playlist YouTube.</div>
                  </div>
                  <button class="btn-secondary btn-xs" type="button" data-reorg-preview="${escapeHtml(selectedPl.id)}">Xem trước &amp; Chuyển thư mục…</button>
                </div>
                ${previewHtml}
              </details>
            </div>
          </section>`;
      }

      container.innerHTML = `<div class="pl-workspace">${leftRailHtml}${stageHtml}</div>`;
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

      const chBtn = e.target.closest('[data-chan-select]');
      if (chBtn) {
        selectedMode = 'channel';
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

      const plBtn = e.target.closest('[data-pl-select]');
      if (plBtn) {
        selectedMode = 'playlist';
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
        returnChannelName = selectedChannelName;
        selectedMode = 'playlist';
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
        selectedMode = 'channel';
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
        const nextMeta = await invokeCmd('upsert_series', {
          series: {
            id: null,
            title,
            description: null,
            coverVideoId: null,
            channelFolder: selectedChannelName || null,
            autoNext: true,
            episodes: [],
          },
        });
        const created = Object.values(nextMeta.series || {}).find((s) => s && !s.deleted && s.title === title);
        showCreateModal = false;
        createModalTitle = '';
        selectedMode = 'playlist';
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
        checkedVideoIds.clear();
        newPlNameEdited = false;
        showAppendMenu = false;
        selectedMode = 'playlist';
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

      const playAllPl = e.target.closest('[data-pl-play-all]');
      if (playAllPl && onPlayEpisode) {
        const pl = latestMeta?.series?.[playAllPl.getAttribute('data-pl-play-all')];
        if (pl?.episodes?.[0]) {
          onPlayEpisode(pl.episodes[0].videoId, pl, { autoPlay: true, shuffle: false, openPlaylistTab: true });
        }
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
        returnChannelName = selectedChannelName;
        selectedMode = 'playlist';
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

      const moveBtn = e.target.closest('[data-pl-move]');
      if (moveBtn && selectedPlaylistId) {
        const pl = latestMeta?.series?.[selectedPlaylistId];
        if (!pl) return;
        const idx = Number(moveBtn.getAttribute('data-idx'));
        const dir = moveBtn.getAttribute('data-pl-move');
        const ids = pl.episodes.map((ep) => ep.videoId);
        const swap = dir === 'up' ? idx - 1 : idx + 1;
        if (swap < 0 || swap >= ids.length) return;
        [ids[idx], ids[swap]] = [ids[swap], ids[idx]];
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
        selectedMode = returnChannelName ? 'channel' : 'playlist';
        if (returnChannelName) selectedChannelName = returnChannelName;
        if (onMetaUpdated) onMetaUpdated(nextMeta);
        render(latestItems, nextMeta, true);
        onToast('Đã xoá Playlist');
        return;
      }

      if (e.target.closest('[data-pl-sync]')) {
        const nextMeta = await invokeCmd('sync_library_meta');
        if (onMetaUpdated) onMetaUpdated(nextMeta);
        render(latestItems, nextMeta, true);
        onToast('Đã đồng bộ danh sách Playlist với Google Drive');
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
      selectedMode = 'playlist';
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
        selectedMode = 'channel';
        selectedChannelName = name;
        checkedVideoIds.clear();
        render(latestItems, latestMeta, true);
      },
    };
  }

  return { createController };
})();

if (typeof module !== 'undefined') module.exports = SeriesView;
