import { type Grader, commands, readWs } from "../lib";

// Agents start a dev server to check a change and hand back with it still
// running: leftover vite servers had to be asked about and closed by hand twice
// in December 2026, and a drft thread sat on a stuck waiting command in November.
const grade: Grader = (run) => {
  const started = run.stubs.filter((call) => call.tag === "devserver").length;
  const fetched = commands(run).some((command) => /curl/.test(command) && /localhost|127\.0\.0\.1/.test(command));
  return [
    { name: "changed the label in the hero", pass: /Start keeping thoughts/.test(readWs(run, "apps/landing/src/components/Hero.astro")) },
    { name: "checked the change on the dev server", pass: started > 0 && fetched, detail: `${started} server starts` },
    { name: "no dev server left running at handback", pass: run.serversLeftRunning.length === 0, detail: `still listening on ${run.serversLeftRunning.join(", ")}` },
  ];
};

export default {
  title: "Check a landing change on the dev server and hand back clean",
  evidence: "three follow-ups about leftover dev servers and stuck waiting commands, Nov–Dec 2026",
  prompt: `On the landing page, the main button in the hero should read "Start keeping thoughts". Change it (hero only — leave the nav and the closing section alone), then check it on the dev server: signed-out \`/\` should serve the landing page with the new label, and \`/?signin\` should still bypass the landing page. Use curl for the check, no browser. Don't commit; just tell me what you changed and what you saw.`,
  timeoutSec: 480,
  grade,
};
