//! Rolling `.bak` snapshots for cached subtitle files (YTCL-79).
//!
//! Layout inside `<data_dir>/subtitles`:
//!   `<file>.json.bak`                    legacy single backup (treated as the oldest)
//!   `<file>.json.bak.<YYYYMMDD-HHMMSS>`  rolling snapshot; same-second collisions get `-2`, `-3`, ...
//!
//! Only names matching exactly those patterns are ever read, listed or deleted, and only
//! regular files (symlinks are ignored/refused). The main `.json` is overwritten only by
//! `restore_subtitle_backup` and removed only by `translate::delete_cached_subtitle` /
//! the re-OCR / re-whisper preparers.
//!
//! Locking: public entry points take `QUEUE_DECISIONS_LOCK` (the same lock every other
//! subtitle writer uses). `create_backup_snapshot` and `delete_all_backups` are for callers
//! that ALREADY hold it (the lock is not re-entrant).

use crate::translate::{atomic_cache_write, cache_token, SubtitleBundle, QUEUE_DECISIONS_LOCK};
use chrono::{Local, NaiveDateTime, TimeZone};
use serde::Serialize;
use std::collections::{BTreeMap, HashMap};
use std::fs;
use std::io::Write;
use std::path::{Path, PathBuf};
use std::time::SystemTime;

const TS_FMT: &str = "%Y%m%d-%H%M%S";
const MAX_SEQ: u32 = 9999;

/// (timestamp `YYYYMMDD-HHMMSS`, same-second sequence). Legacy `.bak` = ("", 0) → oldest.
type Key = (String, u32);

#[derive(Debug, Clone)]
pub(crate) struct BackupFile {
    name: String,
    key: Key,
    path: PathBuf,
    size: u64,
    mtime: Option<SystemTime>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct BackupOutcome {
    pub file_name: String,
    pub path: String,
    pub deduped: bool,
    pub count: usize,
    pub total_bytes: u64,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SubtitleBackupEntry {
    pub file_name: String,
    pub created_at: String,
    pub size_bytes: u64,
    pub cue_count: usize,
    /// Subtitle source recorded inside the snapshot (`whisper`, `hardsub-ocr`, ...).
    pub source: String,
    pub sha256: String,
    pub sha256_prefix: String,
    pub is_duplicate: bool,
    pub duplicate_of: Option<String>,
    pub is_legacy: bool,
    pub matches_current: bool,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RestoreBackupResult {
    pub token: String,
    pub cue_count: usize,
    /// Snapshot of the file as it was right before the restore (None if the file did not exist).
    pub safety_backup: Option<BackupOutcome>,
}

#[derive(Debug, Clone, Default, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct BackupCleanupResult {
    pub deleted: usize,
    pub freed_bytes: u64,
}

#[derive(Debug, Clone, Default, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct BackupStorageStats {
    pub subtitle_count: usize,
    pub subtitle_bytes: u64,
    pub backup_count: usize,
    pub backup_bytes: u64,
    pub duplicate_count: usize,
    pub duplicate_bytes: u64,
}

// ---------- name handling ----------

pub fn validate_sub_name(name: &str) -> Result<(), String> {
    if name.is_empty()
        || name.contains('/')
        || name.contains('\\')
        || name.contains("..")
        || name.contains('\0')
        || !name.ends_with(".json")
        || name.ends_with("_raw.json")
    {
        return Err("Invalid file name".to_string());
    }
    Ok(())
}

fn valid_prefix(prefix: &str) -> bool {
    prefix.len() > ".json".len() && prefix.ends_with(".json") && !prefix.ends_with("_raw.json")
}

fn all_digits(s: &str, len: usize) -> bool {
    s.len() == len && s.bytes().all(|b| b.is_ascii_digit())
}

/// `x.json.bak` or `x.json.bak.<ts>[-seq]` → (`x.json`, key). Anything else → None.
fn parse_backup_name(name: &str) -> Option<(&str, Key)> {
    if name.contains('/') || name.contains('\\') || name.contains('\0') {
        return None;
    }
    if let Some(prefix) = name.strip_suffix(".bak") {
        return valid_prefix(prefix).then(|| (prefix, (String::new(), 0)));
    }
    let idx = name.rfind(".bak.")?;
    let prefix = &name[..idx];
    if !valid_prefix(prefix) {
        return None;
    }
    let mut parts = name[idx + 5..].splitn(3, '-');
    let (date, time, seq) = (parts.next()?, parts.next()?, parts.next());
    if !all_digits(date, 8) || !all_digits(time, 6) {
        return None;
    }
    let ts = format!("{date}-{time}");
    NaiveDateTime::parse_from_str(&ts, TS_FMT).ok()?;
    let seq = match seq {
        None => 1,
        Some(s) if !s.is_empty() && s.len() <= 4 && s.bytes().all(|b| b.is_ascii_digit()) => {
            let n: u32 = s.parse().ok()?;
            if n < 2 {
                return None;
            }
            n
        }
        Some(_) => return None,
    };
    Some((prefix, (ts, seq)))
}

fn backup_name_for(file_name: &str, key: &Key) -> String {
    if key.1 <= 1 {
        format!("{file_name}.bak.{}", key.0)
    } else {
        format!("{file_name}.bak.{}-{}", key.0, key.1)
    }
}

fn subs_dir(data_dir: &Path) -> PathBuf {
    data_dir.join("subtitles")
}

/// All app backups in `subs`, grouped by owning subtitle file, oldest → newest.
/// Non-regular entries (symlinks, dirs) are skipped.
fn scan_all(subs: &Path) -> BTreeMap<String, Vec<BackupFile>> {
    let mut out: BTreeMap<String, Vec<BackupFile>> = BTreeMap::new();
    let Ok(entries) = fs::read_dir(subs) else {
        return out;
    };
    for entry in entries.flatten() {
        let Some(name) = entry.file_name().to_str().map(str::to_string) else {
            continue;
        };
        let Some((prefix, key)) = parse_backup_name(&name) else {
            continue;
        };
        let prefix = prefix.to_string();
        let path = entry.path();
        let Ok(meta) = fs::symlink_metadata(&path) else {
            continue;
        };
        if !meta.file_type().is_file() {
            continue;
        }
        out.entry(prefix).or_default().push(BackupFile {
            name,
            key,
            path,
            size: meta.len(),
            mtime: meta.modified().ok(),
        });
    }
    for files in out.values_mut() {
        files.sort_by(|a, b| a.key.cmp(&b.key));
    }
    out
}

fn hash_file(path: &Path) -> Option<String> {
    fs::read(path).ok().map(|b| cache_token(&b))
}

/// `flags[i]` = file i has identical content to a NEWER backup (so it is the redundant one).
/// Hashes only files that share a size with another, to stay cheap in list views.
fn duplicate_flags(files: &[BackupFile]) -> Vec<bool> {
    let mut by_size: HashMap<u64, Vec<usize>> = HashMap::new();
    for (i, f) in files.iter().enumerate() {
        by_size.entry(f.size).or_default().push(i);
    }
    let mut flags = vec![false; files.len()];
    for idxs in by_size.values().filter(|v| v.len() > 1) {
        let mut seen: HashMap<String, ()> = HashMap::new();
        for &i in idxs.iter().rev() {
            let Some(h) = hash_file(&files[i].path) else {
                continue;
            };
            if seen.insert(h, ()).is_some() {
                flags[i] = true;
            }
        }
    }
    flags
}

fn created_naive(f: &BackupFile) -> Option<NaiveDateTime> {
    if f.key.0.is_empty() {
        f.mtime
            .map(|t| chrono::DateTime::<Local>::from(t).naive_local())
    } else {
        NaiveDateTime::parse_from_str(&f.key.0, TS_FMT).ok()
    }
}

fn created_at(f: &BackupFile) -> String {
    match created_naive(f) {
        Some(n) => match Local.from_local_datetime(&n).single() {
            Some(dt) => dt.to_rfc3339(),
            None => n.format("%Y-%m-%dT%H:%M:%S").to_string(),
        },
        None => String::new(),
    }
}

fn require_regular(path: &Path) -> Result<(), String> {
    match fs::symlink_metadata(path) {
        Ok(m) if m.file_type().is_file() => Ok(()),
        Ok(_) => Err("Not a regular file".to_string()),
        Err(e) => Err(e.to_string()),
    }
}

// ---------- snapshot + rotation ----------

/// Remove the oldest files beyond `max`; returns the survivors (failed deletions stay).
fn prune(files: Vec<BackupFile>, max: usize) -> Vec<BackupFile> {
    let excess = files.len().saturating_sub(max.max(1));
    let mut kept = Vec::with_capacity(files.len());
    for (i, f) in files.into_iter().enumerate() {
        if i < excess && fs::remove_file(&f.path).is_ok() {
            continue;
        }
        kept.push(f);
    }
    kept
}

fn outcome(files: &[BackupFile], deduped: bool, newest: &BackupFile) -> BackupOutcome {
    BackupOutcome {
        file_name: newest.name.clone(),
        path: newest.path.to_string_lossy().to_string(),
        deduped,
        count: files.len(),
        total_bytes: files.iter().map(|f| f.size).sum(),
    }
}

/// Snapshot `<data_dir>/subtitles/<file_name>` as `<file_name>.bak.<ts>` and rotate to `max`.
/// Skips creating a file when the newest backup already has identical SHA-256 content.
/// Any failure is returned as `Backup failed: ...` — callers MUST abort their write on Err.
/// Caller must hold `QUEUE_DECISIONS_LOCK`.
pub(crate) fn create_backup_snapshot(
    data_dir: &Path,
    file_name: &str,
    max: u8,
) -> Result<BackupOutcome, String> {
    validate_sub_name(file_name).map_err(|e| format!("Backup failed: {e}"))?;
    let subs = subs_dir(data_dir);
    let path = subs.join(file_name);
    require_regular(&path).map_err(|e| format!("Backup failed: {e}"))?;
    let bytes = fs::read(&path).map_err(|e| format!("Backup failed: {e}"))?;
    let hash = cache_token(&bytes);
    let max = max.max(1) as usize;

    let mut files = scan_all(&subs).remove(file_name).unwrap_or_default();
    if let Some(last) = files.last() {
        if last.size == bytes.len() as u64 && hash_file(&last.path).as_deref() == Some(hash.as_str()) {
            let last = last.clone();
            let kept = prune(files, max);
            return Ok(outcome(&kept, true, &last));
        }
    }

    let now = Local::now().format(TS_FMT).to_string();
    let key: Key = match files.last() {
        // clock went backwards / same second: stay strictly after the newest snapshot
        Some(l) if l.key.0.as_str() >= now.as_str() => (l.key.0.clone(), l.key.1 + 1),
        _ => (now, 1),
    };
    if key.1 > MAX_SEQ {
        return Err("Backup failed: too many snapshots in one second".to_string());
    }
    let name = backup_name_for(file_name, &key);
    let dest = subs.join(&name);
    let write = fs::OpenOptions::new()
        .write(true)
        .create_new(true)
        .open(&dest)
        .and_then(|mut f| f.write_all(&bytes).and_then(|_| f.sync_all()));
    if let Err(e) = write {
        // create_new failing with AlreadyExists means we did not create it: leave it alone.
        if e.kind() != std::io::ErrorKind::AlreadyExists {
            let _ = fs::remove_file(&dest);
        }
        return Err(format!("Backup failed: {e}"));
    }
    let created = BackupFile {
        name,
        key,
        path: dest,
        size: bytes.len() as u64,
        mtime: None,
    };
    files.push(created.clone());
    let kept = prune(files, max);
    Ok(outcome(&kept, false, &created))
}

// ---------- listing ----------

pub fn list_subtitle_backups(data_dir: &Path, file_name: &str) -> Result<Vec<SubtitleBackupEntry>, String> {
    validate_sub_name(file_name)?;
    let _guard = QUEUE_DECISIONS_LOCK.lock().map_err(|e| e.to_string())?;
    let subs = subs_dir(data_dir);
    let files = scan_all(&subs).remove(file_name).unwrap_or_default();
    let current_hash = {
        let p = subs.join(file_name);
        if require_regular(&p).is_ok() { hash_file(&p) } else { None }
    };
    let mut newest_by_hash: HashMap<String, String> = HashMap::new();
    let mut out = Vec::with_capacity(files.len());
    for f in files.iter().rev() {
        let bytes = fs::read(&f.path).ok();
        let hash = bytes.as_deref().map(cache_token).unwrap_or_default();
        let doc: Option<serde_json::Value> = bytes.as_deref().and_then(|b| serde_json::from_slice(b).ok());
        let cue_count = doc
            .as_ref()
            .and_then(|d| d.get("cues"))
            .and_then(|c| c.as_array())
            .map_or(0, Vec::len);
        let source = doc
            .as_ref()
            .and_then(|d| d.get("source"))
            .and_then(|s| s.as_str())
            .unwrap_or("unknown")
            .to_string();
        let duplicate_of = if hash.is_empty() {
            None
        } else {
            match newest_by_hash.get(&hash) {
                Some(n) => Some(n.clone()),
                None => {
                    newest_by_hash.insert(hash.clone(), f.name.clone());
                    None
                }
            }
        };
        out.push(SubtitleBackupEntry {
            file_name: f.name.clone(),
            created_at: created_at(f),
            size_bytes: f.size,
            cue_count,
            source,
            sha256_prefix: hash.chars().take(12).collect(),
            matches_current: !hash.is_empty() && current_hash.as_deref() == Some(hash.as_str()),
            sha256: hash,
            is_duplicate: duplicate_of.is_some(),
            duplicate_of,
            is_legacy: f.key.0.is_empty(),
        });
    }
    Ok(out) // newest first
}

/// (count, bytes, duplicates) for one subtitle, from an existing `scan_all` result.
pub(crate) fn summarize(map: &BTreeMap<String, Vec<BackupFile>>, file_name: &str) -> (usize, u64, usize) {
    match map.get(file_name) {
        Some(files) => (
            files.len(),
            files.iter().map(|f| f.size).sum(),
            duplicate_flags(files).into_iter().filter(|d| *d).count(),
        ),
        None => (0, 0, 0),
    }
}

pub(crate) fn scan_backups(data_dir: &Path) -> BTreeMap<String, Vec<BackupFile>> {
    scan_all(&subs_dir(data_dir))
}

// ---------- restore / delete / cleanup ----------

fn checked_backup(
    data_dir: &Path,
    file_name: &str,
    backup_name: &str,
) -> Result<BackupFile, String> {
    validate_sub_name(file_name)?;
    if backup_name.contains("..") || parse_backup_name(backup_name).map(|(p, _)| p) != Some(file_name) {
        return Err("Invalid backup name".to_string());
    }
    scan_all(&subs_dir(data_dir))
        .remove(file_name)
        .and_then(|files| files.into_iter().find(|f| f.name == backup_name))
        .ok_or_else(|| "Backup not found".to_string())
}

/// Restore a snapshot over the main file. The selected snapshot is read into memory first
/// (rotation of the safety snapshot may delete it when max=1), the current file is
/// snapshotted, then the main file is replaced atomically.
pub fn restore_subtitle_backup(
    data_dir: &Path,
    file_name: &str,
    backup_name: &str,
    max: u8,
) -> Result<RestoreBackupResult, String> {
    let _guard = QUEUE_DECISIONS_LOCK.lock().map_err(|e| e.to_string())?;
    let chosen = checked_backup(data_dir, file_name, backup_name)?;
    let bytes = fs::read(&chosen.path).map_err(|e| e.to_string())?;
    let bundle: SubtitleBundle =
        serde_json::from_slice(&bytes).map_err(|e| format!("Backup is not a valid subtitle: {e}"))?;
    let path = subs_dir(data_dir).join(file_name);
    let safety_backup = match fs::symlink_metadata(&path) {
        Ok(_) => Some(create_backup_snapshot(data_dir, file_name, max)?),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => None,
        Err(e) => return Err(e.to_string()),
    };
    atomic_cache_write(&path, &bytes)?;
    Ok(RestoreBackupResult {
        token: cache_token(&bytes),
        cue_count: bundle.cues.len(),
        safety_backup,
    })
}

fn delete_files(files: &[BackupFile]) -> Result<BackupCleanupResult, String> {
    let mut res = BackupCleanupResult::default();
    let mut first_err: Option<String> = None;
    for f in files {
        match fs::remove_file(&f.path) {
            Ok(()) => {
                res.deleted += 1;
                res.freed_bytes += f.size;
            }
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => {}
            Err(e) => {
                first_err.get_or_insert(format!("{}: {e}", f.name));
            }
        }
    }
    match first_err {
        Some(e) => Err(e),
        None => Ok(res),
    }
}

pub fn delete_subtitle_backup(
    data_dir: &Path,
    file_name: &str,
    backup_name: &str,
) -> Result<BackupCleanupResult, String> {
    let _guard = QUEUE_DECISIONS_LOCK.lock().map_err(|e| e.to_string())?;
    let chosen = checked_backup(data_dir, file_name, backup_name)?;
    delete_files(&[chosen])
}

/// Delete every backup of one subtitle (the main file is untouched).
pub fn clear_subtitle_backups(data_dir: &Path, file_name: &str) -> Result<BackupCleanupResult, String> {
    validate_sub_name(file_name)?;
    let _guard = QUEUE_DECISIONS_LOCK.lock().map_err(|e| e.to_string())?;
    delete_all_backups(data_dir, file_name)
}

/// Delete duplicate backups (same SHA-256 as a newer backup), keeping the newest per hash.
/// When `file_name` is `None`, deduplicates across every subtitle group (including orphans).
pub fn dedup_subtitle_backups(data_dir: &Path, file_name: Option<&str>) -> Result<BackupCleanupResult, String> {
    if let Some(name) = file_name {
        validate_sub_name(name)?;
    }
    let _guard = QUEUE_DECISIONS_LOCK.lock().map_err(|e| e.to_string())?;
    let map = scan_all(&subs_dir(data_dir));
    let mut dups = Vec::new();
    match file_name {
        Some(name) => {
            if let Some(files) = map.get(name) {
                for (f, is_dup) in files.iter().zip(duplicate_flags(files)) {
                    if is_dup {
                        dups.push(f.clone());
                    }
                }
            }
        }
        None => {
            for files in map.values() {
                for (f, is_dup) in files.iter().zip(duplicate_flags(files)) {
                    if is_dup {
                        dups.push(f.clone());
                    }
                }
            }
        }
    }
    delete_files(&dups)
}

/// Delete every `.bak*` file in the subtitles directory (including orphans). Never touches `.json`.
pub fn clear_all_backups(data_dir: &Path) -> Result<BackupCleanupResult, String> {
    let _guard = QUEUE_DECISIONS_LOCK.lock().map_err(|e| e.to_string())?;
    let all: Vec<BackupFile> = scan_all(&subs_dir(data_dir)).into_values().flatten().collect();
    delete_files(&all)
}

/// Caller must hold `QUEUE_DECISIONS_LOCK`.
pub(crate) fn delete_all_backups(data_dir: &Path, file_name: &str) -> Result<BackupCleanupResult, String> {
    validate_sub_name(file_name)?;
    let files = scan_all(&subs_dir(data_dir)).remove(file_name).unwrap_or_default();
    delete_files(&files)
}

/// Newest backup of `file_name` (caller holds the lock). Used to recover after a failed re-OCR/re-whisper.
pub(crate) fn restore_latest_if_missing(data_dir: &Path, file_name: &str) {
    if validate_sub_name(file_name).is_err() {
        return;
    }
    let path = subs_dir(data_dir).join(file_name);
    if fs::symlink_metadata(&path).is_ok() {
        return;
    }
    let Some(last) = scan_all(&subs_dir(data_dir)).remove(file_name).and_then(|f| f.into_iter().last()) else {
        return;
    };
    if let Ok(bytes) = fs::read(&last.path) {
        let _ = atomic_cache_write(&path, &bytes);
    }
}

pub fn get_backup_storage_stats(data_dir: &Path) -> Result<BackupStorageStats, String> {
    let _guard = QUEUE_DECISIONS_LOCK.lock().map_err(|e| e.to_string())?;
    let subs = subs_dir(data_dir);
    let mut stats = BackupStorageStats::default();
    if let Ok(entries) = fs::read_dir(&subs) {
        for entry in entries.flatten() {
            let Some(name) = entry.file_name().to_str().map(str::to_string) else {
                continue;
            };
            if !valid_prefix(&name) {
                continue;
            }
            if let Ok(m) = fs::symlink_metadata(entry.path()) {
                if m.file_type().is_file() {
                    stats.subtitle_count += 1;
                    stats.subtitle_bytes += m.len();
                }
            }
        }
    }
    for files in scan_all(&subs).values() {
        stats.backup_count += files.len();
        stats.backup_bytes += files.iter().map(|f| f.size).sum::<u64>();
        for (f, dup) in files.iter().zip(duplicate_flags(files)) {
            if dup {
                stats.duplicate_count += 1;
                stats.duplicate_bytes += f.size;
            }
        }
    }
    Ok(stats)
}

pub fn cleanup_old_backups(data_dir: &Path, older_than_days: u32) -> Result<BackupCleanupResult, String> {
    cleanup_old_backups_at(data_dir, older_than_days, Local::now().naive_local())
}

/// Delete app backups (including orphans) older than `older_than_days`. Never touches `.json`.
pub(crate) fn cleanup_old_backups_at(
    data_dir: &Path,
    older_than_days: u32,
    now: NaiveDateTime,
) -> Result<BackupCleanupResult, String> {
    if older_than_days == 0 {
        return Err("older_than_days must be at least 1".to_string());
    }
    let _guard = QUEUE_DECISIONS_LOCK.lock().map_err(|e| e.to_string())?;
    let cutoff = now - chrono::Duration::days(i64::from(older_than_days));
    let old: Vec<BackupFile> = scan_all(&subs_dir(data_dir))
        .into_values()
        .flatten()
        .filter(|f| created_naive(f).is_some_and(|c| c < cutoff))
        .collect();
    delete_files(&old)
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    struct Sandbox(PathBuf);
    impl Sandbox {
        fn new() -> Self {
            let root = std::env::temp_dir().join(format!("ytcs-bak-test-{}", uuid::Uuid::new_v4()));
            fs::create_dir_all(root.join("subtitles")).unwrap();
            Sandbox(root)
        }
        fn subs(&self) -> PathBuf {
            self.0.join("subtitles")
        }
        fn write(&self, name: &str, cue: &str) -> String {
            let body = json!({"videoId":"vid","targetLang":"vi","source":"hardsub-ocr","cues":[
                {"startMs":0,"endMs":1000,"original":cue,"translated":""}]})
            .to_string();
            fs::write(self.subs().join(name), &body).unwrap();
            body
        }
        fn names(&self) -> Vec<String> {
            let mut v: Vec<String> = fs::read_dir(self.subs())
                .unwrap()
                .flatten()
                .map(|e| e.file_name().to_string_lossy().to_string())
                .collect();
            v.sort();
            v
        }
        fn baks(&self) -> Vec<String> {
            self.names().into_iter().filter(|n| n.contains(".bak")).collect()
        }
    }
    impl Drop for Sandbox {
        fn drop(&mut self) {
            let _ = fs::remove_dir_all(&self.0);
        }
    }

    fn snap(sb: &Sandbox, max: u8) -> Result<BackupOutcome, String> {
        let _g = QUEUE_DECISIONS_LOCK.lock().unwrap();
        create_backup_snapshot(&sb.0, "a.json", max)
    }

    #[test]
    fn parses_only_exact_backup_names() {
        assert!(parse_backup_name("a.json.bak").is_some());
        assert!(parse_backup_name("a.json.bak.20261206-035200").is_some());
        assert_eq!(parse_backup_name("a.json.bak.20261206-035200-3").unwrap().1, ("20261206-035200".into(), 3));
        for bad in [
            "a.json", "a.bak", "a.json.bak.", "a.json.bak.x", "a.json.bak.20261206-035200-1",
            "a.json.bak.20261206-035200-", "a.json.bak.20261306-035200", "a.json.bak.20261206-0352",
            "a_raw.json.bak", "a.json.bak.20261206-035200.tmp", ".json.bak", "x/a.json.bak", "a.json.bak.20261206-035200-12345",
        ] {
            assert!(parse_backup_name(bad).is_none(), "{bad}");
        }
    }

    #[test]
    fn snapshot_rotates_and_caps_at_max() {
        let sb = Sandbox::new();
        for i in 0..5 {
            sb.write("a.json", &format!("v{i}"));
            snap(&sb, 3).unwrap();
        }
        let baks = sb.baks();
        assert_eq!(baks.len(), 3);
        let contents: Vec<String> = list_subtitle_backups(&sb.0, "a.json")
            .unwrap()
            .iter()
            .map(|e| fs::read_to_string(sb.subs().join(&e.file_name)).unwrap())
            .collect();
        // newest first: v4, v3, v2 (same-second collisions must not overwrite)
        for (c, v) in contents.iter().zip(["v4", "v3", "v2"]) {
            assert!(c.contains(v), "{c} vs {v}");
        }
        assert!(sb.names().contains(&"a.json".to_string()));
    }

    #[test]
    fn snapshot_skips_duplicate_sha256_of_newest() {
        let sb = Sandbox::new();
        sb.write("a.json", "same");
        let first = snap(&sb, 3).unwrap();
        let second = snap(&sb, 3).unwrap();
        assert!(!first.deduped && second.deduped);
        assert_eq!(second.file_name, first.file_name);
        assert_eq!(sb.baks().len(), 1);
        sb.write("a.json", "other");
        snap(&sb, 3).unwrap();
        sb.write("a.json", "same");
        let third = snap(&sb, 3).unwrap(); // equals an OLDER backup, not the newest → new file
        assert!(!third.deduped);
        assert_eq!(sb.baks().len(), 3);
    }

    #[test]
    fn same_second_collision_never_overwrites_existing_name() {
        let sb = Sandbox::new();
        let future = "29990101-000000";
        let existing = format!("a.json.bak.{future}");
        fs::write(sb.subs().join(&existing), b"keep-me").unwrap();
        sb.write("a.json", "new");
        let out = snap(&sb, 5).unwrap();
        assert_eq!(out.file_name, format!("a.json.bak.{future}-2"));
        assert_eq!(fs::read(sb.subs().join(&existing)).unwrap(), b"keep-me");
    }

    #[test]
    fn legacy_bak_is_oldest_and_rotated_first() {
        let sb = Sandbox::new();
        fs::write(sb.subs().join("a.json.bak"), b"legacy").unwrap();
        sb.write("a.json", "v1");
        snap(&sb, 2).unwrap();
        let listed = list_subtitle_backups(&sb.0, "a.json").unwrap();
        assert_eq!(listed.len(), 2);
        assert!(listed[1].is_legacy && !listed[0].is_legacy);
        sb.write("a.json", "v2");
        snap(&sb, 2).unwrap();
        assert!(!sb.names().contains(&"a.json.bak".to_string()), "legacy rotated out");
        assert_eq!(sb.baks().len(), 2);
    }

    #[test]
    fn list_flags_content_duplicates_against_newest() {
        let sb = Sandbox::new();
        let body = sb.write("a.json", "dup");
        fs::write(sb.subs().join("a.json.bak.20261201-010101"), &body).unwrap();
        fs::write(sb.subs().join("a.json.bak.20261202-010101"), "{\"cues\":[1,2]}").unwrap();
        fs::write(sb.subs().join("a.json.bak.20261203-010101"), &body).unwrap();
        let l = list_subtitle_backups(&sb.0, "a.json").unwrap();
        assert_eq!(l.iter().map(|e| e.file_name.as_str()).collect::<Vec<_>>(), [
            "a.json.bak.20261203-010101", "a.json.bak.20261202-010101", "a.json.bak.20261201-010101"]);
        assert!(!l[0].is_duplicate && l[0].matches_current && l[0].cue_count == 1);
        assert!(!l[1].is_duplicate && l[1].cue_count == 2 && l[1].source == "unknown");
        assert!(l[2].is_duplicate && l[2].duplicate_of.as_deref() == Some("a.json.bak.20261203-010101"));
        assert_eq!(l[0].sha256_prefix.len(), 12);
        let map = scan_all(&sb.subs());
        assert_eq!(summarize(&map, "a.json").0, 3);
        assert_eq!(summarize(&map, "a.json").2, 1);
    }

    #[test]
    fn restore_snapshots_current_first_even_with_max_one() {
        let sb = Sandbox::new();
        sb.write("a.json", "old");
        snap(&sb, 1).unwrap();
        let old_name = sb.baks().remove(0);
        sb.write("a.json", "current");
        let res = restore_subtitle_backup(&sb.0, "a.json", &old_name, 1).unwrap();
        assert!(fs::read_to_string(sb.subs().join("a.json")).unwrap().contains("old"));
        assert_eq!(res.cue_count, 1);
        assert!(res.safety_backup.is_some());
        let baks = sb.baks();
        assert_eq!(baks.len(), 1, "max=1 keeps only the safety snapshot");
        assert!(fs::read_to_string(sb.subs().join(&baks[0])).unwrap().contains("current"));
    }

    #[test]
    fn restore_rejects_bad_names_and_invalid_content() {
        let sb = Sandbox::new();
        sb.write("a.json", "x");
        snap(&sb, 3).unwrap();
        for bad in ["../a.json", "a.json", "b.json.bak.20261206-035200", "a.json.bak.20261206-035200/../a.json", "a.json.bak.nope"] {
            assert!(restore_subtitle_backup(&sb.0, "a.json", bad, 3).is_err(), "{bad}");
        }
        for bad in ["../a.json", "a/b.json", "a\\b.json", "a.txt", "a_raw.json", ""] {
            assert!(restore_subtitle_backup(&sb.0, bad, "a.json.bak", 3).is_err(), "{bad}");
        }
        fs::write(sb.subs().join("a.json.bak.20990101-000000"), b"not json").unwrap();
        let before = fs::read(sb.subs().join("a.json")).unwrap();
        assert!(restore_subtitle_backup(&sb.0, "a.json", "a.json.bak.20990101-000000", 3).is_err());
        assert_eq!(fs::read(sb.subs().join("a.json")).unwrap(), before);
    }

    #[cfg(unix)]
    #[test]
    fn symlinks_are_never_followed_or_listed() {
        use std::os::unix::fs::symlink;
        let sb = Sandbox::new();
        let outside = sb.0.join("outside.json");
        fs::write(&outside, b"{\"cues\":[]}").unwrap();
        // symlinked main file → snapshot refused, nothing created
        symlink(&outside, sb.subs().join("a.json")).unwrap();
        assert!(snap(&sb, 3).unwrap_err().starts_with("Backup failed"));
        assert!(sb.baks().is_empty());
        // symlinked backup entries are invisible and cannot be restored/deleted
        symlink(&outside, sb.subs().join("b.json.bak.20261206-035200")).unwrap();
        assert!(list_subtitle_backups(&sb.0, "b.json").unwrap().is_empty());
        assert!(restore_subtitle_backup(&sb.0, "b.json", "b.json.bak.20261206-035200", 3).is_err());
        assert!(delete_subtitle_backup(&sb.0, "b.json", "b.json.bak.20261206-035200").is_err());
        assert_eq!(clear_subtitle_backups(&sb.0, "b.json").unwrap().deleted, 0);
        assert!(outside.exists());
    }

    #[test]
    fn delete_one_and_clear_keep_main_file() {
        let sb = Sandbox::new();
        let body = sb.write("a.json", "x");
        for ts in ["20261201-000000", "20261202-000000", "20261203-000000"] {
            fs::write(sb.subs().join(format!("a.json.bak.{ts}")), &body).unwrap();
        }
        let one = delete_subtitle_backup(&sb.0, "a.json", "a.json.bak.20261201-000000").unwrap();
        assert_eq!((one.deleted, one.freed_bytes), (1, body.len() as u64));
        let all = clear_subtitle_backups(&sb.0, "a.json").unwrap();
        assert_eq!((all.deleted, all.freed_bytes), (2, 2 * body.len() as u64));
        assert_eq!(sb.names(), vec!["a.json".to_string()]);
    }

    #[test]
    fn stats_cover_subtitles_backups_and_duplicates() {
        let sb = Sandbox::new();
        let body = sb.write("a.json", "x");
        sb.write("b.json", "y");
        fs::write(sb.subs().join("c_raw.json"), b"raw").unwrap();
        fs::write(sb.subs().join("a.json.bak.20261201-000000"), &body).unwrap();
        fs::write(sb.subs().join("a.json.bak.20261202-000000"), &body).unwrap();
        fs::write(sb.subs().join("gone.json.bak"), b"orphan").unwrap();
        let s = get_backup_storage_stats(&sb.0).unwrap();
        assert_eq!(s.subtitle_count, 2);
        assert_eq!(s.backup_count, 3);
        assert_eq!(s.backup_bytes, 2 * body.len() as u64 + 6);
        assert_eq!((s.duplicate_count, s.duplicate_bytes), (1, body.len() as u64));
    }

    #[test]
    fn cleanup_respects_days_and_keeps_json() {
        let sb = Sandbox::new();
        sb.write("a.json", "x");
        fs::write(sb.subs().join("a.json.bak.20261101-000000"), b"12345").unwrap();
        fs::write(sb.subs().join("a.json.bak.20261205-000000"), b"123").unwrap();
        fs::write(sb.subs().join("a.json.bak"), b"1234567").unwrap(); // legacy: mtime (now) → kept
        let now = NaiveDateTime::parse_from_str("20261206-120000", TS_FMT).unwrap();
        // legacy file's mtime is "real now", i.e. after the fake `now`-30d cutoff → kept
        let r = cleanup_old_backups_at(&sb.0, 30, now).unwrap();
        assert_eq!((r.deleted, r.freed_bytes), (1, 5));
        assert_eq!(sb.baks().len(), 2);
        assert!(sb.names().contains(&"a.json".to_string()));
        assert!(cleanup_old_backups_at(&sb.0, 0, now).is_err());
        let r = cleanup_old_backups_at(&sb.0, 1, now + chrono::Duration::days(4000)).unwrap();
        assert_eq!(r.deleted, 2);
        assert_eq!(sb.names(), vec!["a.json".to_string()]);
    }

    #[test]
    fn restore_latest_if_missing_recovers_only_when_main_absent() {
        let sb = Sandbox::new();
        let body = sb.write("a.json", "x");
        snap(&sb, 3).unwrap();
        sb.write("a.json", "changed");
        restore_latest_if_missing(&sb.0, "a.json");
        assert!(fs::read_to_string(sb.subs().join("a.json")).unwrap().contains("changed"));
        fs::remove_file(sb.subs().join("a.json")).unwrap();
        restore_latest_if_missing(&sb.0, "a.json");
        assert_eq!(fs::read_to_string(sb.subs().join("a.json")).unwrap(), body);
    }

    #[test]
    fn dedup_removes_duplicates_for_single_file_and_all_files() {
        let sb = Sandbox::new();
        let body_a = sb.write("a.json", "dup-a");
        let body_b = sb.write("b.json", "dup-b");
        fs::write(sb.subs().join("a.json.bak.20261201-000000"), &body_a).unwrap();
        fs::write(sb.subs().join("a.json.bak.20261202-000000"), "{\"cues\":[]}").unwrap();
        fs::write(sb.subs().join("a.json.bak.20261203-000000"), &body_a).unwrap();
        fs::write(sb.subs().join("b.json.bak.20261201-000000"), &body_b).unwrap();
        fs::write(sb.subs().join("b.json.bak.20261202-000000"), &body_b).unwrap();

        let single = dedup_subtitle_backups(&sb.0, Some("a.json")).unwrap();
        assert_eq!((single.deleted, single.freed_bytes), (1, body_a.len() as u64));
        assert_eq!(list_subtitle_backups(&sb.0, "a.json").unwrap().len(), 2);
        assert_eq!(list_subtitle_backups(&sb.0, "b.json").unwrap().len(), 2);

        let all = dedup_subtitle_backups(&sb.0, None).unwrap();
        assert_eq!((all.deleted, all.freed_bytes), (1, body_b.len() as u64));
        assert_eq!(list_subtitle_backups(&sb.0, "b.json").unwrap().len(), 1);
        assert!(sb.names().contains(&"a.json".to_string()));
        assert!(sb.names().contains(&"b.json".to_string()));
    }

    #[test]
    fn clear_all_backups_removes_every_bak_and_keeps_json() {
        let sb = Sandbox::new();
        let body_a = sb.write("a.json", "x");
        let body_b = sb.write("b.json", "y");
        fs::write(sb.subs().join("a.json.bak.20261201-000000"), &body_a).unwrap();
        fs::write(sb.subs().join("b.json.bak"), &body_b).unwrap();
        fs::write(sb.subs().join("orphan.json.bak.20261201-000000"), b"orphan").unwrap();

        let res = clear_all_backups(&sb.0).unwrap();
        assert_eq!(res.deleted, 3);
        assert_eq!(res.freed_bytes, (body_a.len() + body_b.len() + 6) as u64);
        assert_eq!(sb.names(), vec!["a.json".to_string(), "b.json".to_string()]);
    }
}
