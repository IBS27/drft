// @vitest-environment edge-runtime
import { convexTest } from "convex-test";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { api } from "../convex/_generated/api";
import schema from "../convex/schema";
import { HOUR, modules } from "./helpers";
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
});
