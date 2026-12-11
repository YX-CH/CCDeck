/**
 * Updates (UI-DESIGN §6.19): whether a newer version has been released, and
 * getting it. Every device looks for itself; where the app can install
 * (Windows) it downloads the installer and hands over to it, elsewhere the
 * download is opened in the browser.
 */

import { useSyncExternalStore } from "react";
import { getVersion } from "@tauri-apps/api/app";
import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import { openUrl } from "@tauri-apps/plugin-opener";

/** How long after launch the first look is taken, out of the way of starting up. */
const FIRST_CHECK_MS = 5_000;
/** How often a window left open looks again. */
const CHECK_EVERY_MS = 6 * 60 * 60 * 1000;

export interface UpdateInfo {
  current: string;
  latest: string;
  available: boolean;
  notes: string;
  page: string;
  asset?: { name: string; url: string; size: number } | null;
  /** The app can download and run the installer itself. */
  canInstall: boolean;
}

export interface UpdateState {
  /** The version that is running. */
  current: string;
  /** Look for updates without being asked. */
  auto: boolean;
  checking: boolean;
  info?: UpdateInfo;
  /** Why the last look or download asked for by the user failed. */
  error?: string;
  /** The installer is being downloaded: bytes so far, and in all (0 if unknown). */
  progress?: { received: number; total: number };
}

let state: UpdateState = { current: "", auto: true, checking: false };
const listeners = new Set<() => void>();
let timer: number | undefined;

function set(next: Partial<UpdateState>) {
  state = { ...state, ...next };
  listeners.forEach((l) => l());
}

export function useUpdate(): UpdateState {
  return useSyncExternalStore(
    (l) => {
      listeners.add(l);
      return () => listeners.delete(l);
    },
    () => state,
  );
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/**
 * Asks whether a newer version exists. A look nobody asked for fails quietly:
 * being offline is not news.
 */
export async function checkUpdate(asked = false) {
  if (state.checking || state.progress) return;
  set({ checking: true, error: asked ? undefined : state.error });
  try {
    const info = await invoke<UpdateInfo>("update_check");
    set({ checking: false, info, error: undefined });
  } catch (error) {
    set({ checking: false, error: asked ? errorText(error) : state.error });
  }
}

function schedule() {
  window.clearInterval(timer);
  timer = undefined;
  if (state.auto) timer = window.setInterval(() => void checkUpdate(), CHECK_EVERY_MS);
}

export async function setAutoUpdate(on: boolean) {
  const before = state.auto;
  set({ auto: on });
  try {
    await invoke("settings_set_auto_update", { on });
  } catch (error) {
    set({ auto: before, error: errorText(error) });
    return;
  }
  schedule();
  if (on) void checkUpdate();
}

/**
 * Gets the newer version. Where the app installs, it exits once the download
 * is done and the installer opens the new version; elsewhere the browser
 * takes the download.
 */
export async function installUpdate() {
  const info = state.info;
  if (!info?.available || state.progress) return;
  if (!info.canInstall) {
    try {
      await openUrl(info.asset?.url ?? info.page);
    } catch (error) {
      set({ error: errorText(error) });
    }
    return;
  }
  set({ progress: { received: 0, total: info.asset?.size ?? 0 }, error: undefined });
  try {
    await invoke("update_install");
  } catch (error) {
    set({ progress: undefined, error: errorText(error) });
  }
}

/** Reads the setting and starts looking, if it says so. Called once at launch. */
export async function initUpdates() {
  void listen<{ received: number; total: number }>("update:progress", (e) => {
    if (state.progress) set({ progress: e.payload });
  });
  try {
    const [current, settings] = await Promise.all([
      getVersion(),
      invoke<{ autoUpdate: boolean }>("settings_get"),
    ]);
    set({ current, auto: settings.autoUpdate });
  } catch {
    // The defaults stand.
  }
  schedule();
  if (state.auto) window.setTimeout(() => void checkUpdate(), FIRST_CHECK_MS);
}
