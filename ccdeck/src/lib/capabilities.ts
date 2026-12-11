import { getState } from "./store";

/**
 * What a device can offer while the project it shows runs on another one
 * (UI-DESIGN §6.11). Full control — feature pages, project skills and MCP
 * settings — needs the host to run Windows and a connection fast enough to
 * work through; the device in hand may be anything, a phone included, since
 * everything runs on the host. Anything less is said plainly, with the
 * reason, rather than tried and left half working.
 */

export const MAX_RTT_MS = 500;

const OS_LABEL: Record<string, string> = {
  windows: "Windows",
  macos: "macOS",
  linux: "Linux",
  android: "Android",
  ios: "iOS",
};

export interface RemoteLimit {
  /** The full interface can be used. */
  ok: boolean;
  /** Why not, when it cannot. */
  reason?: string;
  /** Worth saying even though it keeps working. */
  warning?: string;
}

/** The delay measured when the connection was made, and for which device. */
let openedRtt: { id: string; ms: number } | null = null;

/** A connection is being made or ended: the next delay seen decides anew. */
export function resetControlBaseline() {
  openedRtt = null;
}

/** Whether the full interface can be used where the project is. */
export function fullControl(): RemoteLimit {
  const { target, remote } = getState();
  if (!target) return { ok: true };
  const host = remote?.host;
  if (!host) return { ok: false, reason: "与设备的连接已断开" };
  const os = host.os ?? "";
  if (os && os !== "windows") {
    return {
      ok: false,
      reason: `服务端运行 ${OS_LABEL[os] ?? os}，不是 Windows`,
    };
  }
  const rtt = host.rttMs ?? null;
  // Whether full control is offered is decided by the delay the connection
  // opened with; a connection that slows later keeps working, with a warning
  // (UI-DESIGN §6.11).
  if (rtt !== null && (openedRtt === null || openedRtt.id !== target.id)) {
    openedRtt = { id: target.id, ms: rtt };
  }
  if (openedRtt !== null && openedRtt.ms > MAX_RTT_MS) {
    return {
      ok: false,
      reason: `当前延迟 ${openedRtt.ms}ms，超过 ${MAX_RTT_MS}ms 上限`,
    };
  }
  return {
    ok: true,
    warning:
      rtt !== null && rtt > MAX_RTT_MS
        ? `延迟 ${rtt}ms，超过 ${MAX_RTT_MS}ms。操作会变慢，连接保持`
        : undefined,
  };
}
