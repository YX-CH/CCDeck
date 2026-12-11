import type { ProjectTab } from "../lib/types";

/**
 * The icons of the project top bar. Each carries the state of the view
 * it opens (UI-DESIGN §5): animation runs while that state lasts, and the
 * static frame is complete on its own.
 */
export function NavIcon({
  tab,
  active,
  busy,
  alert,
}: {
  tab: ProjectTab;
  /** The view is the one shown. */
  active: boolean;
  /** Something in the view is working: generating, scanning, running. */
  busy?: boolean;
  /** Something in the view waits for the user. */
  alert?: boolean;
}) {
  const common = {
    className: "nav-icon",
    viewBox: "0 0 16 16",
    "aria-hidden": true as const,
    "data-busy": busy || undefined,
    "data-live": busy || undefined,
  };
  switch (tab) {
    case "features":
      return (
        <svg {...common}>
          <rect className="nav-tile" x="2.25" y="2.25" width="4.6" height="4.6" rx="1.3" />
          <rect className="nav-tile" x="9.15" y="2.25" width="4.6" height="4.6" rx="1.3" />
          <rect className="nav-tile" x="2.25" y="9.15" width="4.6" height="4.6" rx="1.3" />
          <rect className="nav-tile" x="9.15" y="9.15" width="4.6" height="4.6" rx="1.3" />
        </svg>
      );
    case "chat":
      return (
        <svg {...common} data-alert={alert || undefined}>
          <path d="M3.5 2.75h9A1.75 1.75 0 0 1 14.25 4.5v4a1.75 1.75 0 0 1-1.75 1.75H7.5L4 13v-2.75h-.5A1.75 1.75 0 0 1 1.75 8.5v-4A1.75 1.75 0 0 1 3.5 2.75z" />
          <circle className="nav-dot" cx="5.6" cy="6.5" r=".55" />
          <circle className="nav-dot" cx="8" cy="6.5" r=".55" />
          <circle className="nav-dot" cx="10.4" cy="6.5" r=".55" />
          {alert && <circle className="nav-alert" cx="12.6" cy="3.4" r="1.5" />}
        </svg>
      );
    case "memory":
      return (
        <svg {...common} data-active={active || undefined}>
          <path d="M3 3.4a1.6 1.6 0 0 1 1.6-1.6H13v11.4H4.6A1.6 1.6 0 0 0 3 14.8z" />
          <path d="M3 12.4a1.6 1.6 0 0 1 1.6-1.6H13" />
          <path className="nav-ribbon" d="M9.2 1.8v4l1.4-1 1.4 1v-4" />
        </svg>
      );
    case "terminal":
      return (
        <svg {...common}>
          <path d="m2.6 4 3.6 3.5-3.6 3.5" />
          <path className="nav-cursor" d="M8.6 11h4.4" />
        </svg>
      );
    case "git":
      return (
        <svg {...common}>
          <path d="M4.5 2.5v8" />
          <circle cx="4.5" cy="12.25" r="1.75" />
          <circle cx="11.5" cy="4.25" r="1.75" />
          <path d="M11.5 6v1A3.5 3.5 0 0 1 8 10.5H6.25" />
        </svg>
      );
    case "settings":
      return (
        <svg {...common}>
          <circle cx="8" cy="8" r="2" />
          <path d="M8 1.9v1.6M8 12.5v1.6M1.9 8h1.6M12.5 8h1.6M3.7 3.7l1.1 1.1M11.2 11.2l1.1 1.1M12.3 3.7l-1.1 1.1M4.8 11.2l-1.1 1.1" />
        </svg>
      );
  }
}
