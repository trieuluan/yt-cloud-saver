(() => {
  const EDGE_VOICES = [
    { value: 'vi-VN-HoaiMyNeural', label: 'Hoài Mỹ (Nữ · Edge AI)' },
    { value: 'vi-VN-NamMinhNeural', label: 'Nam Minh (Nam · Edge AI)' },
  ];

  const VIENEU_PRESET_VOICES = [
    { value: 'vieneu:default', label: 'VieNeu · Mặc định (Tự nhiên)' },
    { value: 'vieneu:Ngọc Huyền', label: 'VieNeu · Ngọc Huyền (Nữ Bắc)' },
    { value: 'vieneu:Hải Đăng', label: 'VieNeu · Hải Đăng (Nam Bắc)' },
    { value: 'vieneu:Thùy Dung', label: 'VieNeu · Thùy Dung (Nữ Nam)' },
    { value: 'vieneu:Thiện Minh', label: 'VieNeu · Thiện Minh (Nam Nam)' },
    { value: 'vieneu:Trúc Ly', label: 'VieNeu · Trúc Ly (Nữ Trung)' },
    { value: 'vieneu:Quang Sơn', label: 'VieNeu · Quang Sơn (Nam Trung)' },
    { value: 'vieneu:Ngọc Trân', label: 'VieNeu · Ngọc Trân (Nữ)' },
    { value: 'vieneu:Thái Sơn', label: 'VieNeu · Thái Sơn (Nam)' },
  ];

  function getEngine(subStyle) {
    const curVoice = subStyle?.dubVoice || 'vi-VN-HoaiMyNeural';
    return curVoice === 'browser' ? 'browser' : curVoice.startsWith('vieneu:') ? 'vieneu' : 'edge';
  }

  function getSpeakerVoicePool(eng, customVieneuVoices = []) {
    if (eng === 'edge') return EDGE_VOICES;
    return [
      ...customVieneuVoices.map((v) => ({ value: `vieneu:custom:${v.id}`, label: `🎙 ${v.name}` })),
      ...VIENEU_PRESET_VOICES.filter((v) => v.value !== 'vieneu:default'),
    ];
  }

  function getDefaultVoiceForCode(code, idx, eng, subStyle) {
    const sp = String(code || '');
    if (eng === 'edge') {
      return sp.startsWith('M:') ? 'vi-VN-NamMinhNeural' : 'vi-VN-HoaiMyNeural';
    }
    if (sp.startsWith('M:')) {
      const mPool = [
        subStyle?.dubMaleVoice || 'vieneu:Hải Đăng',
        'vieneu:Thiện Minh',
        'vieneu:Quang Sơn',
        'vieneu:Thái Sơn',
      ].filter((v, i, a) => v && a.indexOf(v) === i);
      return mPool[idx % mPool.length];
    }
    const fPool = [
      subStyle?.dubFemaleVoice || 'vieneu:Ngọc Huyền',
      'vieneu:Thùy Dung',
      'vieneu:Trúc Ly',
      'vieneu:Ngọc Trân',
    ].filter((v, i, a) => v && a.indexOf(v) === i);
    return fPool[idx % fPool.length];
  }

  function buildCastCardsHtml({ bundle, subStyle, customVieneuVoices = [], escapeHtml }) {
    const eng = getEngine(subStyle);
    const cues = bundle?.cues;
    if (!subStyle?.multiVoice || eng === 'browser' || !Array.isArray(cues) || !cues.length) {
      return { html: '', count: 0 };
    }

    const counts = new Map();
    for (const c of cues) {
      if (c?.speaker) {
        counts.set(c.speaker, (counts.get(c.speaker) || 0) + 1);
      }
    }
    if (!counts.size) return { html: '', count: 0 };

    const sorted = [...counts.entries()].sort((a, b) => b[1] - a[1]);
    const leadMale = sorted.find(([c]) => c.startsWith('M:'))?.[0] || '';
    const leadFemale = sorted.find(([c]) => c.startsWith('F:'))?.[0] || '';
    const castMap = bundle.cast || {};
    const overrides = bundle.speakerOverrides || {};
    const pool = getSpeakerVoicePool(eng, customVieneuVoices);

    let mSeen = 0;
    let fSeen = 0;
    const html = sorted
      .map(([code, cnt]) => {
        const isMale = code.startsWith('M:');
        const slotIdx = isMale ? mSeen++ : fSeen++;
        const isLead = code === leadMale || code === leadFemale;
        const ov = overrides[code] || '';
        const isMerged = ov.startsWith('merge:');
        const mergeTarget = isMerged ? ov.slice('merge:'.length) : '';
        const defName = isMale
          ? code === leadMale
            ? 'Nam chính'
            : `Nam phụ ${code.split(':')[1] || ''}`
          : code === leadFemale
            ? 'Nữ chính'
            : `Nữ phụ ${code.split(':')[1] || ''}`;
        const displayName = castMap[code] || defName;
        const selectedVoice = !isMerged && ov ? ov : getDefaultVoiceForCode(code, slotIdx, eng, subStyle);
        const mergeTargetName = mergeTarget ? (castMap[mergeTarget] || mergeTarget) : '';
        const badgeCol = isMale ? '#60a5fa' : '#f472b6';

        const voiceCtrl = isMerged
          ? `<span style="font-size:10.5px;color:#86efac;flex:1;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;">🔗 Chung giọng: ${escapeHtml(mergeTargetName)}</span>`
          : `<select data-cast-voice="${escapeHtml(code)}" class="select-full" style="padding:3px 6px;font-size:11px;min-width:0;flex:1;">
              ${pool.map((v) => `<option value="${escapeHtml(v.value)}" ${v.value === selectedVoice ? 'selected' : ''}>${escapeHtml(v.label.replace(/^VieNeu · /, ''))}</option>`).join('')}
            </select>`;

        const mergeBtn = !isLead
          ? `<button type="button" data-cast-merge="${escapeHtml(code)}" data-cast-target="${escapeHtml(isMale ? (leadMale || leadFemale) : (leadFemale || leadMale))}" class="btn-xs-inline" style="padding:3px 6px;font-size:10.5px;${isMerged ? 'border-color:#3b82f6;color:#93c5fd;' : ''}" title="Gộp vào giọng nhân vật chính">${isMerged ? 'Tách' : '🔗 Gộp'}</button>`
          : '';

        return `
          <div class="mini-box" style="padding:6px 8px;gap:4px;display:flex;flex-direction:column;">
            <div class="between" style="gap:6px;">
              <div style="display:flex;align-items:center;gap:5px;min-width:0;flex:1;">
                <span style="font-family:monospace;font-size:10.5px;font-weight:700;color:${badgeCol};background:rgba(255,255,255,0.06);padding:1px 5px;border-radius:4px;flex-shrink:0;">${escapeHtml(code)}</span>
                <input type="text" data-cast-name="${escapeHtml(code)}" value="${escapeHtml(displayName)}" style="padding:2px 5px;font-size:11px;background:transparent;border:1px solid transparent;border-radius:4px;color:#e6e8ec;min-width:0;flex:1;" title="Bấm để sửa tên nhân vật" />
              </div>
              <span class="label-sm" style="font-size:10px;flex-shrink:0;">${cnt} câu</span>
            </div>
            <div style="display:flex;align-items:center;gap:4px;">
              ${voiceCtrl}
              <button type="button" data-cast-swap="${escapeHtml(code)}" class="btn-xs-inline" style="padding:3px 6px;font-size:10.5px;" title="Đảo nhanh giọng Nam ↔ Nữ">⇄</button>
              ${mergeBtn}
            </div>
          </div>
        `;
      })
      .join('');

    return { html, count: sorted.length };
  }

  function bindCastListEvents(containerEl, { getBundle, getSubStyle, onUpdateCast, onUpdateOverrides }) {
    if (!containerEl) return;

    containerEl.addEventListener('change', (e) => {
      const bundle = getBundle();
      if (!bundle) return;
      const voiceCode = e.target.getAttribute('data-cast-voice');
      const nameCode = e.target.getAttribute('data-cast-name');
      if (voiceCode) {
        const nextOv = { ...(bundle.speakerOverrides || {}), [voiceCode]: e.target.value };
        onUpdateOverrides(nextOv);
      } else if (nameCode) {
        const nextCast = { ...(bundle.cast || {}), [nameCode]: e.target.value.trim() };
        onUpdateCast(nextCast);
      }
    });

    containerEl.addEventListener('click', (e) => {
      const bundle = getBundle();
      if (!bundle) return;
      const mergeBtn = e.target.closest('[data-cast-merge]');
      const swapBtn = e.target.closest('[data-cast-swap]');
      if (mergeBtn) {
        const code = mergeBtn.getAttribute('data-cast-merge');
        const target = mergeBtn.getAttribute('data-cast-target');
        const nextOv = { ...(bundle.speakerOverrides || {}) };
        if (String(nextOv[code] || '').startsWith('merge:')) {
          delete nextOv[code];
        } else if (target) {
          nextOv[code] = `merge:${target}`;
        }
        onUpdateOverrides(nextOv);
      } else if (swapBtn) {
        const code = swapBtn.getAttribute('data-cast-swap');
        const subStyle = getSubStyle();
        const eng = getEngine(subStyle);
        const nextOv = { ...(bundle.speakerOverrides || {}) };
        const curAssigned = nextOv[code] || '';
        const isCurrentlyMale =
          curAssigned.includes('NamMinh') ||
          curAssigned.includes('Hải Đăng') ||
          curAssigned.includes('Thiện Minh') ||
          curAssigned.includes('Quang Sơn') ||
          curAssigned.includes('Thái Sơn') ||
          (!curAssigned && code.startsWith('M:'));
        nextOv[code] = isCurrentlyMale
          ? eng === 'edge'
            ? 'vi-VN-HoaiMyNeural'
            : subStyle?.dubFemaleVoice || 'vieneu:Ngọc Huyền'
          : eng === 'edge'
            ? 'vi-VN-NamMinhNeural'
            : subStyle?.dubMaleVoice || 'vieneu:Hải Đăng';
        onUpdateOverrides(nextOv);
      }
    });
  }

  window.YTCSCastUI = {
    EDGE_VOICES,
    VIENEU_PRESET_VOICES,
    getEngine,
    getSpeakerVoicePool,
    getDefaultVoiceForCode,
    buildCastCardsHtml,
    bindCastListEvents,
  };
})();
