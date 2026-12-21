// The loader and the key-name declarations that let a fork of this repo run
// our workflows from its own organization vault.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

import { loaderNames } from './workflow-secret-names.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');

function run(script, env) {
  return execFileSync('bash', ['-e', '-c', script], { cwd: ROOT, env: { PATH: process.env.PATH, ...env }, encoding: 'utf8' });
}

test('without Namespace, the loader takes keys from the environment, and calls add up', () => {
  const out = run(
    [
      `. benchmarks/scripts/load-vault-secrets.sh '^(E2B_API_KEY|BENCHMARKS_PLATFORM_API_KEY)=' >/dev/null`,
      `. benchmarks/scripts/load-vault-secrets.sh '^(UNO_API_KEY|MISSING_KEY)=' >/dev/null`,
      'echo "upload=$BENCHMARKS_PLATFORM_API_KEY e2b=$E2B_API_KEY uno=$UNO_API_KEY"',
    ].join('; '),
    { NSC_AVAILABLE: '0', BENCHMARKS_PLATFORM_API_KEY: 'upload', E2B_API_KEY: 'e2b', UNO_API_KEY: 'uno' },
  );
  assert.equal(out.trim(), 'upload=upload e2b=e2b uno=uno');
});

test('with Namespace, the loader reads the Namespace vault', () => {
  const bin = mkdtempSync(path.join(tmpdir(), 'nsc-stub-'));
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
  const out = run(`. benchmarks/scripts/load-vault-secrets.sh '^(E2B_API_KEY)=' >/dev/null; echo "e2b=$E2B_API_KEY"`, {
    PATH: `${bin}:${process.env.PATH}`,
    NSC_AVAILABLE: '1',
  });
  assert.equal(out.trim(), 'e2b=namespace-secret');
});

test('a loader pattern is expanded from provider-vars.json, and one matching nothing fails', () => {
  const source = "steps:\n  - run: . benchmarks/scripts/load-vault-secrets.sh '^(FLEET_HOST_[A-Z_]+)'\n";
  assert.deepEqual(loaderNames(source, ['FLEET_HOST_SSH_KEY', 'FLEET_HOST_TEMPLATE', 'E2B_API_KEY']), [
    'FLEET_HOST_SSH_KEY',
    'FLEET_HOST_TEMPLATE',
  ]);
  assert.throws(() => loaderNames(source, ['E2B_API_KEY']), /matches no name/);
});

test('a variable passed to the loader is not declared as a key', () => {
  const source = "steps:\n  - run: |\n      KEYS='^(E2B_API_KEY)'\n      . benchmarks/scripts/load-vault-secrets.sh \"$KEYS\"\n";
  assert.deepEqual(loaderNames(source, []), ['E2B_API_KEY']);
});

test('a workflow reading one provider-vars.json kind declares only that kind', () => {
  const kinds = new Map([['ai-gateway-model-index', ['OPENAI_API_KEY']], ['storage', ['AWS_SECRET_ACCESS_KEY']]]);
  const all = ['OPENAI_API_KEY', 'AWS_SECRET_ACCESS_KEY'];
  const literal = `run: . benchmarks/scripts/load-vault-secrets.sh "^($(jq -r '.["ai-gateway-model-index"] | .[]' benchmarks/scripts/provider-vars.json)|BENCHMARKS_PLATFORM_API_KEY)"`;
  assert.deepEqual(loaderNames(literal, all, kinds), ['BENCHMARKS_PLATFORM_API_KEY', 'OPENAI_API_KEY']);
  const dynamic = `run: jq -r --arg kind "$k" '.[$kind][]' benchmarks/scripts/provider-vars.json > /tmp/k; . benchmarks/scripts/load-vault-secrets.sh "$K"`;
  assert.deepEqual(loaderNames(dynamic, all, kinds), ['AWS_SECRET_ACCESS_KEY', 'OPENAI_API_KEY']);
});

test('in fork mode, RUNTIME_API_KEY reaches only the runtime leg of the run step', () => {
  for (const workflow of ['sandbox-dax-benchmarks.yml', 'sandbox-tti-benchmarks.yml']) {
    const text = readFileSync(path.join(ROOT, '.github/workflows', workflow), 'utf8');
    const line = text.split('\n').find((l) => l.includes('unset RUNTIME_API_KEY'));
    assert.ok(line, `${workflow} unsets RUNTIME_API_KEY outside runtime's leg`);
    for (const [provider, seen] of [['e2b', ''], ['runtime', 'runtime-key']]) {
      const script = `${line.trim().replaceAll('${{ matrix.provider }}', provider)}; echo "\${RUNTIME_API_KEY-}"`;
      const out = run(script, { NSC_AVAILABLE: '0', RUNTIME_API_KEY: 'runtime-key' });
      assert.equal(out.trim(), seen, `${workflow} ${provider}`);
    }
  }
});
