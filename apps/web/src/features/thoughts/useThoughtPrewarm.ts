import { api } from "@drft/backend/convex/_generated/api";
import type { Id } from "@drft/backend/convex/_generated/dataModel";
import { useConvex, useConvexAuth } from "convex/react";
import { useCallback, useLayoutEffect, useRef } from "react";

const PREWARM_FOR_MS = 15_000;
const REPEAT_AFTER_MS = 5_000;
const MAX_ENTRIES = 128;

// One shared bounded map across every surface (Rail, Collection, Held,
// Resting, Connections, FindResults) so hovering the same thought in two
// places never fires duplicate prewarm subscriptions.
const lastPrewarm = new Map<string, number>();

// Hover, focus, and keyboard intent should start the next thought's query
// before navigation. Convex deduplicates the temporary subscription with
// the real one if the user follows through.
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
    (thoughtId: Id<"thoughts">) => {
      if (!signedIn.current) return;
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
    },
    [convex],
  );
}
