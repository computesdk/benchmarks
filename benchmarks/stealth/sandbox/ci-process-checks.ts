import { randomUUID } from 'node:crypto';
import { shellQuote } from './ci-runtime.js';

type Exec = (
  command: string,
  options?: { timeoutMs?: number; background?: boolean },
) => Promise<{ exitCode: number; stdout: string; stderr: string }>;

export function execResponseTimeoutMs(commandTimeoutMs: number): number {
  return commandTimeoutMs + 15_000;
}

function waitFor(file: string, seconds = 10): string {
  return `left=${seconds}; while [ ! -f ${file} ] && [ "$left" -gt 0 ]; do sleep 1; left=$((left - 1)); done; test -f ${file} || exit 1`;
}

export async function checkConcurrentExec(exec: Exec): Promise<{ wallMs: number; overlapped: boolean }> {
  const root = '/tmp/ci-cap-' + randomUUID();
  const start = Date.now();
  try {
    // Whichever command starts first can only pass if its peer also runs before it exits.
    const legs = await Promise.allSettled(['a', 'b'].map((name, i) => {
      const peer = i === 0 ? 'b' : 'a';
      return exec(`touch ${root}-${name} || exit 1; ${waitFor(root + '-' + peer)}; sleep ${i === 0 ? 2 : 4}; echo leg-${name}`, { timeoutMs: 30_000 });
    }));
    for (const [i, leg] of legs.entries()) {
      if (leg.status === 'rejected') throw leg.reason;
      const expected = i === 0 ? 'leg-a' : 'leg-b';
      if (leg.value.exitCode !== 0 || !leg.value.stdout.split(/\r?\n/).includes(expected)) {
        throw new Error(`concurrent exec: ${expected} did not observe its peer and finish`);
      }
    }
    return { wallMs: Date.now() - start, overlapped: true };
  } finally {
    await exec(`rm -f ${root}-a ${root}-b`).catch(() => {});
  }
}

export async function checkDetachedExec(exec: Exec, nativeBackground: boolean): Promise<void> {
  const root = '/tmp/ci-cap-' + randomUUID();
  const marker = 'detached-ok-9f3c';
  const launchTimeoutMs = nativeBackground ? 30_000 : 15_000;
  const readTimeoutMs = 15_000;
  // The release file may arrive late in either the launch response or the next request.
  const releaseWaitSeconds = Math.ceil((execResponseTimeoutMs(launchTimeoutMs) + execResponseTimeoutMs(readTimeoutMs)) / 1000);
  // The caller releases the worker after launch returns. A provider that silently
  // runs background commands in the foreground cannot earn a pass.
  const worker = `${waitFor(root + '-release', releaseWaitSeconds)}; sleep 3; echo ${marker} > ${root}-tmp && mv ${root}-tmp ${root}-result`;
  try {
    const launch = nativeBackground
      ? await exec(worker, { background: true, timeoutMs: launchTimeoutMs })
      : await exec(`nohup setsid sh -c ${shellQuote(worker)} >/dev/null 2>&1 </dev/null & echo launched`, { timeoutMs: launchTimeoutMs });
    if (launch.exitCode !== 0) throw new Error('detached launch failed');
    const read = await exec(`touch ${root}-release || exit 1; ${waitFor(root + '-result')}; cat ${root}-result`, { timeoutMs: readTimeoutMs });
    if (read.exitCode !== 0 || read.stdout.trim() !== marker) {
      throw new Error('detached command did not finish after launch returned');
    }
  } finally {
    await exec(`rm -f ${root}-release ${root}-result ${root}-tmp`).catch(() => {});
  }
}
