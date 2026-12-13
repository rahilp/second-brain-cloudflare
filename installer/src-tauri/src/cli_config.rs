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
    /// Writing the file (or its folder) failed. Trying again may work.
    #[error("could not write the CLI config file: {0}")]
    Io(#[from] std::io::Error),
    /// The file is there but cannot be read (no permission, not text). It is
    /// left alone, and nothing about trying again changes that.
    #[error("could not read the CLI config file: {0}")]
    Unreadable(std::io::Error),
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

    let mut root: Value = match read_config_text(&path)? {
        Some(text) => serde_json::from_str(&text).map_err(|_| CliConfigError::Malformed)?,
        None => Value::Object(Map::new()),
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

/// What [`write_config_for_hooks`] did.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum SharedConfig {
    Written,
    /// The file belongs to a different Second Brain and was left as it was.
    OtherBrain,
}

/// Two Worker addresses name the same brain. Case and trailing slashes are
/// spelling, not identity.
pub fn same_worker(a: &str, b: &str) -> bool {
    a.trim_end_matches('/').eq_ignore_ascii_case(b.trim_end_matches('/'))
}

/// [`write_config`] for the session hooks. The file is shared by the CLI and
/// every tool's hooks, so a Connect only writes it when it is missing, names
/// no brain, or already names this one. One that points at a different brain
/// is left alone: repointing it would quietly move everything else on this
/// computer to this brain. (The CLI row asks first instead: see
/// [`write_config_for_cli`].)
pub fn write_config_for_hooks(
    home: &Path,
    worker_url: &str,
    auth_token: &str,
) -> Result<SharedConfig, CliConfigError> {
    if names_other_brain(home, worker_url)? {
        return Ok(SharedConfig::OtherBrain);
    }
    write_config(home, worker_url, auth_token).map(|_| SharedConfig::Written)
}

/// The config file's text: `None` when it is not there or is blank, an error
/// when it is there but cannot be read (no permission, not UTF-8). Callers
/// never treat "could not read" as "empty": a file that could not be read is
/// not one to write over.
fn read_config_text(path: &Path) -> Result<Option<String>, CliConfigError> {
    match fs::read_to_string(path) {
        Ok(text) if text.trim().is_empty() => Ok(None),
        Ok(text) => Ok(Some(text)),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(None),
        Err(e) => Err(CliConfigError::Unreadable(e)),
    }
}

/// The Worker URL the shared config file names, if it names one. Missing,
/// empty, or naming no brain is `None`; unreadable or malformed is an error.
fn existing_worker_url(home: &Path) -> Result<Option<String>, CliConfigError> {
    let existing = match read_config_text(&config_path(home))? {
        Some(text) => {
            let root: Value = serde_json::from_str(&text).map_err(|_| CliConfigError::Malformed)?;
            root.get("workerUrl").and_then(Value::as_str).map(str::to_string)
        }
        None => None,
    };
    Ok(existing.filter(|url| !url.trim().is_empty()))
}

/// The shared config file names a brain other than `worker_url`. Missing,
/// empty, or naming no brain is `false`. Read-only, so a Connect can find out
/// before doing anything else on the hooks' behalf.
pub fn names_other_brain(home: &Path, worker_url: &str) -> Result<bool, CliConfigError> {
    Ok(matches!(existing_worker_url(home)?, Some(url) if !same_worker(&url, worker_url)))
}

/// What [`write_config_for_cli`] did.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum CliWrite {
    Written(PathBuf),
    /// The file names a different Second Brain and was left as it was. Carries
    /// that brain's host only (for the confirmation), never its token.
    OtherBrain { host: String },
}

/// The host of a Worker address, for showing to a person: no scheme, path,
/// port, or credentials. Falls back to the trimmed text when it is not a URL.
pub fn worker_host(worker_url: &str) -> String {
    let trimmed = worker_url.trim();
    url::Url::parse(trimmed)
        .ok()
        .and_then(|u| u.host_str().map(str::to_string))
        .unwrap_or_else(|| trimmed.trim_end_matches('/').to_string())
}

/// [`write_config`] for the CLI row. Pointing the CLI at this brain is that
/// button's job, but the file is shared with every tool's session hooks, so a
/// file that names a different brain is only repointed when `force` says the
/// person chose to. Otherwise nothing is written and the other brain's host is
/// returned so the app can ask.
pub fn write_config_for_cli(
    home: &Path,
    worker_url: &str,
    auth_token: &str,
    force: bool,
) -> Result<CliWrite, CliConfigError> {
    if !force {
        if let Some(existing) = existing_worker_url(home)? {
            if !same_worker(&existing, worker_url) {
                return Ok(CliWrite::OtherBrain { host: worker_host(&existing) });
            }
        }
    }
    write_config(home, worker_url, auth_token).map(CliWrite::Written)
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
/// folder, renamed into place (see [`crate::atomic_file`]). The file holds the
/// brain's bearer token, and the session hooks read it too, so it is never
/// world-readable, not even briefly: matching what integrations/*/install.sh
/// write. A symlink at `path` is followed, so a config someone keeps in a
/// dotfiles repository stays a link. On any failure the temp file is removed
/// and the previous file, if any, is left as it was.
pub(crate) fn write_owner_only(path: &Path, contents: &[u8]) -> std::io::Result<()> {
    crate::atomic_file::write_atomic(path, contents, crate::atomic_file::Permissions::OwnerOnly)
}

// ── Running commands ──────────────────────────────────────────────────────

/// Which OS a command line is built for. Building is kept apart from running
/// so the Windows command lines are unit-tested on every platform.
// Each variant is constructed only on its own platform's build (and in tests
// on every platform), so dead-code analysis always sees one side unused.
#[allow(dead_code)]
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Platform {
    Windows,
    Unix,
}

impl Platform {
    pub fn current() -> Self {
        #[cfg(windows)]
        {
            Platform::Windows
        }
        #[cfg(not(windows))]
        {
            Platform::Unix
        }
    }
}

/// One argument of an [`Invocation`].
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Arg {
    /// Quoted by the standard library as one argument.
    Plain(String),
    /// Put on the Windows command line exactly as written
    /// (`CommandExt::raw_arg`). `cmd.exe` does not parse the `\"` escapes the
    /// standard quoting produces, so its script must reach it verbatim. On
    /// other platforms this is the same as `Plain`.
    Verbatim(String),
}

/// A program and its arguments, built without running anything.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Invocation {
    pub program: String,
    pub args: Vec<Arg>,
}

/// Output kept per stream. Anything past it is read and dropped, so a chatty
/// command can neither fill memory nor stall on a full pipe.
const OUTPUT_LIMIT: usize = 1 << 20;
/// How long to keep reading output after the command exits, for a background
/// process it left behind that still holds the pipes.
const PIPE_GRACE: std::time::Duration = std::time::Duration::from_secs(2);
/// Between SIGTERM and SIGKILL on a timeout.
#[cfg(unix)]
const TERM_GRACE: std::time::Duration = std::time::Duration::from_millis(1500);
/// The cap for commands that have no deadline of their own (an npm install).
const DEFAULT_TIMEOUT: std::time::Duration = std::time::Duration::from_secs(15 * 60);

impl Invocation {
    pub fn command(&self) -> Command {
        let mut cmd = Command::new(&self.program);
        for arg in &self.args {
            match arg {
                Arg::Plain(a) => {
                    cmd.arg(a);
                }
                Arg::Verbatim(a) => {
                    #[cfg(windows)]
                    {
                        use std::os::windows::process::CommandExt;
                        cmd.raw_arg(a);
                    }
                    #[cfg(not(windows))]
                    cmd.arg(a);
                }
            }
        }
        cmd
    }

    /// Runs with stdin closed (a prompt fails instead of waiting for input
    /// that cannot come) and a deadline. Returns `Ok(None)` when the deadline
    /// passed; by then the command and everything it started has been stopped.
    ///
    /// The command runs in its own process group (unix) so a timeout reaches
    /// the shell's children too: SIGTERM to the group, then SIGKILL after a
    /// short grace for anything that ignored it. On Windows the process tree
    /// is killed. Output is read on separate threads with a size bound, and a
    /// background process that keeps the pipes open after the command exits
    /// delays the result by at most a couple of seconds.
    pub fn run(&self, timeout: std::time::Duration) -> std::io::Result<Option<std::process::Output>> {
        self.run_with(timeout, |_| {})
    }

    /// [`Invocation::run`], after `configure` adjusts the command. Meant for
    /// the environment: a value passed this way never becomes part of a
    /// command line, so no shell or `cmd.exe` quoting is involved.
    pub fn run_with(
        &self,
        timeout: std::time::Duration,
        configure: impl FnOnce(&mut Command),
    ) -> std::io::Result<Option<std::process::Output>> {
        use std::process::Stdio;
        use std::time::Instant;
        let mut cmd = self.command();
        configure(&mut cmd);
        cmd.stdin(Stdio::null()).stdout(Stdio::piped()).stderr(Stdio::piped());
        #[cfg(unix)]
        {
            use std::os::unix::process::CommandExt;
            cmd.process_group(0);
        }
        #[cfg(windows)]
        {
            use std::os::windows::process::CommandExt;
            const CREATE_NO_WINDOW: u32 = 0x0800_0000;
            cmd.creation_flags(CREATE_NO_WINDOW);
        }
        let mut child = cmd.spawn()?;
        let stdout = Capture::start(child.stdout.take());
        let stderr = Capture::start(child.stderr.take());

        let deadline = Instant::now() + timeout;
        let status = loop {
            if let Some(status) = child.try_wait()? {
                break Some(status);
            }
            let now = Instant::now();
            if now >= deadline {
                break None;
            }
            std::thread::sleep((deadline - now).min(std::time::Duration::from_millis(20)));
        };
        let Some(status) = status else {
            kill_tree(&mut child);
            return Ok(None);
        };
        let until = Instant::now() + PIPE_GRACE;
        Ok(Some(std::process::Output {
            status,
            stdout: stdout.finish(until),
            stderr: stderr.finish(until),
        }))
    }
}

/// One output stream, read to EOF on its own thread.
struct Capture {
    buf: std::sync::Arc<std::sync::Mutex<Vec<u8>>>,
    done: std::sync::mpsc::Receiver<()>,
}

impl Capture {
    fn start<R: std::io::Read + Send + 'static>(pipe: Option<R>) -> Capture {
        let buf = std::sync::Arc::new(std::sync::Mutex::new(Vec::new()));
        let (tx, done) = std::sync::mpsc::channel();
        let shared = buf.clone();
        std::thread::spawn(move || {
            if let Some(mut pipe) = pipe {
                let mut chunk = [0u8; 8192];
                loop {
                    match pipe.read(&mut chunk) {
                        Ok(0) => break,
                        Ok(n) => {
                            let mut buf = shared.lock().unwrap_or_else(|e| e.into_inner());
                            let room = OUTPUT_LIMIT.saturating_sub(buf.len());
                            buf.extend_from_slice(&chunk[..n.min(room)]);
                        }
                        Err(e) if e.kind() == std::io::ErrorKind::Interrupted => {}
                        Err(_) => break,
                    }
                }
            }
            let _ = tx.send(());
        });
        Capture { buf, done }
    }

    /// Everything read so far, once the stream ends or `until` passes. The
    /// reader thread is left to finish on its own if something still holds
    /// the pipe.
    fn finish(self, until: std::time::Instant) -> Vec<u8> {
        let wait = until.saturating_duration_since(std::time::Instant::now());
        let _ = self.done.recv_timeout(wait);
        let mut buf = self.buf.lock().unwrap_or_else(|e| e.into_inner());
        std::mem::take(&mut *buf)
    }
}

#[cfg(unix)]
fn kill_tree(child: &mut std::process::Child) {
    // `process_group(0)` made the child the leader of a group whose id is its pid.
    let group = -(child.id() as libc::pid_t);
    // SAFETY: kill(2) with a negative pid signals that process group; no
    // memory is involved.
    unsafe { libc::kill(group, libc::SIGTERM) };
    let until = std::time::Instant::now() + TERM_GRACE;
    let mut leader_gone = false;
    while std::time::Instant::now() < until {
        if !leader_gone {
            leader_gone = matches!(child.try_wait(), Ok(Some(_)));
        }
        // Once the leader is reaped, signal 0 tells whether anyone is left.
        // While it is not, its pid stays reserved, so the group id cannot be
        // reused under us.
        if leader_gone && unsafe { libc::kill(group, 0) } != 0 {
            return;
        }
        std::thread::sleep(std::time::Duration::from_millis(20));
    }
    unsafe { libc::kill(group, libc::SIGKILL) };
    let _ = child.wait();
}

#[cfg(windows)]
fn kill_tree(child: &mut std::process::Child) {
    use std::os::windows::process::CommandExt;
    const CREATE_NO_WINDOW: u32 = 0x0800_0000;
    let _ = Command::new("taskkill")
        .args(["/T", "/F", "/PID", &child.id().to_string()])
        .creation_flags(CREATE_NO_WINDOW)
        .stdin(std::process::Stdio::null())
        .stdout(std::process::Stdio::null())
        .stderr(std::process::Stdio::null())
        .status();
    let _ = child.kill();
    let _ = child.wait();
}

/// Runs `script` through the user's login shell so it inherits their real PATH
/// (GUI apps on macOS start with a bare one that hides npm, Homebrew, nvm and
/// Volta). On Windows, through `cmd.exe`. `shell` is `$SHELL`.
pub fn login_shell_for(platform: Platform, script: &str, shell: Option<String>) -> Invocation {
    match platform {
        // `/S /C "<script>"`: cmd drops exactly the outer quote pair and runs
        // the rest as typed, inner quotes included. `/D` skips AutoRun.
        Platform::Windows => Invocation {
            program: "cmd.exe".into(),
            args: vec![
                Arg::Plain("/D".into()),
                Arg::Plain("/S".into()),
                Arg::Plain("/C".into()),
                Arg::Verbatim(format!("\"{script}\"")),
            ],
        },
        Platform::Unix => Invocation {
            program: shell
                .filter(|s| !s.is_empty())
                .unwrap_or_else(|| "/bin/bash".to_string()),
            args: vec![Arg::Plain("-lc".into()), Arg::Plain(script.into())],
        },
    }
}

pub(crate) fn login_shell(script: &str) -> Invocation {
    login_shell_for(Platform::current(), script, std::env::var("SHELL").ok())
}

/// Runs a short probe/command through the user's login shell. Returns the
/// process output, or an IO error if the shell couldn't be launched or the
/// command was still running after [`DEFAULT_TIMEOUT`].
pub(crate) fn login_shell_output(script: &str) -> std::io::Result<std::process::Output> {
    login_shell(script).run(DEFAULT_TIMEOUT)?.ok_or_else(|| {
        std::io::Error::new(std::io::ErrorKind::TimedOut, "the command took too long and was stopped")
    })
}

/// [`login_shell_output`] with a deadline. Returns `Ok(None)` when the command
/// was still running at `timeout` and has been stopped.
pub(crate) fn login_shell_output_timeout(
    script: &str,
    timeout: std::time::Duration,
) -> std::io::Result<Option<std::process::Output>> {
    login_shell(script).run(timeout)
}

// ── npm / brain resolution ────────────────────────────────────────────────

pub(crate) fn resolves(command: &str) -> bool {
    #[cfg(windows)]
    let probe = format!("where {command}");
    #[cfg(not(windows))]
    let probe = format!("command -v {command}");
    login_shell_output_timeout(&probe, std::time::Duration::from_secs(30))
        .map(|o| o.is_some_and(|o| o.status.success()))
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

/// Quotes one argument for the shell [`login_shell_for`] uses on `platform`:
/// a POSIX single-quoted string, or a double-quoted one for `cmd`. Only used
/// for paths and URLs the app itself produced, never for secrets.
pub(crate) fn shell_quote_for(platform: Platform, arg: &str) -> String {
    match platform {
        Platform::Windows => format!("\"{}\"", arg.replace('"', "")),
        Platform::Unix => format!("'{}'", arg.replace('\'', r"'\''")),
    }
}

#[cfg(test)]
pub(crate) fn shell_quote(arg: &str) -> String {
    shell_quote_for(Platform::current(), arg)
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

    fn write_raw(home: &Path, text: &str) -> PathBuf {
        let path = config_path(home);
        fs::create_dir_all(path.parent().unwrap()).unwrap();
        fs::write(&path, text).unwrap();
        path
    }

    #[test]
    fn hooks_write_a_missing_config() {
        let home = temp_home();
        assert_eq!(write_config_for_hooks(&home, URL, TOKEN).unwrap(), SharedConfig::Written);
        let parsed: Value =
            serde_json::from_str(&fs::read_to_string(config_path(&home)).unwrap()).unwrap();
        assert_eq!(parsed["workerUrl"], URL);
    }

    #[test]
    fn hooks_refresh_a_config_for_the_same_brain() {
        let home = temp_home();
        let path = write_raw(
            &home,
            &format!(r#"{{"workerUrl":"{}/","authToken":"old","defaultTags":["w"]}}"#, URL.to_uppercase()),
        );
        assert_eq!(write_config_for_hooks(&home, URL, TOKEN).unwrap(), SharedConfig::Written);
        let parsed: Value = serde_json::from_str(&fs::read_to_string(&path).unwrap()).unwrap();
        assert_eq!(parsed["authToken"], TOKEN);
        assert_eq!(parsed["defaultTags"][0], "w");
    }

    #[test]
    fn hooks_write_a_config_that_names_no_brain() {
        let home = temp_home();
        write_raw(&home, r#"{"defaultTags":["w"]}"#);
        assert_eq!(write_config_for_hooks(&home, URL, TOKEN).unwrap(), SharedConfig::Written);
    }

    /// Another brain's config is never silently repointed: the CLI and every
    /// other tool's hooks read the same file.
    #[test]
    fn hooks_leave_another_brains_config_alone() {
        let home = temp_home();
        let original = r#"{"workerUrl":"https://other-brain.workers.dev","authToken":"theirs"}"#;
        let path = write_raw(&home, original);
        assert_eq!(
            write_config_for_hooks(&home, URL, TOKEN).unwrap(),
            SharedConfig::OtherBrain
        );
        assert_eq!(fs::read_to_string(&path).unwrap(), original);
    }

    const OTHER_RAW: &str =
        r#"{"workerUrl":"https://second-brain.example.workers.dev/mcp-path","authToken":"their-secret-token","defaultTags":["w"]}"#;

    #[test]
    fn cli_writes_a_missing_config() {
        let home = temp_home();
        let out = write_config_for_cli(&home, URL, TOKEN, false).unwrap();
        assert_eq!(out, CliWrite::Written(config_path(&home)));
        let parsed: Value = serde_json::from_str(&fs::read_to_string(config_path(&home)).unwrap()).unwrap();
        assert_eq!(parsed["workerUrl"], URL);
        assert_eq!(parsed["authToken"], TOKEN);
    }

    #[test]
    fn cli_writes_when_the_config_names_no_brain() {
        let home = temp_home();
        write_raw(&home, r#"{"defaultTags":["w"]}"#);
        assert!(matches!(write_config_for_cli(&home, URL, TOKEN, false).unwrap(), CliWrite::Written(_)));
    }

    #[test]
    fn cli_refreshes_a_config_for_the_same_brain() {
        let home = temp_home();
        let path = write_raw(
            &home,
            &format!(r#"{{"workerUrl":"{}/","authToken":"old","defaultTags":["w"]}}"#, URL.to_uppercase()),
        );
        assert!(matches!(write_config_for_cli(&home, URL, TOKEN, false).unwrap(), CliWrite::Written(_)));
        let parsed: Value = serde_json::from_str(&fs::read_to_string(&path).unwrap()).unwrap();
        assert_eq!(parsed["authToken"], TOKEN);
        assert_eq!(parsed["defaultTags"][0], "w");
    }

    #[test]
    fn cli_refuses_another_brain_without_force_and_leaves_the_file_untouched() {
        let home = temp_home();
        let path = write_raw(&home, OTHER_RAW);
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            fs::set_permissions(&path, fs::Permissions::from_mode(0o640)).unwrap();
        }
        #[cfg(unix)]
        let mode_before = {
            use std::os::unix::fs::PermissionsExt;
            fs::metadata(&path).unwrap().permissions().mode()
        };
        let bytes_before = fs::read(&path).unwrap();

        let out = write_config_for_cli(&home, URL, TOKEN, false).unwrap();
        assert_eq!(out, CliWrite::OtherBrain { host: "second-brain.example.workers.dev".into() });

        assert_eq!(fs::read(&path).unwrap(), bytes_before);
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            assert_eq!(fs::metadata(&path).unwrap().permissions().mode(), mode_before);
        }
        // No temp file left behind either.
        let names: Vec<_> = fs::read_dir(path.parent().unwrap())
            .unwrap()
            .map(|e| e.unwrap().file_name().to_string_lossy().into_owned())
            .collect();
        assert_eq!(names, vec!["config.json".to_string()]);
    }

    #[test]
    fn cli_writes_over_another_brain_when_forced() {
        let home = temp_home();
        let path = write_raw(&home, OTHER_RAW);
        assert!(matches!(write_config_for_cli(&home, URL, TOKEN, true).unwrap(), CliWrite::Written(_)));
        let parsed: Value = serde_json::from_str(&fs::read_to_string(&path).unwrap()).unwrap();
        assert_eq!(parsed["workerUrl"], URL);
        assert_eq!(parsed["authToken"], TOKEN);
        assert_eq!(parsed["defaultTags"][0], "w");
    }

    #[test]
    fn the_other_brains_host_comes_from_worker_url_and_never_carries_a_token() {
        let home = temp_home();
        write_raw(&home, OTHER_RAW);
        let out = write_config_for_cli(&home, URL, TOKEN, false).unwrap();
        let CliWrite::OtherBrain { host } = out else { panic!("expected OtherBrain") };
        assert_eq!(host, "second-brain.example.workers.dev");
        assert!(!host.contains("their-secret-token"));
        assert!(!host.contains('/') && !host.contains(':'));
        assert_eq!(worker_host("https://user:pw@a.workers.dev:8443/x?y=1"), "a.workers.dev");
        assert_eq!(worker_host("not a url/"), "not a url");
    }

    #[test]
    fn same_worker_ignores_case_and_trailing_slashes() {
        assert!(same_worker("https://A.workers.dev/", "https://a.workers.dev"));
        assert!(!same_worker("https://a.workers.dev", "https://b.workers.dev"));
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

    /// A config.json that cannot be read is not the same as one that names no
    /// brain: it is left exactly as it was, and the caller hears about it.
    #[test]
    fn an_unreadable_config_is_never_written_over() {
        let home = temp_home();
        let path = config_path(&home);
        fs::create_dir_all(path.parent().unwrap()).unwrap();
        // Not UTF-8: read_to_string fails, as it does for a permission error.
        let original: &[u8] = b"{\"workerUrl\":\"https://other.workers.dev\",\"authToken\":\"\xff\xfe\"}";
        fs::write(&path, original).unwrap();
        assert!(matches!(existing_worker_url(&home), Err(CliConfigError::Unreadable(_))));
        assert!(names_other_brain(&home, URL).is_err());
        assert!(write_config(&home, URL, TOKEN).is_err());
        assert!(write_config_for_hooks(&home, URL, TOKEN).is_err());
        assert!(write_config_for_cli(&home, URL, TOKEN, false).is_err());
        assert!(write_config_for_cli(&home, URL, TOKEN, true).is_err());
        assert_eq!(fs::read(&path).unwrap(), original);
        assert_eq!(fs::read_dir(path.parent().unwrap()).unwrap().count(), 1, "no temp file");
    }

    #[cfg(unix)]
    #[test]
    fn a_config_kept_behind_a_symlink_stays_a_symlink() {
        use std::os::unix::fs::symlink;
        let home = temp_home();
        let path = config_path(&home);
        fs::create_dir_all(path.parent().unwrap()).unwrap();
        let repo = home.join("dotfiles");
        fs::create_dir_all(&repo).unwrap();
        let real = repo.join("brain.json");
        fs::write(&real, r#"{"defaultTags":["work"]}"#).unwrap();
        symlink(&real, &path).unwrap();
        write_config(&home, URL, TOKEN).unwrap();
        assert!(fs::symlink_metadata(&path).unwrap().file_type().is_symlink());
        let parsed: Value = serde_json::from_str(&fs::read_to_string(&real).unwrap()).unwrap();
        assert_eq!(parsed["workerUrl"], URL);
        assert_eq!(parsed["defaultTags"][0], "work");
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

    fn sh(script: &str) -> Invocation {
        Invocation {
            program: "/bin/sh".into(),
            args: vec![Arg::Plain("-c".into()), Arg::Plain(script.into())],
        }
    }

    #[cfg(unix)]
    fn alive(pid: &str) -> bool {
        std::process::Command::new("kill")
            .args(["-0", pid])
            .stderr(std::process::Stdio::null())
            .status()
            .map(|s| s.success())
            .unwrap_or(false)
    }

    #[cfg(unix)]
    fn wait_for_file(path: &Path) -> String {
        for _ in 0..200 {
            if let Ok(text) = fs::read_to_string(path) {
                if text.ends_with('\n') {
                    return text.trim().to_string();
                }
            }
            std::thread::sleep(std::time::Duration::from_millis(10));
        }
        panic!("{path:?} never appeared");
    }

    /// The child and its grandchild both ignore SIGTERM; only the process-group
    /// SIGKILL that follows can stop them.
    #[cfg(unix)]
    #[test]
    fn timeout_kills_the_whole_group_even_when_sigterm_is_ignored() {
        let home = temp_home();
        let pidfile = home.join("grandchild.pid");
        let script = format!(
            "trap '' TERM; PF={pf}; export PF; sh -c 'echo $$ > \"$PF\"; exec sleep 60' & wait; wait",
            pf = shell_quote(&pidfile.display().to_string())
        );
        let start = std::time::Instant::now();
        let out = sh(&script)
            .run(std::time::Duration::from_millis(800))
            .unwrap();
        assert!(out.is_none(), "reported as timed out");
        assert!(start.elapsed() < std::time::Duration::from_secs(8));
        let pid = wait_for_file(&pidfile);
        let gone = (0..300).any(|_| {
            std::thread::sleep(std::time::Duration::from_millis(10));
            !alive(&pid)
        });
        assert!(gone, "grandchild {pid} survived the timeout");
    }

    /// A background process that keeps stdout open must not hold the caller
    /// past the command's own exit.
    #[cfg(unix)]
    #[test]
    fn a_lingering_grandchild_holding_the_pipes_does_not_block() {
        let home = temp_home();
        let pidfile = home.join("lingering.pid");
        let script = format!(
            "sleep 30 & echo $! > {pf}; echo done",
            pf = shell_quote(&pidfile.display().to_string())
        );
        let start = std::time::Instant::now();
        let out = sh(&script)
            .run(std::time::Duration::from_secs(20))
            .unwrap()
            .expect("the command itself finished");
        assert!(start.elapsed() < std::time::Duration::from_secs(10));
        assert!(out.status.success());
        assert!(String::from_utf8_lossy(&out.stdout).contains("done"));
        let pid = wait_for_file(&pidfile);
        let _ = std::process::Command::new("kill").arg(&pid).status();
    }

    #[cfg(unix)]
    #[test]
    fn captured_output_is_bounded() {
        let out = sh("head -c 3000000 /dev/zero; echo err >&2")
            .run(std::time::Duration::from_secs(20))
            .unwrap()
            .unwrap();
        assert!(out.status.success());
        assert_eq!(out.stdout.len(), OUTPUT_LIMIT);
        assert_eq!(String::from_utf8_lossy(&out.stderr).trim(), "err");
    }

    #[test]
    fn windows_login_shell_passes_the_script_to_cmd_verbatim() {
        let script = "codex mcp add second-brain --url \"https://x.workers.dev/mcp\"";
        let inv = login_shell_for(Platform::Windows, script, None);
        assert_eq!(inv.program, "cmd.exe");
        assert_eq!(
            inv.args,
            vec![
                Arg::Plain("/D".into()),
                Arg::Plain("/S".into()),
                Arg::Plain("/C".into()),
                // /S strips exactly the outer pair; the inner quotes reach cmd
                // as typed instead of as \" escapes it does not understand.
                Arg::Verbatim(format!("\"{script}\"")),
            ]
        );
    }

    #[test]
    fn unix_login_shell_uses_the_users_shell() {
        let inv = login_shell_for(Platform::Unix, "echo hi", Some("/bin/zsh".into()));
        assert_eq!(inv.program, "/bin/zsh");
        assert_eq!(
            inv.args,
            vec![Arg::Plain("-lc".into()), Arg::Plain("echo hi".into())]
        );
        let fallback = login_shell_for(Platform::Unix, "echo hi", None);
        assert_eq!(fallback.program, "/bin/bash");
    }

    #[test]
    fn quoting_follows_the_target_platform() {
        assert_eq!(shell_quote_for(Platform::Unix, "it's"), r"'it'\''s'");
        assert_eq!(
            shell_quote_for(Platform::Windows, "C:\\A \"B\"\\x"),
            "\"C:\\A B\\x\""
        );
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
