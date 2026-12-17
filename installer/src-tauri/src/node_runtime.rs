//! A private Node.js for the session hooks, for computers that do not have one.
//!
//! Every hook is a Node script, and the installers run `node` for their own
//! merge steps. The people this app is for should never be told to install a
//! developer tool, so when "Save my sessions automatically" is on and no
//! usable `node` resolves in the login shell, Connect downloads the official
//! Node.js build for this computer into an app-owned folder and points the
//! hooks at it. No admin rights, no system installer, no PATH change.
//!
//! Integrity: one Node.js version is pinned here, with the SHA-256 of each
//! platform's archive taken from that release's SHASUMS256.txt when the pin
//! was set. A download is checked against the embedded hash before a single
//! entry is extracted; nothing fetched at runtime is trusted to say what the
//! hash should be. Extraction refuses absolute paths, `..`, entries written
//! through a symlink, and symlinks that point outside the install folder. It
//! happens in a staging folder that is renamed into place only when complete.
//!
//! Updating the pin: change [`NODE_VERSION`] and every entry of [`DISTS`]
//! (hash and size), from `https://nodejs.org/dist/v<version>/SHASUMS256.txt`.
//! The next Connect downloads the new version and re-registers that tool's
//! hooks at the new path. Hooks registered for other tools keep pointing at
//! the old version's folder until Connect is clicked for them too, so an old
//! version is deleted only once no tool is recorded as using it (see
//! [`record_hooks`] and [`remove_unused`]).
//!
//! On Windows the hooks do not name the version folder at all: they run the
//! app's own `sb-node.exe` (a hard link to this runtime's node.exe in a folder
//! with no spaces, see [`crate::node_launcher`]), so a hook command parses in
//! every shell, and clean-up can delete a version without breaking one.
//!
//! Follow-up, not done here: re-running the hook installers on app start when
//! the pinned version changed. It needs a download outside a click, and a
//! failed one would have to be reported somewhere, so for now the old
//! runtime is simply kept until each tool is connected again.

use sha2::{Digest, Sha256};
use std::fs;
use std::io::{self, Read, Write};
use std::path::{Path, PathBuf};
use std::time::Duration;

/// The pinned Node.js release: v26 "Lithium", Active LTS, released 2026-11-10.
pub const NODE_VERSION: &str = "26.13.1";

/// The oldest system Node the hooks run on: they use the global `fetch`.
pub const MIN_NODE_MAJOR: u32 = 18;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ArchiveKind {
    TarGz,
    Zip,
}

impl ArchiveKind {
    fn extension(self) -> &'static str {
        match self {
            ArchiveKind::TarGz => "tar.gz",
            ArchiveKind::Zip => "zip",
        }
    }
}

/// One official build of the pinned version.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Dist {
    /// Node's own name for the platform, as in `node-v<ver>-<platform>.<ext>`.
    pub platform: &'static str,
    pub kind: ArchiveKind,
    pub sha256: &'static str,
    /// Exact archive size in bytes; a larger download is cut off.
    pub size: u64,
}

/// (Rust `OS`, Rust `ARCH`) to the build for it. Hashes are copied from
/// https://nodejs.org/dist/v26.13.1/SHASUMS256.txt. macOS and Linux use the
/// .tar.gz builds (gzip needs no extra native library), Windows the .zip.
const DISTS: [(&str, &str, Dist); 6] = [
    (
        "macos",
        "aarch64",
        Dist {
            platform: "darwin-arm64",
            kind: ArchiveKind::TarGz,
            sha256: "aec2514ea1ceb2ba52455e9ec65986f6749a06dd759e5db2a72e6889668c9735",
            size: 58_340_590,
        },
    ),
    (
        "macos",
        "x86_64",
        Dist {
            platform: "darwin-x64",
            kind: ArchiveKind::TarGz,
            sha256: "82bb96078a24ca50b9c9a38f2379e6be6d87171fcd400fc14c8934b3bce96e2f",
            size: 59_799_324,
        },
    ),
    (
        "linux",
        "x86_64",
        Dist {
            platform: "linux-x64",
            kind: ArchiveKind::TarGz,
            sha256: "518674de2b621728a5e4486f5fb3b7d2900bb3cc4aa97969edaa463db99f9778",
            size: 62_904_977,
        },
    ),
    (
        "linux",
        "aarch64",
        Dist {
            platform: "linux-arm64",
            kind: ArchiveKind::TarGz,
            sha256: "80a330b35415382878df18d41afbd106ea89bfb3be0087d6608e289a14c5cc7d",
            size: 62_600_078,
        },
    ),
    (
        "windows",
        "x86_64",
        Dist {
            platform: "win-x64",
            kind: ArchiveKind::Zip,
            sha256: "e2edda75bfb089654705cf65a13b58933bfd5f57148e8ebda916f58a2474f1f7",
            size: 41_166_246,
        },
    ),
    (
        "windows",
        "aarch64",
        Dist {
            platform: "win-arm64",
            kind: ArchiveKind::Zip,
            sha256: "181ebe431b90787113a9e4fc80d38ce86d37888a353a0386de44d2872e48cb97",
            size: 37_036_542,
        },
    ),
];

impl Dist {
    pub fn file_name(&self) -> String {
        format!("{}.{}", self.top_dir(), self.kind.extension())
    }

    /// The single folder every archive entry sits under.
    pub fn top_dir(&self) -> String {
        format!("node-v{NODE_VERSION}-{}", self.platform)
    }

    pub fn url(&self) -> String {
        format!("https://nodejs.org/dist/v{NODE_VERSION}/{}", self.file_name())
    }

    /// Where to fetch it and what it must hash to.
    pub fn source(&self) -> Source {
        Source {
            url: self.url(),
            sha256: self.sha256.to_string(),
            size: self.size,
            kind: self.kind,
            top_dir: self.top_dir(),
        }
    }
}

pub fn dist_for(os: &str, arch: &str) -> Option<Dist> {
    DISTS
        .iter()
        .find(|(o, a, _)| *o == os && *a == arch)
        .map(|(_, _, d)| *d)
}

pub fn current_dist() -> Option<Dist> {
    dist_for(std::env::consts::OS, std::env::consts::ARCH)
}

/// Megabytes to tell the person before a download, rounded up.
pub fn download_megabytes() -> Option<u64> {
    current_dist().map(|d| d.size.div_ceil(1_000_000))
}

/// What to download and how to check it. Separate from [`Dist`] so tests can
/// point it at a local server and a hash of their own archive.
#[derive(Debug, Clone)]
pub struct Source {
    pub url: String,
    pub sha256: String,
    pub size: u64,
    pub kind: ArchiveKind,
    pub top_dir: String,
}

#[derive(Debug, thiserror::Error)]
pub enum RuntimeError {
    #[error("no Node.js build for this computer")]
    Unsupported,
    #[error("no app data folder on this computer")]
    NoDataDir,
    #[error("download failed: {0}")]
    Download(String),
    #[error("the download is larger than expected")]
    TooLarge,
    #[error("the download does not match the expected checksum")]
    Checksum,
    #[error("refused archive entry {0:?}")]
    UnsafeEntry(String),
    #[error("the installed Node.js does not run")]
    Broken,
    /// Known before downloading anything: this system is too old for the
    /// pinned Node.js, or an earlier attempt already showed it does not run
    /// here (see [`Machine`] and the unusable marker).
    #[error("Node.js cannot run on this computer ({0:?})")]
    CantRun(CantRun),
    #[error(transparent)]
    Io(#[from] io::Error),
}

/// Why the private Node.js is not going to be set up on this computer.
#[derive(Debug, Clone, Copy, PartialEq, Eq, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub enum CantRun {
    /// macOS older than [`MIN_MACOS`].
    MacTooOld,
    /// Linux with a C library older than [`MIN_GLIBC`], or musl.
    LinuxTooOld,
    /// Anything else: no build for this computer, a download that failed its
    /// checksum, or one that was installed and did not run.
    Other,
}

/// How a failed setup is told to the person.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Failure {
    /// The download did not get through: offline, a proxy, a stalled
    /// connection. Trying again later can work.
    Offline,
    /// This computer cannot run it. Trying again does not help, and nothing is
    /// downloaded again until something about the computer changes.
    CantRun(CantRun),
    /// Anything else (disk, permissions): trying again may work.
    Other,
}

impl RuntimeError {
    pub fn failure(&self) -> Failure {
        match self {
            RuntimeError::Download(_) | RuntimeError::TooLarge => Failure::Offline,
            RuntimeError::CantRun(why) => Failure::CantRun(*why),
            RuntimeError::Unsupported
            | RuntimeError::Checksum
            | RuntimeError::UnsafeEntry(_)
            | RuntimeError::Broken => Failure::CantRun(CantRun::Other),
            RuntimeError::NoDataDir | RuntimeError::Io(_) => Failure::Other,
        }
    }
}

// ── Can this computer run it? ───────────────────────────────────────────────

/// `major.minor` of an operating system or C library.
#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord)]
pub struct Version(pub u32, pub u32);

/// Node.js 26 needs macOS 13.5 (Ventura) or later.
pub const MIN_MACOS: Version = Version(13, 5);
/// Official Linux builds need glibc 2.28 or later, and are not built for musl.
pub const MIN_GLIBC: Version = Version(2, 28);

/// `13.5.1` -> 13.5, `15` -> 15.0.
pub fn parse_version(text: &str) -> Option<Version> {
    let mut parts = text.trim().split('.');
    let major = parts.next()?.trim().parse().ok()?;
    let minor = match parts.next() {
        Some(m) => m.trim().parse().ok()?,
        None => 0,
    };
    Some(Version(major, minor))
}

/// What the pinned Node.js cares about in this computer. Built by hand in
/// tests, so the gating is checked for every system from any one.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct System {
    pub os: &'static str,
    /// macOS product version, when known.
    pub macos: Option<Version>,
    /// glibc version on Linux, when known.
    pub glibc: Option<Version>,
    pub musl: bool,
}

impl System {
    /// Blocking: macOS asks `sw_vers`.
    pub fn current() -> System {
        System {
            os: std::env::consts::OS,
            macos: macos_version(),
            glibc: glibc_version(),
            musl: cfg!(all(target_os = "linux", target_env = "musl")),
        }
    }

    /// Too old to run the pinned Node.js. Unknown is not too old: a version
    /// that could not be read does not block a download, and the run check
    /// after it still catches a build that does not start.
    pub fn too_old(&self) -> Option<CantRun> {
        match self.os {
            "macos" => self.macos.filter(|v| *v < MIN_MACOS).map(|_| CantRun::MacTooOld),
            "linux" if self.musl || self.glibc.is_some_and(|v| v < MIN_GLIBC) => Some(CantRun::LinuxTooOld),
            _ => None,
        }
    }

    /// Changes when the computer's system changes (an OS update), so a
    /// remembered failure stops applying once it could be different.
    fn signature(&self) -> String {
        let version = self.macos.or(self.glibc).map(|Version(a, b)| format!("{a}.{b}")).unwrap_or_default();
        format!("{} {version}{}", self.os, if self.musl { " musl" } else { "" })
    }
}

#[cfg(target_os = "macos")]
fn macos_version() -> Option<Version> {
    let out = std::process::Command::new("/usr/bin/sw_vers")
        .arg("-productVersion")
        .stdin(std::process::Stdio::null())
        .output()
        .ok()?;
    out.status.success().then(|| parse_version(&String::from_utf8_lossy(&out.stdout))).flatten()
}

#[cfg(not(target_os = "macos"))]
fn macos_version() -> Option<Version> {
    None
}

#[cfg(all(target_os = "linux", target_env = "gnu"))]
fn glibc_version() -> Option<Version> {
    // SAFETY: returns a pointer to a static NUL-terminated string.
    let text = unsafe {
        let ptr = libc::gnu_get_libc_version();
        if ptr.is_null() {
            return None;
        }
        std::ffi::CStr::from_ptr(ptr).to_str().ok()?
    };
    parse_version(text)
}

#[cfg(not(all(target_os = "linux", target_env = "gnu")))]
fn glibc_version() -> Option<Version> {
    None
}

/// The computer and the moment, handed in so tests can set both.
#[derive(Debug, Clone)]
pub struct Machine {
    pub system: System,
    /// Seconds since the Unix epoch.
    pub now: u64,
}

impl Machine {
    /// Blocking.
    pub fn current() -> Machine {
        Machine { system: System::current(), now: unix_now() }
    }
}

fn unix_now() -> u64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_secs())
        .unwrap_or(0)
}

/// Why a Connect would not set up the private Node.js here, known without
/// downloading anything. `None` = it is worth trying. Blocking (reads a file).
pub fn cant_run_here(machine: &Machine, root: &Path) -> Option<CantRun> {
    if current_dist().is_none() {
        return Some(CantRun::Other);
    }
    machine.system.too_old().or_else(|| known_unusable(root, machine).then_some(CantRun::Other))
}

// ── A runtime that was tried and does not work here ─────────────────────────
//
// A download that fails its checksum, or an install that does not run
// `node --version`, would otherwise be fetched again (58 MB) on every Connect.
// The failure is written down instead, and Connect says so without
// downloading. It stops applying when the pinned version changes, when the
// computer's OS version changes, and after a week (a checksum can fail once
// for reasons that pass).

const UNUSABLE_FILE: &str = "unusable.json";
const UNUSABLE_FOR_SECS: u64 = 7 * 24 * 3600;

fn known_unusable(root: &Path, machine: &Machine) -> bool {
    let Ok(text) = fs::read_to_string(root.join(UNUSABLE_FILE)) else {
        return false;
    };
    let Ok(note) = serde_json::from_str::<serde_json::Value>(&text) else {
        return false;
    };
    note["version"] == NODE_VERSION
        && note["signature"] == machine.system.signature().as_str()
        && note["at"].as_u64().is_some_and(|at| machine.now.saturating_sub(at) < UNUSABLE_FOR_SECS)
}

fn note_unusable(root: &Path, machine: &Machine, why: &str) {
    let note = serde_json::json!({
        "version": NODE_VERSION,
        "signature": machine.system.signature(),
        "at": machine.now,
        "why": why,
    });
    let _ = fs::create_dir_all(root);
    let _ = fs::write(root.join(UNUSABLE_FILE), note.to_string());
}

fn clear_unusable(root: &Path) {
    let _ = fs::remove_file(root.join(UNUSABLE_FILE));
}

// ── Where it lives ──────────────────────────────────────────────────────────

/// `<app data>/com.secondbrain.desktop/runtime`, beside `integrations`.
pub fn runtime_root() -> Option<PathBuf> {
    dirs::data_dir().map(|d| d.join(crate::hook_install::APP_IDENTIFIER).join("runtime"))
}

/// Folder name for the pinned version inside the runtime root.
pub fn version_dir_name() -> String {
    format!("node-v{NODE_VERSION}")
}

/// The node binary inside an installed version folder.
pub fn node_exe(install_dir: &Path) -> PathBuf {
    if cfg!(windows) {
        install_dir.join("node.exe")
    } else {
        install_dir.join("bin").join("node")
    }
}

// ── System Node ─────────────────────────────────────────────────────────────

/// Major version from `node --version` output such as `v22.11.0`.
pub fn parse_major(version_output: &str) -> Option<u32> {
    let v = version_output.trim().strip_prefix('v')?;
    v.split('.').next()?.parse().ok()
}

/// The person's own Node is used when it is new enough; a download is only
/// for when there is none, or it is too old.
pub fn system_is_usable(major: Option<u32>) -> bool {
    major.is_some_and(|m| m >= MIN_NODE_MAJOR)
}

/// The person's own `node`, as the login shell resolves it.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SystemNode {
    pub major: u32,
    /// Where it lives, when the shell said so with an absolute path. The hooks
    /// are registered with this, not a bare `node`, so they do not depend on
    /// the PATH a tool happens to start them with.
    pub path: Option<PathBuf>,
}

/// An absolute path, spelled for any platform: the shell's answer is parsed
/// the same way wherever the tests run.
fn looks_absolute(path: &str) -> bool {
    let bytes = path.as_bytes();
    path.starts_with('/')
        || path.starts_with("\\\\")
        || (bytes.len() >= 3 && bytes[0].is_ascii_alphabetic() && bytes[1] == b':' && matches!(bytes[2], b'\\' | b'/'))
}

/// Reads the output of [`SYSTEM_NODE_SCRIPT`]: the version line, then where
/// `node` is. Only the first path counts (`where` can list several).
pub fn parse_system_node(output: &str) -> Option<SystemNode> {
    let mut lines = output.lines().map(str::trim).filter(|l| !l.is_empty());
    let major = parse_major(lines.next()?)?;
    let path = lines.next().filter(|l| looks_absolute(l)).map(PathBuf::from);
    Some(SystemNode { major, path })
}

#[cfg(windows)]
const SYSTEM_NODE_SCRIPT: &str = "node --version && where node";
#[cfg(not(windows))]
const SYSTEM_NODE_SCRIPT: &str = "node --version && command -v node";

/// The `node` the login shell resolves, if any. Blocking.
pub fn system_node() -> Option<SystemNode> {
    let out = crate::cli_config::login_shell_output_timeout(SYSTEM_NODE_SCRIPT, Duration::from_secs(20))
        .ok()??;
    if !out.status.success() {
        return None;
    }
    parse_system_node(&String::from_utf8_lossy(&out.stdout))
}

/// Major version of the `node` the login shell resolves, if any. Blocking.
pub fn system_node_major() -> Option<u32> {
    system_node().map(|n| n.major)
}

// ── Checking and unpacking ──────────────────────────────────────────────────

pub fn sha256_file(path: &Path) -> io::Result<String> {
    let mut file = fs::File::open(path)?;
    let mut hasher = Sha256::new();
    let mut buf = vec![0u8; 1 << 16];
    loop {
        let n = file.read(&mut buf)?;
        if n == 0 {
            break;
        }
        hasher.update(&buf[..n]);
    }
    Ok(hex(&hasher.finalize()))
}

fn hex(bytes: &[u8]) -> String {
    bytes.iter().map(|b| format!("{b:02x}")).collect()
}

/// An archive path, checked: under `top`, no absolute part, no `..`, no
/// drive letter. Returns the path below `top`, or `None` for `top` itself.
/// Both separators count, so a `\` cannot smuggle a `..` past the check.
fn checked_relative(raw: &str, top: &str) -> Result<Option<PathBuf>, RuntimeError> {
    let unsafe_entry = || RuntimeError::UnsafeEntry(raw.to_string());
    if raw.starts_with('/') || raw.starts_with('\\') || raw.contains(':') || raw.contains('\0') {
        return Err(unsafe_entry());
    }
    let mut parts = raw.split(['/', '\\']).filter(|p| !p.is_empty() && *p != ".");
    if parts.next() != Some(top) {
        return Err(unsafe_entry());
    }
    let mut rel = PathBuf::new();
    for part in parts {
        if part == ".." {
            return Err(unsafe_entry());
        }
        rel.push(part);
    }
    Ok(if rel.as_os_str().is_empty() { None } else { Some(rel) })
}

/// Refuses to write `rel` when it, or any folder above it, is already a
/// symlink in `dest`: writing through a link is how an archive escapes even
/// when every link it contains looks harmless on its own.
fn refuse_symlinked_path(dest: &Path, rel: &Path, raw: &str) -> Result<(), RuntimeError> {
    let mut at = dest.to_path_buf();
    for part in rel.components() {
        at.push(part);
        if let Ok(meta) = fs::symlink_metadata(&at) {
            if meta.file_type().is_symlink() {
                return Err(RuntimeError::UnsafeEntry(raw.to_string()));
            }
        }
    }
    Ok(())
}

/// A symlink at `rel` pointing at `target` stays inside the install folder:
/// relative, and its `..` steps never climb above the folder root.
fn symlink_stays_inside(rel: &Path, target: &str) -> bool {
    if target.is_empty() || target.starts_with('/') || target.starts_with('\\') || target.contains(':') {
        return false;
    }
    let mut depth: Vec<&str> = rel
        .parent()
        .map(|p| p.iter().filter_map(|s| s.to_str()).collect())
        .unwrap_or_default();
    for part in target.split(['/', '\\']) {
        match part {
            "" | "." => {}
            ".." => {
                if depth.pop().is_none() {
                    return false;
                }
            }
            p => depth.push(p),
        }
    }
    true
}

fn write_file(out: &Path, reader: &mut impl Read, mode: Option<u32>) -> io::Result<()> {
    if let Some(parent) = out.parent() {
        fs::create_dir_all(parent)?;
    }
    let mut file = fs::File::create(out)?;
    io::copy(reader, &mut file)?;
    file.flush()?;
    #[cfg(unix)]
    if let Some(mode) = mode {
        use std::os::unix::fs::PermissionsExt;
        // Keep the execute bits, never setuid/setgid or world-writable.
        fs::set_permissions(out, fs::Permissions::from_mode(mode & 0o755))?;
    }
    #[cfg(not(unix))]
    let _ = mode;
    Ok(())
}

fn extract_tar_gz(archive: &Path, dest: &Path, top: &str) -> Result<(), RuntimeError> {
    use tar::EntryType;
    let file = fs::File::open(archive)?;
    let mut tar = tar::Archive::new(flate2::read::GzDecoder::new(io::BufReader::new(file)));
    for entry in tar.entries()? {
        let mut entry = entry?;
        let kind = entry.header().entry_type();
        if matches!(kind, EntryType::XGlobalHeader | EntryType::XHeader) {
            continue;
        }
        let raw = String::from_utf8_lossy(&entry.path_bytes()).into_owned();
        let Some(rel) = checked_relative(&raw, top)? else {
            continue;
        };
        refuse_symlinked_path(dest, &rel, &raw)?;
        let out = dest.join(&rel);
        match kind {
            EntryType::Directory => fs::create_dir_all(&out)?,
            EntryType::Regular | EntryType::Continuous => {
                let mode = entry.header().mode().ok();
                write_file(&out, &mut entry, mode)?;
            }
            EntryType::Symlink => {
                let target = entry
                    .link_name_bytes()
                    .map(|b| String::from_utf8_lossy(&b).into_owned())
                    .unwrap_or_default();
                if !symlink_stays_inside(&rel, &target) {
                    return Err(RuntimeError::UnsafeEntry(format!("{raw} -> {target}")));
                }
                if let Some(parent) = out.parent() {
                    fs::create_dir_all(parent)?;
                }
                #[cfg(unix)]
                std::os::unix::fs::symlink(&target, &out)?;
                #[cfg(not(unix))]
                return Err(RuntimeError::UnsafeEntry(raw));
            }
            // Hard links, devices, FIFOs: none belong in a Node.js build.
            _ => return Err(RuntimeError::UnsafeEntry(raw)),
        }
    }
    Ok(())
}

fn extract_zip(archive: &Path, dest: &Path, top: &str) -> Result<(), RuntimeError> {
    let file = fs::File::open(archive)?;
    let mut zip = zip::ZipArchive::new(io::BufReader::new(file))
        .map_err(|e| RuntimeError::Io(io::Error::new(io::ErrorKind::InvalidData, e)))?;
    for i in 0..zip.len() {
        let mut entry = zip
            .by_index(i)
            .map_err(|e| RuntimeError::Io(io::Error::new(io::ErrorKind::InvalidData, e)))?;
        // zip 9 returns the name as a `Result`: an unreadable or inconsistent
        // name is refused outright rather than guessed at.
        let raw = entry
            .name()
            .map_err(|e| RuntimeError::Io(io::Error::new(io::ErrorKind::InvalidData, e)))?
            .into_owned();
        if entry.is_symlink() {
            return Err(RuntimeError::UnsafeEntry(raw));
        }
        let Some(rel) = checked_relative(&raw, top)? else {
            continue;
        };
        refuse_symlinked_path(dest, &rel, &raw)?;
        let out = dest.join(&rel);
        if entry.is_dir() {
            fs::create_dir_all(&out)?;
        } else {
            let mode = entry.unix_mode();
            write_file(&out, &mut entry, mode)?;
        }
    }
    Ok(())
}

pub(crate) fn unique_suffix() -> String {
    let nanos = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_nanos())
        .unwrap_or(0);
    format!("{}-{nanos}", std::process::id())
}

/// Checks `archive` against `source.sha256`, unpacks it into a staging folder
/// under `root` and renames that to `root/<name>`. The archive is deleted
/// either way, and a failure leaves nothing new behind: no staging folder,
/// no partial install. Blocking.
pub fn install_from_archive(
    archive: &Path,
    source: &Source,
    root: &Path,
    name: &str,
) -> Result<PathBuf, RuntimeError> {
    let result = (|| {
        if sha256_file(archive)? != source.sha256.to_ascii_lowercase() {
            return Err(RuntimeError::Checksum);
        }
        let staging = root.join(format!(".staging-{name}-{}", unique_suffix()));
        fs::create_dir_all(&staging)?;
        let unpacked = match source.kind {
            ArchiveKind::TarGz => extract_tar_gz(archive, &staging, &source.top_dir),
            ArchiveKind::Zip => extract_zip(archive, &staging, &source.top_dir),
        };
        if let Err(e) = unpacked {
            let _ = fs::remove_dir_all(&staging);
            return Err(e);
        }
        let dest = root.join(name);
        // Only a copy that failed its run check is ever here (see `installed`).
        if fs::symlink_metadata(&dest).is_ok() {
            let _ = fs::remove_dir_all(&dest);
        }
        if let Err(e) = rename_with_retry(&staging, &dest, RENAME_BACKOFF, |from, to| fs::rename(from, to)) {
            let _ = fs::remove_dir_all(&staging);
            return Err(e.into());
        }
        Ok(dest)
    })();
    let _ = fs::remove_file(archive);
    result
}

/// Waits between tries of the final rename. Antivirus and the search indexer
/// often hold a freshly unpacked folder for a moment on Windows, which makes
/// the rename fail with "access denied" for no lasting reason.
const RENAME_BACKOFF: &[Duration] = &[
    Duration::from_millis(100),
    Duration::from_millis(250),
    Duration::from_millis(500),
    Duration::from_millis(1000),
    Duration::from_millis(2000),
];

/// `rename`, tried again after each of `delays` while it keeps failing.
fn rename_with_retry(
    from: &Path,
    to: &Path,
    delays: &[Duration],
    mut rename: impl FnMut(&Path, &Path) -> io::Result<()>,
) -> io::Result<()> {
    let mut delays = delays.iter();
    loop {
        match rename(from, to) {
            Ok(()) => return Ok(()),
            Err(e) => match delays.next() {
                Some(wait) => std::thread::sleep(*wait),
                None => return Err(e),
            },
        }
    }
}

// ── Downloading ─────────────────────────────────────────────────────────────

/// The app's usual reqwest client (rustls; proxies from HTTPS_PROXY and
/// friends, as reqwest reads them by default), with deadlines so a stalled
/// connection ends in a clear failure instead of a spinner that never stops.
pub fn http_client() -> reqwest::Result<reqwest::Client> {
    reqwest::Client::builder()
        .connect_timeout(Duration::from_secs(20))
        .read_timeout(Duration::from_secs(60))
        .timeout(Duration::from_secs(30 * 60))
        .user_agent(concat!("SecondBrainDesktop/", env!("CARGO_PKG_VERSION")))
        .build()
}

/// Streams `source.url` to `dest`, calling `progress(received, total)` as
/// bytes arrive. Anything bigger than `source.size` is cut off. On failure
/// `dest` is removed.
pub async fn download(
    client: &reqwest::Client,
    source: &Source,
    dest: &Path,
    mut progress: impl FnMut(u64, u64) + Send,
) -> Result<(), RuntimeError> {
    let result = async {
        let mut response = client
            .get(&source.url)
            .send()
            .await
            .and_then(|r| r.error_for_status())
            .map_err(|e| RuntimeError::Download(e.to_string()))?;
        let mut file = fs::File::create(dest)?;
        let mut received: u64 = 0;
        progress(0, source.size);
        while let Some(chunk) = response
            .chunk()
            .await
            .map_err(|e| RuntimeError::Download(e.to_string()))?
        {
            received += chunk.len() as u64;
            if received > source.size {
                return Err(RuntimeError::TooLarge);
            }
            file.write_all(&chunk)?;
            progress(received, source.size);
        }
        file.flush()?;
        Ok(())
    }
    .await;
    if result.is_err() {
        let _ = fs::remove_file(dest);
    }
    result
}

/// The pinned version under `root` when it is there and runs.
pub fn installed(root: &Path) -> Option<PathBuf> {
    let exe = node_exe(&root.join(version_dir_name()));
    reports_pinned_version(&exe).then_some(exe)
}

pub(crate) fn reports_pinned_version(exe: &Path) -> bool {
    if !exe.is_file() {
        return false;
    }
    let mut cmd = std::process::Command::new(exe);
    cmd.arg("--version").stdin(std::process::Stdio::null());
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        // No console window flashing up behind the app.
        const CREATE_NO_WINDOW: u32 = 0x0800_0000;
        cmd.creation_flags(CREATE_NO_WINDOW);
    }
    cmd.output()
        .map(|out| out.status.success() && String::from_utf8_lossy(&out.stdout).trim() == format!("v{NODE_VERSION}"))
        .unwrap_or(false)
}

// ── Locks ──────────────────────────────────────────────────────────────────
//
// Two locks, both separate from hook_install's, which only covers the
// integrations folder:
//
//   * INSTALL_LOCK makes the download single-flight. Whoever holds it checks
//     for an installed runtime first, so a second Connect that needs one
//     waits for the first download and then uses its result; it never
//     downloads again or writes into the same staging folder. A Connect for
//     a tool whose system `node` is fine never takes it.
//   * USERS keeps garbage collection away from a runtime someone is about to
//     use. Every hooks Connect holds a read lease from before it picks a node
//     until its choice is recorded; [`remove_unused_if_idle`] only runs when it
//     can take the write side without waiting, so it skips (and the next
//     Connect retries) instead of deleting a version between another
//     Connect's download and its record.

/// One download at a time: two Connect clicks share the first one's result.
static INSTALL_LOCK: tokio::sync::Mutex<()> = tokio::sync::Mutex::const_new(());

static USERS: tokio::sync::RwLock<()> = tokio::sync::RwLock::const_new(());

/// Serializes the read-modify-write of the record file.
static RECORD_LOCK: std::sync::Mutex<()> = std::sync::Mutex::new(());

/// Tests that hold a [`lease`] and tests that expect [`remove_unused_if_idle`]
/// to find the runtime idle share one process, so they take turns.
#[cfg(test)]
pub(crate) static USERS_TEST_GATE: std::sync::Mutex<()> = std::sync::Mutex::new(());

/// Held by a hooks Connect from picking its node until [`record_hooks`] has
/// noted it, so no other Connect's clean-up removes that node in between.
pub async fn lease() -> tokio::sync::RwLockReadGuard<'static, ()> {
    USERS.read().await
}

/// [`remove_unused`], unless another Connect holds a [`lease`]. Never waits.
pub fn remove_unused_if_idle(root: &Path) -> Vec<PathBuf> {
    match USERS.try_write() {
        Ok(_only_one) => remove_unused(root),
        Err(_) => Vec::new(),
    }
}

/// Removes downloads and staging folders a crash or a quit left behind.
fn remove_leftovers(root: &Path) {
    let Ok(entries) = fs::read_dir(root) else { return };
    for entry in entries.flatten() {
        let name = entry.file_name().to_string_lossy().to_string();
        if name.starts_with(".download-") {
            let _ = fs::remove_file(entry.path());
        } else if name.starts_with(".staging-") {
            let _ = fs::remove_dir_all(entry.path());
        }
    }
}

/// The pinned Node under `root`, downloading and installing it first when it
/// is not there yet. Returns the node binary.
///
/// Nothing is downloaded when `machine` is too old for this Node.js, or when
/// an earlier attempt already showed it does not work here: those return
/// [`RuntimeError::CantRun`] at once, however many times Connect is clicked.
pub async fn ensure_at(
    root: &Path,
    source: &Source,
    client: &reqwest::Client,
    machine: &Machine,
    mut progress: impl FnMut(u64, u64) + Send,
) -> Result<PathBuf, RuntimeError> {
    if let Some(why) = machine.system.too_old() {
        return Err(RuntimeError::CantRun(why));
    }
    let _guard = match INSTALL_LOCK.try_lock() {
        Ok(guard) => guard,
        Err(_) => {
            // Another Connect is downloading. Say "setting up" on this row
            // too, then use what that one installs.
            progress(0, source.size);
            INSTALL_LOCK.lock().await
        }
    };
    if let Some(exe) = installed(root) {
        return Ok(exe);
    }
    // Checked under the lock: a Connect that waited for a download that then
    // failed must not start the same download over.
    if known_unusable(root, machine) {
        return Err(RuntimeError::CantRun(CantRun::Other));
    }
    let result = fetch_and_install(root, source, client, progress).await;
    match &result {
        Ok(_) => clear_unusable(root),
        Err(RuntimeError::Checksum) => note_unusable(root, machine, "checksum"),
        Err(RuntimeError::Broken) => note_unusable(root, machine, "does not run"),
        Err(_) => {}
    }
    result
}

async fn fetch_and_install(
    root: &Path,
    source: &Source,
    client: &reqwest::Client,
    progress: impl FnMut(u64, u64) + Send,
) -> Result<PathBuf, RuntimeError> {
    fs::create_dir_all(root)?;
    remove_leftovers(root);
    let archive = root.join(format!(".download-{}", unique_suffix()));
    download(client, source, &archive, progress).await?;
    let (root_owned, source_owned) = (root.to_path_buf(), source.clone());
    let dir = tauri::async_runtime::spawn_blocking(move || {
        install_from_archive(&archive, &source_owned, &root_owned, &version_dir_name())
    })
    .await
    .map_err(|e| RuntimeError::Io(io::Error::other(e.to_string())))??;
    let exe = node_exe(&dir);
    if reports_pinned_version(&exe) {
        Ok(exe)
    } else {
        let _ = fs::remove_dir_all(&dir);
        Err(RuntimeError::Broken)
    }
}

/// [`ensure_at`] for this computer's build, in the app's runtime folder.
pub async fn ensure(progress: impl FnMut(u64, u64) + Send) -> Result<PathBuf, RuntimeError> {
    let root = runtime_root().ok_or(RuntimeError::NoDataDir)?;
    let dist = current_dist().ok_or(RuntimeError::Unsupported)?;
    let machine = tauri::async_runtime::spawn_blocking(Machine::current)
        .await
        .map_err(|e| RuntimeError::Io(io::Error::other(e.to_string())))?;
    let client = http_client().map_err(|e| RuntimeError::Download(e.to_string()))?;
    ensure_at(&root, &dist.source(), &client, &machine, progress).await
}

// ── Which tool uses which runtime ───────────────────────────────────────────

const RECORD_FILE: &str = "registered.json";

/// The record of which node each tool's hooks use. A missing file is an empty
/// record; one that exists but cannot be read or understood is an error, never
/// an empty record: clean-up decides what to delete from it, so a record that
/// could not be read must not look like "nothing is in use".
fn read_record(root: &Path) -> io::Result<serde_json::Map<String, serde_json::Value>> {
    let text = match fs::read_to_string(root.join(RECORD_FILE)) {
        Ok(text) => text,
        Err(e) if e.kind() == io::ErrorKind::NotFound => return Ok(Default::default()),
        Err(e) => return Err(e),
    };
    serde_json::from_str::<serde_json::Value>(&text)
        .ok()
        .and_then(|v| v.as_object().cloned())
        .ok_or_else(|| io::Error::new(io::ErrorKind::InvalidData, "registered.json is not a record"))
}

/// Notes which node a tool's hooks were just registered with (`None` = the
/// system's `node`). Called only after that tool's installer succeeded. An
/// error means nothing was written, and the caller must not clean up: see
/// [`remove_unused`].
pub fn record_hooks(root: &Path, tool_folder: &str, node: Option<&Path>) -> io::Result<()> {
    let _guard = RECORD_LOCK.lock().unwrap_or_else(|e| e.into_inner());
    let mut record = read_record(root)?;
    record.insert(
        tool_folder.to_string(),
        node.map_or(serde_json::Value::Null, |p| p.display().to_string().into()),
    );
    fs::create_dir_all(root)?;
    let tmp = root.join(format!("{RECORD_FILE}.tmp-{}", unique_suffix()));
    let written = fs::write(&tmp, serde_json::to_string_pretty(&record)? + "\n")
        .and_then(|()| fs::rename(&tmp, root.join(RECORD_FILE)));
    if written.is_err() {
        let _ = fs::remove_file(&tmp);
    }
    written
}

/// Deletes every `node-v*` folder no tool's hooks are recorded as using.
/// Safe to call after any Connect: a version some tool still points at stays
/// until that tool is connected again with the new one. Returns what it removed.
///
/// Deletes nothing unless the record was read: an unreadable or damaged
/// record means "unknown", not "nothing is in use". Callers also run it only
/// after their own [`record_hooks`] succeeded.
pub fn remove_unused(root: &Path) -> Vec<PathBuf> {
    let _guard = RECORD_LOCK.lock().unwrap_or_else(|e| e.into_inner());
    let record = match read_record(root) {
        Ok(record) => record,
        Err(e) => {
            log::warn!("kept the Node.js runtime folders: could not read which tools use them: {e}");
            return Vec::new();
        }
    };
    let in_use: Vec<PathBuf> = record.values().filter_map(|v| v.as_str().map(PathBuf::from)).collect();
    let Ok(entries) = fs::read_dir(root) else {
        return Vec::new();
    };
    let mut removed = Vec::new();
    for entry in entries.flatten() {
        let path = entry.path();
        let is_version = entry.file_name().to_string_lossy().starts_with("node-v")
            && entry.file_type().is_ok_and(|t| t.is_dir());
        if is_version && !in_use.iter().any(|node| node.starts_with(&path)) && fs::remove_dir_all(&path).is_ok() {
            removed.push(path);
        }
    }
    removed
}

#[cfg(test)]
mod tests {
    use super::*;

    fn temp_dir(tag: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!("sb-node-rt-{tag}-{}", unique_suffix()));
        fs::create_dir_all(&dir).unwrap();
        dir
    }

    fn entries(dir: &Path) -> Vec<String> {
        let mut names: Vec<String> = fs::read_dir(dir)
            .unwrap()
            .map(|e| e.unwrap().file_name().to_string_lossy().to_string())
            .collect();
        names.sort();
        names
    }

    const TOP: &str = "node-vT-test";

    /// A computer new enough for the pinned Node.js, at a fixed moment.
    fn machine() -> Machine {
        Machine {
            system: System { os: "macos", macos: Some(Version(14, 4)), glibc: None, musl: false },
            now: 1_800_000_000,
        }
    }

    enum Item<'a> {
        Dir(&'a str),
        File(&'a str, &'a [u8], u32),
        Link(&'a str, &'a str),
        HardLink(&'a str, &'a str),
    }

    /// A .tar.gz built from raw headers, so it can hold paths the tar crate's
    /// own builder would refuse to write.
    fn tar_gz(items: &[Item]) -> Vec<u8> {
        let mut builder = tar::Builder::new(Vec::new());
        for item in items {
            let mut header = tar::Header::new_gnu();
            let (name, data, kind, link): (&str, &[u8], tar::EntryType, Option<&str>) = match item {
                Item::Dir(n) => (n, b"", tar::EntryType::Directory, None),
                Item::File(n, d, mode) => {
                    header.set_mode(*mode);
                    (n, d, tar::EntryType::Regular, None)
                }
                Item::Link(n, t) => (n, b"", tar::EntryType::Symlink, Some(t)),
                Item::HardLink(n, t) => (n, b"", tar::EntryType::Link, Some(t)),
            };
            let gnu = header.as_gnu_mut().unwrap();
            gnu.name[..name.len()].copy_from_slice(name.as_bytes());
            if let Some(t) = link {
                gnu.linkname[..t.len()].copy_from_slice(t.as_bytes());
            }
            header.set_entry_type(kind);
            if !matches!(item, Item::File(..)) {
                header.set_mode(0o755);
            }
            header.set_size(data.len() as u64);
            header.set_cksum();
            builder.append(&header, data).unwrap();
        }
        let tar = builder.into_inner().unwrap();
        let mut gz = flate2::write::GzEncoder::new(Vec::new(), flate2::Compression::fast());
        gz.write_all(&tar).unwrap();
        gz.finish().unwrap()
    }

    fn zip_of(items: &[(&str, &[u8])]) -> Vec<u8> {
        let mut w = zip::ZipWriter::new(io::Cursor::new(Vec::new()));
        let opts = zip::write::SimpleFileOptions::default();
        for (name, data) in items {
            if name.ends_with('/') {
                w.add_directory(*name, opts).unwrap();
            } else {
                w.start_file(*name, opts).unwrap();
                w.write_all(data).unwrap();
            }
        }
        w.finish().unwrap().into_inner()
    }

    fn sha(bytes: &[u8]) -> String {
        hex(&Sha256::digest(bytes))
    }

    fn source_for(bytes: &[u8], kind: ArchiveKind) -> Source {
        Source {
            url: String::new(),
            sha256: sha(bytes),
            size: bytes.len() as u64,
            kind,
            top_dir: TOP.into(),
        }
    }

    /// Writes `bytes` as a download in `root` and installs it as "node-vT".
    fn install(root: &Path, bytes: &[u8], source: &Source) -> Result<PathBuf, RuntimeError> {
        let archive = root.join(".download-test");
        fs::write(&archive, bytes).unwrap();
        install_from_archive(&archive, source, root, "node-vT")
    }

    fn good_tar() -> Vec<u8> {
        tar_gz(&[
            Item::Dir(TOP),
            Item::Dir("node-vT-test/bin"),
            Item::File("node-vT-test/bin/node", b"#!/bin/sh\necho hi\n", 0o4755),
            Item::Dir("node-vT-test/lib/npm/bin"),
            Item::File("node-vT-test/lib/npm/bin/cli.js", b"cli", 0o644),
            Item::Link("node-vT-test/bin/npm", "../lib/npm/bin/cli.js"),
        ])
    }

    #[test]
    fn every_supported_platform_maps_to_its_official_archive() {
        let cases = [
            ("macos", "aarch64", "node-v26.13.1-darwin-arm64.tar.gz"),
            ("macos", "x86_64", "node-v26.13.1-darwin-x64.tar.gz"),
            ("linux", "x86_64", "node-v26.13.1-linux-x64.tar.gz"),
            ("linux", "aarch64", "node-v26.13.1-linux-arm64.tar.gz"),
            ("windows", "x86_64", "node-v26.13.1-win-x64.zip"),
            ("windows", "aarch64", "node-v26.13.1-win-arm64.zip"),
        ];
        for (os, arch, file) in cases {
            let d = dist_for(os, arch).unwrap_or_else(|| panic!("{os}/{arch}"));
            assert_eq!(d.file_name(), file);
            assert_eq!(d.url(), format!("https://nodejs.org/dist/v26.13.1/{file}"));
            assert_eq!(d.sha256.len(), 64);
            assert!(d.sha256.chars().all(|c| c.is_ascii_hexdigit() && !c.is_ascii_uppercase()));
            assert!(d.size > 30_000_000 && d.size < 80_000_000);
            assert_eq!(d.kind == ArchiveKind::Zip, os == "windows");
        }
        assert_eq!(
            dist_for("macos", "aarch64").unwrap().sha256,
            "aec2514ea1ceb2ba52455e9ec65986f6749a06dd759e5db2a72e6889668c9735"
        );
        assert_eq!(
            dist_for("windows", "x86_64").unwrap().sha256,
            "e2edda75bfb089654705cf65a13b58933bfd5f57148e8ebda916f58a2474f1f7"
        );
        assert!(dist_for("freebsd", "x86_64").is_none());
        assert!(dist_for("linux", "riscv64").is_none());
        // Every hash is distinct: no copy-paste slip between platforms.
        let mut hashes: Vec<_> = DISTS.iter().map(|(_, _, d)| d.sha256).collect();
        hashes.sort();
        hashes.dedup();
        assert_eq!(hashes.len(), DISTS.len());
    }

    #[test]
    fn system_node_is_preferred_when_new_enough() {
        assert_eq!(parse_major("v22.11.0\n"), Some(22));
        assert_eq!(parse_major("v18.0.0"), Some(18));
        assert_eq!(parse_major("node: command not found"), None);
        assert_eq!(parse_major(""), None);
        assert!(system_is_usable(Some(18)));
        assert!(system_is_usable(Some(26)));
        assert!(!system_is_usable(Some(16)));
        assert!(!system_is_usable(None));
    }

    #[cfg(unix)]
    #[test]
    fn installs_atomically_and_keeps_safe_permissions_and_links() {
        use std::os::unix::fs::PermissionsExt;
        let root = temp_dir("good");
        let bytes = good_tar();
        let dir = install(&root, &bytes, &source_for(&bytes, ArchiveKind::TarGz)).unwrap();
        assert_eq!(dir, root.join("node-vT"));
        assert_eq!(entries(&root), vec!["node-vT"], "archive and staging are gone");
        let node = dir.join("bin/node");
        assert_eq!(fs::read(&node).unwrap(), b"#!/bin/sh\necho hi\n");
        assert_eq!(fs::metadata(&node).unwrap().permissions().mode() & 0o7777, 0o755);
        assert_eq!(fs::read_to_string(dir.join("bin/npm")).unwrap(), "cli");
        // A second install replaces the folder as a whole.
        fs::write(dir.join("stale"), "x").unwrap();
        install(&root, &bytes, &source_for(&bytes, ArchiveKind::TarGz)).unwrap();
        assert!(!dir.join("stale").exists());
        assert_eq!(entries(&root), vec!["node-vT"]);
    }

    #[test]
    fn checksum_mismatch_is_refused_before_extracting_and_leaves_nothing() {
        let root = temp_dir("sum");
        let bytes = good_tar();
        let mut source = source_for(&bytes, ArchiveKind::TarGz);
        source.sha256 = sha(b"something else");
        assert!(matches!(install(&root, &bytes, &source), Err(RuntimeError::Checksum)));
        assert!(entries(&root).is_empty(), "{:?}", entries(&root));
    }

    fn assert_refused(tag: &str, bytes: Vec<u8>, kind: ArchiveKind) {
        let root = temp_dir(tag);
        let outside = root.join("outside");
        let result = install(&root, &bytes, &source_for(&bytes, kind));
        assert!(matches!(result, Err(RuntimeError::UnsafeEntry(_))), "{tag}: {result:?}");
        assert!(entries(&root).is_empty(), "{tag}: {:?}", entries(&root));
        assert!(!outside.exists());
        assert!(!root.parent().unwrap().join("evil").exists());
    }

    #[test]
    fn tar_entries_that_escape_are_refused() {
        let ok = Item::File("node-vT-test/ok", b"ok", 0o644);
        let cases: Vec<(&str, Vec<Item>)> = vec![
            ("dotdot", vec![Item::Dir(TOP), Item::File("node-vT-test/../../evil", b"x", 0o644)]),
            ("backslash", vec![Item::Dir(TOP), Item::File("node-vT-test\\..\\..\\evil", b"x", 0o644)]),
            ("absolute", vec![Item::File("/tmp/evil", b"x", 0o644)]),
            ("other-top", vec![Item::File("elsewhere/evil", b"x", 0o644)]),
            ("link-up", vec![Item::Dir(TOP), Item::Link("node-vT-test/l", "../../outside")]),
            ("link-abs", vec![Item::Dir(TOP), Item::Link("node-vT-test/l", "/etc")]),
            (
                "through-link",
                vec![
                    Item::Dir(TOP),
                    Item::Dir("node-vT-test/sub"),
                    Item::Link("node-vT-test/a", "sub"),
                    Item::File("node-vT-test/a/f", b"x", 0o644),
                ],
            ),
            ("hardlink", vec![Item::Dir(TOP), ok, Item::HardLink("node-vT-test/h", "node-vT-test/ok")]),
        ];
        for (tag, items) in cases {
            assert_refused(tag, tar_gz(&items), ArchiveKind::TarGz);
        }
    }

    #[test]
    fn zip_entries_that_escape_are_refused_and_a_good_zip_installs() {
        assert_refused("zip-dotdot", zip_of(&[("node-vT-test/../evil", b"x")]), ArchiveKind::Zip);
        assert_refused("zip-abs", zip_of(&[("/evil", b"x")]), ArchiveKind::Zip);
        assert_refused("zip-drive", zip_of(&[("C:/evil", b"x")]), ArchiveKind::Zip);
        assert_refused("zip-top", zip_of(&[("other/node.exe", b"x")]), ArchiveKind::Zip);

        let root = temp_dir("zip-good");
        let bytes = zip_of(&[
            ("node-vT-test/", b""),
            ("node-vT-test/node.exe", b"MZ"),
            ("node-vT-test/node_modules/npm/x.js", b"x"),
        ]);
        let dir = install(&root, &bytes, &source_for(&bytes, ArchiveKind::Zip)).unwrap();
        assert_eq!(fs::read(dir.join("node.exe")).unwrap(), b"MZ");
        assert!(dir.join("node_modules/npm/x.js").is_file());
        assert_eq!(entries(&root), vec!["node-vT"]);
    }

    #[test]
    fn symlink_targets_are_judged_from_their_own_folder() {
        assert!(symlink_stays_inside(Path::new("bin/npm"), "../lib/npm/bin/npm-cli.js"));
        assert!(symlink_stays_inside(Path::new("a/b/c"), "../../x"));
        assert!(!symlink_stays_inside(Path::new("a/b/c"), "../../../x"));
        assert!(!symlink_stays_inside(Path::new("top"), ".."));
        assert!(!symlink_stays_inside(Path::new("bin/x"), "/usr/bin/env"));
        assert!(!symlink_stays_inside(Path::new("bin/x"), ""));
    }

    /// A one-request-at-a-time HTTP server on localhost, so no test downloads
    /// the real Node.js.
    fn serve(status: u16, body: Vec<u8>) -> String {
        let server = tiny_http::Server::http("127.0.0.1:0").unwrap();
        let url = format!("http://{}/node.tar.gz", server.server_addr().to_ip().unwrap());
        std::thread::spawn(move || {
            for request in server.incoming_requests() {
                let _ = request.respond(tiny_http::Response::from_data(body.clone()).with_status_code(status));
            }
        });
        url
    }

    /// [`serve`] that also counts the requests it answered.
    fn serve_counting(body: Vec<u8>) -> (String, std::sync::Arc<std::sync::atomic::AtomicUsize>) {
        let server = tiny_http::Server::http("127.0.0.1:0").unwrap();
        let url = format!("http://{}/node.tar.gz", server.server_addr().to_ip().unwrap());
        let count = std::sync::Arc::new(std::sync::atomic::AtomicUsize::new(0));
        let seen = count.clone();
        std::thread::spawn(move || {
            for request in server.incoming_requests() {
                seen.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
                // Slow enough that the second Connect arrives mid-download.
                std::thread::sleep(Duration::from_millis(300));
                let _ = request.respond(tiny_http::Response::from_data(body.clone()));
            }
        });
        (url, count)
    }

    fn client() -> reqwest::Client {
        reqwest::Client::builder().no_proxy().build().unwrap()
    }

    #[cfg(unix)]
    #[test]
    fn ensure_downloads_checks_and_installs_with_progress() {
        let root = temp_dir("ensure");
        let bytes = good_tar();
        let mut source = source_for(&bytes, ArchiveKind::TarGz);
        source.url = serve(200, bytes.clone());
        let mut seen = Vec::new();
        let result = tauri::async_runtime::block_on(ensure_at(&root, &source, &client(), &machine(), |got, total| {
            seen.push((got, total))
        }));
        // The fake `node` does not print the pinned version, so the final run
        // check refuses it and removes the folder: proof that it ran, and that
        // a broken install is not kept.
        assert!(matches!(result, Err(RuntimeError::Broken)), "{result:?}");
        // Only the note that it does not run here is left (no download, no folder).
        assert_eq!(entries(&root), vec![UNUSABLE_FILE.to_string()]);
        assert_eq!(seen.first(), Some(&(0, bytes.len() as u64)));
        assert_eq!(seen.last(), Some(&(bytes.len() as u64, bytes.len() as u64)));
    }

    #[cfg(unix)]
    #[test]
    fn ensure_accepts_a_runtime_that_reports_the_pinned_version() {
        let root = temp_dir("ensure-ok");
        let script = format!("#!/bin/sh\necho v{NODE_VERSION}\n");
        let bytes = tar_gz(&[
            Item::Dir(TOP),
            Item::Dir("node-vT-test/bin"),
            Item::File("node-vT-test/bin/node", script.as_bytes(), 0o755),
        ]);
        let mut source = source_for(&bytes, ArchiveKind::TarGz);
        source.url = serve(200, bytes.clone());
        let exe = tauri::async_runtime::block_on(ensure_at(&root, &source, &client(), &machine(), |_, _| {})).unwrap();
        assert_eq!(exe, root.join(version_dir_name()).join("bin/node"));
        assert_eq!(entries(&root), vec![version_dir_name()]);
        // Already there: no second download (the URL now points nowhere).
        source.url = "http://127.0.0.1:9/unreachable".into();
        let again = tauri::async_runtime::block_on(ensure_at(&root, &source, &client(), &machine(), |_, _| {})).unwrap();
        assert_eq!(again, exe);
    }

    /// Two Connects that both need the runtime: one download, one install,
    /// the same node for both, and nothing half-written left behind.
    #[cfg(unix)]
    #[test]
    fn concurrent_connects_share_one_download() {
        let root = temp_dir("single-flight");
        let script = format!("#!/bin/sh\necho v{NODE_VERSION}\n");
        let bytes = tar_gz(&[
            Item::Dir(TOP),
            Item::Dir("node-vT-test/bin"),
            Item::File("node-vT-test/bin/node", script.as_bytes(), 0o755),
        ]);
        let mut source = source_for(&bytes, ArchiveKind::TarGz);
        let (url, requests) = serve_counting(bytes);
        source.url = url;
        let start = std::sync::Arc::new(std::sync::Barrier::new(2));
        let workers: Vec<_> = (0..2)
            .map(|_| {
                let (root, source, start) = (root.clone(), source.clone(), start.clone());
                std::thread::spawn(move || {
                    start.wait();
                    let mut seen = Vec::new();
                    let exe = tauri::async_runtime::block_on(ensure_at(&root, &source, &client(), &machine(), |got, total| {
                        seen.push((got, total))
                    }));
                    (exe.unwrap(), seen)
                })
            })
            .collect();
        let results: Vec<_> = workers.into_iter().map(|w| w.join().unwrap()).collect();
        assert_eq!(requests.load(std::sync::atomic::Ordering::SeqCst), 1, "downloaded twice");
        assert_eq!(results[0].0, results[1].0);
        assert_eq!(entries(&root), vec![version_dir_name()]);
        // Both rows said "setting up" from the start, the waiting one included.
        for (_, seen) in &results {
            assert_eq!(seen.first().map(|s| s.0), Some(0));
        }
    }

    /// Clean-up never runs while another Connect holds a lease: that Connect
    /// may be between its download and its record.
    #[test]
    fn cleanup_waits_for_no_one_and_skips_while_a_connect_is_in_flight() {
        let _gate = USERS_TEST_GATE.lock().unwrap_or_else(|e| e.into_inner());
        let root = temp_dir("lease");
        let unused = root.join("node-v1.0.0");
        fs::create_dir_all(unused.join("bin")).unwrap();
        tauri::async_runtime::block_on(async {
            let held = lease().await;
            assert!(remove_unused_if_idle(&root).is_empty());
            assert!(unused.exists());
            drop(held);
        });
        assert_eq!(remove_unused_if_idle(&root), vec![unused.clone()]);
        assert!(!unused.exists());
    }

    #[test]
    fn a_tampered_or_failed_download_leaves_nothing_behind() {
        let bytes = good_tar();
        for (tag, status, body) in [
            ("tampered", 200, {
                let mut b = bytes.clone();
                let last = b.len() - 1;
                b[last] ^= 1;
                b
            }),
            ("not-found", 404, b"nope".to_vec()),
            ("too-large", 200, [bytes.clone(), vec![0; 10]].concat()),
        ] {
            let root = temp_dir(tag);
            let mut source = source_for(&bytes, ArchiveKind::TarGz);
            source.url = serve(status, body);
            let result = tauri::async_runtime::block_on(ensure_at(&root, &source, &client(), &machine(), |_, _| {}));
            assert!(result.is_err(), "{tag}");
            // A tampered archive is also remembered (see `known_unusable`);
            // nothing else is left behind.
            let expected: Vec<String> = if tag == "tampered" { vec![UNUSABLE_FILE.to_string()] } else { vec![] };
            assert_eq!(entries(&root), expected, "{tag}");
        }
        // Offline: nothing listening.
        let root = temp_dir("offline");
        let mut source = source_for(&bytes, ArchiveKind::TarGz);
        source.url = "http://127.0.0.1:9/node.tar.gz".into();
        let result = tauri::async_runtime::block_on(ensure_at(&root, &source, &client(), &machine(), |_, _| {}));
        assert!(matches!(result, Err(RuntimeError::Download(_))), "{result:?}");
        assert!(entries(&root).is_empty());
    }

    #[test]
    fn leftovers_from_an_interrupted_run_are_cleared() {
        let root = temp_dir("leftovers");
        fs::write(root.join(".download-123-456"), "partial").unwrap();
        fs::create_dir_all(root.join(".staging-node-v1-123/bin")).unwrap();
        fs::create_dir_all(root.join("node-v1.0.0")).unwrap();
        remove_leftovers(&root);
        assert_eq!(entries(&root), vec!["node-v1.0.0"]);
    }

    #[test]
    fn old_versions_go_only_once_no_tool_uses_them() {
        let root = temp_dir("gc");
        let old = root.join("node-v24.0.0");
        let new = root.join("node-v26.13.1");
        for dir in [&old, &new] {
            fs::create_dir_all(dir.join("bin")).unwrap();
        }
        record_hooks(&root, "claude-code-hooks", Some(&old.join("bin/node"))).unwrap();
        record_hooks(&root, "cursor-hooks", Some(&old.join("bin/node"))).unwrap();
        // Claude Code is connected again with the new runtime; Cursor is not.
        record_hooks(&root, "claude-code-hooks", Some(&new.join("bin/node"))).unwrap();
        assert!(remove_unused(&root).is_empty());
        assert!(old.exists() && new.exists());
        // Cursor moves too: now nothing points at the old one.
        record_hooks(&root, "cursor-hooks", Some(&new.join("bin/node"))).unwrap();
        assert_eq!(remove_unused(&root), vec![old.clone()]);
        assert!(!old.exists() && new.exists());
        // Both switch to the system's node: the private one is no longer needed.
        record_hooks(&root, "claude-code-hooks", None).unwrap();
        record_hooks(&root, "cursor-hooks", None).unwrap();
        assert_eq!(remove_unused(&root), vec![new.clone()]);
        assert_eq!(entries(&root), vec![RECORD_FILE.to_string()]);
    }

    fn system(os: &'static str, macos: Option<Version>, glibc: Option<Version>, musl: bool) -> System {
        System { os, macos, glibc, musl }
    }

    #[test]
    fn versions_parse_and_old_systems_are_told_apart_from_unknown_ones() {
        assert_eq!(parse_version("13.5.1\n"), Some(Version(13, 5)));
        assert_eq!(parse_version("26.0"), Some(Version(26, 0)));
        assert_eq!(parse_version("15"), Some(Version(15, 0)));
        assert_eq!(parse_version("2.35"), Some(Version(2, 35)));
        assert_eq!(parse_version("ubuntu"), None);
        assert!(Version(13, 4) < MIN_MACOS && Version(13, 5) >= MIN_MACOS && Version(14, 0) >= MIN_MACOS);

        let mac = |v| system("macos", v, None, false).too_old();
        assert_eq!(mac(Some(Version(10, 15))), Some(CantRun::MacTooOld));
        assert_eq!(mac(Some(Version(12, 7))), Some(CantRun::MacTooOld));
        assert_eq!(mac(Some(Version(13, 4))), Some(CantRun::MacTooOld));
        assert_eq!(mac(Some(Version(13, 5))), None);
        assert_eq!(mac(Some(Version(26, 0))), None);
        // Could not read it: not blocked on a guess.
        assert_eq!(mac(None), None);

        let linux = |glibc, musl| system("linux", None, glibc, musl).too_old();
        assert_eq!(linux(Some(Version(2, 27)), false), Some(CantRun::LinuxTooOld));
        assert_eq!(linux(Some(Version(2, 28)), false), None);
        assert_eq!(linux(Some(Version(2, 39)), false), None);
        assert_eq!(linux(None, true), Some(CantRun::LinuxTooOld));
        assert_eq!(linux(None, false), None);
        assert_eq!(system("windows", None, None, false).too_old(), None);
    }

    #[test]
    fn every_failure_is_either_offline_or_cant_run_here() {
        for offline in [RuntimeError::Download("x".into()), RuntimeError::TooLarge] {
            assert_eq!(offline.failure(), Failure::Offline, "{offline}");
        }
        for cant in [
            RuntimeError::Unsupported,
            RuntimeError::Checksum,
            RuntimeError::Broken,
            RuntimeError::UnsafeEntry("x".into()),
        ] {
            assert_eq!(cant.failure(), Failure::CantRun(CantRun::Other), "{cant}");
        }
        assert_eq!(RuntimeError::CantRun(CantRun::MacTooOld).failure(), Failure::CantRun(CantRun::MacTooOld));
        assert_eq!(RuntimeError::Io(io::Error::other("disk")).failure(), Failure::Other);
    }

    /// A Mac too old for Node.js 26 downloads nothing and leaves nothing.
    #[test]
    fn an_old_macos_downloads_nothing() {
        let root = temp_dir("old-mac");
        let bytes = good_tar();
        let mut source = source_for(&bytes, ArchiveKind::TarGz);
        let (url, requests) = serve_counting(bytes);
        source.url = url;
        let mut old = machine();
        old.system.macos = Some(Version(12, 7));
        for _ in 0..2 {
            let result = tauri::async_runtime::block_on(ensure_at(&root, &source, &client(), &old, |_, _| {}));
            assert!(matches!(result, Err(RuntimeError::CantRun(CantRun::MacTooOld))), "{result:?}");
        }
        assert_eq!(requests.load(std::sync::atomic::Ordering::SeqCst), 0, "downloaded on an unsupported Mac");
        assert!(entries(&root).is_empty());
        assert_eq!(cant_run_here(&old, &root), Some(CantRun::MacTooOld));
    }

    /// A download that cannot work here is fetched once, not on every Connect.
    #[cfg(unix)]
    #[test]
    fn a_runtime_that_cannot_run_here_is_not_downloaded_again() {
        let root = temp_dir("no-loop");
        let bytes = good_tar(); // its fake node does not print the pinned version
        let mut source = source_for(&bytes, ArchiveKind::TarGz);
        let (url, requests) = serve_counting(bytes.clone());
        source.url = url;
        let requests_so_far = || requests.load(std::sync::atomic::Ordering::SeqCst);
        let try_connect = |machine: &Machine, source: &Source| {
            tauri::async_runtime::block_on(ensure_at(&root, source, &client(), machine, |_, _| {}))
        };

        assert!(matches!(try_connect(&machine(), &source), Err(RuntimeError::Broken)));
        assert_eq!(requests_so_far(), 1);
        assert!(entries(&root).contains(&UNUSABLE_FILE.to_string()));
        // Every later Connect says so without touching the network.
        for _ in 0..3 {
            let again = try_connect(&machine(), &source);
            assert!(matches!(again, Err(RuntimeError::CantRun(CantRun::Other))), "{again:?}");
        }
        assert_eq!(requests_so_far(), 1, "downloaded again");
        assert_eq!(cant_run_here(&machine(), &root), Some(CantRun::Other));
        assert_eq!(failure_of(try_connect(&machine(), &source)), Failure::CantRun(CantRun::Other));

        // An OS update could change the answer, so it is tried once more.
        let mut updated = machine();
        updated.system.macos = Some(Version(15, 1));
        assert_eq!(cant_run_here(&updated, &root), None);
        assert!(matches!(try_connect(&updated, &source), Err(RuntimeError::Broken)));
        assert_eq!(requests_so_far(), 2);

        // So does a week passing.
        let mut later = updated.clone();
        later.now += UNUSABLE_FOR_SECS + 1;
        assert_eq!(cant_run_here(&later, &root), None);
    }

    fn failure_of(result: Result<PathBuf, RuntimeError>) -> Failure {
        result.unwrap_err().failure()
    }

    /// A checksum failure counts the same: fetched once, then remembered.
    #[test]
    fn a_failed_checksum_is_remembered_and_going_offline_is_not() {
        let root = temp_dir("sum-once");
        let bytes = good_tar();
        let mut source = source_for(&bytes, ArchiveKind::TarGz);
        source.sha256 = sha(b"something else");
        let (url, requests) = serve_counting(bytes);
        source.url = url;
        let first = tauri::async_runtime::block_on(ensure_at(&root, &source, &client(), &machine(), |_, _| {}));
        assert!(matches!(first, Err(RuntimeError::Checksum)), "{first:?}");
        let second = tauri::async_runtime::block_on(ensure_at(&root, &source, &client(), &machine(), |_, _| {}));
        assert!(matches!(second, Err(RuntimeError::CantRun(CantRun::Other))), "{second:?}");
        assert_eq!(requests.load(std::sync::atomic::Ordering::SeqCst), 1);

        // Offline is the opposite: nothing is remembered, the next Connect tries.
        let offline_root = temp_dir("offline-retry");
        source.url = "http://127.0.0.1:9/node.tar.gz".into();
        for _ in 0..2 {
            let r = tauri::async_runtime::block_on(ensure_at(&offline_root, &source, &client(), &machine(), |_, _| {}));
            assert_eq!(r.unwrap_err().failure(), Failure::Offline);
        }
        assert!(entries(&offline_root).is_empty(), "{:?}", entries(&offline_root));
    }

    #[test]
    fn the_final_rename_is_tried_again_when_something_is_holding_the_folder() {
        let (from, to) = (Path::new("a"), Path::new("b"));
        let none = [Duration::ZERO; 5];
        let mut calls = 0;
        let result = rename_with_retry(from, to, &none, |_, _| {
            calls += 1;
            if calls < 4 {
                Err(io::Error::new(io::ErrorKind::PermissionDenied, "held by antivirus"))
            } else {
                Ok(())
            }
        });
        assert!(result.is_ok());
        assert_eq!(calls, 4);
        // A rename that never works gives up with its own error after the last wait.
        let mut calls = 0;
        let result = rename_with_retry(from, to, &none, |_, _| {
            calls += 1;
            Err(io::Error::new(io::ErrorKind::PermissionDenied, "still held"))
        });
        assert_eq!(result.unwrap_err().kind(), io::ErrorKind::PermissionDenied);
        assert_eq!(calls, 6);
        assert!(RENAME_BACKOFF.len() >= 3 && RENAME_BACKOFF.iter().sum::<Duration>() < Duration::from_secs(10));
    }

    #[test]
    fn the_shells_answer_gives_the_version_and_an_absolute_path() {
        let node = |s| parse_system_node(s);
        assert_eq!(
            node("v22.11.0\n/Users/me/.nvm/versions/node/v22.11.0/bin/node\n"),
            Some(SystemNode { major: 22, path: Some(PathBuf::from("/Users/me/.nvm/versions/node/v22.11.0/bin/node")) })
        );
        // Windows: `where` can list several; the first one is the one that runs.
        assert_eq!(
            node("v20.1.0\r\nC:\\Program Files\\nodejs\\node.exe\r\nD:\\other\\node.exe\r\n"),
            Some(SystemNode { major: 20, path: Some(PathBuf::from("C:\\Program Files\\nodejs\\node.exe")) })
        );
        // An alias or function answers with a bare word: no path, still usable.
        assert_eq!(node("v18.0.0\nnode\n"), Some(SystemNode { major: 18, path: None }));
        assert_eq!(node("v18.0.0\n"), Some(SystemNode { major: 18, path: None }));
        assert_eq!(node("zsh: command not found: node"), None);
        assert!(looks_absolute("\\\\server\\share\\node.exe") && !looks_absolute("node") && !looks_absolute("./node"));
    }

    /// Clean-up decides what to delete from the record of who uses what. A
    /// record it could not read means "unknown", never "nothing is in use".
    #[test]
    fn clean_up_deletes_nothing_when_the_record_cannot_be_read() {
        let root = temp_dir("gc-unreadable");
        let in_use = root.join("node-v26.13.1");
        let old = root.join("node-v24.0.0");
        for dir in [&in_use, &old] {
            fs::create_dir_all(dir.join("bin")).unwrap();
        }
        record_hooks(&root, "claude-code-hooks", Some(&in_use.join("bin/node"))).unwrap();

        // Damaged: not JSON, or not a record.
        for damaged in ["{ not json", "[1,2]", "\"text\""] {
            fs::write(root.join(RECORD_FILE), damaged).unwrap();
            assert!(remove_unused(&root).is_empty(), "{damaged}");
            assert!(in_use.exists() && old.exists(), "{damaged}");
            // And a Connect cannot overwrite it with a record that forgets the others.
            assert!(record_hooks(&root, "cursor-hooks", None).is_err(), "{damaged}");
            assert_eq!(fs::read_to_string(root.join(RECORD_FILE)).unwrap(), damaged);
        }
        // Unreadable: the record is a folder where a file should be.
        fs::remove_file(root.join(RECORD_FILE)).unwrap();
        fs::create_dir(root.join(RECORD_FILE)).unwrap();
        assert!(remove_unused(&root).is_empty());
        assert!(record_hooks(&root, "cursor-hooks", None).is_err());
        assert!(in_use.exists() && old.exists());
        assert!(entries(&root).iter().all(|n| !n.contains(".tmp-")), "{:?}", entries(&root));

        // Once a good record is back, clean-up works again.
        fs::remove_dir(root.join(RECORD_FILE)).unwrap();
        record_hooks(&root, "claude-code-hooks", Some(&in_use.join("bin/node"))).unwrap();
        assert_eq!(remove_unused(&root), vec![old.clone()]);
    }

    /// The one real check: downloads the pinned archive for this computer from
    /// nodejs.org into a temporary folder (never the app's own), verifies and
    /// unpacks it, runs it, then installs the Claude Code hooks with it into a
    /// temporary HOME. Network, so opt-in:
    /// `cargo test node_runtime::tests::e2e -- --ignored --nocapture`.
    #[cfg(not(windows))]
    #[test]
    #[ignore]
    fn e2e_real_download_runs_and_registers_hooks_with_an_absolute_path() {
        let base = temp_dir("e2e");
        let root = base.join("Application Support").join("runtime");
        let source = current_dist().expect("a supported platform").source();
        eprintln!("downloading {}", source.url);
        let mut last = 0;
        let exe = tauri::async_runtime::block_on(ensure_at(&root, &source, &http_client().unwrap(), &Machine::current(), |got, total| {
            let pct = got * 100 / total.max(1);
            if pct >= last + 25 {
                last = pct;
                eprintln!("  {pct}%");
            }
        }))
        .unwrap();
        eprintln!("installed {}", exe.display());
        assert_eq!(entries(&root), vec![version_dir_name()]);
        let version = std::process::Command::new(&exe).arg("--version").output().unwrap();
        assert_eq!(String::from_utf8_lossy(&version.stdout).trim(), format!("v{NODE_VERSION}"));

        let integrations = base.join("Application Support").join("integrations");
        crate::hook_install::extract(&integrations).unwrap();
        let home = base.join("home");
        fs::create_dir_all(&home).unwrap();
        crate::cli_config::write_config(&home, "https://brain.example.workers.dev", "e2e-token").unwrap();
        let out = std::process::Command::new("bash")
            .args(["-c", &crate::hook_install::installer_script(&integrations, "claude-code-hooks")])
            .env("HOME", &home)
            .env("PATH", "/usr/bin:/bin")
            .env("SECOND_BRAIN_NODE", &exe)
            .env_remove("CLAUDE_SETTINGS_FILE")
            .stdin(std::process::Stdio::null())
            .output()
            .unwrap();
        eprintln!("{}{}", String::from_utf8_lossy(&out.stdout), String::from_utf8_lossy(&out.stderr));
        assert!(out.status.success());
        let settings: serde_json::Value =
            serde_json::from_str(&fs::read_to_string(home.join(".claude/settings.json")).unwrap()).unwrap();
        let start = settings["hooks"]["SessionStart"][0]["hooks"][0]["command"].as_str().unwrap();
        eprintln!("registered: {start}");
        assert_eq!(
            start,
            format!(
                "\"{}\" \"{}/claude-code-hooks/session-start.js\"",
                exe.display(),
                integrations.display()
            )
        );
        // The registered hook code loads on the private node.
        let core = integrations.join("agent-hooks-core/core.js");
        let loads = std::process::Command::new(&exe)
            .args(["-e", &format!("require({:?}); console.log('ok')", core.display().to_string())])
            .output()
            .unwrap();
        assert_eq!(String::from_utf8_lossy(&loads.stdout).trim(), "ok", "{}", String::from_utf8_lossy(&loads.stderr));
        fs::remove_dir_all(&base).unwrap();
    }

    /// The two app-owned folders share a parent. Refreshing integrations/
    /// (prune, temp-file and legacy-sibling sweeps) never touches runtime/,
    /// and the runtime's own clean-up never touches integrations/.
    #[test]
    fn integrations_refresh_and_runtime_cleanup_leave_each_other_alone() {
        let base = temp_dir("siblings");
        let integrations = base.join("integrations");
        let runtime = base.join("runtime");
        crate::hook_install::extract(&integrations).unwrap();
        let core = integrations.join("agent-hooks-core/core.js");
        let core_bytes = fs::read(&core).unwrap();

        // A runtime in use, its record, and the in-progress names the runtime
        // uses, which look like leftovers to nobody but the runtime itself.
        let node = runtime.join(version_dir_name()).join("bin/node");
        fs::create_dir_all(node.parent().unwrap()).unwrap();
        fs::write(&node, "node").unwrap();
        record_hooks(&runtime, "claude-code-hooks", Some(&node)).unwrap();
        fs::write(runtime.join(".download-1-2"), "partial").unwrap();
        fs::create_dir_all(runtime.join(".staging-x-1-2")).unwrap();

        for _ in 0..2 {
            crate::hook_install::extract(&integrations).unwrap();
        }
        assert!(node.is_file(), "an integrations refresh removed the runtime");
        assert!(runtime.join(RECORD_FILE).is_file());
        assert!(runtime.join(".download-1-2").is_file());
        assert!(runtime.join(".staging-x-1-2").is_dir());

        // Runtime-side clean-up, including folders named like the
        // integrations' own, which a runtime sweep must not care about.
        fs::create_dir_all(integrations.join("node-v1.0.0")).unwrap();
        remove_leftovers(&runtime);
        assert!(remove_unused(&runtime).is_empty());
        assert!(node.is_file());
        assert_eq!(fs::read(&core).unwrap(), core_bytes);
        assert!(integrations.join("node-v1.0.0").is_dir());
        assert_eq!(entries(&base), vec!["integrations".to_string(), "runtime".to_string()]);

        // And the real roots are siblings, neither inside the other.
        let (real_rt, real_int) = (runtime_root().unwrap(), crate::hook_install::integrations_root().unwrap());
        assert!(!real_rt.starts_with(&real_int) && !real_int.starts_with(&real_rt));
    }

    #[test]
    fn runtime_lives_beside_the_integrations_folder() {
        let root = runtime_root().unwrap();
        let integrations = crate::hook_install::integrations_root().unwrap();
        assert_eq!(root.parent(), integrations.parent());
        assert!(node_exe(&root.join(version_dir_name())).starts_with(&root));
    }
}
