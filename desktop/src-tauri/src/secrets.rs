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
use std::io::ErrorKind;
use std::path::{Path, PathBuf};
use std::sync::{Arc, LazyLock, Mutex, OnceLock, RwLock};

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

/// Derived vault key, cached per process (function of machine identity only).
static VAULT_KEY: OnceLock<Option<[u8; 32]>> = OnceLock::new();

/// Keyring availability probe, cached per process (keychain access won't flip mid-run).
static KEYRING_OK: OnceLock<bool> = OnceLock::new();

static CACHE: LazyLock<SecretCache> = LazyLock::new(SecretCache::new);
static QA_CACHE: LazyLock<SecretCache> = LazyLock::new(SecretCache::new);
static OS_KEYRING: OsKeyringBackend = OsKeyringBackend;

/// YTCL-136: macOS Security.framework deadlocks under concurrent `SecKeychain*`
/// calls (lock inversion inside `LocalFileLocker`/`KCCursor` — reproduced as
/// `__psynch_mutexwait` forever when several threads hit the keychain at once).
/// Serialize every OS-keychain call in-process; the app is single-process.
static KEYRING_LOCK: Mutex<()> = Mutex::new(());

#[derive(Clone, PartialEq, Eq)]
pub(crate) enum StoreRead {
    Found(String),
    NotFound,
    Error,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum StoreWrite {
    Ok,
    Error,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum StoreDelete {
    Deleted,
    Error,
}

pub(crate) trait KeyringBackend: Send + Sync {
    fn is_available(&self) -> bool;
    fn service_name(&self) -> String;
    fn get_password(&self, id: &str) -> StoreRead;
    fn set_password(&self, id: &str, value: &str) -> StoreWrite;
    fn delete_credential(&self, id: &str) -> StoreDelete;
}

struct OsKeyringBackend;

impl KeyringBackend for OsKeyringBackend {
    fn is_available(&self) -> bool {
        keyring_available()
    }

    fn service_name(&self) -> String {
        keyring_service()
    }

    fn get_password(&self, id: &str) -> StoreRead {
        let _serial = KEYRING_LOCK.lock().unwrap_or_else(|e| e.into_inner());
        match keyring_entry(id) {
            Ok(entry) => match entry.get_password() {
                Ok(v) if !v.is_empty() => StoreRead::Found(v),
                Ok(_) | Err(keyring::Error::NoEntry) => StoreRead::NotFound,
                Err(_) => StoreRead::Error,
            },
            Err(_) => StoreRead::Error,
        }
    }

    fn set_password(&self, id: &str, value: &str) -> StoreWrite {
        let _serial = KEYRING_LOCK.lock().unwrap_or_else(|e| e.into_inner());
        match keyring_entry(id) {
            Ok(entry) if entry.set_password(value).is_ok() => StoreWrite::Ok,
            _ => StoreWrite::Error,
        }
    }

    fn delete_credential(&self, id: &str) -> StoreDelete {
        let _serial = KEYRING_LOCK.lock().unwrap_or_else(|e| e.into_inner());
        match keyring_entry(id) {
            Ok(entry) => match entry.delete_credential() {
                Ok(()) | Err(keyring::Error::NoEntry) => StoreDelete::Deleted,
                Err(_) => StoreDelete::Error,
            },
            Err(_) => StoreDelete::Error,
        }
    }
}

#[derive(Clone, PartialEq, Eq, Hash)]
struct CacheKey {
    service: String,
    data_dir: PathBuf,
    id: String,
}

#[derive(Default)]
struct CacheState {
    entries: HashMap<CacheKey, Option<String>>,
    versions: HashMap<CacheKey, u64>,
}

pub(crate) struct SecretCache {
    state: RwLock<CacheState>,
    in_flight: Mutex<HashMap<CacheKey, Arc<Mutex<()>>>>,
    /// Session-only RAM fallback (isolated per SecretCache instance). Never written to disk.
    session: Mutex<HashMap<String, String>>,
}

struct KeyLease<'a> {
    cache: &'a SecretCache,
    key: CacheKey,
    mutex: Arc<Mutex<()>>,
}

impl Drop for KeyLease<'_> {
    fn drop(&mut self) {
        let mut map = self.cache.in_flight.lock().unwrap_or_else(|e| e.into_inner());
        if let Some(existing) = map.get(&self.key) {
            // Only remove when this lease and the map entry are the last two Arc references.
            if Arc::ptr_eq(existing, &self.mutex) && Arc::strong_count(existing) == 2 {
                map.remove(&self.key);
            }
        }
    }
}

impl SecretCache {
    pub(crate) fn new() -> Self {
        Self {
            state: RwLock::new(CacheState::default()),
            in_flight: Mutex::new(HashMap::new()),
            session: Mutex::new(HashMap::new()),
        }
    }

    fn isolated_get(&self, id: &str) -> Option<String> {
        self.session.lock().ok()?.get(id).cloned()
    }

    fn isolated_set(&self, id: &str, value: &str) -> Result<(), String> {
        let value = value.trim();
        if value.is_empty() {
            return Err("refusing to store empty secret".to_string());
        }
        self.session.lock().map_err(|_| "no secret backend available".to_string())?
            .insert(id.to_string(), value.to_string());
        Ok(())
    }

    fn isolated_delete(&self, id: &str) -> Result<(), String> {
        self.session.lock().map_err(|_| "no secret backend available".to_string())?.remove(id);
        Ok(())
    }

    fn acquire_lease<'a>(&'a self, key: &CacheKey) -> KeyLease<'a> {
        let mutex = {
            let mut map = self.in_flight.lock().unwrap_or_else(|e| e.into_inner());
            map.entry(key.clone())
                .or_insert_with(|| Arc::new(Mutex::new(())))
                .clone()
        };
        KeyLease {
            cache: self,
            key: key.clone(),
            mutex,
        }
    }

    fn record_set(&self, key: &CacheKey, val: Option<String>) {
        let mut st = self.state.write().unwrap_or_else(|e| e.into_inner());
        let ver = st.versions.entry(key.clone()).or_insert(0);
        *ver = ver.wrapping_add(1);
        st.entries.insert(key.clone(), val);
    }

    fn invalidate(&self, key: &CacheKey) {
        let mut st = self.state.write().unwrap_or_else(|e| e.into_inner());
        let ver = st.versions.entry(key.clone()).or_insert(0);
        *ver = ver.wrapping_add(1);
        st.entries.remove(key);
    }

    fn get_with(
        &self,
        backend: &dyn KeyringBackend,
        data_dir: &Path,
        id: &str,
    ) -> Option<String> {
        if let Ok(v) = std::env::var(env_var_for(id)) {
            if !v.trim().is_empty() {
                return Some(v);
            }
        }
        let key = CacheKey {
            service: backend.service_name(),
            data_dir: data_dir.to_path_buf(),
            id: id.to_string(),
        };
        {
            let st = self.state.read().unwrap_or_else(|e| e.into_inner());
            if let Some(cached) = st.entries.get(&key) {
                return cached.clone();
            }
        }

        let lease = self.acquire_lease(&key);
        let _key_guard = lease.mutex.lock().unwrap_or_else(|e| e.into_inner());
        let start_ver = {
            let st = self.state.read().unwrap_or_else(|e| e.into_inner());
            if let Some(cached) = st.entries.get(&key) {
                return cached.clone();
            }
            st.versions.get(&key).copied().unwrap_or(0)
        };

        let mut saw_backend_error = false;
        let mut resolved: Option<String> = None;

        if backend.is_available() {
            match backend.get_password(id) {
                StoreRead::Found(v) => resolved = Some(v),
                StoreRead::NotFound => {}
                StoreRead::Error => saw_backend_error = true,
            }
        }

        if resolved.is_none() {
            match vault_get_detailed(data_dir, id) {
                StoreRead::Found(v) => resolved = Some(v),
                StoreRead::NotFound => {}
                StoreRead::Error => saw_backend_error = true,
            }
        }

        if resolved.is_none() {
            resolved = self
                .session
                .lock()
                .ok()
                .and_then(|m| m.get(id).cloned())
                .filter(|v| !v.is_empty());
        }

        if !saw_backend_error {
            let mut st = self.state.write().unwrap_or_else(|e| e.into_inner());
            let cur_ver = st.versions.get(&key).copied().unwrap_or(0);
            if cur_ver == start_ver {
                st.entries.insert(key, resolved.clone());
            } else if let Some(newer) = st.entries.get(&key) {
                return newer.clone();
            }
        }

        resolved
    }

    fn set_with(
        &self,
        backend: &dyn KeyringBackend,
        data_dir: &Path,
        id: &str,
        value: &str,
    ) -> Result<(), String> {
        let value = value.trim();
        if value.is_empty() {
            return Err("refusing to store empty secret".to_string());
        }
        let key = CacheKey {
            service: backend.service_name(),
            data_dir: data_dir.to_path_buf(),
            id: id.to_string(),
        };
        let lease = self.acquire_lease(&key);
        let _key_guard = lease.mutex.lock().unwrap_or_else(|e| e.into_inner());
        let keyring_avail = backend.is_available();

        if keyring_avail && backend.set_password(id, value) == StoreWrite::Ok {
            let _ = vault_delete_detailed(data_dir, id);
            if let Ok(mut m) = self.session.lock() {
                m.remove(id);
            }
            self.record_set(&key, Some(value.to_string()));
            return Ok(());
        }

        if vault_put(data_dir, id, value).is_ok() {
            if let Ok(mut m) = self.session.lock() {
                m.remove(id);
            }
            if keyring_avail {
                self.invalidate(&key);
            } else {
                self.record_set(&key, Some(value.to_string()));
            }
            return Ok(());
        }

        if let Ok(mut m) = self.session.lock() {
            m.insert(id.to_string(), value.to_string());
            if keyring_avail {
                self.invalidate(&key);
            } else {
                self.record_set(&key, Some(value.to_string()));
            }
            return Ok(());
        }

        Err("no secret backend available".to_string())
    }

    fn delete_with(
        &self,
        backend: &dyn KeyringBackend,
        data_dir: &Path,
        id: &str,
    ) -> Result<(), String> {
        let key = CacheKey {
            service: backend.service_name(),
            data_dir: data_dir.to_path_buf(),
            id: id.to_string(),
        };
        let lease = self.acquire_lease(&key);
        let _key_guard = lease.mutex.lock().unwrap_or_else(|e| e.into_inner());

        let keyring_delete_ok = if backend.is_available() {
            backend.delete_credential(id) == StoreDelete::Deleted
        } else {
            true
        };
        let vault_delete_ok = vault_delete_detailed(data_dir, id);
        if let Ok(mut m) = self.session.lock() {
            m.remove(id);
        }
        if keyring_delete_ok && vault_delete_ok {
            self.record_set(&key, None);
        } else {
            // Do not keep a stale cached value and do not negative-cache None on backend error.
            self.invalidate(&key);
        }
        Ok(())
    }
}

#[cfg(test)]
thread_local! {
    static TEST_OVERRIDE: std::cell::RefCell<Option<(Arc<SecretCache>, Arc<dyn KeyringBackend>)>> =
        const { std::cell::RefCell::new(None) };
}

fn with_active<R>(f: impl FnOnce(&SecretCache, &dyn KeyringBackend) -> R) -> R {
    #[cfg(test)]
    {
        let override_pair = TEST_OVERRIDE.with(|cell| cell.borrow().clone());
        if let Some((cache, backend)) = override_pair {
            return f(&cache, backend.as_ref());
        }
    }
    f(&CACHE, &OS_KEYRING)
}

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
    get_for_mode(data_dir, id, crate::qa_isolated())
}

fn get_for_mode(data_dir: &Path, id: &str, isolated: bool) -> Option<String> {
    if isolated {
        return QA_CACHE.isolated_get(id);
    }
    with_active(|cache, backend| cache.get_with(backend, data_dir, id))
}

pub fn has(data_dir: &Path, id: &str) -> bool {
    get(data_dir, id).is_some()
}

pub fn set(data_dir: &Path, id: &str, value: &str) -> Result<(), String> {
    set_for_mode(data_dir, id, value, crate::qa_isolated())
}

fn set_for_mode(data_dir: &Path, id: &str, value: &str, isolated: bool) -> Result<(), String> {
    if isolated {
        return QA_CACHE.isolated_set(id, value);
    }
    with_active(|cache, backend| cache.set_with(backend, data_dir, id, value))
}

pub fn delete(data_dir: &Path, id: &str) -> Result<(), String> {
    delete_for_mode(data_dir, id, crate::qa_isolated())
}

fn delete_for_mode(data_dir: &Path, id: &str, isolated: bool) -> Result<(), String> {
    if isolated {
        return QA_CACHE.isolated_delete(id);
    }
    with_active(|cache, backend| cache.delete_with(backend, data_dir, id))
}

/// Where a newly-set secret would land. UI uses this for the weak-backend warning.
pub fn backend(_data_dir: &Path) -> Backend {
    if crate::qa_isolated() {
        return Backend::SessionOnly;
    }
    with_active(|_cache, backend| {
        if backend.is_available() {
            Backend::Keyring
        } else if vault_key().is_some() {
            Backend::Vault
        } else {
            Backend::SessionOnly
        }
    })
}

/// Keychain or nothing, for secrets that must never land in a file or in RAM
/// only: the Telegram app keys (`telegram/app`) and session (`telegram/session`).
/// Unlike [`get`]/[`set`]/[`delete`] these never read an env var, never fall
/// back to the file vault or the session map, and never report success when
/// the keychain failed. Errors are fixed codes, so no key or phone number can
/// travel in a message.
pub mod keychain_only {
    use super::{with_active, StoreDelete, StoreRead, StoreWrite};

    pub const UNAVAILABLE: &str = "keychain_unavailable";
    pub const READ_FAILED: &str = "keychain_read_failed";
    pub const WRITE_FAILED: &str = "keychain_write_failed";
    pub const DELETE_FAILED: &str = "keychain_delete_failed";

    pub fn get(id: &str) -> Result<Option<String>, &'static str> {
        with_active(|_cache, backend| {
            if !backend.is_available() {
                return Err(UNAVAILABLE);
            }
            match backend.get_password(id) {
                StoreRead::Found(v) => Ok(Some(v)),
                StoreRead::NotFound => Ok(None),
                StoreRead::Error => Err(READ_FAILED),
            }
        })
    }

    pub fn set(id: &str, value: &str) -> Result<(), &'static str> {
        with_active(|_cache, backend| {
            if !backend.is_available() {
                return Err(UNAVAILABLE);
            }
            match backend.set_password(id, value) {
                StoreWrite::Ok => Ok(()),
                StoreWrite::Error => Err(WRITE_FAILED),
            }
        })
    }

    /// Reports the failure instead of swallowing it, so logging out can tell
    /// the Owner the session is still on this machine.
    pub fn delete(id: &str) -> Result<(), &'static str> {
        with_active(|_cache, backend| {
            if !backend.is_available() {
                return Err(UNAVAILABLE);
            }
            match backend.delete_credential(id) {
                StoreDelete::Deleted => Ok(()),
                StoreDelete::Error => Err(DELETE_FAILED),
            }
        })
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
        // Probe touches the real keychain — same serialization rule as the
        // OsKeyringBackend methods (see KEYRING_LOCK).
        let _serial = KEYRING_LOCK.lock().unwrap_or_else(|e| e.into_inner());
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

fn vault_load_detailed(data_dir: &Path) -> Result<Option<HashMap<String, String>>, ()> {
    let Some(key) = vault_key() else {
        return Ok(None);
    };
    let raw = match fs::read(vault_path(data_dir)) {
        Ok(r) => r,
        Err(e) if e.kind() == ErrorKind::NotFound => return Ok(None),
        Err(_) => return Err(()),
    };
    if raw.len() < VAULT_MAGIC.len() + 1 + 24 + 16 || &raw[..4] != VAULT_MAGIC {
        return Err(());
    }
    let nonce = XNonce::from_slice(&raw[5..29]);
    let cipher = XChaCha20Poly1305::new(Key::from_slice(&key));
    let plain = cipher.decrypt(nonce, &raw[29..]).map_err(|_| ())?;
    let map = serde_json::from_slice(&plain).map_err(|_| ())?;
    Ok(Some(map))
}

fn vault_load(data_dir: &Path) -> Option<HashMap<String, String>> {
    vault_load_detailed(data_dir).ok().flatten()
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

fn vault_get_detailed(data_dir: &Path, id: &str) -> StoreRead {
    match vault_load_detailed(data_dir) {
        Ok(Some(map)) => match map.get(id) {
            Some(v) if !v.is_empty() => StoreRead::Found(v.clone()),
            _ => StoreRead::NotFound,
        },
        Ok(None) => StoreRead::NotFound,
        Err(()) => StoreRead::Error,
    }
}

#[cfg(test)]
fn vault_get(data_dir: &Path, id: &str) -> Option<String> {
    vault_load(data_dir)?.get(id).cloned().filter(|v| !v.is_empty())
}

fn vault_put(data_dir: &Path, id: &str, value: &str) -> Result<(), String> {
    let mut map = vault_load(data_dir).unwrap_or_default();
    map.insert(id.to_string(), value.to_string());
    vault_store(data_dir, &map)
}

fn vault_delete_detailed(data_dir: &Path, id: &str) -> bool {
    if vault_key().is_none() {
        return true;
    }
    match vault_load_detailed(data_dir) {
        Ok(None) => true,
        Ok(Some(mut map)) => {
            if map.remove(id).is_some() {
                vault_store(data_dir, &map).is_ok()
            } else {
                true
            }
        }
        Err(()) => false,
    }
}

#[cfg(test)]
fn vault_delete(data_dir: &Path, id: &str) {
    let _ = vault_delete_detailed(data_dir, id);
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

#[cfg(test)]
pub(crate) mod test_support {
    use super::*;
    use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
    use std::time::Duration;

    pub(crate) struct FakeKeyring {
        available: AtomicBool,
        service: String,
        entries: Mutex<HashMap<String, String>>,
        reads: AtomicUsize,
        writes: AtomicUsize,
        deletes: AtomicUsize,
        fail_reads: AtomicUsize,
        fail_writes: AtomicUsize,
        fail_deletes: AtomicUsize,
        read_delay: Mutex<Option<Duration>>,
        on_read: Mutex<Option<Arc<dyn Fn() + Send + Sync>>>,
    }

    impl FakeKeyring {
        pub(crate) fn new() -> Self {
            Self {
                available: AtomicBool::new(true),
                service: format!("com.louis.yt-cloud-saver-fake-{}", uuid::Uuid::new_v4()),
                entries: Mutex::new(HashMap::new()),
                reads: AtomicUsize::new(0),
                writes: AtomicUsize::new(0),
                deletes: AtomicUsize::new(0),
                fail_reads: AtomicUsize::new(0),
                fail_writes: AtomicUsize::new(0),
                fail_deletes: AtomicUsize::new(0),
                read_delay: Mutex::new(None),
                on_read: Mutex::new(None),
            }
        }

        pub(crate) fn seed(&self, id: &str, value: &str) {
            self.entries
                .lock()
                .unwrap()
                .insert(id.to_string(), value.to_string());
        }

        pub(crate) fn set_read_delay(&self, d: Duration) {
            *self.read_delay.lock().unwrap() = Some(d);
        }

        pub(crate) fn set_on_read(&self, hook: Arc<dyn Fn() + Send + Sync>) {
            *self.on_read.lock().unwrap() = Some(hook);
        }

        pub(crate) fn set_available(&self, available: bool) {
            self.available.store(available, Ordering::SeqCst);
        }

        pub(crate) fn inject_read_errors(&self, count: usize) {
            self.fail_reads.store(count, Ordering::SeqCst);
        }

        #[allow(dead_code)]
        pub(crate) fn inject_write_errors(&self, count: usize) {
            self.fail_writes.store(count, Ordering::SeqCst);
        }

        pub(crate) fn inject_delete_errors(&self, count: usize) {
            self.fail_deletes.store(count, Ordering::SeqCst);
        }

        pub(crate) fn read_count(&self) -> usize {
            self.reads.load(Ordering::SeqCst)
        }

        pub(crate) fn write_count(&self) -> usize {
            self.writes.load(Ordering::SeqCst)
        }

        pub(crate) fn delete_count(&self) -> usize {
            self.deletes.load(Ordering::SeqCst)
        }

        pub(crate) fn contains(&self, id: &str) -> bool {
            self.entries.lock().unwrap().contains_key(id)
        }

        pub(crate) fn raw_value(&self, id: &str) -> Option<String> {
            self.entries.lock().unwrap().get(id).cloned()
        }
    }

    fn take_injected_error(counter: &AtomicUsize) -> bool {
        let mut cur = counter.load(Ordering::SeqCst);
        while cur > 0 {
            match counter.compare_exchange(cur, cur - 1, Ordering::SeqCst, Ordering::SeqCst) {
                Ok(_) => return true,
                Err(next) => cur = next,
            }
        }
        false
    }

    impl KeyringBackend for FakeKeyring {
        fn is_available(&self) -> bool {
            self.available.load(Ordering::SeqCst)
        }

        fn service_name(&self) -> String {
            self.service.clone()
        }

        fn get_password(&self, id: &str) -> StoreRead {
            self.reads.fetch_add(1, Ordering::SeqCst);
            let hook = self.on_read.lock().unwrap().clone();
            if let Some(h) = hook {
                h();
            }
            let delay = *self.read_delay.lock().unwrap();
            if let Some(d) = delay {
                std::thread::sleep(d);
            }
            if take_injected_error(&self.fail_reads) {
                return StoreRead::Error;
            }
            match self.entries.lock().unwrap().get(id) {
                Some(v) if !v.is_empty() => StoreRead::Found(v.clone()),
                _ => StoreRead::NotFound,
            }
        }

        fn set_password(&self, id: &str, value: &str) -> StoreWrite {
            self.writes.fetch_add(1, Ordering::SeqCst);
            if take_injected_error(&self.fail_writes) {
                return StoreWrite::Error;
            }
            self.entries
                .lock()
                .unwrap()
                .insert(id.to_string(), value.to_string());
            StoreWrite::Ok
        }

        fn delete_credential(&self, id: &str) -> StoreDelete {
            self.deletes.fetch_add(1, Ordering::SeqCst);
            if take_injected_error(&self.fail_deletes) {
                return StoreDelete::Error;
            }
            self.entries.lock().unwrap().remove(id);
            StoreDelete::Deleted
        }
    }

    pub(crate) struct FakeBackendGuard {
        prev: Option<(Arc<SecretCache>, Arc<dyn KeyringBackend>)>,
    }

    impl Drop for FakeBackendGuard {
        fn drop(&mut self) {
            let prev = self.prev.take();
            TEST_OVERRIDE.with(|cell| {
                *cell.borrow_mut() = prev;
            });
        }
    }

    pub(crate) fn install_fake_backend(fake: Arc<FakeKeyring>) -> FakeBackendGuard {
        install_fake_backend_with_cache(Arc::new(SecretCache::new()), fake)
    }

    pub(crate) fn install_fake_backend_with_cache(
        cache: Arc<SecretCache>,
        fake: Arc<FakeKeyring>,
    ) -> FakeBackendGuard {
        let backend: Arc<dyn KeyringBackend> = fake;
        let prev = TEST_OVERRIDE.with(|cell| cell.borrow_mut().replace((cache, backend)));
        FakeBackendGuard { prev }
    }
}

#[cfg(test)]
mod cache_tests {
    use super::*;

    #[test]
    fn isolated_session_does_not_touch_backends() {
        let fake = Arc::new(test_support::FakeKeyring::new());
        fake.seed("ai/isolated", "existing");
        let _guard = test_support::install_fake_backend(fake.clone());
        let dir = Path::new("/nonexistent-qa-secrets-test");
        assert!(get_for_mode(dir, "ai/isolated", true).is_none());
        assert!(set_for_mode(dir, "ai/isolated", " ", true).is_err());
        set_for_mode(dir, "ai/isolated", " test ", true).unwrap();
        assert_eq!(get_for_mode(dir, "ai/isolated", true).as_deref(), Some("test"));
        delete_for_mode(dir, "ai/isolated", true).unwrap();
        assert!(get_for_mode(dir, "ai/isolated", true).is_none());
        assert_eq!((fake.read_count(), fake.write_count(), fake.delete_count()), (0, 0, 0));
        assert_eq!(fake.raw_value("ai/isolated").as_deref(), Some("existing"));
    }
    use std::sync::Barrier;
    use std::time::Duration;
    use test_support::{install_fake_backend, install_fake_backend_with_cache, FakeKeyring};

    fn fake_dir() -> PathBuf {
        let d = std::env::temp_dir().join(format!("ytcs-cache-test-{}", uuid::Uuid::new_v4()));
        fs::create_dir_all(&d).unwrap();
        d
    }

    #[test]
    fn cache_hits_reduce_reads_for_present_and_missing_keys() {
        let fake = Arc::new(FakeKeyring::new());
        fake.seed("ai/gemini", "fake-gemini-key");
        let _guard = install_fake_backend(fake.clone());
        let d = fake_dir();

        for _ in 0..10 {
            assert_eq!(get(&d, "ai/gemini").as_deref(), Some("fake-gemini-key"));
        }
        assert_eq!(fake.read_count(), 1);

        for _ in 0..10 {
            assert_eq!(get(&d, "ai/missing"), None);
        }
        assert_eq!(fake.read_count(), 2);

        let _ = fs::remove_dir_all(&d);
    }

    #[test]
    fn set_and_delete_keep_cache_consistent_without_stale_reads() {
        let fake = Arc::new(FakeKeyring::new());
        let _guard = install_fake_backend(fake.clone());
        let d = fake_dir();

        assert_eq!(get(&d, "ai/openai"), None);
        assert_eq!(fake.read_count(), 1);

        set(&d, "ai/openai", "fake-1").unwrap();
        assert_eq!(get(&d, "ai/openai").as_deref(), Some("fake-1"));
        assert_eq!(fake.read_count(), 1);

        set(&d, "ai/openai", "fake-2").unwrap();
        assert_eq!(get(&d, "ai/openai").as_deref(), Some("fake-2"));
        assert_eq!(fake.read_count(), 1);

        assert!(set(&d, "ai/openai", "   ").is_err());
        assert_eq!(get(&d, "ai/openai").as_deref(), Some("fake-2"));

        delete(&d, "ai/openai").unwrap();
        assert_eq!(get(&d, "ai/openai"), None);
        assert_eq!(fake.read_count(), 1);
        assert_eq!(fake.write_count(), 2);
        assert_eq!(fake.delete_count(), 1);

        let _ = fs::remove_dir_all(&d);
    }

    #[test]
    fn backend_error_is_not_cached_and_retries_next_call() {
        let fake = Arc::new(FakeKeyring::new());
        fake.seed("ai/gemini", "fake-recovered");
        fake.inject_read_errors(2);
        let _guard = install_fake_backend(fake.clone());
        let d = fake_dir();

        assert_eq!(get(&d, "ai/gemini"), None);
        assert_eq!(fake.read_count(), 1);

        assert_eq!(get(&d, "ai/gemini"), None);
        assert_eq!(fake.read_count(), 2);

        assert_eq!(get(&d, "ai/gemini").as_deref(), Some("fake-recovered"));
        assert_eq!(fake.read_count(), 3);

        // Now cached cleanly.
        assert_eq!(get(&d, "ai/gemini").as_deref(), Some("fake-recovered"));
        assert_eq!(fake.read_count(), 3);

        let _ = fs::remove_dir_all(&d);
    }

    #[test]
    fn delete_backend_error_invalidates_without_negative_caching() {
        let fake = Arc::new(FakeKeyring::new());
        fake.seed("ai/gemini", "fake-1");
        fake.inject_delete_errors(1);
        let _guard = install_fake_backend(fake.clone());
        let d = fake_dir();

        assert_eq!(get(&d, "ai/gemini").as_deref(), Some("fake-1"));
        assert_eq!(fake.read_count(), 1);

        delete(&d, "ai/gemini").unwrap();
        // Backend delete failed so key still exists in backend; cache must invalidate, not cache None.
        assert_eq!(get(&d, "ai/gemini").as_deref(), Some("fake-1"));
        assert_eq!(fake.read_count(), 2);

        let _ = fs::remove_dir_all(&d);
    }

    #[test]
    fn env_override_always_wins_over_cached_value() {
        let fake = Arc::new(FakeKeyring::new());
        fake.seed("ai/envcachetest", "fake-backend");
        let _guard = install_fake_backend(fake.clone());
        let d = fake_dir();

        assert_eq!(get(&d, "ai/envcachetest").as_deref(), Some("fake-backend"));
        assert_eq!(fake.read_count(), 1);

        std::env::set_var("YTCS_API_KEY_ENVCACHETEST", "fake-from-env");
        assert_eq!(get(&d, "ai/envcachetest").as_deref(), Some("fake-from-env"));
        std::env::remove_var("YTCS_API_KEY_ENVCACHETEST");

        assert_eq!(get(&d, "ai/envcachetest").as_deref(), Some("fake-backend"));
        assert_eq!(fake.read_count(), 1);

        let _ = fs::remove_dir_all(&d);
    }

    #[test]
    fn concurrent_cold_reads_coalesce_to_single_backend_read() {
        let cache = Arc::new(SecretCache::new());
        let fake = Arc::new(FakeKeyring::new());
        fake.seed("ai/gemini", "fake-concurrent");
        fake.set_read_delay(Duration::from_millis(30));
        let d = fake_dir();

        let barrier = Arc::new(Barrier::new(8));
        let mut handles = Vec::new();
        for _ in 0..8 {
            let c = cache.clone();
            let f = fake.clone();
            let b = barrier.clone();
            let dir = d.clone();
            handles.push(std::thread::spawn(move || {
                let _g = install_fake_backend_with_cache(c, f);
                b.wait();
                get(&dir, "ai/gemini")
            }));
        }

        for h in handles {
            assert_eq!(h.join().unwrap().as_deref(), Some("fake-concurrent"));
        }
        assert_eq!(fake.read_count(), 1);

        let _ = fs::remove_dir_all(&d);
    }

    #[test]
    fn concurrent_read_and_mutation_never_leaves_stale_cache() {
        // Case 1: cold read races with set("fake-new")
        {
            let cache = Arc::new(SecretCache::new());
            let fake = Arc::new(FakeKeyring::new());
            fake.seed("ai/gemini", "fake-old");
            fake.set_read_delay(Duration::from_millis(30));
            let (tx, rx) = std::sync::mpsc::channel();
            fake.set_on_read(Arc::new(move || {
                let _ = tx.send(());
            }));
            let d = fake_dir();

            let c_reader = cache.clone();
            let f_reader = fake.clone();
            let d_reader = d.clone();
            let reader = std::thread::spawn(move || {
                let _g = install_fake_backend_with_cache(c_reader, f_reader);
                get(&d_reader, "ai/gemini")
            });

            rx.recv().unwrap();
            let c_writer = cache.clone();
            let f_writer = fake.clone();
            let d_writer = d.clone();
            let writer = std::thread::spawn(move || {
                let _g = install_fake_backend_with_cache(c_writer, f_writer);
                set(&d_writer, "ai/gemini", "fake-new").unwrap();
            });

            let _ = reader.join().unwrap();
            writer.join().unwrap();

            let _g = install_fake_backend_with_cache(cache, fake.clone());
            assert_eq!(get(&d, "ai/gemini").as_deref(), Some("fake-new"));
            assert_eq!(fake.raw_value("ai/gemini").as_deref(), Some("fake-new"));
            let _ = fs::remove_dir_all(&d);
        }

        // Case 2: cold read races with delete()
        {
            let cache = Arc::new(SecretCache::new());
            let fake = Arc::new(FakeKeyring::new());
            fake.seed("ai/gemini", "fake-old");
            fake.set_read_delay(Duration::from_millis(30));
            let (tx, rx) = std::sync::mpsc::channel();
            fake.set_on_read(Arc::new(move || {
                let _ = tx.send(());
            }));
            let d = fake_dir();

            let c_reader = cache.clone();
            let f_reader = fake.clone();
            let d_reader = d.clone();
            let reader = std::thread::spawn(move || {
                let _g = install_fake_backend_with_cache(c_reader, f_reader);
                get(&d_reader, "ai/gemini")
            });

            rx.recv().unwrap();
            let c_writer = cache.clone();
            let f_writer = fake.clone();
            let d_writer = d.clone();
            let writer = std::thread::spawn(move || {
                let _g = install_fake_backend_with_cache(c_writer, f_writer);
                delete(&d_writer, "ai/gemini").unwrap();
            });

            let _ = reader.join().unwrap();
            writer.join().unwrap();

            let _g = install_fake_backend_with_cache(cache, fake.clone());
            assert_eq!(get(&d, "ai/gemini"), None);
            assert!(!fake.contains("ai/gemini"));
            let _ = fs::remove_dir_all(&d);
        }
    }
}

#[cfg(test)]
mod keychain_only_tests {
    use super::*;

    const APP: &str = "telegram/app";
    const SESSION: &str = "telegram/session";

    #[test]
    fn round_trips_through_the_keychain_only() {
        let fake = Arc::new(test_support::FakeKeyring::new());
        let _guard = test_support::install_fake_backend(fake.clone());

        assert_eq!(keychain_only::get(SESSION), Ok(None));
        keychain_only::set(SESSION, "session-bytes").unwrap();
        assert_eq!(keychain_only::get(SESSION), Ok(Some("session-bytes".into())));
        keychain_only::delete(SESSION).unwrap();
        assert_eq!(keychain_only::get(SESSION), Ok(None));
    }

    #[test]
    fn a_broken_keychain_never_falls_back_to_a_file_vault() {
        let dir = std::env::temp_dir().join(format!("ytcs-keychain-only-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&dir).unwrap();
        let fake = Arc::new(test_support::FakeKeyring::new());
        fake.set_available(false);
        let _guard = test_support::install_fake_backend(fake.clone());

        assert_eq!(keychain_only::set(APP, "api-hash"), Err(keychain_only::UNAVAILABLE));
        assert_eq!(keychain_only::get(APP), Err(keychain_only::UNAVAILABLE));
        assert_eq!(keychain_only::delete(APP), Err(keychain_only::UNAVAILABLE));
        assert!(!vault_path(&dir).exists(), "no vault file may be created");
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn read_and_write_failures_are_reported_not_swallowed() {
        let fake = Arc::new(test_support::FakeKeyring::new());
        let _guard = test_support::install_fake_backend(fake.clone());

        fake.inject_read_errors(1);
        assert_eq!(keychain_only::get(APP), Err(keychain_only::READ_FAILED));
        fake.inject_write_errors(1);
        assert_eq!(keychain_only::set(APP, "x"), Err(keychain_only::WRITE_FAILED));
    }

    #[test]
    fn a_failed_logout_delete_is_reported() {
        let fake = Arc::new(test_support::FakeKeyring::new());
        fake.seed(SESSION, "session-bytes");
        let _guard = test_support::install_fake_backend(fake.clone());

        fake.inject_delete_errors(1);
        assert_eq!(keychain_only::delete(SESSION), Err(keychain_only::DELETE_FAILED));
        // Second attempt succeeds, so the UI can offer a retry.
        assert_eq!(keychain_only::delete(SESSION), Ok(()));
        assert_eq!(keychain_only::get(SESSION), Ok(None));
    }

    #[test]
    fn env_vars_cannot_substitute_for_the_keychain() {
        let fake = Arc::new(test_support::FakeKeyring::new());
        let _guard = test_support::install_fake_backend(fake.clone());
        let var = env_var_for(APP);
        // SAFETY: single-threaded test, variable removed right after the check.
        unsafe { std::env::set_var(&var, "from-env") };
        let got = keychain_only::get(APP);
        unsafe { std::env::remove_var(&var) };
        assert_eq!(got, Ok(None), "the strict path must ignore the environment");
    }

    #[test]
    fn error_codes_leak_nothing() {
        for code in [
            keychain_only::UNAVAILABLE,
            keychain_only::READ_FAILED,
            keychain_only::WRITE_FAILED,
            keychain_only::DELETE_FAILED,
        ] {
            assert!(code.starts_with("keychain_"));
            assert!(code.is_ascii() && !code.contains(' '));
        }
    }
}
