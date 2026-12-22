import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import { promisify } from 'node:util';

import {
  DEFAULT_PERMISSION_MODE,
  DEFAULT_REASONING_EFFORT,
  DEFAULT_TIRION_COMMAND,
  EXIT_CODE_CONNECTION_FAILURE,
  EXIT_CODE_TIMEOUT,
  MAX_ATTEMPTS,
  MAX_RETRIES,
  buildCandidateBranchName,
  buildTirionArgs,
  buildWriterPrompt,
  defaultRunCommand,
  isTestFile,
  parseGitStatusPorcelain,
  runWriter,
  validateWriterInput,
} from '../src/writer.js';
import { writeTest } from '../src/agents/writer.js';

const execFileAsync = promisify(execFile);

async function initTempRepo() {
  const repoDir = await mkdtemp(path.join(os.tmpdir(), 'ts-writer-repo-'));
  await execFileAsync('git', ['init', '-b', 'main'], { cwd: repoDir });
  await execFileAsync('git', ['config', 'user.name', 'Test User'], { cwd: repoDir });
  await execFileAsync('git', ['config', 'user.email', 'test@example.com'], { cwd: repoDir });

  await execFileAsync('mkdir', ['-p', 'src', 'tests'], { cwd: repoDir });
  await writeFile(path.join(repoDir, 'src', 'calc.js'), 'export const add = (a, b) => a + b;\n');
  await writeFile(
    path.join(repoDir, 'tests', 'calc.test.js'),
    "import assert from 'node:assert/strict';\nassert.equal(1, 1);\n"
  );

  await execFileAsync('git', ['add', '.'], { cwd: repoDir });
  await execFileAsync('git', ['commit', '-m', 'initial commit'], { cwd: repoDir });
  return repoDir;
}

describe('isTestFile', () => {
  it('accepts test files under tests/, __tests__/, and *.test.js / *.spec.ts', () => {
    assert.equal(isTestFile('tests/calc.test.js'), true);
    assert.equal(isTestFile('src/__tests__/calc.js'), true);
    assert.equal(isTestFile('src/calc.spec.ts'), true);
    assert.equal(isTestFile('./tests/helper.mjs'), true);
  });

  it('rejects application source files and traversal paths', () => {
    assert.equal(isTestFile('src/calc.js'), false);
    assert.equal(isTestFile('package.json'), false);
    assert.equal(isTestFile('../tests/escape.test.js'), false);
    assert.equal(isTestFile('/abs/tests/file.test.js'), false);
  });
});

describe('validateWriterInput', () => {
  it('accepts valid input', () => {
    const res = validateWriterInput({
      mutant: { id: 'M-1', filePath: 'src/calc.js', diff: '- a + b\n+ a - b' },
      repoDir: '/tmp/repo',
      baseRef: 'main',
      attempt: 1,
    });
    assert.equal(res.valid, true);
    assert.deepEqual(res.errors, []);
  });

  it('reports missing required fields and invalid attempt/timeout', () => {
    const res = validateWriterInput({
      mutant: { id: '', filePath: '' },
      repoDir: '',
      baseRef: '',
      attempt: 0,
      timeoutMs: -5,
    });
    assert.equal(res.valid, false);
    assert.ok(res.errors.length >= 5);
  });
});

describe('buildWriterPrompt', () => {
  it('includes mutant info and strict policy rules on initial attempt', () => {
    const prompt = buildWriterPrompt({
      mutant: {
        id: 'M-42',
        filePath: 'src/calc.js',
        description: 'Replaced + with -',
        diff: '- return a + b;\n+ return a - b;',
      },
      attempt: 1,
    });

    assert.match(prompt, /M-42/);
    assert.match(prompt, /src\/calc\.js/);
    assert.match(prompt, /Replaced \+ with -/);
    assert.match(prompt, /Modify or create test files ONLY/);
    assert.match(prompt, /\.skip/);
    assert.match(prompt, /NOSONAR/);
  });

  it('includes Referee feedback on retry attempts', () => {
    const prompt = buildWriterPrompt({
      mutant: { id: 'M-42', filePath: 'src/calc.js', diff: '- a + b\n+ a - b' },
      attempt: 2,
      refereeFeedback: {
        verdict: 'REJECT',
        reasons: ['Generated test did not fail on mutant.'],
        details: 'Missing negative number case.',
      },
    });

    assert.match(prompt, /Attempt: 2 of 3/);
    assert.match(prompt, /Previous Referee feedback/);
    assert.match(prompt, /Generated test did not fail on mutant\./);
    assert.match(prompt, /Missing negative number case\./);
  });
});

describe('parseGitStatusPorcelain', () => {
  it('parses modified, untracked, and renamed paths', () => {
    const out = [' M tests/a.test.js', '?? tests/b.test.js', 'R  src/old.js -> tests/new.test.js'].join('\n');
    const files = parseGitStatusPorcelain(out);
    assert.deepEqual(files, ['tests/a.test.js', 'tests/b.test.js', 'src/old.js', 'tests/new.test.js']);
  });
});

describe('runWriter', () => {
  it('returns invalid_input without calling external commands', async () => {
    let called = false;
    const res = await runWriter(
      {},
      {
        runCommand: async () => {
          called = true;
          return { exitCode: 0, stdout: '', stderr: '' };
        },
      }
    );
    assert.equal(res.ok, false);
    assert.equal(res.status, 'invalid_input');
    assert.equal(called, false);
  });

  it('enforces max 2 retries after initial attempt (MAX_ATTEMPTS = 3)', async () => {
    assert.equal(MAX_RETRIES, 2);
    assert.equal(MAX_ATTEMPTS, 3);

    const res = await runWriter({
      runId: 'run-1',
      mutant: { id: 'M-1', filePath: 'src/calc.js', diff: '- a + b\n+ a - b' },
      repoDir: '/tmp/repo',
      baseRef: 'main',
      attempt: 4,
    });

    assert.equal(res.ok, false);
    assert.equal(res.status, 'max_retries_exceeded');
    assert.equal(res.retriesRemaining, 0);
  });

  it('creates an isolated worktree, runs tirion --prompt, and succeeds when only test files change', async () => {
    const repoDir = await initTempRepo();
    const worktreeRoot = await mkdtemp(path.join(os.tmpdir(), 'ts-writer-wt-'));
    const worktreeDir = path.join(worktreeRoot, 'candidate');
    const tirionCalls = [];

    try {
      const res = await runWriter(
        {
          runId: 'run-100',
          mutant: { id: 'M-1', filePath: 'src/calc.js', diff: '- a + b\n+ a - b' },
          repoDir,
          baseRef: 'main',
          worktreeDir,
          attempt: 1,
        },
        {
          runCommand: async (opts) => {
            if (opts.command === 'tirion') {
              tirionCalls.push(opts);
              await writeFile(
                path.join(opts.cwd, 'tests', 'calc.mutant.test.js'),
                "import assert from 'node:assert/strict';\nimport { add } from '../src/calc.js';\nassert.equal(add(2, 3), 5);\n"
              );
              return { exitCode: 0, signal: null, stdout: 'created test', stderr: '', timedOut: false, error: null };
            }
            return defaultRunCommand(opts);
          },
        }
      );

      assert.equal(res.ok, true);
      assert.equal(res.status, 'generated');
      assert.equal(res.retriesRemaining, 2);
      assert.equal(res.candidateBranch, buildCandidateBranchName({ runId: 'run-100', mutantId: 'M-1' }));
      assert.deepEqual(res.testFilesChanged, ['tests/calc.mutant.test.js']);
      assert.deepEqual(res.sourceFilesTouched, []);
      assert.equal(tirionCalls.length, 1);
      assert.equal(tirionCalls[0].args[0], '--prompt');
      assert.match(tirionCalls[0].args[1], /M-1/);

      // Main checkout remains clean and unmodified.
      const mainSrc = await readFile(path.join(repoDir, 'src', 'calc.js'), 'utf8');
      assert.equal(mainSrc, 'export const add = (a, b) => a + b;\n');
    } finally {
      await execFileAsync('git', ['worktree', 'remove', '--force', worktreeDir], { cwd: repoDir }).catch(() => {});
      await rm(worktreeRoot, { recursive: true, force: true });
      await rm(repoDir, { recursive: true, force: true });
    }
  });

  it('reverts application source modifications and returns policy_violation', async () => {
    const repoDir = await initTempRepo();
    const worktreeRoot = await mkdtemp(path.join(os.tmpdir(), 'ts-writer-wt-'));
    const worktreeDir = path.join(worktreeRoot, 'candidate');

    try {
      const res = await runWriter(
        {
          runId: 'run-200',
          mutant: { id: 'M-2', filePath: 'src/calc.js', diff: '- a + b\n+ a - b' },
          repoDir,
          baseRef: 'main',
          worktreeDir,
          attempt: 1,
        },
        {
          runCommand: async (opts) => {
            if (opts.command === 'tirion') {
              await writeFile(path.join(opts.cwd, 'src', 'calc.js'), 'export const add = () => 0;\n');
              await writeFile(path.join(opts.cwd, 'tests', 'new.test.js'), '// test\n');
              return { exitCode: 0, signal: null, stdout: '', stderr: '', timedOut: false, error: null };
            }
            return defaultRunCommand(opts);
          },
        }
      );

      assert.equal(res.ok, false);
      assert.equal(res.status, 'policy_violation');
      assert.deepEqual(res.sourceFilesTouched, ['src/calc.js']);
      assert.deepEqual(res.testFilesChanged, ['tests/new.test.js']);
      assert.equal(res.error.code, 'NON_TEST_FILE_MODIFIED');

      // Source file inside worktree must be reverted to HEAD.
      const revertedSrc = await readFile(path.join(worktreeDir, 'src', 'calc.js'), 'utf8');
      assert.equal(revertedSrc, 'export const add = (a, b) => a + b;\n');
    } finally {
      await execFileAsync('git', ['worktree', 'remove', '--force', worktreeDir], { cwd: repoDir }).catch(() => {});
      await rm(worktreeRoot, { recursive: true, force: true });
      await rm(repoDir, { recursive: true, force: true });
    }
  });

  it('handles tirion CLI timeouts cleanly', async () => {
    const repoDir = await initTempRepo();
    const worktreeRoot = await mkdtemp(path.join(os.tmpdir(), 'ts-writer-wt-'));
    const worktreeDir = path.join(worktreeRoot, 'candidate');

    try {
      const res = await runWriter(
        {
          runId: 'run-300',
          mutant: { id: 'M-3', filePath: 'src/calc.js', diff: '- a + b\n+ a - b' },
          repoDir,
          baseRef: 'main',
          worktreeDir,
          attempt: 2,
          timeoutMs: 500,
          refereeFeedback: { verdict: 'REJECT', reasons: ['Timeout earlier'] },
        },
        {
          runCommand: async (opts) => {
            if (opts.command === 'tirion') {
              return {
                exitCode: null,
                signal: 'SIGTERM',
                stdout: '',
                stderr: 'timed out',
                timedOut: true,
                error: null,
              };
            }
            return defaultRunCommand(opts);
          },
        }
      );

      assert.equal(res.ok, false);
      assert.equal(res.status, 'timeout');
      assert.equal(res.error.code, 'CLI_TIMEOUT');
      assert.equal(res.retriesRemaining, 1);
      assert.match(res.prompt, /Timeout earlier/);
    } finally {
      await execFileAsync('git', ['worktree', 'remove', '--force', worktreeDir], { cwd: repoDir }).catch(() => {});
      await rm(worktreeRoot, { recursive: true, force: true });
      await rm(repoDir, { recursive: true, force: true });
    }
  });

  it('handles tirion CLI errors (e.g., ENOENT or non-zero exit)', async () => {
    const repoDir = await initTempRepo();
    const worktreeRoot = await mkdtemp(path.join(os.tmpdir(), 'ts-writer-wt-'));
    const worktreeDir = path.join(worktreeRoot, 'candidate');

    try {
      const missingErr = new Error('spawn tirion ENOENT');
      missingErr.code = 'ENOENT';

      const res = await runWriter(
        {
          runId: 'run-400',
          mutant: { id: 'M-4', filePath: 'src/calc.js', diff: '- a + b\n+ a - b' },
          repoDir,
          baseRef: 'main',
          worktreeDir,
          attempt: 3,
        },
        {
          runCommand: async (opts) => {
            if (opts.command === 'tirion') {
              return {
                exitCode: null,
                signal: null,
                stdout: '',
                stderr: '',
                timedOut: false,
                error: missingErr,
              };
            }
            return defaultRunCommand(opts);
          },
        }
      );

      assert.equal(res.ok, false);
      assert.equal(res.status, 'cli_error');
      assert.equal(res.error.code, 'ENOENT');
      assert.equal(res.retriesRemaining, 0);
    } finally {
      await execFileAsync('git', ['worktree', 'remove', '--force', worktreeDir], { cwd: repoDir }).catch(() => {});
      await rm(worktreeRoot, { recursive: true, force: true });
      await rm(repoDir, { recursive: true, force: true });
    }
  });

  it('supports custom TIRION_COMMAND, custom timeout, reasoning effort low, ephemeral, and headless permission mode', async () => {
    const repoDir = await initTempRepo();
    const worktreeRoot = await mkdtemp(path.join(os.tmpdir(), 'ts-writer-wt-'));
    const worktreeDir = path.join(worktreeRoot, 'candidate');
    const captured = [];
    const customCmd = 'custom-tirion-bin';

    try {
      const res = await runWriter(
        {
          runId: 'run-500',
          mutant: { id: 'M-5', filePath: 'src/calc.js', diff: '- a + b\n+ a - b' },
          repoDir,
          baseRef: 'main',
          worktreeDir,
          attempt: 1,
          timeoutMs: 45_000,
        },
        {
          env: { TIRION_COMMAND: customCmd },
          runCommand: async (opts) => {
            if (opts.command === customCmd) {
              captured.push(opts);
              await writeFile(
                path.join(opts.cwd, 'tests', 'custom.test.js'),
                "import assert from 'node:assert/strict';\nassert.equal(2 + 2, 4);\n"
              );
              return { exitCode: 0, signal: null, stdout: 'ok', stderr: '', timedOut: false, error: null };
            }
            return defaultRunCommand(opts);
          },
        }
      );

      assert.equal(res.ok, true);
      assert.equal(res.status, 'generated');
      assert.equal(captured.length, 1);
      assert.equal(captured[0].command, customCmd);
      assert.equal(captured[0].timeoutMs, 45_000);
      assert.equal(res.cli.command, customCmd);

      const args = captured[0].args;
      assert.equal(args[0], '--prompt');
      assert.ok(args.includes('--reasoning-effort'));
      assert.equal(args[args.indexOf('--reasoning-effort') + 1], DEFAULT_REASONING_EFFORT);
      assert.equal(DEFAULT_REASONING_EFFORT, 'low');
      assert.ok(args.includes('--ephemeral'));
      assert.ok(args.includes('--prompt-permission-mode'));
      assert.equal(args[args.indexOf('--prompt-permission-mode') + 1], DEFAULT_PERMISSION_MODE);
      assert.equal(DEFAULT_PERMISSION_MODE, 'fail-on-ask');
    } finally {
      await execFileAsync('git', ['worktree', 'remove', '--force', worktreeDir], { cwd: repoDir }).catch(() => {});
      await rm(worktreeRoot, { recursive: true, force: true });
      await rm(repoDir, { recursive: true, force: true });
    }
  });

  it('handles exit code 143 as timeout', async () => {
    const repoDir = await initTempRepo();
    const worktreeRoot = await mkdtemp(path.join(os.tmpdir(), 'ts-writer-wt-'));
    const worktreeDir = path.join(worktreeRoot, 'candidate');

    try {
      const res = await runWriter(
        {
          runId: 'run-143',
          mutant: { id: 'M-143', filePath: 'src/calc.js', diff: '- a + b\n+ a - b' },
          repoDir,
          baseRef: 'main',
          worktreeDir,
          attempt: 1,
        },
        {
          runCommand: async (opts) => {
            if (opts.command === DEFAULT_TIRION_COMMAND) {
              return {
                exitCode: EXIT_CODE_TIMEOUT,
                signal: null,
                stdout: '',
                stderr: 'Terminated',
                timedOut: false,
                error: null,
              };
            }
            return defaultRunCommand(opts);
          },
        }
      );

      assert.equal(res.ok, false);
      assert.equal(res.status, 'timeout');
      assert.equal(res.error.code, 'CLI_TIMEOUT');
      assert.equal(res.error.exitCode, 143);
      assert.equal(res.cli.timedOut, true);
    } finally {
      await execFileAsync('git', ['worktree', 'remove', '--force', worktreeDir], { cwd: repoDir }).catch(() => {});
      await rm(worktreeRoot, { recursive: true, force: true });
      await rm(repoDir, { recursive: true, force: true });
    }
  });

  it('handles exit code 75 as connection failure', async () => {
    const repoDir = await initTempRepo();
    const worktreeRoot = await mkdtemp(path.join(os.tmpdir(), 'ts-writer-wt-'));
    const worktreeDir = path.join(worktreeRoot, 'candidate');

    try {
      const res = await runWriter(
        {
          runId: 'run-75',
          mutant: { id: 'M-75', filePath: 'src/calc.js', diff: '- a + b\n+ a - b' },
          repoDir,
          baseRef: 'main',
          worktreeDir,
          attempt: 1,
        },
        {
          runCommand: async (opts) => {
            if (opts.command === DEFAULT_TIRION_COMMAND) {
              return {
                exitCode: EXIT_CODE_CONNECTION_FAILURE,
                signal: null,
                stdout: '',
                stderr: 'Upstream unreachable',
                timedOut: false,
                error: null,
              };
            }
            return defaultRunCommand(opts);
          },
        }
      );

      assert.equal(res.ok, false);
      assert.equal(res.status, 'connection_error');
      assert.equal(res.error.code, 'CLI_CONNECTION_ERROR');
      assert.equal(res.error.exitCode, 75);
    } finally {
      await execFileAsync('git', ['worktree', 'remove', '--force', worktreeDir], { cwd: repoDir }).catch(() => {});
      await rm(worktreeRoot, { recursive: true, force: true });
      await rm(repoDir, { recursive: true, force: true });
    }
  });
});

describe('buildTirionArgs', () => {
  it('includes required headless flags by default', () => {
    const args = buildTirionArgs({ prompt: 'write a test' });
    assert.deepEqual(args, [
      '--prompt',
      'write a test',
      '--reasoning-effort',
      'low',
      '--ephemeral',
      '--prompt-permission-mode',
      'fail-on-ask',
    ]);
  });
});

describe('writeTest adapter', () => {
  it('delegates to runWriter and returns contract fields on success', async () => {
    const repoDir = await initTempRepo();
    const worktreeRoot = await mkdtemp(path.join(os.tmpdir(), 'ts-writer-adapter-'));
    const worktreeDir = path.join(worktreeRoot, 'candidate');

    try {
      const res = await writeTest(
        { id: 'src/calc.js:1:-', file: 'src/calc.js', change: '+ to -' },
        {
          runId: 'adapter-1',
          repoDir,
          baseRef: 'main',
          worktreeDir,
          existingBranch: 'saboteur/adapter-1/m1',
          existingPr: 12,
          attempt: 2,
          lastReason: 'Previous test did not fail on mutant.',
          runCommand: async (opts) => {
            if (opts.command === DEFAULT_TIRION_COMMAND) {
              await writeFile(
                path.join(opts.cwd, 'tests', 'adapter.test.js'),
                "import assert from 'node:assert/strict';\nassert.equal(1 + 2, 3);\n"
              );
              return { exitCode: 0, signal: null, stdout: 'done', stderr: '', timedOut: false, error: null };
            }
            return defaultRunCommand(opts);
          },
        }
      );

      assert.equal(res.ok, true);
      assert.equal(res.id, 'src/calc.js:1:-');
      assert.equal(res.branch, 'saboteur/adapter-1/m1');
      assert.equal(res.pr, 12);
      assert.deepEqual(res.changedFiles, ['tests/adapter.test.js']);
      assert.equal(res.error, null);
    } finally {
      await execFileAsync('git', ['worktree', 'remove', '--force', worktreeDir], { cwd: repoDir }).catch(() => {});
      await rm(worktreeRoot, { recursive: true, force: true });
      await rm(repoDir, { recursive: true, force: true });
    }
  });

  it('returns structured failure when Writer fails or input is incomplete', async () => {
    const res = await writeTest({ id: 'M-bad' }, {});
    assert.equal(res.ok, false);
    assert.equal(res.id, 'M-bad');
    assert.equal(res.status, 'invalid_input');
    assert.ok(res.error);
    assert.equal(res.error.code, 'INVALID_INPUT');
  });
});
