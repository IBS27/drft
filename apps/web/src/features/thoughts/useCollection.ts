import { api } from "@drft/backend/convex/_generated/api";
import { useConvexAuth, useQuery } from "convex/react";
import type { FunctionReturnType } from "convex/server";
import { useEffect, useMemo } from "react";
import { readCached, useCacheOwner, writeCached } from "./useCachedQuery";

export type Collection = FunctionReturnType<typeof api.thoughts.collection>;

// The collection is asked for by day (the day decides which thought is back
// today), but it is remembered under one name: the rows are the same rows
// tomorrow, and the first visit of a day — the one the morning email
// brings — should open on them rather than on placeholders.
export const NAME = "collection";
export type Kept = { date: string; answer: Collection };

// Defer reclaiming legacy per-day cache keys until the browser is idle so
// module evaluation never synchronously scans localStorage on cold boot.
let cleanedLegacy = false;
function scheduleLegacyCleanup() {
  if (cleanedLegacy) return;
  cleanedLegacy = true;
  const run = () => {
    try {
      const stale: string[] = [];
      for (let i = 0; i < window.localStorage.length; i++) {
        const key = window.localStorage.key(i);
        if (key && /^drft:query:v1:.*:collection:\d{4}-\d{2}-\d{2}$/.test(key))
          stale.push(key);
      }
      for (const key of stale) window.localStorage.removeItem(key);
    } catch {
      // Nothing stored, nothing to reclaim.
    }
  };
  if (typeof window.requestIdleCallback === "function") {
    window.requestIdleCallback(run, { timeout: 5_000 });
  } else {
    window.setTimeout(run, 2_000);
  }
}

// Keep last written tuple so multiple mounted callers (Rail + Collection)
// don't allocate and schedule duplicate writes for the exact same live push.
let lastKeptKey = "";
let lastKeptAnswer: Collection | undefined;

export function useCollection(date: string): Collection | undefined {
  const { isAuthenticated } = useConvexAuth();
  const { readAs, writeAs } = useCacheOwner();
  const live = useQuery(
    api.thoughts.collection,
    isAuthenticated ? { date } : "skip",
  );
  // Skip reading/parsing localStorage when live data is already available.
  const cached = useMemo(() => {
    if (live !== undefined || !readAs) return undefined;
    const kept = readCached<Kept>(readAs, NAME);
    if (!kept) return undefined;
    return kept.date === date
      ? kept.answer
      : { ...kept.answer, resurfacedId: null };
  }, [live, readAs, date]);
  useEffect(() => {
    scheduleLegacyCleanup();
    if (live === undefined || !writeAs) return;
    const key = `${writeAs}:${date}`;
    if (key === lastKeptKey && live === lastKeptAnswer) return;
    lastKeptKey = key;
    lastKeptAnswer = live;
    writeCached(writeAs, NAME, { date, answer: live } satisfies Kept);
  }, [live, date, writeAs]);
  return live !== undefined ? live : cached;
}
