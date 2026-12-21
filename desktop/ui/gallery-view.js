const GalleryView = (() => {
  const popoverPosition = (rect, bounds, width, height) => ({
    left: Math.max(12, Math.min(rect.right - bounds.width, width - bounds.width - 12)),
    top: rect.bottom + 6 + bounds.height <= height - 12
      ? rect.bottom + 6 : Math.max(12, rect.top - bounds.height - 6),
  });
  const FILTERS = [
    { id: 'all', label: 'Tất cả' },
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

  function createController({
    container,
    getServerBase = () => 'http://127.0.0.1:4873',
    getLibraryMeta = () => ({ series: {} }),
    onPlayVideo,
    onPlayVideoList,
    onDownloadVideo,
    getDownloadState = () => ({}),
    onResolveConflict,
    onRevealLocal,
    onOpenOcrReview,
    onOpenTranslate,
    onRetranslate,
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
    let lastToolbarSig = '';
    let lastEmptySig = '';
    let popoverVideoId = null;
    let popoverNewName = '';
    let multiSelectMode = false;
    let selectedVideoIds = new Set();
    let multiPlName = '';
    let showMultiAppendMenu = false;

    const countByFilter = (items) => {
      const counts = { all: items.length, progress: 0, vietsub: 0, ocr: 0, local: 0, imported: 0 };
      for (const item of items) {
        const pos = Number(item.playback?.positionSec || 0);
        if (pos > 0 && !item.playback?.completed) counts.progress += 1;
        if (item.hasSub === true || item.subCache) counts.vietsub += 1;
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
      return JSON.stringify([
        thumbUrl,
        item.title,
        item.channelFolder,
        item.size,
        item.durationSec,
        item.hasSub,
        item.subCache?.fileName || '',
        getDownloadState(item.videoId),
        item.localPath ? 1 : 0,
        item.origin,
        item.pendingCount,
        item.subCache?.source || '',
        Math.floor(Number(item.playback?.positionSec || 0)),
        Boolean(item.playback?.completed),
        plSig,
        popoverVideoId === item.videoId ? 1 : 0,
        multiSelectMode ? 1 : 0,
        selectedVideoIds.has(item.videoId) ? 1 : 0,
      ]);
    };

    const buildCardHtml = (item, thumbUrl) => {
      const vid = item.videoId;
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
      if (item.hasSub === true || item.subCache) {
        badges.push('<span class="m-badge vietsub">Vietsub</span>');
      } else if (item.hasSub === false) {
        badges.push('<span class="m-badge nosub">Chưa có sub</span>');
      }
      if (String(item.subCache?.source || '').includes('ocr')) {
        badges.push('<span class="m-badge ocr">OCR</span>');
      }
      if (item.origin === 'local') {
        badges.push('<span class="m-badge imported">Nhập từ máy</span>');
      }
      if (item.localPath) {
        badges.push('<span class="m-badge local">✓ Đã lưu về máy</span>');
      }
      if (item.pendingCount > 0) {
        badges.push(`<span class="m-badge warn">Cần duyệt ${item.pendingCount}</span>`);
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

      const secondaryBtn = item.localPath
        ? `<button class="mini-act-btn" type="button" data-gal-reveal="${escapeHtml(item.localPath)}">Finder</button>`
        : item.remotePath
          ? `<button class="mini-act-btn" type="button" data-gal-dl="${escapeHtml(vid)}"${progress || conflict ? ' disabled' : ''}>${error ? '↻ Thử lại' : '↓ Lưu'}</button>`
          : !item.subCache ? `<button class="mini-act-btn" type="button" data-gal-tr="${escapeHtml(vid)}">+ Dịch</button>` : '';

      const playBtnLabel = pos > 3 && !isDone
        ? (item.localPath ? '▶ Xem tiếp' : '▶ Xem tiếp')
        : (item.localPath ? '▶ Xem ngay' : '▶ Xem ngay');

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
          <h3 class="card-title" title="${escapeHtml(item.title)}">${escapeHtml(item.title)}</h3>
          <div class="card-submeta">
            <span class="card-channel">${ico('folder')} <span>${escapeHtml(item.channelFolder || 'Thư mục gốc')}</span></span>
            <span class="card-size">${escapeHtml(sizeText || '—')}</span>
          </div>
          <div class="card-foot">
            <button class="play-inline-btn" type="button" data-gal-play="${escapeHtml(vid)}">${playBtnLabel}</button>
            <div class="card-mini-actions">
              <button class="mini-act-btn${savedCount ? ' in-pl' : ''}" type="button" data-gal-pl-pop="${escapeHtml(vid)}" title="Lưu vào Playlist">${savedCount ? `✓ Playlist (${savedCount})` : '+ Playlist'}</button>
              ${secondaryBtn}
              ${item.pendingCount > 0 && item.subCache?.fileName ? `<button class="mini-act-btn" type="button" data-gal-ocr="${escapeHtml(item.subCache.fileName)}">✎ Duyệt ${item.pendingCount}</button>` : ''}
              ${item.subCache?.fileName && onRetranslate ? `<button class="mini-act-btn" type="button" title="Giữ chữ gốc, chỉ dịch lại; không quét hình hay nghe audio." data-gal-retranslate="${escapeHtml(item.subCache.fileName)}">↻ Chỉ dịch lại</button>` : ''}
            </div>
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
      lastToolbarSig = '';
      lastEmptySig = '';
      const sortOptionsHtml = CloudLibrary.SORTS.map((s) => `
        <option value="${s.id}"${activeSort === s.id ? ' selected' : ''}>${escapeHtml(s.label)}</option>`).join('');
      container.innerHTML = `
        <div id="galHeroSlot"></div>
        <div class="gallery-toolbar">
          <div id="galChipsSlot" class="filter-chips"></div>
          <div class="gallery-search-sort">
            <input id="galSearchInput" class="search-input" type="search" value="${escapeHtml(searchQuery)}" placeholder="Tìm tên phim, kênh, mã ID..." aria-label="Tìm video" />
            <select id="galSortSelect" class="app-select" aria-label="Sắp xếp thư viện">${sortOptionsHtml}</select>
            <button id="galMultiBtn" class="btn-ghost btn-xs" type="button" title="Chọn nhiều video để gom vào Playlist">${ico('check')}<span>Chọn nhiều</span></button>
            <button id="galSyncBtn" class="btn-ghost btn-xs" type="button" title="Đồng bộ lại danh sách video trên Google Drive">${ico('sync')}<span>Đồng bộ</span></button>
          </div>
        </div>
        <div id="galGridSlot"></div>
        <div id="galSelectionBarSlot"></div>
      `;
    };

    const renderSelectionBar = () => {
      const slot = container.querySelector('#galSelectionBarSlot');
      if (!slot) return;
      const cnt = selectedVideoIds.size;
      if (!multiSelectMode || cnt === 0) {
        slot.innerHTML = '';
        return;
      }
      const meta = getLibraryMeta ? getLibraryMeta() : null;
      const activePls = Object.values(meta?.series || {}).filter((s) => s && !s.deleted);
      slot.innerHTML = `
        <div class="selection-action-bar gal-float-bar">
          <div class="sab-left">
            <span class="sab-count">✓ Đã chọn ${cnt} video</span>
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

      const toolbarSig = `${activeFilter}:${JSON.stringify(counts)}`;
      const chipsSlot = container.querySelector('#galChipsSlot');
      if (chipsSlot && toolbarSig !== lastToolbarSig) {
        lastToolbarSig = toolbarSig;
        chipsSlot.innerHTML = FILTERS.map((f) => `
          <button class="chip${activeFilter === f.id ? ' active' : ''}" type="button" data-gal-filter="${f.id}">
            ${escapeHtml(f.label)} <span class="chip-num">${counts[f.id] ?? 0}</span>
          </button>`).join('');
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
          cardEl.className = `media-card${popoverVideoId === vid ? ' popover-host' : ''}${selectedVideoIds.has(vid) ? ' is-selected' : ''}`;
          cardEl.setAttribute('data-gal-vid', vid);
          cardEl.dataset.sig = sig;
          cardEl.innerHTML = buildCardHtml(item, thumbUrl);
          wireThumbImage(cardEl.querySelector('img.thumb-img'));
        } else if (cardEl.dataset.sig !== sig) {
          const prevImg = cardEl.querySelector('img.thumb-img');
          const preserveLoadedImg = prevImg
            && prevImg.dataset.loaded === '1'
            && prevImg.getAttribute('src')?.startsWith(thumbUrl);
          cardEl.className = `media-card${popoverVideoId === vid ? ' popover-host' : ''}${selectedVideoIds.has(vid) ? ' is-selected' : ''}`;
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

      // Reconcile order and remove stale cards without disturbing loaded <img> elements.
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
      if (!popoverVideoId) return;
      popoverVideoId = null;
      render(latestItems);
    };
    window.addEventListener('resize', closePopover);
    document.addEventListener('scroll', (event) => {
      if (!event.target.closest?.('.save-pl-popover')) closePopover();
    }, true);

    container.addEventListener('keydown', (e) => {
      if (e.key === 'Escape' && popoverVideoId) {
        popoverVideoId = null;
        render(latestItems);
      } else if (e.target.id === 'galPopNewInput' && e.key === 'Enter') {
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
