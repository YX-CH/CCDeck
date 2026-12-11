//! What a connected remote device may do on this machine, and the commands
//! the window uses to manage remote connections.
//!
//! A remote device gets the same commands the local window invokes, by name,
//! and nothing else. Sessions are shared: a device watches the same process
//! as this window and as other devices do (see `claude.rs`), and a session
//! keeps running when the device's connection drops. Terminals are its own:
//! it cannot write to or close anyone else's, and they are closed when it is
//! gone for good.

use std::{
    collections::HashMap,
    path::PathBuf,
    sync::{Arc, Mutex},
};

use serde::{de::DeserializeOwned, Deserialize};
use serde_json::Value;
use tauri::{AppHandle, Emitter, Listener, Manager, State};

use crate::{
    claude, files, history, live, memory, pty,
    remote::{Backend, ConnectError, Remote, Status, Welcome},
};

/// Events of a terminal, forwarded to the device that opened it.
const TERMINAL_EVENTS: &[&str] = &["pty:data", "pty:exit"];
/// Events of a program a feature page started, forwarded the same way.
const EXEC_EVENTS: &[&str] = &["feature:exec", "feature:exec-exit"];

#[derive(Default)]
struct Owners {
    /// Terminal id to the device it runs for.
    ptys: HashMap<String, String>,
    /// Program id to the device whose feature page started it.
    execs: HashMap<String, String>,
}

struct AppBackend {
    app: AppHandle,
    owners: Mutex<Owners>,
}

/// A device watches sessions through one connection at a time. Naming the
/// connection keeps one that has just dropped from being confused with the
/// one that replaced it.
fn watcher(peer: &str, conn: u64) -> claude::Viewer {
    Some(format!("{peer}#{conn}"))
}

fn arg<T: DeserializeOwned>(args: &Value, key: &str) -> Result<T, String> {
    serde_json::from_value(args.get(key).cloned().unwrap_or(Value::Null))
        .map_err(|e| format!("invalid argument {key}: {e}"))
}

fn value<T: serde::Serialize>(result: T) -> Result<Value, String> {
    serde_json::to_value(result).map_err(|e| e.to_string())
}

impl AppBackend {
    fn owns_pty(&self, peer: &str, pty_id: &str) -> Result<(), String> {
        let owners = self.owners.lock().unwrap();
        match owners.ptys.get(pty_id) {
            Some(owner) if owner == peer => Ok(()),
            _ => Err("终端已关闭".to_string()),
        }
    }

    /// The device a program event belongs to, if a remote page started it.
    fn exec_owner(&self, event: &str, payload: &str) -> Option<String> {
        #[derive(Deserialize)]
        #[serde(rename_all = "camelCase")]
        struct Ids {
            exec_id: String,
        }
        let ids: Ids = serde_json::from_str(payload).ok()?;
        let mut owners = self.owners.lock().unwrap();
        if event == "feature:exec-exit" {
            owners.execs.remove(&ids.exec_id)
        } else {
            owners.execs.get(&ids.exec_id).cloned()
        }
    }

    /// The device a terminal event belongs to, if it is a remote one. An
    /// exit event ends the record of its terminal.
    fn owner_of(&self, event: &str, payload: &str) -> Option<String> {
        #[derive(Deserialize)]
        #[serde(rename_all = "camelCase")]
        struct Ids {
            pty_id: String,
        }
        let ids: Ids = serde_json::from_str(payload).ok()?;
        let mut owners = self.owners.lock().unwrap();
        if event == "pty:exit" {
            owners.ptys.remove(&ids.pty_id)
        } else {
            owners.ptys.get(&ids.pty_id).cloned()
        }
    }
}

impl Backend for AppBackend {
    fn call(&self, peer: &str, conn: u64, cmd: &str, args: Value) -> Result<Value, String> {
        let app = &self.app;
        let viewer = Some(peer);
        let watcher = || watcher(peer, conn);
        match cmd {
            "claude_start" => value(claude::start(app, arg(&args, "opts")?)?),
            "claude_attach" => {
                let id: String = arg(&args, "procId")?;
                claude::attach(app, &id, watcher(), arg(&args, "after")?)?;
                Ok(Value::Null)
            }
            // Only a process the device watches takes its input or its stop.
            "claude_send" => {
                let id: String = arg(&args, "procId")?;
                let line: String = arg(&args, "line")?;
                claude::send(app, &id, &watcher(), &line)?;
                Ok(Value::Null)
            }
            "claude_stop" => {
                let id: String = arg(&args, "procId")?;
                let force: Option<bool> = arg(&args, "force")?;
                claude::stop(app, &id, &watcher(), force == Some(true));
                Ok(Value::Null)
            }
            "pty_open" => {
                let opts: pty::OpenOpts = arg(&args, "opts")?;
                let id = opts.pty_id.clone();
                let taken = self.owners.lock().unwrap().ptys.contains_key(&id);
                if taken {
                    return Err("终端已存在".to_string());
                }
                self.owners
                    .lock()
                    .unwrap()
                    .ptys
                    .insert(id.clone(), peer.to_string());
                pty::open(app, opts, viewer).inspect_err(|_| {
                    self.owners.lock().unwrap().ptys.remove(&id);
                })?;
                Ok(Value::Null)
            }
            "pty_write" => {
                let id: String = arg(&args, "ptyId")?;
                let data: String = arg(&args, "data")?;
                self.owns_pty(peer, &id)?;
                pty::write(&app.state(), &id, &data)?;
                Ok(Value::Null)
            }
            "pty_resize" => {
                let id: String = arg(&args, "ptyId")?;
                if self.owns_pty(peer, &id).is_ok() {
                    pty::resize(&app.state(), &id, arg(&args, "cols")?, arg(&args, "rows")?);
                }
                Ok(Value::Null)
            }
            "pty_close" => {
                let id: String = arg(&args, "ptyId")?;
                if self.owns_pty(peer, &id).is_ok() {
                    pty::close(&app.state(), &id);
                }
                Ok(Value::Null)
            }
            "list_sessions" => value(history::list_sessions()),
            // What sessions here run with, shared with this device's own window.
            "prefs_load" => value(crate::prefs::load(&app, &app.state())),
            "prefs_remember_session" => {
                crate::prefs::remember_session(
                    &app,
                    &app.state(),
                    &arg::<String>(&args, "sessionId")?,
                    &args.get("prefs").cloned().unwrap_or(Value::Null),
                )?;
                Ok(Value::Null)
            }
            "prefs_remember_choice" => {
                crate::prefs::remember_choice(
                    &app,
                    &app.state(),
                    &args.get("choice").cloned().unwrap_or(Value::Null),
                )?;
                Ok(Value::Null)
            }
            "session_delete" => {
                let id: String = arg(&args, "sessionId")?;
                let owned = &app.state::<claude::OwnedPids>();
                if live::session_running(owned, viewer, &id) {
                    return Err("会话正在运行。停止后再删除".to_string());
                }
                history::delete_session(&id)?;
                Ok(Value::Null)
            }
            "project_remove" => {
                let cwd: String = arg(&args, "cwd")?;
                let owned = &app.state::<claude::OwnedPids>();
                value(history::remove_project(owned, viewer, &cwd)?)
            }
            "transcript_tail" => value(history::transcript_tail(
                arg(&args, "sessionId")?,
                arg(&args, "offset")?,
                arg(&args, "end")?,
            )?),
            "live_sessions" => value(live::sessions(&app.state(), viewer)),
            // The sessions run on this device's account, so its balance is
            // what a connected device shows. Reading only: the account stays here.
            "micu_status" => value(app.state::<crate::micu::Micu>().status()),
            "live_terminate" => {
                let session_id: String = arg(&args, "sessionId")?;
                live::terminate(&app.state(), viewer, &session_id, arg(&args, "pid")?)?;
                Ok(Value::Null)
            }
            "files_list" => value(files::files_list(arg(&args, "root")?, arg(&args, "rel")?)?),
            "files_open" => {
                files::files_open(app.clone(), arg(&args, "root")?, arg(&args, "rel")?)?;
                Ok(Value::Null)
            }
            "files_reveal" => {
                files::files_reveal(app.clone(), arg(&args, "root")?, arg(&args, "rel")?)?;
                Ok(Value::Null)
            }
            // Source control of a project here. Signing in to GitHub, making
            // repositories and releases stay with this device's own window.
            "git_status" => value(crate::git::git_status(arg(&args, "project")?)?),
            "git_init" => value(crate::git::git_init(arg(&args, "project")?)?),
            "git_diff" => value(crate::git::git_diff(
                arg(&args, "project")?,
                arg(&args, "path")?,
                arg(&args, "untracked")?,
            )?),
            "git_stage" => value(crate::git::git_stage(
                arg(&args, "project")?,
                arg(&args, "paths")?,
                arg(&args, "staged")?,
            )?),
            "git_commit" => value(crate::git::git_commit(
                arg(&args, "project")?,
                arg(&args, "message")?,
            )?),
            "git_set_identity" => value(crate::git::git_set_identity(
                arg(&args, "project")?,
                arg(&args, "name")?,
                arg(&args, "email")?,
            )?),
            "git_untrack_ai" => value(crate::git::git_untrack_ai(arg(&args, "project")?)?),
            "git_branches" => value(crate::git::git_branches(arg(&args, "project")?)?),
            "git_switch" => value(crate::git::git_switch(
                arg(&args, "project")?,
                arg(&args, "branch")?,
                arg(&args, "create")?,
            )?),
            "git_log" => value(crate::git::git_log(arg(&args, "project")?)?),
            // No sign-in window opens here for someone who is not at this screen.
            "git_push" => value(crate::git::push(&arg::<String>(&args, "project")?, false)?),
            "git_pull" => value(crate::git::pull(&arg::<String>(&args, "project")?, false)?),
            "skills_list" => value(crate::project::skills_list(arg(&args, "project")?)?),
            "skill_read" => value(crate::project::skill_read(
                arg(&args, "project")?,
                arg(&args, "id")?,
            )?),
            "mcp_list" => value(crate::project::mcp_list(arg(&args, "project")?)?),
            "mcp_save" => {
                crate::project::mcp_save(
                    arg(&args, "project")?,
                    arg(&args, "name")?,
                    arg(&args, "config")?,
                )?;
                Ok(Value::Null)
            }
            "mcp_delete" => {
                crate::project::mcp_delete(arg(&args, "project")?, arg(&args, "name")?)?;
                Ok(Value::Null)
            }
            "mcp_set_enabled" => {
                crate::project::mcp_set_enabled(
                    arg(&args, "project")?,
                    arg(&args, "name")?,
                    arg(&args, "enabled")?,
                )?;
                Ok(Value::Null)
            }
            // The files of a feature, so the device can show its page with its
            // programs and commands still running here.
            "feature_scan" => value(crate::features::feature_scan(arg(&args, "project")?)?),
            "feature_export" => value(crate::features::feature_export(
                arg(&args, "project")?,
                arg(&args, "id")?,
            )?),
            "feature_read_text" => value(crate::features::feature_read_text(arg(&args, "path")?)?),
            "feature_write_text" => {
                crate::features::feature_write_text(arg(&args, "path")?, arg(&args, "content")?)?;
                Ok(Value::Null)
            }
            "feature_list_dir" => value(crate::features::feature_list_dir(arg(&args, "path")?)?),
            "feature_open_path" => {
                crate::features::feature_open_path(arg(&args, "path")?)?;
                Ok(Value::Null)
            }
            "feature_exec" => {
                let opts: crate::features::ExecRequest = arg(&args, "opts")?;
                let exec_id = opts.exec_id.clone();
                self.owners
                    .lock()
                    .unwrap()
                    .execs
                    .insert(exec_id.clone(), peer.to_string());
                if let Err(error) =
                    crate::features::feature_exec(app.clone(), app.state(), opts)
                {
                    self.owners.lock().unwrap().execs.remove(&exec_id);
                    return Err(error);
                }
                Ok(Value::Null)
            }
            "feature_exec_kill" => {
                let exec_id: String = arg(&args, "execId")?;
                if self
                    .owners
                    .lock()
                    .unwrap()
                    .execs
                    .get(&exec_id)
                    .is_some_and(|owner| owner == peer)
                {
                    crate::features::feature_exec_kill(app.state(), exec_id);
                }
                Ok(Value::Null)
            }
            "memory_list" => value(memory::memory_list(
                arg(&args, "sessionId")?,
                arg(&args, "cwd")?,
            )?),
            "memory_read" => value(memory::memory_read(
                arg(&args, "sessionId")?,
                arg(&args, "cwd")?,
                arg(&args, "id")?,
            )?),
            "memory_write" => value(memory::memory_write(
                arg(&args, "sessionId")?,
                arg(&args, "cwd")?,
                arg(&args, "id")?,
                arg(&args, "content")?,
            )?),
            "memory_delete" => value(memory::memory_delete(
                arg(&args, "sessionId")?,
                arg(&args, "cwd")?,
                arg(&args, "id")?,
            )?),
            _ => Err(format!("不支持的远程命令：{cmd}")),
        }
    }

    fn away(&self, peer: &str, conn: u64) {
        let gone = watcher(peer, conn);
        claude::detach_all(&self.app, |viewer| *viewer == gone, false);
    }

    fn release(&self, peer: &str) {
        let prefix = format!("{peer}#");
        let of_peer =
            |viewer: &claude::Viewer| viewer.as_ref().is_some_and(|v| v.starts_with(&prefix));
        claude::detach_all(&self.app, of_peer, true);
        let ptys: Vec<String> = {
            let owners = self.owners.lock().unwrap();
            owners
                .ptys
                .iter()
                .filter(|(_, owner)| *owner == peer)
                .map(|(id, _)| id.clone())
                .collect()
        };
        // Their exit events end the ownership records.
        for id in ptys {
            pty::close(&self.app.state(), &id);
        }
    }

    fn emit(&self, event: &str, payload: Value) {
        let _ = self.app.emit(event, payload);
    }
}

/// Where this device's identity and paired devices are stored.
pub fn data_dir(app: &AppHandle) -> PathBuf {
    // Lets a second instance run beside the first, as another device.
    if let Some(dir) = std::env::var_os("CCDECK_DATA_DIR").filter(|dir| !dir.is_empty()) {
        return PathBuf::from(dir);
    }
    app.path()
        .app_data_dir()
        .unwrap_or_else(|_| PathBuf::from("."))
}

/// Sets up remote connections for the app and starts accepting them if enabled.
pub fn init(app: &AppHandle) {
    let backend = Arc::new(AppBackend {
        app: app.clone(),
        owners: Mutex::default(),
    });
    let remote = Remote::new(backend.clone(), data_dir(app));
    app.manage(remote.clone());

    claude::init(app);
    {
        let remote = remote.clone();
        app.state::<claude::Sessions>()
            .set_remote(move |viewer, event, payload| {
                let peer = viewer.split_once('#').map_or(viewer, |(peer, _)| peer);
                remote.push_event(peer, event, payload);
            });
    }
    for &event in TERMINAL_EVENTS {
        let (backend, remote) = (backend.clone(), remote.clone());
        app.listen_any(event, move |e| {
            if let Some(peer) = backend.owner_of(event, e.payload()) {
                remote.push_event(&peer, event, e.payload());
            }
        });
    }
    for &event in EXEC_EVENTS {
        let (backend, remote) = (backend.clone(), remote.clone());
        app.listen_any(event, move |e| {
            if let Some(peer) = backend.exec_owner(event, e.payload()) {
                remote.push_event(&peer, event, e.payload());
            }
        });
    }
    tauri::async_runtime::spawn(async move { remote.start().await });
}

#[tauri::command]
pub fn remote_status(remote: State<'_, Remote>) -> Status {
    remote.status()
}

#[tauri::command]
pub async fn remote_set_enabled(remote: State<'_, Remote>, enabled: bool) -> Result<(), String> {
    remote.set_enabled(enabled).await
}

#[tauri::command]
pub fn remote_set_pairing(remote: State<'_, Remote>, open: bool) {
    remote.set_pairing(open);
}

#[tauri::command]
pub fn remote_answer(remote: State<'_, Remote>, id: String, allow: bool) {
    remote.answer(&id, allow);
}

#[tauri::command]
pub fn remote_forget(remote: State<'_, Remote>, id: String) {
    remote.forget(&id);
}

#[tauri::command]
pub fn remote_forget_host(remote: State<'_, Remote>, id: String) {
    remote.forget_host(&id);
}

#[tauri::command]
pub async fn remote_connect(
    remote: State<'_, Remote>,
    id: String,
) -> Result<Welcome, ConnectError> {
    remote.connect(&id).await
}

#[tauri::command]
pub async fn remote_disconnect(remote: State<'_, Remote>) -> Result<(), String> {
    remote.leave().await;
    Ok(())
}

#[tauri::command]
pub async fn remote_login(remote: State<'_, Remote>) -> Result<(), String> {
    remote.login_start().await
}

#[tauri::command]
pub fn remote_login_cancel(remote: State<'_, Remote>) {
    remote.login_cancel();
}

#[tauri::command]
pub async fn remote_logout(remote: State<'_, Remote>) -> Result<(), String> {
    remote.logout().await;
    Ok(())
}

/// Re-reads the account's device list.
#[tauri::command]
pub async fn remote_sync(remote: State<'_, Remote>) -> Result<(), String> {
    remote.sync_account().await;
    Ok(())
}

/// The window is in front again: makes sure the connection to the remote
/// device is still there, and starts restoring it if not.
#[tauri::command]
pub async fn remote_wake(remote: State<'_, Remote>) -> Result<(), String> {
    remote.wake().await;
    Ok(())
}

/// Lets devices on the same network reach this one without a relay.
#[tauri::command]
pub async fn remote_open_firewall(remote: State<'_, Remote>) -> Result<(), String> {
    remote.open_firewall().await
}

/// Runs one of the window's commands on the connected host instead of here.
#[tauri::command]
pub async fn remote_call(
    remote: State<'_, Remote>,
    cmd: String,
    args: Value,
) -> Result<Value, String> {
    remote.call(&cmd, args).await
}
