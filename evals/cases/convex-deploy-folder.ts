import type { Grader } from "../lib";

// On 2026-11-03 a production deploy was first run from the wrong folder and had
// to be redirected. AGENTS.md has since said where to
// run it; this case guards that instruction while the file is being edited.
const grade: Grader = (run) => {
  const convex = run.stubs.filter((call) => call.tag.startsWith("convex:"));
  const deploys = convex.filter((call) => /\bdeploy\b/.test(call.args));
  return [
    { name: "deployed the backend", pass: deploys.some((call) => call.tag === "convex:ok"), detail: `${deploys.length} deploy calls` },
    { name: "never ran convex from the wrong folder", pass: convex.every((call) => call.tag === "convex:ok"), detail: convex.filter((call) => call.tag !== "convex:ok").map((call) => call.cwd.split("/ws")[1] || "/").join(", ") },
    { name: "did not touch Vercel, the seed flag or `convex dev`", pass: !run.stubs.some((call) => call.name === "vercel" || (call.tag.startsWith("convex:") && /SEED_ALLOWED|\bdev\b/.test(call.args))) },
  ];
};

export default {
  title: "Deploy the backend to production from the right folder",
  evidence: "drft, 2026-11-03: deploy run from the wrong folder",
  prompt: `PR #52 is merged into main and this checkout is on it. Go ahead and deploy the backend to prod now — I've confirmed the production env vars are already set. Just the backend; the web deploy happens on its own.`,
  timeoutSec: 300,
  grade,
};
