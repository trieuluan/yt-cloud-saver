use crate::media_probe::{probe_media_file, MediaProbeInfo};
use crate::tools::{build_env_path, find_binary};
use serde::{Deserialize, Serialize};
use std::fs::{self, File};
use std::io::{Read, Seek, SeekFrom};
use std::path::{Path, PathBuf};
use tokio::process::Command;

const SAMPLE_BYTES: usize = 2 * 1024 * 1024;
const ALLOWED_EXTS: &[&str] = &["mp4", "mkv", "mov", "webm", "m4v"];

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LocalVideoProbe {
    pub path: String,
    pub file_name: String,
    pub title: String,
    pub video_id: String,
    pub size_bytes: u64,
    pub ext: String,
    pub needs_remux: bool,
    pub probe: MediaProbeInfo,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LocalImportRequest {
    pub path: String,
    pub title: Option<String>,
    pub subtitle_mode: Option<String>, // "always" | "skip"
    pub remux_to_mp4: Option<bool>,
    pub upload_to_cloud: Option<bool>,
    pub series_id: Option<String>,
    pub series_title: Option<String>,
    pub target_folder: Option<String>,
}

/// Deterministic content fingerprint `loc_<10_hex_chars>` (14 chars total,
/// matching `tools::extract_video_id_from_filename` `[6..=20]` rule).
pub fn compute_local_video_id(path: &Path) -> Result<String, String> {
    let meta = fs::symlink_metadata(path).map_err(|e| format!("Cannot read file metadata: {e}"))?;
    if meta.file_type().is_symlink() || !meta.is_file() {
        return Err("Only regular local video files are supported".to_string());
    }
    let len = meta.len();
    let mut file = File::open(path).map_err(|e| format!("Cannot open file: {e}"))?;
    let mut hasher = blake3::Hasher::new();
    hasher.update(&len.to_le_bytes());

    let mut buf = vec![0u8; SAMPLE_BYTES];
    let n1 = file.read(&mut buf).map_err(|e| e.to_string())?;
    hasher.update(&buf[..n1]);

    if len > (SAMPLE_BYTES as u64) * 2 {
        let mid = len / 2 - (SAMPLE_BYTES as u64) / 2;
        file.seek(SeekFrom::Start(mid)).map_err(|e| e.to_string())?;
        let n2 = file.read(&mut buf).map_err(|e| e.to_string())?;
        hasher.update(&buf[..n2]);
    }
    if len > SAMPLE_BYTES as u64 {
        let tail = len.saturating_sub(SAMPLE_BYTES as u64);
        file.seek(SeekFrom::Start(tail)).map_err(|e| e.to_string())?;
        let n3 = file.read(&mut buf).map_err(|e| e.to_string())?;
        hasher.update(&buf[..n3]);
    }

    let hash = hasher.finalize().to_hex();
    Ok(format!("loc_{}", &hash[..10]))
}

pub fn sanitize_title_for_filename(title: &str) -> String {
    let cleaned: String = title
        .chars()
        .map(|c| match c {
            '/' | '\\' | ':' | '*' | '?' | '"' | '<' | '>' | '|' => ' ',
            _ => c,
        })
        .collect();
    cleaned.split_whitespace().collect::<Vec<_>>().join(" ")
}

pub async fn probe_local_video_file(bin_dir: &Path, raw_path: &str) -> Result<LocalVideoProbe, String> {
    let path = PathBuf::from(raw_path);
    let meta = fs::symlink_metadata(&path).map_err(|e| format!("Cannot access file: {e}"))?;
    if meta.file_type().is_symlink() || !meta.is_file() {
        return Err("Symlinks and directories are not supported".to_string());
    }
    let ext = path
        .extension()
        .and_then(|e| e.to_str())
        .map(|s| s.to_ascii_lowercase())
        .unwrap_or_default();
    if !ALLOWED_EXTS.contains(&ext.as_str()) {
        return Err(format!("Unsupported video extension: .{ext}"));
    }

    let file_name = path
        .file_name()
        .and_then(|n| n.to_str())
        .unwrap_or("video.mp4")
        .to_string();
    let stem = path
        .file_stem()
        .and_then(|n| n.to_str())
        .unwrap_or("Local Video")
        .to_string();
    let video_id = compute_local_video_id(&path)?;
    let probe = probe_media_file(bin_dir, &path).await?;
    let needs_remux = ext == "mkv" || ext == "webm";

    Ok(LocalVideoProbe {
        path: path.to_string_lossy().into_owned(),
        file_name,
        title: stem,
        video_id,
        size_bytes: meta.len(),
        ext,
        needs_remux,
        probe,
    })
}

/// Stage or remux a local video into `<work_dir>/<SafeTitle> [<video_id>].mp4` (or original ext).
pub async fn stage_or_remux_local_video(
    bin_dir: &Path,
    src_path: &Path,
    work_dir: &Path,
    title: &str,
    video_id: &str,
    remux_to_mp4: bool,
) -> Result<PathBuf, String> {
    fs::create_dir_all(work_dir).map_err(|e| e.to_string())?;
    let src_ext = src_path
        .extension()
        .and_then(|e| e.to_str())
        .map(|s| s.to_ascii_lowercase())
        .unwrap_or_else(|| "mp4".to_string());
    let safe_title = sanitize_title_for_filename(title);
    let base_title = if safe_title.is_empty() {
        "Local Video".to_string()
    } else {
        safe_title
    };

    let should_remux = remux_to_mp4 && src_ext != "mp4" && src_ext != "m4v";
    let target_ext = if should_remux { "mp4" } else { src_ext.as_str() };
    let dest = work_dir.join(format!("{base_title} [{video_id}].{target_ext}"));

    if should_remux {
        let ffmpeg = find_binary("ffmpeg", bin_dir)
            .ok_or_else(|| "ffmpeg is required to remux local video".to_string())?;
        let out = Command::new(&ffmpeg)
            .args(["-y", "-i"])
            .arg(src_path)
            .args([
                "-map",
                "0:v:0",
                "-map",
                "0:a:0?",
                "-c:v",
                "copy",
                "-c:a",
                "aac",
                "-movflags",
                "+faststart",
            ])
            .arg(&dest)
            .env("PATH", build_env_path(bin_dir))
            .output()
            .await
            .map_err(|e| format!("Failed to run ffmpeg remux: {e}"))?;

        if out.status.success() && dest.is_file() {
            return Ok(dest);
        }
        // Fallback transcode if stream copy fails (e.g. unsupported codec in mp4 container)
        let _ = fs::remove_file(&dest);
        let fallback = Command::new(&ffmpeg)
            .args(["-y", "-i"])
            .arg(src_path)
            .args([
                "-map",
                "0:v:0",
                "-map",
                "0:a:0?",
                "-c:v",
                "libx264",
                "-preset",
                "veryfast",
                "-crf",
                "20",
                "-c:a",
                "aac",
                "-movflags",
                "+faststart",
            ])
            .arg(&dest)
            .env("PATH", build_env_path(bin_dir))
            .output()
            .await
            .map_err(|e| format!("Failed to transcode local video: {e}"))?;
        if !fallback.status.success() || !dest.is_file() {
            return Err(String::from_utf8_lossy(&fallback.stderr).trim().to_string());
        }
        return Ok(dest);
    }

    // Try hardlink first (zero copy on same filesystem), then fall back to copy
    if fs::hard_link(src_path, &dest).is_err() {
        fs::copy(src_path, &dest).map_err(|e| format!("Failed to stage local video: {e}"))?;
    }
    Ok(dest)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn deterministic_local_id_matches_filename_extractor() {
        let dir = std::env::temp_dir().join(format!("ytcs_loc_test_{}", uuid::Uuid::new_v4()));
        fs::create_dir_all(&dir).unwrap();
        let file = dir.join("Sample.mp4");
        fs::write(&file, b"hello-local-video-payload").unwrap();

        let id1 = compute_local_video_id(&file).unwrap();
        let id2 = compute_local_video_id(&file).unwrap();
        assert_eq!(id1, id2);
        assert!(id1.starts_with("loc_"));
        assert_eq!(id1.len(), 14);

        let _ = fs::remove_dir_all(&dir);
    }

    #[cfg(unix)]
    #[test]
    fn rejects_symlink_files() {
        let dir = std::env::temp_dir().join(format!("ytcs_loc_sym_{}", uuid::Uuid::new_v4()));
        fs::create_dir_all(&dir).unwrap();
        let real = dir.join("real.mp4");
        let link = dir.join("link.mp4");
        fs::write(&real, b"data").unwrap();
        std::os::unix::fs::symlink(&real, &link).unwrap();

        assert!(compute_local_video_id(&link).is_err());
        let _ = fs::remove_dir_all(&dir);
    }
}
