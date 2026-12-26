import type { api } from "@drft/backend/convex/_generated/api";
import type { FunctionReturnType } from "convex/server";

// Following the collection without being sent all of it again: rows held
// here, plus what the server says changed since, equals what
// `thoughts:collection` would answer. Pure, so that can be tested; the
// subscriptions are collectionStore.ts.

export type Collection = FunctionReturnType<typeof api.thoughts.collection>;
export type Row = Collection["thoughts"][number];
export type Snapshot = NonNullable<FunctionReturnType<typeof api.thoughts.snapshot>>;
export type Changes = NonNullable<FunctionReturnType<typeof api.thoughts.changes>>;

// The server's COLLECTION_LIMIT.
export const LIMIT = 500;

// How far before the last change seen to ask from. A change is stamped when
// its transaction starts and seen when it commits, so an earlier stamp can
// still turn up later. How much earlier is up to Convex: a mutation gets 1 s of
// its own and 15 s in the database, and conflicts older than 5 min are no
// longer resolved but refused. Only ever subtracted from the server's own
// stamps: this device's clock has no part in it.
export const OVERLAP_MS = 6 * 60_000;

/** Where to follow `changes` from. */
export type From = { epoch: number; since: number };

export type Base = {
  /** The newest change these rows include, by the server's stamp. */
  at: number;
  epoch: number;
  /** The newest open thoughts, newest first. */
  rows: Row[];
  /** Older open thoughts may exist past the last row. */
  more: boolean;
  /** False once the rows can't be brought up to date without a snapshot. */
  whole: boolean;
};

export function baseOf({ at, epoch, thoughts, more }: Snapshot): Base {
  return { at, epoch, rows: thoughts, more, whole: true };
}

export function fromOf({ at, epoch }: Base): From {
  return { epoch, since: Math.max(0, at - OVERLAP_MS) };
}

// Brings `base` up to a newer answer from `changes`, asked for from no later
// than fromOf(base). Each entry is a thought as it is now, not a step, so
// hearing one again is harmless.
export function fold(base: Base, changes: Changes): Base {
  const gone = new Set(changes.gone);
  const changed = new Map(changes.rows.map((row) => [row._id, row]));
  const rows: Row[] = [];
  for (const row of base.rows) {
    if (gone.has(row._id)) continue;
    rows.push(changed.get(row._id) ?? row);
    changed.delete(row._id);
  }

  // What is left was not in the rows: captured, woken, or older than they
  // reach — and there, others may lie between it and the last row.
  const last = base.rows.at(-1);
  const entering = [...changed.values()]
    .filter((row) => !base.more || (last && row.createdAt >= last.createdAt))
    .sort((a, b) => b.createdAt - a.createdAt);
  let tied = false;
  let i = 0;
  for (const row of entering) {
    while (i < rows.length && rows[i].createdAt > row.createdAt) i += 1;
    // Same millisecond: only the server knows which comes first.
    if (rows[i]?.createdAt === row.createdAt || rows[i - 1]?.createdAt === row.createdAt)
      tied = true;
    rows.splice(i, 0, row);
    i += 1;
  }

  const more = base.more || rows.length > LIMIT;
  if (rows.length > LIMIT) rows.length = LIMIT;
  return {
    at: Math.max(base.at, changes.at),
    epoch: base.epoch,
    rows,
    more,
    whole: base.whole && !tied && !(more && rows.length < LIMIT),
  };
}

// What this tab has done that the server hasn't answered for yet. Carried on
// the query's optimistic value, apart from the server's rows, so it is never
// folded into them or stored.
export type Local = {
  captured: Row[];
  held: ReadonlyMap<Row["_id"], number | undefined>;
};
export type LocalChanges = Changes & { local?: Local };
export type LocalSnapshot = Snapshot & { local?: Local };

export function collectionOf(
  rows: Row[],
  today: Row | null,
  local?: Local,
): Collection {
  let thoughts = rows;
  // Today's thought is often older than the rows reach; it is never missing.
  if (today && !rows.some((row) => row._id === today._id)) thoughts = [...rows, today];
  if (local)
    thoughts = [
      ...local.captured,
      ...thoughts.map((row) =>
        local.held.has(row._id) ? { ...row, heldAt: local.held.get(row._id) } : row,
      ),
    ];
  return { thoughts, resurfacedId: today?._id ?? null };
}

// The collection as this browser remembers it. `feed` is there only when the
// rows were whole and had been checked against a snapshot on `date`: without
// it they are good to paint and nothing more. (Tabs from before the feed
// read and write the same shape without it.)
export type Kept = {
  date: string;
  answer: Collection;
  feed?: { at: number; epoch: number; more: boolean };
};

const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null;

export function parseKept(value: unknown): Kept | undefined {
  if (!isObject(value) || typeof value.date !== "string") return undefined;
  const { answer, feed } = value;
  if (!isObject(answer) || !Array.isArray(answer.thoughts)) return undefined;
  const rowsAreRows = answer.thoughts.every(
    (row: unknown) =>
      isObject(row) &&
      typeof row._id === "string" &&
      typeof row.preview === "string" &&
      typeof row.createdAt === "number" &&
      (row.heldAt === undefined || typeof row.heldAt === "number"),
  );
  if (!rowsAreRows) return undefined;
  const kept: Kept = { date: value.date, answer: answer as Collection };
  if (
    isObject(feed) &&
    typeof feed.at === "number" &&
    typeof feed.epoch === "number" &&
    typeof feed.more === "boolean"
  )
    kept.feed = { at: feed.at, epoch: feed.epoch, more: feed.more };
  return kept;
}

export function keptBase(kept: Kept): Base | undefined {
  if (!kept.feed) return undefined;
  // Past the limit there is only today's thought, carried in.
  return { ...kept.feed, rows: kept.answer.thoughts.slice(0, LIMIT), whole: true };
}
