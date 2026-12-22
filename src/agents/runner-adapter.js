import { runRunner } from './runner.js';

/**
 * Creates an orchestrator-compatible single-mutant Runner adapter.
 *
 * @param {object} options
 * @param {string} [options.projectDir]
 * @param {string} [options.command]
 * @param {string[]} [options.args]
 * @param {number} [options.timeoutMs]
 * @param {object} [options.env]
 * @param {string} [options.tempRoot]
 * @returns {{ runMutant: (mutant: object) => Promise<object> }}
 */
export function createRunnerAdapter(options = {}) {
  return {
    async runMutant(mutant) {
      const results = await runRunner({
        mutants: [mutant],
        projectDir: options.projectDir,
        command: options.command,
        args: options.args,
        timeoutMs: options.timeoutMs,
        env: options.env,
        tempRoot: options.tempRoot,
      });

      const result = results[0];

      if (!result) {
        return {
          status: 'invalid',
          error: 'Runner returned no result for the mutant.',
          diagnostics: null,
        };
      }

      return {
        ...result,
        diagnostics: {
          reason: result.reason,
          stdout: result.stdout,
          stderr: result.stderr,
          exitCode: result.exitCode,
          signal: result.signal,
          durationMs: result.durationMs,
        },
        error: result.status === 'invalid'
          ? result.stderr || result.reason || 'Mutant execution failed.'
          : null,
      };
    },
  };
}
