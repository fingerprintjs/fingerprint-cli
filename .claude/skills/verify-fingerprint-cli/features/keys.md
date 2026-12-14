---
commands: fingerprint keys
---
# API keys

Prints an API key of the signed-in workspace. Source: `src/commands/keys.ts`, `src/api/keys.ts`.

## Sub-features

- `keys public`, `keys secret`: print that key and nothing else, so the output can be piped.
- `keys` with no type: asks "Which API key do you need?".
- Signed out: offers to sign in, then prints the key; declining exits 1.
- An unknown type, and a workspace that has no key of the requested type.

## How to get to it (user POV)

`fingerprint keys [public|secret]`.

## Driving it with e2e.mjs

```bash
node e2e/e2e.mjs run specs/commands/keys
```

The fake Management API returns one public key (`pub_123`) on `GET /api-keys` and mints a secret key
(`sec_456`) on `POST /api-keys`. Proof is the key on the last line and exit 0.

## Gotchas

- The fake always has a public key and always mints a secret one: "no key" and API errors (401, 403, 429, 5xx) cannot be driven until the fake can be told to fail.
- Output is checked in a terminal only. Piped use (`fingerprint keys public | pbcopy`) is a non-TTY run, which the harness does not do yet.
