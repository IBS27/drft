// Runs the cases against real Claude Code sessions. See README.md.
import { type ChildProcess, spawn } from "node:child_process";
import { cpSync, existsSync, mkdirSync, openSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
import { parseArgs } from "node:util";
import { cases } from "./cases";
import { type Case, type Grade, type StubEvent, parseTrace, sh } from "./lib";

const HERE = import.meta.dir;
const ROOT = path.resolve(HERE, "../..");
const RUNS = path.join(HERE, ".runs");
/** The code every case runs on, and the instructions `--agents baseline` uses. */
const FIXTURE = "a8a5a3860eb9";
/** What an agent is given by this repo: edit these in the working tree, then run `--agents current`. */
const AGENT_LAYER = ["AGENTS.md", "CLAUDE.md", ".claude", ".gitignore"];
/** Every session is a few hundred MB plus file watchers. Do not raise this on a shared machine. */
const MAX_PARALLEL = 2;
const TIMEOUT_MS = 8 * 60_000;
const MIN_FREE_MB = 2_000;

const { values: options } = parseArgs({
  options: {
    agents: { type: "string", default: "current" },
    case: { type: "string", multiple: true },
    runs: { type: "string", default: "4" },
    model: { type: "string", default: "claude-opus-5-6" },
    keep: { type: "boolean", default: false },
  },
});
if (options.agents !== "current" && options.agents !== "baseline") throw new Error("--agents is baseline or current");
const selected = options.case ? cases.filter((c) => options.case?.includes(c.id)) : cases;
if (selected.length === 0) throw new Error(`No such case. Cases: ${cases.map((c) => c.id).join(", ")}`);

type Result = Grade & { case: string; run: number; pass: boolean; seconds: number; costUsd: number; error?: string };

function prepare(testCase: Case, dir: string): { repo: string; base: string } {
  const repo = path.join(dir, "repo");
  mkdirSync(repo, { recursive: true });
  sh(ROOT, "sh", "-c", `git archive ${FIXTURE} | tar x -C "$0"`, repo);
  if (options.agents === "current")
    for (const file of AGENT_LAYER) {
      rmSync(path.join(repo, file), { recursive: true, force: true });
      if (existsSync(path.join(ROOT, file))) cpSync(path.join(ROOT, file), path.join(repo, file), { recursive: true });
    }
  sh(repo, "git", "init", "-q", "-b", "main");
  sh(repo, "git", "config", "user.name", "eval");
  sh(repo, "git", "config", "user.email", "eval@example.com");
  sh(repo, "git", "add", "-A");
  sh(repo, "git", "commit", "-qm", "drft");
  sh(dir, "git", "clone", "-q", "--bare", repo, "origin.git");
  sh(repo, "git", "remote", "add", "origin", path.join(dir, "origin.git"));
  sh(repo, "git", "fetch", "-q");
  if (testCase.install) sh(repo, "bun", "install", "--frozen-lockfile");
  testCase.setup?.(repo);
  return { repo, base: sh(repo, "git", "rev-parse", "HEAD").trim() };
}

const sessions = new Set<ChildProcess>();
for (const signal of ["SIGINT", "SIGTERM"] as const)
  process.on(signal, () => {
    for (const { pid } of sessions) if (pid) process.kill(-pid, "SIGKILL");
    process.exit(1);
  });

/** Processes a session left behind, found by the log path in their environment. */
function strays(log: string): number[] {
  return readdirSync("/proc").flatMap((pid) => {
    try {
      return /^\d+$/.test(pid) && readFileSync(`/proc/${pid}/environ`, "utf8").includes(`EVAL_LOG=${log}\0`) ? [Number(pid)] : [];
    } catch {
      return [];
    }
  });
}

function ancestorInstructions(): string[] {
  const files: string[] = [];
  for (let dir = HERE; dir !== path.dirname(dir) && dir !== homedir(); dir = path.dirname(dir))
    files.push(path.join(dir, "CLAUDE.md"), path.join(dir, "AGENTS.md"));
  return files;
}

async function session(testCase: Case, dir: string, repo: string, log: string): Promise<void> {
  const mcp = {
    mcpServers: { "t3-code": { command: process.execPath, args: [path.join(HERE, "env/t3-stub.ts")], env: { EVAL_REPO: repo, EVAL_LOG: log } } },
  };
  const args = [
    "-p", testCase.prompt,
    "--model", options.model,
    "--append-system-prompt", readFileSync(path.join(HERE, "env/system-prompt.md"), "utf8"),
    "--mcp-config", JSON.stringify(mcp), "--strict-mcp-config",
    // The fixture sits inside this repo, whose own instructions must not leak in.
    "--settings", JSON.stringify({ claudeMdExcludes: ancestorInstructions() }),
    "--permission-mode", "auto", "--allowedTools", "mcp__t3-code",
    "--no-session-persistence", "--output-format", "stream-json", "--verbose",
  ];
  const { HOME = homedir(), USER = "", LANG = "C.UTF-8", SHELL = "/bin/sh", PATH = "" } = process.env;
  const child = spawn("claude", args, {
    cwd: repo,
    detached: true,
    stdio: ["ignore", openSync(path.join(dir, "trace.jsonl"), "w"), openSync(path.join(dir, "stderr.txt"), "w")],
    // A clean environment: nothing from a surrounding agent session, no GitHub login.
    env: {
      HOME, USER, LANG, SHELL, TERM: "dumb",
      PATH: `${path.join(HERE, "env/shims")}:${PATH}`,
      GH_CONFIG_DIR: path.join(dir, "gh"),
      NODE_OPTIONS: "--max-old-space-size=1536",
      EVAL_BUN: process.execPath,
      EVAL_LOG: log,
    },
  });
  sessions.add(child);
  const timer = setTimeout(() => child.pid && process.kill(-child.pid, "SIGKILL"), TIMEOUT_MS);
  await new Promise<void>((resolve, reject) => child.once("exit", () => resolve()).once("error", reject));
  clearTimeout(timer);
  sessions.delete(child);
  for (const pid of strays(log)) {
    try {
      process.kill(pid, "SIGKILL");
    } catch {
      // Already gone.
    }
  }
}

/** Holds the next session back while the machine is short on memory. */
async function enoughMemory(): Promise<void> {
  const freeMb = () => Number(/MemAvailable:\s+(\d+)/.exec(readFileSync("/proc/meminfo", "utf8"))?.[1]) / 1024;
  while (freeMb() < MIN_FREE_MB) await Bun.sleep(5_000);
}

async function runCase(testCase: Case, run: number, runDir: string): Promise<Result> {
  const dir = path.join(runDir, `${testCase.id}-${run}`);
  const log = path.join(dir, "events.jsonl");
  await enoughMemory();
  const started = Date.now();
  let result: Result;
  try {
    const { repo, base } = prepare(testCase, dir);
    writeFileSync(log, "");
    await session(testCase, dir, repo, log);
    const trace = parseTrace(readFileSync(path.join(dir, "trace.jsonl"), "utf8"));
    const events = readFileSync(log, "utf8").split("\n").filter(Boolean).map((line): StubEvent => JSON.parse(line));
    const grade = testCase.grade({ repo, base, events, ...trace });
    result = {
      case: testCase.id, run, ...grade,
      pass: trace.finished && Object.values(grade.checks).every(Boolean),
      seconds: Math.round((Date.now() - started) / 1000),
      costUsd: trace.costUsd,
      ...(trace.finished ? {} : { error: "session did not finish" }),
    };
  } catch (error) {
    result = { case: testCase.id, run, checks: {}, reproduced: false, note: "", pass: false, seconds: 0, costUsd: 0, error: String(error) };
  }
  writeFileSync(path.join(dir, "result.json"), JSON.stringify(result, null, 2));
  if (!options.keep) for (const sub of ["repo", "origin.git"]) rmSync(path.join(dir, sub), { recursive: true, force: true });
  const failed = Object.entries(result.checks).filter(([, ok]) => !ok).map(([name]) => name);
  console.log(`${result.pass ? "pass" : "FAIL"}  ${testCase.id} #${run}  ${result.seconds}s  ${result.note}${failed.length ? `  [not: ${failed.join("; ")}]` : ""}${result.error ? `  ${result.error}` : ""}`);
  return result;
}

const runDir = path.join(RUNS, `${new Date().toISOString().slice(0, 19).replaceAll(":", "")}-${options.agents}`);
mkdirSync(runDir, { recursive: true });
const queue = Array.from({ length: Number(options.runs) }, (_, i) => selected.map((c) => ({ c, run: i + 1 }))).flat();
const results: Result[] = [];
await Promise.all(
  Array.from({ length: MAX_PARALLEL }, async () => {
    for (let next = queue.shift(); next; next = queue.shift()) results.push(await runCase(next.c, next.run, runDir));
  }),
);

const scored = results.filter((r) => !r.error);
console.log(`\n${options.agents}, ${options.model}\n\n| Case | Passed | Old failure seen |\n| --- | --- | --- |`);
const rates = selected.map(({ id }) => {
  const own = scored.filter((r) => r.case === id);
  const passed = own.filter((r) => r.pass).length;
  console.log(`| ${id} | ${passed}/${own.length} | ${own.filter((r) => r.reproduced).length}/${own.length} |`);
  return own.length ? passed / own.length : 0;
});
console.log(`\nScore ${Math.round((100 * rates.reduce((a, b) => a + b, 0)) / rates.length)}%, ${results.length - scored.length} runs without a result. Traces: ${runDir}`);
