import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import {
  REFEREE_AGENT_STATUS,
  createRefereeAdapter,
  translateRefereeResult,
  verify,
} from '../../src/agents/referee.js';

function makePassingCoreResult({ sonarRule } = {}) {
  return {
    verdict: sonarRule?.passed ? 'ACCEPT' : 'REJECT',
    accepted: Boolean(sonarRule?.passed),
    attempt: 1,
    maxAttempts: 3,
    retriesRemaining: 2,
    retryAllowed: !sonarRule?.passed,
    nextAction: sonarRule?.passed ? 'accept' : 'retry_writer',
    rules: {
      originalTestsPass: { passed: true, exitCode: 0, failureType: 'pass', details: 'ok' },
      mutantAssertionFailure: { passed: true, details: 'killed' },
      threeVerificationRuns: {
        passed: true,
        runs: [
          { run: 1, passed: true, failureType: 'assertion_failure' },
          { run: 2, passed: true, failureType: 'assertion_failure' },
          { run: 3, passed: true, failureType: 'assertion_failure' },
        ],
        details: '3/3',
      },
      testFilesOnly: { passed: true, changedFiles: ['tests/a.test.js'], violations: [] },
      testIntegrity: { passed: true, findings: [] },
      sonarQualityGate: sonarRule ?? {
        passed: false,
        status: 'MISSING',
        missing: true,
        details: 'SonarQube result missing',
      },
    },
    reasons: sonarRule?.passed ? [] : ['SonarQube result missing'],
    feedbackForWriter: null,
    error: null,
  };
}

describe('referee adapter', () => {
  it('exports adapter_ready status', () => {
    assert.equal(REFEREE_AGENT_STATUS, 'adapter_ready');
  });

  it('never treats missing referee result as success', () => {
    const out = translateRefereeResult(null);
    assert.equal(out.ok, false);
    assert.equal(out.runs, 0);
    assert.equal(out.diffClean, false);
    assert.equal(out.sonarGate, 'missing');
    assert.equal(out.githubChecks, 'missing');
  });

  it('keeps SonarQube distinct when enforceSonarInOk is false', () => {
    const out = translateRefereeResult(makePassingCoreResult(), { enforceSonarInOk: false });
    assert.equal(out.ok, true);
    assert.equal(out.runs, 3);
    assert.equal(out.diffClean, true);
    assert.equal(out.sonarGate, 'missing');
    assert.equal(out.githubChecks, 'missing');
    assert.equal(out.accepted, false);
  });

  it('blocks ok when enforceSonarInOk is true and SonarQube is missing', () => {
    const out = translateRefereeResult(makePassingCoreResult(), { enforceSonarInOk: true });
    assert.equal(out.ok, false);
    assert.equal(out.sonarGate, 'missing');
  });

  it('passes when all core checks and SonarQube gate pass', () => {
    const out = translateRefereeResult(
      makePassingCoreResult({ sonarRule: { passed: true, status: 'OK', missing: false } }),
      { candidate: { githubChecks: 'pass' }, enforceSonarInOk: true },
    );
    assert.equal(out.ok, true);
    assert.equal(out.accepted, true);
    assert.equal(out.runs, 3);
    assert.equal(out.diffClean, true);
    assert.equal(out.sonarGate, 'pass');
    assert.equal(out.githubChecks, 'pass');
  });

  it('rejects when fewer than 3 verification runs pass', () => {
    const raw = makePassingCoreResult({ sonarRule: { passed: true, status: 'OK', missing: false } });
    raw.rules.threeVerificationRuns.passed = false;
    raw.rules.threeVerificationRuns.runs[2].passed = false;
    const out = translateRefereeResult(raw);
    assert.equal(out.ok, false);
    assert.equal(out.runs, 2);
  });

  it('rejects when diff integrity or test-only rule fails', () => {
    const raw = makePassingCoreResult({ sonarRule: { passed: true, status: 'OK', missing: false } });
    raw.rules.testIntegrity.passed = false;
    const out = translateRefereeResult(raw);
    assert.equal(out.ok, false);
    assert.equal(out.diffClean, false);
  });

  it('verify returns structured failure on invalid input without calling external commands', async () => {
    const out = await verify(null, {});
    assert.equal(out.ok, false);
    assert.equal(out.runs, 0);
    assert.equal(out.diffClean, false);
    assert.equal(out.sonarGate, 'missing');
  });

  it('createRefereeAdapter exposes verify() matching contract', async () => {
    const adapter = createRefereeAdapter({ repoDir: '', baseRef: '' });
    assert.equal(typeof adapter.verify, 'function');
    const out = await adapter.verify({ id: 'm1' }, {});
    assert.equal(out.ok, false);
    assert.equal(out.error?.code, 'INVALID_INPUT');
  });
});
