// @vitest-environment edge-runtime
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { api, internal } from "../convex/_generated/api";
import type { Id } from "../convex/_generated/dataModel";
import { migratedDeployment } from "./helpers";
import type { Setup } from "./helpers";

const { directions, embedMany } = vi.hoisted(() => {
  const directions = new Map<string, number[]>();
  const embedMany = vi.fn(async ({ values }: { values: string[] }) => {
    if (values.includes("refused")) throw new Error("refused by the provider");
    return { embeddings: values.map((text) => directions.get(text) ?? [0, 0, 0, 1]) };
  });
  return { directions, embedMany };
});
vi.mock("ai", () => ({ embedMany }));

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
  embedMany.mockClear();
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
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

    const id = await capture(t, A, "new", toward(1));
    await t.action(internal.enrichment.enrich, { thoughtId: id });
    expect(embedMany).not.toHaveBeenCalled();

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

  it("connects a batch one by one when the provider refuses it together", async () => {
    const t = await start();
    directions.set("first", toward(1));
    directions.set("second", toward(0.9));
    const texts = ["first", "refused", "second"];
    const outcomes = await as(t, A).mutation(api.thoughts.captureMany, {
      userId: A,
      captures: texts.map((text, i) => ({ text, clientId: `${i}`, createdAt: Date.now() })),
    });
    for (let second = 0; second < 40; second++) {
      vi.advanceTimersByTime(1_000);
      await t.finishInProgressScheduledFunctions();
    }

    const [first, refused, second] = (outcomes ?? []).map((o) => {
      if ("refused" in o) throw new Error("fixture");
      return o.thoughtId;
    });
    expect(await embeddingRows(t, refused)).toEqual([]);
    expect(await links(t)).toEqual([{ fromId: second, toId: first, score: 0.9, userId: A }]);
    // The batch, then each once: a refused text is not tried forever.
    expect(embedMany).toHaveBeenCalledTimes(4);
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

    expect(embedMany.mock.calls.flatMap(([call]) => call.values)).toEqual([
      "first",
      "second",
      "alone",
    ]);
    for (const id of [existing, first, second, alone]) {
      expect(await embeddingRows(t, id)).toHaveLength(1);
    }
    expect(await embeddingRows(t, otherUser)).toEqual([]);

    const pairs = (await links(t)).map((link) => `${link.fromId} -> ${link.toId}`).sort();
    expect(pairs).toEqual([`${first} -> ${existing}`, `${second} -> ${existing}`, `${second} -> ${first}`].sort());
  });
});
