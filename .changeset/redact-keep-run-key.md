---
'@benchsdk/api': patch
---

Stop redacting `RUN_KEY` and digit-only values under key-shaped names. Each CI run sends its own `runKey` again instead of `[redacted]`.
