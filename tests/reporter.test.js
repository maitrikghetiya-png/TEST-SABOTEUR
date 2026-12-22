import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';

import {
  buildReportMetrics,
  calculateMutationScore,
  escapeHtml,
  formatScore,
  generateReport,
  readNightShiftLog,
  readProgressState,
  renderHtmlReport,
} from '../src/report.js';

describe('calculateMutationScore', () => {
  it('uses caught / (tried - equivalent) * 100', () => {
    assert.equal(calculateMutationScore({ caught: 3, tried: 5, equivalent: 1 }), 75);
    assert.equal(calculateMutationScore({ caught: 2, tried: 3, equivalent: 0 }), 66.67);
  });

  it('handles zero denominator safely without NaN or Infinity', () => {
    assert.equal(calculateMutationScore({ caught: 0, tried: 0, equivalent: 0 }), null);
    assert.equal(calculateMutationScore({ caught: 0, tried: 3, equivalent: 3 }), null);
    assert.equal(formatScore(null), 'N/A');
  });
});

describe('escapeHtml', () => {
  it('escapes HTML special characters to prevent injection', () => {
    assert.equal(
      escapeHtml(`<script>alert("x")</script> & 'y'`),
      '&lt;script&gt;alert(&quot;x&quot;)&lt;/script&gt; &amp; &#39;y&#39;'
    );
  });
});

describe('readProgressState and readNightShiftLog', () => {
  it('handles missing state and log files safely', async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), 'ts-report-missing-'));
    try {
      const progress = await readProgressState(path.join(dir, 'progress.json'));
      const log = await readNightShiftLog(path.join(dir, 'night-shift.log'));

      assert.equal(progress.ok, false);
      assert.equal(progress.missing, true);
      assert.equal(log.ok, false);
      assert.equal(log.missing, true);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it('handles invalid JSON in progress.json safely', async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), 'ts-report-invalid-'));
    const progressPath = path.join(dir, 'progress.json');
    try {
      await writeFile(progressPath, '{ broken json', 'utf8');
      const progress = await readProgressState(progressPath);
      assert.equal(progress.ok, false);
      assert.equal(progress.missing, false);
      assert.match(progress.error, /Invalid JSON/);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});

describe('buildReportMetrics', () => {
  it('computes before-and-after scores over the same mutant set and isolates equivalents', () => {
    const progressResult = {
      ok: true,
      missing: false,
      error: null,
      data: {
        runId: 'night-01',
        status: 'completed',
        mutants: [
          {
            id: 'M-1',
            filePath: 'src/a.js',
            beforeStatus: 'caught',
            status: 'caught',
            description: 'Already caught',
          },
          {
            id: 'M-2',
            filePath: 'src/a.js',
            beforeStatus: 'survived',
            status: 'caught',
            testFile: 'tests/a.mutant.test.js',
            description: 'Killed by generated test',
          },
          {
            id: 'M-3',
            filePath: 'src/b.js',
            beforeStatus: 'survived',
            status: 'survived',
            description: 'Still surviving',
          },
          {
            id: 'M-4',
            filePath: 'src/c.js',
            status: 'equivalent',
            equivalent: true,
            description: 'Semantically identical',
          },
        ],
        tests: { generated: 2, accepted: 1, merged: 1 },
        needs_you: ['Review surviving mutant M-3'],
        errors: [{ timestamp: '2026-12-22T01:00:00Z', message: 'Sonar timeout' }],
        restarts: 1,
      },
    };

    const logResult = {
      ok: true,
      missing: false,
      error: null,
      rawLineCount: 2,
      errors: [{ timestamp: '2026-12-22T02:00:00Z', message: 'tirion exit 1', source: 'night-shift.log' }],
      restarts: [{ timestamp: '2026-12-22T02:05:00Z', message: 'Process restarted after crash', source: 'night-shift.log' }],
    };

    const metrics = buildReportMetrics({ progressResult, logResult, generatedAt: '2026-12-22T03:00:00Z' });

    assert.equal(metrics.mutants.tried, 4);
    assert.equal(metrics.mutants.caught, 2);
    assert.equal(metrics.mutants.survived, 1);
    assert.equal(metrics.mutants.equivalent, 1);
    // Denominator is 4 - 1 = 3 for BOTH before and after
    assert.equal(metrics.mutationScore.before, 33.33);
    assert.equal(metrics.mutationScore.after, 66.67);
    assert.equal(metrics.mutationScore.delta, 33.34);
    assert.deepEqual(metrics.tests, { generated: 2, accepted: 1, merged: 1 });
    assert.equal(metrics.needsYou.length, 1);
    assert.equal(metrics.errors.length, 2);
    assert.equal(metrics.restarts.count, 1);
  });

  it('handles empty state with zero mutants and no hardcoded statistics', () => {
    const metrics = buildReportMetrics({
      progressResult: { ok: true, missing: false, error: null, data: {} },
      logResult: { ok: true, missing: false, error: null, rawLineCount: 0, errors: [], restarts: [] },
      generatedAt: '2026-12-22T03:00:00Z',
    });

    assert.equal(metrics.mutants.tried, 0);
    assert.equal(metrics.mutants.caught, 0);
    assert.equal(metrics.mutants.survived, 0);
    assert.equal(metrics.mutants.equivalent, 0);
    assert.equal(metrics.mutationScore.before, null);
    assert.equal(metrics.mutationScore.after, null);
    assert.equal(metrics.mutationScore.afterDisplay, 'N/A');
    assert.deepEqual(metrics.tests, { generated: 0, accepted: 0, merged: 0 });
  });
});

describe('renderHtmlReport and generateReport', () => {
  it('generates runs/report.html with escaped content and real metrics', async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), 'ts-report-gen-'));
    const progressPath = path.join(dir, 'state', 'progress.json');
    const logPath = path.join(dir, 'runs', 'night-shift.log');
    const reportPath = path.join(dir, 'runs', 'report.html');

    try {
      await writeFile(path.join(dir, 'dummy'), ''); // ensure dir exists
      const { mkdir } = await import('node:fs/promises');
      await mkdir(path.dirname(progressPath), { recursive: true });
      await mkdir(path.dirname(logPath), { recursive: true });

      await writeFile(
        progressPath,
        JSON.stringify({
          runId: 'run-<xss>',
          status: 'running',
          mutants: [
            {
              id: 'M-<b>1</b>',
              filePath: 'src/calc.js',
              beforeStatus: 'survived',
              status: 'caught',
              description: '<script>alert(1)</script>',
            },
          ],
          tests: { generated: 1, accepted: 1, merged: 0 },
          needs_you: ['Check <img> tag'],
        }),
        'utf8'
      );

      await writeFile(
        logPath,
        [
          JSON.stringify({ timestamp: '2026-12-22T01:00:00Z', level: 'error', message: 'ERR <boom>' }),
          '2026-12-22T01:05:00Z INFO Worker restarted cleanly',
        ].join('\n'),
        'utf8'
      );

      const res = await generateReport({
        progressPath,
        logPath,
        reportPath,
        generatedAt: '2026-12-22T04:00:00Z',
      });

      assert.equal(res.ok, true);
      assert.equal(res.reportPath, reportPath);
      assert.equal(res.metrics.mutationScore.before, 0);
      assert.equal(res.metrics.mutationScore.after, 100);
      assert.equal(res.metrics.restarts.count, 1);

      const html = await readFile(reportPath, 'utf8');
      assert.match(html, /run-&lt;xss&gt;/);
      assert.match(html, /&lt;script&gt;alert\(1\)&lt;\/script&gt;/);
      assert.match(html, /ERR &lt;boom&gt;/);
      assert.match(html, /Check &lt;img&gt; tag/);
      assert.doesNotMatch(html, /<script>alert\(1\)<\/script>/);
      assert.match(html, /100\.00%/);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it('still writes a safe HTML report with warnings when source files are missing', async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), 'ts-report-fallback-'));
    const reportPath = path.join(dir, 'runs', 'report.html');
    try {
      const res = await generateReport({
        progressPath: path.join(dir, 'state', 'progress.json'),
        logPath: path.join(dir, 'runs', 'night-shift.log'),
        reportPath,
      });

      assert.equal(res.ok, true);
      assert.equal(res.warnings.length, 2);
      const html = await readFile(reportPath, 'utf8');
      assert.match(html, /Data warnings:/);
      assert.match(html, /N\/A/);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it('renderHtmlReport handles empty metrics cleanly', () => {
    const metrics = buildReportMetrics({
      progressResult: { ok: false, missing: true, data: null, error: 'Missing state' },
      logResult: { ok: false, missing: true, entries: [], errors: [], restarts: [], rawLineCount: 0, error: null },
    });
    const html = renderHtmlReport(metrics);
    assert.match(html, /No mutant records found in persisted state\./);
    assert.match(html, /No needs-you items recorded\./);
    assert.match(html, /No errors recorded\./);
  });
});
