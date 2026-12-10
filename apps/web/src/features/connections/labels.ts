import { HALO, LABEL_GAP, type LayoutNode, type ViewTransform } from "./geometry";

type PreparedNodes = {
  count: number;
  ids: string[];
  idToIdx: Map<string, number>;
  rawX: Float64Array;
  rawY: Float64Array;
  rawR: Float64Array;
  rawW: Float64Array;
  rawH: Float64Array;
  // Cached priority order (degree desc, createdAt desc) for the last seen maps.
  lastDegree: Map<string, number> | null;
  lastCreatedAt: Map<string, number> | null;
  priorityOrder: Int32Array;
  // Scale-only resting-label cache (when first=[] and among=undefined,
  // placement depends solely on scale and is pan-invariant).
  lastRestingScale: number;
  lastRestingResult: Set<string> | null;
};

const preparedCache = new WeakMap<LayoutNode[], PreparedNodes>();

// Module-level reusable scratch buffers (zero typed-array allocations per call).
let scratchCap = 0;
let scaledX = new Float64Array(0);
let scaledY = new Float64Array(0);
let dotRad = new Float64Array(0);
let placedX0 = new Float64Array(0);
let placedY0 = new Float64Array(0);
let placedX1 = new Float64Array(0);
let placedY1 = new Float64Array(0);
let firstStamp = new Int32Array(0);
let currentStamp = 0;

// Y-strip spatial hash for both placed labels AND dots (32px rows, O(1) lookup).
const STRIP_SHIFT = 5;
const STRIP_MASK = 127;
const labelHead = new Int32Array(128);
const labelStamp = new Int32Array(128);
const dotHead = new Int32Array(128);
const dotStamp = new Int32Array(128);
let labelNext = new Int32Array(0);
let labelIdx = new Int32Array(0);
let dotNext = new Int32Array(0);
let dotIdx = new Int32Array(0);
let linkCap = 0;

function ensureLabelScratch(count: number) {
  if (count > scratchCap) {
    scratchCap = Math.max(256, count * 2);
    scaledX = new Float64Array(scratchCap);
    scaledY = new Float64Array(scratchCap);
    dotRad = new Float64Array(scratchCap);
    placedX0 = new Float64Array(scratchCap);
    placedY0 = new Float64Array(scratchCap);
    placedX1 = new Float64Array(scratchCap);
    placedY1 = new Float64Array(scratchCap);
    firstStamp = new Int32Array(scratchCap);
  }
  const neededLinks = count * 4;
  if (neededLinks > linkCap) {
    linkCap = Math.max(1024, neededLinks * 2);
    labelNext = new Int32Array(linkCap);
    labelIdx = new Int32Array(linkCap);
    dotNext = new Int32Array(linkCap);
    dotIdx = new Int32Array(linkCap);
  }
}

function prepareNodes(
  nodes: LayoutNode[],
  degree: Map<string, number>,
  createdAt: Map<string, number>,
): PreparedNodes {
  let prep = preparedCache.get(nodes);
  const count = nodes.length;
  if (!prep || prep.count !== count) {
    const ids: string[] = new Array(count);
    const idToIdx = new Map<string, number>();
    const rawX = new Float64Array(count);
    const rawY = new Float64Array(count);
    const rawR = new Float64Array(count);
    const rawW = new Float64Array(count);
    const rawH = new Float64Array(count);

    for (let i = 0; i < count; i += 1) {
      const n = nodes[i];
      ids[i] = n.id;
      idToIdx.set(n.id, i);
      rawX[i] = n.x ?? 0;
      rawY[i] = n.y ?? 0;
      rawR[i] = n.r;
      rawW[i] = n.w;
      rawH[i] = n.h;
    }

    prep = {
      count,
      ids,
      idToIdx,
      rawX,
      rawY,
      rawR,
      rawW,
      rawH,
      lastDegree: null,
      lastCreatedAt: null,
      priorityOrder: new Int32Array(count),
      lastRestingScale: Number.NaN,
      lastRestingResult: null,
    };
    preparedCache.set(nodes, prep);
  }

  if (prep.lastDegree !== degree || prep.lastCreatedAt !== createdAt) {
    const degArr = new Int32Array(count);
    const tsArr = new Float64Array(count);
    const order = prep.priorityOrder;
    const ids = prep.ids;
    for (let i = 0; i < count; i += 1) {
      const id = ids[i];
      degArr[i] = degree.get(id) ?? 0;
      tsArr[i] = createdAt.get(id) ?? 0;
      order[i] = i;
    }
    order.sort((a, b) => degArr[b] - degArr[a] || tsArr[b] - tsArr[a]);
    prep.lastDegree = degree;
    prep.lastCreatedAt = createdAt;
    prep.lastRestingScale = Number.NaN;
    prep.lastRestingResult = null;
  }

  return prep;
}

// Which names show at this zoom. At the fitted view every name has room;
// zoomed out, they're named in turn — the thought in hand and its
// neighbours, today's, then the most connected, then the newest — each only
// where it keeps clear of the names already placed and of every dot.
//
// Relative overlaps depend only on `scale` (not pan translation `x`/`y`),
// so callers can memoize solely on `scale` and skip re-running during pans.
export function placeLabels({
  nodes,
  degree,
  createdAt,
  view,
  first,
  among,
}: {
  nodes: LayoutNode[];
  degree: Map<string, number>;
  // When each thought was captured, by id.
  createdAt: Map<string, number>;
  view: Pick<ViewTransform, "scale">;
  first: string[];
  among?: Set<string>;
}): Set<string> {
  const count = nodes.length;
  if (count === 0) return new Set();

  const prep = prepareNodes(nodes, degree, createdAt);
  const scale = view.scale;
  const isResting = first.length === 0 && among === undefined;
  if (isResting && prep.lastRestingScale === scale && prep.lastRestingResult !== null) {
    return prep.lastRestingResult;
  }

  ensureLabelScratch(count);

  const halo = HALO * 0.5;
  const { ids, idToIdx, rawX, rawY, rawR, rawW, rawH, priorityOrder } = prep;

  currentStamp += 1;
  const stamp = currentStamp;

  // Populate scaled dot positions and insert dots into 32px Y-strips (O(N)).
  let dotLinkCursor = 0;
  for (let i = 0; i < count; i += 1) {
    const sx = rawX[i] * scale;
    const sy = rawY[i] * scale;
    const dr = rawR[i] + 2;
    scaledX[i] = sx;
    scaledY[i] = sy;
    dotRad[i] = dr;
    const s0 = Math.floor(sy - dr) >> STRIP_SHIFT;
    const s1 = Math.floor(sy + dr) >> STRIP_SHIFT;
    for (let s = s0; s <= s1; s += 1) {
      const b = s & STRIP_MASK;
      if (dotLinkCursor >= linkCap) break;
      const ptr = dotLinkCursor++;
      dotIdx[ptr] = i;
      dotNext[ptr] = dotStamp[b] === stamp ? dotHead[b] : -1;
      dotStamp[b] = stamp;
      dotHead[b] = ptr;
    }
  }

  let firstCount = 0;
  if (first.length > 0) {
    for (let i = 0; i < first.length; i += 1) {
      const idx = idToIdx.get(first[i]);
      if (idx !== undefined && firstStamp[idx] !== stamp) {
        firstStamp[idx] = stamp;
        firstCount += 1;
      }
    }
  }

  let placedCount = 0;
  let labelLinkCursor = 0;
  const result = new Set<string>();

  const totalPasses = firstCount > 0 ? 2 : 1;
  let forcedDone = false;

  for (let pass = 0; pass < totalPasses; pass += 1) {
    const isFirstPass = firstCount > 0 && pass === 0;
    const loopLen = isFirstPass ? first.length : count;

    for (let it = 0; it < loopLen; it += 1) {
      let idx: number;
      if (isFirstPass) {
        const mapped = idToIdx.get(first[it]);
        if (mapped === undefined) continue;
        idx = mapped;
      } else {
        idx = priorityOrder[it];
        if (firstStamp[idx] === stamp) continue;
        if (among && !among.has(ids[idx])) continue;
      }

      const force = isFirstPass && !forcedDone;
      if (isFirstPass) forcedDone = true;

      const x = scaledX[idx];
      const y = scaledY[idx];
      const lx = x + rawR[idx] + LABEL_GAP;
      const nx0 = lx - halo;
      const ny0 = y - rawH[idx] * 0.5 - halo;
      const nx1 = lx + rawW[idx] + halo;
      const ny1 = y + rawH[idx] * 0.5 + halo;

      let blocked = false;
      if (!force) {
        const s0 = Math.floor(ny0) >> STRIP_SHIFT;
        const s1 = Math.floor(ny1) >> STRIP_SHIFT;

        // 1. Check placed labels in overlapping Y-strips
        outerL: for (let s = s0; s <= s1; s += 1) {
          const b = s & STRIP_MASK;
          if (labelStamp[b] !== stamp) continue;
          let ptr = labelHead[b];
          while (ptr !== -1) {
            const p = labelIdx[ptr];
            if (nx0 < placedX1[p] && placedX0[p] < nx1 && ny0 < placedY1[p] && placedY0[p] < ny1) {
              blocked = true;
              break outerL;
            }
            ptr = labelNext[ptr];
          }
        }

        // 2. Check dots in overlapping Y-strips (O(1) per strip)
        if (!blocked) {
          outerD: for (let s = s0; s <= s1; s += 1) {
            const b = s & STRIP_MASK;
            if (dotStamp[b] !== stamp) continue;
            let ptr = dotHead[b];
            while (ptr !== -1) {
              const d = dotIdx[ptr];
              if (d !== idx && (!isFirstPass || firstStamp[d] === stamp)) {
                const dr = dotRad[d];
                const dx = scaledX[d];
                if (nx0 < dx + dr && dx - dr < nx1) {
                  const dy = scaledY[d];
                  if (ny0 < dy + dr && dy - dr < ny1) {
                    blocked = true;
                    break outerD;
                  }
                }
              }
              ptr = dotNext[ptr];
            }
          }
        }
      }

      if (!blocked || force) {
        const p = placedCount++;
        const px0 = nx0 - 2;
        const py0 = ny0 - 2;
        const px1 = nx1 + 2;
        const py1 = ny1 + 2;
        placedX0[p] = px0;
        placedY0[p] = py0;
        placedX1[p] = px1;
        placedY1[p] = py1;
        const ps0 = Math.floor(py0) >> STRIP_SHIFT;
        const ps1 = Math.floor(py1) >> STRIP_SHIFT;
        for (let s = ps0; s <= ps1; s += 1) {
          const b = s & STRIP_MASK;
          if (labelLinkCursor >= linkCap) break;
          const ptr = labelLinkCursor++;
          labelIdx[ptr] = p;
          labelNext[ptr] = labelStamp[b] === stamp ? labelHead[b] : -1;
          labelStamp[b] = stamp;
          labelHead[b] = ptr;
        }
        result.add(ids[idx]);
      }
    }
  }

  if (isResting) {
    prep.lastRestingScale = scale;
    prep.lastRestingResult = result;
  }
  return result;
}
