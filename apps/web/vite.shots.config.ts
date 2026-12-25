import { fileURLToPath } from 'node:url'
import tailwindcss from '@tailwindcss/vite'
import { tanstackRouter } from '@tanstack/router-plugin/vite'
import react from '@vitejs/plugin-react'
import { defineConfig } from 'vite'

const local = (file: string) => fileURLToPath(new URL(file, import.meta.url))

// The app as `bun run shots` photographs it: the real UI with Clerk and
// Convex swapped for fixtures. Never deployed.
export default defineConfig({
  plugins: [tanstackRouter({ target: 'react', autoCodeSplitting: true }), react(), tailwindcss()],
  define: { 'import.meta.env.VITE_CONVEX_URL': '""', 'import.meta.env.VITE_CLERK_PUBLISHABLE_KEY': '""' },
  resolve: {
    alias: [
      { find: /^@clerk\/clerk-react$/, replacement: local('./shots/clerk.tsx') },
      { find: /^convex\/react$/, replacement: local('./shots/convex.tsx') },
    ],
  },
  build: { outDir: 'node_modules/.shots', emptyOutDir: true, minify: false, reportCompressedSize: false, rolldownOptions: { checks: { pluginTimings: false } } },
  logLevel: 'warn',
})
