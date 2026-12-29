import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { TaskContext } from '@benchsdk/runner';
import { task } from './dax.bench.js';
import { recordsToDaxResults } from './dax-legacy-results.js';
import type { ProviderConfig } from './types.js';

const PHASES = { prepare: 90, cache_clear: 2, bun_download: 3, bun_unpack: 7, clone: 20, install: 200, typecheck: 400 };
const PHASE_SUM = 722;
/** Stands in for du, workspace cleanup and transport: time inside the command but in no phase. */
const COMMAND_MS = 40;

function run(stdout: string, exitCode: number) {
  const measured: Record<string, unknown> = {};
  const ctx = {
    participant: {
      name: 'fixture', requiredEnvVars: [],
      createCompute: () => ({ sandbox: { create: async () => ({
        runCommand: async () => {
          await new Promise((resolve) => setTimeout(resolve, COMMAND_MS));
          return { exitCode, stdout, stderr: '' };
        },
        destroy: async () => {},
      }) } }),
    },
    taskIndex: 0,
    step: async (_name: string, fn: () => unknown) => fn(),
    measure: (values: Record<string, unknown>) => { Object.assign(measured, values); },
    log: () => {},
  } as unknown as TaskContext<ProviderConfig>;
  return { result: Promise.resolve(task(ctx)), measured };
}

const phaseLines = (names: string[]) => names.map((n) => `BENCH_PHASE\t${n}\t${PHASES[n as keyof typeof PHASES]}`);

test('a completed build is timed by its phases, with the wall clock kept separately', async () => {
  const stdout = [...phaseLines(Object.keys(PHASES)), 'BENCH_DONE\tabc123', 'BENCH_PHASE\ttotal\t99999'].join('\n');
  const { result, measured } = run(stdout, 0);
  const { data, latencyMs } = (await result) as { data: Record<string, number>; latencyMs: number };
  assert.equal(data.totalMs, PHASE_SUM);
  assert.equal(latencyMs, PHASE_SUM);
  assert.equal(measured.totalMs, PHASE_SUM);
  assert.ok(data.wallMs >= COMMAND_MS - 5 && data.wallMs < PHASE_SUM, `wallMs was ${data.wallMs}`);
  assert.equal(measured.wallMs, data.wallMs);

  const [legacy] = recordsToDaxResults([
    { participant: 'fixture', records: [{ taskIndex: 0, status: 'success', data }] },
  ] as unknown as Parameters<typeof recordsToDaxResults>[0]);
  assert.equal(legacy.summary.totalMs.median, PHASE_SUM);
  assert.equal(legacy.iterations[0].wallMs, data.wallMs);
});

test('a failed build reports the wall clock, not a partial phase sum', async () => {
  const stdout = [...phaseLines(['prepare', 'cache_clear']), 'BENCH_FAIL\tcache_clear'].join('\n');
  await assert.rejects(run(stdout, 1).result, (error: { code?: string; data?: Record<string, number> }) => {
    assert.equal(error.code, 'dax_failed');
    assert.equal(error.data!.totalMs, error.data!.wallMs);
    assert.equal(error.data!.phasesCompleted, 1);
    return true;
  });
});
