const OcrReview = (() => {
  const hanCount = (text) => (text.match(/[\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff]/g) || []).length;
  const safeTrim = (cue) => {
    const suggestion = cue.ocrReview?.suggestion;
    return Boolean(suggestion && !suggestion.locked && suggestion.kind === 'trim' && suggestion.stableFrames >= 2 && typeof suggestion.keep === 'string' && hanCount(suggestion.keep) > 3 && cue.original.includes(suggestion.keep));
  };
  const evidenceStats = (metadata) => {
    const images = Array.isArray(metadata?.images) ? metadata.images : [];
    const referencedImages = Number.isInteger(metadata?.referencedImages) ? Math.max(0, metadata.referencedImages) : images.length;
    const availableImages = Number.isInteger(metadata?.availableImages) ? Math.max(0, Math.min(metadata.availableImages, images.length)) : images.length;
    return { availableImages, referencedImages: Math.max(referencedImages, availableImages), images: images.slice(0, availableImages) };
  };
  const matches = (cue, filter) => Boolean(cue.ocrReview) && (filter === 'all' || cue.ocrReview.suggestion.kind === filter || (filter === 'noise' && cue.ocrReview.suggestion.kind === 'background'));
  const bulk = (cues) => cues.map((cue, index) => ({ cue, index })).filter(({ cue }) => safeTrim(cue) && !cue.ocrReview.decision);
  const undoEntries = (entries) => [...entries].reverse();
  const previousDecision = (history, index) => [...history].reverse().flat().find((entry) => entry.index === index);
  const isOcrSource = (source) => String(source || '').startsWith('hardsub-ocr');
  const jobCaches = (job, caches) => job.videoId ? caches.filter((cache) => cache.videoId === job.videoId && isOcrSource(cache.source)) : [];
  const hasReview = (bundle) => (bundle?.cues || []).some((cue) => cue.ocrReview && (cue.ocrReview.suggestion.kind === 'trim' || cue.ocrReview.suggestion.kind === 'uncertain' || cue.ocrReview.suggestion.kind === 'sign' || cue.ocrReview.suggestion.kind === 'background' || cue.ocrReview.suggestion.kind === 'noise'));
  const normalizeText = (text) => String(text || '').replace(/\s+/g, ' ').trim();
  const differs = (cue) => { const keep = cue.ocrReview?.suggestion?.keep; return Boolean(keep) && normalizeText(keep) !== normalizeText(cue.original); };
  const canApply = (cue) => cue.ocrReview?.suggestion?.kind === 'trim' && differs(cue);
  const duplicateLabels = { keep_first: 'Giữ #1', keep_second: 'Giữ #2', merge: 'Gộp 2 cue', keep_both: 'Giữ cả 2' };
  const isDuplicate = (cue) => cue.ocrReview?.suggestion?.kind === 'duplicate';
  const actionable = (cue) => Boolean(cue.ocrReview?.suggestion) && (isDuplicate(cue) || (['noise', 'background'].includes(cue.ocrReview.suggestion.kind) && !cue.ocrReview.suggestion.keep) || ((cue.ocrReview.suggestion.kind === 'trim' || cue.ocrReview.suggestion.kind === 'uncertain') && differs(cue)));
  const problemLabel = (cue) => isDuplicate(cue) ? 'Cue trùng lặp' : cue.ocrReview?.suggestion?.kind === 'trim' && differs(cue) ? 'Thừa ký tự' : ['noise', 'background'].includes(cue.ocrReview?.suggestion?.kind) && !cue.ocrReview.suggestion.keep ? 'Nhiễu không phải thoại' : 'Chữ sai so với frame';
  const categoryOf = (cue) => isDuplicate(cue) ? 'duplicate' : cue.ocrReview?.suggestion?.kind === 'trim' && differs(cue) ? 'trim' : ['noise', 'background'].includes(cue.ocrReview?.suggestion?.kind) && !cue.ocrReview.suggestion.keep ? 'noise' : 'mismatch';
  const reviewQueue = (cues) => cues.map((cue, index) => ({ cue, index })).filter(({ cue }) => actionable(cue)).map(({ index }) => index);
  const signCues = (cues) => cues.map((cue, index) => ({ cue, index })).filter(({ cue }) => cue.ocrReview?.suggestion?.kind === 'sign');
  const originalParts = (cue) => {
    const suggestion = cue.ocrReview?.suggestion;
    const keep = suggestion?.kind === 'trim' && suggestion.keep;
    const offset = keep ? cue.original.indexOf(keep) : -1;
    return offset < 0 ? ['', cue.original, ''] : [cue.original.slice(0, offset), keep, cue.original.slice(offset + keep.length)];
  };
  const isProtected = (cue) => Boolean(cue?.ocrReview?.suggestion?.locked);
  const nextPending = (position, queue, decisions) => { for (let index = position + 1; index < queue.length; index += 1) if (!decisions[queue[index]]) return index; return queue.length; };
  const firstPending = (queue, decisions) => nextPending(-1, queue, decisions);
  const snapshotState = (position, decisions, postponed) => ({ position, decisions: { ...decisions }, postponed: [...postponed] });
  const decisionChanges = (before, after) => [...new Set([...Object.keys(before), ...Object.keys(after)].map(Number))].filter((index) => (before[index] ?? null) !== (after[index] ?? null)).map((index) => ({ index, decision: after[index] ?? null }));
  const items = (bundle, mode) => mode === 'sign'
    ? [...(bundle.signs || []).map((cue, index) => ({ source: 'sign', index, cue })), ...signCues(bundle.cues || []).map(({ cue, index }) => ({ source: 'proposal', index, cue }))]
    : reviewQueue(bundle.cues || []).map((index) => ({ source: 'ocr', index, cue: bundle.cues[index] }));
  const key = (item) => `${item.source}:${item.index}`;
  const isAcceptedDecision = (decision) => decision === 'accepted' || decision === 'manual' || decision in duplicateLabels;
  const status = (item, saved) => item.source === 'ocr' ? (isAcceptedDecision(item.cue.ocrReview.decision) ? 'accepted' : item.cue.ocrReview.decision) || saved[key(item)] || 'pending' : saved[key(item)] || (item.source === 'proposal' && item.cue.ocrReview.decision) || 'pending';
  const counts = (list, saved) => list.reduce((result, item) => { result[status(item, saved)] += 1; return result; }, { pending: 0, accepted: 0, kept: 0, deferred: 0 });
  const filtered = (list, saved, filter) => list.filter((item) => status(item, saved) === filter);
  const jumpIndex = (value, length) => /^\d+$/.test(String(value)) && Number(value) >= 1 && Number(value) <= length ? Number(value) - 1 : -1;
  const charDiffHtml = (beforeText, afterText, escapeFn) => {
    const a = [...String(beforeText || '')];
    const b = [...String(afterText || '')];
    const n = a.length, m = b.length;
    if (n * m > 40000) {
      return { beforeHtml: escapeFn(beforeText), afterHtml: escapeFn(afterText), changedChars: Math.max(n, m) };
    }
    const dp = Array.from({ length: n + 1 }, () => new Uint16Array(m + 1));
    for (let i = n - 1; i >= 0; i -= 1) {
      for (let j = m - 1; j >= 0; j -= 1) {
        dp[i][j] = a[i] === b[j] ? 1 + dp[i + 1][j + 1] : Math.max(dp[i + 1][j], dp[i][j + 1]);
      }
    }
    let i = 0, j = 0, beforeHtml = '', afterHtml = '', delBuf = '', addBuf = '', changedChars = 0;
    const flushDel = () => { if (delBuf) { beforeHtml += `<span class="diff-del">${escapeFn(delBuf)}</span>`; changedChars += [...delBuf].length; delBuf = ''; } };
    const flushAdd = () => { if (addBuf) { afterHtml += `<span class="diff-add">${escapeFn(addBuf)}</span>`; addBuf = ''; } };
    while (i < n || j < m) {
      if (i < n && j < m && a[i] === b[j]) {
        flushDel(); flushAdd();
        const ch = escapeFn(a[i]);
        beforeHtml += ch; afterHtml += ch;
        i += 1; j += 1;
      } else if (j < m && (i === n || dp[i][j + 1] >= dp[i + 1][j])) {
        addBuf += b[j]; j += 1;
      } else {
        delBuf += a[i]; i += 1;
      }
    }
    flushDel(); flushAdd();
    return { beforeHtml, afterHtml, changedChars };
  };
  const resolveViewState = (opts = {}) => (opts?.mode === 'history' || opts?.initialState === 'history' || opts?.initialState === '5') ? 'history' : 'list';
  const historyCategoryOf = (action) => {
    if (action === 'manual' || action === 'edit_sign') return 'manual';
    if (action === 'merge' || action === 'keep_first' || action === 'keep_second' || action === 'merged') return 'merge';
    if (action === 'delete' || action === 'deleted' || action === 'reject_sign') return 'delete';
    if (action === 'keep' || action === 'kept') return 'keep';
    return 'trim';
  };
  const historyActionLabel = (action, category) => {
    if (action === 'approve_sign') return 'Duyệt chữ cảnh';
    if (action === 'reject_sign') return 'Bỏ chữ cảnh';
    if (action === 'edit_sign') return 'Sửa chữ cảnh';
    if (category === 'manual') return 'Sửa tay';
    if (category === 'merge') return 'Gộp 2 cue';
    if (category === 'delete') return 'Xoá cue';
    if (category === 'keep') return 'Giữ nguyên';
    return action === 'replace' ? 'Sửa theo OCR' : 'Bỏ ký tự thừa';
  };
  const summarizeHistory = (bundle) => {
    const cues = Array.isArray(bundle?.cues) ? bundle.cues : [];
    const rawHistory = Array.isArray(bundle?.ocrReviewHistory) ? bundle.ocrReviewHistory : [];
    const hasDetailedHistory = rawHistory.length > 0;
    const loggedEntries = [];
    const stats = { applied: 0, merged: 0, deleted: 0, manual: 0 };
    cues.forEach((cue, index) => {
      const decision = cue?.ocrReview?.decision;
      if (!decision) return;
      if (decision === 'accepted' || decision === 'replace') stats.applied += 1;
      else if (decision === 'merge' || decision === 'keep_first' || decision === 'keep_second' || decision === 'merged') stats.merged += 1;
      else if (decision === 'delete' || decision === 'deleted') stats.deleted += 1;
      else if (decision === 'manual') stats.manual += 1;
      loggedEntries.push({ index, cue, decision });
    });

    const entries = [];
    const keptEntries = [];
    const touchedAfterIndices = new Set();

    if (hasDetailedHistory) {
      rawHistory.forEach((h, idx) => {
        const category = historyCategoryOf(h?.action);
        const cueIdx = h?.cueIndexAfter ?? h?.cueIndexBefore ?? idx;
        if (Number.isInteger(h?.cueIndexAfter)) touchedAfterIndices.add(h.cueIndexAfter);
        const item = {
          historyKey: `h:${idx}:${cueIdx}`,
          id: cueIdx + 1,
          action: h?.action || category,
          category,
          actionLabel: historyActionLabel(h?.action, category),
          source: h?.source || bundle?.source || 'hardsub-ocr',
          editedAt: h?.editedAt || '',
          startMs: h?.startMsAfter ?? h?.startMsBefore ?? 0,
          endMs: h?.endMsAfter ?? h?.endMsBefore ?? 0,
          originalBefore: h?.originalBefore ?? '',
          originalAfter: category === 'delete' ? null : (h?.originalAfter ?? ''),
          translatedBefore: h?.translatedBefore ?? '',
          translatedAfter: category === 'delete' ? (h?.translatedBefore ?? '') : (h?.translatedAfter ?? h?.translatedBefore ?? ''),
          mergedFrom: Array.isArray(h?.mergedFrom)
            ? h.mergedFrom.map((m) => ({
                id: (m?.cueIndex ?? 0) + 1,
                startMs: m?.startMs ?? 0,
                endMs: m?.endMs ?? 0,
                original: m?.original ?? '',
                translated: m?.translated ?? '',
              }))
            : [],
          reason: h?.reason || '',
          hasBeforeText: true,
        };
        if (category === 'keep') keptEntries.push(item);
        else entries.push(item);
      });
    } else {
      cues.forEach((cue, index) => {
        const decision = cue?.ocrReview?.decision;
        if (!decision) return;
        const category = historyCategoryOf(decision);
        if (category === 'keep') return;
        touchedAfterIndices.add(index);
        entries.push({
          historyKey: `legacy:${index}`,
          id: index + 1,
          action: decision,
          category,
          actionLabel: historyActionLabel(decision, category),
          source: bundle?.source || 'hardsub-ocr',
          editedAt: '',
          startMs: cue?.startMs ?? 0,
          endMs: cue?.endMs ?? 0,
          originalBefore: null,
          originalAfter: category === 'delete' ? null : (cue?.original || ''),
          translatedBefore: '',
          translatedAfter: cue?.translated || '',
          mergedFrom: [],
          reason: cue?.ocrReview?.suggestion?.reason || '',
          hasBeforeText: false,
        });
      });
    }

    const counts = {
      all: entries.length,
      trim: entries.filter((e) => e.category === 'trim').length,
      manual: entries.filter((e) => e.category === 'manual').length,
      merge: entries.filter((e) => e.category === 'merge').length,
      delete: entries.filter((e) => e.category === 'delete').length,
    };

    const unchangedSamples = [];
    for (const k of keptEntries) {
      if (unchangedSamples.length >= 10) break;
      unchangedSamples.push(k);
    }
    for (let i = 0; i < cues.length && unchangedSamples.length < 10; i += 1) {
      if (touchedAfterIndices.has(i)) continue;
      const cue = cues[i];
      unchangedSamples.push({
        historyKey: `keep:${i}`,
        id: i + 1,
        action: 'keep',
        category: 'keep',
        actionLabel: 'Giữ nguyên',
        source: bundle?.source || 'hardsub-ocr',
        editedAt: '',
        startMs: cue?.startMs ?? 0,
        endMs: cue?.endMs ?? 0,
        originalBefore: cue?.original || '',
        originalAfter: cue?.original || '',
        translatedBefore: cue?.translated || '',
        translatedAfter: cue?.translated || '',
        mergedFrom: [],
        reason: '',
        hasBeforeText: true,
      });
    }

    const activeChangedCount = entries.filter((e) => e.category !== 'delete').length;
    const unchangedTotal = Math.max(0, cues.length - activeChangedCount);
    const latestEditedAt = rawHistory.reduce((latest, item) => {
      const t = String(item?.editedAt || '');
      return t > latest ? t : latest;
    }, '');

    const rawSource = bundle?.source || 'hardsub-ocr';
    const formattedSource = typeof SubtitleSource !== 'undefined'
      ? SubtitleSource.formatSourceLabel(rawSource).label
      : rawSource;

    return {
      origCount: cues.length,
      source: rawSource,
      ocrEngine: bundle?.ocrEngine || null,
      sourceLabel: formattedSource,
      loggedEntries,
      stats,
      hasDetailedHistory,
      isLegacy: !hasDetailedHistory && entries.length > 0,
      entries,
      counts,
      unchangedTotal,
      unchangedSamples,
      latestEditedAt,
    };
  };
  const filterHistoryEntries = (entries, opts = {}) => {
    const { filter = 'all', query = '', showUnchanged = false, unchangedSamples = [] } = opts;
    let pool = showUnchanged && filter === 'all' ? [...entries, ...unchangedSamples] : [...entries];
    if (filter !== 'all') {
      pool = pool.filter((item) => item.category === filter);
    }
    const q = String(query || '').trim().toLowerCase();
    if (q) {
      const qNum = q.replace(/^#/, '');
      pool = pool.filter((item) =>
        String(item.id).includes(qNum) ||
        String(item.originalBefore || '').toLowerCase().includes(q) ||
        String(item.originalAfter || '').toLowerCase().includes(q) ||
        String(item.translatedBefore || '').toLowerCase().includes(q) ||
        String(item.translatedAfter || '').toLowerCase().includes(q)
      );
    }
    return pool;
  };
  const findHistoryJumpTarget = (entries, rawQuery) => {
    const digits = String(rawQuery || '').trim().replace(/^#/, '');
    if (!/^\d+$/.test(digits)) return null;
    const targetId = Number(digits);
    const match = entries.find((item) => item.id === targetId || item.mergedFrom?.some((m) => m.id === targetId));
    return match ? match.historyKey : null;
  };
  const computeContainedImageRect = (containerW, containerH, naturalW, naturalH) => {
    const cw = Math.max(0, Number(containerW) || 0);
    const ch = Math.max(0, Number(containerH) || 0);
    const nw = Number(naturalW) || 0;
    const nh = Number(naturalH) || 0;
    if (!cw || !ch) return { left: 0, top: 0, width: 0, height: 0 };
    if (nw <= 0 || nh <= 0) return { left: 0, top: 0, width: cw, height: ch };
    const scale = Math.min(cw / nw, ch / nh);
    const width = nw * scale;
    const height = nh * scale;
    return {
      left: (cw - width) * 0.5,
      top: (ch - height) * 0.5,
      width,
      height,
    };
  };
  const computeSignBoxStyle = (imageRect, sign = {}) => {
    const pct = (value, fallback) => {
      const n = Number(value);
      return Number.isFinite(n) ? Math.max(0, Math.min(100, n)) : fallback;
    };
    const xPct = pct(sign.xPct, 10);
    const yPct = pct(sign.yPct, 10);
    const wPct = Math.min(pct(sign.wPct, 15), 100 - xPct);
    const hPct = Math.min(pct(sign.hPct, 8), 100 - yPct);
    const rTop = Number(imageRect?.top) || 0;
    const rHeight = Number(imageRect?.height) || 0;
    const boxTop = rTop + (rHeight * yPct) / 100;
    return {
      leftPct: xPct,
      topPct: yPct,
      widthPct: wPct,
      heightPct: hPct,
      flipLabelBelow: boxTop < 22,
    };
  };
  const legacySignFrame = (cue) => cue.evidenceMs == null && Number(cue.endMs) - Number(cue.startMs) === 1200;
  const signEvidenceTime = (cue) => cue.evidenceMs ?? (legacySignFrame(cue) ? cue.startMs : Math.floor((cue.startMs + cue.endMs) / 2));
  const signPreviewTime = (cue, index) => {
    const duration = Math.max(0, Number(cue.endMs) - Number(cue.startMs));
    return Number(cue.startMs) + Math.min(Math.max(0, duration - 1), Math.floor(duration * index / 4));
  };

  // --- Chữ cảnh grouping (YTCL-211): pure helpers, no DOM/staged/history access. ---
  const normSignText = (text) => String(text || '').trim();
  // Groups pending, non-split sign items by identical original text. Approved/rejected cues
  // (statusOf !== 'pending') and manually split-out keys are never grouped, so they are
  // untouched by any group action. Singletons (no duplicate original left) are dropped.
  const groupSignItems = (signItems, statusOf, splitKeys = new Set()) => {
    const map = new Map();
    for (const item of signItems) {
      if (statusOf(item) !== 'pending' || splitKeys.has(key(item))) continue;
      const k = normSignText(item.cue.original);
      if (!map.has(k)) map.set(k, []);
      map.get(k).push(item);
    }
    for (const [k, arr] of map) if (arr.length < 2) map.delete(k);
    return map;
  };
  // A group "conflicts" when two or more of its members already carry different non-empty
  // translations (nothing to do with whatever is currently being typed into the shared field).
  const signTranslationConflict = (members) => {
    const distinct = [...new Set(members.map((m) => normSignText(m.cue.translated)).filter(Boolean))];
    return { conflict: distinct.length >= 2, distinct };
  };
  // The one translation every member of a group must end up with when the shared field is empty:
  // the single distinct non-empty translation already on a member (else '' = let AI translate once).
  const sharedSignTranslation = (members) => {
    const { distinct } = signTranslationConflict(members);
    return distinct.length === 1 ? distinct[0] : '';
  };
  // Same population as the existing "Duyệt mục tin cậy cao" (conf >= threshold, pending),
  // minus every member of a conflicted group (split a cue out first to free it from that rule).
  const reliableSignTargets = (signItems, statusOf, splitKeys = new Set(), threshold = 0.85) => {
    const groups = groupSignItems(signItems, statusOf, splitKeys);
    const conflicted = new Set();
    for (const [k, members] of groups) if (signTranslationConflict(members).conflict) conflicted.add(k);
    return signItems.filter((item) => statusOf(item) === 'pending' && Number(item.cue.confidence || 0) >= threshold && !conflicted.has(normSignText(item.cue.original)));
  };
  // Approves one cue on its own: `draft` is the text in its own field (undefined = never typed,
  // '' = cleared on purpose, so AI translates it on save).
  const signApproveChange = ({ index, cue }, draft) => {
    const translated = normSignText(draft ?? cue.translated);
    const action = translated !== normSignText(cue.translated) ? 'edit_sign' : 'approve_sign';
    return { action, cueIndex: index, expectedStartMs: cue.startMs, expectedOriginal: cue.original, original: cue.original, translated };
  };
  // Only approved signs without a translation go to AI; a split cue's own text is never replaced.
  const signsNeedingTranslation = (changes) => changes.filter((c) => ['approve_sign', 'edit_sign'].includes(c.action) && !normSignText(c.translated));
  // Staged changes for "Duyệt mục tin cậy cao": cues of a duplicate group take the group's one
  // translation (same rule as "Duyệt cả N"); lone cues keep their own.
  const reliableSignChanges = (signItems, statusOf, splitKeys = new Set(), splitDrafts = {}, groupDrafts = {}, threshold = 0.85) => {
    const groups = groupSignItems(signItems, statusOf, splitKeys);
    return reliableSignTargets(signItems, statusOf, splitKeys, threshold).map((item) => {
      const group = splitKeys.has(key(item)) ? null : groups.get(normSignText(item.cue.original));
      const draft = group ? normSignText(groupDrafts[normSignText(item.cue.original)]) || sharedSignTranslation(group) : splitDrafts[key(item)];
      return { key: key(item), index: item.index, change: signApproveChange(item, draft) };
    });
  };
  // Builds the same staged-change shape the single-cue approve/reject handlers already use
  // (action/cueIndex/expectedStartMs/expectedOriginal/original/translated) for every member of
  // a group action. Never touches startMs/xPct/queueIdentity/etc — those stay on the cue.
  const groupSignChanges = (members, kind, draftTranslation = '') => {
    const draft = normSignText(draftTranslation);
    const shared = sharedSignTranslation(members);
    return members.map((item) => {
      const cue = item.cue;
      if (kind === 'reject') {
        return { key: key(item), index: item.index, change: { action: 'reject_sign', cueIndex: item.index, expectedStartMs: cue.startMs, expectedOriginal: cue.original, original: cue.original, translated: '' } };
      }
      const translated = draft || shared;
      const action = translated !== (cue.translated || '') ? 'edit_sign' : 'approve_sign';
      return { key: key(item), index: item.index, change: { action, cueIndex: item.index, expectedStartMs: cue.startMs, expectedOriginal: cue.original, original: cue.original, translated } };
    });
  };
  // Dedupe identical original strings before a batch AI-translate call so every cue of a group
  // gets the exact same translated string back, instead of one LLM call per cue (which the
  // backend does not guarantee to answer identically for the same input).
  const dedupeTranslateBatch = (texts) => {
    const uniqueTexts = [];
    const seen = new Map();
    const mapBack = texts.map((text) => {
      if (seen.has(text)) return seen.get(text);
      const idx = uniqueTexts.length;
      uniqueTexts.push(text);
      seen.set(text, idx);
      return idx;
    });
    return { uniqueTexts, mapBack };
  };
  // Reverts exactly one history entry's staged keys to their prior value, regardless of whether
  // later unrelated entries exist in the history array (used by "Hoàn tác nhóm").
  const applyUndoEntry = (stagedObj, entry) => {
    for (const k of entry.keys) {
      if (entry.prev[k]) stagedObj[k] = entry.prev[k];
      else delete stagedObj[k];
    }
  };

  // "Hoàn tác nhóm": revert one history entry by id and strip its keys from the later entries, so a
  // later generic undo cannot bring back a state that sat on top of the undone group action.
  const undoHistoryEntry = (stagedObj, history, id) => {
    const idx = history.findIndex((entry) => entry.id === id);
    if (idx < 0) return null;
    const [entry] = history.splice(idx, 1);
    applyUndoEntry(stagedObj, entry);
    const gone = new Set(entry.keys);
    for (let i = history.length - 1; i >= idx; i--) {
      const later = history[i];
      later.keys = later.keys.filter((k) => !gone.has(k));
      for (const k of gone) delete later.prev[k];
      if (!later.keys.length) history.splice(i, 1);
    }
    return entry;
  };

  return { duplicateLabels, isDuplicate, hanCount, safeTrim, differs, canApply, actionable, problemLabel, categoryOf, evidenceStats, matches, bulk, undoEntries, previousDecision, isOcrSource, jobCaches, hasReview, reviewQueue, signCues, originalParts, isProtected, nextPending, firstPending, snapshotState, decisionChanges, items, key, status, counts, filtered, jumpIndex, charDiffHtml, resolveViewState, summarizeHistory, filterHistoryEntries, findHistoryJumpTarget, computeContainedImageRect, computeSignBoxStyle, legacySignFrame, signEvidenceTime, signPreviewTime, normSignText, groupSignItems, signTranslationConflict, reliableSignTargets, groupSignChanges, sharedSignTranslation, reliableSignChanges, signApproveChange, signsNeedingTranslation, dedupeTranslateBatch, applyUndoEntry, undoHistoryEntry };
})();

if (typeof module !== 'undefined') module.exports = OcrReview;

if (typeof document !== 'undefined') {
  const panel = document.getElementById('ocrReviewPanel');
  let fileName, bundle, filter, viewState, renderedViewState, currentKey, staged, history, busy, message, opener, zoomTrigger, token;
  let previewFilter = 'all', previewSearch = '', saveError = '', backups = [], backupLimit = null, pendingBackupAction = null;
  let hideDecorativeSigns = true, signOverlayPreview = false;
  let signPreviewClient = null, signPreviewTimer = null, signPreviewVersion = 0;
  let onlyPending = false, visibleKeys = [];
  let listScrollTop = 0, listFilter, listOnlyPending, openedKey;
  let bulkMenuOpen = false;
  let historyFilter = 'all', historySearch = '', historyJumpInput = '', historyJumpKey = null, historyShowUnchanged = false, historyExpandInitialized = false, historyExpandAll = false, historyRenderCap = 50;
  const historyExpandedKeys = new Set();
  // Chữ cảnh grouping (YTCL-211): view-only state, never written to the sub file.
  let signSplitKeys = new Set(); // keys manually split out of their group ("Tách khỏi nhóm")
  let signSplitDrafts = {}; // key of a split cue -> its own translation draft text
  let signGroupDrafts = {}; // groupKey (trimmed original) -> shared translation draft text
  let signGroupToggles = new Map(); // toggle id -> explicit expand/collapse override
  let signGroupSeq = 0;
  const formatBytes = (bytes) => {
    const n = Math.max(0, Number(bytes) || 0);
    if (n < 1024) return `${n} B`;
    if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
    return `${(n / (1024 * 1024)).toFixed(2)} MB`;
  };
  const formatBackupTime = (raw) => {
    const str = String(raw || '').trim();
    if (!str) return '—';
    const d = new Date(str);
    if (!Number.isNaN(d.getTime())) {
      const dd = String(d.getDate()).padStart(2, '0');
      const mm = String(d.getMonth() + 1).padStart(2, '0');
      const hh = String(d.getHours()).padStart(2, '0');
      const mi = String(d.getMinutes()).padStart(2, '0');
      return `${dd}/${mm} ${hh}:${mi}`;
    }
    return str;
  };
  const formatBackupSource = (source) => {
    const s = String(source || '').toLowerCase();
    if (!s || s === 'unknown') return 'Bản sao lưu';
    if (s.includes('ocr')) return 'Trước sửa OCR';
    if (s.includes('whisper')) return 'Trước Whisper';
    return String(source);
  };
  const evidenceCache = new Map();
  const signFrameAttempts = new Map();
  const pad3 = (n) => String(Math.max(1, Number(n) || 1)).padStart(3, '0');
  const time = (ms) => {
    const value = Math.max(0, Number(ms) || 0);
    const seconds = Math.floor(value / 1000);
    return `${String(Math.floor(seconds / 3600)).padStart(2, '0')}:${String(Math.floor(seconds / 60) % 60).padStart(2, '0')}:${String(seconds % 60).padStart(2, '0')}.${String(value % 1000).padStart(3, '0')}`;
  };
  const shortTime = (ms) => {
    const full = time(ms);
    return full.startsWith('00:') ? full.slice(3) : full;
  };
  const groupTime = (ms) => time(ms).slice(0, -2); // HH:MM:SS.s as in the approved mockup
  const fmtCount = (n) => String(Math.max(0, Number(n) || 0)).replace(/\B(?=(\d{3})+(?!\d))/g, '.');
  const escape = (val) => (typeof escapeHtml === 'function' ? escapeHtml(val) : String(val ?? '').replace(/[&<>"']/g, (char) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[char])));

  const evidenceUrl = (file) => {
    if (!evidenceCache.has(file)) {
      evidenceCache.set(file, invoke('get_ocr_evidence_image', { fileName, videoId: bundle.videoId, evidenceFile: file }).catch((error) => {
        evidenceCache.delete(file);
        throw error;
      }));
    }
    return evidenceCache.get(file);
  };

  const recoverSignFrame = (index, cue, position = 'middle') => {
    const at = position.startsWith('preview') ? OcrReview.signPreviewTime(cue, Number(position.slice(7))) : OcrReview.signEvidenceTime(cue);
    const key = `sign-frame:${index}:${at}`;
    if (!evidenceCache.has(key)) {
      const count = signFrameAttempts.get(index) || 0;
      const evidenceKey = `sign-frame:${index}:${OcrReview.signEvidenceTime(cue)}`;
      const limit = position.startsWith('preview') && key !== evidenceKey && !evidenceCache.has(evidenceKey) ? 4 : 5;
      if (count >= limit) return Promise.reject(new Error('Đã đạt giới hạn 5 frame'));
      signFrameAttempts.set(index, count + 1);
      const pending = invoke('recover_ocr_frame', { fileName, videoId: bundle.videoId, source: 'sign', index, position }).catch((error) => {
        if (evidenceCache.get(key) === pending) {
          evidenceCache.delete(key);
          signFrameAttempts.set(index, Math.max(0, (signFrameAttempts.get(index) || 1) - 1));
        }
        throw error;
      });
      evidenceCache.set(key, pending);
    }
    return evidenceCache.get(key);
  };

  const setSignFrameTime = (img, at) => {
    if (img.dataset) img.dataset.signFrameMs = String(at);
    const viewport = img.closest?.('.frame-viewport');
    const label = viewport?.querySelector('[data-sign-frame-time]');
    const zoom = viewport?.querySelector('[data-zoom]');
    if (label) label.textContent = `Frame @ ${time(at)}`;
    if (zoom) { zoom.dataset.at = String(at); zoom.dataset.zoom = ''; }
  };

  const closeZoom = () => {
    const overlay = document.getElementById('ocrZoomOverlay');
    if (!overlay || overlay.classList.contains('hidden')) return false;
    overlay.classList.add('hidden');
    document.getElementById('ocrZoomImage')?.removeAttribute('src');
    if (zoomTrigger?.isConnected) zoomTrigger.focus();
    zoomTrigger = null;
    return true;
  };

  const focusActivity = (open) => {
    const view = document.getElementById('viewActivity');
    if (!view) return;
    view.classList.toggle('ocr-review-open', open);
    for (const selector of ['#quickSaveForm', '.sync-bar', '.filter-bar', '#jobsList', '#activityHint', '#setupBanner']) {
      view.querySelector(selector)?.classList.toggle('hidden', open);
    }
    document.querySelector('.tabs')?.classList.toggle('hidden', open);
  };

  const allSigns = () => {
    if (!bundle || !Array.isArray(bundle.signs)) return [];
    return bundle.signs.map((sign, index) => ({ source: 'sign', index, cue: sign }));
  };

  const signStatusOf = (item) => {
    const k = OcrReview.key(item);
    const st = staged[k];
    if (st?.action === 'approve_sign' || st?.action === 'edit_sign') return 'approved';
    if (st?.action === 'reject_sign') return 'rejected';
    return item.cue.reviewStatus || 'approved';
  };

  // Live groups of pending, non-split sign cues sharing identical original text (YTCL-211).
  const activeSignGroups = () => OcrReview.groupSignItems(allSigns(), signStatusOf, signSplitKeys);

  const allItems = () => {
    if (!bundle) return [];
    const cues = bundle.cues || [];
    return cues
      .map((cue, index) => ({ source: 'ocr', index, cue }))
      .filter(({ cue }) => OcrReview.actionable(cue) || Boolean(cue.ocrReview?.decision));
  };

  const itemStatus = (item) => {
    const k = OcrReview.key(item);
    if (staged[k]) {
      return staged[k].action === 'deferred' ? 'deferred' : 'decided';
    }
    return item.cue.ocrReview?.decision ? 'decided' : 'pending';
  };

  const isPending = (item) => itemStatus(item) === 'pending' || itemStatus(item) === 'deferred';

  const filterItems = (items, activeFilter) => {
    if (activeFilter === 'pending') return items.filter(isPending);
    if (activeFilter === 'decided') return items.filter((it) => itemStatus(it) === 'decided');
    if (activeFilter === 'mismatch' || activeFilter === 'duplicate' || activeFilter === 'noise') {
      return items.filter((it) => OcrReview.categoryOf(it.cue) === activeFilter || (activeFilter === 'mismatch' && OcrReview.categoryOf(it.cue) === 'trim'));
    }
    return items;
  };

  const activeItems = (items, signs) => filter === 'sign'
      ? signs.filter((item) => !(hideDecorativeSigns && item.cue.kind === 'decorative'))
      : filterItems(items, filter);
  const pendingItem = (item) => item.source === 'sign' ? signStatusOf(item) === 'pending' : isPending(item);

  const visibleItems = (items, signs) => {
    const grouped = ['duplicate', 'noise', 'mismatch', 'sign'].includes(filter);
    const pool = activeItems(items, signs);
    if (!grouped) return pool;
    return pool.filter((item) => !onlyPending || pendingItem(item))
      .sort((left, right) => Number(pendingItem(right)) - Number(pendingItem(left)) || (Number(left.cue.startMs) || 0) - (Number(right.cue.startMs) || 0) || left.index - right.index);
  };

  const changesConflict = (a, b) => {
    if (a.cueIndex === b.cueIndex) return true;
    const conflicts = (merge, other) => {
      if (!['merge', 'keep_first', 'keep_second'].includes(merge.action) || other.cueIndex !== merge.cueIndex - 1) return false;
      const keepsPrevious = merge.action === 'keep_first' || (merge.action === 'merge' && merge.keepIndex === other.cueIndex);
      return !((['replace', 'manual'].includes(other.action) && (merge.action === 'merge' || keepsPrevious)) || (other.action === 'keep' && keepsPrevious) || (other.action === 'delete' && !keepsPrevious) || (other.action === 'merge' && merge.action === 'merge'));
    };
    return conflicts(a, b) || conflicts(b, a);
  };

  const batchCandidates = (items, kind) => {
    if (kind === 'replace') {
      const pending = filterItems(items, 'mismatch').filter(isPending);
      const candidates = items.filter((item) => isPending(item) && OcrReview.categoryOf(item.cue) !== 'duplicate' && OcrReview.differs(item.cue));
      return { candidates, excluded: pending.filter((item) => !candidates.includes(item)).length };
    }
    const changes = Object.values(staged).filter((change) => change.action !== 'deferred');
    const occupied = new Set();
    if (kind === 'duplicate') {
      for (const change of changes) {
        if (['merge', 'keep_first', 'keep_second'].includes(change.action)) {
          occupied.add(change.cueIndex - 1);
          occupied.add(change.cueIndex);
        }
      }
    }
    const candidates = [];
    let excluded = 0;
    for (const item of filterItems(items, kind).filter(isPending)) {
      const { cue, index } = item;
      const suggestion = cue.ocrReview?.suggestion;
      if (!suggestion) { excluded += 1; continue; }
      if (kind === 'noise' && (suggestion.keep || OcrReview.hanCount(cue.original) >= 2 || !['noise', 'background'].includes(suggestion.kind))) {
        excluded += 1;
        continue;
      }
      const indexes = kind === 'duplicate' ? [index - 1, index] : [index];
      const previous = bundle.cues[index - 1];
      const proposed = kind === 'duplicate'
        ? { action: 'merge', cueIndex: index, keepIndex: previous && cue.original.length < previous.original.length ? index - 1 : index }
        : { action: 'delete', cueIndex: index };
      if ((kind === 'duplicate' && !previous) || indexes.some((i) => occupied.has(i)) || changes.some((change) => changesConflict(proposed, change))) {
        excluded += 1;
        continue;
      }
      indexes.forEach((i) => occupied.add(i));
      candidates.push(item);
    }
    return { candidates, excluded };
  };

  const badgeHtml = (cue) => {
    const cat = OcrReview.categoryOf(cue);
    if (cat === 'duplicate') return '<span class="sub-badge sub-badge-duplicate">Cue trùng lặp</span>';
    if (cat === 'noise' || cat === 'trim') return `<span class="sub-badge sub-badge-noise">${escape(OcrReview.problemLabel(cue))}</span>`;
    return '<span class="sub-badge sub-badge-mismatch">Chữ sai so với frame</span>';
  };

  const computeStats = (items) => {
    let pending = 0, mismatch = 0, duplicate = 0, noise = 0, decided = 0;
    for (const item of items) {
      const cat = OcrReview.categoryOf(item.cue);
      if (cat === 'mismatch' || cat === 'trim') mismatch += 1;
      else if (cat === 'duplicate') duplicate += 1;
      else if (cat === 'noise') noise += 1;
      if (itemStatus(item) === 'decided') decided += 1;
      else pending += 1;
    }
    const stagedList = Object.values(staged);
    const replaceCount = stagedList.filter((c) => c.action === 'replace').length;
    const mergeCount = stagedList.filter((c) => c.action === 'merge' || c.action === 'keep_first' || c.action === 'keep_second').length;
    const deleteCount = stagedList.filter((c) => c.action === 'delete').length;
    const manualCount = stagedList.filter((c) => c.action === 'manual').length;
    return {
      total: items.length,
      pending,
      mismatch,
      duplicate,
      noise,
      decided,
      stagedCount: stagedList.filter((c) => c.action !== 'deferred').length,
      replaceCount,
      mergeCount,
      deleteCount,
      manualCount,
    };
  };

  const findItem = (items, keyStr) => items.find((it) => OcrReview.key(it) === keyStr) || items[0] || null;

  const scheduleSignPreview = () => {
    clearTimeout(signPreviewTimer);
    const version = ++signPreviewVersion;
    signPreviewClient?.stopWorker?.();
    const stage = panel.querySelector('[data-sign-stage]');
    const box = stage?.querySelector('.sign-overlay-sim');
    const img = panel.querySelector('[data-frame-source="sign"]');
    if (!signOverlayPreview || !stage || !box || !img) return;
    stage.querySelector('[data-sign-patch]')?.remove();
    stage.querySelectorAll?.('.sign-vertical-plate').forEach((element) => element.remove());
    stage.querySelectorAll?.('[data-vertical-patch]').forEach((element) => element.remove());
    const item = allSigns().find((entry) => OcrReview.key(entry) === currentKey);
    const text = panel.querySelector('#sign-edit-vi')?.value?.trim() || '';
    const vertical = item && img.naturalWidth && img.naturalHeight && Number(item.cue.hPct) * img.naturalHeight > Number(item.cue.wPct) * img.naturalWidth * 1.3 && window.SignBlend?.layoutVerticalSigns;
    const renderVertical = (at, patches = new Map()) => {
      box.style.display = 'none';
      const notice = panel.querySelector('[data-sign-motion-status]');
      if (!img.naturalWidth || !stage.clientWidth || !stage.clientHeight || !Number.isFinite(at)) return;
      stage.querySelectorAll?.('.sign-vertical-plate, [data-vertical-patch]').forEach((element) => element.remove());
      const active = allSigns().filter((entry) => Number(entry.cue.startMs) <= at && at <= Number(entry.cue.endMs));
      const selected = active.filter((entry) => {
        const current = OcrReview.key(entry) === currentKey;
        return signStatusOf(entry) !== 'rejected' && (current || signStatusOf(entry) === 'approved') && String(current ? text : (staged[OcrReview.key(entry)]?.translated ?? entry.cue.translated ?? '')).trim();
      }).map((entry) => ({ ...entry.cue, translated: OcrReview.key(entry) === currentKey ? text : (staged[OcrReview.key(entry)]?.translated ?? entry.cue.translated) }));
      const blocked = active.filter((entry) => !selected.some((cue) => cue === entry.cue || (cue.xPct === entry.cue.xPct && cue.yPct === entry.cue.yPct)))
        .map(({ cue }) => ({ left: cue.xPct * stage.clientWidth / 100, top: cue.yPct * stage.clientHeight / 100, width: cue.wPct * stage.clientWidth / 100, height: cue.hPct * stage.clientHeight / 100 }));
      for (const patch of patches.values()) {
        for (const region of patch.metrics?.forbiddenRegions || []) {
          const sx = stage.clientWidth / 640, sy = stage.clientHeight / Math.round(640 * img.naturalHeight / img.naturalWidth), gap = stage.clientWidth * 4 / 1280;
          blocked.push({ left: region.left * sx - gap, top: region.top * sy - gap, width: region.width * sx + 2 * gap, height: region.height * sy + 2 * gap });
        }
      }
      if (bundle?.hardsubBox) {
        const h = bundle.hardsubBox;
        blocked.push({ left: Number(h.leftPct ?? 0) * stage.clientWidth / 100, top: (100 - Number(h.bottomPct ?? 0) - Number(h.heightPct ?? 0)) * stage.clientHeight / 100, width: Number(h.widthPct ?? 100) * stage.clientWidth / 100, height: Number(h.heightPct ?? 0) * stage.clientHeight / 100 });
      }
      const context = document.createElement('canvas').getContext('2d');
      const measure = (value, size, font, style) => { context.font = `${style === 'brush' ? 400 : 700} ${size}px ${font}`; return context.measureText(value).width; };
      const selectedFont = panel.querySelector('#sign-edit-font')?.value || 'auto';
      const verticalWithOverride = selected.map((cue) => cue.xPct === item?.cue?.xPct && cue.yPct === item?.cue?.yPct ? { ...cue, fontOverride: selectedFont } : cue);
      const resolveStyle = (cue) => patches.get(`${cue.xPct}:${cue.yPct}`)?.metrics?.inferredFont || cue.fontStyle || 'sans';
      const layouts = window.SignBlend.layoutVerticalSigns(verticalWithOverride, stage.clientWidth, stage.clientHeight, blocked, measure, resolveStyle);
      window.SignBlend.appendVerticalSigns(stage, layouts, 0, 0, (cue) => patches.get(`${cue.xPct}:${cue.yPct}`), stage.clientWidth, stage.clientHeight);
      if (notice) notice.textContent = layouts.some((entry) => entry.fallback || !patches.has(`${entry.cue.xPct}:${entry.cue.yPct}`)) ? 'Dùng hộp che cho chữ dọc.' : '';
      return selected;
    };
    if (vertical) renderVertical(Number(img.dataset.signFrameMs));
    box.style.display = !vertical && item && signStatusOf(item) !== 'rejected' && text ? '' : 'none';
    box.textContent = text;
    if (!vertical && item && typeof window !== 'undefined' && window.SignBlend?.pickFontFamily) {
      const selFont = panel.querySelector('#sign-edit-font')?.value || 'auto';
      box.style.fontFamily = window.SignBlend.pickFontFamily(selFont !== 'auto' ? selFont : (item.cue.fontStyle || 'sans'));
    }
    if (!vertical && box.style.display === 'none') return;
    signPreviewTimer = setTimeout(async () => {
      const notice = panel.querySelector('[data-sign-motion-status]');
      if (!item || !text || !img.naturalWidth || !window.SignBlend || (typeof latestPlayerPrefs !== 'undefined' && latestPlayerPrefs.signStyle === 'box')) return;
      await window.SignBlend.ensureSignFontsLoaded?.();
      const current = () => version === signPreviewVersion && stage.isConnected && signOverlayPreview;
      const cue = { ...item.cue, translated: text, fontOverride: panel.querySelector('#sign-edit-font')?.value || 'auto' };
      const loadImage = (url) => new Promise((resolve, reject) => {
        const image = new Image();
        image.onload = () => resolve(image); image.onerror = reject; image.src = url;
      });
      const frame = (index) => recoverSignFrame(item.index, cue, `preview${index}`).then(loadImage);
      try {
        const frames = await Promise.allSettled([0, 1, 2, 3, 4].map(frame));
        if (!current()) return;
        const sample = (image) => {
            const canvas = document.createElement('canvas'); canvas.width = 48; canvas.height = 27;
            const ctx = canvas.getContext('2d', { willReadFrequently: true });
            const left = Math.max(0, (Number(cue.xPct) - Number(cue.wPct) * 0.25) / 100);
            const top = Math.max(0, (Number(cue.yPct) - Number(cue.hPct) * 0.25) / 100);
            const right = Math.min(1, (Number(cue.xPct) + Number(cue.wPct) * 1.25) / 100);
            const bottom = Math.min(1, (Number(cue.yPct) + Number(cue.hPct) * 1.25) / 100);
            ctx.drawImage(image, left * image.naturalWidth, top * image.naturalHeight, (right - left) * image.naturalWidth, (bottom - top) * image.naturalHeight, 0, 0, 48, 27);
            return ctx.getImageData(0, 0, 48, 27).data;
        };
        const available = frames.map((entry, index) => entry.status === 'fulfilled' ? { image: entry.value, index, at: OcrReview.signPreviewTime(cue, index), sample: sample(entry.value) } : null).filter(Boolean);
        const startIdx = window.SignBlend.findCueSceneStart?.(available) ?? 0;
        let selected = null, result = null, still = false;
        const pairs = [];
        for (let i = startIdx; i < available.length - 1; i++) {
          const previous = available[i];
          let next = available[i + 1];
          if (next.at - previous.at < 300 && i + 2 < available.length && available[i + 2].at - previous.at >= 300 && !window.SignBlend.isSceneCut?.(previous.sample, next.sample)) {
            next = available[i + 2];
          }
          if (next.at - previous.at < 300) continue;
          if (window.SignBlend.framesStill(previous.sample, next.sample)) pairs.unshift(next);
          else if (vertical && window.SignBlend.framesMatch?.(previous.sample, next.sample)) pairs.push(next);
        }
        for (const next of pairs) {
          still = true;
          const canvas = document.createElement('canvas'); canvas.width = 640; canvas.height = Math.max(1, Math.round(640 * next.image.naturalHeight / next.image.naturalWidth));
          canvas.getContext('2d').drawImage(next.image, 0, 0, canvas.width, canvas.height);
          const [bitmap, classifyBitmap] = await Promise.all([
            createImageBitmap(canvas),
            window.SignBlend.cropClassifyBitmap?.(next.image, cue) ?? Promise.resolve(null),
          ]);
          if (!current()) { bitmap.close(); classifyBitmap?.close?.(); return; }
          signPreviewClient ||= new window.SignBlend.Client();
          const sources = allSigns().filter((entry) => Number(entry.cue.startMs) <= next.at && next.at <= Number(entry.cue.endMs)).map((entry) => entry.cue);
          result = await signPreviewClient.request(bitmap, vertical ? window.SignBlend.verticalEraseCue(cue, sources) : cue, classifyBitmap);
          if (!current()) { result?.patch?.close?.(); return; }
          if (result) { selected = next; break; }
        }
        if (!selected) {
          const fallbackFrame = available[startIdx] || available[0];
          if (!vertical && fallbackFrame?.image && window.SignBlend.measureTightSignBox) {
            const c = document.createElement('canvas'); c.width = 640; c.height = Math.max(1, Math.round(640 * fallbackFrame.image.naturalHeight / fallbackFrame.image.naturalWidth));
            c.getContext('2d').drawImage(fallbackFrame.image, 0, 0, c.width, c.height);
            const tight = window.SignBlend.measureTightSignBox(c, cue);
            if (tight) {
              if (!box.dataset.origLeft) {
                box.dataset.origLeft = box.style.left; box.dataset.origTop = box.style.top;
                box.dataset.origWidth = box.style.width; box.dataset.origHeight = box.style.height;
              }
              Object.assign(box.style, { left: `${tight.xPct.toFixed(1)}%`, top: `${tight.yPct.toFixed(1)}%`, width: `${tight.wPct.toFixed(1)}%`, height: `${tight.hPct.toFixed(1)}%`, transform: tight.angleDeg ? `rotate(${tight.angleDeg}deg)` : '', transformOrigin: 'center center' });
            }
          }
          if (startIdx > 0 && available[startIdx] && !(Number(img.dataset.signFrameMs) >= available[startIdx].at)) {
            img.addEventListener('load', () => { if (current()) { setSignFrameTime(img, available[startIdx].at); syncSignFrameStages(); } }, { once: true });
            img.src = available[startIdx].image.src;
          }
          if (notice) notice.textContent = available.length < 2 ? 'Chưa kiểm được chuyển động; Theater có thể dùng hộp.' : still ? 'Không tìm thấy đủ nét chữ; dùng hộp che.' : 'Cảnh chuyển động; dùng hộp che.';
          syncSignFrameStages();
          return;
        }
        if (vertical) {
          const patches = new Map([[`${cue.xPct}:${cue.yPct}`, result]]);
          const active = allSigns().filter((entry) => Number(entry.cue.startMs) <= selected.at && selected.at <= Number(entry.cue.endMs) && Number(entry.cue.hPct) * selected.image.naturalHeight > Number(entry.cue.wPct) * selected.image.naturalWidth * 1.3 && OcrReview.key(entry) !== currentKey && signStatusOf(entry) === 'approved' && String(staged[OcrReview.key(entry)]?.translated ?? entry.cue.translated ?? '').trim());
          try {
          for (const entry of active) {
            const other = { ...entry.cue, translated: staged[OcrReview.key(entry)]?.translated ?? entry.cue.translated, eraseOnly: true };
            const canvas = document.createElement('canvas'); canvas.width = 640; canvas.height = Math.max(1, Math.round(640 * selected.image.naturalHeight / selected.image.naturalWidth));
            canvas.getContext('2d').drawImage(selected.image, 0, 0, canvas.width, canvas.height);
            const [bitmap, classifyBitmap] = await Promise.all([
              createImageBitmap(canvas),
              window.SignBlend.cropClassifyBitmap?.(selected.image, other) ?? Promise.resolve(null),
            ]);
            if (!current()) { bitmap.close(); classifyBitmap?.close?.(); break; }
            const sources = allSigns().filter((candidate) => Number(candidate.cue.startMs) <= selected.at && selected.at <= Number(candidate.cue.endMs)).map((candidate) => candidate.cue);
            const patch = await signPreviewClient.request(bitmap, window.SignBlend.verticalEraseCue(other, sources), classifyBitmap);
            if (!current()) { patch?.patch?.close?.(); break; }
            if (patch) patches.set(`${other.xPct}:${other.yPct}`, patch);
          }
          if (current()) {
            const loaded = await new Promise((resolve) => {
              const finish = (ok) => { clearTimeout(timer); img.removeEventListener('load', success); img.removeEventListener('error', failure); resolve(ok); };
              const success = () => finish(true), failure = () => finish(false);
              const timer = setTimeout(failure, 1000);
              img.addEventListener('load', success, { once: true });
              img.addEventListener('error', failure, { once: true });
              img.src = selected.image.src;
            });
            if (loaded && current() && img.naturalWidth) { setSignFrameTime(img, selected.at); syncSignFrameStages(); renderVertical(selected.at, patches); }
          }
          } finally { for (const value of patches.values()) value.patch?.close?.(); }
          return;
        }
        img.addEventListener('load', () => { if (current()) { setSignFrameTime(img, selected.at); syncSignFrameStages(); } }, { once: true });
        img.src = selected.image.src;
        if (notice) notice.textContent = selected.index > 1 ? 'Đầu câu còn chuyển động, Theater hiện hộp trước.' : '';
        if (result.metrics?.inferredFont && (!cue.fontOverride || cue.fontOverride === 'auto') && box) {
          box.style.fontFamily = window.SignBlend.pickFontFamily(result.metrics.inferredFont);
        }
        const patch = document.createElement('canvas');
        patch.dataset.signPatch = '';
        patch.width = result.patch.width; patch.height = result.patch.height;
        patch.getContext('2d').drawImage(result.patch, 0, 0);
        result.patch.close?.();
        Object.assign(patch.style, { position: 'absolute', left: `${result.patchRect.x * 100}%`, top: `${result.patchRect.y * 100}%`, width: `${result.patchRect.width * 100}%`, height: `${result.patchRect.height * 100}%`, pointerEvents: 'none' });
        stage.appendChild(patch); box.style.display = 'none';
      } catch {}
    }, 250);
  };

  const syncSignFrameStages = () => {
    if (!panel?.querySelectorAll) return;
    for (const stage of panel.querySelectorAll('[data-sign-stage]')) {
      const viewport = stage.parentElement;
      const img = viewport?.querySelector('img');
      if (!viewport || !img) continue;
      const cw = viewport.clientWidth || 0;
      const ch = viewport.clientHeight || 0;
      const nw = img.naturalWidth || 0;
      const nh = img.naturalHeight || 0;
      if (!cw || !ch || !nw || !nh) {
        stage.classList?.add('is-unmeasured');
        continue;
      }
      const rect = OcrReview.computeContainedImageRect(cw, ch, nw, nh);
      stage.style.left = `${rect.left}px`;
      stage.style.top = `${rect.top}px`;
      stage.style.width = `${rect.width}px`;
      stage.style.height = `${rect.height}px`;
      stage.classList?.remove('is-unmeasured');

      const liveBox = stage.querySelector('.sign-bbox-live');
      if (liveBox) {
        const label = liveBox.querySelector('.sign-bbox-label');
        const yPct = parseFloat(liveBox.style.top) || 0;
        const boxTop = rect.top + (rect.height * yPct) / 100;
        label?.classList?.toggle('flip-below', boxTop < 22);
      }

      const simBox = stage.querySelector('.sign-overlay-sim');
      if (simBox) {
        const fitSimBox = () => {
          const hPct = parseFloat(simBox.style.height) || parseFloat(simBox.style.minHeight) || 8;
          const boxH = (rect.height * hPct) / 100;
          let size = Math.max(8, Math.min(24, Math.round(boxH * 0.62), Math.round(rect.width / 28)));
          simBox.style.fontSize = `${size}px`;
          while (size > 8 && (simBox.scrollHeight > simBox.clientHeight || simBox.scrollWidth > simBox.clientWidth)) {
            size = Math.max(8, size - 1);
            simBox.style.fontSize = `${size}px`;
          }
        };
        fitSimBox();
        if (simBox.dataset?.origLeft && (simBox.scrollHeight > simBox.clientHeight || simBox.scrollWidth > simBox.clientWidth)) {
          Object.assign(simBox.style, { left: simBox.dataset.origLeft, top: simBox.dataset.origTop, width: simBox.dataset.origWidth, height: simBox.dataset.origHeight, transform: '' });
          fitSimBox();
        }
      }
    }
  };

  let signResizeObserver = null, signThumbObserver = null;
  let signResizeBound = false;
  const attachSignObservers = () => {
    if (typeof ResizeObserver !== 'undefined' && !signResizeObserver && panel) {
      signResizeObserver = new ResizeObserver(() => { syncSignFrameStages(); if (signOverlayPreview) scheduleSignPreview(); });
      signResizeObserver.observe(panel);
    }
    if (typeof window !== 'undefined' && typeof window.addEventListener === 'function' && !signResizeBound) {
      window.addEventListener('resize', syncSignFrameStages);
      signResizeBound = true;
    }
  };
  const detachSignObservers = () => {
    signThumbObserver?.disconnect(); signThumbObserver = null;
    if (signResizeObserver) {
      signResizeObserver.disconnect();
      signResizeObserver = null;
    }
    if (typeof window !== 'undefined' && typeof window.removeEventListener === 'function' && signResizeBound) {
      window.removeEventListener('resize', syncSignFrameStages);
      signResizeBound = false;
    }
  };

  let frameResizeObserver = null;
  const hydrateEvidenceImages = () => {
    signThumbObserver?.disconnect(); signThumbObserver = null;
    if (signResizeObserver) {
      signResizeObserver.disconnect();
      signResizeObserver.observe(panel);
      const viewport = panel.querySelector('.sign-frame-viewport');
      if (viewport) signResizeObserver.observe(viewport);
    }
    for (const img of panel.querySelectorAll('[data-evidence]')) {
      const file = img.dataset.evidence;
      if (!file) continue;
      evidenceUrl(file)
        .then((url) => {
          if (!img.isConnected || img.dataset.signRecovered) return;
          img.addEventListener?.('load', syncSignFrameStages, { once: true });
          img.src = url;
          if (img.complete) syncSignFrameStages();
        })
        .catch(() => {
          if (img.isConnected) img.style.display = 'none';
        });
    }
    const recoverThumbnail = (img) => {
      const index = Number(img.dataset.signThumb);
      const cue = bundle?.signs?.[index];
      if (!cue || !OcrReview.legacySignFrame(cue)) return;
      recoverSignFrame(index, cue).then((url) => {
        if (img.isConnected) { img.dataset.signRecovered = '1'; img.addEventListener?.('load', syncSignFrameStages, { once: true }); img.src = url; }
      }).catch(() => {});
    };
    const thumbnails = panel.querySelectorAll('[data-sign-thumb]');
    if (typeof IntersectionObserver !== 'undefined') {
      signThumbObserver = new IntersectionObserver((entries) => {
        for (const entry of entries) if (entry.isIntersecting) { signThumbObserver?.unobserve(entry.target); recoverThumbnail(entry.target); }
      });
      for (const img of thumbnails) signThumbObserver.observe(img);
    } else {
      for (const img of thumbnails) {
        const rect = img.getBoundingClientRect?.();
        if (rect && rect.bottom > 0 && rect.top < window.innerHeight && rect.right > 0 && rect.left < window.innerWidth) recoverThumbnail(img);
      }
    }
    for (const img of panel.querySelectorAll('[data-frame-source]')) {
      const source = img.dataset.frameSource;
      const index = Number(img.dataset.frameIndex);
      const initialFile = img.dataset.frameFile;
      const cacheKey = `frame:${source}:${index}`;
      const recover = () => {
        if (!evidenceCache.has(cacheKey)) {
          evidenceCache.set(cacheKey, invoke('recover_ocr_frame', { fileName, videoId: bundle.videoId, source, index }).catch((error) => {
            evidenceCache.delete(cacheKey);
            throw error;
          }));
        }
        return evidenceCache.get(cacheKey);
      };
      const cue = source === 'sign' ? bundle?.signs?.[index] : null;
      const legacy = cue && OcrReview.legacySignFrame(cue);
      let at = cue ? OcrReview.signEvidenceTime(cue) : null;
      const recoverCurrent = () => cue ? recoverSignFrame(index, cue) : recover();
      const stored = () => evidenceUrl(img.dataset.frameFile).then((url) => {
        if (legacy) at = Math.floor((Number(cue.startMs) + Number(cue.endMs)) / 2);
        return url;
      });
      const image = legacy ? recoverCurrent().catch(() => img.dataset.frameFile ? stored() : Promise.reject(new Error('Không tìm thấy video gốc trên máy'))) : img.dataset.frameFile ? stored().catch(recoverCurrent) : recoverCurrent();
      const fail = (error) => {
        if (!img.isConnected || img.dataset.frameFile !== initialFile) return;
        img.style.display = 'none';
        const status = img.parentElement.querySelector('[data-frame-status]');
        if (status) status.textContent = String(error?.message || error || 'Không thể trích frame');
        const wrap = img.parentElement.querySelector('[data-frame-status-wrap]');
        if (wrap && wrap !== status) {
          wrap.classList?.add('is-error');
          wrap.querySelector?.('.frame-spinner')?.classList?.add('hidden');
          wrap.querySelector?.('.frame-status-icon')?.classList?.remove('hidden');
          const desc = wrap.querySelector?.('[data-frame-status-desc]');
          if (desc) desc.textContent = 'App không tự tải lại video từ Drive để tránh tốn dung lượng. Vẫn có thể so sánh chữ và xử lý bình thường.';
          wrap.querySelector?.('[data-retry-frame]')?.classList?.remove('hidden');
        }
      };
      image.then((url) => {
        if (!img.isConnected || img.dataset.frameFile !== initialFile) return;
        const loaded = () => {
          if (!img.isConnected || img.dataset.frameFile !== initialFile) return;
          if (cue) setSignFrameTime(img, at);
          const status = img.parentElement.querySelector('[data-frame-status]');
          const wrap = img.parentElement.querySelector('[data-frame-status-wrap]');
          if (wrap && wrap !== status) wrap.remove();
          else status?.remove();
          if (source === 'sign') { syncSignFrameStages(); scheduleSignPreview(); }
        };
        img.addEventListener?.('load', loaded, { once: true });
        img.addEventListener?.('error', () => fail(new Error('Không thể tải ảnh')), { once: true });
        img.src = url;
        if (!img.addEventListener || (img.complete && img.naturalWidth)) loaded();
      }).catch(fail);
    }
    for (const img of panel.querySelectorAll('[data-frame-extra]')) {
      const file = img.dataset.frameExtra;
      const fail = () => {
        if (!img.isConnected) return;
        const status = img.parentElement.querySelector('[data-frame-status]');
        if (status) status.textContent = 'Không thể tải ảnh';
        img.parentElement.querySelector('.frame-spinner')?.classList.add('hidden');
      };
      evidenceUrl(file).then((url) => {
        if (!img.isConnected) return;
        img.addEventListener?.('load', () => img.parentElement.querySelector('[data-frame-status-wrap]')?.remove(), { once: true });
        img.addEventListener?.('error', fail, { once: true });
        img.src = url;
        if (img.complete && img.naturalWidth) img.parentElement.querySelector('[data-frame-status-wrap]')?.remove();
      }).catch(fail);
    }
    syncSignFrameStages();
  };

  const renderFrameStatusOverlay = (source, index) => `
    <div class="frame-status-overlay" data-frame-status-wrap role="status">
      <div class="frame-spinner" aria-hidden="true"></div>
      <div class="frame-status-icon is-error hidden" aria-hidden="true">!</div>
      <div class="frame-status-title" data-frame-status>Đang tìm frame trên máy…</div>
      <div class="frame-status-desc" data-frame-status-desc>Khôi phục ảnh gốc từ video cục bộ bằng ffmpeg.</div>
      <button type="button" class="sub-btn sub-btn-xs hidden" data-retry-frame="${escape(source)}" data-retry-index="${index}">↻ Thử tìm lại</button>
    </div>
  `;

  const renderFrameViewport = (cue, atMs, img, multiple = false) => {
    const cueIndex = bundle.cues.indexOf(cue);
    return `
      <div class="frame-viewport${multiple ? ' frame-slider' : ''}"${multiple ? ' tabindex="0" aria-label="Ảnh bằng chứng, dùng phím mũi tên để chuyển ảnh"' : ''}>
        ${multiple ? `<div class="frame-strip">${OcrReview.evidenceStats(cue.ocrReview?.suggestion?.evidence).images.map((frame, index) => `<div class="frame-slide">${index === 0 ? `<img data-frame-source="ocr" data-frame-index="${cueIndex}" data-frame-file="${escape(frame.file || '')}" alt="Frame OCR" draggable="false">${renderFrameStatusOverlay('ocr', cueIndex)}` : `<img data-frame-extra="${escape(frame.file || '')}" alt="Frame OCR" draggable="false"><div class="frame-status-overlay" data-frame-status-wrap><div class="frame-spinner"></div><div data-frame-status>Đang tải ảnh…</div></div>`}</div>`).join('')}</div>` : `<img data-frame-source="ocr" data-frame-index="${cueIndex}" data-frame-file="${escape(img?.file || '')}" alt="Frame OCR">${renderFrameStatusOverlay('ocr', cueIndex)}`}
        ${multiple ? `<button type="button" class="frame-arrow frame-arrow-prev" data-frame-step="-1" aria-label="Ảnh trước" aria-disabled="true" hidden><svg viewBox="0 0 24 24" aria-hidden="true"><path d="m15 18-6-6 6-6"/></svg></button><button type="button" class="frame-arrow frame-arrow-next" data-frame-step="1" aria-label="Ảnh tiếp theo" aria-disabled="false"><svg viewBox="0 0 24 24" aria-hidden="true"><path d="m9 18 6-6-6-6"/></svg></button>` : ''}
        <div class="frame-osd">
          <span class="frame-chip" data-frame-time>Frame @ ${time(atMs)}</span>
          <button type="button" class="frame-chip" data-zoom="${escape(img?.file || '')}" data-at="${atMs}">⤢ Phóng lớn</button>
        </div>
      </div>
    `;
  };

  const renderFrameCard = (cue, compact = false, opts = {}) => {
    const metadata = cue.ocrReview?.suggestion?.evidence;
    const stats = OcrReview.evidenceStats(metadata);
    const img = stats.images[0];
    const diff = OcrReview.differs(cue) ? OcrReview.charDiffHtml(cue.original, cue.ocrReview.suggestion.keep, escape) : null;
    const atMs = img ? Number(img.atMs ?? cue.startMs) : Math.round((Number(cue.startMs) + Number(cue.endMs)) / 2);
    const secLabel = shortTime(atMs).replace(/\.\d+$/, '');
    const captionLeft = opts.captionLeft || (img ? `Ảnh frame trích từ video gốc tại giây ${secLabel}` : 'Frame từ video gốc trên máy');
    const captionRight = opts.captionRight || (diff ? `Khác ${diff.changedChars} ký tự so với OCR` : 'Kiểm tra thủ công');
    const multiple = stats.images.length > 1;
    return `
      <div class="frame-card" data-frame-cue="${bundle.cues.indexOf(cue)}" data-frame-current="0" data-frame-wanted="0">
        ${renderFrameViewport(cue, atMs, img, multiple)}
        ${compact ? '' : `
          <div class="frame-caption-bar${multiple ? ' frame-caption-multiple' : ''}">
            <span data-frame-caption>${multiple ? `Frame gốc · ${secLabel}` : captionLeft}</span>
            ${multiple ? `<span class="frame-navigation">${stats.images.length < 6 ? `<span class="frame-dots" aria-hidden="true">${stats.images.map((_, index) => `<i${index === 0 ? ' class="active"' : ''}></i>`).join('')}</span>` : ''}<span data-frame-count>1/${stats.images.length}</span></span>` : ''}
            <span${multiple ? ` class="frame-caption-extra" title="${escape(captionRight)}"` : ''}>${multiple && diff ? `Khác ${diff.changedChars} ký tự` : captionRight}</span>
          </div>
        `}
      </div>
    `;
  };

  const renderDetailTopbar = (titleHtml, metaText, backLabel, rightExtraHtml = '') => `
    <div class="app-topbar">
      <div class="topbar-left">
        <button type="button" class="back-btn" data-go-list>${backLabel}</button>
        <div class="title-stack">
          <div class="app-h1">${titleHtml}</div>
          <div class="file-meta">${escape(metaText)}</div>
        </div>
      </div>
      <div class="topbar-right">
        <button type="button" class="sub-btn sub-btn-sm" data-undo ${!history.length || busy ? 'disabled' : ''}>↶ Hoàn tác</button>
        <span class="topbar-sep" aria-hidden="true"></span>
        ${rightExtraHtml}
      </div>
    </div>
  `;

  const renderState1 = (items, stats) => {
    const signs = allSigns();
    const signPendingCount = signs.filter((it) => signStatusOf(it) === 'pending').length;
    const signDecoCount = signs.filter((it) => it.cue.kind === 'decorative').length;
    const signHighConfCount = OcrReview.reliableSignTargets(signs, signStatusOf, signSplitKeys).length;
    const isSignTab = filter === 'sign';
    const visible = visibleItems(items, signs);
    visibleKeys = visible.map(OcrReview.key);
    const batches = Object.fromEntries(['replace', 'noise', 'duplicate'].map((kind) => [kind, batchCandidates(items, kind)]));
    const batch = !isSignTab && ['duplicate', 'noise'].includes(filter) ? batches[filter] : null;
    const batchKeys = new Set(batch?.candidates.map(OcrReview.key));
    const grouped = ['duplicate', 'noise', 'mismatch', 'sign'].includes(filter);
    const pool = grouped ? activeItems(items, signs) : [];
    const pendingCount = pool.filter(pendingItem).length;
    const pendingEmpty = `<div class="review-filter-empty" role="status"><strong>Không còn mục chưa xử lý trong bộ lọc này.</strong>${pool.length ? '<span>Bấm “Tất cả” để xem lại các mục đã xử lý.</span>' : ''}</div>`;
    const menuItem = (kind, title, description) => `<button type="button" class="bulk-menu-item${kind === 'noise' ? ' is-danger' : ''}" role="menuitem" data-bulk-category="${kind}" ${busy || !batches[kind].candidates.length ? 'disabled' : ''}><span class="bulk-menu-item-main"><span class="bulk-menu-item-title">${title}</span><span class="bulk-menu-item-desc">${description}</span></span><span class="bulk-menu-count">${batches[kind].candidates.length}</span></button>`;
    const bulkButton = filter === 'pending' ? `<div class="bulk-menu-anchor"><button type="button" class="sub-btn sub-btn-sm bulk-menu-trigger" data-toggle-bulk-menu aria-haspopup="menu" aria-expanded="false">Xử lý hàng loạt <span class="caret">▾</span></button><div class="bulk-popover" role="menu" aria-label="Tuỳ chọn xử lý hàng loạt" hidden>${menuItem('replace', 'Sửa chữ theo đề xuất', 'bỏ ký tự thừa, sửa chữ OCR đọc sai')}${menuItem('noise', 'Xoá cue nhiễu', 'chữ nền, logo, không phải thoại')}${menuItem('duplicate', 'Gộp cue trùng', 'hai cue cùng một câu')}<div class="bulk-menu-foot">Mục cần xem tay sẽ được giữ lại</div></div></div>` : ['mismatch', 'duplicate', 'noise'].includes(filter) ? (() => {
      const kind = filter === 'mismatch' ? 'replace' : filter;
      const count = batches[kind].candidates.length;
      const label = kind === 'replace' ? `Sửa chữ (${count})` : kind === 'duplicate' ? `Gộp cue trùng (${count} cặp)` : `Xoá nhiễu (${count} cue)`;
      return `<button type="button" class="sub-btn sub-btn-sm" data-bulk-category="${kind}" ${busy || !count ? 'disabled' : ''}>${label}</button>`;
    })() : '';
    const pct = stats.total ? Math.round((stats.decided / stats.total) * 100) : 0;
    const renderSignRow = (item) => {
      const k = OcrReview.key(item);
      const s = item.cue;
      const st = staged[k];
      const status = signStatusOf(item);
      const isSelected = k === currentKey;
      const kindBadge = s.kind === 'decorative'
        ? '<span class="sub-badge sub-badge-decorative">Chữ trang trí / Áo</span>'
        : s.kind === 'narrative'
          ? '<span class="sub-badge sub-badge-narrative">Bảng tên / Lower-third</span>'
          : Number(s.confidence || 0) >= 0.85
            ? '<span class="sub-badge sub-badge-sign">Chữ cảnh</span>'
            : '<span class="sub-badge sub-badge-uncertain">Chữ cảnh · Cần kiểm</span>';
      const statusBadge = status === 'approved'
        ? '<span class="sub-badge sub-badge-done">✓ Đã duyệt dịch</span>'
        : status === 'rejected'
          ? '<span class="sub-badge sub-badge-rejected">✕ Đã bỏ qua</span>'
          : '<span class="sub-badge sub-badge-pending">Chờ duyệt</span>';
      const origText = st?.original || s.original;
      const viText = st?.translated ?? s.translated ?? '';
      const subLineHtml = status === 'approved' && viText
        ? `<strong>Bản dịch:</strong> ${escape(viText)}`
        : escape(s.note || (status === 'approved' ? 'Sẽ dịch AI khi bấm Lưu file sub' : 'Chưa dịch AI · Bấm Duyệt để dịch và hiển thị'));
      const boxStyle = OcrReview.computeSignBoxStyle({ top: 0, height: 40 }, s);
      const thumbHtml = s.evidenceFile || OcrReview.legacySignFrame(s)
        ? `<div class="queue-thumb queue-thumb-sign"><img data-evidence="${escape(s.evidenceFile || '')}"${OcrReview.legacySignFrame(s) ? ` data-sign-thumb="${item.index}"` : ''} alt=""><div class="sign-frame-stage is-unmeasured" data-sign-stage><div class="bbox-tag" style="left:${boxStyle.leftPct.toFixed(1)}%;top:${boxStyle.topPct.toFixed(1)}%;width:${boxStyle.widthPct.toFixed(1)}%;height:${boxStyle.heightPct.toFixed(1)}%;"></div></div></div>`
        : `<div class="queue-thumb-empty">Chữ<br>cảnh</div>`;
      const confPill = `<span class="swatch-pill"><span class="swatch-dot" style="background:${escape(s.bgHex || '#111827')}"></span>${Number(s.confidence || 0) > 0 ? `conf ${Number(s.confidence).toFixed(2)}` : escape(s.bgHex || '')}</span>`;
      return `
        <div class="queue-row${isSelected ? ' selected' : ''}${status === 'rejected' ? ' is-rejected' : ''}">
          ${thumbHtml}
          <div class="queue-main">
            <div class="queue-row-top">
              <span class="cue-id">#S${pad3(item.index + 1)}</span>
              ${kindBadge}
              ${signSplitKeys.has(k) ? '<span class="sub-badge sub-badge-manual">Đã tách</span>' : ''}
              <span class="mono-time">${time(s.startMs)} – ${time(s.endMs)}</span>
              ${confPill}
            </div>
            <div class="queue-text">${escape(origText)}</div>
            ${signSplitKeys.has(k) && status === 'pending'
              ? `<input type="text" class="sg-input" data-sign-draft="${escape(k)}" value="${escape(signSplitDrafts[k] ?? s.translated ?? '')}" placeholder="Bản dịch riêng (trống: dịch AI)" aria-label="Bản dịch riêng của #S${pad3(item.index + 1)}" />`
              : `<div class="queue-sub">${subLineHtml}</div>`}
          </div>
          <div class="queue-right">
            ${statusBadge}
            <button type="button" class="sub-btn sub-btn-xs${status === 'approved' ? ' sub-btn-success' : ''}" data-sign-approve="${item.index}" title="Duyệt giữ &amp; dịch AI">✓ Duyệt</button>
            <button type="button" class="sub-btn sub-btn-xs${status === 'rejected' ? ' sub-btn-danger' : ''}" data-sign-reject="${item.index}" title="Bỏ chữ cảnh này">✕ Bỏ</button>
            ${signSplitKeys.has(k) ? `<button type="button" class="sub-btn sub-btn-xs" data-sign-merge="${item.index}" title="Gộp lại vào nhóm trùng">↩ Gộp lại nhóm</button>` : ''}
            <button type="button" class="sub-btn sub-btn-sm" data-open-item="${escape(k)}">Mở ›</button>
          </div>
        </div>
      `;
    };

    // Collapsed row for a live group of pending, non-split sign cues sharing the same original text.
    const renderSignGroupCard = (groupKey, members) => {
      const { conflict, distinct } = OcrReview.signTranslationConflict(members);
      const draft = signGroupDrafts[groupKey] || OcrReview.sharedSignTranslation(members);
      const toggleId = `grp:${groupKey}`;
      const expanded = signGroupToggles.has(toggleId) ? signGroupToggles.get(toggleId) : conflict;
      const timesShort = [...members].sort((a, b) => a.cue.startMs - b.cue.startMs).map((m) => groupTime(m.cue.startMs)).join(' · ');
      const sample = members.find((m) => m.cue.evidenceFile || OcrReview.legacySignFrame(m.cue))?.cue;
      const boxStyle = sample ? OcrReview.computeSignBoxStyle({ top: 0, height: 40 }, sample) : null;
      const thumbHtml = sample
        ? `<div class="queue-thumb queue-thumb-sign"><img data-evidence="${escape(sample.evidenceFile || '')}"${OcrReview.legacySignFrame(sample) ? ` data-sign-thumb="${members.find((m) => m.cue === sample).index}"` : ''} alt=""><div class="sign-frame-stage is-unmeasured" data-sign-stage><div class="bbox-tag" style="left:${boxStyle.leftPct.toFixed(1)}%;top:${boxStyle.topPct.toFixed(1)}%;width:${boxStyle.widthPct.toFixed(1)}%;height:${boxStyle.heightPct.toFixed(1)}%;"></div></div></div>`
        : `<div class="queue-thumb-empty">Chữ<br>cảnh</div>`;
      const approveDisabled = (conflict && !draft.trim()) || busy;
      return `
        <div class="sg">
        <div class="queue-row">
          ${thumbHtml}
          <div class="queue-main">
            <div class="queue-row-top">
              <span class="sub-badge sub-badge-duplicate">${members.length} lần</span>
              <span class="mono-time">${timesShort}</span>
            </div>
            <div class="queue-text">${escape(members[0].cue.original)}</div>
            <input type="text" class="sg-input" data-sg-draft="${escape(groupKey)}"${conflict ? ' data-sg-conflict="1"' : ''} value="${escape(draft)}" placeholder="${conflict ? `Nhập một bản dịch để thay cho cả ${members.length}` : 'Bản dịch chung (trống: dịch AI)'}" aria-label="Bản dịch cho cả nhóm ${escape(members[0].cue.original)}" />
            ${conflict ? `<div class="sg-conflict" role="status"><strong>${distinct.length} bản dịch khác nhau.</strong> Chọn một, nhập mới, hoặc tách cue.${distinct.map((t) => `<button type="button" class="sub-btn sub-btn-xs" data-sg-use-translation="${escape(groupKey)}" data-sg-use-text="${escape(t)}">Dùng “${escape(t)}”</button>`).join('')}</div>` : ''}
          </div>
          <div class="queue-right">
            <span class="sub-badge sub-badge-pending">Chờ duyệt</span>
            <button type="button" class="sub-btn sub-btn-xs${approveDisabled ? '' : ' sub-btn-success'}" data-sg-approve="${escape(groupKey)}" ${approveDisabled ? 'disabled' : ''}>✓ Duyệt cả ${members.length}</button>
            <button type="button" class="sub-btn sub-btn-xs" data-sg-reject="${escape(groupKey)}" ${busy ? 'disabled' : ''}>✕ Bỏ cả ${members.length}</button>
            <button type="button" class="sub-btn sub-btn-sm" data-sg-toggle="${escape(toggleId)}" aria-expanded="${expanded}">${expanded ? 'Thu gọn ▴' : 'Xem từng cue ▾'}</button>
          </div>
        </div>
        ${expanded ? `<div class="sg-children">${members.map((item) => renderSignGroupChild(item)).join('')}</div>` : ''}
        </div>
      `;
    };

    const renderSignGroupChild = (item) => {
      const s = item.cue;
      const vi = (s.translated || '').trim();
      const boxStyle = OcrReview.computeSignBoxStyle({ top: 0, height: 40 }, s);
      const thumbHtml = s.evidenceFile || OcrReview.legacySignFrame(s)
        ? `<div class="queue-thumb queue-thumb-sign"><img data-evidence="${escape(s.evidenceFile || '')}"${OcrReview.legacySignFrame(s) ? ` data-sign-thumb="${item.index}"` : ''} alt=""><div class="sign-frame-stage is-unmeasured" data-sign-stage><div class="bbox-tag" style="left:${boxStyle.leftPct.toFixed(1)}%;top:${boxStyle.topPct.toFixed(1)}%;width:${boxStyle.widthPct.toFixed(1)}%;height:${boxStyle.heightPct.toFixed(1)}%;"></div></div></div>`
        : `<div class="queue-thumb-empty">Chữ<br>cảnh</div>`;
      return `
        <div class="sg-child">
          ${thumbHtml}
          <div class="queue-main">
            <div class="queue-row-top"><span class="cue-id">#S${pad3(item.index + 1)}</span><span class="mono-time">${time(s.startMs)} – ${time(s.endMs)}</span></div>
            <div class="queue-sub">${vi ? `<strong>${escape(vi)}</strong>` : 'Chưa có bản dịch'}${s.note ? ` · ${escape(s.note)}` : ''}</div>
          </div>
          <div class="queue-right">
            <button type="button" class="sub-btn sub-btn-xs" data-sign-split="${item.index}" aria-label="Tách #S${pad3(item.index + 1)} khỏi nhóm">Tách khỏi nhóm</button>
            <button type="button" class="sub-btn sub-btn-xs" data-sign-reject="${item.index}">✕ Bỏ</button>
            <button type="button" class="sub-btn sub-btn-xs" data-open-item="${escape(OcrReview.key(item))}">Mở ›</button>
          </div>
        </div>
      `;
    };

    // Collapsed summary for a group action already staged (approve/reject "cả N"), so it stays
    // undoable as a single unit via "Hoàn tác nhóm" regardless of what else has happened since.
    const renderSignDoneGroupCard = (entry, memberItems) => {
      const isApp = entry.groupAction === 'approve';
      const toggleId = `done:${entry.id}`;
      const expanded = signGroupToggles.get(toggleId) || false;
      const timesShort = [...memberItems].sort((a, b) => a.cue.startMs - b.cue.startMs).map((m) => groupTime(m.cue.startMs)).join(' · ');
      const translatedShown = isApp ? (entry.translated || memberItems[0].cue.translated || staged[OcrReview.key(memberItems[0])]?.translated || '') : '';
      return `
        <div class="sg">
        <div class="queue-row selected">
          <div class="queue-thumb-empty">Chữ<br>cảnh</div>
          <div class="queue-main">
            <div class="queue-row-top">
              <span class="sub-badge sub-badge-duplicate">${memberItems.length} lần</span>
              <span class="mono-time">${timesShort}</span>
            </div>
            <div class="queue-text">${escape(memberItems[0].cue.original)}</div>
            ${isApp && translatedShown ? `<div class="queue-sub" role="status"><strong>Bản dịch:</strong> ${escape(translatedShown)} — đã áp dụng cho ${memberItems.length} cue</div>` : ''}
          </div>
          <div class="queue-right">
            <span class="sub-badge sub-badge-done">${isApp ? `✓ Đã duyệt ${memberItems.length} cue` : `✕ Đã bỏ ${memberItems.length} cue`}</span>
            <button type="button" class="sub-btn sub-btn-sm sub-btn-amber" data-sg-undo-group="${escape(entry.id)}" ${busy ? 'disabled' : ''}>↶ Hoàn tác nhóm</button>
            <button type="button" class="sub-btn sub-btn-sm" data-sg-toggle="${escape(toggleId)}" aria-expanded="${expanded}">${expanded ? 'Thu gọn ▴' : 'Xem từng cue ▾'}</button>
          </div>
        </div>
        ${expanded ? `<div class="sg-children">${memberItems.map((item) => renderSignRow(item)).join('')}</div>` : ''}
        </div>
      `;
    };

    const signRowsHtml = () => {
      // Built from the same `signs` array `visible` was derived from (not a fresh allSigns()
      // call), so members can be matched below without relying on object identity surviving
      // across separately-constructed arrays.
      const activeGroups = OcrReview.groupSignItems(signs, signStatusOf, signSplitKeys);
      const seen = new Set();
      let html = '';
      for (const item of visible) {
        const k = OcrReview.key(item);
        if (seen.has(k)) continue;
        const originalKey = OcrReview.normSignText(item.cue.original);
        const liveMembers = activeGroups.get(originalKey);
        if (liveMembers && liveMembers.some((m) => OcrReview.key(m) === k)) {
          for (const m of liveMembers) seen.add(OcrReview.key(m));
          html += renderSignGroupCard(originalKey, liveMembers);
          continue;
        }
        const doneEntry = [...history].reverse().find((entry) => entry.kind === 'sign-group' && entry.keys.includes(k));
        if (doneEntry) {
          const memberItems = doneEntry.keys.map((kk) => signs.find((x) => OcrReview.key(x) === kk)).filter(Boolean);
          const wantStatus = doneEntry.groupAction === 'approve' ? 'approved' : 'rejected';
          if (memberItems.length >= 2 && memberItems.every((m) => signStatusOf(m) === wantStatus) && memberItems.every((m) => visible.includes(m))) {
            for (const m of memberItems) seen.add(OcrReview.key(m));
            html += renderSignDoneGroupCard(doneEntry, memberItems);
            continue;
          }
        }
        seen.add(k);
        html += renderSignRow(item);
      }
      return html;
    };

    const rowsHtml = isSignTab
      ? (visible.length ? signRowsHtml() : onlyPending ? pendingEmpty : `<div class="ocr-review-empty">${signs.length ? 'Đang ẩn chữ trang trí trên áo; bỏ chọn bộ lọc để xem.' : 'Không có chữ cảnh nào trong file phụ đề này.'}</div>`)
      : visible.length
      ? visible.map((item) => {
          const k = OcrReview.key(item);
          const cue = item.cue;
          const cat = OcrReview.categoryOf(cue);
          const st = staged[k];
          const done = itemStatus(item) === 'decided';
          const isSelected = k === currentKey;
          const meta = cue.ocrReview?.suggestion?.evidence;
          const ev = OcrReview.evidenceStats(meta);
          const prevCue = cat === 'duplicate' && !['merge', 'keep_first', 'keep_second'].includes(cue.ocrReview?.decision) ? bundle.cues[item.index - 1] : null;
          const imageCue = ev.images[0] ? cue : prevCue;
          const img = OcrReview.evidenceStats(imageCue?.ocrReview?.suggestion?.evidence).images[0];
          const thumbHtml = img
            ? `<div class="queue-thumb"><img data-evidence="${escape(img.file)}" alt=""><span class="hardsub-mini">${escape(imageCue.ocrReview?.suggestion?.keep || imageCue.original)}</span></div>`
            : cat === 'duplicate' ? '<div class="queue-thumb-empty">2 cue<br>trùng</div>' : '<div class="queue-thumb-empty">Không<br>ảnh</div>';
          const idLabel = cat === 'duplicate' && prevCue
            ? `#${pad3(item.index)} · #${pad3(item.index + 1)}`
            : `#${pad3(item.index + 1)}`;
          const timeRange = cat === 'duplicate' && prevCue
            ? `${time(Math.min(prevCue.startMs, cue.startMs))} – ${time(Math.max(prevCue.endMs, cue.endMs))}`
            : `${time(cue.startMs)} – ${time(cue.endMs)}`;

          let mainTextHtml = escape(st?.original || cue.original);
          if (cat === 'mismatch' && OcrReview.differs(cue) && !st) {
            mainTextHtml = OcrReview.charDiffHtml(cue.original, cue.ocrReview.suggestion.keep, escape).beforeHtml;
          } else if (cat === 'duplicate' && prevCue) {
            mainTextHtml = `${escape(prevCue.original)} / ${escape(cue.original)}`;
          }

          let subLineHtml = '';
          if (st && st.action !== 'deferred') {
            const labelMap = { replace: 'Đã thay đề xuất', manual: 'Đã sửa tay', delete: 'Đã đánh dấu xoá', merge: 'Đã gộp 2 cue', keep: 'Giữ nguyên gốc', keep_first: `Giữ #${pad3(item.index)}`, keep_second: `Giữ #${pad3(item.index + 1)}` };
            subLineHtml = `<strong>${labelMap[st.action] || 'Đã sửa'}</strong> · ${escape(st.translated || cue.translated || '')}`;
          } else if (cat === 'noise' || cat === 'trim') {
            const [prefix, , suffix] = OcrReview.originalParts(cue);
            subLineHtml = prefix || suffix
              ? `Đề xuất bỏ phần thừa: <strong>${escape([prefix, suffix].filter(Boolean).join('…'))}</strong>`
              : `Đề xuất: <strong>Xoá cue khỏi file sub</strong> (${escape(cue.ocrReview?.suggestion?.reason || 'nhiễu')})`;
          } else if (cat === 'duplicate' && prevCue) {
            const overlapMs = Math.max(0, Math.min(prevCue.endMs, cue.endMs) - Math.max(prevCue.startMs, cue.startMs));
            subLineHtml = `Chồng lấn ${(overlapMs / 1000).toFixed(2)}s · Chọn giữ 1 cue hoặc gộp`;
          } else if (OcrReview.differs(cue)) {
            subLineHtml = `Đề xuất: <strong>${escape(cue.ocrReview.suggestion.keep)}</strong>`;
          } else {
            subLineHtml = 'Chưa có đề xuất tự động · Mở để đối chiếu frame';
          }

          return `
            <div class="queue-row${isSelected ? ' selected' : ''}">
              ${thumbHtml}
              <div class="queue-main">
                <div class="queue-row-top">
                  <span class="cue-id">${idLabel}</span>
                  ${badgeHtml(cue)}
                  ${batch && !done && !batchKeys.has(k) ? `<span class="sub-badge sub-badge-uncertain" title="${filter === 'duplicate' ? 'Bỏ qua khi gộp tất cả vì chồng lấn, xung đột hoặc không đủ điều kiện.' : 'Bỏ qua khi xoá tất cả vì mục này cần xem xét thủ công.'}">${filter === 'duplicate' ? 'Xung đột' : 'Cần xem tay'}</span>` : ''}
                  <span class="mono-time">${timeRange}</span>
                </div>
                <div class="queue-text">${mainTextHtml}</div>
                <div class="queue-sub">${subLineHtml}</div>
              </div>
              <div class="queue-right">
                <span class="sub-badge ${done ? 'sub-badge-done' : 'sub-badge-pending'}">${done ? '✓ Đã sửa' : 'Chờ xử lý'}</span>
                <button type="button" class="sub-btn sub-btn-sm" data-open-item="${escape(k)}">${done ? 'Xem' : 'Mở ›'}</button>
              </div>
            </div>
          `;
        }).join('')
      : onlyPending && grouped ? pendingEmpty : `<div class="ocr-review-empty">${filter === 'mismatch' ? 'Không có mục sửa chữ trong bộ lọc này.' : filter === 'noise' ? 'Không có cue nhiễu trong bộ lọc này.' : stats.total ? 'Không có mục nào trong bộ lọc này.' : 'Không có mục nào cần duyệt trong file phụ đề này.'}</div>`;

    const listSourceHtml = typeof SubtitleSource !== 'undefined'
      ? SubtitleSource.renderSourcePill({ source: bundle?.source || 'hardsub-ocr', ocrEngine: bundle?.ocrEngine, inline: true })
      : '';

    return `
      <div class="app-topbar">
        <div class="topbar-left">
          <button type="button" class="back-btn" data-close>‹ Thư viện</button>
          <div class="title-stack">
            <div class="app-h1">Duyệt &amp; Sửa Sub</div>
            <div class="file-meta"><span class="file-meta-title">${escape(bundle.title || fileName)} · ${bundle.cues.length} cue</span>${listSourceHtml}</div>
          </div>
        </div>
        <div class="topbar-right">
          <div class="progress-pill">
            <div class="mini-bar"><span style="width:${pct}%"></span></div>
            <span>${stats.decided}/${stats.total} mục</span>
          </div>
          <button type="button" class="sub-btn sub-btn-sm sub-btn-primary" data-go-preview>Lưu file sub</button>
        </div>
      </div>

      <div class="filter-strip">
        <div class="filter-chips">
          <button type="button" class="chip${filter === 'pending' ? ' active' : ''}" data-filter="pending">Chờ duyệt <span>${stats.pending}</span></button>
          <button type="button" class="chip${filter === 'mismatch' ? ' active' : ''}" data-filter="mismatch">Sửa chữ <span>${stats.mismatch}</span></button>
          <button type="button" class="chip${filter === 'duplicate' ? ' active' : ''}" data-filter="duplicate">Cue trùng <span>${stats.duplicate}</span></button>
          <button type="button" class="chip${filter === 'noise' ? ' active' : ''}" data-filter="noise">Nhiễu <span>${stats.noise}</span></button>
          ${signs.length ? `<span class="chip-sep" aria-hidden="true"></span><button type="button" class="chip chip-sign${filter === 'sign' ? ' active' : ''}" data-filter="sign"><span class="chip-dot"></span>Chữ cảnh <span>${signPendingCount} chờ / ${signs.length}</span></button>` : ''}
          <button type="button" class="chip${filter === 'decided' ? ' active' : ''}" data-filter="decided">Đã sửa <span>${stats.decided}</span></button>
        </div>
        ${grouped ? `<div class="review-segment" role="group" aria-label="Lọc trạng thái xử lý">
          <button type="button" class="sub-btn" data-pending-view="all" aria-pressed="${!onlyPending}" title="Hiện tất cả mục trong tab">Tất cả <span>${fmtCount(pool.length)}</span></button>
          <button type="button" class="sub-btn" data-pending-view="pending" aria-pressed="${onlyPending}" title="Chỉ hiện các mục chưa xử lý">Chưa xử lý <span>${fmtCount(pendingCount)}</span></button>
        </div>` : ''}
      </div>
      ${message ? `<div class="ocr-review-notice" style="margin:10px 16px 0;" role="status">${escape(message)}</div>` : ''}

      <div class="queue-scroll">
        ${isSignTab ? `
          <div class="sign-subbar">
            <div class="sign-subbar-left">
              <span class="sign-subbar-note" title="Không tự dịch tràn lan: chỉ dịch AI và hiển thị các chữ cảnh được duyệt."><strong>Không tự dịch tràn lan:</strong> chỉ dịch AI &amp; hiển thị các chữ cảnh được duyệt.</span>
              ${signDecoCount ? `<label class="inline-toggle"><input type="checkbox" data-toggle-hide-deco ${hideDecorativeSigns ? 'checked' : ''} /><span>Ẩn chữ trang trí trên áo (${signDecoCount})</span></label>` : ''}
            </div>
            <div class="sign-subbar-actions">
              <button type="button" class="sub-btn sub-btn-sm sub-btn-teal" data-sign-approve-reliable ${!signHighConfCount || busy ? 'disabled' : ''}>✓ Duyệt mục tin cậy cao (${signHighConfCount})</button>
              <button type="button" class="sub-btn sub-btn-sm" data-sign-reject-remaining ${!signPendingCount || busy ? 'disabled' : ''}>✕ Bỏ mục chờ còn lại</button>
            </div>
          </div>
        ` : ''}
        <div class="queue-list">${rowsHtml}</div>
      </div>

      <div class="action-footer review-list-footer">
        <span class="file-meta">Thay đổi được giữ tạm cho tới khi bấm Lưu file sub</span>
        <div class="action-group">
          ${bulkButton ? `${bulkButton}<span class="footer-sep" aria-hidden="true"></span>` : ''}
          <button type="button" class="sub-btn sub-btn-sm" data-undo ${!history.length || busy ? 'disabled' : ''}>↶ Hoàn tác</button>
          <button type="button" class="sub-btn sub-btn-sm sub-btn-success" data-go-preview>Xem trước kết quả (${stats.stagedCount})</button>
        </div>
      </div>
    `;
  };

  const renderSignDetail = (items, item) => {
    const pos = items.findIndex((it) => OcrReview.key(it) === OcrReview.key(item));
    const s = item.cue;
    const st = staged[OcrReview.key(item)];
    const status = signStatusOf(item);
    const origText = st?.original || s.original;
    const viText = st?.translated ?? s.translated ?? '';
    const fontOverride = st?.fontOverride ?? s.fontOverride ?? 'auto';
    const statusBadge = status === 'approved'
      ? '<span class="sub-badge sub-badge-done">✓ Đã duyệt</span>'
      : status === 'rejected'
        ? '<span class="sub-badge sub-badge-rejected">✕ Đã bỏ qua</span>'
        : '<span class="sub-badge sub-badge-pending">Chờ xử lý</span>';
    const overlayText = viText.trim();
    const atMs = OcrReview.signEvidenceTime(s);
    return `
      ${renderDetailTopbar(
        `Chữ cảnh ${pos + 1}/${items.length} · <span class="cue-id">#S${pad3(item.index + 1)}</span>`,
        s.note || bundle.title || fileName,
        '‹ Danh sách Chữ cảnh',
        `<button type="button" class="sub-btn sub-btn-sm" data-prev ${pos <= 0 || busy ? 'disabled' : ''}>‹ Trước</button><button type="button" class="sub-btn sub-btn-sm" data-next ${pos >= items.length - 1 || busy ? 'disabled' : ''}>Sau ›</button>`,
      )}

      ${message ? `<div class="ocr-review-notice" style="margin:10px 16px 0;" role="status">${escape(message)}</div>` : ''}

      <div class="detail-body">
        <div class="cue-meta-bar">
          <div class="cue-meta-left">
            <span class="sub-badge sub-badge-sign">${escape(s.kind === 'decorative' ? 'Chữ trang trí / Áo' : s.kind === 'narrative' ? 'Bảng tên / Lower-third' : 'Chữ cảnh')}</span>
            <span class="mono-time">${time(s.startMs)} – ${time(s.endMs)}</span>
            <span class="swatch-pill"><span class="swatch-dot" style="background:${escape(s.bgHex || '#111827')}"></span>Nền ${escape(s.bgHex || '#111827')} · Chữ ${escape(s.fgHex || '#FFFFFF')} · ${s.solidPlate ? 'Nền đặc' : 'Kính mờ'}</span>
          </div>
          ${statusBadge}
        </div>

        <div class="single-detail-grid">
          <div class="detail-stage-col">
            <div class="frame-card">
              <div class="frame-viewport sign-frame-viewport">
                <img data-frame-source="sign" data-frame-index="${item.index}" data-frame-file="${escape(s.evidenceFile || '')}" alt="Frame Chữ cảnh">
                ${renderFrameStatusOverlay('sign', item.index)}
                <div class="frame-osd">
                  <span class="frame-chip" data-sign-frame-time>Frame @ ${time(atMs)}</span>
                  <div>
                    <button type="button" class="frame-chip${signOverlayPreview ? ' active' : ''}" data-toggle-sign-sim>${signOverlayPreview ? '👁 Đang xem đè thử' : '👁 Xem thử đè'}</button>
                    <button type="button" class="frame-chip" data-zoom="" data-at="${atMs}">⤢ Phóng lớn</button>
                  </div>
                </div>
                ${(() => {
                  const b = OcrReview.computeSignBoxStyle({ top: 0, height: 220 }, s);
                  const overlayEl = signOverlayPreview
                    ? `<div class="sign-overlay-sim" style="${!overlayText || status === 'rejected' ? 'display:none;' : ''}left:${b.leftPct.toFixed(1)}%;top:${b.topPct.toFixed(1)}%;width:${b.widthPct.toFixed(1)}%;height:${b.heightPct.toFixed(1)}%;background:${escape(s.bgHex || '#111827')};color:${escape(s.fgHex || '#FFFFFF')};font-weight:700;font-size:13px;">${escape(overlayText)}</div>`
                    : `<div class="sign-bbox-live" style="left:${b.leftPct.toFixed(1)}%;top:${b.topPct.toFixed(1)}%;width:${b.widthPct.toFixed(1)}%;height:${b.heightPct.toFixed(1)}%;"><span class="sign-bbox-label${b.flipLabelBelow ? ' flip-below' : ''}">#S${pad3(item.index + 1)} · conf ${Number(s.confidence || 0).toFixed(2)}</span></div>`;
                  return `<div class="sign-frame-stage is-unmeasured" data-sign-stage>${overlayEl}</div>`;
                })()}
              </div>
              <div class="frame-caption-bar">
                <span>${s.evidenceFile ? 'Ảnh bằng chứng lưu kèm ứng viên chữ cảnh' : 'Frame từ video gốc trên máy'}</span>
                <span>Không đụng hardsub đáy</span>
                ${signOverlayPreview ? '<span data-sign-motion-status role="status"></span>' : ''}
              </div>
            </div>
          </div>

          <div class="detail-inspect-col">
            <div class="text-box">
              <div class="box-label"><span>Chữ cảnh OCR (Nguyên văn)</span><span>Sửa nếu OCR thiếu</span></div>
              <input id="sign-edit-orig" class="editor-sub-input" type="text" value="${escape(origText)}" />
            </div>
            <div class="text-box suggested">
              <div class="box-label">
                <strong>Bản dịch tiếng Việt (chỉ dịch khi Duyệt)</strong>
                <button type="button" class="sub-btn sub-btn-xs sub-btn-teal" data-sign-ai-translate ${busy ? 'disabled' : ''}>✦ Dịch thử AI</button>
              </div>
              <input id="sign-edit-vi" class="editor-sub-input" type="text" value="${escape(viText)}" placeholder="Để trống = tự gọi AI dịch khi bấm Lưu, hoặc gõ tay tại đây..." />
            </div>
            <div class="text-box">
              <label class="box-label" for="sign-edit-font">Kiểu chữ</label>
              <select id="sign-edit-font">${[['auto', 'Tự động'], ['brush', 'Nét cọ'], ['handwritten', 'Viết tay'], ['serif', 'Có chân'], ['sans', 'Không chân']].map(([value, label]) => `<option value="${value}"${fontOverride === value ? ' selected' : ''}>${label}</option>`).join('')}</select>
            </div>
            <div class="coord-note">
              <div class="coord-note-row">
                <span>Vùng ảnh thật (YTCL-189)</span>
                <span class="mono-time">conf ${Number(s.confidence || 0).toFixed(2)}</span>
              </div>
              <div class="coord-note-row">
                <span style="color:var(--sub-muted);">Tọa độ gốc: x ${Number(s.xPct || 0).toFixed(1)}%, y ${Number(s.yPct || 0).toFixed(1)}% · cỡ ${Number(s.wPct || 0).toFixed(1)}% × ${Number(s.hPct || 0).toFixed(1)}%</span>
              </div>
            </div>
          </div>
        </div>
      </div>

      <div class="action-footer">
        <div class="action-group">
          <button type="button" class="sub-btn sub-btn-primary" data-sign-detail="approve">✓ Duyệt &amp; giữ hiển thị</button>
          <button type="button" class="sub-btn sub-btn-danger" data-sign-detail="reject">✕ Bỏ chữ cảnh này</button>
        </div>
        <button type="button" class="sub-btn sub-btn-ghost" data-next ${pos >= items.length - 1 ? 'disabled' : ''}>Bỏ qua sang mục tiếp ›</button>
      </div>
    `;
  };

  const renderState2 = (items, item) => {
    const pos = items.findIndex((it) => OcrReview.key(it) === OcrReview.key(item));
    const cue = item.cue;
    const cat = OcrReview.categoryOf(cue);
    const hasDiff = OcrReview.differs(cue);
    const st = staged[OcrReview.key(item)];
    const done = itemStatus(item) === 'decided';
    const action = st?.action || ({ accepted: 'replace', kept: 'keep' }[cue.ocrReview?.decision] || cue.ocrReview?.decision);
    const saved = done && !st;
    const prior = saved ? [...(bundle.ocrReviewHistory || [])].reverse().find((entry) => entry.cueIndexAfter === item.index && entry.startMsAfter === cue.startMs && entry.originalAfter === cue.original && typeof entry.originalBefore === 'string') : null;
    const suggestionText = cue.ocrReview?.suggestion?.keep || '';
    const diff = hasDiff ? OcrReview.charDiffHtml(cue.original, suggestionText, escape) : null;
    const referenceOriginal = saved ? prior?.originalBefore : cue.original;
    const referenceTranslated = saved ? prior?.translatedBefore : cue.translated;
    const referenceDiff = referenceOriginal != null && suggestionText ? OcrReview.charDiffHtml(referenceOriginal, suggestionText, escape) : null;
    const referenceHtml = `<div class="ref-context-group">${referenceOriginal != null ? `<div class="text-box is-compact"><div class="box-label"><span>Text gốc trước khi sửa</span><span>OCR</span></div><div class="zh-line">${referenceDiff ? referenceDiff.beforeHtml : escape(referenceOriginal)}</div>${referenceTranslated ? `<div class="vi-line">${escape(referenceTranslated)}</div>` : ''}</div>` : ''}${cat === 'noise' || suggestionText ? `<div class="text-box is-compact"><div class="box-label"><span>${cat === 'noise' ? 'Đề xuất hệ thống' : 'Đề xuất sửa theo frame'} (${action === 'replace' ? 'đang áp dụng' : 'đã bỏ qua'})</span><span>${cat === 'noise' ? 'Nhiễu' : cat === 'trim' ? 'Giữ lại' : 'Khớp ảnh đáy'}</span></div><div class="zh-line">${cat === 'noise' ? 'Xoá cue khỏi file sub' : referenceDiff ? referenceDiff.afterHtml : escape(suggestionText)}</div>${cue.ocrReview?.suggestion?.reason ? `<div class="vi-line">${escape(cue.ocrReview.suggestion.reason)}</div>` : ''}</div>` : ''}</div>`;

    const [trimPrefix, trimKeep, trimSuffix] = OcrReview.originalParts(cue);
    const trimExtra = [trimPrefix, trimSuffix].filter(Boolean).join('…');
    const shortTrimExtra = [...trimExtra].length > 12 ? `${[...trimExtra].slice(0, 12).join('')}…` : trimExtra;
    const compareHtml = cat === 'noise' || cat === 'trim'
      ? trimExtra
        ? `
          <div class="text-box">
            <div class="box-label"><span>Text gốc trong file sub</span><span>OCR</span></div>
            <div class="zh-line"><span class="diff-del">${escape(trimPrefix)}</span>${escape(trimKeep)}<span class="diff-del">${escape(trimSuffix)}</span></div>
            <div class="vi-line">${escape(cue.translated || '')}</div>
          </div>
          <div class="text-box suggested">
            <div class="box-label"><strong>Đề xuất xử lý</strong><span>Giữ lại</span></div>
            <div class="zh-line"><strong>${escape(trimKeep)}</strong></div>
            <div class="vi-line">${escape(cue.ocrReview?.suggestion?.reason || '')}</div>
          </div>
        `
        : `
          <div class="text-box">
            <div class="box-label"><span>Text gốc trong file sub</span><span>OCR</span></div>
            <div class="zh-line"><span class="diff-del">${escape(cue.original)}</span></div>
            <div class="vi-line">${escape(cue.translated || '')}</div>
          </div>
          <div class="text-box suggested is-noise-suggest">
            <div class="box-label"><strong>Đề xuất xử lý</strong><span>Nhiễu</span></div>
            <div class="zh-line" style="color:var(--sub-rose-tx);">Xoá cue khỏi file sub</div>
            <div class="vi-line">${escape(cue.ocrReview?.suggestion?.reason || 'Không thuộc lời thoại')}</div>
          </div>
        `
      : hasDiff
        ? `
          <div class="text-box">
            <div class="box-label"><span>Text gốc trong file sub</span><span>OCR</span></div>
            <div class="zh-line">${diff.beforeHtml}</div>
            <div class="vi-line">${escape(cue.translated || '')}</div>
          </div>
          <div class="text-box suggested">
            <div class="box-label"><strong>Đề xuất sửa theo frame</strong><span>Khớp ảnh đáy</span></div>
            <div class="zh-line">${diff.afterHtml}</div>
            <div class="vi-line">${escape(st?.translated || cue.translated || '')}</div>
          </div>
          <div class="preview-strip">
            <span class="preview-strip-label">Xem trước nếu thay:</span>
            <span class="preview-strip-val">${escape(suggestionText)} · ${escape(st?.translated || cue.translated || '')}</span>
          </div>
        `
        : `
          <div class="text-box">
            <div class="box-label"><span>Text gốc trong file sub</span><span>OCR</span></div>
            <div class="zh-line">${escape(cue.original)}</div>
            <div class="vi-line">${escape(cue.translated || '')}</div>
          </div>
        `;

    return `
      ${renderDetailTopbar(
        `Mục ${pos + 1}/${items.length} · <span class="cue-id">#${pad3(item.index + 1)}</span>`,
        bundle.title || fileName,
        '‹ Danh sách',
        `<button type="button" class="sub-btn sub-btn-sm" data-prev ${pos <= 0 || busy ? 'disabled' : ''}>‹ Trước</button><button type="button" class="sub-btn sub-btn-sm" data-next ${pos >= items.length - 1 || busy ? 'disabled' : ''}>Sau ›</button>`,
      )}

      ${message ? `<div class="ocr-review-notice" style="margin:10px 16px 0;" role="status">${escape(message)}</div>` : ''}

      <div class="detail-body">
        <div class="cue-meta-bar">
          <div class="cue-meta-left">
            ${badgeHtml(cue)}
            <span class="mono-time">${time(cue.startMs)} – ${time(cue.endMs)}</span>
          </div>
          <span class="sub-badge ${done ? saved ? 'sub-badge-saved' : action === 'delete' ? 'sub-badge-noise' : 'sub-badge-done' : 'sub-badge-pending'}">${done ? (saved ? '✓ Đã lưu vào file' : `${action === 'delete' ? '✕' : '✓'} ${action === 'manual' ? 'Đã sửa tay' : action === 'delete' ? 'Đã chọn xoá' : action === 'keep' ? 'Đã giữ gốc' : 'Đã thay đề xuất'} · Chưa lưu`) : 'Chờ xử lý'}</span>
        </div>

        <div class="single-detail-grid">
          <div class="detail-stage-col">
            ${renderFrameCard(cue, false)}
          </div>
          <div class="detail-inspect-col">
            ${done ? `<div class="decided-result-card ${action === 'manual' ? 'is-manual' : action === 'delete' ? 'is-delete' : action === 'keep' ? 'is-keep' : ''}">
              <div class="decided-title">${action === 'delete' ? '✕' : action === 'manual' ? '✎' : '✓'} Kết quả đã chọn${action === 'keep' ? ' (Giữ nguyên chữ gốc)' : ''}</div>
              <div class="decided-zh" title="${escape(action === 'delete' ? 'Sẽ xoá cue này khỏi file sub' : st?.original || cue.original)}">${action === 'delete' ? 'Sẽ xoá cue này khỏi file sub' : escape(st?.original || cue.original)}</div>
              <div class="decided-vi" title="${escape(action === 'delete' ? 'Cue này sẽ bị loại bỏ khi bấm Lưu file sub.' : st?.translated || cue.translated || '')}">${action === 'delete' ? 'Cue này sẽ bị loại bỏ khi bấm Lưu file sub.' : escape(st?.translated || cue.translated || '')}</div>
            </div>${referenceHtml}` : compareHtml}
          </div>
        </div>
      </div>

      <div class="action-footer">
        <div class="action-group">
          ${done ? `<button type="button" class="sub-btn sub-btn-primary" data-edit ${OcrReview.isProtected(cue) ? 'disabled' : ''}>✎ ${action === 'manual' || action === 'replace' ? 'Sửa tiếp' : 'Sửa tay'}</button>` : ''}
          ${cat === 'noise' || cat === 'trim'
            ? cat === 'trim'
              ? `<button type="button" class="sub-btn ${done ? '' : 'sub-btn-primary'}" data-stage="replace" ${action === 'replace' && done ? 'disabled' : ''}>✓ Bỏ <code>${escape(shortTrimExtra)}</code></button>`
              : `<button type="button" class="sub-btn ${action === 'delete' && done ? '' : 'sub-btn-danger'}" data-stage="delete" ${action === 'delete' && done ? 'disabled' : ''}>${action === 'delete' && done ? '✓ Đã chọn xoá' : '✕ Xoá cue này'}</button>`
            : hasDiff
              ? `<button type="button" class="sub-btn ${done ? '' : 'sub-btn-primary'}" data-stage="replace" ${action === 'replace' && done ? 'disabled' : ''}>${action === 'replace' && done ? '✓ Đã thay theo đề xuất' : done ? 'Thay theo đề xuất' : '✓ Thay theo đề xuất'}</button>`
              : ''}
          <button type="button" class="sub-btn" data-stage="keep" ${done && action === 'keep' ? 'disabled' : ''}>${done && action === 'keep' ? '✓ Đang giữ gốc' : 'Giữ gốc'}</button>
          ${done ? '' : `<button type="button" class="sub-btn" data-edit ${OcrReview.isProtected(cue) ? 'disabled' : ''}>✎ Sửa tay</button>`}
        </div>
        ${done ? '' : '<button type="button" class="sub-btn sub-btn-ghost" data-stage="deferred">Bỏ qua ›</button>'}
      </div>
    `;
  };

  const renderState3 = (items, item) => {
    const pos = items.findIndex((it) => OcrReview.key(it) === OcrReview.key(item));
    const cue = item.cue;
    const st = staged[OcrReview.key(item)];
    const done = itemStatus(item) === 'decided';
    const action = st?.action || cue.ocrReview?.decision;
    const merged = ['merge', 'keep_first', 'keep_second'].includes(action);
    const savedPair = ['merge', 'keep_first', 'keep_second'].includes(cue.ocrReview?.decision);
    const prevCue = savedPair ? cue : bundle.cues[item.index - 1] || cue;
    const retained = action === 'keep_first' ? prevCue : cue;
    const retainedEdit = staged[`ocr:${item.index - 1}`];
    const usesPreviousEdit = st && ['keep_first', 'merge'].includes(action) && ['manual', 'replace'].includes(retainedEdit?.action);
    const resultOriginal = usesPreviousEdit ? retainedEdit.original : st?.original;
    const resultTranslated = usesPreviousEdit ? retainedEdit.translated : st?.translated;
    const targetCue = action === 'keep_first' || action === 'merge' && st?.keepIndex === item.index - 1 ? prevCue : cue;
    const idx1 = Math.max(1, item.index);
    const idx2 = item.index + 1;
    if (savedPair) return `
      ${renderDetailTopbar(`Mục ${pos + 1}/${items.length} · <span class="cue-id">#${pad3(idx2)}</span>`, bundle.title || fileName, '‹ Danh sách', `<button type="button" class="sub-btn sub-btn-sm" data-prev ${pos <= 0 || busy ? 'disabled' : ''}>‹ Trước</button><button type="button" class="sub-btn sub-btn-sm" data-next ${pos >= items.length - 1 || busy ? 'disabled' : ''}>Sau ›</button>`)}
      <div class="detail-body"><div class="cue-meta-bar"><div class="cue-meta-left">${badgeHtml(cue)} <span class="mono-time">${time(cue.startMs)} – ${time(cue.endMs)}</span></div><span class="sub-badge sub-badge-done">${st ? '✓ Đã sửa tay · Chưa lưu' : '✓ Đã lưu vào file'}</span></div>
      <div class="single-detail-grid"><div class="detail-stage-col">${renderFrameCard(cue, false)}</div><div class="detail-inspect-col"><div class="decided-result-card ${st?.action === 'manual' ? 'is-manual' : 'is-merge'}"><div class="decided-title">✓ Kết quả đã chọn</div><div class="decided-zh" title="${escape(st?.original || cue.original)}">${escape(st?.original || cue.original)}</div><div class="decided-vi" title="${escape(st?.translated || cue.translated || '')}">${escape(st?.translated || cue.translated || '')}</div></div></div></div></div>
      <div class="action-footer"><div class="action-group"><button type="button" class="sub-btn sub-btn-primary" data-edit ${OcrReview.isProtected(cue) ? 'disabled' : ''}>✎ ${st?.action === 'manual' ? 'Sửa tiếp' : 'Sửa tay'}</button></div></div>`;
    const minStart = Math.min(prevCue.startMs, cue.startMs);
    const maxEnd = Math.max(prevCue.endMs, cue.endMs);
    const totalMs = Math.max(1, maxEnd - minStart);
    const overlapMs = Math.max(0, Math.min(prevCue.endMs, cue.endMs) - Math.max(prevCue.startMs, cue.startMs));
    const durA = Math.max(0, prevCue.endMs - prevCue.startMs);
    const durB = Math.max(0, cue.endMs - cue.startMs);
    const leftA = ((prevCue.startMs - minStart) / totalMs) * 100;
    const widthA = Math.max(12, (durA / totalMs) * 100);
    const leftB = ((cue.startMs - minStart) / totalMs) * 100;
    const widthB = Math.max(12, (durB / totalMs) * 100);
    const overlapLeft = Math.max(leftA, leftB);
    const overlapRight = Math.min(leftA + widthA, leftB + widthB);
    const overlapWidth = Math.max(0, overlapRight - overlapLeft);
    const recIsSecond = cue.original.length >= prevCue.original.length;
    const recIdx = recIsSecond ? idx2 : idx1;
    const diff = OcrReview.charDiffHtml(prevCue.original, cue.original, escape);
    const pairCues = prevCue !== cue
      ? [
          { frameCue: prevCue, index: idx1, isRec: !recIsSecond, zhHtml: escape(prevCue.original) },
          { frameCue: cue, index: idx2, isRec: recIsSecond, zhHtml: recIsSecond ? diff.afterHtml : escape(cue.original) },
        ]
      : [{ frameCue: cue, index: idx2, isRec: true, zhHtml: escape(cue.original) }];

    const renderDupCol = ({ frameCue, index, isRec, zhHtml }) => {
      const evImg = OcrReview.evidenceStats(frameCue.ocrReview?.suggestion?.evidence).images[0];
      const atMs = evImg ? Number(evImg.atMs) || frameCue.startMs : Math.round((Number(frameCue.startMs) + Number(frameCue.endMs)) / 2);
      const lenDiff = index === idx2 && prevCue !== cue ? [...cue.original].length - [...prevCue.original].length : 0;
      return `
        <article class="duplicate-cue-col${isRec ? ' recommended' : ''}">
          <div class="frame-col-head">
            <span class="frame-col-head-left">Frame cue <span class="cue-id">#${pad3(index)}</span>${isRec ? '<span class="rec-tag">Đầy đủ hơn</span>' : ''}</span>
            <span class="mono-time">${shortTime(frameCue.startMs)} – ${shortTime(frameCue.endMs)}</span>
          </div>
          ${OcrReview.evidenceStats(frameCue.ocrReview?.suggestion?.evidence).images.length > 1 ? renderFrameCard(frameCue) : renderFrameViewport(frameCue, atMs, evImg)}
          <div class="cue-ocr-box">
            <div class="box-label">
              ${isRec ? `<strong class="is-amber">Chữ OCR #${pad3(index)} · Giữ khi gộp</strong>` : `<span>Chữ OCR #${pad3(index)}</span>`}
              <span class="mono-time">${[...frameCue.original].length} ký tự${lenDiff > 0 ? ` (+${lenDiff})` : ''}</span>
            </div>
            <div class="zh-line">${zhHtml}</div>
            <div class="vi-line">${escape(frameCue.translated || '')}</div>
          </div>
        </article>
      `;
    };

    return `
      ${renderDetailTopbar(
        `Mục ${pos + 1}/${items.length} · <span class="cue-id">#${pad3(idx1)} – #${pad3(idx2)}</span>`,
        bundle.title || fileName,
        '‹ Danh sách',
        `<button type="button" class="sub-btn sub-btn-sm" data-prev ${pos <= 0 || busy ? 'disabled' : ''}>‹ Trước</button><button type="button" class="sub-btn sub-btn-sm" data-next ${pos >= items.length - 1 || busy ? 'disabled' : ''}>Sau ›</button>`,
      )}

      ${message ? `<div class="ocr-review-notice" style="margin:10px 16px 0;" role="status">${escape(message)}</div>` : ''}

      <div class="detail-body">
        <div class="cue-timeline-strip">
          <span class="sub-badge sub-badge-duplicate">Cue trùng lặp</span>
          <span class="mono-time">${time(minStart)} – ${time(maxEnd)}</span>
          <div class="tl-track" aria-label="Vị trí hai cue trên timeline">
            ${overlapWidth > 0 ? `<div class="tl-overlap-zone" style="left:${overlapLeft.toFixed(1)}%;width:${overlapWidth.toFixed(1)}%;"></div>` : ''}
            <div class="tl-seg-a" style="left:${leftA.toFixed(1)}%;width:${Math.min(100 - leftA, widthA).toFixed(1)}%;">#${pad3(idx1)} (${(durA / 1000).toFixed(2)}s)</div>
            <div class="tl-seg-b" style="left:${leftB.toFixed(1)}%;width:${Math.min(100 - leftB, widthB).toFixed(1)}%;">#${pad3(idx2)} (${(durB / 1000).toFixed(2)}s)</div>
          </div>
          <span class="sub-badge ${done ? 'sub-badge-done' : 'sub-badge-pending'}">${done ? (st ? `✓ ${action === 'manual' ? 'Đã sửa tay' : action === 'merge' ? 'Đã gộp 2 cue' : `Đã giữ #${pad3(action === 'keep_first' ? idx1 : idx2)}`} · Chưa lưu` : '✓ Đã lưu vào file') : `Chồng lấn ${(overlapMs / 1000).toFixed(2)}s · Tổng ${(totalMs / 1000).toFixed(2)}s`}</span>
        </div>

        ${done ? `<div class="decided-result-card ${action === 'manual' ? 'is-manual' : 'is-merge'}"><div class="decided-title">✓ Kết quả đã chọn${merged ? ` · ${action === 'merge' ? 'Gộp 2 cue' : 'Giữ một cue'} (${time(st && action === 'merge' ? st.startMs : st ? retained.startMs : cue.startMs)} – ${time(st && action === 'merge' ? st.endMs : st ? retained.endMs : cue.endMs)})` : ''}</div><div class="decided-zh" title="${escape(resultOriginal || targetCue.original)}">${escape(resultOriginal || targetCue.original)}</div><div class="decided-vi" title="${escape(resultTranslated?.trim() ? resultTranslated : targetCue.translated || '')}">${escape(resultTranslated?.trim() ? resultTranslated : targetCue.translated || '')}</div>${merged && st && history.length ? '<div class="decided-subnote">Hoàn tác ở góc trên trả lại thao tác gần nhất trong phiên.</div>' : ''}</div>` : ''}
        <div class="duplicate-pair-grid">
          ${pairCues.map(renderDupCol).join('')}
        </div>

        ${done ? '' : `<div class="overlap-banner">
          <span>Gợi ý: Gộp thành 1 cue <strong>${time(minStart)} – ${time(maxEnd)}</strong> giữ lời đầy đủ của <strong>#${pad3(recIdx)}</strong>.</span>
        </div>`}
      </div>

      <div class="action-footer">
        <div class="action-group">
          ${done && !merged ? `<button type="button" class="sub-btn sub-btn-primary" data-edit ${OcrReview.isProtected(cue) ? 'disabled' : ''}>✎ Sửa tiếp</button>` : ''}
          <button type="button" class="sub-btn ${done ? '' : 'sub-btn-amber'}" data-stage="merge" ${action === 'merge' || st?.action === 'manual' ? 'disabled' : ''} ${st?.action === 'manual' ? 'title="Hoàn tác sửa tay trước khi gộp"' : ''}>${action === 'merge' ? '✓ Đã gộp 2 cue' : '⊕ Gộp 2 cue'}</button>
          <button type="button" class="sub-btn" data-stage="keep_first" ${action === 'keep_first' || st?.action === 'manual' ? 'disabled' : ''} ${st?.action === 'manual' ? 'title="Hoàn tác sửa tay trước khi chọn"' : ''}>${action === 'keep_first' ? '✓ Đang giữ' : 'Giữ'} #${pad3(idx1)}</button>
          <button type="button" class="sub-btn" data-stage="keep_second" ${action === 'keep_second' || st?.action === 'manual' ? 'disabled' : ''} ${st?.action === 'manual' ? 'title="Hoàn tác sửa tay trước khi chọn"' : ''}>${action === 'keep_second' ? '✓ Đang giữ' : 'Giữ'} #${pad3(idx2)}</button>
          ${!done ? `<button type="button" class="sub-btn" data-edit ${OcrReview.isProtected(cue) ? 'disabled' : ''}>✎ Sửa tay</button>` : ''}
        </div>
        ${done ? '' : '<button type="button" class="sub-btn sub-btn-ghost" data-stage="deferred">Bỏ qua ›</button>'}
      </div>
    `;
  };

  const renderState4 = (items, item) => {
    const pos = items.findIndex((it) => OcrReview.key(it) === OcrReview.key(item));
    const cue = item.cue;
    const st = staged[OcrReview.key(item)];
    const currentOrig = st?.original ?? (itemStatus(item) === 'decided' ? cue.original : OcrReview.differs(cue) ? cue.ocrReview.suggestion.keep : cue.original);
    const currentVi = st?.translated ?? cue.translated ?? '';
    const diff = OcrReview.differs(cue) ? OcrReview.charDiffHtml(cue.original, cue.ocrReview.suggestion.keep, escape) : null;
    const charLen = [...currentOrig].length;
    const lineCount = currentOrig.split(/\r?\n/).length;

    return `
      ${renderDetailTopbar(
        `Mục ${pos + 1}/${items.length} · <span class="cue-id">#${pad3(item.index + 1)}</span>`,
        bundle.title || fileName,
        '‹ Danh sách',
        badgeHtml(cue),
      )}

      ${message ? `<div class="ocr-review-notice" style="margin:10px 16px 0;" role="status">${escape(message)}</div>` : ''}

      <div class="detail-body">
        <div class="single-detail-grid">
          <div class="detail-stage-col">
            ${renderFrameCard(cue, false, {
              captionLeft: 'Trọn khung khi gõ · Đối chiếu chữ đáy',
              captionRight: `${shortTime(cue.startMs)} – ${shortTime(cue.endMs)}`,
            })}
          </div>
          <div class="detail-inspect-col">
            <div class="text-box" style="padding:9px 12px;">
              <div class="box-label">
                <span>Text gốc trước khi sửa</span>
                <span class="mono-time">${time(cue.startMs)} – ${time(cue.endMs)}</span>
              </div>
              <div class="zh-line" style="font-size:13.5px; color:var(--sub-text-2);">${diff ? diff.beforeHtml : escape(cue.original)}</div>
            </div>

            <form class="editor-card" data-edit-form>
              <div class="editor-head">
                <span>✎ Đang sửa trực tiếp cue #${pad3(item.index + 1)}</span>
                <span class="mono-time" id="ocrEditStats">${charLen} ký tự · ${lineCount} dòng</span>
              </div>
              <label class="sr-only" for="ocr-edit-text">Nội dung gốc</label>
              <textarea id="ocr-edit-text" name="text" class="editor-textarea" rows="2">${escape(currentOrig)}</textarea>
              <label class="sr-only" for="ocr-edit-vi">Bản dịch tiếng Việt</label>
              <input id="ocr-edit-vi" name="translated" class="editor-sub-input" type="text" value="${escape(currentVi)}" placeholder="Bản dịch tiếng Việt..." />
              <div class="editor-actions-row">
                <span class="file-meta">Nhấn Cmd+Enter để lưu và sang mục tiếp</span>
                <div class="action-group">
                  <button type="button" class="sub-btn sub-btn-sm" data-edit-cancel>Huỷ</button>
                  <button type="submit" class="sub-btn sub-btn-sm sub-btn-primary">✓ Lưu nội dung sửa</button>
                </div>
              </div>
            </form>
          </div>
        </div>
      </div>

      <div class="action-footer">
        <div class="action-group">
          <span class="sub-btn sub-btn-active-edit">✎ Đang sửa tay</span>
          <button type="button" class="sub-btn" data-stage="keep">Giữ gốc</button>
        </div>
        <button type="button" class="sub-btn sub-btn-ghost" data-stage="deferred">Bỏ qua ›</button>
      </div>
    `;
  };

  const renderState5 = (_items, stats) => {
    const stagedList = Object.values(staged).filter((c) => c.action !== 'deferred');
    const representatives = (bundle.cues || []).map((_, i) => i);
    const removed = new Set(stagedList.filter((c) => c.action === 'delete').map((c) => c.cueIndex));
    for (const change of [...stagedList].filter((c) => ['merge', 'keep_first', 'keep_second'].includes(c.action)).sort((a, b) => a.cueIndex - b.cueIndex)) {
      const prev = representatives[change.cueIndex - 1];
      const keep = change.action === 'keep_first' || (change.action === 'merge' && change.keepIndex === change.cueIndex - 1) ? prev : change.cueIndex;
      const drop = keep === change.cueIndex ? prev : change.cueIndex;
      removed.add(drop);
      for (let i = 0; i < representatives.length; i++) if (representatives[i] === drop) representatives[i] = keep;
    }
    const removedCount = removed.size;
    const origCount = (bundle.cues || []).length;
    const afterCount = Math.max(0, origCount - removedCount);
    const cueDelta = afterCount - origCount;
    const changedCount = stagedList.length;
    const unchangedCount = Math.max(0, origCount - changedCount);
    const isEmpty = changedCount === 0;
    const isSaving = Boolean(busy);
    const isError = Boolean(saveError) && !isSaving;

    const catCounts = { trim: 0, mismatch: 0, duplicate: 0, delete: 0, manual: 0, keep: 0, sign: 0 };
    const entries = [...stagedList]
      .sort((a, b) => a.cueIndex - b.cueIndex)
      .map((ch) => {
        if (['approve_sign', 'reject_sign', 'edit_sign'].includes(ch.action)) {
          const sign = (bundle.signs || [])[ch.cueIndex];
          if (!sign) return null;
          catCounts.sign += 1;
          const isReject = ch.action === 'reject_sign';
          const afterOrig = ch.original || sign.original;
          const afterVi = isReject ? '' : (ch.translated ?? sign.translated ?? '');
          return {
            cueIndex: ch.cueIndex,
            category: 'sign',
            idLabel: `#S${pad3(ch.cueIndex + 1)}`,
            timeText: `${shortTime(sign.startMs)} – ${shortTime(sign.endMs)}`,
            badgeHtml: isReject
              ? '<span class="sub-badge sub-badge-rejected">Bỏ chữ cảnh</span>'
              : '<span class="sub-badge sub-badge-sign">Duyệt chữ cảnh</span>',
            beforeHtml: escape(sign.original),
            afterHtml: isReject
              ? '<span class="diff-deleted-note">✕ Ẩn khỏi Player &amp; không dịch</span>'
              : `<span class="diff-add">${escape(afterOrig)}</span>`,
            beforeText: sign.original,
            afterOrig,
            isDeleted: isReject,
            hasEditedVi: false,
            viBefore: sign.translated || '',
            viAfter: afterVi,
            viLabel: isReject ? 'Trạng thái:' : 'Dịch:',
            viText: isReject ? 'Đã bỏ qua' : (afterVi || '(Sẽ dịch batch bằng AI khi bấm Lưu)'),
          };
        }
        const cue = bundle.cues[ch.cueIndex];
        if (!cue) return null;
        let category;
        if (ch.action === 'delete') category = 'delete';
        else if (ch.action === 'merge' || ch.action === 'keep_first' || ch.action === 'keep_second') category = 'duplicate';
        else if (ch.action === 'manual') category = 'manual';
        else if (ch.action === 'keep') category = 'keep';
        else if (ch.action === 'replace' && cue.ocrReview?.suggestion?.kind === 'trim') category = 'trim';
        else category = 'mismatch';
        catCounts[category] += 1;

        let idLabel = `#${pad3(ch.cueIndex + 1)}`;
        let tStart = cue.startMs;
        let tEnd = cue.endMs;
        let badgeHtmlStr = '';
        let beforeHtml = '';
        let afterHtml = '';
        let beforeText = cue.original;
        let afterOrig = ch.original || cue.original;
        let hasEditedVi = false;
        let viBefore = cue.translated || '';
        let viAfter = ch.translated ?? cue.translated ?? '';
        let viLabel = 'Dịch:';
        let viText = ch.translated || cue.translated || '';

        if (category === 'trim') {
          afterOrig = ch.original || cue.ocrReview?.suggestion?.keep || cue.original;
          const [trimPrefix, , trimSuffix] = OcrReview.originalParts(cue);
          const rawExtra = [trimPrefix, trimSuffix].filter(Boolean).join('…');
          const trimExtra = rawExtra.trim() || rawExtra;
          const shortTrimExtra = [...trimExtra].length > 12 ? `${[...trimExtra].slice(0, 12).join('')}…` : trimExtra;
          badgeHtmlStr = `<span class="sub-badge sub-badge-noise">Thừa ký tự</span>${shortTrimExtra ? `<span class="trim-action-tag">Bỏ <code>${escape(shortTrimExtra)}</code></span>` : ''}`;
          const diff = OcrReview.charDiffHtml(cue.original, afterOrig, escape);
          beforeHtml = diff.beforeHtml;
          afterHtml = diff.afterHtml;
        } else if (category === 'mismatch') {
          afterOrig = ch.original || cue.ocrReview?.suggestion?.keep || cue.original;
          badgeHtmlStr = '<span class="sub-badge sub-badge-mismatch">Chữ sai so với frame</span>';
          const diff = OcrReview.charDiffHtml(cue.original, afterOrig, escape);
          beforeHtml = diff.beforeHtml;
          afterHtml = diff.afterHtml;
        } else if (category === 'duplicate') {
          const prevCue = bundle.cues[ch.cueIndex - 1] || cue;
          tStart = ch.startMs ?? Math.min(prevCue.startMs, cue.startMs);
          tEnd = ch.endMs ?? Math.max(prevCue.endMs, cue.endMs);
          idLabel = `#${pad3(ch.cueIndex)} + #${pad3(ch.cueIndex + 1)} → #${pad3(ch.cueIndex)}`;
          const actionTag = ch.action === 'merge' ? 'Gộp 2 cue' : ch.action === 'keep_first' ? `Giữ #${pad3(ch.cueIndex)}` : `Giữ #${pad3(ch.cueIndex + 1)}`;
          badgeHtmlStr = `<span class="sub-badge sub-badge-duplicate">Cue trùng lặp</span><span class="trim-action-tag">${escape(actionTag)}</span>`;
          beforeText = `${prevCue.original} / ${cue.original}`;
          beforeHtml = `${escape(prevCue.original)} / ${escape(cue.original)}`;
          afterHtml = `<span class="diff-add">${escape(afterOrig)}</span>`;
        } else if (category === 'delete') {
          badgeHtmlStr = '<span class="sub-badge sub-badge-noise">Nhiễu không phải thoại</span>';
          beforeHtml = `<span class="diff-del">${escape(cue.original)}</span>`;
          afterOrig = '';
          afterHtml = '<span class="diff-deleted-note">✕ Đã xoá khỏi file .srt</span>';
          viLabel = 'Lý do:';
          viText = cue.ocrReview?.suggestion?.reason || 'Nhiễu (không phải thoại)';
        } else if (category === 'manual') {
          badgeHtmlStr = '<span class="sub-badge sub-badge-manual">Sửa tay</span>';
          const diff = OcrReview.charDiffHtml(cue.original, afterOrig, escape);
          beforeHtml = diff.beforeHtml;
          afterHtml = diff.afterHtml;
          hasEditedVi = Boolean((ch.translated ?? '') !== (cue.translated ?? '') && (cue.translated || ch.translated));
          viText = viAfter;
        } else {
          badgeHtmlStr = '<span class="sub-badge sub-badge-pending">Giữ gốc</span>';
          afterOrig = cue.original;
          beforeHtml = escape(cue.original);
          afterHtml = escape(cue.original);
        }

        return {
          cueIndex: ch.cueIndex,
          category,
          idLabel,
          timeText: `${shortTime(tStart)} – ${shortTime(tEnd)}`,
          badgeHtml: badgeHtmlStr,
          beforeHtml,
          afterHtml,
          beforeText,
          afterOrig,
          isDeleted: category === 'delete',
          hasEditedVi,
          viBefore,
          viAfter,
          viLabel,
          viText,
        };
      })
      .filter(Boolean);

    let statusPillHtml = '<span class="status-pill ready"><span class="status-dot"></span>Sẵn sàng lưu</span>';
    if (isSaving) statusPillHtml = '<span class="status-pill saving"><span class="ocr-spinner ocr-spinner-xs"></span>Đang lưu…</span>';
    else if (isError) statusPillHtml = '<span class="status-pill error">Lưu thất bại</span>';
    else if (isEmpty) statusPillHtml = '<span class="status-pill empty">Chưa có thay đổi</span>';

    const catMeta = [
      { key: 'trim', label: 'Bỏ ký tự thừa', dot: 'dot-trim' },
      { key: 'mismatch', label: 'Sửa chữ frame', dot: 'dot-mismatch' },
      { key: 'duplicate', label: 'Gộp cue trùng', dot: 'dot-duplicate' },
      { key: 'delete', label: 'Xoá cue nhiễu', dot: 'dot-delete' },
      { key: 'manual', label: 'Sửa tay', dot: 'dot-manual' },
      { key: 'sign', label: 'Chữ cảnh', dot: 'dot-keep' },
      { key: 'keep', label: 'Giữ nguyên gốc', dot: 'dot-keep' },
    ].filter((item) => catCounts[item.key] > 0);

    if (previewFilter !== 'all' && !catMeta.some((item) => item.key === previewFilter)) {
      previewFilter = 'all';
    }

    const filterEnabled = catMeta.length > 1 && !isSaving;
    const breakdownHtml = catMeta.length
      ? `<div class="breakdown-row">
          ${catMeta.length > 1 ? `<button type="button" class="filter-pill${previewFilter === 'all' ? ' active' : ''}" data-preview-cat="all"${isSaving ? ' disabled' : ''}>Tất cả <strong>${fmtCount(changedCount)}</strong></button>` : ''}
          ${catMeta
            .map((item) => `
              <button type="button" class="filter-pill${catMeta.length === 1 ? ' static' : ''}${filterEnabled && previewFilter === item.key ? ' active' : ''}" data-preview-cat="${item.key}"${filterEnabled ? '' : ' disabled'}>
                <span class="dot-kind ${item.dot}"></span>
                <strong>${fmtCount(catCounts[item.key])}</strong> ${item.label}
              </button>`)
            .join('')}
        </div>`
      : '';

    let bannerHtml = '';
    if (isSaving) {
      bannerHtml = `
        <div class="state-banner saving" role="status">
          <span class="ocr-spinner ocr-spinner-blue"></span>
          <div class="state-banner-body">
            <strong>Đang tạo bản sao lưu .bak và ghi ${fmtCount(changedCount)} thay đổi…</strong>
          </div>
        </div>
      `;
    } else if (isError) {
      const isBakErr = /backup|\.bak/i.test(saveError);
      bannerHtml = `
        <div class="state-banner-err" role="alert">
          <div class="state-banner-err-title">${isBakErr ? 'Không tạo được bản sao lưu (.bak)' : 'Không ghi được file phụ đề'}</div>
          <div class="state-banner-err-desc">
            Lỗi: <code>${escape(saveError)}</code><br/>
            Đã dừng lưu để bảo vệ file phụ đề gốc — <strong>${fmtCount(origCount)} cue hiện tại chưa bị thay đổi</strong>.
          </div>
          <div class="state-banner-err-actions">
            <button type="button" class="sub-btn sub-btn-primary" data-commit-save>↻ Thử ghi lại</button>
            <button type="button" class="sub-btn" data-history-open-folder>📁 Mở thư mục sub</button>
          </div>
        </div>
      `;
    } else if (message) {
      bannerHtml = `
        <div class="state-banner success" role="status">
          <div class="state-banner-body">${escape(message)}</div>
        </div>
      `;
    }

    const showSearch = entries.length > 10;
    let visibleEntries = entries;
    if (previewFilter !== 'all') {
      visibleEntries = visibleEntries.filter((entry) => entry.category === previewFilter);
    }
    const query = previewSearch.trim().toLowerCase();
    if (showSearch && query) {
      visibleEntries = visibleEntries.filter((entry) =>
        entry.idLabel.toLowerCase().includes(query)
        || entry.beforeText.toLowerCase().includes(query)
        || entry.afterOrig.toLowerCase().includes(query)
        || entry.viText.toLowerCase().includes(query)
        || entry.viAfter.toLowerCase().includes(query));
    }

    const renderDiffCard = (entry) => `
      <article class="diff-card" data-cue-id="${entry.cueIndex + 1}">
        <div class="diff-card-head">
          <div class="diff-card-head-left">
            <span class="cue-id">${escape(entry.idLabel)}</span>
            ${entry.badgeHtml}
          </div>
          <div class="diff-card-head-right">
            <span class="mono-time">${escape(entry.timeText)}</span>
          </div>
        </div>
        <div class="diff-pair">
          <div class="diff-side before">
            <div class="diff-side-label">Trước (bản gốc)</div>
            <div class="diff-zh">${entry.beforeHtml}</div>
            ${entry.hasEditedVi ? `<div class="diff-vi-inline">Dịch: ${escape(entry.viBefore)}</div>` : ''}
          </div>
          <div class="diff-side after${entry.isDeleted ? ' deleted' : ''}">
            <div class="diff-side-label">Sau (file sẽ lưu)</div>
            <div class="diff-zh">${entry.afterHtml}</div>
            ${entry.hasEditedVi ? `<div class="diff-vi-inline">Dịch: <span class="diff-add">${escape(entry.viAfter)}</span></div>` : ''}
          </div>
        </div>
        ${!entry.hasEditedVi && entry.viText ? `
          <div class="diff-vi-bar">
            <span class="diff-vi-tag">${entry.viLabel}</span>
            <span>${escape(entry.viText)}</span>
          </div>
        ` : ''}
      </article>
    `;

    const bodyContent = isEmpty
      ? `
        <div class="empty-preview-card">
          <div class="empty-icon-box">
            <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z"/><polyline points="14 2 14 8 20 8"/><line x1="9" y1="15" x2="15" y2="15"/></svg>
          </div>
          <div class="empty-title">Chưa có thay đổi nào được chọn</div>
          <div class="empty-desc">
            ${stats.pending > 0
              ? `Còn <strong>${fmtCount(stats.pending)} mục</strong> có đề xuất sửa đang chờ trong danh sách. Chọn ít nhất 1 mục trước khi ghi vào file sub.`
              : allSigns().some((item) => signStatusOf(item) === 'pending')
                ? 'Còn chữ cảnh chờ duyệt trong danh sách.'
                : 'Không có thay đổi mới. Bấm Ghi vào file sub để hoàn tất.'}
          </div>
          <button type="button" class="sub-btn sub-btn-primary" data-go-list${isSaving ? ' disabled' : ''}>${stats.pending > 0 ? `‹ Quay lại duyệt (${fmtCount(stats.pending)} mục chờ)` : '‹ Quay lại danh sách'}</button>
        </div>
      `
      : `
        ${showSearch ? `
          <div class="many-toolbar">
            <div class="search-box">
              <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><circle cx="11" cy="11" r="8"/><line x1="21" y1="21" x2="16.65" y2="16.65"/></svg>
              <input type="search" class="search-input" placeholder="Tìm #cue hoặc nội dung sửa..." value="${escape(previewSearch)}" data-preview-search${isSaving ? ' disabled' : ''} />
            </div>
            <span class="many-count">${fmtCount(visibleEntries.length)}${previewFilter === 'all' && !query ? ` / ${fmtCount(changedCount)}` : ''} cue</span>
          </div>
        ` : ''}
        <div class="diff-list">
          ${visibleEntries.length
            ? visibleEntries.map(renderDiffCard).join('')
            : '<div class="empty-preview-card"><div class="empty-desc">Không tìm thấy cue khớp bộ lọc hiện tại.</div></div>'}
        </div>
      `;

    let footerLeftHtml = '';
    if (isEmpty) {
      footerLeftHtml = '<span class="commit-left-note muted">Chưa có thay đổi để lưu</span>';
    } else if (stats.pending > 0) {
      footerLeftHtml = `<button type="button" class="sub-btn sub-btn-sm" data-go-list${isSaving ? ' disabled' : ''}>Duyệt tiếp (${fmtCount(stats.pending)} còn chờ)</button>`;
    } else {
      footerLeftHtml = '<span class="commit-left-note">✓ Đã rà soát xong</span>';
    }

    let primaryBtnHtml = '';
    if (isSaving) {
      primaryBtnHtml = '<button type="button" class="sub-btn sub-btn-primary" disabled data-commit-save><span class="ocr-spinner"></span>Đang lưu…</button>';
    } else if (isError) {
      primaryBtnHtml = '<button type="button" class="sub-btn sub-btn-primary" data-commit-save>↻ Thử ghi lại</button>';
    } else if (isEmpty) {
      primaryBtnHtml = `<button type="button" class="sub-btn sub-btn-primary" ${stats.pending > 0 || allSigns().some((item) => signStatusOf(item) === 'pending') ? 'disabled' : ''} data-commit-save>Ghi vào file sub</button>`;
    } else {
      primaryBtnHtml = `<button type="button" class="sub-btn sub-btn-primary" data-commit-save>✓ Ghi ${fmtCount(changedCount)} thay đổi vào file sub</button>`;
    }

    const oldestBackup = backups.length ? backups[backups.length - 1] : null;
    const oldestTime = oldestBackup ? formatBackupTime(oldestBackup.createdAt) : '';
    const oldestSize = oldestBackup ? formatBytes(oldestBackup.sizeBytes) : '';
    let footerSafetyHtml = `
        <div class="bak-safety-line">
          <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M12 22s8-4 8-10V5l-8-3-8 3v7c0 6 8 10 8 10z"/><polyline points="9 12 11 14 15 10"/></svg>
          <span>Tự động tạo bản sao lưu <span class="bak-code">.bak</span> trước khi ghi đè file phụ đề</span>
        </div>
    `;
    if (!isEmpty && backupLimit === 1 && backups.length >= 1) {
      footerSafetyHtml = `
        <div class="bak-warn-line" role="status">
          <span aria-hidden="true">⚠️</span>
          <span><strong>Chính sách 1 bản:</strong> Đã có 1 bản .bak (${escape(oldestTime)} · ${escape(oldestSize)}). Lưu lần này sẽ <strong>ghi đè mất bản gốc ban đầu</strong>.</span>
        </div>
      `;
    } else if (!isEmpty && backupLimit && backups.length >= backupLimit) {
      footerSafetyHtml = `
        <div class="bak-info-line" role="status">
          <span aria-hidden="true">🛡</span>
          <span><strong>Xoay vòng ${backupLimit} bản:</strong> Đang giữ ${backups.length}/${backupLimit} bản — lưu lần này tạo bản mới và xoá bản cũ nhất (${escape(oldestTime)}).</span>
        </div>
      `;
    }

    const previewSourceHtml = typeof SubtitleSource !== 'undefined'
      ? SubtitleSource.renderSourcePill({ source: bundle?.source || 'hardsub-ocr', ocrEngine: bundle?.ocrEngine, inline: true })
      : '';

    return `
      <div class="ocr-topbar">
        <div class="ocr-topbar-row">
          <div class="ocr-topbar-left">
            <button type="button" class="back-btn" data-go-list${isSaving ? ' disabled' : ''}>‹ Quay lại</button>
            <h2 class="ocr-h1">Xem trước kết quả</h2>
            ${statusPillHtml}
          </div>
          <div class="ocr-topbar-right">
            <button type="button" class="sub-btn sub-btn-sm" data-undo${!history.length || isSaving ? ' disabled' : ''}>↶ Hoàn tác</button>
          </div>
        </div>
        <div class="video-meta-bar">
          <span class="video-meta-title">${escape(bundle.title || fileName)}</span>
          <div class="video-meta-right">${previewSourceHtml}<span class="video-meta-count">${cueDelta !== 0 ? `${fmtCount(origCount)} → ${fmtCount(afterCount)} cue (${cueDelta})` : `${fmtCount(origCount)} cue`}</span></div>
        </div>
      </div>

      <div class="detail-body preview-body">
        ${bannerHtml}
        <div class="preview-summary">
          <div class="summary-headline-row">
            <div class="summary-primary-stat">
              <span class="summary-ratio"><span class="${isEmpty ? '' : 'accent'}">${fmtCount(changedCount)}</span> / ${fmtCount(origCount)} cue sẽ đổi</span>
              <span class="summary-unchanged">· ${fmtCount(unchangedCount)} giữ nguyên</span>
            </div>
            ${stats.pending > 0 ? `<span class="summary-delta-pill pending">${fmtCount(stats.pending)} còn chờ</span>` : ''}
          </div>
          ${breakdownHtml}
        </div>
        ${bodyContent}
      </div>

      <footer class="commit-footer">
        ${footerSafetyHtml}
        <div class="commit-actions-row">
          ${footerLeftHtml}
          <div class="commit-right-group">
            ${primaryBtnHtml}
          </div>
        </div>
      </footer>
    `;
  };

  const formatHistorySource = (source) => {
    const s = String(source || '').toLowerCase();
    if (s === 'manual') return 'Sửa tay';
    if (s === 'bulk-trim') return 'Áp dụng hàng loạt';
    if (s === 'trim' || s === 'ocr-suggestion' || s.includes('ocr')) return 'Đề xuất OCR';
    return source ? String(source) : 'Đề xuất OCR';
  };

  const renderHistory = () => {
    const summary = OcrReview.summarizeHistory(bundle);
    const { origCount, sourceLabel, entries, counts, unchangedTotal, unchangedSamples, latestEditedAt } = summary;
    if (!historyExpandInitialized) {
      historyExpandedKeys.clear();
      if (entries.length > 0 && entries.length <= 5) {
        historyExpandAll = true;
        for (const item of entries) historyExpandedKeys.add(item.historyKey);
      } else {
        historyExpandAll = false;
      }
      historyExpandInitialized = true;
    }

    const filteredEntries = OcrReview.filterHistoryEntries(entries, {
      filter: historyFilter,
      query: historySearch,
      showUnchanged: historyShowUnchanged,
      unchangedSamples,
    });
    const visibleEntries = filteredEntries.slice(0, historyRenderCap);
    const allVisibleOpen = visibleEntries.length > 0 && visibleEntries.every((item) => historyExpandedKeys.has(item.historyKey));
    const isEmpty = entries.length === 0;
    const updatedTimeText = latestEditedAt ? formatBackupTime(latestEditedAt) : (backups[0]?.createdAt ? formatBackupTime(backups[0].createdAt) : '—');

    const bannerHtml = summary.isLegacy
      ? `<div class="state-banner legacy" role="status">
           <span><strong>Chưa ghi lịch sử chi tiết cho phiên này:</strong> File cũ chưa lưu bản gốc trước khi sửa. Đang liệt kê ${fmtCount(entries.length)} cue từ <code>ocrReview.decision</code>.</span>
         </div>`
      : `<div class="state-banner readonly">
           <span><strong>Chế độ chỉ đọc:</strong> Đối chiếu trực tiếp <strong>Bản gốc</strong> và <strong>Bản hiện tại</strong> theo từng cue.</span>
           <span class="mono-time">Cập nhật: ${escape(updatedTimeText)}</span>
         </div>`;

    const toolbarHtml = isEmpty ? '' : `
      <div class="history-toolbar">
        <div class="history-toolbar-top">
          <div class="search-box">
            <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="11" cy="11" r="8"/><line x1="21" y1="21" x2="16.65" y2="16.65"/></svg>
            <input type="search" class="search-input" placeholder="Tìm chữ Hán, tiếng Việt hoặc #cue…" value="${escape(historySearch)}" data-history-search />
          </div>
          <div class="history-jump-wrap">
            <input type="text" class="history-jump-input" placeholder="#369" value="${escape(historyJumpInput)}" data-history-jump-input aria-label="Tới số cue" />
            <button type="button" class="sub-btn sub-btn-sm" data-history-jump-btn>Tới cue</button>
          </div>
        </div>
        <div class="history-filter-chips" role="tablist" aria-label="Lọc theo loại thao tác">
          <button type="button" class="filter-chip${historyFilter === 'all' ? ' active' : ''}" data-history-filter="all">Tất cả <span class="chip-count">${fmtCount(counts.all)}</span></button>
          <button type="button" class="filter-chip${historyFilter === 'trim' ? ' active' : ''}" data-history-filter="trim">Bỏ ký tự thừa <span class="chip-count">${fmtCount(counts.trim)}</span></button>
          <button type="button" class="filter-chip${historyFilter === 'manual' ? ' active' : ''}" data-history-filter="manual">Sửa tay <span class="chip-count">${fmtCount(counts.manual)}</span></button>
          <button type="button" class="filter-chip${historyFilter === 'merge' ? ' active' : ''}" data-history-filter="merge">Gộp <span class="chip-count">${fmtCount(counts.merge)}</span></button>
          <button type="button" class="filter-chip${historyFilter === 'delete' ? ' active' : ''}" data-history-filter="delete">Xoá <span class="chip-count">${fmtCount(counts.delete)}</span></button>
        </div>
      </div>
    `;

    const renderHistoryRow = (entry) => {
      const isOpen = historyExpandedKeys.has(entry.historyKey);
      const isHighlight = historyJumpKey === entry.historyKey;
      const diff = entry.hasBeforeText
        ? OcrReview.charDiffHtml(entry.originalBefore || '', entry.originalAfter || '', escape)
        : { beforeHtml: '', afterHtml: escape(entry.originalAfter || '') };

      let compactPreview = '';
      if (entry.category === 'delete') {
        compactPreview = entry.hasBeforeText
          ? `<span class="diff-del">${escape(entry.originalBefore)}</span> <span class="c-arrow">→</span> <span class="cue-meta-sub">Đã xoá</span>`
          : `<span class="cue-meta-sub">Đã xoá khỏi file .srt</span>`;
      } else if (entry.category === 'keep') {
        compactPreview = `<span>${escape(entry.originalAfter || '')}</span>`;
      } else if (!entry.hasBeforeText) {
        compactPreview = `<span class="cue-meta-sub">Chưa ghi bản gốc</span> <span class="c-arrow">→</span> <span>${escape(entry.originalAfter || '')}</span>`;
      } else {
        compactPreview = `${diff.beforeHtml} <span class="c-arrow">→</span> ${diff.afterHtml}`;
      }

      let beforeDetailHtml = '';
      if (!entry.hasBeforeText) {
        beforeDetailHtml = '<span class="cue-meta-sub">Chưa ghi bản gốc trước sửa (file cũ)</span>';
      } else if (entry.category === 'merge' && entry.mergedFrom.length) {
        beforeDetailHtml = `<div class="merge-sub">${entry.mergedFrom.map((m) =>
          `<div class="merge-sub-row"><span class="cue-id">#${m.id}</span><span class="mono-time">${shortTime(m.startMs)} – ${shortTime(m.endMs)}</span><span class="diff-zh">${escape(m.original)}</span></div>`
        ).join('')}</div>`;
      } else if (entry.category === 'delete') {
        beforeDetailHtml = `<span class="diff-zh"><span class="diff-del">${escape(entry.originalBefore)}</span></span>`;
      } else {
        beforeDetailHtml = `<span class="diff-zh">${diff.beforeHtml}</span>`;
      }

      let afterDetailHtml = '';
      if (entry.category === 'delete') {
        afterDetailHtml = '<span class="cue-meta-sub">Đã xoá khỏi file .srt (không còn trong bản hiện tại)</span>';
      } else if (entry.category === 'merge') {
        afterDetailHtml = `<span class="diff-zh"><span class="diff-add">${escape(entry.originalAfter || '')}</span></span>`;
      } else {
        afterDetailHtml = `<span class="diff-zh">${diff.afterHtml}</span>`;
      }

      const viText = entry.translatedBefore && entry.translatedAfter && entry.translatedBefore !== entry.translatedAfter
        ? `${entry.translatedBefore} → ${entry.translatedAfter}`
        : (entry.translatedAfter || entry.translatedBefore || '');
      const metaParts = [formatHistorySource(entry.source)];
      if (entry.editedAt) metaParts.push(formatBackupTime(entry.editedAt));
      if (entry.reason) metaParts.push(entry.reason);

      return `
        <div class="c-item${isOpen ? ' open' : ''}${isHighlight ? ' is-highlight' : ''}" data-history-key="${escape(entry.historyKey)}">
          <button type="button" class="c-item-summary" data-history-toggle="${escape(entry.historyKey)}" aria-expanded="${isOpen ? 'true' : 'false'}">
            <div class="c-item-main">
              <span class="cue-id">#${entry.id}</span>
              <span class="mono-time">${shortTime(entry.startMs)} – ${shortTime(entry.endMs)}</span>
              <span class="act-chip act-${entry.category}">${escape(entry.actionLabel)}</span>
              <span class="c-inline-preview">${compactPreview}</span>
            </div>
            <span class="c-chevron" aria-hidden="true">${isOpen ? '▾' : '▸'}</span>
          </button>
          <div class="c-item-detail">
            ${entry.category === 'keep' ? `
              <div class="diff-line keep-line">
                <span class="diff-tag">Giữ nguyên</span>
                <div><span class="diff-zh">${escape(entry.originalAfter || '')}</span></div>
              </div>
            ` : `
              <div class="diff-line before">
                <span class="diff-tag">Gốc</span>
                <div>${beforeDetailHtml}</div>
              </div>
              <div class="diff-line ${entry.category === 'delete' ? 'deleted-after' : 'after'}">
                <span class="diff-tag">${entry.category === 'delete' ? 'Đã xoá' : 'Hiện tại'}</span>
                <div>${afterDetailHtml}</div>
              </div>
            `}
            <div class="a-card-foot">
              <span class="cue-vi">${escape(viText)}</span>
              <span class="cue-meta-sub">${escape(metaParts.join(' · '))}</span>
            </div>
          </div>
        </div>
      `;
    };

    let bodyContent = '';
    if (isEmpty) {
      bodyContent = `
        <div class="empty-box">
          <div class="empty-title">Không có thay đổi nào</div>
          <div class="empty-desc">Bản phụ đề này đã sạch sẵn (${fmtCount(origCount)} cue giữ nguyên), chưa phát sinh thao tác sửa, xoá hoặc gộp cue nào.</div>
          <div class="action-group" style="margin-top:4px;">
            <button type="button" class="sub-btn sub-btn-primary" data-history-export ${busy || (typeof SubtitleStatus !== 'undefined' && !SubtitleStatus.canExport(bundle)) ? 'disabled aria-disabled="true" title="Chờ dịch xong"' : ''}>↓ Xuất .srt</button>
            <button type="button" class="btn-ghost" data-history-open-folder ${busy ? 'disabled' : ''}>📁 Mở thư mục sub</button>
          </div>
        </div>
      `;
    } else if (!filteredEntries.length) {
      bodyContent = `
        <div class="empty-box">
          <div class="empty-title">Không có mục nào khớp bộ lọc</div>
          <div class="empty-desc">Thử xoá từ khoá tìm kiếm hoặc chọn bộ lọc "Tất cả".</div>
          <button type="button" class="sub-btn" data-history-reset-filter>Đặt lại bộ lọc</button>
        </div>
      `;
    } else {
      bodyContent = `
        <div class="c-list-head">
          <span class="cue-meta-sub">Bấm vào từng dòng để xem chi tiết Gốc ↔ Hiện tại</span>
          <button type="button" class="btn-ghost btn-xs" data-history-toggle-all>${allVisibleOpen ? 'Thu gọn tất cả' : 'Mở rộng tất cả'}</button>
        </div>
        <div class="c-list">
          ${visibleEntries.map(renderHistoryRow).join('')}
        </div>
        ${filteredEntries.length > visibleEntries.length ? `
          <div class="history-more-bar">
            <span class="cue-meta-sub">Đang hiển thị ${fmtCount(visibleEntries.length)}/${fmtCount(filteredEntries.length)} mục khớp bộ lọc</span>
            <button type="button" class="sub-btn sub-btn-sm" data-history-show-more>Hiển thị thêm</button>
          </div>
        ` : ''}
      `;
    }

    const unchangedBarHtml = !isEmpty && unchangedTotal > 0 ? `
      <div class="unchanged-bar">
        <span><strong>${fmtCount(unchangedTotal)} cue giữ nguyên</strong> (ẩn mặc định để tập trung vào chỗ đã sửa)</span>
        <button type="button" class="btn-ghost btn-xs" data-history-toggle-unchanged>${historyShowUnchanged ? 'Ẩn cue giữ nguyên' : 'Xem mẫu giữ nguyên'}</button>
      </div>
    ` : '';

    const historySourceHtml = typeof SubtitleSource !== 'undefined'
      ? SubtitleSource.renderSourcePill({ source: summary.source || bundle?.source || 'hardsub-ocr', ocrEngine: summary.ocrEngine || bundle?.ocrEngine, inline: true })
      : `<span>${escape(sourceLabel)}</span>`;

    return `
      <div class="ocr-topbar">
        <div class="ocr-topbar-row">
          <div class="ocr-topbar-left">
            <button type="button" class="back-btn" data-close>‹ Thư viện</button>
            <span class="ocr-h1">Lịch sử sửa</span>
            <span class="badge-clean">● Đã sạch</span>
          </div>
          <button type="button" class="btn-ghost btn-xs" data-history-export ${busy || (typeof SubtitleStatus !== 'undefined' && !SubtitleStatus.canExport(bundle)) ? 'disabled aria-disabled="true" title="Chờ dịch xong"' : ''}>↓ Xuất .srt</button>
        </div>
        <div class="video-meta-bar">
          <span class="video-meta-title">${escape(bundle.title || fileName)}</span>
          <div class="video-meta-right"><span class="video-meta-count">${fmtCount(origCount)} cue</span>${historySourceHtml}</div>
        </div>
      </div>

      ${message ? `<div class="ocr-review-notice" style="margin:10px 16px 0;" role="status">${escape(message)}</div>` : ''}

      <div class="detail-body">
        ${bannerHtml}
        ${toolbarHtml}
        ${bodyContent}
        ${unchangedBarHtml}
      </div>

      <div class="action-footer">
        <span class="file-meta">Chế độ chỉ đọc · Bản đã lưu</span>
        <div class="action-group">
          <button type="button" class="btn-ghost" data-history-open-folder ${busy ? 'disabled' : ''}>📁 Mở thư mục sub</button>
          <button type="button" class="sub-btn sub-btn-primary" data-close>Quay lại Thư viện</button>
        </div>
      </div>
    `;
  };

  const render = () => {
    if (!fileName) return;
    clearTimeout(signPreviewTimer);
    signPreviewVersion++;
    bulkMenuOpen = false;
    if (renderedViewState === 'list') {
      listScrollTop = panel.querySelector('.queue-scroll')?.scrollTop || 0;
      if (viewState !== 'list') openedKey = viewState === 'detail' ? currentKey : null;
    }
    if (!bundle) {
      renderedViewState = null;
      panel.innerHTML = `
        <div class="app-topbar"><div class="topbar-left">
          <button type="button" class="back-btn" data-close>‹ Thư viện</button>
          <div class="title-stack"><div class="app-h1">Duyệt &amp; Sửa Sub</div></div>
        </div></div>
        <div class="detail-body">
          ${message ? `<div class="state-banner error" role="status"><div class="state-banner-body"><div class="state-banner-title">Không thể tải dữ liệu</div><div class="state-banner-desc">${escape(message)}</div></div></div>` : `
            <div class="ocr-loading-status" role="status"><span class="spinner" aria-hidden="true"></span><span>Đang tải dữ liệu…</span></div>
            <div class="ocr-loading-skeleton" aria-hidden="true">
              <div class="sk-row ocr-loading-heading"></div>
              <div class="sk-row"></div><div class="sk-row"></div><div class="sk-row"></div><div class="sk-row"></div>
            </div>`}
        </div>`;
      return;
    }
    if (viewState === 'history') {
      const scrollTop = renderedViewState === 'history' ? panel.querySelector('.detail-body')?.scrollTop : undefined;
      panel.innerHTML = renderHistory();
      if (scrollTop !== undefined) panel.querySelector('.detail-body').scrollTop = scrollTop;
      renderedViewState = viewState;
      return;
    }
    const returningToList = viewState === 'list' && renderedViewState !== 'list';
    if (filter !== listFilter || onlyPending !== listOnlyPending) listScrollTop = 0;
    listFilter = filter;
    listOnlyPending = onlyPending;
    renderedViewState = viewState;
    const items = allItems();
    const signs = allSigns();
    const entries = new Map([...items, ...signs].map((item) => [OcrReview.key(item), item]));
    const detailPool = visibleKeys.map((key) => entries.get(key)).filter(Boolean);
    const stats = computeStats(items);
    const isSignContext = String(currentKey || '').startsWith('sign:');
    if (!currentKey && items.length) {
      const firstPend = items.find(isPending) || items[0];
      currentKey = OcrReview.key(firstPend);
    }
    const currentItem = isSignContext
      ? (signs.find((it) => OcrReview.key(it) === currentKey) || signs[0] || null)
      : findItem(items, currentKey);
    if (currentItem) currentKey = OcrReview.key(currentItem);

    if (viewState === 'preview') {
      panel.innerHTML = renderState5(items, stats);
    } else if (viewState === 'edit' && currentItem) {
      panel.innerHTML = renderState4(detailPool, currentItem);
    } else if (viewState === 'detail' && currentItem) {
      panel.innerHTML = currentItem.source === 'sign'
        ? renderSignDetail(detailPool, currentItem)
        : OcrReview.categoryOf(currentItem.cue) === 'duplicate'
          ? renderState3(detailPool, currentItem)
          : renderState2(detailPool, currentItem);
    } else {
      panel.innerHTML = renderState1(items, stats);
      const scroller = panel.querySelector('.queue-scroll');
      if (scroller) {
        scroller.scrollTop = listScrollTop;
        const selected = returningToList && openedKey && currentKey !== openedKey && scroller.querySelector('.queue-row.selected');
        if (selected) {
          const row = selected.getBoundingClientRect();
          const viewport = scroller.getBoundingClientRect();
          if (row.top < viewport.top) scroller.scrollTop += Math.floor(row.top - viewport.top);
          else if (row.bottom > viewport.bottom) scroller.scrollTop += Math.ceil(row.bottom - viewport.bottom);
        }
      }
    }
    hydrateEvidenceImages();
    frameResizeObserver?.disconnect();
    if (typeof ResizeObserver !== 'undefined') {
      frameResizeObserver = new ResizeObserver((entries) => {
        for (const entry of entries) {
          const strip = entry.target;
          const width = strip.clientWidth;
          if (strip.dataset.frameWidth && Number(strip.dataset.frameWidth) !== width) {
            strip.scrollTo({ left: Number(strip.closest('.frame-card').dataset.frameCurrent) * width, behavior: 'instant' });
          }
          strip.dataset.frameWidth = String(width);
        }
      });
      panel.querySelectorAll('.frame-strip').forEach((strip) => frameResizeObserver.observe(strip));
    }
  };

  const stageAction = (item, actionObj, advance = true) => {
    const k = OcrReview.key(item);
    const prev = staged[k] ? { ...staged[k] } : null;
    const isMerge = (action) => ['merge', 'keep_first', 'keep_second'].includes(action);
    if (prev && (isMerge(prev.action) || isMerge(actionObj.action)) && prev.action !== actionObj.action && (['manual', 'replace'].includes(prev.action) || ['manual', 'replace'].includes(actionObj.action))) {
      message = `Cue #${item.index + 1} đụng thao tác gộp cue #${item.index}–#${item.index + 1}. Nhấn Danh sách rồi Hoàn tác để bỏ thay đổi trước khi tiếp tục.`;
      render();
      return;
    }
    history.push({ keys: [k], prev: { [k]: prev }, viewState, currentKey });
    staged[k] = actionObj;
    message = '';
    saveError = '';
    if (advance) {
      const entries = new Map(allItems().map((entry) => [OcrReview.key(entry), entry]));
      const items = visibleKeys.map((key) => entries.get(key)).filter(Boolean);
      const idx = items.findIndex((it) => OcrReview.key(it) === k);
      const next = items.slice(idx + 1).find(isPending) || items.find(isPending);
      if (next) {
        currentKey = OcrReview.key(next);
        if (viewState === 'edit') viewState = 'detail';
      } else {
        viewState = 'preview';
      }
    }
    render();
  };

  const stageBatchCategory = async (kind) => {
    if (busy || !['replace', 'noise', 'duplicate'].includes(kind)) return;
    const { candidates, excluded } = batchCandidates(allItems(), kind);
    if (!candidates.length) return;
    const count = candidates.length;
    const configs = {
      replace: { title: `Sửa ${count} cue theo đề xuất?`, label: 'Sửa chữ theo đề xuất', description: 'Bỏ ký tự thừa và sửa chữ OCR đọc sai theo đề xuất.', unit: 'cue', action: `Sửa ${count} cue`, reason: 'Không có đề xuất sửa chữ khác nội dung gốc.' },
      noise: { title: `Xoá ${count} cue nhiễu?`, label: 'Xoá cue nhiễu', description: 'Đánh dấu xoá các cue chữ nền, logo, không phải lời thoại.', unit: 'cue', action: `Xoá ${count} cue`, reason: 'Cần xem tay: có nhiều chữ Hán, có thể là lời thoại, hoặc xung đột với thao tác đã chọn.' },
      duplicate: { title: `Gộp ${count} cặp cue trùng?`, label: 'Gộp cặp cue trùng', description: 'Gộp hai cue cùng một câu thành một cue, ưu tiên câu đầy đủ hơn.', unit: 'cặp', action: `Gộp ${count} cặp`, reason: 'Thiếu cue trước, chồng lấn với cặp khác hoặc xung đột với thao tác đã chọn.' },
    };
    const config = configs[kind];
    const danger = kind === 'noise';
    const summary = `<div class="confirm-summary-list"><div class="confirm-stat-row is-apply${danger ? ' is-danger' : ''}"><div class="confirm-stat-text"><span class="confirm-stat-label">${config.label}</span><span class="confirm-stat-desc">${config.description}</span></div><span class="confirm-stat-badge">${count} ${config.unit}</span></div>${excluded ? `<div class="confirm-stat-row is-skip"><div class="confirm-stat-text"><span class="confirm-stat-label">Giữ lại (bỏ qua)</span><span class="confirm-stat-desc">${config.reason}</span></div><span class="confirm-stat-badge">${excluded} mục</span></div>` : '<div class="confirm-all-clear">✓ Không có mục nào bị bỏ qua — tất cả mục đang chờ đều đủ điều kiện.</div>'}</div><div class="confirm-safety-note"><strong>Chưa ghi file:</strong> bấm <strong>Lưu file sub</strong> mới ghi xuống ổ đĩa. <strong>Hoàn tác được trước khi lưu.</strong></div>`;
    const choice = await reviewDialog(`<span class="confirm-kind-dot${danger ? ' is-danger' : ''}" aria-hidden="true"></span>${config.title}`, summary,
      `<button type="button" class="sub-btn" data-choice="cancel">Hủy</button><button type="button" class="sub-btn ${danger ? 'sub-btn-danger' : 'sub-btn-primary'}" data-choice="confirm">${config.action}</button>`, true);
    if (choice !== 'confirm' || busy) return;
    const current = batchCandidates(allItems(), kind);
    if (current.candidates.length !== candidates.length || current.candidates.some((item, i) => item.index !== candidates[i].index)) {
      message = 'Danh sách đã thay đổi. Vui lòng xác nhận lại.';
      render();
      return;
    }
    const keys = [], prev = {};
    for (const item of current.candidates) {
      const { cue, index } = item;
      const k = OcrReview.key(item);
      keys.push(k);
      prev[k] = staged[k] ? { ...staged[k] } : null;
      const base = { cueIndex: index, expectedStartMs: cue.startMs, expectedOriginal: cue.original };
      if (kind === 'replace') staged[k] = { action: 'replace', ...base, original: cue.ocrReview.suggestion.keep, translated: cue.translated };
      else if (kind === 'noise') staged[k] = { action: 'delete', ...base };
      else {
        const previous = bundle.cues[index - 1];
        const recIsSecond = cue.original.length >= previous.original.length;
        const chosen = recIsSecond ? cue : previous;
        staged[k] = { action: 'merge', ...base, keepIndex: recIsSecond ? index : index - 1, startMs: Math.min(previous.startMs, cue.startMs), endMs: Math.max(previous.endMs, cue.endMs), original: chosen.original, translated: chosen.translated };
      }
    }
    history.push({ keys, prev, viewState, currentKey });
    saveError = '';
    message = `Đã xử lý tạm ${keys.length} mục; bỏ qua ${current.excluded} mục không đủ điều kiện hoặc xung đột. Chưa lưu vào file sub.`;
    render();
  };

  const undo = () => {
    const entry = history.pop();
    if (!entry) return;
    OcrReview.applyUndoEntry(staged, entry);
    if (entry.currentKey) currentKey = entry.currentKey;
    if (entry.viewState) viewState = entry.viewState;
    saveError = '';
    message = '';
    render();
  };

  // "Hoàn tác nhóm": reverts exactly one group action's staged keys, wherever it sits in the
  // history stack, even if other unrelated actions were staged afterwards (unlike the generic
  // Hoàn tác button above, which only ever pops the most recent entry).
  const undoHistoryEntryById = (id) => {
    if (!OcrReview.undoHistoryEntry(staged, history, id)) return;
    signGroupToggles.delete(`done:${id}`);
    saveError = '';
    message = '';
    render();
  };

  let reviewDialogOpen = false;
  const reviewDialog = async (title, text, actions, bulk = false) => {
    if (reviewDialogOpen) return 'cancel';
    reviewDialogOpen = true;
    const dialog = document.createElement('dialog');
    dialog.className = `subtitle-delete-dialog${bulk ? ' review-confirm-dialog' : ''}`;
    if (bulk) dialog.setAttribute('aria-labelledby', 'ocr-bulk-confirm-title');
    dialog.innerHTML = `<div class="subtitle-delete-head"><h2 class="subtitle-delete-title"${bulk ? ' id="ocr-bulk-confirm-title"' : ''}>${title}</h2><button type="button" class="subtitle-delete-close" data-choice="cancel" aria-label="Đóng">✕</button></div><div class="subtitle-delete-body">${bulk ? text : `<div class="subtitle-delete-info">${text}</div>`}</div><div class="subtitle-delete-actions">${actions}</div>`;
    document.body.appendChild(dialog);
    try {
      dialog.addEventListener('click', (event) => {
        if (event.target === dialog) return dialog.close('cancel');
        const button = event.target.closest('button[data-choice]');
        if (button) dialog.close(button.dataset.choice);
      });
      return await new Promise((resolve) => {
        dialog.addEventListener('close', () => resolve(dialog.returnValue || 'cancel'), { once: true });
        dialog.showModal();
        dialog.querySelector(bulk ? '.subtitle-delete-actions [data-choice="cancel"]' : '[data-choice="cancel"]')?.focus();
      });
    } finally {
      dialog.remove();
      reviewDialogOpen = false;
    }
  };

  const commitSave = async (cleanupEvidence = false) => {
    const changes = Object.values(staged).filter((c) => c.action !== 'deferred');
    if (busy) return;
    const conflict = changes.find((change) => ['merge', 'keep_first', 'keep_second'].includes(change.action) && changes.some((other) => {
      if (other === change || other.cueIndex !== change.cueIndex - 1) return false;
      const keepsPrevious = change.action === 'keep_first' || (change.action === 'merge' && change.keepIndex === other.cueIndex);
      return !((['replace', 'manual'].includes(other.action) && (change.action === 'merge' || keepsPrevious)) || (other.action === 'keep' && keepsPrevious) || (other.action === 'delete' && !keepsPrevious) || (other.action === 'merge' && change.action === 'merge'));
    }));
    if (conflict) {
      saveError = `Thay đổi cue #${conflict.cueIndex} đụng thao tác gộp cue #${conflict.cueIndex}–#${conflict.cueIndex + 1}. Nhấn Hoàn tác để bỏ thay đổi, hoặc lưu riêng từng thao tác.`;
      render();
      return;
    }
    if (changes.some((change) => change.action === 'delete' && bundle.cues[change.cueIndex]?.ocrReview?.suggestion?.keep && OcrReview.hanCount(bundle.cues[change.cueIndex].original) >= 4)) {
      saveError = 'Không thể xoá cue có lời thoại và phần đề xuất giữ lại';
      render();
      return;
    }
    busy = true;
    saveError = '';
    message = '';
    render();
    try {
      const needSignTranslate = OcrReview.signsNeedingTranslation(changes);
      if (needSignTranslate.length) {
        // Dedupe identical original text (e.g. every cue of a grouped sign) into one request each,
        // so the whole group gets back the exact same translated string instead of one independent
        // LLM call per cue, which the backend does not guarantee to answer identically.
        const { uniqueTexts, mapBack } = OcrReview.dedupeTranslateBatch(
          needSignTranslate.map((c) => c.original || c.expectedOriginal),
        );
        const translatedList = await invoke('translate_review_signs', { fileName, items: uniqueTexts });
        needSignTranslate.forEach((c, idx) => {
          const t = translatedList?.[mapBack[idx]];
          if (t) c.translated = t;
        });
      }
      const result = await invoke('commit_ocr_review_changes', {
        fileName,
        expectedToken: token,
        changes,
        cleanupEvidence,
      });
      token = result.token;
      staged = {};
      history = [];
      signSplitKeys = new Set();
      signGroupDrafts = {};
      signSplitDrafts = {};
      signGroupToggles = new Map();
      busy = false;
      saveError = '';
      previewFilter = 'all';
      previewSearch = '';
      const savedFile = fileName;
      const title = bundle?.title || savedFile;
      await window.closeOcrReview();
      if (typeof loadState === 'function') await loadState();
      window.showSaveResultBanner?.(savedFile, title, result);
    } catch (error) {
      busy = false;
      saveError = String(error?.message || error || 'Không rõ nguyên nhân');
      message = '';
      render();
    }
  };

  window.closeOcrReview = async () => {
    if (busy || reviewDialogOpen) return false;
    if (Object.values(staged || {}).some((change) => change.action !== 'deferred')) {
      const choice = await reviewDialog('Thay đổi chưa lưu', 'Lưu thay đổi trước khi đóng?', '<button type="button" class="sub-btn sub-btn-success" data-choice="save">Lưu</button><button type="button" class="sub-btn sub-btn-danger" data-choice="discard">Bỏ thay đổi</button><button type="button" class="btn-ghost" data-choice="cancel">Hủy</button>');
      if (choice === 'save') { await commitSave(); return !fileName; }
      if (choice !== 'discard') return false;
    }
    closeZoom();
    clearTimeout(signPreviewTimer);
    signPreviewVersion++;
    signPreviewClient?.destroy(); signPreviewClient = null;
    detachSignObservers();
    frameResizeObserver?.disconnect();
    focusActivity(false);
    panel.classList.add('hidden');
    fileName = null;
    bundle = null;
    renderedViewState = null;
    pendingBackupAction = null;
    evidenceCache.clear();
    signFrameAttempts.clear();
    opener?.focus?.();
    return true;
  };

  window.openOcrReview = async (name, opts = {}) => {
    if (busy || reviewDialogOpen || (fileName && !await window.closeOcrReview())) return;
    opener = document.activeElement;
    fileName = name;
    bundle = null;
    filter = opts?.initialState === 'sign' ? 'sign' : 'pending';
    viewState = OcrReview.resolveViewState(opts);
    hideDecorativeSigns = true;
    onlyPending = false;
    visibleKeys = [];
    listScrollTop = 0;
    listFilter = undefined;
    listOnlyPending = undefined;
    openedKey = null;
    signOverlayPreview = false;
    currentKey = null;
    staged = {};
    history = [];
    signSplitKeys = new Set();
    signGroupDrafts = {};
    signSplitDrafts = {};
    signGroupToggles = new Map();
    busy = false;
    message = '';
    previewFilter = 'all';
    previewSearch = '';
    saveError = '';
    historyFilter = 'all';
    historySearch = '';
    historyJumpInput = '';
    historyJumpKey = null;
    historyShowUnchanged = false;
    historyExpandInitialized = false;
    historyExpandAll = false;
    historyRenderCap = 50;
    historyExpandedKeys.clear();
    evidenceCache.clear();
    backups = [];
    backupLimit = null;
    pendingBackupAction = null;
    focusActivity(true);
    attachSignObservers();
    panel.classList.remove('hidden');
    render();
    try {
      const snapshot = await invoke('get_queue_snapshot', { fileName: name });
      if (fileName !== name) return;
      bundle = snapshot.bundle;
      token = snapshot.token;
      backups = (await invoke('list_subtitle_backups', { fileName: name })) || [];
      const dashboard = await invoke('get_dashboard_state');
      if (fileName !== name) return;
      backupLimit = dashboard?.config?.maxSubtitleBackups || 3;
    } catch (error) {
      if (fileName !== name) return;
      message = `Lỗi tải dữ liệu: ${error}`;
    }
    render();
  };

  panel.addEventListener('click', async (event) => {
    const cancelBtn = event.target.closest('[data-backup-confirm-cancel]');
    if (cancelBtn && !busy) {
      pendingBackupAction = null;
      render();
      return;
    }
    const execBtn = event.target.closest('[data-backup-confirm-exec]');
    if (execBtn && !busy && pendingBackupAction) {
      const act = pendingBackupAction;
      const targetBak = Number.isInteger(act.index) ? backups[act.index] : null;
      pendingBackupAction = null;
      busy = true;
      try {
        if (act.kind === 'clear') {
          await invoke('clear_subtitle_backups', { fileName });
        } else if (act.kind === 'dedup') {
          await invoke('dedup_subtitle_backups', { fileName });
        } else if (act.kind === 'restore' && targetBak) {
          await invoke('restore_subtitle_backup', { fileName, backupName: targetBak.fileName });
        } else if (act.kind === 'delete' && targetBak) {
          await invoke('delete_subtitle_backup', { fileName, backupName: targetBak.fileName });
        }
        backups = (await invoke('list_subtitle_backups', { fileName })) || [];
        if (act.kind === 'restore') {
          const snapshot = await invoke('get_queue_snapshot', { fileName });
          bundle = snapshot.bundle;
          token = snapshot.token;
          message = 'Đã khôi phục bản sao lưu.';
        } else if (act.kind === 'dedup') {
          message = 'Đã gộp các bản sao lưu trùng nội dung.';
        } else {
          message = 'Đã dọn bản sao lưu.';
        }
        if (typeof loadState === 'function') await loadState();
      } catch (error) {
        message = `Không thực hiện được: ${error}`;
      } finally {
        busy = false;
        render();
      }
      return;
    }
    const button = event.target.closest('[data-backup-clear], [data-backup-dedup], [data-backup-delete], [data-backup-restore]');
    if (!button || busy) return;
    if (button.hasAttribute('data-backup-clear')) {
      pendingBackupAction = { kind: 'clear' };
    } else if (button.hasAttribute('data-backup-dedup')) {
      pendingBackupAction = { kind: 'dedup' };
    } else if (button.hasAttribute('data-backup-restore')) {
      pendingBackupAction = { kind: 'restore', index: Number(button.getAttribute('data-backup-restore')) };
    } else if (button.hasAttribute('data-backup-delete')) {
      pendingBackupAction = { kind: 'delete', index: Number(button.getAttribute('data-backup-delete')) };
    }
    render();
  });

  panel.addEventListener('change', (event) => {
    if (event.target.matches('[data-toggle-hide-deco]')) {
      hideDecorativeSigns = Boolean(event.target.checked);
      render();
    } else if (event.target.id === 'sign-edit-font') scheduleSignPreview();
  });

  panel.addEventListener('input', (event) => {
    if (event.target.matches('[data-sg-draft]')) {
      const groupKey = event.target.dataset.sgDraft;
      signGroupDrafts[groupKey] = event.target.value;
      // No render(): replacing the input mid-IME composition breaks Telex/VNI. Only toggle the button.
      const approveBtn = panel.querySelector(`[data-sg-approve="${CSS.escape(groupKey)}"]`);
      if (approveBtn) {
        approveBtn.disabled = busy || (!!event.target.dataset.sgConflict && !event.target.value.trim());
        approveBtn.classList.toggle('sub-btn-success', !approveBtn.disabled);
      }
    } else if (event.target.matches('[data-sign-draft]')) {
      signSplitDrafts[event.target.dataset.signDraft] = event.target.value; // no render(), same IME reason
    } else if (event.target.id === 'sign-edit-vi') {
      scheduleSignPreview();
    } else if (event.target.id === 'ocr-edit-text') {
      const val = event.target.value;
      const statsEl = panel.querySelector('#ocrEditStats');
      if (statsEl) statsEl.textContent = `${[...val].length} ký tự · ${val.split(/\r?\n/).length} dòng`;
    } else if (event.target.matches('[data-preview-search]')) {
      const start = event.target.selectionStart;
      const end = event.target.selectionEnd;
      previewSearch = event.target.value;
      render();
      const el = panel.querySelector('[data-preview-search]');
      if (el) {
        el.focus();
        el.setSelectionRange?.(start, end);
      }
    } else if (event.target.matches('[data-history-search]')) {
      const start = event.target.selectionStart;
      const end = event.target.selectionEnd;
      historySearch = event.target.value;
      historyJumpKey = null;
      render();
      const el = panel.querySelector('[data-history-search]');
      if (el) {
        el.focus();
        el.setSelectionRange?.(start, end);
      }
    } else if (event.target.matches('[data-history-jump-input]')) {
      historyJumpInput = event.target.value;
    }
  });

  panel.addEventListener('submit', (event) => {
    if (!event.target.matches('[data-edit-form]')) return;
    event.preventDefault();
    const items = allItems();
    const item = findItem(items, currentKey);
    if (!item) return;
    if (['merge', 'keep_first', 'keep_second'].includes(staged[OcrReview.key(item)]?.action)) {
      reviewDialog('Không thể sửa cue', `Cue #${item.index + 1} đang được gộp với cue #${item.index}. Nhấn Danh sách rồi Hoàn tác để bỏ thao tác gộp, hoặc lưu riêng trước khi sửa tay.`, '<button type="button" class="sub-btn" data-choice="cancel">Đã hiểu</button>');
      return;
    }
    const text = event.target.elements.text.value.trim();
    const translated = event.target.elements.translated?.value.trim() || item.cue.translated || '';
    if (!text) {
      message = 'Nội dung phụ đề không được để trống.';
      render();
      panel.querySelector('#ocr-edit-text')?.focus();
      return;
    }
    stageAction(item, {
      action: 'manual',
      cueIndex: item.index,
      expectedStartMs: item.cue.startMs,
      expectedOriginal: item.cue.original,
      original: text,
      translated,
    });
  });

  const jumpToHistoryCue = () => {
    const summary = OcrReview.summarizeHistory(bundle);
    const allPool = historyShowUnchanged ? [...summary.entries, ...summary.unchangedSamples] : summary.entries;
    const targetKey = OcrReview.findHistoryJumpTarget(allPool, historyJumpInput);
    if (!targetKey) {
      message = historyJumpInput.trim() ? `Không tìm thấy cue ${historyJumpInput.trim()} trong lịch sử.` : '';
      render();
      return;
    }
    message = '';
    historyFilter = 'all';
    historySearch = '';
    historyJumpKey = targetKey;
    historyExpandedKeys.add(targetKey);
    const idx = summary.entries.findIndex((e) => e.historyKey === targetKey);
    if (idx >= historyRenderCap) historyRenderCap = idx + 20;
    render();
    const row = panel.querySelector(`[data-history-key="${targetKey}"]`);
    row?.scrollIntoView?.({ block: 'center', behavior: 'smooth' });
  };

  const frameImagesFor = (card) => OcrReview.evidenceStats(bundle.cues[Number(card.dataset.frameCue)]?.ocrReview?.suggestion?.evidence).images;
  const setFrameButtons = (card, index, count) => {
    for (const step of [-1, 1]) {
      const button = card.querySelector(`[data-frame-step="${step}"]`);
      const hidden = step < 0 ? index === 0 : index === count - 1;
      if (hidden && document.activeElement === button) card.querySelector(`[data-frame-step="${-step}"]`)?.focus();
      button.setAttribute('aria-disabled', String(hidden));
      button.hidden = hidden;
    }
  };
  const syncFrame = (strip) => {
    const card = strip.closest('.frame-card');
    if (!card || !bundle || !strip.clientWidth) return;
    const images = frameImagesFor(card);
    const index = Math.max(0, Math.min(images.length - 1, Math.round(strip.scrollLeft / strip.clientWidth)));
    const image = images[index];
    if (!image) return;
    const at = Number(image.atMs ?? bundle.cues[Number(card.dataset.frameCue)].startMs);
    card.dataset.frameCurrent = String(index);
    card.querySelector('[data-frame-time]').textContent = `Frame @ ${time(at)}`;
    const zoom = card.querySelector('[data-zoom]');
    zoom.dataset.zoom = image.file || '';
    zoom.dataset.at = String(at);
    card.querySelector('[data-frame-caption]').textContent = `Frame gốc · ${shortTime(at).replace(/\.\d+$/, '')}`;
    card.querySelector('[data-frame-count]').textContent = `${index + 1}/${images.length}`;
    card.querySelectorAll('.frame-dots i').forEach((dot, dotIndex) => dot.classList.toggle('active', dotIndex === index));
    setFrameButtons(card, index, images.length);
  };
  const goToFrame = (card, index, instant = false) => {
    const strip = card.querySelector('.frame-strip');
    clearTimeout(frameScrollTimers.get(strip));
    const count = frameImagesFor(card).length;
    index = Math.max(0, Math.min(count - 1, index));
    card.dataset.frameWanted = String(index);
    strip.scrollTo({ left: index * strip.clientWidth, behavior: instant || window.matchMedia('(prefers-reduced-motion: reduce)').matches ? 'instant' : 'smooth' });
    syncFrame(strip);
  };
  const moveFrame = (card, step) => goToFrame(card, Number(card.dataset.frameWanted) + step);
  const frameScrollTimers = new WeakMap();
  panel.addEventListener('scroll', (event) => {
    const strip = event.target;
    if (!strip.classList?.contains('frame-strip')) return;
    syncFrame(strip);
    const card = strip.closest('.frame-card');
    clearTimeout(frameScrollTimers.get(strip));
    frameScrollTimers.set(strip, setTimeout(() => {
      if (card.isConnected) card.dataset.frameWanted = card.dataset.frameCurrent;
    }, 150));
  }, true);

  let frameDrag = null;
  let suppressFrameClick = false;
  panel.addEventListener('pointerdown', (event) => {
    const viewport = event.target.closest('.frame-slider');
    if (frameDrag && !frameDrag.viewport.isConnected) frameDrag = null;
    if (!viewport || frameDrag || event.target.closest('button') || event.pointerType !== 'mouse' || event.button !== 0) return;
    const card = viewport.closest('.frame-card');
    const strip = viewport.querySelector('.frame-strip');
    frameDrag = { viewport, strip, card, id: event.pointerId, x: event.clientX, y: event.clientY, start: event.timeStamp, left: strip.scrollLeft, index: Number(card.dataset.frameCurrent), offset: 0 };
    viewport.setPointerCapture(event.pointerId);
  });
  panel.addEventListener('pointermove', (event) => {
    const drag = frameDrag;
    if (!drag || drag.id !== event.pointerId || !drag.viewport.isConnected) return;
    const dx = event.clientX - drag.x;
    if (!drag.offset && (Math.abs(dx) < 4 || Math.abs(dx) < Math.abs(event.clientY - drag.y))) return;
    drag.offset = dx;
    drag.strip.style.scrollSnapType = 'none';
    drag.strip.scrollLeft = Math.max((drag.index - 1) * drag.strip.clientWidth, Math.min((drag.index + 1) * drag.strip.clientWidth, drag.left - dx));
    drag.viewport.classList.add('is-dragging');
    syncFrame(drag.strip);
  });
  const endFrameDrag = (event, cancelled = false) => {
    const drag = frameDrag;
    if (!drag || drag.id !== event.pointerId) return;
    frameDrag = null;
    drag.viewport.classList.remove('is-dragging');
    if (drag.viewport.hasPointerCapture?.(event.pointerId)) drag.viewport.releasePointerCapture(event.pointerId);
    if (!drag.card.isConnected || !bundle) return;
    const elapsed = Math.max(1, event.timeStamp - drag.start);
    const change = !cancelled && (Math.abs(drag.offset) > drag.strip.clientWidth * 0.2 || (Math.abs(drag.offset) > 20 && Math.abs(drag.offset) / elapsed > 0.5));
    suppressFrameClick = Math.abs(drag.offset) > 4;
    if (suppressFrameClick) setTimeout(() => { suppressFrameClick = false; }, 0);
    const index = drag.index + (change ? -Math.sign(drag.offset) : 0);
    goToFrame(drag.card, index);
    const target = Number(drag.card.dataset.frameWanted) * drag.strip.clientWidth;
    const started = performance.now();
    const restoreSnap = () => {
      if (!drag.strip.isConnected || frameDrag?.strip === drag.strip) return;
      if (Math.abs(drag.strip.scrollLeft - target) < 1 || performance.now() - started > 1000) {
        drag.strip.style.scrollSnapType = '';
      } else {
        requestAnimationFrame(restoreSnap);
      }
    };
    requestAnimationFrame(restoreSnap);
  };
  panel.addEventListener('pointerup', (event) => endFrameDrag(event));
  panel.addEventListener('pointercancel', (event) => endFrameDrag(event, true));
  panel.addEventListener('lostpointercapture', (event) => endFrameDrag(event, true));
  panel.addEventListener('click', (event) => { if (suppressFrameClick) { event.preventDefault(); event.stopImmediatePropagation(); } }, true);

  panel.addEventListener('keydown', (event) => {
    const viewport = event.target.closest?.('.frame-slider');
    if (viewport && (event.key === 'ArrowLeft' || event.key === 'ArrowRight') && !event.target.matches('input, textarea, select, [contenteditable="true"]')) {
      event.preventDefault();
      event.stopPropagation();
      moveFrame(viewport.closest('.frame-card'), event.key === 'ArrowLeft' ? -1 : 1);
      return;
    }
    if (event.key === 'Enter' && (event.metaKey || event.ctrlKey) && event.target.form?.matches('[data-edit-form]')) {
      event.preventDefault();
      event.target.form.requestSubmit();
    } else if (event.key === 'Enter' && event.target.matches('[data-history-jump-input]')) {
      event.preventDefault();
      jumpToHistoryCue();
    }
  });

  panel.addEventListener('click', async (event) => {
    const button = event.target.closest('button');
    if (!button || busy) return;
    if (button.disabled) return;
    if (button.hasAttribute('data-toggle-bulk-menu')) {
      bulkMenuOpen = !bulkMenuOpen;
      button.setAttribute('aria-expanded', String(bulkMenuOpen));
      panel.querySelector('.bulk-popover').hidden = !bulkMenuOpen;
      return;
    }
    if (button.hasAttribute('data-close')) return window.closeOcrReview();
    if (!bundle) return;

    if (button.dataset.frameStep) {
      if (button.getAttribute('aria-disabled') === 'true') return;
      await moveFrame(button.closest('.frame-card'), Number(button.dataset.frameStep));
      return;
    }

    if (button.dataset.pendingView) {
      const choice = button.dataset.pendingView;
      onlyPending = choice === 'pending';
      render();
      panel.querySelector(`[data-pending-view="${choice}"]`)?.focus();
      return;
    }
    if (button.dataset.filter) {
      filter = button.dataset.filter;
      message = '';
      render();
      return;
    }
    if (button.hasAttribute('data-history-export')) {
      if (typeof SubtitleStatus !== 'undefined' && !SubtitleStatus.canExport(bundle)) return;
      busy = true;
      message = '';
      render();
      try {
        const savedPath = await invoke('export_subtitle_srt', { fileName, mode: 'translated' });
        message = `Đã xuất .srt: ${savedPath}`;
      } catch (error) {
        message = `Xuất .srt thất bại: ${error}`;
      } finally {
        busy = false;
        render();
      }
      return;
    }
    if (button.hasAttribute('data-history-open-folder')) {
      try {
        await invoke('open_subtitles_folder');
      } catch (error) {
        message = `Không mở được thư mục sub: ${error}`;
        render();
      }
      return;
    }
    if (button.dataset.historyFilter) {
      historyFilter = button.dataset.historyFilter;
      historyJumpKey = null;
      render();
      return;
    }
    if (button.hasAttribute('data-history-jump-btn')) {
      jumpToHistoryCue();
      return;
    }
    if (button.dataset.historyToggle) {
      const k = button.dataset.historyToggle;
      if (historyExpandedKeys.has(k)) historyExpandedKeys.delete(k);
      else historyExpandedKeys.add(k);
      render();
      return;
    }
    if (button.hasAttribute('data-history-toggle-all')) {
      const summary = OcrReview.summarizeHistory(bundle);
      const filtered = OcrReview.filterHistoryEntries(summary.entries, {
        filter: historyFilter,
        query: historySearch,
        showUnchanged: historyShowUnchanged,
        unchangedSamples: summary.unchangedSamples,
      }).slice(0, historyRenderCap);
      const allOpen = filtered.length > 0 && filtered.every((item) => historyExpandedKeys.has(item.historyKey));
      if (allOpen) {
        for (const item of filtered) historyExpandedKeys.delete(item.historyKey);
      } else {
        for (const item of filtered) historyExpandedKeys.add(item.historyKey);
      }
      render();
      return;
    }
    if (button.hasAttribute('data-history-toggle-unchanged')) {
      historyShowUnchanged = !historyShowUnchanged;
      render();
      return;
    }
    if (button.hasAttribute('data-history-reset-filter')) {
      historyFilter = 'all';
      historySearch = '';
      historyJumpKey = null;
      render();
      return;
    }
    if (button.hasAttribute('data-history-show-more')) {
      historyRenderCap += 50;
      render();
      return;
    }
    if (button.dataset.previewCat && !button.disabled) {
      previewFilter = button.dataset.previewCat;
      render();
      return;
    }
    if (button.dataset.bulkCategory) {
      bulkMenuOpen = false;
      const menu = panel.querySelector('.bulk-popover');
      if (menu) menu.hidden = true;
      panel.querySelector('[data-toggle-bulk-menu]')?.setAttribute('aria-expanded', 'false');
      return stageBatchCategory(button.dataset.bulkCategory);
    }
    if (button.hasAttribute('data-undo')) return undo();
    if (button.hasAttribute('data-go-preview')) { viewState = 'preview'; message = ''; saveError = ''; render(); return; }
    if (button.hasAttribute('data-go-list')) { viewState = 'list'; message = ''; saveError = ''; render(); return; }
    if (button.hasAttribute('data-commit-save')) return commitSave(true);
    if (button.dataset.openItem) {
      currentKey = button.dataset.openItem;
      viewState = 'detail';
      signOverlayPreview = false;
      message = '';
      render();
      return;
    }

    if (button.dataset.signApprove !== undefined || button.dataset.signReject !== undefined) {
      const isApp = button.dataset.signApprove !== undefined;
      const sIdx = Number(isApp ? button.dataset.signApprove : button.dataset.signReject);
      const sign = (bundle.signs || [])[sIdx];
      if (!sign) return;
      const k = `sign:${sIdx}`;
      history.push({ keys: [k], prev: { [k]: staged[k] ? { ...staged[k] } : null }, viewState, currentKey });
      staged[k] = isApp && signSplitKeys.has(k) ? OcrReview.signApproveChange({ index: sIdx, cue: sign }, signSplitDrafts[k]) : {
        action: isApp ? 'approve_sign' : 'reject_sign',
        cueIndex: sIdx,
        expectedStartMs: sign.startMs,
        expectedOriginal: sign.original,
        original: sign.original,
        translated: isApp ? (sign.translated || '') : '',
      };
      message = isApp ? `Đã đánh dấu Duyệt #S${pad3(sIdx + 1)}.` : `Đã đánh dấu Bỏ #S${pad3(sIdx + 1)}.`;
      render();
      return;
    }

    if (button.hasAttribute('data-sign-approve-reliable') || button.hasAttribute('data-sign-reject-remaining')) {
      const isReliable = button.hasAttribute('data-sign-approve-reliable');
      const signs = allSigns();
      const targets = isReliable
        ? OcrReview.reliableSignChanges(signs, signStatusOf, signSplitKeys, signSplitDrafts, signGroupDrafts)
        : signs.filter((it) => signStatusOf(it) === 'pending').map((it) => ({
          key: OcrReview.key(it),
          change: { action: 'reject_sign', cueIndex: it.index, expectedStartMs: it.cue.startMs, expectedOriginal: it.cue.original, original: it.cue.original, translated: '' },
        }));
      if (!targets.length) return;
      const keys = [], prev = {};
      for (const { key: k, change } of targets) {
        keys.push(k);
        prev[k] = staged[k] ? { ...staged[k] } : null;
        staged[k] = change;
      }
      history.push({ keys, prev, viewState, currentKey });
      message = isReliable ? `Đã duyệt nhanh ${keys.length} chữ cảnh độ tin cậy cao.` : `Đã bỏ qua ${keys.length} chữ cảnh đang chờ.`;
      render();
      return;
    }

    if (button.dataset.sgApprove !== undefined || button.dataset.sgReject !== undefined) {
      const isApp = button.dataset.sgApprove !== undefined;
      const groupKey = isApp ? button.dataset.sgApprove : button.dataset.sgReject;
      const members = activeSignGroups().get(groupKey);
      if (!members || members.length < 2) return;
      const draft = signGroupDrafts[groupKey] || '';
      if (isApp && OcrReview.signTranslationConflict(members).conflict && !draft.trim()) return;
      const keys = [], prev = {};
      for (const { key: k, index, change } of OcrReview.groupSignChanges(members, isApp ? 'approve' : 'reject', draft)) {
        keys.push(k);
        prev[k] = staged[k] ? { ...staged[k] } : null;
        staged[k] = change;
      }
      history.push({ id: `sg-${++signGroupSeq}`, keys, prev, viewState, currentKey, kind: 'sign-group', groupAction: isApp ? 'approve' : 'reject', translated: isApp ? draft.trim() : '' });
      delete signGroupDrafts[groupKey];
      message = isApp ? `Đã duyệt ${keys.length} chữ cảnh “${members[0].cue.original}”.` : `Đã bỏ ${keys.length} chữ cảnh “${members[0].cue.original}”.`;
      render();
      return;
    }

    if (button.dataset.sgUseTranslation !== undefined) {
      signGroupDrafts[button.dataset.sgUseTranslation] = button.dataset.sgUseText || '';
      render();
      return;
    }

    if (button.dataset.sgToggle !== undefined) {
      const id = button.dataset.sgToggle;
      signGroupToggles.set(id, button.getAttribute('aria-expanded') !== 'true');
      render();
      return;
    }

    if (button.dataset.signSplit !== undefined) {
      signSplitKeys.add(`sign:${Number(button.dataset.signSplit)}`);
      render();
      return;
    }

    if (button.dataset.signMerge !== undefined) {
      signSplitKeys.delete(`sign:${Number(button.dataset.signMerge)}`);
      delete signSplitDrafts[`sign:${Number(button.dataset.signMerge)}`];
      render();
      return;
    }

    if (button.dataset.sgUndoGroup !== undefined) {
      undoHistoryEntryById(button.dataset.sgUndoGroup);
      return;
    }

    if (button.hasAttribute('data-toggle-sign-sim')) {
      const draftOriginal = panel.querySelector('#sign-edit-orig')?.value;
      const draftTranslation = panel.querySelector('#sign-edit-vi')?.value;
      const draftFont = panel.querySelector('#sign-edit-font')?.value;
      signOverlayPreview = !signOverlayPreview;
      render();
      if (draftOriginal != null) panel.querySelector('#sign-edit-orig').value = draftOriginal;
      if (draftTranslation != null) panel.querySelector('#sign-edit-vi').value = draftTranslation;
      if (draftFont != null) panel.querySelector('#sign-edit-font').value = draftFont;
      scheduleSignPreview();
      return;
    }

    if (button.hasAttribute('data-sign-ai-translate')) {
      const signs = allSigns();
      const sItem = signs.find((it) => OcrReview.key(it) === currentKey);
      if (!sItem) return;
      const origInput = panel.querySelector('#sign-edit-orig');
      const viInput = panel.querySelector('#sign-edit-vi');
      const origText = origInput?.value?.trim() || sItem.cue.original;
      const fontOverride = panel.querySelector('#sign-edit-font')?.value || 'auto';
      busy = true;
      render();
      try {
        const translatedList = await invoke('translate_review_signs', { fileName, items: [origText] });
        const translated = translatedList?.[0] || '';
        const k = OcrReview.key(sItem);
        history.push({ keys: [k], prev: { [k]: staged[k] ? { ...staged[k] } : null }, viewState, currentKey });
        staged[k] = {
          action: 'edit_sign',
          cueIndex: sItem.index,
          expectedStartMs: sItem.cue.startMs,
          expectedOriginal: sItem.cue.original,
          original: origText,
          translated,
          fontOverride,
        };
        if (viInput) viInput.value = translated;
      } catch (err) {
        message = `Dịch thử AI thất bại: ${err}`;
      } finally {
        busy = false;
        render();
      }
      return;
    }

    if (button.dataset.signDetail) {
      const signs = allSigns();
      const sItem = signs.find((it) => OcrReview.key(it) === currentKey);
      if (!sItem) return;
      const isApp = button.dataset.signDetail === 'approve';
      const origText = panel.querySelector('#sign-edit-orig')?.value?.trim() || sItem.cue.original;
      const viText = panel.querySelector('#sign-edit-vi')?.value?.trim() || '';
      const fontOverride = panel.querySelector('#sign-edit-font')?.value || 'auto';
      const k = OcrReview.key(sItem);
      history.push({ keys: [k], prev: { [k]: staged[k] ? { ...staged[k] } : null }, viewState, currentKey });
      staged[k] = {
        action: isApp ? (viText !== (sItem.cue.translated || '') || origText !== sItem.cue.original ? 'edit_sign' : 'approve_sign') : 'reject_sign',
        cueIndex: sItem.index,
        expectedStartMs: sItem.cue.startMs,
        expectedOriginal: sItem.cue.original,
        original: origText,
        translated: isApp ? viText : '',
        fontOverride,
      };
      const pool = visibleKeys.map((key) => signs.find((entry) => OcrReview.key(entry) === key)).filter(Boolean);
      const position = pool.findIndex((entry) => OcrReview.key(entry) === k);
      const next = pool.slice(position + 1).find((entry) => signStatusOf(entry) === 'pending') || pool.find((entry) => signStatusOf(entry) === 'pending');
      if (next) currentKey = OcrReview.key(next);
      else viewState = 'preview';
      render();
      return;
    }

    const items = allItems();
    const signs = allSigns();
    const item = String(currentKey || '').startsWith('sign:')
      ? (signs.find((it) => OcrReview.key(it) === currentKey) || signs[0] || null)
      : findItem(items, currentKey);
    if (!item) return;

    if (button.hasAttribute('data-prev') || button.hasAttribute('data-next')) {
      const pool = visibleKeys.map((key) => [...items, ...signs].find((entry) => OcrReview.key(entry) === key)).filter(Boolean);
      const idx = pool.findIndex((it) => OcrReview.key(it) === OcrReview.key(item));
      const target = pool[idx + (button.hasAttribute('data-prev') ? -1 : 1)];
      if (target) currentKey = OcrReview.key(target);
      signOverlayPreview = false;
      render();
      return;
    }
    if (button.hasAttribute('data-edit')) { viewState = 'edit'; message = ''; render(); panel.querySelector('#ocr-edit-text')?.focus(); return; }
    if (button.hasAttribute('data-edit-cancel')) { viewState = 'detail'; message = ''; render(); return; }

    if (button.dataset.stage) {
      const action = button.dataset.stage;
      const cue = item.cue;
      const key = OcrReview.key(item);
      const previous = staged[key];
      const pairAction = ['merge', 'keep_first', 'keep_second'].includes(action);
      if (pairAction && ['merge', 'keep_first', 'keep_second'].includes(cue.ocrReview?.decision)) return;
      const previousCue = bundle.cues[item.index - 1];
      const previousCueChange = staged[`ocr:${item.index - 1}`];
      const chosen = pairAction && previousCue ? (action === 'keep_first' ? previousCue : action === 'keep_second' ? cue : cue.original.length >= previousCue.original.length ? cue : previousCue) : cue;
      const priorEdit = action === 'merge' && ['manual', 'replace'].includes(previousCueChange?.action) ? previousCueChange : null;
      const resultOriginal = priorEdit?.original?.trim() || chosen.original;
      const resultTranslated = priorEdit?.translated?.trim() || chosen.translated;
      const losing = previous?.action === 'manual' && ['delete', 'replace', 'keep'].includes(action)
        ? { original: previous.original, translated: previous.translated }
        : (!previous || ['keep', 'deferred'].includes(previous.action)) && cue.ocrReview?.decision === 'manual' && (['delete', 'replace'].includes(action) || (pairAction && (resultOriginal !== cue.original || resultTranslated !== cue.translated))) ? cue
        : pairAction && previousCue?.ocrReview?.decision === 'manual' && (!previousCueChange || ['keep', 'deferred'].includes(previousCueChange.action)) && chosen !== previousCue && (chosen.original !== previousCue.original || chosen.translated !== previousCue.translated) ? previousCue : null;
      if (losing && !(pairAction && previous?.action === 'manual')) {
        const replacement = action === 'delete' ? 'Xoá cue khỏi file sub' : action === 'replace' ? cue.ocrReview.suggestion.keep : resultOriginal;
        const replacementVi = action === 'delete' ? '' : action === 'replace' ? cue.translated : resultTranslated;
        const losingIndex = losing === previousCue ? item.index : item.index + 1;
        const choice = await reviewDialog(`Ghi đè bản sửa tay ở #${losingIndex}?`, `<div class="confirm-stat-row overwrite-row is-losing"><div class="confirm-stat-text"><span class="confirm-stat-label">Bản sửa tay hiện tại (sẽ mất)</span><span>${escape(losing.original)}</span><span class="confirm-stat-desc">${escape(losing.translated || '')}</span></div></div><div class="confirm-stat-row overwrite-row is-apply ${action === 'delete' ? 'is-danger' : ''}"><div class="confirm-stat-text"><span class="confirm-stat-label">Thay bằng${action === 'keep' ? ' (Giữ gốc)' : ''}</span><span>${escape(replacement)}</span><span class="confirm-stat-desc">${escape(replacementVi || '')}</span></div></div><div class="confirm-safety-note"><strong>Chưa ghi file:</strong> bấm Lưu file sub mới ghi xuống ổ đĩa. Hoàn tác được trước khi lưu.</div>`, `<button type="button" class="sub-btn" data-choice="cancel">Hủy</button><button type="button" class="sub-btn ${action === 'delete' ? 'sub-btn-danger' : 'sub-btn-primary'}" data-choice="confirm">${action === 'delete' ? '✕ Xoá cue này' : action === 'keep' ? 'Giữ gốc' : 'Xác nhận'}</button>`, true);
        if (choice !== 'confirm' || busy || currentKey !== key || findItem(allItems(), key)?.cue !== cue || staged[key] !== previous || staged[`ocr:${item.index - 1}`] !== previousCueChange) return;
      }
      if (action === 'replace') {
        stageAction(item, { action: 'replace', cueIndex: item.index, expectedStartMs: cue.startMs, expectedOriginal: cue.original, original: cue.ocrReview.suggestion.keep, translated: cue.translated });
      } else if (action === 'delete' && OcrReview.categoryOf(cue) === 'noise') {
        stageAction(item, { action: 'delete', cueIndex: item.index, expectedStartMs: cue.startMs, expectedOriginal: cue.original });
      } else if (action === 'keep') {
        stageAction(item, { action: 'keep', cueIndex: item.index, expectedStartMs: cue.startMs, expectedOriginal: cue.original });
      } else if (action === 'deferred') {
        stageAction(item, { action: 'deferred', cueIndex: item.index, expectedStartMs: cue.startMs, expectedOriginal: cue.original });
      } else if (action === 'merge') {
        const prevCue = bundle.cues[item.index - 1] || cue;
        const recIsSecond = cue.original.length >= prevCue.original.length;
        const chosen = recIsSecond ? cue : prevCue;
        stageAction(item, {
          action: 'merge',
          cueIndex: item.index,
          expectedStartMs: cue.startMs,
          expectedOriginal: cue.original,
          keepIndex: recIsSecond ? item.index : Math.max(0, item.index - 1),
          startMs: Math.min(prevCue.startMs, cue.startMs),
          endMs: Math.max(prevCue.endMs, cue.endMs),
          original: chosen.original,
          translated: chosen.translated,
        });
      } else if (action === 'keep_first' || action === 'keep_second') {
        const prevCue = bundle.cues[item.index - 1] || cue;
        const chosen = action === 'keep_first' ? prevCue : cue;
        stageAction(item, {
          action,
          cueIndex: item.index,
          expectedStartMs: cue.startMs,
          expectedOriginal: cue.original,
          original: chosen.original,
          translated: chosen.translated,
        });
      }
      return;
    }

    if (button.hasAttribute('data-retry-frame')) {
      const source = button.dataset.retryFrame;
      const index = Number(button.dataset.retryIndex);
      evidenceCache.delete(`frame:${source}:${index}`);
      render();
      return;
    }

    if (button.hasAttribute('data-zoom')) {
      const zoomFile = button.dataset.zoom;
      const viewport = button.closest?.('.frame-viewport');
      const card = viewport?.closest?.('.frame-card');
      const fallbackSrc = (card?.dataset.frameCurrent != null ? viewport.querySelectorAll('.frame-slide img')[Number(card.dataset.frameCurrent)] : viewport?.querySelector?.('img'))?.src || '';
      if (!zoomFile && !fallbackSrc) return;
      zoomTrigger = button;
      const overlay = document.getElementById('ocrZoomOverlay');
      const image = document.getElementById('ocrZoomImage');
      const caption = document.getElementById('ocrZoomCaption');
      if (overlay && image && caption) {
        overlay.classList.remove('hidden');
        image.removeAttribute('src');
        caption.textContent = 'Đang tải ảnh bằng chứng…';
        try {
          image.src = zoomFile ? await evidenceUrl(zoomFile) : fallbackSrc;
          caption.textContent = `Frame OCR · ${time(Number(button.dataset.at))}`;
        } catch (error) {
          if (fallbackSrc) {
            image.src = fallbackSrc;
            caption.textContent = `Frame OCR · ${time(Number(button.dataset.at))}`;
          } else {
            caption.textContent = `Không tải được ảnh: ${error}`;
          }
        }
      }
    }
  });

  document.addEventListener('click', (event) => {
    if (bulkMenuOpen && !event.target.closest('.bulk-menu-anchor')) {
      bulkMenuOpen = false;
      const menu = panel.querySelector('.bulk-popover');
      if (menu) menu.hidden = true;
      panel.querySelector('[data-toggle-bulk-menu]')?.setAttribute('aria-expanded', 'false');
    }
    if (event.target.closest('[data-review-zoom-close]') || event.target.id === 'ocrZoomOverlay') closeZoom();
  });
  document.addEventListener('keydown', (event) => {
    if (!bulkMenuOpen) return;
    if (event.key === 'Escape') {
      event.preventDefault();
      event.stopImmediatePropagation();
      bulkMenuOpen = false;
      panel.querySelector('.bulk-popover').hidden = true;
      const trigger = panel.querySelector('[data-toggle-bulk-menu]');
      trigger?.setAttribute('aria-expanded', 'false');
      trigger?.focus();
    } else if (['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(event.key)) {
      event.preventDefault();
      const options = [...panel.querySelectorAll('.bulk-popover [role="menuitem"]:not(:disabled)')];
      if (!options.length) return;
      const index = options.indexOf(document.activeElement);
      const next = event.key === 'Home' ? 0 : event.key === 'End' ? options.length - 1 : event.key === 'ArrowDown' ? (index + 1) % options.length : (index < 0 ? options.length - 1 : (index - 1 + options.length) % options.length);
      options[next].focus();
    }
  }, true);
  document.addEventListener('keydown', (event) => {
    if (event.key === 'Escape') closeZoom();
  });
}
