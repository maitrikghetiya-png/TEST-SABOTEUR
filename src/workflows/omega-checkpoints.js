import { mkdir, open, readFile, rename, rm } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { dirname, resolve } from 'node:path';

export const DEFAULT_CHECKPOINT_PATH = resolve(process.cwd(), 'state/omega-checkpoints.json');

function isValidCheckpoint(data) {
  if (!data || typeof data !== 'object' || Array.isArray(data)) return false;
  if (typeof data.runId !== 'string' || data.runId.trim() === '') return false;
  if (typeof data.workflowId !== 'string' || data.workflowId.trim() === '') return false;
  if (typeof data.stage !== 'string' || data.stage.trim() === '') return false;
  return true;
}

/**
 * Atomically saves an Omega workflow checkpoint sidecar without modifying
 * `state/progress.json`. Refuses incomplete checkpoint payloads so a valid
 * existing checkpoint is never overwritten with bad data.
 */
export async function saveCheckpoint(checkpoint, checkpointPath = DEFAULT_CHECKPOINT_PATH) {
  if (!isValidCheckpoint(checkpoint)) {
    throw new Error(
      'Invalid checkpoint: runId, workflowId, and stage must be non-empty strings',
    );
  }

  const record = {
    runId: checkpoint.runId.trim(),
    workflowId: checkpoint.workflowId.trim(),
    stage: checkpoint.stage.trim(),
    mutantId: checkpoint.mutantId ?? null,
    details: checkpoint.details && typeof checkpoint.details === 'object' ? checkpoint.details : {},
    updatedAt: checkpoint.updatedAt || new Date().toISOString(),
  };

  const dir = dirname(checkpointPath);
  const tmpPath = `${checkpointPath}.${process.pid}.tmp`;
  await mkdir(dir, { recursive: true });
  const payload = JSON.stringify(record, null, 2);

  let handle;
  try {
    handle = await open(tmpPath, 'w');
    await handle.writeFile(payload, 'utf8');
    await handle.sync();
    await handle.close();
    handle = undefined;
    await rename(tmpPath, checkpointPath);
  } catch (err) {
    if (handle) {
      await handle.close().catch(() => {});
    }
    await rm(tmpPath, { force: true }).catch(() => {});
    throw err;
  }

  return record;
}

/**
 * Loads the Omega checkpoint sidecar safely.
 * Missing or corrupted files never crash startup; corrupt files are reported
 * explicitly without being silently deleted or overwritten.
 */
export async function loadCheckpoint(checkpointPath = DEFAULT_CHECKPOINT_PATH) {
  if (!existsSync(checkpointPath)) {
    return { ok: true, missing: true, corrupted: false, checkpoint: null, error: null };
  }

  let raw;
  try {
    raw = await readFile(checkpointPath, 'utf8');
  } catch (err) {
    return {
      ok: false,
      missing: false,
      corrupted: false,
      checkpoint: null,
      error: err.message,
    };
  }

  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch (err) {
    return {
      ok: false,
      missing: false,
      corrupted: true,
      checkpoint: null,
      error: `Corrupt checkpoint JSON: ${err.message}`,
    };
  }

  if (!isValidCheckpoint(parsed)) {
    return {
      ok: false,
      missing: false,
      corrupted: true,
      checkpoint: null,
      error: 'Checkpoint is missing required fields (runId, workflowId, stage)',
    };
  }

  return { ok: true, missing: false, corrupted: false, checkpoint: parsed, error: null };
}
