import type { MutationCtx, QueryCtx } from "./_generated/server";

// What lets an open tab be told "these rows changed" instead of being sent
// its whole collection again (thoughts:changes).
//
// A new thought is found by its _creationTime, which Convex sets, so nothing
// that captures has to know about any of this. A change to a thought's
// collection row (heldAt, status, text, createdAt) sets its `changedAt` to
// Date.now() in the same mutation; test/changedAt.test.ts fails for one that
// doesn't.
//
// Both are when the transaction started, not when it committed, so they can
// become visible out of order. Hence the web never asks for changes since
// the last one it saw, but since some minutes before it: longer than Convex
// lets a mutation live. (A counter per user would order them exactly, but
// every capture would then contend for one row, and capture must not fail.)
//
// A deleted thought has no row left to say it is gone. Deleting one starts
// a new epoch instead, and whoever followed the old one takes a snapshot.

// Raise this to make every tab take a new snapshot: after changing thoughts
// in a way the above can't tell (by hand, by import, or by an older release
// deployed for a while in between).
const EPOCH = 0;

async function feedOf(ctx: QueryCtx, userId: string) {
  return await ctx.db
    .query("collectionFeeds")
    .withIndex("by_user", (q) => q.eq("userId", userId))
    .first();
}

export async function feedEpoch(ctx: QueryCtx, userId: string): Promise<number> {
  return EPOCH + ((await feedOf(ctx, userId))?.epoch ?? 0);
}

// Call when thoughts are deleted outright.
export async function restartFeed(ctx: MutationCtx, userId: string): Promise<void> {
  const feed = await feedOf(ctx, userId);
  const epoch = Math.max((feed?.epoch ?? 0) + 1, Date.now());
  if (feed) await ctx.db.patch(feed._id, { epoch });
  else await ctx.db.insert("collectionFeeds", { userId, epoch });
}

export async function deleteFeed(ctx: MutationCtx, userId: string): Promise<void> {
  const feed = await feedOf(ctx, userId);
  if (feed) await ctx.db.delete(feed._id);
}
