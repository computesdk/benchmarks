import assert from 'node:assert/strict';
import test from 'node:test';
import type { TaskContext } from '@benchsdk/runner';
import { task } from './volumes.bench.js';
import type { ProviderConfig } from './types.js';
import {
  STATE_SCORING_CANDIDATES,
  evaluateStateCandidate,
  stateCandidateUtility,
} from './state-scoring-candidate.js';
import {
  parseStateVolumeNs,
  stateVolumeDurationFields,
  stateVolumeMeasurements,
  stateVolumeRateFields,
} from './state-volume-metrics.js';

// Pure scoring fixtures and the real Volume task with a keyless mocked provider.
// No live provider requests or platform/filesystem writes.
const specs = Object.values(STATE_SCORING_CANDIDATES);
assert.equal(specs.length, 6);
for (const spec of specs) {
  const weight = spec.metrics.reduce((sum, m) => sum + m.weights.median + m.weights.p95 + m.weights.p99, 0);
  assert.ok(Math.abs(weight - 1) < 1e-12);
  assert.ok(spec.metrics.every((m) => m.reference > 0 && m.trim === 0.05));
}

const snapshot = STATE_SCORING_CANDIDATES['sandbox-snapshot-stealth'];
const volumes = STATE_SCORING_CANDIDATES['sandbox-volumes-stealth'];
function observation(spec = snapshot, multiplier = 1): { status: 'success'; data: Record<string, unknown> } {
  return {
    status: 'success',
    data: {
      ...spec.requireData,
      [spec.supportKey]: true,
      ...Object.fromEntries(spec.metrics.map((m) => [m.key, m.reference * multiplier])),
    },
  };
}
function close(actual: number | null, expected: number): void {
  assert.ok(actual !== null && Math.abs(actual - expected) < 1e-10, `${actual} != ${expected}`);
}

// Values beyond old ceilings retain their order; exactly equal work stays tied.
close(stateCandidateUtility(2_000, 1_000, false), 100 / 3);
close(stateCandidateUtility(3_000, 1_000, false), 25);
close(stateCandidateUtility(2_000, 1_000, true), 200 / 3);
close(stateCandidateUtility(3_000, 1_000, true), 75);
assert.ok(evaluateStateCandidate(snapshot, [observation(snapshot, 2)]).compositeScore! >
  evaluateStateCandidate(snapshot, [observation(snapshot, 3)]).compositeScore!);
assert.deepEqual(evaluateStateCandidate(snapshot, [observation()]), evaluateStateCandidate(snapshot, [observation()]));

// No observations, unsupported, failed verification and incomplete evidence are distinct.
const absent = evaluateStateCandidate(snapshot, []);
assert.equal(absent.outcome, 'missing');
assert.equal(absent.compositeScore, null);
assert.equal(absent.successRate, null);
const unsupported = observation();
unsupported.data.snapshotSupported = false;
unsupported.data.verifyPassed = false;
assert.equal(evaluateStateCandidate(snapshot, [unsupported]).outcome, 'unsupported');
assert.equal(evaluateStateCandidate(snapshot, [unsupported]).compositeScore, 0);
const failed = observation();
failed.data.verifyPassed = false;
assert.equal(evaluateStateCandidate(snapshot, [failed]).outcome, 'failed');
assert.equal(evaluateStateCandidate(snapshot, [failed]).compositeScore, 0);
assert.equal(evaluateStateCandidate(snapshot, [{ ...observation(), status: 'error' }]).compositeScore, 0);
// Contradictory support metadata cannot pass even with a stale verification flag.
assert.equal(evaluateStateCandidate(snapshot, [{ ...unsupported, data: { ...unsupported.data, verifyPassed: true } }]).compositeScore, 0);

for (const invalid of [undefined, null, NaN, Infinity, -1, '0']) {
  const incomplete = observation();
  incomplete.data.createMs = invalid;
  const result = evaluateStateCandidate(snapshot, [incomplete]);
  assert.equal(result.outcome, 'incomplete');
  assert.equal(result.compositeScore, null);
  assert.deepEqual(result.invalidMetrics, ['createMs']);
}
const zero = observation();
for (const key of Object.keys(zero.data)) if (typeof zero.data[key] === 'number') zero.data[key] = 0;
close(evaluateStateCandidate(snapshot, [zero]).compositeScore, 100);
close(stateCandidateUtility(0, 1_000, true), 0);
assert.equal(stateCandidateUtility(-1, 1_000, false), null);
assert.equal(stateCandidateUtility(undefined, 1_000, false), null);
assert.throws(() => stateCandidateUtility(1, 0, false), /reference/);
assert.throws(() => evaluateStateCandidate({ ...snapshot, metrics: [] }, []), /no metrics/);
assert.throws(() => evaluateStateCandidate({ ...snapshot, metrics: [snapshot.metrics[0], snapshot.metrics[0]] }, []), /duplicate metric/);
assert.throws(() => evaluateStateCandidate({ ...snapshot, metrics: snapshot.metrics.map((m) => ({ ...m, trim: 0.5 })) }, []), /invalid trim/);
assert.throws(() => evaluateStateCandidate({ ...snapshot, metrics: snapshot.metrics.map((m) => ({ ...m, weights: { median: 0, p95: 0, p99: 0 } })) }, []), /sum to one/);

// Reliability multiplies the score, and failed verification samples cannot skew speed.
const failureWithFastSamples = { ...zero, data: { ...zero.data, verifyPassed: false } };
close(evaluateStateCandidate(snapshot, [observation(), failureWithFastSamples]).compositeScore, 25);
close(evaluateStateCandidate(snapshot, [observation(), failureWithFastSamples]).successRate, 0.5);
// Percentiles come from raw samples BEFORE nonlinear utility (even-N median is material).
const even = evaluateStateCandidate(snapshot, [observation(snapshot, 1), observation(snapshot, 2)]);
close(even.compositeScore, 40);
const trimmed = evaluateStateCandidate(snapshot, Array.from({ length: 20 }, (_, i) => observation(snapshot, i)));
close(trimmed.metrics.createMs.median, snapshot.metrics[0].reference * 9.5);
close(trimmed.metrics.createMs.p95, snapshot.metrics[0].reference * 18);
// Existing latency p95 weights remain on the slow tail in the volume proposal.
const tail = evaluateStateCandidate(volumes, [observation(volumes, 1), observation(volumes, 3)]);
close(tail.metrics.reattachRawMs.median, 120_000);
close(tail.metrics.reattachRawMs.p95, 180_000);
const tailExpected = volumes.metrics.reduce((sum, m) => {
  const median = m.higherIsBetter ? 200 / 3 : 100 / 3;
  const p95 = m.higherIsBetter ? 75 : 25;
  return sum + m.weights.median * median + (m.weights.p95 + m.weights.p99) * p95;
}, 0);
close(tail.compositeScore, tailExpected);
// Fidelity's informational capabilities do not become ranking dimensions.
const fidelity = STATE_SCORING_CANDIDATES['sandbox-fidelity-stealth'];
const fidelityRecord = observation(fidelity);
const fidelityWithInfo = { ...fidelityRecord, data: { ...fidelityRecord.data, checks: { tmpfs: false, package: 'untested', processAlive: false } } };
assert.deepEqual(evaluateStateCandidate(fidelity, [fidelityRecord]), evaluateStateCandidate(fidelity, [fidelityWithInfo]));

// Future volume records retain full measurements alongside identical v1 rounded fields.
assert.deepEqual(stateVolumeDurationFields('volumeCreateMs', 0.125), { volumeCreateMs: 0, volumeCreateRawMs: 0.125 });
assert.deepEqual(stateVolumeRateFields('seqReadMBps', 256, 3_000_000_000), { seqReadMBps: 85.3, seqReadRawMBps: 256 / 3 });
assert.equal(parseStateVolumeNs('output\nNS=12345\n'), 12345);
for (const output of ['', 'NS=0', 'NS=-1', 'NS=Infinity', 'NS=9007199254740992']) {
  assert.throws(() => parseStateVolumeNs(output));
}
assert.throws(() => stateVolumeRateFields('seqReadMBps', 256, 0));
assert.throws(() => stateVolumeDurationFields('verifyMs', NaN));
assert.throws(() => stateVolumeMeasurements({}), /missing or invalid/);
const legacyVolumeFields = {
  volumeCreateMs: 0, mountedReadyMs: 0, reattachMs: 0, verifyMs: 0,
  seqWriteMBps: 1.1, seqReadMBps: 2.2, smallFileOpsPerSec: 3.3,
};
assert.deepEqual(stateVolumeMeasurements(legacyVolumeFields), { latencyMs: 0, ...legacyVolumeFields });
console.log('state candidate and volume precision fixtures passed');

function volumeTaskFixture(failWrite = false) {
  const dataSteps = ['seq-write', 'seq-read', 'small-files', 'verify'];
  const requests: Array<{ step: string; timeout?: number }> = [];
  const created: string[] = [];
  const destroyed: string[] = [];
  const deletedVolumes: string[] = [];
  const manifest = 'a'.repeat(64);
  let activeStep = '';
  let marker = '';
  let measurements: Parameters<TaskContext<ProviderConfig>['measure']>[0] | undefined;
  const compute = {
    volume: {
      create: async ({ name }: { name: string }) => ({ id: 'fixture-volume', name }),
      delete: async (id: string) => { deletedVolumes.push(id); },
    },
    sandbox: {
      create: async () => {
        const sandboxId = `fixture-sandbox-${created.length}`;
        created.push(sandboxId);
        return {
          sandboxId,
          runCommand: async (command: string, options?: { timeout?: number }) => {
            if (command.startsWith('rm -rf ')) return { exitCode: 0, stdout: '', stderr: '' };
            if (dataSteps.includes(activeStep)) {
              requests.push({ step: activeStep, timeout: options?.timeout });
              // Model a provider whose default deadline cannot finish a 40s operation.
              if ((options?.timeout ?? 30_000) < 40_000) {
                return { exitCode: 124, stdout: '', stderr: 'command deadline exceeded' };
              }
              if (activeStep === 'seq-write' && failWrite) {
                return { exitCode: 1, stdout: '', stderr: 'write rejected' };
              }
              return {
                exitCode: 0,
                stdout: activeStep === 'verify'
                  ? `${marker}x\n${manifest}\n100\n268435456\n`
                  : 'NS=40000000000\n',
                stderr: '',
              };
            }
            if (activeStep === 'mount-verify') {
              const written = command.match(/echo -n (bench-[a-z0-9]+) >/);
              if (written) marker = written[1];
              return { exitCode: 0, stdout: written ? marker : '', stderr: '' };
            }
            if (activeStep === 'posix-probes') {
              const probe = command.match(/echo "(append|rename|symlink|chmod|flock)=1"/);
              return { exitCode: 0, stdout: probe ? `${probe[1]}=1` : manifest, stderr: '' };
            }
            return { exitCode: 0, stdout: marker, stderr: '' };
          },
          destroy: async () => { destroyed.push(sandboxId); },
        };
      },
    },
  };
  const ctx: TaskContext<ProviderConfig> = {
    participant: { name: 'daytona', requiredEnvVars: [], createCompute: () => compute },
    taskIndex: 0,
    step: (async (name: string, fn: () => unknown) => {
      activeStep = name;
      return fn();
    }) as TaskContext<ProviderConfig>['step'],
    measure: (values) => { measurements = values; },
    log: () => {},
  };
  return { ctx, requests, created, destroyed, deletedVolumes, measurements: () => measurements };
}

test('volume data commands can exceed provider defaults without changing measured throughput', async () => {
  const fixture = volumeTaskFixture();
  const result = await task(fixture.ctx);
  assert.deepEqual(fixture.requests.map(({ step }) => step), ['seq-write', 'seq-read', 'small-files', 'verify']);
  for (const request of fixture.requests) {
    assert.ok(request.timeout && request.timeout >= 40_000, `${request.step} needs a command budget`);
    assert.ok(request.timeout + 5_000 < 300_000, `${request.step} must leave transport time inside the step budget`);
  }
  assert.equal(result?.data?.verifyPassed, 1);
  assert.equal(result?.data?.seqWriteRawMBps, 6.4);
  assert.equal(fixture.measurements()?.seqWriteMBps, 6.4);
  assert.equal(fixture.created.length, 3);
  assert.deepEqual([...fixture.destroyed].sort(), [...fixture.created].sort());
  assert.deepEqual(fixture.deletedVolumes, ['fixture-volume']);
});

test('a volume write failure still rejects and cleans up after receiving its command budget', async () => {
  const fixture = volumeTaskFixture(true);
  await assert.rejects(async () => task(fixture.ctx), /seq write failed: write rejected/);
  assert.equal(fixture.measurements(), undefined);
  assert.deepEqual(fixture.destroyed, fixture.created);
  assert.deepEqual(fixture.deletedVolumes, ['fixture-volume']);
});
