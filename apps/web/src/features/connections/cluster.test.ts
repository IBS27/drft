import { describe, expect, it } from "vitest";
import { layoutGroup, type Group, type GroupJob } from "./cluster";
import type { LayoutLink } from "./geometry";

const line = (from: number, to: number): LayoutLink => ({
  id: `${from}-${to}`,
  source: `t${from}`,
  target: `t${to}`,
  sourceId: `t${from}`,
  targetId: `t${to}`,
});

const voice = { size: 13.5, weight: 400, leading: 18 };

// A group of `count` thoughts, each linked to one or two before it.
function groupOf(count: number): GroupJob {
  const links: LayoutLink[] = [];
  for (let i = 1; i < count; i += 1) {
    links.push(line(i, Math.floor(i * 0.7)));
    if (i % 3 === 0) links.push(line(i, Math.floor(i * 0.3)));
  }
  return {
    key: "",
    ids: Array.from({ length: count }, (_, i) => `t${i}`),
    links,
    shapes: Array.from({ length: count }, (_, i) => ({
      r: 4,
      lines: ["a name"],
      w: 60 + ((i * 37) % 130),
      h: 18,
      voice,
    })),
  };
}

const without = (job: GroupJob, id: string) => ({ ...job, links: job.links.filter((l) => l.id !== id) });

// Where every dot sits, measured from the first one.
function spots(group: Group): Map<string, string> {
  const [{ nodes }] = group.forms;
  const [{ x: x0 = 0, y: y0 = 0 }] = nodes;
  return new Map(nodes.map(({ id, x = 0, y = 0 }) => [id, `${(x - x0).toFixed(3)},${(y - y0).toFixed(3)}`]));
}

describe("layoutGroup, near a layout it already has", () => {
  const job = groupOf(120);
  const whole = layoutGroup(job);

  it("places new thoughts by the ones they echo and moves no other dot", () => {
    const grown = layoutGroup({ ...groupOf(122), near: whole });
    const after = spots(grown);
    for (const [id, spot] of spots(whole)) expect(after.get(id)).toBe(spot);

    const [{ nodes, w, h }] = grown.forms;
    const at = new Map(nodes.map((node) => [node.id, node]));
    for (const [id, echo] of [["t120", "t84"], ["t121", "t84"]]) {
      const [a, b] = [at.get(id), at.get(echo)];
      expect(Math.hypot((a?.x ?? NaN) - (b?.x ?? 0), (a?.y ?? NaN) - (b?.y ?? 0))).toBeLessThan(Math.hypot(w, h) / 2);
    }
  });

  it("keeps every dot when a line is dismissed, and when it comes back", () => {
    const dismissed = layoutGroup({ ...without(job, "30-9"), near: whole });
    expect(spots(dismissed)).toEqual(spots(whole));
    expect(spots(layoutGroup({ ...job, near: dismissed }))).toEqual(spots(whole));
  });

  it("is laid out whole once 3% has changed, however slowly", () => {
    let near = whole;
    const changes = [];
    for (let count = 121; count <= 125; count += 1) {
      near = layoutGroup({ ...groupOf(count), near });
      changes.push(near.changes);
    }
    expect(changes).toEqual([1, 2, 3, 0, 1]);
    expect(layoutGroup({ ...groupOf(124), near: whole })).toEqual(layoutGroup(groupOf(124)));
  });

  it("is laid out whole for a new line between thoughts already placed, and when small", () => {
    const linked = { ...job, links: [...job.links, line(119, 2)] };
    expect(layoutGroup({ ...linked, near: whole })).toEqual(layoutGroup(linked));

    const small = groupOf(60);
    expect(layoutGroup({ ...small, near: layoutGroup(groupOf(59)) })).toEqual(layoutGroup(small));
  });
});
