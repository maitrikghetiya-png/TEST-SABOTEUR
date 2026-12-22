import { readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { loadConfig, loadDotEnv, validateEnv } from './config.js';
import { DEFAULT_LOG_PATH, logEvent } from './logger.js';
import {
  DEFAULT_STATE_PATH,
  isTerminalStep,
  loadState,
  updateMutant,
  upsertMutant,
} from './state.js';
import { sendMakeWebhook } from './integrations/make-hook.js';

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
  if (verdict.sonarGate !== 'pass') {
    return `SonarQube quality gate not passed (${verdict.sonarGate || 'missing'})`;
  }
  if (verdict.githubChecks !== 'pass') {
    return `GitHub PR checks not passed (${verdict.githubChecks || 'missing'})`;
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

async function processMutant({
  mutant,
  record,
  config,
  agents,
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
        });
      } catch (err) {
        const reason = `referee error: ${err.message}`;
        await transition({ step: 'needs_you', reason }, 'NEEDS_YOU', 'referee_error', err.message);
        return current;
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
          mergeResult = await mergePr({ mutant, branch: current.branch, pr: current.pr });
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
      const isGateOrCheckMissing =
        verdict?.sonarGate === 'missing' ||
        verdict?.sonarGate === 'timeout' ||
        verdict?.githubChecks === 'missing' ||
        verdict?.githubChecks === 'timeout';

      // Never retry blindly on missing/timed-out external gates — surface immediately.
      if (isGateOrCheckMissing || current.attempts >= maxWriterAttempts) {
        await transition(
          { step: 'needs_you', reason: blockingReason },
          'NEEDS_YOU',
          isGateOrCheckMissing ? 'gate_unavailable' : 'retry_limit',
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
  agents,
  mergePr = null,
  notify = (event, payload) => sendMakeWebhook(config.makeWebhookUrl, { event, ...payload }),
} = {}) {
  if (!agents?.saboteur || !agents?.runner || !agents?.writer || !agents?.referee) {
    throw new Error(
      'Missing required agent implementations: saboteur, runner, writer, and referee must be provided.',
    );
  }

  if (config.omegaEnabled) {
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

async function main() {
  loadDotEnv();
  validateEnv(process.env, { requireLive: true });
  throw new Error(
    'Member 2 (Saboteur/Runner) and Member 3 (Writer/Referee/Reporter) modules are not yet wired. ' +
      'Run `npm test` to verify Member 1 orchestrator, state, config, and logger modules.',
  );
}

const isDirectRun =
  process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href;

if (isDirectRun) {
  main().catch((err) => {
    console.error(`[test-saboteur] ${err.message}`);
    process.exitCode = 1;
  });
}
