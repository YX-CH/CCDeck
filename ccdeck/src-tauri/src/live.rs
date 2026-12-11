//! Which sessions are running right now, in any `claude` process on this machine.
//!
//! Every running CLI keeps a record at `<config>/sessions/<pid>.json` with the
//! session it holds and what it is doing (`busy`, `idle`, waiting for the
//! user). Reading those records is how the app knows that a session is open
//! in a terminal outside it: such a session must not be started a second time,
//! and prompts raised there can only be answered there.

use std::fs;

use serde::Serialize;
use serde_json::Value;
use tauri::State;

use crate::{claude::OwnedPids, history};

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct LiveSession {
    session_id: String,
    pid: u32,
    cwd: String,
    /// "interactive" for a terminal session.
    kind: String,
    /// "cli" for a terminal, "sdk-cli" for a stream-json process.
    entrypoint: String,
    /// "busy" | "idle" | "waiting", as written by the CLI.
    status: String,
    /// What the CLI is waiting on the user for, e.g. "approve Bash".
    waiting_for: Option<String>,
    /// Started by this app for whoever is asking (stream-json process or
    /// embedded terminal). A process started for a remote device is not owned
    /// as this window sees it, and the other way round.
    owned: bool,
    /// Started by this app for another device than the one asking.
    remote: bool,
}

struct Record {
    live: LiveSession,
    /// Process creation time as the CLI recorded it, to tell the process from
    /// a later one that reused its id.
    started: Option<u64>,
}

fn text(value: &Value, key: &str) -> Option<String> {
    value.get(key)?.as_str().map(str::to_string)
}

fn read_records(owned: &OwnedPids, viewer: Option<&str>) -> Vec<Record> {
    let Some(dir) = history::config_dir().map(|dir| dir.join("sessions")) else {
        return Vec::new();
    };
    let Ok(entries) = fs::read_dir(dir) else {
        return Vec::new();
    };
    entries
        .flatten()
        .map(|entry| entry.path())
        .filter(|path| path.extension().is_some_and(|ext| ext == "json"))
        .filter_map(|path| {
            let value: Value = serde_json::from_str(&fs::read_to_string(path).ok()?).ok()?;
            let pid = u32::try_from(value.get("pid")?.as_u64()?).ok()?;
            let started = text(&value, "procStartFt")
                .or_else(|| text(&value, "procStart"))
                .and_then(|s| s.parse().ok());
            Some(Record {
                live: LiveSession {
                    session_id: text(&value, "sessionId")?,
                    pid,
                    cwd: text(&value, "cwd").unwrap_or_default(),
                    kind: text(&value, "kind").unwrap_or_default(),
                    entrypoint: text(&value, "entrypoint").unwrap_or_default(),
                    status: text(&value, "status").unwrap_or_default(),
                    waiting_for: text(&value, "waitingFor"),
                    owned: owned.owned_by(pid, viewer),
                    remote: owned.held_remotely(pid, viewer),
                },
                started,
            })
        })
        // A record outlives a process that crashed; only running ones count.
        .filter(|record| sys::is_running(record.live.pid, record.started))
        .collect()
}

/// Every session held by a running `claude` process.
#[tauri::command(async)]
pub fn live_sessions(owned: State<'_, OwnedPids>) -> Vec<LiveSession> {
    sessions(&owned, None)
}

/// Whether `session_id` is held by a process running now.
pub fn session_running(owned: &OwnedPids, viewer: Option<&str>, session_id: &str) -> bool {
    read_records(owned, viewer)
        .iter()
        .any(|record| record.live.session_id == session_id)
}

/// The running sessions as `viewer` sees them: this window, or a remote device.
pub fn sessions(owned: &OwnedPids, viewer: Option<&str>) -> Vec<LiveSession> {
    read_records(owned, viewer)
        .into_iter()
        .map(|record| record.live)
        .collect()
}

/// Ends the process outside this app that holds `session_id`, so the app can
/// take the session over. The pid must match a current record for that
/// session; nothing else can be terminated through this command.
#[tauri::command(async)]
pub fn live_terminate(
    owned: State<'_, OwnedPids>,
    session_id: String,
    pid: u32,
) -> Result<(), String> {
    terminate(&owned, None, &session_id, pid)
}

pub fn terminate(
    owned: &OwnedPids,
    viewer: Option<&str>,
    session_id: &str,
    pid: u32,
) -> Result<(), String> {
    let held = read_records(owned, viewer)
        .iter()
        .any(|r| r.live.pid == pid && r.live.session_id == session_id && !r.live.owned);
    if !held {
        // Already gone, which is what the caller wanted.
        return Ok(());
    }
    if sys::terminate(pid) {
        Ok(())
    } else {
        Err(format!("无法结束进程 {pid}。请在终端中退出该会话"))
    }
}

#[cfg(windows)]
mod sys {
    use std::ffi::c_void;

    type Handle = *mut c_void;

    const PROCESS_TERMINATE: u32 = 0x0001;
    const PROCESS_QUERY_LIMITED_INFORMATION: u32 = 0x1000;
    const STILL_ACTIVE: u32 = 259;

    #[repr(C)]
    #[derive(Default)]
    struct FileTime {
        low: u32,
        high: u32,
    }

    #[link(name = "kernel32")]
    extern "system" {
        fn OpenProcess(access: u32, inherit: i32, pid: u32) -> Handle;
        fn GetExitCodeProcess(process: Handle, code: *mut u32) -> i32;
        fn GetProcessTimes(
            process: Handle,
            creation: *mut FileTime,
            exit: *mut FileTime,
            kernel: *mut FileTime,
            user: *mut FileTime,
        ) -> i32;
        fn TerminateProcess(process: Handle, code: u32) -> i32;
        fn CloseHandle(handle: Handle) -> i32;
    }

    /// `started` is the creation time the CLI recorded (a FILETIME); when
    /// present it must match, so a reused process id does not count.
    pub fn is_running(pid: u32, started: Option<u64>) -> bool {
        // SAFETY: the handle is checked for null, used only while open, and closed.
        unsafe {
            let process = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, 0, pid);
            if process.is_null() {
                return false;
            }
            let mut code = 0u32;
            let mut running = GetExitCodeProcess(process, &mut code) != 0 && code == STILL_ACTIVE;
            if let (true, Some(expected)) = (running, started) {
                let mut times = <[FileTime; 4]>::default();
                let [creation, exit, kernel, user] = &mut times;
                if GetProcessTimes(process, creation, exit, kernel, user) != 0 {
                    let created = (u64::from(times[0].high) << 32) | u64::from(times[0].low);
                    running = created == expected;
                }
            }
            CloseHandle(process);
            running
        }
    }

    pub fn terminate(pid: u32) -> bool {
        // SAFETY: as above.
        unsafe {
            let process = OpenProcess(PROCESS_TERMINATE, 0, pid);
            if process.is_null() {
                return false;
            }
            let done = TerminateProcess(process, 1) != 0;
            CloseHandle(process);
            done
        }
    }
}

#[cfg(unix)]
mod sys {
    const SIGTERM: i32 = 15;

    extern "C" {
        fn kill(pid: i32, signal: i32) -> i32;
    }

    pub fn is_running(pid: u32, _started: Option<u64>) -> bool {
        // SAFETY: signal 0 only checks that the process exists.
        i32::try_from(pid).is_ok_and(|pid| unsafe { kill(pid, 0) } == 0)
    }

    pub fn terminate(pid: u32) -> bool {
        // SAFETY: plain libc call; the pid was validated against a session record.
        i32::try_from(pid).is_ok_and(|pid| unsafe { kill(pid, SIGTERM) } == 0)
    }
}

#[cfg(test)]
mod tests {
    use super::sys;

    #[test]
    fn own_process_is_running() {
        assert!(sys::is_running(std::process::id(), None));
    }

    #[cfg(windows)]
    #[test]
    fn reused_pid_is_not_the_recorded_process() {
        assert!(!sys::is_running(std::process::id(), Some(1)));
    }

    #[test]
    fn records_of_running_sessions_parse() {
        let owned = crate::claude::OwnedPids::default();
        let records = super::read_records(&owned, None);
        for record in records {
            assert!(!record.live.session_id.is_empty());
            assert!(!record.live.owned);
        }
    }
}
