import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';

import {
  REPORTER_AGENT_STATUS,
  createReporterAdapter,
  generate,
  mapStepToReportStatus,
  normalizeStateForReport,
} from '../../src/agents/reporter.js';

describe('reporter adapter', () => {
  it('exports adapter_ready status', () => {
    assert.equal(REPORTER_AGENT_STATUS, 'adapter_ready');
  });

  it('maps flat state steps to expected report statuses', () => {
    assert.equal(mapStepToReportStatus('caught'), 'caught');
    assert.equal(mapStepToReportStatus('ready_to_merge'), 'caught');
    assert.equal(mapStepToReportStatus('merged'), 'caught');
    assert.equal(mapStepToReportStatus('equivalent'), 'equivalent');
    assert.equal(mapStepToReportStatus('survived'), 'survived');
    assert.equal(mapStepToReportStatus('writing'), 'survived');
    assert.equal(mapStepToReportStatus('verifying'), 'survived');
    assert.equal(mapStepToReportStatus('needs_you'), 'survived');
    assert.equal(mapStepToReportStatus('queued'), 'pending');
    assert.equal(mapStepToReportStatus('testing'), 'pending');
    assert.equal(mapStepToReportStatus('something_else'), 'unknown');
  });

  it('normalizes flat progress.json state without mutating input', () => {
    const flat = {
      m1: { step: 'caught', attempts: 0 },
      m2: { step: 'equivalent', attempts: 0 },
      m3: { step: 'ready_to_merge', attempts: 1, branch: 'saboteur/m3', pr: 12 },
      m4: { step: 'needs_you', attempts: 3, reason: 'retry limit reached' },
    };

    const normalized = normalizeStateForReport(flat);
    assert.equal(normalized.status, 'completed');
    assert.equal(normalized.mutants.length, 4);
    assert.equal(normalized.tests.generated, 2);
    assert.equal(normalized.tests.accepted, 1);
    assert.equal(normalized.tests.merged, 0);
    assert.equal(normalized.needs_you.length, 1);
    assert.equal(flat.m1.step, 'caught');
  });

  it('passes through already-structured report states containing mutants', () => {
    const structured = { mutants: [{ id: 'x1', status: 'caught' }], errors: [] };
    assert.equal(normalizeStateForReport(structured), structured);
  });

  it('generates escaped HTML report from flat state and handles missing log safely', async () => {
    const tmpDir = await mkdtemp(path.join(os.tmpdir(), 'test-saboteur-reporter-adapter-'));
    try {
      const reportPath = path.join(tmpDir, 'report.html');
      const result = await generate({
        state: {
          m1: { step: 'caught', attempts: 0, filePath: 'src/a.js' },
          m2: { step: 'equivalent', attempts: 0, filePath: 'src/b.js' },
          m3: { step: 'needs_you', attempts: 3, reason: '<script>alert(1)</script>' },
        },
        logPath: path.join(tmpDir, 'missing.log'),
        reportPath,
      });

      assert.equal(result.ok, true);
      assert.equal(result.metrics.mutants.tried, 3);
      assert.equal(result.metrics.mutants.caught, 1);
      assert.equal(result.metrics.mutants.equivalent, 1);
      assert.equal(result.metrics.mutants.survived, 1);

      const html = await readFile(reportPath, 'utf8');
      assert.ok(html.includes('&lt;script&gt;alert(1)&lt;/script&gt;'));
      assert.ok(!html.includes('<script>alert(1)</script>'));
    } finally {
      await rm(tmpDir, { recursive: true, force: true });
    }
  });

  it('handles missing/null state safely with warning via createReporterAdapter', async () => {
    const tmpDir = await mkdtemp(path.join(os.tmpdir(), 'test-saboteur-reporter-empty-'));
    try {
      const reportPath = path.join(tmpDir, 'report.html');
      const adapter = createReporterAdapter({
        logPath: path.join(tmpDir, 'missing.log'),
        reportPath,
      });
      const result = await adapter.generate({ state: null });
      assert.equal(result.ok, true);
      assert.ok(result.warnings.length >= 1);
      assert.equal(result.metrics.mutants.tried, 0);
    } finally {
      await rm(tmpDir, { recursive: true, force: true });
    }
  });
});
