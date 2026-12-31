//! Durable record of the Cloudflare resource identifiers this installer created
//! for an account during an unfinished setup.
//!
//! The in-memory `CreatedResources` map dies with the process, which is why a
//! failed first setup used to become unrecoverable after a restart: the next
//! preflight treated the leftover D1, KV, and Vectorize names as foreign.
//! This journal stores only those identifiers. Tokens, passwords, and OAuth
//! material never belong here.
//!
//! The file lives next to the app's other non-secret data, not in the OS
//! keychain: the values are names and ids, and a missing or unreadable journal
//! must never look like a completed setup.

use crate::atomic_file::{self, Permissions};
use crate::cf::provision::CreatedResources;
use crate::hook_install::APP_IDENTIFIER;
use serde::{Deserialize, Serialize};
use std::collections::HashMap;
use std::path::{Path, PathBuf};
#[cfg(test)]
use std::sync::Mutex;

const FILE_NAME: &str = "setup-journal.json";

#[derive(Debug, Default, Serialize, Deserialize)]
struct JournalFile {
    #[serde(default)]
    accounts: HashMap<String, CreatedResources>,
}

#[cfg(test)]
static TEST_PATH: Mutex<Option<PathBuf>> = Mutex::new(None);

fn journal_path() -> Option<PathBuf> {
    #[cfg(test)]
    if let Some(path) = TEST_PATH.lock().unwrap().clone() {
        return Some(path);
    }
    dirs::data_dir().map(|d| d.join(APP_IDENTIFIER).join(FILE_NAME))
}

fn read_file(path: &Path) -> JournalFile {
    let Ok(bytes) = std::fs::read(path) else {
        return JournalFile::default();
    };
    serde_json::from_slice(&bytes).unwrap_or_default()
}

fn write_file(path: &Path, journal: &JournalFile) -> Result<(), String> {
    let bytes = serde_json::to_vec_pretty(journal).map_err(|e| e.to_string())?;
    atomic_file::write_atomic(path, &bytes, Permissions::OwnerOnly).map_err(|e| e.to_string())
}

/// Resources this install recorded for `account_id`, if the journal is present
/// and readable. A missing or corrupt file is treated as "no record".
pub fn load(account_id: &str) -> CreatedResources {
    let Some(path) = journal_path() else {
        return CreatedResources::default();
    };
    read_file(&path)
        .accounts
        .remove(account_id)
        .unwrap_or_default()
}

/// Replaces the record for `account_id`. Empty records are removed so a
/// successful setup does not leave a stub behind.
pub fn save(account_id: &str, created: &CreatedResources) -> Result<(), String> {
    let Some(path) = journal_path() else {
        return Err("could not resolve the setup journal path".into());
    };
    let mut journal = read_file(&path);
    if created.is_empty() {
        journal.accounts.remove(account_id);
    } else {
        journal
            .accounts
            .insert(account_id.to_string(), created.clone());
    }
    if journal.accounts.is_empty() {
        if path.exists() {
            std::fs::remove_file(&path).map_err(|e| e.to_string())?;
        }
        return Ok(());
    }
    write_file(&path, &journal)
}

/// Drops the record for one account after setup succeeds.
pub fn clear(account_id: &str) {
    let _ = save(account_id, &CreatedResources::default());
}

#[cfg(test)]
pub fn set_test_path(path: PathBuf) {
    *TEST_PATH.lock().unwrap() = Some(path);
}

#[cfg(test)]
pub fn clear_test_path() {
    *TEST_PATH.lock().unwrap() = None;
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::atomic::{AtomicU64, Ordering};

    static COUNTER: AtomicU64 = AtomicU64::new(0);
    static LOCK: Mutex<()> = Mutex::new(());

    fn with_temp_journal(f: impl FnOnce(&Path)) {
        let _guard = LOCK.lock().unwrap();
        let dir = std::env::temp_dir().join(format!(
            "sb-setup-journal-{}-{}",
            std::process::id(),
            COUNTER.fetch_add(1, Ordering::Relaxed)
        ));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        let path = dir.join(FILE_NAME);
        set_test_path(path.clone());
        f(&path);
        clear_test_path();
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn roundtrip_keeps_only_resource_identifiers() {
        with_temp_journal(|path| {
            let mut created = CreatedResources::default();
            created.record_d1("second-brain-db", "d1-uuid");
            created.record_kv("second-brain-oauth", "kv-id");
            created.record_vectorize("second-brain-vectors");
            save("acct-1", &created).unwrap();

            let loaded = load("acct-1");
            assert_eq!(loaded, created);
            assert!(load("other").is_empty());

            let raw = std::fs::read_to_string(path).unwrap();
            for forbidden in ["token", "password", "secret", "AUTH_TOKEN", "Bearer"] {
                assert!(
                    !raw.to_lowercase().contains(&forbidden.to_lowercase()),
                    "journal must not persist {forbidden}: {raw}"
                );
            }
            assert!(raw.contains("d1-uuid"));
            assert!(raw.contains("kv-id"));
            assert!(raw.contains("second-brain-vectors"));
        });
    }

    #[test]
    fn clear_removes_the_account_and_then_the_file() {
        with_temp_journal(|path| {
            let mut created = CreatedResources::default();
            created.record_d1("second-brain-db", "d1-uuid");
            save("acct-1", &created).unwrap();
            save("acct-2", &created).unwrap();
            clear("acct-1");
            assert!(load("acct-1").is_empty());
            assert!(!load("acct-2").is_empty());
            clear("acct-2");
            assert!(!path.exists(), "an empty journal should not linger");
        });
    }

    #[test]
    fn a_corrupt_journal_reads_as_no_record() {
        with_temp_journal(|path| {
            std::fs::write(path, b"not json").unwrap();
            assert!(load("acct-1").is_empty());
        });
    }
}
