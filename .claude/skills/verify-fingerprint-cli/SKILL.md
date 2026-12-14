---
name: verify-fingerprint-cli
description: Drive the Fingerprint CLI (`fingerprint`, a terminal app) the way a user does and prove a behaviour with a recorded terminal session. Use to verify a CLI change, to find which commands, flags, prompts and error paths have no spec, or to add coverage for a feature. For making the CLI match an existing spec, use cli-spec instead.
---

# verify-fingerprint-cli

The app is a short-lived CLI, so there is no server to keep alive: each drive starts the CLI in its
own pseudo-terminal, with its own HOME, its own copy of a sample repo and its own fake services.
Two drives never share state, and none of them touches your own `fingerprint` login.

All commands run from this repo's root; the harness is in `e2e/` and drives this checkout's build.
`STACKS_REPO` (default `~/Dev/fingerprint-sample-stacks`, a clone of `fingerprintjs/sample-stacks`)
holds the sample apps, which only the onboarding specs need.

## Launch

```bash
pnpm install        # once: includes node-pty, the pseudo-terminal the harness drives the CLI in
pnpm run build      # the build under test is dist/index.js
```

Ready means `node e2e/e2e.mjs doctor` exits 0. To drive a commit instead of the working tree, add
`--ref <git-ref>` to any command: it is built once into `.cli/<sha>`.

## Doctor

```bash
node e2e/e2e.mjs doctor
```

Read-only. Checks that the build exists, starts and reports the version in `package.json`; that it
is newer than `src/` (a stale build is the usual reason a fix "does not work"); that a child process
really gets a terminal; that the sample stacks and every spec are readable. The last line says
whether the staging login for live specs is present. Run it first, and again after any drive that
ended in a way you did not expect.

## Drive

A drive is a spec: the expected terminal session, with the keys to type (`e2e/README.md`, "Spec format").

```bash
node e2e/e2e.mjs run specs/commands/keys                 # a feature's specs
node e2e/e2e.mjs run --touching whats-next               # every journey through a screen
node e2e/e2e.mjs run --changed                           # every journey touched by the CLI files changed since main
node e2e/e2e.mjs record --out specs/commands/subdomains/list-empty.cli --auth live -- subdomains list
```

`record` drives the CLI by hand in the mocked environment and writes what you saw and typed as a
spec. Stable handles are the CLI's own lines: a prompt starts with `? `, an answered prompt with
`✔ `, a section with `◇ `, a failure block with `▲ `. Session state is the spec header
(`auth: none | live | expired | expired-no-refresh`), the repo is `repo: stacks/<name>`.

Mocked drives (the default) use fakes from `e2e/lib/fakes.mjs`: Management API, OAuth issuer, LLM
gateway, skills checkout. `--live` uses staging and the real agent with the e2e account in `.home/`;
live drives run one at a time, because the refresh token rotates.

**What to drive** is in `features/`: one file per feature, each listing its sub-features and how to
reach them. A proof that drives one convenient entry point is incomplete when the map lists others.

**What is still undriven:**

```bash
node e2e/e2e.mjs surface            # everything a user can meet, read from the CLI itself
node e2e/e2e.mjs coverage --open    # the cells no spec reaches
```

`coverage` exits 1 while any command, flag, session state, prompt or error code has neither a spec
nor a line in `e2e/coverage/waivers.txt`, or while a command is missing from the feature map. With
`e2e/coverage/baseline.txt` present (it is), the gate is a ratchet: it fails only on a gap that is not
in the baseline, so coverage can never get worse; `coverage --update-baseline` records progress. Error
codes are credited from the newest passing run of each spec, so run the suite before reading them.

## Evidence

Every run writes `e2e/runs/<time>-<cli>/<spec>/`:

- `actual.cli`: the session as the CLI showed it, in spec format
- `diff.txt`: expected against actual
- `raw-N.log`: the pty bytes of command N
- `repo.patch` (and `backend.patch`): what the run changed in the app
- `result.json`: verdict, journey with a verdict per screen, and `errorCodes`, the failure codes the
  CLI reported to the analytics endpoint during the run
- `runs/<run>/report.html`: the journey map with the terminal detail folded under it

Proof standards. Drive the real command line, never a function. A passing proof shows the action
and the state it left: the prompt and the answer, the exit code, the files written (`repo.patch`),
the session file under the run's `home/`. A claim about a failure path cites the error code in
`result.json`, not only the message. Mocked proves the CLI's own behaviour; anything about the
agent's edits or the real services needs a `--live` run, and says so.

## Cleanup

Fakes and the CLI process end with each spec; nothing is left running, so there is nothing to kill.
`runs/` is the evidence: do not delete a run that a claim rests on. Builds of other commits are git
worktrees of the CLI repo and are removed with `git worktree remove e2e/.cli/<sha>`.

## Helpers

Everything is a subcommand of `node e2e/e2e.mjs`: `run`, `record`, `list`, `journeys`, `report`, `flow`,
`login`, `surface`, `coverage`, `doctor`. `node e2e/e2e.mjs` alone prints the list, `node e2e/e2e.mjs <command> --help` the options.
Machine-readable output: `--json` on `run`, `list`, `surface`, `coverage`, `doctor`. Before `run --update`, which rewrites spec
files, add `--dry-run` to see which ones.
