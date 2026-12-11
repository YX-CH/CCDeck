/** One rendered item in a conversation. */
export type Block =
  | { kind: "user"; id: string; text: string }
  | { kind: "text"; id: string; text: string }
  | { kind: "thinking"; id: string; text: string }
  | {
      kind: "tool";
      /** The tool_use id; results are matched to it. */
      id: string;
      name: string;
      input: Record<string, unknown>;
      result?: string;
      isError?: boolean;
      /**
       * Launched to run in the background (a sub-agent, usually): its result
       * only says it started, and the call is still working until the CLI's
       * task notification for it arrives.
       */
      background?: boolean;
      /** The background sub-agent's id, which its hand-back report is sent from. */
      agentId?: string;
    }
  | { kind: "note"; id: string; text: string; tone: "info" | "error" };

export interface SlashCommand {
  name: string;
  description?: string;
  argumentHint?: string;
}

export interface ModelInfo {
  value: string;
  displayName: string;
  description?: string;
  resolvedModel?: string;
  supportsAutoMode?: boolean;
  supportsEffort?: boolean;
  supportedEffortLevels?: string[];
}

export interface PermissionSuggestion {
  type: string;
  mode?: string;
  destination?: string;
  rules?: { toolName: string; ruleContent?: string }[];
}

/** A tool call waiting for the user's decision. */
export interface PermissionRequest {
  requestId: string;
  toolName: string;
  input: Record<string, unknown>;
  suggestions: PermissionSuggestion[];
}

export interface ContextCategory {
  id: string;
  name: string;
  tokens: number;
  kind: "used" | "deferred" | "buffer" | "free";
}

/** What the running turn is doing right now, from the live stream. */
export type Activity =
  | { kind: "requesting" }
  | { kind: "thinking" }
  | { kind: "writing" }
  /**
   * The model is composing a tool call since `since` (ms since epoch); `chars`
   * of its input have arrived. The CLI sends the input in one piece just
   * before the finished message, so `chars` usually stays 0 until then.
   */
  | { kind: "tool-input"; name: string; chars: number; since: number }
  /** Tool calls are executing. */
  | { kind: "tool" }
  | { kind: "compacting" };

export interface Conv {
  /** Local id of this open conversation. */
  key: string;
  cwd: string;
  sessionId: string;
  title: string;
  blocks: Block[];
  /** Text of the assistant message currently being streamed. */
  streamText: string;
  streamThinking: string;
  /** The stored transcript is being read for the first time. */
  loading?: boolean;
  /** Id of the running `claude` process, if any. */
  procId?: string;
  running: boolean;
  /** The user asked to stop the current turn; its error result is expected. */
  interrupted?: boolean;
  /** The prompt that started the running turn (a message sent mid-turn does not). */
  turnPromptId?: string;
  /**
   * The last prompt stopped before anything answered it. It is taken off the
   * screen and its text goes back to the input of the window that sent it;
   * the CLI still keeps it in the session.
   */
  withdrawn?: { id: string; text: string };
  activity?: Activity;
  /** When the running turn started (ms since epoch). */
  turnStartedAt?: number;
  /** The process ended without being asked to; sending a message restarts it. */
  disconnected?: boolean;
  /** Byte offset up to which the stored transcript has been read. */
  transcriptOffset: number;
  /** The interactive TUI in the terminal tab is holding the session. */
  inTerminal?: boolean;
  /** Slash command to run when the terminal opens. */
  terminalInput?: string;

  /** Resolved model id reported by the CLI. */
  model?: string;
  /** Model alias the user picked; undefined means the CLI default. */
  modelChoice?: string;
  permissionMode: string;
  /** Effort level the CLI reports in effect. */
  effort?: string;
  /** Effort level the user picked; undefined means the CLI default. */
  effortChoice?: string;
  models: ModelInfo[];
  commands: SlashCommand[];
  /** Commands that only work in the interactive terminal. */
  terminalCommands: string[];

  permissions: PermissionRequest[];

  contextTokens?: number;
  contextWindow?: number;
  contextCategories?: ContextCategory[];
  costUsd?: number;
}

export type View = "chat" | "memory" | "terminal";

/** The views of an open project, in the top bar. */
export type ProjectTab = "features" | "chat" | "memory" | "terminal" | "git" | "settings";

/** A feature plugin, as its manifest describes it. */
export interface FeatureInfo {
  /** Folder name under `.ccdeck/features`. */
  id: string;
  name: string;
  description: string;
  version: string;
  /** Icon file, relative to the feature folder. */
  icon?: string | null;
  /** Page opened when the feature is selected, relative to the feature folder. */
  entry: string;
}

/** The result of scanning a project for features. */
export interface FeatureScan {
  features: FeatureInfo[];
  /** Feature folders that could not be read, one line each. */
  errors: string[];
}

/** Where a feature is served from. */
export interface FeatureOpen {
  /** URL prefix of the feature folder, ending with a slash. */
  base: string;
  url: string;
  token: string;
}

/** A session opened in the project's terminal tab, in place of the shell. */
export interface TerminalSession {
  sessionId: string;
  cwd: string;
  input?: string;
}

/** A line of program output, as `feature_exec` streams it. */
export interface FeatureExecData {
  execId: string;
  stream: "stdout" | "stderr";
  data: string;
}

export interface FeatureExecExit {
  execId: string;
  code: number | null;
}

/** A session held by a running `claude` process, as the CLI itself records it. */
export interface LiveSession {
  sessionId: string;
  pid: number;
  cwd: string;
  kind: string;
  entrypoint: string;
  /** "busy" | "idle" | "waiting" */
  status: string;
  /** What the process is waiting on the user for, e.g. "approve Bash". */
  waitingFor?: string | null;
  /** Started by this app and usable from this window: a session's shared process, or this window's terminal. */
  owned: boolean;
  /** A terminal the app runs for another device: a remote one, or the host's own window. */
  remote: boolean;
}

/** The micuapi relay account and its balance. */
export interface MicuStatus {
  base: string;
  loggedIn: boolean;
  name: string;
  /** "CNY" as the site reports it. */
  currency: string;
  /** Remaining balance, in currency units. */
  quota: number;
  used: number;
  requests: number;
  /** When the balance was last read, in ms since the epoch. */
  fetchedMs: number;
  /** Told once when the balance falls below this; zero means never. */
  alertBelow: number;
  error?: string | null;
  /** Signing in is by access token here: the browser cookie cannot be picked up. */
  tokenLogin: boolean;
}

/** What signing in needs from the window. */
export interface MicuLoginStart {
  /** A page to open in the browser, when the app cannot catch the redirect itself. */
  url?: string | null;
  /** An access token has to be pasted afterwards. */
  token: boolean;
}

/** A device as remote connections know it. */
export interface Device {
  /** Its public key: what another device enters to connect to it. */
  id: string;
  name: string;
}

export interface PeerStatus extends Device {
  connected: boolean;
  /** The system the other end runs, once it has said. */
  os?: string | null;
  /** How the connection runs while there is one. */
  path?: "direct" | "relay" | null;
  /** Round trip over the path in use, in milliseconds. */
  rttMs?: number | null;
}

/** Remote connections of this device, in both directions. */
export interface RemoteStatus {
  id: string;
  name: string;
  /** Paired devices may connect to this one. */
  enabled: boolean;
  /** New devices may ask to pair right now. */
  pairing: boolean;
  /** New devices waiting for an answer. */
  requests: Device[];
  /** Devices paired with this one. */
  devices: PeerStatus[];
  /** Devices this one has connected to, most recent first. */
  hosts: Device[];
  /** The device this one is connected to. */
  host?: PeerStatus | null;
  /** Id of the device a connection attempt is in progress to. */
  connecting?: string | null;
  /** Name of the GitHub account this device is signed in to. */
  account?: string | null;
  /** A sign-in in progress: the code to enter at GitHub. */
  login?: { userCode: string; verificationUri: string } | null;
  /** Why the last sign-in or reading of the account's devices failed. */
  accountError?: string | null;
  /** The account's other devices that accept connections. */
  accountDevices: Device[];
  /** This device can run sessions for others; a phone cannot. */
  canHost: boolean;
  /** The system firewall keeps devices on the same network to the relay. */
  firewallBlocked: boolean;
}

export interface SessionMeta {
  sessionId: string;
  cwd: string;
  title: string;
  modifiedMs: number;
}
