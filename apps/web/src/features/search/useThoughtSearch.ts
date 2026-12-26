import { useConvexAuth, useQuery } from "convex/react";
import { api } from "@drft/backend/convex/_generated/api";
import type { Id } from "@drft/backend/convex/_generated/dataModel";
import { useEffect, useMemo, useState, type KeyboardEvent } from "react";
import { readMemoryCached, useCacheOwner } from "../thoughts/useCachedQuery";
import type { Collection } from "../thoughts/useCollection";

export type Hit = {
  _id: Id<"thoughts">;
  text: string;
  status: "open" | "resting";
  createdAt: number;
};

const SEARCH_DEBOUNCE_MS = 80;
const LOCAL_HIT_LIMIT = 12;

export function hitOptionId(listboxId: string, index: number) {
  return `${listboxId}-${index}`;
}

const lowerPreviewCache = new WeakMap<Collection["thoughts"], string[]>();

function getLowerPreviews(rows: Collection["thoughts"]): string[] {
  let cached = lowerPreviewCache.get(rows);
  if (!cached) {
    cached = new Array(rows.length);
    for (let i = 0; i < rows.length; i += 1) {
      cached[i] = rows[i].preview.toLowerCase();
    }
    lowerPreviewCache.set(rows, cached);
  }
  return cached;
}

function parseWords(query: string): string[] {
  return query.toLowerCase().split(/\s+/).filter(Boolean);
}

function lowerMatches(lower: string, words: string[]): boolean {
  for (let i = 0; i < words.length; i += 1) {
    if (!lower.includes(words[i])) return false;
  }
  return true;
}

function localMatch(text: string, words: string[]): boolean {
  return lowerMatches(text.toLowerCase(), words);
}

// Instant local-first search: filters already-loaded in-memory collection
// previews at 0ms on the very first keystroke while debouncing (80ms) the
// authoritative full-text Convex search query (which covers full bodies and
// thoughts beyond the cached window). An empty local match renders as null
// (never "Nothing found" — that verdict belongs to the server).
export function useThoughtSearch(query: string) {
  const trimmed = query.trim();
  const { isAuthenticated } = useConvexAuth();
  const { readAs } = useCacheOwner();
  const [debounced, setDebounced] = useState(trimmed);

  useEffect(() => {
    if (!trimmed) {
      setDebounced("");
      return;
    }
    const id = window.setTimeout(() => setDebounced(trimmed), SEARCH_DEBOUNCE_MS);
    return () => window.clearTimeout(id);
  }, [trimmed]);

  const result = useQuery(
    api.search.thoughts,
    isAuthenticated && debounced ? { query: debounced } : "skip",
  );
  const [held, setHeld] = useState<{ query: string; hits: Hit[] } | null>(null);
  const [active, setActive] = useState(0);

  useEffect(() => {
    setActive(0);
  }, [trimmed]);

  useEffect(() => {
    if (!trimmed) {
      setHeld(null);
    } else if (debounced === trimmed && result !== undefined) {
      setHeld({ query: trimmed, hits: result });
      setActive((i) => Math.max(0, Math.min(i, result.length - 1)));
    }
  }, [trimmed, debounced, result]);

  const hits = useMemo(() => {
    if (!trimmed) return null;
    if (held?.query === trimmed) return held.hits;
    const words = parseWords(trimmed);
    // 1. Narrow previous server hits if available
    if (held) {
      const narrowed = held.hits.filter((h) => localMatch(h.text, words));
      if (narrowed.length > 0) return narrowed;
    }
    // 2. Instant 0ms local matches from already-loaded in-memory collection
    if (readAs) {
      const kept = readMemoryCached<{ answer: Collection }>(readAs, "collection");
      const rows = kept?.answer?.thoughts;
      if (rows) {
        const lowers = getLowerPreviews(rows);
        const local: Hit[] = [];
        for (let i = 0; i < rows.length && local.length < LOCAL_HIT_LIMIT; i += 1) {
          if (lowerMatches(lowers[i], words)) {
            const row = rows[i];
            local.push({
              _id: row._id,
              text: row.preview,
              status: "open",
              createdAt: row.createdAt,
            });
          }
        }
        if (local.length > 0) return local;
      }
    }
    return null;
  }, [held, readAs, trimmed]);

  const onResultsKey = (e: KeyboardEvent, go: (hit: Hit) => void) => {
    if (e.key === "ArrowDown" || e.key === "ArrowUp") {
      e.preventDefault();
      const last = (hits?.length ?? 0) - 1;
      const step = e.key === "ArrowDown" ? 1 : -1;
      setActive((i) => Math.max(0, Math.min(i + step, last)));
    } else if (
      e.key === "Enter" &&
      !e.nativeEvent.isComposing &&
      hits &&
      hits[active]
    ) {
      go(hits[active]);
    }
  };

  return { hits, active, setActive, onResultsKey };
}
