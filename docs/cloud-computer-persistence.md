# Cloud Computer Persistence

`benchmarks/stealth/cloud-computer/cloud-computer-persistence.bench.ts`

Does a sandbox keep a real installed npm package byte-identical across an idle
window and a fresh client reattach? One unit of work is one cloud computer's
life, timed from create through destroy. The benchmark answers two questions at
once:

1. **Durability** — after the client disconnects and the box sits idle, does a
   brand-new client reattaching by id still find the box, and is every file of
   the install unchanged?
2. **Usability** — can work running through that fresh client still import the
   installed package?

The sandbox is the test subject. It is always destroyed at the end of the
iteration (best effort, bounded, never twice), but it is never destroyed
*between* the pre-idle fingerprint and the post-idle verify — the idle window is
the thing being measured.

## How it works

Each iteration runs eight named steps, in order:

| Step | What it does |
| --- | --- |
| `create` | `compute.sandbox.create(createOptions)` with a lifetime sized to cover the whole iteration. A failed create throws `TaskError` (there is no box to measure). |
| `install` | Probe node+npm in one exec. Write `package.json`, `fingerprint.mjs`, `work.mjs` into a per-run project dir, then `npm install` the real `mitt@3.0.1`. |
| `fingerprint` | Run `fingerprint.mjs` in the box and parse one `CC_FP <path> <sha256>` line per installed file, plus a root digest. This is the pre-idle baseline. |
| `idle` | Drop the local client handle (keep only the sandbox id) and wait `idleMs` with no commands to the box. |
| `reattach` | Create a **fresh** compute and reattach via `compute.sandbox.getById(sandboxId)`. |
| `verify` | Re-run `fingerprint.mjs` through the fresh handle and diff against the baseline. Any missing, changed, or extra file is drift. |
| `work` | Run `work.mjs` through the fresh handle. It imports the installed package, emits ten ticks, and prints a digest the host recomputes independently. |
| `destroy` | Always runs, bounded by the provider destroy timeout, with `reportConcurrency: false`. Destroy-by-id first, then a fresh handle, then the original handle. |

The idle wait happens with the client handle dropped on purpose: the whole point
is that the box, not the local JS object, must survive. `verify` and `work`
never fall back to the pre-idle handle.

### The fingerprint protocol

`fingerprint.mjs` uses Node built-ins only (`fs`, `path`, `crypto`). It walks
`package.json`, `package-lock.json`, `work.mjs`, `fingerprint.mjs`, and every
file under `node_modules/mitt` recursively, then prints one line per file:

```
CC_FP <relative-path-with-forward-slashes> <sha256-hex>
...
CC_FP_DONE <count>
```

If the install is not there to fingerprint (`node_modules/mitt` or
`package.json` missing) it exits non-zero with `CC_FP_ERROR <reason>`.

The host parser accepts only `CC_FP <path> <64-hex>` lines. An entry-shaped line
with a bad digest is rejected, not counted. The root digest is
`sha256` over the concatenation of `${path}:${hex}\n` for the entries sorted
ascending by path, so the box's ordering does not matter.

`verify` compares the file *set* and the per-file hex; `fingerprintDrift` is the
count of missing + changed + extra files. `survived = 1` only when the box was
reachable, drift is zero, and the baseline had at least one file.

### The work digest

`work.mjs` imports the installed `mitt` from `node_modules`, creates an emitter,
emits `'tick'` with `{ i }` for `i = 0..9`, and hashes
`JSON.stringify({ events: payloads, count: 10 })`. It prints
`CC_WORK_OK <sha256>`. The host recomputes the same canonical digest with
`expectedWorkDigest()`; `workOk = 1` only on a zero exit and a matching digest.

### Requested lifetime

`neededMs = idleMs + 300s (install) + 120s (fingerprint/verify/work) + 60s
slack`. `cloudComputerLifetime()` caps that at the provider's known maximum,
preferring the SDK-declared `compute.sandbox.lifetime.maxMs` and falling back to
the soak benchmark's provider table. The requested lifetime and whether the
provider's maximum covers the iteration (`lifetimeCovered`) are recorded on
every iteration.

## Metrics and scoring

The composite gate (`scoring.success.requireData`) is `survived: 1` and
`workOk: 1`: without both the box and its installed package surviving, the
record lands but scores near zero.

| Metric | Unit | Weight (median/p95/p99) | Meaning |
| --- | --- | --- | --- |
| `survived` | 0-1 | 0.30 / 0 / 0 | Box reachable post-idle with byte-identical install. |
| `workOk` | 0-1 | 0.25 / 0 / 0 | Installed package still importable after reattach. |
| `reattachMs` | ms | 0.20 / 0.05 / 0.05 | Fresh-client reattach latency. |
| `installMs` | ms | 0.05 / 0 / 0 | `npm install` latency. |
| `verifyMs` | ms | 0.05 / 0 / 0 | Post-idle re-fingerprint latency. |
| `workMs` | ms | 0.05 / 0 / 0 | In-box work latency. |
| `createMs`, `fingerprintMs`, `destroyMs`, `idleMs`, `wallClockMs` | ms | 0 | Measured and displayed, unscored. |
| `reattachSupported`, `boxGone`, `sameSandboxViolation`, `fingerprintDrift`, `filesVerified`, `installToolAvailable`, `installOk`, `lifetimeCovered`, `requestedLifetimeMs` | mixed | 0 | Capability flags and context, measured and displayed, unscored. |

Weights across all metrics sum to 1.0. The suite uses `fullPrecisionScoring`
(no reciprocal transform), so linear lower-is-better latency and binary
higher-is-better flags are combined directly.

## Why it's built this way

- **Real package, real install.** The box installs `mitt` from the public npm
  registry and the post-idle work script actually imports it. This measures the
  thing users care about — that their working environment is still there — not
  just that a file of known bytes survived.
- **Byte-identical fingerprint, not a checksum of a checksum.** Every file's
  sha256 is compared individually and as a sorted root digest, so a changed
  transitive file cannot hide behind an unchanged top-level one.
- **Fresh client, id-only reattach.** The pre-idle handle is dropped, so a
  provider that only keeps a live client connection alive is exposed rather than
  silently passed.
- **Capability failures are recorded, not thrown.** A missing toolchain, no
  `getById`, a gone box, or an id change each land a full record with zeros;
  only a failed create throws. This keeps the ranking honest and the provider's
  row visible.
- **Always destroyed.** Even a capability failure tears the box down at the end
  of the iteration, so a run cannot leak quota.

## Provider notes

- `briq` refuses a create-time `timeout`; the participant deletes the option and
  the task does not re-add it.
- `sandbox0` carries a shared hard TTL that outranks `timeout`; the participant
  sets both `ttl` and `hardTtl` to the requested lifetime.
- `miosa` runs under the `firecracker` runtime so detached behavior matches the
  rest of the matrix.
- `archil` needs `ARCHIL_EXECUTION=persistent` (set by the workflow) so
  `create()` provisions a stateful VM.
- Providers without a `sandbox.getById` verb are recorded as
  `reattachSupported: 0` — the composite gate then scores them near zero.

## Running it

Keyless (parsers, digests, lifetime, fake-sandbox fixture):

```bash
pnpm stealth:test:cloud-computer
```

Live, one provider, skipping ingestion:

```bash
pnpm bench benchmarks/stealth/cloud-computer/cloud-computer-persistence.bench.ts \
  --provider e2b --iterations 3 --no-ingest
```

Set `IDLE_MINUTES=0` to skip the idle wait locally. The live workflow is
`.computesdk/workflows/stealth-cloud-computer-persistence.yml`; scheduled runs
report as `cloud-computer-persistence-stealth`.
