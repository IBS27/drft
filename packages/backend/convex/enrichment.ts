import { v } from "convex/values";
import { embedMany } from "ai";
import { internalAction } from "./_generated/server";
import type { ActionCtx } from "./_generated/server";
import { internal } from "./_generated/api";
import type { Id } from "./_generated/dataModel";
import { EMBEDDING_MODEL, openaiProvider } from "./ai/models";
import { LINK_CANDIDATES } from "./ai/limits";

type BackfillEmbeddingsResult = {
  embedded: number;
  scheduledNextBatch: boolean;
};

const BACKFILL_PAGE_SIZE = 100;
// One more than the linker weighs: a thought that already has an
// embedding finds itself first.
const SEARCH_LIMIT = LINK_CANDIDATES + 1;
// How many thoughts of a page are searched at once and written in one
// transaction. Each write that links re-sends the whole connections map to
// every client that has it open, so fewer is better; an embedding is
// ~14 KB and each neighbour's is read too, so not all hundred.
const WRITE_BATCH_SIZE = 25;
// Convex's Convex-runtime actions run 8 operations at a time, and one search
// node 20 vector searches for everybody it serves.
const SEARCHES_AT_ONCE = 8;

// The silent work after every capture: embed, search for resonant older
// thinking, and link related thoughts. Nothing here notifies anyone.
// One read (which also re-checks permission, right before the text leaves
// for OpenAI), the embedding, the search, one write.
export const enrich = internalAction({
  args: { thoughtId: v.id("thoughts") },
  handler: async (ctx, { thoughtId }) => {
    await enrichThoughts(ctx, [thoughtId]);
  },
});

// The same for a page of thoughts at once — what was captured while
// permission was missing (consent.catchUp). One request embeds them all;
// they are then searched and written a batch at a time, in order, so a
// thought can link to the ones before it in the same page.
export const enrichMany = internalAction({
  args: {
    thoughtIds: v.array(v.id("thoughts")),
    // The catch-up's next page, waiting for this one (consent.catchUp).
    next: v.optional(v.id("_scheduled_functions")),
  },
  handler: async (ctx, { thoughtIds, next }) => {
    try {
      await enrichThoughts(ctx, thoughtIds);
    } catch (error) {
      // One refused text or one bad moment must not leave a whole page
      // unconnected: each thought still without an embedding gets its own try.
      await ctx.runMutation(internal.store.enrichApart, { thoughtIds });
      throw error;
    } finally {
      if (next) await ctx.runMutation(internal.consent.catchUpNow, { next });
    }
  },
});

async function enrichThoughts(ctx: ActionCtx, thoughtIds: Id<"thoughts">[]) {
  const { thoughts, searchLegacyIndex } = await ctx.runQuery(
    internal.store.enrichmentContext,
    { thoughtIds },
  );
  if (thoughts.length === 0) return;
  const openai = openaiProvider();
  const { embeddings } = await embedMany({
    model: openai.textEmbedding(EMBEDDING_MODEL),
    values: thoughts.map((t) => t.text),
  });

  const embedded = thoughts.map(({ _id: thoughtId, userId }, i) => ({
    thoughtId,
    userId,
    embedding: embeddings[i],
  }));
  for (let i = 0; i < embedded.length; i += WRITE_BATCH_SIZE) {
    const batch = embedded.slice(i, i + WRITE_BATCH_SIZE);
    if (batch.length > 1) {
      try {
        const searchedAt = Date.now();
        const searched = [];
        for (let j = 0; j < batch.length; j += SEARCHES_AT_ONCE) {
          searched.push(
            ...(await Promise.all(
              batch.slice(j, j + SEARCHES_AT_ONCE).map(async (thought) => ({
                thoughtId: thought.thoughtId,
                embedding: thought.embedding,
                neighbours: await neighboursOf(ctx, thought, searchLegacyIndex),
              })),
            )),
          );
        }
        await ctx.runMutation(internal.store.enrichedMany, {
          userId: batch[0].userId,
          searchedAt,
          thoughts: searched,
        });
        continue;
      } catch (error) {
        // One bad search or an oversized transaction must not cost the
        // whole batch: go through it one by one, below.
        console.warn("Enriching a batch failed; retrying one by one", error);
      }
    }
    for (const thought of batch) {
      await ctx.runMutation(internal.store.enriched, {
        thoughtId: thought.thoughtId,
        embedding: thought.embedding,
        neighbours: await neighboursOf(ctx, thought, searchLegacyIndex),
        // The batch may have been written and only its answer lost.
        ...(batch.length > 1 ? { unlessSaved: true } : {}),
      });
    }
  }
}

type Embedded = {
  thoughtId: Id<"thoughts">;
  userId: string;
  embedding: number[];
};

async function neighboursOf(
  ctx: ActionCtx,
  { userId, embedding: vector }: Embedded,
  searchLegacyIndex: boolean,
) {
  // Until the backfill has moved them (migrationState.ts), older
  // embeddings are still on their thoughts. That index is searched
  // first: an embedding only ever moves from there to the new table, so
  // one the backfill moves between the two searches is seen by the
  // second (possibly by both — the write counts a thought once).
  const legacyHits = searchLegacyIndex
    ? await ctx.vectorSearch("thoughts", "by_embedding", {
        vector,
        limit: SEARCH_LIMIT,
        filter: (q) => q.eq("userId", userId),
      })
    : [];
  // Resting thoughts stay searchable so older thinking can still connect.
  const hits = await ctx.vectorSearch("thoughtEmbeddings", "by_embedding", {
    vector,
    limit: SEARCH_LIMIT,
    filter: (q) => q.eq("userId", userId),
  });
  return [
    ...legacyHits.map((hit) => ({ thoughtId: hit._id, score: hit._score })),
    ...hits.map((hit) => ({ embeddingId: hit._id, score: hit._score })),
  ];
}

// One-time catch-up for thoughts captured before embeddings were introduced.
// Only thoughts whose owner allowed connections are sent (store.unembedded).
// Run with: bunx convex run enrichment:backfillEmbeddings
export const backfillEmbeddings = internalAction({
  args: {
    cursor: v.optional(v.string()),
    pageSize: v.optional(v.number()),
  },
  handler: async (
    ctx,
    { cursor, pageSize },
  ): Promise<BackfillEmbeddingsResult> => {
    const boundedPageSize = Math.max(
      1,
      Math.min(BACKFILL_PAGE_SIZE, Math.floor(pageSize ?? BACKFILL_PAGE_SIZE)),
    );
    const thoughts = await ctx.runQuery(internal.store.unembedded, {
      cursor: cursor ?? null,
      pageSize: boundedPageSize,
    });

    // Never embed an incomplete page or advance past it. Shrinking both the
    // row and byte-bounded scan makes progress without split-range bookkeeping.
    if (thoughts.pageStatus === "SplitRequired") {
      if (boundedPageSize === 1) {
        throw new Error("A single thought exceeds the backfill read limit");
      }
      const retryArgs: { cursor?: string; pageSize: number } = {
        pageSize: Math.max(1, Math.floor(boundedPageSize / 2)),
      };
      if (cursor !== undefined) retryArgs.cursor = cursor;
      await ctx.scheduler.runAfter(
        0,
        internal.enrichment.backfillEmbeddings,
        retryArgs,
      );
      return { embedded: 0, scheduledNextBatch: true };
    }

    let embedded = 0;
    if (thoughts.page.length > 0) {
      const openai = openaiProvider();
      const { embeddings } = await embedMany({
        model: openai.textEmbedding(EMBEDDING_MODEL),
        values: thoughts.page.map((t) => t.text),
      });
      for (let i = 0; i < thoughts.page.length; i++) {
        await ctx.runMutation(internal.store.patchThoughtEmbedding, {
          thoughtId: thoughts.page[i]._id,
          embedding: embeddings[i],
        });
        embedded += 1;
      }
    }

    if (!thoughts.isDone) {
      await ctx.scheduler.runAfter(
        0,
        internal.enrichment.backfillEmbeddings,
        { cursor: thoughts.continueCursor, pageSize: boundedPageSize },
      );
    }
    return { embedded, scheduledNextBatch: !thoughts.isDone };
  },
});
