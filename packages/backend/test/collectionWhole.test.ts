// @vitest-environment edge-runtime
import { convexTest } from "convex-test";
import { describe, expect, it } from "vitest";
import { api } from "../convex/_generated/api";
import schema from "../convex/schema";
import { modules } from "./helpers";

const A = "user_a";
const DATE = "2026-11-02";

async function rowsFor(texts: string[]) {
  const t = convexTest(schema, modules);
  await t.run(async (ctx) => {
    for (const [i, text] of texts.entries())
      await ctx.db.insert("thoughts", {
        userId: A,
        text,
        createdAt: 1_000 + i,
        status: "open",
      });
  });
  const { thoughts } = await t
    .withIdentity({ subject: A })
    .query(api.thoughts.collection, { date: DATE });
  // Newest first; hand them back in the order they were given.
  return thoughts.toReversed();
}

describe("collection rows say when the preview is the whole thought", () => {
  it("marks a row whole exactly when its preview equals the text", async () => {
    const cases: { text: string; whole: boolean }[] = [
      { text: "one short line", whole: true },
      { text: "a".repeat(160), whole: true },
      { text: "a".repeat(161), whole: false },
      { text: "ends with a newline\n", whole: false },
      { text: "\nstarts with a blank line", whole: false },
      { text: " leading space", whole: false },
      { text: "trailing space ", whole: false },
      { text: "windows line end\r\n", whole: false },
      { text: "first line\nsecond line", whole: false },
    ];
    const rows = await rowsFor(cases.map((c) => c.text));
    for (const [i, { text, whole }] of cases.entries()) {
      const row = rows[i];
      expect(row.preview === text, JSON.stringify(text)).toBe(whole);
      if (whole) expect(row.whole, JSON.stringify(text)).toBe(true);
      // Left out, not false: a longer thought's row is byte for byte the
      // row it was before the field existed.
      else expect("whole" in row, JSON.stringify(text)).toBe(false);
    }
  });

  it("marks today's returned thought when it is carried in from past the page", async () => {
    const t = convexTest(schema, modules);
    const pinned = await t.run(async (ctx) => {
      const id = await ctx.db.insert("thoughts", {
        userId: A,
        text: "the oldest one",
        createdAt: 1,
        status: "open",
      });
      for (let i = 0; i < 500; i++)
        await ctx.db.insert("thoughts", {
          userId: A,
          text: `newer ${i}\nwith a second line`,
          createdAt: 1_000 + i,
          status: "open",
        });
      await ctx.db.insert("resurfacings", {
        userId: A,
        thoughtId: id,
        date: DATE,
      });
      return id;
    });
    const { thoughts, resurfacedId } = await t
      .withIdentity({ subject: A })
      .query(api.thoughts.collection, { date: DATE });
    expect(resurfacedId).toBe(pinned);
    expect(thoughts).toHaveLength(501);
    expect(thoughts.at(-1)).toMatchObject({
      _id: pinned,
      preview: "the oldest one",
      whole: true,
    });
    expect(thoughts.slice(0, 500).some((row) => "whole" in row)).toBe(false);
  });

  it("stays a row older readers already understand", async () => {
    // What iOS (Codable: _id, preview, createdAt, heldAt?) and web tabs
    // from before the field read: every key they know is still there with
    // the same value, and the only key they don't know is `whole`.
    const rows = await rowsFor(["short", "long\nwith more"]);
    for (const row of rows) {
      const { whole: _whole, ...known } = row;
      expect(Object.keys(known).sort()).toEqual(["_id", "createdAt", "preview"]);
      expect(typeof known._id).toBe("string");
      expect(typeof known.preview).toBe("string");
      expect(typeof known.createdAt).toBe("number");
    }
    expect(rows[0]).toMatchObject({ preview: "short", createdAt: 1_000 });
    expect(rows[1]).toMatchObject({ preview: "long", createdAt: 1_001 });
  });

  it("adds 13 bytes to a whole row and nothing to any other", async () => {
    const short = Array.from({ length: 500 }, (_, i) => `a short thought, number ${i}`);
    const long = Array.from({ length: 500 }, (_, i) => `line one of ${i}\nline two`);
    const size = (rows: object[]) => JSON.stringify(rows).length;
    const without = (rows: { whole?: boolean }[]) =>
      rows.map(({ whole: _whole, ...rest }) => rest);

    const shortRows = await rowsFor(short);
    const longRows = await rowsFor(long);
    const added = size(shortRows) - size(without(shortRows));
    console.log(
      `[measured] 500 rows, every one whole: ${size(without(shortRows))} -> ${size(shortRows)} bytes of JSON (+${added}, ${added / 500} per row)`,
    );
    console.log(
      `[measured] 500 rows, none whole: ${size(without(longRows))} -> ${size(longRows)} bytes of JSON (+${size(longRows) - size(without(longRows))})`,
    );
    expect(added).toBe(500 * ',"whole":true'.length);
    expect(size(longRows)).toBe(size(without(longRows)));
  });
});
