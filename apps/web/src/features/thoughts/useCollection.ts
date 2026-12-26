import { useConvex, useConvexAuth, type ConvexReactClient } from "convex/react";
import { useEffect, useSyncExternalStore } from "react";
import { parseKept, type Collection, type Kept } from "./collectionFeed";
import { CollectionStore } from "./collectionStore";
import { readCached, useCacheOwner, writeCached } from "./useCachedQuery";

export type { Collection, Kept };

// The collection is asked for by day (the day decides which thought is back
// today), but it is remembered under one name: the rows are the same rows
// tomorrow, and the first visit of a day — the one the morning email
// brings — should open on them rather than on placeholders.
export const NAME = "collection";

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

// The one collection on screen, shared by everything that shows it.
let current: { key: string; client: ConvexReactClient; store: CollectionStore } | undefined;

function storeFor(client: ConvexReactClient, owner: string, date: string): CollectionStore {
  const key = `${owner}:${date}`;
  if (current?.key !== key || current.client !== client) {
    const kept = parseKept(readCached<unknown>(owner, NAME));
    current = {
      key,
      client,
      store: new CollectionStore(client, owner, date, kept, (next) =>
        writeCached(owner, NAME, next),
      ),
    };
  }
  return current.store;
}

/** On sign-out: the rows in memory go with the ones in storage. */
export function forgetCollection(): void {
  current = undefined;
}

const idle = () => () => {};
const nothing = () => undefined;

function useCollectionStore(date: string, wanted: boolean) {
  const client = useConvex();
  const { isAuthenticated } = useConvexAuth();
  const { readAs, writeAs } = useCacheOwner();
  const store = wanted && readAs ? storeFor(client, readAs, date) : undefined;
  // Remembered rows may paint before Clerk has loaded; only the user it
  // names is followed.
  return { store, live: isAuthenticated && writeAs === readAs };
}

export function useCollection(date: string): Collection | undefined {
  const { store, live } = useCollectionStore(date, true);
  useEffect(scheduleLegacyCleanup, []);
  return useSyncExternalStore(
    store && live ? store.subscribe : idle,
    store ? store.getView : nothing,
  );
}

// Which thought is back today, for whoever can't use a remembered answer:
// undefined until the server has said.
export function useReturnedId(date: string, wanted: boolean) {
  const { store, live } = useCollectionStore(date, wanted);
  return useSyncExternalStore(
    store && live ? store.subscribe : idle,
    store && live ? store.getReturnedId : nothing,
  );
}
