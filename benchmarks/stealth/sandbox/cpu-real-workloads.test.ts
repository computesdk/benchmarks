import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import type { TaskResultRecord } from '@benchsdk/client';
import { runtimeRecordScore } from './performance-runtime-scoring.js';
import { MARKET_SIZE_NAMES } from './sizes.js';
import {
  BENCH_SCRIPT_PATH,
  benchOutputComplete,
  buildLaunchCommand,
  buildRetryCommand,
  bundleArchForMachine,
  computeCompositeScores,
  computeExpectedParallelWorkers,
  computeRemainingRunTimeoutMs,
  computeWorkloadStats,
  config,
  evaluateParsedOutput,
  EXPECTED_ITERATIONS,
  EXPECTED_ZSTD_CORPUS_BYTES,
  EXPECTED_ZSTD_LEVEL,
  EXPECTED_ZSTD_OUT_BYTES,
  loadBundleManifest,
  mergeBenchOutput,
  parseBenchOutput,
  REFERENCE_MS,
  SANDBOX_CREATE_TIMEOUT_MS,
  SANDBOX_RUN_TIMEOUT_MS,
  SANDBOX_TOTAL_TIMEOUT_MS,
  WORKLOAD_NAMES,
  WORKLOAD_TIMEOUT_SEC,
  type WorkloadName,
} from './cpu-real-workloads.bench.js';

const manifest = loadBundleManifest();

function near(actual: number, expected: number, eps = 1e-9): void {
  assert.ok(Math.abs(actual - expected) < eps, `expected ${actual} ≈ ${expected} (diff=${Math.abs(actual - expected)})`);
}

function buildValidBenchOutput(
  samplesByWorkload: Partial<Record<WorkloadName, number[]>> = {},
  metaOverrides: Record<string, string> = {},
): string {
  const arch = metaOverrides.architecture ?? 'x86_64';
  const bundleArch = bundleArchForMachine(arch) ?? 'linux-x64';
  const meta: Record<string, string> = {
    cpu_model: 'Generic Virtual CPU',
    architecture: arch,
    kernel: 'Linux 6.12.0',
    nproc_raw: '16',
    cgroup_cpus: '2',
    usable_cpus: '2',
    logical_cpus: '2',
    tier_vcpus: '2',
    parallel_workers: '2',
    memory_kib: '4194304',
    iterations: String(EXPECTED_ITERATIONS),
    workload_timeout_sec: String(WORKLOAD_TIMEOUT_SEC),
    bundle_tag: manifest.tag,
    bundle_arch: bundleArch,
    bundle_sha256: manifest.bundles[bundleArch].sha256,
    bundle_download_ms: '1800',
    bundle_extract_ms: '3100',
    setup_ms: '5200',
    zstd_level: String(EXPECTED_ZSTD_LEVEL),
    zstd_corpus_bytes: String(EXPECTED_ZSTD_CORPUS_BYTES),
    zstd_out_bytes: String(EXPECTED_ZSTD_OUT_BYTES),
    timed_net_rx_bytes: '0',
    timed_net_tx_bytes: '0',
    timed_net_bytes: '0',
    node_version: 'v22.23.5',
    uv_version: '0.13.10',
    python_version: '3.12.10',
    tsc_version: '5.9.3',
    vitest_version: '4.1.10',
    pytest_version: '8.3.5',
    ...metaOverrides,
  };
  const lines: string[] = [];
  for (const [k, v] of Object.entries(meta)) {
    lines.push(`BENCH_META\t${k}\t${v}`);
  }
  for (let i = 1; i <= EXPECTED_ITERATIONS; i++) {
    for (const w of WORKLOAD_NAMES) {
      const series = samplesByWorkload[w];
      const ms = series ? series[i - 1] : REFERENCE_MS[w];
      if (ms !== undefined) {
        lines.push(`BENCH_ITER\t${w}\t${i}\t${ms}`);
      }
    }
  }
  lines.push('BENCH_DONE');
  return lines.join('\n') + '\n';
}

function runBashHelper(snippet: string): { exitCode: number; stdout: string; stderr: string } {
  try {
    const stdout = execFileSync(
      'bash',
      ['-c', `BENCH_LIB_ONLY=1 source "${BENCH_SCRIPT_PATH}"; ${snippet}`],
      { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] },
    );
    return { exitCode: 0, stdout, stderr: '' };
  } catch (err: any) {
    return {
      exitCode: typeof err.status === 'number' ? err.status : 1,
      stdout: String(err.stdout ?? ''),
      stderr: String(err.stderr ?? ''),
    };
  }
}

test('bundle manifest matches script default SHA-256 checksums for both architectures', () => {
  const script = fs.readFileSync(BENCH_SCRIPT_PATH, 'utf8');
  for (const arch of ['linux-x64', 'linux-arm64'] as const) {
    const entry = manifest.bundles[arch];
    assert.match(entry.sha256, /^[0-9a-f]{64}$/, `${arch} sha256 must be 64 lowercase hex chars`);
    assert.equal(entry.filename, `${manifest.tag}-${arch}.tar.gz`);
    assert.ok(entry.sizeBytes > 0, `${arch} sizeBytes must be positive`);
  }
  assert.match(script, new RegExp(`DEFAULT_SHA256_X64="${manifest.bundles['linux-x64'].sha256}"`));
  assert.match(script, new RegExp(`DEFAULT_SHA256_ARM64="${manifest.bundles['linux-arm64'].sha256}"`));
});

test('parses valid structured output (including CRLF) and computes all workload stats, indices, and worker fields', () => {
  assert.equal(EXPECTED_ITERATIONS, 3);
  const output = buildValidBenchOutput({
    tsc_single: [3960, 4000, 4040],
    vitest_single: [19800, 20000, 20200],
    vitest_multi: [11900, 12000, 12100],
    pytest_single: [9900, 10000, 10100],
    pytest_multi: [5940, 6000, 6060],
    zstd_single: [9920, 10000, 10080],
    zstd_multi: [5160, 5200, 5240],
  }).replaceAll('\n', '\r\n');

  const parsed = parseBenchOutput(output);
  assert.equal(parsed.benchError, null);
  assert.equal(benchOutputComplete(parsed), true);

  const timing = evaluateParsedOutput(parsed, 140_000, 0, output, '', { expectedVcpus: 2, manifest });
  assert.equal(timing.done, true);
  assert.equal(timing.error, undefined);
  assert.equal(timing.vcpus, 2);
  assert.equal(timing.usableCpus, 2);
  assert.equal(timing.nprocRaw, 16);
  assert.equal(timing.cgroupCpus, 2);
  assert.equal(timing.tierVcpus, 2);
  assert.equal(timing.parallelWorkers, 2);
  assert.equal(timing.bundleTag, manifest.tag);
  assert.equal(timing.bundleArch, 'linux-x64');
  assert.equal(timing.bundleSha256, manifest.bundles['linux-x64'].sha256);
  assert.equal(timing.bundleDownloadMs, 1800);
  assert.equal(timing.bundleExtractMs, 3100);
  assert.equal(timing.workloadTimeoutSec, WORKLOAD_TIMEOUT_SEC);
  assert.equal(timing.memoryKiB, 4194304);
  assert.equal(timing.timedNetBytes, 0);
  assert.equal(timing.tscSingleMs, 4000);
  assert.equal(timing.workloads?.tsc_single.minMs, 3960);
  assert.equal(timing.workloads?.tsc_single.maxMs, 4040);
  assert.equal(timing.workloads?.tsc_single.spreadPct, 2);
  assert.equal(timing.maxSpreadPct, 2);
  near(timing.singleThreadIndex!, 100);
  near(timing.multiCoreIndex!, 100);
  near(timing.realCpuIndex!, 100);
  near(timing.vitestScaling!, 1.67, 0.01);
  near(timing.pytestScaling!, 1.67, 0.01);
  near(timing.zstdScaling!, 1.92, 0.01);

  // Also validates linux-arm64 bundle checksum and cgroup worker capping (tier=4, cgroup=2 -> workers=2).
  const armOut = buildValidBenchOutput({}, {
    architecture: 'aarch64',
    tier_vcpus: '4',
    cgroup_cpus: '2',
    parallel_workers: '2',
  });
  const armTiming = evaluateParsedOutput(parseBenchOutput(armOut), 150_000, 0, armOut, '', {
    expectedVcpus: 4,
    manifest,
  });
  assert.equal(armTiming.done, true);
  assert.equal(armTiming.bundleArch, 'linux-arm64');
  assert.equal(armTiming.parallelWorkers, 2);
  assert.equal(armTiming.cgroupCpus, 2);

  // Unlimited cgroup ('none') uses the tier's vCPU count even when nproc_raw is larger.
  const noCgOut = buildValidBenchOutput({}, {
    nproc_raw: '32',
    cgroup_cpus: 'none',
    usable_cpus: '32',
    logical_cpus: '32',
    tier_vcpus: '4',
    parallel_workers: '4',
  });
  const noCgTiming = evaluateParsedOutput(parseBenchOutput(noCgOut), 150_000, 0, noCgOut, '', {
    expectedVcpus: 4,
    manifest,
  });
  assert.equal(noCgTiming.done, true);
  assert.equal(noCgTiming.cgroupCpus, undefined);
  assert.equal(noCgTiming.parallelWorkers, 4);
});

test('results-file recovery merges missing stream lines and flags conflicts', () => {
  const full = buildValidBenchOutput();
  const lines = full.trim().split('\n');
  const truncatedStream = lines.slice(0, -4).join('\n') + '\n';
  const streamParsed = parseBenchOutput(truncatedStream);
  assert.equal(benchOutputComplete(streamParsed), false);

  const fileParsed = parseBenchOutput(full);
  const merged = mergeBenchOutput(streamParsed, fileParsed);
  assert.equal(merged.benchError, null);
  assert.equal(benchOutputComplete(merged), true);

  const tampered = full.replace(`BENCH_ITER\ttsc_single\t1\t${REFERENCE_MS.tsc_single}`, 'BENCH_ITER\ttsc_single\t1\t9999');
  const conflictMerged = mergeBenchOutput(parseBenchOutput(full), parseBenchOutput(tampered));
  assert.match(conflictMerged.benchError ?? '', /conflicting BENCH_ITER/);
});

test('rejects tampered bundle checksums, wrong parallel worker count, timeouts, and missing workloads with zero partial scores', () => {
  // 1. Missing a single iteration of one workload
  const missingIterOut = buildValidBenchOutput({
    zstd_multi: [5200, 5200], // only 2 of 3 iterations
  });
  const missingResult = evaluateParsedOutput(parseBenchOutput(missingIterOut), 120_000, 0, missingIterOut, '', {
    expectedVcpus: 2,
    manifest,
  });
  assert.equal(missingResult.done, false);
  assert.match(missingResult.error ?? '', /incomplete benchmark output/);
  assert.equal(missingResult.realCpuIndex, undefined);

  // 2. Per-workload timeout emitted on stderr
  const timeoutResult = evaluateParsedOutput(
    parseBenchOutput('BENCH_META\tusable_cpus\t1\nBENCH_META\tparallel_workers\t1\n'),
    125_000,
    1,
    '',
    `BENCH_ERROR\tvitest_single\titer_1_timeout_after_${WORKLOAD_TIMEOUT_SEC}s\n`,
    { expectedVcpus: 1, manifest },
  );
  assert.equal(timeoutResult.done, false);
  assert.match(timeoutResult.error ?? '', /vitest_single: iter_1_timeout_after_/);
  assert.equal(timeoutResult.realCpuIndex, undefined);

  // 3. Tampered bundle SHA-256 rejected
  const badShaOut = buildValidBenchOutput({}, {
    bundle_sha256: '0'.repeat(64),
  });
  const badShaRes = evaluateParsedOutput(parseBenchOutput(badShaOut), 120_000, 0, badShaOut, '', {
    expectedVcpus: 2,
    manifest,
  });
  assert.equal(badShaRes.done, false);
  assert.match(badShaRes.error ?? '', /unexpected bundle_sha256/);
  assert.equal(badShaRes.realCpuIndex, undefined);

  // 4. Cross-architecture SHA-256 mismatch rejected
  const crossArchOut = buildValidBenchOutput({}, {
    architecture: 'x86_64',
    bundle_arch: 'linux-x64',
    bundle_sha256: manifest.bundles['linux-arm64'].sha256,
  });
  const crossArchRes = evaluateParsedOutput(parseBenchOutput(crossArchOut), 120_000, 0, crossArchOut, '', {
    expectedVcpus: 2,
    manifest,
  });
  assert.equal(crossArchRes.done, false);
  assert.match(crossArchRes.error ?? '', /unexpected bundle_sha256/);

  // 5. Parallel worker count ignoring cgroup cap rejected
  const badWorkersOut = buildValidBenchOutput({}, {
    tier_vcpus: '4',
    cgroup_cpus: '2',
    parallel_workers: '4',
  });
  const badWorkersRes = evaluateParsedOutput(parseBenchOutput(badWorkersOut), 120_000, 0, badWorkersOut, '', {
    expectedVcpus: 4,
    manifest,
  });
  assert.equal(badWorkersRes.done, false);
  assert.match(badWorkersRes.error ?? '', /unexpected parallel_workers metadata/);
  assert.equal(badWorkersRes.realCpuIndex, undefined);

  // 6. Parallel worker count leaking host cores (> tier vCPUs) rejected
  const hostLeakOut = buildValidBenchOutput({}, {
    nproc_raw: '32',
    cgroup_cpus: 'none',
    tier_vcpus: '2',
    parallel_workers: '32',
  });
  const hostLeakRes = evaluateParsedOutput(parseBenchOutput(hostLeakOut), 120_000, 0, hostLeakOut, '', {
    expectedVcpus: 2,
    manifest,
  });
  assert.equal(hostLeakRes.done, false);
  assert.match(hostLeakRes.error ?? '', /unexpected parallel_workers metadata/);

  // 7. Shortened iteration count override rejected
  const shortIter = buildValidBenchOutput({}, { iterations: '1' });
  const shortRes = evaluateParsedOutput(parseBenchOutput(shortIter), 40_000, 0, shortIter, '', {
    expectedVcpus: 2,
    manifest,
  });
  assert.equal(shortRes.done, false);
  assert.match(shortRes.error ?? '', /unexpected iteration count/);

  // 8. Altered per-workload timeout override rejected
  const badTimeout = buildValidBenchOutput({}, { workload_timeout_sec: '9999' });
  const badTimeoutRes = evaluateParsedOutput(parseBenchOutput(badTimeout), 120_000, 0, badTimeout, '', {
    expectedVcpus: 2,
    manifest,
  });
  assert.equal(badTimeoutRes.done, false);
  assert.match(badTimeoutRes.error ?? '', /unexpected workload timeout/);

  // 9. Tampered zstd output byte count rejected
  const badZstd = buildValidBenchOutput({}, { zstd_out_bytes: '12345' });
  const badZstdRes = evaluateParsedOutput(parseBenchOutput(badZstd), 120_000, 0, badZstd, '', {
    expectedVcpus: 2,
    manifest,
  });
  assert.equal(badZstdRes.done, false);
  assert.match(badZstdRes.error ?? '', /unexpected zstd verification metadata/);
});

test('bash helpers detect cgroup v2/v1 CPU limits across nested hierarchies, cap workers, and enforce timeouts', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'cpu-rw-cg-test-'));
  try {
    // cgroup v2 nested hierarchy: parent has 400000/100000 (4), child has 200000/100000 (2) -> 2
    const v2 = path.join(tmp, 'v2');
    fs.mkdirSync(path.join(v2, 'pod', 'container'), { recursive: true });
    fs.writeFileSync(path.join(v2, 'cgroup.controllers'), 'cpu memory\n');
    fs.writeFileSync(path.join(v2, 'cpu.max'), 'max 100000\n');
    fs.writeFileSync(path.join(v2, 'pod', 'cpu.max'), '400000 100000\n');
    fs.writeFileSync(path.join(v2, 'pod', 'container', 'cpu.max'), '200000 100000\n');
    const v2Proc = path.join(tmp, 'v2.proc');
    fs.writeFileSync(v2Proc, '0::/pod/container\n');
    assert.equal(runBashHelper(`detect_cgroup_cpus "${v2}" "${v2Proc}"`).stdout, '2');

    // cgroup v2 parent tighter than child: parent=1, child=max -> 1
    fs.writeFileSync(path.join(v2, 'pod', 'cpu.max'), '50000 100000\n'); // 0.5 CPU rounds up to 1
    fs.writeFileSync(path.join(v2, 'pod', 'container', 'cpu.max'), 'max 100000\n');
    assert.equal(runBashHelper(`detect_cgroup_cpus "${v2}" "${v2Proc}"`).stdout, '1');

    // cgroup v2 unlimited everywhere -> empty string
    fs.writeFileSync(path.join(v2, 'pod', 'cpu.max'), 'max 100000\n');
    assert.equal(runBashHelper(`detect_cgroup_cpus "${v2}" "${v2Proc}"`).stdout, '');

    // cgroup v1 cfs_quota_us / cfs_period_us hierarchy
    const v1 = path.join(tmp, 'v1');
    fs.mkdirSync(path.join(v1, 'cpu', 'sandbox'), { recursive: true });
    fs.writeFileSync(path.join(v1, 'cpu', 'cpu.cfs_quota_us'), '-1\n');
    fs.writeFileSync(path.join(v1, 'cpu', 'cpu.cfs_period_us'), '100000\n');
    fs.writeFileSync(path.join(v1, 'cpu', 'sandbox', 'cpu.cfs_quota_us'), '300000\n');
    fs.writeFileSync(path.join(v1, 'cpu', 'sandbox', 'cpu.cfs_period_us'), '100000\n');
    const v1Proc = path.join(tmp, 'v1.proc');
    fs.writeFileSync(v1Proc, '4:cpu,cpuacct:/sandbox\n');
    assert.equal(runBashHelper(`detect_cgroup_cpus "${v1}" "${v1Proc}"`).stdout, '3');

    // cgroup v1 unlimited (-1) -> empty string
    fs.writeFileSync(path.join(v1, 'cpu', 'sandbox', 'cpu.cfs_quota_us'), '-1\n');
    assert.equal(runBashHelper(`detect_cgroup_cpus "${v1}" "${v1Proc}"`).stdout, '');

    // compute_parallel_workers matches TypeScript computeExpectedParallelWorkers
    for (const [tier, cg, expected] of [
      [1, '', 1],
      [2, '', 2],
      [4, '2', 2],
      [4, '8', 4],
      [8, '1', 1],
      [8, '8', 8],
    ] as const) {
      assert.equal(
        runBashHelper(`compute_parallel_workers ${tier} "${cg}"`).stdout,
        String(expected),
      );
      assert.equal(
        computeExpectedParallelWorkers(tier, cg === '' ? undefined : Number(cg)),
        expected,
      );
    }

    // run_with_timeout returns 124 on a slow command and 0 on a fast command
    assert.equal(runBashHelper('run_with_timeout 5 true').exitCode, 0);
    assert.equal(runBashHelper('run_with_timeout 1 sleep 10').exitCode, 124);

    // acquire_bench_lock rejects concurrent invocations without touching existing state
    const lockFile = path.join(tmp, 'bench.lock');
    const lockRes = runBashHelper(
      `acquire_bench_lock "${lockFile}" && ! bash -c 'BENCH_LIB_ONLY=1 source "${BENCH_SCRIPT_PATH}"; acquire_bench_lock "${lockFile}"'`,
    );
    assert.equal(lockRes.exitCode, 0);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('buildLaunchCommand prefers filesystem.writeFile and falls back to heredoc safely', async () => {
  const written = new Map<string, string>();
  const envVars = { BENCH_TIER_VCPUS: '4', BENCH_BUNDLE_BASE_URL: 'https://example.com/r' };

  const fsCmd = await buildLaunchCommand(
    {
      filesystem: {
        writeFile: async (p, c) => {
          written.set(p, c);
        },
      },
    },
    '#!/usr/bin/env bash\necho ok\n',
    envVars,
  );
  assert.equal(written.get('/tmp/cpu-real-workloads.sh'), '#!/usr/bin/env bash\necho ok\n');
  assert.ok(!fsCmd.includes('<<'));
  assert.match(fsCmd, /BENCH_TIER_VCPUS='4'/);
  assert.match(fsCmd, /bash \/tmp\/cpu-real-workloads\.sh/);

  const fallbackCmd = await buildLaunchCommand(
    {
      filesystem: {
        writeFile: async () => {
          throw new Error('fs api disabled');
        },
      },
    },
    '#!/usr/bin/env bash\necho ok\n',
    envVars,
  );
  assert.match(fallbackCmd, /^cat > \/tmp\/cpu-real-workloads\.sh <<'__CPU_REAL_WORKLOADS_HEREDOC_/);
  assert.match(fallbackCmd, /echo ok/);
});

test('computeWorkloadStats calculates median, min, max, p95, and spreadPct accurately', () => {
  const stats = computeWorkloadStats([1000, 1050, 1020]);
  assert.equal(stats.minMs, 1000);
  assert.equal(stats.medianMs, 1020);
  assert.equal(stats.maxMs, 1050);
  // Sorted: [1000, 1020, 1050]; p95 index = 0.95 * 2 = 1.9 => 1020 + 0.9*(1050-1020) = 1047
  assert.equal(stats.p95Ms, 1047);
  // (1050 - 1000) / 1020 * 100 = 4.90196... -> 4.9
  assert.equal(stats.spreadPct, 4.9);

  assert.throws(() => computeWorkloadStats([]), /zero samples/);
  assert.throws(() => computeWorkloadStats([1000, 0, 1000]), /nonpositive/);
  assert.throws(() => computeWorkloadStats([1000, NaN]), /nonpositive or nonfinite/);
});

test('computeCompositeScores applies exact 50/50 geometric mean across single-thread and parallel workloads', () => {
  const ref = computeCompositeScores({ ...REFERENCE_MS });
  near(ref.singleThreadIndex, 100);
  near(ref.multiCoreIndex, 100);
  near(ref.realCpuIndex, 100);

  const twiceAsFast = Object.fromEntries(
    WORKLOAD_NAMES.map((k) => [k, REFERENCE_MS[k] / 2]),
  ) as Record<WorkloadName, number>;
  const fastScores = computeCompositeScores(twiceAsFast);
  near(fastScores.singleThreadIndex, 200);
  near(fastScores.multiCoreIndex, 200);
  near(fastScores.realCpuIndex, 200);

  const stOnlyFast: Record<WorkloadName, number> = {
    ...REFERENCE_MS,
    tsc_single: REFERENCE_MS.tsc_single / 4,
    vitest_single: REFERENCE_MS.vitest_single / 4,
    pytest_single: REFERENCE_MS.pytest_single / 4,
    zstd_single: REFERENCE_MS.zstd_single / 4,
  };
  const asymmetric = computeCompositeScores(stOnlyFast);
  near(asymmetric.singleThreadIndex, 400);
  near(asymmetric.multiCoreIndex, 100);
  near(asymmetric.realCpuIndex, 200);
});

test('declarative config covers all 4 market size tiers, fits worst-case CI budget, and continuousScoring works end-to-end', () => {
  assert.deepEqual(
    config.phases?.map((p) => p.name),
    MARKET_SIZE_NAMES,
  );
  // Worst-case 4 tiers × 3 rounds fits inside the 90-minute workflow job limit
  // across create + run + destroy.
  assert.ok(SANDBOX_CREATE_TIMEOUT_MS <= 120_000);
  assert.ok(MARKET_SIZE_NAMES.length * 3 * SANDBOX_TOTAL_TIMEOUT_MS < 90 * 60 * 1000);
  assert.equal(computeRemainingRunTimeoutMs(SANDBOX_CREATE_TIMEOUT_MS, 15_000), 300_000);
  assert.equal(computeRemainingRunTimeoutMs(5_000, 15_000), 415_000);
  assert.equal(
    SANDBOX_CREATE_TIMEOUT_MS + computeRemainingRunTimeoutMs(SANDBOX_CREATE_TIMEOUT_MS, 15_000) + 15_000,
    SANDBOX_TOTAL_TIMEOUT_MS,
  );
  const retryCmd = buildRetryCommand('bash /tmp/cpu-real-workloads.sh');
  assert.ok(!retryCmd.includes('pkill'));
  assert.match(retryCmd, /\/tmp\/cpu-real-workloads\.pid/);
  assert.match(retryCmd, /bash \/tmp\/cpu-real-workloads\.sh$/);

  const scoring = config.scoring!;
  assert.equal((scoring as { precision?: string }).precision, 'full');
  assert.equal(scoring.groupBy, 'phase');

  const weightSum = scoring.metrics.reduce(
    (sum, m) => sum + m.weights.median + m.weights.p95 + m.weights.p99,
    0,
  );
  near(weightSum, 1);

  const stMetric = scoring.metrics.find((m) => m.key === 'singleThreadIndex')!;
  const mcMetric = scoring.metrics.find((m) => m.key === 'multiCoreIndex')!;
  assert.deepEqual((stMetric as typeof stMetric & { transform?: unknown }).transform, {
    kind: 'reciprocal',
    reference: 100,
  });
  assert.deepEqual((mcMetric as typeof mcMetric & { transform?: unknown }).transform, {
    kind: 'reciprocal',
    reference: 100,
  });

  const makeRecord = (data: Record<string, unknown>, status = 'success') =>
    ({ taskIndex: 0, status, data }) as TaskResultRecord;

  const refScore = runtimeRecordScore(
    [makeRecord({ done: true, singleThreadIndex: 100, multiCoreIndex: 100 })],
    scoring,
  )!.compositeScore;
  near(refScore, 50);

  const score200 = runtimeRecordScore(
    [makeRecord({ done: true, singleThreadIndex: 200, multiCoreIndex: 200 })],
    scoring,
  )!.compositeScore;
  const score400 = runtimeRecordScore(
    [makeRecord({ done: true, singleThreadIndex: 400, multiCoreIndex: 400 })],
    scoring,
  )!.compositeScore;
  const score5 = runtimeRecordScore(
    [makeRecord({ done: true, singleThreadIndex: 5, multiCoreIndex: 5 })],
    scoring,
  )!.compositeScore;
  assert.ok(score400 > score200 && score200 > refScore && refScore > score5 && score5 > 0);

  assert.equal(
    runtimeRecordScore(
      [makeRecord({ done: false, singleThreadIndex: 200, multiCoreIndex: 200 })],
      scoring,
    )!.compositeScore,
    0,
  );
  assert.equal(runtimeRecordScore([makeRecord({}, 'error')], scoring)!.compositeScore, 0);
});

test('buildRetryCommand via sh -c does not self-kill and terminates prior process group', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cpu-rw-retry-'));
  const pidFile = path.join(tmpDir, 'cpu-real-workloads.pid');
  const lockFile = path.join(tmpDir, 'cpu-real-workloads.lock');
  try {
    // 1. Even when the retry shell cmdline literally contains
    //    `cpu-real-workloads.sh`, invoking via `sh -c` must not self-kill.
    const selfCheckCmd = buildRetryCommand(
      'echo "RETRY_SELF_OK"; : /tmp/cpu-real-workloads.sh',
      pidFile,
      lockFile,
    );
    const selfOut = execFileSync('sh', ['-c', selfCheckCmd], { encoding: 'utf8' });
    assert.match(selfOut, /RETRY_SELF_OK/);

    // 2. Spawn a detached prior process + grandchild mimicking a timed-out
    //    cpu-real-workloads.sh run in its own process group, then verify
    //    buildRetryCommand kills the entire process group before running shellCmd.
    const prior = spawn(
      'bash',
      ['-c', 'sleep 30 & wait'],
      { detached: true, stdio: 'ignore' },
    );
    assert.ok(prior.pid && prior.pid > 1);
    fs.writeFileSync(pidFile, `${prior.pid} ${prior.pid}\n`);
    fs.writeFileSync(lockFile, `${prior.pid}\n`);

    const exitPromise = new Promise<number | null>((resolve) => {
      prior.once('exit', (code, signal) => resolve(signal ? 128 : code));
    });

    const retryAfterPrior = buildRetryCommand(
      'echo "PRIOR_KILLED_RETRY_OK"; : /tmp/cpu-real-workloads.sh',
      pidFile,
      lockFile,
    );
    const out = execFileSync('sh', ['-c', retryAfterPrior], { encoding: 'utf8' });
    assert.match(out, /PRIOR_KILLED_RETRY_OK/);
    const priorExit = await exitPromise;
    assert.notEqual(priorExit, 0);
    assert.equal(fs.existsSync(pidFile), false);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('run_with_timeout closes fd 9 for children and noclobber SIGTERM trap cleans up and exits 143', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cpu-rw-trap-'));
  const fdOutFile = path.join(tmpDir, 'fd9.txt');
  const lockFile = path.join(tmpDir, 'noclobber.lock');
  const pidFile = path.join(tmpDir, 'noclobber.pid');
  try {
    // 1. Verify run_with_timeout closes lock fd 9 in child processes.
    const fdScript = `
      BENCH_LIB_ONLY=1 source "${BENCH_SCRIPT_PATH}"
      exec 9>"${fdOutFile}"
      res=$(run_with_timeout 5 bash -c 'exec 2>/dev/null; printf leaked >&9 && echo OPEN || echo CLOSED')
      exec 9>&-
      printf 'FD9=%s\\n' "$res"
    `;
    const fdOut = execFileSync('bash', ['-c', fdScript], { encoding: 'utf8' });
    assert.match(fdOut, /FD9=CLOSED/);
    assert.equal(fs.readFileSync(fdOutFile, 'utf8'), '');

    // 2. Verify noclobber SIGTERM trap removes lock/pid files and exits 143
    //    instead of swallowing SIGTERM or returning 0.
    const noFlockDir = path.join(tmpDir, 'bin');
    fs.mkdirSync(noFlockDir);
    fs.writeFileSync(path.join(noFlockDir, 'flock'), '#!/bin/sh\nexit 127\n', { mode: 0o755 });
    const termScript = `
      flock() { return 127; }
      PATH_ORIG="$PATH"
      BENCH_LIB_ONLY=1 source "${BENCH_SCRIPT_PATH}"
      # Shadow external flock lookup cleanly using a helper command check override
      command() {
        if [ "$1" = "-v" ] && [ "$2" = "flock" ]; then return 1; fi
        builtin command "$@"
      }
      acquire_bench_lock "${lockFile}" "${pidFile}"
      kill -TERM $$
      echo "SHOULD_NOT_REACH"
    `;
    let exitCode: number | null = null;
    let stdout = '';
    try {
      stdout = execFileSync('bash', ['-c', termScript], { encoding: 'utf8' });
    } catch (err) {
      const e = err as { status?: number | null; stdout?: string | Buffer };
      exitCode = e.status ?? null;
      stdout = typeof e.stdout === 'string' ? e.stdout : (e.stdout?.toString('utf8') ?? '');
    }
    assert.equal(exitCode, 143);
    assert.doesNotMatch(stdout, /SHOULD_NOT_REACH/);
    assert.equal(fs.existsSync(lockFile), false);
    assert.equal(fs.existsSync(pidFile), false);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('read_pgid resolves PGID cleanly and buildRetryCommand terminates active timeout child pidfile', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cpu-rw-child-'));
  const pidFile = path.join(tmpDir, 'cpu-real-workloads.pid');
  const childPidFile = `${pidFile}.child`;
  const lockFile = path.join(tmpDir, 'cpu-real-workloads.lock');
  try {
    // 1. read_pgid returns numeric PGID for current shell.
    const pgidOut = execFileSync(
      'bash',
      ['-c', `BENCH_LIB_ONLY=1 source "${BENCH_SCRIPT_PATH}"; read_pgid "$$"`],
      { encoding: 'utf8' },
    ).trim();
    assert.match(pgidOut, /^[0-9]+$/);

    // 2. Active child workload tracked in <pidFile>.child in its own process group
    //    must also be terminated and cleaned up by buildRetryCommand.
    const child = spawn('bash', ['-c', 'sleep 30 & wait'], { detached: true, stdio: 'ignore' });
    assert.ok(child.pid && child.pid > 1);
    fs.writeFileSync(pidFile, `999999 \n`);
    fs.writeFileSync(childPidFile, `${child.pid}\n`);

    const childExit = new Promise<number | null>((resolve) => {
      child.once('exit', (code, signal) => resolve(signal ? 128 : code));
    });

    const cmd = buildRetryCommand('echo "CHILD_KILLED_OK"', pidFile, lockFile);
    const out = execFileSync('sh', ['-c', cmd], { encoding: 'utf8' });
    assert.match(out, /CHILD_KILLED_OK/);
    assert.notEqual(await childExit, 0);
    assert.equal(fs.existsSync(pidFile), false);
    assert.equal(fs.existsSync(childPidFile), false);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
