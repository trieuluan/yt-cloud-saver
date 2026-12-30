mod config;
mod diarize;
mod download;
mod drive_organize;
mod jobs;
mod library_meta;
mod local_import;
mod media_probe;
mod media_source;
mod ocr;
mod rclone_stream;
mod secrets;
mod server;
mod subtitle_backup;
mod telegram;
mod temp_sweep;
mod tools;
mod translate;
mod tts;
mod vieneu;
mod yamnet;

use config::{load_config, save_config, AppConfig, ConfigPatch, SubtitleEmbedMode};
use jobs::{build_cloud_library, CloudLibraryItem, EnqueueRequest, Job, JobManager, SavedIdsCache};
use library_meta::{
    LibraryMeta, LibraryMetaManager, PlaybackProgress, PlaylistVideoItem, SeriesInput, VideoMetaEntry,
};
use rclone_stream::RcloneServeManager;
use serde::Serialize;
use server::{is_valid_youtube_url, start_server, ServerState};
use std::path::PathBuf;
use std::sync::atomic::{AtomicU16, Ordering};
use std::sync::Arc;
use tauri::menu::{Menu, MenuItem};
use tauri::tray::{MouseButton, MouseButtonState, TrayIconBuilder, TrayIconEvent};
use tauri::{Emitter, Manager, RunEvent, State, WindowEvent};
use tauri_plugin_updater::UpdaterExt;
use tools::{
    check_tools, check_whisper_status, connect_google_drive, create_remote_dir,
    download_whisper_model, ensure_rclone_config, install_missing_tools, install_whisper_cli, update_tools, ToolUpdate,
    list_remote_dirs, list_remotes, remove_whisper_cli, remove_whisper_model, ToolsStatus,
    WhisperStatus,
};
use translate::SubtitleSummary;
use vieneu::{
    check_vieneu_status, download_vieneu_model, install_vieneu_runtime, remove_vieneu_model,
    remove_vieneu_runtime, stop_vieneu_sidecar, VieneuStatus,
};

fn qa_isolated() -> bool {
    #[cfg(debug_assertions)]
    { std::env::var_os("YTCS_QA_ISOLATED").as_deref() == Some(std::ffi::OsStr::new("1")) }
    #[cfg(not(debug_assertions))]
    { false }
}

fn qa_command_allowed(cmd: &str) -> bool {
    matches!(cmd,
        "get_dashboard_state" | "get_library_meta" | "get_ocr_review" |
        "get_queue_decisions" | "get_queue_snapshot" | "get_ocr_evidence_image" | "recover_ocr_frame" |
        "list_subtitle_backups" | "get_backup_storage_stats" | "check_local_downloads" | "get_cloud_library" |
        "download_cloud_video" | "cancel_cloud_download" | "retranslate_subtitle_cache" |
        "get_translation_job_detail" | "export_subtitle_srt")
}

fn qa_downloads_dir(data_dir: &std::path::Path) -> Result<PathBuf, String> {
    let dir = data_dir.join("downloads");
    std::fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
    if std::fs::symlink_metadata(&dir).map_err(|e| e.to_string())?.file_type().is_symlink()
        || dir.canonicalize().map_err(|e| e.to_string())? != dir {
        return Err("QA cô lập: downloads phải là thư mục thật trong data_dir".into());
    }
    Ok(dir)
}

#[cfg(debug_assertions)]
fn qa_data_dir(path: Option<&std::ffi::OsStr>, temp: &std::path::Path) -> Result<PathBuf, String> {
    let path = path.filter(|v| !v.is_empty()).map(PathBuf::from)
        .ok_or("YTCS_QA_ISOLATED yêu cầu YTCS_DATA_DIR")?;
    if !path.is_absolute() { return Err("YTCS_DATA_DIR phải là đường dẫn tuyệt đối trong thư mục tạm".into()); }
    let temp = temp.canonicalize().map_err(|e| format!("Thư mục tạm không hợp lệ: {e}"))?;
    let path = path.canonicalize().map_err(|e| format!("YTCS_DATA_DIR phải tồn tại: {e}"))?;
    if path == temp || !path.starts_with(&temp) || !path.is_dir() {
        return Err("YTCS_DATA_DIR phải là thư mục nằm dưới thư mục tạm".into());
    }
    Ok(path)
}

#[cfg(all(test, not(debug_assertions)))]
#[test]
fn qa_isolation_is_disabled_in_release() {
    std::env::set_var("YTCS_QA_ISOLATED", "1");
    assert!(!qa_isolated());
}

#[cfg(all(test, debug_assertions))]
mod qa_isolation_tests {
    use super::*;
    #[test]
    fn local_frame_source_stays_local_and_respects_qa_root() {
        let root = std::env::temp_dir().join(format!("ytcs-frame-source-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(root.join("downloads")).unwrap();
        let video = root.join("downloads/video.mp4");
        std::fs::write(&video, b"fixture").unwrap();
        assert_eq!(local_frame_video_path(None, &root.join("downloads"), Some("remote:video.mp4"), Some(&root)), Some(video.clone()));
        assert_eq!(local_frame_video_path(Some(video.to_str().unwrap()), &root.join("downloads"), None, Some(&root)), Some(video));
        assert!(local_frame_video_path(None, &root.join("downloads"), Some("remote:missing.mp4"), Some(&root)).is_none());
        let outside = root.with_extension("outside");
        std::fs::write(&outside, b"fixture").unwrap();
        assert!(local_frame_video_path(outside.to_str(), &root.join("downloads"), None, Some(&root)).is_none());
    }
    #[cfg(unix)]
    #[test]
    fn local_frame_source_handles_symlinked_qa_root_without_escape() {
        use std::os::unix::fs::symlink;
        let base = std::env::temp_dir().join(format!("ytcs-frame-link-{}", uuid::Uuid::new_v4()));
        let root = base.join("root");
        std::fs::create_dir_all(root.join("downloads")).unwrap();
        let video = root.join("downloads/video.mp4");
        std::fs::write(&video, b"fixture").unwrap();
        let alias = base.join("alias");
        symlink(&root, &alias).unwrap();
        let aliased_video = alias.join("downloads/video.mp4");
        assert_eq!(local_frame_video_path(aliased_video.to_str(), &alias.join("downloads"), None, Some(&alias)), Some(aliased_video));
        let outside = base.join("outside");
        std::fs::create_dir_all(&outside).unwrap();
        std::fs::write(outside.join("video.mp4"), b"fixture").unwrap();
        symlink(&outside, root.join("escape")).unwrap();
        assert!(local_frame_video_path(alias.join("escape/video.mp4").to_str(), &alias.join("downloads"), None, Some(&alias)).is_none());
    }
    #[test]
    fn qa_allowlist_blocks_other_commands() {
        for command in ["download_cloud_video", "cancel_cloud_download", "retranslate_subtitle_cache", "export_subtitle_srt"] {
            assert!(qa_command_allowed(command));
        }
        for command in ["save_url", "connect_gdrive", "install_app_update", "retry_job", "unknown"] {
            assert!(!qa_command_allowed(command));
        }
    }

    #[test]
    fn qa_download_directory_rejects_symlink() {
        let root = std::env::temp_dir().join(format!("ytcs-qa-download-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir(&root).unwrap();
        let root = root.canonicalize().unwrap();
        assert_eq!(qa_downloads_dir(&root).unwrap(), root.join("downloads"));
        std::fs::remove_dir(root.join("downloads")).unwrap();
        #[cfg(unix)] {
            std::os::unix::fs::symlink(std::env::temp_dir(), root.join("downloads")).unwrap();
            assert!(qa_downloads_dir(&root).is_err());
            std::fs::remove_file(root.join("downloads")).unwrap();
        }
        std::fs::remove_dir(root).unwrap();
    }

    #[test]
    fn qa_data_dir_rejects_missing_relative_and_outside() {
        let temp = std::env::temp_dir();
        assert!(qa_data_dir(None, &temp).is_err());
        assert!(qa_data_dir(Some(std::ffi::OsStr::new("relative")), &temp).is_err());
        assert!(qa_data_dir(Some(std::ffi::OsStr::new("/")), &temp).is_err());
        assert!(qa_data_dir(Some(temp.as_os_str()), &temp).is_err());
        let child = temp.join(format!("ytcs-qa-dir-test-{}", std::process::id()));
        std::fs::create_dir_all(&child).unwrap();
        assert_eq!(qa_data_dir(Some(child.as_os_str()), &temp).unwrap(), child.canonicalize().unwrap());
        std::fs::remove_dir(child).unwrap();
    }
}

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct CloudSyncProgress {
    done: usize,
    total: usize,
}

pub struct AppState {
    pub data_dir: PathBuf,
    pub bin_dir: PathBuf,
    pub jobs: Arc<JobManager>,
    pub rclone_serve: Arc<RcloneServeManager>,
    pub library_meta: Arc<LibraryMetaManager>,
    pub server_port: Arc<AtomicU16>,
    pub telegram: Arc<telegram::StreamRegistry>,
    pub telegram_live: Arc<telegram::live::Live>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DashboardState {
    pub app_version: String,
    pub qa_isolated: bool,
    pub tools: ToolsStatus,
    pub whisper: WhisperStatus,
    pub ocr: ocr::OcrStatus,
    pub vieneu: VieneuStatus,
    pub remotes: Vec<String>,
    pub config: AppConfig,
    pub server_port: u16,
    pub jobs: Vec<Job>,
    pub translations: Vec<SubtitleSummary>,
    pub subtitles_dir: String,
    pub saved_count: usize,
    pub last_synced_at: Option<String>,
    /// Where secrets are stored: "keyring" | "vault" | "session" (see secrets.rs).
    pub secrets_backend: String,
    /// One-shot migration notice: N keys moved into the secrets store at startup.
    pub migrated_keys: Option<usize>,
}

#[tauri::command]
async fn get_library_meta(state: State<'_, AppState>) -> Result<LibraryMeta, String> {
    Ok(state.library_meta.snapshot().await)
}

#[tauri::command]
async fn save_playback_progress(
    state: State<'_, AppState>,
    video_id: String,
    position_sec: f64,
    duration_sec: f64,
) -> Result<PlaybackProgress, String> {
    state
        .library_meta
        .save_playback_progress(&video_id, position_sec, duration_sec)
        .await
}

#[tauri::command]
async fn update_video_meta(
    state: State<'_, AppState>,
    video_id: String,
    custom_title: Option<String>,
    channel_override: Option<String>,
) -> Result<VideoMetaEntry, String> {
    state
        .library_meta
        .upsert_video_meta(
            &video_id,
            "",
            None,
            None,
            None,
            None,
            custom_title,
            channel_override,
        )
        .await
}

#[tauri::command]
async fn upsert_series(state: State<'_, AppState>, series: SeriesInput) -> Result<LibraryMeta, String> {
    state.library_meta.upsert_series(series).await
}

#[tauri::command]
async fn update_playlist_videos(
    state: State<'_, AppState>,
    playlist_id: String,
    add_videos: Vec<PlaylistVideoItem>,
    remove_video_ids: Vec<String>,
) -> Result<LibraryMeta, String> {
    state
        .library_meta
        .update_playlist_videos(&playlist_id, add_videos, remove_video_ids)
        .await
}

#[tauri::command]
async fn delete_series(state: State<'_, AppState>, series_id: String) -> Result<LibraryMeta, String> {
    state.library_meta.delete_series(&series_id).await
}

#[tauri::command]
async fn reorder_series_episodes(
    state: State<'_, AppState>,
    series_id: String,
    episode_ids: Vec<String>,
) -> Result<LibraryMeta, String> {
    state
        .library_meta
        .reorder_series_episodes(&series_id, episode_ids)
        .await
}

#[tauri::command]
async fn dismiss_series_suggestion(state: State<'_, AppState>, signature: String) -> Result<(), String> {
    state.library_meta.dismiss_suggestion(&signature).await
}

#[tauri::command]
async fn sync_library_meta(state: State<'_, AppState>) -> Result<LibraryMeta, String> {
    let cfg = load_config(&state.data_dir);
    library_meta::sync_library_meta_cloud(
        &state.data_dir,
        &state.bin_dir,
        &cfg.rclone_remote,
        &state.library_meta,
    )
    .await
}

#[tauri::command]
async fn preview_drive_reorg(
    state: State<'_, AppState>,
    requests: Vec<drive_organize::DriveMoveRequest>,
) -> Result<Vec<drive_organize::DriveMovePreview>, String> {
    let cfg = load_config(&state.data_dir);
    drive_organize::preview_drive_reorg(&state.jobs, &cfg.rclone_remote, requests).await
}

#[tauri::command]
async fn execute_drive_reorg(
    app: tauri::AppHandle,
    state: State<'_, AppState>,
    moves: Vec<drive_organize::DriveMovePreview>,
) -> Result<drive_organize::DriveReorgReport, String> {
    let cfg = load_config(&state.data_dir);
    drive_organize::execute_drive_reorg(
        &state.bin_dir,
        &cfg.rclone_remote,
        &state.jobs,
        &state.rclone_serve,
        moves,
        |prog| {
            let _ = app.emit("drive-reorg-progress", prog);
        },
    )
    .await
}

#[tauri::command]
async fn pick_local_video_files(
    app: tauri::AppHandle,
    state: State<'_, AppState>,
) -> Result<Vec<local_import::LocalVideoProbe>, String> {
    use tauri_plugin_dialog::DialogExt;
    let picked = app
        .dialog()
        .file()
        .add_filter("Video files", &["mp4", "mkv", "mov", "webm", "m4v"])
        .blocking_pick_files();
    let Some(files) = picked else {
        return Ok(Vec::new());
    };
    let mut out = Vec::new();
    for fp in files {
        if let Ok(path) = fp.into_path() {
            if let Ok(probed) =
                local_import::probe_local_video_file(&state.bin_dir, &path.to_string_lossy()).await
            {
                out.push(probed);
            }
        }
    }
    Ok(out)
}

#[tauri::command]
async fn probe_dropped_video_files(
    state: State<'_, AppState>,
    paths: Vec<String>,
) -> Result<Vec<local_import::LocalVideoProbe>, String> {
    let mut out = Vec::new();
    for p in paths {
        if let Ok(probed) = local_import::probe_local_video_file(&state.bin_dir, &p).await {
            out.push(probed);
        }
    }
    Ok(out)
}

#[tauri::command]
async fn enqueue_local_imports(
    state: State<'_, AppState>,
    items: Vec<local_import::LocalImportRequest>,
) -> Result<Vec<Job>, String> {
    let mut queued = Vec::new();
    for req in items {
        let probed = local_import::probe_local_video_file(&state.bin_dir, &req.path).await?;
        let title = req
            .title
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .unwrap_or(&probed.title)
            .to_string();
        let sub_mode = match req.subtitle_mode.as_deref() {
            Some("skip") => SubtitleEmbedMode::Skip,
            _ => SubtitleEmbedMode::Always,
        };
        let remux = req.remux_to_mp4.unwrap_or(probed.needs_remux);
        let upload = req.upload_to_cloud.unwrap_or(true);

        let _ = state
            .library_meta
            .upsert_video_meta(
                &probed.video_id,
                "local",
                Some(probed.path.clone()),
                Some(probed.probe.duration_sec),
                probed.probe.width,
                probed.probe.height,
                Some(title.clone()),
                req.target_folder.clone(),
            )
            .await;

        let _ = media_probe::ensure_video_thumbnail(
            &state.data_dir,
            &state.bin_dir,
            &probed.video_id,
            Some(std::path::Path::new(&probed.path)),
            None,
        )
        .await;

        if let Some(series_title) = req
            .series_title
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
        {
            let meta = state.library_meta.snapshot().await;
            let existing = req
                .series_id
                .as_deref()
                .and_then(|sid| meta.series.get(sid).cloned());
            let mut episodes = existing
                .as_ref()
                .map(|s| s.episodes.clone())
                .unwrap_or_default();
            if !episodes.iter().any(|e| e.video_id == probed.video_id) {
                let next_ep = (episodes.len() + 1) as u32;
                episodes.push(library_meta::SeriesEpisode {
                    video_id: probed.video_id.clone(),
                    episode_number: next_ep,
                    custom_title: Some(title.clone()),
                });
            }
            let _ = state
                .library_meta
                .upsert_series(SeriesInput {
                    id: existing.map(|s| s.id),
                    title: series_title.to_string(),
                    description: None,
                    cover_video_id: Some(probed.video_id.clone()),
                    channel_folder: req.target_folder.clone(),
                    auto_next: Some(true),
                    episodes,
                })
                .await;
        }

        let job = state
            .jobs
            .enqueue_local_import(
                probed.path,
                probed.video_id,
                title,
                sub_mode,
                remux,
                upload,
                req.target_folder,
            )
            .await;
        queued.push(job);
    }
    Ok(queued)
}

#[tauri::command]
async fn get_translation_job_detail(
    state: State<'_, AppState>,
    req: translate::TranslationDetailRequest,
) -> Result<translate::TranslationDetailResponse, String> {
    let ctx = state
        .jobs
        .lookup_translation_detail_target(&req.job_id)
        .await?;
    translate::read_translation_detail_snapshot(&state.data_dir, &ctx, &req)
}

#[tauri::command]
async fn get_dashboard_state(state: State<'_, AppState>) -> Result<DashboardState, String> {
    let (tools, remotes, jobs, saved) = tokio::join!(
        check_tools(&state.bin_dir),
        async { if qa_isolated() { Vec::new() } else { list_remotes(&state.bin_dir).await } },
        state.jobs.list_visible(),
        state.jobs.get_saved_ids()
    );
    let whisper = check_whisper_status(&state.data_dir, &state.bin_dir);
    let ocr = ocr::check_ocr_status(&state.data_dir);
    let vieneu = check_vieneu_status(&state.data_dir);
    let translations = translate::list_cached_subtitles(&state.data_dir);
    let config = load_config(&state.data_dir);
    Ok(DashboardState {
        app_version: env!("CARGO_PKG_VERSION").to_string(),
        qa_isolated: qa_isolated(),
        tools,
        whisper,
        ocr,
        vieneu,
        remotes,
        server_port: state.server_port.load(Ordering::Relaxed),
        config,
        jobs,
        translations,
        subtitles_dir: state.data_dir.join("subtitles").to_string_lossy().to_string(),
        saved_count: saved.ids.len(),
        last_synced_at: saved.last_synced_at,
        secrets_backend: secrets::backend(&state.data_dir).as_str().to_string(),
        migrated_keys: config::take_migration_notice(),
    })
}

#[tauri::command]
async fn sync_cloud_ids(app: tauri::AppHandle, state: State<'_, AppState>) -> Result<SavedIdsCache, String> {
    state
        .jobs
        .sync_from_cloud(|done, total| {
            let _ = app.emit("cloud-sync-progress", CloudSyncProgress { done, total });
        })
        .await
}

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct DownloadProgress {
    video_id: String,
    #[serde(skip_serializing_if = "std::ops::Not::not")]
    cancelled: bool,
    percent: u8,
    size_text: Option<String>,
    speed_text: Option<String>,
}

/// `rclone copyto` a Drive file to `dest_dir` (default: config `download_dir`).
/// Emits `download-progress` (keyed by `videoId`, no jobId; downloads bypass the job queue => no history).
/// Cancel: `cancel_cloud_download` => final event `{videoId, cancelled: true}` + error code `cancelled`. Errors: `{code: disk_full|not_writable|not_found|other, message}`.
#[tauri::command]
async fn download_cloud_video(
    app: tauri::AppHandle,
    state: State<'_, AppState>,
    video_id: String,
    dest_dir: Option<String>,
    conflict_policy: download::ConflictPolicy,
) -> Result<download::DownloadOutcome, download::DownloadError> {
    let info = state
        .jobs
        .get_saved_file(&video_id)
        .await
        .ok_or_else(|| download::DownloadError::new("not_found", "video not in cloud library"))?;
    let cfg = load_config(&state.data_dir);
    let dir = if qa_isolated() {
        qa_downloads_dir(&state.data_dir).map_err(|e| download::DownloadError::new("invalid_path", e))?
    } else {
        download::resolve_dest_dir(dest_dir.as_deref(), &cfg.download_dir)
    };
    let rclone = tools::find_binary("rclone", &state.bin_dir)
        .ok_or_else(|| download::DownloadError::new("other", "rclone is not installed"))?;
    let (cancel, _guard) = download::register(&video_id)
        .ok_or_else(|| download::DownloadError::new("other", "already downloading"))?;
    let vid = video_id.clone();
    let app2 = app.clone();
    let vid2 = video_id.clone();
    let res = download::download_file(
        &rclone,
        &tools::build_env_path(&state.bin_dir),
        &info.remote_path,
        info.size,
        &dir,
        conflict_policy,
        &cancel,
        move |percent, size_text, speed_text| {
            let _ = app.emit(
                "download-progress",
                DownloadProgress { video_id: vid.clone(), cancelled: false, percent, size_text, speed_text },
            );
        },
    )
    .await;
    if matches!(&res, Err(e) if e.code == "cancelled") {
        let _ = app2.emit(
            "download-progress",
            DownloadProgress { video_id: vid2, cancelled: true, percent: 0, size_text: None, speed_text: None },
        );
    }
    res
}

/// Cancel a running `download_cloud_video`. Returns false if none active for `video_id`.
#[tauri::command]
async fn cancel_cloud_download(video_id: String) -> bool {
    download::cancel(&video_id)
}

/// Unified Cloud Library: cloud files + local jobs + subtitle cache, deduped by video_id.
#[tauri::command]
async fn get_cloud_library(state: State<'_, AppState>) -> Result<Vec<CloudLibraryItem>, String> {
    let (saved, job_list) = tokio::join!(state.jobs.get_saved_ids(), state.jobs.list());
    let subs = translate::list_cached_subtitles(&state.data_dir);
    let subtitled = state.jobs.subtitled_ids().await;
    let cfg = load_config(&state.data_dir);
    Ok(build_cloud_library(
        &saved.files,
        &job_list,
        &subs,
        subtitled.as_ref(),
        &cfg.rclone_remote,
    ))
}

#[tauri::command]
async fn check_local_downloads(
    state: State<'_, AppState>,
) -> Result<std::collections::HashMap<String, String>, String> {
    let cfg = load_config(&state.data_dir);
    let dir = if qa_isolated() { qa_downloads_dir(&state.data_dir)? } else { download::resolve_dest_dir(None, &cfg.download_dir) };
    let saved = state.jobs.get_saved_ids().await;
    let mut found = std::collections::HashMap::new();
    for (vid, info) in &saved.files {
        if let Some(name) = download::local_file_name(&info.remote_path) {
            let candidate = dir.join(&name);
            if std::fs::symlink_metadata(&candidate).is_ok_and(|m| m.is_file()) {
                found.insert(vid.clone(), candidate.to_string_lossy().into_owned());
            }
        }
    }
    Ok(found)
}

#[tauri::command]
async fn pick_download_folder(app: tauri::AppHandle) -> Result<Option<String>, String> {
    use tauri_plugin_dialog::DialogExt;
    tokio::task::spawn_blocking(move || {
        let picked = app
            .dialog()
            .file()
            .set_title("Chọn thư mục tải về")
            .blocking_pick_folder();
        picked.map(|p| p.to_string())
    })
    .await
    .map_err(|e| format!("Dialog failed: {e}"))
}

#[tauri::command]
async fn reveal_in_finder(path: String) -> Result<(), String> {
    let p = PathBuf::from(&path);
    if !p.exists() {
        return Err("Tệp không còn tồn tại trên máy".to_string());
    }
    let status = if cfg!(target_os = "macos") {
        std::process::Command::new("open").arg("-R").arg(&p).status()
    } else if cfg!(target_os = "windows") {
        std::process::Command::new("explorer")
            .arg(format!("/select,{}", p.display()))
            .status()
    } else {
        let parent = p.parent().unwrap_or(&p);
        std::process::Command::new("xdg-open").arg(parent).status()
    }
    .map_err(|e| format!("Không mở được Finder: {e}"))?;
    if !status.success() {
        return Err("Không mở được Finder".to_string());
    }
    Ok(())
}

#[tauri::command]
async fn delete_local_file(path: String) -> Result<(), String> {
    let p = PathBuf::from(&path);
    let meta = std::fs::symlink_metadata(&p).map_err(|e| format!("Không tìm thấy tệp: {e}"))?;
    if !meta.is_file() {
        return Err("Chỉ có thể xoá tệp thông thường".to_string());
    }
    std::fs::remove_file(&p).map_err(|e| format!("Không xoá được tệp: {e}"))
}

#[tauri::command]
async fn download_missing_tools(state: State<'_, AppState>) -> Result<ToolsStatus, String> {
    install_missing_tools(&state.bin_dir).await
}

#[tauri::command]
async fn update_tools_cmd(state: State<'_, AppState>) -> Result<Vec<ToolUpdate>, String> {
    update_tools(&state.bin_dir).await
}

#[tauri::command]
async fn test_ai_connection(state: State<'_, AppState>) -> Result<String, String> {
    let cfg = load_config(&state.data_dir);
    translate::test_ai_connection(&cfg).await
}

#[tauri::command]
async fn test_whisper_cloud(state: State<'_, AppState>) -> Result<String, String> {
    let cfg = load_config(&state.data_dir);
    translate::test_whisper_cloud_connection(&cfg).await
}

#[tauri::command]
async fn list_ai_models_cmd(state: State<'_, AppState>) -> Result<Vec<String>, String> {
    let cfg = load_config(&state.data_dir);
    translate::list_ai_models(&cfg).await
}

#[tauri::command]
async fn install_whisper_cli_cmd(state: State<'_, AppState>) -> Result<WhisperStatus, String> {
    install_whisper_cli(&state.bin_dir).await?;
    let _ = tools::ensure_whisper_vad_model(&state.data_dir).await;
    Ok(check_whisper_status(&state.data_dir, &state.bin_dir))
}

#[tauri::command]
async fn remove_whisper_cli_cmd(state: State<'_, AppState>) -> Result<WhisperStatus, String> {
    remove_whisper_cli(&state.bin_dir).await?;
    Ok(check_whisper_status(&state.data_dir, &state.bin_dir))
}

#[tauri::command]
async fn download_whisper_model_cmd(
    state: State<'_, AppState>,
    model_name: String,
) -> Result<WhisperStatus, String> {
    download_whisper_model(&state.data_dir, &model_name).await?;
    Ok(check_whisper_status(&state.data_dir, &state.bin_dir))
}

#[tauri::command]
async fn remove_whisper_model_cmd(
    state: State<'_, AppState>,
    model_name: String,
) -> Result<WhisperStatus, String> {
    remove_whisper_model(&state.data_dir, &model_name)?;
    Ok(check_whisper_status(&state.data_dir, &state.bin_dir))
}

#[tauri::command]
async fn download_yamnet_model_cmd(state: State<'_, AppState>) -> Result<WhisperStatus, String> {
    yamnet::ensure_yamnet_model(&state.data_dir).await?;
    Ok(check_whisper_status(&state.data_dir, &state.bin_dir))
}

#[tauri::command]
async fn remove_yamnet_model_cmd(state: State<'_, AppState>) -> Result<WhisperStatus, String> {
    yamnet::remove_yamnet_model(&state.data_dir)?;
    Ok(check_whisper_status(&state.data_dir, &state.bin_dir))
}

#[tauri::command]
async fn download_wespeaker_model_cmd(state: State<'_, AppState>) -> Result<WhisperStatus, String> {
    diarize::ensure_wespeaker_model(&state.data_dir).await?;
    Ok(check_whisper_status(&state.data_dir, &state.bin_dir))
}

#[tauri::command]
async fn remove_wespeaker_model_cmd(state: State<'_, AppState>) -> Result<WhisperStatus, String> {
    diarize::remove_wespeaker_model(&state.data_dir)?;
    Ok(check_whisper_status(&state.data_dir, &state.bin_dir))
}

#[tauri::command]
async fn download_ppocr_model_cmd(state: State<'_, AppState>) -> Result<ocr::OcrStatus, String> {
    ocr::ppocr_onnx::ensure_ppocr_models(&state.data_dir).await?;
    Ok(ocr::check_ocr_status(&state.data_dir))
}

#[tauri::command]
async fn remove_ppocr_model_cmd(state: State<'_, AppState>) -> Result<ocr::OcrStatus, String> {
    ocr::ppocr_onnx::remove_ppocr_models(&state.data_dir)?;
    Ok(ocr::check_ocr_status(&state.data_dir))
}

#[tauri::command]
async fn install_vieneu_runtime_cmd(state: State<'_, AppState>) -> Result<VieneuStatus, String> {
    install_vieneu_runtime(&state.data_dir, &state.bin_dir).await?;
    Ok(check_vieneu_status(&state.data_dir))
}

#[tauri::command]
async fn remove_vieneu_runtime_cmd(state: State<'_, AppState>) -> Result<VieneuStatus, String> {
    remove_vieneu_runtime(&state.data_dir).await?;
    Ok(check_vieneu_status(&state.data_dir))
}

#[tauri::command]
async fn download_vieneu_model_cmd(
    state: State<'_, AppState>,
    model_name: String,
) -> Result<VieneuStatus, String> {
    download_vieneu_model(&state.data_dir, &model_name).await?;
    Ok(check_vieneu_status(&state.data_dir))
}

#[tauri::command]
async fn remove_vieneu_model_cmd(
    state: State<'_, AppState>,
    model_name: String,
) -> Result<VieneuStatus, String> {
    remove_vieneu_model(&state.data_dir, &model_name).await?;
    Ok(check_vieneu_status(&state.data_dir))
}

#[tauri::command]
async fn stop_vieneu_sidecar_cmd(state: State<'_, AppState>) -> Result<VieneuStatus, String> {
    stop_vieneu_sidecar().await;
    Ok(check_vieneu_status(&state.data_dir))
}

#[tauri::command]
async fn pick_audio_file_cmd() -> Result<Option<String>, String> {
    #[cfg(target_os = "macos")]
    {
        let out = tokio::process::Command::new("osascript")
            .args([
                "-e",
                "try\nPOSIX path of (choose file with prompt \"Select Reference Audio (.wav / .mp3, 3-8s)\")\non error\n\"\"\nend try",
            ])
            .output()
            .await
            .map_err(|e| format!("Failed to open file picker: {e}"))?;
        let path = String::from_utf8_lossy(&out.stdout).trim().to_string();
        return Ok(if path.is_empty() { None } else { Some(path) });
    }
    #[cfg(not(target_os = "macos"))]
    {
        Ok(None)
    }
}

#[tauri::command]
async fn open_extension_folder(app: tauri::AppHandle) -> Result<(), String> {
    let mut candidates = vec![];
    if let Ok(res_dir) = app.path().resource_dir() {
        candidates.push(res_dir.join("extension"));
    }
    if let Ok(cwd) = std::env::current_dir() {
        candidates.push(cwd.join("extension"));
        candidates.push(cwd.join("../../extension"));
    }
    let ext_dir = candidates
        .into_iter()
        .find(|p| p.join("manifest.json").is_file())
        .ok_or_else(|| "Bundled extension folder not found".to_string())?;

    let status = if cfg!(target_os = "macos") {
        std::process::Command::new("open").args(["-R", &ext_dir.to_string_lossy()]).status()
    } else if cfg!(target_os = "windows") {
        std::process::Command::new("explorer")
            .arg(format!("/select,{}", ext_dir.display()))
            .status()
    } else {
        let parent = ext_dir.parent().unwrap_or(&ext_dir);
        std::process::Command::new("xdg-open").arg(parent).status()
    }
    .map_err(|e| format!("Failed to open folder: {e}"))?;

    if !status.success() {
        return Err("Could not open extension folder".to_string());
    }
    Ok(())
}

fn validate_external_url(input: &str) -> Result<url::Url, String> {
    let url = url::Url::parse(input).map_err(|e| format!("Invalid URL: {e}"))?;
    if !matches!(url.scheme(), "http" | "https") {
        return Err("Only HTTP and HTTPS URLs are allowed".to_string());
    }
    Ok(url)
}

#[tauri::command]
async fn open_url(url: String) -> Result<(), String> {
    let url = validate_external_url(&url)?;
    let status = if cfg!(target_os = "macos") {
        std::process::Command::new("open").arg(url.as_str()).status()
    } else if cfg!(target_os = "windows") {
        // Avoid cmd.exe interpreting URL query characters as shell commands.
        std::process::Command::new("rundll32")
            .args(["url.dll,FileProtocolHandler", url.as_str()])
            .status()
    } else {
        std::process::Command::new("xdg-open").arg(url.as_str()).status()
    }.map_err(|e| format!("Failed to open URL: {e}"))?;
    if !status.success() {
        return Err("Could not open URL".to_string());
    }
    Ok(())
}

#[test]
fn external_url_scheme_validation() {
    for url in ["http://example.com", "https://example.com"] {
        assert!(validate_external_url(url).is_ok());
    }
    for url in ["file:///etc/passwd", "javascript:alert(1)", "not a url"] {
        assert!(validate_external_url(url).is_err());
    }
}

#[tauri::command]
async fn open_chrome_extensions() -> Result<(), String> {
    let res = if cfg!(target_os = "macos") {
        std::process::Command::new("open")
            .args(["-a", "Google Chrome", "chrome://extensions"])
            .status()
    } else if cfg!(target_os = "windows") {
        std::process::Command::new("cmd")
            .args(["/C", "start", "chrome", "chrome://extensions"])
            .status()
    } else {
        std::process::Command::new("google-chrome")
            .arg("chrome://extensions")
            .status()
    };
    match res {
        Ok(s) if s.success() => Ok(()),
        _ => Err("Could not launch Chrome. Please open chrome://extensions manually.".to_string()),
    }
}

#[tauri::command]
async fn save_app_config(state: State<'_, AppState>, patch: ConfigPatch) -> Result<AppConfig, String> {
    apply_app_config(&state.data_dir, patch, &state.telegram, &state.telegram_live).await
}

#[tauri::command]
async fn delete_api_key(state: State<'_, AppState>, target: String) -> Result<bool, String> {
    config::delete_api_key(&state.data_dir, &target)?;
    Ok(secrets::has(&state.data_dir, &target))
}

#[tauri::command]
async fn connect_gdrive(state: State<'_, AppState>, remote_name: Option<String>) -> Result<Vec<String>, String> {
    let name = remote_name.unwrap_or_else(|| "gdrive".to_string());
    connect_google_drive(&state.bin_dir, &name).await?;
    Ok(list_remotes(&state.bin_dir).await)
}

#[tauri::command]
async fn list_dirs(state: State<'_, AppState>, path: String) -> Result<Vec<String>, String> {
    list_remote_dirs(&state.bin_dir, &path).await
}

#[tauri::command]
async fn create_dir(state: State<'_, AppState>, path: String) -> Result<(), String> {
    create_remote_dir(&state.bin_dir, &path).await
}

#[tauri::command]
async fn cancel_job(state: State<'_, AppState>, id: String) -> Result<Option<Job>, String> {
    Ok(state.jobs.cancel(&id).await)
}

#[tauri::command]
async fn delete_job(state: State<'_, AppState>, id: String) -> Result<bool, String> {
    Ok(state.jobs.remove(&id).await)
}

#[tauri::command]
async fn retry_job(state: State<'_, AppState>, id: String, track: Option<String>) -> Result<Option<Job>, String> {
    state.jobs.retry(&id, track.as_deref()).await
}

#[tauri::command]
async fn clear_done_cloud_jobs(state: State<'_, AppState>) -> Result<usize, String> {
    state.jobs.clear_done_cloud_jobs().await
}

#[tauri::command]
async fn export_subtitle_srt(
    state: State<'_, AppState>,
    file_name: String,
    mode: Option<String>,
) -> Result<String, String> {
    translate::export_cached_srt(&state.data_dir, &file_name, mode.as_deref())
}

#[tauri::command]
async fn get_ocr_review(state: State<'_, AppState>, file_name: String) -> Result<translate::SubtitleBundle, String> {
    translate::get_cached_ocr_review(&state.data_dir, &file_name)
}

#[tauri::command]
async fn get_queue_decisions(state: State<'_, AppState>, file_name: String) -> Result<Vec<translate::QueueDecision>, String> {
    translate::get_queue_decisions(&state.data_dir, &file_name)
}

#[tauri::command]
async fn get_queue_snapshot(state: State<'_, AppState>, file_name: String) -> Result<serde_json::Value, String> {
    translate::get_queue_snapshot(&state.data_dir, &file_name)
}

#[tauri::command]
async fn set_queue_decision(state: State<'_, AppState>, file_name: String, item: translate::QueueDecision, expected_token: String) -> Result<String, String> {
    translate::set_queue_decision(&state.data_dir, &file_name, item, &expected_token)
}

#[tauri::command]
async fn get_ocr_evidence_image(
    state: State<'_, AppState>,
    file_name: String,
    video_id: String,
    evidence_file: String,
) -> Result<String, String> {
    translate::get_ocr_evidence_image(&state.data_dir, &file_name, &video_id, &evidence_file)
}

#[tauri::command]
async fn recover_ocr_frame(
    state: State<'_, AppState>, file_name: String, video_id: String, source: String, index: usize, position: Option<String>,
) -> Result<String, String> {
    let at_ms = translate::ocr_frame_time_at(&state.data_dir, &file_name, &video_id, &source, index, position.as_deref())?;
    let meta = state.library_meta.snapshot().await;
    let local = meta.videos.get(&video_id).and_then(|entry| entry.local_source_path.as_deref());
    let downloads = if qa_isolated() { qa_downloads_dir(&state.data_dir)? } else {
        download::resolve_dest_dir(None, &load_config(&state.data_dir).download_dir)
    };
    let qa_root = qa_isolated().then_some(state.data_dir.as_path());
    let mut path = local_frame_video_path(local, &downloads, None, qa_root);
    if path.is_none() {
        for job in state.jobs.list().await.into_iter().filter(|job| job.video_id.as_deref() == Some(&video_id)) {
            path = local_frame_video_path(job.local_source_path.as_deref(), &downloads, None, qa_root);
            if path.is_some() { break; }
        }
    }
    if path.is_none() {
        let saved = state.jobs.get_saved_file(&video_id).await;
        path = local_frame_video_path(None, &downloads, saved.as_ref().map(|file| file.remote_path.as_str()), qa_root);
    }
    let path = path.ok_or("Không tìm thấy video gốc trên máy; không tự tải video")?;
    let ffmpeg = tools::find_binary("ffmpeg", &state.bin_dir).ok_or("Không tìm thấy ffmpeg trên máy")?;
    ocr::evidence::recover_frame(&ffmpeg, &path, at_ms).await
}

fn local_frame_video_path(local: Option<&str>, downloads: &std::path::Path, remote: Option<&str>, qa_root: Option<&std::path::Path>) -> Option<PathBuf> {
    let valid = |path: &PathBuf| std::fs::symlink_metadata(path).is_ok_and(|meta| meta.is_file())
        && qa_root.is_none_or(|root| root.canonicalize().is_ok_and(|root| path.canonicalize().is_ok_and(|resolved| resolved.starts_with(root))));
    local.map(PathBuf::from).filter(&valid).or_else(|| remote.and_then(download::local_file_name)
        .map(|name| downloads.join(name)).filter(valid))
}

#[tauri::command]
async fn set_ocr_review_decision(
    state: State<'_, AppState>, file_name: String, cue_index: usize, expected_start_ms: u64,
    expected_original: String, expected_token: String, decision: Option<translate::OcrDecision>,
) -> Result<String, String> {
    translate::set_cached_ocr_decision(&state.data_dir, &file_name, cue_index, expected_start_ms, &expected_original, &expected_token, decision)
}

#[tauri::command]
async fn apply_ocr_text(
    state: State<'_, AppState>, file_name: String, cue_index: usize, expected_start_ms: u64,
    expected_original: String, expected_token: String, text: String,
) -> Result<String, String> {
    translate::apply_ocr_text(&state.data_dir, &file_name, cue_index, expected_start_ms, &expected_original, &expected_token, &text).await
}

#[tauri::command]
async fn restore_applied_cue(
    state: State<'_, AppState>, file_name: String, cue_index: usize, expected_start_ms: u64,
    expected_current: String, expected_token: String, original: String, translated: String,
    ocr_review: serde_json::Value,
) -> Result<String, String> {
    translate::restore_applied_cue(&state.data_dir, &file_name, cue_index, expected_start_ms, &expected_current, &expected_token, &original, &translated, ocr_review)
}

#[tauri::command]
async fn commit_ocr_review_changes(
    state: State<'_, AppState>,
    file_name: String,
    expected_token: String,
    changes: Vec<translate::StagedOcrChange>,
    cleanup_evidence: Option<bool>,
) -> Result<translate::CommitOcrReviewResult, String> {
    let max = load_config(&state.data_dir).max_subtitle_backups;
    let result = translate::commit_ocr_review_changes(&state.data_dir, &file_name, &expected_token, changes, max)?;
    if cleanup_evidence == Some(true) {
        if let Err(error) = state.jobs.cleanup_reviewed_evidence_if_idle(&file_name).await {
            eprintln!("Không thể dọn ảnh OCR: {error}");
        }
    }
    Ok(result)
}

#[tauri::command]
async fn translate_review_signs(
    state: State<'_, AppState>,
    file_name: String,
    items: Vec<String>,
) -> Result<Vec<String>, String> {
    let cfg = load_config(&state.data_dir);
    translate::translate_review_signs(&state.data_dir, &cfg, &file_name, items).await
}

#[tauri::command]
async fn list_subtitle_backups(
    state: State<'_, AppState>, file_name: String,
) -> Result<Vec<subtitle_backup::SubtitleBackupEntry>, String> {
    subtitle_backup::list_subtitle_backups(&state.data_dir, &file_name)
}

#[tauri::command]
async fn restore_subtitle_backup(
    state: State<'_, AppState>, file_name: String, backup_name: String,
) -> Result<subtitle_backup::RestoreBackupResult, String> {
    let max = load_config(&state.data_dir).max_subtitle_backups;
    subtitle_backup::restore_subtitle_backup(&state.data_dir, &file_name, &backup_name, max)
}

#[tauri::command]
async fn delete_subtitle_backup(
    state: State<'_, AppState>, file_name: String, backup_name: String,
) -> Result<subtitle_backup::BackupCleanupResult, String> {
    subtitle_backup::delete_subtitle_backup(&state.data_dir, &file_name, &backup_name)
}

#[tauri::command]
async fn clear_subtitle_backups(
    state: State<'_, AppState>, file_name: String,
) -> Result<subtitle_backup::BackupCleanupResult, String> {
    subtitle_backup::clear_subtitle_backups(&state.data_dir, &file_name)
}

#[tauri::command]
async fn get_backup_storage_stats(
    state: State<'_, AppState>,
) -> Result<subtitle_backup::BackupStorageStats, String> {
    subtitle_backup::get_backup_storage_stats(&state.data_dir)
}

#[tauri::command]
async fn cleanup_old_backups(
    state: State<'_, AppState>, older_than_days: u32,
) -> Result<subtitle_backup::BackupCleanupResult, String> {
    subtitle_backup::cleanup_old_backups(&state.data_dir, older_than_days)
}

#[tauri::command]
async fn dedup_subtitle_backups(
    state: State<'_, AppState>, file_name: Option<String>,
) -> Result<subtitle_backup::BackupCleanupResult, String> {
    subtitle_backup::dedup_subtitle_backups(&state.data_dir, file_name.as_deref())
}

#[tauri::command]
async fn clear_all_backups(
    state: State<'_, AppState>,
) -> Result<subtitle_backup::BackupCleanupResult, String> {
    subtitle_backup::clear_all_backups(&state.data_dir)
}

#[tauri::command]
async fn open_subtitles_folder(state: State<'_, AppState>) -> Result<(), String> {
    let dir = state.data_dir.join("subtitles");
    let _ = std::fs::create_dir_all(&dir);
    let status = if cfg!(target_os = "macos") {
        std::process::Command::new("open").arg(&dir).status()
    } else if cfg!(target_os = "windows") {
        std::process::Command::new("explorer").arg(&dir).status()
    } else {
        std::process::Command::new("xdg-open").arg(&dir).status()
    }
    .map_err(|e| format!("Failed to open folder: {e}"))?;
    if !status.success() {
        return Err("Failed to open subtitles folder".to_string());
    }
    Ok(())
}

#[tauri::command]
async fn delete_subtitle_cache(state: State<'_, AppState>, file_name: String, delete_backups: Option<bool>) -> Result<(), String> {
    delete_subtitle_cache_with_options(&state.data_dir, &file_name, delete_backups)
}

fn delete_subtitle_cache_with_options(data_dir: &std::path::Path, file_name: &str, delete_backups: Option<bool>) -> Result<(), String> {
    translate::delete_cached_subtitle(data_dir, file_name, delete_backups.unwrap_or(false))
}

#[test]
fn translate_delete_subtitle_cache_without_option_preserves_backups() {
    let root = std::env::temp_dir().join(format!("ytcs-delete-{}", uuid::Uuid::new_v4()));
    let subs = root.join("subtitles");
    std::fs::create_dir_all(&subs).unwrap();
    let name = "example_vi.json";
    std::fs::write(subs.join(name), b"{}").unwrap();
    for suffix in [".bak", ".bak.20261206-035200"] {
        std::fs::write(subs.join(format!("{name}{suffix}")), b"backup").unwrap();
    }
    delete_subtitle_cache_with_options(&root, name, None).unwrap();
    assert!(!subs.join(name).exists());
    for suffix in [".bak", ".bak.20261206-035200"] {
        assert_eq!(std::fs::read(subs.join(format!("{name}{suffix}"))).unwrap(), b"backup");
    }
    std::fs::remove_dir_all(root).unwrap();
}

#[tauri::command]
async fn retranslate_subtitle_cache(
    state: State<'_, AppState>,
    file_name: String,
) -> Result<Job, String> {
    let (video_id, title, seed_run_id) = translate::prepare_retranslate_from_cache_with_run_id(&state.data_dir, &file_name)?;
    let is_youtube = media_probe::is_youtube_id(&video_id);
    let title = if is_youtube && !qa_isolated() { translate::resolve_youtube_title_if_missing(&video_id, title).await } else { title };
    let url = if is_youtube { format!("https://www.youtube.com/watch?v={video_id}") } else { String::new() };
    Ok(state.jobs.enqueue_translate_with_run_id(url, video_id, title, seed_run_id).await)
}

#[tauri::command]
async fn rewhisper_subtitle_cache(
    state: State<'_, AppState>,
    file_name: String,
) -> Result<Job, String> {
    let max = load_config(&state.data_dir).max_subtitle_backups;
    let (video_id, title) = translate::prepare_rewhisper_from_cache(&state.data_dir, &file_name, max)?;
    let is_youtube = media_probe::is_youtube_id(&video_id);
    let title = if is_youtube && !qa_isolated() { translate::resolve_youtube_title_if_missing(&video_id, title).await } else { title };
    let url = if is_youtube { format!("https://www.youtube.com/watch?v={video_id}") } else { String::new() };
    Ok(state.jobs.enqueue_translate(url, video_id, title).await)
}

#[tauri::command]
async fn reocr_subtitle_cache(
    state: State<'_, AppState>,
    file_name: String,
) -> Result<Job, String> {
    let max = load_config(&state.data_dir).max_subtitle_backups;
    let (video_id, title) = translate::prepare_reocr_from_cache(&state.data_dir, &file_name, max)?;
    let is_youtube = media_probe::is_youtube_id(&video_id);
    let title = if is_youtube && !qa_isolated() { translate::resolve_youtube_title_if_missing(&video_id, title).await } else { title };
    let url = if is_youtube { format!("https://www.youtube.com/watch?v={video_id}") } else { String::new() };
    Ok(state.jobs.enqueue_translate(url, video_id, title).await)
}

#[tauri::command]
async fn backup_subtitles_cloud(state: State<'_, AppState>) -> Result<usize, String> {
    let cfg = load_config(&state.data_dir);
    translate::backup_subtitles_to_cloud(&state.data_dir, &state.bin_dir, &cfg.rclone_remote).await
}

#[tauri::command]
async fn restore_subtitles_cloud(state: State<'_, AppState>) -> Result<usize, String> {
    let cfg = load_config(&state.data_dir);
    translate::restore_subtitles_from_cloud(&state.data_dir, &state.bin_dir, &cfg.rclone_remote).await
}

#[tauri::command]
async fn restore_single_subtitle_cloud(
    state: State<'_, AppState>,
    video_id: String,
) -> Result<SubtitleSummary, String> {
    if qa_isolated() {
        return Err("Bị tắt ở chế độ QA cô lập".to_string());
    }
    let cfg = load_config(&state.data_dir);
    translate::restore_single_subtitle_from_cloud(
        &state.data_dir,
        &state.bin_dir,
        &cfg.rclone_remote,
        &video_id,
        &cfg.target_lang,
    )
    .await
}

#[derive(serde::Deserialize)]
#[serde(rename_all = "camelCase")]
struct ProbeVideoInput {
    video_id: String,
    local_path: Option<String>,
    duration_sec: Option<f64>,
}

#[derive(serde::Serialize)]
#[serde(rename_all = "camelCase")]
struct ProbeVideoResult {
    video_id: String,
    probe: library_meta::LanguageProbeRecord,
}

#[tauri::command]
async fn probe_video_languages(
    state: State<'_, AppState>,
    items: Vec<ProbeVideoInput>,
) -> Result<Vec<ProbeVideoResult>, String> {
    if qa_isolated() {
        return Err("Bị tắt ở chế độ QA cô lập".to_string());
    }
    let cfg = load_config(&state.data_dir);
    let meta_snapshot = state.library_meta.snapshot().await;
    let mut results = Vec::new();
    for item in items {
        if let Some(existing) = meta_snapshot
            .videos
            .get(&item.video_id)
            .and_then(|v| v.lang_probe.as_ref())
            .filter(|p| translate::languages_match(&p.target_lang, &cfg.target_lang))
        {
            results.push(ProbeVideoResult {
                video_id: item.video_id,
                probe: existing.clone(),
            });
            continue;
        }
        let is_youtube = media_probe::is_youtube_id(&item.video_id);
        let url = if is_youtube {
            format!("https://www.youtube.com/watch?v={}", item.video_id)
        } else {
            String::new()
        };
        let local_path_buf = item.local_path.as_deref().map(PathBuf::from);
        let probe = translate::probe_target_language(
            &state.data_dir,
            &state.bin_dir,
            &cfg,
            &url,
            &item.video_id,
            local_path_buf.as_deref(),
            item.duration_sec,
        )
        .await?;
        let _ = state
            .library_meta
            .upsert_lang_probe(&item.video_id, probe.clone())
            .await;
        results.push(ProbeVideoResult {
            video_id: item.video_id,
            probe,
        });
    }
    Ok(results)
}

#[tauri::command]
async fn enqueue_gallery_translate(
    state: State<'_, AppState>,
    video_id: String,
    title: String,
    force_source: Option<String>,
    local_path: Option<String>,
    allow_auto_skip: Option<bool>,
) -> Result<Job, String> {
    let is_youtube = media_probe::is_youtube_id(&video_id);
    let resolved_title = if is_youtube && !qa_isolated() {
        translate::resolve_youtube_title_if_missing(&video_id, title).await
    } else {
        title
    };
    let url = if is_youtube {
        format!("https://www.youtube.com/watch?v={video_id}")
    } else {
        String::new()
    };
    let auto_skip = allow_auto_skip.unwrap_or_else(|| force_source.is_none());
    Ok(state
        .jobs
        .enqueue_translate_full(
            url,
            video_id,
            resolved_title,
            auto_skip,
            local_path,
            force_source,
        )
        .await)
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct UpdateInfo {
    version: String,
    body: Option<String>,
}

#[tauri::command]
async fn check_app_update(app: tauri::AppHandle) -> Result<Option<UpdateInfo>, String> {
    if qa_isolated() { return Err("Bị tắt ở chế độ QA cô lập".into()); }
    let updater = app.updater().map_err(|e| format!("Updater init failed: {e}"))?;
    match updater.check().await.map_err(|e| format!("Update check failed: {e}"))? {
        Some(update) => Ok(Some(UpdateInfo {
            version: update.version,
            body: update.body,
        })),
        None => Ok(None),
    }
}

#[tauri::command]
async fn install_app_update(app: tauri::AppHandle, state: State<'_, AppState>) -> Result<(), String> {
    if qa_isolated() { return Err("Bị tắt ở chế độ QA cô lập".into()); }
    let updater = app.updater().map_err(|e| format!("Updater init failed: {e}"))?;
    let Some(update) = updater.check().await.map_err(|e| format!("Update check failed: {e}"))? else {
        return Err("Already on the latest version".to_string());
    };
    update
        .download_and_install(|_, _| {}, || {})
        .await
        .map_err(|e| format!("Install update failed: {e}"))?;
    state.rclone_serve.stop().await;
    app.restart();
}

#[tauri::command]
async fn save_url(
    state: State<'_, AppState>,
    url: String,
    subtitle_mode: Option<SubtitleEmbedMode>,
) -> Result<Job, String> {
    let trimmed = url.trim().to_string();
    if !is_valid_youtube_url(&trimmed) {
        return Err("Vui lòng nhập URL YouTube hợp lệ (https://youtube.com/... hoặc https://youtu.be/...)".to_string());
    }
    let video_id = jobs::extract_youtube_video_id(&trimmed);
    Ok(state
        .jobs
        .enqueue(EnqueueRequest {
            url: trimmed,
            video_id,
            title: None,
            channel_name: None,
            channel_id: None,
            timestamp: None,
            quality: None,
            subtitle_mode,
        })
        .await)
}

pub fn show_main_window(app: &tauri::AppHandle) {
    #[cfg(target_os = "macos")]
    let _ = app.set_activation_policy(tauri::ActivationPolicy::Regular);
    if let Some(w) = app.get_webview_window("main") {
        let _ = w.show();
        let _ = w.unminimize();
        let _ = w.set_focus();
    }
}

fn hide_main_window(app: &tauri::AppHandle) {
    if let Some(w) = app.get_webview_window("main") {
        let _ = w.hide();
    }
    #[cfg(target_os = "macos")]
    let _ = app.set_activation_policy(tauri::ActivationPolicy::Accessory);
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    #[cfg(debug_assertions)]
    let isolated_data_dir = if qa_isolated() {
        Some(qa_data_dir(std::env::var_os("YTCS_DATA_DIR").as_deref(), &std::env::temp_dir())
            .unwrap_or_else(|e| { eprintln!("QA cô lập: {e}"); std::process::exit(1) }))
    } else { None };
    let builder = tauri::Builder::default();
    #[cfg(all(debug_assertions, feature = "mcp-bridge"))]
    let builder = builder.plugin(
        tauri_plugin_mcp_bridge::Builder::new()
            .bind_address("127.0.0.1")
            .build(),
    );

    builder
        .plugin(tauri_plugin_updater::Builder::new().build())
        .plugin(tauri_plugin_dialog::init())
        .setup(move |app| {
            #[cfg(all(debug_assertions, feature = "mcp-bridge"))]
            app.add_capability(
                tauri::ipc::CapabilityBuilder::new("mcp-bridge-debug")
                    .window("main")
                    .permission("mcp-bridge:default"),
            )?;

            #[cfg(debug_assertions)]
            let data_dir = isolated_data_dir.clone().or_else(|| std::env::var_os("YTCS_DATA_DIR")
                .filter(|v| !v.is_empty())
                .map(PathBuf::from))
                .unwrap_or_else(|| {
                    app.path()
                        .app_data_dir()
                        .unwrap_or_else(|_| std::env::temp_dir().join("yt-cloud-saver-data"))
                });
            #[cfg(not(debug_assertions))]
            let data_dir = app
                .path()
                .app_data_dir()
                .unwrap_or_else(|_| std::env::temp_dir().join("yt-cloud-saver-data"));
            if qa_isolated() { eprintln!("QA cô lập — dữ liệu tạm: {}", data_dir.display()); }
            if qa_isolated() {
                let config_path = data_dir.join("rclone.conf");
                if let Ok(meta) = std::fs::symlink_metadata(&config_path) {
                    if !meta.file_type().is_file() {
                        return Err("QA cô lập: rclone.conf phải là file thường, không phải symlink".into());
                    }
                }
            }
            let bin_dir = data_dir.join("bin");
            let _ = std::fs::create_dir_all(&bin_dir);

            // YTCL-50: move plaintext keys out of config.json into the secrets store,
            // and pin every rclone invocation to <data_dir>/rclone.conf (chmod 0600).
            let _ = config::migrate_secrets(&data_dir);
            ensure_rclone_config(&data_dir);
            // B3: sweep orphaned `.partial` files (app-pattern, >24h) left by a killed download.
            if !qa_isolated() {
                let cfg = load_config(&data_dir);
                let dir = download::resolve_dest_dir(None, &cfg.download_dir);
                download::cleanup_orphan_partials(&dir, download::ORPHAN_MAX_AGE);
            }

            let jobs = JobManager::new(data_dir.clone(), bin_dir.clone());
            let rclone_serve = Arc::new(RcloneServeManager::new());
            let library_meta = Arc::new(LibraryMetaManager::new(data_dir.clone()));
            let initial_cfg = load_config(&data_dir);
            if !qa_isolated() {
                let sweep_jobs = Arc::clone(&jobs);
                let sweep_data_dir = data_dir.clone();
                let sweep_temp_dir = PathBuf::from(&initial_cfg.temp_dir);
                tauri::async_runtime::spawn(async move {
                    let _guard = temp_sweep::SWEEP_LOCK.write().await;
                    let active = sweep_jobs.active_video_ids().await;
                    let _ = tokio::task::spawn_blocking(move || {
                        temp_sweep::sweep(&sweep_temp_dir, &sweep_data_dir, &active);
                    }).await;
                });
            }
            let server_port = Arc::new(AtomicU16::new(initial_cfg.port));

            if let Some(win) = app.get_webview_window("main") {
                if qa_isolated() { let _ = win.set_title("QA cô lập — dữ liệu tạm"); }
                let _ = win.set_min_size(Some(tauri::LogicalSize::new(1080.0, 700.0)));
                if let Ok(sz) = win.inner_size() {
                    if sz.width < 1080 || sz.height < 700 {
                        let _ = win.set_size(tauri::LogicalSize::new(1280.0, 820.0));
                    }
                }
            }

            #[cfg(debug_assertions)]
            let background_sync_enabled = !qa_isolated() && std::env::var_os("YTCS_DISABLE_BACKGROUND_SYNC").is_none();
            #[cfg(not(debug_assertions))]
            let background_sync_enabled = true;
            if background_sync_enabled {
                let jobs_for_sync = Arc::clone(&jobs);
                let meta_for_sync = Arc::clone(&library_meta);
                let data_for_sync = data_dir.clone();
                let bin_for_sync = bin_dir.clone();
                tauri::async_runtime::spawn(async move {
                    let _ = jobs_for_sync.sync_from_cloud(|_, _| {}).await;
                    let cfg = load_config(&data_for_sync);
                    let _ = library_meta::sync_library_meta_cloud(
                        &data_for_sync,
                        &bin_for_sync,
                        &cfg.rclone_remote,
                        &meta_for_sync,
                    )
                    .await;
                });
            }

            let telegram: Arc<telegram::StreamRegistry> = Arc::default();
            let server_state = ServerState {
                data_dir: data_dir.clone(),
                bin_dir: bin_dir.clone(),
                jobs: Arc::clone(&jobs),
                rclone_serve: Arc::clone(&rclone_serve),
                library_meta: Arc::clone(&library_meta),
                server_port: Arc::clone(&server_port),
                app_handle: app.handle().clone(),
                telegram: Arc::clone(&telegram),
            };
            if !qa_isolated() {
                tauri::async_runtime::spawn(async move {
                    start_server(server_state).await;
                });
            }

            app.manage(AppState {
                data_dir,
                bin_dir,
                jobs,
                rclone_serve,
                library_meta,
                server_port,
                telegram,
                telegram_live: Arc::default(),
            });

            let show_i = MenuItem::with_id(app, "show", "Open YT Cloud Saver", true, None::<&str>)?;
            let quit_i = MenuItem::with_id(app, "quit", "Quit YT Cloud Saver", true, None::<&str>)?;
            let menu = Menu::with_items(app, &[&show_i, &quit_i])?;

            let mut tray_builder = TrayIconBuilder::new()
                .menu(&menu)
                .show_menu_on_left_click(false)
                .tooltip("YT Cloud Saver (127.0.0.1:4873)")
                .on_menu_event(|app, event| match event.id.as_ref() {
                    "show" => show_main_window(app),
                    "quit" => app.exit(0),
                    _ => {}
                })
                .on_tray_icon_event(|tray, event| {
                    if let TrayIconEvent::Click {
                        button: MouseButton::Left,
                        button_state: MouseButtonState::Up,
                        ..
                    } = event
                    {
                        let app = tray.app_handle();
                        let visible = app
                            .get_webview_window("main")
                            .and_then(|w| w.is_visible().ok())
                            .unwrap_or(false);
                        if visible {
                            hide_main_window(app);
                        } else {
                            show_main_window(app);
                        }
                    }
                });

            if let Some(icon) = app.default_window_icon() {
                tray_builder = tray_builder.icon(icon.clone());
            }
            tray_builder.build(app)?;

            Ok(())
        })
        .on_window_event(|window, event| {
            if let WindowEvent::CloseRequested { api, .. } = event {
                hide_main_window(window.app_handle());
                api.prevent_close();
            }
        })
        .invoke_handler(|invoke| {
            let cmd = invoke.message.command();
            // ponytail: QA allows only reviewed local operations; review additions before enabling them.
            if qa_isolated() && !qa_command_allowed(cmd) {
                invoke.resolver.reject("Bị tắt ở chế độ QA cô lập");
                return true;
            }
            let handler: fn(tauri::ipc::Invoke<tauri::Wry>) -> bool = tauri::generate_handler![
            get_dashboard_state,
            telegram_status,
            telegram_wait,
            telegram_close,
            telegram_connect,
            telegram_request_code,
            telegram_submit_code,
            telegram_submit_password,
            telegram_chats,
            telegram_topics,
            telegram_videos,
            telegram_messages,
            telegram_part,
            telegram_thumb,
            telegram_scan,
            telegram_open,
            telegram_logout,
            get_translation_job_detail,
            get_library_meta,
            save_playback_progress,
            update_video_meta,
            upsert_series,
            update_playlist_videos,
            delete_series,
            reorder_series_episodes,
            dismiss_series_suggestion,
            sync_library_meta,
            preview_drive_reorg,
            execute_drive_reorg,
            pick_local_video_files,
            probe_dropped_video_files,
            enqueue_local_imports,
            save_app_config,
            delete_api_key,
            connect_gdrive,
            list_dirs,
            create_dir,
            cancel_job,
            delete_job,
            retry_job,
            clear_done_cloud_jobs,
            export_subtitle_srt,
            get_ocr_review,
            get_queue_decisions,
            get_queue_snapshot,
            set_queue_decision,
            get_ocr_evidence_image,
            recover_ocr_frame,
            set_ocr_review_decision,
            apply_ocr_text,
            delete_subtitle_cache,
            retranslate_subtitle_cache,
            rewhisper_subtitle_cache,
            reocr_subtitle_cache,
            restore_applied_cue,
            commit_ocr_review_changes,
            translate_review_signs,
            list_subtitle_backups,
            restore_subtitle_backup,
            delete_subtitle_backup,
            clear_subtitle_backups,
            get_backup_storage_stats,
            cleanup_old_backups,
            dedup_subtitle_backups,
            clear_all_backups,
            open_subtitles_folder,
            backup_subtitles_cloud,
            restore_subtitles_cloud,
            restore_single_subtitle_cloud,
            probe_video_languages,
            enqueue_gallery_translate,
            check_app_update,
            install_app_update,
            save_url,
            sync_cloud_ids,
            get_cloud_library,
            check_local_downloads,
            pick_download_folder,
            reveal_in_finder,
            delete_local_file,
            download_cloud_video,
            cancel_cloud_download,
            download_missing_tools,
            update_tools_cmd,
            test_ai_connection,
            test_whisper_cloud,
            list_ai_models_cmd,
            install_whisper_cli_cmd,
            remove_whisper_cli_cmd,
            download_whisper_model_cmd,
            remove_whisper_model_cmd,
            download_yamnet_model_cmd,
            remove_yamnet_model_cmd,
            download_wespeaker_model_cmd,
            remove_wespeaker_model_cmd,
            download_ppocr_model_cmd,
            remove_ppocr_model_cmd,
            install_vieneu_runtime_cmd,
            remove_vieneu_runtime_cmd,
            download_vieneu_model_cmd,
            remove_vieneu_model_cmd,
            stop_vieneu_sidecar_cmd,
            pick_audio_file_cmd,
            open_extension_folder,
            open_url,
            open_chrome_extensions
            ];
            handler(invoke)
        })
        .build(tauri::generate_context!())
        .expect("error while building tauri application")
        .run(|app, event| {
            if let RunEvent::Exit = event {
                let st = app.state::<AppState>();
                let serve = Arc::clone(&st.rclone_serve);
                tauri::async_runtime::block_on(async move {
                    serve.stop().await;
                    stop_vieneu_sidecar().await;
                });
            }
            #[cfg(target_os = "macos")]
            if let RunEvent::Reopen {
                has_visible_windows: false,
                ..
            } = event
            {
                show_main_window(app);
            }
        });
}

// --- Telegram trial ---------------------------------------------------------
//
// Every command below refuses while the feature is off, so a switched-off app
// reads no keychain item and opens no connection. QA isolated mode blocks them
// all already, since they are not in `qa_command_allowed`.

use telegram::live::{APP_KEYS_ID, SESSION_ID};
use telegram::TgError;

fn telegram_on(data_dir: &std::path::Path) -> Result<(), String> {
    if config::load_config(data_dir).telegram_enabled {
        Ok(())
    } else {
        Err("telegram_disabled".into())
    }
}

/// Voids the stream token, closes the connection and forgets a half-done login.
async fn telegram_shutdown(registry: &telegram::StreamRegistry, live: &telegram::live::Live) {
    registry.clear().await;
    live.disconnect().await;
}

async fn apply_app_config(
    data_dir: &std::path::Path,
    patch: ConfigPatch,
    registry: &telegram::StreamRegistry,
    live: &telegram::live::Live,
) -> Result<AppConfig, String> {
    let switching_off = patch.telegram_enabled == Some(false);
    let saved = save_config(data_dir, patch)?;
    if switching_off {
        telegram_shutdown(registry, live).await;
    }
    Ok(saved)
}

/// The code the UI gets. A dead session is confirmed with Telegram before
/// anything is deleted.
async fn telegram_fail(state: &AppState, e: TgError) -> String {
    if e != TgError::Session {
        return e.code().to_string();
    }
    let answer = state.telegram_live.is_authorized().await;
    let mut delete_failed = None;
    let confirmed = telegram::confirm_revoked(answer, || {
        delete_failed = secrets::keychain_only::delete(SESSION_ID).err();
    });
    if confirmed == TgError::Session {
        telegram_shutdown(&state.telegram, &state.telegram_live).await;
    }
    delete_failed.unwrap_or_else(|| confirmed.code()).to_string()
}

/// App keys and session from the keychain, then a connection.
async fn telegram_connect_stored(live: &telegram::live::Live) -> Result<(bool, bool), Result<TgError, String>> {
    let stored = secrets::keychain_only::get(APP_KEYS_ID)
        .map_err(|e| Err(e.to_string()))?
        .ok_or_else(|| Err("telegram_no_keys".to_string()))?;
    let (id, hash) = stored.split_once(':').ok_or_else(|| Err("telegram_no_keys".to_string()))?;
    let id: i32 = id.parse().map_err(|_| Err("telegram_no_keys".to_string()))?;
    let session = secrets::keychain_only::get(SESSION_ID).map_err(|e| Err(e.to_string()))?;
    let authorized = live.connect(id, hash, session.as_deref()).await.map_err(Ok)?;
    Ok((authorized, session.is_some()))
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct TelegramStatus {
    enabled: bool,
    /// App keys are in the keychain, so only the phone step is left.
    has_keys: bool,
    connected: bool,
    has_session: bool,
}

/// A keychain failure is an error, not "no keys": the UI shows its own screen.
#[tauri::command]
async fn telegram_status(state: State<'_, AppState>) -> Result<TelegramStatus, String> {
    if !config::load_config(&state.data_dir).telegram_enabled {
        return Ok(TelegramStatus { enabled: false, has_keys: false, connected: false, has_session: false });
    }
    Ok(TelegramStatus {
        enabled: true,
        has_keys: secrets::keychain_only::get(APP_KEYS_ID)?.is_some(),
        connected: state.telegram_live.is_connected().await,
        has_session: secrets::keychain_only::get(SESSION_ID)?.is_some(),
    })
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct TelegramWait {
    /// Seconds left on a flood wait, 0 when clear.
    wait_secs: u64,
    /// Why the current video stopped, if it did.
    play_error: Option<String>,
}

/// Polled by the UI, so it must not read the keychain.
#[tauri::command]
async fn telegram_wait(state: State<'_, AppState>) -> Result<TelegramWait, String> {
    let play_error = match state.telegram.current().await.and_then(|f| f.last_error()) {
        Some(e) => Some(telegram_fail(&state, e).await),
        None => None,
    };
    Ok(TelegramWait { wait_secs: state.telegram_live.flood.remaining_secs().await, play_error })
}

/// Stores the app keys, then connects. `api_id`/`api_hash` are `None` when the
/// keys are already in the keychain from an earlier run.
#[tauri::command]
async fn telegram_connect(
    state: State<'_, AppState>,
    api_id: Option<String>,
    api_hash: Option<String>,
) -> Result<bool, String> {
    telegram_on(&state.data_dir)?;
    if let (Some(id), Some(hash)) = (api_id.as_deref(), api_hash.as_deref()) {
        let id: i32 = id.trim().parse().map_err(|_| "telegram_bad_api_id".to_string())?;
        secrets::keychain_only::set(APP_KEYS_ID, &format!("{id}:{}", hash.trim()))?;
    }
    let (authorized, had_session) = match telegram_connect_stored(&state.telegram_live).await {
        Ok(found) => found,
        Err(Ok(e)) => return Err(telegram_fail(&state, e).await),
        Err(Err(code)) => return Err(code),
    };
    // Telegram itself just said the stored session is no good.
    if had_session && !authorized {
        secrets::keychain_only::delete(SESSION_ID)?;
    }
    // Switched off while we were connecting.
    if let Err(off) = telegram_on(&state.data_dir) {
        telegram_shutdown(&state.telegram, &state.telegram_live).await;
        return Err(off);
    }
    Ok(authorized)
}

#[tauri::command]
async fn telegram_request_code(state: State<'_, AppState>, phone: String) -> Result<(), String> {
    telegram_on(&state.data_dir)?;
    match state.telegram_live.request_code(phone.trim()).await {
        Ok(()) => Ok(()),
        Err(e) => Err(telegram_fail(&state, e).await),
    }
}

/// Saves the session as soon as there is one, so a restart does not log in
/// again. If it cannot be stored, the login is undone.
async fn telegram_finish_login(state: &AppState, step: telegram::LoginStep) -> Result<String, String> {
    if step == telegram::LoginStep::NeedPassword {
        return Ok("password".to_string());
    }
    let saved = match state.telegram_live.session_string().await {
        Some(session) => secrets::keychain_only::set(SESSION_ID, &session).map_err(str::to_string),
        None => Err(secrets::keychain_only::WRITE_FAILED.to_string()),
    };
    let failed = saved.is_err();
    let out = telegram::persist_or_revoke(saved, state.telegram_live.sign_out()).await;
    if failed {
        state.telegram_live.disconnect().await;
    }
    out.map(|()| "done".to_string())
}

#[tauri::command]
async fn telegram_submit_code(state: State<'_, AppState>, code: String) -> Result<String, String> {
    telegram_on(&state.data_dir)?;
    match state.telegram_live.submit_code(code.trim()).await {
        Ok(step) => telegram_finish_login(&state, step).await,
        Err(e) => Err(telegram_fail(&state, e).await),
    }
}

#[tauri::command]
async fn telegram_submit_password(state: State<'_, AppState>, password: String) -> Result<String, String> {
    telegram_on(&state.data_dir)?;
    match state.telegram_live.submit_password(&password).await {
        Ok(step) => telegram_finish_login(&state, step).await,
        Err(e) => Err(telegram_fail(&state, e).await),
    }
}

#[tauri::command]
async fn telegram_chats(state: State<'_, AppState>, older: Option<bool>) -> Result<telegram::live::ChatPage, String> {
    telegram_on(&state.data_dir)?;
    match state.telegram_live.list_chats(older.unwrap_or(false)).await {
        Ok(chats) => Ok(chats),
        Err(e) => Err(telegram_fail(&state, e).await),
    }
}

#[tauri::command]
async fn telegram_topics(state: State<'_, AppState>, chat_id: i64) -> Result<Vec<telegram::live::TopicInfo>, String> {
    telegram_on(&state.data_dir)?;
    match state.telegram_live.list_topics(chat_id).await {
        Ok(topics) => Ok(topics),
        Err(e) => Err(telegram_fail(&state, e).await),
    }
}

#[tauri::command]
async fn telegram_videos(
    state: State<'_, AppState>,
    chat_id: i64,
    top_msg_id: Option<i32>,
    offset_id: Option<i32>,
    url_cursor: Option<telegram::UrlCursor>,
    skip_videos: Option<bool>,
    skip_urls: Option<bool>,
) -> Result<telegram::live::VideoListPage, String> {
    telegram_on(&state.data_dir)?;
    match state
        .telegram_live
        .list_videos(
            chat_id,
            top_msg_id,
            offset_id.unwrap_or(0),
            url_cursor,
            skip_videos.unwrap_or(false),
            skip_urls.unwrap_or(false),
        )
        .await
    {
        Ok(page) => Ok(page),
        Err(e) => Err(telegram_fail(&state, e).await),
    }
}

#[tauri::command]
async fn telegram_messages(
    state: State<'_, AppState>,
    chat_id: i64,
    top_msg_id: Option<i32>,
    offset_id: Option<i32>,
) -> Result<telegram::live::MessageBatch, String> {
    telegram_on(&state.data_dir)?;
    match state.telegram_live.list_messages(chat_id, top_msg_id, offset_id.unwrap_or(0)).await {
        Ok(batch) => Ok(batch),
        Err(e) => Err(telegram_fail(&state, e).await),
    }
}

#[tauri::command]
async fn telegram_thumb(
    state: State<'_, AppState>,
    chat_id: i64,
    message_id: i32,
) -> Result<Option<String>, String> {
    telegram_on(&state.data_dir)?;
    match state.telegram_live.fetch_thumb(chat_id, message_id).await {
        Ok(thumb) => Ok(thumb),
        Err(e) => Err(telegram_fail(&state, e).await),
    }
}

/// A link to a text message: that message and the videos posted after it.
#[tauri::command]
async fn telegram_part(
    state: State<'_, AppState>,
    chat_id: i64,
    message_id: i32,
    after: Option<i32>,
    had_video: bool,
    skip: Option<i32>,
    stops: Vec<i32>,
) -> Result<telegram::live::PartPage, String> {
    telegram_on(&state.data_dir)?;
    match state.telegram_live.read_part(chat_id, message_id, after, had_video, skip, &stops).await {
        Ok(page) => Ok(page),
        Err(e) => Err(telegram_fail(&state, e).await),
    }
}

/// One step of "which topics have video". The UI paces and stops the loop.
#[tauri::command]
async fn telegram_scan(
    state: State<'_, AppState>,
    chat_id: i64,
    filter: usize,
    offset_id: i32,
) -> Result<telegram::live::ScanPage, String> {
    telegram_on(&state.data_dir)?;
    match state.telegram_live.scan_topics(chat_id, filter, offset_id).await {
        Ok(page) => Ok(page),
        Err(e) => Err(telegram_fail(&state, e).await),
    }
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct TelegramStream {
    stream_url: String,
    size: i64,
    duration: Option<i64>,
    date: i64,
    kind: &'static str,
}

/// Makes one video playable and hands back its URL. The chat id and message id
/// stay inside the app: only the random token travels over HTTP.
#[tauri::command]
async fn telegram_open(state: State<'_, AppState>, chat_id: i64, message_id: i32) -> Result<TelegramStream, String> {
    telegram_on(&state.data_dir)?;
    let (file, info) = match state.telegram_live.open(chat_id, message_id).await {
        Ok(found) => found,
        Err(e) => return Err(telegram_fail(&state, e).await),
    };
    let mime = telegram::mime_for_name(&format!("x.{}", info.kind.to_ascii_lowercase()));
    let token = state.telegram.publish(file, mime).await;
    let port = state.server_port.load(Ordering::Relaxed);
    Ok(TelegramStream {
        stream_url: format!("http://127.0.0.1:{port}/telegram/stream/{token}"),
        size: info.size,
        duration: info.duration,
        date: info.date,
        kind: info.kind,
    })
}

/// Stops the playing video (leaving the player).
#[tauri::command]
async fn telegram_close(state: State<'_, AppState>) -> Result<(), String> {
    state.telegram.clear().await;
    Ok(())
}

/// Revokes the session on Telegram and clears this machine either way. `false`
/// means the Owner should also revoke it in Telegram > Devices.
#[tauri::command]
async fn telegram_logout(state: State<'_, AppState>, forget_keys: bool) -> Result<bool, String> {
    telegram_on(&state.data_dir)?;
    let live = &state.telegram_live;
    let revoked = telegram::revoke_session(
        live.is_connected().await,
        secrets::keychain_only::get(SESSION_ID).map(|s| s.is_some()).map_err(|_| ()),
        async { telegram_connect_stored(live).await.map(|f| f.0).map_err(|e| e.unwrap_or(TgError::Internal)) },
        live.sign_out(),
    )
    .await;
    telegram_shutdown(&state.telegram, live).await;
    secrets::keychain_only::delete(SESSION_ID)?;
    if forget_keys {
        secrets::keychain_only::delete(APP_KEYS_ID)?;
    }
    Ok(revoked)
}

#[cfg(test)]
mod telegram_config_tests {
    use super::*;

    #[tokio::test]
    async fn switching_off_voids_the_stream_and_the_connection() {
        let _keychain = secrets::test_support::install_fake_backend(Arc::new(
            secrets::test_support::FakeKeyring::new(),
        ));
        let dir = std::env::temp_dir().join(format!("ytcs-tg-off-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&dir).unwrap();
        struct One;
        impl telegram::ChunkSource for One {
            fn total_len(&self) -> u64 {
                1
            }
            fn fetch_chunk(
                &self,
                _: u64,
            ) -> std::pin::Pin<Box<dyn std::future::Future<Output = Result<Vec<u8>, TgError>> + Send + '_>> {
                Box::pin(async { Ok(vec![0]) })
            }
        }
        let registry = telegram::StreamRegistry::default();
        let live = telegram::live::Live::default();
        let file = Arc::new(telegram::ChunkedFile::new(Arc::new(One), Arc::clone(&live.flood)));
        let token = registry.publish(file, "video/mp4").await;
        let patch = |v: bool| serde_json::from_value::<ConfigPatch>(serde_json::json!({"telegramEnabled": v})).unwrap();

        assert!(apply_app_config(&dir, patch(true), &registry, &live).await.unwrap().telegram_enabled);
        assert!(registry.take_if(&token).await.is_some());
        assert!(!apply_app_config(&dir, patch(false), &registry, &live).await.unwrap().telegram_enabled);
        assert!(registry.take_if(&token).await.is_none());
        assert!(!live.is_connected().await);
        assert_eq!(telegram_on(&dir), Err("telegram_disabled".to_string()));
        let _ = std::fs::remove_dir_all(&dir);
    }
}
