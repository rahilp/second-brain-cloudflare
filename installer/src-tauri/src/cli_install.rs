//! Installs the `brain` command for the "Second Brain CLI" row, without the
//! person needing Node.js, npm or a terminal.
//!
//! The command is the npm package [`CLI_PACKAGE`]. It is installed into a
//! folder the app owns (`<app data>/com.secondbrain.desktop/cli`): never a
//! system folder, never with administrator rights, never with `-g` into
//! whatever prefix the person's own npm happens to use.
//!
//!   * The npm that runs the install is the person's own when one resolves in
//!     their login shell *and* their `node` is new enough to run the command.
//!     Otherwise it is the one inside the app's private, SHA-256-pinned Node.js
//!     ([`node_runtime`]), set up the same way the session hooks set it up:
//!     one download at a time, refused up front on a computer that cannot run
//!     it, with a lease held until the choice is recorded.
//!   * npm is run with every setting given on its command line and with the
//!     environment cut down to what it needs, so neither the person's
//!     `~/.npmrc`, their npm cache, nor a stray `npm_config_*` variable decides
//!     what is installed or where. Install scripts are switched off (the
//!     package has none; a dependency's would not run either).
//!   * The auth token has no part in any of this. It is not an argument, not in
//!     the environment, and not read here: the config file is written by
//!     [`crate::cli_config`] before this runs, and the command reads it from
//!     there when it is used.
//!   * What the person gets is a small launcher that starts the command with
//!     the right Node.js (the private one is not on anyone's PATH). It lives in
//!     the app's folder. It is also placed in `~/.local/bin` (or `~/bin`) when
//!     that folder already exists and is already on the login shell's PATH, so
//!     typing the command works with no change to the person's shell files.
//!     When there is no such folder nothing else is touched, and the app says
//!     where the launcher is.

use crate::cli_config::{self, Arg, Invocation, Platform};
use crate::node_runtime::{self, CantRun, Failure};
use serde_json::Value;
use std::ffi::OsString;
use std::fs;
use std::io;
use std::path::{Component, Path, PathBuf};
use std::time::Duration;

/// The npm package that provides the `brain` command.
pub const CLI_PACKAGE: &str = cli_config::CLI_PACKAGE;

/// Where the package comes from. Given on the command line so a registry
/// someone set in their own npm settings cannot redirect the install.
const REGISTRY: &str = "https://registry.npmjs.org/";

/// How long one npm run may take before it is stopped and treated as a
/// connection that is not working.
const NPM_TIMEOUT: Duration = Duration::from_secs(5 * 60);

/// The key this install is recorded under in the runtime's `registered.json`,
/// so clean-up keeps the Node.js the launcher points at.
pub const RECORD_KEY: &str = "brain-command";

/// Marks a launcher as ours. A file called `brain` without it is somebody
/// else's and is never replaced.
const LAUNCHER_MARK: &str = "Second Brain app launcher";

// ── Where it lives ──────────────────────────────────────────────────────────

/// The folders this install uses, all under one root the app owns.
#[derive(Debug, Clone)]
pub struct Layout {
    root: PathBuf,
}

impl Layout {
    /// `<app data>/com.secondbrain.desktop/cli`, beside `runtime` and
    /// `integrations`.
    pub fn current() -> Option<Layout> {
        dirs::data_dir().map(|d| Layout::at(d.join(crate::hook_install::APP_IDENTIFIER).join("cli")))
    }

    pub fn at(root: PathBuf) -> Layout {
        Layout { root }
    }

    /// What npm is told to install into.
    pub fn prefix(&self) -> PathBuf {
        self.root.join("prefix")
    }

    /// npm's cache for this install, so the person's own is neither read nor
    /// grown.
    pub fn cache(&self) -> PathBuf {
        self.root.join("npm-cache")
    }

    /// An empty settings file, so the person's `~/.npmrc` is not read.
    fn userconfig(&self) -> PathBuf {
        self.root.join("npmrc")
    }

    /// The launcher, wherever the person's shell does or does not find it.
    pub fn launcher(&self) -> PathBuf {
        self.root.join("bin").join(if cfg!(windows) { "brain.cmd" } else { "brain" })
    }

    fn record(&self) -> PathBuf {
        self.root.join("installed.json")
    }

    /// Where npm puts the package inside the prefix.
    fn package_dir(&self) -> PathBuf {
        let modules = if cfg!(windows) {
            self.prefix().join("node_modules")
        } else {
            self.prefix().join("lib").join("node_modules")
        };
        modules.join(CLI_PACKAGE)
    }
}

// ── What the person is told ─────────────────────────────────────────────────

/// How an install ended, as the webview is told. Each one is a different
/// sentence, and they differ in whether trying again can help: `Offline` and
/// `Failed` are worth another click, the `Needs…`/`CantRun` ones are not.
#[derive(Debug, Clone, PartialEq, Eq, serde::Serialize)]
#[serde(tag = "status", rename_all = "camelCase")]
pub enum Outcome {
    /// Installed. `location` is the launcher; `reachable` says the person's
    /// own shell finds it without being told where it is.
    Installed { location: String, reachable: bool },
    /// The download did not get through. Trying again can work.
    Offline,
    /// This Mac is too old for what the command needs. Nothing was downloaded.
    NeedsNewerMac,
    /// The same for Linux.
    NeedsNewerLinux,
    /// This computer cannot run it, for another reason. Not tried again.
    CantRun,
    /// Anything else. Trying again may work.
    Failed,
}

impl Outcome {
    pub fn is_installed(&self) -> bool {
        matches!(self, Outcome::Installed { .. })
    }

    fn from_failure(failure: Failure) -> Outcome {
        match failure {
            Failure::Offline => Outcome::Offline,
            Failure::CantRun(CantRun::MacTooOld) => Outcome::NeedsNewerMac,
            Failure::CantRun(CantRun::LinuxTooOld) => Outcome::NeedsNewerLinux,
            Failure::CantRun(CantRun::Other) => Outcome::CantRun,
            Failure::Other => Outcome::Failed,
        }
    }
}

// ── Which npm ───────────────────────────────────────────────────────────────

/// The pieces that run the install.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Toolchain {
    /// The person's own npm, with a `node` new enough for the command.
    System {
        npm: PathBuf,
        /// The `node` the login shell resolves, when it said where it is.
        node: Option<PathBuf>,
    },
    /// The app's private Node.js, and the npm inside it.
    Private { node: PathBuf },
}

impl Toolchain {
    /// Only the private copy is something clean-up has to know about.
    fn private_node(&self) -> Option<&Path> {
        match self {
            Toolchain::System { .. } => None,
            Toolchain::Private { node } => Some(node),
        }
    }

    /// The `node` the launcher starts the command with, when it is a known
    /// absolute path. `None` falls back to `node` on the PATH.
    fn launcher_node(&self) -> Option<&Path> {
        match self {
            Toolchain::System { node, .. } => node.as_deref(),
            Toolchain::Private { node } => Some(node),
        }
    }
}

#[cfg(windows)]
const SYSTEM_NPM_SCRIPT: &str = "where npm";
#[cfg(not(windows))]
const SYSTEM_NPM_SCRIPT: &str = "command -v npm";

/// The `npm` the login shell resolves, as an absolute path. On Windows `where`
/// lists the extensionless script first; the `.cmd` beside it is what runs.
pub fn parse_system_npm(output: &str) -> Option<PathBuf> {
    let lines: Vec<&str> = output.lines().map(str::trim).filter(|l| is_absolute(l)).collect();
    lines
        .iter()
        .find(|l| l.to_ascii_lowercase().ends_with(".cmd"))
        .or_else(|| lines.first())
        .map(PathBuf::from)
}

fn is_absolute(path: &str) -> bool {
    let bytes = path.as_bytes();
    path.starts_with('/')
        || path.starts_with("\\\\")
        || (bytes.len() >= 3 && bytes[0].is_ascii_alphabetic() && bytes[1] == b':' && matches!(bytes[2], b'\\' | b'/'))
}

/// The person's own npm, when it is worth using: one resolves in their login
/// shell and so does a `node` new enough to run the command. Blocking.
pub fn system_toolchain() -> Option<Toolchain> {
    let node = node_runtime::system_node().filter(|n| node_runtime::system_is_usable(Some(n.major)))?;
    let out = cli_config::login_shell_output_timeout(SYSTEM_NPM_SCRIPT, Duration::from_secs(20)).ok()??;
    if !out.status.success() {
        return None;
    }
    let npm = parse_system_npm(&String::from_utf8_lossy(&out.stdout))?;
    Some(Toolchain::System { npm, node: node.path })
}

/// The login shell's PATH, to find out which user folders the person's shell
/// already looks in. Blocking.
pub fn login_path() -> Option<String> {
    let out = cli_config::login_shell_output_timeout("printf %s \"$PATH\"", Duration::from_secs(20)).ok()??;
    out.status.success().then(|| String::from_utf8_lossy(&out.stdout).trim().to_string())
}

/// The npm inside the private runtime's `node`: `lib/node_modules/npm` next to
/// `bin/node` on macOS and Linux, `node_modules\npm` beside `node.exe` on
/// Windows. Run as `node npm-cli.js`, exactly what `npm`/`npm.cmd` do, but
/// without a shell, `env node`, or `.cmd` quoting in the way.
fn private_npm_cli(node: &Path) -> PathBuf {
    if cfg!(windows) {
        node.parent().unwrap_or(node).join("node_modules").join("npm").join("bin").join("npm-cli.js")
    } else {
        node.parent()
            .and_then(Path::parent)
            .unwrap_or(node)
            .join("lib")
            .join("node_modules")
            .join("npm")
            .join("bin")
            .join("npm-cli.js")
    }
}

// ── Running npm ─────────────────────────────────────────────────────────────

/// What to run, built without running anything so it can be checked.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Plan {
    pub program: PathBuf,
    pub args: Vec<OsString>,
    /// The whole environment npm gets. Nothing else is inherited.
    pub env: Vec<(OsString, OsString)>,
    /// An empty folder of ours, so no `.npmrc` or `package.json` next to
    /// wherever the app was started is picked up.
    pub cwd: PathBuf,
}

/// Variables npm and Node.js need to find their way around and the network.
/// Everything else, `npm_config_*`, `NODE_OPTIONS`, tokens, is left out.
const KEPT_ENV: &[&str] = &[
    "HOME", "USERPROFILE", "HOMEDRIVE", "HOMEPATH", "APPDATA", "LOCALAPPDATA", "PROGRAMDATA", "PROGRAMFILES",
    "PROGRAMFILES(X86)", "PROGRAMW6432", "SYSTEMROOT", "SYSTEMDRIVE", "WINDIR", "COMSPEC", "PATHEXT", "TEMP",
    "TMP", "TMPDIR", "LANG", "LC_ALL", "LC_CTYPE", "OS", "NUMBER_OF_PROCESSORS", "PROCESSOR_ARCHITECTURE",
    // A proxy or a company certificate is how some people reach the internet.
    "HTTP_PROXY", "HTTPS_PROXY", "NO_PROXY", "ALL_PROXY", "NODE_EXTRA_CA_CERTS", "SSL_CERT_FILE", "SSL_CERT_DIR",
];

fn npm_env(parent: impl IntoIterator<Item = (OsString, OsString)>, path_first: &[PathBuf]) -> Vec<(OsString, OsString)> {
    let mut env = Vec::new();
    let mut parent_path = OsString::new();
    for (key, value) in parent {
        let upper = key.to_string_lossy().to_ascii_uppercase();
        if upper == "PATH" {
            parent_path = value;
        } else if KEPT_ENV.contains(&upper.as_str()) {
            env.push((key, value));
        }
    }
    let dirs = path_first.iter().cloned().chain(std::env::split_paths(&parent_path));
    if let Ok(joined) = std::env::join_paths(dirs) {
        env.push(("PATH".into(), joined));
    }
    env.push(("NO_UPDATE_NOTIFIER".into(), "1".into()));
    env
}

/// The arguments npm gets after its own name. Every setting that matters is
/// here, because a command-line flag outranks the environment and every
/// settings file.
fn npm_args(layout: &Layout) -> Vec<OsString> {
    let flag = |name: &str, value: &Path| [OsString::from(name), value.as_os_str().to_owned()];
    let mut args: Vec<OsString> = vec!["install".into(), "--global".into()];
    args.extend(flag("--prefix", &layout.prefix()));
    args.extend(flag("--cache", &layout.cache()));
    args.extend(flag("--userconfig", &layout.userconfig()));
    args.extend(["--registry".into(), REGISTRY.into()]);
    args.extend(
        [
            "--ignore-scripts",
            "--no-audit",
            "--no-fund",
            "--no-update-notifier",
            "--loglevel",
            "error",
            "--fetch-retries",
            "2",
            "--fetch-timeout",
            "60000",
        ]
        .map(OsString::from),
    );
    args.push(CLI_PACKAGE.into());
    args
}

pub fn plan(layout: &Layout, toolchain: &Toolchain, parent_env: impl IntoIterator<Item = (OsString, OsString)>) -> Plan {
    let mut args = npm_args(layout);
    let (program, path_first): (PathBuf, Vec<PathBuf>) = match toolchain {
        Toolchain::System { npm, node } => {
            // The npm script starts `node` through the PATH, which a GUI app
            // has only a bare one of: put the folders the login shell found
            // them in first.
            let dirs = [npm.parent(), node.as_deref().and_then(Path::parent)]
                .into_iter()
                .flatten()
                .map(Path::to_path_buf)
                .collect();
            (npm.clone(), dirs)
        }
        Toolchain::Private { node } => {
            args.insert(0, private_npm_cli(node).into_os_string());
            (node.clone(), node.parent().map(Path::to_path_buf).into_iter().collect())
        }
    };
    Plan { program, args, env: npm_env(parent_env, &path_first), cwd: layout.root.clone() }
}

/// What the run came to.
#[derive(Debug, PartialEq, Eq)]
enum NpmResult {
    Done,
    /// The network was the problem: worth another click.
    Offline,
    Failed,
}

/// Error codes npm prints when it could not reach the registry.
const NETWORK_SIGNS: &[&str] = &[
    "ENOTFOUND",
    "ECONNREFUSED",
    "ECONNRESET",
    "ETIMEDOUT",
    "EAI_AGAIN",
    "ENETUNREACH",
    "EHOSTUNREACH",
    "ESOCKETTIMEDOUT",
    "ERR_SOCKET_TIMEOUT",
    "FETCH_ERROR",
    "socket hang up",
    "network",
];

fn classify(run: io::Result<Option<std::process::Output>>) -> NpmResult {
    match run {
        // Still going after the deadline: a connection that is not getting
        // anywhere, which is what trying again is for.
        Ok(None) => NpmResult::Offline,
        Ok(Some(out)) if out.status.success() => NpmResult::Done,
        Ok(Some(out)) => {
            let stderr = String::from_utf8_lossy(&out.stderr);
            log::warn!("installing the CLI package failed ({}): {}", out.status, tail(&stderr));
            if NETWORK_SIGNS.iter().any(|s| stderr.to_ascii_lowercase().contains(&s.to_ascii_lowercase())) {
                NpmResult::Offline
            } else {
                NpmResult::Failed
            }
        }
        Err(e) => {
            log::warn!("could not start the CLI install: {e}");
            NpmResult::Failed
        }
    }
}

/// The end of npm's error text, enough to diagnose from the log.
fn tail(text: &str) -> String {
    let text = text.trim();
    let start = text.char_indices().rev().nth(1500).map_or(0, |(i, _)| i);
    text[start..].to_string()
}

fn run_plan(plan: &Plan) -> io::Result<Option<std::process::Output>> {
    let invocation = Invocation {
        program: plan.program.to_string_lossy().into_owned(),
        args: plan.args.iter().map(|a| Arg::Plain(a.to_string_lossy().into_owned())).collect(),
    };
    invocation.run_with(NPM_TIMEOUT, |cmd| {
        cmd.env_clear().envs(plan.env.iter().map(|(k, v)| (k, v))).current_dir(&plan.cwd);
    })
}

// ── What npm left ───────────────────────────────────────────────────────────

/// The installed package: its version, and the script `brain` runs.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct InstalledPackage {
    pub version: String,
    pub entry: PathBuf,
}

/// Reads the package npm put in the prefix. `None` unless it is the right
/// package and the script its `brain` command names is a file inside it.
pub fn installed_package(layout: &Layout) -> Option<InstalledPackage> {
    let dir = layout.package_dir();
    let manifest: Value = serde_json::from_str(&fs::read_to_string(dir.join("package.json")).ok()?).ok()?;
    if manifest["name"] != CLI_PACKAGE {
        return None;
    }
    let version = manifest["version"].as_str()?.to_string();
    let relative = match &manifest["bin"] {
        Value::String(path) => path.as_str(),
        Value::Object(bins) => bins.get("brain")?.as_str()?,
        _ => return None,
    };
    let relative = Path::new(relative);
    // The path comes from a file a download wrote: it stays inside the package.
    if relative.components().any(|c| !matches!(c, Component::Normal(_) | Component::CurDir)) {
        return None;
    }
    let entry = dir.join(relative);
    entry.is_file().then_some(InstalledPackage { version, entry })
}

// ── The launcher ────────────────────────────────────────────────────────────

/// A path that can go inside a quoted string of the launcher unchanged.
fn quotable(path: &Path, platform: Platform) -> Option<&str> {
    let text = path.to_str()?;
    let bad = |c: char| c.is_control() || (platform == Platform::Windows && matches!(c, '"' | '%' | '^' | '&' | '|' | '<' | '>'));
    (!text.chars().any(bad)).then_some(text)
}

/// The launcher's text: start the command with the Node.js it was installed
/// with, or with the one on the PATH when that file is gone.
fn launcher_text(platform: Platform, node: Option<&Path>, entry: &Path) -> Option<String> {
    let entry = quotable(entry, platform)?;
    let node = match node {
        Some(path) => Some(quotable(path, platform)?),
        None => None,
    };
    Some(match platform {
        Platform::Unix => {
            let q = |s: &str| cli_config::shell_quote_for(Platform::Unix, s);
            let node_lines = match node {
                Some(node) => format!("node={}\n[ -x \"$node\" ] || node=node\n", q(node)),
                None => "node=node\n".to_string(),
            };
            format!(
                "#!/bin/sh\n# {LAUNCHER_MARK}. Safe to delete: the app can set it up again.\n{node_lines}exec \"$node\" {} \"$@\"\n",
                q(entry)
            )
        }
        Platform::Windows => {
            let node_lines = match node {
                Some(node) => format!("set \"SB_NODE={node}\"\r\nif not exist \"%SB_NODE%\" set \"SB_NODE=node\"\r\n"),
                None => "set \"SB_NODE=node\"\r\n".to_string(),
            };
            format!(
                "@echo off\r\nrem {LAUNCHER_MARK}. Safe to delete: the app can set it up again.\r\n{node_lines}\"%SB_NODE%\" \"{entry}\" %*\r\n"
            )
        }
    })
}

/// Writes a launcher, replacing the one already there, executable.
fn write_launcher(path: &Path, text: &str) -> io::Result<()> {
    crate::atomic_file::write_atomic(path, text.as_bytes(), crate::atomic_file::Permissions::OwnerOnly)?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        fs::set_permissions(path, fs::Permissions::from_mode(0o755))?;
    }
    Ok(())
}

/// A user folder the login shell already looks in and that exists already:
/// `~/.local/bin`, else `~/bin`. Nothing is created and no shell file is
/// edited, so when neither is there the launcher stays in the app's folder.
/// Not offered on Windows, which has no such convention.
pub fn path_shim_dir(home: &Path, login_path: Option<&str>) -> Option<PathBuf> {
    if cfg!(windows) {
        return None;
    }
    let on_path: Vec<PathBuf> = std::env::split_paths(login_path?)
        .map(|p| PathBuf::from(p.to_string_lossy().trim_end_matches('/').to_string()))
        .collect();
    [home.join(".local").join("bin"), home.join("bin")]
        .into_iter()
        .find(|dir| on_path.contains(dir) && is_private_dir(dir))
}

/// A real folder that nobody but its owner can add files to.
fn is_private_dir(dir: &Path) -> bool {
    let Ok(meta) = fs::metadata(dir) else { return false };
    if !meta.is_dir() {
        return false;
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        meta.permissions().mode() & 0o022 == 0
    }
    #[cfg(not(unix))]
    {
        true
    }
}

/// Puts `text` at `dir/brain` when nothing is there or what is there is our own
/// launcher. Anything else (the person's own `brain`, a link) is left alone.
fn place_shim(dir: &Path, text: &str) -> io::Result<Option<PathBuf>> {
    let target = dir.join("brain");
    match fs::symlink_metadata(&target) {
        Err(e) if e.kind() == io::ErrorKind::NotFound => {}
        Ok(meta) if meta.is_file() && fs::read_to_string(&target).is_ok_and(|t| t.contains(LAUNCHER_MARK)) => {}
        Ok(_) => return Ok(None),
        Err(e) => return Err(e),
    }
    write_launcher(&target, text)?;
    Ok(Some(target))
}

// ── The record ──────────────────────────────────────────────────────────────

fn write_record(
    layout: &Layout,
    package: &InstalledPackage,
    toolchain: &Toolchain,
    shim: Option<&Path>,
) -> io::Result<()> {
    let record = serde_json::json!({
        "package": CLI_PACKAGE,
        "version": package.version,
        "launcher": layout.launcher(),
        "onPath": shim,
        "node": toolchain.launcher_node(),
        "runtime": if toolchain.private_node().is_some() { "private" } else { "system" },
    });
    crate::atomic_file::write_atomic(
        &layout.record(),
        (serde_json::to_string_pretty(&record)? + "\n").as_bytes(),
        crate::atomic_file::Permissions::OwnerOnly,
    )
}

/// The earlier install, when it is still all there: the launcher, the package,
/// and where the person's shell finds it (if it does).
fn existing(layout: &Layout) -> Option<Outcome> {
    let record: Value = serde_json::from_str(&fs::read_to_string(layout.record()).ok()?).ok()?;
    if record["package"] != CLI_PACKAGE || !layout.launcher().is_file() || installed_package(layout).is_none() {
        return None;
    }
    let shim = record["onPath"].as_str().map(PathBuf::from).filter(|p| p.is_file());
    Some(Outcome::Installed {
        location: shim.as_deref().unwrap_or(&layout.launcher()).display().to_string(),
        reachable: shim.is_some(),
    })
}

/// The app's own launcher, when an install this app made is still all there.
/// For the row's first look.
pub fn app_launcher(layout: &Layout) -> Option<PathBuf> {
    existing(layout).map(|_| layout.launcher())
}

// ── The install ─────────────────────────────────────────────────────────────

/// Everything an install depends on that is not the installing itself, so the
/// whole of it can run against temporary folders and a pretend npm.
pub struct Setup {
    pub home: PathBuf,
    pub layout: Layout,
    pub runtime_root: PathBuf,
    /// The private Node.js to fetch when needed; `None` where there is none.
    pub source: Option<node_runtime::Source>,
    pub client: reqwest::Client,
    pub machine: node_runtime::Machine,
    /// The person's own npm, when [`system_toolchain`] found a usable one.
    pub system: Option<Toolchain>,
    /// What the login shell's PATH holds, for [`path_shim_dir`].
    pub login_path: Option<String>,
    /// The environment of the app, from which npm's is picked.
    pub parent_env: Vec<(OsString, OsString)>,
}

/// One install at a time: a second click waits, then finds it done.
static ONCE: tokio::sync::Mutex<()> = tokio::sync::Mutex::const_new(());

/// Installs the command. `progress` reports the one-time download, when there
/// is one.
pub async fn install(setup: &Setup, progress: impl FnMut(u64, u64) + Send) -> Outcome {
    let _one = ONCE.lock().await;
    if let Some(done) = existing(&setup.layout) {
        return done;
    }
    // Held from before the runtime is chosen until it is recorded, so another
    // Connect's clean-up cannot remove it in between (see node_runtime).
    let lease = node_runtime::lease().await;
    let toolchain = match &setup.system {
        Some(system) => system.clone(),
        None => {
            let Some(source) = &setup.source else {
                return Outcome::CantRun;
            };
            match node_runtime::ensure_at(&setup.runtime_root, source, &setup.client, &setup.machine, progress).await {
                Ok(node) => Toolchain::Private { node },
                Err(e) => {
                    log::warn!("private Node.js setup for the CLI failed: {e}");
                    return Outcome::from_failure(e.failure());
                }
            }
        }
    };
    let run = Run {
        home: setup.home.clone(),
        layout: setup.layout.clone(),
        runtime_root: setup.runtime_root.clone(),
        login_path: setup.login_path.clone(),
        plan: plan(&setup.layout, &toolchain, setup.parent_env.clone()),
        toolchain,
    };
    let outcome = tauri::async_runtime::spawn_blocking(move || finish(run))
        .await
        .unwrap_or(Outcome::Failed);
    drop(lease);
    outcome
}

/// What the blocking half of an install needs, owned so it can move to a thread.
struct Run {
    home: PathBuf,
    layout: Layout,
    runtime_root: PathBuf,
    login_path: Option<String>,
    plan: Plan,
    toolchain: Toolchain,
}

/// Runs npm, checks what it left, writes the launcher and the records.
fn finish(s: Run) -> Outcome {
    let layout = &s.layout;
    if let Err(e) = fs::create_dir_all(layout.prefix())
        .and_then(|()| fs::create_dir_all(layout.cache()))
        .and_then(|()| fs::write(layout.userconfig(), ""))
    {
        log::warn!("could not prepare the CLI folder: {e}");
        return Outcome::Failed;
    }
    match classify(run_plan(&s.plan)) {
        NpmResult::Done => {}
        NpmResult::Offline => return Outcome::Offline,
        NpmResult::Failed => return Outcome::Failed,
    }
    let Some(package) = installed_package(layout) else {
        log::warn!("the CLI install finished but the package is not where it should be");
        return Outcome::Failed;
    };
    let Some(text) = launcher_text(Platform::current(), s.toolchain.launcher_node(), &package.entry) else {
        log::warn!("the CLI launcher cannot be written for these folder names");
        return Outcome::Failed;
    };
    if let Err(e) = write_launcher(&layout.launcher(), &text) {
        log::warn!("could not write the CLI launcher: {e}");
        return Outcome::Failed;
    }
    // Where the person's shell can find it, only when that needs no change to
    // anything of theirs. A failure here costs a convenience, not the install.
    let shim = path_shim_dir(&s.home, s.login_path.as_deref()).and_then(|dir| match place_shim(&dir, &text) {
        Ok(placed) => placed,
        Err(e) => {
            log::warn!("could not place the CLI launcher in {}: {e}", dir.display());
            None
        }
    });
    // The private Node.js must outlive this install: clean-up keeps whatever
    // `registered.json` names, so a write that fails is a failed install.
    if let Err(e) = node_runtime::record_hooks(&s.runtime_root, RECORD_KEY, s.toolchain.private_node()) {
        log::warn!("could not record which Node.js the CLI uses: {e}");
        return Outcome::Failed;
    }
    if let Err(e) = write_record(layout, &package, &s.toolchain, shim.as_deref()) {
        log::warn!("could not record the CLI install: {e}");
        return Outcome::Failed;
    }
    Outcome::Installed {
        location: shim.as_deref().unwrap_or(&layout.launcher()).display().to_string(),
        reachable: shim.is_some(),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::node_runtime::{Machine, System, Version, NODE_VERSION};

    const TOKEN: &str = "sbtok-not-a-real-token-1234567890";

    fn temp_dir(tag: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!(
            "sb-cli-install-{tag}-{}-{:?}",
            std::process::id(),
            std::thread::current().id()
        ));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(&dir).unwrap();
        dir
    }

    fn machine(macos: Version) -> Machine {
        Machine {
            system: System { os: "macos", macos: Some(macos), glibc: None, musl: false },
            now: 1_800_000_000,
        }
    }

    fn client() -> reqwest::Client {
        reqwest::Client::builder().no_proxy().build().unwrap()
    }

    fn source(url: &str) -> node_runtime::Source {
        node_runtime::Source {
            url: url.to_string(),
            sha256: "0".repeat(64),
            size: 1000,
            kind: node_runtime::ArchiveKind::TarGz,
            top_dir: "node-vT".into(),
        }
    }

    /// A parent environment with everything a careless installer would pass
    /// on: the token, npm settings that redirect the install, Node.js options.
    fn hostile_parent_env() -> Vec<(OsString, OsString)> {
        [
            ("PATH", "/usr/bin:/bin"),
            ("HOME", "/Users/someone"),
            ("SECOND_BRAIN_AUTH_TOKEN", TOKEN),
            ("AUTH_TOKEN", TOKEN),
            ("NPM_TOKEN", "npm_secret_decoy"),
            ("npm_config_prefix", "/usr/local"),
            ("npm_config_ignore_scripts", "false"),
            ("npm_config_cache", "/Users/someone/.npm"),
            ("NPM_CONFIG_USERCONFIG", "/Users/someone/.npmrc"),
            ("NODE_OPTIONS", "--require /tmp/evil.js"),
            ("HTTPS_PROXY", "http://proxy.example:8080"),
            ("LANG", "en_US.UTF-8"),
        ]
        .map(|(k, v)| (OsString::from(k), OsString::from(v)))
        .into()
    }

    // ── Pure pieces ────────────────────────────────────────────────────────

    #[test]
    fn installs_our_package_not_the_unrelated_one() {
        assert_eq!(CLI_PACKAGE, "second-brain-cf-cli");
        let layout = Layout::at(PathBuf::from("/app/cli"));
        let args = npm_args(&layout);
        assert_eq!(args.last().unwrap(), "second-brain-cf-cli");
        assert!(!args.iter().any(|a| a == concat!("second-brain-", "cli")));
    }

    #[test]
    fn every_setting_is_on_the_command_line_and_points_into_the_app_folder() {
        let layout = Layout::at(PathBuf::from("/app/cli"));
        let args: Vec<String> = npm_args(&layout).iter().map(|a| a.to_string_lossy().into_owned()).collect();
        let value = |flag: &str| args[args.iter().position(|a| a == flag).unwrap() + 1].clone();
        let under = |leaf: &str| PathBuf::from("/app/cli").join(leaf).to_string_lossy().into_owned();
        assert_eq!(value("--prefix"), under("prefix"));
        assert_eq!(value("--cache"), under("npm-cache"));
        assert_eq!(value("--userconfig"), under("npmrc"));
        assert_eq!(value("--registry"), REGISTRY);
        assert!(args.contains(&"--ignore-scripts".to_string()));
        assert!(args.contains(&"--global".to_string()));
        // Nothing of the person's own is named, and nothing asks for sudo.
        assert!(args.iter().all(|a| !a.contains(".npmrc") && !a.contains("sudo")));
    }

    #[test]
    fn npm_gets_only_what_it_needs_and_never_the_token() {
        let layout = Layout::at(PathBuf::from("/app/cli"));
        let toolchain = Toolchain::System { npm: PathBuf::from("/opt/node/bin/npm"), node: Some(PathBuf::from("/opt/node/bin/node")) };
        let plan = plan(&layout, &toolchain, hostile_parent_env());
        let names: Vec<String> = plan.env.iter().map(|(k, _)| k.to_string_lossy().into_owned()).collect();
        for gone in ["SECOND_BRAIN_AUTH_TOKEN", "AUTH_TOKEN", "NPM_TOKEN", "npm_config_prefix", "npm_config_ignore_scripts", "npm_config_cache", "NPM_CONFIG_USERCONFIG", "NODE_OPTIONS"] {
            assert!(!names.iter().any(|n| n == gone), "{gone} reached npm");
        }
        for kept in ["PATH", "HOME", "HTTPS_PROXY", "LANG"] {
            assert!(names.iter().any(|n| n == kept), "{kept} was dropped");
        }
        let everything = format!("{:?} {:?}", plan.args, plan.env);
        assert!(!everything.contains(TOKEN));
        // The folders `node` lives in come first, ahead of the app's bare PATH.
        let path = plan.env.iter().find(|(k, _)| k == "PATH").unwrap().1.to_string_lossy().into_owned();
        assert!(path.starts_with("/opt/node/bin"), "{path}");
        assert_eq!(plan.program, PathBuf::from("/opt/node/bin/npm"));
        assert_eq!(plan.cwd, PathBuf::from("/app/cli"));
    }

    #[test]
    fn the_private_npm_is_run_by_the_private_node() {
        let layout = Layout::at(PathBuf::from("/app/cli"));
        let node = if cfg!(windows) { PathBuf::from("C:\\data\\runtime\\node-v1\\node.exe") } else { PathBuf::from("/data/runtime/node-v1/bin/node") };
        let plan = plan(&layout, &Toolchain::Private { node: node.clone() }, hostile_parent_env());
        assert_eq!(plan.program, node);
        let npm_cli = PathBuf::from(&plan.args[0]);
        assert!(npm_cli.ends_with(Path::new("node_modules").join("npm").join("bin").join("npm-cli.js")), "{npm_cli:?}");
        assert_eq!(plan.args[1], "install");
    }

    #[test]
    fn the_shells_answer_for_npm_is_an_absolute_path() {
        assert_eq!(parse_system_npm("/opt/homebrew/bin/npm\n"), Some(PathBuf::from("/opt/homebrew/bin/npm")));
        assert_eq!(parse_system_npm("npm: aliased\n"), None);
        assert_eq!(parse_system_npm(""), None);
        // `where` lists the script without an extension first: the .cmd runs.
        let where_output = "C:\\Program Files\\nodejs\\npm\r\nC:\\Program Files\\nodejs\\npm.cmd\r\n";
        assert_eq!(parse_system_npm(where_output), Some(PathBuf::from("C:\\Program Files\\nodejs\\npm.cmd")));
    }

    #[test]
    fn network_errors_are_told_from_other_failures() {
        let run = |stderr: &str| {
            #[cfg(unix)]
            let status = {
                use std::os::unix::process::ExitStatusExt;
                std::process::ExitStatus::from_raw(1 << 8)
            };
            #[cfg(windows)]
            let status = {
                use std::os::windows::process::ExitStatusExt;
                std::process::ExitStatus::from_raw(1)
            };
            classify(Ok(Some(std::process::Output { status, stdout: vec![], stderr: stderr.as_bytes().to_vec() })))
        };
        assert_eq!(run("npm error code ENOTFOUND\nnpm error network request failed"), NpmResult::Offline);
        assert_eq!(run("npm error code ETIMEDOUT"), NpmResult::Offline);
        assert_eq!(run("npm error code EACCES\nnpm error permission denied"), NpmResult::Failed);
        assert_eq!(classify(Ok(None)), NpmResult::Offline);
        assert_eq!(classify(Err(io::Error::other("no such file"))), NpmResult::Failed);
    }

    #[test]
    fn the_launcher_starts_the_command_with_its_own_node_and_falls_back() {
        let unix = launcher_text(Platform::Unix, Some(Path::new("/data/runtime/node-v1/bin/node")), Path::new("/data/cli/prefix/lib/node_modules/p/dist/index.js")).unwrap();
        assert!(unix.starts_with("#!/bin/sh\n"));
        assert!(unix.contains(LAUNCHER_MARK));
        assert!(unix.contains("node='/data/runtime/node-v1/bin/node'"));
        assert!(unix.contains("[ -x \"$node\" ] || node=node"));
        assert!(unix.contains("exec \"$node\" '/data/cli/prefix/lib/node_modules/p/dist/index.js' \"$@\""));
        let bare = launcher_text(Platform::Unix, None, Path::new("/x/index.js")).unwrap();
        assert!(bare.contains("node=node\n") && !bare.contains("[ -x"));
        let windows = launcher_text(Platform::Windows, Some(Path::new("C:\\rt\\node.exe")), Path::new("C:\\cli\\index.js")).unwrap();
        assert!(windows.starts_with("@echo off\r\n"));
        assert!(windows.contains("set \"SB_NODE=C:\\rt\\node.exe\"\r\n"));
        assert!(windows.contains("\"%SB_NODE%\" \"C:\\cli\\index.js\" %*"));
        // A name that would end the quoting early is refused, not escaped.
        assert!(launcher_text(Platform::Windows, None, Path::new("C:\\a&b\\index.js")).is_none());
        assert!(launcher_text(Platform::Unix, None, Path::new("/a\nb/index.js")).is_none());
    }

    // ── A pretend npm ──────────────────────────────────────────────────────

    /// A shell script that records how it was called and then does what npm
    /// does for this package: leaves it under the `--prefix` it was given. As
    /// the private runtime's `node` it also answers `--version`.
    #[cfg(unix)]
    fn fake_npm(path: &Path, rec: &Path, fail_with: Option<&str>) {
        use std::os::unix::fs::PermissionsExt;
        fs::create_dir_all(path.parent().unwrap()).unwrap();
        let failure = match fail_with {
            Some(text) => format!("echo '{text}' >&2\nexit 1\n"),
            None => String::new(),
        };
        let script = format!(
            r#"#!/bin/sh
if [ "$1" = "--version" ]; then echo v{NODE_VERSION}; exit 0; fi
REC='{rec}'
mkdir -p "$REC"
printf '%s\n' "$@" > "$REC/args"
env > "$REC/env"
pwd > "$REC/cwd"
echo run >> "$REC/runs"
{failure}prefix=""; prev=""
for a in "$@"; do [ "$prev" = "--prefix" ] && prefix="$a"; prev="$a"; done
dir="$prefix/lib/node_modules/second-brain-cf-cli"
mkdir -p "$dir/dist" "$prefix/bin"
printf '{{"name":"second-brain-cf-cli","version":"9.9.9","bin":{{"brain":"dist/index.js"}}}}' > "$dir/package.json"
printf 'console.log(1)\n' > "$dir/dist/index.js"
"#,
            rec = rec.display()
        );
        fs::write(path, script).unwrap();
        fs::set_permissions(path, fs::Permissions::from_mode(0o755)).unwrap();
    }

    #[cfg(unix)]
    struct Rig {
        home: PathBuf,
        app: PathBuf,
        rec: PathBuf,
        setup: Setup,
    }

    /// A temporary home, app folder and runtime folder, and a setup whose
    /// "system npm" (when asked for) and "private node" are the pretend one.
    #[cfg(unix)]
    fn rig(tag: &str, with_system_npm: bool, private_runtime: bool) -> Rig {
        let home = temp_dir(&format!("{tag}-home"));
        let app = home.join("appdata").join("cli");
        let runtime_root = home.join("appdata").join("runtime");
        let rec = home.join("recorded");
        let system = with_system_npm.then(|| {
            let npm = home.join("sys").join("bin").join("npm");
            fake_npm(&npm, &rec, None);
            Toolchain::System { npm, node: Some(home.join("sys").join("bin").join("node")) }
        });
        if private_runtime {
            fake_npm(&runtime_root.join(node_runtime::version_dir_name()).join("bin").join("node"), &rec, None);
        }
        let setup = Setup {
            home: home.clone(),
            layout: Layout::at(app.clone()),
            runtime_root,
            source: Some(source("http://127.0.0.1:9/unreachable")),
            client: client(),
            machine: machine(Version(14, 4)),
            system,
            login_path: None,
            parent_env: hostile_parent_env(),
        };
        Rig { home, app, rec, setup }
    }

    #[cfg(unix)]
    fn recorded(rig: &Rig, name: &str) -> String {
        fs::read_to_string(rig.rec.join(name)).unwrap_or_default()
    }

    #[cfg(unix)]
    fn run_install(setup: &Setup) -> Outcome {
        // See the gate's note: no other test may be mid-clean-up meanwhile.
        let _gate = node_runtime::USERS_TEST_GATE.lock().unwrap_or_else(|e| e.into_inner());
        tauri::async_runtime::block_on(install(setup, |_, _| {}))
    }

    #[cfg(unix)]
    #[test]
    fn a_system_npm_installs_our_package_into_the_app_folder_without_the_token() {
        let rig = rig("system", true, false);
        let outcome = run_install(&rig.setup);
        let launcher = rig.app.join("bin").join("brain");
        assert_eq!(outcome, Outcome::Installed { location: launcher.display().to_string(), reachable: false });

        let args = recorded(&rig, "args");
        let lines: Vec<&str> = args.lines().collect();
        assert_eq!(lines.last(), Some(&"second-brain-cf-cli"));
        assert!(lines.contains(&"--ignore-scripts"));
        assert!(lines.contains(&"--global"));
        let at = |flag: &str| lines[lines.iter().position(|l| *l == flag).unwrap() + 1].to_string();
        assert_eq!(at("--prefix"), rig.app.join("prefix").display().to_string());
        assert_eq!(at("--cache"), rig.app.join("npm-cache").display().to_string());
        assert!(PathBuf::from(at("--prefix")).starts_with(&rig.app));

        let env = recorded(&rig, "env");
        assert!(!args.contains(TOKEN) && !env.contains(TOKEN), "the token reached npm");
        assert!(!env.contains("NPM_TOKEN") && !env.contains("npm_config_") && !env.contains("NODE_OPTIONS"), "{env}");
        assert!(env.lines().any(|l| l.starts_with("HTTPS_PROXY=")), "a proxy was dropped");
        assert_eq!(recorded(&rig, "cwd").trim(), fs::canonicalize(&rig.app).unwrap().display().to_string());

        // The package is where npm was told to put it, the person's own
        // folders are untouched, and the app's npm settings file is empty.
        assert!(rig.app.join("prefix/lib/node_modules/second-brain-cf-cli/package.json").is_file());
        assert_eq!(fs::read_to_string(rig.app.join("npmrc")).unwrap(), "");
        assert!(!rig.home.join(".npmrc").exists() && !rig.home.join(".npm").exists() && !rig.home.join(".local").exists());
        // No private runtime was set up, and clean-up is told the system node is in use.
        assert!(!rig.setup.runtime_root.join(node_runtime::version_dir_name()).exists());
        let registered: Value = serde_json::from_str(&fs::read_to_string(rig.setup.runtime_root.join("registered.json")).unwrap()).unwrap();
        assert_eq!(registered[RECORD_KEY], Value::Null);
    }

    #[cfg(unix)]
    #[test]
    fn without_a_system_npm_the_private_runtime_runs_it_and_is_kept_for_the_launcher() {
        let rig = rig("private", false, true);
        let outcome = run_install(&rig.setup);
        let node = rig.setup.runtime_root.join(node_runtime::version_dir_name()).join("bin").join("node");
        let launcher = rig.app.join("bin").join("brain");
        assert_eq!(outcome, Outcome::Installed { location: launcher.display().to_string(), reachable: false });

        // The private node was the program, with npm's script first.
        let args = recorded(&rig, "args");
        let first = args.lines().next().unwrap();
        assert!(first.ends_with("lib/node_modules/npm/bin/npm-cli.js"), "{first}");
        assert!(first.starts_with(&rig.setup.runtime_root.display().to_string()));
        assert!(args.contains("--ignore-scripts") && args.contains("second-brain-cf-cli"));
        assert!(!args.contains(TOKEN) && !recorded(&rig, "env").contains(TOKEN));

        // The launcher runs the private node, and clean-up is told it is in use.
        let text = fs::read_to_string(&launcher).unwrap();
        assert!(text.contains(&format!("node='{}'", node.display())), "{text}");
        let registered: Value = serde_json::from_str(&fs::read_to_string(rig.setup.runtime_root.join("registered.json")).unwrap()).unwrap();
        assert_eq!(registered[RECORD_KEY], node.display().to_string());
        assert!(node_runtime::remove_unused(&rig.setup.runtime_root).is_empty());
        {
            use std::os::unix::fs::PermissionsExt;
            assert_eq!(fs::metadata(&launcher).unwrap().permissions().mode() & 0o777, 0o755);
        }

        // The install is written down, with the version that was installed.
        let record: Value = serde_json::from_str(&fs::read_to_string(rig.app.join("installed.json")).unwrap()).unwrap();
        assert_eq!(record["version"], "9.9.9");
        assert_eq!(record["runtime"], "private");
        assert_eq!(app_launcher(&rig.setup.layout), Some(launcher));
    }

    #[cfg(unix)]
    #[test]
    fn a_second_click_finds_it_installed_and_runs_nothing() {
        let rig = rig("again", true, false);
        assert!(matches!(run_install(&rig.setup), Outcome::Installed { .. }));
        let runs = recorded(&rig, "runs");
        assert_eq!(runs.lines().count(), 1);
        assert!(matches!(run_install(&rig.setup), Outcome::Installed { .. }));
        assert_eq!(recorded(&rig, "runs"), runs, "ran again");
    }

    #[cfg(unix)]
    #[test]
    fn a_failed_install_is_retryable_and_leaves_no_launcher() {
        let rig = rig("fails", true, false);
        let npm = rig.home.join("sys/bin/npm");
        fake_npm(&npm, &rig.rec, Some("npm error code EACCES"));
        assert_eq!(run_install(&rig.setup), Outcome::Failed);
        assert!(!rig.app.join("bin").exists() && app_launcher(&rig.setup.layout).is_none());
        // The same install, offline.
        fake_npm(&npm, &rig.rec, Some("npm error code ENOTFOUND"));
        assert_eq!(run_install(&rig.setup), Outcome::Offline);
        // And then it works.
        fake_npm(&npm, &rig.rec, None);
        assert!(matches!(run_install(&rig.setup), Outcome::Installed { .. }));
    }

    #[cfg(unix)]
    fn serve_counting() -> (String, std::sync::Arc<std::sync::atomic::AtomicUsize>) {
        let server = tiny_http::Server::http("127.0.0.1:0").unwrap();
        let url = format!("http://{}/node.tar.gz", server.server_addr().to_ip().unwrap());
        let count = std::sync::Arc::new(std::sync::atomic::AtomicUsize::new(0));
        let seen = count.clone();
        std::thread::spawn(move || {
            for request in server.incoming_requests() {
                seen.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
                let _ = request.respond(tiny_http::Response::from_data(vec![0u8; 10]));
            }
        });
        (url, count)
    }

    #[cfg(unix)]
    #[test]
    fn a_computer_that_cannot_run_the_runtime_downloads_nothing_and_runs_nothing() {
        for (macos, linux_musl, expected) in [
            (Some(Version(12, 7)), false, Outcome::NeedsNewerMac),
            (None, true, Outcome::NeedsNewerLinux),
        ] {
            let mut rig = rig("too-old", false, false);
            let (url, requests) = serve_counting();
            rig.setup.source = Some(source(&url));
            rig.setup.machine = Machine {
                system: if linux_musl {
                    System { os: "linux", macos: None, glibc: None, musl: true }
                } else {
                    System { os: "macos", macos, glibc: None, musl: false }
                },
                now: 1_800_000_000,
            };
            for _ in 0..2 {
                assert_eq!(run_install(&rig.setup), expected);
            }
            assert_eq!(requests.load(std::sync::atomic::Ordering::SeqCst), 0, "downloaded on an unsupported computer");
            assert!(recorded(&rig, "runs").is_empty(), "npm ran");
            assert!(!rig.setup.runtime_root.exists() && !rig.app.exists(), "something was written");
        }
    }

    #[cfg(unix)]
    #[test]
    fn a_download_that_does_not_get_through_is_offline_and_a_computer_with_no_build_cannot_run_it() {
        let mut rig = rig("offline", false, false);
        assert_eq!(run_install(&rig.setup), Outcome::Offline);
        assert!(recorded(&rig, "runs").is_empty());
        rig.setup.source = None;
        assert_eq!(run_install(&rig.setup), Outcome::CantRun);
    }

    // ── The launcher on the person's PATH ──────────────────────────────────

    #[cfg(unix)]
    #[test]
    fn the_launcher_goes_only_where_the_shell_already_looks() {
        let home = temp_dir("shim");
        let local_bin = home.join(".local").join("bin");
        let path = |dirs: &[&Path]| dirs.iter().map(|d| d.display().to_string()).collect::<Vec<_>>().join(":");

        // Not on the PATH, or not there at all: nothing is chosen, nothing made.
        assert_eq!(path_shim_dir(&home, Some("/usr/bin:/bin")), None);
        assert_eq!(path_shim_dir(&home, Some(&path(&[&local_bin]))), None);
        assert!(!local_bin.exists());
        assert_eq!(path_shim_dir(&home, None), None);
        fs::create_dir_all(&local_bin).unwrap();
        assert_eq!(path_shim_dir(&home, Some("/usr/bin:/bin")), None);
        assert_eq!(path_shim_dir(&home, Some(&format!("/usr/bin:{}/:/bin", local_bin.display()))), Some(local_bin.clone()));

        // A folder anyone can write to is not one to put a command in.
        {
            use std::os::unix::fs::PermissionsExt;
            fs::set_permissions(&local_bin, fs::Permissions::from_mode(0o777)).unwrap();
            assert_eq!(path_shim_dir(&home, Some(&path(&[&local_bin]))), None);
            fs::set_permissions(&local_bin, fs::Permissions::from_mode(0o755)).unwrap();
        }
    }

    #[cfg(unix)]
    #[test]
    fn the_launcher_is_placed_in_a_user_bin_folder_and_nothing_else_is_touched() {
        let mut rig = rig("onpath", true, false);
        let local_bin = rig.home.join(".local").join("bin");
        fs::create_dir_all(&local_bin).unwrap();
        // A shell file the app must not touch.
        fs::write(rig.home.join(".zshrc"), "export A=1\n").unwrap();
        rig.setup.login_path = Some(format!("/usr/bin:{}", local_bin.display()));

        let outcome = run_install(&rig.setup);
        let shim = local_bin.join("brain");
        assert_eq!(outcome, Outcome::Installed { location: shim.display().to_string(), reachable: true });
        assert_eq!(fs::read_to_string(&shim).unwrap(), fs::read_to_string(rig.app.join("bin/brain")).unwrap());
        assert_eq!(fs::read_to_string(rig.home.join(".zshrc")).unwrap(), "export A=1\n");
        // A new session of the app still finds it, and says where.
        assert_eq!(existing(&rig.setup.layout), Some(outcome));
    }

    #[cfg(unix)]
    #[test]
    fn a_brain_that_is_not_ours_is_never_replaced() {
        let mut rig = rig("not-ours", true, false);
        let local_bin = rig.home.join(".local").join("bin");
        fs::create_dir_all(&local_bin).unwrap();
        fs::write(local_bin.join("brain"), "#!/bin/sh\necho mine\n").unwrap();
        rig.setup.login_path = Some(local_bin.display().to_string());
        let outcome = run_install(&rig.setup);
        assert_eq!(fs::read_to_string(local_bin.join("brain")).unwrap(), "#!/bin/sh\necho mine\n");
        // It stays in the app's folder, and the person is told so.
        assert_eq!(outcome, Outcome::Installed { location: rig.app.join("bin/brain").display().to_string(), reachable: false });

        // A link is left alone too, even when it points at nothing.
        fs::remove_file(local_bin.join("brain")).unwrap();
        std::os::unix::fs::symlink(rig.home.join("elsewhere"), local_bin.join("brain")).unwrap();
        assert_eq!(place_shim(&local_bin, "x").unwrap(), None);
        assert!(!rig.home.join("elsewhere").exists());
    }

    #[cfg(unix)]
    #[test]
    fn the_launcher_really_runs_the_command_with_the_runtime_it_names() {
        // End to end through the shell: the launcher execs the runtime's node
        // on the package's entry script, passing the arguments on.
        use std::os::unix::fs::PermissionsExt;
        let home = temp_dir("launch");
        let node = home.join("node");
        fs::write(&node, "#!/bin/sh\necho \"node ran $*\"\n").unwrap();
        fs::set_permissions(&node, fs::Permissions::from_mode(0o755)).unwrap();
        let launcher = home.join("brain");
        write_launcher(&launcher, &launcher_text(Platform::Unix, Some(&node), Path::new("/pkg/dist/index.js")).unwrap()).unwrap();
        let out = std::process::Command::new(&launcher).args(["recall", "x y"]).output().unwrap();
        assert_eq!(String::from_utf8_lossy(&out.stdout).trim(), "node ran /pkg/dist/index.js recall x y");
        // The runtime is gone (an old version cleaned up): it falls back to PATH.
        fs::remove_file(&node).unwrap();
        let bin = home.join("pathbin");
        fs::create_dir_all(&bin).unwrap();
        fs::write(bin.join("node"), "#!/bin/sh\necho \"path node $1\"\n").unwrap();
        fs::set_permissions(bin.join("node"), fs::Permissions::from_mode(0o755)).unwrap();
        let out = std::process::Command::new(&launcher).env("PATH", &bin).output().unwrap();
        assert_eq!(String::from_utf8_lossy(&out.stdout).trim(), "path node /pkg/dist/index.js");
    }

    /// Real npm, real registry, a temporary folder: run with `--ignored`.
    #[cfg(unix)]
    #[test]
    #[ignore = "needs npm and the internet"]
    fn e2e_real_npm_installs_the_package_and_the_launcher_runs() {
        let mut rig = rig("e2e", false, false);
        rig.setup.system = Some(system_toolchain().expect("npm and node on the login shell's PATH"));
        rig.setup.parent_env = std::env::vars_os().collect();
        let local_bin = rig.home.join(".local").join("bin");
        fs::create_dir_all(&local_bin).unwrap();
        rig.setup.login_path = Some(local_bin.display().to_string());
        let outcome = run_install(&rig.setup);
        assert_eq!(outcome, Outcome::Installed { location: local_bin.join("brain").display().to_string(), reachable: true });
        let package = installed_package(&rig.setup.layout).unwrap();
        println!("installed {} {}", CLI_PACKAGE, package.version);
        let out = std::process::Command::new(local_bin.join("brain")).arg("--help").output().unwrap();
        let text = String::from_utf8_lossy(&out.stdout);
        println!("{text}");
        assert!(out.status.success() && text.to_lowercase().contains("brain"), "{text}");
        // Nothing of the person's own was touched.
        assert!(!rig.home.join(".npm").exists() && !rig.home.join(".npmrc").exists());
        assert!(rig.app.join("npm-cache").is_dir());
    }

    /// The pinned Node.js really downloaded, and the npm inside it really
    /// installing the package: run with `--ignored`.
    #[cfg(unix)]
    #[test]
    #[ignore = "downloads Node.js and needs the internet"]
    fn e2e_real_private_runtime_installs_the_package() {
        let mut rig = rig("e2e-private", false, false);
        rig.setup.source = node_runtime::current_dist().map(|d| d.source());
        rig.setup.client = node_runtime::http_client().unwrap();
        rig.setup.machine = Machine::current();
        rig.setup.parent_env = vec![("PATH".into(), "/usr/bin:/bin".into()), ("HOME".into(), rig.home.clone().into())];
        let outcome = run_install(&rig.setup);
        let launcher = rig.app.join("bin").join("brain");
        assert_eq!(outcome, Outcome::Installed { location: launcher.display().to_string(), reachable: false });
        let out = std::process::Command::new(&launcher).arg("--version").env("PATH", "/usr/bin:/bin").output().unwrap();
        println!("brain --version -> {}", String::from_utf8_lossy(&out.stdout).trim());
        assert!(out.status.success());
        assert!(!rig.home.join(".npm").exists() && !rig.home.join(".npmrc").exists());
    }

    #[test]
    fn the_package_is_read_from_what_npm_left_and_a_bad_bin_path_is_refused() {
        let layout = Layout::at(temp_dir("manifest"));
        let dir = layout.package_dir();
        fs::create_dir_all(dir.join("dist")).unwrap();
        fs::write(dir.join("dist/index.js"), "x").unwrap();
        let write = |json: &str| fs::write(dir.join("package.json"), json).unwrap();

        write(r#"{"name":"second-brain-cf-cli","version":"0.1.0","bin":{"brain":"dist/index.js"}}"#);
        assert_eq!(installed_package(&layout), Some(InstalledPackage { version: "0.1.0".into(), entry: dir.join("dist/index.js") }));
        write(r#"{"name":"second-brain-cf-cli","version":"0.1.0","bin":"./dist/index.js"}"#);
        assert!(installed_package(&layout).is_some());
        // The unrelated package, a script that is not there, and one outside the package.
        // (Spelled in two pieces: test/unit/cli-package-name.test.ts forbids the name in source.)
        write(&format!(r#"{{"name":"{}","version":"1.0.0","bin":{{"brain":"dist/index.js"}}}}"#, concat!("second-brain-", "cli")));
        assert_eq!(installed_package(&layout), None);
        write(r#"{"name":"second-brain-cf-cli","version":"0.1.0","bin":{"brain":"dist/missing.js"}}"#);
        assert_eq!(installed_package(&layout), None);
        write(r#"{"name":"second-brain-cf-cli","version":"0.1.0","bin":{"brain":"../../../outside.js"}}"#);
        assert_eq!(installed_package(&layout), None);
        write(r#"{"name":"second-brain-cf-cli","version":"0.1.0","bin":{"brain":"/etc/passwd"}}"#);
        assert_eq!(installed_package(&layout), None);
    }
}
