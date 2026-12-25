import { api } from "@drft/backend/convex/_generated/api";
import type { Id } from "@drft/backend/convex/_generated/dataModel";
import type { OptimisticLocalStore } from "convex/browser";
import type { RequestForQueries } from "convex/react";
import type { FunctionArgs, FunctionReturnType } from "convex/server";
import { previewOf } from "./format";
import type { Today } from "./useToday";

export type Collection = FunctionReturnType<typeof api.thoughts.collection>;
type CollectionArgs = FunctionArgs<typeof api.thoughts.collection>;

// Convex re-runs a changed query and sends its whole value again, so one
// query for the collection means every capture brings all of it back down.
// The collection is watched as two instead, cut at local midnight: the
// head (today's captures, a handful) and the tail (everything older, and
// the thought that is back today). A capture made now changes only the
// head. The server cuts by `createdAt`, so the two never share a row and
// never miss one, whatever this device's clock says (convex/thoughts.ts).
//
// Everything that reads or writes either half builds its arguments here:
// Convex shares a subscription between callers only when the arguments
// match exactly.
export function collectionArgs({ date, dayStart }: Today): {
  head: CollectionArgs;
  tail: CollectionArgs;
  whole: CollectionArgs;
} {
  return {
    head: { date, since: dayStart },
    tail: { date, before: dayStart },
    whole: { date },
  };
}

// The web is deployed on its own, so it can meet a backend from before the
// cut existed, which refuses `since` and `before` outright. Then the
// collection is watched whole, as it always was, for as long as this page
// lives: the answer is the same list, only dearer. A reload asks for the
// halves again, so the saving starts once the backend has caught up.
let watchingWhole = false;
const modeListeners = new Set<() => void>();

export function watchesWhole(): boolean {
  return watchingWhole;
}

export function watchWholeFromNowOn(): void {
  if (watchingWhole) return;
  watchingWhole = true;
  for (const listener of modeListeners) listener();
}

export function subscribeToMode(listener: () => void): () => void {
  modeListeners.add(listener);
  return () => {
    modeListeners.delete(listener);
  };
}

// What to subscribe to: the two halves, or the one whole query.
export function collectionQueries(today: Today, whole: boolean): RequestForQueries {
  const args = collectionArgs(today);
  const query = api.thoughts.collection;
  return whole
    ? { whole: { query, args: args.whole } }
    : { head: { query, args: args.head }, tail: { query, args: args.tail } };
}

type Answer = Collection | Error | undefined;

// The live collection from what the subscriptions hold (useQueries hands
// back an Error where useQuery would throw). A half that failed means the
// halves can't be used: nothing live, and `refused` says to watch the
// whole instead. The whole query failing is thrown, as it always was.
export function resolveCollection(
  answers: { head?: Answer; tail?: Answer; whole?: Answer },
  whole: boolean,
): { live: Collection | undefined; refused: boolean } {
  if (whole) {
    if (answers.whole instanceof Error) throw answers.whole;
    return { live: answers.whole, refused: false };
  }
  const { head, tail } = answers;
  if (head instanceof Error || tail instanceof Error)
    return { live: undefined, refused: true };
  return { live: mergeCollection(head, tail), refused: false };
}

let mergedHead: Collection | undefined;
let mergedTail: Collection | undefined;
let merged: Collection | undefined;

// The two halves as the one collection the screens know: head rows, then
// tail rows, newest first. Nothing until both have answered: half a list
// is never shown. The same two answers give the same object back (to every
// caller: Convex hands each subscriber of a query the same value), and the
// tail's rows are passed through untouched, so a capture re-renders the
// rows of today and no others.
export function mergeCollection(
  head: Collection | undefined,
  tail: Collection | undefined,
): Collection | undefined {
  if (head === undefined || tail === undefined) return undefined;
  if (head.thoughts.length === 0) return tail;
  if (head !== mergedHead || tail !== mergedTail) {
    mergedHead = head;
    mergedTail = tail;
    merged = {
      thoughts: [...head.thoughts, ...tail.thoughts],
      resurfacedId: tail.resurfacedId,
    };
  }
  return merged;
}

// The kept thought appears in the collection the instant the dot does, not
// a round-trip later; Convex swaps in the real row. It goes to the head:
// the server stamps a capture with its own "now", which is after the cut.
// When the head isn't there to take it (the collection is being watched
// whole, see above), it goes to the whole query instead: whichever is
// subscribed and has answered.
// `today` must be the day the collection is subscribed under (useToday's),
// not one worked out from the clock here: a second past midnight the two
// can differ, and the row would be written to a query nobody watches.
export function insertCaptured(
  store: Pick<OptimisticLocalStore, "getQuery" | "setQuery">,
  today: Today,
  text: string,
  now: number,
): void {
  const { head, whole } = collectionArgs(today);
  for (const args of [head, whole]) {
    const current = store.getQuery(api.thoughts.collection, args);
    if (!current) continue;
    store.setQuery(api.thoughts.collection, args, {
      ...current,
      thoughts: [
        {
          _id: crypto.randomUUID() as Id<"thoughts">,
          preview: previewOf(text),
          createdAt: now,
          heldAt: undefined,
        },
        ...current.thoughts,
      ],
    });
    return;
  }
}
