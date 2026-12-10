import { useAuth } from "@clerk/clerk-react";
import { useQuery, type OptionalRestArgsOrSkip } from "convex/react";
import type {
  FunctionArgs,
  FunctionReference,
  FunctionReturnType,
} from "convex/server";
import { useEffect, useMemo, useState } from "react";
import { readSeenUser } from "../auth/seenUser";

// The collection, remembered: the same trust that opens the shell for a
// returning visitor (features/auth/seenUser) paints their rows. Each
// query's last answer is kept per user in memory (instant, zero JSON.parse)
// and persisted to localStorage on idle (zero main-thread jank on live updates,
// flushed synchronously on pagehide).
const PREFIX = "drft:query:v1:";

const memoryCache = new Map<string, unknown>();
const pendingWrites = new Map<string, unknown>();
const lastWrittenRef = new Map<string, unknown>();
let flushHandle: number | undefined;
let flushUsesIdle = false;
let pagehideWired = false;

function storageKey(userId: string, name: string): string {
  return `${PREFIX}${userId}:${name}`;
}

function flushPendingWrites(): void {
  if (flushHandle !== undefined) {
    if (flushUsesIdle && typeof window.cancelIdleCallback === "function") {
      window.cancelIdleCallback(flushHandle);
    } else {
      window.clearTimeout(flushHandle);
    }
    flushHandle = undefined;
  }
  if (pendingWrites.size === 0) return;
  for (const [key, value] of pendingWrites) {
    try {
      window.localStorage.setItem(key, JSON.stringify(value));
    } catch {
      // Storage can be denied (private mode); it only costs the fast paint.
    }
  }
  pendingWrites.clear();
}

function scheduleFlush(): void {
  if (!pagehideWired) {
    window.addEventListener("pagehide", flushPendingWrites);
    pagehideWired = true;
  }
  if (flushHandle !== undefined) return;
  if (typeof window.requestIdleCallback === "function") {
    flushUsesIdle = true;
    flushHandle = window.requestIdleCallback(flushPendingWrites, { timeout: 2_000 });
  } else {
    flushUsesIdle = false;
    flushHandle = window.setTimeout(flushPendingWrites, 150);
  }
}

export function readCached<T>(userId: string, name: string): T | undefined {
  const key = storageKey(userId, name);
  if (memoryCache.has(key)) return memoryCache.get(key) as T;
  try {
    const raw = window.localStorage.getItem(key);
    if (raw === null) return undefined;
    const parsed = JSON.parse(raw) as T;
    memoryCache.set(key, parsed);
    return parsed;
  } catch {
    return undefined;
  }
}

export function readMemoryCached<T>(userId: string, name: string): T | undefined {
  const key = storageKey(userId, name);
  return memoryCache.has(key) ? (memoryCache.get(key) as T) : undefined;
}

export function writeCached(userId: string, name: string, value: unknown): void {
  const key = storageKey(userId, name);
  memoryCache.set(key, value);
  if (lastWrittenRef.get(key) === value) return;
  lastWrittenRef.set(key, value);
  pendingWrites.set(key, value);
  scheduleFlush();
}

export function clearCachedQueries(): void {
  memoryCache.clear();
  pendingWrites.clear();
  lastWrittenRef.clear();
  if (flushHandle !== undefined) {
    if (flushUsesIdle && typeof window.cancelIdleCallback === "function") {
      window.cancelIdleCallback(flushHandle);
    } else {
      window.clearTimeout(flushHandle);
    }
    flushHandle = undefined;
  }
  try {
    const mine: string[] = [];
    for (let i = 0; i < window.localStorage.length; i++) {
      const key = window.localStorage.key(i);
      if (key?.startsWith(PREFIX)) mine.push(key);
    }
    for (const key of mine) window.localStorage.removeItem(key);
  } catch {
    // Nothing stored, nothing to clear.
  }
}

// Whose stored answers may paint, and who new ones are stored for.
export function useCacheOwner(): {
  readAs: string | null | undefined;
  writeAs: string | null | undefined;
} {
  const { isLoaded, userId } = useAuth();
  const [rememberedUserId] = useState(() => readSeenUser());
  return { readAs: isLoaded ? userId : rememberedUserId, writeAs: userId };
}

// useQuery, with its last answer while the live one is on its way. `name`
// keys the stored copy and must uniquely identify the query arguments.
export function useCachedQuery<Query extends FunctionReference<"query">>(
  query: Query,
  args: FunctionArgs<Query> | "skip",
  name: string,
): FunctionReturnType<Query> | undefined {
  const { readAs, writeAs } = useCacheOwner();
  const live = useQuery(query, ...([args] as OptionalRestArgsOrSkip<Query>));
  // Skip reading/parsing localStorage completely when live data is already in hand.
  const cached = useMemo(
    () =>
      live === undefined && readAs
        ? readCached<FunctionReturnType<Query>>(readAs, name)
        : undefined,
    [live, readAs, name],
  );
  useEffect(() => {
    if (live !== undefined && writeAs) writeCached(writeAs, name, live);
  }, [live, name, writeAs]);
  return live !== undefined ? live : cached;
}
