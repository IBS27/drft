// The collection every screenshot shows. The return types come from the
// backend, so a query that changes shape fails the typecheck here.
import type { api } from "@drft/backend/convex/_generated/api";
import type { Id } from "@drft/backend/convex/_generated/dataModel";
import type { FunctionReturnType } from "convex/server";

type Thoughts = typeof api.thoughts;
type View = NonNullable<FunctionReturnType<Thoughts["view"]>>;

const DAY = 86_400_000;
// run.ts fixes the browser's clock to a constant, so ages never change.
const now = Date.now();

type Fixture = { text: string; daysAgo: number; held?: number; rested?: number; restingNote?: string; notes?: string };

const FIXTURES: Fixture[] = [
  { text: "what if onboarding is just the product, slowed down", daysAgo: 0.02 },
  { text: "a garden you can only visit in the rain", daysAgo: 0.1, held: 0.05, notes: "The gate is unlocked by the sound of it." },
  { text: "recipes as version control: forks & merges", daysAgo: 1.2 },
  { text: "attention is a garden, not a mine", daysAgo: 2, held: 1, notes: "You can't extract it. You can only tend it and see what comes back next season." },
  { text: "a library that lends out afternoons", daysAgo: 3 },
  { text: "maps that show how long people stayed instead of how fast they passed through, drawn from the benches rather than the roads, so the widest lines are the places somebody sat down and forgot what they had been on their way to do", daysAgo: 4 },
  { text: "the best interviews are mostly edited silence", daysAgo: 9, held: 5 },
  { text: "letters you write to a place", daysAgo: 11 },
  { text: "everyone's second language is autocomplete", daysAgo: 18 },
  { text: "a commute you choose is a walk", daysAgo: 30, held: 12 },
  { text: "museum of things people almost threw away", daysAgo: 36 },
  { text: "silence as a design material", daysAgo: 41 },
  { text: "a clock that only counts what you noticed", daysAgo: 55 },
  { text: "cities should have an undo button for noise", daysAgo: 63 },
  { text: "teach the slow way first, then the shortcut", daysAgo: 80 },
  { text: "a calendar with no future in it", daysAgo: 95, rested: 20, restingNote: "it became the clock idea" },
  { text: "tiny radio stations for one street", daysAgo: 110, rested: 34 },
];

// Pairs of indexes into FIXTURES, strongest first.
const LINKS: [number, number][] = [
  [1, 3], [0, 14], [6, 11], [5, 9], [3, 12], [5, 7], [4, 12], [9, 13], [11, 13], [1, 7], [12, 15], [13, 16],
];

const id = (i: number) => `thought${i}` as Id<"thoughts">;
const linkId = (i: number) => `link${i}` as Id<"connections">;
const at = (daysAgo: number) => now - daysAgo * DAY;
const all = FIXTURES.map((f, i) => ({ ...f, i, _id: id(i), createdAt: at(f.daysAgo) }));
const open = all.filter((t) => t.rested === undefined);
const status = (t: Fixture): "open" | "resting" => (t.rested === undefined ? "open" : "resting");
const linksOf = (i: number) =>
  LINKS.flatMap(([a, b], link) => (a === i ? [{ link, other: b }] : b === i ? [{ link, other: a }] : []));

const collection: FunctionReturnType<Thoughts["collection"]> = {
  thoughts: open.map((t) => ({
    _id: t._id,
    preview: t.text,
    createdAt: t.createdAt,
    heldAt: t.held === undefined ? undefined : at(t.held),
  })),
  resurfacedId: id(8),
};

const todayRow = collection.thoughts.find((t) => t._id === collection.resurfacedId) ?? null;

const snapshot: NonNullable<FunctionReturnType<Thoughts["snapshot"]>> = {
  at: now,
  epoch: 0,
  thoughts: collection.thoughts,
  more: false,
  today: todayRow,
};

const changes: NonNullable<FunctionReturnType<Thoughts["changes"]>> = {
  at: now,
  behind: false,
  rows: [],
  gone: [],
  today: todayRow,
};

const connectionGraph: FunctionReturnType<Thoughts["connectionGraph"]>["page"] = all
  .filter((t) => linksOf(t.i).length > 0)
  .map((t) => ({
    _id: t._id,
    text: t.text,
    createdAt: t.createdAt,
    status: status(t),
    connections: LINKS.flatMap(([a, b], link) => (a === t.i ? [{ _id: linkId(link), toId: id(b) }] : [])),
  }));

const held: FunctionReturnType<Thoughts["held"]> = open
  .flatMap((t) => (t.held === undefined ? [] : [{ ...t, heldAt: at(t.held) }]))
  .sort((a, b) => b.heldAt - a.heldAt)
  .map((t) => ({
    _id: t._id,
    text: t.text,
    createdAt: t.createdAt,
    heldAt: t.heldAt,
    notes: t.notes ?? "",
    links: linksOf(t.i)
      .filter(({ other }) => FIXTURES[other].held !== undefined)
      .map(({ link, other }) => ({ otherId: id(other), score: 1 - link / 20 })),
  }));

const resting: FunctionReturnType<Thoughts["resting"]> = all
  .filter((t) => t.rested !== undefined)
  .map((t) => ({ _id: t._id, preview: t.text, restedAt: at(t.rested ?? 0), restingNote: t.restingNote }));

function view(thoughtId: string): View | null {
  const t = all.find((one) => one._id === thoughtId);
  if (!t) return null;
  return {
    _id: t._id,
    text: t.text,
    createdAt: t.createdAt,
    status: status(t),
    restingNote: t.restingNote,
    restedAt: t.rested === undefined ? undefined : at(t.rested),
    heldAt: t.held === undefined ? undefined : at(t.held),
    lastReturnedAt: null,
    notes: t.notes ?? "",
    connections: linksOf(t.i).map(({ link, other }) => ({
      _id: linkId(link),
      otherId: id(other),
      otherText: all[other].text,
      otherCreatedAt: all[other].createdAt,
      otherStatus: status(all[other]),
    })),
  };
}

const settings: FunctionReturnType<typeof api.settings.get> = {
  sendTime: "08:00",
  timezone: "America/Chicago",
  email: "someone@example.com",
};

function search(query: string): FunctionReturnType<typeof api.search.thoughts> {
  const words = query.toLowerCase().split(/\s+/);
  return all
    .filter((t) => words.every((word) => t.text.toLowerCase().includes(word)))
    .map((t) => ({ _id: t._id, text: t.text, status: status(t), createdAt: t.createdAt }));
}

export function answer(name: string, args: Record<string, unknown>): unknown {
  switch (name) {
    case "thoughts:collection":
      return collection;
    case "thoughts:snapshot":
      return snapshot;
    case "thoughts:changes":
      return changes;
    case "thoughts:connectionGraph":
      return connectionGraph;
    case "thoughts:held":
      return held;
    case "thoughts:resting":
      return resting;
    case "thoughts:hasResting":
      return resting.length > 0;
    case "thoughts:view":
      return view(String(args.thoughtId));
    case "thoughts:notes":
      return view(String(args.thoughtId))?.notes ?? "";
    case "search:thoughts":
      return search(String(args.query));
    case "settings:get":
      return settings;
    case "consent:get":
      return new URLSearchParams(window.location.search).has("consent") ? null : { aiConnections: true };
    default:
      throw new Error(`shots/fixtures.ts has no answer for ${name}: add one`);
  }
}
