export function formatTokens(count: number): string {
  if (count < 1000) return String(count);
  if (count < 1_000_000) return `${(count / 1000).toFixed(1)}k`;
  return `${(count / 1_000_000).toFixed(2)}M`;
}

/** Last segment of a path, for either separator style. */
export function baseName(path: string): string {
  return path.split(/[\\/]/).filter(Boolean).pop() ?? path;
}

const TOOL_SUMMARY_KEYS = [
  "command",
  "file_path",
  "notebook_path",
  "pattern",
  "url",
  "query",
  "description",
  "skill",
  "prompt",
];

/** The one input field that best identifies a tool call, e.g. the command of a Bash call. */
export function toolSummary(input: Record<string, unknown>): string {
  for (const key of TOOL_SUMMARY_KEYS) {
    const value = input[key];
    if (typeof value === "string" && value) return value;
  }
  return "";
}

/** Elapsed time as m:ss, for a running turn. */
export function formatElapsed(ms: number): string {
  const seconds = Math.max(0, Math.floor(ms / 1000));
  return `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, "0")}`;
}

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;

/** How long ago something happened, in as few characters as stay unambiguous. */
export function formatAgo(timeMs: number, nowMs = Date.now()): string {
  const age = nowMs - timeMs;
  if (age < MINUTE) return "刚刚";
  if (age < HOUR) return `${Math.floor(age / MINUTE)}分钟前`;
  if (age < DAY) return `${Math.floor(age / HOUR)}小时前`;
  if (age < 7 * DAY) return `${Math.floor(age / DAY)}天前`;
  const date = new Date(timeMs);
  const monthDay = `${date.getMonth() + 1}-${String(date.getDate()).padStart(2, "0")}`;
  return date.getFullYear() === new Date(nowMs).getFullYear()
    ? monthDay
    : `${date.getFullYear()}-${monthDay}`;
}

/** Folder identity that ignores separator style, case and a trailing slash. */
export function projectId(cwd: string): string {
  return cwd.replace(/\\/g, "/").replace(/\/+$/, "").toLowerCase();
}

/** A duration token from tokens.css (e.g. "--dur-2") in milliseconds. */
export function tokenMs(name: string): number {
  const value = getComputedStyle(document.documentElement).getPropertyValue(name).trim();
  const amount = parseFloat(value);
  if (Number.isNaN(amount)) return 0;
  return value.endsWith("ms") ? amount : amount * 1000;
}
