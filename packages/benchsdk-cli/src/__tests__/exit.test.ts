// `bench … --json` prints a large document and then exits. Ways that can fail:
// 1. process.exit runs while a piped stdout still holds unwritten bytes, so
//    the reader gets JSON cut off at the pipe buffer (64 KB) and can't parse it.
// 2. The exit waits forever when nothing is pending.
// 3. The exit code is lost.
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const exitModule = fileURLToPath(new URL('../exit.ts', import.meta.url));

function runChild(bytes: number, code: number) {
  const script = `import(${JSON.stringify(exitModule)}).then((m) => {
    process.stdout.write('x'.repeat(${bytes}));
    m.exitWhenFlushed(${code});
  });`;
  return spawnSync(process.execPath, ['--input-type=module', '-e', script], {
    encoding: 'utf8',
    maxBuffer: 64 * 1024 * 1024,
    timeout: 20_000,
  });
}

describe('exitWhenFlushed', () => {
  it('delivers all of a large piped stdout before exiting', () => {
    const child = runChild(4 * 1024 * 1024, 0);
    expect(child.stdout.length).toBe(4 * 1024 * 1024);
    expect(child.status).toBe(0);
  });

  it('exits promptly with nothing pending, keeping the exit code', () => {
    const child = runChild(0, 3);
    expect(child.status).toBe(3);
    expect(child.signal).toBeNull();
  });
});
