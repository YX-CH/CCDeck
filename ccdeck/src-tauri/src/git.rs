//! Source control for a project, through the `git` of the machine the
//! project is on.
//!
//! Only the project's source is managed. What belongs to the AI side of a
//! project — `.claude/` (skills, settings), `CLAUDE.md`, `CLAUDE.local.md`
//! and `.mcp.json` — is written to the repository's own `info/exclude`, which
//! never leaves this machine, and is left out of what is listed and staged
//! here. Sessions and memory live under the CLI's folder, outside any project.
//!
//! GitHub is reached with the credential git itself holds (Git Credential
//! Manager signs in through the browser); the app asks git for it when it is
//! needed and keeps no token of its own.

use std::{
    fs,
    io::Write,
    path::{Path, PathBuf},
    process::{Command, Stdio},
    time::Duration,
};

use serde::Serialize;
use serde_json::{json, Value};

/// Marks the lines this app added to `info/exclude`.
const EXCLUDE_MARK: &str = "# CCDeck: AI content stays out of the repository";
/// What is excluded, as ignore patterns: at any depth of the project.
const EXCLUDE_PATTERNS: &[&str] = &[".claude/", "CLAUDE.md", "CLAUDE.local.md", ".mcp.json"];
/// The same, as pathspecs that find such files already in a repository.
const AI_PATHSPECS: &[&str] = &[
    ":(glob)**/.claude/**",
    ":(glob)**/CLAUDE.md",
    ":(glob)**/CLAUDE.local.md",
    ":(glob)**/.mcp.json",
];
const AI_FILES: &[&str] = &["CLAUDE.md", "CLAUDE.local.md", ".mcp.json"];

/// Changed files listed beyond this many are left out, and said to be.
const MAX_FILES: usize = 2000;
/// Tracked AI files named beyond this many are only counted.
const MAX_AI_NAMED: usize = 50;
/// A diff longer than this is cut.
const MAX_DIFF_BYTES: usize = 400 * 1024;
const LOG_ENTRIES: &str = "40";
/// Characters of git's own words passed on with a failure.
const ERROR_CHARS: usize = 400;
/// A release file is tens of megabytes; a slow line still gets there.
const UPLOAD_TIMEOUT: Duration = Duration::from_secs(30 * 60);

// ---------------------------------------------------------------- running git

/// `git` in `dir`. It never asks on a terminal nobody sees; without
/// `interactive` (a connected device asked) it opens no sign-in window on
/// this machine either.
fn git_in(dir: &Path, interactive: bool) -> Result<Command, String> {
    if !dir.is_dir() {
        return Err("找不到项目目录".to_string());
    }
    let mut command = Command::new(crate::settings::git_program());
    command
        .current_dir(dir)
        .args(["-c", "core.quotepath=false"])
        .env("GIT_TERMINAL_PROMPT", "0")
        .stdin(Stdio::null());
    if !interactive {
        command.env("GCM_INTERACTIVE", "never");
    }
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        const CREATE_NO_WINDOW: u32 = 0x0800_0000;
        command.creation_flags(CREATE_NO_WINDOW);
    }
    Ok(command)
}

fn git(project: &str) -> Result<Command, String> {
    git_in(Path::new(project), true)
}

/// What git said when it failed, in a line or two.
fn explain(stderr: &str) -> String {
    if stderr.contains("Please tell me who you are") || stderr.contains("user.email") {
        return "未设置提交者。在 Git 视图中填写名称和邮箱后重试".to_string();
    }
    if stderr.contains("Authentication failed") || stderr.contains("could not read Username") {
        return "GitHub 未登录或无权访问。登录后重试".to_string();
    }
    let lines: Vec<&str> = stderr
        .lines()
        .map(str::trim)
        .filter(|line| !line.is_empty() && !line.starts_with("hint:"))
        .collect();
    let text = lines
        .iter()
        .rev()
        .take(3)
        .rev()
        .map(|line| {
            line.trim_start_matches("fatal: ")
                .trim_start_matches("error: ")
        })
        .collect::<Vec<_>>()
        .join(" ");
    if text.is_empty() {
        "git 执行失败".to_string()
    } else {
        text.chars().take(ERROR_CHARS).collect()
    }
}

fn finish(output: std::io::Result<std::process::Output>) -> Result<String, String> {
    let output = output.map_err(|e| format!("无法运行 git。安装 Git，或在全局设置中指定 git 路径：{e}"))?;
    if output.status.success() {
        Ok(String::from_utf8_lossy(&output.stdout).into_owned())
    } else {
        Err(explain(&String::from_utf8_lossy(&output.stderr)))
    }
}

fn run(mut command: Command) -> Result<String, String> {
    finish(command.output())
}

/// Runs git with `input` on its standard input.
fn run_with(mut command: Command, input: &[u8]) -> Result<String, String> {
    command
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    let mut child = command
        .spawn()
        .map_err(|e| format!("无法运行 git。安装 Git，或在全局设置中指定 git 路径：{e}"))?;
    if let Some(mut stdin) = child.stdin.take() {
        // A git that exits early closes the pipe; its own words say why.
        let _ = stdin.write_all(input);
    }
    finish(child.wait_with_output())
}

fn is_repo(project: &str) -> Result<bool, String> {
    let mut command = git(project)?;
    command.args(["rev-parse", "--is-inside-work-tree"]);
    let output = command
        .output()
        .map_err(|e| format!("无法运行 git。安装 Git，或在全局设置中指定 git 路径：{e}"))?;
    Ok(output.status.success() && String::from_utf8_lossy(&output.stdout).trim() == "true")
}

fn has_commits(project: &str) -> bool {
    git(project)
        .map(|mut command| {
            command.args(["rev-parse", "--verify", "-q", "HEAD"]);
            command.output().is_ok_and(|o| o.status.success())
        })
        .unwrap_or(false)
}

// ---------------------------------------------------------------- AI content

/// Whether a path of the repository is AI content rather than source.
fn is_ai(path: &str) -> bool {
    let mut parts = path.trim_end_matches('/').split('/').peekable();
    while let Some(part) = parts.next() {
        if part == ".claude" {
            return true;
        }
        if parts.peek().is_none() && AI_FILES.contains(&part) {
            return true;
        }
    }
    false
}

/// Makes sure the repository's own exclude file keeps AI content out. The
/// file is local to this clone: nothing of the project is changed.
fn ensure_exclude(project: &str) -> Result<(), String> {
    let mut command = git(project)?;
    command.args(["rev-parse", "--git-path", "info/exclude"]);
    let listed = run(command)?;
    let path = Path::new(project).join(listed.trim());
    let current = fs::read_to_string(&path).unwrap_or_default();
    if current.contains(EXCLUDE_MARK) {
        return Ok(());
    }
    let mut next = current;
    if !next.is_empty() && !next.ends_with('\n') {
        next.push('\n');
    }
    next.push_str(EXCLUDE_MARK);
    next.push('\n');
    for pattern in EXCLUDE_PATTERNS {
        next.push_str(pattern);
        next.push('\n');
    }
    if let Some(dir) = path.parent() {
        fs::create_dir_all(dir).map_err(|e| format!("无法写入排除规则：{e}"))?;
    }
    fs::write(&path, next).map_err(|e| format!("无法写入排除规则：{e}"))
}

// ---------------------------------------------------------------- status

#[derive(Serialize, Debug, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct FileChange {
    /// Relative to the repository's root, `/`-separated.
    path: String,
    /// What is staged: a status letter, or "." for nothing.
    index: String,
    /// What is not staged: a status letter, "?" for a new file, or ".".
    worktree: String,
}

#[derive(Serialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct Status {
    /// The project is inside a git repository.
    repo: bool,
    /// The branch checked out; empty when no branch is.
    branch: String,
    has_commits: bool,
    upstream: Option<String>,
    ahead: u32,
    behind: u32,
    /// The address of `origin`, if there is one.
    remote: Option<String>,
    /// `owner/name` when `origin` is a GitHub repository.
    github: Option<String>,
    files: Vec<FileChange>,
    /// More files changed than are listed.
    truncated: bool,
    /// AI content the repository already tracks: the exclude rules do not
    /// reach it.
    tracked_ai: Vec<String>,
    tracked_ai_count: usize,
    /// Git knows whose name and address go on a commit.
    identity: bool,
}

/// One value of git's configuration as it applies to the project.
fn config_value(project: &str, key: &str) -> Option<String> {
    let mut command = git(project).ok()?;
    command.args(["config", "--get", key]);
    let value = run(command).ok()?.trim().to_string();
    (!value.is_empty()).then_some(value)
}

/// Reads `git status --porcelain=v2 --branch -z` into `status`.
fn parse_status(text: &str, status: &mut Status) {
    let mut fields = text.split('\0');
    while let Some(field) = fields.next() {
        if let Some(header) = field.strip_prefix("# ") {
            if let Some(head) = header.strip_prefix("branch.head ") {
                status.branch = if head == "(detached)" {
                    String::new()
                } else {
                    head.to_string()
                };
            } else if let Some(oid) = header.strip_prefix("branch.oid ") {
                status.has_commits = oid != "(initial)";
            } else if let Some(upstream) = header.strip_prefix("branch.upstream ") {
                status.upstream = Some(upstream.to_string());
            } else if let Some(counts) = header.strip_prefix("branch.ab ") {
                let mut counts = counts.split(' ');
                let number = |text: Option<&str>| {
                    text.and_then(|t| t[1..].parse().ok()).unwrap_or(0)
                };
                status.ahead = number(counts.next());
                status.behind = number(counts.next());
            }
            continue;
        }
        let (codes, path) = match field.as_bytes().first() {
            Some(b'1') => {
                let parts: Vec<&str> = field.splitn(9, ' ').collect();
                (parts.get(1).copied(), parts.get(8).copied())
            }
            Some(b'2') => {
                // A rename: the name it had before follows as a field of its own.
                fields.next();
                let parts: Vec<&str> = field.splitn(10, ' ').collect();
                (parts.get(1).copied(), parts.get(9).copied())
            }
            Some(b'u') => {
                let parts: Vec<&str> = field.splitn(11, ' ').collect();
                (Some("UU"), parts.get(10).copied())
            }
            Some(b'?') => (Some(".?"), field.get(2..)),
            _ => continue,
        };
        let (Some(codes), Some(path)) = (codes, path) else {
            continue;
        };
        if codes.len() != 2 || path.is_empty() || is_ai(path) {
            continue;
        }
        if status.files.len() >= MAX_FILES {
            status.truncated = true;
            continue;
        }
        status.files.push(FileChange {
            path: path.to_string(),
            index: codes[..1].to_string(),
            worktree: codes[1..].to_string(),
        });
    }
}

/// `owner/name` of a GitHub address, in either the https or the ssh form.
fn github_repo(url: &str) -> Option<String> {
    let rest = url
        .trim()
        .strip_prefix("https://github.com/")
        .or_else(|| url.trim().strip_prefix("git@github.com:"))
        .or_else(|| url.trim().strip_prefix("ssh://git@github.com/"))?;
    let rest = rest.trim_end_matches('/');
    let rest = rest.strip_suffix(".git").unwrap_or(rest);
    let (owner, name) = rest.split_once('/')?;
    (plain_name(owner) && plain_name(name)).then(|| format!("{owner}/{name}"))
}

/// What GitHub allows in the name of an account or a repository.
fn plain_name(name: &str) -> bool {
    !name.is_empty()
        && name.len() <= 100
        && name != "."
        && name != ".."
        && name
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || matches!(c, '-' | '_' | '.'))
}

/// Where the project stands: its branch, what changed, and where it pushes.
#[tauri::command(async)]
pub fn git_status(project: String) -> Result<Status, String> {
    let mut status = Status::default();
    if !is_repo(&project)? {
        return Ok(status);
    }
    status.repo = true;
    status.identity = config_value(&project, "user.name").is_some()
        && config_value(&project, "user.email").is_some();
    let mut command = git(&project)?;
    command.args(["status", "--porcelain=v2", "--branch", "-z", "--", "."]);
    parse_status(&run(command)?, &mut status);

    let mut command = git(&project)?;
    command.args(["remote", "get-url", "origin"]);
    if let Ok(url) = run(command) {
        let url = url.trim().to_string();
        status.github = github_repo(&url);
        status.remote = Some(url);
    }

    let mut command = git(&project)?;
    command.args(["ls-files", "-z", "--"]).args(AI_PATHSPECS);
    if let Ok(listed) = run(command) {
        let tracked: Vec<&str> = listed.split('\0').filter(|p| !p.is_empty()).collect();
        status.tracked_ai_count = tracked.len();
        status.tracked_ai = tracked
            .into_iter()
            .take(MAX_AI_NAMED)
            .map(str::to_string)
            .collect();
    }
    Ok(status)
}

/// Starts a repository in the project, with AI content excluded from it.
#[tauri::command(async)]
pub fn git_init(project: String) -> Result<(), String> {
    let mut command = git(&project)?;
    command.arg("init");
    run(command)?;
    ensure_exclude(&project)
}

// ---------------------------------------------------------------- changes

/// The repository's root, and `path` under it, which must stay inside.
fn inside_repo(project: &str, path: &str) -> Result<PathBuf, String> {
    let mut command = git(project)?;
    command.args(["rev-parse", "--show-toplevel"]);
    let top = run(command)?;
    let root = fs::canonicalize(top.trim()).map_err(|e| format!("找不到仓库目录：{e}"))?;
    let target = fs::canonicalize(root.join(path)).map_err(|e| format!("找不到 {path}：{e}"))?;
    if !target.starts_with(&root) {
        return Err("不能访问仓库以外的文件".to_string());
    }
    Ok(target)
}

/// A pathspec for exactly `path`, counted from the repository's root.
fn literal(path: &str) -> String {
    format!(":(top,literal){path}")
}

fn capped(mut text: String) -> String {
    if text.len() > MAX_DIFF_BYTES {
        let mut end = MAX_DIFF_BYTES;
        while !text.is_char_boundary(end) {
            end -= 1;
        }
        text.truncate(end);
        text.push_str("\n…\n");
    }
    text
}

/// What changed in one file since the last commit, as a unified diff. A new
/// file is shown whole.
#[tauri::command(async)]
pub fn git_diff(project: String, path: String, untracked: bool) -> Result<String, String> {
    if is_ai(&path) {
        return Err("AI 内容不在源码管理范围内".to_string());
    }
    if untracked {
        let file = inside_repo(&project, &path)?;
        if file.is_dir() {
            return Ok(String::new());
        }
        let bytes = fs::read(&file).map_err(|e| format!("无法读取 {path}：{e}"))?;
        if bytes.contains(&0) {
            return Ok("二进制文件".to_string());
        }
        let text = String::from_utf8_lossy(&bytes);
        let added: String = text.lines().map(|line| format!("+{line}\n")).collect();
        return Ok(capped(added));
    }
    let mut command = git(&project)?;
    command.args(["diff", "--no-color", "--no-ext-diff"]);
    // Staged and unstaged together; before the first commit all there is is staged.
    command.arg(if has_commits(&project) { "HEAD" } else { "--cached" });
    command.arg("--").arg(literal(&path));
    run(command).map(capped)
}

/// Pathspecs on standard input, so that any number of files fits.
fn pathspec_input(paths: &[String]) -> Vec<u8> {
    let mut input = Vec::new();
    for path in paths {
        input.extend_from_slice(literal(path).as_bytes());
        input.push(0);
    }
    input
}

/// Stages `paths`, or takes them back out of what is staged. With no paths,
/// everything that changed in the project — AI content aside — is meant.
#[tauri::command(async)]
pub fn git_stage(project: String, paths: Vec<String>, staged: bool) -> Result<(), String> {
    if paths.iter().any(|path| is_ai(path)) {
        return Err("AI 内容不在源码管理范围内".to_string());
    }
    ensure_exclude(&project)?;
    let mut command = git(&project)?;
    if staged {
        command.args(["add", "-A"]);
    } else if has_commits(&project) {
        command.args(["reset", "-q"]);
    } else {
        // Before the first commit there is nothing to reset to. Forced, since
        // a file staged and then edited again is otherwise refused; the
        // files themselves are never touched.
        command.args(["rm", "-r", "-q", "-f", "--cached", "--ignore-unmatch"]);
    }
    if paths.is_empty() {
        command.args(["--", "."]);
        if staged {
            command.args(AI_PATHSPECS.iter().map(|spec| spec.replacen(":(glob)", ":(exclude,glob)", 1)));
        }
        run(command).map(drop)
    } else {
        command.args(["--pathspec-from-file=-", "--pathspec-file-nul"]);
        run_with(command, &pathspec_input(&paths)).map(drop)
    }
}

/// Commits what is staged.
#[tauri::command(async)]
pub fn git_commit(project: String, message: String) -> Result<(), String> {
    let message = message.trim();
    if message.is_empty() {
        return Err("填写提交说明".to_string());
    }
    let mut command = git(&project)?;
    command.args(["commit", "-q", "-F", "-"]);
    run_with(command, message.as_bytes()).map(drop)
}

/// Records whose name and address go on commits, for every repository of
/// this user on this machine: what `git config --global` does.
#[tauri::command(async)]
pub fn git_set_identity(project: String, name: String, email: String) -> Result<(), String> {
    let (name, email) = (name.trim().to_string(), email.trim().to_string());
    let plain = |text: &str| !text.is_empty() && !text.contains(['\n', '\r']);
    if !plain(&name) {
        return Err("填写名称".to_string());
    }
    if !plain(&email) || !email.contains('@') || email.contains(char::is_whitespace) {
        return Err("邮箱无效".to_string());
    }
    for (key, value) in [("user.name", &name), ("user.email", &email)] {
        let mut command = git(&project)?;
        command.args(["config", "--global", key, value]);
        run(command)?;
    }
    Ok(())
}

/// Stops tracking the AI content the repository holds, leaving the files
/// where they are. The removal is staged, for the next commit to record.
#[tauri::command(async)]
pub fn git_untrack_ai(project: String) -> Result<(), String> {
    ensure_exclude(&project)?;
    let mut command = git(&project)?;
    command
        .args(["rm", "-r", "-q", "--cached", "--ignore-unmatch", "--"])
        .args(AI_PATHSPECS);
    run(command).map(drop)
}

// ---------------------------------------------------------------- branches and history

#[tauri::command(async)]
pub fn git_branches(project: String) -> Result<Vec<String>, String> {
    let mut command = git(&project)?;
    command.args(["branch", "--format=%(refname:short)"]);
    Ok(run(command)?
        .lines()
        .map(str::trim)
        // A detached HEAD is listed in words, not as a branch.
        .filter(|name| !name.is_empty() && !name.starts_with('('))
        .map(str::to_string)
        .collect())
}

/// Switches to a branch, or with `create` starts one from where the project is.
#[tauri::command(async)]
pub fn git_switch(project: String, branch: String, create: bool) -> Result<(), String> {
    let branch = branch.trim().to_string();
    let mut check = git(&project)?;
    check.args(["check-ref-format", "--branch", &branch]);
    if branch.starts_with('-') || run(check).is_err() {
        return Err("分支名无效".to_string());
    }
    let mut command = git(&project)?;
    command.arg("switch").arg("-q");
    if create {
        command.arg("-c");
    }
    command.arg(&branch);
    run(command).map(drop)
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Commit {
    hash: String,
    subject: String,
    author: String,
    time_ms: u64,
}

/// The newest commits of the branch checked out.
#[tauri::command(async)]
pub fn git_log(project: String) -> Result<Vec<Commit>, String> {
    if !has_commits(&project) {
        return Ok(Vec::new());
    }
    let mut command = git(&project)?;
    command.args(["log", "-n", LOG_ENTRIES, "--format=%h%x1f%s%x1f%an%x1f%ct%x1e"]);
    Ok(run(command)?
        .split('\x1e')
        .filter_map(|entry| {
            let mut parts = entry.trim().split('\x1f');
            Some(Commit {
                hash: parts.next().filter(|h| !h.is_empty())?.to_string(),
                subject: parts.next()?.to_string(),
                author: parts.next()?.to_string(),
                time_ms: parts.next()?.parse::<u64>().ok()? * 1000,
            })
        })
        .collect())
}

// ---------------------------------------------------------------- remotes

/// Sends the branch to `origin`, naming it as the upstream the first time.
pub fn push(project: &str, interactive: bool) -> Result<(), String> {
    let mut command = git_in(Path::new(project), interactive)?;
    command.args(["push", "-q", "-u", "origin", "HEAD"]);
    run(command).map(drop)
}

/// Takes what `origin` has that the branch lacks. Only when that is a plain
/// continuation: histories that diverged are for the terminal.
pub fn pull(project: &str, interactive: bool) -> Result<(), String> {
    let mut command = git_in(Path::new(project), interactive)?;
    command.args(["pull", "-q", "--ff-only"]);
    run(command).map(drop).map_err(|error| {
        if error.contains("fast-forward") || error.contains("divergent") {
            "本地与远程各有新的提交，无法直接合并。在终端中处理".to_string()
        } else {
            error
        }
    })
}

#[tauri::command(async)]
pub fn git_push(project: String) -> Result<(), String> {
    push(&project, true)
}

#[tauri::command(async)]
pub fn git_pull(project: String) -> Result<(), String> {
    pull(&project, true)
}

/// The folder a clone of `url` lands in: the last part of the address.
fn clone_name(url: &str) -> Option<String> {
    let last = url
        .trim()
        .trim_end_matches('/')
        .rsplit(['/', ':'])
        .next()?;
    let name = last.strip_suffix(".git").unwrap_or(last);
    plain_name(name).then(|| name.to_string())
}

/// Clones a repository into a new folder of `parent` and returns the folder.
#[tauri::command(async)]
pub fn git_clone(url: String, parent: String) -> Result<String, String> {
    let url = url.trim().to_string();
    // An address only: nothing git would read as an option or a command to run.
    if !["https://", "http://", "ssh://", "git@"]
        .iter()
        .any(|scheme| url.starts_with(scheme))
    {
        return Err("地址无效。填写 https 或 ssh 形式的仓库地址".to_string());
    }
    let name = clone_name(&url).ok_or("无法从地址得到项目名")?;
    let dest = Path::new(&parent).join(&name);
    if dest.exists() {
        return Err(format!("{name} 已存在于所选文件夹中"));
    }
    let mut command = git_in(Path::new(&parent), true)?;
    command.args(["clone", "-q", "--"]).arg(&url).arg(&dest);
    run(command)?;
    let dest = dest.to_string_lossy().into_owned();
    ensure_exclude(&dest)?;
    Ok(dest)
}

// ---------------------------------------------------------------- GitHub

const API: &str = "https://api.github.com";

fn credential_input(secret: Option<(&str, &str)>) -> Vec<u8> {
    let mut input = "protocol=https\nhost=github.com\n".to_string();
    if let Some((user, token)) = secret {
        input.push_str(&format!("username={user}\npassword={token}\n"));
    }
    input.push('\n');
    input.into_bytes()
}

/// The GitHub account git holds a credential for, as (user, token). With
/// `interactive`, git's credential manager signs in through the browser when
/// it holds none.
fn credential(interactive: bool) -> Result<(String, String), String> {
    let mut command = git_in(&std::env::temp_dir(), interactive)?;
    command.args(["credential", "fill"]);
    let output = run_with(command, &credential_input(None))
        .map_err(|_| "GitHub 未登录。登录后重试".to_string())?;
    let field = |key: &str| {
        output
            .lines()
            .find_map(|line| line.strip_prefix(key))
            .unwrap_or_default()
            .to_string()
    };
    let (user, token) = (field("username="), field("password="));
    if token.is_empty() {
        return Err("GitHub 未登录。登录后重试".to_string());
    }
    Ok((user, token))
}

/// Tells git whether the credential it gave worked, so it keeps or drops it.
fn settle_credential(user: &str, token: &str, worked: bool) {
    if let Ok(mut command) = git_in(&std::env::temp_dir(), false) {
        command.args(["credential", if worked { "approve" } else { "reject" }]);
        let _ = run_with(command, &credential_input(Some((user, token))));
    }
}

async fn token(interactive: bool) -> Result<(String, String), String> {
    tauri::async_runtime::spawn_blocking(move || credential(interactive))
        .await
        .map_err(|e| e.to_string())?
}

/// Sends a GitHub API request; the status and the body, whatever they are.
async fn api(request: reqwest::RequestBuilder, token: &str) -> Result<(u16, Value), String> {
    let response = request
        .bearer_auth(token)
        .header("Accept", "application/vnd.github+json")
        .header("X-GitHub-Api-Version", "2022-11-28")
        .send()
        .await
        .map_err(|e| format!("无法连接 GitHub。检查网络后重试：{e}"))?;
    let status = response.status().as_u16();
    let body = response.json::<Value>().await.unwrap_or(Value::Null);
    Ok((status, body))
}

/// A file name as a query value.
fn url_encoded(text: &str) -> String {
    text.bytes()
        .map(|b| {
            if b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_' | b'.') {
                (b as char).to_string()
            } else {
                format!("%{b:02X}")
            }
        })
        .collect()
}

/// What GitHub said was wrong, for a request it refused.
fn api_error(status: u16, body: &Value) -> String {
    let message = body.get("message").and_then(Value::as_str).unwrap_or("");
    let detail = body
        .get("errors")
        .and_then(Value::as_array)
        .and_then(|errors| errors.first())
        .and_then(|error| {
            error
                .get("message")
                .or_else(|| error.get("code"))
                .and_then(Value::as_str)
        })
        .unwrap_or("");
    format!("GitHub 返回 {status}：{message} {detail}").trim().to_string()
}

/// The signed-in account's name.
async fn login_name(client: &reqwest::Client, user: &str, token: &str) -> Result<String, String> {
    let (status, body) = api(client.get(format!("{API}/user")), token).await?;
    if status == 401 {
        let (user, token) = (user.to_string(), token.to_string());
        let _ = tauri::async_runtime::spawn_blocking(move || {
            settle_credential(&user, &token, false)
        })
        .await;
        return Err("GitHub 登录已失效。重新登录".to_string());
    }
    let name = body.get("login").and_then(Value::as_str);
    match name {
        Some(name) if status == 200 => {
            let (user, token) = (user.to_string(), token.to_string());
            let _ = tauri::async_runtime::spawn_blocking(move || {
                settle_credential(&user, &token, true)
            })
            .await;
            Ok(name.to_string())
        }
        _ => Err(api_error(status, &body)),
    }
}

/// The GitHub account git is signed in to, or None. With `login`, signs in
/// through git's credential manager first if nobody is.
#[tauri::command]
pub async fn git_account(login: bool) -> Result<Option<String>, String> {
    let (user, token) = match token(login).await {
        Ok(found) => found,
        Err(error) if login => return Err(error),
        Err(_) => return Ok(None),
    };
    let client = crate::net::client()?;
    match login_name(&client, &user, &token).await {
        Ok(name) => Ok(Some(name)),
        Err(error) if login => Err(error),
        Err(_) => Ok(None),
    }
}

async fn create_repo(
    client: &reqwest::Client,
    token: &str,
    name: &str,
    private: bool,
    with_readme: bool,
) -> Result<(), String> {
    let request = client.post(format!("{API}/user/repos")).json(&json!({
        "name": name,
        "private": private,
        "auto_init": with_readme,
    }));
    let (status, body) = api(request, token).await?;
    match status {
        201 => Ok(()),
        422 => Err(format!("仓库 {name} 已存在，或名称不可用。换一个名称")),
        _ => Err(api_error(status, &body)),
    }
}

/// Creates a GitHub repository for the project under the signed-in account,
/// makes it `origin`, and pushes the branch if there is anything to push.
/// Returns `owner/name`.
#[tauri::command]
pub async fn git_publish(project: String, name: String, private: bool) -> Result<String, String> {
    let name = name.trim().to_string();
    if !plain_name(&name) {
        return Err("仓库名只能包含字母、数字、-、_ 和 .".to_string());
    }
    let (user, token) = token(true).await?;
    let client = crate::net::client()?;
    let owner = login_name(&client, &user, &token).await?;
    create_repo(&client, &token, &name, private, false).await?;
    let repo = format!("{owner}/{name}");
    let url = format!("https://github.com/{repo}.git");
    tauri::async_runtime::spawn_blocking(move || {
        let mut command = git(&project)?;
        command.args(["remote", "add", "origin", &url]);
        run(command)?;
        if has_commits(&project) {
            push(&project, true)?;
        }
        Ok::<(), String>(())
    })
    .await
    .map_err(|e| e.to_string())??;
    Ok(repo)
}

/// Publishes a release of `repo` (`owner/name`) tagged `tag`, with `files`
/// attached, and returns its page. A repository of the signed-in account
/// that does not exist yet is created, public, to hold releases.
#[tauri::command]
pub async fn git_release(
    repo: String,
    tag: String,
    title: String,
    notes: String,
    files: Vec<String>,
) -> Result<String, String> {
    let repo = repo.trim().to_string();
    let (owner, name) = repo
        .split_once('/')
        .filter(|(owner, name)| plain_name(owner) && plain_name(name))
        .ok_or("仓库写作 账号/仓库名")?;
    let tag = tag.trim().to_string();
    if tag.is_empty() || tag.starts_with('-') || tag.contains(char::is_whitespace) {
        return Err("标签无效。例如 v0.1.0".to_string());
    }
    // Read first: a file that is not there should not leave a release behind.
    let mut attachments = Vec::new();
    for file in &files {
        let path = Path::new(file);
        let file_name = path
            .file_name()
            .and_then(|n| n.to_str())
            .ok_or_else(|| format!("文件名无效：{file}"))?
            .to_string();
        let bytes = fs::read(path).map_err(|e| format!("无法读取 {file_name}：{e}"))?;
        attachments.push((file_name, bytes));
    }

    let (user, token) = token(true).await?;
    let client = crate::net::client()?;
    let login = login_name(&client, &user, &token).await?;

    let (status, body) = api(client.get(format!("{API}/repos/{repo}")), &token).await?;
    if status == 404 {
        if !owner.eq_ignore_ascii_case(&login) {
            return Err(format!("仓库 {repo} 不存在，也不属于 {login}，无法新建"));
        }
        // With a first commit: a release needs one to hang its tag on.
        create_repo(&client, &token, name, false, true).await?;
    } else if status != 200 {
        return Err(api_error(status, &body));
    } else {
        // A release hangs its tag on a commit; a repository nothing was
        // pushed to has none, and GitHub only answers 422 to that.
        let commits = client.get(format!("{API}/repos/{repo}/commits?per_page=1"));
        let (status, _) = api(commits, &token).await?;
        if status == 409 {
            return Err(format!(
                "仓库 {repo} 还没有提交。先提交并推送，或填写另一个仓库"
            ));
        }
    }

    let request = client
        .post(format!("{API}/repos/{repo}/releases"))
        .json(&json!({
            "tag_name": tag,
            "name": if title.trim().is_empty() { tag.as_str() } else { title.trim() },
            "body": notes,
        }));
    let (status, release) = api(request, &token).await?;
    if status != 201 {
        let taken = release
            .get("errors")
            .and_then(Value::as_array)
            .is_some_and(|errors| {
                errors
                    .iter()
                    .any(|e| e.get("code").and_then(Value::as_str) == Some("already_exists"))
            });
        return Err(if taken {
            format!("标签 {tag} 已有发布。换一个标签")
        } else if status == 422 {
            format!("无法发布 {tag}。{}", api_error(status, &release))
        } else {
            api_error(status, &release)
        });
    }
    let page = release
        .get("html_url")
        .and_then(Value::as_str)
        .unwrap_or_default()
        .to_string();
    let upload = release
        .get("upload_url")
        .and_then(Value::as_str)
        .and_then(|url| url.split('{').next())
        .ok_or("GitHub 没有返回上传地址")?
        .to_string();
    for (file_name, bytes) in attachments {
        let request = client
            .post(format!("{upload}?name={}", url_encoded(&file_name)))
            .header("Content-Type", "application/octet-stream")
            .timeout(UPLOAD_TIMEOUT)
            .body(bytes);
        let (status, body) = api(request, &token).await?;
        if status != 201 {
            return Err(format!(
                "发布已创建，但 {file_name} 上传失败。{}",
                api_error(status, &body)
            ));
        }
    }
    Ok(page)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn ai_content_is_told_from_source() {
        assert!(is_ai(".claude/settings.json"));
        assert!(is_ai(".claude/"));
        assert!(is_ai("packages/app/.claude/skills/x/SKILL.md"));
        assert!(is_ai("CLAUDE.md"));
        assert!(is_ai("docs/CLAUDE.local.md"));
        assert!(is_ai(".mcp.json"));
        assert!(!is_ai("src/claude.rs"));
        assert!(!is_ai("docs/CLAUDE.md.bak"));
        assert!(!is_ai(".ccdeck/features/build/plugin.json"));
    }

    #[test]
    fn status_lines_become_changes() {
        let text = [
            "# branch.oid 1234",
            "# branch.head main",
            "# branch.upstream origin/main",
            "# branch.ab +2 -1",
            "1 .M N... 100644 100644 100644 aaa bbb src/a b.rs",
            "1 A. N... 000000 100644 100644 aaa bbb new.rs",
            "2 R. N... 100644 100644 100644 aaa bbb R100 to.rs",
            "from.rs",
            "u UU N... 100644 100644 100644 100644 a b c both.rs",
            "? notes/",
            "? .claude/",
            "1 .M N... 100644 100644 100644 aaa bbb CLAUDE.md",
            "",
        ]
        .join("\0");
        let mut status = Status::default();
        parse_status(&text, &mut status);
        assert_eq!(status.branch, "main");
        assert!(status.has_commits);
        assert_eq!((status.ahead, status.behind), (2, 1));
        let seen: Vec<(&str, &str, &str)> = status
            .files
            .iter()
            .map(|f| (f.path.as_str(), f.index.as_str(), f.worktree.as_str()))
            .collect();
        assert_eq!(
            seen,
            [
                ("src/a b.rs", ".", "M"),
                ("new.rs", "A", "."),
                ("to.rs", "R", "."),
                ("both.rs", "U", "U"),
                ("notes/", ".", "?"),
            ]
        );
    }

    #[test]
    fn github_addresses_name_their_repository() {
        assert_eq!(github_repo("https://github.com/me/app.git").as_deref(), Some("me/app"));
        assert_eq!(github_repo("git@github.com:me/app.git\n").as_deref(), Some("me/app"));
        assert_eq!(github_repo("https://github.com/me/app/").as_deref(), Some("me/app"));
        assert_eq!(github_repo("https://gitlab.com/me/app.git"), None);
        assert_eq!(clone_name("https://github.com/me/app.git").as_deref(), Some("app"));
        assert_eq!(clone_name("git@github.com:me/app").as_deref(), Some("app"));
        assert_eq!(clone_name("https://github.com/me/.."), None);
        assert_eq!(url_encoded("CCDeck 0.1_x64-setup.exe"), "CCDeck%200.1_x64-setup.exe");
    }

    /// A repository made here: AI content never shows, is never staged, and
    /// what is already tracked can be let go of.
    #[test]
    fn only_source_is_staged_and_committed() {
        let dir = std::env::temp_dir().join(format!("ccdeck-git-{}", std::process::id()));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(dir.join(".claude/skills")).unwrap();
        fs::create_dir_all(dir.join("src")).unwrap();
        let project = dir.to_string_lossy().into_owned();
        if git_init(project.clone()).is_err() {
            // No git on this machine.
            let _ = fs::remove_dir_all(&dir);
            return;
        }
        for (key, value) in [("user.name", "Test"), ("user.email", "test@example.com")] {
            let mut command = git(&project).unwrap();
            command.args(["config", key, value]);
            run(command).unwrap();
        }
        fs::write(dir.join("src/main.rs"), "fn main() {}\n").unwrap();
        fs::write(dir.join("CLAUDE.md"), "notes\n").unwrap();
        fs::write(dir.join(".mcp.json"), "{}\n").unwrap();
        fs::write(dir.join(".claude/skills/a.md"), "skill\n").unwrap();

        let status = git_status(project.clone()).unwrap();
        assert!(status.repo && !status.has_commits && status.identity);

        // Before the first commit: everything staged, then everything taken
        // back out, a file edited after it was staged included.
        git_stage(project.clone(), Vec::new(), true).unwrap();
        fs::write(dir.join("src/main.rs"), "fn main() { }\n").unwrap();
        git_stage(project.clone(), Vec::new(), false).unwrap();
        let unstaged = git_status(project.clone()).unwrap();
        assert!(unstaged.files.iter().all(|f| f.index == "."));
        assert!(dir.join("src/main.rs").is_file());
        fs::write(dir.join("src/main.rs"), "fn main() {}\n").unwrap();
        let paths: Vec<&str> = status.files.iter().map(|f| f.path.as_str()).collect();
        assert_eq!(paths, ["src/"]);

        git_stage(project.clone(), Vec::new(), true).unwrap();
        git_commit(project.clone(), "first".to_string()).unwrap();
        let mut command = git(&project).unwrap();
        command.args(["ls-files"]);
        assert_eq!(run(command).unwrap().trim(), "src/main.rs");
        assert_eq!(git_log(project.clone()).unwrap()[0].subject, "first");
        assert!(git_status(project.clone()).unwrap().files.is_empty());

        // A change shows as a diff, is staged by name, and taken back out.
        fs::write(dir.join("src/main.rs"), "fn main() { run() }\n").unwrap();
        let diff = git_diff(project.clone(), "src/main.rs".to_string(), false).unwrap();
        assert!(diff.contains("+fn main() { run() }"));
        git_stage(project.clone(), vec!["src/main.rs".to_string()], true).unwrap();
        assert_eq!(git_status(project.clone()).unwrap().files[0].index, "M");
        git_stage(project.clone(), vec!["src/main.rs".to_string()], false).unwrap();
        assert_eq!(git_status(project.clone()).unwrap().files[0].index, ".");
        assert!(git_stage(project.clone(), vec!["CLAUDE.md".to_string()], true).is_err());

        // AI content committed from elsewhere is reported, and can be untracked.
        let mut command = git(&project).unwrap();
        command.args(["add", "-f", "CLAUDE.md"]);
        run(command).unwrap();
        let mut command = git(&project).unwrap();
        command.args(["commit", "-q", "-m", "ai"]);
        run(command).unwrap();
        assert_eq!(git_status(project.clone()).unwrap().tracked_ai, ["CLAUDE.md"]);
        git_untrack_ai(project.clone()).unwrap();
        assert_eq!(git_status(project.clone()).unwrap().tracked_ai_count, 0);
        assert!(dir.join("CLAUDE.md").is_file());

        git_switch(project.clone(), "feature/x".to_string(), true).unwrap();
        assert_eq!(git_status(project.clone()).unwrap().branch, "feature/x");
        assert!(git_branches(project.clone()).unwrap().contains(&"feature/x".to_string()));
        assert!(git_switch(project.clone(), "--bad".to_string(), true).is_err());
        assert!(git_set_identity(project.clone(), "".to_string(), "a@b.c".to_string()).is_err());
        assert!(git_set_identity(project.clone(), "Me".to_string(), "nowhere".to_string()).is_err());
        let _ = fs::remove_dir_all(&dir);
    }
}
