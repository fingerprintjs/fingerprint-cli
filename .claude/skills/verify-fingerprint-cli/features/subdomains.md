---
commands: fingerprint subdomains, fingerprint subdomains create, fingerprint subdomains list, fingerprint subdomains get, fingerprint subdomains verify, fingerprint subdomains connect, fingerprint subdomains delete
---
# Custom subdomains

Serving the agent from the customer's own domain: register a hostname, add its DNS records, wait for
the certificate. Source: `src/commands/subdomains.ts`, `src/api/subdomains.ts`,
`src/api/subdomain-errors.ts`, `src/utils/dns-records.ts`, `src/utils/domain-connect.ts`. The same
step inside onboarding lives in `src/wizard/subdomain-step.ts` (see [onboarding](onboarding.md)).

## Sub-features

- `subdomains` alone: prints the subcommands and an example.
- `create <hostname>`: registers it and prints the DNS records to add.
- `list`: a table, or "No custom subdomains found."
- `get <id-or-hostname>`: fields, DNS records, and a next step that depends on the status (records pending, validated but in progress, active, timed out, failed, certificate expired).
- `verify <id-or-hostname>`: asks for a DNS and certificate check, then prints the same view.
- `connect <id-or-hostname>`: opens the DNS provider's Domain Connect page to add the records, then verifies; `--no-open` (or `FINGERPRINT_NO_BROWSER`) prints the link instead.
- `delete <id-or-hostname>`: asks to confirm; `--yes` skips the question; declining prints "Deletion cancelled."
- `--json` on every subcommand: machine-readable output, including errors.
- A target given as a hostname is resolved to its ID; an unknown one is an error.

## How to get to it (user POV)

`fingerprint subdomains <subcommand>`, signed in.

## Driving it with e2e.mjs

```bash
node e2e/e2e.mjs run specs/commands/subdomains
```

A spec seeds the fake Management API from its header, in order (`certv2_1`, `certv2_2`, …):

```
subdomains: metrics.example.com=pending, app.example.com=active
```

Statuses: `pending`, `active`, `timed_out`, `failed`, `expired`; each prints a different next step.
Proof for `create` and `delete` is the output plus the request the fake received (`apiRequests` in
the run's `result.json`), and for delete the `list` that follows in the same spec. For `--json`, the
spec is the whole of stdout.

## Gotchas

- `connect` has no spec: the fake has no `/domain-connect` route, and the command waits for the DNS provider's redirect to a local port. `FINGERPRINT_DNS_WAIT_MS` and `FINGERPRINT_DNS_POLL_MS` shorten the DNS wait for a mocked run.
- `verify` returns the subdomain unchanged; a spec for "verify turns it active" needs the fake to change status on verify.
- The fake never fails: API errors (401, 403, 409 on a duplicate hostname, 429, 5xx, service unavailable) cannot be driven yet, so none of the `subdomain_*` error codes is covered.
- `--json` is covered on `list` and `get` only.
- Timestamps and IDs are fixed by the fake so output matches exactly; they say nothing about real ones.
- The CLI's own tests (`test/subdomains.e2e.test.js`) cover the API handling; these specs cover what the terminal shows.
