import { invoke } from "@tauri-apps/api/core";
import { call, isRemote } from "./transport";

/**
 * The model, permission mode and effort chosen for sessions. They are kept by
 * the device the sessions run on (`prefs.rs`), so this window, the host's own
 * window and any other connected device all open a session the same way; a
 * copy is held here so a session can open without waiting for it.
 *
 * Each session keeps what it last ran with, so opening it again picks up
 * where it was. A new session starts with what the user last picked, except
 * plan mode, which is chosen for one task rather than as a way of working.
 */

export interface SessionPrefs {
  /** Model alias; undefined means the CLI default. */
  model?: string;
  permissionMode?: string;
  /** Effort level; undefined means the CLI default. */
  effort?: string;
}

interface Stored {
  last: SessionPrefs;
  sessions: Record<string, SessionPrefs & { at?: number }>;
}

/** Where this window kept its choices before they moved to the device. */
const OLD_KEY = "ccdeck.prefs";
/** Modes a new session does not inherit. */
const NOT_INHERITED = new Set(["plan"]);

let stored: Stored = { last: {}, sessions: {} };

function load(): Stored {
  return stored;
}

/** Choices made in this window before they were kept by the device. */
async function adoptOld() {
  let old: unknown;
  try {
    old = JSON.parse(localStorage.getItem(OLD_KEY) ?? "null");
  } catch {
    old = null;
  }
  if (!old || typeof old !== "object") return;
  try {
    await invoke("prefs_adopt", { old });
    localStorage.removeItem(OLD_KEY);
  } catch {
    // Kept for the next start.
  }
}

/**
 * Reads the choices kept where the sessions run: at start, and whenever this
 * window turns to another device or opens a session someone may have changed.
 */
export async function syncPrefs() {
  if (!isRemote()) await adoptOld();
  try {
    const value = await call<Partial<Stored>>("prefs_load");
    stored = {
      last: value?.last && typeof value.last === "object" ? value.last : {},
      sessions: value?.sessions && typeof value.sessions === "object" ? value.sessions : {},
    };
  } catch {
    // Out of reach, or a device without the record: what is held stays.
  }
}

const same = (a: SessionPrefs, b: SessionPrefs) =>
  a.model === b.model && a.permissionMode === b.permissionMode && a.effort === b.effort;

/** What a session opens with: its own last settings, or those of a new session. */
export function prefsFor(sessionId: string): SessionPrefs {
  const s = load();
  const own = s.sessions[sessionId];
  if (own) return { model: own.model, permissionMode: own.permissionMode, effort: own.effort };
  const { model, permissionMode, effort } = s.last;
  return {
    model,
    permissionMode: permissionMode && !NOT_INHERITED.has(permissionMode) ? permissionMode : undefined,
    effort,
  };
}

/** Records what a session runs with now. */
export function rememberSession(sessionId: string, prefs: SessionPrefs) {
  const s = load();
  const own = s.sessions[sessionId];
  if (own && same(own, prefs)) return;
  s.sessions[sessionId] = { ...prefs, at: Date.now() };
  call("prefs_remember_session", { sessionId, prefs }).catch(() => {});
}

/** Records a choice the user made, for the sessions started from now on. */
export function rememberChoice(choice: SessionPrefs) {
  const s = load();
  const next = { ...s.last, ...choice };
  if (same(next, s.last)) return;
  s.last = next;
  call("prefs_remember_choice", { choice }).catch(() => {});
}
