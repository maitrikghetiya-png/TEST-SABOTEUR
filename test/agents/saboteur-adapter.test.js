import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createSaboteurAdapter } from '../../src/agents/saboteur-adapter.js';

describe('createSaboteurAdapter', () => {
  it('discovers JavaScript files and returns orchestrator-compatible mutants', async () => {
    const projectDir = await mkdtemp(path.join(os.tmpdir(), 'saboteur-adapter-'));

    try {
      await mkdir(path.join(projectDir, 'src', 'nested'), { recursive: true });

      await writeFile(
        path.join(projectDir, 'src', 'rules.js'),
        'export function check(a, b) { return a > b; }\n',
      );

      await writeFile(
        path.join(projectDir, 'src', 'nested', 'math.js'),
        'export function add(a, b) { return a + b; }\n',
      );

      const adapter = createSaboteurAdapter({ projectDir });
      const mutants = await adapter.generateMutants();

      assert.equal(mutants.length, 2);

      for (const mutant of mutants) {
        assert.equal(typeof mutant.id, 'string');
        assert.equal(typeof mutant.filePath, 'string');
        assert.equal(mutant.file, mutant.filePath);
        assert.equal(mutant.change, mutant.description);
        assert.equal(typeof mutant.diff, 'string');
      }

      assert.deepEqual(
        mutants.map((mutant) => mutant.filePath).sort(),
        ['src/nested/math.js', 'src/rules.js'],
      );
    } finally {
      await rm(projectDir, { recursive: true, force: true });
    }
  });

  it('rejects source directories outside the project directory', () => {
    const projectDir = path.resolve('demo');

    assert.throws(
      () => createSaboteurAdapter({
        projectDir,
        sourceDir: '../',
      }),
      {
        name: 'RangeError',
        message: 'sourceDir must remain inside projectDir.',
      },
    );
  });

  it('returns an empty array when no JavaScript source files exist', async () => {
    const projectDir = await mkdtemp(path.join(os.tmpdir(), 'saboteur-adapter-empty-'));

    try {
      await mkdir(path.join(projectDir, 'src'), { recursive: true });

      const adapter = createSaboteurAdapter({ projectDir });

      assert.deepEqual(await adapter.generateMutants(), []);
    } finally {
      await rm(projectDir, { recursive: true, force: true });
    }
  });
});
