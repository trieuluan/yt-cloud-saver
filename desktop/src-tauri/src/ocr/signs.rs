use crate::ocr::pipeline::{char_similarity, is_noise_or_watermark_token, normalize_ocr_text};
use crate::ocr::{OcrTextBox, SignCue, SignKind, SignReviewStatus};

#[derive(Debug, Clone)]
pub struct FrameSignCandidate {
    pub text: String,
    pub confidence: f32,
    /// Normalized [0..1] in full video frame coordinates
    pub x: f32,
    pub y: f32,
    pub w: f32,
    pub h: f32,
    pub fg_hex: String,
    pub bg_hex: String,
    pub solid_plate: bool,
    pub font_style: String,
}

fn rgb_luma(r: u8, g: u8, b: u8) -> f32 {
    0.299 * (r as f32) + 0.587 * (g as f32) + 0.114 * (b as f32)
}

fn to_hex(r: u8, g: u8, b: u8) -> String {
    format!("#{r:02X}{g:02X}{b:02X}")
}

/// Samples foreground text color, background plate color, whether the region is a uniform plate,
/// and chooses `"serif"` vs `"sans"` style directly from the RGB buffer.
pub fn sample_sign_visual_style(
    rgb: &[u8],
    img_w: u32,
    img_h: u32,
    bx: f32,
    by: f32,
    bw: f32,
    bh: f32,
    full_h_pct: f32,
) -> (String, String, bool, String) {
    if img_w < 4 || img_h < 4 || rgb.len() < (img_w as usize * img_h as usize * 3) {
        return (
            "#FFFFFF".to_string(),
            "#111827".to_string(),
            false,
            "sans".to_string(),
        );
    }

    let x0 = ((bx * img_w as f32).floor() as i32).clamp(0, img_w as i32 - 1) as u32;
    let y0 = ((by * img_h as f32).floor() as i32).clamp(0, img_h as i32 - 1) as u32;
    let x1 = (((bx + bw) * img_w as f32).ceil() as i32).clamp((x0 + 1) as i32, img_w as i32) as u32;
    let y1 = (((by + bh) * img_h as f32).ceil() as i32).clamp((y0 + 1) as i32, img_h as i32) as u32;

    // Sample perimeter ring right around / inside edges of the box for background color
    let mut border_px: Vec<(u8, u8, u8, f32)> = Vec::new();
    let pad = 2u32;
    let rx0 = x0.saturating_sub(pad);
    let ry0 = y0.saturating_sub(pad);
    let rx1 = (x1 + pad).min(img_w);
    let ry1 = (y1 + pad).min(img_h);

    for py in ry0..ry1 {
        for px in rx0..rx1 {
            let on_edge = py <= ry0 + 1 || py + 2 >= ry1 || px <= rx0 + 1 || px + 2 >= rx1;
            if on_edge {
                let idx = ((py * img_w + px) as usize) * 3;
                let (r, g, b) = (rgb[idx], rgb[idx + 1], rgb[idx + 2]);
                border_px.push((r, g, b, rgb_luma(r, g, b)));
            }
        }
    }

    if border_px.is_empty() {
        return (
            "#FFFFFF".to_string(),
            "#111827".to_string(),
            false,
            "sans".to_string(),
        );
    }

    border_px.sort_by(|a, b| a.3.partial_cmp(&b.3).unwrap_or(std::cmp::Ordering::Equal));
    let mid = border_px[border_px.len() / 2];
    let (mut bg_r, mut bg_g, mut bg_b, bg_luma) = mid;

    let mean_luma: f32 = border_px.iter().map(|p| p.3).sum::<f32>() / (border_px.len() as f32);
    let variance: f32 = border_px
        .iter()
        .map(|p| {
            let d = p.3 - mean_luma;
            d * d
        })
        .sum::<f32>()
        / (border_px.len() as f32);
    let bg_std = variance.sqrt();
    let solid_plate = bg_std < 24.0;

    // Sample interior pixels with strongest contrast from background luma as glyph foreground color
    let mut interior: Vec<(u8, u8, u8, f32)> = Vec::new();
    let step_x = ((x1 - x0) / 32).max(1);
    let step_y = ((y1 - y0) / 16).max(1);
    let mut py = y0;
    while py < y1 {
        let mut px = x0;
        while px < x1 {
            let idx = ((py * img_w + px) as usize) * 3;
            let (r, g, b) = (rgb[idx], rgb[idx + 1], rgb[idx + 2]);
            let diff = (rgb_luma(r, g, b) - bg_luma).abs();
            interior.push((r, g, b, diff));
            px += step_x;
        }
        py += step_y;
    }

    interior.sort_by(|a, b| b.3.partial_cmp(&a.3).unwrap_or(std::cmp::Ordering::Equal));
    let top_n = (interior.len() / 8).clamp(1, 24);
    let mut sum_r = 0u32;
    let mut sum_g = 0u32;
    let mut sum_b = 0u32;
    for &(r, g, b, _) in &interior[..top_n] {
        sum_r += r as u32;
        sum_g += g as u32;
        sum_b += b as u32;
    }
    let mut fg_r = (sum_r / top_n as u32) as u8;
    let mut fg_g = (sum_g / top_n as u32) as u8;
    let mut fg_b = (sum_b / top_n as u32) as u8;

    // Enforce crisp legibility contrast between fg and bg
    let fg_luma = rgb_luma(fg_r, fg_g, fg_b);
    if (fg_luma - bg_luma).abs() < 85.0 {
        if bg_luma > 140.0 {
            // Light plate -> dark text
            fg_r = fg_r.min(28);
            fg_g = fg_g.min(32);
            fg_b = fg_b.min(42);
            bg_r = bg_r.max(225);
            bg_g = bg_g.max(225);
            bg_b = bg_b.max(225);
        } else {
            // Dark/medium scene -> darken bg slightly & brighten fg
            bg_r = (bg_r as f32 * 0.55) as u8;
            bg_g = (bg_g as f32 * 0.55) as u8;
            bg_b = (bg_b as f32 * 0.60) as u8;
            fg_r = fg_r.max(242);
            fg_g = fg_g.max(242);
            fg_b = fg_b.max(235);
        }
    }

    let is_vertical = (bh * img_h as f32) > 1.75 * (bw * img_w as f32);
    let is_gold_or_warm = fg_r > 200 && fg_g > 165 && fg_r.saturating_sub(fg_b) > 45;
    let font_style = if full_h_pct >= 5.2 || is_vertical || is_gold_or_warm {
        "serif".to_string()
    } else {
        "sans".to_string()
    };

    (
        to_hex(fg_r, fg_g, fg_b),
        to_hex(bg_r, bg_g, bg_b),
        solid_plate,
        font_style,
    )
}

/// Returns `true` when `b` sits inside the centered bottom hardsub dialogue band.
/// Off-center lower-thirds (e.g. left-aligned location cards) are preserved.
pub fn is_bottom_dialogue_box(b: &OcrTextBox, dialogue_band_top: f32) -> bool {
    let cx = b.center_x();
    let cy = b.center_y();
    cy >= dialogue_band_top && (0.22..=0.78).contains(&cx)
}

fn cjk_char_count(text: &str) -> usize {
    text.chars()
        .filter(|&c| {
            ('\u{4E00}'..='\u{9FFF}').contains(&c)
                || ('\u{3400}'..='\u{4DBF}').contains(&c)
                || ('\u{3040}'..='\u{30FF}').contains(&c)
                || ('\u{AC00}'..='\u{D7AF}').contains(&c)
        })
        .count()
}

fn is_decorative_latin_text(text: &str) -> bool {
    let trimmed = text.trim();
    if trimmed.is_empty() || cjk_char_count(trimmed) > 0 {
        return false;
    }
    let words: Vec<&str> = trimmed.split_whitespace().collect();
    let alpha_count = trimmed.chars().filter(|c| c.is_ascii_alphabetic()).count();
    let total_non_ws = trimmed.chars().filter(|c| !c.is_whitespace()).count();
    alpha_count >= 2 && total_non_ws > 0 && (alpha_count as f32 / total_non_ws as f32) >= 0.65 && words.len() <= 5
}

/// Groups nearby lines in a single upper-frame (e.g. Character Name + Title right below it)
/// into unified `FrameSignCandidate` blocks mapped to full-video normalized coordinates `[0..1]`.
pub fn extract_frame_signs(
    boxes: &[OcrTextBox],
    rgb: &[u8],
    img_w: u32,
    img_h: u32,
    upper_height_ratio: f32,
) -> Vec<FrameSignCandidate> {
    extract_frame_signs_inner(boxes, rgb, img_w, img_h, upper_height_ratio, None)
}

/// Extracts scene text & sign candidates from a full video frame `[0..1]`,
/// excluding only the centered bottom hardsub dialogue band.
pub fn extract_frame_signs_full(
    boxes: &[OcrTextBox],
    rgb: &[u8],
    img_w: u32,
    img_h: u32,
    dialogue_band_top: f32,
) -> Vec<FrameSignCandidate> {
    extract_frame_signs_inner(boxes, rgb, img_w, img_h, 1.0, Some(dialogue_band_top))
}

fn extract_frame_signs_inner(
    boxes: &[OcrTextBox],
    rgb: &[u8],
    img_w: u32,
    img_h: u32,
    upper_height_ratio: f32,
    dialogue_band_top: Option<f32>,
) -> Vec<FrameSignCandidate> {
    let min_full_h = if dialogue_band_top.is_some() { 0.018 } else { 0.022 };
    let min_conf = if dialogue_band_top.is_some() { 0.45 } else { 0.48 };
    let mut filtered: Vec<OcrTextBox> = boxes
        .iter()
        .filter(|b| {
            if let Some(band_top) = dialogue_band_top {
                if is_bottom_dialogue_box(b, band_top) {
                    return false;
                }
            }
            let clean = normalize_ocr_text(&b.text);
            b.confidence >= min_conf
                && !clean.is_empty()
                && !is_noise_or_watermark_token(&clean)
                && b.height * upper_height_ratio >= min_full_h
        })
        .cloned()
        .collect();

    if filtered.is_empty() {
        return Vec::new();
    }

    filtered.sort_by(|a, b| {
        a.y.partial_cmp(&b.y)
            .unwrap_or(std::cmp::Ordering::Equal)
            .then_with(|| a.x.partial_cmp(&b.x).unwrap_or(std::cmp::Ordering::Equal))
    });

    // Cluster stacked lines without combining independent side-by-side columns.
    let mut groups: Vec<Vec<OcrTextBox>> = Vec::new();
    for b in filtered {
        let mut attached = false;
        for grp in groups.iter_mut() {
            if grp.len() >= 4 {
                continue;
            }
            let last = grp.last().unwrap();
            let v_gap = b.y - (last.y + last.height);
            let overlap_x = (b.x + b.width).min(last.x + last.width) - b.x.max(last.x);
            let min_w = b.width.min(last.width).max(0.01);
            let stacked_horiz =
                v_gap >= -0.040 && v_gap <= 0.045 && (overlap_x / min_w) >= 0.35;

            if stacked_horiz {
                grp.push(b.clone());
                attached = true;
                break;
            }
        }
        if !attached {
            groups.push(vec![b]);
        }
    }

    let mut out = Vec::with_capacity(groups.len());
    for grp in groups {
        let min_x = grp.iter().map(|b| b.x).fold(1.0f32, f32::min);
        let min_y = grp.iter().map(|b| b.y).fold(1.0f32, f32::min);
        let max_x = grp.iter().map(|b| b.x + b.width).fold(0.0f32, f32::max);
        let max_y = grp.iter().map(|b| b.y + b.height).fold(0.0f32, f32::max);
        let bw = (max_x - min_x).clamp(0.02, 1.0);
        let bh = (max_y - min_y).clamp(0.02, 1.0);

        let full_y = (min_y * upper_height_ratio).clamp(0.0, 0.95);
        let full_h = (bh * upper_height_ratio).clamp(0.02, 0.50);

        // Skip tiny corner logos near extreme top-left / top-right
        let cx = min_x + bw * 0.5;
        if full_y < 0.10 && (cx < 0.16 || cx > 0.84) && bw < 0.24 {
            continue;
        }

        let joined_text = grp
            .iter()
            .map(|b| b.text.trim())
            .filter(|s| !s.is_empty())
            .collect::<Vec<_>>()
            .join(" · ");
        let avg_conf = grp.iter().map(|b| b.confidence).sum::<f32>() / (grp.len() as f32);

        let (fg_hex, bg_hex, solid_plate, font_style) = sample_sign_visual_style(
            rgb,
            img_w,
            img_h,
            min_x,
            min_y,
            bw,
            bh,
            full_h * 100.0,
        );

        out.push(FrameSignCandidate {
            text: joined_text,
            confidence: avg_conf,
            x: min_x,
            y: full_y,
            w: bw,
            h: full_h,
            fg_hex,
            bg_hex,
            solid_plate,
            font_style,
        });
    }
    out
}

#[derive(Debug, Clone)]
struct SignTrack {
    start_ms: u64,
    end_ms: u64,
    last_seen_ms: u64,
    best_text: String,
    best_score: f32,
    best_ms: u64,
    best_conf: f32,
    frames: usize,
    x: f32,
    y: f32,
    w: f32,
    h: f32,
    min_cx: f32,
    max_cx: f32,
    min_cy: f32,
    max_cy: f32,
    fg_hex: String,
    bg_hex: String,
    solid_plate: bool,
    font_style: String,
}

fn text_matches_track(a: &str, b: &str) -> f32 {
    let sim = char_similarity(a, b);
    if sim >= 0.72 {
        return sim;
    }
    let na = normalize_ocr_text(a);
    let nb = normalize_ocr_text(b);
    let min_chars = na.chars().count().min(nb.chars().count());
    if min_chars >= 4 && (na.contains(&nb) || nb.contains(&na)) {
        return 0.78;
    }
    sim
}

fn classify_sign(trk: &SignTrack, filter_decorative: bool) -> (SignKind, SignReviewStatus, String) {
    let cy = trk.y + trk.h * 0.5;
    let jitter = (trk.max_cx - trk.min_cx).max(trk.max_cy - trk.min_cy);

    if is_decorative_latin_text(&trk.best_text)
        && trk.w < 0.28
        && (!trk.solid_plate || (0.40..=0.86).contains(&cy) || jitter >= 0.015)
    {
        let status = if filter_decorative {
            SignReviewStatus::Rejected
        } else {
            SignReviewStatus::Pending
        };
        return (
            SignKind::Decorative,
            status,
            "Chữ trang trí / áo · Mặc định bỏ".to_string(),
        );
    }

    if trk.frames == 1 {
        return (
            SignKind::Scene,
            SignReviewStatus::Pending,
            "Cảnh ngắn 1 khung · Cần duyệt".to_string(),
        );
    }

    let is_narrative = trk.best_conf >= 0.80
        && trk.frames >= 3
        && !is_decorative_latin_text(&trk.best_text)
        && (trk.y < 0.28
            || trk.y > 0.65
            || trk.h > trk.w * 1.4
            || trk.best_text.contains('·'));

    if is_narrative {
        (SignKind::Narrative, SignReviewStatus::Approved, String::new())
    } else {
        (
            SignKind::Scene,
            SignReviewStatus::Pending,
            "Chữ cảnh ngoài hardsub · Chờ duyệt".to_string(),
        )
    }
}

/// Merges sign observations into stable `SignCue`s, tolerating 1-frame dips (`max_gap_ms`),
/// retaining single-frame high-confidence scene cuts, and classifying decorative clothing text.
pub fn merge_sign_frames(
    timed_frames: &[(u64, Vec<FrameSignCandidate>)],
    step_ms: u64,
) -> Vec<SignCue> {
    merge_sign_frames_with_options(timed_frames, step_ms, step_ms.max(1000), true, false)
}

pub fn merge_sign_frames_with_options(
    timed_frames: &[(u64, Vec<FrameSignCandidate>)],
    step_ms: u64,
    max_gap_ms: u64,
    filter_decorative: bool,
    allow_single_frame_high_conf: bool,
) -> Vec<SignCue> {
    if timed_frames.is_empty() {
        return Vec::new();
    }
    let total_frames = timed_frames.len();
    let mut active: Vec<SignTrack> = Vec::new();
    let mut finished: Vec<SignTrack> = Vec::new();

    for (ts_ms, cands) in timed_frames {
        let mut still_active = Vec::with_capacity(active.len());
        for trk in active {
            if ts_ms.saturating_sub(trk.last_seen_ms) > max_gap_ms {
                finished.push(trk);
            } else {
                still_active.push(trk);
            }
        }
        active = still_active;

        let mut matched_active = vec![false; active.len()];
        for cand in cands {
            let cand_cx = cand.x + cand.w * 0.5;
            let cand_cy = cand.y + cand.h * 0.5;
            let mut best_idx = None;
            let mut best_sim = 0.0f32;
            for (idx, trk) in active.iter().enumerate() {
                if matched_active[idx] {
                    continue;
                }
                let dx = ((trk.x + trk.w * 0.5) - cand_cx).abs();
                let dy = ((trk.y + trk.h * 0.5) - cand_cy).abs();
                if dx > 0.10 || dy > 0.10 {
                    continue;
                }
                let sim = text_matches_track(&trk.best_text, &cand.text);
                if sim >= 0.72 && sim > best_sim {
                    best_sim = sim;
                    best_idx = Some(idx);
                }
            }

            let cand_score = cand.confidence * (cand.text.chars().count().max(1) as f32).sqrt();
            if let Some(idx) = best_idx {
                matched_active[idx] = true;
                let trk = &mut active[idx];
                trk.end_ms = (*ts_ms + step_ms).max(trk.end_ms);
                trk.last_seen_ms = *ts_ms;
                trk.frames += 1;
                trk.min_cx = trk.min_cx.min(cand_cx);
                trk.max_cx = trk.max_cx.max(cand_cx);
                trk.min_cy = trk.min_cy.min(cand_cy);
                trk.max_cy = trk.max_cy.max(cand_cy);
                if cand_score > trk.best_score {
                    trk.best_score = cand_score;
                    trk.best_ms = *ts_ms;
                    trk.best_conf = cand.confidence;
                    trk.best_text = cand.text.clone();
                    trk.x = cand.x;
                    trk.y = cand.y;
                    trk.w = cand.w;
                    trk.h = cand.h;
                    trk.fg_hex = cand.fg_hex.clone();
                    trk.bg_hex = cand.bg_hex.clone();
                    trk.solid_plate = cand.solid_plate;
                    trk.font_style = cand.font_style.clone();
                }
            } else {
                active.push(SignTrack {
                    start_ms: *ts_ms,
                    end_ms: *ts_ms + step_ms,
                    last_seen_ms: *ts_ms,
                    best_text: cand.text.clone(),
                    best_score: cand_score,
                    best_ms: *ts_ms,
                    best_conf: cand.confidence,
                    frames: 1,
                    x: cand.x,
                    y: cand.y,
                    w: cand.w,
                    h: cand.h,
                    min_cx: cand_cx,
                    max_cx: cand_cx,
                    min_cy: cand_cy,
                    max_cy: cand_cy,
                    fg_hex: cand.fg_hex.clone(),
                    bg_hex: cand.bg_hex.clone(),
                    solid_plate: cand.solid_plate,
                    font_style: cand.font_style.clone(),
                });
                matched_active.push(true);
            }
        }
    }
    finished.extend(active);

    // Count total occurrences of normalized text across the segment to drop recurring watermarks
    let mut text_frame_counts: std::collections::HashMap<String, usize> =
        std::collections::HashMap::new();
    for trk in &finished {
        *text_frame_counts
            .entry(normalize_ocr_text(&trk.best_text))
            .or_insert(0) += trk.frames;
    }

    let max_allowed_frames = if total_frames >= 60 {
        ((total_frames as f32) * 0.28).ceil() as usize
    } else {
        usize::MAX
    };

    let min_dur_ms = if allow_single_frame_high_conf { 900 } else { 1400 };
    let mut signs: Vec<SignCue> = finished
        .into_iter()
        .filter(|trk| {
            let dur = trk.end_ms.saturating_sub(trk.start_ms);
            let norm = normalize_ocr_text(&trk.best_text);
            let total_occ = text_frame_counts.get(&norm).copied().unwrap_or(0);
            if norm.is_empty() || total_occ > max_allowed_frames || dur > 18_000 {
                return false;
            }
            if trk.frames >= 2 && dur >= min_dur_ms {
                return true;
            }
            allow_single_frame_high_conf
                && trk.frames == 1
                && trk.best_conf >= 0.85
                && cjk_char_count(&trk.best_text) >= 2
                && trk.h >= 0.035
        })
        .map(|trk| {
            let end_ms = if trk.frames == 1 {
                trk.end_ms.max(trk.start_ms + 1200)
            } else {
                trk.end_ms
            };
            let (kind, review_status, note) = classify_sign(&trk, filter_decorative);
            SignCue {
                start_ms: trk.start_ms,
                end_ms,
                original: trk.best_text,
                translated: String::new(),
                x_pct: (trk.x * 100.0).clamp(1.0, 96.0),
                y_pct: (trk.y * 100.0).clamp(1.0, 88.0),
                w_pct: (trk.w * 100.0).clamp(4.0, 92.0),
                h_pct: (trk.h * 100.0).clamp(2.5, 45.0),
                fg_hex: trk.fg_hex,
                bg_hex: trk.bg_hex,
                solid_plate: trk.solid_plate,
                font_style: trk.font_style,
                font_override: None,
                kind,
                review_status,
                confidence: trk.best_conf,
                evidence_file: None,
                evidence_ms: Some(trk.best_ms),
                note,
            }
        })
        .collect();

    dedupe_and_merge_signs(&mut signs);
    signs
}

/// Deduplicates overlapping or immediately adjacent `SignCue`s with matching text & screen box.
pub fn dedupe_and_merge_signs(signs: &mut Vec<SignCue>) {
    if signs.len() <= 1 {
        return;
    }
    signs.sort_by_key(|s| (s.start_ms, s.end_ms));
    let mut merged: Vec<SignCue> = Vec::with_capacity(signs.len());
    for cand in signs.drain(..) {
        let cand_cx = cand.x_pct + cand.w_pct * 0.5;
        let cand_cy = cand.y_pct + cand.h_pct * 0.5;
        let match_idx = merged.iter().rposition(|prev| {
            if cand.start_ms > prev.end_ms + 1200 {
                return false;
            }
            if cand.start_ms < prev.end_ms
                && (cand.x_pct >= prev.x_pct + prev.w_pct
                    || prev.x_pct >= cand.x_pct + cand.w_pct)
            {
                return false;
            }
            let prev_cx = prev.x_pct + prev.w_pct * 0.5;
            let prev_cy = prev.y_pct + prev.h_pct * 0.5;
            let dx = (prev_cx - cand_cx).abs();
            let dy = (prev_cy - cand_cy).abs();
            let sim = text_matches_track(&prev.original, &cand.original);
            dx <= 14.0 && dy <= 16.0 && sim >= 0.78
        });
        if let Some(idx) = match_idx {
            let prev = &mut merged[idx];
            prev.end_ms = prev.end_ms.max(cand.end_ms);
            prev.confidence = prev.confidence.max(cand.confidence);
            if cand.original.chars().count() > prev.original.chars().count()
                && cand.confidence >= prev.confidence - 0.1
            {
                prev.original = cand.original;
            }
            if prev.translated.is_empty() && !cand.translated.is_empty() {
                prev.translated = cand.translated;
            }
            if prev.evidence_file.is_none() && cand.evidence_file.is_some() {
                prev.evidence_file = cand.evidence_file;
                prev.evidence_ms = cand.evidence_ms;
                prev.x_pct = cand.x_pct;
                prev.y_pct = cand.y_pct;
                prev.w_pct = cand.w_pct;
                prev.h_pct = cand.h_pct;
                prev.fg_hex = cand.fg_hex;
                prev.bg_hex = cand.bg_hex;
                prev.solid_plate = cand.solid_plate;
                prev.font_style = cand.font_style;
            }
            if cand.review_status == SignReviewStatus::Approved && prev.review_status == SignReviewStatus::Pending {
                prev.review_status = SignReviewStatus::Approved;
                prev.kind = cand.kind;
                prev.note.clear();
            }
        } else {
            merged.push(cand);
        }
    }
    *signs = merged;
}

#[cfg(test)]
mod tests {
    use super::*;

    fn mk_box(text: &str, conf: f32, x: f32, y: f32, w: f32, h: f32) -> OcrTextBox {
        OcrTextBox {
            text: text.to_string(),
            confidence: conf,
            x,
            y,
            width: w,
            height: h,
        }
    }

    fn dummy_rgb(w: u32, h: u32) -> Vec<u8> {
        vec![24u8; (w * h * 3) as usize]
    }

    #[test]
    fn preserves_vertical_side_by_side_nameplate_columns() {
        let rgb = dummy_rgb(640, 360);
        let boxes = vec![
            mk_box("王教授", 1.0, 0.169, 0.328, 0.059, 0.367),
            mk_box("江城大学", 0.9, 0.119, 0.272, 0.028, 0.172),
        ];
        let cands = extract_frame_signs_full(&boxes, &rgb, 640, 360, 0.789);
        assert_eq!(cands.len(), 2);
        let name = cands.iter().find(|candidate| candidate.text == "王教授").unwrap();
        let title = cands.iter().find(|candidate| candidate.text == "江城大学").unwrap();
        assert!((name.x - 0.169).abs() < 0.001);
        assert!((title.x - 0.119).abs() < 0.001);
        assert_ne!(name.y, title.y);
    }

    #[test]
    fn preserves_same_style_vertical_sentence_columns_as_separate_cues() {
        let rgb = dummy_rgb(640, 360);
        let boxes = vec![
            mk_box("天地", 1.0, 0.30, 0.25, 0.04, 0.20),
            mk_box("玄黄", 1.0, 0.25, 0.25, 0.04, 0.20),
        ];
        let candidates = extract_frame_signs_full(&boxes, &rgb, 640, 360, 0.8);
        assert_eq!(candidates.len(), 2);
        assert!(candidates.iter().any(|candidate| candidate.text == "天地"));
        assert!(candidates.iter().any(|candidate| candidate.text == "玄黄"));
        assert_eq!(candidates[0].fg_hex, candidates[1].fg_hex);
    }

    #[test]
    fn preserves_lower_third_straddling_roi_y_top_while_excluding_centered_dialogue() {
        let rgb = dummy_rgb(640, 360);
        let boxes = vec![
            mk_box("老城区深巷", 1.0, 0.066, 0.739, 0.209, 0.078),
            mk_box("陈默家附近", 1.0, 0.097, 0.828, 0.147, 0.056),
            mk_box("你也得背我", 1.0, 0.419, 0.883, 0.162, 0.067),
        ];
        let cands = extract_frame_signs_full(&boxes, &rgb, 640, 360, 0.789);
        assert_eq!(cands.len(), 1);
        assert_eq!(cands[0].text, "老城区深巷 · 陈默家附近");
    }

    #[test]
    fn merges_progressive_reveal_and_one_frame_confidence_dip() {
        let rgb = dummy_rgb(640, 360);
        let f1 = extract_frame_signs_full(
            &[mk_box("再乱动，今晚分房睡。", 1.0, 0.272, 0.465, 0.439, 0.155)],
            &rgb,
            640,
            360,
            0.789,
        );
        let f2 = extract_frame_signs_full(
            &[
                mk_box("静音模式。", 1.0, 0.278, 0.387, 0.178, 0.107),
                mk_box("再乱动，今晚分房睡。", 1.0, 0.272, 0.465, 0.439, 0.155),
            ],
            &rgb,
            640,
            360,
            0.789,
        );
        let paper = merge_sign_frames_with_options(&[(0, f1), (500, f2)], 500, 1050, true, true);
        assert_eq!(paper.len(), 1);
        assert_eq!(paper[0].original, "静音模式。 · 再乱动，今晚分房睡。");
        assert_eq!(paper[0].evidence_ms, Some(500));
        assert_eq!(paper[0].review_status, SignReviewStatus::Pending);

        let m = extract_frame_signs_full(
            &[mk_box("生活超市", 0.50, 0.34, 0.12, 0.48, 0.23)],
            &rgb,
            640,
            360,
            0.789,
        );
        let market = merge_sign_frames_with_options(
            &[(1000, m.clone()), (2000, m.clone()), (3000, vec![]), (4000, m)],
            1000,
            2050,
            true,
            true,
        );
        assert_eq!(market.len(), 1);
        assert_eq!(market[0].original, "生活超市");
    }

    #[test]
    fn classifies_short_latin_moving_chest_text_as_decorative() {
        let rgb = dummy_rgb(640, 360);
        let f1 = extract_frame_signs_full(
            &[mk_box("I'm yours", 1.0, 0.234, 0.644, 0.066, 0.033)],
            &rgb,
            640,
            360,
            0.789,
        );
        let f2 = extract_frame_signs_full(
            &[mk_box("I'm yours", 1.0, 0.258, 0.659, 0.068, 0.045)],
            &rgb,
            640,
            360,
            0.789,
        );
        let signs = merge_sign_frames_with_options(&[(0, f1), (1000, f2)], 1000, 1050, true, true);
        assert_eq!(signs.len(), 1);
        assert_eq!(signs[0].kind, SignKind::Decorative);
        assert_eq!(signs[0].review_status, SignReviewStatus::Rejected);
    }

    #[test]
    fn retains_single_frame_high_confidence_short_cut_as_pending() {
        let rgb = dummy_rgb(640, 360);
        let f1 = extract_frame_signs_full(
            &[mk_box("江城大学", 1.0, 0.059, 0.510, 0.197, 0.085)],
            &rgb,
            640,
            360,
            0.789,
        );
        let signs = merge_sign_frames_with_options(&[(1930_000, f1)], 500, 1050, true, true);
        assert_eq!(signs.len(), 1);
        assert_eq!(signs[0].original, "江城大学");
        assert_eq!(signs[0].review_status, SignReviewStatus::Pending);
        assert!(signs[0].end_ms - signs[0].start_ms >= 1200);
        assert_eq!(signs[0].evidence_ms, Some(1930_000));
        let mut legacy = serde_json::to_value(&signs[0]).unwrap();
        legacy.as_object_mut().unwrap().remove("evidenceMs");
        let legacy: SignCue = serde_json::from_value(legacy).unwrap();
        assert_eq!(legacy.evidence_ms, None);
        assert_eq!(legacy.evidence_time_ms(), legacy.start_ms);
    }

    #[test]
    fn dedupe_and_merge_signs_collapses_boundary_duplicates() {
        let mut signs = vec![
            SignCue {
                start_ms: 179_000,
                end_ms: 180_000,
                original: "王教授".into(),
                translated: "Giáo sư Vương".into(),
                x_pct: 16.0,
                y_pct: 32.0,
                w_pct: 6.0,
                h_pct: 35.0,
                fg_hex: "#fff".into(),
                bg_hex: "#000".into(),
                solid_plate: false,
                font_style: "serif".into(),
                font_override: None,
                kind: SignKind::Narrative,
                review_status: SignReviewStatus::Approved,
                confidence: 1.0,
                evidence_file: None,
                evidence_ms: None,
                note: String::new(),
            },
            SignCue {
                start_ms: 180_000,
                end_ms: 182_000,
                original: "王教授".into(),
                translated: String::new(),
                x_pct: 16.5,
                y_pct: 32.5,
                w_pct: 6.0,
                h_pct: 35.0,
                fg_hex: "#fff".into(),
                bg_hex: "#000".into(),
                solid_plate: false,
                font_style: "serif".into(),
                font_override: None,
                kind: SignKind::Narrative,
                review_status: SignReviewStatus::Approved,
                confidence: 0.9,
                evidence_file: Some("second.jpg".into()),
                evidence_ms: Some(180_500),
                note: String::new(),
            },
        ];
        dedupe_and_merge_signs(&mut signs);
        assert_eq!(signs.len(), 1);
        assert_eq!(signs[0].start_ms, 179_000);
        assert_eq!(signs[0].end_ms, 182_000);
        assert_eq!(signs[0].translated, "Giáo sư Vương");
        assert_eq!(signs[0].evidence_file.as_deref(), Some("second.jpg"));
        assert_eq!(signs[0].evidence_ms, Some(180_500));
        assert_eq!(signs[0].x_pct, 16.5);
        let mut adjacent = signs[0].clone();
        adjacent.x_pct += 8.0;
        signs.push(adjacent);
        dedupe_and_merge_signs(&mut signs);
        assert_eq!(signs.len(), 2);
    }
}
