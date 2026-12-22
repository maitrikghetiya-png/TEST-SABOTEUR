import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { loadState, saveState, updateMutant, upsertMutant } from '../../src/state.js';

function withTempState(fn) {
  const dir = mkdtempSync(join(tmpdir(), 'ts-state-test-'));
  const statePath = join(dir, 'progress.json');
  return Promise.resolve()
    .then(() => fn(statePath))
    .finally(() => rmSync(dir, { recursive: true, force: true }));
}

test('saveState and loadState persist records atomically', () =>
  withTempState(async (statePath) => {
    assert.deepEqual(await loadState(statePath), {});
    await upsertMutant(
      { id: 'src/score.js:10:>=', file: 'src/score.js', line: 2, change: '> to >=' },
      statePath,
    );
    const loaded = await loadState(statePath);
    assert.equal(loaded['src/score.js:10:>='].step, 'queued');
  }));

test('updateMutant preserves unrelated records and enforces transitions', () =>
  withTempState(async (statePath) => {
    await upsertMutant({ id: 'm1', file: 'a.js', change: '+ to -' }, statePath);
    await upsertMutant({ id: 'm2', file: 'b.js', change: '&& to ||' }, statePath);
    await updateMutant('m1', { step: 'testing' }, statePath);
    const state = await loadState(statePath);
    assert.equal(state.m1.step, 'testing');
    assert.equal(state.m2.step, 'queued');

    await assert.rejects(
      () => updateMutant('m2', { step: 'merged' }, statePath),
      /Disallowed transition/,
    );
  }));

test('saveState rejects invalid step names', () =>
  withTempState(async (statePath) => {
    await assert.rejects(
      () => saveState({ m1: { id: 'm1', step: 'magic_pass', attempts: 0 } }, statePath),
      /Invalid step/,
    );
  }));

test('loadState refuses to silently overwrite malformed JSON', () =>
  withTempState(async (statePath) => {
    writeFileSync(statePath, '{not valid json', 'utf8');
    await assert.rejects(() => loadState(statePath), /Corrupt state file/);
  }));
