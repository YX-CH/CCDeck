//! Embedded terminal: runs the interactive `claude` TUI inside a pseudo-terminal
//! for the slash commands that only work there.

use std::{
    collections::HashMap,
    io::{Read, Write},
    sync::Mutex,
    thread,
};

use base64::{engine::general_purpose::STANDARD, Engine};
use portable_pty::{native_pty_system, ChildKiller, CommandBuilder, MasterPty, PtySize};
use serde::{Deserialize, Serialize};
use tauri::{AppHandle, Emitter, Manager, State};

use crate::claude::{session_args, OwnedPids, NESTED_SESSION_ENV};

struct Pty {
    master: Box<dyn MasterPty + Send>,
    writer: Box<dyn Write + Send>,
    killer: Box<dyn ChildKiller + Send + Sync>,
}

#[derive(Default)]
pub struct Ptys(Mutex<HashMap<String, Pty>>);

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct OpenOpts {
    pub pty_id: String,
    cwd: String,
    /// The session of the `claude` TUI to open; absent for a plain shell.
    #[serde(default)]
    session_id: Option<String>,
    /// Typed into the TUI as its first prompt, e.g. "/doctor".
    #[serde(default)]
    initial_input: Option<String>,
    /// A program to run instead of `claude`, e.g. the project's shell.
    #[serde(default)]
    program: Option<String>,
    #[serde(default)]
    args: Vec<String>,
    cols: u16,
    rows: u16,
}

/// The user's shell: PowerShell on Windows, `$SHELL` elsewhere.
fn shell() -> (String, Vec<String>) {
    if cfg!(windows) {
        ("powershell.exe".to_string(), vec!["-NoLogo".to_string()])
    } else {
        (
            std::env::var("SHELL").unwrap_or_else(|_| "/bin/sh".to_string()),
            Vec::new(),
        )
    }
}

#[derive(Serialize, Clone)]
#[serde(rename_all = "camelCase")]
struct DataEvent {
    pty_id: String,
    /// Base64, because a read can end in the middle of a UTF-8 sequence.
    data: String,
}

#[derive(Serialize, Clone)]
#[serde(rename_all = "camelCase")]
struct ExitEvent {
    pty_id: String,
}

fn size(cols: u16, rows: u16) -> PtySize {
    PtySize {
        rows: rows.max(2),
        cols: cols.max(2),
        pixel_width: 0,
        pixel_height: 0,
    }
}

#[tauri::command]
pub fn pty_open(app: AppHandle, opts: OpenOpts) -> Result<(), String> {
    open(&app, opts, None)
}

/// Opens a terminal for `owner`: this window, or a remote device.
pub fn open(app: &AppHandle, opts: OpenOpts, owner: Option<&str>) -> Result<(), String> {
    let app = app.clone();
    let ptys = app.state::<Ptys>();
    let pair = native_pty_system()
        .openpty(size(opts.cols, opts.rows))
        .map_err(|e| e.to_string())?;

    let mut cmd = match (&opts.program, &opts.session_id) {
        (Some(program), _) => {
            let mut cmd = CommandBuilder::new(program);
            cmd.args(&opts.args);
            cmd
        }
        (None, Some(session_id)) => {
            let mut cmd = CommandBuilder::new(crate::settings::claude_program(&app));
            cmd.args(session_args(session_id));
            if let Some(input) = opts.initial_input.filter(|s| !s.is_empty()) {
                cmd.arg(input);
            }
            cmd
        }
        (None, None) => {
            let (program, args) = shell();
            let mut cmd = CommandBuilder::new(program);
            cmd.args(args);
            cmd
        }
    };
    cmd.cwd(&opts.cwd);
    for name in NESTED_SESSION_ENV {
        cmd.env_remove(name);
    }

    let mut child = pair
        .slave
        .spawn_command(cmd)
        .map_err(|e| format!("无法在终端中启动 claude：{e}"))?;
    drop(pair.slave);
    if let Some(pid) = child.process_id() {
        app.state::<OwnedPids>().add(pid, owner);
    }

    let mut reader = pair.master.try_clone_reader().map_err(|e| e.to_string())?;
    let writer = pair.master.take_writer().map_err(|e| e.to_string())?;

    ptys.0.lock().unwrap().insert(
        opts.pty_id.clone(),
        Pty {
            master: pair.master,
            writer,
            killer: child.clone_killer(),
        },
    );

    {
        let app = app.clone();
        let pty_id = opts.pty_id.clone();
        thread::spawn(move || {
            let mut buf = [0u8; 8192];
            loop {
                match reader.read(&mut buf) {
                    Ok(0) | Err(_) => break,
                    Ok(n) => {
                        let _ = app.emit(
                            "pty:data",
                            DataEvent {
                                pty_id: pty_id.clone(),
                                data: STANDARD.encode(&buf[..n]),
                            },
                        );
                    }
                }
            }
        });
    }

    let pty_id = opts.pty_id;
    thread::spawn(move || {
        let _ = child.wait();
        // Dropping the master is what ends the reader thread on Windows.
        app.state::<Ptys>().0.lock().unwrap().remove(&pty_id);
        let _ = app.emit("pty:exit", ExitEvent { pty_id });
    });

    Ok(())
}

#[tauri::command]
pub fn pty_write(ptys: State<'_, Ptys>, pty_id: String, data: String) -> Result<(), String> {
    write(&ptys, &pty_id, &data)
}

pub fn write(ptys: &Ptys, pty_id: &str, data: &str) -> Result<(), String> {
    let mut map = ptys.0.lock().unwrap();
    let pty = map.get_mut(pty_id).ok_or("终端已关闭")?;
    pty.writer
        .write_all(data.as_bytes())
        .and_then(|_| pty.writer.flush())
        .map_err(|e| e.to_string())
}

#[tauri::command]
pub fn pty_resize(ptys: State<'_, Ptys>, pty_id: String, cols: u16, rows: u16) {
    resize(&ptys, &pty_id, cols, rows);
}

pub fn resize(ptys: &Ptys, pty_id: &str, cols: u16, rows: u16) {
    if let Some(pty) = ptys.0.lock().unwrap().get(pty_id) {
        let _ = pty.master.resize(size(cols, rows));
    }
}

#[tauri::command]
pub fn pty_close(ptys: State<'_, Ptys>, pty_id: String) {
    close(&ptys, &pty_id);
}

pub fn close(ptys: &Ptys, pty_id: &str) {
    // The waiter thread removes the entry and emits pty:exit once the child is gone.
    if let Some(pty) = ptys.0.lock().unwrap().get_mut(pty_id) {
        let _ = pty.killer.kill();
    }
}
