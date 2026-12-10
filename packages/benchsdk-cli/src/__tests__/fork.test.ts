// `bench fork`, `bench fork providers` and `bench fork run` against a
// recorded platform: the same v1 routes the dashboard's Fork button and
// "Run on Actions" sheet use, so the CLI forks and runs the same way.
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createCliHarness, stdoutJson, type CliHarness } from './harness.js';

let cli: CliHarness & { restore(): void };

beforeEach(() => {
  cli = createCliHarness();
});

afterEach(() => {
  cli.restore();
});

const SOURCE = { githubOwner: 'computesdk', repo: 'benchmarks', path: 'benchmarks/sandbox/dax.bench.ts', ref: 'master' };

function benchmark(slug: string) {
  return { id: `id-${slug}`, slug, name: 'DAX', organizationId: 'org-1', config: { upstream: { org: 'computesdk', slug: 'dax', source: SOURCE } } };
}

const OPTIONS = {
  benchmarkSlug: 'my-dax',
  source: { ...SOURCE, commit: 'c'.repeat(40) },
  unsupported: null,
  uploadKeyReady: false,
  actionsRepo: { id: null, fullName: 'computesdk/benchmark-forks' },
  providers: [
    { name: 'blaxel', requiredEnvVars: ['BL_API_KEY'], optionalEnvVars: [], missing: [], unsupported: null, ready: true },
    { name: 'modal', requiredEnvVars: ['MODAL_TOKEN_ID', 'MODAL_TOKEN_SECRET'], optionalEnvVars: [], missing: ['MODAL_TOKEN_SECRET'], unsupported: null, ready: false },
    { name: 'e2b', requiredEnvVars: ['E2B_API_KEY'], optionalEnvVars: [], missing: [], unsupported: 'Needs the "Build E2B DAX template" step', ready: false },
  ],
};

describe('bench fork', () => {
  it('forks through the platform fork route, keeping an existing slug’s settings', async () => {
    cli.routes['POST /benchmarks/~/computesdk/dax/fork'] = () => ({
      status: 201,
      body: { benchmark: benchmark('my-dax'), source: SOURCE, created: true },
    });
    const result = await cli.invoke(['fork', 'dax', '--as', 'my-dax']);
    expect(result.exitCode ?? 0).toBe(0);
    expect(cli.requests.map((r) => `${r.method} ${r.path}`)).toEqual(['POST /benchmarks/~/computesdk/dax/fork']);
    expect(cli.requests[0].body).toEqual({ slug: 'my-dax', replaceExisting: true });
    expect(result.stdout).toContain('bench fork run my-dax --provider <id>');
  });
});

describe('bench fork providers', () => {
  it('lists each provider with what it still needs, and how to run the ready ones', async () => {
    cli.routes['GET /benchmarks/my-dax/fork/providers'] = () => ({ body: OPTIONS });
    const result = await cli.invoke(['fork', 'providers', 'my-dax']);
    expect(result.exitCode ?? 0).toBe(0);
    expect(result.stdout).toContain('add to your vault: MODAL_TOKEN_SECRET');
    expect(result.stdout).toContain('unsupported: Needs the "Build E2B DAX template" step');
    expect(result.stdout).toContain('bench fork run my-dax --provider blaxel');
  });

  it('prints the platform answer as is with --json', async () => {
    cli.routes['GET /benchmarks/my-dax/fork/providers'] = () => ({ body: OPTIONS });
    const result = await cli.invoke(['fork', 'providers', 'my-dax', '--json']);
    expect(stdoutJson(result)).toEqual(OPTIONS);
  });
});

describe('bench fork run', () => {
  it('sends the providers (comma-separated) and iterations, and reports each run', async () => {
    cli.routes['POST /benchmarks/my-dax/fork/runs'] = () => ({
      status: 201,
      body: {
        runKey: 'fork-1',
        commit: 'c'.repeat(40),
        iterations: 2,
        runs: [{ provider: 'blaxel', actionsRunId: 'run-a' }],
        failed: [{ provider: 'modal', error: 'remote unreachable' }],
      },
    });
    const result = await cli.invoke(['fork', 'run', 'my-dax', '--provider', 'blaxel, modal', '--iterations', '2']);
    expect(result.exitCode ?? 0).toBe(0);
    expect(cli.requests[0].body).toEqual({ providers: ['blaxel', 'modal'], iterations: 2 });
    expect(result.stdout).toContain('blaxel: ');
    expect(result.stdout).toContain('run-a');
    expect(result.stdout).toContain('modal: failed to start — remote unreachable');
  });

  it('refuses without --provider and sends nothing', async () => {
    const result = await cli.invoke(['fork', 'run', 'my-dax']);
    expect(result.exitCode).toBe(1);
    expect(result.stderr).toContain('bench fork providers my-dax');
    expect(cli.requests).toHaveLength(0);
  });
});

describe('bench fork run edge cases', () => {
  it('takes repeated --provider flags', async () => {
    cli.routes['POST /benchmarks/my-dax/fork/runs'] = () => ({
      status: 201,
      body: { runKey: 'fork-1', commit: 'c'.repeat(40), iterations: 3, runs: [{ provider: 'blaxel', actionsRunId: 'a' }], failed: [] },
    });
    await cli.invoke(['fork', 'run', 'my-dax', '--provider', 'blaxel', '--provider=modal,e2b']);
    expect(cli.requests[0].body).toEqual({ providers: ['blaxel', 'modal', 'e2b'] });
  });

  it('exits non-zero when no provider run started', async () => {
    cli.routes['POST /benchmarks/my-dax/fork/runs'] = () => ({
      status: 201,
      body: { runKey: 'fork-1', commit: 'c'.repeat(40), iterations: 3, runs: [], failed: [{ provider: 'blaxel', error: 'down' }] },
    });
    const result = await cli.invoke(['fork', 'run', 'my-dax', '--provider', 'blaxel']);
    expect(result.exitCode).toBe(1);
    const json = await cli.invoke(['fork', 'run', 'my-dax', '--provider', 'blaxel', '--json']);
    expect(json.exitCode).toBe(1);
    expect(json.stdout).toContain('"failed"');
  });
});
