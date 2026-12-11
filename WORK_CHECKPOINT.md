# Work Checkpoint — Phase 2G Backlog/Overview consistency, global nav, kanban + history

**Date:** December 11, 2026
**Status:** COMPLETE — commits 1-4 pushed (`746a62d`, `e7aa48f`, `6ed0f14`, `d69ef50`),
this checkpoint is commit 5.

## Objective
Phase 2G: (1) consistent Overview/Backlog counts with real refresh, (2) one global
"Live updates active" indicator, (3) functional global-nav search + notifications,
(4) horizontal kanban board + task detail drawer, (5) explicit completion workflow
(non-empty note, persisted) + completed-task history (non-destructive, paginated,
searchable). All five commits delivered and verified.

## Confirmed findings (implementation)
- One authoritative lifecycle definition lives in `frontend/src/api/task-groups.ts`:
  `ALL_TASK_STATES`, `BACKLOG_STATES`, `ACTIVE_STATES`, `BLOCKED_STATES`,
  `FAILED_STATES`, `COMPLETED_STATE`, `BOARD_STATES` (all states except DONE),
  `COMPLETABLE_STATES`, `COLUMN_LABELS`, `TASK_FETCH_LIMIT = 1000`,
  `COMPLETED_HISTORY_LIMIT = 20`. Overview and Backlog both import it.
- Overview never derives global totals from a paginated list; it uses
  `/api/analytics/tasks` `currentStatusSnapshot`, and unloaded values render `—`.
- Backlog fetches `limit=1000` and shows a `backlog-truncation` banner when the
  store is larger than the fetched page; column badges show `…` while loading.
  Refresh is a react-query refetch (`data-testid="backlog-refresh"`), not a page reload.
- One SSE provider (`frontend/src/api/live-events.ts`) owns the single EventSource
  (recreated after a CLOSED source in 2 s); ConnectionStatus and Backlog consume it.
- Header search: Cmd/Ctrl+K, Escape, 250 ms debounce, real
  `GET /api/tasks?q=` results, links to `/backlog?task=<id>`. Notifications come from
  the same provider (`notifications-count`, `notifications-mark-read`).
- Board layout: `display:flex; flex-wrap:nowrap; overflow-x:auto` at
  `min-width:768px`, `.kanban-column { flex:0 0 260px; min-width:260px }`, no nested
  per-column scroll, natural stacking under 768px, `board-scroll-hint` when
  `board.scrollWidth > board.clientWidth`. Measured at 1440px: scrollWidth 2468,
  clientWidth 1136.
- Drawer (`frontend/src/components/kanban/task-drawer.tsx`) opens on card click,
  Enter/Space on a focused card, or `?task=` deep link; it fetches
  `GET /api/tasks/:id` because the board list does not carry events. Escape and the
  close button remove the query param. 380px on desktop, full width on mobile.
- Completion authority is the backend: `src/state.ts` `TRANSITIONS` now allows
  IN_PROGRESS/REVIEW/VERIFYING/BLOCKED → DONE and exports `COMPLETABLE_STATES` +
  `canComplete()`. `store.completeTask(id, note)` writes the trimmed note in one
  transaction as the `transition` event detail and as
  `execution_metadata.completionNote` + `completedAt` (no schema migration).
  `POST /api/tasks/:id/complete` returns 400 (missing/whitespace note), 404
  (unknown task), 403 (leased), 409 (already DONE or non-pipeline state). The
  frontend mirrors `COMPLETABLE_STATES` only for UI affordance.
- DONE is no longer a board column. Completed tasks stay in the database and are
  listed in the `Completed tasks` card through
  `GET /api/tasks?state=DONE&limit=20&offset=…&q=…` (`completed-search`,
  `completed-total`, `completed-list`/`completed-task`/`completed-note`,
  `completed-prev`/`completed-next`). Board badges + completed total always equal
  the authoritative `analytics.totals.allTasks`.

## Fixture and parallel-run stabilization (keep these rules)
- Each suite owns its own SQLite file and API port so parallel specs cannot change
  counts another suite asserts:
  - analytics.spec.ts → `.analytics-e2e.db` (3100)
  - executions/agents.spec.ts → `.executions-e2e.db` (3101)
  - overview/backlog.spec.ts → `.phase2f-e2e.db` (3103)
  - navigation.spec.ts → `.navigation-<project>-e2e.db` (3104/3105/3106)
  - completion.spec.ts → `.completion-<project>-e2e.db` (3107/3108/3109)
  All are seeded by `scripts/seed-phase2f-e2e.ts` through `PHASE2F_E2E_DB`.
- Completion tests mutate rows permanently (a task really becomes DONE), so they
  run in one `test.describe.serial` group against their own fixture and create
  their own tasks instead of touching seeded rows.
- Vite injects CSS from the JS bundle, so measurements and key presses right after
  `page.goto` can hit an unmounted or unstyled header. Specs use `waitForHeader(page)`
  (waits for `connection-status`), retry Control+k and Escape up to 3 times, and give
  render-dependent assertions explicit 10-15 s timeouts.
- The drawer is a full-width overlay on mobile: tests close it
  (`task-drawer-close`) before clicking page controls such as `backlog-refresh`.
- Chromium does not auto-scroll a board during a synthetic HTML5 drag: drag tests
  grab the card, scroll the board sideways under the held pointer, then drop inside
  the destination column.
- SSE routed through `route.continue` is cross-origin, so `/api/events` echoes the
  request Origin.
- Before every manual Playwright run: `pkill -f analytics-e2e-server`. Manual probe:
  `DIAKOSYS_ORCHESTRATOR_DB=.phase2f-e2e.db E2E_FIXTURE_PORT=3103 node scripts/analytics-e2e-server.ts`.
- Known pre-existing failure, out of scope: `e2e/kanban-multi-client.spec.ts` fails
  from shared-database contention (e.g. "Expected: < 20 Received: 21").

## Verification log
- Commit 1 (`746a62d`): frontend `npx tsc --noEmit` exit 0, `npm run build` exit 0,
  `npx playwright test e2e/overview.spec.ts e2e/backlog.spec.ts` → 84 passed.
- Commit 2 (`e7aa48f`): backend `node --test tests/api.test.ts` 22/22, backend and
  frontend typecheck exit 0, build exit 0, navigation spec 21 passed.
- Commit 3 (`6ed0f14`): frontend typecheck exit 0, build exit 0, mobile backlog 20
  passed, navigation 21 passed (6 runs), backlog+overview+navigation 120 passed
  (runs 23-24), plus kanban-sse 135 passed in 3 consecutive runs (27-29).
- Commit 4 (`d69ef50`): `node --test tests/api.test.ts tests/state.test.ts` → 34
  passed (5 new completion cases), backend `npm run typecheck` exit 0, frontend
  `npx tsc --noEmit` exit 0, `npm run build` exit 0, `npx playwright test
  e2e/completion.spec.ts` → 27 passed, and the combined run
  `e2e/backlog.spec.ts e2e/overview.spec.ts e2e/navigation.spec.ts
  e2e/kanban-sse.spec.ts e2e/completion.spec.ts --workers=2` → 162 passed twice
  consecutively.

## Deliberately excluded from commits
- `frontend/tsconfig.tsbuildinfo` (build artifact).
- Untracked reports, backups and fixture `.db` files (`docs/reports/*`,
  `*.backup-keep`, `.phase2f-e2e.db`, `frontend/test-results/`,
  `frontend/playwright-report/`, etc.).

## Next action
Nothing outstanding for Phase 2G. If Phase 2H touches board counts or lifecycle
states, update `frontend/src/api/task-groups.ts` and `src/state.ts` together and
re-run the five-suite Playwright command above.
