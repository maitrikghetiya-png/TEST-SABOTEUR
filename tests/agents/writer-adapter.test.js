import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import {
  WRITER_AGENT_STATUS,
  createWriterAdapter,
  resolveWriterTimeoutMs,
} from '../../src/agents/writer.js';

describe('writer adapter integration helpers', () => {
  it('exports adapter_ready status', () => {
    assert.equal(WRITER_AGENT_STATUS, 'adapter_ready');
  });

  it('resolves timeout consistently across timeoutMs, TIRION_TIMEOUT_MS, and TIRION_TIMEOUT', () => {
    assert.equal(resolveWriterTimeoutMs(45_000, { TIRION_TIMEOUT_MS: '1000', TIRION_TIMEOUT: '2' }), 45_000);
    assert.equal(resolveWriterTimeoutMs(undefined, { TIRION_TIMEOUT_MS: '90000', TIRION_TIMEOUT: '120' }), 90_000);
    assert.equal(resolveWriterTimeoutMs(undefined, { TIRION_TIMEOUT: '150' }), 150_000);
    assert.equal(resolveWriterTimeoutMs(undefined, {}), undefined);
  });

  it('createWriterAdapter binds repoDir/baseRef/timeout defaults', async () => {
    const adapter = createWriterAdapter({
      repoDir: '/tmp/nonexistent-repo',
      baseRef: 'HEAD',
      env: { TIRION_TIMEOUT: '60' },
    });
    assert.equal(typeof adapter.writeTest, 'function');
    const result = await adapter.writeTest({ id: '' }, {});
    assert.equal(result.ok, false);
    assert.equal(result.status, 'invalid_input');
  });
});
