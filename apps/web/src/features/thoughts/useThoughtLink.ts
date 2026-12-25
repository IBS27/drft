import { useRouter } from "@tanstack/react-router";
import type { Id } from "@drft/backend/convex/_generated/dataModel";
import {
  useMemo,
  type FocusEvent,
  type MouseEvent,
  type PointerEvent,
  type TouchEvent,
} from "react";

// `from=held` when opened from the Held page (routes/thought.$thoughtId).
export type ThoughtSearch = { from?: "held" };

type Prewarm = (thoughtId: Id<"thoughts">) => void;

// One pending route preload per hovered or focused row, as the router's own
// Link keeps them.
const intents = new WeakMap<EventTarget, ReturnType<typeof setTimeout>>();

// The anchor props for a row that opens a thought, for lists that grow with
// the collection (up to 500 rows).
//
// The router's `<Link>` subscribes every instance to the location and
// rebuilds its destination whenever that changes, so one step from thought to
// thought did 500 rows of work whatever `memo` said. A row built from these
// props subscribes to nothing: the href is built once, the click asks the
// router to navigate, and which row is open is the caller's to pass down.
//
// What Link did for these rows is kept: a plain click navigates in place,
// modified and middle clicks are left to the browser (new tab, new window,
// download), and hover, focus or touch preloads the route the way the
// router's `defaultPreload: "intent"` asks. `prewarm` starts the thought's
// queries on hover, press and focus.
export function useThoughtLink(
  id: Id<"thoughts">,
  prewarm: Prewarm,
  search?: ThoughtSearch,
) {
  const router = useRouter();
  return useMemo(() => {
    const destination = {
      to: "/thought/$thoughtId",
      params: { thoughtId: id },
      search,
    } as const;

    const preload = () => {
      router.preloadRoute(destination).catch(() => {
        // A preload that fails costs nothing; opening the thought still works.
      });
    };
    const intend = (target: EventTarget) => {
      if (router.options.defaultPreload !== "intent") return;
      const delay = router.options.defaultPreloadDelay ?? 0;
      if (!delay) {
        preload();
        return;
      }
      if (intents.has(target)) return;
      intents.set(
        target,
        setTimeout(() => {
          intents.delete(target);
          preload();
        }, delay),
      );
    };
    const relent = (target: EventTarget) => {
      const pending = intents.get(target);
      if (pending === undefined) return;
      clearTimeout(pending);
      intents.delete(target);
    };

    return {
      href: router.history.createHref(router.buildLocation(destination).publicHref) || "/",
      onClick: (e: MouseEvent<HTMLAnchorElement>) => {
        if (e.defaultPrevented || e.button !== 0) return;
        if (e.metaKey || e.altKey || e.ctrlKey || e.shiftKey) return;
        const target = e.currentTarget.getAttribute("target");
        if (target && target !== "_self") return;
        e.preventDefault();
        void router.navigate(destination);
      },
      onPointerEnter: (_: PointerEvent<HTMLAnchorElement>) => prewarm(id),
      onPointerDown: (_: PointerEvent<HTMLAnchorElement>) => prewarm(id),
      onFocus: (e: FocusEvent<HTMLAnchorElement>) => {
        prewarm(id);
        intend(e.currentTarget);
      },
      onBlur: (e: FocusEvent<HTMLAnchorElement>) => relent(e.currentTarget),
      onMouseEnter: (e: MouseEvent<HTMLAnchorElement>) => intend(e.currentTarget),
      onMouseLeave: (e: MouseEvent<HTMLAnchorElement>) => relent(e.currentTarget),
      onTouchStart: (_: TouchEvent<HTMLAnchorElement>) => {
        if (router.options.defaultPreload === "intent") preload();
      },
    };
  }, [router, id, prewarm, search]);
}
