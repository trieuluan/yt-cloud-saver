const castWinTitle = document.getElementById('castWinTitle');
const castWinCount = document.getElementById('castWinCount');
const castWinSync = document.getElementById('castWinSync');
const castWinAutoMerge = document.getElementById('castWinAutoMerge');
const castWinEmpty = document.getElementById('castWinEmpty');
const castWinList = document.getElementById('castWinList');

const params = new URLSearchParams(window.location.search);
let videoId = params.get('videoId') || '';
let subStyle = {
  dubVoice: 'vi-VN-HoaiMyNeural',
  multiVoice: true,
  dubFemaleVoice: 'vieneu:Ngọc Huyền',
  dubMaleVoice: 'vieneu:Hải Đăng',
  autoMergeSmallClusters: false,
};
let customVieneuVoices = [];
let episodeBundle = null;

function sendBg(type, payload = {}) {
  return new Promise((resolve, reject) => {
    chrome.runtime.sendMessage({ type, ...payload }, (res) => {
      if (chrome.runtime.lastError) return reject(new Error(chrome.runtime.lastError.message));
      if (!res?.ok) return reject(new Error(res?.error || 'Request failed'));
      resolve(res.data);
    });
  });
}

function escapeHtml(str) {
  return String(str)
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;');
}

function render() {
  if (castWinAutoMerge) {
    castWinAutoMerge.checked = Boolean(subStyle.autoMergeSmallClusters);
  }
  if (episodeBundle?.title && castWinTitle) {
    castWinTitle.textContent = episodeBundle.title;
  }
  const { html, count } = window.YTCSCastUI.buildCastCardsHtml({
    bundle: episodeBundle,
    subStyle,
    customVieneuVoices,
    escapeHtml,
  });
  castWinCount.textContent = `${count} nhân vật`;
  castWinList.innerHTML = html;
  castWinEmpty.classList.toggle('hidden', count > 0);
}

async function persistCastUpdate(nextCast, nextOverrides) {
  if (!videoId) return;
  castWinSync.textContent = 'Đang lưu...';
  try {
    const updated = await sendBg('UPDATE_SUBTITLE_CAST', {
      videoId,
      cast: nextCast,
      speakerOverrides: nextOverrides,
    });
    episodeBundle = updated;
    render();
    await chrome.storage.local.set({ castSyncTick: Date.now() });
    castWinSync.textContent = 'Đã lưu · Đồng bộ';
  } catch (err) {
    castWinSync.textContent = `Lỗi: ${err.message}`;
  }
}

window.YTCSCastUI.bindCastListEvents(castWinList, {
  getBundle: () => episodeBundle,
  getSubStyle: () => subStyle,
  onUpdateCast: (nextCast) => persistCastUpdate(nextCast, null),
  onUpdateOverrides: (nextOv) => persistCastUpdate(null, nextOv),
});

castWinAutoMerge?.addEventListener('change', async () => {
  subStyle.autoMergeSmallClusters = castWinAutoMerge.checked;
  await chrome.storage.local.set({ subStyle, castSyncTick: Date.now() });
  render();
});

chrome.storage.onChanged.addListener(async (changes, area) => {
  if (area !== 'local') return;
  if (changes.subStyle?.newValue) {
    subStyle = { ...subStyle, ...changes.subStyle.newValue };
    render();
  }
  if (changes.castSyncTick && videoId) {
    const fresh = await sendBg('GET_SUBTITLES', { videoId }).catch(() => null);
    if (fresh) {
      episodeBundle = fresh;
      render();
    }
  }
});

async function init() {
  const res = await chrome.storage.local.get({ subStyle });
  subStyle = { ...subStyle, ...(res.subStyle || {}) };

  if (!videoId) {
    const active = await sendBg('GET_ACTIVE_VIDEO').catch(() => null);
    videoId = active?.videoId || '';
  }

  try {
    const resp = await fetch('http://127.0.0.1:4873/vieneu/status');
    if (resp.ok) {
      const data = await resp.json();
      customVieneuVoices = Array.isArray(data.customVoices) ? data.customVoices : [];
    }
  } catch {
    // Ignore if desktop offline
  }

  if (videoId) {
    episodeBundle = await sendBg('GET_SUBTITLES', { videoId }).catch(() => null);
    if (!episodeBundle) {
      castWinTitle.textContent = `Không tìm thấy phụ đề cho video ${videoId}`;
    }
  } else {
    castWinTitle.textContent = 'Chưa xác định video đang xem';
  }
  render();
}

init();
