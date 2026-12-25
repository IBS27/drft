// The Vercel build (`bun run build:deploy`): the landing build, the typecheck
// and the app build don't read each other's output, so they run side by side;
// the landing files are folded into dist once all three have passed.
import { spawn } from 'node:child_process'
import { cp, rename } from 'node:fs/promises'

interface Step {
  name: string
  command: string
  args: string[]
  cwd?: string
}

const steps: Step[] = [
  { name: 'landing', command: 'bun', args: ['run', 'build'], cwd: '../landing' },
  { name: 'typecheck', command: 'tsc', args: ['-b'] },
  { name: 'app', command: 'vite', args: ['build'] },
]

const running = new Set<ReturnType<typeof spawn>>()

// Output is held per step and printed whole when the step ends, so the three
// logs don't interleave.
function run(step: Step): Promise<void> {
  return new Promise((resolve, reject) => {
    const started = performance.now()
    const child = spawn(step.command, step.args, { cwd: step.cwd, stdio: ['ignore', 'pipe', 'pipe'] })
    running.add(child)
    const output: Buffer[] = []
    child.stdout.on('data', (chunk: Buffer) => output.push(chunk))
    child.stderr.on('data', (chunk: Buffer) => output.push(chunk))
    child.on('error', reject)
    child.on('close', (code) => {
      running.delete(child)
      const seconds = ((performance.now() - started) / 1000).toFixed(1)
      console.log(`\n── ${step.name} (${seconds}s)`)
      process.stdout.write(Buffer.concat(output))
      if (code === 0) resolve()
      else reject(new Error(`${step.name} failed (exit ${code})`))
    })
  })
}

try {
  await Promise.all(steps.map(run))
} catch (error) {
  for (const child of running) child.kill()
  console.error(`\n${error instanceof Error ? error.message : String(error)}`)
  process.exit(1)
}

await cp('../landing/dist/_astro', 'dist/_astro', { recursive: true })
await cp('../landing/dist/robots.txt', 'dist/robots.txt')
await cp('../landing/dist/index.html', 'dist/landing.html')
await cp('../landing/dist/privacy/index.html', 'dist/privacy.html')
// The shell must not ship as index.html: Vercel serves an existing file before
// it consults rewrites, so the `/` rewrite would never run.
await rename('dist/index.html', 'dist/app.html')
