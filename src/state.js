import { mkdir, open, readFile, rename, rm } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { dirname, resolve } from 'node:path';

export const DEFAULT_STATE_PATH = resolve(process.cwd(), 'state/progress.json');

export const ALLOWED_STEPS = Object.freeze([
  'queued',
  'testing',
  'caught',
  'survived',
  'equivalent',
  'writing',
  'verifying',
  'ready_to_merge',
  'merged',
  'needs_you',
]);

export const TERMINAL_STEPS = Object.freeze([
  'caught',
  'equivalent',
  'ready_to_merge',
  'merged',
  'needs_you',
]);

const ALLOWED_STEP_SET = new Set(ALLOWED_STEPS);
const TERMINAL_STEP_SET = new Set(TERMINAL_STEPS);

export const ALLOWED_TRANSITIONS = Object.freeze({
  queued: ['testing', 'needs_you'],
  testing: ['caught', 'survived', 'equivalent', 'testing', 'needs_you'],
  survived: ['writing', 'needs_you'],
  writing: ['verifying', 'writing', 'needs_you'],
  verifying: ['ready_to_merge', 'merged', 'writing', 'needs_you'],
  ready_to_merge: ['merged', 'needs_you'],
  caught: [],
  equivalent: [],
  merged: [],
  needs_you: [],
});

export function isTerminalStep(step) {
  return TERMINAL_STEP_SET.has(step);
}

export function validateMutantRecord(id, record) {
  if (!id || typeof id !== 'string') {
    throw new Error('Mutant record must have a non-empty string id');
  }
  if (!record || typeof record !== 'object' || Array.isArray(record)) {
    throw new Error(`Invalid mutant record for "${id}": expected an object`);
  }
  if (!ALLOWED_STEP_SET.has(record.step)) {
    throw new Error(
      `Invalid step "${record.step}" for mutant "${id}". Allowed: ${ALLOWED_STEPS.join(', ')}`,
    );
  }
  if (
    record.attempts !== undefined &&
    (!Number.isInteger(record.attempts) || record.attempts < 0)
  ) {
    throw new Error(`Invalid attempts "${record.attempts}" for mutant "${id}": must be >= 0 integer`);
  }
  if (
    record.pr !== undefined &&
    record.pr !== null &&
    (!Number.isInteger(record.pr) || record.pr <= 0)
  ) {
    throw new Error(`Invalid PR number "${record.pr}" for mutant "${id}": must be positive integer or null`);
  }
}

export function validateState(state) {
  if (!state || typeof state !== 'object' || Array.isArray(state)) {
    throw new Error('Invalid state format: expected a JSON object keyed by mutant id');
  }
  for (const [id, record] of Object.entries(state)) {
    validateMutantRecord(id, record);
  }
  return state;
}

export function assertTransition(mutantId, fromStep, toStep) {
  if (!ALLOWED_STEP_SET.has(toStep)) {
    throw new Error(`Invalid target step "${toStep}" for mutant "${mutantId}"`);
  }
  if (fromStep === toStep) return;
  const allowed = ALLOWED_TRANSITIONS[fromStep] || [];
  if (!allowed.includes(toStep)) {
    throw new Error(
      `Disallowed transition for "${mutantId}": ${fromStep} -> ${toStep}`,
    );
  }
}

export async function loadState(statePath = DEFAULT_STATE_PATH) {
  if (!existsSync(statePath)) return {};
  const raw = await readFile(statePath, 'utf8');
  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch (err) {
    throw new Error(`Corrupt state file at ${statePath}: ${err.message}`, { cause: err });
  }
  return validateState(parsed);
}

export async function saveState(state, statePath = DEFAULT_STATE_PATH) {
  validateState(state);
  const dir = dirname(statePath);
  const tmpPath = `${statePath}.${process.pid}.tmp`;
  await mkdir(dir, { recursive: true });
  const payload = JSON.stringify(state, null, 2);

  let handle;
  try {
    handle = await open(tmpPath, 'w');
    await handle.writeFile(payload, 'utf8');
    await handle.sync();
    await handle.close();
    handle = undefined;
    await rename(tmpPath, statePath);
  } catch (err) {
    if (handle) {
      await handle.close().catch(() => {});
    }
    await rm(tmpPath, { force: true }).catch(() => {});
    throw err;
  }
}

export async function getMutant(mutantId, statePath = DEFAULT_STATE_PATH) {
  const state = await loadState(statePath);
  return state[mutantId] ?? null;
}

export async function upsertMutant(mutant, statePath = DEFAULT_STATE_PATH) {
  if (!mutant?.id) {
    throw new Error('Cannot upsert mutant without an id');
  }
  const state = await loadState(statePath);
  if (state[mutant.id]) {
    return { state, record: state[mutant.id], created: false };
  }
  const record = {
    id: mutant.id,
    file: mutant.file || '',
    line: mutant.line ?? null,
    change: mutant.change || '',
    step: 'queued',
    attempts: 0,
    branch: null,
    pr: null,
    equivalent: false,
    reason: null,
    diagnostics: null,
    updatedAt: new Date().toISOString(),
  };
  validateMutantRecord(mutant.id, record);
  state[mutant.id] = record;
  await saveState(state, statePath);
  return { state, record, created: true };
}

export async function updateMutant(mutantId, patch, statePath = DEFAULT_STATE_PATH) {
  const state = await loadState(statePath);
  const current = state[mutantId];
  if (!current) {
    throw new Error(`Mutant "${mutantId}" not found in state`);
  }
  const nextStep = patch.step ?? current.step;
  assertTransition(mutantId, current.step, nextStep);

  const updated = {
    ...current,
    ...patch,
    id: current.id,
    step: nextStep,
    updatedAt: new Date().toISOString(),
  };
  validateMutantRecord(mutantId, updated);
  state[mutantId] = updated;
  await saveState(state, statePath);
  return { state, record: updated };
}
