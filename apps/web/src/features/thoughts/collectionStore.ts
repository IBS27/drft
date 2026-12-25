import { api } from "@drft/backend/convex/_generated/api";
import type { ConvexReactClient } from "convex/react";
import { getFunctionName, type FunctionReference } from "convex/server";
import {
  baseOf,
  collectionOf,
  fold,
  fromOf,
  keptBase,
  OVERLAP_MS,
  type Base,
  type Changes,
  type Collection,
  type From,
  type Kept,
  type Local,
  type LocalChanges,
  type LocalSnapshot,
  type Row,
} from "./collectionFeed";

// This many changes are re-sent with each new one before the subscription
// is moved up past them.
const MOVE_UP_AT = 5;

type Query = FunctionReference<"query">;
type Ask<Q extends Query> = { query: Q; args: Q["_args"] };
type Watched = { value: () => unknown; stop: () => void };

const keyOf = ({ query, args }: Ask<Query>) =>
  `${getFunctionName(query)}:${JSON.stringify(args)}`;

const size = ({ rows, gone }: Changes) => rows.length + gone.length;

const sameFrom = (a: From, b: From) => a.epoch === b.epoch && a.since === b.since;

const sameRow = (a: Row | null, b: Row | null) =>
  a?._id === b?._id && a?.heldAt === b?.heldAt;

// One user's collection on one day, however many components show it.
//
// With no rows it can trust it asks for a snapshot, then follows `changes`.
// A snapshot is asked for again when the changes can't be told any more
// (`behind`), or can't settle the rows on their own (`whole` false).
// Rows are also only trusted for the day they were checked on, so whatever
// might slip past the feed (rows edited by hand on the dashboard, say) is
// put right by the next day.
//
// If the server refuses either query (a deployment without them), or so much
// changed within the last minute that no place to follow from is recent
// enough, it follows `thoughts:collection` instead, whole answers and all.
//
// Convex answers every open query as of one moment, so a snapshot and
// changes read together can be laid over each other in either order.
export class CollectionStore {
  private base: Base | undefined;
  private today: Row | null = null;
  /** The rows as the server has them. */
  private settled: Collection | undefined;
  /** The same, with what this tab has pending on top. */
  private view: Collection | undefined;
  private shownLocal: Local | undefined;
  /** Whether the server has answered for this day, or it is all remembered. */
  private answered = false;
  private from: From | undefined;
  private next: From | undefined;
  private folded: Changes["rows"] | undefined;
  /** Whether `changes` has answered since it was last asked. */
  private following = false;
  private legacy = false;
  private readonly watched = new Map<string, Watched>();
  private readonly listeners = new Set<() => void>();

  private readonly client: Pick<ConvexReactClient, "watchQuery">;
  private readonly owner: string;
  private readonly date: string;
  private readonly keep: (kept: Kept) => void;

  constructor(
    client: Pick<ConvexReactClient, "watchQuery">,
    owner: string,
    date: string,
    kept: Kept | undefined,
    keep: (kept: Kept) => void,
  ) {
    this.client = client;
    this.owner = owner;
    this.date = date;
    this.keep = keep;
    if (!kept) return;
    if (kept.date !== date) {
      this.view = { ...kept.answer, resurfacedId: null };
      return;
    }
    this.view = this.settled = kept.answer;
    this.base = keptBase(kept);
    this.from = this.base && fromOf(this.base);
    this.today =
      kept.answer.thoughts.find((row) => row._id === kept.answer.resurfacedId) ?? null;
  }

  readonly getView = (): Collection | undefined => this.view;

  /** Undefined until the server has said. */
  readonly getReturnedId = (): Row["_id"] | null | undefined =>
    this.answered ? this.view?.resurfacedId : undefined;

  readonly subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    if (this.listeners.size === 1) this.update();
    return () => {
      this.listeners.delete(listener);
      if (this.listeners.size > 0) return;
      for (const { stop } of this.watched.values()) stop();
      this.watched.clear();
      this.next = undefined;
      this.from = this.base && fromOf(this.base);
    };
  };

  private readonly update = (): void => {
    if (this.listeners.size === 0) return;
    const before = this.view;
    const answeredBefore = this.answered;
    // A query just asked for may already be answered (its subscription was
    // still open), and that answer may lead to the next.
    do this.take();
    while (this.watch());
    if (this.view === before && this.answered === answeredBefore) return;
    for (const listener of this.listeners) listener();
  };

  // Brings the rows up to what the open subscriptions say now.
  private take(): void {
    if (this.legacy) {
      this.takeLegacy();
      return;
    }
    const { base: baseBefore, today: todayBefore } = this;
    let live: LocalChanges | null | undefined;
    let next: LocalChanges | null | undefined;
    let snapshot: LocalSnapshot | null | undefined;
    let fresh = false;
    try {
      snapshot = this.read(this.snapshotQuery());
      if (snapshot && !this.base?.whole) {
        fresh = true;
        this.base = baseOf(snapshot);
        this.today = snapshot.today;
        this.answered = true;
        this.folded = undefined;
        this.from ??= fromOf(this.base);
      }
      live = this.from && this.read(this.changesQuery(this.from));
      next = this.next && this.read(this.changesQuery(this.next));
    } catch (error) {
      console.error("[collection] following changes failed; reading it whole", error);
      this.legacy = true;
      return;
    }
    this.following = live !== undefined;
    if (!this.base) return;
    // The next subscription takes over only once it has its answer, so
    // nothing this tab has pending is off screen in between.
    if (next) {
      this.from = this.next;
      this.next = undefined;
      live = next;
    }
    if (live && this.from) {
      if (!live.behind) {
        if (live.rows !== this.folded) {
          const folded = fold(this.base, live);
          // A snapshot read just now has these in it already. If one that
          // isn't shares a millisecond with its last row, the rows are right
          // and the changes can't say so: the snapshot stays open.
          this.base = fresh ? { ...this.base, whole: folded.whole } : folded;
        }
        this.folded = live.rows;
        const from = fromOf(this.base);
        if (size(live) >= MOVE_UP_AT && from.since - this.from.since > OVERLAP_MS)
          this.next ??= from;
      } else if (fresh) {
        this.next = fromOf(this.base);
        if (sameFrom(this.next, this.from)) this.legacy = true;
      } else if (!this.next && this.base.whole) {
        this.base = { ...this.base, whole: false };
      }
      if (!sameRow(this.today, live.today)) this.today = live.today;
      this.answered = true;
    }

    const changed = this.base !== baseBefore || this.today !== todayBefore;
    if (changed) {
      const { at, epoch, rows, more, whole } = this.base;
      this.settled = collectionOf(rows, this.today);
      this.keep({
        date: this.date,
        answer: this.settled,
        ...(whole ? { feed: { at, epoch, more } } : {}),
      });
    }
    const local = (live ?? snapshot)?.local;
    if (!local) this.view = this.settled;
    else if (changed || local !== this.shownLocal)
      this.view = collectionOf(this.base.rows, this.today, local);
    this.shownLocal = local;
  }

  private takeLegacy(): void {
    try {
      const answer = this.read(this.wholeQuery());
      if (!answer || answer === this.view) return;
      this.view = answer;
      this.answered = true;
      this.keep({ date: this.date, answer });
    } catch (error) {
      console.error("[collection] reading it failed", error);
    }
  }

  // Opens the subscriptions the rows need now and closes the others. True
  // when one was opened.
  private watch(): boolean {
    const wanted: Ask<Query>[] = [];
    if (this.legacy) wanted.push(this.wholeQuery());
    else {
      // Kept open until `changes` answers: what this tab does meanwhile
      // shows on it (localChanges.ts).
      const snapshot = this.snapshotQuery();
      if (!this.base?.whole || (!this.following && this.watched.has(keyOf(snapshot))))
        wanted.push(snapshot);
      if (this.from) wanted.push(this.changesQuery(this.from));
      if (this.next) wanted.push(this.changesQuery(this.next));
    }
    let opened = false;
    const keys = new Set<string>();
    for (const ask of wanted) {
      const key = keyOf(ask);
      keys.add(key);
      if (this.watched.has(key)) continue;
      const watch = this.client.watchQuery(ask.query, ask.args);
      this.watched.set(key, { value: watch.localQueryResult, stop: watch.onUpdate(this.update) });
      opened = true;
    }
    for (const [key, { stop }] of this.watched) {
      if (keys.has(key)) continue;
      stop();
      this.watched.delete(key);
    }
    return opened;
  }

  // Throws when the server refused the query.
  private read<Q extends Query>(ask: Ask<Q>): Q["_returnType"] | undefined {
    return this.watched.get(keyOf(ask))?.value() as Q["_returnType"] | undefined;
  }

  private snapshotQuery() {
    return { query: api.thoughts.snapshot, args: { owner: this.owner, date: this.date } };
  }

  private changesQuery(from: From) {
    return { query: api.thoughts.changes, args: { owner: this.owner, ...from, date: this.date } };
  }

  private wholeQuery() {
    return { query: api.thoughts.collection, args: { date: this.date } };
  }
}
