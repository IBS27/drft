import type { api } from "@drft/backend/convex/_generated/api";
import type { FunctionReturnType } from "convex/server";
import type { GroupJob } from "./cluster";
import type { LayoutLink } from "./geometry";
import { shape } from "./measure";

type GraphPage = FunctionReturnType<typeof api.thoughts.connectionGraph>;
export type GraphThought = GraphPage["page"][number];

// What a map is made of, before any of it is laid out: its lines, and each
// group as the job of laying it out.
export type GroupPlan = { jobs: GroupJob[]; links: LayoutLink[] };

// The map is of what echoes what: thoughts with no echo yet stay off it
// (each one's page still says so) rather than floating as stray dots. The
// rest fall into groups — thoughts linked to one another, directly or
// through others — each laid out on its own.
export function planGroups(
  thoughts: GraphThought[],
  returnedId: string | null,
): GroupPlan {
  const allIds = new Set<string>();
  for (let i = 0; i < thoughts.length; i += 1) allIds.add(thoughts[i]._id);
  const degree = new Map<string, number>();
  const links: LayoutLink[] = [];
  const seen = new Set<string>();
  const root = new Map<string, string>();
  const find = (id: string): string => {
    let cur = id;
    let parent = root.get(cur) ?? cur;
    while (parent !== cur) {
      cur = parent;
      parent = root.get(cur) ?? cur;
    }
    let walk = id;
    while (walk !== cur) {
      const next = root.get(walk) ?? cur;
      root.set(walk, cur);
      walk = next;
    }
    return cur;
  };
  for (let i = 0; i < thoughts.length; i += 1) {
    const thought = thoughts[i];
    const fromId = thought._id;
    const conns = thought.connections;
    for (let j = 0; j < conns.length; j += 1) {
      const connection = conns[j];
      const toId = connection.toId;
      if (toId === fromId || !allIds.has(toId)) continue;
      const key = fromId < toId ? `${fromId}:${toId}` : `${toId}:${fromId}`;
      if (seen.has(key)) continue;
      seen.add(key);
      links.push({
        id: connection._id,
        source: fromId,
        target: toId,
        sourceId: fromId,
        targetId: toId,
      });
      degree.set(fromId, (degree.get(fromId) ?? 0) + 1);
      degree.set(toId, (degree.get(toId) ?? 0) + 1);
      root.set(find(fromId), find(toId));
    }
  }
  const members = new Map<string, GraphThought[]>();
  for (let i = 0; i < thoughts.length; i += 1) {
    const thought = thoughts[i];
    if (!degree.has(thought._id)) continue;
    const top = find(thought._id);
    let bucket = members.get(top);
    if (!bucket) {
      bucket = [];
      members.set(top, bucket);
    }
    bucket.push(thought);
  }
  // Bucket links by component root in O(E) instead of O(G * E).
  const linksByRoot = new Map<string, LayoutLink[]>();
  for (let i = 0; i < links.length; i += 1) {
    const link = links[i];
    const top = find(link.sourceId);
    let bucket = linksByRoot.get(top);
    if (!bucket) {
      bucket = [];
      linksByRoot.set(top, bucket);
    }
    bucket.push(link);
  }
  const jobs: GroupJob[] = [];
  for (const [top, group] of members) {
    const own = linksByRoot.get(top) ?? [];
    const today = returnedId !== null && group.some((t) => t._id === returnedId) ? returnedId : null;
    const shapes = group.map((thought) =>
      shape(thought.text, degree.get(thought._id) ?? 0, thought._id === today),
    );
    // What the group holds, and how wide its names measured: a layout kept
    // under this is never shown for names that have since come out another
    // size (a font that failed to load, or a new cut of it).
    const key = JSON.stringify([
      group.map((thought) => [thought._id, thought.text]),
      own.map((link) => link.id),
      today,
      shapes.map((s) => s.w),
    ]);
    jobs.push({ key, ids: group.map((thought) => thought._id), links: own, shapes });
  }
  return { jobs, links };
}
