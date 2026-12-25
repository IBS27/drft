// @vitest-environment edge-runtime
import { convexTest } from "convex-test";
import { describe, expect, it, vi } from "vitest";
import { api } from "../convex/_generated/api";
import type { Id } from "../convex/_generated/dataModel";
import schema from "../convex/schema";
import { migratedDeployment, modules } from "./helpers";

const A = "user_a";

describe("held", () => {
  it("links only to other held thoughts, both directions, skipping dismissed links", async () => {
    const t = convexTest(schema, modules);
    const [a, b, c, d] = await t.run(async (ctx) => {
      const ids: Id<"thoughts">[] = [];
      for (let i = 0; i < 4; i++)
        ids.push(
          await ctx.db.insert("thoughts", {
            userId: A,
            text: `thought ${i}`,
            createdAt: 1_000 + i,
            status: "open",
          }),
        );
      await ctx.db.insert("connections", { fromId: ids[0], toId: ids[1], score: 0.8 });
      await ctx.db.insert("connections", { fromId: ids[2], toId: ids[0], score: 0.9 });
      await ctx.db.insert("connections", { fromId: ids[0], toId: ids[3], score: 0.95 });
      await ctx.db.insert("connections", {
        fromId: ids[1],
        toId: ids[2],
        score: 0.7,
        dismissedAt: 1,
      });
      return ids;
    });

    const asA = t.withIdentity({ subject: A });
    for (const id of [a, b, c]) await asA.mutation(api.thoughts.hold, { thoughtId: id });

    const cards = await asA.query(api.thoughts.held, {});
    const linksOf = (id: Id<"thoughts">) =>
      cards.find((card) => card._id === id)?.links;
    expect(linksOf(a)).toEqual([
      { otherId: c, score: 0.9 },
      { otherId: b, score: 0.8 },
    ]);
    expect(linksOf(b)).toEqual([{ otherId: a, score: 0.8 }]);
    expect(linksOf(c)).toEqual([{ otherId: a, score: 0.9 }]);
  });

  // Past 8 held thoughts on a migrated deployment — the shape production has.
  it("shows each held thought its own notes and its links to other held thoughts", async () => {
    vi.useFakeTimers();
    const t = await migratedDeployment();
    vi.useRealTimers();
    const { h, n } = await t.run(async (ctx) => {
      const thought = (i: number, heldAt?: number) =>
        ctx.db.insert("thoughts", {
          userId: A,
          text: `thought ${i}`,
          createdAt: 1_000 + i,
          status: "open",
          heldAt,
        });
      const h: Id<"thoughts">[] = [];
      const n: Id<"thoughts">[] = [];
      for (let i = 0; i < 12; i++) h.push(await thought(i, 5_000 + i));
      for (let i = 12; i < 15; i++) n.push(await thought(i));
      const edge = (
        fromId: Id<"thoughts">,
        toId: Id<"thoughts">,
        score: number,
        dismissedAt?: number,
      ) => ctx.db.insert("connections", { fromId, toId, score, dismissedAt, userId: A });
      await edge(h[0], h[1], 0.81);
      await edge(h[0], h[2], 0.72);
      await edge(h[3], h[0], 0.93);
      // Linked in both directions: the stronger score is the one shown.
      await edge(h[1], h[2], 0.6);
      await edge(h[2], h[1], 0.65);
      await edge(h[11], h[4], 0.55);
      // Never shown: one end isn't held, or the link was dismissed.
      await edge(h[0], n[0], 0.99);
      await edge(n[1], h[0], 0.98);
      await edge(n[0], n[1], 0.97);
      await edge(h[5], h[6], 0.96, 1);
      const note = (thoughtId: Id<"thoughts">, text: string) =>
        ctx.db.insert("notes", { thoughtId, userId: A, text, updatedAt: 1 });
      await note(h[0], "x".repeat(450));
      await note(h[7], "a note on a held thought");
      await note(n[0], "a note on a thought that isn't held");
      await note(n[2], "another one");
      return { h, n };
    });

    const cards = await t.withIdentity({ subject: A }).query(api.thoughts.held, {});
    const links: Record<number, { otherId: Id<"thoughts">; score: number }[]> = {
      0: [
        { otherId: h[3], score: 0.93 },
        { otherId: h[1], score: 0.81 },
        { otherId: h[2], score: 0.72 },
      ],
      1: [
        { otherId: h[0], score: 0.81 },
        { otherId: h[2], score: 0.65 },
      ],
      2: [
        { otherId: h[0], score: 0.72 },
        { otherId: h[1], score: 0.65 },
      ],
      3: [{ otherId: h[0], score: 0.93 }],
      4: [{ otherId: h[11], score: 0.55 }],
      11: [{ otherId: h[4], score: 0.55 }],
    };
    const notes: Record<number, string> = {
      0: "x".repeat(400),
      7: "a note on a held thought",
    };
    expect(n).toHaveLength(3);
    expect(cards).toEqual(
      h
        .map((_id, i) => ({
          _id,
          text: `thought ${i}`,
          createdAt: 1_000 + i,
          heldAt: 5_000 + i,
          notes: notes[i] ?? "",
          links: links[i] ?? [],
        }))
        .reverse(),
    );
  });
});
