import { redactSecrets } from '../logger.js';

export const GITHUB_API_BASE_URL = 'https://api.github.com';
export const DEFAULT_GITHUB_TIMEOUT_MS = 15_000;
export const REQUIRED_VERIFICATION_RUNS = 3;

function normalizeGithubConfig(githubConfig) {
  const token = typeof githubConfig?.token === 'string' ? githubConfig.token.trim() : '';
  const owner = typeof githubConfig?.owner === 'string' ? githubConfig.owner.trim() : '';
  const repo = typeof githubConfig?.repo === 'string' ? githubConfig.repo.trim() : '';
  const baseBranch =
    typeof githubConfig?.baseBranch === 'string' && githubConfig.baseBranch.trim()
      ? githubConfig.baseBranch.trim()
      : 'main';
  const apiBaseUrl =
    typeof githubConfig?.apiBaseUrl === 'string' && githubConfig.apiBaseUrl.trim()
      ? githubConfig.apiBaseUrl.trim().replace(/\/+$/, '')
      : GITHUB_API_BASE_URL;

  const missing = [];
  if (!token) missing.push('GITHUB_TOKEN');
  if (!owner) missing.push('GITHUB_OWNER');
  if (!repo) missing.push('GITHUB_REPO');

  return { token, owner, repo, baseBranch, apiBaseUrl, missing };
}

function classifyHttpStatus(status) {
  if (status === 401 || status === 403) return 'auth_error';
  if (status === 404) return 'not_found';
  return 'api_error';
}

async function githubRequest({
  config,
  method = 'GET',
  path,
  body = undefined,
  fetchImpl = globalThis.fetch,
  timeoutMs = DEFAULT_GITHUB_TIMEOUT_MS,
}) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  const secrets = [config.token];

  try {
    const response = await fetchImpl(`${config.apiBaseUrl}${path}`, {
      method,
      headers: {
        authorization: `Bearer ${config.token}`,
        accept: 'application/vnd.github+json',
        'x-github-api-version': '2022-11-28',
        'user-agent': 'test-saboteur',
        ...(body !== undefined ? { 'content-type': 'application/json' } : {}),
      },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
      signal: controller.signal,
    });

    let data = null;
    try {
      data = await response.json();
    } catch {
      data = null;
    }

    if (!response.ok) {
      const apiMsg = data?.message ? redactSecrets(data.message, secrets) : `HTTP ${response.status}`;
      return {
        ok: false,
        httpStatus: response.status,
        status: classifyHttpStatus(response.status),
        data,
        error: apiMsg,
      };
    }

    return { ok: true, httpStatus: response.status, status: 'ok', data, error: null };
  } catch (err) {
    const isTimeout = err?.name === 'AbortError';
    return {
      ok: false,
      httpStatus: null,
      status: isTimeout ? 'timeout' : 'network_error',
      data: null,
      error: isTimeout
        ? `GitHub API request timed out after ${timeoutMs}ms`
        : redactSecrets(err?.message || 'GitHub API request failed', secrets),
    };
  } finally {
    clearTimeout(timer);
  }
}

function validatePrNumber(pr) {
  return Number.isInteger(pr) && pr > 0;
}

/**
 * Opens a pull request for `branch` or reuses an existing matching open PR.
 * Never creates duplicate open PRs for the same head branch.
 */
export async function openOrReusePr(
  {
    githubConfig,
    branch,
    baseBranch = null,
    title = '',
    body = '',
    draft = false,
  } = {},
  { fetchImpl = globalThis.fetch, timeoutMs = DEFAULT_GITHUB_TIMEOUT_MS } = {},
) {
  const cfg = normalizeGithubConfig(githubConfig);
  if (cfg.missing.length > 0) {
    return {
      ok: false,
      status: 'missing_config',
      pr: null,
      url: null,
      branch: branch ?? null,
      baseBranch: baseBranch ?? cfg.baseBranch,
      reused: false,
      error: `Missing GitHub configuration: ${cfg.missing.join(', ')}`,
    };
  }

  const headBranch = typeof branch === 'string' ? branch.trim() : '';
  if (!headBranch) {
    return {
      ok: false,
      status: 'invalid_input',
      pr: null,
      url: null,
      branch: null,
      baseBranch: baseBranch ?? cfg.baseBranch,
      reused: false,
      error: 'branch must be a non-empty string',
    };
  }

  const targetBase =
    typeof baseBranch === 'string' && baseBranch.trim() ? baseBranch.trim() : cfg.baseBranch;
  const repoPath = `/repos/${encodeURIComponent(cfg.owner)}/${encodeURIComponent(cfg.repo)}`;
  const headQuery = encodeURIComponent(`${cfg.owner}:${headBranch}`);

  const existing = await githubRequest({
    config: cfg,
    method: 'GET',
    path: `${repoPath}/pulls?state=open&head=${headQuery}&per_page=10`,
    fetchImpl,
    timeoutMs,
  });

  if (!existing.ok) {
    return {
      ok: false,
      status: existing.status,
      pr: null,
      url: null,
      branch: headBranch,
      baseBranch: targetBase,
      reused: false,
      error: existing.error,
    };
  }

  const matchingPr = Array.isArray(existing.data)
    ? existing.data.find((item) => item?.head?.ref === headBranch && validatePrNumber(item.number))
    : null;

  if (matchingPr) {
    return {
      ok: true,
      status: 'reused',
      pr: matchingPr.number,
      url: matchingPr.html_url || null,
      branch: headBranch,
      baseBranch: matchingPr.base?.ref || targetBase,
      reused: true,
      error: null,
    };
  }

  const prTitle = title?.trim() || `test: add mutation test for ${headBranch}`;
  const created = await githubRequest({
    config: cfg,
    method: 'POST',
    path: `${repoPath}/pulls`,
    body: {
      title: prTitle,
      head: headBranch,
      base: targetBase,
      body: String(body ?? ''),
      draft: Boolean(draft),
    },
    fetchImpl,
    timeoutMs,
  });

  if (!created.ok) {
    return {
      ok: false,
      status: created.status,
      pr: null,
      url: null,
      branch: headBranch,
      baseBranch: targetBase,
      reused: false,
      error: created.error,
    };
  }

  if (!validatePrNumber(created.data?.number)) {
    return {
      ok: false,
      status: 'api_error',
      pr: null,
      url: null,
      branch: headBranch,
      baseBranch: targetBase,
      reused: false,
      error: 'GitHub API did not return a valid PR number',
    };
  }

  return {
    ok: true,
    status: 'opened',
    pr: created.data.number,
    url: created.data.html_url || null,
    branch: headBranch,
    baseBranch: created.data.base?.ref || targetBase,
    reused: false,
    error: null,
  };
}

/**
 * Inspects check-runs for a PR's head commit.
 * Never treats missing, pending, or unavailable check data as `pass`.
 */
export async function checkPrChecks(
  { githubConfig, pr, requiredChecks = [] } = {},
  { fetchImpl = globalThis.fetch, timeoutMs = DEFAULT_GITHUB_TIMEOUT_MS } = {},
) {
  const cfg = normalizeGithubConfig(githubConfig);
  if (cfg.missing.length > 0) {
    return {
      ok: false,
      status: 'missing',
      pr: pr ?? null,
      headSha: null,
      checks: [],
      reason: `Missing GitHub configuration: ${cfg.missing.join(', ')}`,
      error: `Missing GitHub configuration: ${cfg.missing.join(', ')}`,
    };
  }

  if (!validatePrNumber(pr)) {
    return {
      ok: false,
      status: 'invalid_input',
      pr: pr ?? null,
      headSha: null,
      checks: [],
      reason: 'pr must be a positive integer',
      error: 'pr must be a positive integer',
    };
  }

  const repoPath = `/repos/${encodeURIComponent(cfg.owner)}/${encodeURIComponent(cfg.repo)}`;
  const prResponse = await githubRequest({
    config: cfg,
    method: 'GET',
    path: `${repoPath}/pulls/${pr}`,
    fetchImpl,
    timeoutMs,
  });

  if (!prResponse.ok) {
    return {
      ok: false,
      status: prResponse.status === 'timeout' ? 'timeout' : 'unavailable',
      pr,
      headSha: null,
      checks: [],
      reason: prResponse.error,
      error: prResponse.error,
    };
  }

  const headSha = prResponse.data?.head?.sha;
  if (typeof headSha !== 'string' || !headSha.trim()) {
    return {
      ok: false,
      status: 'missing',
      pr,
      headSha: null,
      checks: [],
      reason: 'PR response is missing head commit SHA',
      error: 'PR response is missing head commit SHA',
    };
  }

  const checksResponse = await githubRequest({
    config: cfg,
    method: 'GET',
    path: `${repoPath}/commits/${encodeURIComponent(headSha)}/check-runs?per_page=100`,
    fetchImpl,
    timeoutMs,
  });

  if (!checksResponse.ok) {
    return {
      ok: false,
      status: checksResponse.status === 'timeout' ? 'timeout' : 'unavailable',
      pr,
      headSha,
      checks: [],
      reason: checksResponse.error,
      error: checksResponse.error,
    };
  }

  const rawRuns = checksResponse.data?.check_runs;
  if (!Array.isArray(rawRuns)) {
    return {
      ok: false,
      status: 'missing',
      pr,
      headSha,
      checks: [],
      reason: 'GitHub check-runs payload missing',
      error: 'GitHub check-runs payload missing',
    };
  }

  const checks = rawRuns.map((run) => ({
    name: run?.name || 'unknown',
    status: run?.status || 'unknown',
    conclusion: run?.conclusion ?? null,
  }));

  const requiredNames = Array.isArray(requiredChecks)
    ? requiredChecks.filter((name) => typeof name === 'string' && name.trim())
    : [];

  let relevant = checks;
  if (requiredNames.length > 0) {
    const missingRequired = requiredNames.filter(
      (reqName) => !checks.some((c) => c.name === reqName),
    );
    if (missingRequired.length > 0) {
      return {
        ok: false,
        status: 'missing',
        pr,
        headSha,
        checks,
        reason: `Missing required checks: ${missingRequired.join(', ')}`,
        error: null,
      };
    }
    relevant = checks.filter((c) => requiredNames.includes(c.name));
  } else if (checks.length === 0) {
    return {
      ok: false,
      status: 'missing',
      pr,
      headSha,
      checks: [],
      reason: 'No GitHub check-runs reported for PR',
      error: null,
    };
  }

  const pending = relevant.filter((c) => c.status !== 'completed');
  if (pending.length > 0) {
    return {
      ok: false,
      status: 'pending',
      pr,
      headSha,
      checks,
      reason: `Checks still pending: ${pending.map((c) => c.name).join(', ')}`,
      error: null,
    };
  }

  const failed = relevant.filter((c) => c.conclusion !== 'success');
  if (failed.length > 0) {
    return {
      ok: false,
      status: 'fail',
      pr,
      headSha,
      checks,
      reason: `Checks did not succeed: ${failed.map((c) => `${c.name}=${c.conclusion ?? 'none'}`).join(', ')}`,
      error: null,
    };
  }

  return {
    ok: true,
    status: 'pass',
    pr,
    headSha,
    checks,
    reason: null,
    error: null,
  };
}

function validateApprovalGates(approvalGates) {
  if (!approvalGates || typeof approvalGates !== 'object') {
    return 'Missing approval gates object';
  }
  if (approvalGates.ok !== true) {
    return approvalGates.reason || 'Referee approval required before merge';
  }
  if (approvalGates.runs !== REQUIRED_VERIFICATION_RUNS) {
    return `Expected ${REQUIRED_VERIFICATION_RUNS} verification runs, got ${approvalGates.runs ?? 'none'}`;
  }
  if (approvalGates.diffClean !== true) {
    return approvalGates.reason || 'PR diff integrity check did not pass';
  }
  if (approvalGates.sonarGate !== 'pass') {
    return `SonarQube quality gate not passed (${approvalGates.sonarGate || 'missing'})`;
  }
  if (approvalGates.githubChecks !== 'pass') {
    return `GitHub PR checks not passed (${approvalGates.githubChecks || 'missing'})`;
  }
  return null;
}

/**
 * Merges a PR only when `autoMerge === true`, all project approval gates
 * explicitly pass, and GitHub confirms live check-runs pass.
 * Never bypasses branch protection.
 */
export async function mergePr(
  {
    githubConfig,
    mutant = null,
    branch = null,
    pr,
    autoMerge = false,
    approvalGates = null,
    requiredChecks = [],
    mergeMethod = 'squash',
    commitTitle = '',
  } = {},
  { fetchImpl = globalThis.fetch, timeoutMs = DEFAULT_GITHUB_TIMEOUT_MS } = {},
) {
  if (autoMerge !== true) {
    return {
      merged: false,
      status: 'refused',
      pr: pr ?? null,
      sha: null,
      reason: 'AUTO_MERGE is false; stopping at ready_to_merge for human approval',
    };
  }

  const gateError = validateApprovalGates(approvalGates);
  if (gateError) {
    return {
      merged: false,
      status: 'refused',
      pr: pr ?? null,
      sha: null,
      reason: gateError,
    };
  }

  const cfg = normalizeGithubConfig(githubConfig);
  if (cfg.missing.length > 0) {
    return {
      merged: false,
      status: 'missing_config',
      pr: pr ?? null,
      sha: null,
      reason: `Missing GitHub configuration: ${cfg.missing.join(', ')}`,
    };
  }

  if (!validatePrNumber(pr)) {
    return {
      merged: false,
      status: 'invalid_input',
      pr: pr ?? null,
      sha: null,
      reason: 'pr must be a positive integer',
    };
  }

  const liveChecks = await checkPrChecks(
    { githubConfig: cfg, pr, requiredChecks },
    { fetchImpl, timeoutMs },
  );
  if (liveChecks.status !== 'pass') {
    return {
      merged: false,
      status: 'refused',
      pr,
      sha: null,
      reason: liveChecks.reason || `Live GitHub checks not passed (${liveChecks.status})`,
    };
  }

  const repoPath = `/repos/${encodeURIComponent(cfg.owner)}/${encodeURIComponent(cfg.repo)}`;
  const body = { merge_method: mergeMethod };
  if (commitTitle?.trim()) {
    body.commit_title = commitTitle.trim();
  } else if (mutant?.id) {
    body.commit_title = `test: catch mutant ${mutant.id}`;
  }

  const response = await githubRequest({
    config: cfg,
    method: 'PUT',
    path: `${repoPath}/pulls/${pr}/merge`,
    body,
    fetchImpl,
    timeoutMs,
  });

  if (!response.ok) {
    return {
      merged: false,
      status: response.status,
      pr,
      sha: null,
      reason: response.error,
    };
  }

  if (response.data?.merged !== true) {
    return {
      merged: false,
      status: 'refused',
      pr,
      sha: null,
      reason: response.data?.message || 'GitHub did not confirm merge',
    };
  }

  return {
    merged: true,
    status: 'merged',
    pr,
    branch,
    sha: response.data.sha || null,
    reason: null,
  };
}
