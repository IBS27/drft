import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    include: ["test/**/*.test.ts"],
    // Vitest sizes its worker pool to the machine (one fork per core, less
    // one). On a shared 16-core host that is a burst of processes for a
    // handful of test files; four finish just as fast.
    poolOptions: { forks: { minForks: 1, maxForks: 4 } },
  },
});
