// Local-only checks for the composite CPU benchmark: runs the real workload at
// a small scale and checks scoring, parsing and the chunked upload. No
// providers, credentials or npm modules.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import {
  COMPONENTS,
  COMPONENT_NAMES,
  compositeIndex,
  compositeOutputComplete,
  mergeCompositeOutput,
  parseCompositeOutput,
  uploadCommands,
} from '../../../benchmarks/stealth/sandbox/cpu-composite.ts';

const workloadUrl = new URL('../../../benchmarks/stealth/scripts/cpu-composite-workload.js', import.meta.url);
const workload = fs.readFileSync(workloadUrl, 'utf8');
const references = Object.fromEntries(Object.entries(COMPONENTS).map(([k, c]) => [k, c.reference]));

test('weights sum to 1 and SHA-256 is a minority component', () => {
  const total = Object.values(COMPONENTS).reduce((s, c) => s + c.weight, 0);
  assert.ok(Math.abs(total - 1) < 1e-9);
  assert.ok(COMPONENTS.sha256.weight <= 0.1);
});

test('index is 100 at the references and scales with uniform speedups', () => {
  assert.ok(Math.abs(compositeIndex(references) - 100) < 1e-9);
  const twice = Object.fromEntries(Object.entries(references).map(([k, v]) => [k, v * 2]));
  assert.ok(Math.abs(compositeIndex(twice) - 200) < 1e-9);
});

test('one component moves the index by at most its weight', () => {
  const fastSha = { ...references, sha256: references.sha256 * 4 };
  assert.ok(Math.abs(compositeIndex(fastSha) - 100 * 4 ** COMPONENTS.sha256.weight) < 1e-9);
});

test('references put measured current x86 vCPUs near 100', () => {
  // Mean single-thread rates from five runs each, Node 24.24.0, idle EC2 .2xlarge instances.
  const measured = {
    'c6i (Ice Lake)': { parse: 66.4, zlib: 29.3, json: 133, regex: 66.6, sort: 1207, interp: 84.2, sha256: 1330 },
    'i7i (Emerald Rapids)': { parse: 82.9, zlib: 31.9, json: 174, regex: 80.1, sort: 1522, interp: 106, sha256: 1862 },
    'm7a (Zen 4)': { parse: 81.3, zlib: 28.3, json: 133, regex: 69.4, sort: 1462, interp: 102, sha256: 1814 },
  };
  for (const [machine, rates] of Object.entries(measured)) {
    const index = compositeIndex(rates);
    assert.ok(index > 80 && index < 125, `${machine} scores ${index.toFixed(0)}`);
  }
});

test('missing or nonpositive rates give no index', () => {
  const { sort, ...missing } = references;
  assert.equal(compositeIndex(missing), undefined);
  assert.equal(compositeIndex({ ...references, sort: 0 }), undefined);
});

test('parser rejects malformed rate records', () => {
  for (const bad of ['BENCH_RATE\tsingle\tparse\t-1', 'BENCH_RATE\tsingle\tparse\tNaN', 'BENCH_RATE\tsingle\tparse\t1e3',
    'BENCH_RATE\tboth\tparse\t1', 'BENCH_RATE\tsingle\tunknown\t1', 'BENCH_RATE\tsingle\tparse\t0']) {
    assert.ok(parseCompositeOutput(bad + '\nBENCH_DONE').error, bad);
  }
});

test('results file fills in lines the stream dropped', () => {
  const full = COMPONENT_NAMES.flatMap((n) => [`BENCH_RATE\tsingle\t${n}\t1`, `BENCH_RATE\tmulti\t${n}\t4`]);
  const meta = 'BENCH_META\tlogical_cpus\t4';
  const streamed = parseCompositeOutput([meta, ...full.slice(0, 5)].join('\r\n'));
  assert.equal(compositeOutputComplete(streamed), false);
  const merged = mergeCompositeOutput(streamed, parseCompositeOutput([meta, ...full, 'BENCH_DONE'].join('\n')));
  assert.equal(merged.error, null);
  assert.equal(compositeOutputComplete(merged), true);
});

test('upload commands fit the 4096-byte exec cap and rebuild the file exactly', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cpu-composite-'));
  try {
    const target = path.join(dir, 'workload.js');
    const commands = uploadCommands(workload, target, '__CPU_COMPOSITE_TEST__');
    assert.ok(commands.length > 1);
    for (const cmd of commands) {
      assert.ok(Buffer.byteLength(cmd) < 3900, `command is ${Buffer.byteLength(cmd)} bytes`);
      execFileSync('sh', ['-c', cmd]);
    }
    assert.equal(fs.readFileSync(target, 'utf8'), workload + '\n');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('workload emits a complete record at a small scale', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cpu-composite-'));
  try {
    // .cjs: the repo's package.json makes .js files ES modules.
    const script = path.join(dir, 'workload.cjs');
    const results = path.join(dir, 'results.txt');
    fs.writeFileSync(script, workload);
    const stdout = execFileSync(process.execPath, [script], {
      env: { PATH: process.env.PATH, CPU_COMPOSITE_SCALE: '0.02', CPU_COMPOSITE_RESULTS: results },
      encoding: 'utf8',
      timeout: 120_000,
    });
    const parsed = parseCompositeOutput(stdout);
    assert.equal(parsed.error, null);
    assert.equal(compositeOutputComplete(parsed), true);
    assert.equal(parsed.meta.scale, '0.02');
    assert.ok(compositeIndex(parsed.rates.single) > 0);
    assert.ok(compositeIndex(parsed.rates.multi) > 0);
    assert.deepEqual(parseCompositeOutput(fs.readFileSync(results, 'utf8')).rates, parsed.rates);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
