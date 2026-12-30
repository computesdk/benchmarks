/**
 * Keyless tests for the cloud-computer persistence suite. No provider creds:
 * the parser/digest/lifetime units plus a fake-sandbox fixture that drives the
 * exported `task()` through its capability paths. IDLE_MINUTES=0 keeps the
 * idle wait out of the test wall clock.
 *
 *   pnpm stealth:test:cloud-computer
 */

import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type { TaskContext } from '@benchsdk/runner';
import type { ProviderConfig } from '../sandbox/types.js';

process.env.IDLE_MINUTES = '0';

const {
  FP_DONE_PREFIX,
  FP_ERROR_PREFIX,
  FP_PREFIX,
  cloudComputerLifetime,
  expectedWorkDigest,
  fingerprintRoot,
  parseFingerprint,
  projectDirFor,
  relativeToWorkdir,
  TOOLCHAIN_PROBE_CMD,
  WORK_SCRIPT,
  workCanonical,
} = await import('./cloud-computer.js');
const { task } = await import('./cloud-computer-persistence.bench.js');

// --- fingerprint line parser ------------------------------------------------

const hexA = 'a'.repeat(64);
const hexB = 'b'.repeat(64);
const hexC = 'c'.repeat(64);

const parsed = parseFingerprint(
  [
    `${FP_PREFIX}b.js ${hexB}`,
    `${FP_DONE_PREFIX}2`,
    `${FP_PREFIX}malformed`,
    `${FP_PREFIX}c.js nothex`,
    'garbage',
    `${FP_PREFIX}d.js ${hexC}`,
    `${FP_ERROR_PREFIX}boom`,
  ].join('\n'),
);
assert.deepEqual(parsed.entries.map((entry) => entry.path), ['b.js', 'd.js']);
assert.equal(parsed.count, 2);
assert.equal(parsed.error, 'boom');
assert.equal(parsed.malformed.length, 2, 'entry-shaped lines with a bad digest are rejected');

// --- root digest ------------------------------------------------------------

const forward = [
  { path: 'package.json', hex: hexA },
  { path: 'node_modules/mitt/index.js', hex: hexB },
  { path: 'package-lock.json', hex: hexC },
];
const reversed = [...forward].reverse();
assert.equal(fingerprintRoot(forward), fingerprintRoot(reversed), 'root is order-independent');
assert.notEqual(
  fingerprintRoot(forward),
  fingerprintRoot([{ path: 'package.json', hex: hexB }, ...forward.slice(1)]),
  'a changed file digest changes the root',
);

// --- expectedWorkDigest matches what work.mjs prints ------------------------

assert.equal(
  expectedWorkDigest(),
  createHash('sha256').update(workCanonical()).digest('hex'),
);

function runWorkScript(): string {
  const dir = mkdtempSync(path.join(tmpdir(), 'cloud-computer-work-'));
  try {
    const mittDir = path.join(dir, 'node_modules', 'mitt');
    mkdirSync(mittDir, { recursive: true });
    writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ type: 'module' }));
    writeFileSync(
      path.join(mittDir, 'package.json'),
      JSON.stringify({ name: 'mitt', version: '3.0.1', type: 'module', main: 'index.js', exports: './index.js' }),
    );
    writeFileSync(
      path.join(mittDir, 'index.js'),
      'export default function mitt() {\n' +
        '  const handlers = {};\n' +
        '  return {\n' +
        '    on(type, fn) { (handlers[type] ||= []).push(fn); },\n' +
        '    emit(type, evt) { (handlers[type] || []).forEach((fn) => fn(evt)); },\n' +
        '  };\n' +
        '}\n',
    );
    writeFileSync(path.join(dir, 'work.mjs'), WORK_SCRIPT);
    return execFileSync('node', ['work.mjs'], { cwd: dir, encoding: 'utf8' });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

assert.match(runWorkScript(), new RegExp(`CC_WORK_OK ${expectedWorkDigest()}`));

// --- cloudComputerLifetime capping ------------------------------------------

const unknown = cloudComputerLifetime('luxor', 600_000);
assert.equal(unknown.lifetimeMs, 600_000);
assert.equal(unknown.source, 'requested');
assert.equal(unknown.maxLifetimeMs, null);
assert.equal(unknown.covered, true);

const e2b = cloudComputerLifetime('e2b', 600_000);
assert.equal(e2b.lifetimeMs, 600_000);
assert.equal(e2b.source, 'table');
assert.equal(e2b.covered, true);

const sdkShorter = cloudComputerLifetime('x', 600_000, { maxMs: 120_000 });
assert.equal(sdkShorter.lifetimeMs, 120_000);
assert.equal(sdkShorter.maxLifetimeMs, 120_000);
assert.equal(sdkShorter.source, 'sdk');
assert.equal(sdkShorter.covered, false);

const tableShorter = cloudComputerLifetime('e2b', 25 * 3_600_000);
assert.equal(tableShorter.lifetimeMs, 24 * 3_600_000);
assert.equal(tableShorter.covered, false);

// --- project-dir path normalization -----------------------------------------

assert.equal(projectDirFor('/', 'run'), '/cloud-computer-bench-run');
assert.equal(projectDirFor(' /root/ ', 'run'), '/root/cloud-computer-bench-run');
assert.equal(
  projectDirFor('/Users/offstage123/offstage-sandbox/sbx_1', 'run'),
  '/Users/offstage123/offstage-sandbox/sbx_1/cloud-computer-bench-run',
);
assert.equal(relativeToWorkdir('/', '/cloud-computer-bench-run'), 'cloud-computer-bench-run');
assert.equal(relativeToWorkdir('/root', '/root/cloud-computer-bench-run'), 'cloud-computer-bench-run');
assert.equal(
  relativeToWorkdir('/Users/offstage123/offstage-sandbox/sbx_1', '/Users/offstage123/offstage-sandbox/sbx_1/cloud-computer-bench-run'),
  'cloud-computer-bench-run',
);

// --- fake-sandbox fixture ---------------------------------------------------

interface FixtureOptions {
  getById?: 'undefined' | 'null' | 'same' | 'changed';
  npmAvailable?: boolean;
  installFails?: boolean;
  drift?: boolean;
  workdir?: string;
  rejectAbsolutePaths?: boolean;
  writeAlwaysFails?: boolean;
}

const PACKAGE_JSON_HEX = '1'.repeat(64);
const LOCK_HEX = '2'.repeat(64);
const MITT_HEX = '3'.repeat(64);
const MITT_DRIFTED_HEX = '4'.repeat(64);

function fpOutput(entries: [string, string][]): string {
  return (
    entries.map(([p, hex]) => `${FP_PREFIX}${p} ${hex}`).join('\n') +
    `\n${FP_DONE_PREFIX}${entries.length}\n`
  );
}

async function runFixture(options: FixtureOptions = {}) {
  const stepNames: string[] = [];
  let destroyCount = 0;
  let fingerprintCalls = 0;
  const workdir = options.workdir ?? '/root';
  const mkdirPaths: string[] = [];
  const writePaths: string[] = [];
  const offstageError = (p: string) =>
    `Offstage: readFile and writeFile take a path relative to the sandbox root, not the absolute path ${p}. ` +
    'To reach a file elsewhere on the Mac, write or read it under the root and move or copy it with runCommand.';

  const pre: [string, string][] = [
    ['package-lock.json', LOCK_HEX],
    ['package.json', PACKAGE_JSON_HEX],
    ['node_modules/mitt/index.js', MITT_HEX],
  ];
  const post: [string, string][] = options.drift
    ? [
        ['package-lock.json', LOCK_HEX],
        ['package.json', PACKAGE_JSON_HEX],
        ['node_modules/mitt/index.js', MITT_DRIFTED_HEX],
      ]
    : pre;

  const runCommand = async (command: string) => {
    if (command === 'pwd') return { exitCode: 0, stdout: `${workdir}\n`, stderr: '' };
    if (command === TOOLCHAIN_PROBE_CMD) {
      return { exitCode: options.npmAvailable === false ? 1 : 0, stdout: '', stderr: '' };
    }
    if (command.includes('npm install')) return { exitCode: options.installFails ? 1 : 0, stdout: '', stderr: '' };
    if (command.includes('fingerprint.mjs')) {
      fingerprintCalls += 1;
      return { exitCode: 0, stdout: fingerprintCalls === 1 ? fpOutput(pre) : fpOutput(post), stderr: '' };
    }
    if (command.includes('work.mjs')) {
      return { exitCode: 0, stdout: `CC_WORK_OK ${expectedWorkDigest()}\n`, stderr: '' };
    }
    return { exitCode: 0, stdout: '', stderr: '' };
  };

  // Track mkdir'd dirs so writeFile can enforce that the parent exists first:
  // adapters do not create parent directories on write, so a missing mkdir in
  // the bench must fail the install rather than silently pass the fixture.
  const createdDirs = new Set<string>();
  const resolveAbs = (p: string) =>
    path.posix.normalize(p.startsWith('/') ? p : path.posix.join(workdir, p));
  const makeSandbox = (id: string) => ({
    sandboxId: id,
    provider: 'fixture',
    filesystem: {
      mkdir: async (dir: string) => {
        mkdirPaths.push(dir);
        if (options.rejectAbsolutePaths && dir.startsWith('/')) throw new Error(offstageError(dir));
        createdDirs.add(resolveAbs(dir));
      },
      writeFile: async (filePath: string) => {
        writePaths.push(filePath);
        if (options.writeAlwaysFails) throw new Error('write always fails');
        if (options.rejectAbsolutePaths && filePath.startsWith('/')) throw new Error(offstageError(filePath));
        const parent = path.posix.dirname(resolveAbs(filePath));
        if (!createdDirs.has(parent)) {
          throw new Error(`writeFile before mkdir: ${parent}`);
        }
      },
      readFile: async () => '',
      exists: async () => false,
    },
    runCommand,
    destroy: async () => {
      destroyCount += 1;
    },
  });

  const createdSandbox = makeSandbox('cloud-comp-1');
  const freshSandbox = makeSandbox(options.getById === 'changed' ? 'cloud-comp-2' : 'cloud-comp-1');

  const compute: any = {
    sandbox: {
      create: async () => createdSandbox,
      destroy: async () => {
        destroyCount += 1;
      },
    },
  };
  if (options.getById !== 'undefined') {
    compute.sandbox.getById = async () => (options.getById === 'null' ? null : freshSandbox);
  }

  const participant: ProviderConfig = {
    name: 'fixture',
    requiredEnvVars: [],
    sandboxOptions: {},
    createCompute: () => compute,
  };

  const measured: Record<string, unknown> = {};
  const ctx: TaskContext<ProviderConfig> = {
    participant,
    taskIndex: 0,
    step: (async (name: string, fn: () => unknown) => {
      stepNames.push(name);
      return fn();
    }) as TaskContext<ProviderConfig>['step'],
    measure: (data: Record<string, unknown>) => {
      Object.assign(measured, data);
    },
    log: () => {},
  };

  const result = await task(ctx);
  return {
    data: (result?.data ?? {}) as Record<string, any>,
    stepNames,
    measured,
    destroyCount: () => destroyCount,
    mkdirPaths,
    writePaths,
  };
}

// (a) happy path: survive idle, reattach, byte-identical install, work runs.
{
  const { data, stepNames, destroyCount } = await runFixture();
  assert.equal(data.survived, 1, 'happy path survives');
  assert.equal(data.workOk, 1, 'happy path imports the installed package');
  assert.equal(data.fingerprintDrift, 0);
  assert.equal(destroyCount(), 1, 'destroyed exactly once');
  assert.deepEqual(stepNames, [
    'create',
    'install',
    'fingerprint',
    'idle',
    'reattach',
    'verify',
    'work',
    'destroy',
  ]);
}

// (b) getById undefined: capability result, still destroyed once.
{
  const { data, stepNames, destroyCount } = await runFixture({ getById: 'undefined' });
  assert.equal(data.reattachSupported, 0);
  assert.equal(data.survived, 0);
  assert.equal(data.workOk, 0);
  assert.equal(destroyCount(), 1);
  assert.ok(stepNames.includes('idle'), 'idle still ran before the unsupported reattach');
  assert.ok(!stepNames.includes('verify'), 'verify skipped without a handle');
}

// (c) getById returns null: the box is gone.
{
  const { data, destroyCount } = await runFixture({ getById: 'null' });
  assert.equal(data.reattachSupported, 1);
  assert.equal(data.boxGone, 1);
  assert.equal(data.survived, 0);
  assert.equal(destroyCount(), 1);
}

// (d) a sandbox id change is a same-sandbox violation, never adopted.
{
  const { data } = await runFixture({ getById: 'changed' });
  assert.equal(data.sameSandboxViolation, 1);
  assert.equal(data.survived, 0);
}

// (e) fingerprint drift after idle fails survival.
{
  const { data } = await runFixture({ drift: true });
  assert.equal(data.survived, 0);
  assert.ok(data.fingerprintDrift > 0, 'drift counted the changed file');
}

// (f) no node/npm: toolchain recorded missing, idle skipped, still destroyed.
{
  const { data, stepNames, destroyCount } = await runFixture({ npmAvailable: false });
  assert.equal(data.installToolAvailable, 0);
  assert.equal(data.installOk, 0);
  assert.equal(data.idleMs, 0);
  assert.ok(!stepNames.includes('idle'), 'no idle wait without a toolchain');
  assert.deepEqual(stepNames, ['create', 'install', 'destroy']);
  assert.equal(destroyCount(), 1);
}

// (g) npm install fails: nothing after install runs, and the install error is
// what lands in the record (not a later fingerprint/verify error).
{
  const { data, stepNames, destroyCount } = await runFixture({ installFails: true });
  assert.equal(data.installToolAvailable, 1, 'toolchain was available');
  assert.equal(data.installOk, 0);
  assert.equal(data.survived, 0);
  assert.equal(data.idleMs, 0);
  assert.ok(!stepNames.includes('idle'), 'no idle wait after a failed install');
  assert.ok(!stepNames.includes('reattach'), 'no reattach after a failed install');
  assert.ok(!stepNames.includes('verify'), 'no verify after a failed install');
  assert.ok(!stepNames.includes('work'), 'no work after a failed install');
  assert.deepEqual(stepNames, ['create', 'install', 'destroy']);
  assert.match(String(data.error), /npm install exited 1/, 'the install failure is the recorded error');
  assert.equal(destroyCount(), 1);
}

// (h) root workdir: no double-slash project dir, mkdir gets the exact path.
{
  const { data, mkdirPaths } = await runFixture({ workdir: '/' });
  assert.ok(!String(data.projectDir).includes('//'), 'root workdir never produces //');
  assert.ok(
    String(data.projectDir).startsWith('/cloud-computer-bench-'),
    `root workdir projectDir starts at root: ${data.projectDir}`,
  );
  assert.deepEqual(mkdirPaths, [data.projectDir], 'mkdir called with exactly the normalized projectDir');
  assert.equal(data.survived, 1, 'root workdir still survives');
}

// (i) Offstage-style sandbox rejecting absolute filesystem paths: relative retry.
{
  const workdir = '/Users/offstage123/offstage-sandbox/sbx_1';
  const { data, writePaths, destroyCount } = await runFixture({
    rejectAbsolutePaths: true,
    workdir,
  });
  const relProjectDir = relativeToWorkdir(workdir, String(data.projectDir));
  assert.ok(
    relProjectDir.startsWith('cloud-computer-bench-') && !relProjectDir.startsWith('/'),
    `relative project dir is root-relative: ${relProjectDir}`,
  );
  const relativeWrites = writePaths.filter((p) => !p.startsWith('/'));
  assert.deepEqual(
    relativeWrites,
    ['package.json', 'fingerprint.mjs', 'work.mjs'].map((name) => `${relProjectDir}/${name}`),
    'files are written at sandbox-root-relative paths with no leading slash',
  );
  assert.equal(data.installOk, 1);
  assert.equal(data.survived, 1);
  assert.equal(destroyCount(), 1, 'destroyed exactly once');
}

// (j) filesystem writes that always fail: recorded capability result, never throws.
{
  const { data, stepNames, destroyCount } = await runFixture({ writeAlwaysFails: true });
  assert.equal(data.installToolAvailable, 1);
  assert.equal(data.installOk, 0);
  assert.equal(data.survived, 0);
  assert.equal(data.error, 'write always fails', 'the thrown write message is recorded');
  assert.deepEqual(stepNames, ['create', 'install', 'destroy']);
  assert.equal(destroyCount(), 1, 'destroyed exactly once');
}

console.log('cloud-computer persistence tests passed');
