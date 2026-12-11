import { useRef, type ReactNode } from "react";
import { useLoopInView } from "../lib/inView";
import { PHASE_LABEL, type Phase } from "../lib/phase";

/* Static icons: Lucide outlines (MIT) on a 24 grid, drawn at 16px with a
   constant 1.5px stroke (UI-DESIGN §5.1). `spin` turns the glyph itself while
   an operation runs (refresh), instead of swapping in another icon. */

const PATHS = {
  folder: (
    <path d="M20 20a2 2 0 0 0 2-2V8a2 2 0 0 0-2-2h-7.9a2 2 0 0 1-1.69-.9L9.6 3.9A2 2 0 0 0 7.93 3H4a2 2 0 0 0-2 2v13a2 2 0 0 0 2 2Z" />
  ),
  plus: <path d="M5 12h14M12 5v14" />,
  close: <path d="M18 6 6 18M6 6l12 12" />,
  chevron: <path d="m9 18 6-6-6-6" />,
  back: <path d="m15 18-6-6 6-6" />,
  check: <path d="M20 6 9 17l-5-5" />,
  copy: (
    <>
      <rect x="8" y="8" width="14" height="14" rx="2" />
      <path d="M4 16c-1.1 0-2-.9-2-2V4c0-1.1.9-2 2-2h10c1.1 0 2 .9 2 2" />
    </>
  ),
  send: <path d="m5 12 7-7 7 7M12 19V5" />,
  stop: <rect x="6" y="6" width="12" height="12" rx="2" fill="currentColor" />,
  terminal: <path d="m4 17 6-6-6-6M12 19h8" />,
  unlink: (
    <path d="m18.84 12.25 1.72-1.71a5 5 0 0 0-.12-7.07 5 5 0 0 0-6.95 0l-1.72 1.71M5.17 11.75l-1.71 1.71a5 5 0 0 0 .12 7.07 5 5 0 0 0 6.95 0l1.71-1.71M8 2v3M2 8h3M16 19v3M19 16h3" />
  ),
  trash: (
    <path d="M3 6h18M19 6v14c0 1-1 2-2 2H7c-1 0-2-1-2-2V6M8 6V4c0-1 1-2 2-2h4c1 0 2 1 2 2v2" />
  ),
  search: (
    <>
      <circle cx="11" cy="11" r="8" />
      <path d="m21 21-4.3-4.3" />
    </>
  ),
  memory: (
    <path d="M4 19.5v-15A2.5 2.5 0 0 1 6.5 2H19a1 1 0 0 1 1 1v18a1 1 0 0 1-1 1H6.5a1 1 0 0 1 0-5H20" />
  ),
  message: <path d="M21 15a2 2 0 0 1-2 2H7l-4 4V5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2z" />,
  devices: (
    <>
      <path d="M18 8V6a2 2 0 0 0-2-2H4a2 2 0 0 0-2 2v7a2 2 0 0 0 2 2h8M10 19v-3.96 3.15M7 19h5" />
      <rect x="16" y="12" width="6" height="10" rx="2" />
    </>
  ),
  user: (
    <>
      <path d="M19 21v-2a4 4 0 0 0-4-4H9a4 4 0 0 0-4 4v2" />
      <circle cx="12" cy="7" r="4" />
    </>
  ),
  wallet: (
    <>
      <path d="M19 7V4a1 1 0 0 0-1-1H5a2 2 0 0 0 0 4h15a1 1 0 0 1 1 1v4h-3a2 2 0 0 0 0 4h3a1 1 0 0 0 1-1v-2a1 1 0 0 0-1-1" />
      <path d="M3 5v14a2 2 0 0 0 2 2h15a1 1 0 0 0 1-1v-4" />
    </>
  ),
  refresh: (
    <>
      <path d="M21 12a9 9 0 1 1-9-9c2.52 0 4.93 1 6.74 2.74L21 8" />
      <path d="M21 3v5h-5" />
    </>
  ),
  alert: (
    <path d="m21.73 18-8-14a2 2 0 0 0-3.48 0l-8 14A2 2 0 0 0 4 21h16a2 2 0 0 0 1.73-3M12 9v4M12 17h.01" />
  ),
  blocks: (
    <>
      <rect x="3" y="3" width="7" height="7" rx="1.5" />
      <rect x="14" y="3" width="7" height="7" rx="1.5" />
      <rect x="3" y="14" width="7" height="7" rx="1.5" />
      <rect x="14" y="14" width="7" height="7" rx="1.5" />
    </>
  ),
  spark: (
    <path d="M12 3l1.9 5.1L19 10l-5.1 1.9L12 17l-1.9-5.1L5 10l5.1-1.9Z" />
  ),
  file: (
    <>
      <path d="M15 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V7Z" />
      <path d="M14 2v4a2 2 0 0 0 2 2h4" />
    </>
  ),
  "file-plus": (
    <>
      <path d="M15 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V7Z" />
      <path d="M14 2v4a2 2 0 0 0 2 2h4M9 15h6M12 18v-6" />
    </>
  ),
  eye: (
    <>
      <path d="M2.06 12.35a1 1 0 0 1 0-.7 10.75 10.75 0 0 1 19.88 0 1 1 0 0 1 0 .7 10.75 10.75 0 0 1-19.88 0" />
      <circle cx="12" cy="12" r="3" />
    </>
  ),
  pencil: (
    <path d="M21.17 6.81a1 1 0 0 0-3.99-3.99L3.84 16.17a2 2 0 0 0-.5.83l-1.32 4.35a.5.5 0 0 0 .62.62l4.35-1.32a2 2 0 0 0 .83-.5zM15 5l4 4" />
  ),
  at: (
    <>
      <circle cx="12" cy="12" r="4" />
      <path d="M16 8v5a3 3 0 0 0 6 0v-1a10 10 0 1 0-4 8" />
    </>
  ),
  sidebar: (
    <>
      <rect x="3" y="3" width="18" height="18" rx="2" />
      <path d="M9 3v18" />
    </>
  ),
  bookmark: <path d="m19 21-7-4-7 4V5a2 2 0 0 1 2-2h10a2 2 0 0 1 2 2v16z" />,
  list: <path d="M3 12h.01M3 18h.01M3 6h.01M8 12h13M8 18h13M8 6h13" />,
  attach: (
    <path d="m21.44 11.05-9.19 9.19a6 6 0 0 1-8.49-8.49l8.57-8.57A4 4 0 1 1 18 8.84l-8.59 8.57a2 2 0 0 1-2.83-2.83l8.49-8.48" />
  ),
  image: (
    <>
      <rect x="3" y="3" width="18" height="18" rx="2" />
      <circle cx="9" cy="9" r="2" />
      <path d="m21 15-4.6-4.6a2 2 0 0 0-2.8 0L6 18" />
    </>
  ),
  settings: (
    <>
      <path d="M12 15a3 3 0 1 0 0-6 3 3 0 0 0 0 6Z" />
      <path d="M19.4 15a1.65 1.65 0 0 0 .33 1.82l.06.06a2 2 0 1 1-2.83 2.83l-.06-.06a1.65 1.65 0 0 0-1.82-.33 1.65 1.65 0 0 0-1 1.51V21a2 2 0 0 1-4 0v-.09A1.65 1.65 0 0 0 9 19.4a1.65 1.65 0 0 0-1.82.33l-.06.06a2 2 0 1 1-2.83-2.83l.06-.06A1.65 1.65 0 0 0 4.6 15a1.65 1.65 0 0 0-1.51-1H3a2 2 0 0 1 0-4h.09A1.65 1.65 0 0 0 4.6 9a1.65 1.65 0 0 0-.33-1.82l-.06-.06a2 2 0 1 1 2.83-2.83l.06.06A1.65 1.65 0 0 0 9 4.6 1.65 1.65 0 0 0 10 3.09V3a2 2 0 0 1 4 0v.09A1.65 1.65 0 0 0 15 4.6a1.65 1.65 0 0 0 1.82-.33l.06-.06a2 2 0 1 1 2.83 2.83l-.06.06A1.65 1.65 0 0 0 19.4 9c.14.6.66 1.05 1.28 1.05H21a2 2 0 0 1 0 4h-.09c-.62 0-1.14.45-1.28 1.05Z" />
    </>
  ),
  archive: (
    <>
      <rect x="2" y="4" width="20" height="5" rx="1" />
      <path d="M4 9v10a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V9M10 13h4" />
    </>
  ),
  branch: (
    <>
      <path d="M6 3v12" />
      <circle cx="18" cy="6" r="3" />
      <circle cx="6" cy="18" r="3" />
      <path d="M18 9a9 9 0 0 1-9 9" />
    </>
  ),
  upload: <path d="M12 3v12m0-12 4 4m-4-4-4 4M4 17v2a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2v-2" />,
  download: <path d="M12 21V9m0 12 4-4m-4 4-4-4M4 5V4a1 1 0 0 1 1-1h14a1 1 0 0 1 1 1v1" />,
  external: <path d="M15 3h6v6M10 14 21 3M18 13v6a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h6" />,
} satisfies Record<string, ReactNode>;

export type IconName = keyof typeof PATHS;

export function Icon({
  name,
  large,
  spin,
}: {
  name: IconName;
  large?: boolean;
  /** The glyph itself rotates while the action it starts is running. */
  spin?: boolean;
}) {
  const svg = useRef<SVGSVGElement>(null);
  useLoopInView(svg, spin === true);
  const className = ["icon", large && "icon-large", spin && "icon-spin"]
    .filter(Boolean)
    .join(" ");
  return (
    <svg ref={svg} className={className} viewBox="0 0 24 24" aria-hidden="true">
      {PATHS[name]}
    </svg>
  );
}

/* Dynamic icons: one per state (UI-DESIGN §5.3), on the 16 grid. The motion
   runs while the state lasts and the icon is in view (§5.4); `still` holds the
   static frame where the icon is a standing mark rather than an event. */

/** `waiting` shares the ring with `thinking`: the shape means waiting,
 *  the glyph beside it names what is being waited for. */
export type StateKind = Phase | "done" | "failed" | "waiting";

const STATE_LABEL: Record<StateKind, string> = {
  ...PHASE_LABEL,
  done: "完成",
  failed: "失败",
  waiting: "等待",
};

const STATE_SHAPES: Record<StateKind, ReactNode> = {
  idle: <circle cx="8" cy="8" r="3" />,
  generating: (
    <>
      <path className="bar" d="M4 4v8" />
      <path className="bar" d="M8 4v8" />
      <path className="bar" d="M12 4v8" />
    </>
  ),
  thinking: <circle className="breathe" cx="8" cy="8" r="4.5" />,
  waiting: <circle className="breathe" cx="8" cy="8" r="4.5" />,
  // Three quarters of the circle: 2πr × ¾ drawn, the rest gap.
  tool: <circle className="spin" cx="8" cy="8" r="5.5" pathLength="4" strokeDasharray="3 1" />,
  compacting: (
    <>
      <path className="converge-left" d="M1.5 8h4M3.5 6l2 2-2 2" />
      <path className="converge-right" d="M14.5 8h-4M12.5 6l-2 2 2 2" />
    </>
  ),
  approval: (
    <>
      <circle cx="8" cy="8" r="2.5" fill="currentColor" stroke="none" />
      <circle className="ripple" cx="8" cy="8" r="2.5" />
    </>
  ),
  // The Lucide "unlink" outline, scaled from its 24 grid to this one.
  disconnected: (
    <svg viewBox="0 0 24 24" width="16" height="16">
      {PATHS.unlink}
    </svg>
  ),
  done: <path className="draw" d="M3 8.5l3.2 3.2L13 4.8" pathLength="1" />,
  failed: <path className="shake" d="M4 4l8 8M12 4l-8 8" />,
};

/** States whose icon loops while it lasts. */
const LOOPING: ReadonlySet<StateKind> = new Set<StateKind>([
  "generating",
  "thinking",
  "waiting",
  "tool",
  "compacting",
]);

export function StateIcon({
  kind,
  still,
  label,
}: {
  kind: StateKind;
  still?: boolean;
  /** Names the subject when the same shape stands for more than one operation. */
  label?: string;
}) {
  const name = label ?? STATE_LABEL[kind];
  const svg = useRef<SVGSVGElement>(null);
  useLoopInView(svg, LOOPING.has(kind) && !still);
  return (
    <svg
      ref={svg}
      className={`state-icon state-${kind}`}
      data-still={still || undefined}
      viewBox="0 0 16 16"
      role="img"
      aria-label={name}
    >
      <title>{name}</title>
      {STATE_SHAPES[kind]}
    </svg>
  );
}

/* Icons of the current choice (UI-DESIGN §5.3): they change only when the
   value does, and their static frame already reads as that value. */

const EFFORT_LEVELS = ["low", "medium", "high", "xhigh", "max"];

/** The level as filled signal bars: the stronger, the more bars stand. */
export function EffortIcon({ level }: { level: string }) {
  const filled = EFFORT_LEVELS.indexOf(level) + 1;
  // Tops rise from left to right; the baseline keeps them aligned.
  const bars = [
    [2, 10.6],
    [4.9, 8.5],
    [7.8, 6.4],
    [10.7, 4.3],
    [13.6, 2.2],
  ];
  return (
    <svg className="effort-icon" viewBox="0 0 16 16" aria-hidden="true">
      {bars.map(([x, top], i) => (
        <path
          key={x}
          className="effort-bar"
          data-on={i < filled || undefined}
          d={`M${x} 13.2V${top}`}
        />
      ))}
    </svg>
  );
}

/**
 * The mode as a shield with a symbol inside: approval, edits, a plan, or
 * automatic running. The interior cross-fades in place.
 */
export function PermissionIcon({ mode }: { mode: string }) {
  const kind =
    mode === "acceptEdits" ? "edits" : mode === "plan" ? "plan" : mode === "auto" ? "auto" : "default";
  return (
    <svg className="permission-icon" data-mode={kind} viewBox="0 0 16 16" aria-hidden="true">
      <path
        className="permission-shield"
        d="M8 1.4 13.1 3.4v4.2c0 3.1-2.2 5.5-5.1 6.7-2.9-1.2-5.1-3.6-5.1-6.7V3.4Z"
      />
      <g className="permission-glyph permission-glyph-default">
        <path d="m5.7 8.1 1.5 1.5 3.1-3.1" />
      </g>
      <g className="permission-glyph permission-glyph-edits">
        <path d="m5.6 10.4.3-1.6 3.4-3.4 1.3 1.3-3.4 3.4-1.6.3Z" />
      </g>
      <g className="permission-glyph permission-glyph-plan">
        <path d="M5.5 6.3h5M5.5 8.3h5M5.5 10.3h3.2" />
      </g>
      <g className="permission-glyph permission-glyph-auto">
        <path d="M8.6 4.8 6.1 8.2h1.7L7.1 11l2.7-3.5H8.1Z" />
      </g>
    </svg>
  );
}
