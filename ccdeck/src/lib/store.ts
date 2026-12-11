import { useSyncExternalStore } from "react";
import type {
  Conv,
  Device,
  FeatureInfo,
  LiveSession,
  MicuStatus,
  ProjectTab,
  RemoteStatus,
  SessionMeta,
  TerminalSession,
} from "./types";

export interface AppState {
  convs: Record<string, Conv>;
  /** Open conversations, in the order they were opened. */
  order: string[];
  activeKey: string | null;
  history: SessionMeta[];
  /** Sessions held by any running `claude` process on this machine. */
  live: LiveSession[];
  remote?: RemoteStatus;
  micu?: MicuStatus;
  /** The balance of the remote device's relay account, read from it while connected. */
  remoteMicu?: MicuStatus;
  /** The list of sessions is being read; an empty list means nothing until it ends. */
  historyLoading?: boolean;
  /**
   * The remote device whose sessions this window shows, instead of this
   * machine's. Stays set while its connection is being restored.
   */
  target?: Device;
  /** Why the remote device was left without the user asking, until the next attempt. */
  remoteError?: string;
  /** The remote connections panel is open. */
  remotePanel?: boolean;
  /** The project open at the first level; its folder is the key. */
  project?: string;
  /** The view of the open project shown below the top bar. */
  tab: ProjectTab;
  /** Feature plugins found in the open project. */
  features: FeatureInfo[];
  /** Feature folders that could not be read. */
  featureErrors: string[];
  featuresLoading?: boolean;
  /** The feature shown in the features tab; null means its list. */
  featureId?: string | null;
  /** A session opened in the terminal tab instead of the project's shell. */
  terminalSession?: TerminalSession | null;
  /**
   * Sessions whose turn ended while nobody was looking at them, by session id,
   * with the time it ended. Cleared once the session is shown (UI-DESIGN §6.15).
   */
  finished: Record<string, number>;
}

let state: AppState = {
  convs: {},
  order: [],
  activeKey: null,
  history: [],
  live: [],
  tab: "chat",
  features: [],
  featureErrors: [],
  finished: {},
};
const listeners = new Set<() => void>();

export const getState = () => state;

export function setState(update: (s: AppState) => AppState) {
  const next = update(state);
  if (next === state) return;
  state = next;
  listeners.forEach((l) => l());
}

export function updateConv(key: string, update: (c: Conv) => Conv) {
  setState((s) => {
    const conv = s.convs[key];
    if (!conv) return s;
    const next = update(conv);
    return next === conv ? s : { ...s, convs: { ...s.convs, [key]: next } };
  });
}

/** Calls `listener` after every change of the state, for as long as the app runs. */
export function onChange(listener: () => void) {
  listeners.add(listener);
}

function subscribe(listener: () => void) {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

/** Subscribes to a slice of the store. The selector must return a stable reference. */
export function useApp<T>(select: (s: AppState) => T): T {
  return useSyncExternalStore(subscribe, () => select(state));
}
