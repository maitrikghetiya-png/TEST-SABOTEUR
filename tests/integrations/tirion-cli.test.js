import { EventEmitter } from 'node:events';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { buildTirionArgs, runTirionPrompt } from '../../src/integrations/tirion-cli.js';

function createMockSpawn({ stdout = [], stderr = [], exitCode = 0, signal = null, error = null }) {
  const calls = [];
  const spawnImpl = (command, args, options) => {
    calls.push({ command, args, options });
    const child = new EventEmitter();
    child.stdout = new EventEmitter();
    child.stderr = new EventEmitter();
    child.kill = () => {};

    queueMicrotask(() => {
      if (error) {
        child.emit('error', error);
        return;
      }
      for (const chunk of stdout) child.stdout.emit('data', Buffer.from(chunk));
      for (const chunk of stderr) child.stderr.emit('data', Buffer.from(chunk));
      child.emit('close', exitCode, signal);
    });
    return child;
  };
  return { spawnImpl, calls };
}

test('buildTirionArgs passes verified CLI flags without shell construction', () => {
  const args = buildTirionArgs({
    prompt: 'hello world',
    timeoutSeconds: 90,
    reasoningEffort: 'low',
    permissionMode: 'fail-on-ask',
    ephemeral: true,
    format: 'jsonl',
  });
  assert.deepEqual(args, [
    '--prompt',
    'hello world',
    '--timeout',
    '90',
    '--reasoning-effort',
    'low',
    '--prompt-permission-mode',
    'fail-on-ask',
    '--ephemeral',
    '--format',
    'jsonl',
  ]);
});

test('successful JSONL response parses run_outcome, text, sessionId, and model', async () => {
  const lines = [
    JSON.stringify({
      type: 'stream_header',
      data: { session_id: 'sess_123', model: 'gemini-helium' },
    }),
    JSON.stringify({
      type: 'completed',
      data: { text: 'TEST SABOTEUR CONNECTION OK', effective_model: 'gemini-helium' },
    }),
    JSON.stringify({
      type: 'run_outcome',
      data: { outcome: { status: 'completed' } },
    }),
  ].join('\n');

  const { spawnImpl, calls } = createMockSpawn({ stdout: [lines], exitCode: 0 });
  const res = await runTirionPrompt(
    { prompt: 'Reply OK' },
    { spawnImpl, resolveCommand: () => '/mock/tirion' },
  );

  assert.equal(calls.length, 1);
  assert.equal(calls[0].options.shell, false);
  assert.equal(res.ok, true);
  assert.equal(res.status, 'completed');
  assert.equal(res.sessionId, 'sess_123');
  assert.equal(res.model, 'gemini-helium');
  assert.equal(res.text, 'TEST SABOTEUR CONNECTION OK');
  assert.equal(res.retryable, false);
});

test('malformed JSONL output is rejected even on exit code 0', async () => {
  const { spawnImpl } = createMockSpawn({ stdout: ['not-json-at-all\n'], exitCode: 0 });
  const res = await runTirionPrompt(
    { prompt: 'Reply OK' },
    { spawnImpl, resolveCommand: () => '/mock/tirion' },
  );
  assert.equal(res.ok, false);
  assert.equal(res.status, 'invalid_output');
  assert.equal(res.error.code, 'INVALID_JSONL');
});

test('empty output is never treated as success', async () => {
  const { spawnImpl } = createMockSpawn({ stdout: ['   \n'], exitCode: 0 });
  const res = await runTirionPrompt(
    { prompt: 'Reply OK' },
    { spawnImpl, resolveCommand: () => '/mock/tirion' },
  );
  assert.equal(res.ok, false);
  assert.equal(res.status, 'invalid_output');
  assert.equal(res.error.code, 'EMPTY_OUTPUT');
});

test('exit code 143 classifies as timeout', async () => {
  const { spawnImpl } = createMockSpawn({ exitCode: 143, stderr: ['timed out'] });
  const res = await runTirionPrompt(
    { prompt: 'Reply OK', timeoutSeconds: 60 },
    { spawnImpl, resolveCommand: () => '/mock/tirion' },
  );
  assert.equal(res.ok, false);
  assert.equal(res.status, 'timeout');
  assert.equal(res.retryable, false);
  assert.equal(res.error.code, 'TIRION_TIMEOUT');
});

test('exit code 75 classifies as retryable connection error', async () => {
  const { spawnImpl } = createMockSpawn({ exitCode: 75, stderr: ['unreachable'] });
  const res = await runTirionPrompt(
    { prompt: 'Reply OK' },
    { spawnImpl, resolveCommand: () => '/mock/tirion' },
  );
  assert.equal(res.ok, false);
  assert.equal(res.status, 'connection_error');
  assert.equal(res.retryable, true);
  assert.equal(res.error.code, 'TIRION_CONNECTION_LOST');
});

test('other non-zero exit codes classify as non-retryable cli_error', async () => {
  const { spawnImpl } = createMockSpawn({ exitCode: 2, stderr: ['bad flag'] });
  const res = await runTirionPrompt(
    { prompt: 'Reply OK' },
    { spawnImpl, resolveCommand: () => '/mock/tirion' },
  );
  assert.equal(res.ok, false);
  assert.equal(res.status, 'cli_error');
  assert.equal(res.retryable, false);
  assert.equal(res.error.code, 'TIRION_CLI_ERROR');
});

test('spawn ENOENT classifies as spawn_error', async () => {
  const err = new Error('spawn tirion ENOENT');
  err.code = 'ENOENT';
  const { spawnImpl } = createMockSpawn({ error: err });
  const res = await runTirionPrompt(
    { prompt: 'Reply OK' },
    { spawnImpl, resolveCommand: () => 'tirion' },
  );
  assert.equal(res.ok, false);
  assert.equal(res.status, 'spawn_error');
  assert.equal(res.retryable, false);
  assert.equal(res.error.code, 'ENOENT');
});

test('output-size limits cap stdout and stderr and set truncation flags', async () => {
  const bigChunk = 'x'.repeat(200);
  const { spawnImpl } = createMockSpawn({
    stdout: [bigChunk, bigChunk],
    stderr: [bigChunk],
    exitCode: 1,
  });
  const res = await runTirionPrompt(
    { prompt: 'Reply OK' },
    { spawnImpl, maxOutputBytes: 100, resolveCommand: () => '/mock/tirion' },
  );
  assert.equal(res.stdoutTruncated, true);
  assert.equal(res.stderrTruncated, true);
  assert.equal(Buffer.byteLength(res.stdout, 'utf8'), 100);
  assert.equal(Buffer.byteLength(res.stderr, 'utf8'), 100);
});
