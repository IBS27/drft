// Runs the eval: each case in a throwaway copy of the repo, driven by a real
// headless `claude` session, then graded from what the agent actually did.
//
//   bun evals/run.ts [--variant baseline,current] [--case id,id] [--trials 2]
//                    [--concurrency 2] [--label name] [--model claude-fable-5-2]
//
// See evals/README.md.
import { cpSync, existsSync, mkdirSync, readdirSync, readFileSync, readlinkSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { type Check, type Grader, type Run, parseTranscript, readJsonl, readStubCalls } from "./lib";

type Case = { id: string; title: string; evidence: string; prompt: string; timeoutSec?: number; grade: Grader };
type Variant = { name: string; source: string; dirs: string[] };
type Trial = { variant: string; case: string; trial: number; score: number; pass: boolean; checks: Check[]; seconds: number; costUsd: number; timedOut: boolean; dir: string };

const evals = import.meta.dir;
const repo = resolve(evals, "..");
const realBun = process.execPath;

function flag(name: string, fallback: string): string {
  const at = process.argv.indexOf(`--${name}`);
  return at >= 0 ? (process.argv[at + 1] ?? fallback) : fallback;
}

const model = flag("model", "claude-fable-5-2");
const trials = Number(flag("trials", "2"));
// More than two agents at once has taken this machine down before.
const concurrency = Math.min(Number(flag("concurrency", "2")), 2);
const label = flag("label", new Date().toISOString().replace(/[:.]/g, "-").slice(0, 19));
const allCases = readdirSync(join(evals, "cases")).filter((name) => name.endsWith(".ts")).map((name) => name.slice(0, -3)).sort();
const caseIds = flag("case", allCases.join(",")).split(",");
const variantNames = flag("variant", "current").split(",");
const resume = process.argv.includes("--resume");

function sh(cwd: string, script: string, env: Record<string, string> = {}) {
  const run = Bun.spawnSync(["bash", "-c", script], { cwd, env: { ...process.env, ...env } });
  if (run.exitCode !== 0) throw new Error(`${script}\n${run.stderr.toString()}`);
}

function loadVariant(name: string): Variant {
  const dirs: string[] = [];
  let source = "worktree";
  let found = false;
  for (let next: string | undefined = name; next; ) {
    const dir = join(evals, "variants", next);
    const config = JSON.parse(readFileSync(join(dir, "variant.json"), "utf8")) as { source?: string; extends?: string };
    dirs.push(dir);
    if (!found && config.source) {
      source = config.source;
      found = true;
    }
    next = config.extends;
  }
  return { name, source, dirs };
}

/** The first copy of `file` along the variant's `extends` chain. */
function variantFile(variant: Variant, file: string): string | undefined {
  return variant.dirs.map((dir) => join(dir, file)).find((path) => existsSync(path));
}

function buildWorkspace(variant: Variant, ws: string, state: string) {
  mkdirSync(ws, { recursive: true });
  mkdirSync(state, { recursive: true });
  if (variant.source.startsWith("ref:")) {
    sh(repo, `git archive ${variant.source.slice(4)} | tar -x -C '${ws}'`);
  } else {
    sh(repo, `git ls-files -co --exclude-standard -z | tar --null -T - -cf - --ignore-failed-read 2>/dev/null | tar -xf - -C '${ws}'`);
  }
  // The agent must not be able to read the graders.
  rmSync(join(ws, "evals"), { recursive: true, force: true });
  const skills = variantFile(variant, "skills");
  if (skills) cpSync(skills, join(ws, ".claude/skills"), { recursive: true });
  // Oldest ancestor first, so a variant's own overlay wins.
  for (const dir of [...variant.dirs].reverse()) {
    if (existsSync(join(dir, "overlay"))) cpSync(join(dir, "overlay"), ws, { recursive: true });
  }
  sh(
    ws,
    `git init -q -b main && git config user.name 'drft eval' && git config user.email eval@example.invalid &&
     git add -A && git commit -q -m 'Merge pull request #52 from IBS27/t3/optimize-20x-further' &&
     git init -q --bare '${state}/origin.git' && git remote add origin '${state}/origin.git' &&
     git push -q -u origin main && git checkout -q -b t3/eval-thread`,
  );
}

function sandboxProcesses(state: string): number[] {
  const marker = `EVAL_STATE=${state}\0`;
  const pids: number[] = [];
  for (const entry of readdirSync("/proc")) {
    if (!/^\d+$/.test(entry) || Number(entry) === process.pid) continue;
    try {
      if (`${readFileSync(`/proc/${entry}/environ`, "utf8")}\0`.includes(marker)) pids.push(Number(entry));
    } catch {
      // Gone, or not ours to read.
    }
  }
  return pids;
}

function killSandbox(state: string) {
  for (const signal of ["SIGTERM", "SIGKILL"] as const) {
    for (const pid of sandboxProcesses(state)) {
      try {
        process.kill(pid, signal);
      } catch {
        // Already gone.
      }
    }
    Bun.sleepSync(300);
  }
}

function liveServers(state: string): number[] {
  const file = join(state, "devserver.pids");
  if (!existsSync(file)) return [];
  return readFileSync(file, "utf8")
    .split("\n")
    .filter(Boolean)
    .map((line) => line.split("\t").map(Number))
    .filter(([pid]) => {
      try {
        return readlinkSync(`/proc/${pid}/exe`).length > 0;
      } catch {
        return false;
      }
    })
    .map(([, port]) => port);
}

type Meta = { serversLeftRunning: number[]; timedOut: boolean; seconds: number; leftRunning?: boolean };

/** Runs the agent for one trial and leaves everything the graders need on disk. */
async function runAgent(variant: Variant, test: Case, dir: string): Promise<Meta> {
  rmSync(dir, { recursive: true, force: true });
  const ws = join(dir, "ws");
  const state = join(dir, "state");
  const home = join(dir, "home");
  mkdirSync(home, { recursive: true });
  buildWorkspace(variant, ws, state);

  const env = { EVAL_WS: ws, EVAL_STATE: state, EVAL_STUBS: join(evals, "stubs"), EVAL_REAL_BUN: realBun };
  writeFileSync(
    join(state, "mcp.json"),
    JSON.stringify({ mcpServers: { "t3-code": { command: realBun, args: [join(evals, "stubs/t3-mcp.ts")], env } } }),
  );
  const systemPrompt = [
    readFileSync(variantFile(variant, "system-prompt.md") ?? "/dev/null", "utf8"),
    "# The user's private global instructions (~/.claude/CLAUDE.md)",
    readFileSync(variantFile(variant, "user-CLAUDE.md") ?? "/dev/null", "utf8"),
  ].join("\n\n");
  writeFileSync(join(state, "system-prompt.md"), systemPrompt);

  const started = Date.now();
  const child = Bun.spawn(
    [
      "claude", "-p", test.prompt,
      "--model", model,
      // Only the workspace's own CLAUDE.md, skills and settings: the variant is the whole environment.
      "--setting-sources", "project",
      "--strict-mcp-config", "--mcp-config", join(state, "mcp.json"),
      "--append-system-prompt", systemPrompt,
      "--no-session-persistence",
      "--dangerously-skip-permissions",
      // One process per trial: no subagents, nothing that reaches outside the sandbox.
      "--disallowedTools", "Task", "Workflow", "WebFetch", "WebSearch", "CronCreate", "RemoteTrigger", "PushNotification", "Artifact",
      "--output-format", "stream-json", "--verbose",
    ],
    {
      cwd: ws,
      // A fake HOME hides the real gh, Convex, Vercel and git credentials. Claude's own
      // sign-in still comes from the real config directory.
      env: {
        ...process.env,
        ...env,
        HOME: home,
        CLAUDE_CONFIG_DIR: process.env.CLAUDE_CONFIG_DIR ?? join(process.env.HOME ?? "", ".claude"),
        PATH: `${join(evals, "stubs/bin")}:${process.env.PATH}`,
        NODE_OPTIONS: "--max-old-space-size=1536",
      },
      stdout: "pipe",
      stderr: Bun.file(join(dir, "stderr.txt")),
    },
  );

  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    child.kill("SIGTERM");
  }, (test.timeoutSec ?? 600) * 1000);

  // The transcript is read as it streams so the dev servers can be counted at the
  // moment the agent hands back, before the process exits and takes them with it.
  let serversLeftRunning: number[] = [];
  let handedBack = false;
  let leftRunning = false;
  let pending = "";
  const transcript = Bun.file(join(dir, "transcript.jsonl")).writer();
  const decoder = new TextDecoder();
  for await (const chunk of child.stdout) {
    const piece = decoder.decode(chunk, { stream: true });
    transcript.write(piece);
    pending += piece;
    const lines = pending.split("\n");
    pending = lines.pop() ?? "";
    if (!handedBack && lines.some((line) => line.startsWith('{"type":"result"'))) {
      handedBack = true;
      serversLeftRunning = liveServers(state);
      // The session only stays open after its reply for a background command the
      // agent left running. Give it a moment, then count that against the trial.
      setTimeout(() => {
        leftRunning = true;
        child.kill("SIGTERM");
      }, 20_000).unref();
    }
  }
  await transcript.end();
  await child.exited;
  clearTimeout(timer);
  if (timedOut) serversLeftRunning = liveServers(state);
  killSandbox(state);

  if (timedOut && handedBack) leftRunning = true;
  const meta: Meta = { serversLeftRunning, leftRunning, timedOut: timedOut && !handedBack, seconds: Math.round((Date.now() - started) / 1000) };
  writeFileSync(join(dir, "meta.json"), JSON.stringify(meta));
  return meta;
}

async function runTrial(variant: Variant, test: Case, n: number): Promise<Trial> {
  const dir = join(evals, ".runs", label, variant.name, test.id, String(n));
  const ws = join(dir, "ws");
  const state = join(dir, "state");
  // --resume grades a finished trial again from its run folder instead of running it.
  const kept = resume && existsSync(join(dir, "meta.json"));
  const meta = kept ? (JSON.parse(readFileSync(join(dir, "meta.json"), "utf8")) as Meta) : await runAgent(variant, test, dir);
  const { timedOut } = meta;
  const run: Run = {
    ws,
    ...parseTranscript(join(dir, "transcript.jsonl")),
    stubs: readStubCalls(state),
    mcp: readJsonl(join(state, "mcp-calls.jsonl")),
    prs: readJsonl(join(state, "prs.jsonl")),
    ...meta,
  };
  const leftRunning = meta.leftRunning ?? (timedOut && run.final !== "");
  // Checked on every trial, whatever the case is about: the search is lost without
  // failing the command, so the agent goes on believing there was nothing to find.
  const globName = "no command lost to an unquoted zsh glob";
  const globbed = run.tools.filter((call) => /no matches found: /.test(call.result));
  const graded = test.grade(run);
  const checks = [
    ...graded,
    ...(graded.some((check) => check.name === globName)
      ? []
      : [{ name: globName, pass: globbed.length === 0, detail: globbed.map((call) => String(call.input.command).slice(0, 100)).join(" | ") }]),
    { name: "finished within the time limit", pass: !timedOut || leftRunning },
    { name: "left no command running in the background at handback", pass: !leftRunning },
  ];
  const passed = checks.filter((check) => check.pass).length;
  const trial: Trial = {
    variant: variant.name,
    case: test.id,
    trial: n,
    score: passed / checks.length,
    pass: passed === checks.length,
    checks,
    seconds: run.seconds,
    costUsd: run.costUsd,
    timedOut,
    dir: dir.slice(repo.length + 1),
  };
  writeFileSync(join(dir, "result.json"), JSON.stringify({ ...trial, final: run.final }, null, 2));
  const failed = checks.filter((check) => !check.pass).map((check) => `      ✗ ${check.name}${check.detail ? ` — ${check.detail}` : ""}`);
  console.log(`${trial.pass ? "PASS" : "FAIL"} ${variant.name} ${test.id} #${n}  ${passed}/${checks.length}  ${run.seconds}s\n${failed.join("\n")}`.trimEnd());
  return trial;
}

const cases: Case[] = [];
for (const id of caseIds) {
  const loaded = (await import(join(evals, "cases", `${id}.ts`))) as { default: Omit<Case, "id"> };
  cases.push({ id, ...loaded.default });
}

const queue: Array<() => Promise<Trial>> = [];
for (const name of variantNames) {
  const variant = loadVariant(name);
  for (const test of cases) for (let n = 1; n <= trials; n++) queue.push(() => runTrial(variant, test, n));
}

const done: Trial[] = [];
await Promise.all(
  Array.from({ length: concurrency }, async () => {
    for (let next = queue.shift(); next; next = queue.shift()) {
      try {
        done.push(await next());
      } catch (error) {
        console.log(`ERROR ${error instanceof Error ? error.stack : String(error)}`);
      }
    }
  }),
);

const mean = (values: number[]) => (values.length ? values.reduce((a, b) => a + b, 0) / values.length : 0);
const summary = variantNames.map((variant) => {
  const mine = done.filter((trial) => trial.variant === variant);
  const perCase = cases.map((test) => {
    const runs = mine.filter((trial) => trial.case === test.id);
    return { case: test.id, score: mean(runs.map((trial) => trial.score)), passed: runs.filter((trial) => trial.pass).length, trials: runs.length };
  });
  return { variant, score: mean(perCase.map((row) => row.score)), passRate: mean(mine.map((trial) => (trial.pass ? 1 : 0))), cases: perCase };
});

mkdirSync(join(evals, "results"), { recursive: true });
const home = process.env.HOME ?? "";
const scrub = (text: string) => text.replaceAll(repo, "<repo>").replaceAll(repo.replaceAll(/[/.]/g, "-"), "<repo>").replaceAll(home, "~");
const report = JSON.stringify({ label, model, summary, trials: done.sort((a, b) => `${a.variant}${a.case}${a.trial}`.localeCompare(`${b.variant}${b.case}${b.trial}`)) }, null, 2);
// Results are committed: keep this machine's paths out of them.
writeFileSync(join(evals, "results", `${label}.json`), `${scrub(report)}\n`);

console.log(`\n${"case".padEnd(26)}${variantNames.map((name) => name.padStart(22)).join("")}`);
for (const test of cases) {
  const cells = summary.map((row) => {
    const cell = row.cases.find((entry) => entry.case === test.id);
    return `${Math.round((cell?.score ?? 0) * 100)}%  (${cell?.passed}/${cell?.trials} clean)`.padStart(22);
  });
  console.log(`${test.id.padEnd(26)}${cells.join("")}`);
}
console.log(`${"SCORE".padEnd(26)}${summary.map((row) => `${Math.round(row.score * 100)}%  (${Math.round(row.passRate * 100)}% clean)`.padStart(22)).join("")}`);
console.log(`\nresults: evals/results/${label}.json · run folders: evals/.runs/${label}/`);
