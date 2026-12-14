/**
 * PUT a body to a presigned artifact upload URL, retrying transient failures.
 *
 * The platform writes the artifact row when it mints the URL, so a PUT that
 * never lands leaves a registered-but-empty artifact. Strict readers (the
 * platform's matrix API) then reject the whole run, not just this slice.
 * The URL stays valid until it expires, so retrying the PUT is safe;
 * registering again would only add another empty row.
 */

const RETRY_DELAYS_MS = [1_000, 3_000];

function isRetryableStatus(status: number): boolean {
  return status >= 500 || status === 408 || status === 429;
}

function describe(error: unknown): string {
  if (error instanceof Error && (error.name === 'TimeoutError' || error.name === 'AbortError')) return 'timed out';
  if (!(error instanceof Error)) return String(error);
  const cause = error.cause instanceof Error ? error.cause.message : undefined;
  return cause ? `${error.message}: ${cause}` : error.message;
}

export async function putPresigned(
  url: string,
  body: string,
  contentType: string,
  timeoutMs: number,
): Promise<void> {
  for (let attempt = 1; ; attempt++) {
    let reason: string;
    let retryable = true;
    try {
      const res = await fetch(url, {
        method: 'PUT',
        headers: { 'Content-Type': contentType },
        body,
        signal: AbortSignal.timeout(timeoutMs),
      });
      if (res.ok) return;
      await res.body?.cancel().catch(() => {});
      reason = `HTTP ${res.status}`;
      retryable = isRetryableStatus(res.status);
    } catch (error) {
      reason = describe(error);
    }
    const delay = RETRY_DELAYS_MS[attempt - 1];
    if (!retryable || delay === undefined) {
      throw new Error(`artifact upload failed after ${attempt} attempt${attempt === 1 ? '' : 's'}: ${reason}`);
    }
    console.warn(`[artifact] upload attempt ${attempt} failed (${reason}); retrying in ${delay}ms`);
    await new Promise((resolve) => setTimeout(resolve, delay));
  }
}
