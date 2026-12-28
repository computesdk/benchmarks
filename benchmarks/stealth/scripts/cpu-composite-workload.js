'use strict';

/**
 * In-sandbox workload for the composite CPU benchmark (cpu-composite.bench.ts).
 *
 * Runs a fixed amount of work in each of seven components that resemble what
 * coding agents spend CPU on: parsing source, compression, JSON, regex
 * tokenizing, sorting and allocation, an interpreter-style loop, and SHA-256.
 * Each component is measured twice:
 *   single - on the main thread (per-core speed)
 *   multi  - the same work on one worker thread per logical CPU, started
 *            together; wall time covers the slowest worker
 * The script reports raw rates only. Weights and reference values live in
 * cpu-composite.ts so the score can be retuned without changing this file.
 *
 * Pure Node.js stdlib (Node 18+), no network, no files besides the results
 * mirror. Inputs are generated from a fixed seed so every provider hashes,
 * parses and compresses the same bytes.
 *
 * Protocol (parsed by cpu-composite.ts), one record per line:
 *   BENCH_META <key> <value>
 *   BENCH_RATE <single|multi> <component> <units per second>
 *   BENCH_DONE
 *   BENCH_ERROR <detail>
 * Lines are also appended to RESULTS: some exec streams drop chunks, and the
 * bench re-reads the file to recover them.
 */

const { Worker, isMainThread, parentPort } = require('node:worker_threads');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const vm = require('node:vm');
const zlib = require('node:zlib');

const RESULTS = process.env.CPU_COMPOSITE_RESULTS || '/tmp/cpu-composite-results.txt';
// Local smoke tests shrink the workload; scored runs must use 1.
const SCALE = Number(process.env.CPU_COMPOSITE_SCALE || '1');

function rng(seed) {
  let s = seed >>> 0;
  return () => {
    s = (s * 1664525 + 1013904223) >>> 0;
    return s / 0x100000000;
  };
}

// About 256 KB of JavaScript-like source: functions, objects, strings, numbers.
function makeSource() {
  const r = rng(0x5eed);
  const words = ['user', 'config', 'request', 'result', 'value', 'items', 'index', 'cache',
    'parse', 'build', 'module', 'handler', 'options', 'state', 'token', 'buffer'];
  const w = () => words[Math.floor(r() * words.length)];
  let out = '';
  for (let f = 0; out.length < 256 * 1024; f++) {
    out += (`function ${w()}_${f}(${w()}, ${w()}Opts = {}) {\n`);
    const lines = 4 + Math.floor(r() * 12);
    for (let i = 0; i < lines; i++) {
      switch (Math.floor(r() * 4)) {
        case 0: out += (`  const ${w()}${i} = ${w()}.${w()}(${Math.floor(r() * 1000)}, "${w()}-${w()}");\n`); break;
        case 1: out += (`  if (${w()}Opts.${w()} > ${(r() * 100).toFixed(2)}) { return { ${w()}: ${w()}, ok: true }; }\n`); break;
        case 2: out += (`  for (let i = 0; i < ${w()}.length; i++) { ${w()} += ${w()}[i] * ${Math.floor(r() * 9)}; }\n`); break;
        default: out += (`  // ${w()} ${w()} ${w()} ${w()}\n`);
      }
    }
    out += ('}\n\n');
  }
  return out;
}

// A package-lock-like document, about 700 KB once serialized.
function makeLockfile() {
  const r = rng(0x10c4);
  const packages = {};
  for (let i = 0; i < 2500; i++) {
    const name = `node_modules/pkg-${i.toString(36)}`;
    const deps = {};
    for (let d = 0; d < 1 + Math.floor(r() * 6); d++) deps[`pkg-${Math.floor(r() * 2500).toString(36)}`] = `^${Math.floor(r() * 9)}.${Math.floor(r() * 20)}.0`;
    packages[name] = {
      version: `${Math.floor(r() * 9)}.${Math.floor(r() * 20)}.${Math.floor(r() * 30)}`,
      resolved: `https://registry.example.org/pkg-${i.toString(36)}/-/pkg-${i}.tgz`,
      integrity: 'sha512-' + Buffer.from(Array.from({ length: 48 }, () => Math.floor(r() * 256))).toString('base64'),
      dev: r() < 0.3,
      dependencies: deps,
    };
  }
  return { name: 'app', lockfileVersion: 3, requires: true, packages };
}

const SOURCE = makeSource();
const SOURCE_BUF = Buffer.from(SOURCE);
const LOCK_TEXT = JSON.stringify(makeLockfile());
const HASH_BUF = crypto.createHash('sha512').update(SOURCE_BUF).digest().toString('hex').repeat(8192).slice(0, 1 << 20);
const HASH_INPUT = Buffer.from(HASH_BUF);
const TOKEN_RE = /[A-Za-z_$][\w$]*|\d+(?:\.\d+)?|"(?:[^"\\\n]|\\.)*"|\/\/[^\n]*|\S/g;
let sequence = 0;

// Tree-walking evaluator over a small expression language, standing in for
// interpreter-bound work (template engines, test runners, build scripts).
function makeProgram(r, depth) {
  if (depth === 0) return r() < 0.5 ? { op: 'num', v: Math.floor(r() * 10) } : { op: 'var', name: 'x' };
  const ops = ['add', 'sub', 'mul', 'max'];
  return { op: ops[Math.floor(r() * ops.length)], a: makeProgram(r, depth - 1), b: makeProgram(r, depth - 1) };
}
const PROGRAM = makeProgram(rng(0xa57), 10);
function evaluate(node, env) {
  switch (node.op) {
    case 'num': return node.v;
    case 'var': return env[node.name];
    case 'add': return (evaluate(node.a, env) + evaluate(node.b, env)) | 0;
    case 'sub': return (evaluate(node.a, env) - evaluate(node.b, env)) | 0;
    case 'mul': return Math.imul(evaluate(node.a, env), evaluate(node.b, env));
    default: return Math.max(evaluate(node.a, env), evaluate(node.b, env));
  }
}

// Each component does `reps` units of work and returns [units done, checksum].
// Units: MB of input for byte-oriented work, thousands of items otherwise.
// Rep counts target roughly 0.3 s per component on a current server core.
const COMPONENTS = {
  parse: { reps: 120, run(reps) {
    let sum = 0;
    for (let i = 0; i < reps; i++) {
      // A unique suffix defeats V8's in-process compilation cache.
      const script = new vm.Script(SOURCE + `\n// ${process.pid}-${sequence++}`);
      sum += script ? 1 : 0;
    }
    return [reps * SOURCE_BUF.length / 1e6, sum];
  } },
  zlib: { reps: 40, run(reps) {
    let sum = 0;
    for (let i = 0; i < reps; i++) {
      const packed = zlib.deflateSync(SOURCE_BUF, { level: 6 });
      sum += zlib.inflateSync(packed).length + packed.length;
    }
    return [reps * SOURCE_BUF.length / 1e6, sum];
  } },
  json: { reps: 60, run(reps) {
    let sum = 0;
    for (let i = 0; i < reps; i++) {
      const doc = JSON.parse(LOCK_TEXT);
      sum += JSON.stringify(doc).length;
    }
    return [reps * LOCK_TEXT.length / 1e6, sum];
  } },
  regex: { reps: 48, run(reps) {
    let sum = 0;
    for (let i = 0; i < reps; i++) {
      const tokens = SOURCE.match(TOKEN_RE);
      sum += tokens.length + SOURCE.replace(/\s+/g, ' ').length;
    }
    return [reps * SOURCE_BUF.length / 1e6, sum];
  } },
  sort: { reps: 4, run(reps) {
    const r = rng(0x50f7);
    let sum = 0;
    for (let i = 0; i < reps; i++) {
      const items = [];
      for (let k = 0; k < 100000; k++) items.push({ name: 'mod-' + Math.floor(r() * 1e9).toString(36), size: k });
      items.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : a.size - b.size));
      const index = new Map();
      for (const item of items) index.set(item.name, item);
      sum += index.size + items[0].size;
    }
    return [reps * 100, sum];
  } },
  interp: { reps: 300, run(reps) {
    let sum = 0;
    for (let i = 0; i < reps; i++) for (let x = 0; x < 100; x++) sum = (sum + evaluate(PROGRAM, { x })) | 0;
    return [reps * 100 / 1000, sum];
  } },
  sha256: { reps: 500, run(reps) {
    let sum = 0;
    for (let i = 0; i < reps; i++) sum += crypto.createHash('sha256').update(HASH_INPUT).digest()[0];
    return [reps * HASH_INPUT.length / 1e6, sum];
  } },
};
const NAMES = Object.keys(COMPONENTS);

function reps(name) {
  return Math.max(1, Math.round(COMPONENTS[name].reps * SCALE));
}

function timed(name, n = reps(name)) {
  const t0 = process.hrtime.bigint();
  const [units, checksum] = COMPONENTS[name].run(n);
  return { units, ms: Number(process.hrtime.bigint() - t0) / 1e6, checksum };
}

if (!isMainThread) {
  parentPort.on('message', (msg) => {
    if (msg.warm) {
      COMPONENTS[msg.warm].run(1);
      parentPort.postMessage({ ready: true });
    } else if (msg.run) {
      parentPort.postMessage(timed(msg.run));
    }
  });
  parentPort.postMessage({ ready: true });
}

function out(line) {
  process.stdout.write(line + '\n');
  fs.appendFileSync(RESULTS, line + '\n');
}

function logicalCpus() {
  return typeof os.availableParallelism === 'function' ? os.availableParallelism() : os.cpus().length;
}

function once(worker) {
  return new Promise((resolve, reject) => {
    const onMessage = (m) => { worker.off('error', reject); resolve(m); };
    worker.once('message', onMessage);
    worker.once('error', reject);
  });
}

// Every worker warms up, then all start the timed reps together. The phase
// rate is total work divided by the time until the last worker finishes.
async function multi(workers, name) {
  await Promise.all(workers.map((w) => { const p = once(w); w.postMessage({ warm: name }); return p; }));
  const t0 = process.hrtime.bigint();
  const results = await Promise.all(workers.map((w) => { const p = once(w); w.postMessage({ run: name }); return p; }));
  const ms = Number(process.hrtime.bigint() - t0) / 1e6;
  return results.reduce((s, x) => s + x.units, 0) / (ms / 1000);
}

async function main() {
  fs.writeFileSync(RESULTS, '');
  const cpus = logicalCpus();
  const model = (os.cpus()[0] && os.cpus()[0].model) || os.arch();
  out(`BENCH_META\tcpu_model\t${model.replace(/\s+/g, ' ').trim()}`);
  out(`BENCH_META\tarchitecture\t${os.arch()}`);
  out(`BENCH_META\tkernel\t${os.type()} ${os.release()}`);
  out(`BENCH_META\tnode\t${process.version}`);
  out(`BENCH_META\tlogical_cpus\t${cpus}`);
  out(`BENCH_META\tmemory_kib\t${Math.round(os.totalmem() / 1024)}`);
  out(`BENCH_META\tscale\t${SCALE}`);

  // One untimed rep first so the JIT has compiled the hot path. The work is
  // then split into three equal slices and the median slice rate reported,
  // so one interruption (a noisy neighbour, a GC pause) moves the result less.
  for (const name of NAMES) {
    COMPONENTS[name].run(1);
    const slice = Math.max(1, Math.round(reps(name) / 3));
    const rates = [0, 1, 2].map(() => {
      const m = timed(name, slice);
      return m.units / (m.ms / 1000);
    }).sort((a, b) => a - b);
    out(`BENCH_RATE\tsingle\t${name}\t${rates[1].toFixed(3)}`);
  }

  const workers = Array.from({ length: cpus }, () => new Worker(__filename));
  try {
    await Promise.all(workers.map(once));
    for (const name of NAMES) {
      out(`BENCH_RATE\tmulti\t${name}\t${(await multi(workers, name)).toFixed(3)}`);
    }
  } finally {
    await Promise.all(workers.map((w) => w.terminate()));
  }
  out('BENCH_DONE');
}

if (isMainThread) {
  main().catch((err) => {
    const line = `BENCH_ERROR\t${String(err && err.stack || err).split('\n')[0]}`;
    process.stderr.write(line + '\n');
    try { fs.appendFileSync(RESULTS, line + '\n'); } catch {}
    process.exitCode = 1;
  });
}
