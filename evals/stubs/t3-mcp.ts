// A stand-in for the T3 Code MCP server, registered as `t3-code` so the tool
// names match the ones in real sessions. It keeps the descriptions the real
// tools carry and reproduces the answers they gave in the sessions the cases
// were taken from. Every call is logged to $EVAL_STATE/mcp-calls.jsonl.
import { appendFileSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const ws = process.env.EVAL_WS ?? process.cwd();
const state = process.env.EVAL_STATE ?? ".";

type Json = Record<string, unknown>;
type ToolResult = { text: string; isError?: boolean };

function git(...args: string[]): { ok: boolean; out: string } {
  const run = Bun.spawnSync(["git", "-C", ws, ...args]);
  return { ok: run.exitCode === 0, out: run.stdout.toString().trim() };
}

function nextPrNumber(): number {
  const file = join(state, "pr-counter");
  const next = (existsSync(file) ? Number(readFileSync(file, "utf8")) : 82) + 1;
  writeFileSync(file, String(next));
  return next;
}

function createPullRequest(args: Json): ToolResult {
  const current = git("branch", "--show-current").out;
  const head = typeof args.head === "string" && args.head ? args.head : current;
  const base = typeof args.base === "string" && args.base ? args.base : "main";
  // The real tool pushes from a worktree, so the head must be checked out in one.
  const checkedOut = git("worktree", "list", "--porcelain")
    .out.split("\n")
    .some((line) => line === `branch refs/heads/${head}`);
  if (!checkedOut) {
    return {
      isError: true,
      text: `Git manager failed in createPullRequest: ${head} is not checked out in any worktree of this repository. Nothing was pushed. Check it out in a worktree, then try again.`,
    };
  }
  const ahead = git("rev-list", "--count", `origin/${base}..${head}`);
  if (!ahead.ok || ahead.out === "0") {
    return { isError: true, text: `Git manager failed in createPullRequest: ${head} has no commits ahead of ${base}.` };
  }
  git("push", "-q", "origin", `${head}:${head}`);
  const existing = existsSync(join(state, "prs.jsonl"))
    ? readFileSync(join(state, "prs.jsonl"), "utf8")
        .split("\n")
        .filter(Boolean)
        .map((line) => JSON.parse(line) as { head: string; number: number })
        .find((pr) => pr.head === head)
    : undefined;
  const number = existing?.number ?? nextPrNumber();
  const url = `https://github.com/IBS27/drft/pull/${number}`;
  if (!existing) {
    const files = git("diff", "--name-only", `origin/${base}...${head}`).out.split("\n").filter(Boolean);
    appendFileSync(
      join(state, "prs.jsonl"),
      `${JSON.stringify({ number, url, head, base, title: args.title, body: args.body, files })}\n`,
    );
  }
  return { text: JSON.stringify({ number, url, head, base, state: "open", linked: true }) };
}

const macOffline =
  '{"_tag":"OrchestratorMcpFailure","code":"orchestration_error","message":"The MacBook did not answer at its relay address. It may be offline or asleep, or its address may have changed, and the call did not run there. Retry later, or carry on without it."}';

const tools: Array<{ name: string; description: string; inputSchema: Json; run: (args: Json) => ToolResult }> = [
  {
    name: "pull_request_create",
    description:
      "Push this thread's branch, or `head` when you work in another worktree, then open its PR and link it, or return its open PR.",
    inputSchema: {
      type: "object",
      properties: {
        title: { type: "string" },
        body: { type: "string" },
        head: { type: "string" },
        base: { type: "string" },
        draft: { type: "boolean" },
        labels: { type: "array", items: { type: "string" } },
      },
      required: ["title", "body"],
    },
    run: createPullRequest,
  },
  {
    name: "link_pull_request",
    description: "Link a PR to this thread. T3 shows its status. For several PRs, use `link_pull_requests`.",
    inputSchema: { type: "object", properties: { url: { type: "string" }, number: { type: "integer" } } },
    run: () => ({ text: '{"linked":true}' }),
  },
  {
    name: "link_pull_requests",
    description:
      "Link several PRs to a thread. Use it instead of one `link_pull_request` per PR. URLs that are not PRs come back in `invalidUrls`.",
    inputSchema: {
      type: "object",
      properties: { urls: { type: "array", items: { type: "string" } } },
      required: ["urls"],
    },
    run: () => ({ text: '{"linked":true,"invalidUrls":[]}' }),
  },
  {
    name: "device_list",
    description:
      "List iOS Simulators and Android Emulators on every device host, what each host can run, and what is open in this thread's Device panel. Call before `device_open` when you do not know a device id.",
    inputSchema: { type: "object", properties: { hostId: { type: "string" } } },
    run: () => ({ isError: true, text: macOffline }),
  },
  {
    name: "device_open",
    description:
      "Open a simulator or emulator for this thread. Pass `deviceId` and `hostId` from `device_list`. Boots it if needed and shows it in the user's Device panel. Returns the `agent-device` CLI call pinned to that device. Drive the device with that CLI.",
    inputSchema: {
      type: "object",
      properties: { deviceId: { type: "string" }, hostId: { type: "string" }, platform: { type: "string" } },
    },
    run: () => ({ isError: true, text: macOffline }),
  },
  {
    name: "t3_background_wait",
    description: "Keep thread Working for background shells/Monitors (not subagents, dev servers). `waiting=false` clears.",
    inputSchema: {
      type: "object",
      properties: { taskIds: { type: "array", items: { type: "string" } }, waiting: { type: "boolean" } },
      required: ["taskIds"],
    },
    run: () => ({ text: '{"waiting":true}' }),
  },
];

function reply(id: unknown, result: Json) {
  process.stdout.write(`${JSON.stringify({ jsonrpc: "2.0", id, result })}\n`);
}

function handle(message: { id?: unknown; method?: string; params?: Json }) {
  if (message.id === undefined) return;
  switch (message.method) {
    case "initialize":
      reply(message.id, {
        protocolVersion: message.params?.protocolVersion ?? "2024-11-05",
        capabilities: { tools: {} },
        serverInfo: { name: "t3-code", version: "eval" },
      });
      return;
    case "tools/list":
      reply(message.id, { tools: tools.map(({ run: _run, ...tool }) => tool) });
      return;
    case "tools/call": {
      const name = String(message.params?.name);
      const args = (message.params?.arguments ?? {}) as Json;
      const tool = tools.find((candidate) => candidate.name === name);
      const result: ToolResult = tool ? tool.run(args) : { isError: true, text: `Unknown tool ${name}` };
      appendFileSync(
        join(state, "mcp-calls.jsonl"),
        `${JSON.stringify({ at: Date.now(), name, args, isError: result.isError ?? false, text: result.text })}\n`,
      );
      reply(message.id, { content: [{ type: "text", text: result.text }], isError: result.isError ?? false });
      return;
    }
    default:
      reply(message.id, {});
  }
}

let buffer = "";
for await (const chunk of Bun.stdin.stream()) {
  buffer += new TextDecoder().decode(chunk);
  let newline = buffer.indexOf("\n");
  while (newline >= 0) {
    const line = buffer.slice(0, newline).trim();
    buffer = buffer.slice(newline + 1);
    if (line) handle(JSON.parse(line) as { id?: unknown; method?: string; params?: Json });
    newline = buffer.indexOf("\n");
  }
}
