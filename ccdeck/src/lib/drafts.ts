/**
 * Unsent input per session. Switching to another session, view or project
 * keeps the text; returning restores it. The draft is removed once sent.
 *
 * Kept in memory so the switch is instant even if storage is unavailable, and
 * written per session so a long draft never rewrites the whole collection.
 */

const PREFIX = "ccdeck.draft.";
/** Drafts kept beyond this many are forgotten, least recently written first. */
const MAX_DRAFTS = 200;
/** A draft longer than this is cut when stored; the input itself is not. */
const MAX_CHARS = 20_000;

interface Entry {
  text: string;
  at: number;
}

const cache = new Map<string, string>();
let writes = 0;
/** Who is told when a session's input changes (the question form, §6.5). */
const watchers = new Map<string, Set<() => void>>();

function notify(sessionId: string) {
  watchers.get(sessionId)?.forEach((watcher) => watcher());
}

/** Calls `watcher` whenever the input of the session changes. */
export function watchDraft(sessionId: string, watcher: () => void): () => void {
  let set = watchers.get(sessionId);
  if (!set) watchers.set(sessionId, (set = new Set()));
  set.add(watcher);
  return () => {
    set.delete(watcher);
    if (set.size === 0) watchers.delete(sessionId);
  };
}

function keyFor(sessionId: string): string {
  return `${PREFIX}${sessionId}`;
}

function prune() {
  try {
    const entries: { key: string; at: number }[] = [];
    for (let i = 0; i < localStorage.length; i++) {
      const key = localStorage.key(i);
      if (!key?.startsWith(PREFIX)) continue;
      let at = 0;
      try {
        at = (JSON.parse(localStorage.getItem(key) ?? "null") as Entry | null)?.at ?? 0;
      } catch {
        at = 0;
      }
      entries.push({ key, at });
    }
    if (entries.length <= MAX_DRAFTS) return;
    entries.sort((a, b) => a.at - b.at);
    for (const entry of entries.slice(0, entries.length - MAX_DRAFTS)) {
      localStorage.removeItem(entry.key);
    }
  } catch {
    // Storage is unavailable; drafts then last as long as the window.
  }
}

/** The unsent input of a session, empty when there is none. */
export function readDraft(sessionId: string): string {
  const hit = cache.get(sessionId);
  if (hit !== undefined) return hit;
  let text = "";
  try {
    const entry = JSON.parse(localStorage.getItem(keyFor(sessionId)) ?? "null") as Entry | null;
    if (entry && typeof entry.text === "string") text = entry.text;
  } catch {
    text = "";
  }
  cache.set(sessionId, text);
  return text;
}

/** Records the input of a session; an empty text removes its draft. */
export function writeDraft(sessionId: string, text: string) {
  if (text === "") {
    // Remembered as empty, so it is not read back from storage.
    cache.set(sessionId, "");
    try {
      localStorage.removeItem(keyFor(sessionId));
    } catch {
      // See readDraft: the in-memory copy still serves this window.
    }
    notify(sessionId);
    return;
  }
  const entry: Entry = { text: text.slice(0, MAX_CHARS), at: Date.now() };
  cache.set(sessionId, text);
  try {
    localStorage.setItem(keyFor(sessionId), JSON.stringify(entry));
    if (++writes % 50 === 0) prune();
  } catch {
    // The draft still lives in memory for this window.
  }
  notify(sessionId);
}

/** Forgets a session's draft, for example when the session is deleted. */
export function clearDraft(sessionId: string) {
  cache.delete(sessionId);
  try {
    localStorage.removeItem(keyFor(sessionId));
  } catch {
    // Nothing left to remove.
  }
  notify(sessionId);
}

// ---------------------------------------------------------------- putting text in the input

/**
 * How text from elsewhere reaches a session's input: `insert` places it at the
 * caret (a file reference), `restore` puts a withdrawn message back ahead of
 * whatever has been typed since, `replace` takes the place of all of it (an
 * empty text clears the input once it went out with an answer).
 */
export type PutMode = "insert" | "restore" | "replace";
type Receiver = (text: string, mode: PutMode) => void;

const receivers = new Map<string, Receiver>();

/** Called by the input of a session while it is on screen. */
export function receiveInput(sessionId: string, receiver: Receiver): () => void {
  receivers.set(sessionId, receiver);
  return () => {
    if (receivers.get(sessionId) === receiver) receivers.delete(sessionId);
  };
}

/** Joins two pieces of input with the separator their kind calls for. */
export function joinInput(before: string, after: string, mode: PutMode): string {
  if (!before) return after;
  if (!after) return before;
  if (mode === "restore") return `${before}\n\n${after}`;
  return /\s$/.test(before) || /^\s/.test(after) ? before + after : `${before} ${after}`;
}

/** Puts text in a session's input, or in its draft when the input is not on screen. */
export function putInput(sessionId: string, text: string, mode: PutMode) {
  const receiver = receivers.get(sessionId);
  if (receiver) {
    receiver(text, mode);
    return;
  }
  if (mode === "replace") {
    writeDraft(sessionId, text);
    return;
  }
  const draft = readDraft(sessionId);
  writeDraft(sessionId, mode === "restore" ? joinInput(text, draft, mode) : joinInput(draft, text, mode));
}
