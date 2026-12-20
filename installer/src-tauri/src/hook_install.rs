//! Installs the session hooks (recall at session start, capture at session end)
//! for a local AI tool, without a cloned repo or a terminal.
//!
//! The hook folders from `integrations/` are embedded in this binary. On
//! Connect they are written to a stable, app-owned folder, and that folder's
//! own `install.sh` / `install.ps1` runs exactly as a person would run it from
//! a checkout. Every installer registers hook commands that point at the folder
//! it lives in, so the folder path never changes between app versions; each
//! Connect refreshes its files so an app update refreshes the hooks.
//!
//! Credentials never travel on a command line. The caller writes
//! `~/.config/second-brain/config.json` first (`cli_config::write_config`), and
//! the installer runs with no arguments, which makes it reuse that file.

use crate::cli_config::{self, Arg, Invocation, Platform};
use include_dir::{include_dir, Dir};
use std::fs;
use std::path::{Path, PathBuf};

static CLAUDE_CODE_HOOKS: Dir<'_> =
    include_dir!("$CARGO_MANIFEST_DIR/../../integrations/claude-code-hooks");
static CURSOR_HOOKS: Dir<'_> = include_dir!("$CARGO_MANIFEST_DIR/../../integrations/cursor-hooks");
static CODEX_HOOKS: Dir<'_> =
    include_dir!("$CARGO_MANIFEST_DIR/../../integrations/codex-cli-hooks");
static OPENCODE_PLUGIN: Dir<'_> =
    include_dir!("$CARGO_MANIFEST_DIR/../../integrations/opencode-plugin");
static DEVIN_HOOKS: Dir<'_> = include_dir!("$CARGO_MANIFEST_DIR/../../integrations/devin-hooks");
static AGENT_HOOKS_CORE: Dir<'_> =
    include_dir!("$CARGO_MANIFEST_DIR/../../integrations/agent-hooks-core");

/// Folder name under the integrations root -> embedded contents. Names match
/// the repo layout exactly: every hook does `require('../agent-hooks-core/core')`
/// and some installers recognise their own entries by folder name.
pub const BUNDLED: [(&str, &Dir<'static>); 6] = [
    ("claude-code-hooks", &CLAUDE_CODE_HOOKS),
    ("cursor-hooks", &CURSOR_HOOKS),
    ("codex-cli-hooks", &CODEX_HOOKS),
    ("opencode-plugin", &OPENCODE_PLUGIN),
    ("devin-hooks", &DEVIN_HOOKS),
    ("agent-hooks-core", &AGENT_HOOKS_CORE),
];

/// Matches `identifier` in tauri.conf.json. Kept literal (not read from the
/// Tauri context) so the folder can never move because of a config change.
pub(crate) const APP_IDENTIFIER: &str = "com.secondbrain.desktop";

/// The stable, app-owned root the hook folders are written to:
/// macOS `~/Library/Application Support/com.secondbrain.desktop/integrations`,
/// Windows `%APPDATA%\com.secondbrain.desktop\integrations`,
/// Linux `$XDG_DATA_HOME/com.secondbrain.desktop/integrations`
/// (`~/.local/share/...` when unset).
pub fn integrations_root() -> Option<PathBuf> {
    dirs::data_dir().map(|d| d.join(APP_IDENTIFIER).join("integrations"))
}

/// Which hook folder a tool uses. Every connectable local tool has one.
pub fn folder_for(tool: crate::mcp_config::Tool) -> &'static str {
    use crate::mcp_config::Tool;
    match tool {
        Tool::ClaudeCode => "claude-code-hooks",
        Tool::Cursor => "cursor-hooks",
        Tool::Codex => "codex-cli-hooks",
        Tool::OpenCode => "opencode-plugin",
        Tool::Devin => "devin-hooks",
    }
}

// ── Refreshing the hook folder ────────────────────────────────────────────
//
// Why files are replaced one by one instead of swapping the whole folder:
//
// Every installer registers absolute paths into this folder, and some of them
// (devin-hooks, opencode-plugin) resolve their own location with `cd -P`, so
// whatever physical path they run from is what ends up in the tool's config.
// That rules out the two folder-level designs:
//
//   * rename `integrations` away and the new copy in: between the two renames
//     the folder does not exist, a hook that fires then fails, and on Windows
//     the first rename is refused outright while any hook has a file open;
//   * versioned folders behind a symlink or junction: the `cd -P` installers
//     would register the versioned path, so an older version could never be
//     deleted without breaking a tool connected before the update, and
//     Windows symlinks need privileges besides.
//
// So the folder and its subfolders stay put. Every new file is first written
// beside its target under a temp name (a failure here removes the temp files
// and changes nothing), then each one is renamed over its target, which is
// atomic per file, so every registered path always exists. The shared core
// goes first, since every hook loads it. Files the bundle no longer has are
// removed last. The cost is that a hook starting in the few milliseconds of
// the commit can load a new hook file with the previous core; hooks are
// best-effort and the next session uses the matching pair.
//
// If Windows refuses a rename because the file is open, the contents are
// written in place instead. Temp files and the sibling folders the earlier
// rename-based layout used (`integrations.new-*`, `integrations.old-*`) are
// swept at the start of every refresh, so a crash leaves nothing that lasts.

/// Marks a staged file: `.<name>.sb-new-<pid>-<n>`, next to its target.
const TMP_MARK: &str = ".sb-new-";

/// One refresh or install at a time in this process. Connect runs on a worker
/// thread, so two clicks would otherwise interleave their writes, and one
/// refresh's sweep would delete the other's staged files.
static LOCK: std::sync::Mutex<()> = std::sync::Mutex::new(());

fn lock() -> std::sync::MutexGuard<'static, ()> {
    // A panic mid-refresh leaves nothing the next refresh cannot redo.
    LOCK.lock().unwrap_or_else(|e| e.into_inner())
}

static COUNTER: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(0);

/// Unique per call within this process, and across processes by the pid.
fn unique_tag() -> String {
    format!(
        "{}-{}",
        std::process::id(),
        COUNTER.fetch_add(1, std::sync::atomic::Ordering::Relaxed)
    )
}

/// The bundle with the shared core first: hooks load it, so it is committed
/// before any hook that might need its newer version.
fn bundle_in_commit_order() -> Vec<(&'static str, &'static Dir<'static>)> {
    let mut all: Vec<_> = BUNDLED.iter().map(|(n, d)| (*n, *d)).collect();
    all.sort_by_key(|(name, _)| *name != "agent-hooks-core");
    all
}

/// Writes each file of `dir` beside its target under `dest`, recording
/// `(temp, target)` pairs. Creates missing folders.
fn stage_dir(
    dir: &Dir<'_>,
    dest: &Path,
    tag: &str,
    staged: &mut Vec<(PathBuf, PathBuf)>,
) -> std::io::Result<()> {
    fs::create_dir_all(dest)?;
    for file in dir.files() {
        let name = file.path().file_name().expect("embedded file has a name");
        let target = dest.join(name);
        let tmp = dest.join(format!(".{}{TMP_MARK}{tag}", name.to_string_lossy()));
        // Pushed first so a failed write is cleaned up with the rest.
        staged.push((tmp.clone(), target));
        fs::write(&tmp, file.contents())?;
    }
    for sub in dir.dirs() {
        let name = sub.path().file_name().expect("embedded dir has a name");
        stage_dir(sub, &dest.join(name), tag, staged)?;
    }
    Ok(())
}

/// Moves one staged file over its target. When the rename is refused (Windows,
/// target open in another process), the contents are written in place.
fn commit_file(
    tmp: &Path,
    dest: &Path,
    rename: impl Fn(&Path, &Path) -> std::io::Result<()>,
) -> std::io::Result<()> {
    match rename(tmp, dest) {
        Ok(()) => Ok(()),
        Err(refused) => {
            let written = fs::read(tmp).and_then(|bytes| fs::write(dest, bytes));
            let _ = fs::remove_file(tmp);
            written.map_err(|_| refused)
        }
    }
}

/// Every relative path the bundle contains, folders included.
fn bundle_paths() -> std::collections::HashSet<PathBuf> {
    fn walk(dir: &Dir<'_>, base: &Path, out: &mut std::collections::HashSet<PathBuf>) {
        out.insert(base.to_path_buf());
        for file in dir.files() {
            out.insert(base.join(file.path().file_name().expect("named")));
        }
        for sub in dir.dirs() {
            walk(sub, &base.join(sub.path().file_name().expect("named")), out);
        }
    }
    let mut out = std::collections::HashSet::new();
    for (name, dir) in BUNDLED {
        walk(dir, Path::new(name), &mut out);
    }
    out
}

/// Removes everything under `root` the bundle does not have. Best effort: a
/// file Windows will not let go of is retried on the next refresh.
fn prune(root: &Path, rel: &Path, keep: &std::collections::HashSet<PathBuf>) {
    let Ok(entries) = fs::read_dir(root.join(rel)) else {
        return;
    };
    for entry in entries.flatten() {
        let rel_path = rel.join(entry.file_name());
        let path = entry.path();
        let is_dir = entry.file_type().map(|t| t.is_dir()).unwrap_or(false);
        if keep.contains(&rel_path) {
            if is_dir {
                prune(root, &rel_path, keep);
            }
        } else if is_dir {
            let _ = fs::remove_dir_all(&path);
        } else {
            let _ = fs::remove_file(&path);
        }
    }
}

/// Staged files a crashed refresh left behind.
fn sweep_temp_files(dir: &Path) {
    let Ok(entries) = fs::read_dir(dir) else {
        return;
    };
    for entry in entries.flatten() {
        let path = entry.path();
        if entry.file_type().map(|t| t.is_dir()).unwrap_or(false) {
            sweep_temp_files(&path);
        } else if entry.file_name().to_string_lossy().contains(TMP_MARK) {
            let _ = fs::remove_file(&path);
        }
    }
}

/// `integrations.new-*` / `integrations.old-*` from the earlier rename-based
/// refresh, which a crash could leave beside the root.
fn sweep_legacy_siblings(root: &Path) {
    let (Some(parent), Some(stem)) = (root.parent(), root.file_name().and_then(|n| n.to_str())) else {
        return;
    };
    let Ok(entries) = fs::read_dir(parent) else {
        return;
    };
    let prefixes = [format!("{stem}.new-"), format!("{stem}.old-")];
    for entry in entries.flatten() {
        let name = entry.file_name().to_string_lossy().to_string();
        if prefixes.iter().any(|p| name.starts_with(p)) {
            let _ = fs::remove_dir_all(entry.path());
        }
    }
}

fn extract_locked(root: &Path) -> std::io::Result<()> {
    if let Some(parent) = root.parent() {
        fs::create_dir_all(parent)?;
    }
    sweep_legacy_siblings(root);
    fs::create_dir_all(root)?;
    sweep_temp_files(root);

    let tag = unique_tag();
    let mut staged = Vec::new();
    let written = bundle_in_commit_order()
        .into_iter()
        .try_for_each(|(name, dir)| stage_dir(dir, &root.join(name), &tag, &mut staged));
    if let Err(e) = written {
        for (tmp, _) in &staged {
            let _ = fs::remove_file(tmp);
        }
        return Err(e);
    }
    for (i, (tmp, dest)) in staged.iter().enumerate() {
        if let Err(e) = commit_file(tmp, dest, |a, b| fs::rename(a, b)) {
            for (rest, _) in &staged[i..] {
                let _ = fs::remove_file(rest);
            }
            return Err(e);
        }
    }
    prune(root, Path::new(""), &bundle_paths());
    Ok(())
}

/// Writes every bundled folder under `root`, replacing what was there and
/// removing anything the bundle no longer has. See the comment above for why
/// this replaces files rather than the folder. [`install`] does the same under
/// one lock with the installer run.
#[cfg_attr(not(test), allow(dead_code))]
pub fn extract(root: &Path) -> std::io::Result<()> {
    let _guard = lock();
    extract_locked(root)
}

/// The POSIX line that runs one folder's installer with no arguments, through
/// the login shell so `node` resolves the way it does in the user's terminal.
/// No credential is ever part of it.
#[cfg_attr(windows, allow(dead_code))]
pub fn installer_script(root: &Path, folder: &str) -> String {
    let path = root.join(folder).join("install.sh");
    format!(
        "bash {}",
        cli_config::shell_quote_for(Platform::Unix, &path.display().to_string())
    )
}

/// How the installer is started on `platform`. Windows runs PowerShell
/// directly, one argument per word: GUI apps there already have the user's
/// PATH, and going through cmd would mangle the quoted script path.
fn installer_invocation_for(
    platform: Platform,
    root: &Path,
    folder: &str,
    shell: Option<String>,
) -> Invocation {
    match platform {
        Platform::Windows => Invocation {
            program: "powershell.exe".into(),
            args: [
                "-NoProfile",
                "-NonInteractive",
                "-ExecutionPolicy",
                "Bypass",
                "-File",
            ]
            .iter()
            .map(|a| Arg::Plain(a.to_string()))
            .chain([Arg::Plain(
                root.join(folder).join("install.ps1").display().to_string(),
            )])
            .collect(),
        },
        Platform::Unix => {
            cli_config::login_shell_for(Platform::Unix, &installer_script(root, folder), shell)
        }
    }
}

/// The installer for `folder` under `root`, for this computer.
pub fn installer_invocation(root: &Path, folder: &str) -> Invocation {
    installer_invocation_for(Platform::current(), root, folder, std::env::var("SHELL").ok())
}

/// Long enough for a slow disk and a cold `node`; the installers make no
/// network calls.
const INSTALL_TIMEOUT: std::time::Duration = std::time::Duration::from_secs(180);

#[derive(Debug, thiserror::Error)]
pub enum HookInstallError {
    #[error("no app data folder on this computer")]
    NoDataDir,
    #[error("could not write the hook files: {0}")]
    Extract(std::io::Error),
    #[error("could not start the installer: {0}")]
    Spawn(std::io::Error),
    #[error("the installer did not finish in time and was stopped")]
    TimedOut,
    #[error("the installer exited with {status}: {stderr}")]
    Failed { status: String, stderr: String },
}

impl HookInstallError {
    /// Trying again cannot help: the installer refused a settings file that
    /// is not plain JSON (comments, trailing commas) or not an object, and
    /// left it as it was. Every installer words that refusal "Refusing to
    /// touch <file>" (pinned by `installers_word_a_refusal_the_app_can_recognise`).
    pub fn needs_attention(&self) -> bool {
        matches!(self, HookInstallError::Failed { stderr, .. } if stderr.contains(REFUSAL_MARKER))
    }
}

/// What every installer's refusal to edit a settings file starts with.
const REFUSAL_MARKER: &str = "Refusing to touch";

/// Removes `secret` from installer output before it is logged. The installers
/// never print the token, but the log file travels, so this is belt and braces.
pub fn scrub(text: &str, secret: &str) -> String {
    if secret.is_empty() {
        text.to_string()
    } else {
        text.replace(secret, "[redacted]")
    }
}

/// Runs one folder's installer the way [`installer_invocation`] builds it,
/// with a deadline. With `node`, the installer gets `SECOND_BRAIN_NODE` (an
/// absolute path) through its environment, never its command line, so the
/// path needs no quoting for the login shell or PowerShell; it runs with that
/// node and registers it in the hook command. Without, the variable is
/// removed and the installer uses `node` from PATH. `Ok(None)` = timed out.
pub fn run_installer(
    root: &Path,
    folder: &str,
    node: Option<&Path>,
    timeout: std::time::Duration,
) -> std::io::Result<Option<std::process::Output>> {
    installer_invocation(root, folder).run_with(timeout, |cmd| {
        match node {
            Some(node) => cmd.env("SECOND_BRAIN_NODE", node),
            None => cmd.env_remove("SECOND_BRAIN_NODE"),
        };
    })
}

/// Extracts the bundled hooks to the app-owned folder and runs the tool's
/// installer, with the private Node.js when `node` is given. Credentials must
/// already be in the shared config file. Blocking; call it off the UI thread.
/// The runtime is downloaded before this is called, so the lock below is
/// never held for a download.
pub fn install(
    tool: crate::mcp_config::Tool,
    auth_token: &str,
    node: Option<&Path>,
) -> Result<(), HookInstallError> {
    let root = integrations_root().ok_or(HookInstallError::NoDataDir)?;
    // Held through the installer run too, so a second Connect cannot refresh
    // the files under an installer that is reading them.
    let _guard = lock();
    extract_locked(&root).map_err(HookInstallError::Extract)?;
    let output = run_installer(&root, folder_for(tool), node, INSTALL_TIMEOUT)
        .map_err(HookInstallError::Spawn)?
        .ok_or(HookInstallError::TimedOut)?;
    if output.status.success() {
        Ok(())
    } else {
        let stderr = String::from_utf8_lossy(&output.stderr);
        Err(HookInstallError::Failed {
            status: output.status.to_string(),
            stderr: scrub(stderr.trim(), auth_token),
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::cli_config::{Arg, Platform};
    use crate::mcp_config::Tool;

    fn temp_root() -> PathBuf {
        let dir = std::env::temp_dir().join(format!(
            "sb-hooks-test-{}-{:?}-{}",
            std::process::id(),
            std::thread::current().id(),
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        ));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(&dir).unwrap();
        dir.join("integrations")
    }

    #[test]
    fn installers_word_a_refusal_the_app_can_recognise() {
        // Every installer that merges into a settings file says so the same
        // way when the file is not plain JSON; that is how the app tells a
        // permanent refusal from a failure worth retrying.
        let integrations = Path::new(env!("CARGO_MANIFEST_DIR")).join("../../integrations");
        for folder in ["claude-code-hooks", "cursor-hooks", "codex-cli-hooks", "gemini-cli-hooks", "vscode-copilot-hooks"] {
            for script in ["install.sh", "install.ps1"] {
                let text = fs::read_to_string(integrations.join(folder).join(script)).unwrap();
                assert!(text.contains(REFUSAL_MARKER), "{folder}/{script}");
            }
        }
        let refused = HookInstallError::Failed {
            status: "exit status: 1".into(),
            stderr: "Refusing to touch /h/.claude/settings.json: it is not valid JSON (x).".into(),
        };
        assert!(refused.needs_attention());
        let other = HookInstallError::Failed { status: "exit status: 1".into(), stderr: "Error: Node.js is required".into() };
        assert!(!other.needs_attention());
        assert!(!HookInstallError::TimedOut.needs_attention());
    }

    #[test]
    fn extracts_every_installer_and_the_shared_core_as_siblings() {
        let root = temp_root();
        extract(&root).unwrap();
        for tool in [
            Tool::ClaudeCode,
            Tool::Cursor,
            Tool::Codex,
            Tool::OpenCode,
            Tool::Devin,
        ] {
            let dir = root.join(folder_for(tool));
            assert!(dir.join("install.sh").is_file(), "{dir:?} install.sh");
            assert!(dir.join("install.ps1").is_file(), "{dir:?} install.ps1");
        }
        assert!(root.join("agent-hooks-core").join("core.js").is_file());
        assert!(root.join("claude-code-hooks").join("session-start.js").is_file());
        assert!(root.join("claude-code-hooks").join("session-end.js").is_file());
        assert!(root.join("cursor-hooks").join("session-start.js").is_file());
        assert!(root.join("codex-cli-hooks").join("capture-worker.js").is_file());
        assert!(root.join("devin-hooks").join("user-prompt.js").is_file());
        assert!(root.join("opencode-plugin").join("index.js").is_file());
        assert!(root.join("opencode-plugin").join("package.json").is_file());
        // The hooks find the core by a relative path; prove it resolves.
        assert!(root
            .join("claude-code-hooks")
            .join("..")
            .join("agent-hooks-core")
            .join("core.js")
            .is_file());
        // Byte-for-byte what the repo ships.
        assert_eq!(
            fs::read(root.join("agent-hooks-core").join("core.js")).unwrap(),
            fs::read(
                Path::new(env!("CARGO_MANIFEST_DIR"))
                    .join("../../integrations/agent-hooks-core/core.js")
            )
            .unwrap()
        );
    }

    fn names_in(dir: &Path) -> Vec<String> {
        let mut names: Vec<_> = fs::read_dir(dir)
            .unwrap()
            .map(|e| e.unwrap().file_name().to_string_lossy().to_string())
            .collect();
        names.sort();
        names
    }

    fn temp_files_under(dir: &Path) -> Vec<PathBuf> {
        let mut found = Vec::new();
        for entry in fs::read_dir(dir).unwrap() {
            let path = entry.unwrap().path();
            if path.is_dir() {
                found.extend(temp_files_under(&path));
            } else if path.to_string_lossy().contains(TMP_MARK) {
                found.push(path);
            }
        }
        found
    }

    fn assert_complete(root: &Path) {
        for (name, dir) in BUNDLED {
            for file in dir.files() {
                let path = root.join(name).join(file.path().file_name().unwrap());
                assert_eq!(fs::read(&path).unwrap(), file.contents(), "{path:?}");
            }
        }
    }

    #[test]
    fn re_extracting_replaces_the_whole_folder() {
        let root = temp_root();
        extract(&root).unwrap();
        let stale = root.join("claude-code-hooks").join("left-over.js");
        fs::write(&stale, "old").unwrap();
        let stale_dir = root.join("retired-hooks");
        fs::create_dir_all(&stale_dir).unwrap();
        fs::write(stale_dir.join("x.js"), "old").unwrap();
        let edited = root.join("agent-hooks-core").join("core.js");
        fs::write(&edited, "tampered").unwrap();
        extract(&root).unwrap();
        assert!(!stale.exists(), "files from an older version are removed");
        assert!(!stale_dir.exists(), "folders from an older version are removed");
        assert_ne!(fs::read_to_string(&edited).unwrap(), "tampered");
        assert_complete(&root);
        // Nothing is left beside it, and no temp files inside it.
        assert_eq!(names_in(root.parent().unwrap()), vec!["integrations".to_string()]);
        assert!(temp_files_under(&root).is_empty());
    }

    /// The folder a registered hook lives in is never missing, not even for a
    /// moment: a refresh replaces files, never the folder.
    #[test]
    fn a_refresh_never_removes_the_hook_folders() {
        let root = temp_root();
        extract(&root).unwrap();
        let hook = root.join("claude-code-hooks").join("session-start.js");
        let core = root.join("agent-hooks-core").join("core.js");
        let stop = std::sync::Arc::new(std::sync::atomic::AtomicBool::new(false));
        let watcher = {
            let stop = stop.clone();
            let (hook, core) = (hook.clone(), core.clone());
            std::thread::spawn(move || {
                let mut misses = 0;
                while !stop.load(std::sync::atomic::Ordering::Relaxed) {
                    if !hook.is_file() || !core.is_file() {
                        misses += 1;
                    }
                }
                misses
            })
        };
        for _ in 0..20 {
            extract(&root).unwrap();
        }
        stop.store(true, std::sync::atomic::Ordering::Relaxed);
        assert_eq!(watcher.join().unwrap(), 0, "a hook file went missing mid-refresh");
    }

    #[test]
    fn leftovers_from_a_crashed_run_are_swept() {
        let root = temp_root();
        extract(&root).unwrap();
        let parent = root.parent().unwrap();
        // The earlier swap-by-rename layout left these behind on a crash.
        for name in ["integrations.new-123", "integrations.old-456"] {
            fs::create_dir_all(parent.join(name).join("claude-code-hooks")).unwrap();
        }
        let orphan = root
            .join("cursor-hooks")
            .join(format!(".session-start.js{TMP_MARK}999-0"));
        fs::write(&orphan, "half written").unwrap();
        // A sibling that is not ours is left alone.
        fs::write(parent.join("integrations-notes.txt"), "mine").unwrap();
        extract(&root).unwrap();
        assert_eq!(
            names_in(parent),
            vec!["integrations".to_string(), "integrations-notes.txt".to_string()]
        );
        assert!(temp_files_under(&root).is_empty());
    }

    #[test]
    fn a_failed_refresh_keeps_the_previous_install_and_leaves_no_temp_files() {
        let root = temp_root();
        extract(&root).unwrap();
        let hook = root.join("claude-code-hooks").join("session-start.js");
        fs::write(&hook, "previous version").unwrap();
        // A file where a folder belongs makes staging fail part way.
        let blocker = root.join("opencode-plugin");
        fs::remove_dir_all(&blocker).unwrap();
        fs::write(&blocker, "not a folder").unwrap();
        assert!(extract(&root).is_err());
        assert_eq!(fs::read_to_string(&hook).unwrap(), "previous version");
        assert!(temp_files_under(&root).is_empty());
    }

    #[test]
    fn a_refused_rename_falls_back_to_overwriting_in_place() {
        let root = temp_root();
        fs::create_dir_all(&root).unwrap();
        let dest = root.join("core.js");
        fs::write(&dest, "old").unwrap();
        let tmp = root.join(format!(".core.js{TMP_MARK}1-1"));
        fs::write(&tmp, "new").unwrap();
        // What Windows does when another process has the file open.
        let refuse = |_: &Path, _: &Path| -> std::io::Result<()> {
            Err(std::io::Error::new(std::io::ErrorKind::PermissionDenied, "in use"))
        };
        commit_file(&tmp, &dest, refuse).unwrap();
        assert_eq!(fs::read_to_string(&dest).unwrap(), "new");
        assert!(!tmp.exists());
    }

    #[test]
    fn concurrent_refreshes_are_serialized() {
        let root = temp_root();
        let workers: Vec<_> = (0..2)
            .map(|_| {
                let root = root.clone();
                std::thread::spawn(move || {
                    for _ in 0..8 {
                        extract(&root).unwrap();
                    }
                })
            })
            .collect();
        for w in workers {
            w.join().unwrap();
        }
        assert_complete(&root);
        assert!(temp_files_under(&root).is_empty());
        assert_eq!(names_in(root.parent().unwrap()), vec!["integrations".to_string()]);
    }

    #[test]
    fn temp_names_are_unique_within_a_process() {
        let a = unique_tag();
        let b = unique_tag();
        assert_ne!(a, b);
        assert!(a.starts_with(&std::process::id().to_string()));
    }

    #[test]
    fn root_lives_in_the_app_data_folder() {
        let root = integrations_root().unwrap();
        assert!(root.ends_with(Path::new(APP_IDENTIFIER).join("integrations")));
        assert!(root.starts_with(dirs::data_dir().unwrap()));
    }

    #[test]
    fn installer_script_runs_the_platform_installer_without_credentials() {
        let root = PathBuf::from("/data/My Apps/integrations");
        let script = installer_script(&root, "cursor-hooks");
        // The path is built with the platform's own separator (`\` on Windows,
        // where this POSIX line is never used), so compare against that.
        let installer = root.join("cursor-hooks").join("install.sh").display().to_string();
        assert_eq!(script, format!("bash '{installer}'"));
        // No arguments after the script: the installer reuses config.json.
        assert!(!script.contains("http"));
        assert!(!script.to_lowercase().contains("token"));
    }

    #[cfg(not(windows))]
    #[test]
    fn the_private_node_reaches_the_installer_through_its_environment() {
        let root = temp_root();
        let folder = root.join("fake-hooks");
        fs::create_dir_all(&folder).unwrap();
        fs::write(
            folder.join("install.sh"),
            "printf '%s' \"${SECOND_BRAIN_NODE-unset}\" > \"$(dirname \"$0\")/seen\"\n",
        )
        .unwrap();
        let node = PathBuf::from("/data/Application Support/runtime/node-v1/bin/node");
        let out = run_installer(&root, "fake-hooks", Some(&node), INSTALL_TIMEOUT).unwrap().unwrap();
        assert!(out.status.success(), "{}", String::from_utf8_lossy(&out.stderr));
        assert_eq!(fs::read_to_string(folder.join("seen")).unwrap(), node.display().to_string());
        // Never on the command line.
        assert!(!installer_script(&root, "fake-hooks").contains("SECOND_BRAIN_NODE"));
        // Without a private node the variable is absent, even if the app had one.
        let out = run_installer(&root, "fake-hooks", None, INSTALL_TIMEOUT).unwrap().unwrap();
        assert!(out.status.success());
        assert_eq!(fs::read_to_string(folder.join("seen")).unwrap(), "unset");
    }

    #[test]
    fn unix_installer_goes_through_the_login_shell() {
        let root = PathBuf::from("/data/My Apps/integrations");
        let inv = installer_invocation_for(Platform::Unix, &root, "cursor-hooks", Some("/bin/zsh".into()));
        assert_eq!(inv.program, "/bin/zsh");
        let installer = root.join("cursor-hooks").join("install.sh").display().to_string();
        assert_eq!(
            inv.args,
            vec![
                Arg::Plain("-lc".into()),
                Arg::Plain(format!("bash '{installer}'")),
            ]
        );
    }

    /// PowerShell is started directly with one argument per word, never
    /// through cmd, whose quoting the script path would not survive.
    #[test]
    fn windows_installer_runs_powershell_directly() {
        let root = PathBuf::from(r"C:\Users\Ada Q\AppData\Roaming\com.secondbrain.desktop\integrations");
        let inv = installer_invocation_for(Platform::Windows, &root, "cursor-hooks", None);
        assert_eq!(inv.program, "powershell.exe");
        let script = root.join("cursor-hooks").join("install.ps1").display().to_string();
        assert_eq!(
            inv.args,
            ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-File", script.as_str()]
                .iter()
                .map(|a| Arg::Plain(a.to_string()))
                .collect::<Vec<_>>()
        );
        assert!(!inv.program.contains("cmd"));
    }

    #[test]
    fn scrub_removes_the_token() {
        assert_eq!(scrub("bad tok-123 here", "tok-123"), "bad [redacted] here");
        assert_eq!(scrub("nothing", ""), "nothing");
    }

    /// End to end on a throwaway HOME: extract, write credentials the way the
    /// app does, then run every bundled installer with no arguments. Needs
    /// `node` and `bash` on PATH, so it is opt-in:
    /// `cargo test hook_install::tests::e2e -- --ignored`.
    #[cfg(not(windows))]
    #[test]
    #[ignore]
    fn e2e_every_installer_runs_against_a_temp_home() {
        let root = temp_root();
        let home = root.parent().unwrap().join("home");
        fs::create_dir_all(&home).unwrap();
        extract(&root).unwrap();
        let token = "e2e-secret-token-value";
        cli_config::write_config(&home, "https://brain.example.workers.dev", token).unwrap();
        for tool in [Tool::ClaudeCode, Tool::Cursor, Tool::Codex, Tool::OpenCode, Tool::Devin] {
            let script = installer_script(&root, folder_for(tool));
            assert!(!script.contains(token));
            let out = std::process::Command::new("bash")
                .args(["-c", &script])
                .env("HOME", &home)
                .env_remove("XDG_CONFIG_HOME")
                .env_remove("CODEX_HOME")
                .env_remove("OPENCODE_CONFIG_DIR")
                .env_remove("CLAUDE_SETTINGS_FILE")
                .stdin(std::process::Stdio::null())
                .output()
                .unwrap();
            let stdout = String::from_utf8_lossy(&out.stdout);
            let stderr = String::from_utf8_lossy(&out.stderr);
            eprintln!("--- {tool:?}\n{stdout}{stderr}");
            assert!(out.status.success(), "{tool:?} installer failed");
            assert!(!stdout.contains(token) && !stderr.contains(token));
        }
        let claude = fs::read_to_string(home.join(".claude/settings.json")).unwrap();
        assert!(claude.contains(&root.join("claude-code-hooks/session-start.js").display().to_string()));
        let link = home.join(".config/opencode/plugins/second-brain");
        assert_eq!(
            fs::canonicalize(&link).unwrap(),
            fs::canonicalize(root.join("opencode-plugin")).unwrap()
        );
        // A refresh keeps every registered path valid.
        extract(&root).unwrap();
        assert!(link.join("index.js").is_file());
        assert!(root.join("claude-code-hooks/session-start.js").is_file());
    }
}
