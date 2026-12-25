import { api } from "@drft/backend/convex/_generated/api";
import type { Id } from "@drft/backend/convex/_generated/dataModel";
import type { OptimisticLocalStore } from "convex/browser";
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
} {
  return {
    head: { date, since: dayStart },
    tail: { date, before: dayStart },
  };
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
// `today` must be the day the collection is subscribed under (useToday's),
// not one worked out from the clock here: a second past midnight the two
// can differ, and the row would be written to a query nobody watches.
export function insertCaptured(
  store: Pick<OptimisticLocalStore, "getQuery" | "setQuery">,
  today: Today,
  text: string,
  now: number,
): void {
  const { head } = collectionArgs(today);
  const current = store.getQuery(api.thoughts.collection, head);
  if (!current) return;
  store.setQuery(api.thoughts.collection, head, {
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
}
