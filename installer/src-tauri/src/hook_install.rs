//! Installs the session hooks (recall at session start, capture at session end)
//! for a local AI tool, without a cloned repo or a terminal.
//!
//! The hook folders from `integrations/` are embedded in this binary. On
//! Connect they are written to a stable, app-owned folder, and that folder's
//! own `install.sh` / `install.ps1` runs exactly as a person would run it from
//! a checkout. Every installer registers hook commands that point at the folder
//! it lives in, so the folder path never changes between app versions; each
//! Connect replaces its contents so an app update refreshes the hooks.
//!
//! Credentials never travel on a command line. The caller writes
//! `~/.config/second-brain/config.json` first (`cli_config::write_config`), and
//! the installer runs with no arguments, which makes it reuse that file.

use crate::cli_config;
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
const APP_IDENTIFIER: &str = "com.secondbrain.desktop";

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

fn write_dir(dir: &Dir<'_>, dest: &Path) -> std::io::Result<()> {
    fs::create_dir_all(dest)?;
    for file in dir.files() {
        let name = file.path().file_name().expect("embedded file has a name");
        fs::write(dest.join(name), file.contents())?;
    }
    for sub in dir.dirs() {
        let name = sub.path().file_name().expect("embedded dir has a name");
        write_dir(sub, &dest.join(name))?;
    }
    Ok(())
}

/// Writes every bundled folder under `root`, replacing whatever was there.
///
/// The new tree is written beside the old one and swapped in by rename, so a
/// hook that fires mid-refresh sees either the old files or the new ones, and a
/// failed write leaves the previous install working.
pub fn extract(root: &Path) -> std::io::Result<()> {
    let parent = root.parent().unwrap_or(root);
    fs::create_dir_all(parent)?;
    let stem = root
        .file_name()
        .and_then(|n| n.to_str())
        .unwrap_or("integrations");
    let staging = parent.join(format!("{stem}.new-{}", std::process::id()));
    let retired = parent.join(format!("{stem}.old-{}", std::process::id()));
    let _ = fs::remove_dir_all(&staging);
    let _ = fs::remove_dir_all(&retired);

    let written = BUNDLED
        .iter()
        .try_for_each(|(name, dir)| write_dir(dir, &staging.join(name)));
    if let Err(e) = written {
        let _ = fs::remove_dir_all(&staging);
        return Err(e);
    }

    if root.exists() {
        fs::rename(root, &retired)?;
    }
    if let Err(e) = fs::rename(&staging, root) {
        // Put the previous install back rather than leave nothing behind.
        let _ = fs::rename(&retired, root);
        let _ = fs::remove_dir_all(&staging);
        return Err(e);
    }
    let _ = fs::remove_dir_all(&retired);
    Ok(())
}

/// The shell script that runs one folder's installer with no arguments. Goes
/// through `cli_config::login_shell_output`, so `node` resolves the way it does
/// in the user's terminal. No credential is ever part of it.
pub fn installer_script(root: &Path, folder: &str) -> String {
    let dir = root.join(folder);
    #[cfg(windows)]
    {
        format!(
            "powershell -NoProfile -NonInteractive -ExecutionPolicy Bypass -File {}",
            cli_config::shell_quote(&dir.join("install.ps1").display().to_string())
        )
    }
    #[cfg(not(windows))]
    {
        format!(
            "bash {}",
            cli_config::shell_quote(&dir.join("install.sh").display().to_string())
        )
    }
}

#[derive(Debug, thiserror::Error)]
pub enum HookInstallError {
    #[error("no app data folder on this computer")]
    NoDataDir,
    #[error("could not write the hook files: {0}")]
    Extract(std::io::Error),
    #[error("could not start the installer: {0}")]
    Spawn(std::io::Error),
    #[error("the installer exited with {status}: {stderr}")]
    Failed { status: String, stderr: String },
}

/// Removes `secret` from installer output before it is logged. The installers
/// never print the token, but the log file travels, so this is belt and braces.
pub fn scrub(text: &str, secret: &str) -> String {
    if secret.is_empty() {
        text.to_string()
    } else {
        text.replace(secret, "[redacted]")
    }
}

/// Extracts the bundled hooks to the app-owned folder and runs the tool's
/// installer. Credentials must already be in the shared config file. Blocking;
/// call it off the UI thread.
pub fn install(tool: crate::mcp_config::Tool, auth_token: &str) -> Result<(), HookInstallError> {
    let root = integrations_root().ok_or(HookInstallError::NoDataDir)?;
    extract(&root).map_err(HookInstallError::Extract)?;
    let output = cli_config::login_shell_output(&installer_script(&root, folder_for(tool)))
        .map_err(HookInstallError::Spawn)?;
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

    #[test]
    fn re_extracting_replaces_the_whole_folder() {
        let root = temp_root();
        extract(&root).unwrap();
        let stale = root.join("claude-code-hooks").join("left-over.js");
        fs::write(&stale, "old").unwrap();
        let edited = root.join("agent-hooks-core").join("core.js");
        fs::write(&edited, "tampered").unwrap();
        extract(&root).unwrap();
        assert!(!stale.exists(), "files from an older version are removed");
        assert_ne!(fs::read_to_string(&edited).unwrap(), "tampered");
        // No staging or retired copies are left beside it.
        let leftovers: Vec<_> = fs::read_dir(root.parent().unwrap())
            .unwrap()
            .map(|e| e.unwrap().file_name().to_string_lossy().to_string())
            .collect();
        assert_eq!(leftovers, vec!["integrations".to_string()]);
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
        #[cfg(not(windows))]
        assert_eq!(
            script,
            "bash '/data/My Apps/integrations/cursor-hooks/install.sh'"
        );
        #[cfg(windows)]
        {
            assert!(script.starts_with("powershell -NoProfile -NonInteractive -ExecutionPolicy Bypass -File \""));
            assert!(script.ends_with("install.ps1\""));
        }
        // No arguments after the script: the installer reuses config.json.
        assert!(!script.contains("http"));
        assert!(!script.to_lowercase().contains("token"));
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
