// @vitest-environment edge-runtime
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { api, internal } from "../convex/_generated/api";
import type { Id } from "../convex/_generated/dataModel";
import { markReturned } from "../convex/resurfacing";
import { DAY, HOUR, MINUTE, migratedDeployment } from "./helpers";
import type { Setup } from "./helpers";

const A = "user_a";
const TICK = 15 * MINUTE;
// Monday 2 November 2026, 00:00 UTC.
const START = Date.UTC(2026, 10, 2);
const at = (day: number, hour = 0, minute = 0) =>
  START + day * DAY + hour * HOUR + minute * MINUTE;

const as = (t: Setup, userId: string) =>
  t.withIdentity({ subject: userId, email: `${userId}@example.com` });

async function settle(t: Setup) {
  await t.finishAllScheduledFunctions(vi.runAllTimers);
}

async function tick(t: Setup, time: number) {
  vi.setSystemTime(time);
  await t.mutation(internal.resurfacing.tick, {});
  await settle(t);
}

async function ticks(t: Setup, from: number, to: number) {
  for (let time = from; time <= to; time += TICK) await tick(t, time);
}

async function thought(
  t: Setup,
  userId: string,
  createdAt: number,
  status: "open" | "resting" = "open",
) {
  return await t.run((ctx) =>
    ctx.db.insert("thoughts", {
      userId,
      text: `kept ${new Date(createdAt).toISOString()}`,
      createdAt,
      status,
    }),
  );
}

async function returnedAt(t: Setup, thoughtId: Id<"thoughts">, time: number) {
  vi.setSystemTime(time);
  await t.run(async (ctx) => {
    const row = await ctx.db.get(thoughtId);
    const resurfacingId = await ctx.db.insert("resurfacings", {
      thoughtId,
      userId: row?.userId,
      date: new Date(time).toISOString().slice(0, 10),
      deliveredAt: time,
    });
    await markReturned(ctx, thoughtId, resurfacingId);
  });
}

async function returned(t: Setup, userId: string) {
  const rows = await t.run((ctx) =>
    ctx.db
      .query("resurfacings")
      .withIndex("by_user_date", (q) => q.eq("userId", userId))
      .collect(),
  );
  return rows.map((r) => ({ date: r.date, thoughtId: r.thoughtId }));
}

async function start(sendTime = "08:00") {
  const t = await migratedDeployment();
  await as(t, A).mutation(api.settings.save, { sendTime, timezone: "UTC" });
  return t;
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(START - 400 * DAY);
  vi.spyOn(console, "log").mockImplementation(() => {});
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

describe("the daily return", () => {
  it("waits for send time and rotates never-returned oldest first, then oldest-returned", async () => {
    const t = await start();
    const oldestNever = await thought(t, A, at(-20));
    const newerNever = await thought(t, A, at(-10));
    const olderReturned = await thought(t, A, at(-200));
    const recentReturned = await thought(t, A, at(-150));
    const fresh = await thought(t, A, at(0)); // too fresh until day 3
    await thought(t, A, at(-300), "resting"); // resting
    await returnedAt(t, olderReturned, at(-40));
    await returnedAt(t, recentReturned, at(-5)); // still cooling down

    const initialCount = (await returned(t, A)).length;
    await tick(t, at(0, 7, 45));
    expect(await returned(t, A)).toHaveLength(initialCount);

    const pickOn = async (day: number) => {
      await tick(t, at(day, 8));
      const rows = await returned(t, A);
      const latest = rows[rows.length - 1];
      const doc = await t.run((ctx) =>
        ctx.db
          .query("resurfacings")
          .withIndex("by_user_date", (q) => q.eq("userId", A).eq("date", latest.date))
          .first(),
      );
      if (doc && doc.deliveredAt === undefined) {
        await t.mutation(internal.resurfacing.markDelivered, { resurfacingId: doc._id });
      }
      return latest;
    };

    expect((await pickOn(0)).thoughtId).toBe(oldestNever);
    expect((await pickOn(1)).thoughtId).toBe(newerNever);
    expect((await pickOn(2)).thoughtId).toBe(olderReturned);
    expect((await pickOn(3)).thoughtId).toBe(fresh);

    // Day 4: only resting and cooling-down thoughts remain, so the day is silent.
    const countBeforeDay4 = (await returned(t, A)).length;
    await tick(t, at(4, 8));
    expect(await returned(t, A)).toHaveLength(countBeforeDay4);
  });

  it("decides by the tick's time, however late the user's run starts", async () => {
    const t = await start("23:45");
    const id = await thought(t, A, at(-10));

    vi.setSystemTime(at(0, 23, 45));
    await t.mutation(internal.resurfacing.tick, {});
    vi.setSystemTime(at(1, 0, 1));
    await settle(t);

    expect(await returned(t, A)).toEqual([{ date: "2026-11-02", thoughtId: id }]);
  });

  it("returns a woken thought at the next tick", async () => {
    const t = await start();
    const id = await thought(t, A, at(-10), "resting");

    await tick(t, at(0, 8));
    expect(await returned(t, A)).toEqual([]);

    vi.setSystemTime(at(0, 10, 7));
    await as(t, A).mutation(api.thoughts.wake, { thoughtId: id });
    await tick(t, at(0, 10, 15));
    expect(await returned(t, A)).toEqual([{ date: "2026-11-02", thoughtId: id }]);
  });

  it("returns an offline capture from days ago at the next tick", async () => {
    const t = await start();
    await tick(t, at(0, 8));

    vi.setSystemTime(at(0, 11, 2));
    const id = await as(t, A).mutation(api.thoughts.capture, {
      text: "written on a flight",
      createdAt: at(-5),
      clientId: "6F9619FF-8B86-D011-B42D-00C04FC964FF",
    });

    await tick(t, at(0, 11, 15));
    expect(await returned(t, A)).toEqual([{ date: "2026-11-02", thoughtId: id }]);
  });

  it("keeps one email per waking day across a timezone change, and resumes when the floor lapses", async () => {
    const t = await start();
    const first = await thought(t, A, at(-10));
    const second = await thought(t, A, at(-9));
    await tick(t, at(0, 8));
    expect(await returned(t, A)).toEqual([{ date: "2026-11-02", thoughtId: first }]);

    // 12:00 UTC is 01:00 on the 3rd in Auckland: 08:00 there is only 11h later.
    vi.setSystemTime(at(0, 12));
    await as(t, A).mutation(api.settings.ensure, { timezone: "Pacific/Auckland" });
    await ticks(t, at(0, 12), at(1, 3, 45));
    expect(await returned(t, A)).toHaveLength(1);

    await ticks(t, at(1, 4), at(1, 4, 15));
    expect(await returned(t, A)).toContainEqual({ date: "2026-11-03", thoughtId: second });
  });
});

describe("delivery", () => {
  it("clears the stored email once it is delivered, and replays it exactly until then", async () => {
    vi.stubEnv("RETURN_EMAIL_ALLOWED", "1");
    vi.stubEnv("RESEND_API_KEY", "re_test");
    vi.spyOn(console, "error").mockImplementation(() => {});
    let status = 500;
    const fetchMock = vi.fn(async () => new Response("{}", { status }));
    vi.stubGlobal("fetch", fetchMock);

    const t = await start();
    await thought(t, A, at(-10));
    const row = async () => {
      const resurfacing = await t.run((ctx) => ctx.db.query("resurfacings").first());
      if (!resurfacing) throw new Error("no resurfacing");
      return resurfacing;
    };

    await tick(t, at(0, 8));
    expect((await row()).deliveredAt).toBeUndefined();
    expect((await row()).emailPayload?.to).toBe(`${A}@example.com`);

    status = 200;
    // A request composed afresh would carry this link; a replay does not.
    vi.stubEnv("DRFT_APP_URL", "https://changed.example");
    await tick(t, at(0, 8, 15));
    expect(fetchMock).toHaveBeenCalledTimes(2);
    const [first, second] = fetchMock.mock.calls as unknown as [string, RequestInit][];
    expect(second[1].body).toBe(first[1].body);
    expect((await row()).deliveredAt).toBe(at(0, 8, 15));
    expect((await row()).emailPayload).toBeUndefined();

    await ticks(t, at(0, 8, 30), at(0, 12));
    await t.action(internal.email.deliver, { resurfacingId: (await row())._id });
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it("never sends from a deployment without RETURN_EMAIL_ALLOWED, key or not", async () => {
    vi.stubEnv("RESEND_API_KEY", "re_test");
    const fetchMock = vi.fn(async () => new Response("{}", { status: 200 }));
    vi.stubGlobal("fetch", fetchMock);

    const t = await start();
    await thought(t, A, at(-10));

    await ticks(t, at(0, 8), at(0, 12));
    expect(fetchMock).not.toHaveBeenCalled();
    const row = await t.run((ctx) => ctx.db.query("resurfacings").first());
    expect(row).not.toBeNull();
    expect(row?.deliveredAt).toBeUndefined();
    expect(row?.emailPayload).toBeUndefined();

    vi.stubEnv("RETURN_EMAIL_ALLOWED", "1");
    await tick(t, at(0, 12, 15));
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const delivered = await t.run((ctx) => ctx.db.query("resurfacings").first());
    expect(delivered?.deliveredAt).toBe(at(0, 12, 15));
  });
});

describe("the tick", () => {
  it("does not let one user's failure cost anyone else their thought", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const t = await migratedDeployment();
    const users = ["user_a", "user_broken", "user_c"];
    const ids = new Map<string, Id<"thoughts">>();
    for (const userId of users) {
      await as(t, userId).mutation(api.settings.save, {
        sendTime: "08:00",
        timezone: "UTC",
      });
      ids.set(userId, await thought(t, userId, at(-10)));
    }
    await t.run(async (ctx) => {
      const row = await ctx.db
        .query("settings")
        .withIndex("by_user", (q) => q.eq("userId", "user_broken"))
        .first();
      if (row) await ctx.db.patch(row._id, { timezone: "Nowhere/Nothing" });
    });

    await tick(t, at(0, 8));
    expect(await returned(t, "user_a")).toHaveLength(1);
    expect(await returned(t, "user_c")).toHaveLength(1);
    expect(await returned(t, "user_broken")).toEqual([]);

    await t.run(async (ctx) => {
      const row = await ctx.db
        .query("settings")
        .withIndex("by_user", (q) => q.eq("userId", "user_broken"))
        .first();
      if (row) await ctx.db.patch(row._id, { timezone: "UTC" });
    });
    await tick(t, at(0, 8, 15));
    expect(await returned(t, "user_broken")).toEqual([
      { date: "2026-11-02", thoughtId: ids.get("user_broken") },
    ]);
  });

  it("reaches every due user when they do not fit in one page", async () => {
    const t = await migratedDeployment();
    const USERS = 201; // one more than resurfacing.ts's TICK_PAGE_SIZE
    await t.run(async (ctx) => {
      for (let i = 0; i < USERS; i++) {
        await ctx.db.insert("settings", {
          userId: `user_${i}`,
          email: `${i}@example.com`,
          sendTime: "08:00",
          timezone: "UTC",
          nextDueAt: at(0, 8),
        });
        await ctx.db.insert("thoughts", {
          userId: `user_${i}`,
          text: `thought ${i}`,
          createdAt: at(-10),
          status: "open",
        });
      }
    });

    await tick(t, at(0, 8));
    const rows = await t.run((ctx) => ctx.db.query("resurfacings").collect());
    expect(new Set(rows.map((r) => r.userId)).size).toBe(USERS);
  });
});
