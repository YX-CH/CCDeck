import type { Conv, LiveSession } from "./types";

/** The one state a session is shown in; each maps to a dynamic icon (UI-DESIGN §5.2). */
export type Phase =
  | "idle"
  | "generating"
  | "thinking"
  | "tool"
  | "compacting"
  | "approval"
  | "disconnected";

export const PHASE_LABEL: Record<Phase, string> = {
  idle: "空闲",
  generating: "生成中",
  thinking: "思考中",
  tool: "工具执行中",
  compacting: "压缩上下文",
  approval: "待审批",
  disconnected: "已断开",
};

/** State of a session as the process holding it reports it. */
export function livePhase(live: LiveSession): Phase {
  if (live.waitingFor || live.status === "waiting") return "approval";
  return live.status === "busy" ? "generating" : "idle";
}

/**
 * The process outside this app that holds the conversation's session, e.g. a
 * terminal where the same session is open. While there is one, the session
 * belongs to it: this app follows the transcript and does not start its own.
 */
export function holderOf(conv: Conv, live: LiveSession[]): LiveSession | undefined {
  // In the terminal tab the session is held by the app's own embedded terminal.
  if (conv.inTerminal) return undefined;
  const others = live.filter(
    (l) =>
      l.sessionId === conv.sessionId &&
      !l.owned &&
      // The app's own stream-json process, should its pid not have been recognised.
      !(conv.procId && l.entrypoint === "sdk-cli"),
  );
  return others.find((l) => l.kind === "interactive") ?? others[0];
}

/** The session is followed read-only because another process holds it. */
export function isMirrored(conv: Conv, live: LiveSession[]): boolean {
  return !conv.procId && holderOf(conv, live) !== undefined;
}

/**
 * The turn is over, but a background sub-agent of this session's process has
 * not reported yet: the process will start the next turn itself once it does.
 */
export function awaitsBackground(conv: Conv): boolean {
  return (
    conv.procId !== undefined &&
    conv.blocks.some((b) => b.kind === "tool" && b.background === true && b.result === undefined)
  );
}

/** At work, mid-turn or between turns: what lists and the top bar show as busy. */
export function isWorking(conv: Conv): boolean {
  return conv.running || awaitsBackground(conv);
}

export function convPhase(conv: Conv, live: LiveSession[]): Phase {
  if (conv.inTerminal) {
    const own = live.find((l) => l.sessionId === conv.sessionId && l.owned);
    return own ? livePhase(own) : "idle";
  }
  if (!conv.procId) {
    const holder = holderOf(conv, live);
    if (holder) return livePhase(holder);
  }
  if (conv.permissions.length > 0) return "approval";
  if (conv.running) {
    switch (conv.activity?.kind) {
      case "compacting":
        return "compacting";
      case "tool":
        return "tool";
      case "thinking":
      case "requesting":
        return "thinking";
      default:
        return "generating";
    }
  }
  // Waiting for a sub-agent is work in progress, like a tool that is running.
  if (awaitsBackground(conv)) return "tool";
  return conv.disconnected ? "disconnected" : "idle";
}

/** States in which the session is at work; their icons loop while they last. */
export function isLooping(phase: Phase): boolean {
  return phase === "generating" || phase === "thinking" || phase === "tool" || phase === "compacting";
}

/** Most urgent first: what a collapsed group of sessions shows. */
const URGENCY: Phase[] = [
  "approval",
  "disconnected",
  "generating",
  "thinking",
  "tool",
  "compacting",
  "idle",
];

export function mostUrgent(phases: Phase[]): Phase {
  return URGENCY.find((p) => phases.includes(p)) ?? "idle";
}
