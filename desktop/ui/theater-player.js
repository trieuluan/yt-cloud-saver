const TheaterPlayer = (() => {
  const SUB_MODES = ['bilingual', 'translated', 'original', 'off'];
  const PLAYBACK_RATES = [0.75, 1.0, 1.25, 1.5, 2.0];
  const FONT_SIZES = [14, 16, 18, 21];

  const shortcutAction = (key) => ({ ' ': 'play', k: 'play', ArrowLeft: 'back5', j: 'back10', ArrowRight: 'forward5', l: 'forward10', m: 'mute', f: 'fullscreen', c: 'subtitles' }[key] || null);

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

  const buildShuffledQueue = (videoIds = [], startVideoId = null, rng = Math.random) => {
    const unique = [];
    const seen = new Set();
    for (const id of Array.isArray(videoIds) ? videoIds : []) {
      if (id && !seen.has(id)) {
        seen.add(id);
        unique.push(id);
      }
    }
    const rest = startVideoId ? unique.filter((id) => id !== startVideoId) : unique.slice();
    for (let i = rest.length - 1; i > 0; i -= 1) {
      const j = Math.floor(rng() * (i + 1));
      [rest[i], rest[j]] = [rest[j], rest[i]];
    }
    if (startVideoId && seen.has(startVideoId)) {
      return [startVideoId, ...rest];
    }
    return rest;
  };

  const getNextQueueVideoId = (queueIds = [], currentVideoId = null) => {
    if (!Array.isArray(queueIds) || !queueIds.length || !currentVideoId) return null;
    const idx = queueIds.indexOf(currentVideoId);
    if (idx < 0 || idx + 1 >= queueIds.length) return null;
    return queueIds[idx + 1];
  };

  const pickDefaultLibraryItem = (items = []) => {
    const list = Array.isArray(items) ? items.filter((i) => i && i.videoId) : [];
    if (!list.length) return null;
    const inProgress = list
      .filter((i) => Number(i.playback?.positionSec || 0) > 3 && !i.playback?.completed)
      .sort((a, b) => Date.parse(b.playback?.lastWatchedAt || 0) - Date.parse(a.playback?.lastWatchedAt || 0));
    if (inProgress.length) return inProgress[0];
    return list[0];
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
    onPlayLibraryItem,
    escapeHtml = (s) => String(s || '').replace(/[&<>"']/g, (m) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[m])),
  }) {
    let currentItem = null;
    let currentSeries = null;
    let activeQueueIds = [];
    let isShuffleActive = false;
    let customQueueTitle = null;
    let librarySnapshot = [];
    let subBundle = null;
    let subMode = 'bilingual';
    let fontSize = 16;
    let dubEnabled = false;
    let normalVolume = 0.85;
    let isMuted = false;
    let isDucked = false;
    let isStagedPaused = false;
    let activeDrawerTab = 'cues'; // 'cues' | 'playlist'
    let cueSearchQuery = '';
    let autoScrollCues = true;
    let playbackRate = 1.0;

    let dubAudioEl = null;
    let lastSpokenIdx = -1;
    let speakSeq = 0;
    let mediaLoadSeq = 0;
    let preparedUpTo = -1;
    let prepareInFlight = false;
    let lastSavedAt = 0;
    let nextCountdownTimer = null;
    let duckRestoreTimer = null;
    let activeRaf = null;
    let isScrubbing = false;
    let controlsTimer = null;
    let feedbackTimer = null;
    const ttsCache = new Map();

    const clearDuckRestoreTimer = () => {
      if (duckRestoreTimer) {
        clearTimeout(duckRestoreTimer);
        duckRestoreTimer = null;
      }
    };

    const applyVideoVolume = (v) => {
      if (!v) return;
      const prefs = getPlayerPrefs() || {};
      const duckTarget = prefs.dubDuckMode === 'mute_original' ? 0 : Number(prefs.dubVolume ?? 0.15);
      if (isMuted) {
        v.muted = true;
        v.volume = 0;
      } else {
        v.muted = false;
        v.volume = isDucked ? Math.min(normalVolume, duckTarget) : normalVolume;
      }
      syncVolumeControls();
    };

    const syncVolumeControls = () => {
      const slider = container.querySelector('#tpVolumeSlider');
      const label = container.querySelector('#tpVolumeLabel');
      const muteBtn = container.querySelector('#tpMuteBtn');
      const prefs = getPlayerPrefs() || {};
      const duckTarget = prefs.dubDuckMode === 'mute_original' ? 0 : Number(prefs.dubVolume ?? 0.15);
      const effectivePct = isMuted
        ? 0
        : Math.round((isDucked ? Math.min(normalVolume, duckTarget) : normalVolume) * 100);
      if (slider) slider.value = String(effectivePct);
      if (label) {
        label.textContent = `${effectivePct}%`;
        label.classList.toggle('is-ducked', Boolean(!isMuted && isDucked));
      }
      if (muteBtn) {
        muteBtn.textContent = isMuted || effectivePct === 0 ? '🔇' : (effectivePct < 35 ? '🔉' : '🔊');
      }
    };

    const stopDub = (resetIdx = false) => {
      speakSeq += 1;
      clearDuckRestoreTimer();
      if (resetIdx) lastSpokenIdx = -1;
      if (dubAudioEl) {
        try {
          dubAudioEl.onended = null;
          dubAudioEl.onerror = null;
          dubAudioEl.pause();
          dubAudioEl.removeAttribute('src');
          dubAudioEl.load();
        } catch {}
      }
      isDucked = false;
      applyVideoVolume(container.querySelector('#tpVideo'));
    };

    const teardownMedia = () => {
      mediaLoadSeq += 1;
      clearTimeout(controlsTimer);
      clearTimeout(feedbackTimer);
      stopDub(true);
      clearAutoNextTimer();
      if (activeRaf) {
        cancelAnimationFrame(activeRaf);
        activeRaf = null;
      }
      container.querySelectorAll('video').forEach((v) => {
        try {
          v.onloadedmetadata = null;
          v.onplay = null;
          v.onpause = null;
          v.onseeking = null;
          v.onended = null;
          v.pause();
          v.muted = true;
          v.removeAttribute('src');
          v.load();
        } catch {}
      });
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
        if (currentItem) currentItem.playback = saved;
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
      clearDuckRestoreTimer();
      // Pause any currently playing TTS immediately before async fetch so cues never overlap.
      if (dubAudioEl) {
        try {
          dubAudioEl.onended = null;
          dubAudioEl.onerror = null;
          dubAudioEl.pause();
        } catch {}
      }

      const prefs = getPlayerPrefs() || {};
      const voice = resolveCueVoice(cue);
      const rateNum = computeDubRate(text, cue, v.playbackRate, prefs.dubSpeed || 1.0);
      const pctDelta = Math.round((rateNum - 1) * 100);
      const rateStr = `${pctDelta >= 0 ? '+' : ''}${pctDelta}%`;
      const url = `${getServerBase()}/tts?text=${encodeURIComponent(text)}&voice=${encodeURIComponent(voice)}&rate=${encodeURIComponent(rateStr)}`;

      isDucked = true;
      applyVideoVolume(v);

      try {
        if (!dubAudioEl) dubAudioEl = new Audio();
        if (seq !== speakSeq || !dubEnabled || v.paused) return;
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
          if (seq !== speakSeq) return;
          clearDuckRestoreTimer();
          duckRestoreTimer = setTimeout(() => {
            if (seq === speakSeq) {
              isDucked = false;
              applyVideoVolume(container.querySelector('#tpVideo'));
            }
          }, 400);
        };
        await dubAudioEl.play();
        prepareBatchAhead(idx + 1);
      } catch {
        if (seq === speakSeq) {
          isDucked = false;
          applyVideoVolume(v);
        }
      }
    };

    const setStagedPaused = (staged) => {
      isStagedPaused = Boolean(staged);
      const resumeEl = container.querySelector('#tpResumeOverlay');
      if (resumeEl && !isStagedPaused) resumeEl.classList.add('hidden');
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
        html += `<div class="sub-line-vi" style="font-size:${fontSize}px;">${escapeHtml(vi)}</div>`;
      }
      if ((subMode === 'bilingual' || subMode === 'original') && orig && orig !== vi) {
        html += `<div class="sub-line-orig" style="font-size:${Math.max(11, fontSize - 3)}px;">${escapeHtml(orig)}</div>`;
      }
      if (!html) {
        box.classList.add('hidden');
        return;
      }
      box.innerHTML = html;
      box.classList.remove('hidden');
    };

    const syncTransportUi = (v) => {
      if (!v || !currentItem) return;
      const curEl = container.querySelector('#tpCurTime');
      const durEl = container.querySelector('#tpDurTime');
      const fillEl = container.querySelector('#tpSeekFill');
      const knobEl = container.querySelector('#tpSeekKnob');
      const bufEl = container.querySelector('#tpSeekBuf');
      const playBtn = container.querySelector('#tpPlayToggle');
      const timeline = container.querySelector('#tpTimeline');
      const dur = Number(v.duration) || Number(currentItem.durationSec) || 0;
      const pos = Number(v.currentTime) || 0;

      if (timeline) {
        timeline.setAttribute('aria-valuemax', String(Math.floor(dur)));
        timeline.setAttribute('aria-valuenow', String(Math.floor(pos)));
        timeline.setAttribute('aria-valuetext', `${formatTime(pos)} / ${formatTime(dur)}`);
      }
      if (curEl) curEl.textContent = formatTime(pos);
      if (durEl) durEl.textContent = formatTime(dur);
      if (dur > 0) {
        const pct = Math.min(100, Math.max(0, (pos / dur) * 100));
        if (fillEl) fillEl.style.width = `${pct}%`;
        if (knobEl) knobEl.style.left = `${pct}%`;
      }
      if (bufEl && dur > 0 && v.buffered && v.buffered.length > 0) {
        const bufEnd = v.buffered.end(v.buffered.length - 1);
        bufEl.style.width = `${Math.min(100, Math.max(0, (bufEnd / dur) * 100))}%`;
      }
      if (playBtn) {
        playBtn.textContent = v.paused ? '▶' : '⏸';
        playBtn.setAttribute('aria-label', v.paused ? 'Phát' : 'Dừng');
      }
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
      syncTransportUi(v);

      if (idx !== lastSpokenIdx) {
        container.querySelectorAll('.tp-cue-row.active').forEach((el) => el.classList.remove('active'));
        if (idx >= 0) {
          const row = container.querySelector(`.tp-cue-row[data-cue-idx="${idx}"]`);
          if (row) {
            row.classList.add('active');
            if (autoScrollCues && activeDrawerTab === 'cues' && typeof row.scrollIntoView === 'function') {
              row.scrollIntoView({ block: 'nearest', behavior: 'smooth' });
            }
          }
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

    const getBaseQueueIds = () => {
      if (currentSeries?.episodes?.length) {
        return currentSeries.episodes.map((ep) => ep.videoId);
      }
      if (activeQueueIds.length) return activeQueueIds;
      const chan = currentItem?.channelFolder;
      const peers = librarySnapshot.filter((i) => i && i.videoId && (!chan || i.channelFolder === chan));
      return peers.slice(0, 25).map((it) => it.videoId);
    };

    const getNextTargetVideoId = () => {
      const q = activeQueueIds.length ? activeQueueIds : getBaseQueueIds();
      return getNextQueueVideoId(q, currentItem?.videoId);
    };

    const buildPlaylistItems = () => {
      const q = activeQueueIds.length ? activeQueueIds : getBaseQueueIds();
      const byId = new Map(librarySnapshot.map((i) => [i.videoId, i]));
      const epById = new Map((currentSeries?.episodes || []).map((ep) => [ep.videoId, ep]));
      return q.map((vid) => {
        const it = byId.get(vid);
        const ep = epById.get(vid);
        return {
          videoId: vid,
          title: ep?.customTitle || it?.title || vid,
          channel: it?.channelFolder || currentSeries?.channelFolder || 'Thư viện',
          durationSec: it?.durationSec || it?.playback?.durationSec || 0,
        };
      });
    };

    const updateDynamicPanels = () => {
      if (!currentItem) return;
      const cues = subBundle?.cues || [];
      const q = cueSearchQuery.trim().toLowerCase();
      const filteredCues = cues
        .map((c, idx) => ({ c, idx }))
        .filter(({ c }) => {
          if (!q) return true;
          return String(c.translated || '').toLowerCase().includes(q)
            || String(c.original || '').toLowerCase().includes(q)
            || String(c.speaker || '').toLowerCase().includes(q);
        });

      const cuesTabBtn = container.querySelector('[data-tp-dtab="cues"]');
      if (cuesTabBtn) cuesTabBtn.textContent = `Phụ đề & Thoại (${cues.length})`;

      const playlist = buildPlaylistItems();
      const plTabBtn = container.querySelector('[data-tp-dtab="playlist"]');
      if (plTabBtn) plTabBtn.textContent = `Danh sách phát (${playlist.length})`;

      const cueSearchWrap = container.querySelector('#tpCueSearchWrap');
      if (cueSearchWrap) cueSearchWrap.classList.toggle('hidden', activeDrawerTab !== 'cues');

      const bodyEl = container.querySelector('#tpDrawerBody');
      if (bodyEl) {
        if (activeDrawerTab === 'playlist') {
          const base = getServerBase();
          const curIdx = Math.max(0, playlist.findIndex((p) => p.videoId === currentItem.videoId));
          const plTitle = currentSeries?.title || customQueueTitle || currentItem.channelFolder || 'Danh sách phát';
          bodyEl.innerHTML = playlist.length
            ? `
              <div class="tp-pl-rail-meta">
                <div style="min-width:0;">
                  <div class="tp-pl-rail-name" title="${escapeHtml(plTitle)}">${escapeHtml(plTitle)}</div>
                  <div class="tp-pl-rail-sub">Đang phát ${curIdx + 1}/${playlist.length}${isShuffleActive ? ' · 🔀 Ngẫu nhiên' : ''}</div>
                </div>
                <button id="tpShuffleToggleBtn" class="btn-ghost btn-xs${isShuffleActive ? ' is-on' : ''}" type="button" title="Phát ngẫu nhiên">🔀 Trộn</button>
              </div>
              <div class="tp-pl-queue">
                ${playlist.map((ep, idx) => {
                  const isPlaying = ep.videoId === currentItem.videoId;
                  const thumbUrl = `${base}/thumb/${encodeURIComponent(ep.videoId)}`;
                  const durStr = ep.durationSec > 0 ? formatTime(ep.durationSec) : '';
                  return `
                    <button class="tp-q-row${isPlaying ? ' playing' : ''}" type="button" data-tp-pick="${escapeHtml(ep.videoId)}">
                      <span class="tp-q-idx">${isPlaying ? '▶' : idx + 1}</span>
                      <div class="tp-q-thumb">
                        <img src="${escapeHtml(thumbUrl)}" alt="" loading="lazy" onerror="this.style.display='none'" />
                        ${durStr ? `<span class="tp-q-dur">${escapeHtml(durStr)}</span>` : ''}
                      </div>
                      <div class="tp-q-info">
                        <div class="tp-q-title">${escapeHtml(ep.title)}</div>
                        <div class="tp-q-chan">${escapeHtml(ep.channel)}</div>
                      </div>
                    </button>`;
                }).join('')}
              </div>`
            : '<p class="empty" style="padding:16px 8px;">Chưa có video khác trong danh sách phát.</p>';
        } else {
          bodyEl.innerHTML = filteredCues.length
            ? filteredCues.slice(0, 300).map(({ c, idx }) => `
                <div class="tp-cue-row" data-cue-idx="${idx}" data-cue-sec="${(c.startMs || 0) / 1000}">
                  <div class="tp-cue-meta">
                    <span>#${idx + 1} · ${formatTime((c.startMs || 0) / 1000)}</span>
                    ${c.speaker ? `<span>${escapeHtml(c.speaker)}</span>` : ''}
                  </div>
                  <div class="tp-cue-vi">${escapeHtml(c.translated || c.original || '')}</div>
                  ${c.original && c.translated && c.original !== c.translated ? `<div class="tp-cue-orig">${escapeHtml(c.original)}</div>` : ''}
                </div>`).join('')
            : `<p class="empty" style="padding:16px 8px;">${cues.length ? 'Không tìm thấy câu thoại phù hợp.' : 'Video này chưa có phụ đề dịch. Bấm "Dịch AI" từ thư viện để tạo phụ đề.'}</p>`;
        }
      }

      const resumeMeta = container.querySelector('#tpResumeSubCount');
      if (resumeMeta) {
        resumeMeta.textContent = cues.length ? `Song ngữ (${cues.length} câu)` : 'Chưa có phụ đề';
      }
    };

    const mountPlayerShell = () => {
      if (!currentItem) {
        container.innerHTML = `
          <div class="empty-card" style="margin:auto;max-width:460px;">
            <p class="empty-title">Thư viện chưa có video để phát</p>
            <p class="empty-desc">Dán link YouTube ở mục Hàng chờ &amp; Phụ đề hoặc nhập video từ máy tính để bắt đầu xem trong trình phát Theater.</p>
            <div class="empty-actions">
              <button class="btn-primary" type="button" data-tp-back>← Mở Thư viện Cloud</button>
            </div>
          </div>`;
        return;
      }

      const base = getServerBase();
      const streamUrl = `${base}/stream/${encodeURIComponent(currentItem.videoId)}`;
      const thumbUrl = `${base}/thumb/${encodeURIComponent(currentItem.videoId)}`;
      const nextVid = getNextTargetVideoId();
      const nextItem = nextVid ? librarySnapshot.find((i) => i.videoId === nextVid) : null;
      const sourceText = currentItem.localPath
        ? '✓ Đã lưu về máy · Phát offline'
        : '☁ Phát trực tiếp từ Google Drive';

      const resumePos = Number(currentItem.playback?.positionSec || 0);
      const resumeDur = Number(currentItem.playback?.durationSec || currentItem.durationSec || 0);
      const resumePct = resumeDur > 0 ? Math.min(100, Math.round((resumePos / resumeDur) * 100)) : 0;
      const canResume = resumePos > 3 && !isWatchedProgress(resumePos, resumeDur);

      container.innerHTML = `
        <div class="tp-mode-strip">
          <div class="tp-breadcrumb">
            <button class="btn-ghost btn-xs" type="button" data-tp-back>← Thư viện Cloud</button>
            <span id="tpSourcePill" class="tp-source-badge">${sourceText}</span>
            <span class="tp-crumb-title" title="${escapeHtml(currentItem.title)}">${escapeHtml(currentItem.title)}</span>
          </div>
          <div style="display:flex;align-items:center;gap:7px;">
            ${currentItem.subCache ? `<button class="btn-ghost btn-xs" type="button" data-tp-ocr-review>✎ Duyệt &amp; Sửa OCR</button>` : ''}
            ${currentSeries ? `<button class="btn-ghost btn-xs" type="button" data-tp-series>📑 Mở Playlist (${currentSeries.episodes?.length || 0} video)</button>` : ''}
          </div>
        </div>

        <div class="theater-layout">
          <div class="theater-main">
            <div class="tp-stage" id="tpStage">
              <video id="tpVideo" src="${escapeHtml(streamUrl)}" poster="${escapeHtml(thumbUrl)}" playsinline preload="metadata"></video>
              <div class="tp-top-overlay">
                <span class="tp-stage-series">${currentSeries ? `📑 Playlist: ${escapeHtml(currentSeries.title)}` : escapeHtml(customQueueTitle || currentItem.channelFolder || 'Video đơn lẻ')}</span>
                <span id="tpSignPill" class="tp-sign-pill hidden"></span>
              </div>

              <div id="tpResumeOverlay" class="tp-resume-card${isStagedPaused ? '' : ' hidden'}">
                <div class="tp-resume-eyebrow">
                  <span>${canResume ? 'TIẾP TỤC XEM GẦN NHẤT' : 'SẴN SÀNG PHÁT'}</span>
                  <span class="mono-time">${formatTime(resumePos)} / ${formatTime(resumeDur)}${resumePct > 0 ? ` (${resumePct}%)` : ''}</span>
                </div>
                <h2 class="tp-resume-title">${escapeHtml(currentItem.title)}</h2>
                <div class="tp-resume-meta">
                  <span>📁 ${escapeHtml(currentItem.channelFolder || 'Thư mục gốc')}</span>
                  <span>·</span>
                  <span id="tpResumeSubCount">Đang nạp phụ đề…</span>
                </div>
                ${resumePct > 0 ? `<div class="tp-resume-bar"><div class="tp-resume-fill" style="width:${resumePct}%"></div></div>` : ''}
                <div class="tp-resume-actions">
                  <button id="tpResumePlayBtn" class="btn-primary" type="button">${canResume ? `▶ Phát tiếp từ ${formatTime(resumePos)}` : '▶ Bắt đầu phát'}</button>
                  ${canResume ? `<button id="tpRestartBtn" class="btn-ghost" type="button">↺ Xem lại từ đầu</button>` : ''}
                  ${nextVid ? `<button class="btn-ghost btn-xs" style="margin-left:auto;" type="button" data-tp-play-next>⏭ Video kế</button>` : ''}
                </div>
              </div>

              <div id="tpFeedback" class="tp-feedback" aria-hidden="true"></div>
              <div id="tpSubOverlay" class="tp-sub-overlay hidden"></div>
              <div id="tpNextOverlay" class="tp-next-overlay hidden">
                <div>
                  <div class="tp-next-title">Video kế tiếp: ${nextItem ? escapeHtml(nextItem.title) : escapeHtml(nextVid || '')}</div>
                  <div id="tpNextCountdown" class="tp-next-sub">Tự chuyển sau 5 giây…</div>
                </div>
                <div style="display:flex;gap:6px;">
                  <button class="btn-primary btn-xs" type="button" data-tp-play-next>▶ Phát ngay</button>
                  <button class="btn-ghost btn-xs" type="button" data-tp-cancel-next>Huỷ</button>
                </div>
              </div>
            <div class="tp-deck">
              <div class="tp-scrubber-row">
                <div id="tpTimeline" class="tp-timeline" role="slider" aria-label="Thanh tua video" aria-valuemin="0" aria-valuemax="${Math.floor(resumeDur)}" aria-valuenow="${Math.floor(resumePos)}" tabindex="0">
                  <div id="tpSeekBuf" class="tp-timeline-buf"></div>
                  <div id="tpSeekFill" class="tp-timeline-fill" style="width:${resumePct}%"></div>
                  <span id="tpSeekTooltip" class="tp-seek-tooltip"></span>
                  <div id="tpSeekKnob" class="tp-timeline-knob" style="left:${resumePct}%"></div>
                </div>
              </div>
              <div class="tp-controls-row">
                <div class="tp-ctrl-group">
                  <button id="tpPlayToggle" class="btn-ghost btn-xs" type="button" aria-label="Phát hoặc dừng">${isStagedPaused ? '▶' : '⏸'}</button>
                  ${nextVid ? '<button class="btn-ghost btn-xs" type="button" data-tp-play-next aria-label="Video kế tiếp">⏭</button>' : ''}
                  <button id="tpBack5Btn" class="btn-ghost btn-xs" type="button" title="Lùi 5 giây">↺ 5s</button>
                  <button id="tpFwd5Btn" class="btn-ghost btn-xs" type="button" title="Tiến 5 giây">5s ↻</button>
                  <div class="tp-vol-box" title="Âm lượng video gốc">
                    <button id="tpMuteBtn" class="tp-mute-btn" type="button" aria-label="Tắt hoặc bật tiếng">🔊</button>
                    <input id="tpVolumeSlider" class="tp-vol-slider" type="range" min="0" max="100" value="${Math.round(normalVolume * 100)}" aria-label="Thanh trượt âm lượng" />
                    <span id="tpVolumeLabel" class="tp-vol-pct">${Math.round(normalVolume * 100)}%</span>
                  </div>
                  <span class="tp-time mono-time"><span id="tpCurTime">${formatTime(resumePos)}</span> / <span id="tpDurTime">${formatTime(resumeDur)}</span></span>
                </div>
                <div class="tp-ctrl-group">
                  <button id="tpSubBtn" class="btn-ghost btn-xs${subMode !== 'off' ? ' is-on' : ''}" type="button">${subModeLabel(subMode)}</button>
                  <button id="tpDubBtn" class="btn-ghost btn-xs${dubEnabled ? ' is-dub-on' : ''}" type="button">${dubEnabled ? '🎙 Thuyết minh: BẬT' : '🔇 Thuyết minh: TẮT'}</button>
                  <button id="tpRateBtn" class="btn-ghost btn-xs" type="button">${playbackRate}×</button>
                  <button id="tpFullscreenBtn" class="btn-ghost btn-xs" type="button" title="Toàn màn hình">⛶</button>
                </div>
              </div>
            </div>

            </div>
          </div>

          <aside class="tp-rail" aria-label="Phụ đề và danh sách phát">
            <div class="tp-rail-head">
              <div class="tp-rail-title-row">
                <div class="tp-rail-title" title="${escapeHtml(currentItem.title)}">${escapeHtml(currentItem.title)}</div>
                <button id="tpFontBtn" class="btn-ghost btn-xs" type="button" title="Chỉnh cỡ chữ phụ đề">A±</button>
              </div>
              <div class="tp-drawer-tabs">
                <button class="tp-dtab${activeDrawerTab === 'cues' ? ' active' : ''}" type="button" data-tp-dtab="cues">Phụ đề &amp; Thoại (0)</button>
                <button class="tp-dtab${activeDrawerTab === 'playlist' ? ' active' : ''}" type="button" data-tp-dtab="playlist">Danh sách phát (0)</button>
              </div>
            </div>
            <div id="tpCueSearchWrap" class="tp-cue-search${activeDrawerTab === 'cues' ? '' : ' hidden'}">
              <input id="tpCueSearch" class="tp-cue-input" type="search" value="${escapeHtml(cueSearchQuery)}" placeholder="Tìm câu thoại, thuật ngữ..." />
              <button id="tpAutoScrollBtn" class="btn-ghost btn-xs${autoScrollCues ? ' is-on' : ''}" type="button">● Tự cuộn</button>
            </div>
            <div id="tpDrawerBody" class="tp-cue-list"></div>
          </aside>
        </div>
      `;

      const v = container.querySelector('#tpVideo');
      if (v) {
        v.playbackRate = playbackRate;
        applyVideoVolume(v);
        v.onloadedmetadata = () => {
          if (canResume) {
            try {
              v.currentTime = resumePos;
            } catch {}
          }
          if (!isStagedPaused) {
            v.play().catch(() => {});
          }
          syncTransportUi(v);
        };
        v.onplay = () => {
          setStagedPaused(false);
          showControls();
          syncTransportUi(v);
        };
        v.onpause = () => {
          setStagedPaused(true);
          showControls();
          stopDub(false);
          persistProgress(true);
          syncTransportUi(v);
        };
        v.onseeking = () => {
          stopDub(true);
          syncTransportUi(v);
        };
        v.onended = () => {
          stopDub(true);
          persistProgress(true);
          syncTransportUi(v);
          const nextId = getNextTargetVideoId();
          if (nextId && currentSeries?.autoNext !== false) {
            let secs = 5;
            const overlay = container.querySelector('#tpNextOverlay');
            const cd = container.querySelector('#tpNextCountdown');
            if (overlay) overlay.classList.remove('hidden');
            if (cd) cd.textContent = `Tự chuyển sau ${secs} giây…`;
            nextCountdownTimer = setInterval(() => {
              secs -= 1;
              if (secs <= 0) {
                clearAutoNextTimer();
                if (onPlayLibraryItem) {
                  onPlayLibraryItem(nextId, currentSeries, {
                    shuffle: isShuffleActive,
                    openPlaylistTab: activeDrawerTab === 'playlist',
                    customQueueIds: activeQueueIds,
                  });
                } else if (onOpenSeries && currentSeries) {
                  onOpenSeries(currentSeries.id, nextId);
                }
              } else if (cd) {
                cd.textContent = `Tự chuyển sau ${secs} giây…`;
              }
            }, 1000);
          }
        };
      }

      updateDynamicPanels();
      if (activeRaf) cancelAnimationFrame(activeRaf);
      activeRaf = requestAnimationFrame(tick);
    };

    const seekToFraction = (frac) => {
      const v = container.querySelector('#tpVideo');
      if (!v) return;
      const dur = Number(v.duration) || Number(currentItem?.durationSec) || 0;
      if (dur <= 0) return;
      const clamped = Math.max(0, Math.min(1, frac));
      v.currentTime = clamped * dur;
      syncTransportUi(v);
    };

    const showControls = () => {
      const stage = container.querySelector('#tpStage');
      const video = container.querySelector('#tpVideo');
      if (!stage || !video) return;
      stage.classList.remove('tp-idle');
      clearTimeout(controlsTimer);
      if (!video.paused && !isStagedPaused) {
        controlsTimer = setTimeout(() => {
          if (!video.paused && !isStagedPaused && !stage.contains(document.activeElement)) stage.classList.add('tp-idle');
        }, 2500);
      }
    };

    const showFeedback = (text) => {
      const icon = container.querySelector('#tpFeedback');
      if (!icon) return;
      icon.textContent = text;
      icon.classList.remove('visible');
      void icon.offsetWidth;
      icon.classList.add('visible');
      clearTimeout(feedbackTimer);
      feedbackTimer = setTimeout(() => icon.classList.remove('visible'), 450);
    };

    const togglePlayback = (video, feedback = false) => {
      if (!video) return;
      const wasPaused = video.paused;
      if (wasPaused) {
        setStagedPaused(false);
        video.play().catch(() => { setStagedPaused(true); showControls(); });
      } else {
        setStagedPaused(true);
        video.pause();
      }
      if (feedback) showFeedback(wasPaused ? '▶' : '⏸');
      showControls();
    };

    container.addEventListener('mousemove', (event) => {
      if (!event.target.closest('#tpStage')) return;
      showControls();
      const timeline = event.target.closest('#tpTimeline');
      const tooltip = container.querySelector('#tpSeekTooltip');
      const video = container.querySelector('#tpVideo');
      if (timeline && tooltip && video) {
        const rect = timeline.getBoundingClientRect();
        const fraction = Math.max(0, Math.min(1, (event.clientX - rect.left) / rect.width));
        tooltip.style.left = `${fraction * 100}%`;
        tooltip.textContent = formatTime(fraction * (Number(video.duration) || Number(currentItem?.durationSec) || 0));
      }
    });
    container.addEventListener('mouseenter', showControls, true);
    container.addEventListener('focusin', (event) => { if (event.target.closest('#tpStage')) showControls(); });
    container.addEventListener('focusout', (event) => { if (event.target.closest('#tpStage')) showControls(); });
    container.addEventListener('dblclick', (event) => {
      if (event.target.id === 'tpVideo') container.querySelector('#tpFullscreenBtn')?.click();
    });
    document.addEventListener('keydown', (event) => {
      if (!currentItem || !container.isConnected || !container.getClientRects().length || event.target.closest('input, textarea, select, [contenteditable]:not([contenteditable="false"])') || event.altKey || event.ctrlKey || event.metaKey) return;
      const action = shortcutAction(event.key.length === 1 ? event.key.toLowerCase() : event.key);
      if (!action) return;
      const video = container.querySelector('#tpVideo');
      if (!video) return;
      event.preventDefault();
      showControls();
      if (action === 'play') togglePlayback(video, true);
      else if (action === 'mute') {
        container.querySelector('#tpMuteBtn')?.click();
        showFeedback(isMuted ? '🔇' : '🔊');
      }
      else if (action === 'fullscreen') container.querySelector('#tpFullscreenBtn')?.click();
      else if (action === 'subtitles') container.querySelector('#tpSubBtn')?.click();
      else {
        const delta = { back5: -5, back10: -10, forward5: 5, forward10: 10 }[action];
        video.currentTime = Math.max(0, Math.min(Number(video.duration) || Infinity, (video.currentTime || 0) + delta));
        showFeedback(`${delta > 0 ? '+' : '−'}${Math.abs(delta)}s`);
      }
    });

    container.addEventListener('pointerdown', (e) => {
      const timeline = e.target.closest('#tpTimeline');
      if (!timeline) return;
      isScrubbing = true;
      timeline.classList.add('is-scrubbing');
      const rect = timeline.getBoundingClientRect();
      if (rect.width > 0) seekToFraction((e.clientX - rect.left) / rect.width);
      const onMove = (ev) => {
        if (!isScrubbing) return;
        const r = timeline.getBoundingClientRect();
        if (r.width > 0) seekToFraction((ev.clientX - r.left) / r.width);
      };
      const onUp = () => {
        isScrubbing = false;
        timeline.classList.remove('is-scrubbing');
        window.removeEventListener('pointermove', onMove);
        window.removeEventListener('pointerup', onUp);
      };
      window.addEventListener('pointermove', onMove);
      window.addEventListener('pointerup', onUp);
    });

    container.addEventListener('input', (e) => {
      if (e.target.id === 'tpVolumeSlider') {
        const val = Math.max(0, Math.min(100, Number(e.target.value) || 0)) / 100;
        isMuted = val === 0;
        if (!isMuted) normalVolume = val;
        isDucked = false;
        applyVideoVolume(container.querySelector('#tpVideo'));
        if (onSavePrefs) onSavePrefs({ volume: normalVolume, muted: isMuted });
        return;
      }
      if (e.target.id === 'tpCueSearch') {
        cueSearchQuery = e.target.value || '';
        updateDynamicPanels();
      }
    });

    container.addEventListener('click', (e) => {
      if (e.target.id === 'tpVideo') { togglePlayback(e.target, true); return; }
      if (e.target.closest('[data-tp-back]')) {
        teardownMedia();
        persistProgress(true);
        if (onBackToGallery) onBackToGallery();
        return;
      }
      if (e.target.closest('#tpResumePlayBtn')) {
        const v = container.querySelector('#tpVideo');
        setStagedPaused(false);
        if (v) v.play().catch(() => {});
        return;
      }
      if (e.target.closest('#tpRestartBtn')) {
        const v = container.querySelector('#tpVideo');
        setStagedPaused(false);
        if (v) {
          v.currentTime = 0;
          v.play().catch(() => {});
        }
        return;
      }
      if (e.target.closest('#tpPlayToggle')) {
        togglePlayback(container.querySelector('#tpVideo'));
        return;
      }
      if (e.target.closest('#tpBack5Btn')) {
        const v = container.querySelector('#tpVideo');
        if (v) v.currentTime = Math.max(0, (v.currentTime || 0) - 5);
        return;
      }
      if (e.target.closest('#tpFwd5Btn')) {
        const v = container.querySelector('#tpVideo');
        if (v) v.currentTime = Math.min(Number(v.duration) || Infinity, (v.currentTime || 0) + 5);
        return;
      }
      if (e.target.closest('#tpMuteBtn')) {
        isMuted = !isMuted;
        applyVideoVolume(container.querySelector('#tpVideo'));
        if (onSavePrefs) onSavePrefs({ muted: isMuted });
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
      if (e.target.closest('#tpFontBtn')) {
        const idx = FONT_SIZES.indexOf(fontSize);
        fontSize = FONT_SIZES[(idx + 1) % FONT_SIZES.length];
        if (onSavePrefs) onSavePrefs({ fontSize });
        return;
      }
      if (e.target.closest('#tpDubBtn')) {
        dubEnabled = !dubEnabled;
        if (!dubEnabled) stopDub(true);
        const btn = container.querySelector('#tpDubBtn');
        if (btn) {
          btn.textContent = dubEnabled ? '🎙 Thuyết minh: BẬT' : '🔇 Thuyết minh: TẮT';
          btn.classList.toggle('is-dub-on', dubEnabled);
        }
        if (onSavePrefs) onSavePrefs({ dubEnabled });
        return;
      }
      if (e.target.closest('#tpRateBtn')) {
        const idx = PLAYBACK_RATES.indexOf(playbackRate);
        playbackRate = PLAYBACK_RATES[(idx + 1) % PLAYBACK_RATES.length];
        const v = container.querySelector('#tpVideo');
        if (v) v.playbackRate = playbackRate;
        const btn = container.querySelector('#tpRateBtn');
        if (btn) btn.textContent = `${playbackRate}×`;
        return;
      }
      if (e.target.closest('#tpFullscreenBtn')) {
        const stage = container.querySelector('#tpStage');
        if (!stage) return;
        if (document.fullscreenElement) document.exitFullscreen?.().catch(() => {});
        else stage.requestFullscreen?.().catch(() => {});
        return;
      }
      const dtab = e.target.closest('[data-tp-dtab]');
      if (dtab) {
        activeDrawerTab = dtab.getAttribute('data-tp-dtab') || 'cues';
        container.querySelectorAll('[data-tp-dtab]').forEach((b) => b.classList.toggle('active', b === dtab));
        updateDynamicPanels();
        return;
      }
      if (e.target.closest('#tpAutoScrollBtn')) {
        autoScrollCues = !autoScrollCues;
        const btn = container.querySelector('#tpAutoScrollBtn');
        if (btn) btn.classList.toggle('is-on', autoScrollCues);
        return;
      }
      if (e.target.closest('[data-tp-cancel-next]')) {
        clearAutoNextTimer();
        return;
      }
      if (e.target.closest('#tpShuffleToggleBtn')) {
        isShuffleActive = !isShuffleActive;
        const baseIds = currentSeries?.episodes?.length
          ? currentSeries.episodes.map((ep) => ep.videoId)
          : getBaseQueueIds();
        activeQueueIds = isShuffleActive
          ? buildShuffledQueue(baseIds, currentItem?.videoId)
          : baseIds;
        updateDynamicPanels();
        return;
      }
      const nextBtn = e.target.closest('[data-tp-play-next]');
      if (nextBtn) {
        clearAutoNextTimer();
        const nextId = getNextTargetVideoId();
        if (nextId) {
          if (onPlayLibraryItem) {
            onPlayLibraryItem(nextId, currentSeries, {
              shuffle: isShuffleActive,
              openPlaylistTab: activeDrawerTab === 'playlist',
              customQueueIds: activeQueueIds,
            });
          } else if (onOpenSeries && currentSeries) {
            onOpenSeries(currentSeries.id, nextId);
          }
        }
        return;
      }
      const pickBtn = e.target.closest('[data-tp-pick]');
      if (pickBtn) {
        const vid = pickBtn.getAttribute('data-tp-pick');
        if (!vid || vid === currentItem?.videoId) return;
        if (onPlayLibraryItem) {
          onPlayLibraryItem(vid, currentSeries, {
            shuffle: isShuffleActive,
            openPlaylistTab: activeDrawerTab === 'playlist',
            customQueueIds: activeQueueIds,
          });
        } else {
          const item = librarySnapshot.find((i) => i.videoId === vid);
          if (item) openVideo(item, currentSeries, { autoPlay: true, shuffle: isShuffleActive, openPlaylistTab: activeDrawerTab === 'playlist', customQueueIds: activeQueueIds });
        }
        return;
      }
      if (e.target.closest('[data-tp-series]') && onOpenSeries) {
        pausePlayback();
        onOpenSeries(currentSeries?.id, null);
        return;
      }
      if (e.target.closest('[data-tp-ocr-review]') && currentItem?.subCache && onOpenOcrReview) {
        pausePlayback();
        onOpenOcrReview(currentItem.subCache.fileName);
        return;
      }
      const cueRow = e.target.closest('.tp-cue-row[data-cue-sec]');
      if (cueRow) {
        const v = container.querySelector('#tpVideo');
        if (v) {
          setStagedPaused(false);
          v.currentTime = Number(cueRow.getAttribute('data-cue-sec')) || 0;
          v.play().catch(() => {});
        }
      }
    });

    const openVideo = async (
      item,
      series = null,
      { autoPlay = true, shuffle = false, openPlaylistTab = false, customQueueIds = null, customQueueLabel = null } = {},
    ) => {
      teardownMedia();
      const loadSeq = mediaLoadSeq;
      currentItem = item || null;
      currentSeries = series || null;
      subBundle = null;
      preparedUpTo = -1;
      cueSearchQuery = '';
      isStagedPaused = !autoPlay;
      isShuffleActive = Boolean(shuffle);
      customQueueTitle = customQueueLabel || null;
      if (openPlaylistTab) activeDrawerTab = 'playlist';

      const baseIds = currentSeries?.episodes?.length
        ? currentSeries.episodes.map((ep) => ep.videoId)
        : (Array.isArray(customQueueIds) && customQueueIds.length ? customQueueIds : []);
      if (baseIds.length) {
        activeQueueIds = isShuffleActive
          ? buildShuffledQueue(baseIds, currentItem?.videoId)
          : baseIds.slice();
      } else {
        activeQueueIds = [];
      }

      const prefs = getPlayerPrefs() || {};
      subMode = prefs.subMode || 'bilingual';
      fontSize = Number(prefs.fontSize) || 16;
      dubEnabled = Boolean(prefs.dubEnabled);
      normalVolume = Number.isFinite(Number(prefs.volume)) ? Number(prefs.volume) : 0.85;
      isMuted = Boolean(prefs.muted);

      mountPlayerShell();
      if (!currentItem) return;

      const base = getServerBase();
      try {
        const [subRes, infoRes] = await Promise.all([
          fetch(`${base}/subtitles/${encodeURIComponent(currentItem.videoId)}`).then((r) => (r.ok ? r.json() : null)).catch(() => null),
          fetch(`${base}/stream-info/${encodeURIComponent(currentItem.videoId)}`).then((r) => (r.ok ? r.json() : null)).catch(() => null),
        ]);
        if (loadSeq !== mediaLoadSeq || currentItem?.videoId !== item.videoId) return;
        subBundle = subRes;
        const pill = container.querySelector('#tpSourcePill');
        if (infoRes?.source && pill) {
          pill.textContent = infoRes.source === 'local'
            ? '✓ Đã lưu về máy · Phát offline'
            : '☁ Phát trực tiếp từ Google Drive';
        }
        // Update panels in-place without recreating <video id="tpVideo">.
        updateDynamicPanels();
      } catch {}
    };

    const pausePlayback = () => {
      stopDub(false);
      clearAutoNextTimer();
      const v = container.querySelector('#tpVideo');
      if (v && !v.paused) {
        try {
          v.pause();
        } catch {}
      }
      persistProgress(true);
    };

    const syncLibraryContext = (items = [], findSeriesForVideo = null) => {
      librarySnapshot = Array.isArray(items) ? items : [];
      if (currentItem) {
        const updated = librarySnapshot.find((i) => i.videoId === currentItem.videoId);
        if (updated) currentItem = updated;
        if (container.querySelector('#tpDrawerBody')) {
          updateDynamicPanels();
        }
      }
    };

    const ensureDefaultVideo = (items = [], findSeriesForVideo = null) => {
      librarySnapshot = Array.isArray(items) ? items : [];
      if (currentItem) {
        const fresh = librarySnapshot.find((i) => i.videoId === currentItem.videoId);
        if (fresh) currentItem = fresh;
        return;
      }
      const def = pickDefaultLibraryItem(librarySnapshot);
      if (def) {
        const ser = typeof findSeriesForVideo === 'function' ? findSeriesForVideo(def.videoId) : null;
        openVideo(def, ser, { autoPlay: false });
      } else {
        mountPlayerShell();
      }
    };

    const destroy = () => {
      teardownMedia();
    };

    return {
      openVideo,
      ensureDefaultVideo,
      syncLibraryContext,
      pausePlayback,
      render: mountPlayerShell,
      destroy,
      getCurrentItem: () => currentItem,
    };
  }

  return {
    SUB_MODES,
    shortcutAction,
    nextSubMode,
    subModeLabel,
    formatTime,
    isWatchedProgress,
    computeDubRate,
    findActiveCueIndex,
    getNextSeriesEpisode,
    buildShuffledQueue,
    getNextQueueVideoId,
    pickDefaultLibraryItem,
    createController,
  };
})();

if (typeof module !== 'undefined') module.exports = TheaterPlayer;
