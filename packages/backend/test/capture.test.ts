// @vitest-environment edge-runtime
import { convexTest } from "convex-test";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { api } from "../convex/_generated/api";
import schema from "../convex/schema";
import { DAY, HOUR, modules } from "./helpers";
import type { Setup } from "./helpers";

const A = "user_a";
const B = "user_b";
const NOW = Date.UTC(2026, 10, 2, 9, 0);
const CLIENT_ID = "6F9619FF-8B86-D011-B42D-00C04FC964FF";

const as = (t: Setup, userId: string) =>
  t.withIdentity({ subject: userId, email: `${userId}@example.com` });

describe("capture", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(NOW);
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it("deduplicates retried captures by clientId, scoped per user", async () => {
    const t = convexTest(schema, modules);
    const args = { text: "queued offline", clientId: CLIENT_ID, createdAt: NOW - HOUR };

    const first = await as(t, A).mutation(api.thoughts.capture, args);
    vi.setSystemTime(NOW + 5_000);
    const again = await as(t, A).mutation(api.thoughts.capture, args);
    const edited = await as(t, A).mutation(api.thoughts.capture, {
      ...args,
      text: "queued offline, retyped",
    });
    expect(again).toBe(first);
    expect(edited).toBe(first);

    // Same clientId for another user, and plain captures without clientId, never collide.
    const theirs = await as(t, B).mutation(api.thoughts.capture, {
      text: "theirs",
      clientId: CLIENT_ID,
    });
    const plain = await as(t, A).mutation(api.thoughts.capture, { text: "queued offline" });
    const plainAgain = await as(t, A).mutation(api.thoughts.capture, { text: "queued offline" });
    expect(new Set([first, theirs, plain, plainAgain]).size).toBe(4);

    const kept = await t.run((ctx) => ctx.db.get(first));
    expect(kept).toMatchObject({ text: "queued offline", clientId: CLIENT_ID });
  });

  it("keeps a batch as if its thoughts had come one by one", async () => {
    const t = convexTest(schema, modules);
    await t.run(async (ctx) => {
      await ctx.db.insert("consents", { userId: A, aiConnections: true, decidedAt: 1 });
      await ctx.db.insert("settings", {
        userId: A,
        email: "a@example.com",
        sendTime: "08:00",
        timezone: "UTC",
        nextDueAt: NOW + 30 * DAY,
      });
    });
    const item = (text: string, clientId: string, createdAt = NOW - HOUR) => ({
      text,
      clientId,
      createdAt,
    });
    const captures = [
      item("  first  ", "1", NOW - 2 * DAY),
      item(" \n ", "2"),
      item("no id", ""),
      item("x".repeat(1_100_000), "4"),
      item("from the future", "5", NOW + DAY),
      item("first again", "1"),
      item("long".repeat(2_000), "6"),
      item("last", "2", NaN),
    ];
    const send = () =>
      as(t, A).mutation(api.thoughts.captureMany, { userId: A, captures });

    const outcomes = await send();
    // The reply was lost: the second send finds the first.
    expect(await send()).toEqual(outcomes);

    const kept = await t.run((ctx) => ctx.db.query("thoughts").collect());
    expect(kept.map((k) => [k.text.slice(0, 20), k.clientId, k.createdAt])).toEqual([
      ["first", "1", NOW - 2 * DAY],
      ["from the future", "5", NOW],
      ["long".repeat(5), "6", NOW - HOUR],
      ["last", "2", NOW],
    ]);
    const [first, future, long, last] = kept.map((k) => ({ thoughtId: k._id }));
    expect(outcomes).toEqual([
      first,
      { refused: "empty" },
      { refused: "clientId" },
      { refused: "tooLong" },
      future,
      first,
      long,
      last,
    ]);

    const { settings, jobs } = await t.run(async (ctx) => ({
      settings: await ctx.db.query("settings").first(),
      jobs: await ctx.db.system.query("_scheduled_functions").collect(),
    }));
    // The oldest of them may come back first.
    expect(settings?.nextDueAt).toBe(NOW + DAY);
    // One enrichment for them all, except the text too long to share a request.
    expect(jobs.map((job) => job.args)).toEqual([
      [{ thoughtIds: [first, future, last].map((o) => o.thoughtId) }],
      [long],
    ]);
  });

  it("writes none of a batch for another account or one being deleted", async () => {
    const t = convexTest(schema, modules);
    const captures = [{ text: "mine", clientId: CLIENT_ID, createdAt: NOW }];
    const send = (session: string) =>
      as(t, session).mutation(api.thoughts.captureMany, { userId: A, captures });

    expect(await send(B)).toBeNull();
    await t.run((ctx) => ctx.db.insert("accountDeletions", { userId: A, requestedAt: NOW }));
    await expect(send(A)).rejects.toThrow("Account is being deleted");
    expect(await t.run((ctx) => ctx.db.query("thoughts").collect())).toEqual([]);
  });
});
