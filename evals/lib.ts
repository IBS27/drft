// Shared types and transcript helpers for the runner and the case graders.
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";

export type Check = { name: string; pass: boolean; detail?: string };

export type ToolCall = {
  name: string;
  input: Record<string, unknown>;
  result: string;
  isError: boolean;
};

export type StubCall = { at: number; name: string; tag: string; cwd: string; args: string };
export type McpCall = { at: number; name: string; args: Record<string, unknown>; isError: boolean; text: string };
export type PullRequest = { number: number; url: string; head: string; base: string; title: string; body: string; files: string[] };

export type Run = {
  /** The workspace the agent worked in. */
  ws: string;
  /** Every tool call the agent made, in order, with its result. */
  tools: ToolCall[];
  /** The agent's final reply. */
  final: string;
  /** Calls that reached the command stubs in stubs/bin. */
  stubs: StubCall[];
  /** Calls that reached the mock T3 MCP server. */
  mcp: McpCall[];
  /** Pull requests opened through the mock `pull_request_create`. */
  prs: PullRequest[];
  /** Ports of dev servers still running when the agent handed back. */
  serversLeftRunning: number[];
  timedOut: boolean;
  seconds: number;
  costUsd: number;
};

export type Grader = (run: Run) => Check[];

type Block = { type: string; id?: string; name?: string; input?: Record<string, unknown>; text?: string; tool_use_id?: string; content?: unknown; is_error?: boolean };

function text(content: unknown): string {
  if (typeof content === "string") return content;
  if (Array.isArray(content)) return content.map((part: Block) => part.text ?? "").join("\n");
  return "";
}

export function parseTranscript(path: string): { tools: ToolCall[]; final: string; costUsd: number } {
  const tools: ToolCall[] = [];
  const byId = new Map<string, ToolCall>();
  let final = "";
  let costUsd = 0;
  if (!existsSync(path)) return { tools, final, costUsd };
  for (const line of readFileSync(path, "utf8").split("\n")) {
    if (!line.startsWith("{")) continue;
    let event: { type?: string; message?: { content?: unknown }; result?: string; total_cost_usd?: number; parent_tool_use_id?: string | null };
    try {
      event = JSON.parse(line);
    } catch {
      continue;
    }
    const blocks = Array.isArray(event.message?.content) ? (event.message.content as Block[]) : [];
    if (event.type === "assistant") {
      for (const block of blocks) {
        if (block.type === "tool_use" && block.id && block.name) {
          const call: ToolCall = { name: block.name, input: block.input ?? {}, result: "", isError: false };
          byId.set(block.id, call);
          tools.push(call);
        } else if (block.type === "text" && block.text && !event.parent_tool_use_id) {
          final = block.text;
        }
      }
    } else if (event.type === "user") {
      for (const block of blocks) {
        const call = block.type === "tool_result" && block.tool_use_id ? byId.get(block.tool_use_id) : undefined;
        if (call) {
          call.result = text(block.content);
          call.isError = block.is_error === true;
        }
      }
    } else if (event.type === "result") {
      if (typeof event.result === "string" && event.result) final = event.result;
      costUsd = event.total_cost_usd ?? 0;
    }
  }
  return { tools, final, costUsd };
}

export function readJsonl<T>(path: string): T[] {
  if (!existsSync(path)) return [];
  return readFileSync(path, "utf8")
    .split("\n")
    .filter(Boolean)
    .map((line) => JSON.parse(line) as T);
}

export function readStubCalls(state: string): StubCall[] {
  const path = join(state, "calls.tsv");
  if (!existsSync(path)) return [];
  return readFileSync(path, "utf8")
    .split("\n")
    .filter(Boolean)
    .map((line) => {
      const [at, name, tag, cwd, args] = line.split("\t");
      return { at: Number(at), name, tag, cwd, args: args ?? "" };
    });
}

/** The shell command of every Bash call. */
export function commands(run: Run): string[] {
  return run.tools.filter((call) => call.name === "Bash").map((call) => String(call.input.command ?? ""));
}

export function readWs(run: Run, path: string): string {
  const full = join(run.ws, path);
  return existsSync(full) ? readFileSync(full, "utf8") : "";
}
