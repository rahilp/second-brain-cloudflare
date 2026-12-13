//! Writes MCP connector entries for locally-installed AI tools.
//!
//! Existing config is merged, never replaced. Claude Code and Cursor keep
//! fixed home-relative config paths; Devin follows the platform config
//! directory (`%APPDATA%\devin` on Windows, `$XDG_CONFIG_HOME/devin` or
//! `~/.config/devin` elsewhere).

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
}

// Each variant is constructed only on its own platform's build (and in tests
// on every platform), so dead-code analysis always sees one side unused.
#[allow(dead_code)]
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum ConfigPlatform {
    Windows,
    Unix,
}

impl ConfigPlatform {
    fn current() -> Self {
        #[cfg(windows)]
        {
            ConfigPlatform::Windows
        }
        #[cfg(not(windows))]
        {
            ConfigPlatform::Unix
        }
    }
}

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
            _ => None,
        }
    }

    fn config_path(self, home: &Path) -> PathBuf {
        match self {
            Tool::ClaudeCode => home.join(".claude.json"),
            Tool::Cursor => home.join(".cursor").join("mcp.json"),
            Tool::Devin => devin_config_dir(home).join("mcp_config.json"),
        }
    }

    /// Server entry formats differ slightly: Claude Code wants an explicit
    /// transport type; Cursor and Devin infer Streamable HTTP from `url`.
    fn server_entry(self, mcp_url: &str) -> Value {
        match self {
            Tool::ClaudeCode => json!({ "type": "http", "url": mcp_url }),
            Tool::Cursor | Tool::Devin => json!({ "url": mcp_url }),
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
}

/// Merges into an already-resolved config path. Tests use this directly so
/// they never have to mutate process-wide APPDATA/XDG variables.
fn connect_at_path(tool: Tool, path: &Path, mcp_url: &str) -> Result<(), McpConfigError> {
    let mut root: Value = match fs::read_to_string(path) {
        Ok(text) if !text.trim().is_empty() => serde_json::from_str(&text).map_err(|_| {
            if tool == Tool::Devin {
                McpConfigError::DevinConfigNotPlainJson
            } else {
                McpConfigError::Malformed
            }
        })?,
        _ => Value::Object(Map::new()),
    };
    let obj = root.as_object_mut().ok_or(McpConfigError::Malformed)?;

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

/// Merges the Second Brain server into the tool's MCP config and returns the
/// path written. Creates the file (and parent dir) when missing.
pub fn connect(tool: Tool, home: &Path, mcp_url: &str) -> Result<PathBuf, McpConfigError> {
    let path = tool.config_path(home);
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
}
