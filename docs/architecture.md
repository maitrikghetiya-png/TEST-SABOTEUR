# TEST-SABOTEUR Architecture & Shared Contracts

**Owner of this document:** Member 1 — Maitrik Ghetiya (Integration Lead & Orchestrator)

## 1. Team Ownership

| Member | Branch | Files |
|---|---|---|
| Maitrik Ghetiya (Member 1) | `feature/orchestrator-state` | `src/orchestrator.js`, `src/state.js`, `src/logger.js`, `src/config.js`, `src/integrations/make-hook.js`, `tests/{state,logger,config,orchestrator}/`, `docs/architecture.md` |
| Pratyush Sharma (Member 2) | `feature/saboteur-runner` | `demo-app/`, `src/mutate.js`, `src/run.js`, `src/agents/saboteur.js`, `src/agents/runner.js` |
| Shubham Mehta (Member 3) | `feature/writer-referee-report` | `src/writer.js`, `src/referee.js`, `src/report.js`, `src/agents/writer.js`, `src/agents/referee.js`, `src/agents/reporter.js` |

## 2. Mutant Record (`state/progress.json`)

Each entry is keyed by its deterministic mutant ID (`file:offset:to`):

```json
{
  "src/score.js:42:>=": {
    "id": "src/score.js:42:>=",
    "file": "src/score.js",
    "line": 2,
    "change": "> to >=",
    "step": "queued",
    "attempts": 0,
    "branch": null,
    "pr": null,
    "equivalent": false,
    "reason": null,
    "diagnostics": null,
    "updatedAt": "2026-12-22T10:40:00.000+05:30"
  }
}
```

## 3. Allowed Workflow States & Transitions

Terminal states (skipped on restart): `caught`, `merged`, `ready_to_merge`, `needs_you` (plus `equivalent` if flagged for human review).

```text
queued        -> testing | needs_you
testing       -> caught | survived | equivalent | testing | needs_you
survived      -> writing | needs_you
writing       -> verifying | writing | needs_you
verifying     -> ready_to_merge | merged | writing | needs_you
ready_to_merge -> merged | needs_you
```

## 4. Merge Safety Decision (`AUTO_MERGE=false` by default)

A candidate test may advance past `verifying` **only when all of the following are true**:
1. `referee.ok === true`
2. `referee.runs === 3`
3. `referee.diffClean === true`
4. `referee.sonarGate === 'pass'` (missing/pending/timeout/fail is NEVER a pass)
5. `referee.githubChecks === 'pass'` (missing/pending/timeout/fail is NEVER a pass)

When all five pass:
- `AUTO_MERGE=false` (default): set `step = 'ready_to_merge'` and wait for human approval.
- `AUTO_MERGE=true`: call `mergePr({ mutant, branch, pr })`; only set `step = 'merged'` when the handler returns `{ merged: true }`. Otherwise set `step = 'needs_you'`.

## 5. Module Integration Contracts

### Member 2 — Pratyush (`saboteur`, `runner`)
- `saboteur.generateMutants()` → `Promise<Array<{ id, file, line, change, code? }>>`
- `runner.runMutant(mutant)` → `Promise<{ id, status: 'caught' | 'survived' | 'equivalent' | 'error', exitCode?, durationMs?, diagnostics?, error? }>`

### Member 3 — Shubham (`writer`, `referee`, `reporter`)
- `writer.writeTest(mutant, context)` → `Promise<{ ok, id, branch?, pr?, changedFiles?, error? }>`
  - `context` contains `{ attempt, existingBranch, existingPr, lastReason }`.
- `referee.verify(mutant, candidate)` → `Promise<{ ok, id, reason?, runs, diffClean, sonarGate: 'pass'|'fail'|'missing'|'timeout', githubChecks: 'pass'|'fail'|'missing'|'timeout' }>`
- `reporter.generate({ state, logPath })` → `Promise<{ reportPath }>`

### Optional GitHub Merge Handler (wired at integration time)
- `mergePr({ mutant, branch, pr })` → `Promise<{ merged: boolean, reason?: string }>`

## 6. Optional Make.com Webhook Hook

- Controlled by `MAKE_WEBHOOK_URL` (empty by default).
- Best-effort POST with a 5s timeout.
- Never includes tokens, env values, or source code.
- Errors are logged and never stop or corrupt the orchestrator run.

## 7. Tirion CLI Execution Contract (`src/integrations/tirion-cli.js`)

Verified against `tirion v0.6.0.998` with Google Gemini (`gemini-helium`):

| Env Var | Default | CLI Flag |
|---|---|---|
| `TIRION_COMMAND` | `tirion` (fallback `~/.local/bin/tirion`) | Executable path |
| `TIRION_TIMEOUT` | `120` | `--timeout <seconds>` |
| `TIRION_REASONING_EFFORT` | `low` | `--reasoning-effort <effort>` |
| `TIRION_PERMISSION_MODE` | `fail-on-ask` | `--prompt-permission-mode <mode>` (`allow-and-record` \| `auto-approve-ask` \| `fail-on-ask`) |

Always invoked with `shell: false`, argument array, `--ephemeral`, and `--format jsonl`. No internal retries — orchestrator owns retry limits.

Exit code classification:
- `0`: require valid JSONL `run_outcome` with `data.outcome.status === 'completed'` (empty or malformed output fails as `invalid_output`).
- `143`: `timeout` (`retryable: false`).
- `75`: `connection_error` (`retryable: true`).
- Other non-zero: `cli_error` (`retryable: false`).
- Spawn error (e.g., `ENOENT`): `spawn_error` (`retryable: false`).

## 8. Omega Integration Boundary

`@future-agi/omega-core@1.9.0`, `@future-agi/omega-sdk@1.9.0`, and `@future-agi/omega-memory@1.9.0` are installed. Keep `OMEGA_ENABLED=false` until the five-agent workflow graph is built and verified with `validateAgentWorkflow` from `@future-agi/omega-core/workflow-validation`. The orchestrator explicitly refuses `OMEGA_ENABLED=true` until that graph is wired.
