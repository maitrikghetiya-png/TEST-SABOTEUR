import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, existsSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { loadConfig } from '../../src/config.js';
import { sendMakeWebhook } from '../../src/integrations/make-hook.js';
import { isMergeApproved, runOrchestrator } from '../../src/orchestrator.js';
import { loadState, saveState } from '../../src/state.js';

function createTempEnv() {
  const dir = mkdtempSync(join(tmpdir(), 'ts-orch-test-'));
  const tmpBase = join(dir, 'tmp');
  mkdirSync(tmpBase, { recursive: true });
  return {
    dir,
    statePath: join(dir, 'state', 'progress.json'),
    logPath: join(dir, 'runs', 'night-shift.log'),
    baseTmpDir: tmpBase,
    cleanup: () => rmSync(dir, { recursive: true, force: true }),
  };
}

test('isMergeApproved requires all 5 gates to explicitly pass', () => {
  const passing = {
    ok: true,
    runs: 3,
    diffClean: true,
    sonarGate: 'pass',
    githubChecks: 'pass',
  };
  assert.equal(isMergeApproved(passing), true);
  assert.equal(isMergeApproved({ ...passing, sonarGate: 'missing' }), false);
  assert.equal(isMergeApproved({ ...passing, sonarGate: 'timeout' }), false);
  assert.equal(isMergeApproved({ ...passing, githubChecks: 'fail' }), false);
  assert.equal(isMergeApproved({ ...passing, runs: 2 }), false);
  assert.equal(isMergeApproved({ ...passing, diffClean: false }), false);
});

test('AUTO_MERGE=false stops approved candidate at ready_to_merge', async () => {
  const env = createTempEnv();
  try {
    let mergeCalled = false;
    const { state, summary } = await runOrchestrator({
      config: loadConfig({ AUTO_MERGE: 'false' }),
      statePath: env.statePath,
      logPath: env.logPath,
      baseTmpDir: env.baseTmpDir,
      agents: {
        saboteur: {
          generateMutants: async () => [{ id: 'm1', file: 'src/score.js', line: 2, change: '> to >=' }],
        },
        runner: { runMutant: async () => ({ id: 'm1', status: 'survived' }) },
        writer: {
          writeTest: async () => ({ ok: true, id: 'm1', branch: 'night/m1', pr: 12 }),
        },
        referee: {
          verify: async () => ({
            ok: true,
            id: 'm1',
            runs: 3,
            diffClean: true,
            sonarGate: 'pass',
            githubChecks: 'pass',
          }),
        },
      },
      mergePr: async () => {
        mergeCalled = true;
        return { merged: true };
      },
      notify: async () => ({ sent: false, skipped: true }),
    });

    assert.equal(mergeCalled, false);
    assert.equal(state.m1.step, 'ready_to_merge');
    assert.equal(summary.ready_to_merge, 1);
  } finally {
    env.cleanup();
  }
});

test('AUTO_MERGE=true merges only when all gates pass and mergePr confirms', async () => {
  const env = createTempEnv();
  try {
    const { state } = await runOrchestrator({
      config: loadConfig({ AUTO_MERGE: 'true' }),
      statePath: env.statePath,
      logPath: env.logPath,
      baseTmpDir: env.baseTmpDir,
      agents: {
        saboteur: {
          generateMutants: async () => [{ id: 'm1', file: 'src/score.js', line: 2, change: '> to >=' }],
        },
        runner: { runMutant: async () => ({ id: 'm1', status: 'survived' }) },
        writer: { writeTest: async () => ({ ok: true, id: 'm1', branch: 'night/m1', pr: 14 }) },
        referee: {
          verify: async () => ({
            ok: true,
            id: 'm1',
            runs: 3,
            diffClean: true,
            sonarGate: 'pass',
            githubChecks: 'pass',
          }),
        },
      },
      mergePr: async () => ({ merged: true }),
      notify: async () => ({ sent: false, skipped: true }),
    });

    assert.equal(state.m1.step, 'merged');
  } finally {
    env.cleanup();
  }
});

test('enforces max 2 retries after rejection and routes to needs_you', async () => {
  const env = createTempEnv();
  try {
    let writerCalls = 0;
    const { state } = await runOrchestrator({
      config: loadConfig({ MAX_RETRIES: '2' }),
      statePath: env.statePath,
      logPath: env.logPath,
      baseTmpDir: env.baseTmpDir,
      agents: {
        saboteur: {
          generateMutants: async () => [{ id: 'm1', file: 'src/score.js', line: 2, change: '> to >=' }],
        },
        runner: { runMutant: async () => ({ id: 'm1', status: 'survived' }) },
        writer: {
          writeTest: async () => {
            writerCalls += 1;
            return { ok: true, id: 'm1', branch: 'night/m1', pr: 9 };
          },
        },
        referee: {
          verify: async () => ({
            ok: false,
            id: 'm1',
            reason: 'added forbidden .skip',
            runs: 3,
            diffClean: false,
            sonarGate: 'pass',
            githubChecks: 'pass',
          }),
        },
      },
      notify: async () => ({ sent: false, skipped: true }),
    });

    assert.equal(writerCalls, 3);
    assert.equal(state.m1.step, 'needs_you');
    assert.match(state.m1.reason, /forbidden \.skip/);
  } finally {
    env.cleanup();
  }
});

test('missing SonarQube gate routes immediately to needs_you without merging', async () => {
  const env = createTempEnv();
  try {
    let writerCalls = 0;
    const { state } = await runOrchestrator({
      config: loadConfig({ AUTO_MERGE: 'true' }),
      statePath: env.statePath,
      logPath: env.logPath,
      baseTmpDir: env.baseTmpDir,
      agents: {
        saboteur: {
          generateMutants: async () => [{ id: 'm1', file: 'src/score.js', line: 2, change: '> to >=' }],
        },
        runner: { runMutant: async () => ({ id: 'm1', status: 'survived' }) },
        writer: {
          writeTest: async () => {
            writerCalls += 1;
            return { ok: true, id: 'm1', branch: 'night/m1', pr: 21 };
          },
        },
        referee: {
          verify: async () => ({
            ok: true,
            id: 'm1',
            runs: 3,
            diffClean: true,
            sonarGate: 'timeout',
            githubChecks: 'pass',
          }),
        },
      },
      mergePr: async () => {
        throw new Error('merge must not be called when SonarQube gate timed out');
      },
      notify: async () => ({ sent: false, skipped: true }),
    });

    assert.equal(writerCalls, 1);
    assert.equal(state.m1.step, 'needs_you');
    assert.match(state.m1.reason, /SonarQube quality gate not passed \(timeout\)/);
  } finally {
    env.cleanup();
  }
});

test('restart cleans stale temp dirs, skips finished mutants, and resumes verifying', async () => {
  const env = createTempEnv();
  try {
    const staleDir = join(env.baseTmpDir, 'saboteur-stale-123');
    mkdirSync(staleDir, { recursive: true });
    await saveState(
      {
        m_done: {
          id: 'm_done',
          file: 'a.js',
          change: '+ to -',
          step: 'caught',
          attempts: 0,
          branch: null,
          pr: null,
        },
        m_resume: {
          id: 'm_resume',
          file: 'b.js',
          change: '> to >=',
          step: 'verifying',
          attempts: 1,
          branch: 'night/m_resume',
          pr: 5,
        },
      },
      env.statePath,
    );

    let runnerCalls = 0;
    let writerCalls = 0;
    await runOrchestrator({
      config: loadConfig({ AUTO_MERGE: 'false' }),
      statePath: env.statePath,
      logPath: env.logPath,
      baseTmpDir: env.baseTmpDir,
      agents: {
        saboteur: {
          generateMutants: async () => [
            { id: 'm_done', file: 'a.js', change: '+ to -' },
            { id: 'm_resume', file: 'b.js', change: '> to >=' },
          ],
        },
        runner: {
          runMutant: async () => {
            runnerCalls += 1;
            return { id: 'unexpected', status: 'caught' };
          },
        },
        writer: {
          writeTest: async () => {
            writerCalls += 1;
            return { ok: true };
          },
        },
        referee: {
          verify: async (_m, candidate) => {
            assert.equal(candidate.branch, 'night/m_resume');
            assert.equal(candidate.pr, 5);
            return {
              ok: true,
              id: 'm_resume',
              runs: 3,
              diffClean: true,
              sonarGate: 'pass',
              githubChecks: 'pass',
            };
          },
        },
      },
      notify: async () => ({ sent: false, skipped: true }),
    });

    assert.equal(existsSync(staleDir), false);
    assert.equal(runnerCalls, 0);
    assert.equal(writerCalls, 0);
    const finalState = await loadState(env.statePath);
    assert.equal(finalState.m_done.step, 'caught');
    assert.equal(finalState.m_resume.step, 'ready_to_merge');
  } finally {
    env.cleanup();
  }
});

test('sendMakeWebhook skips when unconfigured and posts when configured', async () => {
  const skipped = await sendMakeWebhook('', { event: 'run_complete' });
  assert.equal(skipped.skipped, true);

  let received;
  const sent = await sendMakeWebhook(
    'https://hook.example.com/make-test',
    { event: 'run_complete', summary: { total: 1 } },
    {
      fetchImpl: async (url, init) => {
        received = { url, body: JSON.parse(init.body) };
        return { ok: true, status: 200 };
      },
    },
  );
  assert.equal(sent.sent, true);
  assert.equal(received.url, 'https://hook.example.com/make-test');
  assert.equal(received.body.event, 'run_complete');
});
