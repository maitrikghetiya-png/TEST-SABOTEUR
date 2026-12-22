import { test } from 'node:test';
import assert from 'node:assert/strict';
import { getMissingEnvVars, loadConfig, validateEnv } from '../../src/config.js';

test('AUTO_MERGE defaults to false and maxRetries defaults to 2', () => {
  const cfg = loadConfig({});
  assert.equal(cfg.autoMerge, false);
  assert.equal(cfg.maxRetries, 2);
  assert.equal(cfg.omegaEnabled, false);
  assert.equal(cfg.makeWebhookUrl, '');
});

test('AUTO_MERGE parses true explicitly', () => {
  assert.equal(loadConfig({ AUTO_MERGE: 'true' }).autoMerge, true);
  assert.equal(loadConfig({ AUTO_MERGE: 'false' }).autoMerge, false);
  assert.equal(loadConfig({ AUTO_MERGE: 'unexpected' }).autoMerge, false);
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
