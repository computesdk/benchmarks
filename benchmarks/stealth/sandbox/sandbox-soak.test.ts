import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import {
  CHAIN_FILE,
  SEED_HASH,
  SOAK_LIFETIME_HEADROOM_MS,
  SOAK_ROLLOVER_CREATE_DELAY_MS,
  WRITER_SCRIPT,
  WRITER_SCRIPT_BODY,
  launchWriterCmd,
  soakLifetime,
  verifyTail,
  writerAliveCmd,
} from "./sandbox-soak.js";

const EPOCH = 24 * 3_600_000;

// Exact 24h lifetime (no headroom above strict 24h caps) and 10m create delay
// so the next-day check lands at ~23h50m.
assert.equal(SOAK_LIFETIME_HEADROOM_MS, 0);
if (process.env.SOAK_ROLLOVER_CREATE_DELAY_MS === undefined) {
  assert.equal(SOAK_ROLLOVER_CREATE_DELAY_MS, 10 * 60_000);
}

// Unknown cap: the exact 24h epoch is requested, not the ~6h shift or adapter default.
const unknown = soakLifetime("luxor", EPOCH);
assert.equal(unknown.lifetimeMs, EPOCH);
assert.equal(unknown.source, "requested");
assert.equal(unknown.maxLifetimeMs, null);
assert.equal(unknown.maxShorterThanEpoch, false);

// A known cap still bounds the request.
const e2b = soakLifetime("e2b", EPOCH);
assert.equal(e2b.lifetimeMs, EPOCH);
assert.equal(e2b.source, "table");
assert.equal(e2b.maxShorterThanEpoch, false);

// Superserve's fallback cap permits the default 24h epoch plus headroom.
const superserve = soakLifetime("superserve");
assert.equal(superserve.lifetimeMs, EPOCH + SOAK_LIFETIME_HEADROOM_MS);
assert.equal(superserve.maxLifetimeMs, 7 * 24 * 3_600_000);
assert.equal(superserve.source, "table");
assert.equal(superserve.maxShorterThanEpoch, false);

// An SDK-declared shorter maximum must still override the fallback table.
const superserveSdk = soakLifetime("superserve", EPOCH, { maxMs: 6 * 3_600_000 });
assert.equal(superserveSdk.lifetimeMs, 6 * 3_600_000);
assert.equal(superserveSdk.source, "sdk");
assert.equal(superserveSdk.maxShorterThanEpoch, true);
// Create rejects anything over 86400s, so the 24h15m request must be capped.
for (const provider of ["miosa", "run-cloud", "offstage"]) {
  assert.equal(soakLifetime(provider, EPOCH).lifetimeMs, EPOCH, provider);
}

// A cap shorter than the epoch cannot reach the 24h check.
const superserve = soakLifetime("superserve", EPOCH);
assert.equal(superserve.lifetimeMs, 6 * 3_600_000);
assert.equal(superserve.maxShorterThanEpoch, true);

const sdk = soakLifetime("x", EPOCH, { maxMs: 3_600_000 });
assert.equal(sdk.source, "sdk");
assert.equal(sdk.lifetimeMs, 3_600_000);

const sh = (cmd: string) =>
  execFileSync("sh", ["-c", cmd], { encoding: "utf8" });
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function main() {
  // Relaunching an alive writer must not start a second appender.
  const dir = mkdtempSync(path.join(tmpdir(), "soak-"));
  writeFileSync(path.join(dir, WRITER_SCRIPT), WRITER_SCRIPT_BODY);
  try {
    sh(launchWriterCmd(dir));
    await sleep(1_500);
    assert.match(sh(writerAliveCmd(dir)), /writer=alive/);
    sh(launchWriterCmd(dir));
    sh(launchWriterCmd(dir));
    await sleep(3_000);
    const writers = sh(
      `ps -eo args | grep -c '[s]oak-writer.sh ${dir}' || true`,
    ).trim();
    assert.equal(writers, "1", "exactly one writer process");
    const chain = readFileSync(path.join(dir, CHAIN_FILE), "utf8");
    const v = verifyTail(chain, 0, SEED_HASH, 0);
    assert.ok(v.newLines >= 3, `chain grew (${v.newLines})`);
    assert.equal(v.badLines, 0, "no interleaved/corrupt links");
  } finally {
    sh(`kill $(cat ${dir}/${CHAIN_FILE}.lock/pid) 2>/dev/null || true`);
  }
  assert.match(sh(writerAliveCmd(dir)), /writer=dead/);

  // A dead writer's pid reused by another process must not block recovery.
  const decoy = sh("sleep 60 >/dev/null 2>&1 & echo $!").trim();
  try {
    writeFileSync(path.join(dir, `${CHAIN_FILE}.lock`, "pid"), decoy);
    assert.match(
      sh(writerAliveCmd(dir)),
      /writer=dead/,
      "reused pid is not the writer",
    );
    const before = readFileSync(path.join(dir, CHAIN_FILE), "utf8").split(
      "\n",
    ).length;
    sh(launchWriterCmd(dir));
    await sleep(2_500);
    assert.match(sh(writerAliveCmd(dir)), /writer=alive/);
    const after = readFileSync(path.join(dir, CHAIN_FILE), "utf8").split(
      "\n",
    ).length;
    assert.ok(after > before, "relaunched writer took over the stale lock");
  } finally {
    sh(
      `kill ${decoy} $(cat ${dir}/${CHAIN_FILE}.lock/pid) 2>/dev/null || true`,
    );
  }
  console.log("sandbox-soak tests passed");
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
