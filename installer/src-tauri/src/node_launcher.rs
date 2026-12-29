//! The Node.js a hook command names, on a computer where that path needs no
//! quotes.
//!
//! Hook commands are run by whatever shell the AI tool picks: Git Bash, `cmd`,
//! Windows PowerShell 5.1 or PowerShell 7, and we cannot tell which. A command
//! that starts with a quoted path (`"C:/Users/Jo Smith/.../node.exe" "…"`) is a
//! parse error in PowerShell, which reads a leading string as an expression. A
//! command whose first word is a plain path (`C:/Users/jo/AppData/Local/
//! SecondBrain/bin/sb-node.exe "…"`) runs the same in all four, and an
//! argument in quotes *after* the first word is fine everywhere, so the hook
//! script's own path may contain spaces.
//!
//! So on Windows the app keeps one `sb-node.exe` in a fixed folder with no
//! spaces and registers that. It is a real executable and not a `.cmd`
//! wrapper on purpose: stdin, stdout and the exit code (a hook's exit code 2
//! means something to some tools) pass straight through, nothing re-parses
//! the arguments, and a host that starts a hook without a shell (Node refuses
//! to spawn a `.cmd` that way) still works.
//!
//! # The copy
//!
//! `sb-node.exe` is a hard link to the pinned runtime's `node.exe` (a copy where
//! the two are on different volumes or the file system has no hard links). Either
//! way it owns its bytes, so it does not point into the runtime folder:
//! [`crate::node_runtime::remove_unused`] can delete an old `node-v…` folder
//! without breaking a hook that already runs through the launcher, and
//! `registered.json` has nothing launcher-shaped to track.
//!
//! # Where
//!
//! `%LOCALAPPDATA%\SecondBrain\bin`, because the profile's `AppData\Local` is
//! per user, not roamed, and writable without admin rights. It has no space in
//! it unless the user name does (Windows allows `C:\Users\Jo Smith`), and then:
//!
//!   1. the 8.3 short name of the same file (`C:\Users\JOSMIT~1\AppData\…`)
//!      when the volume makes one, which a space-free path always is;
//!   2. else no launcher is used: the installer is told to register the
//!      runtime's own path as before, quoted. That works in Git Bash and
//!      `cmd`, and only fails where the host runs the hook in PowerShell.
//!
//! A shared, always space-free folder (`C:\ProgramData`, `C:\Users\Public`) is
//! not used: the file is run by every hook of every session, so a folder
//! another local user can create or write into would let them run code as
//! this user.
//!
//! # Keeping it current
//!
//! Every hooks Connect that uses the private runtime calls [`for_hooks`]. It
//! leaves a launcher that already reports the pinned version alone, and
//! replaces any other, so a new pinned version reaches every tool that
//! registered the launcher at the next Connect of any of them. Windows lets a
//! running `.exe` be renamed but not overwritten, so a launcher in use by a
//! hook right now is moved aside and the new one put in its place; the moved
//! file is deleted by the next call.

use std::fs;
use std::io;
use std::path::{Path, PathBuf};

/// The launcher's file name. Fixed: it is written into every tool's config.
pub const LAUNCHER_FILE: &str = "sb-node.exe";

/// Marks the launcher's own temp and moved-aside files, so a sweep never
/// touches anything else in the folder.
const TMP_MARK: &str = ".sb-node-";

/// `%LOCALAPPDATA%\SecondBrain\bin` on Windows, nothing elsewhere: macOS and
/// Linux shells all accept a quoted first word, so they keep the runtime's path.
pub fn launcher_dir() -> Option<PathBuf> {
    if cfg!(windows) {
        dirs::data_local_dir().map(|d| d.join("SecondBrain").join("bin"))
    } else {
        None
    }
}

/// Whether `path` is one word in Git Bash, `cmd`, Windows PowerShell and
/// PowerShell 7 without quotes: a drive-letter path of letters, digits and
/// `_ . - ~` (and separators). Backslashes count as the forward slashes the
/// installers write. This is the same test as the installers' own (the `word`
/// function in each `install.*`), and has to stay the same.
pub fn is_bare_word(path: &str) -> bool {
    let normalized = path.replace('\\', "/");
    let b = normalized.as_bytes();
    b.len() > 3
        && b[0].is_ascii_alphabetic()
        && b[1] == b':'
        && b[2] == b'/'
        && b[3..].iter().all(|c| c.is_ascii_alphanumeric() || b"_./~-".contains(c))
}

fn is_bare(path: &Path) -> bool {
    path.to_str().is_some_and(is_bare_word)
}

/// `path` as a path every shell reads as one word: itself when it already is
/// one, else its 8.3 short name when Windows has one and that is.
pub fn bare_path(path: &Path) -> Option<PathBuf> {
    if is_bare(path) {
        return Some(path.to_path_buf());
    }
    short_path(path).filter(|p| is_bare(p))
}

#[cfg(windows)]
fn short_path(path: &Path) -> Option<PathBuf> {
    use std::ffi::OsString;
    use std::os::windows::ffi::{OsStrExt, OsStringExt};

    #[link(name = "kernel32")]
    extern "system" {
        fn GetShortPathNameW(long: *const u16, short: *mut u16, len: u32) -> u32;
    }
    let wide: Vec<u16> = path.as_os_str().encode_wide().chain(Some(0)).collect();
    let mut buf = vec![0u16; 1024];
    // SAFETY: `wide` is NUL-terminated and `buf` is writable for `buf.len()` units.
    let n = unsafe { GetShortPathNameW(wide.as_ptr(), buf.as_mut_ptr(), buf.len() as u32) } as usize;
    // 0 is a failure (no short name on this volume, or the file is not there);
    // more than the buffer is the size it wanted.
    if n == 0 || n >= buf.len() {
        return None;
    }
    Some(PathBuf::from(OsString::from_wide(&buf[..n])))
}

#[cfg(not(windows))]
fn short_path(_path: &Path) -> Option<PathBuf> {
    None
}

fn unique_name() -> String {
    format!("{TMP_MARK}{}", crate::node_runtime::unique_suffix())
}

/// Removes this module's leftovers: a crash between making a temp file and
/// renaming it, and files moved aside while they were in use.
fn sweep(dir: &Path) {
    let Ok(entries) = fs::read_dir(dir) else { return };
    for entry in entries.flatten() {
        if entry.file_name().to_string_lossy().starts_with(TMP_MARK) {
            let _ = fs::remove_file(entry.path());
        }
    }
}

/// A hard link when the file system allows one, else a copy.
fn link_or_copy(from: &Path, to: &Path) -> io::Result<()> {
    fs::hard_link(from, to).or_else(|_| fs::copy(from, to).map(|_| ()))
}

/// Puts `node` in `dir` as [`LAUNCHER_FILE`] and returns its path, unless a
/// launcher there is already `up_to_date`. The new file is made beside the old
/// one under a temp name, checked with `works`, and only then renamed into
/// place, so a failure leaves the launcher that was there. Blocking.
pub fn place_with(
    dir: &Path,
    node: &Path,
    up_to_date: impl Fn(&Path) -> bool,
    works: impl Fn(&Path) -> bool,
    link: impl Fn(&Path, &Path) -> io::Result<()>,
) -> io::Result<PathBuf> {
    fs::create_dir_all(dir)?;
    sweep(dir);
    let dest = dir.join(LAUNCHER_FILE);
    if dest.is_file() && up_to_date(&dest) {
        return Ok(dest);
    }
    let tmp = dir.join(format!("{}.exe", unique_name()));
    link(node, &tmp)?;
    if !works(&tmp) {
        let _ = fs::remove_file(&tmp);
        return Err(io::Error::other("the copied Node.js does not run"));
    }
    if let Err(first) = fs::rename(&tmp, &dest) {
        // A running .exe cannot be overwritten but can be renamed: move the
        // old one aside, then put the new one where the hooks look.
        let aside = dir.join(format!("{}.old", unique_name()));
        let moved = fs::rename(&dest, &aside);
        let placed = moved.and_then(|()| fs::rename(&tmp, &dest));
        if let Err(second) = placed {
            if aside.exists() && !dest.exists() {
                let _ = fs::rename(&aside, &dest);
            }
            let _ = fs::remove_file(&tmp);
            log::warn!("could not replace the Node.js launcher: {first}; then {second}");
            return Err(second);
        }
        let _ = fs::remove_file(&aside); // refused while a hook still runs it; swept next time
    }
    Ok(dest)
}

/// [`place_with`] for the pinned runtime: current when it reports the pinned
/// version, and a new one must run.
pub fn place(dir: &Path, node: &Path) -> io::Result<PathBuf> {
    place_with(
        dir,
        node,
        crate::node_runtime::reports_pinned_version,
        crate::node_runtime::reports_pinned_version,
        link_or_copy,
    )
}

/// What a hooks installer should be told to register for the private runtime
/// `node`, given where launchers go (`dir`: [`launcher_dir`], `None` where
/// there is none): the launcher in its bare-word form, else `node` itself.
/// Never fails; a launcher problem only costs the shell-agnostic command.
pub fn for_hooks_in(dir: Option<&Path>, node: &Path) -> PathBuf {
    let Some(dir) = dir else { return node.to_path_buf() };
    match place(dir, node) {
        Ok(launcher) => match bare_path(&launcher) {
            Some(path) => path,
            None => {
                log::warn!(
                    "the Node.js launcher path {} cannot be written without quotes (no 8.3 name); \
                     hooks will name the runtime directly",
                    launcher.display()
                );
                node.to_path_buf()
            }
        },
        Err(e) => {
            log::warn!("could not set up the Node.js launcher in {}: {e}", dir.display());
            node.to_path_buf()
        }
    }
}

/// [`for_hooks_in`] at this computer's launcher folder.
pub fn for_hooks(node: &Path) -> PathBuf {
    for_hooks_in(launcher_dir().as_deref(), node)
}

/// What to register for the person's own `node` (`path`, when the login shell
/// gave one). On Windows an absolute path is kept only when it is one word
/// (`C:\nodejs\node.exe`); `C:\Program Files\nodejs\node.exe` is not, and is
/// replaced by plain `node`, which the shell finds on the PATH this app was
/// started with, as it just did to find this one.
pub fn system_for_hooks_on(windows: bool, path: Option<&Path>) -> Option<PathBuf> {
    match path {
        Some(p) if windows && !is_bare(p) => None,
        other => other.map(Path::to_path_buf),
    }
}

/// [`system_for_hooks_on`] for this computer.
pub fn system_for_hooks(path: Option<&Path>) -> Option<PathBuf> {
    system_for_hooks_on(cfg!(windows), path)
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::cell::Cell;

    fn temp_dir(tag: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!("sb-launcher-{tag}-{}", crate::node_runtime::unique_suffix()));
        fs::create_dir_all(&dir).unwrap();
        dir
    }

    fn names(dir: &Path) -> Vec<String> {
        let mut v: Vec<String> =
            fs::read_dir(dir).unwrap().map(|e| e.unwrap().file_name().to_string_lossy().to_string()).collect();
        v.sort();
        v
    }

    /// A stand-in runtime whose content says which "version" it is.
    fn fake_node(dir: &Path, version: &str) -> PathBuf {
        let node = dir.join("node.exe");
        fs::write(&node, format!("node {version}")).unwrap();
        node
    }

    fn same_bytes(a: &Path, b: &Path) -> bool {
        fs::read(a).ok() == fs::read(b).ok()
    }

    fn place_fake(dir: &Path, node: &Path) -> io::Result<PathBuf> {
        place_with(dir, node, |d| same_bytes(d, node), |t| same_bytes(t, node), link_or_copy)
    }

    #[test]
    fn bare_words_are_what_every_shell_reads_as_one_word() {
        for ok in [
            "C:/Users/jo/AppData/Local/SecondBrain/bin/sb-node.exe",
            r"C:\Users\jo\AppData\Local\SecondBrain\bin\sb-node.exe",
            r"c:\Users\JOSMIT~1\AppData\Local\SecondBrain\bin\sb-node.exe",
            "D:/a_b/c.d/e-f.exe",
        ] {
            assert!(is_bare_word(ok), "{ok}");
        }
        for bad in [
            r"C:\Users\Jo Smith\AppData\Local\SecondBrain\bin\sb-node.exe",
            r"C:\Program Files\nodejs\node.exe",
            r"C:\Users\José\bin\sb-node.exe",
            r"C:\a&b\node.exe",
            r"C:\a(1)\node.exe",
            r"C:\100%\node.exe",
            r"C:\a'b\node.exe",
            r"C:\a$b\node.exe",
            r"C:\a,b\node.exe",
            r"C:\a=b\node.exe",
            "C:",
            "C:/",
            "node.exe",
            "/usr/local/bin/node",
            r"\\server\share\node.exe",
            "",
        ] {
            assert!(!is_bare_word(bad), "{bad}");
        }
    }

    #[test]
    fn places_the_launcher_and_returns_its_path() {
        let base = temp_dir("place");
        let node = fake_node(&base, "26.13.1");
        let dir = base.join("bin");
        let launcher = place_fake(&dir, &node).unwrap();
        assert_eq!(launcher, dir.join(LAUNCHER_FILE));
        assert!(same_bytes(&launcher, &node));
        assert_eq!(names(&dir), vec![LAUNCHER_FILE.to_string()], "no temp files left");
        fs::remove_dir_all(&base).unwrap();
    }

    #[test]
    fn leaves_a_current_launcher_alone() {
        let base = temp_dir("keep");
        let node = fake_node(&base, "26.13.1");
        let dir = base.join("bin");
        place_fake(&dir, &node).unwrap();
        let linked = Cell::new(0);
        let again = place_with(
            &dir,
            &node,
            |d| same_bytes(d, &node),
            |_| true,
            |a, b| {
                linked.set(linked.get() + 1);
                link_or_copy(a, b)
            },
        )
        .unwrap();
        assert_eq!(again, dir.join(LAUNCHER_FILE));
        assert_eq!(linked.get(), 0, "a launcher that is current is not remade");
        fs::remove_dir_all(&base).unwrap();
    }

    #[test]
    fn a_new_pinned_version_replaces_the_launcher() {
        let base = temp_dir("update");
        let old_runtime = base.join("node-v1");
        let new_runtime = base.join("node-v2");
        fs::create_dir_all(&old_runtime).unwrap();
        fs::create_dir_all(&new_runtime).unwrap();
        let dir = base.join("bin");
        let launcher = place_fake(&dir, &fake_node(&old_runtime, "1")).unwrap();
        assert_eq!(fs::read_to_string(&launcher).unwrap(), "node 1");
        let launcher = place_fake(&dir, &fake_node(&new_runtime, "2")).unwrap();
        assert_eq!(fs::read_to_string(&launcher).unwrap(), "node 2");
        assert_eq!(names(&dir), vec![LAUNCHER_FILE.to_string()]);
        fs::remove_dir_all(&base).unwrap();
    }

    #[test]
    fn deleting_the_runtime_folder_does_not_break_the_launcher() {
        // The runtime clean-up deletes node-v* folders nobody is recorded as
        // using; the launcher must not be pointing into one.
        let base = temp_dir("gc");
        let runtime = base.join("runtime");
        let version = runtime.join("node-v26.13.1");
        fs::create_dir_all(&version).unwrap();
        let node = fake_node(&version, "26.13.1");
        let launcher = place_fake(&base.join("bin"), &node).unwrap();
        fs::remove_dir_all(&runtime).unwrap();
        assert!(!node.exists());
        assert_eq!(fs::read_to_string(&launcher).unwrap(), "node 26.13.1");
        fs::remove_dir_all(&base).unwrap();
    }

    #[test]
    fn falls_back_to_a_copy_where_a_hard_link_is_refused() {
        let base = temp_dir("copy");
        let node = fake_node(&base, "26.13.1");
        let dir = base.join("bin");
        let launcher = place_with(
            &dir,
            &node,
            |_| false,
            |t| same_bytes(t, &node),
            |from, to| {
                // The same shape as `link_or_copy`, with the link refused.
                let refused: io::Result<()> = Err(io::Error::other("cross-device"));
                refused.or_else(|_| fs::copy(from, to).map(|_| ()))
            },
        )
        .unwrap();
        assert!(same_bytes(&launcher, &node));
        fs::remove_file(&node).unwrap();
        assert!(launcher.is_file(), "a copy outlives the original");
        fs::remove_dir_all(&base).unwrap();
    }

    #[test]
    fn a_launcher_that_does_not_run_is_never_put_in_place() {
        let base = temp_dir("broken");
        let old_runtime = base.join("a");
        let new_runtime = base.join("b");
        fs::create_dir_all(&old_runtime).unwrap();
        fs::create_dir_all(&new_runtime).unwrap();
        let dir = base.join("bin");
        let launcher = place_fake(&dir, &fake_node(&old_runtime, "1")).unwrap();
        let err = place_with(&dir, &fake_node(&new_runtime, "2"), |_| false, |_| false, link_or_copy);
        assert!(err.is_err());
        assert_eq!(fs::read_to_string(&launcher).unwrap(), "node 1", "the working launcher stays");
        assert_eq!(names(&dir), vec![LAUNCHER_FILE.to_string()], "and no temp file is left");
        fs::remove_dir_all(&base).unwrap();
    }

    #[test]
    fn sweeps_its_own_leftovers_and_nothing_else() {
        let base = temp_dir("sweep");
        let node = fake_node(&base, "1");
        let dir = base.join("bin");
        fs::create_dir_all(&dir).unwrap();
        fs::write(dir.join(format!("{TMP_MARK}1-2.exe")), "partial").unwrap();
        fs::write(dir.join(format!("{TMP_MARK}1-3.old")), "old").unwrap();
        fs::write(dir.join("their-tool.exe"), "not ours").unwrap();
        place_fake(&dir, &node).unwrap();
        assert_eq!(names(&dir), vec![LAUNCHER_FILE.to_string(), "their-tool.exe".to_string()]);
        fs::remove_dir_all(&base).unwrap();
    }

    #[test]
    fn no_launcher_folder_means_the_runtime_is_registered_as_it_is() {
        let node = PathBuf::from("/runtime/node-v1/bin/node");
        assert_eq!(for_hooks_in(None, &node), node);
        // Off Windows there is no folder, so macOS and Linux never change.
        if !cfg!(windows) {
            assert_eq!(launcher_dir(), None);
            assert_eq!(for_hooks(&node), node);
        }
    }

    #[test]
    fn a_launcher_that_cannot_be_made_falls_back_to_the_runtime() {
        let base = temp_dir("fallback");
        let node = base.join("missing-node.exe"); // linking and copying it both fail
        let dir = base.join("bin");
        assert_eq!(for_hooks_in(Some(&dir), &node), node);
        fs::remove_dir_all(&base).unwrap();
    }

    #[test]
    fn the_persons_own_node_keeps_a_one_word_path_and_drops_one_with_a_space() {
        let spaced = PathBuf::from(r"C:\Program Files\nodejs\node.exe");
        let plain = PathBuf::from(r"C:\nodejs\node.exe");
        let posix = PathBuf::from("/Users/jo/Library/Application Support/node");
        assert_eq!(system_for_hooks_on(true, Some(&spaced)), None, "plain `node` from the PATH");
        assert_eq!(system_for_hooks_on(true, Some(&plain)), Some(plain.clone()));
        assert_eq!(system_for_hooks_on(true, None), None);
        // macOS and Linux never change: a quoted first word is fine there.
        assert_eq!(system_for_hooks_on(false, Some(&posix)), Some(posix.clone()));
        assert_eq!(system_for_hooks_on(false, None), None);
    }

    /// With the real shells and a real `node.exe`: only on a Windows machine
    /// that has a `node` on its PATH (the CI job that builds the app does).
    #[cfg(windows)]
    mod windows {
        use super::*;
        use std::io::Write;
        use std::process::{Command, Stdio};
        use std::time::Duration;

        fn node_on_path() -> Option<PathBuf> {
            let out = Command::new("where").arg("node").output().ok()?;
            let line = String::from_utf8_lossy(&out.stdout).lines().next()?.trim().to_string();
            (!line.is_empty()).then(|| PathBuf::from(line))
        }

        /// Runs `exe` with `args` and `stdin`; the exit code and what it printed.
        ///
        /// `wait_with_output` waits until the child exits and drops the process
        /// and pipe handles. Windows can keep the image mapped a little longer
        /// than that, so deleting the tree is [`remove_dir_when_free`].
        fn run(exe: &Path, args: &[&str], stdin: &str) -> (i32, String) {
            let mut child = Command::new(exe)
                .args(args)
                .stdin(Stdio::piped())
                .stdout(Stdio::piped())
                .stderr(Stdio::piped())
                .spawn()
                .unwrap();
            // The temporary `ChildStdin` drops here, which closes the pipe so a
            // script waiting on `end` can exit before the wait below.
            child.stdin.take().unwrap().write_all(stdin.as_bytes()).unwrap();
            let out = child.wait_with_output().unwrap();
            (out.status.code().unwrap_or(-1), String::from_utf8_lossy(&out.stdout).to_string())
        }

        /// Deletes `dir` once nothing still has a file in it open.
        ///
        /// Right after `run` returns, `remove_dir_all` can fail with
        /// ERROR_SHARING_VIOLATION (32) or ERROR_ACCESS_DENIED (5): the process
        /// is gone, but Windows has not dropped the executable mapping yet
        /// (Defender scanning the copied `node.exe` does the same). Retry those
        /// two; any other error is a real failure.
        fn remove_dir_when_free(dir: &Path) {
            const IN_USE: [i32; 2] = [5, 32];
            let mut pause = Duration::from_millis(25);
            let mut last = None;
            for _ in 0..12 {
                match fs::remove_dir_all(dir) {
                    Ok(()) => return,
                    Err(e) if e.kind() == std::io::ErrorKind::NotFound => return,
                    Err(e) if e.raw_os_error().is_some_and(|code| IN_USE.contains(&code)) => {
                        last = Some(e);
                        std::thread::sleep(pause);
                        pause = (pause * 2).min(Duration::from_millis(400));
                    }
                    Err(e) => panic!("removing {}: {e}", dir.display()),
                }
            }
            panic!("removing {} still in use: {}", dir.display(), last.unwrap());
        }

        const READ_STDIN_EXIT_7: &str =
            "let d='';process.stdin.on('data',c=>d+=c).on('end',()=>{console.log('got:'+d);process.exit(7)})";

        #[test]
        fn a_real_launcher_passes_stdin_and_the_exit_code_through() {
            let Some(real) = node_on_path() else {
                eprintln!("skipped: no node on PATH");
                return;
            };
            let base = temp_dir("win-real");
            // The runtime sits in a folder with a space, as a profile's can.
            let runtime = base.join("Private Node");
            fs::create_dir_all(&runtime).unwrap();
            let node = runtime.join("node.exe");
            fs::copy(real, &node).unwrap();
            let version = run(&node, &["--version"], "").1.trim().to_string();
            let launcher = place_with(
                &base.join("bin"),
                &node,
                |_| false,
                |t| run(t, &["--version"], "").1.trim() == version,
                link_or_copy,
            )
            .unwrap();
            let (code, out) = run(&launcher, &["-e", READ_STDIN_EXIT_7], "{\"hook\":1}");
            assert_eq!((code, out.trim()), (7, "got:{\"hook\":1}"));
            // And it outlives the runtime folder.
            remove_dir_when_free(&runtime);
            assert_eq!(run(&launcher, &["--version"], "").1.trim(), version);
            remove_dir_when_free(&base);
        }

        #[test]
        fn a_launcher_a_hook_is_running_right_now_is_still_replaced() {
            let Some(real) = node_on_path() else {
                eprintln!("skipped: no node on PATH");
                return;
            };
            let base = temp_dir("win-busy");
            let node = base.join("node.exe");
            fs::copy(real, &node).unwrap();
            let dir = base.join("bin");
            let launcher = place_with(&dir, &node, |_| false, |_| true, link_or_copy).unwrap();
            // A hook that has the launcher open, as Windows holds a running image.
            let mut busy = Command::new(&launcher)
                .args(["-e", "setTimeout(() => {}, 20000)"])
                .stdin(Stdio::null())
                .spawn()
                .unwrap();
            std::thread::sleep(Duration::from_millis(700));
            let placed = place_with(&dir, &node, |_| false, |_| true, link_or_copy);
            let _ = busy.kill();
            let _ = busy.wait();
            assert_eq!(placed.unwrap(), launcher);
            assert_eq!(run(&launcher, &["--version"], "").0, 0);
            place_with(&dir, &node, |_| true, |_| true, link_or_copy).unwrap(); // sweeps the moved-aside file
            assert_eq!(names(&dir), vec![LAUNCHER_FILE.to_string()]);
            remove_dir_when_free(&base);
        }

        #[test]
        fn a_folder_with_a_space_gets_a_short_name_or_is_refused_never_registered_with_a_space() {
            let base = temp_dir("win-short");
            let dir = base.join("Jo Smith").join("SecondBrain").join("bin");
            fs::create_dir_all(&dir).unwrap();
            let file = dir.join(LAUNCHER_FILE);
            fs::write(&file, "x").unwrap();
            match bare_path(&file) {
                Some(short) => {
                    assert!(is_bare(&short), "{}", short.display());
                    assert!(short.is_file(), "the short name opens the same file");
                }
                None => eprintln!("no 8.3 name on this volume: the runtime would be registered as it is"),
            }
            fs::remove_dir_all(&base).unwrap();
        }
    }

}
