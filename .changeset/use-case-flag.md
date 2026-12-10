---
"fingerprint": patch
---

`--use-case <ids>` (comma-separated, e.g. `account-takeover,coupon-abuse`) sets Fingerprint up for those use cases without the setup question, on `fingerprint` and `fingerprint integrate`, including `--yes` and `--ci` runs. Ids are case-insensitive; an unknown one fails before sign-in and lists the valid ones. Other commands, and `integrate --subdomain`, refuse the flag.
