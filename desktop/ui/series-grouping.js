const SeriesGrouping = (() => {
  const EPISODE_PATTERNS = [
    // S01E04, S1 E12
    /\bs(\d{1,2})\s*e(\d{1,4})\b/i,
    // Phần 2 - Tập 8, P3 Tập 104, Tập 104, Tap 12
    /(?:phần|phan|p)\s*(\d{1,2})?\s*[-–—:·]?\s*(?:tập|tap)\s*(\d{1,4})/i,
    /\b(?:tập|tap)\s*(\d{1,4})\b/i,
    // EP.05, Ep 12, Episode 4
    /\b(?:episode|ep)\.?\s*(\d{1,4})\b/i,
    // Phần 2, Part 2, Pt. 2, P1, Bài 3, Chương 4, Hồi 5, Kỳ 6
    /\b(?:phần|phan|part|pt|p|bài|bai|chương|chuong|hồi|hoi|kỳ|ky)\.?\s*(\d{1,4})\b/i,
    // 第104集, 第12话
    /第\s*(\d{1,4})\s*[集话話]/,
    // (1/5) or [2/6]
    /(?:\(|\[)(\d{1,3})\s*\/\s*\d{1,3}(?:\)|\])/,
    // [08] or #08
    /(?:\[|#)(\d{1,4})(?:\]|\b)/,
    // Trailing "- 01" or "| 02"
    /\s[-–—|]\s*(\d{1,3})\s*$/,
  ];

  const normalizeStem = (raw) =>
    String(raw || '')
      .replace(/\.[a-z0-9]{2,4}$/i, '')
      .replace(/\[[A-Za-z0-9_-]{6,20}\]\s*$/g, '')
      .replace(/\((?:4k|1080p|720p|bluray|hardsub|vietsub|raw)[^)]*\)/gi, '')
      .replace(/\s*[-–—:|]+\s*$/g, '')
      .replace(/\s+/g, ' ')
      .trim();

  const extractEpisodePattern = (title) => {
    const clean = normalizeStem(title);
    if (!clean) return null;

    for (let i = 0; i < EPISODE_PATTERNS.length; i += 1) {
      const re = EPISODE_PATTERNS[i];
      const match = clean.match(re);
      if (!match) continue;

      let seasonNumber = 1;
      let episodeNumber = 1;
      if (i === 0) {
        seasonNumber = Number(match[1]) || 1;
        episodeNumber = Number(match[2]) || 1;
      } else if (i === 1) {
        seasonNumber = match[1] ? Number(match[1]) || 1 : 1;
        episodeNumber = Number(match[2]) || 1;
      } else {
        episodeNumber = Number(match[1]) || 1;
      }

      const idx = match.index ?? 0;
      const before = normalizeStem(clean.slice(0, idx).replace(/\bFULL\s*$/i, ''));
      const stemSource = before.length >= 2 ? before : normalizeStem(clean.replace(match[0], ''));
      if (stemSource.length < 2) return null;

      return {
        baseStem: stemSource,
        signature: `stem:${stemSource.toLowerCase()}`,
        seasonNumber,
        episodeNumber,
      };
    }
    return null;
  };

  const suggestSeriesGroups = (items = [], existingSeries = {}, dismissed = []) => {
    const dismissedSet = new Set(Array.isArray(dismissed) ? dismissed : []);
    const assignedVideoIds = new Set();
    for (const ser of Object.values(existingSeries || {})) {
      if (!ser || ser.deleted) continue;
      for (const ep of ser.episodes || []) {
        if (ep?.videoId) assignedVideoIds.add(ep.videoId);
      }
    }

    const buckets = new Map();
    for (const item of Array.isArray(items) ? items : []) {
      if (!item || !item.videoId || assignedVideoIds.has(item.videoId)) continue;
      const parsed = extractEpisodePattern(item.title || '');
      if (!parsed) continue;
      if (dismissedSet.has(parsed.signature)) continue;

      const list = buckets.get(parsed.signature) || {
        signature: parsed.signature,
        title: parsed.baseStem,
        channelFolder: item.channelFolder || null,
        items: [],
      };
      list.items.push({
        videoId: item.videoId,
        title: item.title,
        episodeNumber: parsed.episodeNumber,
        seasonNumber: parsed.seasonNumber,
      });
      buckets.set(parsed.signature, list);
    }

    const suggestions = [];
    for (const bucket of buckets.values()) {
      if (bucket.items.length < 2) continue;
      bucket.items.sort((a, b) => a.seasonNumber - b.seasonNumber || a.episodeNumber - b.episodeNumber);
      suggestions.push(bucket);
    }
    suggestions.sort((a, b) => b.items.length - a.items.length);
    return suggestions;
  };

  const resolveChannelName = (item) => {
    if (!item) return 'Thư mục gốc';
    return item.channelFolder || (item.origin === 'local' ? 'Nhập từ máy tính' : 'Thư mục gốc');
  };

  const groupByChannel = (items = []) => {
    const map = new Map();
    for (const item of Array.isArray(items) ? items : []) {
      if (!item) continue;
      const name = resolveChannelName(item);
      const group = map.get(name) || { name, items: [], totalSize: 0 };
      group.items.push(item);
      if (Number.isFinite(Number(item.size))) {
        group.totalSize += Number(item.size);
      }
      map.set(name, group);
    }
    return Array.from(map.values()).sort((a, b) => b.items.length - a.items.length);
  };

  const playlistsForVideo = (playlists = [], videoId) => {
    if (!videoId) return [];
    const list = Array.isArray(playlists) ? playlists : Object.values(playlists || {});
    return list.filter(
      (pl) => pl && !pl.deleted && (pl.episodes || []).some((ep) => ep?.videoId === videoId),
    );
  };

  const playlistsForChannel = (playlists = [], channelName, itemById = new Map()) => {
    if (!channelName) return [];
    const list = Array.isArray(playlists) ? playlists : Object.values(playlists || {});
    const matched = [];
    for (const pl of list) {
      if (!pl || pl.deleted) continue;
      const eps = pl.episodes || [];
      const chanSet = new Set();
      let hasMemberInChannel = pl.channelFolder === channelName;
      for (const ep of eps) {
        const it = itemById instanceof Map ? itemById.get(ep.videoId) : itemById?.[ep.videoId];
        if (!it) continue;
        const ch = resolveChannelName(it);
        chanSet.add(ch);
        if (ch === channelName) hasMemberInChannel = true;
      }
      if (hasMemberInChannel) {
        matched.push({
          ...pl,
          isMultiChannel: chanSet.size > 1 || (!pl.channelFolder && chanSet.size > 0),
        });
      }
    }
    return matched;
  };

  const computePlaylistStats = (playlist, itemById = new Map()) => {
    const eps = Array.isArray(playlist?.episodes) ? playlist.episodes : [];
    let totalDurationSec = 0;
    let watchedCount = 0;
    const channels = new Set();
    for (const ep of eps) {
      const it = itemById instanceof Map ? itemById.get(ep.videoId) : itemById?.[ep.videoId];
      if (!it) continue;
      const dur = Number(it.durationSec || it.playback?.durationSec || 0);
      if (dur > 0) totalDurationSec += dur;
      if (it.playback?.completed) watchedCount += 1;
      channels.add(resolveChannelName(it));
    }
    const hasPinnedCover = Boolean(playlist?.coverVideoId && eps.some((e) => e.videoId === playlist.coverVideoId));
    const coverVideoId = hasPinnedCover
      ? playlist.coverVideoId
      : (eps[0]?.videoId || null);
    const coverVideoIds = hasPinnedCover
      ? [playlist.coverVideoId]
      : Array.from(new Set(eps.map((e) => e?.videoId).filter(Boolean))).slice(0, 4);
    const channelLabel = playlist?.channelFolder
      || (channels.size === 1 ? Array.from(channels)[0] : (channels.size > 1 ? 'Đa kênh' : 'Playlist'));
    return {
      videoCount: eps.length,
      totalDurationSec,
      watchedCount,
      coverVideoId,
      coverVideoIds,
      channelLabel,
    };
  };

  const suggestPlaylistTitle = (selectedItems = [], fallbackChannel = '') => {
    const items = Array.isArray(selectedItems) ? selectedItems.filter(Boolean) : [];
    if (!items.length) return fallbackChannel ? `${fallbackChannel} — Playlist` : 'Playlist mới';
    if (items.length === 1) {
      const parsed = extractEpisodePattern(items[0].title || '');
      return parsed?.baseStem || normalizeStem(items[0].title || '') || 'Playlist mới';
    }
    const stemCounts = new Map();
    for (const it of items) {
      const parsed = extractEpisodePattern(it.title || '');
      if (parsed?.baseStem) {
        const key = parsed.baseStem.toLowerCase();
        const cur = stemCounts.get(key) || { stem: parsed.baseStem, count: 0 };
        cur.count += 1;
        stemCounts.set(key, cur);
      }
    }
    let bestStem = null;
    for (const entry of stemCounts.values()) {
      if (entry.count >= 2 && (!bestStem || entry.count > bestStem.count)) {
        bestStem = entry;
      }
    }
    if (bestStem) return bestStem.stem;

    const cleanTitles = items.map((it) => normalizeStem(it.title || '')).filter(Boolean);
    if (cleanTitles.length >= 2) {
      let prefix = cleanTitles[0];
      for (let i = 1; i < cleanTitles.length; i += 1) {
        while (prefix && !cleanTitles[i].toLowerCase().startsWith(prefix.toLowerCase())) {
          prefix = prefix.slice(0, -1);
        }
      }
      prefix = prefix.replace(/[\s\-–—:|.,]+$/g, '').trim();
      if (prefix.length >= 6 && prefix.includes(' ')) {
        return prefix;
      }
    }
    return fallbackChannel ? `${fallbackChannel} — Playlist` : 'Playlist mới';
  };

  return {
    extractEpisodePattern,
    suggestSeriesGroups,
    groupByChannel,
    resolveChannelName,
    playlistsForVideo,
    playlistsForChannel,
    computePlaylistStats,
    suggestPlaylistTitle,
  };
})();

if (typeof module !== 'undefined') module.exports = SeriesGrouping;
