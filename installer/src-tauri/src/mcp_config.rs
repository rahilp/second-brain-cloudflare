//! Writes MCP connector entries for locally-installed AI tools.
//!
//! Existing config is merged, never replaced. Claude Code and Cursor keep
//! fixed home-relative config paths; Devin follows the platform config
//! directory (`%APPDATA%\devin` on Windows, `$XDG_CONFIG_HOME/devin` or
//! `~/.config/devin` elsewhere). OpenCode reads `$XDG_CONFIG_HOME/opencode`
//! (or `~/.config/opencode`). Codex is TOML and normally goes through its own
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

fn devin_config_dir(home: &Path) -> PathBuf {
    let appdata = std::env::var_os("APPDATA");
    let xdg_config_home = std::env::var_os("XDG_CONFIG_HOME");
    devin_config_dir_for(
        home,
        ConfigPlatform::current(),
        appdata.as_deref(),
        xdg_config_home.as_deref(),
    )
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
        match self {
            Tool::ClaudeCode => home.join(".claude.json"),
            Tool::Cursor => home.join(".cursor").join("mcp.json"),
            Tool::Devin => devin_config_dir(home).join("mcp_config.json"),
            Tool::Codex => codex_home(home).join("config.toml"),
            Tool::OpenCode => opencode_config_file(&opencode_config_dir(home)),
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

fn detect_for(
    tool: Tool,
    home: &Path,
    platform: ConfigPlatform,
    appdata: Option<&OsStr>,
    xdg_config_home: Option<&OsStr>,
) -> bool {
    match tool {
        Tool::ClaudeCode => home.join(".claude.json").exists() || home.join(".claude").is_dir(),
        Tool::Cursor => home.join(".cursor").is_dir(),
        Tool::Devin => devin_config_dir_for(home, platform, appdata, xdg_config_home).is_dir(),
        Tool::Codex => home.join(".codex").is_dir(),
        Tool::OpenCode => opencode_config_dir_for(home, xdg_config_home).is_dir(),
    }
}

/// "Installed" = the tool has left its config footprint in the home/config dir.
pub fn detect(tool: Tool, home: &Path) -> bool {
    let appdata = std::env::var_os("APPDATA");
    let xdg_config_home = std::env::var_os("XDG_CONFIG_HOME");
    detect_for(
        tool,
        home,
        ConfigPlatform::current(),
        appdata.as_deref(),
        xdg_config_home.as_deref(),
    )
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
    #[error("Codex already has a different second-brain entry; it must be edited manually")]
    CodexEntryConflict,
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
        _ => Value::Object(Map::new()),
    };
    let obj = root.as_object_mut().ok_or(McpConfigError::Malformed)?;

    if tool == Tool::OpenCode {
        merge_opencode(obj, tool.server_entry(mcp_url))?;
        if let Some(parent) = path.parent() {
            fs::create_dir_all(parent)?;
        }
        fs::write(path, serde_json::to_string_pretty(&root)? + "\n")?;
        return Ok(());
    }

    let servers = obj
        .entry("mcpServers")
        .or_insert_with(|| Value::Object(Map::new()));
    let servers = servers.as_object_mut().ok_or(McpConfigError::Malformed)?;
    servers.insert(SERVER_KEY.to_string(), tool.server_entry(mcp_url));

    if let Some(parent) = path.parent() {
        fs::create_dir_all(parent)?;
    }
    fs::write(path, serde_json::to_string_pretty(&root)? + "\n")?;
    Ok(())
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

/// `$XDG_CONFIG_HOME/opencode`, else `~/.config/opencode`. OpenCode uses the
/// XDG layout on every platform, Windows included.
fn opencode_config_dir_for(home: &Path, xdg_config_home: Option<&OsStr>) -> PathBuf {
    present_path(xdg_config_home)
        .unwrap_or_else(|| home.join(".config"))
        .join("opencode")
}

fn opencode_config_dir(home: &Path) -> PathBuf {
    let xdg = std::env::var_os("XDG_CONFIG_HOME");
    opencode_config_dir_for(home, xdg.as_deref())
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
    present_path(std::env::var_os("CODEX_HOME").as_deref()).unwrap_or_else(|| home.join(".codex"))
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

/// True once Codex's config has a `[mcp_servers.second-brain]` table.
pub fn codex_has_entry(config_toml: &Path) -> bool {
    fs::read_to_string(config_toml)
        .map(|text| codex_table_range(&text).is_some())
        .unwrap_or(false)
}

/// Line range of our table in `config.toml`, header included.
fn codex_table_range(text: &str) -> Option<(usize, usize)> {
    let lines: Vec<&str> = text.lines().collect();
    let headers = [
        format!("[mcp_servers.{SERVER_KEY}]"),
        format!("[mcp_servers.\"{SERVER_KEY}\"]"),
    ];
    let start = lines
        .iter()
        .position(|l| headers.iter().any(|h| l.trim() == h))?;
    let end = lines[start + 1..]
        .iter()
        .position(|l| l.trim_start().starts_with('['))
        .map(|i| start + 1 + i)
        .unwrap_or(lines.len());
    Some((start, end))
}

/// Fallback for when the `codex` command does not resolve: appends the table to
/// `config.toml`. An existing table with the same URL is left as it is; one with
/// a different URL is refused rather than rewritten, because a hand-edited TOML
/// table can carry settings this function cannot see the meaning of.
pub fn connect_codex_toml(path: &Path, mcp_url: &str) -> Result<(), McpConfigError> {
    let text = match fs::read_to_string(path) {
        Ok(text) => text,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => String::new(),
        Err(e) => return Err(e.into()),
    };
    let url_line = format!("url = {}", Value::String(mcp_url.to_string()));
    if let Some((start, end)) = codex_table_range(&text) {
        let same = text
            .lines()
            .skip(start + 1)
            .take(end - start - 1)
            .any(|l| l.trim() == url_line);
        return if same {
            Ok(())
        } else {
            Err(McpConfigError::CodexEntryConflict)
        };
    }
    let mut next = text.clone();
    if !next.is_empty() && !next.ends_with('\n') {
        next.push('\n');
    }
    if !next.is_empty() {
        next.push('\n');
    }
    next.push_str(&format!("[mcp_servers.{SERVER_KEY}]\n{url_line}\n"));
    if let Some(parent) = path.parent() {
        fs::create_dir_all(parent)?;
    }
    fs::write(path, next)?;
    Ok(())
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
            ConfigPlatform::Unix,
            None,
            None
        ));
        assert!(!detect_for(
            Tool::Cursor,
            &home,
            ConfigPlatform::Unix,
            None,
            None
        ));
        assert!(!detect_for(
            Tool::Devin,
            &home,
            ConfigPlatform::Unix,
            None,
            None
        ));
        fs::create_dir_all(home.join(".cursor")).unwrap();
        assert!(detect_for(
            Tool::Cursor,
            &home,
            ConfigPlatform::Unix,
            None,
            None
        ));
        fs::write(home.join(".claude.json"), "{}").unwrap();
        assert!(detect_for(
            Tool::ClaudeCode,
            &home,
            ConfigPlatform::Unix,
            None,
            None
        ));
        fs::create_dir_all(home.join(".config").join("devin")).unwrap();
        assert!(detect_for(
            Tool::Devin,
            &home,
            ConfigPlatform::Unix,
            None,
            None
        ));
    }

    #[test]
    fn opencode_creates_a_fresh_config() {
        let home = temp_home();
        let dir = opencode_config_dir_for(&home, None);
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
            opencode_config_dir_for(&home, Some(OsStr::new("/xdg"))),
            PathBuf::from("/xdg").join("opencode")
        );
        assert_eq!(
            opencode_config_dir_for(&home, Some(OsStr::new(""))),
            home.join(".config").join("opencode")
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

    #[test]
    fn codex_toml_fallback_appends_and_reconciles() {
        let home = temp_home();
        let path = home.join(".codex").join("config.toml");
        fs::create_dir_all(path.parent().unwrap()).unwrap();
        fs::write(&path, "model = \"o3\"\n\n[mcp_servers.other]\nurl = \"https://o/mcp\"").unwrap();
        assert!(!codex_has_entry(&path));
        connect_codex_toml(&path, MCP).unwrap();
        let text = fs::read_to_string(&path).unwrap();
        assert!(text.starts_with("model = \"o3\"\n\n[mcp_servers.other]\nurl = \"https://o/mcp\"\n"));
        assert!(text.ends_with(&format!("\n[mcp_servers.second-brain]\nurl = \"{MCP}\"\n")));
        assert!(codex_has_entry(&path));
        // Same URL again: unchanged.
        connect_codex_toml(&path, MCP).unwrap();
        assert_eq!(fs::read_to_string(&path).unwrap(), text);
        // A different URL in an existing table is refused, file untouched.
        let err = connect_codex_toml(&path, "https://new.workers.dev/mcp").unwrap_err();
        assert!(matches!(err, McpConfigError::CodexEntryConflict));
        assert_eq!(fs::read_to_string(&path).unwrap(), text);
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
    fn detect_codex_and_opencode_by_footprint() {
        let home = temp_home();
        assert!(!detect_for(Tool::Codex, &home, ConfigPlatform::Unix, None, None));
        assert!(!detect_for(Tool::OpenCode, &home, ConfigPlatform::Unix, None, None));
        fs::create_dir_all(home.join(".codex")).unwrap();
        fs::create_dir_all(home.join(".config").join("opencode")).unwrap();
        assert!(detect_for(Tool::Codex, &home, ConfigPlatform::Unix, None, None));
        assert!(detect_for(Tool::OpenCode, &home, ConfigPlatform::Unix, None, None));
    }

    #[test]
    fn tool_ids_round_trip() {
        assert_eq!(Tool::from_id("codex"), Some(Tool::Codex));
        assert_eq!(Tool::from_id("opencode"), Some(Tool::OpenCode));
    }
}
