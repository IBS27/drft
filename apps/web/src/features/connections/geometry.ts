// The shapes the connections map is drawn in, and the plain geometry every
// part of its layout shares. Nothing here touches the DOM, so the layout can
// run on a worker (layout.worker.ts) as well as on the page.
import type { SimulationLinkDatum, SimulationNodeDatum } from "d3-force";

export type Box = { x0: number; y0: number; x1: number; y1: number };
export type Point = { x: number; y: number };
export type ViewTransform = { x: number; y: number; scale: number };

// How a name is set. Every name is laid out alike; the thought back today is
// drawn a little firmer (ConnectionsGraph), as the legend's first entry says.
export type Voice = { size: number; leading: number };

// A dot and its name, as they sit on screen. Names always read to the
// right of their dot, so a glance down any column reads one way. `w` has room
// for the name in either weight (measure.ts).
export type Shape = { r: number; lines: string[]; w: number; h: number; voice: Voice };

// A thought as the layout moves it: its dot and name, and where it sits.
export type LayoutNode = SimulationNodeDatum & Shape & { id: string };

export type LayoutLink = SimulationLinkDatum<LayoutNode> & {
  id: string;
  sourceId: string;
  targetId: string;
};

export type Pair = [LayoutNode, LayoutNode];

// A group larger than this takes long enough to lay out whole that a change
// is fitted into the layout it already has (cluster.ts).
export const GROWS_ABOVE = 100;

export const MIN_SCALE = 0.36;
export const MAX_SCALE = 3.2;

// Names and dots keep their size on screen; zoom changes only the spacing.
export const LABEL_GAP = 7;
// The paper-coloured outline drawn behind each letter (its stroke width).
export const HALO = 4;
// The air a line keeps from a stranger's dot and name, and from its own
// end's name.
export const EDGE_CLEAR = 8;
const OWN_CLEAR = 5;
// The least air between one dot-and-name and the next.
export const CLEARANCE = 20;
// Vertical gap between the fitted map and its legend below.
export const LEGEND_GAP = 32;

export function hash(value: string): number {
  let result = 2166136261;
  for (let i = 0; i < value.length; i += 1) {
    result ^= value.charCodeAt(i);
    result = Math.imul(result, 16777619);
  }
  return result >>> 0;
}

// A dot with its name beside it, relative to the dot.
export function nodeBox(n: Shape): Box {
  const half = Math.max(n.r, n.h / 2);
  return { x0: -n.r, y0: -half, x1: n.r + LABEL_GAP + n.w, y1: half };
}

// Just the name, with its halo, relative to the dot.
export function labelBox(n: Shape): Box {
  const x = n.r + LABEL_GAP;
  const halo = HALO / 2;
  return { x0: x - halo, y0: -n.h / 2 - halo, x1: x + n.w + halo, y1: n.h / 2 + halo };
}

export const at = (box: Box, x: number, y: number): Box => ({
  x0: box.x0 + x,
  y0: box.y0 + y,
  x1: box.x1 + x,
  y1: box.y1 + y,
});

export const grow = (box: Box, by: number): Box => ({
  x0: box.x0 - by,
  y0: box.y0 - by,
  x1: box.x1 + by,
  y1: box.y1 + by,
});

export const overlaps = (a: Box, b: Box) =>
  a.x0 < b.x1 && b.x0 < a.x1 && a.y0 < b.y1 && b.y0 < a.y1;

// Zero-allocation Liang–Barsky segment-box intersection.
export function crossesRaw(
  ax: number,
  ay: number,
  bx: number,
  by: number,
  x0: number,
  y0: number,
  x1: number,
  y1: number,
): boolean {
  const dx = bx - ax;
  const dy = by - ay;
  let t0 = 0;
  let t1 = 1;

  // Plane 1: -dx, ax - x0
  if (dx === 0) {
    if (ax < x0 || ax > x1) return false;
  } else {
    const invDx = 1 / dx;
    let tx0 = (x0 - ax) * invDx;
    let tx1 = (x1 - ax) * invDx;
    if (tx0 > tx1) {
      const tmp = tx0;
      tx0 = tx1;
      tx1 = tmp;
    }
    if (tx0 > t0) t0 = tx0;
    if (tx1 < t1) t1 = tx1;
    if (t0 > t1) return false;
  }

  // Plane 2: -dy, ay - y0
  if (dy === 0) {
    if (ay < y0 || ay > y1) return false;
  } else {
    const invDy = 1 / dy;
    let ty0 = (y0 - ay) * invDy;
    let ty1 = (y1 - ay) * invDy;
    if (ty0 > ty1) {
      const tmp = ty0;
      ty0 = ty1;
      ty1 = tmp;
    }
    if (ty0 > t0) t0 = ty0;
    if (ty1 < t1) t1 = ty1;
    if (t0 > t1) return false;
  }

  return true;
}

// Whether a line segment passes through a box (Liang–Barsky clipping).
export function crosses(a: Point, b: Point, box: Box): boolean {
  return crossesRaw(a.x, a.y, b.x, b.y, box.x0, box.y0, box.x1, box.y1);
}

export const pos = (n: LayoutNode): Point => ({ x: n.x ?? 0, y: n.y ?? 0 });

// Names read to the right of their dots, so a line leaving a dot to the
// right, near level, would run under that dot's own name. A line therefore
// bends just as much as it must: it leaves its left-hand dot more upright
// and comes into the other end more level. `bow` sets the bend, from 0.5
// (straight) down to 0 (leaving straight up or down).
export const BOWS = [0.5, 0.36, 0.24, 0.12, 0];
// Precomputed quadratic Bezier basis weights for t = k / 6 (k = 1..6).
const BEND_STEPS = 6;
const BEZ_UU = new Float64Array(BEND_STEPS);
const BEZ_UT2 = new Float64Array(BEND_STEPS);
const BEZ_TT = new Float64Array(BEND_STEPS);
for (let k = 1; k <= BEND_STEPS; k += 1) {
  const t = k / BEND_STEPS;
  const u = 1 - t;
  BEZ_UU[k - 1] = u * u;
  BEZ_UT2[k - 1] = 2 * u * t;
  BEZ_TT[k - 1] = t * t;
}

export type Bend = { from: Point; via: Point; to: Point; bow: number; clear: boolean };

// The name beside a dot, relative to the dot, as a line must keep off it.
export const ownName = (n: Shape): Box => grow(labelBox(n), OWN_CLEAR - HALO / 2);

// Whether a line from a dot to a point `dx` right and `dy` down, bent by
// `bow`, keeps off the dot's own name (given by nameX0, nameY0, nameY1).
export function passesRaw(
  dx: number,
  dy: number,
  bow: number,
  nameX0: number,
  nameY0: number,
  nameY1: number,
): boolean {
  if (dx <= nameX0) return true;
  const k = nameX0 / dx;
  const a = 1 - 2 * bow;
  const t = a < 1e-9 ? k / (2 * bow) : (-2 * bow + Math.sqrt(4 * bow * bow + 4 * a * k)) / (2 * a);
  const y = dy * ((2 * bow - 1) * t * t + 2 * (1 - bow) * t);
  return y <= nameY0 || y >= nameY1;
}

// Precomputed constants for the 3 intermediate bows [0.36, 0.24, 0.12].
const B1_2B = 0.72;
const B1_4BB = 0.5184;
const B1_4A = 1.12;
const B1_INV2A = 1 / 0.56;
const B2_2B = 0.48;
const B2_4BB = 0.2304;
const B2_4A = 2.08;
const B2_INV2A = 1 / 1.04;
const B3_2B = 0.24;
const B3_4BB = 0.0576;
const B3_4A = 3.04;
const B3_INV2A = 1 / 1.52;

// Unrolled zero-alloc bow selection for BOWS = [0.5, 0.36, 0.24, 0.12, 0].
// Returns the clearest bow value, or -1 if none clears.
export function pickBowRaw(
  dx: number,
  dy: number,
  nameX0: number,
  nameY0: number,
  nameY1: number,
): number {
  if (dx <= nameX0) return 0.5;
  const k = nameX0 / dx;
  // bow = 0.5 (straight line, no sqrt)
  const y0 = dy * k;
  if (y0 <= nameY0 || y0 >= nameY1) return 0.5;
  if (dy === 0) return -1;
  // Fast rejection: bow = 0 gives the steepest possible exit (y = dy * (2*sqrt(k) - k)).
  // If even bow = 0 cannot clear the label, none of the milder bows can either.
  const sqrtK = Math.sqrt(k);
  const yMax = dy * (2 * sqrtK - k);
  if (yMax > nameY0 && yMax < nameY1) return -1;
  // bow = 0.36
  const t1 = (-B1_2B + Math.sqrt(B1_4BB + B1_4A * k)) * B1_INV2A;
  const y1 = dy * (-0.28 * t1 * t1 + 1.28 * t1);
  if (y1 <= nameY0 || y1 >= nameY1) return 0.36;
  // bow = 0.24
  const t2 = (-B2_2B + Math.sqrt(B2_4BB + B2_4A * k)) * B2_INV2A;
  const y2 = dy * (-0.52 * t2 * t2 + 1.52 * t2);
  if (y2 <= nameY0 || y2 >= nameY1) return 0.24;
  // bow = 0.12
  const t3 = (-B3_2B + Math.sqrt(B3_4BB + B3_4A * k)) * B3_INV2A;
  const y3 = dy * (-0.76 * t3 * t3 + 1.76 * t3);
  if (y3 <= nameY0 || y3 >= nameY1) return 0.12;
  // bow = 0 (already verified to clear above)
  return 0;
}

// The line between two dots, bent as little as clears the left dot's name.
export function bend(p: Point, pName: Box, q: Point, qName: Box): Bend {
  let from: Point;
  let to: Point;
  let name: Box;
  if (p.x <= q.x) {
    from = p;
    to = q;
    name = pName;
  } else {
    from = q;
    to = p;
    name = qName;
  }
  const dx = to.x - from.x;
  const dy = to.y - from.y;
  const picked = pickBowRaw(dx, dy, name.x0, name.y0, name.y1);
  const clear = picked >= 0;
  const b = clear ? picked : 0;
  return { from, via: { x: from.x + b * dx, y: from.y + (1 - b) * dy }, to, bow: b, clear };
}

// Zero-allocation bent-line-vs-box intersection test.
export function bendCrossesRaw(
  fx: number,
  fy: number,
  vx: number,
  vy: number,
  tx: number,
  ty: number,
  bow: number,
  x0: number,
  y0: number,
  x1: number,
  y1: number,
): boolean {
  // Fast AABB rejection
  const maxX = fx > vx ? (fx > tx ? fx : tx) : (vx > tx ? vx : tx);
  if (maxX < x0) return false;
  const minX = fx < vx ? (fx < tx ? fx : tx) : (vx < tx ? vx : tx);
  if (minX > x1) return false;
  const maxY = fy > vy ? (fy > ty ? fy : ty) : (vy > ty ? vy : ty);
  if (maxY < y0) return false;
  const minY = fy < vy ? (fy < ty ? fy : ty) : (vy < ty ? vy : ty);
  if (minY > y1) return false;

  // When bow === 0.5, via is the exact midpoint of (from, to), so the
  // quadratic Bezier is collinear with the straight segment from -> to.
  if (bow === 0.5) {
    return crossesRaw(fx, fy, tx, ty, x0, y0, x1, y1);
  }

  let px = fx;
  let py = fy;
  for (let k = 0; k < BEND_STEPS; k += 1) {
    const uu = BEZ_UU[k];
    const ut2 = BEZ_UT2[k];
    const tt = BEZ_TT[k];
    const nx = uu * fx + ut2 * vx + tt * tx;
    const ny = uu * fy + ut2 * vy + tt * ty;
    if (crossesRaw(px, py, nx, ny, x0, y0, x1, y1)) return true;
    px = nx;
    py = ny;
  }
  return false;
}

// Whether a bent line passes through a box.
export function bendCrosses(line: Bend, box: Box): boolean {
  const { from, via, to, bow } = line;
  return bendCrossesRaw(from.x, from.y, via.x, via.y, to.x, to.y, bow, box.x0, box.y0, box.x1, box.y1);
}

// What a set of dots and names covers.
export function extent(nodes: LayoutNode[]): Box {
  let x0 = Infinity;
  let y0 = Infinity;
  let x1 = -Infinity;
  let y1 = -Infinity;
  for (let i = 0; i < nodes.length; i += 1) {
    const n = nodes[i];
    const x = n.x ?? 0;
    const y = n.y ?? 0;
    const half = n.r > n.h * 0.5 ? n.r : n.h * 0.5;
    const bx0 = x - n.r;
    const by0 = y - half;
    const bx1 = x + n.r + LABEL_GAP + n.w;
    const by1 = y + half;
    if (bx0 < x0) x0 = bx0;
    if (by0 < y0) y0 = by0;
    if (bx1 > x1) x1 = bx1;
    if (by1 > y1) y1 = by1;
  }
  return { x0, y0, x1, y1 };
}
