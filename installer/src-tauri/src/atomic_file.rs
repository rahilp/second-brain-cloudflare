//! Replacing a file that belongs to the person (or to another app) without
//! ever leaving it half-written.
//!
//! `fs::write` truncates first, so a crash, a full disk or a second app
//! writing at the same moment can leave `~/.claude.json` empty or cut off. A
//! file is instead written whole to a temporary file in the same folder and
//! renamed over the original, which is one step on every platform we run on.
//!
//! Two things people do on purpose are kept:
//!   * a symlink (dotfile managers link `~/.claude.json` into a repository):
//!     the link is followed and the file it points at is replaced, so the link
//!     stays a link;
//!   * the file's permissions: a file somebody made 0640 stays 0640.

use std::fs;
use std::io::{self, Write};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};

/// What the replacement file's permissions should be.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Permissions {
    /// Readable by the owner only, whatever the file was before. For files
    /// that hold the brain's bearer token.
    OwnerOnly,
    /// The same as the file being replaced; owner-only when it is new.
    KeepExisting,
}

static TMP_COUNTER: AtomicU64 = AtomicU64::new(0);

/// How many links in a row are followed before giving up (a loop of links).
const MAX_LINK_HOPS: usize = 16;

/// The path a write to `path` should really go to: `path` itself, or, when it
/// is a symlink (even a dangling one), where the chain of links ends.
pub fn resolve_write_target(path: &Path) -> io::Result<PathBuf> {
    let mut current = path.to_path_buf();
    for _ in 0..MAX_LINK_HOPS {
        match fs::symlink_metadata(&current) {
            Ok(meta) if meta.file_type().is_symlink() => {
                let target = fs::read_link(&current)?;
                current = if target.is_absolute() {
                    target
                } else {
                    current.parent().unwrap_or_else(|| Path::new("")).join(target)
                };
            }
            _ => return Ok(current),
        }
    }
    Err(io::Error::other("too many levels of symbolic links"))
}

/// Replaces `path` (or the file a symlink at `path` points to) with
/// `contents`, atomically. On any failure the temporary file is removed and
/// the previous file is exactly as it was. Creates missing folders above it.
pub fn write_atomic(path: &Path, contents: &[u8], permissions: Permissions) -> io::Result<()> {
    let target = resolve_write_target(path)?;
    if let Some(parent) = target.parent().filter(|p| !p.as_os_str().is_empty()) {
        fs::create_dir_all(parent)?;
    }
    let name = target.file_name().and_then(|n| n.to_str()).unwrap_or("file");
    let tmp = target.with_file_name(format!(
        ".{name}.tmp-{}-{}",
        std::process::id(),
        TMP_COUNTER.fetch_add(1, Ordering::Relaxed)
    ));
    let result = (|| {
        let mut file = crate::cli_config::create_owner_only(&tmp)?;
        file.write_all(contents)?;
        file.sync_all()?;
        drop(file);
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let wanted = match permissions {
                Permissions::KeepExisting => fs::metadata(&target).ok().map(|m| m.permissions().mode() & 0o7777),
                Permissions::OwnerOnly => None,
            };
            match wanted {
                Some(mode) => fs::set_permissions(&tmp, fs::Permissions::from_mode(mode))?,
                None => {
                    // umask can only remove bits, so this is a check, not a fix-up.
                    let mode = fs::metadata(&tmp)?.permissions().mode() & 0o777;
                    if mode & 0o077 != 0 {
                        return Err(io::Error::new(
                            io::ErrorKind::PermissionDenied,
                            "could not make the file owner-only",
                        ));
                    }
                }
            }
        }
        #[cfg(not(unix))]
        let _ = permissions;
        fs::rename(&tmp, &target)
    })();
    if result.is_err() {
        let _ = fs::remove_file(&tmp);
    }
    result
}

#[cfg(test)]
mod tests {
    use super::*;

    fn temp_dir(tag: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!(
            "sb-atomic-{tag}-{}-{}",
            std::process::id(),
            TMP_COUNTER.fetch_add(1, Ordering::Relaxed)
        ));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(&dir).unwrap();
        dir
    }

    fn names(dir: &Path) -> Vec<String> {
        let mut n: Vec<String> = fs::read_dir(dir)
            .unwrap()
            .map(|e| e.unwrap().file_name().to_string_lossy().to_string())
            .collect();
        n.sort();
        n
    }

    #[test]
    fn creates_a_new_file_and_its_folders() {
        let dir = temp_dir("new");
        let path = dir.join("a/b/settings.json");
        write_atomic(&path, b"one", Permissions::KeepExisting).unwrap();
        assert_eq!(fs::read(&path).unwrap(), b"one");
        assert_eq!(names(path.parent().unwrap()), vec!["settings.json"]);
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            assert_eq!(fs::metadata(&path).unwrap().permissions().mode() & 0o777, 0o600);
        }
    }

    #[cfg(unix)]
    #[test]
    fn keeps_the_mode_a_person_gave_the_file() {
        use std::os::unix::fs::PermissionsExt;
        let dir = temp_dir("mode");
        let path = dir.join("mcp.json");
        fs::write(&path, "old").unwrap();
        fs::set_permissions(&path, fs::Permissions::from_mode(0o640)).unwrap();
        write_atomic(&path, b"new", Permissions::KeepExisting).unwrap();
        assert_eq!(fs::read(&path).unwrap(), b"new");
        assert_eq!(fs::metadata(&path).unwrap().permissions().mode() & 0o7777, 0o640);
        assert_eq!(names(&dir), vec!["mcp.json"], "no temp file left");

        // The credentials file is the opposite: always tightened to owner-only.
        fs::set_permissions(&path, fs::Permissions::from_mode(0o644)).unwrap();
        write_atomic(&path, b"secret", Permissions::OwnerOnly).unwrap();
        assert_eq!(fs::metadata(&path).unwrap().permissions().mode() & 0o777, 0o600);
    }

    #[cfg(unix)]
    #[test]
    fn writes_through_a_symlink_and_leaves_the_link_a_link() {
        use std::os::unix::fs::{symlink, PermissionsExt};
        let dir = temp_dir("link");
        let repo = dir.join("dotfiles");
        fs::create_dir_all(&repo).unwrap();
        let real = repo.join("claude.json");
        fs::write(&real, "old").unwrap();
        fs::set_permissions(&real, fs::Permissions::from_mode(0o640)).unwrap();
        let link = dir.join(".claude.json");
        symlink("dotfiles/claude.json", &link).unwrap(); // relative, as dotfile managers make them

        write_atomic(&link, b"new", Permissions::KeepExisting).unwrap();
        assert!(fs::symlink_metadata(&link).unwrap().file_type().is_symlink(), "link replaced by a file");
        assert_eq!(fs::read_link(&link).unwrap(), PathBuf::from("dotfiles/claude.json"));
        assert_eq!(fs::read(&real).unwrap(), b"new");
        assert_eq!(fs::metadata(&real).unwrap().permissions().mode() & 0o7777, 0o640);
        assert_eq!(names(&dir), vec![".claude.json", "dotfiles"], "no temp file beside the link");
        assert_eq!(names(&repo), vec!["claude.json"], "no temp file beside the target");

        // A chain of links, the last one dangling: the file is created at the end.
        let second = dir.join("second.json");
        symlink(&link, &second).unwrap();
        let dangling = dir.join("later.json");
        symlink("dotfiles/created.json", &dangling).unwrap();
        write_atomic(&second, b"via chain", Permissions::OwnerOnly).unwrap();
        assert_eq!(fs::read(&real).unwrap(), b"via chain");
        write_atomic(&dangling, b"fresh", Permissions::KeepExisting).unwrap();
        assert_eq!(fs::read(repo.join("created.json")).unwrap(), b"fresh");
        assert!(fs::symlink_metadata(&dangling).unwrap().file_type().is_symlink());
    }

    #[cfg(unix)]
    #[test]
    fn a_loop_of_links_is_an_error_not_a_hang() {
        use std::os::unix::fs::symlink;
        let dir = temp_dir("loop");
        let (a, b) = (dir.join("a"), dir.join("b"));
        symlink(&b, &a).unwrap();
        symlink(&a, &b).unwrap();
        assert!(write_atomic(&a, b"x", Permissions::KeepExisting).is_err());
        assert_eq!(names(&dir), vec!["a", "b"]);
    }

    #[cfg(unix)]
    #[test]
    fn a_failed_write_leaves_the_old_file_and_no_temp_file() {
        let dir = temp_dir("fail");
        let path = dir.join("settings.json");
        // The target is a folder, so the final rename fails.
        fs::create_dir_all(&path).unwrap();
        assert!(write_atomic(&path, b"x", Permissions::KeepExisting).is_err());
        assert_eq!(names(&dir), vec!["settings.json"]);
        assert!(path.is_dir());
    }
}
