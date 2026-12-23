import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';

import {
  isMergeApproved,
  runOrchestrator,
} from '../../src/orchestrator.js';
import { createReporterAdapter } from '../../src/agents/reporter.js';
import { loadState, saveState } from '../../src/state.js';
import { loadCheckpoint, saveCheckpoint } from '../../src/workflows/omega-checkpoints.js';
import { executeMutantWorkflow } from '../../src/workflows/omega-workflow.js';

function makeConfig({ autoMerge = false, maxRetries = 2 } = {}) {
  return {
    autoMerge,
    maxRetries,
    omegaEnabled: false,
    makeWebhookUrl: '',
    runnerTimeoutMs: 5_000,
    writerTimeoutMs: 10_000,
    sonarqubeTimeoutMs: 5_000,
  };
}

async function withTempWorkspace(fn) {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'test-saboteur-e2e-'));
  try {
    return await fn({
      dir,
      statePath: path.join(dir, 'progress.json'),
      logPath: path.join(dir, 'night-shift.log'),
      reportPath: path.join(dir, 'report.html'),
      checkpointPath: path.join(dir, 'omega-checkpoints.json'),
    });
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

describe('Phase 3D end-to-end mocked integration', () => {
  it('1 & 2. caught bypasses writer and equivalent is excluded from mutation score', async () => {
    await withTempWorkspace(async ({ statePath, logPath, reportPath }) => {
      let writerCalls = 0;
      const reporter = createReporterAdapter({ logPath, reportPath });
      const result = await runOrchestrator({
        config: makeConfig({ autoMerge: false }),
        statePath,
        logPath,
        notify: async () => ({ skipped: true }),
        agents: {
          saboteur: {
            generateMutants: async () => [
              { id: 'm-caught', file: 'src/a.js', change: '> to >=' },
              { id: 'm-equiv', file: 'src/b.js', change: '+0' },
            ],
          },
          runner: {
            runMutant: async (m) =>
              m.id === 'm-caught'
                ? { status: 'caught' }
                : { status: 'equivalent', reason: 'equivalent mutant' },
          },
          writer: {
            writeTest: async () => {
              writerCalls += 1;
              return { ok: true };
            },
          },
          referee: { verify: async () => ({ ok: true, runs: 3, diffClean: true }) },
          reporter,
        },
      });

      assert.equal(writerCalls, 0);
      assert.equal(result.state['m-caught'].step, 'caught');
      assert.equal(result.state['m-equiv'].step, 'equivalent');

      const report = await reporter.generate({ state: result.state, logPath, reportPath });
      assert.equal(report.metrics.mutants.tried, 2);
      assert.equal(report.metrics.mutants.equivalent, 1);
      assert.equal(report.metrics.mutants.caught, 1);
      assert.equal(report.metrics.mutationScore.after, 100);
    });
  });

  it('3, 4, 14 & 15. survived -> writer -> referee(3 runs) -> GitHub -> Sonar -> ready_to_merge + HTML report', async () => {
    await withTempWorkspace(async ({ statePath, logPath, reportPath }) => {
      const stages = [];
      let receivedWorktreeDir = null;
      const reporter = createReporterAdapter({ logPath, reportPath });

      const result = await runOrchestrator({
        config: makeConfig({ autoMerge: false }),
        statePath,
        logPath,
        notify: async () => ({ skipped: true }),
        githubChecks: async () => {
          stages.push('githubChecks');
          return { status: 'pass' };
        },
        sonarGate: async () => {
          stages.push('sonarGate');
          return { status: 'pass' };
        },
        mergePr: async () => {
          throw new Error('must never merge when AUTO_MERGE=false');
        },
        agents: {
          saboteur: {
            generateMutants: async () => [
              { id: 'm-survived', file: 'src/discount.js', change: '> to >=' },
            ],
          },
          runner: { runMutant: async () => ({ status: 'survived' }) },
          writer: {
            writeTest: async () => {
              stages.push('writer');
              return { ok: true, branch: 'saboteur/m-survived', pr: 42, worktreeDir: '/tmp/wt-42' };
            },
          },
          referee: {
            verify: async (_m, candidate) => {
              stages.push('referee');
              receivedWorktreeDir = candidate.worktreeDir;
              return { ok: true, runs: 3, diffClean: true, sonarGate: 'missing', githubChecks: 'missing' };
            },
          },
          reporter,
        },
      });

      assert.deepEqual(stages, ['writer', 'referee', 'githubChecks', 'sonarGate']);
      assert.equal(receivedWorktreeDir, '/tmp/wt-42');
      assert.equal(result.state['m-survived'].step, 'ready_to_merge');
      assert.equal(result.state['m-survived'].pr, 42);

      const html = await readFile(reportPath, 'utf8');
      assert.ok(html.includes('Test Saboteur Report'));
      assert.ok(html.includes('m-survived'));
    });
  });

  it('5. referee rejects unclean diff and retries up to 3 attempts then escalates to needs_you', async () => {
    await withTempWorkspace(async ({ statePath, logPath }) => {
      let writerAttempts = 0;
      const result = await runOrchestrator({
        config: makeConfig({ autoMerge: false, maxRetries: 2 }),
        statePath,
        logPath,
        notify: async () => ({ skipped: true }),
        agents: {
          saboteur: {
            generateMutants: async () => [{ id: 'm-dirty', file: 'src/a.js', change: '< to <=' }],
          },
          runner: { runMutant: async () => ({ status: 'survived' }) },
          writer: {
            writeTest: async () => {
              writerAttempts += 1;
              return { ok: true, branch: 'saboteur/m-dirty', pr: 7 };
            },
          },
          referee: {
            verify: async () => ({
              ok: false,
              runs: 3,
              diffClean: false,
              sonarGate: 'pass',
              githubChecks: 'pass',
              reason: 'non-test file modified',
            }),
          },
        },
      });

      assert.equal(writerAttempts, 3);
      assert.equal(result.state['m-dirty'].step, 'needs_you');
      assert.equal(result.state['m-dirty'].attempts, 3);
      assert.match(result.state['m-dirty'].reason, /non-test file modified/);
    });
  });

  it('6 & 7. writer failure respects max 3 attempts and routes safely to needs_you', async () => {
    await withTempWorkspace(async ({ statePath, logPath }) => {
      let writerCalls = 0;
      const result = await runOrchestrator({
        config: makeConfig({ maxRetries: 2 }),
        statePath,
        logPath,
        notify: async () => ({ skipped: true }),
        agents: {
          saboteur: {
            generateMutants: async () => [{ id: 'm-wfail', file: 'src/a.js', change: '+ to -' }],
          },
          runner: { runMutant: async () => ({ status: 'survived' }) },
          writer: {
            writeTest: async () => {
              writerCalls += 1;
              return { ok: false, error: 'tirion timeout' };
            },
          },
          referee: { verify: async () => ({ ok: true, runs: 3, diffClean: true }) },
        },
      });

      assert.equal(writerCalls, 3);
      assert.equal(result.state['m-wfail'].step, 'needs_you');
      assert.equal(result.state['m-wfail'].attempts, 3);
      assert.match(result.state['m-wfail'].reason, /tirion timeout/);
    });
  });

  it('8. failed GitHub checks route to needs_you and skip SonarQube gate', async () => {
    await withTempWorkspace(async ({ statePath, logPath }) => {
      let sonarCalled = false;
      const result = await runOrchestrator({
        config: makeConfig(),
        statePath,
        logPath,
        notify: async () => ({ skipped: true }),
        githubChecks: async () => ({ status: 'fail', reason: 'CI failed' }),
        sonarGate: async () => {
          sonarCalled = true;
          return { status: 'pass' };
        },
        agents: {
          saboteur: { generateMutants: async () => [{ id: 'm-ghfail', file: 'src/a.js', change: 'a' }] },
          runner: { runMutant: async () => ({ status: 'survived' }) },
          writer: { writeTest: async () => ({ ok: true, branch: 'b', pr: 9 }) },
          referee: { verify: async () => ({ ok: true, runs: 3, diffClean: true }) },
        },
      });

      assert.equal(sonarCalled, false);
      assert.equal(result.state['m-ghfail'].step, 'needs_you');
      assert.match(result.state['m-ghfail'].reason, /CI failed/);
    });
  });

  it('9. pending or missing GitHub checks fail closed to needs_you', async () => {
    for (const ghStatus of ['pending', 'missing']) {
      await withTempWorkspace(async ({ statePath, logPath }) => {
        const result = await runOrchestrator({
          config: makeConfig(),
          statePath,
          logPath,
          notify: async () => ({ skipped: true }),
          githubChecks: async () => ({ status: ghStatus }),
          sonarGate: async () => ({ status: 'pass' }),
          agents: {
            saboteur: { generateMutants: async () => [{ id: `m-gh-${ghStatus}`, file: 'src/a.js', change: 'a' }] },
            runner: { runMutant: async () => ({ status: 'survived' }) },
            writer: { writeTest: async () => ({ ok: true, branch: 'b', pr: 10 }) },
            referee: { verify: async () => ({ ok: true, runs: 3, diffClean: true }) },
          },
        });

        assert.equal(result.state[`m-gh-${ghStatus}`].step, 'needs_you');
        assert.equal(result.state[`m-gh-${ghStatus}`].attempts, 1);
      });
    }
  });

  it('10 & 11. failed or missing SonarQube quality gate fails closed to needs_you', async () => {
    for (const sonarStatus of ['fail', 'missing']) {
      await withTempWorkspace(async ({ statePath, logPath }) => {
        const result = await runOrchestrator({
          config: makeConfig(),
          statePath,
          logPath,
          notify: async () => ({ skipped: true }),
          githubChecks: async () => ({ status: 'pass' }),
          sonarGate: async () => ({ status: sonarStatus }),
          agents: {
            saboteur: { generateMutants: async () => [{ id: `m-sonar-${sonarStatus}`, file: 'src/a.js', change: 'a' }] },
            runner: { runMutant: async () => ({ status: 'survived' }) },
            writer: { writeTest: async () => ({ ok: true, branch: 'b', pr: 11 }) },
            referee: { verify: async () => ({ ok: true, runs: 3, diffClean: true }) },
          },
        });

        assert.equal(result.state[`m-sonar-${sonarStatus}`].step, 'needs_you');
        assert.equal(result.state[`m-sonar-${sonarStatus}`].attempts, 1);
      });
    }
  });

  it('12. missing any single safety-gate field fails isMergeApproved', () => {
    const valid = {
      ok: true,
      runs: 3,
      diffClean: true,
      sonarGate: 'pass',
      githubChecks: 'pass',
    };
    assert.equal(isMergeApproved(valid), true);

    for (const key of Object.keys(valid)) {
      const incomplete = { ...valid };
      delete incomplete[key];
      assert.equal(isMergeApproved(incomplete), false, `expected failure when ${key} is missing`);
    }
  });

  it('13. checkpoint recovery preserves completed records and unrelated progress entries', async () => {
    await withTempWorkspace(async ({ statePath, logPath, checkpointPath }) => {
      await saveState(
        {
          'm-existing': { id: 'm-existing', step: 'caught', attempts: 0, pr: null },
        },
        statePath,
      );
      await saveCheckpoint(
        { runId: 'run-1', workflowId: 'test-saboteur-night-shift', stage: 'runner', mutantId: 'm-existing' },
        checkpointPath,
      );

      let runnerCalls = 0;
      const result = await runOrchestrator({
        config: makeConfig(),
        statePath,
        logPath,
        notify: async () => ({ skipped: true }),
        agents: {
          saboteur: {
            generateMutants: async () => [
              { id: 'm-existing', file: 'src/a.js', change: 'done' },
              { id: 'm-new', file: 'src/b.js', change: 'new' },
            ],
          },
          runner: {
            runMutant: async () => {
              runnerCalls += 1;
              return { status: 'caught' };
            },
          },
          writer: { writeTest: async () => ({ ok: true }) },
          referee: { verify: async () => ({ ok: true, runs: 3, diffClean: true }) },
        },
      });

      assert.equal(runnerCalls, 1);
      assert.equal(result.state['m-existing'].step, 'caught');
      assert.equal(result.state['m-new'].step, 'caught');

      const cp = await loadCheckpoint(checkpointPath);
      assert.equal(cp.ok, true);
      assert.equal(cp.checkpoint.runId, 'run-1');
    });
  });

  it('16. reporter failure does not falsely report a successful merge', async () => {
    await withTempWorkspace(async ({ statePath, logPath, checkpointPath }) => {
      const result = await runOrchestrator({
        config: makeConfig({ autoMerge: false }),
        statePath,
        logPath,
        notify: async () => ({ skipped: true }),
        githubChecks: async () => ({ status: 'pass' }),
        sonarGate: async () => ({ status: 'pass' }),
        agents: {
          saboteur: { generateMutants: async () => [{ id: 'm-rfail', file: 'src/a.js', change: 'a' }] },
          runner: { runMutant: async () => ({ status: 'survived' }) },
          writer: { writeTest: async () => ({ ok: true, branch: 'b', pr: 12 }) },
          referee: { verify: async () => ({ ok: true, runs: 3, diffClean: true }) },
          reporter: {
            generate: async () => {
              throw new Error('disk full');
            },
          },
        },
      });

      assert.equal(result.state['m-rfail'].step, 'ready_to_merge');
      assert.equal(result.summary.merged, 0);

      const omegaResult = await executeMutantWorkflow({
        runId: 'run-rfail',
        mutant: { id: 'm-rfail' },
        autoMerge: false,
        checkpointPath,
        handlers: {
          runner: async () => ({ status: 'survived' }),
          writer: async () => ({ ok: true, branch: 'b', pr: 12 }),
          referee: async () => ({ ok: true, runs: 3, diffClean: true }),
          githubChecks: async () => ({ status: 'pass' }),
          sonarGate: async () => ({ status: 'pass' }),
          reporter: async () => {
            throw new Error('disk full');
          },
        },
      });

      assert.equal(omegaResult.status, 'ready_to_merge');
      assert.equal(omegaResult.report.ok, false);
      assert.match(omegaResult.report.error, /disk full/);
    });
  });

  it('preserves flat progress.json schema keyed by mutant ID', async () => {
    await withTempWorkspace(async ({ statePath, logPath }) => {
      await runOrchestrator({
        config: makeConfig(),
        statePath,
        logPath,
        notify: async () => ({ skipped: true }),
        agents: {
          saboteur: { generateMutants: async () => [{ id: 'm-schema', file: 'src/a.js', change: 'a' }] },
          runner: { runMutant: async () => ({ status: 'caught' }) },
          writer: { writeTest: async () => ({ ok: true }) },
          referee: { verify: async () => ({ ok: true, runs: 3, diffClean: true }) },
        },
      });

      const persisted = await loadState(statePath);
      assert.ok(persisted['m-schema']);
      assert.equal(persisted['m-schema'].step, 'caught');
      assert.equal(Object.hasOwn(persisted, 'mutants'), false);
    });
  });
});
