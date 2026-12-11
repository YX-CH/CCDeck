/**
 * What Claude does to the project's files, read from the tool calls of a
 * conversation. The file tree follows these to show where it is working.
 */

import type { Block } from "./types";

export type FileOpKind = "read" | "edit" | "write";

export interface FileOp {
  /** The tool call. */
  id: string;
  kind: FileOpKind;
  /** Relative to the project, `/`-separated. */
  path: string;
  /** The call has its result. */
  done: boolean;
  failed: boolean;
  /** A write that made a file which was not there before. */
  created: boolean;
}

/** Tools that touch one file, and the input field naming it. */
const FILE_TOOLS: Record<string, { kind: FileOpKind; field: string }> = {
  Read: { kind: "read", field: "file_path" },
  Edit: { kind: "edit", field: "file_path" },
  MultiEdit: { kind: "edit", field: "file_path" },
  Write: { kind: "write", field: "file_path" },
  NotebookEdit: { kind: "edit", field: "notebook_path" },
};

/** Tools after which files may have appeared or gone without being named. */
const RESHAPING_TOOLS = new Set(["Bash", "PowerShell", "Write", "Task", "Agent"]);

function slashes(path: string): string {
  return path.replace(/\\/g, "/").replace(/\/+$/, "");
}

/** A Windows path (drive letter or UNC) compares without case. */
function windowsLike(path: string): boolean {
  return /^[a-zA-Z]:\//.test(path) || path.startsWith("//");
}

/**
 * `path` relative to `root`, or null when it lies outside the project. A
 * relative path is taken as relative to the project and may not climb out.
 */
export function relativeTo(root: string, path: string): string | null {
  const base = slashes(root);
  const target = slashes(path.trim());
  if (!target) return null;
  const absolute = target.startsWith("/") || /^[a-zA-Z]:\//.test(target);
  let rel: string;
  if (absolute) {
    const fold = windowsLike(base) ? (s: string) => s.toLowerCase() : (s: string) => s;
    if (!fold(target).startsWith(`${fold(base)}/`)) return null;
    rel = target.slice(base.length + 1);
  } else {
    rel = target.replace(/^\.\//, "");
  }
  const parts = rel.split("/").filter((p) => p && p !== ".");
  if (parts.length === 0 || parts.includes("..")) return null;
  return parts.join("/");
}

/** Every operation on a file of the project, in the order they were made. */
export function fileOps(blocks: Block[], root: string): FileOp[] {
  const ops: FileOp[] = [];
  for (const block of blocks) {
    if (block.kind !== "tool") continue;
    const tool = FILE_TOOLS[block.name];
    if (!tool) continue;
    const raw = block.input[tool.field];
    if (typeof raw !== "string") continue;
    const path = relativeTo(root, raw);
    if (!path) continue;
    const done = block.result !== undefined;
    ops.push({
      id: block.id,
      kind: tool.kind,
      path,
      done,
      failed: block.isError === true,
      // The CLI says which in its result: "File created successfully at …".
      created: tool.kind === "write" && done && /\bcreated\b/i.test(block.result ?? ""),
    });
  }
  return ops;
}

/** Ids of finished tool calls that may have added or removed files. */
export function reshapingCalls(blocks: Block[]): string[] {
  return blocks
    .filter((b) => b.kind === "tool" && RESHAPING_TOOLS.has(b.name) && b.result !== undefined)
    .map((b) => b.id);
}

/** The folders containing `path`, outermost first ("a", "a/b" for "a/b/c"). */
export function ancestors(path: string): string[] {
  const parts = path.split("/");
  return parts.slice(0, -1).map((_, i) => parts.slice(0, i + 1).join("/"));
}

export function parentOf(path: string): string {
  const cut = path.lastIndexOf("/");
  return cut < 0 ? "" : path.slice(0, cut);
}

/** How a file is referenced in a message: `@path`, quoted when it has spaces. */
export function fileMention(path: string): string {
  return /\s/.test(path) ? `@"${path}" ` : `@${path} `;
}
