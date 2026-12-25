import { defineConfig } from "vitest/config";

// Capped so runs from parallel worktrees share the machine: by default vitest
// sizes its pool to the CPU count. Seven short files finish as fast on four
// threads, in under half the memory.
export default defineConfig({
  test: { pool: "threads", minWorkers: 1, maxWorkers: 4 },
});
