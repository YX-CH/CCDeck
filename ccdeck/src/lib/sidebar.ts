/**
 * The project sidebar beside a conversation (UI-DESIGN §6.1): whether it is
 * collapsed, which of its two lists it shows, and the folders open in the
 * file tree of each project.
 *
 * Collapse and open folders survive a restart; the list always starts on
 * sessions.
 */

import { useSyncExternalStore } from "react";
import { projectId } from "./format";

export type SideTab = "sessions" | "files";

const COLLAPSED_KEY = "ccdeck.sidebar.collapsed";
const FOLDERS_PREFIX = "ccdeck.files.";
/** Open folders remembered per project beyond this many are dropped, oldest first. */
const MAX_FOLDERS = 400;

interface SideState {
  collapsed: boolean;
  tab: SideTab;
}

function readCollapsed(): boolean {
  try {
    return localStorage.getItem(COLLAPSED_KEY) === "1";
  } catch {
    return false;
  }
}

let side: SideState = { collapsed: readCollapsed(), tab: "sessions" };
const listeners = new Set<() => void>();

function set(next: SideState) {
  side = next;
  listeners.forEach((l) => l());
}

export function useSide(): SideState {
  return useSyncExternalStore(
    (l) => {
      listeners.add(l);
      return () => listeners.delete(l);
    },
    () => side,
  );
}

export function setCollapsed(collapsed: boolean) {
  if (collapsed === side.collapsed) return;
  try {
    if (collapsed) localStorage.setItem(COLLAPSED_KEY, "1");
    else localStorage.removeItem(COLLAPSED_KEY);
  } catch {
    // Remembered for this window only.
  }
  set({ ...side, collapsed });
}

/** Shows one of the lists, opening the sidebar if it was collapsed. */
export function showSideTab(tab: SideTab) {
  if (tab === side.tab && !side.collapsed) return;
  if (side.collapsed) setCollapsed(false);
  set({ ...side, tab });
}

// ---------------------------------------------------------------- open folders

function foldersKey(cwd: string): string {
  return `${FOLDERS_PREFIX}${projectId(cwd)}`;
}

/** The folders open in a project's file tree, relative to the project. */
export function readOpenFolders(cwd: string): Set<string> {
  try {
    const list = JSON.parse(localStorage.getItem(foldersKey(cwd)) ?? "[]");
    return new Set(Array.isArray(list) ? list.filter((p) => typeof p === "string") : []);
  } catch {
    return new Set();
  }
}

export function writeOpenFolders(cwd: string, folders: Set<string>) {
  try {
    const list = [...folders].slice(-MAX_FOLDERS);
    if (list.length === 0) localStorage.removeItem(foldersKey(cwd));
    else localStorage.setItem(foldersKey(cwd), JSON.stringify(list));
  } catch {
    // Remembered for this window only.
  }
}
