// Secrets must never reach the platform in anything a benchmark uploads:
// task results (error messages, step diagnostics), lifecycle failures, and
// artifacts (worker logs). Ways redaction can fail, each covered below:
//
// 1. A secret containing characters JSON escapes (quotes, backslashes,
//    newlines — e.g. a PEM private key) never matches the serialized body.
// 2. A secret appears URL-encoded, e.g. a token in an error's request URL.
// 3. A short or non-secret value (a region like `us`) is redacted
//    everywhere, corrupting results.
// 4. An artifact body arrives as bytes rather than a string.
// 5. One secret is a prefix of another; redacting the shorter first leaves
//    the longer one's tail exposed.
// 6. A vault-loaded value whose name doesn't look secret (BL_WORKSPACE) is
//    missed unless the loader lists it in BENCH_REDACT_ENV.
// 7. An identifier named like a key (RUN_KEY = the GitHub run id) is redacted,
//    so every keyed run sends runKey "[redacted]" and the platform merges or
//    rejects runs that should be separate.
// 8. A digit-only value under a key-shaped name (a run id, a port, a count)
//    is redacted wherever that number appears in results.

import { gunzipSync, gzipSync } from 'node:zlib';
import { describe, expect, it, vi } from 'vitest';
import { createBenchmarkClient } from './client';
import { createSecretRedactor, secretValuesFromEnv } from './redact';

const REDACTED = '[redacted]';

describe('secretValuesFromEnv', () => {
  it('takes credential-looking names and every name the vault loader listed', () => {
    const values = secretValuesFromEnv({
      BL_API_KEY: 'bl-key-1234567890',
      DAYTONA_TOKEN: 'daytona-token-abcdef',
      GCS_PRIVATE_KEY: 'pem-body-0123456789',
      BL_WORKSPACE: 'blaxel-workspace',
      BENCH_REDACT_ENV: 'BL_WORKSPACE',
      ARCHIL_REGION: 'aws-us-east-1',
      PROVIDER: 'blaxel',
      PATH: '/usr/bin:/bin',
    });
    expect(values).toEqual(
      expect.arrayContaining(['bl-key-1234567890', 'daytona-token-abcdef', 'pem-body-0123456789', 'blaxel-workspace']),
    );
    expect(values).not.toContain('aws-us-east-1');
    expect(values).not.toContain('blaxel');
    expect(values).not.toContain('/usr/bin:/bin');
  });

  it('never takes RUN_KEY, the per-CI-run identifier, or digit-only ids', () => {
    expect(secretValuesFromEnv({ RUN_KEY: '20123456789-1' })).toEqual([]);
    expect(secretValuesFromEnv({ SOME_KEY: '20123456789' })).toEqual([]);
    // Digits only: a dashed value under a key-shaped name is still redacted.
    expect(secretValuesFromEnv({ SOME_KEY: '1234-5678-9012' })).toEqual(['1234-5678-9012']);
    // A listed vault value stays redacted even when it is all digits (a project number).
    expect(secretValuesFromEnv({ GCP_PROJECT_ID: '123456789012', BENCH_REDACT_ENV: 'GCP_PROJECT_ID' })).toEqual([
      '123456789012',
    ]);
  });

  it('ignores values too short to redact safely', () => {
    expect(secretValuesFromEnv({ SHORT_TOKEN: 'abc', ANOTHER_SECRET: '' })).toEqual([]);
  });
});

describe('createSecretRedactor', () => {
  it('redacts a secret inside serialized JSON even when JSON escapes it', () => {
    const secret = '-----BEGIN KEY-----\nab"cd\\ef\n-----END KEY-----';
    const redact = createSecretRedactor([secret]);
    const body = redact(JSON.stringify({ error: `auth failed with ${secret}` }));
    expect(body).not.toContain('ab\\"cd');
    expect(JSON.parse(body)).toEqual({ error: `auth failed with ${REDACTED}` });
  });

  it('redacts URL-encoded secrets', () => {
    const secret = 'tok/en+value=1234';
    const redact = createSecretRedactor([secret]);
    const text = `GET https://api.example.com/v1?token=${encodeURIComponent(secret)} failed`;
    expect(redact(text)).toBe(`GET https://api.example.com/v1?token=${REDACTED} failed`);
  });

  it('redacts the longer of two overlapping secrets whole', () => {
    const redact = createSecretRedactor(['abcdefgh', 'abcdefgh-longer-tail']);
    expect(redact('x abcdefgh-longer-tail y abcdefgh z')).toBe(`x ${REDACTED} y ${REDACTED} z`);
  });

  it('leaves text without secrets untouched', () => {
    const redact = createSecretRedactor(['bl-key-1234567890']);
    expect(redact('sandbox ready in 812ms')).toBe('sandbox ready in 812ms');
  });
});

function jsonResponse(body: unknown): Response {
  return new Response(JSON.stringify(body), { status: 200, headers: { 'Content-Type': 'application/json' } });
}

async function bodyText(body: BodyInit | null | undefined): Promise<string> {
  if (body === undefined || body === null) return '';
  return new Response(body).text();
}

describe('client redaction', () => {
  const secret = 'bl-key-1234567890';

  function clientWith(fetchMock: ReturnType<typeof vi.fn>) {
    return createBenchmarkClient({ apiKey: 'key', fetch: fetchMock as typeof fetch, retryDelaysMs: [], secrets: [secret] });
  }

  it('redacts task result payloads', async () => {
    const fetchMock = vi.fn().mockResolvedValue(jsonResponse({ accepted: 1 }));
    await clientWith(fetchMock).sendTaskResults({
      benchmarkSlug: 'sandbox-volumes-stealth',
      runId: 'run-1',
      workerId: 'worker-1',
      attemptId: 'attempt-1',
      sequenceNumber: 1,
      isFinal: true,
      records: [{ taskIndex: 0, status: 'failed', error: `401 for key ${secret}` } as never],
    });
    const sent = await bodyText(fetchMock.mock.calls[0][1].body);
    expect(sent).not.toContain(secret);
    expect(sent).toContain(REDACTED);
  });

  it.each([
    ['string', (text: string) => text],
    ['bytes', (text: string) => new TextEncoder().encode(text)],
  ])('redacts %s artifact bodies', async (_kind, toBody) => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(jsonResponse({ uploadUrl: 'https://upload.example.com/put' }))
      .mockResolvedValueOnce(new Response(null, { status: 200 }));
    await clientWith(fetchMock).uploadWorkerArtifact('sandbox-volumes-stealth', 'run-1', 'worker-1', {
      attemptId: 'attempt-1',
      kind: 'coordinator.log',
      contentType: 'text/plain',
      name: 'worker.log',
      body: toBody(`[error] provider said: invalid key ${secret}\n`),
    });
    const uploaded = await bodyText(fetchMock.mock.calls[1][1].body);
    expect(uploaded).toBe(`[error] provider said: invalid key ${REDACTED}\n`);
  });

  it('sends each CI run its own runKey when RUN_KEY is set in env', async () => {
    vi.stubEnv('RUN_KEY', '20123456789-1');
    vi.stubEnv('BL_API_KEY', secret);
    try {
      const fetchMock = vi.fn().mockResolvedValue(jsonResponse({ id: 'run-1' }));
      const client = createBenchmarkClient({ apiKey: 'key', fetch: fetchMock as typeof fetch, retryDelaysMs: [] });
      await client.createRun('sandbox-tti', { runKey: '20123456789-1', config: { note: `key ${secret}` } } as never);
      const sent = JSON.parse(await bodyText(fetchMock.mock.calls[0][1].body));
      expect(sent.runKey).toBe('20123456789-1');
      expect(JSON.stringify(sent)).not.toContain(secret);
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it('redacts gzipped artifact bodies (the worker compresses its log)', async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(jsonResponse({ uploadUrl: 'https://upload.example.com/put' }))
      .mockResolvedValueOnce(new Response(null, { status: 200 }));
    await clientWith(fetchMock).uploadWorkerArtifact('sandbox-volumes-stealth', 'run-1', 'worker-1', {
      attemptId: 'attempt-1',
      kind: 'coordinator.log',
      contentType: 'application/gzip',
      name: 'worker.log',
      body: gzipSync(`[error] invalid key ${secret}\n`),
    });
    const uploaded = new Uint8Array(await new Response(fetchMock.mock.calls[1][1].body).arrayBuffer());
    expect(gunzipSync(uploaded).toString('utf8')).toBe(`[error] invalid key ${REDACTED}\n`);
  });
});
