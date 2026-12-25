import { useDeferredValue, useMemo, useState } from "react";
import type { Group } from "./format";

type Groups<T> = { group: Group; rows: T[] }[];

// The shortest row either list draws is the rail's, 40px; a home row is 50px
// or more. Dividing the window by it can only overcount what fits on screen,
// and the spare rows cover a first flick of the finger.
const SHORTEST_ROW_PX = 40;
const SPARE_ROWS = 10;

export function firstRowCount(viewportHeight: number): number {
  return Math.ceil(viewportHeight / SHORTEST_ROW_PX) + SPARE_ROWS;
}

// The last row of the first `count`, or null when the list is no longer
// than that and there is nothing to put off.
export function edgeOf<T extends { _id: string }>(
  groups: Groups<T>,
  count: number,
): string | null {
  let left = count;
  if (groups.reduce((n, g) => n + g.rows.length, 0) <= count) return null;
  for (const { rows } of groups) {
    if (left <= rows.length) return rows[left - 1]._id;
    left -= rows.length;
  }
  return null;
}

// Every row down to `edge`, in the same groups. The edge is a row rather
// than a count so a thought captured meanwhile adds a row at the top without
// pushing one off the bottom; if the edge row itself has gone, everything.
export function through<T extends { _id: string }>(
  groups: Groups<T>,
  edge: string,
): Groups<T> {
  const out: Groups<T> = [];
  for (const g of groups) {
    const at = g.rows.findIndex((row) => row._id === edge);
    if (at === -1) {
      out.push(g);
      continue;
    }
    out.push({ group: g.group, rows: g.rows.slice(0, at + 1) });
    return out;
  }
  return groups;
}

// The rows to draw now. A list that is already there when its owner mounts
// (the remembered collection, on every visit after the first) starts as the
// rows that can be on screen, so the capture field paints without waiting
// for up to 500 rows under it; the rest follow in a deferred render that
// yields to typing. `all` asks for everything at once — a scroll position
// about to be restored needs the full height to land on.
//
// Only what is drawn is trimmed: anything that walks the list (j/k) reads
// the full groups, not these.
export function useFirstRows<T extends { _id: string }>(
  groups: Groups<T>,
  all = false,
): Groups<T> {
  const [edge] = useState(() =>
    all ? null : edgeOf(groups, firstRowCount(window.innerHeight)),
  );
  const settled = useDeferredValue(true, edge === null);
  return useMemo(
    () => (settled || edge === null ? groups : through(groups, edge)),
    [settled, edge, groups],
  );
}
