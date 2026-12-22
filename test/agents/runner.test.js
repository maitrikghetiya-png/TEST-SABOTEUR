import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { runSaboteur } from '../../src/agents/saboteur.js';
import { runRunner } from '../../src/agents/runner.js';

async function createFixture({ source, testCode }) {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'test-saboteur-agent-fixture-'));
  await mkdir(path.join(dir, 'src'), { recursive: true });
  await mkdir(path.join(dir, 'test'), { recursive: true });
  await writeFile(path.join(dir, 'package.json'), JSON.stringify({ type: 'module' }), 'utf8');
  await writeFile(path.join(dir, 'src', 'app.js'), source, 'utf8');
  await writeFile(path.join(dir, 'test', 'app.test.js'), testCode, 'utf8');
  return dir;
}

describe('runRunner', () => {
  it('executes a batch of mutants using runMutant and preserves result structure', async () => {
    const source = 'export function addAndCheck(a, b) { return (a + b) > 10; }\n';
    const testCode = [
      "import test from 'node:test';",
      "import assert from 'node:assert/strict';",
      "import { addAndCheck } from '../src/app.js';",
      "test('sum > 10', () => { assert.equal(addAndCheck(8, 5), true); });",
      '',
    ].join('\n');

    const fixtureDir = await createFixture({ source, testCode });
    try {
      const mutants = runSaboteur({ source, filePath: 'src/app.js' });
      assert.equal(mutants.length, 2);

      const streamed = [];
      const results = await runRunner({
        mutants,
        projectDir: fixtureDir,
        timeoutMs: 5000,
        onResult: (res) => streamed.push(res.mutantId),
      });

      assert.equal(results.length, 2);
      assert.deepEqual(
        results.map((r) => r.mutantId),
        mutants.map((m) => m.id)
      );
      assert.deepEqual(streamed, mutants.map((m) => m.id));

      // First mutant (`+` -> `-`) should be caught; second (`>` -> `>=`) should survive.
      assert.equal(results[0].status, 'caught');
      assert.equal(results[0].reason, null);
      assert.equal(results[1].status, 'survived');
      assert.equal(results[1].reason, null);

      for (const result of results) {
        assert.equal(typeof result.mutantId, 'string');
        assert.equal(typeof result.filePath, 'string');
        assert.equal(typeof result.durationMs, 'number');
        assert.equal(typeof result.stdout, 'string');
        assert.equal(typeof result.stderr, 'string');
        assert.ok(Number.isFinite(Date.parse(result.timestamp)));
        assert.equal(result.tempDirCleaned, true);
      }
    } finally {
      await rm(fixtureDir, { recursive: true, force: true });
    }
  });

  it('does not execute duplicate mutant IDs or previously completed IDs', async () => {
    const executed = [];
    const mockRun = async (mutant, options) => {
      executed.push({ id: mutant.id, timeoutMs: options.timeoutMs });
      return {
        mutantId: mutant.id,
        filePath: mutant.filePath,
        status: 'survived',
        reason: null,
        exitCode: 0,
        signal: null,
        durationMs: 1,
        stdout: '',
        stderr: '',
        timestamp: new Date().toISOString(),
        tempDirCleaned: true,
      };
    };

    const m1 = { id: 'm_1', filePath: 'src/a.js' };
    const m2 = { id: 'm_2', filePath: 'src/a.js' };
    const m3 = { id: 'm_3', filePath: 'src/a.js' };

    const results = await runRunner(
      {
        mutants: [m1, m2, m1, m3, m2],
        completedIds: ['m_2'],
        timeoutMs: 2500,
      },
      { runMutantImpl: mockRun }
    );

    assert.deepEqual(executed, [
      { id: 'm_1', timeoutMs: 2500 },
      { id: 'm_3', timeoutMs: 2500 },
    ]);
    assert.deepEqual(
      results.map((r) => r.mutantId),
      ['m_1', 'm_3']
    );
  });

  it('handles individual mutant execution failures without losing other results', async () => {
    const mockRun = async (mutant) => {
      if (mutant.id === 'm_bad') {
        throw new Error('simulated runner crash');
      }
      return {
        mutantId: mutant.id,
        filePath: mutant.filePath,
        status: 'caught',
        reason: null,
        exitCode: 1,
        signal: null,
        durationMs: 5,
        stdout: 'AssertionError',
        stderr: '',
        timestamp: new Date().toISOString(),
        tempDirCleaned: true,
      };
    };

    const results = await runRunner(
      {
        mutants: [
          { id: 'm_1', filePath: 'src/a.js' },
          { id: 'm_bad', filePath: 'src/a.js' },
          { id: 'm_2', filePath: 'src/a.js' },
        ],
      },
      { runMutantImpl: mockRun }
    );

    assert.equal(results.length, 3);
    assert.equal(results[0].status, 'caught');
    assert.equal(results[1].mutantId, 'm_bad');
    assert.equal(results[1].filePath, 'src/a.js');
    assert.equal(results[1].status, 'invalid');
    assert.equal(results[1].reason, 'runtime');
    assert.equal(results[1].exitCode, null);
    assert.equal(results[1].signal, null);
    assert.equal(typeof results[1].durationMs, 'number');
    assert.equal(typeof results[1].stdout, 'string');
    assert.match(results[1].stderr, /simulated runner crash/);
    assert.ok(Number.isFinite(Date.parse(results[1].timestamp)));
    assert.equal(results[1].tempDirCleaned, false);
    assert.equal(results[2].status, 'caught');
  });

  it('continues processing remaining mutants even if onResult throws', async () => {
    const mockRun = async (mutant) => ({
      mutantId: mutant.id,
      filePath: mutant.filePath,
      status: 'survived',
      reason: null,
      exitCode: 0,
      signal: null,
      durationMs: 1,
      stdout: '',
      stderr: '',
      timestamp: new Date().toISOString(),
      tempDirCleaned: true,
    });

    const results = await runRunner(
      {
        mutants: [
          { id: 'm_1', filePath: 'src/a.js' },
          { id: 'm_2', filePath: 'src/a.js' },
        ],
        onResult: () => {
          throw new Error('callback failure');
        },
      },
      { runMutantImpl: mockRun }
    );

    assert.deepEqual(
      results.map((r) => r.mutantId),
      ['m_1', 'm_2']
    );
  });

  it('supports Set-based completedIds and continues when async onResult rejects', async () => {
    const executed = [];
    const mockRun = async (mutant) => {
      executed.push(mutant.id);
      return {
        mutantId: mutant.id,
        filePath: mutant.filePath,
        status: 'survived',
        reason: null,
        exitCode: 0,
        signal: null,
        durationMs: 1,
        stdout: '',
        stderr: '',
        timestamp: new Date().toISOString(),
        tempDirCleaned: true,
      };
    };

    const results = await runRunner(
      {
        mutants: [
          { id: 'm_1', filePath: 'src/a.js' },
          { id: 'm_2', filePath: 'src/a.js' },
          { id: 'm_3', filePath: 'src/a.js' },
        ],
        completedIds: new Set(['m_2']),
        onResult: async () => {
          throw new Error('async observer failure');
        },
      },
      { runMutantImpl: mockRun }
    );

    assert.deepEqual(executed, ['m_1', 'm_3']);
    assert.deepEqual(
      results.map((r) => r.mutantId),
      ['m_1', 'm_3']
    );
  });

  it('returns an empty array for an empty mutant queue', async () => {
    const results = await runRunner({ mutants: [] });
    assert.deepEqual(results, []);
  });

  it('validates inputs clearly', async () => {
    await assert.rejects(() => runRunner(null), TypeError);
    await assert.rejects(() => runRunner({ mutants: 'not-an-array' }), TypeError);
    await assert.rejects(() => runRunner({ mutants: [], completedIds: 123 }), TypeError);
    await assert.rejects(() => runRunner({ mutants: [], completedIds: 'm_123' }), TypeError);
    await assert.rejects(() => runRunner({ mutants: [], onResult: 'nope' }), TypeError);
    await assert.rejects(() => runRunner({ mutants: [], timeoutMs: -1 }), RangeError);
  });
});
