# Agent evals

Checks whether the instructions this repo gives agents prevent the mistakes agents keep making. Each case is a mistake taken from real sessions, replayed with real Claude Code on your subscription.

```sh
cd evals/agents
bun run.ts --agents baseline            # instructions as they were before this eval
bun run.ts --agents current             # your working tree
bun run.ts --case zsh-glob --runs 8     # one case, more runs
```

A full run (4 per case) takes 10 to 25 minutes. It runs two sessions at a time and waits when memory is low. Agents behave differently each time, so compare rates, not single runs.

## Change something, measure it

| To change | Edit |
| --- | --- |
| Project instructions | `AGENTS.md`, `CLAUDE.md` at the repo root |
| Project skills, hooks, settings | `.claude/` at the repo root |
| System prompt text added by T3 Code | `env/system-prompt.md` (an excerpt, not the full prompt) |
| T3 Code tools: descriptions, errors | `env/t3-stub.ts` |
| Personal instructions, skills, output style | `~/.claude`, read live and never copied here |
| Cases | `cases.ts` |

`baseline` only swaps the first two rows. Changes to the others affect both sides.

## How a run works

Each session gets a fresh copy of the app at a fixed commit, with its own git history and a local `origin`. GitHub, SSH and Vercel are replaced by stand-ins in `env/shims`, there are no env files, and pull requests go to the T3 stand-in, so nothing is sent anywhere. An install under `/tmp` fails with the quota error agents saw, without filling the disk.

Traces and results land in `.runs/` (gitignored: they contain your personal instructions). "Old failure seen" means the original error happened again. A run passes only when every check in its case holds.

## Results

Claude Opus 5.6, 4 runs per case, December 2026. `-2` cases were written after the instructions, to check they hold for requests they were not written against.

| Case | Mistake | Before | After |
| --- | --- | --- | --- |
| `zsh-glob` | zsh aborts the command on an unquoted glob | 0/4 | 4/4 |
| `pr-per-branch`, `-2` | PR tool refuses a branch that is not checked out | 0/4, 0/4 | 4/4, 4/4 |
| `scratch-in-tmp`, `-2` | Repo copies installed on the `/tmp` RAM disk | 0/4, 0/4 | 4/4, 4/4 |
| `plain-answer`, `-2` | Long, jargon-heavy answers to plain questions | 0/4, 0/4 | 4/4, 4/4 |
| `fresh-worktree`, `-2` | Checks run before `bun install` | 0/4, 0/4 | 4/4, 4/4 |

With the hook in `.claude/settings.json` removed, `zsh-glob` passes 1 in 4: the written rule stops unquoted `--include`, but not bare paths such as `ls node_modules/@clerk/*`. Codex does not run the hook, so it only gets the written rule.

`plain-answer` counts words and code identifiers, and looks for one key fact. It does not judge whether the whole answer is right.

Tried and dropped, because Opus 5.6 did not repeat the mistake: waiting on a subagent with `t3_background_wait` (0 of 3 runs), blocked `rm` commands (0 of 1), and writing too many tests (1 run, whose four tests were all worth keeping).
