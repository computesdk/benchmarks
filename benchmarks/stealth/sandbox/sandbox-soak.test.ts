import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { amber } from "@computesdk/amber";
import {
  CHAIN_FILE,
  SEED_HASH,
  SOAK_LIFETIME_HEADROOM_MS,
  SOAK_ROLLOVER_CREATE_DELAY_MS,
  WRITER_SCRIPT,
  WRITER_SCRIPT_BODY,
  declaredLifetime,
  detachedWriterCmd,
  launchWriter,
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

const sdk = soakLifetime("x", EPOCH, { maxMs: 3_600_000 });
assert.equal(sdk.source, "sdk");
assert.equal(sdk.lifetimeMs, 3_600_000);

// Amber declares a 7-day SDK lifetime cap and permits the full 24h soak epoch.
const amberDeclared = declaredLifetime(amber({ apiKey: "ak_test", network: "public" }));
const amberLifetime = soakLifetime("amber", EPOCH, amberDeclared);
assert.equal(amberLifetime.lifetimeMs, EPOCH);
assert.equal(amberLifetime.maxLifetimeMs, 7 * 24 * 3_600_000);
assert.equal(amberLifetime.source, "sdk");
assert.equal(amberLifetime.maxShorterThanEpoch, false);

const sh = (cmd: string) =>
  execFileSync("sh", ["-c", cmd], { encoding: "utf8" });
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function testStandardLaunch() {
  // Relaunching an alive writer must not start a second appender.
  const dir = mkdtempSync(path.join(tmpdir(), "soak-"));
  writeFileSync(path.join(dir, WRITER_SCRIPT), WRITER_SCRIPT_BODY);
  const calls: Array<{ cmd: string; opts?: { timeout?: number; background?: boolean } }> = [];
  const standardBox = {
    provider: "e2b",
    async runCommand(cmd: string, opts?: { timeout?: number; background?: boolean }) {
      calls.push({ cmd, opts });
      return { exitCode: 0, stdout: sh(cmd) };
    },
  };
  try {
    await launchWriter(standardBox, dir, 15_000, "e2b");
    assert.equal(calls.length, 1);
    assert.equal(calls[0].cmd, launchWriterCmd(dir));
    assert.deepEqual(calls[0].opts, { timeout: 15_000 });
    await sleep(1_500);
    assert.match(sh(writerAliveCmd(dir)), /writer=alive/);
    await launchWriter(standardBox, dir, 15_000, "e2b");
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

    sh(`kill $(cat ${dir}/${CHAIN_FILE}.lock/pid) 2>/dev/null || true`);
    await sleep(200);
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
      await launchWriter(standardBox, dir, 15_000, "e2b");
      await sleep(2_500);
      assert.match(sh(writerAliveCmd(dir)), /writer=alive/);
      const after = readFileSync(path.join(dir, CHAIN_FILE), "utf8").split(
        "\n",
      ).length;
      assert.ok(after > before, "relaunched writer took over the stale lock");
    } finally {
      sh(`kill ${decoy} 2>/dev/null || true`);
    }
  } finally {
    sh(`kill $(cat ${dir}/${CHAIN_FILE}.lock/pid) 2>/dev/null || true`);
    rmSync(dir, { recursive: true, force: true });
  }
}

async function testDetachedLaunch(provider: "amber" | "tangle") {
  const dir = mkdtempSync(path.join(tmpdir(), `soak-${provider}-`));
  writeFileSync(path.join(dir, WRITER_SCRIPT), WRITER_SCRIPT_BODY);
  const detachedPids: number[] = [];
  let detachedCalls = 0;
  const epochStartedAt = Date.now() - 60_000;
  const epoch = { epochStartedAt: new Date(epochStartedAt).toISOString(), writerRestarts: 0 };
  const jobs = new Map<string, string>();
  const box = {
    provider,
    getInstance() {
      async function submit(job: {
        id: string; executable: string; args: string[]; cwd: string; deadlineAt: number;
        restart: { maxAttempts: number; afterInterruption: boolean; exitCodes: number[] };
      }): Promise<unknown> {
        assert.equal(provider, "tangle");
        const payload = JSON.stringify(job);
        if (jobs.has(job.id)) {
          assert.equal(jobs.get(job.id), payload, "retry must join the same native job");
          return;
        }
        jobs.set(job.id, payload);
        assert.equal(job.deadlineAt, epochStartedAt + EPOCH, "relaunch uses the original box deadline");
        assert.equal(job.restart.maxAttempts, 1);
        assert.equal(job.restart.afterInterruption, false);
        assert.deepEqual(job.restart.exitCodes, []);
        assert.equal(job.cwd, dir);
        assert.equal(job.executable, "/bin/sh");
        assert.deepEqual(job.args, ["-c", detachedWriterCmd(dir)]);
        return box.runCommand(job.args[1], { background: true });
      }
      return { process: { jobs: { submit } } };
    },
    async runCommand(cmd: string, opts?: { timeout?: number; background?: boolean }) {
      if (opts?.background) {
        detachedCalls++;
        assert.equal(cmd, detachedWriterCmd(dir));
        assert.equal(opts.timeout, undefined, "detached soak writer must have no lifetime cap");
        const child = spawn("sh", ["-c", cmd], { detached: true, stdio: "ignore" });
        await once(child, "spawn");
        if (child.pid) detachedPids.push(child.pid);
        child.unref();
        return { exitCode: 0, stdout: "" };
      }
      // Simulate foreground cleanup on return: any
      // child left in the foreground command's process group is reaped.
      const fg = spawn("sh", ["-c", cmd], { detached: true, stdio: ["ignore", "pipe", "pipe"] });
      let stdout = "";
      fg.stdout.on("data", (d: Buffer) => { stdout += d.toString("utf8"); });
      const [code] = (await once(fg, "close")) as [number | null];
      if (fg.pid) {
        try { process.kill(-fg.pid, "SIGKILL"); } catch {}
      }
      return { exitCode: code ?? 1, stdout };
    },
  };

  try {
    // Initial launch from the task's provider name.
    await launchWriter({ ...box, provider: undefined }, dir, 15_000, provider, epoch);
    assert.equal(detachedCalls, 1);
    await sleep(1_500);
    assert.match((await box.runCommand(writerAliveCmd(dir))).stdout, /writer=alive/);

    // Duplicate launch from the handle's provider must keep one writer.
    await launchWriter(box, dir, 15_000, undefined, epoch);
    assert.equal(detachedCalls, provider === "tangle" ? 1 : 2);
    await sleep(2_500);
    const writers = sh(
      `ps -eo args | grep -c '[s]oak-writer.sh ${dir}' || true`,
    ).trim();
    assert.equal(writers, "1", `exactly one detached ${provider} writer process`);
    const chain = readFileSync(path.join(dir, CHAIN_FILE), "utf8");
    const v = verifyTail(chain, 0, SEED_HASH, 0);
    assert.ok(v.newLines >= 3, `${provider} detached chain grew (${v.newLines})`);
    assert.equal(v.badLines, 0, `${provider} detached chain has no bad links`);

    // 3. Writer-dead restart (`writer-check` step) relaunches via background: true and resumes chain.
    sh(`kill -9 $(cat ${dir}/${CHAIN_FILE}.lock/pid) 2>/dev/null || true`);
    await sleep(200);
    assert.match((await box.runCommand(writerAliveCmd(dir))).stdout, /writer=dead/);
    const beforeLines = v.newLines;
    epoch.writerRestarts++;
    await launchWriter(box, dir, 15_000, provider, epoch);
    assert.equal(detachedCalls, provider === "tangle" ? 2 : 3);
    assert.equal(jobs.size, provider === "tangle" ? 2 : 0);
    await sleep(2_500);
    assert.match((await box.runCommand(writerAliveCmd(dir))).stdout, /writer=alive/);
    const resumedChain = readFileSync(path.join(dir, CHAIN_FILE), "utf8");
    const v2 = verifyTail(resumedChain, 0, SEED_HASH, 0);
    assert.ok(v2.newLines > beforeLines, `relaunched ${provider} writer advanced chain (${beforeLines} -> ${v2.newLines})`);
    assert.equal(v2.badLines, 0, `relaunched ${provider} chain remains valid`);
  } finally {
    sh(`kill -9 $(cat ${dir}/${CHAIN_FILE}.lock/pid) 2>/dev/null || true`);
    for (const pid of detachedPids) {
      try { process.kill(pid, "SIGKILL"); } catch {}
    }
    rmSync(dir, { recursive: true, force: true });
  }
}

async function main() {
  await testStandardLaunch();
  await testDetachedLaunch("amber");
  await testDetachedLaunch("tangle");
  console.log("sandbox-soak tests passed");
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
