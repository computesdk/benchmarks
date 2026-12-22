# Benchmark sandbox cleanup

`bench run` handles SIGINT and SIGTERM by stopping new task scheduling in both
participant and round modes, letting in-flight task `finally` blocks finish,
then awaiting the module's `beforeExit` hook. It returns 130 or 143 after
cancellation, including when final reporting fails. Cleanup gets at most 30
seconds after the first signal; the process exits with the same cancellation
code if draining hangs. Provider hard lifetimes are the final backstop after
a forced kill, runner loss, or a create that outlives that drain window.
This does not guarantee cleanup under SIGKILL or CI's shorter escalation window.

Sandbox benchmarks must own a handle as soon as create returns, keep it when
cleanup fails, bound cleanup calls, and drain pending late creates at exit.
The filesystem API sweep retains failed destroys separately from the reusable
sandbox map, so replacing a poisoned guest cannot discard its cleanup handle.
Result-export failure also runs cleanup. `beforeExit` retries remaining handles.

Volume adapters pass `onCreated` before awaiting runtime attachment. The volume
benchmark owns that handle even when attachment stalls, destroys late-created
guests, drains pending create/mount requests, and bounds data cleanup before
sandbox/volume deletion. A late volume create also schedules deletion.
The pause/resume restore fallback also owns its handle before readiness and
drains any create that returns after its timeout. Shared Archil disks remain shared infrastructure and are deliberately preserved.

Keyless regressions use fake provider handles and real CLI child processes:

```sh
pnpm --filter @benchsdk/runner test
pnpm stealth:test:fs-api
pnpm stealth:test:volumes
pnpm stealth:test:fidelity
pnpm typecheck
```

Account-wide orphan detection still requires provider inventories. Direct
provider benchmark guests do not create platform `sandboxes` rows. Destroy
warnings and ended benchmark workers are not proof of provider absence; check
the provider-side ID before calculating a live leak count or deleting anything.
