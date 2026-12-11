import { fullControl } from "../lib/capabilities";
import { useApp } from "../lib/store";
import { StateIcon } from "./Icon";

/**
 * How well the device this window shows is reachable (UI-DESIGN §6.11): the
 * full interface needs both ends on Windows and a connection that answers
 * quickly. Short of that, the reason is said once, above the work.
 */
export function RemoteNotice() {
  const target = useApp((s) => s.target);
  // Re-renders when the connection status changes: the delay is part of it.
  useApp((s) => s.remote?.host?.rttMs);
  if (!target) return null;
  const limit = fullControl();
  if (!limit.ok) {
    return (
      <div className="remote-banner" data-tone="error" role="alert">
        <StateIcon kind="failed" still />
        无法使用完整功能：{limit.reason}
      </div>
    );
  }
  if (limit.warning) {
    return (
      <div className="remote-banner" data-tone="warn" role="status">
        <StateIcon kind="waiting" still />
        {limit.warning}
      </div>
    );
  }
  return null;
}
