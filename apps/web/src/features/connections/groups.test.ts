import { afterEach, describe, expect, it, vi } from "vitest";
import type { GraphThought } from "./groups";

// A page whose font is wider in the firmer weight a returned thought is
// drawn in, except for its spaces (as Geist's are).
function stubPage() {
  const context = {
    font: "",
    measureText(text: string) {
      const firm = this.font.startsWith("500");
      const spaces = text.split(" ").length - 1;
      return { width: spaces * (firm ? 3.3 : 3.4) + (text.length - spaces) * (firm ? 7.2 : 7) };
    },
  };
  vi.stubGlobal("document", {
    body: {},
    fonts: { status: "loaded" },
    createElement: () => ({ getContext: () => context }),
  });
  vi.stubGlobal("getComputedStyle", () => ({ fontFamily: "Geist" }));
  return context;
}

const thought = (id: string, text: string, toIds: string[]) =>
  ({
    _id: id,
    text,
    createdAt: 0,
    status: "active",
    connections: toIds.map((toId) => ({ _id: `${id}-${toId}`, toId })),
  }) as unknown as GraphThought;

describe("planGroups", () => {
  afterEach(() => vi.unstubAllGlobals());

  it("leaves room for each name in the weight it takes when it comes back", async () => {
    const context = stubPage();
    const { planGroups } = await import("./groups");
    const { jobs } = planGroups([
      thought("a", "slow afternoons and borrowed light on the harbour wall", ["b"]),
      thought("b", "a b c d e f", []),
    ]);

    // Whichever thought is back today, its name fits the room it was given:
    // the layout, and the key it is kept under, need not know which it is.
    for (const { lines, w } of jobs[0].shapes) {
      for (const weight of [400, 500]) {
        context.font = `${weight} 13.5px Geist`;
        for (const line of lines) expect(context.measureText(line).width).toBeLessThanOrEqual(w);
      }
    }
  });
});
