import { test } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import {
  getMissingEnvVars,
  loadConfig,
  resolveTirionCommand,
  validateEnv,
} from '../../src/config.js';

test('configuration defaults include AUTO_MERGE=false, OMEGA_ENABLED=false, and Tirion settings', () => {
  const cfg = loadConfig({});
  assert.equal(cfg.autoMerge, false);
  assert.equal(cfg.maxRetries, 2);
  assert.equal(cfg.omegaEnabled, false);
  assert.equal(cfg.makeWebhookUrl, '');
  assert.equal(cfg.tirionCommand, 'tirion');
  assert.deepEqual(cfg.tirion, {
    command: 'tirion',
    timeoutSeconds: 120,
    reasoningEffort: 'low',
    permissionMode: 'fail-on-ask',
    ephemeral: true,
    format: 'jsonl',
  });
});

test('AUTO_MERGE parses true explicitly', () => {
  assert.equal(loadConfig({ AUTO_MERGE: 'true' }).autoMerge, true);
  assert.equal(loadConfig({ AUTO_MERGE: 'false' }).autoMerge, false);
  assert.equal(loadConfig({ AUTO_MERGE: 'unexpected' }).autoMerge, false);
});

test('invalid TIRION_TIMEOUT is rejected', () => {
  assert.throws(() => loadConfig({ TIRION_TIMEOUT: '0' }), /Invalid TIRION_TIMEOUT/);
  assert.throws(() => loadConfig({ TIRION_TIMEOUT: '-5' }), /Invalid TIRION_TIMEOUT/);
  assert.throws(() => loadConfig({ TIRION_TIMEOUT: 'abc' }), /Invalid TIRION_TIMEOUT/);
  assert.throws(() => loadConfig({ TIRION_TIMEOUT: '12.5' }), /Invalid TIRION_TIMEOUT/);
});

test('invalid TIRION_PERMISSION_MODE and TIRION_REASONING_EFFORT are rejected', () => {
  assert.throws(
    () => loadConfig({ TIRION_PERMISSION_MODE: 'unsafe-allow-all' }),
    /Invalid TIRION_PERMISSION_MODE/,
  );
  assert.throws(
    () => loadConfig({ TIRION_REASONING_EFFORT: 'turbo' }),
    /Invalid TIRION_REASONING_EFFORT/,
  );
  assert.equal(
    loadConfig({ TIRION_PERMISSION_MODE: 'allow-and-record' }).tirion.permissionMode,
    'allow-and-record',
  );
});

test('resolveTirionCommand honors explicit paths, PATH lookup, and ~/.local/bin/tirion fallback', () => {
  const explicit = resolveTirionCommand('/custom/bin/tirion', {
    env: { PATH: '' },
    existsImpl: () => false,
  });
  assert.equal(explicit, '/custom/bin/tirion');

  const pathHit = path.join('/usr/local/bin', 'tirion');
  assert.equal(
    resolveTirionCommand('tirion', {
      env: { PATH: '/usr/local/bin' },
      homeDir: '/home/dev',
      existsImpl: (p) => p === pathHit,
      accessImpl: () => {},
    }),
    pathHit,
  );

  const fallbackHit = path.join('/home/dev', '.local', 'bin', 'tirion');
  assert.equal(
    resolveTirionCommand('tirion', {
      env: { PATH: '/usr/bin' },
      homeDir: '/home/dev',
      existsImpl: (p) => p === fallbackHit,
      accessImpl: () => {},
    }),
    fallbackHit,
  );

  assert.equal(
    resolveTirionCommand('tirion', {
      env: { PATH: '' },
      homeDir: '/home/dev',
      existsImpl: () => false,
    }),
    'tirion',
  );
});

test('validateEnv names missing variables without exposing secret values', () => {
  const env = {
    GITHUB_TOKEN: 'super-secret-value-12345',
    GITHUB_OWNER: 'maitrikghetiya-png',
  };
  const missing = getMissingEnvVars(env);
  assert.ok(missing.includes('GITHUB_REPO'));
  assert.ok(missing.includes('SONARQUBE_TOKEN'));
  assert.throws(
    () => validateEnv(env),
    (err) => {
      assert.match(err.message, /Missing required environment variables:/);
      assert.match(err.message, /SONARQUBE_TOKEN/);
      assert.ok(!err.message.includes('super-secret-value-12345'));
      return true;
    },
  );
});
