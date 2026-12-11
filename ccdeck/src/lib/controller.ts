import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import { getCurrentWindow, UserAttentionType } from "@tauri-apps/api/window";
import { trackAttention } from "./attention";
import { resetControlBaseline } from "./capabilities";
import { projectId } from "./format";
import { holderOf, isWorking } from "./phase";
import { forgetProject } from "./projects";
import { prefsFor, rememberChoice, rememberSession, syncPrefs } from "./prefs";
import { clearDraft, putInput } from "./drafts";
import { applyMessage, applyTranscript, nextId } from "./reduce";
import { getState, onChange, setState, updateConv } from "./store";
import { call, isRemote, on, setRemote } from "./transport";
import type {
  Block,
  Conv,
  MicuStatus,
  ContextCategory,
  Device,
  LiveSession,
  ModelInfo,
  PermissionRequest,
  RemoteStatus,
  SessionMeta,
} from "./types";

/* eslint-disable @typescript-eslint/no-explicit-any -- CLI protocol payloads */

/** Terminal-only commands of the CLI, used until a session reports its own list. */
const DEFAULT_TERMINAL_COMMANDS = ["doctor", "color", "focus", "reload-plugins"];
const STDERR_TAIL_LINES = 20;
const TITLE_CHARS = 60;
/** Prompts sent from this window, remembered so only this window takes one back. */
const SENT_KEPT = 200;
const sentHere = new Set<string>();
/** How often the sessions running on this machine are re-read. */
const LIVE_POLL_MS = 2000;
/** How long a session's process is given to exit before its transcript is deleted. */
const DELETE_WAIT_MS = 4000;
/** How long a taken-over process is given to exit. */
const TAKEOVER_WAIT_MS = 5000;
const TAKEOVER_STEP_MS = 250;
/** How often the remote device's balance is read again; it reads its own every five minutes. */
const REMOTE_BALANCE_POLL_MS = 60_000;
/** How often the delay of the connection in use is read again. */
const REMOTE_DELAY_POLL_MS = 5000;

/** Waits between attempts to restore a lost remote connection, the last one repeating. */
const RESTORE_WAITS_MS = [1000, 2000, 5000, 10_000];
/** Where the remote device in use and the sessions open on it are kept across restarts. */
const SAVED_KEY = "ccdeck.remote";

const procToConv = new Map<string, string>();
/** Number of the last line seen from each process; lines arrive numbered, in order. */
const procSeq = new Map<string, number>();
/** Conversations whose process is being started, so it is not started twice. */
const starting = new Map<string, Promise<void>>();
const stderrTail = new Map<string, string[]>();
const pending = new Map<
  string,
  { procId: string; resolve: (value: any) => void; reject: (reason: Error) => void }
>();
/** When each conversation's process last sent anything (ms since epoch). */
const lastEvent = new Map<string, number>();
/** Conversations followed from their transcript because another process holds the session. */
const mirrored = new Set<string>();
/** Transcript reads per conversation, chained so they never overlap. */
const reads = new Map<string, Promise<void>>();

function conv(key: string): Conv | undefined {
  return getState().convs[key];
}

/** When the conversation's process last produced output; undefined if it never has. */
export function lastEventAt(key: string): number | undefined {
  return lastEvent.get(key);
}

/** The prompt with this block id was sent from this window. */
export function isSentHere(id: string): boolean {
  return sentHere.has(id);
}

function addNote(key: string, text: string, tone: "info" | "error") {
  updateConv(key, (c) => ({
    ...c,
    blocks: [...c.blocks, { kind: "note", id: nextId(), text, tone }],
  }));
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/** Flashes the taskbar entry when something needs the user and the window is in the background. */
function requestAttention() {
  if (document.hasFocus()) return;
  getCurrentWindow()
    .requestUserAttention(UserAttentionType.Informational)
    .catch(() => {
      // Not available on this platform; the in-app state icons still show it.
    });
}

// ---------------------------------------------------------------- transport

function write(procId: string, message: unknown): Promise<void> {
  return call("claude_send", { procId, line: JSON.stringify(message) });
}

/** Sends a control request to a conversation's process and resolves with its response. */
async function request(key: string, body: Record<string, unknown>): Promise<any> {
  const procId = conv(key)?.procId;
  if (!procId) throw new Error("会话未连接。重新发送消息可恢复");
  const requestId = crypto.randomUUID();
  const response = new Promise<any>((resolve, reject) => {
    pending.set(requestId, { procId, resolve, reject });
  });
  try {
    await write(procId, { type: "control_request", request_id: requestId, request: body });
  } catch (error) {
    pending.delete(requestId);
    throw error;
  }
  return response;
}

function rejectPending(procId: string, reason: string) {
  for (const [id, entry] of pending) {
    if (entry.procId !== procId) continue;
    pending.delete(id);
    entry.reject(new Error(reason));
  }
}

function onControlResponse(response: any) {
  const entry = pending.get(response?.request_id);
  if (!entry) return;
  pending.delete(response.request_id);
  if (response.subtype === "success") entry.resolve(response.response ?? {});
  else entry.reject(new Error(response.error ?? "请求失败"));
}

/**
 * A request from the CLI. `replayed` ones were raised before this window was
 * watching: whoever was watching then has dealt with those that need no user.
 */
function onControlRequest(c: Conv, procId: string, msg: any, replayed: boolean): Conv {
  const req = msg.request ?? {};
  if (req.subtype === "can_use_tool") {
    if (c.permissions.some((p) => p.requestId === msg.request_id)) return c;
    const permission: PermissionRequest = {
      requestId: msg.request_id,
      toolName: req.tool_name ?? req.display_name,
      input: req.input ?? {},
      suggestions: req.permission_suggestions ?? [],
    };
    if (!replayed) requestAttention();
    return { ...c, permissions: [...c.permissions, permission] };
  }
  // The CLI waits for an answer to every request; decline the ones this app does not implement.
  if (!replayed) {
    void write(procId, {
      type: "control_response",
      response: {
        subtype: "error",
        request_id: msg.request_id,
        error: `unsupported control request: ${req.subtype}`,
      },
    }).catch(() => {});
  }
  return c;
}

function slashName(text: string): string | undefined {
  return /^\/(\S+)/.exec(text)?.[1];
}

/** The start of a turn: the prompt is shown and the turn's clock starts. */
function withPrompt(c: Conv, id: string, prompt: string): Conv {
  const command = slashName(prompt);
  return {
    ...c,
    running: true,
    // A message sent mid-turn is queued behind it; the turn's clock keeps running.
    turnStartedAt: c.running ? c.turnStartedAt : Date.now(),
    turnPromptId: c.running ? c.turnPromptId : id,
    withdrawn: undefined,
    activity: c.running ? c.activity : { kind: "requesting" },
    title: c.blocks.length === 0 && !command ? prompt.slice(0, TITLE_CHARS) : c.title,
    // /clear starts the conversation over, so the view starts over with it.
    blocks: command === "clear" ? [] : [...c.blocks, { kind: "user", id, text: prompt }],
  };
}

/**
 * The CLI repeats every prompt it is sent. One sent from this window is on
 * screen already; one sent from another device watching the session starts
 * the turn here too.
 */
function onPromptEcho(c: Conv, msg: any): Conv {
  const id: string = msg.uuid ?? nextId();
  if (c.blocks.some((b) => b.id === id)) return c;
  return withPrompt(c, id, msg.message.content);
}

/**
 * Folds lines of a process into its conversation, skipping any already seen.
 * `replayed` lines are ones the process printed while this window was not
 * watching it.
 */
function onLines(procId: string, lines: [number, string][], replayed: boolean) {
  const key = procToConv.get(procId);
  const before = key ? conv(key) : undefined;
  if (!key || !before) return;
  let last = procSeq.get(procId) ?? 0;
  let next = before;
  let finished = false;
  for (const [seq, line] of lines) {
    if (seq <= last) continue;
    last = seq;
    let msg: any;
    try {
      msg = JSON.parse(line);
    } catch {
      continue;
    }
    switch (msg.type) {
      case "control_response":
        onControlResponse(msg.response);
        continue;
      case "control_request":
        next = onControlRequest(next, procId, msg, replayed);
        continue;
      case "control_cancel_request":
        next = {
          ...next,
          permissions: next.permissions.filter((p) => p.requestId !== msg.request_id),
        };
        continue;
    }
    // Anything wrapped in a tag was generated by the CLI, not typed by anyone.
    // A sub-agent's report is not a prompt either, whatever it is marked as.
    const typed =
      msg.type === "user" &&
      msg.isReplay &&
      msg.origin?.kind !== "peer" &&
      typeof msg.message?.content === "string";
    if (typed && !msg.message.content.trimStart().startsWith("<")) {
      next = onPromptEcho(next, msg);
      continue;
    }
    next = applyMessage(next, msg, true);
    finished = msg.type === "result";
  }
  procSeq.set(procId, last);
  if (next === before) return;
  lastEvent.set(key, Date.now());
  updateConv(key, () => next);
  // A stopped prompt nothing answered goes back to the input it was sent from.
  const taken = next.withdrawn;
  if (taken && taken !== before.withdrawn && sentHere.delete(taken.id)) {
    putInput(next.sessionId, taken.text, "restore");
  }
  if (finished) {
    if (!replayed) requestAttention();
    void refreshContext(key);
    void refreshHistory();
  }
}

/** Background sub-agents end with their process; nothing more will come from them. */
function settleBackground(blocks: Block[]): Block[] {
  if (!blocks.some((b) => b.kind === "tool" && b.background)) return blocks;
  return blocks.map((b) =>
    b.kind === "tool" && b.background
      ? { ...b, background: false, result: b.result ?? "会话已断开，子代理未完成", isError: true }
      : b,
  );
}

/** State of a conversation whose process is gone, whatever it was doing. */
function detached(c: Conv): Conv {
  return {
    ...c,
    // Text streamed so far is all there will be of that message; keep it.
    blocks: settleBackground(
      c.streamText ? [...c.blocks, { kind: "text", id: nextId(), text: c.streamText }] : c.blocks,
    ),
    procId: undefined,
    running: false,
    interrupted: false,
    activity: undefined,
    turnStartedAt: undefined,
    permissions: [],
    streamText: "",
    streamThinking: "",
  };
}

/** Forgets a process: nothing more is expected from it. */
function unmap(procId: string, reason: string) {
  procToConv.delete(procId);
  procSeq.delete(procId);
  stderrTail.delete(procId);
  rejectPending(procId, reason);
}

function onExit(procId: string, code: number | null, stopped: boolean) {
  const key = procToConv.get(procId);
  const tail = stderrTail.get(procId) ?? [];
  unmap(procId, "会话已断开");
  // A process this window stopped watching is already unmapped.
  if (!key) return;
  const c = conv(key);
  if (c?.procId !== procId) return;
  if (stopped) {
    // Ended on purpose from another device, which opened the session in its
    // terminal: from here on the session is followed like any held elsewhere.
    updateConv(key, detached);
    void pollLive();
    return;
  }
  // Exiting mid-turn is a disconnect even with a clean exit code.
  const unexpected = code !== 0 || c.running;
  updateConv(key, (x) => ({ ...detached(x), disconnected: unexpected }));
  if (unexpected) {
    const detail = tail.join("\n").trim();
    addNote(
      key,
      `会话已断开（代码 ${code ?? "未知"}）。重新发送消息可恢复${detail ? `\n${detail}` : ""}`,
      "error",
    );
    requestAttention();
  }
}

export async function initController() {
  await Promise.all([
    on<{ procId: string; seq: number; line: string }>("claude:line", (e) =>
      onLines(e.procId, [[e.seq, e.line]], false),
    ),
    on<{ procId: string; lines: [number, string][] }>("claude:replay", (e) =>
      onLines(e.procId, e.lines, true),
    ),
    on<{ procId: string; line: string }>("claude:stderr", (e) => {
      const lines = stderrTail.get(e.procId);
      if (!lines) return;
      lines.push(e.line);
      if (lines.length > STDERR_TAIL_LINES) lines.shift();
    }),
    on<{ procId: string; code: number | null; stopped?: boolean }>("claude:exit", (e) =>
      onExit(e.procId, e.code, e.stopped === true),
    ),
    listen("remote:changed", () => void refreshRemote()),
    listen("remote:lost", () => void restoreRemote()),
    // A device is asking to pair: the answer is given in this window.
    listen("remote:pair-request", requestAttention),
    listen("micu:changed", () => void refreshMicu()),
    listen("micu:alert", requestAttention),
  ]);
  // The remote device this window was showing when the app last closed: its
  // sessions are what is shown again, once the connection is back.
  const saved = loadSaved();
  if (saved) {
    setRemote(true);
    setState((s) => ({ ...s, target: saved.target, historyLoading: true }));
  }
  await Promise.all([refreshHistory(), pollLive(), refreshRemote(), refreshMicu(), syncPrefs()]);
  setInterval(() => void pollLive(), LIVE_POLL_MS);
  setInterval(() => void refreshRemoteMicu(), REMOTE_BALANCE_POLL_MS);
  // The delay decides whether the full interface can be used (6.11).
  setInterval(() => {
    if (getState().target) void refreshRemote();
  }, REMOTE_DELAY_POLL_MS);
  // Coming back to the window is when stale state would be noticed.
  window.addEventListener("focus", () => void pollLive());
  // A phone cuts the connections of an app in the background without telling it.
  document.addEventListener("visibilitychange", () => {
    if (document.visibilityState === "visible") void wake();
  });
  window.addEventListener("online", () => void wake());
  onChange(save);
  onChange(rememberOpen);
  trackAttention();
  if (saved) await reopenSaved(saved);
}

/** Checks the connection to the remote device as the window comes to the front. */
async function wake() {
  if (!getState().target) return;
  // A connection found dead is reported as lost, which starts restoring it.
  await invoke("remote_wake").catch(() => {});
  void pollLive();
}

// ---------------------------------------------------------------- processes

/**
 * Connects the conversation to the process that holds its session, starting
 * one if there is none. The process may have been running for a while, for
 * another device or for this one before it lost its connection: the stored
 * transcript up to where the process began, followed by everything the
 * process has printed since, is the conversation as it stands.
 */
function ensureProc(key: string): Promise<void> {
  const c = conv(key);
  if (!c || c.procId) return Promise.resolve();
  const underway = starting.get(key);
  if (underway) return underway;
  const run = connectProc(key, c).finally(() => starting.delete(key));
  starting.set(key, run);
  return run;
}

async function connectProc(key: string, c: Conv) {
  const { procId, base, fresh } = await call<{ procId: string; base: number; fresh?: boolean }>(
    "claude_start",
    {
      opts: {
        cwd: c.cwd,
        sessionId: c.sessionId,
        model: c.modelChoice,
        permissionMode: c.permissionMode,
        effort: c.effortChoice,
      },
    },
  );
  if (!conv(key)) return;
  procToConv.set(procId, key);
  procSeq.set(procId, 0);
  stderrTail.set(procId, []);
  try {
    // What the process prints is the present; nothing shown before carries over.
    updateConv(key, (x) => ({ ...detached(x), disconnected: false, loading: true }));
    await readTranscript(key, true, base);
    await call("claude_attach", { procId, after: 0 });
  } catch (error) {
    unmap(procId, "会话未连接");
    throw error;
  } finally {
    updateConv(key, (x) => ({ ...x, loading: false }));
  }
  if (!conv(key)) {
    // Closed while it was connecting.
    unmap(procId, "会话已停止");
    call("claude_stop", { procId }).catch(() => {});
    return;
  }
  updateConv(key, (x) => ({ ...x, procId }));

  // Not awaited: the session is usable as soon as the process is up.
  request(key, { subtype: "initialize" })
    .then((info) => {
      updateConv(key, (x) => ({
        ...x,
        commands: info.commands ?? x.commands,
        models: info.models ?? x.models,
        permissionMode: info.current_permission_mode ?? x.permissionMode,
      }));
      // A process already running for another viewer keeps its own settings.
      return Promise.all([refreshSettings(key, fresh === false), refreshContext(key)]);
    })
    .catch(() => {
      // The process exited before answering; onExit reports why.
    });
}

/**
 * Stops watching the conversation's process. It ends if no other device is
 * watching it, or for everyone with `force`.
 */
function stopProc(key: string, force = false) {
  const procId = conv(key)?.procId;
  if (!procId) return;
  unmap(procId, "会话已停止");
  updateConv(key, detached);
  // Fails only if the remote device is out of reach, where the process is not ours to stop.
  call("claude_stop", { procId, force }).catch(() => {});
}

const bareModel = (id: string) => id.replace(/[.*]$/, "");

/**
 * Reads the effort in effect. With `adopt`, the model and effort the process
 * runs with replace what the conversation had chosen for it.
 */
async function refreshSettings(key: string, adopt = false) {
  let applied: { model?: string; effort?: string } | undefined;
  try {
    applied = (await request(key, { subtype: "get_settings" })).applied;
  } catch {
    // Older CLIs do not answer this; the menus keep what was chosen.
    return;
  }
  if (!applied) return;
  updateConv(key, (c) => {
    const next = { ...c, effort: applied.effort ?? c.effort };
    if (!adopt) return next;
    if (applied.effort && c.effortChoice && applied.effort !== c.effortChoice) {
      next.effortChoice = applied.effort;
    }
    const running = applied.model && bareModel(applied.model);
    if (!running) return next;
    const resolved = (value?: string) =>
      c.models.find((m) => m.value === (value ?? "default"))?.resolvedModel;
    const chosen = resolved(c.modelChoice);
    // Nothing chosen here says nothing about the process: "default" often
    // has no model of its own in the list, and the process may run with one
    // picked on another device. What it actually runs with is shown.
    if (chosen && bareModel(chosen) === running) return next;
    const matches = (m: ModelInfo) =>
      Boolean(m.resolvedModel && bareModel(m.resolvedModel) === running);
    const alias =
      c.models.find((m) => m.value !== "default" && matches(m)) ?? c.models.find(matches);
    next.modelChoice = alias ? alias.value : applied.model;
    return next;
  });
}

async function refreshContext(key: string) {
  try {
    const usage = await request(key, { subtype: "get_context_usage" });
    updateConv(key, (c) => ({
      ...c,
      model: usage.model ?? c.model,
      contextTokens: usage.totalTokens ?? c.contextTokens,
      contextWindow: usage.maxTokens ?? c.contextWindow,
      contextCategories: (usage.categories as ContextCategory[] | undefined) ?? c.contextCategories,
    }));
  } catch {
    // Context usage is a nicety; the meter keeps its last value.
  }
}

// ---------------------------------------------------------------- transcripts

interface TranscriptTail {
  lines: string[];
  offset: number;
  reset: boolean;
}

/**
 * Reads the stored transcript into the conversation: all of it with `reset`,
 * otherwise only what was appended since the last read. With `end` the read
 * stops at that byte, where the output of a running process takes over.
 */
function readTranscript(key: string, reset: boolean, end?: number): Promise<void> {
  const read = async () => {
    const c = conv(key);
    if (!c) return;
    try {
      const tail = await call<TranscriptTail>("transcript_tail", {
        sessionId: c.sessionId,
        offset: reset ? 0 : c.transcriptOffset,
        end,
      });
      const rebuild = reset || tail.reset;
      updateConv(key, (x) =>
        !rebuild && tail.lines.length === 0 && tail.offset === x.transcriptOffset
          ? x
          : { ...applyTranscript(x, tail.lines, rebuild), transcriptOffset: tail.offset },
      );
    } catch (error) {
      addNote(key, `无法读取会话记录：${errorText(error)}`, "error");
    }
  };
  const next = (reads.get(key) ?? Promise.resolve()).then(read);
  reads.set(key, next);
  return next;
}

// ---------------------------------------------------------------- live sessions

function sameLive(a: LiveSession[], b: LiveSession[]): boolean {
  return JSON.stringify(a) === JSON.stringify(b);
}

/**
 * Re-reads which sessions are running on this machine and brings every open
 * conversation in line: a session that a terminal holds is followed from its
 * transcript instead of being run a second time here.
 */
async function pollLive() {
  let live: LiveSession[];
  try {
    live = await call<LiveSession[]>("live_sessions");
  } catch {
    return;
  }
  const before = getState().live;
  if (!sameLive(before, live)) {
    setState((s) => ({ ...s, live }));
    // A session that started or ended elsewhere changes the stored history too.
    if (before.length !== live.length) void refreshHistory();
  }
  await Promise.all(getState().order.map(follow));
}

async function follow(key: string) {
  const c = conv(key);
  if (!c) return;
  if (holderOf(c, getState().live)) {
    // Two processes writing one session corrupt its history. An idle process
    // here gives way; one in the middle of a turn finishes it first.
    if (c.procId && !isWorking(c) && c.permissions.length === 0) stopProc(key);
    if (conv(key)?.procId) return;
    const first = !mirrored.has(key);
    mirrored.add(key);
    await readTranscript(key, first);
  } else if (mirrored.delete(key)) {
    // The other process is gone; connect, as for any session opened from history.
    await start(key);
  }
}

/**
 * Ends the process outside this app that holds the session and continues the
 * session here, so its prompts are answered in this window.
 */
export async function takeOver(key: string) {
  try {
    for (let waited = 0; waited <= TAKEOVER_WAIT_MS; waited += TAKEOVER_STEP_MS) {
      const c = conv(key);
      const holder = c && holderOf(c, getState().live);
      if (!c || !holder) break;
      await call("live_terminate", { sessionId: c.sessionId, pid: holder.pid });
      await sleep(TAKEOVER_STEP_MS);
      await pollLive();
    }
    const c = conv(key);
    if (!c) return;
    if (holderOf(c, getState().live)) {
      addNote(key, "终端未退出。请在终端中结束该会话后重试", "error");
      return;
    }
    mirrored.delete(key);
    await start(key);
  } catch (error) {
    addNote(key, errorText(error), "error");
  }
}

// ---------------------------------------------------------------- conversations

export async function refreshHistory() {
  try {
    const history = await call<SessionMeta[]>("list_sessions");
    setState((s) => ({ ...s, history, historyLoading: false }));
  } catch {
    // The remote device is out of reach; the list is refreshed once it is back.
    setState((s) => (s.historyLoading ? { ...s, historyLoading: false } : s));
  }
}

function addConv(cwd: string, sessionId: string, title: string): string {
  const key = crypto.randomUUID();
  const prefs = prefsFor(sessionId);
  const created: Conv = {
    key,
    cwd,
    sessionId,
    title,
    blocks: [],
    streamText: "",
    streamThinking: "",
    running: false,
    transcriptOffset: 0,
    modelChoice: prefs.model,
    permissionMode: prefs.permissionMode ?? "default",
    effortChoice: prefs.effort,
    models: [],
    commands: [],
    terminalCommands: DEFAULT_TERMINAL_COMMANDS,
    permissions: [],
  };
  setState((s) => ({
    ...s,
    convs: { ...s.convs, [key]: created },
    order: [...s.order, key],
    activeKey: key,
  }));
  return key;
}

async function start(key: string) {
  try {
    await ensureProc(key);
  } catch (error) {
    addNote(key, errorText(error), "error");
  }
}

export function newConversation(cwd: string) {
  const key = addConv(cwd, crypto.randomUUID(), "新会话");
  void start(key);
}

export async function openSession(meta: SessionMeta) {
  const { convs, order } = getState();
  const open = order.find((key) => convs[key].sessionId === meta.sessionId);
  if (open) {
    setState((s) => ({ ...s, activeKey: open }));
    return;
  }
  const key = addConv(meta.cwd, meta.sessionId, meta.title || "未命名会话");
  if (isRemote()) {
    // The session may have been set up on the device since this window
    // connected; it opens with what was chosen there.
    await syncPrefs();
    const prefs = prefsFor(meta.sessionId);
    updateConv(key, (x) =>
      x.procId
        ? x
        : {
            ...x,
            modelChoice: prefs.model,
            permissionMode: prefs.permissionMode ?? x.permissionMode,
            effortChoice: prefs.effort,
          },
    );
  }
  const c = conv(key);
  if (!c) return;
  if (holderOf(c, getState().live)) {
    // Open in a terminal: follow it rather than start a second process on it.
    mirrored.add(key);
    // A long transcript takes a while to arrive from another device.
    updateConv(key, (x) => ({ ...x, loading: true }));
    await readTranscript(key, true);
    updateConv(key, (x) => ({ ...x, loading: false }));
  } else {
    await start(key);
  }
}

export function activate(key: string) {
  setState((s) => ({ ...s, activeKey: key }));
}

/** Goes back from the session in view to the list, in a window that shows one at a time. */
export function showList() {
  setState((s) => ({ ...s, activeKey: null }));
}

export function setRemotePanel(open: boolean) {
  setState((s) => (Boolean(s.remotePanel) === open ? s : { ...s, remotePanel: open }));
}

/**
 * Removes a stored session: its transcript is deleted, and with it the session
 * from every device's list. A process still running on it is stopped first.
 */
export async function deleteSession(sessionId: string, key?: string) {
  try {
    if (key && conv(key)?.procId) {
      stopProc(key, true);
      const own = key;
      for (let waited = 0; waited < DELETE_WAIT_MS; waited += 250) {
        const c = conv(own);
        if (!c || !getState().live.some((l) => l.sessionId === c.sessionId)) break;
        await sleep(250);
        await pollLive();
      }
    }
    await call("session_delete", { sessionId });
    clearDraft(sessionId);
    if (key) closeConversation(key);
    await refreshHistory();
  } catch (error) {
    if (key) addNote(key, errorText(error), "error");
    else throw error;
  }
}

/**
 * Takes a project off the list (UI-DESIGN §6.14): every session stored for it
 * is deleted, on the device that holds them, and nothing else of the project
 * is touched. It is listed again once it is opened or a session is held in it.
 */
export async function removeProject(cwd: string) {
  const id = projectId(cwd);
  const openKeys = () =>
    getState().order.filter((key) => projectId(getState().convs[key].cwd) === id);
  const state = getState();
  const sessionIds = new Set([
    ...state.history.filter((meta) => projectId(meta.cwd) === id).map((meta) => meta.sessionId),
    ...openKeys().map((key) => state.convs[key].sessionId),
  ]);
  // A session in a terminal is not this window's to end; say so before anything is stopped.
  if (state.live.some((l) => sessionIds.has(l.sessionId) && !l.owned)) {
    throw new Error("项目有会话在终端中运行。退出终端后再移除");
  }
  let stopped = false;
  for (const key of openKeys()) {
    if (!conv(key)?.procId) continue;
    stopProc(key, true);
    stopped = true;
  }
  for (let waited = 0; stopped && waited < DELETE_WAIT_MS; waited += 250) {
    if (!getState().live.some((l) => sessionIds.has(l.sessionId))) break;
    await sleep(250);
    await pollLive();
  }
  await call("project_remove", { cwd });
  for (const key of openKeys()) closeConversation(key);
  sessionIds.forEach(clearDraft);
  if (!isRemote()) forgetProject(cwd);
  await refreshHistory();
}

export function closeConversation(key: string) {
  const sessionId = getState().convs[key]?.sessionId;
  stopProc(key);
  lastEvent.delete(key);
  mirrored.delete(key);
  reads.delete(key);
  setState((s) => {
    const { [key]: _closed, ...convs } = s.convs;
    const order = s.order.filter((k) => k !== key);
    const activeKey = s.activeKey === key ? (order[order.length - 1] ?? null) : s.activeKey;
    return {
      ...s,
      convs,
      order,
      activeKey,
      // Its terminal, if the project has it open, has nothing left to run.
      terminalSession:
        s.terminalSession?.sessionId === sessionId ? null : s.terminalSession,
    };
  });
}

// ---------------------------------------------------------------- actions

/** The connection to the remote device is down; nothing can be sent until it is back. */
export function isOffline(): boolean {
  const { target, remote } = getState();
  return target !== undefined && !remote?.host;
}

/** Something sent with a message: a file where the session runs, or an image
 *  the model is shown directly. */
export interface PromptAttachment {
  kind: "image" | "file";
  name: string;
  /** Absolute path on the machine running the session. */
  path?: string;
  /** Image data, base64 without its prefix. */
  data?: string;
  mediaType?: string;
}

export async function sendPrompt(
  key: string,
  text: string,
  attachments: PromptAttachment[] = [],
) {
  const prompt = text.trim();
  const c = conv(key);
  const files = attachments.filter((a) => a.kind === "file" && a.path);
  const images = attachments.filter((a) => a.kind === "image" && a.data);
  if (!c || (!prompt && files.length === 0 && images.length === 0) || isOffline()) return;
  // The session belongs to another process; the composer is not offered then.
  if (!c.procId && holderOf(c, getState().live)) return;

  const command = slashName(prompt);
  if (command && c.terminalCommands.includes(command) && files.length === 0 && images.length === 0) {
    openTerminal(key, prompt);
    return;
  }

  // Files are named by path, for the model to read as it works; images are
  // carried with the message itself.
  const note = files.length
    ? "\n\n附件：\n" + files.map((file) => `- ${file.path}`).join("\n")
    : "";
  const sent = prompt + note;
  const shown = prompt + (files.length ? `\n\n附件：${files.map((f) => f.name).join("、")}` : "");
  // An image on its own still needs something to be called in the list.
  const display = shown.trim() ? shown : images.length ? "图片" : "";
  const content = images.length
    ? [
        { type: "text", text: sent },
        ...images.map((image) => ({
          type: "image",
          source: { type: "base64", media_type: image.mediaType ?? "image/png", data: image.data },
        })),
      ]
    : sent;

  // The CLI repeats the prompt under this id, which is how its echo is told
  // from a prompt sent by another device.
  const uuid = crypto.randomUUID();
  const message = { type: "user", uuid, message: { role: "user", content } };
  sentHere.add(uuid);
  if (sentHere.size > SENT_KEPT) sentHere.delete(sentHere.values().next().value!);
  try {
    await ensureProc(key);
    const procId = conv(key)?.procId;
    if (!procId) return;
    lastEvent.set(key, Date.now());
    updateConv(key, (x) => withPrompt(x, uuid, display));
    try {
      await write(procId, message);
    } catch {
      // The process died without its exit having been seen yet. Start a fresh
      // one on the same session and send again, so the message is not lost.
      stopProc(key);
      await ensureProc(key);
      const restarted = conv(key)?.procId;
      if (!restarted) throw new Error("会话未连接。重新发送消息可恢复");
      updateConv(key, (x) => withPrompt(x, uuid, display));
      await write(restarted, message);
    }
  } catch (error) {
    updateConv(key, (x) => ({
      ...x,
      running: false,
      activity: undefined,
      turnStartedAt: undefined,
    }));
    addNote(key, errorText(error), "error");
  }
}

export function interrupt(key: string) {
  if (!conv(key)?.running) return;
  updateConv(key, (c) => ({ ...c, interrupted: true }));
  request(key, { subtype: "interrupt" }).catch((error) => {
    updateConv(key, (c) => ({ ...c, interrupted: false }));
    addNote(key, errorText(error), "error");
  });
}

export async function setModel(key: string, model: string) {
  rememberChoice({ model });
  updateConv(key, (c) => ({ ...c, modelChoice: model }));
  if (!conv(key)?.procId) return;
  try {
    const result = await request(key, { subtype: "set_model", model });
    updateConv(key, (c) => ({ ...c, model: result.model ?? c.model }));
    void refreshContext(key);
    // Each model may have an effort of its own in the user's settings.
    void refreshSettings(key);
  } catch (error) {
    addNote(key, `无法切换模型：${errorText(error)}`, "error");
  }
}

export async function setPermissionMode(key: string, mode: string) {
  rememberChoice({ permissionMode: mode });
  if (!conv(key)?.procId) {
    updateConv(key, (c) => ({ ...c, permissionMode: mode }));
    return;
  }
  try {
    const result = await request(key, { subtype: "set_permission_mode", mode });
    updateConv(key, (c) => ({ ...c, permissionMode: result.mode ?? mode }));
  } catch (error) {
    addNote(key, `无法切换权限模式：${errorText(error)}`, "error");
  }
}

export async function setEffort(key: string, effort: string) {
  rememberChoice({ effort });
  const previous = conv(key)?.effortChoice;
  updateConv(key, (c) => ({ ...c, effortChoice: effort }));
  if (!conv(key)?.procId) return;
  try {
    await request(key, { subtype: "apply_flag_settings", settings: { effortLevel: effort } });
    await refreshSettings(key);
  } catch (error) {
    updateConv(key, (c) => ({ ...c, effortChoice: previous }));
    addNote(key, `无法切换推理强度：${errorText(error)}`, "error");
  }
}

export type PermissionDecision =
  | { behavior: "allow"; updatedInput: Record<string, unknown>; updatedPermissions?: unknown[] }
  | { behavior: "deny"; message: string };

export function answerPermission(key: string, requestId: string, decision: PermissionDecision) {
  const procId = conv(key)?.procId;
  updateConv(key, (c) => ({
    ...c,
    permissions: c.permissions.filter((p) => p.requestId !== requestId),
  }));
  if (!procId) return;
  write(procId, {
    type: "control_response",
    response: { subtype: "success", request_id: requestId, response: decision },
  }).catch((error) => addNote(key, errorText(error), "error"));
}

// ---------------------------------------------------------------- views

/**
 * Opens the session in the project's terminal tab, in place of the shell.
 * Only one process may own a session at a time, so the stream-json process is
 * stopped first, for every device watching it; a turn in progress ends with
 * it, which is why the UI asks before doing this mid-turn.
 */
export function openTerminal(key: string, initialInput?: string) {
  const c = conv(key);
  if (!c) return;
  stopProc(key, true);
  updateConv(key, (x) => ({ ...x, inTerminal: true, terminalInput: initialInput }));
  setState((s) => ({
    ...s,
    tab: "terminal",
    terminalSession: { sessionId: c.sessionId, cwd: c.cwd, input: initialInput },
  }));
}

/**
 * The terminal gives the session back: the conversation reconnects and picks
 * up whatever happened in it. A plain shell has nothing to give back.
 */
export async function endTerminalSession() {
  const session = getState().terminalSession;
  if (!session) return;
  setState((s) => ({ ...s, terminalSession: null }));
  const key = getState().order.find(
    (k) => getState().convs[k]?.sessionId === session.sessionId,
  );
  if (!key) return;
  updateConv(key, (c) => ({ ...c, inTerminal: false, terminalInput: undefined }));
  await start(key);
  void refreshHistory();
}

export async function refreshMicu() {
  try {
    const micu = await invoke<MicuStatus>("micu_status");
    setState((s) => ({ ...s, micu }));
  } catch {
    // The window is closing, or the backend is not up yet.
  }
}

/**
 * Reads the balance of the device the sessions run on. A device that runs
 * none of its own has no account of its own to show either.
 */
export async function refreshRemoteMicu() {
  if (!isRemote()) return;
  try {
    const remoteMicu = await call<MicuStatus>("micu_status");
    setState((s) => (s.target ? { ...s, remoteMicu } : s));
  } catch {
    // Out of reach, or a version without this command: the row stays as it was.
  }
}

// ---------------------------------------------------------------- remote

export async function refreshRemote() {
  const remote = await invoke<RemoteStatus>("remote_status");
  setState((s) => ({ ...s, remote }));
}

/** Closes every open conversation, stopping its process where it runs. */
function closeAll() {
  for (const key of [...getState().order]) closeConversation(key);
}

/** Whether any open conversation is in the middle of a turn. */
export function anyRunning(): boolean {
  const { convs, order } = getState();
  return order.some((key) => isWorking(convs[key]));
}

/**
 * Connects to a remote device and shows its sessions in place of this
 * machine's. Conversations open here are closed first: their processes stop,
 * and the sessions can be opened again after returning. Sessions already
 * running on the device, in its own window say, are joined, not taken over.
 */
export async function connectRemote(id: string) {
  setState((s) => ({ ...s, remoteError: undefined }));
  await disconnectRemote();
  resetControlBaseline();
  let welcome: { name: string };
  try {
    welcome = await invoke("remote_connect", { id });
  } catch (error) {
    throw new Error((error as ConnectError).message);
  }
  closeAll();
  setRemote(true);
  setState((s) => ({
    ...s,
    target: { id: id.trim(), name: welcome.name },
    history: [],
    live: [],
    finished: {},
    historyLoading: true,
  }));
  // The delay now on the wire decides whether the full interface is offered.
  await Promise.all([
    refreshHistory(),
    pollLive(),
    refreshRemote(),
    refreshRemoteMicu(),
    // What sessions there run with is the device's, not this window's.
    syncPrefs(),
  ]);
}

/** Leaves the remote device and shows this machine's sessions again. */
export async function disconnectRemote() {
  if (!getState().target) return;
  resetControlBaseline();
  closeAll();
  setState((s) => ({
    ...s,
    target: undefined,
    history: [],
    live: [],
    remoteMicu: undefined,
    finished: {},
  }));
  // The device stops what only this one was watching as it leaves.
  await invoke("remote_disconnect").catch(() => {});
  setRemote(false);
  await Promise.all([refreshHistory(), pollLive(), syncPrefs()]);
}

/** Why `remote_connect` failed, as the backend reports it. */
interface ConnectError {
  /** The device was reached and said no. */
  denied: boolean;
  message: string;
}

let restoring = false;

/**
 * Brings every open conversation back in line with the remote device after
 * the connection was down: output it missed is sent again from where it left
 * off, and a conversation whose process is gone is connected anew, which
 * reads what happened meanwhile from the stored transcript.
 */
async function resync() {
  await pollLive();
  const { order, live } = getState();
  await Promise.all(
    order.map(async (key) => {
      const c = conv(key);
      if (!c || c.inTerminal) return;
      const procId = c.procId;
      if (procId) {
        try {
          await call("claude_attach", { procId, after: procSeq.get(procId) ?? 0 });
          return;
        } catch {
          // The process ended while this device was away.
          unmap(procId, "会话已断开");
          updateConv(key, detached);
        }
      }
      if (!holderOf(c, live)) await start(key);
    }),
  );
}

/**
 * The connection to the remote device dropped. Its sessions run on without
 * this device, so the connection is retried until it is back or the user
 * leaves, and then the conversations catch up.
 */
async function restoreRemote() {
  if (restoring) return;
  restoring = true;
  try {
    for (let attempt = 0; ; attempt++) {
      const target = getState().target;
      if (!target) return;
      try {
        await invoke("remote_connect", { id: target.id });
        if (getState().target?.id !== target.id) return;
        await Promise.all([refreshHistory(), resync(), refreshRemoteMicu(), syncPrefs()]);
        return;
      } catch (error) {
        const { denied, message } = error as ConnectError;
        if (denied) {
          // The device no longer accepts this one; trying again will not change that.
          await disconnectRemote();
          setState((s) => ({ ...s, remoteError: message }));
          requestAttention();
          return;
        }
        await sleep(RESTORE_WAITS_MS[Math.min(attempt, RESTORE_WAITS_MS.length - 1)]);
      }
    }
  } finally {
    restoring = false;
  }
}

// ---------------------------------------------------------------- across restarts

/**
 * Keeps what each connected session runs with, including permission modes
 * the CLI changes by itself, so it opens the same way next time.
 */
function rememberOpen() {
  const { convs } = getState();
  for (const key in convs) {
    const c = convs[key];
    if (!c.procId) continue;
    rememberSession(c.sessionId, {
      model: c.modelChoice,
      permissionMode: c.permissionMode,
      effort: c.effortChoice,
    });
  }
}

/** What is needed to show the same remote sessions again after the app was closed. */
interface Saved {
  target: Device;
  open: { sessionId: string; cwd: string; title: string }[];
  /** Session of the conversation in view, if one was. */
  active?: string;
}

function loadSaved(): Saved | undefined {
  try {
    const saved = JSON.parse(localStorage.getItem(SAVED_KEY) ?? "null") as Saved | null;
    return saved?.target?.id && Array.isArray(saved.open) ? saved : undefined;
  } catch {
    return undefined;
  }
}

let savedText: string | null = null;
/** What is being opened again after a restart, until that is done. */
let reopening: Saved | undefined;

/**
 * Keeps the remote device in use and the sessions open on it, so that a phone
 * whose system closed the app in the background comes back to where it was.
 * Sessions of this machine are not kept: opening them starts processes.
 */
function save() {
  const { target, order, convs, activeKey } = getState();
  // Until the sessions kept from last time are open again, they are what stays kept.
  if (reopening && target?.id === reopening.target.id) return;
  const saved: Saved | null = target
    ? {
        target,
        open: order.map((key) => {
          const { sessionId, cwd, title } = convs[key];
          return { sessionId, cwd, title };
        }),
        active: activeKey ? convs[activeKey]?.sessionId : undefined,
      }
    : null;
  const text = saved ? JSON.stringify(saved) : null;
  if (text === savedText) return;
  savedText = text;
  try {
    if (text) localStorage.setItem(SAVED_KEY, text);
    else localStorage.removeItem(SAVED_KEY);
  } catch {
    // Storage is unavailable; the app then starts unconnected, as it used to.
  }
}

/** Connects to the remote device kept by `save` and opens its sessions again. */
async function reopenSaved(saved: Saved) {
  reopening = saved;
  try {
    await reopenSessions(saved);
  } finally {
    reopening = undefined;
    save();
  }
}

async function reopenSessions(saved: Saved) {
  await restoreRemote();
  if (getState().target?.id !== saved.target.id) return;
  for (const { sessionId, cwd, title } of saved.open) {
    await openSession({ sessionId, cwd, title, modifiedMs: 0 });
  }
  const { order, convs } = getState();
  const active = order.find((key) => convs[key].sessionId === saved.active);
  setState((s) => ({ ...s, activeKey: active ?? null }));
}
