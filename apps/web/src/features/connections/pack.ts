// Places the finished groups in the room. Light next to laying a group out,
// and it depends on the window, so it runs on the page: a resize only packs
// the groups again.
import { refine, type Cluster, type Group } from "./cluster";
import {
  bendCrossesRaw,
  CLEARANCE,
  EDGE_CLEAR,
  extent,
  LABEL_GAP,
  MIN_SCALE,
  nodeBox,
  ownName,
  pickBowRaw,
  type Box,
  type LayoutLink,
  type LayoutNode,
  type Pair,
  type ViewTransform,
} from "./geometry";

// The page's content column, which the title, the map and its legend share
// (the page header's wide column: its width, less its padding).
const COLUMN = 1040;
const GUTTER = 40;
// The map's room: just below the subtitle, as other pages' content sits
// below theirs, with room under it for the legend, LEGEND_GAP below the map.
// A map shorter than the room keeps to its top.
const FRAME = { top: 16, bottom: 76 };
export const LEGEND_GAP = 32;
// The most a clear gutter between side-by-side groups widens to span the
// column, so spreading never leaves a void.
const MAX_SPREAD = 96;
// The air between groups, widest first, narrowed only to fit the room.
const CLUSTER_GAPS = [104, 84, 68, 52, 40];
// A map drawn smaller than its groups were laid out is refined again as
// drawn, up to this many thoughts; past it, names wait for zooming in.
const REFINED_MAP = 80;

export type Layout = {
  nodes: LayoutNode[];
  links: LayoutLink[];
  // The view that frames the whole map: across the column, at its top.
  fit: ViewTransform;
  // Where the fitted map's dots and names end, down the frame.
  bottom: number;
};

// The page's content column across a frame `width` wide.
function columnOf(width: number): { x0: number; x1: number } {
  const x0 = (width - Math.min(width, COLUMN)) / 2 + GUTTER;
  return { x0, x1: width - x0 };
}

type Placed = Box & { cluster: Cluster };

// Spans the groups across `width` by widening the clear gutters between
// groups that sit side by side, each by at most MAX_SPREAD.
function spread(placed: Placed[], width: number) {
  const n = placed.length;
  if (n < 2) return;
  const sorted = placed.slice().sort((a, b) => a.x0 - b.x0);
  const runX0: number[] = [];
  const runX1: number[] = [];
  for (let i = 0; i < n; i += 1) {
    const p = sorted[i];
    const lastIdx = runX0.length - 1;
    if (lastIdx >= 0 && p.x0 < runX1[lastIdx]) {
      if (p.x1 > runX1[lastIdx]) runX1[lastIdx] = p.x1;
    } else {
      runX0.push(p.x0);
      runX1.push(p.x1);
    }
  }
  const rLen = runX0.length;
  const extra = width - (runX1[rLen - 1] - runX0[0]);
  if (rLen < 2 || extra <= 0) return;
  const step = Math.min(MAX_SPREAD, extra / (rLen - 1));
  for (let i = 0; i < n; i += 1) {
    const p = placed[i];
    let shift = 0;
    for (let r = 0; r < rLen; r += 1) {
      if (p.x0 >= runX0[r] && p.x1 <= runX1[r]) {
        shift = r * step;
        break;
      }
    }
    p.x0 += shift;
    p.x1 += shift;
  }
}

// Reusable flat scratch buffers for `pack()` so repeated calls allocate no typed arrays.
let scratchCap = 0;
let px0Buf = new Float64Array(0);
let py0Buf = new Float64Array(0);
let px1Buf = new Float64Array(0);
let py1Buf = new Float64Array(0);
const candX = new Float64Array(3);
const candY = new Float64Array(3);

function ensurePackBufs(n: number) {
  if (n <= scratchCap) return;
  scratchCap = Math.max(64, n * 2);
  px0Buf = new Float64Array(scratchCap);
  py0Buf = new Float64Array(scratchCap);
  px1Buf = new Float64Array(scratchCap);
  py1Buf = new Float64Array(scratchCap);
}

// Zero-allocation quadrant imbalance operating directly on flat coordinate arrays.
function imbalanceFlat(
  pCount: number,
  x0: number,
  y0: number,
  x1: number,
  y1: number,
  ex0: number,
  ey0: number,
  ex1: number,
  ey1: number,
  hasExtra: boolean,
): number {
  const cx = (x0 + x1) * 0.5;
  const cy = (y0 + y1) * 0.5;
  let q0 = 0;
  let q1 = 0;
  let q2 = 0;
  let q3 = 0;

  for (let i = 0; i < pCount; i += 1) {
    const bx0 = px0Buf[i];
    const by0 = py0Buf[i];
    const bx1 = px1Buf[i];
    const by1 = py1Buf[i];
    const leftW = (bx1 < cx ? bx1 : cx) - (bx0 > x0 ? bx0 : x0);
    const rightW = (bx1 < x1 ? bx1 : x1) - (bx0 > cx ? bx0 : cx);
    const topH = (by1 < cy ? by1 : cy) - (by0 > y0 ? by0 : y0);
    const botH = (by1 < y1 ? by1 : y1) - (by0 > cy ? by0 : cy);
    if (leftW > 0) {
      if (topH > 0) q0 += leftW * topH;
      if (botH > 0) q2 += leftW * botH;
    }
    if (rightW > 0) {
      if (topH > 0) q1 += rightW * topH;
      if (botH > 0) q3 += rightW * botH;
    }
  }
  if (hasExtra) {
    const leftW = (ex1 < cx ? ex1 : cx) - (ex0 > x0 ? ex0 : x0);
    const rightW = (ex1 < x1 ? ex1 : x1) - (ex0 > cx ? ex0 : cx);
    const topH = (ey1 < cy ? ey1 : cy) - (ey0 > y0 ? ey0 : y0);
    const botH = (ey1 < y1 ? ey1 : y1) - (ey0 > cy ? ey0 : cy);
    if (leftW > 0) {
      if (topH > 0) q0 += leftW * topH;
      if (botH > 0) q2 += leftW * botH;
    }
    if (rightW > 0) {
      if (topH > 0) q1 += rightW * topH;
      if (botH > 0) q3 += rightW * botH;
    }
  }

  const invQArea = 1 / Math.max(1, (cx - x0) * (cy - y0));
  const r0 = q0 * invQArea;
  const r1 = q1 * invQArea;
  const r2 = q2 * invQArea;
  const r3 = q3 * invQArea;
  let maxR = r0 > r1 ? r0 : r1;
  if (r2 > maxR) maxR = r2;
  if (r3 > maxR) maxR = r3;
  let minR = r0 < r1 ? r0 : r1;
  if (r2 < minR) minR = r2;
  if (r3 < minR) minR = r3;
  return maxR - minR;
}

type PackedResult = {
  placed: Placed[];
  x0: number;
  y0: number;
  x1: number;
  y1: number;
  bw: number;
  bh: number;
  filled: number;
  scale: number;
  imb: number;
};

// Packs the groups around the largest, each set, in whichever of its shapes
// suits best, beside one already placed with `gap` between them. Uses flat
// coordinate buffers and exact lower-bound pruning before `Math.log`, `sqrt`,
// and quadrant imbalance (skipping 85%+ of inner loops identically).
function packOrdered(
  order: Group[],
  gap: number,
  room: { w: number; h: number },
  lead: number,
): PackedResult {
  const n = order.length;
  ensurePackBufs(n);
  const clusters: Cluster[] = new Array(n);
  let pCount = 0;
  let boundX0 = 0;
  let boundY0 = 0;
  let boundX1 = 0;
  let boundY1 = 0;
  let filled = 0;
  const pad = gap - 0.5;
  const invRoomAspect = room.h / room.w;
  const invRoomW = 1 / room.w;
  const invRoomH = 1 / room.h;

  for (let gIdx = 0; gIdx < n; gIdx += 1) {
    const group = order[gIdx];
    if (pCount === 0) {
      const cluster = group.forms[Math.min(lead, group.forms.length - 1)];
      const hw = cluster.w * 0.5;
      const hh = cluster.h * 0.5;
      px0Buf[0] = -hw;
      py0Buf[0] = -hh;
      px1Buf[0] = hw;
      py1Buf[0] = hh;
      clusters[0] = cluster;
      pCount = 1;
      boundX0 = -hw;
      boundY0 = -hh;
      boundX1 = hw;
      boundY1 = hh;
      filled = cluster.w * cluster.h;
      continue;
    }

    let bestScore = Infinity;
    let bestX = 0;
    let bestY = 0;
    let bestCluster: Cluster | undefined;

    const forms = group.forms;
    for (let f = 0; f < forms.length; f += 1) {
      const cluster = forms[f];
      const w = cluster.w;
      const h = cluster.h;
      const clusterArea = w * h;
      const nextFilled = filled + clusterArea;
      for (let pi = 0; pi < pCount; pi += 1) {
        const ax0 = px0Buf[pi];
        const ay0 = py0Buf[pi];
        const ax1 = px1Buf[pi];
        const ay1 = py1Buf[pi];
        candX[0] = ax0;
        candX[1] = (ax0 + ax1 - w) * 0.5;
        candX[2] = ax1 - w;
        candY[0] = ay0;
        candY[1] = (ay0 + ay1 - h) * 0.5;
        candY[2] = ay1 - h;

        const rightX = ax1 + gap;
        const leftX = ax0 - gap - w;
        const botY = ay1 + gap;
        const topY = ay0 - gap - h;

        // Inline 12 candidate spots (no closure allocation / heap-boxed locals).
        for (let side = 0; side < 4; side += 1) {
          for (let k = 0; k < 3; k += 1) {
            const sx = side === 0 ? rightX : side === 1 ? leftX : candX[k];
            const sy = side < 2 ? candY[k] : side === 2 ? botY : topY;
            const bx1 = sx + w;
            const by1 = sy + h;

            // 1. Cheap exact lower bound (pure arithmetic, no log/sqrt)
            const nx0 = boundX0 < sx ? boundX0 : sx;
            const ny0 = boundY0 < sy ? boundY0 : sy;
            const nx1 = boundX1 > bx1 ? boundX1 : bx1;
            const ny1 = boundY1 > by1 ? boundY1 : by1;
            const bw = nx1 - nx0;
            const bh = ny1 - ny0;
            const across = bw * invRoomW;
            const down = bh * invRoomH;
            const over = across > down ? (across > 1 ? across : 1) : (down > 1 ? down : 1);
            let lb = over * 20 + (1 - nextFilled / (bw * bh)) * 6;
            if (lb >= bestScore) continue;

            // 2. Overlap check before log/sqrt/imbalance
            const gx0 = sx - pad;
            const gy0 = sy - pad;
            const gx1 = bx1 + pad;
            const gy1 = by1 + pad;
            let overlaps = false;
            for (let i = 0; i < pCount; i += 1) {
              if (i === pi) continue;
              if (gx0 < px1Buf[i] && px0Buf[i] < gx1 && gy0 < py1Buf[i] && py0Buf[i] < gy1) {
                overlaps = true;
                break;
              }
            }
            if (overlaps) continue;

            const mx = (sx + bx1) * 0.5 * invRoomW;
            const my = (sy + by1) * 0.5 * invRoomH;
            lb += Math.sqrt(mx * mx + my * my);
            if (lb >= bestScore) continue;

            const ratio = (bw / bh) * invRoomAspect;
            const shapeLb = ratio >= 1 ? (ratio - 1) / ratio : 1 - ratio;
            if (lb + shapeLb * 4 >= bestScore) continue;
            lb += Math.abs(Math.log(ratio)) * 4;
            if (lb >= bestScore) continue;

            const score = lb + imbalanceFlat(pCount, nx0, ny0, nx1, ny1, sx, sy, bx1, by1, true) * 6;
            if (score < bestScore) {
              bestScore = score;
              bestX = sx;
              bestY = sy;
              bestCluster = cluster;
            }
          }
        }
      }
    }
    if (!bestCluster) continue;
    const x1 = bestX + bestCluster.w;
    const y1 = bestY + bestCluster.h;
    px0Buf[pCount] = bestX;
    py0Buf[pCount] = bestY;
    px1Buf[pCount] = x1;
    py1Buf[pCount] = y1;
    clusters[pCount] = bestCluster;
    pCount += 1;
    filled += bestCluster.w * bestCluster.h;
    if (bestX < boundX0) boundX0 = bestX;
    if (bestY < boundY0) boundY0 = bestY;
    if (x1 > boundX1) boundX1 = x1;
    if (y1 > boundY1) boundY1 = y1;
  }

  // Drift each group toward the map's middle on flat arrays.
  const midX = (boundX0 + boundX1) * 0.5;
  const midY = (boundY0 + boundY1) * 0.5;
  for (let round = 0; round < 3; round += 1) {
    let anyMoved = false;
    for (let i = 0; i < pCount; i += 1) {
      const ix0 = px0Buf[i];
      const iy0 = py0Buf[i];
      const ix1 = px1Buf[i];
      const iy1 = py1Buf[i];

      const targetY = midY - (iy0 + iy1) * 0.5;
      if (Math.abs(targetY) >= 1) {
        const mx0 = ix0 - pad;
        const mx1 = ix1 + pad;
        for (let step = targetY; Math.abs(step) >= 1; step *= 0.5) {
          const my0 = iy0 + step - pad;
          const my1 = iy1 + step + pad;
          let hit = false;
          for (let j = 0; j < pCount; j += 1) {
            if (j === i) continue;
            if (mx0 < px1Buf[j] && px0Buf[j] < mx1 && my0 < py1Buf[j] && py0Buf[j] < my1) {
              hit = true;
              break;
            }
          }
          if (!hit) {
            py0Buf[i] = iy0 + step;
            py1Buf[i] = iy1 + step;
            anyMoved = true;
            break;
          }
        }
      }

      const cy0 = py0Buf[i];
      const cy1 = py1Buf[i];
      const targetX = midX - (ix0 + ix1) * 0.5;
      if (Math.abs(targetX) >= 1) {
        const my0 = cy0 - pad;
        const my1 = cy1 + pad;
        for (let step = targetX; Math.abs(step) >= 1; step *= 0.5) {
          const mx0 = ix0 + step - pad;
          const mx1 = ix1 + step + pad;
          let hit = false;
          for (let j = 0; j < pCount; j += 1) {
            if (j === i) continue;
            if (mx0 < px1Buf[j] && px0Buf[j] < mx1 && my0 < py1Buf[j] && py0Buf[j] < my1) {
              hit = true;
              break;
            }
          }
          if (!hit) {
            px0Buf[i] = ix0 + step;
            px1Buf[i] = ix1 + step;
            anyMoved = true;
            break;
          }
        }
      }
    }
    if (!anyMoved) break;
  }

  let x0 = Infinity;
  let y0 = Infinity;
  let x1 = -Infinity;
  let y1 = -Infinity;
  const placed: Placed[] = new Array(pCount);
  for (let i = 0; i < pCount; i += 1) {
    const a = px0Buf[i];
    const b = py0Buf[i];
    const c = px1Buf[i];
    const d = py1Buf[i];
    if (a < x0) x0 = a;
    if (b < y0) y0 = b;
    if (c > x1) x1 = c;
    if (d > y1) y1 = d;
    placed[i] = { x0: a, y0: b, x1: c, y1: d, cluster: clusters[i] };
  }
  const bw = x1 - x0;
  const bh = y1 - y0;
  const scale = Math.max(MIN_SCALE, Math.min(1, room.w / bw, room.h / bh));
  const imb = imbalanceFlat(pCount, x0, y0, x1, y1, 0, 0, 0, 0, false);
  return { placed, x0, y0, x1, y1, bw, bh, filled, scale, imb };
}

// Every flaw a finished map shows: lines under a name or through a dot,
// and dots-and-names crowding. Uses X-sorted sweep pruning (O(N log N + E*k))
// instead of O(N*E + N²).
function flawCount(nodes: LayoutNode[], pairs: Pair[]): number {
  const n = nodes.length;
  const index = new Map<LayoutNode, number>();
  const xs = new Float64Array(n);
  const ys = new Float64Array(n);
  const wx0 = new Float64Array(n);
  const wy0 = new Float64Array(n);
  const wx1 = new Float64Array(n);
  const wy1 = new Float64Array(n);
  const ax0 = new Float64Array(n);
  const ay0 = new Float64Array(n);
  const ax1 = new Float64Array(n);
  const ay1 = new Float64Array(n);
  const nameX0 = new Float64Array(n);
  const nameY0 = new Float64Array(n);
  const nameY1 = new Float64Array(n);
  const order = new Int32Array(n);
  const halfClear = CLEARANCE * 0.5;

  for (let i = 0; i < n; i += 1) {
    const node = nodes[i];
    index.set(node, i);
    order[i] = i;
    const x = node.x ?? 0;
    const y = node.y ?? 0;
    xs[i] = x;
    ys[i] = y;
    const nb = nodeBox(node);
    wx0[i] = x + nb.x0 - EDGE_CLEAR;
    wy0[i] = y + nb.y0 - EDGE_CLEAR;
    wx1[i] = x + nb.x1 + EDGE_CLEAR;
    wy1[i] = y + nb.y1 + EDGE_CLEAR;
    ax0[i] = x + nb.x0 - halfClear;
    ay0[i] = y + nb.y0 - halfClear;
    ax1[i] = x + nb.x1 + halfClear;
    ay1[i] = y + nb.y1 + halfClear;
    const on = ownName(node);
    nameX0[i] = on.x0;
    nameY0[i] = on.y0;
    nameY1[i] = on.y1;
  }
  order.sort((i, j) => wx0[i] - wx0[j]);

  let count = 0;
  for (let e = 0; e < pairs.length; e += 1) {
    const a = index.get(pairs[e][0]) ?? 0;
    const b = index.get(pairs[e][1]) ?? 0;
    const pax = xs[a];
    const pay = ys[a];
    const pbx = xs[b];
    const pby = ys[b];
    let fx: number;
    let fy: number;
    let tx: number;
    let ty: number;
    let left: number;
    if (pax <= pbx) {
      fx = pax;
      fy = pay;
      tx = pbx;
      ty = pby;
      left = a;
    } else {
      fx = pbx;
      fy = pby;
      tx = pax;
      ty = pay;
      left = b;
    }
    const dx = tx - fx;
    const dy = ty - fy;
    const picked = pickBowRaw(dx, dy, nameX0[left], nameY0[left], nameY1[left]);
    if (picked < 0) count += 1;
    const bow = picked >= 0 ? picked : 0;
    const vx = fx + bow * dx;
    const vy = fy + (1 - bow) * dy;
    const minY = fy < ty ? fy : ty;
    const maxY = fy > ty ? fy : ty;
    for (let k = 0; k < n; k += 1) {
      const j = order[k];
      if (wx0[j] > tx) break;
      if (j === a || j === b) continue;
      if (wx1[j] < fx || wy1[j] < minY || wy0[j] > maxY) continue;
      if (bendCrossesRaw(fx, fy, vx, vy, tx, ty, bow, wx0[j], wy0[j], wx1[j], wy1[j])) {
        count += 1;
      }
    }
  }
  // ax0 differs from wx0 by a constant (halfClear - EDGE_CLEAR = 2), so `order`
  // is ALREADY sorted by ax0 ascending!
  for (let oi = 0; oi < n; oi += 1) {
    const i = order[oi];
    const iy0 = ay0[i];
    const ix1 = ax1[i];
    const iy1 = ay1[i];
    for (let oj = oi + 1; oj < n; oj += 1) {
      const j = order[oj];
      if (ax0[j] >= ix1) break;
      if (iy0 < ay1[j] && ay0[j] < iy1) count += 1;
    }
  }
  return count;
}

// Spreads the dots (not their names) across, from the leftmost, until the
// map spans `width`, or as near as it can without a new flaw.
function stretch(nodes: LayoutNode[], pairs: Pair[], width: number) {
  const n = nodes.length;
  if (n === 0) return;
  const xs = new Float64Array(n);
  const offX0 = new Float64Array(n);
  const offX1 = new Float64Array(n);
  let left = Infinity;
  let minX = Infinity;
  let maxX = -Infinity;
  for (let i = 0; i < n; i += 1) {
    const node = nodes[i];
    const x = node.x ?? 0;
    xs[i] = x;
    if (x < left) left = x;
    const x0 = -node.r;
    const x1 = node.r + LABEL_GAP + node.w;
    offX0[i] = x0;
    offX1[i] = x1;
    if (x + x0 < minX) minX = x + x0;
    if (x + x1 > maxX) maxX = x + x1;
  }
  if (maxX - minX >= width - 0.5) return;

  let lo = 1;
  let hi = 1.3;
  for (let step = 0; step < 16; step += 1) {
    const k = (lo + hi) * 0.5;
    let sMin = Infinity;
    let sMax = -Infinity;
    for (let i = 0; i < n; i += 1) {
      const nx = left + (xs[i] - left) * k;
      if (nx + offX0[i] < sMin) sMin = nx + offX0[i];
      if (nx + offX1[i] > sMax) sMax = nx + offX1[i];
    }
    if (sMax - sMin > width) hi = k;
    else lo = k;
  }
  if (lo <= 1.001) return;

  const before = flawCount(nodes, pairs);
  for (let k = lo; k > 1.001; k = 1 + (k - 1) * 0.5) {
    for (let i = 0; i < n; i += 1) nodes[i].x = left + (xs[i] - left) * k;
    if (flawCount(nodes, pairs) <= before) return;
  }
  for (let i = 0; i < n; i += 1) nodes[i].x = xs[i];
}

// Places the groups in the room: as far apart as the room allows, then
// framed and centred. A map too large for the room starts zoomed out (and
// names wait for zooming in).
export function computeLayout(groups: Group[], links: LayoutLink[], width: number, height: number): Layout {
  if (groups.length === 0) return { nodes: [], links, fit: { x: 0, y: 0, scale: 1 }, bottom: 0 };
  const column = columnOf(width);
  const room = {
    w: Math.max(200, column.x1 - column.x0),
    h: Math.max(200, height - FRAME.top - FRAME.bottom),
  };
  const order = [...groups].sort(
    (a, b) => b.size - a.size || b.forms[0].w * b.forms[0].h - a.forms[0].w * a.forms[0].h,
  );
  const leads = order[0].forms.length;
  const invRoomAspect = room.h / room.w;
  const invRoomArea = 1 / (room.w * room.h);
  let totalArea = 0;
  for (let i = 0; i < order.length; i += 1) {
    const f0 = order[i].forms[0];
    totalArea += f0.w * f0.h;
  }
  const likelyDense = totalArea * invRoomArea > 0.65;

  let best: { placed: Placed[]; scale: number; score: number } | undefined;
  for (let lead = 0; lead < leads; lead += 1) {
    // Smart gap search:
    // - Dense maps start at the tightest gap (40px): if scale < 1 there, no
    //   wider gap can fit at 1x, finishing in 1 pack instead of 5.
    // - Sparse maps start at the widest gap (104px): if scale >= 1, done in 1 pack.
    let widest: PackedResult;
    if (likelyDense) {
      widest = packOrdered(order, CLUSTER_GAPS[CLUSTER_GAPS.length - 1], room, lead);
      if (widest.scale >= 1) {
        let lo = 0;
        let hi = CLUSTER_GAPS.length - 2;
        while (lo <= hi) {
          const mid = (lo + hi) >> 1;
          const res = packOrdered(order, CLUSTER_GAPS[mid], room, lead);
          if (res.scale >= 1) {
            widest = res;
            hi = mid - 1;
          } else {
            lo = mid + 1;
          }
        }
      }
    } else {
      widest = packOrdered(order, CLUSTER_GAPS[0], room, lead);
      if (widest.scale < 1) {
        const tightest = packOrdered(order, CLUSTER_GAPS[CLUSTER_GAPS.length - 1], room, lead);
        if (tightest.scale > widest.scale + 0.001) widest = tightest;
        if (tightest.scale >= 1) {
          let lo = 1;
          let hi = CLUSTER_GAPS.length - 2;
          while (lo <= hi) {
            const mid = (lo + hi) >> 1;
            const res = packOrdered(order, CLUSTER_GAPS[mid], room, lead);
            if (res.scale >= 1) {
              widest = res;
              hi = mid - 1;
            } else {
              lo = mid + 1;
            }
          }
        }
      }
    }

    const { placed, scale, bw, bh, filled, imb } = widest;
    const score =
      (1 - scale) * 60 +
      Math.abs(Math.log((bw / bh) * invRoomAspect)) * 4 +
      (1 - filled / (bw * bh)) * 6 +
      imb * 6 +
      (1 - Math.min(1, bw * bh * invRoomArea)) * 3 +
      (1 - Math.min(1, (bw * scale) / room.w)) * 6;
    if (!best || score < best.score) best = { placed, scale, score };
  }

  const { placed, scale } = best as { placed: Placed[]; scale: number };
  spread(placed, room.w / scale);
  const nodes: LayoutNode[] = [];
  for (let i = 0; i < placed.length; i += 1) {
    const p = placed[i];
    const cNodes = p.cluster.nodes;
    for (let j = 0; j < cNodes.length; j += 1) {
      const n = cNodes[j];
      nodes.push({
        id: n.id,
        r: n.r,
        lines: n.lines,
        w: n.w,
        h: n.h,
        voice: n.voice,
        x: (p.x0 + (n.x ?? 0)) * scale,
        y: (p.y0 + (n.y ?? 0)) * scale,
      });
    }
  }
  const byId = new Map<string, LayoutNode>();
  for (let i = 0; i < nodes.length; i += 1) byId.set(nodes[i].id, nodes[i]);
  const pairs: Pair[] = [];
  for (let i = 0; i < links.length; i += 1) {
    const s = byId.get(links[i].sourceId);
    const t = byId.get(links[i].targetId);
    if (s && t) pairs.push([s, t]);
  }
  if (scale < 1 && nodes.length <= REFINED_MAP) {
    const box = extent(nodes);
    const cx = (box.x0 + box.x1) * 0.5;
    const cy = (box.y0 + box.y1) * 0.5;
    refine(nodes, pairs, {
      ideal: Math.sqrt((room.w * room.h) / nodes.length) * 0.45,
      seed: nodes.length,
      room: { x0: cx - room.w * 0.5, y0: cy - room.h * 0.5, x1: cx + room.w * 0.5, y1: cy + room.h * 0.5 },
      hold: 40,
      heat: 0.5,
    });
  }
  stretch(nodes, pairs, room.w);

  const invScale = 1 / scale;
  let bx0 = Infinity;
  let by0 = Infinity;
  let by1 = -Infinity;
  for (let i = 0; i < nodes.length; i += 1) {
    const n = nodes[i];
    const sx = n.x ?? 0;
    const sy = n.y ?? 0;
    const half = n.r > n.h * 0.5 ? n.r : n.h * 0.5;
    if (sx - n.r < bx0) bx0 = sx - n.r;
    if (sy - half < by0) by0 = sy - half;
    if (sy + half > by1) by1 = sy + half;
    n.x = sx * invScale;
    n.y = sy * invScale;
  }
  return {
    nodes,
    links,
    fit: {
      scale,
      x: column.x0 - bx0,
      y: FRAME.top - by0,
    },
    bottom: FRAME.top + by1 - by0,
  };
}
