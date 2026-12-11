//! The project's file tree, one folder at a time.
//!
//! Every path is taken relative to the project root and resolved on disk
//! before it is read, so `..`, an absolute path or a link that points out of
//! the project is refused rather than followed.

use std::{
    fs,
    path::{Path, PathBuf},
};

use serde::Serialize;

/// Never shown: version-control internals and OS litter.
const HIDDEN: &[&str] = &[".git", ".DS_Store", "Thumbs.db", "desktop.ini"];

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct FileEntry {
    pub name: String,
    /// Relative to the project root, `/`-separated.
    pub path: String,
    pub dir: bool,
}

/// `root` joined with `rel`, resolved, and checked to still be inside `root`.
fn inside(root: &Path, rel: &str) -> Result<(PathBuf, PathBuf), String> {
    let root = fs::canonicalize(root).map_err(|e| format!("找不到项目目录：{e}"))?;
    let rel = rel.trim_start_matches(['/', '\\']);
    let target = if rel.is_empty() {
        root.clone()
    } else {
        fs::canonicalize(root.join(rel)).map_err(|e| format!("找不到 {rel}：{e}"))?
    };
    if !target.starts_with(&root) {
        return Err("不能访问项目目录以外的文件".to_string());
    }
    Ok((root, target))
}

fn relative(root: &Path, path: &Path) -> Option<String> {
    let rel = path.strip_prefix(root).ok()?;
    let parts: Vec<&str> = rel.iter().map(|p| p.to_str()).collect::<Option<_>>()?;
    Some(parts.join("/"))
}

/// The folder `rel` of the project at `root`: folders first, then files, each
/// by name. Entries that resolve outside the project are left out.
#[tauri::command(async)]
pub fn files_list(root: String, rel: String) -> Result<Vec<FileEntry>, String> {
    let (root, dir) = inside(Path::new(&root), &rel)?;
    let base = relative(&root, &dir).unwrap_or_default();
    let mut entries: Vec<FileEntry> = fs::read_dir(&dir)
        .map_err(|e| e.to_string())?
        .flatten()
        .filter_map(|entry| {
            let name = entry.file_name().to_str()?.to_string();
            if HIDDEN.contains(&name.as_str()) {
                return None;
            }
            let file_type = entry.file_type().ok()?;
            let dir = if file_type.is_symlink() {
                // Only a link that stays in the project is listed.
                let target = fs::canonicalize(entry.path()).ok()?;
                if !target.starts_with(&root) {
                    return None;
                }
                target.is_dir()
            } else {
                file_type.is_dir()
            };
            let path = if base.is_empty() {
                name.clone()
            } else {
                format!("{base}/{name}")
            };
            Some(FileEntry { name, path, dir })
        })
        .collect();
    entries.sort_by(|a, b| {
        b.dir
            .cmp(&a.dir)
            .then_with(|| a.name.to_lowercase().cmp(&b.name.to_lowercase()))
    });
    Ok(entries)
}

/// Opens a file of the project with the system's default program, or a
/// folder in the file manager.
#[tauri::command(async)]
pub fn files_open(app: tauri::AppHandle, root: String, rel: String) -> Result<(), String> {
    use tauri_plugin_opener::OpenerExt;
    let (_, path) = inside(Path::new(&root), &rel)?;
    app.opener()
        .open_path(path.to_string_lossy().to_string(), None::<&str>)
        .map_err(|e| format!("无法打开：{e}"))
}

/// Shows a file or folder of the project in the system file manager, with the
/// item selected where the platform allows it.
#[tauri::command(async)]
pub fn files_reveal(app: tauri::AppHandle, root: String, rel: String) -> Result<(), String> {
    use tauri_plugin_opener::OpenerExt;
    let (_, path) = inside(Path::new(&root), &rel)?;
    app.opener()
        .reveal_item_in_dir(&path)
        .map_err(|e| format!("无法打开所在位置：{e}"))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn scratch(name: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!("ccdeck-files-{name}-{}", std::process::id()));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(dir.join("src/inner")).unwrap();
        fs::write(dir.join("src/a.ts"), "").unwrap();
        fs::write(dir.join("README.md"), "").unwrap();
        fs::create_dir_all(dir.join(".git")).unwrap();
        dir
    }

    #[test]
    fn lists_folders_first_and_hides_git() {
        let dir = scratch("list");
        let root = dir.to_string_lossy().to_string();
        let top = files_list(root.clone(), String::new()).unwrap();
        let names: Vec<_> = top.iter().map(|e| e.name.as_str()).collect();
        assert_eq!(names, ["src", "README.md"]);
        let src = files_list(root, "src".into()).unwrap();
        let paths: Vec<_> = src.iter().map(|e| e.path.as_str()).collect();
        assert_eq!(paths, ["src/inner", "src/a.ts"]);
        fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn refuses_to_leave_the_project() {
        let dir = scratch("escape");
        let root = dir.join("src").to_string_lossy().to_string();
        assert!(files_list(root.clone(), "..".into()).is_err());
        assert!(files_list(root.clone(), "inner/../..".into()).is_err());
        let abs = dir.to_string_lossy().to_string();
        assert!(files_list(root, abs).is_err());
        fs::remove_dir_all(dir).unwrap();
    }
}
