const GalleryView = (() => {
  const FILTERS = [
    { id: 'all', label: 'Tất cả' },
    { id: 'progress', label: 'Đang xem dở' },
    { id: 'vietsub', label: 'Có Vietsub' },
    { id: 'ocr', label: 'OCR Hardsub' },
    { id: 'local', label: 'Sẵn sàng offline' },
    { id: 'imported', label: 'Nhập từ máy tính' },
  ];

  const FALLBACK_THUMB_SVG = `
    <svg class="gal-thumb-fallback" viewBox="0 0 320 180" xmlns="http://www.w3.org/2000/svg" aria-hidden="true">
      <defs>
        <linearGradient id="galFallGrad" x1="0" y1="0" x2="1" y2="1">
          <stop offset="0%" stop-color="#0f172a"/>
          <stop offset="100%" stop-color="#1e293b"/>
        </linearGradient>
      </defs>
      <rect width="320" height="180" fill="url(#galFallGrad)"/>
      <circle cx="160" cy="90" r="24" fill="#2563eb" fill-opacity="0.28" stroke="#60a5fa" stroke-width="1.5"/>
      <polygon points="154,80 172,90 154,100" fill="#e2e8f0"/>
    </svg>`;

  function createController({
    container,
    getServerBase = () => 'http://127.0.0.1:4873',
    onPlayVideo,
    onDownloadVideo,
    onRevealLocal,
    onOpenOcrReview,
    onOpenTranslate,
    onOpenSeries,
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

    const cardSignature = (item, thumbUrl) => JSON.stringify([
      thumbUrl,
      item.title,
      item.channelFolder,
      item.size,
      item.durationSec,
      item.hasSub,
      item.localPath ? 1 : 0,
      item.origin,
      item.pendingCount,
      item.subCache?.source || '',
      Math.floor(Number(item.playback?.positionSec || 0)),
      Boolean(item.playback?.completed),
    ]);

    const buildCardHtml = (item, thumbUrl) => {
      const vid = item.videoId;
      const durText = CloudLibrary.formatDuration(item.durationSec);
      const sizeText = CloudLibrary.formatBytes(item.size);
      const pos = Number(item.playback?.positionSec || 0);
      const dur = Number(item.playback?.durationSec || item.durationSec || 0);
      const pct = dur > 0 ? Math.min(100, Math.round((pos / dur) * 100)) : 0;
      const isDone = Boolean(item.playback?.completed) || pct >= 92;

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

      const secondaryBtn = item.pendingCount > 0 && item.subCache
        ? `<button class="mini-act-btn" type="button" data-gal-ocr="${escapeHtml(item.subCache.fileName)}">✎ Duyệt ${item.pendingCount}</button>`
        : item.localPath
          ? `<button class="mini-act-btn" type="button" data-gal-reveal="${escapeHtml(item.localPath)}">Mở Finder</button>`
          : item.remotePath
            ? `<button class="mini-act-btn" type="button" data-gal-dl="${escapeHtml(vid)}">↓ Lưu về máy</button>`
            : `<button class="mini-act-btn" type="button" data-gal-tr="${escapeHtml(vid)}">+ Dịch AI</button>`;

      const playBtnLabel = pos > 3 && !isDone
        ? (item.localPath ? '▶ Xem tiếp · Offline' : '▶ Xem tiếp · Drive')
        : (item.localPath ? '▶ Xem ngay · Offline' : '▶ Xem ngay · Drive');

      return `
        <div class="thumb-box" data-gal-play="${escapeHtml(vid)}">
          ${FALLBACK_THUMB_SVG}
          <img class="thumb-img" data-thumb-vid="${escapeHtml(vid)}" src="${escapeHtml(thumbUrl)}" alt="" loading="lazy" />
          <div class="thumb-top-badges"><div class="badge-group">${badges.slice(0, 3).join('')}</div></div>
          ${resumeLabel}
          ${durText ? `<span class="thumb-duration">${escapeHtml(durText)}</span>` : ''}
          ${progressBar}
        </div>
        <div class="card-body">
          <h3 class="card-title" title="${escapeHtml(item.title)}">${escapeHtml(item.title)}</h3>
          <div class="card-submeta">
            <span class="card-channel">${escapeHtml(item.channelFolder ? `📁 ${item.channelFolder}` : '📁 Thư mục gốc')}</span>
            <span class="card-size">${escapeHtml(sizeText || '—')}</span>
          </div>
          <div class="card-foot">
            <button class="play-inline-btn" type="button" data-gal-play="${escapeHtml(vid)}">${playBtnLabel}</button>
            <div class="card-mini-actions">
              ${secondaryBtn}
            </div>
          </div>
        </div>`;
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
            <button id="galSyncBtn" class="btn-ghost btn-xs" type="button" title="Đồng bộ lại danh sách video trên Google Drive">↻ Đồng bộ</button>
          </div>
        </div>
        <div id="galGridSlot"></div>
      `;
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
        heroSlot.innerHTML = recentInProgress
          ? `
            <div class="resume-hero-strip">
              <div class="rh-left">
                <span class="rh-tag">Đang xem gần nhất</span>
                <span class="rh-title">${escapeHtml(recentInProgress.title)}</span>
                <span class="rh-sub">· ${TheaterPlayer.formatTime(recentInProgress.playback.positionSec)}${recentInProgress.durationSec ? ` / ${TheaterPlayer.formatTime(recentInProgress.durationSec)}` : ''}</span>
              </div>
              <div style="display:flex;gap:7px;">
                <button class="play-inline-btn" type="button" data-gal-play="${escapeHtml(recentInProgress.videoId)}">▶ Xem tiếp ${TheaterPlayer.formatTime(recentInProgress.playback.positionSec)}</button>
                ${recentInProgress.seriesRefs?.[0] ? `<button class="btn-ghost btn-xs" type="button" data-gal-series="${escapeHtml(recentInProgress.seriesRefs[0].id)}">Mở Series</button>` : ''}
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
          cardEl.className = 'media-card';
          cardEl.setAttribute('data-gal-vid', vid);
          cardEl.dataset.sig = sig;
          cardEl.innerHTML = buildCardHtml(item, thumbUrl);
          wireThumbImage(cardEl.querySelector('img.thumb-img'));
        } else if (cardEl.dataset.sig !== sig) {
          const prevImg = cardEl.querySelector('img.thumb-img');
          const preserveLoadedImg = prevImg
            && prevImg.dataset.loaded === '1'
            && prevImg.getAttribute('src')?.startsWith(thumbUrl);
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
    };

    container.addEventListener('click', (e) => {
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

    container.addEventListener('input', (e) => {
      if (e.target.id === 'galSearchInput') {
        searchQuery = e.target.value || '';
        render(latestItems);
      }
    });

    container.addEventListener('change', (e) => {
      if (e.target.id === 'galSortSelect') {
        activeSort = e.target.value || 'newest';
        render(latestItems);
      }
    });

    return { render };
  }

  return { createController };
})();

if (typeof module !== 'undefined') module.exports = GalleryView;
