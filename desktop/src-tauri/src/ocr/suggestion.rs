use super::OcrTextBox;
use serde::{Deserialize, Serialize};
use std::collections::{BTreeMap, BTreeSet};

// Thresholds come from the 20-case non-blind OCR study; validate on more videos before tuning.
const BAND_Y: (f32, f32) = (0.78, 0.93);
const BAND_WIDTH: (f32, f32) = (0.02, 0.60);
const BAND_HEIGHT: (f32, f32) = (0.02, 0.12);
const STABLE_FRAMES: usize = 2;
const SHORT_HAN: usize = 3;
const KEYBOARD_SINGLE: usize = 8;
const KEYBOARD_TOTAL: usize = 20;
const SIGN_LINES: usize = 4;
const SIGN_SPAN: f32 = 0.35;
const BACKGROUND_SIMILARITY: f32 = 0.35;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum SuggestionKind {
    Keep,
    Trim,
    Background,
    Sign,
    Uncertain,
    Duplicate,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct OcrEvidenceImage {
    pub file: String,
    pub at_ms: u64,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct OcrEvidence {
    pub video_id: String,
    pub source: String,
    pub start_ms: u64,
    pub end_ms: u64,
    pub images: Vec<OcrEvidenceImage>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub referenced_images: Option<usize>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub available_images: Option<usize>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Suggestion {
    pub kind: SuggestionKind,
    pub keep: Option<String>,
    pub locked: bool,
    pub stable_frames: usize,
    pub reason: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub evidence: Option<OcrEvidence>,
}

fn is_han(character: char) -> bool {
    matches!(character, '\u{3400}'..='\u{4dbf}' | '\u{4e00}'..='\u{9fff}' | '\u{f900}'..='\u{faff}')
}

pub(crate) fn han_count(text: &str) -> usize {
    text.chars().filter(|character| is_han(*character)).count()
}

fn similarity(left: &str, right: &str) -> f32 {
    let right: Vec<char> = right.chars().collect();
    let mut previous = vec![0usize; right.len() + 1];
    let mut left_len = 0;
    for character in left.chars() {
        left_len += 1;
        let mut current = vec![0; right.len() + 1];
        for (index, other) in right.iter().enumerate() {
            current[index + 1] = if character == *other {
                previous[index] + 1
            } else {
                previous[index + 1].max(current[index])
            };
        }
        previous = current;
    }
    let length = left_len.max(right.len());
    if length == 0 {
        0.0
    } else {
        previous[right.len()] as f32 / length as f32
    }
}

fn is_noise_fragment(fragment: &str) -> bool {
    let fragment = fragment.trim();
    if fragment.is_empty() {
        return true;
    }
    if fragment
        .chars()
        .any(|character| matches!(character, '|' | '·' | '•' | '~' | '_' | '-'))
    {
        return true;
    }
    han_count(fragment) == 0
}

pub fn suggest(original: &str, frames: &[Vec<OcrTextBox>]) -> Suggestion {
    let make = |kind, keep, locked, stable_frames, reason: &str| Suggestion {
        kind,
        keep,
        locked,
        stable_frames,
        reason: reason.to_string(),
        evidence: None,
    };
    let han = han_count(original);
    if han > 0 && han <= SHORT_HAN && original.chars().all(|ch| is_han(ch) || ch.is_whitespace()) {
        return make(
            SuggestionKind::Keep,
            None,
            true,
            0,
            "Cue ngắn được khóa bảo vệ",
        );
    }
    let mut clusters: BTreeMap<&str, BTreeSet<usize>> = BTreeMap::new();
    let mut band = Vec::new();
    let mut cjk = Vec::new();
    let mut latin_frames = 0;
    let mut total = 0;
    let mut single = 0;
    let mut sign_y = Vec::new();
    for (index, boxes) in frames.iter().enumerate() {
        let mut has_latin = false;
        for item in boxes {
            let text = item.text.trim();
            let count = han_count(text);
            total += 1;
            single += usize::from(text.chars().count() == 1);
            if count >= 4 && item.width >= 0.07 && (0.02..=0.80).contains(&item.center_y()) {
                sign_y.push(item.center_y());
            }
            if count > 0 {
                cjk.push(text);
            } else if !text.is_empty()
                && text.chars().filter(|ch| ch.is_ascii_alphabetic()).count() as f32
                    / text.chars().count() as f32
                    >= 0.7
            {
                has_latin = true;
            }
            if (BAND_Y.0..=BAND_Y.1).contains(&item.center_y())
                && (BAND_WIDTH.0..=BAND_WIDTH.1).contains(&item.width)
                && (BAND_HEIGHT.0..=BAND_HEIGHT.1).contains(&item.height)
            {
                band.push(text);
                if count > 0 {
                    clusters.entry(text).or_default().insert(index);
                }
            }
        }
        latin_frames += usize::from(has_latin);
    }
    if sign_y.len() >= SIGN_LINES
        && sign_y.iter().copied().fold(f32::NEG_INFINITY, f32::max)
            - sign_y.iter().copied().fold(f32::INFINITY, f32::min)
            >= SIGN_SPAN
    {
        return make(
            SuggestionKind::Sign,
            None,
            false,
            0,
            "Nhiều dòng chữ trải dọc khung hình",
        );
    }
    let stable = clusters
        .iter()
        .filter(|(_, indexes)| indexes.len() >= STABLE_FRAMES)
        .max_by_key(|(text, indexes)| (indexes.len(), han_count(text), text.chars().count()));
    if let Some((&text, indexes)) = stable {
        let count = indexes.len();
        if text == original
            || han_count(text) <= SHORT_HAN
            || band.iter().all(|other| *other == text)
        {
            return make(
                SuggestionKind::Keep,
                None,
                false,
                count,
                "Chữ thoại lặp trong vùng phụ đề",
            );
        }
        if let Some(position) = original.find(text) {
            let prefix = &original[..position];
            let suffix = &original[position + text.len()..];
            let safe_to_trim = [prefix, suffix]
                .iter()
                .all(|fragment| is_noise_fragment(fragment));
            if !safe_to_trim {
                return make(
                    SuggestionKind::Keep,
                    None,
                    false,
                    count,
                    "Chữ thoại lặp trong vùng phụ đề",
                );
            }
            return make(
                SuggestionKind::Trim,
                Some(text.to_string()),
                false,
                count,
                "Frame chỉ hiện phần giữ lại, không có phần thừa",
            );
        }
        return make(
            SuggestionKind::Uncertain,
            None,
            false,
            count,
            "Chuỗi lặp không khớp nguyên văn",
        );
    }
    if single >= KEYBOARD_SINGLE && total >= KEYBOARD_TOTAL {
        return make(
            SuggestionKind::Background,
            None,
            false,
            0,
            "Nhiều box một ký tự; nghi bàn phím",
        );
    }
    let best_similarity = cjk
        .iter()
        .enumerate()
        .flat_map(|(index, left)| {
            cjk[index + 1..]
                .iter()
                .filter(move |right| *right != left)
                .map(move |right| similarity(left, right))
        })
        .fold(0.0f32, f32::max);
    if latin_frames >= STABLE_FRAMES && best_similarity < BACKGROUND_SIMILARITY {
        if let Some(dialogue) = frames.iter().flatten().find(|item| {
            han >= 2 &&
            item.confidence >= 0.74 && han_count(&item.text) >= 2
                && (BAND_Y.0..=BAND_Y.1).contains(&item.center_y())
                && (BAND_WIDTH.0..=BAND_WIDTH.1).contains(&item.width)
                && (BAND_HEIGHT.0..=BAND_HEIGHT.1).contains(&item.height)
        }) {
            let text = dialogue.text.trim();
            if let Some(position) = original.find(text) {
                let prefix = &original[..position];
                let suffix = &original[position + text.len()..];
                if text != original && [prefix, suffix].iter().all(|fragment| han_count(fragment) == 0 && is_noise_fragment(fragment)) {
                    return make(SuggestionKind::Trim, Some(text.to_string()), false, 0, "Giữ thoại trong vùng phụ đề");
                }
            }
            return make(SuggestionKind::Uncertain, None, false, 0, "Có thể có thoại trong vùng phụ đề");
        }
        return make(
            SuggestionKind::Background,
            None,
            false,
            0,
            "Chữ Latin lặp; nghi chữ nền hoặc logo",
        );
    }
    make(
        SuggestionKind::Uncertain,
        None,
        false,
        0,
        "Không đủ bằng chứng để đề xuất thay đổi",
    )
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn suggestion_short_cues_are_locked_even_without_frames() {
        for original in ["去", "没生气"] {
            let result = suggest(original, &[]);
            assert_eq!(result.kind, SuggestionKind::Keep);
            assert!(result.locked);
        }
    }

    #[test]
    fn repeated_latin_does_not_delete_visible_dialogue() {
        let item = |text: &str| OcrTextBox {
            text: text.to_string(), confidence: 1.0, x: 0.3, y: 0.82,
            width: 0.3, height: 0.06,
        };
        let frames = vec![vec![item("I'm yours"), item("哎这是你画的")],
                          vec![item("I'm yours"), item("是你给我的烙印不能糊")]];
        assert_ne!(suggest("I'm yours 是你给我的烙印不能糊", &frames).kind, SuggestionKind::Background);
        assert_eq!(suggest("I'm yours", &frames).kind, SuggestionKind::Background);
    }

    #[test]
    fn suggestion_short_frames_run_latin_and_keyboard_checks() {
        let item = |text: &str| OcrTextBox {
            text: text.to_string(),
            confidence: 1.0,
            x: 0.3,
            y: 0.82,
            width: 0.3,
            height: 0.06,
        };
        let latin = vec![vec![item("Sate Day")], vec![item("UNVEST")]];
        assert_eq!(suggest("Sate Day", &latin).kind, SuggestionKind::Background);

        let keyboard = vec![(0..20).map(|_| item("A")).collect::<Vec<_>>()];
        assert_eq!(suggest("402 g", &keyboard).kind, SuggestionKind::Background);
    }

    #[test]
    fn suggestion_requires_exact_original_substring() {
        let item = |text: &str| OcrTextBox {
            text: text.to_string(),
            confidence: 1.0,
            x: 0.3,
            y: 0.82,
            width: 0.3,
            height: 0.06,
        };
        let frames = vec![
            vec![item("背景文字")],
            vec![item("完整字幕内容")],
            vec![item("完整字幕内容")],
        ];
        assert_eq!(
            suggest("背景文字 | 完整字幕内容", &frames).kind,
            SuggestionKind::Trim
        );
        assert_eq!(
            suggest("另一句字幕", &frames).kind,
            SuggestionKind::Uncertain
        );
    }

    #[test]
    fn suggestion_never_returns_noop_trim() {
        let item = |text: &str| OcrTextBox {
            text: text.to_string(),
            confidence: 1.0,
            x: 0.3,
            y: 0.82,
            width: 0.3,
            height: 0.06,
        };
        let frames = vec![
            vec![item("z x c v b"), item("医生说可能要做手术")],
            vec![item("医生说可能要做手术")],
            vec![item("医生说可能要做手术")],
        ];
        let result = suggest("医生说可能要做手术", &frames);
        assert_eq!(result.kind, SuggestionKind::Keep);
        assert!(result.keep.is_none());
    }

    #[test]
    fn suggestion_keeps_real_speech_when_stable_text_is_partial() {
        let item = |text: &str| OcrTextBox {
            text: text.to_string(),
            confidence: 1.0,
            x: 0.3,
            y: 0.82,
            width: 0.3,
            height: 0.06,
        };
        let cases = [
            ("发给特助的：去联系一下设计师...", "发给特助的："),
            (
                "里面最难吃的一定是炒软的胡萝卜",
                "里面最难吃的一定是炒软的胡萝",
            ),
        ];
        for (original, stable) in cases {
            let frames = vec![vec![item(original)], vec![item(stable)], vec![item(stable)]];
            let result = suggest(original, &frames);
            assert_eq!(result.kind, SuggestionKind::Keep, "{original}");
            assert!(result.keep.is_none(), "{original}");
        }
    }

    #[test]
    fn suggestion_trims_ascii_noise_from_original() {
        let item = |text: &str| OcrTextBox {
            text: text.to_string(),
            confidence: 1.0,
            x: 0.3,
            y: 0.82,
            width: 0.3,
            height: 0.06,
        };
        let frames = vec![
            vec![item("z x c v b 医生说可能要做手术")],
            vec![item("医生说可能要做手术")],
            vec![item("医生说可能要做手术")],
        ];
        let result = suggest("z x c v b 医生说可能要做手术", &frames);
        assert_eq!(result.kind, SuggestionKind::Trim);
        assert_eq!(result.keep.as_deref(), Some("医生说可能要做手术"));
    }

    #[test]
    fn suggestion_research_cases() {
        #[derive(Deserialize)]
        struct Case {
            id: String,
            original: String,
            frames: Vec<Vec<OcrTextBox>>,
        }
        let cases: Vec<Case> =
            serde_json::from_str(include_str!("fixtures/suggestion-cases.json")).unwrap();
        for case in cases {
            let expected = match case.id.as_str() {
                "18" | "57" => SuggestionKind::Keep,
                "0" | "21" | "22" | "25" | "30" => SuggestionKind::Trim,
                "52" => SuggestionKind::Background,
                "59" => SuggestionKind::Sign,
                _ => SuggestionKind::Uncertain,
            };
            let result = suggest(&case.original, &case.frames);
            assert_eq!(result.kind, expected, "case {}", case.id);
            if let Some(keep) = result.keep {
                assert!(case.original.contains(&keep));
            }
        }
    }
}
