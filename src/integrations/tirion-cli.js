import { spawn } from 'node:child_process';
import {
  parsePermissionMode,
  parsePositiveIntStrict,
  parseReasoningEffort,
  resolveTirionCommand,
} from '../config.js';
import { redactSecrets } from '../logger.js';

export const DEFAULT_MAX_OUTPUT_BYTES = 256 * 1024;
export const DEFAULT_KILL_GRACE_MS = 15_000;

export function buildTirionArgs({
  prompt,
  timeoutSeconds = 120,
  reasoningEffort = 'low',
  permissionMode = 'fail-on-ask',
  ephemeral = true,
  format = 'jsonl',
}) {
  if (typeof prompt !== 'string' || prompt.trim() === '') {
    throw new Error('Tirion prompt must be a non-empty string');
  }

  const validTimeout = parsePositiveIntStrict('TIRION_TIMEOUT', timeoutSeconds, 120);
  const validEffort = parseReasoningEffort(reasoningEffort, 'low');
  const validPermission = parsePermissionMode(permissionMode, 'fail-on-ask');

  const args = [
    '--prompt',
    prompt,
    '--timeout',
    String(validTimeout),
    '--reasoning-effort',
    validEffort,
    '--prompt-permission-mode',
    validPermission,
  ];

  if (ephemeral) {
    args.push('--ephemeral');
  }

  if (format === 'jsonl' || format === 'text' || format === 'json') {
    args.push('--format', format);
  } else {
    throw new Error(`Invalid Tirion format="${format}". Accepted: jsonl, text, json`);
  }

  return args;
}

/**
 * Parses Tirion JSONL stdout lines and extracts terminal completion metadata.
 * Non-JSON diagnostic lines are ignored only if valid JSONL events exist,
 * but malformed JSON event lines are tracked so empty/corrupt output never passes.
 */
export function parseTirionJsonl(stdout) {
  const raw = String(stdout ?? '').trim();
  if (!raw) {
    return { ok: false, reason: 'empty output', events: [], malformedLines: 0 };
  }

  const events = [];
  let malformedLines = 0;
  let runOutcome = null;
  let completedText = null;
  let sessionId = null;
  let model = null;

  for (const line of raw.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    let parsed;
    try {
      parsed = JSON.parse(trimmed);
    } catch {
      malformedLines += 1;
      continue;
    }
    if (!parsed || typeof parsed !== 'object') {
      malformedLines += 1;
      continue;
    }
    events.push(parsed);
    if (parsed.type === 'stream_header' && parsed.data) {
      sessionId = parsed.data.session_id ?? sessionId;
      model = parsed.data.model ?? model;
    }
    if (parsed.type === 'completed' && parsed.data) {
      completedText = typeof parsed.data.text === 'string' ? parsed.data.text : completedText;
      model = parsed.data.effective_model ?? model;
    }
    if (parsed.type === 'run_outcome' && parsed.data?.outcome) {
      runOutcome = parsed.data.outcome;
    }
  }

  if (events.length === 0) {
    return { ok: false, reason: 'malformed JSONL output', events, malformedLines };
  }

  if (!runOutcome || typeof runOutcome.status !== 'string') {
    return {
      ok: false,
      reason: 'missing run_outcome event in JSONL output',
      events,
      malformedLines,
    };
  }

  if (runOutcome.status !== 'completed') {
    return {
      ok: false,
      reason: `run_outcome status was "${runOutcome.status}"`,
      events,
      malformedLines,
      outcome: runOutcome,
    };
  }

  return {
    ok: true,
    events,
    malformedLines,
    sessionId,
    model,
    text: completedText,
    outcome: runOutcome,
  };
}

function appendBounded(bufferState, chunk, maxBytes) {
  if (bufferState.bytes >= maxBytes) {
    bufferState.truncated = true;
    return;
  }
  const text = Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk), 'utf8');
  const remaining = maxBytes - bufferState.bytes;
  if (text.length <= remaining) {
    bufferState.chunks.push(text);
    bufferState.bytes += text.length;
  } else {
    bufferState.chunks.push(text.subarray(0, remaining));
    bufferState.bytes += remaining;
    bufferState.truncated = true;
  }
}

/**
 * Executes a single headless Tirion prompt with zero internal retries.
 * The orchestrator owns retry policy.
 */
export async function runTirionPrompt(
  {
    prompt,
    cwd = process.cwd(),
    command = 'tirion',
    timeoutSeconds = 120,
    reasoningEffort = 'low',
    permissionMode = 'fail-on-ask',
    ephemeral = true,
    format = 'jsonl',
  },
  {
    spawnImpl = spawn,
    env = process.env,
    maxOutputBytes = DEFAULT_MAX_OUTPUT_BYTES,
    killGraceMs = DEFAULT_KILL_GRACE_MS,
    resolveCommand = resolveTirionCommand,
  } = {},
) {
  const executable = resolveCommand(command, { env });
  const args = buildTirionArgs({
    prompt,
    timeoutSeconds,
    reasoningEffort,
    permissionMode,
    ephemeral,
    format,
  });

  const startedAt = Date.now();
  const hardTimeoutMs = timeoutSeconds * 1000 + killGraceMs;

  const execResult = await new Promise((resolve) => {
    const stdoutState = { chunks: [], bytes: 0, truncated: false };
    const stderrState = { chunks: [], bytes: 0, truncated: false };
    let settled = false;
    let timedOut = false;
    let killTimer = null;
    let forceKillTimer = null;

    const finish = (partial) => {
      if (settled) return;
      settled = true;
      if (killTimer) clearTimeout(killTimer);
      if (forceKillTimer) clearTimeout(forceKillTimer);
      resolve({
        ...partial,
        stdout: Buffer.concat(stdoutState.chunks).toString('utf8'),
        stderr: Buffer.concat(stderrState.chunks).toString('utf8'),
        stdoutTruncated: stdoutState.truncated,
        stderrTruncated: stderrState.truncated,
        timedOut,
      });
    };

    let child;
    try {
      child = spawnImpl(executable, args, {
        cwd,
        env,
        stdio: ['ignore', 'pipe', 'pipe'],
        shell: false,
      });
    } catch (error) {
      finish({ exitCode: null, signal: null, error });
      return;
    }

    child.stdout?.on('data', (chunk) => appendBounded(stdoutState, chunk, maxOutputBytes));
    child.stderr?.on('data', (chunk) => appendBounded(stderrState, chunk, maxOutputBytes));

    child.on('error', (error) => {
      finish({ exitCode: null, signal: null, error });
    });

    child.on('close', (exitCode, signal) => {
      finish({ exitCode, signal, error: null });
    });

    if (hardTimeoutMs > 0) {
      killTimer = setTimeout(() => {
        timedOut = true;
        child.kill?.('SIGTERM');
        forceKillTimer = setTimeout(() => {
          child.kill?.('SIGKILL');
        }, 2000);
        forceKillTimer.unref?.();
      }, hardTimeoutMs);
      killTimer.unref?.();
    }
  });

  const durationMs = Date.now() - startedAt;
  const safeStderr = redactSecrets(execResult.stderr);

  const base = {
    command: executable,
    exitCode: execResult.exitCode ?? null,
    signal: execResult.signal ?? null,
    durationMs,
    stdout: execResult.stdout,
    stderr: safeStderr,
    stdoutTruncated: execResult.stdoutTruncated,
    stderrTruncated: execResult.stderrTruncated,
    retryable: false,
  };

  if (execResult.error) {
    return {
      ...base,
      ok: false,
      status: 'spawn_error',
      error: {
        code: execResult.error.code || 'SPAWN_ERROR',
        message: redactSecrets(execResult.error.message || 'Failed to launch Tirion executable'),
      },
    };
  }

  if (execResult.timedOut || execResult.exitCode === 143) {
    return {
      ...base,
      ok: false,
      status: 'timeout',
      error: {
        code: 'TIRION_TIMEOUT',
        message: `Tirion timed out after ${timeoutSeconds}s (exit ${execResult.exitCode ?? 'signal'})`,
      },
    };
  }

  if (execResult.exitCode === 75) {
    return {
      ...base,
      ok: false,
      status: 'connection_error',
      retryable: true,
      error: {
        code: 'TIRION_CONNECTION_LOST',
        message: 'Tirion provider was unreachable (exit 75); safe for orchestrator retry',
      },
    };
  }

  if (execResult.exitCode !== 0) {
    return {
      ...base,
      ok: false,
      status: 'cli_error',
      error: {
        code: 'TIRION_CLI_ERROR',
        message: `Tirion exited with code ${execResult.exitCode}${execResult.signal ? ` (signal ${execResult.signal})` : ''}`,
      },
    };
  }

  if (!execResult.stdout.trim()) {
    return {
      ...base,
      ok: false,
      status: 'invalid_output',
      error: {
        code: 'EMPTY_OUTPUT',
        message: 'Tirion exited 0 but returned empty output',
      },
    };
  }

  if (format === 'jsonl') {
    const parsed = parseTirionJsonl(execResult.stdout);
    if (!parsed.ok) {
      return {
        ...base,
        ok: false,
        status: 'invalid_output',
        error: {
          code: 'INVALID_JSONL',
          message: `Tirion JSONL validation failed: ${parsed.reason}`,
        },
      };
    }

    return {
      ...base,
      ok: true,
      status: 'completed',
      sessionId: parsed.sessionId,
      model: parsed.model,
      text: parsed.text,
      outcome: parsed.outcome,
      malformedLines: parsed.malformedLines,
      error: null,
    };
  }

  return {
    ...base,
    ok: true,
    status: 'completed',
    text: execResult.stdout.trim(),
    error: null,
  };
}
