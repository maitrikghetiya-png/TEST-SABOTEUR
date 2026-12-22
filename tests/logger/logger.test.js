import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { logEvent, readRunLog, redactSecrets } from '../../src/logger.js';

test('redactSecrets scrubs known tokens and bearer headers', () => {
  const secret = 'my_custom_secret_token_999';
  const out = redactSecrets(
    `Authorization: Bearer abc.def.ghi token=${secret} gh=ghp_1234567890abcdef`,
    [secret],
  );
  assert.ok(!out.includes(secret));
  assert.ok(!out.includes('abc.def.ghi'));
  assert.ok(!out.includes('ghp_1234567890abcdef'));
  assert.ok(out.includes('[REDACTED]'));
});

test('logEvent creates log file automatically and appends without overwriting', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'ts-log-test-'));
  const logPath = join(dir, 'runs', 'night-shift.log');
  try {
    await logEvent(
      { actor: 'orchestrator', action: 'START', result: 'ok' },
      { logPath, now: new Date('2026-12-22T05:00:00.000Z') },
    );
    await logEvent(
      {
        actor: 'orchestrator',
        action: 'NEEDS_YOU',
        mutantId: 'm001',
        result: 'blocked',
        reason: 'token ghp_0987654321abcdef leaked',
      },
      { logPath, now: new Date('2026-12-22T05:01:00.000Z') },
    );
    const content = await readRunLog(logPath);
    const lines = content.trim().split('\n');
    assert.equal(lines.length, 2);
    assert.match(lines[0], /^2026-12-22T05:00:00\.000Z orchestrator START ok$/);
    assert.ok(lines[1].includes('m001'));
    assert.ok(!lines[1].includes('ghp_0987654321abcdef'));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
