import { validateAgentWorkflow } from '@future-agi/omega-core/workflow';
import { DEFAULT_CHECKPOINT_PATH, saveCheckpoint } from './omega-checkpoints.js';

export const WORKFLOW_ID = 'test-saboteur-night-shift';
export const WORKFLOW_VERSION = '1.0.0';
export const DEFAULT_MAX_ATTEMPTS = 3; // 1 initial + max 2 retries
export const REQUIRED_VERIFICATION_RUNS = 3;

/**
 * Builds the Test Saboteur AgentWorkflow graph conforming to
 * `@future-agi/omega-core/workflow` declarations.
 *
 * Handlers are injected externally at runtime; this module never imports
 * teammate agent adapters directly.
 */
export function buildTestSaboteurWorkflow({
  id = WORKFLOW_ID,
  name = 'Test Saboteur Night Shift',
  version = WORKFLOW_VERSION,
  autoMerge = false,
  maxAttempts = DEFAULT_MAX_ATTEMPTS,
  runnerTimeoutMs = 30_000,
  writerTimeoutMs = 135_000,
  refereeTimeoutMs = 180_000,
  sonarTimeoutMs = 180_000,
  githubTimeoutMs = 60_000,
} = {}) {
  const safeMaxPasses =
    Number.isInteger(maxAttempts) && maxAttempts >= 1 ? maxAttempts : DEFAULT_MAX_ATTEMPTS;

  const nodes = [
    {
      id: 'input',
      kind: 'input',
      label: 'Run Input',
      description: 'Provides mutant context and runtime safety flags.',
    },
    {
      id: 'saboteur',
      kind: 'tool',
      label: 'Saboteur',
      config: {
        tool: 'saboteur_generate',
        timeout: { runMs: runnerTimeoutMs },
      },
    },
    {
      id: 'runner',
      kind: 'tool',
      label: 'Runner',
      config: {
        tool: 'runner_execute',
        timeout: { runMs: runnerTimeoutMs },
      },
    },
    {
      id: 'runner_decision',
      kind: 'decision',
      label: 'Classify Mutant Outcome',
    },
    {
      id: 'writer',
      kind: 'tool',
      label: 'Test Writer',
      config: {
        tool: 'writer_generate_test',
        timeout: { runMs: writerTimeoutMs },
      },
    },
    {
      id: 'referee',
      kind: 'tool',
      label: 'Referee',
      config: {
        tool: 'referee_verify',
        timeout: { runMs: refereeTimeoutMs },
      },
    },
    {
      id: 'referee_decision',
      kind: 'decision',
      label: 'Referee Verdict Gate',
    },
    {
      id: 'github_checks',
      kind: 'tool',
      label: 'GitHub PR Checks',
      config: {
        tool: 'github_check_pr',
        timeout: { runMs: githubTimeoutMs },
      },
    },
    {
      id: 'sonarqube_gate',
      kind: 'tool',
      label: 'SonarQube Quality Gate',
      config: {
        tool: 'sonarqube_check_gate',
        timeout: { runMs: sonarTimeoutMs },
      },
    },
    {
      id: 'merge_decision',
      kind: 'decision',
      label: 'AUTO_MERGE Policy Gate',
    },
    {
      id: 'merge_pr',
      kind: 'tool',
      label: 'Merge PR',
      config: {
        tool: 'github_merge_pr',
        timeout: { runMs: githubTimeoutMs },
      },
    },
    {
      id: 'ready_to_merge',
      kind: 'decision',
      label: 'Ready to Merge (Human Approval)',
    },
    {
      id: 'needs_you',
      kind: 'decision',
      label: 'Needs Human Review',
    },
    {
      id: 'reporter',
      kind: 'tool',
      label: 'Reporter',
      config: {
        tool: 'reporter_generate',
        timeout: { runMs: 60_000 },
      },
    },
    {
      id: 'output',
      kind: 'output',
      label: 'Workflow Output',
      config: {
        outputFrom: 'reporter',
      },
    },
  ];

  const edges = [
    { id: 'e-input-saboteur', source: 'input', target: 'saboteur', kind: 'next' },
    { id: 'e-saboteur-runner', source: 'saboteur', target: 'runner', kind: 'next' },
    { id: 'e-saboteur-error', source: 'saboteur', target: 'needs_you', kind: 'error' },

    { id: 'e-runner-decision', source: 'runner', target: 'runner_decision', kind: 'next' },
    { id: 'e-runner-error', source: 'runner', target: 'needs_you', kind: 'error' },

    {
      id: 'e-runner-caught',
      source: 'runner_decision',
      target: 'reporter',
      kind: 'branch',
      condition: { path: 'output.status', equals: 'caught' },
    },
    {
      id: 'e-runner-equivalent',
      source: 'runner_decision',
      target: 'reporter',
      kind: 'branch',
      condition: { path: 'output.status', equals: 'equivalent' },
    },
    {
      id: 'e-runner-survived',
      source: 'runner_decision',
      target: 'writer',
      kind: 'branch',
      condition: { path: 'output.status', equals: 'survived' },
    },
    {
      id: 'e-runner-fallback',
      source: 'runner_decision',
      target: 'needs_you',
      kind: 'fallback',
    },

    { id: 'e-writer-referee', source: 'writer', target: 'referee', kind: 'next' },
    { id: 'e-writer-error', source: 'writer', target: 'needs_you', kind: 'error' },

    { id: 'e-referee-decision', source: 'referee', target: 'referee_decision', kind: 'next' },
    { id: 'e-referee-error', source: 'referee', target: 'needs_you', kind: 'error' },

    {
      id: 'e-referee-retry-loop',
      source: 'referee_decision',
      target: 'writer',
      kind: 'branch',
      loop: {
        until: {
          all: [
            { path: 'output.ok', equals: true },
            { path: 'output.runs', equals: REQUIRED_VERIFICATION_RUNS },
            { path: 'output.diffClean', equals: true },
          ],
        },
        maxPasses: safeMaxPasses,
      },
    },
    {
      id: 'e-referee-pass',
      source: 'referee_decision',
      target: 'github_checks',
      kind: 'branch',
      condition: {
        all: [
          { path: 'output.ok', equals: true },
          { path: 'output.runs', equals: REQUIRED_VERIFICATION_RUNS },
          { path: 'output.diffClean', equals: true },
        ],
      },
    },
    {
      id: 'e-referee-fallback',
      source: 'referee_decision',
      target: 'needs_you',
      kind: 'fallback',
    },

    {
      id: 'e-github-pass',
      source: 'github_checks',
      target: 'sonarqube_gate',
      kind: 'branch',
      condition: { path: 'output.status', equals: 'pass' },
    },
    { id: 'e-github-fallback', source: 'github_checks', target: 'needs_you', kind: 'fallback' },
    { id: 'e-github-error', source: 'github_checks', target: 'needs_you', kind: 'error' },

    {
      id: 'e-sonar-pass',
      source: 'sonarqube_gate',
      target: 'merge_decision',
      kind: 'branch',
      condition: { path: 'output.status', equals: 'pass' },
    },
    { id: 'e-sonar-fallback', source: 'sonarqube_gate', target: 'needs_you', kind: 'fallback' },
    { id: 'e-sonar-error', source: 'sonarqube_gate', target: 'needs_you', kind: 'error' },

    {
      id: 'e-merge-auto',
      source: 'merge_decision',
      target: 'merge_pr',
      kind: 'branch',
      condition: { path: 'output.autoMerge', equals: true },
    },
    {
      id: 'e-merge-manual',
      source: 'merge_decision',
      target: 'ready_to_merge',
      kind: 'fallback',
    },

    {
      id: 'e-merge-ok',
      source: 'merge_pr',
      target: 'reporter',
      kind: 'branch',
      condition: { path: 'output.merged', equals: true },
    },
    { id: 'e-merge-fallback', source: 'merge_pr', target: 'needs_you', kind: 'fallback' },
    { id: 'e-merge-error', source: 'merge_pr', target: 'needs_you', kind: 'error' },

    { id: 'e-ready-reporter', source: 'ready_to_merge', target: 'reporter', kind: 'branch' },
    { id: 'e-needs-reporter', source: 'needs_you', target: 'reporter', kind: 'branch' },

    { id: 'e-reporter-output', source: 'reporter', target: 'output', kind: 'next' },
    { id: 'e-reporter-error', source: 'reporter', target: 'output', kind: 'error' },
  ];

  return {
    id,
    name,
    version,
    description: 'Crash-safe five-agent mutation-testing workflow with strict quality gates.',
    entryNodeIds: ['input'],
    outputNodeId: 'output',
    nodes,
    edges,
    metadata: {
      autoMerge: Boolean(autoMerge),
      maxAttempts: safeMaxPasses,
      requiredVerificationRuns: REQUIRED_VERIFICATION_RUNS,
    },
  };
}

/**
 * Validates a workflow graph using Omega's official `validateAgentWorkflow`.
 */
export function validateTestSaboteurWorkflow(workflow) {
  const issues = validateAgentWorkflow(workflow);
  const errors = issues.filter((issue) => issue.severity === 'error');
  const warnings = issues.filter((issue) => issue.severity === 'warning');
  return {
    valid: errors.length === 0,
    errors,
    warnings,
    issues,
  };
}

/**
 * Executes the single-mutant workflow path using injected handlers and records
 * atomic checkpoints at each stage. Does not require live Omega runtime or
 * teammate imports.
 */
export async function executeMutantWorkflow({
  runId,
  mutant,
  handlers,
  autoMerge = false,
  maxAttempts = DEFAULT_MAX_ATTEMPTS,
  checkpointPath = DEFAULT_CHECKPOINT_PATH,
  workflow = buildTestSaboteurWorkflow({ autoMerge, maxAttempts }),
} = {}) {
  const validation = validateTestSaboteurWorkflow(workflow);
  if (!validation.valid) {
    throw new Error(
      `Invalid Omega workflow graph: ${validation.errors.map((e) => e.message).join('; ')}`,
    );
  }
  if (!handlers?.runner || !handlers?.writer || !handlers?.referee || !handlers?.githubChecks || !handlers?.sonarGate) {
    throw new Error(
      'Missing required injected handlers: runner, writer, referee, githubChecks, sonarGate.',
    );
  }

  const recordCheckpoint = async (stage, details = {}) => {
    if (!runId) return;
    await saveCheckpoint(
      {
        runId,
        workflowId: workflow.id,
        stage,
        mutantId: mutant?.id ?? null,
        details,
      },
      checkpointPath,
    );
  };

  let status = 'needs_you';
  let reason = null;
  let attempts = 0;
  let branch = null;
  let pr = null;
  let worktreeDir = null;

  const finalize = async () => {
    await recordCheckpoint(status, { attempts, branch, pr, reason });
    let report = null;
    if (handlers.reporter) {
      try {
        report = await handlers.reporter({ runId, mutantId: mutant?.id ?? null, status, attempts, branch, pr, reason });
      } catch (err) {
        report = { ok: false, error: err?.message || 'reporter failed' };
      }
    }
    return { status, mutantId: mutant?.id ?? null, attempts, branch, pr, reason, report };
  };

  await recordCheckpoint('runner');
  const runResult = await handlers.runner(mutant);

  if (runResult?.status === 'caught') {
    status = 'caught';
    return finalize();
  }
  if (runResult?.status === 'equivalent') {
    status = 'equivalent';
    reason = runResult.reason || 'suspected equivalent mutant';
    return finalize();
  }
  if (runResult?.status !== 'survived') {
    status = 'needs_you';
    reason = runResult?.error || `unexpected runner status: ${runResult?.status || 'missing'}`;
    return finalize();
  }

  let verdict = null;
  while (attempts < maxAttempts) {
    attempts += 1;
    await recordCheckpoint('writer', { attempts, branch, pr });
    const writeResult = await handlers.writer(mutant, { attempt: attempts, existingBranch: branch, existingPr: pr, lastReason: reason });

    if (!writeResult?.ok) {
      reason = writeResult?.error || 'writer failed';
      if (attempts >= maxAttempts) {
        status = 'needs_you';
        return finalize();
      }
      continue;
    }

    branch = writeResult.branch ?? branch;
    pr = writeResult.pr ?? pr;
    worktreeDir = writeResult.worktreeDir ?? worktreeDir;

    await recordCheckpoint('referee', { attempts, branch, pr });
    verdict = await handlers.referee(mutant, { branch, pr, attempts, worktreeDir });

    if (
      verdict?.ok === true &&
      verdict?.runs === REQUIRED_VERIFICATION_RUNS &&
      verdict?.diffClean === true
    ) {
      break;
    }

    reason = verdict?.reason || 'referee rejected candidate';
    if (attempts >= maxAttempts) {
      status = 'needs_you';
      return finalize();
    }
  }

  if (!pr && typeof handlers.openPr === 'function') {
    await recordCheckpoint('open_pr', { attempts, branch, pr });
    const prResult = await handlers.openPr({ mutant, branch, worktreeDir });
    if (!prResult?.ok || !Number.isInteger(prResult?.pr) || prResult.pr <= 0) {
      status = 'needs_you';
      reason = prResult?.reason || prResult?.error || 'Failed to open or reuse GitHub PR';
      return finalize();
    }
    pr = prResult.pr;
    branch = prResult.branch ?? branch;
  }

  if (!pr) {
    status = 'needs_you';
    reason = 'PR number is required before GitHub checks and SonarQube gate';
    return finalize();
  }

  await recordCheckpoint('github_checks', { attempts, branch, pr });
  const ghResult = await handlers.githubChecks({ mutant, branch, pr });
  if (ghResult?.status !== 'pass') {
    status = 'needs_you';
    reason = ghResult?.reason || `GitHub PR checks not passed (${ghResult?.status || 'missing'})`;
    return finalize();
  }

  await recordCheckpoint('sonarqube_gate', { attempts, branch, pr });
  const sonarResult = await handlers.sonarGate({ mutant, branch, pr });
  if (sonarResult?.status !== 'pass') {
    status = 'needs_you';
    reason = sonarResult?.reason || `SonarQube quality gate not passed (${sonarResult?.status || 'missing'})`;
    return finalize();
  }

  if (!autoMerge) {
    status = 'ready_to_merge';
    reason = 'all checks passed; AUTO_MERGE=false';
    return finalize();
  }

  if (typeof handlers.mergePr !== 'function') {
    status = 'needs_you';
    reason = 'AUTO_MERGE=true but no mergePr handler provided';
    return finalize();
  }

  await recordCheckpoint('merge_pr', { attempts, branch, pr });
  const mergeResult = await handlers.mergePr({ mutant, branch, pr });
  if (mergeResult?.merged === true) {
    status = 'merged';
    reason = null;
    return finalize();
  }

  status = 'needs_you';
  reason = mergeResult?.reason || 'merge was not confirmed';
  return finalize();
}
