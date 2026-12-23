use crate::ocr::suggestion::{OcrEvidence, OcrEvidenceImage, SuggestionKind};
use crate::translate::SubtitleCue;
use serde_json::{json, Value};
use std::collections::{BTreeMap, BTreeSet};
use std::fs;
use std::path::{Path, PathBuf};
use tokio::process::Command;

const EVIDENCE_DIR: &str = "ocr_evidence";
const MAX_EVIDENCE_FILES: usize = 400;
const MAX_EVIDENCE_BYTES: u64 = 40 * 1024 * 1024;
const MAX_IMAGE_BYTES: u64 = 1_500_000;
const FULL_FRAME_STEP_MS: u64 = 250;

pub(crate) fn valid_video_id(video_id: &str) -> bool {
    !video_id.is_empty()
        && video_id.len() <= 64
        && video_id
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || c == '_' || c == '-')
}

fn evidence_parent(data_dir: &Path) -> PathBuf {
    data_dir.join(EVIDENCE_DIR)
}

pub fn evidence_root(data_dir: &Path, video_id: &str) -> PathBuf {
    evidence_parent(data_dir).join(video_id)
}

fn evidence_file_exists(root: &Path, file: &str) -> bool {
    !file.is_empty()
        && file.len() <= 255
        && !file.contains('/')
        && !file.contains('\\')
        && !file.contains("..")
        && root.join(file).is_file()
}

pub fn sync_evidence_document(data_dir: &Path, video_id: &str, document: &mut Value) -> bool {
    if !valid_video_id(video_id) {
        return false;
    }
    let root = evidence_root(data_dir, video_id);
    let Some(cues) = document.get_mut("cues").and_then(Value::as_array_mut) else {
        return false;
    };
    let mut changed = false;
    for cue in cues {
        let Some(evidence) = cue
            .pointer_mut("/ocrReview/suggestion/evidence")
            .and_then(Value::as_object_mut)
        else {
            continue;
        };
        let Some(images) = evidence.get("images").and_then(Value::as_array).cloned() else {
            continue;
        };
        let referenced = evidence
            .get("referencedImages")
            .and_then(Value::as_u64)
            .unwrap_or(images.len() as u64)
            .max(images.len() as u64) as usize;
        let available: Vec<Value> = images
            .iter()
            .filter(|image| {
                image
                    .get("file")
                    .and_then(Value::as_str)
                    .is_some_and(|file| evidence_file_exists(&root, file))
            })
            .cloned()
            .collect();
        let available_count = available.len();
        let previous_images = evidence.get("images").cloned();
        let previous_referenced = evidence.get("referencedImages").cloned();
        let previous_available = evidence.get("availableImages").cloned();
        if previous_images.as_ref() != Some(&Value::Array(available.clone()))
            || previous_referenced != Some(json!(referenced))
            || previous_available != Some(json!(available_count))
        {
            changed = true;
        }
        evidence.insert("images".into(), Value::Array(available));
        evidence.insert("referencedImages".into(), json!(referenced));
        evidence.insert("availableImages".into(), json!(available_count));
    }
    if let Some(signs) = document.get_mut("signs").and_then(Value::as_array_mut) {
        for sign in signs {
            let Some(file) = sign.get("evidenceFile").and_then(Value::as_str) else {
                continue;
            };
            if !evidence_file_exists(&root, file) {
                if let Some(obj) = sign.as_object_mut() {
                    obj.remove("evidenceFile");
                    changed = true;
                }
            }
        }
    }
    changed
}

pub async fn extract_full_evidence_frames(
    ffmpeg: &Path,
    video_path: &Path,
    seg_start_sec: f64,
    seg_len_sec: f64,
    out_dir: &Path,
) -> Result<Vec<PathBuf>, String> {
    fs::create_dir_all(out_dir).map_err(|e| e.to_string())?;
    let pattern = out_dir.join("full_%05d.jpg");
    let start = format!("{seg_start_sec:.2}");
    let len = format!("{seg_len_sec:.2}");
    let video_arg = video_path.to_string_lossy().to_string();
    let pattern_arg = pattern.to_string_lossy().to_string();
    let status = Command::new(ffmpeg)
        .args([
            "-y",
            "-ss",
            &start,
            "-t",
            &len,
            "-i",
            &video_arg,
            "-an",
            "-vf",
            "fps=4,scale='min(640,iw)':-2",
            "-q:v",
            "6",
            &pattern_arg,
        ])
        .output()
        .await
        .map_err(|e| format!("ffmpeg full-frame extract failed: {e}"))?
        .status;
    if !status.success() {
        return Err("Failed to extract full-frame evidence with ffmpeg".to_string());
    }
    let mut files: Vec<PathBuf> = fs::read_dir(out_dir)
        .map_err(|e| e.to_string())?
        .flatten()
        .map(|entry| entry.path())
        .filter(|p| {
            p.file_name()
                .and_then(|n| n.to_str())
                .map(|n| n.starts_with("full_") && n.ends_with(".jpg"))
                .unwrap_or(false)
        })
        .collect();
    files.sort();
    Ok(files)
}

pub fn persist_segment_evidence(
    data_dir: &Path,
    video_id: &str,
    source: &str,
    _seg_dir: &Path,
    full_files: &[PathBuf],
    timed_boxes: &[(u64, Vec<crate::ocr::OcrTextBox>)],
    seg_offset_ms: u64,
    cues: &mut [SubtitleCue],
) -> Result<(), String> {
    if full_files.is_empty() || !valid_video_id(video_id) {
        return Ok(());
    }
    let root = evidence_root(data_dir, video_id);
    fs::create_dir_all(&root).map_err(|e| e.to_string())?;

    for cue in cues.iter_mut() {
        let Some(review) = cue.ocr_review.as_mut() else {
            continue;
        };
        if review.suggestion.kind == SuggestionKind::Keep {
            review.suggestion.evidence = None;
            continue;
        }
        let matching: Vec<u64> = timed_boxes
            .iter()
            .filter(|(time, _)| *time >= cue.start_ms && *time < cue.end_ms)
            .map(|(time, _)| *time)
            .collect();
        let mut selected: Vec<u64> = Vec::with_capacity(2);
        if let Some(first) = matching.first().copied() {
            selected.push(first);
        }
        if let Some(last) = matching.last().copied() {
            if selected.first() != Some(&last) {
                selected.push(last);
            }
        }
        let mut images = Vec::with_capacity(selected.len());
        for at_ms in selected {
            let Some(delta) = at_ms.checked_sub(seg_offset_ms) else {
                continue;
            };
            let index = (delta / FULL_FRAME_STEP_MS) as usize;
            let Some(source_file) = full_files.get(index) else {
                continue;
            };
            if !source_file.is_file() {
                continue;
            }
            let dest_name = format!("{seg_offset_ms}_{at_ms}_{index:05}.jpg");
            let dest = root.join(&dest_name);
            if fs::copy(source_file, &dest).is_ok() {
                images.push(OcrEvidenceImage {
                    file: dest_name,
                    at_ms,
                });
            }
        }
        if images.is_empty() {
            continue;
        }
        let referenced_images = images.len();
        review.suggestion.evidence = Some(OcrEvidence {
            video_id: video_id.to_string(),
            source: source.to_string(),
            start_ms: cue.start_ms,
            end_ms: cue.end_ms,
            images,
            referenced_images: Some(referenced_images),
            available_images: Some(referenced_images),
        });
    }

    Ok(())
}

pub fn persist_segment_sign_evidence(
    data_dir: &Path,
    video_id: &str,
    sign_files: &[PathBuf],
    step_ms: u64,
    seg_offset_ms: u64,
    signs: &mut [crate::ocr::SignCue],
) -> Result<(), String> {
    if sign_files.is_empty() || signs.is_empty() || !valid_video_id(video_id) || step_ms == 0 {
        return Ok(());
    }
    let root = evidence_root(data_dir, video_id);
    fs::create_dir_all(&root).map_err(|e| e.to_string())?;

    for sign in signs.iter_mut() {
        let mid_ms = sign.start_ms.saturating_add(sign.end_ms) / 2;
        let target_ms = mid_ms.max(seg_offset_ms);
        let idx = ((target_ms - seg_offset_ms) / step_ms) as usize;
        let source_file = sign_files
            .get(idx)
            .or_else(|| sign_files.get(idx.saturating_sub(1)))
            .or_else(|| sign_files.last());
        let Some(source_file) = source_file.filter(|p| p.is_file()) else {
            continue;
        };
        let dest_name = format!("sign_{seg_offset_ms}_{target_ms}_{idx:05}.jpg");
        let dest = root.join(&dest_name);
        if fs::copy(source_file, &dest).is_ok() {
            sign.evidence_file = Some(dest_name);
        }
    }
    Ok(())
}

fn enforce_budget(
    root: &Path,
    max_files: usize,
    max_bytes: u64,
    cues: &mut [SubtitleCue],
    signs: &mut [crate::ocr::SignCue],
) {
    let mut referenced = BTreeMap::new();
    for (cue_index, cue) in cues.iter_mut().enumerate() {
        let Some(review) = cue.ocr_review.as_mut() else {
            continue;
        };
        if review.suggestion.kind == SuggestionKind::Keep {
            review.suggestion.evidence = None;
            continue;
        }
        let Some(evidence) = review.suggestion.evidence.as_mut() else {
            continue;
        };
        let priority = if matches!(
            review.suggestion.kind,
            SuggestionKind::Trim | SuggestionKind::Uncertain
        ) {
            0
        } else {
            1
        };
        let referenced_count = evidence
            .referenced_images
            .unwrap_or(evidence.images.len())
            .max(evidence.images.len());
        evidence
            .images
            .retain(|image| evidence_file_exists(root, &image.file));
        evidence.referenced_images = Some(referenced_count);
        for (image_index, image) in evidence.images.iter().enumerate() {
            let candidate = (priority, cue_index, image_index);
            referenced
                .entry(image.file.clone())
                .and_modify(|current| {
                    if candidate < *current {
                        *current = candidate;
                    }
                })
                .or_insert(candidate);
        }
    }
    for (sign_idx, sign) in signs.iter().enumerate() {
        let Some(ref file) = sign.evidence_file else {
            continue;
        };
        if !evidence_file_exists(root, file) {
            continue;
        }
        let priority = if sign.review_status == crate::ocr::SignReviewStatus::Pending {
            0
        } else {
            1
        };
        let candidate = (priority, cues.len() + sign_idx, 0);
        referenced
            .entry(file.clone())
            .and_modify(|current| {
                if candidate < *current {
                    *current = candidate;
                }
            })
            .or_insert(candidate);
    }

    let Ok(entries) = fs::read_dir(root) else {
        return;
    };
    let files: Vec<(PathBuf, String, u64)> = entries
        .flatten()
        .filter(|entry| entry.file_type().map(|t| t.is_file()).unwrap_or(false))
        .filter_map(|entry| {
            let path = entry.path();
            let name = path.file_name()?.to_string_lossy().to_string();
            let size = fs::metadata(&path).ok()?.len();
            Some((path, name, size))
        })
        .collect();
    let mut referenced_files: Vec<(usize, usize, usize, String, u64, PathBuf)> = files
        .iter()
        .filter_map(|(path, name, size)| {
            referenced
                .get(name)
                .map(|(priority, cue_index, image_index)| {
                    (
                        *priority,
                        *cue_index,
                        *image_index,
                        name.clone(),
                        *size,
                        path.clone(),
                    )
                })
        })
        .collect();
    referenced_files.sort();
    let mut keep = BTreeSet::new();
    let mut count = 0;
    let mut total_bytes: u64 = 0;
    for (_, _, _, name, size, _) in referenced_files {
        if count >= max_files || total_bytes.saturating_add(size) > max_bytes {
            continue;
        }
        keep.insert(name);
        count += 1;
        total_bytes += size;
    }
    for (path, name, _) in files {
        if !keep.contains(&name) {
            let _ = fs::remove_file(path);
        }
    }
    for cue in cues.iter_mut() {
        let Some(evidence) = cue
            .ocr_review
            .as_mut()
            .and_then(|review| review.suggestion.evidence.as_mut())
        else {
            continue;
        };
        evidence.images.retain(|image| keep.contains(&image.file));
        evidence.available_images = Some(evidence.images.len());
    }
    for sign in signs.iter_mut() {
        if sign
            .evidence_file
            .as_ref()
            .is_some_and(|file| !keep.contains(file))
        {
            sign.evidence_file = None;
        }
    }
}

pub fn enforce_budget_for_cues(data_dir: &Path, video_id: &str, cues: &mut [SubtitleCue]) {
    enforce_budget_for_cues_and_signs(data_dir, video_id, cues, &mut []);
}

pub fn enforce_budget_for_cues_and_signs(
    data_dir: &Path,
    video_id: &str,
    cues: &mut [SubtitleCue],
    signs: &mut [crate::ocr::SignCue],
) {
    if !valid_video_id(video_id) {
        return;
    }
    let root = evidence_root(data_dir, video_id);
    enforce_budget(&root, MAX_EVIDENCE_FILES, MAX_EVIDENCE_BYTES, cues, signs);
}

pub fn delete_ocr_evidence(data_dir: &Path, video_id: &str) -> Result<(), String> {
    if !valid_video_id(video_id) {
        return Err("Invalid video id".to_string());
    }
    let parent = evidence_parent(data_dir);
    if !parent.exists() {
        return Ok(());
    }
    let real_parent = fs::canonicalize(&parent).map_err(|e| e.to_string())?;
    let root = evidence_root(data_dir, video_id);
    let real_root = match fs::canonicalize(&root) {
        Ok(path) => path,
        Err(_) if root.is_symlink() => {
            return Err("Evidence path must not be a symlink".to_string())
        }
        Err(_) => return Ok(()),
    };
    if !real_root.starts_with(&real_parent) {
        return Err("Evidence path escapes its root".to_string());
    }
    fs::remove_dir_all(&root).map_err(|e| e.to_string())
}

fn detect_mime(bytes: &[u8]) -> Option<&'static str> {
    if bytes.starts_with(&[0xFF, 0xD8, 0xFF]) {
        Some("image/jpeg")
    } else if bytes.starts_with(b"\x89PNG\r\n\x1a\n") {
        Some("image/png")
    } else {
        None
    }
}

fn base64_encode(bytes: &[u8]) -> String {
    const CHARS: &[u8; 64] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
    let mut out = String::with_capacity((bytes.len() + 2) / 3 * 4);
    for chunk in bytes.chunks(3) {
        let b0 = chunk[0] as u32;
        let b1 = *chunk.get(1).unwrap_or(&0) as u32;
        let b2 = *chunk.get(2).unwrap_or(&0) as u32;
        let n = (b0 << 16) | (b1 << 8) | b2;
        out.push(CHARS[((n >> 18) & 63) as usize] as char);
        out.push(CHARS[((n >> 12) & 63) as usize] as char);
        out.push(if chunk.len() > 1 {
            CHARS[((n >> 6) & 63) as usize] as char
        } else {
            '='
        });
        out.push(if chunk.len() > 2 {
            CHARS[(n & 63) as usize] as char
        } else {
            '='
        });
    }
    out
}

pub async fn recover_frame(ffmpeg: &Path, video_path: &Path, at_ms: u64) -> Result<String, String> {
    static FRAME_LIMIT: tokio::sync::Semaphore = tokio::sync::Semaphore::const_new(2);
    let _permit = FRAME_LIMIT.acquire().await.map_err(|error| error.to_string())?;
    let output = tokio::time::timeout(std::time::Duration::from_secs(20), Command::new(ffmpeg)
        .kill_on_drop(true)
        .args(["-v", "error", "-protocol_whitelist", "file,pipe", "-ss", &format!("{:.3}", at_ms as f64 / 1000.0), "-i"])
        .arg(video_path)
        .args(["-frames:v", "1", "-vf", "scale=640:640:force_original_aspect_ratio=decrease:force_divisible_by=2", "-q:v", "6", "-f", "image2pipe", "-vcodec", "mjpeg", "pipe:1"])
        .output()).await.map_err(|_| "Trích khung hình quá thời gian".to_string())?
        .map_err(|error| format!("Không chạy được ffmpeg: {error}"))?;
    if !output.status.success() || detect_mime(&output.stdout) != Some("image/jpeg") || output.stdout.len() as u64 > MAX_IMAGE_BYTES {
        return Err("Không thể trích khung hình từ video trên máy".into());
    }
    Ok(format!("data:image/jpeg;base64,{}", base64_encode(&output.stdout)))
}

pub fn read_image_as_data_uri(
    data_dir: &Path,
    video_id: &str,
    evidence_file: &str,
) -> Result<String, String> {
    if !valid_video_id(video_id) {
        return Err("Invalid video id".to_string());
    }
    if evidence_file.is_empty()
        || evidence_file.len() > 255
        || evidence_file.contains('/')
        || evidence_file.contains('\\')
        || evidence_file.contains("..")
    {
        return Err("Invalid evidence file".to_string());
    }
    let parent = evidence_parent(data_dir);
    let _real_parent = fs::canonicalize(&parent).map_err(|e| e.to_string())?;
    let root = evidence_root(data_dir, video_id);
    let real_root = fs::canonicalize(&root).map_err(|e| e.to_string())?;
    let path = root.join(evidence_file);
    let real_path = fs::canonicalize(&path).map_err(|e| e.to_string())?;
    if !real_path.starts_with(&real_root) {
        return Err("Evidence file escapes its root".to_string());
    }
    let meta = fs::metadata(&real_path).map_err(|e| e.to_string())?;
    if meta.len() > MAX_IMAGE_BYTES {
        return Err("Evidence image is too large".to_string());
    }
    let bytes = fs::read(&real_path).map_err(|e| e.to_string())?;
    let mime = detect_mime(&bytes).ok_or_else(|| "Unsupported evidence image type".to_string())?;
    Ok(format!("data:{mime};base64,{}", base64_encode(&bytes)))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn recover_frame_from_local_fixture() {
        let dir = temp_dir("recover-frame");
        let video = dir.join("video.mp4");
        let status = Command::new("ffmpeg").args(["-v", "error", "-f", "lavfi", "-i", "color=c=red:s=64x64:d=1", "-c:v", "mpeg4", "-y"]).arg(&video).status().await.unwrap();
        assert!(status.success());
        let frame = recover_frame(Path::new("ffmpeg"), &video, 500).await.unwrap();
        assert!(frame.starts_with("data:image/jpeg;base64,/9j/"));
        assert!(recover_frame(Path::new("ffmpeg"), &dir.join("missing.mp4"), 0).await.is_err());
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn recovered_frames_limit_concurrent_processes() {
        use std::os::unix::fs::PermissionsExt;
        let dir = temp_dir("recover-limit");
        let script = dir.join("ffmpeg-fixture.sh");
        let program = format!("#!/bin/sh\nmkdir '{0}/active-'$$\nls -d '{0}'/active-* | wc -l >> '{0}/peak'\nsleep 0.15\nrmdir '{0}/active-'$$\nprintf '\\377\\330\\377'\n", dir.display());
        fs::write(&script, program).unwrap();
        fs::set_permissions(&script, fs::Permissions::from_mode(0o755)).unwrap();
        let tasks = (0..6).map(|_| recover_frame(&script, Path::new("fixture"), 0));
        for result in futures_util::future::join_all(tasks).await { assert!(result.is_ok()); }
        let counts: Vec<usize> = fs::read_to_string(dir.join("peak")).unwrap().lines().map(|line| line.trim().parse().unwrap()).collect();
        assert_eq!(counts.len(), 6);
        assert!(counts.iter().all(|count| *count <= 2));
    }
    use crate::ocr::suggestion::{Suggestion, SuggestionKind};
    use crate::ocr::OcrTextBox;
    use crate::translate::OcrReview;
    use std::time::{SystemTime, UNIX_EPOCH};

    fn temp_dir(label: &str) -> PathBuf {
        let nonce = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        let path =
            std::env::temp_dir().join(format!("ytcs-{label}-{}-{nonce}", std::process::id()));
        fs::create_dir_all(&path).unwrap();
        path
    }

    fn fake_cue(start_ms: u64, end_ms: u64, original: &str) -> SubtitleCue {
        let suggestion = Suggestion {
            kind: SuggestionKind::Trim,
            keep: Some(original.to_string()),
            locked: false,
            stable_frames: 2,
            reason: "test".to_string(),
            evidence: None,
        };
        SubtitleCue {
            state: Default::default(), user_edited: false, id: String::new(), version: 0,
            start_ms,
            end_ms,
            original: original.to_string(),
            translated: String::new(),
            speaker: None,
            ocr_review: Some(OcrReview {
                suggestion,
                decision: None,
            }),
        }
    }

    fn write_jpeg(path: &Path) {
        fs::write(path, [0xFF, 0xD8, 0xFF, 0xE0, 1, 2, 3]).unwrap();
    }

    #[test]
    fn persist_evidence_attaches_provenance_and_preserves_original() {
        let data = temp_dir("evidence-persist");
        let seg = data.join("seg");
        fs::create_dir_all(&seg).unwrap();
        let full = vec![
            seg.join("full_00000.jpg"),
            seg.join("full_00001.jpg"),
            seg.join("full_00002.jpg"),
        ];
        for file in &full {
            write_jpeg(file);
        }
        let boxes: Vec<OcrTextBox> = Vec::new();
        let timed = vec![
            (0u64, boxes.clone()),
            (250, boxes.clone()),
            (500, boxes.clone()),
        ];
        let mut cues = vec![
            fake_cue(0, 600, "完整字幕内容"),
            fake_cue(0, 600, "无需审查"),
        ];
        cues[1].ocr_review.as_mut().unwrap().suggestion.kind = SuggestionKind::Keep;
        persist_segment_evidence(
            &data,
            "video_id_1",
            "hardsub-ocr",
            &seg,
            &full,
            &timed,
            0,
            &mut cues,
        )
        .unwrap();
        assert_eq!(cues[0].original, "完整字幕内容");
        let evidence = cues[0]
            .ocr_review
            .as_ref()
            .unwrap()
            .suggestion
            .evidence
            .as_ref()
            .unwrap();
        assert_eq!(evidence.video_id, "video_id_1");
        assert_eq!(evidence.source, "hardsub-ocr");
        assert_eq!(evidence.start_ms, 0);
        assert_eq!(evidence.end_ms, 600);
        assert_eq!(evidence.images.len(), 2);
        assert_eq!(evidence.images[0].at_ms, 0);
        assert_eq!(evidence.images[1].at_ms, 500);
        assert!(cues[1]
            .ocr_review
            .as_ref()
            .unwrap()
            .suggestion
            .evidence
            .is_none());
        let root = evidence_root(&data, "video_id_1");
        assert_eq!(fs::read_dir(&root).unwrap().count(), 2);
    }

    #[test]
    fn evidence_budget_prunes_refs_for_zero_one_and_two_files() {
        for available in 0..=2usize {
            let data = temp_dir("evidence-budget");
            let root = evidence_root(&data, "video_id_1");
            fs::create_dir_all(&root).unwrap();
            let names = ["first.jpg", "second.jpg"];
            for name in names {
                write_jpeg(&root.join(name));
            }
            for name in &names[available..] {
                fs::remove_file(root.join(name)).unwrap();
            }
            let mut cues = vec![fake_cue(0, 600, "完整字幕内容")];
            cues[0].ocr_review.as_mut().unwrap().suggestion.evidence = Some(OcrEvidence {
                video_id: "video_id_1".to_string(),
                source: "hardsub-ocr".to_string(),
                start_ms: 0,
                end_ms: 600,
                images: names
                    .iter()
                    .map(|name| OcrEvidenceImage {
                        file: (*name).to_string(),
                        at_ms: 0,
                    })
                    .collect(),
                referenced_images: Some(2),
                available_images: Some(2),
            });
            enforce_budget(&root, MAX_EVIDENCE_FILES, MAX_EVIDENCE_BYTES, &mut cues, &mut []);
            let evidence = cues[0]
                .ocr_review
                .as_ref()
                .unwrap()
                .suggestion
                .evidence
                .as_ref()
                .unwrap();
            assert_eq!(evidence.images.len(), available);
            assert_eq!(evidence.referenced_images, Some(2));
            assert_eq!(evidence.available_images, Some(available));
            assert!(evidence
                .images
                .iter()
                .all(|image| root.join(&image.file).is_file()));
            fs::remove_dir_all(data).unwrap();
        }
    }

    #[test]
    fn evidence_budget_prioritizes_review_cues_over_keep() {
        let data = temp_dir("evidence-budget-priority");
        let root = evidence_root(&data, "video_id_1");
        fs::create_dir_all(&root).unwrap();
        let names = ["keep.jpg", "uncertain.jpg", "trim.jpg"];
        for name in names {
            write_jpeg(&root.join(name));
        }
        let mut cues: Vec<_> = names
            .iter()
            .enumerate()
            .map(|(index, _)| fake_cue(index as u64 * 600, index as u64 * 600 + 600, "字幕"))
            .collect();
        cues[0].ocr_review.as_mut().unwrap().suggestion.kind = SuggestionKind::Keep;
        cues[1].ocr_review.as_mut().unwrap().suggestion.kind = SuggestionKind::Uncertain;
        cues[2].ocr_review.as_mut().unwrap().suggestion.kind = SuggestionKind::Trim;
        for (cue, name) in cues.iter_mut().zip(names) {
            cue.ocr_review.as_mut().unwrap().suggestion.evidence = Some(OcrEvidence {
                video_id: "video_id_1".to_string(),
                source: "hardsub-ocr".to_string(),
                start_ms: cue.start_ms,
                end_ms: cue.end_ms,
                images: vec![OcrEvidenceImage {
                    file: name.to_string(),
                    at_ms: cue.start_ms,
                }],
                referenced_images: Some(1),
                available_images: Some(1),
            });
        }

        enforce_budget(&root, 2, MAX_EVIDENCE_BYTES, &mut cues, &mut []);

        assert!(cues[0]
            .ocr_review
            .as_ref()
            .unwrap()
            .suggestion
            .evidence
            .is_none());
        assert_eq!(
            cues[1]
                .ocr_review
                .as_ref()
                .unwrap()
                .suggestion
                .evidence
                .as_ref()
                .unwrap()
                .images[0]
                .file,
            "uncertain.jpg"
        );
        assert_eq!(
            cues[2]
                .ocr_review
                .as_ref()
                .unwrap()
                .suggestion
                .evidence
                .as_ref()
                .unwrap()
                .images[0]
                .file,
            "trim.jpg"
        );
        assert!(!root.join("keep.jpg").exists());
        fs::remove_dir_all(data).unwrap();
    }

    #[test]
    fn evidence_document_sync_reports_available_and_referenced_counts() {
        let data = temp_dir("evidence-document");
        let root = evidence_root(&data, "video_id_1");
        fs::create_dir_all(&root).unwrap();
        write_jpeg(&root.join("first.jpg"));
        let mut document = serde_json::json!({
            "cues": [{
                "ocrReview": {
                    "suggestion": {
                        "evidence": {
                            "images": [
                                {"file": "first.jpg", "atMs": 0},
                                {"file": "missing.jpg", "atMs": 250}
                            ]
                        }
                    }
                }
            }]
        });
        assert!(sync_evidence_document(&data, "video_id_1", &mut document));
        let evidence = &document["cues"][0]["ocrReview"]["suggestion"]["evidence"];
        assert_eq!(evidence["images"].as_array().unwrap().len(), 1);
        assert_eq!(evidence["availableImages"], 1);
        assert_eq!(evidence["referencedImages"], 2);
        fs::remove_dir_all(data).unwrap();
    }

    #[test]
    fn evidence_cleanup_rejects_path_traversal() {
        let data = temp_dir("evidence-traversal");
        let outside = data.join("outside.txt");
        fs::write(&outside, "sentinel").unwrap();
        assert!(delete_ocr_evidence(&data, "../outside").is_err());
        assert!(read_image_as_data_uri(&data, "../outside", "x.jpg").is_err());
        assert!(outside.is_file());
    }

    #[test]
    fn evidence_image_validation_rejects_bad_mime_and_large_files() {
        let data = temp_dir("evidence-mime");
        let root = evidence_root(&data, "video_id_1");
        fs::create_dir_all(&root).unwrap();
        let file = root.join("bad.jpg");
        fs::write(&file, "not-an-image").unwrap();
        assert!(read_image_as_data_uri(&data, "video_id_1", "bad.jpg").is_err());
        let large = root.join("large.jpg");
        fs::write(&large, vec![0xFF; MAX_IMAGE_BYTES as usize + 1]).unwrap();
        assert!(read_image_as_data_uri(&data, "video_id_1", "large.jpg").is_err());
    }

    #[tokio::test]
    async fn full_frame_extraction_from_small_video_yields_timestamped_jpegs() {
        let Ok(probe) = Command::new("ffmpeg").arg("-version").output().await else {
            return;
        };
        if !probe.status.success() {
            return;
        }
        let data = temp_dir("evidence-ffmpeg");
        let src = data.join("tiny.mkv");
        let status = Command::new("ffmpeg")
            .args([
                "-y",
                "-f",
                "lavfi",
                "-i",
                "testsrc2=size=160x120:rate=4",
                "-t",
                "1",
                "-c:v",
                "mjpeg",
                "-q:v",
                "5",
            ])
            .arg(&src)
            .output()
            .await
            .unwrap()
            .status;
        if !status.success() {
            return;
        }
        let out = data.join("frames");
        let files = extract_full_evidence_frames(Path::new("ffmpeg"), &src, 0.0, 1.0, &out)
            .await
            .unwrap();
        assert!(!files.is_empty());
        for file in &files {
            assert!(file
                .file_name()
                .unwrap()
                .to_string_lossy()
                .starts_with("full_"));
            assert!(fs::metadata(file).unwrap().len() > 0);
        }
    }
}
