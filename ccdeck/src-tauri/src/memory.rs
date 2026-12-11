//! Project memory: the instruction files (`CLAUDE.md`) the CLI loads for a
//! project, and the auto-memory notes it keeps under
//! `<config>/projects/<project>/memory/`.
//!
//! The webview never passes a path. It names a file by id (`project:CLAUDE.md`,
//! `user:CLAUDE.md`, `auto:<file>.md`) and the id is resolved here, so these
//! commands can only touch memory files.

use std::{
    fs,
    path::{Path, PathBuf},
    time::UNIX_EPOCH,
};

use serde::Serialize;

use crate::history;

const INDEX_FILE: &str = "MEMORY.md";
/// Instruction files inside the project folder, relative to it.
const PROJECT_FILES: &[&str] = &["CLAUDE.md", ".claude/CLAUDE.md", "CLAUDE.local.md"];
const USER_FILE: &str = "CLAUDE.md";

/// The CLI's data folder for a project: where the session's transcript lives,
/// or, for a session with no transcript yet, the folder the CLI derives from
/// the working directory (every non-alphanumeric character becomes '-').
fn project_data_dir(session_id: &str, cwd: &str) -> Option<PathBuf> {
    if let Some(dir) = history::find_session_file(session_id)
        .as_deref()
        .and_then(Path::parent)
    {
        return Some(dir.to_path_buf());
    }
    let encoded: String = cwd
        .chars()
        .map(|c| if c.is_ascii_alphanumeric() { c } else { '-' })
        .collect();
    Some(history::config_dir()?.join("projects").join(encoded))
}

fn memory_dir(session_id: &str, cwd: &str) -> Result<PathBuf, String> {
    project_data_dir(session_id, cwd)
        .map(|dir| dir.join("memory"))
        .ok_or_else(|| "找不到 Claude 配置目录".to_string())
}

fn is_memory_file_name(name: &str) -> bool {
    name.len() > 3
        && name.ends_with(".md")
        && !name.starts_with('.')
        && !name.contains("..")
        && name
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || matches!(c, '-' | '_' | '.'))
}

fn resolve(session_id: &str, cwd: &str, id: &str) -> Result<PathBuf, String> {
    match id.split_once(':') {
        Some(("project", rel)) if PROJECT_FILES.contains(&rel) => Ok(Path::new(cwd).join(rel)),
        Some(("user", USER_FILE)) => history::config_dir()
            .map(|dir| dir.join(USER_FILE))
            .ok_or_else(|| "找不到 Claude 配置目录".to_string()),
        Some(("auto", name)) if is_memory_file_name(name) => {
            Ok(memory_dir(session_id, cwd)?.join(name))
        }
        _ => Err(format!("无效的记忆文件：{id}")),
    }
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct MemoryEntry {
    id: String,
    /// "project" | "user" | "auto"
    scope: &'static str,
    file_name: String,
    exists: bool,
    /// From the note's frontmatter; empty for instruction files.
    name: String,
    description: String,
    kind: String,
    modified_ms: u64,
}

#[derive(Default)]
struct Frontmatter {
    name: String,
    description: String,
    kind: String,
}

fn parse_frontmatter(content: &str) -> Frontmatter {
    let mut meta = Frontmatter::default();
    let mut lines = content.lines();
    if lines.next().map(str::trim) != Some("---") {
        return meta;
    }
    for line in lines {
        if line.trim() == "---" {
            break;
        }
        // `type` sits under `metadata:`, so keys are matched regardless of indent.
        let Some((key, value)) = line.trim().split_once(':') else {
            continue;
        };
        let value = value.trim().trim_matches(['"', '\'']).to_string();
        match key.trim() {
            "name" => meta.name = value,
            "description" => meta.description = value,
            "type" => meta.kind = value,
            _ => {}
        }
    }
    meta
}

fn modified_ms(path: &Path) -> u64 {
    fs::metadata(path)
        .and_then(|m| m.modified())
        .ok()
        .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
        .map_or(0, |d| d.as_millis() as u64)
}

fn instruction_entry(scope: &'static str, file_name: &str, path: &Path) -> MemoryEntry {
    MemoryEntry {
        id: format!("{scope}:{file_name}"),
        scope,
        file_name: file_name.to_string(),
        exists: path.is_file(),
        name: String::new(),
        description: String::new(),
        kind: String::new(),
        modified_ms: modified_ms(path),
    }
}

/// Instruction files first (listed whether or not they exist, so they can be
/// created), then the memory index, then the notes, newest first.
#[tauri::command(async)]
pub fn memory_list(session_id: String, cwd: String) -> Result<Vec<MemoryEntry>, String> {
    let mut entries: Vec<MemoryEntry> = PROJECT_FILES
        .iter()
        .map(|rel| instruction_entry("project", rel, &Path::new(&cwd).join(rel)))
        .collect();
    if let Some(config) = history::config_dir() {
        entries.push(instruction_entry(
            "user",
            USER_FILE,
            &config.join(USER_FILE),
        ));
    }

    let dir = memory_dir(&session_id, &cwd)?;
    let mut notes: Vec<MemoryEntry> = fs::read_dir(&dir)
        .into_iter()
        .flatten()
        .flatten()
        .filter_map(|entry| {
            let path = entry.path();
            let file_name = path.file_name()?.to_str()?.to_string();
            if !path.is_file() || !is_memory_file_name(&file_name) {
                return None;
            }
            let meta = parse_frontmatter(&fs::read_to_string(&path).unwrap_or_default());
            Some(MemoryEntry {
                id: format!("auto:{file_name}"),
                scope: "auto",
                file_name,
                exists: true,
                name: meta.name,
                description: meta.description,
                kind: meta.kind,
                modified_ms: modified_ms(&path),
            })
        })
        .collect();
    notes.sort_by(|a, b| {
        (b.file_name == INDEX_FILE)
            .cmp(&(a.file_name == INDEX_FILE))
            .then(b.modified_ms.cmp(&a.modified_ms))
    });
    entries.extend(notes);
    Ok(entries)
}

/// The file's content, or an empty string if it does not exist yet.
#[tauri::command(async)]
pub fn memory_read(session_id: String, cwd: String, id: String) -> Result<String, String> {
    let path = resolve(&session_id, &cwd, &id)?;
    if !path.exists() {
        return Ok(String::new());
    }
    fs::read_to_string(path).map_err(|e| e.to_string())
}

/// The index lists every note as `- [Title](file.md) — hook`.
fn index_links_to(line: &str, file_name: &str) -> bool {
    line.contains(&format!("]({file_name})"))
}

fn add_to_index(dir: &Path, file_name: &str, content: &str) -> Result<(), String> {
    let index_path = dir.join(INDEX_FILE);
    let mut index = fs::read_to_string(&index_path).unwrap_or_default();
    if index.lines().any(|line| index_links_to(line, file_name)) {
        return Ok(());
    }
    let meta = parse_frontmatter(content);
    let title = if meta.name.is_empty() {
        file_name.trim_end_matches(".md")
    } else {
        &meta.name
    };
    if !index.is_empty() && !index.ends_with('\n') {
        index.push('\n');
    }
    index.push_str(&format!("- [{title}]({file_name})"));
    if !meta.description.is_empty() {
        index.push_str(&format!(" — {}", meta.description));
    }
    index.push('\n');
    fs::write(index_path, index).map_err(|e| e.to_string())
}

fn remove_from_index(dir: &Path, file_name: &str) -> Result<(), String> {
    let index_path = dir.join(INDEX_FILE);
    let Ok(index) = fs::read_to_string(&index_path) else {
        return Ok(());
    };
    let kept: String = index
        .lines()
        .filter(|line| !index_links_to(line, file_name))
        .map(|line| format!("{line}\n"))
        .collect();
    if kept == index {
        return Ok(());
    }
    fs::write(index_path, kept).map_err(|e| e.to_string())
}

/// Saves a file, creating it if needed. A newly created note is added to the index.
#[tauri::command(async)]
pub fn memory_write(
    session_id: String,
    cwd: String,
    id: String,
    content: String,
) -> Result<(), String> {
    let path = resolve(&session_id, &cwd, &id)?;
    let is_new = !path.exists();
    let dir = path.parent().ok_or("invalid path")?;
    fs::create_dir_all(dir).map_err(|e| e.to_string())?;
    fs::write(&path, &content).map_err(|e| e.to_string())?;

    if let Some(file_name) = id.strip_prefix("auto:") {
        if is_new && file_name != INDEX_FILE {
            add_to_index(dir, file_name, &content)?;
        }
    }
    Ok(())
}

/// Deletes a file. Deleting a note also removes its line from the index.
#[tauri::command(async)]
pub fn memory_delete(session_id: String, cwd: String, id: String) -> Result<(), String> {
    let path = resolve(&session_id, &cwd, &id)?;
    fs::remove_file(&path).map_err(|e| e.to_string())?;
    if let (Some(file_name), Some(dir)) = (id.strip_prefix("auto:"), path.parent()) {
        if file_name != INDEX_FILE {
            remove_from_index(dir, file_name)?;
        }
    }
    Ok(())
}
