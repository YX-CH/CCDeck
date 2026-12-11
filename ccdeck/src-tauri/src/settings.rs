//! Settings of this device as a whole, as opposed to those of one project or
//! one session: where the `claude` and `git` programs are, and whether
//! updates are looked for.
//!
//! They belong to the device that runs the sessions, so a connected device
//! neither reads nor changes them.

use std::{
    env, fs,
    io::Read,
    path::{Path, PathBuf},
    process::{Command, Stdio},
    sync::Mutex,
    thread,
    time::{Duration, Instant},
};

use serde::{Deserialize, Serialize};
use tauri::{AppHandle, Manager};

use crate::claude::NESTED_SESSION_ENV;

/// The program name looked up when no path is set.
const PROGRAM: &str = "claude";
/// How long `claude --version` may take before it is given up on.
const PROBE_TIMEOUT: Duration = Duration::from_secs(8);
const PROBE_POLL: Duration = Duration::from_millis(40);
/// A version is a short word; anything longer is some other program talking.
const VERSION_CHARS: usize = 32;

#[derive(Serialize, Deserialize, Clone)]
#[serde(rename_all = "camelCase", default)]
pub struct Stored {
    /// Where `claude` is, or empty to look for it.
    claude_path: String,
    /// Where `git` is, or empty to look for it.
    git_path: String,
    /// Look for a newer version at launch and now and then while running.
    auto_update: bool,
}

impl Default for Stored {
    fn default() -> Self {
        Self {
            claude_path: String::new(),
            git_path: String::new(),
            auto_update: true,
        }
    }
}

/// The `git` path that was set, where source control reads it without the
/// app at hand. Empty until the saved settings are applied, and when none is set.
static GIT_PATH: Mutex<String> = Mutex::new(String::new());

pub struct Settings {
    file: PathBuf,
    stored: Mutex<Stored>,
}

impl Settings {
    /// Reads what was saved in `dir`; a missing or unreadable file is the defaults.
    pub fn new(dir: PathBuf) -> Self {
        let file = dir.join("settings.json");
        let stored = fs::read_to_string(&file)
            .ok()
            .and_then(|text| serde_json::from_str(&text).ok())
            .unwrap_or_default();
        Self {
            file,
            stored: Mutex::new(stored),
        }
    }

    fn claude_path(&self) -> String {
        self.stored.lock().unwrap().claude_path.clone()
    }

    fn git_path(&self) -> String {
        self.stored.lock().unwrap().git_path.clone()
    }

    /// Puts the saved `git` path to use. Called once the settings are read.
    pub fn apply(&self) {
        *GIT_PATH.lock().unwrap() = self.git_path();
    }

    /// Changes the settings and saves them; nothing changes if saving fails.
    fn change(&self, change: impl FnOnce(&mut Stored)) -> Result<(), String> {
        let mut stored = self.stored.lock().unwrap();
        let mut next = stored.clone();
        change(&mut next);
        let text = serde_json::to_string_pretty(&next).map_err(|e| e.to_string())?;
        if let Some(dir) = self.file.parent() {
            fs::create_dir_all(dir).map_err(|e| format!("无法保存设置：{e}"))?;
        }
        let temp = self.file.with_extension("json.tmp");
        fs::write(&temp, text).map_err(|e| format!("无法保存设置：{e}"))?;
        fs::rename(&temp, &self.file).map_err(|e| format!("无法保存设置：{e}"))?;
        *stored = next;
        Ok(())
    }
}

/// `name` in one of the folders of PATH. On Windows a script counts too:
/// an npm install leaves `claude.cmd`, which starting a bare name never finds.
fn on_path(name: &str) -> Option<PathBuf> {
    let extensions: &[&str] = if cfg!(windows) {
        &["exe", "cmd", "bat"]
    } else {
        &[""]
    };
    env::split_paths(&env::var_os("PATH")?)
        .filter(|dir| !dir.as_os_str().is_empty())
        .flat_map(|dir| {
            extensions
                .iter()
                .map(move |ext| dir.join(name).with_extension(ext))
        })
        .find(|path| path.is_file())
}

/// Where the installers put `claude` when PATH was not updated, or not for
/// a program started from the desktop.
fn install_locations() -> Vec<PathBuf> {
    let mut places = Vec::new();
    let home = env::var_os("USERPROFILE")
        .or_else(|| env::var_os("HOME"))
        .map(PathBuf::from);
    if cfg!(windows) {
        if let Some(home) = &home {
            places.push(home.join(".local").join("bin").join("claude.exe"));
            places.push(home.join(".claude").join("local").join("claude.exe"));
        }
        if let Some(roaming) = env::var_os("APPDATA").map(PathBuf::from) {
            places.push(roaming.join("npm").join("claude.cmd"));
        }
    } else {
        if let Some(home) = &home {
            places.push(home.join(".local/bin/claude"));
            places.push(home.join(".claude/local/claude"));
        }
        places.push(PathBuf::from("/opt/homebrew/bin/claude"));
        places.push(PathBuf::from("/usr/local/bin/claude"));
    }
    places
}

fn find_claude() -> Option<PathBuf> {
    on_path(PROGRAM).or_else(|| install_locations().into_iter().find(|path| path.is_file()))
}

/// The program sessions and terminals start: the one set by the user, the one
/// found, or the bare name for the system to fail on in its own words.
pub fn claude_program(app: &AppHandle) -> PathBuf {
    let set = app.state::<Settings>().claude_path();
    if !set.is_empty() {
        return PathBuf::from(set);
    }
    find_claude().unwrap_or_else(|| PathBuf::from(PROGRAM))
}

/// Where Git for Windows installs, and the usual places elsewhere.
fn find_git() -> Option<PathBuf> {
    on_path("git").or_else(|| {
        let mut places = Vec::new();
        if cfg!(windows) {
            for root in ["ProgramFiles", "ProgramFiles(x86)"] {
                if let Some(root) = env::var_os(root).map(PathBuf::from) {
                    places.push(root.join("Git").join("cmd").join("git.exe"));
                }
            }
            if let Some(local) = env::var_os("LOCALAPPDATA").map(PathBuf::from) {
                places.push(local.join("Programs").join("Git").join("cmd").join("git.exe"));
            }
        } else {
            for place in ["/usr/bin/git", "/usr/local/bin/git", "/opt/homebrew/bin/git"] {
                places.push(PathBuf::from(place));
            }
        }
        places.into_iter().find(|path| path.is_file())
    })
}

/// The `git` source control runs: the one set by the user, the one found, or
/// the bare name for the system to fail on in its own words.
pub fn git_program() -> PathBuf {
    let set = GIT_PATH.lock().unwrap().clone();
    if !set.is_empty() {
        return PathBuf::from(set);
    }
    find_git().unwrap_or_else(|| PathBuf::from("git"))
}

/// What `claude` (or `git`) this device would start, and whether it answers.
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ClaudeProbe {
    /// The path the user set; empty when it is looked for.
    configured: String,
    /// The program that would be started, if there is one.
    path: Option<String>,
    version: Option<String>,
    error: Option<String>,
}

/// The version `program --version` prints: its first word that starts with a
/// number (`2.1.334 (Claude Code)`, `git version 2.55.0`).
fn version_of(program: &Path) -> Result<String, String> {
    let mut command = Command::new(program);
    command
        .arg("--version")
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::null());
    for name in NESTED_SESSION_ENV {
        command.env_remove(name);
    }
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        const CREATE_NO_WINDOW: u32 = 0x0800_0000;
        command.creation_flags(CREATE_NO_WINDOW);
    }
    let mut child = command.spawn().map_err(|e| format!("无法运行：{e}"))?;
    let started = Instant::now();
    loop {
        match child.try_wait() {
            Ok(Some(_)) => break,
            Ok(None) if started.elapsed() < PROBE_TIMEOUT => thread::sleep(PROBE_POLL),
            _ => {
                let _ = child.kill();
                let _ = child.wait();
                return Err("没有响应。确认选对了可执行文件".to_string());
            }
        }
    }
    let mut output = String::new();
    if let Some(mut stdout) = child.stdout.take() {
        // A version is one short line; a program that prints more is cut off.
        let _ = (&mut stdout).take(4096).read_to_string(&mut output);
    }
    let version: String = output
        .split_whitespace()
        .find(|word| word.starts_with(|c: char| c.is_ascii_digit()))
        .unwrap_or_default()
        .chars()
        .take(VERSION_CHARS)
        .collect();
    if version.is_empty() {
        return Err("没有返回版本号。确认选对了可执行文件".to_string());
    }
    Ok(version)
}

fn probe(app: &AppHandle) -> ClaudeProbe {
    probe_of(PROGRAM, app.state::<Settings>().claude_path(), find_claude)
}

/// Looks for the program called `name` and asks it its version.
fn probe_of(name: &str, configured: String, find: fn() -> Option<PathBuf>) -> ClaudeProbe {
    let program = if configured.is_empty() {
        find()
    } else {
        Some(PathBuf::from(&configured))
    };
    let Some(program) = program else {
        return ClaudeProbe {
            configured,
            path: None,
            version: None,
            error: Some(format!("未找到 {name}。指定可执行文件的路径")),
        };
    };
    let path = Some(program.to_string_lossy().into_owned());
    match version_of(&program) {
        Ok(version) => ClaudeProbe {
            configured,
            path,
            version: Some(version),
            error: None,
        },
        Err(error) => ClaudeProbe {
            configured,
            path,
            version: None,
            error: Some(error),
        },
    }
}

/// A path as typed or pasted: without the quotes Explorer's "copy as path" adds.
fn typed_path(text: &str) -> String {
    text.trim().trim_matches('"').trim().to_string()
}

#[tauri::command(async)]
pub fn claude_probe(app: AppHandle) -> ClaudeProbe {
    probe(&app)
}

/// Sets where `claude` is; an empty path goes back to looking for it. Takes
/// effect for the sessions and terminals started from now on.
#[tauri::command(async)]
pub fn settings_set_claude_path(app: AppHandle, path: String) -> Result<ClaudeProbe, String> {
    let path = typed_path(&path);
    if !path.is_empty() && !Path::new(&path).is_file() {
        return Err("文件不存在。选择 claude 可执行文件".to_string());
    }
    app.state::<Settings>().change(|s| s.claude_path = path)?;
    Ok(probe(&app))
}

#[tauri::command(async)]
pub fn git_probe(app: AppHandle) -> ClaudeProbe {
    probe_of("git", app.state::<Settings>().git_path(), find_git)
}

/// Sets where `git` is; an empty path goes back to looking for it.
#[tauri::command(async)]
pub fn settings_set_git_path(app: AppHandle, path: String) -> Result<ClaudeProbe, String> {
    let path = typed_path(&path);
    if !path.is_empty() && !Path::new(&path).is_file() {
        return Err("文件不存在。选择 git 可执行文件".to_string());
    }
    let settings = app.state::<Settings>();
    settings.change(|s| s.git_path = path)?;
    settings.apply();
    Ok(git_probe(app.clone()))
}

#[tauri::command]
pub fn settings_get(app: AppHandle) -> Stored {
    app.state::<Settings>().stored.lock().unwrap().clone()
}

#[tauri::command]
pub fn settings_set_auto_update(app: AppHandle, on: bool) -> Result<(), String> {
    app.state::<Settings>().change(|s| s.auto_update = on)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn quotes_around_a_pasted_path_are_dropped() {
        assert_eq!(typed_path(" \"C:\\bin\\claude.exe\" "), "C:\\bin\\claude.exe");
        assert_eq!(typed_path("   "), "");
    }

    #[test]
    fn a_saved_path_is_read_back() {
        let dir = env::temp_dir().join(format!("ccdeck-settings-{}", std::process::id()));
        let _ = fs::remove_dir_all(&dir);
        let settings = Settings::new(dir.clone());
        assert_eq!(settings.claude_path(), "");
        assert!(settings.stored.lock().unwrap().auto_update);
        settings.change(|s| s.claude_path = "C:\\bin\\claude.exe".to_string()).unwrap();
        settings.change(|s| s.auto_update = false).unwrap();
        assert!(!Settings::new(dir.clone()).stored.lock().unwrap().auto_update);
        assert_eq!(Settings::new(dir.clone()).claude_path(), "C:\\bin\\claude.exe");
        let _ = fs::remove_dir_all(&dir);
    }

    /// The `claude` of this machine, if it has one, answers with its version.
    #[test]
    fn the_installed_claude_reports_a_version() {
        let Some(program) = find_claude() else {
            return;
        };
        let version = version_of(&program).unwrap();
        println!("{} -> {version}", program.display());
        assert!(version.contains('.'));
    }

    /// The `git` of this machine, if it has one, answers with its version.
    #[test]
    fn the_installed_git_reports_a_version() {
        let Some(program) = find_git() else {
            return;
        };
        let version = version_of(&program).unwrap();
        println!("{} -> {version}", program.display());
        assert!(version.contains('.'));
    }

    #[test]
    fn a_program_that_is_not_there_has_no_version() {
        assert!(version_of(Path::new("ccdeck-no-such-program")).is_err());
    }
}
