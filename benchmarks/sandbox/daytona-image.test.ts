import assert from 'node:assert/strict';
import { test } from 'node:test';
import { AuthenticationError, ImageNameTakenError, NotFoundError } from '@daytona/sdk/v2';
import { prepareDaytonaImage } from './daytona-image.js';
import { DAYTONA_IMAGE_NAME } from './daytona-options.js';

const ready = { id: 'img_fixture', status: 'ready' as const };

test('reuses a ready named image without importing again', async () => {
  const image = await prepareDaytonaImage({
    get: async (name, options) => {
      assert.equal(name, DAYTONA_IMAGE_NAME);
      assert.deepEqual(options, { wait: 'ready', timeoutSeconds: 600 });
      return ready;
    },
    pull: async () => { throw new Error('must not import an existing image'); },
  });
  assert.equal(image, ready);
});

test('imports a missing Node 22 image with a permanent name and waits', async () => {
  let imports = 0;
  const image = await prepareDaytonaImage({
    get: async () => { throw new NotFoundError('missing'); },
    pull: async (ref, options) => {
      imports++;
      assert.equal(ref, 'node:22');
      assert.deepEqual(options, { name: DAYTONA_IMAGE_NAME, wait: true, timeoutSeconds: 600 });
      return ready;
    },
  });
  assert.equal(imports, 1);
  assert.equal(image, ready);
});

test('waits for the image registered by a concurrent setup job', async () => {
  let reads = 0;
  const image = await prepareDaytonaImage({
    get: async (name, options) => {
      assert.equal(name, DAYTONA_IMAGE_NAME);
      assert.equal(options?.wait, 'ready');
      if (++reads === 1) throw new NotFoundError('missing');
      return ready;
    },
    pull: async () => { throw new ImageNameTakenError('race'); },
  });
  assert.equal(reads, 2);
  assert.equal(image, ready);
});

test('propagates lookup and import failures instead of masking them', async () => {
  const failure = new AuthenticationError('invalid key');
  await assert.rejects(prepareDaytonaImage({
    get: async () => { throw failure; },
    pull: async () => { assert.fail('must not import after an authentication failure'); },
  }), (error) => error === failure);
  await assert.rejects(prepareDaytonaImage({
    get: async () => { throw new NotFoundError('missing'); },
    pull: async () => { throw failure; },
  }), (error) => error === failure);
});

test('retries a failed named import on the next setup run', async () => {
  for (const status of ['failed', 'error'] as const) {
    let imports = 0;
    const image = await prepareDaytonaImage({
      get: async () => ({ ...ready, status }),
      pull: async (ref, options) => {
        imports++;
        assert.equal(ref, 'node:22');
        assert.deepEqual(options, { name: DAYTONA_IMAGE_NAME, wait: true, timeoutSeconds: 600 });
        return ready;
      },
    });
    assert.equal(imports, 1);
    assert.equal(image, ready);
  }
});

test('fails setup if the new import or retry still is not ready', async () => {
  for (const status of ['building', 'failed', 'error'] as const) {
    for (const exists of [true, false]) {
      let imports = 0;
      await assert.rejects(prepareDaytonaImage({
        get: async () => {
          if (!exists) throw new NotFoundError('missing');
          return { ...ready, status };
        },
        pull: async () => {
          imports++;
          return { ...ready, status };
        },
      }), new RegExp(`is ${status}; expected ready`));
      assert.equal(imports, 1, 'retry once per setup run, without an unbounded retry loop');
    }
  }
});
