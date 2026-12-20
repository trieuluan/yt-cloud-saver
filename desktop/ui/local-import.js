const LocalImportView = (() => {
  function createController({
    container,
    invokeCmd,
    onEnqueued,
    onToast = () => {},
    escapeHtml = (s) => String(s || '').replace(/[&<>"']/g, (m) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[m])),
  }) {
    let stagedFiles = [];
    let subtitleMode = 'always';
    let remuxToMp4 = true;
    let uploadToCloud = true;
    let targetFolder = 'Local Imports';
    let seriesTitle = '';
    let busy = false;

    const addProbedFiles = (probedList = []) => {
      const seen = new Set(stagedFiles.map((f) => f.videoId));
      for (const item of probedList) {
        if (item && item.videoId && !seen.has(item.videoId)) {
          stagedFiles.push(item);
          seen.add(item.videoId);
        }
      }
      render();
    };

    const render = () => {
      const totalBytes = stagedFiles.reduce((acc, f) => acc + (Number(f.sizeBytes) || 0), 0);
      const stagedRows = stagedFiles.length
        ? stagedFiles.map((f, idx) => `
            <div class="staged-row">
              <div style="min-width:0;">
                <div style="font-size:12.5px;font-weight:600;color:#fff;">${escapeHtml(f.fileName)}</div>
                <div class="staged-meta">${escapeHtml(f.videoId)} · ${TheaterPlayer.formatTime(f.probe?.durationSec || 0)} · ${escapeHtml(CloudLibrary.formatBytes(f.sizeBytes))}${f.needsRemux ? ' · Tự remux MKV → MP4' : ''}</div>
              </div>
              <button class="btn-ghost btn-xs" type="button" data-imp-remove="${idx}">✕</button>
            </div>`).join('')
        : '<p class="empty" style="padding:12px 0;">Chưa chọn tệp nào. Kéo thả video .mp4 / .mkv / .mov vào cửa sổ hoặc bấm nút bên trên.</p>';

      container.innerHTML = `
        <div class="import-panel">
          <div class="section-head-row">
            <h2 class="section-h2">Nhập Video Từ Máy (.mp4 / .mkv / .mov) — Dịch AI &amp; Đồng Bộ Cloud</h2>
            <span class="meta-sync-pill">BLAKE3 loc_*</span>
          </div>

          <div class="dropzone-card" id="impDropzone">
            <div class="dz-info">
              <div class="dz-icon">${typeof AppIcons !== 'undefined' && AppIcons.svg ? AppIcons.svg('import', 'ui-ico') : '<svg viewBox="0 0 20 20" fill="none" stroke="currentColor" stroke-width="1.65" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M10 3v9m0 0-3.2-3.2M10 12l3.2-3.2"/><path d="M3.2 13.2v1.8a2 2 0 0 0 2 2h9.6a2 2 0 0 0 2-2v-1.8"/></svg>'}</div>
              <div>
                <div class="dz-title">Kéo thả tệp video .mp4, .mkv, .mov vào đây</div>
                <div class="dz-desc">Tự trích xuất khung hình thumbnail, đọc sub nhúng hoặc chạy Hardsub OCR / Whisper STT không cần YouTube</div>
              </div>
            </div>
            <button id="impPickBtn" class="btn-primary" type="button">Chọn tệp từ máy…</button>
          </div>

          <div class="staged-files-card">
            <div class="section-head-row">
              <span style="font-size:12px;font-weight:700;color:#fff">${stagedFiles.length} tệp sẵn sàng xử lý</span>
              <span style="font-size:11px;color:var(--sub-muted)">Tổng: ${escapeHtml(CloudLibrary.formatBytes(totalBytes) || '0 B')}</span>
            </div>
            ${stagedRows}
            <div class="import-options-grid">
              <label class="opt-box">
                <span class="opt-label">Chế độ phụ đề AI</span>
                <select id="impSubMode" class="app-select">
                  <option value="always"${subtitleMode === 'always' ? ' selected' : ''}>Tự động (Sub nhúng → OCR → Whisper)</option>
                  <option value="skip"${subtitleMode === 'skip' ? ' selected' : ''}>Chỉ nhập video (không dịch sub)</option>
                </select>
              </label>
              <label class="opt-box">
                <span class="opt-label">Thư mục Drive đích</span>
                <input id="impFolderInput" type="text" value="${escapeHtml(targetFolder)}" placeholder="Local Imports" />
              </label>
              <label class="opt-box">
                <span class="opt-label">Thêm vào Playlist (tuỳ chọn)</span>
                <input id="impSeriesInput" type="text" value="${escapeHtml(seriesTitle)}" placeholder="VD: Khoá học Rust Async" />
              </label>
              <div class="opt-box" style="justify-content:center;gap:6px;">
                <label class="toggle-row" style="font-size:11.5px;">
                  <span>Remux .mkv → .mp4 (không nén lại)</span>
                  <input id="impRemuxCheck" type="checkbox"${remuxToMp4 ? ' checked' : ''} />
                </label>
                <label class="toggle-row" style="font-size:11.5px;">
                  <span>Upload lên Google Drive</span>
                  <input id="impUploadCheck" type="checkbox"${uploadToCloud ? ' checked' : ''} />
                </label>
              </div>
            </div>

            <div style="display:flex;justify-content:flex-end;gap:8px;padding-top:4px;">
              <button class="btn-ghost btn-xs" type="button" data-imp-clear ${stagedFiles.length === 0 || busy ? 'disabled' : ''}>Xoá danh sách</button>
              <button id="impStartBtn" class="btn-primary" type="button" ${stagedFiles.length === 0 || busy ? 'disabled' : ''}>
                ${busy ? 'Đang khởi tạo…' : `Bắt đầu Nhập (${stagedFiles.length} video)`}
              </button>
            </div>
          </div>
        </div>
      `;
    };

    container.addEventListener('click', async (e) => {
      if (e.target.closest('#impPickBtn')) {
        try {
          const picked = await invokeCmd('pick_local_video_files');
          addProbedFiles(picked || []);
        } catch (err) {
          onToast(`Không thể mở hộp thoại chọn tệp: ${err}`);
        }
        return;
      }
      const rem = e.target.closest('[data-imp-remove]');
      if (rem) {
        const idx = Number(rem.getAttribute('data-imp-remove'));
        stagedFiles.splice(idx, 1);
        render();
        return;
      }
      if (e.target.closest('[data-imp-clear]')) {
        stagedFiles = [];
        render();
        return;
      }
      if (e.target.closest('#impStartBtn') && stagedFiles.length > 0 && !busy) {
        busy = true;
        render();
        try {
          const items = stagedFiles.map((f) => ({
            path: f.path,
            title: f.title,
            subtitleMode,
            remuxToMp4,
            uploadToCloud,
            seriesId: null,
            seriesTitle: seriesTitle.trim() || null,
            targetFolder: targetFolder.trim() || 'Local Imports',
          }));
          const jobs = await invokeCmd('enqueue_local_imports', { items });
          stagedFiles = [];
          onToast(`Đã thêm ${jobs.length} video máy vào hàng chờ xử lý`);
          if (onEnqueued) onEnqueued(jobs);
        } catch (err) {
          onToast(`Lỗi nhập video: ${err}`);
        } finally {
          busy = false;
          render();
        }
      }
    });

    container.addEventListener('change', (e) => {
      if (e.target.id === 'impSubMode') subtitleMode = e.target.value;
      if (e.target.id === 'impRemuxCheck') remuxToMp4 = e.target.checked;
      if (e.target.id === 'impUploadCheck') uploadToCloud = e.target.checked;
    });

    container.addEventListener('input', (e) => {
      if (e.target.id === 'impFolderInput') targetFolder = e.target.value;
      if (e.target.id === 'impSeriesInput') seriesTitle = e.target.value;
    });

    return {
      render,
      handleDroppedPaths: async (paths = []) => {
        if (!Array.isArray(paths) || !paths.length) return;
        try {
          const probed = await invokeCmd('probe_dropped_video_files', { paths });
          addProbedFiles(probed || []);
        } catch {}
      },
    };
  }

  return { createController };
})();

if (typeof module !== 'undefined') module.exports = LocalImportView;
