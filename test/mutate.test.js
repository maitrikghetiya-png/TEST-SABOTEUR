import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { generateMutants, applyMutant, createMutantId } from '../src/mutate.js';

describe('generateMutants', () => {
  const operatorCases = [
    { name: '> to >=', source: 'const r = a > b;', orig: '>', repl: '>=', type: 'comparison', expected: 'const r = a >= b;' },
    { name: '>= to >', source: 'const r = a >= b;', orig: '>=', repl: '>', type: 'comparison', expected: 'const r = a > b;' },
    { name: '< to <=', source: 'const r = a < b;', orig: '<', repl: '<=', type: 'comparison', expected: 'const r = a <= b;' },
    { name: '<= to <', source: 'const r = a <= b;', orig: '<=', repl: '<', type: 'comparison', expected: 'const r = a < b;' },
    { name: '+ to -', source: 'const r = a + b;', orig: '+', repl: '-', type: 'arithmetic', expected: 'const r = a - b;' },
    { name: '- to +', source: 'const r = a - b;', orig: '-', repl: '+', type: 'arithmetic', expected: 'const r = a + b;' },
    { name: '&& to ||', source: 'const r = a && b;', orig: '&&', repl: '||', type: 'logical', expected: 'const r = a || b;' },
    { name: '|| to &&', source: 'const r = a || b;', orig: '||', repl: '&&', type: 'logical', expected: 'const r = a && b;' },
  ];

  for (const tc of operatorCases) {
    it(`mutates ${tc.name}`, () => {
      const mutants = generateMutants(tc.source, { filePath: 'sample.js' });
      assert.equal(mutants.length, 1);

      const m = mutants[0];
      assert.equal(m.originalOperator, tc.orig);
      assert.equal(m.replacementOperator, tc.repl);
      assert.equal(m.mutationType, tc.type);
      assert.equal(m.filePath, 'sample.js');
      assert.equal(m.mutatedCode, tc.expected);
      assert.equal(applyMutant(tc.source, m), tc.expected);
      assert.match(m.diff, new RegExp(`^--- a/sample\\.js`, 'm'));
      assert.match(m.diff, new RegExp(`^\\+\\+\\+ b/sample\\.js`, 'm'));
      assert.ok(m.description.length > 0);
    });
  }

  it('finds multiple mutation opportunities in one file and applies only one per mutant', () => {
    const source = 'export function f(a, b, c) { return (a + b) > c && b >= 0; }';
    const mutants = generateMutants(source, { filePath: 'math.js' });

    assert.equal(mutants.length, 4);
    assert.deepEqual(
      mutants.map((m) => m.originalOperator),
      ['+', '>', '&&', '>=']
    );

    // Each mutant changes exactly one operator while preserving all others.
    assert.equal(mutants[0].mutatedCode, 'export function f(a, b, c) { return (a - b) > c && b >= 0; }');
    assert.equal(mutants[1].mutatedCode, 'export function f(a, b, c) { return (a + b) >= c && b >= 0; }');
    assert.equal(mutants[2].mutatedCode, 'export function f(a, b, c) { return (a + b) > c || b >= 0; }');
    assert.equal(mutants[3].mutatedCode, 'export function f(a, b, c) { return (a + b) > c && b > 0; }');

    // Original source string is unchanged.
    assert.equal(source, 'export function f(a, b, c) { return (a + b) > c && b >= 0; }');
  });

  it('never mutates strings, template literals, or comments containing operators', () => {
    const source = [
      '// a > b && c < d || e + f - g',
      '/* >= <= && || + - */',
      'const s1 = "a > b && c < d";',
      "const s2 = 'a + b - c || d';",
      'const s3 = `a >= b && c <= d`;',
      'const real = ((a /* > */)) /* > */ > ((b));',
    ].join('\n');

    const mutants = generateMutants(source, { filePath: 'comments.js' });
    assert.equal(mutants.length, 1);

    const m = mutants[0];
    assert.equal(m.originalOperator, '>');
    assert.equal(m.line, 6);
    assert.equal(m.mutatedCode, source.replace('((a /* > */)) /* > */ > ((b))', '((a /* > */)) /* > */ >= ((b))'));
  });

  it('ignores unsupported operators such as unary +/-, *, /, ===, and !==', () => {
    const source = 'const x = -a + +b; const y = a * b / c; const z = a === b && c !== d;';
    const mutants = generateMutants(source, { filePath: 'unsupported.js' });

    // Only the binary '+' in `-a + +b` and '&&' in `a === b && c !== d` should be mutated.
    assert.deepEqual(
      mutants.map((m) => m.originalOperator),
      ['+', '&&']
    );
  });

  it('generates deterministic, unique mutant IDs across repeated runs', () => {
    const source = 'const x = a + b;\nconst y = a + b;\nconst z = x > y;';
    const firstRun = generateMutants(source, { filePath: './dir\\file.js' });
    const secondRun = generateMutants(source, { filePath: 'dir/file.js' });

    assert.equal(firstRun.length, 3);
    assert.deepEqual(
      firstRun.map((m) => m.id),
      secondRun.map((m) => m.id)
    );

    const uniqueIds = new Set(firstRun.map((m) => m.id));
    assert.equal(uniqueIds.size, firstRun.length);

    // Different file paths produce different IDs for the same code.
    const otherFile = generateMutants(source, { filePath: 'other/file.js' });
    assert.notEqual(firstRun[0].id, otherFile[0].id);

    // Matches createMutantId helper directly.
    assert.equal(
      firstRun[0].id,
      createMutantId({
        filePath: firstRun[0].filePath,
        start: firstRun[0].start,
        end: firstRun[0].end,
        originalOperator: firstRun[0].originalOperator,
        replacementOperator: firstRun[0].replacementOperator,
      })
    );
  });

  it('reports accurate 1-indexed line and 0-indexed column metadata', () => {
    const source = [
      'export function check(a, b) {',
      '  if (a >= b) {',
      '    return a - b;',
      '  }',
      '  return 0;',
      '}',
    ].join('\n');

    const mutants = generateMutants(source, { filePath: 'loc.js' });
    assert.equal(mutants.length, 2);

    assert.equal(mutants[0].line, 2);
    assert.equal(mutants[0].column, 8);
    assert.equal(source.slice(mutants[0].start, mutants[0].end), '>=');

    assert.equal(mutants[1].line, 3);
    assert.equal(mutants[1].column, 13);
    assert.equal(source.slice(mutants[1].start, mutants[1].end), '-');
  });

  it('supports skipIds for restart-friendly generation and includeCode: false', () => {
    const source = 'const r = a + b > c && d;';
    const all = generateMutants(source, { filePath: 'skip.js' });
    assert.equal(all.length, 3);

    const filtered = generateMutants(source, {
      filePath: 'skip.js',
      skipIds: [all[0].id, all[2].id],
      includeCode: false,
    });

    assert.equal(filtered.length, 1);
    assert.equal(filtered[0].id, all[1].id);
    assert.equal('mutatedCode' in filtered[0], false);
  });

  it('throws a clear MutateParseError for invalid JavaScript', () => {
    assert.throws(
      () => generateMutants('export function broken( { return 1;', { filePath: 'broken.js' }),
      (error) => {
        assert.equal(error.name, 'MutateParseError');
        assert.match(error.message, /broken\.js/);
        return true;
      }
    );
  });

  it('rejects non-string source input', () => {
    assert.throws(() => generateMutants(null), TypeError);
  });

  it('returns an empty list for empty and whitespace-only source', () => {
    assert.deepEqual(generateMutants('', { filePath: 'empty.js' }), []);
    assert.deepEqual(generateMutants('   \n\t\r\n  ', { filePath: 'blank.js' }), []);
  });

  it('handles chained arithmetic and logical operators without overlap', () => {
    const source = 'const r = a + b + c - d;\nconst ok = a && b && c || d;';
    const mutants = generateMutants(source, { filePath: 'chained.js' });

    assert.deepEqual(
      mutants.map((m) => m.originalOperator),
      ['+', '+', '-', '&&', '&&', '||']
    );
    assert.equal(new Set(mutants.map((m) => m.id)).size, mutants.length);
  });

  it('reports exact line and column for multi-line operators', () => {
    const source = ['const ok = a', '  && b', '  || c;'].join('\n');
    const mutants = generateMutants(source, { filePath: 'multiline.js' });

    assert.equal(mutants.length, 2);
    assert.equal(mutants[0].line, 2);
    assert.equal(mutants[0].column, 2);
    assert.equal(mutants[1].line, 3);
    assert.equal(mutants[1].column, 2);
  });

  it('handles CRLF source without stray carriage returns in diff output', () => {
    const source = 'export function add(a, b) {\r\n  return a + b;\r\n}\r\n';
    const [mutant] = generateMutants(source, { filePath: 'crlf.js' });

    assert.equal(mutant.diff.includes('\r'), false);
    assert.equal(mutant.line, 2);
    assert.equal(source.slice(mutant.start, mutant.end), '+');
    assert.equal(applyMutant(source, mutant), 'export function add(a, b) {\r\n  return a - b;\r\n}\r\n');
  });

  it('supports script parsing mode for non-module source', () => {
    const source = 'var total = a + b; module.exports = total;';
    const mutants = generateMutants(source, { filePath: 'legacy.cjs', sourceType: 'script' });

    assert.equal(mutants.length, 1);
    assert.equal(mutants[0].originalOperator, '+');
    assert.equal(mutants[0].mutatedCode, 'var total = a - b; module.exports = total;');
  });

  it('produces valid mutants for the demo rules file without leaving errors', async () => {
    const source = await readFile('demo/src/rules.js', 'utf8');
    const mutants = generateMutants(source, { filePath: 'demo/src/rules.js' });

    assert.ok(mutants.length >= 10);
    const ids = new Set(mutants.map((m) => m.id));
    assert.equal(ids.size, mutants.length);

    // Every generated mutant must re-parse cleanly as valid JavaScript.
    for (const mutant of mutants) {
      assert.doesNotThrow(() => generateMutants(mutant.mutatedCode, { filePath: mutant.filePath }));
    }
  });
});

describe('applyMutant', () => {
  it('throws when the source no longer matches the mutant operator', () => {
    const original = 'const r = a > b;';
    const [mutant] = generateMutants(original, { filePath: 'drift.js' });
    const modified = 'const r = a < b;';

    assert.throws(() => applyMutant(modified, mutant), /operator mismatch/i);
  });

  it('throws for out-of-range spans or invalid inputs', () => {
    assert.throws(() => applyMutant(123, {}), TypeError);
    assert.throws(() => applyMutant('a + b', null), TypeError);
    assert.throws(
      () => applyMutant('a + b', { start: 0, end: 99, originalOperator: '+', replacementOperator: '-' }),
      RangeError
    );
  });
});
