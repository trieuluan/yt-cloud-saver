use crate::tools::{build_env_path, find_binary, verify_remote_ready};
use chrono::Utc;
use serde::{Deserialize, Serialize};
use std::collections::{BTreeMap, HashSet};
use std::fs;
use std::path::{Path, PathBuf};
use std::process::Stdio;
use tokio::io::AsyncWriteExt;
use tokio::process::Command;
use tokio::sync::Mutex;

const META_FILE_NAME: &str = "library_meta.json";

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct SeriesEpisode {
    pub video_id: String,
    pub episode_number: u32,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub custom_title: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct SeriesEntry {
    pub id: String,
    pub title: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub description: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub cover_video_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub channel_folder: Option<String>,
    #[serde(default = "default_true")]
    pub auto_next: bool,
    pub created_at: String,
    pub updated_at: String,
    #[serde(default)]
    pub deleted: bool,
    #[serde(default)]
    pub episodes: Vec<SeriesEpisode>,
}

fn default_true() -> bool {
    true
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct LanguageProbeRecord {
    pub target_lang: String,
    /// "target_hardsub" | "target_audio" | "foreign" | "uncertain"
    pub verdict: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub detected_lang: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub confidence: Option<f64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub detail: Option<String>,
    pub probed_at: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct VideoMetaEntry {
    #[serde(default = "default_origin")]
    pub origin: String, // "youtube" | "local"
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub local_source_path: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub duration_sec: Option<f64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub width: Option<u32>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub height: Option<u32>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub custom_title: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub channel_override: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub lang_probe: Option<LanguageProbeRecord>,
    pub updated_at: String,
}

fn default_origin() -> String {
    "youtube".to_string()
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct PlaybackProgress {
    pub position_sec: f64,
    pub duration_sec: f64,
    #[serde(default)]
    pub completed: bool,
    pub last_watched_at: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct LibraryMeta {
    #[serde(default = "default_schema_version")]
    pub schema_version: u32,
    #[serde(default)]
    pub updated_at: String,
    #[serde(default, alias = "playlists")]
    pub series: BTreeMap<String, SeriesEntry>,
    #[serde(default)]
    pub videos: BTreeMap<String, VideoMetaEntry>,
    #[serde(default)]
    pub playback: BTreeMap<String, PlaybackProgress>,
    #[serde(default)]
    pub dismissed_suggestions: Vec<String>,
}

fn default_schema_version() -> u32 {
    1
}

impl Default for LibraryMeta {
    fn default() -> Self {
        Self {
            schema_version: 1,
            updated_at: Utc::now().to_rfc3339(),
            series: BTreeMap::new(),
            videos: BTreeMap::new(),
            playback: BTreeMap::new(),
            dismissed_suggestions: Vec::new(),
        }
    }
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SeriesInput {
    pub id: Option<String>,
    pub title: String,
    #[serde(default)]
    pub description: Option<String>,
    pub cover_video_id: Option<String>,
    pub channel_folder: Option<String>,
    pub auto_next: Option<bool>,
    pub episodes: Vec<SeriesEpisode>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PlaylistVideoItem {
    pub video_id: String,
    #[serde(default)]
    pub custom_title: Option<String>,
}

pub struct LibraryMetaManager {
    data_dir: PathBuf,
    inner: Mutex<LibraryMeta>,
    sync_lock: Mutex<()>,
}

impl LibraryMetaManager {
    pub fn new(data_dir: PathBuf) -> Self {
        let initial = load_meta(&data_dir);
        Self {
            data_dir,
            inner: Mutex::new(initial),
            sync_lock: Mutex::new(()),
        }
    }

    pub async fn snapshot(&self) -> LibraryMeta {
        self.inner.lock().await.clone()
    }

    pub async fn save_playback_progress(
        &self,
        video_id: &str,
        position_sec: f64,
        duration_sec: f64,
    ) -> Result<PlaybackProgress, String> {
        let clean_pos = position_sec.max(0.0);
        let clean_dur = duration_sec.max(0.0);
        let completed = clean_dur > 0.0 && (clean_pos / clean_dur) >= 0.92;
        let entry = PlaybackProgress {
            position_sec: clean_pos,
            duration_sec: clean_dur,
            completed,
            last_watched_at: Utc::now().to_rfc3339(),
        };

        let mut guard = self.inner.lock().await;
        guard.playback.insert(video_id.to_string(), entry.clone());
        guard.updated_at = Utc::now().to_rfc3339();
        save_meta_atomic(&self.data_dir, &guard)?;
        Ok(entry)
    }

    pub async fn upsert_video_meta(
        &self,
        video_id: &str,
        origin: &str,
        local_source_path: Option<String>,
        duration_sec: Option<f64>,
        width: Option<u32>,
        height: Option<u32>,
        custom_title: Option<String>,
        channel_override: Option<String>,
    ) -> Result<VideoMetaEntry, String> {
        let mut guard = self.inner.lock().await;
        let prev = guard.videos.get(video_id).cloned();
        let entry = VideoMetaEntry {
            origin: if origin.is_empty() {
                prev.as_ref().map(|p| p.origin.clone()).unwrap_or_else(default_origin)
            } else {
                origin.to_string()
            },
            local_source_path: local_source_path.or_else(|| prev.as_ref().and_then(|p| p.local_source_path.clone())),
            duration_sec: duration_sec.or_else(|| prev.as_ref().and_then(|p| p.duration_sec)),
            width: width.or_else(|| prev.as_ref().and_then(|p| p.width)),
            height: height.or_else(|| prev.as_ref().and_then(|p| p.height)),
            custom_title: custom_title.or_else(|| prev.as_ref().and_then(|p| p.custom_title.clone())),
            channel_override: channel_override.or_else(|| prev.as_ref().and_then(|p| p.channel_override.clone())),
            lang_probe: prev.as_ref().and_then(|p| p.lang_probe.clone()),
            updated_at: Utc::now().to_rfc3339(),
        };
        guard.videos.insert(video_id.to_string(), entry.clone());
        guard.updated_at = Utc::now().to_rfc3339();
        save_meta_atomic(&self.data_dir, &guard)?;
        Ok(entry)
    }

    pub async fn upsert_lang_probe(
        &self,
        video_id: &str,
        probe: LanguageProbeRecord,
    ) -> Result<VideoMetaEntry, String> {
        let mut guard = self.inner.lock().await;
        let now = Utc::now().to_rfc3339();
        let entry = match guard.videos.get(video_id).cloned() {
            Some(mut existing) => {
                existing.lang_probe = Some(probe);
                existing.updated_at = now.clone();
                existing
            }
            None => VideoMetaEntry {
                origin: if video_id.starts_with("loc_") {
                    "local".to_string()
                } else {
                    "youtube".to_string()
                },
                local_source_path: None,
                duration_sec: None,
                width: None,
                height: None,
                custom_title: None,
                channel_override: None,
                lang_probe: Some(probe),
                updated_at: now.clone(),
            },
        };
        guard.videos.insert(video_id.to_string(), entry.clone());
        guard.updated_at = now;
        save_meta_atomic(&self.data_dir, &guard)?;
        Ok(entry)
    }

    pub async fn upsert_series(&self, input: SeriesInput) -> Result<LibraryMeta, String> {
        let title = input.title.trim();
        if title.is_empty() {
            return Err("Playlist title cannot be empty".to_string());
        }
        let now = Utc::now().to_rfc3339();
        let mut guard = self.inner.lock().await;
        let id = input
            .id
            .filter(|s| !s.trim().is_empty())
            .unwrap_or_else(|| format!("pl_{}", &uuid::Uuid::new_v4().simple().to_string()[..10]));
        let created_at = guard
            .series
            .get(&id)
            .map(|s| s.created_at.clone())
            .unwrap_or_else(|| now.clone());

        let mut seen = HashSet::new();
        let mut normalized_episodes = Vec::new();
        for mut ep in input.episodes {
            let vid = ep.video_id.trim().to_string();
            if vid.is_empty() || !seen.insert(vid.clone()) {
                continue;
            }
            ep.video_id = vid;
            ep.episode_number = (normalized_episodes.len() + 1) as u32;
            normalized_episodes.push(ep);
        }

        let cover = input
            .cover_video_id
            .filter(|c| normalized_episodes.iter().any(|e| e.video_id == *c))
            .or_else(|| normalized_episodes.first().map(|e| e.video_id.clone()));

        guard.series.insert(
            id.clone(),
            SeriesEntry {
                id,
                title: title.to_string(),
                description: input.description.map(|d| d.trim().to_string()).filter(|d| !d.is_empty()),
                cover_video_id: cover,
                channel_folder: input.channel_folder.filter(|s| !s.trim().is_empty()),
                auto_next: input.auto_next.unwrap_or(true),
                created_at,
                updated_at: now.clone(),
                deleted: false,
                episodes: normalized_episodes,
            },
        );
        guard.updated_at = now;
        save_meta_atomic(&self.data_dir, &guard)?;
        Ok(guard.clone())
    }

    pub async fn update_playlist_videos(
        &self,
        playlist_id: &str,
        add_videos: Vec<PlaylistVideoItem>,
        remove_video_ids: Vec<String>,
    ) -> Result<LibraryMeta, String> {
        let now = Utc::now().to_rfc3339();
        let mut guard = self.inner.lock().await;
        let Some(entry) = guard.series.get_mut(playlist_id) else {
            return Err("Playlist not found".to_string());
        };
        if entry.deleted {
            return Err("Playlist was deleted".to_string());
        }

        let remove_set: HashSet<String> = remove_video_ids.into_iter().collect();
        entry.episodes.retain(|ep| !remove_set.contains(&ep.video_id));

        let mut existing: HashSet<String> = entry.episodes.iter().map(|e| e.video_id.clone()).collect();
        for item in add_videos {
            let vid = item.video_id.trim().to_string();
            if vid.is_empty() || !existing.insert(vid.clone()) {
                continue;
            }
            entry.episodes.push(SeriesEpisode {
                video_id: vid,
                episode_number: (entry.episodes.len() + 1) as u32,
                custom_title: item.custom_title.filter(|t| !t.trim().is_empty()),
            });
        }

        for (idx, ep) in entry.episodes.iter_mut().enumerate() {
            ep.episode_number = (idx + 1) as u32;
        }

        let cover_still_present = entry
            .cover_video_id
            .as_ref()
            .is_some_and(|c| entry.episodes.iter().any(|e| e.video_id == *c));
        if !cover_still_present {
            entry.cover_video_id = entry.episodes.first().map(|e| e.video_id.clone());
        }

        entry.updated_at = now.clone();
        guard.updated_at = now;
        save_meta_atomic(&self.data_dir, &guard)?;
        Ok(guard.clone())
    }

    pub async fn delete_series(&self, series_id: &str) -> Result<LibraryMeta, String> {
        let now = Utc::now().to_rfc3339();
        let mut guard = self.inner.lock().await;
        if let Some(entry) = guard.series.get_mut(series_id) {
            entry.deleted = true;
            entry.updated_at = now.clone();
            guard.updated_at = now;
            save_meta_atomic(&self.data_dir, &guard)?;
        }
        Ok(guard.clone())
    }

    pub async fn reorder_series_episodes(
        &self,
        series_id: &str,
        episode_ids: Vec<String>,
    ) -> Result<LibraryMeta, String> {
        let now = Utc::now().to_rfc3339();
        let mut guard = self.inner.lock().await;
        let Some(entry) = guard.series.get_mut(series_id) else {
            return Err("Series not found".to_string());
        };
        let mut by_id: BTreeMap<String, SeriesEpisode> = entry
            .episodes
            .drain(..)
            .map(|ep| (ep.video_id.clone(), ep))
            .collect();
        let mut reordered = Vec::new();
        for (idx, vid) in episode_ids.iter().enumerate() {
            if let Some(mut ep) = by_id.remove(vid) {
                ep.episode_number = (idx + 1) as u32;
                reordered.push(ep);
            }
        }
        for (_, mut leftover) in by_id {
            leftover.episode_number = (reordered.len() + 1) as u32;
            reordered.push(leftover);
        }
        entry.episodes = reordered;
        entry.updated_at = now.clone();
        guard.updated_at = now;
        save_meta_atomic(&self.data_dir, &guard)?;
        Ok(guard.clone())
    }

    pub async fn dismiss_suggestion(&self, signature: &str) -> Result<(), String> {
        let clean = signature.trim();
        if clean.is_empty() {
            return Ok(());
        }
        let mut guard = self.inner.lock().await;
        if !guard.dismissed_suggestions.iter().any(|s| s == clean) {
            guard.dismissed_suggestions.push(clean.to_string());
            guard.updated_at = Utc::now().to_rfc3339();
            save_meta_atomic(&self.data_dir, &guard)?;
        }
        Ok(())
    }

    pub async fn merge_remote(&self, remote_meta: LibraryMeta) -> Result<LibraryMeta, String> {
        let mut guard = self.inner.lock().await;
        let merged = merge_meta(&guard, &remote_meta);
        *guard = merged.clone();
        save_meta_atomic(&self.data_dir, &guard)?;
        Ok(merged)
    }
}

pub fn meta_path(data_dir: &Path) -> PathBuf {
    data_dir.join(META_FILE_NAME)
}

pub fn load_meta(data_dir: &Path) -> LibraryMeta {
    let p = meta_path(data_dir);
    let Ok(raw) = fs::read_to_string(&p) else {
        return LibraryMeta::default();
    };
    serde_json::from_str(&raw).unwrap_or_default()
}

pub fn save_meta_atomic(data_dir: &Path, meta: &LibraryMeta) -> Result<(), String> {
    fs::create_dir_all(data_dir).map_err(|e| e.to_string())?;
    let p = meta_path(data_dir);
    let tmp = data_dir.join("library_meta.json.tmp");
    let json = serde_json::to_string_pretty(meta).map_err(|e| e.to_string())?;
    fs::write(&tmp, json).map_err(|e| e.to_string())?;
    fs::rename(&tmp, &p).map_err(|e| e.to_string())?;
    Ok(())
}

/// Last-Write-Wins (LWW) merge per entity.
/// Preserves host-local `local_source_path` when the local path exists on this machine.
pub fn merge_meta(local: &LibraryMeta, remote: &LibraryMeta) -> LibraryMeta {
    let mut out = local.clone();
    out.schema_version = local.schema_version.max(remote.schema_version);
    if remote.updated_at > out.updated_at {
        out.updated_at = remote.updated_at.clone();
    }

    for (id, r_series) in &remote.series {
        match out.series.get(id) {
            Some(l_series) if l_series.updated_at >= r_series.updated_at => {}
            _ => {
                out.series.insert(id.clone(), r_series.clone());
            }
        }
    }

    for (vid, r_vid) in &remote.videos {
        match out.videos.get(vid) {
            Some(l_vid) if l_vid.updated_at >= r_vid.updated_at => {
                if l_vid.lang_probe.is_none() && r_vid.lang_probe.is_some() {
                    let mut chosen = l_vid.clone();
                    chosen.lang_probe = r_vid.lang_probe.clone();
                    out.videos.insert(vid.clone(), chosen);
                }
            }
            Some(l_vid) => {
                let mut chosen = r_vid.clone();
                if let Some(ref lp) = l_vid.local_source_path {
                    if Path::new(lp).is_file() {
                        chosen.local_source_path = Some(lp.clone());
                    }
                }
                if let Some(ref l_probe) = l_vid.lang_probe {
                    let keep_local = chosen
                        .lang_probe
                        .as_ref()
                        .is_none_or(|rp| l_probe.probed_at >= rp.probed_at);
                    if keep_local {
                        chosen.lang_probe = Some(l_probe.clone());
                    }
                }
                out.videos.insert(vid.clone(), chosen);
            }
            None => {
                out.videos.insert(vid.clone(), r_vid.clone());
            }
        }
    }

    for (vid, r_prog) in &remote.playback {
        match out.playback.get(vid) {
            Some(l_prog) if l_prog.last_watched_at >= r_prog.last_watched_at => {}
            _ => {
                out.playback.insert(vid.clone(), r_prog.clone());
            }
        }
    }

    let mut seen: HashSet<String> = out.dismissed_suggestions.iter().cloned().collect();
    for s in &remote.dismissed_suggestions {
        if seen.insert(s.clone()) {
            out.dismissed_suggestions.push(s.clone());
        }
    }
    out
}

/// Extract the first directory segment under `remote_root` from a full `remote_path`.
/// Example: `remote_root = "gdrive:YouTube Saved"`,
/// `remote_path = "gdrive:YouTube Saved/Bilibili/Ep1 [abc].mp4"` -> `Some("Bilibili")`.
pub fn extract_channel_folder(remote_root: &str, remote_path: &str) -> Option<String> {
    let root = remote_root.trim().trim_end_matches('/');
    let path = remote_path.trim();
    let rel = if root.ends_with(':') {
        path.strip_prefix(root)?
    } else {
        path.strip_prefix(root)?.trim_start_matches('/')
    };
    let (first_dir, _rest) = rel.split_once('/')?;
    let clean = first_dir.trim();
    if clean.is_empty() || clean.starts_with("_ytcs_") {
        None
    } else {
        Some(clean.to_string())
    }
}

pub fn remote_meta_dest(rclone_remote: &str) -> String {
    let sub_root = crate::translate::subtitle_backup_dest(rclone_remote);
    format!("{sub_root}/{META_FILE_NAME}")
}

/// Pull remote `library_meta.json` if present, merge LWW, and push updated snapshot back.
pub async fn sync_library_meta_cloud(
    data_dir: &Path,
    bin_dir: &Path,
    rclone_remote: &str,
    manager: &LibraryMetaManager,
) -> Result<LibraryMeta, String> {
    let _sync_guard = manager.sync_lock.lock().await;
    verify_remote_ready(bin_dir, rclone_remote).await?;
    let rclone = find_binary("rclone", bin_dir)
        .ok_or_else(|| "rclone is not installed".to_string())?;
    let remote_file = remote_meta_dest(rclone_remote);

    let cat_out = Command::new(&rclone)
        .env("PATH", build_env_path(bin_dir))
        .args(["cat", &remote_file])
        .output()
        .await
        .map_err(|e| format!("Failed to read remote library_meta.json: {e}"))?;

    let merged = if cat_out.status.success() && !cat_out.stdout.is_empty() {
        if let Ok(remote_meta) = serde_json::from_slice::<LibraryMeta>(&cat_out.stdout) {
            manager.merge_remote(remote_meta).await?
        } else {
            manager.snapshot().await
        }
    } else {
        let snap = manager.snapshot().await;
        save_meta_atomic(data_dir, &snap)?;
        snap
    };

    upload_meta(&rclone, bin_dir, &remote_file, &merged).await?;

    Ok(merged)
}

async fn upload_meta(rclone: &Path, bin_dir: &Path, remote_file: &str, meta: &LibraryMeta) -> Result<(), String> {
    let json = serde_json::to_vec(meta).map_err(|e| e.to_string())?;
    let mut child = Command::new(rclone)
        .env("PATH", build_env_path(bin_dir))
        .args(["rcat", remote_file])
        .stdin(Stdio::piped())
        .stdout(Stdio::null())
        .stderr(Stdio::piped())
        .spawn()
        .map_err(|e| format!("Failed to start library metadata upload: {e}"))?;
    let mut stdin = child.stdin.take().ok_or("Missing upload stdin")?;
    let write_result = stdin.write_all(&json).await;
    drop(stdin);
    let output = child.wait_with_output().await.map_err(|e| format!("Failed to finish library metadata upload: {e}"))?;
    if !output.status.success() {
        return Err(format!("Failed to upload library metadata: {}", String::from_utf8_lossy(&output.stderr).trim()));
    }
    write_result.map_err(|e| format!("Failed to send library metadata: {e}"))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn temp_dir(name: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!("ytcs_meta_test_{name}_{}", uuid::Uuid::new_v4()));
        fs::create_dir_all(&dir).unwrap();
        dir
    }

    #[tokio::test]
    async fn upload_reports_success_and_failure() {
        let Some(rclone) = std::env::var_os("YTCS_TEST_LOCAL_RCLONE") else { return };
        let dir = temp_dir("local_upload");
        let meta = LibraryMeta::default();
        let destination = format!(":local:{}/library_meta.json", dir.display());
        upload_meta(Path::new(&rclone), &dir, &destination, &meta).await.unwrap();
        let uploaded: LibraryMeta = serde_json::from_slice(&fs::read(dir.join("library_meta.json")).unwrap()).unwrap();
        assert_eq!(uploaded, meta);
        let invalid = format!(":local:{}/library_meta.json/child", dir.display());
        assert!(upload_meta(Path::new(&rclone), &dir, &invalid, &meta).await.is_err());
        fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn extract_channel_folder_parses_subfolder_and_ignores_root_files() {
        assert_eq!(
            extract_channel_folder(
                "gdrive:YouTube Saved",
                "gdrive:YouTube Saved/Bilibili国漫精选/Phàm Nhân [abc123].mp4"
            ),
            Some("Bilibili国漫精选".to_string())
        );
        assert_eq!(
            extract_channel_folder("gdrive:YouTube Saved/", "gdrive:YouTube Saved/DirectVideo [abc123].mp4"),
            None
        );
        assert_eq!(
            extract_channel_folder("gdrive:", "gdrive:MyChannel/Sub/Video [abc123].mp4"),
            Some("MyChannel".to_string())
        );
        assert_eq!(
            extract_channel_folder("gdrive:YT", "gdrive:YT/_ytcs_subtitles/abc_vi.json"),
            None
        );
    }

    #[test]
    fn merge_meta_lww_reconciles_series_tombstones_and_playback() {
        let mut local = LibraryMeta::default();
        local.series.insert(
            "s1".into(),
            SeriesEntry {
                id: "s1".into(),
                title: "Old Title".into(),
                description: None,
                cover_video_id: None,
                channel_folder: None,
                auto_next: true,
                created_at: "2026-12-01T00:00:00Z".into(),
                updated_at: "2026-12-10T00:00:00Z".into(),
                deleted: false,
                episodes: vec![],
            },
        );
        local.playback.insert(
            "v1".into(),
            PlaybackProgress {
                position_sec: 300.0,
                duration_sec: 600.0,
                completed: false,
                last_watched_at: "2026-12-20T10:00:00Z".into(),
            },
        );

        let mut remote = LibraryMeta::default();
        remote.series.insert(
            "s1".into(),
            SeriesEntry {
                id: "s1".into(),
                title: "New Remote Title".into(),
                description: None,
                cover_video_id: Some("v1".into()),
                channel_folder: Some("Bilibili".into()),
                auto_next: true,
                created_at: "2026-12-01T00:00:00Z".into(),
                updated_at: "2026-12-15T00:00:00Z".into(),
                deleted: false,
                episodes: vec![SeriesEpisode {
                    video_id: "v1".into(),
                    episode_number: 1,
                    custom_title: None,
                }],
            },
        );
        remote.playback.insert(
            "v1".into(),
            PlaybackProgress {
                position_sec: 100.0,
                duration_sec: 600.0,
                completed: false,
                last_watched_at: "2026-12-19T10:00:00Z".into(),
            },
        );

        let merged = merge_meta(&local, &remote);
        assert_eq!(merged.series["s1"].title, "New Remote Title");
        assert_eq!(merged.playback["v1"].position_sec, 300.0);
    }

    #[tokio::test]
    async fn manager_persists_playback_and_series_reorder() {
        let dir = temp_dir("mgr");
        let mgr = LibraryMetaManager::new(dir.clone());
        let prog = mgr.save_playback_progress("vid1", 95.0, 100.0).await.unwrap();
        assert!(prog.completed);

        let meta = mgr
            .upsert_series(SeriesInput {
                id: Some("ser_test".into()),
                title: "Test Series".into(),
                description: None,
                cover_video_id: None,
                channel_folder: None,
                auto_next: Some(true),
                episodes: vec![
                    SeriesEpisode { video_id: "a".into(), episode_number: 1, custom_title: None },
                    SeriesEpisode { video_id: "b".into(), episode_number: 2, custom_title: None },
                ],
            })
            .await
            .unwrap();
        assert_eq!(meta.series["ser_test"].episodes.len(), 2);

        let reordered = mgr
            .reorder_series_episodes("ser_test", vec!["b".into(), "a".into()])
            .await
            .unwrap();
        assert_eq!(reordered.series["ser_test"].episodes[0].video_id, "b");
        assert_eq!(reordered.series["ser_test"].episodes[0].episode_number, 1);
        assert_eq!(reordered.series["ser_test"].episodes[1].video_id, "a");

        let updated_pl = mgr
            .update_playlist_videos(
                "ser_test",
                vec![
                    PlaylistVideoItem { video_id: "c".into(), custom_title: Some("Clip C".into()) },
                    PlaylistVideoItem { video_id: "b".into(), custom_title: None },
                ],
                vec!["a".into()],
            )
            .await
            .unwrap();
        assert_eq!(updated_pl.series["ser_test"].episodes.len(), 2);
        assert_eq!(updated_pl.series["ser_test"].episodes[0].video_id, "b");
        assert_eq!(updated_pl.series["ser_test"].episodes[0].episode_number, 1);
        assert_eq!(updated_pl.series["ser_test"].episodes[1].video_id, "c");
        assert_eq!(updated_pl.series["ser_test"].episodes[1].episode_number, 2);

        let reloaded = load_meta(&dir);
        assert!(reloaded.playback["vid1"].completed);
        let _ = fs::remove_dir_all(&dir);
    }

    #[tokio::test]
    async fn lang_probe_persists_and_merges_lww() {
        let dir = temp_dir("lang_probe");
        let mgr = LibraryMetaManager::new(dir.clone());
        let probe = LanguageProbeRecord {
            target_lang: "Vietnamese".into(),
            verdict: "target_hardsub".into(),
            detected_lang: Some("vie".into()),
            confidence: Some(0.95),
            detail: Some("5/6 khung có tiếng Việt".into()),
            probed_at: "2026-12-21T10:00:00Z".into(),
        };
        let entry = mgr.upsert_lang_probe("k9X2mL4pQ1w", probe.clone()).await.unwrap();
        assert_eq!(entry.lang_probe, Some(probe.clone()));
        let reloaded = load_meta(&dir);
        assert_eq!(reloaded.videos["k9X2mL4pQ1w"].lang_probe, Some(probe));

        // Merge with older remote video entry keeps newer local lang_probe
        let mut remote = LibraryMeta::default();
        remote.videos.insert(
            "k9X2mL4pQ1w".into(),
            VideoMetaEntry {
                origin: "youtube".into(),
                local_source_path: None,
                duration_sec: Some(1200.0),
                width: None,
                height: None,
                custom_title: Some("New Title".into()),
                channel_override: None,
                lang_probe: Some(LanguageProbeRecord {
                    target_lang: "Vietnamese".into(),
                    verdict: "uncertain".into(),
                    detected_lang: None,
                    confidence: None,
                    detail: None,
                    probed_at: "2026-12-20T09:00:00Z".into(),
                }),
                updated_at: "2099-01-01T00:00:00Z".into(),
            },
        );
        let merged = mgr.merge_remote(remote).await.unwrap();
        assert_eq!(merged.videos["k9X2mL4pQ1w"].lang_probe.as_ref().unwrap().verdict, "target_hardsub");
        assert_eq!(merged.videos["k9X2mL4pQ1w"].custom_title.as_deref(), Some("New Title"));
        let _ = fs::remove_dir_all(&dir);
    }
}
