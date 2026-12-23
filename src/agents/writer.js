import { runWriter } from '../writer.js';

/**
 * Writer agent adapter status.
 * `writeTest` and `createWriterAdapter` wrap `runWriter` in `../writer.js`
 * matching the orchestrator and Omega workflow contract.
 */
export const WRITER_AGENT_STATUS = 'adapter_ready';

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
 * Resolves Writer timeout consistently across `timeoutMs`, `TIRION_TIMEOUT_MS`
 * (milliseconds), and `TIRION_TIMEOUT` (seconds).
 */
export function resolveWriterTimeoutMs(contextTimeoutMs, env = process.env) {
  if (typeof contextTimeoutMs === 'number' && Number.isFinite(contextTimeoutMs) && contextTimeoutMs > 0) {
    return contextTimeoutMs;
  }
  const msRaw = env?.TIRION_TIMEOUT_MS;
  if (msRaw !== undefined && String(msRaw).trim() !== '') {
    const parsedMs = Number(msRaw);
    if (Number.isFinite(parsedMs) && parsedMs > 0) return parsedMs;
  }
  const secRaw = env?.TIRION_TIMEOUT;
  if (secRaw !== undefined && String(secRaw).trim() !== '') {
    const parsedSec = Number(secRaw);
    if (Number.isFinite(parsedSec) && parsedSec > 0) return parsedSec * 1000;
  }
  return undefined;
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
  const resolvedEnv = ctx.env ?? process.env;

  const writerInput = {
    runId: ctx.runId,
    mutant: normalizeMutant(mutant),
    repoDir: ctx.repoDir,
    baseRef: ctx.baseRef,
    worktreeDir: ctx.worktreeDir,
    candidateBranch: ctx.existingBranch ?? ctx.candidateBranch,
    attempt: ctx.attempt ?? 1,
    refereeFeedback: resolveRefereeFeedback(ctx),
    timeoutMs: resolveWriterTimeoutMs(ctx.timeoutMs, resolvedEnv),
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

/**
 * Creates a configured Writer adapter bound to `repoDir`, `baseRef`, and
 * timeout/command defaults so callers do not need to supply them per mutant.
 */
export function createWriterAdapter(options = {}) {
  return {
    writeTest(mutant, context = {}) {
      const mergedContext = {
        runId: options.runId,
        repoDir: options.repoDir,
        baseRef: options.baseRef,
        timeoutMs: options.timeoutMs,
        tirionCommand: options.tirionCommand,
        reasoningEffort: options.reasoningEffort,
        permissionMode: options.permissionMode,
        runCommand: options.runCommand,
        env: options.env,
        ...context,
      };
      return writeTest(mutant, mergedContext);
    },
  };
}
