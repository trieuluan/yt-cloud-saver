use crate::config::{load_config, AppConfig};
use crate::tools::{build_env_path, find_binary, whisper_model_path, ytdlp_command};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::collections::{BTreeMap, HashMap};
use std::fs;
use std::path::{Path, PathBuf};
use std::time::SystemTime;
use tokio::process::Command;

pub const ALREADY_TARGET_LANG_PREFIX: &str = "ALREADY_TARGET_LANG:";

static PLAYHEADS: std::sync::LazyLock<std::sync::Mutex<HashMap<String, u64>>> =
    std::sync::LazyLock::new(|| std::sync::Mutex::new(HashMap::new()));

pub(crate) fn set_playhead(video_id: &str, ms: u64) {
    PLAYHEADS.lock().unwrap_or_else(|e| e.into_inner()).insert(video_id.to_owned(), ms);
    let prefix = format!("{video_id}::");
    for (key, batch) in ACTIVE_TRANSLATE_BATCHES.lock().unwrap_or_else(|e| e.into_inner()).iter_mut() {
        if key.starts_with(&prefix) {
            if batch.playhead_at_start.is_some_and(|start| seek_requires_replan(start, Some(ms))) {
                batch.invalidated = true;
                batch.provisional.clear();
                batch.provisional_version += 1;
            } else if batch.playhead_at_start.is_none() {
                batch.playhead_at_start = Some(ms);
            }
        }
    }
}
pub(crate) fn get_playhead(video_id: &str) -> Option<u64> {
    PLAYHEADS.lock().unwrap_or_else(|e| e.into_inner()).get(video_id).copied()
}
pub(crate) fn clear_playhead(video_id: &str) {
    PLAYHEADS.lock().unwrap_or_else(|e| e.into_inner()).remove(video_id);
}

#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum CueState { #[default] Pending, Tentative, Final, Failed, Passthrough, Stale }

fn playhead_cue_index(cues: &[SubtitleCue], position_sec: f64) -> usize {
    let ms = (position_sec.max(0.0) * 1000.0) as u64;
    cues.iter().position(|cue| cue.end_ms >= ms).unwrap_or_else(|| cues.len().saturating_sub(1))
}

// ponytail: caller must map user-edited cues to Final until the scheduler accepts SubtitleCue.
fn plan_batches(cues: &[CueState], playhead_idx: usize, batch_size: usize, window: usize) -> Vec<std::ops::Range<usize>> {
    if cues.is_empty() || batch_size == 0 { return Vec::new(); }
    let playhead = playhead_idx.min(cues.len() - 1);
    let lo = playhead.saturating_sub(window);
    let hi = playhead.saturating_add(window).saturating_add(1).min(cues.len());
    let eligible = |i: usize| !matches!(cues[i], CueState::Final | CueState::Passthrough);
    let mut ranges = Vec::new();
    for segment in [lo..hi, 0..lo, hi..cues.len()] {
        let mut i = segment.start;
        while i < segment.end {
            if !eligible(i) { i += 1; continue; }
            let start = i;
            while i < segment.end && i - start < batch_size && eligible(i) { i += 1; }
            ranges.push(start..i);
        }
    }
    ranges.sort_by_key(|r| {
        let priority = if r.start < hi && r.end > lo { 0 } else { 1 };
        let distance = if playhead < r.start { r.start - playhead } else { playhead.saturating_sub(r.end - 1) };
        (priority, distance, r.start)
    });
    ranges
}

fn ordered_batch_ranges(len: usize, playhead_idx: usize) -> Vec<std::ops::Range<usize>> {
    if playhead_idx == 0 {
        return (0..len).step_by(TRANSLATE_BATCH_SIZE).map(|start| start..start.saturating_add(TRANSLATE_BATCH_SIZE).min(len)).collect();
    }
    plan_batches(&vec![CueState::Pending; len], playhead_idx, TRANSLATE_BATCH_SIZE, 40)
}

#[derive(Default)]
struct Generation(std::sync::atomic::AtomicU64);
impl Generation {
    fn bump(&self, from: f64, to: f64) -> u64 {
        use std::sync::atomic::Ordering;
        if (to - from).abs() > 60.0 { self.0.fetch_add(1, Ordering::SeqCst) + 1 } else { self.0.load(Ordering::SeqCst) }
    }
    fn is_current(&self, generation: u64) -> bool {
        self.0.load(std::sync::atomic::Ordering::SeqCst) == generation
    }
}

fn within_translation_quota(requests: usize, limit: usize) -> bool { limit == 0 || requests < limit }

fn seek_requires_replan(planned_ms: u64, current_ms: Option<u64>) -> bool {
    current_ms.is_some_and(|current| planned_ms.abs_diff(current) > 60_000)
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SubtitleCue {
    pub start_ms: u64,
    pub end_ms: u64,
    pub original: String,
    pub translated: String,
    #[serde(default)]
    pub state: CueState,
    #[serde(default)]
    pub user_edited: bool,
    #[serde(default)]
    pub id: String,
    #[serde(default)]
    pub version: u64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub speaker: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub ocr_review: Option<OcrReview>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum OcrDecision {
    Accepted,
    Manual,
    Kept,
    KeepFirst,
    KeepSecond,
    Merge,
    KeepBoth,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct OcrReview {
    pub suggestion: crate::ocr::suggestion::Suggestion,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub decision: Option<OcrDecision>,
}

impl SubtitleCue {
    fn set_ocr_decision(&mut self, decision: Option<OcrDecision>) -> Result<(), String> {
        use crate::ocr::suggestion::SuggestionKind;
        let review = self
            .ocr_review
            .as_mut()
            .ok_or("Cue has no OCR suggestion")?;
        let duplicate_decision = matches!(
            decision,
            Some(
                OcrDecision::KeepFirst
                    | OcrDecision::KeepSecond
                    | OcrDecision::Merge
                    | OcrDecision::KeepBoth
            )
        );
        if decision.is_some()
            && (review.suggestion.kind == SuggestionKind::Duplicate) != duplicate_decision
        {
            return Err("Suggestion cannot use this decision".to_string());
        }
        if decision == Some(OcrDecision::Accepted) {
            if review.suggestion.locked
                || crate::ocr::suggestion::suggest(&self.original, &[]).locked
            {
                return Err("Locked cue cannot be changed".to_string());
            }
            match review.suggestion.kind {
                SuggestionKind::Trim
                    if review.suggestion.stable_frames >= 2
                        && review.suggestion.keep.as_ref().is_some_and(|text| {
                            crate::ocr::suggestion::han_count(text) > 3
                                && self.original.contains(text)
                        }) => {}
                SuggestionKind::Background | SuggestionKind::Sign => {}
                _ => return Err("Suggestion cannot be accepted".to_string()),
            }
        }
        review.decision = decision;
        Ok(())
    }
}

pub fn set_cached_ocr_decision(
    data_dir: &Path,
    file_name: &str,
    cue_index: usize,
    expected_start_ms: u64,
    expected_original: &str,
    expected_token: &str,
    decision: Option<OcrDecision>,
) -> Result<String, String> {
    let _guard = QUEUE_DECISIONS_LOCK
        .lock()
        .map_err(|error| error.to_string())?;
    if file_name.contains('/') || file_name.contains('\\') || file_name.contains("..") {
        return Err("Invalid file name".to_string());
    }
    let path = data_dir.join("subtitles").join(file_name);
    let raw = fs::read_to_string(&path).map_err(|error| error.to_string())?;
    if cache_token(raw.as_bytes()) != expected_token {
        return Err("Item changed; reload the review".into());
    }
    let mut bundle: SubtitleBundle =
        serde_json::from_str(&raw).map_err(|error| error.to_string())?;
    if bundle.partial {
        return Err("Cannot review a subtitle while it is being generated".to_string());
    }
    let cue = bundle.cues.get_mut(cue_index).ok_or("Cue not found")?;
    if cue.start_ms != expected_start_ms || cue.original != expected_original {
        return Err("Cue changed; reload the review".to_string());
    }
    let actionable = matches!(
        cue.ocr_review.as_ref().map(|review| review.suggestion.kind),
        Some(
            crate::ocr::suggestion::SuggestionKind::Trim
                | crate::ocr::suggestion::SuggestionKind::Uncertain
                | crate::ocr::suggestion::SuggestionKind::Duplicate
        )
    );
    if !actionable {
        return Err("OCR queue item is not actionable".to_string());
    }
    cue.set_ocr_decision(decision.clone())?;
    let mut document: Value = serde_json::from_str(&raw).map_err(|error| error.to_string())?;
    let review = document
        .get_mut("cues")
        .and_then(Value::as_array_mut)
        .and_then(|cues| cues.get_mut(cue_index))
        .and_then(|cue| cue.get_mut("ocrReview"))
        .and_then(Value::as_object_mut)
        .ok_or("Cue has no OCR suggestion")?;
    if let Some(decision) = decision {
        review.insert(
            "decision".into(),
            serde_json::to_value(decision).map_err(|error| error.to_string())?,
        );
    } else {
        review.remove("decision");
    }
    document["rev"] = json!(bundle.rev.checked_add(1).ok_or("Subtitle revision exhausted")?);
    let data = serde_json::to_vec_pretty(&document).map_err(|error| error.to_string())?;
    atomic_cache_write(&path, &data)?;
    Ok(cache_token(&data))
}

pub async fn apply_ocr_text(
    data_dir: &Path,
    file_name: &str,
    cue_index: usize,
    expected_start_ms: u64,
    expected_original: &str,
    expected_token: &str,
    text: &str,
) -> Result<String, String> {
    let text = text.trim();
    if text.is_empty() || text == expected_original {
        return Err("Text must be non-empty and different from the original".to_string());
    }
    let bundle = get_cached_ocr_review(data_dir, file_name)?;
    let cue = bundle.cues.get(cue_index).ok_or("Cue not found")?;
    if cue.start_ms != expected_start_ms || cue.original != expected_original {
        return Err("Cue changed; reload the review".to_string());
    }
    if cue
        .ocr_review
        .as_ref()
        .is_none_or(|review| review.suggestion.locked)
    {
        return Err("OCR suggestion cannot be applied".to_string());
    }
    let line = IndexedSubtitleLine {
        i: 0,
        t: text.to_string(),
    };
    let translated = translate_indexed_subset(
        &load_config(data_dir),
        &[line],
        "",
        Some(bundle.title.as_str()),
        false,
        None,
        None,
    )
    .await?
    .into_iter()
    .find(|(index, _)| *index == 0)
    .map(|(_, line)| line)
    .filter(|line| !line.trim().is_empty())
    .ok_or("Dịch lại không có kết quả")?;
    write_applied_cue(
        data_dir,
        file_name,
        cue_index,
        expected_start_ms,
        expected_original,
        expected_token,
        text,
        &translated,
    )
}

#[allow(clippy::too_many_arguments)]
fn write_applied_cue(
    data_dir: &Path,
    file_name: &str,
    cue_index: usize,
    expected_start_ms: u64,
    expected_original: &str,
    expected_token: &str,
    text: &str,
    translated: &str,
) -> Result<String, String> {
    let _guard = QUEUE_DECISIONS_LOCK
        .lock()
        .map_err(|error| error.to_string())?;
    if file_name.contains('/') || file_name.contains('\\') || file_name.contains("..") {
        return Err("Invalid file name".to_string());
    }
    let path = data_dir.join("subtitles").join(file_name);
    let raw = fs::read_to_string(&path).map_err(|error| error.to_string())?;
    if cache_token(raw.as_bytes()) != expected_token {
        return Err("Item changed; reload the review".into());
    }
    let mut document: Value = serde_json::from_str(&raw).map_err(|error| error.to_string())?;
    let cue = document
        .get_mut("cues")
        .and_then(Value::as_array_mut)
        .and_then(|cues| cues.get_mut(cue_index))
        .and_then(Value::as_object_mut)
        .ok_or("Cue not found")?;
    if cue.get("startMs").and_then(Value::as_u64) != Some(expected_start_ms)
        || cue.get("original").and_then(Value::as_str) != Some(expected_original)
    {
        return Err("Cue changed; reload the review".to_string());
    }
    cue.insert("original".into(), Value::String(text.to_string()));
    cue.insert("translated".into(), Value::String(translated.to_string()));
    cue.insert("userEdited".into(), Value::Bool(true));
    cue.insert("state".into(), Value::String("final".into()));
    cue.remove("ocrReview");
    let rev = document.get("rev").and_then(Value::as_u64).unwrap_or(0).checked_add(1).ok_or("Subtitle revision exhausted")?;
    document["rev"] = json!(rev);
    let data = serde_json::to_vec_pretty(&document).map_err(|error| error.to_string())?;
    atomic_cache_write(&path, &data)?;
    Ok(cache_token(&data))
}

pub fn restore_applied_cue(
    data_dir: &Path,
    file_name: &str,
    cue_index: usize,
    expected_start_ms: u64,
    expected_current: &str,
    expected_token: &str,
    original: &str,
    translated: &str,
    ocr_review: Value,
) -> Result<String, String> {
    let _guard = QUEUE_DECISIONS_LOCK
        .lock()
        .map_err(|error| error.to_string())?;
    if file_name.contains('/') || file_name.contains('\\') || file_name.contains("..") {
        return Err("Invalid file name".to_string());
    }
    let path = data_dir.join("subtitles").join(file_name);
    let raw = fs::read_to_string(&path).map_err(|error| error.to_string())?;
    if cache_token(raw.as_bytes()) != expected_token {
        return Err("Item changed; reload the review".into());
    }
    serde_json::from_value::<OcrReview>(ocr_review.clone()).map_err(|error| error.to_string())?;
    let mut document: Value = serde_json::from_str(&raw).map_err(|error| error.to_string())?;
    let cue = document
        .get_mut("cues")
        .and_then(Value::as_array_mut)
        .and_then(|cues| cues.get_mut(cue_index))
        .and_then(Value::as_object_mut)
        .ok_or("Cue not found")?;
    if cue.get("startMs").and_then(Value::as_u64) != Some(expected_start_ms)
        || cue.get("original").and_then(Value::as_str) != Some(expected_current)
    {
        return Err("Cue changed; reload the review".to_string());
    }
    cue.insert("original".into(), Value::String(original.to_string()));
    cue.insert("translated".into(), Value::String(translated.to_string()));
    cue.insert("ocrReview".into(), ocr_review);
    let revision = document.get("rev").and_then(Value::as_u64).unwrap_or(0).checked_add(1).ok_or("Subtitle revision exhausted")?;
    document["rev"] = json!(revision);
    let data = serde_json::to_vec_pretty(&document).map_err(|error| error.to_string())?;
    atomic_cache_write(&path, &data)?;
    Ok(cache_token(&data))
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct StagedOcrChange {
    pub action: String,
    pub cue_index: usize,
    pub expected_start_ms: u64,
    pub expected_original: String,
    #[serde(default)]
    pub original: Option<String>,
    #[serde(default)]
    pub translated: Option<String>,
    #[serde(default)]
    pub font_override: Option<String>,
    #[serde(default)]
    pub start_ms: Option<u64>,
    #[serde(default)]
    pub end_ms: Option<u64>,
    #[serde(default)]
    pub keep_index: Option<usize>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CommitOcrReviewResult {
    pub token: String,
    pub backup_path: String,
    pub backup_file_name: String,
    pub backup_count: usize,
    pub backup_size_bytes: u64,
    pub backup_deduped: bool,
    pub changed_count: usize,
    pub cue_count: usize,
}

pub fn commit_ocr_review_changes(
    data_dir: &Path,
    file_name: &str,
    expected_token: &str,
    changes: Vec<StagedOcrChange>,
    max_backups: u8,
) -> Result<CommitOcrReviewResult, String> {
    let _guard = QUEUE_DECISIONS_LOCK
        .lock()
        .map_err(|error| error.to_string())?;
    if file_name.contains('/') || file_name.contains('\\') || file_name.contains("..") {
        return Err("Invalid file name".to_string());
    }
    let path = data_dir.join("subtitles").join(file_name);
    let raw = fs::read_to_string(&path).map_err(|error| error.to_string())?;
    if cache_token(raw.as_bytes()) != expected_token {
        return Err("Item changed; reload the review".into());
    }
    let mut document: Value = serde_json::from_str(&raw).map_err(|error| error.to_string())?;
    if document.get("partial").and_then(Value::as_bool) == Some(true) {
        return Err("Cannot save while subtitle is still generating".to_string());
    }

    let mut remove_indices: std::collections::BTreeSet<usize> = std::collections::BTreeSet::new();
    let mut history = Vec::new();
    let edited_at = chrono::Utc::now().to_rfc3339();
    let (sign_changes, cue_changes): (Vec<&StagedOcrChange>, Vec<&StagedOcrChange>) = changes
        .iter()
        .partition(|c| matches!(c.action.as_str(), "approve_sign" | "reject_sign" | "edit_sign"));

    if !sign_changes.is_empty() {
        let signs = document
            .get_mut("signs")
            .and_then(Value::as_array_mut)
            .ok_or("Missing signs array")?;
        let mut seen_signs = std::collections::BTreeSet::new();
        for change in &sign_changes {
            if !seen_signs.insert(change.cue_index) {
                return Err(format!("Xung đột chữ cảnh #S{}", change.cue_index + 1));
            }
            let sign = signs.get(change.cue_index).ok_or("Sign not found")?;
            if sign.get("startMs").and_then(Value::as_u64) != Some(change.expected_start_ms)
                || sign.get("original").and_then(Value::as_str) != Some(change.expected_original.as_str())
            {
                return Err(format!("Chữ cảnh #S{} đã thay đổi; hãy tải lại", change.cue_index + 1));
            }
        }
        for change in sign_changes {
            let before = signs[change.cue_index].clone();
            let obj = signs
                .get_mut(change.cue_index)
                .and_then(Value::as_object_mut)
                .ok_or("Sign not found")?;
            match change.action.as_str() {
                "approve_sign" | "edit_sign" => {
                    if let Some(style) = change.font_override.as_deref() {
                        match style {
                            "auto" => { obj.remove("fontOverride"); }
                            "brush" | "handwritten" | "serif" | "sans" => {
                                obj.insert("fontOverride".into(), Value::String(style.to_string()));
                            }
                            _ => return Err("Invalid sign font override".into()),
                        }
                    }
                    if let Some(orig) = change.original.as_deref() {
                        if !orig.trim().is_empty() {
                            obj.insert("original".into(), Value::String(orig.trim().to_string()));
                        }
                    }
                    if let Some(trans) = change.translated.as_deref() {
                        if !trans.trim().is_empty() {
                            obj.insert("translated".into(), Value::String(trans.trim().to_string()));
                        }
                    }
                    obj.insert("reviewStatus".into(), Value::String("approved".into()));
                }
                "reject_sign" => {
                    obj.insert("reviewStatus".into(), Value::String("rejected".into()));
                    obj.insert("translated".into(), Value::String(String::new()));
                }
                _ => {}
            }
            let after = &signs[change.cue_index];
            history.push(json!({
                "editedAt": edited_at,
                "action": change.action,
                "source": "sign",
                "cueIndexBefore": change.cue_index,
                "cueIndexAfter": change.cue_index,
                "startMsBefore": before["startMs"],
                "endMsBefore": before["endMs"],
                "startMsAfter": after["startMs"],
                "endMsAfter": after["endMs"],
                "originalBefore": before["original"],
                "originalAfter": after["original"],
                "translatedBefore": before["translated"],
                "translatedAfter": after["translated"],
                "mergedFrom": [],
                "reason": before.get("note")
            }));
        }
    }

    if !cue_changes.is_empty() {
        let cues = document
            .get_mut("cues")
            .and_then(Value::as_array_mut)
            .ok_or("Missing cues array")?;

        let original_cues = cues.clone();
        let conflict = |i: usize| format!("Xung đột cue #{} và #{}; hãy Hoàn tác thay đổi liên quan", i + 1, i + 2);
        let mut seen = std::collections::BTreeSet::new();
        for change in &cue_changes {
            if !seen.insert(change.cue_index) { return Err(conflict(change.cue_index)); }
            let cue = original_cues.get(change.cue_index).ok_or("Cue not found")?;
            if cue.get("startMs").and_then(Value::as_u64) != Some(change.expected_start_ms)
                || cue.get("original").and_then(Value::as_str) != Some(change.expected_original.as_str()) {
                return Err(format!("Cue #{} changed; reload the review", change.cue_index + 1));
            }
        }
        for change in &cue_changes {
            if matches!(change.action.as_str(), "merge" | "keep_first" | "keep_second") {
                let prev = change.cue_index.checked_sub(1).ok_or("Missing previous cue")?;
                let target = match change.action.as_str() { "keep_first" => prev, "keep_second" => change.cue_index, _ => change.keep_index.unwrap_or(change.cue_index) };
                if target != prev && target != change.cue_index { return Err("Invalid merge target".into()); }
                if let Some(other) = cue_changes.iter().find(|c| c.cue_index == prev) {
                    match other.action.as_str() {
                        "replace" | "manual" if change.action == "merge" || target == prev => {},
                        "delete" if target != prev => {},
                        "merge" if change.action == "merge" => {},
                        "keep" if target == prev => {},
                        _ => return Err(conflict(prev)),
                    }
                }
            }
        }
        let mut ordered: Vec<_> = cue_changes.into_iter().collect();
        ordered.sort_by_key(|c| (if matches!(c.action.as_str(), "merge" | "keep_first" | "keep_second") { 1 } else { 0 }, c.cue_index));
        let mut representative: Vec<usize> = (0..cues.len()).collect();
        for change in ordered {
            let cue = original_cues.get(change.cue_index).ok_or("Cue not found")?;
            if cue.get("startMs").and_then(Value::as_u64) != Some(change.expected_start_ms)
                || cue.get("original").and_then(Value::as_str)
                    != Some(change.expected_original.as_str())
            {
                return Err(format!(
                    "Cue #{} changed; reload the review",
                    change.cue_index + 1
                ));
            }

            let before = cue.clone();
            let suggestion = before.pointer("/ocrReview/suggestion");
            let kind = suggestion.and_then(|s| s.get("kind")).and_then(Value::as_str);
            let source = if change.action == "manual" { "manual" } else { kind.unwrap_or("manual") };
            let action = if change.action == "replace" && kind == Some("trim") { "trim" } else { change.action.as_str() };
            let target = match change.action.as_str() {
                "merge" => representative[change.keep_index.unwrap_or(change.cue_index)],
                "keep_first" => representative[change.cue_index.checked_sub(1).ok_or("Missing previous cue")?],
                _ => change.cue_index,
            };
            let merged_from = if matches!(change.action.as_str(), "merge" | "keep_first" | "keep_second") {
                let previous = change.cue_index.checked_sub(1).ok_or("Missing previous cue")?;
                [representative[previous], change.cue_index].iter().map(|&i| {
                    let c = &cues[i];
                    json!({"cueIndex": i, "startMs": c["startMs"], "endMs": c["endMs"], "original": c["original"], "translated": c["translated"]})
                }).collect::<Vec<_>>()
            } else { Vec::new() };
            let target_before = cues.get(target).ok_or("Target cue not found")?.clone();
            match change.action.as_str() {
                "replace" | "manual" => {
                    let obj = cues
                        .get_mut(change.cue_index)
                        .and_then(Value::as_object_mut)
                        .ok_or("Cue not found")?;
                    if let Some(orig) = change.original.as_deref() {
                        if !orig.trim().is_empty() {
                            obj.insert("original".into(), Value::String(orig.trim().to_string()));
                        }
                    }
                    if let Some(trans) = change.translated.as_deref() {
                        if !trans.trim().is_empty() {
                            obj.insert(
                                "translated".into(),
                                Value::String(trans.trim().to_string()),
                            );
                        }
                    }
                    if let Some(review) = obj.get_mut("ocrReview").and_then(Value::as_object_mut) {
                        review.insert("decision".into(), Value::String(if change.action == "manual" { "manual" } else { "accepted" }.into()));
                    }
                }
                "keep" => {
                    let obj = cues
                        .get_mut(change.cue_index)
                        .and_then(Value::as_object_mut)
                        .ok_or("Cue not found")?;
                    if let Some(review) = obj.get_mut("ocrReview").and_then(Value::as_object_mut) {
                        review.insert("decision".into(), Value::String("kept".into()));
                    }
                }
                "delete" => {
                    remove_indices.insert(change.cue_index);
                }
                "merge" => {
                    let prev_idx = change
                        .cue_index
                        .checked_sub(1)
                        .ok_or("Missing previous cue for merge")?;
                    let previous_rep = representative[prev_idx];
                    if changes.iter().any(|c| c.cue_index == prev_idx && c.action == "merge") {
                        for field in ["original", "translated"] {
                            if representative.iter().enumerate().any(|(i, rep)| *rep == previous_rep && original_cues[i].get(field) != original_cues[change.cue_index].get(field)) {
                                return Err(conflict(prev_idx));
                            }
                        }
                    }
                    let keep_idx = target;
                    let drop_idx = if keep_idx == change.cue_index { previous_rep } else { change.cue_index };
                    let prior_edit = changes.iter().find(|c| c.cue_index <= prev_idx && representative[c.cue_index] == previous_rep && matches!(c.action.as_str(), "replace" | "manual"));
                    if changes.iter().filter(|c| c.cue_index <= prev_idx && representative[c.cue_index] == previous_rep && matches!(c.action.as_str(), "replace" | "manual")).count() > 1 { return Err(conflict(prev_idx)); }
                    let edited = prior_edit.map(|_| cues[previous_rep].clone());
                    let previous_start = cues[previous_rep].get("startMs").and_then(Value::as_u64);
                    let previous_end = cues[previous_rep].get("endMs").and_then(Value::as_u64);
                    for rep in &mut representative { if *rep == drop_idx { *rep = keep_idx; } }
                    let obj = cues
                        .get_mut(keep_idx)
                        .and_then(Value::as_object_mut)
                        .ok_or("Merge target cue not found")?;
                    if let Some(start_ms) = change.start_ms {
                        obj.insert("startMs".into(), Value::Number(start_ms.into()));
                    }
                    if let Some(end_ms) = change.end_ms {
                        obj.insert("endMs".into(), Value::Number(end_ms.into()));
                    }
                    if let Some(orig) = change.original.as_deref() {
                        if !orig.trim().is_empty() {
                            obj.insert("original".into(), Value::String(orig.trim().to_string()));
                        }
                    }
                    if let Some(trans) = change.translated.as_deref() {
                        if !trans.trim().is_empty() {
                            obj.insert(
                                "translated".into(),
                                Value::String(trans.trim().to_string()),
                            );
                        }
                    }
                    if changes.iter().any(|c| c.cue_index == prev_idx && c.action == "merge") {
                        if let Some(start) = previous_start { let current = obj.get("startMs").and_then(Value::as_u64).unwrap_or(start); obj.insert("startMs".into(), json!(start.min(current))); }
                        if let Some(end) = previous_end { let current = obj.get("endMs").and_then(Value::as_u64).unwrap_or(end); obj.insert("endMs".into(), json!(end.max(current))); }
                    }
                    if let Some(edited) = edited {
                        if let Some(edit) = prior_edit {
                            if edit.original.as_deref().is_some_and(|v| !v.trim().is_empty()) { obj.insert("original".into(), edited["original"].clone()); }
                            if edit.translated.as_deref().is_some_and(|v| !v.trim().is_empty()) { obj.insert("translated".into(), edited["translated"].clone()); }
                        }
                    }
                    if let Some(review) = obj.get_mut("ocrReview").and_then(Value::as_object_mut) {
                        review.insert("decision".into(), Value::String("merge".into()));
                    }
                    remove_indices.insert(drop_idx);
                }
                "keep_first" | "keep_second" => {
                    let prev_idx = change
                        .cue_index
                        .checked_sub(1)
                        .ok_or("Missing previous cue")?;
                    let (keep_idx, drop_idx) = if change.action == "keep_first" {
                        (prev_idx, change.cue_index)
                    } else {
                        (change.cue_index, prev_idx)
                    };
                    let obj = cues
                        .get_mut(keep_idx)
                        .and_then(Value::as_object_mut)
                        .ok_or("Target cue not found")?;
                    if let Some(review) = obj.get_mut("ocrReview").and_then(Value::as_object_mut) {
                        review.insert("decision".into(), Value::String(change.action.clone()));
                    }
                    remove_indices.insert(drop_idx);
                }
                other => return Err(format!("Unknown staged action: {other}")),
            }
            let after = if change.action == "delete" { None } else { cues.get(target) };
            history.push(json!({
                "editedAt": edited_at, "action": action,
                "source": source, "cueIndexBefore": target, "cueIndexAfter": if after.is_some() { Some(target) } else { None },
                "startMsBefore": target_before["startMs"], "endMsBefore": target_before["endMs"],
                "startMsAfter": after.map(|c| &c["startMs"]), "endMsAfter": after.map(|c| &c["endMs"]),
                "originalBefore": target_before["original"], "originalAfter": after.map(|c| &c["original"]),
                "translatedBefore": target_before["translated"], "translatedAfter": after.map(|c| &c["translated"]),
                "mergedFrom": merged_from, "reason": suggestion.and_then(|s| s.get("reason"))
            }));
        }
        for entry in &mut history {
            if let Some(index) = entry["cueIndexAfter"].as_u64().map(|i| i as usize) {
                entry["cueIndexAfter"] = if remove_indices.contains(&index) { Value::Null } else { json!(index - remove_indices.range(..index).count()) };
            }
        }
        for idx in remove_indices.into_iter().rev() {
            if idx < cues.len() {
                cues.remove(idx);
            }
        }
    }

    let root = document.as_object_mut().ok_or("Invalid cache document")?;
    let entries = root.entry("ocrReviewHistory").or_insert_with(|| json!([])).as_array_mut().ok_or("Invalid OCR review history")?;
    entries.extend(history);
    // ponytail: retain the newest 2000 records; use external storage if longer history is needed.
    if entries.len() > 2000 { entries.drain(..entries.len() - 2000); }
    let data = serde_json::to_vec_pretty(&document).map_err(|error| error.to_string())?;
    let cue_count = document
        .get("cues")
        .and_then(Value::as_array)
        .map_or(0, Vec::len);
    // Backup failure aborts here: the live .json is never overwritten without a snapshot.
    // No .srt is written; export stays an explicit user action (`export_cached_srt`).
    let backup = crate::subtitle_backup::create_backup_snapshot(data_dir, file_name, max_backups)?;
    atomic_cache_write(&path, &data)?;

    Ok(CommitOcrReviewResult {
        token: cache_token(&data),
        backup_path: backup.path,
        backup_file_name: backup.file_name,
        backup_count: backup.count,
        backup_size_bytes: backup.total_bytes,
        backup_deduped: backup.deduped,
        changed_count: changes.len(),
        cue_count,
    })
}

pub fn get_cached_ocr_review(data_dir: &Path, file_name: &str) -> Result<SubtitleBundle, String> {
    if file_name.contains('/') || file_name.contains('\\') || file_name.contains("..") {
        return Err("Invalid file name".to_string());
    }
    let raw =
        fs::read(data_dir.join("subtitles").join(file_name)).map_err(|error| error.to_string())?;
    serde_json::from_slice(&raw).map_err(|error| error.to_string())
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct QueueDecision {
    pub source: String,
    pub index: usize,
    pub start_ms: u64,
    pub end_ms: u64,
    pub original: String,
    pub decision: String,
}

pub(crate) static QUEUE_DECISIONS_LOCK: std::sync::Mutex<()> = std::sync::Mutex::new(());

pub(crate) fn cache_token(raw: &[u8]) -> String {
    use sha2::{Digest, Sha256};
    format!("{:x}", Sha256::digest(raw))
}

pub(crate) fn atomic_cache_write(path: &Path, raw: &[u8]) -> Result<(), String> {
    let temp = path.with_extension(format!("queue-{}.tmp", uuid::Uuid::new_v4()));
    let write_result = (|| -> std::io::Result<()> {
        use std::io::Write;
        let mut file = fs::OpenOptions::new().write(true).create_new(true).open(&temp)?;
        file.write_all(raw)?;
        file.sync_all()
    })();
    if let Err(error) = write_result {
        let _ = fs::remove_file(&temp);
        return Err(error.to_string());
    }
    if let Err(error) = fs::rename(&temp, path) {
        let _ = fs::remove_file(temp);
        return Err(error.to_string());
    }
    Ok(())
}

fn queue_decisions_path(data_dir: &Path, file_name: &str) -> PathBuf {
    use sha2::{Digest, Sha256};
    data_dir
        .join("ocr-review")
        .join(format!("{:x}.json", Sha256::digest(file_name.as_bytes())))
}

fn queue_item_matches(bundle: &SubtitleBundle, item: &QueueDecision) -> bool {
    let actual = match item.source.as_str() {
        "sign" => bundle
            .signs
            .get(item.index)
            .map(|sign| (sign.start_ms, sign.end_ms, sign.original.as_str())),
        "proposal" => bundle
            .cues
            .get(item.index)
            .filter(|cue| {
                cue.ocr_review.as_ref().is_some_and(|review| {
                    review.suggestion.kind == crate::ocr::suggestion::SuggestionKind::Sign
                })
            })
            .map(|cue| (cue.start_ms, cue.end_ms, cue.original.as_str())),
        "ocr" => bundle
            .cues
            .get(item.index)
            .filter(|cue| {
                cue.ocr_review.as_ref().is_some_and(|review| {
                    matches!(
                        review.suggestion.kind,
                        crate::ocr::suggestion::SuggestionKind::Trim
                            | crate::ocr::suggestion::SuggestionKind::Uncertain
                            | crate::ocr::suggestion::SuggestionKind::Duplicate
                    )
                })
            })
            .map(|cue| (cue.start_ms, cue.end_ms, cue.original.as_str())),
        _ => None,
    };
    actual == Some((item.start_ms, item.end_ms, item.original.as_str()))
}

#[derive(Serialize, Deserialize)]
struct StoredQueueDecision {
    #[serde(flatten)]
    item: QueueDecision,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    identity: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    bundle_source: Option<String>,
    #[serde(flatten)]
    extra: BTreeMap<String, Value>,
}

fn queue_array<'a>(document: &'a Value, source: &str) -> Option<&'a Vec<Value>> {
    document
        .get(if source == "sign" { "signs" } else { "cues" })?
        .as_array()
}

fn queue_id(document: &Value, item: &QueueDecision) -> Option<String> {
    queue_array(document, &item.source)?
        .get(item.index)?
        .get("queueIdentity")?
        .as_str()
        .filter(|id| !id.is_empty())
        .map(str::to_owned)
}

fn read_queue_decisions(
    data_dir: &Path,
    file_name: &str,
) -> Result<Vec<StoredQueueDecision>, String> {
    match fs::read(queue_decisions_path(data_dir, file_name)) {
        Ok(bytes) => serde_json::from_slice(&bytes).map_err(|error| error.to_string()),
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(Vec::new()),
        Err(error) => Err(error.to_string()),
    }
}

pub fn get_queue_decisions(data_dir: &Path, file_name: &str) -> Result<Vec<QueueDecision>, String> {
    let _guard = QUEUE_DECISIONS_LOCK
        .lock()
        .map_err(|error| error.to_string())?;
    if file_name.contains('/') || file_name.contains('\\') || file_name.contains("..") {
        return Err("Invalid file name".into());
    }
    let raw =
        fs::read(data_dir.join("subtitles").join(file_name)).map_err(|error| error.to_string())?;
    queue_decisions_for_raw(data_dir, file_name, &raw)
}

fn queue_decisions_for_raw(
    data_dir: &Path,
    file_name: &str,
    raw: &[u8],
) -> Result<Vec<QueueDecision>, String> {
    let bundle: SubtitleBundle = serde_json::from_slice(&raw).map_err(|error| error.to_string())?;
    let document: Value = serde_json::from_slice(&raw).map_err(|error| error.to_string())?;
    let entries = read_queue_decisions(data_dir, file_name)?;
    Ok(entries
        .iter()
        .filter_map(|entry| {
            let identity = entry
                .identity
                .as_ref()
                .filter(|id| uuid::Uuid::parse_str(id).is_ok())?;
            if entry.bundle_source.as_deref() != Some(bundle.source.as_str()) {
                return None;
            }
            if entries
                .iter()
                .filter(|other| {
                    other.item.source == entry.item.source
                        && other.identity.as_ref() == Some(identity)
                })
                .count()
                != 1
            {
                return None;
            }
            let mut item = entry.item.clone();
            let array = queue_array(&document, &item.source)?;
            let indices: Vec<_> = array
                .iter()
                .enumerate()
                .filter(|(_, cue)| {
                    cue.get("queueIdentity").and_then(Value::as_str) == Some(identity.as_str())
                })
                .map(|(index, _)| index)
                .collect();
            if indices.len() != 1 {
                return None;
            }
            item.index = indices[0];
            if !queue_item_matches(&bundle, &item) {
                return None;
            }
            Some(item)
        })
        .collect())
}

pub fn get_queue_snapshot(data_dir: &Path, file_name: &str) -> Result<Value, String> {
    let _guard = QUEUE_DECISIONS_LOCK
        .lock()
        .map_err(|error| error.to_string())?;
    if file_name.contains('/') || file_name.contains('\\') || file_name.contains("..") {
        return Err("Invalid file name".into());
    }
    let path = data_dir.join("subtitles").join(file_name);
    let raw = fs::read(&path).map_err(|error| error.to_string())?;
    let mut document: Value = serde_json::from_slice(&raw).map_err(|error| error.to_string())?;
    let bundle: SubtitleBundle =
        serde_json::from_value(document.clone()).map_err(|error| error.to_string())?;
    let mut changed = false;
    for field in ["cues", "signs"] {
        if let Some(cues) = document.get_mut(field).and_then(Value::as_array_mut) {
            for cue in cues {
                let object = cue.as_object_mut().ok_or("Invalid cue")?;
                match object.get("queueIdentity") {
                    None => {
                        object.insert(
                            "queueIdentity".into(),
                            json!(uuid::Uuid::new_v4().to_string()),
                        );
                        changed = true;
                    }
                    Some(value)
                        if value
                            .as_str()
                            .and_then(|id| uuid::Uuid::parse_str(id).ok())
                            .is_some() => {}
                    _ => return Err("Invalid queue identity".into()),
                }
            }
        }
    }
    let bytes = if changed {
        serde_json::to_vec(&document).map_err(|error| error.to_string())?
    } else {
        raw
    };
    let decisions = queue_decisions_for_raw(data_dir, file_name, &bytes)?;
    let unresolved = read_queue_decisions(data_dir, file_name)?
        .iter()
        .filter(|entry| entry.identity.is_none() || entry.bundle_source.is_none())
        .count();
    if changed {
        atomic_cache_write(&path, &bytes)?;
    }
    crate::ocr::evidence::sync_evidence_document(data_dir, &bundle.video_id, &mut document);
    Ok(
        json!({"bundle": document, "decisions": decisions, "unresolved": unresolved, "token": cache_token(&bytes)}),
    )
}

pub fn set_queue_decision(
    data_dir: &Path,
    file_name: &str,
    item: QueueDecision,
    expected_token: &str,
) -> Result<String, String> {
    set_queue_decision_with(data_dir, file_name, item, expected_token, |from, to| {
        fs::rename(from, to)
    })
}

fn set_queue_decision_with(
    data_dir: &Path,
    file_name: &str,
    item: QueueDecision,
    expected_token: &str,
    rename: impl FnOnce(&Path, &Path) -> std::io::Result<()>,
) -> Result<String, String> {
    let _guard = QUEUE_DECISIONS_LOCK
        .lock()
        .map_err(|error| error.to_string())?;
    if file_name.contains('/') || file_name.contains('\\') || file_name.contains("..") {
        return Err("Invalid file name".into());
    }
    let cache_path = data_dir.join("subtitles").join(file_name);
    let raw = fs::read(&cache_path).map_err(|error| error.to_string())?;
    if cache_token(&raw) != expected_token {
        return Err("Item changed; reload the review".into());
    }
    let bundle: SubtitleBundle = serde_json::from_slice(&raw).map_err(|error| error.to_string())?;
    if bundle.partial || !queue_item_matches(&bundle, &item) {
        return Err("Item changed; reload the review".into());
    }
    if !(item.decision.is_empty()
        || item.decision == "deferred"
        || (item.source != "ocr" && matches!(item.decision.as_str(), "accepted" | "kept")))
    {
        return Err("Invalid queue decision".into());
    }
    let mut document: Value = serde_json::from_slice(&raw).map_err(|error| error.to_string())?;
    let array = queue_array(&document, &item.source).ok_or("Item changed; reload the review")?;
    let mut items = read_queue_decisions(data_dir, file_name)?;
    let existing = queue_id(&document, &item);
    if array[item.index].get("queueIdentity").is_some()
        && existing
            .as_ref()
            .and_then(|id| uuid::Uuid::parse_str(id).ok())
            .is_none()
    {
        return Err("Invalid queue identity".into());
    }
    if existing.is_none()
        && (0..array.len())
            .filter(|index| {
                let mut candidate = item.clone();
                candidate.index = *index;
                queue_item_matches(&bundle, &candidate)
            })
            .count()
            != 1
    {
        return Err("Ambiguous item; reload the review".into());
    }
    let valid_id = existing.as_ref().filter(|id| {
        array
            .iter()
            .filter(|cue| cue.get("queueIdentity").and_then(Value::as_str) == Some(id.as_str()))
            .count()
            == 1
            && items
                .iter()
                .filter(|entry| {
                    entry.item.source == item.source && entry.identity.as_ref() == Some(*id)
                })
                .count()
                <= 1
            && !items.iter().any(|entry| {
                entry.identity.as_ref() == Some(*id)
                    && entry.item.source == item.source
                    && (entry.bundle_source.as_deref() != Some(bundle.source.as_str())
                        || entry.item.start_ms != item.start_ms
                        || entry.item.end_ms != item.end_ms
                        || entry.item.original != item.original)
            })
    });
    if existing.is_some() && valid_id.is_none() {
        return Err("Ambiguous item; reload the review".into());
    }
    let identity = valid_id
        .cloned()
        .unwrap_or_else(|| uuid::Uuid::new_v4().to_string());
    let mut updated_raw = raw.clone();
    if existing.as_ref() != Some(&identity) {
        let field = if item.source == "sign" {
            "signs"
        } else {
            "cues"
        };
        document[field][item.index]
            .as_object_mut()
            .ok_or("Invalid cue")?
            .insert("queueIdentity".into(), json!(identity));
        updated_raw = serde_json::to_vec(&document).map_err(|error| error.to_string())?;
    }
    items.retain(|entry| {
        !(entry.item.source == item.source && entry.identity.as_deref() == Some(identity.as_str()))
    });
    if !item.decision.is_empty() {
        items.push(StoredQueueDecision {
            item,
            identity: Some(identity),
            bundle_source: Some(bundle.source),
            extra: BTreeMap::new(),
        });
    }
    let path = queue_decisions_path(data_dir, file_name);
    fs::create_dir_all(path.parent().ok_or("Invalid review directory")?)
        .map_err(|error| error.to_string())?;
    let sidecar = serde_json::to_vec(&items).map_err(|error| error.to_string())?;
    if updated_raw != raw {
        atomic_cache_write(&cache_path, &updated_raw)?;
    }
    let temp = path.with_extension(format!("{}.tmp", uuid::Uuid::new_v4()));
    let result = fs::write(&temp, sidecar).and_then(|_| rename(&temp, &path));
    if let Err(error) = result {
        let _ = fs::remove_file(temp);
        if updated_raw != raw {
            atomic_cache_write(&cache_path, &raw)
                .map_err(|rollback| format!("{error}; cache rollback failed: {rollback}"))?;
        }
        return Err(error.to_string());
    }
    Ok(cache_token(&updated_raw))
}

pub fn get_ocr_evidence_image(
    data_dir: &Path,
    file_name: &str,
    video_id: &str,
    evidence_file: &str,
) -> Result<String, String> {
    let bundle = get_cached_ocr_review(data_dir, file_name)?;
    if bundle.video_id != video_id {
        return Err("Evidence video id does not match cache".to_string());
    }
    let registered = bundle.signs.iter().any(|sign| sign.evidence_file.as_deref() == Some(evidence_file)) || bundle.cues.iter().any(|cue| {
        cue.ocr_review
            .as_ref()
            .and_then(|review| review.suggestion.evidence.as_ref())
            .map(|evidence| {
                evidence
                    .images
                    .iter()
                    .any(|image| image.file == evidence_file)
            })
            .unwrap_or(false)
    });
    if !registered {
        return Err("Evidence image is not registered for this cue".to_string());
    }
    crate::ocr::evidence::read_image_as_data_uri(data_dir, video_id, evidence_file)
}

pub fn ocr_frame_time(data_dir: &Path, file_name: &str, video_id: &str, source: &str, index: usize) -> Result<u64, String> {
    ocr_frame_time_at(data_dir, file_name, video_id, source, index, None)
}

pub fn ocr_frame_time_at(data_dir: &Path, file_name: &str, video_id: &str, source: &str, index: usize, position: Option<&str>) -> Result<u64, String> {
    crate::subtitle_backup::validate_sub_name(file_name)?;
    if !crate::ocr::evidence::valid_video_id(video_id) { return Err("Invalid video id".into()); }
    let bundle = get_cached_ocr_review(data_dir, file_name)?;
    if bundle.video_id != video_id { return Err("Evidence video id does not match cache".into()); }
    let (start, end, evidence_ms) = match source {
        "ocr" => bundle.cues.get(index).map(|cue| (cue.start_ms, cue.end_ms, None)),
        "sign" => bundle.signs.get(index).map(|sign| (sign.start_ms, sign.end_ms, Some(sign.evidence_time_ms()))),
        _ => return Err("Invalid evidence source".into()),
    }.ok_or("Evidence item not found")?;
    let duration = end.saturating_sub(start);
    match position.unwrap_or("middle") {
        "middle" => Ok(evidence_ms.unwrap_or_else(|| start.saturating_add(duration / 2))),
        "start" => Ok(start.saturating_add((duration / 4).min(150))),
        "end" => Ok(end.saturating_sub((duration / 4).min(150))),
        "preview0" | "preview1" | "preview2" | "preview3" | "preview4" if source == "sign" => {
            let step = position.unwrap().as_bytes()[7] as u64 - b'0' as u64;
            Ok(start.saturating_add((duration.saturating_mul(step) / 4).min(duration.saturating_sub(1))))
        }
        _ => Err("Invalid frame position".into()),
    }
}

fn has_pending_ocr_review(bundle: &SubtitleBundle) -> bool {
    use crate::ocr::suggestion::SuggestionKind;
    bundle.partial || bundle.signs.iter().any(|sign| sign.review_status == crate::ocr::SignReviewStatus::Pending)
        || bundle.cues.iter().any(|cue| {
            if !cue.user_edited && (matches!(cue.state, CueState::Failed | CueState::Stale | CueState::Tentative)
                || (bundle.schema_version >= 2 && cue.state == CueState::Pending)) { return true; }
            let Some(review) = &cue.ocr_review else { return false };
            if review.decision.is_some() { return false; }
            let keep = review.suggestion.keep.as_deref().unwrap_or("");
            let differs = !keep.is_empty() && keep.split_whitespace().collect::<Vec<_>>() != cue.original.split_whitespace().collect::<Vec<_>>();
            match review.suggestion.kind {
                SuggestionKind::Duplicate => true,
                SuggestionKind::Background => keep.is_empty(),
                SuggestionKind::Trim | SuggestionKind::Uncertain => differs,
                _ => false,
            }
        })
}

pub(crate) fn cleanup_reviewed_evidence(data_dir: &Path, file_name: &str, expected_video_id: &str) -> Result<bool, String> {
    let _guard = QUEUE_DECISIONS_LOCK.lock().map_err(|error| error.to_string())?;
    crate::subtitle_backup::validate_sub_name(file_name)?;
    let current = get_cached_ocr_review(data_dir, file_name)?;
    if current.video_id != expected_video_id { return Ok(false); }
    if !crate::ocr::evidence::valid_video_id(&current.video_id) { return Err("Invalid video id".into()); }
    let raw_path = raw_cache_path(data_dir, &current.video_id);
    if raw_path.exists() {
        let raw: RawCuesCache = serde_json::from_slice(&fs::read(raw_path).map_err(|error| error.to_string())?)
            .map_err(|error| error.to_string())?;
        if raw.partial { return Ok(false); }
    }
    for entry in fs::read_dir(data_dir.join("subtitles")).map_err(|error| error.to_string())? {
        let entry = entry.map_err(|error| error.to_string())?;
        let name = entry.file_name().to_string_lossy().to_string();
        if !name.ends_with(".json") || name.ends_with("_raw.json") { continue; }
        let raw = fs::read(entry.path()).map_err(|error| error.to_string())?;
        let document: Value = serde_json::from_slice(&raw).map_err(|error| error.to_string())?;
        if document.get("videoId").and_then(Value::as_str) != Some(&current.video_id) { continue; }
        let other: SubtitleBundle = serde_json::from_value(document).map_err(|error| error.to_string())?;
        if has_pending_ocr_review(&other) { return Ok(false); }
    }
    if has_pending_ocr_review(&current) { return Ok(false); }
    crate::ocr::evidence::delete_ocr_evidence(data_dir, &current.video_id)?;
    Ok(true)
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CoverageInterval { pub start_ms: u64, pub end_ms: u64 }

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SubtitleBundle {
    pub video_id: String,
    #[serde(default)] pub schema_version: u32,
    #[serde(default)] pub rev: u64,
    #[serde(default)] pub media_fingerprint: String,
    #[serde(default)] pub source_fp: String,
    #[serde(default)] pub config_fp: String,
    #[serde(default)] pub model_version: String,
    #[serde(default)] pub prompt_version: String,
    #[serde(default)] pub coverage: Vec<CoverageInterval>,
    #[serde(default)] pub raw_coverage: Vec<CoverageInterval>,
    #[serde(default)]
    pub title: String,
    pub target_lang: String,
    pub source: String, // "youtube-cc" | "whisper" | "hardsub-ocr" | "hardsub-ocr+whisper"
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub ocr_engine: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub hardsub_box: Option<crate::ocr::HardsubBox>,
    #[serde(default)]
    pub partial: bool,
    #[serde(default, skip_serializing_if = "BTreeMap::is_empty")]
    pub glossary: BTreeMap<String, String>,
    #[serde(default, skip_serializing_if = "BTreeMap::is_empty")]
    pub cast: BTreeMap<String, String>,
    #[serde(default, skip_serializing_if = "BTreeMap::is_empty")]
    pub speaker_overrides: BTreeMap<String, String>,
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub scene_note: String,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub signs: Vec<crate::ocr::SignCue>,
    #[serde(default)]
    pub ocr_review_history: Vec<Value>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub run_id: Option<String>,
    pub cues: Vec<SubtitleCue>,
}

impl SubtitleBundle {
    pub fn is_complete(&self) -> bool {
        !self.partial && !self.cues.is_empty() && self.cues.iter().all(|cue| cue.user_edited || matches!(cue.state, CueState::Final | CueState::Passthrough))
    }
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SubtitleSummary {
    pub file_name: String,
    pub video_id: String,
    pub title: String,
    pub target_lang: String,
    pub source: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub ocr_engine: Option<String>,
    pub line_count: usize,
    pub sign_count: usize,
    #[serde(default)]
    pub pending_sign_count: usize,
    pub mismatch_count: usize,
    pub duplicate_count: usize,
    pub noise_count: usize,
    pub reviewed_count: usize,
    pub size_bytes: u64,
    pub is_old_version: bool,
    pub is_draft: bool,
    pub complete: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub updated_at: Option<String>,
    pub backup_count: usize,
    pub backup_total_bytes: u64,
    pub backup_duplicate_count: usize,
}

fn cache_path(data_dir: &Path, video_id: &str, target_lang: &str) -> PathBuf {
    let safe_lang: String = target_lang
        .chars()
        .filter(|c| c.is_ascii_alphanumeric())
        .collect();
    data_dir
        .join("subtitles")
        .join(format!("{video_id}_{safe_lang}.json"))
}

fn raw_cache_path(data_dir: &Path, video_id: &str) -> PathBuf {
    data_dir
        .join("subtitles")
        .join(format!("{video_id}_raw.json"))
}

fn source_override_path(data_dir: &Path, video_id: &str) -> PathBuf {
    data_dir
        .join("subtitles")
        .join(format!("{video_id}_override.txt"))
}

pub(crate) fn write_source_override(data_dir: &Path, video_id: &str, mode: &str) {
    let p = source_override_path(data_dir, video_id);
    if let Some(parent) = p.parent() {
        let _ = fs::create_dir_all(parent);
    }
    let _ = fs::write(p, mode);
}

pub(crate) fn peek_source_override(data_dir: &Path, video_id: &str) -> Option<String> {
    fs::read_to_string(source_override_path(data_dir, video_id))
        .ok()
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty())
}

pub(crate) fn peek_raw_cache_source(data_dir: &Path, video_id: &str) -> Option<(String, bool)> {
    load_raw_cache(data_dir, video_id).map(|r| (r.source, r.partial))
}

fn take_source_override(data_dir: &Path, video_id: &str) -> Option<String> {
    let p = source_override_path(data_dir, video_id);
    let val = fs::read_to_string(&p).ok().map(|s| s.trim().to_string());
    let _ = fs::remove_file(&p);
    val.filter(|s| !s.is_empty())
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct RawCuesCache {
    #[serde(default)]
    schema_version: u32,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    media_fingerprint: Option<String>,
    source: String,
    #[serde(default)]
    ocr_engine: Option<String>,
    #[serde(default)]
    hardsub_box: Option<crate::ocr::HardsubBox>,
    #[serde(default)]
    signs: Vec<crate::ocr::SignCue>,
    #[serde(default)]
    partial: bool,
    #[serde(default)]
    completed_chunks: usize,
    #[serde(default)]
    total_chunks: usize,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    scanned_ms: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    total_duration_ms: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    run_id: Option<String>,
    #[serde(default, skip_serializing_if = "BTreeMap::is_empty")]
    segment_hints: BTreeMap<usize, Vec<String>>,
    cues: Vec<SubtitleCue>,
}

fn load_raw_cache(data_dir: &Path, video_id: &str) -> Option<RawCuesCache> {
    let raw = fs::read_to_string(raw_cache_path(data_dir, video_id)).ok()?;
    serde_json::from_str(&raw).ok()
}

fn load_raw_cache_for_media(data_dir: &Path, video_id: &str, fingerprint: &str) -> Option<RawCuesCache> {
    load_raw_cache(data_dir, video_id).filter(|cache| raw_cache_matches_media(cache, fingerprint))
}

fn raw_cache_matches_media(cache: &RawCuesCache, fingerprint: &str) -> bool {
    cache.media_fingerprint.as_deref().is_none_or(|stored| stored == fingerprint)
}

#[allow(clippy::too_many_arguments)]
static RAW_CACHE_LOCK: std::sync::Mutex<()> = std::sync::Mutex::new(());

#[allow(clippy::too_many_arguments)]
fn save_raw_cache_full(
    data_dir: &Path,
    video_id: &str,
    source: &str,
    ocr_engine: Option<String>,
    hardsub_box: Option<crate::ocr::HardsubBox>,
    signs: &[crate::ocr::SignCue],
    cues: &[SubtitleCue],
    partial: bool,
    completed_chunks: usize,
    total_chunks: usize,
    media_fingerprint: Option<&str>,
    scanned_ms: Option<u64>,
    total_duration_ms: Option<u64>,
    run_id: Option<&str>,
) -> Result<(), String> {
    save_raw_cache_full_with_hints(data_dir, video_id, source, ocr_engine, hardsub_box, signs, cues,
        partial, completed_chunks, total_chunks, media_fingerprint, scanned_ms, total_duration_ms, run_id, &BTreeMap::new())
}

#[allow(clippy::too_many_arguments)]
fn save_raw_cache_full_with_hints(
    data_dir: &Path,
    video_id: &str,
    source: &str,
    ocr_engine: Option<String>,
    hardsub_box: Option<crate::ocr::HardsubBox>,
    signs: &[crate::ocr::SignCue],
    cues: &[SubtitleCue],
    partial: bool,
    completed_chunks: usize,
    total_chunks: usize,
    media_fingerprint: Option<&str>,
    scanned_ms: Option<u64>,
    total_duration_ms: Option<u64>,
    run_id: Option<&str>,
    segment_hints: &BTreeMap<usize, Vec<String>>,
) -> Result<(), String> {
    let _guard = RAW_CACHE_LOCK.lock().map_err(|e| e.to_string())?;
    let path = raw_cache_path(data_dir, video_id);
    if let Some(parent) = path.parent() {
        fs::create_dir_all(parent).map_err(|e| e.to_string())?;
    }
    let cache = RawCuesCache {
        schema_version: 2,
        media_fingerprint: media_fingerprint.map(str::to_owned),
        source: source.to_string(),
        ocr_engine,
        hardsub_box,
        signs: signs.to_vec(),
        partial,
        completed_chunks,
        total_chunks,
        scanned_ms,
        total_duration_ms,
        run_id: run_id.map(str::to_owned),
        segment_hints: segment_hints.clone(),
        cues: cues.to_vec(),
    };
    let json = serde_json::to_vec_pretty(&cache).map_err(|e| e.to_string())?;
    atomic_cache_write(&path, &json)
}

fn save_raw_cache_ext(
    data_dir: &Path,
    video_id: &str,
    source: &str,
    ocr_engine: Option<String>,
    hardsub_box: Option<crate::ocr::HardsubBox>,
    signs: &[crate::ocr::SignCue],
    cues: &[SubtitleCue],
    partial: bool,
    completed_chunks: usize,
    total_chunks: usize,
    media_fingerprint: Option<&str>,
) -> Result<(), String> {
    save_raw_cache_full(
        data_dir,
        video_id,
        source,
        ocr_engine,
        hardsub_box,
        signs,
        cues,
        partial,
        completed_chunks,
        total_chunks,
        media_fingerprint,
        None,
        None,
        None,
    )
}

fn raw_cache_checkpoint(result: Result<(), String>) {
    if let Err(err) = result {
        eprintln!("[cache] raw cache write failed (cues kept in memory): {err}");
    }
}

fn save_raw_cache(
    data_dir: &Path,
    video_id: &str,
    source: &str,
    cues: &[SubtitleCue],
    partial: bool,
    completed_chunks: usize,
    total_chunks: usize,
) -> Result<(), String> {
    save_raw_cache_ext(
        data_dir,
        video_id,
        source,
        None,
        None,
        &[],
        cues,
        partial,
        completed_chunks,
        total_chunks,
        // ponytail: this legacy whisper helper has no media identity; thread it from the extraction session before enabling cache validation.
        None,
    )
}

fn list_chunk_audio(tmp_dir: &Path, is_cloud: bool) -> Vec<PathBuf> {
    let want_ext = if is_cloud { "mp3" } else { "wav" };
    let mut files: Vec<PathBuf> = fs::read_dir(tmp_dir)
        .ok()
        .into_iter()
        .flatten()
        .flatten()
        .map(|e| e.path())
        .filter(|p| p.extension().and_then(|e| e.to_str()) == Some(want_ext))
        .collect();
    files.sort();
    files
}

#[derive(Debug, Deserialize)]
struct CloudWhisperWord {
    start: f64,
    end: f64,
    #[serde(default)]
    #[allow(dead_code)]
    word: String,
}

#[derive(Debug, Deserialize)]
struct CloudWhisperSegment {
    start: f64,
    end: f64,
    text: String,
}

#[derive(Debug, Deserialize)]
struct CloudWhisperResponse {
    #[serde(default)]
    text: String,
    #[serde(default)]
    segments: Vec<CloudWhisperSegment>,
    #[serde(default)]
    words: Vec<CloudWhisperWord>,
    #[serde(default)]
    #[allow(dead_code)]
    language: Option<String>,
}

/// A missing confidence or speech evidence must not be treated as a reliable match.
#[derive(Debug, Clone, PartialEq)]
pub struct AudioLanguageDetection {
    pub language: String,
    pub confidence: Option<f64>,
    pub has_speech: bool,
    /// Both samples lacked transcript text; this does not prove silence.
    pub both_samples_without_speech: bool,
}

fn language_sample(duration: f64, retry: bool, is_livestream: bool) -> Option<(f64, f64)> {
    if !duration.is_finite() || duration <= 0.0 {
        return None;
    }
    let len = if duration < 60.0 {
        (duration * 0.8).min(25.0)
    } else {
        30.0
    };
    let start = if is_livestream {
        duration * if retry { 0.5 } else { 0.3 }
    } else if duration < 60.0 && !retry {
        (duration * 0.1).min(3.0)
    } else {
        duration * if retry { 0.5 } else { 0.15 }
    };
    Some((start, len.min(duration - start)))
}

fn parse_language_detection(json: &str, stderr: &str) -> Option<AudioLanguageDetection> {
    let value: Value = serde_json::from_str(json).unwrap_or(Value::Null);
    let valid_language = |s: &str| {
        let s = s.trim();
        ((2..=3).contains(&s.len()) && s.bytes().all(|b| b.is_ascii_alphabetic()))
            .then(|| s.to_ascii_lowercase())
    };
    let mut language = value
        .pointer("/result/language")
        .or_else(|| value.get("language"))
        .and_then(Value::as_str)
        .and_then(valid_language);
    let mut confidence = value
        .pointer("/result/language_probability")
        .or_else(|| value.get("language_probability"))
        .and_then(Value::as_f64)
        .filter(|p| (0.0..=1.0).contains(p));
    for line in stderr.lines() {
        let lower = line.to_ascii_lowercase();
        let Some(pos) = lower.find("auto-detected language:") else {
            continue;
        };
        let rest = line[pos + "auto-detected language:".len()..].trim();
        let stderr_language = rest.split_whitespace().next().and_then(valid_language);
        if language.is_none() {
            language = stderr_language.clone();
        }
        if confidence.is_none() && stderr_language == language {
            confidence = rest
                .split("(p = ")
                .nth(1)
                .and_then(|s| s.split(')').next())
                .and_then(|s| s.trim().parse::<f64>().ok())
                .filter(|p| (0.0..=1.0).contains(p));
        }
    }
    let has_speech = value
        .get("transcription")
        .and_then(Value::as_array)
        .is_some_and(|segments| {
            segments.iter().any(|s| {
                s.get("no_speech_prob")
                    .and_then(Value::as_f64)
                    .is_none_or(|p| p < 0.6)
                    && s.get("text")
                        .and_then(Value::as_str)
                        .is_some_and(|t| !t.trim().is_empty())
            })
        })
        || value
            .get("text")
            .and_then(Value::as_str)
            .is_some_and(|t| !t.trim().is_empty());
    Some(AudioLanguageDetection {
        language: language?,
        confidence,
        has_speech,
        both_samples_without_speech: false,
    })
}

fn has_explicit_no_speech(json: &str) -> bool {
    let Ok(value) = serde_json::from_str::<Value>(json) else { return false };
    let segments = value.get("transcription").or_else(|| value.get("segments")).and_then(Value::as_array);
    segments.is_some_and(|segments| !segments.is_empty() && segments.iter().all(|segment| {
        segment.get("no_speech_prob").and_then(Value::as_f64).is_some_and(|p| (0.6..=1.0).contains(&p))
    }))
}

/// Local Whisper probe. `duration_secs` must be the actual video duration.
/// Returns an uncertain result when Whisper omits confidence or speech evidence.
pub async fn detect_audio_language_30s(
    video_path: &Path,
    duration_secs: f64,
    is_livestream: bool,
    data_dir: &Path,
    bin_dir: &Path,
    config: &AppConfig,
) -> Result<Option<AudioLanguageDetection>, String> {
    let first_sample =
        language_sample(duration_secs, false, is_livestream).ok_or("Invalid video duration")?;
    let ffmpeg = find_binary("ffmpeg", bin_dir).ok_or("ffmpeg missing")?;
    let whisper = find_binary("whisper-cli", bin_dir).or_else(|| find_binary("whisper", bin_dir));
    let model_name = if config.whisper_model.is_empty() {
        "small"
    } else {
        &config.whisper_model
    };
    let model = whisper_model_path(data_dir, model_name);
    let local = whisper.filter(|_| model.is_file());
    struct TempDir(PathBuf);
    impl Drop for TempDir {
        fn drop(&mut self) {
            let _ = fs::remove_dir_all(&self.0);
        }
    }
    let dir = TempDir(std::env::temp_dir().join(format!("ytcs-language-{}", uuid::Uuid::new_v4())));
    fs::create_dir(&dir.0).map_err(|e| format!("Cannot create language probe directory: {e}"))?;
    let mut last: Option<AudioLanguageDetection> = None;
    let mut missing_speech = 0;
    let mut speech = None;
    for (index, (start, len)) in [
        first_sample,
        language_sample(duration_secs, true, is_livestream).unwrap(),
    ]
    .into_iter()
    .enumerate()
    {
        let wav = dir.0.join(format!("sample-{index}.wav"));
        let prefix = dir.0.join(format!("result-{index}"));
        let output = Command::new(&ffmpeg)
            .args(["-v", "error", "-ss", &start.to_string(), "-i"])
            .arg(video_path)
            .args([
                "-t",
                &len.to_string(),
                "-vn",
                "-ar",
                "16000",
                "-ac",
                "1",
                "-c:a",
                "pcm_s16le",
            ])
            .arg(&wav)
            .env("PATH", build_env_path(bin_dir))
            .output()
            .await
            .map_err(|e| format!("ffmpeg failed: {e}"))?;
        if !output.status.success() {
            return Err(format!(
                "ffmpeg failed: {}",
                String::from_utf8_lossy(&output.stderr)
            ));
        }
        let explicit_no_speech;
        let detection = if let Some(whisper) = &local {
            let output = Command::new(whisper)
                .arg("-m")
                .arg(&model)
                .args(["-l", "auto", "-f"])
                .arg(&wav)
                .arg("-oj")
                .arg("-of")
                .arg(&prefix)
                .env("PATH", build_env_path(bin_dir))
                .output()
                .await
                .map_err(|e| format!("whisper-cli failed: {e}"))?;
            if !output.status.success() {
                return Err(format!(
                    "whisper-cli failed: {}",
                    String::from_utf8_lossy(&output.stderr)
                ));
            }
            let json = fs::read_to_string(prefix.with_extension("json")).unwrap_or_default();
            explicit_no_speech = has_explicit_no_speech(&json);
            let evidence: Value = serde_json::from_str(&json).unwrap_or(Value::Null);
            if evidence
                .get("transcription")
                .and_then(Value::as_array)
                .is_none()
                && evidence.get("text").and_then(Value::as_str).is_none()
            {
                None
            } else {
                parse_language_detection(&json, &String::from_utf8_lossy(&output.stderr))
            }
        } else {
            let key = config.whisper_cloud_api_key.trim();
            if key.is_empty() {
                return Err("Whisper Cloud API Key is required for language detection".into());
            }
            let base = if config.whisper_cloud_base_url.trim().is_empty() {
                "https://api.groq.com/openai/v1"
            } else {
                config.whisper_cloud_base_url.trim().trim_end_matches('/')
            };
            let cloud_model = if config.whisper_cloud_model.trim().is_empty() {
                "whisper-large-v3-turbo"
            } else {
                config.whisper_cloud_model.trim()
            };
            let bytes = fs::read(&wav).map_err(|e| format!("Cannot read audio sample: {e}"))?;
            let part = reqwest::multipart::Part::bytes(bytes)
                .file_name("sample.wav")
                .mime_str("audio/wav")
                .map_err(|e| e.to_string())?;
            let form = reqwest::multipart::Form::new()
                .part("file", part)
                .text("model", cloud_model.to_string())
                .text("response_format", "verbose_json");
            let response = reqwest::Client::new()
                .post(format!("{base}/audio/transcriptions"))
                .bearer_auth(key)
                .multipart(form)
                .send()
                .await
                .map_err(|e| e.to_string())?;
            let status = response.status();
            let body = response.text().await.map_err(|e| e.to_string())?;
            if !status.is_success() {
                return Err(format!("Whisper Cloud HTTP {status}"));
            }
            explicit_no_speech = has_explicit_no_speech(&body);
            parse_language_detection(&body, "")
        };
        if explicit_no_speech && detection.as_ref().is_some_and(|d| !d.has_speech) {
            missing_speech += 1;
        }
        if detection.as_ref().is_some_and(|d| d.has_speech) && index == 0 {
            return Ok(detection);
        }
        if let (Some(previous), Some(current)) = (&last, &detection) {
            if previous.has_speech && current.has_speech && previous.language != current.language {
                return Ok(None);
            }
        }
        if detection.as_ref().is_some_and(|d| d.has_speech && d.confidence.is_some_and(|p| p >= 0.70)) {
            return Ok(detection);
        }
        if detection.as_ref().is_some_and(|d| d.has_speech) {
            speech = detection.clone();
        }
        if detection.is_some() {
            last = detection;
        }
    }
    if let Some(detection) = speech {
        return Ok(Some(detection));
    }
    if missing_speech != 2 {
        return Ok(None);
    }
    if let Some(detection) = &mut last {
        detection.both_samples_without_speech = true;
    }
    Ok(last)
}



pub async fn test_whisper_cloud_connection(config: &AppConfig) -> Result<String, String> {
    let base = if config.whisper_cloud_base_url.trim().is_empty() {
        "https://api.groq.com/openai/v1"
    } else {
        config.whisper_cloud_base_url.trim().trim_end_matches('/')
    };
    let key = config.whisper_cloud_api_key.trim();
    if key.is_empty() {
        return Err("Whisper Cloud API Key is required".to_string());
    }
    let endpoint = format!("{base}/models");
    let res = reqwest::Client::new()
        .get(&endpoint)
        .bearer_auth(key)
        .send()
        .await
        .map_err(|e| e.to_string())?;
    let status = res.status();
    if !status.is_success() {
        let body = res.text().await.unwrap_or_default();
        return Err(format!("HTTP {status}: {body}"));
    }
    let model = if config.whisper_cloud_model.trim().is_empty() {
        "whisper-large-v3-turbo"
    } else {
        config.whisper_cloud_model.trim()
    };
    Ok(format!("Connected ({model})"))
}

async fn transcribe_chunk_cloud(
    config: &AppConfig,
    chunk_path: &Path,
    whisper_lang: &str,
    offset_ms: u64,
) -> Result<Vec<SubtitleCue>, String> {
    let base = if config.whisper_cloud_base_url.trim().is_empty() {
        "https://api.groq.com/openai/v1"
    } else {
        config.whisper_cloud_base_url.trim().trim_end_matches('/')
    };
    let key = config.whisper_cloud_api_key.trim();
    if key.is_empty() {
        return Err("Whisper Cloud API Key is required (configure in AI & Translate)".to_string());
    }
    let model = if config.whisper_cloud_model.trim().is_empty() {
        "whisper-large-v3-turbo"
    } else {
        config.whisper_cloud_model.trim()
    };
    let bytes = fs::read(chunk_path).map_err(|e| format!("Failed to read audio chunk: {e}"))?;
    let file_name = chunk_path
        .file_name()
        .and_then(|n| n.to_str())
        .unwrap_or("chunk.mp3")
        .to_string();
    let endpoint = format!("{base}/audio/transcriptions");
    let client = reqwest::Client::new();
    let delays = [2000_u64, 4000, 8000];
    let mut last_err = String::new();

    for attempt in 0..=delays.len() {
        let part = reqwest::multipart::Part::bytes(bytes.clone())
            .file_name(file_name.clone())
            .mime_str("audio/mpeg")
            .map_err(|e| e.to_string())?;
        let mut form = reqwest::multipart::Form::new()
            .part("file", part)
            .text("model", model.to_string())
            .text("response_format", "verbose_json")
            .text("timestamp_granularities[]", "segment")
            .text("timestamp_granularities[]", "word");
        if !whisper_lang.is_empty() && whisper_lang != "auto" {
            form = form.text("language", whisper_lang.to_string());
        }

        let res = client
            .post(&endpoint)
            .bearer_auth(key)
            .multipart(form)
            .send()
            .await
            .map_err(|e| e.to_string())?;
        let status = res.status();
        let body = res.text().await.unwrap_or_default();
        if status.is_success() {
            let parsed: CloudWhisperResponse = serde_json::from_str(&body)
                .map_err(|e| format!("Invalid Whisper Cloud JSON: {e}"))?;
            let mut cues = Vec::new();
            for seg in parsed.segments {
                let text = seg.text.trim().to_string();
                if text.is_empty() {
                    continue;
                }
                let mut seg_start = seg.start.max(0.0);
                let mut seg_end = seg.end.max(seg_start + 0.2);
                if !parsed.words.is_empty() {
                    let seg_words: Vec<(f64, f64)> = parsed
                        .words
                        .iter()
                        .filter(|w| {
                            let mid = (w.start + w.end) * 0.5;
                            mid >= seg.start - 0.05 && mid <= seg.end + 0.05
                        })
                        .map(|w| (w.start.max(0.0), w.end.max(w.start)))
                        .collect();
                    if !seg_words.is_empty() {
                        // Split on internal gaps > 1.5s and keep the last dense spoken cluster
                        let mut cluster_start = seg_words[0].0;
                        let mut cluster_end = seg_words[0].1;
                        for win in seg_words.windows(2) {
                            if win[1].0 - win[0].1 > 1.5 {
                                cluster_start = win[1].0;
                            }
                            cluster_end = win[1].1;
                        }
                        seg_start = cluster_start.max(seg.start).max(0.0);
                        seg_end = cluster_end.min(seg.end).max(seg_start + 0.25);
                    }
                }
                let max_sec = estimate_max_cue_sec(&text);
                if seg_end - seg_start > max_sec + 1.0 {
                    seg_start = (seg_end - max_sec).max(seg_start);
                }
                let start_ms = offset_ms + (seg_start * 1000.0) as u64;
                let end_ms = offset_ms + (seg_end * 1000.0) as u64;
                cues.push(SubtitleCue {
                    state: Default::default(), user_edited: false, id: String::new(), version: 0,
                    start_ms,
                    end_ms,
                    original: text,
                    translated: String::new(),
                    speaker: None,
                    ocr_review: None,
                });
            }
            if cues.is_empty() && !parsed.text.trim().is_empty() {
                cues.push(SubtitleCue {
                    state: Default::default(), user_edited: false, id: String::new(), version: 0,
                    start_ms: offset_ms,
                    end_ms: offset_ms + 10_000,
                    original: parsed.text.trim().to_string(),
                    translated: String::new(),
                    speaker: None,
                    ocr_review: None,
                });
            }
            return Ok(cues);
        }

        last_err = format!("Whisper Cloud HTTP {status}: {body}");
        let retryable = status.as_u16() == 429 || status.as_u16() == 503;
        if retryable && attempt < delays.len() {
            tokio::time::sleep(std::time::Duration::from_millis(delays[attempt])).await;
            continue;
        }
        return Err(last_err);
    }
    Err(last_err)
}

fn parse_chunk_index(path: &Path) -> Option<usize> {
    path.file_stem()
        .and_then(|s| s.to_str())
        .and_then(|s| s.strip_prefix("chunk_"))
        .and_then(|s| s.parse::<usize>().ok())
}

const TRANSLATE_BATCH_SIZE: usize = 80;

#[derive(Debug, Clone, Serialize, Deserialize)]
struct IndexedSubtitleLine {
    i: usize,
    t: String,
}

#[derive(Default, Clone)]
struct TranslationMemory {
    glossary: Vec<(String, String)>,
    cast: BTreeMap<String, String>,
    scene_note: String,
    stream_unsupported: std::sync::Arc<std::sync::Mutex<std::collections::HashSet<String>>>,
}

impl TranslationMemory {
    fn from_bundle(bundle: &SubtitleBundle) -> Self {
        Self {
            glossary: bundle
                .glossary
                .iter()
                .map(|(k, v)| (k.clone(), v.clone()))
                .collect(),
            cast: bundle.cast.clone(),
            scene_note: bundle.scene_note.clone(),
            stream_unsupported: Default::default(),
        }
    }

    fn to_glossary_map(&self) -> BTreeMap<String, String> {
        self.glossary
            .iter()
            .map(|(k, v)| (k.clone(), v.clone()))
            .collect()
    }

    fn merge(&mut self, new_entries: BTreeMap<String, String>, new_scene: Option<String>) {
        self.merge_with_cast(new_entries, BTreeMap::new(), new_scene);
    }

    fn merge_with_cast(
        &mut self,
        new_entries: BTreeMap<String, String>,
        new_cast: BTreeMap<String, String>,
        new_scene: Option<String>,
    ) {
        for (k, v) in new_entries {
            let src = k.trim().to_string();
            let dst = v.trim().to_string();
            if src.is_empty() || dst.is_empty() {
                continue;
            }
            if let Some(existing) = self.glossary.iter_mut().find(|(s, _)| s == &src) {
                existing.1 = dst;
            } else if self.glossary.len() < 80 {
                self.glossary.push((src, dst));
            }
        }
        for (code, name) in new_cast {
            let c = normalize_cast_code(&code);
            let n = name.trim().to_string();
            if !c.is_empty() && !n.is_empty() && !self.cast.contains_key(&c) {
                self.cast.insert(c, n);
            }
        }
        if let Some(sc) = new_scene {
            let clean = sc.trim().to_string();
            if !clean.is_empty() {
                self.scene_note = clean;
            }
        }
    }
}

fn normalize_cast_code(raw: &str) -> String {
    let clean = raw
        .trim()
        .trim_start_matches('[')
        .trim_end_matches(']')
        .trim();
    if let Some((g, lbl)) = clean.split_once('·') {
        let g_l = g.trim().to_lowercase();
        let l = lbl.trim().to_uppercase();
        if g_l.starts_with("nam") || g_l == "m" {
            return format!("M:{l}");
        }
        if g_l.starts_with("nữ") || g_l.starts_with("nu") || g_l == "f" {
            return format!("F:{l}");
        }
    }
    if let Some((prefix, lbl)) = clean.split_once(':') {
        let p = prefix.trim().to_uppercase();
        let l = lbl.trim().to_uppercase();
        if matches!(p.as_str(), "M" | "F" | "U") && !l.is_empty() {
            return format!("{p}:{l}");
        }
    }
    String::new()
}

#[derive(Deserialize)]
struct BatchTranslationObj {
    #[serde(default)]
    lines: Vec<IndexedSubtitleLine>,
    #[serde(default)]
    glossary: BTreeMap<String, String>,
    #[serde(default)]
    cast: BTreeMap<String, String>,
    #[serde(default)]
    scene: Option<String>,
}

fn build_prev_context(translated_all: &[SubtitleCue], memory: &TranslationMemory) -> String {
    let mut parts: Vec<String> = Vec::new();
    if !memory.glossary.is_empty() {
        let g_lines: Vec<String> = memory
            .glossary
            .iter()
            .map(|(k, v)| format!("- {k} => {v}"))
            .collect();
        parts.push(format!(
            "Global Character & Term Glossary (keep strictly consistent across the whole video):\n{}",
            g_lines.join("\n")
        ));
    }
    if !memory.scene_note.is_empty() {
        parts.push(format!("Current Scene & Pronouns: {}", memory.scene_note));
    }
    if !translated_all.is_empty() {
        let tail_start = translated_all.len().saturating_sub(4);
        let pairs: Vec<String> = translated_all[tail_start..]
            .iter()
            .map(|c| format!("- \"{}\" => \"{}\"", c.original, c.translated))
            .collect();
        parts.push(format!(
            "Previous {} lines (match immediate dialogue flow; DO NOT include in output):\n{}",
            pairs.len(),
            pairs.join("\n")
        ));
    }
    if parts.is_empty() {
        String::new()
    } else {
        format!("\n{}\n", parts.join("\n\n"))
    }
}

fn strip_hallucination_punct(s: &str) -> &str {
    s.trim_matches(|c: char| {
        c.is_whitespace()
            || c.is_ascii_punctuation()
            || matches!(c, '。' | '，' | '？' | '！' | '…' | '、' | '·' | '～' | '—')
    })
}

fn collapse_char_stutter(s: &str) -> String {
    let chars: Vec<char> = s.chars().collect();
    let mut out = String::with_capacity(s.len());
    let mut i = 0;
    while i < chars.len() {
        let ch = chars[i];
        let mut j = i + 1;
        while j < chars.len() && chars[j] == ch {
            j += 1;
        }
        let run = j - i;
        if run >= 4 && ch.is_alphabetic() {
            // Collapse Whisper 4+ char stutter (e.g. "啊啊啊啊啊啊快十八号了" -> "啊快十八号了")
            out.push(ch);
        } else {
            for _ in 0..run {
                out.push(ch);
            }
        }
        i = j;
    }
    out
}

fn is_hallucination_token(s: &str) -> bool {
    let core = strip_hallucination_punct(s);
    if core.is_empty() {
        return true;
    }
    let char_cnt = core.chars().count();
    (char_cnt <= 3 && core.chars().all(|c| c.is_ascii_digit())) || char_cnt == 1
}

fn cleanup_whisper_cues(cues: &mut Vec<SubtitleCue>) {
    if cues.is_empty() {
        return;
    }
    cues.sort_by_key(|c| c.start_ms);
    let mut cleaned: Vec<SubtitleCue> = Vec::with_capacity(cues.len());
    for mut cur in cues.drain(..) {
        let collapsed = collapse_char_stutter(cur.original.trim());
        let cur_text = collapsed.trim();
        if cur_text.is_empty() || strip_hallucination_punct(cur_text).is_empty() {
            continue;
        }
        cur.original = cur_text.to_string();
        if let Some(prev) = cleaned.last_mut() {
            // Merge only true Whisper repetition glitches (overlapping timestamps or <250ms apart),
            // preserving genuine repeated dialogue like "không chịu đâu, không chịu đâu".
            if prev.original == cur.original
                && (cur.start_ms < prev.end_ms || cur.start_ms.saturating_sub(prev.start_ms) < 250)
            {
                prev.end_ms = prev.end_ms.max(cur.end_ms);
                continue;
            }
            if cur.start_ms < prev.end_ms {
                if cur.start_ms > prev.start_ms.saturating_add(120) {
                    prev.end_ms = cur.start_ms;
                } else {
                    cur.start_ms = prev.end_ms;
                }
            }
        }
        if cur.end_ms < cur.start_ms.saturating_add(150) {
            cur.end_ms = cur.start_ms.saturating_add(150);
        }
        cleaned.push(cur);
    }

    // Drop Whisper silence/music hallucination loops: >= 3 consecutive digit-only or 1-char cues (ignoring punctuation)
    let mut filtered: Vec<SubtitleCue> = Vec::with_capacity(cleaned.len());
    let mut i = 0;
    while i < cleaned.len() {
        if is_hallucination_token(&cleaned[i].original) {
            let core_i = strip_hallucination_punct(&cleaned[i].original);
            let i_digits = !core_i.is_empty() && core_i.chars().all(|c| c.is_ascii_digit());
            let mut j = i + 1;
            while j < cleaned.len() && is_hallucination_token(&cleaned[j].original) {
                let core_j = strip_hallucination_punct(&cleaned[j].original);
                let both_digits =
                    i_digits && !core_j.is_empty() && core_j.chars().all(|c| c.is_ascii_digit());
                if core_j == core_i || both_digits {
                    j += 1;
                } else {
                    break;
                }
            }
            if j - i >= 3 {
                i = j;
                continue;
            }
        }
        filtered.push(cleaned[i].clone());
        i += 1;
    }
    *cues = filtered;
}

fn contains_cjk_or_kana(s: &str) -> bool {
    s.chars().any(|c| {
        matches!(
            c as u32,
            0x4E00..=0x9FFF | 0x3400..=0x4DBF | 0x3040..=0x30FF | 0xAC00..=0xD7AF
        )
    })
}

fn batch_looks_chinese(items: &[IndexedSubtitleLine]) -> bool {
    let mut has_han = false;
    let mut has_kana = false;
    for item in items {
        let body = strip_speaker_hint_prefix(&item.t);
        for c in body.chars() {
            let code = c as u32;
            if matches!(code, 0x4E00..=0x9FFF | 0x3400..=0x4DBF) {
                has_han = true;
            } else if matches!(code, 0x3040..=0x30FF) {
                has_kana = true;
            }
        }
    }
    has_han && !has_kana
}

fn estimate_max_cue_sec(text: &str) -> f64 {
    let char_count = text.chars().filter(|c| !c.is_whitespace()).count();
    if contains_cjk_or_kana(text) {
        (char_count as f64 * 0.35 + 1.5).clamp(2.5, 9.0)
    } else {
        (char_count as f64 * 0.14 + 1.8).clamp(2.8, 9.0)
    }
}

fn target_allows_cjk(target_lang: &str) -> bool {
    let low = target_lang.to_lowercase();
    low.contains("chinese")
        || low.contains("japanese")
        || low.contains("korean")
        || low == "zh"
        || low == "ja"
        || low == "ko"
}

fn needs_translation_retry(original: &str, translated: &str, target_lang: &str) -> bool {
    let tr = translated.trim();
    if tr.is_empty() {
        return true;
    }
    if !target_allows_cjk(target_lang) && contains_cjk_or_kana(tr) {
        return true;
    }
    let orig = original.trim();
    if tr == orig && (contains_cjk_or_kana(orig) || orig.chars().count() > 4) {
        return true;
    }
    false
}

fn strip_speaker_hint_prefix(s: &str) -> String {
    let t = s.trim();
    if let Some(rest) = t.strip_prefix('[') {
        if let Some(end) = rest.find(']') {
            let tag = &rest[..end];
            if tag.starts_with("Nam") || tag.starts_with("Nữ") || tag.starts_with("Speaker") {
                return rest[end + 1..].trim().to_string();
            }
        }
    }
    t.to_string()
}

fn build_translation_prompt(
    cfg: &AppConfig,
    items: &[IndexedSubtitleLine],
    prev_context: &str,
    title: Option<&str>,
    strict_retry: bool,
    with_memory: bool,
) -> String {
    let title_ctx = title
        .filter(|t| !t.is_empty())
        .map(|t| format!(" for the video titled \"{}\"", t))
        .unwrap_or_default();
    let retry_note = if strict_retry {
        format!(
            " CRITICAL: Translate EVERY single line into {} — do NOT copy or leave source-language text.",
            cfg.target_lang
        )
    } else {
        String::new()
    };
    let output_rule = if with_memory {
        "4. Return ONLY a JSON object: {\"lines\":[{\"i\":0,\"t\":\"...\"},...],\"glossary\":{\"source_term\":\"translated_name\"},\"cast\":{\"M:A\":\"Character Name or Role\"},\"scene\":\"1-sentence current scene, active speakers & their relationship/pronouns\"}. In \"glossary\", ONLY include NEW character names, proper nouns, or ASR homophone aliases discovered in this batch (leave {} if none). In \"cast\", ONLY map speaker tags (like \"M:A\", \"F:B\") to their clear character name/role if identifiable in this batch (leave {} if none). Keep \"lines\" with exact same \"i\" indices; do NOT merge, split, or skip lines."
    } else {
        "4. Return ONLY a JSON array of objects with the exact same \"i\" indices and translated \"t\" strings: [{\"i\":0,\"t\":\"...\"}, ...]. Do NOT merge, split, or skip lines."
    };
    let asr_rule = if batch_looks_chinese(items) {
        "3. The source comes from speech recognition (ASR) and may contain Chinese homophone/tone errors: watch closely for kinship or politeness confusions (e.g., \"没事吧\" misheard for \"没事爸\" when speaking to a father/elder, polite \"您\" misheard as \"你\" with elders/staff/clients) and homophone character names (e.g. 陈默↔沉默, 风唇→丰唇, 不生字→不识字). ONLY convert a homophone into a character name from the Global Glossary when it acts as a person's name/vocative/subject (standing alone, called at start/end of line like \"沉默，过来\", or before a person-only verb like \"沉默张嘴\"); keep its literal meaning when used as a normal verb/adjective/state (e.g. \"他沉默了\")."
    } else {
        "3. The source comes from speech recognition (ASR) and may contain phonetic or homophone transcription errors. Use scene context and the Global Glossary to resolve misheard words or proper names naturally, only treating a homophone as a character's name when grammatically used as a name, vocative, or subject."
    };

    format!(
        "Translate these {} subtitle lines into natural, idiomatic {} for spoken movie/drama dialogue{}.\nRules:\n1. Use natural everyday spoken {} (avoid stiff literal or word-by-word translation). Prefer concise phrasing that fits natural dubbing cadence when possible without losing meaning or emotional nuance. Add natural punctuation ('?' for questions, '!' for exclamations/commands/calls, ',' for pauses) so TTS intonation sounds expressive, but do NOT force a trailing '.' on short incomplete fragments.\n2. Keep character names, relationships, and pronouns strictly consistent within each scene (never randomly switch romantic/peer pronouns mid-conversation), BUT immediately adapt address terms and pronouns when the scene shifts to parents/children, elders, bosses/subordinates, staff, or doctors/patients. Audio speaker hints like \"[Nữ · A]\" or \"[Nam · B]\" group voices by acoustic timbre only — two different characters of the same gender (such as a male lead and a father, elder, or boss) may share the same speaker tag! Always prioritize story/scene context (kinship, family/corporate setting, respectful cues) over a shared speaker tag when choosing pronouns, and NEVER include \"[...]\" tags in your translated output.\n{}\n{}{}{}\n\n{}",
        items.len(),
        cfg.target_lang,
        title_ctx,
        cfg.target_lang,
        asr_rule,
        output_rule,
        prev_context,
        retry_note,
        serde_json::to_string(items).unwrap_or_default()
    )
}

async fn translate_indexed_subset(
    cfg: &AppConfig,
    items: &[IndexedSubtitleLine],
    prev_context: &str,
    title: Option<&str>,
    strict_retry: bool,
    mut memory: Option<&mut TranslationMemory>,
    active_batch: Option<&ActiveBatchGuard>,
) -> Result<Vec<(usize, String)>, String> {
    let prompt = build_translation_prompt(
        cfg,
        items,
        prev_context,
        title,
        strict_retry,
        memory.is_some(),
    );
    let reply = match (active_batch, memory.as_deref_mut()) {
        (Some(batch), Some(memory)) => call_translation_stream(cfg, &prompt, batch, &memory.stream_unsupported, None).await?,
        _ => call_llm(cfg, &prompt).await?,
    };
    let trimmed = reply.trim();
    if let (Some(obj_start), Some(obj_end)) = (trimmed.find('{'), trimmed.rfind('}')) {
        let arr_start = trimmed.find('[');
        if arr_start.map(|a| obj_start < a).unwrap_or(true) {
            let slice = &trimmed[obj_start..=obj_end];
            if let Ok(parsed) = serde_json::from_str::<BatchTranslationObj>(slice) {
                if !parsed.lines.is_empty() {
                    if let Some(mem) = memory {
                        mem.merge_with_cast(parsed.glossary, parsed.cast, parsed.scene);
                    }
                    return Ok(parsed
                        .lines
                        .into_iter()
                        .filter_map(|it| {
                            let t = strip_speaker_hint_prefix(&it.t);
                            if t.is_empty() {
                                None
                            } else {
                                Some((it.i, t))
                            }
                        })
                        .collect());
                }
            }
        }
    }
    if let (Some(start), Some(end)) = (trimmed.find('['), trimmed.rfind(']')) {
        let slice = &trimmed[start..=end];
        if let Ok(parsed) = serde_json::from_str::<Vec<IndexedSubtitleLine>>(slice) {
            return Ok(parsed
                .into_iter()
                .filter_map(|it| {
                    let t = it.t.trim().to_string();
                    if t.is_empty() {
                        None
                    } else {
                        Some((it.i, t))
                    }
                })
                .collect());
        }
        if let Ok(arr) = serde_json::from_str::<Vec<String>>(slice) {
            if arr.len() == items.len() {
                return Ok(items
                    .iter()
                    .zip(arr.into_iter())
                    .filter_map(|(it, s)| {
                        let t = s.trim().to_string();
                        if t.is_empty() {
                            None
                        } else {
                            Some((it.i, t))
                        }
                    })
                    .collect());
            }
        }
    }
    Ok(Vec::new())
}

fn speaker_code_to_hint(code: &str) -> String {
    if let Some((prefix, label)) = code.split_once(':') {
        match prefix {
            "F" => format!("[Nữ · {label}]"),
            "M" => format!("[Nam · {label}]"),
            _ => format!("[Speaker {label}]"),
        }
    } else if !code.trim().is_empty() {
        format!("[Speaker {}]", code.trim())
    } else {
        String::new()
    }
}

async fn translate_batch_exact(
    cfg: &AppConfig,
    batch: &mut [SubtitleCue],
    prev_context: &str,
    title: Option<&str>,
    memory: &mut TranslationMemory,
    speaker_hints: Option<&[String]>,
    active_batch: &ActiveBatchGuard,
) -> Result<(), String> {
    let items: Vec<IndexedSubtitleLine> = batch
        .iter()
        .enumerate()
        .map(|(i, c)| {
            let fallback_hint;
            let hint = match speaker_hints.and_then(|h| h.get(i)).map(|s| s.as_str()) {
                Some(h) if !h.is_empty() => h,
                _ => {
                    fallback_hint = c
                        .speaker
                        .as_deref()
                        .map(speaker_code_to_hint)
                        .unwrap_or_default();
                    fallback_hint.as_str()
                }
            };
            let text = if hint.is_empty() {
                c.original.clone()
            } else {
                format!("{hint} {}", c.original)
            };
            IndexedSubtitleLine { i, t: text }
        })
        .collect();

    let pairs = match translate_indexed_subset(cfg, &items, prev_context, title, false, Some(memory), Some(active_batch)).await {
        Ok(pairs) => pairs,
        Err(_) => {
            active_batch.update(Vec::new());
            translate_indexed_subset(cfg, &items, prev_context, title, false, Some(memory), Some(active_batch)).await?
        }
    };
    for (idx, tr) in pairs {
        if idx < batch.len() {
            batch[idx].translated = tr;
        }
    }

    for round in 0..2 {
        let missing: Vec<IndexedSubtitleLine> = batch
            .iter()
            .enumerate()
            .filter(|(_, c)| needs_translation_retry(&c.original, &c.translated, &cfg.target_lang))
            .map(|(i, c)| IndexedSubtitleLine {
                i,
                t: c.original.clone(),
            })
            .collect();

        if missing.is_empty() {
            break;
        }
        let max_chunk = if round == 0 { 15 } else { 8 };
        let chunk_size = missing.len().min(max_chunk).max(1);
        for sub in missing.chunks(chunk_size) {
            if let Ok(pairs) =
                translate_indexed_subset(cfg, sub, prev_context, title, true, None, None).await
            {
                for (idx, tr) in pairs {
                    if idx < batch.len() && !tr.trim().is_empty() {
                        batch[idx].translated = tr;
                    }
                }
            }
        }
    }
    Ok(())
}

#[allow(clippy::too_many_arguments)]
async fn translate_cue_batches<F: Fn(TranslateEvent)>(
    cues: &mut [SubtitleCue],
    translated_all: &mut Vec<SubtitleCue>,
    data_dir: &Path,
    video_id: &str,
    title: &str,
    latest_cfg: &AppConfig,
    memory: &mut TranslationMemory,
    speaker_hints: Option<&[String]>,
    on_event: &F,
    progress: u8,
    total_duration_ms: Option<u64>,
    playhead_ms: Option<u64>,
    requests: &mut usize,
    active_run_id: Option<&str>,
) -> Result<bool, String> {
    let title_opt = (!title.trim().is_empty()).then_some(title);
    let playhead_idx = playhead_ms.map(|ms| playhead_cue_index(cues, ms as f64 / 1000.0)).unwrap_or(0);
    let mut pending: std::collections::VecDeque<_> = ordered_batch_ranges(cues.len(), playhead_idx).into();
    let mut planned_ms = playhead_ms.unwrap_or(0);
    let generation = Generation::default();
    while let Some(range) = pending.pop_front() {
        if let Some(current) = get_playhead(video_id) {
            if seek_requires_replan(planned_ms, Some(current)) {
                generation.bump(planned_ms as f64 / 1000.0, current as f64 / 1000.0);
                planned_ms = current;
                let states: Vec<_> = cues.iter().map(|c| if c.user_edited { CueState::Final } else { c.state }).collect();
                pending = plan_batches(&states, playhead_cue_index(cues, current as f64 / 1000.0), TRANSLATE_BATCH_SIZE, 40).into();
                continue;
            }
        }
        if !within_translation_quota(*requests, latest_cfg.translate_max_requests_per_video) {
            eprintln!("[translate] request quota reached for {video_id}; subtitles remain partial");
            return Ok(true);
        }
        *requests += 1;
        let batch_generation = generation.bump(0.0, 0.0);
        let batch = &mut cues[range.clone()];
        let before = batch.to_vec();
        let mut batch_memory = memory.clone();
        // ponytail: memory remains global; filter context to preceding cues when per-batch memory is available.
        let previous: Vec<_> = translated_all.iter().filter(|cue| cue.start_ms < batch[0].start_ms).cloned().collect();
        let prev_context = build_prev_context(&previous, memory);
        let hint_slice = speaker_hints.map(|all| {
            let start = range.start.min(all.len());
            let end = range.end.min(all.len());
            &all[start..end]
        });
        let _batch_guard = register_active_batch(video_id, &latest_cfg.target_lang, active_run_id, batch);
        translate_batch_exact(
            latest_cfg,
            batch,
            &prev_context,
            title_opt,
            &mut batch_memory,
            hint_slice,
            &_batch_guard,
        )
        .await?;
        if let Some(current) = get_playhead(video_id) {
            if seek_requires_replan(planned_ms, Some(current)) {
                generation.bump(planned_ms as f64 / 1000.0, current as f64 / 1000.0);
            }
        }
        if !generation.is_current(batch_generation) {
            batch.clone_from_slice(&before);
            pending.push_front(range);
            continue;
        }
        *memory = batch_memory;
        for cue in batch.iter_mut() {
            if cue.translated.trim().is_empty() {
                cue.state = CueState::Failed;
                cue.translated = cue.original.clone();
            } else { cue.state = CueState::Final; }
            translated_all.push(cue.clone());
        }
        translated_all.sort_by_key(|cue| cue.start_ms);
        let mut partial_bundle = SubtitleBundle {
            schema_version: 0, rev: 0, media_fingerprint: String::new(), source_fp: String::new(), config_fp: String::new(), model_version: String::new(), prompt_version: String::new(), coverage: Vec::new(), raw_coverage: Vec::new(),
            ocr_review_history: Vec::new(),
            video_id: video_id.to_string(),
            title: if title.trim().is_empty() {
                video_id.to_string()
            } else {
                title.to_string()
            },
            target_lang: latest_cfg.target_lang.clone(),
            source: "whisper".to_string(),
            ocr_engine: None,
            hardsub_box: None,
            partial: true,
            glossary: memory.to_glossary_map(),
            cast: memory.cast.clone(),
            speaker_overrides: BTreeMap::new(),
            scene_note: memory.scene_note.clone(),
            signs: Vec::new(),
            run_id: active_run_id.map(str::to_owned),
            cues: translated_all.clone(),
        };
        cache_checkpoint(data_dir, &mut partial_bundle);
        on_event(TranslateEvent::milestone(
            progress,
            "process",
            Some("translate"),
            "translation_complete",
            &translated_all,
            total_duration_ms,
        ));
    }
    Ok(false)
}

fn is_skipped_sign_translation(s: &str) -> bool {
    let clean = s.trim();
    clean.is_empty()
        || clean.eq_ignore_ascii_case("[skip]")
        || clean.eq_ignore_ascii_case("skip")
        || clean == "-"
}

/// Translates on-screen signs/character nameplates BEFORE dialogue cues so discovered character
/// names immediately populate `TranslationMemory.glossary`, while discarding background clutter.
async fn translate_signs_and_enrich_glossary(
    cfg: &AppConfig,
    signs: &mut Vec<crate::ocr::SignCue>,
    title: Option<&str>,
    memory: &mut TranslationMemory,
) -> Result<(), String> {
    let target_indices: Vec<usize> = signs
        .iter()
        .enumerate()
        .filter(|(_, s)| {
            s.review_status == crate::ocr::SignReviewStatus::Approved && s.translated.trim().is_empty()
        })
        .map(|(i, _)| i)
        .collect();
    if target_indices.is_empty() {
        return Ok(());
    }
    let title_ctx = title
        .filter(|t| !t.trim().is_empty())
        .map(|t| format!(" for the video titled \"{}\"", t))
        .unwrap_or_default();

    for idx_chunk in target_indices.chunks(35) {
        let items: Vec<IndexedSubtitleLine> = idx_chunk
            .iter()
            .enumerate()
            .map(|(i, &sign_idx)| IndexedSubtitleLine {
                i,
                t: signs[sign_idx].original.clone(),
            })
            .collect();

        let prompt = format!(
            "Below are {} on-screen text items extracted via OCR from video frames{}.\nRules:\n1. Translate ONLY story-relevant on-screen text into concise, natural {}: character nameplates/introductions (e.g. \"傅寒深 · 傅氏集团总裁\" -> \"Phó Hàn Thâm · Chủ tịch Tập đoàn Phó Thị\"), time/location cards (e.g. \"三年后\"), episode titles, phone messages, contracts, or letters.\n2. If an item is meaningless background clutter (street shop logos, clothing brands, car license plates, channel watermarks, random UI numbers, or garbled OCR fragments), set its \"t\" to \"[SKIP]\" so it can be reviewed.\n3. Add every discovered character name, title, or company/clan name into \"glossary\" so spoken dialogue uses exact consistent names.\n4. Return ONLY JSON: {{\"lines\":[{{\"i\":0,\"t\":\"...\"}}],\"glossary\":{{\"source_name\":\"translated_name\"}}}}\n\n{}",
            items.len(),
            title_ctx,
            cfg.target_lang,
            serde_json::to_string(&items).unwrap_or_default()
        );

        let reply = call_llm(cfg, &prompt).await?;
        let trimmed = reply.trim();
        if let (Some(obj_start), Some(obj_end)) = (trimmed.find('{'), trimmed.rfind('}')) {
            let slice = &trimmed[obj_start..=obj_end];
            if let Ok(parsed) = serde_json::from_str::<BatchTranslationObj>(slice) {
                memory.merge(parsed.glossary, parsed.scene);
                for it in parsed.lines {
                    if let Some(&sign_idx) = idx_chunk.get(it.i) {
                        signs[sign_idx].translated = it.t.trim().to_string();
                    }
                }
            }
        } else if let (Some(s), Some(e)) = (trimmed.find('['), trimmed.rfind(']')) {
            if let Ok(parsed) = serde_json::from_str::<Vec<IndexedSubtitleLine>>(&trimmed[s..=e]) {
                for it in parsed {
                    if let Some(&sign_idx) = idx_chunk.get(it.i) {
                        signs[sign_idx].translated = it.t.trim().to_string();
                    }
                }
            }
        }
    }

    // Never drop [SKIP] items permanently; demote them to Pending so the Owner can review/rescue them
    for &sign_idx in &target_indices {
        if is_skipped_sign_translation(&signs[sign_idx].translated) {
            signs[sign_idx].translated.clear();
            signs[sign_idx].review_status = crate::ocr::SignReviewStatus::Pending;
            if signs[sign_idx].note.is_empty() {
                signs[sign_idx].note = "AI gợi ý bỏ · Chờ duyệt".to_string();
            }
        }
    }
    Ok(())
}

/// Translates user-approved on-screen signs explicitly (never [SKIP]s them).
pub async fn translate_review_signs(
    data_dir: &Path,
    cfg: &AppConfig,
    file_name: &str,
    items_text: Vec<String>,
) -> Result<Vec<String>, String> {
    if items_text.is_empty() {
        return Ok(Vec::new());
    }
    if file_name.contains('/') || file_name.contains('\\') || file_name.contains("..") {
        return Err("Invalid file name".to_string());
    }
    let path = data_dir.join("subtitles").join(file_name);
    let title_ctx = fs::read_to_string(&path)
        .ok()
        .and_then(|raw| serde_json::from_str::<SubtitleBundle>(&raw).ok())
        .filter(|b| !b.title.trim().is_empty())
        .map(|b| format!(" for the video titled \"{}\"", b.title))
        .unwrap_or_default();

    let mut out = vec![String::new(); items_text.len()];
    for (base, chunk) in items_text.chunks(35).enumerate() {
        let offset = base * 35;
        let items: Vec<IndexedSubtitleLine> = chunk
            .iter()
            .enumerate()
            .map(|(i, text)| IndexedSubtitleLine {
                i,
                t: text.clone(),
            })
            .collect();
        let prompt = format!(
            "Translate all {} user-approved on-screen text items (signs, handwritten notes, plaques, location cards){} into concise, natural {}.\nDo NOT skip any item. Return ONLY JSON: {{\"lines\":[{{\"i\":0,\"t\":\"...\"}}]}}\n\n{}",
            items.len(),
            title_ctx,
            cfg.target_lang,
            serde_json::to_string(&items).unwrap_or_default()
        );
        let reply = call_llm(cfg, &prompt).await?;
        let trimmed = reply.trim();
        if let (Some(obj_start), Some(obj_end)) = (trimmed.find('{'), trimmed.rfind('}')) {
            if let Ok(parsed) = serde_json::from_str::<BatchTranslationObj>(&trimmed[obj_start..=obj_end]) {
                for it in parsed.lines {
                    if it.i < chunk.len() {
                        out[offset + it.i] = it.t.trim().to_string();
                    }
                }
            }
        } else if let (Some(s), Some(e)) = (trimmed.find('['), trimmed.rfind(']')) {
            if let Ok(parsed) = serde_json::from_str::<Vec<IndexedSubtitleLine>>(&trimmed[s..=e]) {
                for it in parsed {
                    if it.i < chunk.len() {
                        out[offset + it.i] = it.t.trim().to_string();
                    }
                }
            }
        }
    }
    Ok(out)
}

pub fn update_cached_subtitle_cast(
    data_dir: &Path,
    video_id: &str,
    target_lang: &str,
    cast: Option<BTreeMap<String, String>>,
    speaker_overrides: Option<BTreeMap<String, String>>,
) -> Result<SubtitleBundle, String> {
    let _guard = QUEUE_DECISIONS_LOCK
        .lock()
        .map_err(|error| error.to_string())?;
    let path = cache_path(data_dir, video_id, target_lang);
    let raw = fs::read(&path).map_err(|error| error.to_string())?;
    let mut document: Value = serde_json::from_slice(&raw).map_err(|error| error.to_string())?;
    let mut bundle: SubtitleBundle =
        serde_json::from_slice(&raw).map_err(|error| error.to_string())?;
    if let Some(new_cast) = cast {
        bundle.cast = new_cast
            .into_iter()
            .filter_map(|(k, v)| {
                let ck = k.trim().to_string();
                let cv = v.trim().to_string();
                if ck.is_empty() || cv.is_empty() {
                    None
                } else {
                    Some((ck, cv))
                }
            })
            .collect();
    }
    if let Some(new_ov) = speaker_overrides {
        bundle.speaker_overrides = new_ov
            .into_iter()
            .filter_map(|(k, v)| {
                let ck = k.trim().to_string();
                let cv = v.trim().to_string();
                if ck.is_empty() || cv.is_empty() {
                    None
                } else {
                    Some((ck, cv))
                }
            })
            .collect();
    }
    for (field, value) in [
        ("cast", &bundle.cast),
        ("speakerOverrides", &bundle.speaker_overrides),
    ] {
        if value.is_empty() {
            document
                .as_object_mut()
                .ok_or("Invalid cache")?
                .remove(field);
        } else {
            document[field] = serde_json::to_value(value).map_err(|error| error.to_string())?;
        }
    }
    bundle.rev = bundle.rev.checked_add(1).ok_or("Subtitle revision exhausted")?;
    document["rev"] = json!(bundle.rev);
    atomic_cache_write(
        &path,
        &serde_json::to_vec_pretty(&document).map_err(|error| error.to_string())?,
    )?;
    Ok(bundle)
}

fn migrate_cache(mut bundle: SubtitleBundle) -> SubtitleBundle {
    if bundle.schema_version < 2 {
        for cue in &mut bundle.cues {
            cue.state = if cue.user_edited { CueState::Final }
                else if bundle.source.ends_with("-target") { CueState::Passthrough }
                else { CueState::Final };
        }
        bundle.schema_version = 2;
    }
    refresh_coverage(&mut bundle);
    bundle
}

fn media_fingerprint(path: &Path, duration_ms: u64) -> Result<String, String> {
    use sha2::{Digest, Sha256};
    use std::io::{Read, Seek, SeekFrom};
    let mut file = fs::File::open(path).map_err(|e| e.to_string())?;
    let len = file.metadata().map_err(|e| e.to_string())?.len();
    let mut hash = Sha256::new();
    hash.update(len.to_le_bytes());
    hash.update(duration_ms.to_le_bytes());
    let mut buffer = vec![0u8; 1024 * 1024];
    let n = file.read(&mut buffer).map_err(|e| e.to_string())?;
    hash.update(&buffer[..n]);
    file.seek(SeekFrom::Start(len.saturating_sub(buffer.len() as u64))).map_err(|e| e.to_string())?;
    let n = file.read(&mut buffer).map_err(|e| e.to_string())?;
    hash.update(&buffer[..n]);
    Ok(format!("{:x}", hash.finalize()))
}

fn compute_media_fingerprint(path: Option<&Path>, video_id: &str, duration_ms: u64) -> Result<String, String> {
    match path {
        Some(path) => media_fingerprint(path, duration_ms),
        None => Ok(cache_token(format!("remote|{video_id}|{duration_ms}").as_bytes())),
    }
}

fn refresh_coverage(bundle: &mut SubtitleBundle) {
    let mut coverage: Vec<CoverageInterval> = Vec::new();
    for (i, cue) in bundle.cues.iter_mut().enumerate() {
        if cue.id.is_empty() { cue.id = cache_token(format!("{}|{}|{}", cue.start_ms, cue.original.trim(), i).as_bytes()); }
        if cue.user_edited || matches!(cue.state, CueState::Final | CueState::Tentative | CueState::Passthrough) {
            if let Some(last) = coverage.last_mut() {
                if cue.start_ms <= last.end_ms { last.end_ms = last.end_ms.max(cue.end_ms); continue; }
            }
            coverage.push(CoverageInterval { start_ms: cue.start_ms, end_ms: cue.end_ms });
        }
    }
    bundle.coverage = coverage;
    bundle.partial |= bundle.cues.iter().any(|c| !c.user_edited && !matches!(c.state, CueState::Final | CueState::Passthrough));
}

pub fn coverage_pct(bundle: &SubtitleBundle) -> u8 {
    if bundle.cues.is_empty() { return 0; }
    if bundle.is_complete() { return 100; }
    let start = bundle.cues.iter().map(|c| c.start_ms).min().unwrap();
    let end = bundle.cues.iter().map(|c| c.end_ms).max().unwrap();
    if end <= start { return 0; }
    let mut ranges: Vec<_> = bundle.coverage.iter().filter_map(|c| {
        let a = c.start_ms.max(start);
        let b = c.end_ms.min(end);
        (b > a).then_some((a, b))
    }).collect();
    ranges.sort_unstable();
    let mut covered = 0u64;
    let mut last = start;
    for (a, b) in ranges {
        covered += b.saturating_sub(a.max(last));
        last = last.max(b);
    }
    ((u128::from(covered) * 100) / u128::from(end - start)).min(100) as u8
}

pub fn load_cached_subtitles(
    data_dir: &Path,
    video_id: &str,
    target_lang: &str,
) -> Option<SubtitleBundle> {
    let raw = fs::read_to_string(cache_path(data_dir, video_id, target_lang)).ok()?;
    serde_json::from_str(&raw).ok().map(migrate_cache)
}

pub fn retry_failed_cues(data_dir: &Path, video_id: &str, target_lang: &str) -> Result<bool, String> {
    let _guard = QUEUE_DECISIONS_LOCK.lock().map_err(|e| e.to_string())?;
    let Some(mut bundle) = load_cached_subtitles(data_dir, video_id, target_lang) else { return Ok(false); };
    let ranges = failed_cue_ranges(&bundle.cues);
    if ranges.is_empty() { return Ok(false); }
    for range in ranges {
        for cue in &mut bundle.cues[range] {
            cue.state = CueState::Pending;
            cue.version = cue.version.checked_add(1).ok_or("Cue version exhausted")?;
        }
    }
    bundle.partial = true;
    bundle.rev = bundle.rev.checked_add(1).ok_or("Subtitle revision exhausted")?;
    refresh_coverage(&mut bundle);
    let data = serde_json::to_vec_pretty(&bundle).map_err(|e| e.to_string())?;
    atomic_cache_write(&cache_path(data_dir, video_id, target_lang), &data)?;
    Ok(true)
}

pub fn edit_cue(data_dir: &Path, video_id: &str, target_lang: &str, cue_id: &str, expected_rev: u64, translated: &str) -> Result<SubtitleBundle, String> {
    if translated.trim().is_empty() { return Err("Translation cannot be empty".into()); }
    let _guard = QUEUE_DECISIONS_LOCK.lock().map_err(|e| e.to_string())?;
    let mut bundle = load_cached_subtitles(data_dir, video_id, target_lang).ok_or("Subtitle cache not found")?;
    if bundle.rev != expected_rev { return Err("Subtitle cache changed; reload".into()); }
    let cue = bundle.cues.iter_mut().find(|cue| cue.id == cue_id).ok_or("Cue not found")?;
    cue.translated = translated.trim().to_string();
    cue.user_edited = true;
    cue.state = CueState::Final;
    cue.version = cue.version.checked_add(1).ok_or("Cue version exhausted")?;
    let path = cache_path(data_dir, video_id, target_lang);
    let raw = fs::read(&path).map_err(|e| e.to_string())?;
    let old: SubtitleBundle = serde_json::from_slice(&raw).map_err(|e| e.to_string())?;
    if old.schema_version < 2 {
        let backup = path.with_extension("v1.bak");
        if !backup.exists() { atomic_cache_write(&backup, &raw)?; }
    }
    bundle.rev = bundle.rev.checked_add(1).ok_or("Subtitle revision exhausted")?;
    refresh_coverage(&mut bundle);
    let data = serde_json::to_vec_pretty(&bundle).map_err(|e| e.to_string())?;
    atomic_cache_write(&path, &data)?;
    Ok(bundle)
}

fn save_cached_subtitles(data_dir: &Path, bundle: &mut SubtitleBundle) -> Result<(), String> {
    let _guard = QUEUE_DECISIONS_LOCK.lock().map_err(|e| e.to_string())?;
    save_cached_subtitles_locked(data_dir, bundle)
}

fn save_cached_subtitles_locked(data_dir: &Path, bundle: &mut SubtitleBundle) -> Result<(), String> {
    let path = cache_path(data_dir, &bundle.video_id, &bundle.target_lang);
    if let Some(parent) = path.parent() {
        fs::create_dir_all(parent).map_err(|e| e.to_string())?;
    }
    if let Ok(old_raw) = fs::read(&path) {
        if let Ok(old) = serde_json::from_slice::<SubtitleBundle>(&old_raw) {
            if old.schema_version < 2 {
                let backup = path.with_extension("v1.bak");
                if !backup.exists() { atomic_cache_write(&backup, &old_raw)?; }
            }
            bundle.rev = bundle.rev.max(old.rev);
            let changed_media = !old.media_fingerprint.is_empty() && !bundle.media_fingerprint.is_empty()
                && old.media_fingerprint != bundle.media_fingerprint;
            for old_cue in old.cues.iter().filter(|cue| cue.user_edited) {
                if changed_media {
                    if let Some(cue) = bundle.cues.iter_mut().find(|cue| cue.start_ms == old_cue.start_ms && cue.end_ms == old_cue.end_ms && cue.original == old_cue.original) {
                        cue.translated = old_cue.translated.clone();
                        cue.user_edited = true;
                        cue.state = old_cue.state.clone();
                        cue.version = old_cue.version;
                    }
                    continue;
                }
                if let Some(cue) = bundle.cues.iter_mut().find(|cue| !cue.id.is_empty() && cue.id == old_cue.id) {
                    *cue = old_cue.clone();
                } else {
                    let matches: Vec<_> = bundle.cues.iter().enumerate().filter(|(_, cue)| cue.start_ms == old_cue.start_ms && cue.end_ms == old_cue.end_ms).map(|(index, _)| index).collect();
                    if matches.len() != 1 { return Err("Cannot safely merge edited cue".into()); }
                    bundle.cues[matches[0]] = old_cue.clone();
                }
            }
        }
    }
    bundle.schema_version = 2;
    bundle.rev = bundle.rev.checked_add(1).ok_or("Subtitle revision exhausted")?;
    refresh_coverage(bundle);
    let json = serde_json::to_vec_pretty(bundle).map_err(|e| e.to_string())?;
    atomic_cache_write(&path, &json)
}

// ponytail: cache failures surface as eprintln! only; add a job-level warning once the
// job record/UI has a warnings channel.
fn cache_checkpoint(data_dir: &Path, bundle: &mut SubtitleBundle) {
    if let Err(err) = save_cached_subtitles(data_dir, bundle) {
        eprintln!(
            "[cache] subtitle cache write failed (translation kept in memory): {err}"
        );
    }
}

fn parse_timestamp_ms(ts: &str) -> Option<u64> {
    let clean = ts.trim().split_whitespace().next()?.replace(',', ".");
    let parts: Vec<&str> = clean.split(':').collect();
    let (h, m, s_ms) = match parts.len() {
        3 => (
            parts[0].parse::<u64>().ok()?,
            parts[1].parse::<u64>().ok()?,
            parts[2],
        ),
        2 => (0, parts[0].parse::<u64>().ok()?, parts[1]),
        _ => return None,
    };
    let (s_str, ms_str) = s_ms.split_once('.').unwrap_or((s_ms, "0"));
    let s = s_str.parse::<u64>().ok()?;
    let ms_padded = format!("{:0<3}", &ms_str[..ms_str.len().min(3)]);
    let ms = ms_padded.parse::<u64>().ok()?;
    Some((h * 3600 + m * 60 + s) * 1000 + ms)
}

fn strip_vtt_tags(line: &str) -> String {
    let mut out = String::with_capacity(line.len());
    let mut in_tag = false;
    for ch in line.chars() {
        match ch {
            '<' => in_tag = true,
            '>' => in_tag = false,
            _ if !in_tag => out.push(ch),
            _ => {}
        }
    }
    out.replace("&amp;", "&")
        .replace("&lt;", "<")
        .replace("&gt;", ">")
        .replace("&nbsp;", " ")
        .trim()
        .to_string()
}

fn parse_vtt_or_srt(content: &str) -> Vec<SubtitleCue> {
    let mut cues: Vec<SubtitleCue> = Vec::new();
    let normalized = content.replace("\r\n", "\n");
    for block in normalized.split("\n\n") {
        let lines: Vec<&str> = block
            .lines()
            .map(|l| l.trim())
            .filter(|l| !l.is_empty())
            .collect();
        let Some(arrow_idx) = lines.iter().position(|l| l.contains("-->")) else {
            continue;
        };
        let timing = lines[arrow_idx];
        let Some((lhs, rhs)) = timing.split_once("-->") else {
            continue;
        };
        let (Some(start_ms), Some(end_ms)) = (parse_timestamp_ms(lhs), parse_timestamp_ms(rhs))
        else {
            continue;
        };
        let text = lines[arrow_idx + 1..]
            .iter()
            .map(|l| strip_vtt_tags(l))
            .filter(|l| !l.is_empty())
            .collect::<Vec<_>>()
            .join(" ");
        if text.is_empty() {
            continue;
        }
        // Deduplicate rolling YouTube auto-caption repeats
        if let Some(prev) = cues.last_mut() {
            if prev.original == text && start_ms <= prev.end_ms + 300 {
                prev.end_ms = prev.end_ms.max(end_ms);
                continue;
            }
        }
        cues.push(SubtitleCue {
            state: Default::default(), user_edited: false, id: String::new(), version: 0,
            start_ms,
            end_ms: end_ms.max(start_ms + 500),
            original: text,
            translated: String::new(),
            speaker: None,
            ocr_review: None,
        });
    }
    cues
}

fn is_suspicious_whisper_cue(cue: &SubtitleCue) -> bool {
    let dur_ms = cue.end_ms.saturating_sub(cue.start_ms);
    let chars = cue.original.trim().chars().count();
    dur_ms >= 15_000 && chars <= 8
}

fn find_hallucination_ranges(cues: &[SubtitleCue]) -> Vec<(usize, usize)> {
    let mut ranges = Vec::new();
    let mut i = 0usize;
    while i < cues.len() {
        let mut j = i + 1;
        while j < cues.len() && cues[j].original.trim() == cues[i].original.trim() {
            j += 1;
        }
        if j - i >= 3 {
            ranges.push((i, j));
            i = j;
            continue;
        }
        if is_suspicious_whisper_cue(&cues[i]) {
            let mut k = i + 1;
            while k < cues.len() && is_suspicious_whisper_cue(&cues[k]) {
                k += 1;
            }
            if k - i >= 2 {
                ranges.push((i, k));
                i = k;
                continue;
            }
        }
        i += 1;
    }
    ranges
}

async fn repair_whisper_chunk_cues(
    cues: Vec<SubtitleCue>,
    chunk_wav: &Path,
    offset_ms: u64,
    tmp_dir: &Path,
    idx: usize,
    whisper: &Path,
    ffmpeg: &Path,
    model_path: &Path,
    whisper_lang: &str,
    bin_dir: &Path,
) -> Vec<SubtitleCue> {
    let bad_ranges = find_hallucination_ranges(&cues);
    if bad_ranges.is_empty() {
        return cues;
    }

    let mut out: Vec<SubtitleCue> = Vec::with_capacity(cues.len());
    let mut cursor = 0usize;

    for (r_idx, (start_i, end_i)) in bad_ranges.into_iter().enumerate() {
        out.extend_from_slice(&cues[cursor..start_i]);

        let rel_start_ms = cues[start_i].start_ms.saturating_sub(offset_ms);
        let rel_end_ms = cues[end_i - 1].end_ms.saturating_sub(offset_ms);
        let dur_ms = rel_end_ms.saturating_sub(rel_start_ms);

        let mut repaired: Vec<SubtitleCue> = Vec::new();
        if dur_ms >= 2000 && dur_ms <= 900_000 {
            let clip_wav = tmp_dir.join(format!("repair_{idx}_{r_idx}.wav"));
            let start_s = format!("{:.3}", rel_start_ms as f64 / 1000.0);
            let dur_s = format!("{:.3}", dur_ms as f64 / 1000.0);
            let ff_ok = Command::new(ffmpeg)
                .args([
                    "-y",
                    "-ss",
                    &start_s,
                    "-t",
                    &dur_s,
                    "-i",
                    &chunk_wav.to_string_lossy(),
                    "-af",
                    "highpass=f=120,loudnorm",
                    "-ar",
                    "16000",
                    "-ac",
                    "1",
                    &clip_wav.to_string_lossy(),
                ])
                .env("PATH", build_env_path(bin_dir))
                .output()
                .await
                .map(|o| o.status.success())
                .unwrap_or(false);

            if ff_ok && clip_wav.is_file() {
                let rep_prefix = tmp_dir.join(format!("repair_out_{idx}_{r_idx}"));
                let wh_ok = Command::new(whisper)
                    .args([
                        "-m",
                        &model_path.to_string_lossy(),
                        "-l",
                        whisper_lang,
                        "-mc",
                        "0",
                        "-bs",
                        "5",
                        "-et",
                        "2.4",
                        "-f",
                        &clip_wav.to_string_lossy(),
                        "-osrt",
                        "-of",
                        &rep_prefix.to_string_lossy(),
                    ])
                    .env("PATH", build_env_path(bin_dir))
                    .output()
                    .await
                    .map(|o| o.status.success())
                    .unwrap_or(false);
                let _ = fs::remove_file(&clip_wav);
                let rep_srt = tmp_dir.join(format!("repair_out_{idx}_{r_idx}.srt"));
                if wh_ok && rep_srt.is_file() {
                    let raw = fs::read_to_string(&rep_srt).unwrap_or_default();
                    let _ = fs::remove_file(&rep_srt);
                    for mut c in parse_vtt_or_srt(&raw) {
                        c.start_ms += offset_ms + rel_start_ms;
                        c.end_ms += offset_ms + rel_start_ms;
                        repaired.push(c);
                    }
                }
            }
        }

        if !find_hallucination_ranges(&repaired).is_empty() {
            if let Some(first) = cues.get(start_i) {
                out.push(first.clone());
            }
        } else if !repaired.is_empty() {
            out.extend(repaired);
        } else if let Some(first) = cues.get(start_i) {
            out.push(first.clone());
        }

        cursor = end_i;
    }

    out.extend_from_slice(&cues[cursor..]);
    out
}

struct ExtractedRawBundle {
    source: String,
    ocr_engine: Option<String>,
    hardsub_box: Option<crate::ocr::HardsubBox>,
    cues: Vec<SubtitleCue>,
    signs: Vec<crate::ocr::SignCue>,
    memory: TranslationMemory,
}

fn find_segment_speech_gaps(
    cues: &[SubtitleCue],
    seg_start_ms: u64,
    seg_end_ms: u64,
) -> Vec<(u64, u64)> {
    const MIN_GAP_MS: u64 = 8_000;
    let mut gaps = Vec::new();
    let mut prev_end = seg_start_ms;
    for c in cues {
        if c.start_ms > prev_end + MIN_GAP_MS {
            gaps.push((prev_end + 150, c.start_ms - 150));
        }
        prev_end = prev_end.max(c.end_ms);
    }
    if seg_end_ms > prev_end + MIN_GAP_MS {
        gaps.push((prev_end + 150, seg_end_ms - 150));
    }
    gaps
}

fn select_audio_gaps(
    gaps: &[(u64, u64)],
    offset_ms: u64,
    scores: Option<&[crate::yamnet::YamnetFrameScore]>,
    pcm: Option<&[i16]>,
    budget_ms: u64,
) -> Vec<(u64, u64)> {
    let mut remaining = budget_ms;
    let mut selected = Vec::new();
    for &(start, end) in gaps {
        let rel_start = start.saturating_sub(offset_ms) as usize;
        let rel_end = end.saturating_sub(offset_ms) as usize;
        let has_audio = if let Some(frames) = scores.filter(|frames| !frames.is_empty()) {
            let first = (rel_start / 480).min(frames.len());
            let last = (rel_end / 480).min(frames.len());
            first == last
                || frames[first..last]
                    .iter()
                    .filter(|frame| frame.male + frame.female >= 0.22)
                    .count()
                    >= 5
        } else if let Some(samples) = pcm {
            let first = (rel_start * 16).min(samples.len());
            let last = (rel_end * 16).min(samples.len());
            first == last
                || samples[first..last]
                    .chunks(1600)
                    .filter(|frame| {
                        frame
                            .iter()
                            .map(|sample| (*sample as f64).powi(2))
                            .sum::<f64>()
                            / frame.len() as f64
                            >= 164.0_f64.powi(2)
                    })
                    .count()
                    >= 5
        } else {
            true
        };
        if has_audio && remaining >= 2_500 {
            let selected_end = end.min(start.saturating_add(remaining));
            selected.push((start, selected_end));
            remaining -= selected_end - start;
        }
    }
    selected
}

fn filter_gap_cues(cues: &mut Vec<SubtitleCue>, ocr: &[SubtitleCue]) {
    let han = ocr
        .iter()
        .flat_map(|c| c.original.chars())
        .filter(|c| matches!(*c as u32, 0x3400..=0x9fff))
        .count();
    let is_hangul =
        |c: char| matches!(c as u32, 0x1100..=0x11ff | 0x3130..=0x318f | 0xac00..=0xd7af);
    let hangul = ocr
        .iter()
        .flat_map(|c| c.original.chars())
        .filter(|c| is_hangul(*c))
        .count();
    let normalize = |text: &str| {
        text.chars()
            .filter(|c| c.is_alphanumeric())
            .flat_map(char::to_lowercase)
            .collect::<String>()
    };
    cues.retain(|cue| {
        let text = normalize(&cue.original);
        let foreign_hangul =
            han >= 20 && hangul == 0 && !text.is_empty() && text.chars().all(is_hangul);
        !text.is_empty()
            && !foreign_hangul
            && !(han >= 20 && matches!(text.as_str(), "thanksforwatching" | "thankyouforwatching"))
    });
    for ocr_cue in ocr {
        let target: Vec<char> = normalize(&ocr_cue.original).chars().collect();
        if target.len() < 4 {
            continue;
        }
        for end in (0..cues.len()).rev() {
            if cues[end].end_ms > ocr_cue.start_ms || ocr_cue.start_ms - cues[end].end_ms > 500 {
                continue;
            }
            let mut start = end;
            while start > 0 && cues[start].start_ms.saturating_sub(cues[start - 1].end_ms) <= 500 {
                start -= 1;
            }
            let candidate: Vec<char> = cues[start..=end]
                .iter()
                .flat_map(|c| normalize(&c.original).chars().collect::<Vec<_>>())
                .collect();
            if candidate.len() >= 4
                && candidate.len() <= target.len()
                && target.windows(candidate.len()).any(|window| {
                    window
                        .iter()
                        .zip(&candidate)
                        .filter(|(a, b)| a != b)
                        .count()
                        <= usize::from(candidate.len() >= 6)
                })
            {
                cues.drain(start..=end);
                break;
            }
        }
    }
}

fn gap_fill_result<T: Default>(result: Result<T, String>, failure: &mut Option<String>, context: &str) -> T {
    result.unwrap_or_else(|err| {
        failure.get_or_insert_with(|| format!("Whisper gap-fill {context}: {err}"));
        T::default()
    })
}

#[allow(clippy::too_many_arguments)]
async fn postprocess_ocr_segment_audio(
    data_dir: &Path,
    bin_dir: &Path,
    config: &AppConfig,
    ffmpeg: &Path,
    audio_source: &Path,
    tmp_dir: &Path,
    seg_idx: usize,
    seg_start_sec: f64,
    seg_len_sec: f64,
    seg_cues: &mut Vec<SubtitleCue>,
    speaker_tracker: &mut crate::diarize::SpeakerTracker,
    yamnet_session: &std::sync::Arc<std::sync::Mutex<Option<ort::session::Session>>>,
    gap_failure: &mut Option<String>,
) -> (Option<Vec<String>>, bool) {
    let seg_offset_ms = (seg_start_sec * 1000.0).round() as u64;
    let seg_end_ms = ((seg_start_sec + seg_len_sec) * 1000.0).round() as u64;
    let want_diarize = config.use_speaker_diarization;
    let gaps = if config.ocr_gap_fill_whisper && config.use_whisper_fallback {
        find_segment_speech_gaps(seg_cues, seg_offset_ms, seg_end_ms)
    } else {
        Vec::new()
    };

    if (!want_diarize || seg_cues.is_empty()) && gaps.is_empty() {
        return (None, false);
    }

    let seg_wav = tmp_dir.join(format!("ocr_seg_audio_{seg_idx:03}.wav"));
    let ok = Command::new(ffmpeg)
        .args([
            "-y",
            "-ss",
            &format!("{seg_start_sec:.2}"),
            "-t",
            &format!("{seg_len_sec:.2}"),
            "-i",
            &audio_source.to_string_lossy(),
            "-vn",
            "-ar",
            "16000",
            "-ac",
            "1",
            &seg_wav.to_string_lossy(),
        ])
        .output()
        .await
        .map(|o| o.status.success())
        .unwrap_or(false);

    if !ok || !seg_wav.is_file() {
        if !gaps.is_empty() {
            gap_failure.get_or_insert_with(|| format!("Whisper gap-fill segment {seg_idx}: audio extraction failed"));
        }
        return (None, false);
    }

    let yamnet_scores = if crate::yamnet::is_yamnet_installed(data_dir)
        || (want_diarize && crate::yamnet::ensure_yamnet_model(data_dir).await.is_ok())
    {
        let d_dir = data_dir.to_path_buf();
        let w_path = seg_wav.clone();
        let ys_arc = yamnet_session.clone();
        tokio::task::spawn_blocking(move || -> Option<Vec<crate::yamnet::YamnetFrameScore>> {
            let mut reader = hound::WavReader::open(&w_path).ok()?;
            let pcm: Vec<f32> = reader
                .samples::<i16>()
                .filter_map(Result::ok)
                .map(|s| s as f32 / 32768.0)
                .collect();
            let mut guard = ys_arc.lock().unwrap_or_else(|e| e.into_inner());
            if guard.is_none() {
                *guard = crate::yamnet::load_yamnet_session(&d_dir).ok();
            }
            let sess = guard.as_mut()?;
            crate::yamnet::analyze_pcm_gender_frames_with_session(sess, &pcm).ok()
        })
        .await
        .ok()
        .flatten()
    } else {
        None
    };

    let pcm = if yamnet_scores
        .as_ref()
        .map_or(true, |scores| scores.is_empty())
        && !gaps.is_empty()
    {
        hound::WavReader::open(&seg_wav)
            .ok()
            .and_then(|mut reader| reader.samples::<i16>().collect::<Result<Vec<_>, _>>().ok())
    } else {
        None
    };
    let budget_ms = std::env::var("YTCS_GAP_FILL_MAX_SECONDS_PER_SEGMENT")
        .ok()
        .and_then(|value| value.parse::<u64>().ok())
        .map(|seconds| seconds.saturating_mul(1000))
        .unwrap_or(seg_end_ms.saturating_sub(seg_offset_ms));
    let selected_gaps = select_audio_gaps(
        &gaps,
        seg_offset_ms,
        yamnet_scores.as_deref(),
        pcm.as_deref(),
        budget_ms,
    );
    if !gaps.is_empty() {
        let duration_ms: u64 = selected_gaps.iter().map(|(start, end)| end - start).sum();
        eprintln!("[gap-fill] segment {seg_idx}: {} candidates, {} selected, {:.1}s audio; cloud billing and latency depend on provider", gaps.len(), selected_gaps.len(), duration_ms as f64 / 1000.0);
    }
    let mut used_gap_fill = false;
    if !gaps.is_empty() {
        let is_cloud =
            config.whisper_mode == "cloud" && !config.whisper_cloud_api_key.trim().is_empty();
        let local_whisper =
            find_binary("whisper-cli", bin_dir).or_else(|| find_binary("whisper", bin_dir));
        let model_name = if config.whisper_model.is_empty() {
            "small"
        } else {
            config.whisper_model.as_str()
        };
        let model_path = whisper_model_path(data_dir, model_name);
        let can_whisper = is_cloud || (local_whisper.is_some() && model_path.is_file());

        if can_whisper {
            let whisper_lang = if config.whisper_language.trim().is_empty() {
                "auto"
            } else {
                config.whisper_language.trim()
            };
            for (g_idx, (g_start, g_end)) in selected_gaps.iter().enumerate() {
                let rel_start_ms = g_start.saturating_sub(seg_offset_ms);
                let dur_sec = ((*g_end - *g_start) as f64) / 1000.0;
                if dur_sec < 2.5 {
                    continue;
                }
                let ext = if is_cloud { "mp3" } else { "wav" };
                let slice_path = tmp_dir.join(format!("gap_{seg_idx:03}_{g_idx:02}.{ext}"));
                let mut ff_args = vec![
                    "-y".to_string(),
                    "-ss".to_string(),
                    format!("{:.2}", (rel_start_ms as f64) / 1000.0),
                    "-t".to_string(),
                    format!("{dur_sec:.2}"),
                    "-i".to_string(),
                    seg_wav.to_string_lossy().to_string(),
                    "-ar".to_string(),
                    "16000".to_string(),
                    "-ac".to_string(),
                    "1".to_string(),
                ];
                if is_cloud {
                    ff_args.extend(["-b:a".to_string(), "48k".to_string()]);
                }
                ff_args.push(slice_path.to_string_lossy().to_string());
                let slice_ok = Command::new(ffmpeg)
                    .args(&ff_args)
                    .output()
                    .await
                    .map(|o| o.status.success())
                    .unwrap_or(false);
                if !slice_ok || !slice_path.is_file() {
                    gap_failure.get_or_insert_with(|| format!("Whisper gap-fill segment {seg_idx} gap {g_idx}: audio slicing failed"));
                    let _ = fs::remove_file(&slice_path);
                    continue;
                }

                let mut gap_cues = if is_cloud {
                    gap_fill_result(
                        transcribe_chunk_cloud(config, &slice_path, whisper_lang, *g_start).await,
                        gap_failure,
                        &format!("segment {seg_idx} gap {g_idx}"),
                    )
                } else if let Some(ref wh_bin) = local_whisper {
                    let out_pref = tmp_dir.join(format!("gap_out_{seg_idx:03}_{g_idx:02}"));
                    let output = Command::new(wh_bin)
                        .args([
                            "-m",
                            &model_path.to_string_lossy(),
                            "-l",
                            whisper_lang,
                            "-mc",
                            "0",
                            "-bs",
                            "1",
                            "-f",
                            &slice_path.to_string_lossy(),
                            "-osrt",
                            "-of",
                            &out_pref.to_string_lossy(),
                        ])
                        .env("PATH", build_env_path(bin_dir))
                        .output()
                        .await;
                    let srt_file = tmp_dir.join(format!("gap_out_{seg_idx:03}_{g_idx:02}.srt"));
                    let raw_srt = match output {
                        Ok(output) if output.status.success() => match fs::read_to_string(&srt_file) {
                            Ok(srt) => srt,
                            Err(err) => {
                                gap_failure.get_or_insert_with(|| format!("Whisper gap-fill segment {seg_idx} gap {g_idx}: cannot read transcription: {err}"));
                                String::new()
                            }
                        },
                        Ok(output) => {
                            gap_failure.get_or_insert_with(|| format!("Whisper gap-fill segment {seg_idx} gap {g_idx}: Whisper exited with {}", output.status));
                            String::new()
                        }
                        Err(err) => {
                            gap_failure.get_or_insert_with(|| format!("Whisper gap-fill segment {seg_idx} gap {g_idx}: Whisper failed to start: {err}"));
                            String::new()
                        }
                    };
                    let _ = fs::remove_file(&srt_file);
                    parse_vtt_or_srt(&raw_srt)
                        .into_iter()
                        .map(|mut c| {
                            c.start_ms += *g_start;
                            c.end_ms = (c.end_ms + *g_start).min(*g_end);
                            c
                        })
                        .collect()
                } else {
                    Vec::new()
                };
                let _ = fs::remove_file(&slice_path);
                cleanup_whisper_cues(&mut gap_cues);
                filter_gap_cues(&mut gap_cues, seg_cues);
                eprintln!(
                    "[gap-fill] segment {seg_idx} gap {g_idx}: {} cues added",
                    gap_cues.len()
                );
                if !gap_cues.is_empty() {
                    used_gap_fill = true;
                    seg_cues.extend(gap_cues);
                }
            }
            if used_gap_fill {
                seg_cues.sort_by_key(|c| c.start_ms);
            }
        } else if !selected_gaps.is_empty() {
            gap_failure.get_or_insert_with(|| format!("Whisper gap-fill segment {seg_idx}: executable, model, or cloud credentials unavailable"));
        }
    }

    let speaker_hints = if want_diarize
        && !seg_cues.is_empty()
        && crate::diarize::ensure_wespeaker_model(data_dir)
            .await
            .is_ok()
    {
        match speaker_tracker.diarize_chunk_with_yamnet(
            data_dir,
            &seg_wav,
            seg_offset_ms,
            seg_cues,
            yamnet_scores.as_deref(),
        ) {
            Ok(pairs) => {
                let mut hints = Vec::with_capacity(pairs.len());
                for (i, (hint, code)) in pairs.into_iter().enumerate() {
                    if i < seg_cues.len() {
                        seg_cues[i].speaker = code;
                    }
                    hints.push(hint);
                }
                Some(hints)
            }
            Err(_) => None,
        }
    } else {
        None
    };

    let _ = fs::remove_file(&seg_wav);
    (speaker_hints, used_gap_fill)
}

/// Normalizes cue text for checkpoint deduplication (trim, collapse whitespace, lowercase).
fn normalize_checkpoint_text(s: &str) -> String {
    s.split_whitespace()
        .collect::<Vec<_>>()
        .join(" ")
        .to_lowercase()
}

/// Deduplicates a cue list in-place while preserving chronological order and keeping
/// translated text / OCR review metadata when duplicates collide.
pub fn dedupe_checkpoint_cues(cues: &mut Vec<SubtitleCue>) {
    let mut out: Vec<SubtitleCue> = Vec::with_capacity(cues.len());
    for cue in cues.drain(..) {
        let norm = normalize_checkpoint_text(&cue.original);
        if let Some(prev) = out.last_mut() {
            let prev_norm = normalize_checkpoint_text(&prev.original);
            let same_text = !norm.is_empty() && norm == prev_norm;
            let same_start_similar = cue.start_ms == prev.start_ms
                && crate::ocr::pipeline::char_similarity(&prev.original, &cue.original) >= 0.85;
            if (same_text && cue.start_ms <= prev.end_ms + 350) || same_start_similar {
                prev.end_ms = prev.end_ms.max(cue.end_ms);
                if prev.translated.is_empty() && !cue.translated.is_empty() {
                    prev.translated = cue.translated;
                }
                if prev.ocr_review.is_none() && cue.ocr_review.is_some() {
                    prev.ocr_review = cue.ocr_review;
                }
                if prev.speaker.is_none() && cue.speaker.is_some() {
                    prev.speaker = cue.speaker;
                }
                continue;
            }
        }
        out.push(cue);
    }
    *cues = out;
}

/// Splits `raw_cues` against an existing partial `translated_cues` checkpoint into
/// `(already_translated, remaining_raw)` without duplicating or dropping cues.
fn split_pending_cues_from_checkpoint(
    raw_cues: &[SubtitleCue],
    translated_cues: &[SubtitleCue],
) -> (Vec<SubtitleCue>, Vec<SubtitleCue>) {
    let mut done: Vec<_> = translated_cues.iter().filter(|cue| cue.user_edited || matches!(cue.state, CueState::Final | CueState::Passthrough)).cloned().collect();
    dedupe_checkpoint_cues(&mut done);
    for translated in &mut done {
        if let Some(raw) = raw_cues.iter().find(|raw| raw.start_ms == translated.start_ms
            && crate::ocr::pipeline::char_similarity(&raw.original, &translated.original) >= 0.80) {
            translated.end_ms = translated.end_ms.max(raw.end_ms);
        }
    }
    let mut remaining = Vec::new();
    for raw in raw_cues {
        let raw_norm = normalize_checkpoint_text(&raw.original);
        let already = done.iter().any(|t| {
            let t_norm = normalize_checkpoint_text(&t.original);
            !raw_norm.is_empty()
                && raw_norm == t_norm
                && raw.start_ms <= t.end_ms + 350
                && t.start_ms <= raw.end_ms + 350
        });
        if !already {
            remaining.push(raw.clone());
        }
    }
    remaining.sort_by_key(|cue| cue.start_ms);
    (done, remaining)
}

fn pending_ocr_signs(raw: &[crate::ocr::SignCue], done: &[crate::ocr::SignCue]) -> Vec<crate::ocr::SignCue> {
    raw.iter().filter(|sign| !done.iter().any(|translated| {
        (!translated.translated.trim().is_empty() || translated.review_status != crate::ocr::SignReviewStatus::Approved)
            && normalize_checkpoint_text(&sign.original) == normalize_checkpoint_text(&translated.original)
            && sign.start_ms <= translated.end_ms.saturating_add(1200)
            && translated.start_ms <= sign.end_ms.saturating_add(1200)
            && (sign.x_pct - translated.x_pct).abs() <= 14.0 && (sign.y_pct - translated.y_pct).abs() <= 16.0
    })).cloned().collect()
}

fn next_ocr_pair<T>(work: &mut std::collections::VecDeque<T>, next_scan: &mut usize, total: usize) -> Option<(Option<T>, Option<usize>)> {
    if *next_scan >= total && work.is_empty() { return None; }
    let scan = (*next_scan < total && work.len() <= 1).then_some(*next_scan);
    if scan.is_some() { *next_scan += 1; }
    Some((work.pop_front(), scan))
}

async fn join_ocr_pair<S: std::future::Future, T: std::future::Future>(scan: S, translate: T) -> (S::Output, T::Output) {
    tokio::join!(scan, translate)
}

pub fn failed_cue_ranges(cues: &[SubtitleCue]) -> Vec<std::ops::Range<usize>> {
    let mut ranges = Vec::new();
    let mut i = 0;
    while i < cues.len() {
        if cues[i].state != CueState::Failed || cues[i].user_edited { i += 1; continue; }
        let start = i;
        while i < cues.len() && cues[i].state == CueState::Failed && !cues[i].user_edited { i += 1; }
        ranges.push(start..i);
    }
    ranges
}

#[allow(clippy::too_many_arguments)]
#[allow(clippy::too_many_arguments)]
async fn run_progressive_ocr_and_translate<F>(
    data_dir: &Path,
    bin_dir: &Path,
    config: &AppConfig,
    _ytdlp: Option<&Path>,
    ffmpeg: &Path,
    url: &str,
    video_id: &str,
    title: &str,
    tmp_dir: &Path,
    force_ocr: bool,
    allow_auto_skip_same_lang: bool,
    local_media_path: Option<&Path>,
    active_run_id: Option<&str>,
    translation_failed: &mut bool,
    on_event: &F,
) -> Result<Option<ExtractedRawBundle>, String>
where
    F: Fn(TranslateEvent),
{
    let session_res = if let Some(lp) = local_media_path {
        crate::ocr::pipeline::prepare_video_ocr_session_local(
            data_dir, bin_dir, config, lp, url, video_id, tmp_dir, force_ocr, on_event,
        )
        .await
    } else {
        crate::ocr::pipeline::prepare_video_ocr_session(
            data_dir, bin_dir, config, url, video_id, tmp_dir, force_ocr, on_event,
        )
        .await
    };
    let session = match session_res {
        Ok(Some(s)) => s,
        Ok(None) => return Ok(None),
        Err(err) => {
            on_event(TranslateEvent::track_error(10, "ocr", &err, &err));
            on_event(TranslateEvent::track_waiting(10, "translate"));
            return Err(err);
        }
    };

    run_progressive_ocr_prepared(data_dir, bin_dir, config, ffmpeg, url, video_id, title, tmp_dir,
        force_ocr, allow_auto_skip_same_lang, local_media_path, active_run_id, translation_failed, on_event, session,
        #[cfg(test)] None).await
}

#[allow(clippy::too_many_arguments)]
async fn run_progressive_ocr_prepared<F>(
    data_dir: &Path, bin_dir: &Path, config: &AppConfig, ffmpeg: &Path, url: &str, video_id: &str,
    title: &str, tmp_dir: &Path, force_ocr: bool, allow_auto_skip_same_lang: bool, local_media_path: Option<&Path>,
    active_run_id: Option<&str>, translation_failed: &mut bool, on_event: &F, session: crate::ocr::pipeline::OcrVideoSession,
    #[cfg(test)] test_ops: Option<&ocr_lookahead_tests::FakeOps>,
) -> Result<Option<ExtractedRawBundle>, String>
where F: Fn(TranslateEvent),
{
    use std::sync::atomic::Ordering;

    if session.probe_has_target_hardsub && allow_auto_skip_same_lang && !force_ocr {
        let _ = fs::remove_dir_all(tmp_dir);
        return Err(format!(
            "{ALREADY_TARGET_LANG_PREFIX}Video đã có sẵn phụ đề ngôn ngữ đích trên hình — không cần dịch AI"
        ));
    }
    let passthrough_target_hardsub = session.probe_has_target_hardsub;

    let need_audio = !passthrough_target_hardsub
        && (config.use_speaker_diarization
            || (config.ocr_gap_fill_whisper && config.use_whisper_fallback));
    let mut gap_failure = None;
    let audio_source = if need_audio {
        on_event(TranslateEvent::stage(
            16,
            "prepare",
            "downloading_audio",
            "download_audio",
            "Fetching compressed audio for WeSpeaker...",
        ));
        let audio = crate::media_source::resolve_media(
            data_dir, bin_dir, config, local_media_path, url, video_id,
            &tmp_dir.join("ocr_audio.m4a"), crate::media_source::MediaKind::Audio,
        ).await.ok();
        if audio.is_none() && config.ocr_gap_fill_whisper && config.use_whisper_fallback {
            gap_failure = Some("Whisper gap-fill audio download failed".to_string());
        }
        audio
    } else {
        None
    };

    let total_duration_ms = session.duration_ms;
    let total_segs = session.segments.len().max(1);
    let engine_name = session.engine_name.clone();
    let hardsub_box = Some(session.locked_roi.hardsub_box);
    let fingerprint = compute_media_fingerprint(local_media_path, video_id, total_duration_ms.unwrap_or(0))?;
    let existing_raw = load_raw_cache_for_media(data_dir, video_id, &fingerprint)
        .filter(|r| r.partial && r.source.starts_with("hardsub-ocr"));
    let start_seg_idx = existing_raw
        .as_ref()
        .map(|r| r.completed_chunks.min(session.segments.len()))
        .unwrap_or(0);
    reset_ocr_evidence_for_scan(data_dir, &session.video_id, existing_raw.is_some(),
        config.ocr_suggestions || (config.ocr_translate_signs && config.ocr_scene_text));
    let mut speaker_tracker = crate::diarize::SpeakerTracker::new();
    let yamnet_session: std::sync::Arc<std::sync::Mutex<Option<ort::session::Session>>> =
        std::sync::Arc::new(std::sync::Mutex::new(None));

    let existing_partial =
        load_cached_subtitles(data_dir, video_id, &config.target_lang).filter(|b| b.partial);
    let mut raw_all: Vec<SubtitleCue> = existing_raw
        .as_ref()
        .map(|r| r.cues.clone())
        .unwrap_or_default();
    dedupe_checkpoint_cues(&mut raw_all);
    let mut signs_all: Vec<crate::ocr::SignCue> = existing_raw
        .as_ref()
        .map(|r| r.signs.clone())
        .filter(|s| !s.is_empty())
        .or_else(|| existing_partial.as_ref().map(|b| b.signs.clone()))
        .unwrap_or_default();
    let mut memory = existing_partial
        .as_ref()
        .map(TranslationMemory::from_bundle)
        .unwrap_or_default();
    let (mut translated_all, pending_raw) = if let Some(ref partial) = existing_partial {
        split_pending_cues_from_checkpoint(&raw_all, &partial.cues)
    } else {
        (Vec::new(), raw_all.clone())
    };
    let mut any_gap_fill = existing_raw
        .as_ref()
        .is_some_and(|r| r.source.contains("whisper"));
    let mut translate_error: Option<String> = None;
    let last_progress = if !translated_all.is_empty() { 20 } else if start_seg_idx > 0 && !raw_all.is_empty() { 18 } else { 0 };
    let title_opt = (!title.trim().is_empty()).then_some(title);
    let safe_title = if title.trim().is_empty() {
        video_id.to_string()
    } else {
        title.to_string()
    };

    if start_seg_idx > 0 && !raw_all.is_empty() {
        on_event(TranslateEvent::milestone(
            18,
            "prepare",
            Some("ocr"),
            "cache_loaded",
            &raw_all,
            total_duration_ms,
        ));
    }
    if !translated_all.is_empty() {
        on_event(TranslateEvent::milestone(
            20,
            "prepare",
            Some("translate"),
            "cache_loaded",
            &translated_all,
            total_duration_ms,
        ));
    }
    let mut raw_signs = signs_all.clone();
    signs_all = existing_partial.as_ref().map(|bundle| bundle.signs.clone()).unwrap_or_default();
    let pending_signs = pending_ocr_signs(&raw_signs, &signs_all);
    signs_all.retain(|sign| !sign.translated.trim().is_empty() || sign.review_status != crate::ocr::SignReviewStatus::Approved);
    let mut segment_hints = existing_raw.as_ref().map(|raw| raw.segment_hints.clone()).unwrap_or_default();
    let mut work = std::collections::VecDeque::new();
    let segment_for = |time_ms: u64| session.segments.iter().rposition(|(start, _)| (*start * 1000.0).round() as u64 <= time_ms).unwrap_or(0);
    for index in 0..start_seg_idx {
        let all_segment_cues: Vec<_> = raw_all.iter().filter(|cue| segment_for(cue.start_ms) == index).collect();
        let cues: Vec<_> = pending_raw.iter().filter(|cue| segment_for(cue.start_ms) == index).cloned().collect();
        let hints = segment_hints.get(&index).map(|hints| cues.iter().map(|cue| {
            all_segment_cues.iter().position(|raw| raw.start_ms == cue.start_ms && raw.original == cue.original)
                .and_then(|position| hints.get(position)).cloned().unwrap_or_default()
        }).collect::<Vec<String>>());
        let signs: Vec<_> = pending_signs.iter().filter(|sign| segment_for(sign.start_ms) == index).cloned().collect();
        if !cues.is_empty() || !signs.is_empty() {
            work.push_back((index, cues, signs, hints));
        }
    }
    let progress = std::sync::atomic::AtomicU8::new(last_progress);
    let emit = |mut event: TranslateEvent| {
        event.progress = event.progress.max(progress.fetch_max(event.progress, Ordering::Relaxed));
        on_event(event);
    };
    let mut next_scan = start_seg_idx;
    while let Some((current, scan_index)) = next_ocr_pair(&mut work, &mut next_scan, session.segments.len()) {
        let src_label = if any_gap_fill { "hardsub-ocr+whisper" } else { "hardsub-ocr" };
        let scan = async {
            let Some(seg_idx) = scan_index else { return None; };
            let (seg_start_sec, seg_len_sec) = session.segments[seg_idx];
            let scan_pct = 18 + (((seg_idx * 78) / total_segs) as u8).min(78);
            let mut event = TranslateEvent::stage(scan_pct, "process", "recognizing", "ocr", format!("Scanning Hardsub ({engine_name}) segment {}/{total_segs}...", seg_idx + 1));
            event.track = Some("ocr");
            event.track_state = Some("running");
            emit(event);
            #[cfg(test)]
            let scan_result = if let Some(fake) = test_ops {
                fake.scan(seg_idx).await
            } else {
                crate::ocr::pipeline::scan_video_ocr_segment(data_dir, ffmpeg, config, &session, tmp_dir, seg_idx, seg_start_sec, seg_len_sec, scan_pct, &emit).await
            };
            #[cfg(not(test))]
            let scan_result = crate::ocr::pipeline::scan_video_ocr_segment(data_dir, ffmpeg, config, &session, tmp_dir, seg_idx, seg_start_sec, seg_len_sec, scan_pct, &emit).await;
            let (mut seg_cues, seg_signs) = match scan_result {
                Ok(result) => result,
                Err(error) => {
                    let source = if passthrough_target_hardsub { "hardsub-ocr-target" } else if any_gap_fill { "hardsub-ocr+whisper" } else { "hardsub-ocr" };
                    let scanned_ms = ((seg_start_sec * 1000.0).round() as u64).min(total_duration_ms.unwrap_or(u64::MAX));
                    raw_cache_checkpoint(save_raw_cache_full_with_hints(data_dir, video_id, source, Some(engine_name.clone()), hardsub_box.clone(),
                        &raw_signs, &raw_all, true, seg_idx, total_segs, Some(&fingerprint), Some(scanned_ms), total_duration_ms, active_run_id, &segment_hints));
                    return Some(Err(error));
                }
            };
            if let (Some(previous), Some(first)) = (raw_all.last_mut(), seg_cues.first()) {
                if first.start_ms <= previous.end_ms.saturating_add(350)
                    && crate::ocr::pipeline::char_similarity(&previous.original, &first.original) >= 0.80 {
                    previous.end_ms = previous.end_ms.max(first.end_ms);
                    seg_cues.remove(0);
                }
            }
            let (speaker_hints, gap_used) = if let Some(ref audio) = audio_source {
                postprocess_ocr_segment_audio(data_dir, bin_dir, config, ffmpeg, audio, tmp_dir, seg_idx,
                    seg_start_sec, seg_len_sec, &mut seg_cues, &mut speaker_tracker, &yamnet_session, &mut gap_failure).await
            } else { (None, false) };
            any_gap_fill |= gap_used;
            if let Some(ref hints) = speaker_hints { segment_hints.insert(seg_idx, hints.clone()); }
            raw_all.extend(seg_cues.iter().cloned());
            dedupe_checkpoint_cues(&mut raw_all);
            raw_signs.extend(seg_signs.iter().cloned());
            let seg_end_ms = (((seg_start_sec + seg_len_sec) * 1000.0).round() as u64).min(total_duration_ms.unwrap_or(u64::MAX));
            let source = if passthrough_target_hardsub { "hardsub-ocr-target" } else if any_gap_fill { "hardsub-ocr+whisper" } else { "hardsub-ocr" };
            raw_cache_checkpoint(save_raw_cache_full_with_hints(data_dir, video_id, source, Some(engine_name.clone()), hardsub_box.clone(),
                &raw_signs, &raw_all, seg_idx + 1 < total_segs, seg_idx + 1, total_segs, Some(&fingerprint), Some(seg_end_ms), total_duration_ms, active_run_id, &segment_hints));
            let mut completed = TranslateEvent::milestone(scan_pct, "process", Some("ocr"), "ocr_complete", &raw_all, total_duration_ms);
            completed.cue_end_ms = Some(seg_end_ms);
            emit(completed);
            if seg_idx + 1 == total_segs {
                emit(TranslateEvent::track_done(scan_pct, "ocr", &raw_all, total_duration_ms));
            } else {
                emit(TranslateEvent::track_waiting(scan_pct, "ocr"));
            }
            Some(Ok((seg_idx, seg_cues, seg_signs, speaker_hints)))
        };
        let translate = async {
            let Some((seg_idx, mut seg_cues, mut seg_signs, speaker_hints)) = current else {
                if translate_error.is_none() { emit(TranslateEvent::track_waiting(18, "translate")); }
                return;
            };
            if translate_error.is_some() { return; }
            let tr_pct = 20 + (((seg_idx * 75) / total_segs) as u8).min(77);
            let mut event = TranslateEvent::stage(tr_pct, "process", "translating", "translate", format!("Translating OCR segment {}/{total_segs}...", seg_idx + 1));
            event.track = Some("translate");
            event.track_state = Some("running");
            emit(event);
            if passthrough_target_hardsub {
                for cue in &mut seg_cues { cue.translated = cue.original.clone(); cue.state = CueState::Passthrough; }
                translated_all.extend(seg_cues);
                dedupe_checkpoint_cues(&mut translated_all);
                signs_all.clear();
            } else {
                if !seg_signs.is_empty() {
                    #[cfg(test)]
                    let result = if let Some(fake) = test_ops { fake.translate_signs(&mut seg_signs).await } else { translate_signs_and_enrich_glossary(config, &mut seg_signs, title_opt, &mut memory).await };
                    #[cfg(not(test))]
                    let result = translate_signs_and_enrich_glossary(config, &mut seg_signs, title_opt, &mut memory).await;
                    if let Err(error) = result {
                        emit(TranslateEvent::track_error(tr_pct, "translate", &error, format!("Translation paused on error: {error}")));
                        translate_error = Some(error);
                        return;
                    }
                    signs_all.extend(seg_signs);
                    crate::ocr::signs::dedupe_and_merge_signs(&mut signs_all);
                    let mut bundle = SubtitleBundle {
                        schema_version: 0, rev: 0, media_fingerprint: String::new(), source_fp: String::new(), config_fp: String::new(), model_version: String::new(), prompt_version: String::new(), coverage: Vec::new(), raw_coverage: Vec::new(),
                        ocr_review_history: Vec::new(), video_id: video_id.to_string(), title: safe_title.clone(), target_lang: config.target_lang.clone(), source: src_label.to_string(), ocr_engine: Some(engine_name.clone()), hardsub_box, partial: true,
                        glossary: memory.to_glossary_map(), cast: memory.cast.clone(), speaker_overrides: BTreeMap::new(), scene_note: memory.scene_note.clone(), signs: signs_all.clone(), run_id: active_run_id.map(str::to_owned), cues: translated_all.clone(),
                    };
                    cache_checkpoint(data_dir, &mut bundle);
                }
                for (batch_index, batch) in seg_cues.chunks_mut(TRANSLATE_BATCH_SIZE).enumerate() {
                    let context = build_prev_context(&translated_all, &memory);
                    let hints = speaker_hints.as_deref().map(|all| {
                        let start = (batch_index * TRANSLATE_BATCH_SIZE).min(all.len());
                        &all[start..(start + batch.len()).min(all.len())]
                    });
                    let guard = register_active_batch(video_id, &config.target_lang, active_run_id, batch);
                    #[cfg(test)]
                    let result = if let Some(fake) = test_ops { fake.translate_batch(batch, &context, hints).await } else { translate_batch_exact(config, batch, &context, title_opt, &mut memory, hints, &guard).await };
                    #[cfg(not(test))]
                    let result = translate_batch_exact(config, batch, &context, title_opt, &mut memory, hints, &guard).await;
                    if let Err(error) = result {
                        emit(TranslateEvent::track_error(tr_pct, "translate", &error, format!("Translation paused on error: {error}")));
                        translate_error = Some(error);
                        return;
                    }
                    for cue in batch.iter_mut() {
                        if cue.translated.trim().is_empty() { cue.state = CueState::Failed; cue.translated = cue.original.clone(); }
                        else { cue.state = CueState::Final; }
                        translated_all.push(cue.clone());
                    }
                    dedupe_checkpoint_cues(&mut translated_all);
                    let mut bundle = SubtitleBundle {
                        schema_version: 0, rev: 0, media_fingerprint: String::new(), source_fp: String::new(), config_fp: String::new(), model_version: String::new(), prompt_version: String::new(), coverage: Vec::new(), raw_coverage: Vec::new(),
                        ocr_review_history: Vec::new(), video_id: video_id.to_string(), title: safe_title.clone(), target_lang: config.target_lang.clone(), source: src_label.to_string(), ocr_engine: Some(engine_name.clone()), hardsub_box, partial: true,
                        glossary: memory.to_glossary_map(), cast: memory.cast.clone(), speaker_overrides: BTreeMap::new(), scene_note: memory.scene_note.clone(), signs: signs_all.clone(), run_id: active_run_id.map(str::to_owned), cues: translated_all.clone(),
                    };
                    cache_checkpoint(data_dir, &mut bundle);
                    emit(TranslateEvent::milestone(tr_pct, "process", Some("translate"), "translation_complete", &translated_all, total_duration_ms));
                }
            }
            emit(TranslateEvent::track_waiting(tr_pct, "translate"));
        };
        let (scanned, ()) = join_ocr_pair(scan, translate).await;
        for translated in &mut translated_all {
            if let Some(raw) = raw_all.iter().find(|raw| raw.start_ms == translated.start_ms && crate::ocr::pipeline::char_similarity(&raw.original, &translated.original) >= 0.80) {
                translated.end_ms = translated.end_ms.max(raw.end_ms);
            }
        }
        let scan_error = match scanned {
            Some(Ok(segment)) => { work.push_back(segment); None }
            Some(Err(error)) => Some(error),
            None => None,
        };
        if !translated_all.is_empty() || !signs_all.is_empty() {
            let source = if passthrough_target_hardsub { "hardsub-ocr-target" } else if any_gap_fill { "hardsub-ocr+whisper" } else { "hardsub-ocr" };
            let mut bundle = SubtitleBundle {
                schema_version: 0, rev: 0, media_fingerprint: String::new(), source_fp: String::new(), config_fp: String::new(), model_version: String::new(), prompt_version: String::new(), coverage: Vec::new(), raw_coverage: Vec::new(),
                ocr_review_history: Vec::new(), video_id: video_id.to_string(), title: safe_title.clone(), target_lang: config.target_lang.clone(), source: source.to_string(), ocr_engine: Some(engine_name.clone()), hardsub_box,
                partial: scan_error.is_some() || !work.is_empty() || next_scan < session.segments.len() || translate_error.is_some() || gap_failure.is_some(),
                glossary: memory.to_glossary_map(), cast: memory.cast.clone(), speaker_overrides: BTreeMap::new(), scene_note: memory.scene_note.clone(), signs: signs_all.clone(), run_id: active_run_id.map(str::to_owned), cues: translated_all.clone(),
            };
            cache_checkpoint(data_dir, &mut bundle);
        }
        if let Some(error) = scan_error {
            emit(TranslateEvent::track_error(progress.load(Ordering::Relaxed), "ocr", &error, &error));
            if translate_error.is_none() { emit(TranslateEvent::track_waiting(progress.load(Ordering::Relaxed), "translate")); }
            return Err(error);
        }
    }
    let last_progress = progress.load(Ordering::Relaxed);

    on_event(TranslateEvent::track_done(
        last_progress.max(95),
        "ocr",
        &raw_all,
        total_duration_ms,
    ));

    let source = if passthrough_target_hardsub { "hardsub-ocr-target" } else if any_gap_fill { "hardsub-ocr+whisper" } else { "hardsub-ocr" };
    raw_cache_checkpoint(save_raw_cache_full_with_hints(data_dir, video_id, source, Some(engine_name.clone()), hardsub_box.clone(),
        &raw_signs, &raw_all, false, total_segs, total_segs,
        Some(&fingerprint), total_duration_ms, total_duration_ms, active_run_id, &segment_hints));
    if let Some(tr_err) = translate_error.or(gap_failure) {
        *translation_failed = true;
        return Err(tr_err);
    }

    let _ = fs::remove_dir_all(tmp_dir);

    if translated_all.is_empty() && signs_all.is_empty() {
        if !force_ocr && config.ocr_mode != "ocr_only" {
            return Ok(None);
        }
        return Err("No Hardsub text could be extracted from this video.".to_string());
    }

    let final_src = if passthrough_target_hardsub {
        "hardsub-ocr-target".to_string()
    } else if any_gap_fill {
        "hardsub-ocr+whisper".to_string()
    } else {
        "hardsub-ocr".to_string()
    };

    Ok(Some(ExtractedRawBundle {
        source: final_src,
        ocr_engine: Some(engine_name),
        hardsub_box,
        cues: translated_all,
        signs: signs_all,
        memory,
    }))
}


#[cfg(test)]
mod ocr_lookahead_tests {
    use super::*;
    use std::future::{poll_fn, Future};
    use std::sync::{Arc, Mutex};
    use std::task::Poll;
    use tokio::sync::oneshot;

    tokio::task_local! { pub(super) static RESUME_OPS: Arc<FakeOps>; }

    type ScanResult = Result<(Vec<SubtitleCue>, Vec<crate::ocr::SignCue>), String>;
    pub(super) struct FakeOps {
        scans: Mutex<BTreeMap<usize, oneshot::Receiver<ScanResult>>>,
        batches: Mutex<std::collections::VecDeque<oneshot::Receiver<Result<(), String>>>>,
        calls: Mutex<Vec<String>>,
    }

    impl FakeOps {
        pub(super) async fn scan(&self, index: usize) -> ScanResult {
            self.calls.lock().unwrap().push(format!("scan:{index}"));
            let receiver = self.scans.lock().unwrap().remove(&index).unwrap();
            receiver.await.unwrap()
        }

        pub(super) async fn translate_signs(&self, signs: &mut [crate::ocr::SignCue]) -> Result<(), String> {
            self.calls.lock().unwrap().push(format!("signs:{}", signs[0].original));
            for sign in signs { sign.translated = format!("dịch {}", sign.original); }
            Ok(())
        }

        pub(super) async fn translate_batch(&self, batch: &mut [SubtitleCue], context: &str, _hints: Option<&[String]>) -> Result<(), String> {
            self.calls.lock().unwrap().push(format!("batch:{}:{context}", batch[0].original));
            let receiver = self.batches.lock().unwrap().pop_front().unwrap();
            receiver.await.unwrap()?;
            for cue in batch { cue.translated = format!("dịch {}", cue.original); }
            Ok(())
        }
    }

    fn cue(start: u64, end: u64, text: &str, translated: bool) -> SubtitleCue {
        SubtitleCue { start_ms: start, end_ms: end, original: text.into(), translated: if translated { "dịch".into() } else { String::new() }, state: if translated { CueState::Final } else { CueState::Pending }, user_edited: false, id: String::new(), version: 0, speaker: None, ocr_review: None }
    }

    fn sign(start: u64, text: &str, translated: &str) -> crate::ocr::SignCue {
        serde_json::from_value(serde_json::json!({"startMs":start,"endMs":start+500,"original":text,"translated":translated,"xPct":20.0,"yPct":30.0,"wPct":10.0,"hPct":5.0,"fgHex":"#fff","bgHex":"#000","solidPlate":false,"fontStyle":"sans"})).unwrap()
    }

    fn session() -> crate::ocr::pipeline::OcrVideoSession {
        crate::ocr::pipeline::OcrVideoSession {
            video_path: PathBuf::new(), video_id: "lookahead".into(), engine_name: "fake".into(),
            locked_roi: crate::ocr::LockedRoiInfo { y_top: 0.75, height: 0.2, hardsub_box: crate::ocr::HardsubBox { bottom_pct: 5.0, height_pct: 20.0 } },
            segments: vec![(0.0, 1.0), (1.0, 1.0), (2.0, 1.0)], duration_ms: Some(3000), probe_has_target_hardsub: false, probe_has_han: false,
        }
    }

    #[tokio::test]
    async fn lookahead_pipeline_checkpoints_then_cancel_and_resume() {
        let root = std::env::temp_dir().join(format!("lookahead-{}", uuid::Uuid::new_v4()));
        fs::create_dir_all(&root).unwrap();
        let mut config = AppConfig::default();
        config.use_speaker_diarization = false;
        config.ocr_gap_fill_whisper = false;
        config.ocr_suggestions = false;
        let (scan0_tx, scan0_rx) = oneshot::channel();
        let (scan1_tx, scan1_rx) = oneshot::channel();
        let (batch0_tx, batch0_rx) = oneshot::channel();
        let fake = FakeOps { scans: Mutex::new(BTreeMap::from([(0, scan0_rx), (1, scan1_rx)])), batches: Mutex::new(std::collections::VecDeque::from([batch0_rx])), calls: Mutex::new(Vec::new()) };
        let events = Mutex::new(Vec::new());
        let on_event = |event| events.lock().unwrap().push(event);
        let mut failed = false;
        let tmp1 = root.join("tmp1");
        {
            let mut run = Box::pin(run_progressive_ocr_prepared(&root, &root, &config, &root, "", "lookahead", "test", &tmp1, true, false, None, None, &mut failed, &on_event, session(), Some(&fake)));
            poll_fn(|cx| { assert!(run.as_mut().poll(cx).is_pending()); Poll::Ready(()) }).await;
            scan0_tx.send(Ok((vec![cue(900, 1000, "boundary", false)], vec![sign(100, "first sign", "")]))).unwrap();
            poll_fn(|cx| { assert!(run.as_mut().poll(cx).is_pending()); Poll::Ready(()) }).await;
            assert!(fake.calls.lock().unwrap().iter().any(|call| call == "scan:1"));
            assert!(fake.calls.lock().unwrap().iter().any(|call| call.starts_with("batch:boundary:")));
            scan1_tx.send(Ok((vec![cue(1000, 1150, "boundary", false), cue(1200, 1300, "next", false)], vec![sign(1100, "second sign", "")]))).unwrap();
            poll_fn(|cx| { assert!(run.as_mut().poll(cx).is_pending()); Poll::Ready(()) }).await;
            let raw = load_raw_cache(&root, "lookahead").unwrap();
            assert_eq!(raw.completed_chunks, 2);
            assert_eq!(raw.cues[0].end_ms, 1150);
            assert_eq!(raw.signs.len(), 2);
            assert!(!fake.calls.lock().unwrap().iter().any(|call| call == "scan:2"));
            let bundle = load_cached_subtitles(&root, "lookahead", &config.target_lang).unwrap();
            assert_eq!(bundle.signs.len(), 1);
            assert_eq!(bundle.signs[0].translated, "dịch first sign");
        }
        let before = fs::read(raw_cache_path(&root, "lookahead")).unwrap();
        let event_count = events.lock().unwrap().len();
        assert!(batch0_tx.send(Ok(())).is_err());
        assert_eq!(fs::read(raw_cache_path(&root, "lookahead")).unwrap(), before);
        assert_eq!(events.lock().unwrap().len(), event_count);

        let (scan2_tx, scan2_rx) = oneshot::channel();
        let (batch1_tx, batch1_rx) = oneshot::channel();
        let (batch2_tx, batch2_rx) = oneshot::channel();
        let resumed = FakeOps { scans: Mutex::new(BTreeMap::from([(2, scan2_rx)])), batches: Mutex::new(std::collections::VecDeque::from([batch1_rx, batch2_rx])), calls: Mutex::new(Vec::new()) };
        let tmp2 = root.join("tmp2");
        let mut run = Box::pin(run_progressive_ocr_prepared(&root, &root, &config, &root, "", "lookahead", "test", &tmp2, true, false, None, None, &mut failed, &on_event, session(), Some(&resumed)));
        poll_fn(|cx| { assert!(run.as_mut().poll(cx).is_pending()); Poll::Ready(()) }).await;
        assert!(!resumed.calls.lock().unwrap().iter().any(|call| call == "scan:2"));
        batch1_tx.send(Ok(())).unwrap();
        poll_fn(|cx| { assert!(run.as_mut().poll(cx).is_pending()); Poll::Ready(()) }).await;
        assert!(resumed.calls.lock().unwrap().iter().any(|call| call == "scan:2"));
        scan2_tx.send(Ok((Vec::new(), Vec::new()))).unwrap();
        batch2_tx.send(Ok(())).unwrap();
        let bundle = run.await.unwrap().unwrap();
        assert_eq!(bundle.cues.len(), 2);
        assert_eq!(bundle.cues[0].end_ms, 1150);
        assert_eq!(bundle.signs.len(), 2);
        let calls = resumed.calls.lock().unwrap();
        assert!(!calls.iter().any(|call| call == "scan:0" || call == "scan:1" || call == "signs:first sign"));
        assert_eq!(calls.iter().filter(|call| call.starts_with("batch:")).count(), 2);
        assert_eq!(calls.iter().filter(|call| *call == "signs:second sign").count(), 1);
        fs::remove_dir_all(&root).unwrap();
    }

    #[tokio::test]
    async fn lookahead_pipeline_single_segment_passthrough_and_empty() {
        for (passthrough, empty) in [(false, false), (true, false), (false, true)] {
            let root = std::env::temp_dir().join(format!("lookahead-single-{}", uuid::Uuid::new_v4()));
            fs::create_dir_all(&root).unwrap();
            let mut config = AppConfig::default();
            config.use_speaker_diarization = false;
            config.ocr_gap_fill_whisper = false;
            config.ocr_suggestions = false;
            let (scan_tx, scan_rx) = oneshot::channel();
            scan_tx.send(Ok((if empty { vec![] } else { vec![cue(100, 500, "hello", false)] }, vec![]))).unwrap();
            let mut batches = std::collections::VecDeque::new();
            if !passthrough && !empty {
                let (batch_tx, batch_rx) = oneshot::channel();
                batch_tx.send(Ok(())).unwrap();
                batches.push_back(batch_rx);
            }
            let fake = FakeOps { scans: Mutex::new(BTreeMap::from([(0, scan_rx)])), batches: Mutex::new(batches), calls: Mutex::new(Vec::new()) };
            let mut one = session();
            one.segments.truncate(1);
            one.duration_ms = Some(1000);
            one.probe_has_target_hardsub = passthrough;
            let mut failed = false;
            let tmp = root.join("tmp");
            let result = run_progressive_ocr_prepared(&root, &root, &config, &root, "", "lookahead", "test", &tmp, true, false, None, None, &mut failed, &|_| {}, one, Some(&fake)).await;
            if empty {
                assert!(result.is_err());
            } else {
                let bundle = result.unwrap().unwrap();
                assert_eq!(bundle.cues.len(), 1);
                assert_eq!(bundle.cues[0].translated, if passthrough { "hello" } else { "dịch hello" });
                assert_eq!(fake.calls.lock().unwrap().iter().filter(|call| call.starts_with("batch:")).count(), usize::from(!passthrough));
                if passthrough {
                    assert_eq!(load_raw_cache(&root, "lookahead").unwrap().source, "hardsub-ocr-target");
                    let resumed = translate_video_subtitles_inner(&root, &root, &config, "", "lookahead", "test", false, None, |_| {}).await.unwrap();
                    assert_eq!(resumed.cues[0].state, CueState::Passthrough);
                }
            }
            assert!(!failed);
            fs::remove_dir_all(&root).unwrap();
        }
    }

    #[tokio::test]
    async fn lookahead_pipeline_f_translation_error_keeps_scanning() {
        let root = std::env::temp_dir().join(format!("lookahead-f-{}", uuid::Uuid::new_v4()));
        fs::create_dir_all(&root).unwrap();
        let mut config = AppConfig::default();
        config.use_speaker_diarization = false; config.ocr_gap_fill_whisper = false; config.ocr_suggestions = false;
        let (scan0_tx, scan0_rx) = oneshot::channel();
        let (scan1_tx, scan1_rx) = oneshot::channel();
        let (scan2_tx, scan2_rx) = oneshot::channel();
        let (batch_tx, batch_rx) = oneshot::channel();
        scan0_tx.send(Ok((vec![cue(100, 200, "first", false)], Vec::new()))).unwrap();
        batch_tx.send(Err("AI failed".into())).unwrap();
        let fake = FakeOps { scans: Mutex::new(BTreeMap::from([(0, scan0_rx), (1, scan1_rx), (2, scan2_rx)])), batches: Mutex::new(std::collections::VecDeque::from([batch_rx])), calls: Mutex::new(Vec::new()) };
        let events = Mutex::new(Vec::<TranslateEvent>::new());
        let on_event = |event| events.lock().unwrap().push(event);
        let mut failed = false;
        let tmp = root.join("tmp");
        let mut run = Box::pin(run_progressive_ocr_prepared(&root, &root, &config, &root, "", "lookahead", "test", &tmp, true, false, None, None, &mut failed, &on_event, session(), Some(&fake)));
        poll_fn(|cx| { assert!(run.as_mut().poll(cx).is_pending()); Poll::Ready(()) }).await;
        assert!(!fake.calls.lock().unwrap().iter().any(|call| call == "scan:2"));
        scan1_tx.send(Ok((vec![cue(1100, 1200, "second", false)], Vec::new()))).unwrap();
        poll_fn(|cx| { assert!(run.as_mut().poll(cx).is_pending()); Poll::Ready(()) }).await;
        assert!(fake.calls.lock().unwrap().iter().any(|call| call == "scan:2"));
        scan2_tx.send(Ok((vec![cue(2100, 2200, "third", false)], Vec::new()))).unwrap();
        assert_eq!(run.await.err().unwrap(), "AI failed");
        assert!(failed);
        let raw = load_raw_cache(&root, "lookahead").unwrap();
        assert_eq!(raw.completed_chunks, 3);
        assert_eq!(raw.cues.len(), 3);
        assert!(!raw.partial);
        let events = events.lock().unwrap();
        let error = events.iter().position(|event| event.track == Some("translate") && event.track_state == Some("error")).unwrap();
        assert!(!events[error + 1..].iter().any(|event| event.track == Some("translate") && event.track_state != Some("error")));
        assert!(events.windows(2).all(|pair| pair[0].progress <= pair[1].progress));
        fs::remove_dir_all(&root).unwrap();
    }

    #[tokio::test]
    async fn completed_ocr_resumes_without_video_after_failure_or_last_batch_cancel() {
        for cancel in [false, true] {
            let root = std::env::temp_dir().join(format!("resume-complete-{}", uuid::Uuid::new_v4()));
            fs::create_dir_all(&root).unwrap();
            let mut config = AppConfig::default();
            config.use_speaker_diarization = false; config.ocr_gap_fill_whisper = false; config.ocr_suggestions = false;
            let mut scans = BTreeMap::new();
            for index in 0..3 {
                let (tx, rx) = oneshot::channel();
                tx.send(Ok((vec![cue(index as u64 * 1000 + 100, index as u64 * 1000 + 200, &format!("cue{index}"), false)], vec![sign(index as u64 * 1000 + 100, ["alpha", "mercury", "zeppelin"][index], "")]))).unwrap();
                scans.insert(index, rx);
            }
            let (first_tx, first_rx) = oneshot::channel();
            let (second_tx, second_rx) = oneshot::channel();
            let (last_tx, last_rx) = oneshot::channel();
            first_tx.send(Ok(())).unwrap();
            second_tx.send(if cancel { Ok(()) } else { Err("AI failed".into()) }).unwrap();
            let fake = FakeOps { scans: Mutex::new(scans), batches: Mutex::new(std::collections::VecDeque::from([first_rx, second_rx, last_rx])), calls: Mutex::new(Vec::new()) };
            let mut failed = false;
            let tmp = root.join("tmp");
            {
                let mut run = Box::pin(run_progressive_ocr_prepared(&root, &root, &config, &root, "", "lookahead", "test", &tmp, true, false, None, None, &mut failed, &|_| {}, session(), Some(&fake)));
                if cancel {
                    poll_fn(|cx| { assert!(run.as_mut().poll(cx).is_pending()); Poll::Ready(()) }).await;
                    assert!(fake.calls.lock().unwrap().iter().any(|call| call.starts_with("batch:cue2:")));
                } else {
                    assert_eq!(run.await.err().unwrap(), "AI failed");
                }
            }
            drop(last_tx);
            let raw = load_raw_cache(&root, "lookahead").unwrap();
            assert!(!raw.partial);
            assert_eq!(raw.completed_chunks, 3);
            let (resume_tx, resume_rx) = oneshot::channel();
            resume_tx.send(Ok(())).unwrap();
            let resumed = Arc::new(FakeOps { scans: Mutex::new(BTreeMap::new()), batches: Mutex::new(std::collections::VecDeque::from([resume_rx])), calls: Mutex::new(Vec::new()) });
            let result = RESUME_OPS.scope(resumed.clone(), translate_video_subtitles_inner(&root, &root, &config, "", "lookahead", "test", false, None, |_| {})).await.unwrap();
            assert_eq!(result.cues.len(), 3);
            assert_eq!(result.signs.len(), 3);
            assert!(result.cues.iter().all(|cue| !cue.translated.is_empty()));
            assert!(result.signs.iter().all(|sign| !sign.translated.is_empty()));
            let calls = resumed.calls.lock().unwrap();
            assert!(!calls.iter().any(|call| call.starts_with("scan:") || call == "signs:alpha" || call == "signs:mercury"));
            assert_eq!(calls.iter().filter(|call| *call == "signs:zeppelin").count(), usize::from(!cancel));
            fs::remove_dir_all(&root).unwrap();
        }
    }

    #[tokio::test]
    async fn lookahead_pipeline_g_ocr_error_waits_for_saved_translation() {
        let root = std::env::temp_dir().join(format!("lookahead-g-{}", uuid::Uuid::new_v4()));
        fs::create_dir_all(&root).unwrap();
        let mut config = AppConfig::default();
        config.use_speaker_diarization = false; config.ocr_gap_fill_whisper = false; config.ocr_suggestions = false;
        let (scan0_tx, scan0_rx) = oneshot::channel();
        let (scan1_tx, scan1_rx) = oneshot::channel();
        let (batch_tx, batch_rx) = oneshot::channel();
        scan0_tx.send(Ok((vec![cue(100, 200, "first", false)], Vec::new()))).unwrap();
        scan1_tx.send(Err("OCR failed".into())).unwrap();
        let fake = FakeOps { scans: Mutex::new(BTreeMap::from([(0, scan0_rx), (1, scan1_rx)])), batches: Mutex::new(std::collections::VecDeque::from([batch_rx])), calls: Mutex::new(Vec::new()) };
        let events = Mutex::new(Vec::<TranslateEvent>::new());
        let on_event = |event| events.lock().unwrap().push(event);
        let mut failed = false;
        let tmp = root.join("tmp");
        let mut run = Box::pin(run_progressive_ocr_prepared(&root, &root, &config, &root, "", "lookahead", "test", &tmp, true, false, None, None, &mut failed, &on_event, session(), Some(&fake)));
        poll_fn(|cx| { assert!(run.as_mut().poll(cx).is_pending()); Poll::Ready(()) }).await;
        assert!(!events.lock().unwrap().iter().any(|event| event.track == Some("ocr") && event.track_state == Some("error")));
        batch_tx.send(Ok(())).unwrap();
        assert_eq!(run.await.err().unwrap(), "OCR failed");
        let raw = load_raw_cache(&root, "lookahead").unwrap();
        assert_eq!(raw.completed_chunks, 1);
        let bundle = load_cached_subtitles(&root, "lookahead", &config.target_lang).unwrap();
        assert!(bundle.partial);
        assert_eq!(bundle.cues[0].translated, "dịch first");
        let events = events.lock().unwrap();
        assert!(events.iter().any(|event| event.track == Some("ocr") && event.track_state == Some("error")));
        assert_eq!(events.last().unwrap().track, Some("translate"));
        assert_eq!(events.last().unwrap().track_state, Some("waiting"));
        fs::remove_dir_all(&root).unwrap();
    }

    #[tokio::test]
    async fn lookahead_pipeline_c_ai_calls_and_context_remain_ordered() {
        let root = std::env::temp_dir().join(format!("lookahead-c-{}", uuid::Uuid::new_v4()));
        fs::create_dir_all(&root).unwrap();
        let mut config = AppConfig::default();
        config.use_speaker_diarization = false; config.ocr_gap_fill_whisper = false; config.ocr_suggestions = false;
        let mut scans = BTreeMap::new();
        let mut batches = std::collections::VecDeque::new();
        for index in 0..3 {
            let (scan_tx, scan_rx) = oneshot::channel();
            scan_tx.send(Ok((vec![cue(index as u64 * 1000 + 100, index as u64 * 1000 + 300, &format!("line {index}"), false)], vec![sign(index as u64 * 1000 + 100, &format!("sign {index}"), "")]))).unwrap();
            scans.insert(index, scan_rx);
            let (batch_tx, batch_rx) = oneshot::channel();
            batch_tx.send(Ok(())).unwrap();
            batches.push_back(batch_rx);
        }
        let fake = FakeOps { scans: Mutex::new(scans), batches: Mutex::new(batches), calls: Mutex::new(Vec::new()) };
        let mut failed = false;
        let tmp = root.join("tmp");
        let bundle = run_progressive_ocr_prepared(&root, &root, &config, &root, "", "lookahead", "test", &tmp, true, false, None, None, &mut failed, &|_| {}, session(), Some(&fake)).await.unwrap().unwrap();
        assert_eq!(bundle.cues.len(), 3);
        let calls = fake.calls.lock().unwrap();
        let ai_calls: Vec<_> = calls.iter().filter(|call| call.starts_with("signs:") || call.starts_with("batch:")).collect();
        assert_eq!(ai_calls.len(), 6);
        for index in 0..3 {
            assert_eq!(*ai_calls[index * 2], format!("signs:sign {index}"));
            assert!(ai_calls[index * 2 + 1].starts_with(&format!("batch:line {index}:")));
        }
        assert!(ai_calls[3].contains("dịch line 0"));
        assert!(ai_calls[5].contains("dịch line 1"));
        fs::remove_dir_all(&root).unwrap();
    }

    #[tokio::test]
    async fn lookahead_a_b_scan_starts_while_translating_and_third_waits() {
        let mut work = std::collections::VecDeque::from([0]);
        let mut next = 1;
        let (current, scan) = next_ocr_pair(&mut work, &mut next, 3).unwrap();
        assert_eq!((current, scan), (Some(0), Some(1)));
        let (scan_started_tx, mut scan_started_rx) = oneshot::channel();
        let (tr_started_tx, mut tr_started_rx) = oneshot::channel();
        let (scan_done_tx, scan_done_rx) = oneshot::channel();
        let (tr_done_tx, tr_done_rx) = oneshot::channel();
        let mut pair = Box::pin(join_ocr_pair(async { scan_started_tx.send(()).unwrap(); scan_done_rx.await.unwrap(); 1 }, async { tr_started_tx.send(()).unwrap(); tr_done_rx.await.unwrap(); }));
        poll_fn(|cx| { assert!(pair.as_mut().poll(cx).is_pending()); Poll::Ready(()) }).await;
        assert!(scan_started_rx.try_recv().is_ok());
        assert!(tr_started_rx.try_recv().is_ok());
        scan_done_tx.send(()).unwrap();
        poll_fn(|cx| { assert!(pair.as_mut().poll(cx).is_pending()); Poll::Ready(()) }).await;
        assert_eq!(next, 2);
        tr_done_tx.send(()).unwrap();
        let (scanned, ()) = pair.await;
        work.push_back(scanned);
        assert_eq!(next_ocr_pair(&mut work, &mut next, 3), Some((Some(1), Some(2))));
    }

    #[tokio::test]
    async fn lookahead_c_translation_order_and_call_count() {
        let mut work = std::collections::VecDeque::new();
        let mut next = 0;
        let mut calls = Vec::new();
        while let Some((current, scan)) = next_ocr_pair(&mut work, &mut next, 3) {
            let (scanned, translated) = join_ocr_pair(async { scan }, async { current }).await;
            if let Some(index) = translated { calls.push(index); }
            if let Some(index) = scanned { work.push_back(index); }
        }
        assert_eq!(calls, vec![0, 1, 2]);
    }

    #[test]
    fn lookahead_d_boundary_cue_restored_from_raw() {
        let (done, pending) = split_pending_cues_from_checkpoint(&[cue(10, 50, "same", false), cue(60, 70, "next", false)], &[cue(10, 30, "same", true)]);
        assert_eq!(done.len(), 1);
        assert_eq!(done[0].end_ms, 50);
        assert_eq!(pending.len(), 1);
        assert_eq!(pending[0].original, "next");
    }

    #[test]
    fn lookahead_e_resume_pending_cues_and_signs_without_rescan() {
        let raw = vec![cue(0, 10, "one", false), cue(20, 30, "two", false)];
        let (done, pending) = split_pending_cues_from_checkpoint(&raw, &[cue(0, 10, "one", true)]);
        assert_eq!((done.len(), pending.len()), (1, 1));
        let pending_signs = pending_ocr_signs(&[sign(0, "one", ""), sign(20, "two", "")], &[sign(0, "one", "translated"), sign(20, "two", "")]);
        assert_eq!(pending_signs.len(), 1);
        assert_eq!(pending_signs[0].original, "two");
        let mut work = std::collections::VecDeque::from([0, 1]);
        let mut next = 2;
        assert_eq!(next_ocr_pair(&mut work, &mut next, 3), Some((Some(0), None)));
        assert_eq!(next_ocr_pair(&mut work, &mut next, 3), Some((Some(1), Some(2))));
    }

    #[tokio::test]
    async fn lookahead_f_translation_failure_does_not_cancel_scan() {
        let (scan, translation) = join_ocr_pair(async { Ok::<_, &str>(1) }, async { Err::<(), _>("translation") }).await;
        assert_eq!(scan, Ok(1));
        assert_eq!(translation, Err("translation"));
        let mut work = std::collections::VecDeque::from([scan.unwrap()]);
        let mut next = 2;
        assert_eq!(next_ocr_pair(&mut work, &mut next, 3), Some((Some(1), Some(2))));
    }

    #[tokio::test]
    async fn lookahead_g_ocr_failure_waits_for_translation() {
        let (finish_tx, finish_rx) = oneshot::channel();
        let mut pair = Box::pin(join_ocr_pair(async { Err::<(), _>("ocr") }, async { finish_rx.await.unwrap(); "saved" }));
        poll_fn(|cx| { assert!(pair.as_mut().poll(cx).is_pending()); Poll::Ready(()) }).await;
        finish_tx.send(()).unwrap();
        let (scan, translated) = pair.await;
        assert_eq!(scan, Err("ocr"));
        assert_eq!(translated, "saved");
    }

    #[tokio::test]
    async fn lookahead_h_cancel_drops_both_before_writes() {
        let writes = Arc::new(Mutex::new(Vec::new()));
        let (scan_tx, scan_rx) = oneshot::channel::<()>();
        let (tr_tx, tr_rx) = oneshot::channel::<()>();
        {
            let scan_writes = writes.clone();
            let tr_writes = writes.clone();
            let mut pair = Box::pin(join_ocr_pair(async move { if scan_rx.await.is_ok() { scan_writes.lock().unwrap().push("raw"); } }, async move { if tr_rx.await.is_ok() { tr_writes.lock().unwrap().push("bundle"); } }));
            poll_fn(|cx| { assert!(pair.as_mut().poll(cx).is_pending()); Poll::Ready(()) }).await;
        }
        assert!(scan_tx.send(()).is_err());
        assert!(tr_tx.send(()).is_err());
        assert!(writes.lock().unwrap().is_empty());
    }
}

fn reset_ocr_evidence_for_scan(data_dir: &Path, video_id: &str, resume: bool, enabled: bool) {
    if enabled && !resume { let _ = crate::ocr::evidence::delete_ocr_evidence(data_dir, video_id); }
}

fn monotonic_progress(last: &mut u8, next: u8) -> u8 {
    *last = (*last).max(next);
    *last
}

fn ytdlp_lang_patterns(language: &str) -> &'static [&'static str] {
    match lang_key(language) {
        Some("vie") => &["vi", "vi.*"],
        Some("eng") => &["en", "en.*"],
        Some("zho") => &["zh.*", "zh"],
        Some("jpn") => &["ja", "ja.*"],
        Some("kor") => &["ko", "ko.*"],
        Some("fra") => &["fr", "fr.*"],
        Some("spa") => &["es", "es.*"],
        Some("deu") => &["de", "de.*"],
        Some("tha") => &["th", "th.*"],
        Some("ind") => &["id", "id.*"],
        Some("rus") => &["ru", "ru.*"],
        Some("por") => &["pt", "pt.*"],
        _ => &[],
    }
}

fn push_unique_lang(langs: &mut Vec<String>, pattern: &str) {
    if !pattern.is_empty() && !langs.iter().any(|existing| existing == pattern) {
        langs.push(pattern.to_string());
    }
}

fn subtitle_languages(info: &Value, target: &str) -> String {
    let mut langs = Vec::new();
    let video_language = info.get("language").and_then(Value::as_str).unwrap_or("");
    for pattern in ytdlp_lang_patterns(target) {
        push_unique_lang(&mut langs, pattern);
    }
    for pattern in ytdlp_lang_patterns(video_language) {
        push_unique_lang(&mut langs, pattern);
    }
    for fallback in ["en.*", "en", "ja", "ko", "zh.*", "vi"] {
        push_unique_lang(&mut langs, fallback);
    }
    // ponytail: cap manual languages at 32; raise the cap if wider coverage is needed.
    if let Some(subtitles) = info.get("subtitles").and_then(Value::as_object) {
        let mut keys: Vec<_> = subtitles.iter().filter(|(lang, tracks)| {
            lang.len() <= 35 && lang.bytes().all(|c| c.is_ascii_alphanumeric() || c == b'-' || c == b'_')
                && tracks.as_array().is_some_and(|tracks| !tracks.is_empty())
        }).map(|(lang, _)| lang.as_str()).collect();
        keys.sort_by_key(|lang| (!languages_match(lang, target), !languages_match(lang, video_language), *lang));
        for key in keys.into_iter().take(32) {
            push_unique_lang(&mut langs, key);
        }
    }
    langs.join(",")
}

fn select_vtt(dir: &Path, target: &str, video_language: &str) -> Vec<PathBuf> {
    let mut paths: Vec<_> = fs::read_dir(dir).into_iter().flatten().flatten().map(|entry| entry.path())
        .filter(|path| path.extension().and_then(|ext| ext.to_str()) == Some("vtt"))
        .collect();
    paths.sort_by_key(|path| {
        let lang = path.file_stem().and_then(|stem| stem.to_str()).and_then(|stem| stem.strip_prefix("sub.")).unwrap_or("");
        (!languages_match(lang, target), !languages_match(lang, video_language), !languages_match(lang, "en"), path.clone())
    });
    paths
}

fn caption_source(cues: &mut [SubtitleCue], manual: bool, lang: &str, target: &str) -> &'static str {
    if manual && languages_match(lang, target) {
        for cue in cues { cue.translated = cue.original.clone(); cue.state = CueState::Passthrough; }
        "youtube-cc-target"
    } else {
        "youtube-cc"
    }
}

fn should_try_auto_cc_before_ocr(
    prefer_ocr_over_auto_cc: bool,
    ocr_mode: &str,
    ocr_ready: bool,
    prefer_whisper_over_auto_cc: bool,
    use_whisper_fallback: bool,
) -> bool {
    let skip_auto_cc_for_ocr = prefer_ocr_over_auto_cc && ocr_mode != "off" && ocr_ready;
    let prefer_whisper = prefer_whisper_over_auto_cc && use_whisper_fallback;
    !skip_auto_cc_for_ocr && !prefer_whisper
}

fn should_try_auto_cc_after_ocr_miss(
    skip_auto_cc_for_ocr: bool,
    prefer_whisper_over_auto_cc: bool,
    use_whisper_fallback: bool,
) -> bool {
    let prefer_whisper = prefer_whisper_over_auto_cc && use_whisper_fallback;
    skip_auto_cc_for_ocr && !prefer_whisper
}

#[allow(clippy::too_many_arguments)]
async fn fetch_yt_vtt_bundle(
    ytdlp: &Path,
    bin_dir: &Path,
    cookies_browser: &str,
    url: &str,
    tmp_dir: &Path,
    sub_langs: &str,
    target_lang: &str,
    video_language: &str,
    manual: bool,
) -> Option<ExtractedRawBundle> {
    let _ = fs::create_dir_all(tmp_dir);
    let out_tmpl = tmp_dir.join("sub").to_string_lossy().to_string();
    let mut args = vec![
        "--skip-download",
        "--no-playlist",
        if manual { "--write-subs" } else { "--write-auto-subs" },
        "--sub-format",
        "vtt",
        "--sub-langs",
        sub_langs,
        "-o",
        &out_tmpl,
    ];
    if !cookies_browser.is_empty() {
        args.extend(["--cookies-from-browser", cookies_browser]);
    }
    args.push(url);
    let _ = ytdlp_command(ytdlp, bin_dir, tmp_dir).ok()?
        .args(&args)
        .output()
        .await;
    for vtt_path in select_vtt(tmp_dir, target_lang, video_language) {
        let raw = fs::read_to_string(&vtt_path).unwrap_or_default();
        let mut cues = parse_vtt_or_srt(&raw);
        if !cues.is_empty() {
            let lang = vtt_path
                .file_stem()
                .and_then(|s| s.to_str())
                .and_then(|s| s.strip_prefix("sub."))
                .unwrap_or("");
            let mut source = caption_source(&mut cues, manual, lang, target_lang);
            if !manual && languages_match(lang, target_lang) && languages_match(video_language, target_lang) {
                for cue in &mut cues {
                    cue.translated = cue.original.clone();
                }
                source = "youtube-cc-target";
            }
            let _ = fs::remove_dir_all(tmp_dir);
            return Some(ExtractedRawBundle {
                source: source.to_string(),
                ocr_engine: None,
                hardsub_box: None,
                cues,
                signs: Vec::new(),
                memory: TranslationMemory::default(),
            });
        }
        let _ = fs::remove_file(vtt_path);
    }
    None
}

fn should_fallback_after_ocr_error(err: &str, translation_failed: bool, force_ocr: bool, config: &AppConfig) -> bool {
    !err.starts_with(ALREADY_TARGET_LANG_PREFIX)
        && !translation_failed
        && !force_ocr
        && config.ocr_mode != "ocr_only"
        && config.use_whisper_fallback
}

pub(crate) fn resolve_sub_tmp_dir(temp_dir: &str, video_id: &str, has_partial_raw: bool) -> PathBuf {
    if has_partial_raw {
        PathBuf::from(temp_dir).join(format!("sub_{video_id}"))
    } else {
        let run_tag = &uuid::Uuid::new_v4().simple().to_string()[..8];
        PathBuf::from(temp_dir).join(format!("sub_{video_id}_{run_tag}"))
    }
}

#[allow(clippy::too_many_arguments)]
async fn extract_raw_cues<F>(
    data_dir: &Path,
    bin_dir: &Path,
    config: &AppConfig,
    url: &str,
    video_id: &str,
    title: &str,
    allow_auto_skip_same_lang: bool,
    local_media_path: Option<&Path>,
    active_run_id: Option<&str>,
    on_event: &F,
) -> Result<ExtractedRawBundle, String>
where
    F: Fn(TranslateEvent),
{
    let _sweep_guard = crate::temp_sweep::SWEEP_LOCK.read().await;
    let ytdlp = find_binary("yt-dlp", bin_dir);
    let force_source = take_source_override(data_dir, video_id);
    let existing_raw = if force_source.is_some() {
        None
    } else {
        load_raw_cache(data_dir, video_id)
            .filter(|r| r.partial && (r.source == "whisper" || r.source.starts_with("hardsub-ocr")))
    };
    let tmp_dir = resolve_sub_tmp_dir(&config.temp_dir, video_id, existing_raw.is_some());
    if existing_raw.is_none() && tmp_dir.exists() {
        fs::remove_dir_all(&tmp_dir).map_err(|e| format!("Failed to clear subtitle temp directory: {e}"))?;
    }
    fs::create_dir_all(&tmp_dir).map_err(|e| e.to_string())?;

    let ocr_ready = crate::ocr::is_ocr_ready(data_dir);
    let skip_auto_cc_for_ocr =
        config.prefer_ocr_over_auto_cc && config.ocr_mode != "off" && ocr_ready;
    let prefer_whisper = config.prefer_whisper_over_auto_cc && config.use_whisper_fallback;
    let can_fetch_yt_captions =
        crate::media_source::valid_youtube_media_url(url) && ytdlp.is_some() && existing_raw.is_none() && force_source.is_none();
    let mut yt_meta: Option<(String, String)> = None;

    if let Some(lp) = local_media_path.filter(|_| url.is_empty() && existing_raw.is_none() && force_source.is_none()) {
        if let Ok(probe) = crate::media_probe::probe_media_file(bin_dir, lp).await {
            if let Some(sub_stream) = probe.subtitle_streams.iter().find(|s| {
                matches!(
                    s.codec.as_str(),
                    "subrip" | "ass" | "ssa" | "webvtt" | "mov_text" | "srt"
                ) && s
                    .language
                    .as_deref()
                    .is_none_or(|lang| !languages_match(lang, &config.target_lang))
            }) {
                let srt_path = tmp_dir.join("embedded.srt");
                if crate::media_probe::extract_embedded_subtitle_srt(
                    bin_dir,
                    lp,
                    sub_stream.index,
                    &srt_path,
                )
                .await
                .is_ok()
                {
                    if let Ok(raw_srt) = fs::read_to_string(&srt_path) {
                        let cues = parse_vtt_or_srt(&raw_srt);
                        if !cues.is_empty() {
                            return Ok(ExtractedRawBundle {
                                source: "embedded-sub".to_string(),
                                ocr_engine: None,
                                hardsub_box: None,
                                cues,
                                signs: Vec::new(),
                                memory: TranslationMemory::default(),
                            });
                        }
                    }
                }
            }
        }
    }

    if can_fetch_yt_captions {
        let ytdlp_bin = ytdlp.as_deref().ok_or_else(|| "yt-dlp is not installed".to_string())?;
        let mut info_args = vec!["--dump-single-json", "--skip-download", "--no-playlist"];
        if !config.cookies_browser.is_empty() {
            info_args.extend(["--cookies-from-browser", &config.cookies_browser]);
        }
        info_args.push(url);
        let info = ytdlp_command(ytdlp_bin, bin_dir, &tmp_dir)?.args(&info_args)
            .output().await.ok().filter(|out| out.status.success())
            .and_then(|out| serde_json::from_slice::<Value>(&out.stdout).ok()).unwrap_or_default();
        let video_language = info.get("language").and_then(Value::as_str).unwrap_or("").to_string();
        let sub_langs = subtitle_languages(&info, &config.target_lang);

        // 1. Always try YT Manual CC first
        if let Some(bundle) = fetch_yt_vtt_bundle(
            ytdlp_bin,
            bin_dir,
            &config.cookies_browser,
            url,
            &tmp_dir,
            &sub_langs,
            &config.target_lang,
            &video_language,
            true,
        )
        .await
        {
            return Ok(bundle);
        }

        // 2. Try YT Auto CC before OCR when neither OCR nor Whisper takes precedence
        if should_try_auto_cc_before_ocr(
            config.prefer_ocr_over_auto_cc,
            &config.ocr_mode,
            ocr_ready,
            config.prefer_whisper_over_auto_cc,
            config.use_whisper_fallback,
        ) {
            if let Some(bundle) = fetch_yt_vtt_bundle(
                ytdlp_bin,
                bin_dir,
                &config.cookies_browser,
                url,
                &tmp_dir,
                &sub_langs,
                &config.target_lang,
                &video_language,
                false,
            )
            .await
            {
                if allow_auto_skip_same_lang && bundle.source == "youtube-cc-target" {
                    return Err(format!(
                        "{ALREADY_TARGET_LANG_PREFIX}Video đã cùng ngôn ngữ đích — không cần dịch AI"
                    ));
                }
                return Ok(bundle);
            }
        }
        yt_meta = Some((video_language, sub_langs));
    }

    // 3. Hardsub & On-Screen Sign Video OCR branch (Apple Vision on macOS / PP-OCRv4 ONNX on Win & Linux)
    let force_ocr = force_source.as_deref() == Some("ocr");
    let force_whisper = force_source.as_deref() == Some("whisper");
    let has_partial_ocr = existing_raw
        .as_ref()
        .is_some_and(|r| r.source.starts_with("hardsub-ocr"));
    let should_try_ocr = (has_partial_ocr || existing_raw.is_none())
        && !force_whisper
        && (force_ocr
            || has_partial_ocr
            || (config.ocr_mode != "off" && (config.ocr_mode == "ocr_only" || ocr_ready)));

    if should_try_ocr {
        let ffmpeg_for_ocr = find_binary("ffmpeg", bin_dir)
            .ok_or_else(|| "ffmpeg is required for Hardsub Video OCR".to_string())?;
        let mut translation_failed = false;
        match run_progressive_ocr_and_translate(
            data_dir,
            bin_dir,
            config,
            ytdlp.as_deref(),
            &ffmpeg_for_ocr,
            url,
            video_id,
            title,
            &tmp_dir,
            force_ocr,
            allow_auto_skip_same_lang,
            local_media_path,
            active_run_id,
            &mut translation_failed,
            on_event,
        )
        .await
        {
            Ok(Some(bundle_out)) => {
                return Ok(bundle_out);
            }
            Ok(None) => {
                // OCR found no hardsub -> proceed to Auto CC (if !prefer_whisper) or Whisper
            }
            Err(err) => {
                if !should_fallback_after_ocr_error(&err, translation_failed, force_ocr, config) {
                    let _ = fs::remove_dir_all(&tmp_dir);
                    return Err(err);
                }
                on_event(TranslateEvent::stage(
                    18,
                    "prepare",
                    "preparing",
                    "prepare",
                    format!("OCR skipped ({err}), falling back..."),
                ));
            }
        }
    }

    // 4a. If OCR took precedence over Auto CC and found no hardsub (and Whisper does NOT override Auto CC),
    // try YT Auto CC now before falling back to Whisper STT.
    if can_fetch_yt_captions
        && should_try_auto_cc_after_ocr_miss(
            skip_auto_cc_for_ocr,
            config.prefer_whisper_over_auto_cc,
            config.use_whisper_fallback,
        )
    {
        if let (Some(ytdlp_bin), Some((ref video_language, ref sub_langs))) =
            (ytdlp.as_deref(), yt_meta.as_ref())
        {
            if let Some(bundle) = fetch_yt_vtt_bundle(
                ytdlp_bin,
                bin_dir,
                &config.cookies_browser,
                url,
                &tmp_dir,
                sub_langs,
                &config.target_lang,
                video_language,
                false,
            )
            .await
            {
                if allow_auto_skip_same_lang && bundle.source == "youtube-cc-target" {
                    return Err(format!(
                        "{ALREADY_TARGET_LANG_PREFIX}Video đã cùng ngôn ngữ đích — không cần dịch AI"
                    ));
                }
                return Ok(bundle);
            }
        }
    }

    if allow_auto_skip_same_lang && !force_whisper {
        if let Some((ref video_language, _)) = yt_meta {
            if !video_language.is_empty() && languages_match(video_language, &config.target_lang) {
                let _ = fs::remove_dir_all(&tmp_dir);
                return Err(format!(
                    "{ALREADY_TARGET_LANG_PREFIX}Video đã cùng ngôn ngữ đích — không cần dịch AI"
                ));
            }
        }
    }

    // 4b. Whisper STT (and if prefer_whisper was enabled and Whisper fails, rescue with YT Auto CC)
    match extract_whisper_cues(
        data_dir,
        bin_dir,
        config,
        ytdlp.as_deref(),
        url,
        video_id,
        title,
        &tmp_dir,
        existing_raw,
        allow_auto_skip_same_lang,
        local_media_path,
        active_run_id,
        on_event,
    )
    .await
    {
        Ok(bundle) => Ok(bundle),
        Err(whisper_err) => {
            if whisper_err.starts_with(ALREADY_TARGET_LANG_PREFIX) {
                let _ = fs::remove_dir_all(&tmp_dir);
                return Err(whisper_err);
            }
            if can_fetch_yt_captions && prefer_whisper {
                if let (Some(ytdlp_bin), Some((ref video_language, ref sub_langs))) =
                    (ytdlp.as_deref(), yt_meta.as_ref())
                {
                    if let Some(bundle) = fetch_yt_vtt_bundle(
                        ytdlp_bin,
                        bin_dir,
                        &config.cookies_browser,
                        url,
                        &tmp_dir,
                        sub_langs,
                        &config.target_lang,
                        video_language,
                        false,
                    )
                    .await
                    {
                        if allow_auto_skip_same_lang && bundle.source == "youtube-cc-target" {
                            return Err(format!(
                                "{ALREADY_TARGET_LANG_PREFIX}Video đã cùng ngôn ngữ đích — không cần dịch AI"
                            ));
                        }
                        return Ok(bundle);
                    }
                }
            }
            let _ = fs::remove_dir_all(&tmp_dir);
            Err(whisper_err)
        }
    }
}

#[allow(clippy::too_many_arguments)]
#[allow(clippy::too_many_arguments)]
async fn extract_whisper_cues<F>(
    data_dir: &Path,
    bin_dir: &Path,
    config: &AppConfig,
    _ytdlp: Option<&Path>,
    url: &str,
    video_id: &str,
    title: &str,
    tmp_dir: &Path,
    existing_raw: Option<RawCuesCache>,
    allow_auto_skip_same_lang: bool,
    local_media_path: Option<&Path>,
    active_run_id: Option<&str>,
    on_event: &F,
) -> Result<ExtractedRawBundle, String>
where
    F: Fn(TranslateEvent),
{
    if !config.use_whisper_fallback {
        let _ = fs::remove_dir_all(tmp_dir);
        return Err(
            "No YouTube captions found (and whisper.cpp fallback is disabled).".to_string(),
        );
    }

    let is_cloud = config.whisper_mode == "cloud";
    if is_cloud && config.whisper_cloud_api_key.trim().is_empty() {
        let _ = fs::remove_dir_all(tmp_dir);
        return Err("Whisper Cloud API Key is required (configure in AI & Translate)".to_string());
    }

    let whisper = if is_cloud {
        None
    } else {
        Some(
            find_binary("whisper-cli", bin_dir)
                .or_else(|| find_binary("whisper", bin_dir))
                .ok_or_else(|| {
                    let _ = fs::remove_dir_all(tmp_dir);
                    "No YouTube captions found. Install whisper.cpp (brew install whisper-cpp) for audio transcription.".to_string()
                })?,
        )
    };

    let ffmpeg = find_binary("ffmpeg", bin_dir)
        .ok_or_else(|| "ffmpeg is required for whisper transcription".to_string())?;
    let mut total_duration_ms = None;
    let mut chunk_files = if existing_raw.is_some() {
        list_chunk_audio(tmp_dir, is_cloud)
    } else {
        Vec::new()
    };

    let seg_seconds = if is_cloud { "1200" } else { "1800" };
    let seg_pattern = tmp_dir.join(if is_cloud {
        "chunk_%03d.mp3"
    } else {
        "chunk_%03d.wav"
    });

    if chunk_files.is_empty() {
        let audio_raw = tmp_dir.join("audio.m4a");
        crate::media_source::resolve_media(
            data_dir, bin_dir, config, local_media_path, url, video_id,
            &audio_raw, crate::media_source::MediaKind::Audio,
        ).await?;

        if audio_raw.is_file() {
            if let Ok(probe) = Command::new(&ffmpeg)
                .args(["-hide_banner", "-i", &audio_raw.to_string_lossy()])
                .output()
                .await
            {
                let (duration, _, _) = crate::ocr::pipeline::parse_ffmpeg_probe_stderr(
                    &String::from_utf8_lossy(&probe.stderr),
                );
                total_duration_ms = (duration > 0).then_some(duration);
            }
            if allow_auto_skip_same_lang {
                let dur_secs = (total_duration_ms.unwrap_or(60_000) as f64) / 1000.0;
                if let Ok(Some(audio)) = detect_audio_language_30s(
                    &audio_raw,
                    dur_secs,
                    false,
                    data_dir,
                    bin_dir,
                    config,
                )
                .await
                {
                    let is_same_lang_speech = audio.has_speech
                        && languages_match(&audio.language, &config.target_lang)
                        && audio.confidence.unwrap_or(0.0) >= 0.70;
                    let is_no_speech = !audio.has_speech && audio.both_samples_without_speech;
                    if is_same_lang_speech || is_no_speech {
                        let _ = fs::remove_file(&audio_raw);
                        let _ = fs::remove_dir_all(tmp_dir);
                        return Err(format!(
                            "{ALREADY_TARGET_LANG_PREFIX}Video đã cùng ngôn ngữ đích — không cần dịch AI"
                        ));
                    }
                }
            }
            on_event(TranslateEvent::stage(
                20,
                "prepare",
                "preparing",
                "prepare",
                "Preparing audio chunks...",
            ));
            let mut ff_args = vec![
                "-y".to_string(),
                "-i".to_string(),
                audio_raw.to_string_lossy().to_string(),
                "-vn".to_string(),
                "-ar".to_string(),
                "16000".to_string(),
                "-ac".to_string(),
                "1".to_string(),
            ];
            if is_cloud {
                ff_args.extend(["-b:a".to_string(), "48k".to_string()]);
            }
            ff_args.extend([
                "-f".to_string(),
                "segment".to_string(),
                "-segment_time".to_string(),
                seg_seconds.to_string(),
                seg_pattern.to_string_lossy().to_string(),
            ]);
            let ff_out = Command::new(&ffmpeg)
                .args(&ff_args)
                .output()
                .await
                .map_err(|e| format!("ffmpeg failed: {e}"))?;

            let _ = fs::remove_file(&audio_raw);
            if !ff_out.status.success() {
                let _ = fs::remove_dir_all(tmp_dir);
                return Err("Failed to convert audio chunks".to_string());
            }
        } else {
            return Err("Failed to prepare audio for Whisper".to_string());
        }

        chunk_files = list_chunk_audio(tmp_dir, is_cloud);
        if let Some(ref raw) = existing_raw {
            chunk_files.retain(|p| {
                let keep = parse_chunk_index(p).unwrap_or(0) >= raw.completed_chunks;
                if !keep {
                    let _ = fs::remove_file(p);
                }
                keep
            });
        }
    } else {
        on_event(TranslateEvent::stage(
            20,
            "prepare",
            "preparing",
            "prepare",
            "Resuming Whisper from remaining audio chunks...",
        ));
    }

    let model_name = if config.whisper_model.is_empty() {
        "small"
    } else {
        config.whisper_model.as_str()
    };
    let model_path = whisper_model_path(data_dir, model_name);
    if !is_cloud && !model_path.is_file() {
        let _ = fs::remove_dir_all(tmp_dir);
        return Err(format!(
            "Whisper model 'ggml-{model_name}.bin' is not downloaded. Go to AI & Translate to download it."
        ));
    }

    if chunk_files.is_empty() && existing_raw.is_none() {
        let _ = fs::remove_dir_all(tmp_dir);
        return Err("No audio chunks produced by ffmpeg".to_string());
    }

    let chunk_ms: u64 = if is_cloud { 1200 * 1000 } else { 1800 * 1000 };
    let total_chunks = existing_raw
        .as_ref()
        .map(|r| r.total_chunks)
        .filter(|&n| n > 0)
        .unwrap_or(chunk_files.len())
        .max(chunk_files.len());
    let mut raw_all: Vec<SubtitleCue> = existing_raw
        .as_ref()
        .map(|r| r.cues.clone())
        .unwrap_or_default();
    let existing_partial =
        load_cached_subtitles(data_dir, video_id, &config.target_lang).filter(|b| b.partial);
    let mut memory = existing_partial
        .as_ref()
        .map(TranslationMemory::from_bundle)
        .unwrap_or_default();
    let mut translated_all: Vec<SubtitleCue> = existing_partial.map(|b| b.cues).unwrap_or_default();
    let mut requests = 0usize;
    let mut quota_exhausted = false;

    if existing_raw.is_some() && !raw_all.is_empty() {
        on_event(TranslateEvent::milestone(
            20,
            "prepare",
            Some("whisper"),
            "cache_loaded",
            &raw_all,
            total_duration_ms,
        ));
    }
    if translated_all.len() < raw_all.len() {
        let latest_cfg = config;
        let start_idx = translated_all.len();
        on_event(TranslateEvent::stage(
            22,
            "process",
            "translating",
            "translate",
            "Resuming translation of already transcribed chunk...",
        ));
        quota_exhausted = translate_cue_batches(
            &mut raw_all[start_idx..],
            &mut translated_all,
            data_dir,
            video_id,
            title,
            &latest_cfg,
            &mut memory,
            None,
            on_event,
            22,
            total_duration_ms,
            get_playhead(video_id),
            &mut requests,
            active_run_id,
        )
        .await?;
    }

    let whisper_lang = if config.whisper_language.trim().is_empty() {
        "auto"
    } else {
        config.whisper_language.trim()
    };
    let vad_model = if !is_cloud {
        crate::tools::ensure_whisper_vad_model(data_dir).await.ok()
    } else {
        None
    };

    let mut speaker_tracker = crate::diarize::SpeakerTracker::new();
    let yamnet_session: std::sync::Arc<std::sync::Mutex<Option<ort::session::Session>>> =
        std::sync::Arc::new(std::sync::Mutex::new(None));

    for (idx, chunk_wav) in chunk_files.iter().enumerate() {
        let chunk_idx = parse_chunk_index(chunk_wav).unwrap_or(idx);
        let base_pct = 20 + (((chunk_idx * 75) / total_chunks.max(1)) as u8);
        let mode_label = if is_cloud { "Whisper Cloud" } else { "Whisper" };
        on_event(TranslateEvent::stage(
            base_pct,
            "process",
            "recognizing",
            "whisper",
            format!(
                "{mode_label} chunk {}/{total_chunks} ({base_pct}%)",
                chunk_idx + 1
            ),
        ));
        let offset_ms = (chunk_idx as u64) * chunk_ms;

        let latest_cfg = config;
        let needs_pcm_wav =
            is_cloud && (config.skip_music_whisper || latest_cfg.use_speaker_diarization);
        let temp_pcm_wav = if needs_pcm_wav {
            let p = tmp_dir.join(format!("chunk_{chunk_idx:03}_pcm.wav"));
            let ok = Command::new(&ffmpeg)
                .args([
                    "-y",
                    "-i",
                    &chunk_wav.to_string_lossy(),
                    "-ar",
                    "16000",
                    "-ac",
                    "1",
                    &p.to_string_lossy(),
                ])
                .output()
                .await
                .map(|o| o.status.success())
                .unwrap_or(false);
            if ok && p.is_file() {
                Some(p)
            } else {
                None
            }
        } else {
            None
        };
        let wav_for_ort = temp_pcm_wav.as_deref().unwrap_or(chunk_wav);

        let precomputed_yamnet = if config.skip_music_whisper {
            if crate::yamnet::ensure_yamnet_model(data_dir).await.is_ok() {
                let d_dir = data_dir.to_path_buf();
                let w_path = wav_for_ort.to_path_buf();
                let sens = config.yamnet_sensitivity.clone();
                let ys_arc = yamnet_session.clone();
                let (muted, scores) = tokio::task::spawn_blocking(move || {
                    let mut guard = ys_arc.lock().unwrap_or_else(|e| e.into_inner());
                    crate::yamnet::filter_music_and_singing_wav_with_scores(
                        &d_dir, &w_path, &sens, &mut guard,
                    )
                })
                .await
                .ok()
                .and_then(|r| r.ok())
                .unwrap_or((0, Vec::new()));
                if muted > 0 && temp_pcm_wav.is_some() {
                    let _ = Command::new(&ffmpeg)
                        .args([
                            "-y",
                            "-i",
                            &wav_for_ort.to_string_lossy(),
                            "-b:a",
                            "48k",
                            &chunk_wav.to_string_lossy(),
                        ])
                        .output()
                        .await;
                }
                if scores.is_empty() {
                    None
                } else {
                    Some(scores)
                }
            } else {
                None
            }
        } else {
            None
        };

        let mut chunk_cues = if is_cloud {
            transcribe_chunk_cloud(config, chunk_wav, whisper_lang, offset_ms).await?
        } else {
            let whisper_bin = whisper.as_ref().ok_or("whisper-cli missing")?;
            let srt_prefix = tmp_dir.join(format!("whisper_out_{chunk_idx:03}"));
            let mut wh_args = vec![
                "-m".to_string(),
                model_path.to_string_lossy().to_string(),
                "-l".to_string(),
                whisper_lang.to_string(),
                "-mc".to_string(),
                "0".to_string(),
                "-et".to_string(),
                "2.4".to_string(),
                "-bs".to_string(),
                "1".to_string(),
            ];
            if let Some(ref vad_path) = vad_model {
                wh_args.push("--vad".to_string());
                wh_args.push("-vm".to_string());
                wh_args.push(vad_path.to_string_lossy().to_string());
            }
            wh_args.extend([
                "-f".to_string(),
                chunk_wav.to_string_lossy().to_string(),
                "-osrt".to_string(),
                "-of".to_string(),
                srt_prefix.to_string_lossy().to_string(),
            ]);
            let wh_out = Command::new(whisper_bin)
                .args(&wh_args)
                .env("PATH", build_env_path(bin_dir))
                .output()
                .await
                .map_err(|e| format!("whisper-cli failed: {e}"))?;

            let srt_path = tmp_dir.join(format!("whisper_out_{chunk_idx:03}.srt"));
            if !wh_out.status.success() || !srt_path.is_file() {
                let err = String::from_utf8_lossy(&wh_out.stderr).trim().to_string();
                return Err(if err.is_empty() {
                    "Whisper transcription failed".to_string()
                } else {
                    err
                });
            }

            let srt_raw = fs::read_to_string(&srt_path).unwrap_or_default();
            let mut raw_chunk_cues = Vec::new();
            for mut cue in parse_vtt_or_srt(&srt_raw) {
                cue.start_ms += offset_ms;
                cue.end_ms += offset_ms;
                let max_ms = (estimate_max_cue_sec(&cue.original) * 1000.0) as u64;
                if cue.end_ms.saturating_sub(cue.start_ms) > max_ms + 1000 {
                    cue.start_ms = cue.end_ms.saturating_sub(max_ms).max(cue.start_ms);
                }
                raw_chunk_cues.push(cue);
            }
            repair_whisper_chunk_cues(
                raw_chunk_cues,
                chunk_wav,
                offset_ms,
                &tmp_dir,
                chunk_idx,
                whisper_bin,
                &ffmpeg,
                &model_path,
                whisper_lang,
                bin_dir,
            )
            .await
        };
        cleanup_whisper_cues(&mut chunk_cues);

        let latest_cfg = config;
        let speaker_hints = if latest_cfg.use_speaker_diarization
            && crate::diarize::ensure_wespeaker_model(data_dir)
                .await
                .is_ok()
        {
            match speaker_tracker.diarize_chunk_with_yamnet(
                data_dir,
                wav_for_ort,
                offset_ms,
                &chunk_cues,
                precomputed_yamnet.as_deref(),
            ) {
                Ok(pairs) => {
                    let mut hints = Vec::with_capacity(pairs.len());
                    for (i, (hint, code)) in pairs.into_iter().enumerate() {
                        if i < chunk_cues.len() {
                            chunk_cues[i].speaker = code;
                        }
                        hints.push(hint);
                    }
                    Some(hints)
                }
                Err(e) => {
                    eprintln!("[diarize] speaker_tracker.diarize_chunk failed: {e}");
                    if let Ok(mut f) = fs::OpenOptions::new()
                        .create(true)
                        .append(true)
                        .open(data_dir.join("diarize.log"))
                    {
                        use std::io::Write;
                        let _ = writeln!(f, "chunk {chunk_idx}: err: {e}");
                    }
                    None
                }
            }
        } else {
            None
        };
        if let Some(ref p) = temp_pcm_wav {
            let _ = fs::remove_file(p);
        }
        raw_all.extend(chunk_cues.clone());
        on_event(TranslateEvent::milestone(
            base_pct,
            "process",
            Some("whisper"),
            "transcription_complete",
            &raw_all,
            total_duration_ms,
        ));
        let completed_chunks = chunk_idx + 1;
        let chunk_scanned_ms =
            ((completed_chunks as u64) * chunk_ms).min(total_duration_ms.unwrap_or(u64::MAX));
        raw_cache_checkpoint(save_raw_cache_full(
            data_dir,
            video_id,
            "whisper",
            None,
            None,
            &[],
            &raw_all,
            completed_chunks < total_chunks,
            completed_chunks,
            total_chunks,
            None,
            Some(chunk_scanned_ms),
            total_duration_ms,
            active_run_id,
        ));
        let _ = fs::remove_file(chunk_wav);

        let tr_pct = 20 + ((((chunk_idx * 75) + 40) / total_chunks.max(1)) as u8).min(78);
        if languages_match(whisper_lang, &latest_cfg.target_lang) {
            for cue in chunk_cues.iter_mut() {
                cue.translated = cue.original.clone();
                cue.state = CueState::Passthrough;
                translated_all.push(cue.clone());
            }
            dedupe_checkpoint_cues(&mut translated_all);
            on_event(TranslateEvent::milestone(
                tr_pct,
                "process",
                Some("translate"),
                "translation_complete",
                &translated_all,
                total_duration_ms,
            ));
        } else {
            on_event(TranslateEvent::stage(
                tr_pct,
                "process",
                "translating",
                "translate",
                format!(
                    "Translating chunk {}/{total_chunks} ({tr_pct}%)",
                    chunk_idx + 1
                ),
            ));
            quota_exhausted |= translate_cue_batches(
                &mut chunk_cues,
                &mut translated_all,
                data_dir,
                video_id,
                title,
                &latest_cfg,
                &mut memory,
                speaker_hints.as_deref(),
                on_event,
                tr_pct,
                total_duration_ms,
                get_playhead(video_id),
                &mut requests,
                active_run_id,
            )
            .await?;
        }
    }

    let _ = fs::remove_dir_all(tmp_dir);
    if raw_all.is_empty() {
        return Err("Whisper produced empty subtitles".to_string());
    }
    if quota_exhausted {
        return Err("Translation request quota reached; subtitles remain partial".to_string());
    }
    Ok(ExtractedRawBundle {
        source: "whisper".to_string(),
        ocr_engine: None,
        hardsub_box: None,
        cues: translated_all,
        signs: Vec::new(),
        memory,
    })
}

async fn call_llm(config: &AppConfig, prompt: &str) -> Result<String, String> {
    let delays = [1500_u64, 3000, 6000];
    let mut last_err = String::new();
    for attempt in 0..=delays.len() {
        match call_llm_once(config, prompt).await {
            Ok(text) => return Ok(text),
            Err(err) => {
                let retryable = err.contains("HTTP 503") || err.contains("HTTP 429");
                last_err = err;
                if retryable && attempt < delays.len() {
                    tokio::time::sleep(std::time::Duration::from_millis(delays[attempt])).await;
                    continue;
                }
                return Err(last_err);
            }
        }
    }
    Err(last_err)
}

fn complete_stream_lines(text: &str) -> Vec<(usize, String)> {
    let bytes = text.as_bytes();
    let Some(root) = bytes.iter().position(|byte| *byte == b'{') else { return Vec::new() };
    let mut stack = Vec::new();
    let mut string_start = None;
    let mut escaped = false;
    let mut lines_depth = None;
    let mut object_start = None;
    let mut result = Vec::new();
    let mut index = root;
    while index < bytes.len() {
        let byte = bytes[index];
        if let Some(start) = string_start {
            if escaped { escaped = false; }
            else if byte == b'\\' { escaped = true; }
            else if byte == b'"' {
                string_start = None;
                if stack.len() == 1 && lines_depth.is_none()
                    && serde_json::from_slice::<String>(&bytes[start..=index]).ok().as_deref() == Some("lines")
                {
                    let mut next = index + 1;
                    while next < bytes.len() && bytes[next].is_ascii_whitespace() { next += 1; }
                    if bytes.get(next) == Some(&b':') {
                        next += 1;
                        while next < bytes.len() && bytes[next].is_ascii_whitespace() { next += 1; }
                        if bytes.get(next) == Some(&b'[') {
                            stack.push(b'[');
                            lines_depth = Some(stack.len());
                            index = next;
                        }
                    }
                }
            }
        } else {
            match byte {
                b'"' => string_start = Some(index),
                b'{' | b'[' => {
                    if byte == b'{' && lines_depth == Some(stack.len()) { object_start = Some(index); }
                    stack.push(byte);
                }
                b'}' | b']' => {
                    if stack.pop() != Some(if byte == b'}' { b'{' } else { b'[' }) { break; }
                    if byte == b'}' && lines_depth == Some(stack.len()) {
                        if let Some(start) = object_start.take() {
                            if let Ok(item) = serde_json::from_slice::<IndexedSubtitleLine>(&bytes[start..=index]) {
                                let translated = strip_speaker_hint_prefix(&item.t);
                                if !translated.is_empty() { result.push((item.i, translated)); }
                            }
                        }
                    }
                    if lines_depth.is_some_and(|depth| stack.len() < depth) { break; }
                }
                _ => {}
            }
        }
        index += 1;
    }
    result
}

async fn read_translation_sse(mut response: reqwest::Response, initial: Vec<u8>, gemini: bool, batch: &ActiveBatchGuard) -> Result<String, String> {
    let mut bytes = initial;
    let mut event = Vec::new();
    let mut text = String::new();
    let mut finished = false;
    let mut eof = false;
    loop {
        while let Some(end) = bytes.iter().position(|byte| *byte == b'\n') {
            let mut line: Vec<u8> = bytes.drain(..=end).collect();
            line.pop();
            if line.last() == Some(&b'\r') { line.pop(); }
            if line.is_empty() {
                if event.is_empty() { continue; }
                let data = std::str::from_utf8(&event).map_err(|error| error.to_string())?;
                if data.trim() == "[DONE]" { finished = true; event.clear(); continue; }
                let value: Value = serde_json::from_str(data).map_err(|error| format!("Invalid stream event: {error}"))?;
                if !value["error"].is_null() {
                    let code = value["error"]["code"].as_u64().unwrap_or(0);
                    return Err(format!("LLM HTTP {code}: {}", value["error"]));
                }
                if gemini {
                    if let Some(parts) = value["candidates"][0]["content"]["parts"].as_array() {
                        for part in parts {
                            if let Some(fragment) = part["text"].as_str() { text.push_str(fragment); }
                        }
                    }
                    finished |= value["candidates"][0]["finishReason"].as_str().is_some();
                } else {
                    if let Some(fragment) = value["choices"][0]["delta"]["content"].as_str() { text.push_str(fragment); }
                    finished |= !value["choices"][0]["finish_reason"].is_null();
                }
                batch.update(complete_stream_lines(&text));
                event.clear();
            } else if let Some(data) = line.strip_prefix(b"data:") {
                if !event.is_empty() { event.push(b'\n'); }
                event.extend_from_slice(data.strip_prefix(b" ").unwrap_or(data));
            }
        }
        if eof { break; }
        match response.chunk().await.map_err(|error| format!("Stream interrupted: {error}"))? {
            Some(chunk) => bytes.extend_from_slice(&chunk),
            None => {
                eof = true;
                bytes.extend_from_slice(b"\n\n");
            }
        }
    }
    if !finished { return Err("Stream interrupted before completion".to_string()); }
    Ok(text)
}

async fn call_translation_stream(config: &AppConfig, prompt: &str, batch: &ActiveBatchGuard, unsupported: &std::sync::Mutex<std::collections::HashSet<String>>, endpoint_override: Option<&str>) -> Result<String, String> {
    let (base, key, model) = active_ai_creds(config);
    let service = format!("{}\n{}\n{}", config.ai_provider, base, model);
    if unsupported.lock().unwrap_or_else(|error| error.into_inner()).contains(&service) {
        return call_llm(config, prompt).await;
    }
    let model = if model.is_empty() { "gemini-3.8-flash" } else { &model };
    let gemini = config.ai_provider == "gemini";
    if gemini && key.is_empty() { return Err("Gemini API Key is required (configure in AI & Translate)".to_string()); }
    let endpoint = if let Some(endpoint) = endpoint_override {
        endpoint.to_string()
    } else if gemini {
        format!("https://generativelanguage.googleapis.com/v1beta/models/{model}:streamGenerateContent?alt=sse")
    } else {
        let base = if base.is_empty() { if config.ai_provider == "ollama" { "http://localhost:11434/v1" } else { "https://api.openai.com/v1" } } else { &base };
        format!("{}/chat/completions", base.trim_end_matches('/'))
    };
    let mut payload = if gemini {
        let mut generation = json!({"temperature": 0.3});
        if config.gemini_thinking_budget >= 0 { generation["thinkingConfig"] = json!({"thinkingBudget": config.gemini_thinking_budget}); }
        json!({"contents":[{"parts":[{"text":prompt}]}],"generationConfig":generation,"safetySettings":[
            {"category":"HARM_CATEGORY_HARASSMENT","threshold":"BLOCK_NONE"},
            {"category":"HARM_CATEGORY_HATE_SPEECH","threshold":"BLOCK_NONE"},
            {"category":"HARM_CATEGORY_SEXUALLY_EXPLICIT","threshold":"BLOCK_NONE"},
            {"category":"HARM_CATEGORY_DANGEROUS_CONTENT","threshold":"BLOCK_NONE"}]})
    } else {
        json!({"model":model,"stream":true,"messages":[{"role":"system","content":"You are an expert movie subtitle translator. Follow output format instructions strictly."},{"role":"user","content":prompt}],"temperature":0.3})
    };
    let client = reqwest::Client::new();
    let delays = [1500_u64, 3000, 6000];
    let mut attempt = 0;
    loop {
        batch.update(Vec::new());
        let mut request = client.post(&endpoint).json(&payload);
        if gemini { request = request.header("x-goog-api-key", &key); }
        else if !key.is_empty() { request = request.bearer_auth(&key); }
        let mut response = request.send().await.map_err(|error| format!("LLM request failed ({endpoint}): {error}"))?;
        let status = response.status();
        let is_sse = response.headers().get(reqwest::header::CONTENT_TYPE).and_then(|header| header.to_str().ok()).is_some_and(|header| header.to_ascii_lowercase().contains("text/event-stream"));
        let mut initial = Vec::new();
        if status.is_success() && !is_sse {
            while initial.len() < 5 {
                match response.chunk().await.map_err(|error| error.to_string())? {
                    Some(chunk) => initial.extend_from_slice(&chunk),
                    None => break,
                }
            }
        }
        let result = if status.is_success() && (is_sse || initial.starts_with(b"data:")) {
            read_translation_sse(response, initial, gemini, batch).await
        } else {
            initial.extend_from_slice(&response.bytes().await.map_err(|error| error.to_string())?);
            let body = String::from_utf8(initial).map_err(|error| error.to_string())?;
            let lower = body.to_ascii_lowercase();
            if !status.is_success() && !gemini && config.ai_provider != "ollama" && is_temperature_error(status, &body) && payload.get("temperature").is_some() {
                payload.as_object_mut().unwrap().remove("temperature"); continue;
            }
            if !status.is_success() && gemini && status.as_u16() == 400 && lower.contains("thinking") && payload["generationConfig"].get("thinkingConfig").is_some() {
                payload["generationConfig"].as_object_mut().unwrap().remove("thinkingConfig"); continue;
            }
            if !status.is_success() && matches!(status.as_u16(), 400 | 404 | 405 | 422 | 501)
                && (lower.contains("stream") || matches!(status.as_u16(), 404 | 405 | 501)) {
                unsupported.lock().unwrap_or_else(|error| error.into_inner()).insert(service.clone());
                return call_llm(config, prompt).await;
            }
            if !status.is_success() { Err(format!("{} HTTP {status}: {body}", if gemini { "Gemini" } else { "LLM" })) }
            else {
                let value: Value = serde_json::from_str(&body).map_err(|error| error.to_string())?;
                let text = if gemini { value["candidates"][0]["content"]["parts"][0]["text"].as_str() } else { value["choices"][0]["message"]["content"].as_str() };
                let text = text.ok_or("Invalid non-streaming response")?.to_string();
                unsupported.lock().unwrap_or_else(|error| error.into_inner()).insert(service.clone());
                Ok(text)
            }
        };
        match result {
            Err(error) if (error.contains("HTTP 429") || error.contains("HTTP 503")) && attempt < delays.len() => {
                batch.update(Vec::new());
                tokio::time::sleep(std::time::Duration::from_millis(delays[attempt])).await;
                attempt += 1;
            }
            other => return other,
        }
    }
}

#[test]
fn stream_lines_wait_for_complete_objects_and_handle_escapes() {
    let text = r#"```json
{"glossary":{"x":"[{}]"},"lines":[{"i":0,"t":"[Nam · A] Xin \"chào\"\\n nhé"},{"i":1,"t":"\u0110ược {rồi}"},{"i":2,"t":"chưa"#;
    assert_eq!(complete_stream_lines(text), vec![(0, "Xin \"chào\"\\n nhé".to_string()), (1, "Được {rồi}".to_string())]);
}

#[test]
fn seek_invalidates_provisional_until_batch_drops() {
    let video_id = "stream-seek-test";
    let cue: SubtitleCue = serde_json::from_value(json!({"startMs":1,"endMs":2,"original":"hello","translated":""})).unwrap();
    set_playhead(video_id, 1);
    let guard = register_active_batch(video_id, "Vietnamese", Some("run"), &[cue]);
    guard.update(vec![(0, "Xin chào".into())]);
    set_playhead(video_id, 70_001);
    set_playhead(video_id, 1);
    guard.update(vec![(0, "stale".into())]);
    let batches = ACTIVE_TRANSLATE_BATCHES.lock().unwrap();
    let active = batches.get(&guard.key).unwrap();
    assert!(active.invalidated && active.provisional.is_empty());
    drop(batches);
    drop(guard);
    clear_playhead(video_id);
}

#[tokio::test]
async fn cancelled_stream_drops_its_batch() {
    let cue: SubtitleCue = serde_json::from_value(json!({"startMs":1,"endMs":2,"original":"hello","translated":""})).unwrap();
    let guard = register_active_batch("stream-cancel-test", "Vietnamese", Some("run"), &[cue]);
    let key = guard.key.clone();
    guard.update(vec![(0, "Xin chào".into())]);
    let task = tokio::spawn(async move {
        let _guard = guard;
        std::future::pending::<()>().await;
    });
    tokio::task::yield_now().await;
    task.abort();
    let _ = task.await;
    assert!(!ACTIVE_TRANSLATE_BATCHES.lock().unwrap().contains_key(&key));
}

#[tokio::test]
async fn translate_batch_retries_interrupted_stream_and_clears_provisional() {
    use tokio::io::{AsyncReadExt, AsyncWriteExt};
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let address = listener.local_addr().unwrap();
    let cue: SubtitleCue = serde_json::from_value(json!({"startMs":1,"endMs":2,"original":"Hello there","translated":""})).unwrap();
    let guard = register_active_batch("retry-interrupted-test", "Vietnamese", Some("run"), &[cue.clone()]);
    let key = guard.key.clone();
    let server = tokio::spawn(async move {
        for index in 0..2 {
            let (mut socket, _) = listener.accept().await.unwrap();
            let mut request = [0; 8192];
            let _ = socket.read(&mut request).await.unwrap();
            if index == 1 { assert!(ACTIVE_TRANSLATE_BATCHES.lock().unwrap().get(&key).unwrap().provisional.is_empty()); }
            let text = if index == 0 { "{\"lines\":[{\"i\":0,\"t\":\"Cũ\"}" } else { "{\"lines\":[{\"i\":0,\"t\":\"Xin chào bạn\"}]}" };
            let body = format!("data: {}\n\n{}", json!({"choices":[{"delta":{"content":text}}]}), if index == 1 { "data: [DONE]\n\n" } else { "" });
            socket.write_all(format!("HTTP/1.1 200 OK\r\nContent-Type: text/event-stream\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}", body.len()).as_bytes()).await.unwrap();
        }
    });
    let mut config = AppConfig::default();
    config.ai_provider = "openai".into();
    config.ai_profiles.clear();
    config.ai_base_url = format!("http://{address}");
    config.ai_api_key.clear();
    let mut cues = vec![cue];
    translate_batch_exact(&config, &mut cues, "", None, &mut TranslationMemory::default(), None, &guard).await.unwrap();
    assert_eq!(cues[0].translated, "Xin chào bạn");
    server.await.unwrap();
}

async fn stream_accepts_unterminated_last_event(content_type: &str) {
    use tokio::io::{AsyncReadExt, AsyncWriteExt};
    for ending in ["data: [DONE]", "data: {\"choices\":[{\"delta\":{},\"finish_reason\":\"stop\"}]}"] {
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let address = listener.local_addr().unwrap();
        let body = format!("data: {{\"choices\":[{{\"delta\":{{\"content\":\"hello\"}}}}]}}\n\n{ending}");
        let content_type = content_type.to_string();
        let server = tokio::spawn(async move {
            let (mut socket, _) = listener.accept().await.unwrap();
            let mut request = [0; 4096];
            let _ = socket.read(&mut request).await.unwrap();
            socket.write_all(format!("HTTP/1.1 200 OK\r\nContent-Type: {content_type}\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}", body.len()).as_bytes()).await.unwrap();
        });
        let mut config = AppConfig::default();
        config.ai_provider = "openai".into();
        config.ai_profiles.clear();
        config.ai_base_url = format!("http://{address}");
        config.ai_api_key.clear();
        let cue: SubtitleCue = serde_json::from_value(json!({"startMs":1,"endMs":2,"original":"hello","translated":""})).unwrap();
        let guard = register_active_batch("stream-no-newline", "Vietnamese", Some("run"), &[cue]);
        let unsupported = std::sync::Mutex::new(std::collections::HashSet::new());
        assert_eq!(call_translation_stream(&config, "test", &guard, &unsupported, None).await.unwrap(), "hello");
        assert!(unsupported.lock().unwrap().is_empty());
        server.await.unwrap();
    }
}

#[tokio::test]
async fn stream_accepts_unterminated_last_event_with_sse_type() {
    stream_accepts_unterminated_last_event("text/event-stream").await;
}

#[tokio::test]
async fn stream_accepts_wrong_content_type() {
    stream_accepts_unterminated_last_event("application/json").await;
}

#[tokio::test]
async fn stream_sse_loopback_handles_split_utf8_and_requires_end() {
    use tokio::io::{AsyncReadExt, AsyncWriteExt};
    let cue: SubtitleCue = serde_json::from_value(json!({"startMs":1,"endMs":2,"original":"hello","translated":""})).unwrap();
    for (gemini, finished, stream_error) in [(false, true, false), (false, false, false), (true, true, false), (false, false, true)] {
        let guard = register_active_batch("stream-test", "Vietnamese", Some("run"), &[cue.clone()]);
        let fragment = "{\"lines\":[{\"i\":0,\"t\":\"Xin chào\"}";
        let event = if gemini {
            json!({"candidates":[{"content":{"parts":[{"text":fragment}]}}]})
        } else {
            json!({"choices":[{"delta":{"content":fragment},"finish_reason":null}]})
        };
        let ending = if stream_error {
            format!("data: {}\n\n", json!({"error":{"code":503,"message":"unavailable"}}))
        } else if finished {
            if gemini { format!("data: {}\n\n", json!({"candidates":[{"finishReason":"STOP"}]})) }
            else { "data: [DONE]\n\n".to_string() }
        } else { String::new() };
        let body = format!("data: {event}\n\n{ending}");
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let address = listener.local_addr().unwrap();
        let server = tokio::spawn(async move {
            let (mut socket, _) = listener.accept().await.unwrap();
            let mut request = [0; 4096];
            let _ = socket.read(&mut request).await.unwrap();
            socket.write_all(format!("HTTP/1.1 200 OK\r\nContent-Type: text/event-stream\r\nContent-Length: {}\r\n\r\n", body.len()).as_bytes()).await.unwrap();
            for byte in body.bytes() { socket.write_all(&[byte]).await.unwrap(); }
        });
        let response = reqwest::get(format!("http://{address}/")).await.unwrap();
        let result = read_translation_sse(response, Vec::new(), gemini, &guard).await;
        assert_eq!(result.is_ok(), finished);
        if stream_error { assert!(result.unwrap_err().contains("HTTP 503")); }
        assert_eq!(ACTIVE_TRANSLATE_BATCHES.lock().unwrap().get(&guard.key).unwrap().provisional.get(&0).map(String::as_str), Some("Xin chào"));
        server.await.unwrap();
        drop(guard);
        assert!(!ACTIVE_TRANSLATE_BATCHES.lock().unwrap().contains_key(&active_batch_key("stream-test", "Vietnamese")));
    }
}

#[tokio::test]
async fn stream_refusal_falls_back_once_per_run() {
    use tokio::io::{AsyncReadExt, AsyncWriteExt};
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let address = listener.local_addr().unwrap();
    let server = tokio::spawn(async move {
        let mut streams = Vec::new();
        let mut temperatures = Vec::new();
        for index in 0..10 {
            let (mut socket, _) = listener.accept().await.unwrap();
            let mut request = Vec::new();
            loop {
                let mut buffer = [0; 4096];
                let count = socket.read(&mut buffer).await.unwrap();
                if count == 0 { break; }
                request.extend_from_slice(&buffer[..count]);
                if let Some(end) = request.windows(4).position(|part| part == b"\r\n\r\n") {
                    let headers = String::from_utf8_lossy(&request[..end]);
                    let length = headers.lines().find_map(|line| line.to_ascii_lowercase().strip_prefix("content-length:").and_then(|value| value.trim().parse::<usize>().ok())).unwrap_or(0);
                    if request.len() >= end + 4 + length { break; }
                }
            }
            let text = String::from_utf8(request).unwrap();
            let streamed = text.contains("\"stream\":true");
            streams.push(streamed);
            temperatures.push(text.contains("\"temperature\""));
            let (status, content_type, body) = match index {
                0 => ("400 Bad Request", "application/json", r#"{"error":{"message":"stream unsupported"}}"#),
                5 => ("400 Bad Request", "application/json", r#"{"error":{"message":"temperature unsupported"}}"#),
                7 => ("429 Too Many Requests", "application/json", r#"{"error":{"message":"rate limit"}}"#),
                8 => ("503 Service Unavailable", "application/json", r#"{"error":{"message":"busy"}}"#),
                9 => ("200 OK", "text/event-stream", "data: {\"choices\":[{\"delta\":{\"content\":\"complete\"}}]}\n\ndata: [DONE]\n\n"),
                _ => ("200 OK", "application/json", r#"{"choices":[{"message":{"content":"complete"}}]}"#),
            };
            socket.write_all(format!("HTTP/1.1 {status}\r\nContent-Type: {content_type}\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}", body.len()).as_bytes()).await.unwrap();
        }
        (streams, temperatures)
    });
    let mut config = AppConfig::default();
    config.ai_provider = "openai".into();
    config.ai_profiles.clear();
    config.ai_base_url = format!("http://{address}");
    config.ai_api_key.clear();
    let cue: SubtitleCue = serde_json::from_value(json!({"startMs":1,"endMs":2,"original":"hello","translated":""})).unwrap();
    let guard = register_active_batch("stream-fallback-test", "Vietnamese", Some("run"), &[cue]);
    let unsupported = std::sync::Mutex::new(std::collections::HashSet::new());
    assert_eq!(call_translation_stream(&config, "test", &guard, &unsupported, None).await.unwrap(), "complete");
    assert_eq!(call_translation_stream(&config, "test", &guard, &unsupported, None).await.unwrap(), "complete");
    config.ai_model = "second-model".into();
    assert_eq!(call_translation_stream(&config, "test", &guard, &unsupported, None).await.unwrap(), "complete");
    assert_eq!(call_translation_stream(&config, "test", &guard, &unsupported, None).await.unwrap(), "complete");
    config.ai_model = "temperature-model".into();
    assert_eq!(call_translation_stream(&config, "test", &guard, &unsupported, None).await.unwrap(), "complete");
    config.ai_model = "retry-model".into();
    assert_eq!(call_translation_stream(&config, "test", &guard, &unsupported, None).await.unwrap(), "complete");
    let (streams, temperatures) = server.await.unwrap();
    assert_eq!(streams, vec![true, false, false, true, false, true, true, true, true, true]);
    assert!(temperatures[5] && !temperatures[6]);
}

#[tokio::test]
async fn stream_publishes_before_completion() {
    use tokio::io::{AsyncReadExt, AsyncWriteExt};
    let cue: SubtitleCue = serde_json::from_value(json!({"startMs":1,"endMs":2,"original":"hello","translated":""})).unwrap();
    let guard = std::sync::Arc::new(register_active_batch("stream-progress-test", "Vietnamese", Some("run"), &[cue]));
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let address = listener.local_addr().unwrap();
    let (release, wait) = tokio::sync::oneshot::channel::<()>();
    let first = format!("data: {}\n\n", json!({"choices":[{"delta":{"content":"{\"lines\":[{\"i\":0,\"t\":\"Xin chào\"}"}}]}));
    let last = format!("data: {}\n\ndata: [DONE]\n\n", json!({"choices":[{"delta":{"content":"]}"}}]}));
    let length = first.len() + last.len();
    let server = tokio::spawn(async move {
        let (mut socket, _) = listener.accept().await.unwrap();
        let mut request = [0; 4096];
        let _ = socket.read(&mut request).await.unwrap();
        socket.write_all(format!("HTTP/1.1 200 OK\r\nContent-Type: text/event-stream\r\nContent-Length: {length}\r\n\r\n{first}").as_bytes()).await.unwrap();
        wait.await.unwrap();
        socket.write_all(last.as_bytes()).await.unwrap();
    });
    let response = reqwest::get(format!("http://{address}/")).await.unwrap();
    let reader_guard = guard.clone();
    let reader = tokio::spawn(async move { read_translation_sse(response, Vec::new(), false, &reader_guard).await });
    tokio::time::timeout(std::time::Duration::from_secs(2), async {
        loop {
            if ACTIVE_TRANSLATE_BATCHES.lock().unwrap().get(&guard.key).unwrap().provisional.get(&0).is_some() { break; }
            tokio::time::sleep(std::time::Duration::from_millis(5)).await;
        }
    }).await.unwrap();
    assert!(!reader.is_finished());
    release.send(()).unwrap();
    assert_eq!(reader.await.unwrap().unwrap(), "{\"lines\":[{\"i\":0,\"t\":\"Xin chào\"}]}");
    server.await.unwrap();
}

#[tokio::test]
async fn gemini_stream_retries_without_thinking() {
    use tokio::io::{AsyncReadExt, AsyncWriteExt};
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let address = listener.local_addr().unwrap();
    let server = tokio::spawn(async move {
        let mut thinking = Vec::new();
        for index in 0..2 {
            let (mut socket, _) = listener.accept().await.unwrap();
            let mut request = Vec::new();
            loop {
                let mut buffer = [0; 4096];
                let count = socket.read(&mut buffer).await.unwrap();
                if count == 0 { break; }
                request.extend_from_slice(&buffer[..count]);
                if let Some(end) = request.windows(4).position(|part| part == b"\r\n\r\n") {
                    let headers = String::from_utf8_lossy(&request[..end]);
                    let length = headers.lines().find_map(|line| line.to_ascii_lowercase().strip_prefix("content-length:").and_then(|value| value.trim().parse::<usize>().ok())).unwrap_or(0);
                    if request.len() >= end + 4 + length { break; }
                }
            }
            thinking.push(String::from_utf8(request).unwrap().contains("thinkingConfig"));
            let (status, content_type, body) = if index == 0 {
                ("400 Bad Request", "application/json", r#"{"error":{"message":"thinking unsupported"}}"#)
            } else {
                ("200 OK", "text/event-stream", "data: {\"candidates\":[{\"content\":{\"parts\":[{\"text\":\"complete\"}]},\"finishReason\":\"STOP\"}]}\n\n")
            };
            socket.write_all(format!("HTTP/1.1 {status}\r\nContent-Type: {content_type}\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}", body.len()).as_bytes()).await.unwrap();
        }
        thinking
    });
    let mut config = AppConfig::default();
    config.ai_provider = "gemini".into();
    config.ai_profiles.clear();
    config.ai_api_key = "fake-key".into();
    config.gemini_thinking_budget = 128;
    let cue: SubtitleCue = serde_json::from_value(json!({"startMs":1,"endMs":2,"original":"hello","translated":""})).unwrap();
    let guard = register_active_batch("gemini-thinking-test", "Vietnamese", Some("run"), &[cue]);
    let unsupported = std::sync::Mutex::new(std::collections::HashSet::new());
    assert_eq!(call_translation_stream(&config, "test", &guard, &unsupported, Some(&format!("http://{address}/"))).await.unwrap(), "complete");
    assert_eq!(server.await.unwrap(), vec![true, false]);
}

fn active_ai_creds(config: &AppConfig) -> (String, String, String) {
    let prof = config.ai_profiles.get(&config.ai_provider);
    let base_url = prof
        .map(|p| p.base_url.as_str())
        .filter(|s| !s.is_empty())
        .unwrap_or(config.ai_base_url.as_str())
        .to_string();
    let api_key = prof
        .map(|p| p.api_key.as_str())
        .filter(|s| !s.is_empty())
        .unwrap_or(config.ai_api_key.as_str())
        .to_string();
    let model = prof
        .map(|p| p.model.as_str())
        .filter(|s| !s.is_empty())
        .unwrap_or(config.ai_model.as_str())
        .to_string();
    (base_url, api_key, model)
}

fn is_temperature_error(status: reqwest::StatusCode, body: &str) -> bool {
    status == reqwest::StatusCode::BAD_REQUEST && body.to_ascii_lowercase().contains("temperature")
}

#[test]
fn detects_temperature_error() {
    assert!(is_temperature_error(reqwest::StatusCode::BAD_REQUEST, "Unsupported value: 'temperature' does not support 0.3 with this model. Only the default (1) value is supported"));
    assert!(!is_temperature_error(reqwest::StatusCode::BAD_REQUEST, "Invalid model"));
    assert!(!is_temperature_error(reqwest::StatusCode::INTERNAL_SERVER_ERROR, "temperature"));
}

async fn call_llm_once(config: &AppConfig, prompt: &str) -> Result<String, String> {
    let client = reqwest::Client::new();
    let (cfg_base, cfg_key, cfg_model) = active_ai_creds(config);
    let model = if cfg_model.is_empty() {
        "gemini-3.8-flash"
    } else {
        cfg_model.as_str()
    };

    if config.ai_provider == "gemini" {
        if cfg_key.is_empty() {
            return Err("Gemini API Key is required (configure in AI & Translate)".to_string());
        }
        // Key goes in a header, never the URL (query strings end up in logs/proxies).
        let endpoint = format!(
            "https://generativelanguage.googleapis.com/v1beta/models/{model}:generateContent"
        );
        let safety = json!([
            { "category": "HARM_CATEGORY_HARASSMENT", "threshold": "BLOCK_NONE" },
            { "category": "HARM_CATEGORY_HATE_SPEECH", "threshold": "BLOCK_NONE" },
            { "category": "HARM_CATEGORY_SEXUALLY_EXPLICIT", "threshold": "BLOCK_NONE" },
            { "category": "HARM_CATEGORY_DANGEROUS_CONTENT", "threshold": "BLOCK_NONE" }
        ]);
        let mut gen_cfg = json!({ "temperature": 0.3 });
        if config.gemini_thinking_budget >= 0 {
            gen_cfg["thinkingConfig"] = json!({ "thinkingBudget": config.gemini_thinking_budget });
        }
        let mut payload = json!({
            "contents": [{ "parts": [{ "text": prompt }] }],
            "generationConfig": gen_cfg,
            "safetySettings": safety
        });
        let mut resp = client
            .post(&endpoint)
            .header("x-goog-api-key", &cfg_key)
            .json(&payload)
            .send()
            .await
            .map_err(|e| format!("Gemini request failed: {e}"))?;
        let mut status = resp.status();
        let mut body: Value = resp.json().await.map_err(|e| e.to_string())?;
        if status.as_u16() == 400 && body.to_string().to_ascii_lowercase().contains("thinking") {
            payload = json!({
                "contents": [{ "parts": [{ "text": prompt }] }],
                "generationConfig": { "temperature": 0.3 },
                "safetySettings": safety
            });
            resp = client
                .post(&endpoint)
                .header("x-goog-api-key", &cfg_key)
                .json(&payload)
                .send()
                .await
                .map_err(|e| format!("Gemini request failed: {e}"))?;
            status = resp.status();
            body = resp.json().await.map_err(|e| e.to_string())?;
        }
        if !status.is_success() {
            return Err(format!("Gemini HTTP {status}: {body}"));
        }
        let text = body["candidates"][0]["content"]["parts"][0]["text"]
            .as_str()
            .unwrap_or("")
            .to_string();
        return Ok(text);
    }

    // OpenAI-compatible (OpenAI, OpenRouter, Groq, Ollama, etc.)
    let base = if config.ai_provider == "ollama" && cfg_base.is_empty() {
        "http://localhost:11434/v1"
    } else if cfg_base.is_empty() {
        "https://api.openai.com/v1"
    } else {
        cfg_base.as_str()
    };
    let endpoint = format!("{}/chat/completions", base.trim_end_matches('/'));

    let mut payload = json!({
        "model": model,
        "stream": false,
        "messages": [
            { "role": "system", "content": "You are an expert movie subtitle translator. Follow output format instructions strictly." },
            { "role": "user", "content": prompt }
        ],
        "temperature": 0.3
    });

    let mut req = client.post(&endpoint).json(&payload);
    if !cfg_key.is_empty() {
        req = req.bearer_auth(&cfg_key);
    }

    let resp = req
        .send()
        .await
        .map_err(|e| format!("LLM request failed ({endpoint}): {e}"))?;
    let mut status = resp.status();
    let mut body_text = resp.text().await.map_err(|e| e.to_string())?;
    if config.ai_provider != "ollama" && is_temperature_error(status, &body_text) {
        payload.as_object_mut().unwrap().remove("temperature");
        let mut req = client.post(&endpoint).json(&payload);
        if !cfg_key.is_empty() {
            req = req.bearer_auth(&cfg_key);
        }
        let resp = req
            .send()
            .await
            .map_err(|e| format!("LLM request failed ({endpoint}): {e}"))?;
        status = resp.status();
        body_text = resp.text().await.map_err(|e| e.to_string())?;
    }
    let body: Value = serde_json::from_str(&body_text).map_err(|e| e.to_string())?;
    if !status.is_success() {
        return Err(format!("LLM HTTP {status}: {body}"));
    }
    let text = body["choices"][0]["message"]["content"]
        .as_str()
        .unwrap_or("")
        .to_string();
    Ok(text)
}

pub async fn test_ai_connection(config: &AppConfig) -> Result<String, String> {
    let reply = call_llm(config, "Reply with exactly: OK").await?;
    Ok(reply.trim().to_string())
}

pub async fn list_ai_models(config: &AppConfig) -> Result<Vec<String>, String> {
    let client = reqwest::Client::new();
    let (cfg_base, cfg_key, _) = active_ai_creds(config);
    if config.ai_provider == "gemini" {
        if cfg_key.is_empty() {
            return Err("Enter Gemini API Key first".to_string());
        }
        let url = "https://generativelanguage.googleapis.com/v1beta/models";
        let resp = client
            .get(url)
            .header("x-goog-api-key", &cfg_key)
            .send()
            .await
            .map_err(|e| format!("Failed to fetch Gemini models: {e}"))?;
        let status = resp.status();
        let body: Value = resp.json().await.map_err(|e| e.to_string())?;
        if !status.is_success() {
            return Err(format!("Gemini HTTP {status}: {body}"));
        }
        let mut models: Vec<String> = body["models"]
            .as_array()
            .map(|arr| {
                arr.iter()
                    .filter(|m| {
                        m["supportedGenerationMethods"]
                            .as_array()
                            .map(|methods| {
                                methods
                                    .iter()
                                    .any(|x| x.as_str() == Some("generateContent"))
                            })
                            .unwrap_or(false)
                    })
                    .filter_map(|m| m["name"].as_str())
                    .map(|n| n.strip_prefix("models/").unwrap_or(n).to_string())
                    .collect()
            })
            .unwrap_or_default();
        models.sort();
        return Ok(models);
    }

    let base = if config.ai_provider == "ollama" && cfg_base.is_empty() {
        "http://localhost:11434/v1"
    } else if cfg_base.is_empty() {
        "https://api.openai.com/v1"
    } else {
        cfg_base.as_str()
    };
    let url = format!("{}/models", base.trim_end_matches('/'));
    let mut req = client.get(&url);
    if !cfg_key.is_empty() {
        req = req.bearer_auth(&cfg_key);
    }
    let resp = req
        .send()
        .await
        .map_err(|e| format!("Failed to fetch models ({url}): {e}"))?;
    let status = resp.status();
    let body: Value = resp.json().await.map_err(|e| e.to_string())?;
    if !status.is_success() {
        return Err(format!("HTTP {status}: {body}"));
    }
    let mut models: Vec<String> = body["data"]
        .as_array()
        .map(|arr| {
            arr.iter()
                .filter_map(|m| m["id"].as_str().map(|s| s.to_string()))
                .collect()
        })
        .unwrap_or_default();
    models.sort();
    Ok(models)
}

pub async fn resolve_youtube_title_if_missing(video_id: &str, title: String) -> String {
    let trimmed = title.trim();
    if !trimmed.is_empty() && trimmed != video_id {
        return title;
    }
    let url = format!(
        "https://www.youtube.com/oembed?url=https://www.youtube.com/watch?v={video_id}&format=json"
    );
    let client = match reqwest::Client::builder()
        .timeout(std::time::Duration::from_secs(6))
        .build()
    {
        Ok(c) => c,
        Err(_) => return title,
    };
    if let Ok(resp) = client.get(&url).send().await {
        if resp.status().is_success() {
            if let Ok(body) = resp.json::<Value>().await {
                if let Some(t) = body["title"]
                    .as_str()
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                {
                    return t.to_string();
                }
            }
        }
    }
    title
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct TrackError {
    pub code: String,
    pub message: String,
}

pub fn classify_track_error(track: &str, err: &str) -> TrackError {
    let lower = err.to_ascii_lowercase();
    let code = if track == "translate" {
        if lower.contains("429") || lower.contains("rate limit") || lower.contains("resource_exhausted") || lower.contains("quota") {
            "http_429"
        } else if lower.contains("401") || lower.contains("403") || lower.contains("api key") || lower.contains("unauthorized") {
            "auth_error"
        } else if lower.contains("503") || lower.contains("502") || lower.contains("500") {
            "upstream_error"
        } else if lower.contains("timeout") || lower.contains("timed out") {
            "timeout"
        } else {
            "translate_error"
        }
    } else if lower.contains("extract video frames")
        || lower.contains("missing frame")
        || lower.contains("no frames")
        || lower.contains("roi extract")
    {
        "missing_frames"
    } else if lower.contains("download video") || lower.contains("yt-dlp") {
        "video_download_failed"
    } else if lower.contains("no hardsub text") {
        "no_hardsub_found"
    } else {
        "ocr_error"
    };
    let first_line = err.lines().find(|l| !l.trim().is_empty()).unwrap_or(err).trim();
    let message: String = first_line.chars().take(240).collect();
    TrackError {
        code: code.to_string(),
        message,
    }
}

#[derive(Debug, Clone)]
pub struct TranslateEvent {
    pub progress: u8,
    pub stage_text: String,
    pub stage_code: &'static str,
    pub phase: &'static str,
    pub track: Option<&'static str>,
    pub step: &'static str,
    pub cue_end_ms: Option<u64>,
    pub total_duration_ms: Option<u64>,
    pub track_state: Option<&'static str>,
    pub track_error: Option<TrackError>,
}

impl TranslateEvent {
    pub fn stage(
        progress: u8,
        phase: &'static str,
        stage_code: &'static str,
        step: &'static str,
        stage_text: impl Into<String>,
    ) -> Self {
        Self {
            progress,
            stage_text: stage_text.into(),
            stage_code,
            phase,
            track: None,
            step,
            cue_end_ms: None,
            total_duration_ms: None,
            track_state: None,
            track_error: None,
        }
    }

    fn milestone(
        progress: u8,
        phase: &'static str,
        track: Option<&'static str>,
        step: &'static str,
        cues: &[SubtitleCue],
        total_duration_ms: Option<u64>,
    ) -> Self {
        Self {
            progress,
            stage_text: String::new(),
            stage_code: match step { "ocr_complete" | "transcription_complete" => "recognizing", "translation_complete" => "translating", "complete" | "cache_loaded" if phase == "complete" => "done", _ => "preparing" },
            phase,
            track,
            step,
            cue_end_ms: cues.iter().map(|cue| cue.end_ms).max(),
            total_duration_ms,
            track_state: None,
            track_error: None,
        }
    }

    pub fn track_error(
        progress: u8,
        track: &'static str,
        err: &str,
        stage_text: impl Into<String>,
    ) -> Self {
        Self {
            progress,
            stage_text: stage_text.into(),
            stage_code: if track == "translate" { "translating" } else { "recognizing" },
            phase: "process",
            track: Some(track),
            step: "track_error",
            cue_end_ms: None,
            total_duration_ms: None,
            track_state: Some("error"),
            track_error: Some(classify_track_error(track, err)),
        }
    }

    pub fn track_waiting(progress: u8, track: &'static str) -> Self {
        Self {
            progress,
            stage_text: String::new(),
            stage_code: "preparing",
            phase: "process",
            track: Some(track),
            step: "track_waiting",
            cue_end_ms: None,
            total_duration_ms: None,
            track_state: Some("waiting"),
            track_error: None,
        }
    }

    pub fn track_done(
        progress: u8,
        track: &'static str,
        cues: &[SubtitleCue],
        total_duration_ms: Option<u64>,
    ) -> Self {
        Self {
            progress,
            stage_text: String::new(),
            stage_code: if track == "translate" { "translating" } else { "recognizing" },
            phase: "process",
            track: Some(track),
            step: "track_done",
            cue_end_ms: cues.iter().map(|cue| cue.end_ms).max(),
            total_duration_ms,
            track_state: Some("done"),
            track_error: None,
        }
    }
}

#[cfg(test)]
pub async fn translate_video_subtitles<F>(
    data_dir: &Path,
    bin_dir: &Path,
    config: &AppConfig,
    url: &str,
    video_id: &str,
    title: &str,
    on_progress: F,
) -> Result<SubtitleBundle, String>
where
    F: Fn(TranslateEvent),
{
    translate_video_subtitles_with_options(
        data_dir, bin_dir, config, url, video_id, title, false, on_progress,
    )
    .await
}

#[allow(clippy::too_many_arguments)]
pub async fn translate_video_subtitles_with_options<F>(
    data_dir: &Path,
    bin_dir: &Path,
    config: &AppConfig,
    url: &str,
    video_id: &str,
    title: &str,
    allow_auto_skip_same_lang: bool,
    on_progress: F,
) -> Result<SubtitleBundle, String>
where
    F: Fn(TranslateEvent),
{
    translate_video_subtitles_inner(
        data_dir,
        bin_dir,
        config,
        url,
        video_id,
        title,
        allow_auto_skip_same_lang,
        None,
        on_progress,
    )
    .await
}

#[allow(clippy::too_many_arguments)]
pub async fn translate_video_subtitles_with_local<F>(
    data_dir: &Path,
    bin_dir: &Path,
    config: &AppConfig,
    local_media_path: &Path,
    video_id: &str,
    title: &str,
    allow_auto_skip_same_lang: bool,
    on_progress: F,
) -> Result<SubtitleBundle, String>
where
    F: Fn(TranslateEvent),
{
    translate_video_subtitles_inner(
        data_dir,
        bin_dir,
        config,
        "",
        video_id,
        title,
        allow_auto_skip_same_lang,
        Some(local_media_path),
        on_progress,
    )
    .await
}

fn progressive_translation_done(partial: bool, cues: &[SubtitleCue], signs: &[crate::ocr::SignCue]) -> bool {
    !partial
        && cues.iter().all(|c| !c.translated.is_empty())
        && signs
            .iter()
            .all(|s| s.review_status != crate::ocr::SignReviewStatus::Approved || !s.translated.is_empty())
}

#[allow(clippy::too_many_arguments)]
pub(crate) async fn translate_video_subtitles_inner<F>(
    data_dir: &Path,
    bin_dir: &Path,
    config: &AppConfig,
    url: &str,
    video_id: &str,
    title: &str,
    allow_auto_skip_same_lang: bool,
    local_media_path: Option<&Path>,
    on_progress: F,
) -> Result<SubtitleBundle, String>
where
    F: Fn(TranslateEvent),
{
    translate_video_subtitles_inner_with_run_id(
        data_dir,
        bin_dir,
        config,
        url,
        video_id,
        title,
        allow_auto_skip_same_lang,
        local_media_path,
        None,
        on_progress,
    )
    .await
}

#[allow(clippy::too_many_arguments)]
pub(crate) async fn translate_video_subtitles_inner_with_run_id<F>(
    data_dir: &Path,
    bin_dir: &Path,
    config: &AppConfig,
    url: &str,
    video_id: &str,
    title: &str,
    allow_auto_skip_same_lang: bool,
    local_media_path: Option<&Path>,
    active_run_id: Option<&str>,
    on_progress: F,
) -> Result<SubtitleBundle, String>
where
    F: Fn(TranslateEvent),
{
    let callback = &on_progress;
    let last_text = std::sync::Mutex::new(String::new());
    let emit = |mut event: TranslateEvent| {
        let mut guard = last_text.lock().unwrap();
        if event.stage_text.is_empty() {
            event.stage_text = guard.clone();
        } else {
            *guard = event.stage_text.clone();
        }
        drop(guard);
        callback(event);
    };
    if let Some(cached) = load_cached_subtitles(data_dir, video_id, &config.target_lang) {
        if !cached.partial {
            if allow_auto_skip_same_lang && cached.source == "hardsub-ocr-target" {
                return Err(format!(
                    "{ALREADY_TARGET_LANG_PREFIX}Video đã có sẵn phụ đề ngôn ngữ đích trên hình — không cần dịch AI"
                ));
            }
            emit(TranslateEvent::milestone(
                100,
                "complete",
                None,
                "cache_loaded",
                &cached.cues,
                None,
            ));
            return Ok(cached);
        }
    }
    let resolved_title = if local_media_path.is_some() || !crate::media_source::valid_youtube_media_url(url) {
        title.to_string()
    } else {
        resolve_youtube_title_if_missing(video_id, title.to_string()).await
    };
    let title = resolved_title.as_str();

    let target_cache = cache_path(data_dir, video_id, &config.target_lang);

    let (source, ocr_engine, hardsub_box, cues, mut signs, mut extracted_memory) =
        match load_raw_cache(data_dir, video_id) {
            Some(mut raw) if !raw.partial => {
                if raw.source == "hardsub-ocr-target" {
                    if allow_auto_skip_same_lang {
                        return Err(format!("{ALREADY_TARGET_LANG_PREFIX}Video đã có sẵn phụ đề ngôn ngữ đích trên hình — không cần dịch AI"));
                    }
                    for cue in &mut raw.cues { cue.translated = cue.original.clone(); cue.state = CueState::Passthrough; }
                    raw.signs.clear();
                }
                emit(TranslateEvent::stage(
                    50,
                    "prepare",
                    "preparing",
                    "cache_loaded",
                    "Loaded cached transcription, resuming translation...",
                ));
                emit(TranslateEvent::milestone(
                    50,
                    "prepare",
                    if raw.source.starts_with("hardsub-ocr") { Some("ocr") } else if raw.source.contains("whisper") { Some("whisper") } else { None },
                    "cache_loaded",
                    &raw.cues,
                    None,
                ));
                (
                    raw.source,
                    raw.ocr_engine,
                    raw.hardsub_box,
                    raw.cues,
                    raw.signs,
                    TranslationMemory::default(),
                )
            }
            _ => {
                emit(TranslateEvent::stage(
                    5,
                    "prepare",
                    "preparing",
                    "prepare",
                    "Checking subtitles & video frames...",
                ));
                match extract_raw_cues(
                    data_dir,
                    bin_dir,
                    config,
                    url,
                    video_id,
                    title,
                    allow_auto_skip_same_lang,
                    local_media_path,
                    active_run_id,
                    &emit,
                )
                .await
                {
                    Ok(ext) => {
                        if ext.source != "youtube-cc-target" {
                            let max_end_ms = ext.cues.iter().map(|c| c.end_ms).max();
                            raw_cache_checkpoint(save_raw_cache_full(
                                data_dir,
                                video_id,
                                &ext.source,
                                ext.ocr_engine.clone(),
                                ext.hardsub_box.clone(),
                                &ext.signs,
                                &ext.cues,
                                false,
                                0,
                                0,
                                // ponytail: extraction does not return media duration; pass its session fingerprint here once available.
                                None,
                                max_end_ms,
                                max_end_ms,
                                active_run_id,
                            ));
                        }
                        (
                            ext.source,
                            ext.ocr_engine,
                            ext.hardsub_box,
                            ext.cues,
                            ext.signs,
                            ext.memory,
                        )
                    }
                    Err(err) => {
                        let _guard = QUEUE_DECISIONS_LOCK
                            .lock()
                            .map_err(|error| error.to_string())?;
                        // Re-OCR / re-whisper removed the live file after snapshotting it:
                        // put the newest snapshot back (backups are kept either way).
                        if let Some(name) = target_cache.file_name().and_then(|n| n.to_str()) {
                            crate::subtitle_backup::restore_latest_if_missing(data_dir, name);
                        }
                        return Err(err);
                    }
                }
            }
        };
    if source == "youtube-cc" {
        emit(TranslateEvent::stage(
            50,
            "prepare",
            "preparing",
            "youtube_cc",
            "Using YouTube captions...",
        ));
    }

    // If extract_raw_cues already translated each chunk progressively, skip re-translating already translated cues
    let latest_cfg = config;
    let existing_partial = load_cached_subtitles(data_dir, video_id, &latest_cfg.target_lang)
        .filter(|b| b.partial);
    let already_done = progressive_translation_done(existing_partial.is_some(), &cues, &signs);
    if already_done && (!cues.is_empty() || !signs.is_empty()) {
        let mut bundle = SubtitleBundle {
            schema_version: 0, rev: 0, media_fingerprint: String::new(), source_fp: String::new(), config_fp: String::new(), model_version: String::new(), prompt_version: String::new(), coverage: Vec::new(), raw_coverage: Vec::new(),
            ocr_review_history: Vec::new(),
            video_id: video_id.to_string(),
            title: title.to_string(),
            target_lang: latest_cfg.target_lang.clone(),
            source,
            ocr_engine,
            hardsub_box,
            partial: false,
            glossary: extracted_memory.to_glossary_map(),
            cast: extracted_memory.cast.clone(),
            speaker_overrides: BTreeMap::new(),
            scene_note: extracted_memory.scene_note.clone(),
            signs,
            run_id: active_run_id.map(str::to_owned),
            cues,
        };
        if let Err(err) = save_cached_subtitles(data_dir, &mut bundle) {
            eprintln!("[cache] subtitle cache write failed (kept raw cache for resume): {err}");
        } else {
            let _ = fs::remove_file(raw_cache_path(data_dir, video_id));
        }
        emit(TranslateEvent::milestone(
            100,
            "complete",
            None,
            "complete",
            &bundle.cues,
            None,
        ));
        return Ok(bundle);
    }

    let mut pending_signs = if let Some(ref b) = existing_partial {
        extracted_memory = TranslationMemory::from_bundle(b);
        let pending = pending_ocr_signs(&signs, &b.signs);
        signs = b.signs.iter().filter(|sign| !sign.translated.trim().is_empty() || sign.review_status != crate::ocr::SignReviewStatus::Approved).cloned().collect();
        pending
    } else { std::mem::take(&mut signs) };
    let (mut translated_all, mut remaining) = if let Some(ref b) = existing_partial {
        split_pending_cues_from_checkpoint(&cues, &b.cues)
    } else {
        (Vec::new(), cues.clone())
    };
    if source == "hardsub-ocr-target" {
        translated_all.append(&mut remaining);
        signs.clear();
        pending_signs.clear();
    }

    let mut memory = extracted_memory;

    // Translate on-screen signs & character nameplates FIRST so Glossary has exact character names
    let translate_pending_signs = pending_signs.iter().any(|s| s.review_status == crate::ocr::SignReviewStatus::Approved && s.translated.is_empty());
    if translate_pending_signs {
        emit(TranslateEvent::stage(
            53,
            "process",
            "translating",
            "translate",
            format!(
                "Translating {} on-screen signs & character names...",
                pending_signs.len()
            ),
        ));
        #[cfg(test)]
        let fake = ocr_lookahead_tests::RESUME_OPS.try_with(Clone::clone).ok();
        #[cfg(test)]
        if let Some(fake) = fake { fake.translate_signs(&mut pending_signs).await?; }
        else { translate_signs_and_enrich_glossary(&latest_cfg, &mut pending_signs, Some(title), &mut memory).await?; }
        #[cfg(not(test))]
        translate_signs_and_enrich_glossary(&latest_cfg, &mut pending_signs, Some(title), &mut memory).await?;
    }
    signs.extend(pending_signs);
    if translate_pending_signs {
        let mut bundle = SubtitleBundle {
            schema_version: 0, rev: 0, media_fingerprint: String::new(), source_fp: String::new(), config_fp: String::new(), model_version: String::new(), prompt_version: String::new(), coverage: Vec::new(), raw_coverage: Vec::new(),
            ocr_review_history: Vec::new(), video_id: video_id.to_string(), title: title.to_string(), target_lang: latest_cfg.target_lang.clone(), source: source.clone(), ocr_engine: ocr_engine.clone(), hardsub_box,
            partial: true, glossary: memory.to_glossary_map(), cast: memory.cast.clone(), speaker_overrides: BTreeMap::new(), scene_note: memory.scene_note.clone(), signs: signs.clone(), run_id: active_run_id.map(str::to_owned), cues: translated_all.clone(),
        };
        cache_checkpoint(data_dir, &mut bundle);
    }

    let resume_from = translated_all.len();
    let total_cues = (translated_all.len() + remaining.len()).max(1);
    let total_batches = remaining.len().div_ceil(TRANSLATE_BATCH_SIZE).max(1);

    for (b_idx, chunk) in remaining.chunks_mut(TRANSLATE_BATCH_SIZE).enumerate() {
        let done_cues = resume_from + b_idx * TRANSLATE_BATCH_SIZE;
        let pct = 55 + (((done_cues * 40) / total_cues) as u8);
        emit(TranslateEvent::stage(
            pct,
            "process",
            "translating",
            "translate",
            format!("Translating batch {}/{total_batches} ({pct}%)", b_idx + 1),
        ));
        let prev_context = build_prev_context(&translated_all, &memory);
        let _batch_guard = register_active_batch(video_id, &latest_cfg.target_lang, active_run_id, chunk);
        #[cfg(test)]
        let fake = ocr_lookahead_tests::RESUME_OPS.try_with(Clone::clone).ok();
        #[cfg(test)]
        if let Some(fake) = fake { fake.translate_batch(chunk, &prev_context, None).await?; } else {
        translate_batch_exact(
            &latest_cfg, chunk, &prev_context, Some(title), &mut memory, None, &_batch_guard,
        ).await?;
        }
        #[cfg(not(test))]
        translate_batch_exact(
            &latest_cfg,
            chunk,
            &prev_context,
            Some(title),
            &mut memory,
            None,
            &_batch_guard,
        )
        .await?;
        for cue in chunk.iter_mut() {
            if cue.translated.trim().is_empty() {
                cue.state = CueState::Failed;
                cue.translated = cue.original.clone();
            } else { cue.state = CueState::Final; }
            translated_all.push(cue.clone());
        }
        dedupe_checkpoint_cues(&mut translated_all);

        // Persist progressive partial subtitles after every batch so playback & resume work seamlessly
        let is_last = translated_all.len() >= total_cues;
        let mut partial_bundle = SubtitleBundle {
            schema_version: 0, rev: 0, media_fingerprint: String::new(), source_fp: String::new(), config_fp: String::new(), model_version: String::new(), prompt_version: String::new(), coverage: Vec::new(), raw_coverage: Vec::new(),
            ocr_review_history: Vec::new(),
            video_id: video_id.to_string(),
            title: title.to_string(),
            target_lang: latest_cfg.target_lang.clone(),
            source: source.clone(),
            ocr_engine: ocr_engine.clone(),
            hardsub_box: hardsub_box.clone(),
            partial: !is_last,
            glossary: memory.to_glossary_map(),
            cast: memory.cast.clone(),
            speaker_overrides: BTreeMap::new(),
            scene_note: memory.scene_note.clone(),
            signs: signs.clone(),
            run_id: active_run_id.map(str::to_owned),
            cues: translated_all.clone(),
        };
        cache_checkpoint(data_dir, &mut partial_bundle);
        emit(TranslateEvent::milestone(
            pct,
            "process",
            Some("translate"),
            "translation_complete",
            &translated_all,
            None,
        ));
    }

    let mut bundle = SubtitleBundle {
        schema_version: 0, rev: 0, media_fingerprint: String::new(), source_fp: String::new(), config_fp: String::new(), model_version: String::new(), prompt_version: String::new(), coverage: Vec::new(), raw_coverage: Vec::new(),
        ocr_review_history: Vec::new(),
        video_id: video_id.to_string(),
        title: title.to_string(),
        target_lang: latest_cfg.target_lang.clone(),
        source,
        ocr_engine,
        hardsub_box,
        partial: false,
        glossary: memory.to_glossary_map(),
        cast: memory.cast,
        speaker_overrides: BTreeMap::new(),
        scene_note: memory.scene_note,
        signs,
        run_id: active_run_id.map(str::to_owned),
        cues: translated_all,
    };
    refresh_coverage(&mut bundle);
    if let Err(err) = save_cached_subtitles(data_dir, &mut bundle) {
        eprintln!("[cache] subtitle cache write failed (kept raw cache for resume): {err}");
    } else if !bundle.partial {
        let _ = fs::remove_file(raw_cache_path(data_dir, video_id));
    }
    if bundle.partial { return Err("Translation incomplete: cues need retry".to_string()); }
    emit(TranslateEvent::milestone(
        100,
        "complete",
        None,
        "complete",
        &bundle.cues,
        None,
    ));
    Ok(bundle)
}

pub fn list_cached_subtitles(data_dir: &Path) -> Vec<SubtitleSummary> {
    let dir = data_dir.join("subtitles");
    let Ok(entries) = fs::read_dir(dir) else {
        return vec![];
    };
    let backups = crate::subtitle_backup::scan_backups(data_dir);
    let mut out: Vec<(SubtitleSummary, Option<SystemTime>, bool)> = vec![];
    for entry in entries.flatten() {
        let p = entry.path();
        if p.extension().and_then(|e| e.to_str()) != Some("json") {
            continue;
        }
        let Ok(raw) = fs::read_to_string(&p) else {
            continue;
        };
        let Ok(bundle) = serde_json::from_str::<SubtitleBundle>(&raw) else {
            continue;
        };
        let file_name = p
            .file_name()
            .map(|n| n.to_string_lossy().to_string())
            .unwrap_or_default();
        if file_name.ends_with("_raw.json") {
            continue;
        }
        let (mut mismatch_count, mut duplicate_count, mut noise_count, mut reviewed_count) =
            (0usize, 0usize, 0usize, 0usize);
        for cue in &bundle.cues {
            let Some(review) = &cue.ocr_review else {
                continue;
            };
            let differs = review
                .suggestion
                .keep
                .as_deref()
                .map(|keep| {
                    let norm_keep = keep.split_whitespace().collect::<Vec<_>>().join(" ");
                    let norm_orig = cue
                        .original
                        .split_whitespace()
                        .collect::<Vec<_>>()
                        .join(" ");
                    !norm_keep.is_empty() && norm_keep != norm_orig
                })
                .unwrap_or(false);
            let is_dup =
                review.suggestion.kind == crate::ocr::suggestion::SuggestionKind::Duplicate;
            let is_trim = review.suggestion.kind == crate::ocr::suggestion::SuggestionKind::Trim;
            let is_uncertain =
                review.suggestion.kind == crate::ocr::suggestion::SuggestionKind::Uncertain;
            if review.decision.is_some() {
                if is_dup || ((is_trim || is_uncertain) && differs) {
                    reviewed_count += 1;
                }
            } else if is_dup {
                duplicate_count += 1;
            } else if is_trim && differs {
                noise_count += 1;
            } else if is_uncertain && differs {
                mismatch_count += 1;
            }
        }
        let size_bytes = fs::metadata(&p)
            .map(|m| m.len())
            .unwrap_or(raw.len() as u64);
        let modified = fs::metadata(&p).and_then(|m| m.modified()).ok();
        let updated_at = modified.map(|t| chrono::DateTime::<chrono::Utc>::from(t).to_rfc3339());
        let is_draft = mismatch_count + duplicate_count + noise_count > 0;
        let (backup_count, backup_total_bytes, backup_duplicate_count) =
            crate::subtitle_backup::summarize(&backups, &file_name);
        let pending_sign_count = bundle
            .signs
            .iter()
            .filter(|s| s.review_status == crate::ocr::SignReviewStatus::Pending)
            .count();
        let complete = migrate_cache(bundle.clone()).is_complete();
        out.push((
            SubtitleSummary {
                complete,
                file_name,
                title: if bundle.title.is_empty() {
                    bundle.video_id.clone()
                } else {
                    bundle.title
                },
                video_id: bundle.video_id,
                target_lang: bundle.target_lang,
                source: bundle.source,
                ocr_engine: bundle.ocr_engine,
                line_count: bundle.cues.len(),
                sign_count: bundle.signs.len(),
                pending_sign_count,
                mismatch_count,
                duplicate_count,
                noise_count,
                reviewed_count,
                size_bytes,
                is_old_version: false,
                is_draft,
                updated_at,
                backup_count,
                backup_total_bytes,
                backup_duplicate_count,
            },
            modified,
            is_draft,
        ));
    }
    let mut group_len: HashMap<String, usize> = HashMap::new();
    let mut newest: HashMap<String, Option<SystemTime>> = HashMap::new();
    for (summary, modified, is_draft) in &out {
        *group_len.entry(summary.video_id.clone()).or_default() += 1;
        if *is_draft {
            continue;
        }
        let slot = newest.entry(summary.video_id.clone()).or_default();
        *slot = (*slot).max(*modified);
    }
    let mut out: Vec<SubtitleSummary> = out
        .into_iter()
        .map(|(mut summary, modified, is_draft)| {
            if group_len[&summary.video_id] > 1 {
                summary.is_old_version = !is_draft
                    && newest
                        .get(&summary.video_id)
                        .is_some_and(|latest| modified < *latest);
            }
            summary
        })
        .collect();
    out.sort_by(|a, b| a.title.cmp(&b.title));
    out
}

pub fn delete_cached_subtitle(data_dir: &Path, file_name: &str, delete_backups: bool) -> Result<(), String> {
    let _guard = QUEUE_DECISIONS_LOCK
        .lock()
        .map_err(|error| error.to_string())?;
    if file_name.contains('/') || file_name.contains('\\') || file_name.contains("..") {
        return Err("Invalid file name".to_string());
    }
    crate::subtitle_backup::validate_sub_name(file_name)?;
    let path = data_dir.join("subtitles").join(file_name);
    let bundle = fs::read_to_string(&path)
        .ok()
        .and_then(|raw| serde_json::from_str::<SubtitleBundle>(&raw).ok());
    if path.is_file() {
        fs::remove_file(path).map_err(|e| e.to_string())?;
    }
    let backups = if delete_backups {
        crate::subtitle_backup::delete_all_backups(data_dir, file_name).map(|_| ())
    } else {
        Ok(())
    };
    if let Some(bundle) = bundle {
        let _ = crate::ocr::evidence::delete_ocr_evidence(data_dir, &bundle.video_id);
    }
    backups.map(|_| ())
}

pub fn prepare_retranslate_from_cache(
    data_dir: &Path,
    file_name: &str,
) -> Result<(String, String), String> {
    let (vid, title, _) = prepare_retranslate_from_cache_with_run_id(data_dir, file_name)?;
    Ok((vid, title))
}

pub fn prepare_retranslate_from_cache_with_run_id(
    data_dir: &Path,
    file_name: &str,
) -> Result<(String, String, String), String> {
    let _guard = QUEUE_DECISIONS_LOCK
        .lock()
        .map_err(|error| error.to_string())?;
    if file_name.contains('/') || file_name.contains('\\') || file_name.contains("..") {
        return Err("Invalid file name".to_string());
    }
    let path = data_dir.join("subtitles").join(file_name);
    let raw = fs::read_to_string(&path).map_err(|e| format!("Subtitle cache not found: {e}"))?;
    let bundle: SubtitleBundle = serde_json::from_str(&raw).map_err(|e| e.to_string())?;
    if crate::qa_isolated() && (bundle.video_id.is_empty() || !bundle.video_id.chars().all(|c| c.is_ascii_alphanumeric() || c == '-' || c == '_')) {
        return Err("QA cô lập: video_id không hợp lệ".into());
    }
    let mut raw_cues: Vec<SubtitleCue> = bundle
        .cues
        .iter()
        .map(|c| SubtitleCue {
            state: Default::default(), user_edited: false, id: String::new(), version: 0,
            start_ms: c.start_ms,
            end_ms: c.end_ms,
            original: c.original.clone(),
            translated: String::new(),
            speaker: c.speaker.clone(),
            ocr_review: c.ocr_review.clone(),
        })
        .collect();
    if bundle.source == "whisper" {
        cleanup_whisper_cues(&mut raw_cues);
    }
    let raw_signs: Vec<crate::ocr::SignCue> = bundle
        .signs
        .into_iter()
        .map(|mut s| {
            s.translated.clear();
            s
        })
        .collect();
    let seed_run_id = uuid::Uuid::new_v4().to_string();
    let total_dur = raw_cues.iter().map(|c| c.end_ms).max();
    save_raw_cache_full(
        data_dir,
        &bundle.video_id,
        &bundle.source,
        bundle.ocr_engine,
        bundle.hardsub_box,
        &raw_signs,
        &raw_cues,
        false,
        0,
        0,
        (!bundle.media_fingerprint.is_empty()).then_some(bundle.media_fingerprint.as_str()),
        None,
        total_dur,
        Some(&seed_run_id),
    )?;
    let _ = fs::remove_file(&path);
    Ok((bundle.video_id, bundle.title, seed_run_id))
}

pub fn prepare_rewhisper_from_cache(
    data_dir: &Path,
    file_name: &str,
    max_backups: u8,
) -> Result<(String, String), String> {
    let _guard = QUEUE_DECISIONS_LOCK
        .lock()
        .map_err(|error| error.to_string())?;
    if file_name.contains('/') || file_name.contains('\\') || file_name.contains("..") {
        return Err("Invalid file name".to_string());
    }
    let path = data_dir.join("subtitles").join(file_name);
    let raw = fs::read_to_string(&path).map_err(|e| format!("Subtitle cache not found: {e}"))?;
    let bundle: SubtitleBundle = serde_json::from_str(&raw).map_err(|e| e.to_string())?;
    // Snapshot first; if it fails the live file stays untouched.
    crate::subtitle_backup::create_backup_snapshot(data_dir, file_name, max_backups)?;
    fs::remove_file(&path).map_err(|e| e.to_string())?;
    let _ = fs::remove_file(raw_cache_path(data_dir, &bundle.video_id));
    write_source_override(data_dir, &bundle.video_id, "whisper");
    Ok((bundle.video_id, bundle.title))
}

pub fn prepare_reocr_from_cache(
    data_dir: &Path,
    file_name: &str,
    max_backups: u8,
) -> Result<(String, String), String> {
    let _guard = QUEUE_DECISIONS_LOCK
        .lock()
        .map_err(|error| error.to_string())?;
    if file_name.contains('/') || file_name.contains('\\') || file_name.contains("..") {
        return Err("Invalid file name".to_string());
    }
    let path = data_dir.join("subtitles").join(file_name);
    let raw = fs::read_to_string(&path).map_err(|e| format!("Subtitle cache not found: {e}"))?;
    let bundle: SubtitleBundle = serde_json::from_str(&raw).map_err(|e| e.to_string())?;
    // Snapshot first; if it fails the live file stays untouched.
    crate::subtitle_backup::create_backup_snapshot(data_dir, file_name, max_backups)?;
    fs::remove_file(&path).map_err(|e| e.to_string())?;
    let _ = fs::remove_file(raw_cache_path(data_dir, &bundle.video_id));
    write_source_override(data_dir, &bundle.video_id, "ocr");
    Ok((bundle.video_id, bundle.title))
}

pub fn export_cached_srt(
    data_dir: &Path,
    file_name: &str,
    mode: Option<&str>,
) -> Result<String, String> {
    if file_name.contains('/') || file_name.contains('\\') || file_name.contains("..") {
        return Err("Invalid file name".to_string());
    }
    let path = data_dir.join("subtitles").join(file_name);
    let raw = fs::read_to_string(&path).map_err(|e| format!("Subtitle cache not found: {e}"))?;
    let bundle: SubtitleBundle = serde_json::from_str(&raw).map_err(|e| e.to_string())?;
    let downloads = if crate::qa_isolated() {
        crate::qa_downloads_dir(data_dir)?
    } else {
        std::env::var_os("HOME")
            .map(|h| PathBuf::from(h).join("Downloads"))
            .unwrap_or_else(std::env::temp_dir)
    };
    let _ = fs::create_dir_all(&downloads);
    let safe_title: String = bundle
        .title
        .chars()
        .map(|c| if "<>:\"/\\|?*".contains(c) { '_' } else { c })
        .take(80)
        .collect();
    let export_id = if crate::qa_isolated() {
        bundle.video_id.chars().map(|c| if c.is_ascii_alphanumeric() || c == '-' || c == '_' { c } else { '_' }).collect::<String>()
    } else { bundle.video_id.clone() };
    let base = if safe_title.trim().is_empty() {
        export_id.clone()
    } else {
        format!("{} [{}]", safe_title.trim(), export_id)
    };
    let export_mode = mode.unwrap_or("translated");
    let suffix = match export_mode {
        "original" => "original".to_string(),
        "reviewed" => "ocr-reviewed".to_string(),
        "signs" => "ocr-signs".to_string(),
        "bilingual" => format!("{}+orig", bundle.target_lang),
        _ => bundle.target_lang.clone(),
    };
    let suffix = if crate::qa_isolated() {
        suffix.chars().map(|c| if c.is_ascii_alphanumeric() || c == '-' || c == '_' || c == '+' { c } else { '_' }).collect::<String>()
    } else { suffix };
    let dest = downloads.join(format!("{base}.{suffix}.srt"));
    if crate::qa_isolated() && fs::symlink_metadata(&dest).is_ok_and(|m| m.file_type().is_symlink()) {
        return Err("QA cô lập: không ghi đè symlink".into());
    }
    write_srt_file_with_mode(&bundle, &dest, export_mode)?;
    Ok(dest.to_string_lossy().to_string())
}

fn format_srt_time(ms: u64) -> String {
    let total_s = ms / 1000;
    let rem_ms = ms % 1000;
    let h = total_s / 3600;
    let m = (total_s % 3600) / 60;
    let s = total_s % 60;
    format!("{h:02}:{m:02}:{s:02},{rem_ms:03}")
}

pub fn lang_key(language: &str) -> Option<&'static str> {
    let normalized = language.trim().to_lowercase();
    let base = normalized.split(['-', '_']).next().unwrap_or("");
    let code = match base {
        "vietnamese" | "vi" | "vie" | "tiếng việt" | "tieng viet" => "vie",
        "english" | "en" | "eng" => "eng",
        "chinese" | "simplified chinese" | "traditional chinese" | "zh" | "zho" | "chi" => "zho",
        "japanese" | "ja" | "jpn" => "jpn",
        "korean" | "ko" | "kor" => "kor",
        "french" | "fr" | "fra" | "fre" => "fra",
        "spanish" | "es" | "spa" => "spa",
        "german" | "de" | "deu" | "ger" => "deu",
        "thai" | "th" | "tha" => "tha",
        "indonesian" | "id" | "ind" => "ind",
        "russian" | "ru" | "rus" => "rus",
        "portuguese" | "pt" | "por" => "por",
        _ => return None,
    };
    Some(code)
}

pub fn languages_match(a: &str, b: &str) -> bool {
    lang_key(a).is_some_and(|key| Some(key) == lang_key(b))
}

pub fn iso639_2_lang_code(target_lang: &str) -> &'static str {
    lang_key(target_lang).unwrap_or("und")
}

pub fn normalize_cues_for_mov_text(cues: &[SubtitleCue]) -> Vec<SubtitleCue> {
    const NEAR_SIMULTANEOUS_MS: u64 = 60;
    const MIN_CUE_DURATION_MS: u64 = 580;
    const MICRO_GAP_CLOSE_MS: u64 = 120;

    let mut sorted: Vec<SubtitleCue> = cues
        .iter()
        .filter(|c| !c.translated.trim().is_empty() || !c.original.trim().is_empty())
        .cloned()
        .collect();
    if sorted.is_empty() {
        return sorted;
    }
    sorted.sort_by_key(|c| c.start_ms);

    let mut merged: Vec<SubtitleCue> = Vec::with_capacity(sorted.len());
    for mut cur in sorted {
        cur.translated = if cur.translated.trim().is_empty() {
            cur.original.trim().to_string()
        } else {
            cur.translated.trim().to_string()
        };
        if let Some(prev) = merged.last_mut() {
            if cur.start_ms < prev.start_ms.saturating_add(NEAR_SIMULTANEOUS_MS) {
                if cur.translated != prev.translated && !cur.translated.is_empty() {
                    prev.translated = format!("{}\n{}", prev.translated, cur.translated);
                }
                prev.end_ms = prev.end_ms.max(cur.end_ms);
                continue;
            }
        }
        merged.push(cur);
    }

    let len = merged.len();
    for i in 0..len {
        let start = merged[i].start_ms;
        let raw_end = if merged[i].end_ms <= start {
            start.saturating_add(MIN_CUE_DURATION_MS)
        } else {
            merged[i].end_ms
        };
        let mut end = raw_end.max(start.saturating_add(MIN_CUE_DURATION_MS));
        if i + 1 < len {
            let next_start = merged[i + 1].start_ms;
            end = end.min(next_start);
            let gap = next_start.saturating_sub(end);
            if gap > 0 && gap <= MICRO_GAP_CLOSE_MS {
                end = next_start;
            }
        }
        merged[i].end_ms = end;
    }

    merged
}

fn duplicate_resolutions(cues: &[SubtitleCue]) -> (Vec<bool>, BTreeMap<usize, (u64, u64, &str)>) {
    use crate::ocr::suggestion::SuggestionKind;
    let mut dropped = vec![false; cues.len()];
    let mut merged = BTreeMap::new();
    for (index, cue) in cues.iter().enumerate().skip(1) {
        let Some(review) = cue.ocr_review.as_ref() else {
            continue;
        };
        if review.suggestion.kind != SuggestionKind::Duplicate {
            continue;
        }
        let first = &cues[index - 1];
        match review.decision {
            Some(OcrDecision::KeepFirst) => dropped[index] = true,
            Some(OcrDecision::KeepSecond) => dropped[index - 1] = true,
            Some(OcrDecision::Merge) => {
                dropped[index] = true;
                merged.insert(
                    index - 1,
                    (
                        first.start_ms,
                        first.end_ms.max(cue.end_ms),
                        first.original.as_str(),
                    ),
                );
            }
            _ => {}
        }
    }
    (dropped, merged)
}

pub fn write_srt_file(bundle: &SubtitleBundle, dest: &Path) -> Result<(), String> {
    let normalized = SubtitleBundle {
        schema_version: 0, rev: 0, media_fingerprint: String::new(), source_fp: String::new(), config_fp: String::new(), model_version: String::new(), prompt_version: String::new(), coverage: Vec::new(), raw_coverage: Vec::new(),
        ocr_review_history: Vec::new(),
        video_id: bundle.video_id.clone(),
        title: bundle.title.clone(),
        target_lang: bundle.target_lang.clone(),
        source: bundle.source.clone(),
        ocr_engine: bundle.ocr_engine.clone(),
        hardsub_box: bundle.hardsub_box,
        partial: bundle.partial,
        glossary: BTreeMap::new(),
        cast: BTreeMap::new(),
        speaker_overrides: BTreeMap::new(),
        scene_note: String::new(),
        signs: Vec::new(),
        run_id: None,
        cues: normalize_cues_for_mov_text(&bundle.cues),
    };
    write_srt_file_with_mode(&normalized, dest, "translated")
}

pub fn write_srt_file_with_mode(
    bundle: &SubtitleBundle,
    dest: &Path,
    mode: &str,
) -> Result<(), String> {
    let mut out = String::new();
    if mode == "reviewed" || mode == "signs" {
        use crate::ocr::suggestion::SuggestionKind;
        let mut entries: Vec<(u64, u64, &str)> = Vec::new();
        let (dropped, merged) = if mode == "reviewed" {
            duplicate_resolutions(&bundle.cues)
        } else {
            (vec![false; bundle.cues.len()], BTreeMap::new())
        };
        for (index, cue) in bundle.cues.iter().enumerate() {
            if dropped[index] {
                continue;
            }
            if let Some(&(start, end, text)) = merged.get(&index) {
                entries.push((start, end, text));
                continue;
            }
            let accepted = cue.ocr_review.as_ref().filter(|review| {
                review.decision == Some(OcrDecision::Accepted)
                    && !review.suggestion.locked
                    && !crate::ocr::suggestion::suggest(&cue.original, &[]).locked
            });
            let kind = accepted.map(|review| &review.suggestion.kind);
            if mode == "signs" {
                if kind == Some(&SuggestionKind::Sign) {
                    entries.push((cue.start_ms, cue.end_ms, &cue.original));
                }
            } else if !matches!(
                kind,
                Some(SuggestionKind::Background | SuggestionKind::Sign)
            ) {
                let text = accepted
                    .and_then(|review| {
                        (review.suggestion.kind == SuggestionKind::Trim)
                            .then_some(review.suggestion.keep.as_deref())
                            .flatten()
                            .filter(|text| {
                                review.suggestion.stable_frames >= 2
                                    && crate::ocr::suggestion::han_count(text) > 3
                                    && cue.original.contains(text)
                            })
                    })
                    .unwrap_or(&cue.original);
                entries.push((cue.start_ms, cue.end_ms, text));
            }
        }
        if mode == "signs" {
            entries.extend(
                bundle
                    .signs
                    .iter()
                    .filter(|sign| sign.review_status == crate::ocr::SignReviewStatus::Approved)
                    .map(|sign| (sign.start_ms, sign.end_ms, sign.original.as_str())),
            );
        }
        entries.sort_by_key(|entry| entry.0);
        for (index, (start, end, text)) in entries.iter().enumerate() {
            out.push_str(&format!(
                "{}\n{} --> {}\n{}\n\n",
                index + 1,
                format_srt_time(*start),
                format_srt_time(*end),
                text
            ));
        }
        return fs::write(dest, out).map_err(|error| error.to_string());
    }
    for (i, cue) in bundle.cues.iter().enumerate() {
        let text = match mode {
            "original" => cue.original.clone(),
            "bilingual" => {
                if cue.original.trim().is_empty() || cue.original == cue.translated {
                    cue.translated.clone()
                } else {
                    format!("{}\n{}", cue.translated, cue.original)
                }
            }
            _ => cue.translated.clone(),
        };
        out.push_str(&format!(
            "{}\n{} --> {}\n{}\n\n",
            i + 1,
            format_srt_time(cue.start_ms),
            format_srt_time(cue.end_ms),
            text
        ));
    }
    fs::write(dest, out).map_err(|e| e.to_string())
}

pub fn subtitle_backup_dest(rclone_remote: &str) -> String {
    let trimmed = rclone_remote.trim().trim_end_matches('/');
    if trimmed.ends_with(':') {
        format!("{trimmed}_ytcs_subtitles")
    } else {
        format!("{trimmed}/_ytcs_subtitles")
    }
}

pub async fn backup_subtitles_to_cloud(
    data_dir: &Path,
    bin_dir: &Path,
    rclone_remote: &str,
) -> Result<usize, String> {
    let subs_dir = data_dir.join("subtitles");
    let count = list_cached_subtitles(data_dir).len();
    if count == 0 {
        return Ok(0);
    }
    crate::tools::verify_remote_ready(bin_dir, rclone_remote).await?;
    let rclone = crate::tools::find_binary("rclone", bin_dir)
        .ok_or_else(|| "rclone is not installed".to_string())?;
    let dest = subtitle_backup_dest(rclone_remote);
    let out = tokio::process::Command::new(rclone)
        .env("PATH", crate::tools::build_env_path(bin_dir))
        .args([
            "copy",
            &subs_dir.to_string_lossy(),
            &dest,
            "--include",
            "*.json",
            "--exclude",
            "*_raw.json",
            "--update",
        ])
        .output()
        .await
        .map_err(|e| format!("Failed to run rclone backup: {e}"))?;
    if !out.status.success() {
        return Err(String::from_utf8_lossy(&out.stderr).trim().to_string());
    }
    Ok(count)
}

pub async fn restore_single_subtitle_from_cloud(
    data_dir: &Path,
    bin_dir: &Path,
    rclone_remote: &str,
    video_id: &str,
    target_lang: &str,
) -> Result<SubtitleSummary, String> {
    crate::tools::verify_remote_ready(bin_dir, rclone_remote).await?;
    let rclone = crate::tools::find_binary("rclone", bin_dir)
        .ok_or_else(|| "rclone is not installed".to_string())?;
    let subs_dir = data_dir.join("subtitles");
    let _ = fs::create_dir_all(&subs_dir);
    let src = subtitle_backup_dest(rclone_remote);
    let pattern = format!("{video_id}__*.json");
    let out = tokio::process::Command::new(rclone)
        .env("PATH", crate::tools::build_env_path(bin_dir))
        .args([
            "copy",
            &src,
            &subs_dir.to_string_lossy(),
            "--include",
            &pattern,
            "--exclude",
            "*_raw.json",
            "--update",
        ])
        .output()
        .await
        .map_err(|e| format!("Failed to restore subtitle from cloud: {e}"))?;
    if !out.status.success() {
        return Err(String::from_utf8_lossy(&out.stderr).trim().to_string());
    }
    let all = list_cached_subtitles(data_dir);
    all.into_iter()
        .find(|s| s.video_id == video_id && languages_match(&s.target_lang, target_lang))
        .or_else(|| list_cached_subtitles(data_dir).into_iter().find(|s| s.video_id == video_id))
        .ok_or_else(|| "Không tìm thấy file phụ đề của video này trong _ytcs_subtitles".to_string())
}

pub async fn probe_target_language(
    data_dir: &Path,
    bin_dir: &Path,
    config: &AppConfig,
    url: &str,
    video_id: &str,
    local_media_path: Option<&Path>,
    duration_hint_sec: Option<f64>,
) -> Result<crate::library_meta::LanguageProbeRecord, String> {
    let _sweep_guard = crate::temp_sweep::SWEEP_LOCK.read().await;
    let now = chrono::Utc::now().to_rfc3339();
    let ffmpeg = find_binary("ffmpeg", bin_dir)
        .ok_or_else(|| "ffmpeg chưa được cài đặt".to_string())?;
    let run_tag = &uuid::Uuid::new_v4().simple().to_string()[..8];
    let tmp_dir = PathBuf::from(&config.temp_dir).join(format!("probe_{video_id}_{run_tag}"));
    let _ = fs::remove_dir_all(&tmp_dir);
    fs::create_dir_all(&tmp_dir).map_err(|e| e.to_string())?;
    struct ProbeTempDir(PathBuf);
    impl Drop for ProbeTempDir {
        fn drop(&mut self) {
            let _ = fs::remove_dir_all(&self.0);
        }
    }
    let _cleanup = ProbeTempDir(tmp_dir.clone());

    let local_valid = local_media_path.filter(|p| p.is_file());
    let media_input = if let Some(lp) = local_valid {
        lp.to_string_lossy().into_owned()
    } else {
        let cache = fs::read(data_dir.join("saved_ids.json"))
            .ok()
            .and_then(|raw| serde_json::from_slice::<crate::jobs::SavedIdsCache>(&raw).ok());
        let cloud_file = cache.as_ref().and_then(|c| c.files.get(video_id));
        if let Some(name) = cloud_file.and_then(|f| crate::download::local_file_name(&f.remote_path)) {
            let dl_path = crate::download::resolve_dest_dir(None, &config.download_dir).join(name);
            if dl_path.is_file() {
                dl_path.to_string_lossy().into_owned()
            } else {
                format!("http://127.0.0.1:{}/stream/{video_id}?source=cloud", config.port)
            }
        } else if cloud_file.is_some() {
            format!("http://127.0.0.1:{}/stream/{video_id}?source=cloud", config.port)
        } else if crate::media_source::valid_youtube_media_url(url) {
            let resolved = crate::media_source::resolve_media(
                data_dir,
                bin_dir,
                config,
                None,
                url,
                video_id,
                &tmp_dir.join("probe_video.mp4"),
                crate::media_source::MediaKind::Video,
            )
            .await?;
            resolved.to_string_lossy().into_owned()
        } else {
            return Ok(crate::library_meta::LanguageProbeRecord {
                target_lang: config.target_lang.clone(),
                verdict: "uncertain".to_string(),
                detected_lang: None,
                confidence: None,
                detail: Some("Không tìm thấy nguồn media để quét thử".to_string()),
                probed_at: now,
            });
        }
    };

    let (mut duration_ms, mut vid_w, mut vid_h) = (
        duration_hint_sec
            .filter(|d| d.is_finite() && *d > 0.0)
            .map(|d| (d * 1000.0) as u64)
            .unwrap_or(0),
        1280u32,
        720u32,
    );
    if duration_ms == 0 {
        if let Ok(probe_out) = Command::new(&ffmpeg)
            .kill_on_drop(true)
            .args(["-hide_banner", "-i", &media_input])
            .env("PATH", build_env_path(bin_dir))
            .output()
            .await
        {
            let (d, w, h) = crate::ocr::pipeline::parse_ffmpeg_probe_stderr(
                &String::from_utf8_lossy(&probe_out.stderr),
            );
            if d > 0 {
                duration_ms = d;
            }
            if w > 0 && h > 0 {
                vid_w = w;
                vid_h = h;
            }
        }
    }
    let dur_secs = if duration_ms > 0 {
        (duration_ms as f64) / 1000.0
    } else {
        120.0
    };

    // Step 1: Cheap 6-frame hardsub OCR probe
    let mut hardsub_probe = crate::ocr::pipeline::HardsubLanguageProbe::default();
    if config.ocr_mode != "off" && crate::ocr::is_ocr_ready(data_dir) {
        if let Ok(res) = crate::ocr::pipeline::probe_hardsub_language_samples(
            data_dir,
            bin_dir,
            config,
            &media_input,
            duration_ms.max(30_000),
            vid_w,
            vid_h,
            &tmp_dir.join("ocr_lang"),
        )
        .await
        {
            hardsub_probe = res;
        }
    }

    if hardsub_probe.has_target_hardsub && !hardsub_probe.has_foreign_hardsub {
        return Ok(crate::library_meta::LanguageProbeRecord {
            target_lang: config.target_lang.clone(),
            verdict: "target_hardsub".to_string(),
            detected_lang: Some(iso639_2_lang_code(&config.target_lang).to_string()),
            confidence: Some(0.95),
            detail: Some(format!(
                "Đã có chữ tiếng Việt trên hình ({}/{} khung mẫu) · Không cần dịch AI",
                hardsub_probe.distinct_target_frames.max(2),
                hardsub_probe.total_frames_checked.max(6),
            )),
            probed_at: now,
        });
    }

    // Step 2 (4B): Run 30s Whisper probe when Step 1 is inconclusive OR when foreign hardsub is detected
    let whisper_ready = if config.whisper_mode == "cloud" {
        !config.whisper_cloud_api_key.trim().is_empty()
    } else {
        let model_name = if config.whisper_model.is_empty() {
            "small"
        } else {
            &config.whisper_model
        };
        (find_binary("whisper-cli", bin_dir).is_some() || find_binary("whisper", bin_dir).is_some())
            && whisper_model_path(data_dir, model_name).is_file()
    };

    if whisper_ready {
        if let Ok(Some(audio)) = detect_audio_language_30s(
            Path::new(&media_input),
            dur_secs,
            false,
            data_dir,
            bin_dir,
            config,
        )
        .await
        {
            let conf = audio.confidence.unwrap_or(0.0);
            if audio.has_speech && languages_match(&audio.language, &config.target_lang) && conf >= 0.70 {
                let msg = if hardsub_probe.has_foreign_hardsub {
                    format!(
                        "Giọng nói đã là tiếng Việt ({:.0}% · có hardsub gốc trên hình)",
                        conf * 100.0
                    )
                } else {
                    format!("Giọng nói tiếng Việt ({:.0}% · Whisper 30s)", conf * 100.0)
                };
                return Ok(crate::library_meta::LanguageProbeRecord {
                    target_lang: config.target_lang.clone(),
                    verdict: "target_audio".to_string(),
                    detected_lang: Some(audio.language),
                    confidence: audio.confidence,
                    detail: Some(msg),
                    probed_at: now,
                });
            }
            if audio.has_speech && !languages_match(&audio.language, &config.target_lang) && conf >= 0.70 {
                return Ok(crate::library_meta::LanguageProbeRecord {
                    target_lang: config.target_lang.clone(),
                    verdict: "foreign".to_string(),
                    detected_lang: Some(audio.language.clone()),
                    confidence: audio.confidence,
                    detail: Some(format!("Phát hiện ngoại ngữ ({}) · Cần dịch", audio.language)),
                    probed_at: now,
                });
            }
        }
    }

    if hardsub_probe.has_foreign_hardsub {
        return Ok(crate::library_meta::LanguageProbeRecord {
            target_lang: config.target_lang.clone(),
            verdict: "foreign".to_string(),
            detected_lang: None,
            confidence: Some(0.85),
            detail: Some("Phát hiện hardsub ngoại ngữ trên hình · Cần dịch".to_string()),
            probed_at: now,
        });
    }

    Ok(crate::library_meta::LanguageProbeRecord {
        target_lang: config.target_lang.clone(),
        verdict: "uncertain".to_string(),
        detected_lang: None,
        confidence: None,
        detail: Some(if whisper_ready {
            "6 khung không chữ, mẫu 30s ít lời thoại · Chưa rõ ngôn ngữ".to_string()
        } else {
            "Không có hardsub · Chưa cài Whisper để nhận diện giọng nói".to_string()
        }),
        probed_at: now,
    })
}

pub async fn restore_subtitles_from_cloud(
    data_dir: &Path,
    bin_dir: &Path,
    rclone_remote: &str,
) -> Result<usize, String> {
    crate::tools::verify_remote_ready(bin_dir, rclone_remote).await?;
    let rclone = crate::tools::find_binary("rclone", bin_dir)
        .ok_or_else(|| "rclone is not installed".to_string())?;
    let subs_dir = data_dir.join("subtitles");
    let _ = fs::create_dir_all(&subs_dir);
    let src = subtitle_backup_dest(rclone_remote);
    let out = tokio::process::Command::new(rclone)
        .env("PATH", crate::tools::build_env_path(bin_dir))
        .args([
            "copy",
            &src,
            &subs_dir.to_string_lossy(),
            "--include",
            "*.json",
            "--exclude",
            "*_raw.json",
            "--update",
        ])
        .output()
        .await
        .map_err(|e| format!("Failed to run rclone restore: {e}"))?;
    if !out.status.success() {
        let err_txt = String::from_utf8_lossy(&out.stderr);
        if err_txt.to_lowercase().contains("not found") {
            return Ok(list_cached_subtitles(data_dir).len());
        }
        return Err(err_txt.trim().to_string());
    }
    Ok(list_cached_subtitles(data_dir).len())
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TranslationDetailRequest {
    pub job_id: String,
    #[serde(default)]
    pub raw_cursor: Option<String>,
    #[serde(default)]
    pub bundle_cursor: Option<String>,
    #[serde(default)]
    pub provisional_cursor: Option<String>,
}

#[derive(Debug, Clone)]
pub struct TranslationDetailContext {
    pub job_id: String,
    pub kind: String,
    pub status: String,
    pub video_id: Option<String>,
    pub target_lang: String,
    pub subtitle_decision: Option<String>,
    pub translation_run_id: Option<String>,
    pub resume_from_run_id: Option<String>,
    pub ocr_mode: Option<String>,
    pub created_at: String,
}

#[derive(Debug, Clone)]
struct ActiveTranslateBatch {
    seq: u64,
    run_id: Option<String>,
    cues: Vec<(u64, String)>,
    provisional: BTreeMap<usize, String>,
    provisional_version: u64,
    playhead_at_start: Option<u64>,
    invalidated: bool,
}

static ACTIVE_BATCH_SEQ: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(1);
static ACTIVE_TRANSLATE_BATCHES: std::sync::LazyLock<
    std::sync::Mutex<HashMap<String, ActiveTranslateBatch>>,
> = std::sync::LazyLock::new(|| std::sync::Mutex::new(HashMap::new()));

fn active_batch_key(video_id: &str, target_lang: &str) -> String {
    let lang_norm = lang_key(target_lang)
        .map(str::to_string)
        .unwrap_or_else(|| target_lang.trim().to_lowercase());
    format!("{video_id}::{lang_norm}")
}

struct ActiveBatchGuard {
    key: String,
    seq: u64,
    video_id: String,
}

impl ActiveBatchGuard {
    fn update(&self, lines: Vec<(usize, String)>) {
        let mut batches = ACTIVE_TRANSLATE_BATCHES.lock().unwrap_or_else(|e| e.into_inner());
        if let Some(batch) = batches.get_mut(&self.key).filter(|batch| batch.seq == self.seq) {
            let moved = batch.invalidated || batch.playhead_at_start.is_some_and(|start| seek_requires_replan(start, get_playhead(&self.video_id)));
            let next: BTreeMap<_, _> = lines.into_iter().filter(|(index, _)| !moved && *index < batch.cues.len()).collect();
            if batch.provisional != next {
                batch.provisional = next;
                batch.provisional_version += 1;
            }
        }
    }
}

impl Drop for ActiveBatchGuard {
    fn drop(&mut self) {
        let mut map = ACTIVE_TRANSLATE_BATCHES
            .lock()
            .unwrap_or_else(|e| e.into_inner());
        if map.get(&self.key).is_some_and(|b| b.seq == self.seq) {
            map.remove(&self.key);
        }
    }
}

fn register_active_batch(
    video_id: &str,
    target_lang: &str,
    run_id: Option<&str>,
    batch: &[SubtitleCue],
) -> ActiveBatchGuard {
    let key = active_batch_key(video_id, target_lang);
    let seq = ACTIVE_BATCH_SEQ.fetch_add(1, std::sync::atomic::Ordering::Relaxed);
    let cues = batch
        .iter()
        .map(|c| (c.start_ms, c.original.clone()))
        .collect();
    let mut map = ACTIVE_TRANSLATE_BATCHES
        .lock()
        .unwrap_or_else(|e| e.into_inner());
    map.insert(
        key.clone(),
        ActiveTranslateBatch {
            seq,
            run_id: run_id.map(str::to_owned),
            cues,
            provisional: BTreeMap::new(),
            provisional_version: 0,
            playhead_at_start: get_playhead(video_id),
            invalidated: false,
        },
    );
    ActiveBatchGuard { key, seq, video_id: video_id.to_string() }
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct JobCueRow {
    pub idx: usize,
    pub start_ms: u64,
    pub end_ms: u64,
    pub original: String,
    pub translated: String,
    pub state: CueState,
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub translating: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub speaker: Option<String>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct JobSignRow {
    pub start_ms: u64,
    pub end_ms: u64,
    pub original: String,
    pub translated: String,
    pub kind: crate::ocr::SignKind,
    pub review_status: crate::ocr::SignReviewStatus,
    pub confidence: f32,
    pub note: String,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TranslationDetailMeta {
    pub job_id: String,
    pub kind: String,
    pub status: String,
    pub video_id: Option<String>,
    pub target_lang: String,
    pub source: Option<String>,
    pub ocr_engine: Option<String>,
    pub completed_chunks: usize,
    pub total_chunks: usize,
    pub scanned_ms: u64,
    pub total_duration_ms: Option<u64>,
    pub raw_partial: bool,
    pub bundle_partial: bool,
    pub raw_cue_count: usize,
    pub translated_cue_count: usize,
    pub translating_cue_count: usize,
    pub active_batch_start_idx: Option<usize>,
    pub active_batch_end_idx: Option<usize>,
    pub failed_cue_count: usize,
    pub sign_count: usize,
    pub subtitle_decision: Option<String>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TranslationDetailResponse {
    pub unchanged: bool,
    pub raw_cursor: String,
    pub bundle_cursor: String,
    pub meta: TranslationDetailMeta,
    pub cues: Vec<JobCueRow>,
    pub signs: Vec<JobSignRow>,
    pub provisional_cursor: String,
    pub provisional_only: bool,
    pub provisional: Vec<ProvisionalCue>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ProvisionalCue {
    pub start_ms: u64,
    pub original: String,
    pub translated: String,
}

fn stat_cursor(path: &Path) -> Option<String> {
    let meta = fs::metadata(path).ok()?;
    let mtime_ns = meta
        .modified()
        .ok()
        .and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok())
        .map(|d| d.as_nanos())
        .unwrap_or(0);
    Some(format!("{mtime_ns}:{}", meta.len()))
}

fn cursor_matches_stat(
    req_cursor: Option<&str>,
    actual_stat: Option<&str>,
    allow_stale_match: bool,
) -> bool {
    let Some(req) = req_cursor else {
        return false;
    };
    match actual_stat {
        None => req == "none",
        Some(stat) => {
            req == stat || (allow_stale_match && req.strip_prefix("stale:") == Some(stat))
        }
    }
}

fn run_id_matches(cache_run_id: Option<&str>, ctx: &TranslationDetailContext) -> bool {
    if ctx.translation_run_id.is_none() && ctx.resume_from_run_id.is_none() {
        return true;
    }
    let Some(found) = cache_run_id else {
        return false;
    };
    ctx.translation_run_id.as_deref() == Some(found)
        || ctx.resume_from_run_id.as_deref() == Some(found)
}

fn is_raw_cache_eligible(
    data_dir: &Path,
    video_id: &str,
    raw: &RawCuesCache,
    ctx: &TranslationDetailContext,
) -> bool {
    if !run_id_matches(raw.run_id.as_deref(), ctx) {
        return false;
    }
    if let Some(override_mode) = peek_source_override(data_dir, video_id) {
        if override_mode == "whisper" && raw.source.starts_with("hardsub-ocr") {
            return false;
        }
        if override_mode == "ocr" && raw.source == "whisper" {
            return false;
        }
    }
    if ctx.ocr_mode.as_deref() == Some("off") && raw.source.starts_with("hardsub-ocr") {
        return false;
    }
    true
}

fn is_bundle_cache_eligible(
    bundle_path: &Path,
    bundle: &SubtitleBundle,
    ctx: &TranslationDetailContext,
) -> bool {
    if ctx.status == "done" {
        if matches!(
            ctx.subtitle_decision.as_deref(),
            Some("embed_failed" | "skipped_same_lang")
        ) {
            return false;
        }
        if bundle.run_id.is_some() {
            return run_id_matches(bundle.run_id.as_deref(), ctx);
        }
        // Legacy compatibility when `run_id` is absent on old completed bundles: require mtime >= job created_at.
        if let (Ok(created), Ok(meta)) = (
            chrono::DateTime::parse_from_rfc3339(&ctx.created_at),
            fs::metadata(bundle_path),
        ) {
            if let Ok(modified) = meta.modified() {
                let created_sys = std::time::SystemTime::from(created.with_timezone(&chrono::Utc));
                return modified + std::time::Duration::from_secs(2) >= created_sys;
            }
        }
        return true;
    }
    if !bundle.partial {
        return false;
    }
    run_id_matches(bundle.run_id.as_deref(), ctx)
}

fn cue_from_bundle_row(idx: usize, cue: &SubtitleCue) -> JobCueRow {
    JobCueRow {
        idx,
        start_ms: cue.start_ms,
        end_ms: cue.end_ms,
        original: cue.original.clone(),
        translated: cue.translated.clone(),
        state: cue.state,
        translating: false,
        speaker: cue.speaker.clone(),
    }
}

fn sign_row_from_sign(sign: &crate::ocr::SignCue) -> JobSignRow {
    JobSignRow {
        start_ms: sign.start_ms,
        end_ms: sign.end_ms,
        original: sign.original.clone(),
        translated: sign.translated.clone(),
        kind: sign.kind,
        review_status: sign.review_status,
        confidence: sign.confidence,
        note: sign.note.clone(),
    }
}

pub fn read_translation_detail_snapshot(
    data_dir: &Path,
    ctx: &TranslationDetailContext,
    req: &TranslationDetailRequest,
) -> Result<TranslationDetailResponse, String> {
    let base_meta = TranslationDetailMeta {
        job_id: ctx.job_id.clone(),
        kind: ctx.kind.clone(),
        status: ctx.status.clone(),
        video_id: ctx.video_id.clone(),
        target_lang: ctx.target_lang.clone(),
        source: None,
        ocr_engine: None,
        completed_chunks: 0,
        total_chunks: 0,
        scanned_ms: 0,
        total_duration_ms: None,
        raw_partial: false,
        bundle_partial: false,
        raw_cue_count: 0,
        translated_cue_count: 0,
        translating_cue_count: 0,
        active_batch_start_idx: None,
        active_batch_end_idx: None,
        failed_cue_count: 0,
        sign_count: 0,
        subtitle_decision: ctx.subtitle_decision.clone(),
    };

    let Some(video_id) = ctx
        .video_id
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
    else {
        let unchanged = req.raw_cursor.as_deref() == Some("none")
            && req.bundle_cursor.as_deref() == Some("none");
        return Ok(TranslationDetailResponse {
            unchanged,
            raw_cursor: "none".to_string(),
            bundle_cursor: "none".to_string(),
            meta: base_meta,
            cues: Vec::new(),
            signs: Vec::new(),
            provisional_cursor: "none".into(),
            provisional_only: false,
            provisional: Vec::new(),
        });
    };

    let raw_path = raw_cache_path(data_dir, video_id);
    let bundle_path = cache_path(data_dir, video_id, &ctx.target_lang);
    let raw_stat = stat_cursor(&raw_path);
    let bundle_stat = stat_cursor(&bundle_path);

    let is_terminal = matches!(ctx.status.as_str(), "done" | "error" | "cancelled");
    let active_batch: Option<ActiveTranslateBatch> = if is_terminal {
        None
    } else {
        let key = active_batch_key(video_id, &ctx.target_lang);
        ACTIVE_TRANSLATE_BATCHES
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .get(&key)
            .filter(|b| !b.invalidated && run_id_matches(b.run_id.as_deref(), ctx)
                && !b.playhead_at_start.is_some_and(|start| seek_requires_replan(start, get_playhead(video_id))))
            .cloned()
    };

    let (req_bundle_base, req_batch_seq) = match req.bundle_cursor.as_deref() {
        Some(c) => match c.rsplit_once("@b") {
            Some((base, seq_str)) => (Some(base), seq_str.parse::<u64>().ok()),
            None => (Some(c), None),
        },
        None => (None, None),
    };
    let expected_batch_seq = active_batch.as_ref().map(|b| b.seq);
    let provisional_cursor = active_batch.as_ref().map(|batch| format!("{}:{}", batch.seq, batch.provisional_version)).unwrap_or_else(|| "none".into());
    let provisional: Vec<ProvisionalCue> = active_batch.as_ref().map(|batch| batch.provisional.iter().filter_map(|(index, translated)| {
        batch.cues.get(*index).map(|(start_ms, original)| ProvisionalCue { start_ms: *start_ms, original: original.clone(), translated: translated.clone() })
    }).collect()).unwrap_or_default();

    let raw_match = cursor_matches_stat(req.raw_cursor.as_deref(), raw_stat.as_deref(), true);
    let bundle_match = req_batch_seq == expected_batch_seq
        && cursor_matches_stat(
            req_bundle_base,
            bundle_stat.as_deref(),
            ctx.status != "done",
        );

    if raw_match && bundle_match {
        return Ok(TranslationDetailResponse {
            unchanged: req.provisional_cursor.as_deref().is_none_or(|cursor| cursor == provisional_cursor),
            raw_cursor: req.raw_cursor.clone().unwrap_or_else(|| "none".to_string()),
            bundle_cursor: req
                .bundle_cursor
                .clone()
                .unwrap_or_else(|| "none".to_string()),
            meta: base_meta,
            cues: Vec::new(),
            signs: Vec::new(),
            provisional_cursor,
            provisional_only: true,
            provisional,
        });
    }

    let (raw_cursor, raw_opt) = match raw_stat {
        None => ("none".to_string(), None),
        Some(stat) => match load_raw_cache(data_dir, video_id) {
            Some(raw) if is_raw_cache_eligible(data_dir, video_id, &raw, ctx) => (stat, Some(raw)),
            _ => (format!("stale:{stat}"), None),
        },
    };

    let (bundle_base_cursor, bundle_opt) = match bundle_stat {
        None => ("none".to_string(), None),
        Some(stat) => match load_cached_subtitles(data_dir, video_id, &ctx.target_lang) {
            Some(bundle) if is_bundle_cache_eligible(&bundle_path, &bundle, ctx) => {
                (stat, Some(bundle))
            }
            _ => (format!("stale:{stat}"), None),
        },
    };
    let bundle_cursor = match &active_batch {
        Some(b) => format!("{bundle_base_cursor}@b{}", b.seq),
        None => bundle_base_cursor,
    };

    let mut cues: Vec<JobCueRow> = match (&raw_opt, &bundle_opt) {
        (Some(raw), Some(bundle)) => {
            let mut by_key: HashMap<(u64, String), &SubtitleCue> = HashMap::new();
            let mut by_start: HashMap<u64, &SubtitleCue> = HashMap::new();
            for tr in &bundle.cues {
                by_key.insert((tr.start_ms, tr.original.clone()), tr);
                by_start.entry(tr.start_ms).or_insert(tr);
            }
            raw.cues
                .iter()
                .enumerate()
                .map(|(i, r)| {
                    let matched = by_key
                        .get(&(r.start_ms, r.original.clone()))
                        .copied()
                        .or_else(|| {
                            by_start
                                .get(&r.start_ms)
                                .copied()
                                .filter(|t| t.original == r.original)
                        });
                    if let Some(tr) = matched {
                        JobCueRow {
                            idx: i + 1,
                            start_ms: r.start_ms,
                            end_ms: r.end_ms.max(tr.end_ms),
                            original: r.original.clone(),
                            translated: tr.translated.clone(),
                            state: tr.state,
                            translating: false,
                            speaker: tr.speaker.clone().or_else(|| r.speaker.clone()),
                        }
                    } else {
                        JobCueRow {
                            idx: i + 1,
                            start_ms: r.start_ms,
                            end_ms: r.end_ms,
                            original: r.original.clone(),
                            translated: String::new(),
                            state: CueState::Pending,
                            translating: false,
                            speaker: r.speaker.clone(),
                        }
                    }
                })
                .collect()
        }
        (None, Some(bundle)) => bundle
            .cues
            .iter()
            .enumerate()
            .map(|(i, c)| cue_from_bundle_row(i + 1, c))
            .collect(),
        (Some(raw), None) => raw
            .cues
            .iter()
            .enumerate()
            .map(|(i, c)| JobCueRow {
                idx: i + 1,
                start_ms: c.start_ms,
                end_ms: c.end_ms,
                original: c.original.clone(),
                translated: String::new(),
                state: CueState::Pending,
                translating: false,
                speaker: c.speaker.clone(),
            })
            .collect(),
        (None, None) => Vec::new(),
    };

    if let Some(ref batch) = active_batch {
        let active_set: std::collections::HashSet<(u64, &str)> = batch
            .cues
            .iter()
            .map(|(ms, orig)| (*ms, orig.as_str()))
            .collect();
        for cue in &mut cues {
            if cue.state == CueState::Pending && active_set.contains(&(cue.start_ms, cue.original.as_str())) {
                cue.translating = true;
            }
        }
    }

    let signs: Vec<JobSignRow> = match (&raw_opt, &bundle_opt) {
        (Some(raw), Some(bundle)) => {
            if !bundle.signs.is_empty() {
                let mut tr_map: HashMap<(u64, String), &crate::ocr::SignCue> = HashMap::new();
                for s in &bundle.signs {
                    tr_map.insert((s.start_ms, s.original.clone()), s);
                }
                let mut merged: Vec<JobSignRow> = raw
                    .signs
                    .iter()
                    .map(|s| {
                        if let Some(tr) = tr_map.get(&(s.start_ms, s.original.clone())) {
                            sign_row_from_sign(tr)
                        } else {
                            sign_row_from_sign(s)
                        }
                    })
                    .collect();
                for s in &bundle.signs {
                    if !raw
                        .signs
                        .iter()
                        .any(|r| r.start_ms == s.start_ms && r.original == s.original)
                    {
                        merged.push(sign_row_from_sign(s));
                    }
                }
                merged
            } else {
                raw.signs.iter().map(sign_row_from_sign).collect()
            }
        }
        (None, Some(bundle)) => bundle.signs.iter().map(sign_row_from_sign).collect(),
        (Some(raw), None) => raw.signs.iter().map(sign_row_from_sign).collect(),
        (None, None) => Vec::new(),
    };

    let translated_cue_count = cues
        .iter()
        .filter(|c| matches!(c.state, CueState::Final | CueState::Passthrough))
        .count();
    let mut translating_cue_count = 0usize;
    let mut active_batch_start_idx: Option<usize> = None;
    let mut active_batch_end_idx: Option<usize> = None;
    for cue in &cues {
        if cue.translating {
            translating_cue_count += 1;
            if active_batch_start_idx.is_none() {
                active_batch_start_idx = Some(cue.idx);
            }
            active_batch_end_idx = Some(cue.idx);
        }
    }
    let failed_cue_count = cues.iter().filter(|c| c.state == CueState::Failed).count();
    let scanned_ms = raw_opt
        .as_ref()
        .and_then(|r| r.scanned_ms)
        .or_else(|| cues.iter().map(|c| c.end_ms).max())
        .unwrap_or(0);
    let total_duration_ms = raw_opt
        .as_ref()
        .and_then(|r| r.total_duration_ms)
        .or_else(|| {
            bundle_opt
                .as_ref()
                .and_then(|b| b.cues.iter().map(|c| c.end_ms).max())
        });

    let meta = TranslationDetailMeta {
        job_id: ctx.job_id.clone(),
        kind: ctx.kind.clone(),
        status: ctx.status.clone(),
        video_id: ctx.video_id.clone(),
        target_lang: ctx.target_lang.clone(),
        source: bundle_opt
            .as_ref()
            .map(|b| b.source.clone())
            .or_else(|| raw_opt.as_ref().map(|r| r.source.clone())),
        ocr_engine: bundle_opt
            .as_ref()
            .and_then(|b| b.ocr_engine.clone())
            .or_else(|| raw_opt.as_ref().and_then(|r| r.ocr_engine.clone())),
        completed_chunks: raw_opt.as_ref().map(|r| r.completed_chunks).unwrap_or(0),
        total_chunks: raw_opt.as_ref().map(|r| r.total_chunks).unwrap_or(0),
        scanned_ms,
        total_duration_ms,
        raw_partial: raw_opt.as_ref().is_some_and(|r| r.partial),
        bundle_partial: bundle_opt.as_ref().is_some_and(|b| b.partial),
        raw_cue_count: cues.len(),
        translated_cue_count,
        translating_cue_count,
        active_batch_start_idx,
        active_batch_end_idx,
        failed_cue_count,
        sign_count: signs.len(),
        subtitle_decision: ctx.subtitle_decision.clone(),
    };

    Ok(TranslationDetailResponse {
        unchanged: false,
        raw_cursor,
        bundle_cursor,
        meta,
        cues,
        signs,
        provisional_cursor,
        provisional_only: false,
        provisional,
    })
}

#[cfg(test)]
mod tests {
    #[test]
    fn migrate_legacy_cache_conservatively() {
        let raw = serde_json::json!({"videoId":"v","targetLang":"vi","source":"youtube-cc","partial":false,"cues":[{"startMs":0,"endMs":500,"original":"OK","translated":"OK"},{"startMs":600,"endMs":900,"original":"bye","translated":"tạm biệt"},{"startMs":1000,"endMs":1400,"original":"42","translated":""}]});
        let b = super::migrate_cache(serde_json::from_value(raw.clone()).unwrap());
        assert_eq!(b.schema_version, 2);
        assert!(b.cues.iter().all(|cue| cue.state == super::CueState::Final));
        assert!(b.is_complete());
        let mut partial = raw;
        partial["partial"] = true.into();
        assert!(!super::migrate_cache(serde_json::from_value(partial).unwrap()).is_complete());
    }

    #[test]
    fn media_fingerprint_changes_with_content_and_duration() {
        let dir = std::env::temp_dir().join(format!("ytcs-fp-{}", uuid::Uuid::new_v4()));
        std::fs::write(&dir, b"fixture one").unwrap();
        let first = super::media_fingerprint(&dir, 1000).unwrap();
        assert_ne!(first, super::media_fingerprint(&dir, 2000).unwrap());
        std::fs::write(&dir, b"fixture two").unwrap();
        assert_ne!(first, super::media_fingerprint(&dir, 1000).unwrap());
        std::fs::remove_file(dir).unwrap();
    }

    #[test]
    fn edit_cue_checks_revision_and_survives_checkpoint() {
        let dir = std::env::temp_dir().join(format!("ytcs-edit-{}", uuid::Uuid::new_v4()));
        let raw = serde_json::json!({"videoId":"v","targetLang":"vi","source":"youtube-cc","partial":true,"cues":[{"startMs":0,"endMs":500,"original":"hello","translated":"hello"}]});
        let mut bundle = super::migrate_cache(serde_json::from_value(raw).unwrap());
        super::save_cached_subtitles(&dir, &mut bundle).unwrap();
        let id = bundle.cues[0].id.clone();
        let edited = super::edit_cue(&dir, "v", "vi", &id, bundle.rev, "xin chào").unwrap();
        assert!(edited.partial);
        assert!(edited.cues[0].user_edited);
        assert!(super::edit_cue(&dir, "v", "vi", &id, bundle.rev, "stale").is_err());
        super::save_cached_subtitles(&dir, &mut bundle).unwrap();
        assert_eq!(bundle.cues[0].translated, "xin chào");
        std::fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn playhead_store_roundtrip() {
        super::set_playhead("playhead-store-fixture", 200_000);
        assert_eq!(super::get_playhead("playhead-store-fixture"), Some(200_000));
        super::clear_playhead("playhead-store-fixture");
        assert_eq!(super::get_playhead("playhead-store-fixture"), None);
    }

    #[test]
    fn playhead_maps_to_cue_and_clamps() {
        let cues = vec![super::SubtitleCue { start_ms: 0, end_ms: 999, original: "a".into(), translated: String::new(), state: super::CueState::Pending, user_edited: false, id: String::new(), version: 0, speaker: None, ocr_review: None }, super::SubtitleCue { start_ms: 1000, end_ms: 1999, original: "b".into(), translated: String::new(), state: super::CueState::Pending, user_edited: false, id: String::new(), version: 0, speaker: None, ocr_review: None }];
        assert_eq!(super::playhead_cue_index(&cues, 1.5), 1);
        assert_eq!(super::playhead_cue_index(&cues, 0.0), 0);
        assert_eq!(super::playhead_cue_index(&cues, 10.0), 1);
        assert_eq!(super::playhead_cue_index(&[], 10.0), 0);
    }

    #[test]
    fn ordered_ranges_start_at_playhead_or_preserve_sequential_order() {
        let ranges = super::ordered_batch_ranges(400, 200);
        assert!(ranges[0].contains(&200));
        assert!(ranges.iter().all(|r| r.len() <= super::TRANSLATE_BATCH_SIZE));
        let mut indexes: Vec<_> = ranges.into_iter().flatten().collect();
        indexes.sort_unstable();
        assert_eq!(indexes, (0..400).collect::<Vec<_>>());
        assert_eq!(super::ordered_batch_ranges(400, 0), vec![0..80, 80..160, 160..240, 240..320, 320..400]);
    }

    #[test]
    fn coverage_pct_unions_intervals() {
        let mut bundle: super::SubtitleBundle = serde_json::from_value(serde_json::json!({"videoId":"test","targetLang":"vi","source":"test","partial":true,"cues":[]})).unwrap();
        assert_eq!(super::coverage_pct(&bundle), 0);
        bundle.cues = serde_json::from_value(serde_json::json!([{"startMs":0,"endMs":100,"original":"a","translated":"","state":"pending"}])).unwrap();
        bundle.coverage = vec![super::CoverageInterval { start_ms: 0, end_ms: 30 }, super::CoverageInterval { start_ms: 20, end_ms: 50 }];
        assert_eq!(super::coverage_pct(&bundle), 50);
        bundle.cues[0].state = super::CueState::Final;
        bundle.partial = false;
        assert_eq!(super::coverage_pct(&bundle), 100);
    }

    #[test]
    fn benchmark_progressive_fixture_600() {
        use super::{CueState, CoverageInterval};
        let started = std::time::Instant::now();
        let mut bundle: super::SubtitleBundle = serde_json::from_value(serde_json::json!({"videoId":"fixture","targetLang":"vi","source":"fixture","partial":true,"cues":[]})).unwrap();
        bundle.cues = (0..600).map(|i| serde_json::from_value(serde_json::json!({"startMs":i*1000,"endMs":(i+1)*1000,"original":format!("cue {i}"),"translated":"","state":"pending"})).unwrap()).collect();
        let first = super::ordered_batch_ranges(600, 200);
        assert!(first[0].contains(&200));
        let generation = super::Generation::default();
        let old = generation.bump(0.0, 0.0);
        let mut previous = 0;
        let mut requests = 0;
        let quota = 3;
        let mut ranges = first.clone();
        let mut done_before_seek = Vec::new();
        while !ranges.is_empty() && super::within_translation_quota(requests, quota) {
            let range = ranges.remove(0);
            requests += 1;
            for cue in &mut bundle.cues[range.clone()] { cue.state = CueState::Final; cue.translated = "fixture".into(); }
            bundle.coverage.push(CoverageInterval { start_ms: range.start as u64 * 1000, end_ms: range.end as u64 * 1000 });
            let pct = super::coverage_pct(&bundle);
            assert!(pct >= previous);
            previous = pct;
            if requests == 1 {
                done_before_seek = range.collect();
                assert!(super::seek_requires_replan(200_000, Some(500_000)));
                generation.bump(200.0, 500.0);
                assert!(!generation.is_current(old));
                let states: Vec<_> = bundle.cues.iter().map(|cue| cue.state).collect();
                ranges = super::plan_batches(&states, 500, super::TRANSLATE_BATCH_SIZE, 40);
                assert!(ranges[0].contains(&500));
            }
        }
        assert!(done_before_seek.iter().all(|&i| bundle.cues[i].state == CueState::Final));
        assert_eq!(requests, quota);
        assert!(!ranges.is_empty());
        assert!(bundle.partial && !bundle.is_complete());
        assert_eq!(bundle.cues.len(), 600);
        let done = bundle.cues.iter().filter(|c| c.state == CueState::Final).count();
        eprintln!("fixture_600: first={:?}, seek=500, requests={requests}, translated={done}, coverage={previous}%, partial={}, elapsed_us={}", first[0], bundle.partial, started.elapsed().as_micros());
    }

    #[test]
    fn quota_and_seek_decisions() {
        let count = |used: &mut usize, max: usize, ranges: usize| {
            let mut sent = 0;
            while sent < ranges && super::within_translation_quota(*used, max) {
                *used += 1;
                sent += 1;
            }
            (sent, sent < ranges)
        };
        let mut unlimited = 0;
        assert_eq!(count(&mut unlimited, 0, 10), (10, false));
        let mut budget = 0;
        assert_eq!(count(&mut budget, 3, 5), (3, true));
        let mut shared = 0;
        assert_eq!(count(&mut shared, 3, 2), (2, false));
        assert_eq!(count(&mut shared, 3, 4), (1, true));
        assert_eq!(shared, 3);
        assert!(!super::seek_requires_replan(0, None));
        assert!(!super::seek_requires_replan(0, Some(60_000)));
        assert!(super::seek_requires_replan(0, Some(60_001)));
        let generation = super::Generation::default();
        let before = generation.bump(0.0, 0.0);
        if super::seek_requires_replan(0, Some(60_001)) { generation.bump(0.0, 60.001); }
        assert!(!generation.is_current(before));
    }

    #[test]
    fn progressive_done_respects_partial_cache() {
        let mut cues: Vec<super::SubtitleCue> = serde_json::from_value(serde_json::json!([
            {"startMs":0,"endMs":1000,"original":"a","translated":"A","state":"final"},
            {"startMs":1000,"endMs":2000,"original":"b","translated":"B","state":"pending"}
        ])).unwrap();
        assert!(!super::progressive_translation_done(true, &cues, &[]));
        cues[1].state = super::CueState::Final;
        assert!(super::progressive_translation_done(false, &cues, &[]));
        cues[1].user_edited = true;
        assert!(super::progressive_translation_done(false, &cues, &[]));
    }

    #[test]
    fn resume_preserves_final_and_user_edits() {
        use super::CueState::*;
        let states = [Final, Final, Final, Failed, Failed, Pending, Pending, Pending, Pending, Pending];
        let raw: Vec<super::SubtitleCue> = states.iter().enumerate().map(|(i, _)| serde_json::from_value(serde_json::json!({"startMs":i*2000,"endMs":i*2000+1000,"original":format!("cue {i}"),"translated":""})).unwrap()).collect();
        let mut checkpoint = raw.clone();
        for (cue, state) in checkpoint.iter_mut().zip(states) { cue.state = state; }
        checkpoint[5].user_edited = true;
        let (done, pending) = super::split_pending_cues_from_checkpoint(&raw, &checkpoint);
        assert_eq!(done.len(), 4);
        assert_eq!(pending.iter().map(|c| c.start_ms).collect::<Vec<_>>(), vec![6000, 8000, 12000, 14000, 16000, 18000]);
        assert_eq!(super::failed_cue_ranges(&checkpoint), vec![3..5]);
    }

    #[test]
    fn batch_plan_prioritizes_playhead_without_duplicates() {
        use super::CueState::*;
        let cues = [Pending, Final, Pending, Pending, Pending, Pending, Pending, Passthrough, Pending];
        let batches = super::plan_batches(&cues, 4, 2, 2);
        assert_eq!(batches, vec![4..6, 2..4, 6..7, 0..1, 8..9]);
        let indexes: Vec<_> = batches.into_iter().flatten().collect();
        assert_eq!(indexes.len(), 7);
        let mut sorted = indexes.clone(); sorted.sort_unstable(); sorted.dedup();
        assert_eq!(sorted.len(), indexes.len());
        assert!(super::plan_batches(&cues, 0, 0, 2).is_empty());
        let generation = super::Generation::default();
        let initial = generation.bump(0.0, 60.0);
        assert!(generation.is_current(initial));
        let next = generation.bump(0.0, 60.1);
        assert!(!generation.is_current(initial));
        assert!(generation.is_current(next));
        assert!(super::within_translation_quota(999, 0));
        assert!(super::within_translation_quota(1, 2));
        assert!(!super::within_translation_quota(2, 2));
        assert_eq!(crate::config::AppConfig::default().translate_max_requests_per_video, 0);
    }

    #[test]
    fn raw_writer_reader_rejects_changed_media() {
        let dir = std::env::temp_dir().join(format!("ytcs-raw-fp-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&dir).unwrap();
        let media = dir.join("media");
        std::fs::write(&media, b"A").unwrap();
        let a = super::compute_media_fingerprint(Some(&media), "v", 1000).unwrap();
        let cue: super::SubtitleCue = serde_json::from_value(serde_json::json!({"startMs":0,"endMs":100,"original":"old","translated":"old"})).unwrap();
        super::save_raw_cache_ext(&dir, "v", "hardsub-ocr", None, None, &[], &[cue], true, 1, 2, Some(&a)).unwrap();
        assert_eq!(super::load_raw_cache_for_media(&dir, "v", &a).unwrap().cues.len(), 1);
        std::fs::write(&media, b"B").unwrap();
        let b = super::compute_media_fingerprint(Some(&media), "v", 1000).unwrap();
        assert!(super::load_raw_cache_for_media(&dir, "v", &b).is_none());
        std::fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn legacy_raw_cache_gets_fingerprint_when_rewritten() {
        let dir = std::env::temp_dir().join(format!("ytcs-legacy-fp-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(dir.join("subtitles")).unwrap();
        std::fs::write(super::raw_cache_path(&dir, "v"), br#"{"source":"hardsub-ocr","cues":[]}"#).unwrap();
        let legacy = super::load_raw_cache_for_media(&dir, "v", "B").unwrap();
        assert!(legacy.media_fingerprint.is_none());
        super::save_raw_cache_ext(&dir, "v", &legacy.source, None, None, &[], &legacy.cues, false, 0, 0, Some("B")).unwrap();
        let updated = super::load_raw_cache_for_media(&dir, "v", "B").unwrap();
        assert_eq!(updated.schema_version, 2);
        assert_eq!(updated.media_fingerprint.as_deref(), Some("B"));
        std::fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn raw_cache_fingerprint_accepts_legacy_and_rejects_mismatch() {
        let mut raw: super::RawCuesCache = serde_json::from_value(serde_json::json!({"source":"hardsub-ocr", "cues":[]})).unwrap();
        assert!(super::raw_cache_matches_media(&raw, "B"));
        raw.media_fingerprint = Some("A".into());
        assert!(!super::raw_cache_matches_media(&raw, "B"));
        assert!(super::raw_cache_matches_media(&raw, "A"));
    }

    #[test]
    fn compute_media_fingerprint_distinguishes_sources() {
        let dir = std::env::temp_dir().join(format!("ytcs-media-fp-{}", uuid::Uuid::new_v4()));
        std::fs::write(&dir, b"one").unwrap();
        let first = super::compute_media_fingerprint(Some(&dir), "v", 1000).unwrap();
        std::fs::write(&dir, b"two").unwrap();
        assert_ne!(first, super::compute_media_fingerprint(Some(&dir), "v", 1000).unwrap());
        assert_ne!(super::compute_media_fingerprint(None, "v", 1000).unwrap(), super::compute_media_fingerprint(None, "v", 2000).unwrap());
        assert_ne!(super::compute_media_fingerprint(None, "v", 1000).unwrap(), super::compute_media_fingerprint(None, "other", 1000).unwrap());
        std::fs::remove_file(dir).unwrap();
    }

    #[test]
    fn changed_fingerprint_preserves_only_matching_user_edits() {
        let dir = std::env::temp_dir().join(format!("ytcs-fingerprint-{}", uuid::Uuid::new_v4()));
        let raw = serde_json::json!({"videoId":"v","targetLang":"vi","source":"youtube-cc","partial":true,"mediaFingerprint":"old","cues":[{"startMs":0,"endMs":500,"original":"hello","translated":"sửa tay","userEdited":true}, {"startMs":500,"endMs":900,"original":"old","translated":"cũ","userEdited":true}]});
        let mut old: super::SubtitleBundle = serde_json::from_value(raw).unwrap();
        super::save_cached_subtitles(&dir, &mut old).unwrap();
        let mut new = old.clone();
        new.media_fingerprint = "new".into();
        for cue in &mut new.cues { cue.user_edited = false; cue.translated = "mới".into(); }
        new.cues[1].original = "different".into();
        super::save_cached_subtitles(&dir, &mut new).unwrap();
        assert_eq!(new.cues[0].translated, "sửa tay");
        assert!(new.cues[0].user_edited);
        assert_eq!(new.cues[1].translated, "mới");
        assert!(!new.cues[1].user_edited);
        std::fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn cache_checkpoint_keeps_user_edits() {
        let dir = std::env::temp_dir().join(format!("ytcs-v2-{}", uuid::Uuid::new_v4()));
        let raw = serde_json::json!({"videoId":"v","targetLang":"vi","source":"youtube-cc","partial":true,"cues":[{"startMs":0,"endMs":500,"original":"hello","translated":"sửa tay","userEdited":true}]});
        let mut old: super::SubtitleBundle = serde_json::from_value(raw).unwrap();
        old.cues[0].state = super::CueState::Final;
        super::save_cached_subtitles(&dir, &mut old).unwrap();
        let mut new = old.clone();
        new.cues[0].user_edited = false;
        new.cues[0].translated = "máy".into();
        super::save_cached_subtitles(&dir, &mut new).unwrap();
        let loaded = super::load_cached_subtitles(&dir, "v", "vi").unwrap();
        assert_eq!(loaded.cues[0].translated, "sửa tay");
        assert!(loaded.cues[0].user_edited);
        assert!(loaded.partial);
        assert_eq!(loaded.rev, 2);
        std::fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn cast_update_advances_cache_revision() {
        let dir = std::env::temp_dir().join(format!("ytcs-cast-{}", uuid::Uuid::new_v4()));
        let raw = serde_json::json!({"videoId":"v","targetLang":"vi","source":"youtube-cc","partial":true,"cues":[{"startMs":0,"endMs":500,"original":"hello","translated":"hello"}]});
        let mut bundle = super::migrate_cache(serde_json::from_value(raw).unwrap());
        super::save_cached_subtitles(&dir, &mut bundle).unwrap();
        let updated = super::update_cached_subtitle_cast(&dir, "v", "vi", Some(std::collections::BTreeMap::from([("A".into(), "B".into())])), None).unwrap();
        assert_eq!(updated.rev, bundle.rev + 1);
        assert_eq!(super::load_cached_subtitles(&dir, "v", "vi").unwrap().rev, updated.rev);
        std::fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn atomic_cache_write_replaces_and_cleans_up_on_failure() {
        let dir = std::env::temp_dir().join(format!("ytcs-cache-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir(&dir).unwrap();
        let path = dir.join("cache.json");
        std::fs::write(&path, b"old").unwrap();
        super::atomic_cache_write(&path, b"new").unwrap();
        assert_eq!(std::fs::read(&path).unwrap(), b"new");
        let target_dir = dir.join("target");
        std::fs::create_dir(&target_dir).unwrap();
        assert!(super::atomic_cache_write(&target_dir, b"bad").is_err());
        assert_eq!(std::fs::read_dir(&dir).unwrap().count(), 2);
        assert_eq!(std::fs::read(&path).unwrap(), b"new");
        std::fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn manual_subtitle_languages_and_track_priority() {
        use super::{select_vtt, subtitle_languages};
        let info = serde_json::json!({"language":"fr-FR", "subtitles":{"vi-VN":[{}], "fr":[{}], "de":[{}], "bad,all":[{}], "es":[]}});
        let langs = subtitle_languages(&info, "Vietnamese");
        assert!(langs.contains("vi-VN"));
        assert!(langs.contains("fr"));
        assert!(langs.contains("de"));
        assert!(!langs.contains("bad,all"));
        assert!(!langs.split(',').any(|lang| lang == "es"));
        let dir = std::env::temp_dir().join(format!("ytcl-track-test-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        for lang in ["en", "fr-FR", "vi-VN"] { std::fs::write(dir.join(format!("sub.{lang}.vtt")), "").unwrap(); }
        let names = |target, source| select_vtt(&dir, target, source).iter().map(|p| p.file_name().unwrap().to_string_lossy().to_string()).collect::<Vec<_>>();
        assert_eq!(names("Vietnamese", "French"), ["sub.vi-VN.vtt", "sub.fr-FR.vtt", "sub.en.vtt"]);
        assert_eq!(names("Japanese", "French"), ["sub.fr-FR.vtt", "sub.en.vtt", "sub.vi-VN.vtt"]);
        std::fs::remove_dir_all(dir).unwrap();
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn manual_target_pipeline_works_without_ai_key_and_discards_stale_vtt() {
        use std::os::unix::fs::PermissionsExt;
        let root = std::env::temp_dir().join(format!("ytcl-manual-pipeline-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&root);
        let bin = root.join("bin");
        let temp = root.join("temp");
        let stale = temp.join("sub_testvideo01");
        std::fs::create_dir_all(&bin).unwrap();
        std::fs::create_dir_all(&stale).unwrap();
        std::fs::write(stale.join("sub.vi.vtt"), "WEBVTT\n\n00:00:01.000 --> 00:00:02.000\nstale\n").unwrap();
        let script = bin.join("yt-dlp");
        std::fs::write(&script, r##"#!/bin/sh
case " $* " in
  *" --dump-single-json "*) printf '%s\n' '{"language":"en","subtitles":{"vi-VN":[{}]}}';;
  *" --write-subs "*)
    while [ "$#" -gt 0 ]; do
      if [ "$1" = "-o" ]; then shift; output="$1"; break; fi
      shift
    done
    printf 'WEBVTT\n\n00:00:01.000 --> 00:00:02.000\nXin chào\n' > "${output}.vi-VN.vtt";;
  *) exit 1;;
esac
"##).unwrap();
        std::fs::set_permissions(&script, std::fs::Permissions::from_mode(0o755)).unwrap();
        let mut cfg = crate::config::AppConfig::default();
        cfg.temp_dir = temp.to_string_lossy().into_owned();
        cfg.target_lang = "Vietnamese".into();
        cfg.ai_profiles.clear();
        let bundle = super::translate_video_subtitles(&root, &bin, &cfg, "https://www.youtube.com/watch?v=testvideo01", "testvideo01", "test title", |_| {}).await.unwrap();
        assert_eq!(bundle.source, "youtube-cc-target");
        assert_eq!(bundle.cues[0].translated, "Xin chào");
        let srt = root.join("output.srt");
        super::write_srt_file(&bundle, &srt).unwrap();
        assert!(std::fs::read_to_string(srt).unwrap().contains("Xin chào"));
        std::fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn manual_target_captions_bypass_translation() {
        use super::{caption_source, parse_vtt_or_srt};
        let mut cues = parse_vtt_or_srt("WEBVTT\n\n00:00:01.000 --> 00:00:02.000\nXin chào\n");
        assert_eq!(cues.len(), 1);
        let mut auto = cues.clone();
        assert_eq!(caption_source(&mut auto, false, "vi-VN", "Vietnamese"), "youtube-cc");
        assert!(auto[0].translated.is_empty());
        assert_eq!(caption_source(&mut cues, true, "vi-VN", "Vietnamese"), "youtube-cc-target");
        assert_eq!(cues[0].translated, cues[0].original);

        let mut fr_cues = parse_vtt_or_srt("WEBVTT\n\n00:00:01.000 --> 00:00:02.000\nBonjour\n");
        assert_eq!(caption_source(&mut fr_cues, true, "fr-FR", "French"), "youtube-cc-target");
        assert_eq!(fr_cues[0].translated, "Bonjour");
    }

    #[test]
    fn subtitle_languages_covers_non_vietnamese_targets() {
        use super::subtitle_languages;
        let info = serde_json::json!({"language": "ja", "subtitles": {"fr-FR": [{}]}});
        let fr = subtitle_languages(&info, "French");
        assert!(fr.contains("fr,fr.*"), "missing French pattern: {fr}");
        let es = subtitle_languages(&serde_json::json!({}), "Spanish");
        assert!(es.contains("es,es.*"), "missing Spanish pattern: {es}");
    }

    #[test]
    fn auto_cc_priority_matches_ocr_and_whisper_toggles() {
        use super::{should_try_auto_cc_after_ocr_miss, should_try_auto_cc_before_ocr};
        // 1. prefer_ocr=true, ocr_ready=true, prefer_whisper=false -> try Auto CC AFTER OCR miss
        assert!(!should_try_auto_cc_before_ocr(true, "auto", true, false, true));
        assert!(should_try_auto_cc_after_ocr_miss(true, false, true));
        // 2. prefer_ocr=true, ocr_ready=true, prefer_whisper=true -> Whisper before Auto CC
        assert!(!should_try_auto_cc_before_ocr(true, "auto", true, true, true));
        assert!(!should_try_auto_cc_after_ocr_miss(true, true, true));
        // 3. prefer_ocr=false, prefer_whisper=false -> Auto CC BEFORE OCR
        assert!(should_try_auto_cc_before_ocr(false, "auto", true, false, true));
        assert!(!should_try_auto_cc_after_ocr_miss(false, false, true));
        // 4. prefer_ocr=false, prefer_whisper=true -> Whisper before Auto CC
        assert!(!should_try_auto_cc_before_ocr(false, "auto", true, true, true));
        assert!(!should_try_auto_cc_after_ocr_miss(false, true, true));
    }

    #[test]
    fn language_probe_parsing() {
        use super::parse_language_detection;
        let result = parse_language_detection(
            r#"{"result":{"language":"vi"},"transcription":[{"text":"Xin chào"}]}"#,
            "whisper: auto-detected language: vi (p = 0.95)",
        )
        .unwrap();
        assert_eq!(result.language, "vi");
        assert_eq!(result.confidence, Some(0.95));
        assert!(result.has_speech);
        let result =
            parse_language_detection("not json", "auto-detected language: en (p = 0.82)").unwrap();
        assert_eq!(result.language, "en");
        assert_eq!(result.confidence, Some(0.82));
        assert!(!result.has_speech);
        assert!(parse_language_detection("{}", "no language").is_none());
        let result = parse_language_detection(
            r#"{"language":"vi","text":"hello"}"#,
            "auto-detected language: en (p = 0.99)",
        )
        .unwrap();
        assert_eq!(result.confidence, None);
    }

    #[test]
    fn language_probe_sampling() {
        use super::language_sample;
        assert_eq!(language_sample(120.0, false, false), Some((18.0, 30.0)));
        assert_eq!(language_sample(120.0, true, false), Some((60.0, 30.0)));
        assert_eq!(language_sample(120.0, false, true), Some((36.0, 30.0)));
        assert_eq!(language_sample(10.0, false, false), Some((1.0, 8.0)));
        assert_eq!(language_sample(0.0, false, false), None);
        assert_eq!(language_sample(f64::NAN, false, false), None);
    }
    use super::*;

    fn set_queue_decision(
        data_dir: &Path,
        file_name: &str,
        item: QueueDecision,
    ) -> Result<String, String> {
        let raw = fs::read(data_dir.join("subtitles").join(file_name))
            .map_err(|error| error.to_string())?;
        super::set_queue_decision(data_dir, file_name, item, &cache_token(&raw))
    }

    fn set_cached_ocr_decision(
        data_dir: &Path,
        file_name: &str,
        cue_index: usize,
        start: u64,
        original: &str,
        decision: Option<OcrDecision>,
    ) -> Result<String, String> {
        let raw = fs::read(data_dir.join("subtitles").join(file_name))
            .map_err(|error| error.to_string())?;
        super::set_cached_ocr_decision(
            data_dir,
            file_name,
            cue_index,
            start,
            original,
            &cache_token(&raw),
            decision,
        )
    }

    #[test]
    fn queue_scope_only_accepts_trim_and_uncertain() {
        let bundle: SubtitleBundle = serde_json::from_value(json!({
            "videoId": "fixture",
            "targetLang": "vi",
            "source": "hardsub-ocr",
            "cues": [
                {"startMs": 0, "endMs": 1, "original": "keep", "translated": "", "ocrReview": {"suggestion": {"kind": "keep", "keep": null, "locked": false, "stableFrames": 0, "reason": ""}}},
                {"startMs": 1, "endMs": 2, "original": "trim", "translated": "", "ocrReview": {"suggestion": {"kind": "trim", "keep": "trim", "locked": false, "stableFrames": 2, "reason": ""}}},
                {"startMs": 2, "endMs": 3, "original": "uncertain", "translated": "", "ocrReview": {"suggestion": {"kind": "uncertain", "keep": null, "locked": false, "stableFrames": 0, "reason": ""}}},
                {"startMs": 3, "endMs": 4, "original": "background", "translated": "", "ocrReview": {"suggestion": {"kind": "background", "keep": null, "locked": false, "stableFrames": 0, "reason": ""}}}
            ]
        })).unwrap();
        let item = |index: usize, original: &str| QueueDecision {
            source: "ocr".into(),
            index,
            start_ms: index as u64,
            end_ms: index as u64 + 1,
            original: original.into(),
            decision: "deferred".into(),
        };
        assert!(!queue_item_matches(&bundle, &item(0, "keep")));
        assert!(queue_item_matches(&bundle, &item(1, "trim")));
        assert!(queue_item_matches(&bundle, &item(2, "uncertain")));
        assert!(!queue_item_matches(&bundle, &item(3, "background")));
    }

    #[test]
    fn queue_snapshot_stale_writer_and_rollback() {
        let root = std::env::var_os("HIVEDECK_ARTIFACTS_DIR")
            .map(PathBuf::from)
            .unwrap_or_else(std::env::temp_dir)
            .join(format!("queue-snapshot-{}", uuid::Uuid::new_v4()));
        fs::create_dir_all(root.join("subtitles")).unwrap();
        let path = cache_path(&root, "fixture", "vi");
        let file_name = path.file_name().unwrap().to_str().unwrap();
        let cue = |text: &str| json!({"startMs":1,"endMs":2,"original":text,"translated":"","unknown":true,"ocrReview":{"suggestion":{"kind":"sign","keep":null,"locked":false,"stableFrames":0,"reason":""}}});
        fs::write(&path, serde_json::to_vec(&json!({"videoId":"fixture","targetLang":"vi","source":"hardsub-ocr","unknown":7,"cues":[cue("one"),cue("two")]})).unwrap()).unwrap();
        let snap = get_queue_snapshot(&root, file_name).unwrap();
        let token = snap["token"].as_str().unwrap();
        let identity = snap["bundle"]["cues"][0]["queueIdentity"].clone();
        let item = QueueDecision {
            source: "proposal".into(),
            index: 0,
            start_ms: 1,
            end_ms: 2,
            original: "one".into(),
            decision: "deferred".into(),
        };
        let new_token = super::set_queue_decision(&root, file_name, item.clone(), token).unwrap();
        update_cached_subtitle_cast(
            &root,
            "fixture",
            "vi",
            Some(BTreeMap::from([("name".into(), "value".into())])),
            None,
        )
        .unwrap();
        let document: Value = serde_json::from_slice(&fs::read(&path).unwrap()).unwrap();
        assert_eq!(document["cues"][0]["queueIdentity"], identity);
        assert_eq!(document["cues"][0]["unknown"], true);
        assert_eq!(document["unknown"], 7);
        assert_eq!(
            get_queue_snapshot(&root, file_name).unwrap()["decisions"]
                .as_array()
                .unwrap()
                .len(),
            1
        );
        assert!(super::set_queue_decision(&root, file_name, item.clone(), &new_token).is_err());
        let snap = get_queue_snapshot(&root, file_name).unwrap();
        let stale = snap["token"].as_str().unwrap();
        let mut reordered = document.clone();
        reordered["cues"].as_array_mut().unwrap().swap(0, 1);
        fs::write(&path, serde_json::to_vec(&reordered).unwrap()).unwrap();
        assert!(super::set_queue_decision(&root, file_name, item.clone(), stale).is_err());
        assert!(super::set_cached_ocr_decision(
            &root,
            file_name,
            0,
            1,
            "one",
            stale,
            Some(OcrDecision::Kept)
        )
        .is_err());
        reordered["cues"][0] = cue("one");
        reordered["cues"][1] = cue("two");
        fs::write(&path, serde_json::to_vec(&reordered).unwrap()).unwrap();
        assert!(super::set_queue_decision(&root, file_name, item.clone(), stale).is_err());
        let before = fs::read(&path).unwrap();
        let sidecar = fs::read(queue_decisions_path(&root, file_name)).unwrap();
        let injected = std::cell::Cell::new(false);
        let result =
            set_queue_decision_with(&root, file_name, item, &cache_token(&before), |_, _| {
                injected.set(true);
                Err(std::io::Error::other("injected rename failure"))
            });
        assert!(result.is_err());
        assert!(injected.get());
        assert_eq!(fs::read(&path).unwrap(), before);
        assert_eq!(
            fs::read(queue_decisions_path(&root, file_name)).unwrap(),
            sidecar
        );
        let old = get_queue_snapshot(&root, file_name).unwrap();
        let mut rerun = old["bundle"].clone();
        for cue in rerun["cues"].as_array_mut().unwrap() {
            cue.as_object_mut().unwrap().remove("queueIdentity");
        }
        fs::write(&path, serde_json::to_vec(&rerun).unwrap()).unwrap();
        let old_item = QueueDecision {
            source: "proposal".into(),
            index: 0,
            start_ms: 1,
            end_ms: 2,
            original: "one".into(),
            decision: "deferred".into(),
        };
        assert!(super::set_queue_decision(
            &root,
            file_name,
            old_item,
            old["token"].as_str().unwrap()
        )
        .is_err());
        assert!(get_queue_snapshot(&root, file_name).unwrap()["decisions"]
            .as_array()
            .unwrap()
            .is_empty());
        fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn queue_decisions_preserve_cache_and_export() {
        let root = std::env::var_os("HIVEDECK_ARTIFACTS_DIR")
            .map(PathBuf::from)
            .unwrap_or_else(std::env::temp_dir)
            .join(format!("queue-test-{}", uuid::Uuid::new_v4()));
        fs::create_dir_all(root.join("subtitles")).unwrap();
        let path = root.join("subtitles/fixture.json");
        let source = json!({"videoId":"fixture","targetLang":"vi","source":"hardsub-ocr","signs":[{"startMs":1,"endMs":2,"original":"same","translated":"","xPct":0.0,"yPct":0.0,"wPct":1.0,"hPct":1.0,"fgHex":"#fff","bgHex":"#000","solidPlate":false,"fontStyle":""}],"cues":[{"startMs":1,"endMs":2,"original":"same","translated":"","ocrReview":{"suggestion":{"kind":"sign","keep":null,"locked":false,"stableFrames":0,"reason":""}}}]}).to_string();
        fs::write(&path, &source).unwrap();
        let bundle = get_cached_ocr_review(&root, "fixture.json").unwrap();
        let before = root.join("before.srt");
        let after = root.join("after.srt");
        write_srt_file_with_mode(&bundle, &before, "signs").unwrap();
        assert!(get_queue_decisions(&root, "fixture.json")
            .unwrap()
            .is_empty());
        let mut item = QueueDecision {
            source: "sign".into(),
            index: 0,
            start_ms: 1,
            end_ms: 2,
            original: "same".into(),
            decision: "kept".into(),
        };
        set_queue_decision(&root, "fixture.json", item.clone()).unwrap();
        item.source = "proposal".into();
        item.decision = "deferred".into();
        set_queue_decision(&root, "fixture.json", item.clone()).unwrap();
        assert_eq!(get_queue_decisions(&root, "fixture.json").unwrap().len(), 2);
        item.original = "changed".into();
        assert!(set_queue_decision(&root, "fixture.json", item).is_err());
        let saved = fs::read(&path).unwrap();
        let mut altered: Value = serde_json::from_slice(&saved).unwrap();
        altered["signs"][0]["original"] = json!("changed");
        fs::write(&path, serde_json::to_vec(&altered).unwrap()).unwrap();
        assert!(set_queue_decision(
            &root,
            "fixture.json",
            QueueDecision {
                source: "sign".into(),
                index: 0,
                start_ms: 1,
                end_ms: 2,
                original: "changed".into(),
                decision: "accepted".into()
            }
        )
        .is_err());
        fs::write(&path, &saved).unwrap();
        assert!(get_queue_decisions(&root, "fixture.json")
            .unwrap()
            .iter()
            .any(|entry| entry.source == "sign" && entry.decision == "kept"));
        let mut restored: Value = serde_json::from_slice(&saved).unwrap();
        restored["signs"][0]
            .as_object_mut()
            .unwrap()
            .remove("queueIdentity");
        restored["cues"][0]
            .as_object_mut()
            .unwrap()
            .remove("queueIdentity");
        assert_eq!(restored, serde_json::from_str::<Value>(&source).unwrap());
        write_srt_file_with_mode(
            &get_cached_ocr_review(&root, "fixture.json").unwrap(),
            &after,
            "signs",
        )
        .unwrap();
        assert_eq!(fs::read(before).unwrap(), fs::read(after).unwrap());
        fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn queue_identity_reorder_reuse_duplicate_legacy_reload_failure() {
        let root = std::env::var_os("HIVEDECK_ARTIFACTS_DIR")
            .map(PathBuf::from)
            .unwrap_or_else(std::env::temp_dir)
            .join(format!("queue-test-{}", uuid::Uuid::new_v4()));
        fs::create_dir_all(root.join("subtitles")).unwrap();
        let path = root.join("subtitles/fixture.json");
        let cue = |text: &str| json!({"startMs":1,"endMs":2,"original":text,"translated":"","unknown":{"keep":true},"ocrReview":{"suggestion":{"kind":"sign","keep":null,"locked":false,"stableFrames":0,"reason":""}}});
        let mut document = json!({"videoId":"fixture","targetLang":"vi","source":"hardsub-ocr","unknown":42,"cues":[cue("one"),cue("two")]});
        fs::write(&path, serde_json::to_vec(&document).unwrap()).unwrap();
        let item = QueueDecision {
            source: "proposal".into(),
            index: 0,
            start_ms: 1,
            end_ms: 2,
            original: "one".into(),
            decision: "deferred".into(),
        };
        let sidecar = queue_decisions_path(&root, "fixture.json");
        fs::create_dir_all(sidecar.parent().unwrap()).unwrap();
        fs::write(&sidecar, serde_json::to_vec(&vec![item.clone()]).unwrap()).unwrap();
        assert!(get_queue_decisions(&root, "fixture.json")
            .unwrap()
            .is_empty());
        let snapshot = get_queue_snapshot(&root, "fixture.json").unwrap();
        assert_eq!(snapshot["unresolved"], 1);
        assert!(snapshot["decisions"].as_array().unwrap().is_empty());
        set_queue_decision(&root, "fixture.json", item.clone()).unwrap();
        assert_eq!(
            read_queue_decisions(&root, "fixture.json").unwrap().len(),
            2
        );
        document = serde_json::from_slice(&fs::read(&path).unwrap()).unwrap();
        document["source"] = json!("hardsub-ocr+whisper");
        fs::write(&path, serde_json::to_vec(&document).unwrap()).unwrap();
        assert!(get_queue_decisions(&root, "fixture.json")
            .unwrap()
            .is_empty());
        document["source"] = json!("hardsub-ocr");
        document["cues"].as_array_mut().unwrap().swap(0, 1);
        fs::write(&path, serde_json::to_vec(&document).unwrap()).unwrap();
        assert_eq!(
            get_queue_decisions(&root, "fixture.json").unwrap()[0].index,
            1
        );
        document["cues"][1]["original"] = json!("changed");
        fs::write(&path, serde_json::to_vec(&document).unwrap()).unwrap();
        assert!(get_queue_decisions(&root, "fixture.json")
            .unwrap()
            .is_empty());
        document["cues"][1]["original"] = json!("one");
        document["cues"].as_array_mut().unwrap().push(cue("one"));
        fs::write(&path, serde_json::to_vec(&document).unwrap()).unwrap();
        assert_eq!(get_queue_decisions(&root, "fixture.json").unwrap().len(), 1);
        let mut moved = item.clone();
        moved.index = 1;
        set_queue_decision(&root, "fixture.json", moved).unwrap();
        document["cues"].as_array_mut().unwrap().pop();
        document["cues"][1] = cue("new");
        fs::write(&path, serde_json::to_vec(&document).unwrap()).unwrap();
        assert!(get_queue_decisions(&root, "fixture.json")
            .unwrap()
            .is_empty());
        let records = fs::read(&sidecar).unwrap();
        let failure_root = root.join("failure");
        fs::create_dir_all(failure_root.join("subtitles")).unwrap();
        fs::write(failure_root.join("subtitles/fixture.json"), serde_json::to_vec(&json!({"videoId":"fixture","targetLang":"vi","source":"hardsub-ocr","cues":[cue("one")]})).unwrap()).unwrap();
        fs::write(failure_root.join("ocr-review"), b"not a directory").unwrap();
        assert!(set_queue_decision(&failure_root, "fixture.json", item).is_err());
        assert_eq!(fs::read(&sidecar).unwrap(), records);
        assert_eq!(document["unknown"], 42);
        assert_eq!(document["cues"][1]["unknown"]["keep"], true);
        fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn queue_duplicate_identity_and_legacy_are_isolated() {
        let root = std::env::var_os("HIVEDECK_ARTIFACTS_DIR")
            .map(PathBuf::from)
            .unwrap_or_else(std::env::temp_dir)
            .join(format!("queue-duplicates-{}", uuid::Uuid::new_v4()));
        fs::create_dir_all(root.join("subtitles")).unwrap();
        let path = root.join("subtitles/fixture.json");
        let cue = |text: &str| json!({"startMs":1,"endMs":2,"original":text,"translated":"","ocrReview":{"suggestion":{"kind":"sign","keep":null,"locked":false,"stableFrames":0,"reason":""}}});
        fs::write(&path, serde_json::to_vec(&json!({"videoId":"fixture","targetLang":"vi","source":"hardsub-ocr","cues":[cue("same"),cue("same"),cue("other")]})).unwrap()).unwrap();
        let legacy = json!({"source":"proposal","index":0,"startMs":1,"endMs":2,"original":"same","decision":"kept","extra":"preserved"});
        let sidecar = queue_decisions_path(&root, "fixture.json");
        fs::create_dir_all(sidecar.parent().unwrap()).unwrap();
        fs::write(&sidecar, serde_json::to_vec(&json!([legacy])).unwrap()).unwrap();
        let snapshot = get_queue_snapshot(&root, "fixture.json").unwrap();
        assert_eq!(snapshot["unresolved"], 1);
        assert!(snapshot["decisions"].as_array().unwrap().is_empty());
        assert_ne!(
            snapshot["bundle"]["cues"][0]["queueIdentity"],
            snapshot["bundle"]["cues"][1]["queueIdentity"]
        );
        let mut item = QueueDecision {
            source: "proposal".into(),
            index: 0,
            start_ms: 1,
            end_ms: 2,
            original: "same".into(),
            decision: "accepted".into(),
        };
        let token = snapshot["token"].as_str().unwrap();
        let token = super::set_queue_decision(&root, "fixture.json", item.clone(), token).unwrap();
        item.index = 1;
        item.decision = "kept".into();
        let token = super::set_queue_decision(&root, "fixture.json", item.clone(), &token).unwrap();
        item.index = 2;
        item.original = "other".into();
        item.decision = "deferred".into();
        super::set_queue_decision(&root, "fixture.json", item.clone(), &token).unwrap();
        let reload = get_queue_snapshot(&root, "fixture.json").unwrap();
        assert_eq!(reload["unresolved"], 1);
        assert_eq!(
            reload["decisions"]
                .as_array()
                .unwrap()
                .iter()
                .map(|entry| entry["decision"].as_str().unwrap())
                .collect::<Vec<_>>(),
            vec!["accepted", "kept", "deferred"]
        );
        assert_eq!(
            serde_json::from_slice::<Value>(&fs::read(&sidecar).unwrap()).unwrap()[0],
            legacy
        );
        let mut document = reload["bundle"].clone();
        document["cues"][1]["queueIdentity"] = document["cues"][0]["queueIdentity"].clone();
        fs::write(&path, serde_json::to_vec(&document).unwrap()).unwrap();
        assert!(super::set_queue_decision(
            &root,
            "fixture.json",
            item.clone(),
            reload["token"].as_str().unwrap()
        )
        .is_err());
        let duplicate = get_queue_snapshot(&root, "fixture.json").unwrap();
        assert_eq!(duplicate["decisions"].as_array().unwrap().len(), 1);
        item.index = 0;
        item.original = "same".into();
        assert!(super::set_queue_decision(
            &root,
            "fixture.json",
            item,
            duplicate["token"].as_str().unwrap()
        )
        .is_err());
        fs::remove_dir_all(root).unwrap();
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn translate_without_raw_cache_survives_all_cache_write_failures() {
        use std::io::{Read, Write};
        use std::os::unix::fs::PermissionsExt;

        let root = std::env::var_os("HIVEDECK_ARTIFACTS_DIR")
            .map(PathBuf::from).unwrap_or_else(std::env::temp_dir)
            .join(format!("raw-cache-failure-{}", uuid::Uuid::new_v4()));
        let bin = root.join("bin");
        let subtitles = root.join("subtitles");
        fs::create_dir_all(&bin).unwrap();
        fs::create_dir_all(&subtitles).unwrap();
        let script = bin.join("yt-dlp");
        fs::write(&script, r##"#!/bin/sh
case " $* " in
  *" --dump-single-json "*) printf '%s\n' '{"language":"en","subtitles":{"en":[{}]}}';;
  *" --write-subs "*)
    while [ "$#" -gt 0 ]; do
      if [ "$1" = "-o" ]; then shift; output="$1"; break; fi
      shift
    done
    printf 'WEBVTT\n\n00:00:01.000 --> 00:00:02.000\nHello world\n' > "${output}.en.vtt";;
  *) exit 1;;
esac
"##).unwrap();
        fs::set_permissions(&script, fs::Permissions::from_mode(0o755)).unwrap();
        // Directories at both destination paths force writes to fail even when tests run as root.
        fs::create_dir_all(raw_cache_path(&root, "fixture")).unwrap();
        fs::create_dir_all(cache_path(&root, "fixture", "Vietnamese")).unwrap();
        let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let address = listener.local_addr().unwrap();
        let server = std::thread::spawn(move || {
            let (mut stream, _) = listener.accept().unwrap();
            let mut request = [0; 8192];
            let _ = stream.read(&mut request).unwrap();
            let body = json!({"choices":[{"message":{"content":"[{\"i\":0,\"t\":\"Xin chào thế giới\"}]"}}]}).to_string();
            write!(stream, "HTTP/1.1 200 OK\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}", body.len(), body).unwrap();
        });
        let mut config = AppConfig::default();
        config.temp_dir = root.join("temp").to_string_lossy().into_owned();
        config.target_lang = "Vietnamese".into();
        config.ai_provider = "ollama".into();
        config.ai_profiles.clear();
        config.ai_base_url = format!("http://{address}");
        assert!(load_raw_cache(&root, "fixture").is_none());
        let bundle = translate_video_subtitles(&root, &bin, &config, "https://www.youtube.com/watch?v=video123456", "fixture", "title", |_| {})
            .await.expect("cache failures must not fail translation");
        server.join().unwrap();
        assert_eq!(bundle.source, "youtube-cc");
        assert_eq!(bundle.cues[0].original, "Hello world");
        assert_eq!(bundle.cues[0].translated, "Xin chào thế giới");
        fs::remove_dir_all(root).unwrap();
    }

    #[tokio::test]
    async fn cache_write_failure_preserves_subtitles_and_raw() {
        let dir = std::env::var_os("HIVEDECK_ARTIFACTS_DIR")
            .map(PathBuf::from).unwrap_or_else(std::env::temp_dir)
            .join(format!("cache-failure-{}", uuid::Uuid::new_v4()));
        let mut config = AppConfig::default();
        config.target_lang = "Japanese".into();
        let mut cue = mk_cue(0, 1000, "original");
        cue.translated = "translated".into();
        save_raw_cache(&dir, "fixture", "fixture", &[cue], false, 0, 0).unwrap();
        let raw_path = raw_cache_path(&dir, "fixture");
        let raw = fs::read(&raw_path).unwrap();
        fs::create_dir_all(cache_path(&dir, "fixture", "Japanese")).unwrap();
        let bundle = translate_video_subtitles(&dir, &dir, &config, "url", "fixture", "title", |_| {})
            .await
            .expect("cache write failure must not fail the job or drop the translation");
        assert_eq!(bundle.video_id, "fixture");
        assert_eq!(bundle.cues[0].translated, "translated");
        assert_eq!(fs::read(&raw_path).unwrap(), raw);

        let old_path = dir.join("subtitles").join("old.json");
        let old = br#"{"videoId":"blocked","title":"title","targetLang":"vi","source":"fixture","cues":[{"startMs":0,"endMs":1000,"original":"original","translated":"edited"}]}"#;
        fs::write(&old_path, old).unwrap();
        fs::create_dir_all(raw_cache_path(&dir, "blocked")).unwrap();
        assert!(prepare_retranslate_from_cache(&dir, "old.json").is_err());
        assert_eq!(fs::read(&old_path).unwrap(), old);
        assert_eq!(fs::read(&raw_path).unwrap(), raw);
        fs::remove_dir_all(dir).unwrap();
    }

    #[tokio::test]
    async fn translation_keeps_snapshot_when_settings_change_mid_job() {
        let dir = std::env::temp_dir().join(format!("ytcs-snapshot-{}", uuid::Uuid::new_v4()));
        let mut config = AppConfig::default();
        config.target_lang = "Japanese".into();
        let mut cue = mk_cue(0, 1000, "original");
        cue.translated = "translated".into();
        save_raw_cache(&dir, "fixture", "fixture", &[cue], false, 0, 0).unwrap();
        let result =
            translate_video_subtitles(&dir, &dir, &config, "url", "fixture", "title", |_| {
                let mut updated = config.clone();
                updated.target_lang = "English".into();
                fs::write(
                    dir.join("config.json"),
                    serde_json::to_vec(&updated).unwrap(),
                )
                .unwrap();
            })
            .await
            .unwrap();
        assert_eq!(load_config(&dir).target_lang, "English");
        assert_eq!(result.target_lang, "Japanese");
        assert!(load_cached_subtitles(&dir, "fixture", "Japanese").is_some());
        assert!(load_cached_subtitles(&dir, "fixture", "English").is_none());
        fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn ocr_review_cache_is_backward_compatible_and_preserves_text() {
        let legacy =
            r#"{"startMs":0,"endMs":1000,"original":"噪声完整字幕内容","translated":"Bản dịch"}"#;
        let mut cue: SubtitleCue = serde_json::from_str(legacy).unwrap();
        assert!(cue.ocr_review.is_none());
        assert!(serde_json::to_value(&cue)
            .unwrap()
            .get("ocrReview")
            .is_none());
        let original = cue.original.clone();
        let translated = cue.translated.clone();
        cue.ocr_review = Some(OcrReview {
            suggestion: crate::ocr::suggestion::Suggestion {
                kind: crate::ocr::suggestion::SuggestionKind::Trim,
                keep: Some("完整字幕内容".to_string()),
                locked: false,
                stable_frames: 2,
                reason: "Exact substring".to_string(),
                evidence: None,
            },
            decision: None,
        });
        cue.set_ocr_decision(Some(OcrDecision::Accepted)).unwrap();
        let roundtrip: SubtitleCue =
            serde_json::from_str(&serde_json::to_string(&cue).unwrap()).unwrap();
        assert_eq!(roundtrip.original, original);
        assert_eq!(roundtrip.translated, translated);
        assert_eq!(roundtrip.ocr_review, cue.ocr_review);
        cue.ocr_review.as_mut().unwrap().suggestion.locked = true;
        assert!(cue.set_ocr_decision(Some(OcrDecision::Accepted)).is_err());
        cue.set_ocr_decision(Some(OcrDecision::Kept)).unwrap();
        assert_eq!(cue.original, original);
        assert_eq!(cue.translated, translated);
    }

    #[test]
    fn ocr_review_persists_decision_and_rejects_stale_cues() {
        let root = std::env::var_os("HIVEDECK_ARTIFACTS_DIR")
            .map(PathBuf::from)
            .unwrap_or_else(std::env::temp_dir)
            .join(format!("ocr-review-test-{}", uuid::Uuid::new_v4()));
        let dir = root.join("subtitles");
        fs::create_dir_all(&dir).unwrap();
        let path = dir.join("fixture.json");
        let json = json!({"videoId":"test","targetLang":"vi","source":"hardsub-ocr","futureField":{"keep":true},"cues":[{
            "startMs":0,"endMs":1000,"original":"噪声完整字幕内容","translated":"Bản dịch",
            "ocrReview":{"suggestion":{"kind":"trim","keep":"完整字幕内容","locked":false,"stableFrames":2,"reason":"lặp"}}
        }]});
        fs::write(&path, serde_json::to_vec(&json).unwrap()).unwrap();
        assert!(set_cached_ocr_decision(
            &root,
            "fixture.json",
            0,
            1,
            "噪声完整字幕内容",
            Some(OcrDecision::Accepted)
        )
        .is_err());
        set_cached_ocr_decision(
            &root,
            "fixture.json",
            0,
            0,
            "噪声完整字幕内容",
            Some(OcrDecision::Accepted),
        )
        .unwrap();
        let preserved: Value = serde_json::from_slice(&fs::read(&path).unwrap()).unwrap();
        assert_eq!(preserved["futureField"]["keep"], true);
        let bundle: SubtitleBundle = serde_json::from_slice(&fs::read(&path).unwrap()).unwrap();
        assert_eq!(bundle.cues[0].original, "噪声完整字幕内容");
        assert_eq!(bundle.cues[0].translated, "Bản dịch");
        assert_eq!(
            bundle.cues[0].ocr_review.as_ref().unwrap().decision,
            Some(OcrDecision::Accepted)
        );
        let reviewed = root.join("reviewed.srt");
        let original = root.join("original.srt");
        write_srt_file_with_mode(&bundle, &reviewed, "reviewed").unwrap();
        write_srt_file_with_mode(&bundle, &original, "original").unwrap();
        assert!(fs::read_to_string(&reviewed)
            .unwrap()
            .contains("完整字幕内容"));
        assert!(!fs::read_to_string(&reviewed).unwrap().contains("噪声"));
        assert!(fs::read_to_string(&original)
            .unwrap()
            .contains("噪声完整字幕内容"));
        set_cached_ocr_decision(&root, "fixture.json", 0, 0, "噪声完整字幕内容", None).unwrap();
        let undone = get_cached_ocr_review(&root, "fixture.json").unwrap();
        assert_eq!(undone.cues[0].ocr_review.as_ref().unwrap().decision, None);
        write_srt_file_with_mode(&undone, &reviewed, "reviewed").unwrap();
        assert!(fs::read_to_string(&reviewed)
            .unwrap()
            .contains("噪声完整字幕内容"));
        fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn ocr_review_apply_text_updates_original_and_rejects_stale_writes() {
        let root = std::env::temp_dir().join(format!("ocr-apply-test-{}", uuid::Uuid::new_v4()));
        let dir = root.join("subtitles");
        fs::create_dir_all(&dir).unwrap();
        let path = dir.join("fixture.json");
        let raw = json!({"videoId":"test","targetLang":"vi","source":"hardsub-ocr","cues":[{
            "startMs":0,"endMs":1000,"original":"噪声完整字幕内容","translated":"cũ",
            "ocrReview":{"suggestion":{"kind":"trim","keep":"完整字幕内容","locked":false,"stableFrames":2,"reason":"lặp"}}
        }]})
        .to_string();
        fs::write(&path, &raw).unwrap();
        let token = cache_token(raw.as_bytes());
        assert!(write_applied_cue(
            &root,
            "fixture.json",
            0,
            0,
            "噪声完整字幕内容",
            "stale",
            "完整字幕内容",
            "Nội dung đầy đủ"
        )
        .is_err());
        write_applied_cue(
            &root,
            "fixture.json",
            0,
            0,
            "噪声完整字幕内容",
            &token,
            "完整字幕内容",
            "Nội dung đầy đủ",
        )
        .unwrap();
        let bundle = get_cached_ocr_review(&root, "fixture.json").unwrap();
        assert_eq!(bundle.cues[0].original, "完整字幕内容");
        assert_eq!(bundle.cues[0].translated, "Nội dung đầy đủ");
        assert!(bundle.cues[0].ocr_review.is_none());
        fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn ocr_review_short_cue_cannot_be_accepted_even_if_lock_is_missing() {
        for text in ["去", "没生气"] {
            let mut cue = mk_cue(0, 500, text);
            cue.ocr_review = Some(OcrReview {
                suggestion: crate::ocr::suggestion::Suggestion {
                    kind: crate::ocr::suggestion::SuggestionKind::Trim,
                    keep: Some(text.into()),
                    locked: false,
                    stable_frames: 2,
                    reason: String::new(),
                    evidence: None,
                },
                decision: None,
            });
            assert!(cue.set_ocr_decision(Some(OcrDecision::Accepted)).is_err());
        }
    }

    #[test]
    fn ocr_review_duplicate_decisions_resolve_on_export() {
        use crate::ocr::suggestion::{Suggestion, SuggestionKind};
        let cue = |start, end, kind, decision| SubtitleCue {
            state: Default::default(), user_edited: false, id: String::new(), version: 0,
            start_ms: start,
            end_ms: end,
            original: "同一句".into(),
            translated: String::new(),
            speaker: None,
            ocr_review: Some(OcrReview {
                suggestion: Suggestion {
                    kind,
                    keep: None,
                    locked: false,
                    stable_frames: 0,
                    reason: String::new(),
                    evidence: None,
                },
                decision,
            }),
        };
        let bundle_with = |decision| SubtitleBundle {
            schema_version: 0, rev: 0, media_fingerprint: String::new(), source_fp: String::new(), config_fp: String::new(), model_version: String::new(), prompt_version: String::new(), coverage: Vec::new(), raw_coverage: Vec::new(),
            ocr_review_history: Vec::new(),
            video_id: "test".into(),
            title: String::new(),
            target_lang: "vi".into(),
            source: "hardsub-ocr".into(),
            ocr_engine: None,
            hardsub_box: None,
            partial: false,
            glossary: BTreeMap::new(),
            cast: BTreeMap::new(),
            speaker_overrides: BTreeMap::new(),
            scene_note: String::new(),
            signs: Vec::new(),
            run_id: None,
            cues: vec![
                cue(0, 500, SuggestionKind::Keep, None),
                cue(1500, 2000, SuggestionKind::Duplicate, Some(decision)),
            ],
        };
        let root = std::env::temp_dir().join(format!("dup-export-{}", uuid::Uuid::new_v4()));
        fs::create_dir_all(&root).unwrap();
        let out = root.join("out.srt");
        write_srt_file_with_mode(&bundle_with(OcrDecision::KeepFirst), &out, "reviewed").unwrap();
        let first = fs::read_to_string(&out).unwrap();
        assert_eq!(first.matches("-->").count(), 1);
        assert!(first.contains("00:00:00,000 --> 00:00:00,500"));
        write_srt_file_with_mode(&bundle_with(OcrDecision::Merge), &out, "reviewed").unwrap();
        let merged = fs::read_to_string(&out).unwrap();
        assert_eq!(merged.matches("-->").count(), 1);
        assert!(merged.contains("00:00:00,000 --> 00:00:02,000"));
        fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn ocr_review_export_routes_signs_and_omits_background() {
        use crate::ocr::suggestion::{Suggestion, SuggestionKind};
        let review = |kind| {
            Some(OcrReview {
                suggestion: Suggestion {
                    kind,
                    keep: None,
                    locked: false,
                    stable_frames: 0,
                    reason: String::new(),
                    evidence: None,
                },
                decision: Some(OcrDecision::Accepted),
            })
        };
        let mut dialogue = mk_cue(0, 500, "正常对话文本");
        let mut sign = mk_cue(500, 1000, "屏幕上的文字");
        sign.ocr_review = review(SuggestionKind::Sign);
        let mut background = mk_cue(1000, 1500, "背景噪声文字");
        background.ocr_review = review(SuggestionKind::Background);
        dialogue.translated = "Bản dịch".into();
        let bundle: SubtitleBundle = serde_json::from_value(json!({"videoId":"test", "targetLang":"vi", "source":"hardsub-ocr", "cues":[dialogue, sign, background]})).unwrap();
        let root = std::env::var_os("HIVEDECK_ARTIFACTS_DIR")
            .map(PathBuf::from)
            .unwrap_or_else(std::env::temp_dir);
        let dialogue_path = root.join(format!("review-test-{}.srt", uuid::Uuid::new_v4()));
        let signs_path = root.join(format!("sign-test-{}.srt", uuid::Uuid::new_v4()));
        write_srt_file_with_mode(&bundle, &dialogue_path, "reviewed").unwrap();
        write_srt_file_with_mode(&bundle, &signs_path, "signs").unwrap();
        let dialogue_srt = fs::read_to_string(&dialogue_path).unwrap();
        let signs_srt = fs::read_to_string(&signs_path).unwrap();
        assert!(dialogue_srt.contains("正常对话文本"));
        assert!(!dialogue_srt.contains("屏幕上的文字") && !dialogue_srt.contains("背景噪声文字"));
        assert!(signs_srt.contains("屏幕上的文字"));
        fs::remove_file(dialogue_path).unwrap();
        fs::remove_file(signs_path).unwrap();
    }

    #[test]
    fn progressive_ocr_progress_never_decreases_and_finishes_at_100() {
        let mut last = 0;
        let events = [47, 44, 72, 70, 100].map(|next| monotonic_progress(&mut last, next));
        assert!(events.windows(2).all(|pair| pair[0] <= pair[1]));
        assert_eq!(events.last(), Some(&100));
    }

    fn mk_cue(start_ms: u64, end_ms: u64, original: &str) -> SubtitleCue {
        SubtitleCue {
            state: Default::default(), user_edited: false, id: String::new(), version: 0,
            start_ms,
            end_ms,
            original: original.to_string(),
            translated: String::new(),
            speaker: None,
            ocr_review: None,
        }
    }

    #[test]
    fn translation_failure_does_not_fallback_to_whisper() {
        let mut config = AppConfig::default();
        config.ocr_mode = "auto".into();
        config.use_whisper_fallback = true;
        assert!(!should_fallback_after_ocr_error("translation failed", true, false, &config));
        assert!(should_fallback_after_ocr_error("ocr failed", false, false, &config));
        assert!(!should_fallback_after_ocr_error("ocr failed", false, true, &config));
        config.use_whisper_fallback = false;
        assert!(!should_fallback_after_ocr_error("ocr failed", false, false, &config));
    }

    #[test]
    fn gap_fill_failure_keeps_ocr_cues() {
        let mut cues = vec![mk_cue(0, 1000, "OCR result")];
        let mut failure = None;
        let gap_cues: Vec<SubtitleCue> = gap_fill_result(Err("provider failed".into()), &mut failure, "segment 1 gap 2");
        assert!(failure.unwrap().contains("provider failed"));
        cues.extend(gap_cues);
        assert_eq!(cues.len(), 1);
        assert_eq!(cues[0].original, "OCR result");
    }

    #[test]
    fn test_select_audio_gaps() {
        let cues = vec![
            mk_cue(9_000, 10_000, "a"),
            mk_cue(19_000, 20_000, "b"),
            mk_cue(29_000, 30_000, "c"),
        ];
        let gaps = find_segment_speech_gaps(&cues, 0, 40_000);
        assert_eq!(gaps.len(), 4);
        let mut pcm = vec![0i16; 40 * 16_000];
        for &(start, end) in &gaps[..3] {
            pcm[start as usize * 16..end as usize * 16].fill(1000);
        }
        let selected = select_audio_gaps(&gaps, 0, None, Some(&pcm), 40_000);
        assert_eq!(selected, gaps[..3]);
        assert_eq!(
            select_audio_gaps(&gaps, 0, None, Some(&pcm), 9_000).len(),
            1
        );
        let mut scores = vec![
            crate::yamnet::YamnetFrameScore {
                male: 0.0,
                female: 0.0
            };
            84
        ];
        for (index, score) in scores.iter_mut().enumerate() {
            if gaps[..3]
                .iter()
                .any(|(start, end)| (index as u64 * 480) >= *start && (index as u64 * 480) < *end)
            {
                score.female = 0.3;
            }
        }
        assert_eq!(
            select_audio_gaps(&gaps, 0, Some(&scores), None, 40_000),
            gaps[..3]
        );
    }

    #[test]
    fn test_filter_gap_cues() {
        let ocr = vec![
            mk_cue(
                1000,
                2000,
                "这是中文视频里面的对话足够用于判断主要文字内容。",
            ),
            mk_cue(259250, 260000, "辞哥你说你这也太不小！"),
        ];
        let mut cues = vec![
            mk_cue(148150, 156850, "-끝-"),
            mk_cue(200000, 201000, "你好朋友"),
            mk_cue(249400, 257440, "慈哥"),
            mk_cue(257440, 259100, "你说你这也"),
        ];
        filter_gap_cues(&mut cues, &ocr);
        assert_eq!(
            cues.iter().map(|c| c.original.as_str()).collect::<Vec<_>>(),
            vec!["你好朋友"]
        );
        let mut korean = vec![mk_cue(0, 1000, "끝")];
        filter_gap_cues(&mut korean, &[mk_cue(0, 1000, "한국어 대화입니다")]);
        assert_eq!(korean.len(), 1);
    }

    #[test]
    fn test_cleanup_whisper_hallucination_runs() {
        let mut cues = vec![
            mk_cue(1000, 2000, "陈默,快来。"),
            mk_cue(2100, 2500, "3"),
            mk_cue(2600, 3000, "3"),
            mk_cue(3100, 3500, "4"),
            mk_cue(3600, 4000, "5"),
            mk_cue(4100, 4500, "一"),
            mk_cue(4600, 5000, "一"),
            mk_cue(5100, 5500, "一"),
            mk_cue(5600, 6000, "嗯?"),
            mk_cue(6100, 6500, "嗯？"),
            mk_cue(6600, 7000, "嗯?"),
            mk_cue(7100, 7500, "啊啊啊啊啊啊快十八号了"),
            mk_cue(8000, 8500, "嗯"),
            mk_cue(9000, 9800, "我回来了"),
        ];
        cleanup_whisper_cues(&mut cues);
        let texts: Vec<&str> = cues.iter().map(|c| c.original.as_str()).collect();
        assert_eq!(texts, vec!["陈默,快来。", "啊快十八号了", "嗯", "我回来了"]);
    }

    #[test]
    fn test_translation_memory_bundle_roundtrip_and_speaker_hint() {
        let mut mem = TranslationMemory::default();
        let mut g = BTreeMap::new();
        g.insert("陈默".to_string(), "Trần Mặc".to_string());
        g.insert("苏红袖".to_string(), "Tô Hồng Tú".to_string());
        mem.merge(g, Some("Bàn việc ở viện dưỡng lão".to_string()));

        let bundle = SubtitleBundle {
            schema_version: 0, rev: 0, media_fingerprint: String::new(), source_fp: String::new(), config_fp: String::new(), model_version: String::new(), prompt_version: String::new(), coverage: Vec::new(), raw_coverage: Vec::new(),
            ocr_review_history: Vec::new(),
            video_id: "vid1".to_string(),
            title: "Title".to_string(),
            target_lang: "Vietnamese".to_string(),
            source: "hardsub-ocr".to_string(),
            ocr_engine: Some("apple-vision".to_string()),
            hardsub_box: Some(crate::ocr::HardsubBox {
                bottom_pct: 7.5,
                height_pct: 11.0,
            }),
            partial: true,
            glossary: mem.to_glossary_map(),
            cast: mem.cast.clone(),
            speaker_overrides: BTreeMap::new(),
            scene_note: mem.scene_note.clone(),
            signs: vec![crate::ocr::SignCue {
                start_ms: 1500,
                end_ms: 4500,
                original: "傅寒深 · 总裁".to_string(),
                translated: "Phó Hàn Thâm · Tổng giám đốc".to_string(),
                x_pct: 52.0,
                y_pct: 34.0,
                w_pct: 22.0,
                h_pct: 8.5,
                fg_hex: "#F6D365".to_string(),
                bg_hex: "#131C2E".to_string(),
                solid_plate: true,
                font_style: "serif".to_string(),
                font_override: None,
                kind: crate::ocr::SignKind::Narrative,
                review_status: crate::ocr::SignReviewStatus::Approved,
                confidence: 0.95,
                evidence_file: None,
                evidence_ms: None,
                note: String::new(),
            }],
            run_id: None,
            cues: vec![],
        };
        let raw_json = serde_json::to_string(&bundle).unwrap();
        let decoded: SubtitleBundle = serde_json::from_str(&raw_json).unwrap();
        let restored = TranslationMemory::from_bundle(&decoded);
        assert_eq!(restored.glossary.len(), 2);
        assert_eq!(decoded.signs.len(), 1);
        assert_eq!(decoded.hardsub_box.unwrap().bottom_pct, 7.5);
        assert!(is_skipped_sign_translation("[SKIP]"));
        assert!(!is_skipped_sign_translation("Phó Hàn Thâm"));
        assert_eq!(restored.scene_note, "Bàn việc ở viện dưỡng lão");
        assert_eq!(speaker_code_to_hint("M:A"), "[Nam · A]");
        assert_eq!(speaker_code_to_hint("F:B"), "[Nữ · B]");
        assert_eq!(speaker_code_to_hint("U:C"), "[Speaker C]");
    }

    #[test]
    fn progressive_sign_slice_update_never_duplicates_when_items_skipped_or_pending() {
        let mk_sign = |start_ms, original: &str, status| crate::ocr::SignCue {
            start_ms,
            end_ms: start_ms + 2000,
            original: original.to_string(),
            translated: String::new(),
            x_pct: 10.0,
            y_pct: 20.0,
            w_pct: 20.0,
            h_pct: 8.0,
            fg_hex: "#fff".to_string(),
            bg_hex: "#000".to_string(),
            solid_plate: true,
            font_style: "sans".to_string(),
            font_override: None,
            kind: crate::ocr::SignKind::Scene,
            review_status: status,
            confidence: 0.9,
            evidence_file: None,
            evidence_ms: None,
            note: String::new(),
        };
        let mut signs_all = vec![mk_sign(0, "序幕", crate::ocr::SignReviewStatus::Approved)];
        let mut seg_signs = vec![
            mk_sign(5000, "生活超市", crate::ocr::SignReviewStatus::Pending),
            mk_sign(8000, "王教授", crate::ocr::SignReviewStatus::Approved),
        ];
        let seg_sign_offset = signs_all.len();
        signs_all.extend(seg_signs.iter().cloned());
        // Simulate translating only Approved item in seg_signs
        seg_signs[1].translated = "Giáo sư Vương".to_string();
        let slice_end = (seg_sign_offset + seg_signs.len()).min(signs_all.len());
        signs_all.splice(seg_sign_offset..slice_end, seg_signs.into_iter());
        crate::ocr::signs::dedupe_and_merge_signs(&mut signs_all);
        assert_eq!(signs_all.len(), 3);
        assert!(progressive_translation_done(false, &[], &{
            let mut s = signs_all.clone();
            s[0].translated = "Mở đầu".to_string();
            s
        }));
    }

    #[tokio::test]
    async fn vertical_sign_fake_save_review_translate_glossary() {
        use tokio::io::{AsyncReadExt, AsyncWriteExt};
        let root = std::env::temp_dir().join(format!("ytcs_vertical_fake_{}", uuid::Uuid::new_v4()));
        fs::create_dir_all(root.join("subtitles")).unwrap();
        let sign: crate::ocr::SignCue = serde_json::from_value(json!({"startMs":2000,"endMs":3500,"original":"甲乙","translated":"","xPct":12.0,"yPct":25.0,"wPct":4.0,"hPct":20.0,"fgHex":"#eeeecc","bgHex":"#000000","solidPlate":false,"fontStyle":"serif","kind":"scene","reviewStatus":"pending","evidenceMs":2500})).unwrap();
        save_raw_cache_full(&root, "fake", "hardsub-ocr", Some("fake".into()), None, &[sign], &[], false, 1, 1, None, Some(3500), Some(4000), None).unwrap();
        let raw_cache = load_raw_cache(&root, "fake").unwrap();
        assert_eq!(raw_cache.signs[0].evidence_ms, Some(2500));
        assert_eq!(raw_cache.signs[0].review_status, crate::ocr::SignReviewStatus::Pending);
        let file_name = "fake_vi.json";
        let path = root.join("subtitles").join(file_name);
        let raw = serde_json::to_vec(&json!({"videoId":"fake","targetLang":"vi","source":"hardsub-ocr","cues":[],"signs":raw_cache.signs})).unwrap();
        fs::write(&path, &raw).unwrap();
        commit_ocr_review_changes(&root, file_name, &cache_token(&raw), vec![StagedOcrChange {
            action: "approve_sign".into(), cue_index: 0, expected_start_ms: 2000, expected_original: "甲乙".into(), original: None, translated: None, font_override: None, start_ms: None, end_ms: None, keep_index: None,
        }], 3).unwrap();
        let mut bundle: SubtitleBundle = serde_json::from_slice(&fs::read(&path).unwrap()).unwrap();
        assert_eq!(bundle.signs[0].review_status, crate::ocr::SignReviewStatus::Approved);
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let address = listener.local_addr().unwrap();
        let server = tokio::spawn(async move {
            let (mut socket, _) = listener.accept().await.unwrap();
            let mut request = vec![0; 8192];
            let count = socket.read(&mut request).await.unwrap();
            assert!(String::from_utf8_lossy(&request[..count]).contains("甲乙"));
            let content = json!({"lines":[{"i":0,"t":"Ten gia"}],"glossary":{"甲乙":"Ten gia"}}).to_string();
            let body = json!({"choices":[{"message":{"content":content}}]}).to_string();
            socket.write_all(format!("HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}", body.len(), body).as_bytes()).await.unwrap();
        });
        let mut config = AppConfig::default();
        config.ai_provider = "openai".into(); config.ai_profiles.clear(); config.ai_base_url = format!("http://{address}"); config.ai_api_key.clear();
        let mut memory = TranslationMemory::default();
        translate_signs_and_enrich_glossary(&config, &mut bundle.signs, None, &mut memory).await.unwrap();
        server.await.unwrap();
        assert_eq!(bundle.signs[0].translated, "Ten gia");
        assert_eq!(memory.to_glossary_map().get("甲乙").map(String::as_str), Some("Ten gia"));
        fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn commit_ocr_review_changes_approves_rejects_edits_signs_with_bak_snapshot() {
        let dir = std::env::temp_dir().join(format!("ytcs_sign_commit_{}", uuid::Uuid::new_v4()));
        fs::create_dir_all(dir.join("subtitles")).unwrap();
        let file_name = "vid_vi.json";
        let initial = json!({
            "videoId": "vid",
            "targetLang": "Vietnamese",
            "source": "hardsub-ocr",
            "partial": false,
            "cues": [],
            "signs": [
                {
                    "startMs": 1606500,
                    "endMs": 1608000,
                    "original": "静音模式。",
                    "translated": "",
                    "xPct": 27.0,
                    "yPct": 38.0,
                    "wPct": 44.0,
                    "hPct": 20.0,
                    "fgHex": "#1C1917",
                    "bgHex": "#EFE6D5",
                    "solidPlate": true,
                    "fontStyle": "serif",
                    "kind": "scene",
                    "reviewStatus": "pending"
                },
                {
                    "startMs": 4407000,
                    "endMs": 4409000,
                    "original": "I'm yours",
                    "translated": "",
                    "xPct": 23.0,
                    "yPct": 64.0,
                    "wPct": 7.0,
                    "hPct": 4.0,
                    "fgHex": "#fff",
                    "bgHex": "#000",
                    "solidPlate": false,
                    "fontStyle": "sans",
                    "kind": "decorative",
                    "reviewStatus": "pending"
                }
            ]
        });
        let raw = serde_json::to_vec(&initial).unwrap();
        fs::write(dir.join("subtitles").join(file_name), &raw).unwrap();
        let tok = cache_token(&raw);
        let res = commit_ocr_review_changes(
            &dir,
            file_name,
            &tok,
            vec![
                StagedOcrChange {
                    action: "approve_sign".to_string(),
                    cue_index: 0,
                    expected_start_ms: 1606500,
                    expected_original: "静音模式。".to_string(),
                    original: None,
                    translated: Some("Chế độ im lặng.".to_string()),
                    font_override: Some("handwritten".to_string()),
                    start_ms: None,
                    end_ms: None,
                    keep_index: None,
                },
                StagedOcrChange {
                    action: "reject_sign".to_string(),
                    cue_index: 1,
                    expected_start_ms: 4407000,
                    expected_original: "I'm yours".to_string(),
                    original: None,
                    translated: None,
                    font_override: None,
                    start_ms: None,
                    end_ms: None,
                    keep_index: None,
                },
            ],
            3,
        )
        .unwrap();
        assert_eq!(res.changed_count, 2);
        assert!(Path::new(&res.backup_path).is_file());
        let saved: SubtitleBundle = serde_json::from_str(&fs::read_to_string(dir.join("subtitles").join(file_name)).unwrap()).unwrap();
        assert_eq!(saved.signs[0].review_status, crate::ocr::SignReviewStatus::Approved);
        assert_eq!(saved.signs[0].translated, "Chế độ im lặng.");
        assert_eq!(saved.signs[0].font_style, "serif");
        assert_eq!(saved.signs[0].font_override.as_deref(), Some("handwritten"));
        assert_eq!(saved.signs[1].review_status, crate::ocr::SignReviewStatus::Rejected);
        assert_eq!(saved.signs[1].translated, "");
        assert_eq!(saved.ocr_review_history.len(), 2);
        let _ = fs::remove_dir_all(dir);
    }

    #[test]
    fn commit_ocr_review_changes_persists_brush_clears_auto_and_rejects_unknown_font_override() {
        let dir = std::env::temp_dir().join(format!("ytcs_font_override_{}", uuid::Uuid::new_v4()));
        fs::create_dir_all(dir.join("subtitles")).unwrap();
        let file_name = "fo_vi.json";
        let initial = json!({
            "videoId": "fo",
            "targetLang": "Vietnamese",
            "source": "hardsub-ocr",
            "partial": false,
            "cues": [],
            "signs": [{
                "startMs": 2000, "endMs": 3500, "original": "苏红袖", "translated": "Tô Hồng Tụ",
                "xPct": 16.67, "yPct": 32.27, "wPct": 6.67, "hPct": 36.7,
                "fgHex": "#ECDEAE", "bgHex": "#0D0C1A", "solidPlate": true,
                "fontStyle": "sans", "kind": "scene", "reviewStatus": "approved"
            }]
        });
        let raw = serde_json::to_vec(&initial).unwrap();
        fs::write(dir.join("subtitles").join(file_name), &raw).unwrap();

        // 1. Save "brush"
        let res_brush = commit_ocr_review_changes(
            &dir, file_name, &cache_token(&raw),
            vec![StagedOcrChange {
                action: "edit_sign".into(), cue_index: 0, expected_start_ms: 2000, expected_original: "苏红袖".into(),
                original: None, translated: None, font_override: Some("brush".into()), start_ms: None, end_ms: None, keep_index: None,
            }],
            3,
        ).unwrap();
        let after_brush: SubtitleBundle = serde_json::from_str(&fs::read_to_string(dir.join("subtitles").join(file_name)).unwrap()).unwrap();
        assert_eq!(after_brush.signs[0].font_override.as_deref(), Some("brush"));

        // 2. Unknown fontOverride is rejected
        assert!(commit_ocr_review_changes(
            &dir, file_name, &res_brush.token,
            vec![StagedOcrChange {
                action: "edit_sign".into(), cue_index: 0, expected_start_ms: 2000, expected_original: "苏红袖".into(),
                original: None, translated: None, font_override: Some("comic_unknown".into()), start_ms: None, end_ms: None, keep_index: None,
            }],
            3,
        ).is_err());

        // 3. "auto" clears fontOverride
        commit_ocr_review_changes(
            &dir, file_name, &res_brush.token,
            vec![StagedOcrChange {
                action: "edit_sign".into(), cue_index: 0, expected_start_ms: 2000, expected_original: "苏红袖".into(),
                original: None, translated: None, font_override: Some("auto".into()), start_ms: None, end_ms: None, keep_index: None,
            }],
            3,
        ).unwrap();
        let after_auto: SubtitleBundle = serde_json::from_str(&fs::read_to_string(dir.join("subtitles").join(file_name)).unwrap()).unwrap();
        assert_eq!(after_auto.signs[0].font_override, None);

        let _ = fs::remove_dir_all(dir);
    }

    #[test]
    fn test_two_layer_prompt_language_isolation() {
        let cfg = AppConfig::default();
        let en_items = vec![
            IndexedSubtitleLine {
                i: 0,
                t: "[Nam · A] What should we do now, Dad?".to_string(),
            },
            IndexedSubtitleLine {
                i: 1,
                t: "[Nam · B] Hold steady and review the contracts.".to_string(),
            },
        ];
        let en_prompt =
            build_translation_prompt(&cfg, &en_items, "", Some("The Firm"), false, true);
        assert!(en_prompt.contains("two different characters of the same gender"));
        assert!(!en_prompt.contains("没事爸"));

        let ja_items = vec![IndexedSubtitleLine {
            i: 0,
            t: "[Nữ · B] お父さん、大丈夫だよ".to_string(),
        }];
        let ja_prompt = build_translation_prompt(&cfg, &ja_items, "", None, false, true);
        assert!(!ja_prompt.contains("没事爸"));

        let zh_items = vec![
            IndexedSubtitleLine {
                i: 0,
                t: "[Nữ · B] 没事吧".to_string(),
            },
            IndexedSubtitleLine {
                i: 1,
                t: "[Nữ · B] 我都安排着".to_string(),
            },
        ];
        let zh_prompt = build_translation_prompt(&cfg, &zh_items, "", None, false, true);
        assert!(zh_prompt.contains("没事爸"));
        assert!(zh_prompt.contains("two different characters of the same gender"));
    }

    #[test]
    fn test_normalize_cues_for_mov_text_invariants() {
        let mk_tr = |s: u64, e: u64, tr: &str| SubtitleCue {
            state: Default::default(), user_edited: false, id: String::new(), version: 0,
            start_ms: s,
            end_ms: e,
            original: tr.to_string(),
            translated: tr.to_string(),
            speaker: None,
            ocr_review: None,
        };
        let raw = vec![
            // Short 280ms cue with plenty of silence after -> extended to 580ms, start unchanged
            mk_tr(3500, 3780, "Tôi tên là Trần Mặc"),
            // Overlapping pair (like rmKI_YSh_bw cue 23 & 24: 59480..59730 vs 59640..60800)
            mk_tr(59480, 59730, "Này"),
            mk_tr(59640, 60800, "Cô không sao chứ"),
            // Micro-gap of 80ms -> closed to next.start_ms to avoid 2-byte empty tx3g clear packet
            mk_tr(62000, 62800, "Đáng yêu lắm"),
            mk_tr(62880, 64000, "Đúng không?"),
            // Near-simultaneous cues (<60ms apart) -> merged instead of 0-duration packet
            mk_tr(70000, 70500, "Trần Mặc!"),
            mk_tr(70020, 71000, "Mau lại đây!"),
        ];

        let norm = normalize_cues_for_mov_text(&raw);
        assert_eq!(norm.len(), 6);
        // 1. Short cue extended to 580ms, start_ms preserved
        assert_eq!((norm[0].start_ms, norm[0].end_ms), (3500, 4080));
        // 2. Overlap clamped cleanly at next.start_ms (59640), start_ms preserved
        assert_eq!((norm[1].start_ms, norm[1].end_ms), (59480, 59640));
        assert_eq!((norm[2].start_ms, norm[2].end_ms), (59640, 60800));
        // 3. 80ms micro-gap closed seamlessly
        assert_eq!((norm[3].start_ms, norm[3].end_ms), (62000, 62880));
        assert_eq!((norm[4].start_ms, norm[4].end_ms), (62880, 64000));
        // 4. Simultaneous start merged cleanly
        assert_eq!((norm[5].start_ms, norm[5].end_ms), (70000, 71000));
        assert_eq!(norm[5].translated, "Trần Mặc!\nMau lại đây!");

        // Global invariants: strictly positive durations, zero overlaps, zero micro-gaps <= 120ms
        for i in 0..norm.len() {
            assert!(norm[i].end_ms > norm[i].start_ms);
            if i + 1 < norm.len() {
                assert!(norm[i].end_ms <= norm[i + 1].start_ms);
                let gap = norm[i + 1].start_ms - norm[i].end_ms;
                assert!(gap == 0 || gap > 120);
            }
        }

        assert_eq!(iso639_2_lang_code("Vietnamese"), "vie");
        assert_eq!(iso639_2_lang_code("English"), "eng");
        assert_eq!(iso639_2_lang_code("Japanese"), "jpn");
        assert_eq!(iso639_2_lang_code("UnknownLang"), "und");
    }
}

#[cfg(test)]
mod subtitle_backup_integration_tests {
    use super::*;

    fn sandbox() -> PathBuf {
        let root = std::env::temp_dir().join(format!("ytcs-bak-int-{}", uuid::Uuid::new_v4()));
        fs::create_dir_all(root.join("subtitles")).unwrap();
        root
    }

    fn write_sub(root: &Path, text: &str) -> (String, String) {
        let raw = json!({"videoId":"vid12345678","targetLang":"vi","source":"hardsub-ocr","cues":[
            {"startMs":0,"endMs":500,"original":text,"translated":"t"},
            {"startMs":600,"endMs":900,"original":"keep","translated":"k"}]})
        .to_string();
        fs::write(root.join("subtitles/vid12345678_vi.json"), &raw).unwrap();
        ("vid12345678_vi.json".to_string(), cache_token(raw.as_bytes()))
    }

    fn delete_change(text: &str) -> StagedOcrChange {
        StagedOcrChange {
            action: "delete".into(),
            cue_index: 0,
            expected_start_ms: 0,
            expected_original: text.into(),
            original: None,
            translated: None,
            font_override: None,
            start_ms: None,
            end_ms: None,
            keep_index: None,
        }
    }

    #[test]
    fn staged_merge_preserves_edits_and_chains() {
        for keep in [0, 1] {
            let root = sandbox();
            let (name, token) = write_sub(&root, "first!");
            let mut edit = delete_change("first!");
            edit.action = "replace".into(); edit.original = Some("first".into());
            let mut merge = delete_change("keep");
            merge.action = "merge".into(); merge.cue_index = 1; merge.expected_start_ms = 600;
            merge.keep_index = Some(keep); merge.original = Some(if keep == 0 { "first!" } else { "keep" }.into());
            commit_ocr_review_changes(&root, &name, &token, vec![merge, edit], 3).unwrap();
            let saved: Value = serde_json::from_slice(&fs::read(root.join("subtitles").join(&name)).unwrap()).unwrap();
            assert_eq!(saved["cues"][0]["original"], "first");
            fs::remove_dir_all(root).unwrap();
        }
        let root = sandbox();
        let (name, _) = write_sub(&root, "A");
        let path = root.join("subtitles").join(&name);
        let mut doc: Value = serde_json::from_slice(&fs::read(&path).unwrap()).unwrap();
        doc["cues"][1]["original"] = json!("A");
        doc["cues"][1]["translated"] = json!("t");
        doc["cues"].as_array_mut().unwrap().push(json!({"startMs":1000,"endMs":1500,"original":"A","translated":"t"}));
        fs::write(&path, serde_json::to_vec(&doc).unwrap()).unwrap();
        let token = cache_token(&fs::read(&path).unwrap());
        let mut first = delete_change("A"); first.action = "merge".into(); first.cue_index = 1; first.expected_start_ms = 600; first.keep_index = Some(0); first.start_ms = Some(0); first.end_ms = Some(900);
        let mut second = first.clone(); second.cue_index = 2; second.expected_start_ms = 1000; second.keep_index = Some(2); second.start_ms = Some(600); second.end_ms = Some(1500);
        commit_ocr_review_changes(&root, &name, &token, vec![second, first], 3).unwrap();
        let saved: Value = serde_json::from_slice(&fs::read(&path).unwrap()).unwrap();
        assert_eq!(saved["cues"].as_array().unwrap().len(), 1);
        assert_eq!(saved["cues"][0]["startMs"], 0);
        assert_eq!(saved["cues"][0]["endMs"], 1500);
        fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn staged_chain_targets_edits_and_conflicting_text() {
        for first_keep in [0, 1] {
            for second_keep in [1, 2] {
                for edit_first in [false, true] {
                    let root = sandbox();
                    let (name, _) = write_sub(&root, "A");
                    let path = root.join("subtitles").join(&name);
                    let mut doc: Value = serde_json::from_slice(&fs::read(&path).unwrap()).unwrap();
                    doc["cues"][1]["original"] = json!("A"); doc["cues"][1]["translated"] = json!("t");
                    doc["cues"].as_array_mut().unwrap().push(json!({"startMs":1000,"endMs":1500,"original":"A","translated":"t"}));
                    fs::write(&path, serde_json::to_vec(&doc).unwrap()).unwrap();
                    let token = cache_token(&fs::read(&path).unwrap());
                    let mut first = delete_change("A"); first.action = "merge".into(); first.cue_index = 1; first.expected_start_ms = 600; first.keep_index = Some(first_keep); first.start_ms = Some(0); first.end_ms = Some(900); first.original = Some("A".into());
                    let mut second = first.clone(); second.cue_index = 2; second.expected_start_ms = 1000; second.keep_index = Some(second_keep); second.start_ms = Some(600); second.end_ms = Some(1500);
                    let mut changes = vec![second, first];
                    if edit_first { let mut edit = delete_change("A"); edit.action = "replace".into(); edit.original = Some("edited".into()); changes.push(edit); }
                    commit_ocr_review_changes(&root, &name, &token, changes, 3).unwrap();
                    let saved: Value = serde_json::from_slice(&fs::read(&path).unwrap()).unwrap();
                    assert_eq!(saved["cues"].as_array().unwrap().len(), 1);
                    assert_eq!(saved["cues"][0]["original"], if edit_first { "edited" } else { "A" });
                    assert_eq!(saved["cues"][0]["startMs"], 0); assert_eq!(saved["cues"][0]["endMs"], 1500);
                    fs::remove_dir_all(root).unwrap();
                }
            }
        }
        let root = sandbox();
        let (name, _) = write_sub(&root, "A"); let path = root.join("subtitles").join(&name);
        let mut doc: Value = serde_json::from_slice(&fs::read(&path).unwrap()).unwrap();
        doc["cues"].as_array_mut().unwrap().push(json!({"startMs":1000,"endMs":1500,"original":"C","translated":"t"}));
        fs::write(&path, serde_json::to_vec(&doc).unwrap()).unwrap(); let before = fs::read(&path).unwrap();
        let mut first = delete_change("keep"); first.action = "merge".into(); first.cue_index = 1; first.expected_start_ms = 600; first.keep_index = Some(0);
        let mut second = first.clone(); second.cue_index = 2; second.expected_start_ms = 1000; second.expected_original = "C".into(); second.keep_index = Some(2);
        let error = commit_ocr_review_changes(&root, &name, &cache_token(&before), vec![first, second], 3).unwrap_err();
        assert!(error.contains("#2") && error.contains("#3") && error.contains("Hoàn tác"));
        assert_eq!(fs::read(&path).unwrap(), before); assert_eq!(fs::read_dir(root.join("subtitles")).unwrap().count(), 1);
        fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn staged_delete_merge_conflicts_are_atomic() {
        for keep in [0, 1] {
            let root = sandbox();
            let (name, token) = write_sub(&root, "first");
            let path = root.join("subtitles").join(&name);
            let before = fs::read(&path).unwrap();
            let delete = delete_change("first");
            let mut merge = delete_change("keep"); merge.action = "merge".into(); merge.cue_index = 1; merge.expected_start_ms = 600; merge.keep_index = Some(keep);
            let result = commit_ocr_review_changes(&root, &name, &token, vec![merge, delete], 3);
            if keep == 0 {
                let error = result.unwrap_err();
                assert!(error.contains("#1") && error.contains("Hoàn tác"));
                assert_eq!(fs::read(&path).unwrap(), before);
                assert_eq!(fs::read_dir(root.join("subtitles")).unwrap().count(), 1);
            } else {
                let result = result.unwrap();
                assert_eq!(result.cue_count, 1);
                assert_eq!(fs::read(&result.backup_path).unwrap(), before);
                assert_eq!(cache_token(&fs::read(&path).unwrap()), result.token);
            }
            fs::remove_dir_all(root).unwrap();
        }
    }

    #[test]
    fn staged_merge_with_delete_outside_either_side() {
        for delete_index in [0, 3] {
            let root = sandbox(); let (name, _) = write_sub(&root, "outer");
            let path = root.join("subtitles").join(&name);
            let mut doc: Value = serde_json::from_slice(&fs::read(&path).unwrap()).unwrap();
            doc["cues"] = json!([
                {"startMs":0,"endMs":100,"original":"outer","translated":"t"},
                {"startMs":200,"endMs":300,"original":"A","translated":"t"},
                {"startMs":400,"endMs":500,"original":"A","translated":"t"},
                {"startMs":600,"endMs":700,"original":"outer","translated":"t"}
            ]);
            fs::write(&path, serde_json::to_vec(&doc).unwrap()).unwrap();
            let token = cache_token(&fs::read(&path).unwrap());
            let mut delete = delete_change("outer"); delete.cue_index = delete_index; delete.expected_start_ms = if delete_index == 0 { 0 } else { 600 };
            let mut merge = delete_change("A"); merge.action = "merge".into(); merge.cue_index = 2; merge.expected_start_ms = 400; merge.keep_index = Some(1);
            let result = commit_ocr_review_changes(&root, &name, &token, vec![delete, merge], 3).unwrap();
            let saved: Value = serde_json::from_slice(&fs::read(&path).unwrap()).unwrap();
            assert_eq!(result.cue_count, 2); assert_eq!(saved["cues"].as_array().unwrap().iter().filter(|c| c["original"] == "A").count(), 1);
            fs::remove_dir_all(root).unwrap();
        }
    }

    #[test]
    fn staged_merge_respects_stale_token_and_partial() {
        let root = sandbox();
        let (name, token) = write_sub(&root, "first");
        let path = root.join("subtitles").join(&name);
        let before = fs::read(&path).unwrap();
        assert!(commit_ocr_review_changes(&root, &name, "stale", vec![delete_change("first")], 3).is_err());
        assert_eq!(fs::read(&path).unwrap(), before);
        let mut doc: Value = serde_json::from_slice(&before).unwrap(); doc["partial"] = json!(true);
        fs::write(&path, serde_json::to_vec(&doc).unwrap()).unwrap();
        let partial = fs::read(&path).unwrap();
        assert!(commit_ocr_review_changes(&root, &name, &cache_token(&partial), vec![delete_change("first")], 3).is_err());
        assert_eq!(fs::read(&path).unwrap(), partial);
        assert!(!token.is_empty());
        assert_eq!(fs::read_dir(root.join("subtitles")).unwrap().count(), 1);
        fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn translate_ocr_history_actions_and_append() {
        for action in ["replace", "manual", "delete", "merge", "keep"] {
            let root = sandbox();
            let (name, _) = write_sub(&root, "noise!");
            let path = root.join("subtitles").join(&name);
            let mut doc: Value = serde_json::from_slice(&fs::read(&path).unwrap()).unwrap();
            doc["cues"][0]["ocrReview"] = json!({"suggestion":{"kind":"trim","reason":"punctuation","stableFrames":2,"locked":false}});
            fs::write(&path, serde_json::to_vec(&doc).unwrap()).unwrap();
            let token = cache_token(&fs::read(&path).unwrap());
            let mut change = delete_change("noise!");
            change.action = action.into();
            if action == "merge" { change.cue_index = 1; change.expected_start_ms = 600; change.expected_original = "keep".into(); change.keep_index = Some(0); change.end_ms = Some(900); }
            change.original = Some("noise".into());
            change.translated = Some("new".into());
            let result = commit_ocr_review_changes(&root, &name, &token, vec![change], 3).unwrap();
            let saved: Value = serde_json::from_slice(&fs::read(&path).unwrap()).unwrap();
            let entry = &saved["ocrReviewHistory"][0];
            assert_eq!(entry["action"], if action == "replace" { "trim" } else { action });
            assert_eq!(entry["originalBefore"], "noise!");
            if action == "delete" { assert!(entry["originalAfter"].is_null()); }
            if action == "merge" { assert_eq!(entry["mergedFrom"].as_array().unwrap().len(), 2); }
            if action == "manual" { assert_eq!(saved["cues"][0]["ocrReview"]["decision"], "manual"); }
            let next_text = saved["cues"][0]["original"].as_str().unwrap();
            let next_start = saved["cues"][0]["startMs"].as_u64().unwrap();
            let mut next = delete_change(next_text); next.action = "keep".into(); next.expected_start_ms = next_start;
            commit_ocr_review_changes(&root, &name, &result.token, vec![next], 3).unwrap();
            let saved: Value = serde_json::from_slice(&fs::read(&path).unwrap()).unwrap();
            assert_eq!(saved["ocrReviewHistory"].as_array().unwrap().len(), 2);
            let _ = fs::remove_dir_all(root);
        }
    }

    #[test]
    fn commit_review_keep_first_and_second_record_merge_history() {
        for action in ["keep_first", "keep_second"] {
            let root = sandbox();
            let (name, token) = write_sub(&root, "first");
            let mut change = delete_change("keep");
            change.action = action.into();
            change.cue_index = 1;
            change.expected_start_ms = 600;
            commit_ocr_review_changes(&root, &name, &token, vec![change], 3).unwrap();
            let saved: Value = serde_json::from_slice(&fs::read(root.join("subtitles").join(&name)).unwrap()).unwrap();
            let entry = &saved["ocrReviewHistory"][0];
            assert_eq!(entry["action"], action);
            assert_eq!(entry["mergedFrom"].as_array().unwrap().len(), 2);
            assert_eq!(entry["cueIndexAfter"], 0);
            assert_eq!(saved["cues"].as_array().unwrap().len(), 1);
            assert_eq!(saved["cues"][0]["original"], if action == "keep_first" { "first" } else { "keep" });
            fs::remove_dir_all(root).unwrap();
        }
    }

    #[test]
    fn commit_ocr_review_snapshots_without_exporting_srt() {
        let root = sandbox();
        let (name, token) = write_sub(&root, "noise");
        let res = commit_ocr_review_changes(&root, &name, &token, vec![delete_change("noise")], 3).unwrap();
        assert_eq!((res.cue_count, res.changed_count, res.backup_count), (1, 1, 1));
        assert!(!res.backup_deduped);
        assert!(res.backup_file_name.starts_with("vid12345678_vi.json.bak."));
        let files: Vec<String> = fs::read_dir(root.join("subtitles")).unwrap().flatten()
            .map(|e| e.file_name().to_string_lossy().to_string()).collect();
        assert_eq!(files.len(), 2, "{files:?}");
        assert!(files.iter().all(|f| !f.contains(".srt")));
        let bak = fs::read_to_string(&res.backup_path).unwrap();
        assert!(bak.contains("noise"));
        let saved = fs::read(root.join("subtitles").join(&name)).unwrap();
        assert_eq!(cache_token(&saved), res.token);
        let _ = fs::remove_dir_all(root);
    }

    #[test]
    fn commit_aborts_and_keeps_live_file_when_backup_fails() {
        let root = sandbox();
        let (name, token) = write_sub(&root, "noise");
        // Force the snapshot to fail: the target subtitle name is invalid for backups.
        let before = fs::read(root.join("subtitles").join(&name)).unwrap();
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let dir = root.join("subtitles");
            fs::set_permissions(&dir, fs::Permissions::from_mode(0o555)).unwrap();
            let probe = fs::write(dir.join("probe"), b"x").is_ok();
            if !probe {
                let err = commit_ocr_review_changes(&root, &name, &token, vec![delete_change("noise")], 3).unwrap_err();
                assert!(err.starts_with("Backup failed"), "{err}");
                fs::set_permissions(&dir, fs::Permissions::from_mode(0o755)).unwrap();
                assert_eq!(fs::read(dir.join(&name)).unwrap(), before);
            } else {
                fs::set_permissions(&dir, fs::Permissions::from_mode(0o755)).unwrap();
            }
        }
        let _ = fs::remove_dir_all(root);
    }

    #[test]
    fn delete_cached_subtitle_removes_only_its_own_backups() {
        let root = sandbox();
        let (name, _) = write_sub(&root, "x");
        let subs = root.join("subtitles");
        for f in ["vid12345678_vi.json.bak", "vid12345678_vi.json.bak.20261206-035200", "vid12345678_vi.json.bak.20261206-035200-2"] {
            fs::write(subs.join(f), b"{}").unwrap();
        }
        fs::write(subs.join("other_vi.json.bak.20261206-035200"), b"{}").unwrap();
        fs::write(subs.join("vid12345678_vi.json.bak.notes"), b"keep").unwrap();
        delete_cached_subtitle(&root, &name, false).unwrap();
        assert!(!subs.join(&name).exists());
        for f in ["vid12345678_vi.json.bak", "vid12345678_vi.json.bak.20261206-035200", "vid12345678_vi.json.bak.20261206-035200-2", "other_vi.json.bak.20261206-035200"] {
            assert_eq!(fs::read(subs.join(f)).unwrap(), b"{}");
        }
        write_sub(&root, "x");
        delete_cached_subtitle(&root, &name, true).unwrap();
        let mut left: Vec<String> = fs::read_dir(&subs).unwrap().flatten()
            .map(|e| e.file_name().to_string_lossy().to_string()).collect();
        left.sort();
        assert_eq!(left, vec!["other_vi.json.bak.20261206-035200", "vid12345678_vi.json.bak.notes"]);
        assert!(delete_cached_subtitle(&root, "../x.json", false).is_err());
        let _ = fs::remove_dir_all(root);
    }

    #[test]
    fn reocr_and_rewhisper_use_rotating_snapshots_and_cap() {
        let root = sandbox();
        let subs = root.join("subtitles");
        let mut last_name = String::new();
        for round in 0..4 {
            let (name, _) = write_sub(&root, &format!("round{round}"));
            if round % 2 == 0 {
                prepare_reocr_from_cache(&root, &name, 2).unwrap();
            } else {
                prepare_rewhisper_from_cache(&root, &name, 2).unwrap();
            }
            assert!(!subs.join(&name).exists());
            last_name = name;
        }
        let baks: Vec<String> = fs::read_dir(&subs).unwrap().flatten()
            .map(|e| e.file_name().to_string_lossy().to_string())
            .filter(|n| n.starts_with(&format!("{last_name}.bak"))).collect();
        assert_eq!(baks.len(), 2, "{baks:?}");
        let list = list_cached_subtitles(&root);
        assert!(list.is_empty());
        let _ = fs::remove_dir_all(root);
    }

    #[test]
    fn list_cached_subtitles_reports_backup_counts() {
        let root = sandbox();
        let (name, token) = write_sub(&root, "noise");
        commit_ocr_review_changes(&root, &name, &token, vec![delete_change("noise")], 3).unwrap();
        let list = list_cached_subtitles(&root);
        assert_eq!(list.len(), 1);
        assert_eq!(list[0].backup_count, 1);
        assert!(list[0].backup_total_bytes > 0);
        assert_eq!(list[0].backup_duplicate_count, 0);
        let _ = fs::remove_dir_all(root);
    }
}

#[cfg(test)]
mod version_label_tests {
    use super::*;
    use std::time::{Duration, UNIX_EPOCH};

    #[test]
    fn partial_save_preserves_unreferenced_and_sign_evidence() {
        let dir = fixture_dir("evidence-partial");
        let root = crate::ocr::evidence::evidence_root(&dir, "abc");
        fs::create_dir_all(&root).unwrap();
        for index in 0..401 {
            fs::write(root.join(format!("frame-{index}.jpg")), b"fixture").unwrap();
        }
        fs::File::create(root.join("large.jpg")).unwrap().set_len(41 * 1024 * 1024).unwrap();
        let mut bundle: SubtitleBundle = serde_json::from_str(
            r##"{"videoId":"abc","targetLang":"vi","source":"hardsub-ocr","partial":true,"cues":[],"signs":[{"startMs":0,"endMs":1000,"original":"sign","translated":"","xPct":0,"yPct":0,"wPct":10,"hPct":10,"fgHex":"#fff","bgHex":"#000","solidPlate":true,"fontStyle":"normal","reviewStatus":"pending","evidenceFile":"frame-0.jpg"}]}"##,
        ).unwrap();
        save_cached_subtitles(&dir, &mut bundle).unwrap();
        assert_eq!(fs::read_dir(&root).unwrap().count(), 402);
        assert_eq!(bundle.signs[0].evidence_file.as_deref(), Some("frame-0.jpg"));
        bundle.partial = false;
        save_cached_subtitles(&dir, &mut bundle).unwrap();
        assert_eq!(fs::read_dir(&root).unwrap().count(), 402);
    }

    #[test]
    fn cleanup_waits_for_manual_save_and_all_pending_items() {
        let dir = fixture_dir("review-cleanup");
        let file = "abc_vi.json";
        let path = dir.join("subtitles").join(file);
        let root = crate::ocr::evidence::evidence_root(&dir, "abc");
        fs::create_dir_all(&root).unwrap();
        fs::write(root.join("sign.jpg"), b"fixture").unwrap();
        let mut doc = json!({"videoId":"abc", "targetLang":"vi", "source":"hardsub-ocr", "partial":true,
            "cues":[{"startMs":0,"endMs":1000,"original":"text!","translated":"x",
                "ocrReview":{"suggestion":{"kind":"trim","keep":"text","locked":false,"stableFrames":2,"reason":"noise"}}}],
            "signs":[{"startMs":0,"endMs":1000,"original":"sign","translated":"","xPct":0,"yPct":0,"wPct":10,"hPct":10,"fgHex":"#fff","bgHex":"#000","solidPlate":true,"fontStyle":"normal","reviewStatus":"pending","evidenceFile":"sign.jpg"}]});
        fs::write(&path, serde_json::to_vec(&doc).unwrap()).unwrap();
        assert!(!cleanup_reviewed_evidence(&dir, file, "abc").unwrap());
        doc["partial"] = json!(false);
        fs::write(&path, serde_json::to_vec(&doc).unwrap()).unwrap();
        assert!(!cleanup_reviewed_evidence(&dir, file, "abc").unwrap());
        doc["cues"][0]["ocrReview"]["decision"] = json!("kept");
        fs::write(&path, serde_json::to_vec(&doc).unwrap()).unwrap();
        assert!(!cleanup_reviewed_evidence(&dir, file, "abc").unwrap());
        doc["signs"][0]["reviewStatus"] = json!("approved");
        fs::write(&path, serde_json::to_vec(&doc).unwrap()).unwrap();
        assert!(root.join("sign.jpg").is_file());
        let raw_path = raw_cache_path(&dir, "abc");
        fs::write(&raw_path, br#"{"source":"hardsub-ocr","partial":true,"cues":[]}"#).unwrap();
        assert!(!cleanup_reviewed_evidence(&dir, file, "abc").unwrap());
        fs::remove_file(raw_path).unwrap();
        doc["partial"] = json!(true);
        fs::write(dir.join("subtitles/older-version.json"), serde_json::to_vec(&doc).unwrap()).unwrap();
        assert!(!cleanup_reviewed_evidence(&dir, file, "abc").unwrap());
        fs::remove_file(dir.join("subtitles/older-version.json")).unwrap();
        assert!(!cleanup_reviewed_evidence(&dir, file, "different-video").unwrap());
        assert!(root.exists());
        assert!(cleanup_reviewed_evidence(&dir, file, "abc").unwrap());
        assert!(!root.exists());
    }

    #[test]
    fn evidence_delete_and_new_scan_preserve_resume() {
        let dir = fixture_dir("review-reset");
        let root = crate::ocr::evidence::evidence_root(&dir, "abc");
        fs::create_dir_all(&root).unwrap();
        fs::write(root.join("frame.jpg"), b"fixture").unwrap();
        reset_ocr_evidence_for_scan(&dir, "abc", true, true);
        assert!(root.join("frame.jpg").is_file());
        reset_ocr_evidence_for_scan(&dir, "abc", false, true);
        assert!(!root.exists());
        fs::create_dir_all(&root).unwrap();
        fs::write(root.join("frame.jpg"), b"fixture").unwrap();
        write_bundle(&dir, "abc_vi.json", false, 1);
        delete_cached_subtitle(&dir, "abc_vi.json", false).unwrap();
        assert!(!root.exists());
    }

    #[tokio::test]
    async fn missing_evidence_snapshot_does_not_rewrite_subtitle() {
        let dir = fixture_dir("missing-evidence-token");
        let path = dir.join("subtitles/abc_vi.json");
        let identity = uuid::Uuid::new_v4().to_string();
        let doc = json!({"videoId":"abc", "targetLang":"vi", "source":"hardsub-ocr", "signs":[{
            "queueIdentity":uuid::Uuid::new_v4().to_string(),"startMs":2000,"endMs":3000,"original":"sign","translated":"",
            "xPct":0,"yPct":0,"wPct":10,"hPct":10,"fgHex":"#fff","bgHex":"#000","solidPlate":true,"fontStyle":"normal"}], "cues":[{
            "queueIdentity": identity, "startMs":0,"endMs":1000,"original":"text!","translated":"x",
            "ocrReview":{"suggestion":{"kind":"trim","keep":"text","locked":false,"stableFrames":2,"reason":"noise",
            "evidence":{"videoId":"abc","source":"ocr","startMs":0,"endMs":1000,"images":[{"file":"gone.jpg","atMs":100}],"referencedImages":1}}}}]});
        let raw = serde_json::to_vec(&doc).unwrap();
        fs::write(&path, &raw).unwrap();
        let snapshot = get_queue_snapshot(&dir, "abc_vi.json").unwrap();
        assert_eq!(snapshot["bundle"]["cues"][0]["ocrReview"]["suggestion"]["evidence"]["images"], json!([]));
        assert_eq!(fs::read(&path).unwrap(), raw);
        assert_eq!(snapshot["token"], cache_token(&raw));
        assert_eq!(ocr_frame_time(&dir, "abc_vi.json", "abc", "ocr", 0).unwrap(), 500);
        assert_eq!(ocr_frame_time(&dir, "abc_vi.json", "abc", "sign", 0).unwrap(), 2500);
        assert_eq!(ocr_frame_time_at(&dir, "abc_vi.json", "abc", "sign", 0, Some("start")).unwrap(), 2150);
        assert_eq!(ocr_frame_time_at(&dir, "abc_vi.json", "abc", "sign", 0, Some("end")).unwrap(), 2850);
        assert_eq!(ocr_frame_time_at(&dir, "abc_vi.json", "abc", "sign", 0, Some("preview0")).unwrap(), 2000);
        assert_eq!(ocr_frame_time_at(&dir, "abc_vi.json", "abc", "sign", 0, Some("preview2")).unwrap(), 2500);
        assert_eq!(ocr_frame_time_at(&dir, "abc_vi.json", "abc", "sign", 0, Some("preview4")).unwrap(), 2999);
        assert!(ocr_frame_time_at(&dir, "abc_vi.json", "abc", "ocr", 0, Some("preview0")).is_err());
        assert!(ocr_frame_time_at(&dir, "abc_vi.json", "abc", "sign", 0, Some("other")).is_err());
        assert!(ocr_frame_time(&dir, "../abc_vi.json", "abc", "ocr", 0).is_err());
        assert!(ocr_frame_time(&dir, "abc_vi.json", "../abc", "ocr", 0).is_err());
        let video = dir.join("fixture.mp4");
        assert!(Command::new("ffmpeg").args(["-v", "error", "-f", "lavfi", "-i", "color=c=red:s=64x64:d=1", "-c:v", "mpeg4", "-y"]).arg(&video).status().await.unwrap().success());
        let time = ocr_frame_time(&dir, "abc_vi.json", "abc", "ocr", 0).unwrap();
        assert!(crate::ocr::evidence::recover_frame(Path::new("ffmpeg"), &video, time).await.unwrap().starts_with("data:image/jpeg;base64,"));
        assert_eq!(fs::read(&path).unwrap(), raw);
        assert_eq!(get_queue_snapshot(&dir, "abc_vi.json").unwrap()["token"], cache_token(&raw));
    }

    fn fixture_dir(name: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!("ytcs-version-{name}-{}", std::process::id()));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(dir.join("subtitles")).unwrap();
        dir
    }

    fn write_bundle(dir: &Path, file_name: &str, partial: bool, modified_secs: u64) {
        let path = dir.join("subtitles").join(file_name);
        let partial_field = if partial { ",\"partial\":true" } else { "" };
        let raw = format!(
            r#"{{"videoId":"abc","targetLang":"vi","source":"whisper"{partial_field},"cues":[]}}"#
        );
        fs::write(&path, raw).unwrap();
        fs::File::options()
            .write(true)
            .open(&path)
            .unwrap()
            .set_modified(UNIX_EPOCH + Duration::from_secs(modified_secs))
            .unwrap();
    }

    fn find<'a>(list: &'a [SubtitleSummary], file_name: &str) -> &'a SubtitleSummary {
        list.iter().find(|s| s.file_name == file_name).unwrap()
    }

    #[test]
    fn single_version_gets_no_label() {
        let dir = fixture_dir("single");
        write_bundle(&dir, "abc_vi.json", false, 1000);
        let list = list_cached_subtitles(&dir);
        let item = find(&list, "abc_vi.json");
        assert!(!item.is_old_version && !item.is_draft);
        assert!(item
            .updated_at
            .as_deref()
            .and_then(|s| chrono::DateTime::parse_from_rfc3339(s).ok())
            .is_some());
        fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn older_version_is_old_newest_is_normal() {
        let dir = fixture_dir("old");
        write_bundle(&dir, "abc_vi.json", false, 1000);
        write_bundle(&dir, "abc_en.json", false, 2000);
        let list = list_cached_subtitles(&dir);
        let old = find(&list, "abc_vi.json");
        let new = find(&list, "abc_en.json");
        assert!(old.is_old_version && !old.is_draft);
        assert!(!new.is_old_version && !new.is_draft);
        fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn pending_review_is_draft_and_resolved_is_not() {
        let dir = fixture_dir("draft");
        write_bundle(&dir, "abc_vi.json", true, 3000);
        write_bundle(&dir, "abc_en.json", false, 2000);
        let path = dir.join("subtitles/abc_vi.json");
        let mut document: Value = serde_json::from_slice(&fs::read(&path).unwrap()).unwrap();
        document["cues"] = json!([{
            "startMs": 0, "endMs": 1000, "original": "noise subtitle", "translated": "sub",
            "ocrReview": {"suggestion": {"kind": "trim", "keep": "subtitle", "locked": false, "stableFrames": 2, "reason": "noise"}}
        }]);
        fs::write(&path, serde_json::to_vec(&document).unwrap()).unwrap();
        let list = list_cached_subtitles(&dir);
        let draft = find(&list, "abc_vi.json");
        let old = find(&list, "abc_en.json");
        assert!(draft.is_draft && !draft.is_old_version);
        assert!(!old.is_old_version && !old.is_draft);
        document["cues"][0]["ocrReview"]["decision"] = json!("kept");
        fs::write(&path, serde_json::to_vec(&document).unwrap()).unwrap();
        assert!(!find(&list_cached_subtitles(&dir), "abc_vi.json").is_draft);
        document["cues"][0]["ocrReview"]["decision"] = Value::Null;
        fs::write(&path, serde_json::to_vec(&document).unwrap()).unwrap();
        fs::remove_file(dir.join("subtitles/abc_en.json")).unwrap();
        assert!(find(&list_cached_subtitles(&dir), "abc_vi.json").is_draft);
        fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn partial_without_pending_review_is_not_draft() {
        let dir = fixture_dir("partial");
        write_bundle(&dir, "abc_vi.json", true, 3000);
        write_bundle(&dir, "abc_en.json", false, 2000);
        assert!(!find(&list_cached_subtitles(&dir), "abc_vi.json").is_draft);
        fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn b5c_checkpoint_retry_no_duplicate_or_lost_cues() {
        let cue = |start_ms, end_ms, orig: &str, tr: &str| SubtitleCue {
            state: Default::default(), user_edited: false, id: String::new(), version: 0,
            start_ms,
            end_ms,
            original: orig.to_string(),
            translated: tr.to_string(),
            speaker: None,
            ocr_review: None,
        };
        let raw_cues = vec![
            cue(1000, 3000, "First line", ""),
            cue(3500, 6200, "Second line", ""), // extended end_ms at segment boundary
            cue(7000, 9000, "Third line", ""),
            cue(9500, 11000, "Fourth line", ""),
        ];
        // Simulate partial checkpoint containing cues 1 & 2 (with a duplicate of cue 1).
        let mut partial_translated = vec![
            cue(1000, 3000, "First line", "Dòng đầu"),
            cue(1000, 3000, "First line", ""),
            cue(3500, 6000, "Second line", "Dòng hai"),
        ];
        partial_translated[0].state = CueState::Final;
        partial_translated[2].state = CueState::Final;

        let (mut done, pending) = split_pending_cues_from_checkpoint(&raw_cues, &partial_translated);
        assert_eq!(done.len(), 2, "duplicate cue must be collapsed");
        assert_eq!(done[0].translated, "Dòng đầu");
        assert_eq!(done[1].translated, "Dòng hai");
        assert_eq!(pending.len(), 2, "only untranslated cues 3 & 4 remain");
        assert_eq!(pending[0].original, "Third line");
        assert_eq!(pending[1].original, "Fourth line");

        // Simulate retrying translation of remaining cues + merging back.
        for mut c in pending {
            c.translated = format!("TR: {}", c.original);
            done.push(c);
        }
        dedupe_checkpoint_cues(&mut done);
        assert_eq!(done.len(), 4);
        assert_eq!(done[0].translated, "Dòng đầu");
        assert_eq!(done[1].translated, "Dòng hai");
        assert_eq!(done[2].translated, "TR: Third line");
        assert_eq!(done[3].translated, "TR: Fourth line");
    }

    #[test]
    fn session_tmp_dirs_are_isolated_across_concurrent_runs() {
        let base = std::env::temp_dir().join(format!("ytcs-tmp-iso-{}", uuid::Uuid::new_v4()));
        let base_str = base.to_string_lossy().to_string();
        let d1 = resolve_sub_tmp_dir(&base_str, "vidIso123", false);
        let d2 = resolve_sub_tmp_dir(&base_str, "vidIso123", false);
        assert_ne!(d1, d2);
        fs::create_dir_all(&d1).unwrap();
        fs::create_dir_all(&d2).unwrap();
        let marker = d1.join("ocr_video.mp4");
        fs::write(&marker, b"active-session-1").unwrap();
        fs::remove_dir_all(&d2).unwrap();
        assert!(marker.is_file(), "removing run 2 tmp dir must not delete run 1 files");
        let _ = fs::remove_dir_all(&base);
    }

    fn mk_detail_ctx(
        video_id: &str,
        status: &str,
        run_id: Option<&str>,
        resume_id: Option<&str>,
    ) -> TranslationDetailContext {
        TranslationDetailContext {
            job_id: "job_test".to_string(),
            kind: "translate".to_string(),
            status: status.to_string(),
            video_id: Some(video_id.to_string()),
            target_lang: "Vietnamese".to_string(),
            subtitle_decision: None,
            translation_run_id: run_id.map(str::to_owned),
            resume_from_run_id: resume_id.map(str::to_owned),
            ocr_mode: Some("auto".to_string()),
            created_at: "2026-12-22T00:00:00Z".to_string(),
        }
    }

    #[test]
    fn detail_snapshot_stat_cursor_returns_unchanged_and_strips_ocr_review() {
        let dir = fixture_dir("detail-snap");
        let vid = "snapVid1";
        let run_id = "run-live-1";
        let mut raw_cue = SubtitleCue {
            state: CueState::Pending,
            user_edited: false,
            id: "c1".into(),
            version: 1,
            start_ms: 1000,
            end_ms: 3000,
            original: "你好".into(),
            translated: String::new(),
            speaker: Some("M:A".into()),
            ocr_review: Some(OcrReview {
                suggestion: crate::ocr::suggestion::Suggestion {
                    kind: crate::ocr::suggestion::SuggestionKind::Duplicate,
                    keep: None,
                    locked: false,
                    stable_frames: 2,
                    reason: "dup".into(),
                    evidence: None,
                },
                decision: None,
            }),
        };
        let raw_cue_2 = SubtitleCue {
            start_ms: 4000,
            end_ms: 6000,
            original: "世界".into(),
            ocr_review: None,
            ..raw_cue.clone()
        };
        save_raw_cache_full(
            &dir,
            vid,
            "hardsub-ocr",
            Some("apple-vision".into()),
            None,
            &[],
            &[raw_cue.clone(), raw_cue_2],
            true,
            1,
            4,
            None,
            Some(180_000),
            Some(720_000),
            Some(run_id),
        )
        .unwrap();
        raw_cue.translated = "Xin chào".into();
        raw_cue.state = CueState::Final;
        let mut partial_bundle = SubtitleBundle {
            schema_version: 2,
            rev: 1,
            media_fingerprint: String::new(),
            source_fp: String::new(),
            config_fp: String::new(),
            model_version: String::new(),
            prompt_version: String::new(),
            coverage: Vec::new(),
            raw_coverage: Vec::new(),
            ocr_review_history: vec![serde_json::json!({"cue": 1})],
            video_id: vid.to_string(),
            title: "Test".to_string(),
            target_lang: "Vietnamese".to_string(),
            source: "hardsub-ocr".to_string(),
            ocr_engine: Some("apple-vision".to_string()),
            hardsub_box: None,
            partial: true,
            glossary: Default::default(),
            cast: Default::default(),
            speaker_overrides: Default::default(),
            scene_note: String::new(),
            signs: Vec::new(),
            run_id: Some(run_id.to_string()),
            cues: vec![raw_cue],
        };
        save_cached_subtitles(&dir, &mut partial_bundle).unwrap();

        let ctx = mk_detail_ctx(vid, "downloading", Some(run_id), None);
        let first = read_translation_detail_snapshot(
            &dir,
            &ctx,
            &TranslationDetailRequest {
                provisional_cursor: None,
                job_id: "job_test".into(),
                raw_cursor: None,
                bundle_cursor: None,
            },
        )
        .unwrap();
        assert!(!first.unchanged);
        assert_eq!(first.cues.len(), 2);
        assert_eq!(first.cues[0].state, CueState::Final);
        assert_eq!(first.cues[0].translated, "Xin chào");
        assert_eq!(first.cues[1].state, CueState::Pending);
        assert_eq!(first.meta.scanned_ms, 180_000);
        assert_eq!(first.meta.total_duration_ms, Some(720_000));
        let serialized = serde_json::to_string(&first).unwrap();
        assert!(!serialized.contains("ocrReview"));

        let second = read_translation_detail_snapshot(
            &dir,
            &ctx,
            &TranslationDetailRequest {
                provisional_cursor: None,
                job_id: "job_test".into(),
                raw_cursor: Some(first.raw_cursor),
                bundle_cursor: Some(first.bundle_cursor),
            },
        )
        .unwrap();
        assert!(second.unchanged);
        assert!(second.cues.is_empty());
        fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn detail_snapshot_blocks_stale_caches_and_preserves_retranslate_and_retry() {
        let dir = fixture_dir("detail-stale");
        let vid = "staleVid1";
        let old_cue = SubtitleCue {
            state: CueState::Final,
            user_edited: false,
            id: "old1".into(),
            version: 1,
            start_ms: 1000,
            end_ms: 2500,
            original: "旧台词".into(),
            translated: "Lời thoại cũ".into(),
            speaker: None,
            ocr_review: None,
        };
        // 1. Old completed bundle sits on disk while new job is queued/downloading.
        let mut old_bundle = SubtitleBundle {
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
            video_id: vid.to_string(),
            title: "Old".to_string(),
            target_lang: "Vietnamese".to_string(),
            source: "hardsub-ocr".to_string(),
            ocr_engine: Some("apple-vision".to_string()),
            hardsub_box: None,
            partial: false,
            glossary: Default::default(),
            cast: Default::default(),
            speaker_overrides: Default::default(),
            scene_note: String::new(),
            signs: Vec::new(),
            run_id: Some("old-run".to_string()),
            cues: vec![old_cue.clone()],
        };
        save_cached_subtitles(&dir, &mut old_bundle).unwrap();
        let queued_ctx = mk_detail_ctx(vid, "queued", Some("new-run"), None);
        let resp1 = read_translation_detail_snapshot(
            &dir,
            &queued_ctx,
            &TranslationDetailRequest {
                provisional_cursor: None,
                job_id: "job_test".into(),
                raw_cursor: None,
                bundle_cursor: None,
            },
        )
        .unwrap();
        assert!(
            resp1.cues.is_empty(),
            "queued/running job must ignore old completed bundle"
        );
        assert!(resp1.bundle_cursor.starts_with("stale:"));

        // 2. Errored reocr job after .bak restore must also ignore old completed bundle.
        let err_ctx = mk_detail_ctx(vid, "error", Some("new-run"), None);
        let resp2 = read_translation_detail_snapshot(
            &dir,
            &err_ctx,
            &TranslationDetailRequest {
                provisional_cursor: None,
                job_id: "job_test".into(),
                raw_cursor: None,
                bundle_cursor: None,
            },
        )
        .unwrap();
        assert!(
            resp2.cues.is_empty(),
            "errored job must not show restored .bak completed bundle"
        );

        // 3. Leftover OCR raw cache when new job forces Whisper must be rejected.
        save_raw_cache_full(
            &dir,
            vid,
            "hardsub-ocr",
            Some("apple-vision".into()),
            None,
            &[],
            &[old_cue.clone()],
            true,
            1,
            3,
            None,
            Some(10_000),
            Some(30_000),
            Some("new-run"),
        )
        .unwrap();
        write_source_override(&dir, vid, "whisper");
        let resp3 = read_translation_detail_snapshot(
            &dir,
            &queued_ctx,
            &TranslationDetailRequest {
                provisional_cursor: None,
                job_id: "job_test".into(),
                raw_cursor: None,
                bundle_cursor: None,
            },
        )
        .unwrap();
        assert!(
            resp3.cues.is_empty(),
            "source_override=whisper must reject hardsub-ocr raw cache"
        );
        let _ = fs::remove_file(source_override_path(&dir, vid));

        // 4. Retranslate seeds raw cache with seed_run_id -> shows raw cues with Pending state.
        let file_name = cache_path(&dir, vid, "Vietnamese")
            .file_name()
            .unwrap()
            .to_string_lossy()
            .to_string();
        let (_, _, seed_run_id) =
            prepare_retranslate_from_cache_with_run_id(&dir, &file_name).unwrap();
        let retran_ctx = mk_detail_ctx(vid, "downloading", Some(&seed_run_id), None);
        let resp4 = read_translation_detail_snapshot(
            &dir,
            &retran_ctx,
            &TranslationDetailRequest {
                provisional_cursor: None,
                job_id: "job_test".into(),
                raw_cursor: None,
                bundle_cursor: None,
            },
        )
        .unwrap();
        assert_eq!(resp4.cues.len(), 1);
        assert_eq!(resp4.cues[0].state, CueState::Pending);
        assert!(resp4.cues[0].translated.is_empty());

        // 5. Retry preserves resume_from_run_id checkpoint.
        let retry_ctx = mk_detail_ctx(vid, "downloading", Some("retry-run"), Some(&seed_run_id));
        let resp5 = read_translation_detail_snapshot(
            &dir,
            &retry_ctx,
            &TranslationDetailRequest {
                provisional_cursor: None,
                job_id: "job_test".into(),
                raw_cursor: None,
                bundle_cursor: None,
            },
        )
        .unwrap();
        assert_eq!(resp5.cues.len(), 1);
        fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn raw_cache_deserializes_legacy_json_without_scanned_ms_or_run_id() {
        let legacy = serde_json::json!({
            "source": "whisper",
            "partial": true,
            "completed_chunks": 1,
            "total_chunks": 2,
            "cues": [{
                "startMs": 0,
                "endMs": 2000,
                "original": "Hello",
                "translated": ""
            }]
        });
        let parsed: RawCuesCache = serde_json::from_value(legacy).unwrap();
        assert_eq!(parsed.scanned_ms, None);
        assert_eq!(parsed.total_duration_ms, None);
        assert_eq!(parsed.run_id, None);
        assert_eq!(parsed.cues.len(), 1);
    }

    #[test]
    fn active_batch_guard_tracks_translating_cues_and_clears_on_drop() {
        let dir = std::env::temp_dir().join(format!("ytcs-active-batch-{}", uuid::Uuid::new_v4()));
        fs::create_dir_all(&dir).unwrap();
        let vid = "vid_active_batch";
        let c1 = SubtitleCue {
            start_ms: 1000,
            end_ms: 2000,
            original: "Line 1".into(),
            translated: String::new(),
            state: CueState::Pending,
            user_edited: false,
            id: String::new(),
            version: 0,
            speaker: None,
            ocr_review: None,
        };
        let c2 = SubtitleCue {
            start_ms: 3000,
            end_ms: 4000,
            original: "Line 2".into(),
            translated: String::new(),
            state: CueState::Pending,
            user_edited: false,
            id: String::new(),
            version: 0,
            speaker: None,
            ocr_review: None,
        };
        save_raw_cache_full(
            &dir,
            vid,
            "hardsub-ocr",
            None,
            None,
            &[],
            &[c1.clone(), c2.clone()],
            true,
            1,
            2,
            None,
            Some(4000),
            Some(8000),
            Some("run-a"),
        )
        .unwrap();

        let ctx_a = TranslationDetailContext {
            job_id: "job_a".into(),
            kind: "translate".into(),
            status: "downloading".into(),
            video_id: Some(vid.into()),
            target_lang: "Vietnamese".into(),
            subtitle_decision: None,
            translation_run_id: Some("run-a".into()),
            resume_from_run_id: None,
            ocr_mode: None,
            created_at: "2026-12-23T00:00:00Z".into(),
        };

        {
            let _guard = register_active_batch(vid, "Vietnamese", Some("run-a"), &[c2.clone()]);
            let snap1 = read_translation_detail_snapshot(
                &dir,
                &ctx_a,
                &TranslationDetailRequest {
                    provisional_cursor: None,
                    job_id: "job_a".into(),
                    raw_cursor: None,
                    bundle_cursor: None,
                },
            )
            .unwrap();
            assert!(!snap1.unchanged);
            assert!(snap1.bundle_cursor.contains("@b"));
            assert_eq!(snap1.meta.translating_cue_count, 1);
            assert_eq!(snap1.meta.active_batch_start_idx, Some(2));
            assert_eq!(snap1.meta.active_batch_end_idx, Some(2));
            assert!(!snap1.cues[0].translating);
            assert!(snap1.cues[1].translating);

            // Same cursors while same batch is active -> unchanged: true.
            let snap2 = read_translation_detail_snapshot(
                &dir,
                &ctx_a,
                &TranslationDetailRequest {
                    provisional_cursor: None,
                    job_id: "job_a".into(),
                    raw_cursor: Some(snap1.raw_cursor.clone()),
                    bundle_cursor: Some(snap1.bundle_cursor.clone()),
                },
            )
            .unwrap();
            assert!(snap2.unchanged);

            _guard.update(vec![(0, "Xin chào".into())]);
            let delta = read_translation_detail_snapshot(
                &dir, &ctx_a,
                &TranslationDetailRequest {
                    job_id: "job_a".into(),
                    raw_cursor: Some(snap1.raw_cursor.clone()),
                    bundle_cursor: Some(snap1.bundle_cursor.clone()),
                    provisional_cursor: Some(snap1.provisional_cursor.clone()),
                },
            ).unwrap();
            assert!(!delta.unchanged);
            assert!(delta.provisional_only && delta.cues.is_empty() && delta.signs.is_empty());
            assert_eq!(delta.provisional[0].translated, "Xin chào");
            assert_eq!(delta.provisional[0].start_ms, 3000);

            let replacement = register_active_batch(vid, "Vietnamese", Some("run-a"), &[c2.clone()]);
            _guard.update(vec![(0, "stale".into())]);
            assert!(ACTIVE_TRANSLATE_BATCHES.lock().unwrap().get(&replacement.key).unwrap().provisional.is_empty());
            drop(replacement);

            // Terminal status must NOT show translating cues.
            let mut done_ctx = ctx_a.clone();
            done_ctx.status = "done".into();
            let snap_done = read_translation_detail_snapshot(
                &dir,
                &done_ctx,
                &TranslationDetailRequest {
                    provisional_cursor: None,
                    job_id: "job_a".into(),
                    raw_cursor: None,
                    bundle_cursor: None,
                },
            )
            .unwrap();
            assert_eq!(snap_done.meta.translating_cue_count, 0);
            assert!(snap_done.cues.iter().all(|c| !c.translating));
        }

        // Guard dropped -> batch cleared and bundle_cursor returns to "none".
        let snap_after = read_translation_detail_snapshot(
            &dir,
            &ctx_a,
            &TranslationDetailRequest {
                provisional_cursor: None,
                job_id: "job_a".into(),
                raw_cursor: None,
                bundle_cursor: None,
            },
        )
        .unwrap();
        assert_eq!(snap_after.bundle_cursor, "none");
        assert_eq!(snap_after.meta.translating_cue_count, 0);
        assert!(snap_after.cues.iter().all(|c| !c.translating));

        fs::remove_dir_all(dir).unwrap();
    }
}
