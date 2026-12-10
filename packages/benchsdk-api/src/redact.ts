// Keeps credentials out of everything a benchmark sends to the platform:
// task results, lifecycle errors and artifacts (worker logs). Subscribers can
// read those, so a provider SDK that echoes its API key into an error message
// must not publish it.

import { gunzipSync, gzipSync } from 'node:zlib';

/** Where the vault loader (load-vault-secrets.sh) lists the names it exported. */
export const REDACT_ENV_LIST = 'BENCH_REDACT_ENV';

const REDACTED = '[redacted]';

/** Shorter values are too likely to be ordinary text (`us`, `true`) to redact everywhere. */
const MIN_SECRET_LENGTH = 8;

/** Name segments that mark an env var as a credential, e.g. BL_API_KEY, NSC_TOKEN. */
const SECRET_NAME_SEGMENTS = new Set([
  'KEY',
  'APIKEY',
  'TOKEN',
  'SECRET',
  'PASSWORD',
  'PASSWD',
  'CREDENTIAL',
  'CREDENTIALS',
  'AUTH',
]);

/**
 * Names shaped like a credential that hold an identifier instead. RUN_KEY is
 * the GitHub run id the workflows pass as the run's get-or-create key;
 * redacting it would send every keyed run the same key.
 */
const NOT_SECRET_NAMES = new Set(['RUN_KEY']);

/** A run id, port or count: never a credential, and it appears in results as a number. */
const DIGITS_ONLY = /^[\d-]+$/;

function looksSecret(name: string, value: string): boolean {
  const upper = name.toUpperCase();
  if (NOT_SECRET_NAMES.has(upper) || DIGITS_ONLY.test(value)) return false;
  return upper.split('_').some((segment) => SECRET_NAME_SEGMENTS.has(segment));
}

/**
 * The env values to redact: every var whose name looks like a credential, plus
 * every name the vault loader listed in BENCH_REDACT_ENV (which catches
 * vault-held values with ordinary names, like BL_WORKSPACE).
 */
export function secretValuesFromEnv(env: Record<string, string | undefined>): string[] {
  const listed = new Set(
    (env[REDACT_ENV_LIST] ?? '')
      .split(',')
      .map((name) => name.trim())
      .filter(Boolean),
  );
  const values = new Set<string>();
  for (const [name, value] of Object.entries(env)) {
    if (name === REDACT_ENV_LIST || !value || value.length < MIN_SECRET_LENGTH) continue;
    if (listed.has(name) || looksSecret(name, value)) values.add(value);
  }
  return [...values];
}

/** Every form a secret can take in a body: raw, JSON-escaped and URL-encoded. */
function variantsOf(secret: string): string[] {
  return [secret, JSON.stringify(secret).slice(1, -1), encodeURIComponent(secret)];
}

/** Replaces each secret (in any of its forms) with `[redacted]`. */
export function createSecretRedactor(secrets: readonly string[]): (text: string) => string {
  // Longest first, so a secret that extends another is replaced whole.
  const needles = [...new Set(secrets.filter((s) => s.length >= MIN_SECRET_LENGTH).flatMap(variantsOf))].sort(
    (a, b) => b.length - a.length,
  );
  if (needles.length === 0) return (text) => text;
  return (text) => {
    let out = text;
    for (const needle of needles) {
      if (out.includes(needle)) out = out.split(needle).join(REDACTED);
    }
    return out;
  };
}

/** The redactor for this process's environment; a no-op where there is no `process`. */
export function createEnvSecretRedactor(): (text: string) => string {
  return createSecretRedactor(typeof process === 'undefined' ? [] : secretValuesFromEnv(process.env));
}

const utf8 = new TextDecoder('utf-8', { fatal: true });

function isGzip(contentType: string | undefined): boolean {
  return /gzip/i.test(contentType ?? '');
}

/**
 * Redacts an upload body that is text: a string, UTF-8 bytes, or gzipped
 * UTF-8 (decompressed, redacted, recompressed). Other binary bodies and
 * streams pass through unchanged.
 */
export function redactBody(body: BodyInit, contentType: string | undefined, redact: (text: string) => string): BodyInit {
  if (typeof body === 'string') return redact(body);
  if (!(body instanceof Uint8Array || body instanceof ArrayBuffer)) return body;
  const bytes = body instanceof Uint8Array ? body : new Uint8Array(body);
  const gzipped = isGzip(contentType);
  let text: string;
  try {
    text = utf8.decode(gzipped ? gunzipSync(bytes) : bytes);
  } catch {
    return body;
  }
  const redacted = redact(text);
  if (redacted === text) return body;
  return gzipped ? gzipSync(redacted) : redacted;
}
