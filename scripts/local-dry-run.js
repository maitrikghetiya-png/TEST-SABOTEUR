import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

import { createReporterAdapter } from '../src/agents/reporter.js';
import { runOrchestrator } from '../src/orchestrator.js';
import { saveState } from '../src/state.js';
import { loadCheckpoint, saveCheckpoint } from '../src/workflows/omega-checkpoints.js';

const DRY_RUN_REPO = '/tmp/test-saboteur-dry-run-repo';

const BASE_CONFIG = Object.freeze({
  autoMerge: false,
  maxRetries: 2,
  omegaEnabled: false,
  makeWebhookUrl: '',
  runnerTimeoutMs: 5_000,
  writerTimeoutMs: 10_000,
  sonarqubeTimeoutMs: 5_000,
});

const BOUNDARY_MUTANT = Object.freeze({
  id: 'm-shipping-boundary-50',
  filePath: 'src/pricing.js',
  file: 'src/pricing.js',
  description: 'Mutate >= to > at free shipping boundary 50',
  change: '>= to >',
  line: 7,
  column: 15,
  diff: '--- a/src/pricing.js\n+++ b/src/pricing.js\n@@ -6,3 +6,3 @@\n export function qualifiesForFreeShipping(total) {\n-  return total >= 50;\n+  return total > 50;\n }\n',
});

async function withScenarioDir(name, fn) {
  const dir = await mkdtemp(path.join(os.tmpdir(), `ts-dry-run-${name}-`));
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

async function runHappyPath() {
  return withScenarioDir('happy', async ({ statePath, logPath, reportPath }) => {
    const stages = [];
    let mergeCalls = 0;
    const reporter = createReporterAdapter({ logPath, reportPath });

    const result = await runOrchestrator({
      config: { ...BASE_CONFIG },
      statePath,
      logPath,
      notify: async () => ({ skipped: true }),
      githubChecks: async () => {
        stages.push('githubChecks:pass');
        return { status: 'pass', checks: [{ name: 'test', status: 'completed', conclusion: 'success' }] };
      },
      sonarGate: async () => {
        stages.push('sonarGate:pass');
        return { status: 'pass', rawStatus: 'OK', reason: null };
      },
      mergePr: async () => {
        mergeCalls += 1;
        throw new Error('mergePr must never be called when AUTO_MERGE=false');
      },
      agents: {
        saboteur: {
          generateMutants: async () => {
            stages.push('saboteur:1');
            return [BOUNDARY_MUTANT];
          },
        },
        runner: {
          runMutant: async () => {
            stages.push('runner:survived');
            return { status: 'survived', diagnostics: { reason: 'boundary 50 untested' }, error: null };
          },
        },
        writer: {
          writeTest: async () => {
            stages.push('writer:ok');
            return {
              ok: true,
              id: BOUNDARY_MUTANT.id,
              branch: 'saboteur/dry-run/m-shipping-boundary-50',
              pr: 9001,
              worktreeDir: `${DRY_RUN_REPO}/.mock-worktree`,
              changedFiles: ['test/pricing.test.js'],
            };
          },
        },
        referee: {
          verify: async (_mutant, candidate) => {
            assert.equal(candidate.worktreeDir, `${DRY_RUN_REPO}/.mock-worktree`);
            stages.push('referee:3-runs-ok');
            return {
              ok: true,
              runs: 3,
              diffClean: true,
              sonarGate: 'missing',
              githubChecks: 'missing',
              reason: null,
            };
          },
        },
        reporter: {
          generate: async (input) => {
            stages.push('reporter:generated');
            return reporter.generate({ ...input, reportPath });
          },
        },
      },
    });

    assert.equal(mergeCalls, 0);
    assert.equal(result.state[BOUNDARY_MUTANT.id].step, 'ready_to_merge');
    return {
      scenario: 'happy_path_auto_merge_false',
      status: result.state[BOUNDARY_MUTANT.id].step,
      stages,
      mergeCalls,
      summary: result.summary,
    };
  });
}

async function runFailureScenario({ name, expectedReason, githubChecks, sonarGate, writer, referee }) {
  return withScenarioDir(name, async ({ statePath, logPath }) => {
    let mergeCalls = 0;
    const result = await runOrchestrator({
      config: { ...BASE_CONFIG },
      statePath,
      logPath,
      notify: async () => ({ skipped: true }),
      githubChecks,
      sonarGate,
      mergePr: async () => {
        mergeCalls += 1;
        return { merged: true };
      },
      agents: {
        saboteur: { generateMutants: async () => [BOUNDARY_MUTANT] },
        runner: { runMutant: async () => ({ status: 'survived' }) },
        writer: writer ?? { writeTest: async () => ({ ok: true, branch: 'b', pr: 9002 }) },
        referee: referee ?? { verify: async () => ({ ok: true, runs: 3, diffClean: true }) },
      },
    });

    const record = result.state[BOUNDARY_MUTANT.id];
    assert.equal(mergeCalls, 0);
    assert.equal(record.step, 'needs_you');
    assert.match(record.reason || '', expectedReason);
    return {
      scenario: name,
      status: record.step,
      attempts: record.attempts,
      reason: record.reason,
      mergeCalls,
    };
  });
}

async function runCheckpointRecoveryScenario() {
  return withScenarioDir('checkpoint', async ({ statePath, logPath, checkpointPath }) => {
    let runnerCalls = 0;
    let mergeCalls = 0;

    await saveState(
      {
        [BOUNDARY_MUTANT.id]: { id: BOUNDARY_MUTANT.id, step: 'caught', attempts: 0, pr: null },
      },
      statePath,
    );
    await saveCheckpoint(
      {
        runId: 'dry-run-recovery',
        workflowId: 'test-saboteur-night-shift',
        stage: 'caught',
        mutantId: BOUNDARY_MUTANT.id,
      },
      checkpointPath,
    );

    const result = await runOrchestrator({
      config: { ...BASE_CONFIG },
      statePath,
      logPath,
      notify: async () => ({ skipped: true }),
      mergePr: async () => {
        mergeCalls += 1;
        return { merged: true };
      },
      agents: {
        saboteur: { generateMutants: async () => [BOUNDARY_MUTANT] },
        runner: {
          runMutant: async () => {
            runnerCalls += 1;
            return { status: 'survived' };
          },
        },
        writer: { writeTest: async () => ({ ok: true }) },
        referee: { verify: async () => ({ ok: true, runs: 3, diffClean: true }) },
      },
    });

    const cp = await loadCheckpoint(checkpointPath);
    assert.equal(cp.ok, true);
    assert.equal(runnerCalls, 0);
    assert.equal(mergeCalls, 0);
    assert.equal(result.state[BOUNDARY_MUTANT.id].step, 'caught');
    return {
      scenario: 'checkpoint_recovery',
      status: result.state[BOUNDARY_MUTANT.id].step,
      runnerCalls,
      mergeCalls,
      checkpointValid: cp.ok,
    };
  });
}

export async function main() {
  const results = [
    await runHappyPath(),
    await runFailureScenario({
      name: 'github_checks_failed',
      expectedReason: /CI check failed/i,
      githubChecks: async () => ({ status: 'fail', reason: 'CI check failed' }),
      sonarGate: async () => {
        throw new Error('SonarQube must be skipped when GitHub checks fail');
      },
    }),
    await runFailureScenario({
      name: 'sonarqube_gate_missing',
      expectedReason: /SonarQube/i,
      githubChecks: async () => ({ status: 'pass' }),
      sonarGate: async () => ({ status: 'missing', reason: 'SonarQube quality gate missing' }),
    }),
    await runFailureScenario({
      name: 'referee_unclean_diff',
      expectedReason: /unclean diff/i,
      referee: {
        verify: async () => ({
          ok: false,
          runs: 3,
          diffClean: false,
          sonarGate: 'pass',
          githubChecks: 'pass',
          reason: 'unclean diff: non-test file modified',
        }),
      },
    }),
    await runFailureScenario({
      name: 'writer_failed',
      expectedReason: /mock writer failure/i,
      writer: {
        writeTest: async () => ({ ok: false, error: 'mock writer failure' }),
      },
    }),
    await runCheckpointRecoveryScenario(),
  ];

  console.log(JSON.stringify({ ok: true, repo: DRY_RUN_REPO, scenarios: results }, null, 2));
}

const isDirectRun =
  process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href;

if (isDirectRun) {
  main().catch((err) => {
    console.error(`[local-dry-run] FAILED: ${err.message}`);
    process.exitCode = 1;
  });
}
