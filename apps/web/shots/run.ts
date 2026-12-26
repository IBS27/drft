// Screenshots of every web page, from fixtures: no sign-in, no backend, no
// dev server. See "Screenshots" in AGENTS.md.
//   bun run shots [outDir] [name filter...]
import { mkdir, readFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { chromium, type Browser, type Page } from 'playwright-core'
import { build } from 'vite'

const root = fileURLToPath(new URL('..', import.meta.url))
const site = path.join(root, 'node_modules/.shots')
const [out = path.join(tmpdir(), 'drft-shots'), ...filters] = process.argv.slice(2)
const jobs = Number(process.env.SHOTS_JOBS ?? 4)
const NOW = new Date('2026-03-12T10:24:00-05:00')

const SIZES = {
  desktop: { width: 1440, height: 900 },
  mobile: { width: 390, height: 844 },
}
type Size = keyof typeof SIZES

// `shows` is text only the finished page has: the lazy-loading placeholder is
// just as still as the page it stands in for.
const PAGES: { name: string; path: string; shows: string; act?: (page: Page, size: Size) => Promise<void> }[] = [
  { name: 'signin', path: '/?signin', shows: 'Continue with Apple' },
  { name: 'consent', path: '/?consent', shows: 'Not now' },
  { name: 'home', path: '/', shows: 'Unfinished is fine' },
  {
    name: 'typing',
    path: '/',
    shows: 'Unfinished is fine',
    act: (page) => page.getByLabel('A thought', { exact: true }).fill('a lighthouse for people who are not lost'),
  },
  {
    name: 'find',
    path: '/',
    shows: 'Unfinished is fine',
    act: async (page, size) => {
      if (size === 'desktop') await page.keyboard.press('Control+k')
      else await page.getByRole('button', { name: 'Find a thought' }).click()
      await page.keyboard.type('garden')
      await page.getByRole('option').first().waitFor()
    },
  },
  { name: 'thought', path: '/thought/thought3', shows: 'Related thoughts' },
  { name: 'connections', path: '/connections', shows: 'Connections' },
  { name: 'held', path: '/held', shows: 'Held 5 days' },
  { name: 'resting', path: '/resting', shows: 'it became the clock idea' },
  { name: 'settings', path: '/settings', shows: 'Delete account' },
]

const TYPES: Partial<Record<string, string>> = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css',
  '.js': 'text/javascript',
  '.svg': 'image/svg+xml',
  '.woff2': 'font/woff2',
}

async function serve() {
  const server = createServer((req, res) => {
    const { pathname } = new URL(req.url ?? '/', 'http://localhost')
    const type = TYPES[path.extname(pathname)]
    const file = type ? path.join(site, path.normalize(pathname)) : path.join(site, 'index.html')
    readFile(file).then(
      (body) => res.setHeader('Content-Type', type ?? 'text/html; charset=utf-8').end(body),
      () => res.writeHead(404).end(),
    )
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  return { origin: `http://127.0.0.1:${(server.address() as AddressInfo).port}` }
}

// Ready when the fonts are in and the page has stopped changing, rather
// than after a guessed sleep.
async function settle(page: Page) {
  await page.evaluate(
    () =>
      new Promise<void>((resolve, reject) => {
        const QUIET = 150
        const giveUp = setTimeout(() => reject(new Error('still changing or loading after 15s')), 15_000)
        const loading = () =>
          [...document.querySelectorAll('[aria-label="loading"]')].some((mark) => mark.checkVisibility())
        const done = () => {
          if (document.fonts.status !== 'loaded' || loading()) {
            timer = setTimeout(done, QUIET)
            return
          }
          observer.disconnect()
          clearTimeout(giveUp)
          resolve()
        }
        let timer = setTimeout(done, QUIET)
        const observer = new MutationObserver(() => {
          clearTimeout(timer)
          timer = setTimeout(done, QUIET)
        })
        observer.observe(document, { subtree: true, childList: true, attributes: true, characterData: true })
      }),
  )
}

const shots = (['desktop', 'mobile'] as const).flatMap((size) =>
  (['light', 'dark'] as const).flatMap((scheme) =>
    PAGES.map((page) => ({ ...page, size, scheme, file: `${size}-${scheme}-${page.name}.png` })),
  ),
)

async function shoot(browser: Browser, origin: string, shot: (typeof shots)[number]) {
  const mobile = shot.size === 'mobile'
  const context = await browser.newContext({
    viewport: SIZES[shot.size],
    colorScheme: shot.scheme,
    deviceScaleFactor: 2,
    isMobile: mobile,
    hasTouch: mobile,
    locale: 'en-US',
    timezoneId: 'America/Chicago',
  })
  try {
    const page = await context.newPage()
    page.setDefaultTimeout(15_000)
    const errors: string[] = []
    page.on('pageerror', (error) => errors.push(error.message))
    await page.clock.setFixedTime(NOW)
    await page.goto(origin + shot.path)
    await page.getByText(shot.shows).filter({ visible: true }).first().waitFor()
    // The sidebar is its own chunk, and Find opens in it once it is there.
    const sidebar = !mobile && !['signin', 'consent'].includes(shot.name)
    if (sidebar) await page.getByText('New thought').filter({ visible: true }).first().waitFor()
    await settle(page)
    if (shot.act) {
      await shot.act(page, shot.size)
      await settle(page)
    }
    await page.screenshot({ path: path.join(out, shot.file), animations: 'disabled' })
    if (errors.length > 0) throw new Error(errors.join('; '))
  } finally {
    await context.close()
  }
}

// A killed Chrome can leave a call that neither returns nor throws.
function within<T>(ms: number, work: Promise<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`no answer in ${ms / 1000}s`)), ms)
    void work.then(resolve, reject).finally(() => clearTimeout(timer))
  })
}

const wanted = shots.filter((shot) => filters.every((filter) => shot.file.includes(filter)))
if (wanted.length === 0) {
  console.error(`no shot matches ${filters.join(' ')}; names look like ${shots[0].file}`)
  process.exit(1)
}

setTimeout(() => {
  console.error('gave up after 3 minutes')
  process.exit(1)
}, 180_000)
await mkdir(out, { recursive: true })
const started = performance.now()
const seconds = () => ((performance.now() - started) / 1000).toFixed(1)
await build({ configFile: path.join(root, 'vite.shots.config.ts'), root })
const built = seconds()
const { origin } = await serve()
const launch = () =>
  chromium.launch({
    channel: 'chrome',
    // Fixtures only: nothing here may reach the network.
    args: ['--host-resolver-rules=MAP * ~NOTFOUND , EXCLUDE 127.0.0.1'],
  })
let browser = launch()
let relaunched = false
let failed = 0
const queue = [...wanted]
await Promise.all(
  Array.from({ length: jobs }, async () => {
    for (let shot = queue.shift(); shot; shot = queue.shift()) {
      const used = browser
      try {
        await within(30_000, shoot(await used, origin, shot))
      } catch (error) {
        const message = error instanceof Error ? error.message.split('\n')[0] : String(error)
        // Another agent's `pkill chrome` takes this one with it: start over once.
        if (/browser has been closed|no answer/.test(message) && (browser !== used || !relaunched)) {
          if (browser === used) {
            relaunched = true
            browser = launch()
          }
          queue.push(shot)
          continue
        }
        failed += 1
        console.error(`${shot.file}: ${message}`)
      }
    }
  }),
)
console.log(`${wanted.length - failed} of ${wanted.length} shots in ${out} (built in ${built}s, finished in ${seconds()}s)`)
// Exits rather than closing: a Chrome that was killed may never answer, and
// Playwright ends the live one with the process.
process.exit(failed > 0 ? 1 : 0)
