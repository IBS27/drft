import type { api } from "@drft/backend/convex/_generated/api";
import type { FunctionReturnType } from "convex/server";

export type HeldCard = FunctionReturnType<typeof api.thoughts.held>[number];

export type HeldMode = "recent" | "together";

// Together: held thoughts that are linked, directly or through each other,
// sit together. Groups come in the order of their most recent hold; inside
// one, each next card is the one most strongly linked to those already
// placed, so the closest echoes sit side by side. Thoughts linked to no
// other held thought share the last row.
export function groupTogether(cards: HeldCard[]): {
  groups: HeldCard[][];
  loose: HeldCard[];
} {
  const n = cards.length;
  if (n === 0) return { groups: [], loose: [] };
  const indexById = new Map<string, number>();
  for (let i = 0; i < n; i += 1) indexById.set(cards[i]._id, i);

  // Pre-resolve valid neighbor indices + scores once (eliminates repeated
  // Map lookups and intermediate .filter/.map allocations).
  const adjIdx: number[][] = new Array(n);
  const adjScore: number[][] = new Array(n);
  for (let i = 0; i < n; i += 1) {
    const links = cards[i].links;
    const idxs: number[] = [];
    const scores: number[] = [];
    for (let k = 0; k < links.length; k += 1) {
      const otherIdx = indexById.get(links[k].otherId);
      if (otherIdx !== undefined) {
        idxs.push(otherIdx);
        scores.push(links[k].score);
      }
    }
    adjIdx[i] = idxs;
    adjScore[i] = scores;
  }

  const seen = new Uint8Array(n);
  const groups: HeldCard[][] = [];
  const loose: HeldCard[] = [];
  const queue = new Int32Array(n);
  const maxScoreToPlaced = new Float64Array(n);

  for (let start = 0; start < n; start += 1) {
    if (seen[start]) continue;
    let head = 0;
    let tail = 0;
    queue[tail++] = start;
    seen[start] = 1;
    const memberIdxs: number[] = [];
    while (head < tail) {
      const idx = queue[head++];
      memberIdxs.push(idx);
      const neighbors = adjIdx[idx];
      for (let k = 0; k < neighbors.length; k += 1) {
        const other = neighbors[k];
        if (!seen[other]) {
          seen[other] = 1;
          queue[tail++] = other;
        }
      }
    }
    if (memberIdxs.length === 1) {
      loose.push(cards[start]);
      continue;
    }

    memberIdxs.sort((a, b) => cards[b].heldAt - cards[a].heldAt);
    const ordered: HeldCard[] = [cards[start]];
    const placed = new Uint8Array(n);
    placed[start] = 1;
    for (let i = 0; i < memberIdxs.length; i += 1) {
      maxScoreToPlaced[memberIdxs[i]] = 0;
    }
    // Seed scores from `start`
    {
      const neighbors = adjIdx[start];
      const scores = adjScore[start];
      for (let k = 0; k < neighbors.length; k += 1) {
        const nb = neighbors[k];
        if (scores[k] > maxScoreToPlaced[nb]) maxScoreToPlaced[nb] = scores[k];
      }
    }

    while (ordered.length < memberIdxs.length) {
      let bestIdx = -1;
      let bestScore = -1;
      for (let i = 0; i < memberIdxs.length; i += 1) {
        const idx = memberIdxs[i];
        if (placed[idx]) continue;
        const score = maxScoreToPlaced[idx];
        // `memberIdxs` is sorted by heldAt desc, so a strict `>` keeps newer hold first.
        if (score > bestScore) {
          bestIdx = idx;
          bestScore = score;
        }
      }
      if (bestIdx === -1) break;
      ordered.push(cards[bestIdx]);
      placed[bestIdx] = 1;
      const neighbors = adjIdx[bestIdx];
      const scores = adjScore[bestIdx];
      for (let k = 0; k < neighbors.length; k += 1) {
        const nb = neighbors[k];
        if (!placed[nb] && scores[k] > maxScoreToPlaced[nb]) {
          maxScoreToPlaced[nb] = scores[k];
        }
      }
    }
    groups.push(ordered);
  }
  return { groups, loose };
}
