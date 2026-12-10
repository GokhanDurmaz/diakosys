# Work Checkpoint — Phase 2F Overview metric consistency & Backlog layout

**Date:** December 10, 2026
**Status:** COMPLETE — Overview fixed and committed, Backlog fixed and committed,
both pushed to `origin/main`.

## Objective
Fix the misleading/inconsistent data on `frontend/src/pages/Overview.tsx` and the
kanban layout failure on `frontend/src/pages/Backlog.tsx` when a column holds many
cards, then verify with targeted Playwright suites and commit each unit separately.

## Commit state
| Commit | Contents |
|---|---|
| `59634d6` `feat(overview)` | Overview page rewrite, `DiscoveryRun` type, typed `api.executions.list`, `overview.spec.ts`, `phase2f-fixture-server.ts`, `scripts/seed-phase2f-e2e.ts`, global setup + playwright config comments |
| `29956c3` `fix(backlog)` | `Backlog.tsx` column structure, kanban CSS in `index.css`, `backlog.spec.ts` |

`origin/main` = `29956c3`. Untracked reports, backups and fixture databases were
never staged.

## Confirmed root causes (Overview)
- `total` came from the server while active/completed/failed were counted from the
  ≤100-row page of `/api/tasks`, so the cards could not add up.
- "Active" lumped BLOCKED, BACKLOG and READY with in-progress work.
- The "+12% from yesterday" trend was hardcoded and "Uptime" is never returned by
  `/api/health` (`{status, timestamp, database, migrationsApplied}`).
- The Executions card rendered `execution.duration`, which `/api/executions`
  (discovery runs, `src/discovery.ts DiscoveryRunRecord`) does not provide; that
  endpoint is a different domain from workflow executions and was mislabelled.
- A "System Metrics" placeholder card had no data behind it.

## Overview data sources (all existing endpoints)
- `GET /api/analytics/tasks` → `totals.allTasks`, `currentStatusSnapshot`
  (all-time, DB-wide), `createdInRange`, `completedInRange`,
  `averageCompletionDurationMs`, `backlogNow`, `limitations`.
- `GET /api/analytics/executions?from&to` → 7-day workflow-execution totals,
  including `finishedExecutions` so the success rate is stated as "4 finished of 5".
- `GET /api/tasks?limit=1000` → recent task rows, sorted client-side by
  `createdAt` (the endpoint orders by `priority DESC, created_at ASC`).
- `GET /api/executions` → discovery runs, duration from `finishedAt - startedAt`.
- `GET /api/health` → database, migrations applied, last health check.
- Unloaded values render as `—`, never 0; a partial-failure banner lists every
  source that failed and a Retry button re-fetches all sources in one cycle.
  Analytics default range is 30 days, so the page passes an explicit 7-day window
  and labels it.

## Backlog root cause and fix
Measured with the fixture board (41 tasks, BACKLOG = 18):
- before: crowded column 2454 px, every grid row stretched to that height, last
  status column header at 3339 px (3.3 viewports below the board top), main scroll
  height 4151 px; tablet last header 3909 px below the board top.
- after: column cap `clamp(320px, 72vh, 620px)` on `min-width: 768px`, card list
  scrolls, main scroll height 2079 px, last header 1125 px below the board top
  (1.25 viewports). The header shows "scroll for more" when cards overflow.
- Below 768 px the columns stack with no inner scroll, so there is no nested-scroll
  trap on phones.
- Drag and drop still works; the E2E drives it with explicit mouse events because
  `locator.dragTo()` starts the drag on the wrong card when the source sits inside a
  scrolled list.

## Fixture (`scripts/seed-phase2f-e2e.ts`, `.phase2f-e2e.db`, port 3103)
- 41 tasks: DISCOVERED 2, BACKLOG 18, READY 4, IN_PROGRESS 3, REVIEW 2,
  VERIFYING 1, BLOCKED 3, FAILED 2, DONE 6; 39 created inside the 7-day window,
  2 created 13 days ago.
- 4 completion events inside the window (2h/3h/4h/5h → average 3h 30m), one 12
  days ago, one DONE task with no event (the documented analytics limitation).
- 6 workflow executions (5 inside the window), 3 discovery runs (completed,
  running, failed). The running execution needs `executor_owner`,
  `executor_lease_expires_at` and `exec_gen` or startup recovery fails it.
- The seeder also clears `sse_events`: `/api/events` replays stored events on a new
  connection, so leaving them in place made the UI disagree with the database.

## Verification (commands and actual results)
| Check | Command | Result |
|---|---|---|
| Backend tests | `npm test` | 685 passed, 0 failed |
| Frontend typecheck | `npm run typecheck` (frontend) | exit 0 |
| Frontend build | `npm run build` | exit 0 |
| Overview suite | `npx playwright test e2e/overview.spec.ts` | 39 passed (13 tests × 3 viewports) |
| Backlog suite | `npx playwright test e2e/backlog.spec.ts` | 30 passed (10 tests × 3 viewports) |
| Combined Phase 2F + Phase 2E | `overview, backlog, analytics, executions, agents` | 201 passed |
| Layout measurements | Playwright probes at 1440x900, 1280x800, 834x1100, 390x844 | recorded above |

Out of scope (deferred to a stabilization phase): the 17 pre-existing shared-database
full-suite failures (`kanban-multi-client.spec.ts`, "Empty Backlog" assertions in
`main.spec.ts` / `comprehensive-qa.spec.ts`).

## Next action
Nothing pending for Phase 2F. A later phase should isolate the shared E2E database so
the full suite can run deterministically.
