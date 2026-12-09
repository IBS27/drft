import { describe, expect, it } from "vitest";
import { localInstant } from "../convex/selection";

describe("localInstant", () => {
  it("handles DST transitions and non-whole-hour offsets", () => {
    // 08:30 in New York on 31 July (EDT, UTC-4) is 12:30 UTC.
    expect(localInstant("America/New_York", "2026-07-31", 8 * 60 + 30)).toBe(
      Date.UTC(2026, 6, 31, 12, 30),
    );
    expect(localInstant("Asia/Kolkata", "2026-07-31", 0)).toBe(
      Date.UTC(2026, 6, 30, 18, 30),
    );

    // 1 Nov 2026, New York falls back: 01:30 happens twice; the first counts.
    expect(localInstant("America/New_York", "2026-11-01", 90)).toBe(
      Date.UTC(2026, 10, 1, 5, 30),
    );
    expect(localInstant("America/New_York", "2026-11-01", 8 * 60)).toBe(
      Date.UTC(2026, 10, 1, 13, 0),
    );

    // 8 Mar 2026, New York springs forward: 02:30 is skipped -> early, never late.
    const skipped = localInstant("America/New_York", "2026-03-08", 2 * 60 + 30);
    expect(skipped).toBeLessThanOrEqual(Date.UTC(2026, 2, 8, 7, 0));
    expect(skipped).toBeGreaterThanOrEqual(Date.UTC(2026, 2, 8, 6, 0));
  });
});
