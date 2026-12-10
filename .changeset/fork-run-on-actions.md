---
"@benchsdk/api": patch
"@benchsdk/cli": patch
---

Run a forked benchmark on ComputeSDK Actions. `bench fork providers <fork>` lists the providers your fork can run and the vault names each still needs; `bench fork run <fork> --provider a,b [--iterations N]` starts one Actions run per provider, each receiving only that provider's keys from your organization's vault, with the results landing in your fork. `bench fork` now forks through the platform's fork route (the dashboard's Fork button), keeping an existing benchmark's settings when you fork onto its slug.

`@benchsdk/api` adds `forkBenchmark`, `getForkProviders` and `runFork`.
