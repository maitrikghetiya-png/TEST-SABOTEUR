import { spawn } from 'node:child_process';
import { readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { loadConfig, loadDotEnv, validateEnv } from './config.js';
import { DEFAULT_LOG_PATH, logEvent, redactSecrets } from './logger.js';
import {
  DEFAULT_STATE_PATH,
  isTerminalStep,
  loadState,
  updateMutant,
  upsertMutant,
} from './state.js';
import { sendMakeWebhook } from './integrations/make-hook.js';
import { createSaboteurAdapter } from './agents/saboteur-adapter.js';
import { createRunnerAdapter } from './agents/runner-adapter.js';
import { createWriterAdapter, resolveWriterTimeoutMs } from './agents/writer.js';
import { isTestFile, parseGitStatusPorcelain } from './writer.js';
import { createRefereeAdapter } from './agents/referee.js';
import { createReporterAdapter } from './agents/reporter.js';
import { checkPrChecks, mergePr as githubMergePr, openOrReusePr } from './integrations/github.js';
import { fetchSonarQualityGate } from './referee.js';
import {
  DEFAULT_CHECKPOINT_PATH,
  loadCheckpoint,
} from './workflows/omega-checkpoints.js';
import {
  buildTestSaboteurWorkflow,
  executeMutantWorkflow,
  validateTestSaboteurWorkflow,
} from './workflows/omega-workflow.js';

export const TEMP_DIR_PREFIX = 'saboteur-';
export const WORKTREE_TEMP_ROOT_NAME = 'test-saboteur-worktrees';
export const REQUIRED_VERIFICATION_RUNS = 3;

/**
 * Deletes stale temporary mutation copies left behind by an interrupted run.
 * Never removes active paths explicitly listed in `activePaths`.
 */
export async function cleanupStaleTempDirs(
  baseTmpDir = tmpdir(),
  prefix = TEMP_DIR_PREFIX,
  { activePaths = [] } = {},
) {
  const removed = [];
  const activeSet = new Set(activePaths.map((p) => String(p)));
  let entries;
  try {
    entries = await readdir(baseTmpDir, { withFileTypes: true });
  } catch {
    return removed;
  }

  for (const entry of entries) {
    if (!entry.isDirectory() || !entry.name.startsWith(prefix)) continue;
    const fullPath = join(baseTmpDir, entry.name);
    if (activeSet.has(fullPath)) continue;
    await rm(fullPath, { recursive: true, force: true }).catch(() => {});
    removed.push(fullPath);
  }
  return removed;
}

/**
 * Removes stale Writer worktree directories that are NOT referenced by any
 * non-terminal mutant in saved state.
 */
export async function cleanupStaleWorktreeDirs(
  baseTmpDir = tmpdir(),
  state = {},
  { rootName = WORKTREE_TEMP_ROOT_NAME } = {},
) {
  const activeDirs = new Set(
    Object.values(state)
      .filter((r) => r && !isTerminalStep(r.step) && r.worktreeDir)
      .map((r) => String(r.worktreeDir)),
  );
  const rootDir = join(baseTmpDir, rootName);
  const removed = [];
  let runEntries;
  try {
    runEntries = await readdir(rootDir, { withFileTypes: true });
  } catch {
    return removed;
  }

  for (const runEntry of runEntries) {
    if (!runEntry.isDirectory()) continue;
    const runPath = join(rootDir, runEntry.name);
    let mutantEntries;
    try {
      mutantEntries = await readdir(runPath, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const mutantEntry of mutantEntries) {
      if (!mutantEntry.isDirectory()) continue;
      const mutantPath = join(runPath, mutantEntry.name);
      if (activeDirs.has(mutantPath)) continue;
      await rm(mutantPath, { recursive: true, force: true }).catch(() => {});
      removed.push(mutantPath);
    }
  }
  return removed;
}

/**
 * Strict merge gate. Missing, pending, timeout, or failed values NEVER pass.
 */
export function isMergeApproved(verdict) {
  if (!verdict || typeof verdict !== 'object') return false;
  return (
    verdict.ok === true &&
    verdict.runs === REQUIRED_VERIFICATION_RUNS &&
    verdict.diffClean === true &&
    verdict.sonarGate === 'pass' &&
    verdict.githubChecks === 'pass'
  );
}

/**
 * Determines the exact reason a Referee verdict blocked advancement.
 */
export function getBlockingReason(verdict) {
  if (!verdict || typeof verdict !== 'object') return 'missing referee verdict';
  if (verdict.ok !== true) return verdict.reason || 'referee rejected candidate test';
  if (verdict.runs !== REQUIRED_VERIFICATION_RUNS) {
    return `expected ${REQUIRED_VERIFICATION_RUNS} verification runs, got ${verdict.runs ?? 'none'}`;
  }
  if (verdict.diffClean !== true) return verdict.reason || 'diff check failed';
  if (verdict.githubChecks !== 'pass') {
    return verdict.reason || `GitHub PR checks not passed (${verdict.githubChecks || 'missing'})`;
  }
  if (verdict.sonarGate !== 'pass') {
    return verdict.reason || `SonarQube quality gate not passed (${verdict.sonarGate || 'missing'})`;
  }
  return null;
}

export function summarizeState(state) {
  const records = Object.values(state);
  const counts = {
    total: records.length,
    caught: 0,
    survived: 0,
    equivalent: 0,
    ready_to_merge: 0,
    merged: 0,
    needs_you: 0,
    in_progress: 0,
  };
  for (const r of records) {
    if (r.step === 'caught') counts.caught += 1;
    else if (r.step === 'survived') counts.survived += 1;
    else if (r.step === 'equivalent') counts.equivalent += 1;
    else if (r.step === 'ready_to_merge') counts.ready_to_merge += 1;
    else if (r.step === 'merged') counts.merged += 1;
    else if (r.step === 'needs_you') counts.needs_you += 1;
    else counts.in_progress += 1;
  }
  return counts;
}

/**
 * Builds the default five-agent adapter bundle using existing module factories.
 * Avoids duplicating any agent, GitHub, or Tirion implementation.
 */
export function createDefaultAgents({
  config = loadConfig(),
  projectDir = 'demo',
  sourceDir = 'src',
  repoDir = process.cwd(),
  baseRef = 'HEAD',
  logPath = DEFAULT_LOG_PATH,
  reportPath = 'runs/report.html',
  runId = 'default',
  skipIds = undefined,
} = {}) {
  const writerTimeoutMs = resolveWriterTimeoutMs(
    config.tirion?.timeoutSeconds ? config.tirion.timeoutSeconds * 1000 : config.writerTimeoutMs,
  );

  return {
    saboteur: createSaboteurAdapter({ projectDir, sourceDir, skipIds }),
    runner: createRunnerAdapter({
      projectDir,
      timeoutMs: config.runnerTimeoutMs,
    }),
    writer: createWriterAdapter({
      runId,
      repoDir,
      baseRef,
      timeoutMs: writerTimeoutMs,
      tirionCommand: config.tirion?.command ?? config.tirionCommand,
      reasoningEffort: config.tirion?.reasoningEffort,
      permissionMode: config.tirion?.permissionMode,
    }),
    referee: createRefereeAdapter({
      runId,
      repoDir,
      baseRef,
      timeoutMs: config.runnerTimeoutMs,
      sonarConfig: config.sonarqube,
      enforceSonarInReferee: false,
    }),
    reporter: createReporterAdapter({
      logPath,
      reportPath,
    }),
  };
}

function runGitCommand({ args, cwd, timeoutMs = 30_000 }) {
  return new Promise((resolve) => {
    let stdout = '';
    let stderr = '';
    let settled = false;
    const finish = (res) => {
      if (settled) return;
      settled = true;
      resolve(res);
    };

    let child;
    try {
      child = spawn('git', args, {
        cwd,
        env: process.env,
        stdio: ['ignore', 'pipe', 'pipe'],
        shell: false,
      });
    } catch (error) {
      finish({ exitCode: null, stdout: '', stderr: '', error });
      return;
    }

    child.stdout?.on('data', (c) => {
      stdout += c.toString();
    });
    child.stderr?.on('data', (c) => {
      stderr += c.toString();
    });
    child.on('error', (error) => finish({ exitCode: null, stdout, stderr, error }));
    child.on('close', (exitCode) => finish({ exitCode, stdout, stderr, error: null }));

    if (timeoutMs > 0) {
      const timer = setTimeout(() => {
        child.kill('SIGTERM');
        finish({ exitCode: null, stdout, stderr, error: new Error(`git ${args[0]} timed out after ${timeoutMs}ms`) });
      }, timeoutMs);
      timer.unref?.();
    }
  });
}

const PROTECTED_BRANCH_RE = /^(?:refs\/heads\/|origin\/)?(?:main|master|develop)$/i;
const FORBIDDEN_COMMIT_PATH_RE =
  /(?:^|\/)(?:\.env(?:\..*)?|node_modules|runs|state|coverage)(?:\/|$)|\.(?:log|pem|key)$/i;

function isValidBranchName(branch) {
  if (typeof branch !== 'string') return false;
  const trimmed = branch.trim();
  if (!trimmed || trimmed.startsWith('-') || /\s/.test(trimmed) || trimmed.includes('..')) {
    return false;
  }
  return !/[\x00-\x1f\x7f~^:?*[\\]/.test(trimmed);
}

function isApprovedTestCandidatePath(filePath, allowedSet = null) {
  const normalized = String(filePath ?? '').trim().replaceAll('\\', '/').replace(/^\.\//, '');
  if (!normalized || FORBIDDEN_COMMIT_PATH_RE.test(normalized)) return false;
  if (!isTestFile(normalized)) return false;
  if (allowedSet && !allowedSet.has(normalized)) return false;
  return true;
}

/**
 * Verifies the worktree contains only approved test-file changes, stages only
 * those test files (never `git add -A`), commits, and pushes `branch` to `remote`.
 * Never force-pushes, never commits pre-existing staged files, and never pushes
 * protected branches.
 */
export async function pushCandidateBranch({
  worktreeDir,
  branch,
  mutantId = null,
  allowedFiles = null,
  remote = 'origin',
  runCommand = runGitCommand,
  secrets = [],
} = {}) {
  const safeBranch = typeof branch === 'string' ? branch.trim() : '';
  if (!isValidBranchName(safeBranch)) {
    return {
      ok: false,
      status: 'invalid_input',
      reason: 'Candidate branch must be a valid non-empty branch name.',
    };
  }
  if (PROTECTED_BRANCH_RE.test(safeBranch)) {
    return { ok: false, status: 'refused', reason: `Refusing to push protected branch "${safeBranch}".` };
  }
  const safeRemote = typeof remote === 'string' ? remote.trim() : '';
  if (!safeRemote || safeRemote.startsWith('-') || /\s/.test(safeRemote)) {
    return { ok: false, status: 'invalid_input', reason: 'Invalid git remote name.' };
  }
  if (typeof worktreeDir !== 'string' || !worktreeDir.trim()) {
    return { ok: false, status: 'invalid_input', reason: 'worktreeDir is required to push candidate branch.' };
  }

  const scrub = (msg) => redactSecrets(String(msg || ''), secrets);
  const allowedSet = Array.isArray(allowedFiles)
    ? new Set(allowedFiles.map((f) => String(f ?? '').trim().replaceAll('\\', '/').replace(/^\.\//, '')))
    : null;

  // 1. Refuse pre-existing staged changes so unrelated staged edits are never silently committed.
  const preStagedRes = await runCommand({
    command: 'git',
    args: ['diff', '--cached', '--name-only'],
    cwd: worktreeDir,
  });
  if (preStagedRes.error || preStagedRes.exitCode !== 0) {
    return {
      ok: false,
      status: 'git_error',
      reason: scrub(preStagedRes.error?.message || preStagedRes.stderr || 'git diff --cached failed'),
    };
  }
  const preStagedFiles = String(preStagedRes.stdout || '')
    .split(/\r?\n/)
    .map((s) => s.trim())
    .filter(Boolean);
  if (preStagedFiles.length > 0) {
    return {
      ok: false,
      status: 'unsafe_staged_changes',
      reason: `Refusing to commit with pre-existing staged files: ${preStagedFiles.join(', ')}`,
    };
  }

  // 2. Inspect worktree status and reject any non-test, secret, log, or dependency files.
  const statusRes = await runCommand({
    command: 'git',
    args: ['status', '--porcelain=v1', '-uall'],
    cwd: worktreeDir,
  });
  if (statusRes.error || statusRes.exitCode !== 0) {
    return {
      ok: false,
      status: 'git_error',
      reason: scrub(statusRes.error?.message || statusRes.stderr || 'git status failed'),
    };
  }

  const changedFiles = parseGitStatusPorcelain(statusRes.stdout || '');
  const disallowedFiles = changedFiles.filter((f) => !isApprovedTestCandidatePath(f, allowedSet));
  if (disallowedFiles.length > 0) {
    return {
      ok: false,
      status: 'unsafe_files',
      reason: `Refusing to stage/commit disallowed files: ${disallowedFiles.join(', ')}`,
    };
  }

  const testFilesToStage = changedFiles.filter((f) => isApprovedTestCandidatePath(f, allowedSet));
  if (testFilesToStage.length > 0) {
    const addRes = await runCommand({
      command: 'git',
      args: ['add', '--', ...testFilesToStage],
      cwd: worktreeDir,
    });
    if (addRes.error || addRes.exitCode !== 0) {
      return {
        ok: false,
        status: 'git_error',
        reason: scrub(addRes.error?.message || addRes.stderr || 'git add failed'),
      };
    }

    // 3. Re-verify staged diff contains only approved test files before committing.
    const postStagedRes = await runCommand({
      command: 'git',
      args: ['diff', '--cached', '--name-only'],
      cwd: worktreeDir,
    });
    if (postStagedRes.error || postStagedRes.exitCode !== 0) {
      return {
        ok: false,
        status: 'git_error',
        reason: scrub(postStagedRes.error?.message || postStagedRes.stderr || 'git diff --cached verification failed'),
      };
    }
    const stagedFiles = String(postStagedRes.stdout || '')
      .split(/\r?\n/)
      .map((s) => s.trim())
      .filter(Boolean);
    const unsafeStaged = stagedFiles.filter((f) => !isApprovedTestCandidatePath(f, allowedSet));
    if (unsafeStaged.length > 0) {
      return {
        ok: false,
        status: 'unsafe_files',
        reason: `Refusing to commit unsafe staged files: ${unsafeStaged.join(', ')}`,
      };
    }

    if (stagedFiles.length > 0) {
      const commitMsg = mutantId
        ? `test: add regression test for mutant ${mutantId}`
        : `test: add regression test on ${safeBranch}`;
      const commitRes = await runCommand({
        command: 'git',
        args: ['commit', '-m', commitMsg, '--', ...stagedFiles],
        cwd: worktreeDir,
      });
      if (commitRes.error || commitRes.exitCode !== 0) {
        return {
          ok: false,
          status: 'git_error',
          reason: scrub(commitRes.error?.message || commitRes.stderr || 'git commit failed'),
        };
      }
    }
  }

  // 4. Push branch without --force.
  const pushRes = await runCommand({
    command: 'git',
    args: ['push', '-u', '--', safeRemote, safeBranch],
    cwd: worktreeDir,
  });
  if (pushRes.error || pushRes.exitCode !== 0) {
    return {
      ok: false,
      status: 'push_failed',
      reason: scrub(pushRes.error?.message || pushRes.stderr || `git push failed with code ${pushRes.exitCode}`),
    };
  }

  return {
    ok: true,
    status: 'pushed',
    branch: safeBranch,
    remote: safeRemote,
    committedFiles: testFilesToStage,
    reason: null,
  };
}

/**
 * Builds separate GitHub PR open/reuse, checks, and merge handlers backed by
 * the single existing `src/integrations/github.js` module.
 */
export function createDefaultGithubHandlers({
  config = loadConfig(),
  requiredChecks = [],
  remote = 'origin',
  runCommand = runGitCommand,
  fetchImpl = globalThis.fetch,
} = {}) {
  const secrets = [config.github?.token].filter((v) => typeof v === 'string' && v.length >= 6);

  return {
    async openPr({ mutant, branch, worktreeDir } = {}) {
      const pushResult = await pushCandidateBranch({
        worktreeDir,
        branch,
        mutantId: mutant?.id ?? null,
        remote,
        runCommand,
        secrets,
      });
      if (!pushResult.ok) {
        return {
          ok: false,
          status: pushResult.status,
          pr: null,
          url: null,
          branch: branch ?? null,
          reused: false,
          reason: pushResult.reason,
        };
      }

      const prResult = await openOrReusePr(
        {
          githubConfig: config.github,
          branch,
          baseBranch: config.github?.baseBranch,
          title: mutant?.id ? `test: catch mutant ${mutant.id}` : '',
          body: mutant?.description
            ? `Automated regression test for mutant \`${mutant.id}\`: ${mutant.description}`
            : '',
        },
        { fetchImpl },
      );

      return {
        ...prResult,
        reason: prResult.error || null,
      };
    },
    githubChecks: ({ pr }) =>
      checkPrChecks({ githubConfig: config.github, pr, requiredChecks }, { fetchImpl }),
    mergePr: ({ mutant, branch, pr, approvalGates }) =>
      githubMergePr(
        {
          githubConfig: config.github,
          mutant,
          branch,
          pr,
          autoMerge: config.autoMerge === true,
          approvalGates,
          requiredChecks,
        },
        { fetchImpl },
      ),
  };
}

async function processMutant({
  mutant,
  record,
  config,
  agents,
  openPr,
  githubChecks,
  sonarGate,
  mergePr,
  statePath,
  logPath,
}) {
  let current = record;
  const maxWriterAttempts = config.maxRetries + 1;

  const transition = async (patch, action, result = '', reason = '') => {
    const updated = await updateMutant(current.id, patch, statePath);
    current = updated.record;
    await logEvent(
      { actor: 'orchestrator', action, mutantId: current.id, result, reason },
      { logPath },
    );
  };

  if (isTerminalStep(current.step)) {
    await logEvent(
      { actor: 'orchestrator', action: 'SKIP', mutantId: current.id, result: current.step },
      { logPath },
    );
    return current;
  }

  // Step 1: Runner (from queued or interrupted testing)
  if (current.step === 'queued' || current.step === 'testing') {
    await transition({ step: 'testing' }, 'TEST_START', 'testing');
    let runResult;
    try {
      runResult = await agents.runner.runMutant(mutant);
    } catch (err) {
      await transition(
        { step: 'needs_you', reason: `runner error: ${err.message}` },
        'NEEDS_YOU',
        'runner_error',
        err.message,
      );
      return current;
    }

    if (runResult?.status === 'caught') {
      await transition(
        { step: 'caught', diagnostics: runResult.diagnostics ?? null, reason: null },
        'CAUGHT',
        'caught',
      );
      return current;
    }
    if (runResult?.status === 'equivalent') {
      await transition(
        {
          step: 'equivalent',
          equivalent: true,
          diagnostics: runResult.diagnostics ?? null,
          reason: runResult.reason || 'suspected equivalent mutant',
        },
        'EQUIVALENT',
        'equivalent',
        runResult.reason || 'suspected equivalent mutant',
      );
      return current;
    }
    if (runResult?.status !== 'survived') {
      const reason = runResult?.error || `unexpected runner status: ${runResult?.status || 'missing'}`;
      await transition(
        { step: 'needs_you', reason, diagnostics: runResult?.diagnostics ?? null },
        'NEEDS_YOU',
        'runner_invalid',
        reason,
      );
      return current;
    }

    await transition(
      { step: 'survived', diagnostics: runResult.diagnostics ?? null, reason: null },
      'SURVIVED',
      'survived',
    );
  }

  // Step 2 & 3: Test Writer <-> Referee loop with bounded retries
  while (current.step === 'survived' || current.step === 'writing' || current.step === 'verifying') {
    if (current.step === 'survived' || current.step === 'writing') {
      if (current.attempts >= maxWriterAttempts) {
        const reason = current.reason || `retry limit reached (${config.maxRetries} retries)`;
        await transition({ step: 'needs_you', reason }, 'NEEDS_YOU', 'retry_limit', reason);
        return current;
      }

      const nextAttempt = current.attempts + 1;
      await transition(
        { step: 'writing', attempts: nextAttempt },
        'WRITE_START',
        `attempt_${nextAttempt}_of_${maxWriterAttempts}`,
      );

      let writeResult;
      try {
        writeResult = await agents.writer.writeTest(mutant, {
          attempt: nextAttempt,
          existingBranch: current.branch,
          existingPr: current.pr,
          lastReason: current.reason,
        });
      } catch (err) {
        const reason = `writer error: ${err.message}`;
        await transition({ step: 'needs_you', reason }, 'NEEDS_YOU', 'writer_error', err.message);
        return current;
      }

      if (!writeResult?.ok) {
        const reason = writeResult?.error || 'writer failed to produce candidate test';
        if (nextAttempt >= maxWriterAttempts) {
          await transition({ step: 'needs_you', reason }, 'NEEDS_YOU', 'writer_failed', reason);
          return current;
        }
        await transition({ step: 'writing', reason }, 'WRITE_RETRY', 'failed', reason);
        continue;
      }

      await transition(
        {
          step: 'verifying',
          branch: writeResult.branch ?? current.branch,
          pr: writeResult.pr ?? current.pr,
          worktreeDir: writeResult.worktreeDir ?? current.worktreeDir ?? null,
          reason: null,
        },
        'VERIFY_START',
        'verifying',
        writeResult.branch || '',
      );
    }

    if (current.step === 'verifying') {
      let verdict;
      try {
        verdict = await agents.referee.verify(mutant, {
          branch: current.branch,
          pr: current.pr,
          attempts: current.attempts,
          worktreeDir: current.worktreeDir ?? null,
        });
      } catch (err) {
        const reason = `referee error: ${err.message}`;
        await transition({ step: 'needs_you', reason }, 'NEEDS_YOU', 'referee_error', err.message);
        return current;
      }

      // Separate PR open/reuse, GitHub checks, and SonarQube stages when external handlers are wired.
      const coreOk =
        verdict?.ok === true &&
        verdict?.runs === REQUIRED_VERIFICATION_RUNS &&
        verdict?.diffClean === true;

      if (coreOk && !current.pr && typeof openPr === 'function') {
        let prResult;
        try {
          prResult = await openPr({
            mutant,
            branch: current.branch,
            worktreeDir: current.worktreeDir ?? null,
          });
        } catch (err) {
          prResult = { ok: false, pr: null, reason: `PR open/reuse error: ${err.message}` };
        }

        if (!prResult?.ok || !Number.isInteger(prResult?.pr) || prResult.pr <= 0) {
          const reason = prResult?.reason || prResult?.error || 'Failed to open or reuse GitHub PR';
          await transition({ step: 'needs_you', reason }, 'NEEDS_YOU', 'pr_failed', reason);
          return current;
        }

        await transition(
          {
            step: 'verifying',
            pr: prResult.pr,
            branch: prResult.branch ?? current.branch,
            reason: null,
          },
          'PR_READY',
          prResult.reused ? 'reused' : 'opened',
          `#${prResult.pr}`,
        );
      }

      if (
        coreOk &&
        !current.pr &&
        (typeof githubChecks === 'function' || typeof sonarGate === 'function')
      ) {
        const reason = 'PR number is required before GitHub checks and SonarQube gate';
        await transition({ step: 'needs_you', reason }, 'NEEDS_YOU', 'missing_pr', reason);
        return current;
      }

      if (coreOk && typeof githubChecks === 'function') {
        let ghResult;
        try {
          ghResult = await githubChecks({ mutant, branch: current.branch, pr: current.pr });
        } catch (err) {
          ghResult = { status: 'missing', reason: `GitHub checks error: ${err.message}` };
        }
        verdict = {
          ...verdict,
          githubChecks: ghResult?.status === 'pass' ? 'pass' : ghResult?.status || 'missing',
          reason:
            ghResult?.status === 'pass'
              ? verdict.reason
              : ghResult?.reason || `GitHub PR checks not passed (${ghResult?.status || 'missing'})`,
        };
      }

      if (coreOk && verdict?.githubChecks === 'pass' && typeof sonarGate === 'function') {
        let sonarResult;
        try {
          sonarResult = await sonarGate({ mutant, branch: current.branch, pr: current.pr });
        } catch (err) {
          sonarResult = { status: 'missing', reason: `SonarQube gate error: ${err.message}` };
        }
        verdict = {
          ...verdict,
          sonarGate: sonarResult?.status === 'pass' ? 'pass' : sonarResult?.status || 'missing',
          reason:
            sonarResult?.status === 'pass'
              ? verdict.reason
              : sonarResult?.reason || `SonarQube quality gate not passed (${sonarResult?.status || 'missing'})`,
        };
      }

      if (isMergeApproved(verdict)) {
        if (!config.autoMerge) {
          await transition(
            { step: 'ready_to_merge', reason: 'all checks passed; AUTO_MERGE=false' },
            'READY_TO_MERGE',
            'ready_to_merge',
            'awaiting human merge approval',
          );
          return current;
        }

        if (typeof mergePr !== 'function') {
          const reason = 'AUTO_MERGE=true but no mergePr handler is configured';
          await transition({ step: 'needs_you', reason }, 'NEEDS_YOU', 'missing_merger', reason);
          return current;
        }

        let mergeResult;
        try {
          mergeResult = await mergePr({
            mutant,
            branch: current.branch,
            pr: current.pr,
            approvalGates: {
              ok: verdict.ok,
              runs: verdict.runs,
              diffClean: verdict.diffClean,
              sonarGate: verdict.sonarGate,
              githubChecks: verdict.githubChecks,
            },
          });
        } catch (err) {
          const reason = `merge error: ${err.message}`;
          await transition({ step: 'needs_you', reason }, 'NEEDS_YOU', 'merge_error', err.message);
          return current;
        }

        if (mergeResult?.merged === true) {
          await transition({ step: 'merged', reason: null }, 'MERGED', 'merged');
          return current;
        }

        const reason = mergeResult?.reason || 'merge was not confirmed by GitHub';
        await transition({ step: 'needs_you', reason }, 'NEEDS_YOU', 'merge_blocked', reason);
        return current;
      }

      const blockingReason = getBlockingReason(verdict);
      const isGateOrCheckBlocking =
        coreOk &&
        (typeof githubChecks === 'function' || typeof sonarGate === 'function');
      const isGateOrCheckMissing =
        verdict?.sonarGate === 'missing' ||
        verdict?.sonarGate === 'timeout' ||
        verdict?.sonarGate === 'pending' ||
        verdict?.githubChecks === 'missing' ||
        verdict?.githubChecks === 'timeout' ||
        verdict?.githubChecks === 'pending';

      // Never retry blindly on missing, pending, timed-out, or failed external gates — surface immediately.
      if (isGateOrCheckBlocking || isGateOrCheckMissing || current.attempts >= maxWriterAttempts) {
        await transition(
          { step: 'needs_you', reason: blockingReason },
          'NEEDS_YOU',
          isGateOrCheckBlocking || isGateOrCheckMissing ? 'gate_unavailable' : 'retry_limit',
          blockingReason,
        );
        return current;
      }

      await transition(
        { step: 'writing', reason: blockingReason },
        'REFEREE_REJECT',
        `retry_${current.attempts}_of_${config.maxRetries}`,
        blockingReason,
      );
    }
  }

  return current;
}

export async function runOrchestrator({
  config = loadConfig(),
  statePath = DEFAULT_STATE_PATH,
  logPath = DEFAULT_LOG_PATH,
  baseTmpDir = tmpdir(),
  agents = null,
  openPr = null,
  githubChecks = null,
  sonarGate = null,
  mergePr = null,
  notify = (event, payload) => sendMakeWebhook(config.makeWebhookUrl, { event, ...payload }),
} = {}) {
  if (!agents?.saboteur || !agents?.runner || !agents?.writer || !agents?.referee) {
    throw new Error(
      'Missing required agent implementations: saboteur, runner, writer, and referee must be provided.',
    );
  }

  if (config.omegaEnabled) {
    const workflow = buildTestSaboteurWorkflow({
      autoMerge: config.autoMerge,
      maxAttempts: config.maxRetries + 1,
    });
    const validation = validateTestSaboteurWorkflow(workflow);
    if (!validation.valid) {
      throw new Error(
        `Invalid Omega workflow graph: ${validation.errors.map((e) => e.message).join('; ')}`,
      );
    }
    throw new Error(
      'OMEGA_ENABLED=true is not yet active: Omega workflow graph must be validated with validateAgentWorkflow before enabling.',
    );
  }

  const existingState = await loadState(statePath);
  const removedDirs = await cleanupStaleTempDirs(baseTmpDir);
  const removedWorktrees = await cleanupStaleWorktreeDirs(baseTmpDir, existingState);
  const allRemoved = [...removedDirs, ...removedWorktrees];
  if (allRemoved.length > 0) {
    await logEvent(
      {
        actor: 'orchestrator',
        action: 'CLEANUP',
        result: `removed_${allRemoved.length}_stale_tmp_dirs`,
      },
      { logPath },
    );
  }

  const existingCount = Object.keys(existingState).length;
  await logEvent(
    {
      actor: 'orchestrator',
      action: existingCount > 0 ? 'RESUME' : 'START',
      result: `existing=${existingCount} autoMerge=${config.autoMerge} maxRetries=${config.maxRetries}`,
    },
    { logPath },
  );

  const discovered = await agents.saboteur.generateMutants();
  for (const mutant of discovered) {
    const { created } = await upsertMutant(mutant, statePath);
    if (created) {
      await logEvent(
        { actor: 'saboteur', action: 'QUEUED', mutantId: mutant.id, result: mutant.change },
        { logPath },
      );
    }
  }

  for (const mutant of discovered) {
    const state = await loadState(statePath);
    const record = state[mutant.id];
    if (!record) continue;
    await processMutant({
      mutant,
      record,
      config,
      agents,
      openPr,
      githubChecks,
      sonarGate,
      mergePr,
      statePath,
      logPath,
    });
  }

  const finalState = await loadState(statePath);
  const summary = summarizeState(finalState);

  if (agents.reporter?.generate) {
    try {
      const reportResult = await agents.reporter.generate({ state: finalState, logPath });
      await logEvent(
        {
          actor: 'reporter',
          action: 'REPORT',
          result: reportResult?.reportPath || 'generated',
        },
        { logPath },
      );
    } catch (err) {
      await logEvent(
        { actor: 'reporter', action: 'REPORT_ERROR', result: 'failed', reason: err.message },
        { logPath },
      );
    }
  }

  const webhookResult = await notify('run_complete', { summary, autoMerge: config.autoMerge });
  if (webhookResult && !webhookResult.skipped) {
    await logEvent(
      {
        actor: 'orchestrator',
        action: 'WEBHOOK',
        result: webhookResult.sent ? 'sent' : 'failed',
        reason: webhookResult.reason || '',
      },
      { logPath },
    );
  }

  await logEvent(
    {
      actor: 'orchestrator',
      action: 'FINISH',
      result: `total=${summary.total} caught=${summary.caught} ready=${summary.ready_to_merge} merged=${summary.merged} needs_you=${summary.needs_you}`,
    },
    { logPath },
  );

  return { state: finalState, summary, removedDirs, webhookResult };
}

/**
 * Normalizes a `fetchSonarQualityGate()` result into an explicit workflow status:
 *   'pass' | 'fail' | 'pending' | 'missing'
 * Never treats missing, unavailable, auth-error, timeout, or pending as 'pass'.
 */
export function normalizeSonarGateResult(raw, { secrets = [] } = {}) {
  const safeReason = (text) => redactSecrets(String(text || ''), secrets);

  if (!raw || typeof raw !== 'object') {
    return { status: 'missing', rawStatus: 'MISSING', reason: 'SonarQube quality gate result is missing.' };
  }

  const rawStatus = String(raw.status ?? '').trim().toUpperCase() || 'MISSING';
  const reason = safeReason(raw.details || `SonarQube quality gate status: ${rawStatus}`);

  if (raw.missing === true || rawStatus === 'MISSING' || rawStatus === 'ERROR' && raw.missing === true) {
    return { status: 'missing', rawStatus, reason };
  }
  if (rawStatus === 'PENDING' || rawStatus === 'IN_PROGRESS' || rawStatus === 'NONE') {
    return { status: 'pending', rawStatus, reason };
  }
  if (rawStatus === 'OK' && raw.passed === true) {
    return { status: 'pass', rawStatus, reason: null };
  }
  return { status: 'fail', rawStatus, reason };
}

/**
 * Builds a dedicated, bounded SonarQube quality-gate handler backed by the
 * existing `fetchSonarQualityGate()` implementation in `src/referee.js`.
 */
export function createDefaultSonarGateHandler({
  config = loadConfig(),
  fetchImpl = globalThis.fetch,
  timeoutMs = 15_000,
  maxAttempts = 1,
  pollIntervalMs = 2_000,
  sleepImpl = (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
  nowImpl = () => Date.now(),
} = {}) {
  const totalAttempts = Number.isInteger(maxAttempts) && maxAttempts >= 1 ? maxAttempts : 1;
  const maxTotalMs = Number.isFinite(config.sonarqubeTimeoutMs) && config.sonarqubeTimeoutMs > 0
    ? config.sonarqubeTimeoutMs
    : timeoutMs * totalAttempts;

  return async function sonarGate({ pr } = {}) {
    const sonarConfig = config.sonarqube;
    const secrets = [sonarConfig?.token].filter((v) => typeof v === 'string' && v.length >= 6);

    if (!sonarConfig || !sonarConfig.projectKey || !sonarConfig.token) {
      return {
        status: 'missing',
        rawStatus: 'MISSING',
        reason: 'SonarQube Cloud configuration is missing.',
      };
    }

    if (!pr) {
      return {
        status: 'missing',
        rawStatus: 'MISSING',
        reason: 'Pull request number is required to query SonarQube Cloud quality gate.',
      };
    }

    const startedAt = nowImpl();
    let lastNormalized = {
      status: 'missing',
      rawStatus: 'MISSING',
      reason: 'SonarQube quality gate check did not execute.',
    };

    for (let attempt = 1; attempt <= totalAttempts; attempt += 1) {
      const elapsed = nowImpl() - startedAt;
      const remainingMs = maxTotalMs - elapsed;
      if (remainingMs <= 0) {
        return {
          status: 'missing',
          rawStatus: 'TIMEOUT',
          reason: `SonarQube quality gate check timed out after ${maxTotalMs}ms.`,
        };
      }

      const requestTimeoutMs = Math.min(timeoutMs, remainingMs);
      const raw = await fetchSonarQualityGate({
        sonarConfig,
        pullRequestKey: pr,
        fetchImpl,
        timeoutMs: requestTimeoutMs,
      });

      lastNormalized = normalizeSonarGateResult(raw, { secrets });
      if (lastNormalized.status !== 'pending' || attempt >= totalAttempts) {
        return lastNormalized;
      }

      const waitMs = Math.min(pollIntervalMs, Math.max(0, maxTotalMs - (nowImpl() - startedAt)));
      if (waitMs > 0) {
        await sleepImpl(waitMs);
      }
    }

    return lastNormalized;
  };
}

async function main() {
  loadDotEnv();
  const config = validateEnv(process.env, { requireLive: true });
  const agents = createDefaultAgents({ config });
  const { openPr, githubChecks, mergePr } = createDefaultGithubHandlers({ config });
  const sonarGate = createDefaultSonarGateHandler({ config });
  const workflow = buildTestSaboteurWorkflow({
    autoMerge: config.autoMerge,
    maxAttempts: config.maxRetries + 1,
  });
  const validation = validateTestSaboteurWorkflow(workflow);
  if (!validation.valid) {
    throw new Error(
      `Invalid Omega workflow graph: ${validation.errors.map((e) => e.message).join('; ')}`,
    );
  }
  await runOrchestrator({
    config,
    agents,
    openPr,
    githubChecks,
    sonarGate,
    mergePr,
  });
}

export {
  DEFAULT_CHECKPOINT_PATH,
  loadCheckpoint,
  executeMutantWorkflow,
};

const isDirectRun =
  process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href;

if (isDirectRun) {
  main().catch((err) => {
    console.error(`[test-saboteur] ${err.message}`);
    process.exitCode = 1;
  });
}
