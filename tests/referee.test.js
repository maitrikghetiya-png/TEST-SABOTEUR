import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import { promisify } from 'node:util';

import {
  VERIFICATION_RUNS,
  classifyTestFailure,
  defaultRunCommand,
  fetchSonarQualityGate,
  inspectTestIntegrity,
  runReferee,
  validateRefereeInput,
} from '../src/referee.js';

const execFileAsync = promisify(execFile);

const MUTANT_DIFF = [
  'diff --git a/src/calc.js b/src/calc.js',
  '--- a/src/calc.js',
  '+++ b/src/calc.js',
  '@@ -1 +1 @@',
  '-export const add = (a, b) => a + b;',
  '+export const add = (a, b) => a - b;',
].join('\n');

async function initTempRepoWithCandidate() {
  const repoDir = await mkdtemp(path.join(os.tmpdir(), 'ts-referee-repo-'));
  await execFileAsync('git', ['init', '-b', 'main'], { cwd: repoDir });
  await execFileAsync('git', ['config', 'user.name', 'Test User'], { cwd: repoDir });
  await execFileAsync('git', ['config', 'user.email', 'test@example.com'], { cwd: repoDir });

  await execFileAsync('mkdir', ['-p', 'src', 'tests'], { cwd: repoDir });
  await writeFile(path.join(repoDir, 'src', 'calc.js'), 'export const add = (a, b) => a + b;\n');
  await writeFile(
    path.join(repoDir, 'tests', 'calc.test.js'),
    [
      "import assert from 'node:assert/strict';",
      "import { it } from 'node:test';",
      "import { add } from '../src/calc.js';",
      "it('adds zero', () => {",
      '  assert.equal(add(2, 0), 2);',
      '});',
      '',
    ].join('\n')
  );

  await execFileAsync('git', ['add', '.'], { cwd: repoDir });
  await execFileAsync('git', ['commit', '-m', 'initial commit'], { cwd: repoDir });

  const worktreeRoot = await mkdtemp(path.join(os.tmpdir(), 'ts-referee-cand-'));
  const worktreeDir = path.join(worktreeRoot, 'candidate');
  await execFileAsync('git', ['worktree', 'add', '-b', 'saboteur/run-1/m-1', worktreeDir, 'main'], {
    cwd: repoDir,
  });

  // Candidate test kills the mutant on real add(2, 3) !== add(2, -3).
  await writeFile(
    path.join(worktreeDir, 'tests', 'calc.mutant.test.js'),
    [
      "import assert from 'node:assert/strict';",
      "import { it } from 'node:test';",
      "import { add } from '../src/calc.js';",
      "it('adds two positive numbers', () => {",
      '  assert.equal(add(2, 3), 5);',
      '});',
      '',
    ].join('\n')
  );

  const cleanup = async () => {
    await execFileAsync('git', ['worktree', 'remove', '--force', worktreeDir], { cwd: repoDir }).catch(() => {});
    await rm(worktreeRoot, { recursive: true, force: true });
    await rm(repoDir, { recursive: true, force: true });
  };

  return { repoDir, worktreeDir, cleanup };
}

describe('validateRefereeInput', () => {
  it('accepts valid input', () => {
    const res = validateRefereeInput({
      mutant: { id: 'M-1', filePath: 'src/calc.js', diff: MUTANT_DIFF },
      repoDir: '/tmp/repo',
      baseRef: 'main',
      worktreeDir: '/tmp/wt',
      attempt: 1,
    });
    assert.equal(res.valid, true);
  });

  it('rejects missing fields and invalid testCommand', () => {
    const res = validateRefereeInput({
      mutant: { id: 'M-1' },
      testCommand: [],
      attempt: 0,
    });
    assert.equal(res.valid, false);
    assert.ok(res.errors.length >= 4);
  });
});

describe('classifyTestFailure', () => {
  it('classifies pass, assertion_failure, syntax_error, import_error, timeout, and runtime_error', () => {
    assert.equal(classifyTestFailure({ exitCode: 0, stdout: 'ok' }), 'pass');
    assert.equal(
      classifyTestFailure({ exitCode: 1, stderr: 'AssertionError [ERR_ASSERTION]: -1 !== 5' }),
      'assertion_failure'
    );
    assert.equal(classifyTestFailure({ exitCode: 1, stderr: 'SyntaxError: Unexpected token }' }), 'syntax_error');
    assert.equal(
      classifyTestFailure({ exitCode: 1, stderr: 'Error [ERR_MODULE_NOT_FOUND]: Cannot find module ./x.js' }),
      'import_error'
    );
    assert.equal(classifyTestFailure({ exitCode: null, timedOut: true }), 'timeout');
    assert.equal(classifyTestFailure({ exitCode: 1, stderr: 'RangeError: boom' }), 'runtime_error');
  });
});

describe('inspectTestIntegrity', () => {
  it('rejects .skip, .only, NOSONAR, deleted test files, and weakened assertions', () => {
    const diffText = [
      '+++ b/tests/calc.test.js',
      "+it.skip('skipped', () => {});",
      "+test.only('focused', () => {});",
      '+// NOSONAR',
      '+assert.ok(true);',
      '-assert.equal(add(2, 3), 5);',
    ].join('\n');

    const res = inspectTestIntegrity({
      diffText,
      deletedFiles: ['tests/old.test.js'],
    });
    assert.equal(res.passed, false);
    const rules = res.findings.map((f) => f.rule);
    assert.ok(rules.includes('deleted_test_file'));
    assert.ok(rules.includes('forbidden_skip'));
    assert.ok(rules.includes('forbidden_only'));
    assert.ok(rules.includes('forbidden_nosonar'));
    assert.ok(rules.includes('weakened_assertion'));
  });

  it('flags an assertion removed from one file even when assertions are added in a new file', () => {
    const diffText = [
      '+++ b/tests/existing.test.js',
      '-  assert.equal(add(2, 3), 5);',
      '+++ b/tests/new.test.js',
      '+  assert.equal(add(1, 2), 3);',
      '+  assert.equal(add(4, 5), 9);',
    ].join('\n');

    const res = inspectTestIntegrity({ diffText });
    assert.equal(res.passed, false);
    assert.equal(res.findings.length, 1);
    assert.equal(res.findings[0].file, 'tests/existing.test.js');
    assert.equal(res.findings[0].rule, 'weakened_test');
  });

  it('flags tests removed from one file even when tests are added in another file', () => {
    const diffText = [
      '+++ b/tests/existing.test.js',
      "-it('old behavior', () => {",
      '+++ b/tests/other.test.js',
      "+it('new behavior 1', () => {",
      "+it('new behavior 2', () => {",
    ].join('\n');

    const res = inspectTestIntegrity({ diffText });
    assert.equal(res.passed, false);
    assert.equal(res.findings.length, 1);
    assert.equal(res.findings[0].file, 'tests/existing.test.js');
    assert.equal(res.findings[0].rule, 'deleted_test');
  });

  it('passes valid multi-file changes that do not weaken or delete existing tests', () => {
    const diffText = [
      '+++ b/tests/existing.test.js',
      "-  assert.equal(add(2, 3), 5);",
      "+  assert.strictEqual(add(2, 3), 5);",
      "+  assert.strictEqual(add(-1, 1), 0);",
      '+++ b/tests/new.test.js',
      "+it('handles large numbers', () => {",
      '+  assert.strictEqual(add(100, 200), 300);',
      '+});',
    ].join('\n');

    const res = inspectTestIntegrity({ diffText });
    assert.equal(res.passed, true);
    assert.deepEqual(res.findings, []);
  });
});

describe('fetchSonarQualityGate', () => {
  it('never treats missing config or missing response status as passing', async () => {
    const missingCfg = await fetchSonarQualityGate({ sonarConfig: null, pullRequestKey: '12' });
    assert.equal(missingCfg.passed, false);
    assert.equal(missingCfg.missing, true);

    const missingStatus = await fetchSonarQualityGate({
      sonarConfig: { hostUrl: 'https://sonarcloud.io', projectKey: 'proj', token: 'tok' },
      pullRequestKey: '12',
      fetchImpl: async () => ({ ok: true, json: async () => ({ projectStatus: {} }) }),
    });
    assert.equal(missingStatus.passed, false);
    assert.equal(missingStatus.missing, true);
  });

  it('passes only when SonarQube Cloud returns OK', async () => {
    const okRes = await fetchSonarQualityGate({
      sonarConfig: { hostUrl: 'https://sonarcloud.io', projectKey: 'proj', token: 'tok' },
      pullRequestKey: '42',
      fetchImpl: async () => ({ ok: true, json: async () => ({ projectStatus: { status: 'OK' } }) }),
    });
    assert.equal(okRes.passed, true);
    assert.equal(okRes.status, 'OK');
    assert.equal(okRes.missing, false);

    const failRes = await fetchSonarQualityGate({
      sonarConfig: { hostUrl: 'https://sonarcloud.io', projectKey: 'proj', token: 'tok' },
      pullRequestKey: '42',
      fetchImpl: async () => ({ ok: true, json: async () => ({ projectStatus: { status: 'ERROR' } }) }),
    });
    assert.equal(failRes.passed, false);
    assert.equal(failRes.status, 'ERROR');
  });
});

describe('runReferee', () => {
  it('accepts when all 6 rules pass and runs 3 independent mutant checks', async () => {
    const { repoDir, worktreeDir, cleanup } = await initTempRepoWithCandidate();
    let mutantRunCount = 0;

    try {
      const res = await runReferee(
        {
          runId: 'run-1',
          mutant: { id: 'M-1', filePath: 'src/calc.js', diff: MUTANT_DIFF },
          repoDir,
          baseRef: 'main',
          worktreeDir,
          attempt: 1,
          testCommand: ['node', '--test'],
        },
        {
          checkSonarGate: async () => ({
            passed: true,
            status: 'OK',
            missing: false,
            details: 'SonarQube Cloud PR gate OK.',
          }),
          runCommand: async (opts) => {
            if (opts.command === 'node' && opts.cwd.endsWith(`${path.sep}mutant`)) {
              mutantRunCount += 1;
            }
            return defaultRunCommand(opts);
          },
        }
      );

      assert.equal(res.verdict, 'ACCEPT', JSON.stringify(res.reasons));
      assert.equal(res.accepted, true);
      assert.equal(res.nextAction, 'accept');
      assert.equal(res.retryAllowed, false);
      assert.equal(mutantRunCount, VERIFICATION_RUNS);
      assert.equal(res.rules.originalTestsPass.passed, true);
      assert.equal(res.rules.mutantAssertionFailure.passed, true);
      assert.equal(res.rules.threeVerificationRuns.passed, true);
      assert.equal(res.rules.threeVerificationRuns.runs.length, 3);
      assert.equal(res.rules.testFilesOnly.passed, true);
      assert.equal(res.rules.testIntegrity.passed, true);
      assert.equal(res.rules.sonarQualityGate.passed, true);

      // Original repo checkout must remain unmodified.
      const originalSrc = await readFile(path.join(repoDir, 'src', 'calc.js'), 'utf8');
      assert.equal(originalSrc, 'export const add = (a, b) => a + b;\n');
    } finally {
      await cleanup();
    }
  });

  it('rejects when SonarQube Cloud result is missing and advises retry_writer', async () => {
    const { repoDir, worktreeDir, cleanup } = await initTempRepoWithCandidate();
    try {
      const res = await runReferee(
        {
          runId: 'run-1',
          mutant: { id: 'M-1', filePath: 'src/calc.js', diff: MUTANT_DIFF },
          repoDir,
          baseRef: 'main',
          worktreeDir,
          attempt: 1,
          testCommand: ['node', '--test'],
        },
        {
          checkSonarGate: async () => null, // missing result
        }
      );

      assert.equal(res.verdict, 'REJECT');
      assert.equal(res.accepted, false);
      assert.equal(res.rules.sonarQualityGate.passed, false);
      assert.equal(res.rules.sonarQualityGate.missing, true);
      assert.equal(res.retryAllowed, true);
      assert.equal(res.retriesRemaining, 2);
      assert.equal(res.nextAction, 'retry_writer');
      assert.equal(res.feedbackForWriter.verdict, 'REJECT');
    } finally {
      await cleanup();
    }
  });

  it('rejects syntax/import/timeout failures on the mutant and escalates on attempt 3', async () => {
    const { repoDir, worktreeDir, cleanup } = await initTempRepoWithCandidate();
    const simulatedFailures = [
      { exitCode: 1, stderr: 'SyntaxError: Unexpected token', stdout: '', timedOut: false, error: null },
      { exitCode: 1, stderr: 'ERR_MODULE_NOT_FOUND: Cannot find module', stdout: '', timedOut: false, error: null },
      { exitCode: null, stderr: 'timed out', stdout: '', timedOut: true, error: null },
    ];
    let mutantIdx = 0;

    try {
      const res = await runReferee(
        {
          runId: 'run-1',
          mutant: { id: 'M-1', filePath: 'src/calc.js', diff: MUTANT_DIFF },
          repoDir,
          baseRef: 'main',
          worktreeDir,
          attempt: 3,
          testCommand: ['node', '--test'],
        },
        {
          checkSonarGate: async () => ({ passed: true, status: 'OK', missing: false, details: 'OK' }),
          runCommand: async (opts) => {
            if (opts.command === 'node' && opts.cwd.endsWith(`${path.sep}mutant`)) {
              return simulatedFailures[mutantIdx++];
            }
            return defaultRunCommand(opts);
          },
        }
      );

      assert.equal(res.verdict, 'REJECT');
      assert.equal(res.rules.mutantAssertionFailure.passed, false);
      assert.equal(res.rules.threeVerificationRuns.passed, false);
      assert.deepEqual(
        res.rules.threeVerificationRuns.runs.map((r) => r.failureType),
        ['syntax_error', 'import_error', 'timeout']
      );
      assert.equal(res.retryAllowed, false);
      assert.equal(res.retriesRemaining, 0);
      assert.equal(res.nextAction, 'escalate');
    } finally {
      await cleanup();
    }
  });

  it('rejects candidate modifying non-test files and containing .skip', async () => {
    const { repoDir, worktreeDir, cleanup } = await initTempRepoWithCandidate();
    try {
      await writeFile(path.join(worktreeDir, 'src', 'calc.js'), 'export const add = () => 5;\n');
      await writeFile(
        path.join(worktreeDir, 'tests', 'calc.mutant.test.js'),
        "import { it } from 'node:test';\nit.skip('nope', () => {});\n"
      );

      const res = await runReferee(
        {
          runId: 'run-1',
          mutant: { id: 'M-1', filePath: 'src/calc.js', diff: MUTANT_DIFF },
          repoDir,
          baseRef: 'main',
          worktreeDir,
          attempt: 2,
          testCommand: ['node', '--test'],
        },
        {
          checkSonarGate: async () => ({ passed: true, status: 'OK', missing: false, details: 'OK' }),
        }
      );

      assert.equal(res.verdict, 'REJECT');
      assert.equal(res.rules.testFilesOnly.passed, false);
      assert.deepEqual(res.rules.testFilesOnly.violations, ['src/calc.js']);
      assert.equal(res.rules.testIntegrity.passed, false);
      assert.equal(res.retryAllowed, true);
      assert.equal(res.retriesRemaining, 1);
      assert.equal(res.nextAction, 'retry_writer');
    } finally {
      await cleanup();
    }
  });
});
