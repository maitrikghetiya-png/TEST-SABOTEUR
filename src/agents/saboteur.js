import { generateMutants } from '../mutate.js';

/**
 * Lightweight, Omega-independent wrapper around `generateMutants`.
 *
 * Accepts a source string and relative file path, validates inputs, and returns
 * the structured mutant queue preserving the shared mutant contract
 * (`id`, `filePath`, `diff`, `description`, plus AST location metadata).
 *
 * @param {object} input
 * @param {string} input.source - JavaScript source text to analyze.
 * @param {string} input.filePath - Relative file path for deterministic IDs and metadata.
 * @param {Iterable<string>} [input.skipIds] - Completed mutant IDs to skip (restart-friendly).
 * @param {string} [input.sourceType] - Optional Acorn sourceType ('module' or 'script').
 * @param {boolean} [input.includeCode] - Include full `mutatedCode` on each mutant.
 * @returns {Array<object>}
 */
export function runSaboteur(input) {
  if (!input || typeof input !== 'object') {
    throw new TypeError('input must be an object.');
  }
  if (typeof input.source !== 'string') {
    throw new TypeError('input.source must be a string.');
  }
  if (typeof input.filePath !== 'string' || !input.filePath.trim()) {
    throw new TypeError('input.filePath must be a non-empty string.');
  }
  if (
    input.skipIds !== undefined &&
    input.skipIds !== null &&
    (typeof input.skipIds === 'string' || typeof input.skipIds[Symbol.iterator] !== 'function')
  ) {
    throw new TypeError('input.skipIds must be a non-string iterable when provided.');
  }

  return generateMutants(input.source, {
    filePath: input.filePath,
    skipIds: input.skipIds ?? undefined,
    sourceType: input.sourceType,
    includeCode: input.includeCode,
  });
}
