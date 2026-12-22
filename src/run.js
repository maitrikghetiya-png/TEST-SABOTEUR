import { spawn } from 'node:child_process';
import { cp, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { applyMutant, normalizeFilePath } from './mutate.js';

export const DEFAULT_TIMEOUT_MS = 10_000;
const TEMP_DIR_PREFIX = 'test-saboteur-run-';

const IMPORT_ERROR_PATTERNS = [
  /ERR_MODULE_NOT_FOUND/,
  /ERR_PACKAGE_PATH_NOT_EXPORTED/,
  /ERR_INVALID_MODULE_SPECIFIER/,
  /ERR_UNSUPPORTED_DIR_IMPORT/,
  /ERR_UNSUPPORTED_ESM_URL_SCHEME/,
  /ERR_REQUIRE_ESM/,
  /Cannot find module\b/,
  /Cannot find package\b/,
  /does not provide an export named\b/,
  /is not exported from\b/,
];

const SYNTAX_ERROR_PATTERNS = [/\bSyntaxError:/];

const RUNTIME_ERROR_LINE_PATTERNS = [
  /^\s*TypeError:/,
  /^\s*ReferenceError:/,
  /^\s*RangeError:/,
  /^\s*URIError:/,
  /^\s*EvalError:/,
];

const ASSERTION_ERROR_PATTERNS = [/\bAssertionError\b/, /\bERR_ASSERTION\b/];
const TEST_FAILURE_HEADER_PATTERN = /^(?:\s*✖\s|test at\s)/;
const DIFF_LINE_PATTERN = /^\s*[+-]\s/;

/**
 * Validate mutant input before touching the filesystem or spawning a process.
 * @param {object} mutant
 */
function validateMutant(mutant) {
  if (!mutant || typeof mutant !== 'object') {
    throw new TypeError('mutant must be an object.');
  }
  if (typeof mutant.id !== 'string' || !mutant.id.trim()) {
    throw new TypeError('mutant.id must be a non-empty string.');
  }
  if (typeof mutant.filePath !== 'string' || !mutant.filePath.trim()) {
    throw new TypeError('mutant.filePath must be a non-empty string.');
  }
  if (!Number.isInteger(mutant.start) || !Number.isInteger(mutant.end) || mutant.start < 0 || mutant.end <= mutant.start) {
    throw new RangeError('mutant must have valid integer start and end positions with end > start.');
  }
  if (typeof mutant.originalOperator !== 'string' || typeof mutant.replacementOperator !== 'string') {
    throw new TypeError('mutant must specify string originalOperator and replacementOperator.');
  }
}

/**
 * Validate and normalize a mutant's relative file path, rejecting absolute paths and traversal.
 * @param {string} rawFilePath
 * @returns {string}
 */
function sanitizeRelativeMutantPath(rawFilePath) {
  if (rawFilePath.includes('\0')) {
    throw new Error(`Invalid mutant filePath (contains null byte): "${rawFilePath}"`);
  }
  const withForwardSlashes = String(rawFilePath).trim().replaceAll('\\', '/');
  if (!withForwardSlashes || withForwardSlashes.startsWith('/') || /^[a-zA-Z]:\//.test(withForwardSlashes)) {
    throw new Error(`Invalid mutant filePath (must be relative): "${rawFilePath}"`);
  }

  const normalized = normalizeFilePath(withForwardSlashes);
  const segments = normalized.split('/');
  if (segments.some((seg) => seg === '..' || seg === '')) {
    throw new Error(`Invalid mutant filePath (path traversal or empty segment): "${rawFilePath}"`);
  }

  return normalized;
}

/**
 * Resolve the mutant target file strictly inside `tempDir`, including symlink protection.
 * Handles both paths relative to `projectDir` (e.g. `src/rules.js`) and paths
 * prefixed with `projectDir`'s basename (e.g. `demo/src/rules.js` when `projectDir` is `.../demo`).
 *
 * @param {string} tempDir
 * @param {string} projectDir
 * @param {string} mutantFilePath
 * @returns {Promise<string>}
 */
async function resolveTargetFile(tempDir, projectDir, mutantFilePath) {
  const safeRelative = sanitizeRelativeMutantPath(mutantFilePath);
  const resolvedRoot = path.resolve(tempDir);
  const projectBase = path.basename(path.resolve(projectDir));

  let candidateRelative = safeRelative;
  if (projectBase && safeRelative.startsWith(`${projectBase}/`)) {
    candidateRelative = safeRelative.slice(projectBase.length + 1);
  }

  const resolvedTarget = path.resolve(resolvedRoot, candidateRelative);
  if (!resolvedTarget.startsWith(`${resolvedRoot}${path.sep}`)) {
    throw new Error(`Resolved mutant path escapes temporary directory: "${mutantFilePath}"`);
  }

  const realRoot = await realpath(resolvedRoot);
  try {
    const realTarget = await realpath(resolvedTarget);
    if (!realTarget.startsWith(`${realRoot}${path.sep}`)) {
      throw new Error(`Resolved mutant path escapes temporary directory via symlink: "${mutantFilePath}"`);
    }
    return realTarget;
  } catch (error) {
    if (error?.code === 'ENOENT') {
      return resolvedTarget;
    }
    throw error;
  }
}

/**
 * Detect genuine runtime error lines outside AssertionError messages/diffs.
 * Prevents an `AssertionError` whose expected/actual text mentions `TypeError:`
 * from being misclassified as `invalid/runtime`, while still classifying mixed
 * suites with a real runtime crash as `invalid/runtime`.
 *
 * @param {string} output
 * @returns {boolean}
 */
function hasGenuineRuntimeError(output) {
  let inAssertionBlock = false;
  for (const line of output.split(/\r?\n/)) {
    if (TEST_FAILURE_HEADER_PATTERN.test(line)) {
      inAssertionBlock = false;
      continue;
    }
    if (ASSERTION_ERROR_PATTERNS.some((pattern) => pattern.test(line))) {
      inAssertionBlock = true;
      continue;
    }
    if (inAssertionBlock || DIFF_LINE_PATTERN.test(line)) {
      continue;
    }
    if (RUNTIME_ERROR_LINE_PATTERNS.some((pattern) => pattern.test(line))) {
      return true;
    }
  }
  return false;
}

/**
 * Classify a non-zero test execution from captured output and timeout flag.
 *
 * Only genuine assertion failures are classified as `caught`.
 * Syntax, import, runtime, and timeout failures are classified as `invalid`
 * with a specific `reason`.
 *
 * @param {string} stdout
 * @param {string} stderr
 * @param {boolean} timedOut
 * @returns {{ status: 'caught' | 'invalid', reason: null | 'syntax' | 'import' | 'runtime' | 'timeout' }}
 */
export function classifyFailure(stdout, stderr, timedOut = false) {
  if (timedOut) {
    return { status: 'invalid', reason: 'timeout' };
  }

  const output = `${stdout ?? ''}\n${stderr ?? ''}`;

  // Check import/module errors before SyntaxError because missing-export errors
  // in Node.js ESM are formatted as "SyntaxError: ... does not provide an export named".
  if (IMPORT_ERROR_PATTERNS.some((pattern) => pattern.test(output))) {
    return { status: 'invalid', reason: 'import' };
  }
  if (SYNTAX_ERROR_PATTERNS.some((pattern) => pattern.test(output))) {
    return { status: 'invalid', reason: 'syntax' };
  }
  if (hasGenuineRuntimeError(stdout ?? '') || hasGenuineRuntimeError(stderr ?? '')) {
    return { status: 'invalid', reason: 'runtime' };
  }
  if (ASSERTION_ERROR_PATTERNS.some((pattern) => pattern.test(output))) {
    return { status: 'caught', reason: null };
  }

  return { status: 'invalid', reason: 'runtime' };
}

/**
 * Execute a command without a shell, enforcing a timeout and capturing output.
 * @param {{ command: string, args: string[], cwd: string, timeoutMs: number, env?: NodeJS.ProcessEnv }} params
 * @returns {Promise<{ exitCode: number | null, signal: string | null, stdout: string, stderr: string, timedOut: boolean, error: Error | null }>}
 */
function executeCommand({ command, args, cwd, timeoutMs, env }) {
  return new Promise((resolve) => {
    let stdout = '';
    let stderr = '';
    let timedOut = false;
    let settled = false;
    let termTimer = null;
    let killTimer = null;

    const finish = (result) => {
      if (settled) return;
      settled = true;
      if (termTimer) clearTimeout(termTimer);
      if (killTimer) clearTimeout(killTimer);
      resolve(result);
    };

    let child;
    try {
      // Strip NODE_TEST_CONTEXT so nested `node --test` runs execute independently
      // even when the Runner itself is invoked inside Node's test runner.
      const childEnv = env ? { ...process.env, ...env } : { ...process.env };
      delete childEnv.NODE_TEST_CONTEXT;

      child = spawn(command, args, {
        cwd,
        env: childEnv,
        stdio: ['ignore', 'pipe', 'pipe'],
        shell: false,
      });
    } catch (error) {
      finish({ exitCode: null, signal: null, stdout: '', stderr: '', timedOut: false, error });
      return;
    }

    child.stdout?.on('data', (chunk) => {
      stdout += chunk.toString();
    });

    child.stderr?.on('data', (chunk) => {
      stderr += chunk.toString();
    });

    child.on('error', (error) => {
      finish({ exitCode: null, signal: null, stdout, stderr, timedOut, error });
    });

    child.on('close', (exitCode, signal) => {
      finish({ exitCode, signal, stdout, stderr, timedOut, error: null });
    });

    termTimer = setTimeout(() => {
      timedOut = true;
      child.kill('SIGTERM');
      killTimer = setTimeout(() => {
        child.kill('SIGKILL');
      }, 500);
      killTimer.unref?.();
    }, timeoutMs);
    termTimer.unref?.();
  });
}

/**
 * Run a single mutant in an isolated temporary copy of the target project.
 *
 * @param {object} mutant - Mutant object produced by `generateMutants`.
 * @param {object} [options]
 * @param {string} [options.projectDir] - Directory to copy into isolation (defaults to `./demo`).
 * @param {string} [options.command] - Executable to run (defaults to `process.execPath`).
 * @param {string[]} [options.args] - Arguments passed to `command` (defaults to `['--test']`).
 * @param {number} [options.timeoutMs] - Per-mutant timeout in milliseconds (defaults to `10000`).
 * @param {string} [options.tempRoot] - Optional parent directory for isolated temp copies (defaults to `os.tmpdir()`).
 * @param {NodeJS.ProcessEnv} [options.env] - Optional extra environment variables.
 * @returns {Promise<object>} Structured execution result.
 */
export async function runMutant(mutant, options = {}) {
  validateMutant(mutant);

  const projectDir = path.resolve(options.projectDir ?? 'demo');
  const command = options.command ?? process.execPath;
  const args = options.args ?? ['--test'];
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const tempRoot = options.tempRoot;
  const env = options.env;

  if (typeof command !== 'string' || !command.trim()) {
    throw new TypeError('options.command must be a non-empty string.');
  }
  if (!Array.isArray(args) || args.some((arg) => typeof arg !== 'string')) {
    throw new TypeError('options.args must be an array of strings.');
  }
  if (typeof timeoutMs !== 'number' || !Number.isFinite(timeoutMs) || timeoutMs <= 0) {
    throw new RangeError('options.timeoutMs must be a positive finite number.');
  }
  if (tempRoot !== undefined && (typeof tempRoot !== 'string' || !tempRoot.trim())) {
    throw new TypeError('options.tempRoot must be a non-empty string when provided.');
  }

  // Validate file path before creating any temporary directory.
  sanitizeRelativeMutantPath(mutant.filePath);

  const startedAt = Date.now();
  const timestamp = new Date(startedAt).toISOString();
  const resolvedTempRoot = tempRoot !== undefined ? path.resolve(tempRoot) : os.tmpdir();
  let tempDir = null;
  let result;

  try {
    if (tempRoot !== undefined) {
      await mkdir(resolvedTempRoot, { recursive: true });
    }
    tempDir = await mkdtemp(path.join(resolvedTempRoot, TEMP_DIR_PREFIX));
    await cp(projectDir, tempDir, { recursive: true, force: true });

    const targetFile = await resolveTargetFile(tempDir, projectDir, mutant.filePath);
    const originalSource = await readFile(targetFile, 'utf8');
    const mutatedSource = applyMutant(originalSource, mutant);
    await writeFile(targetFile, mutatedSource, 'utf8');

    const execResult = await executeCommand({ command, args, cwd: tempDir, timeoutMs, env });
    const durationMs = Date.now() - startedAt;

    if (execResult.error) {
      result = {
        mutantId: mutant.id,
        filePath: mutant.filePath,
        status: 'invalid',
        reason: 'runtime',
        exitCode: execResult.exitCode,
        signal: execResult.signal,
        durationMs,
        stdout: execResult.stdout,
        stderr: execResult.stderr || execResult.error.message,
        timestamp,
        tempDirCleaned: false,
      };
    } else if (!execResult.timedOut && execResult.exitCode === 0) {
      result = {
        mutantId: mutant.id,
        filePath: mutant.filePath,
        status: 'survived',
        reason: null,
        exitCode: 0,
        signal: execResult.signal,
        durationMs,
        stdout: execResult.stdout,
        stderr: execResult.stderr,
        timestamp,
        tempDirCleaned: false,
      };
    } else {
      const classification = classifyFailure(execResult.stdout, execResult.stderr, execResult.timedOut);
      result = {
        mutantId: mutant.id,
        filePath: mutant.filePath,
        status: classification.status,
        reason: classification.reason,
        exitCode: execResult.exitCode,
        signal: execResult.signal,
        durationMs,
        stdout: execResult.stdout,
        stderr: execResult.stderr,
        timestamp,
        tempDirCleaned: false,
      };
    }
  } catch (error) {
    const durationMs = Date.now() - startedAt;
    const message = error?.message ?? String(error);
    result = {
      mutantId: mutant.id,
      filePath: mutant.filePath,
      status: 'invalid',
      reason: 'runtime',
      exitCode: null,
      signal: null,
      durationMs,
      stdout: '',
      stderr: message,
      timestamp,
      tempDirCleaned: false,
    };
  } finally {
    if (tempDir) {
      try {
        await rm(tempDir, { recursive: true, force: true });
        result.tempDirCleaned = true;
      } catch {
        result.tempDirCleaned = false;
      }
    }
  }

  return result;
}
