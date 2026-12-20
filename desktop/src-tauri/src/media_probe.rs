use crate::tools::{build_env_path, find_binary};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::collections::HashMap;
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::{Arc, OnceLock};
use std::time::Duration;
use tokio::process::Command;
use tokio::sync::{Mutex, Semaphore};

static THUMB_HTTP_CLIENT: OnceLock<reqwest::Client> = OnceLock::new();
static THUMB_LOCKS: OnceLock<Mutex<HashMap<String, Arc<Mutex<()>>>>> = OnceLock::new();
static THUMB_FFMPEG_SEM: Semaphore = Semaphore::const_new(2);

fn thumb_http_client() -> &'static reqwest::Client {
    THUMB_HTTP_CLIENT.get_or_init(|| {
        reqwest::Client::builder()
            .timeout(Duration::from_secs(6))
            .user_agent("Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36")
            .build()
            .unwrap_or_else(|_| reqwest::Client::new())
    })
}

async fn thumb_lock_for(video_id: &str) -> Arc<Mutex<()>> {
    let map = THUMB_LOCKS.get_or_init(|| Mutex::new(HashMap::new()));
    let mut guard = map.lock().await;
    guard
        .entry(video_id.to_string())
        .or_insert_with(|| Arc::new(Mutex::new(())))
        .clone()
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MediaSubtitleStream {
    pub index: usize,
    pub codec: String,
    pub language: Option<String>,
    pub title: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MediaProbeInfo {
    pub duration_sec: f64,
    pub width: Option<u32>,
    pub height: Option<u32>,
    pub video_codec: Option<String>,
    pub audio_codec: Option<String>,
    pub subtitle_streams: Vec<MediaSubtitleStream>,
}

pub fn is_youtube_id(id: &str) -> bool {
    let clean = id.trim();
    clean.len() == 11
        && !clean.starts_with("loc_")
        && clean
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || c == '_' || c == '-')
}

pub fn thumb_cache_path(data_dir: &Path, video_id: &str) -> Result<PathBuf, String> {
    let clean = video_id.trim();
    if clean.is_empty()
        || clean.contains('/')
        || clean.contains('\\')
        || clean.contains("..")
    {
        return Err("Invalid video ID for thumbnail".to_string());
    }
    Ok(data_dir.join("thumbs").join(format!("{clean}.jpg")))
}

pub async fn probe_media_file(bin_dir: &Path, path: &Path) -> Result<MediaProbeInfo, String> {
    let ffprobe = find_binary("ffprobe", bin_dir)
        .or_else(|| find_binary("ffmpeg", bin_dir).and_then(|p| p.parent().map(|d| d.join("ffprobe"))).filter(|p| p.exists()))
        .ok_or_else(|| "ffprobe is not installed".to_string())?;

    let out = Command::new(ffprobe)
        .args([
            "-v",
            "quiet",
            "-print_format",
            "json",
            "-show_format",
            "-show_streams",
        ])
        .arg(path)
        .env("PATH", build_env_path(bin_dir))
        .output()
        .await
        .map_err(|e| format!("Failed to run ffprobe: {e}"))?;

    if !out.status.success() {
        return Err("ffprobe failed to inspect media file".to_string());
    }

    parse_ffprobe_json(&out.stdout)
}

pub fn parse_ffprobe_json(raw: &[u8]) -> Result<MediaProbeInfo, String> {
    let val: Value =
        serde_json::from_slice(raw).map_err(|e| format!("Invalid ffprobe JSON: {e}"))?;
    let duration_sec = val
        .get("format")
        .and_then(|f| f.get("duration"))
        .and_then(|d| d.as_str().and_then(|s| s.parse::<f64>().ok()).or_else(|| d.as_f64()))
        .unwrap_or(0.0);

    let mut width = None;
    let mut height = None;
    let mut video_codec = None;
    let mut audio_codec = None;
    let mut subtitle_streams = Vec::new();

    if let Some(streams) = val.get("streams").and_then(Value::as_array) {
        for s in streams {
            let codec_type = s.get("codec_type").and_then(Value::as_str).unwrap_or("");
            let codec_name = s
                .get("codec_name")
                .and_then(Value::as_str)
                .map(str::to_string);
            match codec_type {
                "video" if video_codec.is_none() => {
                    video_codec = codec_name;
                    width = s.get("width").and_then(Value::as_u64).map(|n| n as u32);
                    height = s.get("height").and_then(Value::as_u64).map(|n| n as u32);
                }
                "audio" if audio_codec.is_none() => {
                    audio_codec = codec_name;
                }
                "subtitle" => {
                    let idx = s.get("index").and_then(Value::as_u64).unwrap_or(0) as usize;
                    let codec = codec_name.unwrap_or_default();
                    let tags = s.get("tags");
                    let language = tags
                        .and_then(|t| t.get("language"))
                        .and_then(Value::as_str)
                        .map(str::to_string);
                    let title = tags
                        .and_then(|t| t.get("title"))
                        .and_then(Value::as_str)
                        .map(str::to_string);
                    subtitle_streams.push(MediaSubtitleStream {
                        index: idx,
                        codec,
                        language,
                        title,
                    });
                }
                _ => {}
            }
        }
    }

    Ok(MediaProbeInfo {
        duration_sec,
        width,
        height,
        video_codec,
        audio_codec,
        subtitle_streams,
    })
}

pub async fn extract_embedded_subtitle_srt(
    bin_dir: &Path,
    media_path: &Path,
    stream_index: usize,
    out_srt: &Path,
) -> Result<(), String> {
    let ffmpeg = find_binary("ffmpeg", bin_dir)
        .ok_or_else(|| "ffmpeg is not installed".to_string())?;
    let map_arg = format!("0:{stream_index}");
    let out = Command::new(ffmpeg)
        .args(["-y", "-i"])
        .arg(media_path)
        .args(["-map", &map_arg, "-f", "srt"])
        .arg(out_srt)
        .env("PATH", build_env_path(bin_dir))
        .output()
        .await
        .map_err(|e| format!("Failed to extract embedded subtitle: {e}"))?;
    if !out.status.success() {
        return Err(String::from_utf8_lossy(&out.stderr).trim().to_string());
    }
    Ok(())
}

/// Returns path to cached JPEG thumbnail (`<data_dir>/thumbs/{video_id}.jpg`),
/// generating/fetching it if missing.
pub async fn ensure_video_thumbnail(
    data_dir: &Path,
    bin_dir: &Path,
    video_id: &str,
    local_path: Option<&Path>,
    stream_url: Option<&str>,
) -> Result<PathBuf, String> {
    let dest = thumb_cache_path(data_dir, video_id)?;
    if dest.is_file() {
        return Ok(dest);
    }

    let lock = thumb_lock_for(video_id).await;
    let _guard = lock.lock().await;
    if dest.is_file() {
        return Ok(dest);
    }
    if let Some(parent) = dest.parent() {
        fs::create_dir_all(parent).map_err(|e| e.to_string())?;
    }

    let unique_suffix = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_nanos())
        .unwrap_or(0);

    if is_youtube_id(video_id) {
        let client = thumb_http_client();
        for variant in ["hqdefault.jpg", "mqdefault.jpg"] {
            let url = format!("https://i.ytimg.com/vi/{video_id}/{variant}");
            if let Ok(resp) = client.get(&url).send().await {
                if resp.status().is_success() {
                    if let Ok(bytes) = resp.bytes().await {
                        if bytes.len() > 1024 {
                            let tmp = dest.with_extension(format!("{unique_suffix}.jpg.tmp"));
                            if fs::write(&tmp, &bytes).is_ok() && fs::rename(&tmp, &dest).is_ok() {
                                return Ok(dest);
                            }
                            let _ = fs::remove_file(&tmp);
                        }
                    }
                }
            }
        }
    }

    let source_input = if let Some(lp) = local_path.filter(|p| p.is_file()) {
        lp.to_string_lossy().into_owned()
    } else if let Some(su) = stream_url {
        su.to_string()
    } else {
        return Err("No local file or stream URL available for thumbnail".to_string());
    };

    let ffmpeg = find_binary("ffmpeg", bin_dir)
        .ok_or_else(|| "ffmpeg is not installed".to_string())?;
    let _permit = THUMB_FFMPEG_SEM
        .acquire()
        .await
        .map_err(|e| format!("Thumbnail semaphore closed: {e}"))?;
    let tmp = dest.with_extension(format!("{unique_suffix}.tmp.jpg"));

    for seek_sec in ["2", "0"] {
        let _ = fs::remove_file(&tmp);
        let out = Command::new(&ffmpeg)
            .args([
                "-y",
                "-ss",
                seek_sec,
                "-i",
                &source_input,
                "-frames:v",
                "1",
                "-vf",
                "scale=480:-2",
                "-q:v",
                "4",
            ])
            .arg(&tmp)
            .env("PATH", build_env_path(bin_dir))
            .output()
            .await
            .map_err(|e| format!("Failed to extract video thumbnail: {e}"))?;

        if out.status.success() && tmp.is_file() && fs::metadata(&tmp).is_ok_and(|m| m.len() > 256) {
            fs::rename(&tmp, &dest).map_err(|e| e.to_string())?;
            return Ok(dest);
        }
    }

    let _ = fs::remove_file(&tmp);
    Err("Failed to generate thumbnail frame".to_string())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn youtube_id_distinguishes_yt_and_local_ids() {
        assert!(is_youtube_id("dQw4w9WgXcQ"));
        assert!(!is_youtube_id("loc_9f4c2a1b0e"));
        assert!(!is_youtube_id("short"));
    }

    #[test]
    fn parses_ffprobe_json_streams_and_duration() {
        let sample = br#"{
          "format": { "duration": "1452.34" },
          "streams": [
            { "index": 0, "codec_type": "video", "codec_name": "h264", "width": 1920, "height": 1080 },
            { "index": 1, "codec_type": "audio", "codec_name": "aac" },
            { "index": 2, "codec_type": "subtitle", "codec_name": "subrip", "tags": { "language": "chi", "title": "Chinese" } }
          ]
        }"#;
        let info = parse_ffprobe_json(sample).unwrap();
        assert!((info.duration_sec - 1452.34).abs() < 0.01);
        assert_eq!(info.width, Some(1920));
        assert_eq!(info.height, Some(1080));
        assert_eq!(info.video_codec.as_deref(), Some("h264"));
        assert_eq!(info.subtitle_streams.len(), 1);
        assert_eq!(info.subtitle_streams[0].language.as_deref(), Some("chi"));
    }
}
