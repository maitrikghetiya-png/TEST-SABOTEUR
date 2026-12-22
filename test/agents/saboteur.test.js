import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { runSaboteur } from '../../src/agents/saboteur.js';

describe('runSaboteur', () => {
  it('generates structured mutants preserving the shared mutant contract', () => {
    const source = 'export function check(a, b) { return a > b && a - b < 10; }';
    const mutants = runSaboteur({ source, filePath: 'demo/src/check.js' });

    assert.equal(mutants.length, 4);
    for (const mutant of mutants) {
      assert.equal(typeof mutant.id, 'string');
      assert.ok(mutant.id.length > 0);
      assert.equal(mutant.filePath, 'demo/src/check.js');
      assert.equal(typeof mutant.diff, 'string');
      assert.ok(mutant.diff.length > 0);
      assert.equal(typeof mutant.description, 'string');
      assert.ok(mutant.description.length > 0);
    }
  });

  it('skips completed mutant IDs for restart-friendly runs', () => {
    const source = 'const r = a + b > c;';
    const all = runSaboteur({ source, filePath: 'src/math.js' });
    assert.equal(all.length, 2);

    const remaining = runSaboteur({
      source,
      filePath: 'src/math.js',
      skipIds: [all[0].id],
    });

    assert.equal(remaining.length, 1);
    assert.equal(remaining[0].id, all[1].id);
  });

  it('returns an empty queue when there are no mutation opportunities', () => {
    const mutants = runSaboteur({ source: 'export const x = 42;', filePath: 'src/const.js' });
    assert.deepEqual(mutants, []);
  });

  it('validates inputs clearly', () => {
    assert.throws(() => runSaboteur(null), TypeError);
    assert.throws(() => runSaboteur({ source: 123, filePath: 'a.js' }), TypeError);
    assert.throws(() => runSaboteur({ source: 'a + b', filePath: '' }), TypeError);
    assert.throws(() => runSaboteur({ source: 'a + b', filePath: 'a.js', skipIds: 42 }), TypeError);
    assert.throws(() => runSaboteur({ source: 'a + b', filePath: 'a.js', skipIds: 'm_123' }), TypeError);
  });
});
