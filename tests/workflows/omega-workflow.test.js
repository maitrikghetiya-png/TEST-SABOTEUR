import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  buildTestSaboteurWorkflow,
  executeMutantWorkflow,
  validateTestSaboteurWorkflow,
} from '../../src/workflows/omega-workflow.js';
import { loadCheckpoint, saveCheckpoint } from '../../src/workflows/omega-checkpoints.js';

function withTempCheckpoint(fn) {
  const dir = mkdtempSync(join(tmpdir(), 'ts-omega-cp-'));
  const checkpointPath = join(dir, 'omega-checkpoints.json');
  return Promise.resolve()
    .then(() => fn(checkpointPath))
    .finally(() => rmSync(dir, { recursive: true, force: true }));
}

function makeMutant(id = 'src/score.js:10:>=') {
  return { id, file: 'src/score.js', line: 2, change: '> to >=' };
}

test('buildTestSaboteurWorkflow produces a valid Omega AgentWorkflow graph', () => {
  const wf = buildTestSaboteurWorkflow();
  const result = validateTestSaboteurWorkflow(wf);
  assert.equal(result.valid, true, result.errors.map((e) => e.message).join('; '));
  assert.equal(result.errors.length, 0);
  assert.equal(wf.metadata.autoMerge, false);
  assert.equal(wf.metadata.maxAttempts, 3);
  const loopEdge = wf.edges.find((e) => e.id === 'e-referee-retry-loop');
  assert.equal(loopEdge?.loop?.maxPasses, 3);
});

test('validateTestSaboteurWorkflow rejects invalid graphs', () => {
  const invalid = {
    id: 'bad-wf',
    name: 'Broken',
    entryNodeIds: ['missing-node'],
    nodes: [{ id: 'a', kind: 'decision' }],
    edges: [{ id: 'e1', source: 'a', target: 'nonexistent', kind: 'next' }],
  };
  const result = validateTestSaboteurWorkflow(invalid);
  assert.equal(result.valid, false);
  assert.ok(result.errors.length > 0);
});

test('caught mutant path routes straight to reporter and records checkpoint', () =>
  withTempCheckpoint(async (checkpointPath) => {
    let writerCalled = false;
    let reportedStatus = null;
    const outcome = await executeMutantWorkflow({
      runId: 'run-caught',
      mutant: makeMutant('m_caught'),
      checkpointPath,
      handlers: {
        runner: async () => ({ status: 'caught' }),
        writer: async () => {
          writerCalled = true;
          return { ok: true };
        },
        referee: async () => ({ ok: true, runs: 3, diffClean: true }),
        githubChecks: async () => ({ status: 'pass' }),
        sonarGate: async () => ({ status: 'pass' }),
        reporter: async (info) => {
          reportedStatus = info.status;
          return { reportPath: 'runs/report.html' };
        },
      },
    });

    assert.equal(outcome.status, 'caught');
    assert.equal(writerCalled, false);
    assert.equal(reportedStatus, 'caught');
    const cp = await loadCheckpoint(checkpointPath);
    assert.equal(cp.ok, true);
    assert.equal(cp.checkpoint.stage, 'caught');
  }));

test('equivalent mutant path routes to reporter without invoking writer', () =>
  withTempCheckpoint(async (checkpointPath) => {
    let writerCalled = false;
    const outcome = await executeMutantWorkflow({
      runId: 'run-eq',
      mutant: makeMutant('m_eq'),
      checkpointPath,
      handlers: {
        runner: async () => ({ status: 'equivalent', reason: 'no observable diff' }),
        writer: async () => {
          writerCalled = true;
          return { ok: true };
        },
        referee: async () => ({ ok: true, runs: 3, diffClean: true }),
        githubChecks: async () => ({ status: 'pass' }),
        sonarGate: async () => ({ status: 'pass' }),
      },
    });

    assert.equal(outcome.status, 'equivalent');
    assert.equal(writerCalled, false);
    assert.equal(outcome.reason, 'no observable diff');
  }));

test('survived mutant path with AUTO_MERGE=false stops at ready_to_merge', () =>
  withTempCheckpoint(async (checkpointPath) => {
    let mergeCalled = false;
    const outcome = await executeMutantWorkflow({
      runId: 'run-survived',
      mutant: makeMutant('m_surv'),
      autoMerge: false,
      checkpointPath,
      handlers: {
        runner: async () => ({ status: 'survived' }),
        writer: async () => ({ ok: true, branch: 'saboteur/m_surv', pr: 7 }),
        referee: async () => ({ ok: true, runs: 3, diffClean: true }),
        githubChecks: async () => ({ status: 'pass' }),
        sonarGate: async () => ({ status: 'pass' }),
        mergePr: async () => {
          mergeCalled = true;
          return { merged: true };
        },
      },
    });

    assert.equal(outcome.status, 'ready_to_merge');
    assert.equal(mergeCalled, false);
    assert.equal(outcome.attempts, 1);
    assert.equal(outcome.branch, 'saboteur/m_surv');
    assert.equal(outcome.pr, 7);
  }));

test('Writer/Referee retry loop enforces max 3 attempts and escalates to needs_you', () =>
  withTempCheckpoint(async (checkpointPath) => {
    let writerCalls = 0;
    let refereeCalls = 0;
    const outcome = await executeMutantWorkflow({
      runId: 'run-retry',
      mutant: makeMutant('m_retry'),
      maxAttempts: 3,
      checkpointPath,
      handlers: {
        runner: async () => ({ status: 'survived' }),
        writer: async () => {
          writerCalls += 1;
          return { ok: true, branch: 'saboteur/m_retry', pr: 9 };
        },
        referee: async () => {
          refereeCalls += 1;
          return { ok: false, runs: 3, diffClean: false, reason: 'added .skip' };
        },
        githubChecks: async () => ({ status: 'pass' }),
        sonarGate: async () => ({ status: 'pass' }),
      },
    });

    assert.equal(writerCalls, 3);
    assert.equal(refereeCalls, 3);
    assert.equal(outcome.status, 'needs_you');
    assert.match(outcome.reason, /added \.skip/);
  }));

test('missing SonarQube quality gate routes to needs_you and blocks merge', () =>
  withTempCheckpoint(async (checkpointPath) => {
    let mergeCalled = false;
    const outcome = await executeMutantWorkflow({
      runId: 'run-sonar',
      mutant: makeMutant('m_sonar'),
      autoMerge: true,
      checkpointPath,
      handlers: {
        runner: async () => ({ status: 'survived' }),
        writer: async () => ({ ok: true, branch: 'saboteur/m_sonar', pr: 11 }),
        referee: async () => ({ ok: true, runs: 3, diffClean: true }),
        githubChecks: async () => ({ status: 'pass' }),
        sonarGate: async () => ({ status: 'missing' }),
        mergePr: async () => {
          mergeCalled = true;
          return { merged: true };
        },
      },
    });

    assert.equal(outcome.status, 'needs_you');
    assert.equal(mergeCalled, false);
    assert.match(outcome.reason, /SonarQube quality gate not passed \(missing\)/);
  }));

test('failed GitHub checks route to needs_you and skip SonarQube gate', () =>
  withTempCheckpoint(async (checkpointPath) => {
    let sonarCalled = false;
    const outcome = await executeMutantWorkflow({
      runId: 'run-gh',
      mutant: makeMutant('m_gh'),
      autoMerge: true,
      checkpointPath,
      handlers: {
        runner: async () => ({ status: 'survived' }),
        writer: async () => ({ ok: true, branch: 'saboteur/m_gh', pr: 12 }),
        referee: async () => ({ ok: true, runs: 3, diffClean: true }),
        githubChecks: async () => ({ status: 'fail', reason: 'CI check failed' }),
        sonarGate: async () => {
          sonarCalled = true;
          return { status: 'pass' };
        },
      },
    });

    assert.equal(outcome.status, 'needs_you');
    assert.equal(sonarCalled, false);
    assert.equal(outcome.reason, 'CI check failed');
  }));

test('saveCheckpoint persists atomically and refuses incomplete payloads', () =>
  withTempCheckpoint(async (checkpointPath) => {
    await saveCheckpoint(
      { runId: 'r1', workflowId: 'wf1', stage: 'runner', mutantId: 'm1' },
      checkpointPath,
    );
    const before = readFileSync(checkpointPath, 'utf8');

    await assert.rejects(
      () => saveCheckpoint({ runId: 'r1', workflowId: '', stage: 'writer' }, checkpointPath),
      /Invalid checkpoint/,
    );
    assert.equal(readFileSync(checkpointPath, 'utf8'), before);

    const loaded = await loadCheckpoint(checkpointPath);
    assert.equal(loaded.ok, true);
    assert.equal(loaded.missing, false);
    assert.equal(loaded.checkpoint.stage, 'runner');
  }));

test('loadCheckpoint reports missing and corrupted files safely without crashing', () =>
  withTempCheckpoint(async (checkpointPath) => {
    const missing = await loadCheckpoint(checkpointPath);
    assert.equal(missing.ok, true);
    assert.equal(missing.missing, true);
    assert.equal(missing.checkpoint, null);

    writeFileSync(checkpointPath, '{corrupt json', 'utf8');
    const corrupt = await loadCheckpoint(checkpointPath);
    assert.equal(corrupt.ok, false);
    assert.equal(corrupt.corrupted, true);
    assert.match(corrupt.error, /Corrupt checkpoint JSON/);
    assert.equal(readFileSync(checkpointPath, 'utf8'), '{corrupt json');
  }));
