use crate::config::{load_config, save_config, ConfigPatch};
use crate::jobs::{EnqueueRequest, JobManager};
use crate::library_meta::LibraryMetaManager;
use crate::rclone_stream::RcloneServeManager;
use crate::tools::{check_tools, create_remote_dir, list_remote_dirs, list_remotes};
use crate::translate::load_cached_subtitles;
use axum::body::Body;
use axum::extract::{Path, Query, State};
use axum::http::{header, HeaderMap, HeaderName, StatusCode};
use axum::response::{IntoResponse, Response};
use axum::routing::{get, post};
use axum::{Json, Router};
use serde::Deserialize;
use serde_json::json;
use std::path::PathBuf;
use std::sync::atomic::{AtomicU16, Ordering};
use std::sync::Arc;
use tokio::io::{AsyncReadExt, AsyncSeekExt};
use tower_http::cors::{AllowOrigin, CorsLayer};
use url::Url;

// Origin limits browser access, not local processes that can forge headers.
const EXTENSION_ORIGIN: &str = "chrome-extension://ecjeiiecjfebbocebenanhekaacibpog";

/// Allow only the desktop webview, dev server, and pinned Chrome extension.
fn is_trusted_origin(origin: &str) -> bool {
    origin == "tauri://localhost"
        || origin == "https://tauri.localhost"
        || origin == "http://tauri.localhost"
        || origin == "http://localhost:1420"
        || origin == "http://127.0.0.1:1420"
        || origin == EXTENSION_ORIGIN
}

async fn reject_foreign_origin(
    req: axum::extract::Request,
    next: axum::middleware::Next,
) -> Response {
    let origins = req.headers().get_all(header::ORIGIN);
    let mut origins = origins.iter();
    match (origins.next(), origins.next()) {
        (Some(origin), None) if origin.to_str().is_ok_and(is_trusted_origin) => {}
        (None, None) if req.method() == axum::http::Method::GET || req.method() == axum::http::Method::HEAD => {}
        _ => return (StatusCode::FORBIDDEN, "origin not allowed").into_response(),
    }
    next.run(req).await
}

fn cors_layer() -> CorsLayer {
    use axum::http::Method;
    CorsLayer::new()
        .allow_origin(AllowOrigin::predicate(|origin, _| {
            is_trusted_origin(origin.to_str().unwrap_or(""))
        }))
        .allow_methods([
            Method::GET,
            Method::POST,
            Method::DELETE,
            Method::PUT,
            Method::OPTIONS,
        ])
        .allow_headers([
            header::CONTENT_TYPE,
            header::AUTHORIZATION,
            header::RANGE,
            header::ACCEPT,
        ])
        .expose_headers([HeaderName::from_static("x-ytcs-stream-source")])
}

#[derive(Clone)]
pub struct ServerState {
    pub data_dir: PathBuf,
    pub bin_dir: PathBuf,
    pub jobs: Arc<JobManager>,
    pub rclone_serve: Arc<RcloneServeManager>,
    pub library_meta: Arc<LibraryMetaManager>,
    pub server_port: Arc<AtomicU16>,
    pub app_handle: tauri::AppHandle,
    pub telegram: Arc<crate::telegram::StreamRegistry>,
}

#[derive(Deserialize)]
struct DirQuery {
    path: Option<String>,
}

#[derive(Deserialize)]
struct MkdirBody {
    path: String,
}

fn default_true() -> bool {
    true
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct TranslateBody {
    url: String,
    video_id: String,
    title: Option<String>,
    #[serde(default = "default_true")]
    allow_auto_skip: bool,
}

pub fn is_valid_youtube_url(value: &str) -> bool {
    let Ok(u) = Url::parse(value) else {
        return false;
    };
    if u.scheme() != "https" {
        return false;
    }
    matches!(
        u.host_str(),
        Some("www.youtube.com" | "youtube.com" | "m.youtube.com" | "youtu.be")
    )
}

/// Serialized config view for HTTP/IPC. Key fields are `skip_serializing`, so this
/// only ever carries `hasKey` flags — never key material (YTCL-50 §3.4).
fn config_json(data_dir: &std::path::Path) -> serde_json::Value {
    serde_json::to_value(load_config(data_dir)).unwrap_or_default()
}

async fn health(State(st): State<ServerState>) -> impl IntoResponse {
    let (tools, remotes) = tokio::join!(check_tools(&st.bin_dir), list_remotes(&st.bin_dir));
    let ocr = crate::ocr::check_ocr_status(&st.data_dir);
    Json(json!({
        "ok": true,
        "tools": tools,
        "ocr": ocr,
        "remotes": remotes,
        "config": config_json(&st.data_dir),
    }))
}

async fn get_config(State(st): State<ServerState>) -> impl IntoResponse {
    Json(json!({ "config": config_json(&st.data_dir) }))
}

async fn post_config(
    State(st): State<ServerState>,
    Json(patch): Json<ConfigPatch>,
) -> impl IntoResponse {
    match save_config(&st.data_dir, without_app_only_fields(patch)) {
        Ok(config) => (StatusCode::OK, Json(json!({ "config": config }))),
        Err(err) => (StatusCode::INTERNAL_SERVER_ERROR, Json(json!({ "error": err }))),
    }
}

/// Switching Telegram on or off is for the app window only, never over HTTP.
fn without_app_only_fields(mut patch: ConfigPatch) -> ConfigPatch {
    patch.telegram_enabled = None;
    patch
}

async fn get_dirs(
    State(st): State<ServerState>,
    Query(q): Query<DirQuery>,
) -> impl IntoResponse {
    let path = q.path.unwrap_or_default();
    match list_remote_dirs(&st.bin_dir, &path).await {
        Ok(dirs) => (StatusCode::OK, Json(json!({ "path": path, "dirs": dirs }))),
        Err(err) => (StatusCode::BAD_REQUEST, Json(json!({ "error": err }))),
    }
}

async fn post_mkdir(
    State(st): State<ServerState>,
    Json(body): Json<MkdirBody>,
) -> impl IntoResponse {
    match create_remote_dir(&st.bin_dir, &body.path).await {
        Ok(()) => (StatusCode::OK, Json(json!({ "ok": true, "path": body.path }))),
        Err(err) => (StatusCode::BAD_REQUEST, Json(json!({ "error": err }))),
    }
}

async fn list_jobs(State(st): State<ServerState>) -> impl IntoResponse {
    Json(json!({ "jobs": st.jobs.list().await }))
}

pub(crate) async fn enqueue_save_request(
    jobs: &Arc<JobManager>,
    mut body: EnqueueRequest,
) -> Result<crate::jobs::Job, String> {
    if !is_valid_youtube_url(&body.url) {
        return Err("Valid YouTube URL is required".to_string());
    }
    if body.video_id.is_none() {
        body.video_id = crate::jobs::extract_youtube_video_id(&body.url);
    }
    Ok(jobs.enqueue(body).await)
}

async fn post_save(
    State(st): State<ServerState>,
    Json(body): Json<EnqueueRequest>,
) -> impl IntoResponse {
    match enqueue_save_request(&st.jobs, body).await {
        Ok(job) => (StatusCode::ACCEPTED, Json(json!({ "job": job }))),
        Err(err) => (StatusCode::BAD_REQUEST, Json(json!({ "error": err }))),
    }
}

async fn get_job(State(st): State<ServerState>, Path(id): Path<String>) -> impl IntoResponse {
    match st.jobs.get(&id).await {
        Some(job) => (StatusCode::OK, Json(json!({ "job": job }))),
        None => (StatusCode::NOT_FOUND, Json(json!({ "error": "Job not found" }))),
    }
}

async fn cancel_job(State(st): State<ServerState>, Path(id): Path<String>) -> impl IntoResponse {
    match st.jobs.cancel(&id).await {
        Some(job) => (StatusCode::OK, Json(json!({ "job": job }))),
        None => (StatusCode::NOT_FOUND, Json(json!({ "error": "Job not found" }))),
    }
}

#[derive(Deserialize, Default)]
#[serde(rename_all = "camelCase")]
struct RetryBody {
    #[serde(default)]
    track: Option<String>,
    #[serde(default)]
    subtitle_mode: Option<crate::config::SubtitleEmbedMode>,
}

async fn retry_job(
    State(st): State<ServerState>,
    Path(id): Path<String>,
    body: Option<Json<RetryBody>>,
) -> impl IntoResponse {
    let body = body.map(|Json(b)| b).unwrap_or_default();
    match st.jobs.retry_with_mode(&id, body.track.as_deref(), body.subtitle_mode).await {
        Ok(Some(job)) => (StatusCode::OK, Json(json!({ "job": job }))),
        Ok(None) => (StatusCode::NOT_FOUND, Json(json!({ "error": "Job not found" }))),
        Err(e) => (StatusCode::BAD_REQUEST, Json(json!({ "error": e }))),
    }
}

async fn delete_job(State(st): State<ServerState>, Path(id): Path<String>) -> impl IntoResponse {
    if st.jobs.remove(&id).await {
        (StatusCode::OK, Json(json!({ "ok": true })))
    } else {
        (StatusCode::NOT_FOUND, Json(json!({ "error": "Job not found" })))
    }
}

async fn show_app(State(st): State<ServerState>) -> impl IntoResponse {
    crate::show_main_window(&st.app_handle);
    Json(json!({ "ok": true }))
}

async fn post_translate(
    State(st): State<ServerState>,
    Json(body): Json<TranslateBody>,
) -> impl IntoResponse {
    if !is_valid_youtube_url(&body.url) {
        return (
            StatusCode::BAD_REQUEST,
            Json(json!({ "error": "Valid YouTube URL is required" })),
        );
    }
    let cfg = load_config(&st.data_dir);
    if let Some(bundle) = load_cached_subtitles(&st.data_dir, &body.video_id, &cfg.target_lang) {
        if !bundle.partial {
            if body.allow_auto_skip && bundle.source == "hardsub-ocr-target" {
                return (
                    StatusCode::OK,
                    Json(json!({
                        "skippedSameLang": true,
                        "reason": "Video đã có sẵn phụ đề ngôn ngữ đích trên hình — không cần dịch AI"
                    })),
                );
            }
            return (StatusCode::OK, Json(json!({ "cached": true, "bundle": bundle })));
        }
    }
    let title = body.title.unwrap_or_else(|| body.video_id.clone());
    let job = st
        .jobs
        .enqueue_translate_with_options(body.url, body.video_id, title, body.allow_auto_skip)
        .await;
    (StatusCode::ACCEPTED, Json(json!({ "cached": false, "job": job })))
}

#[derive(Clone)]
struct SubtitleState {
    data_dir: PathBuf,
    jobs: Arc<JobManager>,
    #[cfg(test)]
    on_enqueue: Option<Arc<dyn Fn(&str) + Send + Sync>>,
}

impl axum::extract::FromRef<ServerState> for SubtitleState {
    fn from_ref(state: &ServerState) -> Self {
        Self { data_dir: state.data_dir.clone(), jobs: state.jobs.clone(), #[cfg(test)] on_enqueue: None }
    }
}

#[derive(Deserialize, Default)]
struct SubtitleQuery { since: Option<u64> }

fn subtitle_response(bundle: &crate::translate::SubtitleBundle, since: Option<u64>) -> serde_json::Value {
    if since == Some(bundle.rev) { return json!({"unchanged":true, "version":bundle.rev}); }
    let mut value = json!(bundle);
    value["version"] = json!(bundle.rev);
    value["complete"] = json!(bundle.is_complete());
    value
}

async fn get_subtitles(
    State(st): State<SubtitleState>,
    Path(video_id): Path<String>,
    Query(query): Query<SubtitleQuery>,
) -> impl IntoResponse {
    let cfg = load_config(&st.data_dir);
    match load_cached_subtitles(&st.data_dir, &video_id, &cfg.target_lang) {
        Some(bundle) => (StatusCode::OK, Json(subtitle_response(&bundle, query.since))),
        None => (StatusCode::NOT_FOUND, Json(json!({ "error": "No cached subtitles" }))),
    }
}

async fn get_subtitle_status(State(st): State<SubtitleState>, Path(video_id): Path<String>) -> impl IntoResponse {
    let cfg = load_config(&st.data_dir);
    let running = st.jobs.translation_running(&video_id).await;
    match load_cached_subtitles(&st.data_dir, &video_id, &cfg.target_lang) {
        Some(bundle) => (StatusCode::OK, Json(json!({"version": bundle.rev, "coverage": &bundle.coverage, "coverage_pct": crate::translate::coverage_pct(&bundle), "complete": bundle.is_complete(), "job_running": running, "failed_count": bundle.cues.iter().filter(|cue| cue.state == crate::translate::CueState::Failed && !cue.user_edited).count()}))),
        None => (StatusCode::NOT_FOUND, Json(json!({"error":"No cached subtitles", "job_running":running}))),
    }
}

#[derive(Deserialize)]
struct SubtitleRetryBody { video_id: String }

async fn post_subtitle_retry(State(st): State<SubtitleState>, headers: HeaderMap, Json(body): Json<SubtitleRetryBody>) -> impl IntoResponse {
    let origins: Vec<_> = headers.get_all(header::ORIGIN).iter().collect();
    if origins.len() != 1 || !origins[0].to_str().is_ok_and(is_trusted_origin) {
        return (StatusCode::FORBIDDEN, Json(json!({"error":"origin not allowed"})));
    }
    if body.video_id.is_empty() || !body.video_id.chars().all(|c| c.is_ascii_alphanumeric() || c == '_' || c == '-') {
        return (StatusCode::BAD_REQUEST, Json(json!({"error":"invalid video id"})));
    }
    let cfg = load_config(&st.data_dir);
    match crate::translate::retry_failed_cues(&st.data_dir, &body.video_id, &cfg.target_lang) {
        Ok(applied) => {
            if !applied {
                let pending = load_cached_subtitles(&st.data_dir, &body.video_id, &cfg.target_lang)
                    .is_some_and(|bundle| !bundle.is_complete() && bundle.cues.iter().any(|cue| !cue.user_edited && cue.state == crate::translate::CueState::Pending));
                if !pending || st.jobs.translation_running(&body.video_id).await {
                    return (StatusCode::OK, Json(json!({"applied":false,"queued":false})));
                }
            }
            #[cfg(test)]
            if let Some(on_enqueue) = &st.on_enqueue {
                on_enqueue(&body.video_id);
                return (StatusCode::OK, Json(json!({"applied":applied,"queued":true})));
            }
            let jobs = st.jobs.list().await;
            let source = jobs.iter().find(|job| job.video_id.as_deref() == Some(&body.video_id) && crate::media_source::valid_youtube_media_url(&job.url));
            if let Some(job) = source {
                st.jobs.enqueue_translate(job.url.clone(), body.video_id.clone(), job.title.clone()).await;
                (StatusCode::OK, Json(json!({"applied":applied,"queued":true})))
            } else {
                (StatusCode::OK, Json(json!({"applied":applied,"queued":false,"reason":"No source URL found"})))
            }
        },
        Err(_) => (StatusCode::INTERNAL_SERVER_ERROR, Json(json!({"error":"retry failed"}))),
    }
}

#[derive(Deserialize)]
struct FocusBody { video_id: String, position_sec: f64 }

async fn post_subtitle_focus(State(st): State<SubtitleState>, Path(video_id): Path<String>, headers: HeaderMap, Json(body): Json<FocusBody>) -> impl IntoResponse {
    let origin_ok = headers.get_all(header::ORIGIN).iter().collect::<Vec<_>>();
    if origin_ok.len() != 1 || !origin_ok[0].to_str().is_ok_and(is_trusted_origin) {
        return (StatusCode::FORBIDDEN, Json(json!({"error":"origin not allowed"})));
    }
    if video_id != body.video_id || !body.position_sec.is_finite() || body.position_sec < 0.0 {
        return (StatusCode::BAD_REQUEST, Json(json!({"error":"invalid focus"})));
    }
    match st.jobs.focus_translation(&video_id, body.position_sec).await {
        Ok(applied) => (StatusCode::OK, Json(json!({"applied":applied}))),
        Err(()) => (StatusCode::TOO_MANY_REQUESTS, Json(json!({"error":"rate limited"}))),
    }
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct CastUpdateBody {
    cast: Option<std::collections::BTreeMap<String, String>>,
    speaker_overrides: Option<std::collections::BTreeMap<String, String>>,
}

async fn post_subtitles_cast(
    State(st): State<ServerState>,
    Path(video_id): Path<String>,
    Json(body): Json<CastUpdateBody>,
) -> impl IntoResponse {
    let cfg = load_config(&st.data_dir);
    match crate::translate::update_cached_subtitle_cast(
        &st.data_dir,
        &video_id,
        &cfg.target_lang,
        body.cast,
        body.speaker_overrides,
    ) {
        Ok(bundle) => (StatusCode::OK, Json(json!(bundle))),
        Err(err) => (StatusCode::NOT_FOUND, Json(json!({ "error": err }))),
    }
}

async fn get_saved_ids(State(st): State<ServerState>) -> impl IntoResponse {
    Json(st.jobs.get_saved_ids().await)
}

async fn delete_saved_video(
    State(st): State<ServerState>,
    Path(video_id): Path<String>,
) -> impl IntoResponse {
    match st.jobs.remove_saved_video(&video_id).await {
        Ok(()) => (StatusCode::OK, Json(json!({ "ok": true }))),
        Err(err) => (StatusCode::BAD_REQUEST, Json(json!({ "error": err }))),
    }
}

async fn post_sync(State(st): State<ServerState>) -> impl IntoResponse {
    match st.jobs.sync_from_cloud(|_, _| {}).await {
        Ok(cache) => (StatusCode::OK, Json(json!(cache))),
        Err(err) => (StatusCode::BAD_REQUEST, Json(json!({ "error": err }))),
    }
}

fn split_remote_and_rel(remote_path: &str) -> Option<(&str, &str)> {
    let idx = remote_path.find(':')?;
    let root = &remote_path[..=idx];
    let rel = remote_path[idx + 1..].trim_start_matches('/');
    Some((root, rel))
}

async fn resolve_local_video_path(st: &ServerState, video_id: &str) -> Option<PathBuf> {
    let meta = st.library_meta.snapshot().await;
    if let Some(entry) = meta.videos.get(video_id) {
        if let Some(ref lp) = entry.local_source_path {
            let p = PathBuf::from(lp);
            if std::fs::symlink_metadata(&p).is_ok_and(|m| m.is_file()) {
                return Some(p);
            }
        }
    }
    if let Some(file_info) = st.jobs.get_saved_file(video_id).await {
        let cfg = load_config(&st.data_dir);
        let dir = crate::download::resolve_dest_dir(None, &cfg.download_dir);
        if let Some(name) = crate::download::local_file_name(&file_info.remote_path) {
            let candidate = dir.join(name);
            if std::fs::symlink_metadata(&candidate).is_ok_and(|m| m.is_file()) {
                return Some(candidate);
            }
        }
    }
    None
}

fn content_type_for_video(path: &std::path::Path) -> &'static str {
    match path
        .extension()
        .and_then(|e| e.to_str())
        .map(|s| s.to_ascii_lowercase())
        .as_deref()
    {
        Some("webm") => "video/webm",
        Some("mkv") => "video/x-matroska",
        Some("mov") => "video/quicktime",
        _ => "video/mp4",
    }
}

fn parse_byte_range(range_hdr: &str, total_len: u64) -> Option<(u64, u64)> {
    let spec = range_hdr.trim().strip_prefix("bytes=")?;
    let (start_s, end_s) = spec.split_once('-')?;
    if total_len == 0 {
        return None;
    }
    if start_s.is_empty() {
        let suffix: u64 = end_s.parse().ok()?;
        if suffix == 0 {
            return None;
        }
        let start = total_len.saturating_sub(suffix);
        return Some((start, total_len - 1));
    }
    let start: u64 = start_s.parse().ok()?;
    if start >= total_len {
        return None;
    }
    let end = if end_s.is_empty() {
        total_len - 1
    } else {
        end_s.parse::<u64>().ok()?.min(total_len - 1)
    };
    if end < start {
        return None;
    }
    Some((start, end))
}

async fn serve_local_file_range(path: &std::path::Path, headers: &HeaderMap) -> Response {
    let mut file = match tokio::fs::File::open(path).await {
        Ok(f) => f,
        Err(e) => return (StatusCode::NOT_FOUND, format!("Local file unavailable: {e}")).into_response(),
    };
    let meta = match file.metadata().await {
        Ok(m) => m,
        Err(e) => return (StatusCode::INTERNAL_SERVER_ERROR, e.to_string()).into_response(),
    };
    let total_len = meta.len();
    let mime = content_type_for_video(path);

    let (status, start, end) = if let Some(range_val) = headers.get(header::RANGE).and_then(|v| v.to_str().ok()) {
        match parse_byte_range(range_val, total_len) {
            Some((s, e)) => (StatusCode::PARTIAL_CONTENT, s, e),
            None => {
                return Response::builder()
                    .status(StatusCode::RANGE_NOT_SATISFIABLE)
                    .header(header::CONTENT_RANGE, format!("bytes */{total_len}"))
                    .body(Body::empty())
                    .unwrap();
            }
        }
    } else {
        (StatusCode::OK, 0, total_len.saturating_sub(1))
    };

    if total_len > 0 && file.seek(std::io::SeekFrom::Start(start)).await.is_err() {
        return StatusCode::INTERNAL_SERVER_ERROR.into_response();
    }
    let len = if total_len == 0 { 0 } else { end - start + 1 };

    let stream = futures_util::stream::unfold((file, len), |(mut f, rem)| async move {
        if rem == 0 {
            return None;
        }
        let chunk_sz = (rem as usize).min(64 * 1024);
        let mut buf = vec![0u8; chunk_sz];
        match f.read(&mut buf).await {
            Ok(0) => None,
            Ok(n) => {
                buf.truncate(n);
                Some((Ok::<_, std::io::Error>(axum::body::Bytes::from(buf)), (f, rem - n as u64)))
            }
            Err(e) => Some((Err(e), (f, 0))),
        }
    });

    let mut builder = Response::builder()
        .status(status)
        .header(header::CONTENT_TYPE, mime)
        .header(header::ACCEPT_RANGES, "bytes")
        .header(header::CONTENT_LENGTH, len.to_string())
        .header("X-Ytcs-Stream-Source", "local");
    if status == StatusCode::PARTIAL_CONTENT {
        builder = builder.header(header::CONTENT_RANGE, format!("bytes {start}-{end}/{total_len}"));
    }

    builder
        .body(Body::from_stream(stream))
        .unwrap_or_else(|_| StatusCode::INTERNAL_SERVER_ERROR.into_response())
}

/// Only loopback may reach the Telegram stream, whatever `config.json` says.
/// The `Host` check is what stops DNS rebinding: a name that resolves to
/// 127.0.0.1 still arrives with that name in the header.
fn is_loopback_host(host: &str) -> bool {
    let name = match host.rsplit_once(':') {
        // Strip the port, but only when what is left is a bare name or a
        // bracketed IPv6 address — never from the middle of `::1`.
        Some((h, port))
            if !port.is_empty()
                && port.chars().all(|c| c.is_ascii_digit())
                && (h.ends_with(']') || !h.contains(':')) =>
        {
            h
        }
        _ => host,
    };
    matches!(name, "127.0.0.1" | "localhost" | "[::1]" | "::1")
}

/// Plays one Telegram video, straight from Telegram, nothing on disk.
/// The group id and message id never travel over HTTP — only this token does.
async fn stream_telegram(State(st): State<ServerState>, Path(token): Path<String>, headers: HeaderMap) -> Response {
    let cfg = load_config(&st.data_dir);
    telegram_stream_response(&st.telegram, cfg.telegram_enabled, &cfg.host, &token, &headers).await
}

async fn telegram_stream_response(
    registry: &crate::telegram::StreamRegistry,
    enabled: bool,
    bind_host: &str,
    token: &str,
    headers: &HeaderMap,
) -> Response {
    let host_ok = headers.get(header::HOST).and_then(|v| v.to_str().ok()).is_some_and(is_loopback_host);
    if !host_ok || !is_loopback_host(bind_host) {
        return (StatusCode::FORBIDDEN, "loopback only").into_response();
    }
    let found = match enabled {
        true => registry.take_if(token).await,
        false => None,
    };
    let Some((file, mime)) = found else {
        return (StatusCode::NOT_FOUND, "stream not found").into_response();
    };

    let total_len = file.total_len();
    if total_len == 0 {
        return (StatusCode::NOT_FOUND, "telegram_empty_file").into_response();
    }
    let (status, start, end) = match headers.get(header::RANGE).and_then(|v| v.to_str().ok()) {
        Some(range_val) => match parse_byte_range(range_val, total_len) {
            Some((s, e)) => (StatusCode::PARTIAL_CONTENT, s, e),
            None => {
                return Response::builder()
                    .status(StatusCode::RANGE_NOT_SATISFIABLE)
                    .header(header::CONTENT_RANGE, format!("bytes */{total_len}"))
                    .header(header::CACHE_CONTROL, "no-store")
                    .body(Body::empty())
                    .unwrap();
            }
        },
        None => (StatusCode::OK, 0, total_len - 1),
    };

    // One chunk per step: dropping the connection (a seek, or closing the
    // player) stops the stream after at most one chunk of wasted download.
    let stream = futures_util::stream::unfold(Some((file, start)), move |state| async move {
        let (file, pos) = state?;
        if pos > end {
            return None;
        }
        let stop = end.min(pos + crate::telegram::CHUNK_SIZE - 1 - (pos % crate::telegram::CHUNK_SIZE));
        match file.read_range(pos, stop).await {
            Ok(bytes) if bytes.is_empty() => None,
            Ok(bytes) => {
                let next = pos + bytes.len() as u64;
                Some((Ok(axum::body::Bytes::from(bytes)), Some((file, next))))
            }
            Err(e) => Some((Err(std::io::Error::other(e.code())), None)),
        }
    });

    let mut builder = Response::builder()
        .status(status)
        .header(header::CONTENT_TYPE, mime)
        .header(header::ACCEPT_RANGES, "bytes")
        .header(header::CACHE_CONTROL, "no-store")
        .header(header::CONTENT_LENGTH, (end + 1 - start).to_string())
        .header("X-Ytcs-Stream-Source", "telegram");
    if status == StatusCode::PARTIAL_CONTENT {
        builder = builder.header(header::CONTENT_RANGE, format!("bytes {start}-{end}/{total_len}"));
    }
    builder
        .body(Body::from_stream(stream))
        .unwrap_or_else(|_| StatusCode::INTERNAL_SERVER_ERROR.into_response())
}

#[derive(Deserialize)]
struct StreamWarmup {
    video_id: String,
}

async fn warmup_stream(State(st): State<ServerState>, Json(body): Json<StreamWarmup>) -> StatusCode {
    tokio::spawn(async move {
        if let Some(file) = st.jobs.get_saved_file(&body.video_id).await {
            if let Some((root, _)) = split_remote_and_rel(&file.remote_path) {
                if let Err(err) = st.rclone_serve.ensure_running(&st.bin_dir, root).await {
                    eprintln!("rclone stream warmup failed: {err}");
                }
            }
        }
    });
    StatusCode::ACCEPTED
}

async fn stream_video(
    State(st): State<ServerState>,
    Path(video_id): Path<String>,
    Query(query): Query<std::collections::HashMap<String, String>>,
    headers: HeaderMap,
) -> Response {
    if query.get("source").map(String::as_str) != Some("cloud") {
        if let Some(local_path) = resolve_local_video_path(&st, &video_id).await {
            return serve_local_file_range(&local_path, &headers).await;
        }
    }

    let Some(file_info) = st.jobs.get_saved_file(&video_id).await else {
        return (StatusCode::NOT_FOUND, "Saved video not found in cloud cache").into_response();
    };

    let Some((remote_root, rel_path)) = split_remote_and_rel(&file_info.remote_path) else {
        return (StatusCode::BAD_REQUEST, "Invalid remote path").into_response();
    };

    let port = match st.rclone_serve.ensure_running(&st.bin_dir, remote_root).await {
        Ok(p) => p,
        Err(err) => return (StatusCode::BAD_GATEWAY, err).into_response(),
    };

    let mut target_url = match Url::parse(&format!("http://127.0.0.1:{port}/")) {
        Ok(u) => u,
        Err(err) => return (StatusCode::INTERNAL_SERVER_ERROR, err.to_string()).into_response(),
    };
    if let Ok(mut segs) = target_url.path_segments_mut() {
        for seg in rel_path.split('/').filter(|s| !s.is_empty()) {
            segs.push(seg);
        }
    }

    let mut req = st.rclone_serve.client().get(target_url);
    if let Some(range_val) = headers.get(header::RANGE) {
        req = req.header(header::RANGE, range_val);
    }

    let upstream = match req.send().await {
        Ok(r) => r,
        Err(err) => return (StatusCode::BAD_GATEWAY, format!("Stream upstream error: {err}")).into_response(),
    };

    let status = StatusCode::from_u16(upstream.status().as_u16()).unwrap_or(StatusCode::OK);
    let mut builder = Response::builder()
        .status(status)
        .header("X-Ytcs-Stream-Source", "cloud");
    for hdr in [
        header::CONTENT_TYPE,
        header::CONTENT_LENGTH,
        header::CONTENT_RANGE,
        header::ACCEPT_RANGES,
    ] {
        if let Some(val) = upstream.headers().get(&hdr) {
            builder = builder.header(hdr, val);
        }
    }
    if upstream.headers().get(header::CONTENT_TYPE).is_none() {
        builder = builder.header(header::CONTENT_TYPE, "video/mp4");
    }

    builder
        .body(Body::from_stream(upstream.bytes_stream()))
        .unwrap_or_else(|_| StatusCode::INTERNAL_SERVER_ERROR.into_response())
}

async fn get_thumb(
    State(st): State<ServerState>,
    Path(video_id): Path<String>,
) -> Response {
    let local_path = resolve_local_video_path(&st, &video_id).await;
    let cfg = load_config(&st.data_dir);
    let actual_port = st.server_port.load(Ordering::Relaxed);
    let port = if actual_port > 0 { actual_port } else { cfg.port };
    let loopback_stream = format!("http://{}:{}/stream/{}", cfg.host, port, video_id);
    let stream_opt = if local_path.is_none() && st.jobs.get_saved_file(&video_id).await.is_some() {
        Some(loopback_stream.as_str())
    } else {
        None
    };

    match crate::media_probe::ensure_video_thumbnail(
        &st.data_dir,
        &st.bin_dir,
        &video_id,
        local_path.as_deref(),
        stream_opt,
    )
    .await
    {
        Ok(path) => match tokio::fs::read(&path).await {
            Ok(bytes) => Response::builder()
                .status(StatusCode::OK)
                .header(header::CONTENT_TYPE, "image/jpeg")
                .header(header::CACHE_CONTROL, "public, max-age=604800")
                .body(Body::from(bytes))
                .unwrap(),
            Err(_) => StatusCode::NOT_FOUND.into_response(),
        },
        Err(_) => StatusCode::NOT_FOUND.into_response(),
    }
}

async fn get_stream_info(
    State(st): State<ServerState>,
    Path(video_id): Path<String>,
) -> impl IntoResponse {
    let local_path = resolve_local_video_path(&st, &video_id).await;
    let meta = st.library_meta.snapshot().await;
    let duration_sec = meta
        .videos
        .get(&video_id)
        .and_then(|v| v.duration_sec)
        .or_else(|| meta.playback.get(&video_id).map(|p| p.duration_sec));
    let source = if local_path.is_some() {
        "local"
    } else if st.jobs.get_saved_file(&video_id).await.is_some() {
        "cloud"
    } else {
        "missing"
    };
    Json(json!({
        "source": source,
        "localPath": local_path.map(|p| p.to_string_lossy().into_owned()),
        "durationSec": duration_sec,
    }))
}

#[derive(Deserialize)]
struct TtsQuery {
    text: String,
    voice: Option<String>,
    rate: Option<String>,
}

fn resolve_vieneu_voice<'a>(cfg: &'a crate::config::AppConfig, raw_vid: &'a str) -> (&'a str, &'a str) {
    let req_vid = if raw_vid.trim().is_empty() || raw_vid == "default" {
        cfg.vieneu_voice.as_str()
    } else {
        raw_vid.trim()
    };
    if let Some(cid) = req_vid.strip_prefix("custom:") {
        if let Some(found) = cfg.custom_voices.iter().find(|v| v.id == cid) {
            return ("custom", found.ref_audio.as_str());
        }
    }
    (req_vid, cfg.vieneu_ref_audio.as_str())
}

async fn get_tts(
    State(st): State<ServerState>,
    Query(q): Query<TtsQuery>,
) -> Response {
    let voice_req = q.voice.as_deref().unwrap_or("");
    let cfg = load_config(&st.data_dir);
    let res = if let Some(raw_vid) = voice_req.strip_prefix("vieneu:") {
        let (vid, ref_audio) = resolve_vieneu_voice(&cfg, raw_vid);
        match crate::vieneu::synthesize_vieneu_tts(
            &st.data_dir,
            &st.bin_dir,
            &cfg.vieneu_model,
            &q.text,
            vid,
            ref_audio,
        )
        .await
        {
            Ok(bytes) => Ok(bytes),
            Err(_) => {
                crate::tts::synthesize_edge_tts_with_fallback(
                    &st.data_dir,
                    &st.bin_dir,
                    &q.text,
                    Some("vi-VN-HoaiMyNeural"),
                    q.rate.as_deref(),
                )
                .await
            }
        }
    } else {
        match crate::tts::synthesize_edge_tts_with_fallback(
            &st.data_dir,
            &st.bin_dir,
            &q.text,
            q.voice.as_deref(),
            q.rate.as_deref(),
        )
        .await
        {
            Ok(bytes) => Ok(bytes),
            Err(err) => Err(err),
        }
    };

    match res {
        Ok(bytes) => Response::builder()
            .status(StatusCode::OK)
            .header(header::CONTENT_TYPE, "audio/mpeg")
            .header(header::CACHE_CONTROL, "public, max-age=86400")
            .body(Body::from(bytes))
            .unwrap(),
        Err(err) => (StatusCode::BAD_GATEWAY, Json(json!({ "error": err }))).into_response(),
    }
}

#[derive(Deserialize)]
struct TtsPrepareBody {
    texts: Vec<String>,
    voice: Option<String>,
    rate: Option<String>,
}

async fn post_tts_prepare(
    State(st): State<ServerState>,
    Json(body): Json<TtsPrepareBody>,
) -> impl IntoResponse {
    let total = body.texts.len();
    let voice_req = body.voice.as_deref().unwrap_or("");
    let ready = if let Some(raw_vid) = voice_req.strip_prefix("vieneu:") {
        let cfg = load_config(&st.data_dir);
        let (vid, ref_audio) = resolve_vieneu_voice(&cfg, raw_vid);
        let mut count = 0usize;
        for text in body.texts {
            if crate::vieneu::synthesize_vieneu_tts(
                &st.data_dir,
                &st.bin_dir,
                &cfg.vieneu_model,
                &text,
                vid,
                ref_audio,
            )
            .await
            .is_ok()
            {
                count += 1;
            }
        }
        count
    } else {
        crate::tts::prepare_edge_tts_batch(
            &st.data_dir,
            body.texts,
            body.voice,
            body.rate,
        )
        .await
    };
    Json(json!({ "ready": ready, "total": total }))
}

async fn get_vieneu_status(State(st): State<ServerState>) -> impl IntoResponse {
    let status = crate::vieneu::check_vieneu_status(&st.data_dir);
    let cfg = load_config(&st.data_dir);
    Json(json!({
        "runtimeInstalled": status.runtime_installed,
        "downloadedModels": status.downloaded_models,
        "sidecarRunning": status.sidecar_running,
        "activeModel": cfg.vieneu_model,
        "defaultVoice": cfg.vieneu_voice,
        "customVoices": cfg.custom_voices,
    }))
}

pub async fn start_server(state: ServerState) {
    let cfg = load_config(&state.data_dir);
    let data_dir_for_cleanup = state.data_dir.clone();
    let temp_dir_for_cleanup = PathBuf::from(&cfg.temp_dir);
    tokio::spawn(async move {
        // Prune stale temp_dir leftovers (>24h) on boot and keep tts_cache <= 100 MB hourly
        let tmp = temp_dir_for_cleanup.clone();
        let _ = tokio::task::spawn_blocking(move || {
            if let Ok(entries) = std::fs::read_dir(&tmp) {
                let cutoff = std::time::Duration::from_secs(24 * 3600);
                let now = std::time::SystemTime::now();
                for entry in entries.flatten() {
                    if let Ok(meta) = entry.metadata() {
                        if let Ok(m) = meta.modified() {
                            if now.duration_since(m).unwrap_or_default() > cutoff {
                                let p = entry.path();
                                if p.is_dir() {
                                    let _ = std::fs::remove_dir_all(p);
                                } else {
                                    let _ = std::fs::remove_file(p);
                                }
                            }
                        }
                    }
                }
            }
        })
        .await;
        loop {
            let dir = data_dir_for_cleanup.clone();
            let _ = tokio::task::spawn_blocking(move || {
                crate::tts::cleanup_tts_cache(&dir, 100 * 1024 * 1024, 3 * 24 * 3600);
            })
            .await;
            tokio::time::sleep(std::time::Duration::from_secs(3600)).await;
        }
    });
    let addr = format!("{}:{}", cfg.host, cfg.port);

    let app = Router::new()
        .route("/health", get(health))
        .route("/config", get(get_config).post(post_config))
        .route("/remotes/dirs", get(get_dirs))
        .route("/remotes/mkdir", post(post_mkdir))
        .route("/jobs", get(list_jobs))
        .route("/save", post(post_save))
        .route("/jobs/{id}", get(get_job).delete(delete_job))
        .route("/jobs/{id}/cancel", post(cancel_job))
        .route("/jobs/{id}/retry", post(retry_job))
        .route("/saved-ids", get(get_saved_ids))
        .route("/saved/{video_id}", axum::routing::delete(delete_saved_video))
        .route("/sync", post(post_sync))
        .route("/translate", post(post_translate))
        .route("/subtitles/{video_id}", get(get_subtitles))
        .route("/subtitles/{video_id}/status", get(get_subtitle_status))
        .route("/subtitles/{video_id}/focus", post(post_subtitle_focus))
        .route("/retry", post(post_subtitle_retry))
        .route("/subtitles/{video_id}/cast", post(post_subtitles_cast))
        .route("/stream/warmup", post(warmup_stream))
        .route("/stream/{video_id}", get(stream_video))
        .route("/stream-info/{video_id}", get(get_stream_info))
        .route("/telegram/stream/{token}", get(stream_telegram))
        .route("/thumb/{video_id}", get(get_thumb))
        .route("/tts", get(get_tts))
        .route("/tts/prepare", post(post_tts_prepare))
        .route("/vieneu/status", get(get_vieneu_status))
        .route("/show", post(show_app))
        .layer(axum::middleware::from_fn(reject_foreign_origin))
        .layer(cors_layer())
        .with_state(state.clone());

    let listener = match tokio::net::TcpListener::bind(&addr).await {
        Ok(l) => l,
        Err(_) => {
            let fallback_addr = format!("{}:0", cfg.host);
            match tokio::net::TcpListener::bind(&fallback_addr).await {
                Ok(l) => l,
                Err(_) => return,
            }
        }
    };
    if let Ok(local_addr) = listener.local_addr() {
        state.server_port.store(local_addr.port(), Ordering::Relaxed);
    }
    let _ = axum::serve(listener, app).await;
}

#[cfg(test)]
mod origin_tests {
    use super::is_trusted_origin;

    #[test]
    fn subtitle_versions_and_complete_are_reported() {
        let bundle: crate::translate::SubtitleBundle = serde_json::from_value(serde_json::json!({"videoId":"v","targetLang":"vi","source":"fixture","rev":3,"partial":true,"cues":[{"startMs":0,"endMs":1000,"original":"a","translated":"a","state":"failed"}]})).unwrap();
        assert_eq!(super::subtitle_response(&bundle, Some(3)), serde_json::json!({"unchanged":true,"version":3}));
        let response = super::subtitle_response(&bundle, Some(2));
        assert_eq!(response["version"], 3);
        assert_eq!(response["complete"], false);
        assert_eq!(response["cues"][0]["state"], "failed");
    }

    #[test]
    fn allowlist_blocks_web_pages_allows_our_clients() {
        assert!(is_trusted_origin("tauri://localhost"));
        assert!(is_trusted_origin("http://tauri.localhost"));
        assert!(is_trusted_origin("http://localhost:1420"));
        assert!(is_trusted_origin(super::EXTENSION_ORIGIN));
        assert!(!is_trusted_origin("chrome-extension://abcdefghijklmnopabcdefghijklmnop"));
        assert!(!is_trusted_origin("moz-extension://abcdefghijklmnop"));
        assert!(!is_trusted_origin("safari-web-extension://abcdefghijklmnop"));
        assert!(!is_trusted_origin("https://evil.example"));
        assert!(!is_trusted_origin("https://www.youtube.com"));
        assert!(!is_trusted_origin("http://localhost:9999"));
        assert!(!is_trusted_origin("null"));
    }
}

/// E2E (YTCL-50 verify plan §5): hit the real middleware stack over real HTTP with
/// curl — fake keys only, never real credentials.
#[cfg(test)]
mod http_api_tests {
    use super::*;
    use axum::extract::State as AxumState;

    async fn test_get_config(AxumState(d): AxumState<PathBuf>) -> Json<serde_json::Value> {
        Json(json!({ "config": config_json(&d) }))
    }

    fn curl(args: &[&str]) -> String {
        let mut full = vec!["--max-time", "10"];
        full.extend_from_slice(args);
        let out = std::process::Command::new("curl")
            .args(&full)
            .output()
            .expect("curl available");
        assert!(out.status.success(), "curl {full:?} failed: {out:?}");
        String::from_utf8_lossy(&out.stdout).into_owned()
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 4)]
    async fn subtitle_http_status_since_and_focus() {
        let dir = std::env::temp_dir().join(format!("ytcs-subtitle-http-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(dir.join("subtitles")).unwrap();
        let bundle = json!({"videoId":"fixture", "targetLang":"Vietnamese", "source":"youtube-cc", "schemaVersion":2, "rev":7, "partial":true, "cues":[{"id":"a", "startMs":100, "endMs":200, "original":"hello", "translated":"xin chào", "state":"final"}, {"id":"b", "startMs":300, "endMs":400, "original":"bye", "translated":"", "state":"pending"}]});
        std::fs::write(dir.join("subtitles/fixture_Vietnamese.json"), serde_json::to_vec(&bundle).unwrap()).unwrap();
        let jobs = JobManager::new(dir.clone(), dir.clone());
        let app = Router::new()
            .route("/subtitles/{video_id}", get(get_subtitles))
            .route("/subtitles/{video_id}/status", get(get_subtitle_status))
            .route("/subtitles/{video_id}/focus", post(post_subtitle_focus))
        .route("/retry", post(post_subtitle_retry))
            .layer(axum::middleware::from_fn(reject_foreign_origin))
            .with_state(SubtitleState { data_dir: dir.clone(), jobs: jobs.clone(), on_enqueue: None });
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let base = format!("http://127.0.0.1:{}/subtitles/fixture", listener.local_addr().unwrap().port());
        let server = tokio::spawn(async move { let _ = axum::serve(listener, app).await; });
        let parse = |url: &str| -> serde_json::Value { serde_json::from_str(&curl(&["-s", url])).unwrap() };
        let status = parse(&format!("{base}/status"));
        assert_eq!(status["version"], 7);
        assert_eq!(status["coverage"], json!([{"startMs":100,"endMs":200}]));
        assert_eq!(status["complete"], false);
        assert_eq!(status["job_running"], false);
        assert_eq!(status["failed_count"], 0);
        assert_eq!(parse(&format!("{base}?since=7")), json!({"unchanged":true,"version":7}));
        let full = parse(&format!("{base}?since=6"));
        assert_eq!(full["cues"].as_array().unwrap().len(), 2);
        assert_eq!(full["cues"][0]["translated"], "xin chào");
        let focus_url = format!("{base}/focus");
        let body = r#"{"video_id":"fixture","position_sec":42.5}"#;
        let post = |origin: &str| curl(&["-s", "-w", "\\n%{http_code}", "-H", &format!("Origin: {origin}"), "-H", "Content-Type: application/json", "--data", body, &focus_url]);
        assert!(post("https://evil.example").ends_with("\n403"));
        assert_eq!(post("tauri://localhost"), "{\"applied\":false}\n200");
        jobs.test_set_translation_running("fixture").await;
        assert_eq!(post("tauri://localhost"), "{\"applied\":true}\n200");
        assert_eq!(jobs.test_focus_position("fixture").await, Some(42.5));
        assert_eq!(crate::translate::get_playhead("fixture"), Some(42_500));
        crate::translate::clear_playhead("fixture");
        assert!(post("tauri://localhost").ends_with("\n429"));
        assert_eq!(parse(&format!("{base}/status"))["job_running"], true);
        let retry_url = base.replace("/subtitles/fixture", "/retry");
        let retry = |origin: &str| curl(&["-s", "-w", "\\n%{http_code}", "-H", &format!("Origin: {origin}"), "-H", "Content-Type: application/json", "--data", r#"{"video_id":"fixture"}"#, &retry_url]);
        assert!(retry("https://evil.example").ends_with("\n403"));
        assert_eq!(retry("tauri://localhost"), "{\"applied\":false,\"queued\":false}\n200");
        let mut failed = bundle.clone();
        failed["cues"][1]["state"] = json!("failed");
        std::fs::write(dir.join("subtitles/fixture_Vietnamese.json"), serde_json::to_vec(&failed).unwrap()).unwrap();
        assert_eq!(parse(&format!("{base}/status"))["failed_count"], 1);
        assert_eq!(retry("tauri://localhost"), "{\"applied\":true,\"queued\":false,\"reason\":\"No source URL found\"}\n200");
        let retried = parse(&base);
        assert_eq!(retried["cues"][1]["state"], "pending");
        assert_eq!(retried["version"], 8);
        assert_eq!(retry("tauri://localhost"), "{\"applied\":false,\"queued\":false}\n200");
        server.abort();
        let _ = server.await;
        std::fs::remove_dir_all(dir).unwrap();
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 4)]
    async fn retry_http_enqueues_only_failed_cues() {
        use std::sync::atomic::{AtomicUsize, Ordering};
        let dir = std::env::temp_dir().join(format!("retry-test-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(dir.join("subtitles")).unwrap();
        let path = dir.join("subtitles/fixture_Vietnamese.json");
        let mut bundle = json!({"videoId":"fixture","targetLang":"Vietnamese","source":"youtube-cc","schemaVersion":2,"rev":1,"partial":false,"cues":[{"id":"a","startMs":0,"endMs":1000,"original":"hello","translated":"xin chào","state":"final"}]});
        std::fs::write(&path, serde_json::to_vec(&bundle).unwrap()).unwrap();
        let calls = Arc::new(AtomicUsize::new(0));
        let count = calls.clone();
        let app = Router::new().route("/retry", post(post_subtitle_retry)).with_state(SubtitleState {
            data_dir: dir.clone(), jobs: JobManager::new(dir.clone(), dir.clone()),
            on_enqueue: Some(Arc::new(move |id| { assert_eq!(id, "fixture"); count.fetch_add(1, Ordering::SeqCst); })),
        });
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let url = format!("http://127.0.0.1:{}/retry", listener.local_addr().unwrap().port());
        let server = tokio::spawn(async move { let _ = axum::serve(listener, app).await; });
        let retry = |origin: &str| curl(&["-s", "-w", "\\n%{http_code}", "-H", &format!("Origin: {origin}"), "-H", "Content-Type: application/json", "--data", r#"{"video_id":"fixture"}"#, &url]);
        assert_eq!(retry("tauri://localhost"), "{\"applied\":false,\"queued\":false}\n200");
        assert_eq!(calls.load(Ordering::SeqCst), 0);
        bundle["cues"][0]["state"] = json!("failed");
        std::fs::write(&path, serde_json::to_vec(&bundle).unwrap()).unwrap();
        assert!(retry("https://evil.example").ends_with("\n403"));
        assert_eq!(calls.load(Ordering::SeqCst), 0);
        assert_eq!(retry("tauri://localhost"), "{\"applied\":true,\"queued\":true}\n200");
        assert_eq!(calls.load(Ordering::SeqCst), 1);
        let saved: serde_json::Value = serde_json::from_slice(&std::fs::read(&path).unwrap()).unwrap();
        assert_eq!(saved["cues"][0]["state"], "pending");
        assert_eq!(retry("tauri://localhost"), "{\"applied\":false,\"queued\":true}\n200");
        assert_eq!(calls.load(Ordering::SeqCst), 2);
        server.abort();
        let _ = server.await;
        std::fs::remove_dir_all(dir).unwrap();
    }

    // multi_thread: curl blocks this task, the spawned axum server must still run.
    #[tokio::test(flavor = "multi_thread", worker_threads = 4)]
    async fn config_http_never_leaks_keys_and_blocks_foreign_origins() {
        let _g = crate::secrets::WHISPER_TEST_LOCK.lock().unwrap_or_else(|e| e.into_inner());
        std::env::set_var("YTCS_KEYRING_SERVICE", "com.louis.yt-cloud-saver-test");
        let dir = std::env::temp_dir().join(format!("ytcs-http-test-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&dir).unwrap();
        crate::secrets::set(&dir, "ai/gemini", "FAKE-GEMINI-KEY-E2E").unwrap();
        crate::secrets::set(&dir, "whisper/cloud", "FAKE-WHISPER-KEY-E2E").unwrap();

        let app = Router::new()
            .route("/config", get(test_get_config).post(|| async { StatusCode::OK }))
            .layer(axum::middleware::from_fn(reject_foreign_origin))
            .layer(cors_layer())
            .with_state(dir.clone());
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let port = listener.local_addr().unwrap().port();
        tokio::spawn(async move {
            let _ = axum::serve(listener, app).await;
        });
        let url = format!("http://127.0.0.1:{port}/config");

        // curl /config: 200 + hasKey flags, no key material anywhere in the body.
        let body = curl(&["-s", &url]);
        assert!(body.contains("\"hasKey\":true"), "expected hasKey in {body}");
        assert!(body.contains("\"whisperCloudHasKey\":true"), "expected whisper flag in {body}");
        assert!(!body.contains("FAKE-GEMINI-KEY-E2E"), "GEMINI KEY LEAKED: {body}");
        assert!(!body.contains("FAKE-WHISPER-KEY-E2E"), "WHISPER KEY LEAKED: {body}");

        // Foreign webpage origin is rejected outright (CSRF/CORS).
        let code = curl(&["-s", "-o", "/dev/null", "-w", "%{http_code}", "-H", "Origin: https://evil.example", &url]);
        assert_eq!(code.trim(), "403", "foreign origin must be blocked");

        // Only the pinned extension receives CORS access; missing Origin cannot mutate.
        let ext = curl(&["-s", "-D", "-", "-H", &format!("Origin: {EXTENSION_ORIGIN}"), &url]);
        assert!(ext.to_lowercase().contains(&format!("access-control-allow-origin: {EXTENSION_ORIGIN}")));
        for origin in ["chrome-extension://abcdefghijklmnopabcdefghijklmnop", "https://evil.example"] {
            let code = curl(&["-s", "-o", "/dev/null", "-w", "%{http_code}", "-H", &format!("Origin: {origin}"), &url]);
            assert_eq!(code, "403");
        }
        assert_eq!(curl(&["-s", "-o", "/dev/null", "-w", "%{http_code}", "-X", "POST", &url]), "403");
        assert_eq!(curl(&["-s", "-o", "/dev/null", "-w", "%{http_code}", "-X", "POST", "-H", &format!("Origin: {EXTENSION_ORIGIN}"), &url]), "200");

        let _ = crate::secrets::delete(&dir, "ai/gemini");
        let _ = crate::secrets::delete(&dir, "whisper/cloud");
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[tokio::test]
    async fn local_file_range_serves_206_and_local_header() {
        let dir = std::env::temp_dir().join(format!("ytcs_stream_test_{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&dir).unwrap();
        let video = dir.join("sample.mp4");
        std::fs::write(&video, b"0123456789abcdef").unwrap();

        let mut headers = HeaderMap::new();
        headers.insert(header::RANGE, "bytes=2-5".parse().unwrap());
        let resp = serve_local_file_range(&video, &headers).await;
        assert_eq!(resp.status(), StatusCode::PARTIAL_CONTENT);
        assert_eq!(
            resp.headers().get("x-ytcs-stream-source").unwrap().to_str().unwrap(),
            "local"
        );
        assert_eq!(
            resp.headers().get(header::CONTENT_RANGE).unwrap().to_str().unwrap(),
            "bytes 2-5/16"
        );
        let bytes = axum::body::to_bytes(resp.into_body(), 1024).await.unwrap();
        assert_eq!(bytes.as_ref(), b"2345");

        let _ = std::fs::remove_dir_all(&dir);
    }

    #[tokio::test]
    async fn post_save_extracts_video_id_and_dedups_active_job() {
        let dir = std::env::temp_dir().join(format!("ytcs_post_save_dedup_{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&dir).unwrap();
        std::fs::write(dir.join("config.json"), r#"{"maxConcurrent":0}"#).unwrap();
        let jobs = JobManager::new(dir.clone(), dir.join("bin"));

        let body1: EnqueueRequest = serde_json::from_value(json!({
            "url": "https://youtu.be/k9X2mL4pQ1w"
        })).unwrap();
        let j1 = enqueue_save_request(&jobs, body1).await.unwrap();
        assert_eq!(j1.video_id.as_deref(), Some("k9X2mL4pQ1w"));

        let body2: EnqueueRequest = serde_json::from_value(json!({
            "url": "https://www.youtube.com/watch?v=k9X2mL4pQ1w"
        })).unwrap();
        let j2 = enqueue_save_request(&jobs, body2).await.unwrap();
        assert_eq!(j1.id, j2.id);
        assert_eq!(jobs.list().await.len(), 1);

        let _ = std::fs::remove_dir_all(&dir);
    }
}

#[cfg(test)]
mod telegram_route_tests {
    use super::*;
    use crate::telegram::{ChunkSource, ChunkedFile, FloodGate, StreamRegistry, TgError, CHUNK_SIZE};
    use std::future::Future;
    use std::pin::Pin;

    struct Fake(u64);
    impl ChunkSource for Fake {
        fn total_len(&self) -> u64 {
            self.0
        }
        fn fetch_chunk(&self, index: u64) -> Pin<Box<dyn Future<Output = Result<Vec<u8>, TgError>> + Send + '_>> {
            Box::pin(async move {
                let base = index * CHUNK_SIZE;
                let n = CHUNK_SIZE.min(self.0.saturating_sub(base));
                Ok((0..n).map(|i| ((base + i) % 251) as u8).collect())
            })
        }
    }

    fn file_of(len: u64) -> Arc<ChunkedFile> {
        Arc::new(ChunkedFile::new(Arc::new(Fake(len)), Arc::new(FloodGate::default())))
    }

    fn curl(args: &[&str]) -> String {
        let mut full = vec!["--max-time", "10"];
        full.extend_from_slice(args);
        let out = std::process::Command::new("curl").args(&full).output().expect("curl available");
        assert!(out.status.success(), "curl {full:?} failed: {out:?}");
        String::from_utf8_lossy(&out.stdout).into_owned()
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 4)]
    async fn telegram_stream_guards_token_host_and_origin() {
        let registry: Arc<StreamRegistry> = Arc::default();
        let len = CHUNK_SIZE * 2 + 100;
        let stale = registry.publish(file_of(len), "video/mp4").await;
        let token = registry.publish(file_of(len), "video/mp4").await;

        let app = Router::new()
            .route(
                "/telegram/stream/{token}",
                get(|State(reg): State<Arc<StreamRegistry>>, Path(t): Path<String>, h: HeaderMap| async move {
                    telegram_stream_response(&reg, true, "127.0.0.1", &t, &h).await
                }),
            )
            .layer(axum::middleware::from_fn(reject_foreign_origin))
            .with_state(registry.clone());
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let port = listener.local_addr().unwrap().port();
        tokio::spawn(async move { axum::serve(listener, app).await });
        let url = |t: &str| format!("http://127.0.0.1:{port}/telegram/stream/{t}");

        let code = |args: &[&str]| curl(&[&["-s", "-o", "/dev/null", "-w", "%{http_code}"], args].concat());

        // Wrong token and the token of a previously opened video are both 404.
        assert_eq!(code(&[&url("not-a-token")]), "404");
        assert_eq!(code(&[&url(&stale)]), "404");

        // A hostname that is not loopback is refused, which blocks DNS rebinding.
        assert_eq!(code(&["-H", "Host: evil.example", &url(&token)]), "403");

        // The existing Origin guard still applies to this route.
        assert_eq!(code(&["-H", "Origin: https://evil.example", &url(&token)]), "403");

        // Range past the end of the file.
        assert_eq!(code(&["-H", &format!("Range: bytes={}-", len + 10), &url(&token)]), "416");

        // A middle range comes back as 206 with the right bytes and no caching.
        let start = CHUNK_SIZE + 10;
        let head = curl(&["-s", "-D", "-", "-o", "/dev/null", "-H", &format!("Range: bytes={start}-{}", start + 4), &url(&token)]);
        let head = head.to_lowercase();
        assert!(head.contains("206 partial content"), "{head}");
        assert!(head.contains(&format!("content-range: bytes {start}-{}/{len}", start + 4)), "{head}");
        assert!(head.contains("cache-control: no-store"), "{head}");
        assert!(head.contains("x-ytcs-stream-source: telegram"), "{head}");

        let out = std::env::temp_dir().join(format!("ytcs-tg-range-{}", uuid::Uuid::new_v4()));
        curl(&["-s", "-o", out.to_str().unwrap(), "-H", &format!("Range: bytes={start}-{}", start + 4), &url(&token)]);
        let want: Vec<u8> = (start..=start + 4).map(|i| (i % 251) as u8).collect();
        assert_eq!(std::fs::read(&out).unwrap(), want, "bytes served must be the bytes asked for");
        let _ = std::fs::remove_file(&out);

        // Logging out voids the live token too.
        registry.clear().await;
        assert_eq!(code(&[&url(&token)]), "404");
    }

    #[tokio::test]
    async fn off_or_empty_streams_are_refused_cleanly() {
        let registry = StreamRegistry::default();
        let mut headers = HeaderMap::new();
        headers.insert(header::HOST, "127.0.0.1".parse().unwrap());
        let token = registry.publish(file_of(10), "video/mp4").await;
        let off = telegram_stream_response(&registry, false, "127.0.0.1", &token, &headers).await;
        assert_eq!(off.status(), StatusCode::NOT_FOUND);
        let token = registry.publish(file_of(0), "video/mp4").await;
        headers.insert(header::RANGE, "bytes=0-".parse().unwrap());
        let empty = telegram_stream_response(&registry, true, "127.0.0.1", &token, &headers).await;
        assert_eq!(empty.status(), StatusCode::NOT_FOUND);
    }

    #[test]
    fn http_config_cannot_switch_telegram() {
        let patch: ConfigPatch = serde_json::from_str(r#"{"telegramEnabled":true}"#).unwrap();
        assert!(without_app_only_fields(patch).telegram_enabled.is_none());
    }

    #[test]
    fn only_loopback_hosts_pass() {
        for ok in ["127.0.0.1", "127.0.0.1:1420", "localhost", "localhost:3000", "[::1]", "[::1]:80"] {
            assert!(is_loopback_host(ok), "{ok}");
        }
        for bad in ["evil.example", "0.0.0.0", "192.168.1.5:1420", "127.0.0.1.evil.example", ""] {
            assert!(!is_loopback_host(bad), "{bad}");
        }
    }
}
