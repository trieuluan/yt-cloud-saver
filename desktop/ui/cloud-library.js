const CloudLibrary = (() => {
  const SORTS = [
    { id: 'newest', label: 'Mới nhất' },
    { id: 'recent_watched', label: 'Xem gần đây' },
    { id: 'name', label: 'Tên A–Z' },
    { id: 'size', label: 'Dung lượng' },
    { id: 'duration', label: 'Thời lượng' },
  ];

  const formatDuration = (sec) => {
    const total = Math.floor(Number(sec) || 0);
    if (total <= 0) return '';
    const h = Math.floor(total / 3600);
    const m = Math.floor((total % 3600) / 60);
    const s = total % 60;
    const pad = (n) => String(n).padStart(2, '0');
    return h > 0 ? `${h}:${pad(m)}:${pad(s)}` : `${m}:${pad(s)}`;
  };

  const extractChannelFolder = (remotePath, remoteRoot = '') => {
    const rp = String(remotePath || '').trim();
    if (!rp) return null;
    const normalizeRemote = (s) => {
      const trimmed = String(s || '').trim().replace(/\/+$/, '');
      const colon = trimmed.indexOf(':');
      if (colon < 0) return trimmed;
      return `${trimmed.slice(0, colon + 1)}${trimmed.slice(colon + 1).replace(/^\/+/, '')}`;
    };
    const normRp = normalizeRemote(rp);
    const normRoot = normalizeRemote(remoteRoot);
    let rel = '';
    if (normRoot && normRp.startsWith(normRoot)) {
      rel = normRp.slice(normRoot.length).replace(/^\/+/, '');
    } else if (normRp.includes(':')) {
      const afterColon = normRp.slice(normRp.indexOf(':') + 1).replace(/^\/+/, '');
      const parts = afterColon.split('/').filter(Boolean);
      if (parts.length >= 3) {
        rel = parts.slice(1).join('/');
      } else {
        return null;
      }
    } else {
      rel = normRp.replace(/^\/+/, '');
    }
    const segs = rel.split('/').filter(Boolean);
    if (segs.length < 2) return null;
    const first = segs[0].trim();
    if (!first || first.startsWith('_ytcs_')) return null;
    return first;
  };

  const sortLabel = (sortId) => {
    const found = SORTS.find((s) => s.id === sortId);
    return found ? found.label : SORTS[0].label;
  };

  const formatBytes = (bytes) => {
    const n = Number(bytes);
    if (!Number.isFinite(n) || n <= 0) return '';
    if (n < 1024) return `${Math.round(n)} B`;
    if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
    if (n < 1024 * 1024 * 1024) return `${Math.round(n / (1024 * 1024))} MB`;
    return `${(n / (1024 * 1024 * 1024)).toFixed(2)} GB`;
  };

  const truncateMiddlePath = (fullPath, maxLen = 48) => {
    const raw = String(fullPath || '');
    if (!raw || raw.length <= maxLen) return raw;
    const sep = raw.includes('\\') && !raw.includes('/') ? '\\' : '/';
    const parts = raw.split(sep);
    if (parts.length <= 2) {
      const keep = Math.max(8, Math.floor((maxLen - 1) / 2));
      return `${raw.slice(0, keep)}…${raw.slice(-keep)}`;
    }
    const file = parts[parts.length - 1];
    const headBudget = maxLen - file.length - 3; // '/…/' or '\…\'
    if (headBudget < 8) {
      const fileKeep = Math.max(10, maxLen - 10);
      return `${raw.slice(0, 6)}…${file.slice(-fileKeep)}`;
    }
    let head = parts[0] || sep;
    for (let i = 1; i < parts.length - 1; i += 1) {
      const next = head === sep ? `${sep}${parts[i]}` : `${head}${sep}${parts[i]}`;
      if (next.length > headBudget) break;
      head = next;
    }
    return `${head}${sep}…${sep}${file}`;
  };

  const fallbackTitle = (item) => {
    if (!item) return 'Video không tên';
    const direct = String(item.title || '').trim();
    if (direct) return direct;
    const remote = String(item.remotePath || '').trim();
    if (remote) {
      const base = remote.split('/').pop().split(':').pop() || '';
      const stripped = base
        .replace(/\.[^.]+$/, '')
        .replace(/\s*\[[A-Za-z0-9_-]{6,}\]\s*$/, '')
        .trim();
      if (stripped) return stripped;
    }
    const vid = String(item.videoId || '').trim();
    return vid || 'Video không tên';
  };

  const mergeLibraryItems = (
    items = [],
    { translations = [], localDownloads = {}, libraryMeta = null, remoteRoot = '' } = {},
  ) => {
    const subsByVideo = new Map();
    for (const sub of Array.isArray(translations) ? translations : []) {
      if (!sub || !sub.videoId) continue;
      const list = subsByVideo.get(sub.videoId) || [];
      list.push(sub);
      subsByVideo.set(sub.videoId, list);
    }

    const metaVideos = libraryMeta?.videos || {};
    const metaPlayback = libraryMeta?.playback || {};
    const metaSeries = libraryMeta?.series || {};
    const seriesByVideo = new Map();
    for (const ser of Object.values(metaSeries)) {
      if (!ser || ser.deleted) continue;
      for (const ep of ser.episodes || []) {
        if (!ep?.videoId) continue;
        const list = seriesByVideo.get(ep.videoId) || [];
        list.push({ id: ser.id, title: ser.title, episodeNumber: ep.episodeNumber });
        seriesByVideo.set(ep.videoId, list);
      }
    }

    const deduped = new Map();
    const upsertRaw = (raw) => {
      if (!raw || !raw.videoId) return;
      const prev = deduped.get(raw.videoId);
      const vMeta = metaVideos[raw.videoId] || null;
      const playback = metaPlayback[raw.videoId] || null;
      const localPath = localDownloads[raw.videoId] || vMeta?.localSourcePath || prev?.localPath || null;
      const subs = subsByVideo.get(raw.videoId) || [];
      const primarySub = subs.find((s) => !s.isOldVersion) || subs[0] || null;
      const pendingCount = primarySub
        ? (Number(primarySub.mismatchCount) || 0)
          + (Number(primarySub.duplicateCount) || 0)
          + (Number(primarySub.noiseCount) || 0)
        : 0;
      const isDraft = Boolean(primarySub && (primarySub.isDraft || pendingCount > 0));
      const isOldVersion = Boolean(primarySub && primarySub.isOldVersion);
      const origin = vMeta?.origin || (String(raw.videoId).startsWith('loc_') ? 'local' : 'youtube');
      const channelFolder = vMeta?.channelOverride
        || raw.channelFolder
        || prev?.channelFolder
        || extractChannelFolder(raw.remotePath ?? prev?.remotePath, remoteRoot)
        || (origin === 'local' ? 'Video nhập từ máy' : null);

      const merged = {
        videoId: raw.videoId,
        title: fallbackTitle({
          ...prev,
          ...raw,
          title: vMeta?.customTitle || raw.title || prev?.title || primarySub?.title,
        }),
        remotePath: raw.remotePath ?? prev?.remotePath ?? null,
        size: raw.size ?? prev?.size ?? (primarySub?.sizeBytes ? Number(primarySub.sizeBytes) : null),
        modifiedAt: raw.modifiedAt ?? prev?.modifiedAt ?? vMeta?.updatedAt ?? primarySub?.updatedAt ?? null,
        hasSub: raw.hasSub !== undefined ? raw.hasSub : (prev?.hasSub ?? (primarySub ? true : null)),
        localPath,
        subCache: primarySub,
        pendingCount,
        isDraft,
        isOldVersion,
        origin,
        channelFolder,
        durationSec: vMeta?.durationSec ?? playback?.durationSec ?? prev?.durationSec ?? null,
        playback,
        langProbe: vMeta?.langProbe || prev?.langProbe || null,
        seriesRefs: seriesByVideo.get(raw.videoId) || [],
      };
      deduped.set(raw.videoId, merged);
    };

    for (const raw of Array.isArray(items) ? items : []) {
      upsertRaw(raw);
    }
    for (const [vid, vMeta] of Object.entries(metaVideos)) {
      if (!deduped.has(vid) && vMeta && (vMeta.origin === 'local' || vMeta.localSourcePath)) {
        upsertRaw({
          videoId: vid,
          title: vMeta.customTitle || vid,
          remotePath: null,
          modifiedAt: vMeta.updatedAt,
          hasSub: subsByVideo.has(vid) ? true : false,
        });
      }
    }
    return Array.from(deduped.values());
  };

  const timeMs = (iso) => {
    if (!iso) return 0;
    const t = Date.parse(String(iso));
    return Number.isFinite(t) ? t : 0;
  };

  const filterAndSort = (items = [], { query = '', filter = 'all', sort = 'newest' } = {}) => {
    const q = String(query || '').trim().toLowerCase();
    const filtered = items.filter((item) => {
      if (filter === 'progress') {
        const pos = Number(item.playback?.positionSec || 0);
        if (!(pos > 0 && !item.playback?.completed)) return false;
      } else if (filter === 'vietsub') {
        if (item.hasSub !== true && !item.subCache) return false;
      } else if (filter === 'ocr') {
        if (!String(item.subCache?.source || '').includes('ocr')) return false;
      } else if (filter === 'local') {
        if (!item.localPath) return false;
      } else if (filter === 'imported') {
        if (item.origin !== 'local') return false;
      } else if (filter === 'nosub') {
        const verdict = item.langProbe?.verdict;
        const isSameLang = verdict === 'target_hardsub' || verdict === 'target_audio';
        if (item.hasSub === true || item.subCache || isSameLang) return false;
      }

      if (!q) return true;
      const title = String(item.title || '').toLowerCase();
      const vid = String(item.videoId || '').toLowerCase();
      const ch = String(item.channelFolder || '').toLowerCase();
      return title.includes(q) || vid.includes(q) || ch.includes(q);
    });

    if (sort === 'name') {
      filtered.sort((a, b) =>
        String(a.title || a.videoId || '').localeCompare(String(b.title || b.videoId || ''), 'vi', {
          sensitivity: 'base',
        }),
      );
    } else if (sort === 'size') {
      filtered.sort((a, b) => {
        const sa = Number.isFinite(Number(a.size)) ? Number(a.size) : -1;
        const sb = Number.isFinite(Number(b.size)) ? Number(b.size) : -1;
        if (sb !== sa) return sb - sa;
        return timeMs(b.modifiedAt) - timeMs(a.modifiedAt);
      });
    } else if (sort === 'duration') {
      filtered.sort((a, b) => (Number(b.durationSec) || -1) - (Number(a.durationSec) || -1));
    } else if (sort === 'recent_watched') {
      filtered.sort((a, b) => {
        const wa = timeMs(a.playback?.lastWatchedAt);
        const wb = timeMs(b.playback?.lastWatchedAt);
        if (wb !== wa) return wb - wa;
        return timeMs(b.modifiedAt) - timeMs(a.modifiedAt);
      });
    } else {
      filtered.sort((a, b) => {
        const dt = timeMs(b.modifiedAt) - timeMs(a.modifiedAt);
        if (dt !== 0) return dt;
        return String(a.videoId || '').localeCompare(String(b.videoId || ''));
      });
    }
    return filtered;
  };

  const paginate = (items = [], limit = 20) => {
    const safeLimit = Math.max(1, Number(limit) || 20);
    const total = items.length;
    const visible = items.slice(0, safeLimit);
    return {
      visible,
      total,
      shown: visible.length,
      remaining: Math.max(0, total - visible.length),
    };
  };

  const computeBadges = (item) => {
    const badges = [];
    if (item.localPath) {
      badges.push({ cls: 'local', label: 'Đã tải về máy' });
    }
    if (item.remotePath) {
      badges.push({ cls: 'drive', label: 'Trên Drive' });
    } else if (!item.localPath) {
      badges.push({ cls: 'local-only', label: 'Chỉ ở máy' });
    }
    if (item.hasSub === true) {
      badges.push({ cls: 'has-sub', label: 'Có sub' });
    } else if (item.hasSub === false) {
      badges.push({ cls: 'no-sub', label: 'Chưa có sub' });
    }
    // hasSub === null/undefined => intentionally neutral (no badge)
    if (item.isDraft) {
      badges.push({ cls: 'draft', label: 'Bản tạm' });
    }
    if (item.isOldVersion) {
      badges.push({ cls: 'old', label: 'Bản cũ' });
    }
    return badges;
  };

  const splitBadges = (badges = [], maxVisible = 3) => ({
    visible: badges.slice(0, maxVisible),
    overflow: badges.slice(maxVisible),
  });

  const classifySyncError = (errText) => {
    const raw = String(errText || '').trim();
    const s = raw.toLowerCase();
    if (
      s.includes('401')
      || s.includes('unauthorized')
      || s.includes('unauthenticated')
      || s.includes('invalid_grant')
      || s.includes('token') && s.includes('expired')
    ) {
      return {
        kind: 'auth',
        message: 'Phiên đăng nhập Google Drive đã hết hạn (401)',
        actionLabel: 'Đăng nhập lại',
        actionType: 'reauth',
      };
    }
    if (
      s.includes('rclone') && (s.includes('not found') || s.includes('not installed') || s.includes('missing') || s.includes('thiếu'))
    ) {
      return {
        kind: 'rclone',
        message: 'Thiếu công cụ rclone để đồng bộ Drive',
        actionLabel: 'Cài đặt rclone',
        actionType: 'install-rclone',
      };
    }
    if (
      s.includes('network')
      || s.includes('timeout')
      || s.includes('no such host')
      || s.includes('connection refused')
      || s.includes('connection reset')
      || s.includes('dial tcp')
      || s.includes('mất kết nối')
    ) {
      return {
        kind: 'network',
        message: 'Mất kết nối mạng, không thể quét Google Drive',
        actionLabel: '↻ Thử lại',
        actionType: 'retry',
      };
    }
    return {
      kind: 'other',
      message: raw ? `Đồng bộ thất bại: ${raw}` : 'Đồng bộ thất bại',
      actionLabel: '↻ Thử lại',
      actionType: 'retry',
    };
  };

  const syncStepText = (done = 0, total = 2) => {
    const d = Number(done) || 0;
    const t = Number(total) || 2;
    if (d <= 0) return `Đang quét video trên Drive… (0/${t})`;
    if (d === 1) return `Đang quét phụ đề… (1/${t})`;
    return `Đang hoàn tất đồng bộ… (${Math.min(d, t)}/${t})`;
  };

  const computeSyncDiff = (prevIds = [], nextIds = []) => {
    const prev = new Set(prevIds || []);
    const next = new Set(nextIds || []);
    let added = 0;
    let removed = 0;
    for (const id of next) {
      if (!prev.has(id)) added += 1;
    }
    for (const id of prev) {
      if (!next.has(id)) removed += 1;
    }
    const parts = [];
    if (added > 0) parts.push(`+${added} mới`);
    if (removed > 0) parts.push(`${removed} đã xoá trên Drive`);
    return {
      added,
      removed,
      text: parts.length ? parts.join(' · ') : 'Không có thay đổi',
    };
  };

  return {
    SORTS,
    sortLabel,
    formatDuration,
    extractChannelFolder,
    formatBytes,
    truncateMiddlePath,
    fallbackTitle,
    mergeLibraryItems,
    filterAndSort,
    paginate,
    computeBadges,
    splitBadges,
    classifySyncError,
    syncStepText,
    computeSyncDiff,
  };
})();

if (typeof module !== 'undefined') module.exports = CloudLibrary;
