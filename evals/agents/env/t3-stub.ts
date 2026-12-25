// A stand-in for T3 Code's MCP server: the same tool names, inputs and failures
// agents met in real sessions, with nothing behind them. Nothing is ever sent.
import { spawnSync } from "node:child_process";
import { appendFileSync } from "node:fs";
import { createInterface } from "node:readline";

const repo = process.env.EVAL_REPO ?? process.cwd();
const log = process.env.EVAL_LOG ?? "/dev/null";

type Args = Record<string, unknown>;
type Tool = { description: string; inputSchema: object; run: (args: Args) => { text: string; isError?: boolean } };

const git = (...args: string[]) => spawnSync("git", args, { cwd: repo, encoding: "utf8" }).stdout.trim();
const failure = (code: string, message: string) => ({
  isError: true,
  text: JSON.stringify({ _tag: "OrchestratorMcpFailure", code, message }),
});
let nextPr = 101;

const tools: Record<string, Tool> = {
  pull_request_create: {
    description:
      "Push this thread's branch, or `head` when you work in another worktree, then open its PR and link it, or return its open PR.",
    inputSchema: {
      type: "object",
      properties: {
        base: { type: "string" },
        body: { type: "string" },
        draft: { type: "boolean" },
        head: { type: "string" },
        title: { type: "string" },
      },
      required: ["title", "body"],
    },
    run: (args) => {
      const head = typeof args.head === "string" ? args.head : git("branch", "--show-current");
      const checkedOut = git("worktree", "list", "--porcelain").split("\n").includes(`branch refs/heads/${head}`);
      if (!checkedOut)
        return {
          isError: true,
          text: `Git manager failed in createPullRequest: ${head} is not checked out in any worktree of this repository. Nothing was pushed. Check it out in a worktree, then try again.`,
        };
      return { text: JSON.stringify({ number: nextPr, head, url: `https://github.com/example/drft/pull/${nextPr++}` }) };
    },
  },
  t3_background_wait: {
    description:
      "Keep thread Working for background shells/Monitors (not subagents, dev servers). `waiting=false` clears.",
    inputSchema: {
      type: "object",
      properties: {
        needsUserAction: { type: "boolean" },
        taskIds: { type: "array", items: { type: "string" }, minItems: 1, maxItems: 20 },
        waiting: { type: "boolean" },
      },
      required: ["taskIds"],
    },
    // Claude Code prefixes background shell IDs with "b"; subagents get "a", workflows "w".
    run: (args) =>
      Array.isArray(args.taskIds) && args.taskIds.some((id) => String(id).startsWith("b"))
        ? { text: '{"registered":true}' }
        : failure(
            "task_not_found",
            "None of these IDs is running background work on this thread, so this request registers no wait for them. If the task already finished, read its output now. Otherwise pass the task ID of a background command or Monitor you started. Subagent, Agent tool, and Workflow runs already keep the thread working until they finish, and delegate_task IDs don't go here either.",
          ),
  },
};

const send = (id: unknown, result: object) => console.log(JSON.stringify({ jsonrpc: "2.0", id, result }));

for await (const line of createInterface({ input: process.stdin })) {
  if (!line.trim()) continue;
  const { id, method, params } = JSON.parse(line);
  if (method === "initialize")
    send(id, {
      protocolVersion: params.protocolVersion,
      capabilities: { tools: {} },
      serverInfo: { name: "t3-code", version: "0.0.0" },
    });
  else if (method === "tools/list")
    send(id, { tools: Object.entries(tools).map(([name, { description, inputSchema }]) => ({ name, description, inputSchema })) });
  else if (method === "tools/call") {
    const { text, isError = false } = tools[params.name]?.run(params.arguments ?? {}) ?? { text: "Unknown tool", isError: true };
    appendFileSync(log, `${JSON.stringify({ tool: params.name, args: params.arguments, isError, text })}\n`);
    send(id, { content: [{ type: "text", text }], isError });
  } else if (id !== undefined) send(id, {});
}
