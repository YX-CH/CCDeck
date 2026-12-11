import { useState } from "react";
import type { CSSProperties } from "react";
import { formatTokens } from "../lib/format";
import { useDismiss, usePresence } from "../lib/hooks";
import type { Conv } from "../lib/types";

/** Share of the window above which the meter warns that compaction is near. */
const WARN_RATIO = 0.8;

/** A value that rolls to its new reading instead of being swapped (UI-DESIGN §4.3). */
function Rolling({ children }: { children: string }) {
  return (
    <span className="rolling" key={children}>
      {children}
    </span>
  );
}

export function ContextMeter({ conv }: { conv: Conv }) {
  const [open, setOpen] = useState(false);
  const [shown, closing] = usePresence(open ? true : undefined);
  const root = useDismiss<HTMLDivElement>(open, () => setOpen(false));
  const { contextTokens: used, contextWindow: max, contextCategories: categories } = conv;
  if (used === undefined) return null;

  const ratio = max ? Math.min(used / max, 1) : 0;
  const percent = `${Math.round(ratio * 100)}%`;

  return (
    <div className="context" ref={root}>
      <button
        className="btn ghost context-button"
        onClick={() => setOpen(!open)}
        title={`上下文 ${percent}`}
        aria-label={`上下文 ${percent}`}
        aria-expanded={open}
      >
        <svg
          className="ring"
          data-warn={ratio >= WARN_RATIO || undefined}
          viewBox="0 0 16 16"
          aria-hidden="true"
          style={{ "--ratio": ratio } as CSSProperties}
        >
          <circle className="ring-track" cx="8" cy="8" r="6" />
          <circle className="ring-value" cx="8" cy="8" r="6" pathLength="1" />
        </svg>
        <span className="context-label">
          <Rolling>{formatTokens(used)}</Rolling>
          {max ? ` / ${formatTokens(max)}` : ""}
        </span>
      </button>
      {shown && (
        <div className="popover context-popover" data-align="end" data-closing={closing || undefined}>
          <div className="popover-title">上下文</div>
          {categories?.length ? (
            <table>
              <tbody>
                {categories.map((category) => (
                  <tr key={category.id} data-kind={category.kind}>
                    <td>{category.name}</td>
                    <td className="num">{formatTokens(category.tokens)}</td>
                    <td className="num">
                      {max ? `${((category.tokens / max) * 100).toFixed(1)}%` : ""}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          ) : (
            <div className="popover-empty">无明细</div>
          )}
          {conv.costUsd !== undefined && (
            <div className="context-cost">
              <span>费用</span>
              <span className="num">${conv.costUsd.toFixed(4)}</span>
            </div>
          )}
        </div>
      )}
    </div>
  );
}
