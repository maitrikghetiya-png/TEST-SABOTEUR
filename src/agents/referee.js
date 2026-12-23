import { VERIFICATION_RUNS, runReferee } from '../referee.js';

/**
 * Referee agent adapter status.
 * `verify` and `createRefereeAdapter` wrap `runReferee` in `../referee.js`
 * matching the orchestrator and Omega workflow contract.
 */
export const REFEREE_AGENT_STATUS = 'adapter_ready';

const VALID_GATE_STATUSES = new Set(['pass', 'fail', 'pending', 'missing']);

function normalizeMutant(mutant) {
  if (!mutant || typeof mutant !== 'object') return mutant;
  return {
    ...mutant,
    filePath: mutant.filePath ?? mutant.file,
    description: mutant.description ?? mutant.change,
  };
}

function normalizeGateStatus(raw) {
  if (typeof raw !== 'string') return 'missing';
  const normalized = raw.trim().toLowerCase();
  if (normalized === 'ok') return 'pass';
  return VALID_GATE_STATUSES.has(normalized) ? normalized : 'missing';
}

function translateSonarGate(sonarRule) {
  if (!sonarRule || typeof sonarRule !== 'object') return 'missing';
  if (sonarRule.missing === true) return 'missing';
  const status = String(sonarRule.status ?? '').trim().toUpperCase();
  if (status === 'OK' && sonarRule.passed === true) return 'pass';
  if (!status || status === 'MISSING') return 'missing';
  return 'fail';
}

function countVerifiedRuns(threeRunsRule) {
  if (!threeRunsRule || typeof threeRunsRule !== 'object') return 0;
  const runs = Array.isArray(threeRunsRule.runs) ? threeRunsRule.runs : [];
  if (runs.length === 0) return 0;
  return runs.filter((run) => run && run.passed === true).length;
}

function isCoreRefereePassed(result) {
  const rules = result?.rules;
  if (!rules || typeof rules !== 'object') return false;

  const originalPassed = rules.originalTestsPass?.passed === true;
  const mutantKilled = rules.mutantAssertionFailure?.passed === true;
  const runsArray = Array.isArray(rules.threeVerificationRuns?.runs)
    ? rules.threeVerificationRuns.runs
    : [];
  const threeRunsPassed =
    rules.threeVerificationRuns?.passed === true &&
    runsArray.length === VERIFICATION_RUNS &&
    runsArray.every((run) => run && run.passed === true);
  const testFilesOnlyPassed = rules.testFilesOnly?.passed === true;
  const testIntegrityPassed = rules.testIntegrity?.passed === true;

  return (
    originalPassed &&
    mutantKilled &&
    threeRunsPassed &&
    testFilesOnlyPassed &&
    testIntegrityPassed
  );
}

/**
 * Translates a raw `runReferee()` result into the orchestrator/Omega contract:
 *   { ok, runs, diffClean, sonarGate, githubChecks, reason, ... }
 *
 * Never treats missing verification data as success. Keeps GitHub checks and
 * SonarQube quality gate explicit as distinct workflow stages.
 */
export function translateRefereeResult(result, { candidate = null, enforceSonarInOk = false } = {}) {
  const githubChecks = normalizeGateStatus(candidate?.githubChecks);

  if (!result || typeof result !== 'object') {
    return {
      ok: false,
      accepted: false,
      verdict: 'REJECT',
      runs: 0,
      requiredRuns: VERIFICATION_RUNS,
      diffClean: false,
      sonarGate: 'missing',
      githubChecks,
      reason: 'Referee returned no result.',
      reasons: ['Referee returned no result.'],
      rules: null,
      feedbackForWriter: null,
      nextAction: 'escalate',
      retryAllowed: false,
      retriesRemaining: 0,
      error: { code: 'MISSING_RESULT', message: 'Referee returned no result.' },
    };
  }

  const rules = result.rules && typeof result.rules === 'object' ? result.rules : null;
  const runs = countVerifiedRuns(rules?.threeVerificationRuns);
  const diffClean = Boolean(
    rules?.testFilesOnly?.passed === true && rules?.testIntegrity?.passed === true,
  );
  const sonarGate = translateSonarGate(rules?.sonarQualityGate);
  const corePassed = isCoreRefereePassed(result);
  const ok = enforceSonarInOk
    ? result.accepted === true && corePassed && sonarGate === 'pass'
    : corePassed;

  const rawReasons = Array.isArray(result.reasons)
    ? result.reasons.filter((r) => typeof r === 'string' && r.trim())
    : [];
  const filteredReasons = enforceSonarInOk
    ? rawReasons
    : rawReasons.filter((r) => !/sonar/i.test(r));

  const reason = ok
    ? null
    : filteredReasons[0] ||
      result.error?.message ||
      (runs !== VERIFICATION_RUNS
        ? `Expected ${VERIFICATION_RUNS} passing verification runs, got ${runs}.`
        : !diffClean
          ? 'Candidate diff failed test-only or test-integrity checks.'
          : 'Referee rejected candidate.');

  return {
    ok,
    accepted: result.accepted === true,
    verdict: ok ? (enforceSonarInOk ? 'ACCEPT' : result.verdict || 'ACCEPT') : 'REJECT',
    runs,
    requiredRuns: VERIFICATION_RUNS,
    diffClean,
    sonarGate,
    githubChecks,
    reason,
    reasons: ok ? [] : filteredReasons.length > 0 ? filteredReasons : reason ? [reason] : [],
    rules,
    feedbackForWriter: result.feedbackForWriter ?? null,
    attempt: result.attempt ?? candidate?.attempts ?? candidate?.attempt ?? 1,
    maxAttempts: result.maxAttempts ?? 3,
    nextAction: result.nextAction ?? (ok ? 'accept' : 'retry_writer'),
    retryAllowed: Boolean(result.retryAllowed),
    retriesRemaining: Number.isInteger(result.retriesRemaining) ? result.retriesRemaining : 0,
    error: result.error ?? null,
  };
}

/**
 * Thin adapter matching the orchestrator and Omega workflow contract:
 *   verify(mutant, candidate) -> Promise<{ ok, runs, diffClean, sonarGate, githubChecks, reason, ... }>
 */
export async function verify(mutant, candidate = {}, deps = {}) {
  const cand = candidate && typeof candidate === 'object' ? candidate : {};
  const enforceSonarInOk =
    cand.enforceSonarInReferee !== undefined
      ? Boolean(cand.enforceSonarInReferee)
      : Boolean(cand.sonarConfig || deps.checkSonarGate);

  const refereeInput = {
    runId: cand.runId,
    mutant: normalizeMutant(mutant),
    repoDir: cand.repoDir,
    baseRef: cand.baseRef,
    worktreeDir: cand.worktreeDir,
    attempt: cand.attempt ?? cand.attempts ?? 1,
    testCommand: cand.testCommand,
    timeoutMs: cand.timeoutMs,
    sonarConfig: cand.sonarConfig ?? null,
    pullRequestKey: cand.pullRequestKey ?? cand.pr ?? null,
    keepWorktrees: cand.keepWorktrees,
  };

  const refereeDeps = {};
  if (deps.runCommand !== undefined) refereeDeps.runCommand = deps.runCommand;
  else if (cand.runCommand !== undefined) refereeDeps.runCommand = cand.runCommand;
  if (deps.checkSonarGate !== undefined) refereeDeps.checkSonarGate = deps.checkSonarGate;
  else if (cand.checkSonarGate !== undefined) refereeDeps.checkSonarGate = cand.checkSonarGate;
  if (deps.fetchImpl !== undefined) refereeDeps.fetchImpl = deps.fetchImpl;
  else if (cand.fetchImpl !== undefined) refereeDeps.fetchImpl = cand.fetchImpl;
  if (deps.timeoutMs !== undefined) refereeDeps.timeoutMs = deps.timeoutMs;

  const result = await runReferee(refereeInput, refereeDeps);
  return translateRefereeResult(result, { candidate: cand, enforceSonarInOk });
}

/**
 * Creates a configured Referee adapter bound to repo/command defaults.
 */
export function createRefereeAdapter(options = {}) {
  return {
    verify(mutant, candidate = {}) {
      const mergedCandidate = {
        runId: options.runId,
        repoDir: options.repoDir,
        baseRef: options.baseRef,
        worktreeDir: options.worktreeDir,
        testCommand: options.testCommand,
        timeoutMs: options.timeoutMs,
        sonarConfig: options.sonarConfig,
        enforceSonarInReferee: options.enforceSonarInReferee ?? false,
        ...candidate,
      };
      const deps = {};
      if (options.runCommand !== undefined) deps.runCommand = options.runCommand;
      if (options.checkSonarGate !== undefined) deps.checkSonarGate = options.checkSonarGate;
      if (options.fetchImpl !== undefined) deps.fetchImpl = options.fetchImpl;
      if (options.timeoutMs !== undefined) deps.timeoutMs = options.timeoutMs;
      return verify(mutant, mergedCandidate, deps);
    },
  };
}
