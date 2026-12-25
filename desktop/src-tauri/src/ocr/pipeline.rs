use crate::config::AppConfig;
use crate::ocr::signs::{
    extract_frame_signs, extract_frame_signs_full, is_bottom_dialogue_box, merge_sign_frames,
    merge_sign_frames_with_options, FrameSignCandidate,
};
use crate::ocr::{create_ocr_backend, HardsubBox, LockedRoiInfo, OcrBackend, OcrTextBox, SignCue};
use crate::tools::find_binary;
use crate::translate::{lang_key, SubtitleCue};
use std::collections::HashMap;
use std::fs;
use std::path::{Path, PathBuf};
use tokio::process::Command;

pub struct OcrVideoSession {
    pub video_path: PathBuf,
    pub video_id: String,
    pub engine_name: String,
    pub locked_roi: LockedRoiInfo,
    /// `(start_sec, len_sec)` — Segment 0 is a fast 180s (3-min) opening chunk on long videos!
    pub segments: Vec<(f64, f64)>,
    pub duration_ms: Option<u64>,
    pub probe_has_target_hardsub: bool,
    pub probe_has_han: bool,
}

/// Builds segment slices `(start_sec, duration_sec)`.
/// For videos longer than 5 minutes, Segment 0 is a short 3-minute (`180s`) slice so translated
/// subtitles & character nameplates appear on YouTube within ~12–15s, followed by 10-minute slices.
pub fn build_segment_plan(dur_sec: f64) -> Vec<(f64, f64)> {
    let total = dur_sec.max(1.0);
    if total <= 300.0 {
        return vec![(0.0, total.ceil())];
    }
    let mut plan = Vec::new();
    let first = 180.0f64.min(total);
    plan.push((0.0, first));
    let mut cur = first;
    let std_seg = 600.0f64;
    while cur < total - 0.5 {
        let rem = total - cur;
        // Merge tiny trailing remainder (<90s) into the last segment
        let len = if rem <= std_seg + 90.0 {
            rem.ceil()
        } else {
            std_seg
        };
        plan.push((cur, len));
        cur += len;
    }
    plan
}

pub fn normalize_ocr_text(s: &str) -> String {
    s.chars()
        .filter(|c| !c.is_whitespace() && !matches!(c, '·' | '•' | '-' | '_' | '~' | '|'))
        .collect::<String>()
        .to_lowercase()
}

pub fn is_noise_or_watermark_token(norm: &str) -> bool {
    if norm.is_empty() {
        return true;
    }
    if norm
        .chars()
        .all(|c| c.is_ascii_digit() || matches!(c, ':' | '/' | '.' | '%' | '+'))
    {
        return true;
    }
    let lower = norm.to_lowercase();
    if lower.starts_with('@')
        || lower.contains("http://")
        || lower.contains("https://")
        || lower.contains("www.")
        || lower.contains("抖音")
        || lower.contains("快手")
        || lower.contains("bilibili")
        || lower.contains("youtube")
        || lower.contains("subscribe")
    {
        return true;
    }
    false
}

/// Normalized character similarity `[0.0..1.0]` using Levenshtein edit distance on `char`s.
pub fn char_similarity(a: &str, b: &str) -> f32 {
    let na: Vec<char> = normalize_ocr_text(a).chars().collect();
    let nb: Vec<char> = normalize_ocr_text(b).chars().collect();
    if na.is_empty() && nb.is_empty() {
        return 1.0;
    }
    if na.is_empty() || nb.is_empty() {
        return 0.0;
    }
    if na == nb {
        return 1.0;
    }
    let max_len = na.len().max(nb.len());
    let mut prev: Vec<usize> = (0..=nb.len()).collect();
    let mut curr = vec![0usize; nb.len() + 1];
    for (i, &ca) in na.iter().enumerate() {
        curr[0] = i + 1;
        for (j, &cb) in nb.iter().enumerate() {
            let cost = usize::from(ca != cb);
            curr[j + 1] = (prev[j + 1] + 1).min(curr[j] + 1).min(prev[j] + cost);
        }
        std::mem::swap(&mut prev, &mut curr);
    }
    let dist = prev[nb.len()];
    (1.0 - (dist as f32 / max_len as f32)).clamp(0.0, 1.0)
}

/// Computes `(rgb_max_channel_mad, center_spike_ratio)` across the middle 72% horizontal band.
/// - `rgb_max_channel_mad` catches full-line changes and any font color (white, yellow, cyan, red...).
/// - `center_spike_ratio` catches short 2-4 char lines appearing on a completely static background.
pub fn compute_center_diff_metrics(a: &[u8], b: &[u8], width: u32, height: u32) -> (f32, f32) {
    if a.len() != b.len() || width < 8 || height < 4 {
        return (255.0, 1.0);
    }
    let w = width as usize;
    let h = height as usize;
    let x_start = w * 14 / 100;
    let x_end = w * 86 / 100;
    let cx_start = w * 30 / 100;
    let cx_end = w * 70 / 100;
    let cy_start = h * 18 / 100;
    let cy_end = h * 82 / 100;
    let step_y = (h / 28).max(1);
    let step_x = ((x_end.saturating_sub(x_start)) / 72).max(1);

    let mut diff_sum = 0u64;
    let mut samples = 0u64;
    let mut center_spikes = 0u64;
    let mut center_samples = 0u64;

    let mut y = 0usize;
    while y < h {
        let in_cy = y >= cy_start && y <= cy_end;
        let mut x = x_start;
        while x < x_end {
            let idx = (y * w + x) * 3;
            if idx + 2 < a.len() {
                let dr = (a[idx] as i32 - b[idx] as i32).unsigned_abs();
                let dg = (a[idx + 1] as i32 - b[idx + 1] as i32).unsigned_abs();
                let db = (a[idx + 2] as i32 - b[idx + 2] as i32).unsigned_abs();
                let max_ch = dr.max(dg).max(db) as u64;
                diff_sum += max_ch;
                samples += 1;
                if in_cy && x >= cx_start && x <= cx_end {
                    center_samples += 1;
                    if max_ch >= 20 {
                        center_spikes += 1;
                    }
                }
            }
            x += step_x;
        }
        y += step_y;
    }
    let mad = if samples == 0 {
        255.0
    } else {
        (diff_sum as f32) / (samples as f32)
    };
    let spike_ratio = if center_samples == 0 {
        1.0
    } else {
        (center_spikes as f32) / (center_samples as f32)
    };
    (mad, spike_ratio)
}

/// Computes a 4x3 tile-aware diff `(global_mad, max_tile_spike_ratio, is_scene_cut)` across `x: 3%..97%, y: 3%..86%`.
pub fn compute_scene_grid_diff(a: &[u8], b: &[u8], width: u32, height: u32) -> (f32, f32, bool) {
    if a.len() != b.len() || width < 16 || height < 12 {
        return (255.0, 1.0, true);
    }
    let w = width as usize;
    let h = height as usize;
    let x0 = w * 3 / 100;
    let x1 = (w * 97 / 100).max(x0 + 1);
    let y0 = h * 3 / 100;
    let y1 = (h * 86 / 100).max(y0 + 1);
    let step_x = ((x1 - x0) / 80).max(1);
    let step_y = ((y1 - y0) / 42).max(1);

    let mut tile_spikes = [0u32; 12];
    let mut tile_totals = [0u32; 12];
    let mut diff_sum = 0u64;
    let mut total_samples = 0u64;

    let mut y = y0;
    while y < y1 {
        let ty = (((y - y0) * 3) / (y1 - y0)).min(2);
        let mut x = x0;
        while x < x1 {
            let tx = (((x - x0) * 4) / (x1 - x0)).min(3);
            let idx = (y * w + x) * 3;
            if idx + 2 < a.len() {
                let dr = (a[idx] as i32 - b[idx] as i32).unsigned_abs();
                let dg = (a[idx + 1] as i32 - b[idx + 1] as i32).unsigned_abs();
                let db = (a[idx + 2] as i32 - b[idx + 2] as i32).unsigned_abs();
                let max_ch = dr.max(dg).max(db);
                diff_sum += max_ch as u64;
                total_samples += 1;
                let ti = ty * 4 + tx;
                tile_totals[ti] += 1;
                if max_ch >= 22 {
                    tile_spikes[ti] += 1;
                }
            }
            x += step_x;
        }
        y += step_y;
    }

    let global_mad = if total_samples == 0 {
        255.0
    } else {
        diff_sum as f32 / total_samples as f32
    };
    let mut max_tile_spike = 0.0f32;
    let mut strong_tiles = 0usize;
    for i in 0..12 {
        if tile_totals[i] > 0 {
            let ratio = tile_spikes[i] as f32 / tile_totals[i] as f32;
            max_tile_spike = max_tile_spike.max(ratio);
            if ratio >= 0.15 {
                strong_tiles += 1;
            }
        }
    }
    let is_scene_cut = global_mad >= 24.0 || strong_tiles >= 5;
    (global_mad, max_tile_spike, is_scene_cut)
}

#[cfg(test)]
static TRACE_SIGN_CALLS: std::sync::atomic::AtomicUsize = std::sync::atomic::AtomicUsize::new(0);
#[cfg(test)]
static TRACE_EXTRA_CALLS: std::sync::atomic::AtomicUsize = std::sync::atomic::AtomicUsize::new(0);
#[cfg(test)]
static TRACE_DETECT_US: std::sync::atomic::AtomicUsize = std::sync::atomic::AtomicUsize::new(0);
#[cfg(test)]
static TRACE_VERTICAL_OCR_US: std::sync::atomic::AtomicUsize = std::sync::atomic::AtomicUsize::new(0);

fn append_distinct_signs(existing: &mut Vec<FrameSignCandidate>, candidates: Vec<FrameSignCandidate>) {
    for cand in candidates {
        if !existing.iter().any(|other| other.text == cand.text && (other.x - cand.x).abs() < cand.w * 0.5 && (other.y - cand.y).abs() < cand.h * 0.5) {
            existing.push(cand);
        }
    }
}

fn micro_crop_zoom_boxes(
    backend: &mut dyn OcrBackend,
    raw: &[u8],
    w: u32,
    h: u32,
    lang_hint: &str,
    dialogue_band_top: f32,
    boxes: &mut [OcrTextBox],
) {
    let Some(img) = image::RgbImage::from_raw(w, h, raw.to_vec()) else {
        return;
    };
    let mut upgraded = 0usize;
    for b in boxes.iter_mut() {
        if upgraded >= 3 {
            break;
        }
        if is_bottom_dialogue_box(b, dialogue_band_top)
            || !(0.25..0.60).contains(&b.confidence)
            || !(0.015..0.25).contains(&b.height)
        {
            continue;
        }
        let norm = normalize_ocr_text(&b.text);
        if norm.chars().count() < 2 || is_noise_or_watermark_token(&norm) {
            continue;
        }

        let bw_px = b.width * w as f32;
        let bh_px = b.height * h as f32;
        let is_vertical = bh_px > bw_px * 1.6;
        let pad_x = if is_vertical {
            (bw_px * 0.50).max(20.0)
        } else {
            (bw_px * 0.28).max(12.0)
        };
        let pad_y = (bh_px * 0.28).max(12.0);
        let rx = (b.x * w as f32 - pad_x).max(0.0).floor() as u32;
        let ry = (b.y * h as f32 - pad_y).max(0.0).floor() as u32;
        let rw = ((bw_px + pad_x * 2.0).ceil() as u32).min(w.saturating_sub(rx));
        let rh = ((bh_px + pad_y * 2.0).ceil() as u32).min(h.saturating_sub(ry));
        if rw < 8 || rh < 8 {
            continue;
        }

        let crop = image::imageops::crop_imm(&img, rx, ry, rw, rh).to_image();
        let up_w = ((rw as f32 * 2.5).round() as u32).clamp(16, 1280);
        let up_h = ((rh as f32 * 2.5).round() as u32).clamp(16, 1280);
        let zoomed = image::imageops::resize(&crop, up_w, up_h, image::imageops::FilterType::Triangle);
        upgraded += 1;

        #[cfg(test)]
        TRACE_EXTRA_CALLS.fetch_add(1, std::sync::atomic::Ordering::Relaxed);
        if let Ok(z_boxes) = backend.recognize_image(zoomed.as_raw(), up_w, up_h, lang_hint) {
            if let Some(best) = z_boxes
                .into_iter()
                .filter(|z| {
                    let zn = normalize_ocr_text(&z.text);
                    !zn.is_empty() && !is_noise_or_watermark_token(&zn)
                })
                .max_by(|a, c| {
                    (a.confidence * (a.text.chars().count() as f32).sqrt())
                        .partial_cmp(&(c.confidence * (c.text.chars().count() as f32).sqrt()))
                        .unwrap_or(std::cmp::Ordering::Equal)
                })
            {
                if best.confidence > b.confidence {
                    b.text = best.text;
                    b.confidence = best.confidence;
                }
            }
        }
    }
}

/// Parses video `(duration_ms, width, height)` directly from `ffmpeg -hide_banner -i <video>` stderr
/// so we never require a separate `ffprobe` binary on Windows/Linux/macOS.
pub fn parse_ffmpeg_probe_stderr(stderr: &str) -> (u64, u32, u32) {
    let mut duration_ms = 0u64;
    let mut width = 0u32;
    let mut height = 0u32;

    for line in stderr.lines() {
        let trimmed = line.trim();
        if duration_ms == 0 {
            if let Some(idx) = trimmed.find("Duration:") {
                let rest = trimmed[idx + 9..].trim();
                let time_part = rest.split(',').next().unwrap_or("").trim();
                let parts: Vec<&str> = time_part.split(':').collect();
                if parts.len() == 3 {
                    let h: f64 = parts[0].parse().unwrap_or(0.0);
                    let m: f64 = parts[1].parse().unwrap_or(0.0);
                    let s: f64 = parts[2].parse().unwrap_or(0.0);
                    duration_ms = ((h * 3600.0 + m * 60.0 + s) * 1000.0).round() as u64;
                }
            }
        }
        if width == 0 && trimmed.contains("Video:") {
            for token in trimmed.split(|c: char| c == ',' || c.is_whitespace()) {
                if let Some((w_str, h_str)) = token.split_once('x') {
                    let w_clean = w_str.trim_matches(|c: char| !c.is_ascii_digit());
                    let h_clean = h_str
                        .split(|c: char| !c.is_ascii_digit())
                        .next()
                        .unwrap_or("");
                    if let (Ok(w), Ok(h)) = (w_clean.parse::<u32>(), h_clean.parse::<u32>()) {
                        if (120..=7680).contains(&w) && (120..=7680).contains(&h) {
                            width = w;
                            height = h;
                            break;
                        }
                    }
                }
            }
        }
    }

    if width == 0 || height == 0 {
        (duration_ms, 640, 360)
    } else {
        (duration_ms, width, height)
    }
}

fn default_probe_band(region_cfg: &str, width: u32, height: u32) -> (f32, f32) {
    match region_cfg {
        "bottom" => (0.72, 0.26),
        "shorts" => (0.56, 0.37),
        _ => {
            if height > width {
                (0.55, 0.38)
            } else {
                (0.66, 0.32)
            }
        }
    }
}

/// Converts per-frame ROI OCR boxes (`4 fps` = `250ms` per frame) into deduplicated `SubtitleCue`s,
/// filtering static watermarks and merging fade-in/fade-out partial reads.
#[cfg(test)]
pub fn merge_roi_frames_into_cues(
    timed_boxes: &[(u64, Vec<OcrTextBox>)],
    frame_step_ms: u64,
) -> Vec<SubtitleCue> {
    merge_roi_frames_into_cues_for_target(timed_boxes, frame_step_ms, None, false)
}

fn needs_han_retry(boxes: &[OcrTextBox]) -> bool {
    boxes.iter().all(|item| crate::ocr::suggestion::han_count(&item.text) == 0)
        && boxes.iter().any(|item| item.text.chars().any(|ch| ch.is_ascii_alphabetic()))
}

fn recover_han_dialogue(boxes: Vec<OcrTextBox>, roi: LockedRoiInfo) -> Vec<OcrTextBox> {
    if roi.height <= 0.0 { return Vec::new(); }
    boxes.into_iter().filter_map(|mut item| {
        if item.confidence < 0.6 || crate::ocr::suggestion::han_count(&item.text) < 2
            || !(0.25..=0.75).contains(&item.center_x())
            || !(roi.y_top..=roi.y_top + roi.height).contains(&item.center_y()) {
            return None;
        }
        let bottom = ((item.y + item.height - roi.y_top) / roi.height).clamp(0.0, 1.0);
        item.y = ((item.y - roi.y_top) / roi.height).clamp(0.0, 1.0);
        item.height = bottom - item.y;
        (item.height > 0.0).then_some(item)
    }).collect()
}

fn retry_han_frames<F>(frames: &mut [(u64, Vec<OcrTextBox>)], sources: &[usize], roi: LockedRoiInfo, mut recognize: F)
where F: FnMut(usize) -> Option<Vec<OcrTextBox>> {
    for index in 0..frames.len() {
        let source = sources[index];
        if source < index {
            frames[index].1 = frames[source].1.clone();
        } else if needs_han_retry(&frames[index].1) {
            if let Some(boxes) = recognize(index) {
                frames[index].1.extend(recover_han_dialogue(boxes, roi));
            }
        }
    }
}

/// Same as `merge_roi_frames_into_cues`, with optional dual-hardsub filtering: when a frame contains
/// both a distinctive `target_lang` dialogue line and a foreign line (e.g. Vietnamese above Chinese),
/// drop the foreign line so they are never concatenated together.
pub fn merge_roi_frames_into_cues_for_target(
    timed_boxes: &[(u64, Vec<OcrTextBox>)],
    frame_step_ms: u64,
    target_lang: Option<&str>,
    prefer_target_line: bool,
) -> Vec<SubtitleCue> {
    if timed_boxes.is_empty() {
        return Vec::new();
    }

    let mut frame_lines: Vec<(u64, String, f32)> = Vec::with_capacity(timed_boxes.len());
    let mut norm_counts: HashMap<String, usize> = HashMap::new();
    let mut non_empty_frames = 0usize;

    for (ts_ms, boxes) in timed_boxes {
        let mut valid: Vec<&OcrTextBox> = boxes
            .iter()
            .filter(|b| {
                let cx = b.center_x();
                let norm = normalize_ocr_text(&b.text);
                b.confidence >= 0.45
                    && (0.16..=0.84).contains(&cx)
                    && !norm.is_empty()
                    && !is_noise_or_watermark_token(&norm)
            })
            .collect();

        if prefer_target_line {
            if let Some(t_lang) = target_lang {
                if valid
                    .iter()
                    .any(|b| is_distinctive_target_text(&b.text, t_lang))
                {
                    valid.retain(|b| !is_foreign_text_for_target(&b.text, t_lang));
                }
            }
        }

        if valid.is_empty() {
            frame_lines.push((*ts_ms, String::new(), 0.0));
            continue;
        }

        // Prioritize the primary centered subtitle line so background paper/table text in ROI
        // cannot crowd out the actual dialogue line.
        if valid.len() > 1 {
            let score_box = |b: &OcrTextBox| -> f32 {
                let center_w = (1.0 - (b.center_x() - 0.5).abs() * 1.4).max(0.2);
                let len_w = (b.text.chars().count().min(16) as f32).sqrt().max(1.0);
                b.height * b.confidence * center_w * len_w
            };
            let primary = valid
                .iter()
                .copied()
                .max_by(|a, b| {
                    score_box(a)
                        .partial_cmp(&score_box(b))
                        .unwrap_or(std::cmp::Ordering::Equal)
                })
                .unwrap();
            let anchor_y = primary.center_y();
            let anchor_h = primary.height.max(0.05);
            let character_width = primary.width / crate::ocr::suggestion::han_count(&primary.text).max(1) as f32;
            valid.retain(|b| {
                std::ptr::eq(*b, primary)
                    || (!(crate::ocr::suggestion::han_count(&primary.text) >= 2
                        && crate::ocr::suggestion::han_count(&b.text) == 0
                        && b.text.chars().any(|ch| ch.is_ascii_alphabetic())
                        && b.text.chars().all(|ch| ch.is_ascii())
                        && (b.x > primary.x + primary.width + character_width
                            || primary.x > b.x + b.width + character_width))
                        && !(primary.confidence >= 0.74
                        && b.height <= primary.height * 0.8
                        && b.width <= primary.width * 0.5
                        && b.y + b.height > primary.y + primary.height + primary.height * 0.3
                        && (b.x + b.width).min(primary.x + primary.width) - b.x.max(primary.x)
                            >= b.width * 0.5
                        && (b.y + b.height).min(primary.y + primary.height) - b.y.max(primary.y)
                            >= b.height * 0.1)
                        && (b.center_y() - anchor_y).abs() <= anchor_h * 2.0
                        && b.height >= anchor_h * 0.55
                        && ((b.center_y() - anchor_y).abs() <= anchor_h
                            || b.height >= anchor_h * 0.75))
            });
        }

        valid.sort_by(|a, b| {
            a.y.partial_cmp(&b.y)
                .unwrap_or(std::cmp::Ordering::Equal)
                .then_with(|| a.x.partial_cmp(&b.x).unwrap_or(std::cmp::Ordering::Equal))
        });
        valid.truncate(2);

        let text = valid
            .iter()
            .map(|b| b.text.trim())
            .filter(|s| !s.is_empty())
            .collect::<Vec<_>>()
            .join(" ");
        let avg_conf = valid.iter().map(|b| b.confidence).sum::<f32>() / (valid.len() as f32);
        let norm = normalize_ocr_text(&text);
        if !norm.is_empty() {
            non_empty_frames += 1;
            *norm_counts.entry(norm).or_insert(0) += 1;
        }
        frame_lines.push((*ts_ms, text, avg_conf));
    }

    let watermark_limit = if non_empty_frames >= 24 {
        ((non_empty_frames as f32) * 0.35).ceil() as usize
    } else {
        usize::MAX
    };

    for (_, text, conf) in frame_lines.iter_mut() {
        if !text.is_empty() {
            let norm = normalize_ocr_text(text);
            if norm_counts.get(&norm).copied().unwrap_or(0) > watermark_limit {
                text.clear();
                *conf = 0.0;
            }
        }
    }

    if frame_lines.len() >= 3 {
        for i in 1..(frame_lines.len() - 1) {
            if (frame_lines[i].1.is_empty()
                || (crate::ocr::suggestion::han_count(&frame_lines[i].1) == 0
                    && frame_lines[i].1.chars().any(|ch| ch.is_ascii_alphabetic())
                    && crate::ocr::suggestion::han_count(&frame_lines[i - 1].1) >= 2
                    && crate::ocr::suggestion::han_count(&frame_lines[i + 1].1) >= 2))
                && !frame_lines[i - 1].1.is_empty()
                && !frame_lines[i + 1].1.is_empty()
                && char_similarity(&frame_lines[i - 1].1, &frame_lines[i + 1].1) >= 0.85
            {
                frame_lines[i].1 = frame_lines[i - 1].1.clone();
                frame_lines[i].2 = frame_lines[i - 1].2;
            }
        }
    }

    struct ActiveCue {
        start_ms: u64,
        end_ms: u64,
        best_text: String,
        best_score: f32,
        best_conf: f32,
        frame_count: usize,
    }

    let mut cues: Vec<SubtitleCue> = Vec::new();
    let mut cur: Option<ActiveCue> = None;

    for (ts_ms, text, conf) in frame_lines {
        if text.is_empty() {
            if let Some(fin) = cur.take() {
                if fin.frame_count >= 2 || fin.best_conf >= 0.74 {
                    cues.push(SubtitleCue {
                        state: Default::default(), user_edited: false, id: String::new(), version: 0,
                        start_ms: fin.start_ms,
                        end_ms: fin.end_ms,
                        original: fin.best_text,
                        translated: String::new(),
                        speaker: None,
                        ocr_review: None,
                    });
                }
            }
            continue;
        }

        let cand_score = conf * (text.chars().count().max(1) as f32).sqrt();
        if let Some(ref mut active) = cur {
            let sim = char_similarity(&active.best_text, &text);
            let na = normalize_ocr_text(&active.best_text);
            let nb = normalize_ocr_text(&text);
            let min_chars = na.chars().count().min(nb.chars().count());
            let same_script = (crate::ocr::suggestion::han_count(&na) > 0)
                == (crate::ocr::suggestion::han_count(&nb) > 0);
            let fade_substr = same_script && (na.contains(&nb) || nb.contains(&na)) && min_chars >= 2;

            if ts_ms <= active.end_ms && same_script && (sim >= 0.78 || fade_substr) {
                active.end_ms = ts_ms + frame_step_ms;
                active.frame_count += 1;
                if (fade_substr && nb.chars().count() > na.chars().count())
                    || ((!fade_substr || na == nb) && cand_score > active.best_score)
                {
                    active.best_score = cand_score;
                    active.best_text = text;
                    active.best_conf = conf;
                }
                continue;
            }

            let finished = cur.take().unwrap();
            if finished.frame_count >= 2 || finished.best_conf >= 0.74 {
                cues.push(SubtitleCue {
                    state: Default::default(), user_edited: false, id: String::new(), version: 0,
                    start_ms: finished.start_ms,
                    end_ms: finished.end_ms.min(ts_ms),
                    original: finished.best_text,
                    translated: String::new(),
                    speaker: None,
                    ocr_review: None,
                });
            }
        }

        cur = Some(ActiveCue {
            start_ms: ts_ms,
            end_ms: ts_ms + frame_step_ms,
            best_text: text,
            best_score: cand_score,
            best_conf: conf,
            frame_count: 1,
        });
    }

    if let Some(fin) = cur {
        if fin.frame_count >= 2 || fin.best_conf >= 0.74 {
            cues.push(SubtitleCue {
                state: Default::default(), user_edited: false, id: String::new(), version: 0,
                start_ms: fin.start_ms,
                end_ms: fin.end_ms,
                original: fin.best_text,
                translated: String::new(),
                speaker: None,
                ocr_review: None,
            });
        }
    }

    let mut merged: Vec<SubtitleCue> = Vec::with_capacity(cues.len());
    for cue in cues {
        if let Some(prev) = merged.last_mut() {
            let min_len = normalize_ocr_text(&prev.original)
                .chars()
                .count()
                .min(normalize_ocr_text(&cue.original).chars().count());
            let same_cue = (crate::ocr::suggestion::han_count(&prev.original) > 0)
                == (crate::ocr::suggestion::han_count(&cue.original) > 0)
                && (char_similarity(&prev.original, &cue.original) >= 0.85
                    || (min_len >= 4 && char_bag_overlap(&prev.original, &cue.original) >= 0.72));
            let mut gap_evidence = false;
            let mut gap_clear = true;
            let mut gap_frames = 0;
            let mut empty_frames = 0;
            if cue.start_ms > prev.end_ms
                && cue.start_ms - prev.end_ms <= 1000
                && normalize_ocr_text(&prev.original) == normalize_ocr_text(&cue.original)
            {
                for (ts, boxes) in timed_boxes
                    .iter()
                    .filter(|(ts, _)| *ts >= prev.end_ms && *ts < cue.start_ms)
                {
                    gap_clear &= *ts == prev.end_ms + gap_frames * frame_step_ms;
                    gap_frames += 1;
                    let mut frame_evidence = false;
                    for b in boxes
                        .iter()
                        .filter(|b| (0.16..=0.84).contains(&b.center_x()))
                    {
                        let norm = normalize_ocr_text(&b.text);
                        if norm.is_empty() || is_noise_or_watermark_token(&norm) {
                            continue;
                        }
                        if b.confidence >= 0.25 && char_similarity(&prev.original, &b.text) >= 0.8 {
                            gap_evidence = true;
                            frame_evidence = true;
                        } else if b.confidence >= 0.45 {
                            gap_clear = false;
                        }
                    }
                    empty_frames = if frame_evidence { 0 } else { empty_frames + 1 };
                    gap_clear &= empty_frames <= 1;
                }
            }
            let supported_gap = gap_clear
                && gap_evidence
                && gap_frames as u64 * frame_step_ms == cue.start_ms.saturating_sub(prev.end_ms);
            if (cue.start_ms <= prev.end_ms && same_cue) || supported_gap {
                prev.end_ms = prev.end_ms.max(cue.end_ms);
                if cue.original.chars().count() > prev.original.chars().count() {
                    prev.original = cue.original;
                }
                continue;
            }
        }
        merged.push(cue);
    }

    merged
}

/// Order-insensitive multiset character overlap `[0.0..1.0]` to catch OCR cues with reordered tokens or 1 dropped char.
fn char_bag_overlap(a: &str, b: &str) -> f32 {
    let na: Vec<char> = normalize_ocr_text(a).chars().collect();
    let nb: Vec<char> = normalize_ocr_text(b).chars().collect();
    let max_len = na.len().max(nb.len());
    if max_len == 0 {
        return 1.0;
    }
    let mut counts = std::collections::HashMap::<char, usize>::new();
    for ch in &na {
        *counts.entry(*ch).or_insert(0) += 1;
    }
    let mut common = 0usize;
    for ch in &nb {
        if let Some(c) = counts.get_mut(ch) {
            if *c > 0 {
                *c -= 1;
                common += 1;
            }
        }
    }
    common as f32 / max_len as f32
}

fn list_sorted_jpegs(dir: &Path, prefix: &str) -> Vec<PathBuf> {
    let mut files: Vec<PathBuf> = fs::read_dir(dir)
        .ok()
        .into_iter()
        .flatten()
        .flatten()
        .map(|e| e.path())
        .filter(|p| {
            p.file_name()
                .and_then(|n| n.to_str())
                .map(|n| n.starts_with(prefix) && n.ends_with(".jpg"))
                .unwrap_or(false)
        })
        .collect();
    files.sort();
    files
}

struct ScriptProfile {
    has_cjk_hanzi: bool,
    has_jp_kana: bool,
    has_hangul: bool,
    has_cyrillic: bool,
    has_thai: bool,
    has_vn_diacritics: bool,
    has_euro_diacritics: bool,
    has_other_non_latin_alpha: bool,
    latin_letters_count: usize,
    total_letters_count: usize,
}

fn analyze_script_profile(text: &str) -> ScriptProfile {
    let mut p = ScriptProfile {
        has_cjk_hanzi: false,
        has_jp_kana: false,
        has_hangul: false,
        has_cyrillic: false,
        has_thai: false,
        has_vn_diacritics: false,
        has_euro_diacritics: false,
        has_other_non_latin_alpha: false,
        latin_letters_count: 0,
        total_letters_count: 0,
    };
    for c in text.chars() {
        if matches!(
            c,
            '\u{3400}'..='\u{9fff}' | '\u{f900}'..='\u{faff}' | '\u{20000}'..='\u{323af}'
        ) {
            p.has_cjk_hanzi = true;
            p.total_letters_count += 1;
        } else if matches!(c, '\u{3040}'..='\u{30ff}') {
            p.has_jp_kana = true;
            p.total_letters_count += 1;
        } else if matches!(
            c,
            '\u{ac00}'..='\u{d7af}' | '\u{1100}'..='\u{11ff}' | '\u{3130}'..='\u{318f}'
        ) {
            p.has_hangul = true;
            p.total_letters_count += 1;
        } else if matches!(c, '\u{0400}'..='\u{04ff}') {
            p.has_cyrillic = true;
            p.total_letters_count += 1;
        } else if matches!(c, '\u{0e00}'..='\u{0e7f}') {
            p.has_thai = true;
            p.total_letters_count += 1;
        } else if c.is_alphabetic()
            && !c.is_ascii_alphabetic()
            && !matches!(c, '\u{00c0}'..='\u{024f}' | '\u{1e00}'..='\u{1eff}')
        {
            p.has_other_non_latin_alpha = true;
            p.total_letters_count += 1;
        } else {
            let is_vn_char = "ăâđêôơưĂÂĐÊÔƠƯàáảãạèéẻẽẹìíỉĩịòóỏõọùúủũụỳýỷỹỵÀÁẢÃẠÈÉẺẼẸÌÍỈĨỊÒÓỎÕỌÙÚỦŨỤ"
                .contains(c)
                || matches!(
                    c,
                    '\u{1ea0}'
                        ..='\u{1ef9}'
                            | '\u{0300}'
                            | '\u{0301}'
                            | '\u{0303}'
                            | '\u{0309}'
                            | '\u{0323}'
                            | '\u{0302}'
                            | '\u{0306}'
                            | '\u{031b}'
                );
            if is_vn_char {
                p.has_vn_diacritics = true;
            } else if matches!(c, '\u{00c0}'..='\u{024f}') && c.is_alphabetic() {
                p.has_euro_diacritics = true;
            }
            if c.is_alphabetic() {
                p.latin_letters_count += 1;
                p.total_letters_count += 1;
            }
        }
    }
    p
}

pub fn is_distinctive_target_text(text: &str, target_lang: &str) -> bool {
    let p = analyze_script_profile(text);
    let any_cjk_group = p.has_cjk_hanzi || p.has_jp_kana || p.has_hangul;
    let any_non_latin =
        any_cjk_group || p.has_cyrillic || p.has_thai || p.has_other_non_latin_alpha;
    match lang_key(target_lang).unwrap_or("vie") {
        "vie" => p.has_vn_diacritics && !any_non_latin,
        "zho" => p.has_cjk_hanzi && !p.has_jp_kana && !p.has_hangul,
        "jpn" => p.has_jp_kana,
        "kor" => p.has_hangul,
        "rus" => p.has_cyrillic,
        "tha" => p.has_thai,
        "eng" => {
            !any_non_latin
                && !p.has_vn_diacritics
                && !p.has_euro_diacritics
                && p.latin_letters_count >= 4
        }
        _ => {
            !any_non_latin
                && !p.has_vn_diacritics
                && (p.has_euro_diacritics || p.latin_letters_count >= 5)
        }
    }
}

pub fn is_foreign_text_for_target(text: &str, target_lang: &str) -> bool {
    let p = analyze_script_profile(text);
    let any_non_latin = p.has_cjk_hanzi
        || p.has_jp_kana
        || p.has_hangul
        || p.has_cyrillic
        || p.has_thai
        || p.has_other_non_latin_alpha;
    match lang_key(target_lang).unwrap_or("vie") {
        "vie" => any_non_latin || (p.total_letters_count > 0 && !p.has_vn_diacritics),
        "zho" => {
            p.has_jp_kana
                || p.has_hangul
                || p.has_cyrillic
                || p.has_thai
                || p.has_vn_diacritics
                || p.has_other_non_latin_alpha
                || (!p.has_cjk_hanzi && p.latin_letters_count > 0)
        }
        "jpn" => {
            p.has_hangul
                || p.has_cyrillic
                || p.has_thai
                || p.has_vn_diacritics
                || p.has_other_non_latin_alpha
                || (!p.has_jp_kana && !p.has_cjk_hanzi && p.latin_letters_count > 0)
        }
        "kor" => {
            p.has_jp_kana
                || p.has_cjk_hanzi
                || p.has_cyrillic
                || p.has_thai
                || p.has_vn_diacritics
                || p.has_other_non_latin_alpha
                || (!p.has_hangul && p.latin_letters_count > 0)
        }
        "rus" => !p.has_cyrillic && p.total_letters_count > 0,
        "tha" => !p.has_thai && p.total_letters_count > 0,
        "eng" => any_non_latin || p.has_vn_diacritics || p.has_euro_diacritics,
        _ => any_non_latin || p.has_vn_diacritics,
    }
}

// ponytail: Script heuristic cannot identify unaccented Vietnamese; treat it as foreign.
// Replace with language identification if reliable local language models become available.
#[cfg(test)]
fn foreign_probe_text(text: &str) -> bool {
    is_foreign_text_for_target(text, "Vietnamese")
}

// ponytail: 13 samples can miss brief subtitles; increase coverage or add adaptive sampling if needed.
fn local_probe_points(duration_ms: u64) -> Vec<f64> {
    let duration = duration_ms as f64 / 1000.0;
    (0..13)
        .map(|i| duration * (0.08 + 0.82 * (i as f64 + 0.5) / 13.0))
        .collect()
}

/// Step 1: Downloads lightweight H.264 video stream and runs a Hardsub probe.
/// Returns `Ok(None)` when `ocr_mode == "auto"` and no Hardsub is present so caller falls back to Whisper.
pub async fn prepare_video_ocr_session<F>(
    data_dir: &Path,
    bin_dir: &Path,
    config: &AppConfig,
    url: &str,
    video_id: &str,
    tmp_dir: &Path,
    force_ocr: bool,
    on_event: &F,
) -> Result<Option<OcrVideoSession>, String>
where
    F: Fn(crate::translate::TranslateEvent),
{
    prepare_video_ocr_session_inner(
        data_dir, bin_dir, config, url, video_id, tmp_dir, force_ocr, on_event, None,
    )
    .await
}

#[allow(clippy::too_many_arguments)]
pub async fn prepare_video_ocr_session_local<F>(
    data_dir: &Path,
    bin_dir: &Path,
    config: &AppConfig,
    local_video: &Path,
    url: &str,
    video_id: &str,
    tmp_dir: &Path,
    force_ocr: bool,
    on_event: &F,
) -> Result<Option<OcrVideoSession>, String>
where
    F: Fn(crate::translate::TranslateEvent),
{
    prepare_video_ocr_session_inner(
        data_dir,
        bin_dir,
        config,
        url,
        video_id,
        tmp_dir,
        force_ocr,
        on_event,
        Some(local_video),
    )
    .await
}

async fn prepare_video_ocr_session_inner<F>(
    data_dir: &Path,
    bin_dir: &Path,
    config: &AppConfig,
    url: &str,
    video_id: &str,
    tmp_dir: &Path,
    force_ocr: bool,
    on_event: &F,
    local_video: Option<&Path>,
) -> Result<Option<OcrVideoSession>, String>
where
    F: Fn(crate::translate::TranslateEvent),
{
    let ffmpeg = find_binary("ffmpeg", bin_dir)
        .ok_or_else(|| "ffmpeg is required for Hardsub Video OCR".to_string())?;

    let video_path = crate::media_source::resolve_media(
        data_dir, bin_dir, config, local_video, url, video_id,
        &tmp_dir.join("ocr_video.mp4"), crate::media_source::MediaKind::Video,
    ).await?;

    let probe_meta = Command::new(&ffmpeg)
        .kill_on_drop(local_video.is_some())
        .args(["-hide_banner", "-i", &video_path.to_string_lossy()])
        .output()
        .await
        .map_err(|e| format!("ffmpeg probe failed: {e}"))?;
    let meta_stderr = String::from_utf8_lossy(&probe_meta.stderr);
    let (duration_ms, vid_w, vid_h) = parse_ffmpeg_probe_stderr(&meta_stderr);
    if local_video.is_some() && duration_ms == 0 {
        return Err("OCR probe could not determine video duration".to_string());
    }
    let dur_sec = ((duration_ms as f64) / 1000.0).max(8.0);

    on_event(crate::translate::TranslateEvent::stage(
        15,
        "prepare",
        "probing_video",
        "ocr",
        "Probing video frames for Hardsub...",
    ));
    let probe_dir = tmp_dir.join("ocr_probe");
    let _ = fs::remove_dir_all(&probe_dir);
    fs::create_dir_all(&probe_dir).map_err(|e| e.to_string())?;

    let (band_y, band_h) = default_probe_band(&config.ocr_region, vid_w, vid_h);
    let start_sec = (dur_sec * 0.08).min(5.0);
    let span_sec = (dur_sec * 0.82).max(4.0);
    let step_sec = (span_sec / 12.0).max(0.8);
    let probe_vf = format!(
        "fps=1/{step_sec:.3},crop=iw:ih*{band_h:.4}:0:ih*{band_y:.4},scale='min(640,iw)':-2"
    );

    if local_video.is_some() {
        let local_vf = format!("crop=iw:ih*{band_h:.4}:0:ih*{band_y:.4},scale='min(640,iw)':-2");
        for (i, point) in local_probe_points(duration_ms).into_iter().enumerate() {
            let output = Command::new(&ffmpeg)
                .kill_on_drop(true)
                .args([
                    "-y",
                    "-ss",
                    &format!("{point:.6}"),
                    "-i",
                    &video_path.to_string_lossy(),
                    "-an",
                    "-vf",
                    &local_vf,
                    "-frames:v",
                    "1",
                    "-q:v",
                    "3",
                    "-update",
                    "1",
                    &probe_dir
                        .join(format!("probe_{i:03}.jpg"))
                        .to_string_lossy(),
                ])
                .output()
                .await
                .map_err(|e| format!("ffmpeg OCR frame extraction failed: {e}"))?;
            if !output.status.success() {
                return Err(format!(
                    "ffmpeg OCR frame extraction failed: {}",
                    String::from_utf8_lossy(&output.stderr)
                ));
            }
        }
    } else {
        let probe_output = Command::new(&ffmpeg)
            .args([
                "-y",
                "-ss",
                &format!("{start_sec:.2}"),
                "-i",
                &video_path.to_string_lossy(),
                "-an",
                "-vf",
                &probe_vf,
                "-frames:v",
                "13",
                "-q:v",
                "3",
                &probe_dir.join("probe_%03d.jpg").to_string_lossy(),
            ])
            .output()
            .await
            .map_err(|e| format!("ffmpeg OCR frame extraction failed: {e}"))?;
        if !probe_output.status.success() {
            return Err(format!(
                "ffmpeg OCR frame extraction failed: {}",
                String::from_utf8_lossy(&probe_output.stderr)
            ));
        }
    }

    let probe_files = list_sorted_jpegs(&probe_dir, "probe_");
    if probe_files.is_empty() {
        return Err("OCR probe extracted no frames".to_string());
    }
    let lang_hint = config.whisper_language.clone();
    let target_lang = config.target_lang.clone();
    let d_dir = data_dir.to_path_buf();

    let probe_res = tokio::task::spawn_blocking(
        move || -> Result<(Option<LockedRoiInfo>, String, bool, bool, bool), String> {
            let mut backend = create_ocr_backend(&d_dir, 0.06)?;
            let engine_name = backend.engine_name().to_string();
            let mut hit_ys: Vec<(f32, f32)> = Vec::new();
            let mut text_counts: HashMap<String, usize> = HashMap::new();
            let mut valid_frames = 0usize;
            let mut foreign_text = false;
            let mut has_han = false;
            let mut target_text_counts: HashMap<String, usize> = HashMap::new();
            let mut target_valid_frames = 0usize;

            for p in &probe_files {
                let img =
                    image::open(p).map_err(|e| format!("OCR probe frame read failed: {e}"))?;
                let rgb = img.to_rgb8();
                let (w, h) = rgb.dimensions();
                let boxes = backend.recognize_image(rgb.as_raw(), w, h, &lang_hint)?;
                let mut frame_texts = Vec::new();
                let mut frame_target_texts = Vec::new();
                for b in boxes {
                    let norm = normalize_ocr_text(&b.text);
                    if b.confidence >= 0.60
                        && (0.18..=0.82).contains(&b.center_x())
                        && !norm.is_empty()
                        && !is_noise_or_watermark_token(&norm)
                    {
                        let full_cy = band_y + b.center_y() * band_h;
                        let full_h = b.height * band_h;
                        hit_ys.push((full_cy, full_h));
                        foreign_text |= is_foreign_text_for_target(&b.text, &target_lang);
                        has_han |= crate::ocr::suggestion::han_count(&b.text) >= 2;
                        if is_distinctive_target_text(&b.text, &target_lang) {
                            frame_target_texts.push(norm.clone());
                        }
                        frame_texts.push(norm);
                    }
                }
                if !frame_texts.is_empty() {
                    valid_frames += 1;
                    let joined = frame_texts.join("");
                    *text_counts.entry(joined).or_insert(0) += 1;
                }
                if !frame_target_texts.is_empty() {
                    target_valid_frames += 1;
                    let joined_t = frame_target_texts.join("");
                    *target_text_counts.entry(joined_t).or_insert(0) += 1;
                }
            }

            let distinct_texts = text_counts.len();
            let min_hits = if dur_sec < 20.0 { 1 } else { 2 };
            if valid_frames < min_hits || (valid_frames >= 3 && distinct_texts <= 1) {
                return Ok((None, engine_name, false, false, has_han));
            }
            let has_target_hardsub = target_valid_frames >= min_hits
                && (target_valid_frames < 3 || target_text_counts.len() >= 2);

            hit_ys.sort_by(|a, b| a.0.partial_cmp(&b.0).unwrap_or(std::cmp::Ordering::Equal));
            let (med_cy, med_h) = hit_ys[hit_ys.len() / 2];
            let max_h = hit_ys
                .iter()
                .map(|x| x.1)
                .fold(med_h, f32::max)
                .clamp(0.035, 0.16);

            let y_top = (med_cy - max_h * 1.9).clamp(0.48, 0.86);
            let y_bot = (med_cy + max_h * 1.9).clamp(y_top + 0.14, 0.99);
            let roi_h = y_bot - y_top;

            let bottom_pct = ((1.0 - (med_cy + med_h * 0.65)) * 100.0).clamp(2.0, 40.0);
            let height_pct = (max_h * 145.0).clamp(6.5, 22.0);

            Ok((
                Some(LockedRoiInfo {
                    y_top,
                    height: roi_h,
                    hardsub_box: HardsubBox {
                        bottom_pct,
                        height_pct,
                    },
                }),
                engine_name,
                foreign_text,
                has_target_hardsub,
                has_han,
            ))
        },
    )
    .await
    .map_err(|e| format!("OCR probe task error: {e}"))??;

    let _ = fs::remove_dir_all(&probe_dir);

    let (locked_roi, engine_name, probe_has_target_hardsub, probe_has_han) =
        match probe_res {
            (Some(roi), eng, _foreign, target_hard, has_han) => (roi, eng, target_hard, has_han),
            (None, eng, _, _, has_han) => {
                if !force_ocr && config.ocr_mode != "ocr_only" {
                    if local_video.is_none() {
                        let _ = fs::remove_file(&video_path);
                    }
                    on_event(crate::translate::TranslateEvent::stage(
                        18,
                        "prepare",
                        "preparing",
                        "prepare",
                        "No Hardsub detected on video — falling back to Whisper STT...",
                    ));
                    return Ok(None);
                }
                (
                    LockedRoiInfo {
                        y_top: band_y,
                        height: band_h,
                        hardsub_box: HardsubBox {
                            bottom_pct: ((1.0 - (band_y + band_h * 0.75)) * 100.0).clamp(4.0, 30.0),
                            height_pct: 11.0,
                        },
                    },
                    eng,
                    false,
                    has_han,
                )
            }
        };

    Ok(Some(OcrVideoSession {
        video_path,
        video_id: video_id.to_string(),
        engine_name,
        locked_roi,
        segments: build_segment_plan(dur_sec),
        duration_ms: (duration_ms > 0).then_some(duration_ms),
        probe_has_target_hardsub,
        probe_has_han,
    }))
}

/// Scans a single `(seg_start_sec, seg_len_sec)` slice using a SINGLE-PASS `ffmpeg` decode
/// (extracting both `4 fps` ROI and `1 fps` Scene Signs simultaneously when enabled) + Pixel-Diff Gate.
#[derive(Debug, Clone, Default)]
pub struct HardsubLanguageProbe {
    pub has_target_hardsub: bool,
    pub has_foreign_hardsub: bool,
    pub distinct_target_frames: usize,
    pub total_frames_checked: usize,
}

/// Fast 6-frame hardsub language probe (12%..86% of video duration) for on-demand pre-check.
pub async fn probe_hardsub_language_samples(
    data_dir: &Path,
    bin_dir: &Path,
    config: &AppConfig,
    media_input: &str,
    duration_ms: u64,
    vid_w: u32,
    vid_h: u32,
    tmp_dir: &Path,
) -> Result<HardsubLanguageProbe, String> {
    let ffmpeg = find_binary("ffmpeg", bin_dir)
        .ok_or_else(|| "ffmpeg is required for Hardsub Video OCR".to_string())?;
    let _ = fs::remove_dir_all(tmp_dir);
    fs::create_dir_all(tmp_dir).map_err(|e| e.to_string())?;

    let (band_y, band_h) = default_probe_band(&config.ocr_region, vid_w, vid_h);
    let dur_sec = ((duration_ms as f64) / 1000.0).max(8.0);
    let vf = format!("crop=iw:ih*{band_h:.4}:0:ih*{band_y:.4},scale='min(640,iw)':-2");
    for i in 0..6usize {
        let point = dur_sec * (0.12 + 0.74 * (i as f64 + 0.5) / 6.0);
        let out_path = tmp_dir.join(format!("lang_probe_{i:02}.jpg"));
        let output = Command::new(&ffmpeg)
            .kill_on_drop(true)
            .args([
                "-y",
                "-ss",
                &format!("{point:.3}"),
                "-i",
                media_input,
                "-an",
                "-vf",
                &vf,
                "-frames:v",
                "1",
                "-q:v",
                "3",
                "-update",
                "1",
            ])
            .arg(&out_path)
            .env("PATH", crate::tools::build_env_path(bin_dir))
            .output()
            .await
            .map_err(|e| format!("ffmpeg lang probe failed: {e}"))?;
        if !output.status.success() {
            let _ = fs::remove_file(&out_path);
        }
    }

    let probe_files = list_sorted_jpegs(tmp_dir, "lang_probe_");
    if probe_files.is_empty() {
        let _ = fs::remove_dir_all(tmp_dir);
        return Ok(HardsubLanguageProbe::default());
    }

    let lang_hint = config.whisper_language.clone();
    let target_lang = config.target_lang.clone();
    let d_dir = data_dir.to_path_buf();
    let total_frames_checked = probe_files.len();

    let res = tokio::task::spawn_blocking(move || -> Result<HardsubLanguageProbe, String> {
        let mut backend = create_ocr_backend(&d_dir, 0.06)?;
        let mut target_text_counts: HashMap<String, usize> = HashMap::new();
        let mut foreign_text_counts: HashMap<String, usize> = HashMap::new();
        let mut target_valid_frames = 0usize;
        let mut foreign_valid_frames = 0usize;

        for p in &probe_files {
            let img = match image::open(p) {
                Ok(v) => v,
                Err(_) => continue,
            };
            let rgb = img.to_rgb8();
            let (w, h) = rgb.dimensions();
            let boxes = backend.recognize_image(rgb.as_raw(), w, h, &lang_hint)?;
            let mut frame_target = Vec::new();
            let mut frame_foreign = Vec::new();
            for b in boxes {
                let norm = normalize_ocr_text(&b.text);
                if b.confidence >= 0.60
                    && (0.18..=0.82).contains(&b.center_x())
                    && !norm.is_empty()
                    && !is_noise_or_watermark_token(&norm)
                {
                    if is_distinctive_target_text(&b.text, &target_lang) {
                        frame_target.push(norm.clone());
                    }
                    if is_foreign_text_for_target(&b.text, &target_lang) {
                        frame_foreign.push(norm);
                    }
                }
            }
            if !frame_target.is_empty() {
                target_valid_frames += 1;
                *target_text_counts.entry(frame_target.join("")).or_insert(0) += 1;
            }
            if !frame_foreign.is_empty() {
                foreign_valid_frames += 1;
                *foreign_text_counts.entry(frame_foreign.join("")).or_insert(0) += 1;
            }
        }

        let min_hits = if dur_sec < 20.0 { 1 } else { 2 };
        let has_target_hardsub = target_valid_frames >= min_hits
            && (target_valid_frames < 3 || target_text_counts.len() >= 2);
        let has_foreign_hardsub = foreign_valid_frames >= min_hits
            && (foreign_valid_frames < 3 || foreign_text_counts.len() >= 2);

        Ok(HardsubLanguageProbe {
            has_target_hardsub,
            has_foreign_hardsub,
            distinct_target_frames: target_text_counts.len(),
            total_frames_checked,
        })
    })
    .await
    .map_err(|e| format!("OCR lang probe task error: {e}"))??;

    let _ = fs::remove_dir_all(tmp_dir);
    Ok(res)
}

fn process_vertical_columns(
    sign_backend: &mut dyn OcrBackend,
    sign_files: &[PathBuf],
    lang_hint: &str,
    dialogue_band_top: f32,
    slot_cands: &mut [Option<Vec<FrameSignCandidate>>],
) {
    // Constant-memory O(1) pass: holds at most previous_rgb, current raw_owned, and one temporary adj_rgb.
    let n = sign_files.len();
    let mut previous_columns = Vec::new();
    let mut previous_rgb: Option<Vec<u8>> = None;
    let mut previous_reads: Vec<Vec<OcrTextBox>> = Vec::new();
    let extend_slot = |slot_idx: usize, column: &crate::ocr::vertical_columns::Column, text: &str, conf: f32, w: u32, h: u32, slot_cands: &mut [Option<Vec<FrameSignCandidate>>]| {
        if slot_idx >= sign_files.len() { return; }
        if slot_cands[slot_idx].as_ref().is_some_and(|existing| existing.iter().any(|c| normalize_ocr_text(&c.text) == normalize_ocr_text(text))) { return; }
        let Ok(adj_img) = image::open(&sign_files[slot_idx]) else { return; };
        let adj = adj_img.to_rgb8();
        let (aw, ah) = adj.dimensions();
        let adj_rgb = adj.into_raw();
        if aw != w || ah != h || !crate::ocr::vertical_columns::column_present(column, &adj_rgb, w, h) { return; }
        let box_item = crate::ocr::vertical_columns::box_from_column(column, text.to_string(), conf, h);
        let mut cands = extract_frame_signs_full(&[box_item], &adj_rgb, w, h, dialogue_band_top);
        if let Some(color) = crate::ocr::vertical_columns::stroke_color(column) { for cand in &mut cands { cand.fg_hex = color.clone(); } }
        let existing = slot_cands[slot_idx].get_or_insert_with(Vec::new);
        append_distinct_signs(existing, cands);
    };
    for s_idx in (0..n).step_by(2) {
        let Ok(img) = image::open(&sign_files[s_idx]) else { continue; };
        let rgb_img = img.to_rgb8();
        let (w, h) = rgb_img.dimensions();
        let raw_owned = rgb_img.into_raw();
        let raw = raw_owned.as_slice();
        if previous_rgb.as_ref().is_some_and(|prev| prev.len() != raw.len()) {
            previous_columns.clear();
            previous_reads.clear();
            previous_rgb = None;
        }
        #[cfg(test)]
        let detect_start = std::time::Instant::now();
        let columns = if previous_rgb.as_ref().is_some_and(|prev| crate::ocr::vertical_columns::frame_mostly_unchanged(prev, raw, w, h, dialogue_band_top)) {
            previous_columns.clone()
        } else {
            crate::ocr::vertical_columns::find_vertical_columns(raw, w, h, dialogue_band_top)
        };
        #[cfg(test)]
        TRACE_DETECT_US.fetch_add(detect_start.elapsed().as_micros() as usize, std::sync::atomic::Ordering::Relaxed);
        #[cfg(test)]
        if std::env::var_os("YTCS_OCR_TRACE_CLIP").is_some() {
            eprintln!("VERTICAL frame={} candidates={}", s_idx, columns.len());
            for column in &columns { eprintln!("VERTICAL frame={} {}", s_idx, crate::ocr::vertical_columns::describe(column)); }
            if let Some(dir) = std::env::var_os("YTCS_OCR_TRACE_IMAGES") {
                if let Some(mut annotated) = image::RgbImage::from_raw(w, h, raw_owned.clone()) {
                    crate::ocr::vertical_columns::draw_columns(&mut annotated, &columns);
                    let _ = annotated.save(std::path::Path::new(&dir).join(format!("vertical-{s_idx:02}.png")));
                }
            }
        }
        let mut attempts = 0;
        let mut reads = vec![Vec::new(); columns.len()];
        for (column_index, column) in columns.iter().enumerate() {
            let Some(previous_index) = previous_columns.iter().position(|item| crate::ocr::vertical_columns::match_column(item, column)) else { continue; };
            let previous = &previous_columns[previous_index];
            let mut history = previous_reads[previous_index].clone();
            if let (Some(text), Some(prev_rgb)) = (crate::ocr::vertical_columns::consensus(&history), previous_rgb.as_ref()) {
                if crate::ocr::vertical_columns::column_unchanged(previous, prev_rgb, column, raw, w, h) {
                    reads[column_index] = history.clone();
                    let conf = history.last().map(|r| r.confidence).unwrap_or(0.5).max(0.45);
                    let box_item = crate::ocr::vertical_columns::box_from_column(column, text.clone(), conf, h);
                    let mut cands = extract_frame_signs_full(&[box_item], raw, w, h, dialogue_band_top);
                    if let Some(color) = crate::ocr::vertical_columns::stroke_color(column) { for cand in &mut cands { cand.fg_hex = color.clone(); } }
                    let existing = slot_cands[s_idx].get_or_insert_with(Vec::new);
                    append_distinct_signs(existing, cands);
                    if s_idx + 1 < n { extend_slot(s_idx + 1, column, &text, conf, w, h, slot_cands); }
                    continue;
                }
            }
            if attempts >= 3 { break; }
            attempts += 1;
            #[cfg(test)]
            TRACE_EXTRA_CALLS.fetch_add(1, std::sync::atomic::Ordering::Relaxed);
            #[cfg(test)]
            let ocr_start = std::time::Instant::now();
            let first = if let Some(read) = history.last().cloned() { Some(read) } else {
                #[cfg(test)]
                TRACE_EXTRA_CALLS.fetch_add(1, std::sync::atomic::Ordering::Relaxed);
                crate::ocr::vertical_columns::recognize_column(sign_backend, previous, previous_rgb.as_ref().unwrap(), lang_hint, h, false)
            };
            let mut second = crate::ocr::vertical_columns::recognize_column(sign_backend, column, raw, lang_hint, h, false);
            if let Some(first_read) = &first {
                if second.as_ref().is_none_or(|read| read.text != first_read.text) {
                    #[cfg(test)]
                    TRACE_EXTRA_CALLS.fetch_add(1, std::sync::atomic::Ordering::Relaxed);
                    let alternate = crate::ocr::vertical_columns::recognize_column(sign_backend, column, raw, lang_hint, h, true);
                    if alternate.as_ref().is_some_and(|read| read.text == first_read.text) { second = alternate; }
                }
            }
            #[cfg(test)]
            TRACE_VERTICAL_OCR_US.fetch_add(ocr_start.elapsed().as_micros() as usize, std::sync::atomic::Ordering::Relaxed);
            if history.is_empty() { if let Some(read) = first.clone() { history.push(read); } }
            if let Some(read) = second.clone() { history.push(read); }
            if history.len() > 3 { history.remove(0); }
            if second.is_some() { reads[column_index] = history.clone(); }
            #[cfg(test)]
            if std::env::var_os("YTCS_OCR_TRACE_CLIP").is_some() { eprintln!("VERTICAL frame={} previous={:?} current={:?}", s_idx, first, second); }
            if let (Some(mut first), Some(mut second), Some(text)) = (first, second, crate::ocr::vertical_columns::consensus(&history)) {
                first.text = text.clone();
                second.text = text.clone();
                first.confidence = first.confidence.max(0.45);
                second.confidence = second.confidence.max(0.45);
                let (first_conf, second_conf) = (first.confidence, second.confidence);
                let mut prev_cands = extract_frame_signs_full(&[first], previous_rgb.as_ref().unwrap(), w, h, dialogue_band_top);
                if let Some(color) = crate::ocr::vertical_columns::stroke_color(previous) { for cand in &mut prev_cands { cand.fg_hex = color.clone(); } }
                let existing = slot_cands[s_idx - 2].get_or_insert_with(Vec::new);
                append_distinct_signs(existing, prev_cands);
                let mut cands = extract_frame_signs_full(&[second], raw, w, h, dialogue_band_top);
                if let Some(color) = crate::ocr::vertical_columns::stroke_color(column) { for cand in &mut cands { cand.fg_hex = color.clone(); } }
                let existing = slot_cands[s_idx].get_or_insert_with(Vec::new);
                append_distinct_signs(existing, cands);
                if s_idx >= 3 { extend_slot(s_idx - 3, previous, &text, first_conf, w, h, slot_cands); }
                if s_idx + 1 < n { extend_slot(s_idx + 1, column, &text, second_conf, w, h, slot_cands); }
            }
        }
        previous_columns = columns;
        previous_rgb = Some(raw_owned);
        previous_reads = reads;
    }
}

pub async fn scan_video_ocr_segment<F>(
    data_dir: &Path,
    ffmpeg: &Path,
    config: &AppConfig,
    session: &OcrVideoSession,
    tmp_dir: &Path,
    seg_idx: usize,
    seg_start_sec: f64,
    seg_len_sec: f64,
    scan_pct: u8,
    on_event: &F,
) -> Result<(Vec<SubtitleCue>, Vec<SignCue>), String>
where
    F: Fn(crate::translate::TranslateEvent),
{
    let seg_offset_ms = (seg_start_sec * 1000.0).round() as u64;
    let seg_dir = tmp_dir.join(format!("ocr_seg_{seg_idx:03}"));
    let _ = fs::remove_dir_all(&seg_dir);
    fs::create_dir_all(&seg_dir).map_err(|e| e.to_string())?;

    let scan_signs = config.ocr_translate_signs && session.locked_roi.y_top >= 0.25;
    let scene_full_mode = scan_signs && config.ocr_scene_text;
    let roi_out_pattern = seg_dir.join("roi_%05d.jpg").to_string_lossy().to_string();

    let ff_status = if scan_signs {
        let sign_out_pattern = seg_dir.join("sign_%04d.jpg").to_string_lossy().to_string();
        let filter_complex = if scene_full_mode {
            format!(
                "[0:v]split=2[vroi][vsign];[vroi]fps=4,crop=iw:ih*{:.4}:0:ih*{:.4},scale='min(1280,iw*2)':-2[outroi];[vsign]fps=2,scale='min(720,iw)':-2[outsign]",
                session.locked_roi.height, session.locked_roi.y_top
            )
        } else {
            let upper_h = session.locked_roi.y_top.clamp(0.25, 0.85);
            format!(
                "[0:v]split=2[vroi][vsign];[vroi]fps=4,crop=iw:ih*{:.4}:0:ih*{:.4},scale='min(1280,iw*2)':-2[outroi];[vsign]fps=1,crop=iw:ih*{upper_h:.4}:0:0,scale='min(640,iw)':-2[outsign]",
                session.locked_roi.height, session.locked_roi.y_top
            )
        };
        Command::new(ffmpeg)
            .args([
                "-y",
                "-ss",
                &format!("{seg_start_sec:.2}"),
                "-t",
                &format!("{seg_len_sec:.2}"),
                "-i",
                &session.video_path.to_string_lossy(),
                "-an",
                "-filter_complex",
                &filter_complex,
                "-map",
                "[outroi]",
                "-q:v",
                "3",
                &roi_out_pattern,
                "-map",
                "[outsign]",
                "-q:v",
                "4",
                &sign_out_pattern,
            ])
            .output()
            .await
            .map_err(|e| format!("ffmpeg 1-pass extract failed: {e}"))?
            .status
    } else {
        let roi_vf = format!(
            "fps=4,crop=iw:ih*{:.4}:0:ih*{:.4},scale='min(1280,iw*2)':-2",
            session.locked_roi.height, session.locked_roi.y_top
        );
        Command::new(ffmpeg)
            .args([
                "-y",
                "-ss",
                &format!("{seg_start_sec:.2}"),
                "-t",
                &format!("{seg_len_sec:.2}"),
                "-i",
                &session.video_path.to_string_lossy(),
                "-an",
                "-vf",
                &roi_vf,
                "-q:v",
                "3",
                &roi_out_pattern,
            ])
            .output()
            .await
            .map_err(|e| format!("ffmpeg ROI extract failed: {e}"))?
            .status
    };

    if !ff_status.success() {
        let _ = fs::remove_dir_all(&seg_dir);
        return Err("Failed to extract video frames with ffmpeg".to_string());
    }

    let retry_possible = lang_key(&config.whisper_language) == Some("zho")
        || config.whisper_language.trim().eq_ignore_ascii_case("auto");
    let full_files = if config.ocr_suggestions || retry_possible {
        crate::ocr::evidence::extract_full_evidence_frames(
            ffmpeg,
            &session.video_path,
            seg_start_sec,
            seg_len_sec,
            &seg_dir,
        )
        .await
        .unwrap_or_else(|error| { eprintln!("OCR full-frame extraction failed: {error}"); Vec::new() })
    } else {
        Vec::new()
    };

    let roi_files = list_sorted_jpegs(&seg_dir, "roi_");
    let sign_files = if scan_signs {
        list_sorted_jpegs(&seg_dir, "sign_")
    } else {
        Vec::new()
    };

    let d_dir = data_dir.to_path_buf();
    let lang_hint = config.whisper_language.clone();
    let upper_ratio = session.locked_roi.y_top;
    let dialogue_band_top = (session.locked_roi.y_top + 0.03).clamp(0.60, 0.88);
    let sign_files_for_worker = sign_files.clone();
    let full_files_for_worker = full_files.clone();
    let roi_info = session.locked_roi;
    let probe_has_han = session.probe_has_han;

    let (seg_roi_frames, seg_sign_frames) = tokio::task::spawn_blocking(
        move || -> Result<(Vec<(u64, Vec<OcrTextBox>)>, Vec<(u64, Vec<FrameSignCandidate>)>), String> {
            let mut roi_backend = create_ocr_backend(&d_dir, 0.07)?;
            let mut prev_rgb: Option<(u32, u32, Vec<u8>)> = None;
            let mut prev_boxes: Vec<OcrTextBox> = Vec::new();
            let mut roi_res = Vec::with_capacity(roi_files.len());
            let mut source_frame = Vec::with_capacity(roi_files.len());
            let mut last_changed = 0usize;

            for (f_idx, path) in roi_files.iter().enumerate() {
                let ts_ms = seg_offset_ms + (f_idx as u64) * 250;
                let Ok(img) = image::open(path) else {
                    roi_res.push((ts_ms, Vec::new()));
                    source_frame.push(f_idx);
                    continue;
                };
                let rgb = img.to_rgb8();
                let (w, h) = rgb.dimensions();
                let raw = rgb.into_raw();

                let unchanged = prev_rgb
                    .as_ref()
                    .map(|(pw, ph, pr)| {
                        if *pw != w || *ph != h {
                            return false;
                        }
                        let (mad, spike) = compute_center_diff_metrics(pr, &raw, w, h);
                        mad < 1.8 && spike < 0.008
                    })
                    .unwrap_or(false);

                if unchanged {
                    source_frame.push(last_changed);
                    roi_res.push((ts_ms, prev_boxes.clone()));
                } else {
                    last_changed = f_idx;
                    source_frame.push(f_idx);
                    let boxes = roi_backend.recognize_image(&raw, w, h, &lang_hint)?;
                    prev_boxes = boxes.clone();
                    prev_rgb = Some((w, h, raw));
                    roi_res.push((ts_ms, boxes));
                }
            }

            let chinese = lang_key(&lang_hint) == Some("zho")
                || (lang_hint.trim().eq_ignore_ascii_case("auto")
                    && (probe_has_han || roi_res.iter().any(|(_, boxes)| boxes.iter().any(|item| crate::ocr::suggestion::han_count(&item.text) >= 2))));
            let mut retry_count = 0usize;
            if chinese && !full_files_for_worker.is_empty() {
              if let Ok(mut full_backend) = create_ocr_backend(&d_dir, 0.018) {
                retry_han_frames(&mut roi_res, &source_frame, roi_info, |index| {
                    let image = image::open(full_files_for_worker.get(index)?).ok()?.to_rgb8();
                    retry_count += 1;
                    full_backend.recognize_image(image.as_raw(), image.width(), image.height(), &lang_hint).ok()
                });
              }
            }
            eprintln!("OCR full-frame retries: {retry_count}");

            let mut sign_res = Vec::with_capacity(sign_files_for_worker.len());
            if !sign_files_for_worker.is_empty() && scene_full_mode {
                let mut sign_backend = create_ocr_backend(&d_dir, 0.018)?;
                let n = sign_files_for_worker.len();
                let mut slot_cands: Vec<Option<Vec<FrameSignCandidate>>> = vec![None; n];
                let mut even_cuts = vec![false; n];
                let mut even_has_cands = vec![false; n];
                let mut prev_even_rgb: Option<(u32, u32, Vec<u8>)> = None;
                let mut prev_even_cands: Vec<FrameSignCandidate> = Vec::new();

                // Pass 1: 1fps baseline (even indices) with 4x3 grid diff & micro-crop zoom
                for s_idx in (0..n).step_by(2) {
                    let Ok(img) = image::open(&sign_files_for_worker[s_idx]) else {
                        slot_cands[s_idx] = Some(Vec::new());
                        continue;
                    };
                    let rgb = img.to_rgb8();
                    let (w, h) = rgb.dimensions();
                    let raw = rgb.into_raw();

                    let (changed, cut) = prev_even_rgb
                        .as_ref()
                        .map(|(pw, ph, pr)| {
                            if *pw != w || *ph != h {
                                return (true, true);
                            }
                            let (mad, tile_spike, is_cut) =
                                compute_scene_grid_diff(pr, &raw, w, h);
                            (mad >= 2.4 || tile_spike >= 0.022, is_cut)
                        })
                        .unwrap_or((true, true));
                    even_cuts[s_idx] = cut;

                    if !changed {
                        even_has_cands[s_idx] = !prev_even_cands.is_empty();
                        slot_cands[s_idx] = Some(prev_even_cands.clone());
                    } else {
                        #[cfg(test)]
                        TRACE_SIGN_CALLS.fetch_add(1, std::sync::atomic::Ordering::Relaxed);
                        let mut boxes = sign_backend.recognize_image(&raw, w, h, &lang_hint)?;
                        micro_crop_zoom_boxes(
                            sign_backend.as_mut(),
                            &raw,
                            w,
                            h,
                            &lang_hint,
                            dialogue_band_top,
                            &mut boxes,
                        );
                        let cands =
                            extract_frame_signs_full(&boxes, &raw, w, h, dialogue_band_top);
                        even_has_cands[s_idx] = !cands.is_empty();
                        prev_even_cands = cands.clone();
                        prev_even_rgb = Some((w, h, raw));
                        slot_cands[s_idx] = Some(cands);
                    }
                }

                // Pass 2: conditional +0.5s midpoint frames around scene cuts & sign boundaries
                for s_idx in (1..n).step_by(2) {
                    let prev_cut = even_cuts[s_idx - 1];
                    let next_cut = s_idx + 1 < n && even_cuts[s_idx + 1];
                    let prev_hit = even_has_cands[s_idx - 1];
                    let next_hit = s_idx + 1 < n && even_has_cands[s_idx + 1];
                    if !(prev_cut || next_cut || prev_hit != next_hit || prev_hit || next_hit) {
                        continue;
                    }
                    let Ok(img) = image::open(&sign_files_for_worker[s_idx]) else {
                        continue;
                    };
                    let rgb = img.to_rgb8();
                    let (w, h) = rgb.dimensions();
                    let raw = rgb.into_raw();

                    let diff_prev = image::open(&sign_files_for_worker[s_idx - 1])
                        .ok()
                        .map(|pimg| {
                            let prgb = pimg.to_rgb8();
                            let (pw, ph) = prgb.dimensions();
                            if pw != w || ph != h {
                                return true;
                            }
                            let (mad, tile_spike, _) =
                                compute_scene_grid_diff(prgb.as_raw(), &raw, w, h);
                            mad >= 2.4 || tile_spike >= 0.022
                        })
                        .unwrap_or(true);
                    if !diff_prev && !prev_cut && !next_cut {
                        continue;
                    }

                    #[cfg(test)]
                    TRACE_SIGN_CALLS.fetch_add(1, std::sync::atomic::Ordering::Relaxed);
                    let mut boxes = sign_backend.recognize_image(&raw, w, h, &lang_hint)?;
                    micro_crop_zoom_boxes(
                        sign_backend.as_mut(),
                        &raw,
                        w,
                        h,
                        &lang_hint,
                        dialogue_band_top,
                        &mut boxes,
                    );
                    let cands =
                        extract_frame_signs_full(&boxes, &raw, w, h, dialogue_band_top);
                    slot_cands[s_idx] = Some(cands);
                }

                if sign_backend.engine_name() == "apple-vision" {
                    process_vertical_columns(
                        sign_backend.as_mut(),
                        &sign_files_for_worker,
                        &lang_hint,
                        dialogue_band_top,
                        &mut slot_cands,
                    );
                }

                for (s_idx, cands_opt) in slot_cands.into_iter().enumerate() {
                    if let Some(cands) = cands_opt {
                        let ts_ms = seg_offset_ms + (s_idx as u64) * 500;
                        sign_res.push((ts_ms, cands));
                    }
                }
            } else if !sign_files_for_worker.is_empty() {
                let mut sign_backend = create_ocr_backend(&d_dir, 0.022)?;
                let mut prev_sign_rgb: Option<(u32, u32, Vec<u8>)> = None;
                let mut prev_sign_cands: Vec<FrameSignCandidate> = Vec::new();

                for (s_idx, path) in sign_files_for_worker.iter().enumerate() {
                    let ts_ms = seg_offset_ms + (s_idx as u64) * 1000;
                    let Ok(img) = image::open(path) else {
                        sign_res.push((ts_ms, Vec::new()));
                        continue;
                    };
                    let rgb = img.to_rgb8();
                    let (w, h) = rgb.dimensions();
                    let raw = rgb.into_raw();

                    let unchanged = prev_sign_rgb
                        .as_ref()
                        .map(|(pw, ph, pr)| {
                            if *pw != w || *ph != h {
                                return false;
                            }
                            let (mad, spike) = compute_center_diff_metrics(pr, &raw, w, h);
                            mad < 3.2 && spike < 0.015
                        })
                        .unwrap_or(false);

                    if unchanged {
                        sign_res.push((ts_ms, prev_sign_cands.clone()));
                    } else {
                        let boxes = sign_backend.recognize_image(&raw, w, h, &lang_hint)?;
                        let cands = extract_frame_signs(&boxes, &raw, w, h, upper_ratio);
                        prev_sign_cands = cands.clone();
                        prev_sign_rgb = Some((w, h, raw));
                        sign_res.push((ts_ms, cands));
                    }
                }
            }

            Ok((roi_res, sign_res))
        },
    )
    .await
    .map_err(|e| format!("OCR segment worker failed: {e}"))??;

    let mut cues = merge_roi_frames_into_cues_for_target(
        &seg_roi_frames,
        250,
        Some(&config.target_lang),
        session.probe_has_target_hardsub,
    );
    if config.ocr_suggestions && (!cues.is_empty() || !full_files.is_empty()) {
        on_event(crate::translate::TranslateEvent::stage(
            scan_pct,
            "process",
            "analyzing_noise",
            "ocr_suggestions",
            "Analyzing OCR noise & suggestions...",
        ));
    }
    add_roi_suggestions(
        &mut cues,
        &seg_roi_frames,
        session.locked_roi,
        config.ocr_suggestions,
    );
    if config.ocr_suggestions && !full_files.is_empty() {
        let _ = crate::ocr::evidence::persist_segment_evidence(
            data_dir,
            &session.video_id,
            "hardsub-ocr",
            &seg_dir,
            &full_files,
            &seg_roi_frames,
            seg_offset_ms,
            &mut cues,
        );
    }
    let signs = if scan_signs {
        if scene_full_mode {
            let mut merged = merge_sign_frames_with_options(
                &seg_sign_frames,
                500,
                2050,
                config.ocr_filter_decorative_signs,
                true,
            );
            // Double-guard: drop any sign that duplicates an overlapping bottom-ROI dialogue cue
            merged.retain(|s| {
                !cues.iter().any(|c| {
                    c.start_ms <= s.end_ms
                        && s.start_ms <= c.end_ms
                        && char_similarity(&c.original, &s.original) >= 0.75
                })
            });
            let _ = crate::ocr::evidence::persist_segment_sign_evidence(
                data_dir,
                &session.video_id,
                &sign_files,
                500,
                seg_offset_ms,
                &mut merged,
            );
            merged
        } else {
            merge_sign_frames(&seg_sign_frames, 1000)
        }
    } else {
        Vec::new()
    };
    let _ = fs::remove_dir_all(&seg_dir);

    Ok((cues, signs))
}

const ADJACENT_DUPLICATE_GAP_MS: u64 = 1000;

fn add_roi_suggestions(
    cues: &mut [SubtitleCue],
    frames: &[(u64, Vec<OcrTextBox>)],
    roi: LockedRoiInfo,
    enabled: bool,
) {
    use crate::ocr::suggestion::suggest;
    if !enabled {
        return;
    }
    for cue in cues.iter_mut() {
        let matching: Vec<_> = frames
            .iter()
            .filter(|(time, _)| *time >= cue.start_ms && *time < cue.end_ms)
            .collect();
        let sample_indexes = if matching.len() >= 3 {
            vec![0, matching.len() / 2, matching.len() - 1]
        } else {
            (0..matching.len()).collect()
        };
        let samples = sample_indexes
            .into_iter()
            .map(|index| {
                matching[index]
                    .1
                    .iter()
                    .cloned()
                    .map(|mut item| {
                        item.y = roi.y_top + item.y * roi.height;
                        item.height *= roi.height;
                        item
                    })
                    .collect()
            })
            .collect::<Vec<Vec<OcrTextBox>>>();
        let suggestion = suggest(&cue.original, &samples);
        cue.ocr_review = Some(crate::translate::OcrReview {
            suggestion,
            decision: None,
        });
    }
    for index in 1..cues.len() {
        let duplicate = cues[index].original == cues[index - 1].original
            && cues[index].start_ms.saturating_sub(cues[index - 1].end_ms)
                <= ADJACENT_DUPLICATE_GAP_MS;
        if duplicate {
            if let Some(review) = cues[index].ocr_review.as_mut() {
                review.suggestion.kind = crate::ocr::suggestion::SuggestionKind::Duplicate;
                review.suggestion.keep = None;
                review.suggestion.reason = "Cue trùng với cue liền trước".to_string();
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn vertical_candidate_does_not_duplicate_full_frame_sign() {
        let candidate = FrameSignCandidate { text: "甲乙".into(), confidence: 0.7, x: 0.2, y: 0.2, w: 0.04, h: 0.2, fg_hex: "#fff".into(), bg_hex: "#000".into(), solid_plate: false, font_style: "sans".into() };
        let mut existing = vec![candidate.clone()];
        append_distinct_signs(&mut existing, vec![candidate]);
        assert_eq!(existing.len(), 1);
    }

    #[test]
    fn vertical_columns_from_frame_zero_do_not_underflow_and_extend_forward() {
        struct MockColBackend;
        impl OcrBackend for MockColBackend {
            fn engine_name(&self) -> &'static str { "apple-vision" }
            fn recognize_image(&mut self, _rgb: &[u8], _w: u32, _h: u32, _lang: &str) -> Result<Vec<OcrTextBox>, String> {
                Ok(vec![OcrTextBox { text: "苏红袖".into(), confidence: 0.9, x: 0.1, y: 0.1, width: 0.8, height: 0.8 }])
            }
        }
        let dir = std::env::temp_dir().join(format!("vert-f0-{}", uuid::Uuid::new_v4()));
        fs::create_dir_all(&dir).unwrap();
        let mut img = image::RgbImage::from_pixel(240, 240, image::Rgb([20, 20, 20]));
        for &(cx, cy) in &[(40u32, 40u32), (40, 62), (40, 84)] {
            for y in cy..cy + 14 { for x in cx..cx + 14 { img.put_pixel(x, y, image::Rgb([240, 220, 120])); } }
        }
        let files: Vec<PathBuf> = (0..4).map(|i| {
            let p = dir.join(format!("f{i}.png"));
            img.save(&p).unwrap();
            p
        }).collect();
        let mut slot_cands: Vec<Option<Vec<FrameSignCandidate>>> = vec![None; 4];
        let mut backend = MockColBackend;
        process_vertical_columns(&mut backend, &files, "zh", 0.8, &mut slot_cands);
        fs::remove_dir_all(&dir).unwrap();
        assert!(slot_cands[0].as_ref().is_some_and(|v| v.iter().any(|c| c.text == "苏红袖")));
        assert!(slot_cands[2].as_ref().is_some_and(|v| v.iter().any(|c| c.text == "苏红袖")));
        assert!(slot_cands[3].as_ref().is_some_and(|v| v.iter().any(|c| c.text == "苏红袖")));
    }

    #[test]
    fn vertical_cue_straddling_segment_boundary_merges_without_splitting() {
        use crate::ocr::{SignKind, SignReviewStatus, signs::dedupe_and_merge_signs};
        let mut signs = vec![
            SignCue {
                start_ms: 3000, end_ms: 5000, original: "苏红袖".into(), translated: String::new(),
                x_pct: 16.6, y_pct: 32.2, w_pct: 6.6, h_pct: 36.7,
                fg_hex: "#ECDEAE".into(), bg_hex: "#070F11".into(),
                solid_plate: true, font_style: "serif".into(), font_override: None, kind: SignKind::Scene,
                review_status: SignReviewStatus::Pending, confidence: 0.5,
                evidence_file: None, evidence_ms: Some(3000), note: String::new(),
            },
            SignCue {
                start_ms: 5000, end_ms: 7000, original: "苏红袖".into(), translated: String::new(),
                x_pct: 16.6, y_pct: 32.2, w_pct: 6.6, h_pct: 36.7,
                fg_hex: "#ECDEAE".into(), bg_hex: "#070F11".into(),
                solid_plate: true, font_style: "serif".into(), font_override: None, kind: SignKind::Scene,
                review_status: SignReviewStatus::Pending, confidence: 0.5,
                evidence_file: None, evidence_ms: Some(5000), note: String::new(),
            },
        ];
        dedupe_and_merge_signs(&mut signs);
        assert_eq!(signs.len(), 1);
        assert_eq!((signs[0].start_ms, signs[0].end_ms), (3000, 7000));
    }

    #[cfg(target_os = "macos")]
    #[tokio::test]
    #[ignore]
    async fn trace_local_scene_ocr() {
        let video_path = PathBuf::from(std::env::var_os("YTCS_OCR_TRACE_CLIP").expect("YTCS_OCR_TRACE_CLIP"));
        let ffmpeg = PathBuf::from(std::env::var_os("YTCS_OCR_TRACE_FFMPEG").expect("YTCS_OCR_TRACE_FFMPEG"));
        let root = std::env::temp_dir().join(format!("ocr-trace-{}", uuid::Uuid::new_v4()));
        let data_dir = root.join("data");
        let tmp_dir = root.join("tmp");
        fs::create_dir_all(&data_dir).unwrap();
        fs::create_dir_all(&tmp_dir).unwrap();
        let mut config = AppConfig::default();
        config.ocr_translate_signs = true;
        config.ocr_scene_text = true;
        config.ocr_filter_decorative_signs = true;
        config.ocr_suggestions = false;
        let dur_s: f64 = std::env::var("YTCS_OCR_TRACE_DUR_S").ok().and_then(|v| v.parse().ok()).unwrap_or(13.0);
        let iters: usize = std::env::var("YTCS_OCR_TRACE_ITERS").ok().and_then(|v| v.parse().ok()).unwrap_or(3);
        let session = OcrVideoSession {
            video_path,
            video_id: "ocr_trace".into(),
            engine_name: "apple-vision".into(),
            locked_roi: LockedRoiInfo {
                y_top: 0.789, height: 0.201,
                hardsub_box: HardsubBox { bottom_pct: 6.5, height_pct: 12.0 },
            },
            segments: vec![], duration_ms: Some((dur_s * 1000.0) as u64),
            probe_has_target_hardsub: false, probe_has_han: false,
        };
        for iteration in 0..iters {
            TRACE_SIGN_CALLS.store(0, std::sync::atomic::Ordering::Relaxed);
            TRACE_EXTRA_CALLS.store(0, std::sync::atomic::Ordering::Relaxed);
            TRACE_DETECT_US.store(0, std::sync::atomic::Ordering::Relaxed);
            TRACE_VERTICAL_OCR_US.store(0, std::sync::atomic::Ordering::Relaxed);
            let start = std::time::Instant::now();
            let (cues, signs) = scan_video_ocr_segment(
                &data_dir, &ffmpeg, &config, &session, &tmp_dir,
                iteration, 0.0, dur_s, 50, &|_| {},
            ).await.unwrap();
            eprintln!("TRACE iteration={iteration} elapsed_ms={} dialogue={} signs={} sign_vision={} extra_vision={}", start.elapsed().as_millis(), cues.len(), signs.len(), TRACE_SIGN_CALLS.load(std::sync::atomic::Ordering::Relaxed), TRACE_EXTRA_CALLS.load(std::sync::atomic::Ordering::Relaxed));
            eprintln!("TRACE detector_ms={} vertical_ocr_ms={}", TRACE_DETECT_US.load(std::sync::atomic::Ordering::Relaxed) / 1000, TRACE_VERTICAL_OCR_US.load(std::sync::atomic::Ordering::Relaxed) / 1000);
            for sign in &signs { eprintln!("TRACE sign={}", serde_json::to_string(sign).unwrap()); }
        }
        fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn local_probe_points_are_evenly_spaced_within_duration() {
        for duration_ms in [1, 500, 10_000, 7_200_000] {
            let points = local_probe_points(duration_ms);
            let duration = duration_ms as f64 / 1000.0;
            assert_eq!(points.len(), 13);
            assert!(points[0] > 0.0 && points[12] < duration);
            let step = duration * 0.82 / 13.0;
            for pair in points.windows(2) {
                assert!((pair[1] - pair[0] - step).abs() < duration * 1e-12);
            }
        }
    }

    #[test]
    fn foreign_probe_text_classifies_scripts() {
        for text in [
            "你好",
            "こんにちは",
            "한국어",
            "Hello world",
            "Xin chao",
            "Tiếng Việt 中文",
            "Привет",
        ] {
            assert!(foreign_probe_text(text), "{text}");
        }
        for text in ["Xin chào", "Tiếng Việt", "ĐƯỜNG", "Vie\u{323}t", "123 !"] {
            assert!(!foreign_probe_text(text), "{text}");
        }
    }

    #[test]
    fn ocr_review_roi_preserves_original_and_short_cue() {
        let mut cues = merge_roi_frames_into_cues(&[], 250);
        cues.push(SubtitleCue {
            state: Default::default(), user_edited: false, id: String::new(), version: 0,
            start_ms: 0,
            end_ms: 500,
            original: "没生气".into(),
            translated: "Không giận".into(),
            speaker: None,
            ocr_review: None,
        });
        let before = serde_json::to_value(&cues[0]).unwrap();
        let roi = LockedRoiInfo {
            y_top: 0.75,
            height: 0.25,
            hardsub_box: HardsubBox {
                bottom_pct: 0.0,
                height_pct: 25.0,
            },
        };
        add_roi_suggestions(&mut cues, &[], roi, false);
        assert_eq!(serde_json::to_value(&cues[0]).unwrap(), before);
        add_roi_suggestions(&mut cues, &[], roi, true);
        assert!(cues[0].ocr_review.as_ref().unwrap().suggestion.locked);
        assert_eq!(cues[0].original, before["original"]);
        assert_eq!(cues[0].translated, before["translated"]);
    }

    #[test]
    fn ocr_review_roi_preserves_background_and_sign_suggestions() {
        let mut cues = vec![
            SubtitleCue {
                state: Default::default(), user_edited: false, id: String::new(), version: 0,
                start_ms: 0,
                end_ms: 250,
                original: "Sate Day".into(),
                translated: "Sate Day".into(),
                speaker: None,
                ocr_review: None,
            },
            SubtitleCue {
                state: Default::default(), user_edited: false, id: String::new(), version: 0,
                start_ms: 500,
                end_ms: 750,
                original: "测试文字".into(),
                translated: "test".into(),
                speaker: None,
                ocr_review: None,
            },
        ];
        let sign_boxes = (0..4)
            .map(|index| {
                let mut item = mk_box("测试文字", 1.0, 0.5);
                item.y = 0.1 + index as f32 * 0.2;
                item.height = 0.05;
                item.width = 0.1;
                item
            })
            .collect::<Vec<_>>();
        let frames = vec![
            (0, vec![mk_box("Sate Day", 1.0, 0.5)]),
            (100, vec![mk_box("UNVEST", 1.0, 0.5)]),
            (500, sign_boxes),
        ];
        let roi = LockedRoiInfo {
            y_top: 0.0,
            height: 1.0,
            hardsub_box: HardsubBox {
                bottom_pct: 0.0,
                height_pct: 25.0,
            },
        };
        add_roi_suggestions(&mut cues, &frames, roi, true);
        assert_eq!(
            cues[0].ocr_review.as_ref().unwrap().suggestion.kind,
            crate::ocr::suggestion::SuggestionKind::Background
        );
        assert_eq!(
            cues[1].ocr_review.as_ref().unwrap().suggestion.kind,
            crate::ocr::suggestion::SuggestionKind::Sign
        );
    }

    #[test]
    fn ocr_review_marks_adjacent_duplicate_cue_at_1000ms_gap() {
        let mut cues = vec![
            SubtitleCue {
                state: Default::default(), user_edited: false, id: String::new(), version: 0,
                start_ms: 0,
                end_ms: 500,
                original: "不见不散".into(),
                translated: String::new(),
                speaker: None,
                ocr_review: None,
            },
            SubtitleCue {
                state: Default::default(), user_edited: false, id: String::new(), version: 0,
                start_ms: 1500,
                end_ms: 2000,
                original: "不见不散".into(),
                translated: String::new(),
                speaker: None,
                ocr_review: None,
            },
            SubtitleCue {
                state: Default::default(), user_edited: false, id: String::new(), version: 0,
                start_ms: 3001,
                end_ms: 3501,
                original: "不见不散".into(),
                translated: String::new(),
                speaker: None,
                ocr_review: None,
            },
        ];
        let roi = LockedRoiInfo {
            y_top: 0.75,
            height: 0.25,
            hardsub_box: HardsubBox {
                bottom_pct: 0.0,
                height_pct: 25.0,
            },
        };

        add_roi_suggestions(&mut cues, &[], roi, true);

        let duplicate_reason = "Cue trùng với cue liền trước";
        // gap = 1500 - 500 = 1000ms → within threshold, second cue of the pair is marked.
        assert_eq!(
            cues[1].ocr_review.as_ref().unwrap().suggestion.reason,
            duplicate_reason
        );
        assert_eq!(
            cues[1].ocr_review.as_ref().unwrap().suggestion.kind,
            crate::ocr::suggestion::SuggestionKind::Duplicate
        );
        assert!(cues[1]
            .ocr_review
            .as_ref()
            .unwrap()
            .suggestion
            .keep
            .is_none());
        // First cue of the pair keeps its own suggestion.
        assert_ne!(
            cues[0].ocr_review.as_ref().unwrap().suggestion.reason,
            duplicate_reason
        );
        // gap = 3001 - 2000 = 1001ms → beyond threshold, not a duplicate pair.
        assert_ne!(
            cues[2].ocr_review.as_ref().unwrap().suggestion.reason,
            duplicate_reason
        );
    }

    #[test]
    fn ocr_review_ignores_adjacent_cues_with_different_text() {
        let mut cues = vec![
            SubtitleCue {
                state: Default::default(), user_edited: false, id: String::new(), version: 0,
                start_ms: 0,
                end_ms: 500,
                original: "不见不散".into(),
                translated: String::new(),
                speaker: None,
                ocr_review: None,
            },
            SubtitleCue {
                state: Default::default(), user_edited: false, id: String::new(), version: 0,
                start_ms: 600,
                end_ms: 1100,
                original: "让项目组明天对接".into(),
                translated: String::new(),
                speaker: None,
                ocr_review: None,
            },
            SubtitleCue {
                state: Default::default(), user_edited: false, id: String::new(), version: 0,
                start_ms: 1200,
                end_ms: 1700,
                original: "你刚才不是说她不在乎物质吗".into(),
                translated: String::new(),
                speaker: None,
                ocr_review: None,
            },
        ];
        let roi = LockedRoiInfo {
            y_top: 0.75,
            height: 0.25,
            hardsub_box: HardsubBox {
                bottom_pct: 0.0,
                height_pct: 25.0,
            },
        };

        add_roi_suggestions(&mut cues, &[], roi, true);

        let duplicate_reason = "Cue trùng với cue liền trước";
        for (index, cue) in cues.iter().enumerate() {
            assert_ne!(
                cue.ocr_review.as_ref().unwrap().suggestion.reason,
                duplicate_reason,
                "cue {index} must not be marked as duplicate"
            );
        }
    }

    #[test]
    fn test_noise_overlapping_small_box() {
        let frames: Vec<(u64, Vec<OcrTextBox>)> =
            serde_json::from_str(include_str!("fixtures/vision-noise.json")).unwrap();
        let cues = merge_roi_frames_into_cues(&frames, 250);
        assert_eq!(cues.len(), 1);
        assert_eq!(cues[0].original, "所以暂时不打算找男朋友");
    }

    #[test]
    fn test_noise_preserves_short_and_multiline() {
        let frames: Vec<(u64, Vec<OcrTextBox>)> =
            serde_json::from_str(include_str!("fixtures/vision-short-answer.json")).unwrap();
        assert!(merge_roi_frames_into_cues(&frames, 250)
            .iter()
            .any(|cue| cue.original == "去"));

        let mut top = mk_box("Hello world", 1.0, 0.5);
        top.y = 0.15;
        top.height = 0.18;
        top.width = 0.4;
        top.x = 0.3;
        let mut bottom = top.clone();
        bottom.text = "Second line".into();
        bottom.y = 0.38;
        let frames = vec![
            (0, vec![top.clone(), bottom.clone()]),
            (250, vec![top, bottom]),
        ];
        assert_eq!(
            merge_roi_frames_into_cues(&frames, 250)[0].original,
            "Hello world Second line"
        );

        let mut shifted = mk_box("Yes", 1.0, 0.7);
        shifted.y = 0.75;
        let frames = vec![(0, vec![shifted.clone()]), (250, vec![shifted])];
        assert_eq!(merge_roi_frames_into_cues(&frames, 250)[0].original, "Yes");
    }

    #[test]
    fn test_merge_real_vision_frames() {
        for (fixture, text) in [
            (
                include_str!("fixtures/vision-084750.json"),
                "我拼了命也要赚钱养她",
            ),
            (
                include_str!("fixtures/vision-157000.json"),
                "我的表在车祸中碎了",
            ),
            (
                include_str!("fixtures/vision-271000.json"),
                "你不会是谈恋爱了吧",
            ),
            (
                include_str!("fixtures/vision-775000.json"),
                "直接一张端城票送原主",
            ),
        ] {
            let frames: Vec<(u64, Vec<OcrTextBox>)> = serde_json::from_str(fixture).unwrap();
            let cues = merge_roi_frames_into_cues(&frames, 250);
            assert_eq!(
                cues.iter().filter(|cue| cue.original == text).count(),
                1,
                "{cues:?}"
            );
        }
    }

    fn mk_box(text: &str, conf: f32, cx: f32) -> OcrTextBox {
        OcrTextBox {
            text: text.to_string(),
            confidence: conf,
            x: (cx - 0.2).max(0.0),
            y: 0.3,
            width: 0.4,
            height: 0.25,
        }
    }

    #[test]
    fn shirt_text_does_not_join_dialogue_or_fade() {
        let shirt = OcrTextBox { text: "I'm yours".into(), confidence: 0.9, x: 0.16, y: 0.31, width: 0.09, height: 0.05 };
        let dialogue = |text: &str| OcrTextBox { text: text.into(), confidence: 1.0, x: 0.35, y: 0.3, width: 0.3, height: 0.06 };
        let frames = vec![(0, vec![shirt.clone(), dialogue("哎这是你画的")]),
                          (250, vec![shirt.clone(), dialogue("是你给我的烙印不能糊")])];
        let cues = merge_roi_frames_into_cues(&frames, 250);
        assert_eq!(cues.iter().map(|cue| cue.original.as_str()).collect::<Vec<_>>(), vec!["哎这是你画的", "是你给我的烙印不能糊"]);
        let frames = vec![(0, vec![shirt]), (250, vec![dialogue("I'm yours 好的")])];
        assert_eq!(merge_roi_frames_into_cues(&frames, 250).len(), 2);
    }

    #[test]
    fn shirt_geometry_and_latin_interruption() {
        let shirt = OcrTextBox { text: "I'm yours".into(), confidence: 0.9, x: 0.16, y: 0.35, width: 0.10, height: 0.25 };
        let dialogue = |text: &str, width: f32| OcrTextBox { text: text.into(), confidence: 1.0, x: 0.5 - width / 2.0, y: 0.56, width, height: 0.22 };
        let first = dialogue("哎这是你画的", 0.19);
        let second = dialogue("是你给我的烙印不能糊", 0.32);
        let frames = vec![(0, vec![shirt.clone(), first.clone()]), (250, vec![shirt.clone(), second.clone()])];
        let cues = merge_roi_frames_into_cues(&frames, 250);
        assert_eq!(cues.iter().map(|cue| cue.original.as_str()).collect::<Vec<_>>(), ["哎这是你画的", "是你给我的烙印不能糊"]);
        let frames = vec![(0, vec![first.clone()]), (250, vec![shirt.clone()]), (500, vec![first.clone()])];
        let cues = merge_roi_frames_into_cues(&frames, 250);
        assert_eq!(cues.len(), 1);
        assert_eq!((cues[0].original.as_str(), cues[0].start_ms, cues[0].end_ms), ("哎这是你画的", 0, 750));
        let frames = vec![(0, vec![first]), (250, vec![shirt]), (500, vec![second])];
        let cues = merge_roi_frames_into_cues(&frames, 250);
        assert_ne!(cues.first().unwrap().original, cues.last().unwrap().original);
    }

    #[test]
    fn full_frame_retry_reuses_success_and_failure() {
        let roi = LockedRoiInfo { y_top: 0.75, height: 0.25, hardsub_box: HardsubBox { bottom_pct: 0.0, height_pct: 25.0 } };
        let shirt = mk_box("I'm yours", 0.9, 0.2);
        let speech = OcrTextBox { text: "哎这是你画的".into(), confidence: 1.0, x: 0.4, y: 0.89, width: 0.2, height: 0.05 };
        let mut frames = vec![(0, vec![shirt.clone()]), (250, vec![shirt.clone()]), (500, vec![shirt.clone()]), (750, vec![shirt]), (1000, vec![speech.clone()])];
        let mut calls = Vec::new();
        retry_han_frames(&mut frames, &[0, 0, 2, 2, 4], roi, |index| { calls.push(index); if index == 0 { Some(vec![speech.clone()]) } else { None } });
        assert_eq!(calls, [0, 2]);
        assert_eq!(frames[0].1.len(), 2);
        assert_eq!(frames[1].1.len(), 2);
        assert!((frames[0].1[1].y - 0.56).abs() < 0.001);
        assert_eq!(frames[2].1.len(), 1);
        assert_eq!(frames[3].1.len(), 1);
        assert_eq!(frames[4].1.len(), 1);
        let outside = OcrTextBox { y: 0.2, ..speech };
        assert!(recover_han_dialogue(vec![outside], roi).is_empty());
    }

    #[test]
    fn dialogue_box_filter_preserves_inline_latin_and_latin_video() {
        let box_at = |text: &str, x, y, width, height| OcrTextBox { text: text.into(), confidence: 1.0, x, y, width, height };
        let single = vec![(0, vec![box_at("OK 好的", 0.35, 0.56, 0.3, 0.22)])];
        assert_eq!(merge_roi_frames_into_cues(&single, 250)[0].original, "OK 好的");
        let nearby = vec![(0, vec![box_at("OK", 0.30, 0.56, 0.06, 0.22), box_at("好的好的", 0.37, 0.56, 0.20, 0.22)])];
        let text = &merge_roi_frames_into_cues(&nearby, 250)[0].original;
        assert!(text.contains("OK") && text.contains("好的"));
        let latin = vec![(0, vec![box_at("Hello there", 0.3, 0.56, 0.4, 0.22)]), (250, vec![box_at("Hello there", 0.3, 0.56, 0.4, 0.22)])];
        assert_eq!(merge_roi_frames_into_cues(&latin, 250)[0].original, "Hello there");
    }

    #[test]
    fn test_segment_plan_fast_first_3min_for_long_movies() {
        let short = build_segment_plan(240.0);
        assert_eq!(short, vec![(0.0, 240.0)]);

        // 2h11m50s = 7910.3s -> Segment 0 is 180s (3 min), followed by 600s chunks
        let long = build_segment_plan(7910.3);
        assert_eq!(long[0], (0.0, 180.0));
        assert_eq!(long[1], (180.0, 600.0));
        let last = long.last().unwrap();
        assert!((last.0 + last.1) >= 7910.3);
    }

    #[test]
    fn test_parse_ffmpeg_probe_stderr_landscape_and_shorts() {
        let stderr = "  Duration: 00:12:34.50, start: 0.000000, bitrate: 312 kb/s\n  Stream #0:0(und): Video: h264 (Main), yuv420p(tv), 540x960 [SAR 1:1 DAR 9:16], 30 fps";
        let (dur, w, h) = parse_ffmpeg_probe_stderr(stderr);
        assert_eq!(dur, 754_500);
        assert_eq!(w, 540);
        assert_eq!(h, 960);
    }

    #[test]
    fn test_merge_roi_frames_merges_fades_and_filters_watermarks() {
        let mut frames: Vec<(u64, Vec<OcrTextBox>)> = Vec::new();
        frames.push((0, vec![mk_box("傅总，夫人已经签", 0.68, 0.50)]));
        for t in [250, 500, 750] {
            frames.push((t, vec![mk_box("傅总，夫人已经签字了！", 0.96, 0.50)]));
        }
        frames.push((1000, vec![]));
        frames.push((1250, vec![mk_box("傅总，夫人已经签字了！", 0.95, 0.50)]));
        frames.push((1500, vec![mk_box("你说什么？！", 0.94, 0.50)]));
        frames.push((1750, vec![mk_box("你说什么？！", 0.97, 0.50)]));

        let cues = merge_roi_frames_into_cues(&frames, 250);
        assert_eq!(cues.len(), 2);
        assert_eq!(cues[0].original, "傅总，夫人已经签字了！");
        assert_eq!(cues[0].start_ms, 0);
        assert_eq!(cues[0].end_ms, 1500);
        assert_eq!(cues[1].original, "你说什么？！");
        assert_eq!(cues[1].start_ms, 1500);
        assert_eq!(cues[1].end_ms, 2000);
    }

    #[test]
    fn test_merge_roi_fade_fragments_and_repeated_dialogue() {
        let frames = vec![
            (56_000, vec![mk_box("走上人生巅峰", 0.9, 0.5)]),
            (56_250, vec![mk_box("走上人生巅峰", 0.9, 0.5)]),
            (56_500, vec![mk_box("走上人生巅峰", 0.9, 0.5)]),
            (56_750, vec![mk_box("走上", 0.9, 0.5)]),
            (57_000, vec![mk_box("然后天降广告牌", 0.9, 0.5)]),
            (57_250, vec![]),
            (57_500, vec![]),
            (57_750, vec![mk_box("然后天降广告牌", 0.9, 0.5)]),
        ];
        let cues = merge_roi_frames_into_cues(&frames, 250);
        assert_eq!(cues.len(), 3);
        assert_eq!(cues[0].original, "走上人生巅峰");
        assert_eq!((cues[0].start_ms, cues[0].end_ms), (56_000, 57_000));
        assert_eq!(cues[1].original, "然后天降广告牌");
        assert_eq!(cues[2].original, "然后天降广告牌");
        assert!(cues
            .windows(2)
            .all(|pair| pair[0].end_ms <= pair[1].start_ms));
    }

    #[test]
    fn test_merge_roi_keeps_complete_low_contrast_subtitle() {
        let frames = vec![
            (146_000, vec![mk_box("算了妹妹只有一个", 0.5, 0.5)]),
            (146_250, vec![mk_box("算了妹妹只有", 1.0, 0.5)]),
            (146_500, vec![mk_box("算了妹妹只有", 1.0, 0.5)]),
            (146_750, vec![mk_box("算了妹妹只有", 1.0, 0.5)]),
        ];
        let cues = merge_roi_frames_into_cues(&frames, 250);
        assert_eq!(cues.len(), 1);
        assert_eq!(cues[0].original, "算了妹妹只有一个");
    }

    #[test]
    fn test_merge_roi_duplicate_gaps_require_text_evidence() {
        let texts = [
            "我拼了命也要赚钱养她",
            "我的表在车祸中碎了",
            "算了先把这烫手山芋还了",
            "你不会是谈恋爱了吧",
            "幸好我的女朋友笨拙又单纯",
            "正好以后没空理你",
            "易景洲学长今年去国外交换",
            "如果你担心距离太远",
            "直接一张端城票送原主",
            "虚荣的要命",
        ];
        for text in texts {
            let frames = vec![
                (0, vec![mk_box(text, 1.0, 0.5)]),
                (250, vec![mk_box(text, 0.3, 0.5)]),
                (500, vec![]),
                (750, vec![mk_box(text, 1.0, 0.5)]),
            ];
            let cues = merge_roi_frames_into_cues(&frames, 250);
            assert_eq!(cues.len(), 1, "{text}");
            assert_eq!((cues[0].start_ms, cues[0].end_ms), (0, 1000));
        }

        let observed = vec![
            (519_500, vec![mk_box("易景洲学长今年去国外交换", 1.0, 0.5)]),
            (
                519_750,
                vec![mk_box("2w易景洲学长今年去国外交换", 0.3, 0.5)],
            ),
            (520_000, vec![]),
            (520_250, vec![mk_box("易景洲学长今年去国外交换", 1.0, 0.5)]),
        ];
        let cues = merge_roi_frames_into_cues(&observed, 250);
        assert_eq!(cues.len(), 1);
        assert_eq!((cues[0].start_ms, cues[0].end_ms), (519_500, 520_500));

        let text = "你不会是谈恋爱了吧";
        let repeated = vec![
            (0, vec![mk_box(text, 1.0, 0.5)]),
            (250, vec![]),
            (500, vec![]),
            (750, vec![mk_box(text, 1.0, 0.5)]),
        ];
        assert_eq!(merge_roi_frames_into_cues(&repeated, 250).len(), 2);
        let clear_gap = vec![
            (0, vec![mk_box(text, 1.0, 0.5)]),
            (250, vec![mk_box(text, 0.3, 0.5)]),
            (500, vec![]),
            (750, vec![]),
            (1000, vec![mk_box(text, 1.0, 0.5)]),
        ];
        assert_eq!(merge_roi_frames_into_cues(&clear_gap, 250).len(), 2);
        let other_text = vec![
            (0, vec![mk_box(text, 1.0, 0.5)]),
            (250, vec![mk_box(text, 0.3, 0.5)]),
            (500, vec![mk_box("完全不同的对话", 0.5, 0.5)]),
            (750, vec![mk_box(text, 1.0, 0.5)]),
        ];
        assert_eq!(merge_roi_frames_into_cues(&other_text, 250).len(), 2);
    }

    #[test]
    fn test_pixel_diff_mad_identifies_static_vs_changed_frames() {
        let w = 64u32;
        let h = 16u32;
        let a = vec![20u8; (w * h * 3) as usize];
        let mut b = a.clone();
        let (mad0, spike0) = compute_center_diff_metrics(&a, &b, w, h);
        assert!(mad0 < 0.01 && spike0 < 0.001);

        // Simulate tiny 3-char colored/red subtitle in center (only ~3% of center pixels)
        for y in 6..10 {
            for x in 28..36 {
                let idx = ((y * w + x) * 3) as usize;
                b[idx] = 240; // Red channel spike even if luma is close
                b[idx + 1] = 40;
                b[idx + 2] = 40;
            }
        }
        let (_mad1, spike1) = compute_center_diff_metrics(&a, &b, w, h);
        assert!(
            spike1 >= 0.008,
            "Expected center spike to catch short colored subtitle, got {spike1}"
        );
    }

    #[test]
    fn test_merge_roi_prioritizes_centered_subtitle_over_paper_clutter() {
        let frames = vec![
            (
                0,
                vec![
                    OcrTextBox {
                        text: "2332".to_string(),
                        confidence: 0.90,
                        x: 0.17,
                        y: 0.12,
                        width: 0.08,
                        height: 0.10,
                    },
                    OcrTextBox {
                        text: "2165".to_string(),
                        confidence: 0.89,
                        x: 0.17,
                        y: 0.28,
                        width: 0.08,
                        height: 0.10,
                    },
                    OcrTextBox {
                        text: "国外那边的正常业务照旧".to_string(),
                        confidence: 0.95,
                        x: 0.30,
                        y: 0.52,
                        width: 0.40,
                        height: 0.28,
                    },
                ],
            ),
            (
                250,
                vec![OcrTextBox {
                    text: "国外那边的正常业务照旧".to_string(),
                    confidence: 0.96,
                    x: 0.30,
                    y: 0.52,
                    width: 0.40,
                    height: 0.28,
                }],
            ),
        ];
        let cues = merge_roi_frames_into_cues(&frames, 250);
        assert_eq!(cues.len(), 1);
        assert_eq!(cues[0].original, "国外那边的正常业务照旧");
    }

    #[test]
    fn target_and_dual_hardsub_classification() {
        assert!(is_distinctive_target_text(
            "CHỊ VIÊN VIÊN, TỤI MÌNH VÀO THẬT HẢ?",
            "Vietnamese"
        ));
        assert!(!is_foreign_text_for_target(
            "CHỊ VIÊN VIÊN, TỤI MÌNH VÀO THẬT HẢ?",
            "Vietnamese"
        ));
        assert!(!is_distinctive_target_text(
            "圆圆姐我们真的进来吗",
            "Vietnamese"
        ));
        assert!(is_foreign_text_for_target(
            "圆圆姐我们真的进来吗",
            "Vietnamese"
        ));
        assert!(is_distinctive_target_text(
            "圆圆姐我们真的进来吗",
            "Chinese"
        ));
        assert!(!is_foreign_text_for_target(
            "圆圆姐我们真的进来吗",
            "Chinese"
        ));

        let frames = vec![
            (
                0,
                vec![
                    OcrTextBox {
                        text: "CHỊ VIÊN VIÊN, TỤI MÌNH VÀO THẬT HẢ?".to_string(),
                        confidence: 0.94,
                        x: 0.16,
                        y: 0.15,
                        width: 0.68,
                        height: 0.18,
                    },
                    OcrTextBox {
                        text: "圆圆姐我们真的进来吗".to_string(),
                        confidence: 0.96,
                        x: 0.18,
                        y: 0.55,
                        width: 0.64,
                        height: 0.24,
                    },
                ],
            ),
            (
                250,
                vec![
                    OcrTextBox {
                        text: "CHỊ VIÊN VIÊN, TỤI MÌNH VÀO THẬT HẢ?".to_string(),
                        confidence: 0.95,
                        x: 0.16,
                        y: 0.15,
                        width: 0.68,
                        height: 0.18,
                    },
                    OcrTextBox {
                        text: "圆圆姐我们真的进来吗".to_string(),
                        confidence: 0.96,
                        x: 0.18,
                        y: 0.55,
                        width: 0.64,
                        height: 0.24,
                    },
                ],
            ),
        ];
        let filtered =
            merge_roi_frames_into_cues_for_target(&frames, 250, Some("Vietnamese"), true);
        assert_eq!(filtered.len(), 1);
        assert_eq!(filtered[0].original, "CHỊ VIÊN VIÊN, TỤI MÌNH VÀO THẬT HẢ?");
    }

    #[tokio::test]
    #[ignore]
    async fn eval_rmki_ysh_bw_scene_recall_and_speed() {
        let vid = PathBuf::from(
            "/var/folders/rz/3brxdcvd0h72fvwpr138f0jm0000gn/T/yt-cloud-saver/sub_rmKI_YSh_bw_7d1854d0/ocr_video.mp4",
        );
        if !vid.is_file() {
            eprintln!("Sample video not found, skipping");
            return;
        }
        let Some(ffmpeg) = find_binary("ffmpeg", Path::new("/opt/homebrew/bin")) else {
            panic!("ffmpeg not found");
        };
        let sandbox = std::env::temp_dir().join(format!("ytcs_eval_{}", uuid::Uuid::new_v4()));
        fs::create_dir_all(&sandbox).unwrap();
        let data_dir = sandbox.join("data");
        let tmp_dir = sandbox.join("tmp");
        fs::create_dir_all(&data_dir).unwrap();
        fs::create_dir_all(&tmp_dir).unwrap();

        let mut cfg = AppConfig::default();
        cfg.ocr_translate_signs = true;
        cfg.ocr_scene_text = true;
        cfg.ocr_filter_decorative_signs = true;
        cfg.ocr_suggestions = false;

        let session = OcrVideoSession {
            video_path: vid.clone(),
            video_id: "rmKI_YSh_bw_eval".to_string(),
            engine_name: "apple-vision".to_string(),
            locked_roi: LockedRoiInfo {
                y_top: 0.789,
                height: 0.201,
                hardsub_box: HardsubBox {
                    bottom_pct: 6.5,
                    height_pct: 12.0,
                },
            },
            segments: vec![],
            duration_ms: Some(7_342_400),
            probe_has_target_hardsub: false,
            probe_has_han: false,
        };

        let windows: &[(f64, f64)] = &[
            (50.0, 12.0),
            (1305.0, 10.0),
            (1604.0, 8.0),
            (1926.0, 10.0),
            (3131.0, 8.0),
            (4405.0, 14.0),
        ];
        let mut all_signs = Vec::new();
        for (idx, &(ss, len)) in windows.iter().enumerate() {
            let (cues, signs) = scan_video_ocr_segment(
                &data_dir,
                &ffmpeg,
                &cfg,
                &session,
                &tmp_dir,
                idx,
                ss,
                len,
                50,
                &|_| {},
            )
            .await
            .unwrap();
            eprintln!("Window {ss}..{}: {} cues, {} signs", ss + len, cues.len(), signs.len());
            for s in &signs {
                eprintln!(
                    "  SIGN [{}-{}] {:?} {:?} conf={:.2}: {}",
                    s.start_ms, s.end_ms, s.kind, s.review_status, s.confidence, s.original
                );
            }
            all_signs.extend(signs);
        }

        // Verify recall of the 6 confirmed scene/narrative targets
        let has = |needle: &str| all_signs.iter().any(|s| s.original.contains(needle));
        assert!(has("老城区深巷"), "Missing 54s 老城区深巷");
        assert!(has("王教授") && has("江城大学"), "Missing 1309.5s 王教授/江城大学");
        assert!(has("静音模式") || has("今晚分房睡"), "Missing 1608s paper");
        assert!(has("女洗手间") && has("男洗手间"), "Missing 3134s 女/男洗手间");
        assert!(has("生活超市"), "Missing 4405s 生活超市");

        // Verify decorative text is classified Decorative + Rejected
        let deco: Vec<_> = all_signs
            .iter()
            .filter(|s| s.original.to_lowercase().contains("yours") || s.original.to_lowercase().contains("mine"))
            .collect();
        for d in &deco {
            assert_eq!(d.kind, crate::ocr::SignKind::Decorative);
            assert_eq!(d.review_status, crate::ocr::SignReviewStatus::Rejected);
        }

        // Verify 0 duplicate (start_ms, end_ms, original)
        let mut seen = std::collections::HashSet::new();
        for s in &all_signs {
            assert!(
                seen.insert((s.start_ms, s.end_ms, s.original.clone())),
                "Duplicate sign: {:?}",
                s
            );
        }

        // Verify 180s speed (baseline vs scene_full_mode)
        let t0 = std::time::Instant::now();
        let (base_cues, _) = scan_video_ocr_segment(
            &data_dir,
            &ffmpeg,
            &AppConfig {
                ocr_scene_text: false,
                ..cfg.clone()
            },
            &session,
            &tmp_dir,
            100,
            1500.0,
            180.0,
            50,
            &|_| {},
        )
        .await
        .unwrap();
        let base_dur = t0.elapsed().as_secs_f64();

        let t1 = std::time::Instant::now();
        let (new_cues, new_signs) = scan_video_ocr_segment(
            &data_dir,
            &ffmpeg,
            &cfg,
            &session,
            &tmp_dir,
            101,
            1500.0,
            180.0,
            50,
            &|_| {},
        )
        .await
        .unwrap();
        let new_dur = t1.elapsed().as_secs_f64();

        assert_eq!(base_cues.len(), new_cues.len(), "Bottom ROI cues must be preserved");
        for (a, b) in base_cues.iter().zip(new_cues.iter()) {
            assert_eq!((a.start_ms, a.end_ms, &a.original), (b.start_ms, b.end_ms, &b.original));
        }
        eprintln!(
            "180s BENCH: baseline={base_dur:.2}s, scene_full={new_dur:.2}s (ratio={:.2}x), signs={}",
            new_dur / base_dur.max(0.01),
            new_signs.len()
        );
        let _ = fs::remove_dir_all(&sandbox);
    }
}
