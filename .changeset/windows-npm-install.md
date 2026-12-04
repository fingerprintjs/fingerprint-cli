---
'fingerprint': patch
---

Installing packages now works on Windows. `integrate` failed there with "spawn npm ENOENT" because npm, pnpm and yarn could not be started. The CLI also reports the operating system and Node version with its usage events, so a failure can be tied to a platform.
