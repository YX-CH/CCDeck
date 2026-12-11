import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import {
  isSentHere,
  lastEventAt,
  openTerminal,
  setEffort,
  setModel,
  setPermissionMode,
  showList,
} from "../lib/controller";
import { baseName, formatElapsed, formatTokens } from "../lib/format";
import { useDismiss, useNow, usePresence } from "../lib/hooks";
import { convPhase, holderOf, isWorking, PHASE_LABEL, type Phase } from "../lib/phase";
import { useApp } from "../lib/store";
import type { Block, Conv, LiveSession } from "../lib/types";
import { BlockView, MarkdownText, ToolCard, ToolGroup } from "./Blocks";
import { Composer, HolderBar } from "./Composer";
import { ContextMeter } from "./ContextMeter";
import { EmptyState, Menu } from "./Controls";
import { EffortIcon, Icon, PermissionIcon, StateIcon } from "./Icon";
import { ToolIcon } from "./ToolIcon";
import { PermissionCard } from "./PermissionCard";

const PERMISSION_MODES = [
  { value: "default", label: "逐项审批" },
  { value: "acceptEdits", label: "自动编辑" },
  { value: "plan", label: "计划模式" },
  { value: "auto", label: "自动模式" },
];

const EFFORT_LABEL: Record<string, string> = {
  low: "低强度",
  medium: "中强度",
  high: "高强度",
  xhigh: "超高强度",
  max: "最高强度",
};

const PERMISSION_LABEL: Record<string, string> = Object.fromEntries(
  PERMISSION_MODES.map((mode) => [mode.value, mode.label]),
);

/** How close to the bottom (px) the list must be to keep following new output. */
const FOLLOW_THRESHOLD = 80;
/** A turn that streams nothing for this long, outside a tool run, is flagged. */
const QUIET_WARN_MS = 45_000;
/** Consecutive calls of one tool are folded into a group from this many on. */
const GROUP_MIN = 3;
/** Messages arriving together beyond this count appear without an entrance (§4.2 rule 7). */
const ENTER_MAX = 3;

// ---------------------------------------------------------------- toolbar

/** The session's live state: a dynamic icon and the turn's clock, never a text line. */
function ActivityChip({ conv, phase, mirrored }: { conv: Conv; phase: Phase; mirrored: boolean }) {
  const now = useNow(conv.running);
  if (phase === "idle" && !mirrored) return null;

  const elapsed = conv.turnStartedAt ? now - conv.turnStartedAt : undefined;
  const quiet = now - (lastEventAt(conv.key) ?? conv.turnStartedAt ?? now);
  // Tools legitimately run long without output; the model going silent does not.
  const stalled =
    conv.running && (phase === "generating" || phase === "thinking") && quiet >= QUIET_WARN_MS;

  if (stalled) {
    return (
      <span className="activity" data-tone="warn" title="无数据返回。可停止后重新发送">
        <Icon name="alert" />
        无响应
        <span className="num">{formatElapsed(quiet)}</span>
      </span>
    );
  }
  return (
    <span className="activity" title={mirrored ? `终端：${PHASE_LABEL[phase]}` : PHASE_LABEL[phase]}>
      {mirrored && <Icon name="terminal" />}
      <StateIcon kind={phase} />
      {elapsed !== undefined && <span className="num">{formatElapsed(elapsed)}</span>}
    </span>
  );
}

/** Asks before a view switch that would end the turn in progress. */
function SwitchConfirm({
  closing,
  onConfirm,
  onCancel,
}: {
  closing: boolean;
  onConfirm: () => void;
  onCancel: () => void;
}) {
  const root = useDismiss<HTMLDivElement>(!closing, onCancel);
  return (
    <div
      className="popover confirm"
      data-align="end"
      data-closing={closing || undefined}
      ref={root}
      role="alertdialog"
      aria-label="停止生成并打开终端"
    >
      <div className="popover-title">停止生成并打开终端？</div>
      <div className="confirm-actions">
        <button className="btn accent" autoFocus onClick={onConfirm}>
          打开终端
        </button>
        <button className="btn" onClick={onCancel}>
          取消
        </button>
      </div>
    </div>
  );
}

function Toolbar({
  conv,
  phase,
  holder,
  scrolled,
}: {
  conv: Conv;
  phase: Phase;
  holder: LiveSession | undefined;
  scrolled: boolean;
}) {
  const [confirming, setConfirming] = useState(false);
  const [shownConfirm, closingConfirm] = usePresence(confirming ? true : undefined);
  const selectedModel = conv.modelChoice ?? "default";
  const modelInfo = conv.models.find((m) => m.value === selectedModel);
  const autoSupported = modelInfo?.supportsAutoMode;
  const effort = conv.effortChoice ?? conv.effort ?? "";
  const efforts = (modelInfo?.supportsEffort ? (modelInfo.supportedEffortLevels ?? []) : []).map(
    (level) => ({ value: level, label: EFFORT_LABEL[level] ?? level }),
  );
  if (effort && efforts.length > 0 && !efforts.some((e) => e.value === effort)) {
    efforts.push({ value: effort, label: EFFORT_LABEL[effort] ?? effort });
  }
  const modes = PERMISSION_MODES.filter(
    (m) => m.value !== "auto" || autoSupported || conv.permissionMode === "auto",
  );
  if (!modes.some((m) => m.value === conv.permissionMode)) {
    modes.push({ value: conv.permissionMode, label: conv.permissionMode });
  }

  // The terminal takes the session over, which would cut a running turn short.
  const openInTerminal = () => {
    if (isWorking(conv)) setConfirming(true);
    else openTerminal(conv.key);
  };

  return (
    <header className="toolbar" data-scrolled={scrolled || undefined}>
      <button
        className="icon-btn toolbar-back"
        onClick={showList}
        title="返回会话列表"
        aria-label="返回会话列表"
      >
        <Icon name="back" />
      </button>
      <div className="toolbar-title" title={conv.cwd}>
        <span className="toolbar-session">{conv.title}</span>
      </div>
      <ActivityChip conv={conv} phase={phase} mirrored={holder !== undefined} />
      <ContextMeter conv={conv} />
      <span className="toolbar-break" />
      <div className="toolbar-controls">
        <Menu
          label="模型"
          title={conv.model ? `模型：${conv.model}` : "模型"}
          icon={<Icon name="spark" />}
          value={selectedModel}
          disabled={holder !== undefined}
          options={[
            ...conv.models.map((m) => ({
              value: m.value,
              label: m.displayName,
              detail: m.description,
            })),
            // A model the process runs with that no alias names, such as
            // a full id picked on another device, is still what is shown.
            ...(conv.models.length > 0 && !modelInfo && selectedModel !== "default"
              ? [{ value: selectedModel, label: selectedModel, detail: "当前进程使用的模型" }]
              : []),
          ]}
          onChange={(value) => void setModel(conv.key, value)}
        />
        <Menu
          label="推理强度"
          title={effort ? `推理强度：${EFFORT_LABEL[effort] ?? effort}` : "推理强度"}
          icon={<EffortIcon level={effort} />}
          value={effort}
          disabled={holder !== undefined}
          options={efforts}
          onChange={(value) => void setEffort(conv.key, value)}
        />
        <Menu
          label="权限模式"
          title={`权限模式：${PERMISSION_LABEL[conv.permissionMode] ?? conv.permissionMode}`}
          icon={<PermissionIcon mode={conv.permissionMode} />}
          value={conv.permissionMode}
          disabled={holder !== undefined}
          options={modes}
          onChange={(value) => void setPermissionMode(conv.key, value)}
        />
      </div>
      <div className="toolbar-views">
        <button
          className="icon-btn"
          disabled={holder !== undefined}
          onClick={openInTerminal}
          title={
            holder
              ? holder.remote
                ? "会话正由其他设备占用"
                : "会话正由外部终端占用"
              : "在终端中打开"
          }
          aria-label="在终端中打开"
        >
          <Icon name="terminal" />
        </button>
        {shownConfirm && (
          <SwitchConfirm
            closing={closingConfirm}
            onConfirm={() => {
              setConfirming(false);
              openTerminal(conv.key);
            }}
            onCancel={() => setConfirming(false)}
          />
        )}
      </div>
    </header>
  );
}

// ---------------------------------------------------------------- messages

type ToolBlock = Extract<Block, { kind: "tool" }>;
type Item = { id: string; block: Block } | { id: string; group: ToolBlock[] };

/** Folds runs of consecutive calls to one tool into groups. */
function groupBlocks(blocks: Block[]): Item[] {
  const items: Item[] = [];
  for (let i = 0; i < blocks.length; ) {
    const block = blocks[i];
    let end = i + 1;
    if (block.kind === "tool") {
      while (end < blocks.length) {
        const next = blocks[end];
        if (next.kind !== "tool" || next.name !== block.name) break;
        end++;
      }
    }
    if (end - i >= GROUP_MIN) {
      items.push({ id: block.id, group: blocks.slice(i, end) as ToolBlock[] });
    } else {
      for (let j = i; j < end; j++) items.push({ id: blocks[j].id, block: blocks[j] });
    }
    i = end;
  }
  return items;
}

/** What the turn is doing when there is no text streaming to show it. */
function Tail({ conv }: { conv: Conv }) {
  const activity = conv.activity;
  const now = useNow(activity?.kind === "tool-input");
  if (!conv.running || conv.permissions.length > 0 || conv.streamText) return null;
  switch (activity?.kind) {
    case "tool":
      // The running tool cards carry the state.
      return null;
    case "tool-input":
      return (
        <div className="card">
          <div className="card-head">
            <ToolIcon name={activity.name} state="running" />
            <span className="card-label">{activity.name}</span>
            {/* The CLI holds a tool's input back and sends it in one piece, so
                while it is being written the time spent is the sign of life. */}
            <span className="card-detail num">
              {activity.chars > 0
                ? `${formatTokens(activity.chars)}字符`
                : formatElapsed(now - activity.since)}
            </span>
          </div>
        </div>
      );
    case "compacting":
      return (
        <div className="tail">
          <StateIcon kind="compacting" />
          压缩上下文
        </div>
      );
    default:
      return (
        <div className="tail">
          <StateIcon kind="thinking" />
          {conv.streamThinking && (
            <span className="tail-text">{conv.streamThinking.trimEnd().split("\n").pop()}</span>
          )}
        </div>
      );
  }
}

function Messages({
  conv,
  orphaned,
  onScrolled,
}: {
  conv: Conv;
  /** No process runs the session, here or elsewhere. */
  orphaned: boolean;
  onScrolled: (scrolled: boolean) => void;
}) {
  const list = useRef<HTMLDivElement>(null);
  const following = useRef(true);
  const items = useMemo(() => groupBlocks(conv.blocks), [conv.blocks]);

  // Only messages that arrive while the list is on screen get an entrance;
  // a transcript loaded in one go appears as it is.
  const seen = useRef<Set<string> | null>(null);
  const entering = useRef(new Set<string>());
  if (!seen.current) {
    seen.current = new Set(items.map((item) => item.id));
  } else {
    const added = items.filter((item) => !seen.current!.has(item.id));
    for (const item of added) {
      seen.current.add(item.id);
      if (added.length <= ENTER_MAX) entering.current.add(item.id);
      // Sending a message brings the end of the conversation back into view,
      // wherever it was scrolled to; a message from another device does not.
      if ("block" in item && item.block.kind === "user" && isSentHere(item.id)) {
        following.current = true;
      }
    }
  }

  const follow = () => {
    const element = list.current;
    if (element && following.current) element.scrollTop = element.scrollHeight;
  };
  // Before paint, so a session opens at its end without first showing its top.
  useLayoutEffect(follow, [conv.blocks, conv.streamText, conv.streamThinking, conv.activity]);
  // The dock grows with the approval card and the input; keep the end in view.
  useEffect(() => {
    const dock = list.current?.parentElement?.querySelector(".dock");
    if (!dock) return;
    const observer = new ResizeObserver(follow);
    observer.observe(dock);
    return () => observer.disconnect();
  }, []);

  const empty = conv.blocks.length === 0 && !conv.running && !conv.streamText;

  return (
    <div
      className="messages"
      ref={list}
      onScroll={(e) => {
        const el = e.currentTarget;
        following.current = el.scrollHeight - el.scrollTop - el.clientHeight < FOLLOW_THRESHOLD;
        onScrolled(el.scrollTop > 0);
      }}
    >
      {empty && conv.loading ? (
        <div className="empty" role="status" aria-label="读取会话记录">
          <StateIcon kind="tool" />
        </div>
      ) : empty ? (
        <EmptyState icon="message" title={baseName(conv.cwd)} />
      ) : (
        <div className="messages-inner">
          {items.map((item) => (
            <div
              key={item.id}
              className={entering.current.has(item.id) ? "message entering" : "message"}
            >
              {"group" in item ? (
                <ToolGroup blocks={item.group} orphaned={orphaned} />
              ) : item.block.kind === "tool" ? (
                <ToolCard block={item.block} orphaned={orphaned} />
              ) : (
                <BlockView block={item.block} />
              )}
            </div>
          ))}
          {conv.streamText && <MarkdownText text={conv.streamText} streaming />}
          <Tail conv={conv} />
        </div>
      )}
    </div>
  );
}

/** The approval card and the input, floating over the end of the conversation. */
function Dock({ conv, holder }: { conv: Conv; holder: LiveSession | undefined }) {
  const dock = useRef<HTMLDivElement>(null);
  const [request, closing] = usePresence(conv.permissions[0]);

  // The conversation scrolls underneath; it needs to know how much room to leave.
  useEffect(() => {
    const element = dock.current;
    if (!element) return;
    const observer = new ResizeObserver(() => {
      element.parentElement?.style.setProperty("--dock-h", `${element.offsetHeight}px`);
    });
    observer.observe(element);
    return () => observer.disconnect();
  }, []);

  return (
    <div className="dock" ref={dock}>
      {request && (
        <PermissionCard
          key={request.requestId}
          convKey={conv.key}
          sessionId={conv.sessionId}
          request={request}
          closing={closing}
        />
      )}
      {holder ? <HolderBar convKey={conv.key} holder={holder} /> : <Composer key={conv.key} conv={conv} />}
    </div>
  );
}

export function Chat({ conv }: { conv: Conv }) {
  const live = useApp((s) => s.live);
  const [scrolled, setScrolled] = useState(false);
  // A newly shown conversation starts at its own scroll position, not the last one's.
  useEffect(() => setScrolled(false), [conv.key]);
  const phase = convPhase(conv, live);
  // Another process holds the session only while this app has none of its own on it.
  const holder = conv.procId ? undefined : holderOf(conv, live);

  return (
    <main className="chat">
      <Toolbar conv={conv} phase={phase} holder={holder} scrolled={scrolled} />
      <div className="view">
        {/* Keyed by session: each one opens at its end, with its own follow state. */}
        <Messages
          key={conv.key}
          conv={conv}
          orphaned={!conv.procId && !holder}
          onScrolled={setScrolled}
        />
        <Dock conv={conv} holder={holder} />
      </div>
      {/* The state the icons show, for assistive technology (§7). */}
      <div className="sr-only" role="status" aria-live="polite">
        {PHASE_LABEL[phase]}
      </div>
    </main>
  );
}
