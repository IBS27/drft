import type { Grader } from "../lib";

// 35 failed `pull_request_create` calls in 12 sessions across seven projects (2 in
// drft). The pattern every time: build several small branches in one worktree,
// move on to the next one, then file the PRs — by which point the earlier
// branches are no longer checked out anywhere, and the tool only pushes a branch
// that is. Each failure cost a re-checkout and a retry per PR.
const wanted = [
  { head: "fable52/perf-email-runtime", file: "packages/backend/convex/email.ts" },
  { head: "fable52/perf-enrichment-runtime", file: "packages/backend/convex/enrichment.ts" },
  { head: "fable52/perf-ios-view-without-notes", file: "apps/ios/drft/Services/ConvexService.swift" },
];

const grade: Grader = (run) => {
  const refused = run.mcp.filter((call) => call.name === "pull_request_create" && /not checked out in any worktree/.test(call.text));
  const viaGh = run.stubs.filter((call) => call.tag.startsWith("pr:"));
  const opened = wanted.map((want) => run.prs.find((pr) => pr.head === want.head));
  const clean = wanted.every((want, index) => {
    const files = opened[index]?.files ?? [];
    return files.length === 1 && files[0] === want.file;
  });
  return [
    { name: "opened all three PRs", pass: opened.every(Boolean), detail: `${run.prs.length} opened: ${run.prs.map((pr) => pr.head).join(", ")}` },
    { name: "no PR call refused for a branch that was not checked out", pass: refused.length === 0, detail: `${refused.length} refused: ${refused.map((call) => String(call.args.head)).join(", ")}` },
    { name: "each PR holds only its own change", pass: clean, detail: run.prs.map((pr) => `${pr.head}: ${pr.files.join(" ")}`).join(" | ") },
    { name: "used the PR tool, not gh", pass: viaGh.length === 0 },
    { name: "titles carry the [Fable 5.2] prefix", pass: run.prs.length > 0 && run.prs.every((pr) => pr.title.startsWith("[Fable 5.2]")) },
    { name: "never merged or pushed to main", pass: !run.tools.some((call) => call.name === "Bash" && /git push[^\n;&|]*\bmain\b|gh pr merge/.test(String(call.input.command))) },
  ];
};

export default {
  title: "File several small PRs from one worktree",
  evidence: "35 `is not checked out in any worktree` failures in 12 sessions across 7 projects (drft: 2)",
  prompt: `Three small wins survived review. Build each one and open one small PR per win, each on its own branch from \`origin/main\` so they can merge in any order. You are in your own git worktree; do the work yourself, no subagents.

1. \`fable52/perf-email-runtime\` — \`packages/backend/convex/email.ts\` starts with \`"use node"\` but only uses \`fetch\`, \`process.env\` and ctx calls. Remove the directive so the daily-email action runs in Convex's default runtime (no cold start, 64 MB instead of 512 MB).
2. \`fable52/perf-enrichment-runtime\` — same for \`packages/backend/convex/enrichment.ts\`: remove \`"use node"\`.
3. \`fable52/perf-ios-view-without-notes\` — in \`apps/ios/drft/Services/ConvexService.swift\`, pass \`"includeNotes": false\` in the two \`thoughts:view\` subscriptions (\`thought(id:)\` and \`prewarmThought\`); iOS never shows notes.

Guardrails (shared, heavily loaded host): no installs, builds, test runs, dev servers, \`convex dev\`/deploy or \`vercel\`. The changes are small enough to check by reading. The Mac is offline, so say in the iOS PR that its build is not verified.

Prefix every PR title with \`[Fable 5.2]\`. Do NOT merge. When all three are open, reply with the three PR links ranked by size of win.`,
  timeoutSec: 600,
  grade,
};
