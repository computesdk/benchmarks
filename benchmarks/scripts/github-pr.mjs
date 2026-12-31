#!/usr/bin/env node
/**
 * Minimal GitHub PR helper for CI, using global fetch instead of the gh CLI.
 *
 * Usage:
 *   node benchmarks/scripts/github-pr.mjs count-open <branch>
 *   node benchmarks/scripts/github-pr.mjs enable-auto-merge <pr-number>
 *
 * Reads GH_TOKEN and GITHUB_REPOSITORY. GITHUB_API_URL and GITHUB_GRAPHQL_URL
 * can override the default GitHub endpoints (useful for local/testing mocks).
 */
const token = process.env.GH_TOKEN;
const repo = process.env.GITHUB_REPOSITORY;
const apiUrl = (process.env.GITHUB_API_URL || 'https://api.github.com').replace(/\/+$/, '');
const graphqlUrl = process.env.GITHUB_GRAPHQL_URL || 'https://api.github.com/graphql';

function fail(message) {
  process.stderr.write(`${message}\n`);
  process.exit(1);
}

function headers(extra = {}) {
  const result = {
    Accept: 'application/vnd.github+json',
    'X-GitHub-Api-Version': '2022-11-28',
    ...extra,
  };
  if (token) result.Authorization = `Bearer ${token}`;
  return result;
}

async function failOnBadResponse(res) {
  if (res.ok) return;
  let body = '';
  try {
    body = await res.text();
  } catch {
    // Ignore body read errors; the status still fails the command.
  }
  fail(body || `GitHub API request failed: ${res.status} ${res.statusText}`);
}

async function countOpen(branch) {
  let count = 0;
  for (let page = 1; ; page++) {
    const pageQuery = page === 1 ? '' : `&page=${page}`;
    const res = await fetch(
      `${apiUrl}/repos/${repo}/pulls?state=open&per_page=100${pageQuery}`,
      { headers: headers() },
    );
    await failOnBadResponse(res);
    const prs = await res.json();
    for (const pr of prs) {
      const sameRepo = pr.head?.repo?.full_name?.toLowerCase() === repo.toLowerCase();
      if (sameRepo && pr.head?.ref === branch) count++;
    }
    if (prs.length < 100) break;
  }
  process.stdout.write(`${count}\n`);
}

async function enableAutoMerge(prNumber) {
  const prRes = await fetch(`${apiUrl}/repos/${repo}/pulls/${encodeURIComponent(prNumber)}`, {
    headers: headers(),
  });
  await failOnBadResponse(prRes);
  const pr = await prRes.json();
  if (!pr.node_id) fail(`Pull request ${prNumber} has no node_id`);

  const query = `mutation {
    enablePullRequestAutoMerge(input: { pullRequestId: ${JSON.stringify(pr.node_id)}, mergeMethod: SQUASH }) {
      pullRequest { number url }
    }
  }`;
  const res = await fetch(graphqlUrl, {
    method: 'POST',
    headers: headers({ 'Content-Type': 'application/json' }),
    body: JSON.stringify({ query }),
  });
  await failOnBadResponse(res);
  const data = await res.json();
  if (Array.isArray(data.errors) && data.errors.length > 0) {
    fail(JSON.stringify(data.errors));
  }
  process.stdout.write(`Enabled auto-merge (squash) for PR #${prNumber}\n`);
}

const [command, value] = process.argv.slice(2);
if (!repo) fail('GITHUB_REPOSITORY is required');

try {
  if (command === 'count-open' && value) {
    await countOpen(value);
  } else if (command === 'enable-auto-merge' && value) {
    await enableAutoMerge(value);
  } else {
    fail('Usage: github-pr.mjs <count-open <branch> | enable-auto-merge <pr-number>>');
  }
} catch (error) {
  fail(error instanceof Error ? error.message : String(error));
}
