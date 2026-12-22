import { test } from 'node:test';
import assert from 'node:assert/strict';
import { checkPrChecks, mergePr, openOrReusePr } from '../../src/integrations/github.js';

const MOCK_CFG = {
  token: 'mock-github-token-value',
  owner: 'maitrikghetiya-png',
  repo: 'TEST-SABOTEUR',
  baseBranch: 'main',
};

const PASSING_GATES = {
  ok: true,
  runs: 3,
  diffClean: true,
  sonarGate: 'pass',
  githubChecks: 'pass',
};

function makeFetch(routes) {
  const calls = [];
  const fetchImpl = async (url, init = {}) => {
    calls.push({ url, method: init.method || 'GET', body: init.body });
    for (const route of routes) {
      if (route.match(url, init.method || 'GET')) {
        return {
          ok: route.status >= 200 && route.status < 300,
          status: route.status,
          json: async () => route.body,
        };
      }
    }
    throw new Error(`Unexpected fetch call: ${init.method || 'GET'} ${url}`);
  };
  return { fetchImpl, calls };
}

test('openOrReusePr reuses an existing open PR without creating a duplicate', async () => {
  const { fetchImpl, calls } = makeFetch([
    {
      match: (url, method) => method === 'GET' && url.includes('/pulls?state=open'),
      status: 200,
      body: [
        {
          number: 42,
          html_url: 'https://github.com/maitrikghetiya-png/TEST-SABOTEUR/pull/42',
          head: { ref: 'saboteur/m1' },
          base: { ref: 'main' },
        },
      ],
    },
  ]);

  const res = await openOrReusePr(
    { githubConfig: MOCK_CFG, branch: 'saboteur/m1', title: 'test: m1' },
    { fetchImpl },
  );
  assert.equal(res.ok, true);
  assert.equal(res.status, 'reused');
  assert.equal(res.reused, true);
  assert.equal(res.pr, 42);
  assert.equal(calls.length, 1);
});

test('openOrReusePr opens a new PR when none exists', async () => {
  const { fetchImpl, calls } = makeFetch([
    {
      match: (url, method) => method === 'GET' && url.includes('/pulls?state=open'),
      status: 200,
      body: [],
    },
    {
      match: (url, method) => method === 'POST' && url.endsWith('/pulls'),
      status: 201,
      body: {
        number: 55,
        html_url: 'https://github.com/maitrikghetiya-png/TEST-SABOTEUR/pull/55',
        base: { ref: 'main' },
      },
    },
  ]);

  const res = await openOrReusePr(
    { githubConfig: MOCK_CFG, branch: 'saboteur/m2', title: 'test: m2' },
    { fetchImpl },
  );
  assert.equal(res.ok, true);
  assert.equal(res.status, 'opened');
  assert.equal(res.reused, false);
  assert.equal(res.pr, 55);
  assert.equal(calls.length, 2);
});

test('openOrReusePr handles auth errors safely without leaking token', async () => {
  const { fetchImpl } = makeFetch([
    {
      match: () => true,
      status: 401,
      body: { message: `Bad credentials for ${MOCK_CFG.token}` },
    },
  ]);

  const res = await openOrReusePr(
    { githubConfig: MOCK_CFG, branch: 'saboteur/m3' },
    { fetchImpl },
  );
  assert.equal(res.ok, false);
  assert.equal(res.status, 'auth_error');
  assert.ok(!res.error.includes(MOCK_CFG.token));
});

test('checkPrChecks returns pass only when checks complete with success', async () => {
  const { fetchImpl } = makeFetch([
    {
      match: (url) => url.endsWith('/pulls/10'),
      status: 200,
      body: { head: { sha: 'abc123' } },
    },
    {
      match: (url) => url.includes('/commits/abc123/check-runs'),
      status: 200,
      body: {
        check_runs: [
          { name: 'test', status: 'completed', conclusion: 'success' },
          { name: 'lint', status: 'completed', conclusion: 'success' },
        ],
      },
    },
  ]);

  const res = await checkPrChecks(
    { githubConfig: MOCK_CFG, pr: 10, requiredChecks: ['test', 'lint'] },
    { fetchImpl },
  );
  assert.equal(res.ok, true);
  assert.equal(res.status, 'pass');
});

test('checkPrChecks never treats missing, pending, or failed checks as pass', async () => {
  const empty = makeFetch([
    { match: (u) => u.endsWith('/pulls/10'), status: 200, body: { head: { sha: 's1' } } },
    { match: (u) => u.includes('/check-runs'), status: 200, body: { check_runs: [] } },
  ]);
  assert.equal((await checkPrChecks({ githubConfig: MOCK_CFG, pr: 10 }, { fetchImpl: empty.fetchImpl })).status, 'missing');

  const pending = makeFetch([
    { match: (u) => u.endsWith('/pulls/10'), status: 200, body: { head: { sha: 's2' } } },
    {
      match: (u) => u.includes('/check-runs'),
      status: 200,
      body: { check_runs: [{ name: 'test', status: 'in_progress', conclusion: null }] },
    },
  ]);
  assert.equal((await checkPrChecks({ githubConfig: MOCK_CFG, pr: 10 }, { fetchImpl: pending.fetchImpl })).status, 'pending');

  const failed = makeFetch([
    { match: (u) => u.endsWith('/pulls/10'), status: 200, body: { head: { sha: 's3' } } },
    {
      match: (u) => u.includes('/check-runs'),
      status: 200,
      body: { check_runs: [{ name: 'test', status: 'completed', conclusion: 'failure' }] },
    },
  ]);
  assert.equal((await checkPrChecks({ githubConfig: MOCK_CFG, pr: 10 }, { fetchImpl: failed.fetchImpl })).status, 'fail');
});

test('mergePr refuses when AUTO_MERGE is false or approval gates fail', async () => {
  const { fetchImpl, calls } = makeFetch([]);

  const disabled = await mergePr(
    { githubConfig: MOCK_CFG, pr: 10, autoMerge: false, approvalGates: PASSING_GATES },
    { fetchImpl },
  );
  assert.equal(disabled.merged, false);
  assert.equal(disabled.status, 'refused');
  assert.equal(calls.length, 0);

  const missingSonar = await mergePr(
    {
      githubConfig: MOCK_CFG,
      pr: 10,
      autoMerge: true,
      approvalGates: { ...PASSING_GATES, sonarGate: 'missing' },
    },
    { fetchImpl },
  );
  assert.equal(missingSonar.merged, false);
  assert.equal(missingSonar.status, 'refused');
  assert.match(missingSonar.reason, /SonarQube/);
  assert.equal(calls.length, 0);
});

test('mergePr merges only when AUTO_MERGE=true, gates pass, and live checks pass', async () => {
  const { fetchImpl, calls } = makeFetch([
    { match: (u) => u.endsWith('/pulls/10'), status: 200, body: { head: { sha: 'sha9' } } },
    {
      match: (u) => u.includes('/commits/sha9/check-runs'),
      status: 200,
      body: { check_runs: [{ name: 'ci', status: 'completed', conclusion: 'success' }] },
    },
    {
      match: (u, m) => m === 'PUT' && u.endsWith('/pulls/10/merge'),
      status: 200,
      body: { merged: true, sha: 'merge_sha_1' },
    },
  ]);

  const res = await mergePr(
    {
      githubConfig: MOCK_CFG,
      mutant: { id: 'm1' },
      branch: 'saboteur/m1',
      pr: 10,
      autoMerge: true,
      approvalGates: PASSING_GATES,
    },
    { fetchImpl },
  );
  assert.equal(res.merged, true);
  assert.equal(res.status, 'merged');
  assert.equal(res.sha, 'merge_sha_1');
  assert.equal(calls.some((c) => c.method === 'PUT' && c.url.endsWith('/pulls/10/merge')), true);
});
