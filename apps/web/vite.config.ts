import { spawn } from 'node:child_process'
import { readFile } from 'node:fs/promises'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import tailwindcss from '@tailwindcss/vite'
import { tanstackRouter } from '@tanstack/router-plugin/vite'
import react from '@vitejs/plugin-react'
import { defineConfig, type Plugin, type ViteDevServer } from 'vite'

const landingRoot = fileURLToPath(new URL('../landing', import.meta.url))
const landingDist = path.join(landingRoot, 'dist')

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

// Dev mirror of the rewrites in vercel.json: signed-out "/" gets the Astro
// landing page, "/privacy" its privacy page, "/_astro/*" and "/robots.txt"
// its build assets, and "/?signin" bypasses the landing so its CTA reaches
// the app's sign-in screen. The landing is served from apps/landing/dist —
// built the first time a landing page or asset is requested, then rebuilt
// (and page-reloaded) when apps/landing sources change. A dev server that is
// only ever asked for the app (signed in, "/?signin", any other route) never
// pays for an Astro build or for watching the landing sources.
// Astro's own dev-module URLs (/src/*, /@vite/*) would collide with this
// server's, so the built output is what production-faithful dev serving
// requires; for focused landing work with HMR, run `bun dev` in apps/landing.
function landingSite(): Plugin {
  let building: Promise<boolean> | undefined

  const build = (server: ViteDevServer): Promise<boolean> => {
    building = new Promise((resolve) => {
      const child = spawn('bun', ['run', 'build'], { cwd: landingRoot, stdio: 'ignore' })
      child.on('error', () => resolve(false))
      child.on('exit', (code) => {
        if (code !== 0) server.config.logger.error(`landing build failed (exit ${code}) — run \`bun run build\` in apps/landing for details`)
        resolve(code === 0)
      })
    })
    return building
  }

  return {
    name: 'drft:landing-site',
    apply: 'serve',
    configureServer(server) {
      const watched = [path.join(landingRoot, 'src'), path.join(landingRoot, 'public'), path.join(landingRoot, 'astro.config.mjs')]
      let timer: ReturnType<typeof setTimeout> | undefined

      // The first landing request builds the site and starts watching its
      // sources; every later one waits on whichever build is newest.
      const landing = (): Promise<boolean> => {
        if (building) return building
        server.config.logger.info('building landing site (apps/landing)…')
        server.watcher.add(watched)
        server.watcher.on('all', (_event, file) => {
          if (!watched.some((w) => file === w || file.startsWith(w + path.sep))) return
          clearTimeout(timer)
          timer = setTimeout(() => {
            void build(server).then((ok) => {
              if (!ok) return
              server.config.logger.info('landing rebuilt — reloading')
              server.ws.send({ type: 'full-reload', path: '*' })
            })
          }, 300)
        })
        return build(server)
      }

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

        void landing().then(async () => {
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
