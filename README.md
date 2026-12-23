# TEST-SABOTEUR

**An AI-powered mutation testing orchestration system.**

TEST-SABOTEUR is an unattended, restartable mutation-testing agent crew built on **Node.js (ES modules)**, **Omega** (`@future-agi/omega-core`, `@future-agi/omega-sdk`, `@future-agi/omega-memory`), **Tirion CLI**, **GitHub**, and **SonarQube Cloud**. It injects controlled faults into JavaScript source code, identifies gaps in existing test suites, generates regression tests in isolated Git worktrees, verifies them across three independent assertion-failure runs, and gates pull requests behind strict CI and quality checks.

![Node.js](https://img.shields.io/badge/Node.js-%3E%3D22.18.0-339933?logo=node.js&logoColor=white)
![License](https://img.shields.io/badge/License-MIT-blue)
![Tests](https://img.shields.io/badge/Dev%20Tests-199%20passing%20(34%20suites)-brightgreen)
![Auto%20Merge](https://img.shields.io/badge/AUTO__MERGE-false%20(safe%20default)-orange)

## Table of Contents

- [The Problem](#the-problem)
- [How TEST-SABOTEUR Works](#how-test-saboteur-works)
- [Features](#features)
- [Agent Documentation](#agent-documentation)
- [Installation](#installation)
- [Configuration](#configuration)
- [How to Run the Agents](#how-to-run-the-agents)
- [Omega Orchestration and Safety](#omega-orchestration-and-safety)
- [Testing and Verification](#testing-and-verification)
- [SonarQube Cloud](#sonarqube-cloud)
- [Autonomous Run Log](#autonomous-run-log)
- [Demo Video](#demo-video)
- [Pull-the-Plug Test](#pull-the-plug-test)
- [Feedback Form](#feedback-form)
- [Roadmap and Limitations](#roadmap-and-limitations)
- [Contributors and License](#contributors-and-license)

---

## The Problem

Conventional unit test suites often report high line or branch coverage while still missing real boundary bugs, inverted conditions, or weak assertions. A test that executes a line without asserting its exact behavior passes even when the underlying logic is broken.

Mutation testing measures test effectiveness directly: it injects small, deterministic syntactic faults (**mutants** such as `>` → `>=`, `+` → `-`, or `&&` → `||`) into the application code and runs the test suite against each mutant. If the tests still pass, the mutant **survived** and exposed a real gap in test coverage.

---

## How TEST-SABOTEUR Works

TEST-SABOTEUR runs a crash-safe sequential pipeline:

`Saboteur → Runner → Writer → Referee → GitHub PR → GitHub Checks → SonarQube → Reporter`

- **Saboteur** (`src/agents/saboteur-adapter.js`, `src/agents/saboteur.js`): AST-parses target JavaScript files with `acorn` and `acorn-walk` to introduce deterministic, single-operator mutations.
- **Runner** (`src/agents/runner-adapter.js`, `src/agents/runner.js`): Executes the existing test suite against each mutant in an isolated temporary copy and classifies outcomes as `caught`, `survived`, `equivalent`, or `invalid`.
- **Writer** (`src/agents/writer.js`, `src/writer.js`): Invokes `tirion --prompt` in an isolated Git worktree for each `survived` mutant to write candidate tests without touching application source files.
- **Referee** (`src/agents/referee.js`, `src/referee.js`): Validates that original tests pass, the mutant fails with a genuine assertion failure across **3 independent verification runs**, and the candidate diff modifies only test files without `.skip`, `.only`, `NOSONAR`, or weakened assertions.
- **GitHub PR & Checks** (`src/orchestrator.js`, `src/integrations/github.js`): Stages and pushes only verified test files on the candidate branch, opens or reuses a pull request via `openOrReusePr()`, and checks live PR check-runs via `checkPrChecks()`.
- **SonarQube Gate** (`src/orchestrator.js`, `src/referee.js`): Queries SonarQube Cloud PR quality-gate status via `fetchSonarQualityGate()` as a separate stage.
- **Reporter** (`src/agents/reporter.js`, `src/report.js`): Normalizes persisted state and logs into a self-contained HTML summary at `runs/report.html`.
- **Omega & Orchestrator** (`src/workflows/omega-workflow.js`, `src/workflows/omega-checkpoints.js`, `src/orchestrator.js`): Defines and validates the Omega `AgentWorkflow` graph, persists atomic checkpoints (`state/progress.json` and `state/omega-checkpoints.json`), enforces retry bounds, and gates merging behind five mandatory conditions.

```mermaid
flowchart LR
  S["Saboteur<br/>(AST Mutants)"] --> R["Runner<br/>(Isolated Test Run)"]
  R -->|caught / equivalent| REP["Reporter<br/>(runs/report.html)"]
  R -->|survived| W["Writer<br/>(Tirion in Worktree)"]
  W --> REF["Referee<br/>(3 Runs + Diff Integrity)"]
  REF -->|rejected, attempts < 3| W
  REF -->|rejected, attempts = 3| NY["needs_you<br/>(Human Review)"]
  REF -->|ok, runs=3, diffClean| PR["Push Test Files &<br/>openOrReusePr()"]
  PR --> GHC["GitHub PR Checks"]
  GHC -->|fail / pending / missing| NY
  GHC -->|pass| SQ["SonarQube Quality Gate"]
  SQ -->|fail / pending / missing| NY
  SQ -->|pass| MD{"AUTO_MERGE?"}
  MD -->|false (default)| RTM["ready_to_merge"]
  MD -->|true (5 gates pass)| MP["mergePr()"]
  RTM --> REP
  MP --> REP
  NY --> REP
```

---

## Features

| Capability | Verification Level | Notes |
| --- | --- | --- |
| Deterministic AST mutant generation (`acorn`) | Locally tested | Verified on `demo/src` and unit tests |
| Isolated temp-directory Runner (`caught` / `survived` / `invalid`) | Locally tested | Strips `NODE_TEST_CONTEXT`, cleans up temp dirs |
| Atomic state (`state/progress.json`) & Omega checkpoint sidecar | Locally tested | Temp-file + `fsync` + `rename`, corrupt-JSON safe |
| Safe candidate branch push (`pushCandidateBranch`) | Locally tested | Tested against disposable local bare Git remotes; blocks `.env` & non-test files |
| HTML report generation (`runs/report.html`) | Locally tested | Escapes HTML, excludes `equivalent` from denominator |
| Writer test generation via `tirion --prompt` | Mocked integration | Tested with mocked CLI runner; live `tirion` auth pending |
| Referee 3-run verification & diff integrity checks | Locally tested + mocked | Real worktree diff checks tested; SonarQube HTTP mocked |
| GitHub PR open/reuse, checks, and 5-gate `mergePr()` | Mocked integration | Tested with mocked GitHub REST responses |
| SonarQube Cloud PR quality-gate polling | Mocked integration | Tested with mocked HTTP responses (pass/fail/pending/401/timeout) |
| Live end-to-end run (Tirion + GitHub + SonarQube) | Not yet verified live | Requires live tokens and authenticated `tirion` CLI |

---

## Agent Documentation

| Agent | Responsibility | Input | Output | Source Files |
| --- | --- | --- | --- | --- |
| **Saboteur** | Discovers JS files and generates deterministic single-operator AST mutants | `{ projectDir, sourceDir, skipIds }` | `Array<Mutant>` (`id`, `filePath`, `file`, `change`, `diff`, `line`, `column`) | `src/agents/saboteur-adapter.js`, `src/agents/saboteur.js` |
| **Runner** | Applies one mutant in an isolated temp copy and runs the project test suite | `mutant` (`generateMutants()` item) | `{ status, diagnostics, error }` (`caught`, `survived`, `equivalent`, `invalid`) | `src/agents/runner-adapter.js`, `src/agents/runner.js` |
| **Writer** | Runs `tirion --prompt` in an isolated Git worktree to generate test-only fixes | `(mutant, context)` (`repoDir`, `baseRef`, `attempt`, `lastReason`, `timeoutMs`) | `{ ok, id, branch, worktreeDir, changedFiles, testFilesChanged, error }` | `src/agents/writer.js`, `src/writer.js` |
| **Referee** | Verifies original tests pass, mutant fails with assertion error 3 times, and diff is clean | `(mutant, candidate)` (`repoDir`, `baseRef`, `worktreeDir`, `attempts`) | `{ ok, runs, diffClean, sonarGate, githubChecks, reason, feedbackForWriter }` | `src/agents/referee.js`, `src/referee.js` |
| **Reporter** | Converts flat `state/progress.json` records + logs into metrics and writes `runs/report.html` | `{ state, logPath, reportPath }` | `{ ok, reportPath, metrics, warnings }` | `src/agents/reporter.js`, `src/report.js` |
| **Omega** | Validates workflow graph, runs single-mutant pipeline, and records crash-safe checkpoints | `{ runId, mutant, handlers, autoMerge, maxAttempts, checkpointPath }` | `{ status, mutantId, attempts, branch, pr, reason, report }` | `src/workflows/omega-workflow.js`, `src/workflows/omega-checkpoints.js`, `src/orchestrator.js` |

---

## Installation

### Prerequisites

- **Node.js `>=22.18.0`** (verified with `v22.23.5`)
- **npm** (verified with `10.9.9`)
- **Git** (worktree support required)
- **Tirion CLI** (for live Writer execution)

### Setup

```bash
git clone https://github.com/maitrikghetiya-png/TEST-SABOTEUR.git
cd TEST-SABOTEUR
npm install
```

Install and configure **Tirion CLI** and **Omega** per your local environment before running live Writer steps (the repository defaults to `TIRION_COMMAND=tirion`, falling back to `~/.local/bin/tirion` if not on `PATH`).

---

## Configuration

Copy `.env.example` to `.env` and populate values locally. **Never commit `.env` or real tokens.**

```bash
cp .env.example .env
```

| Variable | Default / Example | Purpose |
| --- | --- | --- |
| `NODE_ENV` | `development` | Runtime environment label |
| `AUTO_MERGE` | `false` | Must remain `false` for human-approved merges (`ready_to_merge`) |
| `OMEGA_ENABLED` | `false` | Controls Omega runtime activation (safety flag; keep `false` until live-verified) |
| `MAX_RETRIES` | `2` | Retries after initial attempt (`1 + 2 = 3` total attempts) |
| `RUNNER_TIMEOUT_MS` | `30000` | Timeout per Runner execution (ms) |
| `WRITER_TIMEOUT_MS` | `600000` | Fallback Writer timeout (ms) |
| `SONARQUBE_TIMEOUT_MS` | `180000` | Max SonarQube polling budget (ms) |
| `GITHUB_TOKEN` | *(required for live)* | GitHub token for PR creation, check-runs, and merge |
| `GITHUB_OWNER` | `maitrikghetiya-png` | Target GitHub repository owner |
| `GITHUB_REPO` | `TEST-SABOTEUR` | Target GitHub repository name |
| `GITHUB_BASE_BRANCH` | `main` | Base branch for opened PRs |
| `SONARQUBE_TOKEN` | *(required for live)* | SonarQube Cloud API token |
| `SONARQUBE_ORGANIZATION` | *(required for live)* | SonarQube Cloud organization key |
| `SONARQUBE_PROJECT_KEY` | *(required for live)* | SonarQube Cloud project key |
| `SONARQUBE_HOST_URL` | `https://sonarcloud.io` | SonarQube Cloud API base URL |
| `TIRION_COMMAND` | `tirion` | Tirion CLI executable name or path |
| `TIRION_TIMEOUT` | `120` | Tirion execution timeout in seconds |
| `TIRION_REASONING_EFFORT` | `low` | Tirion reasoning effort flag |
| `TIRION_PERMISSION_MODE` | `fail-on-ask` | Non-interactive Tirion permission mode |
| `MAKE_WEBHOOK_URL` | *(optional)* | Optional secret-free run summary webhook |

**Why `AUTO_MERGE` is `false` by default:** AI-generated tests must never be merged into protected branches automatically without human review. When all five safety gates pass, the orchestrator stops at `ready_to_merge` so a maintainer can inspect and merge the PR manually.

---

## How to Run the Agents

### 1. Run the Full Automated Test Suite (Local + Mocked)

```bash
npm run test:all
```

Runs `test/**/*.test.js`, `tests/**/*.test.js`, and `demo/test/**/*.test.js` using Node's built-in test runner (`node --test`). No external credentials or network calls are required.

### 2. Run the Local Mocked Dry Run

```bash
node scripts/local-dry-run.js
```

Executes 6 isolated, deterministic mocked scenarios (`happy_path_auto_merge_false`, `github_checks_failed`, `sonarqube_gate_missing`, `referee_unclean_diff`, `writer_failed`, `checkpoint_recovery`) against temporary directories using `runOrchestrator()`, verifying `mergeCalls: 0` across all scenarios.

### 3. Run the Live Orchestrator (`src/orchestrator.js`)

> **Prerequisite:** Live execution requires valid `GITHUB_TOKEN`, `GITHUB_OWNER`, `GITHUB_REPO`, `SONARQUBE_TOKEN`, `SONARQUBE_ORGANIZATION`, `SONARQUBE_PROJECT_KEY`, and an authenticated `tirion` CLI. `validateEnv()` will fail fast if required live variables are missing.

```bash
npm start
```

- Persists progress atomically to `state/progress.json`.
- Appends timestamped events (with secrets redacted) to `runs/night-shift.log`.
- Writes the final HTML summary to `runs/report.html`.

### 4. View the HTML Report

After a run generates `runs/report.html` (or from `Reporter.generate()`), open it in any browser:

```bash
open runs/report.html
```

---

## Omega Orchestration and Safety

The workflow graph in `src/workflows/omega-workflow.js` is validated with `validateAgentWorkflow()` from `@future-agi/omega-core/workflow`.

- **Atomic Checkpoints:** `state/progress.json` (`src/state.js`) and `state/omega-checkpoints.json` (`src/workflows/omega-checkpoints.js`) write to a `.tmp` file, call `fsync`, and atomically `rename`. Corrupt JSON files are reported explicitly and never silently overwritten.
- **Retry Limit:** Bounded to **3 total attempts** (`1` initial + `MAX_RETRIES=2` retries). Exceeding 3 attempts routes the mutant to `needs_you`.
- **Safe Candidate Push:** `pushCandidateBranch()` in `src/orchestrator.js` refuses protected branches (`main`, `master`, `develop`), refuses pre-existing staged changes, rejects `.env`/logs/non-test files, never uses `git add -A` or `--force`, and scrubs secrets from error output.
- **Five Mandatory Merge Approval Gates** (`isMergeApproved()` in `src/orchestrator.js` and `mergePr()` in `src/integrations/github.js`):
  1. `ok === true` (Referee accepted original tests + mutant kill + integrity)
  2. `runs === 3` (exactly 3 independent verification runs failed via assertion failure)
  3. `diffClean === true` (only test files modified; no `.skip`, `.only`, `NOSONAR`, or weakened tests)
  4. `sonarGate === 'pass'` (SonarQube Cloud PR quality gate returned `OK`)
  5. `githubChecks === 'pass'` (live GitHub PR check-runs completed with `success`)
- **Fail-Closed Policy:** Missing, `pending`, timed-out, or failed gates always route to `needs_you` and block merging. `AUTO_MERGE=false` routes approved PRs to `ready_to_merge` without calling `mergePr()`.

---

## Testing and Verification

Development verification results recorded on branch `feature/final-agent-adapters` (subject to change as the codebase evolves):

- **`npm run test:all`:** **199 passing tests** across **34 test suites** (`0` failed, `0` skipped)
- **`node scripts/local-dry-run.js`:** **6/6 mocked dry-run scenarios** passing with `mergeCalls: 0`
- **`git diff --check`:** Clean

---

## SonarQube Cloud

- **Configured Project Key:** `Pratyushsharma28_TEST-SABOTEUR` (organization: `pratyushsharma28`, configured in `sonar-project.properties` and `.github/workflows/sonarqube.yml`)
- **SonarQube Cloud Project Link:** [https://sonarcloud.io/project/overview?id=Pratyushsharma28_TEST-SABOTEUR](https://sonarcloud.io/project/overview?id=Pratyushsharma28_TEST-SABOTEUR)
- **Status:** Main branch SonarQube Cloud quality gate: awaiting verification.

---

## Autonomous Run Log

- **Six-hour autonomous execution evidence:** pending.
- **Expected log location:** `runs/night-shift.log` (with persisted state in `state/progress.json` and summary output in `runs/report.html`).

---

## Demo Video

- **Demo video URL:** *Pending recording (target: ≤ 3 minutes showing Tirion building/generating tests, autonomous agent execution, and the pull-the-plug recovery test).*

---

## Pull-the-Plug Test

TEST-SABOTEUR is designed to survive abrupt process termination mid-run:

- Every mutant state transition is persisted atomically to `state/progress.json` and `state/omega-checkpoints.json`.
- On restart, `runOrchestrator()` cleans up stale `saboteur-*` temp directories and unused worktrees, skips terminal mutants (`caught`, `equivalent`, `ready_to_merge`, `merged`, `needs_you`), and resumes unfinished mutants from their last persisted step.
- **Current status:** Checkpoint persistence and recovery are verified in automated mocked tests (`tests/state/`, `tests/workflows/omega-workflow.test.js`, `tests/workflows/end-to-end-integration.test.js`, `scripts/local-dry-run.js`). **Live interruption testing with an active Tirion/GitHub run is pending.**

---

## Feedback Form

- **Feedback form URL:** *Pending submission*
- **Tirion & Omega Feedback Notes (to be completed upon final submission):**
  - **What worked:** *(pending final live run notes)*
  - **What broke:** *(pending final live run notes)*
  - **What is missing:** *(pending final live run notes)*

---

## Roadmap and Limitations

Remaining items before full live production sign-off:

1. **Authenticated Tirion CLI execution:** Verify non-interactive `tirion --prompt` runs end-to-end against a real repository.
2. **Real GitHub PR & CI verification:** Exercise `pushCandidateBranch()`, `openOrReusePr()`, and `checkPrChecks()` with live `GITHUB_TOKEN` permissions.
3. **Real SonarQube Cloud quality gate:** Verify `SONARQUBE_TOKEN` and confirm a passing quality gate on `main` and PRs.
4. **Six-hour autonomous run evidence:** Capture a genuine, timestamped 6+ hour `runs/night-shift.log`.
5. **Live pull-the-plug demonstration:** Record process interruption and clean resume in the demo video.

---

## Contributors and License

- **Contributors** (from repository Git history):
  - **Maitrik Ghetiya** (`maitrikghetiya-png`) — Orchestrator, State, Omega Workflow, Checkpoints, GitHub Integration
  - **Pratyush** (`Pratyushsharma28`) — Saboteur, Runner, SonarQube CI Integration
  - **Shubham Mehta** (`Shubhammehta707`) — Test Writer, Referee, Reporter
- **License:** `MIT` (declared in `package.json`).
