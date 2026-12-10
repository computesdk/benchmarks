// Which vault-loaded names load-vault-secrets.sh lists in BENCH_REDACT_ENV.
//
// Ways it could fail:
//   1. A public config value (AWS_REGION=us-east-1) is listed, so @benchsdk/api
//      rewrites every `us-east-1` in results and logs to [redacted].
//   2. A credential (E2B_API_KEY) is not listed.
//   3. A vault-held value with an ordinary name (BL_WORKSPACE, MOSAIC_API_URL)
//      is not listed, so it reaches subscribers' logs.
//   4. A credential whose name merely contains a config word (REGION_API_KEY)
//      is skipped.
//   5. The loader stops using the shared rule (drifts from this test).

import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const dir = dirname(fileURLToPath(import.meta.url));
const rules = join(dir, 'redact-env-names.sh');

function redacted(name: string): boolean {
  const out = execFileSync('bash', ['-c', `. "$1"; bench_redacts_env_name "$2" && echo yes || echo no`, '_', rules, name], {
    encoding: 'utf8',
  });
  return out.trim() === 'yes';
}

for (const name of ['AWS_REGION', 'ARCHIL_REGION', 'S3_REGION', 'GCP_ZONE', 'EC2_INSTANCE_TYPE', 'HETZNER_SSH_USER']) {
  assert.equal(redacted(name), false, `${name} is public config and must survive in uploads`);
}
for (const name of ['E2B_API_KEY', 'BL_WORKSPACE', 'MOSAIC_API_URL', 'GCS_CLIENT_EMAIL', 'REGION_API_KEY', 'RAILWAY_ENVIRONMENT_ID']) {
  assert.equal(redacted(name), true, `${name} must be redacted from uploads`);
}

const loader = readFileSync(join(dir, 'load-vault-secrets.sh'), 'utf8');
assert.match(loader, /redact-env-names\.sh/, 'loader must source the shared rule');
assert.match(loader, /bench_redacts_env_name "\$key"/, 'loader must apply the rule to each key');

console.log('redact-env-names: ok');
