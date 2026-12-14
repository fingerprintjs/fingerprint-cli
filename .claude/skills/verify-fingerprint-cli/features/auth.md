---
commands: fingerprint login, fingerprint signup, fingerprint logout, fingerprint whoami
---
# Account and session

Signing in through the browser, the session stored on this machine, and what every other command
does when that session is missing or expired. Source: `src/commands/auth.ts`, `src/auth/`,
`src/utils/session.ts`.

## Sub-features

- `login`: reuses a live session; refreshes an expired one; otherwise opens the browser sign-in and waits on a localhost callback. Afterwards it continues into onboarding.
- `signup`: the same round trip through the sign-up page.
- The account question ("Do you already have a Fingerprint account?") that routes to log-in or sign-up.
- `logout`: deletes the stored session.
- `whoami`: workspace, region and e-mail of the stored session; signed out, it offers to sign in.
- Session states every command can start in: none, live, expired with a refresh token, expired without.
- Failures of the sign-in round trip, each with its own error code (`login_denied`, `login_timeout`, `login_unreachable`, `login_state_mismatch`, `login_port_unavailable`, …; `node e2e/e2e.mjs surface` lists them with their source line).
- Headless: with `--ci` (or `CI=true`) a missing session fails at once instead of asking.

## How to get to it (user POV)

`fingerprint login`, `fingerprint signup`, `fingerprint logout`, `fingerprint whoami`; or any command
that needs a workspace, run while signed out.

## Driving it with e2e.mjs

```bash
node e2e/e2e.mjs run specs/commands/login specs/commands/whoami specs/commands/logout.cli
node e2e/e2e.mjs run --touching login          # every journey through the sign-in screens
```

The header's `auth:` seeds the session file. The mocked OAuth issuer completes the sign-in as soon
as the CLI prints its link (the runner follows it; no browser opens). Proof of a sign-in is the
`✔ Signed in workspace …` line plus `home/.config/fingerprint/auth.json` in the run folder; proof of
a failure is the exit code and the error code in `result.json`.

## Gotchas

- `signup` has no spec, and the fake issuer has no sign-up page yet.
- The fake issuer always succeeds. Denial, timeout, an unreachable issuer and a state mismatch need a fault switch in `lib/fakes.mjs` before they can be driven.
- Live drives share one refresh token (`.home/`), so they run one at a time.
