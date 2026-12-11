//! What a project brings with it besides its code: the skills it can use and
//! the MCP servers it connects to.
//!
//! Only the project's own files are read and written: `<project>/.claude/skills`
//! and `<project>/.mcp.json`, plus the switches Claude Code keeps for them in
//! `<project>/.claude/settings.local.json`. The user's global configuration is
//! never touched.

use std::{
    fs,
    path::{Path, PathBuf},
    time::UNIX_EPOCH,
};

use serde::Serialize;
use serde_json::{json, Map, Value};

const SKILLS_DIR: &[&str] = &[".claude", "skills"];
const SKILL_FILE: &str = "SKILL.md";
const MCP_FILE: &str = ".mcp.json";
const LOCAL_SETTINGS: &[&str] = &[".claude", "settings.local.json"];
/// A skill or manifest larger than this is not something a person wrote to be
/// read here.
const MAX_TEXT: u64 = 1024 * 1024;

fn project_path(project: &str) -> Result<PathBuf, String> {
    let path = PathBuf::from(project);
    if !path.is_dir() {
        return Err(format!("项目目录不存在：{project}"));
    }
    Ok(path)
}

fn joined(base: &Path, parts: &[&str]) -> PathBuf {
    parts.iter().fold(base.to_path_buf(), |path, part| path.join(part))
}

fn modified_ms(path: &Path) -> u64 {
    fs::metadata(path)
        .and_then(|m| m.modified())
        .ok()
        .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
        .map_or(0, |d| d.as_millis() as u64)
}

/// A skill's `name` and `description` from its frontmatter.
fn frontmatter(text: &str) -> (String, String) {
    let mut name = String::new();
    let mut description = String::new();
    let mut lines = text.lines();
    if lines.next().map(str::trim) != Some("---") {
        return (name, description);
    }
    for line in lines {
        if line.trim() == "---" {
            break;
        }
        let Some((key, value)) = line.trim().split_once(':') else {
            continue;
        };
        let value = value.trim().trim_matches(['"', '\'']).to_string();
        match key.trim() {
            "name" if name.is_empty() => name = value,
            "description" if description.is_empty() => description = value,
            _ => {}
        }
    }
    (name, description)
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SkillInfo {
    /// The folder name under `.claude/skills`, unique within the project.
    pub id: String,
    pub name: String,
    pub description: String,
    /// Relative to the project, `/`-separated.
    pub file: String,
    pub modified_ms: u64,
}

/// The skills of a project: one folder each, holding a `SKILL.md`.
#[tauri::command(async)]
pub fn skills_list(project: String) -> Result<Vec<SkillInfo>, String> {
    let root = project_path(&project)?;
    let dir = joined(&root, SKILLS_DIR);
    let Ok(entries) = fs::read_dir(&dir) else {
        return Ok(Vec::new());
    };
    let mut skills: Vec<SkillInfo> = entries
        .flatten()
        .filter_map(|entry| {
            let path = entry.path();
            if !path.is_dir() {
                return None;
            }
            let id = entry.file_name().to_str()?.to_string();
            let file = path.join(SKILL_FILE);
            if !file.is_file() {
                return None;
            }
            let text = fs::read_to_string(&file).ok()?;
            let (name, description) = frontmatter(&text);
            Some(SkillInfo {
                id: id.clone(),
                name: if name.is_empty() { id.clone() } else { name },
                description,
                file: format!(".claude/skills/{}/{}", id.replace('\\', "/"), SKILL_FILE),
                modified_ms: modified_ms(&file),
            })
        })
        .collect();
    skills.sort_by(|a, b| a.name.to_lowercase().cmp(&b.name.to_lowercase()));
    Ok(skills)
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SkillDetail {
    pub file: String,
    pub content: String,
}

/// The text of one skill's `SKILL.md`.
#[tauri::command(async)]
pub fn skill_read(project: String, id: String) -> Result<SkillDetail, String> {
    let root = project_path(&project)?;
    if id.is_empty()
        || id.starts_with('.')
        || id.contains(['/', '\\', ':'])
        || id.contains("..")
    {
        return Err(format!("无效的技能：{id}"));
    }
    let file = joined(&root, SKILLS_DIR).join(&id).join(SKILL_FILE);
    let metadata = fs::metadata(&file).map_err(|_| format!("找不到技能 {id}"))?;
    if metadata.len() > MAX_TEXT {
        return Err("技能文件过大".to_string());
    }
    let content = fs::read_to_string(&file).map_err(|e| format!("无法读取技能：{e}"))?;
    Ok(SkillDetail {
        file: format!(".claude/skills/{id}/{SKILL_FILE}"),
        content,
    })
}

// ---------------------------------------------------------------- MCP

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct McpServer {
    pub name: String,
    /// The entry as it stands in `.mcp.json`.
    pub config: Value,
    /// What kind it is: "stdio", "http", "sse", or "" when the entry does not say.
    pub kind: String,
    pub enabled: bool,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct McpList {
    pub servers: Vec<McpServer>,
    /// The project has a `.mcp.json`.
    pub exists: bool,
    /// `.mcp.json` could not be read as a configuration file.
    pub error: Option<String>,
}

fn read_json(path: &Path) -> Option<Value> {
    serde_json::from_str(&fs::read_to_string(path).ok()?).ok()
}

/// Writes a JSON file without ever leaving half of one behind.
fn write_json(path: &Path, value: &Value) -> Result<(), String> {
    if let Some(parent) = path.parent() {
        fs::create_dir_all(parent).map_err(|e| format!("无法创建目录：{e}"))?;
    }
    let text = serde_json::to_string_pretty(value).map_err(|e| e.to_string())?;
    let temp = path.with_extension("json.tmp");
    fs::write(&temp, format!("{text}\n")).map_err(|e| format!("无法写入：{e}"))?;
    fs::rename(&temp, path).map_err(|e| format!("无法写入：{e}"))
}

fn mcp_servers(config: &Value) -> Map<String, Value> {
    config
        .get("mcpServers")
        .and_then(Value::as_object)
        .cloned()
        .unwrap_or_default()
}

/// Names the project's settings turn off. Unlisted servers count as on: a
/// server someone added to `.mcp.json` is meant to be used.
fn disabled_servers(root: &Path) -> Vec<String> {
    read_json(&joined(root, LOCAL_SETTINGS))
        .and_then(|settings| {
            settings
                .get("disabledMcpjsonServers")
                .and_then(Value::as_array)
                .map(|list| {
                    list.iter()
                        .filter_map(Value::as_str)
                        .map(str::to_string)
                        .collect()
                })
        })
        .unwrap_or_default()
}

#[tauri::command(async)]
pub fn mcp_list(project: String) -> Result<McpList, String> {
    let root = project_path(&project)?;
    let file = root.join(MCP_FILE);
    if !file.is_file() {
        return Ok(McpList {
            servers: Vec::new(),
            exists: false,
            error: None,
        });
    }
    let value = match serde_json::from_str::<Value>(
        &fs::read_to_string(&file).map_err(|e| format!("无法读取 {MCP_FILE}：{e}"))?,
    ) {
        Ok(value) => value,
        Err(e) => {
            return Ok(McpList {
                servers: Vec::new(),
                exists: true,
                error: Some(format!("{MCP_FILE} 不是有效的 JSON：{e}")),
            })
        }
    };
    let disabled = disabled_servers(&root);
    let mut servers: Vec<McpServer> = mcp_servers(&value)
        .into_iter()
        .map(|(name, config)| {
            let kind = config
                .get("type")
                .and_then(Value::as_str)
                .map(str::to_string)
                .unwrap_or_else(|| {
                    if config.get("url").is_some() {
                        "http".to_string()
                    } else {
                        "stdio".to_string()
                    }
                });
            McpServer {
                enabled: !disabled.contains(&name),
                name,
                config,
                kind,
            }
        })
        .collect();
    servers.sort_by(|a, b| a.name.to_lowercase().cmp(&b.name.to_lowercase()));
    Ok(McpList {
        servers,
        exists: true,
        error: None,
    })
}

fn check_server_name(name: &str) -> Result<(), String> {
    let name = name.trim();
    if name.is_empty() || name.len() > 128 || name.contains(['/', '\\', '"', '\n']) {
        return Err("服务器名称无效".to_string());
    }
    Ok(())
}

/// Adds or replaces one server in the project's `.mcp.json`.
#[tauri::command(async)]
pub fn mcp_save(project: String, name: String, config: Value) -> Result<(), String> {
    let root = project_path(&project)?;
    check_server_name(&name)?;
    if !config.is_object() {
        return Err("服务器配置必须是一个对象".to_string());
    }
    let file = root.join(MCP_FILE);
    let mut value = read_json(&file).unwrap_or_else(|| json!({}));
    if !value.is_object() {
        value = json!({});
    }
    let object = value.as_object_mut().ok_or("配置无效")?;
    let servers = object
        .entry("mcpServers")
        .or_insert_with(|| json!({}));
    if !servers.is_object() {
        *servers = json!({});
    }
    servers
        .as_object_mut()
        .ok_or("配置无效")?
        .insert(name.trim().to_string(), config);
    write_json(&file, &value)
}

#[tauri::command(async)]
pub fn mcp_delete(project: String, name: String) -> Result<(), String> {
    let root = project_path(&project)?;
    let file = root.join(MCP_FILE);
    let Some(mut value) = read_json(&file) else {
        return Ok(());
    };
    if let Some(servers) = value.get_mut("mcpServers").and_then(Value::as_object_mut) {
        servers.remove(&name);
    }
    write_json(&file, &value)
}

/// Turns one server on or off for this project, in its local settings.
#[tauri::command(async)]
pub fn mcp_set_enabled(project: String, name: String, enabled: bool) -> Result<(), String> {
    let root = project_path(&project)?;
    let file = joined(&root, LOCAL_SETTINGS);
    let mut value = read_json(&file).unwrap_or_else(|| json!({}));
    if !value.is_object() {
        value = json!({});
    }
    let mut disabled = disabled_servers(&root);
    disabled.retain(|entry| entry != &name);
    if !enabled {
        disabled.push(name);
    }
    let object = value.as_object_mut().ok_or("配置无效")?;
    if disabled.is_empty() {
        object.remove("disabledMcpjsonServers");
    } else {
        object.insert("disabledMcpjsonServers".into(), json!(disabled));
    }
    write_json(&file, &value)
}

/// The programs an MCP server needs, and the environment variables it reads:
/// what a project cannot bring with it to another machine.
pub fn server_requirements(config: &Value) -> (Vec<String>, Vec<String>) {
    let command = config
        .get("command")
        .and_then(Value::as_str)
        .map(str::to_string)
        .into_iter()
        .collect();
    let env = config
        .get("env")
        .and_then(Value::as_object)
        .map(|env| env.keys().cloned().collect())
        .unwrap_or_default();
    (command, env)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn scratch(name: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!("ccdeck-proj-{name}-{}", std::process::id()));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(&dir).unwrap();
        dir
    }

    #[test]
    fn lists_skills_with_their_frontmatter() {
        let dir = scratch("skills");
        let skill = dir.join(".claude/skills/review");
        fs::create_dir_all(&skill).unwrap();
        fs::write(
            skill.join("SKILL.md"),
            "---\nname: review\ndescription: 检查改动\n---\n\n正文\n",
        )
        .unwrap();
        let list = skills_list(dir.to_string_lossy().to_string()).unwrap();
        assert_eq!(list.len(), 1);
        assert_eq!(list[0].name, "review");
        assert_eq!(list[0].description, "检查改动");
        assert_eq!(list[0].file, ".claude/skills/review/SKILL.md");
        let detail = skill_read(dir.to_string_lossy().to_string(), "review".into()).unwrap();
        assert!(detail.content.contains("正文"));
        assert!(skill_read(dir.to_string_lossy().to_string(), "../x".into()).is_err());
        fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn edits_only_the_project_mcp_config() {
        let dir = scratch("mcp");
        let project = dir.to_string_lossy().to_string();
        assert!(!mcp_list(project.clone()).unwrap().exists);
        mcp_save(
            project.clone(),
            "fs".into(),
            json!({"command": "npx", "args": ["-y", "@mcp/fs"]}),
        )
        .unwrap();
        mcp_save(
            project.clone(),
            "web".into(),
            json!({"type": "http", "url": "https://example.com/mcp"}),
        )
        .unwrap();
        let list = mcp_list(project.clone()).unwrap();
        assert_eq!(list.servers.len(), 2);
        assert_eq!(list.servers[0].name, "fs");
        assert_eq!(list.servers[0].kind, "stdio");
        assert!(list.servers.iter().all(|s| s.enabled));

        mcp_set_enabled(project.clone(), "fs".into(), false).unwrap();
        let list = mcp_list(project.clone()).unwrap();
        assert!(!list.servers.iter().find(|s| s.name == "fs").unwrap().enabled);
        mcp_set_enabled(project.clone(), "fs".into(), true).unwrap();
        let list = mcp_list(project.clone()).unwrap();
        assert!(list.servers.iter().find(|s| s.name == "fs").unwrap().enabled);

        mcp_delete(project.clone(), "fs".into()).unwrap();
        let list = mcp_list(project.clone()).unwrap();
        assert_eq!(list.servers.len(), 1);
        let (command, _) = server_requirements(&json!({"command": "npx"}));
        assert_eq!(command, vec!["npx".to_string()]);
        fs::remove_dir_all(dir).unwrap();
    }
}
