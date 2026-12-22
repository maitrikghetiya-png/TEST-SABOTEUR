import { runWriter } from '../writer.js';

/**
 * Pending Omega agent registration status.
 * `writeTest` is an Omega-independent adapter over `src/writer.js` matching
 * the shared contract in `docs/architecture.md`.
 */
export const WRITER_AGENT_STATUS = 'pending_omega_integration';

function normalizeMutant(mutant) {
  if (!mutant || typeof mutant !== 'object') return mutant;
  return {
    ...mutant,
    filePath: mutant.filePath ?? mutant.file,
    description: mutant.description ?? mutant.change,
  };
}

function resolveRefereeFeedback(context) {
  if (context?.refereeFeedback) return context.refereeFeedback;
  if (typeof context?.lastReason === 'string' && context.lastReason.trim()) {
    return {
      verdict: 'REJECT',
      reasons: [context.lastReason.trim()],
    };
  }
  return null;
}

/**
 * Thin adapter matching the orchestrator contract:
 *   writeTest(mutant, context) -> Promise<{ ok, id, branch?, pr?, changedFiles?, error?, ... }>
 *
 * Delegates all generation, worktree isolation, CLI execution, and safety checks
 * to `runWriter` in `../writer.js`.
 *
 * @param {object} mutant
 * @param {object} [context]
 * @returns {Promise<object>}
 */
export async function writeTest(mutant, context = {}) {
  const ctx = context && typeof context === 'object' ? context : {};

  const writerInput = {
    runId: ctx.runId,
    mutant: normalizeMutant(mutant),
    repoDir: ctx.repoDir,
    baseRef: ctx.baseRef,
    worktreeDir: ctx.worktreeDir,
    candidateBranch: ctx.existingBranch ?? ctx.candidateBranch,
    attempt: ctx.attempt ?? 1,
    refereeFeedback: resolveRefereeFeedback(ctx),
    timeoutMs: ctx.timeoutMs,
    tirionCommand: ctx.tirionCommand,
    reasoningEffort: ctx.reasoningEffort,
    permissionMode: ctx.permissionMode,
  };

  const deps = {};
  if (ctx.runCommand !== undefined) deps.runCommand = ctx.runCommand;
  if (ctx.env !== undefined) deps.env = ctx.env;

  const result = await runWriter(writerInput, deps);

  return {
    ok: result.ok,
    id: result.mutantId ?? mutant?.id ?? null,
    branch: result.candidateBranch ?? ctx.existingBranch ?? null,
    pr: ctx.existingPr ?? null,
    changedFiles: result.changedFiles,
    error: result.error,
    status: result.status,
    attempt: result.attempt,
    retriesRemaining: result.retriesRemaining,
    worktreeDir: result.worktreeDir,
    testFilesChanged: result.testFilesChanged,
    sourceFilesTouched: result.sourceFilesTouched,
    cli: result.cli,
  };
}
