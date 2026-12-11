import { baseName, projectId } from "./format";
import { convPhase, holderOf, isLooping, livePhase, mostUrgent, type Phase } from "./phase";
import type { AppState } from "./store";
import type { SessionMeta } from "./types";

/** Where the projects opened so far are kept between launches. */
const RECENTS_KEY = "ccdeck.projects";
/** Enough to find a project again after its sessions are gone. */
const RECENTS_MAX = 40;

interface RecentProject {
  cwd: string;
  openedMs: number;
}

function readRecents(): RecentProject[] {
  try {
    const parsed = JSON.parse(localStorage.getItem(RECENTS_KEY) ?? "[]");
    if (!Array.isArray(parsed)) return [];
    return parsed.filter(
      (entry): entry is RecentProject =>
        typeof entry?.cwd === "string" && typeof entry?.openedMs === "number",
    );
  } catch {
    return [];
  }
}

/** Records that a project was opened; the project home lists it first. */
export function rememberProject(cwd: string) {
  try {
    const recents = readRecents().filter((entry) => projectId(entry.cwd) !== projectId(cwd));
    recents.unshift({ cwd, openedMs: Date.now() });
    localStorage.setItem(RECENTS_KEY, JSON.stringify(recents.slice(0, RECENTS_MAX)));
  } catch {
    // Storage is unavailable; the list then comes from sessions alone.
  }
}

/** Forgets that a project was opened, until it is opened again. */
export function forgetProject(cwd: string) {
  try {
    const recents = readRecents().filter((entry) => projectId(entry.cwd) !== projectId(cwd));
    localStorage.setItem(RECENTS_KEY, JSON.stringify(recents));
  } catch {
    // Nothing was remembered where storage is unavailable.
  }
}

export interface SessionRow {
  sessionId: string;
  title: string;
  /** Undefined for a session that has not been stored yet. */
  modifiedMs?: number;
  /** Key of the open conversation on this session, if there is one. */
  convKey?: string;
  phase: Phase;
  /** A terminal outside the app, or another device, is running it. */
  external: boolean;
  /** The one running it is another device. */
  remote: boolean;
  meta?: SessionMeta;
}

export interface ProjectSummary {
  id: string;
  cwd: string;
  name: string;
  sessions: SessionRow[];
  /** What the project's sessions amount to. */
  phase: Phase;
  /** When the project was last used, in ms since the epoch; 0 if never. */
  lastUsed: number;
}

/**
 * Projects, most recently used first, each with its sessions: the stored ones
 * plus conversations opened here that have no transcript yet. Projects opened
 * before but without a session yet are listed from what was remembered, unless
 * the window shows another device's projects.
 */
export function projectSummaries({ convs, order, history, live, target }: AppState): ProjectSummary[] {
  const projects = new Map<string, ProjectSummary>();
  const projectFor = (cwd: string) => {
    const id = projectId(cwd);
    let project = projects.get(id);
    if (!project) {
      project = { id, cwd, name: baseName(cwd), sessions: [], phase: "idle", lastUsed: 0 };
      projects.set(id, project);
    }
    return project;
  };
  const touch = (project: ProjectSummary, ms: number | undefined) => {
    if (ms !== undefined && ms > project.lastUsed) project.lastUsed = ms;
  };

  const convBySession = new Map(order.map((key) => [convs[key].sessionId, convs[key]]));
  const stored = new Set(history.map((s) => s.sessionId));

  // New conversations first: they are the newest thing in their project.
  for (const key of [...order].reverse()) {
    const conv = convs[key];
    if (stored.has(conv.sessionId)) continue;
    const project = projectFor(conv.cwd);
    project.sessions.push({
      sessionId: conv.sessionId,
      title: conv.title,
      convKey: key,
      phase: convPhase(conv, live),
      external: false,
      remote: false,
    });
  }
  // History arrives newest first, so projects and their sessions keep that order.
  for (const meta of history) {
    const conv = convBySession.get(meta.sessionId);
    const running = live.find((l) => l.sessionId === meta.sessionId && !l.owned);
    const holder = conv && !conv.procId ? holderOf(conv, live) : running;
    const project = projectFor(meta.cwd);
    touch(project, meta.modifiedMs);
    project.sessions.push({
      sessionId: meta.sessionId,
      title: conv?.title ?? (meta.title || "未命名会话"),
      modifiedMs: meta.modifiedMs,
      convKey: conv?.key,
      phase: conv ? convPhase(conv, live) : running ? livePhase(running) : "idle",
      external: holder !== undefined,
      remote: holder?.remote === true,
      meta,
    });
  }
  if (!target) {
    for (const recent of readRecents()) {
      touch(projectFor(recent.cwd), recent.openedMs);
    }
  }
  for (const project of projects.values()) {
    project.phase = mostUrgent(project.sessions.map((s) => s.phase));
  }
  return [...projects.values()].sort(
    (a, b) => b.lastUsed - a.lastUsed || a.name.localeCompare(b.name),
  );
}

/** The summary of one project, or undefined if it has no sessions and was never opened. */
export function findProject(
  state: AppState,
  cwd: string,
): ProjectSummary | undefined {
  return projectSummaries(state).find((p) => p.id === projectId(cwd));
}

/** What another project calls for, most urgent first (UI-DESIGN §6.15). */
export type PeerTone = "approval" | "done" | "working";

export interface PeerProject {
  project: ProjectSummary;
  tone: PeerTone;
  /** The session the call comes from: where a press on it leads. */
  session: SessionRow;
  /** Changes when the same call comes again, so its arrival plays again. */
  stamp: string;
}

const TONE_ORDER: PeerTone[] = ["approval", "done", "working"];

/**
 * The projects other than `cwd` that have something going on: a session
 * waiting for the user, a turn that ended unseen, or sessions at work.
 */
export function peerProjects(state: AppState, cwd: string): PeerProject[] {
  const here = projectId(cwd);
  const peers: PeerProject[] = [];
  for (const project of projectSummaries(state)) {
    if (project.id === here) continue;
    const waiting = project.sessions.find((s) => s.phase === "approval");
    if (waiting) {
      peers.push({ project, tone: "approval", session: waiting, stamp: waiting.sessionId });
      continue;
    }
    let done: SessionRow | undefined;
    let doneAt = 0;
    for (const session of project.sessions) {
      const at = state.finished[session.sessionId];
      if (at !== undefined && at > doneAt && !isLooping(session.phase)) {
        done = session;
        doneAt = at;
      }
    }
    if (done) {
      peers.push({ project, tone: "done", session: done, stamp: `${done.sessionId}:${doneAt}` });
      continue;
    }
    const working = project.sessions.find((s) => isLooping(s.phase));
    if (working) {
      peers.push({ project, tone: "working", session: working, stamp: working.sessionId });
    }
  }
  // projectSummaries already lists the most recently used first within a tone.
  return peers.sort((a, b) => TONE_ORDER.indexOf(a.tone) - TONE_ORDER.indexOf(b.tone));
}
