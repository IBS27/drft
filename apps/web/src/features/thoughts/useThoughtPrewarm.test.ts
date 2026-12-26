import type { Id } from "@drft/backend/convex/_generated/dataModel";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { HOVER_REST_MS, prewarmThought } from "./useThoughtPrewarm";

const mouse = { pointerType: "mouse" };
const id = (name: string) => name as Id<"thoughts">;
let prewarmQuery: ReturnType<typeof vi.fn>;
let convex: Parameters<typeof prewarmThought>[0];

beforeEach(() => {
  vi.useFakeTimers();
  prewarmQuery = vi.fn();
  convex = { prewarmQuery };
});
afterEach(() => {
  vi.runAllTimers(); // leaves no hover pending for the next test
  vi.useRealTimers();
});

test("a mouse sweep over 30 rows prewarms only the row it ends on", () => {
  for (let i = 0; i < 30; i++) {
    prewarmThought(convex, id(`sweep-${i}`), mouse);
    vi.advanceTimersByTime(15);
  }
  vi.advanceTimersByTime(1_000);
  // view + notes for the last row; 60 before hover intent.
  expect(prewarmQuery).toHaveBeenCalledTimes(2);
  expect(prewarmQuery.mock.calls[0][0].args.thoughtId).toBe("sweep-29");
});

test("a mouse resting on a row prewarms it", () => {
  prewarmThought(convex, id("rest"), mouse);
  vi.advanceTimersByTime(HOVER_REST_MS - 1);
  expect(prewarmQuery).not.toHaveBeenCalled();
  vi.advanceTimersByTime(1);
  expect(prewarmQuery).toHaveBeenCalledTimes(2);
});

test("press, focus and touch prewarm at once", () => {
  prewarmThought(convex, id("press"), mouse);
  prewarmThought(convex, id("press")); // pointerdown on the hovered row
  expect(prewarmQuery).toHaveBeenCalledTimes(2);
  prewarmThought(convex, id("touch"), { pointerType: "touch" });
  expect(prewarmQuery).toHaveBeenCalledTimes(4);
  // The press absorbed the pending hover: nothing more fires later.
  vi.advanceTimersByTime(1_000);
  expect(prewarmQuery).toHaveBeenCalledTimes(4);
});
