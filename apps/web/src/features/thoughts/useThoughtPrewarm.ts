import { api } from "@drft/backend/convex/_generated/api";
import type { Id } from "@drft/backend/convex/_generated/dataModel";
import { useConvex, useConvexAuth } from "convex/react";
import { useCallback, useLayoutEffect, useRef } from "react";

const PREWARM_FOR_MS = 15_000;
const REPEAT_AFTER_MS = 5_000;
const MAX_ENTRIES = 128;
export const HOVER_REST_MS = 70;

type PrewarmClient = Pick<ReturnType<typeof useConvex>, "prewarmQuery">;
// A pointerenter event: passing it marks the prewarm as a hover.
export type HoverEvent = { pointerType: string };

// One shared bounded map across every surface (Rail, Collection, Held,
// Resting, Connections, FindResults) so hovering the same thought in two
// places never fires duplicate prewarm subscriptions.
const lastPrewarm = new Map<string, number>();

// The one row a mouse is resting on. Rows have no pointerleave, so entering
// another row replaces it: a sweep down a list leaves only its last row.
let pending: { thoughtId: string; timer: ReturnType<typeof setTimeout> } | null = null;

function cancelPending() {
  if (!pending) return;
  clearTimeout(pending.timer);
  pending = null;
}

function fire(convex: PrewarmClient, thoughtId: Id<"thoughts">) {
  const now = Date.now();
  const previous = lastPrewarm.get(thoughtId) ?? 0;
  if (now - previous < REPEAT_AFTER_MS) return;
  if (lastPrewarm.size >= MAX_ENTRIES) lastPrewarm.clear();
  lastPrewarm.set(thoughtId, now);
  convex.prewarmQuery({
    query: api.thoughts.view,
    args: { thoughtId, includeNotes: false },
    extendSubscriptionFor: PREWARM_FOR_MS,
  });
  convex.prewarmQuery({
    query: api.thoughts.notes,
    args: { thoughtId },
    extendSubscriptionFor: PREWARM_FOR_MS,
  });
}

// Press, focus and keyboard are intent and fire at once. A mouse only passing
// over a row is not: it has to rest there first. Touch and pen enter a row by
// pressing it, so their pointerenter fires at once too.
export function prewarmThought(
  convex: PrewarmClient,
  thoughtId: Id<"thoughts">,
  hover?: HoverEvent,
) {
  if (hover?.pointerType !== "mouse") {
    if (pending?.thoughtId === thoughtId) cancelPending();
    fire(convex, thoughtId);
    return;
  }
  if (pending?.thoughtId === thoughtId) return;
  cancelPending();
  const timer = setTimeout(() => {
    pending = null;
    fire(convex, thoughtId);
  }, HOVER_REST_MS);
  pending = { thoughtId, timer };
}

// Hover, focus, and keyboard intent should start the next thought's query
// before navigation. Convex deduplicates the temporary subscription with
// the real one if the user follows through. Pass the pointerenter event as
// the second argument from hover handlers, and nothing from the others.
export function useThoughtPrewarm() {
  const convex = useConvex();
  const { isAuthenticated } = useConvexAuth();
  // Every row takes the returned function, so it stays the same one when the
  // session settles, drops or comes back, and reads the session when called.
  // A layout effect, so it is current before the next event and before Convex
  // clears its token on sign-out (a passive effect).
  const signedIn = useRef(false);
  useLayoutEffect(() => {
    signedIn.current = isAuthenticated;
  }, [isAuthenticated]);

  return useCallback(
    (thoughtId: Id<"thoughts">, hover?: HoverEvent) => {
      if (!signedIn.current) return;
      prewarmThought(convex, thoughtId, hover);
    },
    [convex],
  );
}

export type ThoughtPrewarm = ReturnType<typeof useThoughtPrewarm>;
