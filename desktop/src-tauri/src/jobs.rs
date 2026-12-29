use crate::config::{load_config, AppConfig, SubtitleEmbedMode};
use crate::tools::{
    build_env_path, find_binary, scan_remote_videos, scan_subtitle_video_ids, verify_remote_ready,
    ytdlp_command, CloudFileInfo,
};
use crate::translate::{
    classify_track_error, iso639_2_lang_code, languages_match, load_cached_subtitles,
    write_srt_file, SubtitleBundle, TrackError, TranslateEvent, ALREADY_TARGET_LANG_PREFIX,
};
use chrono::{DateTime, TimeDelta, Utc};
use serde::{Deserialize, Serialize};
use std::collections::{HashMap, HashSet};
use std::fs;
use std::future::Future;
use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::sync::Arc;
use tokio::io::{AsyncBufReadExt, BufReader};
use tokio::process::Command;
use tokio::sync::{oneshot, Mutex};
use uuid::Uuid;

const MAX_HISTORY: usize = 100;
const DONE_CLOUD_LIMIT: usize = 3;

fn is_done_cloud(job: &Job) -> bool {
    job.kind == "cloud" && job.status == "done"
}

fn recent_done_cloud_ids(jobs: &[Job], now: DateTime<Utc>) -> HashSet<&str> {
    let mut done: Vec<(DateTime<Utc>, &str)> = jobs
        .iter()
        .filter(|j| is_done_cloud(j))
        .filter_map(|j| {
            let at = DateTime::parse_from_rfc3339(&j.updated_at).ok()?.with_timezone(&Utc);
            (now - at < TimeDelta::hours(24)).then_some((at, j.id.as_str()))
        })
        .collect();
    done.sort_by(|a, b| b.0.cmp(&a.0));
    done.into_iter().take(DONE_CLOUD_LIMIT).map(|(_, id)| id).collect()
}


#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct JobConfigSnapshot {
    target_lang: String,
    ocr_gap_fill_whisper: bool,
    use_whisper_fallback: bool,
    use_speaker_diarization: bool,
    ocr_mode: String,
    whisper_mode: String,
    ocr_suggestions: bool,
    ai_provider: String,
    ai_model: String,
    whisper_model: String,
    rclone_remote: String,
    quality: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    subtitle_mode: Option<SubtitleEmbedMode>,
}

fn safe_remote(remote: &str) -> String {
    match remote.find([',', '{']) {
        Some(i) if remote[i..].contains(':') => format!("{}:", &remote[..i]),
        _ => remote.to_string(),
    }
}

impl Default for JobConfigSnapshot {
    fn default() -> Self { Self::from(&AppConfig::default()) }
}

impl From<&AppConfig> for JobConfigSnapshot {
    fn from(c: &AppConfig) -> Self {
        Self {
            target_lang: c.target_lang.clone(), ocr_gap_fill_whisper: c.ocr_gap_fill_whisper,
            use_whisper_fallback: c.use_whisper_fallback,
            use_speaker_diarization: c.use_speaker_diarization, ocr_mode: c.ocr_mode.clone(),
            whisper_mode: c.whisper_mode.clone(), ocr_suggestions: c.ocr_suggestions,
            ai_provider: c.ai_provider.clone(), ai_model: c.ai_profiles.get(&c.ai_provider).map(|p| p.model.clone()).unwrap_or_else(|| c.ai_model.clone()),
            subtitle_mode: Some(c.subtitle_mode), whisper_model: c.whisper_model.clone(), rclone_remote: safe_remote(&c.rclone_remote), quality: c.quality.clone(),
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TranslationTrack {
    pub id: String,
    pub processed_ms: u64,
    pub total_ms: Option<u64>,
    /// Per-track lifecycle state: "waiting" | "running" | "done" | "error" | "cancelled".
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub state: Option<String>,
    /// Structured error when `state == Some("error")` (code + message).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub error: Option<TrackError>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pending_ms: Option<u64>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(from = "PhaseValue")]
pub struct TranslationPhase {
    pub id: String,
    pub status: String,
}

#[derive(Deserialize)]
#[serde(untagged)]
enum PhaseValue { Legacy(String), Current { id: String, status: String } }

impl From<PhaseValue> for TranslationPhase {
    fn from(value: PhaseValue) -> Self {
        match value {
            PhaseValue::Legacy(id) => Self { id, status: "pending".into() },
            PhaseValue::Current { id, status } => Self { id, status },
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TranslationState {
    #[serde(skip)]
    pub phase: String,
    #[serde(skip)]
    pub step: Option<String>,
    pub phases: Vec<TranslationPhase>,
    pub tracks: Vec<TranslationTrack>,
    pub steps: Vec<String>,
    pub providers: HashMap<String, String>,
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum TranslationSource {
    Ocr,
    Whisper,
    YoutubeCc,
}

type Step = String;
type Providers = HashMap<String, String>;

fn planned_source_from_snapshot(
    s: &JobConfigSnapshot,
    ocr_ready: bool,
    source_override: Option<&str>,
    raw_cache: Option<(&str, bool)>,
) -> TranslationSource {
    if let Some((raw_source, partial)) = raw_cache {
        if !partial {
            if raw_source.starts_with("hardsub-ocr") {
                return TranslationSource::Ocr;
            }
            if raw_source.contains("whisper") {
                return TranslationSource::Whisper;
            }
            if raw_source == "youtube-cc" {
                return TranslationSource::YoutubeCc;
            }
        } else if source_override.is_none() && raw_source == "whisper" {
            return TranslationSource::Whisper;
        }
    }
    if source_override == Some("whisper") {
        return TranslationSource::Whisper;
    }
    if source_override == Some("ocr") {
        return TranslationSource::Ocr;
    }
    if s.ocr_mode != "off" && (s.ocr_mode == "ocr_only" || ocr_ready) {
        TranslationSource::Ocr
    } else {
        TranslationSource::Whisper
    }
}

fn planned_translation_source(data_dir: &Path, video_id: &str, s: &JobConfigSnapshot) -> TranslationSource {
    let ocr_ready = crate::ocr::is_ocr_ready(data_dir);
    let source_override = crate::translate::peek_source_override(data_dir, video_id);
    let raw_cache = crate::translate::peek_raw_cache_source(data_dir, video_id);
    planned_source_from_snapshot(
        s,
        ocr_ready,
        source_override.as_deref(),
        raw_cache.as_ref().map(|(src, partial)| (src.as_str(), *partial)),
    )
}

fn allowlisted_whisper_label(s: &JobConfigSnapshot) -> String {
    let label = |value: &str, allowed: &[&str]| {
        if allowed.contains(&value) { value.to_string() } else { "other".into() }
    };
    if s.whisper_mode == "cloud" {
        "Whisper Cloud".into()
    } else {
        format!("Whisper {}", label(&s.whisper_model, &["tiny", "base", "small", "medium", "large"]))
    }
}

fn safe_model_label(model: &str) -> Option<&str> {
    let m = model.trim();
    if !m.is_empty()
        && m.len() <= 64
        && m.bytes().all(|b| b.is_ascii_alphanumeric() || matches!(b, b'-' | b'.' | b'_' | b':' | b'/'))
    {
        Some(m)
    } else {
        None
    }
}

fn build_steps_and_providers(s: &JobConfigSnapshot, source: TranslationSource) -> (Vec<Step>, Providers) {
    let mut steps = Vec::new();
    let mut providers = HashMap::new();
    // Provider identifiers are allowlisted: arbitrary configuration may contain credentials.
    let label = |value: &str, allowed: &[&str]| if allowed.contains(&value) { value.to_string() } else { "other".into() };
    let base_provider = if s.ai_provider == "gemini" && s.ai_model.starts_with("gemini-2.5") {
        "Gemini 2.5".into()
    } else {
        label(&s.ai_provider, &["gemini", "openai", "ollama", "openrouter", "anthropic"])
    };
    let translate_provider = if base_provider == "other" {
        base_provider
    } else if let Some(model) = safe_model_label(&s.ai_model) {
        format!("{base_provider} ({model})")
    } else {
        base_provider
    };
    providers.insert("translate".into(), translate_provider);

    match source {
        TranslationSource::Whisper => {
            steps.push("download_audio".into());
            if s.use_speaker_diarization { steps.push("diarization".into()); }
            steps.push("whisper".into());
            steps.push("translate".into());
            steps.push("write_sub".into());
            providers.insert("whisper".into(), allowlisted_whisper_label(s));
        }
        TranslationSource::Ocr => {
            steps.push("download_video".into());
            let need_audio = s.use_speaker_diarization || (s.ocr_gap_fill_whisper && s.use_whisper_fallback);
            if need_audio { steps.push("download_audio".into()); }
            if s.use_speaker_diarization { steps.push("diarization".into()); }
            steps.push("ocr".into());
            if s.ocr_gap_fill_whisper && s.use_whisper_fallback {
                steps.push("gap_fill_whisper".into());
                providers.insert("whisper".into(), allowlisted_whisper_label(s));
            }
            if s.ocr_suggestions { steps.push("ocr_suggestions".into()); }
            steps.push("translate".into());
            steps.push("write_sub".into());
            providers.insert("ocr".into(), if cfg!(target_os = "macos") { "Apple Vision".into() } else { "PP-OCRv4".into() });
        }
        TranslationSource::YoutubeCc => {
            steps.push("translate".into());
            steps.push("write_sub".into());
        }
    }
    (steps, providers)
}

fn default_translation_phases() -> Vec<TranslationPhase> {
    ["prepare", "process", "complete"].into_iter().enumerate().map(|(i, id)| TranslationPhase {
        id: id.into(), status: if i == 0 { "active" } else { "pending" }.into(),
    }).collect()
}

fn macro_phase_index(phase: &str, step: &str, track: Option<&str>) -> usize {
    match phase {
        "complete" => 2,
        "process" | "translate" => 1,
        "prepare" => 0,
        _ => {
            if track.is_some() || matches!(step, "ocr" | "ocr_complete" | "whisper" | "transcription_complete" | "ocr_suggestions" | "translate" | "translation_complete") {
                1
            } else {
                0
            }
        }
    }
}

impl TranslationState {
    fn from_source(s: &JobConfigSnapshot, source: TranslationSource) -> Self {
        let (steps, providers) = build_steps_and_providers(s, source);
        Self {
            phase: "prepare".into(),
            step: None,
            phases: default_translation_phases(),
            tracks: vec![],
            steps,
            providers,
        }
    }

    fn for_job(data_dir: &Path, video_id: &str, s: &JobConfigSnapshot) -> Self {
        let source = planned_translation_source(data_dir, video_id, s);
        Self::from_source(s, source)
    }

    fn observe(&mut self, event: &TranslateEvent) {
        if self.phases.is_empty() || self.phases.iter().any(|p| p.id != "prepare" && p.id != "process" && p.id != "complete") {
            self.phases = default_translation_phases();
        }
        let next = macro_phase_index(event.phase, event.step, event.track);
        let current = match self.phase.as_str() { "complete" => 2, "process" | "translate" => 1, _ => 0 };
        if next >= current {
            self.phase = ["prepare", "process", "complete"][next].into();
            self.step = Some(event.step.into());
            for (i, phase) in self.phases.iter_mut().enumerate() {
                phase.status = if i < next || (next == 2 && i == 2) {
                    "done"
                } else if i == next {
                    "active"
                } else {
                    "pending"
                }.into();
            }
        }

        if event.step == "youtube_cc" {
            self.steps = vec!["translate".into(), "write_sub".into()];
            self.providers.remove("ocr");
            self.providers.remove("whisper");
        }

        // Auto-fallback from OCR to Whisper mid-job: if OCR never produced a track and Whisper starts, switch steps to Whisper.
        if event.track == Some("whisper") && !self.tracks.iter().any(|t| t.id == "ocr") && self.steps.iter().any(|s| s == "ocr") {
            let mut updated = Vec::new();
            for step in &self.steps {
                match step.as_str() {
                    "download_video" | "gap_fill_whisper" | "ocr_suggestions" => {}
                    "ocr" => {
                        if !updated.iter().any(|s| s == "download_audio") {
                            updated.push("download_audio".into());
                        }
                        updated.push("whisper".into());
                    }
                    _ => updated.push(step.clone()),
                }
            }
            self.steps = updated;
            self.providers.remove("ocr");
        }

        let is_ocr_job = self.tracks.iter().any(|t| t.id == "ocr") || self.steps.iter().any(|s| s == "ocr");
        let is_whisper_job = !is_ocr_job && (
            event.track == Some("whisper")
                || self.tracks.iter().any(|t| t.id == "whisper")
                || self.steps.iter().any(|s| s == "whisper")
        );

        let raw_track = match event.track {
            Some("subtitle") => Some("translate"),
            Some(id @ ("ocr" | "whisper" | "translate")) => Some(id),
            _ => None,
        };
        let target_track = if is_whisper_job && (raw_track.is_some() || (event.phase == "complete" && self.tracks.iter().any(|t| t.id == "whisper"))) {
            Some("whisper")
        } else {
            raw_track
        };

        if let Some(id) = target_track {
            if !self.tracks.iter().any(|t| t.id == id) {
                let total_ms = self.tracks.iter().find_map(|track| track.total_ms);
                self.tracks.push(TranslationTrack {
                    id: id.into(),
                    processed_ms: 0,
                    total_ms,
                    state: Some("running".into()),
                    error: None,
                    pending_ms: None,
                });
            }
        }
        if let Some(duration) = event.total_duration_ms.filter(|d| *d > 0) {
            for track in &mut self.tracks { track.total_ms.get_or_insert(duration.max(track.processed_ms)); }
        }
        if let Some(id) = target_track {
            let ocr_ms = if is_ocr_job {
                self.tracks.iter().find(|t| t.id == "ocr").map(|t| t.processed_ms)
            } else {
                None
            };
            if let Some(track) = self.tracks.iter_mut().find(|t| t.id == id) {
                // Single-track error policy (B5c):
                // - Translate error (e.g. Gemini 429) while OCR runs: tracks[translate].state = "error" + code/message;
                //   tracks[ocr] keeps running/done and is not marked failed.
                // - OCR error (e.g. missing frames): tracks[ocr].state = "error" + code/message;
                //   tracks[translate] is held in "waiting" state (cannot translate missing frames).
                // - Once a track is in "error", unrelated progress events do not clear its error state until retry.
                if let Some(state_str) = event.track_state {
                    if track.state.as_deref() != Some("error") || state_str == "error" {
                        track.state = Some(state_str.into());
                        if state_str == "error" {
                            track.error = event.track_error.clone();
                        } else {
                            track.error = None;
                        }
                    }
                } else if event.phase == "complete" {
                    if track.state.as_deref() != Some("error") {
                        track.state = Some("done".into());
                    }
                } else if track.state.as_deref() != Some("error") && track.state.as_deref() != Some("done") {
                    track.state = Some("running".into());
                }

                if let Some(ms) = event.cue_end_ms {
                    let ms = track.total_ms.map_or(ms, |duration| ms.min(duration));
                    if is_ocr_job && id == "translate" {
                        track.pending_ms = Some(track.pending_ms.unwrap_or(0).max(ms));
                        track.processed_ms = track.processed_ms.max(ms.min(ocr_ms.unwrap_or(0)));
                        // Whisper 1-track processedMs tracks cues that completed both transcription and translation;
                        // do not advance to raw_all (100%) while translation batches are still running.
                    } else if is_whisper_job && matches!(event.step, "transcription_complete" | "cache_loaded") && event.phase != "complete" {
                        // Whisper 1-track processedMs tracks cues that completed both transcription and translation;
                        // do not advance to raw_all (100%) while translation batches are still running.
                    } else {
                        track.processed_ms = track.processed_ms.max(ms);
                    }
                }
            }
        } else if event.phase == "complete" {
            for track in &mut self.tracks {
                if track.state.as_deref() != Some("error") {
                    track.state = Some("done".into());
                }
            }
        }
        // When OCR errors on an OCR+Translate job, ensure the translate track exists and stays in "waiting".
        if is_ocr_job && target_track == Some("ocr") && event.track_state == Some("error") {
            let total_ms = self.tracks.iter().find_map(|t| t.total_ms);
            if let Some(tr) = self.tracks.iter_mut().find(|t| t.id == "translate") {
                if tr.state.as_deref() != Some("error") && tr.state.as_deref() != Some("done") {
                    tr.state = Some("waiting".into());
                }
            } else {
                self.tracks.push(TranslationTrack {
                    id: "translate".into(),
                    processed_ms: 0,
                    total_ms,
                    state: Some("waiting".into()),
                    error: None,
                    pending_ms: None,
                });
            }
        }
        if is_ocr_job && target_track == Some("ocr") {
            let ocr_ms = self.tracks.iter().find(|t| t.id == "ocr").map_or(0, |t| t.processed_ms);
            if let Some(track) = self.tracks.iter_mut().find(|t| t.id == "translate") {
                track.processed_ms = track.processed_ms.max(track.pending_ms.unwrap_or(0).min(ocr_ms));
            }
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Job {
    pub id: String,
    #[serde(default = "default_job_kind")]
    pub kind: String, // "cloud" | "translate"
    pub url: String,
    pub video_id: Option<String>,
    pub title: String,
    pub channel_name: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub channel_id: Option<String>,
    pub timestamp: u64,
    pub quality: String,
    pub remote: String,
    pub status: String,
    pub progress: u8,
    /// Legacy render text. Jobs created before B1 hold English here; not migrated.
    pub stage_text: String,
    /// i18n key for the status line (e.g. "downloading"); UI translates at render (U1).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub stage_code: Option<String>,
    pub file_name: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub size_text: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub speed_text: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub phase: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub step: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub config_snapshot: Option<JobConfigSnapshot>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub subtitle_mode: Option<SubtitleEmbedMode>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub subtitle_decision: Option<String>,
    #[serde(default)]
    pub subtitle_source: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub subtitle_reason: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub detected_audio_lang: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub has_foreign_hardsub: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub phases: Option<Vec<TranslationPhase>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub tracks: Option<Vec<TranslationTrack>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub steps: Option<Vec<String>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub providers: Option<HashMap<String, String>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub translation_run_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub resume_from_run_id: Option<String>,
    #[serde(default)]
    pub phase_progress: u8,
    #[serde(default)]
    pub phase_total_bytes: Option<u64>,
    #[serde(default)]
    pub retrying: bool,
    #[serde(default)]
    pub error_phase: Option<String>,
    pub error: Option<String>,
    pub created_at: String,
    pub updated_at: String,
    #[serde(default = "default_job_origin")]
    pub origin: String, // "youtube" | "local"
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub local_source_path: Option<String>,
    #[serde(default = "default_true_bool")]
    pub upload_to_cloud: bool,
    #[serde(default)]
    pub remux_to_mp4: bool,
}

fn default_job_origin() -> String {
    "youtube".to_string()
}

fn default_true_bool() -> bool {
    true
}

fn execution_config(job: &Job, current: &AppConfig) -> AppConfig {
    let mut cfg = current.clone();
    if let Some(s) = &job.config_snapshot {
        cfg.target_lang = s.target_lang.clone();
        cfg.ocr_gap_fill_whisper = s.ocr_gap_fill_whisper;
        cfg.use_whisper_fallback = s.use_whisper_fallback;
        cfg.use_speaker_diarization = s.use_speaker_diarization;
        cfg.ocr_mode = s.ocr_mode.clone();
        cfg.whisper_mode = s.whisper_mode.clone();
        cfg.ocr_suggestions = s.ocr_suggestions;
        cfg.ai_provider = s.ai_provider.clone();
        cfg.ai_model = s.ai_model.clone();
        if let Some(profile) = cfg.ai_profiles.get_mut(&s.ai_provider) { profile.model = s.ai_model.clone(); }
        cfg.whisper_model = s.whisper_model.clone();
        cfg.rclone_remote = s.rclone_remote.clone();
        cfg.quality = s.quality.clone();
    }
    if let Some(mode) = job.subtitle_mode.or_else(|| job.config_snapshot.as_ref().and_then(|s| s.subtitle_mode)) { cfg.subtitle_mode = mode; }
    cfg
}

#[derive(Default, Deserialize)]
struct DownloadInfo {
    id: Option<String>,
    channel_id: Option<String>,
    channel: Option<String>,
    uploader: Option<String>,
}

fn valid_video_id(id: &str) -> bool {
    id.len() == 11 && id.bytes().all(|c| c.is_ascii_alphanumeric() || c == b'_' || c == b'-')
}

fn resolved_video_id(job: &Job, info: Option<&DownloadInfo>) -> Option<String> {
    let known = job.video_id.as_deref().filter(|id| valid_video_id(id))
        .or_else(|| info.and_then(|i| i.id.as_deref()).filter(|id| valid_video_id(id)));
    if let Some(id) = known { return Some(id.to_string()); }
    let url = url::Url::parse(&job.url).ok()?;
    let host = url.host_str()?;
    let id = if host.eq_ignore_ascii_case("youtu.be") {
        url.path_segments()?.next()?.to_string()
    } else if host.eq_ignore_ascii_case("youtube.com") || host.to_ascii_lowercase().ends_with(".youtube.com") {
        let mut segments = url.path_segments()?;
        match segments.next()? {
            "watch" => url.query_pairs().find(|(key, _)| key == "v")?.1.into_owned(),
            "shorts" | "embed" | "live" => segments.next()?.to_string(),
            _ => return None,
        }
    } else { return None };
    valid_video_id(&id).then_some(id)
}

fn subtitle_source(source: &str) -> Option<String> {
    match source {
        "youtube-cc" | "youtube-cc-target" | "whisper" => Some(source.into()),
        "ocr" | "hardsub-ocr" | "hardsub-ocr-target" | "hardsub-ocr+whisper" => Some("ocr".into()),
        _ => None,
    }
}

fn take_download_info(dir: &Path) -> Option<DownloadInfo> {
    let entries = fs::read_dir(dir).ok()?;
    let mut info = None;
    for entry in entries.flatten() {
        let path = entry.path();
        if path.file_name().and_then(|s| s.to_str()).is_some_and(|s| s.ends_with(".info.json")) {
            info = fs::read(&path).ok().and_then(|data| serde_json::from_slice(&data).ok());
            let _ = fs::remove_file(path);
        }
    }
    info
}

/// Cancelled cloud job: `keep_local=false` drops the whole job dir; `keep_local=true` keeps
/// finished media and drops junk (yt-dlp temps, empty files). Empty dir is removed too.
fn cleanup_cancelled_job_dir(job_dir: &Path, keep_local: bool) {
    if !keep_local {
        let _ = fs::remove_dir_all(job_dir);
        return;
    }
    if let Ok(entries) = fs::read_dir(job_dir) {
        for entry in entries.flatten() {
            let name = entry.file_name().to_string_lossy().to_string();
            let junk = name.ends_with(".part")
                || name.ends_with(".ytdl")
                || entry.metadata().is_ok_and(|m| m.is_file() && m.len() == 0);
            if junk {
                let _ = fs::remove_file(entry.path());
            }
        }
    }
    let _ = fs::remove_dir(job_dir); // succeeds only when no retained media remains
}

async fn subtitle_streams(ffmpeg: &Path, video: &Path) -> Result<Vec<(String, bool)>, String> {
    let output = Command::new(ffmpeg).arg("-i").arg(video).output().await.map_err(|e| e.to_string())?;
    let stderr = String::from_utf8_lossy(&output.stderr);
    if !stderr.contains("Input #0") { return Err("Could not inspect video streams".into()); }
    Ok(stderr.lines().filter(|line| line.contains("Stream #0:") && line.contains("Subtitle:"))
        .map(|line| {
            let lang = line.split("Subtitle:").next().unwrap_or("").split('(').nth(1)
                .and_then(|s| s.split(')').next()).unwrap_or("").to_ascii_lowercase();
            (lang, line.contains("(default)"))
        }).collect())
}

async fn mux_subtitles(ffmpeg: &Path, video: &Path, srt: &Path, output: &Path, target: &str) -> Result<(), String> {
    let streams = subtitle_streams(ffmpeg, video).await?;
    let code = iso639_2_lang_code(target);
    let index = streams.len();
    let same = streams.iter().any(|(lang, _)| languages_match(lang, target));
    let has_default = streams.iter().any(|(lang, default)| languages_match(lang, target) && *default);
    let mut cmd = Command::new(ffmpeg);
    cmd.arg("-y").arg("-i").arg(video).arg("-i").arg(srt)
        .args(["-map", "0:v:0", "-map", "0:a?", "-map", "0:s?", "-map", "1:s:0", "-c", "copy", "-c:s", "mov_text"])
        .arg(format!("-metadata:s:s:{index}")).arg(format!("language={code}"))
        .arg(format!("-metadata:s:s:{index}")).arg(format!("title={}{}", target.trim(), if same { " (AI)" } else { "" }))
        .arg(format!("-disposition:s:{index}")).arg(if has_default { "0" } else { "default" })
        .args(["-movflags", "+faststart"]).arg(output);
    let status = cmd.output().await.map_err(|e| e.to_string())?;
    if status.status.success() { Ok(()) } else { Err(String::from_utf8_lossy(&status.stderr).into_owned()) }
}

fn summarize_embed_error(err: &str) -> String {
    let cleaned = if let Some(brace_idx) = err.find('{') {
        let prefix = err[..brace_idx].trim().trim_end_matches(':').trim();
        let json_part = err[brace_idx..].trim();
        let json_msg = serde_json::from_str::<serde_json::Value>(json_part)
            .ok()
            .and_then(|v| {
                v.pointer("/error/message")
                    .or_else(|| v.get("message"))
                    .and_then(|m| m.as_str())
                    .map(|s| s.trim().to_string())
            })
            .filter(|s| !s.is_empty());
        match (prefix.is_empty(), json_msg) {
            (false, Some(msg)) => format!("{prefix}: {msg}"),
            (true, Some(msg)) => msg,
            (false, None) => prefix.to_string(),
            (true, None) => String::new(),
        }
    } else {
        err.to_string()
    };

    let line = cleaned
        .lines()
        .find(|l| !l.trim().is_empty())
        .unwrap_or(&cleaned)
        .trim();
    let mut out = String::new();
    for ch in line.chars().take(120) {
        out.push(ch);
    }
    if line.chars().count() > 120 {
        out.push('…');
    }
    if out.is_empty() {
        "Lỗi không xác định".to_string()
    } else {
        out
    }
}

fn classify_mux_outcome(
    mux_res: Result<Option<String>, String>,
) -> (&'static str, Option<String>, Option<String>) {
    match mux_res {
        Ok(source) => ("embedded", source, None),
        Err(err) => (
            "embed_failed",
            None,
            Some(format!(
                "Chưa gắn được sub ({}) · Đã lưu MP4 gốc",
                summarize_embed_error(&err)
            )),
        ),
    }
}

async fn write_and_mux_bundle(
    ffmpeg: Option<&Path>,
    job_dir: &Path,
    file_path: &Path,
    bundle: &SubtitleBundle,
) -> Result<Option<String>, String> {
    let ffmpeg = ffmpeg.ok_or_else(|| "ffmpeg chưa được cài đặt".to_string())?;
    let srt = job_dir.join("sub.srt");
    let output = job_dir.join("sub_video.mp4");
    write_srt_file(bundle, &srt)?;
    mux_subtitles(ffmpeg, file_path, &srt, &output, &bundle.target_lang).await?;
    fs::rename(&output, file_path).map_err(|e| e.to_string())?;
    Ok(subtitle_source(&bundle.source))
}

#[cfg(test)]
mod subtitle_mode_tests {
    use super::*;

    #[test]
    fn summarize_embed_error_strips_raw_json() {
        let raw = r#"Gemini HTTP 400 Bad Request: {"error":{"code":400,"message":"API key not valid.","details":[{"@type":"type.googleapis.com/google.rpc.ErrorInfo"}]}}"#;
        assert_eq!(
            summarize_embed_error(raw),
            "Gemini HTTP 400 Bad Request: API key not valid."
        );

        let no_msg = r#"Gemini HTTP 400 Bad Request: {"error":{"code":400,"details":[{"@type":"x"}]}}"#;
        assert_eq!(summarize_embed_error(no_msg), "Gemini HTTP 400 Bad Request");
        assert_eq!(summarize_embed_error("ffmpeg failed\ndetail"), "ffmpeg failed");
    }

    #[test]
    fn language_names_codes_and_tags_match_in_decisions_and_info() {
        for target in ["Vietnamese", "vi", "vie", "Tiếng Việt"] {
            for source in ["vi", "vi-VN", "vie", "vietnamese"] {
                assert!(languages_match(source, target), "{source} {target}");
            }
        }
        for source in ["zh", "en", "und", "mystery"] {
            assert!(!languages_match(source, "Vietnamese"));
        }
        assert!(!languages_match("mystery", "mystery"));
        assert!(!languages_match("und", "und"));
        for source in ["chinese", "simplified chinese", "traditional chinese", "zh", "zh-Hans", "zh-CN", "zho", "chi"] {
            assert!(languages_match(source, "Chinese"), "{source}");
        }
    }

    #[tokio::test]
    async fn mux_preserves_existing_tracks() {
        let Some(ffmpeg) = find_binary("ffmpeg", Path::new("")) else { return };
        let dir = std::env::temp_dir().join(format!("subtitle-mux-{}", Uuid::new_v4()));
        fs::create_dir_all(&dir).unwrap();
        let video = dir.join("video.mp4"); let srt = dir.join("sub.srt");
        fs::write(&srt, "1\n00:00:00,000 --> 00:00:00,900\nHello\n").unwrap();
        let generated = Command::new(&ffmpeg).args(["-v", "error", "-f", "lavfi", "-i", "color=size=32x32:duration=1", "-c:v", "mpeg4", "-y"]).arg(&video).status().await.unwrap();
        assert!(generated.success());
        let first = dir.join("first.mp4");
        mux_subtitles(ffmpeg.as_ref(), &video, &srt, &first, "vi").await.unwrap();
        let streams = subtitle_streams(ffmpeg.as_ref(), &first).await.unwrap();
        assert_eq!(streams, vec![("vie".into(), true)]);
        let second = dir.join("second.mp4");
        mux_subtitles(ffmpeg.as_ref(), &first, &srt, &second, "vi").await.unwrap();
        let streams = subtitle_streams(ffmpeg.as_ref(), &second).await.unwrap();
        assert_eq!(streams, vec![("vie".into(), true), ("vie".into(), false)]);
        fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn classify_mux_outcome_distinguishes_embedded_and_failed() {
        assert_eq!(
            classify_mux_outcome(Ok(Some("youtube-cc".into()))),
            ("embedded", Some("youtube-cc".into()), None)
        );
        let (dec, src, reason) = classify_mux_outcome(Err("Gemini 429 quota exceeded".into()));
        assert_eq!(dec, "embed_failed");
        assert_eq!(src, None);
        assert!(reason.unwrap().contains("Gemini 429 quota exceeded"));
    }

    #[test]
    fn legacy_auto_mode_deserializes_as_skip() {
        let m: SubtitleEmbedMode = serde_json::from_str("\"auto\"").unwrap();
        assert_eq!(m, SubtitleEmbedMode::Skip);
        // One legacy "auto" job must not wipe the whole history Vec.
        let jobs: Vec<Job> = serde_json::from_str(&serde_json::to_string(&vec![
            serde_json::json!({"id":"a","url":"u","videoId":null,"title":"t","channelName":"c","timestamp":1,"quality":"q","remote":"r","status":"done","progress":100,"stageText":"","fileName":null,"createdAt":"2026-01-01T00:00:00Z","updatedAt":"2026-01-01T00:00:00Z","error":null,"subtitleMode":"auto"}),
        ]).unwrap()).unwrap();
        assert_eq!(jobs.first().and_then(|j| j.subtitle_mode), Some(SubtitleEmbedMode::Skip));
    }
}

fn default_job_kind() -> String {
    "cloud".to_string()
}

/// Status payload for `update_job`: new jobs store an i18n CODE, never English text.
enum JobStage {
    Code(&'static str),
}

fn map_translate_event_to_cloud_stage(event: &TranslateEvent) -> &'static str {
    if event.step == "ocr" || event.track == Some("ocr") {
        "sub_ocr"
    } else if event.step == "whisper" {
        "sub_whisper"
    } else if event.step == "translate" || event.stage_code == "translating" {
        "sub_translating"
    } else if event.phase == "prepare" || matches!(event.step, "prepare" | "download_audio" | "cache_loaded") {
        "sub_preparing"
    } else {
        "sub_translating"
    }
}

fn waiting_stage(tracks: &[TranslationTrack]) -> (&'static str, &'static str) {
    if tracks.iter().any(|track| track.id == "translate" && track.state.as_deref() == Some("running")) {
        ("translating", "Translating...")
    } else if tracks.iter().any(|track| track.id == "ocr" && track.state.as_deref() == Some("running")) {
        ("recognizing", "Scanning Hardsub...")
    } else if tracks.iter().any(|track| track.id == "whisper" && track.state.as_deref() == Some("running")) {
        ("transcribing", "Transcribing audio...")
    } else {
        ("preparing", "Waiting...")
    }
}

#[cfg(test)]
mod retry_tests {
    use super::*;

    #[test]
    fn upload_retry_event_distinguishes_json_stats_and_real_retries() {
        assert_eq!(upload_retry_event(r#"{"level":"info","msg":"Transferred","stats":{"retryError":false,"errors":0}}"#), None);
        assert_eq!(upload_retry_event(r#"{"level":"info","msg":"Errors: 1 (retrying may help)","stats":{"retryError":true,"errors":1}}"#), Some("retry"));
        assert_eq!(upload_retry_event(r#"{"level":"error","msg":"Failed to copy: Retrying"}"#), Some("retry"));
        assert_eq!(upload_retry_event(r#"{"level":"info","msg":"retrying may help","stats":{"retryError":false}}"#), None);
        assert_eq!(upload_retry_event("ERROR : file: Failed to copy: connection reset: Retrying"), Some("retry"));
        assert_eq!(upload_retry_event("NOTICE: file: low level retry 1/10"), Some("retry"));
        assert_eq!(upload_retry_event("upload restart"), Some("restart"));
        assert_eq!(upload_retry_event(r#"{"level":"notice","msg":"upload restart"}"#), Some("restart"));
    }

    fn fixture() -> Job {
        serde_json::from_value(serde_json::json!({"id":"test","url":"https://example.invalid","title":"test","channelName":"","timestamp":0,"quality":"720","remote":"test:","status":"queued","progress":0,"stageText":"","fileName":null,"error":null,"createdAt":"2026-01-01","updatedAt":"2026-01-01"})).unwrap()
    }
    fn manager() -> Arc<JobManager> {
        let dir = std::env::temp_dir().join(format!("ytcs-test-{}", Uuid::new_v4()));
        fs::create_dir_all(&dir).unwrap();
        // YTCL-136: `load_config` hydrates secrets, which hits the OS keychain. Keep unit
        // tests off the real keychain (it deadlocks under concurrent access).
        std::mem::forget(crate::secrets::test_support::install_fake_backend(
            std::sync::Arc::new(crate::secrets::test_support::FakeKeyring::new()),
        ));
        JobManager::new(dir.clone(), dir.join("bin"))
    }
    async fn add(m: &JobManager) { m.inner.lock().await.jobs.push(fixture()); }

    #[cfg(unix)]
    #[tokio::test]
    async fn download_uses_writable_temp_and_ignores_artifacts() {
        use std::os::unix::fs::PermissionsExt;
        let root = std::env::temp_dir().join(format!("ytdlp-test-{}", Uuid::new_v4()));
        let bin = root.join("bin");
        let work = root.join("job");
        fs::create_dir_all(&bin).unwrap();
        fs::create_dir_all(&work).unwrap();
        let script = bin.join("yt-dlp");
        fs::write(&script, r##"#!/bin/sh
set -eu
test "$(pwd -P)" = "$(cd "$(dirname "$TMPDIR")" && pwd -P)"
test "$TMPDIR" = "$TEMP" && test "$TEMP" = "$TMP"
test "$1" = --paths && test "$2" = "temp:$TMPDIR"
case " $* " in *" --cookies-from-browser safari "*) ;; *) exit 1 ;; esac
touch "$TMPDIR/cookies.tmp" .ytdlp-tmp-file leftover.tmp
test -f "$TMPDIR/cookies.tmp"
mkdir -p ignored-directory.mp4
if [ -f "$(dirname "$0")/produce-output" ]; then touch result.mkv; fi
if [ -f "$(dirname "$0")/fail" ]; then exit 1; fi
"##).unwrap();
        fs::set_permissions(&script, fs::Permissions::from_mode(0o755)).unwrap();
        let manager = JobManager::new(root.clone(), bin);
        assert!(manager.download_video(&fixture(), &work, "safari").await.is_err());
        assert!(!work.join(".ytdlp-tmp").exists());
        fs::write(manager.bin_dir.join("produce-output"), "").unwrap();
        assert!(!manager.bin_dir.join("deno").exists());
        let result = manager.download_video(&fixture(), &work, "safari").await.unwrap();
        assert_eq!(result, work.join("result.mkv"));
        assert!(!work.join(".ytdlp-tmp").exists());
        fs::write(manager.bin_dir.join("fail"), "").unwrap();
        assert!(manager.download_video(&fixture(), &work, "safari").await.is_err());
        assert!(!work.join(".ytdlp-tmp").exists());
        fs::remove_dir_all(root).unwrap();
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn save_uses_downloaded_file_without_second_ytdlp_media_download() {
        use std::os::unix::fs::PermissionsExt;
        let root = std::env::temp_dir().join(format!("save-media-{}", Uuid::new_v4()));
        let bin = root.join("bin");
        let work = root.join("job");
        fs::create_dir_all(&bin).unwrap();
        fs::create_dir_all(&work).unwrap();
        let script = |name: &str, text: &str| {
            let path = bin.join(name);
            fs::write(&path, text).unwrap();
            fs::set_permissions(path, fs::Permissions::from_mode(0o755)).unwrap();
        };
        script("rclone", "#!/bin/sh\nif [ \"$1\" = config ]; then echo 'token = fake'; exit 0; fi\nexit 1\n");
        script("yt-dlp", &format!("#!/bin/sh\ncase \" $* \" in *' --dump-single-json '*) echo '{{}}';; *' --skip-download '*) exit 0;; *) echo media >> '{}/media-downloads';; esac\n", root.display()));
        script("ffprobe", "#!/bin/sh\nprintf '%s' '{\"format\":{\"duration\":\"10\"},\"streams\":[{\"codec_type\":\"video\",\"codec_name\":\"h264\"}]}'\n");
        script("ffmpeg", &format!("#!/bin/sh\necho \"$*\" >> '{}/ffmpeg.log'\nfor arg do output=\"$arg\"; done\ncase \"$output\" in *%03d*) output=$(printf \"$output\" 0);; esac\nprintf media > \"$output\"\n", root.display()));
        script("whisper-cli", "#!/bin/sh\nexit 1\n");
        let mut job = fixture();
        job.url = "https://www.youtube.com/watch?v=video123456".into();
        job.video_id = Some("video123456".into());
        job.file_name = Some("downloaded.mp4".into());
        job.remote = "fake:videos".into();
        fs::write(work.join("downloaded.mp4"), "media").unwrap();
        let manager = JobManager::new(root.clone(), bin);
        manager.inner.lock().await.jobs.push(job.clone());
        let mut config = AppConfig::default();
        config.temp_dir = root.join("temp").to_string_lossy().into_owned();
        config.group_by_channel = false;
        config.subtitle_mode = SubtitleEmbedMode::Always;
        config.ocr_mode = "off".into();
        config.use_whisper_fallback = true;
        let _ = manager.execute_pipeline(&job, &work, &config).await;
        let log = fs::read_to_string(root.join("ffmpeg.log")).unwrap();
        assert!(log.contains("downloaded.mp4"), "local audio extraction not reached: {log}");
        assert!(!root.join("media-downloads").exists(), "yt-dlp downloaded media again");
        fs::remove_dir_all(root).unwrap();
    }

    #[tokio::test(flavor = "current_thread")]
    async fn deleting_failed_job_removes_only_its_temp_directory() {
        let _backend = crate::secrets::test_support::install_fake_backend(Arc::new(crate::secrets::test_support::FakeKeyring::new()));
        let m = manager();
        let temp = m.data_dir.join("downloads");
        let mut config = AppConfig::default();
        config.temp_dir = temp.to_string_lossy().into_owned();
        fs::write(m.data_dir.join("config.json"), serde_json::to_vec(&config).unwrap()).unwrap();
        let mut job = fixture();
        job.id = Uuid::new_v4().to_string();
        job.status = "error".into();
        let dir = temp.join(&job.id);
        fs::create_dir_all(&dir).unwrap();
        fs::write(dir.join("video.mp4"), b"video").unwrap();
        let other = temp.join("other");
        fs::create_dir_all(&other).unwrap();
        m.inner.lock().await.jobs.push(job.clone());
        assert!(m.remove(&job.id).await);
        assert!(!dir.exists());
        assert!(other.exists());
        fs::remove_dir_all(&m.data_dir).unwrap();
    }

    #[tokio::test(flavor = "current_thread")]
    async fn deleting_cancelled_job_removes_its_temp_directory() {
        let _backend = crate::secrets::test_support::install_fake_backend(Arc::new(crate::secrets::test_support::FakeKeyring::new()));
        let m = manager();
        let temp = m.data_dir.join("downloads");
        let mut config = AppConfig::default();
        config.temp_dir = temp.to_string_lossy().into_owned();
        fs::write(m.data_dir.join("config.json"), serde_json::to_vec(&config).unwrap()).unwrap();
        let mut job = fixture();
        job.id = Uuid::new_v4().to_string();
        job.status = "cancelled".into();
        let dir = temp.join(&job.id);
        fs::create_dir_all(&dir).unwrap();
        fs::write(dir.join("video.mp4"), b"video").unwrap();
        m.inner.lock().await.jobs.push(job.clone());
        assert!(m.remove(&job.id).await);
        assert!(!dir.exists());
        fs::remove_dir_all(&m.data_dir).unwrap();
    }

    #[test]
    fn cancelled_job_dir_cleanup_respects_keep_local() {
        let root = std::env::temp_dir().join(format!("ytcs-cancel-cleanup-{}", Uuid::new_v4()));
        let kept = root.join("kept");
        fs::create_dir_all(&kept).unwrap();
        fs::write(kept.join("video.mp4"), b"v").unwrap();
        fs::write(kept.join("video.mp4.part"), b"p").unwrap();
        fs::write(kept.join("x.ytdl"), b"y").unwrap();
        fs::write(kept.join("empty.bin"), b"").unwrap();
        cleanup_cancelled_job_dir(&kept, true);
        assert!(kept.join("video.mp4").is_file());
        assert!(!kept.join("video.mp4.part").exists());
        assert!(!kept.join("x.ytdl").exists());
        assert!(!kept.join("empty.bin").exists());

        let dropped = root.join("dropped");
        fs::create_dir_all(&dropped).unwrap();
        fs::write(dropped.join("video.mp4"), b"v").unwrap();
        cleanup_cancelled_job_dir(&dropped, false);
        assert!(!dropped.exists());

        let empty = root.join("empty");
        fs::create_dir_all(&empty).unwrap();
        cleanup_cancelled_job_dir(&empty, true);
        assert!(!empty.exists());
        fs::remove_dir_all(root).unwrap();
    }

    #[tokio::test]
    async fn restarted_translation_jobs_are_errors() {
        let m = manager();
        let jobs: Vec<Job> = ["queued", "downloading"].iter().map(|status| {
            let mut job = fixture();
            job.id = Uuid::new_v4().to_string();
            job.kind = "translate".into();
            job.status = (*status).into();
            job
        }).collect();
        fs::write(JobManager::jobs_path(&m.data_dir), serde_json::to_vec(&jobs).unwrap()).unwrap();
        let restarted = JobManager::new(m.data_dir.clone(), m.bin_dir.clone());
        let restored = restarted.list().await;
        assert_eq!(restored.len(), 2);
        for job in restored {
            assert_eq!(job.status, "error");
            assert_eq!(job.error.as_deref(), Some("App restarted while job was active"));
        }
        fs::remove_dir_all(&m.data_dir).unwrap();
    }

    #[tokio::test]
    async fn translation_fifo_cancel_and_reservation() {
        let m = manager();
        let limit = load_config(&m.data_dir).max_concurrent;
        assert!(limit > 0);
        {
            let mut state = m.inner.lock().await;
            for i in 0..limit { state.running_jobs.insert(format!("block-{i}")); }
        }
        let first = m.enqueue_translate("a".into(), "a".into(), "a".into()).await;
        let second = m.enqueue_translate("b".into(), "b".into(), "b".into()).await;
        let third = m.enqueue_translate("c".into(), "c".into(), "c".into()).await;
        assert_eq!(m.get(&first.id).await.unwrap().status, "queued");
        m.cancel(&second.id).await.unwrap();
        {
            let mut state = m.inner.lock().await;
            state.running_jobs.remove("block-0");
        }
        m.pump().await;
        {
            let state = m.inner.lock().await;
            assert!(state.running_jobs.contains(&first.id));
            assert!(!state.translation_queue.contains_key(&second.id));
            assert!(state.translation_queue.contains_key(&third.id));
            assert!(state.cancels.contains_key(&first.id));
        }
        m.cancel(&first.id).await.unwrap();
        assert_eq!(m.get(&first.id).await.unwrap().status, "cancelled");
        assert_eq!(m.get(&third.id).await.unwrap().status, "queued");
        m.cancel(&third.id).await.unwrap();
    }

    /// YTCL-136 regression. `retry_with_mode`/`remove` used to call `load_config()`
    /// (→ OS keychain) while holding the job-manager `inner` lock. A stalled keychain
    /// then froze *every* other operation, including `cancel` — the app froze when
    /// cancelling a translation job. Timeboxed throughout: without the fix this fails
    /// after 5s instead of hanging the suite.
    #[test]
    fn cancel_completes_while_keychain_stalled_during_retry() {
        use crate::secrets::test_support::{install_fake_backend, FakeKeyring};
        use std::sync::atomic::{AtomicBool, Ordering};
        use std::sync::{Arc as Arc, Condvar, Mutex as StdMutex};
        use std::time::{Duration, Instant};

        let m = manager();
        {
            let rt = tokio::runtime::Builder::new_current_thread().enable_all().build().unwrap();
            rt.block_on(async {
                let mut state = m.inner.lock().await;
                // Saturate every slot so `pump` never launches a real translate pipeline.
                for i in 0..4 {
                    state.running_jobs.insert(format!("block-{i}"));
                }
                let mut retry_job = fixture();
                retry_job.id = "retry-job".into();
                retry_job.kind = "translate".into();
                retry_job.status = "error".into();
                retry_job.video_id = Some("retry-video-id".into());
                retry_job.quality = "Japanese".into();
                let mut cancel_job = fixture();
                cancel_job.id = "cancel-job".into();
                cancel_job.kind = "translate".into();
                cancel_job.status = "downloading".into();
                cancel_job.video_id = Some("cancel-video-id".into());
                state.jobs.push(retry_job);
                state.jobs.push(cancel_job);
            });
        }

        // Fake keychain whose first read blocks until we open the gate.
        let gate = Arc::new((StdMutex::new(false), Condvar::new()));
        let entered = Arc::new(AtomicBool::new(false));
        let first_read = Arc::new(AtomicBool::new(true));
        let fake = Arc::new(FakeKeyring::new());
        {
            let (gate, entered, first_read) = (gate.clone(), entered.clone(), first_read.clone());
            fake.set_on_read(Arc::new(move || {
                if first_read.swap(false, Ordering::SeqCst) {
                    entered.store(true, Ordering::SeqCst);
                    let (lock, cv) = &*gate;
                    let mut released = lock.lock().unwrap();
                    while !*released {
                        released = cv.wait(released).unwrap();
                    }
                }
            }));
        }

        let staller_mgr = Arc::clone(&m);
        let staller = std::thread::spawn(move || {
            let _guard = install_fake_backend(fake);
            let rt = tokio::runtime::Builder::new_current_thread().enable_all().build().unwrap();
            rt.block_on(async move {
                let _ = staller_mgr.retry("retry-job", None).await;
            });
        });

        // 1. The retry must actually reach the keychain and stall there.
        let deadline = Instant::now() + Duration::from_secs(10);
        while !entered.load(Ordering::SeqCst) {
            assert!(Instant::now() < deadline, "retry never reached the keychain");
            std::thread::sleep(Duration::from_millis(5));
        }

        // 2. `cancel` must complete even though the keychain is stalled — which it only
        //    does if `retry` is not holding `inner` across `load_config`.
        let cancel_mgr = Arc::clone(&m);
        let canceller = std::thread::spawn(move || {
            let _guard = install_fake_backend(Arc::new(FakeKeyring::new()));
            let rt = tokio::runtime::Builder::new_current_thread().enable_all().build().unwrap();
            rt.block_on(async move {
                tokio::time::timeout(Duration::from_secs(5), cancel_mgr.cancel("cancel-job")).await
            })
        });

        let cancel_outcome = canceller.join().expect("canceller panicked");
        let cancelled = cancel_outcome
            .ok()
            .expect("cancel timed out while the keychain was stalled — `inner` is held across `load_config` (YTCL-136)");
        assert_eq!(cancelled.expect("cancel returned no job").status, "cancelled");

        // 3. Release the stalled retry so the test ends cleanly.
        {
            let (lock, cv) = &*gate;
            *lock.lock().unwrap() = true;
            cv.notify_all();
        }
        staller.join().expect("staller panicked");
        let _ = fs::remove_dir_all(&m.data_dir);
    }
    async fn phase(m: &JobManager, status: &str, pct: u8) {
        m.update_job("test", Some(status), Some(pct), None, None, None).await;
    }
    async fn failure(status: &str, expected: &str) {
        let m = manager(); add(&m).await; phase(&m, status, 20).await;
        m.update_job("test", Some("error"), None, None, None, Some("failure".into())).await;
        assert_eq!(m.get("test").await.unwrap().error_phase.as_deref(), Some(expected));
        fs::remove_dir_all(&m.data_dir).unwrap();
    }
    // ---- YTCL-129: upload stall watchdog e2e with a fake rclone (unix only) ----
    #[cfg(unix)]
    struct Upload { m: Arc<JobManager>, job: Job, file: PathBuf, dest: PathBuf, fake_dir: PathBuf }
    #[cfg(unix)]
    impl Upload {
        fn calls(&self) -> String { fs::read_to_string(self.fake_dir.join("calls.log")).unwrap_or_default() }
        fn count(&self, prefix: &str) -> usize { self.calls().lines().filter(|l| l.starts_with(prefix)).count() }
        fn pid_alive(&self, n: usize) -> bool {
            let pid = fs::read_to_string(self.fake_dir.join(format!("pid.{n}"))).unwrap();
            std::process::Command::new("kill").args(["-0", pid.trim()]).stderr(Stdio::null()).status().unwrap().success()
        }
    }
    #[cfg(unix)]
    async fn upload_setup(mode: &str, stall_ms: u64) -> Upload {
        use std::os::unix::fs::PermissionsExt;
        let dir = std::env::temp_dir().join(format!("ytcs-up-{}", Uuid::new_v4()));
        let bin = dir.join("bin");
        let dest = dir.join("remote");
        fs::create_dir_all(&bin).unwrap();
        fs::create_dir_all(&dest).unwrap();
        let fake = bin.join("rclone");
        fs::copy(concat!(env!("CARGO_MANIFEST_DIR"), "/src/test_fixtures/fake_rclone.sh"), &fake).unwrap();
        fs::set_permissions(&fake, fs::Permissions::from_mode(0o755)).unwrap();
        fs::write(bin.join("mode"), mode).unwrap();
        let file = dir.join("video.mp4");
        fs::write(&file, vec![7u8; 100]).unwrap();
        let mut m = JobManager::new(dir.clone(), bin.clone());
        {
            let mm = Arc::get_mut(&mut m).unwrap();
            mm.stall_limit = std::time::Duration::from_millis(stall_ms);
            mm.exit_grace = std::time::Duration::from_secs(2);
        }
        let mut job = fixture();
        job.remote = dest.to_string_lossy().into_owned();
        m.inner.lock().await.jobs.push(job.clone());
        phase(&m, "uploading", 0).await;
        Upload { m, job, file, dest, fake_dir: bin }
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn upload_e2e_normal_completes_without_watchdog() {
        let u = upload_setup("ok", 15000).await;
        u.m.upload_to_cloud(&u.job, &u.file).await.unwrap();
        assert_eq!(u.count("copy "), 1);
        assert_eq!(u.count("uploaded "), 1);
        assert!(u.dest.join("video.mp4").is_file());
        assert!(!u.pid_alive(1));
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn upload_e2e_slow_with_progress_is_not_killed() {
        // ~2.1s of 0.3s gaps vs a 5s idle limit: the watchdog must stay quiet.
        let u = upload_setup("slow", 5000).await;
        let t = std::time::Instant::now();
        u.m.upload_to_cloud(&u.job, &u.file).await.unwrap();
        assert!(t.elapsed() > std::time::Duration::from_millis(1500));
        assert_eq!(u.count("copy "), 1, "no retry expected");
        assert_eq!(u.count("uploaded "), 1);
        assert!(!u.calls().contains("delete"));
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn upload_e2e_hang_at_99_kills_retries_once_without_duplicate() {
        let u = upload_setup("hang_first", 3000).await;
        let t = std::time::Instant::now();
        u.m.upload_to_cloud(&u.job, &u.file).await.unwrap();
        let elapsed = t.elapsed();
        // (1) watchdog fired at ~limit, not earlier, not much later
        assert!(elapsed >= std::time::Duration::from_millis(2900), "fired early: {elapsed:?}");
        assert!(elapsed < std::time::Duration::from_secs(30), "fired late: {elapsed:?}");
        // (2) hung process killed, no orphan
        assert!(!u.pid_alive(1), "hung rclone still alive");
        // (4) exactly one retry, stale .partial swept, single final file, one real upload
        assert_eq!(u.count("copy "), 2);
        assert_eq!(u.count("uploaded "), 1);
        assert!(u.calls().contains("delete") && u.calls().contains(".partial"));
        let names: Vec<_> = fs::read_dir(&u.dest).unwrap().flatten().map(|e| e.file_name().to_string_lossy().into_owned()).collect();
        assert_eq!(names, vec!["video.mp4".to_string()]);
        // both calls targeted the same destination
        let dests: HashSet<_> = u.calls().lines().filter(|l| l.starts_with("copy ")).map(|l| l.split(' ').nth(2).unwrap().to_string()).collect();
        assert_eq!(dests.len(), 1);
        // retry was logged for next-time diagnosis
        let log = fs::read_to_string(u.m.data_dir.join("rclone-retry.log")).unwrap();
        assert!(log.contains("stall-killed") && log.contains("stall-auto-retry"), "{log}");
    }

    // ---- YTCL-135: rc `core/stats` progress + watchdog (fake rclone + in-test mock rc server) ----
    /// Mock rclone rc: answers POST core/stats with `profile(elapsed)`. Counts requests, remembers auth.
    #[cfg(unix)]
    struct MockRc { port: u16, hits: Arc<std::sync::atomic::AtomicUsize>, authed: Arc<std::sync::atomic::AtomicBool>, task: tokio::task::JoinHandle<()> }
    #[cfg(unix)]
    impl Drop for MockRc { fn drop(&mut self) { self.task.abort(); } }
    #[cfg(unix)]
    async fn mock_rc(profile: impl Fn(std::time::Duration) -> serde_json::Value + Send + Sync + 'static) -> MockRc {
        use std::sync::atomic::Ordering::SeqCst;
        use tokio::io::{AsyncReadExt, AsyncWriteExt};
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let port = listener.local_addr().unwrap().port();
        let hits = Arc::new(std::sync::atomic::AtomicUsize::new(0));
        let authed = Arc::new(std::sync::atomic::AtomicBool::new(false));
        let (h, a) = (hits.clone(), authed.clone());
        let t0 = std::time::Instant::now();
        let profile = Arc::new(profile);
        let task = tokio::spawn(async move {
            loop {
                let Ok((mut sock, _)) = listener.accept().await else { return };
                let (h, a, profile) = (h.clone(), a.clone(), profile.clone());
                tokio::spawn(async move {
                    let mut buf = Vec::new();
                    let mut chunk = [0u8; 2048];
                    while !buf.windows(4).any(|w| w == b"\r\n\r\n") {
                        match sock.read(&mut chunk).await { Ok(0) | Err(_) => return, Ok(n) => buf.extend_from_slice(&chunk[..n]) }
                    }
                    let head = String::from_utf8_lossy(&buf).to_ascii_lowercase();
                    if head.contains("authorization: basic ") { a.store(true, SeqCst); }
                    h.fetch_add(1, SeqCst);
                    let body = profile(t0.elapsed()).to_string();
                    let resp = format!("HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}", body.len());
                    let _ = sock.write_all(resp.as_bytes()).await;
                });
            }
        });
        MockRc { port, hits, authed, task }
    }
    /// rc stats: raw `bytes` always grows (retransmits); unique = transferring[].bytes of the 100-byte file.
    #[cfg(unix)]
    fn rc_stats(raw: u64, unique: u64) -> serde_json::Value {
        serde_json::json!({"bytes": raw, "totalBytes": 100, "checks": 0, "errors": 0, "retryError": false, "elapsedTime": 1.0,
            "transferring": [{"name": "video.mp4", "bytes": unique, "size": 100, "percentage": unique, "speed": 10.0}]})
    }
    #[cfg(unix)]
    async fn upload_rc(mode: &str, send_ms: u64, finalize_ms: u64, port: u16) -> Upload {
        let mut u = upload_setup(mode, send_ms).await;
        fs::write(u.fake_dir.join("rc_port"), port.to_string()).unwrap();
        let mm = Arc::get_mut(&mut u.m).unwrap();
        mm.finalize_limit = std::time::Duration::from_millis(finalize_ms);
        mm.rc_poll = std::time::Duration::from_millis(100);
        u
    }
    #[cfg(unix)]
    fn args_log(u: &Upload) -> String { fs::read_to_string(u.fake_dir.join("args.log")).unwrap_or_default() }

    #[cfg(unix)]
    #[tokio::test]
    async fn upload_e2e_rc_normal_uses_loopback_rc_with_auth_and_unique_progress() {
        let rc = mock_rc(|t| { let u = (t.as_millis() as u64 / 20).min(99); rc_stats(u * 3, u) }).await;
        let u = upload_rc("rc_ok", 8000, 15000, rc.port).await;
        u.m.upload_to_cloud(&u.job, &u.file).await.unwrap();
        assert_eq!(u.count("copy "), 1);
        assert_eq!(u.count("uploaded "), 1);
        assert!(rc.hits.load(std::sync::atomic::Ordering::SeqCst) >= 2, "rc never polled");
        assert!(rc.authed.load(std::sync::atomic::Ordering::SeqCst), "rc polled without credentials");
        let args = args_log(&u);
        assert!(args.contains("--rc ") && args.contains("--rc-addr=127.0.0.1:0"), "{args}");
        assert!(!args.contains("--rc-no-auth"), "{args}");
        assert!(args.contains("pass_len=36") && args.contains("user=ytcs"), "{args}");
        assert!(!u.calls().contains("rc-pass") && !args.lines().any(|l| l.starts_with("args ") && l.contains("pass")), "secret leaked in argv");
        assert!(!u.pid_alive(1));
        let blog = fs::read_to_string(u.m.data_dir.join("upload-logs").join("test.log")).unwrap();
        assert!(blog.contains("attempt=1 rc=yes") && blog.contains("rc listening on http://127.0.0.1:"), "{blog}");
        assert!(!blog.contains("FAKESECRET"), "secret leaked into job log: {blog}");
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn upload_e2e_rc_retransmit_unique_stuck_is_killed_even_though_raw_bytes_grow() {
        // raw bytes grow without bound (and stderr stats too) while the file's unique bytes sit at 50;
        // rc reports an error so the job log must capture a stats sample + rc-error event
        let rc = mock_rc(|t| {
            let mut v = rc_stats(1000 + t.as_millis() as u64 * 5, 50);
            v["errors"] = serde_json::json!(1);
            v["lastError"] = serde_json::json!("quota exceeded");
            v
        })
        .await;
        let u = upload_rc("rc_retransmit", 4000, 20000, rc.port).await;
        let t = std::time::Instant::now();
        let err = u.m.upload_to_cloud(&u.job, &u.file).await.unwrap_err();
        let elapsed = t.elapsed();
        assert!(err.starts_with(UPLOAD_STALL_PREFIX) && err.contains("killed"), "{err}");
        assert!(err.contains("4.0s"), "send limit did not govern: {err}");
        assert!(elapsed >= std::time::Duration::from_millis(7800), "fired before the send limit x2 attempts: {elapsed:?}");
        assert!(elapsed < std::time::Duration::from_secs(40), "too slow: {elapsed:?}");
        assert_eq!(u.count("copy "), 2, "one retry then give up");
        assert!(!u.pid_alive(1) && !u.pid_alive(2), "orphan rclone");
        let log = fs::read_to_string(u.m.data_dir.join("rclone-retry.log")).unwrap();
        assert!(log.contains("stall-killed") && log.contains("stall-auto-retry") && log.contains("unique=Some((50, 100))"), "{log}");
        assert!(u.m.get("test").await.unwrap().phase_total_bytes.is_some());
        let blog = fs::read_to_string(u.m.data_dir.join("upload-logs").join("test.log")).unwrap();
        assert!(blog.contains("stats:") && blog.contains("quota exceeded"), "{blog}");
        assert!(blog.contains("event=rc-error"), "{blog}");
        assert!(!blog.contains("FAKESECRET"), "secret leaked into job log: {blog}");
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn upload_e2e_rc_finalize_at_100_survives_send_limit() {
        // unique = size from the start (finalizing): raw stderr bytes grow but the watchdog must not fire.
        // The send-limit-bypass itself is proven by upload_e2e_rc_finalize_hang (error names the finalize limit).
        let rc = mock_rc(|t| rc_stats(100 + t.as_millis() as u64, 100)).await;
        let u = upload_rc("rc_finalize_ok", 8000, 20000, rc.port).await;
        let t = std::time::Instant::now();
        u.m.upload_to_cloud(&u.job, &u.file).await.unwrap();
        assert!(t.elapsed() > std::time::Duration::from_millis(1600), "test ended too fast: {:?}", t.elapsed());
        assert_eq!(u.count("copy "), 1, "must not retry while finalizing");
        assert_eq!(u.count("uploaded "), 1);
        assert!(!u.calls().contains("delete"));
        let job = u.m.get("test").await.unwrap();
        assert_eq!(job.size_text.as_deref(), Some("100 B"), "size text must not exceed the file size");
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn upload_e2e_rc_finalize_hang_is_killed_at_finalize_limit() {
        let rc = mock_rc(|t| rc_stats(100 + t.as_millis() as u64, 100)).await;
        let u = upload_rc("rc_finalize_hang", 8000, 2500, rc.port).await;
        let t = std::time::Instant::now();
        let err = u.m.upload_to_cloud(&u.job, &u.file).await.unwrap_err();
        let elapsed = t.elapsed();
        assert!(err.starts_with(UPLOAD_STALL_PREFIX), "{err}");
        // 2 attempts x 2.5s finalize limit (never the 5s send limit)
        assert!(elapsed >= std::time::Duration::from_millis(4800), "killed before the finalize limit: {elapsed:?} err={err} log={}", fs::read_to_string(u.m.data_dir.join("rclone-retry.log")).unwrap_or_default());
        assert!(elapsed < std::time::Duration::from_secs(40), "too slow: {elapsed:?}");
        assert_eq!(u.count("copy "), 2);
        assert!(!u.pid_alive(1) && !u.pid_alive(2), "orphan rclone");
        assert!(err.contains("2.5s"), "finalize limit did not govern: {err}");
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn upload_e2e_rc_bind_failure_falls_back_to_stderr_path() {
        let u = upload_rc("rc_bindfail", 15000, 30000, 1).await;
        u.m.upload_to_cloud(&u.job, &u.file).await.unwrap();
        assert_eq!(u.count("copy "), 2, "rc run failed to bind, then one run without rc");
        assert_eq!(u.count("uploaded "), 1);
        let args = args_log(&u);
        assert!(args.contains("rc=1") && args.contains("rc=0"), "{args}");
        let log = fs::read_to_string(u.m.data_dir.join("rclone-retry.log")).unwrap();
        assert!(log.contains("rc-fallback bind-failed"), "{log}");
        assert!(!log.contains("stall-killed"));
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn upload_e2e_rc_unreachable_falls_back_and_still_completes() {
        // rclone announces an rc address nobody listens on: 3 failed polls -> stderr-only progress.
        let dead = { let l = std::net::TcpListener::bind("127.0.0.1:0").unwrap(); l.local_addr().unwrap().port() };
        let u = upload_rc("rc_deadserver", 15000, 30000, dead).await;
        u.m.upload_to_cloud(&u.job, &u.file).await.unwrap();
        assert_eq!(u.count("copy "), 1, "no restart needed: upload keeps going");
        assert_eq!(u.count("uploaded "), 1);
        let log = fs::read_to_string(u.m.data_dir.join("rclone-retry.log")).unwrap();
        assert!(log.contains("rc-fallback poll-failed"), "{log}");
        assert!(!log.contains("stall-killed"));
    }

    #[test]
    fn rc_watch_uses_finalize_limit_only_at_full_size() {
        use std::time::{Duration, Instant};
        let (send, fin) = (Duration::from_secs(600), Duration::from_secs(900));
        let t0 = Instant::now();
        let mut w = RcWatch::new(t0);
        w.observe(50, 100, t0);
        assert!(!w.stalled(t0 + Duration::from_secs(599), send, fin));
        assert!(w.stalled(t0 + Duration::from_secs(600), send, fin));
        w.observe(100, 100, t0 + Duration::from_secs(601)); // reached size: finalizing, timer restarts
        assert!(!w.stalled(t0 + Duration::from_secs(601 + 899), send, fin));
        assert!(w.stalled(t0 + Duration::from_secs(601 + 900), send, fin));
        w.observe(10, 100, t0 + Duration::from_secs(2000)); // new attempt: bytes dropped, back to send limit
        assert!(!w.stalled(t0 + Duration::from_secs(2599), send, fin));
        assert!(w.stalled(t0 + Duration::from_secs(2600), send, fin));
    }

    #[test]
    fn rc_stats_parse_and_loopback_only() {
        let s: RcStats = serde_json::from_str(r#"{"bytes":900,"totalBytes":100,"checks":1,"errors":2,"lastError":"boom","retryError":true,"elapsedTime":3.5,"extra":1,
            "transferring":[{"name":"a.mp4","bytes":40,"size":100,"percentage":40,"speed":1.5,"group":"g"}]}"#).unwrap();
        assert_eq!((s.bytes, s.errors, s.retry_error), (900, 2, true));
        assert_eq!(s.current("a.mp4").map(|t| t.bytes), Some(40));
        assert_eq!(s.current("other.mp4").map(|t| t.bytes), Some(40)); // sole transfer
        assert!(RcStats::default().current("x").is_none());
        let line = r#"{"level":"notice","msg":"Serving remote control on http://127.0.0.1:50631/","source":"rcserver/rcserver.go:124"}"#;
        assert_eq!(parse_rc_url(line).as_deref(), Some("http://127.0.0.1:50631/"));
        assert_eq!(parse_rc_url(&line.replace("127.0.0.1", "0.0.0.0")), None);
        assert_eq!(parse_rc_url("INFO: nothing"), None);
    }

    #[test]
    fn upload_progress_unique_never_exceeds_size_and_resets_with_attempt() {
        let mut p = UploadProgress::new(1000);
        assert_eq!(p.observe_unique(500), (50, Some("500 B / 1000 B".into())));
        assert_eq!(p.observe_unique(5000), (100, Some("1000 B / 1000 B".into())));
        // new attempt: text follows the attempt, percent never goes back
        assert_eq!(p.observe_unique(100), (100, Some("100 B / 1000 B".into())));
    }

    #[test]
    fn redact_masks_secret_values() {
        assert_eq!(redact("token=abc123 rest"), "token=*** rest");
        assert_eq!(redact("RCLONE_RC_PASS=sup3r"), "RCLONE_RC_PASS=***");
        assert_eq!(redact("authorization: Basic Zm9vOmJhcg=="), "authorization: ***");
        assert_eq!(redact("access_token=ya29.x"), "access_token=***");
        assert_eq!(redact(r#"{"token": "ya29.x", "a": 1}"#), r#"{"token": "***", "a": 1}"#);
        // non-secrets pass through
        assert_eq!(redact("Attempt 1/10 failed"), "Attempt 1/10 failed");
        assert_eq!(redact("passed the file"), "passed the file");
        assert_eq!(redact("secrets: none here"), "secrets: *** here");
    }

    #[test]
    fn important_stderr_filters_stats_spam() {
        assert!(!important_stderr(r#"{"level":"info","msg":"stats","stats":{"bytes":1}}"#));
        assert!(important_stderr("ERROR: Failed to copy: timeout"));
        assert!(important_stderr("Attempt 2/10 failed with 1 errors"));
        assert!(important_stderr("NOTICE: low level retry 1/10"));
        assert!(!important_stderr("INFO: Copied (new)"));
    }

    #[test]
    fn upload_log_rolls_keeping_recent_tail() {
        let dir = std::env::temp_dir().join(format!("ytcs-roll-{}", Uuid::new_v4()));
        fs::create_dir_all(&dir).unwrap();
        let path = dir.join("j.log");
        let mut content = String::new();
        for i in 0..100 {
            content.push_str(&format!("line-{i:04} {}\n", "x".repeat(90)));
        }
        fs::write(&path, &content).unwrap();
        roll_log_file(&path, 2000, 1000);
        let rolled = fs::read_to_string(&path).unwrap();
        assert!(rolled.len() <= 1000 + 104, "rolled to {}", rolled.len());
        assert!(rolled.contains("line-0099"), "tail must survive");
        assert!(!rolled.contains("line-0000"), "head must be dropped");
        assert!(rolled.starts_with("line-"), "cut at a line boundary");
        fs::remove_dir_all(&dir).unwrap();
    }

    #[test]
    fn upload_log_cleanup_keeps_newest_files() {
        let dir = std::env::temp_dir().join(format!("ytcs-clean-{}", Uuid::new_v4()));
        fs::create_dir_all(&dir).unwrap();
        for i in 0..25 {
            fs::write(dir.join(format!("job-{i:02}.log")), "x").unwrap();
        }
        cleanup_upload_logs(&dir);
        let names: Vec<_> = fs::read_dir(&dir).unwrap().flatten().map(|e| e.file_name().to_string_lossy().into_owned()).collect();
        assert_eq!(names.len(), UPLOAD_LOG_MAX_FILES, "{names:?}");
        assert!(!names.contains(&"job-00.log".to_string()), "oldest dropped: {names:?}");
        assert!(names.contains(&"job-24.log".to_string()), "newest kept: {names:?}");
        fs::remove_dir_all(&dir).unwrap();
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn upload_e2e_upload_log_records_attempts_events_and_redacts_secrets() {
        let u = upload_setup("hang_always", 3000).await;
        let err = u.m.upload_to_cloud(&u.job, &u.file).await.unwrap_err();
        let log = fs::read_to_string(u.m.data_dir.join("upload-logs").join("test.log")).unwrap();
        assert!(log.contains("=== upload start job=test"), "{log}");
        assert!(log.contains("attempt=1") && log.contains("attempt=2"), "{log}");
        assert!(log.contains("event=stall-auto-retry") && log.contains("stall-killed"), "{log}");
        assert!(log.contains("token=***") && log.contains("RCLONE_RC_PASS=***"), "{log}");
        assert!(!log.contains("FAKESECRET"), "secret leaked into job log: {log}");
        assert!(err.contains("--- upload log:") && err.contains("upload-logs/test.log"), "{err}");
        assert!(err.contains("stall-killed"), "log tail must be attached: {err}");
        assert!(!err.contains("FAKESECRET"), "secret leaked into job error: {err}");
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn upload_e2e_churn_at_100_percent_is_stall_killed() {
        // YTCL-135: rclone stats keep flowing with growing wire bytes (retransfers past
        // the file size) while the upload never finishes. The watchdog must fire on the
        // clamped byte counter instead of being kept alive by the inflating raw count.
        let u = upload_setup("churn100", 3000).await;
        let t = std::time::Instant::now();
        let err = u.m.upload_to_cloud(&u.job, &u.file).await.unwrap_err();
        assert!(err.starts_with(UPLOAD_STALL_PREFIX), "{err}");
        assert!(t.elapsed() < std::time::Duration::from_secs(30), "watchdog too slow: {:?}", t.elapsed());
        assert_eq!(u.count("copy "), 2, "exactly one retry, then give up; calls={:?}", u.calls());
        assert!(!u.pid_alive(1) && !u.pid_alive(2), "orphan rclone");
        let log = fs::read_to_string(u.m.data_dir.join("rclone-retry.log")).unwrap();
        assert!(log.contains("stall-killed"), "{log}");
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn upload_e2e_persistent_hang_errors_with_clear_message() {
        let u = upload_setup("hang_always", 3000).await;
        let t = std::time::Instant::now();
        let err = u.m.upload_to_cloud(&u.job, &u.file).await.unwrap_err();
        assert!(err.starts_with(UPLOAD_STALL_PREFIX), "{err}");
        assert!(err.contains("no progress") && err.contains("killed"), "{err}");
        // 2 attempts x 3s stall limit; generous ceiling so slow process spawn cannot flake
        assert!(t.elapsed() >= std::time::Duration::from_millis(5800), "fired early: {:?}", t.elapsed());
        assert!(t.elapsed() < std::time::Duration::from_secs(30), "fired late: {:?}", t.elapsed());
        assert_eq!(u.count("copy "), 2, "exactly one retry, then give up; calls={:?} err={err}", u.calls());
        assert!(!u.pid_alive(1) && !u.pid_alive(2), "orphan rclone");
        // job surfaces the error (same call run_job makes on Err)
        u.m.update_job("test", Some("error"), None, Some(JobStage::Code("failed")), None, Some(err.clone())).await;
        let job = u.m.get("test").await.unwrap();
        assert_eq!(job.status, "error");
        assert_eq!(job.error_phase.as_deref(), Some("upload"));
        assert_eq!(job.error.as_deref(), Some(err.as_str()));
    }

    #[tokio::test] async fn cloud_error_phase_download() { failure("downloading", "download").await; }
    #[tokio::test] async fn cloud_error_phase_upload() { failure("uploading", "upload").await; }
    #[tokio::test] async fn cloud_retry_keeps_percent() {
        let m = manager(); add(&m).await; phase(&m, "uploading", 42).await;
        assert!(m.mark_upload_retry("test", "retrying upload").await.is_some());
        phase(&m, "uploading", 20).await;
        let job = m.get("test").await.unwrap(); assert!(job.retrying); assert_eq!(job.phase_progress, 42);
        phase(&m, "uploading", 43).await; assert!(!m.get("test").await.unwrap().retrying);
        m.mark_upload_retry("test", "restart").await; phase(&m, "done", 100).await;
        assert!(!m.get("test").await.unwrap().retrying);
        fs::remove_dir_all(&m.data_dir).unwrap();
    }
    #[test] fn dump_translate_job_examples() {
        for (name, ocr_mode, gap, diarization, suggestions) in [
            ("ocr_translate_running", "auto", true, false, false),
            ("whisper_running", "off", false, false, false),
            ("gap_fill_off_diarization_on", "auto", false, true, false),
        ] {
            let mut s = JobConfigSnapshot::default();
            s.ocr_mode = ocr_mode.into();
            s.ocr_gap_fill_whisper = gap;
            s.use_speaker_diarization = diarization;
            s.ocr_suggestions = suggestions;
            let source = if ocr_mode == "off" { TranslationSource::Whisper } else { TranslationSource::Ocr };
            let mut state = TranslationState::from_source(&s, source);
            if source == TranslationSource::Whisper {
                state.observe(&TranslateEvent { progress: 45, stage_text: "Whisper chunk 1/1 (45%)".into(), stage_code: "recognizing", phase: "process", track: Some("whisper"), step: "transcription_complete", cue_end_ms: Some(900_000), total_duration_ms: Some(900_000), track_state: None, track_error: None });
                state.observe(&TranslateEvent { progress: 65, stage_text: "Translating chunk 1/1 (65%)".into(), stage_code: "translating", phase: "process", track: Some("translate"), step: "translation_complete", cue_end_ms: Some(320_000), total_duration_ms: Some(900_000), track_state: None, track_error: None });
            } else {
                state.observe(&TranslateEvent { progress: 40, stage_text: "Scanning Hardsub segment 1/2...".into(), stage_code: "recognizing", phase: "process", track: Some("ocr"), step: "ocr_complete", cue_end_ms: Some(490_000), total_duration_ms: Some(900_000), track_state: None, track_error: None });
                state.observe(&TranslateEvent { progress: 60, stage_text: "Translating OCR segment 1/2 (60%)...".into(), stage_code: "translating", phase: "process", track: Some("translate"), step: "translation_complete", cue_end_ms: Some(320_000), total_duration_ms: Some(900_000), track_state: None, track_error: None });
            }
            let mut job = fixture();
            job.kind = "translate".into();
            job.status = "downloading".into();
            job.progress = 60;
            job.stage_code = Some("translating".into());
            job.stage_text = "Translating...".into();
            job.phase = Some(state.phase);
            job.step = state.step;
            job.phases = Some(state.phases);
            job.tracks = Some(state.tracks);
            job.steps = Some(state.steps);
            job.providers = Some(state.providers);
            job.config_snapshot = Some(s);
            println!("{}: {}", name, serde_json::to_string_pretty(&job).unwrap());
        }
    }
    #[test] fn steps_snapshot_combinations() {
        let mut s = JobConfigSnapshot::default();
        s.ocr_mode = "auto".into();
        s.ocr_gap_fill_whisper = false; s.use_speaker_diarization = true; s.ocr_suggestions = false;
        assert_eq!(build_steps_and_providers(&s, TranslationSource::Ocr).0, ["download_video", "download_audio", "diarization", "ocr", "translate", "write_sub"]);

        s.use_speaker_diarization = false;
        assert_eq!(build_steps_and_providers(&s, TranslationSource::Ocr).0, ["download_video", "ocr", "translate", "write_sub"]);
        assert_eq!(build_steps_and_providers(&s, TranslationSource::Whisper).0, ["download_audio", "whisper", "translate", "write_sub"]);
        assert_eq!(build_steps_and_providers(&s, TranslationSource::YoutubeCc).0, ["translate", "write_sub"]);

        s.use_speaker_diarization = true; s.ocr_gap_fill_whisper = true; s.ocr_suggestions = true;
        s.ai_provider = "gemini".into(); s.ai_model = "gemini-2.5-flash".into(); s.whisper_model = "small".into();
        let (steps, providers) = build_steps_and_providers(&s, TranslationSource::Ocr);
        assert_eq!(steps, ["download_video", "download_audio", "diarization", "ocr", "gap_fill_whisper", "ocr_suggestions", "translate", "write_sub"]);
        assert_eq!(providers["ocr"], if cfg!(target_os = "macos") { "Apple Vision" } else { "PP-OCRv4" });
        assert_eq!(providers["translate"], "Gemini 2.5 (gemini-2.5-flash)");
        assert_eq!(providers["whisper"], "Whisper small");
        s.ai_model = "bad?key=secret".into();
        assert_eq!(build_steps_and_providers(&s, TranslationSource::Ocr).1["translate"], "gemini");
    }
    #[test] fn translation_before_ocr_is_clamped_and_catches_up() {
        let mut state = TranslationState::from_source(&JobConfigSnapshot::default(), TranslationSource::Ocr);
        let event = |track, ms| TranslateEvent { progress: 50, stage_text: String::new(), stage_code: "progress", phase: "process", track: Some(track), step: "progress", cue_end_ms: Some(ms), total_duration_ms: Some(1000), track_state: None, track_error: None };
        state.observe(&event("translate", 900));
        assert_eq!(state.tracks[0].processed_ms, 0);
        state.observe(&event("ocr", 500));
        assert_eq!(state.tracks[0].processed_ms, 500);
        state.observe(&event("ocr", 100));
        assert_eq!(state.tracks[0].processed_ms, 500);
        state.observe(&event("ocr", 950));
        assert_eq!(state.tracks[0].processed_ms, 900);
    }
    #[test] fn translation_snapshot_json_and_invariants() {
        let mut config = AppConfig::default();
        config.ocr_gap_fill_whisper = true;
        config.use_speaker_diarization = false;
        config.ocr_suggestions = true;
        config.ai_api_key = "secret-fixture".into();
        let mut snapshot = TranslationState::from_source(&JobConfigSnapshot::from(&config), TranslationSource::Ocr);
        let event = |phase, track, ms, duration| TranslateEvent {
            progress: 50, stage_text: String::new(), stage_code: "progress", phase,
            track: Some(track), step: "progress", cue_end_ms: Some(ms), total_duration_ms: duration,
            track_state: None, track_error: None,
        };
        snapshot.observe(&event("prepare", "ocr", 800, None));
        assert_eq!(snapshot.phases[0].status, "active");
        assert_eq!(snapshot.phases[1].status, "pending");
        assert_eq!(snapshot.tracks[0].total_ms, None);
        snapshot.observe(&event("process", "ocr", 100, Some(1000)));
        snapshot.observe(&event("process", "subtitle", 900, None));
        assert_eq!(snapshot.phases[0].status, "done");
        assert_eq!(snapshot.phases[1].status, "active");
        assert_eq!(snapshot.phases[2].status, "pending");
        assert_eq!(snapshot.tracks[0].processed_ms, 800);
        assert_eq!(snapshot.tracks[1].processed_ms, 800);
        let json = serde_json::to_value(&snapshot).unwrap();
        assert_eq!(json["phases"][0]["status"], "done");
        assert_eq!(json["phases"][1]["status"], "active");
        assert_eq!(json["tracks"][0]["processedMs"], 800);
        assert!(json["steps"].as_array().unwrap().contains(&serde_json::json!("gap_fill_whisper")));
        assert!(!json["steps"].as_array().unwrap().contains(&serde_json::json!("diarization")));
        assert!(!json.to_string().contains("secret-fixture"));
        let mut legacy = fixture();
        assert!(legacy.tracks.is_none());
        legacy.tracks = Some(snapshot.tracks);
        let restored: Job = serde_json::from_str(&serde_json::to_string(&legacy).unwrap()).unwrap();
        assert_eq!(restored.tracks.unwrap()[1].processed_ms, 800);
    }
    #[tokio::test] async fn translation_phase_and_tracks_are_monotonic() {
        let m = manager();
        let mut job = fixture();
        job.kind = "translate".into(); job.status = "downloading".into();
        let snapshot = JobConfigSnapshot::default();
        let state = TranslationState::from_source(&snapshot, TranslationSource::Ocr);
        job.config_snapshot = Some(snapshot);
        job.phase = Some(state.phase); job.phases = Some(state.phases); job.tracks = Some(state.tracks);
        job.steps = Some(state.steps); job.providers = Some(state.providers);
        m.inner.lock().await.jobs.push(job);
        let event = |phase, track, step, ms| TranslateEvent { progress: 30, stage_text: "legacy".into(), stage_code: step, phase, track, step, cue_end_ms: ms, total_duration_ms: Some(900_000), track_state: None, track_error: None };
        m.update_translation("test", event("prepare", None, "download_video", None)).await;
        let prep = m.get("test").await.unwrap();
        assert_eq!(prep.phase.as_deref(), Some("prepare"));
        assert_eq!(prep.phases.as_ref().unwrap()[0].status, "active");
        assert_eq!(prep.phases.as_ref().unwrap()[1].status, "pending");

        // Concurrent middle phase: OCR 490k/900k then translate 320k stays in "process", never marks recognition done.
        m.update_translation("test", event("process", Some("ocr"), "ocr_complete", Some(490_000))).await;
        m.update_translation("test", event("process", Some("translate"), "translation_complete", Some(320_000))).await;
        let mid = m.get("test").await.unwrap();
        assert_eq!(mid.phase.as_deref(), Some("process"));
        assert_eq!(mid.phases.as_ref().unwrap()[0].status, "done");
        assert_eq!(mid.phases.as_ref().unwrap()[1].status, "active");
        assert_eq!(mid.phases.as_ref().unwrap()[2].status, "pending");
        assert_eq!(mid.tracks.as_ref().unwrap()[0].processed_ms, 490_000);
        assert_eq!(mid.tracks.as_ref().unwrap()[1].processed_ms, 320_000);

        // Next OCR event & out-of-order prepare event must not regress phase.
        m.update_translation("test", event("process", Some("ocr"), "ocr_complete", Some(700_000))).await;
        m.update_translation("test", event("prepare", None, "prepare", None)).await;
        let next = m.get("test").await.unwrap();
        assert_eq!(next.phase.as_deref(), Some("process"));
        assert_eq!(next.step.as_deref(), Some("ocr_complete"));
        assert_eq!(next.tracks.as_ref().unwrap()[0].processed_ms, 700_000);
        assert_eq!(next.tracks.as_ref().unwrap()[1].processed_ms, 320_000);
        assert_eq!(next.phases.as_ref().unwrap()[1].status, "active");
        assert_eq!(next.phases.as_ref().unwrap()[2].status, "pending");

        // Only actual finalize moves to complete.
        m.update_translation("test", event("complete", None, "complete", Some(900_000))).await;
        let done = m.get("test").await.unwrap();
        assert_eq!(done.phase.as_deref(), Some("complete"));
        assert_eq!(done.phases.unwrap()[2].status, "done");
        fs::remove_dir_all(&m.data_dir).unwrap();
    }
    #[tokio::test] async fn production_whisper_single_track_and_not_clamped() {
        let m = manager();
        let mut cfg = AppConfig::default();
        cfg.ocr_mode = "off".into();
        cfg.ocr_gap_fill_whisper = true;
        cfg.ocr_suggestions = false;
        let snapshot = JobConfigSnapshot::from(&cfg);
        let state = TranslationState::for_job(&m.data_dir, "vid-w", &snapshot);
        assert_eq!(state.steps, ["download_audio", "whisper", "translate", "write_sub"]);
        assert!(!state.providers.contains_key("ocr"));
        assert!(state.providers.contains_key("whisper"));
        let mut job = fixture();
        job.kind = "translate".into(); job.status = "downloading".into();
        job.config_snapshot = Some(snapshot);
        job.phase = Some(state.phase); job.phases = Some(state.phases); job.tracks = Some(state.tracks);
        job.steps = Some(state.steps); job.providers = Some(state.providers);
        m.inner.lock().await.jobs.push(job);
        m.update_translation("test", TranslateEvent {
            progress: 40, stage_text: "Whisper chunk 1/1 (40%)".into(), stage_code: "recognizing",
            phase: "process", track: Some("whisper"), step: "transcription_complete",
            cue_end_ms: Some(900_000), total_duration_ms: None, track_state: None, track_error: None,
        }).await;
        let mid = m.get("test").await.unwrap();
        assert_eq!(mid.phase.as_deref(), Some("process"));
        assert_eq!(mid.tracks.as_ref().unwrap().len(), 1);
        assert_eq!(mid.tracks.as_ref().unwrap()[0].id, "whisper");
        // Recognition finished (900_000 raw), but translation hasn't finished yet -> processed_ms must NOT jump to 900_000!
        assert_eq!(mid.tracks.as_ref().unwrap()[0].processed_ms, 0);
        assert_eq!(mid.tracks.as_ref().unwrap()[0].total_ms, None);
        m.update_translation("test", TranslateEvent {
            progress: 70, stage_text: "Translating chunk 1/1 (70%)".into(), stage_code: "translating",
            phase: "process", track: Some("translate"), step: "translation_complete",
            cue_end_ms: Some(320_000), total_duration_ms: Some(900_000), track_state: None, track_error: None,
        }).await;
        let after = m.get("test").await.unwrap();
        assert_eq!(after.phase.as_deref(), Some("process"));
        assert_eq!(after.phases.as_ref().unwrap()[0].status, "done");
        assert_eq!(after.phases.as_ref().unwrap()[1].status, "active");
        assert_eq!(after.tracks.as_ref().unwrap().len(), 1);
        assert_eq!(after.tracks.as_ref().unwrap()[0].id, "whisper");
        assert_eq!(after.tracks.as_ref().unwrap()[0].processed_ms, 320_000);
        assert_eq!(after.tracks.as_ref().unwrap()[0].total_ms, Some(900_000));
        m.update_translation("test", TranslateEvent {
            progress: 100, stage_text: "Done".into(), stage_code: "done",
            phase: "complete", track: None, step: "complete",
            cue_end_ms: Some(900_000), total_duration_ms: Some(900_000), track_state: None, track_error: None,
        }).await;
        let done = m.get("test").await.unwrap();
        assert_eq!(done.tracks.as_ref().unwrap()[0].processed_ms, 900_000);
        assert!(done.phases.as_ref().unwrap().iter().all(|p| p.status == "done"));
        fs::remove_dir_all(&m.data_dir).unwrap();
    }
    #[tokio::test] async fn production_youtube_cc_runtime_fallback_not_clamped() {
        let m = manager();
        let snapshot = JobConfigSnapshot::default();
        let state = TranslationState::from_source(&snapshot, TranslationSource::Ocr);
        let mut job = fixture();
        job.kind = "translate".into(); job.status = "downloading".into();
        job.config_snapshot = Some(snapshot);
        job.phase = Some(state.phase); job.phases = Some(state.phases); job.tracks = Some(state.tracks);
        job.steps = Some(state.steps); job.providers = Some(state.providers);
        m.inner.lock().await.jobs.push(job);
        m.update_translation("test", TranslateEvent::stage(50, "extract", "preparing", "youtube_cc", "Using YouTube captions...")).await;
        m.update_translation("test", TranslateEvent {
            progress: 75, stage_text: "Translating batch 1/2 (75%)".into(), stage_code: "translating",
            phase: "translate", track: Some("translate"), step: "translation_complete",
            cue_end_ms: Some(420_000), total_duration_ms: None, track_state: None, track_error: None,
        }).await;
        let mid = m.get("test").await.unwrap();
        assert_eq!(mid.steps.as_ref().unwrap(), &["translate", "write_sub"]);
        assert!(!mid.providers.as_ref().unwrap().contains_key("ocr"));
        assert_eq!(mid.tracks.as_ref().unwrap()[0].id, "translate");
        assert_eq!(mid.tracks.as_ref().unwrap()[0].processed_ms, 420_000);
        fs::remove_dir_all(&m.data_dir).unwrap();
    }
    #[tokio::test] async fn production_analyzing_noise_and_cache_resume() {
        let m = manager();
        let mut cfg = AppConfig::default();
        cfg.ocr_mode = "ocr_only".into();
        cfg.ocr_gap_fill_whisper = false;
        cfg.use_speaker_diarization = true;
        cfg.ocr_suggestions = false;
        let snapshot = JobConfigSnapshot::from(&cfg);
        let state = TranslationState::for_job(&m.data_dir, "vid-n", &snapshot);
        assert_eq!(state.steps, ["download_video", "download_audio", "diarization", "ocr", "translate", "write_sub"]);
        let mut job = fixture();
        job.kind = "translate".into(); job.status = "downloading".into();
        job.config_snapshot = Some(snapshot);
        job.phase = Some(state.phase); job.phases = Some(state.phases); job.tracks = Some(state.tracks);
        job.steps = Some(state.steps); job.providers = Some(state.providers);
        m.inner.lock().await.jobs.push(job);
        // When ocrSuggestions is false, analyzing_noise is suppressed to recognizing.
        m.update_translation("test", TranslateEvent::stage(30, "extract", "analyzing_noise", "ocr_suggestions", "Analyzing...")).await;
        assert_eq!(m.get("test").await.unwrap().stage_code.as_deref(), Some("recognizing"));
        // Cache resume (raw whisper) keeps 1 track and completes cleanly.
        m.update_translation("test", TranslateEvent {
            progress: 50, stage_text: "Loaded cached transcription, resuming translation...".into(),
            stage_code: "preparing", phase: "extract", track: Some("ocr"), step: "cache_loaded",
            cue_end_ms: Some(450_000), total_duration_ms: None, track_state: None, track_error: None,
        }).await;
        m.update_translation("test", TranslateEvent {
            progress: 100, stage_text: "Done".into(), stage_code: "done",
            phase: "complete", track: None, step: "complete", cue_end_ms: Some(450_000), total_duration_ms: None,
            track_state: None, track_error: None,
        }).await;
        m.update_job("test", Some("done"), Some(100), Some(JobStage::Code("translate_done")), None, None).await;
        let done = m.get("test").await.unwrap();
        assert_eq!(done.status, "done");
        assert_eq!(done.phase.as_deref(), Some("complete"));
        assert_eq!(done.stage_code.as_deref(), Some("translate_done"));
        assert_eq!(done.tracks.as_ref().unwrap()[0].processed_ms, 450_000);
        assert_eq!(done.tracks.as_ref().unwrap()[0].total_ms, None);
        assert!(done.phases.unwrap().iter().all(|p| p.status == "done"));
        fs::remove_dir_all(&m.data_dir).unwrap();
    }
    #[test] fn pasted_url_video_id_and_subtitle_source_roundtrip() {
        let mut legacy = serde_json::to_value(fixture()).unwrap();
        legacy.as_object_mut().unwrap().remove("subtitleSource");
        let mut job: Job = serde_json::from_value(legacy).unwrap();
        assert!(job.subtitle_source.is_none());
        for url in ["https://www.youtube.com/watch?v=abcdefghijk&t=5", "https://youtu.be/abcdefghijk?t=5", "https://youtube.com/shorts/abcdefghijk", "https://youtube.com/live/abcdefghijk", "https://youtube.com/embed/abcdefghijk"] {
            job.url = url.into();
            assert_eq!(resolved_video_id(&job, None).as_deref(), Some("abcdefghijk"));
        }
        job.url = "https://youtube.com.evil.invalid/watch?v=abcdefghijk".into();
        assert!(resolved_video_id(&job, None).is_none());
        let info: DownloadInfo = serde_json::from_str(r#"{"id":"ABCDEFGHIJK"}"#).unwrap();
        assert_eq!(resolved_video_id(&job, Some(&info)).as_deref(), Some("ABCDEFGHIJK"));
        assert!(job.subtitle_source.is_none());
        assert!(serde_json::to_value(&job).unwrap()["subtitleSource"].is_null());
        for (source, expected) in [("youtube-cc", "youtube-cc"), ("youtube-cc-target", "youtube-cc-target"), ("hardsub-ocr", "ocr"), ("hardsub-ocr+whisper", "ocr"), ("whisper", "whisper")] {
            job.subtitle_source = subtitle_source(source);
            let restored: Job = serde_json::from_str(&serde_json::to_string(&job).unwrap()).unwrap();
            assert_eq!(restored.subtitle_source.as_deref(), Some(expected));
        }
        assert!(subtitle_source("unknown").is_none());
    }
    #[test] fn cloud_uses_snapshot_after_settings_change() {
        let mut old = AppConfig::default(); old.rclone_remote = "old:".into(); old.quality = "720".into();
        let mut job = fixture(); job.config_snapshot = Some(JobConfigSnapshot::from(&old));
        let mut current = old.clone(); current.rclone_remote = "new:".into(); current.quality = "1080".into();
        let got = execution_config(&job, &current); assert_eq!(got.rclone_remote, "old:"); assert_eq!(got.quality, "720");
        job.config_snapshot = None; let got = execution_config(&job, &current); assert_eq!(got.rclone_remote, "new:"); assert_eq!(got.quality, "1080");
    }
    #[test] fn job_snapshot_survives_jobs_json_roundtrip() {
        let mut job = fixture(); let mut config = AppConfig::default(); config.quality = "720".into();
        job.config_snapshot = Some(JobConfigSnapshot::from(&config));
        let raw = serde_json::to_string(&vec![job]).unwrap();
        let jobs: Vec<Job> = serde_json::from_str(&raw).unwrap(); assert_eq!(jobs[0].config_snapshot.as_ref().unwrap().quality, "720");
    }
    #[test] fn snapshot_provider_and_remote_redaction() {
        let mut config = AppConfig::default(); config.ai_provider = "gemini".into();
        config.ai_profiles.get_mut("gemini").unwrap().model = "chosen".into();
        config.ai_profiles.get_mut("openai").unwrap().model = "other".into();
        config.rclone_remote = "drive,token=secret:".into();
        let snapshot = JobConfigSnapshot::from(&config);
        assert_eq!(snapshot.ai_model, "chosen"); assert_eq!(snapshot.rclone_remote, "drive:");
        assert!(!serde_json::to_string(&snapshot).unwrap().contains("secret"));
        assert_eq!(safe_remote("drive{token=secret}:folder"), "drive:");
    }
    #[tokio::test] async fn cloud_phase_total_bytes_fixed() {
        let m = manager(); add(&m).await; phase(&m, "downloading", 10).await;
        let mut progress = DownloadProgress::default();
        progress.observe("[download] Destination: video");
        progress.observe("[download] 10% of 1.00MiB");
        m.set_phase_total("test", progress.total_bytes().unwrap()).await;
        m.set_phase_total("test", 999).await;
        assert_eq!(m.get("test").await.unwrap().phase_total_bytes, Some(1048576));
        phase(&m, "uploading", 0).await;
        let file = m.data_dir.join("sample"); fs::write(&file, [0u8; 123]).unwrap();
        m.set_phase_total("test", fs::metadata(file).unwrap().len()).await;
        m.set_phase_total("test", 999).await;
        assert_eq!(m.get("test").await.unwrap().phase_total_bytes, Some(123));
        fs::remove_dir_all(&m.data_dir).unwrap();
    }
    #[test] fn cloud_multi_stream_total_bytes() {
        let mut p = DownloadProgress::default();
        p.observe("[download] Downloading format 1 of 2"); p.observe("[download] Destination: video");
        p.observe("[download] 50% of 1.00MiB at 1MiB/s"); assert_eq!(p.total_bytes(), None);
        p.observe("[download] Destination: audio"); p.observe("[download] 50% of 500.00KiB");
        assert_eq!(p.total_bytes(), Some(1048576 + 512000));
    }
    #[tokio::test] async fn dump_cloud_job_examples() {
        let m = manager(); add(&m).await;
        phase(&m, "downloading", 30).await; println!("DOWNLOAD\n{}", serde_json::to_string_pretty(&m.get("test").await.unwrap()).unwrap());
        phase(&m, "uploading", 40).await; println!("UPLOAD\n{}", serde_json::to_string_pretty(&m.get("test").await.unwrap()).unwrap());
        m.mark_upload_retry("test", "retrying").await; println!("RETRY\n{}", serde_json::to_string_pretty(&m.get("test").await.unwrap()).unwrap());
        m.update_job("test", Some("error"), None, None, None, Some("upload failed".into())).await;
        println!("ERROR\n{}", serde_json::to_string_pretty(&m.get("test").await.unwrap()).unwrap());
        { let mut state = m.inner.lock().await; state.jobs[0] = fixture(); }
        phase(&m, "uploading", 40).await; let job = m.cancel("test").await.unwrap();
        println!("CANCEL\n{}", serde_json::to_string_pretty(&job).unwrap());
        fs::remove_dir_all(&m.data_dir).unwrap();
    }

    #[tokio::test(flavor = "current_thread")]
    async fn legacy_job_phase_cancel_and_snapshot() {
        let dir = std::env::temp_dir().join(format!("ytcs-phase-{}", Uuid::new_v4()));
        fs::create_dir_all(&dir).unwrap();
        let manager = JobManager::new(dir.clone(), dir.join("bin"));
        let job: Job = serde_json::from_value(serde_json::json!({
            "id":"legacy", "url":"https://example.invalid", "title":"test", "channelName":"",
            "timestamp":0, "quality":"720", "remote":"test:", "status":"queued", "progress":0,
            "stageText":"", "fileName":null, "error":null, "createdAt":"2026-01-01", "updatedAt":"2026-01-01"
        })).unwrap();
        assert!(job.config_snapshot.is_none());
        manager.inner.lock().await.jobs.push(job);
        manager.update_job("legacy", Some("downloading"), Some(30), None, None, None).await;
        manager.update_job("legacy", None, Some(10), None, None, None).await;
        assert_eq!(manager.get("legacy").await.unwrap().phase_progress, 30);
        manager.update_job("legacy", Some("uploading"), Some(20), None, None, None).await;
        let before = manager.cancel("legacy").await.unwrap();
        manager.update_job("legacy", Some("error"), Some(90), None, None, Some("late".into())).await;
        let after = manager.get("legacy").await.unwrap();
        assert_eq!(after.status, "cancelled");
        assert_eq!(after.phase.as_deref(), Some("upload"));
        assert_eq!(after.phase_progress, before.phase_progress);
        let mut config = AppConfig::default();
        config.ai_api_key = "secret-fixture".into();
        config.ai_base_url = "https://example.invalid/?token=secret-fixture".into();
        let snapshot = serde_json::to_string(&JobConfigSnapshot::from(&config)).unwrap();
        assert!(!snapshot.contains("secret-fixture"));
        assert!(!snapshot.contains("baseUrl"));
        fs::remove_dir_all(dir).unwrap();
    }

    #[tokio::test(flavor = "current_thread")]
    async fn retry_translation_preserves_job_and_target() {
        let dir = std::env::temp_dir().join(format!("ytcs-retry-test-{}", Uuid::new_v4()));
        fs::create_dir_all(&dir).unwrap();
        let manager = JobManager::new(dir.clone(), dir.join("bin"));
        let job: Job = serde_json::from_value(serde_json::json!({
            "id": "retry", "kind": "translate", "url": "https://example.invalid/video",
            "videoId": "fixture", "title": "Fixture", "channelName": "", "timestamp": 0,
            "quality": "Japanese", "remote": "", "status": "error", "progress": 1,
            "stageText": "Failed", "fileName": null, "error": "failed",
            "createdAt": "2026-01-01T00:00:00Z", "updatedAt": "2026-01-01T00:00:00Z"
        })).unwrap();
        {
            let mut state = manager.inner.lock().await;
            state.jobs.push(job.clone());
            state.translation_queue.insert(job.id.clone(), (AppConfig::default(), job.title.clone(), false));
        }
        let mut config = AppConfig::default();
        config.ai_provider = "ollama".into();
        fs::write(dir.join("config.json"), serde_json::to_vec(&config).unwrap()).unwrap();
        manager.inner.lock().await.running_jobs.insert(job.id.clone());
        assert!(manager.retry("retry", None).await.is_err());
        assert!(manager.get("retry").await.is_some());
        manager.inner.lock().await.running_jobs.remove(&job.id);
        let (events_tx, _) = tokio::sync::broadcast::channel(1);
        let (_, outcome_rx) = tokio::sync::watch::channel(None);
        manager.in_flight_translations.lock().unwrap().insert(
            "fixture::japanese".into(),
            InFlightTranslation {
                events_tx,
                outcome_rx,
                subscribers: 0,
                cancel_tx: None,
                run_id: None,
            },
        );
        assert!(manager.retry("retry", None).await.is_err());
        manager.in_flight_translations.lock().unwrap().remove("fixture::japanese");
        let result = manager.retry("retry", None).await.unwrap().unwrap();
        assert_ne!(result.id, job.id);
        assert_eq!(result.quality, "Japanese");
        assert_eq!(result.remote, "ollama");
        assert_eq!(result.status, "downloading");
        let jobs = manager.list().await;
        assert!(jobs.iter().all(|j| j.id != job.id));
        assert_eq!(jobs.iter().filter(|j| j.kind == "translate" && j.video_id == job.video_id).count(), 1);
        assert!(!manager.inner.lock().await.translation_queue.contains_key(&job.id));
        assert!(manager.retry("retry", None).await.is_err());
        let mut invalid = job;
        invalid.id = "invalid".into();
        invalid.video_id = None;
        manager.inner.lock().await.jobs.push(invalid);
        assert!(manager.retry("invalid", None).await.is_err());
        let saved = manager.get("invalid").await.unwrap();
        assert_eq!(saved.status, "error");
        assert_eq!(saved.error.as_deref(), Some("failed"));
        fs::remove_dir_all(dir).unwrap();
    }

    #[tokio::test]
    async fn b5c_translate_error_keeps_ocr_running_and_completing() {
        let m = manager();
        let snapshot = JobConfigSnapshot::default();
        let state = TranslationState::from_source(&snapshot, TranslationSource::Ocr);
        let mut job = fixture();
        job.kind = "translate".into();
        job.status = "downloading".into();
        job.config_snapshot = Some(snapshot);
        job.phase = Some(state.phase);
        job.phases = Some(state.phases);
        job.tracks = Some(state.tracks);
        job.steps = Some(state.steps);
        job.providers = Some(state.providers);
        m.inner.lock().await.jobs.push(job);

        m.update_translation("test", TranslateEvent {
            progress: 40, stage_text: "Scanning Hardsub segment 1/2...".into(),
            stage_code: "recognizing", phase: "process", track: Some("ocr"), step: "ocr_complete",
            cue_end_ms: Some(490_000), total_duration_ms: Some(900_000),
            track_state: None, track_error: None,
        }).await;
        m.update_translation("test", TranslateEvent {
            progress: 50, stage_text: "Translating OCR segment 1/2...".into(),
            stage_code: "translating", phase: "process", track: Some("translate"), step: "translation_complete",
            cue_end_ms: Some(320_000), total_duration_ms: Some(900_000),
            track_state: None, track_error: None,
        }).await;
        // Translate hits Gemini 429 while OCR still has segment 2 to scan.
        m.update_translation(
            "test",
            TranslateEvent::track_error(52, "translate", "HTTP 429: RESOURCE_EXHAUSTED", "Translation paused on error: HTTP 429"),
        ).await;
        let during_ocr = m.get("test").await.unwrap();
        let tr_during = during_ocr.tracks.as_ref().unwrap().iter().find(|t| t.id == "translate").unwrap();
        let ocr_during = during_ocr.tracks.as_ref().unwrap().iter().find(|t| t.id == "ocr").unwrap();
        assert_eq!(tr_during.state.as_deref(), Some("error"));
        assert_eq!(tr_during.error.as_ref().unwrap().code, "http_429");
        assert_eq!(tr_during.processed_ms, 320_000);
        assert_eq!(ocr_during.state.as_deref(), Some("running"));

        // OCR finishes segment 2 -> OCR track advances to 900_000 and becomes "done".
        m.update_translation("test", TranslateEvent {
            progress: 90, stage_text: "Scanning Hardsub segment 2/2...".into(),
            stage_code: "recognizing", phase: "process", track: Some("ocr"), step: "ocr_complete",
            cue_end_ms: Some(900_000), total_duration_ms: Some(900_000),
            track_state: None, track_error: None,
        }).await;
        m.update_translation("test", TranslateEvent::track_done(95, "ocr", &[], Some(900_000))).await;
        m.mark_translation_track_error_if_unset("test", "HTTP 429: RESOURCE_EXHAUSTED").await;
        m.update_job("test", Some("error"), None, Some(JobStage::Code("failed")), None, Some("HTTP 429: RESOURCE_EXHAUSTED".into())).await;

        let final_job = m.get("test").await.unwrap();
        println!("B5C_SINGLE_TRACK_ERROR\n{}", serde_json::to_string_pretty(&final_job).unwrap());
        let ocr = final_job.tracks.as_ref().unwrap().iter().find(|t| t.id == "ocr").unwrap();
        let tr = final_job.tracks.as_ref().unwrap().iter().find(|t| t.id == "translate").unwrap();
        assert_eq!(final_job.status, "error");
        assert_eq!(ocr.state.as_deref(), Some("done"));
        assert_eq!(ocr.processed_ms, 900_000);
        assert!(ocr.error.is_none());
        assert_eq!(tr.state.as_deref(), Some("error"));
        assert_eq!(tr.processed_ms, 320_000);
        assert_eq!(tr.error.as_ref().unwrap().code, "http_429");
        fs::remove_dir_all(&m.data_dir).unwrap();
    }

    #[tokio::test]
    async fn b5c_ocr_error_holds_translate_waiting() {
        let m = manager();
        let snapshot = JobConfigSnapshot::default();
        let state = TranslationState::from_source(&snapshot, TranslationSource::Ocr);
        let mut job = fixture();
        job.kind = "translate".into();
        job.status = "downloading".into();
        job.config_snapshot = Some(snapshot);
        job.phase = Some(state.phase);
        job.phases = Some(state.phases);
        job.tracks = Some(state.tracks);
        job.steps = Some(state.steps);
        job.providers = Some(state.providers);
        m.inner.lock().await.jobs.push(job);

        m.update_translation("test", TranslateEvent {
            progress: 40, stage_text: "Scanning Hardsub segment 1/2...".into(),
            stage_code: "recognizing", phase: "process", track: Some("ocr"), step: "ocr_complete",
            cue_end_ms: Some(490_000), total_duration_ms: Some(900_000),
            track_state: None, track_error: None,
        }).await;
        m.update_translation("test", TranslateEvent {
            progress: 50, stage_text: "Translating OCR segment 1/2...".into(),
            stage_code: "translating", phase: "process", track: Some("translate"), step: "translation_complete",
            cue_end_ms: Some(320_000), total_duration_ms: Some(900_000),
            track_state: None, track_error: None,
        }).await;
        // OCR fails on missing frames -> OCR error, Translate stays "waiting".
        m.update_translation(
            "test",
            TranslateEvent::track_error(60, "ocr", "Failed to extract video frames with ffmpeg", "Failed to extract video frames with ffmpeg"),
        ).await;
        m.update_translation("test", TranslateEvent::track_waiting(60, "translate")).await;
        m.update_job("test", Some("error"), None, Some(JobStage::Code("failed")), None, Some("Failed to extract video frames with ffmpeg".into())).await;

        let failed = m.get("test").await.unwrap();
        let ocr = failed.tracks.as_ref().unwrap().iter().find(|t| t.id == "ocr").unwrap();
        let tr = failed.tracks.as_ref().unwrap().iter().find(|t| t.id == "translate").unwrap();
        assert_eq!(ocr.state.as_deref(), Some("error"));
        assert_eq!(ocr.error.as_ref().unwrap().code, "missing_frames");
        assert_eq!(ocr.processed_ms, 490_000);
        assert_eq!(tr.state.as_deref(), Some("waiting"));
        assert_eq!(tr.processed_ms, 320_000);
        assert!(tr.error.is_none());
        fs::remove_dir_all(&m.data_dir).unwrap();
    }

    #[tokio::test(flavor = "current_thread")]
    async fn b5c_retry_by_track_preserves_other_track_and_reloads_config() {
        let dir = std::env::temp_dir().join(format!("ytcs-b5c-retry-{}", Uuid::new_v4()));
        fs::create_dir_all(&dir).unwrap();
        let manager = JobManager::new(dir.clone(), dir.join("bin"));
        let job: Job = serde_json::from_value(serde_json::json!({
            "id": "job-b5c",
            "kind": "translate",
            "url": "https://example.invalid/video",
            "videoId": "vid-b5c",
            "title": "B5c Fixture",
            "channelName": "",
            "timestamp": 0,
            "quality": "Vietnamese",
            "remote": "gemini",
            "status": "error",
            "progress": 65,
            "stageText": "",
            "stageCode": "failed",
            "tracks": [
                { "id": "ocr", "processedMs": 900_000, "totalMs": 900_000, "state": "done" },
                { "id": "translate", "processedMs": 320_000, "totalMs": 900_000, "state": "error", "error": { "code": "http_429", "message": "HTTP 429" } }
            ],
            "fileName": null,
            "error": "HTTP 429",
            "createdAt": "2026-01-01T00:00:00Z",
            "updatedAt": "2026-01-01T00:00:00Z"
        })).unwrap();
        manager.inner.lock().await.jobs.push(job.clone());

        let mut cfg = AppConfig::default();
        cfg.ai_provider = "openai".into();
        fs::write(dir.join("config.json"), serde_json::to_vec(&cfg).unwrap()).unwrap();

        assert!(manager.retry("job-b5c", Some("invalid")).await.is_err());

        let retried = manager.retry("job-b5c", Some("translate")).await.unwrap().unwrap();
        println!("B5C_RETRY_TRANSLATE\n{}", serde_json::to_string_pretty(&retried).unwrap());
        assert_ne!(retried.id, job.id);
        assert_eq!(retried.remote, "openai");
        let ocr = retried.tracks.as_ref().unwrap().iter().find(|t| t.id == "ocr").unwrap();
        let tr = retried.tracks.as_ref().unwrap().iter().find(|t| t.id == "translate").unwrap();
        assert_eq!(ocr.processed_ms, 900_000);
        assert_eq!(ocr.state.as_deref(), Some("done"));
        assert_eq!(tr.processed_ms, 320_000);
        assert_eq!(tr.state.as_deref(), Some("running"));
        assert!(tr.error.is_none());

        // Cancel active retried job and test retrying OCR track.
        let _ = manager.cancel(&retried.id).await;
        tokio::time::timeout(std::time::Duration::from_secs(5), async {
            loop {
                let running = manager.inner.lock().await.running_jobs.contains(&retried.id);
                let cancelling = manager.in_flight_translations.lock().unwrap()
                    .get("vid-b5c::vietnamese").is_some_and(|entry| entry.cancel_tx.is_none());
                if !running && !cancelling { break; }
                tokio::task::yield_now().await;
            }
        }).await.unwrap();
        let ocr_retried = manager.retry(&retried.id, Some("ocr")).await.unwrap().unwrap();
        let ocr2 = ocr_retried.tracks.as_ref().unwrap().iter().find(|t| t.id == "ocr").unwrap();
        let tr2 = ocr_retried.tracks.as_ref().unwrap().iter().find(|t| t.id == "translate").unwrap();
        assert_eq!(ocr2.state.as_deref(), Some("running"));
        assert_eq!(ocr2.processed_ms, 900_000);
        assert_eq!(tr2.state.as_deref(), Some("waiting"));
        assert_eq!(tr2.processed_ms, 320_000);
        let _ = manager.cancel(&ocr_retried.id).await;
        fs::remove_dir_all(dir).unwrap();
    }

    #[tokio::test]
    async fn b5c_cancel_records_both_tracks_and_ignores_late_updates() {
        let m = manager();
        let snapshot = JobConfigSnapshot::default();
        let state = TranslationState::from_source(&snapshot, TranslationSource::Ocr);
        let mut job = fixture();
        job.kind = "translate".into();
        job.status = "downloading".into();
        job.config_snapshot = Some(snapshot);
        job.phase = Some(state.phase);
        job.phases = Some(state.phases);
        job.tracks = Some(state.tracks);
        job.steps = Some(state.steps);
        job.providers = Some(state.providers);
        m.inner.lock().await.jobs.push(job);

        m.update_translation("test", TranslateEvent {
            progress: 45, stage_text: "OCR".into(), stage_code: "recognizing",
            phase: "process", track: Some("ocr"), step: "ocr_complete",
            cue_end_ms: Some(490_000), total_duration_ms: Some(900_000),
            track_state: None, track_error: None,
        }).await;
        m.update_translation("test", TranslateEvent {
            progress: 55, stage_text: "Translate".into(), stage_code: "translating",
            phase: "process", track: Some("translate"), step: "translation_complete",
            cue_end_ms: Some(320_000), total_duration_ms: Some(900_000),
            track_state: None, track_error: None,
        }).await;

        let cancelled = m.cancel("test").await.unwrap();
        println!("B5C_CANCEL\n{}", serde_json::to_string_pretty(&cancelled).unwrap());
        assert_eq!(cancelled.status, "cancelled");
        assert_eq!(cancelled.stage_code.as_deref(), Some("cancelled"));
        let ocr = cancelled.tracks.as_ref().unwrap().iter().find(|t| t.id == "ocr").unwrap();
        let tr = cancelled.tracks.as_ref().unwrap().iter().find(|t| t.id == "translate").unwrap();
        assert_eq!(ocr.processed_ms, 490_000);
        assert_eq!(ocr.total_ms, Some(900_000));
        assert_eq!(ocr.state.as_deref(), Some("cancelled"));
        assert_eq!(tr.processed_ms, 320_000);
        assert_eq!(tr.total_ms, Some(900_000));
        assert_eq!(tr.state.as_deref(), Some("cancelled"));

        // Late updates after cancel must be ignored.
        m.update_translation("test", TranslateEvent {
            progress: 80, stage_text: "Late OCR".into(), stage_code: "recognizing",
            phase: "process", track: Some("ocr"), step: "ocr_complete",
            cue_end_ms: Some(850_000), total_duration_ms: Some(900_000),
            track_state: None, track_error: None,
        }).await;
        m.update_translation("test", TranslateEvent {
            progress: 85, stage_text: "Late Translate".into(), stage_code: "translating",
            phase: "process", track: Some("translate"), step: "translation_complete",
            cue_end_ms: Some(700_000), total_duration_ms: Some(900_000),
            track_state: None, track_error: None,
        }).await;
        m.update_job("test", Some("error"), Some(99), Some(JobStage::Code("failed")), None, Some("late error".into())).await;

        let after_late = m.get("test").await.unwrap();
        assert_eq!(after_late.status, "cancelled");
        assert!(after_late.error.is_none());
        let ocr_after = after_late.tracks.as_ref().unwrap().iter().find(|t| t.id == "ocr").unwrap();
        let tr_after = after_late.tracks.as_ref().unwrap().iter().find(|t| t.id == "translate").unwrap();
        assert_eq!(ocr_after.processed_ms, 490_000);
        assert_eq!(tr_after.processed_ms, 320_000);
        fs::remove_dir_all(&m.data_dir).unwrap();
    }

    #[test]
    fn ytdlp_real_hls_progress_and_weights() {
        let mut p = DownloadProgress::default();
        p.set_metadata(&serde_json::json!({"duration": 100, "requested_formats": [{"tbr": 900}, {"tbr": 100}]}));
        assert_eq!(p.total_bytes(), Some(12_500_000));
        p.observe("[info] master: Downloading 1 format(s): 530+aud1-English");
        assert_eq!(p.total(), 2);
        p.observe("[download] Destination: video");
        assert_eq!(p.observe("[download]  99.5% of ~  26.25MiB at    1.74MiB/s ETA 00:01 (frag 99/100)"), Some(89));
        assert_eq!(p.observe("[download] 100.0% of ~  26.39MiB at    1.69MiB/s ETA 00:01 (frag 101/100)"), Some(89));
        assert_eq!(p.observe("[download] 100% of   26.39MiB in 00:00:18 at 1.45MiB/s"), Some(90));
        p.observe("[download] Destination: audio");
        assert_eq!(p.observe("[download]   0.5% of ~ 121.52KiB at    260.73B/s ETA Unknown (frag 1/101)"), Some(90));
        assert_eq!(p.step(), 2);
        assert!(!p.speed_text.as_ref().unwrap().contains("Unknown"));
        assert_eq!(p.observe("[download] 100% of   11.57MiB in 00:00:11 at 1.00MiB/s"), Some(100));
        let mut unknown = DownloadProgress::default();
        unknown.observe("[download] Destination: video");
        assert_eq!(unknown.observe("[download] 100.0% of ~  26.39MiB at    1.69MiB/s ETA 00:01 (frag 101/100)"), Some(99));
        assert_eq!(unknown.observe("[download] 100% of   26.39MiB in 00:00:18 at 1.45MiB/s"), Some(100));
    }

    #[test]
    fn ytdlp_hls_progress_corrects_underestimated_total() {
        let mut p = DownloadProgress::default();
        p.set_metadata(&serde_json::json!({"filesize_approx": 1_000_000}));
        p.observe("[download] Destination: video");
        assert_eq!(p.observe("[download]   6.0% of ~  26.30MiB at    1.45MiB/s ETA Unknown (frag 7/100)"), Some(7));
        let estimate = p.downloaded * 100 / 7;
        assert!(estimate >= p.downloaded);
        assert_eq!(p.size_text, Some(format!("{} / ~{}", format_bytes(p.downloaded), format_bytes(estimate))));
        assert_eq!(p.observe("[download]   0.1% of ~  13.26MiB at    5.47KiB/s ETA Unknown (frag 1/100)"), Some(7));
        assert_eq!(p.observe("[download] 100.0% of ~  26.39MiB at    1.69MiB/s ETA 00:01 (frag 101/100)"), Some(99));
    }

    #[test]
    fn ytdlp_two_streams_progress_is_monotonic() {
        let mut progress = DownloadProgress::default();
        for line in [
            "[download] Downloading format 1 of 2",
            "[download] Destination: video.mp4",
            "[download]  25.0% of 1.00MiB at 1.00MiB/s",
            "[download]  99.0% of 1.00MiB at 1.00MiB/s",
            "[download] 100% of 1.00MiB",
            "[download] Destination: audio.m4a",
            "[download]  50.0% of 500.00KiB at 500.00KiB/s",
            "[download] 100% of 500.00KiB",
        ] {
            if let Some(pct) = progress.observe(line) {
                assert!(pct >= progress.overall.unwrap_or(0));
            }
        }
        assert_eq!(progress.total(), 2);
        assert_eq!(progress.overall, Some(100));
        assert_eq!(progress.step(), 2);
    }

    #[test]
    fn ytdlp_single_stream_behavior_is_unchanged() {
        let mut progress = DownloadProgress::default();
        assert_eq!(progress.observe("[download] 25.0% of 1.00MiB"), Some(25));
        assert_eq!(progress.observe("[download] 75.0% of 1.00MiB"), Some(75));
        assert_eq!(progress.observe("[download] 100% of 1.00MiB"), Some(100));
        assert_eq!(progress.total(), 1);
    }

    #[test]
    fn rclone_json_restart_does_not_decrease_percent() {
        let mut progress = UploadProgress::new(100);
        let first = serde_json::json!({"msg":"Transferred","stats":{"bytes":50,"totalBytes":100,"bytesPerSecond":10}}).to_string();
        let restart = serde_json::json!({"msg":"Transferred","stats":{"bytes":25,"totalBytes":200,"bytesPerSecond":5}}).to_string();
        assert_eq!(progress.observe(&first).unwrap().0, 50);
        assert_eq!(progress.observe(&restart).unwrap().0, 50);
    }

    #[test]
    fn upload_progress_clamps_retransfer_bytes_to_total() {
        let mut progress = UploadProgress::new(1024);
        let line = |bytes: u64| {
            serde_json::json!({"msg":"Transferred","stats":{"bytes":bytes,"totalBytes":1024,"bytesPerSecond":10}}).to_string()
        };
        let (pct, size, _) = progress.observe(&line(512)).unwrap();
        assert_eq!((pct, size.unwrap().as_str()), (50, "512 B / 1.00 KiB"));
        // wire bytes past the file size (retransfers): transferred must not exceed total
        let (pct, size, _) = progress.observe(&line(2048)).unwrap();
        assert_eq!((pct, size.unwrap().as_str()), (100, "1.00 KiB / 1.00 KiB"));
        let (pct, size, _) = progress.observe(&line(4096)).unwrap();
        assert_eq!((pct, size.unwrap().as_str()), (100, "1.00 KiB / 1.00 KiB"));
    }

    #[test]
    fn stall_watch_tracks_byte_advance_only() {
        use std::time::{Duration, Instant};
        let t0 = Instant::now();
        let lim = Duration::from_secs(600);
        let mut w = StallWatch::new(t0);
        w.observe(100, t0 + Duration::from_secs(300));
        assert!(!w.stalled(t0 + Duration::from_secs(800), lim));
        w.observe(100, t0 + Duration::from_secs(850)); // same bytes: no reset
        assert!(w.stalled(t0 + Duration::from_secs(900), lim));
        w.observe(101, t0 + Duration::from_secs(900));
        assert!(!w.stalled(t0 + Duration::from_secs(901), lim));
    }

    #[test]
    fn rclone_text_stats_are_supported_as_fallback() {
        assert_eq!(
            parse_rclone_progress("INFO: Transferred: 25.00 MiB / 100.00 MiB, 25%, 10.00 MiB/s, ETA 8s"),
            Some((25 << 20, 100 << 20, Some("10.00 MiB/s · ETA 8s".into())))
        );
    }

    #[tokio::test]
    async fn cloud_error_phase_subtitle() {
        let m = manager();
        add(&m).await;
        m.enter_cloud_phase("test", "subtitle", "2/3", JobStage::Code("checking_sub_lang")).await;
        m.update_job("test", Some("error"), None, None, None, Some("sub error".into())).await;
        let job = m.get("test").await.unwrap();
        assert_eq!(job.error_phase.as_deref(), Some("subtitle"));
        assert_eq!(job.step.as_deref(), Some("2/3"));
        fs::remove_dir_all(&m.data_dir).unwrap();
    }

    #[tokio::test]
    async fn cloud_subtitle_phase_resets_phase_progress() {
        let m = manager();
        add(&m).await;
        phase(&m, "downloading", 100).await;
        m.update_job_stats("test", Some("100 MB / 100 MB".into()), Some("10 MB/s".into()), None, None).await;
        m.enter_cloud_phase("test", "subtitle", "2/3", JobStage::Code("checking_sub_lang")).await;
        let mid = m.get("test").await.unwrap();
        assert_eq!(mid.phase.as_deref(), Some("subtitle"));
        assert_eq!(mid.phase_progress, 0);
        assert_eq!(mid.progress, 0);
        assert!(mid.size_text.is_none());
        assert!(mid.speed_text.is_none());

        let ev = TranslateEvent::stage(45, "process", "translating", "translate", "Translating batch 2/5 (45%)");
        m.update_cloud_subtitle_progress("test", &ev).await;
        let after = m.get("test").await.unwrap();
        assert_eq!(after.phase.as_deref(), Some("subtitle"));
        assert_eq!(after.phase_progress, 45);
        assert_eq!(after.stage_code.as_deref(), Some("sub_translating"));
        assert_eq!(after.stage_text, "Translating batch 2/5 (45%)");
        fs::remove_dir_all(&m.data_dir).unwrap();
    }

    #[test]
    fn load_history_preserves_subtitle_error_phase() {
        let dir = std::env::temp_dir().join(format!("ytcs-hist-sub-{}", Uuid::new_v4()));
        fs::create_dir_all(&dir).unwrap();
        let mut job = fixture();
        job.status = "downloading".into();
        job.phase = Some("subtitle".into());
        job.step = Some("2/3".into());
        fs::write(JobManager::jobs_path(&dir), serde_json::to_string(&vec![job]).unwrap()).unwrap();
        let loaded = JobManager::load_history(&dir);
        assert_eq!(loaded.len(), 1);
        assert_eq!(loaded[0].status, "error");
        assert_eq!(loaded[0].error_phase.as_deref(), Some("subtitle"));
        fs::remove_dir_all(&dir).unwrap();
    }

    #[tokio::test]
    async fn retry_with_mode_resets_transient_phase_fields() {
        let m = manager();
        let temp_dir = m.data_dir.join("tmp");
        let job_dir = temp_dir.join("test");
        fs::create_dir_all(&job_dir).unwrap();
        fs::write(job_dir.join("video.mp4"), b"mp4").unwrap();
        fs::write(
            m.data_dir.join("config.json"),
            serde_json::to_string(&AppConfig { temp_dir: temp_dir.to_string_lossy().into(), ..AppConfig::default() }).unwrap(),
        ).unwrap();

        {
            let mut state = m.inner.lock().await;
            let mut j = fixture();
            j.status = "error".into();
            j.phase = Some("upload".into());
            j.step = Some("3/3".into());
            j.phase_progress = 61;
            j.phase_total_bytes = Some(1024);
            j.retrying = true;
            j.error_phase = Some("upload".into());
            j.file_name = Some("video.mp4".into());
            j.size_text = Some("600 B / 1 KB".into());
            j.speed_text = Some("10 KB/s".into());
            j.stage_text = "stale".into();
            state.jobs.push(j);
        }

        let retried = m.retry_with_mode("test", None, Some(SubtitleEmbedMode::Always)).await.unwrap().unwrap();
        assert_eq!(retried.subtitle_mode, Some(SubtitleEmbedMode::Always));
        assert!(retried.phase.is_none());
        assert!(retried.step.is_none());
        assert_eq!(retried.phase_progress, 0);
        assert!(retried.phase_total_bytes.is_none());
        assert!(!retried.retrying);
        assert!(retried.error_phase.is_none());
        assert!(retried.size_text.is_none());
        assert!(retried.speed_text.is_none());
        assert!(retried.stage_text.is_empty());
        fs::remove_dir_all(&m.data_dir).unwrap();
    }

    #[tokio::test]
    async fn waiting_events_report_other_active_track_for_translate_and_cloud() {
        for cloud in [false, true] {
            let m = manager();
            let mut job = fixture();
            job.kind = if cloud { "cloud" } else { "translate" }.into();
            job.status = "downloading".into();
            job.steps = Some(vec!["ocr".into(), "translate".into()]);
            m.inner.lock().await.jobs.push(job);
            let mut ocr = TranslateEvent::stage(20, "process", "recognizing", "ocr", "Scanning...");
            ocr.track = Some("ocr");
            let mut translate = TranslateEvent::stage(30, "process", "translating", "translate", "Translating...");
            translate.track = Some("translate");
            let events = [ocr, translate, TranslateEvent::track_waiting(40, "ocr")];
            for event in events {
                if cloud { m.update_cloud_subtitle_progress("test", &event).await; }
                else { m.update_translation("test", event).await; }
            }
            let job = m.get("test").await.unwrap();
            assert_eq!(job.stage_code.as_deref(), Some(if cloud { "sub_translating" } else { "translating" }));
            assert_eq!(job.stage_text, "Translating...");
            fs::remove_dir_all(&m.data_dir).unwrap();
        }
    }

    #[test]
    fn translate_event_maps_to_cloud_subtitle_stage_code() {
        let ocr = TranslateEvent::stage(20, "process", "recognizing", "ocr", "");
        let whisper = TranslateEvent::stage(30, "process", "recognizing", "whisper", "");
        let tr = TranslateEvent::stage(60, "process", "translating", "translate", "");
        let prep = TranslateEvent::stage(5, "prepare", "preparing", "prepare", "");
        assert_eq!(map_translate_event_to_cloud_stage(&ocr), "sub_ocr");
        assert_eq!(map_translate_event_to_cloud_stage(&whisper), "sub_whisper");
        assert_eq!(map_translate_event_to_cloud_stage(&tr), "sub_translating");
        assert_eq!(map_translate_event_to_cloud_stage(&prep), "sub_preparing");
    }
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct EnqueueRequest {
    pub url: String,
    pub video_id: Option<String>,
    pub title: Option<String>,
    pub channel_name: Option<String>,
    /// YouTube channel ID (`UC...`): stable folder key. Absent in old clients.
    #[serde(default)]
    pub channel_id: Option<String>,
    pub timestamp: Option<u64>,
    pub quality: Option<String>,
    #[serde(default)]
    pub subtitle_mode: Option<SubtitleEmbedMode>,
}

fn is_active(status: &str) -> bool {
    matches!(status, "queued" | "downloading" | "uploading")
}

const UNKNOWN_CHANNEL_FOLDER: &str = "Unknown channel";

fn channel_map_path(data_dir: &Path) -> PathBuf {
    data_dir.join("channel_folders.json")
}

fn load_channel_map(data_dir: &Path) -> HashMap<String, String> {
    fs::read(channel_map_path(data_dir))
        .ok()
        .and_then(|b| serde_json::from_slice(&b).ok())
        .unwrap_or_default()
}

/// Pick folder. Known `channel_id` -> remembered folder (survives renames). Else first usable
/// candidate name (collab suffix stripped), remembered under `channel_id`. Else `Unknown channel`.
/// Returns (folder, display name, map changed); folder `None` = nothing usable.
fn pick_channel_folder(
    map: &mut HashMap<String, String>,
    channel_id: Option<&str>,
    candidates: &[Option<&str>],
) -> (Option<String>, Option<String>, bool) {
    if let Some(folder) = channel_id.and_then(|i| map.get(i)).filter(|f| !f.is_empty()) {
        return (Some(folder.clone()), None, false);
    }
    for c in candidates.iter().flatten() {
        let name = normalize_channel_name(c);
        let folder = sanitize_folder_name(&name);
        if folder.is_empty() {
            continue;
        }
        let dirty = channel_id.is_some_and(|i| map.insert(i.to_string(), folder.clone()).as_deref() != Some(&folder));
        return (Some(folder), Some(name), dirty);
    }
    (None, None, false)
}

struct ChannelResolution {
    remote: String,
    /// Name to store on the job (None = keep as is).
    name: Option<String>,
    channel_id: Option<String>,
    /// false => fell back to "Unknown channel".
    known: bool,
}

/// Upload target. Grouping on => always a channel subfolder, never the root.
/// Name sources: yt-dlp `channel` -> `uploader` -> extension name.
fn resolve_job_channel(
    data_dir: &Path,
    base: &str,
    group_by_channel: bool,
    job_name: &str,
    job_channel_id: Option<&str>,
    info: Option<&DownloadInfo>,
) -> ChannelResolution {
    let channel_id = job_channel_id
        .or_else(|| info.and_then(|i| i.channel_id.as_deref()))
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(String::from);
    if !group_by_channel {
        return ChannelResolution { remote: join_remote(base, ""), name: None, channel_id, known: true };
    }
    let mut map = load_channel_map(data_dir);
    let (folder, name, dirty) = pick_channel_folder(
        &mut map,
        channel_id.as_deref(),
        &[
            info.and_then(|i| i.channel.as_deref()),
            info.and_then(|i| i.uploader.as_deref()),
            Some(job_name),
        ],
    );
    if dirty {
        if let Ok(b) = serde_json::to_vec_pretty(&map) {
            let _ = fs::write(channel_map_path(data_dir), b);
        }
    }
    let known = folder.is_some();
    let folder = folder.unwrap_or_else(|| UNKNOWN_CHANNEL_FOLDER.to_string());
    ChannelResolution { remote: join_remote(base, &folder), name, channel_id, known }
}

/// Collab videos show "X và 5 người khác" / "X and 5 more": keep primary channel "X".
/// ponytail: suffix match only (VN/EN); upgrade path = resolve via yt-dlp `channel_id`.
fn normalize_channel_name(name: &str) -> String {
    let t: Vec<&str> = name.split_whitespace().collect();
    let low: Vec<String> = t.iter().map(|w| w.to_lowercase()).collect();
    let is_n = |s: &str| !s.is_empty() && s.chars().all(|c| c.is_ascii_digit());
    let n = t.len();
    let mut keep = n;
    if n >= 4
        && low[n - 4] == "và"
        && is_n(&low[n - 3])
        && matches!(low[n - 2].as_str(), "người" | "kênh")
        && low[n - 1] == "khác"
    {
        keep = n - 4;
    } else if n >= 3
        && matches!(low[n - 3].as_str(), "and" | "&")
        && is_n(&low[n - 2])
        && matches!(low[n - 1].as_str(), "more" | "others" | "other")
    {
        keep = n - 3;
    }
    if keep == 0 {
        return name.split_whitespace().collect::<Vec<_>>().join(" ");
    }
    t[..keep].join(" ")
}

#[cfg(test)]
mod channel_name_tests {
    use super::normalize_channel_name as nc;
    use super::*;
    fn tmp() -> PathBuf {
        let d = std::env::temp_dir().join(format!("ytcs-chan-{}", Uuid::new_v4()));
        fs::create_dir_all(&d).unwrap();
        d
    }
    fn info(j: &str) -> DownloadInfo { serde_json::from_str(j).unwrap() }
    const BASE: &str = "gdrive:v/M";

    #[test]
    fn fallback_order_channel_uploader_ext_unknown() {
        let d = tmp();
        let r = |n: &str, i: Option<&DownloadInfo>| resolve_job_channel(&d, BASE, true, n, None, i).remote;
        assert_eq!(r("Ext", Some(&info(r#"{"channel":"Ch","uploader":"Up"}"#))), "gdrive:v/M/Ch");
        assert_eq!(r("Ext", Some(&info(r#"{"channel":"","uploader":"Up"}"#))), "gdrive:v/M/Up");
        assert_eq!(r("Ext và 5 người khác", Some(&info("{}"))), "gdrive:v/M/Ext");
        assert_eq!(r("Ext and 5 more", None), "gdrive:v/M/Ext");
        assert_eq!(r("", None), "gdrive:v/M/Unknown channel");
        assert_eq!(r("", Some(&info("{}"))), "gdrive:v/M/Unknown channel");
        assert_eq!(resolve_job_channel(&d, BASE, false, "Ext", None, None).remote, BASE);
        assert_eq!(resolve_job_channel(&d, "gdrive:", true, "", None, None).remote, "gdrive:Unknown channel");
        assert!(!resolve_job_channel(&d, BASE, true, "", None, None).known);
    }

    #[test]
    fn channel_id_pins_folder_across_renames_and_empty_names() {
        let d = tmp();
        let go = |n: &str, id: Option<&str>| resolve_job_channel(&d, BASE, true, n, id, None).remote;
        assert_eq!(go("Old Name", Some("UC1")), "gdrive:v/M/Old Name");
        assert_eq!(go("New Name", Some("UC1")), "gdrive:v/M/Old Name");
        assert_eq!(go("", Some("UC1")), "gdrive:v/M/Old Name");
        assert_eq!(go("Other", Some("UC2")), "gdrive:v/M/Other");
        assert_eq!(load_channel_map(&d).get("UC1").map(String::as_str), Some("Old Name"));
        // unknown name never poisons the map
        assert_eq!(go("", Some("UC3")), "gdrive:v/M/Unknown channel");
        assert!(!load_channel_map(&d).contains_key("UC3"));
        assert_eq!(go("Real", Some("UC3")), "gdrive:v/M/Real");
        // yt-dlp channel_id used when the job has none
        let i = info(r#"{"channel":"Renamed","channel_id":"UC1"}"#);
        let r = resolve_job_channel(&d, BASE, true, "", None, Some(&i));
        assert_eq!(r.remote, "gdrive:v/M/Old Name");
        assert_eq!(r.channel_id.as_deref(), Some("UC1"));
    }

    #[test]
    fn real_collab_info_json_resolves_to_primary_channel() {
        let d = tmp();
        let i = info(r#"{"channel":"BẢO BẢO REVIEW","uploader":"BẢO BẢO REVIEW","channel_id":"UC9wTlUepcyQE_g4P6TYek6A"}"#);
        let r = resolve_job_channel(&d, BASE, true, "", None, Some(&i));
        assert_eq!(r.remote, "gdrive:v/M/BẢO BẢO REVIEW");
        assert_eq!(r.name.as_deref(), Some("BẢO BẢO REVIEW"));
        assert!(r.known);
    }

    #[test]
    fn collab_suffix() {
        assert_eq!(nc("BẢO BẢO REVIEW và 5 người khác"), "BẢO BẢO REVIEW");
        assert_eq!(nc("X and 5 more"), "X");
        assert_eq!(nc("X & 2 others"), "X");
        assert_eq!(nc("Tom and 3 More"), "Tom");
        assert_eq!(nc("  Plain  Name "), "Plain Name");
        assert_eq!(nc("Rock and 5 Roll"), "Rock and 5 Roll");
        assert_eq!(nc(""), "");
    }
}

fn sanitize_folder_name(name: &str) -> String {
    let cleaned: String = name
        .chars()
        .map(|c| match c {
            '<' | '>' | ':' | '"' | '/' | '\\' | '|' | '?' | '*' => '_',
            c if c.is_control() => '_',
            c => c,
        })
        .collect();
    cleaned
        .split_whitespace()
        .collect::<Vec<_>>()
        .join(" ")
        .trim_matches('.')
        .chars()
        .take(100)
        .collect()
}

fn join_remote(base: &str, sub: &str) -> String {
    let clean = base.trim_end_matches('/');
    if sub.is_empty() {
        return clean.to_string();
    }
    if clean.ends_with(':') {
        format!("{clean}{sub}")
    } else {
        format!("{clean}/{sub}")
    }
}

fn format_selector(quality: &str) -> &'static str {
    match quality {
        "1080" => "bv*[height<=1080][ext=mp4]+ba[ext=m4a]/bv*[height<=1080]+ba/b[height<=1080]/b",
        "720" => "bv*[height<=720][ext=mp4]+ba[ext=m4a]/bv*[height<=720]+ba/b[height<=720]/b",
        _ => "bv*[ext=mp4]+ba[ext=m4a]/bv*+ba/b",
    }
}

#[derive(Default)]
struct DownloadProgress {
    stream_total: Option<usize>,
    stream_current: usize,
    stream_seen: bool,
    overall: Option<u8>,
    stream_sizes: Vec<Option<u64>>,
    weights: Vec<u64>,
    downloaded: u64,
    size_text: Option<String>,
    speed_text: Option<String>,
}

impl DownloadProgress {
    pub(crate) fn observe(&mut self, line: &str) -> Option<u8> {
        if self.stream_total.is_none() {
            if let Some(total) = parse_ytdlp_stream_count(line) {
                self.stream_total = Some(total);
            }
        }
        if line.contains("Destination:") {
            self.stream_total = Some(self.stream_total.unwrap_or(1).max(1));
            if self.stream_seen {
                self.stream_current += 1;
            }
            self.stream_seen = true;
            self.stream_total = Some(self.total().max(self.stream_current + 1));
        }
        let raw = parse_ytdlp_percent(line)?;
        let finished = raw == 100 && !line.contains("(frag ") && (line.contains(" in ") || !line.contains(" at "));
        let fragment = line.split_once("(frag ").and_then(|(_, rest)| {
            let (current, total) = rest.split_once('/')?;
            let total = total.split(')').next()?.parse::<u64>().ok()?;
            let current = current.parse::<u64>().ok()?;
            (total > 0).then_some((current.min(total), total))
        });
        let pct = if finished { 100 } else if let Some((current, total)) = fragment {
            ((current * 100 / total).min(99)) as u8
        } else { raw.min(99) };
        if let Some(size) = line.split_once(" of ").and_then(|(_, rest)| {
            let size = rest.trim_start().trim_start_matches('~').trim_start().split_whitespace().next()?;
            let split = size.find(|c: char| c.is_ascii_alphabetic())?;
            parse_size_text(&format!("{} {}", &size[..split], &size[split..]))
        }) {
            if !line.contains(" of ~") {
                self.stream_sizes.resize(self.stream_current + 1, None);
                if finished { self.stream_sizes[self.stream_current] = Some(size); }
                else { self.stream_sizes[self.stream_current].get_or_insert(size); }
            }
            let previous = self.stream_sizes.iter().take(self.stream_current).flatten().copied().sum::<u64>();
            let fraction = line.split_once("[download]").and_then(|(_, s)| s.split_once('%')).and_then(|(s, _)| s.trim().parse::<f64>().ok()).unwrap_or(0.0).clamp(0.0, 100.0) / 100.0;
            self.downloaded = previous.saturating_add((size as f64 * fraction) as u64);
        }
        let total = self.total();
        let weighted = self.weights.len() == total && self.weights.iter().all(|&w| w > 0);
        let stream_pct = if weighted {
            let sum: u128 = self.weights.iter().map(|&w| w as u128).sum();
            let done: u128 = self.weights.iter().take(self.stream_current).map(|&w| w as u128 * 100).sum();
            ((done + self.weights.get(self.stream_current).copied().unwrap_or(0) as u128 * pct as u128) / sum).min(100) as u8
        } else { ((pct as usize + self.stream_current * 100) / total).min(100) as u8 };
        let stream_pct = if finished && self.stream_current + 1 >= total { 100 } else { stream_pct.min(99) };
        self.overall = Some(self.overall.unwrap_or(0).max(stream_pct));
        let total = self.total_bytes().and_then(|total| {
            // ponytail: a 2× mismatch rejects coarse metadata estimates; refine if better HLS metadata becomes available.
            let estimate = (stream_pct >= 2 && self.downloaded > 0)
                .then(|| ((self.downloaded as u128 * 100) / stream_pct as u128).min(u64::MAX as u128) as u64);
            if total < self.downloaded || estimate.is_some_and(|v| v > total.saturating_mul(2) || total > v.saturating_mul(2)) {
                estimate
            } else {
                Some(total)
            }
        }).filter(|&total| total >= self.downloaded);
        let total_text = total.map(|v| format!(" / ~{}", format_bytes(v))).unwrap_or_default();
        self.size_text = Some(format!("{}{}", format_bytes(self.downloaded), total_text));
        self.speed_text = line.split_once(" at ").map(|(_, s)| {
            let speed = s.split_whitespace().next().unwrap_or("");
            let eta = s.split_once(" ETA ").map(|(_, e)| e.split_whitespace().next().unwrap_or("Unknown")).filter(|&e| e != "Unknown");
            match eta { Some(eta) => format!("{speed} · còn ~{eta}"), None => speed.to_string() }
        }).filter(|s| !s.is_empty());
        self.overall
    }

    fn set_metadata(&mut self, info: &serde_json::Value) {
        let duration = info["duration"].as_f64().unwrap_or(0.0);
        let formats = info["requested_formats"].as_array();
        let formats = formats.cloned().unwrap_or_else(|| vec![info.clone()]);
        let weights: Vec<u64> = formats.iter().map(|f| {
            f["filesize"].as_u64().or_else(|| f["filesize_approx"].as_u64()).unwrap_or_else(|| {
                (f["tbr"].as_f64().unwrap_or(0.0) * duration * 125.0) as u64
            })
        }).collect();
        if !weights.is_empty() && weights.iter().all(|&w| w > 0) {
            self.stream_total = Some(weights.len());
            self.weights = weights;
        }
    }

    fn total_bytes(&self) -> Option<u64> {
        if !self.weights.is_empty() { return self.weights.iter().try_fold(0u64, |sum, &v| sum.checked_add(v)); }
        let total = self.stream_total?;
        if self.stream_sizes.len() < total { return None; }
        self.stream_sizes[..total].iter().try_fold(0u64, |sum, size| sum.checked_add((*size)?))
    }

    fn step(&self) -> usize {
        (self.stream_current + 1).min(self.stream_total.unwrap_or(1))
    }

    fn total(&self) -> usize {
        self.stream_total.unwrap_or(1)
    }
}

fn parse_ytdlp_stream_count(line: &str) -> Option<usize> {
    let lower = line.to_ascii_lowercase();
    if !lower.contains("format") {
        return None;
    }
    if let Some((_, formats)) = lower.split_once("format(s):") {
        let formats = formats.split_whitespace().next()?;
        return Some(formats.split('+').filter(|s| !s.is_empty()).count()).filter(|&n| n > 0);
    }
    let words: Vec<&str> = lower.split_whitespace().collect();
    words
        .iter()
        .position(|word| *word == "of")
        .and_then(|index| words.get(index + 1))
        .and_then(|word| word.trim_end_matches(':').parse().ok())
}

fn parse_ytdlp_percent(line: &str) -> Option<u8> {
    let idx = line.find("[download]")?;
    let rest = &line[idx + 10..];
    let pct_idx = rest.find('%')?;
    let num_str = rest[..pct_idx].trim().split_whitespace().last()?;
    let val: f64 = num_str.parse().ok()?;
    Some(val.floor().clamp(0.0, 100.0) as u8)
}

fn format_bytes(bytes: u64) -> String {
    const UNITS: [&str; 5] = ["B", "KiB", "MiB", "GiB", "TiB"];
    let mut val = bytes as f64;
    let mut idx = 0usize;
    while val >= 1024.0 && idx < UNITS.len() - 1 {
        val /= 1024.0;
        idx += 1;
    }
    if idx == 0 {
        format!("{bytes} B")
    } else {
        format!("{val:.2} {}", UNITS[idx])
    }
}

#[derive(Default)]
pub(crate) struct UploadProgress {
    local_total_bytes: u64,
    observed_total_bytes: u64,
    transferred_bytes: u64,
    overall: Option<u8>,
}

impl UploadProgress {
    pub(crate) fn new(total_bytes: u64) -> Self {
        Self {
            local_total_bytes: total_bytes,
            observed_total_bytes: total_bytes,
            transferred_bytes: 0,
            overall: Some(0),
        }
    }

    /// Progress from rc `transferring[].bytes` of the current attempt: unique bytes, never above the
    /// file size. The size text follows the attempt (drops on a new attempt); percent stays monotonic.
    pub(crate) fn observe_unique(&mut self, bytes: u64) -> (u8, Option<String>) {
        self.transferred_bytes = if self.local_total_bytes > 0 { bytes.min(self.local_total_bytes) } else { bytes };
        if self.local_total_bytes == 0 {
            return (self.overall.unwrap_or(0), Some(format_bytes(self.transferred_bytes)));
        }
        let pct = ((self.transferred_bytes as f64 / self.local_total_bytes as f64) * 100.0).round().clamp(0.0, 100.0) as u8;
        self.overall = Some(self.overall.unwrap_or(0).max(pct));
        (self.overall.unwrap(), Some(format!("{} / {}", format_bytes(self.transferred_bytes), format_bytes(self.local_total_bytes))))
    }

    pub(crate) fn observe(&mut self, line: &str) -> Option<(u8, Option<String>, Option<String>)> {
        let (transferred, total, speed_part) = parse_rclone_progress(line)?;
        self.transferred_bytes = transferred;
        if total > self.observed_total_bytes {
            self.observed_total_bytes = total;
        }
        if self.local_total_bytes == 0 {
            return Some((self.overall.unwrap_or(0), Some(format!("{transferred} / {total} bytes")), speed_part));
        }
        // rclone's stats `bytes` is cumulative wire bytes and re-counts every retry
        // (a session restart resends from byte 0), so it can far exceed the file size.
        // ponytail: min() is a ceiling, not exact unique progress; exact per-attempt
        // accounting needs rclone --rc core/stats transferring[].bytes.
        self.transferred_bytes = transferred.min(self.local_total_bytes);
        let pct = ((self.transferred_bytes as f64 / self.local_total_bytes as f64) * 100.0)
            .round()
            .clamp(0.0, 100.0) as u8;
        self.overall = Some(self.overall.unwrap_or(0).max(pct));
        let size_part = Some(format!(
            "{} / {}",
            format_bytes(self.transferred_bytes),
            format_bytes(self.local_total_bytes)
        ));
        Some((self.overall.unwrap(), size_part, speed_part))
    }
}

/// Detects an rclone upload that stopped advancing (stuck at 99%/100%: Drive finalize/hash,
/// dead socket, retransfer loop). Idle = no new bytes on the clamped transferred counter;
/// stats lines with unchanged bytes do not count as progress.
pub(crate) struct StallWatch {
    last_bytes: u64,
    since: std::time::Instant,
}

pub(crate) const UPLOAD_STALL_LIMIT: std::time::Duration = std::time::Duration::from_secs(600);
pub(crate) const UPLOAD_STALL_PREFIX: &str = "Upload stalled";

impl StallWatch {
    pub(crate) fn new(now: std::time::Instant) -> Self {
        Self { last_bytes: 0, since: now }
    }
    pub(crate) fn observe(&mut self, bytes: u64, now: std::time::Instant) {
        if bytes > self.last_bytes {
            self.last_bytes = bytes;
            self.since = now;
        }
    }
    pub(crate) fn stalled(&self, now: std::time::Instant, limit: std::time::Duration) -> bool {
        now.saturating_duration_since(self.since) >= limit
    }
}

/// Finalize (bytes == size, waiting for Drive checksum/confirmation) gets a longer, finite limit.
pub(crate) const UPLOAD_FINALIZE_LIMIT: std::time::Duration = std::time::Duration::from_secs(900);
const RC_POLL: std::time::Duration = std::time::Duration::from_secs(3);
const RC_MAX_FAILS: u8 = 3;
const RC_BIND_FAIL: &str = "Failed to start remote control";

/// Watchdog on the *unique* bytes of the file rclone is sending right now (rc `transferring[].bytes`).
/// Raw `stats.bytes` re-counts every retransmit and is deliberately not used here.
/// A change in bytes (advance, or a drop = new attempt) or in phase (sending -> finalizing) is activity.
pub(crate) struct RcWatch {
    last: u64,
    finalizing: bool,
    since: std::time::Instant,
}

impl RcWatch {
    pub(crate) fn new(now: std::time::Instant) -> Self {
        Self { last: 0, finalizing: false, since: now }
    }
    pub(crate) fn observe(&mut self, bytes: u64, size: u64, now: std::time::Instant) {
        let finalizing = size > 0 && bytes >= size;
        if bytes != self.last || finalizing != self.finalizing {
            self.last = bytes;
            self.finalizing = finalizing;
            self.since = now;
        }
    }
    pub(crate) fn limit(&self, send: std::time::Duration, finalize: std::time::Duration) -> std::time::Duration {
        if self.finalizing { finalize } else { send }
    }
    pub(crate) fn stalled(&self, now: std::time::Instant, send: std::time::Duration, finalize: std::time::Duration) -> bool {
        now.saturating_duration_since(self.since) >= self.limit(send, finalize)
    }
}

#[derive(Debug, Default, serde::Deserialize)]
#[serde(default, rename_all = "camelCase")]
pub(crate) struct RcTransfer {
    name: String,
    bytes: u64,
    size: u64,
    speed: f64,
}

/// Subset of rclone `core/stats`.
#[derive(Debug, Default, serde::Deserialize)]
#[serde(default, rename_all = "camelCase")]
pub(crate) struct RcStats {
    bytes: u64,
    total_bytes: u64,
    checks: u64,
    errors: u64,
    last_error: Option<String>,
    retry_error: bool,
    elapsed_time: f64,
    transferring: Vec<RcTransfer>,
}

impl RcStats {
    /// The file being sent: by name, else the only/first one.
    fn current(&self, name: &str) -> Option<&RcTransfer> {
        self.transferring.iter().find(|t| t.name == name).or_else(|| self.transferring.first())
    }
    fn summary(&self, cur: Option<(u64, u64)>) -> String {
        format!(
            "bytes_raw={} total={} checks={} errors={} retry_error={} elapsed={:.0}s unique={:?} last_error={:?}",
            self.bytes, self.total_bytes, self.checks, self.errors, self.retry_error, self.elapsed_time, cur, self.last_error
        )
    }
}

/// Loopback-only rc endpoint, announced by rclone on stderr; never trusts a non-loopback address.
// ---- persistent per-job upload log (YTCL-135): evidence survives a lost stderr pipe ----
pub(crate) const UPLOAD_LOG_MAX_BYTES: u64 = 2 * 1024 * 1024; // roll over at 2 MB ...
pub(crate) const UPLOAD_LOG_KEEP_BYTES: u64 = 1024 * 1024; // ... keeping the tail
pub(crate) const UPLOAD_LOG_TAIL_LINES: usize = 200;
pub(crate) const UPLOAD_LOG_MAX_FILES: usize = 20;
pub(crate) const UPLOAD_LOG_MAX_AGE_DAYS: u64 = 14;

/// Masks secret-looking values (`token=...`, `authorization: Basic ...`, `RCLONE_RC_PASS=...`).
/// ponytail: keyword scan, not a full secret scanner; new auth schemes may need new keys.
pub(crate) fn redact(text: &str) -> String {
    const KEYS: [&str; 13] = [
        "rclone_rc_pass", "rc_pass", "access_token", "refresh_token", "client_secret",
        "api_key", "apikey", "authorization", "password", "passwd", "secret", "token", "pass",
    ];
    let lower = text.to_ascii_lowercase(); // ASCII-only mapping: same byte offsets
    let b = text.as_bytes();
    let mut out = String::with_capacity(text.len());
    let mut i = 0usize;
    while i < text.len() {
        let word_start = i == 0 || !(b[i - 1].is_ascii_alphanumeric() || b[i - 1] == b'_');
        let mut masked = false;
        if word_start {
            for key in KEYS {
                if !lower[i..].starts_with(key) {
                    continue;
                }
                let mut j = i + key.len();
                while j < b.len() && (b[j].is_ascii_alphanumeric() || b[j] == b'_') {
                    j += 1; // absorb word suffix ("secrets", "pass_len")
                }
                while j < b.len() && matches!(b[j], b'\\' | b'"' | b' ') {
                    j += 1;
                }
                if j < b.len() && matches!(b[j], b'=' | b':') {
                    j += 1;
                    while j < b.len() && matches!(b[j], b' ' | b'"' | b'\\') {
                        j += 1;
                    }
                    out.push_str(&text[i..j]);
                    out.push_str("***");
                    let vstart = j;
                    while j < b.len()
                        && !matches!(b[j], b' ' | b'\t' | b'"' | b'\'' | b',' | b'&' | b';' | b'}' | b']' | b'\n' | b'\r' | b')')
                    {
                        j += 1;
                    }
                    // "Basic <b64>": the secret lives in the second token
                    if lower.get(vstart..j) == Some("basic") {
                        while j < b.len() && matches!(b[j], b' ' | b'\t') {
                            j += 1;
                        }
                        while j < b.len()
                            && !matches!(b[j], b' ' | b'\t' | b'"' | b'\'' | b',' | b'&' | b';' | b'}' | b']' | b'\n' | b'\r' | b')')
                        {
                            j += 1;
                        }
                    }
                    i = j;
                    masked = true;
                }
                break;
            }
        }
        if !masked {
            let ch_len = text[i..].chars().next().map(|c| c.len_utf8()).unwrap_or(1);
            out.push_str(&text[i..i + ch_len]);
            i += ch_len;
        }
    }
    out
}

/// Interesting stderr lines only; periodic `--stats` JSON stays out of the log.
fn important_stderr(line: &str) -> bool {
    if line.contains("\"stats\"") {
        return false;
    }
    let l = line.to_ascii_lowercase();
    ["error", "notice", "warning", "retry", "failed to", "attempt"].iter().any(|k| l.contains(k))
}

/// Keeps the newest `keep` bytes at a line boundary once the file passes `max`.
fn roll_log_file(path: &Path, max: u64, keep: u64) {
    let Ok(data) = fs::read(path) else { return };
    if data.len() as u64 <= max {
        return;
    }
    let cut = data.len().saturating_sub(keep as usize);
    let cut = data[cut..].iter().position(|b| *b == b'\n').map(|p| cut + p + 1).unwrap_or(cut);
    let _ = fs::write(path, &data[cut..]);
}

/// Retention: newest 20 job logs, nothing older than 14 days.
fn cleanup_upload_logs(dir: &Path) {
    let Ok(entries) = fs::read_dir(dir) else { return };
    let mut logs: Vec<(std::time::SystemTime, PathBuf)> = entries
        .flatten()
        .filter(|e| e.path().extension().is_some_and(|x| x == "log"))
        .filter_map(|e| e.metadata().and_then(|m| m.modified()).ok().map(|t| (t, e.path())))
        .collect();
    logs.sort_by(|a, b| b.0.cmp(&a.0)); // newest first
    let now = std::time::SystemTime::now();
    for (i, (mtime, path)) in logs.iter().enumerate() {
        let too_old = now
            .duration_since(*mtime)
            .map(|d| d.as_secs() > UPLOAD_LOG_MAX_AGE_DAYS * 86400)
            .unwrap_or(false);
        if i >= UPLOAD_LOG_MAX_FILES || too_old {
            let _ = fs::remove_file(path);
        }
    }
}

struct UploadLog {
    path: PathBuf,
    written: u64,
}

impl UploadLog {
    fn open(data_dir: &Path, job_id: &str, remote: &str, file: &str, size: u64) -> Self {
        let dir = data_dir.join("upload-logs");
        let _ = fs::create_dir_all(&dir);
        cleanup_upload_logs(&dir);
        let path = dir.join(format!("{job_id}.log"));
        let written = fs::metadata(&path).map(|m| m.len()).unwrap_or(0);
        let mut log = Self { path, written };
        log.line(&format!("=== upload start job={job_id} remote={remote} file={file} size={size} ==="));
        log
    }

    fn line(&mut self, text: &str) {
        let entry = format!("[{}] {}\n", Utc::now().to_rfc3339(), redact(text));
        let _ = fs::OpenOptions::new()
            .create(true)
            .append(true)
            .open(&self.path)
            .and_then(|mut f| {
                use std::io::Write;
                f.write_all(entry.as_bytes())
            });
        self.written += entry.len() as u64;
        if self.written > UPLOAD_LOG_MAX_BYTES {
            roll_log_file(&self.path, UPLOAD_LOG_MAX_BYTES, UPLOAD_LOG_KEEP_BYTES);
            self.written = fs::metadata(&self.path).map(|m| m.len()).unwrap_or(self.written);
        }
    }

    fn tail(&self) -> String {
        let Ok(data) = fs::read(&self.path) else { return String::new() };
        let text = String::from_utf8_lossy(&data);
        let start = text
            .rmatch_indices('\n')
            .nth(UPLOAD_LOG_TAIL_LINES)
            .map(|(i, _)| i + 1)
            .unwrap_or(0);
        text[start..].to_string()
    }
}

fn parse_rc_url(line: &str) -> Option<String> {
    const KEY: &str = "Serving remote control on ";
    let rest = &line[line.find(KEY)? + KEY.len()..];
    let url: String = rest.chars().take_while(|c| !c.is_whitespace() && *c != '"').collect();
    url.starts_with("http://127.0.0.1:").then_some(url)
}

struct RcClient {
    http: reqwest::Client,
    url: String,
    pass: String,
}

impl RcClient {
    fn new(url: String, pass: String) -> Option<Self> {
        let http = reqwest::Client::builder()
            .no_proxy()
            .timeout(std::time::Duration::from_secs(3))
            .build()
            .ok()?;
        Some(Self { http, url, pass })
    }
    async fn stats(&self) -> Result<RcStats, String> {
        self.http
            .post(format!("{}core/stats", self.url))
            .basic_auth("ytcs", Some(&self.pass))
            .json(&serde_json::json!({}))
            .send()
            .await
            .and_then(|r| r.error_for_status())
            .map_err(|e| e.to_string())?
            .json::<RcStats>()
            .await
            .map_err(|e| e.to_string())
    }
}

fn parse_rclone_progress(line: &str) -> Option<(u64, u64, Option<String>)> {
    if let Some(stats) = parse_rclone_json_stats(line) {
        return Some(stats);
    }
    let (_pct, size_part, speed_part) = legacy_extract_rclone_progress(line)?;
    let sizes = size_part.as_deref().unwrap_or("");
    let mut pieces = sizes.split('/');
    let transferred = pieces.next().and_then(|s| parse_size_text(s))?;
    let total = pieces.next().and_then(|s| parse_size_text(s))?;
    Some((transferred, total, speed_part))
}

fn parse_rclone_json_stats(line: &str) -> Option<(u64, u64, Option<String>)> {
    let trimmed = line.trim();
    if !trimmed.starts_with('{') {
        return None;
    }
    let value: serde_json::Value = serde_json::from_str(trimmed).ok()?;
    let stats = value.get("stats")?;
    let transferred = stats.get("bytes")?.as_u64()?;
    let total = stats.get("totalBytes")?.as_u64()?;
    let speed = stats.get("bytesPerSecond").and_then(|v| v.as_f64()).filter(|s| *s > 0.0).map(|s| format_bytes(s as u64));
    Some((transferred, total, speed))
}

fn parse_size_text(text: &str) -> Option<u64> {
    let parts: Vec<&str> = text.trim().split_whitespace().collect();
    if parts.len() != 2 {
        return None;
    }
    let value: f64 = parts[0].parse().ok()?;
    let multiplier = match parts[1].to_ascii_lowercase().as_str() {
        "b" => 1.0,
        "kib" => 1024.0,
        "mib" => 1024.0 * 1024.0,
        "gib" => 1024.0 * 1024.0 * 1024.0,
        "tib" => 1024.0 * 1024.0 * 1024.0 * 1024.0,
        _ => return None,
    };
    Some((value * multiplier) as u64)
}

fn upload_retry_event(line: &str) -> Option<&'static str> {
    if let Ok(json) = serde_json::from_str::<serde_json::Value>(line) {
        let msg = json.get("msg").and_then(|v| v.as_str()).unwrap_or("").to_ascii_lowercase();
        if msg.contains("restart") {
            return Some("restart");
        }
        let level = json.get("level").and_then(|v| v.as_str()).unwrap_or("");
        return if json.pointer("/stats/retryError").and_then(|v| v.as_bool()) == Some(true)
            || (matches!(level.to_ascii_lowercase().as_str(), "warning" | "error") && msg.contains("retr"))
        {
            Some("retry")
        } else {
            None
        };
    }
    let lower = line.to_ascii_lowercase();
    if lower.contains("restart") {
        Some("restart")
    } else if lower.contains("retr") {
        Some("retry")
    } else {
        None
    }
}

fn legacy_extract_rclone_progress(line: &str) -> Option<(u8, Option<String>, Option<String>)> {
    let has_bytes_unit = line.contains("Bytes")
        || line.contains("KiB")
        || line.contains("MiB")
        || line.contains("GiB")
        || line.contains("TiB");
    if !has_bytes_unit || !line.contains('/') || !line.contains('%') {
        return None;
    }
    let pct_idx = line.find('%')?;
    let prefix = line[..pct_idx].trim();
    let num_str = prefix
        .rsplit(|c: char| !c.is_ascii_digit())
        .next()?;
    if num_str.is_empty() {
        return None;
    }
    let val: u8 = num_str.parse().ok()?;
    let pct = val.min(99);

    // Parse "... : 1.42 GiB / 2.12 GiB, 67%, 18.5 MiB/s, ETA 38s"
    let clean = line
        .split("Transferred:")
        .last()
        .unwrap_or(line)
        .split("INFO")
        .last()
        .unwrap_or(line);
    let clean = clean.split(':').last().unwrap_or(clean).trim();
    let parts: Vec<&str> = clean.split(',').map(|s| s.trim()).collect();
    let size_part = parts
        .first()
        .filter(|s| s.contains('/'))
        .map(|s| (*s).to_string());
    let mut speed_bits: Vec<&str> = Vec::new();
    for p in parts.iter().skip(2) {
        if p.contains("/s") || p.starts_with("ETA") {
            speed_bits.push(*p);
        }
    }
    let speed_part = if speed_bits.is_empty() {
        None
    } else {
        Some(speed_bits.join(" · "))
    };
    Some((pct, size_part, speed_part))
}

#[derive(Clone)]
pub(crate) enum TranslateOutcome {
    Completed(SubtitleBundle),
    SkippedSameLang(String),
}

struct InFlightTranslation {
    events_tx: tokio::sync::broadcast::Sender<TranslateEvent>,
    outcome_rx: tokio::sync::watch::Receiver<Option<Result<TranslateOutcome, String>>>,
    subscribers: usize,
    cancel_tx: Option<oneshot::Sender<()>>,
    run_id: Option<String>,
}

struct SubscriberGuard {
    map: Arc<std::sync::Mutex<HashMap<String, InFlightTranslation>>>,
    key: String,
    active: bool,
}

impl Drop for SubscriberGuard {
    fn drop(&mut self) {
        if !self.active {
            return;
        }
        let mut guard = self.map.lock().unwrap_or_else(|e| e.into_inner());
        if let Some(entry) = guard.get_mut(&self.key) {
            entry.subscribers = entry.subscribers.saturating_sub(1);
            if entry.subscribers == 0 {
                if let Some(tx) = entry.cancel_tx.take() {
                    let _ = tx.send(());
                }
            }
        }
    }
}

pub fn extract_youtube_video_id(url: &str) -> Option<String> {
    let parsed = url::Url::parse(url.trim()).ok()?;
    let host = parsed.host_str()?.to_ascii_lowercase();
    let valid_id = |s: &str| {
        s.len() == 11
            && s.chars()
                .all(|c| c.is_ascii_alphanumeric() || c == '_' || c == '-')
    };
    if host == "youtu.be" || host.ends_with(".youtu.be") {
        let seg = parsed.path_segments()?.next()?;
        return valid_id(seg).then(|| seg.to_string());
    }
    if host == "youtube.com" || host.ends_with(".youtube.com") {
        if let Some((_, v)) = parsed.query_pairs().find(|(k, _)| k == "v") {
            if valid_id(&v) {
                return Some(v.into_owned());
            }
        }
        let mut segs = parsed.path_segments()?;
        if let (Some(kind), Some(id)) = (segs.next(), segs.next()) {
            if matches!(kind, "shorts" | "embed" | "live" | "v") && valid_id(id) {
                return Some(id.to_string());
            }
        }
    }
    None
}

struct InnerState {
    jobs: Vec<Job>,
    cancels: HashMap<String, oneshot::Sender<()>>,
    translation_queue: HashMap<String, (AppConfig, String, bool)>,
    running_jobs: HashSet<String>,
    subtitle_focus: HashMap<String, (std::time::Instant, f64)>,
    saved_ids: HashSet<String>,
    saved_files: HashMap<String, CloudFileInfo>,
    subtitled_ids: Option<HashSet<String>>,
    last_synced_at: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct SavedIdsCache {
    pub ids: Vec<String>,
    #[serde(default)]
    pub files: HashMap<String, CloudFileInfo>,
    pub last_synced_at: Option<String>,
}

#[cfg(test)]
pub(crate) type TestTranslateHook = Arc<
    dyn Fn(
            PathBuf,
            PathBuf,
            AppConfig,
            String,
            tokio::sync::broadcast::Sender<TranslateEvent>,
        ) -> std::pin::Pin<Box<dyn Future<Output = Result<SubtitleBundle, String>> + Send>>
        + Send
        + Sync,
>;

pub struct JobManager {
    data_dir: PathBuf,
    bin_dir: PathBuf,
    inner: Mutex<InnerState>,
    in_flight_translations: Arc<std::sync::Mutex<HashMap<String, InFlightTranslation>>>,
    #[cfg(test)]
    test_translate_hook: std::sync::Mutex<Option<TestTranslateHook>>,
    /// Idle limit for rclone upload; overridable in tests.
    stall_limit: std::time::Duration,
    /// Idle limit while finalizing (bytes == size, awaiting Drive); overridable in tests.
    finalize_limit: std::time::Duration,
    /// rc `core/stats` poll interval; overridable in tests.
    rc_poll: std::time::Duration,
    /// Max wait for rclone to exit after stderr closes.
    exit_grace: std::time::Duration,
}

impl JobManager {
    #[cfg(test)]
    pub(crate) async fn test_set_translation_running(&self, video_id: &str) {
        let mut state = self.inner.lock().await;
        let job: Job = serde_json::from_value(serde_json::json!({
            "id":"fixture-job", "kind":"translate", "url":"", "videoId":video_id,
            "title":"fixture", "channelName":"", "timestamp":0, "quality":"", "remote":"",
            "status":"running", "progress":0, "stageText":"", "fileName":null,
            "error":null, "createdAt":"", "updatedAt":""
        })).unwrap();
        state.running_jobs.insert(job.id.clone());
        state.jobs.push(job);
    }

    #[cfg(test)]
    pub(crate) async fn test_focus_position(&self, video_id: &str) -> Option<f64> {
        self.inner.lock().await.subtitle_focus.get(video_id).map(|(_, position)| *position)
    }

    pub async fn focus_translation(&self, video_id: &str, position_sec: f64) -> Result<bool, ()> {
        let mut state = self.inner.lock().await;
        if !state.jobs.iter().any(|job| job.kind == "translate" && job.video_id.as_deref() == Some(video_id) && state.running_jobs.contains(&job.id)) { return Ok(false); }
        let now = std::time::Instant::now();
        if state.subtitle_focus.get(video_id).is_some_and(|(last, _)| now.duration_since(*last) < std::time::Duration::from_secs(1)) { return Err(()); }
        state.subtitle_focus.insert(video_id.to_string(), (now, position_sec));
        crate::translate::set_playhead(video_id, (position_sec * 1000.0) as u64);
        Ok(true)
    }

    pub(crate) async fn translation_focus(&self, video_id: &str) -> Option<f64> {
        self.inner.lock().await.subtitle_focus.get(video_id).map(|(_, position)| *position)
    }

    pub async fn translation_running(&self, video_id: &str) -> bool {
        let state = self.inner.lock().await;
        state.jobs.iter().any(|job| job.kind == "translate" && job.video_id.as_deref() == Some(video_id) && state.running_jobs.contains(&job.id))
    }

    #[cfg(test)]
    pub(crate) fn set_test_translate_hook(&self, hook: Option<TestTranslateHook>) {
        *self.test_translate_hook.lock().unwrap_or_else(|e| e.into_inner()) = hook;
    }

    pub(crate) async fn active_video_ids(&self) -> HashSet<String> {
        let state = self.inner.lock().await;
        state.jobs.iter().filter(|job| is_active(&job.status) || state.running_jobs.contains(&job.id))
            .filter_map(|job| job.video_id.clone().or_else(|| extract_youtube_video_id(&job.url)))
            .collect()
    }

    pub(crate) async fn cleanup_reviewed_evidence_if_idle(&self, file_name: &str) -> Result<bool, String> {
        let bundle = crate::translate::get_cached_ocr_review(&self.data_dir, file_name)?;
        let state = self.inner.lock().await;
        let jobs: Vec<_> = state.jobs.iter().filter(|job| job.video_id.as_deref() == Some(&bundle.video_id)
            || (job.video_id.is_none() && extract_youtube_video_id(&job.url).as_deref() == Some(&bundle.video_id))).collect();
        if jobs.iter().any(|job| is_active(&job.status) || state.running_jobs.contains(&job.id))
            || jobs.iter().max_by_key(|job| &job.updated_at).is_some_and(|job| matches!(job.status.as_str(), "error" | "cancelled")) {
            return Ok(false);
        }
        let in_flight = self.in_flight_translations.lock().map_err(|error| error.to_string())?;
        if in_flight.keys().any(|key| key.starts_with(&format!("{}::", bundle.video_id))) { return Ok(false); }
        crate::translate::cleanup_reviewed_evidence(&self.data_dir, file_name, &bundle.video_id)
    }

    pub fn new(data_dir: PathBuf, bin_dir: PathBuf) -> Arc<Self> {
        let jobs = Self::load_history(&data_dir);
        let cache = Self::load_saved_cache(&data_dir);
        Arc::new(Self {
            data_dir,
            bin_dir,
            stall_limit: UPLOAD_STALL_LIMIT,
            finalize_limit: UPLOAD_FINALIZE_LIMIT,
            rc_poll: RC_POLL,
            exit_grace: std::time::Duration::from_secs(120),
            in_flight_translations: Arc::new(std::sync::Mutex::new(HashMap::new())),
            #[cfg(test)]
            test_translate_hook: std::sync::Mutex::new(None),
            inner: Mutex::new(InnerState {
                jobs,
                cancels: HashMap::new(),
                translation_queue: HashMap::new(),
                running_jobs: HashSet::new(),
                subtitle_focus: HashMap::new(),
                saved_ids: cache.ids.into_iter().collect(),
                saved_files: cache.files,
                subtitled_ids: None,
                last_synced_at: cache.last_synced_at,
            }),
        })
    }

    fn jobs_path(data_dir: &Path) -> PathBuf {
        data_dir.join("jobs.json")
    }

    fn saved_cache_path(data_dir: &Path) -> PathBuf {
        data_dir.join("saved_ids.json")
    }

    fn load_saved_cache(data_dir: &Path) -> SavedIdsCache {
        let Ok(raw) = fs::read_to_string(Self::saved_cache_path(data_dir)) else {
            return SavedIdsCache::default();
        };
        serde_json::from_str(&raw).unwrap_or_default()
    }

    fn persist_saved_cache_locked(
        &self,
        ids: &HashSet<String>,
        files: &HashMap<String, CloudFileInfo>,
        last_synced_at: &Option<String>,
    ) {
        let _ = fs::create_dir_all(&self.data_dir);
        let mut sorted: Vec<String> = ids.iter().cloned().collect();
        sorted.sort();
        let cache = SavedIdsCache {
            ids: sorted,
            files: files.clone(),
            last_synced_at: last_synced_at.clone(),
        };
        if let Ok(json) = serde_json::to_string_pretty(&cache) {
            let _ = fs::write(Self::saved_cache_path(&self.data_dir), json);
        }
    }

    pub async fn get_saved_ids(&self) -> SavedIdsCache {
        let state = self.inner.lock().await;
        let mut ids: Vec<String> = state.saved_ids.iter().cloned().collect();
        ids.sort();
        SavedIdsCache {
            ids,
            files: state.saved_files.clone(),
            last_synced_at: state.last_synced_at.clone(),
        }
    }

    pub async fn get_saved_file(&self, video_id: &str) -> Option<CloudFileInfo> {
        self.inner.lock().await.saved_files.get(video_id).cloned()
    }

    pub async fn update_saved_remote_path(&self, video_id: &str, new_remote_path: String) {
        let mut state = self.inner.lock().await;
        if let Some(info) = state.saved_files.get_mut(video_id) {
            info.remote_path = new_remote_path;
            self.persist_saved_cache_locked(&state.saved_ids, &state.saved_files, &state.last_synced_at);
        }
    }

    pub async fn remove_saved_video(&self, video_id: &str) -> Result<(), String> {
        let file_info = self.get_saved_file(video_id).await;
        if let Some(info) = file_info {
            let rclone_bin = find_binary("rclone", &self.bin_dir)
                .ok_or_else(|| "rclone binary not found".to_string())?;
            let out = Command::new(rclone_bin)
                .env("PATH", build_env_path(&self.bin_dir))
                .args(["deletefile", &info.remote_path])
                .output()
                .await
                .map_err(|e| format!("Failed to run rclone deletefile: {e}"))?;
            if !out.status.success() {
                let err_txt = String::from_utf8_lossy(&out.stderr);
                if !err_txt.to_lowercase().contains("not found") {
                    return Err(format!("rclone deletefile failed: {}", err_txt.trim()));
                }
            }
        }

        let mut state = self.inner.lock().await;
        state.saved_ids.remove(video_id);
        state.saved_files.remove(video_id);
        for job in state.jobs.iter_mut() {
            if job.video_id.as_deref() == Some(video_id)
                && job.kind == "cloud"
                && job.status == "done"
            {
                job.status = "deleted".to_string();
            }
        }
        state.jobs.retain(|j| j.status != "deleted");
        self.persist_saved_cache_locked(
            &state.saved_ids,
            &state.saved_files,
            &state.last_synced_at,
        );
        self.persist_locked(&state.jobs);
        Ok(())
    }

    pub async fn sync_from_cloud(
        &self,
        mut on_progress: impl FnMut(usize, usize),
    ) -> Result<SavedIdsCache, String> {
        let cfg = load_config(&self.data_dir);
        verify_remote_ready(&self.bin_dir, &cfg.rclone_remote).await?;
        let subs_dest = crate::translate::subtitle_backup_dest(&cfg.rclone_remote);
        let (scanned, subtitled) = run_sync_scans(
            scan_remote_videos(&self.bin_dir, &cfg.rclone_remote),
            scan_subtitle_video_ids(&self.bin_dir, &subs_dest),
            &mut on_progress,
        )
        .await?;
        let now = Some(Utc::now().to_rfc3339());

        let mut state = self.inner.lock().await;
        state.saved_ids = scanned.keys().cloned().collect();
        state.saved_files = scanned;
        state.subtitled_ids = subtitled;
        state.last_synced_at = now.clone();
        self.persist_saved_cache_locked(&state.saved_ids, &state.saved_files, &state.last_synced_at);

        let mut ids: Vec<String> = state.saved_ids.iter().cloned().collect();
        ids.sort();
        Ok(SavedIdsCache {
            ids,
            files: state.saved_files.clone(),
            last_synced_at: now,
        })
    }

    pub async fn subtitled_ids(&self) -> Option<HashSet<String>> {
        self.inner.lock().await.subtitled_ids.clone()
    }

    fn load_history(data_dir: &Path) -> Vec<Job> {
        let Ok(raw) = fs::read_to_string(Self::jobs_path(data_dir)) else {
            return vec![];
        };
        let Ok(mut list) = serde_json::from_str::<Vec<Job>>(&raw) else {
            return vec![];
        };
        let now = Utc::now().to_rfc3339();
        for job in &mut list {
            if is_active(&job.status) {
                job.status = "error".to_string();
                job.error_phase = job.error_phase.clone().or_else(|| job.phase.clone());
                job.error = Some("App restarted while job was active".to_string());
                job.updated_at = now.clone();
            }
        }
        list
    }

    fn persist_locked(&self, jobs: &[Job]) {
        let _ = fs::create_dir_all(&self.data_dir);
        let slice = if jobs.len() > MAX_HISTORY {
            &jobs[..MAX_HISTORY]
        } else {
            jobs
        };
        if let Ok(json) = serde_json::to_string_pretty(slice) {
            let _ = fs::write(Self::jobs_path(&self.data_dir), json);
        }
    }

    pub async fn list(&self) -> Vec<Job> {
        self.inner.lock().await.jobs.clone()
    }

    pub async fn list_visible(&self) -> Vec<Job> {
        let state = self.inner.lock().await;
        let keep = recent_done_cloud_ids(&state.jobs, Utc::now());
        state
            .jobs
            .iter()
            .filter(|j| !is_done_cloud(j) || keep.contains(j.id.as_str()))
            .cloned()
            .collect()
    }

    pub async fn clear_done_cloud_jobs(&self) -> Result<usize, String> {
        let mut state = self.inner.lock().await;
        let remaining: Vec<Job> = state.jobs.iter().filter(|job| !is_done_cloud(job)).cloned().collect();
        let removed = state.jobs.len() - remaining.len();
        if removed > 0 {
            fs::create_dir_all(&self.data_dir).map_err(|error| error.to_string())?;
            let json = serde_json::to_vec_pretty(&remaining[..remaining.len().min(MAX_HISTORY)])
                .map_err(|error| error.to_string())?;
            let temp = self.data_dir.join(format!("jobs-{}.tmp", Uuid::new_v4()));
            let result = fs::write(&temp, json).and_then(|()| fs::rename(&temp, Self::jobs_path(&self.data_dir)));
            if let Err(error) = result {
                let _ = fs::remove_file(&temp);
                return Err(error.to_string());
            }
            state.jobs = remaining;
        }
        Ok(removed)
    }

    pub async fn get(&self, id: &str) -> Option<Job> {
        self.inner
            .lock()
            .await
            .jobs
            .iter()
            .find(|j| j.id == id)
            .cloned()
    }

    pub async fn enqueue(self: &Arc<Self>, req: EnqueueRequest) -> Job {
        let config = load_config(&self.data_dir);
        let mut state = self.inner.lock().await;

        if let Some(ref vid) = req.video_id {
            if let Some(existing) = state
                .jobs
                .iter()
                .find(|j| {
                    j.kind == "cloud"
                        && j.video_id.as_deref() == Some(vid.as_str())
                        && is_active(&j.status)
                })
            {
                return existing.clone();
            }
        }

        let channel_name = normalize_channel_name(&req.channel_name.unwrap_or_default());
        let resolved = resolve_job_channel(
            &self.data_dir, &config.rclone_remote, config.group_by_channel,
            &channel_name, req.channel_id.as_deref(), None,
        );
        let target_remote = resolved.remote;
        let now = Utc::now().to_rfc3339();

        let job = Job {
            id: Uuid::new_v4().to_string(),
            kind: "cloud".to_string(),
            url: req.url.clone(),
            video_id: req.video_id,
            title: req.title.unwrap_or(req.url),
            channel_name,
            channel_id: resolved.channel_id,
            timestamp: req.timestamp.unwrap_or(0),
            quality: req.quality.unwrap_or_else(|| config.quality.clone()),
            remote: target_remote,
            status: "queued".to_string(),
            progress: 0,
            stage_text: String::new(),
            stage_code: Some("queued".to_string()),
            file_name: None,
            size_text: None,
            speed_text: None,
            phase: None,
            step: None,
            subtitle_mode: Some(req.subtitle_mode.unwrap_or(config.subtitle_mode)),
            subtitle_decision: None,
            subtitle_source: None,
            subtitle_reason: None,
            detected_audio_lang: None,
            has_foreign_hardsub: None,
            config_snapshot: Some(JobConfigSnapshot {
                subtitle_mode: Some(req.subtitle_mode.unwrap_or(config.subtitle_mode)),
                ..JobConfigSnapshot::from(&config)
            }),
            phases: None,
            tracks: None,
            steps: None,
            providers: None,
            translation_run_id: None,
            resume_from_run_id: None,
            phase_progress: 0,
            phase_total_bytes: None,
            retrying: false,
            error_phase: None,
            error: None,
            created_at: now.clone(),
            updated_at: now,
            origin: "youtube".to_string(),
            local_source_path: None,
            upload_to_cloud: true,
            remux_to_mp4: false,
        };

        state.jobs.insert(0, job.clone());
        self.persist_locked(&state.jobs);
        drop(state);

        self.pump().await;
        job
    }

    #[allow(clippy::too_many_arguments)]
    pub async fn enqueue_local_import(
        self: &Arc<Self>,
        source_path: String,
        video_id: String,
        title: String,
        subtitle_mode: SubtitleEmbedMode,
        remux_to_mp4: bool,
        upload_to_cloud: bool,
        target_folder: Option<String>,
    ) -> Job {
        let config = load_config(&self.data_dir);
        let mut state = self.inner.lock().await;
        if let Some(existing) = state
            .jobs
            .iter()
            .find(|j| j.video_id.as_deref() == Some(video_id.as_str()) && is_active(&j.status))
        {
            return existing.clone();
        }
        let folder = target_folder
            .map(|s| s.trim().trim_matches('/').to_string())
            .filter(|s| !s.is_empty())
            .unwrap_or_else(|| "Local Imports".to_string());
        let target_remote = join_remote(&config.rclone_remote, &folder);
        let now = Utc::now().to_rfc3339();
        let job = Job {
            id: Uuid::new_v4().to_string(),
            kind: "cloud".to_string(),
            url: format!("local://{video_id}"),
            video_id: Some(video_id),
            title,
            channel_name: folder,
            channel_id: None,
            timestamp: 0,
            quality: "local".to_string(),
            remote: target_remote,
            status: "queued".to_string(),
            progress: 0,
            stage_text: String::new(),
            stage_code: Some("queued".to_string()),
            file_name: None,
            size_text: None,
            speed_text: None,
            phase: None,
            step: None,
            subtitle_mode: Some(subtitle_mode),
            subtitle_decision: None,
            subtitle_source: None,
            subtitle_reason: None,
            detected_audio_lang: None,
            has_foreign_hardsub: None,
            config_snapshot: Some(JobConfigSnapshot {
                subtitle_mode: Some(subtitle_mode),
                ..JobConfigSnapshot::from(&config)
            }),
            phases: None,
            tracks: None,
            steps: None,
            providers: None,
            translation_run_id: None,
            resume_from_run_id: None,
            phase_progress: 0,
            phase_total_bytes: None,
            retrying: false,
            error_phase: None,
            error: None,
            created_at: now.clone(),
            updated_at: now,
            origin: "local".to_string(),
            local_source_path: Some(source_path),
            upload_to_cloud,
            remux_to_mp4,
        };

        state.jobs.insert(0, job.clone());
        self.persist_locked(&state.jobs);
        drop(state);

        self.pump().await;
        job
    }

    pub async fn enqueue_translate(
        self: &Arc<Self>,
        url: String,
        video_id: String,
        title: String,
    ) -> Job {
        self.enqueue_translate_with_options(url, video_id, title, false)
            .await
    }

    pub async fn enqueue_translate_with_options(
        self: &Arc<Self>,
        url: String,
        video_id: String,
        title: String,
        allow_auto_skip: bool,
    ) -> Job {
        self.enqueue_translate_full(url, video_id, title, allow_auto_skip, None, None)
            .await
    }

    pub async fn enqueue_translate_with_run_id(
        self: &Arc<Self>,
        url: String,
        video_id: String,
        title: String,
        run_id: String,
    ) -> Job {
        self.enqueue_translate_inner(url, video_id, title, false, None, None, Some(run_id))
            .await
    }

    pub async fn enqueue_translate_full(
        self: &Arc<Self>,
        url: String,
        video_id: String,
        title: String,
        allow_auto_skip: bool,
        local_source_path: Option<String>,
        force_source: Option<String>,
    ) -> Job {
        self.enqueue_translate_inner(
            url,
            video_id,
            title,
            allow_auto_skip,
            local_source_path,
            force_source,
            None,
        )
        .await
    }

    async fn enqueue_translate_inner(
        self: &Arc<Self>,
        url: String,
        video_id: String,
        title: String,
        allow_auto_skip: bool,
        local_source_path: Option<String>,
        force_source: Option<String>,
        preferred_run_id: Option<String>,
    ) -> Job {
        if let Some(ref mode) = force_source {
            if matches!(mode.as_str(), "ocr" | "whisper") {
                crate::translate::write_source_override(&self.data_dir, &video_id, mode);
            }
        }
        let config = load_config(&self.data_dir);
        let mut state = self.inner.lock().await;

        if let Some(existing) = state.jobs.iter().find(|j| {
            j.kind == "translate"
                && j.video_id.as_deref() == Some(video_id.as_str())
                && is_active(&j.status)
        }) {
            return existing.clone();
        }

        let now = Utc::now().to_rfc3339();
        let snapshot = JobConfigSnapshot::from(&config);
        let translation = TranslationState::for_job(&self.data_dir, &video_id, &snapshot);
        let mut job = Job {
            id: Uuid::new_v4().to_string(),
            kind: "translate".to_string(),
            url: url.clone(),
            video_id: Some(video_id.clone()),
            title: if title.is_empty() { url.clone() } else { title.clone() },
            channel_name: String::new(),
            channel_id: None,
            timestamp: 0,
            quality: config.target_lang.clone(),
            remote: config.ai_provider.clone(),
            status: "queued".to_string(),
            progress: 0,
            stage_text: String::new(),
            stage_code: Some("queued".to_string()),
            file_name: None,
            size_text: None,
            speed_text: None,
            phase: Some(translation.phase),
            step: translation.step,
            subtitle_mode: None, subtitle_decision: None, subtitle_source: None, subtitle_reason: None, detected_audio_lang: None, has_foreign_hardsub: None,
            config_snapshot: Some(snapshot),
            phases: Some(translation.phases),
            tracks: Some(translation.tracks),
            steps: Some(translation.steps),
            providers: Some(translation.providers),
            translation_run_id: Some(
                preferred_run_id.unwrap_or_else(|| Uuid::new_v4().to_string()),
            ),
            resume_from_run_id: None,
            phase_progress: 0,
            phase_total_bytes: None,
            retrying: false,
            error_phase: None,
            error: None,
            created_at: now.clone(),
            updated_at: now,
            origin: if video_id.starts_with("loc_") { "local".to_string() } else { "youtube".to_string() },
            local_source_path,
            upload_to_cloud: true,
            remux_to_mp4: false,
        };

        if crate::qa_isolated() {
            job.status = "error".into();
            job.stage_code = Some("failed".into());
            job.error = Some("Bị tắt ở chế độ QA cô lập".into());
            state.jobs.insert(0, job.clone());
            self.persist_locked(&state.jobs);
            return job;
        }
        state.jobs.insert(0, job.clone());
        state.translation_queue.insert(job.id.clone(), (config, title, allow_auto_skip));
        self.persist_locked(&state.jobs);
        drop(state);

        self.pump().await;
        self.get(&job.id).await.unwrap_or(job)
    }

    pub(crate) async fn run_coordinated_translation<F>(
        &self,
        config: AppConfig,
        url: String,
        video_id: String,
        title: String,
        allow_auto_skip: bool,
        local_media_path: Option<PathBuf>,
        caller_cancel_rx: Option<oneshot::Receiver<()>>,
        on_event: F,
    ) -> Result<TranslateOutcome, String>
    where
        F: Fn(TranslateEvent) + Send,
    {
        self.run_coordinated_translation_with_run_id_param(
            config,
            url,
            video_id,
            title,
            allow_auto_skip,
            local_media_path,
            caller_cancel_rx,
            None,
            on_event,
        )
        .await
    }

    #[allow(clippy::too_many_arguments)]
    pub(crate) async fn run_coordinated_translation_with_run_id_param<F>(
        &self,
        config: AppConfig,
        url: String,
        video_id: String,
        title: String,
        allow_auto_skip: bool,
        local_media_path: Option<PathBuf>,
        caller_cancel_rx: Option<oneshot::Receiver<()>>,
        preferred_run_id: Option<String>,
        on_event: F,
    ) -> Result<TranslateOutcome, String>
    where
        F: Fn(TranslateEvent) + Send,
    {
        #[cfg(test)]
        let test_hook = self
            .test_translate_hook
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .clone();

        self.run_coordinated_translation_with_run(
            config,
            video_id,
            caller_cancel_rx,
            preferred_run_id,
            on_event,
            move |data_dir, bin_dir, cfg, vid, run_id, ev_sender| {
                let url = url.clone();
                let title = title.clone();
                let local_media_path = local_media_path.clone();
                #[cfg(test)]
                let test_hook = test_hook.clone();
                async move {
                    #[cfg(test)]
                    if let Some(hook) = test_hook {
                        return hook(data_dir, bin_dir, cfg, vid, ev_sender).await;
                    }
                    crate::translate::translate_video_subtitles_inner_with_run_id(
                        &data_dir,
                        &bin_dir,
                        &cfg,
                        &url,
                        &vid,
                        &title,
                        allow_auto_skip,
                        local_media_path.as_deref(),
                        run_id.as_deref(),
                        move |event| {
                            let _ = ev_sender.send(event);
                        },
                    )
                    .await
                }
            },
        )
        .await
    }

    pub(crate) async fn run_coordinated_translation_with<F, P, PFut>(
        &self,
        config: AppConfig,
        video_id: String,
        caller_cancel_rx: Option<oneshot::Receiver<()>>,
        on_event: F,
        run_pipeline: P,
    ) -> Result<TranslateOutcome, String>
    where
        F: Fn(TranslateEvent) + Send,
        P: FnOnce(
                PathBuf,
                PathBuf,
                AppConfig,
                String,
                tokio::sync::broadcast::Sender<TranslateEvent>,
            ) -> PFut
            + Send
            + 'static,
        PFut: std::future::Future<Output = Result<SubtitleBundle, String>> + Send + 'static,
    {
        self.run_coordinated_translation_with_run(
            config,
            video_id,
            caller_cancel_rx,
            None,
            on_event,
            move |data_dir, bin_dir, cfg, vid, _run_id, ev_sender| {
                run_pipeline(data_dir, bin_dir, cfg, vid, ev_sender)
            },
        )
        .await
    }

    pub(crate) async fn run_coordinated_translation_with_run<F, P, PFut>(
        &self,
        config: AppConfig,
        video_id: String,
        mut caller_cancel_rx: Option<oneshot::Receiver<()>>,
        preferred_run_id: Option<String>,
        on_event: F,
        run_pipeline: P,
    ) -> Result<TranslateOutcome, String>
    where
        F: Fn(TranslateEvent) + Send,
        P: FnOnce(
                PathBuf,
                PathBuf,
                AppConfig,
                String,
                Option<String>,
                tokio::sync::broadcast::Sender<TranslateEvent>,
            ) -> PFut
            + Send
            + 'static,
        PFut: std::future::Future<Output = Result<SubtitleBundle, String>> + Send + 'static,
    {
        let key = format!("{video_id}::{}", config.target_lang.to_lowercase());
        let (mut ev_rx, mut out_rx) = {
            let mut map = self.in_flight_translations.lock().unwrap_or_else(|e| e.into_inner());
            if let Some(entry) = map.get_mut(&key) {
                entry.subscribers += 1;
                (entry.events_tx.subscribe(), entry.outcome_rx.clone())
            } else {
                let (events_tx, ev_rx) = tokio::sync::broadcast::channel(128);
                let (outcome_tx, outcome_rx) = tokio::sync::watch::channel(None);
                let (prod_cancel_tx, mut prod_cancel_rx) = oneshot::channel();
                let active_run_id = preferred_run_id.or_else(|| Some(Uuid::new_v4().to_string()));
                map.insert(
                    key.clone(),
                    InFlightTranslation {
                        events_tx: events_tx.clone(),
                        outcome_rx: outcome_rx.clone(),
                        subscribers: 1,
                        cancel_tx: Some(prod_cancel_tx),
                        run_id: active_run_id.clone(),
                    },
                );

                let data_dir = self.data_dir.clone();
                let bin_dir = self.bin_dir.clone();
                let in_flight = Arc::clone(&self.in_flight_translations);
                let prod_key = key.clone();
                let prod_vid = video_id.clone();
                tokio::spawn(async move {
                    let ev_sender = events_tx.clone();
                    let pipeline = run_pipeline(
                        data_dir.clone(),
                        bin_dir.clone(),
                        config.clone(),
                        prod_vid,
                        active_run_id,
                        ev_sender,
                    );
                    tokio::pin!(pipeline);
                    let raw_res = tokio::select! {
                        biased;
                        _ = &mut prod_cancel_rx => Err("Cancelled".to_string()),
                        r = &mut pipeline => r,
                    };

                    let mapped = match raw_res {
                        Ok(bundle) if !bundle.is_complete() => {
                            Err("Translation incomplete: subtitles still partial".to_string())
                        }
                        Ok(bundle) => {
                            if !crate::qa_isolated() && !config.rclone_remote.trim().is_empty() {
                                let d = data_dir.clone();
                                let b = bin_dir.clone();
                                let rem = config.rclone_remote.clone();
                                tokio::spawn(async move {
                                    let _ = crate::translate::backup_subtitles_to_cloud(&d, &b, &rem).await;
                                });
                            }
                            Ok(TranslateOutcome::Completed(bundle))
                        }
                        Err(err) if err.starts_with(ALREADY_TARGET_LANG_PREFIX) => {
                            let clean = err
                                .trim_start_matches(ALREADY_TARGET_LANG_PREFIX)
                                .trim()
                                .to_string();
                            Ok(TranslateOutcome::SkippedSameLang(clean))
                        }
                        Err(err) => Err(err),
                    };

                    let _ = outcome_tx.send(Some(mapped));
                    let mut guard = in_flight.lock().unwrap_or_else(|e| e.into_inner());
                    guard.remove(&prod_key);
                });

                (ev_rx, outcome_rx)
            }
        };

        let sub_guard = SubscriberGuard {
            map: Arc::clone(&self.in_flight_translations),
            key,
            active: true,
        };

        let mut result: Option<Result<TranslateOutcome, String>> = None;
        loop {
            if let Some(existing) = out_rx.borrow().clone() {
                result = Some(existing);
                break;
            }
            tokio::select! {
                biased;
                _ = async {
                    match caller_cancel_rx.as_mut() {
                        Some(rx) => { let _ = rx.await; }
                        None => std::future::pending::<()>().await,
                    }
                } => {
                    result = Some(Err("Cancelled".to_string()));
                    break;
                }
                ev = ev_rx.recv() => {
                    if let Ok(event) = ev {
                        on_event(event);
                    }
                }
                changed = out_rx.changed() => {
                    if changed.is_err() {
                        break;
                    }
                }
            }
        }

        drop(sub_guard);
        result.unwrap_or_else(|| {
            out_rx
                .borrow()
                .clone()
                .unwrap_or_else(|| Err("Translation coordinator closed".to_string()))
        })
    }

    fn start_translation(self: &Arc<Self>, job: Job, config: AppConfig, title: String, allow_auto_skip: bool, rx: oneshot::Receiver<()>) {
        let url = job.url.clone();
        let video_id = job.video_id.clone().unwrap_or_default();
        let local_path = job.local_source_path.clone().map(PathBuf::from);
        let preferred_run_id = job.translation_run_id.clone();
        let mgr = Arc::clone(self);
        let job_id = job.id.clone();
        tokio::spawn(async move {
            let (events_tx, mut events_rx) = tokio::sync::mpsc::unbounded_channel();
            let coord = mgr.run_coordinated_translation_with_run_id_param(
                config.clone(),
                url,
                video_id.clone(),
                title,
                allow_auto_skip,
                local_path,
                Some(rx),
                preferred_run_id,
                |event| {
                    let _ = events_tx.send(event);
                },
            );
            tokio::pin!(coord);
            let res = loop {
                tokio::select! {
                    biased;
                    Some(event) = events_rx.recv() => mgr.update_translation(&job_id, event).await,
                    result = &mut coord => break result,
                }
            };
            while let Ok(event) = events_rx.try_recv() {
                mgr.update_translation(&job_id, event).await;
            }

            match res {
                Ok(TranslateOutcome::Completed(bundle)) => {
                    {
                        let mut state = mgr.inner.lock().await;
                        if let Some(entry) = state.jobs.iter_mut().find(|j| j.id == job_id && is_active(&j.status)) {
                            entry.subtitle_source = subtitle_source(&bundle.source);
                        }
                        mgr.persist_locked(&state.jobs);
                    }
                    mgr.update_job(
                        &job_id,
                        Some("done"),
                        Some(100),
                        Some(JobStage::Code("translate_done")),
                        None,
                        None,
                    )
                    .await;
                }
                Ok(TranslateOutcome::SkippedSameLang(clean_reason)) => {
                    {
                        let mut state = mgr.inner.lock().await;
                        if let Some(entry) = state.jobs.iter_mut().find(|j| j.id == job_id && is_active(&j.status)) {
                            entry.subtitle_decision = Some("skipped_same_lang".into());
                            entry.subtitle_reason = Some(clean_reason);
                        }
                        mgr.persist_locked(&state.jobs);
                    }
                    mgr.update_job(
                        &job_id,
                        Some("done"),
                        Some(100),
                        Some(JobStage::Code("sub_skipped_same_lang")),
                        None,
                        None,
                    )
                    .await;
                }
                Err(err) => {
                    if err != "Cancelled" {
                        mgr.mark_translation_track_error_if_unset(&job_id, &err)
                            .await;
                        mgr.update_job(
                            &job_id,
                            Some("error"),
                            None,
                            Some(JobStage::Code("failed")),
                            None,
                            Some(err),
                        )
                        .await;
                    }
                }
            }
            {
                let mut state = mgr.inner.lock().await;
                state.cancels.remove(&job_id);
                state.running_jobs.remove(&job_id);
                if let Some(video_id) = state.jobs.iter().find(|job| job.id == job_id).and_then(|job| job.video_id.clone()) {
                    state.subtitle_focus.remove(&video_id);
                    crate::translate::clear_playhead(&video_id);
                }
            }
            mgr.pump().await;
        });

    }

    async fn mark_translation_track_error_if_unset(&self, id: &str, err: &str) {
        let mut state = self.inner.lock().await;
        let Some(job) = state.jobs.iter_mut().find(|j| j.id == id && is_active(&j.status)) else {
            return;
        };
        let tracks = job.tracks.get_or_insert_with(Vec::new);
        if tracks.iter().any(|t| t.state.as_deref() == Some("error")) {
            return;
        }
        let target_id = if job.step.as_deref() == Some("ocr")
            || job.stage_code.as_deref() == Some("recognizing")
        {
            if tracks.iter().any(|t| t.id == "whisper") { "whisper" } else { "ocr" }
        } else if tracks.iter().any(|t| t.id == "whisper") && !tracks.iter().any(|t| t.id == "translate") {
            "whisper"
        } else {
            "translate"
        };
        let classified = classify_track_error(target_id, err);
        if let Some(track) = tracks.iter_mut().find(|t| t.id == target_id) {
            track.state = Some("error".into());
            track.error = Some(classified);
        } else {
            let total_ms = tracks.iter().find_map(|t| t.total_ms);
            tracks.push(TranslationTrack {
                id: target_id.into(),
                processed_ms: 0,
                total_ms,
                state: Some("error".into()),
                error: Some(classified),
                pending_ms: None,
            });
        }
        if target_id == "ocr" {
            let total_ms = tracks.iter().find_map(|t| t.total_ms);
            if let Some(tr) = tracks.iter_mut().find(|t| t.id == "translate") {
                if tr.state.as_deref() != Some("done") {
                    tr.state = Some("waiting".into());
                }
            } else if job.steps.as_ref().is_some_and(|s| s.iter().any(|x| x == "ocr")) {
                tracks.push(TranslationTrack {
                    id: "translate".into(),
                    processed_ms: 0,
                    total_ms,
                    state: Some("waiting".into()),
                    error: None,
                    pending_ms: None,
                });
            }
        }
        self.persist_locked(&state.jobs);
    }

    pub async fn cancel(self: &Arc<Self>, id: &str) -> Option<Job> {
        let mut state = self.inner.lock().await;
        let idx = state.jobs.iter().position(|j| j.id == id)?;
        if !is_active(&state.jobs[idx].status) {
            return Some(state.jobs[idx].clone());
        }
        state.jobs[idx].status = "cancelled".to_string();
        state.jobs[idx].stage_code = Some("cancelled".to_string());
        if state.jobs[idx].kind == "translate" {
            let is_ocr_job = state.jobs[idx]
                .steps
                .as_ref()
                .is_some_and(|s| s.iter().any(|x| x == "ocr"))
                || state.jobs[idx]
                    .tracks
                    .as_ref()
                    .is_some_and(|t| t.iter().any(|x| x.id == "ocr"));
            let tracks = state.jobs[idx].tracks.get_or_insert_with(Vec::new);
            for track in tracks.iter_mut() {
                if !matches!(track.state.as_deref(), Some("done" | "error")) {
                    track.state = Some("cancelled".into());
                }
            }
            if is_ocr_job {
                let total_ms = tracks.iter().find_map(|t| t.total_ms);
                for required in ["ocr", "translate"] {
                    if !tracks.iter().any(|t| t.id == required) {
                        tracks.push(TranslationTrack {
                            id: required.into(),
                            processed_ms: 0,
                            total_ms,
                            state: Some("cancelled".into()),
                            error: None,
                            pending_ms: None,
                        });
                    }
                }
            }
        }
        state.jobs[idx].updated_at = Utc::now().to_rfc3339();
        let job = state.jobs[idx].clone();

        state.translation_queue.remove(id);
        if let Some(tx) = state.cancels.remove(id) {
            let _ = tx.send(());
        }
        self.persist_locked(&state.jobs);
        drop(state);

        self.pump().await;
        Some(job)
    }

    pub async fn remove(self: &Arc<Self>, id: &str) -> bool {
        let _ = self.cancel(id).await;
        // YTCL-136: `load_config` hydrates secrets (OS keychain, blocking). Never run it
        // while holding `inner` — a stalled keychain would freeze cancel/enqueue/pump too.
        let temp_dir = load_config(&self.data_dir).temp_dir;
        let mut state = self.inner.lock().await;
        let cleanup = state.jobs.iter().any(|j| j.id == id && j.kind == "cloud" && matches!(j.status.as_str(), "error" | "cancelled"))
            && !state.running_jobs.contains(id)
            && Uuid::parse_str(id).is_ok();
        let before = state.jobs.len();
        state.jobs.retain(|j| j.id != id);
        let removed = state.jobs.len() < before;
        if removed {
            self.persist_locked(&state.jobs);
            if cleanup {
                let job_dir = PathBuf::from(temp_dir).join(id);
                if let Err(err) = fs::remove_dir_all(&job_dir) {
                    if err.kind() != std::io::ErrorKind::NotFound {
                        eprintln!("Failed to remove job directory {}: {err}", job_dir.display());
                    }
                }
            }
        }
        removed
    }

    pub async fn retry(self: &Arc<Self>, id: &str, track: Option<&str>) -> Result<Option<Job>, String> {
        self.retry_with_mode(id, track, None).await
    }

    pub async fn retry_with_mode(self: &Arc<Self>, id: &str, track: Option<&str>, mode: Option<SubtitleEmbedMode>) -> Result<Option<Job>, String> {
        if let Some(t) = track {
            if !matches!(t, "ocr" | "translate") {
                return Err(format!("Invalid retry track '{t}': expected 'ocr' or 'translate'"));
            }
        }
        // YTCL-136: `load_config` hydrates secrets (OS keychain, blocking). Never run it
        // while holding `inner` — a stalled keychain would freeze cancel/enqueue/pump too.
        let mut config = load_config(&self.data_dir);
        let mut state = self.inner.lock().await;
        let Some(index) = state.jobs.iter().position(|job| job.id == id) else {
            return Err("Job not found".into());
        };
        let old = state.jobs[index].clone();
        if old.kind == "translate" {
            if !matches!(old.status.as_str(), "error" | "cancelled") || state.running_jobs.contains(id) {
                return Err("Job is not available for retry".into());
            }
            if old.video_id.as_deref().unwrap_or("").trim().is_empty() || old.quality.trim().is_empty() {
                return Err("Missing video ID or target language".into());
            }
            if state.jobs.iter().any(|job| job.id != id && job.kind == "translate" && job.video_id == old.video_id && is_active(&job.status)) {
                return Err("Translation for this video is already active".into());
            }
            let key = format!("{}::{}", old.video_id.as_deref().unwrap_or(""), old.quality.to_lowercase());
            if self.in_flight_translations.lock().unwrap_or_else(|e| e.into_inner())
                .get(&key).is_some_and(|entry| entry.cancel_tx.is_none()) {
                return Err("Job is not available for retry".into());
            }
            config.target_lang = old.quality.clone();
            config.retry_target_lang = Some(old.quality.clone());
            let mut job = old.clone();
            job.id = Uuid::new_v4().to_string();
            job.remote = config.ai_provider.clone();
            let snapshot = JobConfigSnapshot::from(&config);
            let vid = job.video_id.as_deref().unwrap_or("");
            let mut translation = TranslationState::for_job(&self.data_dir, vid, &snapshot);
            if let Some(old_tracks) = old.tracks.as_ref() {
                if !old_tracks.is_empty() {
                    translation.tracks = old_tracks
                        .iter()
                        .map(|t| {
                            let mut cloned = t.clone();
                            match track {
                                Some("translate") => {
                                    if cloned.id == "translate" {
                                        cloned.state = Some("running".into());
                                        cloned.error = None;
                                    }
                                    // Keep ocr track's processedMs, totalMs, and state (e.g. "done").
                                }
                                Some("ocr") => {
                                    if cloned.id == "ocr" {
                                        cloned.state = Some("running".into());
                                        cloned.error = None;
                                    } else if cloned.id == "translate" {
                                        cloned.state = Some("waiting".into());
                                        cloned.error = None;
                                    }
                                }
                                _ => {
                                    if cloned.state.as_deref() != Some("done") {
                                        cloned.state = Some("running".into());
                                    }
                                    cloned.error = None;
                                }
                            }
                            cloned
                        })
                        .collect();
                }
            }
            job.config_snapshot = Some(snapshot);
            job.phases = Some(translation.phases);
            job.tracks = Some(translation.tracks);
            job.steps = Some(translation.steps);
            job.providers = Some(translation.providers);
            job.resume_from_run_id = old.translation_run_id.or(old.resume_from_run_id);
            job.translation_run_id = Some(Uuid::new_v4().to_string());
            job.phase = Some(translation.phase);
            job.step = translation.step;
            job.error_phase = None;
            job.stage_text.clear();
            job.status = "queued".into();
            job.progress = old.progress.max(5).min(95);
            job.stage_code = Some("queued".to_string());
            job.error = None;
            job.created_at = Utc::now().to_rfc3339();
            job.updated_at = job.created_at.clone();
            state.jobs.remove(index);
            state.translation_queue.remove(id);
            if let Some(video_id) = old.video_id.as_deref() {
                state.subtitle_focus.remove(video_id);
                crate::translate::clear_playhead(video_id);
            }
            state.jobs.insert(0, job.clone());
            state.translation_queue.insert(job.id.clone(), (config, job.title.clone(), false));
            self.persist_locked(&state.jobs);
            drop(state);
            self.pump().await;
            return Ok(Some(self.get(&job.id).await.unwrap_or(job)));
        }
        if is_active(&old.status) { return Err("Job is not available for retry".into()); }
        if old.file_name.as_ref().is_some_and(|f| PathBuf::from(&config.temp_dir).join(&old.id).join(f).is_file()) {
            let job = &mut state.jobs[index];
            job.status = "queued".into(); job.progress = 0; job.stage_code = Some("queued".into());
            job.phase = None; job.step = None; job.phase_progress = 0; job.phase_total_bytes = None;
            job.retrying = false; job.error_phase = None; job.size_text = None; job.speed_text = None; job.stage_text.clear();
            job.subtitle_mode = mode.or(job.subtitle_mode); job.subtitle_decision = None; job.subtitle_source = None; job.subtitle_reason = None;
            if let (Some(snapshot), Some(mode)) = (&mut job.config_snapshot, mode) { snapshot.subtitle_mode = Some(mode); }
            job.detected_audio_lang = None; job.has_foreign_hardsub = None; job.error = None;
            let job = job.clone(); self.persist_locked(&state.jobs); drop(state); self.pump().await; return Ok(Some(job));
        }
        drop(state);
        self.remove(id).await;
        Ok(Some(
            self.enqueue(EnqueueRequest {
                url: old.url,
                video_id: old.video_id,
                title: Some(old.title),
                channel_name: if old.channel_name.is_empty() {
                    None
                } else {
                    Some(old.channel_name)
                },
                channel_id: old.channel_id,
                timestamp: Some(old.timestamp),
                quality: Some(old.quality),
                subtitle_mode: mode.or(old.subtitle_mode),
            })
            .await,
        ))
    }

    async fn update_translation(&self, id: &str, event: TranslateEvent) {
        let mut state = self.inner.lock().await;
        if let Some(job) = state.jobs.iter_mut().find(|j| j.id == id && is_active(&j.status)) {
            job.progress = job.progress.max(event.progress.min(100));
            let mut translation = TranslationState {
                phase: job.phase.take().unwrap_or_else(|| "prepare".into()),
                step: job.step.take(),
                phases: job.phases.take().unwrap_or_else(default_translation_phases),
                tracks: job.tracks.take().unwrap_or_default(),
                steps: job.steps.take().unwrap_or_default(),
                providers: job.providers.take().unwrap_or_default(),
            };
            translation.observe(&event);
            if translation.steps.iter().any(|s| s == "whisper") && !translation.providers.contains_key("whisper") {
                if let Some(snapshot) = job.config_snapshot.as_ref() {
                    translation.providers.insert("whisper".into(), allowlisted_whisper_label(snapshot));
                }
            }
            job.phase = Some(translation.phase);
            job.step = translation.step;
            job.phases = Some(translation.phases);
            job.tracks = Some(translation.tracks);
            job.steps = Some(translation.steps);
            job.providers = Some(translation.providers);
            let allow_noise = job.config_snapshot.as_ref().is_some_and(|s| s.ocr_suggestions);
            let stage_code = if event.step == "track_waiting" {
                waiting_stage(job.tracks.as_deref().unwrap_or_default()).0
            } else if event.stage_code == "analyzing_noise" && !allow_noise {
                "recognizing"
            } else {
                event.stage_code
            };
            job.stage_code = Some(stage_code.into());
            job.stage_text = if event.step == "track_waiting" { waiting_stage(job.tracks.as_deref().unwrap_or_default()).1.into() } else { event.stage_text.clone() };
            job.updated_at = Utc::now().to_rfc3339();
            self.persist_locked(&state.jobs);
        }
    }

    async fn enter_cloud_phase(&self, id: &str, phase: &str, step: &str, stage: JobStage) {
        let mut state = self.inner.lock().await;
        if let Some(job) = state.jobs.iter_mut().find(|j| j.id == id) {
            if job.status == "cancelled" { return; }
            job.phase = Some(phase.into());
            job.step = Some(step.into());
            job.phase_progress = 0;
            job.progress = 0;
            job.phase_total_bytes = None;
            job.size_text = None;
            job.speed_text = None;
            job.retrying = false;
            job.stage_text.clear();
            match stage {
                JobStage::Code(code) => job.stage_code = Some(code.to_string()),
            }
            job.updated_at = Utc::now().to_rfc3339();
            self.persist_locked(&state.jobs);
        }
    }

    async fn update_cloud_subtitle_progress(&self, id: &str, event: &TranslateEvent) {
        let mut state = self.inner.lock().await;
        if let Some(job) = state.jobs.iter_mut().find(|j| j.id == id) {
            if job.status == "cancelled" { return; }
            let p = event.progress.min(99);
            let mut translation = TranslationState {
                phase: "process".into(),
                step: None,
                phases: job.phases.take().unwrap_or_else(default_translation_phases),
                tracks: job.tracks.take().unwrap_or_default(),
                steps: job.steps.take().unwrap_or_default(),
                providers: job.providers.take().unwrap_or_default(),
            };
            translation.observe(event);
            if translation.steps.iter().any(|s| s == "whisper")
                && !translation.providers.contains_key("whisper")
            {
                if let Some(snapshot) = job.config_snapshot.as_ref() {
                    translation
                        .providers
                        .insert("whisper".into(), allowlisted_whisper_label(snapshot));
                }
            }
            job.phases = Some(translation.phases);
            job.tracks = Some(translation.tracks);
            job.steps = Some(translation.steps);
            job.providers = Some(translation.providers);
            job.phase = Some("subtitle".into());
            job.step = Some("2/3".into());
            job.progress = p;
            job.phase_progress = job.phase_progress.max(p);
            if event.step == "track_waiting" {
                let (stage, text) = waiting_stage(job.tracks.as_deref().unwrap_or_default());
                job.stage_code = Some(match stage { "translating" => "sub_translating", "recognizing" => "sub_ocr", "transcribing" => "sub_whisper", _ => "sub_preparing" }.into());
                job.stage_text = text.into();
            } else {
                job.stage_code = Some(map_translate_event_to_cloud_stage(event).into());
            }
            if event.step != "track_waiting" && !event.stage_text.trim().is_empty() {
                job.stage_text = event.stage_text.clone();
            }
            job.updated_at = Utc::now().to_rfc3339();
            self.persist_locked(&state.jobs);
        }
    }

    pub async fn lookup_translation_detail_target(
        &self,
        id: &str,
    ) -> Result<crate::translate::TranslationDetailContext, String> {
        let job = {
            let state = self.inner.lock().await;
            state
                .jobs
                .iter()
                .find(|j| j.id == id)
                .cloned()
                .ok_or_else(|| "Job not found".to_string())?
        };
        let target_lang = job
            .config_snapshot
            .as_ref()
            .map(|s| s.target_lang.clone())
            .filter(|s| !s.trim().is_empty())
            .unwrap_or_else(|| {
                if job.kind == "translate" && !job.quality.trim().is_empty() {
                    job.quality.clone()
                } else {
                    load_config(&self.data_dir).target_lang
                }
            });
        let in_flight_run_id = job.video_id.as_deref().and_then(|vid| {
            let key = format!("{vid}::{}", target_lang.to_lowercase());
            self.in_flight_translations
                .lock()
                .unwrap_or_else(|e| e.into_inner())
                .get(&key)
                .and_then(|entry| entry.run_id.clone())
        });
        Ok(crate::translate::TranslationDetailContext {
            job_id: job.id,
            kind: job.kind,
            status: job.status,
            video_id: job.video_id,
            target_lang,
            subtitle_decision: job.subtitle_decision,
            translation_run_id: in_flight_run_id.or(job.translation_run_id),
            resume_from_run_id: job.resume_from_run_id,
            ocr_mode: job.config_snapshot.as_ref().map(|s| s.ocr_mode.clone()),
            created_at: job.created_at,
        })
    }

    async fn update_job(
        &self,
        id: &str,
        status: Option<&str>,
        progress: Option<u8>,
        stage: Option<JobStage>,
        file_name: Option<String>,
        error: Option<String>,
    ) {
        let mut state = self.inner.lock().await;
        if let Some(job) = state.jobs.iter_mut().find(|j| j.id == id) {
            if job.status == "cancelled" { return; }
            if let Some(s) = status {
                if job.kind == "cloud" && (s == "downloading" || s == "uploading") {
                    let phase = if s == "downloading" { "download" } else { "upload" };
                    if job.phase.as_deref() != Some(phase) {
                        job.phase = Some(phase.into());
                        job.phase_progress = 0;
                        job.phase_total_bytes = None;
                        job.retrying = false;
                    }
                }
                if s == "error" { job.error_phase = job.phase.clone(); job.retrying = false; }
                if s == "done" { job.retrying = false; }
                job.status = s.to_string();
            }
            if let Some(p) = progress {
                job.progress = p;
                if job.kind == "cloud" {
                    if p > job.phase_progress { job.retrying = false; }
                    job.phase_progress = job.phase_progress.max(p);
                }
            }
            match stage {
                Some(JobStage::Code(code)) => job.stage_code = Some(code.to_string()),
                None => {}
            }
            if let Some(f) = file_name {
                job.file_name = Some(f);
            }
            if let Some(e) = error {
                job.error = Some(e);
            }
            job.updated_at = Utc::now().to_rfc3339();
            self.persist_locked(&state.jobs);
        }
    }

    async fn update_job_stats(
        &self,
        id: &str,
        size_text: Option<String>,
        speed_text: Option<String>,
        phase: Option<String>,
        step: Option<String>,
    ) {
        let mut state = self.inner.lock().await;
        if let Some(job) = state.jobs.iter_mut().find(|j| j.id == id) {
            if job.status == "cancelled" { return; }
            if size_text.is_some() || speed_text.is_some() {
                job.size_text = size_text;
                job.speed_text = speed_text;
            }
            if phase.is_some() {
                job.phase = phase;
                job.step = step;
            }
            job.updated_at = Utc::now().to_rfc3339();
            self.persist_locked(&state.jobs);
        }
    }

    fn pump(self: &Arc<Self>) -> std::pin::Pin<Box<dyn std::future::Future<Output = ()> + Send + '_>> {
        Box::pin(async move {
            let config = load_config(&self.data_dir);
            let mut to_start = vec![];
            let mut translations = vec![];

            {
                let mut state = self.inner.lock().await;
                let running = state.running_jobs.len();
                let slots = config.max_concurrent.saturating_sub(running);
                let queued: Vec<Job> = state.jobs.iter().rev()
                    .filter(|j| j.status == "queued")
                    .take(slots).cloned().collect();
                for job in queued {
                    if job.kind == "translate" {
                        if let Some((cfg, title, allow_auto_skip)) = state.translation_queue.remove(&job.id) {
                            let (tx, rx) = oneshot::channel();
                            state.cancels.insert(job.id.clone(), tx);
                            state.running_jobs.insert(job.id.clone());
                            if let Some(entry) = state.jobs.iter_mut().find(|j| j.id == job.id) {
                                entry.status = "downloading".into();
                                entry.progress = entry.progress.max(5);
                                entry.stage_code = Some("translate_start".into());
                            }
                            translations.push((job, cfg, title, allow_auto_skip, rx));
                        }
                    } else {
                        if let Some(entry) = state.jobs.iter_mut().find(|j| j.id == job.id) {
                            entry.status = "downloading".into();
                        }
                        let (tx, rx) = oneshot::channel();
                        state.cancels.insert(job.id.clone(), tx);
                        state.running_jobs.insert(job.id.clone());
                        to_start.push((job, rx));
                    }
                }
                self.persist_locked(&state.jobs);
            }

            for (job, cfg, title, allow_auto_skip, rx) in translations {
                self.start_translation(job, cfg, title, allow_auto_skip, rx);
            }
            for (job, rx) in to_start {
                let mgr = Arc::clone(self);
                let cfg = execution_config(&job, &config);
                tokio::spawn(async move {
                    mgr.run_job(job, cfg, rx).await;
                });
            }
        })
    }

    async fn run_job(self: Arc<Self>, job: Job, config: AppConfig, mut rx: oneshot::Receiver<()>) {
        let job_dir = PathBuf::from(&config.temp_dir).join(&job.id);
        let _ = fs::create_dir_all(&job_dir);

        self.update_job(&job.id, Some("downloading"), Some(0), Some(JobStage::Code("starting")), None, None)
            .await;

        let result = tokio::select! {
            biased;
            _ = &mut rx => Err("Cancelled".to_string()),
            res = self.execute_pipeline(&job, &job_dir, &config) => res,
        };

        {
            let mut state = self.inner.lock().await;
            state.cancels.remove(&job.id);
        }

        match result {
            Ok(()) => {
                if let Some(ref vid) = job.video_id {
                    let mut state = self.inner.lock().await;
                    let inserted = state.saved_ids.insert(vid.clone());
                    if let Some(fname) = state
                        .jobs
                        .iter()
                        .find(|j| j.id == job.id)
                        .and_then(|j| j.file_name.clone())
                    {
                        let size = fs::metadata(job_dir.join(&fname)).map(|m| m.len()).unwrap_or(0);
                        state.saved_files.insert(
                            vid.clone(),
                            CloudFileInfo {
                                remote_path: join_remote(&job.remote, &fname),
                                size,
                                // We just wrote the file, so cloud modtime ≈ now.
                                modified_at: Some(Utc::now().to_rfc3339()),
                                title: job.title.clone(),
                            },
                        );
                    }
                    if inserted || state.saved_files.contains_key(vid) {
                        self.persist_saved_cache_locked(
                            &state.saved_ids,
                            &state.saved_files,
                            &state.last_synced_at,
                        );
                    }
                }
                self.update_job(
                    &job.id,
                    Some("done"),
                    Some(100),
                    Some(JobStage::Code("saved")),
                    None,
                    None,
                )
                .await;
                if !config.keep_local {
                    let _ = fs::remove_dir_all(&job_dir);
                }
            }
            Err(err) => {
                if err == "Cancelled" {
                    // ponytail: name comes from state; a job removed mid-run loses it and its
                    // dest `.partial` may stay — sweep by local file name if that ever leaks.
                    let upload = self
                        .inner
                        .lock()
                        .await
                        .jobs
                        .iter()
                        .find(|j| j.id == job.id && j.phase.as_deref() == Some("upload"))
                        .and_then(|j| Some((j.file_name.clone()?, j.remote.clone())));
                    // remote from state: pipeline may have resolved the channel folder
                    if let Some((name, remote)) = upload {
                        self.cleanup_remote_partials(&remote, &name).await;
                    }
                    cleanup_cancelled_job_dir(&job_dir, config.keep_local);
                } else {
                    self.update_job(
                        &job.id,
                        Some("error"),
                        None,
                        Some(JobStage::Code("failed")),
                        None,
                        Some(err),
                    )
                    .await;
                }
            }
        }

        {
            let mut state = self.inner.lock().await;
            state.running_jobs.remove(&job.id);
        }
        let mgr = Arc::clone(&self);
        tokio::spawn(async move {
            mgr.pump().await;
        });
    }

    async fn execute_pipeline(&self, job: &Job, job_dir: &Path, config: &AppConfig) -> Result<(), String> {
        let is_local = job.origin == "local";
        if !is_local || job.upload_to_cloud {
            verify_remote_ready(&self.bin_dir, &job.remote).await?;
        }
        let retained = job.file_name.as_ref().map(|name| job_dir.join(name)).filter(|p| p.is_file());
        let file_path = match retained {
            Some(path) => path,
            None if is_local => {
                let src_raw = job
                    .local_source_path
                    .as_deref()
                    .ok_or_else(|| "Missing local source path".to_string())?;
                let vid = job
                    .video_id
                    .as_deref()
                    .ok_or_else(|| "Missing local video ID".to_string())?;
                self.update_job(
                    &job.id,
                    Some("downloading"),
                    Some(20),
                    Some(JobStage::Code("preparing")),
                    None,
                    None,
                )
                .await;
                crate::local_import::stage_or_remux_local_video(
                    &self.bin_dir,
                    Path::new(src_raw),
                    job_dir,
                    &job.title,
                    vid,
                    job.remux_to_mp4,
                )
                .await?
            }
            None => self.download_video(job, job_dir, &config.cookies_browser).await?,
        };
        let early_file_name = file_path
            .file_name()
            .map(|n| n.to_string_lossy().to_string())
            .unwrap_or_else(|| "video.mp4".to_string());
        if job.file_name.is_none() {
            let mut state = self.inner.lock().await;
            if let Some(entry) = state.jobs.iter_mut().find(|j| j.id == job.id && j.status != "cancelled") {
                entry.file_name = Some(early_file_name.clone());
            }
            self.persist_locked(&state.jobs);
        }
        let info = take_download_info(job_dir);
        let mut job_resolved = job.clone();
        if config.group_by_channel && job.channel_name.trim().is_empty() {
            let r = resolve_job_channel(
                &self.data_dir, &config.rclone_remote, true,
                &job.channel_name, job.channel_id.as_deref(), info.as_ref(),
            );
            if !r.known {
                eprintln!("[jobs] {}: channel name unknown (extension + yt-dlp); using \"{UNKNOWN_CHANNEL_FOLDER}\"", job.id);
            }
            job_resolved.remote = r.remote.clone();
            let mut state = self.inner.lock().await;
            if let Some(entry) = state.jobs.iter_mut().find(|j| j.id == job.id && j.status != "cancelled") {
                if let Some(n) = r.name { job_resolved.channel_name = n.clone(); entry.channel_name = n; }
                job_resolved.channel_id = r.channel_id.clone();
                entry.channel_id = r.channel_id;
                entry.remote = r.remote;
            }
            self.persist_locked(&state.jobs);
        }
        let job = &job_resolved;
        let video_id = resolved_video_id(job, info.as_ref());
        if job.video_id.is_none() && video_id.is_some() {
            let mut state = self.inner.lock().await;
            if let Some(entry) = state.jobs.iter_mut().find(|j| j.id == job.id && j.status != "cancelled") {
                entry.video_id = video_id.clone();
            }
            self.persist_locked(&state.jobs);
        }
        let mode = config.subtitle_mode;
        let mut decision = "skipped_by_mode";
        let mut reason = None;
        let mut source = None;
        if mode != SubtitleEmbedMode::Skip {
            self.enter_cloud_phase(&job.id, "subtitle", "2/3", JobStage::Code("checking_sub_lang")).await;
            let ffmpeg = find_binary("ffmpeg", &self.bin_dir);
            let cached_bundle = video_id
                .as_deref()
                .and_then(|vid| load_cached_subtitles(&self.data_dir, vid, &config.target_lang))
                .filter(|b| b.is_complete());
            if let Some(bundle) = cached_bundle {
                self.update_job(&job.id, None, Some(99), Some(JobStage::Code("embedding_subs")), None, None).await;
                let mux_res = write_and_mux_bundle(ffmpeg.as_deref(), job_dir, &file_path, &bundle).await;
                let (dec, src, rsn) = classify_mux_outcome(mux_res);
                decision = dec;
                source = src;
                reason = rsn;
            } else {
                {
                    self.update_job(&job.id, None, Some(0), Some(JobStage::Code("sub_preparing")), None, None).await;
                    match &video_id {
                        Some(vid) => {
                            let cloud_run_id = Uuid::new_v4().to_string();
                            {
                                let mut state = self.inner.lock().await;
                                if let Some(entry) = state
                                    .jobs
                                    .iter_mut()
                                    .find(|j| j.id == job.id && j.status != "cancelled")
                                {
                                    entry.translation_run_id = Some(cloud_run_id.clone());
                                }
                                self.persist_locked(&state.jobs);
                            }
                            let (tx, mut rx) =
                                tokio::sync::mpsc::unbounded_channel::<TranslateEvent>();
                            let coord = self.run_coordinated_translation_with_run_id_param(
                                config.clone(),
                                if is_local { String::new() } else { job.url.clone() },
                                vid.clone(),
                                job.title.clone(),
                                true,
                                Some(file_path.clone()),
                                None,
                                Some(cloud_run_id),
                                |event| {
                                    let _ = tx.send(event);
                                },
                            );
                            tokio::pin!(coord);
                            let result = loop {
                                tokio::select! {
                                    Some(event) = rx.recv() => {
                                        self.update_cloud_subtitle_progress(&job.id, &event).await;
                                    }
                                    result = &mut coord => break result,
                                }
                            };
                            match result {
                                Ok(TranslateOutcome::Completed(bundle)) => {
                                    self.update_job(&job.id, None, Some(99), Some(JobStage::Code("embedding_subs")), None, None).await;
                                    let mux_res = write_and_mux_bundle(ffmpeg.as_deref(), job_dir, &file_path, &bundle).await;
                                    let (dec, src, rsn) = classify_mux_outcome(mux_res);
                                    decision = dec;
                                    source = src;
                                    reason = rsn;
                                }
                                Ok(TranslateOutcome::SkippedSameLang(clean_reason)) => {
                                    decision = "skipped_same_lang";
                                    source = None;
                                    reason = Some(clean_reason);
                                }
                                Err(err) => {
                                    let (dec, src, rsn) = classify_mux_outcome(Err(err));
                                    decision = dec;
                                    source = src;
                                    reason = rsn;
                                }
                            }
                        }
                        None => {
                            let (dec, src, rsn) = classify_mux_outcome(Err("Không xác định được videoId để dịch phụ đề".to_string()));
                            decision = dec;
                            source = src;
                            reason = rsn;
                        }
                    }
                }
            }
        }
        {
            let mut state = self.inner.lock().await;
            if let Some(entry) = state.jobs.iter_mut().find(|j| j.id == job.id && j.status != "cancelled") {
                entry.subtitle_decision = Some(decision.into()); entry.subtitle_source = source; entry.subtitle_reason = reason;
            }
            self.persist_locked(&state.jobs);
        }

        if is_local && !job.upload_to_cloud {
            self.update_job(
                &job.id,
                Some("done"),
                Some(100),
                Some(JobStage::Code("done")),
                Some(early_file_name),
                None,
            )
            .await;
            return Ok(());
        }

        let upload_step = if mode == SubtitleEmbedMode::Skip { "2/2" } else { "3/3" };
        self.enter_cloud_phase(&job.id, "upload", upload_step, JobStage::Code("uploading")).await;
        self.update_job(
            &job.id,
            Some("uploading"),
            Some(0),
            Some(JobStage::Code("uploading")),
            Some(early_file_name),
            None,
        )
        .await;

        self.upload_to_cloud(job, &file_path).await
    }

    async fn append_upload_retry_log(&self, job: &Job, event: &str) {
        let path = self.data_dir.join("rclone-retry.log");
        let entry = format!(
            "{} job={} phase=upload event={}",
            Utc::now().to_rfc3339(),
            job.id,
            redact(event),
        );
        let _ = fs::OpenOptions::new()
            .create(true)
            .append(true)
            .open(&path)
            .and_then(|mut file| {
                use std::io::Write;
                writeln!(file, "{entry}")
            });
    }

    async fn download_video(&self, job: &Job, job_dir: &Path, cookies_browser: &str) -> Result<PathBuf, String> {
        let ytdlp = find_binary("yt-dlp", &self.bin_dir)
            .ok_or_else(|| "yt-dlp is not installed".to_string())?;
        let template = job_dir.join("%(title).120B [%(id)s].%(ext)s");
        let template_str = template.to_string_lossy().to_string();

        let mut args: Vec<String> = vec![
            "--newline".into(),
            "--no-playlist".into(),
            "--write-info-json".into(),
            "--windows-filenames".into(),
            "-f".into(),
            format_selector(&job.quality).into(),
            "--merge-output-format".into(),
            "mp4".into(),
            "-o".into(),
            template_str,
        ];
        if !cookies_browser.is_empty() {
            args.push("--cookies-from-browser".into());
            args.push(cookies_browser.to_string());
        }
        args.push(job.url.clone());

        let mut child = ytdlp_command(&ytdlp, &self.bin_dir, job_dir)?
            .args(&args)
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .kill_on_drop(true)
            .spawn()
            .map_err(|e| format!("Failed to start yt-dlp: {e}"))?;

        let stdout = child.stdout.take();
        let ((), out) = tokio::join!(async {
            if let Some(stdout) = stdout {
                let mut lines = BufReader::new(stdout).lines();
                let mut progress = DownloadProgress::default();
                let mut metadata_loaded = false;
                while let Ok(Some(line)) = lines.next_line().await {
                    if !metadata_loaded {
                        if let Ok(entries) = fs::read_dir(job_dir) {
                            for entry in entries.flatten() {
                                let path = entry.path();
                                if path.to_string_lossy().ends_with(".info.json") {
                                    if let Ok(info) = fs::read(&path).and_then(|bytes| serde_json::from_slice::<serde_json::Value>(&bytes).map_err(std::io::Error::other)) {
                                        progress.set_metadata(&info);
                                        metadata_loaded = true;
                                        if let Some(size) = progress.total_bytes() {
                                            self.set_phase_total(&job.id, size).await;
                                            self.update_job_stats(&job.id, Some(format!("0 B / ~{}", format_bytes(size))), None, Some("download".into()), Some(format!("1/{}", progress.total()))).await;
                                        }
                                    }
                                }
                            }
                        }
                        if let Some(pct) = progress.observe(&line) {
                            if let Some(size) = progress.total_bytes() {
                                self.set_phase_total(&job.id, size).await;
                            }
                            let step = format!("{}/{}", progress.step(), progress.total());
                            self.update_job(
                                &job.id,
                                None,
                                Some(pct),
                                Some(JobStage::Code("downloading")),
                                None,
                                None,
                            )
                            .await;
                            self.update_job_stats(
                                &job.id,
                                progress.size_text.clone(),
                                progress.speed_text.clone(),
                                Some("download".into()),
                                Some(step),
                            )
                            .await;
                        } else if line.contains("[Merger]") || line.contains("Merging formats") {
                            self.update_job(
                                &job.id,
                                None,
                                Some(99),
                                Some(JobStage::Code("merging")),
                                None,
                                None,
                            )
                            .await;
                        }
                    }
                }
            }

        }, child.wait_with_output());
        let _ = fs::remove_dir_all(job_dir.join(".ytdlp-tmp"));
        let out = out.map_err(|e| format!("yt-dlp failed: {e}"))?;

        if !out.status.success() {
            let err = String::from_utf8_lossy(&out.stderr).trim().to_string();
            return Err(if err.is_empty() {
                format!("yt-dlp exited with status {}", out.status)
            } else {
                crate::tools::explain_ytdlp_error(&err, &self.bin_dir)
            });
        }

        let entries = fs::read_dir(job_dir).map_err(|e| e.to_string())?;
        let mut fallback: Option<PathBuf> = None;
        for entry in entries.flatten() {
            let p = entry.path();
            let name = p.file_name().and_then(|s| s.to_str()).unwrap_or("");
            if !entry.file_type().map(|kind| kind.is_file()).unwrap_or(false)
                || name.starts_with(".ytdlp-tmp") || name.ends_with(".tmp")
                || name.ends_with(".part") || name.ends_with(".ytdl") || name.ends_with(".info.json") {
                continue;
            }
            if name.ends_with(".mp4") {
                return Ok(p);
            }
            fallback = Some(p);
        }

        fallback.ok_or_else(|| "Download finished but output file was not found".to_string())
    }

    async fn set_phase_total(&self, id: &str, bytes: u64) {
        let mut state = self.inner.lock().await;
        if let Some(job) = state.jobs.iter_mut().find(|j| j.id == id && j.status != "cancelled") {
            job.phase_total_bytes.get_or_insert(bytes);
        }
        self.persist_locked(&state.jobs);
    }

    async fn mark_retrying(&self, id: &str) {
        let mut state = self.inner.lock().await;
        if let Some(job) = state.jobs.iter_mut().find(|j| j.id == id && j.status != "cancelled") {
            job.retrying = true;
        }
        self.persist_locked(&state.jobs);
    }

    async fn push_upload_progress(&self, id: &str, pct: u8, size_part: Option<String>, speed_part: Option<String>) {
        self.update_job(id, None, Some(pct), Some(JobStage::Code("uploading")), None, None).await;
        self.update_job_stats(id, size_part, speed_part, Some("upload".into()), Some("1/1".into())).await;
    }

    async fn mark_upload_retry(&self, id: &str, line: &str) -> Option<&'static str> {
        let event = upload_retry_event(line)?;
        let mut state = self.inner.lock().await;
        if let Some(job) = state.jobs.iter_mut().find(|j| j.id == id && j.status != "cancelled") {
            job.retrying = true;
        }
        self.persist_locked(&state.jobs);
        Some(event)
    }

    /// rclone leaves `<name>.<rand>.partial` in the destination when killed mid-upload. Sweep them.
    async fn cleanup_remote_partials(&self, dest: &str, name: &str) {
        let Some(rclone) = find_binary("rclone", &self.bin_dir) else { return };
        let env_path = build_env_path(&self.bin_dir);
        let Ok(out) = Command::new(&rclone)
            .env("PATH", &env_path)
            .args(["lsf", dest, "--files-only"])
            .output()
            .await
        else {
            return;
        };
        if !out.status.success() {
            return;
        }
        for line in String::from_utf8_lossy(&out.stdout).lines() {
            let file = line.trim();
            if file.starts_with(name) && file.ends_with(".partial") {
                let _ = Command::new(&rclone)
                    .env("PATH", &env_path)
                    .args(["deletefile", &join_remote(dest, file)])
                    .output()
                    .await;
            }
        }
    }

    /// One automatic retry on stall. `rclone copy` skips a destination file that already matches
    /// (size+modtime), and stale `.partial` files are swept first, so a retry cannot duplicate.
    async fn upload_to_cloud(&self, job: &Job, file_path: &Path) -> Result<(), String> {
        let name = file_path.file_name().map(|n| n.to_string_lossy().into_owned()).unwrap_or_default();
        let mut log = UploadLog::open(
            &self.data_dir,
            &job.id,
            &job.remote,
            &name,
            fs::metadata(file_path).map(|m| m.len()).unwrap_or(0),
        );
        let result = match self.upload_once(job, file_path, &mut log, 1).await {
            Err(e) if e.starts_with(UPLOAD_STALL_PREFIX) => {
                log.line("event=stall-auto-retry");
                self.append_upload_retry_log(job, "stall-auto-retry").await;
                if !name.is_empty() {
                    self.cleanup_remote_partials(&job.remote, &name).await;
                }
                self.upload_once(job, file_path, &mut log, 2).await
            }
            r => r,
        };
        result.map_err(|e| {
            let tail = log.tail();
            format!("{e}\n--- upload log: {} ---\n{tail}", log.path.display())
        })
    }

    /// rc server could not bind (rclone exits at once): rerun once on the stderr-only path.
    async fn upload_once(&self, job: &Job, file_path: &Path, log: &mut UploadLog, attempt: u32) -> Result<(), String> {
        match self.upload_attempt(job, file_path, true, log, attempt).await {
            Err(e) if e.contains(RC_BIND_FAIL) => {
                log.line(&format!("attempt={attempt} event=rc-fallback bind-failed; rerunning without rc"));
                self.append_upload_retry_log(job, "rc-fallback bind-failed").await;
                self.upload_attempt(job, file_path, false, log, attempt).await
            }
            r => r,
        }
    }

    async fn upload_attempt(&self, job: &Job, file_path: &Path, use_rc: bool, log: &mut UploadLog, attempt: u32) -> Result<(), String> {
        let rclone = find_binary("rclone", &self.bin_dir)
            .ok_or_else(|| "rclone is not installed".to_string())?;
        let total_bytes = fs::metadata(file_path).map(|m| m.len()).unwrap_or(0);
        if total_bytes > 0 {
            self.set_phase_total(&job.id, total_bytes).await;
            self.update_job_stats(
                &job.id,
                Some(format!("0 B / {}", format_bytes(total_bytes))),
                None,
                None,
                None,
            )
            .await;
        }

        // rc: loopback only, port chosen by rclone (:0, announced on stderr), random per-run credentials
        // via env (not argv). --rc-no-auth is avoided: unauthenticated `config/dump` returns the Drive token.
        let rc_pass = Uuid::new_v4().to_string();
        let args: Vec<String> = [
            "copy",
            &file_path.to_string_lossy(),
            &job.remote,
            "--drive-chunk-size=64M",
            "--low-level-retries=10",
            "--retries=1",
            "--timeout=5m",
            "--stats=1s",
            "--stats-one-line",
            "--use-json-log",
            "-v",
        ]
        .iter()
        .map(|s| s.to_string())
        .collect();
        // argv carries no secret (credentials travel via env): safe to log verbatim
        log.line(&format!(
            "attempt={attempt} rc={} cmd=\"rclone {}{}\"",
            if use_rc { "yes" } else { "no" },
            args.join(" "),
            if use_rc { " --rc --rc-addr=127.0.0.1:0" } else { "" }
        ));
        let mut cmd = Command::new(rclone);
        cmd.args(&args);
        if use_rc {
            cmd.args(["--rc", "--rc-addr=127.0.0.1:0"])
                .env("RCLONE_RC_USER", "ytcs")
                .env("RCLONE_RC_PASS", &rc_pass);
        }
        // kill_on_drop + child.kill() end the process, and its rc server with it.
        let mut child = cmd
            .env("PATH", build_env_path(&self.bin_dir))
            .stdout(Stdio::null())
            .stderr(Stdio::piped())
            .kill_on_drop(true)
            .spawn()
            .map_err(|e| format!("Failed to start rclone: {e}"))?;

        let mut stderr_tail = String::new();
        let mut stalled = false;
        let mut stall_limit = self.stall_limit;
        let mut rc_summary = String::new();
        if let Some(stderr) = child.stderr.take() {
            let mut lines = BufReader::new(stderr).lines();
            let mut progress = UploadProgress::new(total_bytes);
            let started = std::time::Instant::now();
            // stderr-only watchdog: used when rc is off/unavailable (clamped, see StallWatch)
            let mut watch = StallWatch::new(started);
            let mut rc_watch = RcWatch::new(started);
            let mut rc: Option<RcClient> = None;
            let mut rc_fails = 0u8;
            let mut rc_errors = 0u64;
            let mut rc_given_up = !use_rc;
            let mut last_poll = started;
            let mut last_stats_log = started;
            let mut last_stats_sig: Option<(u64, bool, Option<String>)> = None;
            let file_name = file_path.file_name().map(|n| n.to_string_lossy().into_owned()).unwrap_or_default();
            let tick = (self.stall_limit / 4)
                .min(self.rc_poll)
                .clamp(std::time::Duration::from_millis(50), std::time::Duration::from_secs(5));
            loop {
                let line = match tokio::time::timeout(tick, lines.next_line()).await {
                    Ok(Ok(Some(line))) => Some(line),
                    Ok(_) => break,
                    Err(_) => None,
                };
                if let Some(line) = line {
                    stderr_tail.push_str(&line);
                    stderr_tail.push('\n');
                    if let Some(event) = self.mark_upload_retry(&job.id, &line).await {
                        log.line(&format!("attempt={attempt} event={event}"));
                        self.append_upload_retry_log(job, event).await;
                    }
                    if important_stderr(&line) {
                        log.line(&format!("attempt={attempt} stderr: {line}"));
                    }
                    if stderr_tail.len() > 2000 {
                        let mut start = stderr_tail.len() - 1500;
                        while !stderr_tail.is_char_boundary(start) {
                            start += 1;
                        }
                        stderr_tail = stderr_tail[start..].to_string();
                    }
                    if !rc_given_up && rc.is_none() {
                        if let Some(url) = parse_rc_url(&line) {
                            if let Some(client) = RcClient::new(url.clone(), rc_pass.clone()) {
                                log.line(&format!("attempt={attempt} rc listening on {url}"));
                                let now = std::time::Instant::now();
                                rc = Some(client);
                                rc_watch = RcWatch::new(now);
                                last_poll = now - self.rc_poll; // poll right away
                            }
                        }
                    }
                    if rc.is_none() {
                        if let Some((transferred, _, _)) = parse_rclone_progress(&line) {
                            // raw wire bytes keep growing on retransfers: feed the clamped counter
                            let unique = if total_bytes > 0 { transferred.min(total_bytes) } else { transferred };
                            watch.observe(unique, std::time::Instant::now());
                        }
                        if let Some((pct, size_part, speed_part)) = progress.observe(&line) {
                            self.push_upload_progress(&job.id, pct, size_part, speed_part).await;
                        }
                    }
                }
                if let Some(client) = &rc {
                    if last_poll.elapsed() >= self.rc_poll {
                        last_poll = std::time::Instant::now();
                        match client.stats().await {
                            Ok(stats) => {
                                rc_fails = 0;
                                let cur = stats.current(&file_name).map(|t| {
                                    let size = if t.size > 0 { t.size } else { total_bytes };
                                    (if size > 0 { t.bytes.min(size) } else { t.bytes }, size)
                                });
                                rc_summary = stats.summary(cur);
                                let sig = Some((stats.errors, stats.retry_error, stats.last_error.clone()));
                                if sig != last_stats_sig || last_stats_log.elapsed() >= std::time::Duration::from_secs(30) {
                                    last_stats_log = std::time::Instant::now();
                                    last_stats_sig = sig;
                                    log.line(&format!("attempt={attempt} stats: {rc_summary}"));
                                }
                                if stats.errors > rc_errors || stats.retry_error {
                                    if stats.errors > rc_errors {
                                        log.line(&format!("attempt={attempt} event=rc-error {rc_summary}"));
                                        self.append_upload_retry_log(job, &format!("rc-error {rc_summary}")).await;
                                    }
                                    rc_errors = stats.errors;
                                    self.mark_retrying(&job.id).await;
                                }
                                if let Some((unique, size)) = cur {
                                    rc_watch.observe(unique, size, std::time::Instant::now());
                                    let (pct, size_part) = progress.observe_unique(unique);
                                    let speed = stats.current(&file_name).map(|t| t.speed).filter(|s| *s > 0.0).map(|s| format_bytes(s as u64));
                                    self.push_upload_progress(&job.id, pct, size_part, speed).await;
                                }
                            }
                            Err(e) => {
                                rc_fails += 1;
                                if rc_fails >= RC_MAX_FAILS {
                                    log.line(&format!("attempt={attempt} event=rc-fallback poll-failed: {e}"));
                                    self.append_upload_retry_log(job, &format!("rc-fallback poll-failed: {e}")).await;
                                    rc = None;
                                    rc_given_up = true;
                                    watch = StallWatch::new(std::time::Instant::now());
                                }
                            }
                        }
                    }
                }
                let now = std::time::Instant::now();
                let hit = if rc.is_some() {
                    stall_limit = rc_watch.limit(self.stall_limit, self.finalize_limit);
                    rc_watch.stalled(now, self.stall_limit, self.finalize_limit)
                } else {
                    stall_limit = self.stall_limit;
                    watch.stalled(now, self.stall_limit)
                };
                if hit {
                    stalled = true;
                    break;
                }
            }
            if use_rc && !rc_given_up && rc.is_none() {
                log.line(&format!("attempt={attempt} event=rc-no-announce (stderr-only progress)"));
                self.append_upload_retry_log(job, "rc-no-announce (stderr-only progress)").await;
            }
        }

        if stalled {
            let _ = child.kill().await;
            let event = format!("stall-killed attempt={attempt} bytes_total={total_bytes} rc=[{rc_summary}] tail={}", stderr_tail.trim().replace('\n', " | "));
            log.line(&event);
            self.append_upload_retry_log(job, &event).await;
            return Err(format!(
                "{UPLOAD_STALL_PREFIX}: no progress for {:.1}s (rclone killed). Retry the job.",
                stall_limit.as_secs_f32()
            ));
        }

        // stderr closed but process may linger (finalize hang): bounded wait, then kill.
        let status = match tokio::time::timeout(self.exit_grace, child.wait()).await {
            Ok(r) => r.map_err(|e| format!("rclone failed: {e}"))?,
            Err(_) => {
                let _ = child.kill().await;
                log.line(&format!("attempt={attempt} event=exit-hang-killed"));
                self.append_upload_retry_log(job, "exit-hang-killed").await;
                return Err(format!("{UPLOAD_STALL_PREFIX}: rclone did not exit after output closed (killed)."));
            }
        };

        if !status.success() {
            return Err(if stderr_tail.trim().is_empty() {
                format!("rclone exited with status {status}")
            } else {
                stderr_tail.trim().to_string()
            });
        }
        if total_bytes > 0 {
            self.update_job_stats(
                &job.id,
                Some(format_bytes(total_bytes)),
                None,
                None,
                None,
            )
            .await;
        }
        Ok(())
    }
}

/// Runs the two Drive scans in order, reporting `(done, total)` after each.
/// Video scan failure aborts the sync; subtitle scan failure yields `None` (= unknown,
/// never a false "no sub").
async fn run_sync_scans<V, S>(
    videos: impl Future<Output = Result<V, String>>,
    subs: impl Future<Output = Result<S, String>>,
    on_progress: &mut impl FnMut(usize, usize),
) -> Result<(V, Option<S>), String> {
    const TOTAL: usize = 2;
    on_progress(0, TOTAL);
    let scanned = videos.await?;
    on_progress(1, TOTAL);
    let subtitled = subs.await.ok();
    on_progress(TOTAL, TOTAL);
    Ok((scanned, subtitled))
}

/// One row of the unified Cloud Library (`get_cloud_library`), deduped by `video_id`
/// across cloud files + local jobs + local subtitle cache (owner decision: backend dedupes).
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CloudLibraryItem {
    pub video_id: String,
    pub title: String,
    /// Cloud location; `None` = only known locally (jobs / subtitle cache).
    pub remote_path: Option<String>,
    /// Channel / subfolder under `rclone_remote` (or job's channel name fallback).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub channel_folder: Option<String>,
    pub size: Option<u64>,
    /// RFC3339 cloud modtime; `None` for local-only rows or pre-B1 caches.
    pub modified_at: Option<String>,
    /// `None` = unknown. B2 fills it from the `_ytcs_subtitles` scan.
    pub has_sub: Option<bool>,
}

pub fn build_cloud_library(
    saved_files: &HashMap<String, CloudFileInfo>,
    jobs: &[Job],
    subs: &[crate::translate::SubtitleSummary],
    subtitled: Option<&HashSet<String>>,
    remote_root: &str,
) -> Vec<CloudLibraryItem> {
    let mut items: HashMap<String, CloudLibraryItem> = HashMap::new();
    for (vid, info) in saved_files {
        let channel_folder = crate::library_meta::extract_channel_folder(remote_root, &info.remote_path);
        items.insert(
            vid.clone(),
            CloudLibraryItem {
                video_id: vid.clone(),
                title: info.title.clone(),
                remote_path: Some(info.remote_path.clone()),
                channel_folder,
                size: Some(info.size),
                modified_at: info.modified_at.clone(),
                has_sub: None,
            },
        );
    }
    // Title priority: job > subtitle cache > filename (filenames are filesystem-sanitized).
    // Only enrich videos present on Drive (`saved_files`) so Thư viện Cloud matches Drive count.
    let mut titled: HashSet<String> = HashSet::new();
    for job in jobs {
        let Some(vid) = job.video_id.as_deref() else {
            continue;
        };
        let Some(entry) = items.get_mut(vid) else {
            continue;
        };
        if !job.title.is_empty() && titled.insert(vid.to_string()) {
            entry.title = job.title.clone();
        }
        if entry.channel_folder.is_none() {
            let ch = job.channel_name.trim();
            if !ch.is_empty()
                && !ch.eq_ignore_ascii_case("unknown channel")
                && !ch.eq_ignore_ascii_case("local imports")
            {
                entry.channel_folder = Some(ch.to_string());
            }
        }
    }
    for sub in subs {
        if sub.video_id.is_empty() {
            continue;
        }
        let Some(entry) = items.get_mut(&sub.video_id) else {
            continue;
        };
        if !sub.title.is_empty() && titled.insert(sub.video_id.clone()) {
            entry.title = sub.title.clone();
        }
    }
    let mut out: Vec<CloudLibraryItem> = items.into_values().collect();
    if let Some(ids) = subtitled {
        for item in out.iter_mut() {
            item.has_sub = Some(ids.contains(&item.video_id));
        }
    }
    out.sort_by(|a, b| {
        b.modified_at
            .cmp(&a.modified_at)
            .then_with(|| a.video_id.cmp(&b.video_id))
    });
    out
}

#[cfg(test)]
mod library_tests {
    use super::*;
    use crate::translate::SubtitleSummary;

    fn job(video_id: &str, title: &str) -> Job {
        Job {
            id: Uuid::new_v4().to_string(),
            kind: "cloud".to_string(),
            url: format!("https://youtu.be/{video_id}"),
            video_id: Some(video_id.to_string()),
            title: title.to_string(),
            channel_name: String::new(),
            channel_id: None,
            timestamp: 0,
            quality: "1080p".to_string(),
            remote: "gdrive:Saved".to_string(),
            status: "done".to_string(),
            progress: 100,
            stage_text: String::new(),
            stage_code: Some("saved".to_string()),
            file_name: Some(format!("x [{video_id}].mp4")),
            size_text: None,
            speed_text: None,
            phase: None,
            step: None,
            config_snapshot: None,
            subtitle_mode: None,
            subtitle_decision: None,
            subtitle_source: None,
            subtitle_reason: None,
            detected_audio_lang: None,
            has_foreign_hardsub: None,
            phases: None,
            tracks: None,
            steps: None,
            providers: None,
            translation_run_id: None,
            resume_from_run_id: None,
            phase_progress: 0,
            phase_total_bytes: None,
            retrying: false,
            error_phase: None,
            error: None,
            created_at: "2026-12-01T00:00:00Z".to_string(),
            updated_at: "2026-12-01T00:00:00Z".to_string(),
            origin: "youtube".to_string(),
            local_source_path: None,
            upload_to_cloud: true,
            remux_to_mp4: false,
        }
    }

    #[tokio::test]
    async fn evidence_cleanup_waits_for_running_failed_and_stopped_jobs() {
        let dir = std::env::temp_dir().join(format!("ytcs-ocr-job-{}", Uuid::new_v4()));
        fs::create_dir_all(dir.join("subtitles")).unwrap();
        fs::write(dir.join("subtitles/abc_vi.json"), br#"{"videoId":"abc","targetLang":"vi","source":"hardsub-ocr","cues":[]}"#).unwrap();
        let root = crate::ocr::evidence::evidence_root(&dir, "abc");
        fs::create_dir_all(&root).unwrap();
        fs::write(root.join("frame.jpg"), b"fixture").unwrap();
        let manager = JobManager::new(dir.clone(), dir.clone());
        let mut fixture = job("abc", "fixture");
        for status in ["queued", "error", "cancelled"] {
            fixture.status = status.into();
            manager.inner.lock().await.jobs = vec![fixture.clone()];
            assert!(!manager.cleanup_reviewed_evidence_if_idle("abc_vi.json").await.unwrap());
            assert!(root.exists());
        }
        fixture.status = "done".into();
        manager.inner.lock().await.jobs = vec![fixture.clone()];
        manager.inner.lock().await.running_jobs.insert(fixture.id.clone());
        assert!(!manager.cleanup_reviewed_evidence_if_idle("abc_vi.json").await.unwrap());
        manager.inner.lock().await.running_jobs.remove(&fixture.id);
        let (events_tx, _) = tokio::sync::broadcast::channel(1);
        let (_, outcome_rx) = tokio::sync::watch::channel(None);
        manager.in_flight_translations.lock().unwrap().insert("abc::vi".into(), InFlightTranslation {
            events_tx, outcome_rx, subscribers: 1, cancel_tx: None, run_id: None,
        });
        assert!(!manager.cleanup_reviewed_evidence_if_idle("abc_vi.json").await.unwrap());
        manager.in_flight_translations.lock().unwrap().remove("abc::vi");
        assert!(manager.cleanup_reviewed_evidence_if_idle("abc_vi.json").await.unwrap());
        assert!(!root.exists());
    }

    #[tokio::test]
    async fn manual_review_save_cleans_only_after_cues_and_signs_resolved() {
        let dir = std::env::temp_dir().join(format!("ytcs-ocr-save-{}", Uuid::new_v4()));
        fs::create_dir_all(dir.join("subtitles")).unwrap();
        let path = dir.join("subtitles/abc_vi.json");
        let document = serde_json::json!({"videoId":"abc","targetLang":"vi","source":"hardsub-ocr",
            "cues":[{"startMs":0,"endMs":1000,"original":"text!","translated":"x",
                "ocrReview":{"suggestion":{"kind":"trim","keep":"text","locked":false,"stableFrames":2,"reason":"noise"}}}],
            "signs":[{"startMs":1000,"endMs":2000,"original":"sign","translated":"","xPct":0,"yPct":0,"wPct":10,"hPct":10,"fgHex":"#fff","bgHex":"#000","solidPlate":true,"fontStyle":"normal","reviewStatus":"pending"}]});
        let raw = serde_json::to_vec(&document).unwrap();
        fs::write(&path, &raw).unwrap();
        let root = crate::ocr::evidence::evidence_root(&dir, "abc");
        fs::create_dir_all(&root).unwrap();
        fs::write(root.join("frame.jpg"), b"fixture").unwrap();
        let manager = JobManager::new(dir.clone(), dir.clone());
        let first: crate::translate::StagedOcrChange = serde_json::from_value(serde_json::json!({"action":"keep","cueIndex":0,"expectedStartMs":0,"expectedOriginal":"text!"})).unwrap();
        let saved = crate::translate::commit_ocr_review_changes(&dir, "abc_vi.json", &crate::translate::cache_token(&raw), vec![first], 2).unwrap();
        assert!(!manager.cleanup_reviewed_evidence_if_idle("abc_vi.json").await.unwrap());
        assert!(root.exists());
        let second: crate::translate::StagedOcrChange = serde_json::from_value(serde_json::json!({"action":"reject_sign","cueIndex":0,"expectedStartMs":1000,"expectedOriginal":"sign"})).unwrap();
        crate::translate::commit_ocr_review_changes(&dir, "abc_vi.json", &saved.token, vec![second], 2).unwrap();
        assert!(root.exists());
        assert!(manager.cleanup_reviewed_evidence_if_idle("abc_vi.json").await.unwrap());
        assert!(!root.exists());
    }

    fn sub(video_id: &str, title: &str) -> SubtitleSummary {
        SubtitleSummary {
            complete: true,
            file_name: format!("{video_id}_vi.json"),
            video_id: video_id.to_string(),
            title: title.to_string(),
            target_lang: "vi".to_string(),
            source: "whisper".to_string(),
            ocr_engine: None,
            line_count: 3,
            sign_count: 0,
            pending_sign_count: 0,
            mismatch_count: 0,
            duplicate_count: 0,
            noise_count: 0,
            reviewed_count: 0,
            size_bytes: 64,
            is_old_version: false,
            is_draft: false,
            updated_at: None,
            backup_count: 0,
            backup_total_bytes: 0,
            backup_duplicate_count: 0,
        }
    }

    #[test]
    fn dedupes_video_id_across_sources() {
        let mut saved = HashMap::new();
        saved.insert(
            "abc123XY".to_string(),
            CloudFileInfo {
                remote_path: "gdrive:Saved/x [abc123XY].mp4".to_string(),
                size: 5,
                modified_at: Some("2026-12-01T00:00:00Z".to_string()),
                title: "File title".to_string(),
            },
        );
        let jobs = vec![job("abc123XY", "Job title"), job("abc123XY", "Older job")];
        let subs = vec![sub("abc123XY", "Sub title vi"), sub("abc123XY", "Sub title en")];

        let items = build_cloud_library(&saved, &jobs, &subs, None, "gdrive:Saved");
        assert_eq!(items.len(), 1);
        assert_eq!(items[0].video_id, "abc123XY");
        assert_eq!(items[0].title, "Job title");
        assert_eq!(items[0].size, Some(5));
    }

    #[test]
    fn get_cloud_library_returns_full_fields() {
        let mut saved = HashMap::new();
        saved.insert(
            "abc123XY".to_string(),
            CloudFileInfo {
                remote_path: "gdrive:Saved/x [abc123XY].mp4".to_string(),
                size: 5,
                modified_at: Some("2026-12-01T00:00:00Z".to_string()),
                title: "File title".to_string(),
            },
        );
        saved.insert(
            "driveSubTitle1".to_string(),
            CloudFileInfo {
                remote_path: "gdrive:Saved/ChannelX/y [driveSubTitle1].mp4".to_string(),
                size: 9,
                modified_at: Some("2026-11-30T00:00:00Z".to_string()),
                title: "Drive filename title".to_string(),
            },
        );
        let jobs = vec![
            job("abc123XY", "Job title"),
            job("localOnly1", "Local only"),
        ];
        let subs = vec![
            sub("driveSubTitle1", "Sub fallback title"),
            sub("subOnly1", "Sub only"),
        ];

        let subtitled: HashSet<String> = ["abc123XY".to_string()].into_iter().collect();
        let items = build_cloud_library(&saved, &jobs, &subs, Some(&subtitled), "gdrive:Saved");
        assert_eq!(items.len(), 2);

        // Newest cloud modtime first; job title wins over filename title; local-only rows excluded.
        assert_eq!(items[0].video_id, "abc123XY");
        assert_eq!(items[0].title, "Job title");
        assert_eq!(items[0].remote_path.as_deref(), Some("gdrive:Saved/x [abc123XY].mp4"));
        assert_eq!(items[0].channel_folder, None);
        assert_eq!(items[0].size, Some(5));
        assert_eq!(items[0].modified_at.as_deref(), Some("2026-12-01T00:00:00Z"));
        assert_eq!(items[0].has_sub, Some(true));

        assert_eq!(items[1].video_id, "driveSubTitle1");
        assert_eq!(items[1].title, "Sub fallback title");
        assert_eq!(items[1].channel_folder.as_deref(), Some("ChannelX"));
        assert_eq!(items[1].has_sub, Some(false));
        assert!(items.iter().all(|i| i.video_id != "localOnly1" && i.video_id != "subOnly1"));
    }

    #[test]
    fn has_sub_unknown_when_scan_failed() {
        let mut saved = HashMap::new();
        saved.insert(
            "abc123XY".to_string(),
            CloudFileInfo {
                remote_path: "gdrive:Saved/x [abc123XY].mp4".to_string(),
                size: 5,
                modified_at: None,
                title: "t".to_string(),
            },
        );
        let items = build_cloud_library(&saved, &[], &[], None, "gdrive:Saved");
        assert_eq!(items[0].has_sub, None);
    }

    #[tokio::test(flavor = "current_thread")]
    async fn sync_progress_is_monotonic_and_sub_failure_is_unknown() {
        let mut events = vec![];
        let ok = run_sync_scans(
            async { Ok::<_, String>(1) },
            async { Ok::<_, String>(2) },
            &mut |done, total| events.push((done, total)),
        )
        .await
        .unwrap();
        assert_eq!(ok, (1, Some(2)));
        assert_eq!(events, vec![(0, 2), (1, 2), (2, 2)]);
        assert!(events.windows(2).all(|w| w[0].0 <= w[1].0 && w[1].0 <= w[1].1));

        let failed = run_sync_scans(
            async { Ok::<_, String>(1) },
            async { Err::<i32, _>("rclone timeout".to_string()) },
            &mut |_, _| {},
        )
        .await
        .unwrap();
        assert_eq!(failed, (1, None));
    }
}

#[cfg(test)]
mod done_limit_tests {
    use super::*;

    fn cloud_job(id: &str, kind: &str, status: &str, updated_at: DateTime<Utc>) -> Job {
        serde_json::from_value(serde_json::json!({
            "id": id, "kind": kind, "url": "https://example.invalid/video",
            "videoId": id, "title": id, "channelName": "", "timestamp": 0,
            "quality": "1080p", "remote": "", "status": status, "progress": 100,
            "stageText": "", "fileName": null, "error": null,
            "createdAt": "2026-01-01T00:00:00Z", "updatedAt": updated_at.to_rfc3339()
        }))
        .unwrap()
    }

    #[tokio::test(flavor = "current_thread")]
    async fn done_cloud_jobs_limit_ttl_and_clear() {
        let dir = std::env::temp_dir().join(format!("ytcs-done-limit-{}", Uuid::new_v4()));
        fs::create_dir_all(&dir).unwrap();
        let manager = JobManager::new(dir.clone(), dir.join("bin"));
        let now = Utc::now();
        let expired = cloud_job("expired", "cloud", "done", now - TimeDelta::hours(24));
        assert!(recent_done_cloud_ids(&[expired], now).is_empty());
        {
            let mut state = manager.inner.lock().await;
            state.jobs.push(cloud_job("c1", "cloud", "done", now - TimeDelta::hours(1)));
            state.jobs.push(cloud_job("c2", "cloud", "done", now - TimeDelta::hours(2)));
            state.jobs.push(cloud_job("c3", "cloud", "done", now - TimeDelta::hours(3)));
            state.jobs.push(cloud_job("c4", "cloud", "done", now - TimeDelta::hours(4)));
            state.jobs.push(cloud_job("c30", "cloud", "done", now - TimeDelta::hours(30)));
            state.jobs.push(cloud_job("t1", "translate", "done", now - TimeDelta::hours(1)));
            state.jobs.push(cloud_job("run", "cloud", "downloading", now));
        }
        let mut visible: Vec<String> = manager.list_visible().await.into_iter().map(|j| j.id).collect();
        visible.sort();
        assert_eq!(visible, vec!["c1", "c2", "c3", "run", "t1"]);
        assert_eq!(manager.clear_done_cloud_jobs().await.unwrap(), 5);
        let persisted = JobManager::load_history(&dir);
        assert_eq!(persisted.len(), 2);
        assert!(persisted.iter().all(|job| !is_done_cloud(job)));
        let mut left: Vec<String> = manager.list().await.into_iter().map(|j| j.id).collect();
        left.sort();
        assert_eq!(left, vec!["run", "t1"]);
        fs::remove_dir_all(dir).unwrap();
    }

    #[tokio::test(flavor = "current_thread")]
    async fn clear_done_cloud_jobs_preserves_state_on_write_failure() {
        let dir = std::env::temp_dir().join(format!("ytcs-done-error-{}", Uuid::new_v4()));
        fs::create_dir_all(&dir).unwrap();
        let invalid_dir = dir.join("not-a-directory");
        fs::write(&invalid_dir, b"unchanged").unwrap();
        let manager = JobManager::new(invalid_dir.clone(), dir.join("bin"));
        manager.inner.lock().await.jobs.push(cloud_job("done", "cloud", "done", Utc::now()));
        assert!(manager.clear_done_cloud_jobs().await.is_err());
        assert_eq!(manager.list().await[0].id, "done");
        assert_eq!(fs::read(&invalid_dir).unwrap(), b"unchanged");
        fs::remove_dir_all(dir).unwrap();
    }

    #[tokio::test(flavor = "current_thread")]
    async fn clear_done_cloud_jobs_preserves_state_on_rename_failure() {
        let dir = std::env::temp_dir().join(format!("ytcs-done-rename-{}", Uuid::new_v4()));
        fs::create_dir_all(dir.join("jobs.json")).unwrap();
        let manager = JobManager::new(dir.clone(), dir.join("bin"));
        manager.inner.lock().await.jobs.push(cloud_job("done", "cloud", "done", Utc::now()));
        assert!(manager.clear_done_cloud_jobs().await.is_err());
        assert_eq!(manager.list().await[0].id, "done");
        assert_eq!(fs::read_dir(&dir).unwrap().count(), 1);
        let _ = fs::remove_dir_all(dir);
    }
}

#[cfg(test)]
mod coordinator_tests {
    use super::*;
    use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering as AtomicOrdering};

    fn fake_bundle(video_id: &str, target_lang: &str) -> SubtitleBundle {
        SubtitleBundle {
            schema_version: 2,
            rev: 1,
            media_fingerprint: String::new(),
            source_fp: String::new(),
            config_fp: String::new(),
            model_version: String::new(),
            prompt_version: String::new(),
            coverage: Vec::new(),
            raw_coverage: Vec::new(),
            ocr_review_history: Vec::new(),
            video_id: video_id.to_string(),
            title: "Test Video".to_string(),
            target_lang: target_lang.to_string(),
            source: "hardsub-ocr".to_string(),
            ocr_engine: Some("apple-vision".to_string()),
            hardsub_box: None,
            partial: false,
            glossary: Default::default(),
            cast: Default::default(),
            speaker_overrides: Default::default(),
            scene_note: String::new(),
            signs: Vec::new(),
            run_id: None,
            cues: vec![crate::translate::SubtitleCue {
                state: crate::translate::CueState::Final,
                user_edited: false,
                id: "c1".into(),
                version: 1,
                start_ms: 0,
                end_ms: 1000,
                original: "你好".into(),
                translated: "Xin chào".into(),
                speaker: None,
                ocr_review: None,
            }],
        }
    }

    #[tokio::test]
    async fn singleflight_runs_one_pipeline_for_same_video_and_target_lang() {
        let dir = std::env::temp_dir().join(format!("ytcs-sf-{}", Uuid::new_v4()));
        fs::create_dir_all(&dir).unwrap();
        let mgr = JobManager::new(dir.clone(), dir.join("bin"));
        let mut cfg = AppConfig::default();
        cfg.rclone_remote.clear();
        cfg.target_lang = "Vietnamese".to_string();

        let runs = Arc::new(AtomicUsize::new(0));
        let gate = Arc::new(tokio::sync::Notify::new());
        let started = Arc::new(tokio::sync::Notify::new());

        let mgr1 = Arc::clone(&mgr);
        let cfg1 = cfg.clone();
        let runs1 = Arc::clone(&runs);
        let gate1 = Arc::clone(&gate);
        let started1 = Arc::clone(&started);
        let ev1 = Arc::new(AtomicUsize::new(0));
        let ev1_c = Arc::clone(&ev1);

        let h1 = tokio::spawn(async move {
            mgr1.run_coordinated_translation_with(
                cfg1,
                "vidSame001".to_string(),
                None,
                move |_| {
                    ev1_c.fetch_add(1, AtomicOrdering::SeqCst);
                },
                move |_, _, cfg, vid, ev_tx| async move {
                    runs1.fetch_add(1, AtomicOrdering::SeqCst);
                    started1.notify_one();
                    gate1.notified().await;
                    let _ = ev_tx.send(TranslateEvent::stage(
                        50,
                        "process",
                        "translating",
                        "translate",
                        "Batch 1/1",
                    ));
                    Ok(fake_bundle(&vid, &cfg.target_lang))
                },
            )
            .await
        });

        started.notified().await;

        let mgr2 = Arc::clone(&mgr);
        let cfg2 = cfg.clone();
        let runs2 = Arc::clone(&runs);
        let ev2 = Arc::new(AtomicUsize::new(0));
        let ev2_c = Arc::clone(&ev2);
        let h2 = tokio::spawn(async move {
            mgr2.run_coordinated_translation_with(
                cfg2,
                "vidSame001".to_string(),
                None,
                move |_| {
                    ev2_c.fetch_add(1, AtomicOrdering::SeqCst);
                },
                move |_, _, cfg, vid, _| async move {
                    runs2.fetch_add(1, AtomicOrdering::SeqCst);
                    Ok(fake_bundle(&vid, &cfg.target_lang))
                },
            )
            .await
        });

        tokio::time::sleep(std::time::Duration::from_millis(25)).await;
        gate.notify_waiters();

        let r1 = h1.await.unwrap().unwrap();
        let r2 = h2.await.unwrap().unwrap();
        assert_eq!(runs.load(AtomicOrdering::SeqCst), 1);
        match (r1, r2) {
            (TranslateOutcome::Completed(b1), TranslateOutcome::Completed(b2)) => {
                assert_eq!(b1.video_id, "vidSame001");
                assert_eq!(b2.video_id, "vidSame001");
                assert_eq!(b1.cues.len(), 1);
                assert_eq!(b2.cues.len(), 1);
            }
            _ => panic!("expected Completed outcomes for both subscribers"),
        }
        assert!(ev1.load(AtomicOrdering::SeqCst) >= 1);
        assert!(ev2.load(AtomicOrdering::SeqCst) >= 1);

        // Different target_lang runs as a separate pipeline
        let mut cfg_en = cfg.clone();
        cfg_en.target_lang = "English".to_string();
        let runs3 = Arc::clone(&runs);
        let r3 = mgr
            .run_coordinated_translation_with(
                cfg_en,
                "vidSame001".to_string(),
                None,
                |_| {},
                move |_, _, cfg, vid, _| async move {
                    runs3.fetch_add(1, AtomicOrdering::SeqCst);
                    Ok(fake_bundle(&vid, &cfg.target_lang))
                },
            )
            .await
            .unwrap();
        assert_eq!(runs.load(AtomicOrdering::SeqCst), 2);
        assert!(matches!(r3, TranslateOutcome::Completed(b) if b.target_lang == "English"));

        let _ = fs::remove_dir_all(&dir);
    }

    #[tokio::test]
    async fn ref_counted_cancel_only_stops_pipeline_when_last_subscriber_cancels() {
        let dir = std::env::temp_dir().join(format!("ytcs-rc-{}", Uuid::new_v4()));
        fs::create_dir_all(&dir).unwrap();
        let mgr = JobManager::new(dir.clone(), dir.join("bin"));
        let mut cfg = AppConfig::default();
        cfg.rclone_remote.clear();

        // Case 1: 2 subscribers, cancel first -> pipeline completes for second subscriber
        let (tx1, rx1) = oneshot::channel();
        let (_tx2, rx2) = oneshot::channel();
        let cancelled_flag = Arc::new(AtomicBool::new(false));
        let started = Arc::new(tokio::sync::Notify::new());
        let finish_gate = Arc::new(tokio::sync::Notify::new());

        struct DropCancelFlag(Arc<AtomicBool>);
        impl Drop for DropCancelFlag {
            fn drop(&mut self) {
                self.0.store(true, AtomicOrdering::SeqCst);
            }
        }

        let mgr1 = Arc::clone(&mgr);
        let cfg1 = cfg.clone();
        let started1 = Arc::clone(&started);
        let gate1 = Arc::clone(&finish_gate);
        let cf1 = Arc::clone(&cancelled_flag);
        let h1 = tokio::spawn(async move {
            mgr1.run_coordinated_translation_with(
                cfg1,
                "vidCancel1".to_string(),
                Some(rx1),
                |_| {},
                move |_, _, cfg, vid, _| async move {
                    let _guard = DropCancelFlag(cf1);
                    started1.notify_one();
                    gate1.notified().await;
                    // Disarm drop flag on normal completion
                    std::mem::forget(_guard);
                    Ok(fake_bundle(&vid, &cfg.target_lang))
                },
            )
            .await
        });

        started.notified().await;
        let mgr2 = Arc::clone(&mgr);
        let cfg2 = cfg.clone();
        let h2 = tokio::spawn(async move {
            mgr2.run_coordinated_translation_with(
                cfg2,
                "vidCancel1".to_string(),
                Some(rx2),
                |_| {},
                |_, _, cfg, vid, _| async move { Ok(fake_bundle(&vid, &cfg.target_lang)) },
            )
            .await
        });

        tokio::time::sleep(std::time::Duration::from_millis(25)).await;
        let _ = tx1.send(());
        let r1 = h1.await.unwrap();
        assert_eq!(r1.err().as_deref(), Some("Cancelled"));
        assert!(!cancelled_flag.load(AtomicOrdering::SeqCst));

        finish_gate.notify_waiters();
        let r2 = h2.await.unwrap();
        assert!(matches!(r2, Ok(TranslateOutcome::Completed(_))));

        // Case 2: 2 subscribers, cancel BOTH -> pipeline future is dropped/cancelled
        let (tx_a, rx_a) = oneshot::channel();
        let (tx_b, rx_b) = oneshot::channel();
        let cancelled2 = Arc::new(AtomicBool::new(false));
        let started2 = Arc::new(tokio::sync::Notify::new());

        let mgr_a = Arc::clone(&mgr);
        let cfg_a = cfg.clone();
        let st_a = Arc::clone(&started2);
        let cf2 = Arc::clone(&cancelled2);
        let ha = tokio::spawn(async move {
            mgr_a
                .run_coordinated_translation_with(
                    cfg_a,
                    "vidCancel2".to_string(),
                    Some(rx_a),
                    |_| {},
                    move |_, _, _, _, _| async move {
                        let _guard = DropCancelFlag(cf2);
                        st_a.notify_one();
                        std::future::pending::<Result<SubtitleBundle, String>>().await
                    },
                )
                .await
        });

        started2.notified().await;
        let mgr_b = Arc::clone(&mgr);
        let cfg_b = cfg.clone();
        let hb = tokio::spawn(async move {
            mgr_b
                .run_coordinated_translation_with(
                    cfg_b,
                    "vidCancel2".to_string(),
                    Some(rx_b),
                    |_| {},
                    |_, _, cfg, vid, _| async move { Ok(fake_bundle(&vid, &cfg.target_lang)) },
                )
                .await
        });

        tokio::time::sleep(std::time::Duration::from_millis(25)).await;
        let _ = tx_a.send(());
        let _ = tx_b.send(());
        assert_eq!(ha.await.unwrap().err().as_deref(), Some("Cancelled"));
        assert_eq!(hb.await.unwrap().err().as_deref(), Some("Cancelled"));
        tokio::time::sleep(std::time::Duration::from_millis(25)).await;
        assert!(cancelled2.load(AtomicOrdering::SeqCst));

        let _ = fs::remove_dir_all(&dir);
    }

    #[tokio::test]
    async fn early_video_id_extraction_and_enqueue_dedup() {
        assert_eq!(
            extract_youtube_video_id("https://www.youtube.com/watch?v=k9X2mL4pQ1w&t=12s").as_deref(),
            Some("k9X2mL4pQ1w")
        );
        assert_eq!(
            extract_youtube_video_id("https://youtu.be/k9X2mL4pQ1w").as_deref(),
            Some("k9X2mL4pQ1w")
        );
        assert_eq!(
            extract_youtube_video_id("https://youtube.com/shorts/k9X2mL4pQ1w").as_deref(),
            Some("k9X2mL4pQ1w")
        );

        let dir = std::env::temp_dir().join(format!("ytcs-dedup-{}", Uuid::new_v4()));
        fs::create_dir_all(&dir).unwrap();
        let mgr = JobManager::new(dir.clone(), dir.join("bin"));
        // Pause pump by filling max_concurrent=0 in config.json so jobs stay queued deterministically
        fs::write(dir.join("config.json"), r#"{"maxConcurrent":0}"#).unwrap();

        let vid = extract_youtube_video_id("https://youtu.be/k9X2mL4pQ1w");
        let j1 = mgr
            .enqueue(EnqueueRequest {
                url: "https://youtu.be/k9X2mL4pQ1w".into(),
                video_id: vid.clone(),
                title: Some("Full P2".into()),
                channel_name: None,
                channel_id: None,
                timestamp: None,
                quality: None,
                subtitle_mode: None,
            })
            .await;
        let j2 = mgr
            .enqueue(EnqueueRequest {
                url: "https://www.youtube.com/watch?v=k9X2mL4pQ1w".into(),
                video_id: vid,
                title: Some("Full P2".into()),
                channel_name: None,
                channel_id: None,
                timestamp: None,
                quality: None,
                subtitle_mode: None,
            })
            .await;
        assert_eq!(j1.id, j2.id);
        assert_eq!(j1.video_id.as_deref(), Some("k9X2mL4pQ1w"));
        assert_eq!(mgr.list().await.len(), 1);

        let _ = fs::remove_dir_all(&dir);
    }

    #[cfg(unix)]
    struct IntegrationFixture {
        root: PathBuf,
        data_dir: PathBuf,
        bin_dir: PathBuf,
        mgr: Arc<JobManager>,
    }

    #[cfg(unix)]
    impl Drop for IntegrationFixture {
        fn drop(&mut self) {
            let _ = fs::remove_dir_all(&self.root);
        }
    }

    #[cfg(unix)]
    fn setup_integration_fixture() -> IntegrationFixture {
        use std::os::unix::fs::PermissionsExt;

        let root = std::env::temp_dir().join(format!("ytcs-coord-int-{}", Uuid::new_v4()));
        let data_dir = root.join("data");
        let bin_dir = root.join("bin");
        let temp_dir = root.join("tmp");
        let remote_dir = root.join("remote");
        fs::create_dir_all(&data_dir).unwrap();
        fs::create_dir_all(&bin_dir).unwrap();
        fs::create_dir_all(&temp_dir).unwrap();
        fs::create_dir_all(&remote_dir).unwrap();

        let mut cfg = AppConfig::default();
        cfg.temp_dir = temp_dir.to_string_lossy().into_owned();
        cfg.rclone_remote = "fake:YouTube Saved".to_string();
        cfg.target_lang = "Vietnamese".to_string();
        cfg.subtitle_mode = SubtitleEmbedMode::Always;
        cfg.max_concurrent = 4;
        cfg.group_by_channel = false;
        cfg.keep_local = false;
        fs::write(data_dir.join("config.json"), serde_json::to_string_pretty(&cfg).unwrap()).unwrap();

        let rclone_script = format!(
            r#"#!/bin/sh
LOG="{bin}/rclone.log"
REMOTE_ROOT="{remote}"
cmd="$1"
case "$cmd" in
  config)
    if [ "$2" = "show" ]; then
      printf 'type = local\ntoken = {{"access_token":"fake"}}\n'
      exit 0
    fi
    exit 0
    ;;
  copy)
    src="$2"; dest="$3"
    echo "copy $src $dest" >> "$LOG"
    case "$dest" in
      *_ytcs_subtitles*)
        echo "backup_subtitles" >> "$LOG"
        mkdir -p "$REMOTE_ROOT/_ytcs_subtitles"
        cp -R "$src"/. "$REMOTE_ROOT/_ytcs_subtitles/" 2>/dev/null || true
        ;;
      *)
        mkdir -p "$REMOTE_ROOT/upload"
        cp "$src" "$REMOTE_ROOT/upload/" 2>/dev/null || true
        printf '{{"level":"info","msg":"stats","stats":{{"bytes":100,"totalBytes":100,"bytesPerSecond":10}}}}\n' >&2
        ;;
    esac
    exit 0
    ;;
  lsf|deletefile|mkdir|copyto)
    exit 0
    ;;
  *)
    exit 0
    ;;
esac
"#,
            bin = bin_dir.to_string_lossy(),
            remote = remote_dir.to_string_lossy(),
        );
        let rclone_path = bin_dir.join("rclone");
        fs::write(&rclone_path, rclone_script).unwrap();
        fs::set_permissions(&rclone_path, fs::Permissions::from_mode(0o755)).unwrap();

        let ytdlp_script = r#"#!/bin/sh
out_tpl=""
url=""
while [ "$#" -gt 0 ]; do
  case "$1" in
    -o) out_tpl="$2"; shift 2 ;;
    *) url="$1"; shift ;;
  esac
done
vid=$(printf '%s' "$url" | sed -n 's/.*[?&]v=\([A-Za-z0-9_-]*\).*/\1/p')
if [ -z "$vid" ]; then
  vid=$(printf '%s' "$url" | sed -n 's/.*youtu\.be\/\([A-Za-z0-9_-]*\).*/\1/p')
fi
[ -z "$vid" ] && vid="vid00000001"
out_dir=$(dirname "$out_tpl")
mkdir -p "$out_dir"
mp4="$out_dir/Test Video [$vid].mp4"
info="$out_dir/Test Video [$vid].info.json"
printf 'FAKE_MP4_%s\n' "$vid" > "$mp4"
printf '{"id":"%s","title":"Test Video %s"}\n' "$vid" "$vid" > "$info"
echo "[download] 100% of 100B at 1.00MiB/s ETA 00:00"
exit 0
"#;
        let ytdlp_path = bin_dir.join("yt-dlp");
        fs::write(&ytdlp_path, ytdlp_script).unwrap();
        fs::set_permissions(&ytdlp_path, fs::Permissions::from_mode(0o755)).unwrap();

        let ffmpeg_script = r#"#!/bin/sh
has_y=0
prev=""
input=""
last=""
for a in "$@"; do
  [ "$a" = "-y" ] && has_y=1
  if [ "$prev" = "-i" ] && [ -z "$input" ]; then
    input="$a"
  fi
  prev="$a"
  last="$a"
done
if [ "$has_y" = 1 ] && [ -n "$input" ] && [ -n "$last" ]; then
  cp "$input" "$last"
  exit 0
fi
printf "Input #0, mov,mp4,m4a,3gp,3g2,mj2, from 'video.mp4':\n" >&2
exit 1
"#;
        let ffmpeg_path = bin_dir.join("ffmpeg");
        fs::write(&ffmpeg_path, ffmpeg_script).unwrap();
        fs::set_permissions(&ffmpeg_path, fs::Permissions::from_mode(0o755)).unwrap();

        let mgr = JobManager::new(data_dir.clone(), bin_dir.clone());
        IntegrationFixture {
            root,
            data_dir,
            bin_dir,
            mgr,
        }
    }

    #[cfg(unix)]
    fn write_cached_bundle(data_dir: &Path, bundle: &SubtitleBundle) {
        let subs_dir = data_dir.join("subtitles");
        fs::create_dir_all(&subs_dir).unwrap();
        let path = subs_dir.join(format!(
            "{}__{}.json",
            bundle.video_id,
            bundle.target_lang.to_lowercase()
        ));
        fs::write(path, serde_json::to_vec(bundle).unwrap()).unwrap();
    }

    #[cfg(unix)]
    async fn wait_for_terminal(mgr: &Arc<JobManager>, job_id: &str) -> Job {
        let deadline = tokio::time::Instant::now() + std::time::Duration::from_secs(10);
        loop {
            if let Some(job) = mgr.get(job_id).await {
                if matches!(job.status.as_str(), "done" | "error" | "cancelled") {
                    return job;
                }
            }
            assert!(
                tokio::time::Instant::now() < deadline,
                "timed out waiting for job {job_id}"
            );
            tokio::time::sleep(std::time::Duration::from_millis(20)).await;
        }
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn integration_ai_cc_then_cloud_download_shares_single_pipeline_and_backup() {
        let fix = setup_integration_fixture();
        let pipeline_calls = Arc::new(AtomicUsize::new(0));
        let entered = Arc::new(tokio::sync::Notify::new());
        let release = Arc::new(tokio::sync::Notify::new());

        let calls_hook = Arc::clone(&pipeline_calls);
        let entered_hook = Arc::clone(&entered);
        let release_hook = Arc::clone(&release);
        fix.mgr.set_test_translate_hook(Some(Arc::new(move |data_dir, _bin_dir, cfg, vid, _ev| {
            let calls = Arc::clone(&calls_hook);
            let entered = Arc::clone(&entered_hook);
            let release = Arc::clone(&release_hook);
            Box::pin(async move {
                calls.fetch_add(1, AtomicOrdering::SeqCst);
                entered.notify_waiters();
                release.notified().await;
                let bundle = fake_bundle(&vid, &cfg.target_lang);
                write_cached_bundle(&data_dir, &bundle);
                Ok(bundle)
            })
        })));

        let vid = "vidSharedA1".to_string();
        let url = format!("https://www.youtube.com/watch?v={vid}");

        let ai_cc_job = fix
            .mgr
            .enqueue_translate_with_options(url.clone(), vid.clone(), "Shared A".into(), true)
            .await;
        entered.notified().await;

        let cloud_job = fix
            .mgr
            .enqueue(EnqueueRequest {
                url,
                video_id: Some(vid),
                title: Some("Shared A".into()),
                channel_name: None,
                channel_id: None,
                timestamp: None,
                quality: None,
                subtitle_mode: Some(SubtitleEmbedMode::Always),
            })
            .await;

        // Wait until cloud download finishes yt-dlp and joins the in-flight coordinator
        let deadline = tokio::time::Instant::now() + std::time::Duration::from_secs(5);
        loop {
            let subs = fix
                .mgr
                .in_flight_translations
                .lock()
                .unwrap()
                .get("vidSharedA1::vietnamese")
                .map(|e| e.subscribers)
                .unwrap_or(0);
            if subs == 2 {
                break;
            }
            assert!(tokio::time::Instant::now() < deadline, "cloud job did not join coordinator");
            tokio::time::sleep(std::time::Duration::from_millis(15)).await;
        }

        release.notify_waiters();
        let ai_done = wait_for_terminal(&fix.mgr, &ai_cc_job.id).await;
        let cloud_done = wait_for_terminal(&fix.mgr, &cloud_job.id).await;

        assert_eq!(ai_done.status, "done");
        assert_eq!(ai_done.subtitle_source.as_deref(), Some("ocr"));
        assert_eq!(cloud_done.status, "done");
        assert_eq!(cloud_done.subtitle_decision.as_deref(), Some("embedded"));
        assert_eq!(cloud_done.subtitle_source.as_deref(), Some("ocr"));
        assert_eq!(pipeline_calls.load(AtomicOrdering::SeqCst), 1);

        // Backup _ytcs_subtitles is spawned by the single coordinator producer → 1 backup call
        let rclone_log = fix.bin_dir.join("rclone.log");
        let b_deadline = tokio::time::Instant::now() + std::time::Duration::from_secs(3);
        let backup_count = loop {
            let text = fs::read_to_string(&rclone_log).unwrap_or_default();
            let count = text.lines().filter(|l| *l == "backup_subtitles").count();
            if count >= 1 || tokio::time::Instant::now() >= b_deadline {
                break count;
            }
            tokio::time::sleep(std::time::Duration::from_millis(20)).await;
        };
        assert_eq!(backup_count, 1);
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn integration_cloud_download_then_ai_cc_shares_single_pipeline() {
        let fix = setup_integration_fixture();
        let pipeline_calls = Arc::new(AtomicUsize::new(0));
        let entered = Arc::new(tokio::sync::Notify::new());
        let release = Arc::new(tokio::sync::Notify::new());

        let calls_hook = Arc::clone(&pipeline_calls);
        let entered_hook = Arc::clone(&entered);
        let release_hook = Arc::clone(&release);
        fix.mgr.set_test_translate_hook(Some(Arc::new(move |data_dir, _bin_dir, cfg, vid, _ev| {
            let calls = Arc::clone(&calls_hook);
            let entered = Arc::clone(&entered_hook);
            let release = Arc::clone(&release_hook);
            Box::pin(async move {
                calls.fetch_add(1, AtomicOrdering::SeqCst);
                entered.notify_waiters();
                release.notified().await;
                let bundle = fake_bundle(&vid, &cfg.target_lang);
                write_cached_bundle(&data_dir, &bundle);
                Ok(bundle)
            })
        })));

        let vid = "vidSharedB2".to_string();
        let url = format!("https://www.youtube.com/watch?v={vid}");

        let cloud_job = fix
            .mgr
            .enqueue(EnqueueRequest {
                url: url.clone(),
                video_id: Some(vid.clone()),
                title: Some("Shared B".into()),
                channel_name: None,
                channel_id: None,
                timestamp: None,
                quality: None,
                subtitle_mode: Some(SubtitleEmbedMode::Always),
            })
            .await;
        entered.notified().await;

        let ai_cc_job = fix
            .mgr
            .enqueue_translate_with_options(url, vid, "Shared B".into(), true)
            .await;

        let deadline = tokio::time::Instant::now() + std::time::Duration::from_secs(5);
        loop {
            let subs = fix
                .mgr
                .in_flight_translations
                .lock()
                .unwrap()
                .get("vidSharedB2::vietnamese")
                .map(|e| e.subscribers)
                .unwrap_or(0);
            if subs == 2 {
                break;
            }
            assert!(tokio::time::Instant::now() < deadline, "ai_cc job did not join coordinator");
            tokio::time::sleep(std::time::Duration::from_millis(15)).await;
        }

        release.notify_waiters();
        let ai_done = wait_for_terminal(&fix.mgr, &ai_cc_job.id).await;
        let cloud_done = wait_for_terminal(&fix.mgr, &cloud_job.id).await;

        assert_eq!(ai_done.status, "done");
        assert_eq!(cloud_done.status, "done");
        assert_eq!(cloud_done.subtitle_decision.as_deref(), Some("embedded"));
        assert_eq!(pipeline_calls.load(AtomicOrdering::SeqCst), 1);
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn integration_cancel_cloud_keeps_ai_cc_running_then_cancel_both_stops_pipeline() {
        let fix = setup_integration_fixture();
        let pipeline_calls = Arc::new(AtomicUsize::new(0));
        let entered = Arc::new(tokio::sync::Notify::new());
        let release = Arc::new(tokio::sync::Notify::new());
        let cancelled = Arc::new(AtomicBool::new(false));

        let calls_hook = Arc::clone(&pipeline_calls);
        let entered_hook = Arc::clone(&entered);
        let release_hook = Arc::clone(&release);
        let cancelled_hook = Arc::clone(&cancelled);
        fix.mgr.set_test_translate_hook(Some(Arc::new(move |data_dir, _bin_dir, cfg, vid, _ev| {
            let calls = Arc::clone(&calls_hook);
            let entered = Arc::clone(&entered_hook);
            let release = Arc::clone(&release_hook);
            let cancelled = Arc::clone(&cancelled_hook);
            struct DropFlag(Arc<AtomicBool>, bool);
            impl Drop for DropFlag {
                fn drop(&mut self) {
                    if !self.1 {
                        self.0.store(true, AtomicOrdering::SeqCst);
                    }
                }
            }
            Box::pin(async move {
                let mut guard = DropFlag(cancelled, false);
                calls.fetch_add(1, AtomicOrdering::SeqCst);
                entered.notify_waiters();
                release.notified().await;
                guard.1 = true;
                let bundle = fake_bundle(&vid, &cfg.target_lang);
                write_cached_bundle(&data_dir, &bundle);
                Ok(bundle)
            })
        })));

        // Part 1: cancel Cloud download while AI CC is waiting -> pipeline stays alive, AI CC completes
        let vid1 = "vidCancelC1".to_string();
        let url1 = format!("https://www.youtube.com/watch?v={vid1}");
        let cloud_job = fix
            .mgr
            .enqueue(EnqueueRequest {
                url: url1.clone(),
                video_id: Some(vid1.clone()),
                title: Some("Cancel C1".into()),
                channel_name: None,
                channel_id: None,
                timestamp: None,
                quality: None,
                subtitle_mode: Some(SubtitleEmbedMode::Always),
            })
            .await;
        entered.notified().await;
        let ai_cc_job = fix
            .mgr
            .enqueue_translate_with_options(url1, vid1, "Cancel C1".into(), true)
            .await;

        let deadline = tokio::time::Instant::now() + std::time::Duration::from_secs(5);
        while fix
            .mgr
            .in_flight_translations
            .lock()
            .unwrap()
            .get("vidCancelC1::vietnamese")
            .map(|e| e.subscribers)
            .unwrap_or(0)
            != 2
        {
            assert!(tokio::time::Instant::now() < deadline);
            tokio::time::sleep(std::time::Duration::from_millis(15)).await;
        }

        let cancelled_cloud = fix.mgr.cancel(&cloud_job.id).await.unwrap();
        assert_eq!(cancelled_cloud.status, "cancelled");
        tokio::time::sleep(std::time::Duration::from_millis(40)).await;
        assert!(!cancelled.load(AtomicOrdering::SeqCst));

        release.notify_waiters();
        let ai_done = wait_for_terminal(&fix.mgr, &ai_cc_job.id).await;
        assert_eq!(ai_done.status, "done");
        assert_eq!(pipeline_calls.load(AtomicOrdering::SeqCst), 1);

        // Part 2: cancel both Cloud download and AI CC -> pipeline is cancelled
        let vid2 = "vidCancelC2".to_string();
        let url2 = format!("https://www.youtube.com/watch?v={vid2}");
        let cloud2 = fix
            .mgr
            .enqueue(EnqueueRequest {
                url: url2.clone(),
                video_id: Some(vid2.clone()),
                title: Some("Cancel C2".into()),
                channel_name: None,
                channel_id: None,
                timestamp: None,
                quality: None,
                subtitle_mode: Some(SubtitleEmbedMode::Always),
            })
            .await;
        entered.notified().await;
        let ai2 = fix
            .mgr
            .enqueue_translate_with_options(url2, vid2, "Cancel C2".into(), true)
            .await;

        let deadline2 = tokio::time::Instant::now() + std::time::Duration::from_secs(5);
        while fix
            .mgr
            .in_flight_translations
            .lock()
            .unwrap()
            .get("vidCancelC2::vietnamese")
            .map(|e| e.subscribers)
            .unwrap_or(0)
            != 2
        {
            assert!(tokio::time::Instant::now() < deadline2);
            tokio::time::sleep(std::time::Duration::from_millis(15)).await;
        }

        fix.mgr.cancel(&cloud2.id).await;
        tokio::time::sleep(std::time::Duration::from_millis(30)).await;
        assert!(!cancelled.load(AtomicOrdering::SeqCst));
        fix.mgr.cancel(&ai2.id).await;

        let c_deadline = tokio::time::Instant::now() + std::time::Duration::from_secs(3);
        while !cancelled.load(AtomicOrdering::SeqCst) {
            assert!(tokio::time::Instant::now() < c_deadline, "pipeline was not cancelled when last subscriber cancelled");
            tokio::time::sleep(std::time::Duration::from_millis(15)).await;
        }
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn integration_different_video_ids_run_independent_pipelines() {
        let fix = setup_integration_fixture();
        let pipeline_calls = Arc::new(AtomicUsize::new(0));
        let both_entered = Arc::new(tokio::sync::Notify::new());
        let release = Arc::new(tokio::sync::Notify::new());

        let calls_hook = Arc::clone(&pipeline_calls);
        let entered_hook = Arc::clone(&both_entered);
        let release_hook = Arc::clone(&release);
        fix.mgr.set_test_translate_hook(Some(Arc::new(move |data_dir, _bin_dir, cfg, vid, _ev| {
            let calls = Arc::clone(&calls_hook);
            let entered = Arc::clone(&entered_hook);
            let release = Arc::clone(&release_hook);
            Box::pin(async move {
                if calls.fetch_add(1, AtomicOrdering::SeqCst) + 1 == 2 {
                    entered.notify_waiters();
                }
                release.notified().await;
                let bundle = fake_bundle(&vid, &cfg.target_lang);
                write_cached_bundle(&data_dir, &bundle);
                Ok(bundle)
            })
        })));

        let ai_job = fix
            .mgr
            .enqueue_translate_with_options(
                "https://www.youtube.com/watch?v=vidIndep001".into(),
                "vidIndep001".into(),
                "Indep 1".into(),
                true,
            )
            .await;
        let cloud_job = fix
            .mgr
            .enqueue(EnqueueRequest {
                url: "https://www.youtube.com/watch?v=vidIndep002".into(),
                video_id: Some("vidIndep002".into()),
                title: Some("Indep 2".into()),
                channel_name: None,
                channel_id: None,
                timestamp: None,
                quality: None,
                subtitle_mode: Some(SubtitleEmbedMode::Always),
            })
            .await;

        both_entered.notified().await;
        assert_eq!(pipeline_calls.load(AtomicOrdering::SeqCst), 2);
        assert_eq!(fix.mgr.in_flight_translations.lock().unwrap().len(), 2);

        release.notify_waiters();
        let ai_done = wait_for_terminal(&fix.mgr, &ai_job.id).await;
        let cloud_done = wait_for_terminal(&fix.mgr, &cloud_job.id).await;
        assert_eq!(ai_done.status, "done");
        assert_eq!(cloud_done.status, "done");
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn integration_skipped_same_lang_handled_as_normal_for_both_entries() {
        let fix = setup_integration_fixture();
        let pipeline_calls = Arc::new(AtomicUsize::new(0));
        let entered = Arc::new(tokio::sync::Notify::new());
        let release = Arc::new(tokio::sync::Notify::new());

        let calls_hook = Arc::clone(&pipeline_calls);
        let entered_hook = Arc::clone(&entered);
        let release_hook = Arc::clone(&release);
        fix.mgr.set_test_translate_hook(Some(Arc::new(move |_data_dir, _bin_dir, _cfg, _vid, _ev| {
            let calls = Arc::clone(&calls_hook);
            let entered = Arc::clone(&entered_hook);
            let release = Arc::clone(&release_hook);
            Box::pin(async move {
                calls.fetch_add(1, AtomicOrdering::SeqCst);
                entered.notify_waiters();
                release.notified().await;
                Err(format!("{ALREADY_TARGET_LANG_PREFIX}Video đã là tiếng Việt"))
            })
        })));

        let vid = "vidSameLng1".to_string();
        let url = format!("https://www.youtube.com/watch?v={vid}");

        let ai_job = fix
            .mgr
            .enqueue_translate_with_options(url.clone(), vid.clone(), "Same Lang".into(), true)
            .await;
        entered.notified().await;

        let cloud_job = fix
            .mgr
            .enqueue(EnqueueRequest {
                url,
                video_id: Some(vid),
                title: Some("Same Lang".into()),
                channel_name: None,
                channel_id: None,
                timestamp: None,
                quality: None,
                subtitle_mode: Some(SubtitleEmbedMode::Always),
            })
            .await;

        let deadline = tokio::time::Instant::now() + std::time::Duration::from_secs(5);
        while fix
            .mgr
            .in_flight_translations
            .lock()
            .unwrap()
            .get("vidSameLng1::vietnamese")
            .map(|e| e.subscribers)
            .unwrap_or(0)
            != 2
        {
            if tokio::time::Instant::now() >= deadline {
                let cj = fix.mgr.get(&cloud_job.id).await;
                panic!("cloud job did not join coordinator: {:?}", cj);
            }
            tokio::time::sleep(std::time::Duration::from_millis(15)).await;
        }

        release.notify_waiters();
        let ai_done = wait_for_terminal(&fix.mgr, &ai_job.id).await;
        let cloud_done = wait_for_terminal(&fix.mgr, &cloud_job.id).await;

        assert_eq!(pipeline_calls.load(AtomicOrdering::SeqCst), 1);
        assert_eq!(ai_done.status, "done");
        assert_eq!(ai_done.stage_code.as_deref(), Some("sub_skipped_same_lang"));
        assert_eq!(ai_done.subtitle_decision.as_deref(), Some("skipped_same_lang"));
        assert_eq!(ai_done.subtitle_reason.as_deref(), Some("Video đã là tiếng Việt"));
        assert!(ai_done.error.is_none());

        assert_eq!(cloud_done.status, "done");
        assert_eq!(cloud_done.subtitle_decision.as_deref(), Some("skipped_same_lang"));
        assert_eq!(cloud_done.subtitle_reason.as_deref(), Some("Video đã là tiếng Việt"));
        assert!(cloud_done.error.is_none());
    }
}
