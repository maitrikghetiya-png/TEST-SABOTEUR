import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createSaboteurAdapter } from '../../src/agents/saboteur-adapter.js';
import { createRunnerAdapter } from '../../src/agents/runner-adapter.js';

describe('createRunnerAdapter', () => {
  it('executes one mutant and returns the orchestrator result contract', async () => {
    const projectDir = await mkdtemp(path.join(os.tmpdir(), 'runner-adapter-'));

    try {
      await mkdir(path.join(projectDir, 'src'), { recursive: true });
      await mkdir(path.join(projectDir, 'test'), { recursive: true });

      await writeFile(
        path.join(projectDir, 'package.json'),
        JSON.stringify({ type: 'module' }),
      );

      await writeFile(
        path.join(projectDir, 'src', 'rules.js'),
        'export function check(n) { return n > 0; }\n',
      );

      await writeFile(
        path.join(projectDir, 'test', 'rules.test.js'),
        [
          "import test from 'node:test';",
          "import assert from 'node:assert/strict';",
          "import { check } from '../src/rules.js';",
          "test('positive number passes', () => assert.equal(check(1), true));",
        ].join('\n'),
      );

      const saboteur = createSaboteurAdapter({ projectDir });
      const mutants = await saboteur.generateMutants();

      assert.equal(mutants.length, 1);

      const runner = createRunnerAdapter({
        projectDir,
        timeoutMs: 5000,
      });

      const result = await runner.runMutant(mutants[0]);

      assert.equal(result.mutantId, mutants[0].id);
      assert.equal(result.status, 'survived');
      assert.equal(result.error, null);
      assert.equal(typeof result.diagnostics, 'object');
      assert.equal(result.diagnostics.reason, null);
      assert.equal(result.tempDirCleaned, true);
    } finally {
      await rm(projectDir, { recursive: true, force: true });
    }
  });
});
