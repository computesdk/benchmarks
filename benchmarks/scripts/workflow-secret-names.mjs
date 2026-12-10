#!/usr/bin/env node
// Keeps each benchmark workflow's `# computesdk:secrets=` declaration equal to
// every key name its load-vault-secrets.sh calls can ask for.
//
// Why: forking one of our benchmarks on ComputeSDK adds this repo to the
// organization's own Actions, where the workflows run without our Namespace
// vault. There load-vault-secrets.sh reads keys from the environment, and the
// platform exports only the names a workflow declares (with
// `# computesdk:secrets-env=declared`) — and only the ones that organization
// holds in its own vault. So the declaration has to name them all.
//
// The platform exports those keys to the whole job, so the generator also
// keeps a step right after each job's first checkout that moves them out of
// the job environment (stash-org-secrets.sh); load-vault-secrets.sh then hands
// each step only the keys it asks for. A job that checks nothing out runs no
// code of ours or our dependencies and is left alone.
//
//   node benchmarks/scripts/workflow-secret-names.mjs           # rewrite
//   node benchmarks/scripts/workflow-secret-names.mjs --check   # CI: fail on drift
//
// Names come from what the loader calls read: the quoted regex passed to
// load-vault-secrets.sh, `*KEYS='…'` assignments, names printf'd into
// /tmp/oss-vault-keys, and — for a workflow that reads
// benchmarks/scripts/provider-vars.json — every name in that manifest.

import { readFileSync, readdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const WORKFLOWS = path.join(ROOT, '.github/workflows');
const PROVIDER_VARS = path.join(ROOT, 'benchmarks/scripts/provider-vars.json');

export const MARKER =
  '# Keys an organization running this from its own vault may hold (node benchmarks/scripts/workflow-secret-names.mjs):';
const DECLARATION = '# computesdk:secrets=';
const ENV_DIRECTIVE = '# computesdk:secrets-env=declared';
const LINE_WIDTH = 120;

const NAME = /^[A-Z][A-Z0-9_]*[A-Z0-9]$/;
// Declared separately (it is Namespace's own token), or set by the runner.
const SKIP = (name) => name === 'NSC_TOKEN' || name.startsWith('COMPUTESDK_') || name.startsWith('GITHUB_');

function namesIn(text) {
  return (text.match(/[A-Z][A-Z0-9_]+/g) ?? []).filter((token) => token.length >= 3 && NAME.test(token) && !SKIP(token));
}

// A loader regex may name keys by pattern, like '^(EC2_FIRECRAB_[A-Z_]+)'.
// Such a pattern is expanded against provider-vars.json; one that matches no
// name there is an error, so a key can't silently go undeclared.
const PATTERN = /[A-Z][A-Z0-9_]*\[[^\]]*\][+*]?/g;

function patternNames(text, providerVarNames) {
  const names = [];
  for (const [pattern] of text.matchAll(PATTERN)) {
    const re = new RegExp(`^${pattern}$`);
    const matched = providerVarNames.filter((name) => re.test(name));
    if (matched.length === 0) throw new Error(`loader pattern ${pattern} matches no name in provider-vars.json; list the names it loads`);
    names.push(...matched);
  }
  return names;
}

function quoted(line) {
  return [...line.matchAll(/'([^']*)'/g)].map((match) => match[1]);
}

/** Every key name the workflow's loader calls can ask for, or null when it calls none. */
export function loaderNames(source, providerVarNames) {
  if (!source.includes('load-vault-secrets.sh')) return null;
  const names = new Set();
  for (const line of source.split('\n')) {
    if (line.trimStart().startsWith('#')) continue;
    if (/load-vault-secrets\.sh '/.test(line) || /\b[A-Z_]*KEYS='/.test(line)) {
      for (const text of quoted(line)) {
        for (const name of patternNames(text, providerVarNames)) names.add(name);
        for (const name of namesIn(text.replace(PATTERN, ''))) names.add(name);
      }
    }
    if (/printf\b/.test(line) && line.includes('/tmp/oss-vault-keys')) {
      for (const name of namesIn(line.replace(/printf\s+'[^']*'/, ''))) names.add(name);
    }
  }
  if (source.includes('provider-vars.json')) for (const name of providerVarNames) names.add(name);
  return [...names].sort();
}

function declarationLines(names) {
  const lines = [];
  let current = [];
  for (const name of names) {
    const next = [...current, name];
    if (current.length > 0 && DECLARATION.length + next.join(', ').length > LINE_WIDTH) {
      lines.push(DECLARATION + current.join(', '));
      current = [name];
    } else {
      current = next;
    }
  }
  if (current.length > 0) lines.push(DECLARATION + current.join(', '));
  return lines;
}

/** The workflow with its generated block replaced (or added under the secrets-env directive). */
export function withDeclaration(source, names) {
  const lines = source.split('\n');
  const start = lines.indexOf(MARKER);
  if (start !== -1) {
    let end = start + 1;
    while (end < lines.length && lines[end].startsWith(DECLARATION)) end += 1;
    lines.splice(start, end - start);
  }
  const anchor = lines.indexOf(ENV_DIRECTIVE);
  if (anchor === -1) throw new Error(`no "${ENV_DIRECTIVE}" line to declare names under`);
  lines.splice(anchor + 1, 0, MARKER, ...declarationLines(names));
  return lines.join('\n');
}

export const STASH_STEP_NAME = 'Keep vault keys out of the job environment';
const STASH_RUN = 'bash benchmarks/scripts/stash-org-secrets.sh';

/** The workflow with the stash step right after the first checkout of every job that has one. */
export function withStashSteps(source) {
  const lines = source.split('\n');
  const jobsAt = lines.indexOf('jobs:');
  if (jobsAt === -1) return source;
  const starts = [];
  for (let i = jobsAt + 1; i < lines.length; i += 1) if (/^  [A-Za-z0-9_-]+:\s*$/.test(lines[i])) starts.push(i);
  // From the last job up, so the indexes of earlier jobs stay valid.
  for (let j = starts.length - 1; j >= 0; j -= 1) {
    let end = j + 1 < starts.length ? starts[j + 1] : lines.length;
    for (let i = end - 2; i > starts[j]; i -= 1) {
      if (lines[i].trim() === `- name: ${STASH_STEP_NAME}`) {
        let n = 1;
        while (i + n < end && /^\s+(if|run):/.test(lines[i + n]) && !/^\s*- /.test(lines[i + n])) n += 1;
        lines.splice(i, n);
        end -= n;
      }
    }
    let checkout = -1;
    for (let i = starts[j]; i < end; i += 1) {
      if (/^\s*(- )?uses:\s*actions\/checkout@/.test(lines[i])) {
        checkout = i;
        break;
      }
    }
    if (checkout === -1) continue;
    let stepStart = checkout;
    while (!/^\s*- /.test(lines[stepStart])) stepStart -= 1;
    const indent = lines[stepStart].match(/^(\s*)- /)[1];
    let after = stepStart + 1;
    while (after < end && lines[after].startsWith(`${indent}  `)) after += 1;
    // Runs when the checkout runs: the script comes from it.
    const condition = lines.slice(stepStart, after).find((line) => /^\s*(- )?if:/.test(line));
    const step = [`${indent}- name: ${STASH_STEP_NAME}`];
    if (condition) step.push(`${indent}  if: ${condition.replace(/^\s*(- )?if:\s*/, '')}`);
    step.push(`${indent}  run: ${STASH_RUN}`);
    lines.splice(after, 0, ...step);
  }
  return lines.join('\n');
}

function providerVarNames() {
  const manifest = JSON.parse(readFileSync(PROVIDER_VARS, 'utf8'));
  const names = new Set();
  for (const providers of Object.values(manifest)) {
    for (const vars of Object.values(providers)) for (const name of vars ?? []) if (!SKIP(name)) names.add(name);
  }
  return [...names];
}

function main() {
  const check = process.argv.includes('--check');
  const fromManifest = providerVarNames();
  const drifted = [];
  for (const file of readdirSync(WORKFLOWS).filter((name) => /\.ya?ml$/.test(name)).sort()) {
    const full = path.join(WORKFLOWS, file);
    const source = readFileSync(full, 'utf8');
    const names = loaderNames(source, fromManifest);
    if (names === null) continue;
    const next = withStashSteps(withDeclaration(source, names));
    if (next === source) continue;
    drifted.push(file);
    if (!check) writeFileSync(full, next);
  }
  if (check && drifted.length > 0) {
    console.error(
      `Secret declarations are out of date in: ${drifted.join(', ')}\n` +
        'Run: node benchmarks/scripts/workflow-secret-names.mjs',
    );
    process.exit(1);
  }
  console.log(check ? 'Secret declarations are up to date.' : `Updated ${drifted.length} workflow(s).`);
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) main();
