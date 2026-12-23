import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';

import {
  createDefaultSonarGateHandler,
  normalizeSonarGateResult,
  runOrchestrator,
} from '../../src/orchestrator.js';

function makeConfig(overrides = {}) {
  return {
    autoMerge: false,
    maxRetries: 2,
    omegaEnabled: false,
    makeWebhookUrl: '',
    runnerTimeoutMs: 5_000,
    writerTimeoutMs: 10_000,
    sonarqubeTimeoutMs: 5_000,
    sonarqube: {
      hostUrl: 'https://sonarcloud.io',
      projectKey: 'org_repo',
      token: 'super-secret-sonar-token',
    },
    ...overrides,
  };
}

describe('Phase 3E SonarQube gate handler', () => {
  it('1. returns pass only when SonarQube returns OK and passed=true', async () => {
    const handler = createDefaultSonarGateHandler({
      config: makeConfig(),
      fetchImpl: async () => ({
        ok: true,
        status: 200,
        json: async () => ({ projectStatus: { status: 'OK' } }),
      }),
    });

    const result = await handler({ pr: 12 });
    assert.equal(result.status, 'pass');
    assert.equal(result.reason, null);
  });

  it('2. returns fail when SonarQube returns ERROR or WARN', async () => {
    for (const apiStatus of ['ERROR', 'WARN']) {
      const handler = createDefaultSonarGateHandler({
        config: makeConfig(),
        fetchImpl: async () => ({
          ok: true,
          status: 200,
          json: async () => ({ projectStatus: { status: apiStatus } }),
        }),
      });
      const result = await handler({ pr: 12 });
      assert.equal(result.status, 'fail');
      assert.equal(result.rawStatus, apiStatus);
    }
  });

  it('3. handles pending status with bounded polling limit', async () => {
    let calls = 0;
    const handler = createDefaultSonarGateHandler({
      config: makeConfig(),
      maxAttempts: 2,
      pollIntervalMs: 1,
      sleepImpl: async () => {},
      fetchImpl: async () => {
        calls += 1;
        return {
          ok: true,
          status: 200,
          json: async () => ({ projectStatus: { status: 'PENDING' } }),
        };
      },
    });

    const result = await handler({ pr: 12 });
    assert.equal(calls, 2);
    assert.equal(result.status, 'pending');
  });

  it('3b. returns pass when pending resolves within polling limit', async () => {
    let calls = 0;
    const handler = createDefaultSonarGateHandler({
      config: makeConfig(),
      maxAttempts: 3,
      pollIntervalMs: 1,
      sleepImpl: async () => {},
      fetchImpl: async () => {
        calls += 1;
        return {
          ok: true,
          status: 200,
          json: async () => ({ projectStatus: { status: calls < 2 ? 'PENDING' : 'OK' } }),
        };
      },
    });

    const result = await handler({ pr: 12 });
    assert.equal(calls, 2);
    assert.equal(result.status, 'pass');
  });

  it('4. returns missing when configuration or PR number is missing without calling fetch', async () => {
    let fetchCalled = false;
    const noConfigHandler = createDefaultSonarGateHandler({
      config: makeConfig({ sonarqube: { hostUrl: 'https://sonarcloud.io', projectKey: '', token: '' } }),
      fetchImpl: async () => {
        fetchCalled = true;
        throw new Error('must not be called');
      },
    });
    const noConfigResult = await noConfigHandler({ pr: 12 });
    assert.equal(noConfigResult.status, 'missing');
    assert.equal(fetchCalled, false);

    const noPrHandler = createDefaultSonarGateHandler({
      config: makeConfig(),
      fetchImpl: async () => {
        fetchCalled = true;
        throw new Error('must not be called');
      },
    });
    const noPrResult = await noPrHandler({ pr: null });
    assert.equal(noPrResult.status, 'missing');
    assert.equal(fetchCalled, false);
  });

  it('5. returns missing on API/auth error and redacts token', async () => {
    const handler = createDefaultSonarGateHandler({
      config: makeConfig(),
      fetchImpl: async () => ({
        ok: false,
        status: 401,
        json: async () => ({}),
      }),
    });
    const result = await handler({ pr: 12 });
    assert.equal(result.status, 'missing');
    assert.match(result.reason, /401/);

    const redacted = normalizeSonarGateResult(
      { passed: false, status: 'ERROR', missing: true, details: 'bad token super-secret-sonar-token' },
      { secrets: ['super-secret-sonar-token'] },
    );
    assert.equal(redacted.status, 'missing');
    assert.ok(!redacted.reason.includes('super-secret-sonar-token'));
    assert.ok(redacted.reason.includes('[REDACTED]'));
  });

  it('6. returns missing on timeout/abort without hanging', async () => {
    const handler = createDefaultSonarGateHandler({
      config: makeConfig({ sonarqubeTimeoutMs: 50 }),
      timeoutMs: 50,
      fetchImpl: async () => {
        const err = new Error('The operation was aborted.');
        err.name = 'AbortError';
        throw err;
      },
    });
    const result = await handler({ pr: 12 });
    assert.equal(result.status, 'missing');
    assert.match(result.reason, /aborted|failed/i);
  });

  it('7 & 8. GitHub failure stays separate from SonarQube and missing gates block merge even if AUTO_MERGE=true', async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), 'test-saboteur-sonar-cli-'));
    try {
      let mergeCalled = false;
      let sonarCalled = false;
      const statePath = path.join(dir, 'progress.json');
      const logPath = path.join(dir, 'night-shift.log');

      const result = await runOrchestrator({
        config: makeConfig({ autoMerge: true }),
        statePath,
        logPath,
        notify: async () => ({ skipped: true }),
        githubChecks: async () => ({ status: 'fail', reason: 'GitHub CI failed' }),
        sonarGate: async () => {
          sonarCalled = true;
          return { status: 'pass' };
        },
        mergePr: async () => {
          mergeCalled = true;
          return { merged: true };
        },
        agents: {
          saboteur: { generateMutants: async () => [{ id: 'm-1', file: 'src/a.js', change: 'a' }] },
          runner: { runMutant: async () => ({ status: 'survived' }) },
          writer: { writeTest: async () => ({ ok: true, branch: 'b', pr: 1 }) },
          referee: { verify: async () => ({ ok: true, runs: 3, diffClean: true }) },
        },
      });

      assert.equal(sonarCalled, false);
      assert.equal(mergeCalled, false);
      assert.equal(result.state['m-1'].step, 'needs_you');
      assert.match(result.state['m-1'].reason, /GitHub CI failed/);

      // Now pass GitHub checks but return missing SonarQube gate
      const statePath2 = path.join(dir, 'progress2.json');
      const missingSonarHandler = createDefaultSonarGateHandler({
        config: makeConfig({ sonarqube: { hostUrl: 'https://sonarcloud.io', projectKey: '', token: '' } }),
      });

      const result2 = await runOrchestrator({
        config: makeConfig({ autoMerge: true }),
        statePath: statePath2,
        logPath,
        notify: async () => ({ skipped: true }),
        githubChecks: async () => ({ status: 'pass' }),
        sonarGate: missingSonarHandler,
        mergePr: async () => {
          mergeCalled = true;
          return { merged: true };
        },
        agents: {
          saboteur: { generateMutants: async () => [{ id: 'm-2', file: 'src/a.js', change: 'a' }] },
          runner: { runMutant: async () => ({ status: 'survived' }) },
          writer: { writeTest: async () => ({ ok: true, branch: 'b', pr: 2 }) },
          referee: { verify: async () => ({ ok: true, runs: 3, diffClean: true }) },
        },
      });

      assert.equal(mergeCalled, false);
      assert.equal(result2.state['m-2'].step, 'needs_you');
      assert.match(result2.state['m-2'].reason, /SonarQube/i);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});
