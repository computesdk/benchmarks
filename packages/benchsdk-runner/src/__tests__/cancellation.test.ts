// A real CLI process must finish task finally/beforeExit, stop new creates,
// preserve the signal exit status, and handle both scheduler shapes.
import { spawn } from 'node:child_process';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';

describe.each(['participant', 'round'])('CLI cancellation grouped by %s', group => {
  it.each(['SIGINT', 'SIGTERM'] as const)('drains resources before exiting on %s', async signal => {
    const child = spawn(process.execPath, ['--import', 'tsx', 'dist/bin.js', 'run',
      'src/__tests__/fixtures/cancellation.bench.ts', '--no-ingest', '--group-by', group],
      { cwd: resolve(import.meta.dirname, '../..'), env: { ...process.env, BENCHSDK_NO_INGEST: '1' } });
    let out = ''; let err = ''; let sent = false;
    child.stdout.on('data', data => {
      out += String(data);
      if (!sent && out.includes('RESOURCE_CREATED')) { sent = true; child.kill(signal); }
    });
    child.stderr.on('data', data => { err += String(data); });
    const timer = setTimeout(() => child.kill('SIGKILL'), 10_000);
    try {
      const status = await new Promise<{ code: number | null; signal: string | null }>((resolve, reject) => {
        child.on('error', reject); child.on('close', (code, signal) => resolve({ code, signal }));
      });
      expect({ ...status, err }).toEqual({ code: signal === 'SIGINT' ? 130 : 143, signal: null, err: '' });
      expect(out.match(/RESOURCE_CREATED/g)).toHaveLength(1);
      expect(out).toContain('RESOURCE_DESTROYED');
      expect(out).toContain('LATE_CLEANUPS_DRAINED');
      expect(out.indexOf('RESOURCE_DESTROYED')).toBeLessThan(out.indexOf('LATE_CLEANUPS_DRAINED'));
    } finally { clearTimeout(timer); child.kill('SIGKILL'); }
  }, 15_000);
});
