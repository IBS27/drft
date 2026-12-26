// @vitest-environment edge-runtime
import { convexTest } from "convex-test";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { api, internal } from "../convex/_generated/api";
import type { Id } from "../convex/_generated/dataModel";
import schema from "../convex/schema";
import { modules } from "./helpers";
import type { Setup } from "./helpers";

const A = "user_a";
const B = "user_b";

async function seedUser(t: Setup, userId: string) {
  return await t.run(async (ctx) => {
    const now = Date.now();
    const ids: Id<"thoughts">[] = [];
    for (let i = 0; i < 3; i++)
      ids.push(
        await ctx.db.insert("thoughts", {
          userId,
          text: `${userId} thought ${i}`,
          createdAt: now - i,
          status: i === 2 ? "resting" : "open",
          ...(i === 2 ? { embedding: [0.1, 0.2] } : {}),
        }),
      );
    for (const thoughtId of [ids[0], ids[1]])
      await ctx.db.insert("thoughtEmbeddings", { thoughtId, userId, embedding: [0.3, 0.4] });
    await ctx.db.insert("connections", {
      fromId: ids[0],
      toId: ids[1],
      score: 0.8,
      userId,
    });
    await ctx.db.insert("connections", {
      fromId: ids[2],
      toId: ids[0],
      score: 0.7,
      dismissedAt: now,
    });
    await ctx.db.insert("notes", { thoughtId: ids[0], text: "a note", updatedAt: now });
    await ctx.db.insert("resurfacings", {
      thoughtId: ids[1],
      date: "2026-10-27",
      userId,
      deliveredAt: now,
    });
    await ctx.db.insert("settings", {
      userId,
      email: `${userId}@example.com`,
      sendTime: "08:00",
      timezone: "UTC",
    });
    await ctx.db.insert("consents", { userId, aiConnections: true, decidedAt: now });
    return ids;
  });
}

async function counts(t: Setup) {
  return await t.run(async (ctx) => ({
    thoughts: (await ctx.db.query("thoughts").collect()).length,
    thoughtEmbeddings: (await ctx.db.query("thoughtEmbeddings").collect()).length,
    connections: (await ctx.db.query("connections").collect()).length,
    notes: (await ctx.db.query("notes").collect()).length,
    resurfacings: (await ctx.db.query("resurfacings").collect()).length,
    settings: (await ctx.db.query("settings").collect()).length,
    consents: (await ctx.db.query("consents").collect()).length,
    accountDeletions: (await ctx.db.query("accountDeletions").collect()).length,
  }));
}

describe("account deletion", () => {
  let clerkStatus = 200;
  let keyInstanceKid = "ours";
  const fetchMock = vi.fn(async (url: string) => {
    if (url === "https://api.clerk.com/v1/jwks")
      return Response.json({ keys: [{ kid: keyInstanceKid }] });
    if (url.endsWith("/.well-known/jwks.json"))
      return Response.json({ keys: [{ kid: "ours" }] });
    return new Response("{}", { status: clerkStatus });
  });

  beforeEach(() => {
    vi.useFakeTimers();
    clerkStatus = 200;
    keyInstanceKid = "ours";
    fetchMock.mockClear();
    vi.stubGlobal("fetch", fetchMock);
    vi.stubEnv("CLERK_SECRET_KEY", "sk_test_secret");
    vi.stubEnv("CLERK_JWT_ISSUER_DOMAIN", "https://example.clerk.accounts.dev");
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
  });

  it("removes the Clerk user and every row of the account, and only that account", async () => {
    const t = convexTest(schema, modules);
    await seedUser(t, A);
    await seedUser(t, B);

    await t.withIdentity({ subject: A }).action(api.account.deleteAccount, {});
    await t.finishAllScheduledFunctions(vi.runAllTimers);

    expect(fetchMock).toHaveBeenCalledWith(
      `https://api.clerk.com/v1/users/${A}`,
      expect.objectContaining({ method: "DELETE" }),
    );
    expect(await counts(t)).toEqual({
      thoughts: 3,
      thoughtEmbeddings: 2,
      connections: 2,
      notes: 1,
      resurfacings: 1,
      settings: 1,
      consents: 1,
      accountDeletions: 0,
    });
    const remaining = await t.run((ctx) => ctx.db.query("thoughts").collect());
    expect(remaining.every((r) => r.userId === B)).toBe(true);
  });

  it("purges real-sized embeddings well inside Convex's read limit", async () => {
    // Convex allows 16 MiB. A tighter cap lets a small fixture catch a purge
    // that stopped batching, or stopped counting either kind of embedding.
    const t = convexTest({
      schema,
      modules,
      transactionLimits: { bytesRead: 9 * 1024 * 1024 },
    });
    const embedding = Array.from({ length: 1536 }, (_, i) => Math.cos(i));
    await t.run(async (ctx) => {
      for (let i = 0; i < 200; i++) {
        const thoughtId = await ctx.db.insert("thoughts", {
          userId: A,
          text: `moved ${i}`,
          createdAt: i,
          status: "open",
        });
        await ctx.db.insert("thoughtEmbeddings", { thoughtId, userId: A, embedding });
      }
    });
    await t.run(async (ctx) => {
      for (let i = 0; i < 200; i++)
        await ctx.db.insert("thoughts", {
          userId: A,
          text: `inline ${i}`,
          createdAt: 1_000 + i,
          status: "open",
          embedding,
        });
    });
    await t.withIdentity({ subject: A }).action(api.account.deleteAccount, {});
    await t.finishAllScheduledFunctions(vi.runAllTimers);
    expect(await counts(t)).toMatchObject({ thoughts: 0, thoughtEmbeddings: 0 });
  });

  it("refuses new writes while the deletion is in progress", async () => {
    const t = convexTest(schema, modules);
    await seedUser(t, A);
    await t.mutation(internal.account.request, { userId: A });

    const asA = t.withIdentity({ subject: A, email: "a@example.com" });
    await expect(asA.mutation(api.thoughts.capture, { text: "late" })).rejects.toThrow(
      "Account is being deleted",
    );
    await expect(
      asA.mutation(api.settings.save, { sendTime: "09:00", timezone: "UTC" }),
    ).rejects.toThrow("Account is being deleted");
    await asA.mutation(api.settings.ensure, { timezone: "UTC" });
    expect((await counts(t)).settings).toBe(0);
    await expect(
      asA.mutation(api.consent.setAiConnections, { allowed: true }),
    ).rejects.toThrow("Account is being deleted");
    expect((await counts(t)).consents).toBe(0);
  });

  it("treats the request as final when Clerk fails, purging and retrying on its own", async () => {
    const t = convexTest(schema, modules);
    await seedUser(t, A);
    clerkStatus = 500;

    await t.withIdentity({ subject: A }).action(api.account.deleteAccount, {});

    clerkStatus = 200;
    await t.finishAllScheduledFunctions(vi.runAllTimers);
    expect(await counts(t)).toEqual({
      thoughts: 0,
      thoughtEmbeddings: 0,
      connections: 0,
      notes: 0,
      resurfacings: 0,
      settings: 0,
      consents: 0,
      accountDeletions: 0,
    });
  });

  it("accepts a 404 as already deleted only from the instance that signs our tokens", async () => {
    const t = convexTest(schema, modules);
    clerkStatus = 404;
    keyInstanceKid = "another-instance";
    await t.withIdentity({ subject: A }).action(api.account.deleteAccount, {});
    const pending = await t.run((ctx) => ctx.db.query("accountDeletions").first());
    expect(pending?.clerkDeletedAt).toBeUndefined();

    keyInstanceKid = "ours";
    await t.finishAllScheduledFunctions(vi.runAllTimers);
    expect((await counts(t)).accountDeletions).toBe(0);
  });
});
