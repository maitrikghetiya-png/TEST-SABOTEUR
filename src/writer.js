import { spawn } from 'node:child_process';
import { access, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

export const MAX_RETRIES = 2;
export const MAX_ATTEMPTS = 1 + MAX_RETRIES; // 1 initial attempt + max 2 retries
export const DEFAULT_TIMEOUT_MS = 120_000;
export const DEFAULT_TIRION_COMMAND = 'tirion';
export const DEFAULT_REASONING_EFFORT = 'low';
export const DEFAULT_PERMISSION_MODE = 'fail-on-ask';
export const EXIT_CODE_TIMEOUT = 143;
export const EXIT_CODE_CONNECTION_FAILURE = 75;

const TEST_FILE_REGEX =
  /(?:^|\/)(?:tests?|__tests__)\/.*\.(?:[cm]?js|jsx|ts|tsx)$|\.(?:test|spec)\.(?:[cm]?js|jsx|ts|tsx)$/i;

function normalizeRelPath(filePath) {
  return String(filePath ?? '')
    .trim()
    .replaceAll('\\', '/')
    .replace(/^\.\//, '');
}

function sanitizeBranchSegment(value, fallback = 'unknown') {
  const cleaned = String(value ?? '')
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, '-')
    .replace(/^-+|-+$/g, '');
  return cleaned || fallback;
}

async function pathExists(targetPath) {
  try {
    await access(targetPath);
    return true;
  } catch {
    return false;
  }
}

/**
 * Determine whether a repository-relative path is a test file.
 * Application source files and paths escaping the repo return false.
 */
export function isTestFile(filePath) {
  const normalized = normalizeRelPath(filePath);
  if (!normalized || normalized.startsWith('/') || normalized.startsWith('../') || normalized.includes('/../')) {
    return false;
  }
  return TEST_FILE_REGEX.test(normalized);
}

/**
 * Build a safe candidate branch name for an isolated Git worktree.
 */
export function buildCandidateBranchName({ runId, mutantId }) {
  const runSeg = sanitizeBranchSegment(runId, 'run');
  const mutantSeg = sanitizeBranchSegment(mutantId, 'mutant');
  return `saboteur/${runSeg}/${mutantSeg}`;
}

/**
 * Validate input passed to the Test Writer core module.
 * Returns { valid: boolean, errors: string[] }.
 */
export function validateWriterInput(input) {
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
    const hasDiff = typeof input.mutant.diff === 'string' && input.mutant.diff.trim().length > 0;
    const hasDesc = typeof input.mutant.description === 'string' && input.mutant.description.trim().length > 0;
    if (!hasDiff && !hasDesc) {
      errors.push('mutant.diff or mutant.description is required.');
    }
  }

  if (typeof input.repoDir !== 'string' || !input.repoDir.trim()) {
    errors.push('repoDir must be a non-empty string.');
  }

  if (typeof input.baseRef !== 'string' || !input.baseRef.trim()) {
    errors.push('baseRef must be a non-empty string.');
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

  if (input.tirionCommand !== undefined) {
    if (typeof input.tirionCommand !== 'string' || !input.tirionCommand.trim()) {
      errors.push('tirionCommand must be a non-empty string when provided.');
    }
  }

  if (input.permissionMode !== undefined) {
    if (typeof input.permissionMode !== 'string' || !input.permissionMode.trim()) {
      errors.push('permissionMode must be a non-empty string when provided.');
    }
  }

  if (input.reasoningEffort !== undefined) {
    if (typeof input.reasoningEffort !== 'string' || !input.reasoningEffort.trim()) {
      errors.push('reasoningEffort must be a non-empty string when provided.');
    }
  }

  return { valid: errors.length === 0, errors };
}

/**
 * Construct the focused prompt passed to `tirion --prompt`.
 * Includes Referee feedback on retry attempts (attempt >= 2).
 */
export function buildWriterPrompt({ mutant, attempt = 1, refereeFeedback = null }) {
  const sections = [
    'You are the Test Writer Agent for the Test Saboteur project.',
    `Attempt: ${attempt} of ${MAX_ATTEMPTS} (max ${MAX_RETRIES} retries after the initial attempt).`,
    '',
    'Target surviving mutant:',
    `- Mutant ID: ${mutant.id}`,
    `- File: ${mutant.filePath}`,
  ];

  if (mutant.description) {
    sections.push(`- Description: ${mutant.description}`);
  }

  if (mutant.diff) {
    sections.push('', 'Mutant diff:', '```diff', mutant.diff.trim(), '```');
  }

  if (attempt > 1 && refereeFeedback) {
    const reasons = Array.isArray(refereeFeedback.reasons) ? refereeFeedback.reasons : [];
    sections.push('', 'Previous Referee feedback (fix all issues below):');
    if (refereeFeedback.verdict) {
      sections.push(`- Verdict: ${refereeFeedback.verdict}`);
    }
    for (const reason of reasons) {
      sections.push(`- ${reason}`);
    }
    if (refereeFeedback.details) {
      sections.push(`- Details: ${refereeFeedback.details}`);
    }
  }

  sections.push(
    '',
    'Strict rules:',
    '1. Generate focused automated tests that pass on the original code and fail on the mutant via a genuine assertion failure.',
    '2. Modify or create test files ONLY. Never modify application source files or configuration files.',
    '3. Do NOT use .skip, .only, or NOSONAR.',
    '4. Do NOT delete, disable, or weaken any existing tests.',
    '5. Keep changes minimal, deterministic, and aligned with the existing test suite conventions.'
  );

  return sections.join('\n');
}

/**
 * Execute an external command without a shell, enforcing a timeout.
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

    let child;
    try {
      child = spawn(command, args, {
        cwd,
        stdio: ['ignore', 'pipe', 'pipe'],
        shell: false,
      });
    } catch (error) {
      finish({
        exitCode: null,
        signal: null,
        stdout: '',
        stderr: '',
        timedOut: false,
        error,
      });
      return;
    }

    child.stdout?.on('data', (chunk) => {
      stdout += chunk.toString();
    });

    child.stderr?.on('data', (chunk) => {
      stderr += chunk.toString();
    });

    child.on('error', (error) => {
      finish({
        exitCode: null,
        signal: null,
        stdout,
        stderr,
        timedOut,
        error,
      });
    });

    child.on('close', (exitCode, signal) => {
      finish({
        exitCode,
        signal,
        stdout,
        stderr,
        timedOut,
        error: null,
      });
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

/**
 * Parse `git status --porcelain -uall` output into unique normalized file paths.
 * For renames/copies (`old -> new`), both paths are returned so guards catch source moves.
 */
export function parseGitStatusPorcelain(output) {
  const files = new Set();
  for (const rawLine of String(output ?? '').split(/\r?\n/)) {
    if (!rawLine || rawLine.length < 4) continue;
    const entry = rawLine.slice(3).trim();
    if (!entry) continue;
    if (entry.includes(' -> ')) {
      const [oldPath, newPath] = entry.split(' -> ');
      if (oldPath) files.add(normalizeRelPath(oldPath));
      if (newPath) files.add(normalizeRelPath(newPath));
    } else {
      files.add(normalizeRelPath(entry));
    }
  }
  return [...files];
}

async function listChangedFiles(worktreeDir, runCommand) {
  const res = await runCommand({
    command: 'git',
    args: ['status', '--porcelain', '-uall'],
    cwd: worktreeDir,
    timeoutMs: 30_000,
  });
  if (res.error || res.exitCode !== 0) {
    throw new Error(
      `Failed to inspect git status in worktree: ${res.error?.message || res.stderr || `exit ${res.exitCode}`}`
    );
  }
  return parseGitStatusPorcelain(res.stdout);
}

async function revertNonTestFiles(worktreeDir, files, runCommand) {
  for (const relPath of files) {
    const normalized = normalizeRelPath(relPath);
    if (!normalized) continue;

    // Check if the file is tracked in HEAD; restore tracked files, delete untracked ones.
    const tracked = await runCommand({
      command: 'git',
      args: ['ls-files', '--error-unmatch', '--', normalized],
      cwd: worktreeDir,
      timeoutMs: 15_000,
    });

    if (!tracked.error && tracked.exitCode === 0) {
      await runCommand({
        command: 'git',
        args: ['checkout', 'HEAD', '--', normalized],
        cwd: worktreeDir,
        timeoutMs: 15_000,
      });
    } else {
      const absTarget = path.resolve(worktreeDir, normalized);
      const resolvedRoot = path.resolve(worktreeDir);
      if (absTarget.startsWith(`${resolvedRoot}${path.sep}`)) {
        await rm(absTarget, { recursive: true, force: true });
      }
    }
  }
}

async function ensureWorktree({ repoDir, baseRef, worktreeDir, candidateBranch, runCommand }) {
  if (await pathExists(worktreeDir)) {
    return { created: false };
  }

  const res = await runCommand({
    command: 'git',
    args: ['worktree', 'add', '-b', candidateBranch, worktreeDir, baseRef],
    cwd: repoDir,
    timeoutMs: 30_000,
  });

  if (res.error || res.exitCode !== 0) {
    return {
      created: false,
      error: {
        code: 'GIT_WORKTREE_ERROR',
        message: res.error?.message || `git worktree add failed with exit code ${res.exitCode}`,
        stderr: res.stderr || '',
      },
    };
  }

  return { created: true };
}

function buildResult({
  ok,
  status,
  runId = null,
  mutantId = null,
  attempt = 1,
  candidateBranch = null,
  worktreeDir = null,
  changedFiles = [],
  testFilesChanged = [],
  sourceFilesTouched = [],
  prompt = null,
  cli = null,
  error = null,
}) {
  return {
    ok,
    status,
    runId,
    mutantId,
    attempt,
    retriesRemaining: Math.max(0, MAX_ATTEMPTS - attempt),
    candidateBranch,
    worktreeDir,
    changedFiles,
    testFilesChanged,
    sourceFilesTouched,
    prompt,
    cli,
    error,
  };
}

function resolveTimeoutMs(inputTimeout, depsTimeout, env = process.env) {
  if (inputTimeout !== undefined) return inputTimeout;
  if (depsTimeout !== undefined) return depsTimeout;
  const envVal = env?.TIRION_TIMEOUT_MS;
  if (envVal !== undefined && String(envVal).trim() !== '') {
    const parsed = Number(envVal);
    if (Number.isFinite(parsed) && parsed > 0) return parsed;
  }
  return DEFAULT_TIMEOUT_MS;
}

function resolveTirionCommand(inputCommand, depsCommand, env = process.env) {
  const raw = inputCommand ?? depsCommand ?? env?.TIRION_COMMAND ?? DEFAULT_TIRION_COMMAND;
  const trimmed = String(raw ?? '').trim();
  return trimmed || DEFAULT_TIRION_COMMAND;
}

/**
 * Build CLI arguments for headless Tirion execution.
 * Uses only documented Tirion CLI flags (`--prompt`, `--reasoning-effort`, `--ephemeral`, `--prompt-permission-mode`).
 */
export function buildTirionArgs({
  prompt,
  reasoningEffort = DEFAULT_REASONING_EFFORT,
  permissionMode = DEFAULT_PERMISSION_MODE,
}) {
  return [
    '--prompt',
    prompt,
    '--reasoning-effort',
    reasoningEffort,
    '--ephemeral',
    '--prompt-permission-mode',
    permissionMode,
  ];
}

/**
 * Run the Test Writer Agent core workflow for a surviving mutant.
 *
 * @param {object} input
 * @param {object} [deps] - Injectable dependencies for testing (`runCommand`, `tirionCommand`, `timeoutMs`, `env`).
 * @returns {Promise<object>} Structured JSON result.
 */
export async function runWriter(input, deps = {}) {
  const validation = validateWriterInput(input);
  const runId = input?.runId ?? 'default';
  const mutantId = input?.mutant?.id ?? null;
  const attempt = input?.attempt ?? 1;

  if (!validation.valid) {
    return buildResult({
      ok: false,
      status: 'invalid_input',
      runId,
      mutantId,
      attempt,
      error: {
        code: 'INVALID_INPUT',
        message: validation.errors.join(' '),
      },
    });
  }

  if (attempt > MAX_ATTEMPTS) {
    return buildResult({
      ok: false,
      status: 'max_retries_exceeded',
      runId,
      mutantId,
      attempt,
      candidateBranch: input.candidateBranch ?? null,
      worktreeDir: input.worktreeDir ?? null,
      error: {
        code: 'MAX_RETRIES_EXCEEDED',
        message: `Attempt ${attempt} exceeds maximum allowed attempts (${MAX_ATTEMPTS}: 1 initial + ${MAX_RETRIES} retries).`,
      },
    });
  }

  const runCommand = deps.runCommand ?? defaultRunCommand;
  const env = deps.env ?? process.env;
  const timeoutMs = resolveTimeoutMs(input.timeoutMs, deps.timeoutMs, env);
  const tirionCommand = resolveTirionCommand(input.tirionCommand, deps.tirionCommand, env);
  const reasoningEffort = input.reasoningEffort ?? deps.reasoningEffort ?? DEFAULT_REASONING_EFFORT;
  const permissionMode = input.permissionMode ?? deps.permissionMode ?? DEFAULT_PERMISSION_MODE;
  const candidateBranch =
    input.candidateBranch ?? buildCandidateBranchName({ runId, mutantId: input.mutant.id });
  const worktreeDir =
    input.worktreeDir ??
    path.join(
      os.tmpdir(),
      'test-saboteur-worktrees',
      sanitizeBranchSegment(runId, 'run'),
      sanitizeBranchSegment(input.mutant.id, 'mutant')
    );

  const worktreeSetup = await ensureWorktree({
    repoDir: input.repoDir,
    baseRef: input.baseRef,
    worktreeDir,
    candidateBranch,
    runCommand,
  });

  if (worktreeSetup.error) {
    return buildResult({
      ok: false,
      status: 'git_error',
      runId,
      mutantId,
      attempt,
      candidateBranch,
      worktreeDir,
      error: worktreeSetup.error,
    });
  }

  const prompt = buildWriterPrompt({
    mutant: input.mutant,
    attempt,
    refereeFeedback: input.refereeFeedback ?? null,
  });

  const tirionArgs = buildTirionArgs({
    prompt,
    reasoningEffort,
    permissionMode,
  });

  const cliResult = await runCommand({
    command: tirionCommand,
    args: tirionArgs,
    cwd: worktreeDir,
    timeoutMs,
  });

  const cliSummary = {
    command: tirionCommand,
    args: tirionArgs,
    exitCode: cliResult.exitCode ?? null,
    signal: cliResult.signal ?? null,
    stdout: cliResult.stdout ?? '',
    stderr: cliResult.stderr ?? '',
    timedOut: Boolean(cliResult.timedOut) || cliResult.exitCode === EXIT_CODE_TIMEOUT,
  };

  if (cliResult.timedOut || cliResult.exitCode === EXIT_CODE_TIMEOUT) {
    const reason =
      cliResult.exitCode === EXIT_CODE_TIMEOUT && !cliResult.timedOut
        ? `tirion CLI exited with timeout code ${EXIT_CODE_TIMEOUT}.`
        : `tirion CLI timed out after ${timeoutMs}ms.`;
    return buildResult({
      ok: false,
      status: 'timeout',
      runId,
      mutantId,
      attempt,
      candidateBranch,
      worktreeDir,
      prompt,
      cli: cliSummary,
      error: {
        code: 'CLI_TIMEOUT',
        message: reason,
        exitCode: cliResult.exitCode ?? null,
        stderr: cliSummary.stderr,
      },
    });
  }

  if (cliResult.exitCode === EXIT_CODE_CONNECTION_FAILURE) {
    return buildResult({
      ok: false,
      status: 'connection_error',
      runId,
      mutantId,
      attempt,
      candidateBranch,
      worktreeDir,
      prompt,
      cli: cliSummary,
      error: {
        code: 'CLI_CONNECTION_ERROR',
        message: `tirion CLI failed with connection error (exit code ${EXIT_CODE_CONNECTION_FAILURE}).`,
        exitCode: EXIT_CODE_CONNECTION_FAILURE,
        stderr: cliSummary.stderr,
      },
    });
  }

  if (cliResult.error || cliResult.exitCode !== 0) {
    const code = cliResult.error?.code || 'CLI_ERROR';
    const message = cliResult.error?.message || `tirion CLI exited with code ${cliResult.exitCode}.`;
    return buildResult({
      ok: false,
      status: 'cli_error',
      runId,
      mutantId,
      attempt,
      candidateBranch,
      worktreeDir,
      prompt,
      cli: cliSummary,
      error: {
        code,
        message,
        stderr: cliSummary.stderr,
      },
    });
  }

  let changedFiles;
  try {
    changedFiles = await listChangedFiles(worktreeDir, runCommand);
  } catch (error) {
    return buildResult({
      ok: false,
      status: 'git_error',
      runId,
      mutantId,
      attempt,
      candidateBranch,
      worktreeDir,
      prompt,
      cli: cliSummary,
      error: {
        code: 'GIT_STATUS_ERROR',
        message: error.message,
      },
    });
  }

  const testFilesChanged = changedFiles.filter((file) => isTestFile(file));
  const sourceFilesTouched = changedFiles.filter((file) => !isTestFile(file));

  if (sourceFilesTouched.length > 0) {
    await revertNonTestFiles(worktreeDir, sourceFilesTouched, runCommand);
    return buildResult({
      ok: false,
      status: 'policy_violation',
      runId,
      mutantId,
      attempt,
      candidateBranch,
      worktreeDir,
      changedFiles,
      testFilesChanged,
      sourceFilesTouched,
      prompt,
      cli: cliSummary,
      error: {
        code: 'NON_TEST_FILE_MODIFIED',
        message: `Writer modified non-test file(s) and they were reverted: ${sourceFilesTouched.join(', ')}`,
      },
    });
  }

  if (testFilesChanged.length === 0) {
    return buildResult({
      ok: false,
      status: 'no_changes',
      runId,
      mutantId,
      attempt,
      candidateBranch,
      worktreeDir,
      changedFiles: [],
      testFilesChanged: [],
      sourceFilesTouched: [],
      prompt,
      cli: cliSummary,
      error: {
        code: 'NO_TEST_CHANGES',
        message: 'tirion CLI completed successfully but did not create or modify any test files.',
      },
    });
  }

  return buildResult({
    ok: true,
    status: 'generated',
    runId,
    mutantId,
    attempt,
    candidateBranch,
    worktreeDir,
    changedFiles,
    testFilesChanged,
    sourceFilesTouched: [],
    prompt,
    cli: cliSummary,
    error: null,
  });
}
