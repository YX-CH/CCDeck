//! Projects travelling between machines: `.ccdeck` packages.
//!
//! A package holds a project's files, the conversations had in it, its memory,
//! skills, MCP servers and feature plugins. Importing one puts the project
//! somewhere else and moves what the CLI keeps for it — the transcripts under
//! `<config>/projects/<encoded folder>` — to the same place there, rewriting
//! the old folder path to the new one so sessions can be resumed and memory
//! and skills are found again.
//!
//! Packing and unpacking run in the background: each is a job with a progress
//! figure that the window can show while the user goes on working.
//!
//! The archive is a plain ZIP (deflate) written and read here, so the format
//! has no dependency of its own.

use std::{
    fs,
    io::{Read, Seek, SeekFrom, Write},
    path::{Path, PathBuf},
    sync::{
        atomic::{AtomicBool, Ordering},
        Arc, Mutex,
    },
    time::{SystemTime, UNIX_EPOCH},
};

use flate2::{read::DeflateDecoder, write::DeflateEncoder, Compression};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use tauri::{AppHandle, Emitter, Manager, State};

use crate::{history, project as project_files};

/// Format version written into `ccdeck.json`.
const FORMAT: u32 = 1;
const MANIFEST: &str = "ccdeck.json";
const PROJECT_PREFIX: &str = "project/";
const CLAUDE_PREFIX: &str = "claude/";
/// Folders that are rebuilt rather than carried: they are large, machine
/// specific, or reproduce themselves from what is in the package.
const SKIPPED_DIRS: &[&str] = &[
    "node_modules",
    ".git",
    "target",
    "dist",
    ".next",
    "__pycache__",
    ".venv",
    "venv",
    ".gradle",
    ".idea",
];
/// A file bigger than this is left out and reported: packages stay mailable.
const MAX_FILE: u64 = 256 * 1024 * 1024;

// ---------------------------------------------------------------- jobs

#[derive(Serialize, Clone, Debug)]
#[serde(rename_all = "camelCase")]
pub struct Job {
    pub id: String,
    /// "export" | "import"
    pub kind: String,
    /// The project name, for showing the job.
    pub label: String,
    /// What is happening now, one short line.
    pub stage: String,
    /// 0 to 1.
    pub progress: f64,
    /// "running" | "done" | "error"
    pub status: String,
    pub started_ms: u64,
    pub finished_ms: Option<u64>,
    /// Why it failed, or what to tell the user when it is done.
    pub message: Option<String>,
    /// The report of a finished job.
    pub report: Option<Value>,
}

#[derive(Default)]
pub struct Transfers {
    jobs: Mutex<Vec<Job>>,
}

pub fn now_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map_or(0, |d| d.as_millis() as u64)
}

struct Tracker {
    /// None in the tests, which report to no window.
    app: Option<AppHandle>,
    id: String,
    #[allow(dead_code)]
    label: String,
    kind: &'static str,
    total: u64,
    done: u64,
    stage: String,
    last_emit: u64,
    cancelled: Arc<AtomicBool>,
}

impl Tracker {
    /// A tracker that reports nowhere, for the tests.
    #[cfg(test)]
    fn new_for_test() -> Self {
        Tracker {
            app: None,
            id: "test".into(),
            label: "test".into(),
            kind: "export",
            total: 1,
            done: 0,
            stage: String::new(),
            last_emit: 0,
            cancelled: Arc::new(AtomicBool::new(false)),
        }
    }

    fn new(app: AppHandle, kind: &'static str, label: String) -> Self {
        let id = format!("t{}-{}", now_ms(), std::process::id());
        let job = Job {
            id: id.clone(),
            kind: kind.to_string(),
            label: label.clone(),
            stage: if kind == "export" {
                "读取项目".to_string()
            } else {
                "读取包".to_string()
            },
            progress: 0.0,
            status: "running".to_string(),
            started_ms: now_ms(),
            finished_ms: None,
            message: None,
            report: None,
        };
        if let Some(transfers) = app.try_state::<Transfers>() {
            transfers.jobs.lock().unwrap().insert(0, job);
        }
        let tracker = Tracker {
            app: Some(app),
            id,
            label,
            kind,
            total: 0,
            done: 0,
            stage: String::new(),
            last_emit: 0,
            cancelled: Arc::new(AtomicBool::new(false)),
        };
        tracker.publish(true);
        tracker
    }

    fn set_total(&mut self, total: u64) {
        self.total = total.max(1);
    }

    fn stage(&mut self, stage: impl Into<String>) {
        self.stage = stage.into();
        self.publish(true);
    }

    fn add(&mut self, bytes: u64) {
        self.done += bytes;
        self.publish(false);
    }

    fn set_fraction(&mut self, fraction: f64) {
        self.done = (fraction.clamp(0.0, 1.0) * self.total as f64) as u64;
        self.publish(false);
    }

    fn progress(&self) -> f64 {
        (self.done as f64 / self.total.max(1) as f64).clamp(0.0, 1.0)
    }

    fn publish(&self, force: bool) {
        let now = now_ms();
        if !force && now.saturating_sub(self.last_emit) < 150 {
            return;
        }
        self.update(|job| {
            job.stage = self.stage.clone();
            job.progress = self.progress();
        });
        if let Some(app) = &self.app {
            if let Some(transfers) = app.try_state::<Transfers>() {
                let jobs = transfers.jobs.lock().unwrap().clone();
                let _ = app.emit("transfer:changed", jobs);
            }
        }
    }

    fn update(&self, edit: impl FnOnce(&mut Job)) {
        if let Some(transfers) = self.app.as_ref().and_then(|app| app.try_state::<Transfers>()) {
            let mut jobs = transfers.jobs.lock().unwrap();
            if let Some(job) = jobs.iter_mut().find(|job| job.id == self.id) {
                edit(job);
            }
        }
    }

    fn finish(mut self, report: Option<Value>, message: Option<String>) {
        self.done = self.total;
        self.update(|job| {
            job.progress = 1.0;
            job.status = "done".to_string();
            job.stage = if self.kind == "export" {
                "已完成".to_string()
            } else {
                "已导入".to_string()
            };
            job.finished_ms = Some(now_ms());
            job.report = report;
            job.message = message;
        });
        if let Some(app) = &self.app {
            if let Some(transfers) = app.try_state::<Transfers>() {
                let jobs = transfers.jobs.lock().unwrap().clone();
                let _ = app.emit("transfer:changed", jobs);
            }
        }
    }

    fn fail(self, error: String) {
        self.update(|job| {
            job.status = "error".to_string();
            job.stage = "失败".to_string();
            job.finished_ms = Some(now_ms());
            job.message = Some(error);
        });
        if let Some(app) = &self.app {
            if let Some(transfers) = app.try_state::<Transfers>() {
                let jobs = transfers.jobs.lock().unwrap().clone();
                let _ = app.emit("transfer:changed", jobs);
            }
        }
    }
}

// ---------------------------------------------------------------- zip writing

const CRC_TABLE: [u32; 256] = {
    let mut table = [0u32; 256];
    let mut i = 0;
    while i < 256 {
        let mut value = i as u32;
        let mut bit = 0;
        while bit < 8 {
            value = if value & 1 == 1 {
                0xEDB8_8320 ^ (value >> 1)
            } else {
                value >> 1
            };
            bit += 1;
        }
        table[i] = value;
        i += 1;
    }
    table
};

fn crc32(data: &[u8]) -> u32 {
    let mut crc = 0xFFFF_FFFFu32;
    for byte in data {
        crc = CRC_TABLE[((crc ^ u32::from(*byte)) & 0xFF) as usize] ^ (crc >> 8);
    }
    crc ^ 0xFFFF_FFFF
}

/// MS-DOS date and time, as ZIP stores them.
fn dos_stamp(ms: u64) -> (u16, u16) {
    let seconds = (ms / 1000) as i64;
    let days = seconds.div_euclid(86_400);
    let rest = seconds.rem_euclid(86_400);
    let (year, month, day) = civil_from_days(days);
    let hour = rest / 3_600;
    let minute = (rest % 3_600) / 60;
    let second = rest % 60;
    let date = (((year - 1980).clamp(0, 127) as u16) << 9)
        | ((month as u16) << 5)
        | day as u16;
    let time = ((hour as u16) << 11) | ((minute as u16) << 5) | ((second / 2) as u16);
    (time, date)
}

fn civil_from_days(days: i64) -> (i64, i64, i64) {
    let z = days + 719_468;
    let era = if z >= 0 { z } else { z - 146_096 } / 146_097;
    let doe = z - era * 146_097;
    let yoe = (doe - doe / 1460 + doe / 36_524 - doe / 146_096) / 365;
    let y = yoe + era * 400;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let d = doy - (153 * mp + 2) / 5 + 1;
    let m = if mp < 10 { mp + 3 } else { mp - 9 };
    (if m <= 2 { y + 1 } else { y }, m, d)
}

struct EntryMeta {
    name: String,
    crc: u32,
    compressed: u64,
    size: u64,
    offset: u64,
    time: u16,
    date: u16,
}

struct ZipWriter {
    file: fs::File,
    offset: u64,
    entries: Vec<EntryMeta>,
}

impl ZipWriter {
    fn create(path: &Path) -> Result<Self, String> {
        if let Some(parent) = path.parent() {
            fs::create_dir_all(parent).map_err(|e| format!("无法创建目录：{e}"))?;
        }
        let file = fs::File::create(path).map_err(|e| format!("无法创建包：{e}"))?;
        Ok(ZipWriter {
            file,
            offset: 0,
            entries: Vec::new(),
        })
    }

    fn put(&mut self, name: &str, data: &[u8], is_dir: bool, modified: u64) -> Result<(), String> {
        let name = if is_dir && !name.ends_with('/') {
            format!("{name}/")
        } else {
            name.to_string()
        };
        let crc = crc32(data);
        let mut encoder = DeflateEncoder::new(Vec::new(), Compression::default());
        encoder
            .write_all(data)
            .map_err(|e| format!("无法压缩 {name}：{e}"))?;
        let packed = encoder.finish().map_err(|e| format!("无法压缩 {name}：{e}"))?;
        // Storing greedy output as-is is legal too, but deflate is what was asked for.
        let (method, body): (u16, &[u8]) = (8, &packed);
        let (time, date) = dos_stamp(modified);
        let header_offset = self.offset;
        let name_bytes = name.as_bytes();
        let flags: u16 = 0x0800;
        let mut header = Vec::with_capacity(30 + name_bytes.len());
        header.extend_from_slice(&0x0403_4b50u32.to_le_bytes());
        header.extend_from_slice(&20u16.to_le_bytes());
        header.extend_from_slice(&flags.to_le_bytes());
        header.extend_from_slice(&method.to_le_bytes());
        header.extend_from_slice(&time.to_le_bytes());
        header.extend_from_slice(&date.to_le_bytes());
        header.extend_from_slice(&crc.to_le_bytes());
        header.extend_from_slice(&(body.len() as u32).to_le_bytes());
        header.extend_from_slice(&(data.len() as u32).to_le_bytes());
        header.extend_from_slice(&(name_bytes.len() as u16).to_le_bytes());
        header.extend_from_slice(&0u16.to_le_bytes());
        header.extend_from_slice(name_bytes);
        self.file
            .write_all(&header)
            .and_then(|_| self.file.write_all(body))
            .map_err(|e| format!("无法写入 {name}：{e}"))?;
        self.offset += header.len() as u64 + body.len() as u64;
        self.entries.push(EntryMeta {
            name,
            crc,
            compressed: body.len() as u64,
            size: data.len() as u64,
            offset: header_offset,
            time,
            date,
        });
        Ok(())
    }

    fn finish(mut self) -> Result<(), String> {
        let start = self.offset;
        let mut directory = Vec::new();
        for entry in &self.entries {
            let name = entry.name.as_bytes();
            directory.extend_from_slice(&0x0201_4b50u32.to_le_bytes());
            directory.extend_from_slice(&20u16.to_le_bytes());
            directory.extend_from_slice(&20u16.to_le_bytes());
            directory.extend_from_slice(&0x0800u16.to_le_bytes());
            directory.extend_from_slice(&8u16.to_le_bytes());
            directory.extend_from_slice(&entry.time.to_le_bytes());
            directory.extend_from_slice(&entry.date.to_le_bytes());
            directory.extend_from_slice(&entry.crc.to_le_bytes());
            directory.extend_from_slice(&(entry.compressed as u32).to_le_bytes());
            directory.extend_from_slice(&(entry.size as u32).to_le_bytes());
            directory.extend_from_slice(&(name.len() as u16).to_le_bytes());
            directory.extend_from_slice(&0u16.to_le_bytes()); // extra
            directory.extend_from_slice(&0u16.to_le_bytes()); // comment
            directory.extend_from_slice(&0u16.to_le_bytes()); // disk
            directory.extend_from_slice(&0u16.to_le_bytes()); // internal
            directory.extend_from_slice(&0u32.to_le_bytes()); // external
            directory.extend_from_slice(&(entry.offset as u32).to_le_bytes());
            directory.extend_from_slice(name);
        }
        self.file
            .write_all(&directory)
            .map_err(|e| format!("无法写入目录：{e}"))?;
        let mut end = Vec::with_capacity(22);
        end.extend_from_slice(&0x0605_4b50u32.to_le_bytes());
        end.extend_from_slice(&0u16.to_le_bytes());
        end.extend_from_slice(&0u16.to_le_bytes());
        end.extend_from_slice(&(self.entries.len() as u16).to_le_bytes());
        end.extend_from_slice(&(self.entries.len() as u16).to_le_bytes());
        end.extend_from_slice(&(directory.len() as u32).to_le_bytes());
        end.extend_from_slice(&(start as u32).to_le_bytes());
        end.extend_from_slice(&0u16.to_le_bytes());
        self.file
            .write_all(&end)
            .map_err(|e| format!("无法写入包尾：{e}"))?;
        self.file.flush().map_err(|e| e.to_string())
    }
}

// ---------------------------------------------------------------- zip reading

struct ZipEntry {
    name: String,
    method: u16,
    compressed: u64,
    size: u64,
    offset: u64,
}

fn read_u16(bytes: &[u8], at: usize) -> u16 {
    u16::from_le_bytes([bytes[at], bytes[at + 1]])
}

fn read_u32(bytes: &[u8], at: usize) -> u32 {
    u32::from_le_bytes([bytes[at], bytes[at + 1], bytes[at + 2], bytes[at + 3]])
}

fn zip_entries(file: &mut fs::File) -> Result<Vec<ZipEntry>, String> {
    let len = file.metadata().map_err(|e| e.to_string())?.len();
    let tail = len.min(66 * 1024);
    file.seek(SeekFrom::Start(len - tail)).map_err(|e| e.to_string())?;
    let mut buffer = vec![0u8; tail as usize];
    file.read_exact(&mut buffer).map_err(|e| e.to_string())?;
    let end = buffer
        .windows(4)
        .rposition(|window| window == 0x0605_4b50u32.to_le_bytes())
        .ok_or("不是有效的 .ccdeck 包")?;
    let count = read_u16(&buffer, end + 10) as usize;
    let directory_offset = read_u32(&buffer, end + 16) as u64;
    let directory_size = read_u32(&buffer, end + 12) as usize;
    file.seek(SeekFrom::Start(directory_offset))
        .map_err(|e| e.to_string())?;
    let mut directory = vec![0u8; directory_size];
    file.read_exact(&mut directory).map_err(|e| e.to_string())?;
    let mut entries = Vec::with_capacity(count);
    let mut at = 0;
    for _ in 0..count {
        if at + 46 > directory.len() || read_u32(&directory, at) != 0x0201_4b50 {
            return Err("包的目录已损坏".to_string());
        }
        let method = read_u16(&directory, at + 10);
        let compressed = read_u32(&directory, at + 20) as u64;
        let size = read_u32(&directory, at + 24) as u64;
        let name_len = read_u16(&directory, at + 28) as usize;
        let extra_len = read_u16(&directory, at + 30) as usize;
        let comment_len = read_u16(&directory, at + 32) as usize;
        let offset = read_u32(&directory, at + 42) as u64;
        let name_start = at + 46;
        let name_end = name_start + name_len;
        let name = String::from_utf8_lossy(&directory[name_start..name_end]).into_owned();
        entries.push(ZipEntry {
            name,
            method,
            compressed,
            size,
            offset,
        });
        at = name_end + extra_len + comment_len;
    }
    Ok(entries)
}

/// A path taken from an archive: relative, forwards, and with no way out.
fn safe_entry(name: &str) -> Option<PathBuf> {
    let name = name.trim_end_matches('/');
    if name.is_empty() || name.starts_with('/') || name.contains('\\') {
        return None;
    }
    if name.len() > 2 && name.as_bytes()[1] == b':' {
        return None;
    }
    let mut path = PathBuf::new();
    for part in name.split('/') {
        if part.is_empty() || part == "." || part == ".." {
            return None;
        }
        path.push(part);
    }
    Some(path)
}

/// The bytes of one entry, decompressed.
fn zip_read(file: &mut fs::File, entry: &ZipEntry) -> Result<Vec<u8>, String> {
    file.seek(SeekFrom::Start(entry.offset))
        .map_err(|e| e.to_string())?;
    let mut header = [0u8; 30];
    file.read_exact(&mut header).map_err(|e| e.to_string())?;
    let name_len = read_u16(&header, 26) as usize;
    let extra_len = read_u16(&header, 28) as usize;
    file.seek(SeekFrom::Current((name_len + extra_len) as i64))
        .map_err(|e| e.to_string())?;
    let mut packed = vec![0u8; entry.compressed as usize];
    file.read_exact(&mut packed).map_err(|e| e.to_string())?;
    let mut out = Vec::with_capacity(entry.size as usize);
    match entry.method {
        0 => out = packed,
        8 => {
            DeflateDecoder::new(&packed[..])
                .read_to_end(&mut out)
                .map_err(|e| format!("无法解开 {}：{e}", entry.name))?;
        }
        other => return Err(format!("不支持的压缩方式 {other}：{}", entry.name)),
    }
    Ok(out)
}

// ---------------------------------------------------------------- the package

/// The least a package says about itself.
#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Manifest {
    format: u32,
    name: String,
    /// Where the project was when it was packed.
    source_root: String,
    exported_ms: u64,
    /// Programs and variables the project needs from its machine.
    #[serde(default)]
    requirements: Requirements,
}

#[derive(Serialize, Deserialize, Default, Clone)]
#[serde(rename_all = "camelCase")]
pub struct Requirements {
    /// MCP server commands.
    #[serde(default)]
    programs: Vec<String>,
    /// Environment variables the MCP servers read.
    #[serde(default)]
    variables: Vec<String>,
}

fn looks_secret(key: &str) -> bool {
    let key = key.to_ascii_lowercase();
    ["key", "token", "secret", "password", "passwd", "credential", "auth"]
        .iter()
        .any(|word| key.contains(word))
}

/// Blanks out secret values in a JSON configuration, counting what it hid.
fn scrub(value: &mut Value, hidden: &mut usize) {
    match value {
        Value::Object(map) => {
            for (key, entry) in map.iter_mut() {
                let is_secret = looks_secret(key);
                scrub(entry, hidden);
                if is_secret && entry.as_str().is_some_and(|text| !text.is_empty()) {
                    *entry = Value::String(String::new());
                    *hidden += 1;
                }
            }
        }
        Value::Array(list) => list.iter_mut().for_each(|entry| scrub(entry, hidden)),
        _ => {}
    }
}

fn walk(
    dir: &Path,
    rel: &str,
    out: &mut Vec<(PathBuf, String, bool, u64)>,
    skipped: &mut Vec<String>,
    depth: usize,
) {
    if depth > 64 {
        return;
    }
    let Ok(entries) = fs::read_dir(dir) else {
        return;
    };
    let mut items: Vec<_> = entries.flatten().collect();
    items.sort_by_key(|entry| entry.file_name());
    for entry in items {
        let name = entry.file_name().to_string_lossy().to_string();
        let path = entry.path();
        let rel = if rel.is_empty() {
            name.clone()
        } else {
            format!("{rel}/{name}")
        };
        let Ok(metadata) = fs::symlink_metadata(&path) else {
            continue;
        };
        if metadata.file_type().is_symlink() {
            // A link is not the file: what it points at travels separately,
            // if at all.
            skipped.push(rel);
            continue;
        }
        if metadata.is_dir() {
            if SKIPPED_DIRS.contains(&name.as_str()) {
                skipped.push(format!("{rel}/"));
                continue;
            }
            out.push((path.clone(), rel.clone(), true, 0));
            walk(&path, &rel, out, skipped, depth + 1);
        } else if metadata.is_file() {
            if metadata.len() > MAX_FILE {
                skipped.push(format!("{rel}（超过 {} MB）", MAX_FILE / 1024 / 1024));
                continue;
            }
            out.push((path, rel, false, metadata.len()));
        }
    }
}

fn is_text_file(name: &str) -> bool {
    let lower = name.to_ascii_lowercase();
    [".json", ".jsonl", ".md", ".txt", ".toml", ".yaml", ".yml", ".js", ".ts", ".css", ".html"]
        .iter()
        .any(|ext| lower.ends_with(ext))
}

/// The forms a folder path is written in: as it is, escaped inside JSON, and
/// with forward slashes. The order is fixed, so two folders' forms pair up.
fn path_forms(path: &str) -> Vec<String> {
    let mut forms = vec![
        path.to_string(),
        path.replace('\\', "\\\\"),
        path.replace('\\', "/"),
    ];
    forms.dedup();
    forms
}

/// Replaces every form of one folder path with another in a file, when it
/// appears. Returns whether anything was written.
fn rewrite_paths(path: &Path, from: &str, to: &str) -> bool {
    let mut changed = false;
    let targets = path_forms(to);
    for (i, form) in path_forms(from).into_iter().enumerate() {
        let target = &targets[i.min(targets.len() - 1)];
        if rewrite_file(path, &form, target) {
            changed = true;
        }
    }
    changed
}

/// Replaces one folder path with another in a file, when it appears.
fn rewrite_file(path: &Path, from: &str, to: &str) -> bool {
    let Ok(metadata) = fs::metadata(path) else {
        return false;
    };
    if metadata.len() > 64 * 1024 * 1024 {
        return false;
    }
    let Ok(text) = fs::read_to_string(path) else {
        return false;
    };
    if !text.contains(from) {
        return false;
    }
    let replaced = text.replace(from, to);
    let _ = fs::write(path, replaced);
    true
}

/// The folder name the CLI derives from a working directory.
fn encoded_dir(cwd: &str) -> String {
    cwd.chars()
        .map(|c| if c.is_ascii_alphanumeric() { c } else { '-' })
        .collect()
}

fn file_name(path: &Path) -> String {
    path.file_name()
        .map(|name| name.to_string_lossy().to_string())
        .unwrap_or_default()
}

// ---------------------------------------------------------------- jobs

pub fn start_export(
    app: AppHandle,
    project: String,
    dest: String,
    include_secrets: bool,
) -> Result<String, String> {
    let root = PathBuf::from(&project);
    if !root.is_dir() {
        return Err(format!("项目目录不存在：{project}"));
    }
    let label = file_name(&root);
    let mut tracker = Tracker::new(app.clone(), "export", label.clone());
    let id = tracker.id.clone();
    // The name says what the file is, whether or not it was typed with it.
    let mut dest = PathBuf::from(dest);
    if !dest
        .extension()
        .is_some_and(|ext| ext.eq_ignore_ascii_case("ccdeck"))
    {
        dest.set_extension("ccdeck");
    }
    std::thread::spawn(move || {
        let result = export(&mut tracker, &root, &dest, &project, include_secrets);
        match result {
            Ok(report) => {
                let message = dest.display().to_string();
                tracker.finish(Some(json!(report)), Some(message));
            }
            Err(error) => tracker.fail(error),
        }
    });
    Ok(id)
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct ExportReport {
    path: String,
    files: usize,
    bytes: u64,
    sessions: usize,
    skills: usize,
    features: usize,
    /// Folders and links left out.
    skipped: Vec<String>,
    /// Secret values blanked out of the project's configuration.
    hidden_secrets: usize,
}

fn count_dir(dir: &Path, filter: impl Fn(&Path) -> bool) -> usize {
    fs::read_dir(dir)
        .map(|entries| {
            entries
                .flatten()
                .filter(|entry| filter(&entry.path()))
                .count()
        })
        .unwrap_or(0)
}

fn export(
    tracker: &mut Tracker,
    root: &Path,
    dest: &Path,
    project: &str,
    include_secrets: bool,
) -> Result<ExportReport, String> {
    export_from(
        tracker,
        root,
        dest,
        project,
        include_secrets,
        history::config_dir(),
    )
}

/// The packing proper, with the CLI's configuration folder given: the tests
/// use one of their own instead of the machine's.
fn export_from(
    tracker: &mut Tracker,
    root: &Path,
    dest: &Path,
    project: &str,
    include_secrets: bool,
    config: Option<PathBuf>,
) -> Result<ExportReport, String> {
    tracker.stage("读取项目");
    let mut items = Vec::new();
    let mut skipped = Vec::new();
    walk(root, "", &mut items, &mut skipped, 0);

    // The CLI's own record of the project: transcripts and auto-memory.
    let claude_dir = config
        .map(|dir| dir.join("projects").join(encoded_dir(project)))
        .filter(|dir| dir.is_dir());
    let mut claude_items = Vec::new();
    if let Some(dir) = &claude_dir {
        walk(dir, "", &mut claude_items, &mut Vec::new(), 0);
    }
    let sessions = claude_items
        .iter()
        .filter(|(_, rel, is_dir, _)| !is_dir && rel.ends_with(".jsonl") && !rel.contains('/'))
        .count();

    let total: u64 = items
        .iter()
        .chain(claude_items.iter())
        .map(|(_, _, _, size)| size)
        .sum();
    tracker.set_total(total * 2 + 1024);
    tracker.set_fraction(0.01);

    let mut zip = ZipWriter::create(dest)?;
    let mut report_skipped = skipped.clone();
    let mut hidden = 0usize;

    // The project's own files.
    tracker.stage("打包项目");
    let mut files = 0usize;
    for (path, rel, is_dir, _) in &items {
        if tracker.cancelled.load(Ordering::Relaxed) {
            return Err("已取消".to_string());
        }
        let entry = format!("{PROJECT_PREFIX}{rel}");
        if *is_dir {
            zip.put(&entry, &[], true, now_ms())?;
            continue;
        }
        let mut data = fs::read(path).map_err(|e| format!("无法读取 {rel}：{e}"))?;
        let lower = rel.to_ascii_lowercase();
        if !include_secrets
            && (lower.ends_with(".mcp.json") || lower.ends_with("settings.local.json") || lower.ends_with(".claude/settings.json"))
        {
            if let Ok(mut value) = serde_json::from_slice::<Value>(&data) {
                scrub(&mut value, &mut hidden);
                data = serde_json::to_vec_pretty(&value).unwrap_or(data);
            }
        }
        zip.put(&entry, &data, false, fs::metadata(path).ok()
            .and_then(|m| m.modified().ok())
            .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
            .map_or(now_ms(), |d| d.as_millis() as u64))?;
        files += 1;
        tracker.add(data.len() as u64);
    }

    // What the CLI keeps for the project.
    tracker.stage("打包会话与记忆");
    for (path, rel, is_dir, _) in &claude_items {
        let entry = format!("{CLAUDE_PREFIX}{rel}");
        if *is_dir {
            zip.put(&entry, &[], true, now_ms())?;
            continue;
        }
        let data = fs::read(path).map_err(|e| format!("无法读取会话记录 {rel}：{e}"))?;
        zip.put(&entry, &data, false, now_ms())?;
        tracker.add(data.len() as u64);
    }

    // What the project needs from its machine.
    let mut requirements = Requirements::default();
    for name in [".mcp.json"] {
        if let Ok(text) = fs::read_to_string(root.join(name)) {
            if let Ok(value) = serde_json::from_str::<Value>(&text) {
                if let Some(servers) = value.get("mcpServers").and_then(Value::as_object) {
                    for config in servers.values() {
                        let (programs, variables) = project_files::server_requirements(config);
                        for program in programs {
                            if !requirements.programs.contains(&program) {
                                requirements.programs.push(program);
                            }
                        }
                        for variable in variables {
                            if !requirements.variables.contains(&variable) {
                                requirements.variables.push(variable);
                            }
                        }
                    }
                }
            }
        }
    }

    let manifest = Manifest {
        format: FORMAT,
        name: file_name(root),
        source_root: project.to_string(),
        exported_ms: now_ms(),
        requirements,
    };
    tracker.stage("写入清单");
    let text = serde_json::to_vec_pretty(&manifest).map_err(|e| e.to_string())?;
    zip.put(MANIFEST, &text, false, now_ms())?;
    tracker.add(text.len() as u64);

    tracker.stage("收尾");
    zip.finish()?;
    let bytes = fs::metadata(dest).map(|m| m.len()).unwrap_or(0);
    report_skipped.truncate(200);
    Ok(ExportReport {
        path: dest.display().to_string(),
        files,
        bytes,
        sessions,
        skills: count_dir(&root.join(".claude/skills"), |p| p.is_dir()),
        features: count_dir(&root.join(".ccdeck/features"), |p| p.is_dir()),
        skipped: report_skipped,
        hidden_secrets: hidden,
    })
}

pub fn start_import(app: AppHandle, path: String, parent: String) -> Result<String, String> {
    let archive = PathBuf::from(&path);
    if !archive.is_file() {
        return Err(format!("找不到包：{path}"));
    }
    let mut tracker = Tracker::new(app.clone(), "import", file_name(&archive));
    let id = tracker.id.clone();
    std::thread::spawn(move || {
        let result = import(&mut tracker, &archive, Path::new(&parent));
        match result {
            Ok(report) => tracker.finish(Some(json!(report)), None),
            Err(error) => tracker.fail(error),
        }
    });
    Ok(id)
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct ImportReport {
    project: String,
    files: usize,
    sessions: usize,
    skills: usize,
    features: usize,
    mcp_servers: usize,
    /// Files whose old folder path was replaced by the new one.
    rewritten: usize,
    /// Programs the project's MCP servers need but this machine lacks.
    missing_programs: Vec<String>,
    /// Environment variables they read but this machine does not set.
    missing_variables: Vec<String>,
    skipped: Vec<String>,
    warnings: Vec<String>,
}

/// Whether a program can be run by name on this machine.
fn program_exists(program: &str) -> bool {
    let path = Path::new(program);
    if path.components().count() > 1 || program.contains(['/', '\\']) {
        return path.is_file();
    }
    let Some(paths) = std::env::var_os("PATH") else {
        return false;
    };
    let extensions: Vec<String> = if cfg!(windows) {
        std::env::var("PATHEXT")
            .unwrap_or_else(|_| ".EXE;.CMD;.BAT;.COM".to_string())
            .split(';')
            .map(|ext| ext.to_ascii_lowercase())
            .collect()
    } else {
        vec![String::new()]
    };
    std::env::split_paths(&paths).any(|dir| {
        extensions.iter().any(|ext| {
            let candidate = if ext.is_empty() {
                dir.join(program)
            } else if program.to_ascii_lowercase().ends_with(ext.as_str()) {
                dir.join(program)
            } else {
                dir.join(format!("{program}{ext}"))
            };
            candidate.is_file()
        })
    })
}

/// A folder that does not exist yet, next to one that does.
fn free_folder(parent: &Path, name: &str) -> PathBuf {
    let mut candidate = parent.join(name);
    let mut n = 2;
    while candidate.exists() {
        candidate = parent.join(format!("{name} {n}"));
        n += 1;
    }
    candidate
}

fn import(tracker: &mut Tracker, archive: &Path, parent: &Path) -> Result<ImportReport, String> {
    import_into(tracker, archive, parent, history::config_dir())
}

/// The import proper, with the CLI's configuration folder given: the tests
/// use one of their own instead of the machine's.
fn import_into(
    tracker: &mut Tracker,
    archive: &Path,
    parent: &Path,
    config: Option<PathBuf>,
) -> Result<ImportReport, String> {
    tracker.stage("读取包");
    let mut file = fs::File::open(archive).map_err(|e| format!("无法打开包：{e}"))?;
    let entries = zip_entries(&mut file)?;
    let total: u64 = entries.iter().map(|entry| entry.size).sum();
    tracker.set_total(total.max(1));

    let manifest_entry = entries
        .iter()
        .find(|entry| entry.name == MANIFEST)
        .ok_or("包里没有 ccdeck.json：这可能不是 CCDeck 的包")?;
    let manifest: Manifest = serde_json::from_slice(&zip_read(&mut file, manifest_entry)?)
        .map_err(|e| format!("ccdeck.json 无法读取：{e}"))?;
    if manifest.format > FORMAT {
        return Err(format!(
            "包来自更新版本的 CCDeck（格式 {}）。请先更新 CCDeck",
            manifest.format
        ));
    }

    // The project lands in a new folder of its own.
    fs::create_dir_all(parent).map_err(|e| format!("无法创建目录：{e}"))?;
    let name = manifest.name.trim();
    let name = if name.is_empty() { "项目" } else { name };
    let target = free_folder(parent, name);
    fs::create_dir_all(&target).map_err(|e| format!("无法创建项目目录：{e}"))?;
    let new_root = target.to_string_lossy().to_string();

    tracker.stage("展开项目");
    let mut files = 0usize;
    let mut claude_files: Vec<(String, Vec<u8>)> = Vec::new();
    let mut project_files: Vec<(PathBuf, Vec<u8>)> = Vec::new();
    let mut skipped: Vec<String> = Vec::new();
    let mut warnings: Vec<String> = Vec::new();

    for entry in &entries {
        if entry.name == MANIFEST {
            continue;
        }
        if entry.name.ends_with('/') {
            continue;
        }
        let Some(rel) = safe_entry(&entry.name) else {
            skipped.push(entry.name.clone());
            continue;
        };
        let bytes = match zip_read(&mut file, entry) {
            Ok(bytes) => bytes,
            Err(error) => {
                warnings.push(error);
                continue;
            }
        };
        tracker.add(entry.size);
        let rel_text = rel.to_string_lossy().replace('\\', "/");
        if let Some(rest) = rel_text.strip_prefix(PROJECT_PREFIX) {
            let Some(inner) = safe_entry(rest) else {
                skipped.push(entry.name.clone());
                continue;
            };
            project_files.push((target.join(inner), bytes));
            files += 1;
        } else if rel_text.starts_with(CLAUDE_PREFIX) {
            claude_files.push((rel_text[CLAUDE_PREFIX.len()..].to_string(), bytes));
        }
    }

    // Files go down first, so a failed package leaves a usable project behind.
    for (path, bytes) in &project_files {
        if let Some(dir) = path.parent() {
            fs::create_dir_all(dir).map_err(|e| format!("无法创建目录：{e}"))?;
        }
        fs::write(path, bytes).map_err(|e| format!("无法写入 {}：{e}", path.display()))?;
    }

    // The CLI's folder for the project, where its sessions are read from.
    tracker.stage("恢复会话");
    let mut rewritten = 0usize;
    if !claude_files.is_empty() {
        let Some(config) = config else {
            return Err("找不到 Claude 配置目录".to_string());
        };
        let new_dir = config.join("projects").join(encoded_dir(&new_root));
        fs::create_dir_all(&new_dir).map_err(|e| format!("无法创建会话目录：{e}"))?;
        for (rel, bytes) in &claude_files {
            let Some(inner) = safe_entry(rel) else {
                skipped.push(format!("{CLAUDE_PREFIX}{rel}"));
                continue;
            };
            let path = new_dir.join(inner);
            if let Some(dir) = path.parent() {
                fs::create_dir_all(dir).map_err(|e| format!("无法创建目录：{e}"))?;
            }
            fs::write(&path, bytes).map_err(|e| format!("无法写入 {}：{e}", path.display()))?;
        }
        // Where the project used to be is now where it is.
        let old_root = manifest.source_root.trim_end_matches(['\\', '/']);
        if !old_root.is_empty() && old_root != new_root {
            for (rel, _) in &claude_files {
                if let Some(inner) = safe_entry(rel) {
                    if rewrite_paths(&new_dir.join(inner), old_root, &new_root) {
                        rewritten += 1;
                    }
                }
            }
            // And in the project's own text files, for anything that recorded it.
            for (path, _) in &project_files {
                if is_text_file(&file_name(path)) && rewrite_paths(path, old_root, &new_root) {
                    rewritten += 1;
                }
            }
        }
    }

    // What this machine has to provide.
    tracker.stage("检查依赖");
    let missing_programs: Vec<String> = manifest
        .requirements
        .programs
        .iter()
        .filter(|program| !program_exists(program))
        .cloned()
        .collect();
    let missing_variables: Vec<String> = manifest
        .requirements
        .variables
        .iter()
        .filter(|name| std::env::var_os(name.as_str()).is_none())
        .cloned()
        .collect();

    let mcp_servers = fs::read_to_string(target.join(".mcp.json"))
        .ok()
        .and_then(|text| serde_json::from_str::<Value>(&text).ok())
        .and_then(|value| value.get("mcpServers").and_then(Value::as_object).map(|s| s.len()))
        .unwrap_or(0);
    if target.join(".git").is_dir() {
        warnings.push(".git 未包含在包内".to_string());
    }

    tracker.stage("收尾");
    skipped.truncate(200);
    Ok(ImportReport {
        project: new_root,
        files,
        sessions: claude_files
            .iter()
            .filter(|(rel, _)| !rel.contains('/') && rel.ends_with(".jsonl"))
            .count(),
        skills: count_dir(&target.join(".claude/skills"), |p| p.is_dir()),
        features: count_dir(&target.join(".ccdeck/features"), |p| p.is_dir()),
        mcp_servers,
        rewritten,
        missing_programs,
        missing_variables,
        skipped,
        warnings,
    })
}

// ---------------------------------------------------------------- commands

#[tauri::command]
pub fn transfer_export(
    app: AppHandle,
    project: String,
    dest: String,
    include_secrets: bool,
) -> Result<String, String> {
    start_export(app, project, dest, include_secrets)
}

#[tauri::command]
pub fn transfer_import(app: AppHandle, path: String, parent: String) -> Result<String, String> {
    start_import(app, path, parent)
}

#[tauri::command]
pub fn transfer_jobs(transfers: State<'_, Transfers>) -> Vec<Job> {
    transfers.jobs.lock().unwrap().clone()
}

#[tauri::command]
pub fn transfer_dismiss(app: AppHandle, transfers: State<'_, Transfers>, id: String) {
    let jobs = {
        let mut jobs = transfers.jobs.lock().unwrap();
        // A running job stays listed until it ends.
        jobs.retain(|job| job.id != id || job.status == "running");
        jobs.clone()
    };
    // The window learns of the change like any other: without it, a closed
    // job would stay on screen.
    let _ = app.emit("transfer:changed", jobs);
}

#[cfg(test)]
mod tests {
    use super::*;

    fn scratch(name: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!("ccdeck-transfer-{name}-{}", std::process::id()));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(&dir).unwrap();
        dir
    }

    #[test]
    fn crc32_matches_the_standard() {
        assert_eq!(crc32(b""), 0);
        assert_eq!(crc32(b"123456789"), 0xCBF4_3926);
    }

    #[test]
    fn zip_round_trips_text_and_folders() {
        let dir = scratch("zip");
        let path = dir.join("a.ccdeck");
        {
            let mut zip = ZipWriter::create(&path).unwrap();
            zip.put("ccdeck.json", br#"{"hello":1}"#, false, now_ms()).unwrap();
            zip.put("project/中文/README.md", "正文".as_bytes(), false, now_ms()).unwrap();
            zip.put("project/empty/", &[], true, now_ms()).unwrap();
            zip.finish().unwrap();
        }
        let mut file = fs::File::open(&path).unwrap();
        let entries = zip_entries(&mut file).unwrap();
        let names: Vec<&str> = entries.iter().map(|e| e.name.as_str()).collect();
        assert_eq!(names, ["ccdeck.json", "project/中文/README.md", "project/empty/"]);
        let readme = entries.iter().find(|e| e.name.ends_with("README.md")).unwrap();
        assert_eq!(zip_read(&mut file, readme).unwrap(), "正文".as_bytes());
        fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn archive_paths_cannot_leave_the_target() {
        assert!(safe_entry("../etc/passwd").is_none());
        assert!(safe_entry("project/../../x").is_none());
        assert!(safe_entry("/abs").is_none());
        assert!(safe_entry("C:/Windows").is_none());
        assert!(safe_entry("project/a/../b").is_none());
        assert_eq!(safe_entry("project/a/b").unwrap(), PathBuf::from("project").join("a").join("b"));
    }

    #[test]
    fn secrets_are_blanked_out_of_configuration() {
        let mut value = json!({
            "mcpServers": {
                "fs": { "command": "npx", "env": { "API_KEY": "sk-123", "PLAIN": "kept" } }
            }
        });
        let mut hidden = 0;
        scrub(&mut value, &mut hidden);
        assert_eq!(hidden, 1);
        assert_eq!(value["mcpServers"]["fs"]["env"]["API_KEY"], "");
        assert_eq!(value["mcpServers"]["fs"]["env"]["PLAIN"], "kept");
        assert_eq!(value["mcpServers"]["fs"]["command"], "npx");
    }

    #[test]
    fn the_cli_folder_name_keeps_only_letters_and_digits() {
        assert_eq!(
            encoded_dir(r"C:\project\Claude\developer"),
            "C--project-Claude-developer"
        );
    }

    #[test]
    fn imports_put_the_project_in_place_and_carry_sessions_over() {
        // The CLI's folder for this test is its own, not the machine's.
        let config = scratch("config");
        let source = scratch("source");
        fs::create_dir_all(source.join("src")).unwrap();
        fs::write(source.join("src/main.rs"), "fn main() {}").unwrap();
        fs::write(source.join("CLAUDE.md"), "记忆").unwrap();
        let cwd = source.to_string_lossy().to_string();
        let cli_dir = config.join("projects").join(encoded_dir(&cwd));
        fs::create_dir_all(cli_dir.join("memory")).unwrap();
        fs::write(cli_dir.join("memory").join("MEMORY.md"), "- 一条").unwrap();
        fs::write(
            cli_dir.join("abc.jsonl"),
            serde_json::json!({
                "type": "user",
                "cwd": cwd,
                "timestamp": "2026-12-08T09:00:00.000Z",
                "message": { "content": "你好" }
            })
            .to_string()
                + "\n",
        )
        .unwrap();

        let package = scratch("package").join("p.ccdeck");
        let mut tracker = Tracker::new_for_test();
        let report =
            export_from(&mut tracker, &source, &package, &cwd, true, Some(config.clone())).unwrap();
        assert_eq!(report.files, 2);

        let parent = scratch("parent");
        let imported = import_into(&mut tracker, &package, &parent, Some(config.clone())).unwrap();
        let project = PathBuf::from(&imported.project);
        assert_eq!(fs::read_to_string(project.join("src/main.rs")).unwrap(), "fn main() {}");
        assert_eq!(fs::read_to_string(project.join("CLAUDE.md")).unwrap(), "记忆");
        assert_eq!(imported.sessions, 1);

        // The session is where the CLI will look for it, pointing at the new folder.
        let new_dir = config.join("projects").join(encoded_dir(&imported.project));
        let line = fs::read_to_string(new_dir.join("abc.jsonl")).unwrap();
        assert!(line.contains("2026-12-08T09:00:00"));
        // The session now says where the project is, in the form JSON uses.
        let new_escaped = imported.project.replace('\\', "\\\\");
        assert!(line.contains(&new_escaped));
        assert!(new_dir.join("memory/MEMORY.md").is_file());

        fs::remove_dir_all(parent).unwrap();
        fs::remove_dir_all(source).unwrap();
        fs::remove_dir_all(config).unwrap();
    }
}
