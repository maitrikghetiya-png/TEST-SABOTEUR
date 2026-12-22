import { accessSync, constants, existsSync, readFileSync } from 'node:fs';
import os from 'node:os';
import path, { resolve } from 'node:path';

const REQUIRED_LIVE_VARS = [
  'GITHUB_TOKEN',
  'GITHUB_OWNER',
  'GITHUB_REPO',
  'SONARQUBE_TOKEN',
  'SONARQUBE_ORGANIZATION',
  'SONARQUBE_PROJECT_KEY',
];

export const ACCEPTED_REASONING_EFFORTS = Object.freeze([
  'off',
  'none',
  'minimal',
  'low',
  'medium',
  'high',
  'xhigh',
  'max',
  'ultra',
]);

export const ACCEPTED_PERMISSION_MODES = Object.freeze([
  'allow-and-record',
  'auto-approve-ask',
  'fail-on-ask',
]);

const REASONING_EFFORT_SET = new Set(ACCEPTED_REASONING_EFFORTS);
const PERMISSION_MODE_SET = new Set(ACCEPTED_PERMISSION_MODES);

function parseBoolean(value, fallback = false) {
  if (value === undefined || value === null || value === '') return fallback;
  const normalized = String(value).trim().toLowerCase();
  if (normalized === 'true' || normalized === '1' || normalized === 'yes') return true;
  if (normalized === 'false' || normalized === '0' || normalized === 'no') return false;
  return fallback;
}

function parseNonNegativeInt(value, fallback) {
  if (value === undefined || value === null || value === '') return fallback;
  const parsed = Number.parseInt(String(value), 10);
  if (!Number.isInteger(parsed) || parsed < 0) return fallback;
  return parsed;
}

export function parsePositiveIntStrict(name, value, fallback) {
  if (value === undefined || value === null || String(value).trim() === '') {
    return fallback;
  }
  const raw = String(value).trim();
  if (!/^\d+$/.test(raw)) {
    throw new Error(`Invalid ${name}="${raw}": must be a positive integer`);
  }
  const parsed = Number.parseInt(raw, 10);
  if (!Number.isInteger(parsed) || parsed <= 0) {
    throw new Error(`Invalid ${name}="${raw}": must be a positive integer`);
  }
  return parsed;
}

export function parseReasoningEffort(value, fallback = 'low') {
  if (value === undefined || value === null || String(value).trim() === '') {
    return fallback;
  }
  const normalized = String(value).trim().toLowerCase();
  if (!REASONING_EFFORT_SET.has(normalized)) {
    throw new Error(
      `Invalid TIRION_REASONING_EFFORT="${normalized}". Accepted: ${ACCEPTED_REASONING_EFFORTS.join(', ')}`,
    );
  }
  return normalized;
}

export function parsePermissionMode(value, fallback = 'fail-on-ask') {
  if (value === undefined || value === null || String(value).trim() === '') {
    return fallback;
  }
  const normalized = String(value).trim().toLowerCase();
  if (!PERMISSION_MODE_SET.has(normalized)) {
    throw new Error(
      `Invalid TIRION_PERMISSION_MODE="${normalized}". Accepted: ${ACCEPTED_PERMISSION_MODES.join(', ')}`,
    );
  }
  return normalized;
}

function isExecutable(filePath, accessImpl = accessSync) {
  try {
    accessImpl(filePath, constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

/**
 * Resolves the Tirion executable path.
 * Explicit paths are always honored as-is.
 * When command is bare 'tirion' and not found on PATH, safely falls back to ~/.local/bin/tirion.
 */
export function resolveTirionCommand(
  command = 'tirion',
  {
    env = process.env,
    homeDir = os.homedir(),
    existsImpl = existsSync,
    accessImpl = accessSync,
  } = {},
) {
  const trimmed = String(command ?? '').trim() || 'tirion';
  if (trimmed.includes('/') || trimmed.includes('\\')) {
    return trimmed;
  }

  const pathVar = env.PATH || '';
  for (const dir of pathVar.split(path.delimiter)) {
    if (!dir) continue;
    const candidate = path.join(dir, trimmed);
    if (existsImpl(candidate) && isExecutable(candidate, accessImpl)) {
      return candidate;
    }
  }

  if (trimmed === 'tirion' && homeDir) {
    const localCandidate = path.join(homeDir, '.local', 'bin', 'tirion');
    if (existsImpl(localCandidate) && isExecutable(localCandidate, accessImpl)) {
      return localCandidate;
    }
  }

  return trimmed;
}

/**
 * Minimal .env loader without external dependencies.
 * Existing process environment variables always take precedence.
 */
export function loadDotEnv(filePath = resolve(process.cwd(), '.env'), targetEnv = process.env) {
  if (!existsSync(filePath)) return;
  const content = readFileSync(filePath, 'utf8');
  for (const rawLine of content.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#')) continue;
    const eqIndex = line.indexOf('=');
    if (eqIndex <= 0) continue;
    const key = line.slice(0, eqIndex).trim();
    if (!key || Object.hasOwn(targetEnv, key)) continue;
    let value = line.slice(eqIndex + 1).trim();
    if (
      (value.startsWith('"') && value.endsWith('"')) ||
      (value.startsWith("'") && value.endsWith("'"))
    ) {
      value = value.slice(1, -1);
    }
    targetEnv[key] = value;
  }
}

export function loadConfig(env = process.env) {
  const tirionCommand = (env.TIRION_COMMAND || 'tirion').trim() || 'tirion';
  const tirionTimeoutSeconds = parsePositiveIntStrict('TIRION_TIMEOUT', env.TIRION_TIMEOUT, 120);
  const tirionReasoningEffort = parseReasoningEffort(env.TIRION_REASONING_EFFORT, 'low');
  const tirionPermissionMode = parsePermissionMode(env.TIRION_PERMISSION_MODE, 'fail-on-ask');

  return {
    nodeEnv: env.NODE_ENV || 'development',
    autoMerge: parseBoolean(env.AUTO_MERGE, false),
    maxRetries: parseNonNegativeInt(env.MAX_RETRIES, 2),
    sonarqubeTimeoutMs: parseNonNegativeInt(env.SONARQUBE_TIMEOUT_MS, 180_000),
    runnerTimeoutMs: parseNonNegativeInt(env.RUNNER_TIMEOUT_MS, 30_000),
    writerTimeoutMs: parseNonNegativeInt(env.WRITER_TIMEOUT_MS, 600_000),
    github: {
      token: env.GITHUB_TOKEN || '',
      owner: env.GITHUB_OWNER || '',
      repo: env.GITHUB_REPO || '',
      baseBranch: env.GITHUB_BASE_BRANCH || 'main',
    },
    sonarqube: {
      token: env.SONARQUBE_TOKEN || '',
      organization: env.SONARQUBE_ORGANIZATION || '',
      projectKey: env.SONARQUBE_PROJECT_KEY || '',
      hostUrl: env.SONARQUBE_HOST_URL || 'https://sonarcloud.io',
    },
    tirionCommand,
    tirion: {
      command: tirionCommand,
      timeoutSeconds: tirionTimeoutSeconds,
      reasoningEffort: tirionReasoningEffort,
      permissionMode: tirionPermissionMode,
      ephemeral: true,
      format: 'jsonl',
    },
    omegaEnabled: parseBoolean(env.OMEGA_ENABLED, false),
    makeWebhookUrl: (env.MAKE_WEBHOOK_URL || '').trim(),
  };
}

/**
 * Returns the names (never values) of missing required variables.
 */
export function getMissingEnvVars(env = process.env, { requireLive = true } = {}) {
  if (!requireLive) return [];
  return REQUIRED_LIVE_VARS.filter((name) => !env[name] || String(env[name]).trim() === '');
}

/**
 * Validates environment variables without ever printing secret values.
 */
export function validateEnv(env = process.env, { requireLive = true } = {}) {
  const missing = getMissingEnvVars(env, { requireLive });
  if (missing.length > 0) {
    throw new Error(`Missing required environment variables: ${missing.join(', ')}`);
  }
  return loadConfig(env);
}

/**
 * Returns a redacted list of secret values currently set in env so the logger
 * can scrub accidental echoes.
 */
export function getSecretValues(env = process.env) {
  return [env.GITHUB_TOKEN, env.SONARQUBE_TOKEN, env.MAKE_WEBHOOK_URL]
    .filter((v) => typeof v === 'string' && v.length >= 6);
}
