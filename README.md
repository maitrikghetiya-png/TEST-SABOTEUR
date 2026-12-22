# TEST-SABOTEUR

> My agents break my code at night so real bugs can't hide in the morning.

An unattended, restartable mutation-testing agent crew built with **Node.js (ES modules)**, **Omega** (`@future-agi/omega-core`, `@future-agi/omega-sdk`, `@future-agi/omega-memory`), **Tirion CLI**, **GitHub**, and **SonarQube Cloud**.

## Architecture

Five agents run in a crash-safe sequential workflow:

1. **Saboteur** (Member 2 — Pratyush): AST-parses target code and generates deterministic mutants.
2. **Runner** (Member 2 — Pratyush): Applies each mutant in a disposable temp copy, runs tests, returns `caught` or `survived`.
3. **Test Writer** (Member 3 — Shubham): Calls `tirion --prompt` for each `survived` mutant on a dedicated branch, editing `tests/` only.
4. **Referee** (Member 3 — Shubham): Verifies the candidate test passes original code, fails the mutant with `ERR_ASSERTION` across **3 repeated runs**, respects diff limits (no `.skip`, `.only`, `NOSONAR`, removed tests), and checks the SonarQube quality gate.
5. **Reporter** (Member 3 — Shubham): Generates `runs/report.html` from saved state and logs.

**Orchestrator, State, Logging & Safety (Member 1 — Maitrik)** coordinates all five agents, enforces retries and crash recovery, and applies the safe merge policy.

## Merge Safety Policy

`AUTO_MERGE=false` **by default**.

When Referee approval, SonarQube quality gate, and GitHub PR checks all pass:
- `AUTO_MERGE=false` (default): stops at `ready_to_merge` for human approval.
- `AUTO_MERGE=true`: invokes the merge handler and verifies `merged`.

A failed or missing Referee verdict, SonarQube quality gate, or GitHub PR check **always** blocks merging and routes the mutant to `needs_you` (after max 2 retries on Referee rejection).

## Setup

Requires **Node.js 22.18+**.

```bash
cp .env.example .env
# Fill in your real credentials locally; never commit .env
```

Install dependencies once accounts/packages are ready:

```bash
npm i -g @future-agi/omega
omega setup
npm install @future-agi/omega-core @future-agi/omega-sdk @future-agi/omega-memory acorn acorn-walk
```

## Commands

```bash
# Run unit tests (Member 1 core runs with Node built-in test runner)
npm test

# Run Member 1 tests specifically
npm run test:member1

# Start or resume the orchestrator
npm start
```

## State & Crash Recovery

Progress is persisted atomically (`state/progress.json.tmp` → rename) after every transition:

```text
queued -> testing -> caught
                  -> survived -> writing -> verifying -> ready_to_merge -> merged
                                                      -> needs_you
```

On restart:
- Stale `saboteur-*` temporary directories in `os.tmpdir()` are cleaned up.
- Completed mutants (`caught`, `merged`, `ready_to_merge`, `needs_you`) are skipped.
- Unfinished mutants resume from their last saved step without duplicating branches or PRs.
- Timestamped events are appended to `runs/night-shift.log` without logging secrets.

## Optional Make.com Hook

If `MAKE_WEBHOOK_URL` is configured, the orchestrator sends a non-blocking, secret-free JSON summary on run completion or `needs_you` events. The core workflow runs cleanly without Make.com.

## Documentation

- [docs/architecture.md](docs/architecture.md) — frozen team contracts, state transitions, and integration boundaries.

## Tools Used

- Node.js + built-in `node:test`
- Omega (`@future-agi/omega-core`, `@future-agi/omega-sdk`, `@future-agi/omega-memory`) — *pending setup*
- Tirion CLI — *pending setup*
- SonarQube Cloud — *pending setup*
- Make.com (optional post-MVP webhook)
- Google Antigravity (development environment)
