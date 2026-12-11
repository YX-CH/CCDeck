import { useMemo, useRef, useState } from "react";
import {
  activate,
  closeConversation,
  deleteSession,
  newConversation,
  openSession,
} from "../lib/controller";
import { useFlip } from "../lib/flip";
import { formatAgo } from "../lib/format";
import { useNow } from "../lib/hooks";
import { projectId } from "../lib/format";
import { findProject, type SessionRow } from "../lib/projects";
import { setCollapsed, showSideTab, useSide, type SideTab } from "../lib/sidebar";
import { useApp } from "../lib/store";
import type { Conv } from "../lib/types";
import { Segmented } from "./Controls";
import { FileTree } from "./FileTree";
import { Icon, StateIcon } from "./Icon";

/** How often the relative times are refreshed. */
const AGO_REFRESH_MS = 60_000;

function SessionItem({
  row,
  active,
  now,
}: {
  row: SessionRow;
  active: boolean;
  now: number;
}) {
  const { convKey } = row;
  const select = () => {
    if (convKey) activate(convKey);
    else if (row.meta) void openSession(row.meta);
  };
  // A stored session is removed for good; one that has no transcript yet has
  // nothing to remove, so it is only closed.
  const stored = row.meta !== undefined;
  const [confirming, setConfirming] = useState(false);
  const remove = () => {
    if (stored) void deleteSession(row.sessionId, convKey);
    else if (convKey) closeConversation(convKey);
  };
  return (
    <li
      className="row session"
      data-active={active || undefined}
      data-flip={row.sessionId}
    >
      <button className="row-main" onClick={select} aria-current={active || undefined}>
        <StateIcon kind={row.phase} />
        <span className="row-title">{row.title}</span>
        {row.external && (
          <span className="row-mark" title={row.remote ? "在其他设备上运行" : "在外部终端中运行"}>
            <Icon name={row.remote ? "devices" : "terminal"} />
          </span>
        )}
        {row.modifiedMs !== undefined && (
          <span className="row-meta">{formatAgo(row.modifiedMs, now)}</span>
        )}
      </button>
      {(stored || convKey) && (
        <button
          className="icon-btn row-action"
          data-confirming={confirming || undefined}
          onClick={() => {
            if (!stored || confirming) {
              setConfirming(false);
              remove();
            } else {
              setConfirming(true);
            }
          }}
          onBlur={() => setConfirming(false)}
          onPointerLeave={() => setConfirming(false)}
          title={stored ? (confirming ? "确认删除会话" : "删除会话") : "关闭会话"}
          aria-label={stored ? (confirming ? "确认删除会话" : "删除会话") : "关闭会话"}
        >
          {stored ? (
            <span className="swap" data-on={confirming || undefined}>
              <Icon name="trash" />
              <Icon name="check" />
            </span>
          ) : (
            // Nothing to confirm, so nothing to swap to: a swap of one would
            // hide its only icon.
            <Icon name="close" />
          )}
        </button>
      )}
    </li>
  );
}

/** The sessions of one project, newest first (UI-DESIGN §6.1). */
function SessionList({ cwd }: { cwd: string }) {
  const state = useApp((s) => s);
  const project = useMemo(
    () => findProject(state, cwd),
    // Only these parts of the state shape the list.
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [state.convs, state.order, state.history, state.live, cwd],
  );
  const rows = project?.sessions ?? [];
  const activeKey = state.activeKey;
  const active =
    activeKey && state.convs[activeKey] && projectId(state.convs[activeKey].cwd) === projectId(cwd)
      ? activeKey
      : null;
  const now = useNow(true, AGO_REFRESH_MS);
  // The list is ordered by when each session was last spoken in; when that
  // order changes between renders, the rows that moved slide to their place.
  const list = useRef<HTMLUListElement>(null);
  useFlip(list, [rows.map((row) => `${row.sessionId}:${row.modifiedMs ?? 0}`).join()]);

  return (
    <nav className="rail-scroll" aria-label="会话">
      {rows.length === 0 ? (
        <div className="rail-empty">无会话</div>
      ) : (
        <ul ref={list}>
          {rows.map((row) => (
            <SessionItem
              key={row.sessionId}
              row={row}
              active={row.convKey !== undefined && row.convKey === active}
              now={now}
            />
          ))}
        </ul>
      )}
    </nav>
  );
}

/**
 * Beside the conversation (UI-DESIGN §6.1): the project's sessions or its
 * files, one at a time, on a sidebar that folds down to a strip of icons.
 */
export function SessionRail({ cwd, conv }: { cwd: string; conv?: Conv }) {
  const { collapsed, tab } = useSide();
  const [reload, setReload] = useState(0);

  if (collapsed) {
    return (
      <aside className="session-rail side-strip" aria-label="侧边栏">
        <button
          className="icon-btn"
          onClick={() => setCollapsed(false)}
          title="展开侧边栏"
          aria-label="展开侧边栏"
        >
          <Icon name="sidebar" />
        </button>
        <button
          className="icon-btn"
          data-active={tab === "sessions" || undefined}
          onClick={() => showSideTab("sessions")}
          title="会话"
          aria-label="会话"
        >
          <Icon name="message" />
        </button>
        <button
          className="icon-btn"
          data-active={tab === "files" || undefined}
          onClick={() => showSideTab("files")}
          title="文件"
          aria-label="文件"
        >
          <Icon name="folder" />
        </button>
        <button
          className="icon-btn"
          onClick={() => newConversation(cwd)}
          title="新建会话"
          aria-label="新建会话"
        >
          <Icon name="plus" />
        </button>
      </aside>
    );
  }

  return (
    <aside className="session-rail" aria-label="侧边栏">
      <div className="rail-head">
        <Segmented<SideTab>
          label="侧边栏"
          value={tab}
          onChange={showSideTab}
          segments={[
            { value: "sessions", label: "会话" },
            { value: "files", label: "文件" },
          ]}
        />
        {tab === "sessions" ? (
          <button
            className="icon-btn"
            onClick={() => newConversation(cwd)}
            title="新建会话"
            aria-label="新建会话"
          >
            <Icon name="plus" />
          </button>
        ) : (
          <button
            className="icon-btn"
            onClick={() => setReload((n) => n + 1)}
            title="刷新文件"
            aria-label="刷新文件"
          >
            <Icon name="refresh" />
          </button>
        )}
        <button
          className="icon-btn rail-fold"
          onClick={() => setCollapsed(true)}
          title="收起侧边栏"
          aria-label="收起侧边栏"
        >
          <Icon name="sidebar" />
        </button>
      </div>
      <div className="side-pane" key={tab}>
        {tab === "sessions" ? (
          <SessionList cwd={cwd} />
        ) : (
          <FileTree key={projectId(cwd)} cwd={cwd} conv={conv} reload={reload} />
        )}
      </div>
    </aside>
  );
}
