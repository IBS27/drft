// @vitest-environment edge-runtime
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { api, internal } from "../convex/_generated/api";
import type { Id } from "../convex/_generated/dataModel";
import { migratedDeployment } from "./helpers";
import type { Setup } from "./helpers";

const directions = new Map<string, number[]>();

type Sent = { model: string; input: string[]; encoding_format: string };
const sent = (call: Parameters<typeof fetch>): Sent => JSON.parse(String(call[1]?.body));

// OpenAI's embeddings endpoint, answering in reverse: only `index` says
// which text an embedding belongs to.
const openai = vi.fn<typeof fetch>(async (...call) =>
  Response.json({
    data: sent(call)
      .input.map((text, index) => ({
        index,
        embedding: directions.get(text) ?? [0, 0, 0, 1],
      }))
      .reverse(),
  }),
);

const A = "user_a";
const B = "user_b";

const toward = (similarity: number) => [
  similarity,
  Math.sqrt(1 - similarity * similarity),
  0,
  0,
];

const as = (t: Setup, userId: string) =>
  t.withIdentity({ subject: userId, email: `${userId}@example.com` });

async function allow(t: Setup, userId: string) {
  await t.run((ctx) =>
    ctx.db.insert("consents", { userId, aiConnections: true, decidedAt: 1 }),
  );
}

async function embedded(t: Setup, userId: string, text: string, embedding: number[]) {
  return await t.run(async (ctx) => {
    const thoughtId = await ctx.db.insert("thoughts", {
      userId,
      text,
      createdAt: 1_000,
      status: "open",
    });
    await ctx.db.insert("thoughtEmbeddings", { thoughtId, userId, embedding });
    return thoughtId;
  });
}

async function capture(t: Setup, userId: string, text: string, embedding: number[]) {
  directions.set(text, embedding);
  const id = await as(t, userId).mutation(api.thoughts.capture, { text });
  await t.finishAllScheduledFunctions(vi.runAllTimers);
  return id;
}

const links = (t: Setup) =>
  t.run(async (ctx) =>
    (await ctx.db.query("connections").collect()).map((c) => ({
      fromId: c.fromId,
      toId: c.toId,
      score: Number(c.score.toFixed(2)),
      userId: c.userId,
    })),
  );

const embeddingRows = (t: Setup, thoughtId: Id<"thoughts">) =>
  t.run(async (ctx) =>
    (
      await ctx.db
        .query("thoughtEmbeddings")
        .withIndex("by_thought", (q) => q.eq("thoughtId", thoughtId))
        .collect()
    ).map((row) => ({ userId: row.userId, embedding: row.embedding })),
  );

beforeEach(() => {
  vi.useFakeTimers();
  vi.stubEnv("OPENAI_API_KEY", "sk-test");
  directions.clear();
  openai.mockClear();
  vi.stubGlobal("fetch", openai);
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

describe("enrichment", () => {
  async function start() {
    const t = await migratedDeployment();
    await allow(t, A);
    return t;
  }

  it("embeds a thought and links only the strongest resonant thoughts of the same owner", async () => {
    const t = await start();
    const near = await embedded(t, A, "near", toward(0.9));
    const nearer = await embedded(t, A, "nearer", toward(0.95));
    await embedded(t, A, "also near", toward(0.8));
    await embedded(t, A, "unrelated", toward(0.2));
    await embedded(t, B, "someone else's", toward(0.99));

    const id = await capture(t, A, "new", toward(1));

    expect(await embeddingRows(t, id)).toEqual([{ userId: A, embedding: toward(1) }]);
    expect(await links(t)).toEqual([
      { fromId: id, toId: nearer, score: 0.95, userId: A },
      { fromId: id, toId: near, score: 0.9, userId: A },
    ]);
  });

  it("never re-offers a pair already linked or dismissed, in either direction", async () => {
    const t = await start();
    const dismissed = await embedded(t, A, "dismissed", toward(0.99));
    const linkedBack = await embedded(t, A, "linked back", toward(0.98));
    const fresh = await embedded(t, A, "fresh", toward(0.6));
    const id = await as(t, A).mutation(api.thoughts.capture, { text: "new" });
    await t.run(async (ctx) => {
      await ctx.db.insert("connections", {
        fromId: id,
        toId: dismissed,
        score: 0.5,
        dismissedAt: 1,
        userId: A,
      });
      await ctx.db.insert("connections", {
        fromId: linkedBack,
        toId: id,
        score: 0.5,
        userId: A,
      });
    });
    directions.set("new", toward(1));
    await t.finishAllScheduledFunctions(vi.runAllTimers);

    expect(await links(t)).toHaveLength(3);
    expect(await links(t)).toContainEqual({ fromId: id, toId: fresh, score: 0.6, userId: A });
  });

  it("sends nothing without permission, and stores nothing if it is withdrawn meanwhile", async () => {
    const t = await migratedDeployment();
    const near = await embedded(t, A, "near", toward(0.9));

    const neverAsked = await capture(t, B, "theirs", toward(1));
    await t.action(internal.enrichment.enrich, { thoughtId: neverAsked });
    await allow(t, A);
    const id = await as(t, A).mutation(api.thoughts.capture, { text: "new" });
    await as(t, A).mutation(api.consent.setAiConnections, { allowed: false });
    await t.finishAllScheduledFunctions(vi.runAllTimers);
    expect(openai).not.toHaveBeenCalled();

    const hit = await t.run((ctx) =>
      ctx.db
        .query("thoughtEmbeddings")
        .withIndex("by_thought", (q) => q.eq("thoughtId", near))
        .first(),
    );
    if (!hit) throw new Error("fixture");
    await t.mutation(internal.store.enriched, {
      thoughtId: id,
      embedding: toward(1),
      neighbours: [{ embeddingId: hit._id, score: 0.9 }],
    });
    expect(await embeddingRows(t, id)).toEqual([]);
    expect(await links(t)).toEqual([]);
  });

  it("catches up unembedded thoughts for the consenting user when permission is granted", async () => {
    const t = await migratedDeployment();
    const existing = await embedded(t, A, "already embedded", toward(0.9));
    directions.set("first", toward(1));
    directions.set("second", toward(0.97));
    directions.set("alone", [0, 0, 1, 0]);

    const first = await as(t, A).mutation(api.thoughts.capture, { text: "first" });
    const second = await as(t, A).mutation(api.thoughts.capture, { text: "second" });
    const alone = await as(t, A).mutation(api.thoughts.capture, { text: "alone" });
    const otherUser = await as(t, B).mutation(api.thoughts.capture, { text: "not theirs" });

    await as(t, A).mutation(api.consent.setAiConnections, { allowed: true });
    await t.finishAllScheduledFunctions(vi.runAllTimers);

    expect(openai.mock.calls.map(sent)).toEqual([
      {
        model: "text-embedding-3-small",
        input: ["first", "second", "alone"],
        encoding_format: "float",
      },
    ]);
    expect(await embeddingRows(t, alone)).toEqual([{ userId: A, embedding: [0, 0, 1, 0] }]);
    for (const id of [existing, first, second, alone]) {
      expect(await embeddingRows(t, id)).toHaveLength(1);
    }
    expect(await embeddingRows(t, otherUser)).toEqual([]);

    const pairs = (await links(t)).map((link) => `${link.fromId} -> ${link.toId}`).sort();
    expect(pairs).toEqual([`${first} -> ${existing}`, `${second} -> ${existing}`, `${second} -> ${first}`].sort());
  });

  it("retries a rate limit after the wait it asks for, but not a rejected request", async () => {
    const t = await start();
    openai.mockResolvedValueOnce(
      new Response(null, { status: 429, headers: { "retry-after": "7" } }),
    );
    const before = Date.now();
    const id = await capture(t, A, "limited", toward(1));
    expect(openai).toHaveBeenCalledTimes(2);
    expect(Date.now() - before).toBeGreaterThanOrEqual(7_000);
    expect(await embeddingRows(t, id)).toHaveLength(1);

    const rejected = await as(t, A).mutation(api.thoughts.capture, { text: "private words" });
    openai.mockClear();
    openai.mockResolvedValueOnce(new Response("private words sk-test", { status: 400 }));
    await expect(
      t.action(internal.enrichment.enrich, { thoughtId: rejected }),
    ).rejects.toThrow(/^OpenAI embeddings failed after 1 attempt\(s\): HTTP 400$/);
    expect(openai).toHaveBeenCalledTimes(1);
  });
});
