import { useEffect, useRef } from "react";
import { FitAddon } from "@xterm/addon-fit";
import { Terminal } from "@xterm/xterm";
import "@xterm/xterm/css/xterm.css";
import { call, on } from "../lib/transport";

/** Body size of the terminal text, matching --text-editor. */
const FONT_SIZE = 13;

function decodeBase64(data: string): Uint8Array {
  const binary = atob(data);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  return bytes;
}

function token(name: string): string {
  return getComputedStyle(document.documentElement).getPropertyValue(name).trim();
}

interface Props {
  cwd: string;
  /** The session of the `claude` TUI; absent runs the project's shell. */
  sessionId?: string;
  initialInput?: string;
  /** A program to run instead of `claude` or the shell. */
  program?: string;
  args?: string[];
  /** The process behind the terminal ended; the pane has nothing left to show. */
  onExit?: () => void;
}

/**
 * A pseudo-terminal in the project: the interactive `claude` TUI for a
 * session, or the project's shell. One is mounted per visit.
 */
export function TerminalPane({ cwd, sessionId, initialInput, program, args, onExit }: Props) {
  const host = useRef<HTMLDivElement>(null);
  const exited = useRef(onExit);
  exited.current = onExit;

  useEffect(() => {
    const element = host.current;
    if (!element) return;

    const ptyId = crypto.randomUUID();
    const term = new Terminal({
      fontFamily: token("--font-mono"),
      fontSize: FONT_SIZE,
      cursorBlink: true,
      // One fixed dark palette in both themes (UI-DESIGN §6.9).
      theme: { background: token("--terminal-bg"), foreground: token("--terminal-fg") },
    });
    const fit = new FitAddon();
    term.loadAddon(fit);
    term.open(element);
    fit.fit();
    term.focus();

    const input = term.onData((data) => void call("pty_write", { ptyId, data }));
    const resize = new ResizeObserver(() => {
      fit.fit();
      void call("pty_resize", { ptyId, cols: term.cols, rows: term.rows });
    });
    resize.observe(element);

    // Listeners are registered before the process starts so no output is missed.
    const listeners = Promise.all([
      on<{ ptyId: string; data: string }>("pty:data", (e) => {
        if (e.ptyId === ptyId) term.write(decodeBase64(e.data));
      }),
      on<{ ptyId: string }>("pty:exit", (e) => {
        if (e.ptyId !== ptyId) return;
        exited.current?.();
      }),
    ]);
    listeners
      .then(() =>
        call("pty_open", {
          opts: { ptyId, cwd, sessionId, initialInput, program, args, cols: term.cols, rows: term.rows },
        }),
      )
      .catch((error) => term.write(`\r\n${String(error)}\r\n`));

    return () => {
      resize.disconnect();
      input.dispose();
      void listeners.then((unlisten) => unlisten.forEach((off) => off()));
      void call("pty_close", { ptyId });
      term.dispose();
    };
    // The pane is mounted once per terminal visit; its props do not change while open.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  return <div className="terminal" ref={host} />;
}
