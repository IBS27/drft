import { v } from "convex/values";
import { mutation, query } from "./_generated/server";
import type { MutationCtx } from "./_generated/server";
import { isAccountDeleting } from "./account";

// The product's one real preference: when the daily email arrives. Both
// clients (web settings, iOS settings sheet) read and write the same row;
// the server sends the email, so the server owns the time.

export const DEFAULT_SEND_TIME = "08:00";

const SEND_TIME = /^([01]\d|2[0-3]):[0-5]\d$/;

function validTimezone(timezone: string): boolean {
  try {
    new Intl.DateTimeFormat("en-US", { timeZone: timezone });
    return true;
  } catch {
    return false;
  }
}

async function upsert(
  ctx: MutationCtx,
  args: { sendTime?: string; timezone: string; email?: string },
  onDeleting: "return" | "throw",
) {
  const identity = await ctx.auth.getUserIdentity();
  if (!identity) throw new Error("Not signed in");
  if (args.sendTime !== undefined && !SEND_TIME.test(args.sendTime))
    throw new Error("sendTime must be HH:MM (24h)");
  if (!validTimezone(args.timezone)) throw new Error("Unknown timezone");

  const [deleting, existing] = await Promise.all([
    isAccountDeleting(ctx, identity.subject),
    ctx.db
      .query("settings")
      .withIndex("by_user", (q) => q.eq("userId", identity.subject))
      .first(),
  ]);
  // A deleted account's settings were removed first so its emails stop;
  // nothing may bring the row back.
  if (deleting) {
    if (onDeleting === "return") return null;
    throw new Error("Account is being deleted");
  }
  // The identity's email is the truth when the JWT carries one; a
  // client-provided value only fills a first-time gap — it never
  // overwrites an address already on file.
  const email = identity.email ?? existing?.email ?? args.email;
  if (!email) throw new Error("No email available for this account");

  // A changed time or timezone changes when today's thought is due, so the
  // return loop looks again at its next tick (resurfacing.ts) rather than
  // whenever the old values said.
  const now = Date.now();
  if (!existing) {
    await ctx.db.insert("settings", {
      userId: identity.subject,
      email,
      sendTime: args.sendTime ?? DEFAULT_SEND_TIME,
      timezone: args.timezone,
      nextDueAt: now,
    });
    return identity.subject;
  }
  const sendTime = args.sendTime ?? existing.sendTime;
  const rescheduled =
    sendTime !== existing.sendTime || args.timezone !== existing.timezone;
  // `ensure` runs on every load and almost always finds nothing to change;
  // writing anyway would re-run every settings subscription each time.
  if (rescheduled || email !== existing.email) {
    await ctx.db.patch(existing._id, {
      email,
      sendTime,
      timezone: args.timezone,
      ...(rescheduled ? { nextDueAt: now } : {}),
    });
  }
  return identity.subject;
}

export const get = query({
  args: {},
  handler: async (ctx) => {
    const identity = await ctx.auth.getUserIdentity();
    if (!identity) return null;
    const row = await ctx.db
      .query("settings")
      .withIndex("by_user", (q) => q.eq("userId", identity.subject))
      .first();
    return row
      ? { sendTime: row.sendTime, timezone: row.timezone, email: row.email }
      : null;
  },
});

// Called once per signed-in load: creates the row (default 8:00, the
// client's timezone) so the daily email starts without a settings visit,
// and keeps the timezone current when the user travels.
export const ensure = mutation({
  args: { timezone: v.string(), email: v.optional(v.string()) },
  handler: async (ctx, args) => {
    // Runs on every load; a session that outlives its deleted account
    // simply has nothing to ensure.
    await upsert(ctx, args, "return");
  },
});

export const save = mutation({
  args: {
    sendTime: v.string(),
    timezone: v.string(),
    email: v.optional(v.string()),
  },
  handler: async (ctx, args) => {
    await upsert(ctx, args, "throw");
  },
});
