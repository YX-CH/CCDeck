import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { getCurrentWebview } from "@tauri-apps/api/webview";
import { open } from "@tauri-apps/plugin-dialog";
import { interrupt, sendPrompt, takeOver, type PromptAttachment } from "../lib/controller";
import { baseName } from "../lib/format";
import { isRemote } from "../lib/transport";
import { joinInput, readDraft, receiveInput, writeDraft } from "../lib/drafts";
import { useApp } from "../lib/store";
import { livePhase } from "../lib/phase";
import type { Conv, LiveSession, SlashCommand } from "../lib/types";
import { Icon, StateIcon } from "./Icon";

const MAX_SUGGESTIONS = 8;
/** Lines the input grows to before it scrolls. */
const MAX_ROWS = 4;

/** Commands matching a partially typed "/name", prefix matches first. */
function matchCommands(commands: SlashCommand[], text: string): SlashCommand[] {
  const typed = /^\/(\S*)$/.exec(text)?.[1]?.toLowerCase();
  if (typed === undefined) return [];
  const prefix = commands.filter((c) => c.name.toLowerCase().startsWith(typed));
  const inner = commands.filter(
    (c) => !c.name.toLowerCase().startsWith(typed) && c.name.toLowerCase().includes(typed),
  );
  return [...prefix, ...inner].slice(0, MAX_SUGGESTIONS);
}

/**
 * Shown in place of the input while a terminal holds the session: what that
 * terminal is doing, and the way to continue the session here instead.
 */
export function HolderBar({ convKey, holder }: { convKey: string; holder: LiveSession }) {
  const [confirming, setConfirming] = useState(false);
  const [working, setWorking] = useState(false);
  const phase = livePhase(holder);

  const confirm = () => {
    setWorking(true);
    void takeOver(convKey).finally(() => setWorking(false));
  };

  return (
    <div className="composer holder">
      <span className="holder-state">
        <Icon name={holder.remote ? "devices" : "terminal"} />
        <StateIcon kind={phase} />
        <span className="holder-title">
          {holder.remote ? "其他设备" : "终端"}
          {phase === "approval" ? "待审批" : "占用中"}
        </span>
        {holder.waitingFor && <span className="holder-detail">{holder.waitingFor}</span>}
      </span>
      {confirming ? (
        <>
          <button className="btn accent" disabled={working} onClick={confirm}>
            确认接管
          </button>
          <button className="btn" disabled={working} onClick={() => setConfirming(false)}>
            取消
          </button>
        </>
      ) : (
        <button
          className="btn"
          onClick={() => setConfirming(true)}
          title={
            holder.remote
              ? "结束其他设备启动的进程，在此窗口继续会话"
              : "结束终端中的进程，在此窗口继续会话"
          }
        >
          接管
        </button>
      )}
    </div>
  );
}

/** An image bigger than this is not pasted: it would not fit a message well. */
const MAX_IMAGE_BYTES = 10 * 1024 * 1024;

interface Attachment extends PromptAttachment {
  id: string;
  /** Image data as a data URL, for the thumbnail. */
  preview?: string;
}

function splitDataUrl(dataUrl: string): { mediaType: string; data: string } | null {
  const match = /^data:([^;,]+);base64,(.*)$/.exec(dataUrl);
  return match ? { mediaType: match[1], data: match[2] } : null;
}

/** Reads a clipboard or dropped image into an attachment. */
function imageAttachment(file: File): Promise<Attachment | null> {
  return new Promise((resolve) => {
    if (!file.type.startsWith("image/") || file.size > MAX_IMAGE_BYTES) {
      resolve(null);
      return;
    }
    const reader = new FileReader();
    reader.onload = () => {
      const dataUrl = String(reader.result ?? "");
      const split = splitDataUrl(dataUrl);
      if (!split) {
        resolve(null);
        return;
      }
      resolve({
        id: crypto.randomUUID(),
        kind: "image",
        name: file.name || "图片",
        mediaType: split.mediaType,
        data: split.data,
        preview: dataUrl,
      });
    };
    reader.onerror = () => resolve(null);
    reader.readAsDataURL(file);
  });
}

export function Composer({ conv }: { conv: Conv }) {
  // The draft belongs to the session, so closing the view or switching to
  // another session does not discard what was typed (UI-DESIGN §6.6).
  const [text, setText] = useState(() => readDraft(conv.sessionId));
  const [selected, setSelected] = useState(0);
  const [attachments, setAttachments] = useState<Attachment[]>([]);
  const [dragging, setDragging] = useState(false);
  const [attachError, setAttachError] = useState("");
  const input = useRef<HTMLTextAreaElement>(null);
  // Files chosen here live on this machine; while the session runs on another
  // one, only what travels inside the message (images) can be added.
  const remote = isRemote();
  const suggestions = useMemo(() => matchCommands(conv.commands, text), [conv.commands, text]);
  const active = Math.min(selected, suggestions.length - 1);
  const hasContent = text.trim() !== "" || attachments.length > 0;
  // Nothing reaches the remote device while its connection is being restored;
  // what is typed stays in the input until it is back.
  const offline = useApp((s) => s.target !== undefined && !s.remote?.host);
  // While generating, the one button stops the turn unless there is something to send.
  const stops = conv.running && !hasContent;

  /** Fits the box to its content, up to four lines; longer text scrolls inside. */
  const fit = useCallback(() => {
    const element = input.current;
    if (!element) return;
    element.style.height = "0px";
    const styles = getComputedStyle(element);
    const line = parseFloat(styles.lineHeight) || 0;
    const frame = parseFloat(styles.paddingTop) + parseFloat(styles.paddingBottom);
    const max = line * MAX_ROWS + frame;
    element.style.height = `${Math.min(element.scrollHeight, max)}px`;
  }, []);

  useLayoutEffect(fit, [text, fit]);

  // The width decides where lines wrap, so a resized window is measured again.
  useEffect(() => {
    const element = input.current;
    if (!element) return;
    let width = element.clientWidth;
    const observer = new ResizeObserver(() => {
      if (element.clientWidth === width) return;
      width = element.clientWidth;
      fit();
    });
    observer.observe(element);
    return () => observer.disconnect();
  }, [fit]);

  const change = (value: string) => {
    setText(value);
    setSelected(0);
    writeDraft(conv.sessionId, value);
  };

  // Text put here from elsewhere: a file referenced from the tree goes in at
  // the caret; a stopped message nothing was answered to comes back ahead of
  // whatever was typed since.
  const textNow = useRef(text);
  textNow.current = text;
  const sessionId = conv.sessionId;
  useEffect(
    () =>
      receiveInput(sessionId, (piece, mode) => {
        const element = input.current;
        const current = textNow.current;
        let next: string;
        let caret: number;
        if (mode === "replace") {
          next = piece;
          caret = piece.length;
        } else if (mode === "restore") {
          next = joinInput(piece, current, mode);
          caret = piece.length;
        } else {
          const start = element?.selectionStart ?? current.length;
          const end = element?.selectionEnd ?? current.length;
          const before = joinInput(current.slice(0, start), piece, mode);
          next = before + current.slice(end);
          caret = before.length;
        }
        textNow.current = next;
        setText(next);
        setSelected(0);
        writeDraft(sessionId, next);
        requestAnimationFrame(() => {
          element?.focus();
          element?.setSelectionRange(caret, caret);
        });
      }),
    [sessionId],
  );

  const complete = (command: SlashCommand) => {
    change(`/${command.name} `);
    input.current?.focus();
  };

  const add = (items: (Attachment | null)[]) => {
    const kept = items.filter((item): item is Attachment => item !== null);
    if (kept.length === 0) {
      setAttachError("没有可添加的图片");
      return;
    }
    setAttachError("");
    setAttachments((prev) => [...prev, ...kept]);
  };

  const remove = (id: string) =>
    setAttachments((prev) => prev.filter((item) => item.id !== id));

  const pickFiles = async () => {
    if (remote) return;
    try {
      const picked = await open({ multiple: true, title: "添加文件" });
      const paths = typeof picked === "string" ? [picked] : (picked ?? []);
      if (paths.length === 0) return;
      setAttachError("");
      setAttachments((prev) => [
        ...prev,
        ...paths.map((path) => ({
          id: crypto.randomUUID(),
          kind: "file" as const,
          name: baseName(path),
          path,
        })),
      ]);
    } catch (error) {
      setAttachError(error instanceof Error ? error.message : String(error));
    }
  };

  /** Images on the clipboard are added to the message, not pasted as text. */
  const onPaste = (e: React.ClipboardEvent<HTMLTextAreaElement>) => {
    const files = [...(e.clipboardData?.items ?? [])]
      .filter((item) => item.kind === "file" && item.type.startsWith("image/"))
      .map((item) => item.getAsFile())
      .filter((file): file is File => file !== null);
    if (files.length === 0) return;
    e.preventDefault();
    void Promise.all(files.map(imageAttachment)).then(add);
  };

  // Files dropped on the window while this session is open join the message.
  useEffect(() => {
    if (remote) return;
    let stop: (() => void) | undefined;
    let alive = true;
    getCurrentWebview()
      .onDragDropEvent((event) => {
        const payload = event.payload;
        if (payload.type === "over") setDragging(true);
        else if (payload.type === "leave") setDragging(false);
        else if (payload.type === "drop") {
          setDragging(false);
          const paths = payload.paths ?? [];
          if (paths.length === 0) return;
          setAttachments((prev) => [
            ...prev,
            ...paths.map((path) => ({
              id: crypto.randomUUID(),
              kind: "file" as const,
              name: baseName(path),
              path,
            })),
          ]);
        }
      })
      .then((off) => {
        if (alive) stop = off;
        else off();
      })
      .catch(() => {
        // Dropping is not available here; files can still be picked.
      });
    return () => {
      alive = false;
      stop?.();
    };
  }, [remote]);

  const submit = () => {
    if (!hasContent || offline) return;
    void sendPrompt(conv.key, text, attachments);
    setAttachments([]);
    change("");
  };

  const onKeyDown = (e: React.KeyboardEvent<HTMLTextAreaElement>) => {
    // Enter while an IME is composing confirms the candidate, it does not send.
    if (e.nativeEvent.isComposing) return;
    if (suggestions.length > 0) {
      if (e.key === "ArrowDown" || e.key === "ArrowUp") {
        e.preventDefault();
        const step = e.key === "ArrowDown" ? 1 : -1;
        setSelected((active + step + suggestions.length) % suggestions.length);
        return;
      }
      if (e.key === "Tab" || (e.key === "Enter" && !e.shiftKey)) {
        e.preventDefault();
        complete(suggestions[active]);
        return;
      }
    }
    // An on-screen keyboard has no Shift+Enter: there Enter starts a new line
    // and the button sends.
    if (e.key === "Enter" && !e.shiftKey && !matchMedia("(pointer: coarse)").matches) {
      e.preventDefault();
      submit();
    }
    if (e.key === "Escape" && conv.running) interrupt(conv.key);
  };

  return (
    <div className="composer" data-dragging={dragging || undefined}>
      {attachments.length > 0 && (
        <ul className="composer-attachments" aria-label="附件">
          {attachments.map((item) => (
            <li key={item.id} className="attachment" data-kind={item.kind}>
              {item.kind === "image" && item.preview ? (
                <img src={item.preview} alt={item.name} />
              ) : (
                <Icon name="file" />
              )}
              <span className="attachment-name" title={item.path ?? item.name}>
                {item.name}
              </span>
              <button
                className="icon-btn"
                onClick={() => remove(item.id)}
                title="移除附件"
                aria-label="移除附件"
              >
                <Icon name="close" />
              </button>
            </li>
          ))}
        </ul>
      )}
      {attachError && (
        <div className="composer-error" role="alert">
          {attachError}
        </div>
      )}
      {suggestions.length > 0 && (
        <ul className="popover suggestions" role="listbox" aria-label="命令">
          {suggestions.map((command, i) => (
            <li
              key={command.name}
              role="option"
              aria-selected={i === active}
              className="menu-item"
              data-cursor={i === active || undefined}
              onMouseDown={(e) => {
                e.preventDefault();
                complete(command);
              }}
            >
              <span className="suggestion-name">
                /{command.name}
                {command.argumentHint && <span> {command.argumentHint}</span>}
              </span>
              <span className="suggestion-desc">{command.description}</span>
            </li>
          ))}
        </ul>
      )}
      <button
        className="icon-btn composer-attach"
        onClick={() => void pickFiles()}
        disabled={remote}
        title={remote ? "远程连接的会话不能添加本机的文件" : "添加文件"}
        aria-label="添加文件"
      >
        <Icon name="attach" />
      </button>
      <textarea
        ref={input}
        value={text}
        rows={1}
        placeholder={remote ? "输入消息，或粘贴图片" : "输入消息，或输入 / 调用命令"}
        aria-label="消息"
        onChange={(e) => change(e.target.value)}
        onKeyDown={onKeyDown}
        onPaste={onPaste}
        autoFocus
      />
      {conv.running && hasContent && (
        <button
          className="icon-btn round"
          onClick={() => interrupt(conv.key)}
          title="停止（Esc）"
          aria-label="停止"
        >
          <Icon name="stop" />
        </button>
      )}
      <button
        className="icon-btn round accent"
        onClick={stops ? () => interrupt(conv.key) : submit}
        disabled={offline || (!stops && !hasContent)}
        title={
          offline
            ? "远程设备已断开。恢复后发送"
            : stops
              ? "停止（Esc）"
              : "发送（Enter），换行（Shift+Enter）"
        }
        aria-label={stops ? "停止" : "发送"}
      >
        <span className="swap" data-on={stops || undefined}>
          <Icon name="send" />
          <Icon name="stop" />
        </span>
      </button>
    </div>
  );
}
