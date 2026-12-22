import crypto from 'node:crypto';
import * as acorn from 'acorn';
import { simple as walkSimple } from 'acorn-walk';

/**
 * Supported operator mutations grouped by category.
 */
export const MUTATION_MAP = Object.freeze({
  '>': Object.freeze({ replacement: '>=', type: 'comparison' }),
  '>=': Object.freeze({ replacement: '>', type: 'comparison' }),
  '<': Object.freeze({ replacement: '<=', type: 'comparison' }),
  '<=': Object.freeze({ replacement: '<', type: 'comparison' }),
  '+': Object.freeze({ replacement: '-', type: 'arithmetic' }),
  '-': Object.freeze({ replacement: '+', type: 'arithmetic' }),
  '&&': Object.freeze({ replacement: '||', type: 'logical' }),
  '||': Object.freeze({ replacement: '&&', type: 'logical' }),
});

/**
 * Normalize a file path to forward slashes without leading "./".
 * @param {string} filePath
 * @returns {string}
 */
export function normalizeFilePath(filePath) {
  const normalized = String(filePath ?? '')
    .trim()
    .replaceAll('\\', '/')
    .replace(/^\.\//, '');
  return normalized || 'unknown.js';
}

/**
 * Generate a deterministic mutant ID from file path, operator span, and replacement.
 * @param {{ filePath: string, start: number, end: number, originalOperator?: string, replacementOperator: string }} info
 * @returns {string}
 */
export function createMutantId({ filePath, start, end, originalOperator = '', replacementOperator }) {
  const payload = [
    normalizeFilePath(filePath),
    start,
    end,
    originalOperator,
    replacementOperator,
  ].join(':');
  const hash = crypto.createHash('sha256').update(payload).digest('hex').slice(0, 12);
  return `m_${hash}`;
}

/**
 * Binary-search the first token index with `token.start >= targetOffset`.
 * @param {Array<object>} tokens
 * @param {number} targetOffset
 * @returns {number}
 */
function findFirstTokenIndexAtOrAfter(tokens, targetOffset) {
  let low = 0;
  let high = tokens.length;
  while (low < high) {
    const mid = (low + high) >>> 1;
    if (tokens[mid].start < targetOffset) {
      low = mid + 1;
    } else {
      high = mid;
    }
  }
  return low;
}

/**
 * Locate the exact operator token for a BinaryExpression or LogicalExpression node.
 *
 * Uses the parser's real token stream so comments, strings, and whitespace
 * between `left` and `right` can never be mistaken for the operator.
 *
 * @param {object} node
 * @param {Array<object>} tokens
 * @returns {object | null}
 */
function findOperatorToken(node, tokens) {
  const startIndex = findFirstTokenIndexAtOrAfter(tokens, node.left.end);
  for (let i = startIndex; i < tokens.length; i += 1) {
    const token = tokens[i];
    if (token.end > node.right.start) {
      break;
    }
    // Skip closing parentheses wrapping the left operand, e.g. `((a)) > b`.
    if (token.type.label === ')') {
      continue;
    }
    if (token.value === node.operator) {
      return token;
    }
    break;
  }
  return null;
}

/**
 * Build a compact unified diff snippet showing the mutated line in context.
 * @param {string} originalSource
 * @param {string} mutatedSource
 * @param {string} filePath
 * @param {number} line - 1-indexed line number where the mutation starts.
 * @returns {string}
 */
function buildDiff(originalSource, mutatedSource, filePath, line) {
  const origLines = originalSource.split(/\r?\n/);
  const mutLines = mutatedSource.split(/\r?\n/);
  const lineIndex = Math.max(0, line - 1);
  const before = origLines[lineIndex] ?? '';
  const after = mutLines[lineIndex] ?? '';

  return [
    `--- a/${filePath}`,
    `+++ b/${filePath}`,
    `@@ -${line},1 +${line},1 @@`,
    `-${before}`,
    `+${after}`,
  ].join('\n');
}

/**
 * Parse JavaScript source safely with Acorn while collecting its token stream.
 * @param {string} source
 * @param {string} filePath
 * @param {string} sourceType
 * @returns {{ ast: object, tokens: Array<object> }}
 */
function parseSource(source, filePath, sourceType) {
  const tokens = [];
  try {
    const ast = acorn.parse(source, {
      ecmaVersion: 'latest',
      sourceType,
      locations: true,
      onToken: tokens,
    });
    return { ast, tokens };
  } catch (cause) {
    const line = cause?.loc?.line ?? null;
    const column = cause?.loc?.column ?? null;
    const where = line !== null ? `${filePath}:${line}:${column}` : filePath;
    const error = new Error(`Failed to parse ${where}: ${cause?.message ?? String(cause)}`, {
      cause,
    });
    error.name = 'MutateParseError';
    error.filePath = filePath;
    error.loc = cause?.loc ?? null;
    throw error;
  }
}

/**
 * Apply exactly one mutant to the given source string without mutating any external state.
 *
 * Validates that the target slice still matches `mutant.originalOperator` so stale
 * mutants cannot silently corrupt modified files.
 *
 * @param {string} source
 * @param {object} mutant
 * @returns {string}
 */
export function applyMutant(source, mutant) {
  if (typeof source !== 'string') {
    throw new TypeError('source must be a string.');
  }
  if (!mutant || typeof mutant !== 'object') {
    throw new TypeError('mutant must be an object.');
  }

  const { start, end, originalOperator, replacementOperator } = mutant;
  if (!Number.isInteger(start) || !Number.isInteger(end) || start < 0 || end <= start) {
    throw new RangeError('mutant must have valid integer start and end positions with end > start.');
  }
  if (end > source.length) {
    throw new RangeError(
      `mutant span [${start}, ${end}) is out of range for source of length ${source.length}.`
    );
  }
  if (typeof originalOperator !== 'string' || typeof replacementOperator !== 'string') {
    throw new TypeError('mutant must specify string originalOperator and replacementOperator.');
  }

  const actual = source.slice(start, end);
  if (actual !== originalOperator) {
    throw new Error(
      `Mutant operator mismatch at [${start}, ${end}): expected "${originalOperator}", found "${actual}".`
    );
  }

  return source.slice(0, start) + replacementOperator + source.slice(end);
}

/**
 * Generate a deterministic list of single-operator AST mutants for JavaScript source code.
 *
 * Each returned mutant follows a contract compatible with the Test Writer module:
 * `{ id, filePath, line, column, start, end, mutationType, originalOperator, replacementOperator, description, diff, mutatedCode? }`.
 *
 * @param {string} source - JavaScript source text to analyze.
 * @param {object} [options]
 * @param {string} [options.filePath='unknown.js'] - Relative file path used in IDs and metadata.
 * @param {string} [options.sourceType='module'] - Acorn sourceType ('module' or 'script').
 * @param {boolean} [options.includeCode=true] - Include full `mutatedCode` on each mutant.
 * @param {Iterable<string>} [options.skipIds] - Mutant IDs to omit (for restart-friendly runs).
 * @returns {Array<object>}
 */
export function generateMutants(source, options = {}) {
  if (typeof source !== 'string') {
    throw new TypeError('source must be a string.');
  }

  const filePath = normalizeFilePath(options.filePath ?? 'unknown.js');
  const sourceType = options.sourceType ?? 'module';
  const includeCode = options.includeCode ?? true;
  const skipSet = options.skipIds ? new Set(options.skipIds) : null;

  const { ast, tokens } = parseSource(source, filePath, sourceType);

  const candidates = [];
  const visitExpression = (node) => {
    const rule = MUTATION_MAP[node.operator];
    if (!rule) {
      return;
    }
    const token = findOperatorToken(node, tokens);
    if (!token) {
      return;
    }
    candidates.push({
      start: token.start,
      end: token.end,
      line: token.loc.start.line,
      column: token.loc.start.column,
      originalOperator: node.operator,
      replacementOperator: rule.replacement,
      mutationType: rule.type,
    });
  };

  walkSimple(ast, {
    BinaryExpression: visitExpression,
    LogicalExpression: visitExpression,
  });

  // Sort deterministically by source position and replacement operator.
  candidates.sort((a, b) => {
    if (a.start !== b.start) return a.start - b.start;
    if (a.end !== b.end) return a.end - b.end;
    return a.replacementOperator.localeCompare(b.replacementOperator);
  });

  const mutants = [];
  const seenIds = new Set();
  let lastEnd = -1;

  for (const candidate of candidates) {
    // Guard against duplicate or overlapping operator spans.
    if (candidate.start < lastEnd) {
      continue;
    }

    const id = createMutantId({
      filePath,
      start: candidate.start,
      end: candidate.end,
      originalOperator: candidate.originalOperator,
      replacementOperator: candidate.replacementOperator,
    });

    if (seenIds.has(id)) {
      continue;
    }
    seenIds.add(id);
    lastEnd = candidate.end;

    if (skipSet?.has(id)) {
      continue;
    }

    const draft = {
      id,
      filePath,
      line: candidate.line,
      column: candidate.column,
      start: candidate.start,
      end: candidate.end,
      mutationType: candidate.mutationType,
      originalOperator: candidate.originalOperator,
      replacementOperator: candidate.replacementOperator,
      description: `Mutate ${candidate.mutationType} operator '${candidate.originalOperator}' to '${candidate.replacementOperator}' at ${filePath}:${candidate.line}:${candidate.column}`,
    };

    const mutatedCode = applyMutant(source, draft);
    draft.diff = buildDiff(source, mutatedCode, filePath, candidate.line);
    if (includeCode) {
      draft.mutatedCode = mutatedCode;
    }

    mutants.push(draft);
  }

  return mutants;
}
