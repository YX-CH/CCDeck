import { useEffect, useMemo, useRef, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { open, save } from "@tauri-apps/plugin-dialog";
import { removeProject, setRemotePanel } from "../lib/controller";
import { formatAgo } from "../lib/format";
import { useNow } from "../lib/hooks";
import { openProject } from "../lib/nav";
import { projectSummaries } from "../lib/projects";
import { useApp } from "../lib/store";
import { BalancePanel } from "./BalancePanel";
import { EmptyState } from "./Controls";
import { GlobalSettings } from "./GlobalSettings";
import { Icon, StateIcon } from "./Icon";
import { RemotePanel } from "./RemotePanel";

/** How often the relative times are refreshed. */
const AGO_REFRESH_MS = 60_000;

/** Picks a project folder on this machine and opens it. */
export async function pickProject() {
  const folder = await open({ directory: true, title: "打开项目" });
  if (typeof folder === "string") openProject(folder);
}

/** What a package asks before it is written: whether keys travel with it. */
function ExportPrompt({
  name,
  onChoose,
  onCancel,
}: {
  name: string;
  onChoose: (includeSecrets: boolean) => void;
  onCancel: () => void;
}) {
  return (
    <div className="dialog-backdrop" role="presentation" onPointerDown={onCancel}>
      <div
        className="dialog"
        role="dialog"
        aria-modal="true"
        aria-label="导出项目"
        onPointerDown={(e) => e.stopPropagation()}
      >
        <h2 className="dialog-title">导出 {name}</h2>
        <p className="dialog-text">
          包里会带上项目文件、会话、记忆、技能和 MCP 配置。API 密钥和令牌可以留在原处。
        </p>
        <div className="dialog-actions">
          <button className="btn accent" onClick={() => onChoose(true)}>
            保留密钥
          </button>
          <button className="btn" onClick={() => onChoose(false)}>
            剔除密钥
          </button>
          <button className="btn ghost" onClick={onCancel}>
            取消
          </button>
        </div>
      </div>
    </div>
  );
}

/** Cloning a repository: its address, then the folder it lands in. */
function ClonePrompt({ onClose }: { onClose: () => void }) {
  const [url, setUrl] = useState("");
  const [working, setWorking] = useState(false);
  const [error, setError] = useState("");

  const cancel = () => {
    if (!working) onClose();
  };

  const clone = async () => {
    try {
      const parent = await open({ directory: true, title: "克隆到" });
      if (typeof parent !== "string") return;
      setWorking(true);
      setError("");
      const dest = await invoke<string>("git_clone", { url, parent });
      onClose();
      openProject(dest);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setWorking(false);
    }
  };

  return (
    <div className="dialog-backdrop" role="presentation" onPointerDown={cancel}>
      <form
        className="dialog"
        role="dialog"
        aria-modal="true"
        aria-label="克隆项目"
        onPointerDown={(e) => e.stopPropagation()}
        onKeyDown={(e) => {
          if (e.key === "Escape") cancel();
        }}
        onSubmit={(e) => {
          e.preventDefault();
          void clone();
        }}
      >
        <h2 className="dialog-title">克隆项目</h2>
        <input
          className="field"
          value={url}
          placeholder="仓库地址"
          spellCheck={false}
          autoFocus
          aria-label="仓库地址"
          onChange={(e) => setUrl(e.target.value)}
        />
        {error && (
          <div className="remote-error" role="alert">
            <StateIcon kind="failed" still />
            {error}
          </div>
        )}
        <div className="dialog-actions">
          <button type="submit" className="btn accent" disabled={working || !url.trim()}>
            {working && <StateIcon kind="tool" label="克隆中" />}
            克隆
          </button>
          <button type="button" className="btn ghost" disabled={working} onClick={cancel}>
            取消
          </button>
        </div>
      </form>
    </div>
  );
}

/** What removing a project asks first: it deletes sessions, and only them. */
function RemovePrompt({
  name,
  working,
  onConfirm,
  onCancel,
}: {
  name: string;
  working: boolean;
  onConfirm: () => void;
  onCancel: () => void;
}) {
  const cancel = () => {
    if (!working) onCancel();
  };
  return (
    <div className="dialog-backdrop" role="presentation" onPointerDown={cancel}>
      <div
        className="dialog"
        role="alertdialog"
        aria-modal="true"
        aria-label="移除项目"
        onPointerDown={(e) => e.stopPropagation()}
        onKeyDown={(e) => {
          if (e.key === "Escape") cancel();
        }}
      >
        <h2 className="dialog-title">移除 {name}</h2>
        <p className="dialog-text">
          项目的全部会话记录将被删除，无法恢复。项目文件、记忆、技能和 MCP
          配置不受影响。新建会话或再次打开后，项目重新列出。
        </p>
        <div className="dialog-actions">
          <button className="btn danger" disabled={working} onClick={onConfirm}>
            {working && <StateIcon kind="tool" label="移除中" />}
            移除
          </button>
          <button className="btn ghost" disabled={working} onClick={cancel} autoFocus>
            取消
          </button>
        </div>
      </div>
    </div>
  );
}

/**
 * The first level (UI-DESIGN §6.14): the projects this window can open, most
 * recently used first, and the machine-wide rows at its foot.
 */
export function ProjectHome() {
  const state = useApp((s) => s);
  const projects = useMemo(
    () => projectSummaries(state),
    // Only these parts of the state shape the list.
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [state.convs, state.order, state.history, state.live, state.target],
  );
  const now = useNow(true, AGO_REFRESH_MS);
  const remote = state.target !== undefined;
  /** The project waiting for the key question before it is packed. */
  const [exporting, setExporting] = useState<{ cwd: string; name: string; dest: string } | null>(
    null,
  );
  /** The project waiting for the question before its sessions are deleted. */
  const [removing, setRemoving] = useState<{ cwd: string; name: string } | null>(null);
  const [removeBusy, setRemoveBusy] = useState(false);
  const [cloning, setCloning] = useState(false);
  const [transferError, setTransferError] = useState("");
  const errorTimer = useRef<number | undefined>(undefined);

  const fail = (error: unknown) => {
    setTransferError(error instanceof Error ? error.message : String(error));
    window.clearTimeout(errorTimer.current);
    errorTimer.current = window.setTimeout(() => setTransferError(""), 6000);
  };

  useEffect(() => () => window.clearTimeout(errorTimer.current), []);

  /** Picks where a project's package goes, then asks about its keys. */
  const startExport = async (cwd: string, name: string) => {
    try {
      const dest = await save({
        title: "导出项目",
        defaultPath: `${name}.ccdeck`,
        filters: [{ name: "CCDeck 包", extensions: ["ccdeck"] }],
      });
      if (typeof dest !== "string") return;
      setExporting({ cwd, name, dest });
    } catch (error) {
      fail(error);
    }
  };

  const finishExport = (includeSecrets: boolean) => {
    if (!exporting) return;
    invoke("transfer_export", {
      project: exporting.cwd,
      dest: exporting.dest,
      includeSecrets,
    }).catch(fail);
    setExporting(null);
  };

  const finishRemove = async () => {
    if (!removing) return;
    setRemoveBusy(true);
    try {
      await removeProject(removing.cwd);
    } catch (error) {
      fail(error);
    } finally {
      setRemoveBusy(false);
      setRemoving(null);
    }
  };

  /** Picks a package and where its project should land on this machine. */
  const startImport = async () => {
    try {
      const path = await open({
        title: "导入项目",
        multiple: false,
        filters: [{ name: "CCDeck 包", extensions: ["ccdeck"] }],
      });
      if (typeof path !== "string") return;
      const parent = await open({ directory: true, title: "导入到" });
      if (typeof parent !== "string") return;
      await invoke("transfer_import", { path, parent });
    } catch (error) {
      fail(error);
    }
  };
  // A phone runs no sessions of its own; all it can show is another device's.
  const clientOnly = state.remote?.canHost === false;
  const canOpen = !remote && !clientOnly;
  const empty = projects.length === 0;

  return (
    <main className="home">
      <div className="home-inner">
        <header className="home-head">
          <div>
            <h1 className="home-title">{remote ? state.target?.name : "项目"}</h1>
            <div className="home-sub">
              {remote ? "会话运行在这台设备上" : "选择项目，打开它的功能、会话、记忆和终端"}
            </div>
          </div>
          {canOpen && (
            <div className="home-actions">
              <button className="btn" onClick={() => void startImport()} title="导入 .ccdeck 包">
                <Icon name="archive" />
                导入项目
              </button>
              <button className="btn" onClick={() => setCloning(true)} title="从 Git 仓库克隆">
                <Icon name="branch" />
                克隆项目
              </button>
              <button className="btn" onClick={() => void pickProject()}>
                <Icon name="folder" />
                打开项目
              </button>
            </div>
          )}
        </header>

        {clientOnly && !remote ? (
          <EmptyState icon="devices" title="未连接设备">
            <button className="btn" onClick={() => setRemotePanel(true)}>
              连接设备
            </button>
          </EmptyState>
        ) : empty ? (
          state.historyLoading ? (
            <div className="home-loading" role="status" aria-label="读取项目">
              <StateIcon kind="tool" />
            </div>
          ) : (
            <EmptyState icon="folder" title="无项目">
              {canOpen && (
                <button className="btn" onClick={() => void pickProject()}>
                  打开项目
                </button>
              )}
            </EmptyState>
          )
        ) : (
          <ul className="home-list" aria-label="项目">
            {projects.map((project) => (
              <li className="row home-project" key={project.id}>
                <button
                  className="row-main"
                  onClick={() => openProject(project.cwd)}
                  title={project.cwd}
                >
                  <span className="home-project-state">
                    {project.phase !== "idle" ? (
                      <StateIcon kind={project.phase} />
                    ) : (
                      <Icon name="folder" />
                    )}
                  </span>
                  <span className="home-project-text">
                    <span className="row-title">{project.name}</span>
                    <span className="row-sub">{project.cwd}</span>
                  </span>
                  <span className="row-meta">{project.sessions.length}</span>
                  <span className="row-meta home-time">
                    {project.lastUsed ? formatAgo(project.lastUsed, now) : ""}
                  </span>
                </button>
                <span className="row-actions">
                  {canOpen && (
                    <button
                      className="icon-btn row-action"
                      onClick={() => void startExport(project.cwd, project.name)}
                      title="导出项目"
                      aria-label="导出项目"
                    >
                      <Icon name="archive" />
                    </button>
                  )}
                  <button
                    className="icon-btn row-action"
                    onClick={() => setRemoving({ cwd: project.cwd, name: project.name })}
                    title="移除项目"
                    aria-label="移除项目"
                  >
                    <Icon name="trash" />
                  </button>
                </span>
              </li>
            ))}
          </ul>
        )}

        {transferError && (
          <div className="home-error" role="alert">
            <StateIcon kind="failed" still />
            {transferError}
          </div>
        )}

        <footer className="home-foot">
          <BalancePanel />
          <RemotePanel />
          <GlobalSettings host={!clientOnly} />
        </footer>
      </div>
      {cloning && <ClonePrompt onClose={() => setCloning(false)} />}
      {removing && (
        <RemovePrompt
          name={removing.name}
          working={removeBusy}
          onConfirm={() => void finishRemove()}
          onCancel={() => setRemoving(null)}
        />
      )}
      {exporting && (
        <ExportPrompt
          name={exporting.name}
          onChoose={finishExport}
          onCancel={() => setExporting(null)}
        />
      )}
    </main>
  );
}
