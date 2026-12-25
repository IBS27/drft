import { useSyncExternalStore } from "react";
import { localDate, refreshFormatters } from "./format";

// Every row age ("9:41 am", "Tue", "8 Jul"), group heading ("Today", "This
// week", "Earlier"), held age ("3 days"), and daily return date changes ONLY
// at local midnight (or on a timezone shift). One shared midnight store
// replaces four independent 30s/60s setInterval timers across the app.

export type Today = {
  /** Local YYYY-MM-DD (selects the day's returned thought in api.thoughts.collection). */
  date: string;
  /** Epoch ms of local midnight (stable primitive for format.ts; also where the collection is cut into head and tail, see collectionParts.ts). */
  dayStart: number;
};

function computeToday(): Today {
  const now = new Date();
  const dayStart = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime();
  return { date: localDate(dayStart), dayStart };
}

let current: Today = computeToday();
const listeners = new Set<() => void>();
let timer: number | undefined;
let listeningVisibility = false;

function notify() {
  refreshFormatters();
  const next = computeToday();
  if (next.date !== current.date || next.dayStart !== current.dayStart) {
    current = next;
    for (const listener of listeners) listener();
  }
  scheduleNext();
}

function scheduleNext() {
  if (timer !== undefined) {
    window.clearTimeout(timer);
    timer = undefined;
  }
  if (listeners.size === 0) return;
  const now = new Date();
  const nextMidnight = new Date(
    now.getFullYear(),
    now.getMonth(),
    now.getDate() + 1,
    0,
    0,
    1,
  ).getTime();
  // Cap delay to 1 hour so sleep/wake or DST transitions never miss a rollover.
  const delay = Math.max(1_000, Math.min(3_600_000, nextMidnight - now.getTime()));
  timer = window.setTimeout(notify, delay);
}

function onVisibilityChange() {
  if (document.visibilityState === "visible") notify();
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  if (listeners.size === 1) {
    scheduleNext();
    if (!listeningVisibility) {
      document.addEventListener("visibilitychange", onVisibilityChange);
      listeningVisibility = true;
    }
  }
  return () => {
    listeners.delete(listener);
    if (listeners.size === 0) {
      if (timer !== undefined) {
        window.clearTimeout(timer);
        timer = undefined;
      }
      if (listeningVisibility) {
        document.removeEventListener("visibilitychange", onVisibilityChange);
        listeningVisibility = false;
      }
    }
  };
}

function getSnapshot(): Today {
  return current;
}

// The day every subscriber is on right now, for code that runs outside
// render (an optimistic update must name the same queries the hooks hold).
export function currentToday(): Today {
  return current;
}

export function useToday(): Today {
  return useSyncExternalStore(subscribe, getSnapshot, getSnapshot);
}
