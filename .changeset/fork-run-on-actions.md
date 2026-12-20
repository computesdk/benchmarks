---
"@benchsdk/api": patch
"@benchsdk/cli": patch
---

`bench fork` now forks through the platform's fork route, the same one the dashboard's **Fork** button uses. Forking a benchmark from computesdk/benchmarks also adds that repo to your organization's ComputeSDK Actions, ready to run by hand with your own vault's provider keys, and `bench fork` says where to run it. Forking again opens the fork you have; it never overwrites a different benchmark at that slug.

`@benchsdk/api` adds `forkBenchmark` and the `ForkBenchmarkResult.actions` field.
