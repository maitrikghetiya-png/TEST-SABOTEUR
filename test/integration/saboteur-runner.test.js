import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readdir, readFile, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { runSaboteur } from '../../src/agents/saboteur.js';
import { runRunner } from '../../src/agents/runner.js';

const DEMO_DIR = path.resolve('demo');
const DEMO_RULES_PATH = 'demo/src/rules.js';
const VALID_STATUSES = new Set(['caught', 'survived', 'invalid']);
const VALID_REASONS = new Set(['syntax', 'import', 'runtime', 'timeout']);

describe('end-to-end: demo -> Saboteur -> Runner', () => {
  it('generates deterministic mutants, runs them in isolation, cleans up, and skips completed IDs', async () => {
    const originalSource = await readFile(path.resolve(DEMO_RULES_PATH), 'utf8');
    const tempRoot = await mkdtemp(path.join(os.tmpdir(), 'test-saboteur-e2e-root-'));

    try {
      // 1. Generate mutants twice to verify determinism and uniqueness.
      const firstQueue = runSaboteur({ source: originalSource, filePath: DEMO_RULES_PATH });
      const secondQueue = runSaboteur({ source: originalSource, filePath: DEMO_RULES_PATH });

      assert.ok(firstQueue.length > 0, 'Expected at least one mutant in demo/src/rules.js');
      assert.deepEqual(
        firstQueue.map((m) => m.id),
        secondQueue.map((m) => m.id)
      );
      assert.equal(new Set(firstQueue.map((m) => m.id)).size, firstQueue.length);

      // 2. Run all generated mutants against the real demo project in isolated copies.
      const results = await runRunner({
        mutants: firstQueue,
        projectDir: DEMO_DIR,
        timeoutMs: 10_000,
        tempRoot,
      });

      assert.equal(results.length, firstQueue.length);
      assert.deepEqual(
        results.map((r) => r.mutantId),
        firstQueue.map((m) => m.id)
      );

      // 3. Validate result structure and classification accuracy.
      const counts = { caught: 0, survived: 0, invalid: 0 };
      for (const result of results) {
        assert.equal(typeof result.mutantId, 'string');
        assert.equal(result.filePath, DEMO_RULES_PATH);
        assert.ok(VALID_STATUSES.has(result.status), `Unexpected status: ${result.status}`);
        assert.equal(typeof result.durationMs, 'number');
        assert.ok(result.durationMs >= 0);
        assert.equal(typeof result.stdout, 'string');
        assert.equal(typeof result.stderr, 'string');
        assert.ok(Number.isFinite(Date.parse(result.timestamp)));
        assert.equal(result.tempDirCleaned, true);

        counts[result.status] += 1;

        if (result.status === 'caught') {
          assert.equal(result.reason, null);
          assert.notEqual(result.exitCode, 0);
          assert.match(`${result.stdout}\n${result.stderr}`, /AssertionError|ERR_ASSERTION/);
        } else if (result.status === 'survived') {
          assert.equal(result.reason, null);
          assert.equal(result.exitCode, 0);
        } else {
          assert.ok(VALID_REASONS.has(result.reason), `Unexpected invalid reason: ${result.reason}`);
        }
      }

      // The demo suite should catch some mutants and let others survive.
      assert.ok(counts.caught > 0, 'Expected at least one caught mutant');
      assert.ok(counts.survived > 0, 'Expected at least one surviving mutant');

      // 4. Original demo source must remain byte-for-byte unchanged.
      const afterSource = await readFile(path.resolve(DEMO_RULES_PATH), 'utf8');
      assert.equal(afterSource, originalSource);

      // 5. All temporary directories created under tempRoot must be cleaned up.
      const leftoverEntries = await readdir(tempRoot);
      assert.deepEqual(leftoverEntries, []);

      // 6. Restart-friendly: skip all completed IDs, then re-run just the final mutant.
      const completedAll = firstQueue.map((m) => m.id);
      const skippedAll = await runRunner({
        mutants: firstQueue,
        projectDir: DEMO_DIR,
        timeoutMs: 10_000,
        tempRoot,
        completedIds: completedAll,
      });
      assert.deepEqual(skippedAll, []);

      const targetMutant = firstQueue[firstQueue.length - 1];
      const completedExceptLast = completedAll.slice(0, -1);
      const resumed = await runRunner({
        mutants: firstQueue,
        projectDir: DEMO_DIR,
        timeoutMs: 10_000,
        tempRoot,
        completedIds: completedExceptLast,
      });
      assert.deepEqual(
        resumed.map((r) => r.mutantId),
        [targetMutant.id]
      );

      // Still no leftover temp directories after resumed run.
      assert.deepEqual(await readdir(tempRoot), []);
    } finally {
      await rm(tempRoot, { recursive: true, force: true });
    }
  });
});
