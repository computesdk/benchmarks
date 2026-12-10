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

// The literal text of a line's quoted arguments. In a double-quoted one,
// command and variable substitutions are dropped: what they expand to is
// covered by the provider-vars.json rule.
function quoted(line) {
  const withoutSubstitutions = line.replace(/\$\((?:[^()]|\([^()]*\))*\)/g, '').replace(/\$\{[^}]*\}/g, '').replace(/\$[A-Za-z_][A-Za-z0-9_]*/g, '');
  return [
    ...[...withoutSubstitutions.matchAll(/'([^']*)'/g)].map((match) => match[1]),
    ...[...withoutSubstitutions.matchAll(/"([^"]*)"/g)].map((match) => match[1]),
  ];
}

/** Every key name the workflow's loader calls can ask for, or null when it calls none. */
// The provider-vars.json names a workflow (or job) reads: only the kinds it
// names literally (`.["ai-gateway-model-index"]`), or every kind when it
// picks one at run time (`.[$kind]`).
function manifestNamesFor(text, providerVarNames, kindNames) {
  if (!kindNames || /\.\[\$kind\]|--arg kind\b/.test(text)) return providerVarNames;
  const kinds = [...text.matchAll(/\.\["([a-z0-9-]+)"\]/g)].map((m) => m[1]).filter((kind) => kindNames.has(kind));
  if (kinds.length === 0) return providerVarNames;
  return [...new Set(kinds.flatMap((kind) => kindNames.get(kind)))];
}

export function loaderNames(source, providerVarNames, kindNames) {
  if (!source.includes('load-vault-secrets.sh')) return null;
  const names = new Set();
  for (const line of source.split('\n')) {
    if (line.trimStart().startsWith('#')) continue;
    if (/load-vault-secrets\.sh ['"]/.test(line) || /\b[A-Z_]*KEYS='/.test(line)) {
      for (const text of quoted(line)) {
        for (const name of patternNames(text, providerVarNames)) names.add(name);
        for (const name of namesIn(text.replace(PATTERN, ''))) names.add(name);
      }
    }
    if (/printf\b/.test(line) && line.includes('/tmp/oss-vault-keys')) {
      for (const name of namesIn(line.replace(/printf\s+'[^']*'/, ''))) names.add(name);
    }
  }
  if (source.includes('provider-vars.json')) {
    for (const name of manifestNamesFor(source, providerVarNames, kindNames)) names.add(name);
  }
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

function providerManifest() {
  const manifest = JSON.parse(readFileSync(PROVIDER_VARS, 'utf8'));
  const providersOf = new Map();
  const kindNames = new Map();
  for (const [kind, providers] of Object.entries(manifest)) {
    kindNames.set(kind, []);
    for (const [provider, vars] of Object.entries(providers)) {
      for (const name of vars ?? []) {
        if (SKIP(name)) continue;
        kindNames.get(kind).push(name);
        if (!providersOf.has(name)) providersOf.set(name, new Set());
        providersOf.get(name).add(provider);
      }
    }
  }
  return { names: [...providersOf.keys()], kindNames };
}

function main() {
  const check = process.argv.includes('--check');
  const { names: fromManifest, kindNames } = providerManifest();
  const drifted = [];
  for (const file of readdirSync(WORKFLOWS).filter((name) => /\.ya?ml$/.test(name)).sort()) {
    const full = path.join(WORKFLOWS, file);
    const source = readFileSync(full, 'utf8');
    const names = loaderNames(source, fromManifest, kindNames);
    if (names === null) continue;
    const next = withDeclaration(source, names);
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
