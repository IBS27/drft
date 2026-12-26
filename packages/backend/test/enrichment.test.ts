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
  vi.restoreAllMocks();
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

  it("links a long catch-up exactly as if each thought had been captured in turn", async () => {
    const warn = vi.spyOn(console, "warn");
    // Two pages, several batches: directions spread over a half circle, so
    // each thought resonates with many of those before it, near and far.
    const texts = Array.from({ length: 130 }, (_, i) => `thought ${i}`);
    texts.forEach((text, i) => {
      const angle = (i * 2.399963) % Math.PI;
      const lift = ((i * 7) % 11) / 5;
      directions.set(text, [Math.cos(angle), Math.sin(angle), lift, 0]);
    });
    const seeded = async (allowed: boolean) => {
      const t = await migratedDeployment();
      if (allowed) await allow(t, A);
      const ids: Id<"thoughts">[] = [];
      for (const [i, text] of texts.entries()) {
        ids.push(
          await t.run((ctx) =>
            ctx.db.insert("thoughts", { userId: A, text, createdAt: i, status: "open" }),
          ),
        );
      }
      const linked = async () =>
        (await links(t))
          .map((l) => `${ids.indexOf(l.fromId)} -> ${ids.indexOf(l.toId)}: ${l.score}`)
          .sort();
      return { t, ids, linked };
    };
    const inTurn = await seeded(true);
    for (const thoughtId of inTurn.ids)
      await inTurn.t.action(internal.enrichment.enrich, { thoughtId });
    const together = await seeded(false);
    await as(together.t, A).mutation(api.consent.setAiConnections, { allowed: true });
    // Well within the patience of a page nobody brings forward.
    for (let second = 0; second < 20; second++) {
      vi.advanceTimersByTime(1_000);
      await together.t.finishInProgressScheduledFunctions();
    }

    expect((await inTurn.linked()).length).toBeGreaterThan(200);
    expect(await together.linked()).toEqual(await inTurn.linked());
    expect(warn).not.toHaveBeenCalled();
  });

  it("keeps what came before the thought that breaks a batch", async () => {
    const t = await start();
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const insert = (text: string) =>
      t.run((ctx) =>
        ctx.db.insert("thoughts", { userId: A, text, createdAt: 1, status: "open" }),
      );
    directions.set("first", toward(1));
    directions.set("second", toward(0.9));
    // Not a value the write accepts.
    directions.set("broken", [undefined as unknown as number]);
    const [first, second, broken] = [
      await insert("first"),
      await insert("second"),
      await insert("broken"),
    ];

    await expect(
      t.action(internal.enrichment.enrichMany, { thoughtIds: [first, second, broken] }),
    ).rejects.toThrow();

    expect(warn).toHaveBeenCalledOnce();
    expect(await embeddingRows(t, second)).toHaveLength(1);
    expect(await links(t)).toEqual([{ fromId: second, toId: first, score: 0.9, userId: A }]);
  });

  it("catches up the next page even if the one before it dies", async () => {
    const t = await start();
    await t.run(async (ctx) => {
      for (let i = 0; i < 101; i++)
        await ctx.db.insert("thoughts", { userId: A, text: `${i}`, createdAt: i, status: "open" });
    });
    await t.mutation(internal.consent.catchUp, { userId: A, cursor: null });
    await t.run(async (ctx) => {
      const jobs = await ctx.db.system.query("_scheduled_functions").collect();
      const enriching = jobs.find((job) => job.name.startsWith("enrichment"));
      if (!enriching) throw new Error("fixture");
      await ctx.scheduler.cancel(enriching._id);
    });

    vi.advanceTimersByTime(30_000);
    await t.finishInProgressScheduledFunctions();
    expect(embedMany).not.toHaveBeenCalled();
    await t.finishAllScheduledFunctions(vi.runAllTimers);
    expect(embedMany.mock.calls.map(([call]) => call.values)).toEqual([["100"]]);
  });

  it("links batches that could not see each other, and a repeated one only once", async () => {
    const t = await start();
    const insert = (text: string) =>
      t.run((ctx) =>
        ctx.db.insert("thoughts", { userId: A, text, createdAt: 1, status: "open" }),
      );
    const ids = [await insert("a"), await insert("b"), await insert("c"), await insert("d")];
    const thoughts = [1, 0.95, 0.9, 0.85].map((similarity, i) => ({
      thoughtId: ids[i],
      embedding: toward(similarity),
      neighbours: [],
    }));
    const searchedAt = Date.now();
    const write = (batch: typeof thoughts) =>
      t.mutation(internal.store.enrichedMany, { userId: A, searchedAt, thoughts: batch });

    await write(thoughts.slice(0, 2));
    vi.advanceTimersByTime(500);
    await write(thoughts.slice(2));
    const written = await links(t);
    expect(written.map((l) => [ids.indexOf(l.fromId), ids.indexOf(l.toId)])).toEqual([
      [1, 0],
      [2, 1],
      [2, 0],
      [3, 2],
      [3, 1],
    ]);

    // The answer was lost, so the last is tried again on its own.
    await t.mutation(internal.store.enriched, {
      ...thoughts[3],
      neighbours: [{ thoughtId: ids[0], score: 0.85 }],
      unlessSaved: true,
    });
    expect(await links(t)).toEqual(written);
  });
});
