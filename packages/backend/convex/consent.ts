import { v } from "convex/values";
import {
  internalMutation,
  internalQuery,
  mutation,
  query,
} from "./_generated/server";
import type { QueryCtx } from "./_generated/server";
import { internal } from "./_generated/api";
import { isAccountDeleting } from "./account";
import { hasEmbedding } from "./embeddings";

// Connections need each thought's text sent to OpenAI for an embedding.
// That only happens with the user's explicit permission (App Store
// guideline 5.1.2(i)): no row means "not asked yet" and, like a refusal,
// sends nothing. Captures made before a decision simply wait — allowing
// later catches them up.

const CATCH_UP_PAGE_SIZE = 100;
// How long the next page waits for one that never says it has finished.
const CATCH_UP_PATIENCE_MS = 60_000;

export async function allowsAiConnections(
  ctx: QueryCtx,
  userId: string,
): Promise<boolean> {
  const row = await ctx.db
    .query("consents")
    .withIndex("by_user", (q) => q.eq("userId", userId))
    .unique();
  return row?.aiConnections === true;
}

// null = never asked; clients show the permission prompt once.
export const get = query({
  args: {},
  returns: v.union(v.null(), v.object({ aiConnections: v.boolean() })),
  handler: async (ctx) => {
    const identity = await ctx.auth.getUserIdentity();
    if (!identity) return null;
    const row = await ctx.db
      .query("consents")
      .withIndex("by_user", (q) => q.eq("userId", identity.subject))
      .unique();
    return row ? { aiConnections: row.aiConnections } : null;
  },
});

export const setAiConnections = mutation({
  args: { allowed: v.boolean() },
  returns: v.null(),
  handler: async (ctx, { allowed }) => {
    const identity = await ctx.auth.getUserIdentity();
    if (!identity) throw new Error("Not signed in");
    const userId = identity.subject;
    // A deleted account's consent was removed with its settings; nothing
    // may bring the row back.
    if (await isAccountDeleting(ctx, userId))
      throw new Error("Account is being deleted");
    const existing = await ctx.db
      .query("consents")
      .withIndex("by_user", (q) => q.eq("userId", userId))
      .unique();
    const decision = { aiConnections: allowed, decidedAt: Date.now() };
    if (existing) await ctx.db.patch(existing._id, decision);
    else await ctx.db.insert("consents", { userId, ...decision });

    if (allowed && existing?.aiConnections !== true) {
      await ctx.scheduler.runAfter(0, internal.consent.catchUp, {
        userId,
        cursor: null,
      });
    }
    return null;
  },
});

// Only the previous `enrich` action calls this (see the note at the end of
// store.ts); remove it with those.
export const allowed = internalQuery({
  args: { userId: v.string() },
  returns: v.boolean(),
  handler: (ctx, { userId }) => allowsAiConnections(ctx, userId),
});

// Enriches what was captured while permission was missing, a page at a
// time — one enrichment action per page, not per thought. Re-checks
// permission on every page so turning it off mid-way stops the walk.
//
// Pages take turns, so each can link to all the thoughts before it: the
// next one is scheduled for later, and the enrichment brings it forward
// when it ends, well or badly. If it dies, the next comes by itself.
export const catchUp = internalMutation({
  args: { userId: v.string(), cursor: v.union(v.string(), v.null()) },
  returns: v.null(),
  handler: async (ctx, { userId, cursor }) => {
    if (!(await allowsAiConnections(ctx, userId))) return null;
    const result = await ctx.db
      .query("thoughts")
      .withIndex("by_user", (q) => q.eq("userId", userId))
      .paginate({ cursor, numItems: CATCH_UP_PAGE_SIZE });
    const embedded = await Promise.all(
      result.page.map((thought) => hasEmbedding(ctx, thought)),
    );
    const thoughtIds = [];
    for (let i = 0; i < result.page.length; i++) {
      if (!embedded[i]) thoughtIds.push(result.page[i]._id);
    }
    const enriching = thoughtIds.length > 0;
    const next = result.isDone
      ? undefined
      : await ctx.scheduler.runAfter(
          enriching ? CATCH_UP_PATIENCE_MS : 0,
          internal.consent.catchUp,
          { userId, cursor: result.continueCursor },
        );
    if (enriching) {
      await ctx.scheduler.runAfter(0, internal.enrichment.enrichMany, {
        thoughtIds,
        next,
      });
    }
    return null;
  },
});

export const catchUpNow = internalMutation({
  args: { next: v.id("_scheduled_functions") },
  returns: v.null(),
  handler: async (ctx, { next }) => {
    const job = await ctx.db.system.get(next);
    if (job?.state.kind !== "pending") return null;
    await ctx.scheduler.cancel(next);
    await ctx.scheduler.runAfter(0, internal.consent.catchUp, job.args[0]);
    return null;
  },
});
