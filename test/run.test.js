import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readdir, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { generateMutants } from '../src/mutate.js';
import { classifyFailure, runMutant } from '../src/run.js';

async function createFixture({ source, testCode }) {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'test-saboteur-fixture-'));
  await mkdir(path.join(dir, 'src'), { recursive: true });
  await mkdir(path.join(dir, 'test'), { recursive: true });
  await writeFile(path.join(dir, 'package.json'), JSON.stringify({ type: 'module' }), 'utf8');
  await writeFile(path.join(dir, 'src', 'app.js'), source, 'utf8');
  await writeFile(path.join(dir, 'test', 'app.test.js'), testCode, 'utf8');
  return dir;
}

async function createTempRoot() {
  return mkdtemp(path.join(os.tmpdir(), 'test-saboteur-root-'));
}

async function listRunnerTempDirs(tempRoot) {
  const entries = await readdir(tempRoot);
  return entries.filter((name) => name.startsWith('test-saboteur-run-'));
}

describe('classifyFailure', () => {
  it('classifies timeouts as invalid with reason timeout', () => {
    assert.deepEqual(classifyFailure('', '', true), { status: 'invalid', reason: 'timeout' });
  });

  it('classifies module/import errors as invalid with reason import', () => {
    assert.deepEqual(
      classifyFailure('', "Error [ERR_MODULE_NOT_FOUND]: Cannot find module '/tmp/x.js'", false),
      { status: 'invalid', reason: 'import' }
    );
    assert.deepEqual(
      classifyFailure('', "SyntaxError: The requested module './a.js' does not provide an export named 'foo'", false),
      { status: 'invalid', reason: 'import' }
    );
  });

  it('classifies syntax errors as invalid with reason syntax', () => {
    assert.deepEqual(classifyFailure('', 'SyntaxError: Unexpected token }', false), {
      status: 'invalid',
      reason: 'syntax',
    });
  });

  it('classifies runtime errors as invalid with reason runtime', () => {
    assert.deepEqual(classifyFailure('', 'TypeError: x is not a function', false), {
      status: 'invalid',
      reason: 'runtime',
    });
  });

  it('classifies genuine assertion failures as caught', () => {
    assert.deepEqual(
      classifyFailure('AssertionError [ERR_ASSERTION]: Expected values to be strictly equal:', '', false),
      { status: 'caught', reason: null }
    );
  });

  it('classifies AssertionError mentioning TypeError as caught', () => {
    const tap = [
      'test at test/app.test.js:5:1',
      '✖ throws on bad input (1.0ms)',
      '  AssertionError [ERR_ASSERTION]: Missing expected exception (TypeError: expected failure).',
      '  + actual - expected',
      "  - 'TypeError: expected failure'",
      "  + 'RangeError: actual failure'",
    ].join('\n');
    assert.deepEqual(classifyFailure(tap, '', false), { status: 'caught', reason: null });
  });

  it('classifies mixed AssertionError and genuine runtime TypeError as invalid/runtime', () => {
    const tap = [
      'test at test/app.test.js:5:1',
      '✖ assertion test (1.0ms)',
      '  AssertionError [ERR_ASSERTION]: Expected 1 to equal 2',
      'test at test/app.test.js:9:1',
      '✖ crashing test (1.0ms)',
      '  TypeError: foo is not a function',
    ].join('\n');
    assert.deepEqual(classifyFailure(tap, '', false), { status: 'invalid', reason: 'runtime' });
  });

  it('classifies uncaught TypeError on stderr as invalid/runtime even when stdout ends in AssertionError', () => {
    const stdout = [
      'test at test/app.test.js:5:1',
      '✖ assertion test (1.0ms)',
      '  AssertionError [ERR_ASSERTION]: Expected 1 to equal 2',
    ].join('\n');
    const stderr = 'TypeError: boom\n    at file:///tmp/test/app.js:1:1';
    assert.deepEqual(classifyFailure(stdout, stderr, false), { status: 'invalid', reason: 'runtime' });
  });
});

describe('runMutant', () => {
  it('reports survived when all tests pass and cleans up temp directory without modifying source', async () => {
    const source = 'export function isAdult(age) { return age > 18; }\n';
    const testCode = [
      "import test from 'node:test';",
      "import assert from 'node:assert/strict';",
      "import { isAdult } from '../src/app.js';",
      "test('adult', () => { assert.equal(isAdult(25), true); });",
      '',
    ].join('\n');

    const fixtureDir = await createFixture({ source, testCode });
    const tempRoot = await createTempRoot();
    try {
      const [mutant] = generateMutants(source, { filePath: 'src/app.js' });
      const result = await runMutant(mutant, { projectDir: fixtureDir, tempRoot });

      assert.equal(result.mutantId, mutant.id);
      assert.equal(result.filePath, 'src/app.js');
      assert.equal(result.status, 'survived');
      assert.equal(result.reason, null);
      assert.equal(result.exitCode, 0);
      assert.equal(typeof result.durationMs, 'number');
      assert.ok(result.durationMs >= 0);
      assert.equal(typeof result.stdout, 'string');
      assert.equal(typeof result.stderr, 'string');
      assert.ok(Number.isFinite(Date.parse(result.timestamp)));
      assert.equal(result.tempDirCleaned, true);

      // Original source is untouched.
      assert.equal(await readFile(path.join(fixtureDir, 'src', 'app.js'), 'utf8'), source);

      // No leftover runner temp directories in this test's isolated root.
      assert.deepEqual(await listRunnerTempDirs(tempRoot), []);
    } finally {
      await rm(tempRoot, { recursive: true, force: true });
      await rm(fixtureDir, { recursive: true, force: true });
    }
  });

  it('reports caught when a genuine assertion fails', async () => {
    const source = 'export function add(a, b) { return a + b; }\n';
    const testCode = [
      "import test from 'node:test';",
      "import assert from 'node:assert/strict';",
      "import { add } from '../src/app.js';",
      "test('adds numbers', () => { assert.equal(add(2, 3), 5); });",
      '',
    ].join('\n');

    const fixtureDir = await createFixture({ source, testCode });
    try {
      const [mutant] = generateMutants(source, { filePath: 'src/app.js' });
      const result = await runMutant(mutant, { projectDir: fixtureDir });

      assert.equal(result.status, 'caught');
      assert.equal(result.reason, null);
      assert.notEqual(result.exitCode, 0);
      assert.match(`${result.stdout}\n${result.stderr}`, /AssertionError|ERR_ASSERTION/);
      assert.equal(await readFile(path.join(fixtureDir, 'src', 'app.js'), 'utf8'), source);
    } finally {
      await rm(fixtureDir, { recursive: true, force: true });
    }
  });

  it('classifies syntax errors as invalid/syntax and cleans up temp directory', async () => {
    const source = 'export function add(a, b) { return a + b; }\n';
    const testCode = [
      "import test from 'node:test';",
      "import '../src/app.js';",
      "test('loads', () => {});",
      '',
    ].join('\n');

    const fixtureDir = await createFixture({ source, testCode });
    const tempRoot = await createTempRoot();
    try {
      const [base] = generateMutants(source, { filePath: 'src/app.js' });
      const badSyntaxMutant = { ...base, replacementOperator: '+++---' };
      const result = await runMutant(badSyntaxMutant, { projectDir: fixtureDir, tempRoot });

      assert.equal(result.status, 'invalid');
      assert.equal(result.reason, 'syntax');
      assert.notEqual(result.exitCode, 0);
      assert.deepEqual(await listRunnerTempDirs(tempRoot), []);
    } finally {
      await rm(tempRoot, { recursive: true, force: true });
      await rm(fixtureDir, { recursive: true, force: true });
    }
  });

  it('classifies import errors as invalid/import', async () => {
    const source = 'export function add(a, b) { return a + b; }\n';
    const testCode = [
      "import test from 'node:test';",
      "import '../src/does-not-exist.js';",
      "test('loads', () => {});",
      '',
    ].join('\n');

    const fixtureDir = await createFixture({ source, testCode });
    try {
      const [mutant] = generateMutants(source, { filePath: 'src/app.js' });
      const result = await runMutant(mutant, { projectDir: fixtureDir });

      assert.equal(result.status, 'invalid');
      assert.equal(result.reason, 'import');
    } finally {
      await rm(fixtureDir, { recursive: true, force: true });
    }
  });

  it('classifies runtime errors as invalid/runtime', async () => {
    const source = 'export function check(x) { if (x < 0) { throw new RangeError("neg"); } return x; }\n';
    const testCode = [
      "import test from 'node:test';",
      "import assert from 'node:assert/strict';",
      "import { check } from '../src/app.js';",
      "test('zero is allowed', () => { assert.equal(check(0), 0); });",
      '',
    ].join('\n');

    const fixtureDir = await createFixture({ source, testCode });
    try {
      const [mutant] = generateMutants(source, { filePath: 'src/app.js' });
      const result = await runMutant(mutant, { projectDir: fixtureDir });

      assert.equal(result.status, 'invalid');
      assert.equal(result.reason, 'runtime');
      assert.match(`${result.stdout}\n${result.stderr}`, /RangeError/);
    } finally {
      await rm(fixtureDir, { recursive: true, force: true });
    }
  });

  it('classifies timeouts as invalid/timeout and cleans up temp directory', async () => {
    const source = 'export function add(a, b) { return a + b; }\n';
    const testCode = [
      "import test from 'node:test';",
      "test('hangs', async () => { await new Promise((r) => setTimeout(r, 5000)); });",
      '',
    ].join('\n');

    const fixtureDir = await createFixture({ source, testCode });
    const tempRoot = await createTempRoot();
    try {
      const [mutant] = generateMutants(source, { filePath: 'src/app.js' });
      const result = await runMutant(mutant, { projectDir: fixtureDir, timeoutMs: 250, tempRoot });

      assert.equal(result.status, 'invalid');
      assert.equal(result.reason, 'timeout');
      assert.ok(result.durationMs < 3000);
      assert.deepEqual(await listRunnerTempDirs(tempRoot), []);
    } finally {
      await rm(tempRoot, { recursive: true, force: true });
      await rm(fixtureDir, { recursive: true, force: true });
    }
  });

  it('rejects invalid mutant inputs and path traversal attempts', async () => {
    await assert.rejects(() => runMutant(null), TypeError);
    await assert.rejects(() => runMutant({ id: '', filePath: 'src/a.js', start: 0, end: 1, originalOperator: '+', replacementOperator: '-' }), TypeError);
    await assert.rejects(
      () => runMutant({ id: 'm_1', filePath: '../secret.js', start: 0, end: 1, originalOperator: '+', replacementOperator: '-' }),
      /path traversal/i
    );
    await assert.rejects(
      () => runMutant({ id: 'm_2', filePath: '/etc/passwd', start: 0, end: 1, originalOperator: '+', replacementOperator: '-' }),
      /must be relative/i
    );
    await assert.rejects(
      () => runMutant({ id: 'm_3', filePath: '..\\secret.js', start: 0, end: 1, originalOperator: '+', replacementOperator: '-' }),
      /path traversal/i
    );
    await assert.rejects(
      () => runMutant({ id: 'm_4', filePath: 'src/../../secret.js', start: 0, end: 1, originalOperator: '+', replacementOperator: '-' }),
      /path traversal/i
    );
    await assert.rejects(
      () => runMutant({ id: 'm_5', filePath: 'src/app.js\0.txt', start: 0, end: 1, originalOperator: '+', replacementOperator: '-' }),
      /null byte/i
    );
  });

  it('rejects symlink target paths that escape the temporary directory and cleans up', async () => {
    const source = 'export function add(a, b) { return a + b; }\n';
    const fixtureDir = await createFixture({ source, testCode: "import test from 'node:test'; test('ok', () => {});\n" });
    const outsideDir = await mkdtemp(path.join(os.tmpdir(), 'test-saboteur-outside-'));
    const outsideFile = path.join(outsideDir, 'outside.js');
    const tempRoot = await createTempRoot();
    try {
      await writeFile(outsideFile, source, 'utf8');
      await symlink(outsideFile, path.join(fixtureDir, 'src', 'escape.js'));

      const [mutant] = generateMutants(source, { filePath: 'src/escape.js' });
      const result = await runMutant(mutant, { projectDir: fixtureDir, tempRoot });

      assert.equal(result.status, 'invalid');
      assert.equal(result.reason, 'runtime');
      assert.match(result.stderr, /symlink/i);
      assert.equal(result.tempDirCleaned, true);
      assert.equal(await readFile(outsideFile, 'utf8'), source);
      assert.deepEqual(await listRunnerTempDirs(tempRoot), []);
    } finally {
      await rm(tempRoot, { recursive: true, force: true });
      await rm(outsideDir, { recursive: true, force: true });
      await rm(fixtureDir, { recursive: true, force: true });
    }
  });

  it('handles missing target files and cleans up temp directory', async () => {
    const source = 'export function add(a, b) { return a + b; }\n';
    const fixtureDir = await createFixture({ source, testCode: "import test from 'node:test'; test('ok', () => {});\n" });
    const tempRoot = await createTempRoot();
    try {
      const [mutant] = generateMutants(source, { filePath: 'src/missing.js' });
      const result = await runMutant(mutant, { projectDir: fixtureDir, tempRoot });

      assert.equal(result.status, 'invalid');
      assert.equal(result.reason, 'runtime');
      assert.equal(result.tempDirCleaned, true);
      assert.match(result.stderr, /ENOENT/);
      assert.deepEqual(await listRunnerTempDirs(tempRoot), []);
    } finally {
      await rm(tempRoot, { recursive: true, force: true });
      await rm(fixtureDir, { recursive: true, force: true });
    }
  });

  it('cleans up temp directory after mutation drift errors', async () => {
    const original = 'export function add(a, b) { return a + b; }\n';
    const drifted = 'export function add(a, b) { return a - b; }\n';
    const fixtureDir = await createFixture({ source: drifted, testCode: "import test from 'node:test'; test('ok', () => {});\n" });
    const tempRoot = await createTempRoot();
    try {
      const [mutant] = generateMutants(original, { filePath: 'src/app.js' });
      const result = await runMutant(mutant, { projectDir: fixtureDir, tempRoot });

      assert.equal(result.status, 'invalid');
      assert.equal(result.reason, 'runtime');
      assert.equal(result.tempDirCleaned, true);
      assert.match(result.stderr, /operator mismatch/i);
      assert.deepEqual(await listRunnerTempDirs(tempRoot), []);
    } finally {
      await rm(tempRoot, { recursive: true, force: true });
      await rm(fixtureDir, { recursive: true, force: true });
    }
  });
});
