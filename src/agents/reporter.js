import {
  DEFAULT_LOG_PATH,
  DEFAULT_PROGRESS_PATH,
  DEFAULT_REPORT_PATH,
  buildReportMetrics,
  generateReport,
  readNightShiftLog,
  renderHtmlReport,
  writeFileAtomic,
} from '../report.js';

/**
 * Reporter agent adapter status.
 * `generate` and `createReporterAdapter` wrap `../report.js` without modifying
 * the persisted `state/progress.json` format.
 */
export const REPORTER_AGENT_STATUS = 'adapter_ready';

const STEP_TO_STATUS = Object.freeze({
  caught: 'caught',
  ready_to_merge: 'caught',
  merged: 'caught',
  equivalent: 'equivalent',
  survived: 'survived',
  writing: 'survived',
  verifying: 'survived',
  needs_you: 'survived',
  queued: 'pending',
  testing: 'pending',
});

function isMutantRecord(value) {
  return Boolean(value && typeof value === 'object' && !Array.isArray(value) && typeof value.step === 'string');
}

/**
 * Maps a persisted flat `state/progress.json` step to a report status while
 * preserving caught, survived, and equivalent classifications.
 */
export function mapStepToReportStatus(step) {
  const normalized = String(step ?? '').trim().toLowerCase();
  return STEP_TO_STATUS[normalized] ?? 'unknown';
}

/**
 * Converts flat `state/progress.json` records (keyed by mutant ID) into the
 * structured format expected by `buildReportMetrics()`.
 * Already-structured report states containing `mutants` are returned unchanged.
 */
export function normalizeStateForReport(state) {
  if (!state || typeof state !== 'object' || Array.isArray(state)) {
    return { mutants: [], needs_you: [], errors: [] };
  }

  if (Object.hasOwn(state, 'mutants')) {
    return state;
  }

  const mutants = [];
  const needsYou = [];
  let generatedTests = 0;
  let acceptedTests = 0;
  let mergedTests = 0;

  for (const [id, record] of Object.entries(state)) {
    if (!isMutantRecord(record)) continue;
    const step = record.step.trim().toLowerCase();
    const status = mapStepToReportStatus(step);
    const isEquivalent = status === 'equivalent';
    const isTried = step !== 'queued' && step !== 'testing';
    const isReadyOrMerged = step === 'ready_to_merge' || step === 'merged';
    const notesParts = [`step=${step}`];
    if (record.reason) notesParts.push(String(record.reason));

    if (record.attempts > 0 || record.branch || record.pr) {
      generatedTests += 1;
    }
    if (isReadyOrMerged) {
      acceptedTests += 1;
    }
    if (step === 'merged') {
      mergedTests += 1;
    }
    if (step === 'needs_you') {
      needsYou.push({
        message: `${id}: ${record.reason || 'needs human review'}`,
        source: 'progress.json',
      });
    }

    mutants.push({
      id,
      filePath: record.filePath ?? record.file ?? '',
      description: record.description ?? record.change ?? record.reason ?? '',
      status,
      beforeStatus: record.beforeStatus ?? (isEquivalent ? 'equivalent' : null),
      tried: isTried,
      equivalent: isEquivalent,
      attempts: Number.isFinite(Number(record.attempts)) ? Number(record.attempts) : 0,
      testFile: record.testFile ?? record.branch ?? '',
      notes: notesParts.join(' | '),
    });
  }

  const allTerminal =
    mutants.length > 0 &&
    Object.values(state).every(
      (rec) => !isMutantRecord(rec) || ['caught', 'equivalent', 'ready_to_merge', 'merged', 'needs_you'].includes(rec.step),
    );

  return {
    status: mutants.length === 0 ? 'empty' : allTerminal ? 'completed' : 'in_progress',
    mutants,
    tests: {
      generated: generatedTests,
      accepted: acceptedTests,
      merged: mergedTests,
    },
    needs_you: needsYou,
    errors: [],
  };
}

/**
 * Orchestrator and Omega workflow adapter:
 *   generate({ state, logPath, progressPath?, reportPath?, generatedAt? })
 *
 * Reuses `generateReport()` when `state` is omitted, and normalizes flat
 * `state/progress.json` objects in memory when `state` is passed directly.
 */
export async function generate({
  state,
  logPath = DEFAULT_LOG_PATH,
  progressPath = DEFAULT_PROGRESS_PATH,
  reportPath = DEFAULT_REPORT_PATH,
  generatedAt = new Date().toISOString(),
} = {}) {
  if (state === undefined) {
    return generateReport({ progressPath, logPath, reportPath, generatedAt });
  }

  const warnings = [];
  let progressResult;

  if (!state || typeof state !== 'object' || Array.isArray(state)) {
    warnings.push('Provided state is missing or invalid; generated report with empty metrics.');
    progressResult = {
      ok: false,
      missing: true,
      data: null,
      error: warnings[0],
    };
  } else {
    progressResult = {
      ok: true,
      missing: false,
      data: normalizeStateForReport(state),
      error: null,
    };
  }

  const logResult = await readNightShiftLog(logPath);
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

/**
 * Creates a configured Reporter adapter bound to default output paths.
 */
export function createReporterAdapter(options = {}) {
  return {
    generate(input = {}) {
      return generate({
        logPath: options.logPath ?? DEFAULT_LOG_PATH,
        progressPath: options.progressPath ?? DEFAULT_PROGRESS_PATH,
        reportPath: options.reportPath ?? DEFAULT_REPORT_PATH,
        ...input,
      });
    },
  };
}
