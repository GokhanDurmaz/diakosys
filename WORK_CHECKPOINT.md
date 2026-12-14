# Work Checkpoint — workstreams A–F closed

**Date:** December 14, 2026
**Status:** Issues #17, #22, #24, #30, #32, #35, #39 closed by merged PRs. Issue #18 (lint debt): stages 1–4 merged; 897 warnings remain (822 backend + 75 frontend). No open PRs.

`origin/main` tip: `9213246`.

| Workstream | Issue | PR | Squash SHA |
|---|---|---|---|
| A — mobile Kanban overflow fix + regression spec | #17 | #21 | `6edbc8e` |
| B — WebKit mobile project in CI | #24 | #25 | `fbbd4a1` |
| C — `workflow-agent-assignment.spec.ts` suite | #22 | #23 | `df48f7d` |
| D — lint stage 1 (`no-base-to-string`, `restrict-template-expressions`) | #18 | #26 | `9b29a30` |
| D — follow-up: missing `frontend/src/utils/display.ts` | — | #27 | `5e154a6` |
| D — lint stage 2 (`no-floating-promises` in tests) | #18 | #29 | `5ca6f79` |
| E — Playwright suite served from the production bundle | #30 | #31 | `db463a8` |
| CI flake — event ordering, attempt-count fix (later shown ineffective) | #32 | #33 | `c5603d4` |
| CI flake — the real root cause: `EventBus.publish` overwrites the timestamp | #32 | #34 | `d5bb9c0` |
| E — timing-dependent Overview assertions | #35 | #36 | `ae6dff7` |
| D — lint stage 3 (`prefer-optional-chain`) | #37 | #38 | `7c37790` |
| F — `openDatabase` busy_timeout race (CI flake) | #39 | #40 | `fb0ae25` |
| D — lint stage 4 (`prefer-nullish-coalescing`) | #41 | #42 | `9213246` |

## Confirmed findings

### Workstream E (Playwright parallel flake)

- The failures are contention, not shared fixture state: the specs that fail pass in isolation with `--workers=2`.
- A Playwright trace of `e2e/breadcrumbs.spec.ts:134` on the dev server: 134 actions, 23.8 s total, 16.5 s of it in eight `page.goto` calls. One navigation pulls 668 requests from Vite (312 `src/**` modules, 216 `node_modules/.vite/deps` bundles, 92 `/api` calls). Under parallel load each request queues, so a navigation that takes 0.4 s in isolation takes 2–3.4 s.
- Serving the built bundle removes that cost: the same specs at `--workers=6` went from 5.9 min to 2.7 min, and the full suite from ~10.6 min to 4.6–5.1 min; tests over the 5 s expect timeout dropped from 100 to 20–24.
- `vite preview` applies `server.proxy`, verified directly: with `DIAKOSYS_API_URL=http://127.0.0.1:3999` a request to `/api/health` produced `500` plus `[vite] http proxy error: connect ECONNREFUSED 127.0.0.1:3999`.
- The remaining failures were not load but two racy assertions:
  - `main.spec.ts:14` / `comprehensive-qa.spec.ts:184` matched an `h3` containing "System Health". That text is the `CardDescription`; the heading is `healthHeadline` ("Checking system health…" → "All Systems Operational"). The guard only matched during loading, so the expect then found no element.
  - the sidebar tests slept exactly 300 ms while the aside animates `transition-all duration-300`.
- Machine capacity is a real limit: 4 physical / 8 logical cores, 8 GB RAM. A dev-server run at 6 workers peaked at ~8.5 GB RSS with ~2.7 GB swapped, and each of the six fixture processes spawns its own `opencode serve` on port 4096 (8–12 collisions per run). Playwright's default worker count is half the logical cores = 4 here.

### Workstream F (`openDatabase` race)

- `node:sqlite` starts with no busy timeout. `openDatabase` ran `SELECT sqlite_version()` before `PRAGMA busy_timeout = 5000`, so a connection that opened the file while another held the write lock was rejected with SQLITE_BUSY (errcode 261) instead of waiting.
- Measured: 20 concurrent opens × 3 rounds — old order 6, 14, 18 failures; `busy_timeout` first: 0, 0, 0.
- `tests/db-concurrent-open.test.ts` + `tests/db-open-worker.ts` cover it: 8 simultaneous opens of one file must all succeed, and the file must end in WAL mode with `busy_timeout >= 5000`. Against the old order the test failed in 3 of 5 runs; with the fix 10 of 10 passed.

### CI flake #32 (event ordering)

- `EventBus.publish` (`src/events.ts:144`) builds its own envelope and sets `timestamp: Date.now()`, so the timestamp a caller passes is discarded. PR #33 (explicit timestamps) therefore had no effect.
- Replay order is the monotonic `sequence` column (`src/event-storage.ts`), not `timestamp` + ID.
- `['custom-id-with-dashes','custom_id_with_underscores','customid.with.dots'].sort((a,b)=>a.localeCompare(b))` → `custom_id_with_underscores` first. So whenever the three publishes landed in one millisecond the old assertion failed; it passed only when the clock ticked.

### Workstream D (lint)

| Stage | Rule | Before | After | Severity now |
|---|---|---:|---:|---|
| 1 | `no-base-to-string` (backend) | 32 | 0 | error |
| 1 | `restrict-template-expressions` (backend) | 9 | 0 | error |
| 1 | `no-base-to-string` / `restrict-template-expressions` (frontend) | 8 | 0 | error |
| 2 | `no-floating-promises` in `tests/**` | 746 | 0 | error everywhere |
| 3 | `prefer-optional-chain` | 26 (22 + 4) | 0 | error in both configs |
| 4 | `prefer-nullish-coalescing` | 65 (36 + 29) | 0 | error in both configs |
| — | backend total warnings | 1,647 | 822 | |
| — | frontend total warnings | 120 | 75 | |

The 1,647 / 120 totals were measured before stage 2; stage 1 had already closed 41 backend and 8 frontend findings.

Stage 4 detail: 39 findings converted to `??`/`??=`; 26 rewritten so the "empty means missing" or boolean intent is explicit (`src/locks.ts`, `src/workflow-execution.ts`, `src/config.ts:345`, `src/server-model.ts` model parsing, `frontend/src/utils/display.ts` `displayText`/`nonEmpty`, `frontend/src/api/client.ts`, `frontend/src/theme/ThemeProvider.tsx`, `frontend/src/pages/Agents.tsx`, three test assertions). No `eslint-disable` comments were added. It also removed 10 `no-unsafe-member-access`, 5 `no-unsafe-assignment`, 4 `no-explicit-any` and 2 `no-unsafe-call` findings as a side effect.

Deliberately left as warnings:

- `require-await` (124 backend): the async stubs in the adapter tests must return a `Promise` to satisfy the adapter interface.
- Remaining backend categories: `no-unsafe-member-access` 335, `no-unsafe-assignment` 147, `no-explicit-any` 132, `require-await` 124, `no-unsafe-argument` 41, `no-unsafe-call` 27, `no-unsafe-return` 16. 692 of the 822 are in `tests/**` (169 in `tests/api.test.ts` alone) and trace back to `(await response.json()) as any`; 130 are in `src`/`scripts`, 57 of them in `src/workflow.ts` row reads typed `as any`.

## Verification (final state, `main` = `9213246`)

| Command | Result |
|---|---|
| `npm run lint` | exit 0 — 0 errors, 822 warnings |
| `npm run typecheck` | exit 0 |
| `npm test` | exit 0 — 723 tests, 723 passed, 0 failed |
| `cd frontend && npm run lint` | exit 0 — 0 errors, 75 warnings |
| `cd frontend && npm run typecheck` | exit 0 |
| `cd frontend && npm run build` | exit 0 |
| `cd frontend && npx playwright test --workers=6 --retries=0` | exit 0 — 564 passed, 9 skipped, 0 failed, 5.1 min |
| CI, push to `main` (`9213246`) | run 49363036016 — hygiene, backend (822 warnings, 720/720 tests), frontend (75 warnings), Playwright all pass |
| CI, PR #42 | run 49358294847 — all four jobs pass (Playwright 8.1 min, 549 passed / 24 skipped at `workers: 1`) |
| `node --test tests/db-concurrent-open.test.ts` | 10 consecutive runs, exit 0 every time |
| `node --test tests/event-ordering-regression.test.ts` | 10 consecutive runs, exit 0 every time |
| `node --test tests/workflow-recovery-multiprocess.test.ts` | 10 consecutive runs after the fix, 0 "database is locked" |

Logs: `/private/var/folders/vz/tvqjw1yn0g5f_95_1q5rz9xc0000gn/T/opencode/` — `dev-subset-w6.log`, `preview-subset-w6.log`, `prod-full-w6-1.log`, `prod-full-w6-fix-1.log`, `prod-full-w6-fix-2.log`, `prod-full-w6-d4.log`, `e2-fix-run2.log`, `lint-d3.json`, `lint-d4c.json`, `lint-fe-d4b.json`.

## Decisions / rejected approaches

- The Playwright fix was *not* a worker cap or a retry. CI stays at `workers: 1`; local runs keep Playwright's default. The change reduces per-test work and removes two assertions that depended on timing.
- `waitForTimeout` calls in the sidebar tests were replaced with `toHaveClass` / `toHaveCSS` waits; no assertion threshold was loosened.
- PR #33 pinned timestamps in the event-ordering test; that was ineffective because `publish` overwrites them. PR #34 asserted the contract the storage actually guarantees instead of changing `EventBus.publish`.
- Stage 2 used `void test(...)` rather than `await test(...)`: awaiting each registration would make the suite run serially.
- Stage 4 classified every finding before converting. `??` is not a mechanical replacement for `||`: `src/locks.ts` (empty owner = free lock), `src/workflow-execution.ts` (empty instruction string), `frontend/src/api/client.ts` (blank `VITE_API_URL`), `Workflow.tsx` project path and the UI placeholders all need the empty-string fallback, so they were rewritten explicitly rather than converted.
- Scratch files created for this session (render-timing probe, issue/PR bodies) were deleted. Nothing else untracked was removed.

## Open items and next action

- Issue #18 stages 5+: type the JSON boundary in `tests/**` (typed response helpers instead of `as any`, starting with `tests/api.test.ts` 169, `tests/workflow-sequential-executor.test.ts` 81, `tests/workflow-api-execution.test.ts` 79, `tests/notifications-routes.test.ts` 68), then `src/workflow.ts` row reads (57 findings). Each file is a separate PR under 2,000 lines.
- `require-await` (124) needs a documented decision: either accept it as a permanent warning or convert the stubs to `Promise.resolve(...)`.
- `frontend/e2e/workflow-agent-assignment.spec.ts` is committed (PR #23). `tests/debug-budget.test.ts`, `tests/debug-budget2.test.ts` and `tests/debug-duration.test.ts` are still on disk, untracked, and need the owner's decision (marked "TEMPORARY TEST FILE - TO BE DELETED AFTER FIX VERIFICATION"; `debug-duration.test.ts` is empty).
- 32 untracked authored files (`DEBUG_ANALYSIS.md` … `VERIFICATION_REPORT.md`, `docs/checkpoints/`, `docs/reports/…`, `frontend-plan/`, `src/stages-cleaned.ts`, `src/events_restored.ts`, `.tsc.json`, `frontend/probe-kanban-overflow.mjs`, `worktree_phase10_debug`) still need a commit-or-archive decision.
- The six fixture servers each spawn their own `opencode serve` on port 4096 (8–12 collisions per full local run). Sharing one catalog adapter per run would remove that churn.
