import { useEffect, useRef, useState } from "react";
import { tokenMs } from "./format";

/**
 * Keeps a value on screen for the exit transition after it goes away.
 * Returns the value to render and whether it is on its way out.
 */
export function usePresence<T>(value: T | undefined): [T | undefined, boolean] {
  const [kept, setKept] = useState(value);
  if (value !== undefined && value !== kept) setKept(value);

  useEffect(() => {
    if (value !== undefined) return;
    // Every exit takes --dur-2 (UI-DESIGN §4.2 rule 4).
    const timer = setTimeout(() => setKept(undefined), tokenMs("--dur-2"));
    return () => clearTimeout(timer);
  }, [value]);

  return value !== undefined ? [value, false] : [kept, kept !== undefined];
}

/** Calls `onDismiss` on a press outside the element or on Escape, while `active`. */
export function useDismiss<T extends HTMLElement>(active: boolean, onDismiss: () => void) {
  const element = useRef<T>(null);
  const dismiss = useRef(onDismiss);
  dismiss.current = onDismiss;

  useEffect(() => {
    if (!active) return;
    const onPointerDown = (e: PointerEvent) => {
      if (!element.current?.contains(e.target as Node)) dismiss.current();
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") dismiss.current();
    };
    document.addEventListener("pointerdown", onPointerDown);
    document.addEventListener("keydown", onKeyDown);
    return () => {
      document.removeEventListener("pointerdown", onPointerDown);
      document.removeEventListener("keydown", onKeyDown);
    };
  }, [active]);

  return element;
}

/** The current time, refreshed every `intervalMs` while `active`. */
export function useNow(active: boolean, intervalMs = 1000): number {
  const [now, setNow] = useState(Date.now);
  useEffect(() => {
    if (!active) return;
    setNow(Date.now());
    const timer = setInterval(() => setNow(Date.now()), intervalMs);
    return () => clearInterval(timer);
  }, [active, intervalMs]);
  return now;
}
