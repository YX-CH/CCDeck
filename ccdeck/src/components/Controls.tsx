import { useId, useLayoutEffect, useRef, useState } from "react";
import { useEffect } from "react";
import { createPortal } from "react-dom";
import type { CSSProperties, ReactNode } from "react";
import { useDismiss, usePresence } from "../lib/hooks";
import { Icon } from "./Icon";

export interface MenuOption {
  value: string;
  label: string;
  detail?: string;
}

/** A drop-down choice drawn by the app (UI-DESIGN §6.2, §6.7), not the system select. */
export function Menu({
  label,
  value,
  options,
  onChange,
  disabled,
  title,
  icon,
  align = "end",
}: {
  /** What is being chosen; names the control for assistive technology. */
  label: string;
  value: string;
  options: MenuOption[];
  onChange: (value: string) => void;
  disabled?: boolean;
  title?: string;
  /** A small icon before the value, reflecting the current choice. */
  icon?: ReactNode;
  align?: "start" | "end";
}) {
  const [open, setOpen] = useState(false);
  const [cursor, setCursor] = useState(0);
  const [shown, closing] = usePresence(open ? true : undefined);
  const root = useDismiss<HTMLDivElement>(open, () => setOpen(false));
  const list = useRef<HTMLUListElement>(null);
  // The list is laid out at the trigger and then moved into the window: a
  // narrow window would otherwise cut off its end (UI-DESIGN §6.12).
  const [fit, setFit] = useState({ x: 0, y: 0, side: "bottom" as "top" | "bottom" });
  const listId = useId();
  const current = options.find((o) => o.value === value);

  useLayoutEffect(() => {
    if (!shown) return;
    const element = list.current;
    if (!element) return;
    element.style.translate = "0 0";
    element.style.maxHeight = "";
    const margin = 8;
    const view = {
      w: document.documentElement.clientWidth,
      h: document.documentElement.clientHeight,
    };
    // A list taller than the window scrolls inside it rather than off its edge.
    element.style.maxHeight = `${view.h - margin * 2}px`;
    const rect = element.getBoundingClientRect();
    // The smallest move that brings the whole list into the window: usually
    // none, and a list at the foot of a phone screen rides up over its trigger.
    const clamp = (low: number, high: number) =>
      low > high ? low : Math.min(Math.max(0, low), high);
    const x = clamp(margin - rect.left, view.w - margin - rect.right);
    const y = clamp(margin - rect.top, view.h - margin - rect.bottom);
    setFit({ x, y, side: y < 0 ? "top" : "bottom" });
    element.style.translate = `${x}px ${y}px`;
  }, [shown, options.length]);

  const toggle = () => {
    setCursor(Math.max(0, options.findIndex((o) => o.value === value)));
    setOpen(!open);
  };

  const pick = (option: MenuOption) => {
    setOpen(false);
    if (option.value !== value) onChange(option.value);
  };

  const onKeyDown = (e: React.KeyboardEvent) => {
    if (!open) {
      if (e.key === "ArrowDown" || e.key === "ArrowUp") {
        e.preventDefault();
        toggle();
      }
      return;
    }
    if (e.key === "ArrowDown" || e.key === "ArrowUp") {
      e.preventDefault();
      const step = e.key === "ArrowDown" ? 1 : -1;
      setCursor((cursor + step + options.length) % options.length);
    } else if (e.key === "Enter" || e.key === " ") {
      e.preventDefault();
      pick(options[cursor]);
    } else if (e.key === "Tab") {
      setOpen(false);
    }
  };

  return (
    <div className="menu" ref={root}>
      <button
        className="btn ghost menu-trigger"
        disabled={disabled || options.length === 0}
        onClick={toggle}
        onKeyDown={onKeyDown}
        title={title ?? label}
        aria-label={label}
        aria-haspopup="listbox"
        aria-expanded={open}
        aria-controls={listId}
        aria-activedescendant={open ? `${listId}-${cursor}` : undefined}
      >
        {icon && (
          <span className="menu-icon" aria-hidden="true">
            {icon}
          </span>
        )}
        <span className="menu-value">{current?.label ?? label}</span>
        <span className="menu-caret" data-open={open || undefined}>
          <Icon name="chevron" />
        </span>
      </button>
      {shown && (
        <ul
          className="popover menu-list"
          id={listId}
          role="listbox"
          aria-label={label}
          data-align={align}
          data-side={fit.side}
          data-closing={closing || undefined}
          ref={list}
        >
          {options.map((option, i) => (
            <li
              key={option.value}
              id={`${listId}-${i}`}
              role="option"
              aria-selected={option.value === value}
              className="menu-item"
              data-cursor={i === cursor || undefined}
              title={option.detail}
              onPointerMove={() => setCursor(i)}
              onClick={() => pick(option)}
            >
              <span className="menu-check">{option.value === value && <Icon name="check" />}</span>
              {option.label}
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}

export interface Segment<T extends string> {
  value: T;
  label: string;
  title?: string;
  disabled?: boolean;
  /** Marks that the segment's view has something waiting for the user. */
  flagged?: boolean;
  /** A state icon after the label: what is happening in the segment's view. */
  status?: ReactNode;
}

/** A segmented control whose selection slides between segments (UI-DESIGN §6.2). */
export function Segmented<T extends string>({
  label,
  value,
  segments,
  onChange,
}: {
  label: string;
  value: T;
  segments: Segment<T>[];
  onChange: (value: T) => void;
}) {
  const index = segments.findIndex((s) => s.value === value);
  const style = { "--count": segments.length, "--index": Math.max(index, 0) } as CSSProperties;
  return (
    <div className="segmented" role="tablist" aria-label={label} style={style}>
      <span className="segmented-thumb" />
      {segments.map((segment) => (
        <button
          key={segment.value}
          role="tab"
          aria-selected={segment.value === value}
          className="segment"
          disabled={segment.disabled}
          title={segment.title}
          onClick={() => onChange(segment.value)}
        >
          {segment.label}
          {segment.status}
          {segment.flagged && <span className="segment-flag" />}
        </button>
      ))}
    </div>
  );
}

export interface ContextItem {
  label: string;
  icon?: React.ComponentProps<typeof Icon>["name"];
  danger?: boolean;
  onSelect: () => void;
}

/**
 * A menu at the pointer (UI-DESIGN §6.7), kept inside the window however close
 * to its edge it was opened. Held by the document, so a scrolling list or a
 * transformed page cannot clip it.
 */
export function ContextMenu({
  x,
  y,
  items,
  onClose,
}: {
  x: number;
  y: number;
  items: ContextItem[];
  onClose: () => void;
}) {
  const root = useRef<HTMLDivElement>(null);
  const [shift, setShift] = useState({ x: 0, y: 0 });

  useLayoutEffect(() => {
    const element = root.current;
    if (!element) return;
    const margin = 8;
    const rect = element.getBoundingClientRect();
    const view = {
      w: document.documentElement.clientWidth,
      h: document.documentElement.clientHeight,
    };
    setShift({
      x: Math.min(0, view.w - margin - rect.right),
      y: Math.min(0, view.h - margin - rect.bottom),
    });
  }, [x, y, items.length]);

  useEffect(() => {
    const onDown = (e: PointerEvent) => {
      if (!root.current?.contains(e.target as Node)) onClose();
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") onClose();
    };
    document.addEventListener("pointerdown", onDown, true);
    document.addEventListener("keydown", onKey);
    window.addEventListener("blur", onClose);
    return () => {
      document.removeEventListener("pointerdown", onDown, true);
      document.removeEventListener("keydown", onKey);
      window.removeEventListener("blur", onClose);
    };
  }, [onClose]);

  return createPortal(
    <div
      ref={root}
      className="context-menu"
      role="menu"
      style={{ left: x + shift.x, top: y + shift.y }}
      onContextMenu={(e) => e.preventDefault()}
    >
      {items.map((item) => (
        <button
          key={item.label}
          className="menu-item context-item"
          role="menuitem"
          data-danger={item.danger || undefined}
          onClick={() => {
            onClose();
            item.onSelect();
          }}
        >
          {item.icon && <Icon name={item.icon} />}
          <span>{item.label}</span>
        </button>
      ))}
    </div>,
    document.body,
  );
}

/** A panel that opens and closes by height without being unmounted mid-transition. */
export function Collapse({ open, children }: { open: boolean; children: ReactNode }) {
  // The content is not rendered until first opened: most cards never are.
  const [rendered, setRendered] = useState(open);
  if (open && !rendered) setRendered(true);
  return (
    <div className="collapse" data-open={open || undefined} inert={!open}>
      <div className="collapse-inner">{rendered && children}</div>
    </div>
  );
}

/** One icon and one line (UI-DESIGN §6.10). */
export function EmptyState({
  icon,
  title,
  children,
}: {
  icon: React.ComponentProps<typeof Icon>["name"];
  title: string;
  children?: ReactNode;
}) {
  return (
    <div className="empty">
      <Icon name={icon} large />
      <div className="empty-title">{title}</div>
      {children}
    </div>
  );
}
