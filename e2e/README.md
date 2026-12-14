# Fingerprint CLI e2e — specs as the design

The CLI is a text UI, so its design *is* its terminal output. This folder keeps that design as plain
text files under `specs/` — one expected session per feature, prompts and keystrokes included — and
runs the real CLI in a real terminal (a pty) to check it still matches. Edit a spec to describe the
experience you want; the code is then made to match the spec, not the other way round.

```
specs/commands/login/live-session-opens-browser.cli      ← the design: what the user sees and types
runs/<time>-<cli>/commands/login/live-session-opens-browser/
  actual.cli                             ← what the CLI showed this time (same format)
  diff.txt                               ← expected vs actual, side by side
  raw-1.log · repo/ · repo.patch         ← raw pty bytes, the repo it ran in, what it changed there
```

## The three commands

```
pnpm verify            # build, every spec against the fakes, then the coverage gate. No network, no login.
pnpm verify:changed    # only the specs for the screens your branch touches (compared to main)
pnpm verify:review     # before/after page of every flow your branch changes: e2e/runs/review.html
pnpm verify:agentic    # the real agent on the sample apps against staging; needs `node e2e/e2e.mjs login`
```

To change what the CLI shows, edit the spec to what the user should see, then make the CLI match, in
the same PR. Never edit a spec only to make it pass.

## Two sides of the CLI

```
specs/commands/      login · logout · whoami · keys · subdomains · help · version
specs/onboarding/    fingerprint · integrate (mocked agent) · stacks/ (the real agent, per sample stack)
```

**Commands** are deterministic: the output depends only on the state (signed in or not, which key),
never on the user's repo. Their specs pin every line and run mocked in well under a second.

**Onboarding** (`fingerprint`, `fingerprint integrate`) is agentic: it runs the Get Started skill
against the repo as it is right now — audits what is done, completes the next step with the agent,
asks what's next. The CLI-owned frame (analysis, env vars, progress, prompts, menus, exit code) is
pinned exactly; the agent's prose sits under `…` and its work is checked by the files it leaves
(`agent-writes`). The mocked `onboarding/integrate` specs use a fake agent that writes one file; the
`onboarding/stacks` specs run the real agent against each sample stack (live, staging). New onboarding
steps (a custom subdomain, use-case based setups) get a spec here and a row in `lib/journey.mjs`.

## Setup

```bash
pnpm install && pnpm run build   # from the repo root; node-pty (the terminal) comes with the dev dependencies
# The CLI under test is this checkout. STACKS_REPO=~/Dev/fingerprint-sample-stacks by default (onboarding specs only)
```

## Run

```bash
node e2e/e2e.mjs run                              # every mocked spec, against CLI_REPO's working tree (dist/)
node e2e/e2e.mjs run specs/commands               # one side, a folder or a single spec
node e2e/e2e.mjs run specs/onboarding/integrate
node e2e/e2e.mjs run --ref main                   # build that git ref into .cli/<sha> once, run against it
node e2e/e2e.mjs run --ref main --label before    # name the run folder
node e2e/e2e.mjs run --cli /path/to/dist/index.js
node e2e/e2e.mjs run --live                       # include live specs (real agent, staging) — see below
node e2e/e2e.mjs run --update specs/commands/keys # accept the actual output into the specs (review the git diff!)
node e2e/e2e.mjs list
```

A failing spec prints its diff: `-` lines the design expects and the CLI didn't show, `+` lines the
CLI showed that the design doesn't. Exit code 1 when anything fails.

**PR check:** run the suite on `main` and on the branch. Specs that fail on `main` and pass on the
branch are the behaviour the PR adds; anything else that changed is a regression or an undocumented
UX change — either fix the code or update the spec deliberately with `--update`.

## Journeys

Every spec is a *journey*: the sequence of screens the user passes through. The screens (nodes) are
recognised from the CLI's own output — `◇ Analyzing project` opens `analyze`, `? What's next?` opens
`whats-next`, `✔ Signed in workspace` opens `signed-in` — so nothing is declared in the spec and the
map stays true to what the CLI shows. The catalogue is `lib/journey.mjs`, one row per node, with the
CLI source files that produce it.

```bash
node e2e/e2e.mjs journeys                        # the map: every node, how many journeys pass through it, the CLI source behind it
node e2e/e2e.mjs run --touching login            # only journeys through login and the screens built from the same source (sign-in offer, browser sign-in, whoami…)
node e2e/e2e.mjs run --touching whats-next,env-vars
node e2e/e2e.mjs run --changed                   # only journeys touched by the CLI files changed since main (uncommitted included)
node e2e/e2e.mjs run --changed origin/main       # …since another ref
node e2e/e2e.mjs run --quiet                     # journeys only, no inline diffs
```

**The journey page** (`flow.html`) is the customer journey at a glance, with no verdicts: one
flowchart with every screen once (commands are the entry points, prompt answers and situations such
as "not signed in" or "no app found" are the arrows), then one line per screen saying what happens
there, with the real terminal text from the run folded under it. Stacks are not in the picture: the
journey is the same in angular, vue or express, so a prompt reads "(skills for the detected stack)".

```bash
node e2e/e2e.mjs flow                      # from the latest run (mocked + live gives the fullest picture)
node e2e/e2e.mjs flow runs/<run> --out flow.html
```

The page ends with a **Roadmap** section for team discussion: directions the CLI could take next
(`lib/roadmap.mjs`), each with a status (building · built, untested · proposed · idea), the step it
would plug into, a mock-up of its screen (marked as such, never recorded output), what it needs, the
spec that would pin it and the question to decide. Today's *What's next?* menu is drawn with the
options the directions would add. Edit the file to add, reorder or retire a direction.

Each screen's one-line explanation lives in `lib/journey.mjs` (`what:`); the real text comes from
the run, so a screen that no spec reaches is not on the page (today: the custom subdomain step).

Each run prints the journey per spec with the node where it broke:

```
✖ login/reuses-live-session  0.4s
    login → signed-in✖ → ⟨browser-sign-in⟩ → analyze → no-app   broke at: signed-in
```

`✖` marks a node whose lines differ from the design; `⟨…⟩` is a detour, a screen the CLI showed
that the design never asked for. The same run writes `runs/<run>/report.html`: the journey map on
top (every path through the nodes, pass/fail counts, click a node to filter) and one card per
journey underneath that opens into the full terminal session, expected against actual, cut into
nodes. `runs/<run>/journeys.json` holds the same per-node verdicts for tooling.

## Surface and coverage

What the suite has to cover is read from the CLI, not kept by hand: commands and flags from walking
`--help`, prompts and error codes from the CLI source.

```bash
node e2e/e2e.mjs surface            # everything a user can meet: commands, flags, prompts, error codes, env vars
node e2e/e2e.mjs coverage           # which of those a spec reaches; --open lists only the gaps, --json for tooling
node e2e/e2e.mjs doctor             # read-only: build present and fresh, terminal works, stacks and specs readable
```

A *cell* is one thing a user can meet: a command, a command with a flag, a command started in a
session state (`none · live · expired · expired-no-refresh`), a prompt, an error code. `coverage`
exits 1 while a cell has neither a spec that reaches it nor a line in `coverage/waivers.txt` saying
why it needs none, so a flag or question added to the CLI turns the gate red until it is designed.
Commands, flags, session states and prompts are credited from the spec text; error codes from what
the CLI reported while the spec ran (`errorCodes` in each `result.json`, newest passing run), so run
the suite first.

`coverage/baseline.txt` turns that gate into a ratchet, which is how CI runs it: the file lists the
cells that had no spec when it was last written, and `coverage` fails only for a gap that is not in
it. So a PR cannot add a command, flag, prompt or error code without a spec (or a waiver), while the
known gaps are closed one by one. After adding specs, record the progress:

```bash
node e2e/e2e.mjs coverage --update-baseline   # refuses to add new gaps; the list only gets shorter
```

## In CI

- **Every PR** (`.github/workflows/ci.yml`, job `specs`): `doctor`, the commands specs (mocked, no
  credentials), then the coverage ratchet. To change what the CLI shows, change the spec in the
  same PR as the code.
- **Before merge, nightly, on request** (`.github/workflows/e2e-live.yml`): the per-stack onboarding
  specs against staging with the real agent. Runs when a PR gets the `ready-to-merge` label, when it
  enters a merge queue, at night against main, or from the Actions tab.

The feature map (`.claude/skills/verify-fingerprint-cli/features/`, one file per feature: what it
is, how to reach it, how to drive it, what cannot be driven yet) is checked by the same command:
every command of the CLI belongs to exactly one feature file.

## Spec format

```
---
title: keys when signed out offers to sign in; declining fails as before
auth: none                     none | live | expired | expired-no-refresh   (mocked mode)
repo: stacks/react-vite        a fresh copy of that sample stack (or fixtures/<dir>); omit for an empty dir
backend: stacks/express        a second repo, typed as ../backend at the backend-path prompt
agent-writes: src/fp.js, $BACKEND/verify.mjs   file the mocked agent writes, per agent session
subdomains: metrics.example.com=pending, app.example.com=active   custom subdomains the fake API starts with
---
$ fingerprint keys public  # exit 1
? You’re not signed in. Sign in now? (Y/n)
> n<enter>
✔ You’re not signed in. Sign in now? No
Not logged in. Run: fingerprint login
```

- `$ fingerprint …` starts the CLI; several blocks in one spec run in order with the same HOME.
- `> keys` is typed once the prompt above it is on screen: `<enter> <up> <down> <tab> <esc> <ctrl-c>`,
  `⏎ ↑ ↓`, `$REPO`/`$BACKEND`, anything else literally. The spec fails if the CLI asks something it
  has no `>` line for, or never asks one it has.
- `{{name}}` matches anything within a line; `…` (or `...`) on its own line matches any number of lines
  (agent prose, npm output). `$REPO`, `$BACKEND`, `$HOME` stand for this run's paths.
- `# exit N` on the `$` line is the expected exit code (default 0).

## Mocked vs live

**Mocked** (default, ~0.5 s per spec, no network, no credentials): the CLI runs against fakes started
for that spec alone — a Management API, an OAuth issuer whose sign-in link completes instantly (the
runner "clicks" it, no browser opens), an LLM gateway whose agent writes one file, a skills checkout.
This is where the CLI's own wording, prompts, menus and error blocks are pinned down exactly.

**Live** (`mode: live`, minutes per spec): the real staging services, the real skills, the real agent
— the per-stack specs in `specs/onboarding/stacks/`. Agent output varies, so those specs use `…` around it and
assert the CLI-owned parts: detection, env vars, prompts, menus, exit. One-time setup:

```bash
node e2e/e2e.mjs login            # signs the e2e account in (browser) — stored in .home/, never your own session
FP_E2E_AUTH_JSON='…' node e2e/e2e.mjs login    # CI: the saved auth.json as a secret instead of a browser
```

Use a dedicated staging workspace for this account: every live `integrate` run mints keys in it.
The e2e HOME is shared and refresh tokens rotate, so live specs run one at a time.

The live specs were replayed against staging on 2026-11-05 with the e2e account; all nine stacks pass
except `onboarding/stacks/fastapi` on machines without a `pip` executable on PATH (the CLI runs `pip install`,
not `pip3` / `python3 -m pip`), where the install step fails and the CLI exits 1.

## New specs

```bash
node e2e/e2e.mjs record --out specs/onboarding/integrate/vue.cli --repo stacks/vue-vite --auth live -- integrate
```

Drives the CLI by hand (mocked environment; `--live` for the real one). What you saw and typed is
written as a spec; edit it, add wildcards, run it. Or copy a neighbouring spec and `--update` it.

## Making the code match a spec

Edit the spec to the experience you want, then in Claude Code (this repo): `/cli-spec specs/<path>.cli`.
The skill runs the spec, reads the diff, changes the CLI source in `CLI_REPO`, rebuilds, and repeats
until the spec passes — without touching the spec. See `.claude/skills/cli-spec/SKILL.md`.

## Layout

```
e2e.mjs          run · journeys · report · flow · login · record · list · surface · coverage · doctor
lib/session.mjs  runs one command in a pty; cuts the screen into frames at each prompt, types the answers
lib/screen.mjs   replays pty bytes into the final screen (inquirer redraws in place)
lib/spec.mjs     spec parse/serialize, key notation
lib/match.mjs    alignment of expected vs actual with {{wildcards}} and …, diff rendering, --update
lib/fakes.mjs    the mocked services
lib/env.mjs      CLI builds per git ref, fresh repo copies from the sample stacks
lib/journey.mjs  the node catalogue: how each screen is recognised, which CLI source produces it; journey of a spec / of a run
lib/report.mjs   runs/<run>/report.html — journey map + terminal detail per journey
lib/flow.mjs     flow.html — the customer journey at a glance, from a run's real output
lib/surface.mjs  the CLI's surface read from `--help` and its source, the cells, what each spec reaches, waivers, the feature-map check
lib/roadmap.mjs  the Roadmap section of flow.html: potential directions, status, where they plug in, what to decide
legacy/          the previous main-vs-branch live runner (run.sh/drive.exp) and its HTML report
```
