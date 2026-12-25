use crate::ocr::{OcrBackend, OcrTextBox};

#[derive(Clone, Copy, Debug)]
struct Rect { x: usize, y: usize, w: usize, h: usize }

#[derive(Clone, Debug)]
pub(super) struct Column {
    bounds: Rect,
    cells: Vec<Rect>,
    color: [u8; 3],
    width: usize,
}

pub(super) fn find_vertical_columns(rgb: &[u8], w: u32, h: u32, roi_y_top: f32) -> Vec<Column> {
    let (w, h) = (w as usize, h as usize);
    if w == 0 || h == 0 || rgb.len() != w * h * 3 { return Vec::new(); }
    let bottom = ((roi_y_top.clamp(0.0, 1.0) * h as f32) as usize).min(h);
    let radius = (h / 24).max(2);
    let scan_h = (bottom + radius + 1).min(h);
    let stride = w + 1;
    let mut sums = vec![[0u32; 2]; (w + 1) * (scan_h + 1)];
    let mut values = vec![[0u8; 2]; w * scan_h];
    for y in 0..scan_h {
        let mut row = [0u32; 2];
        for x in 0..w {
            let p = &rgb[(y * w + x) * 3..][..3];
            let max = *p.iter().max().unwrap();
            let min = *p.iter().min().unwrap();
            let v = [((p[0] as u16 * 77 + p[1] as u16 * 150 + p[2] as u16 * 29) >> 8) as u8, max - min];
            values[y * w + x] = v;
            for k in 0..2 { row[k] += v[k] as u32; sums[(y + 1) * stride + x + 1][k] = sums[y * stride + x + 1][k] + row[k]; }
        }
    }
    let mut mask = vec![0u8; w * bottom];
    for y in 0..bottom {
        let y0 = y.saturating_sub(radius);
        let y1 = (y + radius + 1).min(scan_h);
        let row_y0 = y0 * stride;
        let row_y1 = y1 * stride;
        let dy = (y1 - y0) as u32;
        for x in 0..w {
            let x0 = x.saturating_sub(radius);
            let x1 = (x + radius + 1).min(w);
            let area = (x1 - x0) as u32 * dy;
            for k in 0..2 {
                let sum = sums[row_y1 + x1][k] + sums[row_y0 + x0][k] - sums[row_y0 + x1][k] - sums[row_y1 + x0][k];
                let mean = (sum / area) as u8;
                if values[y * w + x][k] > mean.saturating_add(if k == 0 { 35 } else { 40 }) { mask[y * w + x] = 1; }
            }
        }
    }
    let mut dilated = vec![false; w * h];
    let gap = (h / 360).max(1);
    for y in 0..bottom { for x in 0..w {
        if mask[y * w + x] == 0 { continue; }
        for yy in y.saturating_sub(gap)..=(y + gap).min(bottom.saturating_sub(1)) {
            for xx in x.saturating_sub(gap)..=(x + gap).min(w - 1) { dilated[yy * w + xx] = true; }
        }
    }}
    let mut cells = Vec::new();
    for y in 0..bottom { for x in 0..w {
        if !dilated[y * w + x] { continue; }
        dilated[y * w + x] = false;
        let mut stack = vec![(x, y)];
        let (mut x0, mut x1, mut y0, mut y1) = (x, x, y, y);
        while let Some((xx, yy)) = stack.pop() {
            x0 = x0.min(xx); x1 = x1.max(xx); y0 = y0.min(yy); y1 = y1.max(yy);
            for (nx, ny) in [(xx.saturating_sub(1), yy), ((xx + 1).min(w - 1), yy), (xx, yy.saturating_sub(1)), (xx, (yy + 1).min(bottom - 1))] {
                if dilated[ny * w + nx] { dilated[ny * w + nx] = false; stack.push((nx, ny)); }
            }
        }
        let rect = Rect { x: x0, y: y0, w: x1 - x0 + 1, h: y1 - y0 + 1 };
        let size = (h / 100).max(3);
        if rect.w >= size && rect.h >= size && rect.w <= h / 6 && rect.h <= h / 6 && rect.w * 3 >= rect.h && rect.h * 3 >= rect.w { cells.push(rect); }
    }}
    cells.sort_by_key(|cell| cell.y);
    let mut columns = Vec::new();
    for first in 0..cells.len() {
        let mut chain = vec![cells[first]];
        for candidate in cells.iter().skip(first + 1) {
            let last = *chain.last().unwrap();
            let dx = (candidate.x as isize * 2 + candidate.w as isize - last.x as isize * 2 - last.w as isize).unsigned_abs();
            let vertical_gap = candidate.y.saturating_sub(last.y + last.h);
            if candidate.y >= last.y + last.h && dx * 10 <= last.w.max(candidate.w) * 7 && candidate.w.min(last.w) * 2 >= candidate.w.max(last.w) && vertical_gap <= last.h.max(candidate.h) {
                chain.push(*candidate);
            }
        }
        if chain.len() < 2 || chain.iter().any(|c| c.w.min(c.h) * 2 < c.w.max(c.h)) { continue; }
        let min_h = chain.iter().map(|cell| cell.h).min().unwrap();
        let max_h = chain.iter().map(|cell| cell.h).max().unwrap();
        if min_h * 2 < max_h { continue; }
        let x0 = chain.iter().map(|c| c.x).min().unwrap();
        let x1 = chain.iter().map(|c| c.x + c.w).max().unwrap();
        let y0 = chain[0].y;
        let y1 = chain.last().unwrap().y + chain.last().unwrap().h;
        if x1 - x0 < (h / 45).max(3) || y1 - y0 < (h / 18).max(8) { continue; }
        if columns.iter().any(|c: &Column| c.bounds.x.abs_diff(x0) < c.bounds.w / 2 && c.bounds.y <= y0 && c.bounds.y + c.bounds.h >= y1) { continue; }
        let mut sum = [0u64; 3]; let mut count = 0u64;
        for cell in &chain { for yy in cell.y..cell.y + cell.h { for xx in cell.x..cell.x + cell.w {
            if mask[yy * w + xx] != 0 { for k in 0..3 { sum[k] += rgb[(yy * w + xx) * 3 + k] as u64; } count += 1; }
        }}}
        columns.push(Column { bounds: Rect { x: x0, y: y0, w: x1 - x0, h: y1 - y0 }, cells: chain, color: sum.map(|v| (v / count.max(1)) as u8), width: w });
    }
    columns.sort_by_key(|column| {
        let square: usize = column.cells.iter().map(|cell| 100 * cell.w.min(cell.h) / cell.w.max(cell.h)).sum();
        std::cmp::Reverse((column.cells.len().min(5), square / column.cells.len()))
    });
    columns
}

pub(super) fn stroke_color(column: &Column) -> Option<String> {
    let min = *column.color.iter().min()?;
    let max = *column.color.iter().max()?;
    (max - min >= 40).then(|| format!("#{:02X}{:02X}{:02X}", column.color[0], column.color[1], column.color[2]))
}

pub(super) fn match_column(a: &Column, b: &Column) -> bool {
    a.cells.len() == b.cells.len() && a.bounds.x.abs_diff(b.bounds.x) <= a.bounds.w / 2 && a.bounds.y.abs_diff(b.bounds.y) <= a.bounds.w / 2 && a.color.iter().zip(b.color).all(|(a,b)| a.abs_diff(b) < 65)
}

pub(super) fn box_from_column(column: &Column, text: String, confidence: f32, height: u32) -> OcrTextBox {
    let r = column.bounds;
    OcrTextBox {
        text,
        confidence,
        x: r.x as f32 / column.width.max(1) as f32,
        y: r.y as f32 / height.max(1) as f32,
        width: r.w as f32 / column.width.max(1) as f32,
        height: r.h as f32 / height.max(1) as f32,
    }
}

pub(super) fn frame_mostly_unchanged(prev_rgb: &[u8], cur_rgb: &[u8], w: u32, h: u32, roi_y_top: f32) -> bool {
    let (w, h) = (w as usize, h as usize);
    if w == 0 || h == 0 || prev_rgb.len() != w * h * 3 || cur_rgb.len() != prev_rgb.len() { return false; }
    let bottom = ((roi_y_top.clamp(0.0, 1.0) * h as f32) as usize).min(h);
    let (mut total, mut changed, mut samples) = (0u64, 0usize, 0usize);
    for y in (0..bottom).step_by(8) {
        for x in (0..w).step_by(8) {
            let p = (y * w + x) * 3;
            let diff = (prev_rgb[p].abs_diff(cur_rgb[p]) as u64
                + prev_rgb[p + 1].abs_diff(cur_rgb[p + 1]) as u64
                + prev_rgb[p + 2].abs_diff(cur_rgb[p + 2]) as u64) / 3;
            total += diff;
            if diff > 20 { changed += 1; }
            samples += 1;
        }
    }
    samples > 0 && total * 2 < samples as u64 * 5 && changed * 50 < samples
}

pub(super) fn column_unchanged(a: &Column, a_rgb: &[u8], b: &Column, b_rgb: &[u8], w: u32, h: u32) -> bool {
    if !match_column(a, b) { return false; }
    let (w, h) = (w as usize, h as usize);
    if a_rgb.len() != w * h * 3 || b_rgb.len() != a_rgb.len() { return false; }
    let r = b.bounds;
    let (x1, y1) = ((r.x + r.w).min(w), (r.y + r.h).min(h));
    let (mut total, mut samples) = (0u64, 0usize);
    for y in (r.y..y1).step_by(2) {
        for x in (r.x..x1).step_by(2) {
            let p = (y * w + x) * 3;
            total += (a_rgb[p].abs_diff(b_rgb[p]) as u64
                + a_rgb[p + 1].abs_diff(b_rgb[p + 1]) as u64
                + a_rgb[p + 2].abs_diff(b_rgb[p + 2]) as u64) / 3;
            samples += 1;
        }
    }
    samples > 0 && total < samples as u64 * 14
}

pub(super) fn column_present(column: &Column, rgb: &[u8], w: u32, h: u32) -> bool {
    let (w, h) = (w as usize, h as usize);
    if w == 0 || h == 0 || rgb.len() != w * h * 3 || column.cells.len() < 2 { return false; }
    let mut matching_cells = 0usize;
    for cell in &column.cells {
        let x1 = (cell.x + cell.w).min(w);
        let y1 = (cell.y + cell.h).min(h);
        let area = (x1.saturating_sub(cell.x)) * (y1.saturating_sub(cell.y));
        if area == 0 { continue; }
        let mut hits = 0usize;
        for y in cell.y..y1 {
            for x in cell.x..x1 {
                let p = (y * w + x) * 3;
                let close = (0..3).all(|k| rgb[p + k].abs_diff(column.color[k]) <= 60);
                if close { hits += 1; }
            }
        }
        if hits >= (area / 12).max(3) && hits * 100 <= area * 85 { matching_cells += 1; }
    }
    matching_cells >= column.cells.len().min(2) && matching_cells * 2 >= column.cells.len()
}

pub(super) fn consensus(reads: &[OcrTextBox]) -> Option<String> {
    if reads.len() < 2 { return None; }
    let characters: Vec<Vec<char>> = reads.iter().map(|item| item.text.chars().collect()).collect();
    let length = characters.first()?.len();
    if length == 0 || characters.iter().any(|item| item.len() != length) { return None; }
    let mut result = String::new();
    for index in 0..length {
        let mut counts = std::collections::HashMap::new();
        for chars in &characters { *counts.entry(chars[index]).or_insert(0usize) += 1; }
        let (&character, &count) = counts.iter().max_by_key(|(_, count)| *count)?;
        if count <= reads.len() / 2 { return None; }
        result.push(character);
    }
    Some(result)
}

#[cfg(test)]
pub(super) fn describe(column: &Column) -> String {
    format!("bounds={:?} cells={:?} color={:?}", column.bounds, column.cells, column.color)
}

#[cfg(test)]
pub(super) fn draw_columns(image: &mut image::RgbImage, columns: &[Column]) {
    let (width, height) = image.dimensions();
    for column in columns {
        for cell in &column.cells {
            for x in cell.x..cell.x + cell.w { for y in [cell.y, cell.y + cell.h - 1] {
                if x < width as usize && y < height as usize { image.put_pixel(x as u32, y as u32, image::Rgb([255, 0, 0])); }
            }}
            for y in cell.y..cell.y + cell.h { for x in [cell.x, cell.x + cell.w - 1] {
                if x < width as usize && y < height as usize { image.put_pixel(x as u32, y as u32, image::Rgb([255, 0, 0])); }
            }}
        }
    }
}

pub(super) fn recognize_column(backend: &mut dyn OcrBackend, column: &Column, rgb: &[u8], lang: &str, height: u32, grayscale: bool) -> Option<OcrTextBox> {
    let cell_size = 144usize;
    let margin = 72usize;
    let width = cell_size * column.cells.len() + 2 * margin;
    let strip_height = cell_size + 2 * margin;
    let r = column.bounds;
    let bg_x = r.x.saturating_sub(4);
    let bg_y = (r.y + r.h / 2).min(height as usize - 1);
    let background = &rgb[(bg_y * column.width + bg_x) * 3..][..3];
    let mut strip = image::RgbImage::from_pixel(width as u32, strip_height as u32, image::Rgb([background[0], background[1], background[2]]));
    let source = image::RgbImage::from_raw(column.width as u32, height, rgb.to_vec())?;
    for (index, cell) in column.cells.iter().enumerate() {
        let x0 = cell.x.saturating_sub(2);
        let y0 = cell.y.saturating_sub(2);
        let x1 = (cell.x + cell.w + 2).min(column.width);
        let y1 = (cell.y + cell.h + 2).min(height as usize);
        let crop = image::imageops::crop_imm(&source, x0 as u32, y0 as u32, (x1 - x0) as u32, (y1 - y0) as u32).to_image();
        let resized = image::imageops::resize(&crop, cell_size as u32, cell_size as u32, image::imageops::FilterType::Triangle);
        image::imageops::replace(&mut strip, &resized, (margin + index * cell_size) as i64, margin as i64);
    }
    if grayscale {
        let background_sum = background.iter().map(|&value| value as u16).sum::<u16>();
        let foreground_sum = column.color.iter().map(|&value| value as u16).sum::<u16>();
        for pixel in strip.pixels_mut() {
            let gray = ((pixel[0] as u16 * 77 + pixel[1] as u16 * 150 + pixel[2] as u16 * 29) >> 8) as u8;
            let gray = if background_sum < foreground_sum { 255 - gray } else { gray };
            *pixel = image::Rgb([gray; 3]);
        }
    }
    let boxes = backend.recognize_image(strip.as_raw(), width as u32, strip_height as u32, lang).ok()?;
    #[cfg(test)]
    if std::env::var_os("YTCS_OCR_TRACE_CLIP").is_some() {
        eprintln!("VERTICAL raw {} {:?}", describe(column), boxes);
        if let Some(dir) = std::env::var_os("YTCS_OCR_TRACE_IMAGES") {
            let _ = strip.save(std::path::Path::new(&dir).join(format!("strip-{}-{}.png", column.bounds.x, column.bounds.y)));
        }
    }
    let text: String = boxes.iter().flat_map(|item| item.text.chars()).filter(|c| ('\u{4e00}'..='\u{9fff}').contains(c)).collect();
    if text.chars().count() != column.cells.len() { return None; }
    let r = column.bounds;
    Some(OcrTextBox { text, confidence: boxes.iter().map(|b| b.confidence).fold(1.0, f32::min), x: r.x as f32 / column.width as f32, y: r.y as f32 / height as f32, width: r.w as f32 / column.width as f32, height: r.h as f32 / height as f32 })
}

#[cfg(test)]
mod tests {
    use super::*;

    fn blocks(points: &[(usize, usize, [u8; 3])]) -> Vec<u8> {
        let mut rgb = vec![0; 240 * 240 * 3];
        for &(x, y, color) in points { for yy in y..y + 12 { for xx in x..x + 12 {
            rgb[(yy * 240 + xx) * 3..][..3].copy_from_slice(&color);
        }}}
        rgb
    }

    #[test]
    fn detects_columns_and_rejects_single_horizontal_and_noise() {
        let white = [240, 240, 240];
        let yellow = [240, 200, 30];
        let rgb = blocks(&[(40, 30, white), (40, 55, white), (70, 30, yellow), (70, 55, yellow), (120, 30, white), (150, 30, white), (180, 100, white)]);
        let columns = find_vertical_columns(&rgb, 240, 240, 0.8);
        assert_eq!(columns.len(), 2);
        assert!(columns.iter().all(|column| column.cells.len() == 2));
        assert!(find_vertical_columns(&vec![90; 240 * 240 * 3], 240, 240, 0.8).is_empty());
    }

    #[test]
    fn consensus_requires_a_majority_for_every_character() {
        let read = |text: &str| OcrTextBox { text: text.into(), confidence: 0.3, x: 0.0, y: 0.0, width: 0.1, height: 0.3 };
        assert!(consensus(&[read("甲乙"), read("甲丙")]).is_none());
        assert_eq!(consensus(&[read("甲乙"), read("甲丙"), read("丁乙")]).as_deref(), Some("甲乙"));
        assert!(consensus(&[read("甲乙"), read("甲")]).is_none());
    }

    #[test]
    fn detects_a_vertical_column() {
        let rgb = blocks(&[(40, 30, [240, 240, 240]), (40, 55, [240, 240, 240])]);
        assert_eq!(find_vertical_columns(&rgb, 240, 240, 0.8).len(), 1);
    }

    #[test]
    fn separates_nearby_differently_colored_columns() {
        let rgb = blocks(&[(40, 30, [240, 240, 240]), (40, 55, [240, 240, 240]), (62, 30, [240, 200, 30]), (62, 55, [240, 200, 30])]);
        assert_eq!(find_vertical_columns(&rgb, 240, 240, 0.8).len(), 2);
    }

    #[test]
    fn rejects_flat_background_and_single_cell() {
        assert!(find_vertical_columns(&vec![90; 240 * 240 * 3], 240, 240, 0.8).is_empty());
        assert!(find_vertical_columns(&blocks(&[(40, 30, [240, 240, 240])]), 240, 240, 0.8).is_empty());
    }

    #[test]
    fn rejects_sparse_background_noise() {
        let mut rgb = vec![30; 240 * 240 * 3];
        for y in (7..220).step_by(19) { for x in (5..230).step_by(23) {
            rgb[(y * 240 + x) * 3..][..3].fill(245);
        }}
        assert!(find_vertical_columns(&rgb, 240, 240, 0.8).is_empty());
    }

    #[test]
    fn horizontal_cells_do_not_form_a_column() {
        let rgb = blocks(&[(40, 30, [240, 240, 240]), (65, 30, [240, 240, 240]), (90, 30, [240, 240, 240])]);
        assert!(find_vertical_columns(&rgb, 240, 240, 0.8).is_empty());
    }

    #[test]
    fn column_present_and_unchanged_detect_presence_and_scene_cuts() {
        let rgb = blocks(&[(30, 20, [240, 220, 120]), (30, 42, [240, 220, 120]), (30, 64, [240, 220, 120])]);
        let cols = find_vertical_columns(&rgb, 240, 240, 0.8);
        assert_eq!(cols.len(), 1);
        assert!(column_present(&cols[0], &rgb, 240, 240));
        assert!(frame_mostly_unchanged(&rgb, &rgb, 240, 240, 0.8));
        assert!(column_unchanged(&cols[0], &rgb, &cols[0], &rgb, 240, 240));
        let empty = vec![20u8; 240 * 240 * 3];
        assert!(!column_present(&cols[0], &empty, 240, 240));
        assert!(!column_unchanged(&cols[0], &rgb, &cols[0], &empty, 240, 240));
    }

    #[test]
    fn adjacent_frame_extension_and_reuse_avoid_extra_ocr_calls() {
        struct CountingBackend { calls: usize }
        impl OcrBackend for CountingBackend {
            fn engine_name(&self) -> &'static str { "counting-mock" }
            fn recognize_image(&mut self, _rgb: &[u8], _w: u32, _h: u32, _lang: &str) -> Result<Vec<OcrTextBox>, String> {
                self.calls += 1;
                Ok(vec![OcrTextBox { text: "苏红袖".into(), confidence: 0.9, x: 0.1, y: 0.1, width: 0.8, height: 0.8 }])
            }
        }
        let rgb = blocks(&[(30, 20, [240, 220, 120]), (30, 42, [240, 220, 120]), (30, 64, [240, 220, 120])]);
        let cols = find_vertical_columns(&rgb, 240, 240, 0.8);
        assert_eq!(cols.len(), 1);
        let mut backend = CountingBackend { calls: 0 };
        let r1 = recognize_column(&mut backend, &cols[0], &rgb, "zh", 240, false).unwrap();
        let r2 = recognize_column(&mut backend, &cols[0], &rgb, "zh", 240, false).unwrap();
        assert_eq!(backend.calls, 2);
        let text = consensus(&[r1.clone(), r2.clone()]).unwrap();
        assert_eq!(text, "苏红袖");
        // Next frame unchanged -> reuse without calling backend
        assert!(column_unchanged(&cols[0], &rgb, &cols[0], &rgb, 240, 240));
        assert_eq!(backend.calls, 2);
        // Adjacent 500ms frames -> extend cue timing via column_present + box_from_column without Vision
        assert!(column_present(&cols[0], &rgb, 240, 240));
        let extended_box = box_from_column(&cols[0], text, 0.9, 240);
        use crate::ocr::signs::FrameSignCandidate;
        let frames = vec![
            (1500u64, vec![FrameSignCandidate { text: extended_box.text.clone(), confidence: 0.9, x: extended_box.x, y: extended_box.y, w: extended_box.width, h: extended_box.height, fg_hex: "#ECDEAE".into(), bg_hex: "#070F11".into(), solid_plate: true, font_style: "serif".into() }]),
            (2000u64, vec![FrameSignCandidate { text: extended_box.text.clone(), confidence: 0.9, x: extended_box.x, y: extended_box.y, w: extended_box.width, h: extended_box.height, fg_hex: "#ECDEAE".into(), bg_hex: "#070F11".into(), solid_plate: true, font_style: "serif".into() }]),
            (3000u64, vec![FrameSignCandidate { text: extended_box.text.clone(), confidence: 0.9, x: extended_box.x, y: extended_box.y, w: extended_box.width, h: extended_box.height, fg_hex: "#ECDEAE".into(), bg_hex: "#070F11".into(), solid_plate: true, font_style: "serif".into() }]),
            (3500u64, vec![FrameSignCandidate { text: extended_box.text, confidence: 0.9, x: extended_box.x, y: extended_box.y, w: extended_box.width, h: extended_box.height, fg_hex: "#ECDEAE".into(), bg_hex: "#070F11".into(), solid_plate: true, font_style: "serif".into() }]),
        ];
        let merged = crate::ocr::signs::merge_sign_frames(&frames, 500);
        assert_eq!(merged.len(), 1);
        assert_eq!((merged[0].start_ms, merged[0].end_ms), (1500, 4000));
        assert_eq!(backend.calls, 2);
    }
}
