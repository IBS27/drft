import { api } from "@drft/backend/convex/_generated/api";
import type { Id } from "@drft/backend/convex/_generated/dataModel";
import type { OptimisticLocalStore } from "convex/browser";
import { getFunctionName } from "convex/server";
import type {
  FunctionArgs,
  FunctionReference,
  FunctionReturnType,
} from "convex/server";
import { convexToJson } from "convex/values";
import type { Value } from "convex/values";
import { describe, expect, it } from "vitest";
import { applyHold } from "../held/useHold";
import {
  collectionArgs,
  collectionQueries,
  insertCaptured,
  mergeCollection,
  resolveCollection,
  subscribeToMode,
  watchWholeFromNowOn,
  watchesWhole,
} from "./collectionParts";
import type { Collection } from "./collectionParts";
import { orderRows } from "./format";
import type { Today } from "./useToday";

const DAY = 86_400_000;
const today: Today = { date: "2026-11-02", dayStart: new Date(2026, 10, 2).getTime() };
const tomorrow: Today = { date: "2026-11-03", dayStart: today.dayStart + DAY };

const row = (id: string, createdAt: number) => ({
  _id: id as Id<"thoughts">,
  preview: id,
  createdAt,
  heldAt: undefined,
});
const part = (
  rows: ReturnType<typeof row>[],
  resurfacedId: string | null = null,
): Collection => ({
  thoughts: rows,
  resurfacedId: resurfacedId as Id<"thoughts"> | null,
});

const headRows = () => [row("h2", today.dayStart + 9 * 3_600_000), row("h1", today.dayStart)];
const tailRows = () => [row("t3", today.dayStart - 1), row("t2", today.dayStart - DAY), row("t1", today.dayStart - 9 * DAY)];

// The client's query store, as far as an optimistic update sees it: values
// by query and arguments, keyed the way the Convex client keys them
// (function name plus the arguments' canonical JSON, keys sorted).
class Store implements Pick<OptimisticLocalStore, "getQuery" | "setQuery" | "getAllQueries"> {
  private values = new Map<string, { args: Record<string, Value>; value: unknown }>();
  private key(query: FunctionReference<"query">, args: Record<string, Value>): string {
    return JSON.stringify({ udfPath: getFunctionName(query), args: convexToJson(args) });
  }
  getQuery<Query extends FunctionReference<"query">>(
    query: Query,
    ...[args]: [FunctionArgs<Query>?]
  ): FunctionReturnType<Query> | undefined {
    return this.values.get(this.key(query, args ?? {}))?.value as
      | FunctionReturnType<Query>
      | undefined;
  }
  setQuery<Query extends FunctionReference<"query">>(
    query: Query,
    args: FunctionArgs<Query>,
    value: FunctionReturnType<Query> | undefined,
  ): void {
    this.values.set(this.key(query, args), { args, value });
  }
  getAllQueries<Query extends FunctionReference<"query">>(query: Query): {
    args: FunctionArgs<Query>;
    value: FunctionReturnType<Query> | undefined;
  }[] {
    const path = getFunctionName(query);
    return [...this.values.entries()]
      .filter(([key]) => (JSON.parse(key) as { udfPath: string }).udfPath === path)
      .map(([, kept]) => kept) as {
      args: FunctionArgs<Query>;
      value: FunctionReturnType<Query> | undefined;
    }[];
  }
}

describe("collectionArgs", () => {
  it("cuts both halves at the same instant, under the same day", () => {
    expect(collectionArgs(today)).toEqual({
      head: { date: "2026-11-02", since: today.dayStart },
      tail: { date: "2026-11-02", before: today.dayStart },
      whole: { date: "2026-11-02" },
    });
  });

  it("gives every caller the same subscription key for a half", () => {
    // What routes/connections and useCollection each build, independently.
    const store = new Store();
    store.setQuery(api.thoughts.collection, collectionArgs(today).tail, part(tailRows(), "t1"));
    const again = collectionArgs({ ...today }).tail;
    expect(store.getQuery(api.thoughts.collection, again)?.resurfacedId).toBe("t1");
    expect(store.getQuery(api.thoughts.collection, collectionArgs(today).head)).toBeUndefined();
  });
});

describe("mergeCollection", () => {
  it("shows nothing live until both halves have answered", () => {
    const head = part(headRows());
    const tail = part(tailRows(), "t1");
    // First load, or both dropped on a reconnect.
    expect(mergeCollection(undefined, undefined)).toBeUndefined();
    // One answered, in either order: never half a list.
    expect(mergeCollection(head, undefined)).toBeUndefined();
    expect(mergeCollection(undefined, tail)).toBeUndefined();
    expect(mergeCollection(head, tail)).toEqual({
      thoughts: [...head.thoughts, ...tail.thoughts],
      resurfacedId: "t1",
    });
  });

  it("is head rows then tail rows, newest first, with the tail's returned thought", () => {
    const merged = mergeCollection(part(headRows()), part(tailRows(), "t1"))!;
    expect(merged.thoughts.map((t) => t._id)).toEqual(["h2", "h1", "t3", "t2", "t1"]);
    const times = merged.thoughts.map((t) => t.createdAt);
    expect(times).toEqual([...times].sort((a, b) => b - a));
    const ordered = orderRows(merged.thoughts, merged.resurfacedId, today.dayStart);
    expect(ordered.pinned?._id).toBe("t1");
    expect(ordered.groups[0]).toMatchObject({ group: "today" });
    expect(ordered.groups[0].rows.map((t) => t._id)).toEqual(["h2", "h1"]);
  });

  it("returns the same object while neither half has changed", () => {
    const head = part(headRows());
    const tail = part(tailRows());
    const first = mergeCollection(head, tail);
    expect(mergeCollection(head, tail)).toBe(first);
    // A reconnect: both gone, then the same answers back.
    expect(mergeCollection(undefined, undefined)).toBeUndefined();
    expect(mergeCollection(head, tail)).toBe(first);
  });

  it("keeps every tail row's identity when only the head changes", () => {
    const tail = part(tailRows(), "t1");
    const before = mergeCollection(part(headRows()), tail)!;
    // A capture: Convex sends a new head; the tail is the object it was.
    const after = mergeCollection(part([row("h3", today.dayStart + 10 * 3_600_000), ...headRows()]), tail)!;
    expect(after).not.toBe(before);
    expect(after.thoughts).toHaveLength(6);
    for (let i = 0; i < tail.thoughts.length; i++) {
      expect(after.thoughts[3 + i]).toBe(tail.thoughts[i]);
      expect(after.thoughts[3 + i]).toBe(before.thoughts[2 + i]);
    }
  });

  it("is the tail itself on a day with no captures yet", () => {
    const tail = part(tailRows(), "t2");
    expect(mergeCollection(part([]), tail)).toBe(tail);
  });

  it("goes back to nothing live when midnight re-keys both halves", () => {
    const store = new Store();
    const yesterday = collectionArgs(today);
    store.setQuery(api.thoughts.collection, yesterday.head, part(headRows()));
    store.setQuery(api.thoughts.collection, yesterday.tail, part(tailRows()));
    const read = (day: Today) => {
      const { head, tail } = collectionArgs(day);
      return mergeCollection(
        store.getQuery(api.thoughts.collection, head),
        store.getQuery(api.thoughts.collection, tail),
      );
    };
    expect(read(today)?.thoughts).toHaveLength(5);
    // New arguments, no answers yet: undefined, so useCollection shows the
    // remembered list rather than an empty one. Then the new cut answers,
    // yesterday's captures now in the tail, and no row is lost or doubled.
    expect(read(tomorrow)).toBeUndefined();
    const next = collectionArgs(tomorrow);
    store.setQuery(api.thoughts.collection, next.head, part([]));
    expect(read(tomorrow)).toBeUndefined();
    store.setQuery(api.thoughts.collection, next.tail, part([...headRows(), ...tailRows()]));
    expect(read(tomorrow)?.thoughts.map((t) => t._id)).toEqual(["h2", "h1", "t3", "t2", "t1"]);
  });
});

describe("insertCaptured", () => {
  it("puts the kept thought at the top of the head and leaves the tail alone", () => {
    const store = new Store();
    const { head, tail } = collectionArgs(today);
    const tailValue = part(tailRows(), "t1");
    store.setQuery(api.thoughts.collection, head, part(headRows()));
    store.setQuery(api.thoughts.collection, tail, tailValue);
    const now = today.dayStart + 11 * 3_600_000;

    insertCaptured(store, today, "\n  a new one\nsecond line", now);

    const headValue = store.getQuery(api.thoughts.collection, head)!;
    expect(headValue.thoughts).toHaveLength(3);
    expect(headValue.thoughts[0]).toMatchObject({ preview: "a new one", createdAt: now });
    expect(store.getQuery(api.thoughts.collection, tail)).toBe(tailValue);
    const merged = mergeCollection(headValue, tailValue)!;
    expect(merged.thoughts.map((t) => t.preview)).toEqual(["a new one", "h2", "h1", "t3", "t2", "t1"]);
    expect(merged.thoughts[3]).toBe(tailValue.thoughts[0]);
  });

  it("lands on a day that had no captures yet", () => {
    const store = new Store();
    const { head, tail } = collectionArgs(today);
    const tailValue = part(tailRows());
    store.setQuery(api.thoughts.collection, head, part([]));
    store.setQuery(api.thoughts.collection, tail, tailValue);
    insertCaptured(store, today, "first of the day", today.dayStart + 1);
    const merged = mergeCollection(store.getQuery(api.thoughts.collection, head), tailValue)!;
    expect(merged.thoughts.map((t) => t.preview)).toEqual(["first of the day", "t3", "t2", "t1"]);
  });

  it("writes nothing when the head hasn't answered, or is another day's", () => {
    const store = new Store();
    insertCaptured(store, today, "too early", today.dayStart + 1);
    expect(store.getAllQueries(api.thoughts.collection)).toHaveLength(0);
    // The tab still on yesterday's subscription a moment past midnight:
    // the row goes to the head it actually holds, not to tomorrow's.
    store.setQuery(api.thoughts.collection, collectionArgs(today).head, part(headRows()));
    insertCaptured(store, today, "just past midnight", tomorrow.dayStart + 500);
    expect(store.getQuery(api.thoughts.collection, collectionArgs(today).head)?.thoughts).toHaveLength(3);
    expect(store.getQuery(api.thoughts.collection, collectionArgs(tomorrow).head)).toBeUndefined();
  });

});

describe("a backend from before the cut", () => {
  const refusal = new Error(
    "ArgumentValidationError: Object contains extra field `since` that is not in the validator.",
  );

  it("subscribes to the halves, or to the whole query, never both", () => {
    const { head, tail, whole } = collectionArgs(today);
    expect(collectionQueries(today, false)).toEqual({
      head: { query: api.thoughts.collection, args: head },
      tail: { query: api.thoughts.collection, args: tail },
    });
    expect(collectionQueries(today, true)).toEqual({
      whole: { query: api.thoughts.collection, args: whole },
    });
  });

  it("joins the halves while both answer", () => {
    const head = part(headRows());
    const tail = part(tailRows(), "t1");
    expect(resolveCollection({}, false)).toEqual({ live: undefined, refused: false });
    expect(resolveCollection({ head }, false)).toEqual({ live: undefined, refused: false });
    const both = resolveCollection({ head, tail }, false);
    expect(both.refused).toBe(false);
    expect(both.live).toBe(mergeCollection(head, tail));
  });

  it("asks for the whole query when either half is refused, and shows nothing live meanwhile", () => {
    const head = part(headRows());
    const tail = part(tailRows(), "t1");
    const refused = { live: undefined, refused: true };
    // Refused before anything arrived, in either order.
    expect(resolveCollection({ head: refusal }, false)).toEqual(refused);
    expect(resolveCollection({ tail: refusal }, false)).toEqual(refused);
    expect(resolveCollection({ head: refusal, tail: refusal }, false)).toEqual(refused);
    // One half answered, the other refused: still never half a list.
    expect(resolveCollection({ head, tail: refusal }, false)).toEqual(refused);
    expect(resolveCollection({ head: refusal, tail }, false)).toEqual(refused);
  });

  it("falls back when a half fails after both had answered", () => {
    const head = part(headRows());
    const tail = part(tailRows(), "t1");
    expect(resolveCollection({ head, tail }, false).live?.thoughts).toHaveLength(5);
    expect(resolveCollection({ head: refusal, tail }, false)).toEqual({
      live: undefined,
      refused: true,
    });
  });

  it("uses the whole query's answer unchanged once watching whole", () => {
    const whole = part([...headRows(), ...tailRows()], "t1");
    expect(resolveCollection({}, true)).toEqual({ live: undefined, refused: false });
    expect(resolveCollection({ whole }, true).live).toBe(whole);
    // Leftover answers from the halves are not looked at.
    expect(resolveCollection({ whole, head: refusal, tail: refusal }, true)).toEqual({
      live: whole,
      refused: false,
    });
  });

  it("throws when the whole query itself fails, as useQuery always did", () => {
    const broken = new Error("Server Error");
    expect(() => resolveCollection({ whole: broken }, true)).toThrow(broken);
  });

  it("puts the kept thought in the whole query when that is what is subscribed", () => {
    const store = new Store();
    const { head, tail, whole } = collectionArgs(today);
    const before = part([...headRows(), ...tailRows()], "t1");
    store.setQuery(api.thoughts.collection, whole, before);
    insertCaptured(store, today, "kept against an old backend", today.dayStart + 11 * 3_600_000);
    const after = store.getQuery(api.thoughts.collection, whole)!;
    expect(after.thoughts.map((t) => t.preview)).toEqual([
      "kept against an old backend",
      "h2",
      "h1",
      "t3",
      "t2",
      "t1",
    ]);
    expect(after.resurfacedId).toBe("t1");
    expect(store.getQuery(api.thoughts.collection, head)).toBeUndefined();
    expect(store.getQuery(api.thoughts.collection, tail)).toBeUndefined();
    // And a hold reaches the row there too.
    applyHold(store, "t2" as Id<"thoughts">, 333);
    expect(
      store.getQuery(api.thoughts.collection, whole)?.thoughts.find((t) => t._id === "t2")?.heldAt,
    ).toBe(333);
  });

  it("writes one row, to the head, when both happen to be in the store", () => {
    const store = new Store();
    const { head, whole } = collectionArgs(today);
    const wholeValue = part([...headRows(), ...tailRows()]);
    store.setQuery(api.thoughts.collection, head, part(headRows()));
    store.setQuery(api.thoughts.collection, whole, wholeValue);
    insertCaptured(store, today, "once", today.dayStart + 1);
    expect(store.getQuery(api.thoughts.collection, head)?.thoughts).toHaveLength(3);
    expect(store.getQuery(api.thoughts.collection, whole)).toBe(wholeValue);
  });

  // Last: the switch is for the life of the page, so nothing turns it back.
  it("remembers the fallback for the session and tells every reader once", () => {
    let told = 0;
    const stop = subscribeToMode(() => {
      told += 1;
    });
    expect(watchesWhole()).toBe(false);
    watchWholeFromNowOn();
    expect(watchesWhole()).toBe(true);
    expect(told).toBe(1);
    // A second refusal (the other reader's, the other half's) changes nothing.
    watchWholeFromNowOn();
    expect(watchesWhole()).toBe(true);
    expect(told).toBe(1);
    stop();
  });
});

describe("applyHold", () => {
  it("marks the thought held in whichever half carries it", () => {
    const store = new Store();
    const { head, tail } = collectionArgs(today);
    store.setQuery(api.thoughts.collection, head, part(headRows()));
    store.setQuery(api.thoughts.collection, tail, part(tailRows()));
    const heldOf = (args: typeof head, id: string) =>
      store.getQuery(api.thoughts.collection, args)?.thoughts.find((t) => t._id === id)?.heldAt;

    applyHold(store, "t2" as Id<"thoughts">, 111);
    applyHold(store, "h1" as Id<"thoughts">, 222);
    expect(heldOf(tail, "t2")).toBe(111);
    expect(heldOf(head, "h1")).toBe(222);
    expect(heldOf(tail, "t3")).toBeUndefined();

    applyHold(store, "t2" as Id<"thoughts">, undefined);
    expect(heldOf(tail, "t2")).toBeUndefined();
    expect(heldOf(head, "h1")).toBe(222);
  });
});
