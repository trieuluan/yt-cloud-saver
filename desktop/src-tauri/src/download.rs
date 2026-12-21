//! B3: download a Drive file to the local machine via `rclone copyto`.
use crate::jobs::UploadProgress;
use serde::{Deserialize, Serialize};
use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::sync::Arc;
use tokio::sync::Notify;
use tokio::io::{AsyncBufReadExt, BufReader};
use tokio::process::Command;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ConflictPolicy {
    Overwrite,
    KeepBoth,
    Skip,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DownloadOutcome {
    pub path: String,
    pub skipped: bool,
}

/// `code`: disk_full | not_writable | not_found | network | invalid_path | cancelled | other (UI: not_writable/disk_full => "Chọn thư mục khác").
#[derive(Debug, Clone, Serialize)]
pub struct DownloadError {
    pub code: &'static str,
    pub message: String,
}

impl DownloadError {
    pub fn new(code: &'static str, message: impl Into<String>) -> Self {
        Self { code, message: message.into() }
    }
}

pub fn classify_error(stderr: &str) -> &'static str {
    let s = stderr.to_lowercase();
    if ["no space left", "not enough space", "disk quota", "disk full"].iter().any(|k| s.contains(k)) {
        "disk_full"
    } else if ["permission denied", "read-only file system", "operation not permitted", "access is denied"]
        .iter()
        .any(|k| s.contains(k))
    {
        "not_writable"
    } else if ["no such host", "connection refused", "connection reset", "i/o timeout", "network is unreachable", "dial tcp", "tls handshake"]
        .iter()
        .any(|k| s.contains(k))
    {
        "network"
    } else if s.contains("directory not found") || s.contains("object not found") || s.contains("file not found") {
        "not_found"
    } else {
        "other"
    }
}

/// File name of a `remote:dir/name` path, sanitized so it can never leave `dest_dir`.
/// `None` = unusable (empty, `.`, `..`).
pub fn local_file_name(remote_path: &str) -> Option<String> {
    let tail = match remote_path.rsplit_once('/') {
        Some((_, n)) => n,
        None => remote_path.split_once(':').map_or(remote_path, |(_, n)| n),
    };
    let bad = |c: char| c.is_control() || c == '\\' || (cfg!(windows) && ":*?\"<>|".contains(c));
    let name: String = tail.chars().map(|c| if bad(c) { '_' } else { c }).collect();
    let name = name.trim_end_matches([' ', '.']).to_string();
    (!name.is_empty()).then_some(name)
}

/// Remove rclone's `<name>.<rand>.partial` leftovers after a failed/aborted copy.
fn cleanup_partials(dir: &Path, name: &str) {
    let Ok(rd) = std::fs::read_dir(dir) else { return };
    for e in rd.flatten() {
        let f = e.file_name().to_string_lossy().to_string();
        if f.starts_with(name) && f.ends_with(".partial") {
            let _ = std::fs::remove_file(e.path());
        }
    }
}

/// rclone leftovers look like `<title> [<id>].<ext>.<rand>.partial`. Only those, only if older than `max_age`.
fn is_app_partial(name: &str) -> bool {
    let Some(rest) = name.strip_suffix(".partial") else { return false };
    let Some((base, rand)) = rest.rsplit_once('.') else { return false };
    (4..=16).contains(&rand.len())
        && rand.chars().all(|c| c.is_ascii_alphanumeric())
        && base.rfind("].").is_some()
}

/// Delete orphaned app `.partial` files older than `max_age` in `dir`. Returns count removed.
pub fn cleanup_orphan_partials(dir: &Path, max_age: std::time::Duration) -> usize {
    let Ok(rd) = std::fs::read_dir(dir) else { return 0 };
    let mut n = 0;
    for e in rd.flatten() {
        let Ok(md) = e.metadata() else { continue };
        let old = md.modified().ok().and_then(|m| m.elapsed().ok()).is_some_and(|a| a >= max_age);
        if md.is_file() && old && is_app_partial(&e.file_name().to_string_lossy()) && std::fs::remove_file(e.path()).is_ok() {
            n += 1;
        }
    }
    n
}

pub const ORPHAN_MAX_AGE: std::time::Duration = std::time::Duration::from_secs(24 * 3600);

static ACTIVE: std::sync::LazyLock<std::sync::Mutex<std::collections::HashMap<String, Arc<Notify>>>> =
    std::sync::LazyLock::new(Default::default);

/// Registers a running download; `None` if `video_id` is already downloading. Guard unregisters on drop.
pub fn register(video_id: &str) -> Option<(Arc<Notify>, ActiveGuard)> {
    let mut m = ACTIVE.lock().unwrap_or_else(|e| e.into_inner());
    if m.contains_key(video_id) {
        return None;
    }
    let n = Arc::new(Notify::new());
    m.insert(video_id.to_string(), n.clone());
    Some((n, ActiveGuard(video_id.to_string())))
}

pub struct ActiveGuard(String);
impl Drop for ActiveGuard {
    fn drop(&mut self) {
        ACTIVE.lock().unwrap_or_else(|e| e.into_inner()).remove(&self.0);
    }
}

/// Signal cancel; `false` if no such active download.
pub fn cancel(video_id: &str) -> bool {
    match ACTIVE.lock().unwrap_or_else(|e| e.into_inner()).get(video_id) {
        Some(n) => {
            n.notify_one();
            true
        }
        None => false,
    }
}

pub fn resolve_dest_dir(arg: Option<&str>, cfg_dir: &str) -> PathBuf {
    for c in [arg.unwrap_or(""), cfg_dir] {
        if !c.trim().is_empty() {
            return PathBuf::from(c.trim());
        }
    }
    let home = std::env::var_os("HOME").or_else(|| std::env::var_os("USERPROFILE")).unwrap_or_default();
    PathBuf::from(home).join("Downloads")
}

/// Exists without following symlinks (dangling symlinks count).
fn taken(p: &Path) -> bool {
    std::fs::symlink_metadata(p).is_ok()
}

/// `Ok(None)` = skip. keep_both picks `name (1).ext`, `name (2).ext`, ...
/// A symlink at the target is never written through: overwrite is refused.
pub fn resolve_target(dir: &Path, name: &str, policy: ConflictPolicy) -> Result<Option<PathBuf>, DownloadError> {
    let target = dir.join(name);
    if !taken(&target) {
        return Ok(Some(target));
    }
    match policy {
        ConflictPolicy::Skip => Ok(None),
        ConflictPolicy::Overwrite => {
            if std::fs::symlink_metadata(&target).is_ok_and(|m| m.file_type().is_symlink()) {
                Err(DownloadError::new("invalid_path", "target is a symlink; refusing to overwrite"))
            } else {
                Ok(Some(target))
            }
        }
        ConflictPolicy::KeepBoth => {
            let p = Path::new(name);
            let stem = p.file_stem().and_then(|s| s.to_str()).unwrap_or(name);
            let ext = p.extension().and_then(|s| s.to_str());
            Ok((1u32..)
                .map(|n| match ext {
                    Some(e) => dir.join(format!("{stem} ({n}).{e}")),
                    None => dir.join(format!("{stem} ({n})")),
                })
                .find(|c| !taken(c)))
        }
    }
}

fn ensure_writable(dir: &Path) -> Result<(), DownloadError> {
    let err = |e: std::io::Error| DownloadError::new(classify_error(&e.to_string()).max_code(), e.to_string());
    std::fs::create_dir_all(dir).map_err(err)?;
    let probe = dir.join(format!(".ytcs-write-test-{}", std::process::id()));
    std::fs::write(&probe, b"").map_err(err)?;
    let _ = std::fs::remove_file(probe);
    Ok(())
}

trait MaxCode {
    fn max_code(self) -> &'static str;
}
impl MaxCode for &'static str {
    /// io errors that don't match a known phrase (e.g. "Permission denied (os error 13)" does) default to not_writable.
    fn max_code(self) -> &'static str {
        if self == "other" { "not_writable" } else { self }
    }
}

pub async fn download_file(
    rclone: &Path,
    env_path: &str,
    remote_path: &str,
    size: u64,
    dir: &Path,
    policy: ConflictPolicy,
    cancel: &Notify,
    mut on_progress: impl FnMut(u8, Option<String>, Option<String>),
) -> Result<DownloadOutcome, DownloadError> {
    if !dir.is_absolute() {
        return Err(DownloadError::new("invalid_path", "dest_dir must be an absolute path"));
    }
    let name = local_file_name(remote_path)
        .ok_or_else(|| DownloadError::new("invalid_path", "unusable remote file name"))?;
    let name = name.as_str();
    ensure_writable(dir)?;
    cleanup_orphan_partials(dir, ORPHAN_MAX_AGE);
    let Some(target) = resolve_target(dir, name, policy)? else {
        return Ok(DownloadOutcome { path: dir.join(name).to_string_lossy().into(), skipped: true });
    };
    let mut cmd = Command::new(rclone);
    cmd.args(["copyto", remote_path])
        .arg(&target)
        .args(["--ignore-times", "--retries=1", "--stats=1s", "--stats-one-line", "--use-json-log", "-v"])
        .env("PATH", env_path)
        .stdout(Stdio::null())
        .stderr(Stdio::piped())
        .kill_on_drop(true);
    let mut child = cmd.spawn().map_err(|e| DownloadError::new("other", format!("Failed to start rclone: {e}")))?;
    let mut tail = String::new();
    if let Some(stderr) = child.stderr.take() {
        let mut lines = BufReader::new(stderr).lines();
        let mut progress = UploadProgress::new(size);
        let read = async {
            while let Ok(Some(line)) = lines.next_line().await {
                tail.push_str(&line);
                tail.push('\n');
                if tail.len() > 2000 {
                    tail = tail[tail.len() - 1500..].to_string();
                }
                if let Some((pct, size_text, speed)) = progress.observe(&line) {
                    on_progress(pct, size_text, speed);
                }
            }
        };
        tokio::select! {
            _ = read => {}
            _ = cancel.notified() => {
                let _ = child.kill().await;
                cleanup_partials(dir, name);
                return Err(DownloadError::new("cancelled", "download cancelled"));
            }
        }
    }
    let status = child.wait().await.map_err(|e| DownloadError::new("other", e.to_string()))?;
    if !status.success() {
        cleanup_partials(dir, name);
        let msg = if tail.trim().is_empty() { format!("rclone exited with {status}") } else { tail.trim().to_string() };
        return Err(DownloadError::new(classify_error(&msg), msg));
    }
    on_progress(100, None, None);
    Ok(DownloadOutcome { path: target.to_string_lossy().into(), skipped: false })
}

#[cfg(test)]
mod tests {
    use super::*;

    fn tmp() -> PathBuf {
        let d = std::env::temp_dir().join(format!("ytcs-dl-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&d).unwrap();
        d
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn qa_fake_rclone_copyto_writes_only_fixture_destination() {
        use std::os::unix::fs::PermissionsExt;
        let root = tmp();
        let binary = root.join("rclone");
        std::fs::write(&binary, include_bytes!("test_fixtures/fake_rclone.sh")).unwrap();
        std::fs::set_permissions(&binary, std::fs::Permissions::from_mode(0o700)).unwrap();
        let dir = root.join("downloads");
        let result = download_file(&binary, "/usr/bin:/bin", "fake:video.mp4", 0, &dir,
            ConflictPolicy::Overwrite, &Notify::new(), |_, _, _| {}).await.unwrap();
        assert_eq!(std::fs::read(&result.path).unwrap(), b"QA fake video\n");
        assert_eq!(std::path::Path::new(&result.path).parent(), Some(dir.as_path()));
        std::fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn conflict_policies() {
        let d = tmp();
        assert_eq!(resolve_target(&d, "a.mp4", ConflictPolicy::Skip).unwrap(), Some(d.join("a.mp4")));
        std::fs::write(d.join("a.mp4"), b"x").unwrap();
        assert_eq!(resolve_target(&d, "a.mp4", ConflictPolicy::Skip).unwrap(), None);
        assert_eq!(resolve_target(&d, "a.mp4", ConflictPolicy::Overwrite).unwrap(), Some(d.join("a.mp4")));
        assert_eq!(resolve_target(&d, "a.mp4", ConflictPolicy::KeepBoth).unwrap(), Some(d.join("a (1).mp4")));
        std::fs::write(d.join("a (1).mp4"), b"x").unwrap();
        assert_eq!(resolve_target(&d, "a.mp4", ConflictPolicy::KeepBoth).unwrap(), Some(d.join("a (2).mp4")));
    }

    #[test]
    fn classify() {
        assert_eq!(classify_error("write: no space left on device"), "disk_full");
        assert_eq!(classify_error("open /x: Permission denied"), "not_writable");
        assert_eq!(classify_error("error: object not found"), "not_found");
        assert_eq!(classify_error("boom"), "other");
    }

    #[test]
    fn file_name_safety() {
        assert_eq!(local_file_name("gdrive:A/B/v [x].mp4").as_deref(), Some("v [x].mp4"));
        assert_eq!(local_file_name("gdrive:v: a.mp4").as_deref(), Some(if cfg!(windows) { "v_ a.mp4" } else { "v: a.mp4" }));
        assert_eq!(local_file_name("gdrive:A/..").as_deref(), None);
        assert_eq!(local_file_name("gdrive:A/").as_deref(), None);
        assert_eq!(local_file_name("a\\..\\b.mp4").as_deref(), Some("a_.._b.mp4"));
        assert_eq!(local_file_name("g:视频 – 标题 [id].mp4").as_deref(), Some("视频 – 标题 [id].mp4"));
    }

    #[test]
    fn classify_network() {
        assert_eq!(classify_error("dial tcp: lookup x: no such host"), "network");
    }

    #[test]
    fn dest_dir_priority() {
        assert_eq!(resolve_dest_dir(Some("/a"), "/b"), PathBuf::from("/a"));
        assert_eq!(resolve_dest_dir(None, "/b"), PathBuf::from("/b"));
        assert!(resolve_dest_dir(None, " ").ends_with("Downloads"));
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn copy_with_fake_rclone() {
        use std::os::unix::fs::PermissionsExt;
        let d = tmp();
        let fake = d.join("rclone");
        // args: copyto <src> <dst> ...; fake copies src content as "data"
        std::fs::write(&fake, "#!/bin/sh\nprintf data > \"$3\"\n").unwrap();
        std::fs::set_permissions(&fake, std::fs::Permissions::from_mode(0o755)).unwrap();
        let out = d.join("out");
        let env = "/usr/bin:/bin".to_string();
        let nc = Notify::new();
        let run = |p| download_file(&fake, &env, "gdrive:Ch/v [abc].mp4", 4, &out, p, &nc, |_, _, _| {});
        let r = run(ConflictPolicy::Skip).await.unwrap();
        assert!(!r.skipped);
        assert_eq!(std::fs::read(out.join("v [abc].mp4")).unwrap(), b"data");
        assert!(run(ConflictPolicy::Skip).await.unwrap().skipped);
        let r = run(ConflictPolicy::KeepBoth).await.unwrap();
        assert!(r.path.ends_with("v [abc] (1).mp4"));
        // unicode name + relative dir rejected
        let r = download_file(&fake, &env, "g:视频 [a].mp4", 4, &out, ConflictPolicy::Skip, &nc, |_, _, _| {}).await.unwrap();
        assert!(std::path::Path::new(&r.path).exists());
        let e = download_file(&fake, &env, "g:x.mp4", 4, Path::new("rel"), ConflictPolicy::Skip, &nc, |_, _, _| {}).await.unwrap_err();
        assert_eq!(e.code, "invalid_path");
        // failing rclone → classified
        std::fs::write(&fake, "#!/bin/sh\necho 'no space left on device' >&2\nexit 1\n").unwrap();
        std::fs::write(out.join("v [abc].mp4.x1.partial"), b"junk").unwrap();
        let e = run(ConflictPolicy::Overwrite).await.unwrap_err();
        assert_eq!(e.code, "disk_full");
        assert!(!out.join("v [abc].mp4.x1.partial").exists());
        assert_eq!(std::fs::read(out.join("v [abc].mp4")).unwrap(), b"data"); // old file intact
    }

    #[test]
    fn orphan_partial_cleanup_only_old_app_files() {
        let d = tmp();
        let mk = |n: &str| std::fs::write(d.join(n), b"x").unwrap();
        mk("v [abc].mp4.k3j9x2.partial"); // app pattern
        mk("notes.partial"); // user file, no rand/id pattern
        mk("movie.mkv.partial"); // user file, no `].` id marker
        mk("keep.txt");
        // fresh: nothing removed
        assert_eq!(cleanup_orphan_partials(&d, std::time::Duration::from_secs(3600)), 0);
        // age 0 == "old": only the app pattern goes
        assert_eq!(cleanup_orphan_partials(&d, std::time::Duration::ZERO), 1);
        assert!(!d.join("v [abc].mp4.k3j9x2.partial").exists());
        assert!(d.join("notes.partial").exists() && d.join("movie.mkv.partial").exists() && d.join("keep.txt").exists());
    }

    #[cfg(unix)]
    #[test]
    fn overwrite_refuses_symlink() {
        let d = tmp();
        let victim = d.join("victim.txt");
        std::fs::write(&victim, b"keep").unwrap();
        std::os::unix::fs::symlink(&victim, d.join("a.mp4")).unwrap();
        assert_eq!(resolve_target(&d, "a.mp4", ConflictPolicy::Overwrite).unwrap_err().code, "invalid_path");
        assert_eq!(resolve_target(&d, "a.mp4", ConflictPolicy::Skip).unwrap(), None);
        assert_eq!(resolve_target(&d, "a.mp4", ConflictPolicy::KeepBoth).unwrap(), Some(d.join("a (1).mp4")));
        // dangling symlink also counts as taken
        std::os::unix::fs::symlink(d.join("nope"), d.join("b.mp4")).unwrap();
        assert_eq!(resolve_target(&d, "b.mp4", ConflictPolicy::Skip).unwrap(), None);
        assert_eq!(std::fs::read(&victim).unwrap(), b"keep");
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn cancel_kills_rclone_and_cleans_partial() {
        use std::os::unix::fs::PermissionsExt;
        let d = tmp();
        let fake = d.join("rclone");
        // writes a .partial then sleeps long, like a slow transfer
        std::fs::write(&fake, "#!/bin/sh\nprintf junk > \"$3.zz9q1.partial\"\necho started >&2\nexec sleep 30\n").unwrap();
        std::fs::set_permissions(&fake, std::fs::Permissions::from_mode(0o755)).unwrap();
        let out = d.join("out");
        std::fs::create_dir_all(&out).unwrap();
        std::fs::write(out.join("v [abc].mp4"), b"old").unwrap();
        let (n, guard) = register("cancel-test-vid").unwrap();
        assert!(register("cancel-test-vid").is_none()); // no double download
        let n2 = n.clone();
        let task = tokio::spawn(async move {
            let env = "/usr/bin:/bin".to_string();
            download_file(&fake, &env, "g:v [abc].mp4", 4, &out, ConflictPolicy::Overwrite, &n2, |_, _, _| {}).await
        });
        tokio::time::sleep(std::time::Duration::from_millis(500)).await;
        assert!(cancel("cancel-test-vid"));
        let started = std::time::Instant::now();
        let e = task.await.unwrap().unwrap_err();
        assert_eq!(e.code, "cancelled");
        assert!(started.elapsed() < std::time::Duration::from_secs(5)); // killed, did not wait 30s
        let out = d.join("out");
        assert_eq!(std::fs::read(out.join("v [abc].mp4")).unwrap(), b"old");
        let leftovers: Vec<_> = std::fs::read_dir(&out).unwrap().flatten().filter(|e| e.file_name().to_string_lossy().ends_with(".partial")).collect();
        assert!(leftovers.is_empty());
        drop(guard);
        assert!(!cancel("cancel-test-vid"));
    }
}
