/// <reference types="vite/client" />
import { convexTest } from "convex-test";
import { vi } from "vitest";
import { internal } from "../convex/_generated/api";
import schema from "../convex/schema";

export const modules = import.meta.glob("../convex/**/*.ts");

export type Setup = ReturnType<typeof convexTest>;

export const MINUTE = 60_000;
export const HOUR = 3_600_000;
export const DAY = 86_400_000;

// A deployment as it is once migrations:backfillFastPaths has finished
// (on an empty one it finishes at once): every reader on its fast path.
export async function migratedDeployment(
  options?: Parameters<typeof convexTest>[0],
): Promise<Setup> {
  const t = convexTest(options ?? schema, modules);
  await t.mutation(internal.migrations.backfillFastPaths, {});
  await t.finishAllScheduledFunctions(vi.runAllTimers);
  return t;
}
