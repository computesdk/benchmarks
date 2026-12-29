import assert from 'node:assert/strict';
import { test } from 'node:test';
import { score, scoringConfigToSpec } from '@benchsdk/runner';
import { recordsToSandboxResults } from './legacy-results.js';
import { config } from './tti.bench.js';

// 100 iterations of 10, 20, ... 1000 ms, so the Nth percentile is N * 10.
const records = Array.from({ length: 100 }, (_, i) => ({
  taskIndex: i, status: 'success', data: { ttiMs: (i + 1) * 10 },
}));

test('burst TTI percentiles cover every successful iteration', () => {
  const spec = scoringConfigToSpec(config.scoring!);
  const [row] = score({ participants: [{ participant: 'fixture', records }] } as unknown as Parameters<typeof score>[0], spec);
  const { median, p95, p99 } = row.metrics[0];
  assert.deepEqual({ median, p95, p99 }, { median: 505, p95: 950, p99: 990 });

  const [legacy] = recordsToSandboxResults(
    [{ participant: 'fixture', records }] as unknown as Parameters<typeof recordsToSandboxResults>[0],
  );
  assert.deepEqual(legacy.summary.ttiMs, { median: 505, p95: 950, p99: 990 });
});
