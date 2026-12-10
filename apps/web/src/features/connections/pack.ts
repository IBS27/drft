// Places the finished groups in the room. Light next to laying a group out,
// and it depends on the window, so it runs on the page: a resize only packs
// the groups again.
import { refine, type Cluster, type Group } from "./cluster";
import {
  bendCrossesRaw,
  CLEARANCE,
  EDGE_CLEAR,
  extent,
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

// Spans the groups across `width` by widening the clear gutters between
// groups that sit side by side, each by at most MAX_SPREAD.
function spread(placed: Placed[], width: number) {
  const runs: [number, number][] = [];
  const sorted = [...placed].sort((a, b) => a.x0 - b.x0);
  for (let i = 0; i < sorted.length; i += 1) {
    const p = sorted[i];
    const last = runs[runs.length - 1];
    if (last && p.x0 < last[1]) last[1] = Math.max(last[1], p.x1);
    else runs.push([p.x0, p.x1]);
  }
  const extra = width - (runs[runs.length - 1][1] - runs[0][0]);
  if (runs.length < 2 || extra <= 0) return;
  const step = Math.min(MAX_SPREAD, extra / (runs.length - 1));
  for (let i = 0; i < placed.length; i += 1) {
    const p = placed[i];
    let shift = 0;
    for (let r = 0; r < runs.length; r += 1) {
      if (p.x0 >= runs[r][0] && p.x1 <= runs[r][1]) {
        shift = r * step;
        break;
      }
    }
    p.x0 += shift;
    p.x1 += shift;
  }
}

type Placed = Box & { cluster: Cluster };

// Zero-allocation quadrant imbalance for `placed` plus an optional extra box
// inside the known bounding box [x0, y0, x1, y1].
function imbalanceWith(
  placed: Placed[],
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

  for (let i = 0; i < placed.length; i += 1) {
    const b = placed[i];
    const bx0 = b.x0;
    const by0 = b.y0;
    const bx1 = b.x1;
    const by1 = b.y1;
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

// Packs the groups around the largest, each set, in whichever of its shapes
// suits best, beside one already placed with `gap` between them. The best
// spot keeps the whole map within the room and of the room's shape, leaves
// the fewest empty corners, and sits nearest the middle.
function pack(groups: Group[], gap: number, room: { w: number; h: number }, lead: number): Placed[] {
  const order = [...groups].sort(
    (a, b) => b.size - a.size || b.forms[0].w * b.forms[0].h - a.forms[0].w * a.forms[0].h,
  );
  const placed: Placed[] = [];
  let boundX0 = 0;
  let boundY0 = 0;
  let boundX1 = 0;
  let boundY1 = 0;
  let filled = 0;
  const pad = gap - 0.5;
  const roomAspect = room.w / room.h;
  const invRoomW = 1 / room.w;
  const invRoomH = 1 / room.h;

  // Scratch candidate coordinates (3 x-aligned, 3 y-aligned)
  const candX = new Float64Array(3);
  const candY = new Float64Array(3);

  const testSpot = (
    sx: number,
    sy: number,
    w: number,
    h: number,
    clusterArea: number,
  ): number => {
    const bx0 = sx;
    const by0 = sy;
    const bx1 = sx + w;
    const by1 = sy + h;
    const gx0 = bx0 - pad;
    const gy0 = by0 - pad;
    const gx1 = bx1 + pad;
    const gy1 = by1 + pad;
    for (let i = 0; i < placed.length; i += 1) {
      const o = placed[i];
      if (gx0 < o.x1 && o.x0 < gx1 && gy0 < o.y1 && o.y0 < gy1) return Infinity;
    }
    const nx0 = boundX0 < bx0 ? boundX0 : bx0;
    const ny0 = boundY0 < by0 ? boundY0 : by0;
    const nx1 = boundX1 > bx1 ? boundX1 : bx1;
    const ny1 = boundY1 > by1 ? boundY1 : by1;
    const bw = nx1 - nx0;
    const bh = ny1 - ny0;
    const across = bw * invRoomW;
    const down = bh * invRoomH;
    const over = across > down ? (across > 1 ? across : 1) : (down > 1 ? down : 1);
    const empty = 1 - (filled + clusterArea) / (bw * bh);
    const mx = (bx0 + bx1) * 0.5 * invRoomW;
    const my = (by0 + by1) * 0.5 * invRoomH;
    const middle = Math.hypot(mx, my);
    const shapeMiss = Math.abs(Math.log(bw / bh / roomAspect));
    const imb = imbalanceWith(placed, nx0, ny0, nx1, ny1, bx0, by0, bx1, by1, true);
    return over * 20 + shapeMiss * 4 + empty * 6 + imb * 6 + middle;
  };

  for (let gIdx = 0; gIdx < order.length; gIdx += 1) {
    const group = order[gIdx];
    if (placed.length === 0) {
      const cluster = group.forms[Math.min(lead, group.forms.length - 1)];
      const hw = cluster.w * 0.5;
      const hh = cluster.h * 0.5;
      placed.push({ x0: -hw, y0: -hh, x1: hw, y1: hh, cluster });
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
      for (let pi = 0; pi < placed.length; pi += 1) {
        const p = placed[pi];
        candX[0] = p.x0;
        candX[1] = (p.x0 + p.x1 - w) * 0.5;
        candX[2] = p.x1 - w;
        candY[0] = p.y0;
        candY[1] = (p.y0 + p.y1 - h) * 0.5;
        candY[2] = p.y1 - h;

        const rightX = p.x1 + gap;
        const leftX = p.x0 - gap - w;
        for (let k = 0; k < 3; k += 1) {
          const sy = candY[k];
          let s = testSpot(rightX, sy, w, h, clusterArea);
          if (s < bestScore) {
            bestScore = s;
            bestX = rightX;
            bestY = sy;
            bestCluster = cluster;
          }
          s = testSpot(leftX, sy, w, h, clusterArea);
          if (s < bestScore) {
            bestScore = s;
            bestX = leftX;
            bestY = sy;
            bestCluster = cluster;
          }
        }
        const botY = p.y1 + gap;
        const topY = p.y0 - gap - h;
        for (let k = 0; k < 3; k += 1) {
          const sx = candX[k];
          let s = testSpot(sx, botY, w, h, clusterArea);
          if (s < bestScore) {
            bestScore = s;
            bestX = sx;
            bestY = botY;
            bestCluster = cluster;
          }
          s = testSpot(sx, topY, w, h, clusterArea);
          if (s < bestScore) {
            bestScore = s;
            bestX = sx;
            bestY = topY;
            bestCluster = cluster;
          }
        }
      }
    }
    if (!bestCluster) continue;
    const x1 = bestX + bestCluster.w;
    const y1 = bestY + bestCluster.h;
    placed.push({ x0: bestX, y0: bestY, x1, y1, cluster: bestCluster });
    filled += bestCluster.w * bestCluster.h;
    if (bestX < boundX0) boundX0 = bestX;
    if (bestY < boundY0) boundY0 = bestY;
    if (x1 > boundX1) boundX1 = x1;
    if (y1 > boundY1) boundY1 = y1;
  }

  // Each group then drifts toward the map's middle as far as its
  // neighbours allow, so no corner of the map sits empty while another
  // is crowded.
  const midX = (boundX0 + boundX1) * 0.5;
  const midY = (boundY0 + boundY1) * 0.5;
  for (let round = 0; round < 3; round += 1) {
    for (let i = 0; i < placed.length; i += 1) {
      const p = placed[i];
      // y axis
      const targetY = midY - (p.y0 + p.y1) * 0.5;
      for (let step = targetY; Math.abs(step) >= 1; step *= 0.5) {
        const my0 = p.y0 + step - pad;
        const my1 = p.y1 + step + pad;
        const mx0 = p.x0 - pad;
        const mx1 = p.x1 + pad;
        let hit = false;
        for (let j = 0; j < placed.length; j += 1) {
          if (j === i) continue;
          const o = placed[j];
          if (mx0 < o.x1 && o.x0 < mx1 && my0 < o.y1 && o.y0 < my1) {
            hit = true;
            break;
          }
        }
        if (!hit) {
          p.y0 += step;
          p.y1 += step;
          break;
        }
      }
      // x axis
      const targetX = midX - (p.x0 + p.x1) * 0.5;
      for (let step = targetX; Math.abs(step) >= 1; step *= 0.5) {
        const mx0 = p.x0 + step - pad;
        const mx1 = p.x1 + step + pad;
        const my0 = p.y0 - pad;
        const my1 = p.y1 + pad;
        let hit = false;
        for (let j = 0; j < placed.length; j += 1) {
          if (j === i) continue;
          const o = placed[j];
          if (mx0 < o.x1 && o.x0 < mx1 && my0 < o.y1 && o.y0 < my1) {
            hit = true;
            break;
          }
        }
        if (!hit) {
          p.x0 += step;
          p.x1 += step;
          break;
        }
      }
    }
  }
  return placed;
}

// Every flaw a finished map shows: lines under a name or through a dot,
// and dots-and-names crowding.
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
  const halfClear = CLEARANCE * 0.5;

  for (let i = 0; i < n; i += 1) {
    const node = nodes[i];
    index.set(node, i);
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
    for (let j = 0; j < n; j += 1) {
      if (j !== a && j !== b && bendCrossesRaw(fx, fy, vx, vy, tx, ty, bow, wx0[j], wy0[j], wx1[j], wy1[j])) {
        count += 1;
      }
    }
  }
  for (let i = 0; i < n; i += 1) {
    const ix0 = ax0[i];
    const iy0 = ay0[i];
    const ix1 = ax1[i];
    const iy1 = ay1[i];
    for (let j = i + 1; j < n; j += 1) {
      if (ix0 < ax1[j] && ax0[j] < ix1 && iy0 < ay1[j] && ay0[j] < iy1) count += 1;
    }
  }
  return count;
}

// Spreads the dots (not their names) across, from the leftmost, until the
// map spans `width`, or as near as it can without a new flaw.
function stretch(nodes: LayoutNode[], pairs: Pair[], width: number) {
  const box = extent(nodes);
  if (box.x1 - box.x0 >= width - 0.5) return;
  let left = Infinity;
  const xs = new Float64Array(nodes.length);
  for (let i = 0; i < nodes.length; i += 1) {
    const x = nodes[i].x ?? 0;
    xs[i] = x;
    if (x < left) left = x;
  }
  const apply = (k: number) => {
    for (let i = 0; i < nodes.length; i += 1) nodes[i].x = left + (xs[i] - left) * k;
  };
  let lo = 1;
  let hi = 1.3;
  for (let step = 0; step < 24; step += 1) {
    const k = (lo + hi) * 0.5;
    apply(k);
    const spanned = extent(nodes);
    if (spanned.x1 - spanned.x0 > width) hi = k;
    else lo = k;
  }
  apply(1);
  const before = flawCount(nodes, pairs);
  for (let k = lo; k > 1.001; k = 1 + (k - 1) * 0.5) {
    apply(k);
    if (flawCount(nodes, pairs) <= before) return;
  }
  apply(1);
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
  const leads = groups.reduce((a, b) => (b.size > a.size ? b : a)).forms.length;
  let best: { placed: Placed[]; scale: number; score: number } | undefined;
  for (let lead = 0; lead < leads; lead += 1) {
    let widest: { placed: Placed[]; scale: number; bw: number; bh: number; x0: number; y0: number; x1: number; y1: number } | undefined;
    for (const gap of CLUSTER_GAPS) {
      const placed = pack(groups, gap, room, lead);
      let x0 = Infinity;
      let y0 = Infinity;
      let x1 = -Infinity;
      let y1 = -Infinity;
      for (let i = 0; i < placed.length; i += 1) {
        const p = placed[i];
        if (p.x0 < x0) x0 = p.x0;
        if (p.y0 < y0) y0 = p.y0;
        if (p.x1 > x1) x1 = p.x1;
        if (p.y1 > y1) y1 = p.y1;
      }
      const bw = x1 - x0;
      const bh = y1 - y0;
      const scale = Math.max(MIN_SCALE, Math.min(1, room.w / bw, room.h / bh));
      if (!widest || scale > widest.scale + 0.001) widest = { placed, scale, bw, bh, x0, y0, x1, y1 };
      if (scale >= 1) break;
    }
    if (!widest) continue;
    const { placed, scale, bw, bh, x0, y0, x1, y1 } = widest;
    let filled = 0;
    for (let i = 0; i < placed.length; i += 1) {
      const p = placed[i];
      filled += (p.x1 - p.x0) * (p.y1 - p.y0);
    }
    const score =
      (1 - scale) * 60 +
      Math.abs(Math.log(bw / bh / (room.w / room.h))) * 4 +
      (1 - filled / (bw * bh)) * 6 +
      imbalanceWith(placed, x0, y0, x1, y1, 0, 0, 0, 0, false) * 6 +
      (1 - Math.min(1, (bw * bh) / (room.w * room.h))) * 3 +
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
      nodes.push({ ...n, x: (p.x0 + (n.x ?? 0)) * scale, y: (p.y0 + (n.y ?? 0)) * scale });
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
  for (let i = 0; i < nodes.length; i += 1) {
    nodes[i].x = (nodes[i].x ?? 0) * invScale;
    nodes[i].y = (nodes[i].y ?? 0) * invScale;
  }
  const box = extent(nodes.map((n) => ({ ...n, x: (n.x ?? 0) * scale, y: (n.y ?? 0) * scale })));
  return {
    nodes,
    links,
    fit: {
      scale,
      x: column.x0 - box.x0,
      y: FRAME.top - box.y0,
    },
    bottom: FRAME.top + box.y1 - box.y0,
  };
}
