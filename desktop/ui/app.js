const invoke = window.__TAURI__?.core?.invoke
  ? (...args) => window.__TAURI__.core.invoke(...args)
  : async () => null;

document.addEventListener('click', (event) => {
  const link = event.target.closest('a[target="_blank"]');
  if (!link) return;
  event.preventDefault();
  invoke('open_url', { url: link.href }).catch((error) => showToast(`Không mở được liên kết: ${error}`));
}, true);

const sysBtn = document.getElementById('sysBtn');
const sysDrawer = document.getElementById('sysDrawer');
const toolsRow = document.getElementById('toolsRow');
const installToolsBtn = document.getElementById('installToolsBtn');
const updateToolsBtn = document.getElementById('updateToolsBtn');
const viewActivity = document.getElementById('viewActivity');
const viewSettings = document.getElementById('viewSettings');
const viewAi = document.getElementById('viewAi');
const viewGallery = document.getElementById('viewGallery');
const viewSeries = document.getElementById('viewSeries');
const viewPlayer = document.getElementById('viewPlayer');
const viewImport = document.getElementById('viewImport');
const navActivityCount = document.getElementById('navActivityCount');

let latestLibraryMeta = { series: {}, videos: {}, playback: {}, dismissedSuggestions: [] };
let latestPlayerPrefs = {};
let latestVieneuInfo = { runtimeInstalled: false, downloadedModels: [], customVoices: [] };
let currentMainTab = 'gallery';

const setupBanner = document.getElementById('setupBanner');
const bannerConnectBtn = document.getElementById('bannerConnectBtn');
const quickSaveForm = document.getElementById('quickSaveForm');
const quickUrlInput = document.getElementById('quickUrlInput');
const quickSaveBtn = document.getElementById('quickSaveBtn');
const quickSaveError = document.getElementById('quickSaveError');
const syncDriveBtn = document.getElementById('syncDriveBtn');
const sidebarDriveStatus = document.getElementById('sidebarDriveStatus');
const serverAddress = document.getElementById('serverAddress');
const sidebarDriveSyncTime = document.getElementById('sidebarDriveSyncTime');
const syncMoreBtn = document.getElementById('syncMoreBtn');
const syncMoreMenu = document.getElementById('syncMoreMenu');
const backupSubsBtn = document.getElementById('backupSubsBtn');
const restoreSubsBtn = document.getElementById('restoreSubsBtn');
const openSubFolderMenuBtn = document.getElementById('openSubFolderMenuBtn');
const syncBannerSlot = document.getElementById('syncBannerSlot');
const toolbarSortWrap = document.getElementById('toolbarSortWrap');
const toolbarSortLabel = document.getElementById('toolbarSortLabel');
const toolbarSortMenu = document.getElementById('toolbarSortMenu');
const fltBtns = document.querySelectorAll('.flt-btn');
const activityHint = document.getElementById('activityHint');
const jobsList = document.getElementById('jobsList');

const accountAvatar = document.getElementById('accountAvatar');
const remotesText = document.getElementById('remotesText');
const connectDriveBtn = document.getElementById('connectDriveBtn');
const connectHint = document.getElementById('connectHint');

const remoteInput = document.getElementById('remoteInput');
const browseBtn = document.getElementById('browseBtn');
const browserBox = document.getElementById('browserBox');
const browserPathEl = document.getElementById('browserPath');
const upDirBtn = document.getElementById('upDirBtn');
const useDirBtn = document.getElementById('useDirBtn');
const dirList = document.getElementById('dirList');
const newDirInput = document.getElementById('newDirInput');
const createDirBtn = document.getElementById('createDirBtn');
const groupByChannelInput = document.getElementById('groupByChannelInput');
const pathPreview = document.getElementById('pathPreview');
const qualitySelect = document.getElementById('qualitySelect');
const cookiesSelect = document.getElementById('cookiesSelect');
const settingsMsg = document.getElementById('settingsMsg');

const provBtns = document.querySelectorAll('.prov-btn');
const aiBaseUrlWrap = document.getElementById('aiBaseUrlWrap');
const aiApiKeyWrap = document.getElementById('aiApiKeyWrap');
const aiBaseUrlInput = document.getElementById('aiBaseUrlInput');
const aiApiKeyInput = document.getElementById('aiApiKeyInput');
const changeAiKeyBtn = document.getElementById('changeAiKeyBtn');
const changeWhisperKeyBtn = document.getElementById('changeWhisperKeyBtn');
const secretsBackendWarn = document.getElementById('secretsBackendWarn');
const toastEl = document.getElementById('toast');

const SAVED_KEY_PLACEHOLDER = '•••• (đã lưu)';

let toastTimer;
function showToast(msg, ms = 4000) {
  if (!toastEl) return;
  clearTimeout(toastTimer);
  toastEl.textContent = msg;
  toastEl.classList.remove('hidden');
  toastTimer = setTimeout(() => toastEl.classList.add('hidden'), ms);
}
const aiModelInput = document.getElementById('aiModelInput');
const aiModelSelect = document.getElementById('aiModelSelect');
const geminiThinkingWrap = document.getElementById('geminiThinkingWrap');
const geminiThinkingSelect = document.getElementById('geminiThinkingSelect');
const fetchModelsBtn = document.getElementById('fetchModelsBtn');
const testAiBtn = document.getElementById('testAiBtn');
const aiTestMsg = document.getElementById('aiTestMsg');
const targetLangSelect = document.getElementById('targetLangSelect');
const ocrCardTitle = document.getElementById('ocrCardTitle');
const ocrEngineBadge = document.getElementById('ocrEngineBadge');
const ocrModeAutoBtn = document.getElementById('ocrModeAutoBtn');
const ocrModeOnlyBtn = document.getElementById('ocrModeOnlyBtn');
const ocrModeOffBtn = document.getElementById('ocrModeOffBtn');
const ocrModeHint = document.getElementById('ocrModeHint');
const ppocrInstallBox = document.getElementById('ppocrInstallBox');
const ppocrModelStatus = document.getElementById('ppocrModelStatus');
const ppocrDlBtn = document.getElementById('ppocrDlBtn');
const ppocrRmBtn = document.getElementById('ppocrRmBtn');
const ocrSubOpts = document.getElementById('ocrSubOpts');
const ocrRegionSelect = document.getElementById('ocrRegionSelect');
const ocrSuggestionsInput = document.getElementById('ocrSuggestionsInput');
const ocrSignsInput = document.getElementById('ocrSignsInput');
const ocrSceneTextInput = document.getElementById('ocrSceneTextInput');
const ocrFilterDecorativeInput = document.getElementById('ocrFilterDecorativeInput');
const ocrGapFillInput = document.getElementById('ocrGapFillInput');
const preferOcrInput = document.getElementById('preferOcrInput');
const ocrMsg = document.getElementById('ocrMsg');
const whisperFallbackInput = document.getElementById('whisperFallbackInput');
const preferWhisperInput = document.getElementById('preferWhisperInput');
const whisperCliStatus = document.getElementById('whisperCliStatus');
const whisperCliInstallBtn = document.getElementById('whisperCliInstallBtn');
const whisperCliRemoveBtn = document.getElementById('whisperCliRemoveBtn');
const whisperModelSelect = document.getElementById('whisperModelSelect');
const whisperLangSelect = document.getElementById('whisperLangSelect');
const whisperModeLocalBtn = document.getElementById('whisperModeLocalBtn');
const whisperModeCloudBtn = document.getElementById('whisperModeCloudBtn');
const whisperLocalPanel = document.getElementById('whisperLocalPanel');
const whisperCloudPanel = document.getElementById('whisperCloudPanel');
const whisperCloudProvider = document.getElementById('whisperCloudProvider');
const whisperCloudKeyInput = document.getElementById('whisperCloudKeyInput');
const whisperCloudModelInput = document.getElementById('whisperCloudModelInput');
const whisperCloudBaseUrlInput = document.getElementById('whisperCloudBaseUrlInput');
const testWhisperCloudBtn = document.getElementById('testWhisperCloudBtn');
const whisperCloudTestMsg = document.getElementById('whisperCloudTestMsg');
const whisperModelStatus = document.getElementById('whisperModelStatus');
const whisperModelDlBtn = document.getElementById('whisperModelDlBtn');
const whisperModelRmBtn = document.getElementById('whisperModelRmBtn');
const skipMusicWhisperInput = document.getElementById('skipMusicWhisperInput');
const yamnetFilterOpts = document.getElementById('yamnetFilterOpts');
const yamnetSensLowBtn = document.getElementById('yamnetSensLowBtn');
const yamnetSensMedBtn = document.getElementById('yamnetSensMedBtn');
const yamnetSensHighBtn = document.getElementById('yamnetSensHighBtn');
const yamnetModelStatus = document.getElementById('yamnetModelStatus');
const yamnetDlBtn = document.getElementById('yamnetDlBtn');
const yamnetRmBtn = document.getElementById('yamnetRmBtn');
const speakerDiarizeInput = document.getElementById('speakerDiarizeInput');
const wespeakerModelStatus = document.getElementById('wespeakerModelStatus');
const wespeakerDlBtn = document.getElementById('wespeakerDlBtn');
const wespeakerRmBtn = document.getElementById('wespeakerRmBtn');
const whisperMsg = document.getElementById('whisperMsg');
const vieneuSidecarBadge = document.getElementById('vieneuSidecarBadge');
const ttsModeEdgeBtn = document.getElementById('ttsModeEdgeBtn');
const ttsModeLocalBtn = document.getElementById('ttsModeLocalBtn');
const ttsEdgePanel = document.getElementById('ttsEdgePanel');
const ttsLocalPanel = document.getElementById('ttsLocalPanel');
const vieneuRuntimeStatus = document.getElementById('vieneuRuntimeStatus');
const vieneuInstallBtn = document.getElementById('vieneuInstallBtn');
const vieneuRemoveBtn = document.getElementById('vieneuRemoveBtn');
const vieneuVariantList = document.getElementById('vieneuVariantList');
const vieneuVoiceSelect = document.getElementById('vieneuVoiceSelect');
const vieneuCustomOptGroup = document.getElementById('vieneuCustomOptGroup');
const vieneuTestVoiceBtn = document.getElementById('vieneuTestVoiceBtn');
const vieneuDelVoiceBtn = document.getElementById('vieneuDelVoiceBtn');
const vieneuRefAudioRow = document.getElementById('vieneuRefAudioRow');
const vieneuCustomNameInput = document.getElementById('vieneuCustomNameInput');
const vieneuRefAudioInput = document.getElementById('vieneuRefAudioInput');
const vieneuBrowseAudioBtn = document.getElementById('vieneuBrowseAudioBtn');
const vieneuSaveCustomBtn = document.getElementById('vieneuSaveCustomBtn');
const vieneuCancelCustomBtn = document.getElementById('vieneuCancelCustomBtn');
const vieneuMsg = document.getElementById('vieneuMsg');
const quickSubtitleModeSelect = document.getElementById('quickSubtitleModeSelect');
const aiSettingsMsg = document.getElementById('aiSettingsMsg');

let defaultSubtitleMode = 'skip';
let quickSubOverridden = false;

let latestServerHost = '127.0.0.1';
let latestServerPort = 4873;

const guideBtn = document.getElementById('guideBtn');
const guideModal = document.getElementById('guideModal');
const closeGuideBtn = document.getElementById('closeGuideBtn');
const supportBtn = document.getElementById('supportBtn');
const appVersionBadge = document.getElementById('appVersionBadge');
const supportModal = document.getElementById('supportModal');
const closeSupportBtn = document.getElementById('closeSupportBtn');
const checkUpdateBtn = document.getElementById('checkUpdateBtn');
const updateBanner = document.getElementById('updateBanner');
const updateTitle = document.getElementById('updateTitle');
const updateSub = document.getElementById('updateSub');
const installUpdateBtn = document.getElementById('installUpdateBtn');
const openExtFolderBtn = document.getElementById('openExtFolderBtn');
const openChromeExtBtn = document.getElementById('openChromeExtBtn');
const guideError = document.getElementById('guideError');

const ACTIVE_STATUSES = new Set(['queued', 'downloading', 'uploading']);
let detectedRemotes = [];
let configHydrated = false;
let currentBrowsePath = '';
let saveTimer = null;
let downloadedWhisperModels = [];
let currentTtsMode = 'edge';
let activeVieneuModel = 'v3turbo';
let vieneuRuntimeInstalled = false;
let downloadedVieneuModels = [];
let downloadingVieneuModel = '';
let customVoices = [];
let lastValidVieneuVoice = 'Ngọc Huyền';
let activityFilter = 'all';
let activitySort = 'newest';
let latestJobs = [];
let latestTranslations = [];
let latestSavedCount = 0;
let latestLastSyncedAt = null;
let latestHasRemote = false;
let syncProgressState = null;
let syncErrorInfo = null;
let syncDiffText = '';
let syncCancelledByUi = false;
let latestLibraryItems = [];
let latestLocalDownloads = {};
let streamWarmupStarted = false;
let latestDownloadDir = '';
let latestSubtitlesDir = '';
let latestMaxSubtitleBackups = 3;
let armedSubDeleteFile = null;
let librarySearchQuery = '';
let librarySort = 'newest';
let libraryPageLimit = 20;
const retryPending = new Set();
const retryErrors = new Map();
const cloudPhaseHighWater = new Map();
const activeCloudDownloads = new Map();
const cloudDownloadOutcomes = new Map();
const cloudDownloadConflicts = new Map();
const cloudDownloadErrors = new Map();

function monotonicCloudPct(job, info) {
  const isRunning = job.status === 'downloading' || job.status === 'uploading';
  if (!isRunning) {
    cloudPhaseHighWater.delete(job.id);
    return info.pct;
  }
  const prev = cloudPhaseHighWater.get(job.id);
  const pct = prev && prev.stepNum === info.stepNum ? Math.max(prev.pct, info.pct) : info.pct;
  cloudPhaseHighWater.set(job.id, { stepNum: info.stepNum, pct });
  return pct;
}

function renderCloudMoreMenu(job, isOpen = false) {
  const youtubeUrl = job.url || (job.videoId ? `https://youtu.be/${job.videoId}` : '');
  const driveUrl = job.driveUrl || '';
  return `
    <div class="export-dropdown${isOpen ? ' open' : ''}" data-kind="cloud-more" data-file="${escapeHtml(job.id)}">
      <button class="icon-more-btn" type="button" data-export-toggle aria-label="Thêm thao tác cho ${escapeHtml(job.title || job.url || 'tác vụ')}">⋯</button>
      <div class="export-menu cloud-more-menu">
        ${
          driveUrl
            ? `<a class="export-option" href="${escapeHtml(driveUrl)}" target="_blank" rel="noopener noreferrer">↗ Mở trên Drive</a>`
            : '<button class="export-option" type="button" disabled title="Chưa có liên kết Drive">↗ Mở trên Drive</button>'
        }
        ${
          youtubeUrl
            ? `<a class="export-option" href="${escapeHtml(youtubeUrl)}" target="_blank" rel="noopener noreferrer">↗ Mở trên YouTube</a>`
            : '<button class="export-option" type="button" disabled>↗ Mở trên YouTube</button>'
        }
        <div class="menu-sep"></div>
        <button class="export-option danger" type="button" data-delete="${escapeHtml(job.id)}">Xoá</button>
      </div>
    </div>
  `;
}

const WHISPER_SIZES = {
  tiny: '75 MB',
  base: '142 MB',
  small: '466 MB',
  medium: '1.5 GB',
  'large-v3-turbo-q5_0': '574 MB',
  'large-v3-turbo': '1.62 GB',
};

const VIENEU_VARIANTS = [
  {
    id: 'v3turbo',
    name: 'VieNeu-TTS v3 Turbo',
    size: '~580 MB · 48kHz',
    badge: 'Khuyên dùng · Nhanh nhất',
    desc: 'ONNX CPU ~300ms/câu, hỗ trợ tốt tiếng Việt & Anh xen kẽ',
  },
  {
    id: 'v3nano',
    name: 'VieNeu-TTS v3 Nano',
    size: '~180 MB · 24kHz',
    badge: 'Siêu nhẹ CPU',
    desc: '48M-param tối ưu cho máy cấu hình yếu hoặc tiết kiệm RAM',
  },
];

function renderTtsMode(mode) {
  currentTtsMode = mode === 'vieneu' ? 'vieneu' : 'edge';
  const isLocal = currentTtsMode === 'vieneu';
  ttsModeEdgeBtn.classList.toggle('active', !isLocal);
  ttsModeLocalBtn.classList.toggle('active', isLocal);
  ttsEdgePanel.classList.toggle('hidden', isLocal);
  ttsLocalPanel.classList.toggle('hidden', !isLocal);
}

function renderCustomVoicesOptions() {
  if (!vieneuCustomOptGroup) return;
  vieneuCustomOptGroup.innerHTML = customVoices
    .map((v) => `<option value="custom:${escapeHtml(v.id)}">${escapeHtml(v.name)}</option>`)
    .join('');
  vieneuCustomOptGroup.style.display = customVoices.length ? '' : 'none';
}

function renderVieneuUI(vieneu) {
  if (vieneu) {
    vieneuRuntimeInstalled = Boolean(vieneu.runtimeInstalled);
    downloadedVieneuModels = vieneu.downloadedModels || [];
    vieneuRuntimeStatus.textContent = vieneuRuntimeInstalled
      ? '✓ Installed · Sẵn sàng chạy local'
      : 'Not installed (~650 MB venv)';
    vieneuRuntimeStatus.className = vieneuRuntimeInstalled ? 'tool-ok' : 'muted';
    vieneuInstallBtn.classList.toggle('hidden', vieneuRuntimeInstalled);
    vieneuRemoveBtn.classList.toggle('hidden', !vieneuRuntimeInstalled);
    if (vieneuSidecarBadge) {
      vieneuSidecarBadge.textContent = vieneu.sidecarRunning
        ? `Sidecar: Ready (${activeVieneuModel}) · Stop`
        : 'Sidecar: Off';
      vieneuSidecarBadge.className = vieneu.sidecarRunning ? 'tool-ok' : 'muted';
      vieneuSidecarBadge.style.cursor = vieneu.sidecarRunning ? 'pointer' : 'default';
      vieneuSidecarBadge.title = vieneu.sidecarRunning
        ? 'Bấm để dừng Sidecar giải phóng RAM (hoặc tự tắt sau 3 phút không dùng)'
        : 'Tự bật khi lồng tiếng VieNeu-TTS';
    }
  }
  vieneuVariantList.innerHTML = VIENEU_VARIANTS.map((v) => {
    const isDl = downloadedVieneuModels.includes(v.id);
    const isBusy = downloadingVieneuModel === v.id;
    const isActive = isDl && activeVieneuModel === v.id;
    let btns = '';
    if (isBusy) {
      btns = '<span class="muted">Downloading...</span>';
    } else if (isDl) {
      btns = `
        ${isActive ? '<span class="variant-tag rec">Đang dùng</span>' : `<button class="btn-ghost btn-xs" type="button" data-vn-use="${v.id}">Use</button>`}
        <button class="btn-danger-ghost btn-xs" type="button" data-vn-rm="${v.id}">Remove</button>
      `;
    } else {
      btns = `<button class="btn-primary btn-xs" type="button" data-vn-dl="${v.id}" ${vieneuRuntimeInstalled ? '' : 'disabled title="Cài Runtime trước"'}>Download</button>`;
    }
    return `
      <div class="variant-item ${isActive ? 'active-model' : ''}">
        <div style="min-width:0;">
          <div>
            <span class="sub-title">${escapeHtml(v.name)}</span>
            <span class="variant-tag">${escapeHtml(v.size)}</span>
            <span class="variant-tag rec">${escapeHtml(v.badge)}</span>
          </div>
          <div class="muted" style="font-size:11px;margin-top:2px;">${escapeHtml(v.desc)}</div>
        </div>
        <div class="btn-group">${btns}</div>
      </div>
    `;
  }).join('');
  const isAddingCustom = vieneuVoiceSelect.value === '__add_custom__';
  const isCustomSelected = vieneuVoiceSelect.value.startsWith('custom:');
  vieneuRefAudioRow.classList.toggle('hidden', !isAddingCustom);
  if (vieneuDelVoiceBtn) {
    vieneuDelVoiceBtn.classList.toggle('hidden', !isCustomSelected);
  }
  if (vieneuTestVoiceBtn) {
    const canTest =
      vieneuRuntimeInstalled &&
      downloadedVieneuModels.includes(activeVieneuModel) &&
      !isAddingCustom;
    vieneuTestVoiceBtn.disabled = !canTest;
    vieneuTestVoiceBtn.title = canTest
      ? 'Nghe thử giọng đang chọn'
      : 'Cần cài Runtime và tải ít nhất 1 Model để nghe thử';
  }
}

let currentWhisperMode = 'local';
let currentYamnetSens = 'med';
let currentOcrMode = 'auto';
let latestOcrStatus = { nativeVision: true, ppocrInstalled: false, ready: true, engineName: 'apple-vision' };

function renderOcrUI(ocr) {
  if (ocr) {
    latestOcrStatus = ocr;
  }
  const isMacVision = Boolean(latestOcrStatus.nativeVision);
  const ppocrOk = Boolean(latestOcrStatus.ppocrInstalled);
  const isOff = currentOcrMode === 'off';

  ocrModeAutoBtn?.classList.toggle('active', currentOcrMode === 'auto');
  ocrModeOnlyBtn?.classList.toggle('active', currentOcrMode === 'ocr_only');
  ocrModeOffBtn?.classList.toggle('active', isOff);

  if (ocrCardTitle) {
    ocrCardTitle.textContent = isMacVision
      ? 'Hardsub & Sign Video OCR (Apple Vision · macOS)'
      : 'Hardsub & Sign Video OCR (PP-OCRv4 ONNX)';
  }
  if (ocrEngineBadge) {
    if (isOff) {
      ocrEngineBadge.textContent = 'Disabled';
      ocrEngineBadge.className = 'muted';
    } else if (isMacVision) {
      ocrEngineBadge.textContent = '✓ Built-in · 0 MB';
      ocrEngineBadge.className = 'tool-ok';
    } else if (ppocrOk) {
      ocrEngineBadge.textContent = '✓ ONNX Ready (15.2 MB)';
      ocrEngineBadge.className = 'tool-ok';
    } else {
      ocrEngineBadge.textContent = 'PP-OCRv4 Not Installed';
      ocrEngineBadge.className = 'muted';
    }
  }
  if (ocrModeHint) {
    if (currentOcrMode === 'auto') {
      ocrModeHint.textContent =
        'Quét thăm dò ~2s đầu: nếu có Hardsub sẽ chạy Video OCR + WeSpeaker; nếu không có chữ trên hình sẽ tự chuyển sang Whisper STT.';
    } else if (currentOcrMode === 'ocr_only') {
      ocrModeHint.textContent =
        'Chỉ trích xuất phụ đề gắn cứng & bảng tên trên khung hình video (báo lỗi nếu video không có Hardsub).';
    } else {
      ocrModeHint.textContent =
        'Tắt quét hình ảnh. Luôn dùng YouTube CC hoặc Whisper STT từ âm thanh như mặc định cũ.';
    }
  }
  ppocrInstallBox?.classList.toggle('hidden', isMacVision || isOff);
  if (!isMacVision && ppocrModelStatus) {
    ppocrModelStatus.textContent = ppocrOk
      ? '✓ PP-OCRv4 det + rec (15.2 MB · Ready)'
      : 'PP-OCRv4 det + rec (~15.2 MB · Auto tạm dùng Whisper cho tới khi tải)';
    ppocrModelStatus.className = ppocrOk ? 'tool-ok' : 'muted';
    ppocrDlBtn?.classList.toggle('hidden', ppocrOk);
    ppocrRmBtn?.classList.toggle('hidden', !ppocrOk);
  }
  if (ocrSubOpts) {
    ocrSubOpts.style.opacity = isOff ? '0.45' : '1';
    ocrSubOpts.style.pointerEvents = isOff ? 'none' : '';
  }
}

function renderYamnetSens(sens) {
  currentYamnetSens = sens === 'low' || sens === 'high' ? sens : 'med';
  yamnetSensLowBtn?.classList.toggle('active', currentYamnetSens === 'low');
  yamnetSensMedBtn?.classList.toggle('active', currentYamnetSens === 'med');
  yamnetSensHighBtn?.classList.toggle('active', currentYamnetSens === 'high');
  if (yamnetFilterOpts) {
    yamnetFilterOpts.style.opacity = skipMusicWhisperInput?.checked ? '1' : '0.45';
  }
}

function renderWhisperMode(mode) {
  currentWhisperMode = mode === 'cloud' ? 'cloud' : 'local';
  const isCloud = currentWhisperMode === 'cloud';
  whisperModeLocalBtn.classList.toggle('active', !isCloud);
  whisperModeCloudBtn.classList.toggle('active', isCloud);
  whisperLocalPanel.classList.toggle('hidden', isCloud);
  whisperCloudPanel.classList.toggle('hidden', !isCloud);
}

function renderWhisperUI(whisper) {
  if (whisper) {
    downloadedWhisperModels = whisper.downloadedModels || [];
    const cliOk = Boolean(whisper.cliInstalled);
    whisperCliStatus.textContent = cliOk ? '✓ Installed' : 'Not installed';
    whisperCliStatus.className = cliOk ? 'tool-ok' : 'muted';
    whisperCliInstallBtn.classList.toggle('hidden', cliOk);
    whisperCliRemoveBtn.classList.toggle('hidden', !cliOk);
    const yamnetOk = Boolean(whisper.yamnetInstalled);
    if (yamnetModelStatus) {
      yamnetModelStatus.textContent = yamnetOk
        ? '✓ yamnet.onnx (15.4 MB · Ready)'
        : 'yamnet.onnx · Auto-download (15.4 MB)';
      yamnetModelStatus.className = yamnetOk ? 'tool-ok' : 'muted';
    }
    yamnetDlBtn?.classList.toggle('hidden', yamnetOk);
    yamnetRmBtn?.classList.toggle('hidden', !yamnetOk);
    const wespeakerOk = Boolean(whisper.wespeakerInstalled);
    if (wespeakerModelStatus) {
      wespeakerModelStatus.textContent = wespeakerOk
        ? '✓ wespeaker_voxceleb.onnx (26.5 MB · Ready)'
        : 'wespeaker_voxceleb.onnx · Optional (26.5 MB)';
      wespeakerModelStatus.className = wespeakerOk ? 'tool-ok' : 'muted';
    }
    wespeakerDlBtn?.classList.toggle('hidden', wespeakerOk);
    wespeakerRmBtn?.classList.toggle('hidden', !wespeakerOk);
  }
  const m = whisperModelSelect.value || 'small';
  const modelOk = downloadedWhisperModels.includes(m);
  whisperModelStatus.textContent = modelOk
    ? `✓ ggml-${m}.bin (${WHISPER_SIZES[m] || ''})`
    : `ggml-${m}.bin · Not downloaded`;
  whisperModelStatus.className = modelOk ? 'tool-ok' : 'muted';
  whisperModelDlBtn.classList.toggle('hidden', modelOk);
  whisperModelRmBtn.classList.toggle('hidden', !modelOk);
}

function escapeHtml(str) {
  return String(str)
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;');
}

function formatStorageBytes(bytes) {
  const n = Math.max(0, Number(bytes) || 0);
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
  return `${(n / (1024 * 1024)).toFixed(2)} MB`;
}

function compactSubtitlesDir(dir) {
  const raw = String(dir || '').trim();
  if (!raw) return 'subtitles';
  const norm = raw.replaceAll('\\', '/');
  const idx = norm.indexOf('Application Support/');
  if (idx >= 0) {
    const parts = norm.slice(idx).split('/').filter(Boolean);
    if (parts.length >= 3) return `${parts[0]}/.../${parts[parts.length - 1]}`;
  }
  const tail = norm.split('/').filter(Boolean).slice(-2);
  return tail.length ? tail.join('/') : raw;
}

function formatBannerBackupTime(raw) {
  const str = String(raw || '').trim();
  if (!str) return '';
  const d = new Date(str);
  if (!Number.isNaN(d.getTime())) {
    const dd = String(d.getDate()).padStart(2, '0');
    const mm = String(d.getMonth() + 1).padStart(2, '0');
    const hh = String(d.getHours()).padStart(2, '0');
    const mi = String(d.getMinutes()).padStart(2, '0');
    return `${dd}/${mm} ${hh}:${mi}`;
  }
  return str;
}

window.showSaveResultBanner = (fileName, title, result) => {
  const banner = document.getElementById('saveResultBanner');
  if (!banner) return;
  const subs = typeof latestTranslations !== 'undefined' && Array.isArray(latestTranslations) ? latestTranslations : [];
  const subInfo = subs.find((item) => item.fileName === fileName);
  const exportAllowed = () => typeof SubtitleStatus === 'undefined' || SubtitleStatus.canExport((latestTranslations || []).find((item) => item.fileName === fileName));
  const maxBackups = typeof latestMaxSubtitleBackups !== 'undefined' ? latestMaxSubtitleBackups : 3;
  const cacheSizeText = subInfo?.sizeBytes ? ` (${formatStorageBytes(subInfo.sizeBytes)})` : '';
  const backupName = result.backupFileName || (result.backupPath ? String(result.backupPath).split(/[\\/]/).pop() : '') || `${fileName}.bak`;
  const backupMetaParts = [];
  if (Number.isFinite(Number(result.backupSizeBytes)) && Number(result.backupSizeBytes) > 0) {
    backupMetaParts.push(formatStorageBytes(result.backupSizeBytes));
  }
  if (Number(result.backupCount) > 0) {
    backupMetaParts.push(`${Number(result.backupCount)}/${maxBackups}`);
  }
  if (result.backupDeduped) {
    backupMetaParts.push('trùng hash');
  }
  const backupDetailText = backupMetaParts.length ? `${backupName} (${backupMetaParts.join(' · ')})` : backupName;
  const copyTarget = result.backupPath || result.backupFileName || `subtitles/${fileName}`;
  let lastExportPath = '';
  let pendingUndoBackup = null;

  banner.className = 'save-banner';
  banner.innerHTML = `
    <div class="save-banner-top">
      <div class="save-banner-summary">
        <span class="save-check-dot" aria-hidden="true">✓</span>
        <div class="save-banner-text">
          <span class="save-banner-headline">Đã lưu ${Number(result.cueCount).toLocaleString('vi-VN')} cue · ${Number(result.changedCount)} thay đổi</span>
          <span class="save-banner-video" title="${escapeHtml(title)}">${escapeHtml(title)}</span>
        </div>
      </div>
      <button type="button" class="save-banner-dismiss" data-save-close title="Đóng thông báo" aria-label="Đóng thông báo">✕</button>
    </div>
    <div class="save-banner-actions">
      <div class="save-banner-action-group">
        <button type="button" class="sub-btn sub-btn-primary" data-save-export ${exportAllowed() ? '' : 'disabled aria-disabled="true" title="Chờ dịch xong"'}>↓ Xuất .srt</button>
        ${exportAllowed() ? '' : '<span>Chưa thể xuất: phụ đề chưa dịch xong. Chọn Dịch lại trong thư viện.</span>'}
        <button type="button" class="sub-btn" data-save-history>Lịch sử sửa</button>
        <button type="button" class="sub-btn" data-save-undo>↶ Hoàn tác</button>
      </div>
      <button type="button" class="btn-ghost" data-save-details aria-expanded="false">Chi tiết ▾</button>
    </div>
    <div class="bak-confirm-bar is-restore hidden" data-save-undo-bar>
      <span class="bak-confirm-text" data-save-undo-text></span>
      <div class="bak-confirm-actions">
        <button type="button" class="sub-btn" data-save-undo-cancel>Huỷ</button>
        <button type="button" class="sub-btn sub-btn-primary" data-save-undo-exec>Khôi phục</button>
      </div>
    </div>
    <div class="save-export-msg hidden" data-save-export-msg>
      <span class="save-export-msg-text" data-save-export-text></span>
      <button type="button" class="btn-ghost" data-save-reveal-export>Mở file</button>
    </div>
    <div class="save-detail-tray hidden">
      <div class="save-detail-row">
        <span class="save-detail-label">File cache</span>
        <span class="save-detail-val" title="${escapeHtml(fileName)}">subtitles/${escapeHtml(fileName)}${escapeHtml(cacheSizeText)}</span>
      </div>
      <div class="save-detail-row">
        <span class="save-detail-label">Bản sao lưu</span>
        <span class="save-detail-val" title="${escapeHtml(result.backupPath || backupName)}">${escapeHtml(backupDetailText)}</span>
      </div>
      <div class="save-detail-foot">
        <span class="save-detail-note">Chưa tự xuất .srt ra Downloads · Xuất thủ công khi cần</span>
        <div class="save-detail-foot-actions">
          <button type="button" class="btn-ghost" data-save-copy>Sao chép đường dẫn</button>
          <button type="button" class="btn-ghost" data-save-open-folder>📁 Mở thư mục</button>
        </div>
      </div>
    </div>
  `;

  banner.onclick = async (event) => {
    const button = event.target.closest('button');
    if (!button) return;
    try {
      if (button.hasAttribute('data-save-close')) {
        banner.classList.add('hidden');
      } else if (button.hasAttribute('data-save-details')) {
        const details = banner.querySelector('.save-detail-tray');
        const isHidden = details.classList.toggle('hidden');
        button.setAttribute('aria-expanded', String(!isHidden));
        button.textContent = isHidden ? 'Chi tiết ▾' : 'Chi tiết ▴';
      } else if (button.hasAttribute('data-save-copy')) {
        await navigator.clipboard.writeText(copyTarget);
        button.textContent = '✓ Đã sao chép';
        setTimeout(() => { if (button.isConnected) button.textContent = 'Sao chép đường dẫn'; }, 1800);
      } else if (button.hasAttribute('data-save-open-folder')) {
        await invoke('open_subtitles_folder');
      } else if (button.hasAttribute('data-save-export')) {
        if (!exportAllowed()) { showToast('Chưa thể xuất: phụ đề chưa dịch xong. Chọn Dịch lại trong thư viện.'); return; }
        const path = await invoke('export_subtitle_srt', { fileName, mode: 'bilingual' });
        lastExportPath = path;
        const msgWrap = banner.querySelector('[data-save-export-msg]');
        const msgText = banner.querySelector('[data-save-export-text]');
        if (msgText) msgText.textContent = `Đã xuất .srt → ${path}`;
        msgWrap?.classList.remove('hidden');
      } else if (button.hasAttribute('data-save-reveal-export')) {
        if (lastExportPath) await invoke('reveal_in_finder', { path: lastExportPath });
      } else if (button.hasAttribute('data-save-history')) {
        if (typeof detailCtrl !== 'undefined') detailCtrl?.close({ restoreFocus: false });
        await window.openOcrReview(fileName, { initialState: 'history' });
      } else if (button.hasAttribute('data-save-undo')) {
        const backups = await invoke('list_subtitle_backups', { fileName });
        if (!backups.length) throw new Error('Không có bản sao lưu');
        pendingUndoBackup = backups[0];
        const undoBar = banner.querySelector('[data-save-undo-bar]');
        const undoText = banner.querySelector('[data-save-undo-text]');
        const when = formatBannerBackupTime(pendingUndoBackup.createdAt);
        const cueInfo = pendingUndoBackup.cueCount ? ` · ${Number(pendingUndoBackup.cueCount).toLocaleString('vi-VN')} cue` : '';
        if (undoText) {
          undoText.innerHTML = `Khôi phục bản .bak mới nhất (<strong>${escapeHtml(when)}${escapeHtml(cueInfo)}</strong>)? Bản hiện tại sẽ được sao lưu trước.`;
        }
        undoBar?.classList.remove('hidden');
      } else if (button.hasAttribute('data-save-undo-cancel')) {
        pendingUndoBackup = null;
        banner.querySelector('[data-save-undo-bar]')?.classList.add('hidden');
      } else if (button.hasAttribute('data-save-undo-exec')) {
        if (!pendingUndoBackup) return;
        await invoke('restore_subtitle_backup', { fileName, backupName: pendingUndoBackup.fileName });
        pendingUndoBackup = null;
        banner.classList.add('hidden');
        await loadState();
        showToast('Đã khôi phục bản sao lưu');
      }
    } catch (error) { showToast(`Không thực hiện được: ${error}`); }
  };
};

async function confirmDeleteSubtitle(fileName) {
  try {
    const backups = await invoke('list_subtitle_backups', { fileName });
    const bytes = backups.reduce((sum, backup) => sum + (Number(backup.sizeBytes) || 0), 0);
    const subs = typeof latestTranslations !== 'undefined' && Array.isArray(latestTranslations) ? latestTranslations : [];
    const subInfo = subs.find((item) => item.fileName === fileName);
    const videoTitle = subInfo?.title || fileName;
    const sizeText = formatStorageBytes(bytes);
    const countPill = backups.length
      ? `<span class="bak-count-pill">${backups.length} bản .bak · ${escapeHtml(sizeText)}</span>`
      : '';
    const infoHtml = backups.length
      ? `<div class="subtitle-delete-info">Video này đang có <strong>${backups.length} bản sao lưu</strong> (<strong>${escapeHtml(sizeText)}</strong>). Bạn có thể giữ lại các bản <code>.bak</code> để khôi phục sau hoặc xoá sạch cùng file phụ đề.</div>`
      : '<div class="subtitle-delete-info">File phụ đề cache sẽ bị xoá khỏi thư viện cục bộ (không có bản sao lưu <code>.bak</code> đi kèm).</div>';
    const actionsHtml = backups.length
      ? `<button type="button" class="sub-btn sub-btn-danger" data-all>🗑 Xoá sub và cả ${backups.length} bản sao lưu (${escapeHtml(sizeText)})</button><button type="button" class="sub-btn" data-keep>Xoá sub, giữ ${backups.length} bản sao lưu</button><button type="button" class="btn-ghost" data-cancel>Huỷ</button>`
      : '<button type="button" class="sub-btn sub-btn-danger" data-keep>🗑 Xoá phụ đề</button><button type="button" class="btn-ghost" data-cancel>Huỷ</button>';
    const dialog = document.createElement('dialog');
    dialog.className = 'subtitle-delete-dialog';
    dialog.innerHTML = `
      <div class="subtitle-delete-head">
        <div class="subtitle-delete-title-wrap">
          <h2 class="subtitle-delete-title">Xoá phụ đề?</h2>
          ${countPill}
        </div>
        <button type="button" class="subtitle-delete-close" data-cancel aria-label="Đóng">✕</button>
      </div>
      <div class="subtitle-delete-body">
        <p class="subtitle-delete-video" title="${escapeHtml(videoTitle)}">${escapeHtml(videoTitle)}</p>
        <div class="subtitle-delete-file">subtitles/${escapeHtml(fileName)}</div>
        ${infoHtml}
      </div>
      <div class="subtitle-delete-actions">${actionsHtml}</div>
    `;
    document.body.appendChild(dialog);
    dialog.addEventListener('click', (event) => {
      if (event.target === dialog) {
        dialog.close('cancel');
        return;
      }
      const button = event.target.closest('button');
      if (!button) return;
      dialog.close(button.hasAttribute('data-keep') ? 'keep' : button.hasAttribute('data-all') ? 'all' : 'cancel');
    });
    const choice = await new Promise((resolve) => {
      dialog.addEventListener('close', () => resolve(dialog.returnValue), { once: true });
      dialog.showModal();
      dialog.querySelector('[data-cancel]')?.focus();
    });
    dialog.remove();
    if (choice !== 'keep' && choice !== 'all') return;
    await invoke('delete_subtitle_cache', { fileName, deleteBackups: choice === 'all' });
    await loadState();
    if (typeof refreshBackupStats === 'function') await refreshBackupStats();
    showToast('Đã xoá phụ đề');
  } catch (error) { showToast(`Không xoá được phụ đề: ${error}`); }
}

function joinRemote(base, sub) {
  const clean = String(base || '').replace(/\/+$/, '');
  if (!sub) return clean;
  return clean.endsWith(':') ? `${clean}${sub}` : `${clean}/${sub}`;
}

function parentRemote(remotePath) {
  const colonIdx = remotePath.indexOf(':');
  if (colonIdx === -1) return remotePath;
  const prefix = remotePath.slice(0, colonIdx + 1);
  const rest = remotePath.slice(colonIdx + 1).replace(/\/+$/, '');
  if (!rest) return prefix;
  const parts = rest.split('/');
  parts.pop();
  return parts.length ? `${prefix}${parts.join('/')}` : prefix;
}

let currentAiProvider = 'gemini';
let aiProfiles = {
  gemini: { baseUrl: '', apiKey: '', model: 'gemini-3.8-flash' },
  openai: { baseUrl: 'https://api.openai.com/v1', apiKey: '', model: 'gpt-4o-mini' },
  ollama: { baseUrl: 'http://localhost:11434/v1', apiKey: '', model: 'qwen2.5:14b' },
};
const aiModelLists = { gemini: [], openai: [], ollama: [] };

function switchTab(tab) {
  const prevTab = currentMainTab;
  currentMainTab = tab;
  // Leaving the player ends a Telegram video, so Theater never inherits it.
  const onTelegramVideo = typeof theaterCtrl !== 'undefined' && Boolean(theaterCtrl?.getCurrentItem()?.streamUrl);
  if (onTelegramVideo && tab !== 'player') {
    theaterCtrl.closeExternal();
    invoke('telegram_close').catch(() => {});
  }
  const dockPlayer = prevTab === 'player' && tab !== 'player' && typeof theaterCtrl !== 'undefined' && theaterCtrl && theaterCtrl.getCurrentItem() && !viewPlayer.querySelector('#tpVideo')?.paused;
  const expanding = tab === 'player' && Boolean(viewPlayer?.classList.contains('tp-mini'));
  const ctrl = typeof theaterCtrl !== 'undefined' ? theaterCtrl : null;
  const apply = () => {
    if (tab === 'player') viewPlayer?.classList.remove('tp-mini');
    else if (dockPlayer) viewPlayer.classList.add('tp-mini');
    const viewMap = {
      telegram: document.getElementById('viewTelegram'),
      gallery: viewGallery,
      series: viewSeries,
      player: viewPlayer,
      import: viewImport,
      activity: viewActivity,
      settings: viewSettings,
      ai: viewAi,
    };
    Object.entries(viewMap).forEach(([k, el]) => {
      if (!el) return;
      const isTarget = k === tab;
      el.classList.toggle('hidden', !isTarget && !(k === 'player' && el.classList.contains('tp-mini')));
      if (isTarget) {
        el.classList.remove('view-enter');
        void el.offsetWidth;
        el.classList.add('view-enter');
      }
    });

    document.querySelectorAll('.sidebar .nav-btn[data-nav-tab]').forEach((btn) => {
      btn.classList.toggle('active', btn.getAttribute('data-nav-tab') === tab);
    });
  };
  if ((dockPlayer || expanding) && ctrl?.animateLayout) {
    ctrl.animateLayout(() => {
      apply();
      document.body.classList.toggle('tp-cinema-active', tab === 'player' && Boolean(ctrl.isTheaterMode?.()));
    }, 260);
  } else {
    ctrl?.cancelMotion?.();
    apply();
  }

  if (tab === 'settings') refreshBackupStats();
  if (tab === 'gallery' && typeof renderMediaWorkspaces === 'function') renderMediaWorkspaces();
  if (tab === 'series' && typeof renderMediaWorkspaces === 'function') renderMediaWorkspaces();
  if (tab === 'player' && typeof theaterCtrl !== 'undefined' && theaterCtrl && typeof getMergedGalleryItems === 'function') {
    theaterCtrl.ensureDefaultVideo(getMergedGalleryItems(), findSeriesForVideo);
  }
  if (tab === 'import' && localImportCtrl) localImportCtrl.render();
  if (tab === 'telegram') telegramCtrl?.open();
  if (typeof document !== 'undefined' && document.body) {
    document.body.classList.toggle(
      'tp-cinema-active',
      tab === 'player' && typeof theaterCtrl !== 'undefined' && Boolean(theaterCtrl?.isTheaterMode?.()),
    );
  }
}

let pendingBackupSettingsAction = null;

function setBackupSettingsMessage(text, isError = false) {
  const message = document.getElementById('backupSettingsMessage');
  if (!message) return;
  if (!text) {
    message.textContent = '';
    message.classList.add('hidden');
    return;
  }
  message.textContent = text;
  message.classList.remove('hidden');
  message.style.borderColor = isError ? 'var(--sub-rose-bd)' : 'var(--sub-blue-bd)';
  message.style.background = isError ? 'var(--sub-rose-bg)' : 'var(--sub-blue-bg)';
  message.style.color = isError ? 'var(--sub-rose-tx)' : 'var(--sub-blue-tx)';
}

function syncBackupLimitSegment(cap) {
  const seg = document.getElementById('backupLimitSeg');
  if (!seg) return;
  const activeCap = String(cap || 3);
  seg.querySelectorAll('button[data-backup-cap]').forEach((btn) => {
    const isActive = btn.getAttribute('data-backup-cap') === activeCap;
    btn.classList.toggle('active', isActive);
    btn.setAttribute('aria-pressed', String(isActive));
  });
}

async function refreshBackupStats() {
  const subVal = document.getElementById('metricSubtitleVal');
  const bakVal = document.getElementById('metricBackupVal');
  const dupVal = document.getElementById('metricDupVal');
  const dupBox = document.getElementById('metricDupBox');
  const dedupBtn = document.getElementById('backupDedupBtn');
  const dirEl = document.getElementById('backupStorageDir');
  const ageSelect = document.getElementById('backupAgeSelect');
  const subDir = typeof latestSubtitlesDir !== 'undefined' ? latestSubtitlesDir : '';
  if (dirEl && subDir) {
    dirEl.textContent = compactSubtitlesDir(subDir);
    dirEl.title = subDir;
  }
  if (!subVal && !bakVal) return;
  try {
    const stats = await invoke('get_backup_storage_stats');
    const subCount = Number(stats.subtitleCount) || 0;
    const subBytes = Number(stats.subtitleBytes) || 0;
    const bakCount = Number(stats.backupCount) || 0;
    const bakBytes = Number(stats.backupBytes) || 0;
    const dupCount = Number(stats.duplicateCount) || 0;
    const dupBytes = Number(stats.duplicateBytes) || 0;
    if (subVal) subVal.textContent = `${subCount} tệp · ${formatStorageBytes(subBytes)}`;
    if (bakVal) bakVal.textContent = `${bakCount} tệp · ${formatStorageBytes(bakBytes)}`;
    if (dupVal) dupVal.textContent = `${dupCount} tệp · ${formatStorageBytes(dupBytes)}`;
    dupBox?.classList.toggle('warn', dupCount > 0);
    if (dedupBtn) {
      dedupBtn.disabled = dupCount === 0;
      dedupBtn.textContent = dupCount > 0
        ? `Gộp & xoá ${dupCount} bản trùng (${formatStorageBytes(dupBytes)})`
        : '✓ Không còn bản trùng';
    }
    const allOpt = ageSelect?.querySelector?.('option[value="all"]');
    if (allOpt) {
      allOpt.textContent = bakCount > 0 ? `Toàn bộ .bak (${formatStorageBytes(bakBytes)})` : 'Toàn bộ .bak';
    }
    const cleanBtn = document.getElementById('backupCleanupBtn');
    if (cleanBtn) cleanBtn.disabled = bakCount === 0;
  } catch (error) {
    setBackupSettingsMessage(`Không tải được thống kê: ${error}`, true);
  }
}

document.getElementById('backupOpenFolderBtn')?.addEventListener('click', async () => {
  try {
    await invoke('open_subtitles_folder');
  } catch (error) {
    setBackupSettingsMessage(`Không mở được thư mục: ${error}`, true);
  }
});

document.getElementById('backupLimitSeg')?.addEventListener('click', async (event) => {
  const btn = event.target.closest('button[data-backup-cap]');
  if (!btn) return;
  const cap = Number(btn.getAttribute('data-backup-cap'));
  syncBackupLimitSegment(cap);
  try {
    await invoke('save_app_config', { patch: { maxSubtitleBackups: cap } });
    if (typeof latestMaxSubtitleBackups !== 'undefined') latestMaxSubtitleBackups = cap;
    setBackupSettingsMessage(`Đã lưu giới hạn ${cap} bản .bak tối đa mỗi video.`);
  } catch (error) {
    setBackupSettingsMessage(`Không lưu được cấu hình: ${error}`, true);
    await loadState();
  }
});

document.getElementById('backupDedupBtn')?.addEventListener('click', () => {
  const bar = document.getElementById('backupSettingsConfirmBar');
  const text = document.getElementById('backupSettingsConfirmText');
  const execBtn = document.getElementById('backupSettingsExecBtn');
  const dupVal = document.getElementById('metricDupVal')?.textContent || '';
  pendingBackupSettingsAction = { kind: 'dedup' };
  if (text) {
    text.innerHTML = `Gộp &amp; xoá các bản <strong>.bak trùng SHA-256</strong> (${escapeHtml(dupVal)})? Chỉ giữ bản mới nhất cho mỗi hash, file phụ đề chính không bị ảnh hưởng.`;
  }
  if (execBtn) execBtn.textContent = 'Gộp & xoá trùng';
  bar?.classList.remove('hidden');
});

document.getElementById('backupCleanupBtn')?.addEventListener('click', () => {
  const ageSelect = document.getElementById('backupAgeSelect');
  const val = ageSelect?.value || '14';
  const label = ageSelect?.options?.[ageSelect.selectedIndex]?.text || `Cũ hơn ${val} ngày`;
  const bar = document.getElementById('backupSettingsConfirmBar');
  const text = document.getElementById('backupSettingsConfirmText');
  const execBtn = document.getElementById('backupSettingsExecBtn');
  pendingBackupSettingsAction = { kind: val === 'all' ? 'clearAll' : 'age', days: Number(val) };
  if (text) {
    text.innerHTML = `Xoá các bản sao lưu <strong>${escapeHtml(label)}</strong>? File phụ đề <code>.json</code> đang dùng được giữ nguyên.`;
  }
  if (execBtn) execBtn.textContent = 'Xác nhận xoá';
  bar?.classList.remove('hidden');
});

document.getElementById('backupSettingsCancelBtn')?.addEventListener('click', () => {
  pendingBackupSettingsAction = null;
  document.getElementById('backupSettingsConfirmBar')?.classList.add('hidden');
});

document.getElementById('backupSettingsExecBtn')?.addEventListener('click', async () => {
  const action = pendingBackupSettingsAction;
  const bar = document.getElementById('backupSettingsConfirmBar');
  if (!action) return;
  pendingBackupSettingsAction = null;
  bar?.classList.add('hidden');
  try {
    let result;
    if (action.kind === 'dedup') {
      result = await invoke('dedup_subtitle_backups', { fileName: null });
    } else if (action.kind === 'clearAll') {
      result = await invoke('clear_all_backups');
    } else {
      result = await invoke('cleanup_old_backups', { olderThanDays: action.days });
    }
    setBackupSettingsMessage(`Đã xoá ${Number(result.deleted) || 0} bản .bak, giải phóng ${formatStorageBytes(result.freedBytes)}.`);
    await refreshBackupStats();
    await loadState();
  } catch (error) {
    setBackupSettingsMessage(`Không dọn được: ${error}`, true);
  }
});

function renderProviderModelsDropdown(provider) {
  const list = aiModelLists[provider] || [];
  const current = aiModelInput.value.trim();
  if (!list.length) {
    aiModelSelect.classList.add('hidden');
    aiModelSelect.innerHTML = '';
    return;
  }
  aiModelSelect.innerHTML =
    `<option value="">-- Select from ${list.length} models --</option>` +
    list
      .map((m) => `<option value="${escapeHtml(m)}"${m === current ? ' selected' : ''}>${escapeHtml(m)}</option>`)
      .join('');
  aiModelSelect.classList.remove('hidden');
}

function saveCurrentProviderInputs() {
  const prev = aiProfiles[currentAiProvider] || {};
  const typedKey = aiApiKeyInput.value.trim();
  aiProfiles[currentAiProvider] = {
    baseUrl: aiBaseUrlInput.value.trim(),
    apiKey: typedKey,
    model: aiModelInput.value.trim(),
    hasKey: typedKey ? true : Boolean(prev.hasKey),
  };
}

function renderProviderFields(provider) {
  currentAiProvider = provider || 'gemini';
  const prof = aiProfiles[currentAiProvider] || { baseUrl: '', apiKey: '', model: '', hasKey: false };
  provBtns.forEach((b) => b.classList.toggle('active', b.dataset.prov === currentAiProvider));
  aiBaseUrlWrap.classList.toggle('hidden', currentAiProvider === 'gemini');
  aiApiKeyWrap.classList.toggle('hidden', currentAiProvider === 'ollama');
  geminiThinkingWrap?.classList.toggle('hidden', currentAiProvider !== 'gemini');
  aiBaseUrlInput.value = prof.baseUrl || '';
  // Never render a stored key — show only that one exists.
  aiApiKeyInput.value = '';
  aiApiKeyInput.placeholder = prof.hasKey ? SAVED_KEY_PLACEHOLDER : 'Paste API key...';
  aiModelInput.value = prof.model || '';
  renderProviderModelsDropdown(currentAiProvider);
  aiTestMsg.classList.add('hidden');
}

function renderSecretsBackend(backend) {
  if (!secretsBackendWarn) return;
  if (backend === 'vault') {
    secretsBackendWarn.textContent = '⚠ Key lưu trong vault máy (không có OS keychain trên máy này).';
    secretsBackendWarn.classList.remove('hidden');
  } else if (backend === 'session') {
    secretsBackendWarn.textContent = '⚠ Key đang lưu tạm trong RAM — sẽ mất khi tắt app, vui lòng nhập lại key.';
    secretsBackendWarn.classList.remove('hidden');
  } else {
    secretsBackendWarn.classList.add('hidden');
  }
}

function updatePathPreview() {
  const base = (remoteInput.value || 'gdrive:YouTube Saved').trim().replace(/\/+$/, '');
  pathPreview.textContent = groupByChannelInput.checked
    ? `Ví dụ: ${joinRemote(base, 'Tên kênh')}/video.mp4`
    : `Ví dụ: ${base}/video.mp4`;
}

function renderTools(tools = {}) {
  const items = [
    ['yt-dlp', tools.ytDlp],
    ['ffmpeg', tools.ffmpeg],
    ['rclone', tools.rclone],
    ['Deno', tools.deno],
  ];
  const missingCount = items.filter(([, ok]) => !ok).length;
  const allOk = missingCount === 0;
  sysBtn.textContent = allOk ? '✓ Công cụ sẵn sàng ▾' : `⚠ Thiếu công cụ (${missingCount}) ▾`;
  sysBtn.classList.toggle('ok', allOk);
  sysBtn.classList.toggle('warn', !allOk);
  installToolsBtn.classList.toggle('hidden', allOk);
  if (!allOk) {
    sysDrawer.classList.remove('hidden');
  }

  toolsRow.innerHTML = items
    .map(
      ([name, ok]) =>
        `<span class="${ok ? 'tool-ok' : 'tool-missing'}">${ok ? '✓' : '✗'} ${name}</span>`,
    )
    .join('');
}

function renderSyncBanner() {
  if (!syncBannerSlot) return;
  if (syncProgressState) {
    const done = Number(syncProgressState.done) || 0;
    const total = Number(syncProgressState.total) || 2;
    const stepText = CloudLibrary.syncStepText(done, total);
    syncBannerSlot.className = 'sync-banner syncing';
    syncBannerSlot.innerHTML = `
      <span>⟳ ${escapeHtml(stepText)}</span>
      <button class="btn-ghost btn-xs" type="button" data-sync-cancel>Huỷ</button>
    `;
    return;
  }
  if (syncErrorInfo) {
    const cls = syncErrorInfo.kind === 'rclone' ? 'sync-banner warn' : 'sync-banner error';
    const btnCls = syncErrorInfo.kind === 'auth' ? 'btn-primary btn-xs' : 'btn-ghost btn-xs';
    syncBannerSlot.className = cls;
    syncBannerSlot.innerHTML = `
      <span>${escapeHtml(syncErrorInfo.message)}</span>
      <button class="${btnCls}" type="button" data-sync-action="${escapeHtml(syncErrorInfo.actionType)}">${escapeHtml(syncErrorInfo.actionLabel)}</button>
    `;
    return;
  }
  if (syncDiffText) {
    syncBannerSlot.className = 'sync-banner diff';
    syncBannerSlot.innerHTML = `
      <span>✓ Đồng bộ xong · <strong>${escapeHtml(syncDiffText)}</strong></span>
      <button class="sync-banner-dismiss" type="button" data-sync-dismiss-diff>Ẩn</button>
    `;
    return;
  }
  syncBannerSlot.className = 'hidden';
  syncBannerSlot.innerHTML = '';
}

function updateToolbarControls(jobs = [], translations = [], hasVisibleItems = false) {
  const driveLibraryCount = latestLibraryItems.filter((i) => i && i.remotePath).length;
  const libCount = driveLibraryCount > 0 ? driveLibraryCount : latestSavedCount;
  const counts = TranslateQueue.filterCounts(jobs, translations, libCount);
  document.querySelectorAll('[data-count-for]').forEach((el) => {
    const key = el.getAttribute('data-count-for');
    if (key && Object.prototype.hasOwnProperty.call(counts, key)) {
      el.textContent = String(counts[key]);
    }
  });
  if (toolbarSortLabel) {
    toolbarSortLabel.textContent = `⇅ ${TranslateQueue.sortLabel(activitySort)} ▾`;
  }
  if (toolbarSortMenu && toolbarSortMenu._lastSort !== activitySort) {
    toolbarSortMenu._lastSort = activitySort;
    toolbarSortMenu.innerHTML = TranslateQueue.SORTS.map((option) => {
      const selected = option.id === activitySort;
      return `<button class="sort-option${selected ? ' selected' : ''}" type="button" role="menuitemradio" aria-checked="${selected}" data-sort="${option.id}"><span>${escapeHtml(option.label)}</span><svg viewBox="0 0 16 16" width="13" height="13" fill="none" stroke="currentColor" stroke-width="2"><path d="m3.5 8.5 3 3 6-7"/></svg></button>`;
    }).join('');
  }
  if (toolbarSortWrap) {
    toolbarSortWrap.classList.toggle('hidden', !hasVisibleItems);
  }
}

function renderEmptyCardHtml(filter) {
  if (filter === 'library') {
    return `
      <div class="empty-card">
        <p class="empty-title">Chưa có video nào trên Drive</p>
        <p class="empty-desc">Lưu video từ YouTube hoặc bấm <strong>↻ Đồng bộ</strong> nếu bạn đã có video trong thư mục Drive.</p>
        <div class="empty-actions">
          <button class="btn-ghost btn-xs" type="button" data-empty-sync ${latestHasRemote ? '' : 'disabled'}>↻ Đồng bộ ngay</button>
        </div>
      </div>
    `;
  }
  if (filter === 'cloud') {
    return `
      <div class="empty-card">
        <p class="empty-title">Chưa có tác vụ Cloud nào</p>
        <p class="empty-desc">Dán link YouTube ở trên để lưu về Drive, hoặc bấm <strong>Lưu Cloud</strong> trên YouTube.</p>
        <div class="empty-actions">
          <button class="btn-ghost btn-xs" type="button" data-empty-sync ${latestHasRemote ? '' : 'disabled'}>↻ Đồng bộ Drive</button>
        </div>
      </div>
    `;
  }
  if (filter === 'translate') {
    return `
      <div class="empty-card">
        <p class="empty-title">Chưa có tác vụ dịch hoặc phụ đề nào</p>
        <p class="empty-desc">Bấm nút phụ đề trên YouTube để dịch hoặc khôi phục sub đã sao lưu từ Google Drive.</p>
        <div class="empty-actions">
          <button class="btn-ghost-subtle" type="button" data-empty-restore ${latestHasRemote ? '' : 'disabled'}>↓ Khôi phục sub từ backup</button>
        </div>
      </div>
    `;
  }
  return `
    <div class="empty-card">
      <div class="empty-icon" aria-hidden="true">
        <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8">
          <path d="M12 16V4m0 12-4-4m4 4 4-4M4 20h16" stroke-linecap="round" stroke-linejoin="round"/>
        </svg>
      </div>
      <p class="empty-title">Chưa có hoạt động nào</p>
      <p class="empty-desc">
        Dán link YouTube ở trên để lưu về Drive, hoặc bấm <strong>Lưu Cloud</strong> trên YouTube. Nếu đã có dữ liệu trên Drive, hãy đồng bộ hoặc khôi phục sub.
      </p>
      <div class="empty-actions">
        <button class="btn-ghost btn-xs" type="button" data-empty-sync ${latestHasRemote ? '' : 'disabled'}>↻ Đồng bộ Drive</button>
        <button class="btn-ghost-subtle" type="button" data-empty-restore ${latestHasRemote ? '' : 'disabled'}>↓ Khôi phục sub từ backup</button>
      </div>
    </div>
  `;
}

function renderCloudJobCardHtml(job, openDropdownKind = null, openDropdownFile = null) {
  const sanitizeSubtitleReason = (reason) => {
    const text = String(reason || '').trim();
    if (!text || !text.includes('{')) return text;
    const msgMatch = text.match(/"message"\s*:\s*"([^"]+)"/);
    const extracted = msgMatch ? msgMatch[1].trim() : '';
    return text
      .replace(/\s*:?\s*\{[\s\S]*?(?=\)\s*(?:·|$)|$)/, extracted ? `: ${extracted}` : '')
      .replace(/\s+\)/g, ')')
      .trim();
  };
  const info = TranslateQueue.cloudPhaseInfo(job);
  const pct = monotonicCloudPct(job, info);
  const isRunning = job.status === 'downloading' || job.status === 'uploading';
  const isQueued = job.status === 'queued';
  const isDone = job.status === 'done';
  const isError = job.status === 'error';
  const isCancelled = job.status === 'cancelled';
  const isMoreOpen = openDropdownKind === 'cloud-more' && openDropdownFile === job.id;
  const title = job.title || job.url || 'Video Cloud';
  const relTime = TranslateQueue.relativeTime(job.updatedAt || job.createdAt);

  if (isDone) {
    const doneMeta = job.sizeText ? ` · ${escapeHtml(job.sizeText)}` : '';
    const decision = job.subtitleDecision || '';
    const reasonText = sanitizeSubtitleReason(job.subtitleReason);
    const isSkippedSameLang = decision === 'skipped_same_lang';
    const isEmbedFailed = decision === 'embed_failed' || decision === 'failed_fallback';

    let decisionPillHtml = '';
    let decisionRowHtml = '';

    if (isSkippedSameLang) {
      const langSuffix = job.detectedAudioLang ? ` · ${formatAudioLangLabel(job.detectedAudioLang)}` : '';
      const displayReason =
        reasonText || 'Audio trùng ngôn ngữ đích, không phát hiện hardsub ngoại ngữ · Tiết kiệm AI';
      decisionPillHtml = `<span class="cloud-pill cloud-pill-skip">⏭ Bỏ qua sub${escapeHtml(langSuffix)}</span>`;
      decisionRowHtml = `
        <div class="cloud-sub-decision">
          <span class="cloud-sub-reason">${escapeHtml(displayReason)}</span>
          <button type="button" class="btn-ghost-xs" data-override-sub="${escapeHtml(job.id)}">↻ Gắn sub anyway</button>
        </div>
      `;
    } else if (isEmbedFailed) {
      const displayReason =
        reasonText || 'Chưa gắn được phụ đề — đã lưu bản MP4 gốc lên Cloud';
      decisionPillHtml = '<span class="cloud-pill cloud-pill-err-sub">⚠ Lỗi gắn sub · MP4 gốc</span>';
      decisionRowHtml = `
        <div class="cloud-sub-decision">
          <span class="cloud-sub-reason">${escapeHtml(displayReason)}</span>
          <button type="button" class="btn-ghost-xs" data-override-sub="${escapeHtml(job.id)}">↻ Thử gắn lại sub</button>
        </div>
      `;
    }

    const sourceInfo = typeof SubtitleSource !== 'undefined' ? SubtitleSource.inferJobSource(job) : null;
    const sourcePillHtml = sourceInfo
      ? SubtitleSource.renderSourcePill({ source: sourceInfo.source, ocrEngine: sourceInfo.ocrEngine, inline: true })
      : '';

    return `
      <div class="job-item cloud-card cloud-done">
        <div class="cloud-done-row">
          <div class="cloud-head-main">
            <span class="cloud-pill cloud-pill-done">✓ Hoàn tất</span>
            <span class="job-title-text" title="${escapeHtml(title)}">${escapeHtml(title)}${doneMeta}</span>
          </div>
          ${sourcePillHtml}
          ${decisionPillHtml}
          ${renderCloudMoreMenu(job, isMoreOpen)}
        </div>
        ${decisionRowHtml}
      </div>
    `;
  }

  const renderCloudStepsHtml = (segments = [], totalSteps = 2) => {
    const stateClsMap = {
      active: 'is-active',
      retrying: 'is-active',
      done: 'is-done',
      skipped: 'is-skipped',
      warn: 'is-warn',
      error: 'is-err',
    };
    const phaseFillMap = {
      download: 'phase-dl',
      subtitle: 'phase-sub',
      upload: 'phase-ul',
    };
    const cols = segments.map((seg) => {
      const colStateCls = stateClsMap[seg.state] || '';
      let fillCls = '';
      if (seg.state === 'done') fillCls = 'phase-done';
      else if (seg.state === 'skipped') fillCls = 'phase-skipped';
      else if (seg.state === 'warn') fillCls = 'phase-warn';
      else if (seg.state === 'error') fillCls = 'phase-err';
      else if (seg.state === 'cancelled') fillCls = 'phase-cancel';
      else if (seg.state === 'active' || seg.state === 'retrying') {
        fillCls = `${phaseFillMap[seg.id] || 'phase-dl'} active`;
      }
      const widthPct = seg.state === 'pending' ? 0 : Math.max(0, Math.min(100, Number(seg.pct) || 0));
      return `
        <div class="cloud-step-col ${colStateCls}">
          <div class="cloud-step-label">
            <span class="cloud-step-name">${escapeHtml(seg.label)}</span>
            <span class="cloud-step-badge">${escapeHtml(seg.badge)}</span>
          </div>
          <div class="cloud-bar-seg"><div class="cloud-bar-fill ${fillCls}" style="width:${widthPct}%"></div></div>
        </div>
      `;
    });
    return `<div class="cloud-steps${totalSteps === 3 ? ' steps-3' : ''}">${cols.join('')}</div>`;
  };

  const renderCloudDotsHtml = (segments = []) => {
    const dots = segments.map((seg) => {
      if (seg.state === 'done') return '<span class="cloud-dot dot-done"></span>';
      if (seg.state === 'skipped') return '<span class="cloud-dot dot-skip"></span>';
      if (seg.state === 'warn') return '<span class="cloud-dot dot-warn"></span>';
      if (seg.state === 'error') return '<span class="cloud-dot dot-err"></span>';
      if (seg.state === 'active' || seg.state === 'retrying') {
        const activeCls = seg.id === 'upload' ? 'dot-ul' : seg.id === 'subtitle' ? 'dot-sub' : 'dot-dl';
        return `<span class="cloud-dot ${activeCls} active"></span>`;
      }
      return '<span class="cloud-dot dot-idle"></span>';
    });
    return `<span class="cloud-dots">${dots.join('')}</span>`;
  };

  if (isError) {
    const configError = TranslateQueue.cloudConfigError(retryErrors.get(job.id) || job.error);
    const isUploadErr = info.errorPhase === 'upload';
    const isSubErr = info.errorPhase === 'subtitle';
    const errPill = configError ? 'Chưa cấu hình cloud' : isUploadErr
      ? `Lỗi upload · ${info.stepLabel}`
      : isSubErr
        ? `Lỗi phụ đề · ${info.stepLabel}`
        : `Lỗi tải · ${info.stepLabel}`;
    const decision = String(job.subtitleDecision || '').toLowerCase();
    let errPrefix = '';
    if (isSubErr) {
      errPrefix = 'Đã tải xong ✓ · ';
    } else if (isUploadErr) {
      if (info.totalSteps === 2) errPrefix = 'Đã tải xong ✓ · ';
      else if (decision === 'skipped_same_lang') errPrefix = 'Tải ✓ · Bỏ qua sub · ';
      else if (decision === 'embed_failed' || decision === 'failed_fallback') errPrefix = 'Tải ✓ · Lỗi gắn sub (MP4 gốc) · ';
      else errPrefix = 'Tải ✓ · Phụ đề ✓ · ';
    }
    const errDetail = escapeHtml(configError || retryErrors.get(job.id) || job.error || 'Thất bại');
    const timeSuffix = relTime ? ` · ${escapeHtml(relTime)}` : '';
    return `
      <div class="job-item cloud-card cloud-error">
        <div class="job-top">
          <div class="cloud-head-main">
            <span class="cloud-pill cloud-pill-err">${errPill}</span>
            <span class="job-title-text" title="${escapeHtml(title)}">${escapeHtml(title)}</span>
          </div>
          <div class="btn-group">
            ${configError ? '<button class="btn-primary btn-xs" type="button" data-cloud-settings>Cloud &amp; Cài đặt</button>' : ''}
            <button class="${configError ? 'btn-ghost' : 'btn-primary'} btn-xs" type="button" data-retry="${escapeHtml(job.id)}">↻ Thử lại</button>
            ${renderCloudMoreMenu(job, isMoreOpen)}
          </div>
        </div>
        ${configError ? '' : renderCloudStepsHtml(info.segments, info.totalSteps)}
        <div class="cloud-meta cloud-meta-err">${configError ? '' : errPrefix}${errDetail}${timeSuffix}</div>
      </div>
    `;
  }

  if (isCancelled) {
    const timeSuffix = relTime ? ` · ${escapeHtml(relTime)}` : '';
    const phaseName = info.phase === 'upload' ? 'Upload' : info.phase === 'subtitle' ? 'Phụ đề' : 'Tải';
    const showPct = info.phase !== 'subtitle' || info.subtitleHasPct;
    const pctSuffix = showPct ? ` · ${pct}%` : '';
    return `
      <div class="job-item cloud-card cloud-cancelled">
        <div class="job-top">
          <div class="cloud-head-main">
            <span class="cloud-pill cloud-pill-cancel">Đã huỷ</span>
            <span class="job-title-text" title="${escapeHtml(title)}">${escapeHtml(title)}</span>
          </div>
          <div class="btn-group">
            <button class="btn-ghost btn-xs" type="button" data-retry="${escapeHtml(job.id)}">↻ Chạy lại</button>
            ${renderCloudMoreMenu(job, isMoreOpen)}
          </div>
        </div>
        ${renderCloudStepsHtml(info.segments, info.totalSteps)}
        <div class="cloud-meta">Đã dừng ở ${info.stepLabel} (${phaseName})${pctSuffix}${timeSuffix}</div>
      </div>
    `;
  }

  if (isQueued) {
    return `
      <div class="job-item cloud-card cloud-queued">
        <div class="job-top">
          <div class="cloud-head-main">
            <span class="cloud-pill cloud-pill-queue">Đang chờ</span>
            <span class="job-title-text" title="${escapeHtml(title)}">${escapeHtml(title)}</span>
          </div>
          <button class="btn-ghost btn-xs" type="button" data-cancel="${escapeHtml(job.id)}">Huỷ</button>
        </div>
        <div class="cloud-meta">Đang chờ trong hàng đợi${job.remote ? ` · ${escapeHtml(job.remote)}` : ''}</div>
      </div>
    `;
  }

  // Active 2- or 3-phase card (download | merging | subtitle | upload | retrying)
  const isUpload = info.phase === 'upload';
  const isSubtitle = info.phase === 'subtitle';
  const isMerging = info.phase === 'merging';
  const cardCls = info.retrying
    ? 'cloud-retrying'
    : isUpload
      ? 'cloud-phase-upload'
      : isSubtitle
        ? 'cloud-phase-subtitle'
        : 'cloud-phase-download';
  const pillCls = info.retrying
    ? 'cloud-pill-retry'
    : isUpload
      ? 'cloud-pill-ul'
      : isSubtitle
        ? 'cloud-pill-sub'
        : 'cloud-pill-dl';
  const pillText = info.retrying
    ? `Đang thử lại… · ${info.stepLabel}`
    : isUpload
      ? `Đang upload · ${info.stepLabel}`
      : isSubtitle
        ? `Phụ đề · ${info.stepLabel}`
        : isMerging
          ? `Đang ghép · ${info.stepLabel}`
          : `Đang tải · ${info.stepLabel}`;

  const dotsHtml = renderCloudDotsHtml(info.segments);

  let metaCls = '';
  let metaText = '';
  if (info.retrying) {
    const rawStage = String(job.stageText || '').trim();
    const isGenericStage = !rawStage || /^(?:uploading|downloading|retrying(?:\s+upload|\s+download)?)\.{0,3}$/i.test(rawStage);
    metaText = isGenericStage
      ? `Kết nối tạm ngắt, đang nối lại (giữ ${pct}%, không lùi %)`
      : `${escapeHtml(rawStage)} (giữ ${pct}%, không lùi %)`;
  } else if (isUpload) {
    const decision = String(job.subtitleDecision || '').toLowerCase();
    const remoteSuffix = job.remote ? ` · ${escapeHtml(job.remote)}` : '';
    if (info.totalSteps === 2) {
      metaText = `Đã tải xong ✓ → Đang đẩy lên Drive${remoteSuffix}`;
    } else if (decision === 'skipped_same_lang') {
      const langTxt = job.detectedAudioLang ? ` (${escapeHtml(formatAudioLangLabel(job.detectedAudioLang))})` : '';
      metaText = `Tải ✓ · Bỏ qua phụ đề${langTxt} → Đang đẩy lên Drive${remoteSuffix}`;
    } else if (decision === 'embed_failed' || decision === 'failed_fallback') {
      metaCls = 'cloud-meta-warn';
      const cleanReason = sanitizeSubtitleReason(job.subtitleReason || '');
      const shortErr = cleanReason.match(/\(([^)]+)\)/)?.[1];
      metaText = `⚠ Chưa gắn được sub${shortErr ? ` (${escapeHtml(shortErr)})` : ''} → Đang upload MP4 gốc`;
    } else {
      metaText = `Tải ✓ · Phụ đề ✓ → Đang đẩy lên Drive${remoteSuffix}`;
    }
  } else if (isSubtitle) {
    const remoteSuffix = job.remote ? ` · ${escapeHtml(job.remote)}` : '';
    const batchMatch = String(job.stageText || '').match(/(?:batch|chunk|đoạn|segment|cue|bước)\s*(\d+)\s*\/\s*(\d+)/i);
    if (info.subtitleSubStage === 'checking') {
      metaText = 'Đã tải xong ✓ → Đang kiểm tra softsub, hardsub & âm thanh…';
    } else if (info.subtitleSubStage === 'ocr') {
      metaText = `Đã tải xong ✓ → Đang quét OCR chữ trên khung hình…${remoteSuffix}`;
    } else if (info.subtitleSubStage === 'whisper') {
      metaText = `Đã tải xong ✓ → Đang nhận diện giọng nói (Whisper)…${remoteSuffix}`;
    } else if (info.subtitleSubStage === 'translating') {
      const batchNote = batchMatch ? ` (đoạn ${batchMatch[1]}/${batchMatch[2]})` : '';
      metaText = `Đã tải xong ✓ → Đang dịch phụ đề${batchNote}…${remoteSuffix}`;
    } else if (info.subtitleSubStage === 'muxing') {
      metaText = 'Đã tải xong ✓ → Đang gắn track phụ đề vào file MP4…';
    } else {
      metaText = `Đã tải xong ✓ → Đang chuẩn bị phụ đề…${remoteSuffix}`;
    }
  } else {
    metaText = [job.quality, job.remote].filter(Boolean).map(escapeHtml).join(' · ') || 'Đang tải video…';
  }

  let leftStat = '';
  if (isMerging) {
    leftStat = `${info.stepLabel} · Đang ghép video & âm thanh…`;
  } else if (isSubtitle) {
    const subLabels = {
      checking: 'Đang kiểm tra ngôn ngữ phụ đề…',
      preparing: 'Chuẩn bị phụ đề',
      ocr: 'Nhận diện OCR',
      whisper: 'Nhận diện giọng nói',
      translating: 'Dịch AI',
      muxing: 'Đang gắn phụ đề vào video…',
    };
    const subLbl = subLabels[info.subtitleSubStage] || 'Đang xử lý phụ đề';
    leftStat = info.subtitleHasPct ? `${info.stepLabel} · ${subLbl} · ${pct}%` : `${info.stepLabel} · ${subLbl}`;
  } else {
    leftStat = job.sizeText
      ? `${info.stepLabel} · ${escapeHtml(job.sizeText)} · ${/\/\s*~/.test(job.sizeText) ? '~' : ''}${pct}%`
      : `${info.stepLabel} · ${pct}%`;
  }
  const rightStat = !isSubtitle && !isMerging
    ? [job.speedText, job.etaText && `ETA ${job.etaText}`].filter(Boolean).map(escapeHtml).join(' · ')
    : '';
  const sizeWarning = (job.isEstimatedSize === true || /\/\s*~/.test(job.sizeText || '')) && Number.isFinite(job.phaseTotalBytes) && job.phaseTotalBytes > 5_000_000_000
    ? '<div class="cloud-size-warning">Dung lượng ước tính trên 5 GB · Quá trình tải có thể mất nhiều thời gian</div>'
    : '';

  const isDetailSelected = typeof detailCtrl !== 'undefined' && Boolean(detailCtrl?.state?.open && detailCtrl?.state?.activeJobId === job.id);
  const detailAttrs = isSubtitle
    ? ` data-open-detail="${escapeHtml(job.id)}" role="button" tabindex="0" aria-pressed="${isDetailSelected}"`
    : '';
  const detailHint = isSubtitle
    ? `<span class="card-detail-affordance">${isDetailSelected ? 'Chi tiết •' : 'Chi tiết ›'}</span>`
    : '';

  return `
    <div class="job-item cloud-card ${cardCls}${isDetailSelected ? ' is-selected' : ''}"${detailAttrs}>
      <div class="job-top">
        <div class="cloud-head-main">
          <span class="cloud-pill ${pillCls}">${pillText}</span>
          <span class="job-title-text" title="${escapeHtml(title)}">${escapeHtml(title)}</span>
        </div>
        ${detailHint}
        <button class="btn-ghost btn-xs" type="button" data-cancel="${escapeHtml(job.id)}">Huỷ</button>
      </div>
      <div class="cloud-meta${metaCls ? ` ${metaCls}` : ''}">${dotsHtml}<span>${metaText}</span></div>
      ${sizeWarning}
      ${renderCloudStepsHtml(info.segments, info.totalSteps)}
      <div class="job-stats">
        <span class="cloud-stat-left">${leftStat}</span>
        <span>${rightStat}</span>
      </div>
    </div>
  `;
}

const AUDIO_LANG_LABELS = {
  vi: 'Tiếng Việt',
  en: 'Tiếng Anh',
  zh: 'Tiếng Trung',
  ja: 'Tiếng Nhật',
  ko: 'Tiếng Hàn',
  fr: 'Tiếng Pháp',
  de: 'Tiếng Đức',
  es: 'Tiếng Tây Ban Nha',
  th: 'Tiếng Thái',
  id: 'Tiếng Indonesia',
  ru: 'Tiếng Nga',
  pt: 'Tiếng Bồ Đào Nha',
};

function formatAudioLangLabel(langCode) {
  const code = String(langCode || '').trim().toLowerCase();
  if (!code) return 'Ngôn ngữ đích';
  return AUDIO_LANG_LABELS[code] || code.toUpperCase();
}

async function confirmOverrideSubtitles(job) {
  const videoTitle = job?.title || job?.url || job?.id || 'Video Cloud';
  const dialog = document.createElement('dialog');
  dialog.className = 'subtitle-delete-dialog';
  dialog.innerHTML = `
    <div class="subtitle-delete-head">
      <div class="subtitle-delete-title-wrap">
        <h2 class="subtitle-delete-title">Gắn phụ đề cho video này?</h2>
      </div>
      <button type="button" class="subtitle-delete-close" data-cancel aria-label="Đóng">✕</button>
    </div>
    <div class="subtitle-delete-body">
      <p class="subtitle-delete-video" title="${escapeHtml(videoTitle)}">${escapeHtml(videoTitle)}</p>
      <div class="subtitle-delete-info">
        Hệ thống sẽ chạy lại job ở chế độ <strong>Tải + dịch tạo sub</strong> (dùng lại file video local nếu còn, không thì tải lại) và <strong>sẽ tốn Gemini</strong> để dịch/OCR phụ đề.
      </div>
    </div>
    <div class="subtitle-delete-actions">
      <button type="button" class="btn-primary" data-confirm>↻ Gắn sub anyway</button>
      <button type="button" class="btn-ghost" data-cancel>Huỷ</button>
    </div>
  `;
  document.body.appendChild(dialog);
  dialog.addEventListener('click', (event) => {
    if (event.target === dialog) {
      dialog.close('cancel');
      return;
    }
    const button = event.target.closest('button');
    if (!button) return;
    dialog.close(button.hasAttribute('data-confirm') ? 'confirm' : 'cancel');
  });
  const choice = await new Promise((resolve) => {
    dialog.addEventListener('close', () => resolve(dialog.returnValue), { once: true });
    dialog.showModal();
    dialog.querySelector('[data-cancel]')?.focus();
  });
  dialog.remove();
  return choice === 'confirm';
}

function isYouTubeVideoId(videoId) {
  const s = String(videoId || '').trim();
  return /^[A-Za-z0-9_-]{11}$/.test(s);
}

function shortVideoId(videoId) {
  const s = String(videoId || '').trim();
  if (!s) return 'unknown';
  return s.length > 10 ? `${s.slice(0, 8)}…` : s;
}

function renderYouTubeOrIdChip(videoId) {
  if (isYouTubeVideoId(videoId)) {
    const vid = escapeHtml(videoId);
    return `<button class="lib-yt-chip" type="button" data-copy-yt="${vid}" data-tooltip="https://youtu.be/${vid}" data-tooltip-sub="Bấm để sao chép link YouTube">youtu.be/${vid} ⧉ Sao chép</button>`;
  }
  const raw = String(videoId || '').trim();
  if (!raw) return '';
  return `<span class="lib-id-chip" tabindex="0" data-tooltip="ID: ${escapeHtml(raw)}" data-tooltip-sub="Video không có link YouTube">ID: ${escapeHtml(shortVideoId(raw))}</span>`;
}

function renderLibraryMoreMenu(item, isOpen = false) {
  const vid = item.videoId;
  const hasYt = isYouTubeVideoId(vid);
  const ytUrl = `https://youtu.be/${vid}`;
  const hasRemote = Boolean(item.remotePath);
  const localPath = item.localPath || '';
  return `
    <div class="export-dropdown${isOpen ? ' open' : ''}" data-kind="lib-more" data-file="${escapeHtml(vid)}">
      <button class="icon-more-btn" type="button" data-export-toggle aria-label="Thao tác cho ${escapeHtml(item.title || vid)}">⋯</button>
      <div class="export-menu cloud-more-menu">
        ${
          hasRemote
            ? `<button class="export-option" type="button" data-dl-pick="${escapeHtml(vid)}">↓ Tải về… (chọn thư mục)</button>`
            : ''
        }
        ${
          localPath
            ? `<button class="export-option" type="button" data-dl-copy-path="${escapeHtml(localPath)}">⧉ Sao chép đường dẫn</button>`
            : ''
        }
        ${
          hasYt
            ? `<a class="export-option" href="${escapeHtml(ytUrl)}" target="_blank" rel="noopener noreferrer">↗ Mở trên YouTube</a>`
            : `<button class="export-option" type="button" disabled>↗ Mở trên YouTube</button>`
        }
        ${
          localPath
            ? `<div class="menu-sep"></div><button class="export-option danger" type="button" data-dl-delete-local="${escapeHtml(vid)}" data-local-path="${escapeHtml(localPath)}">🗑 Xoá bản trên máy</button>`
            : ''
        }
      </div>
    </div>
  `;
}

function renderLibraryRowHtml(item, openDropdownKind = null, openDropdownFile = null) {
  const vid = item.videoId;
  const title = item.title || vid;
  const isMoreOpen = openDropdownKind === 'lib-more' && openDropdownFile === vid;
  const dlProgress = activeCloudDownloads.get(vid);
  const conflict = cloudDownloadConflicts.get(vid);
  const dlErr = cloudDownloadErrors.get(vid);
  const outcome = cloudDownloadOutcomes.get(vid);
  const defaultDirLabel = latestDownloadDir || '~/Downloads';

  if (dlProgress) {
    const pct = Math.max(0, Math.min(100, Math.round(Number(dlProgress.percent) || 0)));
    const destLabel = dlProgress.destDir || defaultDirLabel;
    const leftStat = dlProgress.sizeText ? `${escapeHtml(dlProgress.sizeText)} · ${pct}%` : `${pct}%`;
    const rightStat = dlProgress.speedText ? escapeHtml(dlProgress.speedText) : '';
    return `
      <div class="lib-row is-downloading" data-lib-vid="${escapeHtml(vid)}">
        <div class="lib-row-top">
          <div class="lib-row-title-wrap">
            <span class="cloud-pill cloud-pill-dl">Đang tải</span>
            <span class="lib-row-title" title="${escapeHtml(title)}">${escapeHtml(title)}</span>
          </div>
          <div class="lib-row-actions">
            <button class="btn-ghost btn-xs" type="button" data-dl-cancel="${escapeHtml(vid)}">Huỷ</button>
          </div>
        </div>
        <div class="cloud-meta">
          <span class="cloud-dots"><span class="cloud-dot dot-dl active"></span></span>
          <span>rclone copy → ${escapeHtml(CloudLibrary.truncateMiddlePath(destLabel, 42))}</span>
        </div>
        <div class="cloud-bar-seg"><div class="cloud-bar-fill phase-dl" style="width:${pct}%"></div></div>
        <div class="job-stats">
          <span class="cloud-stat-left">${leftStat}</span>
          <span>${rightStat}</span>
        </div>
      </div>
    `;
  }

  if (dlErr) {
    const isDiskErr = dlErr.code === 'disk_full' || dlErr.code === 'not_writable';
    const errAction = isDiskErr
      ? `<button class="btn-ghost btn-xs" type="button" data-dl-pick-other="${escapeHtml(vid)}">Chọn thư mục khác</button>`
      : `<button class="btn-ghost btn-xs" type="button" data-dl-start="${escapeHtml(vid)}">↻ Thử lại</button>`;
    return `
      <div class="lib-row is-error" data-lib-vid="${escapeHtml(vid)}">
        <div class="lib-row-top">
          <div class="lib-row-title-wrap">
            <span class="cloud-pill cloud-pill-err">Lỗi tải về</span>
            <span class="lib-row-title" title="${escapeHtml(title)}">${escapeHtml(title)}</span>
          </div>
          <div class="lib-row-actions">
            ${errAction}
            ${renderLibraryMoreMenu(item, isMoreOpen)}
          </div>
        </div>
        <div class="lib-inline-banner error">
          <span>${escapeHtml(dlErr.message)}</span>
        </div>
      </div>
    `;
  }

  if (conflict) {
    const sizeText = CloudLibrary.formatBytes(item.size);
    const dirLabel = CloudLibrary.truncateMiddlePath(conflict.destDir || defaultDirLabel, 36);
    return `
      <div class="lib-row is-conflict" data-lib-vid="${escapeHtml(vid)}">
        <div class="lib-row-top">
          <div class="lib-row-title-wrap">
            <span class="lib-row-title" title="${escapeHtml(title)}">${escapeHtml(title)}</span>
          </div>
          <div class="lib-row-actions">
            ${renderLibraryMoreMenu(item, isMoreOpen)}
          </div>
        </div>
        <div class="cloud-meta">Đã có tệp cùng tên${sizeText ? ` (${escapeHtml(sizeText)})` : ''} trong ${escapeHtml(dirLabel)}</div>
        <div class="lib-inline-banner conflict">
          <span>Chọn cách xử lý:</span>
          <div class="lib-conflict-actions">
            <button class="btn-primary btn-xs" type="button" data-dl-resolve="overwrite" data-vid="${escapeHtml(vid)}">Ghi đè</button>
            <button class="btn-ghost btn-xs" type="button" data-dl-resolve="keep_both" data-vid="${escapeHtml(vid)}">Giữ cả hai</button>
            <button class="btn-ghost btn-xs" type="button" data-dl-resolve="skip" data-vid="${escapeHtml(vid)}">Bỏ qua</button>
          </div>
        </div>
      </div>
    `;
  }

  const allBadges = CloudLibrary.computeBadges(item);
  const { visible: visibleBadges, overflow: overflowBadges } = CloudLibrary.splitBadges(allBadges, 3);
  const badgesHtml = visibleBadges
    .map((b) => `<span class="lib-badge ${b.cls}"><span class="lib-badge-dot"></span>${escapeHtml(b.label)}</span>`)
    .join('');
  const overflowTitle = overflowBadges.map((b) => b.label).join(' · ');
  const overflowHtml = overflowBadges.length
    ? `<span class="lib-badge-overflow" tabindex="0" data-tooltip="${escapeHtml(overflowTitle)}" data-tooltip-sub="Các nhãn còn lại">+${overflowBadges.length}</span>`
    : '';

  const sizeLabel = CloudLibrary.formatBytes(item.size);
  const relTime = item.modifiedAt ? TranslateQueue.relativeTime(item.modifiedAt) : '';
  const metaText = [sizeLabel, relTime].filter(Boolean).join(' · ') || '—';

  let primaryBtn = '';
  if (item.localPath) {
    primaryBtn = `<button class="btn-ghost btn-xs" type="button" data-dl-reveal="${escapeHtml(item.localPath)}">Hiện trong Finder</button>`;
  } else if (item.remotePath) {
    primaryBtn = `<button class="btn-primary btn-xs" type="button" data-dl-start="${escapeHtml(vid)}">↓ Tải về</button>`;
  } else if (item.subCache) {
    const label = item.pendingCount > 0 ? 'Duyệt &amp; Sửa' : 'Lịch sử sửa';
    const stateAttr = item.pendingCount > 0 ? '' : ' data-ocr-review-state="5"';
    primaryBtn = `<button class="btn-ghost btn-xs" type="button" data-ocr-review="${escapeHtml(item.subCache.fileName)}"${stateAttr}>${label}</button>`;
  }

  const justDoneHtml = outcome && outcome.justCompleted && item.localPath
    ? `<div class="lib-dl-path-box" tabindex="0" data-tooltip="${escapeHtml(item.localPath)}" data-tooltip-sub="Cắt giữa để luôn thấy thư mục gốc &amp; tên file · Hover/Focus để xem đủ">${escapeHtml(CloudLibrary.truncateMiddlePath(item.localPath, 54))}</div>`
    : '';

  const donePillHtml = outcome && outcome.justCompleted
    ? '<span class="cloud-pill cloud-pill-done">✓ Đã tải về máy</span>'
    : '';

  return `
    <div class="lib-row" tabindex="0" data-lib-vid="${escapeHtml(vid)}">
      <div class="lib-row-top">
        <div class="lib-row-title-wrap">
          ${donePillHtml}
          <span class="lib-row-title" tabindex="0" data-tooltip="${escapeHtml(title)}" data-tooltip-truncate data-tooltip-sub="Hiện khi hover hoặc focus bàn phím · Không che nút bên phải">${escapeHtml(title)}</span>
        </div>
        <div class="lib-row-actions">
          ${primaryBtn}
          ${renderLibraryMoreMenu(item, isMoreOpen)}
        </div>
      </div>
      ${justDoneHtml}
      <div class="lib-row-bottom">
        <div class="lib-badges">
          ${badgesHtml}
          ${overflowHtml}
        </div>
        <div class="lib-meta-slot">
          <span class="lib-meta-text">${escapeHtml(metaText)}</span>
          ${renderYouTubeOrIdChip(vid)}
        </div>
      </div>
    </div>
  `;
}

function renderCloudLibraryListOnly() {
  const wrap = document.getElementById('libListWrap');
  if (!wrap) return;
  const openDropdownEl = jobsList.querySelector('.export-dropdown.open');
  const openDropdownKind = openDropdownEl?.getAttribute('data-kind') || null;
  const openDropdownFile = openDropdownEl?.getAttribute('data-file') || null;

  const driveOnlyItems = Array.isArray(latestLibraryItems)
    ? latestLibraryItems.filter((i) => i && i.remotePath)
    : [];
  const merged = CloudLibrary.mergeLibraryItems(driveOnlyItems, {
    translations: latestTranslations,
    localDownloads: latestLocalDownloads,
  });

  let nextWrapHtml = '';
  if (merged.length === 0) {
    nextWrapHtml = renderEmptyCardHtml('library');
  } else {
    const filtered = CloudLibrary.filterAndSort(merged, {
      query: librarySearchQuery,
      sort: librarySort,
    });

    if (filtered.length === 0) {
      nextWrapHtml = `
        <div class="empty-card">
          <p class="empty-title">Không tìm thấy "${escapeHtml(librarySearchQuery.trim())}"</p>
          <p class="empty-desc">Thử từ khoá khác hoặc xoá bộ lọc tìm kiếm để xem toàn bộ ${merged.length} video.</p>
          <div class="empty-actions">
            <button class="btn-ghost btn-xs" type="button" data-lib-clear-search>Xoá bộ lọc</button>
          </div>
        </div>
      `;
    } else {
      const page = CloudLibrary.paginate(filtered, libraryPageLimit);
      const rowsHtml = page.visible.map((item) => renderLibraryRowHtml(item, openDropdownKind, openDropdownFile)).join('');
      const footerHtml = page.total > 20 || page.remaining > 0
        ? `
          <div class="lib-pagination">
            <span>Đang hiện ${page.shown} / ${page.total} video</span>
            ${page.remaining > 0 ? `<button class="btn-ghost btn-xs" type="button" data-lib-more-page>Xem thêm ${page.remaining} video</button>` : ''}
          </div>
        `
        : '';
      nextWrapHtml = `<div class="lib-list">${rowsHtml}</div>${footerHtml}`;
    }
  }

  if (wrap._lastRenderedHtml === nextWrapHtml) return;
  wrap._lastRenderedHtml = nextWrapHtml;
  wrap.innerHTML = nextWrapHtml;
  const reopened = wrap.querySelector('.export-dropdown.open');
  if (reopened) positionDropdownMenu(reopened);
}

function renderCloudLibraryView() {
  // Invalidate Activity HTML cache because Cloud Library takes over jobsList.innerHTML.
  jobsList._lastRenderedHtml = null;
  const existingInput = document.getElementById('libSearchInput');
  const existingWrap = document.getElementById('libListWrap');
  if (existingInput && existingWrap) {
    const sortLabelEl = document.getElementById('libSortLabel');
    if (sortLabelEl) sortLabelEl.textContent = `⇅ ${CloudLibrary.sortLabel(librarySort)} ▾`;
    const sortMenuEl = document.getElementById('libSortMenu');
    if (sortMenuEl && sortMenuEl._lastSort !== librarySort) {
      sortMenuEl._lastSort = librarySort;
      sortMenuEl.innerHTML = CloudLibrary.SORTS.map((opt) => {
        const selected = opt.id === librarySort;
        return `<button class="sort-option${selected ? ' selected' : ''}" type="button" role="menuitemradio" aria-checked="${selected}" data-lib-sort="${opt.id}"><span>${escapeHtml(opt.label)}</span><svg viewBox="0 0 16 16" width="13" height="13" fill="none" stroke="currentColor" stroke-width="2"><path d="m3.5 8.5 3 3 6-7"/></svg></button>`;
      }).join('');
    }
    const clearBtn = document.getElementById('libSearchClearBtn');
    if (clearBtn) clearBtn.classList.toggle('hidden', !librarySearchQuery);
    renderCloudLibraryListOnly();
    return;
  }

  const sortOptionsHtml = CloudLibrary.SORTS.map((opt) => {
    const selected = opt.id === librarySort;
    return `<button class="sort-option${selected ? ' selected' : ''}" type="button" role="menuitemradio" aria-checked="${selected}" data-lib-sort="${opt.id}"><span>${escapeHtml(opt.label)}</span><svg viewBox="0 0 16 16" width="13" height="13" fill="none" stroke="currentColor" stroke-width="2"><path d="m3.5 8.5 3 3 6-7"/></svg></button>`;
  }).join('');

  jobsList.innerHTML = `
    <div class="lib-controls">
      <div class="lib-search-wrap">
        <span class="lib-search-icon" aria-hidden="true">
          <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><circle cx="11" cy="11" r="8"/><path d="m21 21-4.3-4.3"/></svg>
        </span>
        <input id="libSearchInput" class="lib-search-input" type="text" value="${escapeHtml(librarySearchQuery)}" placeholder="Tìm theo tên video hoặc ID..." autocomplete="off" />
        <button id="libSearchClearBtn" class="lib-search-clear${librarySearchQuery ? '' : ' hidden'}" type="button" data-lib-clear-search aria-label="Xoá tìm kiếm">✕</button>
      </div>
      <div class="sort-wrap" data-sort-wrap>
        <button class="sort-select" type="button" data-lib-sort-toggle aria-haspopup="menu" aria-expanded="false">
          <span id="libSortLabel">⇅ ${escapeHtml(CloudLibrary.sortLabel(librarySort))} ▾</span>
        </button>
        <div id="libSortMenu" class="sort-menu" role="menu" aria-label="Sắp xếp Thư viện Cloud">${sortOptionsHtml}</div>
      </div>
    </div>
    <div id="libListWrap"></div>
  `;
  const sortMenuEl = document.getElementById('libSortMenu');
  if (sortMenuEl) sortMenuEl._lastSort = librarySort;
  renderCloudLibraryListOnly();
}

function renderCloudDownloadState() {
  if (activityFilter === 'library') renderCloudLibraryListOnly();
  if (currentMainTab === 'gallery') renderMediaWorkspaces();
}

async function startCloudDownload(videoId, destDir = null, conflictPolicy = 'skip') {
  cloudDownloadErrors.delete(videoId);
  cloudDownloadConflicts.delete(videoId);
  cloudDownloadOutcomes.delete(videoId);
  activeCloudDownloads.set(videoId, {
    percent: 0,
    sizeText: '',
    speedText: '',
    destDir: destDir || latestDownloadDir || '~/Downloads',
  });
  renderCloudDownloadState();

  try {
    const outcome = await invoke('download_cloud_video', {
      videoId,
      destDir,
      conflictPolicy,
    });
    activeCloudDownloads.delete(videoId);
    if (outcome && outcome.skipped) {
      cloudDownloadConflicts.set(videoId, {
        path: outcome.path,
        destDir: destDir || latestDownloadDir || '~/Downloads',
      });
    } else if (outcome && outcome.path) {
      latestLocalDownloads[videoId] = outcome.path;
      cloudDownloadOutcomes.set(videoId, { path: outcome.path, justCompleted: true });
      showToast('✓ Đã tải video về máy');
    }
  } catch (err) {
    activeCloudDownloads.delete(videoId);
    const code = err && typeof err === 'object' ? String(err.code || 'other') : 'other';
    const message = err && typeof err === 'object' ? String(err.message || 'Tải về thất bại') : String(err);
    if (code !== 'cancelled') {
      cloudDownloadErrors.set(videoId, {
        code,
        message,
        destDir: destDir || latestDownloadDir || '~/Downloads',
      });
    }
  }
  renderCloudDownloadState();
}

async function pickAndDownload(videoId) {
  try {
    const folder = await invoke('pick_download_folder');
    if (!folder) return;
    await startCloudDownload(videoId, folder, 'skip');
  } catch (err) {
    showToast(`Không mở được hộp thoại chọn thư mục: ${err}`);
  }
}

async function resolveCloudConflict(videoId, policy) {
  const conflict = cloudDownloadConflicts.get(videoId);
  cloudDownloadConflicts.delete(videoId);
  if (policy === 'skip') {
    if (conflict && conflict.path) {
      latestLocalDownloads[videoId] = conflict.path;
    }
    renderCloudDownloadState();
    return;
  }
  const destDir = conflict && conflict.destDir && conflict.destDir !== '~/Downloads' ? conflict.destDir : null;
  await startCloudDownload(videoId, destDir, policy);
}

async function retranslateSubtitle(fileName) {
  if (!window.confirm('Dịch lại sẽ thay thế bản dịch hiện tại, bao gồm các chỉnh sửa. Tiếp tục?')) return;
  jobsList.querySelectorAll('.export-dropdown.open').forEach((el) => el.classList.remove('open'));
  try {
    await invoke('retranslate_subtitle_cache', { fileName });
    await loadState();
  } catch (err) {
    showToast(`Dịch lại thất bại: ${err}`);
  }
}

function computeSubBadges(sub, pendingCount) {
  const badges = [];
  const mismatchCount = Number(sub.mismatchCount) || 0;
  const duplicateCount = Number(sub.duplicateCount) || 0;
  const noiseCount = Number(sub.noiseCount) || 0;
  const reviewedCount = Number(sub.reviewedCount) || 0;
  if (mismatchCount > 0) badges.push({ cls: 'mismatch', label: `${mismatchCount} sai frame` });
  if (duplicateCount > 0) badges.push({ cls: 'duplicate', label: `${duplicateCount} trùng` });
  if (noiseCount > 0) badges.push({ cls: 'noise', label: `${noiseCount} nhiễu` });
  if (reviewedCount > 0 && pendingCount > 0) badges.push({ cls: 'reviewed', label: `${reviewedCount} đã sửa` });
  // Rule: Never show "Bản tạm" when pendingCount === 0
  if (pendingCount > 0 && sub.isDraft) {
    badges.push({
      cls: 'draft',
      label: 'Bản tạm',
      tooltip: `Bản tạm — còn ${pendingCount} mục OCR chưa duyệt`,
      tooltipSub: 'Duyệt xong sẽ tự chuyển sang trạng thái Đã sạch trong Thư viện',
    });
  }
  if (sub.isOldVersion) {
    badges.push({
      cls: 'old',
      label: 'Bản cũ',
      tooltip: 'Phiên bản cũ của cùng video',
      tooltipSub: 'Đã có bản phụ đề mới hơn trong thư viện',
    });
  }
  return badges;
}

function renderSubMoreMenu(sub, isOpen = false) {
  const file = escapeHtml(sub.fileName);
  const exportDisabled = typeof SubtitleStatus !== 'undefined' && !SubtitleStatus.canExport(sub) ? 'disabled aria-disabled="true" title="Chờ dịch xong"' : '';
  const vid = sub.videoId || '';
  const hasYt = isYouTubeVideoId(vid);
  const ytUrl = `https://youtu.be/${escapeHtml(vid)}`;
  const ocrEngine = escapeHtml(latestOcrStatus?.engineName || 'PP-OCRv5');
  const reocrBtn = latestOcrStatus?.ready
    ? `<button type="button" class="export-option has-hint" title="Đọc lại chữ trên hình." data-reocr-sub="${file}"><span>Quét lại OCR</span><span class="menu-opt-hint">${ocrEngine}</span></button>`
    : `<button type="button" class="export-option has-hint" title="Đọc lại chữ trên hình." disabled><span>Quét lại OCR</span><span class="menu-opt-hint">Chưa sẵn sàng</span></button>`;

  return `
    <div class="export-dropdown${isOpen ? ' open' : ''}" data-kind="sub-more" data-file="${file}">
      <button class="icon-more-btn" type="button" data-export-toggle aria-haspopup="menu" aria-expanded="${isOpen ? 'true' : 'false'}" aria-label="Thao tác cho ${escapeHtml(sub.title || sub.fileName)}">⋯</button>
      <div class="export-menu sub-more-menu" role="menu">
        <div class="menu-section-label">Chạy lại</div>
        <button type="button" role="menuitem" class="export-option has-hint" title="Giữ chữ gốc, chỉ dịch lại; không quét hình hay nghe audio." data-retranslate-sub="${file}">
          <span>↻ Chỉ dịch lại</span><span class="menu-opt-hint">Giữ chữ gốc</span>
        </button>
        ${reocrBtn.replace('<button type="button" ', '<button type="button" role="menuitem" ')}
        <button type="button" role="menuitem" class="export-option has-hint" title="Nghe lại audio để tạo phụ đề." data-rewhisper-sub="${file}">
          <span>Force Whisper</span><span class="menu-opt-hint">Audio</span>
        </button>
        <div class="menu-sep"></div>
        <div class="menu-section-label">Xuất .srt &amp; liên kết</div>
        <button type="button" role="menuitem" class="export-option has-hint" ${exportDisabled} data-export-sub="${file}" data-export-mode="translated">
          <span>↓ Xuất .srt (${escapeHtml(sub.targetLang || 'Dịch')})</span><span class="menu-opt-hint">Mặc định</span>
        </button>
        <button type="button" role="menuitem" class="export-option" ${exportDisabled} data-export-sub="${file}" data-export-mode="original">↓ Xuất .srt (Sub gốc)</button>
        <button type="button" role="menuitem" class="export-option" ${exportDisabled} data-export-sub="${file}" data-export-mode="bilingual">↓ Xuất .srt (Song ngữ)</button>
        <button type="button" role="menuitem" class="export-option" data-sub-reveal="${file}">Hiện file trong Finder</button>
        ${
          hasYt
            ? `<a role="menuitem" class="export-option" href="${ytUrl}" target="_blank" rel="noopener noreferrer">↗ Mở trên YouTube</a>
               <button type="button" role="menuitem" class="export-option" data-copy-yt="${escapeHtml(vid)}">⧉ Sao chép link YouTube</button>`
            : `<button type="button" role="menuitem" class="export-option" disabled>↗ Mở trên YouTube</button>
               <button type="button" role="menuitem" class="export-option" disabled>⧉ Sao chép link YouTube</button>`
        }
        <div class="menu-sep"></div>
        <button type="button" role="menuitem" class="export-option danger has-hint${armedSubDeleteFile === sub.fileName ? ' is-armed' : ''}" data-sub-delete="${file}">
          <span data-sub-delete-label>${armedSubDeleteFile === sub.fileName ? 'Bấm lại để xoá' : 'Xoá phụ đề này'}</span><span class="menu-opt-hint" data-sub-delete-hint>${armedSubDeleteFile === sub.fileName ? 'Chắc chắn?' : 'Xác nhận'}</span>
        </button>
      </div>
    </div>
  `;
}

function renderSubLibraryCard(sub, openDropdownKind = null, openDropdownFile = null, recentText = '') {
  const mismatchCount = Number(sub.mismatchCount) || 0;
  const duplicateCount = Number(sub.duplicateCount) || 0;
  const noiseCount = Number(sub.noiseCount) || 0;
  const reviewedCount = Number(sub.reviewedCount) || 0;
  const pendingSignCount = Number(sub.pendingSignCount) || 0;
  const pendingCount = mismatchCount + duplicateCount + noiseCount;
  const isOcr = OcrReview.isOcrSource(sub.source);
  const title = sub.title || sub.fileName || '';
  const sizeBytes = Number(sub.sizeBytes) || 0;
  const sizeLabel = sizeBytes > 0 ? (sizeBytes < 1024 ? `${sizeBytes} B` : `${(sizeBytes / 1024).toFixed(1)} KB`) : '';
  const isMoreOpen = openDropdownKind === 'sub-more' && openDropdownFile === sub.fileName;
  const metaParts = [`${sub.lineCount || 0} cue`, sizeLabel].filter(Boolean);
  const recentCls = recentText ? ' is-recent' : '';
  const freshHtml = recentText ? `<span class="sub-fresh-pill">✓ ${escapeHtml(recentText)}</span>` : '';
  const incomplete = typeof SubtitleStatus !== 'undefined' && !SubtitleStatus.canExport(sub);
  const retryHtml = incomplete ? `<button type="button" class="sub-btn sub-btn-sm" data-retranslate-sub="${escapeHtml(sub.fileName)}">↻ Dịch lại</button>` : '';
  const incompleteHtml = incomplete ? '<span class="sub-dot-badge draft">Chưa dịch xong · chưa thể xuất</span>' : '';
  const backupBadge = sub.backupCount ? `<button type="button" class="bak-pill-btn${sub.backupDuplicateCount ? ' has-dup' : ''}" data-ocr-review="${escapeHtml(sub.fileName)}" data-ocr-review-state="history">${Number(sub.backupCount)} bản .bak${sub.backupDuplicateCount ? ` · ${Number(sub.backupDuplicateCount)} trùng` : ''}</button>` : '';

  const sourcePillHtml = typeof SubtitleSource !== 'undefined'
    ? SubtitleSource.renderSourcePill({ source: sub.source, ocrEngine: sub.ocrEngine, compact: pendingCount > 0 })
    : `<span class="sub-clean-source">${escapeHtml(sub.source || 'Whisper')}</span>`;

  if (pendingCount > 0) {
    const allBadges = computeSubBadges(sub, pendingCount);
    const maxBadges = recentText ? 2 : 3;
    const { visible, overflow } = CloudLibrary.splitBadges(allBadges, maxBadges);
    const badgesHtml = visible
      .map((b) => {
        const labelHtml = b.tooltip
          ? `<span class="badge-explain" tabindex="0" data-tooltip="${escapeHtml(b.tooltip)}" data-tooltip-sub="${escapeHtml(b.tooltipSub || '')}">${escapeHtml(b.label)}</span>`
          : escapeHtml(b.label);
        return `<span class="sub-dot-badge ${b.cls}"><span class="lib-badge-dot"></span>${labelHtml}</span>`;
      })
      .join('');
    const overflowList = overflow.map((b) => b.label).join(' · ');
    const overflowHtml = overflow.length
      ? `<span class="lib-badge-overflow" tabindex="0" data-tooltip="${escapeHtml(overflowList)}" data-tooltip-sub="Các nhãn còn lại">+${overflow.length}</span>`
      : '';

    return `
      <div class="sub-v2-card highlight${recentCls}" data-sub-card="${escapeHtml(sub.fileName)}">
        <div class="sub-v2-top">
          <span class="sub-v2-title" tabindex="0" data-tooltip="${escapeHtml(title)}" data-tooltip-truncate data-tooltip-sub="Hiện khi hover hoặc focus bàn phím · Không che nút bên phải">${escapeHtml(title)}</span>
          <div class="sub-v2-actions">
            <button type="button" class="sub-btn sub-btn-sm sub-btn-primary" data-ocr-review="${escapeHtml(sub.fileName)}">Duyệt &amp; Sửa (${pendingCount}) ›</button>
            ${retryHtml}
            ${renderSubMoreMenu(sub, isMoreOpen)}
          </div>
        </div>
        <div class="sub-v2-bottom">
          <div class="lib-badges">
            ${freshHtml}
            ${sourcePillHtml}
            ${incompleteHtml}
            ${badgesHtml}
            ${overflowHtml}
            ${backupBadge}
          </div>
          <div class="lib-meta-slot">
            <span class="lib-meta-text">${escapeHtml(metaParts.join(' · '))}</span>
            ${renderYouTubeOrIdChip(sub.videoId)}
          </div>
        </div>
      </div>
    `;
  }

  // Clean / 0-pending card: compact 1-row layout
  const cleanMetaParts = [...metaParts];
  if (reviewedCount > 0) cleanMetaParts.push(`đã sửa ${reviewedCount} mục`);
  const oldBadgeHtml = sub.isOldVersion
    ? '<span class="sub-dot-badge old"><span class="lib-badge-dot"></span><span class="badge-explain" tabindex="0" data-tooltip="Phiên bản cũ của cùng video" data-tooltip-sub="Đã có bản phụ đề mới hơn trong thư viện">Bản cũ</span></span>'
    : '';
  const statusLeftHtml = isOcr
    ? `${sourcePillHtml}<span class="sub-dot-badge clean"><span class="lib-badge-dot"></span>Đã sạch</span>${oldBadgeHtml}`
    : `${sourcePillHtml}${oldBadgeHtml}`;

  const signReviewBtn = pendingSignCount > 0
    ? `<button type="button" class="sub-btn sub-btn-sm" data-ocr-review="${escapeHtml(sub.fileName)}" data-ocr-review-state="sign">Chữ cảnh (${pendingSignCount}) ›</button>`
    : '';
  const primaryCleanBtn = (isOcr || reviewedCount > 0)
    ? `${signReviewBtn}<button type="button" class="btn-ghost btn-xs" data-ocr-review="${escapeHtml(sub.fileName)}" data-ocr-review-state="history">Lịch sử sửa</button>`
    : signReviewBtn;

  return `
    <div class="sub-v2-card is-clean${recentCls}" data-sub-card="${escapeHtml(sub.fileName)}">
      <div class="sub-v2-top">
        <span class="sub-v2-title" tabindex="0" data-tooltip="${escapeHtml(title)}" data-tooltip-truncate data-tooltip-sub="Hiện khi hover hoặc focus bàn phím · Không che nút bên phải">${escapeHtml(title)}</span>
        <div class="sub-v2-actions">
          ${primaryCleanBtn}
          ${retryHtml}
          ${renderSubMoreMenu(sub, isMoreOpen)}
        </div>
      </div>
      <div class="sub-v2-clean-sub">
        <div class="lib-badges">${freshHtml}${statusLeftHtml}${incompleteHtml}${backupBadge}</div>
        <div class="lib-meta-slot">
          <span class="lib-meta-text">${escapeHtml(cleanMetaParts.join(' · '))}</span>
          ${renderYouTubeOrIdChip(sub.videoId)}
        </div>
      </div>
    </div>
  `;
}

function renderJobs(jobs = [], translations = []) {
  latestJobs = jobs;
  latestTranslations = translations;
  if (typeof currentMainTab !== 'undefined' && currentMainTab === 'gallery' && galleryCtrl) {
    galleryCtrl.render(getMergedGalleryItems());
  }
  const activeCount = jobs.filter((j) => ACTIVE_STATUSES.has(j.status)).length;
  if (typeof navActivityCount !== 'undefined' && navActivityCount) {
    navActivityCount.textContent = String(activeCount);
    navActivityCount.classList.toggle('hidden', activeCount === 0);
  }
  if (typeof tabActivity !== 'undefined' && tabActivity) {
    tabActivity.innerHTML = activeCount > 0
      ? `Hoạt động <span class="tab-count">${activeCount}</span>`
      : 'Hoạt động';
  }

  const filteredJobs = jobs.filter((j) => {
    const kind = j.kind || 'cloud';
    return activityFilter === 'all' || kind === activityFilter;
  });

  const showTranslations = activityFilter === 'all' || activityFilter === 'translate';
  const cachedItems = showTranslations ? translations : [];
  // Completed subtitles live in `translations` (SSOT); never render duplicate/orphan done-translate cards.
  const visibleJobs = filteredJobs.filter(
    (j) => !((j.kind || 'cloud') === 'translate' && j.status === 'done'),
  );
  const hasItems = visibleJobs.length > 0 || cachedItems.length > 0;
  updateToolbarControls(jobs, translations, hasItems);

  if (!hasItems) {
    const emptyHtml = renderEmptyCardHtml(activityFilter);
    if (jobsList._lastRenderedHtml === emptyHtml) return;
    jobsList._lastRenderedHtml = emptyHtml;
    jobsList.innerHTML = emptyHtml;
    return;
  }

  const openDropdownEl = jobsList.querySelector('.export-dropdown.open');
  const openDropdownKind = openDropdownEl?.getAttribute('data-kind') || null;
  const openDropdownFile = openDropdownEl?.getAttribute('data-file') || null;

  const tiered = TranslateQueue.tierJobs(visibleJobs, activitySort);
  const renderMixedJob = (job) => ((job.kind || 'cloud') === 'translate'
    ? renderTranslateCard(job, cachedItems, visibleJobs)
    : renderCloudJobCardHtml(job, openDropdownKind, openDropdownFile));

  const tier1Html = tiered.active.length
    ? `
      <section class="tier-section">
        <div class="group-head">
          <span class="group-title">Đang thực hiện <span class="group-count">${tiered.active.length} tác vụ</span></span>
        </div>
        ${tiered.active.map(renderMixedJob).join('')}
      </section>
    `
    : '';

  const tier2QueueHtml = tiered.queuedAndError.length
    ? `
      <section class="tier-section">
        <div class="group-head">
          <span class="group-title">Hàng chờ &amp; lỗi <span class="group-count">${tiered.queuedAndError.length} tác vụ</span></span>
        </div>
        ${tiered.queuedAndError.map(renderMixedJob).join('')}
      </section>
    `
    : '';

  const doneCloudJobs = tiered.done.filter((j) => (j.kind || 'cloud') !== 'translate');
  // "Đã xong gần đây" is a recency section: always the 3 newest, whatever the sort control says.
  const visibleDoneCloud = TranslateQueue.sortJobs(doneCloudJobs, 'newest').slice(0, 3);
  const tier2DoneHtml = visibleDoneCloud.length
    ? `
      <section class="tier-section">
        <div class="group-head">
          <span class="group-title">Đã xong gần đây <span class="group-count">${visibleDoneCloud.length} tác vụ</span></span>
          <button class="btn-ghost btn-xs" type="button" data-clear-done-cloud>Xoá tất cả đã xong</button>
        </div>
        ${visibleDoneCloud.map((job) => renderCloudJobCardHtml(job, openDropdownKind, openDropdownFile)).join('')}
        <div class="done-cloud-foot">Hiển thị tối đa 3 mục gần nhất · Tự ẩn sau 24 giờ</div>
      </section>
    `
    : '';

  const nowMs = Date.now();
  const doneMap = buildRecentDoneTranslateMap(jobs);
  const recentMap = new Map(
    cachedItems.map((sub) => [sub.fileName, getRecentTranslateInfo(sub, doneMap, nowMs)]),
  );

  const reviewSubsRaw = cachedItems.filter((sub) => subPendingCount(sub) > 0);
  const cleanSubsRaw = cachedItems.filter((sub) => subPendingCount(sub) === 0);
  const reviewSubs = sortSubtitleItems(reviewSubsRaw, activitySort, recentMap, true);
  const cleanSubs = sortSubtitleItems(cleanSubsRaw, activitySort, recentMap, false);

  const totalPending = reviewSubs.reduce((acc, sub) => acc + subPendingCount(sub), 0);
  const reviewHtml = showTranslations && reviewSubs.length > 0
    ? `
      <section class="tier-section" data-section="review">
        <div class="group-head">
          <span class="group-title">Cần rà soát <span class="group-count">${reviewSubs.length} bản sub</span></span>
          <span class="group-meta">${totalPending} mục chưa duyệt</span>
        </div>
        <div class="library-list">${reviewSubs.map((sub) => renderSubLibraryCard(sub, openDropdownKind, openDropdownFile, recentMap.get(sub.fileName)?.text || '')).join('')}</div>
      </section>
    `
    : '';

  const libraryHtml = showTranslations && cleanSubs.length > 0
    ? `
      <section class="tier-section" data-section="sub-library">
        <div class="group-head">
          <span class="group-title">Thư viện phụ đề <span class="group-count">${cleanSubs.length} bản sub</span></span>
          <button type="button" class="btn-ghost btn-xs" data-open-sub-folder>Mở thư mục sub</button>
        </div>
        <div class="library-list">${cleanSubs.map((sub) => renderSubLibraryCard(sub, openDropdownKind, openDropdownFile, recentMap.get(sub.fileName)?.text || '')).join('')}</div>
      </section>
    `
    : '';

  const nextHtml = tier1Html + reviewHtml + tier2QueueHtml + tier2DoneHtml + libraryHtml;
  if (jobsList._lastRenderedHtml === nextHtml) return;
  jobsList._lastRenderedHtml = nextHtml;
  jobsList.innerHTML = nextHtml;
  TranslateQueue.syncProgressAnimations?.(jobsList);
  const reopened = jobsList.querySelector('.export-dropdown.open');
  if (reopened) positionDropdownMenu(reopened);
}

const RECENT_TRANSLATE_WINDOW_MS = 30 * 60 * 1000;

function subPendingCount(sub) {
  return (Number(sub?.mismatchCount) || 0)
    + (Number(sub?.duplicateCount) || 0)
    + (Number(sub?.noiseCount) || 0);
}

function buildRecentDoneTranslateMap(jobs = []) {
  const byVideo = new Map();
  const byVideoLang = new Map();
  for (const job of Array.isArray(jobs) ? jobs : []) {
    if (!job || (job.kind || 'cloud') !== 'translate' || job.status !== 'done' || !job.videoId) continue;
    const ts = Date.parse(String(job.updatedAt || job.createdAt || ''));
    if (!Number.isFinite(ts) || ts <= 0) continue;
    const prevVid = byVideo.get(job.videoId) || 0;
    if (ts > prevVid) byVideo.set(job.videoId, ts);
    const lang = String(job.targetLang || job.quality || '').trim().toLowerCase();
    if (lang) {
      const key = `${job.videoId}::${lang}`;
      const prevLang = byVideoLang.get(key) || 0;
      if (ts > prevLang) byVideoLang.set(key, ts);
    }
  }
  return { byVideo, byVideoLang };
}

function getRecentTranslateInfo(sub, doneMap, nowMs = Date.now()) {
  if (!sub || sub.isOldVersion || !sub.videoId) {
    return { isRecent: false, text: '', doneMs: 0 };
  }
  const lang = String(sub.targetLang || '').trim().toLowerCase();
  const langKey = lang ? `${sub.videoId}::${lang}` : '';
  const doneMs = (langKey && doneMap.byVideoLang.get(langKey)) || doneMap.byVideo.get(sub.videoId) || 0;
  if (!doneMs) {
    return { isRecent: false, text: '', doneMs: 0 };
  }
  const diffMs = nowMs - doneMs;
  if (diffMs > RECENT_TRANSLATE_WINDOW_MS || diffMs < -60000) {
    return { isRecent: false, text: '', doneMs };
  }
  const text = diffMs < 60000
    ? 'Vừa dịch xong'
    : `Vừa dịch xong · ${Math.min(30, Math.floor(diffMs / 60000))} phút trước`;
  return { isRecent: true, text, doneMs };
}

function sortSubtitleItems(subs = [], sort = 'newest', recentMap = new Map(), isReviewGroup = false) {
  const arr = [...subs];
  const getTs = (sub) => {
    const fileTs = Date.parse(String(sub?.updatedAt || ''));
    const jobTs = recentMap.get(sub?.fileName)?.doneMs || 0;
    return Math.max(Number.isFinite(fileTs) ? fileTs : 0, jobTs);
  };
  const getTitle = (sub) => String(sub?.title || sub?.fileName || '');
  const byTitleAsc = (a, b) => getTitle(a).localeCompare(getTitle(b), 'vi', { sensitivity: 'base' });

  arr.sort((a, b) => {
    const recA = Boolean(recentMap.get(a.fileName)?.isRecent);
    const recB = Boolean(recentMap.get(b.fileName)?.isRecent);
    if (recA !== recB) return recA ? -1 : 1;
    if (recA && recB) {
      const doneDiff = (recentMap.get(b.fileName)?.doneMs || 0) - (recentMap.get(a.fileName)?.doneMs || 0);
      if (doneDiff !== 0) return doneDiff;
    }

    if (sort === 'oldest') {
      const dt = getTs(a) - getTs(b);
      return dt !== 0 ? dt : byTitleAsc(a, b);
    }
    if (sort === 'name-asc') return byTitleAsc(a, b);
    if (sort === 'name-desc') return byTitleAsc(b, a);
    if (sort === 'status') {
      if (isReviewGroup) {
        const pd = subPendingCount(b) - subPendingCount(a);
        if (pd !== 0) return pd;
      } else {
        const oldDelta = Number(Boolean(a.isOldVersion)) - Number(Boolean(b.isOldVersion));
        if (oldDelta !== 0) return oldDelta;
      }
      const dt = getTs(b) - getTs(a);
      return dt !== 0 ? dt : byTitleAsc(a, b);
    }

    const dt = getTs(b) - getTs(a);
    if (dt !== 0) return dt;
    if (isReviewGroup) {
      const pd = subPendingCount(b) - subPendingCount(a);
      if (pd !== 0) return pd;
    }
    return byTitleAsc(a, b);
  });
  return arr;
}

const TQ_ICONS = {
  running: '<svg viewBox="0 0 20 20" fill="none" stroke="currentColor" stroke-width="1.6"><path d="M3 10a7 7 0 1 0 14 0 7 7 0 0 0-14 0Z" stroke-dasharray="34 10" stroke-linecap="round"/></svg>',
  queued: '<svg viewBox="0 0 20 20" fill="none" stroke="currentColor" stroke-width="1.6"><circle cx="10" cy="10" r="7"/><path d="M10 7v3.5l2 1.5"/></svg>',
  done: '<svg viewBox="0 0 20 20" fill="none" stroke="currentColor" stroke-width="1.6"><circle cx="10" cy="10" r="7"/><path d="m7 10 2 2 4-4.5"/></svg>',
  error: '<svg viewBox="0 0 20 20" fill="none" stroke="currentColor" stroke-width="1.6"><path d="M10 4 17 17H3Z"/><path d="M10 9v3.5M10 15h.01"/></svg>',
  cancelled: '<svg viewBox="0 0 20 20" fill="none" stroke="currentColor" stroke-width="1.6"><path d="M4 4l8 8M12 4l-8 8"/></svg>',
};

function renderTranslateSectionHtml(translateJobs = [], cachedItems = []) {
  if (!translateJobs.length) return '';
  const sorted = TranslateQueue.sortJobs(translateJobs, activitySort);
  const active = TranslateQueue.activeJob(sorted);
  const queued = TranslateQueue.queuedItems(translateJobs);
  if (!active && !queued.length && cachedItems.length) return '';
  const label = active ? 'Hàng chờ dịch' : 'Thư viện phụ đề';
  const hint = active
    ? `${queued.length} tệp đang chờ · job hiện tại chạy xong sẽ tự chuyển sang hàng chờ.`
    : `${sorted.length} phụ đề · sắp xếp hiển thị: ${TranslateQueue.sortLabel(activitySort)}`;
  const runningHtml = active ? renderTranslateBanner(active) : '';
  const sortMenu = TranslateQueue.SORTS.map((option) => {
    const selected = option.id === activitySort ? ' selected' : '';
    return `<button class="sort-option${selected}" type="button" data-sort="${option.id}"><span>${escapeHtml(option.label)}</span><svg viewBox="0 0 16 16" width="13" height="13" fill="none" stroke="currentColor" stroke-width="2"><path d="m3.5 8.5 3 3 6-7"/></svg></button>`;
  }).join('');

  let cardsHtml;
  if (activitySort === 'status') {
    cardsHtml = TranslateQueue.groupByStatus(sorted)
      .map((group) => `
        <div class="tq-group">
          <div class="tq-group-head"><span class="tq-group-title">${escapeHtml(group.label)}</span><span class="tq-group-count">${group.count}</span></div>
          ${group.items.map((job) => renderTranslateCard(job, cachedItems, translateJobs)).join('')}
        </div>`)
      .join('');
  } else {
    cardsHtml = sorted.map((job) => renderTranslateCard(job, cachedItems, translateJobs)).join('');
  }

  return `
    <section class="translate-section">
      ${runningHtml}
      <div class="tq-topline">
        <span class="tq-label">${escapeHtml(label)}</span>
        <div class="sort-wrap" data-sort-wrap>
          <button class="sort-btn" type="button" data-sort-toggle>
            <svg viewBox="0 0 16 16" width="14" height="14" fill="none" stroke="currentColor" stroke-width="1.5"><path d="M5 3v10M5 13 2.5 10.5M5 3 7.5 5.5M11 13V3M11 3 13.5 5.5M11 13 8.5 10.5"/></svg>
            Sắp xếp: ${escapeHtml(TranslateQueue.sortLabel(activitySort))}
          </button>
          <div class="sort-menu">${sortMenu}</div>
        </div>
      </div>
      <p class="tq-hint">${escapeHtml(hint)}</p>
      <div class="tq-cards">${cardsHtml}</div>
    </section>
  `;
}

function renderTranslateBanner(job) {
  const lang = TranslateQueue.langPair(job);
  const prog = TranslateQueue.progressInfo(job);
  const step = TranslateQueue.parseStep(job.stageText || '');
  const stepText = step ? `Đang dịch batch ${step.step}/${step.total}` : escapeHtml(job.stageText || 'Đang dịch…');
  const left = step ? `Bước ${step.step}/${step.total}` : (prog.hasPct ? `${prog.pct}%` : 'Đang xử lý…');
  const remaining = step && step.total > step.step ? `Còn ${step.total - step.step} batch` : '';
  const barInner = prog.hasPct
    ? `<span style="width:${prog.pct}%"></span>`
    : '<span class="indeterminate"></span>';
  return `
    <div class="running-banner" aria-live="polite">
      <div class="banner-top">
        <div class="spinner" aria-hidden="true"></div>
        <div class="banner-body">
          <div class="banner-eyebrow"><span class="live-dot"></span>Đang dịch</div>
          <p class="banner-file" title="${escapeHtml(job.title || job.url || '')}">${escapeHtml(job.title || job.url || '')}</p>
          <div class="banner-step"><span class="lang-chip">${escapeHtml(lang.source)} → ${escapeHtml(lang.target)}</span><span>${stepText}</span></div>
        </div>
        <button class="btn-ghost" type="button" data-cancel="${escapeHtml(job.id)}">Huỷ</button>
      </div>
      <div class="banner-progress">${barInner}</div>
      <div class="banner-foot"><span>${left}${prog.hasPct && step ? ` · ${prog.pct}%` : ''}</span><span>${remaining}</span></div>
    </div>
  `;
}

function renderTranslateCard(job, cachedItems = [], allJobs = []) {
  if (Array.isArray(job.phases) && Array.isArray(job.tracks) && job.status !== 'queued') {
    const rawTracks = job.tracks.filter((t) => ['ocr', 'translate', 'whisper'].includes(t.id));
    const ocrTrack = rawTracks.find((t) => t.id === 'ocr');
    const tracks = rawTracks.map((t) => {
      if (t.id === 'translate' && ocrTrack) {
        const ocrMs = Math.max(0, Number(ocrTrack.processedMs) || 0);
        return { ...t, processedMs: Math.min(Math.max(0, Number(t.processedMs) || 0), ocrMs) };
      }
      return t;
    });
    const failed = tracks.find((t) => t.state === 'error');
    const phase = job.phases.find((p) => p.status === 'active')?.id || job.phase || 'prepare';
    const steps = Array.isArray(job.steps) ? job.steps : null;
    const labels = {
      prepare: steps?.includes('diarization') && job.phases.find((p) => p.id === 'prepare')?.status === 'done' ? 'Chuẩn bị (Tách giọng)' : 'Chuẩn bị',
      process: tracks.length === 1 && tracks[0].id === 'whisper' ? 'Whisper 1 rãnh' : 'Nhận dạng & Dịch',
      complete: steps && !steps.includes('gap_fill_whisper') ? 'Ghi sub' : 'Hoàn thiện',
    };
    const names = { ocr: 'OCR', translate: 'Dịch', whisper: 'Whisper' };
    const time = (ms) => { const s = Math.floor(Math.max(0, Number(ms) || 0) / 1000); return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`; };
    const key = TranslateQueue.statusKey(job);
    const badge = key === 'cancelled' ? 'Đã huỷ' : failed ? `Lỗi ${names[failed.id]}` : key === 'error' ? 'Lỗi' : key === 'done' ? '✓ Hoàn tất' : labels[phase] || 'Đang xử lý';
    const cardTone = failed || key === 'error' ? 'error' : key === 'cancelled' ? 'cancelled' : key === 'done' ? 'done' : phase;
    const retry = key !== 'cancelled' && failed && ['ocr', 'translate'].includes(failed.id);
    const action = retry ? `<button class="btn-ghost btn-xs" data-retry="${escapeHtml(job.id)}" data-track="${failed.id}" ${retryPending.has(job.id) || key === 'running' ? 'disabled title="Chờ tác vụ dừng trước khi thử lại"' : ''}>↻ Thử lại ${names[failed.id]}</button>` : key === 'running' ? `<button class="btn-ghost btn-xs" data-cancel="${escapeHtml(job.id)}">Huỷ</button>` : key === 'cancelled' || key === 'error' ? `<button class="btn-ghost btn-xs" data-retry="${escapeHtml(job.id)}">↻ Chạy lại</button>` : '';
    const deleteAction = key === 'error' || key === 'cancelled' ? `<button class="btn-ghost btn-xs" data-delete="${escapeHtml(job.id)}">Xoá</button>` : '';
    const phases = ['prepare', 'process', 'complete'].map((id) => { const p = job.phases.find((item) => item.id === id); return `<span class="${p?.status === 'done' ? 'done' : p?.status === 'active' ? 'active' : ''}">${labels[id]}${p?.status === 'done' ? ' ✓' : ''}</span>`; }).join(' · ');
    const bars = tracks.map((t) => { const total = Number(t.totalMs); const pct = total > 0 ? Math.min(100, Math.max(0, (Number(t.processedMs) || 0) / total * 100)) : 0; return `<div class="translate-track ${t.id}${key === 'running' && t.state === 'running' ? ' progress-running' : ''}" role="progressbar" aria-label="${names[t.id]}" ${total > 0 ? `aria-valuenow="${Math.round(pct)}" aria-valuemin="0" aria-valuemax="100"` : ''}><span class="${t.state === 'error' ? 'error' : t.id}" style="width:${pct}%"></span></div>`; }).join('');
    const positions = tracks.map((t) => `${names[t.id]} ${time(t.processedMs)}${t.totalMs != null ? ` / ${time(t.totalMs)}` : ''}`).join(' · ');
    const providers = tracks.map((t) => job.providers?.[t.id]).filter(Boolean).join(' · ');
    const rightFoot = phase === 'prepare' && key === 'running' && Number(job.progress) > 0 ? `${Math.round(Number(job.progress))}%` : providers;
    const error = retryErrors.get(job.id) || failed?.error?.message || job.error;
    const exportSub = cachedItems.find((sub) => sub.videoId === job.videoId);
    const sourceInfo = typeof SubtitleSource !== 'undefined' ? SubtitleSource.inferJobSource(job, exportSub) : null;
    const sourcePillHtml = sourceInfo
      ? SubtitleSource.renderSourcePill({ source: sourceInfo.source, ocrEngine: sourceInfo.ocrEngine, inline: true })
      : '';
    const isDetailSelected = typeof detailCtrl !== 'undefined' && Boolean(detailCtrl?.state?.open && detailCtrl?.state?.activeJobId === job.id);
    const detailHint = `<span class="card-detail-affordance">${isDetailSelected ? 'Chi tiết •' : 'Chi tiết ›'}</span>`;
    return `<div class="translate-card ${cardTone}${isDetailSelected ? ' is-selected' : ''}" data-open-detail="${escapeHtml(job.id)}" role="button" tabindex="0" aria-pressed="${isDetailSelected}"><div class="translate-card-head"><span class="translate-card-badge">${escapeHtml(badge)}</span>${sourcePillHtml}<strong title="${escapeHtml(job.title || job.url || '')}">${escapeHtml(job.title || job.url || '')}</strong>${detailHint}${action}${deleteAction}</div><div class="translate-phases">${phases}</div>${phase === 'process' || failed || key === 'cancelled' ? bars : ''}${phase === 'prepare' && !failed && key === 'running' ? `<div class="translate-track ocr progress-running"><span class="ocr" style="width:${Math.min(100, Math.max(0, Number(job.progress) || 0))}%"></span></div>` : ''}<div class="translate-card-foot"><span>${key === 'cancelled' ? 'Đã dừng · ' : ''}${escapeHtml(phase === 'prepare' && key === 'running' ? (job.stageText || '') : (positions || job.stageText || ''))}</span><span>${escapeHtml(rightFoot)}</span></div>${job.configSnapshot?.ocrSuggestions && job.stageCode === 'analyzing_noise' ? '<div class="translate-card-foot">Đang phân tích nhiễu…</div>' : ''}${error ? `<div class="tq-error">${escapeHtml(error)}</div>` : ''}</div>`;
  }
  const key = TranslateQueue.statusKey(job);
  const meta = TranslateQueue.statusMeta(job);
  const lang = TranslateQueue.langPair(job);
  const prog = TranslateQueue.progressInfo(job);
  const step = TranslateQueue.parseStep(job.stageText || '');
  const title = job.title || job.url || '';
  const exportSub = cachedItems.find((sub) => sub.videoId === job.videoId);

  const time = key === 'queued'
    ? TranslateQueue.relativeTime(job.createdAt || job.updatedAt).replace(/ trước$/, '')
    : TranslateQueue.relativeTime(job.updatedAt || job.createdAt);

  const translatedStage = TranslateQueue.translateStageText(job, exportSub);
  const detail = key === 'queued'
    ? `#${TranslateQueue.queuePosition(job, allJobs)} · đã chờ ${time}`
    : key === 'running'
      ? (step ? `Bước ${step.step}/${step.total}` : escapeHtml(translatedStage || 'Đang dịch…'))
      : key === 'done'
        ? [translatedStage, time].filter(Boolean).map(escapeHtml).join(' · ')
        : time;

  let action = '';
  if (key === 'running') {
    action = `<button class="icon-btn" type="button" data-cancel="${escapeHtml(job.id)}" title="Huỷ"><svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5"><path d="M4 4l8 8M12 4l-8 8"/></svg></button>`;
  } else if (key === 'queued') {
    action = `<button class="icon-btn" type="button" data-delete="${escapeHtml(job.id)}" title="Bỏ khỏi hàng chờ"><svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5"><path d="M4 4l8 8M12 4l-8 8"/></svg></button>`;
  } else if (key === 'error' || key === 'cancelled') {
    const reason = TranslateQueue.retryReason(job, allJobs);
    const pending = retryPending.has(job.id);
    action = `<button class="icon-btn" type="button" data-retry="${escapeHtml(job.id)}" title="${escapeHtml(reason || (pending ? 'Đang thử lại' : 'Thử lại'))}" ${reason || pending ? 'disabled' : ''}><svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5"><path d="M5 3v10l8-5Z"/></svg></button><button class="btn-ghost btn-xs" data-delete="${escapeHtml(job.id)}">Xoá</button>`;
  } else if (key === 'done' && exportSub) {
    action = `<button class="icon-btn" type="button" data-export-sub="${escapeHtml(exportSub.fileName)}" data-export-mode="translated" ${typeof SubtitleStatus !== 'undefined' && !SubtitleStatus.canExport(exportSub) ? 'disabled aria-disabled="true" title="Chờ dịch xong"' : 'title="Export .srt"'}><svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5"><path d="M8 3v6M5.5 7 8 9.5 10.5 7M4 12.5h8"/></svg></button>`;
  }

  const progressHtml = key === 'running'
    ? `<div class="tq-progress">${prog.hasPct ? `<span style="width:${prog.pct}%"></span>` : '<span class="indeterminate"></span>'}</div>`
    : '';
  const error = retryErrors.get(job.id) || job.error;
  const errorHtml = (key === 'error' || key === 'cancelled') && error
    ? `<div class="tq-error">${escapeHtml(error)}</div>`
    : '';
  const tqSourceInfo = typeof SubtitleSource !== 'undefined' ? SubtitleSource.inferJobSource(job, exportSub) : null;
  const tqSourceHtml = tqSourceInfo
    ? SubtitleSource.renderSourcePill({ source: tqSourceInfo.source, ocrEngine: tqSourceInfo.ocrEngine, inline: true })
    : '';

  const isDetailSelected = typeof detailCtrl !== 'undefined' && Boolean(detailCtrl?.state?.open && detailCtrl?.state?.activeJobId === job.id);
  return `
    <div class="tq-card${key === 'running' ? ' is-running' : ''}${isDetailSelected ? ' is-selected' : ''}" data-open-detail="${escapeHtml(job.id)}" role="button" tabindex="0" aria-pressed="${isDetailSelected}">
      <div class="tq-head">
        <span class="tq-icon ${key}">${TQ_ICONS[key] || TQ_ICONS.error}</span>
        <div class="tq-main">
          <p class="tq-title" title="${escapeHtml(title)}">${escapeHtml(title)}</p>
          <div class="tq-meta">
            <span class="tq-badge ${meta.cls}">${escapeHtml(meta.label)}</span>
            ${tqSourceHtml}
            <span class="tq-lang">${escapeHtml(lang.source)} → ${escapeHtml(lang.target)}</span>
            <span>${detail}</span>
            <span class="card-detail-affordance">${isDetailSelected ? 'Chi tiết •' : 'Chi tiết ›'}</span>
          </div>
          ${progressHtml}
          ${errorHtml}
        </div>
        ${action}
      </div>
    </div>
  `;
}


function positionDropdownMenu(dropdownEl) {
  const menu = dropdownEl?.querySelector('.export-menu');
  const btn = dropdownEl?.querySelector('button');
  if (!menu || !btn) return;

  const btnRect = btn.getBoundingClientRect();
  const menuRect = menu.getBoundingClientRect();
  const mw = menuRect.width || 240;
  const mh = menuRect.height || 150;
  const margin = 8;
  const footerSafeBottom = window.innerHeight - 38;

  // Horizontal: align right edge with button right edge, clamped inside window
  let left = btnRect.right - mw;
  if (left < margin) left = margin;
  if (left + mw > window.innerWidth - margin) {
    left = Math.max(margin, window.innerWidth - mw - margin);
  }

  // Vertical: open downward if fits above footer, otherwise flip upward above button
  let top = btnRect.bottom + 4;
  if (top + mh > footerSafeBottom && btnRect.top - 4 - mh >= 44) {
    top = btnRect.top - mh - 4;
  } else if (top + mh > window.innerHeight - margin) {
    top = Math.max(margin, window.innerHeight - mh - margin);
  }

  menu.style.left = `${Math.round(left)}px`;
  menu.style.top = `${Math.round(top)}px`;
}

async function openDirectory(remotePath, allowFallback = true) {
  currentBrowsePath = remotePath;
  browserPathEl.textContent = remotePath;
  dirList.innerHTML = '<p class="empty">Đang tải thư mục...</p>';
  try {
    const dirs = await invoke('list_dirs', { path: remotePath });
    if (!dirs.length) {
      dirList.innerHTML = '<p class="empty">Không có thư mục con.</p>';
      return;
    }
    dirList.innerHTML = dirs
      .map(
        (name) =>
          `<button type="button" class="dir-item" data-dir="${escapeHtml(name)}">📁 ${escapeHtml(name)}</button>`,
      )
      .join('');
  } catch (err) {
    const msg = String(err);
    const rootPrefix = remotePath.includes(':') ? `${remotePath.split(':')[0]}:` : '';
    if (allowFallback && rootPrefix && remotePath !== rootPrefix && msg.includes('directory not found')) {
      return openDirectory(rootPrefix, false);
    }
    dirList.innerHTML = `<p class="job-error">${escapeHtml(msg)}</p>`;
  }
}

async function persistSettings() {
  if (!configHydrated) return;
  try {
    saveCurrentProviderInputs();
    const active = aiProfiles[currentAiProvider];
    await invoke('save_app_config', {
      patch: {
        rcloneRemote: remoteInput.value.trim(),
        groupByChannel: groupByChannelInput.checked,
        quality: qualitySelect.value,
        cookiesBrowser: cookiesSelect.value,
        aiProvider: currentAiProvider,
        aiBaseUrl: active.baseUrl,
        aiApiKey: active.apiKey,
        aiModel: active.model,
        aiProfiles,
        geminiThinkingBudget: Number(geminiThinkingSelect?.value ?? 0),
        targetLang: targetLangSelect.value,
        useWhisperFallback: whisperFallbackInput.checked,
        whisperModel: whisperModelSelect.value,
        whisperLanguage: whisperLangSelect.value,
        whisperMode: currentWhisperMode,
        whisperCloudProvider: whisperCloudProvider.value,
        whisperCloudBaseUrl: whisperCloudBaseUrlInput.value.trim(),
        whisperCloudApiKey: whisperCloudKeyInput.value.trim(),
        whisperCloudModel: whisperCloudModelInput.value.trim(),
        preferWhisperOverAutoCc: preferWhisperInput.checked,
        ocrMode: currentOcrMode,
        ocrRegion: ocrRegionSelect ? ocrRegionSelect.value : 'auto',
        ocrSuggestions: Boolean(ocrSuggestionsInput?.checked),
        ocrTranslateSigns: ocrSignsInput ? ocrSignsInput.checked : true,
        ocrSceneText: ocrSceneTextInput ? ocrSceneTextInput.checked : true,
        ocrFilterDecorativeSigns: ocrFilterDecorativeInput ? ocrFilterDecorativeInput.checked : true,
        preferOcrOverAutoCc: preferOcrInput ? preferOcrInput.checked : true,
        ocrGapFillWhisper: ocrGapFillInput ? ocrGapFillInput.checked : true,
        skipMusicWhisper: skipMusicWhisperInput.checked,
        yamnetSensitivity: currentYamnetSens,
        useSpeakerDiarization: speakerDiarizeInput.checked,
        ttsMode: currentTtsMode,
        vieneuModel: activeVieneuModel,
        vieneuVoice:
          vieneuVoiceSelect.value === '__add_custom__'
            ? lastValidVieneuVoice
            : vieneuVoiceSelect.value,
        vieneuRefAudio: vieneuRefAudioInput.value.trim(),
        customVoices,
      },
    });
    // Keys are in the secrets store now — drop them from memory and the DOM.
    for (const profile of Object.values(aiProfiles)) profile.apiKey = '';
    if (aiApiKeyInput.value) {
      aiApiKeyInput.value = '';
      aiApiKeyInput.placeholder = SAVED_KEY_PLACEHOLDER;
    }
    if (whisperCloudKeyInput.value) {
      whisperCloudKeyInput.value = '';
      whisperCloudKeyInput.placeholder = SAVED_KEY_PLACEHOLDER;
    }
    settingsMsg.textContent = '✓ Đã tự động lưu cài đặt';
    aiSettingsMsg.textContent = '✓ Settings auto-saved';
    clearTimeout(saveTimer);
    saveTimer = setTimeout(() => {
      settingsMsg.textContent = '';
      aiSettingsMsg.textContent = '';
    }, 2000);
  } catch (err) {
    settingsMsg.textContent = String(err);
  }
}

async function handleConnectDrive(triggerBtn) {
  connectHint.classList.remove('hidden');
  connectHint.textContent = 'Đang mở trình duyệt để đăng nhập Google Drive...';
  triggerBtn.disabled = true;
  try {
    await invoke('connect_gdrive', { remoteName: 'gdrive' });
    connectHint.textContent = 'Đã kết nối Google Drive!';
    await loadState();
  } catch (err) {
    connectHint.textContent = `Kết nối thất bại: ${err}`;
  } finally {
    triggerBtn.disabled = false;
  }
}

async function loadState() {
  try {
    const data = await invoke('get_dashboard_state');
    if (!data) return;
    if (data.appVersion && appVersionBadge) {
      appVersionBadge.textContent = `v${data.appVersion}`;
    }
    renderTools(data.tools);
    detectedRemotes = data.remotes || [];

    const hasRemote = detectedRemotes.length > 0;
    latestHasRemote = hasRemote;
    sidebarDriveStatus.textContent = hasRemote ? '● Đã kết nối' : '● Chưa kết nối';
    sidebarDriveStatus.classList.toggle('connected', hasRemote);
    setupBanner.classList.toggle('hidden', hasRemote);
    accountAvatar.classList.toggle('connected', hasRemote);
    if (backupSubsBtn) backupSubsBtn.disabled = !hasRemote;
    if (restoreSubsBtn) restoreSubsBtn.disabled = !hasRemote;
    if (syncDriveBtn) syncDriveBtn.disabled = !hasRemote && !syncProgressState;
    remotesText.textContent = hasRemote
      ? `Đã kết nối (${detectedRemotes.join(', ')})`
      : 'Chưa kết nối';
    connectDriveBtn.textContent = hasRemote ? 'Kết nối lại' : 'Kết nối';

    if (data.config) {
      latestServerHost = data.config.host || '127.0.0.1';
      latestServerPort = Number(data.serverPort || data.config.port) || 4873;
      serverAddress.textContent = `${latestServerHost}:${latestServerPort}`;
      latestMaxSubtitleBackups = Number(data.config.maxSubtitleBackups ?? 3) || 3;
      syncBackupLimitSegment(latestMaxSubtitleBackups);
      defaultSubtitleMode = data.config.subtitleMode === 'always' ? 'always' : 'skip';
      if (data.config.playerPrefs) latestPlayerPrefs = data.config.playerPrefs;
      applyTelegramEnabled(Boolean(data.config.telegramEnabled));
      if (quickSubtitleModeSelect && !quickSubOverridden && document.activeElement !== quickSubtitleModeSelect) {
        quickSubtitleModeSelect.value = defaultSubtitleMode;
      }
    }
    if (data.config && !configHydrated) {
      configHydrated = true;
      remoteInput.value = data.config.rcloneRemote || '';
      groupByChannelInput.checked = Boolean(data.config.groupByChannel);
      qualitySelect.value = data.config.quality || 'best';
      cookiesSelect.value = data.config.cookiesBrowser || '';
      if (data.config.aiProfiles) {
        aiProfiles = { ...aiProfiles, ...data.config.aiProfiles };
      }
      renderProviderFields(data.config.aiProvider || 'gemini');
      if (geminiThinkingSelect) {
        const tb = data.config.geminiThinkingBudget ?? 0;
        geminiThinkingSelect.value = String(tb);
      }
      targetLangSelect.value = data.config.targetLang || 'Vietnamese';
      whisperFallbackInput.checked = Boolean(data.config.useWhisperFallback);
      whisperModelSelect.value = data.config.whisperModel || 'small';
      whisperLangSelect.value = data.config.whisperLanguage || 'auto';
      renderWhisperMode(data.config.whisperMode || 'local');
      whisperCloudProvider.value = data.config.whisperCloudProvider || 'groq';
      whisperCloudBaseUrlInput.value = data.config.whisperCloudBaseUrl || 'https://api.groq.com/openai/v1';
      whisperCloudKeyInput.value = '';
      whisperCloudKeyInput.placeholder = data.config.whisperCloudHasKey ? SAVED_KEY_PLACEHOLDER : 'gsk_...';
      whisperCloudModelInput.value = data.config.whisperCloudModel || 'whisper-large-v3-turbo';
      preferWhisperInput.checked = Boolean(data.config.preferWhisperOverAutoCc);
      currentOcrMode = data.config.ocrMode || 'auto';
      if (ocrRegionSelect) ocrRegionSelect.value = data.config.ocrRegion || 'auto';
      if (ocrSuggestionsInput) ocrSuggestionsInput.checked = Boolean(data.config.ocrSuggestions);
      if (ocrSignsInput) ocrSignsInput.checked = data.config.ocrTranslateSigns !== false;
      if (ocrSceneTextInput) ocrSceneTextInput.checked = data.config.ocrSceneText !== false;
      if (ocrFilterDecorativeInput) ocrFilterDecorativeInput.checked = data.config.ocrFilterDecorativeSigns !== false;
      if (preferOcrInput) preferOcrInput.checked = data.config.preferOcrOverAutoCc !== false;
      if (ocrGapFillInput) ocrGapFillInput.checked = data.config.ocrGapFillWhisper !== false;
      skipMusicWhisperInput.checked = data.config.skipMusicWhisper !== false;
      renderYamnetSens(data.config.yamnetSensitivity || 'med');
      speakerDiarizeInput.checked = Boolean(data.config.useSpeakerDiarization);
      renderTtsMode(data.config.ttsMode || 'edge');
      activeVieneuModel = data.config.vieneuModel || 'v3turbo';
      customVoices = Array.isArray(data.config.customVoices) ? data.config.customVoices : [];
      renderCustomVoicesOptions();
      lastValidVieneuVoice = data.config.vieneuVoice || 'Ngọc Huyền';
      vieneuVoiceSelect.value = lastValidVieneuVoice;
      if (!vieneuVoiceSelect.value) {
        lastValidVieneuVoice = 'Ngọc Huyền';
        vieneuVoiceSelect.value = 'Ngọc Huyền';
      }
      vieneuRefAudioInput.value = data.config.vieneuRefAudio || '';
      updatePathPreview();
    }
    renderOcrUI(data.ocr);
    renderWhisperUI(data.whisper);
    renderVieneuUI(data.vieneu);
    if (data.vieneu) {
      latestVieneuInfo = {
        ...data.vieneu,
        customVoices: Array.isArray(data.config?.customVoices) ? data.config.customVoices : customVoices,
      };
    }

    latestSavedCount = data.savedCount || 0;
    latestLastSyncedAt = data.lastSyncedAt || null;
    latestDownloadDir = data.config?.downloadDir || '';
    latestSubtitlesDir = data.subtitlesDir || '';
    const storageDirEl = document.getElementById('backupStorageDir');
    if (storageDirEl && latestSubtitlesDir) {
      storageDirEl.textContent = compactSubtitlesDir(latestSubtitlesDir);
      storageDirEl.title = latestSubtitlesDir;
    }
    try {
      const [libItems, localMap] = await Promise.all([
        invoke('get_cloud_library'),
        invoke('check_local_downloads'),
      ]);
      if (Array.isArray(libItems)) latestLibraryItems = libItems;
      if (localMap && typeof localMap === 'object') latestLocalDownloads = localMap;
      const cloudItem = latestLibraryItems.find((item) => item && item.videoId && item.remotePath && !item.localPath && !latestLocalDownloads[item.videoId]);
      if (!data.qaIsolated && !streamWarmupStarted && cloudItem) {
        streamWarmupStarted = true;
        fetch(`http://${latestServerHost}:${latestServerPort}/stream/warmup`, {
          method: 'POST', headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ video_id: cloudItem.videoId }),
        }).then((response) => { if (!response.ok) streamWarmupStarted = false; }).catch(() => { streamWarmupStarted = false; });
      }
    } catch {
      // keep previous library state if background refresh fails
    }
    const lastSyncLabel = latestLastSyncedAt
      ? TranslateQueue.relativeTime(latestLastSyncedAt) || 'vừa xong'
      : '—';
    if (sidebarDriveSyncTime) {
      sidebarDriveSyncTime.textContent = `Đồng bộ: ${lastSyncLabel}`;
    }
    renderSyncBanner();

    renderSecretsBackend(data.secretsBackend);
    if (data.migratedKeys) {
      showToast(`✓ Đã chuyển ${data.migratedKeys} key vào kho an toàn`);
    }
    renderJobs(data.jobs, data.translations || []);
    if (detailCtrl) {
      detailCtrl.syncFromDashboard(data.jobs || [], data.translations || []);
      void pollDetailSnapshot();
    }
    if (typeof renderMediaWorkspaces === 'function') {
      renderMediaWorkspaces();
    }
  } catch (err) {
    sidebarDriveStatus.textContent = '● Đang kiểm tra';
    sidebarDriveStatus.classList.remove('connected');
    connectHint.classList.remove('hidden');
    connectHint.textContent = String(err);
  }
}

sysBtn.addEventListener('click', () => sysDrawer.classList.toggle('hidden'));
sidebarDriveStatus.addEventListener('click', () => switchTab('settings'));

provBtns.forEach((btn) => {
  btn.addEventListener('click', () => {
    saveCurrentProviderInputs();
    const prov = btn.dataset.prov;
    renderProviderFields(prov);
    persistSettings();
  });
});

[aiBaseUrlInput, aiApiKeyInput, aiModelInput].forEach((el) => el.addEventListener('change', persistSettings));

changeAiKeyBtn?.addEventListener('click', () => {
  aiApiKeyInput.value = '';
  aiApiKeyInput.placeholder = 'Paste API key...';
  aiApiKeyInput.focus();
});
changeWhisperKeyBtn?.addEventListener('click', () => {
  whisperCloudKeyInput.value = '';
  whisperCloudKeyInput.placeholder = 'gsk_...';
  whisperCloudKeyInput.focus();
});
async function deleteSavedKey(target, input) {
  if (!await window.__TAURI__.dialog.confirm('Xóa API key đã lưu? Không thể hoàn tác.', { title: 'Xác nhận xóa key', kind: 'warning' })) return;
  try {
    const hasKey = await invoke('delete_api_key', { target });
    if (target.startsWith('ai/')) {
      const profile = aiProfiles[target.slice(3)];
      if (profile) { profile.apiKey = ''; profile.hasKey = hasKey; }
    }
    if (target === 'whisper/cloud' || currentAiProvider === target.slice(3)) {
      input.value = '';
      input.placeholder = hasKey ? SAVED_KEY_PLACEHOLDER : target === 'whisper/cloud' ? 'gsk_...' : 'Paste API key...';
    }
    showToast('Đã xóa API key đã lưu. Key từ biến môi trường vẫn được sử dụng nếu có.');
  } catch (error) {
    showToast(`Không xóa được API key: ${error}`);
  }
}

document.getElementById('deleteAiKeyBtn')?.addEventListener('click', () => deleteSavedKey(`ai/${currentAiProvider}`, aiApiKeyInput));
document.getElementById('deleteWhisperKeyBtn')?.addEventListener('click', () => deleteSavedKey('whisper/cloud', whisperCloudKeyInput));

[targetLangSelect, geminiThinkingSelect, whisperLangSelect, whisperFallbackInput, preferWhisperInput, ocrRegionSelect, ocrSuggestionsInput, ocrSignsInput, ocrSceneTextInput, ocrFilterDecorativeInput, ocrGapFillInput, preferOcrInput, skipMusicWhisperInput, speakerDiarizeInput].filter(Boolean).forEach((el) => el.addEventListener('change', () => {
  renderYamnetSens(currentYamnetSens);
  renderOcrUI();
  persistSettings();
}));
quickSubtitleModeSelect?.addEventListener('change', () => {
  quickSubOverridden = quickSubtitleModeSelect.value !== defaultSubtitleMode;
});
ocrSuggestionsInput?.addEventListener('change', () => {
  renderJobs(latestJobs, latestTranslations);
});

ocrModeAutoBtn?.addEventListener('click', () => { currentOcrMode = 'auto'; renderOcrUI(); persistSettings(); });
ocrModeOnlyBtn?.addEventListener('click', () => { currentOcrMode = 'ocr_only'; renderOcrUI(); persistSettings(); });
ocrModeOffBtn?.addEventListener('click', () => { currentOcrMode = 'off'; renderOcrUI(); persistSettings(); });

ppocrDlBtn?.addEventListener('click', async () => {
  ocrMsg?.classList.add('hidden');
  ppocrDlBtn.disabled = true;
  ppocrDlBtn.textContent = 'Downloading...';
  try {
    const status = await invoke('download_ppocr_model_cmd');
    renderOcrUI(status);
  } catch (err) {
    if (ocrMsg) {
      ocrMsg.textContent = String(err);
      ocrMsg.classList.remove('hidden');
    }
  } finally {
    ppocrDlBtn.disabled = false;
    ppocrDlBtn.textContent = 'Download';
  }
});

ppocrRmBtn?.addEventListener('click', async () => {
  ocrMsg?.classList.add('hidden');
  ppocrRmBtn.disabled = true;
  try {
    const status = await invoke('remove_ppocr_model_cmd');
    renderOcrUI(status);
  } catch (err) {
    if (ocrMsg) {
      ocrMsg.textContent = String(err);
      ocrMsg.classList.remove('hidden');
    }
  } finally {
    ppocrRmBtn.disabled = false;
  }
});

wespeakerDlBtn?.addEventListener('click', async () => {
  whisperMsg.classList.add('hidden');
  wespeakerDlBtn.disabled = true;
  wespeakerDlBtn.textContent = 'Downloading...';
  try {
    const status = await invoke('download_wespeaker_model_cmd');
    renderWhisperUI(status);
  } catch (err) {
    whisperMsg.textContent = String(err);
    whisperMsg.classList.remove('hidden');
  } finally {
    wespeakerDlBtn.disabled = false;
    wespeakerDlBtn.textContent = 'Download';
  }
});

wespeakerRmBtn?.addEventListener('click', async () => {
  whisperMsg.classList.add('hidden');
  wespeakerRmBtn.disabled = true;
  try {
    const status = await invoke('remove_wespeaker_model_cmd');
    renderWhisperUI(status);
  } catch (err) {
    whisperMsg.textContent = String(err);
    whisperMsg.classList.remove('hidden');
  } finally {
    wespeakerRmBtn.disabled = false;
  }
});

yamnetSensLowBtn?.addEventListener('click', () => { renderYamnetSens('low'); persistSettings(); });
yamnetSensMedBtn?.addEventListener('click', () => { renderYamnetSens('med'); persistSettings(); });
yamnetSensHighBtn?.addEventListener('click', () => { renderYamnetSens('high'); persistSettings(); });

yamnetDlBtn?.addEventListener('click', async () => {
  whisperMsg.classList.add('hidden');
  yamnetDlBtn.disabled = true;
  yamnetDlBtn.textContent = 'Downloading...';
  try {
    const status = await invoke('download_yamnet_model_cmd');
    renderWhisperUI(status);
  } catch (err) {
    whisperMsg.textContent = String(err);
    whisperMsg.classList.remove('hidden');
  } finally {
    yamnetDlBtn.disabled = false;
    yamnetDlBtn.textContent = 'Download';
  }
});

yamnetRmBtn?.addEventListener('click', async () => {
  whisperMsg.classList.add('hidden');
  yamnetRmBtn.disabled = true;
  try {
    const status = await invoke('remove_yamnet_model_cmd');
    renderWhisperUI(status);
  } catch (err) {
    whisperMsg.textContent = String(err);
    whisperMsg.classList.remove('hidden');
  } finally {
    yamnetRmBtn.disabled = false;
  }
});
[whisperCloudKeyInput, whisperCloudModelInput, whisperCloudBaseUrlInput].forEach((el) => el.addEventListener('change', persistSettings));

whisperModeLocalBtn.addEventListener('click', () => {
  renderWhisperMode('local');
  persistSettings();
});

whisperModeCloudBtn.addEventListener('click', () => {
  renderWhisperMode('cloud');
  persistSettings();
});

whisperCloudProvider.addEventListener('change', () => {
  const p = whisperCloudProvider.value;
  if (p === 'groq') {
    whisperCloudBaseUrlInput.value = 'https://api.groq.com/openai/v1';
    whisperCloudModelInput.value = 'whisper-large-v3-turbo';
  } else if (p === 'openai') {
    whisperCloudBaseUrlInput.value = 'https://api.openai.com/v1';
    whisperCloudModelInput.value = 'whisper-1';
  }
  persistSettings();
});

testWhisperCloudBtn.addEventListener('click', async () => {
  whisperCloudTestMsg.textContent = 'Testing...';
  whisperCloudTestMsg.className = 'muted';
  await persistSettings();
  try {
    const msg = await invoke('test_whisper_cloud');
    whisperCloudTestMsg.textContent = `✓ ${msg}`;
    whisperCloudTestMsg.className = 'tool-ok';
  } catch (err) {
    whisperCloudTestMsg.textContent = String(err);
    whisperCloudTestMsg.className = 'error-text';
  }
});

whisperModelSelect.addEventListener('change', () => {
  renderWhisperUI();
  persistSettings();
});

whisperCliInstallBtn.addEventListener('click', async () => {
  whisperMsg.classList.add('hidden');
  whisperCliInstallBtn.disabled = true;
  whisperCliInstallBtn.textContent = 'Installing...';
  try {
    const status = await invoke('install_whisper_cli_cmd');
    renderWhisperUI(status);
  } catch (err) {
    whisperMsg.textContent = String(err);
    whisperMsg.classList.remove('hidden');
  } finally {
    whisperCliInstallBtn.disabled = false;
    whisperCliInstallBtn.textContent = 'Install';
  }
});

whisperCliRemoveBtn.addEventListener('click', async () => {
  whisperMsg.classList.add('hidden');
  whisperCliRemoveBtn.disabled = true;
  try {
    const status = await invoke('remove_whisper_cli_cmd');
    renderWhisperUI(status);
  } catch (err) {
    whisperMsg.textContent = String(err);
    whisperMsg.classList.remove('hidden');
  } finally {
    whisperCliRemoveBtn.disabled = false;
  }
});

whisperModelDlBtn.addEventListener('click', async () => {
  const modelName = whisperModelSelect.value;
  whisperMsg.classList.add('hidden');
  whisperModelDlBtn.disabled = true;
  whisperModelDlBtn.textContent = 'Downloading...';
  try {
    const status = await invoke('download_whisper_model_cmd', { modelName });
    renderWhisperUI(status);
  } catch (err) {
    whisperMsg.textContent = String(err);
    whisperMsg.classList.remove('hidden');
  } finally {
    whisperModelDlBtn.disabled = false;
    whisperModelDlBtn.textContent = 'Download';
  }
});

whisperModelRmBtn.addEventListener('click', async () => {
  const modelName = whisperModelSelect.value;
  whisperMsg.classList.add('hidden');
  whisperModelRmBtn.disabled = true;
  try {
    const status = await invoke('remove_whisper_model_cmd', { modelName });
    renderWhisperUI(status);
  } catch (err) {
    whisperMsg.textContent = String(err);
    whisperMsg.classList.remove('hidden');
  } finally {
    whisperModelRmBtn.disabled = false;
  }
});

ttsModeEdgeBtn.addEventListener('click', () => {
  renderTtsMode('edge');
  persistSettings();
});

ttsModeLocalBtn.addEventListener('click', () => {
  renderTtsMode('vieneu');
  persistSettings();
});

vieneuVoiceSelect.addEventListener('change', () => {
  if (vieneuVoiceSelect.value === '__add_custom__') {
    vieneuCustomNameInput.value = '';
    vieneuRefAudioInput.value = '';
    renderVieneuUI();
    vieneuCustomNameInput.focus();
    return;
  }
  lastValidVieneuVoice = vieneuVoiceSelect.value;
  renderVieneuUI();
  persistSettings();
});

if (vieneuSaveCustomBtn) {
  vieneuSaveCustomBtn.addEventListener('click', async () => {
    vieneuMsg.classList.add('hidden');
    const name = (vieneuCustomNameInput.value || '').trim();
    const refAudio = (vieneuRefAudioInput.value || '').trim();
    if (!name) {
      vieneuMsg.textContent = 'Vui lòng nhập tên cho Custom Voice.';
      vieneuMsg.classList.remove('hidden');
      return;
    }
    if (!refAudio) {
      vieneuMsg.textContent = 'Vui lòng kéo thả hoặc chọn file audio mẫu (3–8s).';
      vieneuMsg.classList.remove('hidden');
      return;
    }
    const id = `${Date.now().toString(36)}`;
    customVoices.push({ id, name, refAudio });
    renderCustomVoicesOptions();
    lastValidVieneuVoice = `custom:${id}`;
    vieneuVoiceSelect.value = lastValidVieneuVoice;
    renderVieneuUI();
    await persistSettings();
  });
}

if (vieneuCancelCustomBtn) {
  vieneuCancelCustomBtn.addEventListener('click', () => {
    vieneuMsg.classList.add('hidden');
    vieneuVoiceSelect.value = lastValidVieneuVoice;
    renderVieneuUI();
  });
}

if (vieneuDelVoiceBtn) {
  vieneuDelVoiceBtn.addEventListener('click', async () => {
    const val = vieneuVoiceSelect.value;
    if (!val.startsWith('custom:')) return;
    const cid = val.slice('custom:'.length);
    customVoices = customVoices.filter((v) => v.id !== cid);
    renderCustomVoicesOptions();
    lastValidVieneuVoice = 'Ngọc Huyền';
    vieneuVoiceSelect.value = 'Ngọc Huyền';
    renderVieneuUI();
    await persistSettings();
  });
}

if (vieneuSidecarBadge) {
  vieneuSidecarBadge.addEventListener('click', async () => {
    if (!vieneuSidecarBadge.textContent.includes('Ready')) return;
    try {
      const status = await invoke('stop_vieneu_sidecar_cmd');
      renderVieneuUI(status);
    } catch {}
  });
}

vieneuRefAudioInput.addEventListener('change', persistSettings);

if (vieneuBrowseAudioBtn) {
  vieneuBrowseAudioBtn.addEventListener('click', async () => {
    try {
      const picked = await invoke('pick_audio_file_cmd');
      if (picked) {
        vieneuRefAudioInput.value = picked;
        persistSettings();
      }
    } catch (err) {
      vieneuMsg.textContent = String(err);
      vieneuMsg.classList.remove('hidden');
    }
  });
}

if (window.__TAURI__?.event?.listen) {
  window.__TAURI__.event.listen('tauri://drag-enter', () => {
    if (vieneuVoiceSelect.value === '__add_custom__' && !ttsLocalPanel.classList.contains('hidden')) {
      vieneuRefAudioInput.style.borderColor = '#3b82f6';
    }
  });
  window.__TAURI__.event.listen('tauri://drag-leave', () => {
    vieneuRefAudioInput.style.borderColor = '';
  });
  window.__TAURI__.event.listen('tauri://drag-drop', (event) => {
    vieneuRefAudioInput.style.borderColor = '';
    if (vieneuVoiceSelect.value !== '__add_custom__' || ttsLocalPanel.classList.contains('hidden')) return;
    const paths = event?.payload?.paths;
    if (Array.isArray(paths) && paths.length > 0) {
      const audioPath = paths.find((p) => /\.(wav|mp3|m4a|aac|flac|ogg)$/i.test(p)) || paths[0];
      if (audioPath) {
        vieneuRefAudioInput.value = audioPath;
      }
    }
  });
}

let vieneuPreviewAudio = null;
vieneuTestVoiceBtn.addEventListener('click', async () => {
  if (vieneuPreviewAudio && !vieneuPreviewAudio.paused) {
    vieneuPreviewAudio.pause();
    vieneuPreviewAudio = null;
    vieneuTestVoiceBtn.textContent = '▶ Test';
    return;
  }
  vieneuMsg.classList.add('hidden');
  vieneuTestVoiceBtn.disabled = true;
  vieneuTestVoiceBtn.textContent = 'Loading...';
  try {
    await persistSettings();
    const voice = vieneuVoiceSelect.value || 'Ngọc Huyền';
    const sample = 'Xin chào, đây là giọng đọc thử của VieNeu TTS trên YT Cloud Saver.';
    const url = `http://127.0.0.1:4873/tts?voice=${encodeURIComponent(`vieneu:${voice}`)}&text=${encodeURIComponent(sample)}`;
    const resp = await fetch(url);
    if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
    const blob = await resp.blob();
    const objUrl = URL.createObjectURL(blob);
    const audio = new Audio(objUrl);
    vieneuPreviewAudio = audio;
    vieneuTestVoiceBtn.textContent = '■ Stop';
    audio.onended = () => {
      URL.revokeObjectURL(objUrl);
      if (vieneuPreviewAudio === audio) vieneuPreviewAudio = null;
      vieneuTestVoiceBtn.textContent = '▶ Test';
    };
    audio.onerror = () => {
      URL.revokeObjectURL(objUrl);
      if (vieneuPreviewAudio === audio) vieneuPreviewAudio = null;
      vieneuTestVoiceBtn.textContent = '▶ Test';
    };
    await audio.play();
  } catch (err) {
    vieneuMsg.textContent = `Test voice failed: ${err}`;
    vieneuMsg.classList.remove('hidden');
    vieneuTestVoiceBtn.textContent = '▶ Test';
  } finally {
    renderVieneuUI();
  }
});

vieneuInstallBtn.addEventListener('click', async () => {
  vieneuMsg.classList.add('hidden');
  vieneuInstallBtn.disabled = true;
  vieneuInstallBtn.textContent = 'Installing...';
  try {
    const status = await invoke('install_vieneu_runtime_cmd');
    renderVieneuUI(status);
  } catch (err) {
    vieneuMsg.textContent = String(err);
    vieneuMsg.classList.remove('hidden');
  } finally {
    vieneuInstallBtn.disabled = false;
    vieneuInstallBtn.textContent = 'Install';
  }
});

vieneuRemoveBtn.addEventListener('click', async () => {
  vieneuMsg.classList.add('hidden');
  vieneuRemoveBtn.disabled = true;
  try {
    const status = await invoke('remove_vieneu_runtime_cmd');
    renderVieneuUI(status);
  } catch (err) {
    vieneuMsg.textContent = String(err);
    vieneuMsg.classList.remove('hidden');
  } finally {
    vieneuRemoveBtn.disabled = false;
  }
});

vieneuVariantList.addEventListener('click', async (e) => {
  const dlId = e.target.getAttribute('data-vn-dl');
  const useId = e.target.getAttribute('data-vn-use');
  const rmId = e.target.getAttribute('data-vn-rm');
  if (useId) {
    activeVieneuModel = useId;
    renderVieneuUI();
    persistSettings();
    return;
  }
  if (dlId) {
    vieneuMsg.classList.add('hidden');
    downloadingVieneuModel = dlId;
    renderVieneuUI();
    try {
      const status = await invoke('download_vieneu_model_cmd', { modelName: dlId });
      activeVieneuModel = dlId;
      downloadingVieneuModel = '';
      renderVieneuUI(status);
      persistSettings();
    } catch (err) {
      downloadingVieneuModel = '';
      renderVieneuUI();
      vieneuMsg.textContent = String(err);
      vieneuMsg.classList.remove('hidden');
    }
    return;
  }
  if (rmId) {
    vieneuMsg.classList.add('hidden');
    try {
      const status = await invoke('remove_vieneu_model_cmd', { modelName: rmId });
      if (activeVieneuModel === rmId && status.downloadedModels?.length) {
        activeVieneuModel = status.downloadedModels[0];
        persistSettings();
      }
      renderVieneuUI(status);
    } catch (err) {
      vieneuMsg.textContent = String(err);
      vieneuMsg.classList.remove('hidden');
    }
  }
});

fetchModelsBtn.addEventListener('click', async () => {
  await persistSettings();
  aiTestMsg.classList.remove('hidden');
  aiTestMsg.textContent = 'Fetching available models...';
  fetchModelsBtn.disabled = true;
  try {
    const models = await invoke('list_ai_models_cmd');
    aiModelLists[currentAiProvider] = models || [];
    renderProviderModelsDropdown(currentAiProvider);
    aiTestMsg.textContent = `Loaded ${models.length} models — pick one from the dropdown below.`;
  } catch (err) {
    aiTestMsg.textContent = `✗ ${err}`;
  } finally {
    fetchModelsBtn.disabled = false;
  }
});

aiModelSelect.addEventListener('change', () => {
  if (aiModelSelect.value) {
    aiModelInput.value = aiModelSelect.value;
    persistSettings();
  }
});

testAiBtn.addEventListener('click', async () => {
  await persistSettings();
  aiTestMsg.classList.remove('hidden');
  aiTestMsg.textContent = 'Testing connection...';
  testAiBtn.disabled = true;
  try {
    const res = await invoke('test_ai_connection');
    aiTestMsg.textContent = `✓ Connected (${res})`;
  } catch (err) {
    aiTestMsg.textContent = `✗ ${err}`;
  } finally {
    testAiBtn.disabled = false;
  }
});

bannerConnectBtn.addEventListener('click', () => handleConnectDrive(bannerConnectBtn));
connectDriveBtn.addEventListener('click', () => handleConnectDrive(connectDriveBtn));

function closeSyncMoreMenu() {
  if (!syncMoreMenu || !syncMoreBtn) return;
  syncMoreMenu.classList.add('hidden');
  syncMoreBtn.classList.remove('is-open');
  syncMoreBtn.setAttribute('aria-expanded', 'false');
}

const sortToggleBtn = toolbarSortWrap?.querySelector('[data-sort-toggle]') || null;
function setSortMenuOpen(open) {
  if (!toolbarSortWrap) return;
  toolbarSortWrap.classList.toggle('open', open);
  sortToggleBtn?.setAttribute('aria-expanded', open ? 'true' : 'false');
}

async function runSyncDrive() {
  if (!syncDriveBtn || syncDriveBtn.disabled) return;
  const prevCloudIds = latestLibraryItems.filter((i) => i.remotePath).map((i) => i.videoId);
  syncDriveBtn.disabled = true;
  syncDriveBtn.textContent = 'Đang đồng bộ…';
  syncErrorInfo = null;
  syncDiffText = '';
  syncCancelledByUi = false;
  syncProgressState = { done: 0, total: 2 };
  renderSyncBanner();
  try {
    const res = await invoke('sync_cloud_ids');
    if (syncCancelledByUi) return;
    syncProgressState = null;
    const nextIds = Array.isArray(res?.ids) ? res.ids : [];
    const diff = CloudLibrary.computeSyncDiff(prevCloudIds, nextIds);
    syncDiffText = diff.text;
    await loadState();
  } catch (err) {
    if (syncCancelledByUi) return;
    syncProgressState = null;
    syncErrorInfo = CloudLibrary.classifySyncError(err);
    renderSyncBanner();
  } finally {
    syncDriveBtn.disabled = !latestHasRemote;
    syncDriveBtn.textContent = '↻ Đồng bộ';
  }
}

async function runBackupSubs() {
  closeSyncMoreMenu();
  if (!backupSubsBtn || backupSubsBtn.disabled) return;
  backupSubsBtn.disabled = true;
  try {
    const count = await invoke('backup_subtitles_cloud');
    activityHint.classList.remove('hidden');
    activityHint.textContent = `Đã sao lưu ${count} tệp phụ đề lên Google Drive (_ytcs_subtitles).`;
  } catch (err) {
    activityHint.classList.remove('hidden');
    activityHint.textContent = `Sao lưu thất bại: ${err}`;
  } finally {
    backupSubsBtn.disabled = !latestHasRemote;
  }
}

async function runRestoreSubs() {
  closeSyncMoreMenu();
  if (!restoreSubsBtn || restoreSubsBtn.disabled) return;
  restoreSubsBtn.disabled = true;
  try {
    const total = await invoke('restore_subtitles_cloud');
    activityHint.classList.remove('hidden');
    activityHint.textContent = `Đã khôi phục phụ đề từ Drive (${total} tệp cục bộ).`;
    await loadState();
  } catch (err) {
    activityHint.classList.remove('hidden');
    activityHint.textContent = `Khôi phục thất bại: ${err}`;
  } finally {
    restoreSubsBtn.disabled = !latestHasRemote;
  }
}

syncDriveBtn?.addEventListener('click', runSyncDrive);
backupSubsBtn?.addEventListener('click', runBackupSubs);
restoreSubsBtn?.addEventListener('click', runRestoreSubs);

syncMoreBtn?.addEventListener('click', (e) => {
  e.stopPropagation();
  if (!syncMoreMenu) return;
  const willOpen = syncMoreMenu.classList.contains('hidden');
  syncMoreMenu.classList.toggle('hidden', !willOpen);
  syncMoreBtn.classList.toggle('is-open', willOpen);
  syncMoreBtn.setAttribute('aria-expanded', willOpen ? 'true' : 'false');
});

openSubFolderMenuBtn?.addEventListener('click', async () => {
  closeSyncMoreMenu();
  try {
    await invoke('open_subtitles_folder');
  } catch (err) {
    activityHint.classList.remove('hidden');
    activityHint.textContent = `Không thể mở thư mục sub: ${err}`;
  }
});

toolbarSortWrap?.addEventListener('click', (e) => {
  const sortToggle = e.target.closest('[data-sort-toggle]');
  if (sortToggle) {
    e.stopPropagation();
    setSortMenuOpen(!toolbarSortWrap.classList.contains('open'));
    return;
  }
  const sortOption = e.target.closest('[data-sort]');
  if (sortOption) {
    activitySort = sortOption.getAttribute('data-sort') || 'newest';
    setSortMenuOpen(false);
    renderJobs(latestJobs, latestTranslations);
    sortToggleBtn?.focus();
  }
});

quickUrlInput.addEventListener('input', () => {
  quickUrlInput.setAttribute('aria-invalid', 'false');
  quickSaveError.classList.add('hidden');
});

quickSaveForm.addEventListener('submit', async (e) => {
  e.preventDefault();
  quickSaveError.classList.add('hidden');
  quickUrlInput.setAttribute('aria-invalid', 'false');
  const url = quickUrlInput.value.trim();
  if (!url) return;

  quickSaveBtn.disabled = true;
  const chosenMode = quickSubtitleModeSelect ? quickSubtitleModeSelect.value : defaultSubtitleMode;
  try {
    await invoke('save_url', { url, subtitleMode: chosenMode });
    quickUrlInput.value = '';
    quickSubOverridden = false;
    if (quickSubtitleModeSelect) quickSubtitleModeSelect.value = defaultSubtitleMode;
    await loadState();
  } catch (err) {
    quickUrlInput.setAttribute('aria-invalid', 'true');
    quickSaveError.textContent = String(err);
    quickSaveError.classList.remove('hidden');
  } finally {
    quickSaveBtn.disabled = false;
  }
});

browseBtn.addEventListener('click', async () => {
  const willShow = browserBox.classList.contains('hidden');
  browserBox.classList.toggle('hidden', !willShow);
  if (willShow) {
    const startPath = remoteInput.value.trim() || detectedRemotes[0] || 'gdrive:';
    await openDirectory(startPath);
  }
});

upDirBtn.addEventListener('click', () => openDirectory(parentRemote(currentBrowsePath)));

useDirBtn.addEventListener('click', async () => {
  remoteInput.value = currentBrowsePath;
  updatePathPreview();
  browserBox.classList.add('hidden');
  await persistSettings();
});

dirList.addEventListener('click', (e) => {
  const dirName = e.target.getAttribute('data-dir');
  if (dirName) openDirectory(joinRemote(currentBrowsePath, dirName));
});

createDirBtn.addEventListener('click', async () => {
  const name = newDirInput.value.trim();
  if (!name) return;
  try {
    await invoke('create_dir', { path: joinRemote(currentBrowsePath, name) });
    newDirInput.value = '';
    await openDirectory(currentBrowsePath);
  } catch (err) {
    dirList.innerHTML = `<p class="job-error">${escapeHtml(err)}</p>`;
  }
});

remoteInput.addEventListener('input', updatePathPreview);
remoteInput.addEventListener('change', persistSettings);
groupByChannelInput.addEventListener('change', () => {
  updatePathPreview();
  persistSettings();
});
qualitySelect.addEventListener('change', persistSettings);
cookiesSelect.addEventListener('change', persistSettings);

installToolsBtn.addEventListener('click', async () => {
  installToolsBtn.disabled = updateToolsBtn.disabled = true;
  installToolsBtn.textContent = 'Downloading...';
  try {
    await invoke('download_missing_tools');
    await loadState();
  } catch (err) {
    connectHint.classList.remove('hidden');
    connectHint.textContent = `Tool download failed: ${err}`;
  } finally {
    installToolsBtn.disabled = updateToolsBtn.disabled = false;
    installToolsBtn.textContent = 'Tải công cụ còn thiếu';
  }
});

updateToolsBtn.addEventListener('click', async () => {
  installToolsBtn.disabled = updateToolsBtn.disabled = true;
  updateToolsBtn.textContent = 'Đang cập nhật…';
  try {
    const labels = { updated: '✓ Đã cập nhật', skipped: '– Bỏ qua', failed: '✗ Lỗi' };
    const results = await invoke('update_tools_cmd');
    showToast(results.map((r) => `${labels[r.state]} ${r.name}: ${r.detail}`).join('\n'), 15000);
    await loadState();
  } catch (err) {
    showToast(`✗ Không cập nhật được công cụ: ${err}`, 15000);
  } finally {
    installToolsBtn.disabled = updateToolsBtn.disabled = false;
    updateToolsBtn.textContent = 'Cập nhật công cụ';
    if (document.activeElement === document.body) updateToolsBtn.focus();
  }
});

openExtFolderBtn.addEventListener('click', async () => {
  guideError.classList.add('hidden');
  try {
    await invoke('open_extension_folder');
  } catch (err) {
    guideError.textContent = String(err);
    guideError.classList.remove('hidden');
  }
});

openChromeExtBtn.addEventListener('click', async () => {
  guideError.classList.add('hidden');
  try {
    await invoke('open_chrome_extensions');
  } catch (err) {
    guideError.textContent = String(err);
    guideError.classList.remove('hidden');
  }
});

fltBtns.forEach((btn) => {
  btn.addEventListener('click', () => {
    const nextFilter = btn.dataset.filter;
    if (nextFilter === activityFilter) return;
    activityFilter = nextFilter;
    armedSubDeleteFile = null;
    setSortMenuOpen(false);
    if (typeof AppTooltip !== 'undefined') AppTooltip.hide();
    fltBtns.forEach((b) => b.classList.toggle('active', b === btn));
    jobsList.scrollTop = 0;
    renderJobs(latestJobs, latestTranslations);
  });
});

jobsList.addEventListener('input', (e) => {
  if (e.target && e.target.id === 'libSearchInput') {
    librarySearchQuery = e.target.value;
    libraryPageLimit = 20;
    const clearBtn = document.getElementById('libSearchClearBtn');
    if (clearBtn) clearBtn.classList.toggle('hidden', !librarySearchQuery);
    renderCloudLibraryListOnly();
  }
});

jobsList.addEventListener('click', async (e) => {
  const target = e.target;
  if (target.closest('[data-cloud-settings]')) {
    switchTab('settings');
    return;
  }
  const libSortToggle = target.closest('[data-lib-sort-toggle]');
  if (libSortToggle) {
    e.stopPropagation();
    const wrap = libSortToggle.closest('[data-sort-wrap]');
    const wasOpen = wrap?.classList.contains('open');
    jobsList.querySelectorAll('[data-sort-wrap].open').forEach((el) => el.classList.remove('open'));
    if (wrap && !wasOpen) wrap.classList.add('open');
    return;
  }
  const libSortOption = target.closest('[data-lib-sort]');
  if (libSortOption) {
    librarySort = libSortOption.getAttribute('data-lib-sort') || 'newest';
    jobsList.querySelectorAll('[data-sort-wrap].open').forEach((el) => el.classList.remove('open'));
    renderCloudLibraryView();
    return;
  }
  if (target.closest('[data-lib-clear-search]')) {
    librarySearchQuery = '';
    libraryPageLimit = 20;
    const input = document.getElementById('libSearchInput');
    if (input) input.value = '';
    renderCloudLibraryView();
    return;
  }
  if (target.closest('[data-lib-more-page]')) {
    libraryPageLimit += 20;
    renderCloudLibraryListOnly();
    return;
  }
  const dlStartBtn = target.closest('[data-dl-start]');
  if (dlStartBtn) {
    await startCloudDownload(dlStartBtn.getAttribute('data-dl-start'));
    return;
  }
  const dlPickBtn = target.closest('[data-dl-pick], [data-dl-pick-other]');
  if (dlPickBtn) {
    jobsList.querySelectorAll('.export-dropdown.open').forEach((el) => el.classList.remove('open'));
    const vid = dlPickBtn.getAttribute('data-dl-pick') || dlPickBtn.getAttribute('data-dl-pick-other');
    if (vid) await pickAndDownload(vid);
    return;
  }
  const dlCancelBtn = target.closest('[data-dl-cancel]');
  if (dlCancelBtn) {
    const vid = dlCancelBtn.getAttribute('data-dl-cancel');
    if (vid) await invoke('cancel_cloud_download', { videoId: vid });
    activeCloudDownloads.delete(vid);
    renderCloudLibraryListOnly();
    return;
  }
  const dlResolveBtn = target.closest('[data-dl-resolve]');
  if (dlResolveBtn) {
    const vid = dlResolveBtn.getAttribute('data-vid');
    const policy = dlResolveBtn.getAttribute('data-dl-resolve');
    if (vid && policy) await resolveCloudConflict(vid, policy);
    return;
  }
  const dlRevealBtn = target.closest('[data-dl-reveal]');
  if (dlRevealBtn) {
    try {
      await invoke('reveal_in_finder', { path: dlRevealBtn.getAttribute('data-dl-reveal') });
    } catch (err) {
      showToast(`Không mở được Finder: ${err}`);
    }
    return;
  }
  const dlCopyPathBtn = target.closest('[data-dl-copy-path]');
  if (dlCopyPathBtn) {
    jobsList.querySelectorAll('.export-dropdown.open').forEach((el) => el.classList.remove('open'));
    const p = dlCopyPathBtn.getAttribute('data-dl-copy-path');
    if (p && navigator.clipboard) {
      await navigator.clipboard.writeText(p);
      showToast('✓ Đã sao chép đường dẫn');
    }
    return;
  }
  const dlDeleteLocalBtn = target.closest('[data-dl-delete-local]');
  if (dlDeleteLocalBtn) {
    jobsList.querySelectorAll('.export-dropdown.open').forEach((el) => el.classList.remove('open'));
    const vid = dlDeleteLocalBtn.getAttribute('data-dl-delete-local');
    const p = dlDeleteLocalBtn.getAttribute('data-local-path');
    try {
      await invoke('delete_local_file', { path: p });
      if (vid) {
        delete latestLocalDownloads[vid];
        cloudDownloadOutcomes.delete(vid);
      }
      renderCloudLibraryListOnly();
      showToast('✓ Đã xoá bản trên máy');
    } catch (err) {
      showToast(`Không xoá được tệp: ${err}`);
    }
    return;
  }
  const copyYtBtn = target.closest('[data-copy-yt]');
  if (copyYtBtn) {
    const vid = copyYtBtn.getAttribute('data-copy-yt');
    if (vid && navigator.clipboard) {
      await navigator.clipboard.writeText(`https://youtu.be/${vid}`);
      showToast('✓ Đã sao chép link YouTube');
    }
    return;
  }
  const sortToggle = target.closest('[data-sort-toggle]');
  if (sortToggle) {
    e.stopPropagation();
    const wrap = sortToggle.closest('[data-sort-wrap]');
    const wasOpen = wrap?.classList.contains('open');
    jobsList.querySelectorAll('[data-sort-wrap].open').forEach((el) => el.classList.remove('open'));
    if (wrap && !wasOpen) wrap.classList.add('open');
    return;
  }
  const sortOption = target.closest('[data-sort]');
  if (sortOption) {
    activitySort = sortOption.getAttribute('data-sort');
    renderJobs(latestJobs, latestTranslations);
    return;
  }
  const reviewButton = target.closest('[data-ocr-review]');
  if (reviewButton) {
    const initialState = reviewButton.dataset.ocrReviewState || null;
    if (typeof detailCtrl !== 'undefined') detailCtrl?.close({ restoreFocus: false });
    await openOcrReview(reviewButton.dataset.ocrReview, initialState ? { initialState } : undefined);
    return;
  }
  if (target.closest('[data-empty-sync]')) {
    await runSyncDrive();
    return;
  }
  if (target.closest('[data-empty-restore]')) {
    await runRestoreSubs();
    return;
  }
  const openSubFolderBtn = target.closest('[data-open-sub-folder]');
  if (openSubFolderBtn) {
    try {
      await invoke('open_subtitles_folder');
    } catch (err) {
      activityHint.classList.remove('hidden');
      activityHint.textContent = `Cannot open folder: ${err}`;
    }
    return;
  }
  const clearDoneBtn = target.closest('[data-clear-done-cloud]');
  if (clearDoneBtn) {
    clearDoneBtn.disabled = true;
    try {
      await invoke('clear_done_cloud_jobs');
      await loadState();
    } catch (err) {
      activityHint.classList.remove('hidden');
      activityHint.textContent = `Không xoá được mục đã xong: ${err}`;
    } finally {
      clearDoneBtn.disabled = false;
    }
    return;
  }
  const toggleBtn = target.closest('[data-export-toggle], [data-rerun-toggle]');
  if (toggleBtn) {
    e.stopPropagation();
    const current = toggleBtn.closest('.export-dropdown');
    const wasOpen = current?.classList.contains('open');
    jobsList.querySelectorAll('.export-dropdown.open').forEach((el) => {
      el.classList.remove('open');
      el.querySelector('[data-export-toggle], [data-rerun-toggle]')?.setAttribute('aria-expanded', 'false');
    });
    if (current && !wasOpen) {
      current.classList.add('open');
      toggleBtn.setAttribute('aria-expanded', 'true');
      positionDropdownMenu(current);
    }
    return;
  }

  const actionButton = target.closest('[data-cancel], [data-retry], [data-override-sub], [data-delete], [data-export-sub]');
  const cancelId = actionButton?.getAttribute('data-cancel');
  const retryId = actionButton?.getAttribute('data-retry');
  const overrideSubId = actionButton?.getAttribute('data-override-sub');
  const deleteId = actionButton?.getAttribute('data-delete');
  const exportSub = actionButton?.getAttribute('data-export-sub');
  const exportMode = actionButton?.getAttribute('data-export-mode') || 'translated';
  const retranslateBtn = target.closest('[data-retranslate-sub]');
  const reocrBtn = target.closest('[data-reocr-sub]');
  const rewhisperBtn = target.closest('[data-rewhisper-sub]');
  const retranslateSub = retranslateBtn?.getAttribute('data-retranslate-sub');
  const reocrSub = reocrBtn?.getAttribute('data-reocr-sub');
  const rewhisperSub = rewhisperBtn?.getAttribute('data-rewhisper-sub');
  const deleteSub = target.getAttribute('data-delete-sub');
  const subRevealBtn = target.closest('[data-sub-reveal]');
  const subDeleteBtn = target.closest('[data-sub-delete]');
  if (subRevealBtn) {
    jobsList.querySelectorAll('.export-dropdown.open').forEach((el) => el.classList.remove('open'));
    const fileName = subRevealBtn.getAttribute('data-sub-reveal');
    try {
      if (latestSubtitlesDir && fileName) {
        const sep = latestSubtitlesDir.includes('\\') && !latestSubtitlesDir.includes('/') ? '\\' : '/';
        const fullPath = `${latestSubtitlesDir.replace(/[\\/]+$/, '')}${sep}${fileName}`;
        await invoke('reveal_in_finder', { path: fullPath });
      } else {
        await invoke('open_subtitles_folder');
      }
    } catch (err) {
      showToast(`Không mở được Finder: ${err}`);
    }
    return;
  }
  if (subDeleteBtn) {
    e.stopPropagation();
    const fileName = subDeleteBtn.getAttribute('data-sub-delete');
    jobsList.querySelectorAll('.export-dropdown.open').forEach((el) => el.classList.remove('open'));
    await confirmDeleteSubtitle(fileName);
    return;
  }
  if (overrideSubId) {
    if (retryPending.has(overrideSubId) || actionButton.disabled) return;
    const jobObj = latestJobs.find((item) => item.id === overrideSubId) || { id: overrideSubId };
    const confirmed = await confirmOverrideSubtitles(jobObj);
    if (!confirmed) return;
    retryPending.add(overrideSubId);
    actionButton.disabled = true;
    try {
      const resp = await fetch(
        `http://${latestServerHost}:${latestServerPort}/jobs/${encodeURIComponent(overrideSubId)}/retry`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ subtitleMode: 'always' }),
        }
      );
      if (!resp.ok) {
        const errBody = await resp.json().catch(() => ({}));
        throw new Error(errBody.error || `HTTP ${resp.status}`);
      }
      await loadState();
    } catch (err) {
      showToast(`Gắn sub anyway thất bại: ${err.message || err}`);
    } finally {
      retryPending.delete(overrideSubId);
      renderJobs(latestJobs, latestTranslations);
    }
    return;
  }
  if (cancelId) {
    await invoke('cancel_job', { id: cancelId });
    await loadState();
  } else if (retryId) {
    if (retryPending.has(retryId) || actionButton.disabled) return;
    retryPending.add(retryId);
    retryErrors.delete(retryId);
    actionButton.disabled = true;
    try {
      const job = await invoke('retry_job', { id: retryId, track: actionButton.getAttribute('data-track') || null });
      if (!job) throw new Error('Không tìm thấy job');
      renderJobs(latestJobs.map((item) => item.id === retryId ? job : item), latestTranslations);
      await loadState();
    } catch (err) {
      retryErrors.set(retryId, `Thử lại thất bại: ${err}`);
    } finally {
      retryPending.delete(retryId);
      renderJobs(latestJobs, latestTranslations);
    }
  } else if (deleteId) {
    await invoke('delete_job', { id: deleteId });
    await loadState();
  } else if (exportSub) {
    const sub = latestTranslations.find((item) => item.fileName === exportSub);
    if (typeof SubtitleStatus !== 'undefined' && !SubtitleStatus.canExport(sub)) {
      showToast('Chưa thể xuất: phụ đề chưa dịch xong. Chọn Dịch lại trong thư viện.');
      return;
    }
    jobsList.querySelectorAll('.export-dropdown.open').forEach((el) => el.classList.remove('open'));
    try {
      const savedPath = await invoke('export_subtitle_srt', { fileName: exportSub, mode: exportMode });
      activityHint.classList.remove('hidden');
      activityHint.textContent = `Exported: ${savedPath}`;
    } catch (err) {
      activityHint.classList.remove('hidden');
      activityHint.textContent = `Export failed: ${err}`;
    }
  } else if (retranslateSub) {
    await retranslateSubtitle(retranslateSub);
  } else if (reocrSub) {
    jobsList.querySelectorAll('.export-dropdown.open').forEach((el) => el.classList.remove('open'));
    try {
      await invoke('reocr_subtitle_cache', { fileName: reocrSub });
      await loadState();
    } catch (err) {
      activityHint.classList.remove('hidden');
      activityHint.textContent = `Re-OCR failed: ${err}`;
    }
  } else if (rewhisperSub) {
    jobsList.querySelectorAll('.export-dropdown.open').forEach((el) => el.classList.remove('open'));
    try {
      await invoke('rewhisper_subtitle_cache', { fileName: rewhisperSub });
      await loadState();
    } catch (err) {
      activityHint.classList.remove('hidden');
      activityHint.textContent = `Re-whisper failed: ${err}`;
    }
  } else if (deleteSub) {
    await confirmDeleteSubtitle(deleteSub);
  } else if (!target.closest('button, a, input, select, .export-dropdown')) {
    const detailTrigger = target.closest('[data-open-detail]');
    if (detailTrigger && detailCtrl) {
      openJobDetailById(detailTrigger.getAttribute('data-open-detail'));
    }
  }
});

syncBannerSlot?.addEventListener('click', async (e) => {
  if (e.target.closest('[data-empty-sync]')) {
    runSyncDrive();
    return;
  }
  if (e.target.closest('[data-sync-cancel]')) {
    syncCancelledByUi = true;
    syncProgressState = null;
    renderSyncBanner();
    return;
  }
  if (e.target.closest('[data-sync-dismiss-diff]')) {
    syncDiffText = '';
    renderSyncBanner();
    return;
  }
  const actionEl = e.target.closest('[data-sync-action]');
  if (actionEl) {
    const action = actionEl.getAttribute('data-sync-action');
    if (action === 'reauth') {
      await handleConnectDrive(actionEl);
    } else if (action === 'install-rclone') {
      sysDrawer?.classList.remove('hidden');
      installToolsBtn?.click();
    } else {
      await runSyncDrive();
    }
  }
});

document.addEventListener('click', (e) => {
  if (!e.target.closest('.export-dropdown')) {
    armedSubDeleteFile = null;
    jobsList.querySelectorAll('.export-dropdown.open').forEach((el) => el.classList.remove('open'));
  }
  if (!e.target.closest('[data-sort-wrap]')) {
    jobsList.querySelectorAll('[data-sort-wrap].open').forEach((el) => el.classList.remove('open'));
    setSortMenuOpen(false);
  }
  if (!e.target.closest('#syncMoreBtn') && !e.target.closest('#syncMoreMenu')) {
    closeSyncMoreMenu();
  }
});

document.addEventListener('keydown', (e) => {
  const openDropdown = jobsList?.querySelector('.export-dropdown.open');
  if (openDropdown && (e.key === 'ArrowDown' || e.key === 'ArrowUp' || e.key === 'Home' || e.key === 'End')) {
    const items = Array.from(openDropdown.querySelectorAll('.export-menu .export-option:not([disabled])'));
    if (items.length) {
      e.preventDefault();
      const idx = items.indexOf(document.activeElement);
      let nextIdx = 0;
      if (e.key === 'ArrowDown') nextIdx = idx >= 0 ? (idx + 1) % items.length : 0;
      else if (e.key === 'ArrowUp') nextIdx = idx >= 0 ? (idx - 1 + items.length) % items.length : items.length - 1;
      else if (e.key === 'End') nextIdx = items.length - 1;
      items[nextIdx]?.focus();
      return;
    }
  }
  if (e.key === 'Escape') {
    armedSubDeleteFile = null;
    const focusToggle = openDropdown && openDropdown.contains(document.activeElement)
      ? openDropdown.querySelector('[data-export-toggle], [data-rerun-toggle]')
      : null;
    jobsList.querySelectorAll('.export-dropdown.open').forEach((el) => {
      el.classList.remove('open');
      el.querySelector('[data-export-toggle], [data-rerun-toggle]')?.setAttribute('aria-expanded', 'false');
    });
    focusToggle?.focus();
    const focusInSyncMenu = Boolean(syncMoreMenu && syncMoreMenu.contains(document.activeElement));
    const focusInSortMenu = Boolean(toolbarSortWrap && toolbarSortWrap.contains(document.activeElement));
    closeSyncMoreMenu();
    setSortMenuOpen(false);
    if (focusInSyncMenu) syncMoreBtn?.focus();
    else if (focusInSortMenu) sortToggleBtn?.focus();
  }
});

[jobsList, viewActivity].filter(Boolean).forEach((el) =>
  el.addEventListener('scroll', () => {
    const openEl = jobsList.querySelector('.export-dropdown.open');
    if (openEl) positionDropdownMenu(openEl);
  }),
);
window.addEventListener('resize', () => {
  const openEl = jobsList.querySelector('.export-dropdown.open');
  if (openEl) positionDropdownMenu(openEl);
});

guideBtn.addEventListener('click', () => guideModal.classList.remove('hidden'));
closeGuideBtn.addEventListener('click', () => guideModal.classList.add('hidden'));
guideModal.addEventListener('click', (e) => {
  if (e.target === guideModal) guideModal.classList.add('hidden');
});

supportBtn.addEventListener('click', () => supportModal.classList.remove('hidden'));
closeSupportBtn.addEventListener('click', () => supportModal.classList.add('hidden'));
supportModal.addEventListener('click', (e) => {
  if (e.target === supportModal) supportModal.classList.add('hidden');
});

async function runUpdateCheck(silent = true) {
  if (!silent) {
    checkUpdateBtn.disabled = true;
    checkUpdateBtn.textContent = 'Đang kiểm tra…';
  }
  try {
    const info = await invoke('check_app_update');
    if (info && info.version) {
      updateTitle.textContent = `Có bản cập nhật mới: v${info.version}`;
      updateSub.textContent = (info.body || 'Bấm Cập nhật & Khởi động lại để cài đặt tự động.').split('\n')[0].slice(0, 80);
      updateBanner.classList.remove('hidden');
    } else if (!silent) {
      checkUpdateBtn.textContent = 'Đã mới nhất ✓';
      setTimeout(() => { checkUpdateBtn.textContent = '↻ Cập nhật'; }, 2500);
    }
  } catch (err) {
    if (!silent) {
      updateTitle.textContent = 'Kiểm tra cập nhật thất bại';
      updateSub.textContent = String(err).slice(0, 90);
      updateBanner.classList.remove('hidden');
    }
  } finally {
    if (!silent) {
      checkUpdateBtn.disabled = false;
      if (checkUpdateBtn.textContent === 'Đang kiểm tra…') {
        checkUpdateBtn.textContent = '↻ Cập nhật';
      }
    }
  }
}

checkUpdateBtn.addEventListener('click', () => runUpdateCheck(false));
installUpdateBtn.addEventListener('click', async () => {
  installUpdateBtn.disabled = true;
  installUpdateBtn.textContent = 'Đang cập nhật…';
  try {
    await invoke('install_app_update');
  } catch (err) {
    installUpdateBtn.disabled = false;
    installUpdateBtn.textContent = 'Cập nhật & Khởi động lại';
    updateSub.textContent = `Cập nhật thất bại: ${err}`;
  }
});

if (window.__TAURI__?.event?.listen) {
  window.__TAURI__.event.listen('cloud-sync-progress', (event) => {
    const payload = event && event.payload;
    if (!payload || syncCancelledByUi) return;
    syncProgressState = { done: payload.done || 0, total: payload.total || 2 };
    renderSyncBanner();
  });
  window.__TAURI__.event.listen('download-progress', (event) => {
    const payload = event && event.payload;
    if (!payload || !payload.videoId) return;
    if (payload.cancelled) {
      activeCloudDownloads.delete(payload.videoId);
    } else {
      const prev = activeCloudDownloads.get(payload.videoId) || {};
      activeCloudDownloads.set(payload.videoId, {
        ...prev,
        percent: payload.percent ?? prev.percent ?? 0,
        sizeText: payload.sizeText ?? prev.sizeText ?? '',
        speedText: payload.speedText ?? prev.speedText ?? '',
      });
    }
    renderCloudDownloadState();
  });
}

setTimeout(() => runUpdateCheck(true), 3500);

if (typeof AppTooltip !== 'undefined') AppTooltip.init();

function getMergedGalleryItems() {
  return CloudLibrary.mergeLibraryItems(latestLibraryItems, {
    translations: latestTranslations,
    localDownloads: latestLocalDownloads,
    libraryMeta: latestLibraryMeta,
    remoteRoot: remoteInput?.value || '',
  });
}

function findSeriesForVideo(videoId) {
  const found = Object.entries(latestLibraryMeta?.series || {}).find(([, s]) => s && !s.deleted && (s.episodes || []).some((ep) => ep.videoId === videoId));
  return found ? { ...found[1], id: found[1].id || found[0] } : null;
}

const theaterCtrl = viewPlayer && typeof TheaterPlayer !== 'undefined'
  ? TheaterPlayer.createController({
      container: viewPlayer,
      getServerBase: () => `http://${latestServerHost}:${latestServerPort}`,
      invokeCmd: (cmd, args) => invoke(cmd, args),
      getPlayerPrefs: () => latestPlayerPrefs,
      getVieneuInfo: () => latestVieneuInfo,
      onOpenAiSettings: () => switchTab('ai'),
      onTheaterModeChange: (active) => {
        if (typeof document !== 'undefined' && document.body) {
          document.body.classList.toggle('tp-cinema-active', currentMainTab === 'player' && Boolean(active));
        }
      },
      onSavePrefs: (patch) => {
        latestPlayerPrefs = { ...latestPlayerPrefs, ...patch };
        invoke('save_app_config', { patch: { playerPrefs: latestPlayerPrefs } }).catch(() => {});
      },
      onProgressSaved: (videoId, prog) => {
        if (!latestLibraryMeta.playback) latestLibraryMeta.playback = {};
        latestLibraryMeta.playback[videoId] = prog;
      },
      onOpenOcrReview: (fileName) => {
        switchTab('activity');
        if (typeof OcrReview !== 'undefined' && OcrReview.open) {
          OcrReview.open(fileName);
        }
      },
      onBackToGallery: () => switchTab('gallery'),
      onExternalBack: () => switchTab('telegram'),
      onExternalMounted: (root, source) => TelegramView.attachPlayer({
        root,
        source,
        invoke,
        onBack: () => switchTab('telegram'),
        onPick: (v) => telegramCtrl?.act('play', { id: v.messageId, chatId: v.chatId, inPlayer: true }),
        onRelogin: () => { telegramCtrl?.reset(); switchTab('telegram'); },
      }),
      onExpandMini: () => switchTab('player'),
      onPlayLibraryItem: (videoId, currentSer, opts = {}) => {
        const item = getMergedGalleryItems().find((i) => i.videoId === videoId);
        if (item && theaterCtrl) {
          const ser = currentSer || findSeriesForVideo(videoId);
          theaterCtrl.openVideo(item, ser, { autoPlay: true, ...opts });
        }
      },
      onOpenSeries: (seriesId, nextVideoId) => {
        const ser = latestLibraryMeta?.series?.[seriesId] || null;
        if (nextVideoId) {
          const item = getMergedGalleryItems().find((i) => i.videoId === nextVideoId);
          if (item) {
            theaterCtrl.openVideo(item, ser);
            return;
          }
        }
        if (seriesCtrl) seriesCtrl.selectSeries(seriesId);
        switchTab('series');
      },
      escapeHtml,
    })
  : null;

function openTelegramPlayer(source) {
  if (!theaterCtrl) return;
  switchTab('player');
  setActiveNav('telegram');
  theaterCtrl.openVideo({
    ...source,
    videoId: `telegram-${source.messageId}`,
    channelFolder: source.chatName,
    durationSec: source.duration || 0,
  }, null, { autoPlay: !source.playback }); // a remembered position asks first
}

const telegramCtrl = typeof TelegramView !== 'undefined' && document.getElementById('viewTelegram')
  ? TelegramView.createController({
      container: document.getElementById('viewTelegram'),
      invoke: (cmd, args) => invoke(cmd, args),
      openPlayer: openTelegramPlayer,
    })
  : null;

function setActiveNav(tab) {
  document.querySelectorAll('.sidebar .nav-btn[data-nav-tab]').forEach((btn) => {
    btn.classList.toggle('active', btn.getAttribute('data-nav-tab') === tab);
  });
}

/** Off means no menu item and nothing kept on screen. */
function applyTelegramEnabled(enabled) {
  document.getElementById('navTelegram')?.classList.toggle('hidden', !enabled);
  const toggle = document.getElementById('telegramToggle');
  if (toggle) toggle.checked = enabled;
  const state = document.getElementById('telegramToggleState');
  if (state) state.textContent = enabled ? 'Đang bật' : 'Đang tắt';
  const hint = document.getElementById('telegramToggleHint');
  if (hint) {
    hint.textContent = enabled
      ? 'Mục Telegram đã hiện ở thanh bên. App chỉ kết nối khi bạn mở mục đó.'
      : 'Khi tắt, app không đọc keychain, không kết nối Telegram và ẩn mục Telegram ở thanh bên.';
  }
  if (!enabled) telegramCtrl?.reset();
}

document.getElementById('telegramToggle')?.addEventListener('change', async (event) => {
  const enabled = event.target.checked;
  try {
    await invoke('save_app_config', { patch: { telegramEnabled: enabled } });
    applyTelegramEnabled(enabled);
  } catch (error) {
    applyTelegramEnabled(!enabled);
    showToast(`Không lưu được cài đặt Telegram: ${error}`);
  }
});

const galleryCtrl = viewGallery && typeof GalleryView !== 'undefined'
  ? GalleryView.createController({
      container: viewGallery,
      getServerBase: () => `http://${latestServerHost}:${latestServerPort}`,
      getLibraryMeta: () => latestLibraryMeta,
      getTranslateJob: (videoId) => {
        const list = (latestJobs || []).filter((j) => (j.kind || 'cloud') === 'translate' && j.videoId === videoId);
        return list.find((j) => ACTIVE_STATUSES.has(j.status)) || list[0] || null;
      },
      getAllTranslateJobs: () => (latestJobs || []).filter((j) => (j.kind || 'cloud') === 'translate'),
      getToolReadiness: () => ({
        ocrReady: Boolean(latestOcrStatus?.ready),
        ocrEngineName: latestOcrStatus?.engineName || 'OCR',
        whisperReady: currentWhisperMode === 'cloud' || (Array.isArray(downloadedWhisperModels) && downloadedWhisperModels.length > 0),
      }),
      onPlayVideo: (item) => {
        if (!theaterCtrl) return;
        switchTab('player');
        theaterCtrl.openVideo(item, findSeriesForVideo(item.videoId));
      },
      onPlayVideoList: (videoIds) => {
        if (!theaterCtrl || !Array.isArray(videoIds) || !videoIds.length) return;
        const first = getMergedGalleryItems().find((i) => i.videoId === videoIds[0]);
        if (!first) return;
        switchTab('player');
        theaterCtrl.openVideo(first, null, {
          autoPlay: true,
          openPlaylistTab: true,
          customQueueIds: videoIds,
          customQueueLabel: `Danh sách đã chọn (${videoIds.length} video)`,
        });
      },
      getDownloadState: (videoId) => ({
        progress: activeCloudDownloads.get(videoId),
        error: cloudDownloadErrors.get(videoId),
        conflict: cloudDownloadConflicts.get(videoId),
        outcome: cloudDownloadOutcomes.get(videoId),
      }),
      onDownloadVideo: (videoId) => startCloudDownload(videoId),
      onResolveConflict: (videoId, policy) => resolveCloudConflict(videoId, policy),
      onRetranslate: (fileName) => retranslateSubtitle(fileName),
      onReocr: async (fileName) => {
        try {
          await invoke('reocr_subtitle_cache', { fileName });
          await loadState();
          showToast('Đã xếp hàng quét lại OCR…');
        } catch (err) {
          showToast(`Quét lại OCR thất bại: ${err}`);
        }
      },
      onRewhisper: async (fileName) => {
        try {
          await invoke('rewhisper_subtitle_cache', { fileName });
          await loadState();
          showToast('Đã xếp hàng nghe lại Whisper…');
        } catch (err) {
          showToast(`Nghe lại Whisper thất bại: ${err}`);
        }
      },
      onExportSrt: async (fileName, mode = 'translated') => {
        try {
          const savedPath = await invoke('export_subtitle_srt', { fileName, mode });
          showToast(`✓ Đã xuất .srt: ${savedPath}`);
        } catch (err) {
          showToast(`Xuất .srt thất bại: ${err}`);
        }
      },
      onDeleteSubtitle: async (fileName) => {
        try {
          await invoke('delete_subtitle_cache', { fileName });
          await loadState();
          showToast('Đã xoá phụ đề (vẫn giữ bản .bak).');
        } catch (err) {
          showToast(`Xoá phụ đề thất bại: ${err}`);
        }
      },
      onRestoreCloudSub: async (videoId) => {
        try {
          await invoke('restore_single_subtitle_cloud', { videoId });
          await loadState();
          showToast('✓ Đã tải phụ đề từ Google Drive về máy.');
        } catch (err) {
          showToast(`Tải phụ đề thất bại: ${err}`);
        }
      },
      onProbeLanguages: async (itemsToProbe, forceReprobe = false) => {
        if (!Array.isArray(itemsToProbe) || !itemsToProbe.length) return [];
        try {
          const payload = itemsToProbe.map((it) => ({
            videoId: it.videoId,
            localPath: it.localPath || null,
            durationSec: it.durationSec || null,
          }));
          const res = await invoke('probe_video_languages', { items: payload });
          if (!latestLibraryMeta.videos) latestLibraryMeta.videos = {};
          for (const row of res || []) {
            if (!latestLibraryMeta.videos[row.videoId]) {
              latestLibraryMeta.videos[row.videoId] = { origin: String(row.videoId).startsWith('loc_') ? 'local' : 'youtube', updatedAt: row.probe?.probedAt || new Date().toISOString() };
            }
            latestLibraryMeta.videos[row.videoId].langProbe = row.probe;
          }
          renderMediaWorkspaces();
          if (forceReprobe) showToast('✓ Đã kiểm tra lại ngôn ngữ.');
          return res;
        } catch (err) {
          showToast(`Kiểm tra ngôn ngữ thất bại: ${err}`);
          return [];
        }
      },
      onCreateSubtitle: async (item, { allowAutoSkip = true, forceSource = null } = {}) => {
        if (!item) return;
        try {
          if (allowAutoSkip && !forceSource && !item.langProbe) {
            const probed = await invoke('probe_video_languages', {
              items: [{ videoId: item.videoId, localPath: item.localPath || null, durationSec: item.durationSec || null }],
            });
            const rec = probed?.[0]?.probe;
            if (rec) {
              if (!latestLibraryMeta.videos) latestLibraryMeta.videos = {};
              if (!latestLibraryMeta.videos[item.videoId]) {
                latestLibraryMeta.videos[item.videoId] = { origin: String(item.videoId).startsWith('loc_') ? 'local' : 'youtube', updatedAt: rec.probedAt };
              }
              latestLibraryMeta.videos[item.videoId].langProbe = rec;
              renderMediaWorkspaces();
              if (rec.verdict === 'target_hardsub' || rec.verdict === 'target_audio') {
                showToast(rec.detail || 'Video đã có tiếng Việt — bấm "Vẫn tạo sub" nếu vẫn muốn tạo file sub rời.');
                return;
              }
            }
          }
          await invoke('enqueue_gallery_translate', {
            videoId: item.videoId,
            title: item.title || item.videoId,
            forceSource,
            localPath: item.localPath || null,
            allowAutoSkip,
          });
          await loadState();
          showToast(`✦ Đã đưa «${(item.title || item.videoId).slice(0, 36)}» vào Đường dịch chung.`);
        } catch (err) {
          showToast(`Tạo phụ đề thất bại: ${err}`);
        }
      },
      onCreateSubtitleBatch: async (targets, { forceSource = null, allowAutoSkip = true } = {}) => {
        let queuedCount = 0;
        for (const item of targets || []) {
          try {
            await invoke('enqueue_gallery_translate', {
              videoId: item.videoId,
              title: item.title || item.videoId,
              forceSource,
              localPath: item.localPath || null,
              allowAutoSkip,
            });
            queuedCount += 1;
          } catch {}
        }
        await loadState();
        if (queuedCount > 0) {
          showToast(`✦ Đã đưa ${queuedCount} video vào Đường dịch chung.`);
        }
      },
      onCancelTranslateJob: async (jobId) => {
        try {
          await invoke('cancel_job', { id: jobId });
          await loadState();
          showToast('Đã huỷ tác vụ tạo phụ đề.');
        } catch (err) {
          showToast(`Huỷ thất bại: ${err}`);
        }
      },
      onRetryTranslateJob: async (jobId) => {
        try {
          await invoke('retry_job', { id: jobId, track: null });
          await loadState();
        } catch (err) {
          showToast(`Thử lại thất bại: ${err}`);
        }
      },
      onOpenQueue: () => switchTab('activity'),
      onOpenAiSettings: () => switchTab('ai'),
      onRevealLocal: (path) => invoke('reveal_in_finder', { path }).catch(() => {}),
      onOpenOcrReview: (fileName) => {
        switchTab('activity');
        if (typeof OcrReview !== 'undefined' && OcrReview.open) OcrReview.open(fileName);
      },
      onOpenTranslate: (item) => {
        switchTab('activity');
        if (quickUrlInput) quickUrlInput.value = `https://youtu.be/${item.videoId}`;
      },
      onOpenSeries: (seriesId) => {
        if (seriesCtrl) seriesCtrl.selectSeries(seriesId);
        switchTab('series');
      },
      onToggleVideoInPlaylist: async (playlistId, videoIds, checked, itemsSnapshot) => {
        const byId = new Map((itemsSnapshot || []).map((i) => [i.videoId, i]));
        const addVideos = checked
          ? videoIds.map((vid) => ({ videoId: vid, customTitle: byId.get(vid)?.title || null }))
          : [];
        const removeVideoIds = checked ? [] : videoIds;
        const nextMeta = await invoke('update_playlist_videos', {
          playlistId,
          addVideos,
          removeVideoIds,
        });
        latestLibraryMeta = nextMeta;
        renderMediaWorkspaces();
        const plTitle = nextMeta?.series?.[playlistId]?.title || 'Playlist';
        showToast(checked ? `Đã lưu vào «${plTitle}»` : `Đã gỡ khỏi «${plTitle}»`);
      },
      onCreatePlaylistWithVideos: async (title, videoIds, itemsSnapshot) => {
        const byId = new Map((itemsSnapshot || []).map((i) => [i.videoId, i]));
        const firstItem = byId.get(videoIds[0]);
        const episodes = videoIds.map((vid, idx) => ({
          videoId: vid,
          episodeNumber: idx + 1,
          customTitle: byId.get(vid)?.title || vid,
        }));
        const nextMeta = await invoke('upsert_series', {
          series: {
            id: null,
            title,
            description: null,
            coverVideoId: videoIds[0] || null,
            channelFolder: firstItem?.channelFolder || null,
            autoNext: true,
            episodes,
          },
        });
        latestLibraryMeta = nextMeta;
        renderMediaWorkspaces();
        showToast(`Đã tạo Playlist «${title}» (${episodes.length} video)`);
      },
      onSyncDrive: () => runSyncDrive(),
      escapeHtml,
    })
  : null;

const seriesCtrl = viewSeries && typeof SeriesView !== 'undefined'
  ? SeriesView.createController({
      container: viewSeries,
      getServerBase: () => `http://${latestServerHost}:${latestServerPort}`,
      invokeCmd: (cmd, args) => invoke(cmd, args),
      onPlayEpisode: (videoId, ser, playOpts = {}) => {
        const item = getMergedGalleryItems().find((i) => i.videoId === videoId);
        if (item && theaterCtrl) {
          switchTab('player');
          theaterCtrl.openVideo(item, ser, playOpts);
        }
      },
      onMetaUpdated: (meta) => {
        latestLibraryMeta = meta;
        renderMediaWorkspaces();
      },
      onToast: (msg) => showToast(msg),
      escapeHtml,
    })
  : null;

const localImportCtrl = viewImport && typeof LocalImportView !== 'undefined'
  ? LocalImportView.createController({
      container: viewImport,
      invokeCmd: (cmd, args) => invoke(cmd, args),
      onEnqueued: () => {
        loadState();
        switchTab('activity');
      },
      onToast: (msg) => showToast(msg),
      escapeHtml,
    })
  : null;

function renderMediaWorkspaces() {
  const merged = getMergedGalleryItems();
  const activeSeriesCount = Object.values(latestLibraryMeta?.series || {}).filter((s) => s && !s.deleted).length;
  const channelGroups = typeof SeriesGrouping !== 'undefined' ? SeriesGrouping.groupByChannel(merged) : [];
  const collectionCount = activeSeriesCount + channelGroups.length;
  const gCountEl = document.getElementById('navGalleryCount');
  const sCountEl = document.getElementById('navSeriesCount');
  const dMetaEl = document.getElementById('sidebarDriveMeta');
  if (gCountEl) gCountEl.textContent = String(merged.length);
  if (sCountEl) {
    sCountEl.textContent = String(collectionCount);
    sCountEl.title = `${activeSeriesCount} Playlist · ${channelGroups.length} Kênh & Thư mục`;
  }
  if (dMetaEl) {
    const localCnt = merged.filter((i) => i.localPath).length;
    dMetaEl.innerHTML = `<span>${merged.length} video</span><span>${localCnt} offline</span>`;
  }
  if (theaterCtrl) theaterCtrl.syncLibraryContext(merged, findSeriesForVideo);
  if (currentMainTab === 'gallery' && galleryCtrl) galleryCtrl.render(merged);
  if (currentMainTab === 'series' && seriesCtrl) seriesCtrl.render(merged, latestLibraryMeta);
  if (currentMainTab === 'player' && theaterCtrl) theaterCtrl.ensureDefaultVideo(merged, findSeriesForVideo);
}

async function refreshLibraryMeta() {
  try {
    const meta = await invoke('get_library_meta');
    if (meta) {
      latestLibraryMeta = meta;
      renderMediaWorkspaces();
    }
  } catch {}
}

document.querySelectorAll('.sidebar .nav-btn[data-nav-tab]').forEach((btn) => {
  btn.addEventListener('click', () => {
    switchTab(btn.getAttribute('data-nav-tab'));
  });
});

if (window.__TAURI__?.event?.listen && localImportCtrl) {
  window.__TAURI__.event.listen('tauri://drag-drop', (event) => {
    const paths = event?.payload?.paths;
    if (Array.isArray(paths) && paths.length > 0) {
      switchTab('import');
      localImportCtrl.handleDroppedPaths(paths);
    }
  });
}

const detailCtrl = typeof TranslateDetail !== 'undefined'
  ? TranslateDetail.createController({
      panelEl: document.getElementById('translateDetailPanel'),
      scrimEl: document.getElementById('translateDetailScrim'),
      headEl: document.getElementById('dpHead'),
      tabsBarEl: document.getElementById('dpTabsBar'),
      toolbarEl: document.getElementById('dpToolbar'),
      colHeadEl: document.getElementById('dpColHead'),
      scrollEl: document.getElementById('dpScroll'),
      jumpBtnEl: document.getElementById('jumpLatestBtn'),
      footEl: document.getElementById('dpFoot'),
      onAction: async (action, ctx) => {
        const job = ctx?.job;
        if (!job) return;
        if (action === 'cancel') {
          await invoke('cancel_job', { id: job.id });
          await loadState();
        } else if (action === 'retry') {
          if (retryPending.has(job.id)) return;
          retryPending.add(job.id);
          retryErrors.delete(job.id);
          try {
            const newJob = await invoke('retry_job', { id: job.id, track: ctx.track || null });
            if (newJob) {
              detailCtrl.openJob(newJob, { focusClose: false });
            }
            await loadState();
          } catch (err) {
            retryErrors.set(job.id, `Thử lại thất bại: ${err}`);
          } finally {
            retryPending.delete(job.id);
            renderJobs(latestJobs, latestTranslations);
          }
        } else if (action === 'delete') {
          await invoke('delete_job', { id: job.id });
          detailCtrl.close({ restoreFocus: false });
          await loadState();
        } else if (action === 'open-ai') {
          detailCtrl.close({ restoreFocus: false });
          switchTab('ai');
        } else if (action === 'review' && ctx.matchedSub?.fileName) {
          detailCtrl.close({ restoreFocus: false });
          await openOcrReview(ctx.matchedSub.fileName);
        }
      },
      onCloseFocusRestore: (_jobId, triggerSelector) => {
        renderJobs(latestJobs, latestTranslations);
        if (triggerSelector) {
          document.querySelector(triggerSelector)?.focus();
        }
      },
    })
  : null;

async function pollDetailSnapshot() {
  if (!detailCtrl || document.hidden) return;
  const token = detailCtrl.beginPoll();
  if (!token) return;
  let resp = null;
  let ok = false;
  try {
    resp = await invoke('get_translation_job_detail', {
      req: {
        jobId: token.jobId,
        rawCursor: token.rawCursor,
        bundleCursor: token.bundleCursor,
        provisionalCursor: token.provisionalCursor,
      },
    });
    ok = true;
  } catch {
    // Keep existing detail snapshot if transient IPC fails; finalSyncDone stays false so next poll retries.
    ok = false;
  }
  const { followUp } = detailCtrl.finishPoll(token, resp, ok);
  if (followUp) {
    void pollDetailSnapshot();
  }
}

function openJobDetailById(jobId) {
  if (!detailCtrl || !jobId) return;
  const job = latestJobs.find((j) => j.id === jobId);
  if (!job || !TranslateDetail.canOpenForJob(job)) return;
  const targetLang = job.configSnapshot?.targetLang || job.quality || '';
  const matchedSub = latestTranslations.find((s) => (
    s.videoId === job.videoId
    && (!targetLang || !s.targetLang || s.targetLang.toLowerCase() === targetLang.toLowerCase())
  )) || null;
  detailCtrl.openJob(job, {
    matchedSub,
    triggerSelector: `[data-open-detail="${CSS.escape(job.id)}"]`,
    focusClose: true,
  });
  renderJobs(latestJobs, latestTranslations);
  void pollDetailSnapshot();
}

jobsList?.addEventListener('keydown', (e) => {
  if (e.target.closest('button, a, input, select, .export-dropdown')) return;
  const trigger = e.target.closest('[data-open-detail]');
  if (!trigger) return;
  if (e.key === 'Enter' || e.key === ' ') {
    e.preventDefault();
    openJobDetailById(trigger.getAttribute('data-open-detail'));
  }
});

document.addEventListener('keydown', (e) => {
  if (e.key === 'Escape' && detailCtrl?.state?.open) {
    const reviewOpen = typeof ocrReviewPanel !== 'undefined' && ocrReviewPanel && !ocrReviewPanel.classList.contains('hidden');
    if (reviewOpen) return;
    e.preventDefault();
    detailCtrl.close({ restoreFocus: true });
  }
});

switchTab('gallery');
refreshLibraryMeta();
setInterval(refreshLibraryMeta, 4000);

loadState();
setInterval(loadState, 2000);
setInterval(() => {
  if (!document.hidden && detailCtrl?.state.open && detailCtrl.state.cues.some((cue) => cue.translating)) {
    void pollDetailSnapshot();
  }
}, 450);

const themeButtons = document.querySelectorAll('[data-theme-preset]');
function selectThemePreset(theme) {
  const selected = ThemePreset.apply(theme, document.documentElement, localStorage);
  themeButtons.forEach((button) => button.setAttribute('aria-pressed', String(button.dataset.themePreset === selected)));
}
themeButtons.forEach((button) => button.addEventListener('click', () => selectThemePreset(button.dataset.themePreset)));
themeButtons.forEach((button) => button.setAttribute('aria-pressed', String(button.dataset.themePreset === document.documentElement.dataset.theme)));

CommandPalette.create({
  trigger: document.getElementById('commandPaletteTrigger'),
  getEntries: () => {
    const items = getMergedGalleryItems();
    const videos = items.map((item) => ({ type: 'video', label: 'Video', title: item.title, detail: [item.channelFolder, item.durationSec ? `${Math.floor(item.durationSec / 60)}:${String(Math.floor(item.durationSec % 60)).padStart(2, '0')}` : ''].filter(Boolean).join(' · '), item }));
    const playlists = Object.entries(latestLibraryMeta?.series || {}).filter(([, playlist]) => playlist && !playlist.deleted).map(([id, playlist]) => ({ type: 'playlist', label: 'Playlist', title: playlist.title, detail: `${(playlist.episodes || []).length} video`, id }));
    const channels = SeriesGrouping.groupByChannel(items).map((channel) => ({ type: 'channel', label: 'Kênh', title: channel.name, detail: `${channel.items.length} video`, name: channel.name }));
    return [...videos, ...playlists, ...channels];
  },
  loadCues: async (update, isActive) => {
    const items = getMergedGalleryItems();
    const entries = [];
    let cursor = 0;
    const worker = async () => {
      while (isActive() && cursor < items.length) {
        const item = items[cursor++];
        try {
          const response = await fetch(`http://${latestServerHost}:${latestServerPort}/subtitles/${encodeURIComponent(item.videoId)}`);
          if (!response.ok) continue;
          const bundle = await response.json();
          (bundle?.cues || []).forEach((cue) => entries.push({ type: 'cue', label: 'Phụ đề', title: cue.translated || cue.original || '', detail: `${item.title} · ${cue.original || ''}`, item, startMs: cue.startMs }));
          if (!update([...entries])) return;
        } catch {}
      }
    };
    await Promise.all(Array.from({ length: Math.min(items.length, 4) }, worker));
  },
  onSelect: async (result) => {
    if (result.type === 'playlist' || result.type === 'channel') {
      switchTab('series');
      if (result.type === 'playlist') seriesCtrl?.selectPlaylist(result.id);
      else seriesCtrl?.selectChannel(result.name);
    } else if (theaterCtrl) {
      switchTab('player');
      await theaterCtrl.openVideo(result.item, findSeriesForVideo(result.item.videoId));
      if (result.type === 'cue') {
        const video = viewPlayer.querySelector('#tpVideo');
        if (video) video.currentTime = Math.max(0, Number(result.startMs) || 0) / 1000;
      }
    }
  },
});
