import { spawn } from 'node:child_process'
import { readFile, readdir, stat } from 'node:fs/promises'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import tailwindcss from '@tailwindcss/vite'
import { tanstackRouter } from '@tanstack/router-plugin/vite'
import react from '@vitejs/plugin-react'
import { defineConfig, type Plugin, type ViteDevServer } from 'vite'

const landingRoot = fileURLToPath(new URL('../landing', import.meta.url))
const landingDist = path.join(landingRoot, 'dist')

// What the dev server watches to rebuild the landing, and what else its build
// reads: the shared tokens, and the dependencies.
const LANDING_SOURCES = ['src', 'public', 'astro.config.mjs'].map((p) => path.join(landingRoot, p))
const LANDING_INPUTS = [
  ...LANDING_SOURCES,
  path.join(landingRoot, 'package.json'),
  fileURLToPath(new URL('./src/tokens.css', import.meta.url)),
  fileURLToPath(new URL('../../bun.lock', import.meta.url)),
]

// Landing pages and assets served alongside the app in production: the
// privacy page (a vercel.json rewrite) and the build assets build:deploy copies.
const LANDING_PAGES: Partial<Record<string, string>> = { '/privacy': '/privacy/index.html' }
const LANDING_ASSETS = /^\/(_astro\/|robots\.txt$)/

const MIME: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css',
  '.js': 'text/javascript',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.webp': 'image/webp',
  '.avif': 'image/avif',
  '.ico': 'image/x-icon',
  '.txt': 'text/plain',
  '.xml': 'application/xml',
  '.json': 'application/json',
  '.woff2': 'font/woff2',
}

// Whether every built page is newer than everything the build reads. Folders
// count too: deleting a file only touches its folder.
async function landingIsFresh(): Promise<boolean> {
  const modified = async (file: string) => (await stat(file)).mtimeMs
  try {
    const pages = ['/index.html', ...Object.values(LANDING_PAGES)].map((page) => path.join(landingDist, page ?? ''))
    const built = Math.min(...(await Promise.all(pages.map(modified))))
    for (const input of LANDING_INPUTS) {
      if ((await modified(input)) >= built) return false
      if (!(await stat(input)).isDirectory()) continue
      const inside = await readdir(input, { recursive: true })
      const times = await Promise.all(inside.map((file) => modified(path.join(input, file))))
      if (times.some((time) => time >= built)) return false
    }
    return true
  } catch {
    return false
  }
}

// Dev mirror of the rewrites in vercel.json: signed-out "/" gets the Astro
// landing page, "/privacy" its privacy page, "/_astro/*" and "/robots.txt"
// its build assets, and "/?signin" bypasses the landing so its CTA reaches
// the app's sign-in screen. The landing is served from apps/landing/dist —
// built when a landing page is first asked for, unless dist is already newer
// than its sources, and rebuilt (then page-reloaded) when they change. Most
// dev servers only ever show the signed-in app, and those never build it.
// Astro's own dev-module URLs (/src/*, /@vite/*) would collide with this
// server's, so the built output is what production-faithful dev serving
// requires; for focused landing work with HMR, run `bun dev` in apps/landing.
function landingSite(): Plugin {
  // Unset until a landing page is asked for.
  let building: Promise<boolean> | undefined

  const runBuild = (server: ViteDevServer) =>
    new Promise<boolean>((resolve) => {
      server.config.logger.info('building landing site (apps/landing)…')
      const child = spawn('bun', ['run', 'build'], { cwd: landingRoot, stdio: 'ignore' })
      child.on('error', () => resolve(false))
      child.on('exit', (code) => {
        if (code !== 0) server.config.logger.error(`landing build failed (exit ${code}) — run \`bun run build\` in apps/landing for details`)
        resolve(code === 0)
      })
    })

  return {
    name: 'drft:landing-site',
    apply: 'serve',
    configureServer(server) {
      const ready = () => (building ??= landingIsFresh().then((fresh) => fresh || runBuild(server)))

      server.watcher.add(LANDING_SOURCES)
      let timer: ReturnType<typeof setTimeout> | undefined
      server.watcher.on('all', (_event, file) => {
        if (!building || !LANDING_SOURCES.some((w) => file === w || file.startsWith(w + path.sep))) return
        clearTimeout(timer)
        timer = setTimeout(() => {
          // After the running build, never beside it: both write to dist.
          const rebuilt = (building ?? Promise.resolve(false)).then(() => runBuild(server))
          building = rebuilt
          void rebuilt.then((ok) => {
            if (!ok || building !== rebuilt) return
            server.config.logger.info('landing rebuilt — reloading')
            server.ws.send({ type: 'full-reload', path: '*' })
          })
        }, 300)
      })

      server.middlewares.use((req, res, next) => {
        const url = new URL(req.url ?? '/', 'http://localhost')
        const landingHome =
          url.pathname === '/' &&
          !url.searchParams.has('signin') &&
          !url.searchParams.has('__clerk_handshake') &&
          !isSignedIn(req.headers.cookie)
        const page = landingHome ? '/index.html' : LANDING_PAGES[url.pathname]
        if (!page && !LANDING_ASSETS.test(url.pathname)) return next()

        const file = path.normalize(path.join(landingDist, page ?? decodeURIComponent(url.pathname)))
        if (!file.startsWith(landingDist + path.sep)) return next()

        void ready().then(async () => {
          try {
            let body = await readFile(file)
            if (page) {
              // Hook the page into this server's HMR socket so landing
              // rebuilds can trigger a full reload.
              body = Buffer.from(
                body.toString().replace('</head>', '<script type="module" src="/@vite/client"></script></head>'),
              )
            }
            res.setHeader('Content-Type', MIME[path.extname(file)] ?? 'application/octet-stream')
            res.end(body)
          } catch {
            res.statusCode = page ? 503 : 404
            res.end(page ? 'landing site not built — check the dev server log' : 'not found')
          }
        })
      })
    },
  }
}

// Clerk maintains a `__client_uat` cookie on the root domain; "0" means signed
// out. This is only a routing hint — real auth stays with ClerkJS and Convex.
// Keep in sync with the "/" rewrite in vercel.json, whose `missing` cookie
// condition is the same test: `(?!0$).+` matches the whole value, so an
// absent, empty or "0" cookie is signed out and anything else signed in.
function isSignedIn(cookieHeader: string | undefined): boolean {
  const uat = cookieHeader?.match(/(?:^|;\s*)__client_uat=([^;]*)/)?.[1]
  return uat !== undefined && uat !== '' && uat !== '0'
}

// Decode Clerk's frontend API origin from VITE_CLERK_PUBLISHABLE_KEY at build
// time so <link rel="preconnect"> starts DNS+TLS while HTML parses (before JS
// boots), and preload the Geist Latin woff2 font to eliminate the CSS->font waterfall.
function clerkOriginFromKey(key: string | undefined): string | null {
  const encoded = key?.replace(/^pk_(?:test|live)_/, '')
  if (!encoded || encoded === key) return null
  try {
    const host = Buffer.from(encoded, 'base64').toString('utf8').replace(/\$$/, '')
    return /^[\w.-]+$/.test(host) ? `https://${host}` : null
  } catch {
    return null
  }
}

function headOptimizations(): Plugin {
  return {
    name: 'drft:head-optimizations',
    transformIndexHtml: {
      order: 'post',
      handler(html, ctx) {
        const tags: { tag: string; attrs: Record<string, string | boolean>; injectTo: 'head' }[] = []
        const clerkOrigin = clerkOriginFromKey(process.env.VITE_CLERK_PUBLISHABLE_KEY)
        if (clerkOrigin) {
          tags.push({
            tag: 'link',
            attrs: { rel: 'preconnect', href: clerkOrigin, crossorigin: '' },
            injectTo: 'head',
          })
        }
        // Preload the primary Latin variable font emitted by @fontsource-variable/geist.
        if (ctx.bundle) {
          for (const fileName of Object.keys(ctx.bundle)) {
            if (/geist-latin-wght-normal-[^/]+\.woff2$/.test(fileName)) {
              tags.push({
                tag: 'link',
                attrs: {
                  rel: 'preload',
                  as: 'font',
                  type: 'font/woff2',
                  href: `/${fileName}`,
                  crossorigin: '',
                },
                injectTo: 'head',
              })
              break
            }
          }
        }
        // Strip unreplaced %VITE_CONVEX_URL% preconnect if built without env set.
        const cleaned = html.replace(/\s*<link rel="preconnect" href="%VITE_CONVEX_URL%"\s*\/?>/g, '')
        return { html: cleaned, tags }
      },
    },
  }
}

// Stops a dev server nobody is using: no request and no open tab for two
// hours (an open tab holds the HMR socket, so it keeps the server up). Forgotten
// servers pile up across worktrees, and each holds memory and file watchers.
// DRFT_DEV_IDLE_MINUTES changes the wait; 0 turns this off.
function stopWhenIdle(): Plugin {
  return {
    name: 'drft:stop-when-idle',
    apply: 'serve',
    configureServer(server) {
      const minutes = Number(process.env.DRFT_DEV_IDLE_MINUTES ?? 120)
      if (!(minutes > 0)) return
      const limit = minutes * 60_000
      // performance.now() stands still while the machine sleeps, on Linux and macOS.
      let lastUsed = performance.now()
      server.middlewares.use((_req, _res, next) => {
        lastUsed = performance.now()
        next()
      })
      const timer = setInterval(() => {
        if (server.ws.clients.size > 0) lastUsed = performance.now()
        if (performance.now() - lastUsed < limit) return
        clearInterval(timer)
        server.config.logger.info(`nobody has used this server for ${minutes} minutes, stopping (DRFT_DEV_IDLE_MINUTES=0 keeps it running)`)
        void server.close().finally(() => process.exit(0))
      }, Math.min(limit, 60_000))
      timer.unref()
    },
  }
}

// https://vite.dev/config/
export default defineConfig({
  plugins: [
    tanstackRouter({
      target: 'react',
      autoCodeSplitting: true,
      codeSplittingOptions: {
        // Keep the entry `/` route in the main bundle so CaptureField mounts at
        // 0ms without an extra sequential route-chunk round trip.
        splitBehavior: ({ routeId }) => (routeId === '/' ? [] : undefined),
      },
    }),
    react(),
    tailwindcss(),
    stopWhenIdle(),
    landingSite(),
    headOptimizations(),
  ],
  build: {
    rolldownOptions: {
      output: {
        // Avoid fragmenting initial load into ~20 tiny <2KB micro-chunks while
        // keeping heavy lazy features (connections, SignIn, settings, etc.) split.
        codeSplitting: {
          minSize: 12_000,
          groups: [
            {
              name: 'vendor-react',
              test: /node_modules\/(react|react-dom|scheduler)\//,
              priority: 20,
            },
            {
              name: 'vendor-convex',
              test: /node_modules\/convex\//,
              priority: 15,
            },
            {
              name: 'vendor-clerk',
              test: /node_modules\/@clerk\//,
              priority: 15,
            },
            {
              name: 'vendor-router',
              test: /node_modules\/@tanstack\//,
              priority: 15,
            },
          ],
        },
      },
    },
  },
})
