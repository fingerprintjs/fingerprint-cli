---
commands: fingerprint, fingerprint integrate
---
# Onboarding

`fingerprint` (the welcome screen, then the guided setup) and `fingerprint integrate`: analyse the
repo, provision keys, let the agent apply one Get Started step, ask what is next. Agentic: the same
command continues from wherever the repo is now. Source: `src/index.ts`, `src/commands/integrate.ts`,
`src/wizard/`.

## Sub-features

- Welcome screen: banner, command list, "Signed in · workspace …" or the invitation to sign in; then sign-in or the guided setup.
- An unknown command (`fingerprint logn`): "Unknown command", a "Did you mean" suggestion, exit 1.
- Analysis: layout, apps, frontend, backend, skills. `integrate --analyze` stops there and needs no sign-in.
- No supported app found; `--path <dir>` to point elsewhere.
- Environment variables: the key provisioned and written to `.env`, `.env` added to `.gitignore`.
- "Integrate Fingerprint into this repo?"; `--yes` skips it.
- The agent applying the frontend step, then server-side verification; a backend in another repo (the backend-path prompt).
- Package install, and what happens when it fails.
- "What's next?" with the steps that remain; stopping and resuming later ("Get Started progress").
- Custom subdomain step: `integrate --subdomain <fqdn>`, or picked from "What's next?": hostname question, resume question, DNS wait menu, "Update your app to use …?".
- A stack with no skill: "Attempt an experimental, docs-based integration?".
- `--interactive`: asks before each file edit ("Allow the wizard to …?") and each install ("Install … in …?").
- `--verbose`: shows the agent's individual steps.
- `--ci`: never prompts; fails fast when signed out.
- Session expired on the way in: the offer to sign in, accepted or declined.
- Gateway failures: unreachable, unavailable, session no longer valid.

## How to get to it (user POV)

`fingerprint` or `fingerprint integrate`, from the app's repo.

## Driving it with e2e.mjs

```bash
node e2e/e2e.mjs run specs/onboarding/integrate specs/onboarding/welcome   # mocked agent, the CLI's frame pinned
node e2e/e2e.mjs run --live specs/onboarding/stacks/react-vite.cli         # the real agent on staging, minutes
```

Mocked, the fake gateway's agent writes the files named in the header's `agent-writes:`. Proof is
the frame (analysis, env vars, prompts, menus, exit code) line by line, and `repo.patch` for what
the step left in the app. Agent prose sits under `…` and is never pinned.

## Gotchas

- The custom subdomain step, `--interactive`, `--verbose`, `--path`, `--ci`, the experimental integration and the unknown-command message have no spec.
- The mocked agent writes one file per session and never fails; agent failure and install failure (`agent_failed`, `install_failed`) need a scripted failure in the fake gateway. The CLI's own `test/install-failures.e2e.test.js` covers the logic, not the screen.
- `specs/onboarding/stacks/fastapi` fails on machines that have `pip3` but no `pip`.
- Every live `integrate` mints keys in the staging workspace.
