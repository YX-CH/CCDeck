//! The terminal's commands on a phone, where there is no pseudo-terminal and
//! no `claude` to run in one. The phone's window never calls these for itself:
//! its terminal view runs on the device it is connected to.

use serde::Deserialize;
use tauri::AppHandle;

const UNSUPPORTED: &str = "此设备不支持终端";

#[derive(Default)]
pub struct Ptys;

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct OpenOpts {
    pub pty_id: String,
}

#[tauri::command]
pub fn pty_open(app: AppHandle, opts: OpenOpts) -> Result<(), String> {
    open(&app, opts, None)
}

pub fn open(_app: &AppHandle, _opts: OpenOpts, _owner: Option<&str>) -> Result<(), String> {
    Err(UNSUPPORTED.to_string())
}

#[tauri::command]
pub fn pty_write(pty_id: String, data: String) -> Result<(), String> {
    write(&Ptys, &pty_id, &data)
}

pub fn write(_ptys: &Ptys, _pty_id: &str, _data: &str) -> Result<(), String> {
    Err(UNSUPPORTED.to_string())
}

#[tauri::command]
pub fn pty_resize(pty_id: String, cols: u16, rows: u16) {
    resize(&Ptys, &pty_id, cols, rows);
}

pub fn resize(_ptys: &Ptys, _pty_id: &str, _cols: u16, _rows: u16) {}

#[tauri::command]
pub fn pty_close(pty_id: String) {
    close(&Ptys, &pty_id);
}

pub fn close(_ptys: &Ptys, _pty_id: &str) {}
