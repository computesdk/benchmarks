/**
 * Scoring, parsing and upload helpers for cpu-composite.bench.ts. No imports,
 * so tests/stealth/cpu-local/composite.test.mjs can load this file directly.
 *
 * The in-sandbox workload (scripts/cpu-composite-workload.js) reports one raw
 * rate per component and phase. The composite index is a weighted geometric
 * mean of each rate divided by its reference value, times 100. A machine that
 * matches every reference scores 100; one twice as fast on every component
 * scores 200. Because the mean is geometric, the ratio between two machines
 * does not depend on the reference values, only on the weights: references
 * just set the scale.
 */

export interface CompositeComponent {
  /** Weight in the geometric mean. All weights sum to 1. */
  weight: number;
  /** Rate that maps to an index of 100, in the component's unit. */
  reference: number;
  unit: string;
  description: string;
}

/**
 * References are round numbers near the geometric mean of single-thread rates
 * measured with Node 24 on idle EC2 c6i, i7i and m7a instances (Ice Lake,
 * Emerald Rapids and Zen 4), so one current x86 cloud vCPU running alone scores
 * about 100. SHA-256's reference assumes the CPU's SHA instructions are
 * available, which is the common case.
 */
export const COMPONENTS: Readonly<Record<string, CompositeComponent>> = {
  parse: { weight: 0.15, reference: 75, unit: 'MB/s', description: 'compile 256 KB of JavaScript with V8 (vm.Script)' },
  zlib: { weight: 0.15, reference: 30, unit: 'MB/s', description: 'deflate (level 6) and inflate the same source' },
  json: { weight: 0.15, reference: 150, unit: 'MB/s', description: 'JSON.parse and JSON.stringify a 700 KB lockfile-like document' },
  regex: { weight: 0.15, reference: 70, unit: 'MB/s', description: 'tokenize the source with a regex and collapse whitespace' },
  sort: { weight: 0.15, reference: 1400, unit: 'k items/s', description: 'allocate 100k records, sort by string key, index in a Map' },
  interp: { weight: 0.15, reference: 100, unit: 'k evals/s', description: 'tree-walking evaluation of a 2k-node expression' },
  sha256: { weight: 0.1, reference: 1500, unit: 'MB/s', description: 'SHA-256 of a 1 MiB buffer (node:crypto)' },
};

export const COMPONENT_NAMES = Object.keys(COMPONENTS);
export const PHASES = ['single', 'multi'] as const;
export type Phase = (typeof PHASES)[number];

/** Weighted geometric mean of rate/reference, times 100. Undefined if any rate is missing or not positive. */
export function compositeIndex(rates: Record<string, number | undefined>): number | undefined {
  let logSum = 0;
  for (const [name, c] of Object.entries(COMPONENTS)) {
    const rate = rates[name];
    if (rate === undefined || !Number.isFinite(rate) || rate <= 0) return undefined;
    logSum += c.weight * Math.log(rate / c.reference);
  }
  return 100 * Math.exp(logSum);
}

export interface ParsedCompositeOutput {
  rates: Record<Phase, Record<string, number>>;
  meta: Record<string, string>;
  done: boolean;
  error: string | null;
}

export function parseCompositeOutput(output: string): ParsedCompositeOutput {
  const parsed: ParsedCompositeOutput = { rates: { single: {}, multi: {} }, meta: {}, done: false, error: null };
  for (const raw of output.split('\n')) {
    // Strip CR: some providers return CRLF line endings.
    const line = raw.replace(/\r+$/, '');
    const parts = line.split('\t');
    if (parts[0] === 'BENCH_RATE') {
      const [, phase, name, value] = parts;
      const rate = Number(value);
      if (parts.length !== 4 || !(PHASES as readonly string[]).includes(phase) || !COMPONENT_NAMES.includes(name) ||
        !/^\d+(\.\d+)?$/.test(value) || !(rate > 0)) {
        parsed.error ??= `invalid BENCH_RATE record: ${line.slice(0, 200)}`;
        continue;
      }
      const rates = parsed.rates[phase as Phase];
      if (Object.hasOwn(rates, name) && rates[name] !== rate) parsed.error ??= `conflicting BENCH_RATE record: ${phase} ${name}`;
      rates[name] = rate;
    } else if (parts[0] === 'BENCH_META' && parts.length >= 3) {
      parsed.meta[parts[1]] = parts.slice(2).join('\t');
    } else if (line === 'BENCH_DONE') {
      parsed.done = true;
    } else if (parts[0] === 'BENCH_ERROR') {
      parsed.error ??= parts.slice(1).join(': ') || 'benchmark reported BENCH_ERROR';
    }
  }
  return parsed;
}

export function compositeOutputComplete(parsed: ParsedCompositeOutput): boolean {
  return parsed.done && parsed.meta.logical_cpus !== undefined &&
    PHASES.every((phase) => COMPONENT_NAMES.every((name) => parsed.rates[phase][name] !== undefined));
}

/** Union of two parses of the same run (streamed stdout and the results file). */
export function mergeCompositeOutput(a: ParsedCompositeOutput, b: ParsedCompositeOutput): ParsedCompositeOutput {
  const merged: ParsedCompositeOutput = {
    rates: { single: { ...a.rates.single }, multi: { ...a.rates.multi } },
    meta: { ...a.meta, ...b.meta },
    done: a.done || b.done,
    error: a.error ?? b.error,
  };
  for (const phase of PHASES) {
    for (const [name, rate] of Object.entries(b.rates[phase])) {
      if (Object.hasOwn(merged.rates[phase], name) && merged.rates[phase][name] !== rate) {
        merged.error ??= `conflicting ${phase} ${name} rate between stdout and results file`;
      }
      merged.rates[phase][name] = rate;
    }
  }
  return merged;
}

/**
 * Shell commands that write `content` to `path`, each under `maxBytes`. Some
 * providers cap one exec command at 4096 bytes (miosa), so the workload is
 * appended in line-aligned chunks through quoted heredocs.
 */
export function uploadCommands(content: string, path: string, marker: string, maxBytes = 3800): string[] {
  const overhead = Buffer.byteLength(`cat >> ${path} <<'${marker}'\n\n${marker}\n`);
  const lines = content.split('\n');
  const chunks: string[] = [];
  let current = '';
  for (const line of lines) {
    if (line === marker) throw new Error('heredoc marker appears in workload');
    const next = current === '' ? line : current + '\n' + line;
    if (Buffer.byteLength(next) + overhead > maxBytes && current !== '') {
      chunks.push(current);
      current = line;
    } else {
      current = next;
    }
    if (Buffer.byteLength(current) + overhead > maxBytes) throw new Error('workload line too long for one upload chunk');
  }
  if (current !== '') chunks.push(current);
  return chunks.map((chunk, i) => `cat ${i === 0 ? '>' : '>>'} ${path} <<'${marker}'\n${chunk}\n${marker}`);
}
