import { defineConfig } from "vitest/config";

// The two tests that run against Convex's real transaction limits take
// about two seconds each alone and are pure CPU. On a busy machine (several
// agents testing at once) they crossed Vitest's five-second default and
// failed with nothing wrong, so the limit is the only thing raised here.
export default defineConfig({
  test: { include: ["test/**/*.test.ts"], testTimeout: 30_000 },
});
