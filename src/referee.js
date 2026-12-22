import { spawn } from 'node:child_process';
import { cp, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import {
  DEFAULT_TIMEOUT_MS,
  MAX_ATTEMPTS,
  MAX_RETRIES,
  isTestFile,
  parseGitStatusPorcelain,
} from './writer.js';

export const VERIFICATION_RUNS = 3;
export const DEFAULT_TEST_COMMAND = ['npm', 'test'];

/**
 * Run an external command with a clean environment (stripping NODE_TEST_CONTEXT
 * so nested `node --test` invocations report their true exit codes).
 */
export function defaultRunCommand({ command, args = [], cwd, timeoutMs = DEFAULT_TIMEOUT_MS }) {
  return new Promise((resolve) => {
    let stdout = '';
    let stderr = '';
    let timedOut = false;
    let settled = false;
    let killTimer = null;
    let forceKillTimer = null;

    const finish = (result) => {
      if (settled) return;
      settled = true;
      if (killTimer) clearTimeout(killTimer);
      if (forceKillTimer) clearTimeout(forceKillTimer);
      resolve(result);
    };

    const env = { ...process.env };
    delete env.NODE_TEST_CONTEXT;

    let child;
    try {
      child = spawn(command, args, {
        cwd,
        env,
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

    if (timeoutMs > 0) {
      killTimer = setTimeout(() => {
        timedOut = true;
        child.kill('SIGTERM');
        forceKillTimer = setTimeout(() => {
          child.kill('SIGKILL');
        }, 2000);
        forceKillTimer.unref?.();
      }, timeoutMs);
      killTimer.unref?.();
    }
  });
}

const SKIP_PATTERN = /\b(?:it|test|describe|suite)\s*\.\s*skip\b|\{\s*skip\s*:\s*true\b/i;
const ONLY_PATTERN = /\b(?:it|test|describe|suite)\s*\.\s*only\b|\{\s*only\s*:\s*true\b/i;
const NOSONAR_PATTERN = /\bNOSONAR\b/i;
const TEST_DECL_PATTERN = /^\s*(?:it|test|describe|suite)\s*\(/;
const ASSERTION_PATTERN = /\b(?:assert\s*\.\s*[a-zA-Z_$][\w$]*|assert\s*\(|expect\s*\()/;
const TAUTOLOGY_PATTERN =
  /\bassert\s*\.\s*(?:ok|strictEqual|equal|deepStrictEqual|deepEqual)\s*\(\s*(?:true|1\s*,\s*1|true\s*,\s*true)\s*\)|\bexpect\s*\(\s*true\s*\)\s*\.\s*(?:toBe|toEqual|toStrictEqual)\s*\(\s*true\s*\)/;

const TIMEOUT_PATTERNS = [/timed?\s*out/i, /ETIMEDOUT/i];
const SYNTAX_ERROR_PATTERNS = [
  /\bSyntaxError\b/,
  /ERR_INVALID_TYPESCRIPT_SYNTAX/,
  /Unexpected token\b/,
  /Unexpected identifier\b/,
  /Unexpected end of input\b/,
];
const IMPORT_ERROR_PATTERNS = [
  /\bERR_MODULE_NOT_FOUND\b/,
  /\bMODULE_NOT_FOUND\b/,
  /Cannot find module\b/i,
  /Cannot find package\b/i,
  /Failed to resolve import\b/i,
  /ERR_UNSUPPORTED_ESM_URL_SCHEME/,
];
const ASSERTION_ERROR_PATTERNS = [
  /\bAssertionError\b/,
  /\bERR_ASSERTION\b/,
  /\bExpected values to be\b/i,
  /\bexpect\(.*\)\./,
  /\bactual\b[\s\S]{0,120}\bexpected\b/i,
  /\bnotStrictEqual\b/,
  /\bstrictEqual\b/,
  /\bdeepStrictEqual\b/,
];

function normalizeRelPath(filePath) {
  return String(filePath ?? '')
    .trim()
    .replaceAll('\\', '/')
    .replace(/^\.\//, '');
}

/**
 * Validate input passed to the Referee core module.
 */
export function validateRefereeInput(input) {
  const errors = [];

  if (!input || typeof input !== 'object') {
    return { valid: false, errors: ['Input must be an object.'] };
  }

  if (!input.mutant || typeof input.mutant !== 'object') {
    errors.push('mutant object is required.');
  } else {
    if (typeof input.mutant.id !== 'string' || !input.mutant.id.trim()) {
      errors.push('mutant.id must be a non-empty string.');
    }
    if (typeof input.mutant.filePath !== 'string' || !input.mutant.filePath.trim()) {
      errors.push('mutant.filePath must be a non-empty string.');
    }
    if (typeof input.mutant.diff !== 'string' || !input.mutant.diff.trim()) {
      errors.push('mutant.diff must be a non-empty string.');
    }
  }

  if (typeof input.repoDir !== 'string' || !input.repoDir.trim()) {
    errors.push('repoDir must be a non-empty string.');
  }

  if (typeof input.baseRef !== 'string' || !input.baseRef.trim()) {
    errors.push('baseRef must be a non-empty string.');
  }

  if (typeof input.worktreeDir !== 'string' || !input.worktreeDir.trim()) {
    errors.push('worktreeDir must be a non-empty string.');
  }

  if (input.attempt !== undefined) {
    if (!Number.isInteger(input.attempt) || input.attempt < 1) {
      errors.push('attempt must be a positive integer starting at 1.');
    }
  }

  if (input.timeoutMs !== undefined) {
    if (typeof input.timeoutMs !== 'number' || !Number.isFinite(input.timeoutMs) || input.timeoutMs <= 0) {
      errors.push('timeoutMs must be a positive finite number.');
    }
  }

  if (input.testCommand !== undefined) {
    if (
      !Array.isArray(input.testCommand) ||
      input.testCommand.length === 0 ||
      input.testCommand.some((part) => typeof part !== 'string' || !part.trim())
    ) {
      errors.push('testCommand must be a non-empty array of non-empty strings.');
    }
  }

  return { valid: errors.length === 0, errors };
}

/**
 * Classify a test run result so only genuine assertion failures count as mutant detection.
 */
export function classifyTestFailure({ exitCode = null, signal = null, stdout = '', stderr = '', timedOut = false, error = null }) {
  const combined = `${stdout ?? ''}\n${stderr ?? ''}\n${error?.message ?? ''}`;

  if (timedOut || TIMEOUT_PATTERNS.some((re) => re.test(combined))) {
    return 'timeout';
  }

  if (error) {
    if (error.code === 'ETIMEDOUT') return 'timeout';
    return 'runtime_error';
  }

  if (exitCode === 0 && !signal) {
    return 'pass';
  }

  if (SYNTAX_ERROR_PATTERNS.some((re) => re.test(combined))) {
    return 'syntax_error';
  }

  if (IMPORT_ERROR_PATTERNS.some((re) => re.test(combined))) {
    return 'import_error';
  }

  if (ASSERTION_ERROR_PATTERNS.some((re) => re.test(combined))) {
    return 'assertion_failure';
  }

  return 'runtime_error';
}

/**
 * Inspect git diff text and deleted files for forbidden markers and weakened/deleted tests.
 */
export function inspectTestIntegrity({ diffText = '', deletedFiles = [] }) {
  const findings = [];

  for (const file of deletedFiles) {
    if (isTestFile(file)) {
      findings.push({
        file: normalizeRelPath(file),
        rule: 'deleted_test_file',
        detail: `Existing test file was deleted: ${normalizeRelPath(file)}`,
      });
    }
  }

  let currentFile = 'unknown';
  const fileStats = new Map();
  const getFileStats = (file) => {
    if (!fileStats.has(file)) {
      fileStats.set(file, {
        removedTests: 0,
        addedTests: 0,
        removedAssertions: 0,
        addedAssertions: 0,
      });
    }
    return fileStats.get(file);
  };

  for (const line of String(diffText ?? '').split(/\r?\n/)) {
    if (line.startsWith('+++ b/')) {
      currentFile = normalizeRelPath(line.slice(6));
      continue;
    }

    if (line.startsWith('+++ ') || line.startsWith('--- ') || line.startsWith('@@')) {
      continue;
    }

    if (line.startsWith('+')) {
      const content = line.slice(1);
      const stats = getFileStats(currentFile);
      if (SKIP_PATTERN.test(content)) {
        findings.push({
          file: currentFile,
          rule: 'forbidden_skip',
          detail: `Forbidden .skip marker added: ${content.trim()}`,
        });
      }
      if (ONLY_PATTERN.test(content)) {
        findings.push({
          file: currentFile,
          rule: 'forbidden_only',
          detail: `Forbidden .only marker added: ${content.trim()}`,
        });
      }
      if (NOSONAR_PATTERN.test(content)) {
        findings.push({
          file: currentFile,
          rule: 'forbidden_nosonar',
          detail: `Forbidden NOSONAR suppression added: ${content.trim()}`,
        });
      }
      if (TAUTOLOGY_PATTERN.test(content)) {
        findings.push({
          file: currentFile,
          rule: 'weakened_assertion',
          detail: `Tautological assertion added: ${content.trim()}`,
        });
      }
      if (TEST_DECL_PATTERN.test(content)) stats.addedTests += 1;
      if (ASSERTION_PATTERN.test(content)) stats.addedAssertions += 1;
    } else if (line.startsWith('-')) {
      const content = line.slice(1);
      const stats = getFileStats(currentFile);
      if (TEST_DECL_PATTERN.test(content)) stats.removedTests += 1;
      if (ASSERTION_PATTERN.test(content)) stats.removedAssertions += 1;
    }
  }

  for (const [file, stats] of fileStats.entries()) {
    if (stats.removedTests > stats.addedTests) {
      findings.push({
        file,
        rule: 'deleted_test',
        detail: `Existing tests were deleted or reduced in ${file} (removed ${stats.removedTests}, added ${stats.addedTests}).`,
      });
    }

    if (stats.removedAssertions > stats.addedAssertions) {
      findings.push({
        file,
        rule: 'weakened_test',
        detail: `Existing assertions were removed or weakened in ${file} (removed ${stats.removedAssertions}, added ${stats.addedAssertions}).`,
      });
    }
  }

  return {
    passed: findings.length === 0,
    findings,
  };
}

/**
 * Fetch real SonarQube Cloud PR quality gate status.
 * Missing credentials, missing PR key, network failures, or non-OK statuses NEVER pass.
 */
export async function fetchSonarQualityGate({ sonarConfig, pullRequestKey, fetchImpl = globalThis.fetch, timeoutMs = 15_000 }) {
  if (!sonarConfig || typeof sonarConfig !== 'object') {
    return {
      passed: false,
      status: 'MISSING',
      missing: true,
      details: 'SonarQube Cloud configuration is missing.',
    };
  }

  const { hostUrl = 'https://sonarcloud.io', projectKey, token } = sonarConfig;
  if (!projectKey || !token || !pullRequestKey) {
    return {
      passed: false,
      status: 'MISSING',
      missing: true,
      details: 'SonarQube Cloud projectKey, token, and pullRequestKey are all required.',
    };
  }

  if (typeof fetchImpl !== 'function') {
    return {
      passed: false,
      status: 'MISSING',
      missing: true,
      details: 'No fetch implementation available to query SonarQube Cloud.',
    };
  }

  const endpoint = new URL('/api/qualitygates/project_status', hostUrl);
  endpoint.searchParams.set('projectKey', projectKey);
  endpoint.searchParams.set('pullRequest', String(pullRequestKey));

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  timer.unref?.();

  try {
    const response = await fetchImpl(endpoint.toString(), {
      method: 'GET',
      headers: {
        Authorization: `Bearer ${token}`,
        Accept: 'application/json',
      },
      signal: controller.signal,
    });

    if (!response || !response.ok) {
      return {
        passed: false,
        status: 'ERROR',
        missing: true,
        details: `SonarQube Cloud API returned HTTP ${response?.status ?? 'unknown'}.`,
      };
    }

    const body = await response.json();
    const status = body?.projectStatus?.status;
    if (typeof status !== 'string' || !status.trim()) {
      return {
        passed: false,
        status: 'MISSING',
        missing: true,
        details: 'SonarQube Cloud response did not include projectStatus.status.',
      };
    }

    const normalized = status.trim().toUpperCase();
    const passed = normalized === 'OK';
    return {
      passed,
      status: normalized,
      missing: false,
      details: passed
        ? `SonarQube Cloud PR quality gate passed (${normalized}).`
        : `SonarQube Cloud PR quality gate did not pass (${normalized}).`,
    };
  } catch (error) {
    return {
      passed: false,
      status: 'ERROR',
      missing: true,
      details: `Failed to query SonarQube Cloud PR quality gate: ${error?.message || 'unknown error'}.`,
    };
  } finally {
    clearTimeout(timer);
  }
}

function summarizeRunOutput(result) {
  const raw = `${result.stderr ?? ''}\n${result.stdout ?? ''}`.trim();
  if (!raw) return '';
  return raw.split(/\r?\n/).slice(0, 6).join(' | ').slice(0, 300);
}

async function listChangedFilesWithStatus(worktreeDir, baseRef, runCommand) {
  const diffRes = await runCommand({
    command: 'git',
    args: ['diff', '--name-status', baseRef],
    cwd: worktreeDir,
    timeoutMs: 30_000,
  });

  if (diffRes.error || diffRes.exitCode !== 0) {
    throw new Error(
      `Failed to run git diff against ${baseRef}: ${diffRes.error?.message || diffRes.stderr || `exit ${diffRes.exitCode}`}`
    );
  }

  const changedFiles = new Set();
  const deletedFiles = new Set();

  for (const rawLine of String(diffRes.stdout ?? '').split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) continue;
    const parts = line.split('\t');
    const status = parts[0] ?? '';
    const firstPath = parts[1] ? normalizeRelPath(parts[1]) : '';
    const secondPath = parts[2] ? normalizeRelPath(parts[2]) : '';

    if (firstPath) changedFiles.add(firstPath);
    if (secondPath) changedFiles.add(secondPath);
    if (status.startsWith('D') && firstPath) deletedFiles.add(firstPath);
  }

  const statusRes = await runCommand({
    command: 'git',
    args: ['status', '--porcelain', '-uall'],
    cwd: worktreeDir,
    timeoutMs: 30_000,
  });

  if (statusRes.error || statusRes.exitCode !== 0) {
    throw new Error(
      `Failed to inspect git status: ${statusRes.error?.message || statusRes.stderr || `exit ${statusRes.exitCode}`}`
    );
  }

  const untrackedFiles = [];
  for (const rawLine of String(statusRes.stdout ?? '').split(/\r?\n/)) {
    if (rawLine.startsWith('?? ')) {
      const rel = normalizeRelPath(rawLine.slice(3));
      if (rel) {
        changedFiles.add(rel);
        untrackedFiles.push(rel);
      }
    }
  }

  for (const rel of parseGitStatusPorcelain(statusRes.stdout)) {
    changedFiles.add(rel);
  }

  return {
    changedFiles: [...changedFiles],
    deletedFiles: [...deletedFiles],
    untrackedFiles,
  };
}

async function getCombinedTestDiff({ worktreeDir, baseRef, testFiles, untrackedFiles, runCommand }) {
  const diffRes = await runCommand({
    command: 'git',
    args: ['diff', '-U0', baseRef, '--', ...testFiles],
    cwd: worktreeDir,
    timeoutMs: 30_000,
  });

  let diffText = diffRes.error ? '' : String(diffRes.stdout ?? '');

  // Include untracked test files as synthetic added diffs so .skip/.only/NOSONAR checks catch them.
  for (const relPath of untrackedFiles) {
    if (!isTestFile(relPath)) continue;
    try {
      const content = await readFile(path.join(worktreeDir, relPath), 'utf8');
      const addedLines = content
        .split(/\r?\n/)
        .map((line) => `+${line}`)
        .join('\n');
      diffText += `\n+++ b/${normalizeRelPath(relPath)}\n${addedLines}\n`;
    } catch {
      // Ignore unreadable untracked files here; they will fail during test execution.
    }
  }

  return diffText;
}

async function copyTestFiles({ sourceWorktreeDir, targetWorktreeDir, testFiles, deletedFiles }) {
  const deletedSet = new Set(deletedFiles.map((f) => normalizeRelPath(f)));

  for (const relPath of testFiles) {
    const normalized = normalizeRelPath(relPath);
    if (!normalized || !isTestFile(normalized)) continue;

    const srcAbs = path.join(sourceWorktreeDir, normalized);
    const destAbs = path.join(targetWorktreeDir, normalized);

    if (deletedSet.has(normalized)) {
      await rm(destAbs, { force: true });
      continue;
    }

    await mkdir(path.dirname(destAbs), { recursive: true });
    await cp(srcAbs, destAbs);
  }
}

async function applyMutantDiff({ worktreeDir, mutantDiff, runCommand }) {
  const patchPath = path.join(worktreeDir, '.saboteur-mutant.patch');
  await writeFile(patchPath, mutantDiff.endsWith('\n') ? mutantDiff : `${mutantDiff}\n`, 'utf8');
  try {
    const applyRes = await runCommand({
      command: 'git',
      args: ['apply', '--whitespace=nowarn', patchPath],
      cwd: worktreeDir,
      timeoutMs: 30_000,
    });
    if (applyRes.error || applyRes.exitCode !== 0) {
      return {
        ok: false,
        details: applyRes.error?.message || applyRes.stderr || `git apply exited with code ${applyRes.exitCode}`,
      };
    }
    return { ok: true, details: 'Mutant patch applied.' };
  } finally {
    await rm(patchPath, { force: true }).catch(() => {});
  }
}

async function createDetachedWorktree({ repoDir, baseRef, targetDir, runCommand }) {
  const res = await runCommand({
    command: 'git',
    args: ['worktree', 'add', '--detach', targetDir, baseRef],
    cwd: repoDir,
    timeoutMs: 30_000,
  });

  if (res.error || res.exitCode !== 0) {
    throw new Error(
      `Failed to create isolated worktree at ${targetDir}: ${res.error?.message || res.stderr || `exit ${res.exitCode}`}`
    );
  }
}

async function removeWorktree({ repoDir, targetDir, runCommand }) {
  await runCommand({
    command: 'git',
    args: ['worktree', 'remove', '--force', targetDir],
    cwd: repoDir,
    timeoutMs: 30_000,
  }).catch(() => {});
  await rm(targetDir, { recursive: true, force: true }).catch(() => {});
}

function buildWorkflowOutcome({ accepted, attempt }) {
  const retriesRemaining = Math.max(0, MAX_ATTEMPTS - attempt);
  const retryAllowed = !accepted && attempt < MAX_ATTEMPTS;
  let nextAction = 'accept';
  if (!accepted) {
    nextAction = retryAllowed ? 'retry_writer' : 'escalate';
  }
  return { retriesRemaining, retryAllowed, nextAction };
}

function buildFeedback({ verdict, reasons }) {
  return {
    verdict,
    reasons,
    details:
      reasons.length > 0
        ? reasons.join(' ')
        : 'All mandatory Referee verification rules passed.',
  };
}

/**
 * Evaluate a Test Writer candidate in isolated original and mutant worktrees.
 *
 * @param {object} input
 * @param {object} [deps] - Injectable dependencies for testing (`runCommand`, `checkSonarGate`, `fetchImpl`).
 * @returns {Promise<object>} Structured verdict and actionable feedback for the Writer.
 */
export async function runReferee(input, deps = {}) {
  const validation = validateRefereeInput(input);
  const runId = input?.runId ?? 'default';
  const mutantId = input?.mutant?.id ?? null;
  const attempt = input?.attempt ?? 1;

  const emptyRules = () => ({
    originalTestsPass: { passed: false, exitCode: null, failureType: null, details: 'Not executed.' },
    mutantAssertionFailure: { passed: false, details: 'Not executed.' },
    threeVerificationRuns: { passed: false, runs: [], details: 'Not executed.' },
    testFilesOnly: { passed: false, changedFiles: [], violations: [], details: 'Not executed.' },
    testIntegrity: { passed: false, findings: [], details: 'Not executed.' },
    sonarQualityGate: { passed: false, status: 'MISSING', missing: true, details: 'Not checked.' },
  });

  if (!validation.valid) {
    const reasons = validation.errors;
    const workflow = buildWorkflowOutcome({ accepted: false, attempt: Number.isInteger(attempt) && attempt >= 1 ? attempt : 1 });
    return {
      verdict: 'REJECT',
      accepted: false,
      runId,
      mutantId,
      attempt,
      maxAttempts: MAX_ATTEMPTS,
      ...workflow,
      rules: emptyRules(),
      reasons,
      feedbackForWriter: buildFeedback({ verdict: 'REJECT', reasons }),
      worktrees: { originalWorktreeDir: null, mutantWorktreeDir: null },
      error: { code: 'INVALID_INPUT', message: validation.errors.join(' ') },
    };
  }

  if (attempt > MAX_ATTEMPTS) {
    const reasons = [
      `Attempt ${attempt} exceeds maximum allowed attempts (${MAX_ATTEMPTS}: 1 initial + ${MAX_RETRIES} retries).`,
    ];
    return {
      verdict: 'REJECT',
      accepted: false,
      runId,
      mutantId,
      attempt,
      maxAttempts: MAX_ATTEMPTS,
      retriesRemaining: 0,
      retryAllowed: false,
      nextAction: 'escalate',
      rules: emptyRules(),
      reasons,
      feedbackForWriter: buildFeedback({ verdict: 'REJECT', reasons }),
      worktrees: { originalWorktreeDir: null, mutantWorktreeDir: null },
      error: { code: 'MAX_RETRIES_EXCEEDED', message: reasons[0] },
    };
  }

  const runCommand = deps.runCommand ?? defaultRunCommand;
  const timeoutMs = input.timeoutMs ?? deps.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const testCommand = input.testCommand ?? DEFAULT_TEST_COMMAND;
  const checkSonarGate = deps.checkSonarGate ?? ((args) => fetchSonarQualityGate({ ...args, fetchImpl: deps.fetchImpl }));

  const rules = emptyRules();
  const reasons = [];

  // Rule 4: Only test files may change.
  let diffMeta;
  try {
    diffMeta = await listChangedFilesWithStatus(input.worktreeDir, input.baseRef, runCommand);
  } catch (error) {
    reasons.push(error.message);
    const workflow = buildWorkflowOutcome({ accepted: false, attempt });
    return {
      verdict: 'REJECT',
      accepted: false,
      runId,
      mutantId,
      attempt,
      maxAttempts: MAX_ATTEMPTS,
      ...workflow,
      rules,
      reasons,
      feedbackForWriter: buildFeedback({ verdict: 'REJECT', reasons }),
      worktrees: { originalWorktreeDir: null, mutantWorktreeDir: null },
      error: { code: 'GIT_ERROR', message: error.message },
    };
  }

  const testFiles = diffMeta.changedFiles.filter((file) => isTestFile(file));
  const violations = diffMeta.changedFiles.filter((file) => !isTestFile(file));

  rules.testFilesOnly = {
    passed: violations.length === 0 && testFiles.length > 0,
    changedFiles: diffMeta.changedFiles,
    violations,
    details:
      violations.length > 0
        ? `Non-test files were modified: ${violations.join(', ')}`
        : testFiles.length === 0
          ? 'No test file changes were found.'
          : 'Only test files were modified.',
  };

  if (!rules.testFilesOnly.passed) {
    reasons.push(rules.testFilesOnly.details);
  }

  // Rule 5: Reject .skip, .only, NOSONAR, deleted or weakened existing tests.
  const diffText =
    testFiles.length > 0
      ? await getCombinedTestDiff({
          worktreeDir: input.worktreeDir,
          baseRef: input.baseRef,
          testFiles,
          untrackedFiles: diffMeta.untrackedFiles,
          runCommand,
        })
      : '';

  const integrity = inspectTestIntegrity({ diffText, deletedFiles: diffMeta.deletedFiles });
  rules.testIntegrity = {
    passed: integrity.passed,
    findings: integrity.findings,
    details: integrity.passed
      ? 'No forbidden markers or weakened/deleted tests detected.'
      : integrity.findings.map((f) => f.detail).join(' '),
  };

  if (!rules.testIntegrity.passed) {
    reasons.push(rules.testIntegrity.details);
  }

  // Prepare isolated original and mutant worktrees (never touching repoDir or candidate worktree).
  const tempRoot = await mkdtemp(path.join(os.tmpdir(), 'test-saboteur-referee-'));
  const originalWorktreeDir = path.join(tempRoot, 'original');
  const mutantWorktreeDir = path.join(tempRoot, 'mutant');

  try {
    await createDetachedWorktree({ repoDir: input.repoDir, baseRef: input.baseRef, targetDir: originalWorktreeDir, runCommand });
    await createDetachedWorktree({ repoDir: input.repoDir, baseRef: input.baseRef, targetDir: mutantWorktreeDir, runCommand });

    await copyTestFiles({
      sourceWorktreeDir: input.worktreeDir,
      targetWorktreeDir: originalWorktreeDir,
      testFiles,
      deletedFiles: diffMeta.deletedFiles,
    });
    await copyTestFiles({
      sourceWorktreeDir: input.worktreeDir,
      targetWorktreeDir: mutantWorktreeDir,
      testFiles,
      deletedFiles: diffMeta.deletedFiles,
    });

    // Rule 1: Original application tests must pass.
    const originalRun = await runCommand({
      command: testCommand[0],
      args: testCommand.slice(1),
      cwd: originalWorktreeDir,
      timeoutMs,
    });
    const originalFailureType = classifyTestFailure(originalRun);
    const originalPassed = originalFailureType === 'pass';

    rules.originalTestsPass = {
      passed: originalPassed,
      exitCode: originalRun.exitCode ?? null,
      failureType: originalFailureType,
      details: originalPassed
        ? 'Original application tests passed with candidate tests.'
        : `Original application tests failed (${originalFailureType}): ${summarizeRunOutput(originalRun) || `exit ${originalRun.exitCode}`}`,
    };

    if (!originalPassed) {
      reasons.push(rules.originalTestsPass.details);
    }

    // Apply mutant diff strictly inside mutantWorktreeDir.
    const patchResult = await applyMutantDiff({
      worktreeDir: mutantWorktreeDir,
      mutantDiff: input.mutant.diff,
      runCommand,
    });

    if (!patchResult.ok) {
      rules.mutantAssertionFailure = {
        passed: false,
        details: `Failed to apply mutant patch in isolated worktree: ${patchResult.details}`,
      };
      rules.threeVerificationRuns = {
        passed: false,
        runs: [],
        details: 'Mutant verification runs skipped because mutant patch could not be applied.',
      };
      reasons.push(rules.mutantAssertionFailure.details);
    } else {
      // Rules 2 & 3: Perform three independent verification runs; all must fail with assertion_failure.
      const runs = [];
      for (let runIndex = 1; runIndex <= VERIFICATION_RUNS; runIndex += 1) {
        const res = await runCommand({
          command: testCommand[0],
          args: testCommand.slice(1),
          cwd: mutantWorktreeDir,
          timeoutMs,
        });
        const failureType = classifyTestFailure(res);
        runs.push({
          run: runIndex,
          passed: failureType === 'assertion_failure',
          exitCode: res.exitCode ?? null,
          signal: res.signal ?? null,
          timedOut: Boolean(res.timedOut),
          failureType,
          summary: summarizeRunOutput(res),
        });
      }

      const allAssertionFailures = runs.length === VERIFICATION_RUNS && runs.every((r) => r.passed);
      const nonAssertionTypes = [...new Set(runs.filter((r) => !r.passed).map((r) => r.failureType))];

      rules.mutantAssertionFailure = {
        passed: allAssertionFailures,
        details: allAssertionFailures
          ? 'Generated test killed the mutant via genuine assertion failure.'
          : `Mutant was not killed by a genuine assertion failure (observed: ${nonAssertionTypes.join(', ')}).`,
      };

      rules.threeVerificationRuns = {
        passed: allAssertionFailures,
        runs,
        details: allAssertionFailures
          ? `All ${VERIFICATION_RUNS} independent verification runs failed on the mutant via assertion failure.`
          : `Only ${runs.filter((r) => r.passed).length} of ${VERIFICATION_RUNS} verification runs produced a genuine assertion failure.`,
      };

      if (!allAssertionFailures) {
        reasons.push(rules.mutantAssertionFailure.details);
        reasons.push(rules.threeVerificationRuns.details);
      }
    }
  } finally {
    if (!input.keepWorktrees) {
      await removeWorktree({ repoDir: input.repoDir, targetDir: originalWorktreeDir, runCommand });
      await removeWorktree({ repoDir: input.repoDir, targetDir: mutantWorktreeDir, runCommand });
      await rm(tempRoot, { recursive: true, force: true }).catch(() => {});
    }
  }

  // Rule 6: Require an actual passing SonarQube Cloud PR quality gate. Missing never counts as passing.
  const rawSonar = await checkSonarGate({
    sonarConfig: input.sonarConfig ?? null,
    pullRequestKey: input.pullRequestKey ?? null,
  });

  const sonarMissing = rawSonar ? Boolean(rawSonar.missing) : true;
  const sonarStatus = rawSonar?.status ? String(rawSonar.status).toUpperCase() : 'MISSING';
  const sonarPassed = Boolean(rawSonar && !sonarMissing && sonarStatus === 'OK' && rawSonar.passed === true);

  rules.sonarQualityGate = {
    passed: sonarPassed,
    status: sonarStatus,
    missing: sonarMissing,
    details: rawSonar?.details || 'SonarQube Cloud PR quality gate result is missing.',
  };

  if (!sonarPassed) {
    reasons.push(rules.sonarQualityGate.details);
  }

  const accepted = Object.values(rules).every((rule) => rule.passed === true);
  const verdict = accepted ? 'ACCEPT' : 'REJECT';
  const workflow = buildWorkflowOutcome({ accepted, attempt });

  return {
    verdict,
    accepted,
    runId,
    mutantId,
    attempt,
    maxAttempts: MAX_ATTEMPTS,
    ...workflow,
    rules,
    reasons,
    feedbackForWriter: buildFeedback({ verdict, reasons }),
    worktrees: {
      originalWorktreeDir: input.keepWorktrees ? originalWorktreeDir : null,
      mutantWorktreeDir: input.keepWorktrees ? mutantWorktreeDir : null,
    },
    error: null,
  };
}
