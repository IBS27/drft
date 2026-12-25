// @vitest-environment edge-runtime
import { convexTest } from "convex-test";
import { convexToJson } from "convex/values";
import type { Value } from "convex/values";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { api } from "../convex/_generated/api";
import type { Id } from "../convex/_generated/dataModel";
import schema from "../convex/schema";
import { DAY, HOUR, MINUTE, modules } from "./helpers";
import type { Setup } from "./helpers";

// What one capture costs the collection, before and after it is watched as
// two halves cut at the client's local midnight (convex/thoughts.ts).
//
// convex-test has no reactive engine, so nothing here observes a query being
// re-run or re-sent. What it can measure, per query: the documents it reads
// and the size of the value Convex would send (a changed query is sent
// whole). Which queries a capture wakes is then an argument from the index
// ranges they read, checked below as far as the harness allows.

const A = "user_a";
const B = "user_b";
// The client's clock: 15:00 on a day whose local midnight is DAY_START.
const DAY_START = Date.UTC(2026, 10, 2);
const NOW = DAY_START + 15 * HOUR;
const DATE = "2026-11-02";
const LIMIT = 500;

const whole = { date: DATE };
const head = { date: DATE, since: DAY_START };
const tail = { date: DATE, before: DAY_START };

const as = (t: Setup, userId: string) => t.withIdentity({ subject: userId });

// Thoughts of 60 to 260 characters, the same every run.
function textOf(i: number): string {
  const words = ["tide", "ledger", "window", "unfinished", "quiet", "ember", "notes", "again"];
  const length = 60 + ((i * 37) % 201);
  let text = `thought ${i}`;
  for (let w = i; text.length < length; w++) text += ` ${words[w % words.length]}`;
  return text.slice(0, length);
}

// `old` open thoughts from before today (newest an hour before midnight,
// then one every 20 minutes back) and `today` captured this morning.
async function seed(t: Setup, old: number, today: number, userId = A) {
  return await t.run(async (ctx) => {
    const oldIds: Id<"thoughts">[] = [];
    for (let i = 0; i < old; i++)
      oldIds.push(
        await ctx.db.insert("thoughts", {
          userId,
          text: textOf(i),
          createdAt: DAY_START - HOUR - i * 20 * MINUTE,
          status: "open",
        }),
      );
    const todayIds: Id<"thoughts">[] = [];
    for (let i = 0; i < today; i++)
      todayIds.push(
        await ctx.db.insert("thoughts", {
          userId,
          text: textOf(old + i),
          createdAt: DAY_START + (8 + i) * HOUR,
          status: "open",
        }),
      );
    return { oldIds, todayIds };
  });
}

// Documents read, counted rather than argued: every database read a Convex
// function makes is a syscall through the global `Convex` object, which
// convex-test installs once. Wrapping it counts each document a query
// stream hands back and each `db.get` that finds one.
type Syscalls = {
  syscall: (op: string, args: string) => string;
  asyncSyscall: (op: string, args: string) => Promise<string>;
  jsSyscall: (op: string, args: Record<string, unknown>) => unknown;
};
const host = globalThis as unknown as { Convex: Syscalls };
let documentsRead = 0;
let counting = false;
function countReads() {
  if (counting) return;
  counting = true;
  const real = host.Convex;
  host.Convex = {
    get syscall() {
      return real.syscall;
    },
    get jsSyscall() {
      return real.jsSyscall;
    },
    get asyncSyscall() {
      const call = real.asyncSyscall;
      return async (op: string, args: string) => {
        const result = await call(op, args);
        if (op === "1.0/queryStreamNext") {
          const next = JSON.parse(result) as { value: unknown; done: boolean };
          if (!next.done && next.value !== null) documentsRead++;
        } else if (op === "1.0/get" && JSON.parse(result) !== null) {
          documentsRead++;
        }
        return result;
      };
    },
  };
}

type Args = { date: string; since?: number; before?: number };

// One run of the query: its answer, the documents it read, and the bytes of
// the JSON a `QueryUpdated` would carry for it.
async function measure(t: Setup, args: Args, userId = A) {
  countReads();
  documentsRead = 0;
  const value = await as(t, userId).query(api.thoughts.collection, args);
  const json = JSON.stringify(convexToJson(value as Value));
  return {
    value,
    json,
    docs: documentsRead,
    bytes: new TextEncoder().encode(json).length,
  };
}

// What the client does with a pushed value before React sees it, roughly:
// parse it, and (for the remembered copy) write it out again.
function parseAndStringifyMs(json: string): number {
  const runs: number[] = [];
  for (let i = 0; i < 41; i++) {
    const started = performance.now();
    JSON.stringify(JSON.parse(json));
    runs.push(performance.now() - started);
  }
  return runs.sort((a, b) => a - b)[20];
}

const ids = (rows: { _id: string }[]) => rows.map((row) => row._id);

describe("collection, head and tail", () => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(NOW);
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it("measures one capture: the whole collection before, the head after", async () => {
    const report: Record<string, string | number>[] = [];
    for (const open of [50, 500, 5_000]) {
      const t = convexTest(schema, modules);
      const { oldIds } = await seed(t, open - 3, 3);
      // Today's thought back: the one that has waited longest, which on a
      // big account is off the page and fetched by hand.
      const returned = oldIds[oldIds.length - 1];
      await t.run((ctx) =>
        ctx.db.insert("resurfacings", { userId: A, thoughtId: returned, date: DATE }),
      );

      const tailBefore = await measure(t, tail);
      const captured = await as(t, A).mutation(api.thoughts.capture, {
        text: textOf(open),
      });
      const before = await measure(t, whole);
      const after = await measure(t, head);
      const tailAfter = await measure(t, tail);

      // The capture is in the head, and the tail's answer is the one it
      // gave before the capture, byte for byte.
      expect(after.value.thoughts[0]._id).toBe(captured);
      expect(after.value.thoughts).toHaveLength(4);
      expect(after.docs).toBe(4);
      expect(tailAfter.json).toBe(tailBefore.json);
      expect(ids(tailAfter.value.thoughts)).not.toContain(captured);
      // Together they are the whole query's rows, in its order.
      const wholeRows = before.value.thoughts;
      const joined = [...after.value.thoughts, ...tailAfter.value.thoughts];
      if (open + 1 <= LIMIT) expect(joined).toEqual(wholeRows);
      expect(new Set(ids(joined)).size).toBe(joined.length);
      expect(tailAfter.value.resurfacedId).toBe(returned);
      expect(before.value.resurfacedId).toBe(returned);

      report.push({
        "open thoughts": open,
        "before: docs read": before.docs,
        "before: bytes": before.bytes,
        "after: docs read": after.docs,
        "after: bytes": after.bytes,
        "bytes ratio": Number((before.bytes / after.bytes).toFixed(1)),
        "before: s at 50 KB/s": Number((before.bytes / 50_000).toFixed(3)),
        "after: s at 50 KB/s": Number((after.bytes / 50_000).toFixed(3)),
        "before: parse+stringify ms": Number(parseAndStringifyMs(before.json).toFixed(3)),
        "after: parse+stringify ms": Number(parseAndStringifyMs(after.json).toFixed(3)),
        "tail (not re-sent): docs": tailAfter.docs,
        "tail (not re-sent): bytes": tailAfter.bytes,
      });
    }
    console.log(
      "one capture, 3 thoughts already captured today\n" +
        report.map((row) => JSON.stringify(row)).join("\n"),
    );
  }, 120_000);

  it("answers exactly as before when called without the new arguments", async () => {
    const t = convexTest(schema, modules);
    const { oldIds, todayIds } = await seed(t, 6, 2);
    await t.run((ctx) =>
      ctx.db.insert("resurfacings", { userId: A, thoughtId: oldIds[5], date: DATE }),
    );
    const { value, docs } = await measure(t, whole);
    expect(ids(value.thoughts)).toEqual([...todayIds].reverse().concat(oldIds));
    expect(value.resurfacedId).toBe(oldIds[5]);
    expect(Object.keys(value.thoughts[0]).sort()).toEqual(["_id", "createdAt", "preview"]);
    // 8 thoughts and the day's resurfacing row.
    expect(docs).toBe(9);
    expect((await measure(t, { date: "2026-11-01" })).value.resurfacedId).toBeNull();
  });

  it("caps the tail on a huge account and still carries today's thought", async () => {
    const t = convexTest(schema, modules);
    const { oldIds } = await seed(t, 5_000, 3);
    const returned = oldIds[4_999];
    await t.run((ctx) =>
      ctx.db.insert("resurfacings", { userId: A, thoughtId: returned, date: DATE }),
    );
    const tailAnswer = await measure(t, tail);
    // The newest 500 from before today, then the returned thought by hand.
    expect(ids(tailAnswer.value.thoughts)).toEqual([...oldIds.slice(0, LIMIT), returned]);
    expect(tailAnswer.value.resurfacedId).toBe(returned);
    // 500 rows, the resurfacing row, the pinned thought.
    expect(tailAnswer.docs).toBe(LIMIT + 2);
    const headAnswer = await measure(t, head);
    expect(headAnswer.value.thoughts).toHaveLength(3);
    expect(headAnswer.docs).toBe(3);
  }, 120_000);

  it("caps the head with the same limit", async () => {
    const t = convexTest(schema, modules);
    await t.run(async (ctx) => {
      for (let i = 0; i < LIMIT + 20; i++)
        await ctx.db.insert("thoughts", {
          userId: A,
          text: `today ${i}`,
          createdAt: DAY_START + i * 1_000,
          status: "open",
        });
    });
    const headAnswer = await measure(t, head);
    expect(headAnswer.value.thoughts).toHaveLength(LIMIT);
    expect(headAnswer.docs).toBe(LIMIT);
    expect(headAnswer.value.thoughts[0].preview).toBe(`today ${LIMIT + 19}`);
  });

  it("puts a capture queued offline since yesterday in the tail, once", async () => {
    const t = convexTest(schema, modules);
    await seed(t, 10, 3);
    const headBefore = await measure(t, head);
    const queued = await as(t, A).mutation(api.thoughts.capture, {
      text: "had on the train, sent this afternoon",
      clientId: "6F9619FF-8B86-D011-B42D-00C04FC964FF",
      createdAt: DAY_START - 5 * HOUR,
    });
    const headAfter = await measure(t, head);
    const tailAfter = await measure(t, tail);
    expect(headAfter.json).toBe(headBefore.json);
    expect(ids(tailAfter.value.thoughts).filter((id) => id === queued)).toHaveLength(1);
    const joined = [...headAfter.value.thoughts, ...tailAfter.value.thoughts];
    expect(joined).toEqual((await measure(t, whole)).value.thoughts);
    expect(joined.filter((row) => row._id === queued)).toHaveLength(1);
  });

  it("puts a thought captured exactly at the cut in the head only", async () => {
    const t = convexTest(schema, modules);
    const [justBefore, atCut] = await t.run(async (ctx) => [
      await ctx.db.insert("thoughts", {
        userId: A,
        text: "23:59:59.999",
        createdAt: DAY_START - 1,
        status: "open",
      }),
      await ctx.db.insert("thoughts", {
        userId: A,
        text: "00:00:00.000",
        createdAt: DAY_START,
        status: "open",
      }),
    ]);
    expect(ids((await measure(t, head)).value.thoughts)).toEqual([atCut]);
    expect(ids((await measure(t, tail)).value.thoughts)).toEqual([justBefore]);
  });

  it("re-cuts at the next midnight without losing or repeating a row", async () => {
    const t = convexTest(schema, modules);
    const { oldIds, todayIds } = await seed(t, 5, 3);
    const tomorrow = { date: "2026-11-03", cut: DAY_START + DAY };
    const nextHead = await measure(t, { date: tomorrow.date, since: tomorrow.cut });
    const nextTail = await measure(t, { date: tomorrow.date, before: tomorrow.cut });
    expect(nextHead.value.thoughts).toEqual([]);
    expect(ids(nextTail.value.thoughts)).toEqual([...todayIds].reverse().concat(oldIds));
  });

  it("keeps the head off the resurfacings table", async () => {
    const t = convexTest(schema, modules);
    // Returned today, though captured today: only a client whose midnight
    // is days off can see this, and it is the one way a returned thought
    // could sit in the head.
    const { todayIds } = await seed(t, 4, 2);
    await t.run((ctx) =>
      ctx.db.insert("resurfacings", { userId: A, thoughtId: todayIds[0], date: DATE }),
    );
    const headAnswer = await measure(t, head);
    expect(headAnswer.value.resurfacedId).toBeNull();
    // Two thoughts and nothing else: no resurfacing row was read.
    expect(headAnswer.docs).toBe(2);
    // The tail names it without carrying a second copy of the head's row.
    const tailAnswer = await measure(t, tail);
    expect(tailAnswer.value.resurfacedId).toBe(todayIds[0]);
    expect(ids(tailAnswer.value.thoughts)).not.toContain(todayIds[0]);
    expect(tailAnswer.value.thoughts).toHaveLength(4);
  });

  it("pins a returned thought the head has cut off: carried by the tail, once", async () => {
    const t = convexTest(schema, modules);
    // A client whose midnight is far in the past: more than a page of
    // thoughts after its cut, and the day's returned thought among them.
    const { oldIds } = await seed(t, 5, 0);
    const after = await t.run(async (ctx) => {
      const made: Id<"thoughts">[] = [];
      for (let i = 0; i < LIMIT + 20; i++)
        made.push(
          await ctx.db.insert("thoughts", {
            userId: A,
            text: `after the cut ${i}`,
            createdAt: DAY_START + i * 1_000,
            status: "open",
          }),
        );
      return made;
    });
    const joinedFor = async (returned: Id<"thoughts">) => {
      await t.run(async (ctx) => {
        for (const row of await ctx.db.query("resurfacings").collect())
          await ctx.db.delete(row._id);
        await ctx.db.insert("resurfacings", { userId: A, thoughtId: returned, date: DATE });
      });
      const headAnswer = await measure(t, head);
      const tailAnswer = await measure(t, tail);
      expect(tailAnswer.value.resurfacedId).toBe(returned);
      const joined = [...headAnswer.value.thoughts, ...tailAnswer.value.thoughts];
      expect(new Set(ids(joined)).size).toBe(joined.length);
      expect(ids(joined).filter((id) => id === returned)).toHaveLength(1);
      return { headAnswer, tailAnswer };
    };

    // Oldest after the cut: off the head's page of 500, so the tail has it.
    const cutOff = await joinedFor(after[0]);
    expect(ids(cutOff.headAnswer.value.thoughts)).not.toContain(after[0]);
    expect(ids(cutOff.tailAnswer.value.thoughts)).toEqual([...oldIds, after[0]]);
    // Newest after the cut: on the head's page, so the tail leaves it there.
    const onPage = await joinedFor(after[LIMIT + 19]);
    expect(ids(onPage.headAnswer.value.thoughts)).toContain(after[LIMIT + 19]);
    expect(ids(onPage.tailAnswer.value.thoughts)).toEqual(oldIds);
  });

  it("leaves resting thoughts and other people's out of both halves", async () => {
    const t = convexTest(schema, modules);
    const { oldIds, todayIds } = await seed(t, 3, 2);
    await seed(t, 3, 2, B);
    await as(t, A).mutation(api.thoughts.rest, { thoughtId: oldIds[0] });
    await as(t, A).mutation(api.thoughts.rest, { thoughtId: todayIds[0] });
    expect(ids((await measure(t, head)).value.thoughts)).toEqual([todayIds[1]]);
    expect(ids((await measure(t, tail)).value.thoughts)).toEqual(oldIds.slice(1));
    const signedOut = await t.query(api.thoughts.collection, head);
    expect(signedOut).toEqual({ thoughts: [], resurfacedId: null });
  });

  it("refuses both cuts at once, and a cut that isn't a time", async () => {
    const t = convexTest(schema, modules);
    const query = (args: Args) => as(t, A).query(api.thoughts.collection, args);
    await expect(query({ date: DATE, since: 1, before: 2 })).rejects.toThrow();
    await expect(query({ date: DATE, since: Number.NaN })).rejects.toThrow();
    await expect(query({ date: DATE, before: Number.POSITIVE_INFINITY })).rejects.toThrow();
  });
});
