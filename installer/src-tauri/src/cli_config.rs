//! Sets up the Second Brain CLI (`brain`) on this computer.
//!
//! Two independent parts:
//!   * write `~/.config/second-brain/config.json` — the same Worker URL + auth
//!     token the app already holds, so `brain` works the moment it's installed.
//!     Existing keys are preserved. This is a plain file write and always works.
//!   * detect / install the npm package. GUI apps on macOS launch with a bare
//!     PATH (`/usr/bin:/bin:…`), so npm, Homebrew, nvm, and Volta are invisible
//!     to a direct `Command::new("npm")`. Both are resolved through the user's
//!     login shell, which loads their real PATH.

use serde_json::{Map, Value};
use std::fs;
use std::path::{Path, PathBuf};
use std::process::Command;

/// The npm package that provides the `brain` command. Not `second-brain-cli`:
/// that name on npm is an unrelated package from another author, and installing
/// it gives no `brain` command. test/unit/cli-package-name.test.ts pins this.
pub const CLI_PACKAGE: &str = "second-brain-cf-cli";

/// The CLI reads this file: `{ "workerUrl": …, "authToken": … }`.
pub fn config_path(home: &Path) -> PathBuf {
    home.join(".config").join("second-brain").join("config.json")
}

#[derive(Debug, thiserror::Error)]
pub enum CliConfigError {
    #[error("could not read the CLI config file: {0}")]
    Io(#[from] std::io::Error),
    #[error("the CLI config file contains something unexpected")]
    Malformed,
}

impl From<serde_json::Error> for CliConfigError {
    fn from(_: serde_json::Error) -> Self {
        CliConfigError::Malformed
    }
}

/// Writes `workerUrl` + `authToken` into the CLI config, preserving any other
/// keys already present (the CLI may store defaults there). Creates the file
/// and parent directory when missing.
pub fn write_config(
    home: &Path,
    worker_url: &str,
    auth_token: &str,
) -> Result<PathBuf, CliConfigError> {
    let path = config_path(home);

    let mut root: Value = match fs::read_to_string(&path) {
        Ok(text) if !text.trim().is_empty() => {
            serde_json::from_str(&text).map_err(|_| CliConfigError::Malformed)?
        }
        _ => Value::Object(Map::new()),
    };
    let obj = root.as_object_mut().ok_or(CliConfigError::Malformed)?;
    obj.insert("workerUrl".to_string(), Value::String(worker_url.to_string()));
    obj.insert("authToken".to_string(), Value::String(auth_token.to_string()));

    if let Some(parent) = path.parent() {
        fs::create_dir_all(parent)?;
    }
    write_owner_only(&path, (serde_json::to_string_pretty(&root)? + "\n").as_bytes())?;
    Ok(path)
}

/// Creates a new file that only its owner can read, failing if it exists. On
/// unix the mode is part of the create call itself, so there is no moment when
/// the file exists with wider permissions.
pub(crate) fn create_owner_only(path: &Path) -> std::io::Result<fs::File> {
    let mut options = fs::OpenOptions::new();
    options.write(true).create_new(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options.mode(0o600);
    }
    options.open(path)
}

/// Replaces `path` with `contents` through an owner-only temp file in the same
/// folder, renamed into place. The file holds the brain's bearer token, and the
/// session hooks read it too, so it is never world-readable, not even briefly:
/// matching what integrations/*/install.sh write. On any failure the temp file
/// is removed and the previous file, if any, is left as it was.
pub(crate) fn write_owner_only(path: &Path, contents: &[u8]) -> std::io::Result<()> {
    use std::io::Write;
    let name = path.file_name().and_then(|n| n.to_str()).unwrap_or("config.json");
    let tmp = path.with_file_name(format!(
        ".{name}.tmp-{}-{}",
        std::process::id(),
        TMP_COUNTER.fetch_add(1, std::sync::atomic::Ordering::Relaxed)
    ));
    let result = (|| {
        let mut file = create_owner_only(&tmp)?;
        file.write_all(contents)?;
        file.sync_all()?;
        drop(file);
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            // umask can only remove bits, so this is a check, not a fix-up.
            let mode = fs::metadata(&tmp)?.permissions().mode() & 0o777;
            if mode & 0o077 != 0 {
                return Err(std::io::Error::new(
                    std::io::ErrorKind::PermissionDenied,
                    "could not make the credentials file owner-only",
                ));
            }
        }
        fs::rename(&tmp, path)
    })();
    if result.is_err() {
        let _ = fs::remove_file(&tmp);
    }
    result
}

static TMP_COUNTER: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(0);

// ── npm / brain resolution ────────────────────────────────────────────────

/// Runs a short probe/command through the user's login shell so it inherits
/// their real PATH. Returns the process output, or an IO error if the shell
/// itself couldn't be launched.
pub(crate) fn login_shell_output(script: &str) -> std::io::Result<std::process::Output> {
    login_shell_command(script).output()
}

fn login_shell_command(script: &str) -> Command {
    #[cfg(windows)]
    {
        let mut cmd = Command::new("cmd");
        cmd.args(["/C", script]);
        cmd
    }
    #[cfg(not(windows))]
    {
        let shell = std::env::var("SHELL").unwrap_or_else(|_| "/bin/bash".to_string());
        let mut cmd = Command::new(shell);
        cmd.args(["-lc", script]);
        cmd
    }
}

/// [`login_shell_output`] with a deadline. Returns `Ok(None)` when the command
/// was still running at `timeout` and has been stopped. Stdin is closed, so a
/// command that would prompt fails instead of waiting for input that cannot come.
pub(crate) fn login_shell_output_timeout(
    script: &str,
    timeout: std::time::Duration,
) -> std::io::Result<Option<std::process::Output>> {
    use std::process::Stdio;
    let child = login_shell_command(script)
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()?;
    let pid = child.id();
    let (tx, rx) = std::sync::mpsc::channel();
    std::thread::spawn(move || {
        let _ = tx.send(child.wait_with_output());
    });
    match rx.recv_timeout(timeout) {
        Ok(result) => result.map(Some),
        Err(_) => {
            #[cfg(windows)]
            let _ = Command::new("taskkill")
                .args(["/PID", &pid.to_string(), "/T", "/F"])
                .output();
            #[cfg(not(windows))]
            let _ = Command::new("kill").arg(pid.to_string()).output();
            Ok(None)
        }
    }
}

pub(crate) fn resolves(command: &str) -> bool {
    #[cfg(windows)]
    let probe = format!("where {command}");
    #[cfg(not(windows))]
    let probe = format!("command -v {command}");
    login_shell_output(&probe)
        .map(|o| o.status.success())
        .unwrap_or(false)
}

/// `brain` resolvable in the user's shell → the CLI is already installed.
pub fn cli_installed() -> bool {
    resolves("brain")
}

/// `npm` resolvable → we can offer to install the CLI for them.
pub fn npm_available() -> bool {
    resolves("npm")
}

/// `node` resolvable → the session hooks can run (every hook is a Node script).
pub fn node_available() -> bool {
    resolves("node")
}

/// Quotes one argument for the login shell the app runs commands through: a
/// POSIX single-quoted string, or a double-quoted one for `cmd` on Windows.
/// Only used for paths and URLs the app itself produced, never for secrets.
pub(crate) fn shell_quote(arg: &str) -> String {
    #[cfg(windows)]
    {
        format!("\"{}\"", arg.replace('"', ""))
    }
    #[cfg(not(windows))]
    {
        format!("'{}'", arg.replace('\'', r"'\''"))
    }
}

/// Installs the CLI globally via npm. Returns npm's stdout on success, or an
/// error string suitable for showing the user (they can always run it by hand).
/// Blocking; callers should run it off the UI thread.
pub fn install() -> Result<String, String> {
    let output = login_shell_output(&format!("npm install -g {CLI_PACKAGE}"))
        .map_err(|e| format!("Couldn't start the install: {e}"))?;
    if output.status.success() {
        // npm exiting 0 is not proof: report success only once `brain` resolves,
        // which is the same check that decides "already installed" next launch.
        if !cli_installed() {
            return Err(format!(
                "npm finished, but the `brain` command isn't available yet. Open a new terminal, or run: npm i -g {CLI_PACKAGE}"
            ));
        }
        Ok(String::from_utf8_lossy(&output.stdout).trim().to_string())
    } else {
        let stderr = String::from_utf8_lossy(&output.stderr);
        Err(if stderr.trim().is_empty() {
            "The install didn't finish. You can run it yourself in a terminal.".to_string()
        } else {
            stderr.trim().to_string()
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn temp_home() -> PathBuf {
        let dir = std::env::temp_dir().join(format!(
            "sb-cli-test-{}-{:?}",
            std::process::id(),
            std::thread::current().id()
        ));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(&dir).unwrap();
        dir
    }

    const URL: &str = "https://second-brain.demo.workers.dev";
    const TOKEN: &str = "hunter2hunter2";

    #[test]
    fn installs_our_cli_package() {
        assert_eq!(CLI_PACKAGE, "second-brain-cf-cli");
    }

    #[test]
    fn writes_fresh_config_with_both_keys() {
        let home = temp_home();
        let path = write_config(&home, URL, TOKEN).unwrap();
        assert_eq!(
            path,
            home.join(".config").join("second-brain").join("config.json")
        );
        let parsed: Value = serde_json::from_str(&fs::read_to_string(&path).unwrap()).unwrap();
        assert_eq!(parsed["workerUrl"], URL);
        assert_eq!(parsed["authToken"], TOKEN);
    }

    #[test]
    fn preserves_other_keys_and_refreshes_stale_values() {
        let home = temp_home();
        let path = config_path(&home);
        fs::create_dir_all(path.parent().unwrap()).unwrap();
        fs::write(
            &path,
            r#"{"workerUrl":"https://old.workers.dev","authToken":"old","defaultTags":["work"]}"#,
        )
        .unwrap();
        write_config(&home, URL, TOKEN).unwrap();
        let parsed: Value = serde_json::from_str(&fs::read_to_string(&path).unwrap()).unwrap();
        assert_eq!(parsed["workerUrl"], URL);
        assert_eq!(parsed["authToken"], TOKEN);
        assert_eq!(parsed["defaultTags"][0], "work");
    }

    #[cfg(unix)]
    #[test]
    fn config_file_is_owner_only() {
        use std::os::unix::fs::PermissionsExt;
        let home = temp_home();
        let path = write_config(&home, URL, TOKEN).unwrap();
        let mode = fs::metadata(&path).unwrap().permissions().mode() & 0o777;
        assert_eq!(mode, 0o600);
    }

    #[cfg(unix)]
    #[test]
    fn credentials_file_is_owner_only_from_the_moment_it_exists() {
        use std::os::unix::fs::PermissionsExt;
        let home = temp_home();
        let path = home.join("fresh.json");
        // Still open and empty: the mode came with the create call.
        let file = create_owner_only(&path).unwrap();
        let mode = file.metadata().unwrap().permissions().mode() & 0o777;
        assert_eq!(mode, 0o600);
        drop(file);
        // Never reuses an existing file, whose mode it would inherit.
        assert!(create_owner_only(&path).is_err());
    }

    #[cfg(unix)]
    #[test]
    fn rewriting_a_world_readable_config_leaves_it_owner_only() {
        use std::os::unix::fs::PermissionsExt;
        let home = temp_home();
        let path = config_path(&home);
        fs::create_dir_all(path.parent().unwrap()).unwrap();
        fs::write(&path, r#"{"defaultTags":["work"]}"#).unwrap();
        fs::set_permissions(&path, fs::Permissions::from_mode(0o644)).unwrap();
        write_config(&home, URL, TOKEN).unwrap();
        let mode = fs::metadata(&path).unwrap().permissions().mode() & 0o777;
        assert_eq!(mode, 0o600);
        // No temp file is left beside it.
        let names: Vec<_> = fs::read_dir(path.parent().unwrap())
            .unwrap()
            .map(|e| e.unwrap().file_name().to_string_lossy().to_string())
            .collect();
        assert_eq!(names, vec!["config.json".to_string()]);
    }

    #[cfg(unix)]
    #[test]
    fn a_failed_write_leaves_no_temp_file_and_the_old_config() {
        let home = temp_home();
        let path = config_path(&home);
        // The target is a folder, so the final rename fails.
        fs::create_dir_all(&path).unwrap();
        assert!(write_owner_only(&path, b"{}").is_err());
        let names: Vec<_> = fs::read_dir(path.parent().unwrap())
            .unwrap()
            .map(|e| e.unwrap().file_name().to_string_lossy().to_string())
            .collect();
        assert_eq!(names, vec!["config.json".to_string()]);
        assert!(path.is_dir());
    }

    #[cfg(not(windows))]
    #[test]
    fn timeout_stops_a_command_that_runs_too_long() {
        let fast = login_shell_output_timeout("echo hi", std::time::Duration::from_secs(20))
            .unwrap()
            .expect("finished in time");
        assert!(String::from_utf8_lossy(&fast.stdout).contains("hi"));
        let start = std::time::Instant::now();
        let slow = login_shell_output_timeout("exec sleep 30", std::time::Duration::from_millis(500)).unwrap();
        assert!(slow.is_none());
        assert!(start.elapsed() < std::time::Duration::from_secs(10));
    }

    #[cfg(not(windows))]
    #[test]
    fn shell_quote_survives_single_quotes() {
        assert_eq!(shell_quote("/a b/c"), "'/a b/c'");
        assert_eq!(shell_quote("it's"), r"'it'\''s'");
    }

    #[test]
    fn malformed_config_is_not_clobbered() {
        let home = temp_home();
        let path = config_path(&home);
        fs::create_dir_all(path.parent().unwrap()).unwrap();
        fs::write(&path, "not json at all {{{").unwrap();
        let err = write_config(&home, URL, TOKEN).unwrap_err();
        assert!(matches!(err, CliConfigError::Malformed));
        assert_eq!(
            fs::read_to_string(&path).unwrap(),
            "not json at all {{{",
            "the original file must be left untouched"
        );
    }
}
