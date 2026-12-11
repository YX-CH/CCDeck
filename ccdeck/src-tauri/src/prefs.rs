//! The model, permission mode and effort chosen for sessions, kept by the
//! device the sessions run on. Its own window and every device connected to
//! it read and write the same record, so a session opened from a phone runs
//! with what was picked for it at the desk.

use std::{fs, path::PathBuf, sync::Mutex};

use serde_json::{json, Map, Value};
use tauri::{AppHandle, Manager, State};

/// Sessions remembered beyond this many are forgotten, least recently used first.
const MAX_SESSIONS: usize = 300;
const FIELDS: [&str; 3] = ["model", "permissionMode", "effort"];

#[derive(Default)]
pub struct Prefs(Mutex<()>);

fn file(app: &AppHandle) -> Result<PathBuf, String> {
    let dir = app
        .path()
        .app_data_dir()
        .map_err(|e| format!("找不到应用数据目录：{e}"))?;
    fs::create_dir_all(&dir).map_err(|e| format!("无法创建应用数据目录：{e}"))?;
    Ok(dir.join("session-prefs.json"))
}

fn empty() -> Value {
    json!({ "last": {}, "sessions": {} })
}

fn read(app: &AppHandle) -> Value {
    let Ok(path) = file(app) else {
        return empty();
    };
    let mut value = fs::read_to_string(path)
        .ok()
        .and_then(|text| serde_json::from_str::<Value>(&text).ok())
        .filter(Value::is_object)
        .unwrap_or_else(empty);
    for key in ["last", "sessions"] {
        if !value.get(key).is_some_and(Value::is_object) {
            value[key] = json!({});
        }
    }
    value
}

fn write(app: &AppHandle, value: &Value) -> Result<(), String> {
    let path = file(app)?;
    let temp = path.with_extension("json.tmp");
    let text = serde_json::to_string(value).map_err(|e| e.to_string())?;
    fs::write(&temp, text).map_err(|e| format!("无法保存会话设置：{e}"))?;
    fs::rename(&temp, &path).map_err(|e| format!("无法保存会话设置：{e}"))
}

/// Only the known fields, and only as strings: a choice, or nothing.
fn clean(prefs: &Value) -> Map<String, Value> {
    let mut out = Map::new();
    for field in FIELDS {
        if let Some(text) = prefs.get(field).and_then(Value::as_str) {
            out.insert(field.to_string(), Value::String(text.to_string()));
        }
    }
    out
}

fn now_ms() -> u64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map_or(0, |d| d.as_millis() as u64)
}

fn prune(sessions: &mut Map<String, Value>) {
    if sessions.len() <= MAX_SESSIONS {
        return;
    }
    let mut ages: Vec<(String, u64)> = sessions
        .iter()
        .map(|(id, entry)| (id.clone(), entry.get("at").and_then(Value::as_u64).unwrap_or(0)))
        .collect();
    ages.sort_by_key(|(_, at)| *at);
    for (id, _) in ages.into_iter().take(sessions.len() - MAX_SESSIONS) {
        sessions.remove(&id);
    }
}

/// Everything remembered: `{ last, sessions }`.
pub fn load(app: &AppHandle, lock: &Prefs) -> Value {
    let _guard = lock.0.lock().unwrap();
    read(app)
}

/// Records what a session runs with now.
pub fn remember_session(
    app: &AppHandle,
    lock: &Prefs,
    session_id: &str,
    prefs: &Value,
) -> Result<(), String> {
    if session_id.is_empty() || session_id.len() > 128 {
        return Err("无效的会话".to_string());
    }
    let _guard = lock.0.lock().unwrap();
    let mut value = read(app);
    let mut entry = clean(prefs);
    entry.insert("at".to_string(), json!(now_ms()));
    let sessions = value["sessions"].as_object_mut().unwrap();
    sessions.insert(session_id.to_string(), Value::Object(entry));
    prune(sessions);
    write(app, &value)
}

/// Records a choice the user made, for the sessions started from now on. A
/// field left out keeps what it was.
pub fn remember_choice(app: &AppHandle, lock: &Prefs, choice: &Value) -> Result<(), String> {
    let _guard = lock.0.lock().unwrap();
    let mut value = read(app);
    let last = value["last"].as_object_mut().unwrap();
    for (key, field) in clean(choice) {
        last.insert(key, field);
    }
    write(app, &value)
}

/// Takes what one window kept on its own before the record moved here, for
/// the sessions the record does not know yet.
pub fn adopt(app: &AppHandle, lock: &Prefs, old: &Value) -> Result<(), String> {
    let _guard = lock.0.lock().unwrap();
    let mut value = read(app);
    if value["last"].as_object().is_some_and(Map::is_empty) {
        if let Some(last) = old.get("last") {
            value["last"] = Value::Object(clean(last));
        }
    }
    if let Some(old_sessions) = old.get("sessions").and_then(Value::as_object) {
        let sessions = value["sessions"].as_object_mut().unwrap();
        for (id, entry) in old_sessions {
            if sessions.contains_key(id) || id.len() > 128 {
                continue;
            }
            let mut kept = clean(entry);
            kept.insert(
                "at".to_string(),
                json!(entry.get("at").and_then(Value::as_u64).unwrap_or(0)),
            );
            sessions.insert(id.clone(), Value::Object(kept));
        }
        prune(sessions);
    }
    write(app, &value)
}

#[tauri::command]
pub fn prefs_load(app: AppHandle, lock: State<'_, Prefs>) -> Value {
    load(&app, &lock)
}

#[tauri::command]
pub fn prefs_remember_session(
    app: AppHandle,
    lock: State<'_, Prefs>,
    session_id: String,
    prefs: Value,
) -> Result<(), String> {
    remember_session(&app, &lock, &session_id, &prefs)
}

#[tauri::command]
pub fn prefs_remember_choice(
    app: AppHandle,
    lock: State<'_, Prefs>,
    choice: Value,
) -> Result<(), String> {
    remember_choice(&app, &lock, &choice)
}

#[tauri::command]
pub fn prefs_adopt(app: AppHandle, lock: State<'_, Prefs>, old: Value) -> Result<(), String> {
    adopt(&app, &lock, &old)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_known_string_fields_are_kept() {
        let kept = clean(&json!({ "model": "opus", "effort": 3, "evil": "x" }));
        assert_eq!(Value::Object(kept), json!({ "model": "opus" }));
    }

    #[test]
    fn the_oldest_sessions_are_forgotten_first() {
        let mut sessions = Map::new();
        for i in 0..(MAX_SESSIONS + 5) {
            sessions.insert(format!("s{i}"), json!({ "at": i }));
        }
        prune(&mut sessions);
        assert_eq!(sessions.len(), MAX_SESSIONS);
        assert!(!sessions.contains_key("s0"));
        assert!(sessions.contains_key(&format!("s{}", MAX_SESSIONS + 4)));
    }
}
