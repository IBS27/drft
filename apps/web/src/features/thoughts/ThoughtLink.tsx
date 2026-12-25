import { useRouter } from "@tanstack/react-router";
import type { Id } from "@drft/backend/convex/_generated/dataModel";
import { useMemo, type ComponentProps } from "react";
import {
  openThought,
  thoughtHref,
  thoughtLocation,
  type ThoughtSearch,
} from "./openThought";

// Only one row is entered at a time, so the rows share one timer.
let pendingPreload: ReturnType<typeof setTimeout> | undefined;
const cancelPreload = () => clearTimeout(pendingPreload);

// <Link> for long lists of thoughts. Every <Link> subscribes to the router's
// location and rebuilds its own on each navigation, which adds up over 500
// rows. This one takes the same params and search but builds its href once and
// subscribes to nothing, so the caller says which row is current (aria-current).
export function ThoughtLink({
  params: { thoughtId },
  search,
  onFocus,
  ...props
}: Omit<
  ComponentProps<"a">,
  "href" | "onClick" | "onBlur" | "onMouseEnter" | "onMouseLeave" | "onTouchStart"
> & {
  params: { thoughtId: Id<"thoughts"> };
  search?: ThoughtSearch;
}) {
  const router = useRouter();
  const href = useMemo(
    () => thoughtHref(router, thoughtId, search),
    [router, thoughtId, search],
  );
  // The router's `defaultPreload: "intent"`: load the page's code on the
  // same signs of intent, after the same short rest, as a <Link> does.
  const preload = () => {
    if (router.options.defaultPreload !== "intent") return;
    router.preloadRoute(thoughtLocation(thoughtId, search)).catch(() => {});
  };
  const preloadSoon = () => {
    cancelPreload();
    pendingPreload = setTimeout(preload, router.options.defaultPreloadDelay);
  };
  return (
    <a
      {...props}
      href={href}
      onClick={(e) => openThought(e, router, thoughtId, search)}
      onFocus={(e) => {
        onFocus?.(e);
        preloadSoon();
      }}
      onBlur={cancelPreload}
      onMouseEnter={preloadSoon}
      onMouseLeave={cancelPreload}
      onTouchStart={preload}
    />
  );
}
