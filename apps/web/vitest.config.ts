import { defineConfig } from "vitest/config";

// Its own config, so tests never load vite.config.ts — whose landing-site
// plugin builds apps/landing whenever a Vite server starts.
export default defineConfig({
  test: {
    include: ["src/**/*.test.ts"],
    // Vitest sizes its worker pool to the machine (one fork per core, less
    // one). On a shared 16-core host that is a burst of processes for a
    // handful of test files; four finish just as fast.
    poolOptions: { forks: { minForks: 1, maxForks: 4 } },
  },
});
