// A fork of this repo running in an organization's own ComputeSDK Actions gets
// that organization's declared keys in the whole job's environment. These
// tests pin that a step still sees only what it would from our Namespace
// vault: stash-org-secrets.sh blanks every key for later steps and keeps only
// the ones this job's leg can load; load-vault-secrets.sh hands a step only
// the kept keys it requests.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

import { jobKeyLegs, loaderNames, withStashSteps, STASH_STEP_NAME } from './workflow-secret-names.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');

function run(script, env) {
  return execFileSync('bash', ['-c', script], { cwd: ROOT, env: { PATH: process.env.PATH, ...env }, encoding: 'utf8' });
}

function forkJob(extra) {
  const temp = mkdtempSync(path.join(tmpdir(), 'org-vault-'));
  const githubEnv = path.join(temp, 'github_env');
  const map = path.join(temp, 'map.json');
  writeFileSync(githubEnv, '');
  writeFileSync(
    map,
    JSON.stringify({
      'bench.yml': {
        bench: { BENCHMARKS_PLATFORM_API_KEY: ['*'], E2B_API_KEY: ['*'], UNO_API_KEY: ['uno'], BRIQ_API_KEY: ['briq'] },
        setup: {},
      },
    }),
  );
  // Keys the organization holds, as the platform exports them to the job.
  const job = {
    RUNNER_TEMP: temp,
    GITHUB_ENV: githubEnv,
    ORG_VAULT_MAP: map,
    BENCHMARKS_PLATFORM_API_KEY: 'upload-secret',
    E2B_API_KEY: 'e2b-secret',
    UNO_API_KEY: 'uno-secret',
    BRIQ_API_KEY: 'briq-secret',
    ...extra,
  };
  run('bash benchmarks/scripts/stash-org-secrets.sh', job);
  const blanked = Object.fromEntries(
    readFileSync(githubEnv, 'utf8').trim().split('\n').filter(Boolean).map((line) => line.split('=')),
  );
  return { job, blanked, stash: path.join(temp, 'computesdk-org-vault') };
}

test('a later step sees no key in its environment, and a step gets only the keys it requests', () => {
  const { job, blanked } = forkJob({ ORG_VAULT_JOB: 'bench.yml#bench', ORG_VAULT_LEG: 'uno' });
  assert.deepEqual(blanked, { BENCHMARKS_PLATFORM_API_KEY: '', BRIQ_API_KEY: '', E2B_API_KEY: '', UNO_API_KEY: '' });

  const step = { ...job, ...blanked, NSC_AVAILABLE: '0' };
  const out = run(
    `. benchmarks/scripts/load-vault-secrets.sh '^(UNO_API_KEY)=' >/dev/null; echo "uno=$UNO_API_KEY e2b=\${E2B_API_KEY-}"`,
    step,
  );
  assert.equal(out.trim(), 'uno=uno-secret e2b=');

  // Had the blank not applied, the loader still drops an unrequested key.
  const leaky = run(
    `. benchmarks/scripts/load-vault-secrets.sh '^(UNO_API_KEY)=' >/dev/null; echo "e2b=\${E2B_API_KEY-}"`,
    { ...job, NSC_AVAILABLE: '0' },
  );
  assert.equal(leaky.trim(), 'e2b=');
});

test("a leg never holds another leg's own key, on disk or by request", () => {
  const { job, blanked, stash } = forkJob({ ORG_VAULT_JOB: 'bench.yml#bench', ORG_VAULT_LEG: 'uno' });
  assert.ok(existsSync(path.join(stash, 'UNO_API_KEY')));
  assert.ok(existsSync(path.join(stash, 'E2B_API_KEY')));
  assert.ok(!existsSync(path.join(stash, 'BRIQ_API_KEY')));
  const out = run(
    `. benchmarks/scripts/load-vault-secrets.sh '^(BRIQ_API_KEY)=' >/dev/null; echo "briq=\${BRIQ_API_KEY-}"`,
    { ...job, ...blanked, NSC_AVAILABLE: '0' },
  );
  assert.equal(out.trim(), 'briq=');
});

test('a job that loads no keys keeps none', () => {
  const { blanked, stash } = forkJob({ ORG_VAULT_JOB: 'bench.yml#setup' });
  assert.equal(Object.keys(blanked).length, 4);
  assert.deepEqual(readdir(stash), []);
});

function readdir(dir) {
  return execFileSync('ls', ['-A', dir], { encoding: 'utf8' }).split('\n').filter(Boolean);
}

test('a job missing from the map fails rather than keeping everything', () => {
  assert.throws(() => forkJob({ ORG_VAULT_JOB: 'bench.yml#other' }));
});

test('a loader pattern is expanded from provider-vars.json, and one matching nothing fails', () => {
  const source = "steps:\n  - run: . benchmarks/scripts/load-vault-secrets.sh '^(EC2_FIRECRAB_[A-Z_]+)'\n";
  assert.deepEqual(loaderNames(source, ['EC2_FIRECRAB_SSH_KEY', 'EC2_FIRECRAB_TEMPLATE', 'E2B_API_KEY']), [
    'EC2_FIRECRAB_SSH_KEY',
    'EC2_FIRECRAB_TEMPLATE',
  ]);
  assert.throws(() => loaderNames(source, ['E2B_API_KEY']), /matches no name/);
});

test('keys are attributed to the legs that load them', () => {
  const source = [
    'jobs:',
    '  bench:',
    '    steps:',
    '      - uses: actions/checkout@v4',
    '      - name: Build E2B template',
    "        if: matrix.provider == 'e2b'",
    "        run: . benchmarks/scripts/load-vault-secrets.sh '^(E2B_TEMPLATE_KEY)'",
    '      - name: Run',
    '        env:',
    '          PROVIDER: ${{ matrix.provider }}',
    '        run: |',
    "          . benchmarks/scripts/load-vault-secrets.sh \"^($(cat /tmp/keys)|BENCHMARKS_PLATFORM_API_KEY)\"",
    '          if [ "${{ matrix.provider }}" = "uno" ]; then',
    "            . benchmarks/scripts/load-vault-secrets.sh '^(UNO_API_KEY)'",
    '          fi',
    '          case "$PROVIDER" in',
    "            modal) KEYS='MODAL_TOKEN_ID' ;;",
    "            *) KEYS='OTHER_KEY' ;;",
    '          esac',
    '',
  ].join('\n');
  assert.deepEqual(jobKeyLegs(source, [], new Map()), {
    bench: {
      BENCHMARKS_PLATFORM_API_KEY: ['*'],
      E2B_TEMPLATE_KEY: ['e2b'],
      MODAL_TOKEN_ID: ['modal'],
      OTHER_KEY: ['*'],
      UNO_API_KEY: ['uno'],
    },
  });
});

test('every job that checks out gets the stash step right after, under the same condition', () => {
  const source = [
    'jobs:',
    '  a:',
    '    steps:',
    '      - uses: actions/checkout@v4',
    "        if: env.SHOULD_RUN == 'true'",
    '      - run: echo ${{ matrix.provider }}',
    '  b:',
    '    steps:',
    '      - run: curl example.com',
    '',
  ].join('\n');
  const once = withStashSteps(source, 'w.yml');
  assert.equal(withStashSteps(once, 'w.yml'), once);
  const lines = once.split('\n');
  const at = lines.indexOf(`      - name: ${STASH_STEP_NAME}`);
  assert.equal(at, 5);
  assert.deepEqual(lines.slice(at + 1, at + 6), [
    "        if: env.SHOULD_RUN == 'true'",
    '        env:',
    '          ORG_VAULT_JOB: w.yml#a',
    '          ORG_VAULT_LEG: ${{ matrix.provider }}',
    '        run: bash benchmarks/scripts/stash-org-secrets.sh',
  ]);
  assert.equal(lines.filter((line) => line.includes(STASH_STEP_NAME)).length, 1);
});

test('our own Namespace path still loads keys under bash -e', () => {
  const bin = mkdtempSync(path.join(tmpdir(), 'nsc-stub-'));
  // A stub nsc that rejects anything the loader shouldn't call.
  writeFileSync(
    path.join(bin, 'nsc'),
    [
      '#!/usr/bin/env bash',
      'case "$1 $2" in',
      '  "version ensure") exit 0 ;;',
      '  "vault list") echo \'[{"object_id":"o1","labels":[{"name":"name","value":"E2B_API_KEY"}]}]\' ;;',
      '  "vault export") echo "export E2B_API_KEY=namespace-secret" ;;',
      '  *) echo "unknown: $*" >&2; exit 3 ;;',
      'esac',
      '',
    ].join('\n'),
    { mode: 0o755 },
  );
  const out = execFileSync(
    'bash',
    ['-e', '-c', `. benchmarks/scripts/load-vault-secrets.sh '^(E2B_API_KEY)=' >/dev/null; echo "e2b=$E2B_API_KEY"`],
    { cwd: ROOT, env: { PATH: `${bin}:${process.env.PATH}`, NSC_AVAILABLE: '1' }, encoding: 'utf8' },
  );
  assert.equal(out.trim(), 'e2b=namespace-secret');
});

test('a step gated on an env flag that pins one leg belongs to that leg', () => {
  const source = [
    'jobs:',
    '  bench:',
    '    env:',
    "      SHOULD_RUN: ${{ github.event.inputs.provider == '' || github.event.inputs.provider == matrix.provider }}",
    "      POOL: ${{ github.event_name == 'workflow_dispatch' && matrix.provider == 'ec2-firecrab' }}",
    '    steps:',
    '      - uses: actions/checkout@v4',
    '      - name: Load pool credentials',
    "        if: env.POOL == 'true'",
    "        run: . benchmarks/scripts/load-vault-secrets.sh '^(POOL_SSH_KEY)'",
    '      - name: Run',
    "        if: env.SHOULD_RUN == 'true'",
    "        run: . benchmarks/scripts/load-vault-secrets.sh '^(E2B_API_KEY)'",
    '',
  ].join('\n');
  assert.deepEqual(jobKeyLegs(source, [], new Map()), { bench: { E2B_API_KEY: ['*'], POOL_SSH_KEY: ['ec2-firecrab'] } });
});

test('a variable passed to the loader is not declared as a key', () => {
  const source = "steps:\n  - run: |\n      KEYS='^(E2B_API_KEY)'\n      . benchmarks/scripts/load-vault-secrets.sh \"$KEYS\"\n";
  assert.deepEqual(loaderNames(source, []), ['E2B_API_KEY']);
});

test('a leg that knows its exact key list drops every other kept key', () => {
  const { stash, job } = forkJob({ ORG_VAULT_JOB: 'bench.yml#bench', ORG_VAULT_LEG: 'all' });
  assert.equal(readdir(stash).length, 4);
  const list = path.join(job.RUNNER_TEMP, 'keys');
  writeFileSync(list, 'E2B_API_KEY\nBENCHMARKS_PLATFORM_API_KEY\n');
  run(`bash benchmarks/scripts/stash-org-secrets.sh --keep-only ${list}`, job);
  assert.deepEqual(readdir(stash).sort(), ['BENCHMARKS_PLATFORM_API_KEY', 'E2B_API_KEY']);
});

test('daily-benchmarks narrows its stash to the leg key list before anything else runs', () => {
  const source = readFileSync(path.join(ROOT, '.github/workflows/daily-benchmarks.yml'), 'utf8');
  const job = source.slice(source.indexOf('ORG_VAULT_JOB: daily-benchmarks.yml#benchmark'));
  const narrow = job.indexOf('stash-org-secrets.sh --keep-only /tmp/oss-vault-keys');
  assert.ok(narrow > 0);
  assert.ok(narrow < job.indexOf('pnpm/action-setup'));
});

test('a workflow reading one provider-vars.json kind declares only that kind', () => {
  const kinds = new Map([['ai-gateway-model-index', ['OPENAI_API_KEY']], ['storage', ['AWS_SECRET_ACCESS_KEY']]]);
  const all = ['OPENAI_API_KEY', 'AWS_SECRET_ACCESS_KEY'];
  const literal = `run: . benchmarks/scripts/load-vault-secrets.sh "^($(jq -r '.["ai-gateway-model-index"] | .[]' benchmarks/scripts/provider-vars.json))"`;
  assert.deepEqual(loaderNames(literal, all, kinds), ['OPENAI_API_KEY']);
  const dynamic = `run: jq -r --arg kind "$k" '.[$kind][]' benchmarks/scripts/provider-vars.json > /tmp/k; . benchmarks/scripts/load-vault-secrets.sh "$K"`;
  assert.deepEqual(loaderNames(dynamic, all, kinds), ['AWS_SECRET_ACCESS_KEY', 'OPENAI_API_KEY']);
});

test('loader calls in one shell add up, and still drop a key leaked from the environment', () => {
  const { job, blanked } = forkJob({ ORG_VAULT_JOB: 'bench.yml#bench', ORG_VAULT_LEG: 'uno' });
  const out = run(
    [
      `. benchmarks/scripts/load-vault-secrets.sh '^(E2B_API_KEY|BENCHMARKS_PLATFORM_API_KEY)=' >/dev/null`,
      `. benchmarks/scripts/load-vault-secrets.sh '^(UNO_API_KEY)=' >/dev/null`,
      'echo "upload=$BENCHMARKS_PLATFORM_API_KEY e2b=$E2B_API_KEY uno=$UNO_API_KEY"',
    ].join('; '),
    { ...job, ...blanked, NSC_AVAILABLE: '0' },
  );
  assert.equal(out.trim(), 'upload=upload-secret e2b=e2b-secret uno=uno-secret');
  // Not blanked (the leak case): the env copy still goes, a loaded key stays.
  const leaky = run(
    [
      `. benchmarks/scripts/load-vault-secrets.sh '^(UNO_API_KEY)=' >/dev/null`,
      'echo "uno=$UNO_API_KEY e2b=${E2B_API_KEY-}"',
    ].join('; '),
    { ...job, NSC_AVAILABLE: '0' },
  );
  assert.equal(leaky.trim(), 'uno=uno-secret e2b=');
});
