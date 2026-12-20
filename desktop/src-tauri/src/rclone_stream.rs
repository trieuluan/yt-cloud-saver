use crate::tools::{build_env_path, find_binary};
use std::path::Path;
use std::process::Stdio;
use std::sync::Arc;
use std::time::{Duration, Instant};
use tokio::io::AsyncReadExt;
use tokio::net::{TcpListener, TcpStream};
use tokio::process::{Child, Command};
use tokio::sync::Mutex;

const IDLE_TIMEOUT_SECS: u64 = 15 * 60;

fn build_serve_args(remote_root: &str, addr: &str, cache_dir: &Path) -> Vec<std::ffi::OsString> {
    [
        "serve",
        "http",
        remote_root,
        "--addr",
        addr,
        "--vfs-cache-mode",
        "full",
        "--vfs-read-ahead",
        "32M",
        "--vfs-read-chunk-size",
        "8M",
        "--vfs-cache-max-size",
        "1G",
        "--vfs-cache-max-age",
        "2h",
        "--dir-cache-time",
        "5m",
        "--no-checksum",
        "--no-modtime",
        "--read-only",
        "--cache-dir",
    ]
    .into_iter()
    .map(std::ffi::OsString::from)
    .chain(std::iter::once(cache_dir.as_os_str().to_owned()))
    .collect()
}

struct ServeInner {
    child: Option<Child>,
    port: u16,
    remote_root: String,
    last_used: Instant,
    watcher_started: bool,
}

pub struct RcloneServeManager {
    inner: Arc<Mutex<ServeInner>>,
    http: reqwest::Client,
}

impl RcloneServeManager {
    pub fn new() -> Self {
        Self {
            inner: Arc::new(Mutex::new(ServeInner {
                child: None,
                port: 0,
                remote_root: String::new(),
                last_used: Instant::now(),
                watcher_started: false,
            })),
            http: reqwest::Client::new(),
        }
    }

    pub fn client(&self) -> &reqwest::Client {
        &self.http
    }

    pub async fn ensure_running(&self, bin_dir: &Path, remote_root: &str) -> Result<u16, String> {
        let mut guard = self.inner.lock().await;
        let same_root = guard.remote_root == remote_root;
        if let Some(child) = guard.child.as_mut() {
            if same_root && matches!(child.try_wait(), Ok(None)) {
                guard.last_used = Instant::now();
                return Ok(guard.port);
            }
            let _ = child.kill().await;
            guard.child = None;
        }

        let rclone =
            find_binary("rclone", bin_dir).ok_or_else(|| "rclone is not installed".to_string())?;

        let listener = TcpListener::bind("127.0.0.1:0")
            .await
            .map_err(|e| format!("Failed to allocate port for rclone serve: {e}"))?;
        let port = listener.local_addr().map_err(|e| e.to_string())?.port();
        drop(listener);

        let addr = format!("127.0.0.1:{port}");
        let cache_dir = std::env::temp_dir().join("yt-cloud-saver-rclone-cache");
        let mut child = Command::new(rclone)
            .args(build_serve_args(remote_root, &addr, &cache_dir))
            .env("PATH", build_env_path(bin_dir))
            .stdout(Stdio::null())
            .stderr(Stdio::piped())
            .spawn()
            .map_err(|e| format!("Failed to start rclone serve http: {e}"))?;

        let mut stderr = child.stderr.take().expect("stderr is piped");
        let stderr_task = tokio::spawn(async move {
            let mut output = Vec::new();
            let _ = (&mut stderr).take(64 * 1024).read_to_end(&mut output).await;
            let _ = tokio::io::copy(&mut stderr, &mut tokio::io::sink()).await;
            output
        });

        let mut ready = false;
        for _ in 0..45 {
            if matches!(child.try_wait(), Ok(Some(_))) {
                break;
            }
            if TcpStream::connect(&addr).await.is_ok() {
                ready = true;
                break;
            }
            tokio::time::sleep(Duration::from_millis(80)).await;
        }
        if !ready {
            let _ = child.kill().await;
            let stderr = tokio::time::timeout(Duration::from_secs(1), stderr_task).await;
            let detail = match stderr {
                Ok(Ok(output)) => String::from_utf8_lossy(&output).trim().to_string(),
                _ => String::new(),
            };
            return Err(if detail.is_empty() {
                "rclone serve http did not become ready in time".to_string()
            } else {
                format!("rclone serve http failed to start: {detail}")
            });
        }

        guard.child = Some(child);
        guard.port = port;
        guard.remote_root = remote_root.to_string();
        guard.last_used = Instant::now();

        if !guard.watcher_started {
            guard.watcher_started = true;
            let inner_ref = Arc::clone(&self.inner);
            tokio::spawn(async move {
                loop {
                    tokio::time::sleep(Duration::from_secs(60)).await;
                    let mut st = inner_ref.lock().await;
                    if st.child.is_some()
                        && st.last_used.elapsed() > Duration::from_secs(IDLE_TIMEOUT_SECS)
                    {
                        if let Some(mut c) = st.child.take() {
                            let _ = c.kill().await;
                        }
                        st.port = 0;
                        st.remote_root.clear();
                    }
                }
            });
        }

        Ok(port)
    }

    pub async fn stop(&self) {
        let mut guard = self.inner.lock().await;
        if let Some(mut child) = guard.child.take() {
            let _ = child.kill().await;
        }
        guard.port = 0;
        guard.remote_root.clear();
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn serve_args_enable_full_cache() {
        let args = build_serve_args(":memory:", "127.0.0.1:1234", Path::new("cache"));
        assert!(args
            .windows(2)
            .any(|pair| pair == ["--vfs-cache-mode", "full"]));
        assert!(!args.iter().any(|arg| arg == "reads"));
    }

    #[tokio::test]
    async fn starts_real_rclone_when_available() {
        let bin_dir = Path::new(env!("CARGO_MANIFEST_DIR")).join("bin");
        if find_binary("rclone", &bin_dir).is_none() {
            return;
        }
        let manager = RcloneServeManager::new();
        let port = manager.ensure_running(&bin_dir, ":memory:").await.unwrap();
        assert!(TcpStream::connect(("127.0.0.1", port)).await.is_ok());
        manager.stop().await;
    }

    #[tokio::test]
    async fn startup_error_includes_stderr() {
        let bin_dir = Path::new(env!("CARGO_MANIFEST_DIR")).join("bin");
        if find_binary("rclone", &bin_dir).is_none() {
            return;
        }
        let manager = RcloneServeManager::new();
        let error = manager
            .ensure_running(&bin_dir, ":not-a-real-backend:")
            .await
            .unwrap_err();
        assert!(error.contains("not-a-real-backend"), "{error}");
    }
}
