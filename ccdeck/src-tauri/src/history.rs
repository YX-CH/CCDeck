//! Reads the session transcripts the CLI keeps under `<config>/projects/<project>/<session>.jsonl`.

use std::{
    env, fs,
    io::{BufRead, BufReader, Read, Seek, SeekFrom},
    path::{Path, PathBuf},
    time::UNIX_EPOCH,
};

use serde::{Deserialize, Serialize};
use serde_json::Value;
use tauri::State;

use crate::claude::OwnedPids;

/// Transcripts interleave conversation lines with large request-log lines.
/// Lines longer than this are never a title or a typed prompt, so the session
/// list skips them without parsing.
const MAX_LISTED_LINE: usize = 64 * 1024;
/// How far into a transcript the session list looks for a title.
const MAX_LISTED_LINES: usize = 400;
const TITLE_CHARS: usize = 80;

/// The CLI's configuration folder (`~/.claude` unless overridden).
pub fn config_dir() -> Option<PathBuf> {
    match env::var_os("CLAUDE_CONFIG_DIR") {
        Some(dir) if !dir.is_empty() => Some(PathBuf::from(dir)),
        _ => {
            let home = env::var_os("USERPROFILE").or_else(|| env::var_os("HOME"))?;
            Some(PathBuf::from(home).join(".claude"))
        }
    }
}

fn projects_dir() -> Option<PathBuf> {
    Some(config_dir()?.join("projects"))
}

fn project_dirs() -> Vec<PathBuf> {
    let Some(root) = projects_dir() else {
        return Vec::new();
    };
    let Ok(entries) = fs::read_dir(root) else {
        return Vec::new();
    };
    entries
        .flatten()
        .map(|e| e.path())
        .filter(|p| p.is_dir())
        .collect()
}

pub fn find_session_file(session_id: &str) -> Option<PathBuf> {
    // The id becomes a file name; refuse anything that is not a plain id.
    if session_id.is_empty()
        || !session_id
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || c == '-')
    {
        return None;
    }
    let name = format!("{session_id}.jsonl");
    project_dirs()
        .into_iter()
        .map(|dir| dir.join(&name))
        .find(|p| p.is_file())
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SessionMeta {
    session_id: String,
    cwd: String,
    title: String,
    modified_ms: u64,
}

/// The prompt a person typed, or None for tool results and CLI-generated messages.
fn typed_prompt(line: &Value) -> Option<String> {
    if line.get("isMeta").and_then(Value::as_bool) == Some(true) {
        return None;
    }
    let text = line.get("message")?.get("content")?.as_str()?.trim();
    if text.is_empty() || text.starts_with('<') {
        return None;
    }
    Some(text.chars().take(TITLE_CHARS).collect())
}

/// Days since 1970-01-01 of a civil date (Howard Hinnant's algorithm).
fn days_from_civil(year: i64, month: i64, day: i64) -> i64 {
    let year = if month <= 2 { year - 1 } else { year };
    let era = if year >= 0 { year } else { year - 399 } / 400;
    let yoe = year - era * 400;
    let mp = (month + 9) % 12;
    let doy = (153 * mp + 2) / 5 + day - 1;
    let doe = yoe * 365 + yoe / 4 - yoe / 100 + doy;
    era * 146097 + doe - 719468
}

/// Milliseconds since the epoch of an ISO 8601 timestamp as the CLI writes
/// them (`2026-12-08T09:31:22.123Z`), or None if it is not one.
fn iso_ms(text: &str) -> Option<u64> {
    let bytes = text.as_bytes();
    if bytes.len() < 19 || bytes[4] != b'-' || bytes[7] != b'-' {
        return None;
    }
    let number = |start: usize, end: usize| -> Option<i64> {
        text.get(start..end)?.parse().ok()
    };
    let year = number(0, 4)?;
    let month = number(5, 7)?;
    let day = number(8, 10)?;
    let hour = number(11, 13)?;
    let minute = number(14, 16)?;
    let second = number(17, 19)?;
    let millis = if bytes.get(19) == Some(&b'.') {
        number(20, 23).unwrap_or(0)
    } else {
        0
    };
    let seconds =
        days_from_civil(year, month, day) * 86_400 + hour * 3_600 + minute * 60 + second;
    u64::try_from(seconds * 1_000 + millis).ok()
}

/// How much of the end of a transcript is read to find its last message.
const TAIL_BYTES: u64 = 256 * 1024;

/// The time of the last conversation line in a transcript. Opening a session
/// adds bookkeeping lines to the file without adding a message, so the file's
/// own modification time moves when nothing was said; this does not.
fn last_message_ms(path: &Path) -> Option<u64> {
    let mut file = fs::File::open(path).ok()?;
    let len = file.metadata().ok()?.len();
    let start = len.saturating_sub(TAIL_BYTES);
    file.seek(SeekFrom::Start(start)).ok()?;
    let mut tail = String::new();
    file.read_to_string(&mut tail).ok()?;
    // The first piece may be half a line when the read began mid-file.
    let mut lines: Vec<&str> = tail.lines().collect();
    if start > 0 && !lines.is_empty() {
        lines.remove(0);
    }
    for line in lines.into_iter().rev() {
        if line.len() > MAX_LISTED_LINE {
            continue;
        }
        let Ok(value) = serde_json::from_str::<Value>(line) else {
            continue;
        };
        // Only what was said: starting or closing a session writes lines of
        // its own, which would make the list reorder without a word being said.
        if !matches!(
            value.get("type").and_then(Value::as_str),
            Some("user" | "assistant")
        ) {
            continue;
        }
        if value.get("isSidechain").and_then(Value::as_bool) == Some(true) {
            continue;
        }
        if let Some(ms) = value.get("timestamp").and_then(Value::as_str).and_then(iso_ms) {
            return Some(ms);
        }
    }
    None
}

fn read_meta(path: &Path) -> Option<SessionMeta> {
    let session_id = path.file_stem()?.to_str()?.to_string();
    let file_ms = fs::metadata(path)
        .and_then(|m| m.modified())
        .ok()
        .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
        .map_or(0, |d| d.as_millis() as u64);
    // A session is as new as what was last said in it, not as its file.
    let modified_ms = last_message_ms(path).unwrap_or(file_ms);

    let mut cwd = None;
    let mut ai_title = None;
    let mut first_prompt = None;

    let reader = BufReader::new(fs::File::open(path).ok()?);
    for line in reader.lines().map_while(Result::ok).take(MAX_LISTED_LINES) {
        if line.len() > MAX_LISTED_LINE {
            continue;
        }
        let Ok(value) = serde_json::from_str::<Value>(&line) else {
            continue;
        };
        if value.get("isSidechain").and_then(Value::as_bool) == Some(true) {
            continue;
        }
        if cwd.is_none() {
            cwd = value.get("cwd").and_then(Value::as_str).map(str::to_string);
        }
        match value.get("type").and_then(Value::as_str) {
            Some("ai-title") => {
                ai_title = value
                    .get("aiTitle")
                    .and_then(Value::as_str)
                    .map(str::to_string);
            }
            Some("user") if first_prompt.is_none() => first_prompt = typed_prompt(&value),
            _ => {}
        }
        if cwd.is_some() && ai_title.is_some() {
            break;
        }
    }

    // A transcript with no cwd holds no conversation (e.g. only bookkeeping lines).
    Some(SessionMeta {
        session_id,
        cwd: cwd?,
        title: ai_title.or(first_prompt).unwrap_or_default(),
        modified_ms,
    })
}

/// Every stored session, newest first.
#[tauri::command(async)]
pub fn list_sessions() -> Vec<SessionMeta> {
    let mut sessions: Vec<SessionMeta> = project_dirs()
        .into_iter()
        .filter_map(|dir| fs::read_dir(dir).ok())
        .flat_map(|entries| entries.flatten())
        .map(|e| e.path())
        .filter(|p| p.extension().is_some_and(|ext| ext == "jsonl"))
        .filter_map(|p| read_meta(&p))
        .collect();
    sessions.sort_by(|a, b| b.modified_ms.cmp(&a.modified_ms));
    sessions
}

/// Removes a transcript, and the folder of the same name beside it where the
/// CLI keeps what belongs to that session alone (its subagents' transcripts).
fn remove_transcript(path: &Path) -> Result<(), String> {
    fs::remove_file(path).map_err(|e| format!("无法删除会话记录：{e}"))?;
    let beside = path.with_extension("");
    if beside.is_dir() {
        // What is left there is no longer reachable from any session.
        let _ = fs::remove_dir_all(beside);
    }
    Ok(())
}

/// Removes a stored session. Its transcript is the only record of it, so
/// this cannot be undone.
pub fn delete_session(session_id: &str) -> Result<(), String> {
    let path = find_session_file(session_id).ok_or("会话记录不存在")?;
    remove_transcript(&path)
}

/// Folder identity that ignores separator style, case and a trailing slash:
/// the same as `projectId` in `src/lib/format.ts`.
fn project_key(cwd: &str) -> String {
    cwd.replace('\\', "/").trim_end_matches('/').to_lowercase()
}

/// The transcripts of the sessions held in the project at `cwd`.
fn project_transcripts(cwd: &str) -> Vec<(String, PathBuf)> {
    let key = project_key(cwd);
    project_dirs()
        .into_iter()
        .filter_map(|dir| fs::read_dir(dir).ok())
        .flat_map(|entries| entries.flatten())
        .map(|e| e.path())
        .filter(|p| p.extension().is_some_and(|ext| ext == "jsonl"))
        .filter_map(|p| {
            let meta = read_meta(&p)?;
            (project_key(&meta.cwd) == key).then_some((meta.session_id, p))
        })
        .collect()
}

/// Takes a project off the list by removing every session stored for it, and
/// nothing else: its files, memory, skills and settings stay. The project is
/// listed again as soon as a session is held in it. Returns how many sessions
/// were removed.
pub fn remove_project(
    owned: &OwnedPids,
    viewer: Option<&str>,
    cwd: &str,
) -> Result<usize, String> {
    let transcripts = project_transcripts(cwd);
    // A running process would write its transcript back as the session goes on.
    if transcripts
        .iter()
        .any(|(id, _)| crate::live::session_running(owned, viewer, id))
    {
        return Err("项目有会话正在运行。停止后再移除".to_string());
    }
    for (_, path) in &transcripts {
        remove_transcript(path)?;
    }
    Ok(transcripts.len())
}

#[tauri::command(async)]
pub fn project_remove(owned: State<'_, OwnedPids>, cwd: String) -> Result<usize, String> {
    remove_project(&owned, None, &cwd)
}

#[tauri::command(async)]
pub fn session_delete(owned: State<'_, OwnedPids>, session_id: String) -> Result<(), String> {
    // A running process would write its transcript back as the session goes on.
    if crate::live::session_running(&owned, None, &session_id) {
        return Err("会话正在运行。停止后再删除".to_string());
    }
    delete_session(&session_id)
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct LineKind<'a> {
    #[serde(rename = "type")]
    kind: &'a str,
    #[serde(default)]
    is_sidechain: bool,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TranscriptTail {
    lines: Vec<String>,
    /// Where the next read should start: just past the last complete line.
    offset: u64,
    /// The transcript is shorter than `offset`, so it was read from the start
    /// and the caller must discard what it had.
    reset: bool,
}

/// The conversation lines of a session (user / assistant / system) written at
/// or after byte `offset`, in order. Offset 0 reads the whole transcript; a
/// later call with the returned offset reads only what was appended since, so
/// a session running in another process can be followed. Returns nothing for
/// a session that has no transcript yet.
///
/// With `end` the read stops at that byte: what a running process wrote after
/// it started is taken from the process instead.
#[tauri::command(async)]
pub fn transcript_tail(
    session_id: String,
    offset: u64,
    end: Option<u64>,
) -> Result<TranscriptTail, String> {
    let Some(path) = find_session_file(&session_id) else {
        return Ok(TranscriptTail {
            lines: Vec::new(),
            offset: 0,
            reset: offset > 0,
        });
    };
    let mut file = fs::File::open(path).map_err(|e| e.to_string())?;
    let len = file.metadata().map_err(|e| e.to_string())?.len();
    let reset = offset > len;
    let start = if reset { 0 } else { offset };
    file.seek(SeekFrom::Start(start))
        .map_err(|e| e.to_string())?;
    let mut bytes = Vec::new();
    let limit = end.map_or(u64::MAX, |end| end.saturating_sub(start));
    file.take(limit)
        .read_to_end(&mut bytes)
        .map_err(|e| e.to_string())?;

    // A line still being written is left for the next read.
    let complete = bytes.iter().rposition(|b| *b == b'\n').map_or(0, |i| i + 1);
    let lines = bytes[..complete]
        .split(|b| *b == b'\n')
        .filter_map(|line| std::str::from_utf8(line).ok())
        .filter(|line| {
            serde_json::from_str::<LineKind>(line)
                .is_ok_and(|k| !k.is_sidechain && matches!(k.kind, "user" | "assistant" | "system"))
        })
        .map(str::to_string)
        .collect();
    Ok(TranscriptTail {
        lines,
        offset: start + complete as u64,
        reset,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_project_is_the_same_folder_however_it_is_written() {
        assert_eq!(project_key(r"C:\Work\App\"), project_key("c:/work/app"));
        assert_ne!(project_key("c:/work/app"), project_key("c:/work/app2"));
    }

    #[test]
    fn a_transcript_goes_with_the_folder_beside_it() {
        let dir = env::temp_dir().join(format!("ccdeck-history-{}", std::process::id()));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(dir.join("abc").join("subagents")).unwrap();
        fs::create_dir_all(dir.join("memory")).unwrap();
        fs::write(dir.join("abc.jsonl"), "{}").unwrap();
        remove_transcript(&dir.join("abc.jsonl")).unwrap();
        assert!(!dir.join("abc.jsonl").exists());
        assert!(!dir.join("abc").exists());
        assert!(dir.join("memory").is_dir());
        let _ = fs::remove_dir_all(&dir);
    }

    /// Reads the newest stored session, if this machine has one, in two steps.
    #[test]
    fn tail_resumes_where_the_last_read_ended() {
        let Some(newest) = list_sessions().into_iter().next() else {
            return;
        };
        let newest_id = newest.session_id.clone();
        let all = transcript_tail(newest.session_id.clone(), 0, None).unwrap();
        assert!(!all.reset);
        assert!(all.offset > 0);

        // Nothing is re-read from the returned offset (allowing for lines appended meanwhile).
        let rest = transcript_tail(newest.session_id.clone(), all.offset, None).unwrap();
        assert!(!rest.reset);
        assert!(rest.offset >= all.offset);
        assert!(rest.lines.len() < all.lines.len().max(1));

        // An offset past the end means the file was replaced: read again from the start.
        let replaced = transcript_tail(newest.session_id, u64::MAX, None).unwrap();
        assert!(replaced.reset);
        assert!(replaced.lines.len() >= all.lines.len());

        // A read that stops early ends on a whole line and returns no more than the full one.
        let part = transcript_tail(newest_id, 0, Some(all.offset / 2)).unwrap();
        assert!(part.offset <= all.offset / 2);
        assert!(part.lines.len() <= all.lines.len());
    }
}
