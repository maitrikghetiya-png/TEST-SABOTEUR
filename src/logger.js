import { appendFile, mkdir, readFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { getSecretValues } from './config.js';

export const DEFAULT_LOG_PATH = resolve(process.cwd(), 'runs/night-shift.log');

const TOKEN_PATTERNS = [
  /Bearer\s+[A-Za-z0-9._~+/=-]+/gi,
  /gh[pousr]_[A-Za-z0-9_]{10,}/g,
  /github_pat_[A-Za-z0-9_]{10,}/g,
  /sq[pau]_[A-Za-z0-9_]{10,}/g,
  /sk-[A-Za-z0-9_-]{10,}/g,
];

export function redactSecrets(input, secretValues = getSecretValues()) {
  if (input === undefined || input === null) return '';
  let text = String(input).replaceAll(/[\r\n]+/g, ' ');
  for (const secret of secretValues) {
    text = text.replaceAll(secret, '[REDACTED]');
  }
  for (const pattern of TOKEN_PATTERNS) {
    text = text.replace(pattern, '[REDACTED]');
  }
  return text;
}

export async function logEvent(
  { actor, action, mutantId = null, result = '', reason = '' },
  { logPath = DEFAULT_LOG_PATH, secretValues = getSecretValues(), now = new Date() } = {},
) {
  const safeActor = redactSecrets(actor || 'orchestrator', secretValues);
  const safeAction = redactSecrets(action || 'EVENT', secretValues);
  const safeMutant = mutantId ? ` ${redactSecrets(mutantId, secretValues)}` : '';
  const safeResult = result ? ` ${redactSecrets(result, secretValues)}` : '';
  const safeReason = reason ? `: ${redactSecrets(reason, secretValues)}` : '';

  const line = `${now.toISOString()} ${safeActor} ${safeAction}${safeMutant}${safeResult}${safeReason}\n`;
  await mkdir(dirname(logPath), { recursive: true });
  await appendFile(logPath, line, 'utf8');
  return line;
}

export async function readRunLog(logPath = DEFAULT_LOG_PATH) {
  if (!existsSync(logPath)) return '';
  return readFile(logPath, 'utf8');
}
