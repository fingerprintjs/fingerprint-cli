# Feature map

One file per feature of the Fingerprint CLI, from the user's point of view. Each file's frontmatter
lists the commands it owns; `node e2e/e2e.mjs coverage` fails when a command of the CLI is in no file,
in two files, or when a file names a command the CLI no longer has.

| Feature | Commands | Side |
| --- | --- | --- |
| [Account and session](auth.md) | `login` `signup` `logout` `whoami` | commands |
| [API keys](keys.md) | `keys` | commands |
| [Custom subdomains](subdomains.md) | `subdomains` and its six subcommands | commands |
| [Onboarding](onboarding.md) | `fingerprint`, `integrate`, the global flags | onboarding (agentic) |

The numbers (which flags, prompts, session states and error codes each feature still lacks a spec
for) are not kept here: `node e2e/e2e.mjs coverage` computes them from the CLI.
