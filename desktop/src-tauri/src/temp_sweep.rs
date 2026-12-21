use std::collections::HashSet;
use std::fs;
use std::io;
use std::path::{Component, Path, PathBuf};
use std::time::{Duration, SystemTime};

/// Pipelines hold a read guard while using temporary directories; sweeps take a write guard.
pub(crate) static SWEEP_LOCK: tokio::sync::RwLock<()> = tokio::sync::RwLock::const_new(());

const MAX_AGE: Duration = Duration::from_secs(24 * 60 * 60);

fn video_id(name: &str) -> Option<&str> {
    let (rest, probe) = if let Some(rest) = name.strip_prefix("sub_") {
        (rest, false)
    } else {
        (name.strip_prefix("probe_")?, true)
    };
    // IDs have fixed lengths; underscores are valid inside YouTube IDs.
    [14, 11].into_iter().find_map(|len| {
        let id = rest.get(..len)?;
        let suffix = rest.get(len..)?;
        let valid_id = if len == 14 {
            id.strip_prefix("loc_")
                .is_some_and(|hex| hex.bytes().all(|b| b.is_ascii_hexdigit()))
        } else {
            id.bytes()
                .all(|b| b.is_ascii_alphanumeric() || b == b'_' || b == b'-')
        };
        let valid_suffix = suffix
            .strip_prefix('_')
            .is_some_and(|hex| hex.len() == 8 && hex.bytes().all(|b| b.is_ascii_hexdigit()));
        (valid_id && (valid_suffix || (!probe && suffix.is_empty()))).then_some(id)
    })
}

/// Pure selection: only old, recognized directories with no active or partial job.
pub(crate) fn should_sweep(
    name: &str,
    modified: SystemTime,
    now: SystemTime,
    active: &HashSet<String>,
    partial: &HashSet<String>,
) -> bool {
    video_id(name).is_some_and(|id| {
        !active.contains(id)
            && !(name == format!("sub_{id}") && partial.contains(id))
            && now.duration_since(modified).is_ok_and(|age| age > MAX_AGE)
    })
}

// Reject symlinks in every component, including the root itself. Missing trailing
// cache components are allowed, but inaccessible paths fail closed.
fn no_symlinks(path: &Path, missing_ok: bool) -> io::Result<bool> {
    let mut current = PathBuf::new();
    for component in path.components() {
        if matches!(component, Component::ParentDir) {
            return Ok(false);
        }
        current.push(component.as_os_str());
        match fs::symlink_metadata(&current) {
            Ok(meta) if meta.file_type().is_symlink() => return Ok(false),
            Ok(_) => {}
            Err(e) if missing_ok && e.kind() == io::ErrorKind::NotFound => return Ok(true),
            Err(e) => return Err(e),
        }
    }
    Ok(true)
}

/// Remove old orphan directories. Caller must hold SWEEP_LOCK's write guard
/// before collecting active IDs and throughout this function.
pub(crate) fn sweep(temp_dir: &Path, data_dir: &Path, active: &HashSet<String>) -> usize {
    // macOS exposes its system temp directory through /var -> /private/var.
    // Rewrite that fixed system alias without traversing it during the sweep.
    #[cfg(target_os = "macos")]
    let normalized = if temp_dir.starts_with("/var")
        && fs::read_link("/var").ok().as_deref() == Some(Path::new("private/var"))
    {
        Path::new("/private/var").join(temp_dir.strip_prefix("/var").unwrap())
    } else {
        temp_dir.to_path_buf()
    };
    #[cfg(not(target_os = "macos"))]
    let normalized = temp_dir.to_path_buf();
    let temp_dir = normalized.as_path();
    let mut removed = 0;
    let result = (|| -> io::Result<()> {
        if !no_symlinks(temp_dir, false)? || !fs::symlink_metadata(temp_dir)?.file_type().is_dir() {
            return Err(io::Error::new(
                io::ErrorKind::InvalidInput,
                "unsafe temp directory",
            ));
        }
        for entry in fs::read_dir(temp_dir)? {
            let entry = match entry {
                Ok(entry) => entry,
                Err(e) => {
                    eprintln!("temp sweep: read entry: {e}");
                    continue;
                }
            };
            let path = entry.path();
            let name = entry.file_name();
            let Some(name) = name.to_str() else { continue };
            let Some(id) = video_id(name) else { continue };
            let metadata = match fs::symlink_metadata(&path) {
                Ok(metadata) if metadata.file_type().is_dir() => metadata,
                Ok(_) => continue,
                Err(e) => {
                    eprintln!("temp sweep: metadata {}: {e}", path.display());
                    continue;
                }
            };
            let modified = match metadata.modified() {
                Ok(modified) => modified,
                Err(e) => {
                    eprintln!("temp sweep: mtime {}: {e}", path.display());
                    continue;
                }
            };
            if !should_sweep(name, modified, SystemTime::now(), active, &HashSet::new()) {
                continue;
            }
            if name == format!("sub_{id}") {
                let cache = data_dir.join("subtitles").join(format!("{id}_raw.json"));
                match no_symlinks(&cache, true) {
                    Ok(true) => {}
                    Ok(false) => {
                        eprintln!("temp sweep: unsafe cache path {}", cache.display());
                        continue;
                    }
                    Err(e) => {
                        eprintln!("temp sweep: cache path {}: {e}", cache.display());
                        continue;
                    }
                }
                if crate::translate::peek_raw_cache_source(data_dir, id)
                    .is_some_and(|(_, partial)| partial)
                {
                    continue;
                }
            }
            // Recheck immediately before removal; remove_dir_all does not traverse
            // symlinks found inside the selected directory.
            match no_symlinks(&path, false) {
                Ok(true) => {}
                Ok(false) => {
                    eprintln!("temp sweep: unsafe path {}", path.display());
                    continue;
                }
                Err(e) => {
                    eprintln!("temp sweep: path {}: {e}", path.display());
                    continue;
                }
            }
            match fs::remove_dir_all(&path) {
                Ok(()) => removed += 1,
                Err(e) => eprintln!("temp sweep: remove {}: {e}", path.display()),
            }
        }
        Ok(())
    })();
    if let Err(e) = result {
        eprintln!("temp sweep: {}: {e}", temp_dir.display());
    }
    eprintln!("temp sweep: removed {removed} directories");
    removed
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn selection() {
        let now = SystemTime::now();
        let old = now - MAX_AGE - Duration::from_secs(1);
        let empty = HashSet::new();
        for name in [
            "sub_abc_DEF-123",
            "sub_abc_DEF-123_1234aBcD",
            "probe_loc_123456abcd_abcdef12",
            "sub_loc_123456abcd",
        ] {
            assert!(should_sweep(name, old, now, &empty, &empty), "{name}");
        }
        for name in [
            "probe_abc_DEF-123",
            "sub_abc_DEF-123_1234567g",
            "sub_abc_DEF-123_extra",
            "sub_loc_123456abcg",
            "other_abc_DEF-123",
            "sub_abc/DEF-123",
        ] {
            assert!(!should_sweep(name, old, now, &empty, &empty), "{name}");
        }
        assert!(!should_sweep(
            "sub_abc_DEF-123",
            now - MAX_AGE,
            now,
            &empty,
            &empty
        ));
        assert!(!should_sweep(
            "sub_abc_DEF-123",
            now + Duration::from_secs(1),
            now,
            &empty,
            &empty
        ));
        let protected = HashSet::from(["abc_DEF-123".to_string()]);
        assert!(!should_sweep(
            "sub_abc_DEF-123",
            old,
            now,
            &protected,
            &empty
        ));
        assert!(!should_sweep(
            "sub_abc_DEF-123",
            old,
            now,
            &empty,
            &protected
        ));
    }

    #[cfg(unix)]
    #[test]
    fn sweep_real_directories_and_symlinks() {
        use std::os::unix::fs::symlink;
        use std::process::Command;
        let root = std::env::temp_dir()
            .canonicalize()
            .unwrap()
            .join(format!("ytcs-sweep-{}", uuid::Uuid::new_v4()));
        let temp = root.join("temp");
        let data = root.join("data");
        fs::create_dir_all(&temp).unwrap();
        fs::create_dir_all(&data).unwrap();
        let old = [
            "sub_abc_DEF-123_1234abcd",
            "probe_abc_DEF-123_1234abcd",
            "sub_abc_DEF-123",
            "sub_xyz_DEF-123_1234abcd",
            "other",
            "sub_new_DEF-123_1234abcd",
            "sub_partDEF-123",
            "sub_partDEF-123_1234abcd",
        ];
        for name in old {
            fs::create_dir(temp.join(name)).unwrap();
        }
        for name in old.iter().take(5).chain(old.iter().skip(6)) {
            assert!(Command::new("touch")
                .args(["-t", "202001010000"])
                .arg(temp.join(name))
                .status()
                .unwrap()
                .success());
        }
        fs::write(temp.join("probe_fileDEF-12_1234abcd"), "file").unwrap();
        let outside = root.join("outside");
        fs::create_dir(&outside).unwrap();
        fs::write(outside.join("keep"), "safe").unwrap();
        symlink(&outside, temp.join("sub_linkDEF-123_1234abcd")).unwrap();
        symlink(&outside, temp.join("sub_abc_DEF-123_1234abcd/link")).unwrap();
        assert!(Command::new("touch")
            .args(["-t", "202001010000"])
            .arg(temp.join("sub_abc_DEF-123_1234abcd"))
            .status()
            .unwrap()
            .success());
        fs::create_dir(data.join("subtitles")).unwrap();
        fs::write(
            data.join("subtitles/partDEF-123_raw.json"),
            r#"{"source":"whisper","partial":true,"cues":[]}"#,
        )
        .unwrap();
        let active = HashSet::from(["xyz_DEF-123".to_string()]);
        assert_eq!(sweep(&temp, &data, &active), 4);
        assert!(temp.join("sub_partDEF-123").exists());
        assert!(!temp.join("sub_partDEF-123_1234abcd").exists());
        assert!(outside.join("keep").exists());
        assert!(temp.join("sub_xyz_DEF-123_1234abcd").exists());
        assert!(temp.join("sub_new_DEF-123_1234abcd").exists());
        assert!(temp.join("other").exists());
        assert!(temp.join("probe_fileDEF-12_1234abcd").is_file());
        assert!(fs::symlink_metadata(temp.join("sub_linkDEF-123_1234abcd"))
            .unwrap()
            .file_type()
            .is_symlink());
        fs::remove_dir_all(root).unwrap();
    }

    #[cfg(unix)]
    #[test]
    fn symlink_components_are_rejected() {
        use std::os::unix::fs::symlink;
        let root = std::env::temp_dir()
            .canonicalize()
            .unwrap()
            .join(format!("ytcs-sweep-{}", uuid::Uuid::new_v4()));
        fs::create_dir_all(root.join("real/child")).unwrap();
        symlink(root.join("real"), root.join("link")).unwrap();
        symlink(root.join("real/child"), root.join("real/alias")).unwrap();
        assert!(no_symlinks(&root.join("real/child"), false).unwrap());
        assert!(!no_symlinks(&root.join("link/child"), false).unwrap());
        assert!(!no_symlinks(&root.join("real/alias"), false).unwrap());
        assert!(no_symlinks(&root.join("real/missing/cache"), true).unwrap());
        fs::remove_dir_all(root).unwrap();
    }
}
