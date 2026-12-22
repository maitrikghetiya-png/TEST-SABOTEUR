import crypto from 'node:crypto';
import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';

export const DEFAULT_PROGRESS_PATH = 'state/progress.json';
export const DEFAULT_LOG_PATH = 'runs/night-shift.log';
export const DEFAULT_REPORT_PATH = 'runs/report.html';

/**
 * Escape dynamic text for safe insertion into HTML content and attributes.
 */
export function escapeHtml(value) {
  return String(value ?? '')
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;');
}

/**
 * Calculate mutation score percentage using:
 *   caught / (tried - equivalent) * 100
 * Returns null when the denominator is <= 0 or non-finite.
 */
export function calculateMutationScore({ caught = 0, tried = 0, equivalent = 0 } = {}) {
  const c = Number(caught) || 0;
  const t = Number(tried) || 0;
  const eq = Number(equivalent) || 0;
  const denominator = t - eq;

  if (!Number.isFinite(denominator) || denominator <= 0) {
    return null;
  }

  return Number(((c / denominator) * 100).toFixed(2));
}

export function formatScore(score) {
  if (score === null || score === undefined || !Number.isFinite(score)) {
    return 'N/A';
  }
  return `${score.toFixed(2)}%`;
}

/**
 * Atomically write file content using a temporary file in the same directory + rename.
 */
export async function writeFileAtomic(filePath, content) {
  const absPath = path.resolve(filePath);
  const dir = path.dirname(absPath);
  await mkdir(dir, { recursive: true });

  const tmpName = `.${path.basename(absPath)}.${process.pid}.${Date.now()}.${crypto.randomBytes(4).toString('hex')}.tmp`;
  const tmpPath = path.join(dir, tmpName);

  try {
    await writeFile(tmpPath, content, 'utf8');
    await rename(tmpPath, absPath);
  } catch (error) {
    await rm(tmpPath, { force: true }).catch(() => {});
    throw error;
  }
}

/**
 * Read and parse state/progress.json safely.
 */
export async function readProgressState(progressPath = DEFAULT_PROGRESS_PATH) {
  let raw;
  try {
    raw = await readFile(progressPath, 'utf8');
  } catch (error) {
    if (error?.code === 'ENOENT') {
      return {
        ok: false,
        missing: true,
        data: null,
        error: `State file not found: ${progressPath}`,
      };
    }
    return {
      ok: false,
      missing: false,
      data: null,
      error: `Failed to read state file (${progressPath}): ${error?.message || 'unknown error'}`,
    };
  }

  if (!raw.trim()) {
    return {
      ok: false,
      missing: false,
      data: null,
      error: `State file is empty: ${progressPath}`,
    };
  }

  try {
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return {
        ok: false,
        missing: false,
        data: null,
        error: `State file must contain a JSON object: ${progressPath}`,
      };
    }
    return { ok: true, missing: false, data: parsed, error: null };
  } catch (error) {
    return {
      ok: false,
      missing: false,
      data: null,
      error: `Invalid JSON in state file (${progressPath}): ${error?.message || 'parse error'}`,
    };
  }
}

/**
 * Read runs/night-shift.log safely. Supports both JSON-Lines and plain text entries.
 */
export async function readNightShiftLog(logPath = DEFAULT_LOG_PATH) {
  let raw;
  try {
    raw = await readFile(logPath, 'utf8');
  } catch (error) {
    if (error?.code === 'ENOENT') {
      return {
        ok: false,
        missing: true,
        entries: [],
        errors: [],
        restarts: [],
        rawLineCount: 0,
        error: `Log file not found: ${logPath}`,
      };
    }
    return {
      ok: false,
      missing: false,
      entries: [],
      errors: [],
      restarts: [],
      rawLineCount: 0,
      error: `Failed to read log file (${logPath}): ${error?.message || 'unknown error'}`,
    };
  }

  const lines = raw.split(/\r?\n/).filter((line) => line.trim().length > 0);
  const entries = [];
  const errors = [];
  const restarts = [];

  for (const line of lines) {
    const trimmed = line.trim();
    let entry = null;

    if (trimmed.startsWith('{')) {
      try {
        const parsed = JSON.parse(trimmed);
        if (parsed && typeof parsed === 'object') {
          entry = {
            timestamp: parsed.timestamp ?? parsed.ts ?? null,
            level: String(parsed.level ?? 'info').toLowerCase(),
            event: parsed.event ?? parsed.type ?? null,
            message: String(parsed.message ?? parsed.msg ?? trimmed),
            source: 'night-shift.log',
          };
        }
      } catch {
        // Fall through to plain-text parsing.
      }
    }

    if (!entry) {
      const lower = trimmed.toLowerCase();
      let level = 'info';
      if (/\b(?:error|fatal|exception)\b/.test(lower)) level = 'error';
      else if (/\bwarn(?:ing)?\b/.test(lower)) level = 'warn';

      entry = {
        timestamp: null,
        level,
        event: /\brestart(?:ed|ing)?\b/.test(lower) ? 'restart' : null,
        message: trimmed,
        source: 'night-shift.log',
      };
    }

    entries.push(entry);

    if (entry.level === 'error' || entry.level === 'fatal' || entry.event === 'error') {
      errors.push(entry);
    }
    if (entry.event === 'restart' || /\brestart(?:ed|ing)?\b/i.test(entry.message)) {
      restarts.push(entry);
    }
  }

  return {
    ok: true,
    missing: false,
    entries,
    errors,
    restarts,
    rawLineCount: lines.length,
    error: null,
  };
}

function normalizeMutantStatus(rawStatus) {
  const s = String(rawStatus ?? '').trim().toLowerCase();
  if (s === 'equivalent' || s === 'equiv') return 'equivalent';
  if (s === 'caught' || s === 'killed') return 'caught';
  if (s === 'survived' || s === 'alive' || s === 'surviving') return 'survived';
  if (s === 'untried' || s === 'skipped' || s === 'pending') return 'pending';
  return 'unknown';
}

function normalizeMutants(rawMutants) {
  const list = [];

  if (Array.isArray(rawMutants)) {
    for (const item of rawMutants) {
      if (!item || typeof item !== 'object') continue;
      list.push(item);
    }
  } else if (rawMutants && typeof rawMutants === 'object') {
    for (const [id, item] of Object.entries(rawMutants)) {
      if (!item || typeof item !== 'object') continue;
      list.push({ id, ...item });
    }
  }

  return list.map((m, idx) => {
    const isEquivalent = m.equivalent === true || normalizeMutantStatus(m.status) === 'equivalent';
    const afterStatus = isEquivalent
      ? 'equivalent'
      : normalizeMutantStatus(m.afterStatus ?? m.status);

    let beforeStatus = null;
    if (m.beforeStatus !== undefined || m.baselineStatus !== undefined) {
      beforeStatus = normalizeMutantStatus(m.beforeStatus ?? m.baselineStatus);
    } else if (typeof m.initiallyCaught === 'boolean') {
      beforeStatus = m.initiallyCaught ? 'caught' : 'survived';
    } else if (isEquivalent) {
      beforeStatus = 'equivalent';
    }

    return {
      id: String(m.id ?? `mutant-${idx + 1}`),
      filePath: String(m.filePath ?? m.file ?? ''),
      description: String(m.description ?? m.reason ?? ''),
      status: afterStatus,
      beforeStatus,
      tried: m.tried !== false && afterStatus !== 'pending',
      equivalent: isEquivalent,
      attempts: Number.isFinite(Number(m.attempts)) ? Number(m.attempts) : null,
      testFile: m.testFile ? String(m.testFile) : '',
      notes: m.notes ? String(m.notes) : '',
    };
  });
}

function countTests(state, mutants) {
  const rawTests = state?.tests;

  if (rawTests && typeof rawTests === 'object' && !Array.isArray(rawTests)) {
    return {
      generated: Number(rawTests.generated) || 0,
      accepted: Number(rawTests.accepted) || 0,
      merged: Number(rawTests.merged) || 0,
    };
  }

  if (Array.isArray(rawTests)) {
    let generated = 0;
    let accepted = 0;
    let merged = 0;
    for (const t of rawTests) {
      if (!t || typeof t !== 'object') continue;
      generated += 1;
      const status = String(t.status ?? '').toLowerCase();
      if (t.accepted === true || status === 'accepted' || status === 'merged') accepted += 1;
      if (t.merged === true || status === 'merged') merged += 1;
    }
    return { generated, accepted, merged };
  }

  // Derive only if per-mutant boolean flags exist; otherwise stay at 0 (no fabricated stats).
  let generated = 0;
  let accepted = 0;
  let merged = 0;
  for (const m of mutants) {
    if (m.testFile) generated += 1;
    if (m.notes && /accepted/i.test(m.notes)) accepted += 1;
  }
  return { generated, accepted, merged };
}

function normalizeItems(items, defaultSource) {
  if (!Array.isArray(items)) return [];
  return items.map((item) => {
    if (typeof item === 'string') {
      return { timestamp: null, message: item, source: defaultSource };
    }
    if (item && typeof item === 'object') {
      return {
        timestamp: item.timestamp ?? item.ts ?? null,
        message: String(item.message ?? item.reason ?? item.description ?? JSON.stringify(item)),
        source: item.source ?? defaultSource,
      };
    }
    return { timestamp: null, message: String(item), source: defaultSource };
  });
}

function deduplicateByMessage(items) {
  const seen = new Set();
  const out = [];
  for (const item of items) {
    const key = `${item.timestamp ?? ''}|${item.message}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(item);
  }
  return out;
}

/**
 * Aggregate metrics strictly from persisted state/progress.json and runs/night-shift.log.
 */
export function buildReportMetrics({ progressResult, logResult, generatedAt = new Date().toISOString() }) {
  const warnings = [];
  if (progressResult?.error) warnings.push(progressResult.error);
  if (logResult?.error) warnings.push(logResult.error);

  const state = progressResult?.ok && progressResult.data ? progressResult.data : {};
  const mutants = normalizeMutants(state.mutants);

  // Use the exact same set of tried mutants for both before and after calculations.
  const triedMutants = mutants.filter((m) => m.tried);
  const equivalentMutants = triedMutants.filter((m) => m.equivalent);
  const nonEquivalentTried = triedMutants.filter((m) => !m.equivalent);

  const caught = nonEquivalentTried.filter((m) => m.status === 'caught').length;
  const survived = nonEquivalentTried.filter((m) => m.status === 'survived').length;
  const equivalent = equivalentMutants.length;
  const tried = triedMutants.length;

  const hasBeforeData = nonEquivalentTried.some((m) => m.beforeStatus === 'caught' || m.beforeStatus === 'survived');
  const beforeCaught = hasBeforeData
    ? nonEquivalentTried.filter((m) => m.beforeStatus === 'caught').length
    : null;

  const scoreBefore = hasBeforeData
    ? calculateMutationScore({ caught: beforeCaught, tried, equivalent })
    : null;
  const scoreAfter = calculateMutationScore({ caught, tried, equivalent });

  const tests = countTests(state, mutants);
  const needsYou = normalizeItems(state.needs_you ?? state.needsYou ?? [], 'progress.json');

  const stateErrors = normalizeItems(state.errors ?? [], 'progress.json');
  const logErrors = normalizeItems(logResult?.errors ?? [], 'night-shift.log');
  const errors = deduplicateByMessage([...stateErrors, ...logErrors]);

  const logRestartEntries = normalizeItems(logResult?.restarts ?? [], 'night-shift.log');
  let restartCount = logRestartEntries.length;
  let restartEntries = logRestartEntries;

  if (typeof state.restarts === 'number' && Number.isFinite(state.restarts)) {
    restartCount = Math.max(state.restarts, logRestartEntries.length);
  } else if (Array.isArray(state.restarts)) {
    restartEntries = deduplicateByMessage([...normalizeItems(state.restarts, 'progress.json'), ...logRestartEntries]);
    restartCount = restartEntries.length;
  }

  return {
    generatedAt,
    runId: state.runId ?? null,
    status: state.status ?? (progressResult?.ok ? 'unknown' : 'incomplete'),
    warnings,
    sources: {
      progressLoaded: Boolean(progressResult?.ok),
      logLoaded: Boolean(logResult?.ok),
      logLines: logResult?.rawLineCount ?? 0,
    },
    mutants: {
      tried,
      caught,
      survived,
      equivalent,
      nonEquivalent: tried - equivalent,
      items: mutants,
    },
    mutationScore: {
      before: scoreBefore,
      beforeDisplay: formatScore(scoreBefore),
      after: scoreAfter,
      afterDisplay: formatScore(scoreAfter),
      delta: scoreBefore !== null && scoreAfter !== null ? Number((scoreAfter - scoreBefore).toFixed(2)) : null,
      formula: 'caught / (tried - equivalent) * 100',
    },
    tests,
    needsYou,
    errors,
    restarts: {
      count: restartCount,
      items: restartEntries,
    },
  };
}

function renderListSection(title, items, emptyText) {
  if (!items || items.length === 0) {
    return `
      <section class="panel">
        <h2>${escapeHtml(title)}</h2>
        <p class="muted">${escapeHtml(emptyText)}</p>
      </section>
    `;
  }

  const rows = items
    .map((item) => {
      const ts = item.timestamp ? `<span class="meta">${escapeHtml(item.timestamp)}</span> ` : '';
      const src = item.source ? ` <span class="badge">${escapeHtml(item.source)}</span>` : '';
      return `<li>${ts}${escapeHtml(item.message)}${src}</li>`;
    })
    .join('\n');

  return `
    <section class="panel">
      <h2>${escapeHtml(title)} (${items.length})</h2>
      <ul>${rows}</ul>
    </section>
  `;
}

/**
 * Render self-contained HTML report from aggregated real metrics.
 * All dynamic content is HTML-escaped.
 */
export function renderHtmlReport(metrics) {
  const warningsBanner =
    metrics.warnings.length > 0
      ? `<div class="banner warn"><strong>Data warnings:</strong><ul>${metrics.warnings
          .map((w) => `<li>${escapeHtml(w)}</li>`)
          .join('')}</ul></div>`
      : '';

  const mutantRows =
    metrics.mutants.items.length > 0
      ? metrics.mutants.items
          .map(
            (m) => `
          <tr>
            <td><code>${escapeHtml(m.id)}</code></td>
            <td><code>${escapeHtml(m.filePath || '-')}</code></td>
            <td><span class="status status-${escapeHtml(m.status)}">${escapeHtml(m.status)}</span></td>
            <td>${escapeHtml(m.beforeStatus ?? 'N/A')}</td>
            <td>${escapeHtml(m.attempts ?? '-')}</td>
            <td>${escapeHtml(m.testFile || '-')}</td>
            <td>${escapeHtml(m.description || m.notes || '-')}</td>
          </tr>`
          )
          .join('\n')
      : '<tr><td colspan="7" class="muted">No mutant records found in persisted state.</td></tr>';

  const deltaDisplay =
    metrics.mutationScore.delta === null
      ? 'N/A'
      : `${metrics.mutationScore.delta >= 0 ? '+' : ''}${metrics.mutationScore.delta.toFixed(2)}%`;

  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <title>Test Saboteur Report</title>
  <style>
    body { font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif; margin: 24px; color: #1f2937; background: #f8fafc; line-height: 1.5; }
    h1, h2 { margin: 0 0 12px; color: #0f172a; }
    .subtitle { color: #475569; margin: 0 0 20px; font-size: 14px; }
    .banner { padding: 12px 16px; border-radius: 8px; margin-bottom: 20px; }
    .banner.warn { background: #fef3c7; border: 1px solid #f59e0b; color: #78350f; }
    .grid { display: grid; grid-template-columns: repeat(auto-fit, minmax(170px, 1fr)); gap: 12px; margin-bottom: 20px; }
    .card { background: #ffffff; border: 1px solid #e2e8f0; border-radius: 8px; padding: 14px; }
    .card .label { font-size: 12px; text-transform: uppercase; letter-spacing: 0.04em; color: #64748b; }
    .card .value { font-size: 24px; font-weight: 700; margin-top: 4px; color: #0f172a; }
    .panel { background: #ffffff; border: 1px solid #e2e8f0; border-radius: 8px; padding: 16px; margin-bottom: 16px; }
    table { width: 100%; border-collapse: collapse; font-size: 14px; }
    th, td { text-align: left; padding: 8px 10px; border-bottom: 1px solid #e2e8f0; vertical-align: top; }
    th { background: #f1f5f9; color: #334155; font-weight: 600; }
    .status { display: inline-block; padding: 2px 8px; border-radius: 999px; font-size: 12px; font-weight: 600; }
    .status-caught { background: #dcfce7; color: #166534; }
    .status-survived { background: #fee2e2; color: #991b1b; }
    .status-equivalent { background: #e0e7ff; color: #3730a3; }
    .status-pending, .status-unknown { background: #f1f5f9; color: #475569; }
    .badge { display: inline-block; background: #e2e8f0; color: #334155; padding: 1px 6px; border-radius: 4px; font-size: 11px; }
    .meta { color: #64748b; font-size: 12px; }
    .muted { color: #64748b; margin: 0; }
    code { background: #f1f5f9; padding: 1px 4px; border-radius: 4px; font-size: 12px; }
    ul { margin: 8px 0 0; padding-left: 20px; }
  </style>
</head>
<body>
  <h1>Test Saboteur Report</h1>
  <p class="subtitle">
    Generated: ${escapeHtml(metrics.generatedAt)}
    ${metrics.runId ? ` | Run ID: <code>${escapeHtml(metrics.runId)}</code>` : ''}
    | Status: <strong>${escapeHtml(metrics.status)}</strong>
    | Formula: <code>${escapeHtml(metrics.mutationScore.formula)}</code>
  </p>

  ${warningsBanner}

  <div class="grid">
    <div class="card"><div class="label">Mutants Tried</div><div class="value">${metrics.mutants.tried}</div></div>
    <div class="card"><div class="label">Mutants Caught</div><div class="value">${metrics.mutants.caught}</div></div>
    <div class="card"><div class="label">Mutants Survived</div><div class="value">${metrics.mutants.survived}</div></div>
    <div class="card"><div class="label">Equivalent Mutants</div><div class="value">${metrics.mutants.equivalent}</div></div>
    <div class="card"><div class="label">Score Before</div><div class="value">${escapeHtml(metrics.mutationScore.beforeDisplay)}</div></div>
    <div class="card"><div class="label">Score After</div><div class="value">${escapeHtml(metrics.mutationScore.afterDisplay)}</div></div>
    <div class="card"><div class="label">Score Delta</div><div class="value">${escapeHtml(deltaDisplay)}</div></div>
    <div class="card"><div class="label">Tests Generated</div><div class="value">${metrics.tests.generated}</div></div>
    <div class="card"><div class="label">Tests Accepted</div><div class="value">${metrics.tests.accepted}</div></div>
    <div class="card"><div class="label">Tests Merged</div><div class="value">${metrics.tests.merged}</div></div>
    <div class="card"><div class="label">Errors</div><div class="value">${metrics.errors.length}</div></div>
    <div class="card"><div class="label">Restarts</div><div class="value">${metrics.restarts.count}</div></div>
  </div>

  <section class="panel">
    <h2>Individual Mutants (${metrics.mutants.items.length})</h2>
    <table>
      <thead>
        <tr>
          <th>ID</th>
          <th>File</th>
          <th>Status</th>
          <th>Before</th>
          <th>Attempts</th>
          <th>Test File</th>
          <th>Details</th>
        </tr>
      </thead>
      <tbody>
        ${mutantRows}
      </tbody>
    </table>
  </section>

  ${renderListSection('Needs You', metrics.needsYou, 'No needs-you items recorded.')}
  ${renderListSection('Errors', metrics.errors, 'No errors recorded.')}
  ${renderListSection('Restarts', metrics.restarts.items, metrics.restarts.count > 0 ? `Recorded restart count: ${metrics.restarts.count}` : 'No restarts recorded.')}
</body>
</html>
`;
}

/**
 * Read persisted workflow state and logs, compute metrics, and atomically write runs/report.html.
 */
export async function generateReport({
  progressPath = DEFAULT_PROGRESS_PATH,
  logPath = DEFAULT_LOG_PATH,
  reportPath = DEFAULT_REPORT_PATH,
  generatedAt = new Date().toISOString(),
} = {}) {
  const [progressResult, logResult] = await Promise.all([
    readProgressState(progressPath),
    readNightShiftLog(logPath),
  ]);

  const metrics = buildReportMetrics({ progressResult, logResult, generatedAt });
  const html = renderHtmlReport(metrics);
  await writeFileAtomic(reportPath, html);

  return {
    ok: true,
    reportPath,
    metrics,
    warnings: metrics.warnings,
  };
}
