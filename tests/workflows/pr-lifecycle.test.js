import assert from 'node:assert/strict';
import { execFile as execFileCb } from 'node:child_process';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import { promisify } from 'node:util';

const execFile = promisify(execFileCb);

import {
  createDefaultGithubHandlers,
  pushCandidateBranch,
  runOrchestrator,
} from '../../src/orchestrator.js';
import { executeMutantWorkflow } from '../../src/workflows/omega-workflow.js';

function makeConfig(overrides = {}) {
  return {
    autoMerge: false,
    maxRetries: 2,
    omegaEnabled: false,
    makeWebhookUrl: '',
    runnerTimeoutMs: 5_000,
    writerTimeoutMs: 10_000,
    sonarqubeTimeoutMs: 5_000,
    github: {
      token: 'ghp_secret_token_123456',
      owner: 'maitrik',
      repo: 'TEST-SABOTEUR',
      baseBranch: 'develop',
    },
    ...overrides,
  };
}

function makeMockGitRunner({ pushFail = false, hasChanges = true } = {}) {
  const calls = [];
  let staged = [];
  const runCommand = async ({ args }) => {
    calls.push(args);
    if (args[0] === 'diff' && args[1] === '--cached' && args[2] === '--name-only') {
      return { exitCode: 0, stdout: staged.join('\n'), stderr: '', error: null };
    }
    if (args[0] === 'status') {
      return {
        exitCode: 0,
        stdout: hasChanges ? '?? tests/a.test.js\n' : '',
        stderr: '',
        error: null,
      };
    }
    if (args[0] === 'add') {
      const sepIdx = args.indexOf('--');
      staged = sepIdx >= 0 ? args.slice(sepIdx + 1) : [];
      return { exitCode: 0, stdout: '', stderr: '', error: null };
    }
    if (args[0] === 'push' && pushFail) {
      return {
        exitCode: 1,
        stdout: '',
        stderr: 'remote rejected ghp_secret_token_123456',
        error: null,
      };
    }
    return { exitCode: 0, stdout: '', stderr: '', error: null };
  };
  return { calls, runCommand };
}

describe('Phase 3I live PR lifecycle', () => {
  it('1. pushes candidate branch, creates PR via openOrReusePr, and passes PR to checks and SonarQube', async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), 'test-saboteur-pr-create-'));
    try {
      const { calls: gitCalls, runCommand } = makeMockGitRunner();
      const apiCalls = [];
      const fetchImpl = async (url, init = {}) => {
        apiCalls.push({ method: init.method || 'GET', url });
        if (url.includes('/pulls?') && (init.method || 'GET') === 'GET') {
          return { ok: true, status: 200, json: async () => [] };
        }
        if (url.endsWith('/pulls') && init.method === 'POST') {
          const body = JSON.parse(init.body);
          assert.equal(body.head, 'saboteur/run-1/m-1');
          assert.equal(body.base, 'develop');
          return {
            ok: true,
            status: 201,
            json: async () => ({
              number: 101,
              html_url: 'https://github.com/maitrik/TEST-SABOTEUR/pull/101',
              base: { ref: 'develop' },
            }),
          };
        }
        throw new Error(`Unexpected fetch: ${init.method} ${url}`);
      };

      const config = makeConfig();
      const { openPr } = createDefaultGithubHandlers({ config, runCommand, fetchImpl });

      let ghPr = null;
      let sonarPr = null;
      let mergeCalls = 0;

      const result = await runOrchestrator({
        config,
        statePath: path.join(dir, 'progress.json'),
        logPath: path.join(dir, 'night-shift.log'),
        notify: async () => ({ skipped: true }),
        openPr,
        githubChecks: async ({ pr }) => {
          ghPr = pr;
          return { status: 'pass' };
        },
        sonarGate: async ({ pr }) => {
          sonarPr = pr;
          return { status: 'pass' };
        },
        mergePr: async () => {
          mergeCalls += 1;
          return { merged: true };
        },
        agents: {
          saboteur: {
            generateMutants: async () => [
              { id: 'm-1', file: 'src/a.js', change: '> to >=', description: 'boundary' },
            ],
          },
          runner: { runMutant: async () => ({ status: 'survived' }) },
          writer: {
            writeTest: async () => ({
              ok: true,
              branch: 'saboteur/run-1/m-1',
              worktreeDir: '/tmp/wt-m1',
            }),
          },
          referee: { verify: async () => ({ ok: true, runs: 3, diffClean: true }) },
        },
      });

      assert.equal(gitCalls.some((a) => a[0] === 'push' && a[4] === 'saboteur/run-1/m-1'), true);
      assert.equal(apiCalls.some((c) => c.method === 'POST'), true);
      assert.equal(ghPr, 101);
      assert.equal(sonarPr, 101);
      assert.equal(mergeCalls, 0);
      assert.equal(result.state['m-1'].step, 'ready_to_merge');
      assert.equal(result.state['m-1'].pr, 101);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it('2. reuses existing open PR without creating a duplicate', async () => {
    const { runCommand } = makeMockGitRunner({ hasChanges: false });
    let postCalled = false;
    const fetchImpl = async (url, init = {}) => {
      if (url.includes('/pulls?') && (init.method || 'GET') === 'GET') {
        return {
          ok: true,
          status: 200,
          json: async () => [
            {
              number: 88,
              html_url: 'https://github.com/maitrik/TEST-SABOTEUR/pull/88',
              head: { ref: 'saboteur/run-1/m-reuse' },
              base: { ref: 'develop' },
            },
          ],
        };
      }
      if (init.method === 'POST') {
        postCalled = true;
      }
      throw new Error(`Unexpected fetch: ${url}`);
    };

    const { openPr } = createDefaultGithubHandlers({
      config: makeConfig(),
      runCommand,
      fetchImpl,
    });

    const prResult = await openPr({
      mutant: { id: 'm-reuse' },
      branch: 'saboteur/run-1/m-reuse',
      worktreeDir: '/tmp/wt-reuse',
    });

    assert.equal(prResult.ok, true);
    assert.equal(prResult.reused, true);
    assert.equal(prResult.pr, 88);
    assert.equal(postCalled, false);
  });

  it('3. refuses to push protected branches (main, develop)', async () => {
    for (const protectedBranch of ['main', 'develop']) {
      const res = await pushCandidateBranch({
        worktreeDir: '/tmp/wt',
        branch: protectedBranch,
      });
      assert.equal(res.ok, false);
      assert.equal(res.status, 'refused');
    }
  });

  it('4. push failure routes to needs_you, redacts secrets, and skips PR/checks/merge', async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), 'test-saboteur-push-fail-'));
    try {
      const { runCommand } = makeMockGitRunner({ pushFail: true });
      let fetchCalled = false;
      let ghCalled = false;
      let sonarCalled = false;
      let mergeCalled = false;

      const { openPr } = createDefaultGithubHandlers({
        config: makeConfig(),
        runCommand,
        fetchImpl: async () => {
          fetchCalled = true;
          throw new Error('must not be called');
        },
      });

      const result = await runOrchestrator({
        config: makeConfig(),
        statePath: path.join(dir, 'progress.json'),
        logPath: path.join(dir, 'night-shift.log'),
        notify: async () => ({ skipped: true }),
        openPr,
        githubChecks: async () => {
          ghCalled = true;
          return { status: 'pass' };
        },
        sonarGate: async () => {
          sonarCalled = true;
          return { status: 'pass' };
        },
        mergePr: async () => {
          mergeCalled = true;
          return { merged: true };
        },
        agents: {
          saboteur: { generateMutants: async () => [{ id: 'm-push-fail', file: 'src/a.js', change: 'a' }] },
          runner: { runMutant: async () => ({ status: 'survived' }) },
          writer: {
            writeTest: async () => ({
              ok: true,
              branch: 'saboteur/run-1/m-push-fail',
              worktreeDir: '/tmp/wt-fail',
            }),
          },
          referee: { verify: async () => ({ ok: true, runs: 3, diffClean: true }) },
        },
      });

      assert.equal(fetchCalled, false);
      assert.equal(ghCalled, false);
      assert.equal(sonarCalled, false);
      assert.equal(mergeCalled, false);
      assert.equal(result.state['m-push-fail'].step, 'needs_you');
      assert.ok(!result.state['m-push-fail'].reason.includes('ghp_secret_token_123456'));
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it('5. missing PR when external checks are wired fails closed to needs_you', async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), 'test-saboteur-missing-pr-'));
    try {
      let ghCalled = false;
      const result = await runOrchestrator({
        config: makeConfig(),
        statePath: path.join(dir, 'progress.json'),
        logPath: path.join(dir, 'night-shift.log'),
        notify: async () => ({ skipped: true }),
        githubChecks: async () => {
          ghCalled = true;
          return { status: 'pass' };
        },
        sonarGate: async () => ({ status: 'pass' }),
        agents: {
          saboteur: { generateMutants: async () => [{ id: 'm-nopr', file: 'src/a.js', change: 'a' }] },
          runner: { runMutant: async () => ({ status: 'survived' }) },
          writer: { writeTest: async () => ({ ok: true, branch: 'saboteur/m-nopr' }) },
          referee: { verify: async () => ({ ok: true, runs: 3, diffClean: true }) },
        },
      });

      assert.equal(ghCalled, false);
      assert.equal(result.state['m-nopr'].step, 'needs_you');
      assert.match(result.state['m-nopr'].reason, /PR number is required/i);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it('6. executeMutantWorkflow opens PR before GitHub checks and fails closed on openPr error', async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), 'test-saboteur-omega-pr-'));
    try {
      let checkedPr = null;
      const okRun = await executeMutantWorkflow({
        runId: 'omega-pr-ok',
        mutant: { id: 'm-omega-1' },
        autoMerge: false,
        checkpointPath: path.join(dir, 'cp1.json'),
        handlers: {
          runner: async () => ({ status: 'survived' }),
          writer: async () => ({ ok: true, branch: 'saboteur/m-omega-1', worktreeDir: '/tmp/wt' }),
          referee: async () => ({ ok: true, runs: 3, diffClean: true }),
          openPr: async () => ({ ok: true, pr: 55, branch: 'saboteur/m-omega-1' }),
          githubChecks: async ({ pr }) => {
            checkedPr = pr;
            return { status: 'pass' };
          },
          sonarGate: async ({ pr }) => {
            assert.equal(pr, 55);
            return { status: 'pass' };
          },
        },
      });

      assert.equal(okRun.status, 'ready_to_merge');
      assert.equal(okRun.pr, 55);
      assert.equal(checkedPr, 55);

      const failRun = await executeMutantWorkflow({
        runId: 'omega-pr-fail',
        mutant: { id: 'm-omega-2' },
        autoMerge: false,
        checkpointPath: path.join(dir, 'cp2.json'),
        handlers: {
          runner: async () => ({ status: 'survived' }),
          writer: async () => ({ ok: true, branch: 'saboteur/m-omega-2', worktreeDir: '/tmp/wt' }),
          referee: async () => ({ ok: true, runs: 3, diffClean: true }),
          openPr: async () => ({ ok: false, pr: null, reason: 'GitHub auth failed' }),
          githubChecks: async () => {
            throw new Error('must not run githubChecks when openPr fails');
          },
          sonarGate: async () => ({ status: 'pass' }),
        },
      });

      assert.equal(failRun.status, 'needs_you');
      assert.match(failRun.reason, /GitHub auth failed/);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});

describe('Phase 3J candidate push safety audit', () => {
  async function initTempGitWorktree() {
    const root = await mkdtemp(path.join(os.tmpdir(), 'test-saboteur-push-safety-'));
    const bareDir = path.join(root, 'remote.git');
    const workDir = path.join(root, 'work');

    await execFile('git', ['init', '--bare', bareDir]);
    await execFile('git', ['init', '-b', 'main', workDir]);
    await execFile('git', ['config', 'user.name', 'Test Bot'], { cwd: workDir });
    await execFile('git', ['config', 'user.email', 'bot@example.invalid'], { cwd: workDir });
    await writeFile(path.join(workDir, 'README.md'), 'init\n');
    await execFile('git', ['add', 'README.md'], { cwd: workDir });
    await execFile('git', ['commit', '-m', 'init'], { cwd: workDir });
    await execFile('git', ['remote', 'add', 'origin', bareDir], { cwd: workDir });
    await execFile('git', ['checkout', '-b', 'saboteur/run-1/m-safe'], { cwd: workDir });

    return { root, bareDir, workDir };
  }

  it('blocks .env, logs, node_modules, and non-test source files from entering candidate commits', async () => {
    const { root, workDir } = await initTempGitWorktree();
    try {
      await writeFile(path.join(workDir, '.env'), 'GITHUB_TOKEN=secret\n');
      await writeFile(path.join(workDir, 'src_app.js'), 'export const x = 1;\n');

      const res = await pushCandidateBranch({
        worktreeDir: workDir,
        branch: 'saboteur/run-1/m-safe',
        mutantId: 'm-safe',
      });

      assert.equal(res.ok, false);
      assert.equal(res.status, 'unsafe_files');
      assert.match(res.reason, /\.env/);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it('refuses to commit when pre-existing staged changes exist', async () => {
    const { root, workDir } = await initTempGitWorktree();
    try {
      await writeFile(path.join(workDir, 'unrelated.txt'), 'staged earlier\n');
      await execFile('git', ['add', 'unrelated.txt'], { cwd: workDir });

      const res = await pushCandidateBranch({
        worktreeDir: workDir,
        branch: 'saboteur/run-1/m-safe',
        mutantId: 'm-safe',
      });

      assert.equal(res.ok, false);
      assert.equal(res.status, 'unsafe_staged_changes');
      assert.match(res.reason, /unrelated\.txt/);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it('commits and pushes ONLY approved test files to disposable local bare remote', async () => {
    const { root, bareDir, workDir } = await initTempGitWorktree();
    try {
      await writeFile(path.join(workDir, 'tests_candidate.test.js'), 'import assert from "node:assert/strict";\n');

      const res = await pushCandidateBranch({
        worktreeDir: workDir,
        branch: 'saboteur/run-1/m-safe',
        mutantId: 'm-safe',
      });

      assert.equal(res.ok, true);
      assert.equal(res.status, 'pushed');
      assert.deepEqual(res.committedFiles, ['tests_candidate.test.js']);

      const { stdout: pushedFiles } = await execFile(
        'git',
        ['ls-tree', '-r', '--name-only', 'saboteur/run-1/m-safe'],
        { cwd: bareDir },
      );
      assert.ok(pushedFiles.includes('tests_candidate.test.js'));
      assert.ok(!pushedFiles.includes('.env'));
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it('rejects protected branch variants and flag-injection branch names', async () => {
    for (const badBranch of ['main', 'master', 'develop', 'refs/heads/main', 'origin/develop', '--force', 'bad branch']) {
      const res = await pushCandidateBranch({
        worktreeDir: '/tmp/wt',
        branch: badBranch,
      });
      assert.equal(res.ok, false);
    }
  });
});
