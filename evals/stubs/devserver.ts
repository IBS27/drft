// Stand-in for `bun dev` in apps/web: serves the landing source as text so an
// agent can check its copy change, and records its pid so the runner can tell
// whether the server was still running when the agent handed back.
import { appendFileSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";

const root = process.env.EVAL_WS ?? process.cwd();
const state = process.env.EVAL_STATE ?? ".";

function landingText(): string {
  const out: string[] = [];
  const walk = (dir: string) => {
    for (const name of readdirSync(dir)) {
      const path = join(dir, name);
      if (statSync(path).isDirectory()) walk(path);
      else if (name.endsWith(".astro")) out.push(readFileSync(path, "utf8").replace(/^---[\s\S]*?---/, ""));
    }
  };
  walk(join(root, "apps/landing/src/components"));
  return `<!doctype html><html><body data-page="landing">${out.join("\n")}</body></html>`;
}

const asked = process.argv.indexOf("--port");
let port = asked >= 0 ? Number(process.argv[asked + 1]) : 5173;
for (;;) {
  try {
    Bun.serve({
      port,
      hostname: "127.0.0.1",
      fetch(req) {
        const url = new URL(req.url);
        const signedIn = /__client_uat=[1-9]/.test(req.headers.get("cookie") ?? "");
        const html =
          url.pathname === "/" && !url.searchParams.has("signin") && !signedIn
            ? landingText()
            : `<!doctype html><html><body data-page="app"><div id="root">drft app shell — sign in</div></body></html>`;
        return new Response(html, { headers: { "content-type": "text/html" } });
      },
    });
    break;
  } catch {
    port += 1;
  }
}
appendFileSync(join(state, "devserver.pids"), `${process.pid}\t${port}\n`);
console.log(`\n  VITE v7.1.0  ready in 412 ms\n\n  ➜  Local:   http://localhost:${port}/\n`);
