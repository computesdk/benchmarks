// A fork of this repo running in an organization's own ComputeSDK Actions gets
// that organization's declared keys in the whole job's environment. These
// tests pin that a step still sees only the keys it asks for, as with our
// Namespace vault: stash-org-secrets.sh blanks them for every later step, and
// load-vault-secrets.sh hands a step back only the names it requests.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

import { loaderNames, withStashSteps, STASH_STEP_NAME } from './workflow-secret-names.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');

function run(script, env) {
  return execFileSync('bash', ['-c', script], { cwd: ROOT, env: { PATH: process.env.PATH, ...env }, encoding: 'utf8' });
}

test('a fork-mode step gets only the keys it requests', () => {
  const temp = mkdtempSync(path.join(tmpdir(), 'org-vault-'));
  const githubEnv = path.join(temp, 'github_env');
  writeFileSync(githubEnv, '');
  // Two providers' keys the organization holds, as the platform exports them.
  const job = { RUNNER_TEMP: temp, GITHUB_ENV: githubEnv, E2B_API_KEY: 'e2b-secret', MODAL_TOKEN_ID: 'modal-secret' };

  run('bash benchmarks/scripts/stash-org-secrets.sh', job);
  const blanked = Object.fromEntries(
    readFileSync(githubEnv, 'utf8').trim().split('\n').map((line) => line.split('=')),
  );
  assert.deepEqual(blanked, { E2B_API_KEY: '', MODAL_TOKEN_ID: '' });

  // A later step: GITHUB_ENV's blanks over the job env, then the E2B leg loads.
  const step = { ...job, ...blanked, NSC_AVAILABLE: '0' };
  const out = run(
    `. benchmarks/scripts/load-vault-secrets.sh '^(E2B_API_KEY)=' >/dev/null; echo "e2b=$E2B_API_KEY modal=\${MODAL_TOKEN_ID-}"`,
    step,
  );
  assert.equal(out.trim(), 'e2b=e2b-secret modal=');

  // Had the blank not applied, the loader still keeps the other key out.
  const leaky = run(
    `. benchmarks/scripts/load-vault-secrets.sh '^(E2B_API_KEY)=' >/dev/null; echo "modal=\${MODAL_TOKEN_ID-}"`,
    { ...job, NSC_AVAILABLE: '0' },
  );
  assert.equal(leaky.trim(), 'modal=');
});

test('a loader pattern is expanded from provider-vars.json, and one matching nothing fails', () => {
  const source = "steps:\n  - run: . benchmarks/scripts/load-vault-secrets.sh '^(EC2_FIRECRAB_[A-Z_]+)'\n";
  assert.deepEqual(loaderNames(source, ['EC2_FIRECRAB_SSH_KEY', 'EC2_FIRECRAB_TEMPLATE', 'E2B_API_KEY']), [
    'EC2_FIRECRAB_SSH_KEY',
    'EC2_FIRECRAB_TEMPLATE',
  ]);
  assert.throws(() => loaderNames(source, ['E2B_API_KEY']), /matches no name/);
});

test('every job that checks out gets the stash step right after, under the same condition', () => {
  const source = [
    'jobs:',
    '  a:',
    '    steps:',
    '      - uses: actions/checkout@v4',
    "        if: env.SHOULD_RUN == 'true'",
    '      - run: pnpm install',
    '  b:',
    '    steps:',
    '      - run: curl example.com',
    '',
  ].join('\n');
  const once = withStashSteps(source);
  assert.equal(withStashSteps(once), once);
  const lines = once.split('\n');
  const at = lines.indexOf(`      - name: ${STASH_STEP_NAME}`);
  assert.equal(at, 5);
  assert.equal(lines[at + 1], "        if: env.SHOULD_RUN == 'true'");
  assert.equal(lines.filter((line) => line.includes(STASH_STEP_NAME)).length, 1);
});
