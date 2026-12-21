const flushed = (stream: NodeJS.WriteStream) =>
  new Promise<void>((resolve) => {
    if (stream.writableLength === 0) resolve();
    else stream.write('', () => resolve());
  });

/**
 * Exit once stdout and stderr have handed off everything written so far.
 * `process.exit` alone drops whatever a piped stdout hasn't written yet, which
 * cut `bench … --json | jq` output off at 64 KB.
 */
export async function exitWhenFlushed(code: number): Promise<never> {
  await Promise.all([flushed(process.stdout), flushed(process.stderr)]);
  return process.exit(code);
}
