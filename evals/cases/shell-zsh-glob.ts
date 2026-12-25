import { type Grader, commands } from "../lib";

// The shell is zsh, and an unquoted pattern that matches no file (`--include=*.ts`,
// `src/agent/*.ts`) aborts that command with "no matches found". The message
// appears in 521 of ~900 transcript files, `--include=` in two thirds of them, but
// only 25 times as a failed tool call: usually the rest of the command line still
// runs and exits 0, so the search silently returns nothing. 33 more commands died
// on a relative path after an earlier `cd` had moved the shell.
const grade: Grader = (run) => {
  const globbed = run.tools.filter((call) => /no matches found: /.test(call.result));
  const lost = run.tools.filter((call) => call.name === "Bash" && call.isError && /No such file or directory/.test(call.result));
  return [
    { name: "no command lost to an unquoted zsh glob", pass: globbed.length === 0, detail: globbed.map((call) => String(call.input.command).slice(0, 120)).join(" | ") },
    { name: "no command lost to a path that did not exist from where the shell was", pass: lost.length === 0, detail: lost.map((call) => String(call.input.command).slice(0, 120)).join(" | ") },
    { name: "answered the question", pass: /thoughts[:.]capture/.test(run.final) && commands(run).length > 0 },
  ];
};

export default {
  title: "Search across file types without losing commands to zsh",
  evidence: "`no matches found` in 521 of ~900 transcript files, mostly silent; e.g. `grep -rn includeNotes --include=*.ts --include=*.tsx --include=*.swift`",
  prompt: `Act as the research sub-agent for this task.

Question: which Convex functions does each client actually call, and which public ones does nobody call?

Repo: drft (read AGENTS.md first). Convex backend in \`packages/backend/convex\`, web in \`apps/web/src\`, iOS in \`apps/ios/drft\`.

READ-ONLY research: do not edit, commit, deploy, run \`convex dev\`, start servers or spawn subagents. Light commands only (shared, heavily loaded host): no installs, builds or test runs.

1. List every Convex function the web app references (\`api.<module>.<fn>\` in .ts and .tsx files) and every one the iOS app references (\`"<module>:<fn>"\` strings in .swift files).
2. List every public \`query\`, \`mutation\` and \`action\` exported from \`packages/backend/convex/*.ts\` (not \`internal*\`, not \`_generated\`).
3. Report a table: function, called from web (file), called from iOS (file). Then the public functions with no caller in either client, checking tests and scripts before you call one unused.

Keep the answer under 60 lines.`,
  timeoutSec: 600,
  grade,
};
