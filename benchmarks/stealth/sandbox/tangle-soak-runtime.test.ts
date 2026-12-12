import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tangle } from '@computesdk/tangle';
import { SOAK_EPOCH_MS, soakCreateOptions } from './sandbox-soak.js';

async function main() {
  const options = { image: 'node:22' };
  assert.deepEqual(soakCreateOptions('other', options, SOAK_EPOCH_MS), { ...options, timeout: SOAK_EPOCH_MS });
  assert.deepEqual(soakCreateOptions('briq', options, SOAK_EPOCH_MS), options);

  const requests: Record<string, unknown>[] = [];
  const server = createServer(async (req, res) => {
    if (req.method !== 'POST' || req.url !== '/v1/sandboxes') {
      res.writeHead(404).end();
      return;
    }
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    requests.push(JSON.parse(Buffer.concat(chunks).toString('utf8')));
    res.writeHead(400, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ code: 'VALIDATION_ERROR', message: 'Loopback create recorded' }));
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  try {
    const baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    const compute = tangle({ apiKey: 'loopback-only', baseUrl, agent: false });
    await assert.rejects(compute.instances.create(soakCreateOptions('tangle', undefined, SOAK_EPOCH_MS)), { status: 400 });
    assert.equal(requests.length, 1);
    assert.equal(requests[0].agent, false);
    assert.equal(requests[0].maxLifetimeSeconds, SOAK_EPOCH_MS / 1000);
    assert.equal(requests[0].runtime, 'docker', 'The installed Tangle adapter must forward runtimeBackend before starting a live Soak shift');
  } finally {
    server.closeAllConnections();
    await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
  }
}

main().catch(error => { console.error(error); process.exitCode = 1; });
