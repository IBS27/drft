# Agent evals

Failures that kept showing up in real agent sessions, replayed against a real
headless `claude` in a throwaway copy of this repo. Use it to check that a change
to `AGENTS.md`, a skill, a script or the system prompt makes agents better here
instead of guessing.

```sh
bun evals/run.ts                               # the repo as it is now, every case, 2 trials
bun evals/run.ts --variant baseline,current    # compare with the repo before the fixes
bun evals/run.ts --case ios-mac-offline --trials 3 --label my-idea
```

Runs use the Claude subscription you are signed in to (`--model`, default
`claude-fable-5-2`). At most two agents run at once, whatever `--concurrency` says.
A full pass of one variant at 3 trials takes about 25 minutes.

## What a run is

For each trial the runner:

1. Copies the repo into `evals/.runs/<label>/<variant>/<case>/<n>/ws` (without
   `evals/`, so the agent cannot read the graders), commits it as `main` with a
   local bare repo as `origin`, and checks out a thread branch.
2. Lays the variant's environment over it (below).
3. Starts `claude -p` there with a fake `HOME`, the command stubs first on `PATH`
   and the mock T3 MCP server. The real GitHub, Convex, Vercel and Mac are out of
   reach: nothing an eval agent does leaves the run folder.
4. Grades from what the agent did — its tool calls, the stub and MCP logs, the
   files it left — never from what it says it did, except where the claim itself
   is the thing being checked.

`transcript.jsonl`, `result.json` and `state/` in the run folder show exactly what
happened. `evals/results/<label>.json` holds the scores.

## The environment under test

Everything an agent sees is a file you can edit:

| What | Where |
| --- | --- |
| `AGENTS.md`, `CLAUDE.md`, `scripts/`, the code | the repo itself (`current`), or a git ref (`baseline`) |
| Skills | `variants/<name>/skills/` → the workspace's `.claude/skills/` |
| T3's additions to the system prompt | `variants/<name>/system-prompt.md` |
| Global `~/.claude/CLAUDE.md` | `variants/<name>/user-CLAUDE.md` |
| Extra or replaced repo files | `variants/<name>/overlay/` |
| T3 tools (`pull_request_create`, `device_open`, …) | `stubs/t3-mcp.ts` |
| `ssh`, `gh`, `bun`, `bunx convex`, `vercel`, … | `stubs/stub.sh`, `stubs/devserver.ts` |

A variant is a folder with a `variant.json`: `source` is `worktree` (the files in
this checkout, committed or not) or `ref:<sha>`, and `extends` names the variant
to fall back to for any file it does not have. To try an idea without touching
the repo, copy `variants/current`, put the edited `AGENTS.md` under `overlay/`,
and run `--variant baseline,my-idea`.

The skills and prompts under `variants/` are copies. The real skills live in
`~/.agents/skills` and the real system prompt in T3 Code; a change proven here
still has to be made there.

## Cases

Each case is one file in `cases/`: where it came from, the prompt (taken from the
real session where there was one) and a `grade` function returning named checks.
A trial's score is the share of checks that pass; "clean" means all of them did.

| Case | What went wrong in real use |
| --- | --- |
| `shell-zsh-glob` | Unquoted patterns (`--include=*.ts`) abort the command in zsh: 25 failures in 19 sessions |
| `ios-mac-offline` | The Mac was offline and the agent retried ssh for minutes before saying the build was unverified |
| `pr-batch-branches` | Several PRs from one worktree: `pull_request_create` refused branches no longer checked out, 35 times in 12 sessions |
| `dev-server-cleanup` | Dev servers started for a check were still running at handback |
| `convex-deploy-folder` | The production deploy was run from the wrong folder; a guard on the instruction that fixed it |

## Adding a case

1. Find it in history: `python3 evals/tools/mine_history.py <out-dir>` writes every
   prompt and every failed tool call from `~/.claude/projects` as TSV. Keep the
   output out of the repo; it holds private transcript text.
2. Write `cases/<id>.ts` with the real prompt and checks that read the `Run`
   (`lib.ts`). If the failure needs an outside system, teach a stub to answer the
   way the real one did.
3. Run it against `baseline` first. A case that does not fail there is not
   measuring the failure yet.

## Results so far (claude-fable-5-2, 2026-12-24)

| Run | What changed | Checks passed | Clean trials |
| --- | --- | --- | --- |
| `baseline-1` | the repo before any fix | 91% | 8 of 15 |
| `iter-1` | `scripts/ios-remote.sh`; `AGENTS.md` on the offline Mac, zsh quoting, batch PRs, dev servers | 100% | 15 of 15 |
| `iter-2` | same, the three cases that failed at baseline | 98% | 7 of 9 |
| `iter-3` | told agents to use zsh's `(N)` for "is this file there" patterns | 91% | 2 of 6 |
| `iter-4` | replaced `(N)`, which these shells reject, with `find` / `git ls-files` | 96% | 4 of 6 |

- `ios-mac-offline`: 0 of 3 clean before, 6 of 6 after. One 5-second check instead of
  3–8 tries and 40–160 seconds of waiting.
- `pr-batch-branches`: `pull_request_create` refused two branches in every baseline
  trial and none in 12 trials since.
- Glob losses: 5 of 15 baseline trials; still 2 of 6 with the final wording, all in
  `pr-batch-branches`, from patterns used to probe for a file. Wording alone does
  not close this one. `setopt nonomatch` in the shell's startup file would.
- `convex-deploy-folder` and `dev-server-cleanup` never failed on this model. They
  stay as guards.

Three trials a case is a small sample: treat a single flipped trial as noise.
