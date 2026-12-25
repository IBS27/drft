import type { useRouter } from "@tanstack/react-router";
import type { Id } from "@drft/backend/convex/_generated/dataModel";
import type { MouseEvent } from "react";

export type ThoughtSearch = { from?: "held" };

type Router = Pick<
  ReturnType<typeof useRouter>,
  "buildLocation" | "history" | "navigate"
>;

export function thoughtLocation(thoughtId: Id<"thoughts">, search?: ThoughtSearch) {
  return { to: "/thought/$thoughtId", params: { thoughtId }, search } as const;
}

// The router builds it, so encoding and search params match a <Link>'s.
export function thoughtHref(
  router: Router,
  thoughtId: Id<"thoughts">,
  search?: ThoughtSearch,
): string {
  return router.history.createHref(
    router.buildLocation(thoughtLocation(thoughtId, search)).publicHref,
  );
}

// A plain click (or Enter, which arrives as one) opens in place. Anything
// else, a new tab or window or a download, is left to the browser.
export function openThought(
  event: MouseEvent<HTMLAnchorElement>,
  router: Router,
  thoughtId: Id<"thoughts">,
  search?: ThoughtSearch,
): void {
  const target = event.currentTarget.getAttribute("target");
  if (
    event.defaultPrevented ||
    event.button !== 0 ||
    event.metaKey ||
    event.ctrlKey ||
    event.shiftKey ||
    event.altKey ||
    (target && target !== "_self")
  )
    return;
  event.preventDefault();
  void router.navigate(thoughtLocation(thoughtId, search));
}
