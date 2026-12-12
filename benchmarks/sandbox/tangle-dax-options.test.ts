import assert from 'node:assert/strict';
import test from 'node:test';
import { tangleDaxOptions } from './tangle-dax-options.js';

const standard = { cpu: 8, memory: 16384, timeout: 900_000 };
test('uses the same Dax shape for default and explicitly pinned images', () => {
  const image = 'registry.example/dax@sha256:' + 'a'.repeat(64);
  assert.deepEqual(tangleDaxOptions(), standard);
  assert.deepEqual(tangleDaxOptions(''), standard);
  assert.deepEqual(tangleDaxOptions(image), { ...standard, image });
});

test('rejects mutable, unnamed and truncated image references before create', () => {
  for (const image of ['registry.example/dax:latest', '@sha256:' + 'a'.repeat(64), 'repo@sha256:abc']) {
    assert.throws(() => tangleDaxOptions(image), /TANGLE_DAX_IMAGE/);
  }
});
