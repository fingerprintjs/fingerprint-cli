---
name: cli-spec
description: Make the Fingerprint CLI match a terminal spec in e2e/specs/ (the design), or check a PR against every spec. Use when asked to implement a spec, make a spec pass, fix a failing e2e spec, or compare main vs a branch.
---

# cli-spec — the spec is the design, the code follows

Specs under `e2e/specs/**/*.cli` are the expected terminal sessions (see `e2e/README.md` for the
format). Your job is to change the CLI in `src/` until the spec passes. **Never
edit the spec to make it pass** — only the person owning the design changes a spec. If the spec looks
wrong or impossible (contradicts another spec, asks for something the CLI can't know), stop and say so.

## Make a spec pass

Argument: one or more spec paths (`$ARGUMENTS`), or a folder.

1. Run it: `node e2e/e2e.mjs run <spec>` (uses the working tree build, `dist/`). Read the printed
   diff: `-` is what the design wants and the CLI didn't show, `+` is what the CLI showed instead.
   `runs/<run>/<spec>/actual.cli` is the full session; `raw-*.log` the pty bytes.
2. Find the source of every `-`/`+` line: `grep -rn "<distinctive words>" src`. Output
   comes from `src/wizard/log.ts` (`◇ │ ✔ ▲ ✖ └` lines), prompts from `@inquirer/prompts` calls in
   `src/commands/*` and `src/wizard/*`, the welcome text from `src/index.ts`.
3. Make the smallest change in `src` that produces the spec'd output. Respect
   `CLAUDE.md` (minimal, surgical, no speculative abstractions). A new prompt or line is
   usually a few lines in one file.
4. Rebuild and re-run: `pnpm run build && node e2e/e2e.mjs run <spec>`. Repeat 2–4
   until it passes.
5. Run the whole suite, `node e2e/e2e.mjs run`, so the change didn't break another spec. If another spec
   now fails and that is the intended consequence of the new design, say which one and why — don't
   silently `--update` it.
6. Run the CLI's own tests: `pnpm test`. Fix or report failures.
7. Report: the spec(s) now passing, the files changed in `src/` with a one-line reason each,
   and anything you had to decide that the spec left open. Don't commit unless asked.

## Check a change (the journeys it touches)

A spec is a journey through nodes (`node e2e/e2e.mjs journeys` lists them: `login`, `signed-in`,
`analyze`, `env-vars`, `whats-next`, …, each with the CLI source behind it). After changing the CLI:

```
node e2e/e2e.mjs run --changed               # every journey through a node whose source changed since main
node e2e/e2e.mjs run --touching login        # or name the node(s) you touched; same-source screens come along
```

Read the journey line under each result: `login → signed-in✖ → ⟨browser-sign-in⟩ → analyze` says
which node broke (`✖`) and what the CLI showed instead (`⟨detour⟩`). Open `runs/<run>/report.html`
for the map and the full terminal per journey. If `--changed` says "shared" files changed
(`src/index.ts`, `src/wizard/log.ts`, `src/utils/`…) it runs everything — that is correct, not a bug.

## Check a PR (main vs branch)

```
node e2e/e2e.mjs run --ref main --label main
node e2e/e2e.mjs run --label branch          # the working tree, or --ref <branch> for the pushed commit
```

Classify each spec whose result differs between the two runs:
- fails on main, passes on branch → behaviour the PR adds; confirm a spec exists for it (if the PR
  adds behaviour no spec describes, write one from `runs/<branch>/…/actual.cli` and say so).
- passes on main, fails on branch → regression, unless the PR intends the change; show the diff and
  ask before updating a spec.
Summarize as a table: spec · main · branch · verdict.

## Accept a deliberate UX change

Only when told the new output is right: `node e2e/e2e.mjs run --update <spec>`, then show the resulting
spec diff for review. `--update` keeps `{{wildcards}}` and `…` lines that still matched and replaces
only the lines that changed.

## Two sides

`specs/commands/*` (login, logout, whoami, keys, help, version) are deterministic: every line is pinned,
no `…` needed. `specs/onboarding/*` (`fingerprint`, `integrate`) is agentic: pin the CLI-owned lines
(analysis, env vars, progress, prompts, menus, exit) and keep `…` around the agent's prose; name the
file the agent must produce in `agent-writes`.

## Live specs (`specs/onboarding/stacks/*`)

Need `node e2e/e2e.mjs login` once (e2e staging account in `.home/`; a browser signs the account in) and take 30–100 s each:
`node e2e/e2e.mjs run --live specs/onboarding/stacks/<name>.cli`. Agent prose differs every run — assert CLI-owned
lines only and keep `…` around the agent's. Don't run these unless asked; they create API keys in
the e2e workspace.
