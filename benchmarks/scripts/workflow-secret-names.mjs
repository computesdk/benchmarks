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
// keeps a step right after each job's first checkout (stash-org-secrets.sh)
// that blanks them for later steps and keeps only the ones the job's matrix
// leg can load, per workflow-vault-keys.json, which it writes too. Then
// load-vault-secrets.sh hands each step only the kept keys it asks for. A job
// that checks nothing out runs no code of ours or our dependencies and is
// left alone.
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

export const STASH_STEP_NAME = 'Keep vault keys out of the job environment';
const STASH_RUN = 'bash benchmarks/scripts/stash-org-secrets.sh';
export const KEY_MAP_PATH = 'benchmarks/scripts/workflow-vault-keys.json';
const SHARED = '*';

function jobRanges(lines) {
  const jobsAt = lines.indexOf('jobs:');
  if (jobsAt === -1) return [];
  const starts = [];
  for (let i = jobsAt + 1; i < lines.length; i += 1) {
    const match = lines[i].match(/^  ([A-Za-z0-9_-]+):\s*$/);
    if (match) starts.push({ name: match[1], start: i });
  }
  return starts.map((job, j) => ({ ...job, end: j + 1 < starts.length ? starts[j + 1].start : lines.length }));
}

const PROVIDER_TEST = /matrix\.provider\s*}}"?\s*==?\s*"([^"]+)"/;
const STEP_PROVIDER = /matrix\.provider\s*==\s*'([^']+)'/;

/**
 * For each job, every key name its loader calls can ask for, with the matrix
 * legs (`matrix.provider` values) that can ask for it — or `*` when any leg
 * can. A name only one leg loads, like a provider's own SSH key, reaches only
 * that leg, as it does from our Namespace vault.
 */
export function jobKeyLegs(source, providerVarNames, providersOf, kindNames) {
  const lines = source.split('\n');
  const result = {};
  for (const job of jobRanges(lines)) {
    const legs = new Map();
    const add = (name, leg) => {
      if (!legs.has(name)) legs.set(name, new Set());
      legs.get(name).add(leg);
    };
    const body = lines.slice(job.start, job.end);
    const usesManifest = body.some((line) => line.includes('provider-vars.json'));
    const callsLoader = body.some((line) => !line.trimStart().startsWith('#') && line.includes('load-vault-secrets.sh'));
    if (!callsLoader) {
      result[job.name] = {};
      continue;
    }
    let stepIndent = null;
    let stepLeg = null;
    let stack = [];
    let providerCase = false;
    // Env names a job or step sets to the leg, like `PROVIDER: ${{ matrix.provider }}`.
    const aliases = body
      .map((line) => line.match(/^\s+([A-Z_][A-Z0-9_]*):\s*\$\{\{\s*matrix\.provider\s*\}\}\s*$/)?.[1])
      .filter(Boolean);
    // Env flags that pin one leg, like
    // `FIRECRAB_POOL: ${{ … && matrix.provider == 'ec2-firecrab' && … }}`:
    // a step gated on `env.FIRECRAB_POOL == 'true'` belongs to that leg. A
    // flag that only selects legs (`||`, `!=`, comparing to an input) pins
    // none, so its steps stay shared. Two leg names in one `&&` chain fail.
    const flagLegs = new Map();
    for (const text of lines) {
      const definition = text.match(/^\s+([A-Z_][A-Z0-9_]*):\s*\$\{\{(.*matrix\.provider.*)\}\}\s*$/);
      if (!definition || /^\s*matrix\.provider\s*$/.test(definition[2])) continue;
      const providers = [...definition[2].matchAll(/matrix\.provider\s*==\s*'([^']+)'/g)].map((m) => m[1]);
      if (providers.length === 0 || definition[2].includes('||')) continue;
      if (providers.length > 1) {
        throw new Error(`env ${definition[1]} names more than one matrix.provider; the generator can't attribute it to a leg`);
      }
      flagLegs.set(definition[1], providers[0]);
    }
    const flagLeg = (condition) => {
      for (const [name, provider] of flagLegs) {
        if (new RegExp(`env\\.${name}\\s*==\\s*'true'`).test(condition) && !condition.includes('||')) return provider;
      }
      return null;
    };
    const caseOnLeg = (text) =>
      /^case\b/.test(text) &&
      (/matrix\.provider/.test(text) || aliases.some((name) => new RegExp(`\\$\\{?${name}\\}?\\b`).test(text)));
    for (const line of body) {
      const trimmed = line.trim();
      const step = line.match(/^(\s*)- /);
      if (step && (stepIndent === null || step[1].length <= stepIndent) && step[1].length >= 4) {
        stepIndent = step[1].length;
        stepLeg = null;
        stack = [];
        providerCase = false;
      }
      if (stepIndent !== null && line.startsWith(`${' '.repeat(stepIndent)}  if:`)) {
        stepLeg = line.match(STEP_PROVIDER)?.[1] ?? flagLeg(line);
      }
      if (trimmed.startsWith('#')) continue;
      if (/^if\b.*\bthen$/.test(trimmed) || /^if\b.*;\s*then\b/.test(trimmed) && !/\bfi$/.test(trimmed)) {
        stack.push(trimmed.match(PROVIDER_TEST)?.[1] ?? null);
      } else if (/^elif\b/.test(trimmed) && stack.length > 0) {
        stack[stack.length - 1] = trimmed.match(PROVIDER_TEST)?.[1] ?? '!';
      } else if (/^else\b/.test(trimmed) && stack.length > 0) {
        stack[stack.length - 1] = '!';
      } else if (/^fi\b/.test(trimmed)) {
        stack.pop();
      }
      let leg = SHARED;
      for (let k = stack.length - 1; k >= 0; k -= 1) {
        if (stack[k] === '!') break;
        if (stack[k] !== null) {
          leg = stack[k];
          break;
        }
      }
      if (leg === SHARED && !stack.includes('!') && stepLeg) leg = stepLeg;
      // `case "${{ matrix.provider }}" in  e2b) KEYS='…' ;;` arms.
      if (caseOnLeg(trimmed)) providerCase = true;
      else if (/^esac\b/.test(trimmed)) providerCase = false;
      const arm = providerCase ? trimmed.match(/^([a-z0-9][a-z0-9_.-]*(?:\|[a-z0-9_.-]+)*)\)/) : null;
      const armLegs = arm ? arm[1].split('|') : [leg];
      if (/load-vault-secrets\.sh ['"]/.test(line) || /\b[A-Z_]*KEYS='/.test(line)) {
        for (const text of quoted(line)) {
          for (const armLeg of armLegs) {
            for (const name of patternNames(text, providerVarNames)) add(name, armLeg);
            for (const name of namesIn(text.replace(PATTERN, ''))) add(name, armLeg);
          }
        }
      }
      if (/printf\b/.test(line) && line.includes('/tmp/oss-vault-keys')) {
        for (const name of namesIn(line.replace(/printf\s+'[^']*'/, ''))) add(name, SHARED);
      }
    }
    // Names read from provider-vars.json at run time belong to the providers
    // that list them.
    if (usesManifest) {
      for (const name of manifestNamesFor(body.join('\n'), providerVarNames, kindNames)) {
        for (const provider of providersOf.get(name) ?? [SHARED]) add(name, provider);
      }
    }
    result[job.name] = Object.fromEntries(
      [...legs.entries()]
        .sort(([a], [b]) => a.localeCompare(b))
        .map(([name, set]) => [name, set.has(SHARED) ? [SHARED] : [...set].sort()]),
    );
  }
  return result;
}

/** The workflow with the stash step right after the first checkout of every job that has one. */
export function withStashSteps(source, file) {
  const lines = source.split('\n');
  const jobs = jobRanges(lines);
  // From the last job up, so the indexes of earlier jobs stay valid.
  for (let j = jobs.length - 1; j >= 0; j -= 1) {
    const { name: jobName, start } = jobs[j];
    let end = jobs[j].end;
    for (let i = end - 2; i > start; i -= 1) {
      if (lines[i].trim() === `- name: ${STASH_STEP_NAME}`) {
        const indent = lines[i].match(/^(\s*)- /)[1];
        let n = 1;
        while (i + n < end && lines[i + n].startsWith(`${indent}  `)) n += 1;
        lines.splice(i, n);
        end -= n;
      }
    }
    let checkout = -1;
    for (let i = start; i < end; i += 1) {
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
    const legged = lines.slice(start, end).some((line) => line.includes('matrix.provider'));
    const step = [`${indent}- name: ${STASH_STEP_NAME}`];
    if (condition) step.push(`${indent}  if: ${condition.replace(/^\s*(- )?if:\s*/, '')}`);
    step.push(`${indent}  env:`, `${indent}    ORG_VAULT_JOB: ${file}#${jobName}`);
    if (legged) step.push(`${indent}    ORG_VAULT_LEG: \${{ matrix.provider }}`);
    step.push(`${indent}  run: ${STASH_RUN}`);
    lines.splice(after, 0, ...step);
  }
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
  return { names: [...providersOf.keys()], providersOf, kindNames };
}

function main() {
  const check = process.argv.includes('--check');
  const { names: fromManifest, providersOf, kindNames } = providerManifest();
  const drifted = [];
  const keyMap = {};
  for (const file of readdirSync(WORKFLOWS).filter((name) => /\.ya?ml$/.test(name)).sort()) {
    const full = path.join(WORKFLOWS, file);
    const source = readFileSync(full, 'utf8');
    const names = loaderNames(source, fromManifest, kindNames);
    if (names === null) continue;
    const jobs = jobKeyLegs(source, fromManifest, providersOf, kindNames);
    const mapped = new Set(Object.values(jobs).flatMap((job) => Object.keys(job)));
    const unmapped = names.filter((name) => !mapped.has(name));
    if (unmapped.length > 0) throw new Error(`${file}: declared but not attributed to a job: ${unmapped.join(', ')}`);
    keyMap[file] = jobs;
    const next = withStashSteps(withDeclaration(source, names), file);
    if (next === source) continue;
    drifted.push(file);
    if (!check) writeFileSync(full, next);
  }
  const mapFile = path.join(ROOT, KEY_MAP_PATH);
  const mapText = `${JSON.stringify(keyMap, null, 2)}\n`;
  let current = '';
  try {
    current = readFileSync(mapFile, 'utf8');
  } catch {}
  if (current !== mapText) {
    drifted.push(KEY_MAP_PATH);
    if (!check) writeFileSync(mapFile, mapText);
  }
  if (check && drifted.length > 0) {
    console.error(
      `Secret declarations are out of date in: ${drifted.join(', ')}\n` +
        'Run: node benchmarks/scripts/workflow-secret-names.mjs',
    );
    process.exit(1);
  }
  console.log(check ? 'Secret declarations are up to date.' : `Updated ${drifted.length} file(s).`);
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) main();
