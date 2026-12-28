use serde::{Deserialize, Serialize};
use std::collections::HashMap;
use std::fs;
use std::path::{Path, PathBuf};

use crate::secrets;

// NB: no Debug derive on structs holding key material — Debug would print secrets.
#[derive(Clone, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct AiProfile {
    #[serde(default)]
    pub base_url: String,
    /// Legacy plaintext key (migration input only). NEVER serialized — keys live in
    /// the secrets store (env/keychain/vault/session), see secrets.rs.
    #[serde(default, skip_serializing)]
    pub api_key: String,
    #[serde(default)]
    pub model: String,
    #[serde(default)]
    pub has_key: bool,
}

#[derive(Clone, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct CustomVoice {
    pub id: String,
    pub name: String,
    pub ref_audio: String,
}

fn default_ai_profiles() -> HashMap<String, AiProfile> {
    let mut map = HashMap::new();
    map.insert(
        "gemini".to_string(),
        AiProfile {
            base_url: String::new(),
            api_key: String::new(),
            model: "gemini-3.8-flash".to_string(),
            has_key: false,
        },
    );
    map.insert(
        "openai".to_string(),
        AiProfile {
            base_url: "https://api.openai.com/v1".to_string(),
            api_key: String::new(),
            model: "gpt-4o-mini".to_string(),
            has_key: false,
        },
    );
    map.insert(
        "ollama".to_string(),
        AiProfile {
            base_url: "http://localhost:11434/v1".to_string(),
            api_key: String::new(),
            model: "qwen2.5:14b".to_string(),
            has_key: false,
        },
    );
    map
}

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum SubtitleEmbedMode {
    Always,
    // ponytail: "auto" removed; old configs/jobs.json values map to Skip via alias.
    #[default]
    #[serde(alias = "auto")]
    Skip,
}

#[derive(Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PlayerPrefs {
    #[serde(default = "default_player_sub_mode")]
    pub sub_mode: String,
    #[serde(default = "default_player_font_size")]
    pub font_size: u8,
    #[serde(default = "default_player_volume")]
    pub volume: f32,
    #[serde(default)]
    pub muted: bool,
    #[serde(default)]
    pub dub_enabled: bool,
    #[serde(default = "default_player_dub_voice")]
    pub dub_voice: String,
    #[serde(default = "default_player_dub_male_voice")]
    pub dub_male_voice: String,
    #[serde(default = "default_player_dub_female_voice")]
    pub dub_female_voice: String,
    #[serde(default)]
    pub multi_voice: bool,
    #[serde(default = "default_player_dub_speed")]
    pub dub_speed: f32,
    #[serde(default = "default_player_dub_volume")]
    pub dub_volume: f32,
    #[serde(default = "default_player_dub_duck_mode")]
    pub dub_duck_mode: String,
    #[serde(default = "default_player_hardsub_cover")]
    pub hardsub_cover: String,
    #[serde(default = "default_true")]
    pub show_signs: bool,
    #[serde(default = "default_player_sign_style")]
    pub sign_style: String,
    #[serde(default = "default_player_sub_bg_mode")]
    pub sub_bg_mode: String,
    #[serde(default = "default_player_sub_pos_x_pct")]
    pub sub_pos_x_pct: f32,
    #[serde(default = "default_player_sub_pos_y_pct")]
    pub sub_pos_y_pct: f32,
    #[serde(default = "default_true")]
    pub sub_auto_align_hardsub: bool,
    #[serde(default)]
    pub theater_mode: bool,
    #[serde(default)]
    pub theater_rail_collapsed: bool,
}

fn default_player_sub_mode() -> String {
    "bilingual".to_string()
}
fn default_player_sign_style() -> String {
    "blend".to_string()
}
fn default_player_font_size() -> u8 {
    18
}
fn default_player_volume() -> f32 {
    0.85
}
fn default_player_dub_voice() -> String {
    "vi-VN-HoaiMyNeural".to_string()
}
fn default_player_dub_male_voice() -> String {
    "vieneu:Hải Đăng".to_string()
}
fn default_player_dub_female_voice() -> String {
    "vieneu:Ngọc Huyền".to_string()
}
fn default_player_dub_speed() -> f32 {
    1.0
}
fn default_player_dub_volume() -> f32 {
    0.15
}
fn default_player_dub_duck_mode() -> String {
    "duck".to_string()
}
fn default_player_hardsub_cover() -> String {
    "blur".to_string()
}
fn default_player_sub_bg_mode() -> String {
    "blur".to_string()
}
fn default_player_sub_pos_x_pct() -> f32 {
    50.0
}
fn default_player_sub_pos_y_pct() -> f32 {
    78.0
}

impl Default for PlayerPrefs {
    fn default() -> Self {
        Self {
            sub_mode: default_player_sub_mode(),
            font_size: default_player_font_size(),
            volume: default_player_volume(),
            muted: false,
            dub_enabled: false,
            dub_voice: default_player_dub_voice(),
            dub_male_voice: default_player_dub_male_voice(),
            dub_female_voice: default_player_dub_female_voice(),
            multi_voice: false,
            dub_speed: default_player_dub_speed(),
            dub_volume: default_player_dub_volume(),
            dub_duck_mode: default_player_dub_duck_mode(),
            hardsub_cover: default_player_hardsub_cover(),
            show_signs: true,
            sign_style: default_player_sign_style(),
            sub_bg_mode: default_player_sub_bg_mode(),
            sub_pos_x_pct: default_player_sub_pos_x_pct(),
            sub_pos_y_pct: default_player_sub_pos_y_pct(),
            sub_auto_align_hardsub: true,
            theater_mode: false,
            theater_rail_collapsed: false,
        }
    }
}

#[derive(Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AppConfig {
    #[serde(default)]
    pub config_version: u32,
    #[serde(default)]
    pub translate_max_requests_per_video: usize,
    pub port: u16,
    pub host: String,
    pub rclone_remote: String,
    pub group_by_channel: bool,
    pub quality: String,
    #[serde(default)]
    pub cookies_browser: String,
    #[serde(default = "default_ai_provider")]
    pub ai_provider: String,
    #[serde(default)]
    pub ai_base_url: String,
    /// Legacy plaintext key (migration input only) — see `AiProfile::api_key`.
    #[serde(default, skip_serializing)]
    pub ai_api_key: String,
    #[serde(default = "default_ai_model")]
    pub ai_model: String,
    #[serde(default = "default_ai_profiles")]
    pub ai_profiles: HashMap<String, AiProfile>,
    #[serde(default)]
    pub gemini_thinking_budget: i32,
    #[serde(default = "default_target_lang")]
    pub target_lang: String,
    #[serde(skip)]
    pub retry_target_lang: Option<String>,
    #[serde(default = "default_true")]
    pub use_whisper_fallback: bool,
    #[serde(default = "default_whisper_model")]
    pub whisper_model: String,
    #[serde(default = "default_whisper_language")]
    pub whisper_language: String,
    #[serde(default = "default_whisper_mode")]
    pub whisper_mode: String,
    #[serde(default = "default_whisper_cloud_provider")]
    pub whisper_cloud_provider: String,
    #[serde(default = "default_whisper_cloud_base_url")]
    pub whisper_cloud_base_url: String,
    /// Legacy plaintext key (migration input only) — see `AiProfile::api_key`.
    #[serde(default, skip_serializing)]
    pub whisper_cloud_api_key: String,
    #[serde(default)]
    pub whisper_cloud_has_key: bool,
    #[serde(default = "default_whisper_cloud_model")]
    pub whisper_cloud_model: String,
    #[serde(default)]
    pub prefer_whisper_over_auto_cc: bool,
    #[serde(default = "default_ocr_mode")]
    pub ocr_mode: String,
    #[serde(default = "default_ocr_region")]
    pub ocr_region: String,
    #[serde(default)]
    pub ocr_suggestions: bool,
    #[serde(default = "default_true")]
    pub ocr_translate_signs: bool,
    #[serde(default = "default_true")]
    pub ocr_scene_text: bool,
    #[serde(default = "default_true")]
    pub ocr_filter_decorative_signs: bool,
    /// Telegram trial. Off means: no keychain read, no connection, no menu item.
    #[serde(default)]
    pub telegram_enabled: bool,
    #[serde(default = "default_true")]
    pub prefer_ocr_over_auto_cc: bool,
    #[serde(default = "default_true")]
    pub ocr_gap_fill_whisper: bool,
    #[serde(default = "default_true")]
    pub skip_music_whisper: bool,
    #[serde(default = "default_yamnet_sensitivity")]
    pub yamnet_sensitivity: String,
    #[serde(default)]
    pub use_speaker_diarization: bool,
    #[serde(default)]
    pub embed_subtitles: bool,
    #[serde(default)]
    pub subtitle_mode: SubtitleEmbedMode,
    #[serde(default = "default_true")]
    pub ask_subtitle_mode: bool,
    #[serde(default = "default_tts_mode")]
    pub tts_mode: String,
    #[serde(default = "default_vieneu_model")]
    pub vieneu_model: String,
    #[serde(default = "default_vieneu_voice")]
    pub vieneu_voice: String,
    #[serde(default)]
    pub vieneu_ref_audio: String,
    #[serde(default)]
    pub custom_voices: Vec<CustomVoice>,
    pub max_concurrent: usize,
    pub keep_local: bool,
    pub temp_dir: String,
    /// Default folder for `download_cloud_video`; empty = OS Downloads folder.
    #[serde(default)]
    pub download_dir: String,
    /// Rolling `.bak` snapshots kept per subtitle file (1, 3 or 5). See `normalize_max_subtitle_backups`.
    #[serde(default = "default_max_subtitle_backups")]
    pub max_subtitle_backups: u8,
    /// In-App Theater Player preferences.
    #[serde(default)]
    pub player_prefs: PlayerPrefs,
}

pub const DEFAULT_MAX_SUBTITLE_BACKUPS: u8 = 3;

fn default_max_subtitle_backups() -> u8 {
    DEFAULT_MAX_SUBTITLE_BACKUPS
}

/// Snap any stored value to the supported set {1, 3, 5} (hand-edited configs included).
pub fn normalize_max_subtitle_backups(v: u8) -> u8 {
    match v {
        0 | 1 => 1,
        2 | 3 => 3,
        _ => 5,
    }
}

fn default_ai_provider() -> String {
    "gemini".to_string()
}
fn default_ai_model() -> String {
    "gemini-3.8-flash".to_string()
}
fn default_target_lang() -> String {
    "Vietnamese".to_string()
}
fn default_true() -> bool {
    true
}
fn default_whisper_model() -> String {
    "small".to_string()
}
fn default_whisper_language() -> String {
    "auto".to_string()
}
fn default_whisper_mode() -> String {
    "local".to_string()
}
fn default_whisper_cloud_provider() -> String {
    "groq".to_string()
}
fn default_whisper_cloud_base_url() -> String {
    "https://api.groq.com/openai/v1".to_string()
}
fn default_whisper_cloud_model() -> String {
    "whisper-large-v3-turbo".to_string()
}
fn default_tts_mode() -> String {
    "edge".to_string()
}
fn default_yamnet_sensitivity() -> String {
    "med".to_string()
}
fn default_ocr_mode() -> String {
    "auto".to_string()
}
fn default_ocr_region() -> String {
    "auto".to_string()
}
fn default_vieneu_model() -> String {
    "v3turbo".to_string()
}
fn default_vieneu_voice() -> String {
    "Ngọc Huyền".to_string()
}

impl Default for AppConfig {
    fn default() -> Self {
        let temp_dir = std::env::temp_dir()
            .join("yt-cloud-saver")
            .to_string_lossy()
            .to_string();
        Self {
            config_version: 2,
            translate_max_requests_per_video: 0,
            port: 4873,
            host: "127.0.0.1".to_string(),
            rclone_remote: "gdrive:YouTube Saved".to_string(),
            group_by_channel: true,
            quality: "best".to_string(),
            cookies_browser: String::new(),
            ai_provider: default_ai_provider(),
            ai_base_url: String::new(),
            ai_api_key: String::new(),
            ai_model: default_ai_model(),
            ai_profiles: default_ai_profiles(),
            gemini_thinking_budget: 0,
            target_lang: default_target_lang(),
            retry_target_lang: None,
            use_whisper_fallback: true,
            whisper_model: default_whisper_model(),
            whisper_language: default_whisper_language(),
            whisper_mode: default_whisper_mode(),
            whisper_cloud_provider: default_whisper_cloud_provider(),
            whisper_cloud_base_url: default_whisper_cloud_base_url(),
            whisper_cloud_api_key: String::new(),
            whisper_cloud_has_key: false,
            whisper_cloud_model: default_whisper_cloud_model(),
            prefer_whisper_over_auto_cc: false,
            ocr_mode: default_ocr_mode(),
            ocr_region: default_ocr_region(),
            ocr_suggestions: false,
            ocr_translate_signs: true,
            ocr_scene_text: true,
            ocr_filter_decorative_signs: true,
            telegram_enabled: false,
            prefer_ocr_over_auto_cc: true,
            ocr_gap_fill_whisper: true,
            skip_music_whisper: true,
            yamnet_sensitivity: default_yamnet_sensitivity(),
            use_speaker_diarization: false,
            embed_subtitles: false,
            subtitle_mode: SubtitleEmbedMode::Skip,
            ask_subtitle_mode: true,
            tts_mode: default_tts_mode(),
            vieneu_model: default_vieneu_model(),
            vieneu_voice: default_vieneu_voice(),
            vieneu_ref_audio: String::new(),
            custom_voices: Vec::new(),
            max_concurrent: 2,
            keep_local: false,
            temp_dir,
            download_dir: String::new(),
            max_subtitle_backups: DEFAULT_MAX_SUBTITLE_BACKUPS,
            player_prefs: PlayerPrefs::default(),
        }
    }
}

#[derive(Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ConfigPatch {
    pub download_dir: Option<String>,
    pub rclone_remote: Option<String>,
    pub group_by_channel: Option<bool>,
    pub quality: Option<String>,
    pub cookies_browser: Option<String>,
    pub ai_provider: Option<String>,
    pub ai_base_url: Option<String>,
    pub ai_api_key: Option<String>,
    pub ai_model: Option<String>,
    pub ai_profiles: Option<HashMap<String, AiProfile>>,
    pub gemini_thinking_budget: Option<i32>,
    pub target_lang: Option<String>,
    pub use_whisper_fallback: Option<bool>,
    pub whisper_model: Option<String>,
    pub whisper_language: Option<String>,
    pub whisper_mode: Option<String>,
    pub whisper_cloud_provider: Option<String>,
    pub whisper_cloud_base_url: Option<String>,
    pub whisper_cloud_api_key: Option<String>,
    pub whisper_cloud_model: Option<String>,
    pub prefer_whisper_over_auto_cc: Option<bool>,
    pub ocr_mode: Option<String>,
    pub ocr_region: Option<String>,
    pub ocr_suggestions: Option<bool>,
    pub ocr_translate_signs: Option<bool>,
    pub ocr_scene_text: Option<bool>,
    pub telegram_enabled: Option<bool>,
    pub ocr_filter_decorative_signs: Option<bool>,
    pub prefer_ocr_over_auto_cc: Option<bool>,
    pub ocr_gap_fill_whisper: Option<bool>,
    pub skip_music_whisper: Option<bool>,
    pub yamnet_sensitivity: Option<String>,
    pub use_speaker_diarization: Option<bool>,
    pub embed_subtitles: Option<bool>,
    pub subtitle_mode: Option<SubtitleEmbedMode>,
    pub ask_subtitle_mode: Option<bool>,
    pub tts_mode: Option<String>,
    pub vieneu_model: Option<String>,
    pub vieneu_voice: Option<String>,
    pub vieneu_ref_audio: Option<String>,
    pub custom_voices: Option<Vec<CustomVoice>>,
    pub max_concurrent: Option<usize>,
    pub keep_local: Option<bool>,
    pub max_subtitle_backups: Option<u8>,
    pub player_prefs: Option<PlayerPrefs>,
}

fn config_path(data_dir: &Path) -> PathBuf {
    data_dir.join("config.json")
}

fn write_config_atomic(path: &Path, contents: &str) -> Result<(), String> {
    let tmp = path.with_extension("json.tmp");
    fs::write(&tmp, contents).map_err(|e| e.to_string())?;
    fs::rename(&tmp, path).map_err(|e| e.to_string())
}

pub fn ai_secret_id(provider: &str) -> String {
    format!("ai/{provider}")
}

/// Hydrate in-memory key material from the secrets store and refresh `hasKey` flags.
/// Serialization strips keys (`skip_serializing`) so nothing leaves the process.
fn hydrate_secrets(data_dir: &Path, cfg: &mut AppConfig) {
    let ids: Vec<String> = cfg
        .ai_profiles
        .keys()
        .map(|name| ai_secret_id(name))
        .collect();
    for id in ids {
        let name = id.strip_prefix("ai/").unwrap_or(&id).to_string();
        let key = secrets::get(data_dir, &id).unwrap_or_default();
        if let Some(prof) = cfg.ai_profiles.get_mut(&name) {
            prof.has_key = !key.is_empty();
            prof.api_key = key;
        }
    }
    if !cfg.ai_profiles.contains_key(&cfg.ai_provider) {
        let key = secrets::get(data_dir, &ai_secret_id(&cfg.ai_provider)).unwrap_or_default();
        if !key.is_empty() {
            cfg.ai_profiles.insert(
                cfg.ai_provider.clone(),
                AiProfile {
                    api_key: key,
                    has_key: true,
                    ..Default::default()
                },
            );
        }
    }
    // Legacy top-level key mirrors the active provider's secret.
    let active_key = cfg
        .ai_profiles
        .get(&cfg.ai_provider)
        .map(|p| p.api_key.clone())
        .unwrap_or_default();
    cfg.ai_api_key = active_key;
    let whisper_key = secrets::get(data_dir, "whisper/cloud").unwrap_or_default();
    cfg.whisper_cloud_has_key = !whisper_key.is_empty();
    cfg.whisper_cloud_api_key = whisper_key;
}

pub fn load_config(data_dir: &Path) -> AppConfig {
    let path = config_path(data_dir);
    let mut cfg = if let Ok(raw) = fs::read_to_string(&path) {
        let parsed = serde_json::from_str::<AppConfig>(&raw);
        parsed.unwrap_or_default()
    } else {
        AppConfig::default()
    };
    cfg.embed_subtitles = cfg.subtitle_mode != SubtitleEmbedMode::Skip;
    hydrate_secrets(data_dir, &mut cfg);
    cfg
}

fn has_plaintext_keys(root: &serde_json::Value) -> bool {
    let has_non_empty = |obj: &serde_json::Value, key: &str| {
        obj.get(key)
            .and_then(|v| v.as_str())
            .is_some_and(|s| !s.trim().is_empty())
    };
    if has_non_empty(root, "aiApiKey") || has_non_empty(root, "whisperCloudApiKey") {
        return true;
    }
    if let Some(profiles) = root.get("aiProfiles").and_then(|v| v.as_object()) {
        for prof in profiles.values() {
            if has_non_empty(prof, "apiKey") {
                return true;
            }
        }
    }
    false
}

/// One-shot startup migration (YTCL-50): move plaintext keys out of config.json into
/// the secrets store, leave `hasKey` flags behind, rewrite config.json atomically.
/// Idempotent — skips secrets-store lookups when no plaintext keys remain.
/// Returns the number of secrets moved. Never overwrites an unparseable config.
pub fn migrate_secrets(data_dir: &Path) -> usize {
    use serde_json::Value;

    let path = config_path(data_dir);
    let Ok(raw) = fs::read_to_string(&path) else {
        return 0;
    };
    let Ok(mut root) = serde_json::from_str::<Value>(&raw) else {
        return 0;
    };
    if !has_plaintext_keys(&root) {
        return 0;
    }

    let mut moved = 0usize;
    let provider = root
        .get("aiProvider")
        .and_then(|v| v.as_str())
        .unwrap_or("gemini")
        .to_string();

    let mut touched_ids: Vec<String> = Vec::new();
    if let Some(profiles) = root.get("aiProfiles").and_then(|v| v.as_object()) {
        for (name, prof) in profiles.iter() {
            let legacy = prof
                .get("apiKey")
                .and_then(|v| v.as_str())
                .unwrap_or("")
                .trim()
                .to_string();
            let id = ai_secret_id(name);
            if !legacy.is_empty() && secrets::set(data_dir, &id, &legacy).is_ok() {
                moved += 1;
                touched_ids.push(id);
            }
        }
    }

    // Legacy top-level copy → active provider's secret (skip if the profile already set it).
    let top_key = root
        .get("aiApiKey")
        .and_then(|v| v.as_str())
        .unwrap_or("")
        .trim()
        .to_string();
    if !top_key.is_empty() {
        let id = ai_secret_id(&provider);
        if !touched_ids.contains(&id) && secrets::set(data_dir, &id, &top_key).is_ok() {
            moved += 1;
            touched_ids.push(id);
        }
    }

    let whisper = root
        .get("whisperCloudApiKey")
        .and_then(|v| v.as_str())
        .unwrap_or("")
        .trim()
        .to_string();
    if !whisper.is_empty() && secrets::set(data_dir, "whisper/cloud", &whisper).is_ok() {
        moved += 1;
        touched_ids.push("whisper/cloud".to_string());
    }

    if moved == 0 {
        return 0;
    }

    if let Some(profiles) = root.get_mut("aiProfiles").and_then(|v| v.as_object_mut()) {
        for (name, prof) in profiles.iter_mut() {
            let Some(obj) = prof.as_object_mut() else { continue };
            let id = ai_secret_id(name);
            let has = secrets::has(data_dir, &id);
            obj.insert("hasKey".into(), Value::Bool(has));
            obj.remove("apiKey");
        }
    }

    if let Some(obj) = root.as_object_mut() {
        obj.remove("aiApiKey");
        obj.remove("whisperCloudApiKey");
        let whisper_has = secrets::has(data_dir, "whisper/cloud");
        obj.insert("whisperCloudHasKey".into(), Value::Bool(whisper_has));
        obj.insert("configVersion".into(), Value::from(2u32));
    }

    let json = serde_json::to_string_pretty(&root).unwrap_or_default();
    if write_config_atomic(&path, &json).is_err() {
        // Roll back the move so keys are not half-migrated and lost.
        for id in &touched_ids {
            let _ = secrets::delete(data_dir, id);
        }
        return 0;
    }
    set_migration_notice(moved);
    moved
}

static MIGRATION_NOTICE: std::sync::Mutex<Option<usize>> = std::sync::Mutex::new(None);

fn set_migration_notice(n: usize) {
    if let Ok(mut g) = MIGRATION_NOTICE.lock() {
        *g = Some(n);
    }
}

/// Consumed by the UI once ("Đã chuyển N key vào kho an toàn").
pub fn take_migration_notice() -> Option<usize> {
    MIGRATION_NOTICE.lock().ok().and_then(|mut g| g.take())
}

pub fn delete_api_key(data_dir: &Path, target: &str) -> Result<(), String> {
    let id = if target == "whisper/cloud" {
        target.to_string()
    } else if let Some(provider) = target.strip_prefix("ai/") {
        if !load_config(data_dir).ai_profiles.contains_key(provider) {
            return Err("Nhà cung cấp không hợp lệ".into());
        }
        ai_secret_id(provider)
    } else {
        return Err("Loại API key không hợp lệ".into());
    };
    secrets::delete(data_dir, &id)
}

pub fn save_config(data_dir: &Path, patch: ConfigPatch) -> Result<AppConfig, String> {
    fs::create_dir_all(data_dir).map_err(|e| e.to_string())?;
    let mut cfg = load_config(data_dir);
    if let Some(d) = patch.download_dir {
        cfg.download_dir = d.trim().to_string();
    }
    if let Some(remote) = patch.rclone_remote {
        cfg.rclone_remote = remote.trim().to_string();
    }
    if let Some(group) = patch.group_by_channel {
        cfg.group_by_channel = group;
    }
    if let Some(quality) = patch.quality {
        cfg.quality = quality;
    }
    if let Some(cookies) = patch.cookies_browser {
        cfg.cookies_browser = cookies.trim().to_string();
    }
    if let Some(profiles) = patch.ai_profiles {
        for (k, v) in profiles {
            let entry = cfg.ai_profiles.entry(k.clone()).or_default();
            entry.base_url = v.base_url.trim().trim_end_matches('/').to_string();
            entry.model = v.model.trim().to_string();
            // Empty key in patch = leave the stored secret unchanged (UI sends ""
            // for every other provider on each save).
            let key = v.api_key.trim();
            if !key.is_empty() {
                secrets::set(data_dir, &ai_secret_id(&k), key)?;
                entry.api_key = key.to_string();
                entry.has_key = true;
            }
        }
    }
    if let Some(prov) = patch.ai_provider {
        cfg.ai_provider = prov.trim().to_string();
    }
    if let Some(url) = patch.ai_base_url {
        let clean = url.trim().trim_end_matches('/').to_string();
        cfg.ai_base_url = clean.clone();
        cfg.ai_profiles.entry(cfg.ai_provider.clone()).or_default().base_url = clean;
    }
    if let Some(key) = patch.ai_api_key {
        let clean = key.trim().to_string();
        if !clean.is_empty() {
            secrets::set(data_dir, &ai_secret_id(&cfg.ai_provider), &clean)?;
            cfg.ai_api_key = clean.clone();
            let entry = cfg.ai_profiles.entry(cfg.ai_provider.clone()).or_default();
            entry.api_key = clean;
            entry.has_key = true;
        }
    }
    if let Some(model) = patch.ai_model {
        let clean = model.trim().to_string();
        cfg.ai_model = clean.clone();
        cfg.ai_profiles.entry(cfg.ai_provider.clone()).or_default().model = clean;
    }
    if let Some(lang) = patch.target_lang {
        cfg.target_lang = lang.trim().to_string();
    }
    if let Some(w) = patch.use_whisper_fallback {
        cfg.use_whisper_fallback = w;
    }
    if let Some(wm) = patch.whisper_model {
        cfg.whisper_model = wm.trim().to_string();
    }
    if let Some(wl) = patch.whisper_language {
        let clean = wl.trim().to_string();
        cfg.whisper_language = if clean.is_empty() {
            default_whisper_language()
        } else {
            clean
        };
    }
    if let Some(wm) = patch.whisper_mode {
        let clean = wm.trim().to_string();
        cfg.whisper_mode = if clean == "cloud" { "cloud".to_string() } else { "local".to_string() };
    }
    if let Some(wcp) = patch.whisper_cloud_provider {
        cfg.whisper_cloud_provider = wcp.trim().to_string();
    }
    if let Some(wcb) = patch.whisper_cloud_base_url {
        cfg.whisper_cloud_base_url = wcb.trim().trim_end_matches('/').to_string();
    }
    if let Some(wck) = patch.whisper_cloud_api_key {
        let clean = wck.trim().to_string();
        if !clean.is_empty() {
            secrets::set(data_dir, "whisper/cloud", &clean)?;
            cfg.whisper_cloud_api_key = clean;
            cfg.whisper_cloud_has_key = true;
        }
    }
    if let Some(wcm) = patch.whisper_cloud_model {
        cfg.whisper_cloud_model = wcm.trim().to_string();
    }
    if let Some(pw) = patch.prefer_whisper_over_auto_cc {
        cfg.prefer_whisper_over_auto_cc = pw;
    }
    if let Some(om) = patch.ocr_mode {
        let clean = om.trim().to_string();
        cfg.ocr_mode = match clean.as_str() {
            "ocr_only" | "off" => clean,
            _ => "auto".to_string(),
        };
    }
    if let Some(or) = patch.ocr_region {
        let clean = or.trim().to_string();
        cfg.ocr_region = match clean.as_str() {
            "bottom" | "shorts" => clean,
            _ => "auto".to_string(),
        };
    }
    if let Some(ts) = patch.ocr_translate_signs {
        cfg.ocr_translate_signs = ts;
    }
    if let Some(te) = patch.telegram_enabled {
        cfg.telegram_enabled = te;
    }
    if let Some(st) = patch.ocr_scene_text {
        cfg.ocr_scene_text = st;
    }
    if let Some(fd) = patch.ocr_filter_decorative_signs {
        cfg.ocr_filter_decorative_signs = fd;
    }
    if let Some(enabled) = patch.ocr_suggestions {
        cfg.ocr_suggestions = enabled;
    }
    if let Some(po) = patch.prefer_ocr_over_auto_cc {
        cfg.prefer_ocr_over_auto_cc = po;
    }
    if let Some(gf) = patch.ocr_gap_fill_whisper {
        cfg.ocr_gap_fill_whisper = gf;
    }
    if let Some(sm) = patch.skip_music_whisper {
        cfg.skip_music_whisper = sm;
    }
    if let Some(ys) = patch.yamnet_sensitivity {
        let clean = ys.trim().to_string();
        cfg.yamnet_sensitivity = match clean.as_str() {
            "low" | "high" => clean,
            _ => "med".to_string(),
        };
    }
    if let Some(sd) = patch.use_speaker_diarization {
        cfg.use_speaker_diarization = sd;
    }
    if let Some(gtb) = patch.gemini_thinking_budget {
        cfg.gemini_thinking_budget = match gtb {
            0 | 1024 | -1 => gtb,
            v if v < 0 => -1,
            v => v.min(8192),
        };
    }
    if let Some(tm) = patch.tts_mode {
        let clean = tm.trim().to_string();
        cfg.tts_mode = if clean == "vieneu" { "vieneu".to_string() } else { "edge".to_string() };
    }
    if let Some(vm) = patch.vieneu_model {
        let clean = vm.trim().to_string();
        if !clean.is_empty() {
            cfg.vieneu_model = clean;
        }
    }
    if let Some(vv) = patch.vieneu_voice {
        let clean = vv.trim().to_string();
        if !clean.is_empty() {
            cfg.vieneu_voice = clean;
        }
    }
    if let Some(vr) = patch.vieneu_ref_audio {
        cfg.vieneu_ref_audio = vr.trim().to_string();
    }
    if let Some(cv) = patch.custom_voices {
        cfg.custom_voices = cv
            .into_iter()
            .filter(|v| !v.id.trim().is_empty() && !v.name.trim().is_empty() && !v.ref_audio.trim().is_empty())
            .collect();
    }
    if let Some(mode) = patch.subtitle_mode {
        cfg.subtitle_mode = mode;
    } else if let Some(embed) = patch.embed_subtitles {
        cfg.subtitle_mode = if embed { SubtitleEmbedMode::Always } else { SubtitleEmbedMode::Skip };
    }
    cfg.embed_subtitles = cfg.subtitle_mode != SubtitleEmbedMode::Skip;
    if let Some(ask) = patch.ask_subtitle_mode {
        cfg.ask_subtitle_mode = ask;
    }
    if let Some(max_c) = patch.max_concurrent {
        cfg.max_concurrent = max_c.clamp(1, 4);
    }
    if let Some(keep) = patch.keep_local {
        cfg.keep_local = keep;
    }
    if let Some(max) = patch.max_subtitle_backups {
        cfg.max_subtitle_backups = normalize_max_subtitle_backups(max);
    }
    if let Some(pp) = patch.player_prefs {
        cfg.player_prefs = pp;
    }
    let json = serde_json::to_string_pretty(&cfg).map_err(|e| e.to_string())?;
    write_config_atomic(&config_path(data_dir), &json)?;
    Ok(cfg)
}

#[cfg(test)]
mod subtitle_mode_tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn migrates_legacy_and_synchronizes_patches() {
        let dir = std::env::temp_dir().join(format!("ytcl-subtitle-mode-{}", std::process::id()));
        fs::create_dir_all(&dir).unwrap();
        let path = config_path(&dir);
        let base = serde_json::to_value(AppConfig::default()).unwrap();
        for (legacy, mode, expected) in [
            (None, None, SubtitleEmbedMode::Skip),
            (Some(true), None, SubtitleEmbedMode::Skip),
            (None, Some("auto"), SubtitleEmbedMode::Skip),
            (Some(false), None, SubtitleEmbedMode::Skip),
            (Some(false), Some("always"), SubtitleEmbedMode::Always),
        ] {
            let mut value = base.clone();
            let obj = value.as_object_mut().unwrap();
            obj.remove("embedSubtitles");
            obj.remove("subtitleMode");
            if let Some(v) = legacy { obj.insert("embedSubtitles".into(), json!(v)); }
            if let Some(v) = mode { obj.insert("subtitleMode".into(), json!(v)); }
            fs::write(&path, value.to_string()).unwrap();
            assert_eq!(load_config(&dir).subtitle_mode, expected);
        }
        for (patch, expected, embed) in [
            (json!({"embedSubtitles": true}), SubtitleEmbedMode::Always, true),
            (json!({"embedSubtitles": false}), SubtitleEmbedMode::Skip, false),
            (json!({"subtitleMode": "always", "embedSubtitles": false}), SubtitleEmbedMode::Always, true),
            (json!({"subtitleMode": "skip", "embedSubtitles": true}), SubtitleEmbedMode::Skip, false),
            (json!({"subtitleMode": "auto"}), SubtitleEmbedMode::Skip, false),
        ] {
            let cfg = save_config(&dir, serde_json::from_value(patch).unwrap()).unwrap();
            assert_eq!(cfg.subtitle_mode, expected);
            assert_eq!(cfg.embed_subtitles, embed);
            let saved: serde_json::Value = serde_json::from_str(&fs::read_to_string(&path).unwrap()).unwrap();
            assert_eq!(saved["embedSubtitles"], json!(embed));
            assert_eq!(saved["subtitleMode"], serde_json::to_value(expected).unwrap());
        }
        assert!(serde_json::from_value::<ConfigPatch>(json!({"subtitleMode": "invalid"})).is_err());
    }
}

#[cfg(test)]
mod subtitle_backup_config_tests {
    use super::*;

    #[test]
    fn max_subtitle_backups_defaults_to_three_for_old_config() {
        let mut old = serde_json::to_value(AppConfig::default()).unwrap();
        old.as_object_mut().unwrap().remove("maxSubtitleBackups");
        let restored: AppConfig = serde_json::from_value(old).unwrap();
        assert_eq!(restored.max_subtitle_backups, 3);
    }

    #[test]
    fn max_subtitle_backups_normalizes_to_1_3_5() {
        let got: Vec<u8> = [0u8, 1, 2, 3, 4, 5, 200]
            .into_iter()
            .map(normalize_max_subtitle_backups)
            .collect();
        assert_eq!(got, vec![1, 1, 3, 3, 5, 5, 5]);
    }

    #[test]
    fn save_config_patch_persists_normalized_max_subtitle_backups() {
        let d = std::env::temp_dir().join(format!("ytcs-cfg-bak-{}", uuid::Uuid::new_v4()));
        let patch: ConfigPatch = serde_json::from_str(r#"{"maxSubtitleBackups":4}"#).unwrap();
        let saved = save_config(&d, patch).unwrap();
        assert_eq!(saved.max_subtitle_backups, 5);
        assert_eq!(load_config(&d).max_subtitle_backups, 5);
        let _ = fs::remove_dir_all(&d);
    }
}

#[cfg(test)]
mod ocr_review_tests {
    use super::*;

    #[test]
    fn ocr_review_defaults_off_for_old_config() {
        let config = AppConfig::default();
        assert!(!config.ocr_suggestions);
        assert!(config.ocr_scene_text);
        assert!(config.ocr_filter_decorative_signs);
        let mut old = serde_json::to_value(config).unwrap();
        let obj = old.as_object_mut().unwrap();
        obj.remove("ocrSuggestions");
        obj.remove("ocrSceneText");
        obj.remove("ocrFilterDecorativeSigns");
        let restored: AppConfig = serde_json::from_value(old).unwrap();
        assert!(!restored.ocr_suggestions);
        assert!(restored.ocr_scene_text);
        assert!(restored.ocr_filter_decorative_signs);
    }
}

#[cfg(test)]
mod secrets_migration_tests {
    use super::*;
    use serde_json::Value;

    fn tmp_dir() -> PathBuf {
        std::env::set_var("YTCS_KEYRING_SERVICE", "com.louis.yt-cloud-saver-test");
        let d = std::env::temp_dir().join(format!("ytcs-config-test-{}", uuid::Uuid::new_v4()));
        fs::create_dir_all(&d).unwrap();
        d
    }

    #[test]
    fn serialize_never_contains_key_values() {
        let mut cfg = AppConfig::default();
        cfg.ai_api_key = "TOP-LEVEL-SECRET-AAA".into();
        cfg.whisper_cloud_api_key = "WHISPER-SECRET-BBB".into();
        cfg.ai_profiles.get_mut("gemini").unwrap().api_key = "GEMINI-SECRET-CCC".into();
        let json = serde_json::to_string_pretty(&cfg).unwrap();
        assert!(!json.contains("TOP-LEVEL-SECRET-AAA"));
        assert!(!json.contains("WHISPER-SECRET-BBB"));
        assert!(!json.contains("GEMINI-SECRET-CCC"));
        assert!(!json.contains("apiKey"));
    }

    #[test]
    fn migrate_moves_keys_out_of_config_and_is_idempotent() {
        let _g = secrets::WHISPER_TEST_LOCK.lock().unwrap_or_else(|e| e.into_inner());
        let d = tmp_dir();
        let provider = format!("migtest-{}", uuid::Uuid::new_v4());
        let legacy = serde_json::json!({
            "port": 4873,
            "aiProvider": provider,
            "aiApiKey": "LEGACY-GEMINI-KEY-123",
            "aiProfiles": {
                provider.clone(): { "baseUrl": "", "apiKey": "LEGACY-GEMINI-KEY-123", "model": "m" },
                "openai": { "baseUrl": "https://api.openai.com/v1", "apiKey": "OPENAI-KEY-456", "model": "gpt" }
            },
            "whisperCloudApiKey": "WHISPER-KEY-789"
        });
        let path = d.join("config.json");
        fs::write(&path, serde_json::to_string_pretty(&legacy).unwrap()).unwrap();

        let n = migrate_secrets(&d);
        assert!(n >= 2, "expected at least 2 secrets moved, got {n}");

        let raw = fs::read_to_string(&path).unwrap();
        assert!(!raw.contains("LEGACY-GEMINI-KEY-123"));
        assert!(!raw.contains("OPENAI-KEY-456"));
        assert!(!raw.contains("WHISPER-KEY-789"));
        let root: Value = serde_json::from_str(&raw).unwrap();
        assert_eq!(root["configVersion"], 2);
        assert_eq!(root["aiProfiles"][provider.as_str()]["hasKey"], true);
        assert_eq!(root["whisperCloudHasKey"], true);
        assert!(root.get("aiApiKey").is_none());
        assert!(root.get("whisperCloudApiKey").is_none());
        assert!(root["aiProfiles"][provider.as_str()].get("apiKey").is_none());

        assert_eq!(
            secrets::get(&d, &ai_secret_id(&provider)).as_deref(),
            Some("LEGACY-GEMINI-KEY-123")
        );
        assert_eq!(
            secrets::get(&d, "ai/openai").as_deref(),
            Some("OPENAI-KEY-456")
        );
        assert_eq!(secrets::get(&d, "whisper/cloud").as_deref(), Some("WHISPER-KEY-789"));

        // Idempotent: second run moves nothing and rewrites nothing.
        let before = fs::read_to_string(&path).unwrap();
        assert_eq!(migrate_secrets(&d), 0);
        assert_eq!(fs::read_to_string(&path).unwrap(), before);

        // Hydrated load exposes keys in memory but never in serialized output.
        let cfg = load_config(&d);
        assert_eq!(cfg.whisper_cloud_api_key, "WHISPER-KEY-789");
        assert!(cfg.whisper_cloud_has_key);
        assert!(!serde_json::to_string(&cfg).unwrap().contains("WHISPER-KEY-789"));

        for id in [ai_secret_id(&provider), "ai/openai".to_string(), "whisper/cloud".to_string()] {
            let _ = secrets::delete(&d, &id);
        }
        let _ = fs::remove_dir_all(&d);
    }

    #[test]
    fn empty_patch_key_does_not_wipe_secret() {
        let d = tmp_dir();
        let provider = format!("wipetest-{}", uuid::Uuid::new_v4());
        let mut cfg = AppConfig::default();
        cfg.ai_provider = provider.clone();
        cfg.ai_profiles.insert(
            provider.clone(),
            AiProfile {
                base_url: "https://x".into(),
                api_key: "KEEP-ME-999".into(),
                model: "m".into(),
                has_key: true,
            },
        );
        let json = serde_json::to_string_pretty(&cfg).unwrap();
        write_config_atomic(&config_path(&d), &json).unwrap();
        secrets::set(&d, &ai_secret_id(&provider), "KEEP-ME-999").unwrap();

        let mut patch_map = HashMap::new();
        patch_map.insert(
            provider.clone(),
            AiProfile {
                base_url: "https://y".into(),
                api_key: String::new(),
                model: "m2".into(),
                has_key: true,
            },
        );
        let patch = ConfigPatch {
            ai_profiles: Some(patch_map),
            ..empty_patch()
        };
        let saved = save_config(&d, patch).unwrap();
        assert_eq!(secrets::get(&d, &ai_secret_id(&provider)).as_deref(), Some("KEEP-ME-999"));
        assert!(saved.ai_profiles[&provider].has_key);
        assert_eq!(saved.ai_profiles[&provider].base_url, "https://y");
        assert!(!fs::read_to_string(config_path(&d)).unwrap().contains("KEEP-ME-999"));

        let _ = secrets::delete(&d, &ai_secret_id(&provider));
        let _ = fs::remove_dir_all(&d);
    }

    #[test]
    fn migrate_rolls_back_secrets_when_config_write_fails() {
        let d = tmp_dir();
        // Occupy the atomic-write tmp path with a directory → write fails → rollback.
        fs::create_dir_all(d.join("config.json.tmp")).unwrap();
        let provider = format!("rbtest-{}", uuid::Uuid::new_v4());
        let legacy = serde_json::json!({
            "port": 4873,
            "aiProvider": provider,
            "aiProfiles": {
                provider.clone(): { "baseUrl": "", "apiKey": "ROLLBACK-KEY-1", "model": "m" }
            }
        });
        fs::write(d.join("config.json"), serde_json::to_string_pretty(&legacy).unwrap()).unwrap();

        assert_eq!(migrate_secrets(&d), 0);
        assert!(
            secrets::get(&d, &ai_secret_id(&provider)).is_none(),
            "secret must be rolled back when config write fails"
        );
        // Original config untouched (still has the key — migration will retry next boot).
        assert!(fs::read_to_string(d.join("config.json")).unwrap().contains("ROLLBACK-KEY-1"));
        let _ = fs::remove_dir_all(&d);
    }

    fn empty_patch() -> ConfigPatch {
        serde_json::from_str::<ConfigPatch>("{}").unwrap()
    }
}

#[cfg(test)]
mod secrets_cache_config_tests {
    use super::*;
    use crate::secrets::test_support::{install_fake_backend, FakeKeyring};
    use serde_json::Value;
    use std::sync::Arc;

    fn tmp_dir() -> PathBuf {
        let d = std::env::temp_dir().join(format!("ytcs-cfg-cache-{}", uuid::Uuid::new_v4()));
        fs::create_dir_all(&d).unwrap();
        d
    }

    fn empty_patch() -> ConfigPatch {
        serde_json::from_str::<ConfigPatch>("{}").unwrap()
    }

    #[test]
    fn explicit_delete_preserves_other_keys_and_empty_patches() {
        let fake = Arc::new(FakeKeyring::new());
        fake.seed("ai/gemini", "gemini-key");
        fake.seed("ai/openai", "openai-key");
        fake.seed("whisper/cloud", "whisper-key");
        let _guard = install_fake_backend(fake.clone());
        let d = tmp_dir();
        let patch = serde_json::from_value(serde_json::json!({
            "aiApiKey": " ", "whisperCloudApiKey": "", "aiProfiles": {
                "gemini": {"baseUrl": "", "model": "m", "apiKey": ""}
            }
        })).unwrap();
        save_config(&d, patch).unwrap();
        assert!(fake.contains("ai/gemini"));
        assert!(fake.contains("whisper/cloud"));
        assert!(delete_api_key(&d, "ai/unknown").is_err());
        assert!(delete_api_key(&d, "other").is_err());
        delete_api_key(&d, "ai/gemini").unwrap();
        assert!(!fake.contains("ai/gemini"));
        assert!(fake.contains("ai/openai"));
        assert!(!load_config(&d).ai_profiles["gemini"].has_key);
        delete_api_key(&d, "whisper/cloud").unwrap();
        assert!(!fake.contains("whisper/cloud"));
        assert!(!load_config(&d).whisper_cloud_has_key);
        let _ = fs::remove_dir_all(&d);
    }

    #[test]
    fn migrate_skips_all_secret_reads_when_no_plaintext_keys() {
        let fake = Arc::new(FakeKeyring::new());
        let _guard = install_fake_backend(fake.clone());
        let d = tmp_dir();

        // Both v2 config and legacy-shaped config with empty/absent apiKey fields must not hit backend.
        let v2_cfg = serde_json::json!({
            "configVersion": 2,
            "port": 4873,
            "aiProvider": "gemini",
            "aiProfiles": {
                "gemini": { "baseUrl": "", "model": "m", "hasKey": true },
                "openai": { "baseUrl": "", "model": "gpt", "hasKey": false },
                "ollama": { "baseUrl": "http://127.0.0.1:11434/v1", "model": "qwen", "hasKey": false }
            },
            "whisperCloudHasKey": false
        });
        fs::write(d.join("config.json"), serde_json::to_string_pretty(&v2_cfg).unwrap()).unwrap();
        assert_eq!(migrate_secrets(&d), 0);
        assert_eq!(fake.read_count(), 0);
        assert_eq!(fake.write_count(), 0);

        let empty_legacy = serde_json::json!({
            "port": 4873,
            "aiProvider": "gemini",
            "aiApiKey": "   ",
            "aiProfiles": {
                "gemini": { "baseUrl": "", "apiKey": "", "model": "m" }
            },
            "whisperCloudApiKey": ""
        });
        fs::write(d.join("config.json"), serde_json::to_string_pretty(&empty_legacy).unwrap()).unwrap();
        assert_eq!(migrate_secrets(&d), 0);
        assert_eq!(fake.read_count(), 0);
        assert_eq!(fake.write_count(), 0);

        let _ = fs::remove_dir_all(&d);
    }

    #[test]
    fn migrate_moves_keys_strips_plaintext_is_idempotent_and_rolls_back_with_fake_backend() {
        let fake = Arc::new(FakeKeyring::new());
        let _guard = install_fake_backend(fake.clone());
        let d = tmp_dir();

        let legacy = serde_json::json!({
            "port": 4873,
            "aiProvider": "gemini",
            "aiApiKey": "FAKE-TOP-KEY",
            "aiProfiles": {
                "gemini": { "baseUrl": "", "apiKey": "FAKE-GEMINI-MIG", "model": "m" },
                "openai": { "baseUrl": "https://api.openai.com/v1", "apiKey": "FAKE-OPENAI-MIG", "model": "gpt" }
            },
            "whisperCloudApiKey": "FAKE-WHISPER-MIG"
        });
        let path = d.join("config.json");
        fs::write(&path, serde_json::to_string_pretty(&legacy).unwrap()).unwrap();

        let moved = migrate_secrets(&d);
        assert_eq!(moved, 3);
        assert_eq!(fake.raw_value("ai/gemini").as_deref(), Some("FAKE-GEMINI-MIG"));
        assert_eq!(fake.raw_value("ai/openai").as_deref(), Some("FAKE-OPENAI-MIG"));
        assert_eq!(fake.raw_value("whisper/cloud").as_deref(), Some("FAKE-WHISPER-MIG"));

        let raw = fs::read_to_string(&path).unwrap();
        assert!(!raw.contains("FAKE-GEMINI-MIG"));
        assert!(!raw.contains("FAKE-OPENAI-MIG"));
        assert!(!raw.contains("FAKE-WHISPER-MIG"));
        let root: Value = serde_json::from_str(&raw).unwrap();
        assert_eq!(root["configVersion"], 2);
        assert_eq!(root["aiProfiles"]["gemini"]["hasKey"], true);
        assert_eq!(root["aiProfiles"]["openai"]["hasKey"], true);
        assert_eq!(root["whisperCloudHasKey"], true);
        assert!(root.get("aiApiKey").is_none());
        assert!(root.get("whisperCloudApiKey").is_none());
        assert!(root["aiProfiles"]["gemini"].get("apiKey").is_none());

        // Second migration run is a zero-read no-op.
        let reads_before = fake.read_count();
        let before = fs::read_to_string(&path).unwrap();
        assert_eq!(migrate_secrets(&d), 0);
        assert_eq!(fake.read_count(), reads_before);
        assert_eq!(fs::read_to_string(&path).unwrap(), before);

        // Rollback case: block atomic config write via config.json.tmp directory.
        let rb_dir = tmp_dir();
        fs::create_dir_all(rb_dir.join("config.json.tmp")).unwrap();
        let rb_legacy = serde_json::json!({
            "port": 4873,
            "aiProvider": "customrb",
            "aiProfiles": {
                "customrb": { "baseUrl": "", "apiKey": "FAKE-ROLLBACK-KEY", "model": "m" }
            }
        });
        fs::write(rb_dir.join("config.json"), serde_json::to_string_pretty(&rb_legacy).unwrap()).unwrap();
        assert_eq!(migrate_secrets(&rb_dir), 0);
        assert!(!fake.contains("ai/customrb"));
        assert!(fs::read_to_string(rb_dir.join("config.json")).unwrap().contains("FAKE-ROLLBACK-KEY"));

        let _ = fs::remove_dir_all(&d);
        let _ = fs::remove_dir_all(&rb_dir);
    }

    #[test]
    fn repeated_load_config_dashboard_polls_use_cache_and_never_leak_secrets() {
        let fake = Arc::new(FakeKeyring::new());
        fake.seed("ai/gemini", "FAKE-GEMINI-TEST-KEY");
        fake.seed("whisper/cloud", "FAKE-WHISPER-TEST-KEY");
        let _guard = install_fake_backend(fake.clone());
        let d = tmp_dir();

        // Simulate 5 consecutive get_dashboard_state -> load_config polls.
        let mut last_cfg = load_config(&d);
        assert_eq!(fake.read_count(), 4); // 3 default ai_profiles + whisper/cloud
        assert!(last_cfg.ai_profiles["gemini"].has_key);
        assert_eq!(last_cfg.ai_profiles["gemini"].api_key, "FAKE-GEMINI-TEST-KEY");
        assert!(last_cfg.whisper_cloud_has_key);
        assert_eq!(last_cfg.whisper_cloud_api_key, "FAKE-WHISPER-TEST-KEY");

        for _ in 0..4 {
            last_cfg = load_config(&d);
        }
        assert_eq!(fake.read_count(), 4);

        let serialized = serde_json::to_string(&last_cfg).unwrap();
        assert!(!serialized.contains("FAKE-GEMINI-TEST-KEY"));
        assert!(!serialized.contains("FAKE-WHISPER-TEST-KEY"));
        assert!(!serialized.contains("apiKey"));

        // Mutating key via save_config updates cache in place with 0 extra backend reads.
        let mut patch_profiles = HashMap::new();
        patch_profiles.insert(
            "gemini".to_string(),
            AiProfile {
                base_url: String::new(),
                api_key: "FAKE-GEMINI-UPDATED".to_string(),
                model: "gemini-2.5-flash".to_string(),
                has_key: true,
            },
        );
        let saved = save_config(
            &d,
            ConfigPatch {
                ai_profiles: Some(patch_profiles),
                ..empty_patch()
            },
        )
        .unwrap();
        assert_eq!(saved.ai_profiles["gemini"].api_key, "FAKE-GEMINI-UPDATED");

        let reloaded = load_config(&d);
        assert_eq!(reloaded.ai_profiles["gemini"].api_key, "FAKE-GEMINI-UPDATED");
        assert_eq!(fake.read_count(), 4);

        let on_disk = fs::read_to_string(config_path(&d)).unwrap();
        assert!(!on_disk.contains("FAKE-GEMINI-UPDATED"));
        assert!(!on_disk.contains("FAKE-WHISPER-TEST-KEY"));
        assert!(!serde_json::to_string(&reloaded).unwrap().contains("FAKE-GEMINI-UPDATED"));

        let _ = fs::remove_dir_all(&d);
    }
}

#[cfg(test)]
mod player_prefs_tests {
    use super::*;

    #[test]
    fn legacy_player_prefs_deserialize_with_new_defaults() {
        let raw = r#"{"subMode":"translated","fontSize":21,"volume":0.7,"dubEnabled":true,"dubVoice":"vi-VN-NamMinhNeural"}"#;
        let prefs: PlayerPrefs = serde_json::from_str(raw).unwrap();
        assert_eq!(prefs.sub_mode, "translated");
        assert_eq!(prefs.sign_style, "blend");
        assert_eq!(prefs.font_size, 21);
        assert_eq!(prefs.dub_male_voice, "vieneu:Hải Đăng");
        assert_eq!(prefs.dub_female_voice, "vieneu:Ngọc Huyền");
        assert_eq!(prefs.sub_bg_mode, "blur");
        assert_eq!(prefs.sub_pos_x_pct, 50.0);
        assert_eq!(prefs.sub_pos_y_pct, 78.0);
        assert!(prefs.sub_auto_align_hardsub);
        assert!(!prefs.theater_mode);
        assert!(!prefs.theater_rail_collapsed);
    }

    #[test]
    fn player_prefs_roundtrip_preserves_theater_and_voice_fields() {
        let mut prefs = PlayerPrefs::default();
        prefs.dub_male_voice = "vi-VN-NamMinhNeural".to_string();
        prefs.dub_female_voice = "vi-VN-HoaiMyNeural".to_string();
        prefs.sub_bg_mode = "solid".to_string();
        prefs.sub_pos_x_pct = 50.0;
        prefs.sub_pos_y_pct = 82.5;
        prefs.sub_auto_align_hardsub = false;
        prefs.theater_mode = true;
        prefs.theater_rail_collapsed = true;
        prefs.sign_style = "box".to_string();

        let json = serde_json::to_string(&prefs).unwrap();
        let parsed: PlayerPrefs = serde_json::from_str(&json).unwrap();
        assert_eq!(parsed.dub_male_voice, "vi-VN-NamMinhNeural");
        assert_eq!(parsed.dub_female_voice, "vi-VN-HoaiMyNeural");
        assert_eq!(parsed.sub_bg_mode, "solid");
        assert_eq!(parsed.sub_pos_y_pct, 82.5);
        assert!(!parsed.sub_auto_align_hardsub);
        assert!(parsed.theater_mode);
        assert!(parsed.theater_rail_collapsed);
        assert_eq!(parsed.sign_style, "box");
    }
}
