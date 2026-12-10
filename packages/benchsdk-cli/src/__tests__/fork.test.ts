// `bench fork` against a recorded platform: the same v1 route the dashboard's
// Fork button uses, so forking from the CLI adds computesdk/benchmarks to the
// org's Actions exactly as the button does.
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createCliHarness, type CliHarness } from './harness.js';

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

describe('bench fork', () => {
  it('forks through the platform fork route under the same slug, and says where it runs', async () => {
    cli.routes['POST /benchmarks/~/computesdk/dax/fork'] = () => ({
      status: 201,
      body: {
        benchmark: benchmark('dax'),
        source: SOURCE,
        created: true,
        actions: { repoFullName: 'computesdk/benchmarks', added: true, uploadKey: 'created' },
      },
    });
    const result = await cli.invoke(['fork', 'dax']);
    expect(result.exitCode ?? 0).toBe(0);
    expect(cli.requests.map((r) => `${r.method} ${r.path}`)).toEqual(['POST /benchmarks/~/computesdk/dax/fork']);
    expect(cli.requests[0].body).toEqual({});
    expect(result.stdout).toContain('Forked computesdk/dax → dax');
    expect(result.stdout).toContain('computesdk/benchmarks is now in your ComputeSDK Actions');
    expect(result.stdout).toContain('nothing in it runs on a schedule');
  });

  it('says so when the fork already exists, and when no upload key could be added', async () => {
    cli.routes['POST /benchmarks/~/computesdk/dax/fork'] = () => ({
      status: 200,
      body: {
        benchmark: benchmark('dax'),
        source: { ...SOURCE, ref: 'a'.repeat(40) },
        created: false,
        actions: { repoFullName: 'computesdk/benchmarks', added: false, uploadKey: 'at-limit' },
      },
    });
    const result = await cli.invoke(['fork', 'dax', '--ref', 'a'.repeat(40)]);
    expect(result.exitCode ?? 0).toBe(0);
    expect(cli.requests[0].body).toEqual({ ref: 'a'.repeat(40) });
    expect(result.stdout).toContain('Already forked computesdk/dax → dax');
    expect(result.stdout).toContain('already in your ComputeSDK Actions');
    expect(result.stdout).toContain('BENCHMARKS_PLATFORM_API_KEY');
  });

  it('falls back to running it yourself for a source outside computesdk/benchmarks', async () => {
    const other = { githubOwner: 'computesdk', repo: 'benchmarks-ci-latency', path: 'ci-latency.bench.ts', ref: 'main' };
    cli.routes['POST /benchmarks/~/computesdk/ci-latency/fork'] = () => ({
      status: 201,
      body: { benchmark: benchmark('my-ci'), source: other, created: true, actions: null },
    });
    const result = await cli.invoke(['fork', 'ci-latency', '--as', 'my-ci']);
    expect(result.exitCode ?? 0).toBe(0);
    expect(cli.requests[0].body).toEqual({ slug: 'my-ci' });
    expect(result.stdout).toContain('bench run ci-latency.bench.ts --benchmark my-ci');
  });
});
