import { useLayoutEffect, useMemo, useRef, useState, type CSSProperties } from "react";
import { fullControl } from "../lib/capabilities";
import { newConversation } from "../lib/controller";
import { baseName, projectId } from "../lib/format";
import { closeProject, openProjectSession, setTab } from "../lib/nav";
import { isWorking } from "../lib/phase";
import { findProject, peerProjects, type PeerTone } from "../lib/projects";
import { useSide } from "../lib/sidebar";
import { useApp, type AppState } from "../lib/store";
import type { Conv, ProjectTab } from "../lib/types";
import { Chat } from "./Chat";
import { EmptyState } from "./Controls";
import { FeatureList, FeaturePane } from "./FeaturePane";
import { GitPane } from "./GitPane";
import { Icon, StateIcon } from "./Icon";
import { MemoryPane } from "./MemoryPane";
import { NavIcon } from "./NavIcon";
import { ProjectTerminal } from "./ProjectTerminal";
import { SessionRail } from "./SessionRail";
import { SettingsPane } from "./SettingsPane";
import { RemoteNotice } from "./RemoteNotice";

const TABS: { value: ProjectTab; label: string }[] = [
  { value: "features", label: "功能" },
  { value: "chat", label: "对话" },
  { value: "memory", label: "记忆" },
  { value: "terminal", label: "终端" },
  { value: "git", label: "Git" },
  { value: "settings", label: "设置" },
];

/** The conversation of this project that the chat tab shows, if one is active. */
function activeConv(state: AppState, cwd: string): Conv | undefined {
  const conv = state.activeKey ? state.convs[state.activeKey] : undefined;
  return conv && projectId(conv.cwd) === projectId(cwd) ? conv : undefined;
}

function ChatTab({ cwd }: { cwd: string }) {
  const state = useApp((s) => s);
  const conv = activeConv(state, cwd);
  const project = useMemo(
    () => findProject(state, cwd),
    // Only these parts of the state shape the list.
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [state.convs, state.order, state.history, state.live, cwd],
  );
  const sessions = project?.sessions.length ?? 0;
  const { collapsed } = useSide();

  return (
    <div
      className="chat-workspace"
      data-state={conv ? "chat" : "list"}
      data-side={collapsed ? "collapsed" : undefined}
    >
      <SessionRail cwd={cwd} conv={conv} />
      {conv ? (
        <Chat conv={conv} />
      ) : (
        <section className="chat">
          <EmptyState icon="message" title={sessions === 0 ? "无会话" : "选择会话"}>
            {sessions === 0 && (
              <button className="btn" onClick={() => newConversation(cwd)}>
                新建会话
              </button>
            )}
          </EmptyState>
        </section>
      )}
    </div>
  );
}

function MemoryTab({ cwd }: { cwd: string }) {
  const state = useApp((s) => s);
  const conv = activeConv(state, cwd);
  // Memory belongs to the project; the session only names its data folder,
  // and the folder is derived from the project when there is no session.
  return <MemoryPane cwd={cwd} sessionId={conv?.sessionId ?? ""} />;
}

/** Other projects shown in the top bar at once; the rest are counted. */
const PEERS_SHOWN = 3;

const PEER_LABEL: Record<PeerTone, string> = {
  approval: "待审批",
  done: "已完成",
  working: "生成中",
};

/**
 * The other projects with something going on (UI-DESIGN §6.15): waiting for
 * the user (yellow), finished while unseen (green), or at work. A press opens
 * the session the state comes from.
 */
function PeerProjects({ cwd }: { cwd: string }) {
  const state = useApp((s) => s);
  const peers = useMemo(
    () => peerProjects(state, cwd),
    // Only these parts of the state shape the list.
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [state.convs, state.order, state.history, state.live, state.finished, state.target, cwd],
  );
  if (peers.length === 0) return null;

  const shown = peers.slice(0, PEERS_SHOWN);
  const rest = peers.slice(PEERS_SHOWN);
  const calls = peers.filter((p) => p.tone !== "working");

  return (
    <div className="peers" role="group" aria-label="其他项目">
      {shown.map((peer) => (
        <button
          key={`${peer.project.id}:${peer.tone}:${peer.stamp}`}
          className="peer"
          data-tone={peer.tone}
          onClick={() => openProjectSession(peer.project.cwd, peer.session)}
          title={`${peer.project.name} · ${peer.session.title} · ${PEER_LABEL[peer.tone]}`}
          aria-label={`${peer.project.name}：${PEER_LABEL[peer.tone]}`}
        >
          <StateIcon
            kind={peer.tone === "working" ? peer.session.phase : peer.tone}
            label={PEER_LABEL[peer.tone]}
          />
          <span className="peer-name">{peer.project.name}</span>
        </button>
      ))}
      {rest.length > 0 && (
        <span
          className="peer-more num"
          title={rest.map((p) => `${p.project.name} · ${PEER_LABEL[p.tone]}`).join("\n")}
        >
          +{rest.length}
        </span>
      )}
      <span className="sr-only" role="status" aria-live="polite">
        {calls.map((p) => `${p.project.name}${PEER_LABEL[p.tone]}`).join("，")}
      </span>
    </div>
  );
}

/**
 * One open project (UI-DESIGN §6.14): the top bar switches between its
 * features, conversations, memory and terminal; the project list is one
 * step back.
 */
export function ProjectView({ cwd }: { cwd: string }) {
  const tab = useApp((s) => s.tab);
  const featureId = useApp((s) => s.featureId);
  const features = useApp((s) => s.features);
  const featuresLoading = useApp((s) => s.featuresLoading === true);
  const featureErrors = useApp((s) => s.featureErrors);
  const convs = useApp((s) => s.convs);
  const order = useApp((s) => s.order);
  const live = useApp((s) => s.live);

  const id = projectId(cwd);
  const projectConvs = useMemo(
    () => order.map((key) => convs[key]).filter((c) => c && projectId(c.cwd) === id),
    [order, convs, id],
  );
  const liveHere = useMemo(() => live.filter((l) => projectId(l.cwd) === id), [live, id]);
  const busy =
    projectConvs.some(isWorking) || liveHere.some((l) => l.status === "busy");
  const alert =
    projectConvs.some((c) => c.permissions.length > 0) ||
    liveHere.some((l) => l.waitingFor || l.status === "waiting");

  const feature = featureId ? features.find((f) => f.id === featureId) : undefined;
  // Why the features of a project on another device cannot be shown here, if
  // they cannot (6.11); a string, so the view re-renders only when it changes.
  const blocked = useApp(() => {
    const limit = fullControl();
    return limit.ok ? "" : (limit.reason ?? "无法连接服务端");
  });

  // The chosen view sits on a chip that slides between tabs; its position is
  // read from the chosen tab, and follows it when the bar or the labels resize.
  const tabs = useRef<HTMLElement>(null);
  const [thumb, setThumb] = useState<{ x: number; w: number } | null>(null);
  useLayoutEffect(() => {
    const bar = tabs.current;
    if (!bar) return;
    const measure = () => {
      const active = bar.querySelector<HTMLElement>(".tab[data-active]");
      if (!active) return;
      const box = bar.getBoundingClientRect();
      const chip = active.getBoundingClientRect();
      setThumb({ x: chip.left - box.left, w: chip.width });
    };
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(bar);
    bar.querySelectorAll(".tab").forEach((tab) => observer.observe(tab));
    return () => observer.disconnect();
  }, [tab]);

  return (
    <main className="workspace">
      <header className="topbar">
        <button
          className="icon-btn"
          onClick={closeProject}
          title="项目列表"
          aria-label="项目列表"
        >
          <Icon name="back" />
        </button>
        <div className="topbar-lead">
          <span className="topbar-name" title={cwd}>
            {baseName(cwd)}
          </span>
          <PeerProjects cwd={cwd} />
        </div>
        <nav className="tabs" role="tablist" aria-label="项目视图" ref={tabs}>
          {thumb && (
            <span
              className="tab-thumb"
              aria-hidden="true"
              style={
                {
                  "--tab-x": `${thumb.x}px`,
                  "--tab-w": `${thumb.w}px`,
                } as CSSProperties
              }
            />
          )}
          {TABS.map((item) => {
            const selected = tab === item.value;
            return (
              <button
                key={item.value}
                className="tab"
                role="tab"
                aria-selected={selected}
                data-active={selected || undefined}
                onClick={() => setTab(item.value)}
              >
                <NavIcon
                  tab={item.value}
                  active={selected}
                  busy={
                    item.value === "features"
                      ? featuresLoading
                      : item.value === "chat"
                        ? busy
                        : item.value === "terminal"
                          ? selected
                          : false
                  }
                  alert={item.value === "chat" && alert}
                />
                <span className="tab-label">{item.label}</span>
              </button>
            );
          })}
        </nav>
        <span className="topbar-tail">
          {featureErrors.length > 0 && tab !== "features" && (
            <span className="row-mark" title="有功能无法读取">
              <Icon name="alert" />
            </span>
          )}
        </span>
      </header>

      <RemoteNotice />
      <div className="workspace-body" data-tab={tab}>
        {tab === "chat" && <ChatTab cwd={cwd} />}
        {tab === "memory" && <MemoryTab cwd={cwd} />}
        {tab === "terminal" && <ProjectTerminal cwd={cwd} />}
        {tab === "git" && <GitPane key={cwd} project={cwd} />}
        {tab === "settings" && <SettingsPane project={cwd} />}
        {/* A feature stays mounted while another view is shown, so a running
            program keeps its output and does not have to start over. */}
        <div className="tab-slot" hidden={tab !== "features"}>
          {blocked ? (
            <EmptyState icon="alert" title="无法使用">
              {blocked}
            </EmptyState>
          ) : feature ? (
            <FeaturePane key={feature.id} project={cwd} feature={feature} />
          ) : (
            <FeatureList project={cwd} />
          )}
        </div>
      </div>
    </main>
  );
}
