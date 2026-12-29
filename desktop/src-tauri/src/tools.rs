use serde::{Deserialize, Serialize};
use std::path::{Path, PathBuf};
use tokio::process::Command;

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ToolsStatus {
    pub yt_dlp: bool,
    pub ffmpeg: bool,
    pub rclone: bool,
    pub deno: bool,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct WhisperStatus {
    pub cli_installed: bool,
    pub downloaded_models: Vec<String>,
    pub yamnet_installed: bool,
    pub wespeaker_installed: bool,
}

#[derive(Debug, Deserialize)]
struct RcloneItem {
    #[serde(rename = "Path")]
    path: String,
    #[serde(rename = "Name")]
    name: String,
    #[serde(rename = "Size")]
    size: Option<i64>,
    #[serde(rename = "IsDir")]
    is_dir: bool,
    #[serde(rename = "ModTime")]
    mod_time: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CloudFileInfo {
    pub remote_path: String,
    pub size: u64,
    /// RFC3339 `ModTime` from `rclone lsjson`; absent in caches saved before B1.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub modified_at: Option<String>,
    /// Title parsed from the `... [<id>].ext` filename; empty in caches saved before B1.
    #[serde(default)]
    pub title: String,
}

fn join_remote_path(base: &str, rel: &str) -> String {
    let clean_base = base.trim_end_matches('/');
    let clean_rel = rel.trim_start_matches('/');
    if clean_rel.is_empty() {
        return clean_base.to_string();
    }
    if clean_base.ends_with(':') {
        format!("{clean_base}{clean_rel}")
    } else {
        format!("{clean_base}/{clean_rel}")
    }
}

fn extract_video_id_from_filename(name: &str) -> Option<String> {
    let stem = name.rsplit_once('.').map(|(s, _)| s).unwrap_or(name);
    if !stem.ends_with(']') {
        return None;
    }
    let open_idx = stem.rfind('[')?;
    let id = &stem[open_idx + 1..stem.len() - 1];
    if (6..=20).contains(&id.len())
        && id.chars().all(|c| c.is_ascii_alphanumeric() || c == '_' || c == '-')
    {
        Some(id.to_string())
    } else {
        None
    }
}

/// Title part of a `... [<id>].ext` filename (everything before the `[<id>]` suffix).
fn extract_title_from_filename(name: &str) -> String {
    let stem = name.rsplit_once('.').map(|(s, _)| s).unwrap_or(name);
    match stem.rfind('[') {
        Some(idx) => stem[..idx].trim().to_string(),
        None => stem.trim().to_string(),
    }
}

fn parse_cloud_files(
    json: &[u8],
    remote_path: &str,
) -> Result<std::collections::HashMap<String, CloudFileInfo>, String> {
    let items: Vec<RcloneItem> = serde_json::from_slice(json)
        .map_err(|e| format!("Failed to parse rclone output: {e}"))?;

    let mut map = std::collections::HashMap::new();
    for item in items {
        if !item.is_dir {
            if let Some(id) = extract_video_id_from_filename(&item.name) {
                let full_path = join_remote_path(remote_path, &item.path);
                let size = item.size.unwrap_or(0).max(0) as u64;
                map.insert(
                    id,
                    CloudFileInfo {
                        remote_path: full_path,
                        size,
                        modified_at: item.mod_time,
                        title: extract_title_from_filename(&item.name),
                    },
                );
            }
        }
    }
    Ok(map)
}

pub async fn scan_remote_videos(
    bin_dir: &Path,
    remote_path: &str,
) -> Result<std::collections::HashMap<String, CloudFileInfo>, String> {
    if !remote_path.contains(':') {
        return Err("Invalid rclone path".to_string());
    }
    let rclone = find_binary("rclone", bin_dir)
        .ok_or_else(|| "rclone is not installed".to_string())?;

    let out = Command::new(rclone)
        .args([
            "lsjson",
            "-R",
            "--files-only",
            "--no-mimetype",
            remote_path,
        ])
        .env("PATH", build_env_path(bin_dir))
        .output()
        .await
        .map_err(|e| format!("Failed to run rclone: {e}"))?;

    if !out.status.success() {
        return Err(String::from_utf8_lossy(&out.stderr).trim().to_string());
    }

    parse_cloud_files(&out.stdout, remote_path)
}

pub async fn scan_subtitle_video_ids(
    bin_dir: &Path,
    subtitles_path: &str,
) -> Result<std::collections::HashSet<String>, String> {
    if !subtitles_path.contains(':') {
        return Err("Invalid rclone path".to_string());
    }
    let rclone = find_binary("rclone", bin_dir)
        .ok_or_else(|| "rclone is not installed".to_string())?;

    let out = Command::new(rclone)
        .args(["lsjson", "--files-only", "--no-mimetype", subtitles_path])
        .env("PATH", build_env_path(bin_dir))
        .output()
        .await
        .map_err(|e| format!("Failed to run rclone: {e}"))?;

    subtitle_scan_result(out.status.success(), &out.stdout, &out.stderr)
}

/// Folder missing on Drive = nobody has subs yet (empty set); any other failure = Err (unknown).
fn subtitle_scan_result(
    success: bool,
    stdout: &[u8],
    stderr: &[u8],
) -> Result<std::collections::HashSet<String>, String> {
    if success {
        return parse_subtitle_video_ids(stdout);
    }
    let err = String::from_utf8_lossy(stderr).trim().to_string();
    if err.to_lowercase().contains("not found") {
        return Ok(Default::default());
    }
    Err(err)
}

/// Parses `<video_id>_<lang>.json` names from the `_ytcs_subtitles` listing.
pub fn parse_subtitle_video_ids(json: &[u8]) -> Result<std::collections::HashSet<String>, String> {
    let items: Vec<RcloneItem> = serde_json::from_slice(json)
        .map_err(|e| format!("Failed to parse rclone output: {e}"))?;
    Ok(items
        .into_iter()
        .filter(|i| !i.is_dir && i.name != "library_meta.json")
        .filter_map(|i| i.name.strip_suffix(".json").map(str::to_string))
        .filter(|stem| !stem.ends_with("_raw"))
        .filter_map(|stem| stem.rsplit_once('_').map(|(id, _)| id.to_string()))
        .filter(|id| !id.is_empty())
        .collect())
}

pub fn ytdlp_command(ytdlp: &Path, bin_dir: &Path, work_dir: &Path) -> Result<Command, String> {
    std::fs::create_dir_all(work_dir).map_err(|e| format!("Failed to create yt-dlp working directory: {e}"))?;
    let work_dir = std::fs::canonicalize(work_dir).map_err(|e| e.to_string())?;
    if work_dir.parent().is_none() {
        return Err("yt-dlp working directory cannot be a filesystem root".into());
    }
    let tmp_dir = work_dir.join(".ytdlp-tmp");
    std::fs::create_dir_all(&tmp_dir).map_err(|e| format!("Failed to create yt-dlp temp directory: {e}"))?;
    let tmp_dir = std::fs::canonicalize(tmp_dir).map_err(|e| e.to_string())?;
    let executable = if ytdlp.is_absolute() {
        ytdlp.to_path_buf()
    } else {
        std::env::current_dir().map_err(|e| e.to_string())?.join(ytdlp)
    };
    let mut temp_path = std::ffi::OsString::from("temp:");
    temp_path.push(&tmp_dir);
    let mut command = Command::new(executable);
    command.current_dir(work_dir).env("PATH", build_env_path(bin_dir))
        .env("TMPDIR", &tmp_dir).env("TEMP", &tmp_dir).env("TMP", &tmp_dir)
        .arg("--paths").arg(temp_path);
    Ok(command)
}

pub fn build_env_path(bin_dir: &Path) -> String {
    let current = std::env::var("PATH").unwrap_or_default();
    let sep = if cfg!(windows) { ";" } else { ":" };
    let mut parts = vec![bin_dir.to_string_lossy().to_string()];
    if !cfg!(windows) {
        parts.push("/opt/homebrew/bin".to_string());
        parts.push("/usr/local/bin".to_string());
    }
    if !current.is_empty() {
        parts.push(current);
    }
    parts.join(sep)
}

pub fn find_binary(name: &str, bin_dir: &Path) -> Option<PathBuf> {
    let exe_name = if cfg!(windows) {
        format!("{name}.exe")
    } else {
        name.to_string()
    };

    let local = bin_dir.join(&exe_name);
    if crate::qa_isolated() {
        let expected: &[u8] = match name {
            "rclone" => include_bytes!("test_fixtures/fake_rclone.sh"),
            "yt-dlp" => include_bytes!("test_fixtures/fake_ytdlp.sh"),
            _ => return None,
        };
        let metadata = std::fs::symlink_metadata(&local).ok()?;
        if !metadata.file_type().is_file() || metadata.len() != expected.len() as u64 || std::fs::read(&local).ok()?.as_slice() != expected {
            return None;
        }
        return Some(local);
    }
    if local.is_file() {
        return Some(local);
    }

    if !cfg!(windows) {
        for dir in ["/opt/homebrew/bin", "/usr/local/bin", "/usr/bin"] {
            let p = Path::new(dir).join(&exe_name);
            if p.is_file() {
                return Some(p);
            }
        }
    }

    if let Ok(path_var) = std::env::var("PATH") {
        for dir in std::env::split_paths(&path_var) {
            let p = dir.join(&exe_name);
            if p.is_file() {
                return Some(p);
            }
        }
    }

    None
}

pub async fn check_tools(bin_dir: &Path) -> ToolsStatus {
    ToolsStatus {
        yt_dlp: find_binary("yt-dlp", bin_dir).is_some(),
        ffmpeg: find_binary("ffmpeg", bin_dir).is_some(),
        rclone: find_binary("rclone", bin_dir).is_some(),
        deno: find_binary("deno", bin_dir).is_some(),
    }
}

/// YTCL-50: pin every rclone invocation to `<data_dir>/rclone.conf` so the OAuth
/// token lives in one place the app controls (chmod 0600). Copies the user's
/// existing rclone.conf once if present. Sets `RCLONE_CONFIG` process-wide — all
/// rclone commands inherit it. We never read the token value ourselves.
pub fn ensure_rclone_config(data_dir: &Path) {
    let target = data_dir.join("rclone.conf");
    if !target.exists() && crate::qa_isolated() {
        let _ = std::fs::OpenOptions::new().write(true).create_new(true).open(&target);
    } else if !target.exists() {
        let src = std::env::var("RCLONE_CONFIG")
            .map(PathBuf::from)
            .ok()
            .filter(|p| p.exists())
            .or_else(default_rclone_config_path)
            .filter(|p| p.exists());
        if let Some(src) = src {
            let _ = std::fs::copy(&src, &target);
        }
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        if target.exists() {
            let _ = std::fs::set_permissions(&target, std::fs::Permissions::from_mode(0o600));
        }
    }
    std::env::set_var("RCLONE_CONFIG", &target);
}

fn default_rclone_config_path() -> Option<PathBuf> {
    #[cfg(target_os = "windows")]
    {
        std::env::var("APPDATA").ok().map(|a| PathBuf::from(a).join("rclone").join("rclone.conf"))
    }
    #[cfg(not(target_os = "windows"))]
    {
        std::env::var("HOME")
            .ok()
            .map(|h| PathBuf::from(h).join(".config").join("rclone").join("rclone.conf"))
    }
}

pub async fn list_remotes(bin_dir: &Path) -> Vec<String> {
    let Some(rclone) = find_binary("rclone", bin_dir) else {
        return vec![];
    };
    let output = Command::new(rclone)
        .arg("listremotes")
        .env("PATH", build_env_path(bin_dir))
        .output()
        .await;

    match output {
        Ok(out) if out.status.success() => String::from_utf8_lossy(&out.stdout)
            .lines()
            .map(|l| l.trim().to_string())
            .filter(|l| !l.is_empty())
            .collect(),
        _ => vec![],
    }
}

pub async fn list_remote_dirs(bin_dir: &Path, remote_path: &str) -> Result<Vec<String>, String> {
    if !remote_path.contains(':') {
        return Err("Invalid rclone path (expected format like gdrive:folder)".to_string());
    }
    let rclone = find_binary("rclone", bin_dir)
        .ok_or_else(|| "rclone is not installed".to_string())?;

    let out = Command::new(rclone)
        .args(["lsjson", "--dirs-only", "--no-modtime", "--no-mimetype", remote_path])
        .env("PATH", build_env_path(bin_dir))
        .output()
        .await
        .map_err(|e| format!("Failed to run rclone: {e}"))?;

    if !out.status.success() {
        return Err(String::from_utf8_lossy(&out.stderr).trim().to_string());
    }

    let items: Vec<RcloneItem> = serde_json::from_slice(&out.stdout)
        .map_err(|e| format!("Failed to parse rclone output: {e}"))?;

    let mut dirs: Vec<String> = items
        .into_iter()
        .filter(|i| i.is_dir)
        .map(|i| i.name)
        .collect();
    dirs.sort();
    Ok(dirs)
}

pub async fn create_remote_dir(bin_dir: &Path, remote_path: &str) -> Result<(), String> {
    if !remote_path.contains(':') {
        return Err("Invalid rclone path (expected format like gdrive:folder)".to_string());
    }
    let rclone = find_binary("rclone", bin_dir)
        .ok_or_else(|| "rclone is not installed".to_string())?;

    let out = Command::new(rclone)
        .args(["mkdir", remote_path])
        .env("PATH", build_env_path(bin_dir))
        .output()
        .await
        .map_err(|e| format!("Failed to run rclone: {e}"))?;

    if !out.status.success() {
        return Err(String::from_utf8_lossy(&out.stderr).trim().to_string());
    }
    Ok(())
}

pub async fn verify_remote_ready(bin_dir: &Path, remote_path: &str) -> Result<(), String> {
    let remote_name = remote_path
        .split(':')
        .next()
        .unwrap_or("")
        .trim();
    if remote_name.is_empty() || !remote_path.contains(':') {
        return Err("Đích cloud không hợp lệ. Mở Cloud & Cài đặt để chọn thư mục.".to_string());
    }
    let rclone = find_binary("rclone", bin_dir)
        .ok_or_else(|| "rclone is not installed".to_string())?;

    let out = Command::new(rclone)
        .args(["config", "show", remote_name])
        .env("PATH", build_env_path(bin_dir))
        .output()
        .await
        .map_err(|e| format!("Failed to check rclone config: {e}"))?;

    if !out.status.success() {
        return Err(format!(
            "Cloud remote '{remote_name}:' chưa được cấu hình. Mở Cloud & Cài đặt để kết nối."
        ));
    }

    let text = String::from_utf8_lossy(&out.stdout);
    let has_token = text.lines().any(|line| {
        let trimmed = line.trim();
        trimmed.starts_with("token =") && trimmed.len() > "token =".len()
    });
    if !has_token {
        return Err(format!(
            "Google Drive ('{remote_name}:') chưa đăng nhập. Mở Cloud & Cài đặt để kết nối lại."
        ));
    }
    Ok(())
}

pub async fn connect_google_drive(bin_dir: &Path, remote_name: &str) -> Result<(), String> {
    let clean_name = remote_name.trim().trim_end_matches(':');
    if clean_name.is_empty() {
        return Err("Remote name cannot be empty".to_string());
    }
    let rclone = find_binary("rclone", bin_dir)
        .ok_or_else(|| "rclone is not installed. Please install rclone first.".to_string())?;

    let existing = list_remotes(bin_dir).await;
    let target = format!("{clean_name}:");
    let args: Vec<&str> = if existing.iter().any(|r| r == &target) {
        vec!["config", "reconnect", &target, "--auto-confirm"]
    } else {
        vec!["config", "create", clean_name, "drive", "--auto-confirm"]
    };

    let out = Command::new(rclone)
        .args(args)
        .env("PATH", build_env_path(bin_dir))
        .output()
        .await
        .map_err(|e| format!("Failed to launch Google Drive auth: {e}"))?;

    if !out.status.success() {
        return Err(String::from_utf8_lossy(&out.stderr).trim().to_string());
    }
    Ok(())
}

fn make_executable(path: &Path) {
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        if let Ok(meta) = std::fs::metadata(path) {
            let mut perms = meta.permissions();
            perms.set_mode(0o755);
            let _ = std::fs::set_permissions(path, perms);
        }
    }
}

pub async fn download_to_file(url: &str, dest: &Path) -> Result<(), String> {
    let client = reqwest::Client::builder()
        .user_agent("yt-cloud-saver/1.1")
        .build()
        .map_err(|e| e.to_string())?;
    let resp = client
        .get(url)
        .send()
        .await
        .map_err(|e| format!("Download failed ({url}): {e}"))?;
    if !resp.status().is_success() {
        return Err(format!("HTTP {} downloading {url}", resp.status()));
    }
    let bytes = resp.bytes().await.map_err(|e| e.to_string())?;
    std::fs::write(dest, &bytes).map_err(|e| e.to_string())?;
    Ok(())
}

fn find_file_recursive(dir: &Path, target_name: &str) -> Option<PathBuf> {
    let entries = std::fs::read_dir(dir).ok()?;
    for entry in entries.flatten() {
        let p = entry.path();
        if p.is_dir() {
            if let Some(found) = find_file_recursive(&p, target_name) {
                return Some(found);
            }
        } else if p.file_name().and_then(|n| n.to_str()) == Some(target_name) {
            return Some(p);
        }
    }
    None
}

async fn extract_binary_from_zip(zip_path: &Path, binary_name: &str, bin_dir: &Path) -> Result<(), String> {
    let extract_dir = bin_dir.join(format!("_extract_{binary_name}"));
    let _ = std::fs::remove_dir_all(&extract_dir);
    let found = unzip_binary(zip_path, binary_name, &extract_dir).await?;
    let dest = bin_dir.join(found.file_name().ok_or("Invalid archive entry")?);
    std::fs::copy(&found, &dest).map_err(|e| e.to_string())?;
    make_executable(&dest);

    let _ = std::fs::remove_dir_all(&extract_dir);
    let _ = std::fs::remove_file(zip_path);
    Ok(())
}

async fn unzip_binary(zip_path: &Path, binary_name: &str, extract_dir: &Path) -> Result<PathBuf, String> {
    std::fs::create_dir_all(extract_dir).map_err(|e| e.to_string())?;

    let status = if cfg!(windows) {
        Command::new("powershell")
            .args([
                "-NoProfile",
                "-Command",
                &format!(
                    "Expand-Archive -Path '{}' -DestinationPath '{}' -Force",
                    zip_path.display(),
                    extract_dir.display()
                ),
            ])
            .status()
            .await
    } else {
        Command::new("unzip")
            .args(["-o", &zip_path.to_string_lossy(), "-d", &extract_dir.to_string_lossy()])
            .status()
            .await
    }
    .map_err(|e| format!("Failed to extract archive: {e}"))?;

    if !status.success() {
        let _ = std::fs::remove_dir_all(extract_dir);
        return Err(format!("Archive extraction exited with {status}"));
    }

    let exe_name = if cfg!(windows) {
        format!("{binary_name}.exe")
    } else {
        binary_name.to_string()
    };
    find_file_recursive(extract_dir, &exe_name)
        .ok_or_else(|| format!("{exe_name} not found inside downloaded archive"))
}

fn deno_url(os: &str, arch: &str) -> Option<String> {
    let target = match (os, arch) {
        ("macos", "aarch64") => "aarch64-apple-darwin",
        ("macos", "x86_64") => "x86_64-apple-darwin",
        ("windows", _) => "x86_64-pc-windows-msvc",
        ("linux", "x86_64") => "x86_64-unknown-linux-gnu",
        ("linux", "aarch64") => "aarch64-unknown-linux-gnu",
        _ => return None,
    };
    Some(format!("https://github.com/denoland/deno/releases/latest/download/deno-{target}.zip"))
}

async fn install_deno(bin_dir: &Path) -> Result<(), String> {
    if find_binary("deno", bin_dir).is_some() {
        return Ok(());
    }
    let url = deno_url(std::env::consts::OS, std::env::consts::ARCH).ok_or("Deno is not available for this platform")?;
    let zip_path = bin_dir.join("deno.zip");
    download_to_file(&url, &zip_path).await?;
    extract_binary_from_zip(&zip_path, "deno", bin_dir).await
}

/// Turns known yt-dlp YouTube failures into a Vietnamese fix; anything else passes through.
pub fn explain_ytdlp_error(stderr: &str, bin_dir: &Path) -> String {
    explain_ytdlp(stderr, find_binary("deno", bin_dir).is_some())
}

fn explain_ytdlp(stderr: &str, has_deno: bool) -> String {
    let lower = stderr.to_lowercase();
    // Only `ERROR` lines pick the hint; warnings merely qualify "format not available".
    for line in stderr.lines().map(str::trim).filter(|l| l.starts_with("ERROR")) {
        let error = line.to_lowercase();
        let hint = if error.contains("sign in to confirm") {
            "YouTube đòi đăng nhập/xác minh. Đăng nhập YouTube trên trình duyệt, chọn trình duyệt đó ở mục \"Cookies trình duyệt\", tắt VPN nếu có rồi thử lại.".to_string()
        } else if error.contains("cookies database") || error.contains("cookie database") || (error.contains("cookies") && error.contains("not permitted")) {
            let mac = if cfg!(target_os = "macos") {
                " Nếu bị chặn: System Settings > Privacy & Security > Full Disk Access, bật cho app (đây là quyền rộng)."
            } else {
                ""
            };
            format!("Không đọc được cookies: trình duyệt có thể chưa có dữ liệu trên máy này, hoặc hệ điều hành chặn.{mac}")
        } else if error.contains("challenge solving failed")
            || error.contains("javascript runtime")
            || (error.contains("requested format is not available")
                && ["challenge solving failed", "javascript runtime", "only images are available"].iter().any(|s| lower.contains(s)))
        {
            if has_deno {
                "Không giải được mã video YouTube. Bấm \"Cập nhật công cụ\" trong mục Công cụ rồi thử lại.".to_string()
            } else {
                "Thiếu Deno để giải mã video YouTube. Bấm \"Tải công cụ còn thiếu\" rồi thử lại.".to_string()
            }
        } else {
            continue;
        };
        // One line: track errors keep only the first line.
        return format!("{hint} ({line})");
    }
    stderr.to_string()
}

pub async fn install_missing_tools(bin_dir: &Path) -> Result<ToolsStatus, String> {
    if crate::qa_isolated() {
        return Err("Tool installation is disabled in QA isolated mode".to_string());
    }
    std::fs::create_dir_all(bin_dir).map_err(|e| e.to_string())?;

    let url = |name| tool_url(name, std::env::consts::OS, std::env::consts::ARCH);

    if find_binary("yt-dlp", bin_dir).is_none() {
        let exe_name = if cfg!(windows) { "yt-dlp.exe" } else { "yt-dlp" };
        let dest = bin_dir.join(exe_name);
        download_to_file(&url("yt-dlp").ok_or("yt-dlp is not available for this platform")?, &dest).await?;
        make_executable(&dest);
    }

    if find_binary("rclone", bin_dir).is_none() {
        let zip_path = bin_dir.join("rclone.zip");
        download_to_file(&url("rclone").ok_or("rclone is not available for this platform")?, &zip_path).await?;
        extract_binary_from_zip(&zip_path, "rclone", bin_dir).await?;
    }

    // Reported after ffmpeg so neither install can block the other.
    let deno = install_deno(bin_dir).await;

    if find_binary("ffmpeg", bin_dir).is_none() {
        let url = url("ffmpeg").ok_or("On Linux, please install ffmpeg via your package manager (e.g. sudo apt install ffmpeg).")?;
        let zip_path = bin_dir.join("ffmpeg.zip");
        download_to_file(&url, &zip_path).await?;
        extract_binary_from_zip(&zip_path, "ffmpeg", bin_dir).await?;
    }

    deno?;
    Ok(check_tools(bin_dir).await)
}

/// Official "latest" download for each managed tool; `None` when there is none.
fn tool_url(name: &str, os: &str, arch: &str) -> Option<String> {
    let url = match (name, os) {
        ("deno", _) => return deno_url(os, arch),
        ("yt-dlp", "macos") => "https://github.com/yt-dlp/yt-dlp/releases/latest/download/yt-dlp_macos",
        ("yt-dlp", "windows") => "https://github.com/yt-dlp/yt-dlp/releases/latest/download/yt-dlp.exe",
        ("yt-dlp", _) => "https://github.com/yt-dlp/yt-dlp/releases/latest/download/yt-dlp",
        ("rclone", "macos") if arch == "aarch64" => "https://downloads.rclone.org/rclone-current-osx-arm64.zip",
        ("rclone", "macos") => "https://downloads.rclone.org/rclone-current-osx-amd64.zip",
        ("rclone", "windows") => "https://downloads.rclone.org/rclone-current-windows-amd64.zip",
        ("rclone", _) => "https://downloads.rclone.org/rclone-current-linux-amd64.zip",
        ("ffmpeg", "macos") => "https://evermeet.cx/ffmpeg/getrelease/zip",
        ("ffmpeg", "windows") => "https://github.com/yt-dlp/FFmpeg-Builds/releases/latest/download/ffmpeg-master-latest-win64-gpl.zip",
        _ => return None,
    };
    Some(url.to_string())
}

#[derive(Debug, Clone, Serialize)]
pub struct ToolUpdate {
    pub name: &'static str,
    /// "updated" | "skipped" | "failed"
    pub state: &'static str,
    /// Version when updated, otherwise the reason.
    pub detail: String,
}

pub async fn update_tools(bin_dir: &Path) -> Result<Vec<ToolUpdate>, String> {
    if crate::qa_isolated() {
        return Err("Tool installation is disabled in QA isolated mode".to_string());
    }
    std::fs::create_dir_all(bin_dir).map_err(|e| e.to_string())?;
    Ok(update_tools_with(bin_dir, |url, dest| async move { download_to_file(&url, &dest).await }).await)
}

async fn update_tools_with<F, Fut>(bin_dir: &Path, fetch: F) -> Vec<ToolUpdate>
where
    F: Fn(String, PathBuf) -> Fut,
    Fut: std::future::Future<Output = Result<(), String>>,
{
    let mut results = Vec::new();
    for (name, version_arg) in [("yt-dlp", "--version"), ("deno", "--version"), ("ffmpeg", "-version"), ("rclone", "version")] {
        let exe = if cfg!(windows) { format!("{name}.exe") } else { name.to_string() };
        // yt-dlp and Deno always go to bin_dir; ffmpeg and rclone only if the app already owns them.
        let owned = matches!(name, "yt-dlp" | "deno") || bin_dir.join(&exe).is_file();
        let url = tool_url(name, std::env::consts::OS, std::env::consts::ARCH);
        let (state, detail) = match url {
            _ if !owned && find_binary(name, bin_dir).is_some() => ("skipped", "do hệ thống quản lý".to_string()),
            None => ("skipped", "không có nguồn tải cho máy này".to_string()),
            Some(_) if !owned => ("skipped", "chưa cài".to_string()),
            Some(url) => {
                let tmp = bin_dir.join(format!("_update_{}", uuid::Uuid::new_v4()));
                let result = replace_tool(&tmp, &bin_dir.join(&exe), name, version_arg, fetch(url, tmp.join("download.zip"))).await;
                let _ = std::fs::remove_dir_all(&tmp);
                match result {
                    Ok(version) => ("updated", version),
                    Err(e) => ("failed", e.chars().take(160).collect()),
                }
            }
        };
        results.push(ToolUpdate { name, state, detail });
    }
    results
}

/// Downloads into `tmp`, proves the new binary runs, then renames it over `dest`.
async fn replace_tool(
    tmp: &Path,
    dest: &Path,
    name: &str,
    version_arg: &str,
    fetch: impl std::future::Future<Output = Result<(), String>>,
) -> Result<String, String> {
    use std::time::Duration;
    std::fs::create_dir_all(tmp).map_err(|e| e.to_string())?;
    tokio::time::timeout(Duration::from_secs(600), fetch).await.map_err(|_| "Tải quá 10 phút".to_string())?
        .map_err(|_| "Không tải được, kiểm tra mạng rồi thử lại".to_string())?;

    let download = tmp.join("download.zip");
    let exe_name = dest.file_name().and_then(|n| n.to_str()).ok_or("Invalid tool path")?;
    let mut magic = [0u8; 2];
    let is_zip = std::fs::File::open(&download)
        .and_then(|mut f| std::io::Read::read_exact(&mut f, &mut magic))
        .map_err(|e| format!("File tải về bị hỏng: {e}"))
        .map(|_| &magic == b"PK")?;
    let candidate = if is_zip {
        unzip_binary(&download, name, &tmp.join("unzipped")).await.map_err(|_| "File tải về bị hỏng".to_string())?
    } else {
        let candidate = tmp.join(exe_name);
        std::fs::rename(&download, &candidate).map_err(|e| e.to_string())?;
        candidate
    };
    make_executable(&candidate);

    let mut command = Command::new(&candidate);
    command.arg(version_arg).kill_on_drop(true);
    let out = tokio::time::timeout(Duration::from_secs(60), command.output())
        .await
        .map_err(|_| "Bản mới không phản hồi khi chạy thử".to_string())?
        .map_err(|e| format!("Bản mới không chạy được: {e}"))?;
    if !out.status.success() {
        return Err(format!("Bản mới chạy thử thất bại ({})", out.status));
    }
    let stdout = String::from_utf8_lossy(&out.stdout);
    let version = stdout
        .lines()
        .next()
        .and_then(|l| l.split_whitespace().find(|w| w.contains(|c: char| c.is_ascii_digit())))
        .ok_or("Bản mới không báo phiên bản")?
        .to_string();

    std::fs::rename(&candidate, dest).map_err(|e| {
        if cfg!(windows) {
            "Không thay được file đang chạy. Đợi tải/đồng bộ xong rồi thử lại.".to_string()
        } else {
            format!("Không thay được file: {e}")
        }
    })?;
    Ok(version)
}

pub fn whisper_models_dir(data_dir: &Path) -> PathBuf {
    data_dir.join("models")
}

pub fn whisper_model_path(data_dir: &Path, model_name: &str) -> PathBuf {
    whisper_models_dir(data_dir).join(format!("ggml-{model_name}.bin"))
}

pub fn whisper_vad_model_path(data_dir: &Path) -> PathBuf {
    whisper_models_dir(data_dir).join("ggml-silero-v5.1.2.bin")
}

pub async fn ensure_whisper_vad_model(data_dir: &Path) -> Result<PathBuf, String> {
    let dest = whisper_vad_model_path(data_dir);
    if dest.is_file() && std::fs::metadata(&dest).map(|m| m.len() > 100_000).unwrap_or(false) {
        return Ok(dest);
    }
    let models_dir = whisper_models_dir(data_dir);
    std::fs::create_dir_all(&models_dir).map_err(|e| e.to_string())?;
    download_to_file(
        "https://huggingface.co/ggml-org/whisper-vad/resolve/main/ggml-silero-v5.1.2.bin",
        &dest,
    )
    .await?;
    Ok(dest)
}

pub fn check_whisper_status(data_dir: &Path, bin_dir: &Path) -> WhisperStatus {
    let cli_installed =
        find_binary("whisper-cli", bin_dir).is_some() || find_binary("whisper", bin_dir).is_some();
    let models_dir = whisper_models_dir(data_dir);
    let mut downloaded_models = vec![];
    for name in [
        "tiny",
        "base",
        "small",
        "medium",
        "large-v3-turbo-q5_0",
        "large-v3-turbo",
    ] {
        if models_dir.join(format!("ggml-{name}.bin")).is_file() {
            downloaded_models.push(name.to_string());
        }
    }
    WhisperStatus {
        cli_installed,
        downloaded_models,
        yamnet_installed: crate::yamnet::is_yamnet_installed(data_dir),
        wespeaker_installed: crate::diarize::is_wespeaker_installed(data_dir),
    }
}

pub async fn install_whisper_cli(bin_dir: &Path) -> Result<(), String> {
    if crate::qa_isolated() {
        return Err("Whisper installation is disabled in QA isolated mode".to_string());
    }
    std::fs::create_dir_all(bin_dir).map_err(|e| e.to_string())?;
    if find_binary("whisper-cli", bin_dir).is_some() || find_binary("whisper", bin_dir).is_some() {
        return Ok(());
    }

    if cfg!(target_os = "macos") {
        let out = Command::new("brew")
            .args(["install", "whisper-cpp"])
            .env("PATH", build_env_path(bin_dir))
            .output()
            .await
            .map_err(|e| format!("Homebrew is required on macOS to install whisper-cpp: {e}"))?;
        if !out.status.success() {
            return Err(String::from_utf8_lossy(&out.stderr).trim().to_string());
        }
        return Ok(());
    }

    if cfg!(target_os = "windows") {
        let zip_path = bin_dir.join("whisper.zip");
        download_to_file(
            "https://github.com/ggml-org/whisper.cpp/releases/latest/download/whisper-bin-x64.zip",
            &zip_path,
        )
        .await?;
        extract_binary_from_zip(&zip_path, "whisper-cli", bin_dir).await?;
        return Ok(());
    }

    Err("On Linux, please install whisper.cpp (whisper-cli) via your package manager or build from source.".to_string())
}

pub async fn remove_whisper_cli(bin_dir: &Path) -> Result<(), String> {
    let exe_name = if cfg!(windows) { "whisper-cli.exe" } else { "whisper-cli" };
    let local = bin_dir.join(exe_name);
    if local.is_file() {
        std::fs::remove_file(&local).map_err(|e| e.to_string())?;
        return Ok(());
    }
    if cfg!(target_os = "macos") {
        let out = Command::new("brew")
            .args(["uninstall", "whisper-cpp"])
            .env("PATH", build_env_path(bin_dir))
            .output()
            .await
            .map_err(|e| format!("Failed to uninstall whisper-cpp: {e}"))?;
        if !out.status.success() {
            return Err(String::from_utf8_lossy(&out.stderr).trim().to_string());
        }
        return Ok(());
    }
    Ok(())
}

pub async fn download_whisper_model(data_dir: &Path, model_name: &str) -> Result<(), String> {
    if crate::qa_isolated() {
        return Err("Whisper model downloads are disabled in QA isolated mode".to_string());
    }
    if !matches!(
        model_name,
        "tiny" | "base" | "small" | "medium" | "large-v3-turbo-q5_0" | "large-v3-turbo"
    ) {
        return Err("Unsupported Whisper model".to_string());
    }
    let models_dir = whisper_models_dir(data_dir);
    std::fs::create_dir_all(&models_dir).map_err(|e| e.to_string())?;
    let dest = whisper_model_path(data_dir, model_name);
    let url = format!("https://huggingface.co/ggerganov/whisper.cpp/resolve/main/ggml-{model_name}.bin");
    download_to_file(&url, &dest).await
}

pub fn remove_whisper_model(data_dir: &Path, model_name: &str) -> Result<(), String> {
    let path = whisper_model_path(data_dir, model_name);
    if path.is_file() {
        std::fs::remove_file(path).map_err(|e| e.to_string())?;
    }
    Ok(())
}

#[cfg(test)]
mod cloud_scan_tests {
    use super::*;

    #[cfg(debug_assertions)]
    #[test]
    fn qa_binary_lookup_never_falls_back() {
        if let Some(root) = std::env::var_os("YTCS_QA_BINARY_TEST") {
            let root = PathBuf::from(root);
            let bin = root.join("bin");
            let fallback = root.join("fallback");
            let enabled = crate::qa_isolated();
            let result = find_binary("rclone", &bin);
            if enabled { assert_eq!(result, None); } else { assert!(result.is_some()); }
            assert!(fallback.join("rclone").is_file());
            std::fs::write(bin.join("rclone"), b"not the fixture").unwrap();
            assert_eq!(find_binary("rclone", &bin), if enabled { None } else { Some(bin.join("rclone")) });
            std::fs::write(bin.join("rclone"), include_bytes!("test_fixtures/fake_rclone.sh")).unwrap();
            assert_eq!(find_binary("rclone", &bin), Some(bin.join("rclone")));
            #[cfg(unix)] if enabled {
                std::fs::remove_file(bin.join("rclone")).unwrap();
                std::os::unix::fs::symlink(fallback.join("rclone"), bin.join("rclone")).unwrap();
                assert_eq!(find_binary("rclone", &bin), None);
            }
            return;
        }
        let root = std::env::temp_dir().join(format!("qa-binary-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(root.join("bin")).unwrap();
        std::fs::create_dir_all(root.join("fallback")).unwrap();
        std::fs::write(root.join("fallback/rclone"), b"fake fallback").unwrap();
        for enabled in [true, false] {
            let mut child = std::process::Command::new(std::env::current_exe().unwrap());
            child.args(["--exact", "tools::cloud_scan_tests::qa_binary_lookup_never_falls_back"])
                .env("YTCS_QA_BINARY_TEST", &root).env("PATH", root.join("fallback"));
            if enabled { child.env("YTCS_QA_ISOLATED", "1"); } else { child.env_remove("YTCS_QA_ISOLATED"); }
            assert!(child.status().unwrap().success());
            std::fs::remove_file(root.join("bin/rclone")).unwrap();
        }
        std::fs::remove_dir_all(root).unwrap();
    }

    #[cfg(debug_assertions)]
    #[tokio::test]
    async fn qa_isolation_blocks_installs_and_preserves_rclone_config() {
        if std::env::var_os("YTCS_QA_TEST_CHILD").is_none() {
            let status = std::process::Command::new(std::env::current_exe().unwrap())
                .args(["--exact", "tools::cloud_scan_tests::qa_isolation_blocks_installs_and_preserves_rclone_config"])
                .env("YTCS_QA_TEST_CHILD", "1")
                .env("YTCS_QA_ISOLATED", "1")
                .status()
                .unwrap();
            assert!(status.success());
            return;
        }

        let temp = std::env::temp_dir().join(format!("ytcs-qa-tools-{}", std::process::id()));
        std::fs::create_dir(&temp).unwrap();
        let real_config = temp.join("real.conf");
        std::fs::write(&real_config, "private test config").unwrap();
        std::env::set_var("RCLONE_CONFIG", &real_config);
        let data = temp.join("data");
        std::fs::create_dir(&data).unwrap();
        ensure_rclone_config(&data);
        let isolated_config = data.join("rclone.conf");
        assert_eq!(std::fs::read(&isolated_config).unwrap(), b"");
        assert_eq!(std::fs::read(&real_config).unwrap(), b"private test config");
        assert_eq!(std::env::var_os("RCLONE_CONFIG").unwrap(), isolated_config.as_os_str());
        std::fs::write(&isolated_config, "qa remote").unwrap();
        ensure_rclone_config(&data);
        assert_eq!(std::fs::read(&isolated_config).unwrap(), b"qa remote");

        let bin = temp.join("bin");
        assert!(install_missing_tools(&bin).await.unwrap_err().contains("QA isolated"));
        assert!(install_whisper_cli(&bin).await.unwrap_err().contains("QA isolated"));
        assert!(download_whisper_model(&data, "tiny").await.unwrap_err().contains("QA isolated"));
        assert!(!bin.exists());
        assert!(!whisper_models_dir(&data).exists());
        std::fs::remove_dir_all(temp).unwrap();
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn ytdlp_command_preserves_symlink_path() {
        use std::os::unix::fs::{symlink, PermissionsExt};
        let root = std::env::temp_dir().join(format!("ytdlp-symlink-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&root).unwrap();
        let target = root.join("target");
        let link = root.join("yt-dlp");
        std::fs::write(&target, "#!/bin/sh\nprintf '%s' \"$0\"\n").unwrap();
        std::fs::set_permissions(&target, std::fs::Permissions::from_mode(0o755)).unwrap();
        symlink(&target, &link).unwrap();
        let output = ytdlp_command(&link, &root, &root.join("work")).unwrap().output().await.unwrap();
        assert!(output.status.success());
        assert_eq!(std::path::Path::new(std::str::from_utf8(&output.stdout).unwrap()), link);
        std::fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn explains_real_ytdlp_errors() {
        let bot = "WARNING: [youtube] No supported JavaScript runtime could be found. Only deno is enabled by default\nERROR: [youtube] 3MWR5ezdpdw: Sign in to confirm you’re not a bot. Use --cookies-from-browser";
        let out = explain_ytdlp(bot, false);
        assert!(out.starts_with("YouTube đòi đăng nhập") && out.contains("ERROR: [youtube] 3MWR5ezdpdw") && !out.contains('\n'));

        let cookies = "ERROR: could not find chrome cookies database in \"/Users/SPT/Library/Application Support/Google/Chrome\"";
        let out = explain_ytdlp(cookies, true);
        assert!(out.starts_with("Không đọc được cookies") && out.ends_with(&format!("({cookies})")));
        assert_eq!(out.contains("Full Disk Access"), cfg!(target_os = "macos"));
        // Track errors are capped at 240 chars, including media_source's prefix: the hint must fit.
        assert!(out.split(" (ERROR").next().unwrap().chars().count() <= 210);

        let js = "WARNING: [youtube] x: n challenge solving failed: Some formats may be missing. Ensure you have a supported JavaScript runtime\nWARNING: Only images are available for download\nERROR: [youtube] x: Requested format is not available";
        assert!(explain_ytdlp(js, false).starts_with("Thiếu Deno"));
        assert!(explain_ytdlp(js, true).starts_with("Không giải được mã video YouTube. Bấm \"Cập nhật công cụ\""));
        assert!(explain_ytdlp(js, true).split(" (ERROR").next().unwrap().chars().count() <= 210);

        for other in ["ERROR: Requested format is not available", "WARNING: No supported JavaScript runtime\nERROR: Video unavailable", "boom"] {
            assert_eq!(explain_ytdlp(other, false), other);
        }
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn update_swaps_only_working_binaries() {
        let bin = std::env::temp_dir().join(format!("tool-update-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&bin).unwrap();
        let read = |n: &str| std::fs::read_to_string(bin.join(n)).unwrap();
        for name in ["yt-dlp", "deno", "rclone"] {
            std::fs::write(bin.join(name), "old").unwrap();
        }
        // yt-dlp: network error. deno: broken build. rclone: good build.
        let results = update_tools_with(&bin, |url, dest| async move {
            if url.contains("yt-dlp/releases") {
                std::fs::write(&dest, "partial").unwrap();
                return Err("offline".to_string());
            }
            let body = if url.contains("rclone") { "#!/bin/sh\necho rclone v9.9\n" } else { "#!/bin/sh\nexit 1\n" };
            std::fs::write(&dest, body).map_err(|e| e.to_string())
        })
        .await;
        let got: Vec<_> = results.iter().map(|r| (r.name, r.state)).collect();
        assert_eq!(got, [("yt-dlp", "failed"), ("deno", "failed"), ("ffmpeg", "skipped"), ("rclone", "updated")]);
        assert_eq!(results[3].detail, "v9.9");
        assert_eq!((read("yt-dlp"), read("deno")), ("old".into(), "old".into()));
        assert!(read("rclone").contains("v9.9"));
        // No temp files left; ffmpeg outside bin_dir never written.
        assert_eq!(std::fs::read_dir(&bin).unwrap().count(), 3);

        // rclone outside bin_dir is not fetched.
        std::fs::remove_file(bin.join("rclone")).unwrap();
        let results = update_tools_with(&bin, |url, _| async move {
            assert!(!url.contains("rclone") && !url.contains("ffmpeg"));
            Err("offline".to_string())
        })
        .await;
        assert_eq!(results[3].state, "skipped");
        assert!(!bin.join("rclone").exists());
        std::fs::remove_dir_all(bin).unwrap();
    }

    #[test]
    fn deno_url_matches_platform() {
        for (os, arch, target) in [
            ("macos", "aarch64", "aarch64-apple-darwin"),
            ("macos", "x86_64", "x86_64-apple-darwin"),
            ("windows", "x86_64", "x86_64-pc-windows-msvc"),
            ("linux", "x86_64", "x86_64-unknown-linux-gnu"),
            ("linux", "aarch64", "aarch64-unknown-linux-gnu"),
        ] {
            assert_eq!(deno_url(os, arch).unwrap(), format!("https://github.com/denoland/deno/releases/latest/download/deno-{target}.zip"));
        }
    }

    #[test]
    fn parses_modtime_and_title_from_lsjson_sample() {
        let sample = br#"[
            {"Path":"Rust Async Part 2 [dQw4w9WgXcQ].mp4","Name":"Rust Async Part 2 [dQw4w9WgXcQ].mp4","Size":123456,"IsDir":false,"ModTime":"2026-11-30T08:15:30.123456789Z"},
            {"Path":"sub/dir/other [xyz789ABC].mkv","Name":"other [xyz789ABC].mkv","Size":1,"IsDir":false,"ModTime":"2026-01-02T03:04:05Z"},
            {"Path":"no-id.mp4","Name":"no-id.mp4","Size":9,"IsDir":false,"ModTime":"2026-01-02T03:04:05Z"},
            {"Path":"folder","Name":"folder","Size":0,"IsDir":true,"ModTime":"2026-01-02T03:04:05Z"}
        ]"#;
        let map = parse_cloud_files(sample, "gdrive:Saved").unwrap();
        assert_eq!(map.len(), 2);

        let file = map.get("dQw4w9WgXcQ").unwrap();
        assert_eq!(file.remote_path, "gdrive:Saved/Rust Async Part 2 [dQw4w9WgXcQ].mp4");
        assert_eq!(file.size, 123456);
        assert_eq!(
            file.modified_at.as_deref(),
            Some("2026-11-30T08:15:30.123456789Z")
        );
        assert_eq!(file.title, "Rust Async Part 2");

        let nested = map.get("xyz789ABC").unwrap();
        assert_eq!(nested.remote_path, "gdrive:Saved/sub/dir/other [xyz789ABC].mkv");
        assert_eq!(nested.title, "other");
        assert_eq!(nested.modified_at.as_deref(), Some("2026-01-02T03:04:05Z"));
    }

    #[test]
    fn title_and_id_parse_handles_edge_names() {
        assert_eq!(extract_title_from_filename("Mr. Robot [abc-123_x].mp4"), "Mr. Robot");
        assert_eq!(extract_title_from_filename("bare [dQw4w9WgXcQ]"), "bare");
        assert_eq!(extract_title_from_filename("noext"), "noext");
        assert_eq!(extract_video_id_from_filename("Mr. Robot [abc-123_x].mp4").as_deref(), Some("abc-123_x"));
        assert_eq!(extract_video_id_from_filename("no-id.mp4"), None);
    }

    #[test]
    fn parses_subtitle_video_ids_from_backup_listing() {
        let sample = br#"[
            {"Path":"abc123XY_vi.json","Name":"abc123XY_vi.json","Size":64,"IsDir":false},
            {"Path":"abc123XY_en.json","Name":"abc123XY_en.json","Size":64,"IsDir":false},
            {"Path":"dQw4w9WgXcQ_vi.json","Name":"dQw4w9WgXcQ_vi.json","Size":64,"IsDir":false},
            {"Path":"my_vid_id_vi.json","Name":"my_vid_id_vi.json","Size":64,"IsDir":false},
            {"Path":"abc123XY_raw.json","Name":"abc123XY_raw.json","Size":64,"IsDir":false},
            {"Path":"notes.txt","Name":"notes.txt","Size":1,"IsDir":false},
            {"Path":"sub","Name":"sub","Size":0,"IsDir":true}
        ]"#;
        let ids = parse_subtitle_video_ids(sample).unwrap();
        let mut sorted: Vec<&str> = ids.iter().map(String::as_str).collect();
        sorted.sort();
        assert_eq!(sorted, vec!["abc123XY", "dQw4w9WgXcQ", "my_vid_id"]);
    }

    #[test]
    fn subtitle_scan_missing_folder_is_empty_other_errors_are_unknown() {
        let missing = subtitle_scan_result(false, b"", b"2026 ERROR : directory not found");
        assert!(missing.unwrap().is_empty());
        assert!(subtitle_scan_result(false, b"", b"Failed to create file system: timeout").is_err());
        assert!(subtitle_scan_result(true, b"not json", b"").is_err());
    }
}
