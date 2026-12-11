import { useState } from "react";
import { endTerminalSession } from "../lib/controller";
import { useApp } from "../lib/store";
import { EmptyState } from "./Controls";
import { TerminalPane } from "./TerminalPane";

/**
 * The terminal tab (UI-DESIGN §6.15): the project's shell, or — while the
 * chat hands a session over — the interactive `claude` TUI for that session.
 */
export function ProjectTerminal({ cwd }: { cwd: string }) {
  const session = useApp((s) => s.terminalSession);
  const [generation, setGeneration] = useState(0);
  const [exited, setExited] = useState(false);

  if (session) {
    return (
      <TerminalPane
        key={`${session.sessionId}:${generation}`}
        cwd={session.cwd}
        sessionId={session.sessionId}
        initialInput={session.input}
        // The TUI is gone; the conversation takes the session back.
        onExit={() => void endTerminalSession()}
      />
    );
  }

  if (exited) {
    return (
      <EmptyState icon="terminal" title="终端已退出">
        <button
          className="btn"
          onClick={() => {
            setExited(false);
            setGeneration((n) => n + 1);
          }}
        >
          重新打开
        </button>
      </EmptyState>
    );
  }

  return (
    <TerminalPane
      key={`shell:${generation}`}
      cwd={cwd}
      onExit={() => setExited(true)}
    />
  );
}
