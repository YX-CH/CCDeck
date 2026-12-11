import { useLayoutEffect, useRef, type RefObject } from "react";

/**
 * Marks the rows a list can reorder with `data-flip="<key>"` and calls this
 * hook with the list's container: rows that moved since the last render slide
 * from where they were to where they are, instead of jumping.
 *
 * The movement follows the app's Q弹 language (UI-DESIGN §4): it starts from
 * the old position and settles with the spring used for everyday motion.
 */
export function useFlip(
  container: RefObject<HTMLElement | null>,
  deps: unknown[],
  durationMs = 420,
) {
  const previous = useRef(new Map<string, number>());

  useLayoutEffect(() => {
    const root = container.current;
    if (!root) return;
    const reduce = window.matchMedia("(prefers-reduced-motion: reduce)").matches;
    const spring =
      getComputedStyle(document.documentElement).getPropertyValue("--spring-soft").trim() ||
      "cubic-bezier(0.22, 1, 0.36, 1)";
    const next = new Map<string, number>();
    const moved: [HTMLElement, number][] = [];
    for (const node of root.querySelectorAll<HTMLElement>("[data-flip]")) {
      const key = node.dataset.flip;
      if (!key) continue;
      const top = node.getBoundingClientRect().top;
      next.set(key, top);
      const before = previous.current.get(key);
      if (before === undefined || reduce) continue;
      const dy = before - top;
      if (Math.abs(dy) < 1) continue;
      moved.push([node, dy]);
    }
    previous.current = next;
    if (moved.length === 0) return;
    // Starting from the old place, with no transition of its own, then moving:
    // the two are one frame apart, so the browser can interpolate.
    for (const [node, dy] of moved) {
      node.style.translate = `0 ${dy}px`;
      node.style.transition = "none";
    }
    requestAnimationFrame(() => {
      for (const [node] of moved) {
        node.style.transition = `translate ${durationMs}ms ${spring}`;
        node.style.translate = "0 0";
      }
    });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, deps);
}
