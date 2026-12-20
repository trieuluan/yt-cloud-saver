const SeriesView = (() => {
  function createController({
    container,
    invokeCmd,
    onPlayEpisode,
    onMetaUpdated,
    onToast = () => {},
    escapeHtml = (s) => String(s || '').replace(/[&<>"']/g, (m) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[m])),
  }) {
    let selectedSeriesId = null;
    let latestItems = [];
    let latestMeta = null;
    let pendingReorgPreviews = null;

    const render = (items = latestItems, meta = latestMeta) => {
      latestItems = Array.isArray(items) ? items : [];
      latestMeta = meta || { series: {}, dismissedSuggestions: [] };

      const itemById = new Map(latestItems.map((i) => [i.videoId, i]));
      const activeSeries = Object.values(latestMeta.series || {}).filter((s) => s && !s.deleted);
      if (!selectedSeriesId || !activeSeries.some((s) => s.id === selectedSeriesId)) {
        selectedSeriesId = activeSeries[0]?.id || null;
      }
      const selected = activeSeries.find((s) => s.id === selectedSeriesId) || null;
      const suggestions = SeriesGrouping.suggestSeriesGroups(
        latestItems,
        latestMeta.series || {},
        latestMeta.dismissedSuggestions || [],
      );
      const topSuggestion = suggestions[0] || null;
      const channels = SeriesGrouping.groupByChannel(latestItems);

      const bannerHtml = topSuggestion
        ? `
          <div class="auto-group-banner">
            <div class="ag-left">
              <span class="ag-badge">Gợi ý tự động</span>
              <div class="ag-text">
                Phát hiện <strong>${topSuggestion.items.length} video</strong> khớp mẫu tiêu đề <strong>«${escapeHtml(topSuggestion.title)}»</strong>
                <span>· Gom thành Series ảo trong library_meta.json, không đổi tệp gốc</span>
              </div>
            </div>
            <div style="display:flex;gap:6px;">
              <button class="btn-primary btn-xs" type="button" data-ser-accept="${escapeHtml(topSuggestion.signature)}">✓ Gom thành Series</button>
              <button class="btn-ghost btn-xs" type="button" data-ser-dismiss="${escapeHtml(topSuggestion.signature)}">Bỏ qua</button>
            </div>
          </div>`
        : '';

      const seriesListHtml = activeSeries.length
        ? activeSeries.map((ser) => {
            const epCount = ser.episodes?.length || 0;
            const doneCount = (ser.episodes || []).filter((e) => itemById.get(e.videoId)?.playback?.completed).length;
            const pct = epCount > 0 ? Math.round((doneCount / epCount) * 100) : 0;
            return `
              <div class="series-card${ser.id === selectedSeriesId ? ' selected' : ''}" data-ser-select="${escapeHtml(ser.id)}">
                <div class="series-card-top">
                  <div class="series-title">${escapeHtml(ser.title)}</div>
                  <span class="series-ep-pill">${epCount} tập</span>
                </div>
                <div class="series-meta-line">
                  <span>${escapeHtml(ser.channelFolder || 'Tất cả kênh')}</span>
                  <span>${doneCount}/${epCount} đã xem</span>
                </div>
                <div class="quota-bar"><div class="quota-fill" style="width:${pct}%"></div></div>
              </div>`;
          }).join('')
        : '<p class="empty">Chưa có Series nào. Bấm "+ Tạo Series" hoặc chấp nhận gợi ý tự động phía trên.</p>';

      const channelsHtml = channels.map((ch) => `
        <div class="channel-box">
          <span class="channel-box-name">📁 ${escapeHtml(ch.name)}</span>
          <span class="channel-box-stat">${ch.items.length} video${ch.totalSize ? ` · ${CloudLibrary.formatBytes(ch.totalSize)}` : ''}</span>
        </div>`).join('');

      let detailHtml = '<div class="series-detail-card"><p class="empty">Chọn một Series bên trái để quản lý thứ tự tập và tổ chức Drive.</p></div>';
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
                <div class="ep-info-sub">${[dur, sz, item?.localPath ? '⚡ Có trên máy' : '☁ Cloud'].filter(Boolean).join(' · ')}</div>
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
                  <span class="meta-sync-pill">✓ library_meta.json</span>
                  <span>${selected.episodes.length} tập · Tự chuyển tập kế tiếp: <strong>${selected.autoNext ? 'BẬT' : 'TẮT'}</strong></span>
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
                <div class="dm-title">Tổ chức lại thư mục thật trên Google Drive (Tuỳ chọn · rclone moveto)</div>
                <div class="dm-code">Đích: Series/${escapeHtml(selected.title)}/</div>
              </div>
              <button class="btn-secondary btn-xs" type="button" data-reorg-preview="${escapeHtml(selected.id)}">Xem trước &amp; Chuyển trên Drive…</button>
            </div>
            ${previewHtml}
          </div>`;
      }

      container.innerHTML = `
        ${bannerHtml}
        <div class="series-split">
          <div class="series-left-col">
            <div class="section-head-row">
              <h2 class="section-h2">Bộ phim &amp; Series ảo (${activeSeries.length})</h2>
              <button class="btn-ghost btn-xs" type="button" data-ser-sync>↻ Đồng bộ Meta</button>
            </div>
            ${seriesListHtml}
            <div class="section-head-row" style="margin-top:6px;">
              <h2 class="section-h2">Kênh &amp; Thư mục (${channels.length})</h2>
            </div>
            <div class="channel-mini-grid">${channelsHtml}</div>
          </div>
          ${detailHtml}
        </div>
      `;
    };

    container.addEventListener('click', async (e) => {
      const sel = e.target.closest('[data-ser-select]');
      if (sel) {
        selectedSeriesId = sel.getAttribute('data-ser-select');
        pendingReorgPreviews = null;
        render(latestItems, latestMeta);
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
        selectedSeriesId = Object.keys(nextMeta.series || {}).pop() || selectedSeriesId;
        if (onMetaUpdated) onMetaUpdated(nextMeta);
        render(latestItems, nextMeta);
        onToast(`Đã tạo Series "${target.title}"`);
        return;
      }
      const dis = e.target.closest('[data-ser-dismiss]');
      if (dis) {
        const sig = dis.getAttribute('data-ser-dismiss');
        await invokeCmd('dismiss_series_suggestion', { signature: sig });
        const nextMeta = await invokeCmd('get_library_meta');
        if (onMetaUpdated) onMetaUpdated(nextMeta);
        render(latestItems, nextMeta);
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
        render(latestItems, nextMeta);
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
        render(latestItems, nextMeta);
        return;
      }
      const del = e.target.closest('[data-ser-delete]');
      if (del) {
        const nextMeta = await invokeCmd('delete_series', {
          seriesId: del.getAttribute('data-ser-delete'),
        });
        pendingReorgPreviews = null;
        if (onMetaUpdated) onMetaUpdated(nextMeta);
        render(latestItems, nextMeta);
        return;
      }
      if (e.target.closest('[data-ser-sync]')) {
        const nextMeta = await invokeCmd('sync_library_meta');
        if (onMetaUpdated) onMetaUpdated(nextMeta);
        render(latestItems, nextMeta);
        onToast('Đã đồng bộ library_meta.json với Google Drive');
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
        render(latestItems, latestMeta);
        return;
      }
      if (e.target.closest('[data-reorg-cancel]')) {
        pendingReorgPreviews = null;
        render(latestItems, latestMeta);
        return;
      }
      if (e.target.closest('[data-reorg-confirm]') && pendingReorgPreviews) {
        const report = await invokeCmd('execute_drive_reorg', { moves: pendingReorgPreviews });
        pendingReorgPreviews = null;
        render(latestItems, latestMeta);
        onToast(`Đã chuyển ${report.moved} tệp trên Drive${report.failed?.length ? ` (${report.failed.length} lỗi)` : ''}`);
      }
    });

    return {
      render,
      selectSeries: (id) => {
        selectedSeriesId = id;
        render(latestItems, latestMeta);
      },
    };
  }

  return { createController };
})();

if (typeof module !== 'undefined') module.exports = SeriesView;
