import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { FormEvent } from "react";
import { invoke } from "@tauri-apps/api/core";
import { open as pickFiles } from "@tauri-apps/plugin-dialog";
import { openUrl } from "@tauri-apps/plugin-opener";
import { baseName, formatAgo } from "../lib/format";
import { useNow } from "../lib/hooks";
import { useApp } from "../lib/store";
import { call } from "../lib/transport";
import { EmptyState, Menu } from "./Controls";
import { Icon, StateIcon } from "./Icon";

/**
 * Source control of the project (UI-DESIGN §6.20): what changed, staging and
 * committing, branches, and pushing to and pulling from its remote. Only the
 * project's source is managed; AI content (`.claude/`, `CLAUDE.md`,
 * `.mcp.json`) is kept out by the device the project is on.
 *
 * Signing in to GitHub, making a repository and publishing a release belong
 * to this device's own projects, not to those of a connected one.
 */

interface FileChange {
  path: string;
  /** What is staged: a status letter, or "." for nothing. */
  index: string;
  /** What is not staged: a status letter, "?" for a new file, or ".". */
  worktree: string;
}

interface GitStatus {
  repo: boolean;
  branch: string;
  hasCommits: boolean;
  upstream?: string | null;
  ahead: number;
  behind: number;
  remote?: string | null;
  github?: string | null;
  files: FileChange[];
  truncated: boolean;
  trackedAi: string[];
  trackedAiCount: number;
  /** Git knows whose name and address go on a commit. */
  identity: boolean;
}

interface Commit {
  hash: string;
  subject: string;
  author: string;
  timeMs: number;
}

/** Lines of a diff drawn at most; the rest is said to be left out. */
const MAX_DIFF_LINES = 4000;

const CHANGE_LABEL: Record<string, string> = {
  "?": "新增",
  A: "新增",
  M: "修改",
  T: "修改",
  D: "删除",
  R: "移动",
  C: "复制",
  U: "冲突",
};

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** The one word that says what happened to a file. */
function changeLabel(file: FileChange): string {
  const code = file.worktree !== "." ? file.worktree : file.index;
  return CHANGE_LABEL[code] ?? code;
}

function lineKind(line: string): string | undefined {
  if (line.startsWith("+") && !line.startsWith("+++")) return "add";
  if (line.startsWith("-") && !line.startsWith("---")) return "del";
  if (line.startsWith("@@")) return "hunk";
  return undefined;
}

function Diff({ text }: { text: string }) {
  const lines = useMemo(() => text.split("\n"), [text]);
  const shown = lines.slice(0, MAX_DIFF_LINES);
  return (
    <pre className="git-diff">
      {shown.map((line, i) => (
        <span className="git-line" data-kind={lineKind(line)} key={i}>
          {line || " "}
        </span>
      ))}
      {lines.length > shown.length && <span className="git-line" data-kind="hunk">…</span>}
    </pre>
  );
}

/** What a release asks for: where it goes, its tag, and the files it carries. */
function ReleasePrompt({
  repo: suggested,
  onClose,
}: {
  repo: string;
  onClose: () => void;
}) {
  const [repo, setRepo] = useState(suggested);
  const [tag, setTag] = useState("");
  const [notes, setNotes] = useState("");
  const [files, setFiles] = useState<string[]>([]);
  const [working, setWorking] = useState(false);
  const [error, setError] = useState("");
  const [page, setPage] = useState("");

  const cancel = () => {
    if (!working) onClose();
  };

  const add = async () => {
    try {
      const picked = await pickFiles({ title: "添加文件", multiple: true });
      const list = Array.isArray(picked) ? picked : typeof picked === "string" ? [picked] : [];
      setFiles((before) => [...before, ...list.filter((f) => !before.includes(f))]);
    } catch (e) {
      setError(errorText(e));
    }
  };

  const publish = async (e: FormEvent) => {
    e.preventDefault();
    setWorking(true);
    setError("");
    try {
      setPage(await invoke<string>("git_release", { repo, tag, title: "", notes, files }));
    } catch (err) {
      setError(errorText(err));
    } finally {
      setWorking(false);
    }
  };

  return (
    <div className="dialog-backdrop" role="presentation" onPointerDown={cancel}>
      <form
        className="dialog git-release"
        role="dialog"
        aria-modal="true"
        aria-label="发布版本"
        onPointerDown={(e) => e.stopPropagation()}
        onKeyDown={(e) => {
          if (e.key === "Escape") cancel();
        }}
        onSubmit={(e) => void publish(e)}
      >
        <h2 className="dialog-title">发布版本</h2>
        {page ? (
          <>
            <p className="dialog-text git-done">
              <StateIcon kind="done" still />
              {tag} 已发布到 {repo}
            </p>
            <div className="dialog-actions">
              <button type="button" className="btn accent" onClick={() => void openUrl(page)}>
                打开页面
              </button>
              <button type="button" className="btn ghost" onClick={onClose}>
                关闭
              </button>
            </div>
          </>
        ) : (
          <>
            <p className="dialog-text">仓库不存在时，在登录的账号下新建为公开仓库</p>
            <input
              className="field"
              value={repo}
              placeholder="账号/仓库名"
              spellCheck={false}
              autoFocus
              aria-label="仓库"
              onChange={(e) => setRepo(e.target.value)}
            />
            <input
              className="field"
              value={tag}
              placeholder="标签，如 v0.1.0"
              spellCheck={false}
              aria-label="标签"
              onChange={(e) => setTag(e.target.value)}
            />
            <textarea
              className="field git-message"
              value={notes}
              placeholder="更新说明"
              aria-label="更新说明"
              onChange={(e) => setNotes(e.target.value)}
            />
            {files.length > 0 && (
              <ul className="git-attachments">
                {files.map((file) => (
                  <li className="row" key={file}>
                    <span className="row-main git-static" title={file}>
                      <Icon name="file" />
                      <span className="row-title">{baseName(file)}</span>
                    </span>
                    <button
                      type="button"
                      className="icon-btn"
                      disabled={working}
                      onClick={() => setFiles((before) => before.filter((f) => f !== file))}
                      title="移除文件"
                      aria-label="移除文件"
                    >
                      <Icon name="close" />
                    </button>
                  </li>
                ))}
              </ul>
            )}
            {error && (
              <div className="remote-error" role="alert">
                <StateIcon kind="failed" still />
                {error}
              </div>
            )}
            <div className="dialog-actions">
              <button
                type="submit"
                className="btn accent"
                disabled={working || !repo.trim() || !tag.trim()}
              >
                {working && <StateIcon kind="tool" label="发布中" />}
                发布
              </button>
              <button type="button" className="btn" disabled={working} onClick={() => void add()}>
                添加文件
              </button>
              <button type="button" className="btn ghost" disabled={working} onClick={cancel}>
                取消
              </button>
            </div>
          </>
        )}
      </form>
    </div>
  );
}

/** The project's remote and the GitHub account, above the diff. */
function RemoteBar({
  project,
  status,
  busy,
  run,
}: {
  project: string;
  status: GitStatus;
  busy: string;
  run: (name: string, action: () => Promise<unknown>) => Promise<void>;
}) {
  /** Undefined until asked; null when nobody is signed in. */
  const [account, setAccount] = useState<string | null | undefined>(undefined);
  const [creating, setCreating] = useState(false);
  const [name, setName] = useState(() => baseName(project));
  const [isPrivate, setPrivate] = useState(true);
  const [releasing, setReleasing] = useState(false);

  useEffect(() => {
    invoke<string | null>("git_account", { login: false }).then(setAccount, () => setAccount(null));
  }, []);

  const login = () =>
    run("login", async () => setAccount(await invoke<string | null>("git_account", { login: true })));

  const create = (e: FormEvent) => {
    e.preventDefault();
    void run("publish", async () => {
      await invoke("git_publish", { project, name, private: isPrivate });
      setCreating(false);
    });
  };

  return (
    <div className="git-bar">
      {account ? (
        <span className="git-account" title="git 凭据管理器中的 GitHub 账号">
          <span className="row-mark" data-on>
            <Icon name="user" />
          </span>
          {account}
        </span>
      ) : (
        <button
          className="btn"
          disabled={account === undefined || busy !== ""}
          onClick={() => void login()}
          title="经 git 凭据管理器在浏览器中登录"
        >
          {busy === "login" && <StateIcon kind="waiting" />}
          GitHub登录
        </button>
      )}
      {status.remote ? (
        <span className="git-remote" title={status.remote}>
          {status.github ?? status.remote}
        </span>
      ) : creating ? (
        <form className="git-create" onSubmit={create}>
          <input
            className="field"
            value={name}
            placeholder="仓库名"
            spellCheck={false}
            autoFocus
            aria-label="仓库名"
            onChange={(e) => setName(e.target.value)}
          />
          <label className="switch-row" title="关闭后任何人都能看到这个仓库">
            <span>私有</span>
            <input
              type="checkbox"
              role="switch"
              className="switch"
              checked={isPrivate}
              onChange={(e) => setPrivate(e.target.checked)}
            />
          </label>
          <button type="submit" className="btn accent" disabled={busy !== "" || !name.trim()}>
            {busy === "publish" && <StateIcon kind="tool" label="创建中" />}
            创建
          </button>
          <button type="button" className="btn ghost" onClick={() => setCreating(false)}>
            取消
          </button>
        </form>
      ) : (
        <>
          <span className="git-remote">无远程仓库</span>
          <button
            className="btn"
            disabled={busy !== ""}
            onClick={() => setCreating(true)}
            title="在 GitHub 上新建仓库并推送"
          >
            新建仓库
          </button>
        </>
      )}
      <button
        className="btn git-bar-end"
        onClick={() => setReleasing(true)}
        title="在 GitHub 上发布带文件的版本"
      >
        <Icon name="upload" />
        发布版本
      </button>
      {releasing && (
        <ReleasePrompt repo={status.github ?? ""} onClose={() => setReleasing(false)} />
      )}
    </div>
  );
}

export function GitPane({ project }: { project: string }) {
  const remote = useApp((s) => Boolean(s.target));
  const [status, setStatus] = useState<GitStatus | null>(null);
  const [branches, setBranches] = useState<string[]>([]);
  const [log, setLog] = useState<Commit[]>([]);
  const [loading, setLoading] = useState(true);
  /** The operation under way, by name; empty when none is. */
  const [busy, setBusy] = useState("");
  const [error, setError] = useState("");
  /** Git itself could not be run. */
  const [unavailable, setUnavailable] = useState("");
  const [chosen, setChosen] = useState<string | null>(null);
  const [diff, setDiff] = useState("");
  const [message, setMessage] = useState("");
  const [branching, setBranching] = useState(false);
  const [branchName, setBranchName] = useState("");
  const [authorName, setAuthorName] = useState("");
  const [authorEmail, setAuthorEmail] = useState("");
  const now = useNow(true, 60_000);
  // Only the newest reading counts when several are under way.
  const reading = useRef(0);

  const load = useCallback(async () => {
    const turn = ++reading.current;
    setLoading(true);
    try {
      const next = await call<GitStatus>("git_status", { project });
      const [names, commits] = next.repo
        ? await Promise.all([
            call<string[]>("git_branches", { project }),
            call<Commit[]>("git_log", { project }),
          ])
        : [[], []];
      if (turn !== reading.current) return;
      setStatus(next);
      setBranches(names);
      setLog(commits);
      setUnavailable("");
    } catch (e) {
      if (turn === reading.current) setUnavailable(errorText(e));
    } finally {
      if (turn === reading.current) setLoading(false);
    }
  }, [project]);

  useEffect(() => {
    void load();
    // Files change outside this view: in the session, the terminal, an editor.
    const onFocus = () => void load();
    window.addEventListener("focus", onFocus);
    return () => window.removeEventListener("focus", onFocus);
  }, [load]);

  const files = status?.files ?? [];
  const chosenFile = files.find((f) => f.path === chosen);
  const chosenKey = chosenFile ? `${chosenFile.path}:${chosenFile.index}${chosenFile.worktree}` : "";

  useEffect(() => {
    if (!chosenFile) {
      setDiff("");
      return;
    }
    let current = true;
    call<string>("git_diff", {
      project,
      path: chosenFile.path,
      untracked: chosenFile.worktree === "?",
    }).then(
      (text) => current && setDiff(text),
      (e) => current && setDiff(errorText(e)),
    );
    return () => {
      current = false;
    };
    // The file and its state decide the diff; the object is new on every reading.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [project, chosenKey, status]);

  /** Runs one operation, then reads the project again whatever came of it. */
  const run = async (name: string, action: () => Promise<unknown>) => {
    if (busy) return;
    setBusy(name);
    try {
      await action();
      setError("");
    } catch (e) {
      setError(errorText(e));
    } finally {
      setBusy("");
      await load();
    }
  };

  const staged = files.filter((f) => f.index !== "." && f.index !== "U");
  const allStaged = files.length > 0 && files.every((f) => f.index !== "." && f.worktree === ".");

  const commit = (e: FormEvent) => {
    e.preventDefault();
    void run("commit", async () => {
      // Nothing picked out means everything: the usual case.
      if (staged.length === 0) await call("git_stage", { project, paths: [], staged: true });
      await call("git_commit", { project, message });
      setMessage("");
    });
  };

  const createBranch = (e: FormEvent) => {
    e.preventDefault();
    void run("branch", async () => {
      await call("git_switch", { project, branch: branchName, create: true });
      setBranching(false);
      setBranchName("");
    });
  };

  if (unavailable) {
    return (
      <section className="settings-view">
        <EmptyState icon="alert" title="无法使用">
          {unavailable}
        </EmptyState>
      </section>
    );
  }

  if (!status) {
    return (
      <section className="settings-view">
        <div className="home-loading" role="status" aria-label="读取仓库">
          <StateIcon kind="tool" />
        </div>
      </section>
    );
  }

  if (!status.repo) {
    return (
      <section className="settings-view">
        <EmptyState icon="branch" title="未启用 Git">
          <button
            className="btn"
            disabled={busy !== ""}
            onClick={() => void run("init", () => call("git_init", { project }))}
            title="在项目中新建仓库。AI 内容不纳入"
          >
            启用
          </button>
          {error && <span className="git-note">{error}</span>}
        </EmptyState>
      </section>
    );
  }

  return (
    <section className="memory git">
      <div className="memory-list">
        <div className="memory-list-head git-head">
          <Menu
            label="分支"
            value={status.branch}
            options={(status.branch && !branches.includes(status.branch)
              ? [status.branch, ...branches]
              : branches
            ).map((name) => ({ value: name, label: name }))}
            onChange={(branch) =>
              branch !== status.branch &&
              void run("branch", () => call("git_switch", { project, branch, create: false }))
            }
            disabled={busy !== "" || branches.length === 0}
            title={status.branch ? "切换分支" : "未在分支上"}
            icon={<Icon name="branch" />}
            align="start"
          />
          <span className="git-spacer" />
          <button
            className="icon-btn"
            onClick={() => setBranching(!branching)}
            disabled={busy !== ""}
            title="新建分支"
            aria-label="新建分支"
          >
            <Icon name="plus" />
          </button>
          <button
            className="icon-btn git-sync"
            onClick={() => void run("pull", () => call("git_pull", { project }))}
            disabled={busy !== "" || !status.upstream}
            title={status.behind ? `拉取 ${status.behind} 个提交` : "拉取"}
            aria-label="拉取"
          >
            {busy === "pull" ? <StateIcon kind="tool" label="拉取中" /> : <Icon name="download" />}
            {status.behind > 0 && <span className="git-count num">{status.behind}</span>}
          </button>
          <button
            className="icon-btn git-sync"
            onClick={() => void run("push", () => call("git_push", { project }))}
            disabled={busy !== "" || !status.remote || !status.hasCommits}
            title={
              !status.remote ? "无远程仓库" : status.ahead ? `推送 ${status.ahead} 个提交` : "推送"
            }
            aria-label="推送"
          >
            {busy === "push" ? <StateIcon kind="tool" label="推送中" /> : <Icon name="upload" />}
            {status.ahead > 0 && <span className="git-count num">{status.ahead}</span>}
          </button>
          <button
            className="icon-btn"
            onClick={() => void load()}
            disabled={loading}
            title="刷新"
            aria-label="刷新"
          >
            <Icon name="refresh" spin={loading} />
          </button>
        </div>

        {branching && (
          <form className="remote-connect" onSubmit={createBranch}>
            <input
              className="field"
              value={branchName}
              placeholder="分支名"
              spellCheck={false}
              autoFocus
              aria-label="分支名"
              onChange={(e) => setBranchName(e.target.value)}
            />
            <button type="submit" className="btn" disabled={busy !== "" || !branchName.trim()}>
              新建
            </button>
          </form>
        )}

        {error && (
          <div className="remote-error" role="alert">
            <StateIcon kind="failed" still />
            {error}
          </div>
        )}

        {status.trackedAiCount > 0 && (
          <div className="git-warning" title={status.trackedAi.join("\n")}>
            <StateIcon kind="waiting" still />
            <span>仓库中已有 {status.trackedAiCount} 个 AI 文件</span>
            <button
              className="btn"
              disabled={busy !== ""}
              onClick={() => void run("untrack", () => call("git_untrack_ai", { project }))}
              title="不再纳入仓库，文件保留在本机。提交后生效"
            >
              移出仓库
            </button>
          </div>
        )}

        <div className="memory-groups">
          <div>
            <h3 className="group-title">
              更改 <span className="num">{files.length}</span>
              <span className="git-spacer" />
              {files.length > 0 && (
                <button
                  className="icon-btn git-check"
                  data-on={staged.length > 0 || undefined}
                  data-partial={(staged.length > 0 && !allStaged) || undefined}
                  disabled={busy !== ""}
                  onClick={() =>
                    void run("stage", () =>
                      call("git_stage", { project, paths: [], staged: !allStaged }),
                    )
                  }
                  title={allStaged ? "全不选" : "全选"}
                  aria-label={allStaged ? "全不选" : "全选"}
                  aria-pressed={allStaged}
                >
                  <Icon name="check" />
                </button>
              )}
            </h3>
            {files.length === 0 ? (
              <div className="settings-empty">无更改</div>
            ) : (
              <ul>
                {files.map((file) => {
                  const on = file.index !== "." && file.index !== "U";
                  return (
                    <li
                      className="row git-file"
                      data-active={chosen === file.path || undefined}
                      key={file.path}
                    >
                      <button
                        className="row-main"
                        onClick={() => setChosen(file.path)}
                        aria-current={chosen === file.path || undefined}
                        title={file.path}
                      >
                        <span className="row-title">{file.path}</span>
                        <span className="row-meta" data-warn={file.index === "U" || undefined}>
                          {changeLabel(file)}
                        </span>
                      </button>
                      <button
                        className="icon-btn git-check"
                        data-on={on || undefined}
                        data-partial={(on && file.worktree !== ".") || undefined}
                        disabled={busy !== ""}
                        onClick={() =>
                          void run("stage", () =>
                            call("git_stage", {
                              project,
                              paths: [file.path],
                              staged: !on || file.worktree !== ".",
                            }),
                          )
                        }
                        title={on && file.worktree === "." ? "取消暂存" : "暂存"}
                        aria-label={on && file.worktree === "." ? "取消暂存" : "暂存"}
                        aria-pressed={on}
                      >
                        <Icon name="check" />
                      </button>
                    </li>
                  );
                })}
              </ul>
            )}
            {status.truncated && <div className="settings-empty">更改过多，未全部列出</div>}
          </div>

          <div>
            <h3 className="group-title">
              历史 <span className="num">{log.length}</span>
            </h3>
            {log.length === 0 ? (
              <div className="settings-empty">无提交</div>
            ) : (
              <ul>
                {log.map((entry) => (
                  <li className="row" key={entry.hash}>
                    <span
                      className="row-main git-static"
                      title={`${entry.hash} · ${entry.author}\n${entry.subject}`}
                    >
                      <span className="row-title">{entry.subject}</span>
                      <span className="row-meta">{formatAgo(entry.timeMs, now)}</span>
                    </span>
                  </li>
                ))}
              </ul>
            )}
          </div>
        </div>

        {!status.identity && (
          <form
            className="git-commit"
            onSubmit={(e) => {
              e.preventDefault();
              void run("identity", () =>
                call("git_set_identity", { project, name: authorName, email: authorEmail }),
              );
            }}
          >
            <h3 className="group-title" title="写入 git 的全局配置，对这台设备上的所有仓库生效">
              提交者
            </h3>
            <input
              className="field"
              value={authorName}
              placeholder="名称"
              spellCheck={false}
              aria-label="提交者名称"
              onChange={(e) => setAuthorName(e.target.value)}
            />
            <input
              className="field"
              value={authorEmail}
              placeholder="邮箱"
              spellCheck={false}
              aria-label="提交者邮箱"
              onChange={(e) => setAuthorEmail(e.target.value)}
            />
            <button
              type="submit"
              className="btn wide"
              disabled={busy !== "" || !authorName.trim() || !authorEmail.trim()}
            >
              保存
            </button>
          </form>
        )}

        <form className="git-commit" onSubmit={commit}>
          <textarea
            className="field git-message"
            value={message}
            placeholder="提交说明"
            aria-label="提交说明"
            onChange={(e) => setMessage(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Enter" && (e.ctrlKey || e.metaKey)) e.currentTarget.form?.requestSubmit();
            }}
          />
          <button
            type="submit"
            className="btn accent wide"
            disabled={busy !== "" || files.length === 0 || !message.trim()}
            title={staged.length === 0 ? "未暂存时提交全部更改（Ctrl+Enter）" : "提交已暂存的更改（Ctrl+Enter）"}
          >
            {busy === "commit" && <StateIcon kind="tool" label="提交中" />}
            提交{staged.length > 0 ? ` ${staged.length}` : ""}
          </button>
        </form>
      </div>

      <div className="memory-editor">
        {!remote && <RemoteBar project={project} status={status} busy={busy} run={run} />}
        {chosenFile ? (
          <>
            <div className="editor-head">
              <h2 className="pane-title">{baseName(chosenFile.path)}</h2>
              <span className="editor-meta" title={chosenFile.path}>
                {chosenFile.path} · {changeLabel(chosenFile)}
              </span>
            </div>
            <Diff text={diff} />
          </>
        ) : (
          <EmptyState icon="branch" title={files.length === 0 ? "无更改" : "选择文件"} />
        )}
      </div>
    </section>
  );
}
