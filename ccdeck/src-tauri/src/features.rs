//! Feature plugins: tools that live inside a project, at
//! `<project>/.ccdeck/features/<id>/`.
//!
//! Each feature is a manifest (`plugin.json`) and a folder of static files.
//! The app serves those files over its own `ccdeck` protocol, one registered
//! root per feature, and injects `bridge.js` into every HTML page so the page
//! can call back into the app: any command the window itself can invoke, plus
//! running programs, reading and writing files, and opening paths.
//!
//! Plugins are trusted local code, like the project they belong to. Nothing
//! here restricts what a page asks for; the protocol only decides which
//! folder a request may read from.

use std::{
    collections::HashMap,
    fs,
    io::Read,
    path::{Path, PathBuf},
    process::{Child, Command, Stdio},
    sync::{
        atomic::{AtomicU64, Ordering},
        Arc, Mutex,
    },
    thread,
    time::{Duration, SystemTime, UNIX_EPOCH},
};

use serde::{Deserialize, Serialize};
use tauri::{
    http::{header, Request, Response, StatusCode},
    AppHandle, Emitter, Manager, Runtime, State,
};

/// Where features are looked for, relative to the project folder.
const FEATURES_DIR: &[&str] = &[".ccdeck", "features"];
const MANIFEST: &str = "plugin.json";
const DEFAULT_ENTRY: &str = "index.html";
/// A page the app reads into memory at once.
const MAX_FILE: u64 = 32 * 1024 * 1024;
const BRIDGE: &str = include_str!("bridge.js");
/// All the files of a feature, sent to another device for display there.
const MAX_TRANSFER: u64 = 64 * 1024 * 1024;

// ---------------------------------------------------------------- manifests

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Manifest {
    name: Option<String>,
    description: Option<String>,
    version: Option<String>,
    entry: Option<String>,
    icon: Option<String>,
}

#[derive(Serialize, Clone, Debug)]
#[serde(rename_all = "camelCase")]
pub struct FeatureInfo {
    /// The folder name under `.ccdeck/features`, unique within the project.
    pub id: String,
    pub name: String,
    pub description: String,
    pub version: String,
    pub entry: String,
    /// Path of the icon file, relative to the feature folder.
    pub icon: Option<String>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ScanResult {
    pub features: Vec<FeatureInfo>,
    /// Folders that look like features but could not be read, one line each.
    pub errors: Vec<String>,
}

/// A relative path with no way out of its folder.
fn safe_rel(raw: &str) -> Option<PathBuf> {
    let raw = raw.trim().replace('\\', "/");
    if raw.is_empty() || raw.starts_with('/') {
        return None;
    }
    let mut out = PathBuf::new();
    for part in raw.split('/') {
        if part.is_empty() || part == "." || part == ".." {
            return None;
        }
        // A drive or stream name is not a path segment.
        if part.contains(':') {
            return None;
        }
        out.push(part);
    }
    Some(out)
}

fn features_dir(project: &str) -> PathBuf {
    FEATURES_DIR
        .iter()
        .fold(PathBuf::from(project), |path, part| path.join(part))
}

fn feature_dirs(project: &str) -> Vec<PathBuf> {
    let Ok(entries) = fs::read_dir(features_dir(project)) else {
        return Vec::new();
    };
    let mut dirs: Vec<PathBuf> = entries
        .flatten()
        .map(|entry| entry.path())
        .filter(|path| path.is_dir())
        .collect();
    dirs.sort();
    dirs
}

fn read_feature(dir: &Path) -> Result<FeatureInfo, String> {
    let id = dir
        .file_name()
        .and_then(|name| name.to_str())
        .ok_or("功能目录名不是有效文本")?
        .to_string();
    let text = fs::read_to_string(dir.join(MANIFEST))
        .map_err(|e| format!("读取 {MANIFEST} 失败：{e}"))?;
    let manifest: Manifest =
        serde_json::from_str(&text).map_err(|e| format!("{MANIFEST} 不是有效的 JSON：{e}"))?;
    let name = manifest
        .name
        .map(|name| name.trim().to_string())
        .filter(|name| !name.is_empty())
        .ok_or(format!("{MANIFEST} 缺少 name"))?;
    let entry = manifest.entry.unwrap_or_else(|| DEFAULT_ENTRY.to_string());
    let entry_path = safe_rel(&entry).ok_or(format!("entry 不是有效的相对路径：{entry}"))?;
    if !dir.join(&entry_path).is_file() {
        return Err(format!("entry 指向的文件不存在：{entry}"));
    }
    let icon = match manifest.icon {
        Some(icon) => {
            let icon_path = safe_rel(&icon).ok_or(format!("icon 不是有效的相对路径：{icon}"))?;
            if !dir.join(&icon_path).is_file() {
                return Err(format!("icon 指向的文件不存在：{icon}"));
            }
            Some(icon.replace('\\', "/"))
        }
        None => None,
    };
    Ok(FeatureInfo {
        id,
        name,
        description: manifest.description.unwrap_or_default(),
        version: manifest.version.unwrap_or_default(),
        entry: entry.replace('\\', "/"),
        icon,
    })
}

/// Lists the features of a project, newest manifest read each time.
#[tauri::command]
pub fn feature_scan(project: String) -> Result<ScanResult, String> {
    if !Path::new(&project).is_dir() {
        return Err(format!("项目目录不存在：{project}"));
    }
    let mut result = ScanResult {
        features: Vec::new(),
        errors: Vec::new(),
    };
    for dir in feature_dirs(&project) {
        match read_feature(&dir) {
            Ok(info) => result.features.push(info),
            Err(error) => {
                let name = dir
                    .file_name()
                    .and_then(|name| name.to_str())
                    .unwrap_or("?");
                result.errors.push(format!("{name}：{error}"));
            }
        }
    }
    Ok(result)
}

// ---------------------------------------------------------------- serving

#[derive(Default)]
pub struct Roots(Mutex<RootsInner>);

#[derive(Default)]
struct RootsInner {
    by_token: HashMap<String, PathBuf>,
    by_dir: HashMap<PathBuf, String>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct OpenInfo {
    /// URL prefix of the feature folder, ending with a slash.
    pub base: String,
    pub url: String,
    pub token: String,
}

fn new_token() -> String {
    static COUNTER: AtomicU64 = AtomicU64::new(0);
    let nanos = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_nanos())
        .unwrap_or(0);
    format!(
        "{nanos:x}{:x}{:x}",
        std::process::id(),
        COUNTER.fetch_add(1, Ordering::Relaxed)
    )
}

/// The URL a feature folder is served from. Windows and Android reach a
/// custom protocol as `http://<name>.localhost`; the others as `<name>://localhost`.
fn base_url(token: &str) -> String {
    if cfg!(any(target_os = "windows", target_os = "android")) {
        format!("http://ccdeck.localhost/{token}/")
    } else {
        format!("ccdeck://localhost/{token}/")
    }
}

fn encode_path(path: &str) -> String {
    let mut out = String::with_capacity(path.len());
    for byte in path.bytes() {
        match byte {
            b'A'..=b'Z' | b'a'..=b'z' | b'0'..=b'9' | b'-' | b'_' | b'.' | b'~' | b'/' => {
                out.push(byte as char)
            }
            _ => out.push_str(&format!("%{byte:02X}")),
        }
    }
    out
}

/// Registers a feature folder for serving and returns where it is served from.
#[tauri::command]
pub fn feature_open(
    roots: State<'_, Roots>,
    project: String,
    id: String,
) -> Result<OpenInfo, String> {
    if safe_rel(&id).as_deref() != Some(Path::new(&id)) {
        return Err("无效的功能 id".to_string());
    }
    let dir = features_dir(&project).join(&id);
    let dir = fs::canonicalize(&dir).map_err(|e| format!("找不到功能 {id}：{e}"))?;
    let info = read_feature(&dir)?;
    let mut map = roots.0.lock().unwrap();
    let token = match map.by_dir.get(&dir) {
        Some(token) => token.clone(),
        None => {
            let token = new_token();
            map.by_dir.insert(dir.clone(), token.clone());
            map.by_token.insert(token.clone(), dir.clone());
            token
        }
    };
    let base = base_url(&token);
    Ok(OpenInfo {
        url: format!("{base}{}", encode_path(&info.entry)),
        base,
        token,
    })
}

/// A feature folder as files, for serving it on another device: the folder
/// lives on the machine that runs it, the page runs where it is shown.
#[tauri::command]
pub fn feature_export(project: String, id: String) -> Result<Vec<(String, String)>, String> {
    if safe_rel(&id).as_deref() != Some(Path::new(&id)) {
        return Err("无效的功能 id".to_string());
    }
    let dir = fs::canonicalize(features_dir(&project).join(&id))
        .map_err(|e| format!("找不到功能 {id}：{e}"))?;
    read_feature(&dir)?;
    let mut out = Vec::new();
    let mut total = 0u64;
    let mut stack = vec![(dir.clone(), String::new())];
    while let Some((folder, rel)) = stack.pop() {
        let Ok(entries) = fs::read_dir(&folder) else {
            continue;
        };
        for entry in entries.flatten() {
            let name = entry.file_name().to_string_lossy().to_string();
            let path = entry.path();
            let child = if rel.is_empty() {
                name.clone()
            } else {
                format!("{rel}/{name}")
            };
            let Ok(metadata) = fs::symlink_metadata(&path) else {
                continue;
            };
            if metadata.file_type().is_symlink() {
                continue;
            }
            if metadata.is_dir() {
                if name == "node_modules" || name == ".git" {
                    continue;
                }
                stack.push((path, child));
            } else if metadata.is_file() {
                if metadata.len() > MAX_FILE {
                    continue;
                }
                total += metadata.len();
                if total > MAX_TRANSFER {
                    return Err("功能目录过大，无法在其他设备上打开".to_string());
                }
                let bytes = fs::read(&path).map_err(|e| format!("无法读取 {child}：{e}"))?;
                let encoded = {
                    use base64::Engine;
                    base64::engine::general_purpose::STANDARD.encode(&bytes)
                };
                out.push((child, encoded));
            }
        }
    }
    Ok(out)
}

/// Writes a feature folder received from another device into this one's cache,
/// where it can be served. Returns the folder to mount.
#[tauri::command]
pub fn feature_cache_write(
    app: AppHandle,
    key: String,
    files: Vec<(String, String)>,
) -> Result<String, String> {
    use base64::Engine;
    // A name made by the caller, not a path: only its characters travel.
    if key.is_empty()
        || key.len() > 256
        || !key
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || matches!(c, '-' | '_' | '.'))
    {
        return Err("无效的缓存名".to_string());
    }
    let dir = app
        .path()
        .app_data_dir()
        .map_err(|e| format!("找不到应用数据目录：{e}"))?
        .join("remote-features")
        .join(&key);
    if dir.exists() {
        fs::remove_dir_all(&dir).map_err(|e| format!("无法更新缓存：{e}"))?;
    }
    fs::create_dir_all(&dir).map_err(|e| format!("无法创建缓存：{e}"))?;
    for (rel, data) in files {
        let Some(rel) = safe_rel(&rel) else {
            continue;
        };
        let path = dir.join(rel);
        if let Some(parent) = path.parent() {
            fs::create_dir_all(parent).map_err(|e| format!("无法创建缓存：{e}"))?;
        }
        let bytes = base64::engine::general_purpose::STANDARD
            .decode(data)
            .map_err(|e| format!("缓存数据损坏：{e}"))?;
        fs::write(&path, bytes).map_err(|e| format!("无法写入缓存：{e}"))?;
    }
    let dir = fs::canonicalize(&dir).map_err(|e| format!("无法创建缓存：{e}"))?;
    Ok(dir.to_string_lossy().to_string())
}

/// Serves a feature folder that lives on this machine but belongs to no
/// project here: one received from another device.
#[tauri::command]
pub fn feature_mount(roots: State<'_, Roots>, dir: String) -> Result<OpenInfo, String> {
    let dir = fs::canonicalize(&dir).map_err(|e| format!("找不到功能：{e}"))?;
    let info = read_feature(&dir)?;
    let mut map = roots.0.lock().unwrap();
    let token = match map.by_dir.get(&dir) {
        Some(token) => token.clone(),
        None => {
            let token = new_token();
            map.by_dir.insert(dir.clone(), token.clone());
            map.by_token.insert(token.clone(), dir.clone());
            token
        }
    };
    let base = base_url(&token);
    Ok(OpenInfo {
        url: format!("{base}{}", encode_path(&info.entry)),
        base,
        token,
    })
}

fn percent_decode(input: &str) -> String {
    fn hex(byte: u8) -> Option<u8> {
        match byte {
            b'0'..=b'9' => Some(byte - b'0'),
            b'a'..=b'f' => Some(byte - b'a' + 10),
            b'A'..=b'F' => Some(byte - b'A' + 10),
            _ => None,
        }
    }
    let bytes = input.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] == b'%' && i + 2 < bytes.len() {
            if let (Some(high), Some(low)) = (hex(bytes[i + 1]), hex(bytes[i + 2])) {
                out.push(high * 16 + low);
                i += 3;
                continue;
            }
        }
        out.push(bytes[i]);
        i += 1;
    }
    String::from_utf8_lossy(&out).into_owned()
}

fn content_type(path: &Path) -> &'static str {
    match path
        .extension()
        .and_then(|ext| ext.to_str())
        .unwrap_or_default()
        .to_ascii_lowercase()
        .as_str()
    {
        "html" | "htm" => "text/html; charset=utf-8",
        "js" | "mjs" => "text/javascript; charset=utf-8",
        "css" => "text/css; charset=utf-8",
        "json" => "application/json; charset=utf-8",
        "svg" => "image/svg+xml",
        "png" => "image/png",
        "jpg" | "jpeg" => "image/jpeg",
        "gif" => "image/gif",
        "webp" => "image/webp",
        "ico" => "image/x-icon",
        "woff" => "font/woff",
        "woff2" => "font/woff2",
        "ttf" => "font/ttf",
        "otf" => "font/otf",
        "wasm" => "application/wasm",
        "txt" | "md" | "log" => "text/plain; charset=utf-8",
        "csv" => "text/csv; charset=utf-8",
        "xml" => "application/xml",
        "map" => "application/json",
        "mp3" => "audio/mpeg",
        "wav" => "audio/wav",
        "mp4" => "video/mp4",
        "pdf" => "application/pdf",
        _ => "application/octet-stream",
    }
}

/// Puts the bridge and the page's token at the top of the document.
fn inject_bridge(html: &str, token: &str) -> String {
    let token = serde_json::to_string(token).unwrap_or_else(|_| "\"\"".to_string());
    let snippet = format!("<script>window.__CCDECK_TOKEN__={token};</script><script>{BRIDGE}</script>");
    // A page that already carries the bridge (served twice by a nested tool)
    // keeps its own.
    if html.contains("__CCDECK_TOKEN__") {
        return html.to_string();
    }
    let lower = html.to_ascii_lowercase();
    // After the charset declaration when there is one, so it stays first;
    // otherwise right after `<head>`, before any script of the page.
    if let Some(start) = lower.find("<meta") {
        let head_end = lower.find("</head").unwrap_or(lower.len());
        if start < head_end {
            if let Some(offset) = lower[start..].find('>') {
                let tag = &lower[start..start + offset];
                if tag.contains("charset") {
                    let at = start + offset + 1;
                    return format!("{}{}{}", &html[..at], snippet, &html[at..]);
                }
            }
        }
    }
    // `<head>` or `<head ...>`, not `<header>`.
    let head = lower.match_indices("<head").find(|(at, _)| {
        matches!(lower.as_bytes().get(at + 5), Some(b'>' | b' ' | b'\t' | b'\r' | b'\n'))
    });
    if let Some((start, _)) = head {
        if let Some(offset) = lower[start..].find('>') {
            let at = start + offset + 1;
            return format!("{}{}{}", &html[..at], snippet, &html[at..]);
        }
    }
    format!("{snippet}{html}")
}

fn respond(status: StatusCode, content_type: &str, body: Vec<u8>) -> Response<Vec<u8>> {
    Response::builder()
        .status(status)
        .header(header::CONTENT_TYPE, content_type)
        .header(header::CACHE_CONTROL, "no-store")
        .body(body)
        .unwrap_or_else(|_| Response::new(Vec::new()))
}

fn not_found(message: &str) -> Response<Vec<u8>> {
    respond(
        StatusCode::NOT_FOUND,
        "text/plain; charset=utf-8",
        message.as_bytes().to_vec(),
    )
}

/// Serves a registered feature folder. The first path segment selects the
/// folder by token; the rest is resolved inside it.
pub fn serve<R: Runtime>(
    app: &AppHandle<R>,
    request: Request<Vec<u8>>,
) -> Response<Vec<u8>> {
    let Ok(roots) = app.try_state::<Roots>().ok_or(()) else {
        return not_found("feature roots are not set up");
    };
    let raw = percent_decode(request.uri().path());
    let raw = raw.trim_start_matches('/');
    let (token, rest) = match raw.split_once('/') {
        Some((token, rest)) => (token, rest),
        None => return respond(StatusCode::BAD_REQUEST, "text/plain; charset=utf-8", Vec::new()),
    };
    let Some(dir) = roots.0.lock().unwrap().by_token.get(token).cloned() else {
        return not_found("unknown feature");
    };
    let Some(rel) = safe_rel(rest) else {
        return respond(
            StatusCode::BAD_REQUEST,
            "text/plain; charset=utf-8",
            b"invalid path".to_vec(),
        );
    };
    let path = dir.join(&rel);
    let Ok(path) = fs::canonicalize(&path) else {
        return not_found("file not found");
    };
    if !path.starts_with(&dir) || !path.is_file() {
        return not_found("file not found");
    }
    let Ok(metadata) = fs::metadata(&path) else {
        return not_found("file not found");
    };
    if metadata.len() > MAX_FILE {
        return respond(
            StatusCode::PAYLOAD_TOO_LARGE,
            "text/plain; charset=utf-8",
            b"file too large".to_vec(),
        );
    }
    let Ok(bytes) = fs::read(&path) else {
        return not_found("file not found");
    };
    let mime = content_type(&path);
    if mime.starts_with("text/html") {
        let html = String::from_utf8_lossy(&bytes);
        let html = inject_bridge(&html, token);
        respond(StatusCode::OK, mime, html.into_bytes())
    } else {
        respond(StatusCode::OK, mime, bytes)
    }
}

// ---------------------------------------------------------------- files

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DirEntry {
    pub name: String,
    pub path: String,
    pub dir: bool,
    pub size: u64,
}

fn checked_path(path: &str) -> Result<PathBuf, String> {
    if path.trim().is_empty() {
        return Err("路径为空".to_string());
    }
    Ok(PathBuf::from(path))
}

#[tauri::command]
pub fn feature_read_text(path: String) -> Result<String, String> {
    let path = checked_path(&path)?;
    let metadata = fs::metadata(&path).map_err(|e| format!("无法读取 {path:?}：{e}"))?;
    if metadata.len() > MAX_FILE {
        return Err(format!("文件超过 {} MB", MAX_FILE / 1024 / 1024));
    }
    let bytes = fs::read(&path).map_err(|e| format!("无法读取 {path:?}：{e}"))?;
    Ok(String::from_utf8_lossy(&bytes).into_owned())
}

#[tauri::command]
pub fn feature_write_text(path: String, content: String) -> Result<(), String> {
    let path = checked_path(&path)?;
    if let Some(parent) = path.parent() {
        fs::create_dir_all(parent).map_err(|e| format!("无法创建 {parent:?}：{e}"))?;
    }
    fs::write(&path, content).map_err(|e| format!("无法写入 {path:?}：{e}"))
}

#[tauri::command]
pub fn feature_list_dir(path: String) -> Result<Vec<DirEntry>, String> {
    let path = checked_path(&path)?;
    let entries = fs::read_dir(&path).map_err(|e| format!("无法读取目录 {path:?}：{e}"))?;
    let mut out: Vec<DirEntry> = entries
        .flatten()
        .map(|entry| {
            let path = entry.path();
            let metadata = entry.metadata().ok();
            DirEntry {
                name: entry.file_name().to_string_lossy().into_owned(),
                path: path.to_string_lossy().into_owned(),
                dir: metadata.as_ref().map(|m| m.is_dir()).unwrap_or(false),
                size: metadata.map(|m| m.len()).unwrap_or(0),
            }
        })
        .collect();
    out.sort_by(|a, b| b.dir.cmp(&a.dir).then(a.name.cmp(&b.name)));
    Ok(out)
}

#[tauri::command]
pub fn feature_open_path(path: String) -> Result<(), String> {
    tauri_plugin_opener::open_path(path, None::<&str>).map_err(|e| e.to_string())
}

// ---------------------------------------------------------------- programs

#[derive(Default)]
pub struct Execs(Mutex<HashMap<String, Arc<Mutex<Child>>>>);

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ExecRequest {
    pub exec_id: String,
    pub program: String,
    #[serde(default)]
    pub args: Vec<String>,
    pub cwd: String,
    #[serde(default)]
    pub env: HashMap<String, String>,
}

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct ExecData {
    exec_id: String,
    stream: &'static str,
    data: String,
}

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct ExecExit {
    exec_id: String,
    code: Option<i32>,
}

/// Starts a program and streams its output to the window as `feature:exec`
/// and `feature:exec-exit` events. The caller invents `exec_id` so it can
/// subscribe before the first line arrives.
#[tauri::command]
pub fn feature_exec(
    app: AppHandle,
    execs: State<'_, Execs>,
    opts: ExecRequest,
) -> Result<(), String> {
    let mut command = Command::new(&opts.program);
    command
        .args(&opts.args)
        .current_dir(&opts.cwd)
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .envs(&opts.env);
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        // No console window behind the app.
        const CREATE_NO_WINDOW: u32 = 0x0800_0000;
        command.creation_flags(CREATE_NO_WINDOW);
    }
    let mut child = command
        .spawn()
        .map_err(|e| format!("无法运行 {}：{e}", opts.program))?;
    let stdout = child.stdout.take();
    let stderr = child.stderr.take();
    let child = Arc::new(Mutex::new(child));
    execs
        .0
        .lock()
        .unwrap()
        .insert(opts.exec_id.clone(), child.clone());

    if let Some(stdout) = stdout {
        stream_lines(app.clone(), opts.exec_id.clone(), "stdout", stdout);
    }
    if let Some(stderr) = stderr {
        stream_lines(app.clone(), opts.exec_id.clone(), "stderr", stderr);
    }

    let exec_id = opts.exec_id.clone();
    thread::spawn(move || {
        let code = loop {
            let status = {
                let mut guard = child.lock().unwrap();
                match guard.try_wait() {
                    Ok(status) => status,
                    Err(_) => Some(Default::default()),
                }
            };
            if let Some(status) = status {
                break status.code();
            }
            thread::sleep(Duration::from_millis(40));
        };
        let app_state = app.state::<Execs>();
        app_state.0.lock().unwrap().remove(&exec_id);
        let _ = app.emit("feature:exec-exit", ExecExit { exec_id, code });
    });

    Ok(())
}

fn stream_lines<R: Runtime, T: Read + Send + 'static>(
    app: AppHandle<R>,
    exec_id: String,
    stream: &'static str,
    mut reader: T,
) {
    thread::spawn(move || {
        let mut buffer = [0u8; 8192];
        loop {
            match reader.read(&mut buffer) {
                Ok(0) | Err(_) => break,
                Ok(n) => {
                    // Localized Windows programs may print in the code page;
                    // lossy UTF-8 keeps the stream moving. Plugins that need
                    // exact text switch the code page (`chcp 65001`).
                    let data = String::from_utf8_lossy(&buffer[..n]).into_owned();
                    let _ = app.emit(
                        "feature:exec",
                        ExecData {
                            exec_id: exec_id.clone(),
                            stream,
                            data,
                        },
                    );
                }
            }
        }
    });
}

/// Stops a program started by `feature_exec`, with everything it started:
/// a build script's compilers die with the script.
#[tauri::command]
pub fn feature_exec_kill(execs: State<'_, Execs>, exec_id: String) {
    let Some(child) = execs.0.lock().unwrap().get(&exec_id).cloned() else {
        return;
    };
    let mut child = child.lock().unwrap();
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        const CREATE_NO_WINDOW: u32 = 0x0800_0000;
        let tree = Command::new("taskkill")
            .args(["/T", "/F", "/PID", &child.id().to_string()])
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .creation_flags(CREATE_NO_WINDOW)
            .status();
        if matches!(tree, Ok(status) if status.success()) {
            return;
        }
    }
    let _ = child.kill();
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn safe_rel_rejects_escapes() {
        assert!(safe_rel("index.html").is_some());
        assert!(safe_rel("assets/app.js").is_some());
        assert!(safe_rel("../secret").is_none());
        assert!(safe_rel("a/../../b").is_none());
        assert!(safe_rel("/etc/passwd").is_none());
        assert!(safe_rel("C:/Windows").is_none());
        assert!(safe_rel("").is_none());
        assert!(safe_rel("a//b").is_none());
    }

    #[test]
    fn percent_decode_reads_utf8_paths() {
        assert_eq!(percent_decode("a%20b/index.html"), "a b/index.html");
        assert_eq!(percent_decode("%E4%BB%BF%E7%9C%9F"), "仿真");
        assert_eq!(percent_decode("plain"), "plain");
    }

    #[test]
    fn scan_reads_manifests_and_reports_broken_ones() {
        let root = std::env::temp_dir().join(format!("ccdeck-features-{}", new_token()));
        let features = root.join(".ccdeck").join("features");
        let good = features.join("build");
        fs::create_dir_all(&good).unwrap();
        fs::write(good.join("index.html"), "<html></html>").unwrap();
        fs::write(
            good.join(MANIFEST),
            r#"{"name":"构建","entry":"index.html"}"#,
        )
        .unwrap();
        let broken = features.join("broken");
        fs::create_dir_all(&broken).unwrap();
        fs::write(broken.join(MANIFEST), "{not json").unwrap();

        let result = feature_scan(root.to_string_lossy().into_owned()).unwrap();
        assert_eq!(result.features.len(), 1);
        assert_eq!(result.features[0].id, "build");
        assert_eq!(result.features[0].name, "构建");
        assert_eq!(result.errors.len(), 1);
        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn bridge_is_injected_once() {
        let html = "<!doctype html><html><head><meta charset=utf-8></head><body></body></html>";
        let once = inject_bridge(html, "abc");
        assert!(once.contains("__CCDECK_TOKEN__=\"abc\""));
        assert!(once.find("<meta").unwrap() < once.find("__CCDECK_TOKEN__").unwrap());
        let twice = inject_bridge(&once, "abc");
        assert_eq!(twice, once);

        let plain = inject_bridge("<html><head><title>x</title></head><body><header>", "t");
        assert!(plain.find("<head>").unwrap() < plain.find("__CCDECK_TOKEN__").unwrap());
        assert!(plain.find("__CCDECK_TOKEN__").unwrap() < plain.find("<title>").unwrap());

        let bare = inject_bridge("<header>hi</header>", "t");
        assert!(bare.starts_with("<script>"));
    }
}
