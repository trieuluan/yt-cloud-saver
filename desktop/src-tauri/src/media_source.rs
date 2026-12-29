use crate::config::AppConfig;
use crate::jobs::SavedIdsCache;
use crate::tools::{build_env_path, find_binary, ytdlp_command};
use std::path::{Path, PathBuf};
use tokio::process::Command;

#[derive(Clone, Copy)]
pub(crate) enum MediaKind {
    Video,
    Audio,
}

pub(crate) fn valid_youtube_media_url(value: &str) -> bool {
    let Ok(url) = url::Url::parse(value) else { return false };
    if !crate::server::is_valid_youtube_url(value) { return false; }
    let video_id = match (url.host_str(), url.path()) {
        (Some("youtu.be"), path) => path.strip_prefix('/').map(str::to_string),
        (_, "/watch") => url.query_pairs().find(|(key, _)| key == "v").map(|(_, value)| value.into_owned()),
        (_, path) => ["/shorts/", "/live/", "/embed/"].into_iter().find_map(|prefix| path.strip_prefix(prefix).map(str::to_string)),
    };
    video_id.as_deref().is_some_and(crate::media_probe::is_youtube_id)
}

pub(crate) async fn resolve_media(
    data_dir: &Path,
    bin_dir: &Path,
    config: &AppConfig,
    local: Option<&Path>,
    url: &str,
    video_id: &str,
    output: &Path,
    kind: MediaKind,
) -> Result<PathBuf, String> {
    let ffmpeg = find_binary("ffmpeg", bin_dir).ok_or("ffmpeg is not installed")?;
    let mut inputs = Vec::new();
    let library_local = crate::library_meta::load_meta(data_dir).videos.get(video_id)
        .and_then(|entry| entry.local_source_path.as_ref()).map(PathBuf::from);
    let local = local.or(library_local.as_deref());
    let cache = std::fs::read(data_dir.join("saved_ids.json"))
        .ok().and_then(|raw| serde_json::from_slice::<SavedIdsCache>(&raw).ok());
    let cloud_file = cache.as_ref().and_then(|cache| cache.files.get(video_id));
    let downloaded_local = if local.is_none() {
        cloud_file
            .and_then(|file| crate::download::local_file_name(&file.remote_path))
            .map(|name| crate::download::resolve_dest_dir(None, &config.download_dir).join(name))
            .filter(|p| p.is_file())
    } else {
        None
    };
    let local = local.or(downloaded_local.as_deref());
    if let Some(path) = local {
        match crate::media_probe::probe_media_file(bin_dir, path).await {
            Ok(info) if path.is_file() && info.video_codec.is_some() && info.duration_sec > 0.0 => {
                inputs.push(("local", path.to_string_lossy().into_owned()));
            }
            result => eprintln!("[media] local: invalid or unavailable ({result:?}); fallback"),
        }
    } else {
        eprintln!("[media] local: no file; fallback");
    }
    let configured_remote = config.rclone_remote.trim().split_once(':').map(|(name, _)| name);
    let cloud_remote = cloud_file.and_then(|file| file.remote_path.split_once(':').map(|(name, _)| name));
    let cloud_available = configured_remote.is_some_and(|name| !name.is_empty())
        && configured_remote == cloud_remote
        && !video_id.is_empty()
        && video_id.chars().all(|c| c.is_ascii_alphanumeric() || c == '_' || c == '-');
    if cloud_available {
        inputs.push(("drive", format!("http://127.0.0.1:{}/stream/{video_id}?source=cloud", config.port)));
    }
    for (source, input) in inputs {
        eprintln!("[media] {source}: attempting media extraction");
        let mut command = Command::new(&ffmpeg);
        command.args(["-y", "-i", &input]);
        match kind {
            MediaKind::Video => { command.args(["-an", "-vf", "scale='min(640,iw)':'min(640,ih)':force_original_aspect_ratio=decrease:force_divisible_by=2", "-c:v", "libx264", "-preset", "ultrafast", "-crf", "30"]); }
            MediaKind::Audio => { command.args(["-vn", "-c:a", "aac", "-b:a", "96k"]); }
        }
        let result = command.arg(output).env("PATH", build_env_path(bin_dir)).kill_on_drop(true).output().await;
        if result.as_ref().is_ok_and(|out| out.status.success()) && output.is_file() {
            eprintln!("[media] {source}: selected");
            return Ok(output.to_path_buf());
        }
        let _ = std::fs::remove_file(output);
        eprintln!("[media] {source}: extraction failed; fallback");
    }
    if !cloud_available {
        eprintln!("[media] drive: no matching cached cloud file or remote; fallback");
    }
    if !valid_youtube_media_url(url) {
        eprintln!("[media] youtube: no valid URL; skipped");
        return Err("No usable media source".to_string());
    }
    let ytdlp = find_binary("yt-dlp", bin_dir).ok_or("yt-dlp is not installed")?;
    let format = match kind {
        MediaKind::Video => "bv*[vcodec^=avc1][height<=360]/bv*[height<=360]/b[height<=360]/b",
        MediaKind::Audio => "ba[ext=m4a]/ba",
    };
    let mut command = ytdlp_command(&ytdlp, bin_dir, output.parent().unwrap_or(data_dir))?;
    command.args(["--no-playlist", "-f", format, "-o"]).arg(output);
    if !config.cookies_browser.is_empty() {
        command.args(["--cookies-from-browser", &config.cookies_browser]);
    }
    eprintln!("[media] youtube: local and drive unavailable; attempting yt-dlp");
    let result = command.arg(url).kill_on_drop(true).output().await.map_err(|err| err.to_string())?;
    if result.status.success() && output.is_file() {
        eprintln!("[media] youtube: selected");
        Ok(output.to_path_buf())
    } else {
        let _ = std::fs::remove_file(output);
        Err(format!("yt-dlp media download failed: {}", crate::tools::explain_ytdlp_error(&String::from_utf8_lossy(&result.stderr), bin_dir)))
    }
}

#[cfg(all(test, unix))]
mod tests {
    use super::*;
    use std::os::unix::fs::PermissionsExt;

    struct Fixture {
        root: PathBuf,
        bin: PathBuf,
        config: AppConfig,
    }

    impl Fixture {
        fn new() -> Self {
            let root = std::env::temp_dir().join(format!("media-resolver-{}", uuid::Uuid::new_v4()));
            let bin = root.join("bin");
            std::fs::create_dir_all(&bin).unwrap();
            std::fs::create_dir_all(root.join("cloud")).unwrap();
            let script = |name: &str, body: &str| {
                let path = bin.join(name);
                std::fs::write(&path, body).unwrap();
                std::fs::set_permissions(path, std::fs::Permissions::from_mode(0o755)).unwrap();
            };
            script("ffprobe", "#!/bin/sh\ncase \"$*\" in *corrupt*) exit 1;; esac\nprintf '%s' '{\"format\":{\"duration\":\"10\"},\"streams\":[{\"codec_type\":\"video\",\"codec_name\":\"h264\"}]}'\n");
            script("ffmpeg", &format!("#!/bin/sh\necho \"$*\" >> '{}/ffmpeg.log'\ncase \"$*\" in *127.0.0.1*) rclone lsf '{}/cloud' >/dev/null || exit 1; [ ! -f '{}/drive-fail' ] || exit 1;; esac\nfor arg do output=\"$arg\"; done\nprintf media > \"$output\"\n", root.display(), root.display(), root.display()));
            script("yt-dlp", &format!("#!/bin/sh\necho media >> '{}/ytdlp.log'\nwhile [ $# -gt 0 ]; do if [ \"$1\" = -o ]; then shift; output=$1; fi; shift; done\nprintf media > \"$output\"\n", root.display()));
            script("rclone", include_str!("test_fixtures/fake_rclone.sh"));
            let mut config = AppConfig::default();
            config.rclone_remote = "fake:videos".into();
            std::fs::write(root.join("saved_ids.json"), r#"{"ids":["video123456"],"files":{"video123456":{"remotePath":"fake:videos/test.mp4","size":1}},"lastSyncedAt":null}"#).unwrap();
            Self { root, bin, config }
        }

        async fn resolve(&self, local: Option<&Path>, url: &str, kind: MediaKind) -> Result<PathBuf, String> {
            let output = self.root.join(match kind { MediaKind::Video => "out.mp4", MediaKind::Audio => "out.m4a" });
            resolve_media(&self.root, &self.bin, &self.config, local, url, "video123456", &output, kind).await
        }
    }

    impl Drop for Fixture {
        fn drop(&mut self) { let _ = std::fs::remove_dir_all(&self.root); }
    }

    #[tokio::test]
    async fn local_media_wins_for_save_video_and_audio_without_second_ytdlp_download() {
        let fixture = Fixture::new();
        let file = fixture.root.join("downloaded.mp4");
        std::fs::write(&file, "media").unwrap();
        for kind in [MediaKind::Video, MediaKind::Audio] {
            fixture.resolve(Some(&file), "https://www.youtube.com/watch?v=video123456", kind).await.unwrap();
        }
        assert!(!fixture.root.join("ytdlp.log").exists());
        let log = std::fs::read_to_string(fixture.root.join("ffmpeg.log")).unwrap();
        assert_eq!(log.lines().count(), 2);
        assert!(log.contains("scale='min(640,iw)':'min(640,ih)'"));
        assert!(!log.contains("/stream/"));
    }

    #[tokio::test]
    async fn corrupt_local_falls_back_to_fake_drive_before_youtube() {
        let fixture = Fixture::new();
        let file = fixture.root.join("corrupt.mp4");
        std::fs::write(&file, "broken").unwrap();
        fixture.resolve(Some(&file), "https://www.youtube.com/watch?v=video123456", MediaKind::Audio).await.unwrap();
        assert!(std::fs::read_to_string(fixture.root.join("ffmpeg.log")).unwrap().contains("/stream/video123456"));
        assert!(!fixture.root.join("ytdlp.log").exists());
    }

    #[tokio::test]
    async fn failed_drive_falls_back_to_youtube() {
        let fixture = Fixture::new();
        std::fs::write(fixture.root.join("drive-fail"), "").unwrap();
        fixture.resolve(None, "https://www.youtube.com/watch?v=video123456", MediaKind::Audio).await.unwrap();
        assert_eq!(std::fs::read_to_string(fixture.root.join("ytdlp.log")).unwrap().lines().count(), 1);
    }

    #[tokio::test]
    async fn no_youtube_url_never_invokes_ytdlp() {
        let fixture = Fixture::new();
        std::fs::write(fixture.root.join("drive-fail"), "").unwrap();
        assert!(fixture.resolve(None, "", MediaKind::Audio).await.is_err());
        assert!(fixture.resolve(None, "https://example.invalid/video", MediaKind::Video).await.is_err());
        assert!(fixture.resolve(None, "https://youtube.com/", MediaKind::Video).await.is_err());
        assert!(!fixture.root.join("ytdlp.log").exists());
    }

    #[tokio::test]
    async fn library_import_local_precedes_cloud_without_youtube_url() {
        let fixture = Fixture::new();
        let file = fixture.root.join("import.mp4");
        std::fs::write(&file, "media").unwrap();
        let meta = serde_json::json!({"videos":{"video123456":{"origin":"local","localSourcePath":file,"updatedAt":"now"}}});
        std::fs::write(fixture.root.join("library_meta.json"), meta.to_string()).unwrap();
        fixture.resolve(None, "", MediaKind::Audio).await.unwrap();
        let log = std::fs::read_to_string(fixture.root.join("ffmpeg.log")).unwrap();
        assert!(log.contains("import.mp4"));
        assert!(!log.contains("/stream/"));
        assert!(!fixture.root.join("ytdlp.log").exists());
    }

    #[tokio::test]
    async fn other_remote_is_not_used_for_cached_cloud_file() {
        let mut fixture = Fixture::new();
        fixture.config.rclone_remote = "other:videos".into();
        fixture.resolve(None, "https://www.youtube.com/watch?v=video123456", MediaKind::Video).await.unwrap();
        assert!(!fixture.root.join("ffmpeg.log").exists());
        assert_eq!(std::fs::read_to_string(fixture.root.join("ytdlp.log")).unwrap().lines().count(), 1);
    }
}
