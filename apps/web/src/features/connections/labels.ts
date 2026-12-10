import { HALO, LABEL_GAP, type LayoutNode, type ViewTransform } from "./geometry";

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
  const scale = view.scale;
  const firstSet = new Set(first);
  const halo = HALO * 0.5;

  // Precompute scaled dot positions and expanded dot boxes in flat typed arrays.
  const px = new Float64Array(count);
  const py = new Float64Array(count);
  const dx0 = new Float64Array(count);
  const dy0 = new Float64Array(count);
  const dx1 = new Float64Array(count);
  const dy1 = new Float64Array(count);
  const dotNear = new Uint8Array(count);
  const byIdIndex = new Map<string, number>();

  for (let i = 0; i < count; i += 1) {
    const n = nodes[i];
    byIdIndex.set(n.id, i);
    const x = (n.x ?? 0) * scale;
    const y = (n.y ?? 0) * scale;
    const r = n.r + 2;
    px[i] = x;
    py[i] = y;
    dx0[i] = x - r;
    dy0[i] = y - r;
    dx1[i] = x + r;
    dy1[i] = y + r;
    dotNear[i] = firstSet.has(n.id) ? 1 : 0;
  }

  const rest: number[] = [];
  for (let i = 0; i < count; i += 1) {
    const id = nodes[i].id;
    if (!firstSet.has(id) && (!among || among.has(id))) rest.push(i);
  }
  rest.sort((a, b) => {
    const ida = nodes[a].id;
    const idb = nodes[b].id;
    return (
      (degree.get(idb) ?? 0) - (degree.get(ida) ?? 0) ||
      (createdAt.get(idb) ?? 0) - (createdAt.get(ida) ?? 0)
    );
  });

  const order: number[] = [];
  for (let i = 0; i < first.length; i += 1) {
    const idx = byIdIndex.get(first[i]);
    if (idx !== undefined) order.push(idx);
  }
  for (let i = 0; i < rest.length; i += 1) order.push(rest[i]);

  const placedX0 = new Float64Array(order.length);
  const placedY0 = new Float64Array(order.length);
  const placedX1 = new Float64Array(order.length);
  const placedY1 = new Float64Array(order.length);
  let placedCount = 0;
  const result = new Set<string>();

  for (let o = 0; o < order.length; o += 1) {
    const idx = order[o];
    const n = nodes[idx];
    const x = px[idx];
    const y = py[idx];
    const lx = x + n.r + LABEL_GAP;
    const nx0 = lx - halo;
    const ny0 = y - n.h * 0.5 - halo;
    const nx1 = lx + n.w + halo;
    const ny1 = y + n.h * 0.5 + halo;
    const near = dotNear[idx] === 1;

    let blocked = false;
    for (let p = 0; p < placedCount; p += 1) {
      if (nx0 < placedX1[p] && placedX0[p] < nx1 && ny0 < placedY1[p] && placedY0[p] < ny1) {
        blocked = true;
        break;
      }
    }
    if (!blocked) {
      for (let d = 0; d < count; d += 1) {
        if (d === idx || (near && dotNear[d] === 0)) continue;
        if (nx0 < dx1[d] && dx0[d] < nx1 && ny0 < dy1[d] && dy0[d] < ny1) {
          blocked = true;
          break;
        }
      }
    }
    if (!blocked || (o === 0 && first.length > 0)) {
      placedX0[placedCount] = nx0 - 2;
      placedY0[placedCount] = ny0 - 2;
      placedX1[placedCount] = nx1 + 2;
      placedY1[placedCount] = ny1 + 2;
      placedCount += 1;
      result.add(n.id);
    }
  }
  return result;
}
