import { getConvexSize, getDocumentSize, v, type Infer } from "convex/values";
import {
  paginationOptsValidator,
  paginationResultValidator,
} from "convex/server";
import { mutation, query } from "./_generated/server";
import type { MutationCtx, QueryCtx } from "./_generated/server";
import type { Doc, Id } from "./_generated/dataModel";
import { internal } from "./_generated/api";
import { isAccountDeleting } from "./account";
import { feedEpoch } from "./collectionFeed";
import { allowsAiConnections } from "./consent";
import { migrated } from "./migrationState";
import { returnNoLaterThan } from "./resurfacing";
import { CAPTURE_LAG_MS, MIN_AGE_MS, eligibleAt } from "./selection";

const CONNECTIONS_PER_DIRECTION_LIMIT = 50;
const CONNECTIONS_PER_GRAPH_THOUGHT_LIMIT = 50;
// Upper bound for the single-scan live-edge fast path (connections map).
// Beyond this, queries fall back to per-thought indexed walks.
const LIVE_CONNECTIONS_FAST_LIMIT = 4_000;
const GRAPH_THOUGHTS_FAST_LIMIT = 1_000;
const GRAPH_OVERFLOW_GET_LIMIT = 500;
const COLLECTION_LIMIT = 500;
// More changes than this and a tab is better off with a snapshot.
const CHANGES_LIMIT = 200;
const PREVIEW_LIMIT = 160;
const NOTES_LIMIT = 20_000;
const HELD_LIMIT = 200;
const HELD_NOTES_EXCERPT_LIMIT = 400;
// A device's id for one capture is a UUID; anything much longer isn't one.
const CLIENT_ID_LIMIT = 64;
// One batch of captures. The iOS queue sends this many at most
// (CaptureQueue.swift), and far fewer bytes than a transaction may write.
const CAPTURES_LIMIT = 50;
// Convex stores no larger document.
const DOCUMENT_BYTES_LIMIT = 1_048_576;
// One embedding request takes 8,191 tokens a text and 300,000 in all, and
// fails whole. A token is at least a byte, so a full batch of texts this
// short always fits; a longer one is enriched by itself, as it always was.
const EMBED_TOGETHER_BYTES = 6_000;

const refusalValidator = v.union(
  v.literal("empty"),
  v.literal("clientId"),
  v.literal("tooLong"),
);

const isClientId = (id: string) => id.length > 0 && id.length <= CLIENT_ID_LIMIT;

const collectionRowValidator = v.object({
  _id: v.id("thoughts"),
  preview: v.string(),
  createdAt: v.number(),
  heldAt: v.optional(v.number()),
  // Present (and true) only when `preview` is the thought's whole text.
  whole: v.optional(v.boolean()),
});

// One card on the Held page: the whole thought, the start of your notes,
// and its live links to the other thoughts you're holding (only those; the
// rest stay on the thought page).
const heldCardValidator = v.object({
  _id: v.id("thoughts"),
  text: v.string(),
  createdAt: v.number(),
  heldAt: v.number(),
  notes: v.string(),
  links: v.array(v.object({ otherId: v.id("thoughts"), score: v.number() })),
});

const connectionViewValidator = v.object({
  _id: v.id("connections"),
  otherId: v.id("thoughts"),
  otherText: v.string(),
  otherCreatedAt: v.number(),
  otherStatus: v.union(v.literal("open"), v.literal("resting")),
});

const graphThoughtValidator = v.object({
  _id: v.id("thoughts"),
  text: v.string(),
  createdAt: v.number(),
  status: v.union(v.literal("open"), v.literal("resting")),
  connections: v.array(
    v.object({
      _id: v.id("connections"),
      toId: v.id("thoughts"),
    }),
  ),
});

function preview(text: string): string {
  let start = 0;
  while (start < text.length) {
    let end = text.indexOf("\n", start);
    if (end === -1) end = text.length;
    const lineEnd =
      end > start && text.charCodeAt(end - 1) === 13 ? end - 1 : end;
    const line = text.slice(start, lineEnd).trim();
    if (line.length > 0) return line.slice(0, PREVIEW_LIMIT);
    start = end + 1;
  }
  return "";
}

// `whole` says the preview is the thought, to the character: one line, no
// longer than the cut, nothing trimmed. A reader that has the row then has
// the words and can show them before asking for the thought. Left out
// otherwise, so the rows of longer thoughts cost nothing more, and a reader
// that doesn't know the field (iOS, older web tabs) sees the row it always
// has.
function collectionRow(
  thought: Doc<"thoughts">,
): Infer<typeof collectionRowValidator> {
  const firstLine = preview(thought.text);
  return {
    _id: thought._id,
    preview: firstLine,
    createdAt: thought.createdAt,
    heldAt: thought.heldAt,
    whole: firstLine === thought.text ? true : undefined,
  };
}

// A thought is only ever yours. Every read/write below goes through this.
async function ownedThought(ctx: QueryCtx, thoughtId: Id<"thoughts">) {
  const identity = await ctx.auth.getUserIdentity();
  if (!identity) return null;
  const thought = await ctx.db.get(thoughtId);
  if (!thought || thought.userId !== identity.subject) return null;
  return thought;
}

type Capture = { text: string; clientId?: string; createdAt?: number };
type Refusal = Infer<typeof refusalValidator>;
type Outcome = { thoughtId: Id<"thoughts"> } | { refused: Refusal };

const REFUSALS: Record<Refusal, string> = {
  empty: "Empty thought",
  clientId: "Invalid clientId",
  tooLong: "Thought is too long",
};

// Capture stays dumb: insert text + timestamp, return. Embedding and linking
// happen asynchronously in enrichment.ts, and only with the user's
// permission to send thought text to OpenAI (consent.ts).
//
// A device that queues captures offline sends two things more. `clientId`
// names the capture, so sending it again (the reply was lost, the app was
// killed mid-send) returns the thought already kept instead of keeping it
// twice. `createdAt` is when the thought was actually had: the collection
// should show it where it belongs, not at the moment the phone found
// signal. It can't be in the future, and a value that isn't a time at all
// is ignored rather than refused — capture never fails over bookkeeping.
//
// Every capture is written here, alone or with others: the account and its
// permission are read once, the thoughts are written in the order given, and
// one enrichment covers them all. A capture that can never be kept is
// answered as refused rather than thrown, so it takes nothing down with it.
async function keep(
  ctx: MutationCtx,
  userId: string,
  captures: Capture[],
): Promise<Outcome[]> {
  const [deleting, aiAllowed, found] = await Promise.all([
    isAccountDeleting(ctx, userId),
    allowsAiConnections(ctx, userId),
    Promise.all(
      captures.map(({ clientId }) =>
        clientId !== undefined && isClientId(clientId)
          ? ctx.db
              .query("thoughts")
              .withIndex("by_user_clientId", (q) =>
                q.eq("userId", userId).eq("clientId", clientId),
              )
              .first()
          : null,
      ),
    ),
  ]);
  if (deleting) throw new Error("Account is being deleted");

  const now = Date.now();
  const outcomes: Outcome[] = [];
  const keptByClientId = new Map<string, Id<"thoughts">>();
  const together: Id<"thoughts">[] = [];
  const alone: Id<"thoughts">[] = [];
  let oldest = now;
  for (const [i, { text, clientId, createdAt: capturedAt }] of captures.entries()) {
    const trimmed = text.trim();
    if (!trimmed) {
      outcomes.push({ refused: "empty" });
      continue;
    }
    if (clientId !== undefined && !isClientId(clientId)) {
      outcomes.push({ refused: "clientId" });
      continue;
    }
    // Sent before, or twice in this very batch.
    const kept =
      found[i]?._id ??
      (clientId !== undefined ? keptByClientId.get(clientId) : undefined);
    if (kept) {
      outcomes.push({ thoughtId: kept });
      continue;
    }
    const createdAt =
      capturedAt !== undefined && Number.isFinite(capturedAt) && capturedAt > 0
        ? Math.min(capturedAt, now)
        : now;
    const thought = {
      userId,
      text: trimmed,
      createdAt,
      status: "open" as const,
      ...(clientId !== undefined ? { clientId } : {}),
    };
    if (getDocumentSize(thought) > DOCUMENT_BYTES_LIMIT) {
      outcomes.push({ refused: "tooLong" });
      continue;
    }
    const thoughtId = await ctx.db.insert("thoughts", thought);
    outcomes.push({ thoughtId });
    if (clientId !== undefined) keptByClientId.set(clientId, thoughtId);
    (getConvexSize(trimmed) > EMBED_TOGETHER_BYTES ? alone : together).push(
      thoughtId,
    );
    oldest = Math.min(oldest, createdAt);
  }

  // A thought that waited on the device may already be old enough to
  // come back; the return loop isn't expecting one (selection.ts).
  if (oldest < now - CAPTURE_LAG_MS)
    await returnNoLaterThan(ctx, userId, oldest + MIN_AGE_MS);
  if (aiAllowed) {
    if (together.length > 1) {
      await ctx.scheduler.runAfter(0, internal.enrichment.enrichMany, {
        thoughtIds: together,
      });
    } else {
      alone.push(...together);
    }
    for (const thoughtId of alone)
      await ctx.scheduler.runAfter(0, internal.enrichment.enrich, { thoughtId });
  }
  return outcomes;
}

export const capture = mutation({
  args: {
    text: v.string(),
    clientId: v.optional(v.string()),
    createdAt: v.optional(v.number()),
  },
  returns: v.id("thoughts"),
  handler: async (ctx, args) => {
    const identity = await ctx.auth.getUserIdentity();
    if (!identity) throw new Error("Not signed in");
    const [outcome] = await keep(ctx, identity.subject, [args]);
    if ("refused" in outcome) throw new Error(REFUSALS[outcome.refused]);
    return outcome.thoughtId;
  },
});

// What a device collected while it was offline, in one transaction. One
// outcome per capture, in order. Resending is safe: a clientId already kept
// is answered with its thought. `userId` is whose captures the device says
// these are; null means the session has since become somebody else's, and
// nothing was written.
export const captureMany = mutation({
  args: {
    userId: v.string(),
    captures: v.array(
      v.object({
        text: v.string(),
        clientId: v.string(),
        createdAt: v.number(),
      }),
    ),
  },
  returns: v.union(
    v.null(),
    v.array(
      v.union(
        v.object({ thoughtId: v.id("thoughts") }),
        v.object({ refused: refusalValidator }),
      ),
    ),
  ),
  handler: async (ctx, { userId, captures }) => {
    const identity = await ctx.auth.getUserIdentity();
    if (!identity) throw new Error("Not signed in");
    if (identity.subject !== userId) return null;
    if (captures.length > CAPTURES_LIMIT) throw new Error("Too many captures");
    return await keep(ctx, userId, captures);
  },
});

// The collection: open thoughts, newest first. `date` is the client's local
// YYYY-MM-DD — the server has no timezone, so "today" is the client's to
// define; it selects today's resurfaced thought, if any.
// The whole of it, every time any of it changes: iOS, and web tabs from
// before `snapshot` and `changes` below, which say the same thing in parts.
export const collection = query({
  args: { date: v.string() },
  returns: v.object({
    thoughts: v.array(collectionRowValidator),
    resurfacedId: v.union(v.id("thoughts"), v.null()),
  }),
  handler: async (ctx, { date }) => {
    const identity = await ctx.auth.getUserIdentity();
    if (!identity) return { thoughts: [], resurfacedId: null };
    const [open, today] = await Promise.all([
      ctx.db
        .query("thoughts")
        .withIndex("by_user_status", (q) =>
          q.eq("userId", identity.subject).eq("status", "open"),
        )
        .order("desc")
        .take(COLLECTION_LIMIT),
      ctx.db
        .query("resurfacings")
        .withIndex("by_user_date", (q) =>
          q.eq("userId", identity.subject).eq("date", date),
        )
        .first(),
    ]);
    const thoughts = open.map(collectionRow);
    // The rotation reaches for what has waited longest, so today's thought
    // is often older than this page's oldest row. It is the one thing on
    // this screen that must never be missing: fetch it by hand and carry
    // it in. (Ordering is the client's; it pins by id.)
    let resurfacedId: Id<"thoughts"> | null = null;
    if (today && open.some((t) => t._id === today.thoughtId)) {
      resurfacedId = today.thoughtId;
    } else if (today) {
      const pinned = await ctx.db.get(today.thoughtId);
      if (pinned?.userId === identity.subject && pinned.status === "open") {
        resurfacedId = pinned._id;
        thoughts.push(collectionRow(pinned));
      }
    }
    return { thoughts, resurfacedId };
  },
});

// The collection for a tab that will follow it with `changes`: fetched once,
// then kept on the device. Null when the connection isn't carrying `owner`'s
// session, so one account's rows can't be filed under another's while a
// browser switches between them.
export const snapshot = query({
  args: { owner: v.string(), date: v.string() },
  returns: v.union(
    v.null(),
    v.object({
      // When the newest change was, and the epoch it belongs to.
      at: v.number(),
      epoch: v.number(),
      thoughts: v.array(collectionRowValidator),
      // Whether older open thoughts may lie past the last row.
      more: v.boolean(),
      today: v.union(v.null(), collectionRowValidator),
    }),
  ),
  handler: async (ctx, { owner, date }) => {
    const identity = await ctx.auth.getUserIdentity();
    if (identity?.subject !== owner) return null;
    const [epoch, changed, added, open, today] = await Promise.all([
      feedEpoch(ctx, owner),
      ctx.db
        .query("thoughts")
        .withIndex("by_user_changedAt", (q) => q.eq("userId", owner))
        .order("desc")
        .first(),
      ctx.db
        .query("thoughts")
        .withIndex("by_user_creationTime", (q) => q.eq("userId", owner))
        .order("desc")
        .first(),
      ctx.db
        .query("thoughts")
        .withIndex("by_user_status", (q) =>
          q.eq("userId", owner).eq("status", "open"),
        )
        .order("desc")
        .take(COLLECTION_LIMIT),
      returnedOn(ctx, owner, date),
    ]);
    return {
      at: Math.max(changed?.changedAt ?? 0, added?._creationTime ?? 0),
      epoch,
      thoughts: open.map(collectionRow),
      more: open.length === COLLECTION_LIMIT,
      today,
    };
  },
});

// Every collection row added or changed after `since`: the ones still open as
// they are now, and the ids of those that aren't. `behind` means the
// difference can't be told and only a new snapshot will do. `today` is the
// day's returned thought, always whole: it may be older than any row the
// tab holds.
export const changes = query({
  args: {
    owner: v.string(),
    epoch: v.number(),
    since: v.number(),
    date: v.string(),
  },
  returns: v.union(
    v.null(),
    v.object({
      at: v.number(),
      behind: v.boolean(),
      rows: v.array(collectionRowValidator),
      gone: v.array(v.id("thoughts")),
      today: v.union(v.null(), collectionRowValidator),
    }),
  ),
  handler: async (ctx, { owner, epoch, since, date }) => {
    const identity = await ctx.auth.getUserIdentity();
    if (identity?.subject !== owner) return null;
    const [current, changed, added, today] = await Promise.all([
      feedEpoch(ctx, owner),
      ctx.db
        .query("thoughts")
        .withIndex("by_user_changedAt", (q) =>
          q.eq("userId", owner).gt("changedAt", since),
        )
        .take(CHANGES_LIMIT + 1),
      ctx.db
        .query("thoughts")
        .withIndex("by_user_creationTime", (q) =>
          q.eq("userId", owner).gt("_creationTime", since),
        )
        .take(CHANGES_LIMIT + 1),
      returnedOn(ctx, owner, date),
    ]);
    const at = Math.max(
      changed[changed.length - 1]?.changedAt ?? 0,
      added[added.length - 1]?._creationTime ?? 0,
    );
    const thoughts = [
      ...new Map([...changed, ...added].map((t) => [t._id, t])).values(),
    ];
    // `since` lies before a change the tab has seen. If nothing follows it,
    // it never came from here.
    const unknown = since > 0 && thoughts.length === 0;
    if (epoch !== current || unknown || thoughts.length > CHANGES_LIMIT)
      return { at, behind: true, rows: [], gone: [], today };
    return {
      at,
      behind: false,
      rows: thoughts.filter((t) => t.status === "open").map(collectionRow),
      gone: thoughts.filter((t) => t.status !== "open").map((t) => t._id),
      today,
    };
  },
});

// The thought that came back on `date`, unless it has been set down since.
async function returnedOn(ctx: QueryCtx, userId: string, date: string) {
  const returned = await ctx.db
    .query("resurfacings")
    .withIndex("by_user_date", (q) => q.eq("userId", userId).eq("date", date))
    .first();
  const thought = returned && (await ctx.db.get(returned.thoughtId));
  return thought?.userId === userId && thought.status === "open"
    ? collectionRow(thought)
    : null;
}

// Every thought and every live resonance, page by page, for the desktop
// connections field. A link is returned with its source thought, so walking
// the user's indexed thought pages also walks the graph without scanning the
// global connections table. An edge carries its owner, so a link is known
// to be the user's without reading the thought at its far end; edges from
// before that are checked the old way until the backfill has stamped them
// (migrationState.ts).
export const connectionGraph = query({
  args: { paginationOpts: paginationOptsValidator },
  returns: paginationResultValidator(graphThoughtValidator),
  handler: async (ctx, { paginationOpts }) => {
    const identity = await ctx.auth.getUserIdentity();
    if (!identity) {
      return {
        page: [],
        continueCursor: "",
        isDone: true,
      };
    }
    const edgesCarryOwner = await migrated(ctx, "connectionOwners");

    // Fast path: once edges carry their owner, read all live edges AND the
    // user's thoughts in two parallel indexed scans (zero per-thought `db.get`
    // RPCs and zero sorting when all connected thoughts are inside the scan).
    if (edgesCarryOwner && paginationOpts.cursor === null) {
      const [edges, scannedThoughts] = await Promise.all([
        ctx.db
          .query("connections")
          .withIndex("by_user_dismissedAt", (q) =>
            q.eq("userId", identity.subject).eq("dismissedAt", undefined),
          )
          .take(LIVE_CONNECTIONS_FAST_LIMIT),
        ctx.db
          .query("thoughts")
          .withIndex("by_user", (q) => q.eq("userId", identity.subject))
          .order("desc")
          .take(GRAPH_THOUGHTS_FAST_LIMIT),
      ]);
      if (edges.length < LIVE_CONNECTIONS_FAST_LIMIT) {
        const outgoing = new Map<
          Id<"thoughts">,
          { _id: Id<"connections">; toId: Id<"thoughts"> }[]
        >();
        const connectedIds = new Set<Id<"thoughts">>();
        for (const edge of edges) {
          connectedIds.add(edge.fromId);
          connectedIds.add(edge.toId);
          let list = outgoing.get(edge.fromId);
          if (!list) {
            list = [];
            outgoing.set(edge.fromId, list);
          }
          if (list.length < CONNECTIONS_PER_GRAPH_THOUGHT_LIMIT) {
            list.push({ _id: edge._id, toId: edge.toId });
          }
        }

        // `scannedThoughts` is already ordered by `createdAt desc`.
        const page = [];
        for (const thought of scannedThoughts) {
          if (!connectedIds.delete(thought._id)) continue;
          page.push({
            _id: thought._id,
            text: thought.text,
            createdAt: thought.createdAt,
            status: thought.status,
            connections: outgoing.get(thought._id) ?? [],
          });
        }

        // Rare overflow (> GRAPH_THOUGHTS_FAST_LIMIT thoughts): fetch the
        // remaining older connected thoughts when bounded; otherwise fall
        // through to the paginated walk so we never exceed Convex's per-query
        // read/index cap.
        const hasOverflow =
          connectedIds.size > 0 &&
          scannedThoughts.length === GRAPH_THOUGHTS_FAST_LIMIT;
        if (!hasOverflow || connectedIds.size <= GRAPH_OVERFLOW_GET_LIMIT) {
          if (hasOverflow) {
            const extra = await Promise.all(
              [...connectedIds].map((id) => ctx.db.get(id)),
            );
            let added = false;
            for (const thought of extra) {
              if (!thought || thought.userId !== identity.subject) continue;
              page.push({
                _id: thought._id,
                text: thought.text,
                createdAt: thought.createdAt,
                status: thought.status,
                connections: outgoing.get(thought._id) ?? [],
              });
              added = true;
            }
            if (added) page.sort((a, b) => b.createdAt - a.createdAt);
          }

          return {
            page,
            continueCursor: "",
            isDone: true,
          };
        }
      }
    }

    const result = await ctx.db
      .query("thoughts")
      .withIndex("by_user", (q) => q.eq("userId", identity.subject))
      .order("desc")
      .paginate(paginationOpts);

    const page = await Promise.all(
      result.page.map(async (thought) => {
        const candidates = await ctx.db
          .query("connections")
          .withIndex("by_from_and_dismissedAt", (q) =>
            q.eq("fromId", thought._id).eq("dismissedAt", undefined),
          )
          .take(CONNECTIONS_PER_GRAPH_THOUGHT_LIMIT);
        const owned = edgesCarryOwner
          ? candidates.filter((c) => c.userId === identity.subject)
          : (
              await Promise.all(
                candidates.map(async (connection) => {
                  const other = await ctx.db.get(connection.toId);
                  return other?.userId === identity.subject ? connection : null;
                }),
              )
            ).filter((connection) => connection !== null);
        const connections = owned.map((c) => ({ _id: c._id, toId: c.toId }));
        return {
          _id: thought._id,
          text: thought.text,
          createdAt: thought.createdAt,
          status: thought.status,
          connections,
        };
      }),
    );

    return { ...result, page };
  },
});

// The thought, its connections, and its return/rest state.
// Pass `includeNotes: false` when notes are subscribed separately (web) or
// unused (iOS), so notes autosaves never re-read all connected thoughts.
export const view = query({
  args: {
    thoughtId: v.id("thoughts"),
    includeNotes: v.optional(v.boolean()),
  },
  returns: v.union(
    v.null(),
    v.object({
      _id: v.id("thoughts"),
      text: v.string(),
      createdAt: v.number(),
      status: v.union(v.literal("open"), v.literal("resting")),
      restingNote: v.optional(v.string()),
      restedAt: v.optional(v.number()),
      heldAt: v.optional(v.number()),
      lastReturnedAt: v.union(v.number(), v.null()),
      notes: v.string(),
      connections: v.array(connectionViewValidator),
    }),
  ),
  handler: async (ctx, { thoughtId, includeNotes = true }) => {
    const identity = await ctx.auth.getUserIdentity();
    if (!identity) return null;
    const [thought, fromLinks, toLinks, note, lastReturnedMigrated] =
      await Promise.all([
        ctx.db.get(thoughtId),
        ctx.db
          .query("connections")
          .withIndex("by_from_and_dismissedAt", (q) =>
            q.eq("fromId", thoughtId).eq("dismissedAt", undefined),
          )
          .take(CONNECTIONS_PER_DIRECTION_LIMIT),
        ctx.db
          .query("connections")
          .withIndex("by_to_and_dismissedAt", (q) =>
            q.eq("toId", thoughtId).eq("dismissedAt", undefined),
          )
          .take(CONNECTIONS_PER_DIRECTION_LIMIT),
        includeNotes
          ? ctx.db
              .query("notes")
              .withIndex("by_thought", (q) => q.eq("thoughtId", thoughtId))
              .first()
          : Promise.resolve(null),
        migrated(ctx, "lastReturnedAt"),
      ]);
    if (!thought || thought.userId !== identity.subject) return null;
    const lastReturn =
      thought.lastReturnedAt === undefined && !lastReturnedMigrated
        ? await ctx.db
            .query("resurfacings")
            .withIndex("by_thought", (q) => q.eq("thoughtId", thoughtId))
            .order("desc")
            .first()
        : null;
    const links = [...fromLinks, ...toLinks].sort((a, b) => b.score - a.score);
    const otherIds = new Set<Id<"thoughts">>();
    for (const c of links) {
      otherIds.add(c.fromId === thoughtId ? c.toId : c.fromId);
    }
    const otherEntries = await Promise.all(
      [...otherIds].map(async (id) => [id, await ctx.db.get(id)] as const),
    );
    const othersById = new Map(otherEntries);
    const connections = [];
    for (const c of links) {
      const otherId = c.fromId === thoughtId ? c.toId : c.fromId;
      const other = othersById.get(otherId);
      if (other && other.userId === thought.userId) {
        connections.push({
          _id: c._id,
          otherId,
          otherText: other.text,
          otherCreatedAt: other.createdAt,
          otherStatus: other.status,
        });
      }
    }
    return {
      _id: thought._id,
      text: thought.text,
      createdAt: thought.createdAt,
      status: thought.status,
      restingNote: thought.restingNote,
      restedAt: thought.restedAt,
      heldAt: thought.heldAt,
      lastReturnedAt: thought.lastReturnedAt ?? lastReturn?._creationTime ?? null,
      notes: note?.text ?? "",
      connections,
    };
  },
});

// Notes on a single thought, isolated from `view` so autosaving never wakes
// the thought's connections subscription.
export const notes = query({
  args: { thoughtId: v.id("thoughts") },
  returns: v.string(),
  handler: async (ctx, { thoughtId }) => {
    const identity = await ctx.auth.getUserIdentity();
    if (!identity) return "";
    const [thought, note] = await Promise.all([
      ctx.db.get(thoughtId),
      ctx.db
        .query("notes")
        .withIndex("by_thought", (q) => q.eq("thoughtId", thoughtId))
        .first(),
    ]);
    if (!thought || thought.userId !== identity.subject) return "";
    return note?.text ?? "";
  },
});

// Lightweight existence check for the desktop rail's collapsed "Resting
// thoughts" toggle — avoids subscribing to up to 500 resting rows on boot.
export const hasResting = query({
  args: {},
  returns: v.boolean(),
  handler: async (ctx) => {
    const identity = await ctx.auth.getUserIdentity();
    if (!identity) return false;
    const first = await ctx.db
      .query("thoughts")
      .withIndex("by_user_status_restedAt", (q) =>
        q.eq("userId", identity.subject).eq("status", "resting"),
      )
      .first();
    return first !== null;
  },
});

// Thoughts that were set down. Still part of your thinking's history.
export const resting = query({
  args: {},
  handler: async (ctx) => {
    const identity = await ctx.auth.getUserIdentity();
    if (!identity) return [];
    // Ordered by the index, not in memory: sorting a truncated page would
    // cut the oldest-*captured* thoughts and then claim to be the most
    // recently set down.
    const rows = await ctx.db
      .query("thoughts")
      .withIndex("by_user_status_restedAt", (q) =>
        q.eq("userId", identity.subject).eq("status", "resting"),
      )
      .order("desc")
      .take(COLLECTION_LIMIT);
    return rows.map((t) => ({
      _id: t._id,
      preview: preview(t.text),
      restedAt: t.restedAt,
      restingNote: t.restingNote,
    }));
  },
});

// The one transition, and the user makes it. Optional single line about
// where it landed; reversible. A thought set down is no longer held: it
// shouldn't still be waiting for you, and waking it doesn't hold it again.
export const rest = mutation({
  args: { thoughtId: v.id("thoughts"), note: v.optional(v.string()) },
  handler: async (ctx, { thoughtId, note }) => {
    const thought = await ownedThought(ctx, thoughtId);
    if (!thought) throw new Error("Not found");
    const trimmed = note?.trim();
    await ctx.db.patch(thoughtId, {
      status: "resting",
      restedAt: Date.now(),
      restingNote: trimmed || undefined,
      heldAt: undefined,
      changedAt: Date.now(),
    });
  },
});

// Some thoughts wake up.
export const wake = mutation({
  args: { thoughtId: v.id("thoughts") },
  handler: async (ctx, { thoughtId }) => {
    const thought = await ownedThought(ctx, thoughtId);
    if (!thought) throw new Error("Not found");
    if (thought.status === "open") return;
    await ctx.db.patch(thoughtId, {
      status: "open",
      restedAt: undefined,
      restingNote: undefined,
      changedAt: Date.now(),
    });
    // Back in the rotation, perhaps long since due: let the return loop
    // know it has something to consider sooner than it planned.
    await returnNoLaterThan(
      ctx,
      thought.userId,
      eligibleAt(thought.createdAt, thought.lastReturnedAt),
    );
  },
});

// The thoughts you're holding close, newest hold first.
export const held = query({
  args: {},
  returns: v.array(heldCardValidator),
  handler: async (ctx) => {
    const identity = await ctx.auth.getUserIdentity();
    if (!identity) return [];
    const rows = await ctx.db
      .query("thoughts")
      .withIndex("by_user_heldAt", (q) =>
        q.eq("userId", identity.subject).gte("heldAt", 0),
      )
      .order("desc")
      .take(HELD_LIMIT);
    // Resting clears the hold, so every row should be open; the filter
    // only keeps a stray write from showing a set-down thought here.
    const thoughts = rows.flatMap((t) =>
      t.status === "open" && t.heldAt !== undefined
        ? [{ thought: t, heldAt: t.heldAt }]
        : [],
    );
    if (thoughts.length === 0) return [];
    const heldIds = new Set<Id<"thoughts">>(
      thoughts.map(({ thought }) => thought._id),
    );
    const bestByThought = new Map<
      Id<"thoughts">,
      Map<Id<"thoughts">, number>
    >();
    const recordEdge = (
      fromId: Id<"thoughts">,
      toId: Id<"thoughts">,
      score: number,
    ) => {
      if (fromId === toId || !heldIds.has(fromId) || !heldIds.has(toId)) return;
      let a = bestByThought.get(fromId);
      if (!a) {
        a = new Map();
        bestByThought.set(fromId, a);
      }
      if (score > (a.get(toId) ?? 0)) a.set(toId, score);
      let b = bestByThought.get(toId);
      if (!b) {
        b = new Map();
        bestByThought.set(toId, b);
      }
      if (score > (b.get(fromId) ?? 0)) b.set(fromId, score);
    };

    // Only what the page shows is read: each held thought's own outgoing
    // live links (a held↔held link starts at a held thought) and its own
    // note. Nothing else of the account is in the read set, so a note saved
    // or a link made elsewhere doesn't re-run this.
    const [fromLists, notes] = await Promise.all([
      Promise.all(
        thoughts.map(({ thought }) =>
          ctx.db
            .query("connections")
            .withIndex("by_from_and_dismissedAt", (q) =>
              q.eq("fromId", thought._id).eq("dismissedAt", undefined),
            )
            .take(CONNECTIONS_PER_DIRECTION_LIMIT),
        ),
      ),
      Promise.all(
        thoughts.map(({ thought }) =>
          ctx.db
            .query("notes")
            .withIndex("by_thought", (q) => q.eq("thoughtId", thought._id))
            .first(),
        ),
      ),
    ]);
    for (const list of fromLists)
      for (const c of list) recordEdge(c.fromId, c.toId, c.score);

    return thoughts.map(({ thought, heldAt }, i) => {
      const best = bestByThought.get(thought._id);
      const links = best
        ? [...best]
            .map(([otherId, score]) => ({ otherId, score }))
            // Strongest first; equal scores keep one fixed order.
            .sort(
              (a, b) =>
                b.score - a.score ||
                (a.otherId < b.otherId ? -1 : a.otherId > b.otherId ? 1 : 0),
            )
        : [];
      return {
        _id: thought._id,
        text: thought.text,
        createdAt: thought.createdAt,
        heldAt,
        notes: (notes[i]?.text ?? "").slice(0, HELD_NOTES_EXCERPT_LIMIT),
        links,
      };
    });
  },
});

// Hold a thought close. Only open thoughts: a resting one has been set
// down. `since` lets an undo put back the hold it just let go of, so the
// thought keeps its age and its place.
export const hold = mutation({
  args: { thoughtId: v.id("thoughts"), since: v.optional(v.number()) },
  handler: async (ctx, { thoughtId, since }) => {
    const thought = await ownedThought(ctx, thoughtId);
    if (!thought) throw new Error("Not found");
    if (thought.status !== "open") throw new Error("Resting thoughts can't be held");
    if (thought.heldAt !== undefined) return;
    const now = Date.now();
    const heldAt =
      since !== undefined && since >= thought.createdAt && since <= now
        ? since
        : now;
    await ctx.db.patch(thoughtId, {
      heldAt,
      changedAt: Date.now(),
    });
  },
});

// And one click to let go.
export const letGo = mutation({
  args: { thoughtId: v.id("thoughts") },
  handler: async (ctx, { thoughtId }) => {
    const thought = await ownedThought(ctx, thoughtId);
    if (!thought) throw new Error("Not found");
    if (thought.heldAt === undefined) return;
    await ctx.db.patch(thoughtId, {
      heldAt: undefined,
      changedAt: Date.now(),
    });
  },
});

// Your own writing next to the thought. Whole-text replace, last write
// wins — one person, one field. The row is created on the first real
// text and removed when it is cleared, so a thought without notes has no
// row at all.
export const setNotes = mutation({
  args: { thoughtId: v.id("thoughts"), text: v.string() },
  handler: async (ctx, { thoughtId, text }) => {
    if (text.length > NOTES_LIMIT) throw new Error("Notes too long");
    const identity = await ctx.auth.getUserIdentity();
    if (!identity) throw new Error("Not found");
    const [thought, existing] = await Promise.all([
      ctx.db.get(thoughtId),
      ctx.db
        .query("notes")
        .withIndex("by_thought", (q) => q.eq("thoughtId", thoughtId))
        .first(),
    ]);
    if (!thought || thought.userId !== identity.subject)
      throw new Error("Not found");
    if (text.trim() === "") {
      if (existing) await ctx.db.delete(existing._id);
      return;
    }
    if (existing) {
      if (existing.text !== text || existing.userId !== identity.subject) {
        await ctx.db.patch(existing._id, {
          text,
          userId: identity.subject,
          updatedAt: Date.now(),
        });
      }
      return;
    }
    await ctx.db.insert("notes", {
      thoughtId,
      userId: identity.subject,
      text,
      updatedAt: Date.now(),
    });
  },
});

// One click to dismiss a bad link. Dismissed, not deleted — phase 3's
// linker uses dismissedAt to know not to re-offer it.
export const dismissConnection = mutation({
  args: { connectionId: v.id("connections") },
  handler: async (ctx, { connectionId }) => {
    const [identity, connection] = await Promise.all([
      ctx.auth.getUserIdentity(),
      ctx.db.get(connectionId),
    ]);
    if (!connection) return;
    if (!identity) throw new Error("Not found");
    const owned =
      connection.userId !== undefined
        ? connection.userId === identity.subject
        : (await ctx.db.get(connection.fromId))?.userId === identity.subject;
    if (!owned) throw new Error("Not found");
    if (connection.dismissedAt !== undefined) return;
    await ctx.db.patch(connectionId, { dismissedAt: Date.now() });
  },
});

// And one click back — a dismissal shouldn't be the one irreversible act
// in a product where even resting is reversible. The linker still won't
// re-offer the pair on its own; only the user brings it back.
export const undismissConnection = mutation({
  args: { connectionId: v.id("connections") },
  handler: async (ctx, { connectionId }) => {
    const [identity, connection] = await Promise.all([
      ctx.auth.getUserIdentity(),
      ctx.db.get(connectionId),
    ]);
    if (!connection) return;
    if (!identity) throw new Error("Not found");
    const owned =
      connection.userId !== undefined
        ? connection.userId === identity.subject
        : (await ctx.db.get(connection.fromId))?.userId === identity.subject;
    if (!owned) throw new Error("Not found");
    if (connection.dismissedAt === undefined) return;
    await ctx.db.patch(connectionId, { dismissedAt: undefined });
  },
});
