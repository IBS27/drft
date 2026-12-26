import { defineConfig } from "vitest/config";

// Its own config, so tests never load vite.config.ts — whose landing-site
// plugin builds apps/landing whenever a Vite server starts.
// Tests run in Node; a component test opts into a DOM with a
// `@vitest-environment happy-dom` comment on its first line.
export default defineConfig({
  test: {
    include: ["src/**/*.test.{ts,tsx}"],
    // By default vitest starts workers to match the CPU count, even for one file.
    minWorkers: 1,
    maxWorkers: 2,
  },
});
