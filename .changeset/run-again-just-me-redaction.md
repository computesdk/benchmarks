---
"@benchsdk/api": patch
"@benchsdk/cli": patch
---

Redact environment secrets from every upload: request bodies and artifacts, including gzipped ones. Values of secret-named variables and of names listed in `BENCH_REDACT_ENV` are replaced with `[redacted]`, raw, JSON-escaped or URL-encoded. Pass `secrets` to `createBenchmarkClient` to name them yourself.

`bench run-again <slug> --just-me [--provider <id>]` runs a daily benchmark again for only your organization's provider. The run is visible only to your organization and has its own daily quota. `bench run-again status` shows that quota.

`bench` no longer cuts piped `--json` output off at 64 KB.
