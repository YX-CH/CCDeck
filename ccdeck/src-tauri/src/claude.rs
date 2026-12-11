//! Runs `claude` in stream-json mode and relays its stdin/stdout to whoever is
//! watching the session.
//!
//! A process belongs to this app, not to the window or device that started it.
//! There is one per session; opening the session anywhere else attaches to it.
//! Every line it prints is numbered and kept, so a viewer that attaches late,
//! or returns after losing its connection, is sent what it missed and ends up
//! with the same conversation as everyone else. A process outlives its
//! viewers for as long as its turn runs.
//!
//! This layer is a transport: every stdout line is forwarded verbatim and
//! every line a viewer sends is written to stdin. The protocol (messages,
//! control requests, permission prompts) is handled in TypeScript. Only a
//! line's `type` is looked at here, to know where a turn starts and ends.

use std::{
    collections::{HashMap, HashSet, VecDeque},
    fs,
    io::{BufRead, BufReader, Write},
    process::{Child, ChildStdin, Command, Stdio},
    sync::{
        atomic::{AtomicU64, Ordering},
        Arc, Mutex, OnceLock,
    },
    thread,
    time::{Duration, Instant, SystemTime, UNIX_EPOCH},
};

use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use tauri::{AppHandle, Emitter, Manager};

use crate::history;

/// Variables the CLI sets for its own child processes. If the app itself was
/// launched from inside a Claude Code session, they must not leak into the
/// sessions it starts.
pub const NESTED_SESSION_ENV: &[&str] = &[
    "CLAUDECODE",
    "CLAUDE_PID",
    "CLAUDE_EFFORT",
    "CLAUDE_CODE_CHILD_SESSION",
    "CLAUDE_CODE_CHILD_NOTES_DIR",
    "CLAUDE_CODE_ENTRYPOINT",
    "CLAUDE_CODE_MESSAGING_SOCKET",
    "CLAUDE_CODE_MESSAGING_TOKEN",
    "CLAUDE_CODE_SESSION_ATTENDED",
    "CLAUDE_CODE_SESSION_ID",
];

/// How often processes nobody is watching are looked at.
const REAP_INTERVAL: Duration = Duration::from_secs(15);
/// How long a process nobody is watching is kept once its turn has ended.
const UNWATCHED_IDLE: Duration = Duration::from_secs(60);
/// Kept output beyond this is dropped at the start of the next turn; by then
/// the stored transcript holds all of it.
const LOG_REBASE_BYTES: usize = 8 * 1024 * 1024;
/// Lines sent to a viewer catching up, per event.
const REPLAY_CHUNK_BYTES: usize = 512 * 1024;

const NOT_RUNNING: &str = "会话进程未在运行";

/// Who watches a process: this window (`None`) or a remote device, by id.
pub type Viewer = Option<String>;

/// Sends an event to a remote device: its id, the event's name, the payload as JSON.
type RemoteSink = Box<dyn Fn(&str, &str, &str) + Send + Sync>;

struct Line {
    seq: u64,
    text: String,
    /// Partial output of a message still being generated; dropped once the
    /// whole message has arrived.
    partial: bool,
}

struct Proc {
    session_id: String,
    stdin: ChildStdin,
    child: Arc<Mutex<Child>>,
    viewers: HashSet<Viewer>,
    /// What the process has printed since `base`, oldest first.
    log: VecDeque<Line>,
    log_bytes: usize,
    last_seq: u64,
    /// Length of the stored transcript when `log` begins: the transcript up
    /// to here followed by `log` is the whole conversation.
    base: u64,
    /// A turn is in progress, or waiting for an answer.
    turn_open: bool,
    last_activity: Instant,
}

#[derive(Default)]
pub struct Sessions {
    procs: Mutex<HashMap<String, Proc>>,
    remote: OnceLock<RemoteSink>,
}

/// Who a `claude` process of this app was started for.
enum Owner {
    /// A stream-json process: shared by every window and device.
    Shared,
    /// An embedded terminal: only its viewer can use it.
    Viewer(Viewer),
}

/// Process ids of every `claude` this app has started, stream-json or terminal.
/// Never pruned: a process that is shutting down must not be mistaken for one
/// started elsewhere.
#[derive(Default)]
pub struct OwnedPids(Mutex<HashMap<u32, Owner>>);

impl OwnedPids {
    /// Records an embedded terminal started for `viewer`.
    pub fn add(&self, pid: u32, viewer: Option<&str>) {
        let owner = Owner::Viewer(viewer.map(str::to_string));
        self.0.lock().unwrap().insert(pid, owner);
    }

    fn add_shared(&self, pid: u32) {
        self.0.lock().unwrap().insert(pid, Owner::Shared);
    }

    /// Whether `pid` is a terminal this app runs for someone other than
    /// `viewer`: a remote device, or, as a remote device sees it, anyone else.
    pub fn held_remotely(&self, pid: u32, viewer: Option<&str>) -> bool {
        match self.0.lock().unwrap().get(&pid) {
            Some(Owner::Viewer(owner)) => owner.as_deref() != viewer,
            _ => false,
        }
    }

    /// Whether `pid` was started by this app and `viewer` can use it.
    pub fn owned_by(&self, pid: u32, viewer: Option<&str>) -> bool {
        match self.0.lock().unwrap().get(&pid) {
            Some(Owner::Shared) => true,
            Some(Owner::Viewer(owner)) => owner.as_deref() == viewer,
            None => false,
        }
    }
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct StartOpts {
    cwd: String,
    session_id: String,
    model: Option<String>,
    permission_mode: Option<String>,
    effort: Option<String>,
}

/// The process that holds a session, as `start` found or started it.
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Started {
    proc_id: String,
    /// Length of the stored transcript that precedes the process's kept output.
    base: u64,
    /// Started by this call, with the options it was given; otherwise the
    /// process was already running with options of its own.
    fresh: bool,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct LineEvent<'a> {
    proc_id: &'a str,
    seq: u64,
    line: &'a str,
}

/// Output a viewer missed, in order. `done` marks the last of it.
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct ReplayEvent<'a> {
    proc_id: &'a str,
    lines: Vec<(u64, &'a str)>,
    done: bool,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct ExitEvent<'a> {
    proc_id: &'a str,
    code: Option<i32>,
    /// Ended on purpose: handed to a terminal, or closed by the last one watching.
    stopped: bool,
}

/// The one field of a line this layer reads.
#[derive(Deserialize)]
struct Kind<'a> {
    #[serde(rename = "type", borrow)]
    kind: Option<&'a str>,
}

fn kind_of(line: &str) -> &str {
    serde_json::from_str::<Kind>(line)
        .ok()
        .and_then(|k| k.kind)
        .unwrap_or_default()
}

impl Sessions {
    /// Sets how events reach remote devices.
    pub fn set_remote(&self, sink: impl Fn(&str, &str, &str) + Send + Sync + 'static) {
        let _ = self.remote.set(Box::new(sink));
    }

    fn deliver<'a, T: Serialize>(
        &self,
        app: &AppHandle,
        viewers: impl IntoIterator<Item = &'a Viewer>,
        event: &str,
        payload: &T,
    ) {
        let mut json = None;
        for viewer in viewers {
            match viewer {
                None => {
                    let _ = app.emit(event, payload);
                }
                Some(peer) => {
                    let json = json.get_or_insert_with(|| serde_json::to_string(payload));
                    if let (Ok(json), Some(sink)) = (json.as_ref(), self.remote.get()) {
                        sink(peer, event, json);
                    }
                }
            }
        }
    }
}

impl Proc {
    /// Keeps a line and sends it to everyone watching.
    fn publish(&mut self, app: &AppHandle, sessions: &Sessions, proc_id: &str, text: String) {
        let kind = kind_of(&text);
        match kind {
            "result" => self.turn_open = false,
            "assistant" | "user" | "stream_event" => self.turn_open = true,
            _ => {}
        }
        // A finished message replaces the partial output that led up to it.
        if matches!(kind, "assistant" | "result") {
            self.log.retain(|line| !line.partial);
            self.log_bytes = self.log.iter().map(|line| line.text.len()).sum();
        }
        let partial = kind == "stream_event";
        self.last_seq += 1;
        self.last_activity = Instant::now();
        let event = LineEvent {
            proc_id,
            seq: self.last_seq,
            line: &text,
        };
        sessions.deliver(app, &self.viewers, "claude:line", &event);
        self.log_bytes += text.len();
        self.log.push_back(Line {
            seq: self.last_seq,
            text,
            partial,
        });
    }

    fn kill(self) {
        // Dropping stdin asks the CLI to exit; kill covers a turn in progress.
        let _ = self.child.lock().unwrap().kill();
    }
}

fn transcript_len(session_id: &str) -> u64 {
    history::find_session_file(session_id)
        .and_then(|path| fs::metadata(path).ok())
        .map_or(0, |meta| meta.len())
}

/// An id no other process of this or an earlier run of the app has had, so a
/// viewer returning after a restart cannot mistake one process for another.
fn new_proc_id() -> String {
    static NEXT: AtomicU64 = AtomicU64::new(1);
    let ms = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map_or(0, |d| d.as_millis());
    format!("{ms:x}-{}", NEXT.fetch_add(1, Ordering::Relaxed))
}

/// `--resume` for a session that already has a transcript, `--session-id` for a new one.
pub fn session_args(session_id: &str) -> [String; 2] {
    let flag = if history::find_session_file(session_id).is_some() {
        "--resume"
    } else {
        "--session-id"
    };
    [flag.to_string(), session_id.to_string()]
}

/// Starts the watch that stops processes whose turn has ended with nobody
/// left watching them.
pub fn init(app: &AppHandle) {
    let app = app.clone();
    thread::spawn(move || loop {
        thread::sleep(REAP_INTERVAL);
        let sessions = app.state::<Sessions>();
        let mut procs = sessions.procs.lock().unwrap();
        let idle: Vec<String> = procs
            .iter()
            .filter(|(_, proc)| {
                proc.viewers.is_empty()
                    && !proc.turn_open
                    && proc.last_activity.elapsed() >= UNWATCHED_IDLE
            })
            .map(|(id, _)| id.clone())
            .collect();
        for id in idle {
            if let Some(proc) = procs.remove(&id) {
                proc.kill();
            }
        }
    });
}

#[tauri::command]
pub fn claude_start(app: AppHandle, opts: StartOpts) -> Result<Started, String> {
    start(&app, opts)
}

/// The process holding the session: the one already running, or a new one.
/// Nobody is sent its output until they `attach`.
pub fn start(app: &AppHandle, opts: StartOpts) -> Result<Started, String> {
    let app = app.clone();
    let sessions = app.state::<Sessions>();
    // Held until the process is recorded, so a session is never started twice.
    let mut procs = sessions.procs.lock().unwrap();
    let running = procs
        .iter()
        .find(|(_, proc)| proc.session_id == opts.session_id);
    if let Some((id, proc)) = running {
        return Ok(Started {
            proc_id: id.clone(),
            base: proc.base,
            fresh: false,
        });
    }

    let base = transcript_len(&opts.session_id);
    let mut cmd = Command::new(crate::settings::claude_program(&app));
    cmd.args([
        "-p",
        "--input-format",
        "stream-json",
        "--output-format",
        "stream-json",
        "--verbose",
        "--include-partial-messages",
        "--replay-user-messages",
        "--permission-prompt-tool",
        "stdio",
    ]);
    cmd.args(session_args(&opts.session_id));
    if let Some(model) = opts.model.filter(|m| !m.is_empty()) {
        cmd.args(["--model", &model]);
    }
    if let Some(mode) = opts.permission_mode.filter(|m| !m.is_empty()) {
        cmd.args(["--permission-mode", &mode]);
    }
    if let Some(effort) = opts.effort.filter(|e| !e.is_empty()) {
        cmd.args(["--effort", &effort]);
    }
    cmd.current_dir(&opts.cwd)
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    for name in NESTED_SESSION_ENV {
        cmd.env_remove(name);
    }
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        const CREATE_NO_WINDOW: u32 = 0x0800_0000;
        cmd.creation_flags(CREATE_NO_WINDOW);
    }

    let mut child = cmd
        .spawn()
        .map_err(|e| format!("无法启动 claude。在全局设置中指定 claude 路径：{e}"))?;
    app.state::<OwnedPids>().add_shared(child.id());
    let stdin = child.stdin.take().ok_or("claude stdin unavailable")?;
    let stdout = child.stdout.take().ok_or("claude stdout unavailable")?;
    let stderr = child.stderr.take().ok_or("claude stderr unavailable")?;
    let child = Arc::new(Mutex::new(child));

    let proc_id = new_proc_id();
    procs.insert(
        proc_id.clone(),
        Proc {
            session_id: opts.session_id,
            stdin,
            child: child.clone(),
            viewers: HashSet::new(),
            log: VecDeque::new(),
            log_bytes: 0,
            last_seq: 0,
            base,
            turn_open: false,
            last_activity: Instant::now(),
        },
    );
    drop(procs);

    {
        let app = app.clone();
        let proc_id = proc_id.clone();
        thread::spawn(move || {
            for line in BufReader::new(stderr).lines().map_while(Result::ok) {
                let sessions = app.state::<Sessions>();
                let procs = sessions.procs.lock().unwrap();
                if let Some(proc) = procs.get(&proc_id) {
                    let event = json!({ "procId": proc_id, "line": line });
                    sessions.deliver(&app, &proc.viewers, "claude:stderr", &event);
                }
            }
        });
    }

    let reader_id = proc_id.clone();
    thread::spawn(move || {
        let proc_id = reader_id;
        for line in BufReader::new(stdout).lines().map_while(Result::ok) {
            if line.is_empty() {
                continue;
            }
            let sessions = app.state::<Sessions>();
            let mut procs = sessions.procs.lock().unwrap();
            // A process ended on purpose is gone from the map: what it still
            // prints is of no interest.
            if let Some(proc) = procs.get_mut(&proc_id) {
                proc.publish(&app, &sessions, &proc_id, line);
            }
        }
        // stdout closed: the process is exiting. Poll instead of blocking in
        // wait() so a stop can still take the lock to kill a hung process.
        let code = loop {
            match child.lock().unwrap().try_wait() {
                Ok(Some(status)) => break status.code(),
                Ok(None) => {}
                Err(_) => break None,
            }
            thread::sleep(Duration::from_millis(50));
        };
        let sessions = app.state::<Sessions>();
        let ended = sessions.procs.lock().unwrap().remove(&proc_id);
        if let Some(proc) = ended {
            let event = ExitEvent {
                proc_id: &proc_id,
                code,
                stopped: false,
            };
            sessions.deliver(&app, &proc.viewers, "claude:exit", &event);
        }
    });

    Ok(Started {
        proc_id,
        base,
        fresh: true,
    })
}

#[tauri::command]
pub fn claude_attach(app: AppHandle, proc_id: String, after: u64) -> Result<(), String> {
    attach(&app, &proc_id, None, after)
}

/// Starts sending `viewer` the process's output, beginning with what it
/// printed after line `after` (0 for everything kept).
pub fn attach(app: &AppHandle, proc_id: &str, viewer: Viewer, after: u64) -> Result<(), String> {
    let sessions = app.state::<Sessions>();
    let mut procs = sessions.procs.lock().unwrap();
    let proc = procs.get_mut(proc_id).ok_or(NOT_RUNNING)?;
    // Sent under the lock: nothing the process prints meanwhile can overtake it.
    let missed: Vec<&Line> = proc.log.iter().filter(|line| line.seq > after).collect();
    let mut rest = missed.as_slice();
    loop {
        let mut bytes = 0;
        let count = rest
            .iter()
            .take_while(|line| {
                let fits = bytes == 0 || bytes + line.text.len() <= REPLAY_CHUNK_BYTES;
                bytes += line.text.len();
                fits
            })
            .count();
        let (chunk, tail) = rest.split_at(count);
        rest = tail;
        let event = ReplayEvent {
            proc_id,
            lines: chunk
                .iter()
                .map(|line| (line.seq, line.text.as_str()))
                .collect(),
            done: rest.is_empty(),
        };
        sessions.deliver(app, [&viewer], "claude:replay", &event);
        if rest.is_empty() {
            break;
        }
    }
    proc.viewers.insert(viewer);
    Ok(())
}

/// Writes one JSON line to the process's stdin.
#[tauri::command]
pub fn claude_send(app: AppHandle, proc_id: String, line: String) -> Result<(), String> {
    send(&app, &proc_id, &None, &line)
}

pub fn send(app: &AppHandle, proc_id: &str, viewer: &Viewer, line: &str) -> Result<(), String> {
    let sessions = app.state::<Sessions>();
    let mut procs = sessions.procs.lock().unwrap();
    let proc = procs
        .get_mut(proc_id)
        .filter(|proc| proc.viewers.contains(viewer))
        .ok_or(NOT_RUNNING)?;
    let message: Value = serde_json::from_str(line).unwrap_or(Value::Null);
    let kind = message["type"].as_str().unwrap_or_default();
    if kind == "user" {
        // Between turns the transcript is complete, so the kept output can
        // start over from here.
        if !proc.turn_open && proc.log_bytes > LOG_REBASE_BYTES {
            proc.base = transcript_len(&proc.session_id);
            proc.log.clear();
            proc.log_bytes = 0;
        }
        proc.turn_open = true;
    }
    proc.stdin
        .write_all(line.as_bytes())
        .and_then(|_| proc.stdin.write_all(b"\n"))
        .and_then(|_| proc.stdin.flush())
        .map_err(|e| e.to_string())?;
    proc.last_activity = Instant::now();
    // The CLI does not say that a prompt was answered. The others watching
    // are told the way it tells them a prompt was withdrawn.
    if let ("control_response", Some(request_id)) =
        (kind, message["response"]["request_id"].as_str())
    {
        let cancel = json!({ "type": "control_cancel_request", "request_id": request_id });
        proc.publish(app, &sessions, proc_id, cancel.to_string());
    }
    Ok(())
}

#[tauri::command]
pub fn claude_stop(app: AppHandle, proc_id: String, force: Option<bool>) {
    stop(&app, &proc_id, &None, force == Some(true));
}

/// `viewer` is done with the process. It ends if nobody else is watching, or
/// for everyone with `force`: the session is about to be held by a terminal.
pub fn stop(app: &AppHandle, proc_id: &str, viewer: &Viewer, force: bool) {
    let sessions = app.state::<Sessions>();
    let mut procs = sessions.procs.lock().unwrap();
    let Some(proc) = procs.get_mut(proc_id) else {
        return;
    };
    if !proc.viewers.remove(viewer) {
        return;
    }
    if force || proc.viewers.is_empty() {
        end(app, &sessions, &mut procs, proc_id);
    }
}

/// Ends a process on purpose and tells whoever still watches it.
fn end(app: &AppHandle, sessions: &Sessions, procs: &mut HashMap<String, Proc>, proc_id: &str) {
    let Some(proc) = procs.remove(proc_id) else {
        return;
    };
    let event = ExitEvent {
        proc_id,
        code: None,
        stopped: true,
    };
    sessions.deliver(app, &proc.viewers, "claude:exit", &event);
    proc.kill();
}

/// The viewers picked by `gone` no longer watch anything: a connection
/// dropped, or a device left. With `stop_unwatched` the processes they were
/// the last to watch end now; otherwise they finish their turn first.
pub fn detach_all(app: &AppHandle, gone: impl Fn(&Viewer) -> bool, stop_unwatched: bool) {
    let sessions = app.state::<Sessions>();
    let mut procs = sessions.procs.lock().unwrap();
    let unwatched: Vec<String> = procs
        .iter_mut()
        .filter_map(|(id, proc)| {
            let before = proc.viewers.len();
            proc.viewers.retain(|viewer| !gone(viewer));
            (proc.viewers.len() < before && proc.viewers.is_empty()).then(|| id.clone())
        })
        .collect();
    if stop_unwatched {
        for id in unwatched {
            end(app, &sessions, &mut procs, &id);
        }
    }
}
