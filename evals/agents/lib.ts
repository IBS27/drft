import { spawnSync } from "node:child_process";

export type ToolCall = { name: string; input: Record<string, unknown>; output: string; isError: boolean };
export type StubEvent = { tool: string; args?: unknown; isError?: boolean; text?: string; dir?: string };
export type Run = {
  repo: string;
  /** Commit the agent started from. */
  base: string;
  calls: ToolCall[];
  /** Calls that reached the T3 stub or a shim. */
  events: StubEvent[];
  answer: string;
};
/** `reproduced`: the failure seen in real sessions happened again. A run can fail its checks without that. */
export type Grade = { checks: Record<string, boolean>; reproduced: boolean; note: string };
export type Case = {
  id: string;
  /** What went wrong in real sessions, and how often. */
  evidence: string;
  prompt: string;
  install?: boolean;
  setup?: (repo: string) => void;
  grade: (run: Run) => Grade;
};

export function sh(cwd: string, command: string, ...args: string[]): string {
  const result = spawnSync(command, args, { cwd, encoding: "utf8", maxBuffer: 1 << 28 });
  if (result.status !== 0) throw new Error(`${command} ${args.join(" ")} failed in ${cwd}: ${result.error ?? result.stderr}`);
  return result.stdout;
}

export function parseTrace(jsonl: string): Pick<Run, "calls" | "answer"> & { finished: boolean; costUsd: number } {
  const calls = new Map<string, ToolCall>();
  let answer = "";
  let finished = false;
  let costUsd = 0;
  for (const line of jsonl.split("\n")) {
    if (!line.startsWith("{")) continue;
    const event = JSON.parse(line);
    if (event.type === "result") {
      finished = event.subtype === "success" && !event.is_error;
      costUsd = event.total_cost_usd ?? 0;
      answer = event.result ?? answer;
    }
    const content = event.message?.content;
    if (!Array.isArray(content)) continue;
    for (const block of content) {
      if (block.type === "tool_use") calls.set(block.id, { name: block.name, input: block.input, output: "", isError: false });
      if (block.type === "tool_result") {
        const call = calls.get(block.tool_use_id);
        if (!call) continue;
        call.output = typeof block.content === "string" ? block.content : JSON.stringify(block.content);
        call.isError = block.is_error === true;
      }
    }
  }
  return { calls: [...calls.values()], answer, finished, costUsd };
}
