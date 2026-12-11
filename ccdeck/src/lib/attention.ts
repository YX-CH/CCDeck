import { projectId } from "./format";
import { isWorking } from "./phase";
import { getState, onChange, setState, type AppState } from "./store";

/**
 * Notices turns that end while nobody is looking at their session, so the
 * project top bar can show which other projects have finished work
 * (UI-DESIGN §6.15). A session counts as seen while it is the one shown in the
 * chat view of the open project; seeing it, or its next turn starting, clears
 * the mark.
 */

interface Watch {
  working: boolean;
  /** The user stopped the turn; its end is no news. */
  stopped: boolean;
}

/** What each session was doing at the last change of the state, by session id. */
let last = new Map<string, Watch>();

/** The session on screen, if the chat view of the open project shows one. */
function viewedSession(s: AppState): string | undefined {
  if (!s.project || s.tab !== "chat" || !s.activeKey) return undefined;
  const conv = s.convs[s.activeKey];
  return conv && projectId(conv.cwd) === projectId(s.project) ? conv.sessionId : undefined;
}

function watchAll(s: AppState): Map<string, Watch> {
  const now = new Map<string, Watch>();
  for (const key of s.order) {
    const conv = s.convs[key];
    if (!conv) continue;
    now.set(conv.sessionId, {
      // Waiting for a background sub-agent is not the end of the work.
      working: isWorking(conv),
      stopped: conv.interrupted === true || conv.disconnected === true,
    });
  }
  // Sessions running outside this app: a terminal, or a process of another
  // window. The app's own processes are already told by their conversations.
  for (const live of s.live) {
    if (live.owned) continue;
    const working = live.status === "busy" || live.status === "waiting" || !!live.waitingFor;
    const known = now.get(live.sessionId);
    now.set(live.sessionId, {
      working: working || (known?.working ?? false),
      stopped: known?.stopped ?? false,
    });
  }
  return now;
}

function track() {
  const s = getState();
  const now = watchAll(s);
  const seen = viewedSession(s);
  const at = Date.now();
  let finished = s.finished;
  const mark = (id: string) => {
    if (finished === s.finished) finished = { ...finished };
    finished[id] = at;
  };
  const clear = (id: string) => {
    if (!(id in finished)) return;
    if (finished === s.finished) finished = { ...finished };
    delete finished[id];
  };

  for (const [id, before] of last) {
    const after = now.get(id);
    // A session that went away (closed, its process gone) did not finish anything.
    if (!after || !before.working || after.working) continue;
    if (before.stopped || after.stopped) continue;
    if (id !== seen) mark(id);
  }
  for (const [id, watch] of now) if (watch.working) clear(id);
  if (seen) clear(seen);

  last = now;
  if (finished !== s.finished) setState((x) => ({ ...x, finished }));
}

/** Starts watching; called once when the app starts. */
export function trackAttention() {
  last = watchAll(getState());
  onChange(track);
}
