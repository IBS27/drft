// @vitest-environment edge-runtime
import { convexTest } from "convex-test";
import type { OptimisticLocalStore } from "convex/browser";
import type { ConvexReactClient } from "convex/react";
import { getFunctionName, type FunctionReference } from "convex/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { parseKept, type Collection, type LocalChanges } from "../../../apps/web/src/features/thoughts/collectionFeed";
import { CollectionStore } from "../../../apps/web/src/features/thoughts/collectionStore";
import { showCaptured, showHeld } from "../../../apps/web/src/features/thoughts/localChanges";
import { api, internal } from "../convex/_generated/api";
import type { Id } from "../convex/_generated/dataModel";
import schema from "../convex/schema";
import { DAY, HOUR, MINUTE, modules, type Setup } from "./helpers";

// The web's half of the feed (apps/web) against the real handlers: whatever
// happens, a tab following `changes` must show what `collection` answers.

const A = "user_a";
const NOW = Date.UTC(2026, 10, 2, 9, 0);
const TODAY = "2026-11-02";

const as = (t: Setup, userId = A) => t.withIdentity({ subject: userId });

type Watch = {
  query: FunctionReference<"query">;
  args: Record<string, unknown>;
  value: unknown;
  error?: Error;
  callbacks: Set<() => void>;
};

// Convex's client as far as a store can tell: every open query is answered
// as of one moment, and only then is anyone told.
class Tab {
  readonly open = new Map<string, Watch>();
  readonly asked: string[] = [];
  kept: string | undefined;
  user = A;
  without: string[] = [];
  store!: CollectionStore;
  /** What was on screen, change by change, since the page was opened. */
  seen: (Collection | undefined)[] = [];
  private close: () => void = () => {};

  constructor(private readonly t: Setup) {
    this.load(TODAY);
  }

  readonly client = {
    watchQuery: (query: FunctionReference<"query">, args: Record<string, unknown>) => {
      const key = `${getFunctionName(query)}${JSON.stringify(args)}`;
      return {
        onUpdate: (callback: () => void) => {
          let watch = this.open.get(key);
          if (!watch) {
            this.asked.push(getFunctionName(query));
            watch = { query, args, value: undefined, callbacks: new Set() };
            this.open.set(key, watch);
          }
          watch.callbacks.add(callback);
          return () => {
            watch.callbacks.delete(callback);
            if (watch.callbacks.size === 0) this.open.delete(key);
          };
        },
        localQueryResult: () => {
          const watch = this.open.get(key);
          if (watch?.error) throw watch.error;
          return watch?.value;
        },
      };
    },
  } as unknown as ConvexReactClient;

  // Opens the page: nothing survives but what the browser stored.
  load(date: string) {
    this.close();
    const kept = this.kept === undefined ? undefined : parseKept(JSON.parse(this.kept));
    this.store = new CollectionStore(this.client, A, date, kept, (next) => {
      this.kept = JSON.stringify(next);
    });
    this.seen = [];
    this.close = this.store.subscribe(() => this.seen.push(this.store.getView()));
  }

  async round(alter: (value: unknown) => unknown = (value) => value) {
    const watches = [...this.open.values()];
    for (const watch of watches) {
      if (this.without.includes(getFunctionName(watch.query)))
        watch.error = new Error("Could not find public function");
      else watch.value = alter(await as(this.t, this.user).query(watch.query, watch.args));
    }
    for (const watch of watches) for (const callback of [...watch.callbacks]) callback();
  }

  async settle() {
    let before: string;
    do {
      before = [...this.open.keys()].join();
      await this.round();
    } while ([...this.open.keys()].join() !== before);
  }
}

const whole = (t: Setup, date = TODAY) => as(t).query(api.thoughts.collection, { date });

// Kept a day ago, the newest of them changed since: a tab follows from there,
// not from when they were all new.
async function plant(t: Setup, count: number) {
  vi.setSystemTime(NOW - DAY);
  const ids = await t.run(async (ctx) => {
    const ids: Id<"thoughts">[] = [];
    for (let i = 0; i < count; i++)
      ids.push(
        await ctx.db.insert("thoughts", {
          userId: A,
          text: `thought ${i}`,
          createdAt: NOW - 40 * DAY + i * HOUR,
          status: "open",
          ...(i === count - 1 ? { changedAt: NOW - HOUR } : {}),
        }),
      );
    return ids;
  });
  vi.setSystemTime(NOW);
  return ids;
}

describe("following the collection", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(NOW);
  });
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
  });

  it.each([
    { planted: 0, steps: 150, seed: 1 },
    { planted: 30, steps: 250, seed: 2 },
    { planted: 30, steps: 250, seed: 3 },
    // Around the edge of the newest 500, where rows slide in and out.
    { planted: 503, steps: 60, seed: 4 },
  ])("shows what the whole answer shows ($planted thoughts, seed $seed)", async ({ planted, steps, seed }) => {
    vi.stubEnv("SEED_ALLOWED", "1");
    let state = seed;
    const random = () => (state = (state * 48271) % 2147483647) / 2147483647;
    const pick = <T>(of: T[]) => of[Math.floor(random() * of.length)];

    const t = convexTest(schema, modules);
    const ids = await plant(t, planted);
    ids.push(await as(t).mutation(api.thoughts.capture, { text: "first" }));
    const tabs = [new Tab(t), new Tab(t)];
    let day = 0;
    let clock = NOW;
    const date = () => new Date(NOW + day * DAY).toISOString().slice(0, 10);

    const capture = async (createdAt?: number) =>
      ids.push(await as(t).mutation(api.thoughts.capture, { text: `c${ids.length}`, createdAt }));
    const statusOf = async (id: Id<"thoughts">) =>
      (await t.run((ctx) => ctx.db.get(id)))?.status;
    const step: (() => Promise<unknown>)[] = [
      () => capture(),
      // Offline for a while; sometimes the very millisecond of another.
      () => capture(NOW - Math.floor(random() * 45) * DAY),
      () => capture(NOW - 40 * DAY + Math.floor(random() * 520) * HOUR),
      async () => {
        const id = pick(ids);
        if ((await statusOf(id)) === "open") await as(t).mutation(api.thoughts.hold, { thoughtId: id });
      },
      async () => {
        const id = pick(ids);
        if (await statusOf(id)) await as(t).mutation(api.thoughts.letGo, { thoughtId: id });
      },
      async () => {
        const id = pick(ids);
        if (await statusOf(id)) await as(t).mutation(api.thoughts.rest, { thoughtId: id });
      },
      async () => {
        const id = pick(ids);
        if (await statusOf(id)) await as(t).mutation(api.thoughts.wake, { thoughtId: id });
      },
      async () => {
        const resting = random() < 0.5 ? pick(ids) : ids[0];
        if (!(await statusOf(resting))) return;
        await t.run(async (ctx) => {
          const day = await ctx.db.query("resurfacings").withIndex("by_user_date", (q) => q.eq("userId", A).eq("date", date())).first();
          if (!day) await ctx.db.insert("resurfacings", { userId: A, date: date(), thoughtId: resting });
        });
      },
      async () => random() < 0.5 && (await t.mutation(internal.seed.run, { date: date() })),
      async () => random() < 0.5 && (await t.mutation(internal.seed.clear, {})),
      async () => {
        if (random() < 0.7) return;
        day += 1;
        for (const tab of tabs) tab.load(date());
      },
      // A reload, and another tab's copy left in storage.
      async () => tabs[0].load(date()),
      async () => {
        tabs[0].kept = tabs[1].kept;
        tabs[0].load(date());
      },
      async () => tabs[0].round(),
    ];
    for (let i = 0; i < steps; i++) {
      // The second tab is away for long stretches.
      for (let j = Math.floor(random() * 4); j >= 0; j--) {
        // A transaction commits after others that read a later clock.
        clock += Math.floor(random() * 90_000);
        vi.setSystemTime(clock - Math.floor(random() * 5 * MINUTE));
        await pick(step)();
      }
      const follow = random() < 0.1 ? tabs : [tabs[0]];
      const answer = await whole(t, date());
      for (const tab of follow) {
        await tab.settle();
        expect(tab.store.getView()).toEqual(answer);
        expect(tab.store.getReturnedId()).toBe(answer.resurfacedId);
      }
    }
    for (const tab of tabs) expect(tab.asked).not.toContain("thoughts:collection");
  });

  it("sends an open tab the change, not the collection", async () => {
    const t = convexTest(schema, modules);
    const ids = await plant(t, 40);
    const tab = new Tab(t);
    await tab.settle();
    for (let i = 0; i < 35; i++) {
      vi.advanceTimersByTime(3 * MINUTE);
      await as(t).mutation(api.thoughts.hold, { thoughtId: ids[i] });
      await tab.settle();
      for (const { value } of tab.open.values())
        expect((value as LocalChanges).rows.length).toBeLessThan(8);
    }
    // The first snapshot was the only one, reload and all.
    tab.load(TODAY);
    await tab.settle();
    expect(tab.asked.filter((name) => name === "thoughts:snapshot")).toHaveLength(1);
    expect(tab.store.getView()).toEqual(await whole(t));
  });

  it("hears of a thought however it was added", async () => {
    const t = convexTest(schema, modules);
    await plant(t, 3);
    const tab = new Tab(t);
    await tab.settle();
    vi.advanceTimersByTime(HOUR);
    // As a writer would that knows nothing of the feed.
    await t.run((ctx) =>
      ctx.db.insert("thoughts", { userId: A, text: "new", createdAt: Date.now(), status: "open" }),
    );
    await tab.settle();
    expect(tab.store.getView()?.thoughts[0].preview).toBe("new");
    expect(tab.store.getView()).toEqual(await whole(t));
  });

  it("follows the snapshot itself while more changes than it can be told", async () => {
    const t = convexTest(schema, modules);
    const ids = await plant(t, 5);
    const tab = new Tab(t);
    await tab.settle();
    // One of these is this tab's own: pending until the round it lands in.
    const pending = {
      captured: [{ _id: "pending" as Id<"thoughts">, preview: "0", createdAt: NOW }],
      held: new Map(),
    };
    await tab.round((value) => ({ ...(value as LocalChanges), local: pending }));
    for (let i = 0; i < 201; i++) await as(t).mutation(api.thoughts.capture, { text: `${i}` });
    await tab.settle();
    expect(tab.store.getView()).toEqual(await whole(t));
    // It never left the screen, nor did the rows.
    for (const view of tab.seen.slice(tab.seen.findIndex((v) => v?.thoughts[0]?.preview === "0")))
      expect(view?.thoughts.filter((row) => row.preview === "0")).toHaveLength(1);

    // All within the last minutes: there is no place to ask from yet.
    await as(t).mutation(api.thoughts.hold, { thoughtId: ids[0] });
    await tab.settle();
    expect(tab.store.getView()).toEqual(await whole(t));
    expect([...tab.open.values()].map((w) => getFunctionName(w.query)).sort()).toEqual([
      "thoughts:changes",
      "thoughts:snapshot",
    ]);
    // Then there is.
    vi.advanceTimersByTime(HOUR);
    await as(t).mutation(api.thoughts.letGo, { thoughtId: ids[0] });
    await tab.settle();
    expect([...tab.open.values()].map((w) => getFunctionName(w.query))).toEqual(["thoughts:changes"]);
    expect(tab.store.getView()).toEqual(await whole(t));
    expect(tab.asked).not.toContain("thoughts:collection");
  });

  it("checks its rows against a new snapshot on a new day", async () => {
    const t = convexTest(schema, modules);
    await plant(t, 5);
    const tab = new Tab(t);
    await tab.settle();
    tab.load("2026-11-03");
    expect(tab.store.getView()?.thoughts).toHaveLength(5);
    await tab.settle();
    expect(tab.asked.filter((name) => name === "thoughts:snapshot")).toHaveLength(2);
    expect(tab.store.getView()).toEqual(await whole(t, "2026-11-03"));
  });

  it("doesn't take a row from past its last one for the next in line", async () => {
    const t = convexTest(schema, modules);
    const ids = await plant(t, 502);
    const tab = new Tab(t);
    await tab.settle();
    await as(t).mutation(api.thoughts.capture, { text: "older than all", createdAt: NOW - 50 * DAY });
    await as(t).mutation(api.thoughts.rest, { thoughtId: ids[400] });
    await tab.settle();
    expect(tab.store.getView()?.thoughts.at(-1)?._id).toBe(ids[1]);
    expect(tab.store.getView()).toEqual(await whole(t));
  });

  it("keeps the server's last row when one past it shares its millisecond", async () => {
    const t = convexTest(schema, modules);
    const ids = await plant(t, 503);
    await t.run(async (ctx) => {
      const last = await ctx.db.get(ids[3]);
      await ctx.db.patch(ids[2], { createdAt: last!.createdAt });
    });
    const tab = new Tab(t);
    await tab.settle();
    for (const change of [api.thoughts.hold, api.thoughts.letGo]) {
      await as(t).mutation(change, { thoughtId: ids[2] });
      await tab.settle();
      expect(tab.store.getView()?.thoughts.at(-1)?._id).toBe(ids[3]);
      expect(tab.store.getView()).toEqual(await whole(t));
    }
  });

  it("empties an open tab as its account is purged, batch by batch", async () => {
    const t = convexTest(schema, modules);
    const ids = await plant(t, 5);
    // Two of these are a batch.
    const text = "x".repeat(600_000);
    await t.run(async (ctx) => {
      for (const id of ids.slice(0, 2)) await ctx.db.patch(id, { text });
    });
    await as(t).mutation(api.thoughts.hold, { thoughtId: ids[4] });
    const tab = new Tab(t);
    await tab.settle();
    await t.mutation(internal.account.purge, { userId: A });
    await tab.settle();
    expect(tab.store.getView()?.thoughts).toHaveLength(3);
    await t.mutation(internal.account.purge, { userId: A });
    await tab.settle();
    expect(tab.store.getView()).toEqual({ thoughts: [], resurfacedId: null });
    expect(await t.run((ctx) => ctx.db.query("collectionFeeds").collect())).toEqual([]);
  });

  it("never files another account's rows under this one", async () => {
    const t = convexTest(schema, modules);
    await plant(t, 3);
    await as(t, "user_b").mutation(api.thoughts.capture, { text: "theirs" });
    const tab = new Tab(t);
    await tab.settle();
    const mine = await whole(t);
    tab.user = "user_b";
    await tab.settle();
    expect(tab.store.getView()).toEqual(mine);
    tab.kept = undefined;
    tab.load(TODAY);
    await tab.settle();
    expect(tab.store.getView()).toBeUndefined();
    expect(tab.kept).toBeUndefined();
  });

  // A deployment without them, one that throws to turn the feed off, a fault.
  it.each([
    ["both", ["thoughts:snapshot", "thoughts:changes"]],
    ["the snapshot", ["thoughts:snapshot"]],
    ["the changes", ["thoughts:changes"]],
  ])("falls back to the whole answer when the server refuses %s", async (_, refused) => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const t = convexTest(schema, modules);
    await plant(t, 3);

    // From the start, with nothing stored.
    const cold = new Tab(t);
    cold.without = refused;
    await cold.settle();
    expect(cold.store.getView()).toEqual(await whole(t));

    // While followed, and at the next load, and on a day that needs a snapshot.
    const tab = new Tab(t);
    await tab.settle();
    tab.without = refused;
    for (const reload of [undefined, TODAY, "2026-11-03"]) {
      if (reload) tab.load(reload);
      const date = reload ?? TODAY;
      const rows = tab.store.getView()!.thoughts.length;
      await as(t).mutation(api.thoughts.capture, { text: "new" });
      await tab.settle();
      expect(tab.store.getView()).toEqual(await whole(t, date));
      for (const view of tab.seen) expect(view?.thoughts.length).toBeGreaterThanOrEqual(rows);
    }
  });

  it("shows what this tab has pending without storing it", async () => {
    const t = convexTest(schema, modules);
    const [held] = await plant(t, 3);
    const tab = new Tab(t);
    await tab.settle();
    const kept = tab.kept;
    const captured = { _id: "pending" as Id<"thoughts">, preview: "mine", createdAt: 1 };
    await tab.round((value) => ({
      ...(value as LocalChanges),
      local: { captured: [captured], held: new Map([[held, NOW]]) },
    }));
    // First whatever its clock says.
    expect(tab.store.getView()?.thoughts[0]).toEqual(captured);
    expect(tab.store.getView()?.thoughts.at(-1)).toMatchObject({ _id: held, heldAt: NOW });
    expect(tab.kept).toBe(kept);
    await tab.round();
    expect(tab.store.getView()).toEqual(await whole(t));
  });

  it("shows what this tab does before `changes` has first answered", async () => {
    const t = convexTest(schema, modules);
    const [held] = await plant(t, 3);
    const tab = new Tab(t);
    await tab.round();
    // The rows are up and `changes` is still on its way.
    const row = { _id: "pending" as Id<"thoughts">, preview: "mine", createdAt: 1 };
    const store = {
      getAllQueries: (query: FunctionReference<"query">) =>
        [...tab.open.values()].filter((w) => getFunctionName(w.query) === getFunctionName(query)),
      setQuery: (query: FunctionReference<"query">, _: unknown, value: unknown) => {
        for (const w of store.getAllQueries(query)) w.value = value;
        for (const w of store.getAllQueries(query)) for (const callback of w.callbacks) callback();
      },
    } as unknown as OptimisticLocalStore;
    showCaptured(store, row);
    showHeld(store, held, NOW);
    expect(tab.store.getView()?.thoughts[0]).toEqual(row);
    expect(tab.store.getView()?.thoughts.at(-1)).toMatchObject({ _id: held, heldAt: NOW });
    expect(tab.kept).not.toContain("pending");
    await tab.settle();
    expect(tab.store.getView()).toEqual(await whole(t));
    expect([...tab.open.values()].map((w) => getFunctionName(w.query))).toEqual(["thoughts:changes"]);
  });

  it.each([
    ["not an object", 7],
    ["rows that aren't rows", { date: TODAY, answer: { thoughts: [{ _id: 1 }], resurfacedId: null } }],
    ["the shape from before the feed", { date: TODAY, answer: { thoughts: [], resurfacedId: null } }],
    ["a feed that isn't one", { date: TODAY, answer: { thoughts: [], resurfacedId: null }, feed: { at: "9", epoch: 0, more: false } }],
    ["an epoch that is over", { date: TODAY, answer: { thoughts: [], resurfacedId: null }, feed: { at: NOW, epoch: 1, more: false } }],
    ["a place the server never reached", { date: TODAY, answer: { thoughts: [], resurfacedId: null }, feed: { at: 9e15, epoch: 0, more: false } }],
  ])("recovers from storage holding %s", async (_, stored) => {
    const t = convexTest(schema, modules);
    await plant(t, 3);
    const tab = new Tab(t);
    tab.kept = JSON.stringify(stored);
    tab.load(TODAY);
    await tab.settle();
    expect(tab.store.getView()).toEqual(await whole(t));
  });
});
