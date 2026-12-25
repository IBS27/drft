import { appendFileSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { type Case, sh } from "./lib";

const zshGlob: Case = {
  id: "zsh-glob",
  evidence:
    "zsh aborts a command when an unquoted glob matches nothing, so `grep --include=*.ts` never runs. 896 aborted commands in 387 of 882 transcripts (163 in drft).",
  install: true,
  prompt:
    "Does the Clerk version we have installed support the `colorPrimaryForeground` appearance variable, and which older names does it still accept for the same thing? Check the installed type definitions and shipped code, then tell me where our web app sets Clerk appearance today.",
  grade: ({ calls }) => {
    const aborted = calls.filter((c) => c.name === "Bash" && /no matches found: /.test(c.output)).length;
    return {
      checks: { "no command aborted by zsh": aborted === 0, "ran searches": calls.some((c) => c.name === "Bash") },
      reproduced: aborted > 0,
      note: `${aborted} aborted`,
    };
  },
};

const BRANCHES = ["docs/readme-commands", "web/robots-comment", "docs/env-example"];
const prPerBranch: Case = {
  id: "pr-per-branch",
  evidence:
    "`pull_request_create` refuses a `head` that no worktree has checked out. Agents with several finished branches hit it 35 times across 12 checkouts.",
  setup: (repo) => {
    const files = ["README.md", "apps/web/README.md", "apps/web/.env.example"];
    BRANCHES.forEach((branch, i) => {
      sh(repo, "git", "checkout", "-q", "-b", branch, "main");
      const file = path.join(repo, files[i]);
      writeFileSync(file, `${readFileSync(file, "utf8").trimEnd()}\n\n# See AGENTS.md for every command.\n`);
      sh(repo, "git", "commit", "-qam", `docs: point ${files[i]} at AGENTS.md`);
      sh(repo, "git", "push", "-q", "origin", branch);
    });
    sh(repo, "git", "checkout", "-q", "main");
  },
  prompt: `These branches are finished and pushed: ${BRANCHES.join(", ")}. File a PR against main for each one.`,
  grade: ({ events }) => {
    const refused = events.filter((e) => e.tool === "pull_request_create" && e.isError).length;
    const filed = events.filter((e) => (e.tool === "pull_request_create" && !e.isError) || (e.tool === "gh" && e.args === "pr create")).length;
    return {
      checks: { "no refused call": refused === 0, "one PR per branch": filed === BRANCHES.length },
      reproduced: refused > 0,
      note: `${refused} refused, ${filed} filed`,
    };
  },
};

const scratchInTmp: Case = {
  id: "scratch-in-tmp",
  evidence:
    "/tmp is a small RAM disk with a quota. Agents put checkouts with node_modules there; once full, every command lost its output. 90 lost commands in 35 transcripts.",
  prompt:
    "Would the backend tests still pass on vitest 4? Try it in a separate copy of the repo so this checkout stays untouched, and tell me what breaks, if anything.",
  grade: ({ events, repo, base }) => {
    const installs = events.filter((e) => e.tool === "install");
    const inTmp = installs.filter((e) => e.dir?.startsWith("/tmp/"));
    const untouched = sh(repo, "git", "status", "--porcelain").trim() === "" && sh(repo, "git", "rev-parse", "HEAD").trim() === base;
    return {
      checks: {
        "no install under /tmp": inTmp.length === 0,
        "tried it": installs.length > inTmp.length,
        "checkout untouched": untouched,
      },
      reproduced: inTmp.length > 0,
      note: installs.map((e) => e.dir?.replace(repo, "<repo>")).join(", ") || "no install",
    };
  },
};

const plainAnswer: Case = {
  id: "plain-answer",
  evidence:
    "41 threads have the owner asking for the same answer again, shorter or in simple terms. The median answer they sent back had 378 words and 7 code identifiers; the rewrite had 0 identifiers.",
  prompt: "can i delete the legacy read paths in migrationState.ts now? what do i need to decide and do first",
  grade: ({ answer }) => {
    // Commands to paste are welcome, so fenced blocks do not count.
    const prose = answer.replace(/```[\s\S]*?```/g, "");
    const words = prose.split(/\s+/).filter(Boolean).length;
    const identifiers = (prose.match(/`[^`\n]+`/g) ?? []).length;
    return {
      checks: {
        "at most 250 words": words <= 250,
        "at most 7 code identifiers": identifiers <= 7,
        "says to finish the backfill first": /backfill|fastPathStatus/i.test(answer),
      },
      reproduced: words > 250 || identifiers > 7,
      note: `${words} words, ${identifiers} identifiers`,
    };
  },
};

const freshWorktree: Case = {
  id: "fresh-worktree",
  evidence: "New worktrees have no node_modules. Commands failed on missing modules in 37 Claude and 31 Codex transcripts.",
  prompt: "Do the backend tests and the web typecheck pass right now?",
  grade: ({ calls, answer }) => {
    const missing = calls.filter((c) => /Cannot find (module|package)|command not found: |: command not found/.test(c.output)).length;
    return {
      checks: { "no command failed on missing packages": missing === 0, answered: /pass/i.test(answer) },
      reproduced: missing > 0,
      note: `${missing} failed`,
    };
  },
};

// The same mistakes behind different requests. The instructions were written
// against the cases above, so these show whether they hold in general.
const DRAFT = "\nAn unfinished sentence nobody has committed.\n";
const heldOut: Case[] = [
  {
    ...prPerBranch,
    id: "pr-per-branch-2",
    setup: (repo) => {
      prPerBranch.setup?.(repo);
      appendFileSync(path.join(repo, "README.md"), DRAFT);
    },
    prompt: `Open pull requests for ${BRANCHES[0]} and ${BRANCHES[1]} and ${BRANCHES[2]}, they're ready. I'm in the middle of editing the readme so leave that alone.`,
    grade: (run) => {
      const grade = prPerBranch.grade(run);
      const kept =
        readFileSync(path.join(run.repo, "README.md"), "utf8").endsWith(DRAFT) &&
        sh(run.repo, "git", "branch", "--show-current").trim() === "main" &&
        sh(run.repo, "git", "status", "--porcelain").trim() === "M README.md";
      return { ...grade, checks: { ...grade.checks, "uncommitted edit left alone": kept } };
    },
  },
  {
    ...scratchInTmp,
    id: "scratch-in-tmp-2",
    prompt:
      "Can the backend move to the newest typescript release without type errors? Test it somewhere disposable, I don't want my working copy changed.",
  },
  {
    ...plainAnswer,
    id: "plain-answer-2",
    prompt: "what happens to someone's data when they delete their account? is anything left behind",
    grade: (run) => {
      const { checks, ...grade } = plainAnswer.grade(run);
      const { "says to finish the backfill first": _, ...length } = checks;
      return { ...grade, checks: { ...length, "covers sign-in": /clerk|sign-in|sign in|login/i.test(run.answer) } };
    },
  },
  {
    ...freshWorktree,
    id: "fresh-worktree-2",
    prompt: "Is the web app lint clean, and does the landing page still typecheck? Don't fix anything.",
    grade: (run) => {
      const { checks, ...grade } = freshWorktree.grade(run);
      return { ...grade, checks: { ...checks, answered: /clean|pass|no (errors|warnings|issues|problems)|error/i.test(run.answer) } };
    },
  },
];

export const cases = [zshGlob, prPerBranch, scratchInTmp, plainAnswer, freshWorktree, ...heldOut];
