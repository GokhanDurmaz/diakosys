# Work Checkpoint — post-merge workstreams 3 and 4

**Date:** December 13, 2026
**Status:** Workstreams 1–4 closed. Workstream 3 merged as PR #16 (`e5badd8`). Workstream 4 merged as PR #20 (`0771bf3`, issue #19). Open follow-ups: #17 (mobile Kanban overflow), #18 (lint warning debt).

`origin/main` tip: `0771bf3`. Workstream 3 branch `chore/static-analysis-ci` (commits `ecf4f0f`, `cd85088`, `2bc9e43`, `59c9b11`, `a513f89`), Issue #15, PR https://github.com/GokhanDurmaz/diakosys/pull/16. Workstream 4 branch `chore/artifact-hygiene` (commits `0a1f0c0`, `346d1e0`), Issue #19, PR https://github.com/GokhanDurmaz/diakosys/pull/20.

## Objective

Four ordered workstreams, one Issue + one PR each, PR merged before the next workstream starts, each PR under 2,000 changed code lines:

1. Dynamic breadcrumbs (done: Issue #5, PR #6, `ae7a7cc`).
2. Disposition of all 30 legacy Playwright failures (done: Issues #7/#9/#11/#13, PRs #8/#10/#12/#14).
3. Real static analysis + CI enforcement (Issue #15, PR #16).
4. Classify build artifacts and finalize this checkpoint.

## Confirmed findings (workstream 3)

- No linter and no CI workflow existed; `tsc --noEmit` was the only automated check.
- First type-checked ESLint run: 2,092 backend findings, 150 frontend findings. After `--fix` plus manual work: 0 errors.
- `tsconfig.json` now includes `scripts/**`; that exposed 7 real type errors in `scripts/seed-phase2f-e2e.ts` (fixed by pairing durations with notes and guarding the fixture length).
- Semantic defects found and fixed by lint, not style:
  - `src/runner.ts`, `src/verify.ts`: `setInterval(async () => ...)` and `await adapter.activeSessionId()` (sync method).
  - `src/cli.ts`: `retryTask(...)` unawaited; `await acquireCoordinator(...)` on a sync function; `finally { throw err }` hid the real run error.
  - `src/defaults.ts`: endpoint read in an unawaited async IIFE, so the first call always returned the fallback.
  - `src/workflow.ts`: `discoverAvailableAgents` never awaited `resolveConfig` and always returned `success: false`.
  - Dead code removed: `mapAgentInfo`, `mapV1Agent` (agent-catalog), `findCoveredBehaviour`, `valuePresent`, `PROTOCOL_ENV*`, three interfaces in `src/server/api.ts`, several unused test helpers.
- Rules kept as warnings (documented debt): `no-unsafe-*`, `no-base-to-string`, `restrict-template-expressions`, `prefer-nullish-coalescing`, `prefer-optional-chain`, `require-await`, and `no-floating-promises` in `tests/**` (746 sites). Follow-up: issue #18.
- Only `frontend/e2e/kanban-sse.spec.ts` needs a live backend; every other suite either seeds its own fixture DB or mocks `/api` with `page.route`.
- CI architecture (`origin/main`): four jobs — Repository hygiene, Backend lint/typecheck/tests, Frontend lint/typecheck/build, Playwright e2e (two Chromium projects against a seeded API on port 3001 with `.ci-e2e.db`). The WebKit `mobile` project is not run in CI because of the layout bug in issue #17; the live OpenCode catalog suite in `frontend/e2e/agents.spec.ts` skips itself when no `opencode` binary is on PATH.

## Verification results

| Command | Result |
|---|---|
| CI run 49139054997 (push to `main`, commit `e5badd8`) | Backend lint 0 errors / 1680 warnings, typecheck 0 errors, `npm test` 719 passed / 0 failed; Frontend lint 0 errors / 120 warnings, typecheck 0 errors, build ok; Playwright 353 passed, 13 skipped, 0 failed — all jobs green |
| CI run 49148681188 (PR #20) | Repository hygiene pass ("no generated artifacts tracked"), Backend lint 0 errors / 1680 warnings + typecheck + `npm test`, Frontend lint/typecheck/build pass, Playwright 353 passed / 13 skipped / 0 failed |
| `npm run lint` (local, HEAD) | 0 errors, 1688 warnings, exit 0. The 8 extra warnings come from the untracked stale copy `src/stages-cleaned.ts`; CI (clean checkout) reports 1680 |
| `cd frontend && npm run lint` | 0 errors, 120 warnings, exit 0 |
| `npm run typecheck` | 0 errors, exit 0 |
| `cd frontend && npm run typecheck` | 0 errors, exit 0 |
| `cd frontend && npm run build` | built, exit 0 |
| `npm test` (local) | 722 passed, 0 failed, exit 0 |
| `npx playwright test --workers=2` (3 projects, API seeded on 3001) | 546 passed, 9 skipped, 1 failed, exit 1. The failure is `e2e/navigation.spec.ts:407` (fixture ordering flake under parallel workers). Re-run with `--workers=1`: `e2e/navigation.spec.ts` 21 passed, exit 0 |
| `npx playwright test e2e/agents.spec.ts --project="chromium desktop"` with no `opencode` on PATH | 5 skipped, 6 passed, exit 0 — the runtime guard works |

Log files: `/private/var/folders/vz/.../opencode/ci-e2e-a513f89.log`, `ci-backend-a513f89.log`, `full-suite-head.log`, `nav-rerun.log`, `lint-debt-backend.json`, `lint-debt-frontend.json`.

## Artifact classification (workstream 4)

Tracked generated files that must be untracked: `frontend/tsconfig.tsbuildinfo`, `frontend/tsconfig.node.tsbuildinfo` (TypeScript incremental caches; `.gitignore` already had `*.tsbuildinfo`, but ignore rules do not untrack committed files).

Ignored, generated, safe to leave on disk: `node_modules/`, `frontend/node_modules/`, `dist/`, `frontend/dist/`, `frontend/.tsc-build/` (the fix from PR #4 that keeps emitted `vite.config.js` out of the frontend root), `test-db/` (3,398 generated SQLite files, 91 MB), fixture databases matching `*.db`, `.DS_Store`, `undefined/`.

Newly added ignore rules (issue #19): `frontend/playwright-report/`, `frontend/test-results/`, `.analytics-e2e-seed.ts`, `.analytics-e2e-server.log`, `*.bak`, `*.bak.*`, `*.backup*`, `*.corrupt-*`, `*.gateway.bak`, `*.gateway.bak.*`, `Users/`, `opencode-session/`. Playwright output and the fixture-server scratch files were previously untracked-but-not-ignored; the recovery backups were only excluded locally through `.git/info/exclude`.

Authored files that are untracked and must not be treated as artifacts (kept, not deleted):
- Root investigation reports from December 6: `DEBUG_ANALYSIS.md`, `FINAL_FIX_REPORT.md`, `FINAL_REPORT.md`, `FINAL_VERIFICATION_REPORT.md`, `FIX_REPORT.md`, `IMPLEMENTATION_PROGRESS.md`, `INVESTIGATION.md`, `LEASE_INVESTIGATION_REPORT.md`, `LOCK_LIFECYCLE_FIX_REPORT.md`, `RETRY_FIX_REPORT.md`, `TESTING_INSTRUCTIONS.md`, `VERIFICATION_REPORT.md`.
- `docs/archive/checkpoints/`, `docs/checkpoints/WORK_CHECKPOINT_PHASE10_*.md`, `docs/reports/audits/`, `docs/reports/recovery/FIXES_REMEDIATION_REPORT.md`, `docs/reports/recovery/RECOVERY_REPORT.md`, `docs/reports/testing/`, `frontend-plan/`.
- Test code that exists only locally: `frontend/e2e/workflow-agent-assignment.spec.ts` (9 tests, lint-clean), `tests/debug-budget.test.ts`, `tests/debug-budget2.test.ts`, `tests/debug-duration.test.ts`.
- Source copies from incident recovery: `src/event-storage.ts.backup-keep`, `src/events_restored.ts`, `src/stages-cleaned.ts`, `src/stages.ts.backup`. No import references them; `src/stages-cleaned.ts` is linted locally and adds 8 warnings.
- Others: `.tsc.json` (unused alternate tsconfig, no script references it), `test-elapsed-fix.js`, `run-build.ts`, `run-typecheck.ts` (already matched by `run-*.ts`), `opencode-session/bash`, `Users/gokhandurmaz/Desktop/diakosys/WORK_CHECKPOINT.md` (575-byte stray copy), `frontend/probe-kanban-overflow.mjs` (layout probe written during the #17 investigation).

## Decisions / rejected approaches

- Lint is a hard gate on errors; the unknown-boundary and style rules are warnings so the gate is usable today. Issue #18 tracks making them errors rule by rule.
- `scripts/` was added to `tsconfig.json` rather than linting scripts without type information; the exposed type errors were fixed instead of hidden.
- CI runs Playwright against a seeded API on port 3001 (`PHASE2F_E2E_DB=.ci-e2e.db`) instead of assuming a developer's backend on 3000.
- Nothing was deleted in workstream 4. Untracked authored files stay in place; deleting them requires the owner's authorization. Only the two `*.tsbuildinfo` files were untracked (`git rm --cached`), their contents on disk are untouched.

## Open items and next action

- Issue #17: mobile Kanban board overflow. Confirmed root cause below 768px: the stacked `1fr` grid track cannot shrink below the min-content width of a task title (`truncate` → `white-space: nowrap`) while `.kanban-column` has `min-width: auto`. Local WebKit measurements: 390px viewport → board client 334, scroll 334, column min-content 330; 340px → 284 vs 330; 320px → 264 vs 330; CI runner 390px → 334 vs 348. Candidate fix `.kanban-column { min-width: 0; }` made scrollWidth equal clientWidth at 340px and 320px. Not implemented; needs its own PR with a regression test.
- Issue #18: 1,808 lint warnings (1,680 backend + 120 frontend in a clean checkout), staged remediation plan.
- Untracked authored files listed above should be committed or archived in a separate decision.
