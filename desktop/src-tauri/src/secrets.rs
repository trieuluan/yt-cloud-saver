//! Multi-platform API-key storage (YTCL-50).
//!
//! Read chain: env var → OS keychain (`keyring`) → encrypted vault file → session RAM.
//! Write chain: keychain → vault → session. Plaintext secrets NEVER touch disk outside
//! the encrypted vault.
//!
//! Vault (owner decision 1A'): self-unlocking — no passphrase, no re-prompt.
//! SECURITY CONTRACT / LIMITS — read before changing anything here:
//! - Vault key = `blake3::derive_key("yt-cloud-saver.vault.v1", fingerprint)` where
//!   `fingerprint = machine_id || 0x00 || username` (machine_id REQUIRED, username is
//!   optional binding). Chacha20-Poly1305 (XChaCha20) via the audited `chacha20poly1305`
//!   crate; KDF is `blake3::derive_key`. Do not hand-roll algorithms.
//! - Threat model: protects secrets leaked via backups, config copies, HTTP, logs.
//!   Does NOT protect against malware running as the same user (it can read machine_id
//!   or call this API). Never claim otherwise in UI/docs.
//! - Vault key entropy == machine_id entropy (IOPlatformUUID / machine-id / MachineGuid).
//!   No machine id → vault refused → session-only (re-enter keys each launch).
//! - Different machine or user account → vault unreadable BY DESIGN (re-enter keys;
//!   no secret export).
//! - Env overrides always win (CI/tests/power users): `YTCS_API_KEY_<PROVIDER>` and
//!   `YTCS_WHISPER_CLOUD_API_KEY`.
//! - Secret IDs: `ai/<provider>` (open map, custom providers included), `whisper/cloud`.

use std::collections::HashMap;
use std::fs;
use std::path::Path;
use std::sync::{LazyLock, Mutex, OnceLock};

use chacha20poly1305::aead::{Aead, AeadCore, KeyInit, OsRng};
use chacha20poly1305::{Key, XChaCha20Poly1305, XNonce};

const KEYRING_SERVICE: &str = "com.louis.yt-cloud-saver";
const VAULT_FILE: &str = "secrets.vault";
const VAULT_MAGIC: &[u8; 4] = b"YTV1";
const VAULT_KDF_CONTEXT: &str = "yt-cloud-saver.vault.v1";

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Backend {
    Keyring,
    Vault,
    SessionOnly,
}

impl Backend {
    pub fn as_str(self) -> &'static str {
        match self {
            Backend::Keyring => "keyring",
            Backend::Vault => "vault",
            Backend::SessionOnly => "session",
        }
    }
}

/// Session-only RAM cache — the last fallback. Never written to disk.
static SESSION: LazyLock<Mutex<HashMap<String, String>>> =
    LazyLock::new(|| Mutex::new(HashMap::new()));

/// Derived vault key, cached per process (function of machine identity only).
static VAULT_KEY: OnceLock<Option<[u8; 32]>> = OnceLock::new();

/// Keyring availability probe, cached per process (keychain access won't flip mid-run).
static KEYRING_OK: OnceLock<bool> = OnceLock::new();

pub fn env_var_for(id: &str) -> String {
    if id == "whisper/cloud" {
        return "YTCS_WHISPER_CLOUD_API_KEY".to_string();
    }
    let name = id.strip_prefix("ai/").unwrap_or(id);
    let norm: String = name
        .chars()
        .map(|c| if c.is_ascii_alphanumeric() { c.to_ascii_uppercase() } else { '_' })
        .collect();
    format!("YTCS_API_KEY_{norm}")
}

pub fn get(data_dir: &Path, id: &str) -> Option<String> {
    if let Ok(v) = std::env::var(env_var_for(id)) {
        if !v.trim().is_empty() {
            return Some(v);
        }
    }
    if keyring_available() {
        if let Ok(entry) = keyring_entry(id) {
            if let Ok(v) = entry.get_password() {
                if !v.is_empty() {
                    return Some(v);
                }
            }
        }
    }
    if let Some(v) = vault_get(data_dir, id) {
        return Some(v);
    }
    SESSION
        .lock()
        .ok()
        .and_then(|m| m.get(id).cloned())
        .filter(|v| !v.is_empty())
}

pub fn has(data_dir: &Path, id: &str) -> bool {
    get(data_dir, id).is_some()
}

pub fn set(data_dir: &Path, id: &str, value: &str) -> Result<(), String> {
    let value = value.trim();
    if value.is_empty() {
        return Err("refusing to store empty secret".to_string());
    }
    if keyring_available() {
        if let Ok(entry) = keyring_entry(id) {
            if entry.set_password(value).is_ok() {
                vault_delete(data_dir, id);
                if let Ok(mut m) = SESSION.lock() {
                    m.remove(id);
                }
                return Ok(());
            }
        }
    }
    if vault_put(data_dir, id, value).is_ok() {
        return Ok(());
    }
    if let Ok(mut m) = SESSION.lock() {
        m.insert(id.to_string(), value.to_string());
        return Ok(());
    }
    Err("no secret backend available".to_string())
}

pub fn delete(data_dir: &Path, id: &str) -> Result<(), String> {
    if let Ok(entry) = keyring_entry(id) {
        let _ = entry.delete_credential();
    }
    vault_delete(data_dir, id);
    if let Ok(mut m) = SESSION.lock() {
        m.remove(id);
    }
    Ok(())
}

/// Where a newly-set secret would land. UI uses this for the weak-backend warning.
pub fn backend(_data_dir: &Path) -> Backend {
    if keyring_available() {
        Backend::Keyring
    } else if vault_key().is_some() {
        Backend::Vault
    } else {
        Backend::SessionOnly
    }
}

// --- keyring ---------------------------------------------------------------

fn keyring_service() -> String {
    // Test override so unit tests never touch the real login keychain entry namespace.
    std::env::var("YTCS_KEYRING_SERVICE").unwrap_or_else(|_| KEYRING_SERVICE.to_string())
}

fn keyring_entry(id: &str) -> Result<keyring::Entry, keyring::Error> {
    keyring::Entry::new(&keyring_service(), id)
}

fn keyring_available() -> bool {
    *KEYRING_OK.get_or_init(|| {
        let Ok(entry) = keyring::Entry::new(&keyring_service(), "__ytcs_probe__") else {
            return false;
        };
        matches!(
            entry.get_password(),
            Ok(_) | Err(keyring::Error::NoEntry)
        )
    })
}

// --- machine identity + vault ----------------------------------------------

fn machine_id() -> Option<String> {
    #[cfg(target_os = "linux")]
    {
        for p in ["/etc/machine-id", "/var/lib/dbus/machine-id"] {
            if let Ok(s) = fs::read_to_string(p) {
                let s = s.trim();
                if !s.is_empty() {
                    return Some(s.to_string());
                }
            }
        }
        None
    }
    #[cfg(target_os = "macos")]
    {
        let out = std::process::Command::new("ioreg")
            .args(["-rd1", "-c", "IOPlatformExpertDevice"])
            .output()
            .ok()?;
        let text = String::from_utf8_lossy(&out.stdout);
        for line in text.lines() {
            if let Some(rest) = line.split("IOPlatformUUID").nth(1) {
                if let Some(v) = rest.split('"').nth(1) {
                    if !v.is_empty() {
                        return Some(v.to_string());
                    }
                }
            }
        }
        None
    }
    #[cfg(target_os = "windows")]
    {
        let out = std::process::Command::new("reg")
            .args([
                "query",
                r"HKLM\SOFTWARE\Microsoft\Cryptography",
                "/v",
                "MachineGuid",
            ])
            .output()
            .ok()?;
        let text = String::from_utf8_lossy(&out.stdout);
        for tok in text.split_whitespace().rev() {
            if tok.contains('-') && tok.len() >= 30 {
                return Some(tok.to_string());
            }
        }
        None
    }
    #[cfg(not(any(target_os = "linux", target_os = "macos", target_os = "windows")))]
    {
        None
    }
}

fn vault_key() -> Option<[u8; 32]> {
    *VAULT_KEY.get_or_init(|| {
        let machine = machine_id()?;
        let user = std::env::var("USER")
            .or_else(|_| std::env::var("USERNAME"))
            .unwrap_or_default();
        let mut material = machine.into_bytes();
        material.push(0);
        material.extend_from_slice(user.as_bytes());
        Some(blake3::derive_key(VAULT_KDF_CONTEXT, &material))
    })
}

fn vault_path(data_dir: &Path) -> std::path::PathBuf {
    data_dir.join(VAULT_FILE)
}

fn vault_load(data_dir: &Path) -> Option<HashMap<String, String>> {
    let key = vault_key()?;
    let raw = fs::read(vault_path(data_dir)).ok()?;
    if raw.len() < VAULT_MAGIC.len() + 1 + 24 + 16 || &raw[..4] != VAULT_MAGIC {
        return None;
    }
    let nonce = XNonce::from_slice(&raw[5..29]);
    let cipher = XChaCha20Poly1305::new(Key::from_slice(&key));
    let plain = cipher.decrypt(nonce, &raw[29..]).ok()?;
    serde_json::from_slice(&plain).ok()
}

fn vault_store(data_dir: &Path, map: &HashMap<String, String>) -> Result<(), String> {
    let key = vault_key().ok_or_else(|| "no machine identity for vault".to_string())?;
    let plain = serde_json::to_vec(map).map_err(|e| e.to_string())?;
    let cipher = XChaCha20Poly1305::new(Key::from_slice(&key));
    let nonce = XChaCha20Poly1305::generate_nonce(&mut OsRng);
    let ct = cipher.encrypt(&nonce, plain.as_slice()).map_err(|_| "vault encrypt failed".to_string())?;
    let mut out = Vec::with_capacity(4 + 1 + 24 + ct.len());
    out.extend_from_slice(VAULT_MAGIC);
    out.push(1); // format version
    out.extend_from_slice(&nonce);
    out.extend_from_slice(&ct);
    let path = vault_path(data_dir);
    let tmp = path.with_extension("vault.tmp");
    fs::create_dir_all(data_dir).map_err(|e| e.to_string())?;
    fs::write(&tmp, &out).map_err(|e| e.to_string())?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let _ = fs::set_permissions(&tmp, fs::Permissions::from_mode(0o600));
    }
    fs::rename(&tmp, &path).map_err(|e| e.to_string())
}

fn vault_get(data_dir: &Path, id: &str) -> Option<String> {
    vault_load(data_dir)?.get(id).cloned().filter(|v| !v.is_empty())
}

fn vault_put(data_dir: &Path, id: &str, value: &str) -> Result<(), String> {
    let mut map = vault_load(data_dir).unwrap_or_default();
    map.insert(id.to_string(), value.to_string());
    vault_store(data_dir, &map)
}

fn vault_delete(data_dir: &Path, id: &str) {
    if vault_key().is_none() {
        return;
    }
    if let Some(mut map) = vault_load(data_dir) {
        if map.remove(id).is_some() {
            let _ = vault_store(data_dir, &map);
        }
    }
}

/// Tests that touch the fixed `whisper/cloud` id share one keyring namespace; hold this to serialize them.
#[cfg(test)]
pub(crate) static WHISPER_TEST_LOCK: Mutex<()> = Mutex::new(());

#[cfg(test)]
mod tests {
    use super::*;

    fn tmp_dir() -> std::path::PathBuf {
        let d = std::env::temp_dir().join(format!("ytcs-secrets-test-{}", uuid::Uuid::new_v4()));
        fs::create_dir_all(&d).unwrap();
        d
    }

    fn isolate_keyring() {
        std::env::set_var("YTCS_KEYRING_SERVICE", "com.louis.yt-cloud-saver-test");
    }

    #[test]
    fn env_override_wins() {
        let d = tmp_dir();
        std::env::set_var("YTCS_API_KEY_ENVTST1", "from-env");
        assert_eq!(get(&d, "ai/envtst1").as_deref(), Some("from-env"));
        std::env::remove_var("YTCS_API_KEY_ENVTST1");
    }

    #[test]
    fn set_get_delete_roundtrip() {
        isolate_keyring();
        let d = tmp_dir();
        let id = format!("ai/rt-{}", uuid::Uuid::new_v4());
        assert!(!has(&d, &id));
        set(&d, &id, "secret-value-1").unwrap();
        assert!(has(&d, &id));
        assert_eq!(get(&d, &id).as_deref(), Some("secret-value-1"));
        delete(&d, &id).unwrap();
        assert!(!has(&d, &id));
        let _ = fs::remove_dir_all(&d);
    }

    #[test]
    fn never_stores_plaintext_on_disk() {
        isolate_keyring();
        let d = tmp_dir();
        let id = format!("ai/plain-{}", uuid::Uuid::new_v4());
        set(&d, &id, "super-secret-xyz").unwrap();
        if let Ok(entries) = fs::read_dir(&d) {
            for e in entries.flatten() {
                let bytes = fs::read(e.path()).unwrap_or_default();
                assert!(
                    !bytes.windows(16).any(|w| w == b"super-secret-xyz"),
                    "plaintext leaked into {:?}",
                    e.path()
                );
            }
        }
        delete(&d, &id).unwrap();
        let _ = fs::remove_dir_all(&d);
    }

    #[test]
    fn vault_roundtrip_when_machine_id_present() {
        isolate_keyring();
        if vault_key().is_none() {
            return; // no machine identity → session-only by design
        }
        let d = tmp_dir();
        let id = format!("ai/vault-{}", uuid::Uuid::new_v4());
        vault_put(&d, &id, "vault-secret-2").unwrap();
        assert_eq!(vault_get(&d, &id).as_deref(), Some("vault-secret-2"));
        vault_delete(&d, &id);
        assert_eq!(vault_get(&d, &id), None);
        let _ = fs::remove_dir_all(&d);
    }

    #[test]
    fn env_var_names() {
        assert_eq!(env_var_for("ai/gemini"), "YTCS_API_KEY_GEMINI");
        assert_eq!(env_var_for("ai/openai"), "YTCS_API_KEY_OPENAI");
        assert_eq!(env_var_for("ai/my custom"), "YTCS_API_KEY_MY_CUSTOM");
        assert_eq!(env_var_for("whisper/cloud"), "YTCS_WHISPER_CLOUD_API_KEY");
    }
}
