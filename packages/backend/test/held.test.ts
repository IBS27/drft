// @vitest-environment edge-runtime
import { convexTest } from "convex-test";
import { describe, expect, it } from "vitest";
import { api } from "../convex/_generated/api";
import type { Id } from "../convex/_generated/dataModel";
import schema from "../convex/schema";
import { modules } from "./helpers";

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

  it("gives each of many held thoughts its own notes and links, equal scores oldest first", async () => {
    const t = convexTest(schema, modules);
    const ids = await t.run(async (ctx) => {
      const ids: Id<"thoughts">[] = [];
      for (let i = 0; i < 10; i++) {
        const thoughtId = await ctx.db.insert("thoughts", {
          userId: A,
          text: `thought ${i}`,
          createdAt: 1_000 + i,
          status: "open",
          // The last one is not held.
          ...(i < 9 ? { heldAt: 2_000 + i } : {}),
        });
        await ctx.db.insert("notes", { thoughtId, userId: A, text: `note ${i}`, updatedAt: 1 });
        ids.push(thoughtId);
      }
      for (const from of [1, 9, 8, 4])
        await ctx.db.insert("connections", {
          fromId: ids[from],
          toId: ids[0],
          score: 0.8,
          userId: A,
        });
      return ids;
    });

    const cards = await t.withIdentity({ subject: A }).query(api.thoughts.held, {});
    expect(cards.map((card) => card.notes)).toEqual(
      [8, 7, 6, 5, 4, 3, 2, 1, 0].map((i) => `note ${i}`),
    );
    expect(cards[8].links.map((link) => link.otherId)).toEqual([ids[1], ids[8], ids[4]]);
  });
});
