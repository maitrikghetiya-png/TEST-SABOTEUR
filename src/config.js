import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';

const REQUIRED_LIVE_VARS = [
  'GITHUB_TOKEN',
  'GITHUB_OWNER',
  'GITHUB_REPO',
  'SONARQUBE_TOKEN',
  'SONARQUBE_ORGANIZATION',
  'SONARQUBE_PROJECT_KEY',
];

function parseBoolean(value, fallback = false) {
  if (value === undefined || value === null || value === '') return fallback;
  const normalized = String(value).trim().toLowerCase();
  if (normalized === 'true' || normalized === '1' || normalized === 'yes') return true;
  if (normalized === 'false' || normalized === '0' || normalized === 'no') return false;
  return fallback;
}

function parsePositiveInt(value, fallback) {
  if (value === undefined || value === null || value === '') return fallback;
  const parsed = Number.parseInt(String(value), 10);
  if (!Number.isInteger(parsed) || parsed < 0) return fallback;
  return parsed;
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
  return {
    nodeEnv: env.NODE_ENV || 'development',
    autoMerge: parseBoolean(env.AUTO_MERGE, false),
    maxRetries: parsePositiveInt(env.MAX_RETRIES, 2),
    sonarqubeTimeoutMs: parsePositiveInt(env.SONARQUBE_TIMEOUT_MS, 180_000),
    runnerTimeoutMs: parsePositiveInt(env.RUNNER_TIMEOUT_MS, 30_000),
    writerTimeoutMs: parsePositiveInt(env.WRITER_TIMEOUT_MS, 600_000),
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
    tirionCommand: env.TIRION_COMMAND || 'tirion',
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
