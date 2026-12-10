---
'@benchsdk/api': patch
---

Stop redacting `RUN_KEY`, the per-CI-run identifier. Each CI run sends its own `runKey` again instead of `[redacted]`.
