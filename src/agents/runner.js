import { DEFAULT_TIMEOUT_MS, runMutant } from '../run.js';

/**
 * Build a contract-consistent error result when an individual mutant execution throws.
 * @param {object} mutant
 * @param {unknown} error
 * @param {number} startedAt
 * @returns {object}
 */
function buildUnexpectedErrorResult(mutant, error, startedAt) {
  return {
    mutantId: typeof mutant?.id === 'string' && mutant.id.trim() ? mutant.id : null,
    filePath: typeof mutant?.filePath === 'string' && mutant.filePath.trim() ? mutant.filePath : null,
    status: 'invalid',
    reason: 'runtime',
    exitCode: null,
    signal: null,
    durationMs: Date.now() - startedAt,
    stdout: '',
    stderr: error instanceof Error ? error.message : String(error),
    timestamp: new Date(startedAt).toISOString(),
    tempDirCleaned: false,
  };
}

/**
 * Lightweight, Omega-independent wrapper around `runMutant` for batch execution.
 *
 * Executes each unique mutant sequentially in isolation, supports skipping
 * already-completed mutant IDs, and captures individual execution failures
 * without losing results for the rest of the batch.
 *
 * @param {object} input
 * @param {Array<object>} input.mutants - Mutant queue produced by Saboteur / `generateMutants`.
 * @param {string} [input.projectDir] - Target project directory to copy for each mutant.
 * @param {string} [input.command] - Test executable passed to `runMutant`.
 * @param {string[]} [input.args] - Arguments passed to `command`.
 * @param {number} [input.timeoutMs] - Per-mutant timeout in milliseconds.
 * @param {Iterable<string>} [input.completedIds] - Previously completed mutant IDs to skip.
 * @param {NodeJS.ProcessEnv} [input.env] - Optional extra environment variables.
 * @param {(result: object, mutant: object) => void | Promise<void>} [input.onResult] - Optional per-result hook.
 * @param {object} [deps] - Injectable dependencies for testing.
 * @param {(mutant: object, options: object) => Promise<object>} [deps.runMutantImpl]
 * @returns {Promise<Array<object>>}
 */
export async function runRunner(input, deps = {}) {
  if (!input || typeof input !== 'object') {
    throw new TypeError('input must be an object.');
  }
  if (!Array.isArray(input.mutants)) {
    throw new TypeError('input.mutants must be an array.');
  }
  if (
    input.completedIds !== undefined &&
    input.completedIds !== null &&
    (typeof input.completedIds === 'string' || typeof input.completedIds[Symbol.iterator] !== 'function')
  ) {
    throw new TypeError('input.completedIds must be a non-string iterable when provided.');
  }
  if (input.onResult !== undefined && typeof input.onResult !== 'function') {
    throw new TypeError('input.onResult must be a function when provided.');
  }

  const timeoutMs = input.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  if (typeof timeoutMs !== 'number' || !Number.isFinite(timeoutMs) || timeoutMs <= 0) {
    throw new RangeError('input.timeoutMs must be a positive finite number.');
  }

  const executeMutant = deps.runMutantImpl ?? runMutant;
  const seenIds = new Set(input.completedIds ?? []);
  const runOptions = {
    projectDir: input.projectDir,
    command: input.command,
    args: input.args,
    timeoutMs,
    tempRoot: input.tempRoot,
    env: input.env,
  };

  const results = [];

  for (const mutant of input.mutants) {
    const hasId = typeof mutant?.id === 'string' && mutant.id.trim().length > 0;
    if (hasId) {
      if (seenIds.has(mutant.id)) {
        continue;
      }
      seenIds.add(mutant.id);
    }

    const startedAt = Date.now();
    let result;
    try {
      result = await executeMutant(mutant, runOptions);
    } catch (error) {
      result = buildUnexpectedErrorResult(mutant, error, startedAt);
    }

    results.push(result);
    if (input.onResult) {
      try {
        await input.onResult(result, mutant);
      } catch {
        // Isolate observer callback errors so the rest of the batch still executes.
      }
    }
  }

  return results;
}
