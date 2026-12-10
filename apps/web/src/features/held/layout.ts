import type { api } from "@drft/backend/convex/_generated/api";
import type { FunctionReturnType } from "convex/server";

export type HeldCard = FunctionReturnType<typeof api.thoughts.held>[number];

export type HeldMode = "recent" | "together";

// Reusable flat scratch buffers (zero typed-array or per-component allocations).
let nodeCap = 0;
let edgeCap = 0;
let seenStamp = new Int32Array(0);
let placedStamp = new Int32Array(0);
let inFrontierStamp = new Int32Array(0);
let queue = new Int32Array(0);
let members = new Int32Array(0);
let frontier = new Int32Array(0);
let adjStart = new Int32Array(0);
let adjTo = new Int32Array(0);
let adjScore = new Float64Array(0);
let maxScore = new Float64Array(0);
let heldAtArr = new Float64Array(0);
let bfsRank = new Int32Array(0);
let stampCounter = 0;

function ensureHeldScratch(n: number, eCap: number) {
  if (n > nodeCap) {
    nodeCap = Math.max(256, n * 2);
    seenStamp = new Int32Array(nodeCap);
    placedStamp = new Int32Array(nodeCap);
    inFrontierStamp = new Int32Array(nodeCap);
    queue = new Int32Array(nodeCap);
    members = new Int32Array(nodeCap);
    frontier = new Int32Array(nodeCap);
    adjStart = new Int32Array(nodeCap + 1);
    maxScore = new Float64Array(nodeCap);
    heldAtArr = new Float64Array(nodeCap);
    bfsRank = new Int32Array(nodeCap);
  }
  if (eCap > edgeCap) {
    edgeCap = Math.max(512, eCap * 2);
    adjTo = new Int32Array(edgeCap);
    adjScore = new Float64Array(edgeCap);
  }
}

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

  let totalRawEdges = 0;
  for (let i = 0; i < n; i += 1) totalRawEdges += cards[i].links.length;
  ensureHeldScratch(n, totalRawEdges);

  const indexById = new Map<string, number>();
  for (let i = 0; i < n; i += 1) {
    const c = cards[i];
    indexById.set(c._id, i);
    heldAtArr[i] = c.heldAt;
  }

  // Flat CSR adjacency list (0 intermediate JS arrays).
  let edgeCursor = 0;
  for (let i = 0; i < n; i += 1) {
    adjStart[i] = edgeCursor;
    const links = cards[i].links;
    const len = links.length;
    for (let k = 0; k < len; k += 1) {
      const link = links[k];
      const otherIdx = indexById.get(link.otherId);
      if (otherIdx !== undefined) {
        adjTo[edgeCursor] = otherIdx;
        adjScore[edgeCursor] = link.score;
        edgeCursor += 1;
      }
    }
  }
  adjStart[n] = edgeCursor;

  stampCounter += 1;
  const runStamp = stampCounter;
  const groups: HeldCard[][] = [];
  const loose: HeldCard[] = [];

  for (let start = 0; start < n; start += 1) {
    if (seenStamp[start] === runStamp) continue;
    // Fast-path isolated card (0 valid neighbors -> loose immediately without BFS)
    if (adjStart[start] === adjStart[start + 1]) {
      seenStamp[start] = runStamp;
      loose.push(cards[start]);
      continue;
    }

    let head = 0;
    let tail = 0;
    queue[tail++] = start;
    seenStamp[start] = runStamp;
    let mCount = 0;
    while (head < tail) {
      const idx = queue[head++];
      bfsRank[idx] = mCount;
      members[mCount++] = idx;
      const eStart = adjStart[idx];
      const eEnd = adjStart[idx + 1];
      for (let e = eStart; e < eEnd; e += 1) {
        const other = adjTo[e];
        if (seenStamp[other] !== runStamp) {
          seenStamp[other] = runStamp;
          queue[tail++] = other;
        }
      }
    }
    if (mCount === 1) {
      loose.push(cards[start]);
      continue;
    }
    if (mCount === 2) {
      groups.push([cards[start], cards[members[1]]]);
      continue;
    }

    // Active-frontier Prim ordering: only inspects neighbors of placed cards
    // (O(E + M*F) instead of O(M²)), breaking ties by heldAt descending.
    stampCounter += 1;
    const compStamp = stampCounter;
    const ordered: HeldCard[] = new Array(mCount);
    let orderedCount = 0;
    ordered[orderedCount++] = cards[start];
    placedStamp[start] = compStamp;

    let frontierLen = 0;
    {
      const eStart = adjStart[start];
      const eEnd = adjStart[start + 1];
      for (let e = eStart; e < eEnd; e += 1) {
        const nb = adjTo[e];
        if (placedStamp[nb] === compStamp) continue;
        const sc = adjScore[e];
        if (inFrontierStamp[nb] !== compStamp) {
          inFrontierStamp[nb] = compStamp;
          maxScore[nb] = sc;
          frontier[frontierLen++] = nb;
        } else if (sc > maxScore[nb]) {
          maxScore[nb] = sc;
        }
      }
    }

    while (orderedCount < mCount) {
      let bestPos = -1;
      let bestIdx = -1;
      let bestScore = -1;
      let bestHeldAt = -Infinity;
      let bestRank = Infinity;
      for (let f = 0; f < frontierLen; f += 1) {
        const idx = frontier[f];
        const sc = maxScore[idx];
        const ha = heldAtArr[idx];
        const rk = bfsRank[idx];
        if (
          sc > bestScore ||
          (sc === bestScore && (ha > bestHeldAt || (ha === bestHeldAt && rk < bestRank)))
        ) {
          bestScore = sc;
          bestHeldAt = ha;
          bestRank = rk;
          bestIdx = idx;
          bestPos = f;
        }
      }
      if (bestIdx === -1) {
        // Disconnected fallback (shouldn't happen in a connected component)
        for (let i = 0; i < mCount; i += 1) {
          const idx = members[i];
          if (placedStamp[idx] !== compStamp) {
            bestIdx = idx;
            break;
          }
        }
        if (bestIdx === -1) break;
      } else {
        // Swap-remove from frontier in O(1)
        frontierLen -= 1;
        frontier[bestPos] = frontier[frontierLen];
      }

      ordered[orderedCount++] = cards[bestIdx];
      placedStamp[bestIdx] = compStamp;

      const eStart = adjStart[bestIdx];
      const eEnd = adjStart[bestIdx + 1];
      for (let e = eStart; e < eEnd; e += 1) {
        const nb = adjTo[e];
        if (placedStamp[nb] === compStamp) continue;
        const sc = adjScore[e];
        if (inFrontierStamp[nb] !== compStamp) {
          inFrontierStamp[nb] = compStamp;
          maxScore[nb] = sc;
          frontier[frontierLen++] = nb;
        } else if (sc > maxScore[nb]) {
          maxScore[nb] = sc;
        }
      }
    }

    groups.push(ordered);
  }
  return { groups, loose };
}
