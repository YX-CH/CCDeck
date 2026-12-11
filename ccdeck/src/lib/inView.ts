import { useEffect, type RefObject } from "react";

/* Looping icons play whenever they are in view (UI-DESIGN §5.4). One that is
   scrolled away, or sits in a view that is not shown, is paused where it is and
   goes on from there when it comes back. */

let observer: IntersectionObserver | undefined;

function shared(): IntersectionObserver {
  observer ??= new IntersectionObserver((entries) => {
    // Set on the element itself: no render is needed to pause an animation.
    for (const entry of entries) {
      entry.target.toggleAttribute("data-offscreen", !entry.isIntersecting);
    }
  });
  return observer;
}

/** Pauses the element's looping animation while it is out of view. */
export function useLoopInView(ref: RefObject<Element | null>, looping: boolean) {
  useEffect(() => {
    const element = ref.current;
    if (!element || !looping) return;
    const io = shared();
    io.observe(element);
    return () => {
      io.unobserve(element);
      element.removeAttribute("data-offscreen");
    };
  }, [ref, looping]);
}
