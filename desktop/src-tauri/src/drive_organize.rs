use crate::jobs::JobManager;
use crate::rclone_stream::RcloneServeManager;
use crate::tools::{build_env_path, find_binary, verify_remote_ready};
use serde::{Deserialize, Serialize};
use std::collections::HashSet;
use std::path::Path;
use tokio::process::Command;

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DriveMoveRequest {
    pub video_id: String,
    pub target_folder: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DriveMovePreview {
    pub video_id: String,
    pub src_remote_path: String,
    pub dst_remote_path: String,
    pub conflict: bool,
    pub skip_reason: Option<String>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DriveReorgProgress {
    pub done: usize,
    pub total: usize,
    pub video_id: String,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DriveReorgReport {
    pub moved: usize,
    pub skipped: usize,
    pub failed: Vec<String>,
}

pub fn sanitize_folder_segment(folder: &str) -> Result<String, String> {
    let clean = folder
        .trim()
        .trim_matches('/')
        .replace('\\', "/");
    if clean.is_empty()
        || clean.contains("..")
        || clean.contains(':')
        || clean.split('/').any(|s| s.trim().is_empty() || s.starts_with("_ytcs_"))
    {
        return Err(format!("Invalid target folder name: {folder}"));
    }
    Ok(clean)
}

pub fn build_dst_remote_path(
    remote_root: &str,
    target_folder: &str,
    src_remote_path: &str,
) -> Result<String, String> {
    let folder = sanitize_folder_segment(target_folder)?;
    let file_name = src_remote_path
        .rsplit('/')
        .next()
        .map(str::trim)
        .filter(|s| !s.is_empty() && !s.contains(':'))
        .ok_or_else(|| format!("Invalid source path: {src_remote_path}"))?;
    let root = remote_root.trim().trim_end_matches('/');
    if root.ends_with(':') {
        Ok(format!("{root}{folder}/{file_name}"))
    } else {
        Ok(format!("{root}/{folder}/{file_name}"))
    }
}

pub async fn preview_drive_reorg(
    jobs: &JobManager,
    remote_root: &str,
    requests: Vec<DriveMoveRequest>,
) -> Result<Vec<DriveMovePreview>, String> {
    let saved = jobs.get_saved_ids().await;
    let existing_paths: HashSet<String> = saved
        .files
        .values()
        .map(|f| f.remote_path.clone())
        .collect();

    let mut previews = Vec::new();
    for req in requests {
        let Some(info) = saved.files.get(&req.video_id) else {
            previews.push(DriveMovePreview {
                video_id: req.video_id,
                src_remote_path: String::new(),
                dst_remote_path: String::new(),
                conflict: false,
                skip_reason: Some("Video not found on Drive".to_string()),
            });
            continue;
        };
        let dst = match build_dst_remote_path(remote_root, &req.target_folder, &info.remote_path) {
            Ok(d) => d,
            Err(err) => {
                previews.push(DriveMovePreview {
                    video_id: req.video_id,
                    src_remote_path: info.remote_path.clone(),
                    dst_remote_path: String::new(),
                    conflict: false,
                    skip_reason: Some(err),
                });
                continue;
            }
        };
        if dst == info.remote_path {
            previews.push(DriveMovePreview {
                video_id: req.video_id,
                src_remote_path: info.remote_path.clone(),
                dst_remote_path: dst,
                conflict: false,
                skip_reason: Some("Already in target folder".to_string()),
            });
            continue;
        }
        let conflict = existing_paths.contains(&dst);
        previews.push(DriveMovePreview {
            video_id: req.video_id,
            src_remote_path: info.remote_path.clone(),
            dst_remote_path: dst,
            conflict,
            skip_reason: if conflict {
                Some("Destination file already exists on Drive".to_string())
            } else {
                None
            },
        });
    }
    Ok(previews)
}

pub async fn execute_drive_reorg(
    bin_dir: &Path,
    remote_root: &str,
    jobs: &JobManager,
    rclone_serve: &RcloneServeManager,
    moves: Vec<DriveMovePreview>,
    mut on_progress: impl FnMut(DriveReorgProgress),
) -> Result<DriveReorgReport, String> {
    verify_remote_ready(bin_dir, remote_root).await?;
    let rclone = find_binary("rclone", bin_dir)
        .ok_or_else(|| "rclone is not installed".to_string())?;

    // Stop active serve cache before moving remote files so stream paths stay fresh.
    rclone_serve.stop().await;

    let actionable: Vec<DriveMovePreview> = moves
        .into_iter()
        .filter(|m| m.skip_reason.is_none() && !m.conflict && !m.src_remote_path.is_empty())
        .collect();
    let total = actionable.len();
    let mut moved = 0usize;
    let mut failed = Vec::new();

    for (idx, item) in actionable.into_iter().enumerate() {
        let out = Command::new(&rclone)
            .env("PATH", build_env_path(bin_dir))
            .args(["moveto", &item.src_remote_path, &item.dst_remote_path])
            .output()
            .await;

        match out {
            Ok(o) if o.status.success() => {
                jobs.update_saved_remote_path(&item.video_id, item.dst_remote_path.clone())
                    .await;
                moved += 1;
            }
            Ok(o) => {
                let err = String::from_utf8_lossy(&o.stderr).trim().to_string();
                failed.push(format!("{}: {}", item.video_id, err));
            }
            Err(e) => {
                failed.push(format!("{}: {}", item.video_id, e));
            }
        }
        on_progress(DriveReorgProgress {
            done: idx + 1,
            total,
            video_id: item.video_id,
        });
    }

    let skipped = total.saturating_sub(moved + failed.len());
    Ok(DriveReorgReport {
        moved,
        skipped,
        failed,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn builds_and_sanitizes_drive_paths() {
        let dst = build_dst_remote_path(
            "gdrive:YouTube Saved",
            "Series/Phàm Nhân Tu Tiên P3",
            "gdrive:YouTube Saved/Bilibili/Ep104 [abc123].mp4",
        )
        .unwrap();
        assert_eq!(
            dst,
            "gdrive:YouTube Saved/Series/Phàm Nhân Tu Tiên P3/Ep104 [abc123].mp4"
        );
        assert!(sanitize_folder_segment("../evil").is_err());
        assert!(sanitize_folder_segment("_ytcs_subtitles/foo").is_err());
    }
}
