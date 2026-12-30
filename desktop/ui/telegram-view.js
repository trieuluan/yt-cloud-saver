// Telegram trial: login, topic/video list, and what the shared player shows for
// a Telegram source. Everything from Telegram goes through `esc`.
const TelegramView = (() => {
  const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (m) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[m]));

  const MESSAGES = {
    telegram_bad_code: 'Mã không đúng hoặc đã hết hạn. Kiểm tra lại mã trong ứng dụng Telegram.',
    telegram_bad_password: 'Mật khẩu hai lớp không đúng.',
    telegram_bad_api_id: 'api_id phải là số.',
    telegram_restart_login: 'Không tiếp tục được lần đăng nhập này. Gửi lại mã để làm lại từ đầu.',
    telegram_session: 'Phiên đăng nhập không còn hiệu lực. Đăng nhập lại để xem tiếp.',
    telegram_network: 'Không kết nối được Telegram. Kiểm tra mạng rồi bấm Thử lại.',
    telegram_file_gone: 'Video không còn trong nhóm, hoặc bạn không còn quyền xem.',
    telegram_empty_file: 'File này rỗng.',
    telegram_internal: 'Telegram trả lỗi không xử lý được. Thử lại sau.',
  };
  const message = (code) => MESSAGES[code] || `Có lỗi (${code}).`;

  /** Fixed words only: a raw error may carry what should not be on screen. */
  const pickMessage = (code, waitSecs) => {
    if (code === 'telegram_flood') return `Telegram yêu cầu chờ${waitSecs ? ` ${clock(waitSecs)}` : ''}. Chọn lại video sau.`;
    if (code.startsWith('keychain_')) return 'Không mở được keychain.';
    if (code === 'telegram_network') return 'Không kết nối được Telegram. Kiểm tra mạng rồi chọn lại video.';
    return MESSAGES[code] || 'Chưa mở được video. Thử lại sau.';
  };

  const clock = (secs) => {
    const s = Math.max(0, Math.round(secs || 0));
    const h = Math.floor(s / 3600);
    const mm = String(Math.floor((s % 3600) / 60)).padStart(2, '0');
    const ss = String(s % 60).padStart(2, '0');
    return h ? `${h}:${mm}:${ss}` : `${mm}:${ss}`;
  };
  const size = (bytes) => {
    const gb = bytes / 1073741824;
    return gb >= 1 ? `${gb.toFixed(2).replace('.', ',')} GB` : `${Math.max(1, Math.round(bytes / 1048576))} MB`;
  };
  const day = (unix) => (unix ? new Date(unix * 1000).toLocaleDateString('vi-VN', { day: '2-digit', month: '2-digit', year: 'numeric' }) : '—');
  const time = (unix) => new Date(unix * 1000).toLocaleTimeString('vi-VN', { hour: '2-digit', minute: '2-digit' });
  const dayTime = (unix) => `${day(unix)} ${time(unix)}`;
  const secsText = (ms) => (ms == null ? '—' : `${(ms / 1000).toFixed(1).replace('.', ',')} s`);
  const mayNotPlay = (kind) => !['MP4', 'MOV', 'WEBM'].includes(kind);

  // --- search: no case, no accents, đ = d; Chinese matches as a substring ----
  const fold = (c) => c.normalize('NFD').replace(/\p{M}/gu, '').replace(/[đĐ]/g, 'd').toLowerCase();
  const norm = (s) => [...String(s ?? '').normalize('NFC')].map(fold).join('');
  const matches = (text, q) => norm(text).includes(norm(q));
  function highlight(text, q) {
    const needle = norm(q);
    const chars = [...String(text ?? '').normalize('NFC')];
    let flat = '';
    const map = [];
    chars.forEach((c, i) => { for (const f of fold(c)) { flat += f; map.push(...Array(f.length).fill(i)); } });
    const at = needle ? flat.indexOf(needle) : -1;
    if (at < 0) return esc(text);
    const a = map[at];
    const b = map[at + needle.length - 1] + 1;
    return `${esc(chars.slice(0, a).join(''))}<mark>${esc(chars.slice(a, b).join(''))}</mark>${esc(chars.slice(b).join(''))}`;
  }

  // --- titles and seasons ---------------------------------------------------
  const HAN = '一二三四五六七八九';
  const hanNumber = (s) => {
    if (/^\d+$/.test(s)) return Number(s);
    const m = /^([一二三四五六七八九])?(十)?([一二三四五六七八九])?$/.exec(s);
    if (!m || (!m[2] && m[1] && m[3])) return 0;
    const unit = (c) => (c ? HAN.indexOf(c) + 1 : 0);
    return m[2] ? (unit(m[1]) || 1) * 10 + unit(m[3]) : unit(m[1] || m[3]);
  };
  /** Only when the caption says so outright, and says one thing. 0 otherwise. */
  function seasonOf(caption) {
    const text = String(caption || '').normalize('NFC');
    const found = new Set();
    // "mua" without the accent means "buy", so it never counts.
    const latin = /(?<![\p{L}\p{N}])(?:mùa|season)[ \t:#]{0,3}(\d{1,3})(?![\p{L}\p{N}]|[.,]\d)(\s*[-–~+&]\s*\d)?/giu;
    for (const m of text.matchAll(latin)) found.add(m[2] ? 0 : Number(m[1]));
    const shortS = /(?<![\p{L}\p{N}])s0?(\d{1,3})(?![\p{L}\p{N}]|[.,]\d)(\s*[-–~+&]\s*s?\d)?/giu;
    for (const m of text.matchAll(shortS)) found.add(m[2] ? 0 : Number(m[1]));
    for (const m of text.matchAll(/第\s*(\d{1,3}|[一二三四五六七八九十]{1,3})\s*季/g)) found.add(hanNumber(m[1]));
    return found.size === 1 ? [...found][0] : 0;
  }

  /** "name.3.mp4" → stem and 3. */
  const fileNumber = (name) => /^(.+)\.(\d{1,2})\.[a-z0-9]{2,4}$/i.exec(name || '');
  const hasTmeLink = (text) => /(?:https?:\/\/)?(?:t\.me|telegram\.me)\/(?:c\/\d+\/(?:\d+\/)?\d+|[a-z0-9_]{5,}\/\d+)/i.test(String(text || ''));
  const thumbKey = (v, fallbackChatId) => `${v.sourceChatId ?? fallbackChatId ?? 0}:${v.messageId}`;

  /** Deduplicates videos by `(sourceChatId, messageId)` and string `documentId`. */
  function mergeVideoLists(existing, incoming, fallbackChatId) {
    const out = [];
    const seenMsgs = new Set();
    const seenDocs = new Set();
    for (const v of [...existing, ...incoming]) {
      const mKey = thumbKey(v, fallbackChatId);
      const dKey = v.documentId ? String(v.documentId) : '';
      if (seenMsgs.has(mKey)) continue;
      if (dKey && seenDocs.has(dKey)) continue;
      seenMsgs.add(mKey);
      if (dKey) seenDocs.add(dKey);
      out.push(v);
    }
    return out;
  }

  /** Bounded in-memory LRU thumbnail cache (no disk writes). */
  function createThumbCache(maxEntries = 64, maxBytes = 8 * 1024 * 1024) {
    const map = new Map();
    let used = 0;
    const sizeOf = (v) => (typeof v === 'string' ? v.length : 0);
    return {
      get(k) {
        if (!map.has(k)) return undefined;
        const val = map.get(k);
        map.delete(k);
        map.set(k, val);
        return val;
      },
      has: (k) => map.has(k),
      set(k, val) {
        const len = sizeOf(val);
        if (len > maxBytes) return;
        if (map.has(k)) { used -= sizeOf(map.get(k)); map.delete(k); }
        while ((map.size >= maxEntries || used + len > maxBytes) && map.size > 0) {
          const oldest = map.keys().next().value;
          used -= sizeOf(map.get(oldest));
          map.delete(oldest);
        }
        used += len;
        map.set(k, val);
      },
      clear() { map.clear(); used = 0; },
      get size() { return map.size; },
      get bytes() { return used; },
    };
  }

  /**
   * What each loaded video is called. `complete`: nothing older is left to load.
   * Returns newest first as given, except same-caption videos sit together in
   * part order.
   */
  function describe(videos, complete) {
    const uniq = mergeVideoLists([], videos, 0);
    const albums = new Map();
    uniq.forEach((v) => {
      const cap = v.linkCaption || v.caption;
      if (v.groupedId && cap) (albums.get(v.groupedId) || albums.set(v.groupedId, new Set()).get(v.groupedId)).add(cap);
    });
    const rows = uniq.map((v) => {
      const set = v.groupedId ? albums.get(v.groupedId) : null;
      const ownCap = v.linkCaption || v.caption;
      const caption = ownCap || (set?.size === 1 ? [...set][0] : '');
      return {
        video: v,
        caption,
        season: seasonOf(caption),
        part: 0,
        album: set?.size === 1 && uniq.some((o) => o !== v && o.groupedId === v.groupedId),
      };
    });
    const same = new Map();
    rows.forEach((r) => { if (r.caption) (same.get(r.caption) || same.set(r.caption, []).get(r.caption)).push(r); });
    const oldest = Math.min(...uniq.map((v) => v.messageId));
    same.forEach((group) => {
      if (group.length < 2) return;
      const nums = group.map((r) => fileNumber(r.video.fileName));
      if (nums.every((n) => n && n[1] === nums[0][1]) && new Set(nums.map((n) => Number(n[2]))).size === group.length) {
        group.forEach((r, i) => { r.part = Number(nums[i][2]); });
        return;
      }
      if (!complete && group.some((r) => r.video.messageId === oldest)) return;
      [...group].sort((a, b) => a.video.messageId - b.video.messageId).forEach((r, i) => { r.part = i + 1; });
    });
    rows.forEach((r) => {
      const base = r.caption || r.video.fileName || `Video ${r.video.messageId}`;
      const [first, ...rest] = base.split('\n');
      const part = r.part ? `Phần ${r.part}` : '';
      r.title = !part ? base : first.length > 60 ? `${part} · ${base}` : [`${first} · ${part}`, ...rest].join('\n');
      r.file = r.caption ? r.video.fileName || '' : '';
    });
    const seen = new Set();
    return rows.flatMap((r) => {
      if (!r.part) return [r];
      if (seen.has(r.caption)) return [];
      seen.add(r.caption);
      return [...same.get(r.caption)].sort((a, b) => a.part - b.part);
    });
  }

  /** The oldest loaded video is in an album whose caption has not arrived. */
  function albumCut(videos) {
    const last = videos[videos.length - 1];
    return Boolean(last?.groupedId) && !videos.some((v) => v.groupedId === last.groupedId && v.caption);
  }

  const CHECK = '<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="m3 8.4 3.2 3.2L13 4.8"/></svg>';
  const PLAY = '<svg viewBox="0 0 16 16" fill="currentColor" aria-hidden="true"><path d="M5 3.3 12.4 8 5 12.7V3.3Z"/></svg>';
  const PLANE = '<svg viewBox="0 0 20 20" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M17.2 3.4 2.9 8.9c-.7.3-.7 1.2 0 1.4l3.5 1.1 1.4 4.1c.2.6 1 .7 1.4.2l1.9-2.2 3.6 2.6c.5.4 1.2.1 1.3-.5l2-10.9c.1-.7-.6-1.2-1.2-.9Z"/></svg>';

  // Which topics have video, kept across reloads: ids, status and last-message time only.
  const MEMORY = 'ytcs_telegram_topics';
  const readMemory = () => {
    try {
      const all = JSON.parse(localStorage.getItem(MEMORY));
      return all && typeof all === 'object' && !Array.isArray(all) ? all : {};
    } catch { return {}; }
  };
  const forget = () => { try { localStorage.removeItem(MEMORY); } catch {} };

  function createController({ container, invoke, openPlayer, timers = globalThis }) {
    const fresh = () => ({
      view: 'loading', error: null, wait: 0, hasKeys: false, connected: false, phone: '', notice: false,
      chats: [], chatId: null, topics: null, topicId: null, videos: [], next: null, urlNext: null, loaded: false,
      hasUnresolvedLinks: false, linkError: null, focusVideoKey: null,
      tab: 'videos', messages: [], msgNext: null, msgLoaded: false, msgTotal: 0, msgBusy: false,
      parts: [], marks: new Set(), part: null, keptScroll: null,
      busy: false, listError: null, logout: false,
      moreChats: false, seen: 0, pick: null, olderBusy: false, olderError: null,
      topicQ: '', topicCur: 0, filter: 'all', status: {}, hasLinked: {}, scan: null, scanned: false,
    });
    let st = fresh();
    let seq = 0; // bumps on reset and on every new chat/topic: stale answers are dropped
    let ticker = null;
    let retry = null;
    let chatGen = 0; // bumps when the chat list is replaced
    let scanGen = 0; // bumps to stop a scan; its late answers are dropped
    let thumbGen = 0;
    // Parts opened this run, by "chat:message". Memory only, never written out.
    const opened = new Map();
    let thumbCache = createThumbCache();
    let thumbQueue = [];
    let thumbRunning = false;
    let thumbObserver = null;
    let composing = false;
    let renderLater = false;

    const clearThumbs = () => {
      thumbGen += 1;
      thumbQueue = [];
      thumbRunning = false;
      thumbCache.clear();
      if (thumbObserver) { thumbObserver.disconnect(); thumbObserver = null; }
    };
    const stopScan = () => { scanGen += 1; st.scan = null; };
    const signedOut = (code) => {
      forget(); // the backend sends telegram_session only once Telegram confirms it
      scanGen += 1;
      chatGen += 1;
      clearThumbs();
      opened.clear();
      Object.assign(st, { part: null, view: 'phone', connected: false, error: code, logout: false, scan: null, pick: null, olderBusy: false });
    };

    const stopCountdown = () => {
      if (ticker) timers.clearInterval(ticker);
      ticker = null;
    };

    // Only the numbers change each second: a full re-render would wipe inputs.
    const startCountdown = async () => {
      const epoch = seq;
      const w = await invoke('telegram_wait').catch(() => null);
      if (epoch !== seq) return;
      st.wait = w?.waitSecs || 0;
      render();
      stopCountdown();
      if (!st.wait) return;
      ticker = timers.setInterval(() => {
        st.wait -= 1;
        if (st.wait > 0) {
          container.querySelectorAll?.('[data-countdown]').forEach((n) => { n.textContent = clock(st.wait); });
          return;
        }
        stopCountdown();
        st.wait = 0;
        const again = retry;
        retry = null;
        render();
        if (again) again();
      }, 1000);
    };

    // Returns [ok, value]. Handles the errors every screen shares.
    const call = async (cmd, args) => {
      const epoch = seq;
      try {
        const value = await invoke(cmd, args);
        return epoch === seq ? [true, value] : [false, null, 'stale'];
      } catch (e) {
        const code = String(e?.message || e);
        if (epoch !== seq) return [false, null, 'stale'];
        if (code.startsWith('keychain_')) {
          st.view = 'keychain';
          st.error = code;
        } else if (code === 'telegram_session') {
          signedOut(code);
        }
        return [false, null, code];
      }
    };

    const fail = async (code, again) => {
      if (code === 'stale') return;
      if (code === 'telegram_flood') {
        retry = again;
        await startCountdown();
        return;
      }
      if (st.view === 'list') st.listError = { code, again };
      else if (st.view !== 'keychain') st.error = code;
      render();
    };

    // One request at a time per screen; the busy flag disables the buttons.
    const busy = async (fn) => {
      if (st.busy) return;
      st.busy = true;
      st.error = null;
      st.listError = null;
      render();
      const epoch = seq;
      try {
        await fn();
      } finally {
        if (epoch === seq) {
          st.busy = false;
          render();
        }
      }
    };

    const addChats = (page, older) => {
      const known = new Set(older ? st.chats.map((c) => c.id) : []);
      st.chats = (older ? st.chats : []).concat(page.chats.filter((c) => !known.has(c.id)));
      st.moreChats = page.more;
      st.seen = (older ? st.seen : 0) + 200;
    };

    const loadChats = async () => {
      st.view = 'list';
      chatGen += 1;
      stopScan();
      opened.clear();
      Object.assign(st, { part: null, pick: null, olderBusy: false, olderError: null });
      const [ok, page, code] = await call('telegram_chats');
      if (!ok) return fail(code, () => busy(loadChats));
      addChats(page, false);
      if (st.chats.length && !st.chats.some((c) => c.id === st.chatId)) st.chatId = st.chats[0].id;
      if (st.chatId != null && st.chats.length) await loadTopics();
    };

    const clearTopicView = () => {
      thumbGen += 1;
      thumbQueue = [];
      thumbRunning = false;
      if (thumbObserver) { thumbObserver.disconnect(); thumbObserver = null; }
      Object.assign(st, {
        topicId: null, videos: [], next: null, urlNext: null, loaded: false,
        hasUnresolvedLinks: false, linkError: null, focusVideoKey: null,
        tab: 'videos', messages: [], msgNext: null, msgLoaded: false, msgTotal: 0, msgBusy: false,
        parts: [], marks: new Set(), part: null, keptScroll: null,
      });
    };

    const saveStatus = () => {
      if (st.view !== 'list' || !st.topics) return;
      const all = readMemory();
      // ponytail: telegram_topics stops at 2000, so a list that long may be cut: drop nothing then.
      const kept = st.topics.length < 2000 ? {} : { ...all[st.chatId] };
      st.topics.forEach((t) => {
        let s = st.status[t.id] || (t.preview?.video ? 'has' : null);
        if (s === 'has' && st.hasLinked[t.id]) s = 'link';
        if (s) kept[t.id] = [s, t.date ?? null];
        else delete kept[t.id];
      });
      all[st.chatId] = kept;
      try { localStorage.setItem(MEMORY, JSON.stringify(all)); } catch {}
    };

    /** "has" stays; the other answers only while the topic's newest message is the same. */
    const recallStatus = () => {
      const kept = readMemory()[st.chatId];
      st.topics.forEach((t) => {
        const [s, date] = Array.isArray(kept?.[t.id]) ? kept[t.id] : [];
        if (s === 'has' || s === 'link') st.status[t.id] = 'has';
        else if ((s === 'none' || s === 'link_unknown') && date != null && date === t.date) st.status[t.id] = s;
        if (s === 'link') st.hasLinked[t.id] = true;
      });
    };

    const loadTopics = async () => {
      stopScan();
      clearThumbs();
      clearTopicView();
      Object.assign(st, { topics: null, topicQ: '', topicCur: 0, filter: 'all', status: {}, hasLinked: {}, scanned: false });
      render();
      const chatId = st.chatId;
      const [ok, topics, code] = await call('telegram_topics', { chatId });
      if (!ok) return fail(code, () => busy(loadTopics));
      if (chatId !== st.chatId) return;
      st.topics = topics;
      recallStatus();
      saveStatus();
    };

    // `topicId` 0 is the single "all messages" entry of a chat without topics.
    const loadVideos = async (more) => {
      const { chatId, topicId } = st;
      let offsetId = more ? st.next : null;
      let urlCursor = more ? st.urlNext : null;
      let skipVideos = more && st.next == null;
      let skipUrls = more && st.urlNext == null;
      if (!more) {
        st.hasUnresolvedLinks = false;
        st.linkError = null;
      }
      for (let round = 0; round < 2; round += 1) {
        const args = { chatId, topMsgId: topicId || null, offsetId };
        if (urlCursor != null) args.urlCursor = urlCursor;
        if (skipVideos) args.skipVideos = true;
        if (skipUrls) args.skipUrls = true;
        const [ok, batch, code] = await call('telegram_videos', args);
        if (!ok) return fail(code, () => busy(() => loadVideos(more)));
        if (chatId !== st.chatId || topicId !== st.topicId) return;
        const keep = more || round ? st.videos : [];
        st.videos = mergeVideoLists(keep, batch.videos || [], chatId);
        addParts(batch.parts || []);
        addMarks(batch.marks || []);
        st.next = batch.nextOffset ?? null;
        st.urlNext = batch.urlNextOffset ?? null;
        // Never erase an earlier page's unresolved state just because a later page succeeded.
        st.hasUnresolvedLinks = st.hasUnresolvedLinks || Boolean(batch.hasUnresolvedLinks);
        st.linkError = batch.linkError || null;
        st.loaded = true;
        if (st.videos.some((v) => v.sourceType === 'linked')) st.hasLinked[topicId] = true;
        if (st.videos.length || st.parts.some((p) => groupVideos(p.key).length)) st.status[topicId] = 'has';
        else if (st.parts.length) st.status[topicId] = 'link_unknown';
        else if (
          st.next == null
          && st.urlNext == null
          && !st.hasUnresolvedLinks
          && !st.linkError
          && st.status[topicId] !== 'link_unknown'
          && !hasTmeLink(st.topics?.find((t) => t.id === topicId)?.preview?.text)
        ) {
          st.status[topicId] = 'none';
        } else if (st.next == null && st.urlNext == null && !st.hasUnresolvedLinks && !st.linkError && st.status[topicId] === 'has') {
          delete st.status[topicId]; // remembered video is gone, but a preview link blocks "none"
        }
        saveStatus();
        offsetId = st.next;
        urlCursor = st.urlNext;
        skipVideos = st.next == null;
        skipUrls = st.urlNext == null;
        if (offsetId == null || !albumCut(st.videos)) return;
      }
    };

    const loadMessages = async (more) => {
      const { chatId, topicId } = st;
      if (st.msgBusy) return;
      const offsetId = more ? st.msgNext : null;
      st.msgBusy = true;
      render();
      const [ok, batch, code] = await call('telegram_messages', { chatId, topMsgId: topicId || null, offsetId });
      if (chatId !== st.chatId || topicId !== st.topicId) return;
      st.msgBusy = false;
      if (!ok) return fail(code, () => loadMessages(more));
      const keep = more ? st.messages : [];
      const seen = new Set(keep.map((m) => m.messageId));
      const incoming = (batch.messages || []).filter((m) => !seen.has(m.messageId));
      // Merge any resolved linked videos from chat directly into st.videos.
      const linkedFromChat = [];
      incoming.forEach((m) => {
        addMarks((m.links || []).map((l) => l.target).filter(Boolean));
        addParts((m.links || []).filter((l) => l.part).map((l) => ({ ...l.part, url: l.url, label: l.label, start: l.start, originId: m.messageId })));
        (m.links || []).forEach((l) => {
          if (l.status === 'ok' && l.videos?.length) linkedFromChat.push(...l.videos);
          else if (l.status === 'unchecked') st.hasUnresolvedLinks = true;
        });
      });
      if (linkedFromChat.length) {
        st.videos = mergeVideoLists(st.videos, linkedFromChat, chatId);
        st.status[topicId] = 'has';
        st.hasLinked[topicId] = true;
        saveStatus();
      }
      // Measured now, not when asked: the reader may have scrolled or opened a part since.
      const pane = more && !st.part && st.tab === 'messages' ? container.querySelector?.('[data-videos]') : null;
      const prevBottom = pane ? pane.scrollHeight - pane.scrollTop : null;
      // Older messages go on top, so a part's way back is counted from the bottom.
      if (more && st.part?.from.tab === 'messages') st.part.from.prepended = true;
      st.messages = more ? incoming.reverse().concat(keep) : incoming.reverse();
      st.msgNext = batch.nextOffset;
      st.msgTotal = batch.total || st.messages.length;
      st.msgLoaded = true;
      render();
      if (prevBottom != null) {
        const nextPane = container.querySelector?.('[data-videos]');
        if (nextPane) nextPane.scrollTop = Math.max(0, nextPane.scrollHeight - prevBottom);
      }
    };

    // --- parts: a link to a text message, and the videos under it --------------

    const partKey = (p) => `${p.chatId}:${p.messageId}`;
    /** The first mention wins; the list reads in the order of the messages. */
    const addParts = (found) => {
      const known = new Set(st.parts.map((p) => p.key));
      found.forEach((p) => {
        const key = partKey(p);
        if (known.has(key)) return;
        known.add(key);
        st.parts.push({ ...p, key, label: p.label || p.title });
      });
      st.parts.sort((a, b) => a.originId - b.originId || a.start - b.start);
    };
    /** Where each listed link points, kept before any video is deduplicated. */
    const addMarks = (found) => found.forEach((t) => st.marks.add(`${t.chatId}:${t.messageId}`));
    /** What a part owns: its first segment, never what was read past the stop. */
    const groupVideos = (key) => opened.get(key)?.segments[0]?.videos || [];
    /** Opened groups and the rest of the topic, no video twice. */
    const tabVideos = () => {
      const seen = new Set();
      const fresh = (v) => !seen.has(thumbKey(v, st.chatId)) && seen.add(thumbKey(v, st.chatId));
      const groups = new Map(st.parts.map((p) => [p.key, groupVideos(p.key).filter(fresh)]));
      const rest = st.videos.filter(fresh);
      return { groups, rest, count: seen.size };
    };

    const loadPart = async (entry) => {
      if (entry.busy) return;
      if (st.wait) {
        entry.wait = true;
        retry = () => (st.part?.key === entry.key ? loadPart(entry) : undefined);
        render();
        return;
      }
      Object.assign(entry, { busy: true, wait: false, error: null });
      render();
      const last = entry.segments[entry.segments.length - 1];
      // Targets of the other links in the same list are where a part ends.
      const stops = [...new Set([...st.marks, ...st.parts.map((p) => p.key)])]
        .map((key) => key.split(':').map(Number))
        .filter(([chat, id]) => chat === entry.chatId && id !== entry.anchorId)
        .map(([, id]) => id);
      const args = { chatId: entry.chatId, messageId: entry.anchorId, after: last?.next?.after ?? null, hadVideo: last?.next?.hadVideo ?? false, skip: last?.next?.skip ?? null, stops };
      try {
        const page = await invoke('telegram_part', args);
        if (opened.get(entry.key) !== entry) return; // reloaded or signed out meanwhile
        entry.busy = false;
        if (last && !entry.segments.includes(last)) return render(); // collapsed meanwhile
        entry.anchor = page.anchor;
        const have = new Set(entry.segments.flatMap((s) => s.videos).map((v) => v.messageId));
        const videos = page.videos.filter((v) => !have.has(v.messageId)).map((v) => ({ ...v, sourceUrl: entry.url }));
        const end = { reason: page.reason, stop: page.stop, next: page.next };
        // After the read limit it is still the same stretch; after a real stop it is not.
        if (last?.reason === 'limit') Object.assign(last, end, { videos: last.videos.concat(videos) });
        else entry.segments.push({ head: last ? { ...last.stop, reason: last.reason } : null, videos, ...end });
        if (entry.listChat === st.chatId && entry.topicId === st.topicId && groupVideos(entry.key).length) {
          st.status[entry.topicId] = 'has';
          st.hasLinked[entry.topicId] = true;
          saveStatus();
        }
        render();
      } catch (e) {
        if (opened.get(entry.key) !== entry) return;
        entry.busy = false;
        const code = String(e?.message || e);
        if (code === 'telegram_session') signedOut(code);
        else if (code.startsWith('keychain_')) Object.assign(st, { view: 'keychain', error: code });
        else if (code === 'telegram_flood') {
          entry.wait = true;
          retry = () => (st.part?.key === entry.key ? loadPart(entry) : undefined);
          await startCountdown();
          return;
        } else entry.error = code;
        render();
      }
    };

    const statusOf = (t) => {
      if (st.status[t.id]) return st.status[t.id];
      if (t.preview?.video) return 'has';
      if (hasTmeLink(t.preview?.text)) return 'link_unknown';
      return 'unknown';
    };
    const matchesFilter = (t) => {
      const s = statusOf(t);
      if (st.filter === 'all') return true;
      if (st.filter === 'unknown') return s === 'unknown' || s === 'link_unknown';
      return s === st.filter;
    };
    const shownTopics = () => (st.topics || []).filter((t) => matchesFilter(t) && (!st.topicQ || matches(t.title, st.topicQ)));
    const shownChats = () => st.chats.filter((c) => !st.pick?.q || matches(c.name, st.pick.q));

    // --- which topics have video: searches over the whole group (0 video, 1 file, 2 url) ---

    const sleep = (ms) => new Promise((done) => timers.setTimeout(done, ms));

    /** One call. False when the scan was stopped or failed. */
    const scanStep = async (scan, filter, gen) => {
      try {
        const before = scan.next[filter];
        const page = await invoke('telegram_scan', { chatId: scan.chatId, filter, offsetId: before });
        if (gen !== scanGen) return false;
        if (!page) { scan.next[filter] = null; return true; }
        if (page.next != null && before && page.next >= before) throw 'telegram_internal';
        const known = new Set(st.topics.map((t) => t.id));
        (page.topics || []).forEach((id) => {
          if (known.has(id)) st.status[id] = 'has';
          else scan.unknown += 1;
        });
        (page.linkTopics || []).forEach((id) => {
          if (known.has(id) && statusOf({ id }) === 'unknown') st.status[id] = 'link_unknown';
        });
        scan.unknown += page.unknown;
        if (!before) scan.totals[filter] = page.total;
        scan.next[filter] = page.next;
        scan.calls += 1;
        saveStatus();
        return true;
      } catch (e) {
        if (gen !== scanGen) return false;
        const code = String(e?.message || e);
        if (code === 'telegram_session') signedOut(code);
        else if (code.startsWith('keychain_')) Object.assign(st, { view: 'keychain', error: code, scan: null });
        else Object.assign(scan, { phase: 'paused', code });
        render();
        if (code === 'telegram_flood') await startCountdown();
        return false;
      }
    };

    const finishScan = (scan) => {
      if (!scan.unknown) st.topics.forEach((t) => { if (statusOf(t) === 'unknown') st.status[t.id] = 'none'; });
      scan.phase = 'done';
      st.scanned = true;
      saveStatus();
      render();
    };

    const countScan = async () => {
      const gen = ++scanGen;
      const scan = { phase: 'counting', chatId: st.chatId, next: [0, 0, 0], totals: [0, 0, 0], calls: 0, need: 0, unknown: 0, code: null };
      st.scan = scan;
      render();
      for (const filter of [0, 1, 2]) {
        if (filter) await sleep(1000);
        if (gen !== scanGen || !(await scanStep(scan, filter, gen))) return;
      }
      const left = [0, 1, 2].reduce((n, f) => n + (scan.next[f] == null ? 0 : Math.max(1, Math.ceil(scan.totals[f] / 100))), 0);
      scan.need = scan.calls + left;
      if (!left) return finishScan(scan);
      scan.phase = 'confirm';
      render();
    };

    const runScan = async () => {
      const scan = st.scan;
      if (!scan || st.wait || !['confirm', 'paused'].includes(scan.phase)) return;
      if (scan.need === 0) return countScan();
      const gen = ++scanGen;
      Object.assign(scan, { phase: 'running', code: null });
      render();
      for (const filter of [0, 1, 2]) {
        while (scan.next[filter] != null) {
          await sleep(1000);
          if (gen !== scanGen || !(await scanStep(scan, filter, gen))) return;
          scan.need = Math.max(scan.need, scan.calls);
          render();
        }
      }
      finishScan(scan);
    };

    const connect = async (args = {}) => {
      const [ok, authorized, code] = await call('telegram_connect', args);
      if (!ok) return { ok, code };
      if (!authorized) forget(); // no session, or Telegram just refused the stored one
      st.connected = true;
      st.hasKeys = true;
      return { ok, authorized };
    };

    const afterLogin = async () => {
      st.notice = false;
      await loadChats();
    };

    const open = async () => {
      if (st.view === 'list' && st.connected) {
        render();
        const pane = container.querySelector?.('[data-videos]');
        if (pane && st.keptScroll != null) pane.scrollTop = st.keptScroll; // hidden panes forget it
        st.keptScroll = null;
        return undefined;
      }
      st.view = 'loading';
      await busy(async () => {
        const [ok, status, code] = await call('telegram_status');
        if (!ok) return fail(code);
        st.hasKeys = status.hasKeys;
        if (!status.hasKeys) { st.view = 'keys'; return; }
        st.view = 'phone';
        if (!status.hasSession) {
          if (status.enabled !== false) forget(); // switched off reports no session either
          return;
        }
        const res = await connect();
        if (!res.ok) {
          retry = () => open();
          return fail(res.code, retry);
        }
        if (res.authorized) await afterLogin();
      });
    };

    const actions = {
      keys: ({ apiId, apiHash }) => busy(async () => {
        if (!apiId?.trim() || !apiHash?.trim()) return;
        const res = await connect({ apiId: apiId.trim(), apiHash: apiHash.trim() });
        if (!res.ok) return fail(res.code);
        if (res.authorized) return afterLogin();
        st.view = 'phone';
      }),
      phone: ({ dial, number }) => busy(async () => {
        const phone = `${dial || ''}${number || ''}`.replace(/[^\d+]/g, '');
        if (phone.replace(/\D/g, '').length < 7) return;
        st.phone = phone;
        const res = await connect();
        if (!res.ok) return fail(res.code);
        if (res.authorized) return afterLogin();
        const [ok, , code] = await call('telegram_request_code', { phone });
        if (!ok) return fail(code);
        st.view = 'code';
      }),
      resend: () => actions.phone({ number: st.phone }),
      code: ({ code: value }) => busy(async () => {
        const digits = String(value || '').replace(/\D/g, '');
        if (!digits) return;
        const [ok, step, code] = await call('telegram_submit_code', { code: digits });
        if (!ok) {
          if (code === 'telegram_restart_login') st.view = 'phone';
          return fail(code);
        }
        if (step === 'password') { st.view = 'password'; return; }
        await afterLogin();
      }),
      password: ({ password }) => busy(async () => {
        if (!password) return;
        const [ok, , code] = await call('telegram_submit_password', { password });
        if (!ok) {
          if (code === 'telegram_restart_login') st.view = 'phone';
          return fail(code);
        }
        await afterLogin();
      }),
      back: () => { st.view = st.view === 'phone' ? 'keys' : 'phone'; st.error = null; render(); },
      recheck: () => { st.view = 'loading'; return open(); },
      retry: () => {
        const again = st.listError?.again || retry;
        st.listError = null;
        return again ? again() : actions.reload();
      },
      reload: () => busy(loadChats),
      chat: ({ id }) => {
        seq += 1;
        st.busy = false;
        st.chatId = Number(id);
        st.pick = null;
        stopScan();
        return busy(loadTopics);
      },
      pick: () => {
        if (st.pick) return actions.closePick();
        composing = false;
        st.pick = { q: '', cur: Math.max(0, st.chats.findIndex((c) => c.id === st.chatId)) };
        render();
        focus('gq');
      },
      closePick: () => {
        composing = false;
        st.pick = null;
        render();
        focus('pick');
      },
      choose: ({ id }) => {
        composing = false;
        const same = Number(id) === st.chatId;
        const done = same ? actions.closePick() : actions.chat({ id });
        focus('pick');
        return done;
      },
      groupQuery: ({ value }) => {
        if (!st.pick) return;
        st.pick = { q: value, cur: 0 };
        paintPick();
      },
      clearGroup: () => { composing = false; actions.groupQuery({ value: '' }); setInput('gq', ''); focus('gq'); },
      older: async () => {
        if (st.olderBusy || st.wait) return;
        const gen = chatGen;
        Object.assign(st, { olderBusy: true, olderError: null });
        render();
        try {
          const page = await invoke('telegram_chats', { older: true });
          if (gen !== chatGen) return;
          addChats(page, true);
        } catch (e) {
          if (gen !== chatGen) return;
          const code = String(e?.message || e);
          if (code === 'telegram_session') signedOut(code);
          else st.olderError = code;
          if (code === 'telegram_flood') await startCountdown();
        }
        st.olderBusy = false;
        render();
      },
      topicQuery: ({ value }) => {
        Object.assign(st, { topicQ: value, topicCur: 0 });
        paintTopics();
      },
      clearTopic: () => { composing = false; actions.topicQuery({ value: '' }); setInput('tq', ''); focus('tq'); },
      resetTopics: () => { st.filter = 'all'; actions.clearTopic(); render(); },
      filter: ({ id }) => { Object.assign(st, { filter: id, topicCur: 0 }); render(); },
      scan: countScan,
      scanRun: runScan,
      scanStop: () => { stopScan(); render(); },
      topic: ({ id }) => {
        seq += 1;
        st.busy = false;
        clearTopicView();
        st.topicId = Number(id);
        return busy(() => loadVideos(false));
      },
      tab: ({ id }) => {
        if (st.topicId == null || !['videos', 'messages'].includes(id)) return;
        st.tab = id;
        st.part = null;
        if (id !== 'videos') st.focusVideoKey = null;
        render();
        if (id === 'messages' && !st.msgLoaded && !st.msgBusy) return loadMessages(false);
      },
      openLink: ({ target }) => {
        if (st.topicId == null) return;
        st.tab = 'videos';
        st.focusVideoKey = target || null;
        render();
        if (target) find(`v${target}`)?.scrollIntoView?.({ block: 'center' });
      },
      part: ({ id, target }) => {
        const ref = st.parts.find((p) => p.key === id);
        if (!ref) return undefined;
        let entry = opened.get(id);
        if (!entry) {
          entry = { key: id, chatId: ref.chatId, anchorId: ref.messageId, segments: [] };
          opened.set(id, entry);
        }
        Object.assign(entry, { label: ref.label, url: ref.url, listChat: st.chatId, topicId: st.topicId });
        const pane = container.querySelector?.('[data-videos]');
        st.part = { key: id, from: { tab: st.tab, scroll: pane?.scrollTop || 0, bottom: pane ? pane.scrollHeight - pane.scrollTop : 0, focus: target } };
        render();
        const now = container.querySelector?.('[data-videos]');
        if (now) now.scrollTop = 0;
        focus('partBack');
        return entry.segments.length ? undefined : loadPart(entry);
      },
      closePart: () => {
        if (!st.part) return;
        const { from } = st.part;
        Object.assign(st, { part: null, tab: from.tab, keptScroll: null });
        render();
        const pane = container.querySelector?.('[data-videos]');
        if (pane) pane.scrollTop = from.prepended ? pane.scrollHeight - from.bottom : from.scroll;
        find(from.focus)?.focus({ preventScroll: true });
      },
      partMore: () => (st.part && !st.wait ? loadPart(opened.get(st.part.key)) : undefined),
      partCollapse: () => { opened.get(st.part?.key)?.segments.splice(1); render(); focus('partMore'); },
      more: () => ((st.next != null || st.urlNext != null) && !st.wait && !st.listError ? busy(() => loadVideos(true)) : undefined),
      retryLinks: () => (!st.wait && !st.busy ? busy(() => loadVideos(true)) : undefined),
      moreMsgs: () => (st.msgNext != null && !st.wait && !st.msgBusy ? loadMessages(true) : undefined),
      // `inPlayer`: picked from the playlist, so a failure is returned for the player to show.
      play: async ({ id, chatId, inPlayer }) => {
        const msgId = Number(id);
        const targetChat = chatId != null ? Number(chatId) : null;
        const entry = st.part && opened.get(st.part.key);
        const onScreen = entry?.segments.flatMap((s) => s.videos) || [];
        const same = (v) => v.messageId === msgId && (targetChat == null || (v.sourceChatId ?? st.chatId) === targetChat);
        let video = onScreen.find(same) || st.parts.flatMap((p) => groupVideos(p.key)).find(same) || st.videos.find((v) => v.messageId === msgId && (targetChat == null || (v.sourceChatId ?? st.chatId) === targetChat));
        if (!video) {
          for (const m of st.messages) {
            if (m.video?.messageId === msgId && (targetChat == null || (m.video.sourceChatId ?? st.chatId) === targetChat)) { video = m.video; break; }
            const lv = (m.links || []).flatMap((l) => l.videos || []).find((v) => v.messageId === msgId && (targetChat == null || (v.sourceChatId ?? st.chatId) === targetChat));
            if (lv) { video = lv; break; }
          }
        }
        if (inPlayer && !st.connected) return pickMessage('telegram_session');
        if (!video || st.busy) return inPlayer ? 'Chưa mở được video. Quay lại danh sách rồi thử lại.' : undefined;
        const openChatId = video.sourceChatId ?? st.chatId;
        const clickedAt = timers.performance.now();
        const shown = container.querySelector?.('[data-videos]');
        const at = shown?.clientHeight ? shown.scrollTop : null;
        let failed;
        await busy(async () => {
          const [ok, stream, code] = await call('telegram_open', { chatId: openChatId, messageId: video.messageId });
          if (!ok && inPlayer) {
            if (code === 'stale') return;
            // No retry here: it would pull the reader back after they left the player.
            const wait = code === 'telegram_flood' ? await invoke('telegram_wait').catch(() => null) : null;
            failed = pickMessage(code, wait?.waitSecs);
            return;
          }
          if (!ok) return fail(code, () => actions.play({ id, chatId: openChatId }));
          if (at != null) st.keptScroll = at;
          const row = describe(st.videos, st.next == null).find((r) => r.video.messageId === video.messageId && (r.video.sourceChatId ?? st.chatId) === openChatId);
          openPlayer({
            ...stream,
            playlist: onScreen.includes(video) ? onScreen.map((v) => ({ messageId: v.messageId, chatId: v.sourceChatId, title: (v.caption || v.fileName || `Video ${v.messageId}`).split('\n')[0] })) : null,
            chatId: openChatId,
            playback: watched.get(watchedKey({ chatId: openChatId, messageId: video.messageId })) || null,
            title: (row?.title || video.caption || video.fileName || `Video ${video.messageId}`).split('\n')[0],
            caption: row?.caption ?? video.caption ?? '',
            fileName: video.fileName || '',
            season: row?.season || seasonOf(video.linkCaption || video.caption),
            messageId: video.messageId,
            sourceType: video.sourceType || 'direct',
            sourceUrl: video.sourceUrl || null,
            clickedAt,
            chatName: st.chats.find((c) => c.id === st.chatId)?.name || '',
            topicName: st.topics?.find((t) => t.id === st.topicId)?.title || 'Tất cả',
          });
        });
        return failed;
      },
      askLogout: () => { st.logout = true; render(); container.querySelector?.('[data-act="cancelLogout"]')?.focus(); },
      cancelLogout: () => { st.logout = false; render(); },
      logout: ({ forgetKeys }) => busy(async () => {
        stopScan();
        watched.clear();
        opened.clear();
        st.part = null;
        const [ok, revoked, code] = await call('telegram_logout', { forgetKeys: Boolean(forgetKeys) });
        forget(); // after the call, so a late answer cannot write it back
        st.logout = false;
        if (!ok) return fail(code);
        stopCountdown();
        clearThumbs();
        const hasKeys = !forgetKeys;
        scanGen += 1;
        chatGen += 1;
        st = { ...fresh(), busy: true, hasKeys, view: hasKeys ? 'phone' : 'keys', notice: !revoked };
        seq += 1;
        st.busy = false;
        render();
      }),
    };

    // --- rendering -------------------------------------------------------

    const off = () => (st.busy || st.wait ? ' disabled' : '');
    const errorBox = () => (st.error ? `<div class="tg-error" role="alert"><div>${esc(message(st.error))}</div></div>` : '');
    const waitBox = (note, title = 'Telegram yêu cầu chờ trước khi thử lại') => (st.wait ? `<div class="tg-wait" role="status"><div><div class="tg-wait-title">${title}</div><div>${note}</div></div><div class="tg-countdown" data-countdown>${clock(st.wait)}</div></div>` : '');
    const done = (text) => `<div class="tg-done-row">${CHECK}<span>${text}</span></div>`;

    const loginForm = () => {
      if (st.view === 'keys') return `<form class="tg-form-step" data-form="keys">
        <div class="tg-form-grid">
          <label class="field"><span>Mã ứng dụng (api_id)</span><input name="apiId" type="text" inputmode="numeric" autocomplete="off" required></label>
          <label class="field"><span>Khóa ứng dụng (api_hash)</span><input name="apiHash" type="password" autocomplete="off" required></label>
        </div>
        <div class="tg-hint">Lấy cặp khóa tại <a href="https://my.telegram.org" target="_blank">my.telegram.org</a> → API development tools. Mỗi số điện thoại chỉ có một api_id. App lưu vào keychain, không ghi vào file cấu hình hay log.</div>
        <div class="tg-form-foot"><button class="btn-primary tg-push" type="submit"${off()}>Tiếp tục</button></div>
      </form>`;
      if (st.view === 'phone') return `<form class="tg-form-step" data-form="phone">
        ${st.notice ? '<div class="tg-wait tg-top" role="status"><div><div class="tg-wait-title">Đã đăng xuất trên máy này</div><div>Chưa thu hồi được phiên trên Telegram. Phiên đã bị xóa khỏi máy, nhưng có thể vẫn còn trong danh sách thiết bị. Mở Telegram, vào <b>Cài đặt › Thiết bị</b> và kết thúc phiên “YT Cloud Saver”.</div></div></div>' : ''}
        ${st.hasKeys ? done('Khóa ứng dụng vẫn còn trong keychain') : ''}
        <label class="field"><span>Số điện thoại Telegram</span>
          <div class="tg-phone-row"><input name="dial" type="text" value="+84" aria-label="Mã vùng"><input name="number" type="tel" autocomplete="off" required></div>
        </label>
        <div class="tg-hint">Telegram sẽ gửi mã xác nhận vào ứng dụng Telegram của bạn. Số điện thoại chỉ nằm trong bộ nhớ trong lúc đăng nhập, không được lưu lại.</div>
        <div class="tg-form-foot"><span></span><button class="btn-primary" type="submit"${off()}>Gửi mã</button></div>
      </form>`;
      if (st.view === 'code') return `<form class="tg-form-step" data-form="code">
        ${done(`Đã gửi mã tới ${esc(st.phone.slice(0, 3))} ••• ••• ${esc(st.phone.slice(-4))}`)}
        <label class="field"><span>Mã xác nhận</span><input class="tg-code-input${st.error === 'telegram_bad_code' ? ' is-bad' : ''}" name="code" type="text" inputmode="numeric" autocomplete="one-time-code" required></label>
        <div class="tg-hint">Mở ứng dụng Telegram trên điện thoại, mã nằm trong cuộc trò chuyện “Telegram”.</div>
        <div class="tg-form-foot"><span><button class="btn-ghost" type="button" data-act="back">Quay lại</button> <button class="btn-ghost" type="button" data-act="resend"${off()}>Gửi lại mã</button></span><button class="btn-primary" type="submit"${off()}>Xác nhận</button></div>
      </form>`;
      return `<form class="tg-form-step" data-form="password">
        ${done('Mã xác nhận hợp lệ')}
        <label class="field"><span>Mật khẩu hai lớp</span><input name="password" type="password" autocomplete="off" required></label>
        <div class="tg-hint">Tài khoản này có bật xác thực hai lớp.</div>
        <div class="tg-form-foot"><button class="btn-ghost" type="button" data-act="back">Quay lại</button><button class="btn-primary" type="submit"${off()}>Đăng nhập</button></div>
      </form>`;
    };

    const loginHtml = () => {
      const step = { keys: 1, keychain: 1, loading: 1, phone: 2, code: 3, password: 3 }[st.view];
      const steps = ['Khóa API', 'Số điện thoại', 'Mã xác nhận'].map((label, i) => `<div class="tg-step${i + 1 < step ? ' done' : ''}${i + 1 === step ? ' active' : ''}"><span class="tg-step-num">${i + 1}</span><span>${label}</span></div>`).join('<div class="tg-step-line"></div>');
      let body;
      if (st.view === 'keychain') {
        body = `<div class="tg-error" role="alert"><div><strong>Không mở được keychain của máy</strong>App không lưu phiên đăng nhập ra nơi khác, nên chưa thể đăng nhập Telegram. Mở khóa keychain rồi thử lại.<div class="tg-errcode">mã lỗi: ${esc(st.error)}</div></div></div>
          <div class="tg-form-foot"><span class="tg-hint">Không có bản lưu dự phòng nào được tạo trên ổ đĩa.</span><button class="btn-primary" type="button" data-act="recheck">Thử lại</button></div>`;
      } else if (st.view === 'loading') {
        body = '<div class="tg-skeleton"></div>';
      } else {
        body = waitBox('App sẽ mở lại nút khi hết giờ, không thử lại dồn dập.') + errorBox() + loginForm();
      }
      return `<div class="tg-auth-wrap"><div class="tg-auth-card">
        <div class="tg-auth-head"><div class="tg-auth-icon">${PLANE}</div><div><div class="tg-auth-title">Đăng nhập Telegram</div><div class="tg-auth-sub">Phiên chỉ lưu trong keychain của máy này. App chỉ đọc, không gửi tin.</div></div></div>
        <div class="card tg-form"><div class="tg-steps">${steps}</div>${body}</div>
        <div class="tg-note">Bản thử chỉ đọc: liệt kê nhóm, chủ đề và video, phát trực tiếp. Không gửi, sửa, xóa tin, không vào hay rời nhóm, không đánh dấu đã đọc.</div>
      </div></div>`;
    };

    const empty = (title, desc, extra = '') => `<div class="tg-empty"><div class="tg-empty-icon">${PLANE}</div><div class="tg-empty-title">${title}</div><div class="tg-empty-desc">${desc}</div>${extra}</div>`;
    const skeletons = '<div class="tg-skeleton"></div>'.repeat(4);

    const unknownCount = () => (st.topics || []).filter((t) => ['unknown', 'link_unknown'].includes(statusOf(t))).length;
    const topicTag = (t) => {
      const s = statusOf(t);
      if (s === 'has') return st.hasLinked[t.id] ? ['Có video qua link', ' has'] : ['Có video', ' has'];
      if (s === 'none') return ['Không có video', ''];
      if (s === 'link_unknown') return ['Chưa kiểm (có link)', ' link-unverified'];
      return ['Chưa kiểm', ''];
    };
    const previewLine = (p = {}) => {
      if (p.video) return `▶ Video${p.text ? ` · ${p.text}` : ''}`;
      const text = p.text || (p.sender ? 'Tệp hoặc ảnh' : '');
      return p.sender ? `${p.sender}: ${text}` : text;
    };
    const isChannel = () => st.chats.find((c) => c.id === st.chatId)?.kind === 'channel';
    const place = () => (isChannel() ? 'Kênh' : 'Nhóm');

    const topicsHtml = () => {
      if (!st.topics) return st.busy ? skeletons : '';
      if (!st.topics.length) {
        return `<button class="tg-topic${st.topicId === 0 ? ' active' : ''}" type="button" data-act="topic" data-id="0" data-focus="t0" aria-pressed="${st.topicId === 0}">
          <span class="tg-topic-name">Tất cả</span><span class="tg-topic-meta">${place()} này không dùng chủ đề</span></button>`;
      }
      const list = shownTopics();
      if (!list.length) return empty('Không có chủ đề nào khớp', 'Thử từ ngắn hơn, hoặc bỏ lọc.', '<button class="btn-ghost btn-xs" type="button" data-act="resetTopics">Xóa ô tìm và bộ lọc</button>');
      return list.map((t, i) => {
        const [label, cls] = topicTag(t);
        return `<button class="tg-topic${st.topicId === t.id ? ' active' : ''}${st.topicQ && i === st.topicCur ? ' cur' : ''}" type="button" data-act="topic" data-id="${esc(t.id)}" data-focus="t${esc(t.id)}" aria-pressed="${st.topicId === t.id}">
        <span class="tg-line"><span class="tg-topic-name">${highlight(t.title, st.topicQ)}</span><span class="tg-tag${cls}">${label}</span></span>
        <span class="tg-prev">${esc(previewLine(t.preview))}</span><span class="tg-topic-meta">${day(t.date)}</span></button>`;
      }).join('');
    };

    const searchBox = (id, label, value, clear, extra = '') => `<label class="tg-search"><input type="text" data-search="${id}" data-focus="${id}" aria-label="${label}" placeholder="${label}" autocomplete="off" value="${esc(value)}"${extra}><button class="tg-clear" type="button" data-act="${clear}" data-clear="${id}" aria-label="Xóa ô tìm"${value ? '' : ' hidden'}>×</button></label>`;

    const topicTools = () => {
      if (!st.topics?.length) return '';
      const count = (key) => st.topics.filter((t) => {
        const s = statusOf(t);
        if (key === 'all') return true;
        if (key === 'unknown') return s === 'unknown' || s === 'link_unknown';
        return s === key;
      }).length;
      const chips = [['all', 'Tất cả'], ['has', 'Có video'], ['none', 'Không có video'], ['unknown', 'Chưa kiểm']]
        .map(([key, label]) => `<button type="button" class="tg-chip${st.filter === key ? ' on' : ''}" aria-pressed="${st.filter === key}" data-act="filter" data-id="${key}" data-focus="f-${key}">${label} ${count(key)}</button>`).join('');
      return `<div class="tg-tools">${searchBox('tq', 'Tìm chủ đề', st.topicQ, 'clearTopic')}<div class="tg-chips">${chips}</div>${st.topicId != null ? scanHtml() || scanButton() : ''}</div>`;
    };

    // With a topic open the idle card is gone: keep the way back to the scan.
    const scanButton = () => (st.scanned || !unknownCount() ? '' : `<button class="btn-ghost btn-xs tg-scan-open" type="button" data-act="scan" data-focus="scanBar"${off()}>Kiểm tra cả nhóm</button>`);

    const scanHtml = () => {
      const scan = st.scan;
      if (!scan) return '';
      const button = (act, label, cls = 'btn-ghost', disabled = '') => `<button class="${cls} btn-xs" type="button" data-act="${act}" data-focus="${act}"${disabled}>${label}</button>`;
      let text;
      let actions_ = button('scanStop', 'Dừng');
      if (scan.phase === 'counting') text = 'Đang đếm số lượt cần gọi…';
      else if (scan.phase === 'confirm') {
        const left = scan.need - scan.calls;
        text = `Cần thêm khoảng ${left} lượt gọi, mỗi giây một lượt.`;
        actions_ = button('scanStop', 'Hủy') + button('scanRun', 'Chạy tiếp', 'btn-secondary', off());
      } else if (scan.phase === 'running') text = `Đang kiểm tra: ${scan.calls} / ${scan.need} lượt. Vẫn xem video được.`;
      else if (scan.phase === 'paused') {
        text = scan.code === 'telegram_flood' ? 'Telegram yêu cầu chờ. Đã tạm dừng, chưa kết luận chủ đề nào.' : `Đã tạm dừng, chưa kết luận chủ đề nào. ${esc(message(scan.code))}`;
        actions_ = button('scanStop', 'Dừng') + button('scanRun', 'Tiếp tục', 'btn-secondary', off());
      } else {
        text = scan.unknown ? `Đã kiểm tra xong. Có ${scan.unknown} video không rõ chủ đề, nên chưa kết luận chủ đề nào không có video.` : 'Đã kiểm tra xong cả nhóm.';
        actions_ = button('scanStop', 'Đóng');
      }
      return `<div class="tg-scan" role="status"><div class="tg-empty-desc">${text}</div><div class="tg-ov-actions">${actions_}</div></div>`;
    };

    const idleHtml = () => {
      const unknown = unknownCount();
      if (st.scan) return `<div class="tg-check"><div class="tg-empty-title">Kiểm tra chủ đề nào có video</div>${scanHtml()}</div>`;
      if (!unknown) return empty('Chưa chọn chủ đề', 'Chọn một chủ đề ở cột bên trái để xem danh sách video. App chỉ tải chủ đề nào bạn mở.');
      return `<div class="tg-check"><div class="tg-empty-title">Chọn một chủ đề để xem video</div><div class="tg-empty-desc">${unknown} chủ đề chưa biết có video hay không. Kiểm tra cả nhóm một lần để biết chắc, không mở từng chủ đề.</div><button class="btn-secondary btn-xs" type="button" data-act="scan" data-focus="scan"${off()}>Kiểm tra chủ đề nào có video</button><div class="tg-empty-desc">App báo số lượt cần gọi trước khi chạy tiếp.</div></div>`;
    };

    const thumbHtml = (v) => {
      const cid = v.sourceChatId ?? st.chatId;
      const key = thumbKey(v, st.chatId);
      const dur = v.duration != null ? `<b>${clock(v.duration)}</b>` : '';
      const cached = thumbCache.get(key);
      if (cached && cached !== 'none') return `<span class="tg-thumb loaded"><img src="${cached}" alt="">${dur}</span>`;
      if (v.strippedThumb) {
        const attr = v.hasThumb && cached !== 'none' ? ` data-thumb-key="${esc(key)}" data-chat-id="${esc(cid)}" data-msg-id="${esc(v.messageId)}"` : '';
        return `<span class="tg-thumb blur"${attr}><img class="is-blur" src="${v.strippedThumb}" alt=""><i class="tg-thumb-tag">Mờ</i>${dur}</span>`;
      }
      if (v.hasThumb && cached !== 'none') {
        return `<span class="tg-thumb blur" data-thumb-key="${esc(key)}" data-chat-id="${esc(cid)}" data-msg-id="${esc(v.messageId)}">${dur}</span>`;
      }
      return `<span class="tg-thumb ph"><span>Không có ảnh</span></span>`;
    };

    const videoRow = ({ video: v, title, file, album, part, tag, compact }) => {
      const cid = v.sourceChatId ?? st.chatId;
      const isLinked = v.sourceType === 'linked';
      const vKey = `${cid}-${v.messageId}`;
      const isTarget = st.focusVideoKey === vKey ? ' is-target' : '';
      const srcLabel = isLinked
        ? `Qua link trong chủ đề${album && part ? ` · Album ${part}` : ''}`
        : `Đăng trực tiếp trong chủ đề${album && part ? ` · Album ${part}` : ''}`;
      return `<button class="tg-vid${compact ? ' tg-vid-part' : ''}${isTarget}" type="button" data-act="play" data-id="${esc(v.messageId)}" data-chat-id="${esc(cid)}" data-focus="v${esc(vKey)}"${compact && v.fileName ? ` title="${esc(v.fileName)}"` : ''}>
        ${thumbHtml(v)}
        <span><span class="tg-title" title="${esc(title)}">${esc(title)}</span>${file ? `<span class="tg-file">${esc(file)}</span>` : ''}
        <span class="tg-vid-meta">${size(v.size)} <i>·</i> ${esc(v.kind)} <i>·</i> ${compact ? (v.date ? time(v.date) : '—') : dayTime(v.date)} <i>·</i> <span class="tg-src${tag ? ` ${tag[1] || ''}` : isLinked ? '' : ' direct'}">${esc(tag ? tag[0] : srcLabel)}</span>${mayNotPlay(v.kind) ? '<span class="tg-warn-badge">Có thể không phát được</span>' : ''}</span></span>
        <span class="tg-vid-dur">${v.duration != null ? clock(v.duration) : '—'}</span></button>`;
    };

    const messagesHtml = () => {
      if (st.msgBusy && !st.messages.length) return skeletons;
      if (!st.messages.length && st.msgLoaded) return empty('Chủ đề này chưa có tin nhắn', 'Không có tin nhắn nào để hiển thị.');
      const parts = [];
      if (st.msgNext != null) {
        const left = st.msgTotal > st.messages.length ? ` (${(st.msgTotal - st.messages.length).toLocaleString('vi-VN')} tin còn lại)` : '';
        parts.push(`<button class="btn-ghost btn-xs tg-older" type="button" data-act="moreMsgs"${st.msgBusy || st.wait ? ' disabled' : ''}>${st.msgBusy ? 'Đang tải…' : `Tải 40 tin cũ hơn${left}`}</button>`);
      }
      let lastDay = '';
      st.messages.forEach((m) => {
        const d = day(m.date);
        if (d !== lastDay) { lastDay = d; parts.push(`<div class="tg-day">${esc(d)}</div>`); }
        if (m.service) { parts.push(`<div class="tg-day tg-service">${esc(m.text)} · ${esc(time(m.date))}</div>`); return; }
        const who = m.sender || 'Thành viên';
        const text = m.text || '';
        const inline = (m.links || []).filter((l) => l.part).sort((a, b) => a.start - b.start);
        const prose = (s) => { const t = s.replace(/^\s*\n|\n\s*$/g, ''); return t.trim() ? `<span class="tg-text">${esc(t)}</span>` : ''; };
        let at = 0;
        const body = inline.map((l) => {
          const key = partKey(l.part);
          const n = groupVideos(key).length;
          const focusKey = `pm${m.messageId}-${key}`;
          const before = prose(text.slice(at, l.start));
          at = l.end;
          return `${before}<button class="tg-link tg-part-link${n ? ' is-opened' : ''}" type="button" data-act="part" data-id="${esc(key)}" data-target="${esc(focusKey)}" data-focus="${esc(focusKey)}" title="${esc(l.url)}"><span class="tg-link-ico" aria-hidden="true">▶</span><span class="tg-link-label">${esc(l.label || l.part.title)}</span><span class="tg-link-cta">${n ? `${n} video` : 'Xem video'}</span></button>`;
        }).join('') + prose(text.slice(at));
        const linkCards = (m.links || []).filter((l) => !l.part).map((l) => {
          if (l.status === 'ok' && l.videos?.length) {
            const first = l.videos[0];
            const targetKey = `${first.sourceChatId ?? st.chatId}-${first.messageId}`;
            return `<button class="tg-link" type="button" data-act="openLink" data-target="${esc(targetKey)}">▶ <span>Mở ${l.videos.length} video trong chủ đề này</span> <code>${esc(l.url)}</code></button>`;
          }
          const detail = l.detail || 'Không mở được link này';
          return `<span class="tg-link dead">⚠ <span>${esc(detail)}</span> <code>${esc(l.url)}</code></span>`;
        }).join('');
        const vidCard = m.video ? `<button class="tg-msg-vid" type="button" data-act="play" data-id="${esc(m.video.messageId)}" data-chat-id="${esc(m.video.sourceChatId ?? st.chatId)}">
          ${thumbHtml(m.video)}<span class="tg-msg-vid-info"><strong>${esc(m.video.fileName || `Video ${m.video.messageId}`)}</strong><span>${size(m.video.size)} · ${esc(m.video.kind)} · Bấm để phát</span></span></button>` : '';
        parts.push(`<div class="tg-msg"><span class="tg-ava">${esc((who[0] || '?').toUpperCase())}</span><span>
          <span class="tg-line"><span class="tg-who">${esc(who)}</span><span class="tg-when">${esc(dayTime(m.date))}</span></span>
          ${body}${linkCards}${vidCard}</span></div>`);
      });
      parts.push('<div class="tg-ro-bar"><span>Chế độ chỉ đọc — app không gửi tin, không thả biểu cảm và không đánh dấu đã đọc.</span><span>Giữ nguyên vị trí đọc</span></div>');
      return parts.join('');
    };

    const partRow = (p) => {
      const n = opened.get(p.key)?.segments.length ? groupVideos(p.key).length : null;
      return `<button class="tg-part-row" type="button" data-act="part" data-id="${esc(p.key)}" data-target="pv${esc(p.key)}" data-focus="pv${esc(p.key)}" title="${esc(p.url)}"><span class="tg-link-ico" aria-hidden="true">▶</span><span class="tg-link-label">${esc(p.label)}</span><span class="tg-part-sub">${n === 0 ? 'Đã mở · Không thấy video' : 'Chưa mở · Bấm để đọc từ tin gốc'}</span><span class="tg-link-cta">Xem video</span></button>`;
    };

    const partsHtml = ({ groups }) => {
      const any = [...groups.values()].some((v) => v.length);
      const head = st.parts.length && !any ? `<div class="tg-sec tg-sec-row"><span>Các phần trong chủ đề · ${st.parts.length} phần</span><span class="tg-sec-note">Chỉ đọc khi bấm</span></div>` : '';
      return head + st.parts.map((p) => {
        const videos = groups.get(p.key);
        if (!videos.length) return groupVideos(p.key).length ? '' : partRow(p);
        return `<button class="tg-sec tg-sec-row" type="button" data-act="part" data-id="${esc(p.key)}" data-target="pv${esc(p.key)}" data-focus="pv${esc(p.key)}"><span>${esc(p.label)} · ${videos.length} video</span><span class="tg-sec-note">Gom theo vị trí ›</span></button>${videos.map((v) => videoRow(plainRow(v, [`Qua link ${p.label}`]))).join('')}`;
      }).join('');
    };

    /** Inside a part the captions stay as posted, oldest first. */
    const plainRow = (v, tag) => ({ video: v, title: v.caption || v.fileName || `Video ${v.messageId}`, tag, compact: true });

    const stopCard = (entry, seg) => {
      const at = seg.stop ? ` lúc ${time(seg.stop.date)}` : '';
      const [title, note] = {
        text: [`Dừng trước tin chữ${at}`, `“${seg.stop?.text.split('\n')[0]}”`],
        link: [`Dừng trước tin của phần khác${at}`, `“${seg.stop?.text.split('\n')[0]}”`],
        end: ['Đã hết tin trong chủ đề', 'Không còn tin nào đăng sau đó.'],
        limit: ['Đã đọc 100 tin nhưng chưa gặp điểm dừng', 'Có thể còn video bên dưới. Bấm Xem tiếp để đọc thêm tối đa 100 tin.'],
      }[seg.reason];
      const more = seg.next ? `<button class="btn-secondary btn-xs" type="button" data-act="partMore" data-focus="partMore"${entry.busy || st.wait ? ' disabled' : ''}>${entry.busy ? 'Đang tải…' : 'Xem tiếp'}</button>` : '';
      return `<div class="tg-stop-card"><div class="tg-stop-info"><span class="tg-stop-label">${title}</span><span class="tg-stop-quote">${esc(note)}</span></div>${more}</div>`;
    };

    const partHtml = () => {
      const entry = opened.get(st.part.key);
      const [first, ...extra] = entry.segments;
      const label = esc(entry.label);
      const extraCount = extra.reduce((n, s) => n + s.videos.length, 0);
      const count = !first ? (st.wait ? 'Đang tạm dừng' : entry.busy ? 'Đang tải…' : '') : extra.length ? `${first.videos.length} video ${label} + ${extraCount} video tiếp`
        : first.reason === 'limit' ? `${first.videos.length} video · Đã đạt giới hạn 100 tin` : first.videos.length ? `${first.videos.length} video · Cũ → mới` : '0 video';
      let out = `<div class="tg-anchor-bar"><button class="btn-ghost btn-xs" type="button" data-act="closePart" data-focus="partBack">← Quay lại vị trí cũ</button><span class="tg-anchor-name">${label}</span><span class="tg-anchor-pill">Gom theo vị trí</span><span class="grow"></span><span class="tg-anchor-count">${count}</span></div>`;
      const retryBtn = '<button class="btn-secondary btn-xs" type="button" data-act="partMore">Thử lại</button>';
      const problem = st.wait ? waitBox('Tạm dừng đọc tin để tránh giới hạn. App sẽ tự thử lại khi hết giờ.', 'Telegram yêu cầu chờ')
        : entry.error === 'telegram_file_gone' ? `<div class="tg-error" role="alert"><div><strong>Tin gốc đã bị xóa hoặc không còn truy cập được</strong>Telegram không trả về tin nhắn gốc của link đã chọn.</div><span class="grow"></span><button class="btn-secondary btn-xs" type="button" data-act="closePart">Quay lại</button></div>`
          : entry.error ? `<div class="tg-error" role="alert"><div>${esc(message(entry.error))}</div><span class="grow"></span>${retryBtn}</div>` : '';
      if (!first) {
        if (problem) return out + problem;
        if (!entry.busy) return `${out}<div class="tg-error" role="alert"><div>Chưa đọc được phần này.</div><span class="grow"></span>${retryBtn}</div>`;
        return `${out}<div class="tg-part-loading" role="status"><span>Đang đọc tin gốc và gom video bên dưới…</span><span>Chỉ đọc khi bấm</span></div>${'<div class="tg-skeleton"></div>'.repeat(3)}`;
      }
      const a = entry.anchor;
      out += `<div class="tg-origin"><div class="tg-line"><span class="tg-origin-tag">Tin gốc${a.sender ? ` · ${esc(a.sender)}` : ''}</span><span class="tg-when">${esc(time(a.date))}</span></div><div class="tg-origin-text">${esc(a.text)}</div></div>`;
      if (!extra.length && !first.videos.length) {
        const why = { link: 'App dừng trước tin mà link khác trỏ tới, chưa thấy video nào.', end: 'Đã đọc hết tin đăng sau tin gốc trong chủ đề.', limit: 'Đã đọc 100 tin sau tin gốc, chưa thấy video nào.', text: 'App dừng trước tin chữ kế tiếp.' }[first.reason];
        const more = first.next ? `<button class="btn-secondary btn-xs" type="button" data-act="partMore" data-focus="partMore"${entry.busy || st.wait ? ' disabled' : ''}>${entry.busy ? 'Đang tải…' : 'Xem tiếp'}</button>` : '';
        return `${out}${problem}${empty('Không có video bên dưới tin gốc', why, `<div class="tg-part-actions">${more}<button class="btn-ghost btn-xs" type="button" data-act="closePart">Quay lại vị trí cũ</button></div>`)}`;
      }
      out += first.videos.map((v) => videoRow(plainRow(v, [`Link ${entry.label}`]))).join('');
      extra.forEach((s) => {
        const heading = s.head.reason === 'link' ? 'Tin của phần khác' : 'Tin chữ kế tiếp';
        out += `<div class="tg-next-head"><div class="tg-line"><span>${heading} · ${esc(time(s.head.date))}</span><span>Ngoài nhóm ${label}</span></div><div class="tg-origin-text">${esc(s.head.text)}</div></div>`;
        out += s.videos.map((v) => videoRow(plainRow(v, ['Đọc tiếp sau điểm dừng', 'after']))).join('');
      });
      const tail = entry.segments[entry.segments.length - 1];
      out += problem;
      if (!extra.length || tail.next) out += stopCard(entry, tail);
      if (extra.length) out += `<div class="tg-stop-card"><div class="tg-stop-info"><span class="tg-stop-label">Video đọc thêm không gộp vào nhóm ${label} ở tab Video</span><span class="tg-stop-quote">Bạn có thể thu gọn lại về đúng ${first.videos.length} video của phần ${label}.</span></div><button class="btn-secondary btn-xs" type="button" data-act="partCollapse" data-focus="partCollapse">Thu gọn</button></div>`;
      return out;
    };

    const videosHtml = () => {
      if (st.listError && !st.videos.length && !st.parts.length) return empty('Chưa tải được danh sách video', 'Bấm Thử lại ở trên.');
      if (st.topicId == null) return st.topics ? idleHtml() : '';
      const hasMore = st.next != null || st.urlNext != null;
      const unsure = hasMore || st.hasUnresolvedLinks || Boolean(st.linkError) || statusOf({ id: st.topicId }) === 'link_unknown';
      if (!st.videos.length && !st.parts.length) {
        if (st.busy) return skeletons;
        if (st.wait) return empty('Chưa tải được danh sách video', 'Danh sách sẽ tự tải khi hết giờ chờ.');
        if (!st.loaded) return empty('Chưa tải được danh sách video', 'Chọn lại chủ đề để tải.');
        if (!unsure) {
          return st.topicId
            ? empty('Chủ đề này không có video', 'Đã tìm hết tin dạng Video, Tệp và link trong chủ đề này.')
            : empty(`${place()} này không có video`, `Đã tìm hết tin dạng Video, Tệp và link trong ${place().toLowerCase()}.`);
        }
        if (!hasMore) {
          return empty('Chưa kiểm tra hết link trong chủ đề này', 'Có link chưa kiểm tra được hoặc gặp lỗi tạm thời; thử tải lại sau.');
        }
      }
      const tabbed = tabVideos();
      const rows = describe(tabbed.rest, !hasMore);
      const loaded = !hasMore ? '' : ' đã tải';
      let body;
      if (!rows.length && st.parts.length) body = '';
      else if (!rows.length) body = empty('Chưa thấy video trong phần đã tải', 'Còn tin cũ hơn hoặc link chưa kiểm tra tới.');
      else if (!rows.some((r) => r.season)) body = rows.map(videoRow).join('');
      else {
        body = [...new Set(rows.map((r) => r.season))].sort((a, b) => b - a).map((season) => {
          const group = rows.filter((r) => r.season === season);
          return `<div class="tg-sec">${season ? `Mùa ${season}` : 'Không ghi mùa'} · ${group.length} video${loaded}</div>${group.map(videoRow).join('')}`;
        }).join('');
      }
      const foot = st.linkError
        ? `<div class="tg-error" role="alert"><div>Không kiểm tra được một số link (${esc(message(st.linkError))}).</div><span class="grow"></span><button class="btn-secondary btn-xs" type="button" data-act="retryLinks"${off()}>Thử lại</button></div>`
        : hasMore
          ? `<button class="btn-ghost btn-xs tg-more" type="button" data-act="more"${off()}>${st.busy ? 'Đang tải…' : 'Cuộn xuống hoặc bấm để tải tiếp'}</button>`
          : '';
      return partsHtml(tabbed) + body + foot;
    };

    const groupList = () => {
      const list = shownChats();
      if (!list.length) return '<div class="tg-empty-desc tg-nomatch" role="status">Không thấy nhóm hay kênh nào khớp.</div>';
      const kinds = { channel: 'Kênh', forum: 'Nhóm có chủ đề', group: 'Nhóm' };
      return list.map((c, i) => `<button type="button" role="option" aria-selected="${i === st.pick.cur}" class="tg-opt${i === st.pick.cur ? ' cur' : ''}" data-act="choose" data-id="${esc(c.id)}" tabindex="-1"><span>${highlight(c.name, st.pick.q)}</span><small>${kinds[c.kind] || ''}</small></button>`).join('');
    };

    const pickerHtml = () => {
      const current = st.chats.find((c) => c.id === st.chatId);
      const scope = st.moreChats ? `Trong ${st.seen} hội thoại gần nhất` : 'Đã tải hết danh sách hội thoại';
      return `<div class="tg-pick">
        <button class="tg-pick-btn" type="button" data-act="pick" data-focus="pick" aria-haspopup="listbox" aria-expanded="${Boolean(st.pick)}"${st.wait ? ' disabled' : ''}><span>${esc(current ? current.name : 'Chưa có nhóm nào')}</span><span aria-hidden="true">▾</span></button>
        ${st.pick ? `<div class="tg-pop">${searchBox('gq', 'Tìm nhóm hoặc kênh', st.pick.q, 'clearGroup', ' role="combobox" aria-expanded="true" aria-controls="tgGroups"')}
          <div class="tg-opts" role="listbox" id="tgGroups" data-glist>${groupList()}</div>
          <div class="tg-pop-foot"><span role="status">${st.olderError ? esc(st.olderError === 'telegram_flood' ? 'Telegram yêu cầu chờ rồi thử lại.' : message(st.olderError)) : scope}</span>${st.moreChats ? `<button class="btn-ghost btn-xs" type="button" data-act="older" data-focus="older"${st.olderBusy || st.wait ? ' disabled' : ''}>${st.olderBusy ? 'Đang tải…' : 'Tìm cả hội thoại cũ hơn'}</button>` : ''}</div></div>` : ''}
      </div>`;
    };

    const listHtml = () => {
      const offline = st.listError?.code === 'telegram_network';
      const topicName = st.topicId ? st.topics?.find((t) => t.id === st.topicId)?.title : null;
      const tabsHtml = st.topicId != null ? `<div class="tg-tabs" role="tablist">
        <button class="tg-tab${st.tab === 'videos' ? ' on' : ''}" role="tab" aria-selected="${st.tab === 'videos'}" type="button" data-act="tab" data-id="videos">Video ${tabVideos().count}</button>
        <button class="tg-tab${st.tab === 'messages' ? ' on' : ''}" role="tab" aria-selected="${st.tab === 'messages'}" type="button" data-act="tab" data-id="messages">Tin nhắn${st.msgTotal ? ` ${st.msgTotal.toLocaleString('vi-VN')}` : ''}</button>
      </div>` : '';
      const count = st.tab === 'messages'
        ? (st.messages.length ? `<span class="nav-count">${st.messages.length} tin</span>` : '')
        : tabVideos().count ? `<span class="nav-count">${tabVideos().count}${st.next != null ? ' đã tải' : st.parts.length ? ' video' : ''}</span>`
          : st.parts.length ? `<span class="nav-count">${st.parts.length} phần</span>` : '';
      const rightBody = st.part ? partHtml() : st.tab === 'messages' ? messagesHtml() : videosHtml();
      return `<div class="tg-list-bar">
          ${pickerHtml()}
          <span class="tg-badge${offline ? ' is-off' : ''}">${offline ? 'Mất kết nối' : `${CHECK}Đã đăng nhập`}</span>
          <span class="grow"></span>
          <button class="btn-ghost btn-xs" type="button" data-act="reload"${off()}>Tải lại</button>
          <button class="btn-danger-ghost" type="button" data-act="askLogout">Đăng xuất</button>
        </div>
        ${st.part ? '' : waitBox('Tạm dừng mọi yêu cầu tới Telegram. Danh sách sẽ tự tải tiếp khi hết giờ.')}
        ${st.listError ? `<div class="tg-error" role="alert"><div>${esc(message(st.listError.code))}</div><span class="grow"></span><button class="btn-secondary btn-xs" type="button" data-act="retry">Thử lại</button></div>` : ''}
        <div class="tg-list-split">
          <div class="tg-pane"><div class="tg-pane-head"><div class="tg-pane-title">Chủ đề</div>${st.topics ? `<span class="nav-count">${st.topics.length || 1}</span>` : ''}</div>${topicTools()}<div class="tg-pane-body" data-topics>${topicsHtml()}</div></div>
          <div class="tg-pane"><div class="tg-pane-head"><div class="tg-pane-title">${esc(topicName || (st.topicId === 0 ? 'Tất cả' : 'Chưa chọn chủ đề'))}</div>${tabsHtml}<span class="grow"></span>${count}</div><div class="tg-pane-body" data-videos>${rightBody}</div></div>
        </div>
        ${st.logout ? `<div class="modal-backdrop" role="dialog" aria-modal="true" aria-labelledby="tgLogoutTitle"><form class="batch-modal tg-modal" data-form="logout">
          <div class="bm-head"><div><h2 id="tgLogoutTitle">Đăng xuất Telegram?</h2><p>App sẽ thu hồi phiên này trên Telegram và xóa phiên khỏi keychain của máy.</p></div></div>
          <label class="toggle-row tg-forget"><span><span class="tg-forget-title">Xóa luôn api_id và api_hash</span><span class="tg-hint">Để tắt thì lần sau không phải nhập lại khóa ứng dụng.</span></span><input type="checkbox" name="forgetKeys"></label>
          <div class="tg-modal-foot"><button class="btn-ghost" type="button" data-act="cancelLogout">Hủy</button><button class="btn-primary" type="submit"${st.busy ? ' disabled' : ''}>Đăng xuất</button></div>
        </form></div>` : ''}`;
    };

    const find = (key) => container.querySelector?.(`[data-focus="${key}"]`);
    const focus = (key) => find(key)?.focus();
    const setInput = (key, value) => { const input = find(key); if (input) input.value = value; };
    const showClear = (key, value) => { const x = container.querySelector?.(`[data-clear="${key}"]`); if (x) x.hidden = !value; };

    // Typing repaints only the list: the input itself is never replaced, so the
    // Vietnamese input method keeps its half-typed syllable.
    const paintTopics = () => {
      const body = container.querySelector?.('[data-topics]');
      if (!body) return render();
      body.innerHTML = topicsHtml();
      body.querySelector?.('.cur')?.scrollIntoView({ block: 'nearest' });
      showClear('tq', st.topicQ);
    };
    const paintPick = () => {
      const list = container.querySelector?.('[data-glist]');
      if (!list) return render();
      list.innerHTML = groupList();
      list.querySelector?.('.cur')?.scrollIntoView({ block: 'nearest' });
      showClear('gq', st.pick.q);
    };

    const pumpThumbs = async () => {
      if (thumbRunning || st.wait || st.busy) return;
      thumbRunning = true;
      const gen = thumbGen;
      try {
        while (thumbQueue.length && gen === thumbGen && !st.wait && !st.busy) {
          const item = thumbQueue.shift();
          if (!item || thumbCache.has(item.key)) continue;
          try {
            const url = await invoke('telegram_thumb', { chatId: item.chatId, messageId: item.messageId });
            if (gen !== thumbGen) return;
            thumbCache.set(item.key, url || 'none');
            const el = container.querySelector?.(`[data-thumb-key="${item.key}"]`);
            if (el && url) {
              el.className = 'tg-thumb loaded';
              const dur = el.querySelector('b')?.outerHTML || '';
              el.innerHTML = `<img src="${url}" alt="">${dur}`;
            }
          } catch (e) {
            if (gen !== thumbGen) return;
            if (String(e?.message || e) === 'telegram_flood') {
              thumbQueue = [];
              await startCountdown();
              return;
            }
            thumbCache.set(item.key, 'none');
          }
        }
      } finally {
        thumbRunning = false;
      }
    };

    const observeThumbs = () => {
      if (thumbObserver) { thumbObserver.disconnect(); thumbObserver = null; }
      const nodes = [...(container.querySelectorAll?.('[data-thumb-key]') || [])];
      if (!nodes.length || st.wait) return;
      const enqueue = (el) => {
        const key = el.dataset?.thumbKey;
        if (!key || thumbCache.has(key) || thumbQueue.some((q) => q.key === key)) return;
        thumbQueue.push({ key, chatId: Number(el.dataset.chatId), messageId: Number(el.dataset.msgId) });
        pumpThumbs();
      };
      if (typeof timers.IntersectionObserver === 'function') {
        thumbObserver = new timers.IntersectionObserver((entries) => {
          entries.forEach((entry) => {
            const key = entry.target.dataset?.thumbKey;
            if (!key) return;
            if (entry.isIntersecting) {
              enqueue(entry.target);
            } else {
              thumbQueue = thumbQueue.filter((q) => q.key !== key);
            }
          });
        }, { root: container.querySelector?.('[data-videos]') || null });
        nodes.forEach((n) => thumbObserver.observe(n));
      } else {
        nodes.slice(0, 8).forEach(enqueue);
      }
    };

    const render = () => {
      // An answer arriving mid-syllable waits for the input method to finish.
      if (composing && st.view === 'list') { renderLater = true; return; }
      composing = false;
      // Keep what is typed, the focus and where the lists are scrolled.
      const kept = [...(container.querySelectorAll?.('input[name]') || [])].map((i) => [i.name, i.value, i.checked]);
      const scrolls = ['[data-videos]', '[data-topics]', '[data-glist]'].map((q) => [q, container.querySelector?.(q)?.scrollTop || 0]);
      const active = timers.document?.activeElement;
      const held = active && container.contains?.(active) ? { key: active.dataset?.focus, from: active.selectionStart, to: active.selectionEnd } : null;
      const view = container.dataset?.tgView;
      container.innerHTML = st.view === 'list' ? listHtml() : loginHtml();
      if (container.dataset) container.dataset.tgView = st.view;
      if (view === st.view) {
        kept.forEach(([name, value, checked]) => {
          const input = container.querySelector(`input[name="${name}"]`);
          if (input) { input.value = value; input.checked = checked; }
        });
      }
      scrolls.forEach(([q, top]) => { const el = container.querySelector?.(q); if (el) el.scrollTop = top; });
      if (held?.key) {
        const el = find(held.key);
        el?.focus({ preventScroll: true });
        if (el && held.from != null) el.setSelectionRange?.(held.from, held.to);
      }
      if (st.view === 'list') observeThumbs();
    };

    /** ↑↓, Enter and Esc in the two search boxes. */
    const searchKey = (box, e) => {
      if (e.isComposing || e.keyCode === 229) return; // Enter that only commits a syllable
      const list = box === 'gq' ? shownChats() : shownTopics();
      const step = e.key === 'ArrowDown' ? 1 : e.key === 'ArrowUp' ? -1 : 0;
      if (step) {
        e.preventDefault();
        const at = box === 'gq' ? st.pick.cur : st.topicCur;
        const next = Math.max(0, Math.min(list.length - 1, at + step));
        if (box === 'gq') { st.pick.cur = next; paintPick(); } else { st.topicCur = next; paintTopics(); }
      } else if (e.key === 'Enter') {
        e.preventDefault();
        const item = list[box === 'gq' ? st.pick.cur : st.topicCur];
        if (!item) return;
        if (box === 'gq') actions.choose({ id: item.id });
        else actions.topic({ id: item.id });
      } else if (e.key === 'Escape') {
        e.preventDefault();
        if (box === 'gq') actions.closePick();
        else actions.clearTopic();
      }
    };

    const values = (form) => Object.fromEntries([...form.querySelectorAll('input[name]')].map((i) => [i.name, i.type === 'checkbox' ? i.checked : i.value]));
    container.addEventListener?.('click', (e) => {
      const el = e.target.closest('[data-act]');
      const outside = st.pick && !e.target.closest('.tg-pick');
      if (el) actions[el.dataset.act]?.({ id: el.dataset.id, chatId: el.dataset.chatId, target: el.dataset.target });
      if (outside && st.pick) { st.pick = null; render(); }
    });
    const typed = (input) => {
      const box = input.dataset?.search;
      if (box === 'gq') actions.groupQuery({ value: input.value });
      if (box === 'tq') actions.topicQuery({ value: input.value });
    };
    container.addEventListener?.('input', (e) => typed(e.target));
    container.addEventListener?.('compositionstart', () => { composing = true; });
    container.addEventListener?.('compositionend', (e) => {
      composing = false;
      typed(e.target);
      if (renderLater) { renderLater = false; render(); }
    });
    container.addEventListener?.('submit', (e) => {
      e.preventDefault();
      actions[e.target.dataset.form]?.(values(e.target));
    });
    container.addEventListener?.('keydown', (e) => {
      if (e.key === 'Escape' && st.logout) return actions.cancelLogout();
      const box = e.target.dataset?.search;
      if (box) return searchKey(box, e);
      if (e.key === 'Escape' && st.pick) actions.closePick();
      else if (e.key === 'Escape' && st.part) actions.closePart();
    });
    container.addEventListener?.('scroll', (e) => {
      const el = e.target;
      if (el.hasAttribute?.('data-videos') && st.tab === 'videos' && !st.part && el.scrollHeight - el.scrollTop - el.clientHeight < 120) actions.more();
    }, true);

    return {
      open,
      act: (name, args = {}) => actions[name](args),
      /** Feature switched off: forget everything on screen. */
      reset: () => {
        seq += 1;
        scanGen += 1;
        chatGen += 1;
        composing = false;
        stopCountdown();
        clearThumbs();
        retry = null;
        opened.clear();
        st = fresh();
        container.innerHTML = '';
      },
      state: () => st,
      thumbStats: () => ({ size: thumbCache.size, bytes: thumbCache.bytes, queue: thumbQueue.length }),
    };
  }

  // --- the player ----------------------------------------------------------

  /** Start time, last seek and buffering stops, from the video element's events. */
  function createMeter(startedAt, now) {
    const m = { startMs: null, seekMs: null, stalls: 0 };
    let seekAt = null;
    let stalled = false;
    return {
      values: m,
      playing() {
        if (m.startMs == null) m.startMs = now() - startedAt;
        stalled = false;
      },
      seeking() { if (m.startMs != null) seekAt = now(); },
      seeked() {
        if (seekAt != null) m.seekMs = now() - seekAt;
        seekAt = null;
        stalled = false;
      },
      waiting() {
        // Buffering right after a seek is the seek, not a stop.
        if (m.startMs == null || seekAt != null || stalled) return;
        stalled = true;
        m.stalls += 1;
      },
    };
  }

  /** Which overlay a failed video gets. */
  function failureKind(wait, mediaErrorCode, kind) {
    if (wait.waitSecs > 0) return 'waiting';
    if (wait.playError === 'telegram_session') return 'expired';
    if (wait.playError === 'telegram_file_gone') return 'gone';
    if (wait.playError) return 'retry';
    // No Telegram error: the player itself could not decode what it got.
    if (mediaErrorCode === 3 || mediaErrorCode === 4 || mayNotPlay(kind)) return 'unsupported';
    return 'retry';
  }

  // Where each video was left, for this app run only; never written to disk.
  const watched = new Map();
  const watchedKey = (source) => `${source.chatId}:${source.messageId}`;
  function remember(source, position, duration) {
    if (!(duration > 0) || !(position > 3)) return;
    if (position >= duration * 0.95) watched.delete(watchedKey(source));
    else watched.set(watchedKey(source), { positionSec: position, durationSec: duration });
  }

  function attachPlayer({ root, source, invoke, onBack, onRelogin, onPick, timers = globalThis }) {
    const video = root.querySelector('#tpVideo');
    const stage = root.querySelector('#tpStage');
    const rail = root.querySelector('.tp-rail');
    if (!video || !stage) return () => {};
    const meter = createMeter(source.clickedAt, () => timers.performance.now());
    let ticker = null;
    let dead = false;
    let position = 0;
    let pickError = '';

    const overlay = timers.document.createElement('div');
    overlay.className = 'tg-stage-overlay hidden';
    overlay.setAttribute('role', 'status');
    stage.appendChild(overlay);
    stage.classList?.add('tg-source'); // hides subtitle/dub controls, which only work on library videos

    const paintRail = () => {
      if (!rail) return;
      const m = meter.values;
      const kv = (k, v, cls = '') => `<div class="tg-kv"><span>${k}</span><b${cls}>${v}</b></div>`;
      const srcRow = source.sourceType === 'linked' ? kv('Nguồn', 'Qua link trong chủ đề') : '';
      const urlRow = source.sourceUrl ? kv('Link gốc', esc(source.sourceUrl)) : '';
      const open = rail.querySelector?.('details')?.open ? ' open' : '';
      const scroll = rail.querySelector?.('.tg-rail-body')?.scrollTop || 0;
      const list = source.playlist?.length > 1
        ? `<div class="tg-card tg-playlist"><div class="tg-sec">Danh sách phát · ${source.playlist.length} video</div>${source.playlist.map((v, i) => `<button class="tg-opt${v.messageId === source.messageId ? ' cur' : ''}" type="button" data-tg-pick="${i}"${v.messageId === source.messageId ? ' aria-current="true"' : ''}><span>${i + 1}. ${esc(v.title)}</span></button>`).join('')}</div>`
        : '';
      rail.innerHTML = `<div class="tp-rail-head"><div class="tp-rail-title-row"><div class="tp-rail-title">Nguồn Telegram</div><button id="tpRailCollapseBtn" class="btn-ghost btn-xs" type="button" aria-label="Đóng bảng bên">Đóng ×</button></div></div>
        <div class="tg-rail-body">
          ${pickError ? `<div class="tg-error" role="alert"><div>${esc(pickError)}</div></div>` : ''}${list}<div class="tg-side-note tg-card">${kv('Nhóm', esc(source.chatName))}${kv('Chủ đề', esc(source.topicName))}${srcRow}${urlRow}${source.season ? kv('Mùa', Number(source.season)) : ''}${source.fileName ? kv('Tên tệp', esc(source.fileName)) : ''}${kv('Dung lượng', size(source.size))}${kv('Đăng ngày', dayTime(source.date))}${kv('Loại file', esc(source.kind) + (mayNotPlay(source.kind) ? ' · có thể không phát được' : ''))}</div>
          ${source.caption ? `<div class="tg-caption tg-card">${esc(source.caption)}</div>` : ''}
          <div class="tg-note tg-card">Phát trực tiếp, không lưu phim xuống máy. Rời trang phát sẽ dừng phát.</div>
          <details class="tg-card"${open}><summary>Thông số phát</summary><div class="tg-side-note">${kv('Bắt đầu phát', secsText(m.startMs))}${kv('Tua gần nhất', secsText(m.seekMs))}${kv('Số lần dừng để tải', m.startMs == null ? '—' : m.stalls)}
          <button class="btn-ghost btn-xs tg-start" type="button" data-tg-copy>Chép số đo</button></div></details>
          <button class="btn-ghost btn-xs" type="button" data-tp-back>← Quay lại danh sách Telegram</button>
        </div>`;
      const body = rail.querySelector?.('.tg-rail-body');
      if (body) body.scrollTop = scroll;
      rail.querySelectorAll?.('[data-tg-pick]').forEach((b) => b.addEventListener('click', async () => {
        pickError = '';
        paintRail();
        const failed = await onPick?.(source.playlist[Number(b.dataset.tgPick)]);
        if (dead || !failed) return;
        pickError = failed;
        paintRail();
        rail.querySelector('[role="alert"]')?.scrollIntoView?.({ block: 'nearest' }); // a long list may be scrolled past it
      }));
      rail.querySelector('[data-tg-copy]')?.addEventListener('click', () => {
        timers.navigator.clipboard?.writeText(`${source.fileName || source.title}\nBắt đầu phát: ${secsText(m.startMs)}\nTua gần nhất: ${secsText(m.seekMs)}\nSố lần dừng để tải: ${m.stalls}`);
      });
    };

    const stop = () => {
      if (ticker) timers.clearInterval(ticker);
      ticker = null;
    };
    const hide = () => {
      stop();
      overlay.className = 'tg-stage-overlay hidden';
    };
    const show = (title, desc, actions = '') => {
      overlay.className = 'tg-stage-overlay';
      overlay.innerHTML = `<div class="tg-ov-card"><div class="tg-ov-title">${title}</div><div class="tg-ov-desc">${desc}</div><div class="tg-ov-actions">${actions}</div></div>`;
    };

    const resume = () => {
      hide();
      const at = position;
      video.addEventListener('loadedmetadata', () => { video.currentTime = at; }, { once: true });
      video.load();
      video.play().catch(() => {});
    };

    const showWaiting = (secs, broken) => {
      show(`Telegram yêu cầu chờ <span class="tg-countdown" data-countdown>${clock(secs)}</span>`,
        `App tạm dừng và giữ vị trí đang xem (${clock(position)}).`,
        broken ? '<button class="btn-primary btn-xs" type="button" data-tg-act="resume" disabled>Phát tiếp</button><button class="btn-secondary btn-xs" type="button" data-tg-act="back">Quay lại danh sách</button>' : '');
    };

    const onError = async () => {
      position = video.currentTime || position;
      video.pause?.(); // the deck must not show "playing" under an error card
      const code = video.error?.code;
      const wait = await invoke('telegram_wait').catch(() => ({ waitSecs: 0, playError: 'telegram_network' }));
      if (dead) return;
      stop();
      const what = failureKind(wait, code, source.kind);
      const back = '<button class="btn-secondary btn-xs" type="button" data-tg-act="back">Quay lại danh sách</button>';
      if (what === 'waiting') {
        let left = wait.waitSecs;
        showWaiting(left, true);
        ticker = timers.setInterval(() => {
          left -= 1;
          const n = overlay.querySelector('[data-countdown]');
          if (n) n.textContent = clock(Math.max(0, left));
          if (left <= 0) {
            stop();
            const btn = overlay.querySelector('[data-tg-act="resume"]');
            if (btn) btn.disabled = false;
          }
        }, 1000);
      } else if (what === 'expired') {
        show('Phiên đăng nhập không còn hiệu lực', 'App đã xóa phiên khỏi keychain. Đăng nhập lại để xem tiếp.', '<button class="btn-primary btn-xs" type="button" data-tg-act="relogin">Đăng nhập lại</button>' + back);
      } else if (what === 'gone') {
        show('Video không còn trong nhóm', 'Tin đã bị xóa hoặc bạn không còn quyền xem.', back);
      } else if (what === 'unsupported') {
        show('App không phát được định dạng này', `Trình phát của app không mở được file ${esc(source.kind)} <b>${esc(source.fileName || source.title)}</b>. Bản thử không chuyển mã.`, back);
      } else {
        show('Mất kết nối khi đang tải', `App đã tự thử lại một lần. Vị trí đang xem được giữ ở ${clock(position)}.`, '<button class="btn-primary btn-xs" type="button" data-tg-act="resume">Thử lại</button>');
      }
    };

    // A short flood wait is held inside the stream: say why the picture stopped.
    const watchStall = () => {
      stop();
      ticker = timers.setInterval(async () => {
        const wait = await invoke('telegram_wait').catch(() => null);
        if (dead || !ticker) return;
        if (wait?.waitSecs > 0) {
          position = video.currentTime || position;
          showWaiting(wait.waitSecs, false);
        } else {
          overlay.className = 'tg-stage-overlay hidden';
        }
      }, 1000);
    };

    const listeners = {
      playing: () => { meter.playing(); hide(); paintRail(); },
      seeking: () => meter.seeking(),
      seeked: () => { meter.seeked(); paintRail(); },
      waiting: () => { meter.waiting(); paintRail(); watchStall(); },
      canplay: hide,
      error: onError,
      timeupdate: () => remember(source, video.currentTime, video.duration),
    };
    Object.entries(listeners).forEach(([k, fn]) => video.addEventListener(k, fn));
    overlay.addEventListener('click', (e) => {
      const act = e.target.closest('[data-tg-act]')?.dataset.tgAct;
      if (act === 'back') onBack();
      if (act === 'relogin') onRelogin();
      if (act === 'resume') resume();
    });
    paintRail();

    return () => {
      dead = true;
      stop();
      Object.entries(listeners).forEach(([k, fn]) => video.removeEventListener(k, fn));
      overlay.remove();
      stage.classList?.remove('tg-source');
    };
  }

  return { createController, attachPlayer, createMeter, createThumbCache, mergeVideoLists, failureKind, message, clock, size, mayNotPlay, norm, highlight, seasonOf, describe };
})();

if (typeof module !== 'undefined') module.exports = TelegramView;
