import { useConvexAuth, useQueries } from "convex/react";
import { useEffect, useMemo, useSyncExternalStore } from "react";
import {
  collectionQueries,
  resolveCollection,
  subscribeToMode,
  watchWholeFromNowOn,
  watchesWhole,
} from "./collectionParts";
import type { Collection } from "./collectionParts";
import { readCached, useCacheOwner, writeCached } from "./useCachedQuery";
import type { Today } from "./useToday";

export type { Collection } from "./collectionParts";

// The collection is asked for by day (the day decides which thought is back
// today), but it is remembered under one name: the rows are the same rows
// tomorrow, and the first visit of a day — the one the morning email
// brings — should open on them rather than on placeholders.
const NAME = "collection";
type Kept = { date: string; answer: Collection };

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

const NOTHING = {};

// The collection as the server has it now, or undefined while it is on its
// way. Watched as two queries cut at local midnight so that a capture
// brings back today's few rows instead of all of them, and handed on as
// the one list it has always been; against a backend that doesn't know the
// cut yet, watched whole instead (collectionParts.ts). Every reader goes
// through here, so they all hold the same subscriptions.
export function useLiveCollection(
  today: Today,
  enabled: boolean,
): Collection | undefined {
  const whole = useSyncExternalStore(subscribeToMode, watchesWhole, watchesWhole);
  const queries = useMemo(
    () => (enabled ? collectionQueries(today, whole) : NOTHING),
    [enabled, today, whole],
  );
  const answers: Record<string, Collection | Error | undefined> =
    useQueries(queries);
  const { live, refused } = resolveCollection(answers, whole);
  useEffect(() => {
    if (refused) watchWholeFromNowOn();
  }, [refused]);
  return live;
}

// The collection for the screens. Until the live one has answered in full
// — first load, a reconnect, the re-keying at midnight — it is the
// remembered copy, exactly as when it was one query.
export function useCollection(today: Today): Collection | undefined {
  const { date } = today;
  const { isAuthenticated } = useConvexAuth();
  const { readAs, writeAs } = useCacheOwner();
  const live = useLiveCollection(today, isAuthenticated);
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
