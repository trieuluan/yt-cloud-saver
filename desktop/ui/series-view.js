const SeriesView = (() => {
  function createController({
    container,
    invokeCmd,
    onPlayEpisode,
    onMetaUpdated,
    onToast = () => {},
    escapeHtml = (s) => String(s || '').replace(/[&<>"']/g, (m) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[m])),
  }) {
    let selectedMode = 'series'; // 'series' | 'channel'
    let selectedSeriesId = null;
    let selectedChannelName = null;
    let suggestionIndex = 0;
    let showCreateForm = false;
    let createTitle = '';
    let createChannelFilter = '';
    let createSelectedIds = new Set();
    let latestItems = [];
    let latestMeta = null;
    let pendingReorgPreviews = null;
    let lastRenderSig = '';

    const render = (items = latestItems, meta = latestMeta, force = false) => {
      latestItems = Array.isArray(items) ? items : [];
      latestMeta = meta || { series: {}, dismissedSuggestions: [] };

      const itemById = new Map(latestItems.map((i) => [i.videoId, i]));
      const activeSeries = Object.values(latestMeta.series || {}).filter((s) => s && !s.deleted);
      const channels = SeriesGrouping.groupByChannel(latestItems);
      const suggestions = SeriesGrouping.suggestSeriesGroups(
        latestItems,
        latestMeta.series || {},
        latestMeta.dismissedSuggestions || [],
      );
      if (suggestionIndex >= suggestions.length) suggestionIndex = 0;
      const topSuggestion = suggestions[suggestionIndex] || null;

      if (selectedMode === 'channel') {
        if (!selectedChannelName || !channels.some((c) => c.name === selectedChannelName)) {
          selectedChannelName = channels[0]?.name || null;
          if (!selectedChannelName && activeSeries.length) selectedMode = 'series';
        }
      } else {
        if (!selectedSeriesId || !activeSeries.some((s) => s.id === selectedSeriesId)) {
          selectedSeriesId = activeSeries[0]?.id || null;
        }
        if (!selectedSeriesId && channels.length) {
          selectedMode = 'channel';
          selectedChannelName = channels[0].name;
        }
      }

      const sig = JSON.stringify([
        selectedMode,
        selectedSeriesId,
        selectedChannelName,
        suggestionIndex,
        showCreateForm,
        createChannelFilter,
        Array.from(createSelectedIds),
        activeSeries.map((s) => [s.id, s.title, s.autoNext, s.episodes?.length]),
        channels.map((c) => [c.name, c.items.length, c.totalSize]),
        suggestions.map((sg) => [sg.signature, sg.items.length]),
        Boolean(pendingReorgPreviews),
        latestItems.map((i) => [i.videoId, i.title, i.localPath ? 1 : 0, Math.floor(Number(i.playback?.positionSec || 0)), Boolean(i.playback?.completed)]),
      ]);
      if (!force && sig === lastRenderSig && container.querySelector('.series-split')) {
        return;
      }
      lastRenderSig = sig;

      const selected = selectedMode === 'series'
        ? activeSeries.find((s) => s.id === selectedSeriesId) || null
        : null;
      const selectedChannel = selectedMode === 'channel'
        ? channels.find((c) => c.name === selectedChannelName) || null
        : null;

      const bannerHtml = topSuggestion
        ? `
          <div class="auto-group-banner">
            <div class="ag-left">
              <span class="ag-badge">${suggestions.length} gợi ý Series tự động</span>
              <div class="ag-text">
                Phát hiện <strong>${topSuggestion.items.length} video</strong> khớp mẫu <strong>«${escapeHtml(topSuggestion.title)}»</strong>
                ${topSuggestion.channelFolder ? `<span>trong kênh <strong>${escapeHtml(topSuggestion.channelFolder)}</strong></span>` : ''}
              </div>
            </div>
            <div style="display:flex;gap:6px;flex-wrap:wrap;">
              <button class="btn-primary btn-xs" type="button" data-ser-accept="${escapeHtml(topSuggestion.signature)}">✓ Gom thành Series</button>
              ${suggestions.length > 1 ? `<button class="btn-ghost btn-xs" type="button" data-ser-next-suggest>Gợi ý kế (${suggestionIndex + 1}/${suggestions.length})</button>` : ''}
              <button class="btn-ghost btn-xs" type="button" data-ser-dismiss="${escapeHtml(topSuggestion.signature)}">Bỏ qua</button>
            </div>
          </div>`
        : '';

      const createCandidates = latestItems.filter((it) => !createChannelFilter || (it.channelFolder || 'Thư mục gốc') === createChannelFilter);
      const createDrawerHtml = showCreateForm
        ? `
          <div class="create-series-drawer">
            <div class="section-head-row">
              <strong style="font-size:12.5px;color:#fff;">Tạo Series mới từ video trong thư viện</strong>
              <button class="btn-ghost btn-xs" type="button" data-ser-close-create>Đóng ✕</button>
            </div>
            <div style="display:grid;grid-template-columns:minmax(0,1fr) 210px auto;gap:8px;">
              <input id="serCreateTitleInput" class="search-input" style="width:100%;" type="text" value="${escapeHtml(createTitle)}" placeholder="Nhập tên Series (VD: Phàm Nhân Tu Tiên)..." />
              <select id="serCreateChanFilter" class="app-select" aria-label="Lọc theo kênh">
                <option value="">Tất cả kênh (${latestItems.length} video)</option>
                ${channels.map((ch) => `<option value="${escapeHtml(ch.name)}"${createChannelFilter === ch.name ? ' selected' : ''}>${escapeHtml(ch.name)} (${ch.items.length})</option>`).join('')}
              </select>
              <button class="btn-primary btn-xs" type="button" data-ser-save-create ${createSelectedIds.size === 0 ? 'disabled' : ''}>✓ Lưu Series (${createSelectedIds.size})</button>
            </div>
            <div class="create-pick-list">
              ${createCandidates.length
                ? createCandidates.slice(0, 40).map((it) => {
                    const checked = createSelectedIds.has(it.videoId);
                    return `
                      <label class="create-pick-row${checked ? ' is-picked' : ''}">
                        <input type="checkbox" data-ser-pick-vid="${escapeHtml(it.videoId)}"${checked ? ' checked' : ''} />
                        <span class="create-pick-title">${escapeHtml(it.title)}</span>
                        <span class="create-pick-chan">${escapeHtml(it.channelFolder || 'Thư mục gốc')}</span>
                      </label>`;
                  }).join('')
                : '<p class="empty" style="padding:8px 0;">Không có video nào trong kênh này.</p>'}
            </div>
          </div>`
        : '';

      const seriesListHtml = activeSeries.length
        ? activeSeries.map((ser) => {
            const epCount = ser.episodes?.length || 0;
            const doneCount = (ser.episodes || []).filter((e) => itemById.get(e.videoId)?.playback?.completed).length;
            const pct = epCount > 0 ? Math.round((doneCount / epCount) * 100) : 0;
            const isSel = selectedMode === 'series' && ser.id === selectedSeriesId;
            return `
              <div class="series-card${isSel ? ' selected' : ''}" data-ser-select="${escapeHtml(ser.id)}">
                <div class="series-card-top">
                  <div class="series-title">${escapeHtml(ser.title)}</div>
                  <span class="series-ep-pill">${epCount} tập</span>
                </div>
                <div class="series-meta-line">
                  <span>${escapeHtml(ser.channelFolder || 'Nhiều kênh')}</span>
                  <span>${doneCount}/${epCount} đã xem</span>
                </div>
                <div class="quota-bar"><div class="quota-fill" style="width:${pct}%"></div></div>
              </div>`;
          }).join('')
        : '<p class="empty">Chưa có Series nào. Bấm "+ Tạo Series" hoặc chấp nhận gợi ý tự động phía trên.</p>';

      const channelsHtml = channels.length
        ? channels.map((ch) => {
            const isSel = selectedMode === 'channel' && ch.name === selectedChannelName;
            return `
              <button class="channel-box${isSel ? ' selected' : ''}" type="button" data-chan-select="${escapeHtml(ch.name)}">
                <span class="channel-box-name">${ch.name === 'Nhập từ máy tính' ? '💻' : '📁'} ${escapeHtml(ch.name)}</span>
                <span class="channel-box-stat">${ch.items.length} video${ch.totalSize ? ` · ${CloudLibrary.formatBytes(ch.totalSize)}` : ''} ›</span>
              </button>`;
          }).join('')
        : '<p class="empty">Chưa có kênh hay thư mục nào. Đồng bộ Google Drive để hiển thị.</p>';

      let detailHtml = '<div class="series-detail-card"><p class="empty">Chọn một Series hoặc Kênh bên trái để xem danh sách video và phát liên tiếp.</p></div>';
      if (selected) {
        const epsHtml = (selected.episodes || []).map((ep, idx) => {
          const item = itemById.get(ep.videoId);
          const title = ep.customTitle || item?.title || ep.videoId;
          const dur = CloudLibrary.formatDuration(item?.durationSec);
          const sz = CloudLibrary.formatBytes(item?.size);
          return `
            <div class="ep-row">
              <span class="ep-num">Tập ${ep.episodeNumber}</span>
              <div style="min-width:0;">
                <div class="ep-info-title" title="${escapeHtml(title)}">${escapeHtml(title)}</div>
                <div class="ep-info-sub">${[dur, sz, item?.localPath ? '✓ Đã lưu về máy' : '☁ Trên Drive'].filter(Boolean).join(' · ')}</div>
              </div>
              <div class="ep-actions">
                <button class="play-inline-btn" type="button" data-ser-play="${escapeHtml(ep.videoId)}">▶ Phát</button>
                <button class="btn-ghost btn-xs" type="button" data-ser-move="up" data-idx="${idx}" ${idx === 0 ? 'disabled' : ''}>↑</button>
                <button class="btn-ghost btn-xs" type="button" data-ser-move="down" data-idx="${idx}" ${idx === selected.episodes.length - 1 ? 'disabled' : ''}>↓</button>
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

        detailHtml = `
          <div class="series-detail-card">
            <div class="sd-header">
              <div>
                <h2 class="sd-title">${escapeHtml(selected.title)}</h2>
                <div class="sd-sub">
                  <span class="meta-sync-pill">✓ Đã đồng bộ Cloud</span>
                  <span>${selected.episodes.length} tập · Tự chuyển tập kế: <strong>${selected.autoNext ? 'BẬT' : 'TẮT'}</strong></span>
                </div>
              </div>
              <div style="display:flex;gap:7px;">
                ${selected.episodes[0] ? `<button class="btn-primary btn-xs" type="button" data-ser-play="${escapeHtml(selected.episodes[0].videoId)}">▶ Phát từ đầu</button>` : ''}
                <button class="btn-ghost btn-xs" type="button" data-ser-toggle-autonext="${escapeHtml(selected.id)}">${selected.autoNext ? 'Tắt Auto-Next' : 'Bật Auto-Next'}</button>
                <button class="btn-danger-ghost btn-xs" type="button" data-ser-delete="${escapeHtml(selected.id)}">Xoá Series</button>
              </div>
            </div>
            <div class="ep-list">${epsHtml || '<p class="empty">Series chưa có tập nào.</p>'}</div>
            <div class="drive-move-box">
              <div class="dm-paths">
                <div class="dm-title">Tổ chức lại thư mục trên Google Drive</div>
                <div class="dm-code">Đích: Series/${escapeHtml(selected.title)}/</div>
              </div>
              <button class="btn-secondary btn-xs" type="button" data-reorg-preview="${escapeHtml(selected.id)}">Xem trước &amp; Chuyển thư mục…</button>
            </div>
            ${previewHtml}
          </div>`;
      } else if (selectedChannel) {
        const chItems = selectedChannel.items || [];
        const chRowsHtml = chItems.map((it, idx) => {
          const dur = CloudLibrary.formatDuration(it.durationSec);
          const sz = CloudLibrary.formatBytes(it.size);
          const pos = Number(it.playback?.positionSec || 0);
          return `
            <div class="ep-row">
              <span class="ep-num">#${idx + 1}</span>
              <div style="min-width:0;">
                <div class="ep-info-title" title="${escapeHtml(it.title)}">${escapeHtml(it.title)}</div>
                <div class="ep-info-sub">${[dur, sz, pos > 3 ? `Đang xem ${TheaterPlayer.formatTime(pos)}` : null, it.localPath ? '✓ Đã lưu về máy' : '☁ Trên Drive'].filter(Boolean).join(' · ')}</div>
              </div>
              <div class="ep-actions">
                <button class="play-inline-btn" type="button" data-chan-play="${escapeHtml(it.videoId)}">▶ Phát</button>
              </div>
            </div>`;
        }).join('');

        detailHtml = `
          <div class="series-detail-card">
            <div class="sd-header">
              <div>
                <h2 class="sd-title">${selectedChannel.name === 'Nhập từ máy tính' ? '💻' : '📁'} ${escapeHtml(selectedChannel.name)}</h2>
                <div class="sd-sub">
                  <span class="meta-sync-pill">Kênh / Thư mục Drive</span>
                  <span>${chItems.length} video${selectedChannel.totalSize ? ` · ${CloudLibrary.formatBytes(selectedChannel.totalSize)}` : ''}</span>
                </div>
              </div>
              <div style="display:flex;gap:7px;">
                ${chItems[0] ? `<button class="btn-primary btn-xs" type="button" data-chan-play="${escapeHtml(chItems[0].videoId)}">▶ Phát video đầu</button>` : ''}
                ${chItems.length >= 2 ? `<button class="btn-ghost btn-xs" type="button" data-chan-make-series="${escapeHtml(selectedChannel.name)}">🎬 Gom thành Series</button>` : ''}
              </div>
            </div>
            <div class="ep-list">${chRowsHtml}</div>
          </div>`;
      }

      container.innerHTML = `
        ${bannerHtml}
        ${createDrawerHtml}
        <div class="series-split">
          <div class="series-left-col">
            <div class="section-head-row">
              <h2 class="section-h2">Series đã tạo (${activeSeries.length})</h2>
              <div style="display:flex;gap:5px;">
                <button class="btn-primary btn-xs" type="button" data-ser-open-create>+ Tạo Series</button>
                <button class="btn-ghost btn-xs" type="button" data-ser-sync>↻ Đồng bộ</button>
              </div>
            </div>
            ${seriesListHtml}
            <div class="section-head-row" style="margin-top:6px;">
              <h2 class="section-h2">Kênh &amp; Thư mục Drive (${channels.length})</h2>
            </div>
            <div class="channel-list">${channelsHtml}</div>
          </div>
          ${detailHtml}
        </div>
      `;
    };

    container.addEventListener('change', (e) => {
      if (e.target.id === 'serCreateChanFilter') {
        createChannelFilter = e.target.value || '';
        render(latestItems, latestMeta, true);
        return;
      }
      const pick = e.target.closest('[data-ser-pick-vid]');
      if (pick) {
        const vid = pick.getAttribute('data-ser-pick-vid');
        if (e.target.checked) createSelectedIds.add(vid);
        else createSelectedIds.delete(vid);
        render(latestItems, latestMeta, true);
      }
    });

    container.addEventListener('input', (e) => {
      if (e.target.id === 'serCreateTitleInput') {
        createTitle = e.target.value || '';
      }
    });

    container.addEventListener('click', async (e) => {
      if (e.target.closest('[data-ser-open-create]')) {
        showCreateForm = !showCreateForm;
        if (showCreateForm && !createTitle && selectedChannelName) {
          createTitle = selectedChannelName;
        }
        render(latestItems, latestMeta, true);
        return;
      }
      if (e.target.closest('[data-ser-close-create]')) {
        showCreateForm = false;
        createSelectedIds.clear();
        render(latestItems, latestMeta, true);
        return;
      }
      if (e.target.closest('[data-ser-save-create]')) {
        const ids = Array.from(createSelectedIds);
        if (!ids.length) return;
        const title = (container.querySelector('#serCreateTitleInput')?.value || createTitle || '').trim() || 'Series mới';
        const episodes = ids.map((vid, i) => {
          const it = latestItems.find((x) => x.videoId === vid);
          const parsed = SeriesGrouping.extractEpisodePattern(it?.title || '');
          return {
            videoId: vid,
            episodeNumber: parsed?.episodeNumber || i + 1,
            customTitle: it?.title || vid,
          };
        }).sort((a, b) => a.episodeNumber - b.episodeNumber);
        const nextMeta = await invokeCmd('upsert_series', {
          series: {
            id: null,
            title,
            coverVideoId: episodes[0]?.videoId || null,
            channelFolder: createChannelFilter || null,
            autoNext: true,
            episodes,
          },
        });
        showCreateForm = false;
        createTitle = '';
        createSelectedIds.clear();
        selectedMode = 'series';
        selectedSeriesId = Object.keys(nextMeta.series || {}).pop() || selectedSeriesId;
        if (onMetaUpdated) onMetaUpdated(nextMeta);
        render(latestItems, nextMeta, true);
        onToast(`Đã tạo Series "${title}" (${episodes.length} tập)`);
        return;
      }
      if (e.target.closest('[data-ser-next-suggest]')) {
        suggestionIndex += 1;
        render(latestItems, latestMeta, true);
        return;
      }
      const sel = e.target.closest('[data-ser-select]');
      if (sel) {
        selectedMode = 'series';
        selectedSeriesId = sel.getAttribute('data-ser-select');
        pendingReorgPreviews = null;
        render(latestItems, latestMeta, true);
        return;
      }
      const chBtn = e.target.closest('[data-chan-select]');
      if (chBtn) {
        selectedMode = 'channel';
        selectedChannelName = chBtn.getAttribute('data-chan-select');
        pendingReorgPreviews = null;
        render(latestItems, latestMeta, true);
        return;
      }
      const makeChBtn = e.target.closest('[data-chan-make-series]');
      if (makeChBtn) {
        const chName = makeChBtn.getAttribute('data-chan-make-series');
        const ch = SeriesGrouping.groupByChannel(latestItems).find((c) => c.name === chName);
        if (!ch || !ch.items.length) return;
        const episodes = ch.items.map((it, i) => {
          const parsed = SeriesGrouping.extractEpisodePattern(it.title || '');
          return {
            videoId: it.videoId,
            episodeNumber: parsed?.episodeNumber || i + 1,
            customTitle: it.title,
          };
        }).sort((a, b) => a.episodeNumber - b.episodeNumber);
        const nextMeta = await invokeCmd('upsert_series', {
          series: {
            id: null,
            title: chName,
            coverVideoId: episodes[0]?.videoId || null,
            channelFolder: chName,
            autoNext: true,
            episodes,
          },
        });
        selectedMode = 'series';
        selectedSeriesId = Object.keys(nextMeta.series || {}).pop() || selectedSeriesId;
        if (onMetaUpdated) onMetaUpdated(nextMeta);
        render(latestItems, nextMeta, true);
        onToast(`Đã gom kênh "${chName}" thành Series (${episodes.length} tập)`);
        return;
      }
      const chanPlayEl = e.target.closest('[data-chan-play]');
      if (chanPlayEl && onPlayEpisode) {
        onPlayEpisode(chanPlayEl.getAttribute('data-chan-play'), null);
        return;
      }
      const playEl = e.target.closest('[data-ser-play]');
      if (playEl && onPlayEpisode) {
        const vid = playEl.getAttribute('data-ser-play');
        const ser = Object.values(latestMeta?.series || {}).find((s) => s.id === selectedSeriesId) || null;
        onPlayEpisode(vid, ser);
        return;
      }
      const acc = e.target.closest('[data-ser-accept]');
      if (acc) {
        const sig = acc.getAttribute('data-ser-accept');
        const suggestions = SeriesGrouping.suggestSeriesGroups(
          latestItems,
          latestMeta?.series || {},
          latestMeta?.dismissedSuggestions || [],
        );
        const target = suggestions.find((s) => s.signature === sig);
        if (!target) return;
        const nextMeta = await invokeCmd('upsert_series', {
          series: {
            id: null,
            title: target.title,
            coverVideoId: target.items[0]?.videoId || null,
            channelFolder: target.channelFolder,
            autoNext: true,
            episodes: target.items.map((it, i) => ({
              videoId: it.videoId,
              episodeNumber: it.episodeNumber || i + 1,
              customTitle: it.title,
            })),
          },
        });
        selectedMode = 'series';
        selectedSeriesId = Object.keys(nextMeta.series || {}).pop() || selectedSeriesId;
        if (onMetaUpdated) onMetaUpdated(nextMeta);
        render(latestItems, nextMeta, true);
        onToast(`Đã tạo Series "${target.title}"`);
        return;
      }
      const dis = e.target.closest('[data-ser-dismiss]');
      if (dis) {
        const sig = dis.getAttribute('data-ser-dismiss');
        await invokeCmd('dismiss_series_suggestion', { signature: sig });
        const nextMeta = await invokeCmd('get_library_meta');
        if (onMetaUpdated) onMetaUpdated(nextMeta);
        render(latestItems, nextMeta, true);
        return;
      }
      const moveBtn = e.target.closest('[data-ser-move]');
      if (moveBtn && selectedSeriesId) {
        const ser = latestMeta?.series?.[selectedSeriesId];
        if (!ser) return;
        const idx = Number(moveBtn.getAttribute('data-idx'));
        const dir = moveBtn.getAttribute('data-ser-move');
        const ids = ser.episodes.map((ep) => ep.videoId);
        const swap = dir === 'up' ? idx - 1 : idx + 1;
        if (swap < 0 || swap >= ids.length) return;
        [ids[idx], ids[swap]] = [ids[swap], ids[idx]];
        const nextMeta = await invokeCmd('reorder_series_episodes', {
          seriesId: selectedSeriesId,
          episodeIds: ids,
        });
        if (onMetaUpdated) onMetaUpdated(nextMeta);
        render(latestItems, nextMeta, true);
        return;
      }
      const tog = e.target.closest('[data-ser-toggle-autonext]');
      if (tog) {
        const ser = latestMeta?.series?.[tog.getAttribute('data-ser-toggle-autonext')];
        if (!ser) return;
        const nextMeta = await invokeCmd('upsert_series', {
          series: {
            id: ser.id,
            title: ser.title,
            coverVideoId: ser.coverVideoId,
            channelFolder: ser.channelFolder,
            autoNext: !ser.autoNext,
            episodes: ser.episodes,
          },
        });
        if (onMetaUpdated) onMetaUpdated(nextMeta);
        render(latestItems, nextMeta, true);
        return;
      }
      const del = e.target.closest('[data-ser-delete]');
      if (del) {
        const nextMeta = await invokeCmd('delete_series', {
          seriesId: del.getAttribute('data-ser-delete'),
        });
        pendingReorgPreviews = null;
        if (onMetaUpdated) onMetaUpdated(nextMeta);
        render(latestItems, nextMeta, true);
        return;
      }
      if (e.target.closest('[data-ser-sync]')) {
        const nextMeta = await invokeCmd('sync_library_meta');
        if (onMetaUpdated) onMetaUpdated(nextMeta);
        render(latestItems, nextMeta, true);
        onToast('Đã đồng bộ danh sách Series với Google Drive');
        return;
      }
      const preBtn = e.target.closest('[data-reorg-preview]');
      if (preBtn) {
        const ser = latestMeta?.series?.[preBtn.getAttribute('data-reorg-preview')];
        if (!ser) return;
        const requests = ser.episodes.map((ep) => ({
          videoId: ep.videoId,
          targetFolder: `Series/${ser.title}`,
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

    return {
      render,
      selectSeries: (id) => {
        selectedMode = 'series';
        selectedSeriesId = id;
        render(latestItems, latestMeta, true);
      },
      selectChannel: (name) => {
        selectedMode = 'channel';
        selectedChannelName = name;
        render(latestItems, latestMeta, true);
      },
    };
  }

  return { createController };
})();

if (typeof module !== 'undefined') module.exports = SeriesView;
