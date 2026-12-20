const TheaterPlayer = (() => {
  const SUB_MODES = ['bilingual', 'translated', 'original', 'off'];

  const nextSubMode = (current) => {
    const idx = SUB_MODES.indexOf(current);
    return SUB_MODES[(idx + 1) % SUB_MODES.length];
  };

  const subModeLabel = (mode) => {
    switch (mode) {
      case 'bilingual':
        return 'CC: Song ngữ';
      case 'translated':
        return 'CC: Tiếng Việt';
      case 'original':
        return 'CC: Phụ đề gốc';
      default:
        return 'CC: Tắt';
    }
  };

  const formatTime = (sec) => {
    const s = Math.max(0, Math.floor(Number(sec) || 0));
    const h = Math.floor(s / 3600);
    const m = Math.floor((s % 3600) / 60);
    const r = s % 60;
    const pad = (n) => String(n).padStart(2, '0');
    return h > 0 ? `${h}:${pad(m)}:${pad(r)}` : `${m}:${pad(r)}`;
  };

  const isWatchedProgress = (positionSec, durationSec) => {
    const dur = Number(durationSec) || 0;
    const pos = Number(positionSec) || 0;
    return dur > 0 && pos / dur >= 0.92;
  };

  const computeDubRate = (text, cue, playbackRate = 1.0, userSpeed = 1.0) => {
    const rate = Math.max(0.5, Number(playbackRate) || 1);
    const cueMs = Math.max(400, (Number(cue?.endMs) || 0) - (Number(cue?.startMs) || 0));
    const availableSec = cueMs / 1000 / rate;
    const clean = String(text || '').trim();
    const words = clean ? clean.split(/\s+/).length : 1;
    const estNaturalSec = Math.max(words / 2.7, clean.length / 14);
    const fitRate = estNaturalSec / Math.max(0.35, availableSec * 0.92);
    const uSpeed = Math.max(0.7, Math.min(2.0, Number(userSpeed) || 1.0));
    return Math.min(3.5, Math.max(uSpeed * rate, fitRate));
  };

  const findActiveCueIndex = (cues = [], nowMs = 0) => {
    if (!Array.isArray(cues) || !cues.length) return -1;
    for (let i = 0; i < cues.length; i += 1) {
      const c = cues[i];
      if (nowMs >= c.startMs && nowMs <= c.endMs) return i;
    }
    return -1;
  };

  const getNextSeriesEpisode = (series, currentVideoId) => {
    if (!series || !Array.isArray(series.episodes) || !currentVideoId) return null;
    const idx = series.episodes.findIndex((ep) => ep.videoId === currentVideoId);
    if (idx < 0 || idx + 1 >= series.episodes.length) return null;
    return series.episodes[idx + 1];
  };

  function createController({
    container,
    getServerBase = () => 'http://127.0.0.1:4873',
    invokeCmd,
    getPlayerPrefs = () => ({}),
    onSavePrefs,
    onProgressSaved,
    onOpenOcrReview,
    onBackToGallery,
    onOpenSeries,
    escapeHtml = (s) => String(s || '').replace(/[&<>"']/g, (m) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[m])),
  }) {
    let currentItem = null;
    let currentSeries = null;
    let subBundle = null;
    let subMode = 'bilingual';
    let dubEnabled = false;
    let hardsubCover = 'blur';
    let savedVolume = null;
    let dubAudioEl = null;
    let lastSpokenIdx = -1;
    let speakSeq = 0;
    let preparedUpTo = -1;
    let prepareInFlight = false;
    let lastSavedAt = 0;
    let nextCountdownTimer = null;
    let activeRaf = null;
    const ttsCache = new Map();

    const stopDub = (resetIdx = false) => {
      speakSeq += 1;
      if (resetIdx) lastSpokenIdx = -1;
      if (dubAudioEl) {
        try {
          dubAudioEl.onended = null;
          dubAudioEl.onerror = null;
          dubAudioEl.pause();
          dubAudioEl.removeAttribute('src');
        } catch {}
      }
      const v = container.querySelector('#tpVideo');
      if (v && savedVolume !== null) {
        v.volume = savedVolume;
        savedVolume = null;
      }
    };

    const clearAutoNextTimer = () => {
      if (nextCountdownTimer) {
        clearInterval(nextCountdownTimer);
        nextCountdownTimer = null;
      }
      const overlay = container.querySelector('#tpNextOverlay');
      if (overlay) overlay.classList.add('hidden');
    };

    const persistProgress = async (force = false) => {
      const v = container.querySelector('#tpVideo');
      if (!v || !currentItem?.videoId) return;
      const now = Date.now();
      if (!force && now - lastSavedAt < 5000) return;
      const dur = Number(v.duration) || Number(currentItem.durationSec) || 0;
      const pos = Number(v.currentTime) || 0;
      if (pos <= 0 || !Number.isFinite(pos)) return;
      lastSavedAt = now;
      try {
        const saved = await invokeCmd('save_playback_progress', {
          videoId: currentItem.videoId,
          positionSec: pos,
          durationSec: dur,
        });
        if (onProgressSaved) onProgressSaved(currentItem.videoId, saved);
      } catch {}
    };

    const resolveCueVoice = (cue) => {
      const prefs = getPlayerPrefs() || {};
      if (!prefs.multiVoice) return prefs.dubVoice || 'vi-VN-HoaiMyNeural';
      const gender = String(cue?.gender || '').toLowerCase();
      if (gender === 'male' || gender === 'm') return prefs.dubMaleVoice || 'vieneu:Hải Đăng';
      if (gender === 'female' || gender === 'f') return prefs.dubFemaleVoice || 'vieneu:Ngọc Huyền';
      return prefs.dubVoice || 'vi-VN-HoaiMyNeural';
    };

    const prepareBatchAhead = async (startIdx) => {
      if (!subBundle?.cues?.length || prepareInFlight || startIdx + 6 < preparedUpTo) return;
      const prefs = getPlayerPrefs() || {};
      const voice = prefs.dubVoice || 'vi-VN-HoaiMyNeural';
      if (voice === 'browser') return;
      const from = Math.max(0, startIdx);
      const to = Math.min(subBundle.cues.length, from + 20);
      const texts = [];
      for (let i = from; i < to; i += 1) {
        const t = subBundle.cues[i]?.translated?.trim();
        if (t) texts.push(t);
      }
      if (!texts.length) return;
      prepareInFlight = true;
      try {
        await fetch(`${getServerBase()}/tts/prepare`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ texts, voice, rate: '+0%' }),
        });
        preparedUpTo = to;
      } catch {}
      prepareInFlight = false;
    };

    const speakCue = async (cue, idx) => {
      const text = cue?.translated?.trim();
      if (!text) return;
      const v = container.querySelector('#tpVideo');
      if (!v || v.paused || !dubEnabled) return;

      const seq = ++speakSeq;
      const prefs = getPlayerPrefs() || {};
      const voice = resolveCueVoice(cue);
      const rateNum = computeDubRate(text, cue, v.playbackRate, prefs.dubSpeed || 1.0);
      const pctDelta = Math.round((rateNum - 1) * 100);
      const rateStr = `${pctDelta >= 0 ? '+' : ''}${pctDelta}%`;
      const url = `${getServerBase()}/tts?text=${encodeURIComponent(text)}&voice=${encodeURIComponent(voice)}&rate=${encodeURIComponent(rateStr)}`;

      if (savedVolume === null) savedVolume = v.volume;
      v.volume = Math.min(savedVolume, Number(prefs.dubVolume ?? 0.15));

      try {
        if (!dubAudioEl) dubAudioEl = new Audio();
        if (seq !== speakSeq || !dubEnabled) return;
        let blobUrl = ttsCache.get(url);
        if (!blobUrl) {
          const resp = await fetch(url);
          if (!resp.ok) throw new Error('TTS HTTP error');
          const blob = await resp.blob();
          blobUrl = URL.createObjectURL(blob);
          if (ttsCache.size > 40) {
            const firstKey = ttsCache.keys().next().value;
            URL.revokeObjectURL(ttsCache.get(firstKey));
            ttsCache.delete(firstKey);
          }
          ttsCache.set(url, blobUrl);
        }
        if (seq !== speakSeq || !dubEnabled || v.paused) return;
        dubAudioEl.src = blobUrl;
        dubAudioEl.onended = () => {
          if (seq === speakSeq && savedVolume !== null) {
            v.volume = savedVolume;
            savedVolume = null;
          }
        };
        await dubAudioEl.play();
        prepareBatchAhead(idx + 1);
      } catch {
        if (savedVolume !== null) {
          v.volume = savedVolume;
          savedVolume = null;
        }
      }
    };

    const renderSubOverlay = (cue, activeSign) => {
      const box = container.querySelector('#tpSubOverlay');
      const signEl = container.querySelector('#tpSignPill');
      if (signEl) {
        if (activeSign?.translated || activeSign?.original) {
          signEl.textContent = `[Bảng chữ OCR] ${activeSign.translated || activeSign.original}`;
          signEl.classList.remove('hidden');
        } else {
          signEl.classList.add('hidden');
        }
      }
      if (!box) return;
      if (subMode === 'off' || !cue) {
        box.classList.add('hidden');
        return;
      }
      const vi = cue.translated || '';
      const orig = cue.original || '';
      let html = '';
      if ((subMode === 'bilingual' || subMode === 'translated') && vi) {
        html += `<div class="sub-line-vi">${escapeHtml(vi)}</div>`;
      }
      if ((subMode === 'bilingual' || subMode === 'original') && orig && orig !== vi) {
        html += `<div class="sub-line-orig">${escapeHtml(orig)}</div>`;
      }
      if (!html) {
        box.classList.add('hidden');
        return;
      }
      box.innerHTML = html;
      box.classList.remove('hidden');
    };

    const tick = () => {
      const v = container.querySelector('#tpVideo');
      if (!v || !currentItem) {
        activeRaf = null;
        return;
      }
      const nowMs = (v.currentTime || 0) * 1000;
      const cues = subBundle?.cues || [];
      const idx = findActiveCueIndex(cues, nowMs);
      const cue = idx >= 0 ? cues[idx] : null;
      const activeSign = (subBundle?.signs || []).find((s) => nowMs >= s.startMs && nowMs <= s.endMs) || null;
      renderSubOverlay(cue, activeSign);

      const timeEl = container.querySelector('#tpTimeText');
      if (timeEl) {
        timeEl.textContent = `${formatTime(v.currentTime)} / ${formatTime(v.duration || currentItem.durationSec || 0)}`;
      }
      const fillEl = container.querySelector('#tpSeekFill');
      if (fillEl && v.duration > 0) {
        fillEl.style.width = `${Math.min(100, (v.currentTime / v.duration) * 100)}%`;
      }

      if (idx !== lastSpokenIdx) {
        container.querySelectorAll('.tp-cue-row.active').forEach((el) => el.classList.remove('active'));
        if (idx >= 0) {
          const row = container.querySelector(`.tp-cue-row[data-cue-idx="${idx}"]`);
          if (row) row.classList.add('active');
        }
        if (dubEnabled && idx >= 0 && !v.paused) {
          lastSpokenIdx = idx;
          speakCue(cue, idx);
        } else if (idx < 0) {
          lastSpokenIdx = -1;
        }
      }

      persistProgress(false);
      activeRaf = requestAnimationFrame(tick);
    };

    const render = () => {
      if (!currentItem) {
        container.innerHTML = `
          <div class="empty-card" style="margin:auto;max-width:440px;">
            <p class="empty-title">Chưa chọn video để phát</p>
            <p class="empty-desc">Chọn một video từ Thư viện Cloud hoặc Series để phát trực tiếp trong ứng dụng với phụ đề song ngữ và thuyết minh AI.</p>
            <div class="empty-actions">
              <button class="btn-primary" type="button" data-tp-back>← Mở Thư viện Cloud</button>
            </div>
          </div>`;
        return;
      }

      const base = getServerBase();
      const streamUrl = `${base}/stream/${encodeURIComponent(currentItem.videoId)}`;
      const cues = subBundle?.cues || [];
      const playlist = currentSeries?.episodes || [];
      const nextEp = getNextSeriesEpisode(currentSeries, currentItem.videoId);
      const sourceText = currentItem.localPath
        ? '⚡ Phát từ file trên máy (HTTP 206)'
        : '☁ Streaming từ Google Drive (/stream)';

      const cuesHtml = cues.length
        ? cues.slice(0, 250).map((c, i) => `
            <div class="tp-cue-row" data-cue-idx="${i}" data-cue-sec="${(c.startMs || 0) / 1000}">
              <div class="tp-cue-meta">
                <span>#${i + 1} · ${formatTime((c.startMs || 0) / 1000)}</span>
                ${c.speaker ? `<span>${escapeHtml(c.speaker)}</span>` : ''}
              </div>
              <div class="tp-cue-vi">${escapeHtml(c.translated || c.original || '')}</div>
              ${c.original && c.translated && c.original !== c.translated ? `<div class="tp-cue-orig">${escapeHtml(c.original)}</div>` : ''}
            </div>`).join('')
        : '<p class="empty" style="padding:16px 8px;">Video này chưa có phụ đề dịch. Bạn có thể bấm "Dịch AI" để tạo phụ đề.</p>';

      const playlistHtml = playlist.length
        ? playlist.map((ep) => `
            <button class="tp-ep-item${ep.videoId === currentItem.videoId ? ' playing' : ''}" type="button" data-tp-ep="${escapeHtml(ep.videoId)}">
              <span>${ep.videoId === currentItem.videoId ? '▶' : '•'} Tập ${ep.episodeNumber}: ${escapeHtml(ep.customTitle || ep.videoId)}</span>
            </button>`).join('')
        : '';

      container.innerHTML = `
        <div class="theater-layout">
          <div class="theater-main">
            <div class="tp-stage" id="tpStage">
              <video id="tpVideo" src="${escapeHtml(streamUrl)}" controls playsinline preload="metadata"></video>
              <div class="tp-top-hud">
                <div class="tp-hud-left">
                  <button class="btn-ghost btn-xs" type="button" data-tp-back>← Thư viện</button>
                  <span id="tpSourcePill" class="tp-source-pill">${sourceText}</span>
                </div>
                <span id="tpSignPill" class="tp-sign-pill hidden"></span>
              </div>
              <div id="tpSubOverlay" class="tp-sub-overlay hidden"></div>
              <div id="tpNextOverlay" class="tp-next-overlay hidden">
                <div>
                  <div class="tp-next-title">Tập kế tiếp: ${nextEp ? escapeHtml(nextEp.customTitle || `Tập ${nextEp.episodeNumber}`) : ''}</div>
                  <div id="tpNextCountdown" class="tp-next-sub">Tự chuyển sau 5 giây…</div>
                </div>
                <div style="display:flex;gap:6px;">
                  <button class="btn-primary btn-xs" type="button" data-tp-play-next>▶ Phát ngay</button>
                  <button class="btn-ghost btn-xs" type="button" data-tp-cancel-next>Huỷ</button>
                </div>
              </div>
            </div>

            <div class="tp-console-bar">
              <div class="tp-console-left">
                <button id="tpSubBtn" class="btn-ghost btn-xs${subMode !== 'off' ? ' is-on' : ''}" type="button">${subModeLabel(subMode)}</button>
                <button id="tpDubBtn" class="btn-ghost btn-xs${dubEnabled ? ' is-dub-on' : ''}" type="button">${dubEnabled ? '🔊 Thuyết minh AI: BẬT' : '🔇 Thuyết minh AI: TẮT'}</button>
                <span id="tpTimeText" class="mono-time">0:00 / ${formatTime(currentItem.durationSec || 0)}</span>
                <div class="tp-seek-mini"><div id="tpSeekFill" class="tp-seek-mini-fill"></div></div>
              </div>
              <div class="tp-console-right">
                ${currentItem.subCache ? `<button class="btn-ghost btn-xs" type="button" data-tp-ocr-review>✎ Duyệt &amp; Sửa OCR</button>` : ''}
                ${nextEp ? `<button class="btn-primary btn-xs" type="button" data-tp-play-next>⏭ Tập ${nextEp.episodeNumber}</button>` : ''}
              </div>
            </div>
          </div>

          <aside class="tp-rail" aria-label="Danh sách tập và phụ đề">
            <div class="tp-rail-head">
              <div style="min-width:0;">
                <div class="tp-rail-title" title="${escapeHtml(currentItem.title)}">${escapeHtml(currentItem.title)}</div>
                <div class="tp-rail-sub">${currentSeries ? `${escapeHtml(currentSeries.title)} · ${playlist.length} tập` : escapeHtml(currentItem.channelFolder || 'Video đơn lẻ')}</div>
              </div>
              ${currentSeries ? `<button class="btn-ghost btn-xs" type="button" data-tp-series>Bộ phim</button>` : ''}
            </div>
            ${playlistHtml ? `<div class="tp-playlist">${playlistHtml}</div>` : ''}
            <div class="tp-cue-list">${cuesHtml}</div>
          </aside>
        </div>
      `;

      const v = container.querySelector('#tpVideo');
      if (v) {
        const resumePos = Number(currentItem.playback?.positionSec || 0);
        const resumeDur = Number(currentItem.playback?.durationSec || currentItem.durationSec || 0);
        v.addEventListener('loadedmetadata', () => {
          if (resumePos > 3 && !isWatchedProgress(resumePos, v.duration || resumeDur)) {
            try {
              v.currentTime = resumePos;
            } catch {}
          }
          v.play().catch(() => {});
        });
        v.addEventListener('pause', () => {
          stopDub(false);
          persistProgress(true);
        });
        v.addEventListener('seeking', () => stopDub(true));
        v.addEventListener('ended', () => {
          stopDub(true);
          persistProgress(true);
          if (nextEp && currentSeries?.autoNext !== false) {
            let secs = 5;
            const overlay = container.querySelector('#tpNextOverlay');
            const cd = container.querySelector('#tpNextCountdown');
            if (overlay) overlay.classList.remove('hidden');
            if (cd) cd.textContent = `Tự chuyển sau ${secs} giây…`;
            nextCountdownTimer = setInterval(() => {
              secs -= 1;
              if (secs <= 0) {
                clearAutoNextTimer();
                if (onOpenSeries) onOpenSeries(currentSeries.id, nextEp.videoId);
              } else if (cd) {
                cd.textContent = `Tự chuyển sau ${secs} giây…`;
              }
            }, 1000);
          }
        });
      }

      if (activeRaf) cancelAnimationFrame(activeRaf);
      activeRaf = requestAnimationFrame(tick);
    };

    container.addEventListener('click', (e) => {
      if (e.target.closest('[data-tp-back]')) {
        stopDub(true);
        clearAutoNextTimer();
        persistProgress(true);
        if (onBackToGallery) onBackToGallery();
        return;
      }
      if (e.target.closest('#tpSubBtn')) {
        subMode = nextSubMode(subMode);
        const btn = container.querySelector('#tpSubBtn');
        if (btn) {
          btn.textContent = subModeLabel(subMode);
          btn.classList.toggle('is-on', subMode !== 'off');
        }
        if (onSavePrefs) onSavePrefs({ subMode });
        return;
      }
      if (e.target.closest('#tpDubBtn')) {
        dubEnabled = !dubEnabled;
        if (!dubEnabled) stopDub(true);
        const btn = container.querySelector('#tpDubBtn');
        if (btn) {
          btn.textContent = dubEnabled ? '🔊 Thuyết minh AI: BẬT' : '🔇 Thuyết minh AI: TẮT';
          btn.classList.toggle('is-dub-on', dubEnabled);
        }
        if (onSavePrefs) onSavePrefs({ dubEnabled });
        return;
      }
      if (e.target.closest('[data-tp-cancel-next]')) {
        clearAutoNextTimer();
        return;
      }
      const nextBtn = e.target.closest('[data-tp-play-next]');
      if (nextBtn) {
        clearAutoNextTimer();
        const nextEp = getNextSeriesEpisode(currentSeries, currentItem?.videoId);
        if (nextEp && onOpenSeries) onOpenSeries(currentSeries.id, nextEp.videoId);
        return;
      }
      const epBtn = e.target.closest('[data-tp-ep]');
      if (epBtn && currentSeries && onOpenSeries) {
        clearAutoNextTimer();
        onOpenSeries(currentSeries.id, epBtn.getAttribute('data-tp-ep'));
        return;
      }
      if (e.target.closest('[data-tp-series]') && onOpenSeries) {
        onOpenSeries(currentSeries?.id, null);
        return;
      }
      if (e.target.closest('[data-tp-ocr-review]') && currentItem?.subCache && onOpenOcrReview) {
        persistProgress(true);
        onOpenOcrReview(currentItem.subCache.fileName);
        return;
      }
      const cueRow = e.target.closest('.tp-cue-row[data-cue-sec]');
      if (cueRow) {
        const v = container.querySelector('#tpVideo');
        if (v) {
          v.currentTime = Number(cueRow.getAttribute('data-cue-sec')) || 0;
          v.play().catch(() => {});
        }
      }
    });

    const openVideo = async (item, series = null) => {
      stopDub(true);
      clearAutoNextTimer();
      currentItem = item;
      currentSeries = series;
      subBundle = null;
      preparedUpTo = -1;
      const prefs = getPlayerPrefs() || {};
      subMode = prefs.subMode || 'bilingual';
      dubEnabled = Boolean(prefs.dubEnabled);
      hardsubCover = prefs.hardsubCover || 'blur';
      render();

      const base = getServerBase();
      try {
        const [subRes, infoRes] = await Promise.all([
          fetch(`${base}/subtitles/${encodeURIComponent(item.videoId)}`).then((r) => (r.ok ? r.json() : null)).catch(() => null),
          fetch(`${base}/stream-info/${encodeURIComponent(item.videoId)}`).then((r) => (r.ok ? r.json() : null)).catch(() => null),
        ]);
        if (currentItem?.videoId !== item.videoId) return;
        subBundle = subRes;
        if (infoRes?.source && container.querySelector('#tpSourcePill')) {
          const pill = container.querySelector('#tpSourcePill');
          pill.textContent = infoRes.source === 'local'
            ? '⚡ Phát từ file trên máy (HTTP 206)'
            : '☁ Streaming từ Google Drive (/stream)';
        }
        render();
      } catch {}
    };

    const destroy = () => {
      stopDub(true);
      clearAutoNextTimer();
      if (activeRaf) cancelAnimationFrame(activeRaf);
      activeRaf = null;
    };

    return {
      openVideo,
      render,
      destroy,
      getCurrentItem: () => currentItem,
    };
  }

  return {
    SUB_MODES,
    nextSubMode,
    subModeLabel,
    formatTime,
    isWatchedProgress,
    computeDubRate,
    findActiveCueIndex,
    getNextSeriesEpisode,
    createController,
  };
})();

if (typeof module !== 'undefined') module.exports = TheaterPlayer;
