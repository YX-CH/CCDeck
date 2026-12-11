import { useRef, useState, type ReactNode } from "react";
import { useLoopInView } from "../lib/inView";

/* Tool icons (UI-DESIGN §5.6): one glyph per kind of operation, on the 16 grid.
   The glyph acts the operation out while the call runs, then rests on its
   static frame; the colour says how the call stands. */

export type ToolGlyph =
  | "read"
  | "write"
  | "edit"
  | "bash"
  | "search"
  | "glob"
  | "agent"
  | "web"
  | "todo"
  | "skill"
  | "mcp"
  | "other";

const GLYPH_OF: Record<string, ToolGlyph> = {
  Read: "read",
  NotebookRead: "read",
  Write: "write",
  Edit: "edit",
  MultiEdit: "edit",
  NotebookEdit: "edit",
  Bash: "bash",
  BashOutput: "bash",
  KillShell: "bash",
  KillBash: "bash",
  PowerShell: "bash",
  Monitor: "bash",
  Grep: "search",
  ToolSearch: "search",
  Glob: "glob",
  LS: "glob",
  Agent: "agent",
  Task: "agent",
  SendMessage: "agent",
  Workflow: "agent",
  WebFetch: "web",
  WebSearch: "web",
  TodoWrite: "todo",
  TaskCreate: "todo",
  TaskUpdate: "todo",
  TaskList: "todo",
  TaskGet: "todo",
  EnterPlanMode: "todo",
  ExitPlanMode: "todo",
  Skill: "skill",
};

export function toolGlyph(name: string): ToolGlyph {
  return GLYPH_OF[name] ?? (name.startsWith("mcp__") ? "mcp" : "other");
}

const SHAPES: Record<ToolGlyph, ReactNode> = {
  // An eye whose pupil runs along the line being read.
  read: (
    <>
      <path d="M1.5 8S3.9 3.5 8 3.5 14.5 8 14.5 8 12.1 12.5 8 12.5 1.5 8 1.5 8Z" />
      <circle className="t-pupil" cx="8" cy="8" r="1.75" />
    </>
  ),
  // A page whose lines are written one after the other.
  write: (
    <>
      <path d="M9 1.75H4v12.5h8.5v-9Z" />
      <path d="M9 1.75v3.5h3.5" />
      <path className="t-draw-a" d="M6.25 8.5h4" pathLength="1" />
      <path className="t-draw-b" d="M6.25 11.25h4" pathLength="1" />
    </>
  ),
  // A pencil moving along the line it changes.
  edit: (
    <>
      <path className="t-pen" d="M11 2.5 13.5 5 6 12.5l-3 .5.5-3Z" />
      <path className="t-draw-a" d="M9 13.25h4.5" pathLength="1" />
    </>
  ),
  // A prompt with its cursor blinking.
  bash: (
    <>
      <path d="M2.5 4.5 6 8l-3.5 3.5" />
      <path className="t-cursor" d="M8.5 12h5" />
    </>
  ),
  // A lens circling over what it searches.
  search: (
    <g className="t-lens">
      <circle cx="7" cy="7" r="4.25" />
      <path d="m10.25 10.25 3.25 3.25" />
    </g>
  ),
  // A folder whose content is swept through.
  glob: (
    <>
      <path d="M2 12.75v-9h4L7.5 5.5H14v7.25Z" />
      <path className="t-draw-a" d="M5 9.25h6" pathLength="1" />
    </>
  ),
  // The session at the centre, its sub-agents in orbit.
  agent: (
    <>
      <circle cx="8" cy="8" r="2.25" />
      <g className="t-orbit">
        <circle className="t-dot" cx="8" cy="2.25" r="1.1" />
        <circle className="t-dot" cx="8" cy="13.75" r="1.1" />
      </g>
    </>
  ),
  // A globe turning: its meridian narrows and widens.
  web: (
    <>
      <circle cx="8" cy="8" r="6" />
      <path d="M2 8h12" />
      <ellipse className="t-meridian" cx="8" cy="8" rx="2.75" ry="6" />
    </>
  ),
  // A list ticked off item by item.
  todo: (
    <>
      <path className="t-draw-a" d="M2.5 4.75 4 6.25l2.5-3" pathLength="1" />
      <path d="M9 4.75h4.5" />
      <path className="t-draw-b" d="M2.5 10.75 4 12.25l2.5-3" pathLength="1" />
      <path d="M9 10.75h4.5" />
    </>
  ),
  // A four-point star, turning a quarter as it twinkles.
  skill: <path className="t-star" d="M8 2l1.6 4.4L14 8l-4.4 1.6L8 14l-1.6-4.4L2 8l4.4-1.6Z" />,
  // A plug going into its socket.
  mcp: (
    <>
      <g className="t-plug">
        <path d="M6 2v3M10 2v3" />
        <path d="M4.25 5h7.5v2.25a3.75 3.75 0 0 1-7.5 0Z" />
      </g>
      <path d="M8 11v3" />
    </>
  ),
  // A nut turned one flat at a time.
  other: (
    <g className="t-nut">
      <path d="M8 1.75 13.4 4.9v6.2L8 14.25 2.6 11.1V4.9Z" />
      <circle cx="8" cy="8" r="2" />
    </g>
  ),
};

export type ToolIconState = "running" | "done" | "failed";

const STATE_LABEL: Record<ToolIconState, string> = {
  running: "工具执行中",
  done: "完成",
  failed: "失败",
};

export function ToolIcon({ name, state }: { name: string; state: ToolIconState }) {
  const svg = useRef<SVGSVGElement>(null);
  useLoopInView(svg, state === "running");
  // The result is an event only if it arrived while the icon was on screen:
  // a call replayed from history shows its result without announcing it.
  const [first] = useState(state);
  const label = STATE_LABEL[state];
  return (
    <svg
      ref={svg}
      className="state-icon tool-icon"
      data-glyph={toolGlyph(name)}
      data-state={state}
      data-fresh={state !== first || undefined}
      viewBox="0 0 16 16"
      role="img"
      aria-label={label}
    >
      <title>{label}</title>
      {SHAPES[toolGlyph(name)]}
    </svg>
  );
}
