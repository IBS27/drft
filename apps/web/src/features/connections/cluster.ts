// Lays one group of thoughts out on its own: the heavy part of the map,
// and a pure function of what the group holds — which is what lets it run
// on a worker (layout.worker.ts) and be kept between visits (layoutStore).
import {
  bendCrossesRaw,
  CLEARANCE,
  crossesRaw,
  EDGE_CLEAR,
  extent,
  GROWS_ABOVE,
  hash,
  LABEL_GAP,
  nodeBox,
  ownName,
  pickBowRaw,
  pos,
  type Box,
  type LayoutLink,
  type LayoutNode,
  type Pair,
  type Point,
  type Shape,
} from "./geometry";

// Dots this close in x read as one column; several of them as a string.
// Within `ALIGN_REACH` ideal lines of each other, they're discouraged.
const ALIGN = 24;
const INV_ALIGN = 1 / ALIGN;
const ALIGN_REACH = 3;
// How much room a group's dots and names get to spread through.
const PACKING = 1.9;
// The shapes a group is laid out in (width over height); a large group keeps
// the first, a small one offers each so the groups can fill the room together.
// None is much taller than wide: a tall group lays out single file.
const CLUSTER_ASPECTS = [1.2, 2.4, 0.85];
const SMALL_CLUSTER = 40;
// Simulation ticks over which names grow from nothing to full size.
const GROW_TICKS = 140;
// Fresh layouts tried for a small group; the tidiest finalists are refined
// until one comes out clean (zero flaws) or all finalists have been tried.
const ATTEMPTS = 10;
const FINALISTS = 3;

const RING_RADII = [8, 18, 38, 76, 140];
const RING_ANGLES = 12;
const RING_COS = new Float64Array(RING_ANGLES);
const RING_SIN = new Float64Array(RING_ANGLES);
for (let k = 0; k < RING_ANGLES; k += 1) {
  const angle = (k / RING_ANGLES) * Math.PI * 2;
  RING_COS[k] = Math.cos(angle);
  RING_SIN[k] = Math.sin(angle);
}
// How far a new dot looks around for its place among settled ones, in pixels.
const SEEK_RINGS = 30;
const SEEK_STEP = 30;
const SEEK_ANGLES = 36;
const NEIGHBOUR_DOWN = [-1.2, -0.7, 0.7, 1.2];
const NEIGHBOUR_ACROSS = [-1, -0.4, 0, 0.4, 1];

// Reusable flat scratch workspace for `arrange()` so force ticks & passes
// allocate nothing and operate directly on typed arrays (no d3-quadtree overhead).
type ArrangeState = {
  count: number;
  edgeCount: number;
  xs: Float64Array;
  ys: Float64Array;
  vx: Float64Array;
  vy: Float64Array;
  r: Float64Array;
  w: Float64Array;
  h: Float64Array;
  bx0: Float64Array;
  by0: Float64Array;
  bx1: Float64Array;
  by1: Float64Array;
  order: Int32Array;
  nameX0: Float64Array;
  nameY0: Float64Array;
  nameY1: Float64Array;
  endA: Int32Array;
  endB: Int32Array;
  bias: Float64Array;
};

function makeArrangeState(nodes: LayoutNode[], pairs: Pair[]): ArrangeState {
  const count = nodes.length;
  const edgeCount = pairs.length;
  const index = new Map<LayoutNode, number>();
  const xs = new Float64Array(count);
  const ys = new Float64Array(count);
  const vx = new Float64Array(count);
  const vy = new Float64Array(count);
  const r = new Float64Array(count);
  const w = new Float64Array(count);
  const h = new Float64Array(count);
  const nameX0 = new Float64Array(count);
  const nameY0 = new Float64Array(count);
  const nameY1 = new Float64Array(count);
  const order = new Int32Array(count);

  for (let i = 0; i < count; i += 1) {
    const n = nodes[i];
    index.set(n, i);
    xs[i] = n.x ?? 0;
    ys[i] = n.y ?? 0;
    r[i] = n.r;
    w[i] = n.w;
    h[i] = n.h;
    const name = ownName(n);
    nameX0[i] = name.x0;
    nameY0[i] = name.y0;
    nameY1[i] = name.y1;
    order[i] = i;
  }

  const endA = new Int32Array(edgeCount);
  const endB = new Int32Array(edgeCount);
  const deg = new Int32Array(count);
  for (let e = 0; e < edgeCount; e += 1) {
    const a = index.get(pairs[e][0]) ?? 0;
    const b = index.get(pairs[e][1]) ?? 0;
    endA[e] = a;
    endB[e] = b;
    deg[a] += 1;
    deg[b] += 1;
  }
  const bias = new Float64Array(edgeCount);
  for (let e = 0; e < edgeCount; e += 1) {
    const da = deg[endA[e]];
    const db = deg[endB[e]];
    bias[e] = da / (da + db || 1);
  }

  return {
    count,
    edgeCount,
    xs,
    ys,
    vx,
    vy,
    r,
    w,
    h,
    bx0: new Float64Array(count),
    by0: new Float64Array(count),
    bx1: new Float64Array(count),
    by1: new Float64Array(count),
    order,
    nameX0,
    nameY0,
    nameY1,
    endA,
    endB,
    bias,
  };
}

// Insertion sort on `order` by `bx0[idx]`. Nearly sorted across ticks -> O(N).
function sortOrderByX0(order: Int32Array, bx0: Float64Array, count: number) {
  for (let i = 1; i < count; i += 1) {
    const key = order[i];
    const kx = bx0[key];
    let j = i - 1;
    while (j >= 0 && bx0[order[j]] > kx) {
      order[j + 1] = order[j];
      j -= 1;
    }
    order[j + 1] = key;
  }
}

// Keeps every dot-and-name clear of every other by CLEARANCE, pushing apart
// along the shallower overlap. Returns whether anything still touched.
function separateFlat(s: ArrangeState, strength: number, g = 1): boolean {
  const { count, xs, ys, vx, vy, r, w, h, bx0, by0, bx1, by1, order } = s;
  for (let i = 0; i < count; i += 1) {
    const x = xs[i] + vx[i];
    const y = ys[i] + vy[i];
    const ri = r[i];
    const wi = g >= 1 ? w[i] : w[i] * g;
    const hi = g >= 1 ? h[i] : h[i] * g;
    const half = ri > hi * 0.5 ? ri : hi * 0.5;
    bx0[i] = x - ri;
    by0[i] = y - half;
    bx1[i] = x + ri + LABEL_GAP + wi;
    by1[i] = y + half;
  }
  sortOrderByX0(order, bx0, count);
  let touched = false;
  for (let i = 0; i < count; i += 1) {
    const ai = order[i];
    const ax0 = bx0[ai];
    const ay0 = by0[ai];
    const ax1 = bx1[ai];
    const ay1 = by1[ai];
    const limitX = ax1 + CLEARANCE;
    for (let k = i + 1; k < count; k += 1) {
      const bi = order[k];
      const bx0v = bx0[bi];
      if (bx0v >= limitX) break;
      const bx1v = bx1[bi];
      const ox = (ax1 < bx1v ? ax1 : bx1v) - (ax0 > bx0v ? ax0 : bx0v) + CLEARANCE;
      if (ox <= 0) continue;
      const by0v = by0[bi];
      const by1v = by1[bi];
      const oy = (ay1 < by1v ? ay1 : by1v) - (ay0 > by0v ? ay0 : by0v) + CLEARANCE;
      if (oy <= 0) continue;
      touched = true;
      if (ox < oy) {
        const push = (ax0 + ax1 <= bx0v + bx1v ? 1 : -1) * ox * strength;
        vx[ai] -= push;
        vx[bi] += push;
      } else {
        const push = (ay0 + ay1 <= by0v + by1v ? 1 : -1) * oy * strength;
        vy[ai] -= push;
        vy[bi] += push;
      }
    }
  }
  return touched;
}

// Holds each dot-and-name inside the room.
function containFlat(s: ArrangeState, rx0: number, ry0: number, rx1: number, ry1: number, g = 1): boolean {
  const { count, xs, ys, vx, vy, r, w, h } = s;
  let moved = false;
  for (let i = 0; i < count; i += 1) {
    const ri = r[i];
    const wi = g >= 1 ? w[i] : w[i] * g;
    const hi = g >= 1 ? h[i] : h[i] * g;
    const half = ri > hi * 0.5 ? ri : hi * 0.5;
    const bx0 = -ri;
    const by0 = -half;
    const bx1 = ri + LABEL_GAP + wi;
    const by1 = half;
    const x = xs[i];
    const y = ys[i];
    const nx = x + vx[i];
    const ny = y + vy[i];
    if (nx + bx0 < rx0) {
      vx[i] = rx0 - bx0 - x;
      moved = true;
    } else if (nx + bx1 > rx1) {
      vx[i] = rx1 - bx1 - x;
      moved = true;
    }
    if (ny + by0 < ry0) {
      vy[i] = ry0 - by0 - y;
      moved = true;
    } else if (ny + by1 > ry1) {
      vy[i] = ry1 - by1 - y;
      moved = true;
    }
  }
  return moved;
}

// Moves names off the lines on flat typed arrays using X-sorted sweep pruning.
function clearLinesFlat(s: ArrangeState, strength: number, g = 1): number {
  const { count, edgeCount, xs, ys, vx, vy, r, w, h, bx0, by0, bx1, by1, order, nameX0, nameY0, nameY1, endA, endB } = s;
  for (let i = 0; i < count; i += 1) {
    const x = xs[i];
    const y = ys[i];
    const ri = r[i];
    const wi = g >= 1 ? w[i] : w[i] * g;
    const hi = g >= 1 ? h[i] : h[i] * g;
    const half = ri > hi * 0.5 ? ri : hi * 0.5;
    bx0[i] = x - ri - EDGE_CLEAR;
    by0[i] = y - half - EDGE_CLEAR;
    bx1[i] = x + ri + LABEL_GAP + wi + EDGE_CLEAR;
    by1[i] = y + half + EDGE_CLEAR;
  }
  sortOrderByX0(order, bx0, count);
  let hits = 0;
  for (let e = 0; e < edgeCount; e += 1) {
    const si = endA[e];
    const ti = endB[e];
    const ax = xs[si];
    const ay = ys[si];
    const bx = xs[ti];
    const by = ys[ti];

    if (ax <= bx) {
      if (pickBowRaw(bx - ax, by - ay, nameX0[si], nameY0[si], nameY1[si]) < 0) {
        hits += 1;
        const push = (by >= ay ? 4 : -4) * strength;
        vy[ti] += push;
        vy[si] -= push;
      }
    } else {
      if (pickBowRaw(ax - bx, ay - by, nameX0[ti], nameY0[ti], nameY1[ti]) < 0) {
        hits += 1;
        const push = (ay >= by ? 4 : -4) * strength;
        vy[si] += push;
        vy[ti] -= push;
      }
    }

    const sx0 = ax < bx ? ax : bx;
    const sx1 = ax > bx ? ax : bx;
    const sy0 = ay < by ? ay : by;
    const sy1 = ay > by ? ay : by;
    const dx = bx - ax;
    const dy = by - ay;
    const lenSq = dx * dx + dy * dy || 1;

    for (let k = 0; k < count; k += 1) {
      const i = order[k];
      const x0 = bx0[i];
      if (x0 > sx1) break;
      if (i === si || i === ti) continue;
      const x1 = bx1[i];
      if (x1 < sx0) continue;
      const y0 = by0[i];
      const y1 = by1[i];
      if (y1 < sy0 || y0 > sy1) continue;
      if (!crossesRaw(ax, ay, bx, by, x0, y0, x1, y1)) continue;
      hits += 1;
      const cx = (x0 + x1) * 0.5;
      const cy = (y0 + y1) * 0.5;
      let t0 = ((cx - ax) * dx + (cy - ay) * dy) / lenSq;
      if (t0 < 0) t0 = 0;
      else if (t0 > 1) t0 = 1;
      let nx = cx - (ax + dx * t0);
      let ny = cy - (ay + dy * t0);
      let distance = Math.sqrt(nx * nx + ny * ny);
      if (distance < 0.5) {
        nx = -dy;
        ny = dx;
        distance = 0;
      }
      const length = Math.sqrt(nx * nx + ny * ny) || 1;
      nx /= length;
      ny /= length;
      const need =
        Math.abs(nx) * (x1 - x0) * 0.5 + Math.abs(ny) * (y1 - y0) * 0.5 - distance + 1;
      const push = (need > 0 ? need : 0) * strength;
      const px = nx * push;
      const py = ny * push;
      vx[i] += px;
      vy[i] += py;
      const hpx = px * 0.5;
      const hpy = py * 0.5;
      vx[si] -= hpx;
      vy[si] -= hpy;
      vx[ti] -= hpx;
      vy[ti] -= hpy;
    }
  }
  return hits;
}

// A repeatable stream of numbers in [0, 1), so a map lays out the same way
// every time.
function randomFrom(seed: number): () => number {
  let state = seed || 1;
  return () => {
    state = (state + 0x6d2b79f5) | 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4_294_967_296;
  };
}

// Zero-allocation segment-segment intersection with fast AABB rejection.
export function segmentsCrossRaw(
  ax: number,
  ay: number,
  bx: number,
  by: number,
  cx: number,
  cy: number,
  dx: number,
  dy: number,
): boolean {
  if ((ax > bx ? ax : bx) < (cx < dx ? cx : dx)) return false;
  if ((ax < bx ? ax : bx) > (cx > dx ? cx : dx)) return false;
  if ((ay > by ? ay : by) < (cy < dy ? cy : dy)) return false;
  if ((ay < by ? ay : by) > (cy > dy ? cy : dy)) return false;
  const abx = bx - ax;
  const aby = by - ay;
  const s1 = abx * (cy - ay) - aby * (cx - ax);
  const s2 = abx * (dy - ay) - aby * (dx - ax);
  if (s1 * s2 >= 0) return false;
  const cdx = dx - cx;
  const cdy = dy - cy;
  const s3 = cdx * (ay - cy) - cdy * (ax - cx);
  const s4 = cdx * (by - cy) - cdy * (bx - cx);
  return s3 * s4 < 0;
}

// Whether two segments cross.
export function segmentsCross(a: Point, b: Point, c: Point, d: Point): boolean {
  return segmentsCrossRaw(a.x, a.y, b.x, b.y, c.x, c.y, d.x, d.y);
}

// What each flaw costs while a layout is refined: a line under a name or
// through a dot, and names crowding, are not allowed to stay; lines crossing,
// long lines and dots stacked in one column are only discouraged.
const COST = { hit: 400, crowd: 400, cross: 24, bundle: 12, bend: 14, length: 3, align: 10, run: 16 };

// How upright a line `dx` across and `dy` down stands: 1 when plumb, 0 once
// it leans as far across as RUN_LEAN of its height.
const RUN_LEAN = 0.8;
// Lines leaving one dot closer in angle than this read as one line.
const BUNDLE = 0.22;
const COS_BUNDLE = Math.cos(BUNDLE);
const INV_BUNDLE = 1 / BUNDLE;

// How a refinement runs: the line length it aims for, its seed, the room it
// keeps to and what each pixel outside costs, and how freely it moves (1 to
// reshape a group, less to tidy a finished map in place). With `only`, every
// other dot stays exactly where it is.
type Refinement = {
  ideal: number;
  seed: number;
  room: Box;
  hold: number;
  heat: number;
  only?: ReadonlySet<string>;
};

// The last word on a layout, at the size it's drawn: no line may run under
// a name (its own end's, which its bend can't clear, or a stranger's) or
// pass a stranger's dot or name closer than EDGE_CLEAR, and every
// dot-and-name keeps its air. Uses exact branch-and-bound Metropolis SA
// (pre-pruning crowded/out-of-bounds spots before updating incident edges)
// + flaw-focused greedy ring & neighbour search with unit-vector bundling
// (zero atan2, zero hypot).
export function refine(nodes: LayoutNode[], pairs: Pair[], { ideal, seed, room, hold, heat, only }: Refinement): number {
  const count = nodes.length;
  if (count < 2) return 0;
  const edgeCount = pairs.length;
  const random = randomFrom(seed);
  const invIdeal = 1 / ideal;
  const invReach = 1 / (ideal * ALIGN_REACH);
  const rx0 = room.x0;
  const ry0 = room.y0;
  const rx1 = room.x1;
  const ry1 = room.y1;

  const index = new Map<LayoutNode, number>();
  const xs = new Float64Array(count);
  const ys = new Float64Array(count);
  const bestXs = new Float64Array(count);
  const bestYs = new Float64Array(count);

  const wOffX0 = new Float64Array(count);
  const wOffY0 = new Float64Array(count);
  const wOffX1 = new Float64Array(count);
  const wOffY1 = new Float64Array(count);
  const aOffX0 = new Float64Array(count);
  const aOffY0 = new Float64Array(count);
  const aOffX1 = new Float64Array(count);
  const aOffY1 = new Float64Array(count);
  const nameX0 = new Float64Array(count);
  const nameY0 = new Float64Array(count);
  const nameY1 = new Float64Array(count);

  const wx0 = new Float64Array(count);
  const wy0 = new Float64Array(count);
  const wx1 = new Float64Array(count);
  const wy1 = new Float64Array(count);
  const ax0 = new Float64Array(count);
  const ay0 = new Float64Array(count);
  const ax1 = new Float64Array(count);
  const ay1 = new Float64Array(count);

  const halfClear = CLEARANCE * 0.5;
  for (let i = 0; i < count; i += 1) {
    const n = nodes[i];
    index.set(n, i);
    const x = n.x ?? 0;
    const y = n.y ?? 0;
    xs[i] = x;
    ys[i] = y;
    const nb = nodeBox(n);
    wOffX0[i] = nb.x0 - EDGE_CLEAR;
    wOffY0[i] = nb.y0 - EDGE_CLEAR;
    wOffX1[i] = nb.x1 + EDGE_CLEAR;
    wOffY1[i] = nb.y1 + EDGE_CLEAR;
    aOffX0[i] = nb.x0 - halfClear;
    aOffY0[i] = nb.y0 - halfClear;
    aOffX1[i] = nb.x1 + halfClear;
    aOffY1[i] = nb.y1 + halfClear;
    wx0[i] = x + wOffX0[i];
    wy0[i] = y + wOffY0[i];
    wx1[i] = x + wOffX1[i];
    wy1[i] = y + wOffY1[i];
    ax0[i] = x + aOffX0[i];
    ay0[i] = y + aOffY0[i];
    ax1[i] = x + aOffX1[i];
    ay1[i] = y + aOffY1[i];
    const on = ownName(n);
    nameX0[i] = on.x0;
    nameY0[i] = on.y0;
    nameY1[i] = on.y1;
  }

  const endA = new Int32Array(edgeCount);
  const endB = new Int32Array(edgeCount);
  const deg = new Int32Array(count);
  for (let e = 0; e < edgeCount; e += 1) {
    const a = index.get(pairs[e][0]) ?? 0;
    const b = index.get(pairs[e][1]) ?? 0;
    endA[e] = a;
    endB[e] = b;
    deg[a] += 1;
    deg[b] += 1;
  }

  // CSR adjacency list
  const incStart = new Int32Array(count + 1);
  let maxDeg = 0;
  for (let i = 0; i < count; i += 1) {
    incStart[i + 1] = incStart[i] + deg[i];
    if (deg[i] > maxDeg) maxDeg = deg[i];
  }
  const incEdge = new Int32Array(edgeCount * 2);
  const incOther = new Int32Array(edgeCount * 2);
  const cursor = new Int32Array(count);
  cursor.set(incStart.subarray(0, count));
  for (let e = 0; e < edgeCount; e += 1) {
    const a = endA[e];
    const b = endB[e];
    const pa = cursor[a]++;
    incEdge[pa] = e;
    incOther[pa] = b;
    const pb = cursor[b]++;
    incEdge[pb] = e;
    incOther[pb] = a;
  }

  // Cached bend & geometry per edge (eFx <= eTx always, unit vector eUx/eUy from A->B)
  const eFx = new Float64Array(edgeCount);
  const eFy = new Float64Array(edgeCount);
  const eVx = new Float64Array(edgeCount);
  const eVy = new Float64Array(edgeCount);
  const eTx = new Float64Array(edgeCount);
  const eTy = new Float64Array(edgeCount);
  const eBow = new Float64Array(edgeCount);
  const eClear = new Uint8Array(edgeCount);
  const eMinX = new Float64Array(edgeCount);
  const eMinY = new Float64Array(edgeCount);
  const eMaxX = new Float64Array(edgeCount);
  const eMaxY = new Float64Array(edgeCount);
  const eUx = new Float64Array(edgeCount);
  const eUy = new Float64Array(edgeCount);
  const eLen = new Float64Array(edgeCount);

  const updateEdge = (e: number) => {
    const a = endA[e];
    const b = endB[e];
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
    const clear = picked >= 0 ? 1 : 0;
    const bow = clear ? picked : 0;
    eFx[e] = fx;
    eFy[e] = fy;
    eVx[e] = fx + bow * dx;
    eVy[e] = fy + (1 - bow) * dy;
    eTx[e] = tx;
    eTy[e] = ty;
    eBow[e] = bow;
    eClear[e] = clear;
    eMinX[e] = fx;
    eMaxX[e] = tx;
    eMinY[e] = fy < ty ? fy : ty;
    eMaxY[e] = fy > ty ? fy : ty;
    const abx = pbx - pax;
    const aby = pby - pay;
    const len = Math.sqrt(abx * abx + aby * aby);
    eLen[e] = len;
    if (len > 1e-9) {
      const invL = 1 / len;
      eUx[e] = abx * invL;
      eUy[e] = aby * invL;
    } else {
      eUx[e] = 1;
      eUy[e] = 0;
    }
  };

  for (let e = 0; e < edgeCount; e += 1) updateEdge(e);

  // Scratch buffers for saving incident edge state before a speculative move
  const svFx = new Float64Array(maxDeg);
  const svFy = new Float64Array(maxDeg);
  const svVx = new Float64Array(maxDeg);
  const svVy = new Float64Array(maxDeg);
  const svTx = new Float64Array(maxDeg);
  const svTy = new Float64Array(maxDeg);
  const svBow = new Float64Array(maxDeg);
  const svClear = new Uint8Array(maxDeg);
  const svMinX = new Float64Array(maxDeg);
  const svMinY = new Float64Array(maxDeg);
  const svMaxX = new Float64Array(maxDeg);
  const svMaxY = new Float64Array(maxDeg);
  const svUx = new Float64Array(maxDeg);
  const svUy = new Float64Array(maxDeg);
  const svLen = new Float64Array(maxDeg);

  const saveIncident = (i: number) => {
    const start = incStart[i];
    const end = incStart[i + 1];
    for (let p = start, k = 0; p < end; p += 1, k += 1) {
      const e = incEdge[p];
      svFx[k] = eFx[e];
      svFy[k] = eFy[e];
      svVx[k] = eVx[e];
      svVy[k] = eVy[e];
      svTx[k] = eTx[e];
      svTy[k] = eTy[e];
      svBow[k] = eBow[e];
      svClear[k] = eClear[e];
      svMinX[k] = eMinX[e];
      svMinY[k] = eMinY[e];
      svMaxX[k] = eMaxX[e];
      svMaxY[k] = eMaxY[e];
      svUx[k] = eUx[e];
      svUy[k] = eUy[e];
      svLen[k] = eLen[e];
    }
  };

  const restoreNodeAndIncident = (i: number, ox: number, oy: number) => {
    xs[i] = ox;
    ys[i] = oy;
    wx0[i] = ox + wOffX0[i];
    wy0[i] = oy + wOffY0[i];
    wx1[i] = ox + wOffX1[i];
    wy1[i] = oy + wOffY1[i];
    ax0[i] = ox + aOffX0[i];
    ay0[i] = oy + aOffY0[i];
    ax1[i] = ox + aOffX1[i];
    ay1[i] = oy + aOffY1[i];
    const start = incStart[i];
    const end = incStart[i + 1];
    for (let p = start, k = 0; p < end; p += 1, k += 1) {
      const e = incEdge[p];
      eFx[e] = svFx[k];
      eFy[e] = svFy[k];
      eVx[e] = svVx[k];
      eVy[e] = svVy[k];
      eTx[e] = svTx[k];
      eTy[e] = svTy[k];
      eBow[e] = svBow[k];
      eClear[e] = svClear[k];
      eMinX[e] = svMinX[k];
      eMinY[e] = svMinY[k];
      eMaxX[e] = svMaxX[k];
      eMaxY[e] = svMaxY[k];
      eUx[e] = svUx[k];
      eUy[e] = svUy[k];
      eLen[e] = svLen[k];
    }
  };

  const place = (i: number, x: number, y: number) => {
    xs[i] = x;
    ys[i] = y;
    wx0[i] = x + wOffX0[i];
    wy0[i] = y + wOffY0[i];
    wx1[i] = x + wOffX1[i];
    wy1[i] = y + wOffY1[i];
    ax0[i] = x + aOffX0[i];
    ay0[i] = y + aOffY0[i];
    ax1[i] = x + aOffX1[i];
    ay1[i] = y + aOffY1[i];
    const start = incStart[i];
    const end = incStart[i + 1];
    for (let p = start; p < end; p += 1) updateEdge(incEdge[p]);
  };

  const runAt = (v: number): number => {
    const start = incStart[v];
    const end = incStart[v + 1];
    if (end - start < 2) return 0;
    const vx = xs[v];
    const vy = ys[v];
    let cost = 0;
    for (let p = start; p < end; p += 1) {
      const oa = incOther[p];
      const ady = ys[oa] - vy;
      const adx = xs[oa] - vx;
      const aAbsY = ady < 0 ? -ady : ady;
      const aUp = 1 - (adx < 0 ? -adx : adx) / (aAbsY * RUN_LEAN || 1e-9);
      if (aUp <= 0) continue;
      for (let q = p + 1; q < end; q += 1) {
        const ob = incOther[q];
        const bdy = ys[ob] - vy;
        if (ady * bdy >= 0) continue;
        const bdx = xs[ob] - vx;
        const bAbsY = bdy < 0 ? -bdy : bdy;
        const bUp = 1 - (bdx < 0 ? -bdx : bdx) / (bAbsY * RUN_LEAN || 1e-9);
        if (bUp > 0) cost += COST.run * aUp * bUp;
      }
    }
    return cost;
  };

  // Unit-vector dot-product bundle test (zero atan2, zero floor/modulo).
  const bundled = (v: number, e: number): number => {
    const start = incStart[v];
    const end = incStart[v + 1];
    if (end - start < 2) return 0;
    const s1 = endA[e] === v ? 1 : -1;
    const ux1 = eUx[e] * s1;
    const uy1 = eUy[e] * s1;
    let cost = 0;
    for (let p = start; p < end; p += 1) {
      const f = incEdge[p];
      if (f === e) continue;
      const s2 = endA[f] === v ? 1 : -1;
      const ux2 = eUx[f] * s2;
      const uy2 = eUy[f] * s2;
      const dot = ux1 * ux2 + uy1 * uy2;
      if (dot <= COS_BUNDLE) continue;
      // For theta < 0.22 rad, |sin(theta)| = |cross| matches theta within 0.8%.
      const cross = ux1 * uy2 - uy1 * ux2;
      const apart = cross < 0 ? -cross : cross;
      if (apart < BUNDLE) cost += COST.bundle * (1 - apart * INV_BUNDLE);
    }
    return cost;
  };

  // Pre-edge cost of placing node `i` at `(xi, yi)` WITHOUT mutating `xs/ys`
  // or calling `updateEdge` on any incident edge. Checks room bounds, crowding,
  // alignment, and stranger edges hitting `i`, returning `Infinity` the instant
  // `cost >= limit`.
  const preEdgeCost = (i: number, xi: number, yi: number, limit: number): number => {
    const iax0 = xi + aOffX0[i];
    const iay0 = yi + aOffY0[i];
    const iax1 = xi + aOffX1[i];
    const iay1 = yi + aOffY1[i];

    // 1. Room bounds (4 comparisons)
    let out = 0;
    if (rx0 > iax0) out += rx0 - iax0;
    if (iax1 > rx1) out += iax1 - rx1;
    if (ry0 > iay0) out += ry0 - iay0;
    if (iay1 > ry1) out += iay1 - ry1;
    let cost = hold * out;
    if (cost >= limit) return Infinity;

    // 2. Node crowding (+400) & alignment
    for (let j = 0; j < count; j += 1) {
      if (j === i) continue;
      const jx0 = ax0[j];
      if (iax1 > jx0 && ax1[j] > iax0) {
        const jy0 = ay0[j];
        if (iay1 > jy0 && ay1[j] > iay0) {
          const ox = (iax1 < ax1[j] ? iax1 : ax1[j]) - (iax0 > jx0 ? iax0 : jx0);
          const oy = (iay1 < ay1[j] ? iay1 : ay1[j]) - (iay0 > jy0 ? iay0 : jy0);
          cost += COST.crowd + (ox < oy ? ox : oy) * 10;
          if (cost >= limit) return Infinity;
        }
      }
      const adx = xi > xs[j] ? xi - xs[j] : xs[j] - xi;
      if (adx < ALIGN) {
        const ady = yi > ys[j] ? yi - ys[j] : ys[j] - yi;
        const ayFactor = 1 - ady * invReach;
        if (ayFactor > 0) cost += COST.align * (1 - adx * INV_ALIGN) * ayFactor;
      }
    }
    if (cost >= limit) return Infinity;

    // 3. Stranger edges hitting node `i` (+400)
    const iwx0 = xi + wOffX0[i];
    const iwy0 = yi + wOffY0[i];
    const iwx1 = xi + wOffX1[i];
    const iwy1 = yi + wOffY1[i];
    for (let e = 0; e < edgeCount; e += 1) {
      if (eMaxX[e] < iwx0 || eMinX[e] > iwx1 || eMaxY[e] < iwy0 || eMinY[e] > iwy1) continue;
      if (endA[e] === i || endB[e] === i) continue;
      if (bendCrossesRaw(eFx[e], eFy[e], eVx[e], eVy[e], eTx[e], eTy[e], eBow[e], iwx0, iwy0, iwx1, iwy1)) {
        cost += COST.hit;
        if (cost >= limit) return Infinity;
      }
    }
    return cost;
  };

  // Edge-dependent half of `local(i)`, after `xs[i], ys[i]` and incident edges
  // have been updated. Prunes immediately as soon as `cost >= limit`.
  const postEdgeCost = (i: number, baseCost: number, limit: number): number => {
    let cost = baseCost;
    const start = incStart[i];
    const end = incStart[i + 1];

    // Heavy penalties first: own-name clearance (+800) & stranger node hits (+400)
    for (let p = start; p < end; p += 1) {
      const e = incEdge[p];
      if (!eClear[e]) {
        cost += COST.hit * 2;
        if (cost >= limit) return Infinity;
      }
      const a = endA[e];
      const b = endB[e];
      const fx = eFx[e];
      const fy = eFy[e];
      const vx = eVx[e];
      const vy = eVy[e];
      const tx = eTx[e];
      const ty = eTy[e];
      const bow = eBow[e];
      const minX = eMinX[e];
      const maxX = eMaxX[e];
      const minY = eMinY[e];
      const maxY = eMaxY[e];
      for (let j = 0; j < count; j += 1) {
        if (j === a || j === b) continue;
        if (maxX < wx0[j] || minX > wx1[j] || maxY < wy0[j] || minY > wy1[j]) continue;
        if (bendCrossesRaw(fx, fy, vx, vy, tx, ty, bow, wx0[j], wy0[j], wx1[j], wy1[j])) {
          cost += COST.hit;
          if (cost >= limit) return Infinity;
        }
      }
    }

    // Soft costs: runs, bundling, length, bend, crossings
    cost += runAt(i);
    if (cost >= limit) return Infinity;
    for (let p = start; p < end; p += 1) {
      const e = incEdge[p];
      const other = incOther[p];
      cost += runAt(other) + bundled(endA[e], e) + bundled(endB[e], e);
      const length = eLen[e] * invIdeal;
      cost += COST.length * length * length + COST.bend * (1 - 2 * eBow[e]) * length;
      if (cost >= limit) return Infinity;

      const a = endA[e];
      const b = endB[e];
      const fx = eFx[e];
      const fy = eFy[e];
      const tx = eTx[e];
      const ty = eTy[e];
      const minX = eMinX[e];
      const maxX = eMaxX[e];
      const minY = eMinY[e];
      const maxY = eMaxY[e];
      const abx = tx - fx;
      const aby = ty - fy;
      for (let f = 0; f < edgeCount; f += 1) {
        if (maxX < eMinX[f] || minX > eMaxX[f] || maxY < eMinY[f] || minY > eMaxY[f]) continue;
        const c = endA[f];
        const d = endB[f];
        if (c === a || c === b || d === a || d === b) continue;
        const cx = eFx[f];
        const cy = eFy[f];
        const dx = eTx[f];
        const dy = eTy[f];
        const s1 = abx * (cy - fy) - aby * (cx - fx);
        const s2 = abx * (dy - fy) - aby * (dx - fx);
        if (s1 * s2 >= 0) continue;
        const cdx = dx - cx;
        const cdy = dy - cy;
        const s3 = cdx * (fy - cy) - cdy * (fx - cx);
        const s4 = cdx * (ty - cy) - cdy * (tx - cx);
        if (s3 * s4 < 0) {
          cost += COST.cross;
          if (cost >= limit) return Infinity;
        }
      }
    }
    return cost;
  };

  const local = (i: number): number => {
    const pre = preEdgeCost(i, xs[i], ys[i], Infinity);
    return postEdgeCost(i, pre, Infinity);
  };

  const flawedFlag = new Uint8Array(count);
  // The flawed dots that may move.
  const flawedList = new Int32Array(count);
  let flawedCount = 0;
  // How many dots are flawed, whether or not they may move.
  const findFlawed = (): number => {
    flawedFlag.fill(0);
    for (let e = 0; e < edgeCount; e += 1) {
      const a = endA[e];
      const b = endB[e];
      if (!eClear[e]) {
        flawedFlag[a] = 1;
        flawedFlag[b] = 1;
      }
      const fx = eFx[e];
      const fy = eFy[e];
      const vx = eVx[e];
      const vy = eVy[e];
      const tx = eTx[e];
      const ty = eTy[e];
      const bow = eBow[e];
      const minX = eMinX[e];
      const maxX = eMaxX[e];
      const minY = eMinY[e];
      const maxY = eMaxY[e];
      for (let j = 0; j < count; j += 1) {
        if (j === a || j === b) continue;
        if (maxX < wx0[j] || minX > wx1[j] || maxY < wy0[j] || minY > wy1[j]) continue;
        if (bendCrossesRaw(fx, fy, vx, vy, tx, ty, bow, wx0[j], wy0[j], wx1[j], wy1[j])) {
          flawedFlag[a] = 1;
          flawedFlag[b] = 1;
          flawedFlag[j] = 1;
        }
      }
    }
    for (let i = 0; i < count; i += 1) {
      const ix0 = ax0[i];
      const iy0 = ay0[i];
      const ix1 = ax1[i];
      const iy1 = ay1[i];
      for (let j = i + 1; j < count; j += 1) {
        if (ix0 < ax1[j] && ax0[j] < ix1 && iy0 < ay1[j] && ay0[j] < iy1) {
          flawedFlag[i] = 1;
          flawedFlag[j] = 1;
        }
      }
    }
    flawedCount = 0;
    let flawed = 0;
    for (let i = 0; i < count; i += 1) {
      if (!flawedFlag[i]) continue;
      flawed += 1;
      if (!only || only.has(nodes[i].id)) flawedList[flawedCount++] = i;
    }
    return flawed;
  };

  bestXs.set(xs);
  bestYs.set(ys);
  const initialFlaws = findFlawed();

  // Exact branch-and-bound Metropolis SA:
  // Pre-draw the acceptance slack `-T * ln(u)` so `before + slack` is the exact
  // upper bound on `newCost`. Any candidate exceeding that bound during
  // room/crowding/stranger-edge checks exits immediately without ever calling
  // `updateEdge` or crossing scans! Focus 75% of steps on flawed nodes.
  const steps =
    only || (initialFlaws === 0 && heat < 1)
      ? 0
      : initialFlaws === 0
        ? Math.min(48, 4 * count)
        : heat < 1
          ? Math.min(120, Math.max(40, 2 * count))
          : Math.min(480, Math.max(80, 14 * count));
  let bestCost = 0;
  for (let i = 0; steps > 0 && i < count; i += 1) bestCost += local(i);
  let current = bestCost;
  let temperature = 260 * heat;
  const cooling = steps > 0 ? Math.pow(0.5 / temperature, 1 / steps) : 1;
  const invSteps = steps > 0 ? 1 / steps : 1;
  const refreshEvery = Math.max(12, count >> 1);
  for (let step = 0; step < steps; step += 1, temperature *= cooling) {
    if (step > 0 && step % refreshEvery === 0) findFlawed();
    const i =
      flawedCount > 0 && random() < 0.75
        ? flawedList[Math.floor(random() * flawedCount)]
        : Math.floor(random() * count);
    const before = local(i);
    const ox = xs[i];
    const oy = ys[i];
    const reach = ideal * (0.6 * heat * (1 - step * invSteps) + 0.04);
    const degI = incStart[i + 1] - incStart[i];
    let nx: number;
    let ny: number;
    if (degI > 0 && random() < 0.4 * heat) {
      const p = incStart[i] + Math.floor(random() * degI);
      const o = incOther[p];
      const down = ideal * (0.5 + random() * 0.7) * (random() < 0.5 ? -1 : 1);
      nx = xs[o] + (random() - 0.5) * 2 * Math.abs(down);
      ny = ys[o] + down;
    } else {
      nx = ox + (random() * 2 - 1) * reach;
      ny = oy + (random() * 2 - 1) * reach;
    }

    const u = random();
    const slack = u > 1e-12 ? -temperature * Math.log(u) : temperature * 18;
    const limit = before + (slack < temperature * 18 ? slack : temperature * 18);

    // Pre-edge pruning before mutating node or incident edges!
    const pre = preEdgeCost(i, nx, ny, limit);
    if (pre >= limit) continue;

    saveIncident(i);
    place(i, nx, ny);
    const after = postEdgeCost(i, pre, limit);
    if (after < limit) {
      current += after - before;
      if (current < bestCost - 1e-6) {
        bestCost = current;
        bestXs.set(xs);
        bestYs.set(ys);
      }
    } else {
      restoreNodeAndIncident(i, ox, oy);
    }
  }

  for (let i = 0; i < count; i += 1) {
    xs[i] = bestXs[i];
    ys[i] = bestYs[i];
    wx0[i] = xs[i] + wOffX0[i];
    wy0[i] = ys[i] + wOffY0[i];
    wx1[i] = xs[i] + wOffX1[i];
    wy1[i] = ys[i] + wOffY1[i];
    ax0[i] = xs[i] + aOffX0[i];
    ay0[i] = ys[i] + aOffY0[i];
    ax1[i] = xs[i] + aOffX1[i];
    ay1[i] = ys[i] + aOffY1[i];
  }
  for (let e = 0; e < edgeCount; e += 1) updateEdge(e);

  // New dots among settled ones: each looks at every spot in reach, nearest
  // first, and takes the one that costs least.
  for (let i = 0; only && i < count; i += 1) {
    if (!only.has(nodes[i].id)) continue;
    const ox = xs[i];
    const oy = ys[i];
    let spotBestCost = local(i);
    let spotBestX = ox;
    let spotBestY = oy;
    for (let ring = 1; ring <= SEEK_RINGS; ring += 1) {
      for (let k = 0; k < SEEK_ANGLES; k += 1) {
        // Every other ring is turned half a step.
        const angle = ((k + (ring % 2) / 2) / SEEK_ANGLES) * Math.PI * 2;
        const sx = ox + Math.cos(angle) * ring * SEEK_STEP;
        const sy = oy + Math.sin(angle) * ring * SEEK_STEP;
        const pre = preEdgeCost(i, sx, sy, spotBestCost);
        if (pre >= spotBestCost) continue;
        place(i, sx, sy);
        const cost = postEdgeCost(i, pre, spotBestCost);
        if (cost < spotBestCost) {
          spotBestCost = cost;
          spotBestX = sx;
          spotBestY = sy;
        }
      }
    }
    place(i, spotBestX, spotBestY);
  }

  // Flaw-resolving ring & neighbour spot search with pre-edge branch-and-bound.
  // Saves incident edges ONCE per dot (preEdgeCost never reads node `i` or its
  // incident edges) and stops as soon as a round clears no additional flaws.
  const maxRounds = heat < 1 ? 1 : 4;
  const ringStep = heat < 1 ? 2 : 1;
  for (let round = 0; round < maxRounds; round += 1) {
    findFlawed();
    if (flawedCount === 0) break;
    let clearedHardFlaw = false;
    for (let fIdx = 0; fIdx < flawedCount; fIdx += 1) {
      const i = flawedList[fIdx];
      const ox = xs[i];
      const oy = ys[i];
      const startCost = local(i);
      let spotBestCost = startCost;
      let spotBestX = ox;
      let spotBestY = oy;
      let moved = false;
      let dirty = false;
      saveIncident(i);

      for (let r = 0; r < RING_RADII.length; r += 1) {
        const radius = RING_RADII[r];
        for (let k = 0; k < RING_ANGLES; k += ringStep) {
          const sx = ox + RING_COS[k] * radius;
          const sy = oy + RING_SIN[k] * radius;
          const limit = spotBestCost - 1e-6;
          const pre = preEdgeCost(i, sx, sy, limit);
          if (pre >= limit) continue;
          place(i, sx, sy);
          dirty = true;
          const cost = postEdgeCost(i, pre, limit);
          if (cost < limit) {
            spotBestCost = cost;
            spotBestX = sx;
            spotBestY = sy;
            moved = true;
          }
        }
        if (spotBestCost < COST.hit) break;
      }

      if (spotBestCost >= COST.hit) {
        const start = incStart[i];
        const end = incStart[i + 1];
        for (let p = start; p < end; p += 1) {
          const o = incOther[p];
          const xso = xs[o];
          const yso = ys[o];
          for (let d = 0; d < NEIGHBOUR_DOWN.length; d += 1) {
            const sy = yso + NEIGHBOUR_DOWN[d] * ideal;
            for (let a = 0; a < NEIGHBOUR_ACROSS.length; a += 1) {
              const sx = xso + NEIGHBOUR_ACROSS[a] * ideal;
              const limit = spotBestCost - 1e-6;
              const pre = preEdgeCost(i, sx, sy, limit);
              if (pre >= limit) continue;
              place(i, sx, sy);
              dirty = true;
              const cost = postEdgeCost(i, pre, limit);
              if (cost < limit) {
                spotBestCost = cost;
                spotBestX = sx;
                spotBestY = sy;
                moved = true;
              }
            }
          }
          if (spotBestCost < COST.hit) break;
        }
      }

      if (moved) {
        place(i, spotBestX, spotBestY);
        if (startCost - spotBestCost >= COST.hit * 0.5) clearedHardFlaw = true;
      } else if (dirty) {
        restoreNodeAndIncident(i, ox, oy);
      }
    }
    if (!clearedHardFlaw) break;
  }

  for (let i = 0; i < count; i += 1) {
    nodes[i].x = xs[i];
    nodes[i].y = ys[i];
  }
  return findFlawed();
}

// A group of thoughts that echo one another, laid out on its own: its dots
// sit relative to its own top-left corner, and `w`/`h` is what its dots and
// names cover. `flaws` counts what refining couldn't clear (nearly always 0).
export type Cluster = { nodes: LayoutNode[]; w: number; h: number; flaws: number };

// One run of the layout from the given starting points: flat-array force
// simulation (link + charge + centering + line clearance + label separation +
// room containment), then relaxation passes until settled.
function arrange(nodes: LayoutNode[], links: LayoutLink[], room: Box): Pair[] {
  const byId = new Map<string, LayoutNode>();
  for (let i = 0; i < nodes.length; i += 1) byId.set(nodes[i].id, nodes[i]);
  const pairs: Pair[] = [];
  for (let i = 0; i < links.length; i += 1) {
    const s = byId.get(links[i].sourceId);
    const t = byId.get(links[i].targetId);
    if (s && t) pairs.push([s, t]);
  }
  const st = makeArrangeState(nodes, pairs);
  const { count, edgeCount, xs, ys, vx, vy, endA, endB, bias } = st;
  const rx0 = room.x0;
  const ry0 = room.y0;
  const rx1 = room.x1;
  const ry1 = room.y1;
  const cx = (rx0 + rx1) * 0.5;
  const cy = (ry0 + ry1) * 0.5;
  const spacing = Math.sqrt(((rx1 - rx0) * (ry1 - ry0)) / count);
  const linkDist = spacing * 0.45;
  const linkStrength = 0.7;
  const chargeStrength = -spacing * 1.2;
  const xStrength = 0.05;
  const yStrength = 0.05 * Math.min(3, (rx1 - rx0) / (ry1 - ry0));
  const velocityDecay = 0.6;
  const alphaDecay = 0.06;
  const alphaMin = 0.01;

  let alpha = 1;
  let tick = 0;
  while (alpha > alphaMin) {
    tick += 1;
    alpha += (0 - alpha) * alphaDecay;
    const g = tick >= GROW_TICKS ? 1 : tick / GROW_TICKS;

    // 1. Link force
    const linkAlpha = linkStrength * alpha;
    for (let e = 0; e < edgeCount; e += 1) {
      const a = endA[e];
      const b = endB[e];
      let dx = xs[b] + vx[b] - xs[a] - vx[a];
      let dy = ys[b] + vy[b] - ys[a] - vy[a];
      let l = Math.sqrt(dx * dx + dy * dy);
      if (l < 1e-6) {
        dx = 1e-3;
        dy = 1e-3;
        l = 1.414e-3;
      }
      const k = ((l - linkDist) / l) * linkAlpha;
      const fx = dx * k;
      const fy = dy * k;
      const bBias = bias[e];
      const aBias = 1 - bBias;
      vx[b] -= fx * bBias;
      vy[b] -= fy * bBias;
      vx[a] += fx * aBias;
      vy[a] += fy * aBias;
    }

    // 2. Pairwise charge repulsion
    const chargeAlpha = chargeStrength * alpha;
    for (let i = 0; i < count; i += 1) {
      const xi = xs[i];
      const yi = ys[i];
      for (let j = i + 1; j < count; j += 1) {
        let dx = xs[j] - xi;
        let dy = ys[j] - yi;
        let d2 = dx * dx + dy * dy;
        if (d2 < 1) {
          dx = dx || 1e-3;
          dy = dy || 1e-3;
          d2 = 1;
        }
        const f = chargeAlpha / d2;
        const fx = dx * f;
        const fy = dy * f;
        vx[i] += fx;
        vy[i] += fy;
        vx[j] -= fx;
        vy[j] -= fy;
      }
    }

    // 3. Centering forces
    const xa = xStrength * alpha;
    const ya = yStrength * alpha;
    for (let i = 0; i < count; i += 1) {
      vx[i] += (cx - xs[i]) * xa;
      vy[i] += (cy - ys[i]) * ya;
    }

    // 4. Lines, names, room (clearLines runs every other tick while growing)
    if (tick >= GROW_TICKS || (tick & 1) === 0) clearLinesFlat(st, 0.28, g);
    separateFlat(st, 0.4, g);
    containFlat(st, rx0, ry0, rx1, ry1, g);

    // 5. Integrate
    for (let i = 0; i < count; i += 1) {
      vx[i] *= velocityDecay;
      vy[i] *= velocityDecay;
      xs[i] += vx[i];
      ys[i] += vy[i];
    }
  }

  const step = (withLines: boolean): boolean => {
    vx.fill(0);
    vy.fill(0);
    const lineHits = withLines ? clearLinesFlat(st, 0.25) : 0;
    const touched = separateFlat(st, 0.5);
    const clamped = containFlat(st, rx0, ry0, rx1, ry1);
    for (let i = 0; i < count; i += 1) {
      xs[i] += vx[i];
      ys[i] += vy[i];
    }
    return lineHits > 0 || touched || clamped;
  };
  for (let pass = 1; pass <= 48; pass += 1) {
    if (!step(true)) break;
  }
  for (let pass = 0; pass < 40 && step(false); pass += 1);

  for (let i = 0; i < count; i += 1) {
    nodes[i].x = xs[i];
    nodes[i].y = ys[i];
    nodes[i].vx = 0;
    nodes[i].vy = 0;
  }
  return pairs;
}

// How cleanly a run came out: names still touching, lines through a
// stranger's dot or name, lines through their own end's name, lines crossing
// each other, dots stacked in one column, and length.
function untidiness(nodes: LayoutNode[], pairs: Pair[], spacing: number): number {
  const count = nodes.length;
  const edgeCount = pairs.length;
  const index = new Map<LayoutNode, number>();
  const xs = new Float64Array(count);
  const ys = new Float64Array(count);
  const wx0 = new Float64Array(count);
  const wy0 = new Float64Array(count);
  const wx1 = new Float64Array(count);
  const wy1 = new Float64Array(count);
  const nameX0 = new Float64Array(count);
  const nameY0 = new Float64Array(count);
  const nameY1 = new Float64Array(count);
  const pad = CLEARANCE * 0.5 - 1;
  for (let i = 0; i < count; i += 1) {
    const n = nodes[i];
    index.set(n, i);
    const x = n.x ?? 0;
    const y = n.y ?? 0;
    xs[i] = x;
    ys[i] = y;
    const nb = nodeBox(n);
    wx0[i] = x + nb.x0 - pad;
    wy0[i] = y + nb.y0 - pad;
    wx1[i] = x + nb.x1 + pad;
    wy1[i] = y + nb.y1 + pad;
    const on = ownName(n);
    nameX0[i] = on.x0;
    nameY0[i] = on.y0;
    nameY1[i] = on.y1;
  }

  let total = 0;
  const invReach = 1 / (spacing * 0.45 * ALIGN_REACH);
  for (let i = 0; i < count; i += 1) {
    const ix0 = wx0[i];
    const iy0 = wy0[i];
    const ix1 = wx1[i];
    const iy1 = wy1[i];
    const xi = xs[i];
    const yi = ys[i];
    for (let k = i + 1; k < count; k += 1) {
      if (ix0 < wx1[k] && wx0[k] < ix1 && iy0 < wy1[k] && wy0[k] < iy1) total += 20;
      const adx = xi > xs[k] ? xi - xs[k] : xs[k] - xi;
      if (adx < ALIGN) {
        const ady = yi > ys[k] ? yi - ys[k] : ys[k] - yi;
        const ayFactor = 1 - ady * invReach;
        if (ayFactor > 0) total += 2 * (1 - adx * INV_ALIGN) * ayFactor;
      }
    }
  }

  const endA = new Int32Array(edgeCount);
  const endB = new Int32Array(edgeCount);
  const deg = new Int32Array(count);
  for (let e = 0; e < edgeCount; e += 1) {
    const a = index.get(pairs[e][0]) ?? 0;
    const b = index.get(pairs[e][1]) ?? 0;
    endA[e] = a;
    endB[e] = b;
    deg[a] += 1;
    deg[b] += 1;
  }
  const incStart = new Int32Array(count + 1);
  for (let i = 0; i < count; i += 1) incStart[i + 1] = incStart[i] + deg[i];
  const outDx = new Float64Array(edgeCount * 2);
  const outDy = new Float64Array(edgeCount * 2);
  const cur = new Int32Array(count);
  cur.set(incStart.subarray(0, count));
  for (let e = 0; e < edgeCount; e += 1) {
    const a = endA[e];
    const b = endB[e];
    const dx = xs[b] - xs[a];
    const dy = ys[b] - ys[a];
    const pa = cur[a]++;
    outDx[pa] = dx;
    outDy[pa] = dy;
    const pb = cur[b]++;
    outDx[pb] = -dx;
    outDy[pb] = -dy;
  }
  for (let v = 0; v < count; v += 1) {
    const start = incStart[v];
    const end = incStart[v + 1];
    let run = 0;
    for (let a = start; a < end; a += 1) {
      const ady = outDy[a];
      const adx = outDx[a];
      const aUp = 1 - (adx < 0 ? -adx : adx) / ((ady < 0 ? -ady : ady) * RUN_LEAN || 1e-9);
      if (aUp <= 0) continue;
      for (let b = a + 1; b < end; b += 1) {
        const bdy = outDy[b];
        if (ady * bdy >= 0) continue;
        const bdx = outDx[b];
        const bUp = 1 - (bdx < 0 ? -bdx : bdx) / ((bdy < 0 ? -bdy : bdy) * RUN_LEAN || 1e-9);
        if (bUp > 0) run += COST.run * aUp * bUp;
      }
    }
    total += run * 0.125;
  }

  const invSpacing = 1 / spacing;
  for (let i = 0; i < edgeCount; i += 1) {
    const a = endA[i];
    const b = endB[i];
    const ax = xs[a];
    const ay = ys[a];
    const bx = xs[b];
    const by = ys[b];
    const edx = bx - ax;
    const edy = by - ay;
    total += Math.sqrt(edx * edx + edy * edy) * invSpacing;
    for (let k = i + 1; k < edgeCount; k += 1) {
      const c = endA[k];
      const d = endB[k];
      if (a === c || a === d || b === c || b === d) continue;
      if (segmentsCrossRaw(ax, ay, bx, by, xs[c], ys[c], xs[d], ys[d])) total += 4;
    }
    let fx: number;
    let fy: number;
    let tx: number;
    let ty: number;
    let left: number;
    if (ax <= bx) {
      fx = ax;
      fy = ay;
      tx = bx;
      ty = by;
      left = a;
    } else {
      fx = bx;
      fy = by;
      tx = ax;
      ty = ay;
      left = b;
    }
    const dx = tx - fx;
    const dy = ty - fy;
    const picked = pickBowRaw(dx, dy, nameX0[left], nameY0[left], nameY1[left]);
    if (picked < 0) total += 10;
    const bow = picked >= 0 ? picked : 0;
    const vx = fx + bow * dx;
    const vy = fy + (1 - bow) * dy;
    for (let j = 0; j < count; j += 1) {
      if (j !== a && j !== b && bendCrossesRaw(fx, fy, vx, vy, tx, ty, bow, wx0[j], wy0[j], wx1[j], wy1[j])) {
        total += 6;
      }
    }
  }
  return total;
}

// Lays one group out in screen pixels, so every name's real size takes part:
// its dots spread through a room of the given shape, sized to what they
// carry, until each name has its own space, clear of other names, other dots
// and the lines.
function layoutCluster(ids: string[], links: LayoutLink[], shapes: Shape[], aspect: number): Cluster {
  const nCount = ids.length;
  let needed = 0;
  let maxW = 0;
  let maxH = 0;
  for (let i = 0; i < nCount; i += 1) {
    const nb = nodeBox(shapes[i]);
    const bw = nb.x1 - nb.x0 + CLEARANCE;
    const bh = nb.y1 - nb.y0 + CLEARANCE;
    needed += bw * bh;
    if (bw > maxW) maxW = bw;
    if (nb.y1 - nb.y0 > maxH) maxH = nb.y1 - nb.y0;
  }
  needed *= PACKING;
  const width = Math.max(maxW, Math.sqrt(needed * aspect));
  const room: Box = { x0: 0, y0: 0, x1: width, y1: Math.max(maxH, needed / width) };
  const spacing = Math.sqrt((room.x1 * room.y1) / nCount);

  const attempts = nCount <= 40 ? ATTEMPTS : nCount <= 120 ? 3 : 1;
  const maxFinalists = nCount <= 40 ? FINALISTS : 1;
  const finalists: { attempt: number; nodes: LayoutNode[]; pairs: Pair[]; score: number }[] = [];
  for (let attempt = 0; attempt < attempts; attempt += 1) {
    const nodes: LayoutNode[] = new Array(nCount);
    for (let i = 0; i < nCount; i += 1) {
      const value = hash(`${attempt}:${ids[i]}`);
      const angle = ((value % 3_600) / 3_600) * Math.PI * 2;
      const reach = 0.1 + (((value >>> 12) % 1_000) / 1_000) * 0.3;
      const shape = shapes[i];
      nodes[i] = {
        id: ids[i],
        r: shape.r,
        lines: shape.lines,
        w: shape.w,
        h: shape.h,
        voice: shape.voice,
        x: room.x1 * 0.5 + Math.cos(angle) * reach * room.x1,
        y: room.y1 * 0.5 + Math.sin(angle) * reach * room.y1,
      };
    }
    const pairs = arrange(nodes, links, room);
    const score = untidiness(nodes, pairs, spacing);
    const run = { attempt, nodes, pairs, score };
    // Keep the top `maxFinalists` lowest-score runs sorted ascending by score.
    let insertAt = finalists.length;
    while (insertAt > 0 && score < finalists[insertAt - 1].score) insertAt -= 1;
    if (insertAt < maxFinalists) {
      finalists.splice(insertAt, 0, run);
      if (finalists.length > maxFinalists) finalists.length = maxFinalists;
    }
  }

  let best: { nodes: LayoutNode[]; score: number; flaws: number } | undefined;
  for (let f = 0; f < finalists.length; f += 1) {
    const { attempt, nodes, pairs } = finalists[f];
    const flaws = refine(nodes, pairs, { ideal: spacing * 0.45, seed: hash(`${attempt}:${aspect}`), room, hold: 2, heat: 1 });
    const score = flaws * 100 + untidiness(nodes, pairs, spacing);
    if (!best || score < best.score) best = { nodes, score, flaws };
    if (flaws === 0) break;
  }
  return cornered(best?.nodes ?? [], best?.flaws ?? 0);
}

// A finished layout, moved to its own top-left corner.
function cornered(nodes: LayoutNode[], flaws: number): Cluster {
  const box = extent(nodes);
  for (let i = 0; i < nodes.length; i += 1) {
    nodes[i].x = (nodes[i].x ?? 0) - box.x0;
    nodes[i].y = (nodes[i].y ?? 0) - box.y0;
  }
  return { nodes, w: box.x1 - box.x0, h: box.y1 - box.y0, flaws };
}

// A group of thoughts that echo one another, in each shape it was laid out
// in; packing picks the one that suits its place. Since the group was last laid
// out whole, `links` are all the lines it has had and `changes` how many
// thoughts have come, gone or had their name change size. A layout kept from
// before growGroup has neither.
export type Group = { size: number; forms: Cluster[]; links?: string[]; changes?: number };

// Everything a group's layout depends on. `key` names exactly that, so a
// layout can be kept under it and found again. `near` is a layout of nearly
// the same group, when there is one.
export type GroupJob = {
  key: string;
  ids: string[];
  links: LayoutLink[];
  shapes: Shape[];
  near?: Group;
};

// Lays a group out: by fitting what changed into the layout `near` holds, or
// whole. A small group is laid out in each shape, so the groups can fill the
// room together; a large one keeps the first.
export function layoutGroup({ ids, links, shapes, near }: GroupJob): Group {
  const grown = near && growGroup(ids, links, shapes, near);
  if (grown) return grown;
  const aspects = ids.length <= SMALL_CLUSTER ? CLUSTER_ASPECTS : CLUSTER_ASPECTS.slice(0, 1);
  const forms = aspects.map((aspect) => layoutCluster(ids, links, shapes, aspect));
  // Packing chooses among the shapes that came out clean, when any did.
  const clean = forms.filter((form) => form.flaws === 0);
  return {
    size: ids.length,
    forms: clean.length > 0 ? clean : forms,
    links: links.map((link) => link.id),
    changes: 0,
  };
}

// How much of a group may come and go before it is laid out whole again:
// little enough that the map stays about as tidy as a fresh one.
const MAX_CHANGE = 0.03;

// Fits what changed into a layout of nearly the same group: each new thought
// finds a place near the ones it's linked to, and every other dot stays where
// it is. Null when that wouldn't do.
function growGroup(ids: string[], links: LayoutLink[], shapes: Shape[], near: Group): Group | null {
  if (ids.length <= GROWS_ABOVE || near.links === undefined || near.changes === undefined) return null;
  const cluster = near.forms[0];
  const old = new Map(cluster.nodes.map((node) => [node.id, node]));
  const had = new Set(near.links);
  // A new thought is placed to suit its lines, and a dismissed line that comes
  // back finds its ends where they were. Any other new line would run between
  // dots that were never placed for it.
  if (links.some((l) => !had.has(l.id) && old.has(l.sourceId) && old.has(l.targetId))) return null;
  for (const link of links) had.add(link.id);
  const dismissed = had.size - links.length;

  const current = new Set(ids);
  let { changes } = near;
  for (const id of old.keys()) if (!current.has(id)) changes += 1;
  const arrived = new Set<string>();
  const byId = new Map<string, LayoutNode>();
  const nodes = ids.map((id, i): LayoutNode => {
    const shape = shapes[i];
    const was = old.get(id);
    if (was?.w !== shape.w || was.h !== shape.h) changes += 1;
    // A name that outgrew the air around it needs a new place too.
    const stays = was !== undefined && shape.w <= was.w + CLEARANCE / 2 && shape.h <= was.h;
    if (!stays) arrived.add(id);
    const node = { id, ...shape, x: stays ? was.x : undefined, y: stays ? was.y : undefined };
    byId.set(id, node);
    return node;
  });
  if (changes + dismissed > ids.length * MAX_CHANGE) return null;

  const ideal = Math.sqrt((cluster.w * cluster.h) / cluster.nodes.length) * 0.45;
  const pairs = links.map((link): Pair => [
    byId.get(link.sourceId) as LayoutNode,
    byId.get(link.targetId) as LayoutNode,
  ]);
  // A new thought starts just below the middle of what it's linked to; one
  // linked only to other new thoughts waits until they have a place.
  let waiting = nodes.filter((node) => arrived.has(node.id));
  while (waiting.length > 0) {
    const left = waiting.filter((node) => {
      const linked = pairs.flatMap(([a, b]) => (a === node ? [b] : b === node ? [a] : []));
      const placed = linked.filter((other) => other.x !== undefined).map(pos);
      if (placed.length === 0) return true;
      node.x = placed.reduce((sum, p) => sum + p.x, 0) / placed.length + ideal * 0.5;
      node.y = placed.reduce((sum, p) => sum + p.y, 0) / placed.length + ideal;
      return false;
    });
    if (left.length === waiting.length) return null;
    waiting = left;
  }

  // The room grows with the group, to the right and down.
  const wider = Math.max(1, Math.sqrt(nodes.length / cluster.nodes.length));
  const room = { x0: 0, y0: 0, x1: cluster.w * wider, y1: cluster.h * wider };
  const flaws = refine(nodes, pairs, { ideal, seed: 1, room, hold: 5, heat: 1, only: arrived });
  return { size: ids.length, forms: [cornered(nodes, flaws)], links: [...had], changes };
}
