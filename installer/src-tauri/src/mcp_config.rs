//! Writes MCP connector entries for locally-installed AI tools.
//!
//! Existing config is merged, never replaced. Claude Code and Cursor keep
//! fixed home-relative config paths; Devin follows the platform config
//! directory (`%APPDATA%\devin` on Windows, `$XDG_CONFIG_HOME/devin` or
//! `~/.config/devin` elsewhere). OpenCode reads `$OPENCODE_CONFIG_DIR`, else
//! `$XDG_CONFIG_HOME/opencode` (or `~/.config/opencode`). Codex is TOML and normally goes through its own
//! `codex mcp add` command; the file path here is only the fallback.

use serde_json::{json, Map, Value};
use std::ffi::OsStr;
use std::fs;
use std::path::{Path, PathBuf};

pub const SERVER_KEY: &str = "second-brain";

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Tool {
    ClaudeCode,
    Cursor,
    Devin,
    /// Codex CLI. Its MCP entry is added with `codex mcp add` (see
    /// [`codex_add_script`]); [`connect_codex_toml`] is the fallback when the
    /// `codex` command does not resolve.
    Codex,
    /// OpenCode: `opencode.json` / `opencode.jsonc` in its config directory,
    /// merged as strict JSON only.
    OpenCode,
}

/// Shared with `cli_config`, which builds the command lines.
type ConfigPlatform = crate::cli_config::Platform;

fn present_path(value: Option<&OsStr>) -> Option<PathBuf> {
    value.filter(|v| !v.is_empty()).map(PathBuf::from)
}

fn devin_config_dir_for(
    home: &Path,
    platform: ConfigPlatform,
    appdata: Option<&OsStr>,
    xdg_config_home: Option<&OsStr>,
) -> PathBuf {
    let base = match platform {
        ConfigPlatform::Windows => {
            present_path(appdata).unwrap_or_else(|| home.join("AppData").join("Roaming"))
        }
        ConfigPlatform::Unix => {
            present_path(xdg_config_home).unwrap_or_else(|| home.join(".config"))
        }
    };
    base.join("devin")
}

/// The environment variables that move tool config folders. Read once per
/// call from the process; tests build one by hand instead of mutating the
/// process environment.
#[derive(Debug, Clone, Default)]
struct ConfigEnv {
    appdata: Option<std::ffi::OsString>,
    xdg_config_home: Option<std::ffi::OsString>,
    opencode_config_dir: Option<std::ffi::OsString>,
    codex_home: Option<std::ffi::OsString>,
}

impl ConfigEnv {
    fn from_process() -> Self {
        ConfigEnv {
            appdata: std::env::var_os("APPDATA"),
            xdg_config_home: std::env::var_os("XDG_CONFIG_HOME"),
            opencode_config_dir: std::env::var_os("OPENCODE_CONFIG_DIR"),
            codex_home: std::env::var_os("CODEX_HOME"),
        }
    }
}

impl Tool {
    pub fn from_id(id: &str) -> Option<Self> {
        match id {
            "claude-code" => Some(Tool::ClaudeCode),
            "cursor" => Some(Tool::Cursor),
            "devin" => Some(Tool::Devin),
            "codex" => Some(Tool::Codex),
            "opencode" => Some(Tool::OpenCode),
            _ => None,
        }
    }

    fn config_path(self, home: &Path) -> PathBuf {
        self.config_path_for(home, ConfigPlatform::current(), &ConfigEnv::from_process())
    }

    fn config_path_for(self, home: &Path, platform: ConfigPlatform, env: &ConfigEnv) -> PathBuf {
        match self {
            Tool::ClaudeCode => home.join(".claude.json"),
            Tool::Cursor => home.join(".cursor").join("mcp.json"),
            Tool::Devin => devin_config_dir_for(
                home,
                platform,
                env.appdata.as_deref(),
                env.xdg_config_home.as_deref(),
            )
            .join("mcp_config.json"),
            Tool::Codex => codex_home_for(home, env.codex_home.as_deref()).join("config.toml"),
            Tool::OpenCode => opencode_config_file(&opencode_config_dir_for(
                home,
                env.opencode_config_dir.as_deref(),
                env.xdg_config_home.as_deref(),
            )),
        }
    }

    /// Server entry formats differ slightly: Claude Code wants an explicit
    /// transport type; Cursor and Devin infer Streamable HTTP from `url`.
    fn server_entry(self, mcp_url: &str) -> Value {
        match self {
            Tool::ClaudeCode => json!({ "type": "http", "url": mcp_url }),
            Tool::Cursor | Tool::Devin => json!({ "url": mcp_url }),
            Tool::OpenCode => json!({ "type": "remote", "url": mcp_url }),
            // Codex is TOML; never serialized through this path.
            Tool::Codex => json!({ "url": mcp_url }),
        }
    }
}

fn detect_for(tool: Tool, home: &Path, platform: ConfigPlatform, env: &ConfigEnv) -> bool {
    match tool {
        Tool::ClaudeCode => home.join(".claude.json").exists() || home.join(".claude").is_dir(),
        Tool::Cursor => home.join(".cursor").is_dir(),
        Tool::Devin => devin_config_dir_for(
            home,
            platform,
            env.appdata.as_deref(),
            env.xdg_config_home.as_deref(),
        )
        .is_dir(),
        Tool::Codex => codex_home_for(home, env.codex_home.as_deref()).is_dir(),
        Tool::OpenCode => opencode_config_dir_for(
            home,
            env.opencode_config_dir.as_deref(),
            env.xdg_config_home.as_deref(),
        )
        .is_dir(),
    }
}

/// "Installed" = the tool has left its config footprint in the home/config dir.
pub fn detect(tool: Tool, home: &Path) -> bool {
    detect_for(tool, home, ConfigPlatform::current(), &ConfigEnv::from_process())
}

#[derive(Debug, thiserror::Error)]
pub enum McpConfigError {
    #[error("could not read the tool's settings file: {0}")]
    Io(#[from] std::io::Error),
    #[error("the tool's settings file contains something unexpected")]
    Malformed,
    #[error("Devin's settings file is not strict JSON; comments or trailing commas must be edited manually")]
    DevinConfigNotPlainJson,
    #[error("OpenCode's settings file is not strict JSON; comments or trailing commas must be edited manually")]
    OpenCodeConfigNotPlainJson,
    #[error("Codex's config.toml does not parse; it must be fixed manually")]
    CodexConfigNotToml,
}

/// Merges into an already-resolved config path. Tests use this directly so
/// they never have to mutate process-wide APPDATA/XDG variables.
fn connect_at_path(tool: Tool, path: &Path, mcp_url: &str) -> Result<(), McpConfigError> {
    let mut root: Value = match fs::read_to_string(path) {
        Ok(text) if !text.trim().is_empty() => serde_json::from_str(&text).map_err(|_| match tool {
            Tool::Devin => McpConfigError::DevinConfigNotPlainJson,
            Tool::OpenCode => McpConfigError::OpenCodeConfigNotPlainJson,
            _ => McpConfigError::Malformed,
        })?,
        Ok(_) => Value::Object(Map::new()),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Value::Object(Map::new()),
        // A file that is there but cannot be read is not an empty one: it is
        // never written over.
        Err(e) => return Err(e.into()),
    };
    let obj = root.as_object_mut().ok_or(McpConfigError::Malformed)?;

    if tool == Tool::OpenCode {
        merge_opencode(obj, tool.server_entry(mcp_url))?;
        write_tool_file(path, &(serde_json::to_string_pretty(&root)? + "\n"))?;
        return Ok(());
    }

    let servers = obj
        .entry("mcpServers")
        .or_insert_with(|| Value::Object(Map::new()));
    let servers = servers.as_object_mut().ok_or(McpConfigError::Malformed)?;
    servers.insert(SERVER_KEY.to_string(), tool.server_entry(mcp_url));

    write_tool_file(path, &(serde_json::to_string_pretty(&root)? + "\n"))?;
    Ok(())
}

/// Writes another tool's settings file the safe way: whole, through a temp
/// file renamed into place, following a symlink and keeping the file's
/// permissions (see [`crate::atomic_file`]).
fn write_tool_file(path: &Path, text: &str) -> std::io::Result<()> {
    crate::atomic_file::write_atomic(path, text.as_bytes(), crate::atomic_file::Permissions::KeepExisting)
}

/// OpenCode has two config shapes. V1 keys servers directly under `mcp`; V2
/// nests them under `mcp.servers` and still reads V1 entries. A file already in
/// the V2 shape gets the V2 entry; anything else gets the V1 entry, which every
/// OpenCode version reads. A V1 server that happens to be named `servers` has a
/// `type` of its own, which is how the two are told apart.
fn merge_opencode(obj: &mut Map<String, Value>, entry: Value) -> Result<(), McpConfigError> {
    let mcp = obj
        .entry("mcp")
        .or_insert_with(|| Value::Object(Map::new()))
        .as_object_mut()
        .ok_or(McpConfigError::Malformed)?;
    let v2 = mcp
        .get("servers")
        .and_then(Value::as_object)
        .is_some_and(|servers| !servers.contains_key("type"));
    let target = if v2 {
        mcp.get_mut("servers")
            .and_then(Value::as_object_mut)
            .ok_or(McpConfigError::Malformed)?
    } else {
        mcp
    };
    target.insert(SERVER_KEY.to_string(), entry);
    Ok(())
}

/// `$OPENCODE_CONFIG_DIR`, else `$XDG_CONFIG_HOME/opencode`, else
/// `~/.config/opencode`, empty values counting as unset: the order
/// integrations/opencode-plugin/install.sh (and install.ps1) use, so the MCP
/// entry and the plugin always land in the same OpenCode config. OpenCode uses
/// the XDG layout on every platform, Windows included.
fn opencode_config_dir_for(
    home: &Path,
    opencode_config_dir: Option<&OsStr>,
    xdg_config_home: Option<&OsStr>,
) -> PathBuf {
    present_path(opencode_config_dir).unwrap_or_else(|| {
        present_path(xdg_config_home)
            .unwrap_or_else(|| home.join(".config"))
            .join("opencode")
    })
}

/// The global config file to merge into: an existing `opencode.json` first,
/// then an existing `opencode.jsonc`, else a new `opencode.json`.
fn opencode_config_file(dir: &Path) -> PathBuf {
    let json = dir.join("opencode.json");
    let jsonc = dir.join("opencode.jsonc");
    if !json.exists() && jsonc.exists() {
        jsonc
    } else {
        json
    }
}

/// `$CODEX_HOME`, else `~/.codex`.
pub fn codex_home(home: &Path) -> PathBuf {
    codex_home_for(home, std::env::var_os("CODEX_HOME").as_deref())
}

fn codex_home_for(home: &Path, codex_home: Option<&OsStr>) -> PathBuf {
    present_path(codex_home).unwrap_or_else(|| home.join(".codex"))
}

/// The command the app runs (through the login shell) to add the Second Brain
/// server to Codex. The URL is the MCP endpoint only; no credential is ever on
/// it.
pub fn codex_add_script(mcp_url: &str) -> String {
    codex_add_script_for(ConfigPlatform::current(), mcp_url)
}

fn codex_add_script_for(platform: ConfigPlatform, mcp_url: &str) -> String {
    let url = crate::cli_config::shell_quote_for(platform, mcp_url);
    match platform {
        // `exec` replaces the shell so a timeout stops Codex itself.
        ConfigPlatform::Unix => format!("exec codex mcp add {SERVER_KEY} --url {url}"),
        // cmd.exe has no `exec`. The timeout kills the whole process tree.
        ConfigPlatform::Windows => format!("codex mcp add {SERVER_KEY} --url {url}"),
    }
}

/// What Codex's `config.toml` says about the Second Brain server.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum CodexEntry {
    Missing,
    /// A plain URL entry with this address.
    Matches,
    /// Another address, or a different kind of server under our name.
    Differs,
}

/// Reads `config.toml`; `None` when there is no file yet. A file that does
/// not parse is an error, so nothing is ever written over it.
fn read_codex_doc(path: &Path) -> Result<Option<toml_edit::DocumentMut>, McpConfigError> {
    match fs::read_to_string(path) {
        Ok(text) => text
            .parse::<toml_edit::DocumentMut>()
            .map(Some)
            .map_err(|_| McpConfigError::CodexConfigNotToml),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(None),
        Err(e) => Err(e.into()),
    }
}

/// Parsed, so every way TOML can spell the entry counts: a `[mcp_servers.x]`
/// header however it is spaced or quoted, an inline table or dotted keys
/// under `[mcp_servers]`, or dotted keys from the top.
fn codex_entry_in(doc: &toml_edit::DocumentMut, mcp_url: &str) -> CodexEntry {
    let Some(entry) = doc.get("mcp_servers").and_then(|s| s.get(SERVER_KEY)) else {
        return CodexEntry::Missing;
    };
    let url = entry.get("url").and_then(|u| u.as_str());
    if url == Some(mcp_url) && entry.get("command").is_none() {
        CodexEntry::Matches
    } else {
        CodexEntry::Differs
    }
}

#[cfg(test)]
fn codex_entry(config_toml: &Path, mcp_url: &str) -> Result<CodexEntry, McpConfigError> {
    Ok(match read_codex_doc(config_toml)? {
        Some(doc) => codex_entry_in(&doc, mcp_url),
        None => CodexEntry::Missing,
    })
}

/// Settings that belong to the address they were written for. They are
/// dropped when the address changes, so a token for one brain is never sent
/// to another.
const CODEX_ADDRESS_BOUND_KEYS: [&str; 4] =
    ["bearer_token_env_var", "bearer_token", "http_headers", "env_http_headers"];

/// Points an existing entry at `mcp_url`, editing it where it stands. A
/// command-based (stdio) entry under our name becomes a plain URL entry, since
/// none of its keys apply to one; otherwise other settings (timeouts, enabled
/// tools) are kept.
fn codex_repoint(entry: &mut toml_edit::Item, mcp_url: &str) {
    let Some(table) = entry.as_table_like_mut() else {
        // Not a table at all (e.g. `second-brain = "x"`), which Codex cannot
        // read either: replace it with one.
        let mut inline = toml_edit::InlineTable::new();
        inline.insert("url", mcp_url.into());
        *entry = toml_edit::value(inline);
        return;
    };
    let stdio = table.contains_key("command");
    let drop: Vec<String> = table
        .iter()
        .map(|(k, _)| k.to_string())
        .filter(|k| k != "url" && (stdio || CODEX_ADDRESS_BOUND_KEYS.contains(&k.as_str())))
        .collect();
    for key in drop {
        table.remove(&key);
    }
    match table.get_mut("url").and_then(|u| u.as_value_mut()) {
        Some(value) => {
            // Keep the spacing and any comment that sat on the old value.
            let decor = value.decor().clone();
            *value = mcp_url.into();
            *value.decor_mut() = decor;
        }
        None => {
            table.insert("url", toml_edit::value(mcp_url));
        }
    }
}

/// Adds a new entry under `mcp_servers`, in whatever shape that table has.
fn codex_insert(doc: &mut toml_edit::DocumentMut, mcp_url: &str) -> Result<(), McpConfigError> {
    let has_content = !doc.as_table().is_empty() || !doc.to_string().trim().is_empty();
    let servers = doc.entry("mcp_servers").or_insert_with(|| {
        let mut t = toml_edit::Table::new();
        t.set_implicit(true);
        toml_edit::Item::Table(t)
    });
    if let Some(inline) = servers.as_inline_table_mut() {
        let mut entry = toml_edit::InlineTable::new();
        entry.insert("url", mcp_url.into());
        inline.insert(SERVER_KEY, toml_edit::Value::InlineTable(entry));
        return Ok(());
    }
    let servers = servers.as_table_mut().ok_or(McpConfigError::CodexConfigNotToml)?;
    let mut entry = toml_edit::Table::new();
    entry.insert("url", toml_edit::value(mcp_url));
    if has_content {
        // A blank line before the new section, as a person would write it.
        entry.decor_mut().set_prefix("\n");
    }
    servers.insert(SERVER_KEY, toml_edit::Item::Table(entry));
    Ok(())
}

/// Writes the Second Brain server into Codex's `config.toml`. The file is
/// parsed and edited with `toml_edit`, which keeps the person's comments,
/// spacing and ordering. An entry that already points at `mcp_url` leaves the
/// file byte for byte as it was; one with another address is updated in
/// place; a file that does not parse is refused and left untouched.
pub fn connect_codex_toml(path: &Path, mcp_url: &str) -> Result<(), McpConfigError> {
    let mut doc = read_codex_doc(path)?.unwrap_or_default();
    match codex_entry_in(&doc, mcp_url) {
        CodexEntry::Matches => return Ok(()),
        CodexEntry::Differs => {
            let entry = doc
                .get_mut("mcp_servers")
                .and_then(|s| s.get_mut(SERVER_KEY))
                .expect("found above");
            codex_repoint(entry, mcp_url);
        }
        CodexEntry::Missing => codex_insert(&mut doc, mcp_url)?,
    }
    let text = doc.to_string();
    // Never write something Codex could not read back.
    let check: toml_edit::DocumentMut = text.parse().map_err(|_| McpConfigError::CodexConfigNotToml)?;
    if codex_entry_in(&check, mcp_url) != CodexEntry::Matches {
        return Err(McpConfigError::CodexConfigNotToml);
    }
    write_tool_file(path, &text)?;
    Ok(())
}

/// Connects Codex: `try_cli` runs `codex mcp add` (the app passes a closure
/// that does, when the `codex` command resolves), then the file is checked
/// either way. Whether the command succeeded, failed or wrote somewhere else,
/// the result is an entry with this exact address, or an error.
pub fn connect_codex(
    config_toml: &Path,
    mcp_url: &str,
    try_cli: impl FnOnce(),
) -> Result<(), McpConfigError> {
    // Refuse before running anything if the file cannot be edited safely.
    read_codex_doc(config_toml)?;
    try_cli();
    connect_codex_toml(config_toml, mcp_url)
}

/// Merges the Second Brain server into the tool's MCP config and returns the
/// path written. Creates the file (and parent dir) when missing.
pub fn connect(tool: Tool, home: &Path, mcp_url: &str) -> Result<PathBuf, McpConfigError> {
    let path = tool.config_path(home);
    if tool == Tool::Codex {
        connect_codex_toml(&path, mcp_url)?;
        return Ok(path);
    }
    connect_at_path(tool, &path, mcp_url)?;
    Ok(path)
}

impl From<serde_json::Error> for McpConfigError {
    fn from(_: serde_json::Error) -> Self {
        McpConfigError::Malformed
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn temp_home() -> PathBuf {
        let dir = std::env::temp_dir().join(format!(
            "sb-installer-test-{}-{:?}-{}",
            std::process::id(),
            std::thread::current().id(),
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        ));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(&dir).unwrap();
        dir
    }

    const MCP: &str = "https://second-brain.demo.workers.dev/mcp";

    #[test]
    fn creates_fresh_configs() {
        let home = temp_home();
        let claude = connect(Tool::ClaudeCode, &home, MCP).unwrap();
        assert_eq!(claude, home.join(".claude.json"));
        let parsed: Value = serde_json::from_str(&fs::read_to_string(&claude).unwrap()).unwrap();
        assert_eq!(parsed["mcpServers"][SERVER_KEY]["type"], "http");
        assert_eq!(parsed["mcpServers"][SERVER_KEY]["url"], MCP);

        let cursor = connect(Tool::Cursor, &home, MCP).unwrap();
        assert_eq!(cursor, home.join(".cursor").join("mcp.json"));
        let parsed: Value = serde_json::from_str(&fs::read_to_string(&cursor).unwrap()).unwrap();
        assert_eq!(parsed["mcpServers"][SERVER_KEY]["url"], MCP);
        assert!(parsed["mcpServers"][SERVER_KEY].get("type").is_none());

        let devin = home.join("devin").join("mcp_config.json");
        connect_at_path(Tool::Devin, &devin, MCP).unwrap();
        let parsed: Value = serde_json::from_str(&fs::read_to_string(&devin).unwrap()).unwrap();
        assert_eq!(parsed["mcpServers"][SERVER_KEY]["url"], MCP);
        assert!(parsed["mcpServers"][SERVER_KEY].get("type").is_none());
    }

    #[test]
    fn devin_paths_follow_platform_config_dirs() {
        let home = PathBuf::from(if cfg!(windows) {
            "C:/Users/Test"
        } else {
            "/home/test"
        });
        let roaming = OsStr::new(if cfg!(windows) {
            "C:/Users/Test/AppData/Roaming"
        } else {
            "/xdg"
        });
        let xdg = OsStr::new("/custom-config");

        assert_eq!(
            devin_config_dir_for(&home, ConfigPlatform::Windows, Some(roaming), None),
            present_path(Some(roaming)).unwrap().join("devin")
        );
        assert_eq!(
            devin_config_dir_for(&home, ConfigPlatform::Windows, None, None),
            home.join("AppData").join("Roaming").join("devin")
        );
        assert_eq!(
            devin_config_dir_for(&home, ConfigPlatform::Unix, None, Some(xdg)),
            PathBuf::from("/custom-config").join("devin")
        );
        assert_eq!(
            devin_config_dir_for(&home, ConfigPlatform::Unix, None, None),
            home.join(".config").join("devin")
        );
    }

    #[test]
    fn merge_preserves_existing_settings() {
        let home = temp_home();
        fs::write(
            home.join(".claude.json"),
            r#"{"theme":"dark","mcpServers":{"other":{"type":"stdio","command":"x"}}}"#,
        )
        .unwrap();
        connect(Tool::ClaudeCode, &home, MCP).unwrap();
        let parsed: Value =
            serde_json::from_str(&fs::read_to_string(home.join(".claude.json")).unwrap()).unwrap();
        assert_eq!(parsed["theme"], "dark");
        assert_eq!(parsed["mcpServers"]["other"]["command"], "x");
        assert_eq!(parsed["mcpServers"][SERVER_KEY]["url"], MCP);
    }

    #[test]
    fn devin_merge_preserves_existing_settings() {
        let home = temp_home();
        let path = home.join("devin").join("mcp_config.json");
        fs::create_dir_all(path.parent().unwrap()).unwrap();
        fs::write(
            &path,
            r#"{"mcpServers":{"other":{"url":"https://other.example/mcp"}},"permissions":{"allow":[]}}"#,
        )
        .unwrap();
        connect_at_path(Tool::Devin, &path, MCP).unwrap();
        let parsed: Value = serde_json::from_str(&fs::read_to_string(&path).unwrap()).unwrap();
        assert_eq!(parsed["permissions"]["allow"], json!([]));
        assert_eq!(
            parsed["mcpServers"]["other"]["url"],
            "https://other.example/mcp"
        );
        assert_eq!(parsed["mcpServers"][SERVER_KEY]["url"], MCP);
    }

    #[test]
    fn rewrites_stale_url_on_reconnect() {
        let home = temp_home();
        connect(Tool::Cursor, &home, "https://old.workers.dev/mcp").unwrap();
        connect(Tool::Cursor, &home, MCP).unwrap();
        let parsed: Value = serde_json::from_str(
            &fs::read_to_string(home.join(".cursor").join("mcp.json")).unwrap(),
        )
        .unwrap();
        assert_eq!(parsed["mcpServers"][SERVER_KEY]["url"], MCP);
    }

    #[test]
    fn malformed_config_is_not_clobbered() {
        let home = temp_home();
        fs::write(home.join(".claude.json"), "not json at all {{{").unwrap();
        let err = connect(Tool::ClaudeCode, &home, MCP).unwrap_err();
        assert!(matches!(err, McpConfigError::Malformed));
        // Original content untouched.
        assert_eq!(
            fs::read_to_string(home.join(".claude.json")).unwrap(),
            "not json at all {{{"
        );
    }

    #[test]
    fn an_unreadable_config_is_not_clobbered() {
        let home = temp_home();
        // Not UTF-8, so reading it as text fails.
        let original: &[u8] = b"{\"mcpServers\":{\"x\":{\"url\":\"\xff\xfe\"}}}";
        fs::write(home.join(".claude.json"), original).unwrap();
        let err = connect(Tool::ClaudeCode, &home, MCP).unwrap_err();
        assert!(matches!(err, McpConfigError::Io(_)), "{err:?}");
        assert_eq!(fs::read(home.join(".claude.json")).unwrap(), original);
    }

    #[cfg(unix)]
    #[test]
    fn writes_are_atomic_keep_the_mode_and_follow_a_symlink() {
        use std::os::unix::fs::{symlink, PermissionsExt};
        let home = temp_home();
        // Direct file: the mode a person gave it survives, no temp file is left.
        let direct = home.join(".cursor").join("mcp.json");
        fs::create_dir_all(direct.parent().unwrap()).unwrap();
        fs::write(&direct, r#"{"mcpServers":{"other":{"url":"https://o/mcp"}}}"#).unwrap();
        fs::set_permissions(&direct, fs::Permissions::from_mode(0o640)).unwrap();
        connect(Tool::Cursor, &home, MCP).unwrap();
        assert_eq!(fs::metadata(&direct).unwrap().permissions().mode() & 0o7777, 0o640);
        assert_eq!(fs::read_dir(direct.parent().unwrap()).unwrap().count(), 1);

        // ~/.claude.json is a link into a dotfiles repository: still a link.
        let repo = home.join("dotfiles");
        fs::create_dir_all(&repo).unwrap();
        let real = repo.join("claude.json");
        fs::write(&real, r#"{"numStartups":3}"#).unwrap();
        fs::set_permissions(&real, fs::Permissions::from_mode(0o600)).unwrap();
        let link = home.join(".claude.json");
        symlink(&real, &link).unwrap();
        connect(Tool::ClaudeCode, &home, MCP).unwrap();
        assert!(fs::symlink_metadata(&link).unwrap().file_type().is_symlink());
        let parsed: Value = serde_json::from_str(&fs::read_to_string(&real).unwrap()).unwrap();
        assert_eq!(parsed["numStartups"], 3);
        assert_eq!(parsed["mcpServers"][SERVER_KEY]["url"], MCP);
        assert_eq!(fs::metadata(&real).unwrap().permissions().mode() & 0o7777, 0o600);
        assert_eq!(fs::read_dir(&repo).unwrap().count(), 1, "no temp file in the repo");

        // Same for Codex's TOML.
        let codex = home.join(".codex").join("config.toml");
        fs::create_dir_all(codex.parent().unwrap()).unwrap();
        let real_toml = repo.join("codex.toml");
        fs::write(&real_toml, "model = \"x\"\n").unwrap();
        symlink(&real_toml, &codex).unwrap();
        connect_codex_toml(&codex, MCP).unwrap();
        assert!(fs::symlink_metadata(&codex).unwrap().file_type().is_symlink());
        assert!(fs::read_to_string(&real_toml).unwrap().contains(MCP));
    }

    #[test]
    fn codex_home_moves_detection_as_well_as_connect() {
        let home = temp_home();
        let custom = home.join("my-codex");
        fs::create_dir_all(&custom).unwrap();
        let env = ConfigEnv { codex_home: Some(custom.clone().into_os_string()), ..ConfigEnv::default() };
        assert!(!detect_for(Tool::Codex, &home, ConfigPlatform::Unix, &ConfigEnv::default()));
        assert!(detect_for(Tool::Codex, &home, ConfigPlatform::Unix, &env));
        assert_eq!(
            Tool::Codex.config_path_for(&home, ConfigPlatform::Unix, &env),
            custom.join("config.toml")
        );
        // An empty value counts as unset, as it does for connect.
        let empty = ConfigEnv { codex_home: Some("".into()), ..ConfigEnv::default() };
        assert!(!detect_for(Tool::Codex, &home, ConfigPlatform::Unix, &empty));
    }

    #[test]
    fn devin_jsonc_config_is_refused_and_not_clobbered() {
        let home = temp_home();
        let path = home.join("devin").join("mcp_config.json");
        fs::create_dir_all(path.parent().unwrap()).unwrap();
        let original = "{\n  // Devin permits comments here.\n  \"mcpServers\": {},\n}\n";
        fs::write(&path, original).unwrap();
        let err = connect_at_path(Tool::Devin, &path, MCP).unwrap_err();
        assert!(matches!(err, McpConfigError::DevinConfigNotPlainJson));
        assert_eq!(fs::read_to_string(&path).unwrap(), original);
    }

    #[test]
    fn detect_by_footprint() {
        let home = temp_home();
        assert!(!detect_for(
            Tool::ClaudeCode,
            &home,
            ConfigPlatform::Unix, &ConfigEnv::default()));
        assert!(!detect_for(
            Tool::Cursor,
            &home,
            ConfigPlatform::Unix, &ConfigEnv::default()));
        assert!(!detect_for(
            Tool::Devin,
            &home,
            ConfigPlatform::Unix, &ConfigEnv::default()));
        fs::create_dir_all(home.join(".cursor")).unwrap();
        assert!(detect_for(
            Tool::Cursor,
            &home,
            ConfigPlatform::Unix, &ConfigEnv::default()));
        fs::write(home.join(".claude.json"), "{}").unwrap();
        assert!(detect_for(
            Tool::ClaudeCode,
            &home,
            ConfigPlatform::Unix, &ConfigEnv::default()));
        fs::create_dir_all(home.join(".config").join("devin")).unwrap();
        assert!(detect_for(
            Tool::Devin,
            &home,
            ConfigPlatform::Unix, &ConfigEnv::default()));
    }

    #[test]
    fn opencode_creates_a_fresh_config() {
        let home = temp_home();
        let dir = opencode_config_dir_for(&home, None, None);
        assert_eq!(dir, home.join(".config").join("opencode"));
        let path = opencode_config_file(&dir);
        assert_eq!(path, dir.join("opencode.json"));
        connect_at_path(Tool::OpenCode, &path, MCP).unwrap();
        let parsed: Value = serde_json::from_str(&fs::read_to_string(&path).unwrap()).unwrap();
        assert_eq!(parsed["mcp"][SERVER_KEY]["type"], "remote");
        assert_eq!(parsed["mcp"][SERVER_KEY]["url"], MCP);
    }

    #[test]
    fn opencode_dir_follows_xdg() {
        let home = temp_home();
        assert_eq!(
            opencode_config_dir_for(&home, None, Some(OsStr::new("/xdg"))),
            PathBuf::from("/xdg").join("opencode")
        );
        assert_eq!(
            opencode_config_dir_for(&home, None, Some(OsStr::new(""))),
            home.join(".config").join("opencode")
        );
    }

    /// The same order integrations/opencode-plugin/install.sh resolves, so the
    /// MCP entry and the plugin land in the same OpenCode config.
    #[test]
    fn opencode_dir_prefers_opencode_config_dir() {
        let home = temp_home();
        assert_eq!(
            opencode_config_dir_for(&home, Some(OsStr::new("/oc")), Some(OsStr::new("/xdg"))),
            PathBuf::from("/oc")
        );
        // Set but empty counts as unset, as `${VAR:-...}` does.
        assert_eq!(
            opencode_config_dir_for(&home, Some(OsStr::new("")), Some(OsStr::new("/xdg"))),
            PathBuf::from("/xdg").join("opencode")
        );
        let custom = home.join("oc-custom");
        fs::create_dir_all(&custom).unwrap();
        let env = ConfigEnv {
            opencode_config_dir: Some(custom.clone().into_os_string()),
            ..ConfigEnv::default()
        };
        assert!(detect_for(Tool::OpenCode, &home, ConfigPlatform::Unix, &env));
        assert_eq!(
            Tool::OpenCode.config_path_for(&home, ConfigPlatform::Unix, &env),
            custom.join("opencode.json")
        );
    }

    #[test]
    fn opencode_prefers_an_existing_jsonc_only_when_no_json_exists() {
        let home = temp_home();
        let dir = home.join("opencode");
        fs::create_dir_all(&dir).unwrap();
        fs::write(dir.join("opencode.jsonc"), "{}").unwrap();
        assert_eq!(opencode_config_file(&dir), dir.join("opencode.jsonc"));
        fs::write(dir.join("opencode.json"), "{}").unwrap();
        assert_eq!(opencode_config_file(&dir), dir.join("opencode.json"));
    }

    #[test]
    fn opencode_merge_preserves_strict_json() {
        let home = temp_home();
        let path = home.join("opencode").join("opencode.json");
        fs::create_dir_all(path.parent().unwrap()).unwrap();
        fs::write(
            &path,
            r#"{"$schema":"https://opencode.ai/config.json","theme":"system","mcp":{"other":{"type":"local","command":["x"]}}}"#,
        )
        .unwrap();
        connect_at_path(Tool::OpenCode, &path, MCP).unwrap();
        let parsed: Value = serde_json::from_str(&fs::read_to_string(&path).unwrap()).unwrap();
        assert_eq!(parsed["theme"], "system");
        assert_eq!(parsed["$schema"], "https://opencode.ai/config.json");
        assert_eq!(parsed["mcp"]["other"]["command"][0], "x");
        assert_eq!(parsed["mcp"][SERVER_KEY]["url"], MCP);
    }

    #[test]
    fn opencode_merge_keeps_the_key_order() {
        let home = temp_home();
        let path = home.join("opencode").join("opencode.json");
        fs::create_dir_all(path.parent().unwrap()).unwrap();
        fs::write(
            &path,
            r#"{"$schema":"https://opencode.ai/config.json","theme":"system","model":"x","mcp":{"zeta":{"type":"local","command":["z"]},"alpha":{"type":"local","command":["a"]}},"agent":{}}"#,
        )
        .unwrap();
        connect_at_path(Tool::OpenCode, &path, MCP).unwrap();
        let text = fs::read_to_string(&path).unwrap();
        let at = |needle: &str| text.find(needle).unwrap_or_else(|| panic!("{needle} in {text}"));
        assert!(at("$schema") < at("\"theme\"") && at("\"theme\"") < at("\"model\""));
        assert!(at("\"model\"") < at("\"mcp\"") && at("\"mcp\"") < at("\"agent\""));
        assert!(at("zeta") < at("alpha") && at("alpha") < at(SERVER_KEY));
    }

    #[test]
    fn opencode_v2_layout_gets_a_v2_entry() {
        let home = temp_home();
        let path = home.join("opencode").join("opencode.json");
        fs::create_dir_all(path.parent().unwrap()).unwrap();
        fs::write(&path, r#"{"mcp":{"servers":{"other":{"type":"remote","url":"https://o/mcp"}}}}"#)
            .unwrap();
        connect_at_path(Tool::OpenCode, &path, MCP).unwrap();
        let parsed: Value = serde_json::from_str(&fs::read_to_string(&path).unwrap()).unwrap();
        assert_eq!(parsed["mcp"]["servers"][SERVER_KEY]["url"], MCP);
        assert_eq!(parsed["mcp"]["servers"]["other"]["url"], "https://o/mcp");
        assert!(parsed["mcp"].get(SERVER_KEY).is_none());
    }

    #[test]
    fn opencode_jsonc_is_refused_and_not_clobbered() {
        let home = temp_home();
        let path = home.join("opencode").join("opencode.jsonc");
        fs::create_dir_all(path.parent().unwrap()).unwrap();
        let original = "{\n  // my settings\n  \"theme\": \"system\",\n}\n";
        fs::write(&path, original).unwrap();
        let err = connect_at_path(Tool::OpenCode, &path, MCP).unwrap_err();
        assert!(matches!(err, McpConfigError::OpenCodeConfigNotPlainJson));
        assert_eq!(fs::read_to_string(&path).unwrap(), original);
    }

    #[test]
    fn codex_add_script_carries_only_the_mcp_url() {
        for platform in [ConfigPlatform::Unix, ConfigPlatform::Windows] {
            let script = codex_add_script_for(platform, MCP);
            assert!(script.contains(MCP));
            assert!(!script.contains("bearer"));
            assert!(!script.contains("token"));
            assert!(!script.contains("--env"));
        }
    }

    #[test]
    fn codex_add_script_execs_codex_on_unix() {
        // `exec` replaces the login shell, so a timeout stops Codex itself.
        assert_eq!(
            codex_add_script_for(ConfigPlatform::Unix, MCP),
            "exec codex mcp add second-brain --url 'https://second-brain.demo.workers.dev/mcp'"
        );
    }

    #[test]
    fn codex_add_script_is_a_plain_cmd_line_on_windows() {
        // cmd.exe has no `exec`; it would try to run a program by that name.
        assert_eq!(
            codex_add_script_for(ConfigPlatform::Windows, MCP),
            "codex mcp add second-brain --url \"https://second-brain.demo.workers.dev/mcp\""
        );
    }

    const OLD: &str = "https://old.workers.dev/mcp";

    fn codex_file(home: &Path, text: &str) -> PathBuf {
        let path = home.join(".codex").join("config.toml");
        fs::create_dir_all(path.parent().unwrap()).unwrap();
        fs::write(&path, text).unwrap();
        path
    }

    /// The file still parses, has exactly one second-brain server, and it
    /// points at `url`.
    fn assert_one_entry(path: &Path, url: &str) -> toml_edit::DocumentMut {
        let text = fs::read_to_string(path).unwrap();
        let doc: toml_edit::DocumentMut = text.parse().expect("config.toml still parses");
        assert_eq!(doc["mcp_servers"][SERVER_KEY]["url"].as_str(), Some(url), "{text}");
        let keys = text.replace(url, "").replace(OLD, "").matches("second-brain").count();
        assert_eq!(keys, 1, "one entry only:\n{text}");
        doc
    }

    #[test]
    fn codex_toml_fallback_appends_and_reconciles() {
        let home = temp_home();
        let path = codex_file(
            &home,
            "# my settings\nmodel = \"o3\" # fast\n\n[mcp_servers.other]\nurl = \"https://o/mcp\"",
        );
        assert_eq!(codex_entry(&path, MCP).unwrap(), CodexEntry::Missing);
        connect_codex_toml(&path, MCP).unwrap();
        let text = fs::read_to_string(&path).unwrap();
        assert!(text.starts_with(
            "# my settings\nmodel = \"o3\" # fast\n\n[mcp_servers.other]\nurl = \"https://o/mcp\"\n"
        ));
        assert!(text.ends_with(&format!("\n\n[mcp_servers.second-brain]\nurl = \"{MCP}\"\n")));
        assert_eq!(codex_entry(&path, MCP).unwrap(), CodexEntry::Matches);
        // Same URL again: byte for byte unchanged.
        connect_codex_toml(&path, MCP).unwrap();
        assert_eq!(fs::read_to_string(&path).unwrap(), text);
        // A new address updates the entry in place.
        connect_codex_toml(&path, "https://new.workers.dev/mcp").unwrap();
        assert_one_entry(&path, "https://new.workers.dev/mcp");
        assert_eq!(
            codex_entry(&path, MCP).unwrap(),
            CodexEntry::Differs,
        );
    }

    #[test]
    fn codex_toml_fallback_creates_a_fresh_file() {
        let home = temp_home();
        let path = home.join(".codex").join("config.toml");
        connect_codex_toml(&path, MCP).unwrap();
        assert_eq!(
            fs::read_to_string(&path).unwrap(),
            format!("[mcp_servers.second-brain]\nurl = \"{MCP}\"\n")
        );
    }

    #[test]
    fn codex_toml_finds_a_spaced_header_with_a_trailing_comment() {
        let home = temp_home();
        let original = format!("[ mcp_servers . \"second-brain\" ]   # mine\nurl = \"{MCP}\"  # keep\n");
        let path = codex_file(&home, &original);
        assert_eq!(codex_entry(&path, MCP).unwrap(), CodexEntry::Matches);
        connect_codex_toml(&path, MCP).unwrap();
        assert_eq!(fs::read_to_string(&path).unwrap(), original);

        let path = codex_file(&home, &original.replace(MCP, OLD));
        connect_codex_toml(&path, MCP).unwrap();
        assert_one_entry(&path, MCP);
        let text = fs::read_to_string(&path).unwrap();
        assert!(text.starts_with("[ mcp_servers . \"second-brain\" ]   # mine\n"), "{text}");
        assert!(text.contains("# keep"), "{text}");
    }

    #[test]
    fn codex_toml_finds_an_inline_table_entry() {
        let home = temp_home();
        let path = codex_file(
            &home,
            &format!("[mcp_servers]\nother = {{ url = \"https://o/mcp\" }}\nsecond-brain = {{ url = \"{OLD}\" }}\n"),
        );
        assert_eq!(codex_entry(&path, MCP).unwrap(), CodexEntry::Differs);
        connect_codex_toml(&path, MCP).unwrap();
        let doc = assert_one_entry(&path, MCP);
        assert_eq!(doc["mcp_servers"]["other"]["url"].as_str(), Some("https://o/mcp"));
        assert!(fs::read_to_string(&path).unwrap().contains("second-brain = {"));
    }

    #[test]
    fn codex_toml_finds_a_dotted_key_entry() {
        let home = temp_home();
        let path = codex_file(&home, &format!("[mcp_servers]\nsecond-brain.url = \"{OLD}\"\n"));
        assert_eq!(codex_entry(&path, OLD).unwrap(), CodexEntry::Matches);
        connect_codex_toml(&path, MCP).unwrap();
        assert_one_entry(&path, MCP);
        assert!(fs::read_to_string(&path).unwrap().contains("second-brain.url = "));

        let path = codex_file(&home, &format!("model = \"o3\"\nmcp_servers.second-brain.url = \"{OLD}\"\n"));
        connect_codex_toml(&path, MCP).unwrap();
        assert_one_entry(&path, MCP);
    }

    #[test]
    fn codex_toml_adds_beside_an_inline_servers_table() {
        let home = temp_home();
        let path = codex_file(&home, "mcp_servers = { other = { url = \"https://o/mcp\" } }\n");
        connect_codex_toml(&path, MCP).unwrap();
        let doc = assert_one_entry(&path, MCP);
        assert_eq!(doc["mcp_servers"]["other"]["url"].as_str(), Some("https://o/mcp"));
    }

    #[test]
    fn codex_toml_survives_multi_line_arrays() {
        let home = temp_home();
        // Lines inside the arrays start with `[`, which a line scanner takes
        // for a table header.
        let path = codex_file(
            &home,
            &format!(
                "[mcp_servers.second-brain]\ncommand = \"npx\"\nargs = [\n  \"mcp-remote\",\n  \"{OLD}\",\n]\nenv = {{ A = \"1\" }}\n\n[mcp_servers.other]\nargs = [\n[\"x\"],\n]\nurl = \"https://o/mcp\"\n"
            ),
        );
        assert_eq!(codex_entry(&path, MCP).unwrap(), CodexEntry::Differs);
        connect_codex_toml(&path, MCP).unwrap();
        let doc = assert_one_entry(&path, MCP);
        let entry = doc["mcp_servers"][SERVER_KEY].as_table_like().unwrap();
        // A stdio entry becomes a plain URL entry: none of its keys apply.
        assert_eq!(entry.iter().map(|(k, _)| k.to_string()).collect::<Vec<_>>(), vec!["url"]);
        assert_eq!(doc["mcp_servers"]["other"]["url"].as_str(), Some("https://o/mcp"));
        assert!(fs::read_to_string(&path).unwrap().contains("[\"x\"]"));
    }

    #[test]
    fn codex_toml_drops_credentials_for_the_old_address_but_keeps_settings() {
        let home = temp_home();
        let path = codex_file(
            &home,
            &format!(
                "[mcp_servers.second-brain]\nurl = \"{OLD}\"\nbearer_token_env_var = \"OLD_TOKEN\"\nhttp_headers = {{ Authorization = \"Bearer x\" }}\nstartup_timeout_sec = 30\n"
            ),
        );
        connect_codex_toml(&path, MCP).unwrap();
        let doc = assert_one_entry(&path, MCP);
        let entry = &doc["mcp_servers"][SERVER_KEY];
        assert!(entry.get("bearer_token_env_var").is_none());
        assert!(entry.get("http_headers").is_none());
        assert_eq!(entry["startup_timeout_sec"].as_integer(), Some(30));
    }

    #[test]
    fn codex_toml_that_does_not_parse_is_left_untouched() {
        let home = temp_home();
        let original = "[mcp_servers.other\nurl = \"https://o/mcp\"\n";
        let path = codex_file(&home, original);
        assert!(matches!(codex_entry(&path, MCP), Err(McpConfigError::CodexConfigNotToml)));
        let err = connect_codex_toml(&path, MCP).unwrap_err();
        assert!(matches!(err, McpConfigError::CodexConfigNotToml));
        assert_eq!(fs::read_to_string(&path).unwrap(), original);
    }

    #[test]
    fn codex_connect_fixes_a_stale_entry_after_the_codex_command_runs() {
        let home = temp_home();
        // `codex mcp add` failed and left the old entry.
        let path = codex_file(&home, &format!("[mcp_servers.second-brain]\nurl = \"{OLD}\"\n"));
        let mut ran = false;
        connect_codex(&path, MCP, || ran = true).unwrap();
        assert!(ran);
        assert_one_entry(&path, MCP);

        // `codex mcp add` "succeeded" but wrote somewhere else.
        let path = codex_file(&home, "model = \"o3\"\n");
        connect_codex(&path, MCP, || {}).unwrap();
        assert_one_entry(&path, MCP);

        // It did write the right entry: nothing more is changed.
        let path = codex_file(&home, "model = \"o3\"\n");
        let written = format!("model = \"o3\"\n[mcp_servers.second-brain]\nurl = \"{MCP}\"\n");
        connect_codex(&path, MCP, || fs::write(&path, &written).unwrap()).unwrap();
        assert_eq!(fs::read_to_string(&path).unwrap(), written);
    }

    #[test]
    fn detect_codex_and_opencode_by_footprint() {
        let home = temp_home();
        assert!(!detect_for(Tool::Codex, &home, ConfigPlatform::Unix, &ConfigEnv::default()));
        assert!(!detect_for(Tool::OpenCode, &home, ConfigPlatform::Unix, &ConfigEnv::default()));
        fs::create_dir_all(home.join(".codex")).unwrap();
        fs::create_dir_all(home.join(".config").join("opencode")).unwrap();
        assert!(detect_for(Tool::Codex, &home, ConfigPlatform::Unix, &ConfigEnv::default()));
        assert!(detect_for(Tool::OpenCode, &home, ConfigPlatform::Unix, &ConfigEnv::default()));
    }

    #[test]
    fn tool_ids_round_trip() {
        assert_eq!(Tool::from_id("codex"), Some(Tool::Codex));
        assert_eq!(Tool::from_id("opencode"), Some(Tool::OpenCode));
    }
}
