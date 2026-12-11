import { call } from "./transport";
import { getState, setState } from "./store";
import { rememberProject, type SessionRow } from "./projects";
import { activate, endTerminalSession, openSession } from "./controller";
import type { FeatureScan, ProjectTab } from "./types";

/**
 * Navigation between the two levels: the project home, and one open project
 * with its four views (features, chat, memory, terminal).
 */

export function openProject(cwd: string) {
  rememberProject(cwd);
  setState((s) => ({
    ...s,
    project: cwd,
    tab: "chat",
    featureId: null,
    features: [],
    featureErrors: [],
    featuresLoading: undefined,
    terminalSession: null,
  }));
  void refreshFeatures();
}

/**
 * Goes straight to a session of another project, from the top bar's
 * indicator: leaving this project ends its terminal, as going home does.
 */
export function openProjectSession(cwd: string, session: SessionRow) {
  const { project } = getState();
  if (project) void endTerminalSession();
  openProject(cwd);
  if (session.convKey) activate(session.convKey);
  else if (session.meta) void openSession(session.meta);
}

/** Back to the project home. Sessions already open keep running. */
export function closeProject() {
  endTerminalSession();
  setState((s) => ({ ...s, project: undefined, featureId: null }));
}

/** Switches the view under the top bar; leaving the terminal ends what it holds. */
export function setTab(tab: ProjectTab) {
  const { tab: current } = getState();
  if (current === tab) return;
  if (current === "terminal") void endTerminalSession();
  setState((s) => ({ ...s, tab }));
}

export function openFeature(id: string) {
  setState((s) =>
    s.tab === "features" && s.featureId === id ? s : { ...s, tab: "features", featureId: id },
  );
}

/** Returns from a feature to the list of the project's features. */
export function closeFeature() {
  setState((s) => (s.featureId === null ? s : { ...s, featureId: null }));
}

/**
 * Reads the feature manifests of the open project. Features live with the
 * project, so a window showing another device's projects has none to scan.
 */
export async function refreshFeatures() {
  const { project } = getState();
  if (!project) {
    setState((s) => ({ ...s, features: [], featureErrors: [], featuresLoading: false }));
    return;
  }
  setState((s) => ({ ...s, featuresLoading: true }));
  try {
    const result = await call<FeatureScan>("feature_scan", { project });
    // A scan that finished after another project was opened is not its result.
    if (getState().project !== project) return;
    setState((s) => ({
      ...s,
      features: result.features,
      featureErrors: result.errors,
      featuresLoading: false,
      featureId:
        s.featureId && !result.features.some((f) => f.id === s.featureId) ? null : s.featureId,
    }));
  } catch (error) {
    if (getState().project !== project) return;
    setState((s) => ({
      ...s,
      features: [],
      featureErrors: [error instanceof Error ? error.message : String(error)],
      featuresLoading: false,
      featureId: null,
    }));
  }
}
